import { Button } from "@suhui/components/ui/button/index.js"
import { Input } from "@suhui/components/ui/input/Input.js"
import { TextArea } from "@suhui/components/ui/input/TextArea.js"
import { FeedViewType } from "@suhui/constants"
import { IN_ELECTRON } from "@suhui/shared/constants"
import type { XAccountConnectionState } from "@suhui/shared/x"
import {
  buildXUserUrl,
  normalizeXHandle,
  normalizeXSourceInput,
  X_BOOKMARKS_URL,
  X_TIMELINE_FOLLOWING_URL,
  X_TIMELINE_FOR_YOU_URL,
} from "@suhui/shared/x"
import { useFeedStore } from "@suhui/store/feed/store"
import type { RuntimeXAccountStatus, RuntimeXListSummary } from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { subscriptionSyncService, useSubscriptionStore } from "@suhui/store/subscription/store"
import { cn } from "@suhui/utils/utils"
import type { FormEvent } from "react"
import { useCallback, useEffect, useMemo, useState } from "react"

import { toast } from "~/lib/toast"
import { SettingSectionTitle } from "~/modules/settings/section"

import {
  dispatchXAccountUpdated,
  formatXRateLimitReset,
  getErrorMessage,
  getXConnectionState,
  X_ACCOUNT_UPDATED_EVENT,
} from "./utils"
import { XAccountBanner } from "./XAccountBanner"

const QUICK_SOURCES = [
  {
    url: X_TIMELINE_FOLLOWING_URL,
    title: "X · Following",
    label: "Following（正在关注）",
    description: "按时间线拉取关注对象的最新推文与长推串",
    icon: "i-mgc-user-3-cute-re",
    badge: null as string | null,
  },
  {
    url: X_TIMELINE_FOR_YOU_URL,
    title: "X · For You",
    label: "For You（为你推荐）",
    description: "算法推荐流，仅在进入或手动刷新时拉取，按推文 ID 自动去重",
    icon: "i-mgc-fire-cute-re",
    badge: "手动刷新 / 按需拉取，避免后台空转",
  },
  {
    url: X_BOOKMARKS_URL,
    title: "X · Bookmarks",
    label: "Bookmarks（书签）",
    description: "将你在 X 收藏的书签推文归档到本地库，支持全文检索",
    icon: "i-mgc-bookmark-cute-re",
    badge: null as string | null,
  },
] as const

const SEARCH_KEYWORDS = [
  "x",
  "twitter",
  "推文",
  "推特",
  "书签",
  "following",
  "for you",
  "lists",
  "cookie",
  "只读",
]

function matchesXSearch(searchQuery?: string): boolean {
  const q = searchQuery?.trim().toLowerCase()
  if (!q) return true
  return SEARCH_KEYWORDS.some((kw) => kw.includes(q) || q.includes(kw))
}

function renderStatusBadge(state: XAccountConnectionState, status: RuntimeXAccountStatus | null) {
  switch (state) {
    case "connected": {
      return (
        <span
          data-testid="x-status-badge"
          className="inline-flex items-center gap-1.5 rounded-full bg-green/10 px-2.5 py-0.5 text-xs font-medium text-green"
        >
          <i className="i-mgc-check-circle-cute-re size-3.5" />
          <span>{status?.userHandle ? `已连接 @${status.userHandle}` : "已连接"}</span>
        </span>
      )
    }
    case "expired": {
      return (
        <span
          data-testid="x-status-badge"
          className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-400"
        >
          <i className="i-mgc-warning-cute-re size-3.5" />
          <span>登录已失效</span>
        </span>
      )
    }
    case "verification_required": {
      return (
        <span
          data-testid="x-status-badge"
          className="inline-flex items-center gap-1.5 rounded-full bg-red/10 px-2.5 py-0.5 text-xs font-medium text-red"
        >
          <i className="i-mgc-safe-alert-cute-re size-3.5" />
          <span>需要安全验证</span>
        </span>
      )
    }
    case "rate_limited": {
      const resetText = formatXRateLimitReset(status?.rateLimitResetAt ?? status?.retryAfter)
      return (
        <span
          data-testid="x-status-badge"
          className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-400"
        >
          <i className="i-mgc-time-cute-re size-3.5" />
          <span>{resetText ? `触发限流 · ${resetText}` : "触发限流"}</span>
        </span>
      )
    }
    default: {
      return (
        <span
          data-testid="x-status-badge"
          className="inline-flex items-center gap-1.5 rounded-full bg-fill-secondary px-2.5 py-0.5 text-xs font-medium text-text-secondary"
        >
          <span className="size-1.5 rounded-full bg-text-quaternary" />
          <span>未连接</span>
        </span>
      )
    }
  }
}

export interface XSettingsSectionProps {
  searchQuery?: string
}

export const XSettingsSection = ({ searchQuery }: XSettingsSectionProps) => {
  const [status, setStatus] = useState<RuntimeXAccountStatus | null>(null)
  const [isLoadingStatus, setIsLoadingStatus] = useState(true)
  const [isOpeningLogin, setIsOpeningLogin] = useState(false)
  const [isClearingSession, setIsClearingSession] = useState(false)

  const [cookiePanelOpen, setCookiePanelOpen] = useState(false)
  const [cookieHeader, setCookieHeader] = useState("")
  const [authToken, setAuthToken] = useState("")
  const [ct0, setCt0] = useState("")
  const [isSavingCookie, setIsSavingCookie] = useState(false)

  const [userLists, setUserLists] = useState<RuntimeXListSummary[] | null>(null)
  const [isLoadingLists, setIsLoadingLists] = useState(false)
  const [subscribingUrls, setSubscribingUrls] = useState<Record<string, boolean>>({})
  const [locallySubscribedUrls, setLocallySubscribedUrls] = useState<Set<string>>(() => new Set())
  const [handleInput, setHandleInput] = useState("")

  const feeds = useFeedStore((state) => state.feeds)
  const subscriptions = useSubscriptionStore((state) => state.data)

  const subscribedCanonicalUrls = useMemo(() => {
    const urls = new Set<string>(locallySubscribedUrls)
    const subscribedFeedIds = new Set<string>()
    for (const sub of Object.values(subscriptions)) {
      if (sub.feedId) subscribedFeedIds.add(sub.feedId)
    }
    for (const feed of Object.values(feeds)) {
      if (feed?.id && feed.url && subscribedFeedIds.has(feed.id)) {
        urls.add(feed.url.toLowerCase())
      }
    }
    return urls
  }, [feeds, subscriptions, locallySubscribedUrls])

  const loadAccountStatus = useCallback(async () => {
    setIsLoadingStatus(true)
    try {
      const next = await runtimeClient.x.getAccountStatus()
      setStatus(next)
    } catch (error) {
      toast.error("读取 X 账号状态失败", {
        description: getErrorMessage(error),
      })
    } finally {
      setIsLoadingStatus(false)
    }
  }, [])

  useEffect(() => {
    void loadAccountStatus()

    const handleAccountUpdated = (event: Event) => {
      const { detail } = event as CustomEvent<RuntimeXAccountStatus | null>
      if (detail) {
        setStatus(detail)
      } else {
        void loadAccountStatus()
      }
    }
    const canListen =
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function" &&
      typeof window.removeEventListener === "function"
    if (canListen) {
      window.addEventListener(X_ACCOUNT_UPDATED_EVENT, handleAccountUpdated)
    }
    return () => {
      if (canListen) {
        window.removeEventListener(X_ACCOUNT_UPDATED_EVENT, handleAccountUpdated)
      }
    }
  }, [loadAccountStatus])

  const state = getXConnectionState(status)
  const isConnected = Boolean(status?.connected) && state === "connected"
  const hasSession = state !== "disconnected"
  const rateLimitResetText = formatXRateLimitReset(status?.rateLimitResetAt ?? status?.retryAfter)

  const handleOpenLoginWindow = useCallback(async () => {
    if (!IN_ELECTRON) {
      toast.info("独立登录窗口仅支持桌面端，请展开下方「手动粘贴 Cookie」进行绑定")
      setCookiePanelOpen(true)
      return
    }
    setIsOpeningLogin(true)
    try {
      const result = await runtimeClient.x.openLoginWindow()
      if (result.status === "authenticated") {
        setStatus(result.account)
        dispatchXAccountUpdated(result.account)
        const handleLabel = result.account.userHandle ? ` @${result.account.userHandle}` : ""
        toast.success(`已连接 X 账号${handleLabel}`)
      }
    } catch (error) {
      toast.error("打开 X 登录窗口失败", {
        description: getErrorMessage(error),
      })
    } finally {
      setIsOpeningLogin(false)
    }
  }, [])

  const handleSaveManualCookie = useCallback(
    async (event: FormEvent) => {
      event.preventDefault()
      const trimmedHeader = cookieHeader.trim()
      const trimmedAuthToken = authToken.trim()
      const trimmedCt0 = ct0.trim()

      if (!trimmedHeader && !(trimmedAuthToken && trimmedCt0)) {
        toast.error("请填写完整 Cookie 字符串，或同时填写 auth_token 与 ct0")
        return
      }

      setIsSavingCookie(true)
      try {
        const payload =
          trimmedAuthToken && trimmedCt0
            ? { authToken: trimmedAuthToken, ct0: trimmedCt0 }
            : { cookieHeader: trimmedHeader }
        const next = await runtimeClient.x.saveSession(payload)
        setStatus(next)
        dispatchXAccountUpdated(next)
        setCookieHeader("")
        setAuthToken("")
        setCt0("")
        setCookiePanelOpen(false)
        const nextState = getXConnectionState(next)
        if (nextState === "connected") {
          toast.success(`X Cookie 已保存${next.userHandle ? `（@${next.userHandle}）` : ""}`)
        } else {
          toast.warning("Cookie 已保存，但账号状态存在异常", {
            description: next.lastError || undefined,
          })
        }
      } catch (error) {
        toast.error("保存 X Cookie 失败", {
          description: getErrorMessage(error),
        })
      } finally {
        setIsSavingCookie(false)
      }
    },
    [authToken, cookieHeader, ct0],
  )

  const handleClearSession = useCallback(async () => {
    setIsClearingSession(true)
    try {
      const next = await runtimeClient.x.clearSession()
      setStatus(next)
      setUserLists(null)
      dispatchXAccountUpdated(next)
      toast.success("已断开 X 账号连接")
    } catch (error) {
      toast.error("断开 X 账号失败", {
        description: getErrorMessage(error),
      })
    } finally {
      setIsClearingSession(false)
    }
  }, [])

  const subscribeToXSource = useCallback(
    async (url: string, title?: string | null): Promise<boolean> => {
      const key = url.toLowerCase()
      setSubscribingUrls((prev) => ({ ...prev, [key]: true }))
      try {
        await subscriptionSyncService.subscribe({
          url,
          view: FeedViewType.SocialMedia,
          category: null,
          isPrivate: false,
          hideFromTimeline: false,
          title: title ?? null,
          feedId: null,
          listId: undefined,
        })
        setLocallySubscribedUrls((prev) => {
          const next = new Set(prev)
          next.add(key)
          return next
        })
        toast.success(`已订阅 ${title || url}`)
        return true
      } catch (error) {
        toast.error(`订阅 ${title || url} 失败`, {
          description: getErrorMessage(error),
        })
        return false
      } finally {
        setSubscribingUrls((prev) => {
          const next = { ...prev }
          delete next[key]
          return next
        })
      }
    },
    [],
  )

  const handleLoadUserLists = useCallback(async () => {
    setIsLoadingLists(true)
    try {
      const lists = await runtimeClient.x.listUserLists()
      setUserLists(lists)
    } catch (error) {
      toast.error("加载 X Lists 失败", {
        description: getErrorMessage(error),
      })
    } finally {
      setIsLoadingLists(false)
    }
  }, [])

  const handleSubscribeHandle = useCallback(
    async (event: FormEvent) => {
      event.preventDefault()
      const raw = handleInput.trim()
      if (!raw) return

      const parsed = normalizeXSourceInput(raw)
      let targetUrl: string | null = null
      let displayTitle: string | null = null

      if (parsed?.kind === "user") {
        targetUrl = parsed.url
        displayTitle = `@${parsed.handle}`
      } else if (parsed) {
        targetUrl = parsed.url
        displayTitle = parsed.url
      } else {
        const handle = normalizeXHandle(raw)
        if (handle) {
          targetUrl = buildXUserUrl(handle)
          displayTitle = `@${handle}`
        }
      }

      if (!targetUrl) {
        toast.error("无效的 X 用户名或链接", {
          description: "请输入类似 @karpathy、https://x.com/karpathy 或 x://user/karpathy 的格式",
        })
        return
      }

      const subscribed = await subscribeToXSource(targetUrl, displayTitle)
      if (subscribed) {
        setHandleInput("")
      }
    },
    [handleInput, subscribeToXSource],
  )

  if (!matchesXSearch(searchQuery)) return null

  return (
    <section className="space-y-4" data-testid="x-settings-section">
      <div className="flex items-center justify-between gap-2">
        <SettingSectionTitle title="X 只读客户端" margin="compact" className="my-0" />
        {isLoadingStatus ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-text-tertiary">
            <i className="i-mgc-loading-3-cute-re size-3.5 animate-spin" />
            <span>检查状态中…</span>
          </span>
        ) : (
          renderStatusBadge(state, status)
        )}
      </div>

      <div className="space-y-4 rounded-xl border border-border bg-background p-4 shadow-sm">
        {/* Account header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {status?.userAvatar ? (
              <img
                src={status.userAvatar}
                alt={status.userHandle ? `@${status.userHandle}` : "X avatar"}
                className="size-10 shrink-0 rounded-full border border-border object-cover"
              />
            ) : (
              <div className="flex size-10 shrink-0 items-center justify-center rounded-full border border-border bg-fill-tertiary text-text">
                <i className="i-mgc-social-x-cute-re size-5" />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-text">
                <span>
                  {status?.userName ||
                    (status?.userHandle ? `@${status.userHandle}` : "X（Twitter）")}
                </span>
                {status?.userHandle && status?.userName && (
                  <span className="font-normal text-text-secondary">@{status.userHandle}</span>
                )}
              </div>
              <p className="text-xs text-text-secondary">
                将 Following、For You、书签、X Lists 与指定博主归入本地 SocialMedia 视图阅读与归档。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              isLoading={isOpeningLogin}
              onClick={() => void handleOpenLoginWindow()}
            >
              <i className="i-mgc-social-x-cute-re mr-1.5 size-3.5" />
              <span>{hasSession ? "重新登录 X 账号" : "登录 X 账号"}</span>
            </Button>

            <Button
              size="sm"
              variant="outline"
              type="button"
              onClick={() => setCookiePanelOpen((open) => !open)}
              aria-expanded={cookiePanelOpen}
            >
              <i className="i-mgc-key-2-cute-re mr-1.5 size-3.5" />
              手动粘贴 Cookie
            </Button>

            {hasSession && (
              <Button
                size="sm"
                variant="ghost"
                isLoading={isClearingSession}
                onClick={() => void handleClearSession()}
                buttonClassName="text-red hover:bg-red/10 hover:text-red"
              >
                断开连接
              </Button>
            )}
          </div>
        </div>

        {/* Read-only safety note */}
        <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-fill-quaternary px-3 py-2 text-xs text-text-secondary">
          <i className="i-mgc-safety-certificate-cute-re mt-0.5 size-4 shrink-0 text-text-secondary" />
          <p className="leading-relaxed">
            <span className="font-medium text-text">只读不写安全原则：</span>
            溯洄仅执行低频只读拉取，绝不代发推文、回复、点赞、转发或私信；凭据仅使用应用本地密钥加密保存。需要互动时请在推文右上角点击「在
            X 中打开」。
          </p>
        </div>

        {/* Session warning banner (expired / verification_required) */}
        <XAccountBanner
          status={status}
          onAccountUpdated={(next) => {
            setStatus(next)
          }}
        />

        {/* Rate limit detail notice */}
        {state === "rate_limited" && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-text-secondary">
            <i className="i-mgc-time-cute-re mt-0.5 size-4 shrink-0 text-amber-500" />
            <div className="select-text space-y-0.5">
              <div className="font-medium text-text">
                {rateLimitResetText
                  ? `X 接口触发速率限制（${rateLimitResetText}）`
                  : "X 接口触发速率限制"}
              </div>
              {status?.lastError && <p className="break-words">{status.lastError}</p>}
            </div>
          </div>
        )}

        {/* Collapsible Manual Cookie Fallback */}
        {cookiePanelOpen && (
          <form
            onSubmit={(event) => void handleSaveManualCookie(event)}
            data-testid="x-manual-cookie-form"
            className="space-y-3 rounded-lg border border-border bg-material-thin p-3.5"
          >
            <div className="space-y-1">
              <label
                htmlFor="x-cookie-header-input"
                className="block text-xs font-medium text-text"
              >
                Cookie 字符串（需包含 auth_token 与 ct0）
              </label>
              <TextArea
                id="x-cookie-header-input"
                value={cookieHeader}
                onChange={(event) => setCookieHeader(event.target.value)}
                placeholder="auth_token=...; ct0=..."
                className="min-h-16 font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="x-auth-token-input"
                  className="block text-xs font-medium text-text-secondary"
                >
                  或分别填写 auth_token
                </label>
                <Input
                  id="x-auth-token-input"
                  type="password"
                  value={authToken}
                  onChange={(event) => setAuthToken(event.target.value)}
                  placeholder="auth_token"
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="x-ct0-input"
                  className="block text-xs font-medium text-text-secondary"
                >
                  ct0
                </label>
                <Input
                  id="x-ct0-input"
                  type="password"
                  value={ct0}
                  onChange={(event) => setCt0(event.target.value)}
                  placeholder="ct0"
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-xs text-text-tertiary">
                凭据仅保存在本机加密存储中，不会上传至第三方服务。
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setCookiePanelOpen(false)}
                >
                  收起
                </Button>
                <Button type="submit" size="sm" variant="primary" isLoading={isSavingCookie}>
                  保存 Cookie
                </Button>
              </div>
            </div>
          </form>
        )}

        {/* Quick-subscribe section when connected */}
        {isConnected && (
          <div className="space-y-4 border-t border-border pt-4" data-testid="x-quick-subscribe">
            <div>
              <h4 className="text-sm font-semibold text-text">快速订阅 X 内容源</h4>
              <p className="mt-0.5 text-xs text-text-secondary">
                一键添加到「社交媒体（SocialMedia）」视图，保留本地已读状态与全文搜索。
              </p>
            </div>

            {/* Core timelines & bookmarks */}
            <div className="space-y-2">
              {QUICK_SOURCES.map((source) => {
                const key = source.url.toLowerCase()
                const isSubscribed = subscribedCanonicalUrls.has(key)
                const isSubscribing = Boolean(subscribingUrls[key])

                return (
                  <div
                    key={source.url}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-material-ultra-thin px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <i
                        className={cn(source.icon, "mt-0.5 size-4 shrink-0 text-text-secondary")}
                      />
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-text">{source.label}</span>
                          {source.badge && (
                            <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                              {source.badge}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-text-secondary">{source.description}</p>
                        <code className="block text-[11px] text-text-tertiary">{source.url}</code>
                      </div>
                    </div>

                    <Button
                      size="sm"
                      variant={isSubscribed ? "outline" : "primary"}
                      disabled={isSubscribed}
                      isLoading={isSubscribing}
                      onClick={() => void subscribeToXSource(source.url, source.title)}
                      buttonClassName="shrink-0"
                    >
                      {isSubscribed ? (
                        <>
                          <i className="i-mgc-check-cute-re mr-1 size-3.5" />
                          已订阅
                        </>
                      ) : (
                        <>
                          <i className="i-mgc-add-cute-re mr-1 size-3.5" />
                          订阅
                        </>
                      )}
                    </Button>
                  </div>
                )
              })}
            </div>

            {/* Quick @handle subscribe */}
            <div className="space-y-2 rounded-lg border border-border/70 bg-material-ultra-thin p-3.5">
              <div className="flex items-center gap-1.5 text-sm font-medium text-text">
                <i className="i-mgc-social-x-cute-li size-4 text-text-secondary" />
                <span>订阅指定 X 博主</span>
              </div>
              <form
                onSubmit={(event) => void handleSubscribeHandle(event)}
                className="flex items-center gap-2"
              >
                <Input
                  value={handleInput}
                  onChange={(event) => setHandleInput(event.target.value)}
                  placeholder="输入 @handle 或 https://x.com/handle"
                  aria-label="输入 X 博主用户名"
                  className="h-9 flex-1 text-sm"
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  disabled={!handleInput.trim()}
                  isLoading={Object.entries(subscribingUrls).some(
                    ([url, loading]) => loading && url.startsWith("x://user/"),
                  )}
                  buttonClassName="shrink-0"
                >
                  订阅博主
                </Button>
              </form>
            </div>

            {/* X Lists loader & subscribe */}
            <div className="space-y-2.5 rounded-lg border border-border/70 bg-material-ultra-thin p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-sm font-medium text-text">
                  <i className="i-mgc-list-check-3-cute-re size-4 text-text-secondary" />
                  <span>我的 X Lists</span>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  isLoading={isLoadingLists}
                  onClick={() => void handleLoadUserLists()}
                >
                  <i className="i-mgc-refresh-2-cute-re mr-1.5 size-3.5" />
                  <span>{userLists === null ? "加载我的 X Lists" : "刷新 Lists"}</span>
                </Button>
              </div>

              {userLists === null ? (
                <p className="text-xs text-text-tertiary">
                  按需拉取当前账号创建或关注的 X Lists，可勾选作为独立订阅源。
                </p>
              ) : userLists.length === 0 ? (
                <p className="text-xs text-text-tertiary">当前账号暂未找到可订阅的 X Lists。</p>
              ) : (
                <div className="space-y-2">
                  {userLists.map((list) => {
                    const key = list.sourceUrl.toLowerCase()
                    const isSubscribed = subscribedCanonicalUrls.has(key)
                    const isSubscribing = Boolean(subscribingUrls[key])

                    return (
                      <div
                        key={list.id}
                        className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-background px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-text">
                            <span className="truncate">{list.name}</span>
                            {list.isPrivate && (
                              <span className="rounded bg-fill-secondary px-1.5 py-0.5 text-[10px] font-normal text-text-secondary">
                                私密
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-text-tertiary">
                            {list.ownerHandle && <span>@{list.ownerHandle}</span>}
                            {list.ownerHandle && <span>·</span>}
                            <span>{list.memberCount} 位成员</span>
                          </div>
                          {list.description && (
                            <p className="mt-0.5 line-clamp-1 text-xs text-text-secondary">
                              {list.description}
                            </p>
                          )}
                        </div>

                        <Button
                          size="sm"
                          variant={isSubscribed ? "outline" : "primary"}
                          disabled={isSubscribed}
                          isLoading={isSubscribing}
                          onClick={() => void subscribeToXSource(list.sourceUrl, list.name)}
                          buttonClassName="shrink-0"
                        >
                          {isSubscribed ? "已订阅" : "订阅"}
                        </Button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
