import { Button } from "@suhui/components/ui/button/index.js"
import { Input } from "@suhui/components/ui/input/Input.js"
import { TextArea } from "@suhui/components/ui/input/TextArea.js"
import { FeedViewType } from "@suhui/constants"
import { IN_ELECTRON } from "@suhui/shared/constants"
import type { XAccountConnectionState } from "@suhui/shared/x"
import {
  buildXBookmarksUrl,
  buildXListUrl,
  buildXTimelineUrl,
  buildXUserUrl,
  normalizeXHandle,
  normalizeXSourceInput,
  X_BOOKMARKS_URL,
  X_TIMELINE_FOLLOWING_URL,
  X_TIMELINE_FOR_YOU_URL,
} from "@suhui/shared/x"
import { useFeedStore } from "@suhui/store/feed/store"
import type {
  RuntimeXAccountItem,
  RuntimeXAccountStatus,
  RuntimeXListSummary,
} from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { subscriptionSyncService, useSubscriptionStore } from "@suhui/store/subscription/store"
import { cn } from "@suhui/utils/utils"
import type { FormEvent } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { toast } from "~/lib/toast"
import { SettingSectionTitle } from "~/modules/settings/section"

import {
  dispatchXAccountUpdated,
  formatXRateLimitReset,
  getErrorMessage,
  getXConnectionState,
  isXAccountWarningState,
  X_ACCOUNT_UPDATED_EVENT,
} from "./utils"
import { XAccountBanner } from "./XAccountBanner"

const QUICK_SOURCES = [
  {
    kind: "following" as const,
    unscopedUrl: X_TIMELINE_FOLLOWING_URL,
    baseTitle: "X · Following",
    label: "Following（正在关注）",
    description: "按时间线拉取关注对象的最新推文与长推串",
    icon: "i-mgc-user-3-cute-re",
    badge: null as string | null,
  },
  {
    kind: "for-you" as const,
    unscopedUrl: X_TIMELINE_FOR_YOU_URL,
    baseTitle: "X · For You",
    label: "For You（为你推荐）",
    description: "算法推荐流，仅在进入或手动刷新时拉取，按推文 ID 自动去重",
    icon: "i-mgc-fire-cute-re",
    badge: "手动刷新 / 按需拉取，避免后台空转",
  },
  {
    kind: "bookmarks" as const,
    unscopedUrl: X_BOOKMARKS_URL,
    baseTitle: "X · Bookmarks",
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
  "多账号",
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

function formatAccountDisplayLabel(account: RuntimeXAccountStatus | null | undefined): string {
  if (!account) return "X 账号"
  if (account.userHandle) return `@${account.userHandle}`
  if (account.userName) return account.userName
  if (account.accountId) return account.accountId
  return "X 账号"
}

function buildQuickSourceUrl(
  kind: "following" | "for-you" | "bookmarks",
  accountId: string | null,
): string {
  if (!accountId) {
    if (kind === "following") return X_TIMELINE_FOLLOWING_URL
    if (kind === "for-you") return X_TIMELINE_FOR_YOU_URL
    return X_BOOKMARKS_URL
  }
  if (kind === "bookmarks") return buildXBookmarksUrl(accountId)
  return buildXTimelineUrl(kind, accountId)
}

function buildAccountScopedTitle(baseTitle: string, account: RuntimeXAccountItem | null): string {
  if (!account?.accountId) return baseTitle
  const suffix = account.userHandle ? `@${account.userHandle}` : account.accountId
  return `${baseTitle} (${suffix})`
}

function renderStatusBadge(
  state: XAccountConnectionState,
  status: RuntimeXAccountStatus | null,
  options?: { testId?: string; includeHandle?: boolean },
) {
  const testId = options?.testId
  const includeHandle = options?.includeHandle ?? true

  switch (state) {
    case "connected": {
      return (
        <span
          data-testid={testId}
          className="inline-flex items-center gap-1.5 rounded-full bg-green/10 px-2.5 py-0.5 text-xs font-medium text-green"
        >
          <i className="i-mgc-check-circle-cute-re size-3.5" />
          <span>
            {includeHandle && status?.userHandle ? `已连接 @${status.userHandle}` : "已连接"}
          </span>
        </span>
      )
    }
    case "expired": {
      return (
        <span
          data-testid={testId}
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
          data-testid={testId}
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
          data-testid={testId}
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
          data-testid={testId}
          className="inline-flex items-center gap-1.5 rounded-full bg-fill-secondary px-2.5 py-0.5 text-xs font-medium text-text-secondary"
        >
          <span className="size-1.5 rounded-full bg-text-quaternary" />
          <span>未连接</span>
        </span>
      )
    }
  }
}

function renderTopHeaderBadge(
  accounts: RuntimeXAccountItem[],
  fallbackStatus: RuntimeXAccountStatus | null,
) {
  if (accounts.length <= 1) {
    const single = accounts[0] ?? fallbackStatus
    return renderStatusBadge(getXConnectionState(single), single, {
      testId: "x-status-badge",
      includeHandle: true,
    })
  }

  const warningCount = accounts.filter((acct) => isXAccountWarningState(acct)).length
  if (warningCount > 0) {
    return (
      <span
        data-testid="x-status-badge"
        className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-400"
      >
        <i className="i-mgc-warning-cute-re size-3.5" />
        <span>{`已绑定 ${accounts.length} 个账号 · ${warningCount} 个需重新登录`}</span>
      </span>
    )
  }

  const connectedCount = accounts.filter((acct) => acct.connected).length
  return (
    <span
      data-testid="x-status-badge"
      className="inline-flex items-center gap-1.5 rounded-full bg-green/10 px-2.5 py-0.5 text-xs font-medium text-green"
    >
      <i className="i-mgc-check-circle-cute-re size-3.5" />
      <span>{`已连接 ${connectedCount}/${accounts.length} 个 X 账号`}</span>
    </span>
  )
}

function toAccountItem(
  raw: RuntimeXAccountStatus,
  fallbackId = "",
  isPrimary = true,
): RuntimeXAccountItem {
  return {
    ...raw,
    accountId: raw.accountId ?? fallbackId,
    isPrimary: raw.isPrimary ?? isPrimary,
  }
}

export interface XSettingsSectionProps {
  searchQuery?: string
}

export const XSettingsSection = ({ searchQuery }: XSettingsSectionProps) => {
  const [status, setStatus] = useState<RuntimeXAccountStatus | null>(null)
  const [accounts, setAccounts] = useState<RuntimeXAccountItem[]>([])
  const [primaryAccountId, setPrimaryAccountId] = useState<string | null>(null)
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null)
  const [isLoadingStatus, setIsLoadingStatus] = useState(true)
  const [loginBusyKey, setLoginBusyKey] = useState<string | null>(null)
  const [accountActionBusyKey, setAccountActionBusyKey] = useState<string | null>(null)

  const [cookiePanelOpen, setCookiePanelOpen] = useState(false)
  const [cookieTargetAccountId, setCookieTargetAccountId] = useState<string | null>(null)
  const [cookieHeader, setCookieHeader] = useState("")
  const [authToken, setAuthToken] = useState("")
  const [ct0, setCt0] = useState("")
  const [isSavingCookie, setIsSavingCookie] = useState(false)

  const [userListsByAccount, setUserListsByAccount] = useState<
    Record<string, RuntimeXListSummary[] | null>
  >({})
  const [loadingListsKey, setLoadingListsKey] = useState<string | null>(null)
  const [subscribingUrls, setSubscribingUrls] = useState<Record<string, boolean>>({})
  const [locallySubscribedUrls, setLocallySubscribedUrls] = useState<Set<string>>(() => new Set())
  const [handleInput, setHandleInput] = useState("")
  const selfDispatchedUpdateRef = useRef(false)

  const notifyExternalAccountListeners = useCallback((next?: RuntimeXAccountStatus) => {
    selfDispatchedUpdateRef.current = true
    try {
      dispatchXAccountUpdated(next)
    } finally {
      selfDispatchedUpdateRef.current = false
    }
  }, [])

  const feeds = useFeedStore((state) => state.feeds)
  const subscriptions = useSubscriptionStore((state) => state.data)

  const supportsMultiAccountApi = typeof runtimeClient.x.listAccounts === "function"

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

  const applyAccountsList = useCallback(
    (
      nextAccounts: RuntimeXAccountItem[],
      nextPrimaryId: string | null,
      preferSelectId?: string | null,
    ) => {
      setAccounts(nextAccounts)
      const resolvedPrimary =
        nextAccounts.find((acct) => acct.accountId === nextPrimaryId) ??
        nextAccounts.find((acct) => acct.isPrimary) ??
        nextAccounts[0] ??
        null
      const effectivePrimaryId = resolvedPrimary?.accountId || null
      setPrimaryAccountId(effectivePrimaryId)
      setStatus(resolvedPrimary)
      setSelectedAccountId((prev) => {
        if (preferSelectId && nextAccounts.some((acct) => acct.accountId === preferSelectId)) {
          return preferSelectId
        }
        if (prev !== null && nextAccounts.some((acct) => acct.accountId === prev)) {
          return prev
        }
        return resolvedPrimary?.accountId ?? nextAccounts[0]?.accountId ?? null
      })
    },
    [],
  )

  const applySingleStatus = useCallback((next: RuntimeXAccountStatus | null) => {
    setStatus(next)
    if (!next || getXConnectionState(next) === "disconnected") {
      setAccounts([])
      setPrimaryAccountId(null)
      setSelectedAccountId(null)
      return
    }
    const item = toAccountItem(next, next.accountId ?? "", true)
    setAccounts([item])
    setPrimaryAccountId(item.accountId || null)
    setSelectedAccountId(item.accountId)
  }, [])

  const loadAccountStatus = useCallback(
    async (preferSelectId?: string | null) => {
      setIsLoadingStatus(true)
      try {
        if (supportsMultiAccountApi) {
          const snapshot = await runtimeClient.x.listAccounts()
          applyAccountsList(
            snapshot.accounts ?? [],
            snapshot.primaryAccountId ?? null,
            preferSelectId,
          )
        } else {
          const next = await runtimeClient.x.getAccountStatus()
          applySingleStatus(next)
        }
      } catch (error) {
        toast.error("读取 X 账号状态失败", {
          description: getErrorMessage(error),
        })
      } finally {
        setIsLoadingStatus(false)
      }
    },
    [applyAccountsList, applySingleStatus, supportsMultiAccountApi],
  )

  useEffect(() => {
    void loadAccountStatus()

    const handleAccountUpdated = (event: Event) => {
      if (selfDispatchedUpdateRef.current) return
      const { detail } = event as CustomEvent<RuntimeXAccountStatus | null>
      if (supportsMultiAccountApi) {
        void loadAccountStatus(detail?.accountId ?? undefined)
      } else if (detail) {
        applySingleStatus(detail)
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
  }, [applySingleStatus, loadAccountStatus, supportsMultiAccountApi])

  const selectedAccount = useMemo(
    () =>
      accounts.find((acct) => acct.accountId === selectedAccountId) ??
      accounts.find((acct) => acct.accountId === primaryAccountId) ??
      accounts[0] ??
      null,
    [accounts, primaryAccountId, selectedAccountId],
  )

  const primaryAccount = useMemo(
    () => accounts.find((acct) => acct.isPrimary) ?? accounts[0] ?? null,
    [accounts],
  )

  const effectivePrimaryStatus = primaryAccount ?? status
  const primaryState = getXConnectionState(effectivePrimaryStatus)
  const hasAnySession = accounts.length > 0 || primaryState !== "disconnected"
  const hasAnyConnectedAccount = accounts.some(
    (acct) => Boolean(acct.connected) && getXConnectionState(acct) === "connected",
  )

  const selectedAccountKey = selectedAccount?.accountId || "__primary__"
  const currentUserLists = userListsByAccount[selectedAccountKey] ?? null
  const isLoadingLists = loadingListsKey === selectedAccountKey

  const refreshAfterMutation = useCallback(
    async (updatedAccount: RuntimeXAccountStatus) => {
      if (supportsMultiAccountApi) {
        const snapshot = await runtimeClient.x.listAccounts()
        applyAccountsList(
          snapshot.accounts ?? [],
          snapshot.primaryAccountId ?? null,
          updatedAccount.accountId ?? null,
        )
      } else {
        applySingleStatus(updatedAccount)
      }
      notifyExternalAccountListeners(updatedAccount)
    },
    [applyAccountsList, applySingleStatus, notifyExternalAccountListeners, supportsMultiAccountApi],
  )

  const handleOpenLoginWindow = useCallback(
    async (targetAccountId?: string | null) => {
      const cleanTargetId = targetAccountId?.trim() || null
      if (!IN_ELECTRON) {
        toast.info("独立登录窗口仅支持桌面端，请展开下方「手动粘贴 Cookie」进行绑定")
        setCookieTargetAccountId(cleanTargetId)
        setCookiePanelOpen(true)
        return
      }
      const busyKey = cleanTargetId ?? "__new__"
      setLoginBusyKey(busyKey)
      try {
        const result = cleanTargetId
          ? await runtimeClient.x.openLoginWindow({ accountId: cleanTargetId })
          : await runtimeClient.x.openLoginWindow()
        if (result.status === "authenticated") {
          if (result.account.accountId) {
            setUserListsByAccount((prev) => ({ ...prev, [result.account.accountId!]: null }))
          }
          await refreshAfterMutation(result.account)
          const handleLabel = result.account.userHandle ? ` @${result.account.userHandle}` : ""
          toast.success(`已连接 X 账号${handleLabel}`)
        }
      } catch (error) {
        toast.error("打开 X 登录窗口失败", {
          description: getErrorMessage(error),
        })
      } finally {
        setLoginBusyKey(null)
      }
    },
    [refreshAfterMutation],
  )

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
        const basePayload =
          trimmedAuthToken && trimmedCt0
            ? { authToken: trimmedAuthToken, ct0: trimmedCt0 }
            : { cookieHeader: trimmedHeader }
        const payload = cookieTargetAccountId
          ? { ...basePayload, accountId: cookieTargetAccountId }
          : basePayload
        const next = await runtimeClient.x.saveSession(payload)
        if (next.accountId) {
          setUserListsByAccount((prev) => ({ ...prev, [next.accountId!]: null }))
        }
        await refreshAfterMutation(next)
        setCookieHeader("")
        setAuthToken("")
        setCt0("")
        setCookieTargetAccountId(null)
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
    [authToken, cookieHeader, cookieTargetAccountId, ct0, refreshAfterMutation],
  )

  const handleSetPrimaryAccount = useCallback(
    async (account: RuntimeXAccountItem) => {
      if (!account.accountId || typeof runtimeClient.x.setPrimaryAccount !== "function") return
      setAccountActionBusyKey(`primary:${account.accountId}`)
      try {
        const snapshot = await runtimeClient.x.setPrimaryAccount(account.accountId)
        applyAccountsList(
          snapshot.accounts ?? [],
          snapshot.primaryAccountId ?? null,
          account.accountId,
        )
        const nextPrimary =
          snapshot.accounts.find((item) => item.accountId === snapshot.primaryAccountId) ?? account
        notifyExternalAccountListeners(nextPrimary)
        toast.success(`已将 ${formatAccountDisplayLabel(account)} 设为主账号`)
      } catch (error) {
        toast.error("切换主账号失败", {
          description: getErrorMessage(error),
        })
      } finally {
        setAccountActionBusyKey(null)
      }
    },
    [applyAccountsList, notifyExternalAccountListeners],
  )

  const handleRemoveOrClearAccount = useCallback(
    async (account?: RuntimeXAccountItem | null) => {
      const targetId = account?.accountId || null
      const busyKey = `remove:${targetId ?? "__all__"}`
      setAccountActionBusyKey(busyKey)
      try {
        if (targetId && typeof runtimeClient.x.removeAccount === "function") {
          const snapshot = await runtimeClient.x.removeAccount(targetId)
          setUserListsByAccount((prev) => {
            const next = { ...prev }
            delete next[targetId]
            return next
          })
          applyAccountsList(snapshot.accounts ?? [], snapshot.primaryAccountId ?? null)
          const nextPrimary =
            snapshot.accounts.find((item) => item.accountId === snapshot.primaryAccountId) ?? null
          notifyExternalAccountListeners(nextPrimary ?? undefined)
          toast.success(`已断开 ${formatAccountDisplayLabel(account)} 连接`)
        } else {
          const next = await runtimeClient.x.clearSession()
          setUserListsByAccount({})
          applySingleStatus(next)
          notifyExternalAccountListeners(next)
          toast.success("已断开 X 账号连接")
        }
      } catch (error) {
        toast.error("断开 X 账号失败", {
          description: getErrorMessage(error),
        })
      } finally {
        setAccountActionBusyKey(null)
      }
    },
    [applyAccountsList, applySingleStatus, notifyExternalAccountListeners],
  )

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
    const targetId = selectedAccount?.accountId || null
    const cacheKey = targetId || "__primary__"
    setLoadingListsKey(cacheKey)
    try {
      const lists = targetId
        ? await runtimeClient.x.listUserLists({ accountId: targetId })
        : await runtimeClient.x.listUserLists()
      setUserListsByAccount((prev) => ({ ...prev, [cacheKey]: lists }))
    } catch (error) {
      toast.error("加载 X Lists 失败", {
        description: getErrorMessage(error),
      })
    } finally {
      setLoadingListsKey(null)
    }
  }, [selectedAccount?.accountId])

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

  const isSourceAlreadySubscribed = useCallback(
    (scopedUrl: string, unscopedUrl: string, isPrimarySelected: boolean) => {
      if (subscribedCanonicalUrls.has(scopedUrl.toLowerCase())) return true
      if (isPrimarySelected && subscribedCanonicalUrls.has(unscopedUrl.toLowerCase())) return true
      return false
    },
    [subscribedCanonicalUrls],
  )

  if (!matchesXSearch(searchQuery)) return null

  const singleAccount = accounts.length === 1 ? accounts[0]! : null
  const singleRateLimitResetText = singleAccount
    ? formatXRateLimitReset(singleAccount.rateLimitResetAt ?? singleAccount.retryAfter)
    : formatXRateLimitReset(
        effectivePrimaryStatus?.rateLimitResetAt ?? effectivePrimaryStatus?.retryAfter,
      )

  const selectedScopedAccountId = selectedAccount?.accountId || null
  const isSelectedPrimary = Boolean(selectedAccount?.isPrimary ?? accounts.length <= 1)
  const isSelectedAccountConnected = Boolean(
    selectedAccount &&
    selectedAccount.connected &&
    getXConnectionState(selectedAccount) === "connected",
  )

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
          renderTopHeaderBadge(accounts, effectivePrimaryStatus)
        )}
      </div>

      <div className="space-y-4 rounded-xl border border-border bg-background p-4 shadow-sm">
        {/* Account header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {accounts.length <= 1 && effectivePrimaryStatus?.userAvatar ? (
              <img
                src={effectivePrimaryStatus.userAvatar}
                alt={
                  effectivePrimaryStatus.userHandle
                    ? `@${effectivePrimaryStatus.userHandle}`
                    : "X avatar"
                }
                className="size-10 shrink-0 rounded-full border border-border object-cover"
              />
            ) : (
              <div className="flex size-10 shrink-0 items-center justify-center rounded-full border border-border bg-fill-tertiary text-text">
                <i className="i-mgc-social-x-cute-re size-5" />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-text">
                {accounts.length > 1 ? (
                  <span>{`X 多账号管理（已绑定 ${accounts.length} 个账号）`}</span>
                ) : (
                  <>
                    <span>
                      {effectivePrimaryStatus?.userName ||
                        (effectivePrimaryStatus?.userHandle
                          ? `@${effectivePrimaryStatus.userHandle}`
                          : "X（Twitter）")}
                    </span>
                    {effectivePrimaryStatus?.userHandle && effectivePrimaryStatus?.userName && (
                      <span className="font-normal text-text-secondary">
                        @{effectivePrimaryStatus.userHandle}
                      </span>
                    )}
                    {singleAccount?.accountId && (
                      <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
                        主账号
                      </span>
                    )}
                  </>
                )}
              </div>
              <p className="text-xs text-text-secondary">
                支持绑定多个 X 账号，同时独立订阅各账号的 Following、For You、书签与私密/公开
                Lists。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!hasAnySession ? (
              <Button
                size="sm"
                variant="primary"
                isLoading={loginBusyKey === "__new__"}
                onClick={() => void handleOpenLoginWindow()}
              >
                <i className="i-mgc-social-x-cute-re mr-1.5 size-3.5" />
                <span>登录 X 账号</span>
              </Button>
            ) : (
              <>
                {accounts.length <= 1 && (
                  <Button
                    size="sm"
                    variant="primary"
                    isLoading={loginBusyKey === (singleAccount?.accountId || "__new__")}
                    onClick={() => void handleOpenLoginWindow(singleAccount?.accountId)}
                  >
                    <i className="i-mgc-social-x-cute-re mr-1.5 size-3.5" />
                    <span>重新登录 X 账号</span>
                  </Button>
                )}

                {supportsMultiAccountApi && (
                  <Button
                    size="sm"
                    variant={accounts.length > 1 ? "primary" : "outline"}
                    type="button"
                    data-testid="x-add-account-btn"
                    isLoading={loginBusyKey === "__new__" && accounts.length > 0}
                    onClick={() => void handleOpenLoginWindow(null)}
                  >
                    <i className="i-mgc-add-cute-re mr-1 size-3.5" />
                    <span>添加 X 账号</span>
                  </Button>
                )}
              </>
            )}

            <Button
              size="sm"
              variant="outline"
              type="button"
              onClick={() => {
                setCookieTargetAccountId(null)
                setCookiePanelOpen((open) => !open)
              }}
              aria-expanded={cookiePanelOpen}
            >
              <i className="i-mgc-key-2-cute-re mr-1.5 size-3.5" />
              手动粘贴 Cookie
            </Button>

            {hasAnySession && accounts.length <= 1 && (
              <Button
                size="sm"
                variant="ghost"
                isLoading={accountActionBusyKey !== null}
                onClick={() => void handleRemoveOrClearAccount(singleAccount)}
                buttonClassName="text-red hover:bg-red/10 hover:text-red"
              >
                断开连接
              </Button>
            )}
          </div>
        </div>

        {/* Multi-account card list when >= 2 accounts exist */}
        {accounts.length > 1 && (
          <div className="space-y-2.5" data-testid="x-accounts-list">
            {accounts.map((acct) => {
              const acctState = getXConnectionState(acct)
              const acctResetText = formatXRateLimitReset(acct.rateLimitResetAt ?? acct.retryAfter)
              const isPrimaryBusy = accountActionBusyKey === `primary:${acct.accountId}`
              const isRemoveBusy = accountActionBusyKey === `remove:${acct.accountId}`
              const isReloginBusy = loginBusyKey === acct.accountId

              return (
                <div
                  key={acct.accountId}
                  data-testid="x-account-card"
                  data-account-id={acct.accountId}
                  className="space-y-2 rounded-lg border border-border/80 bg-material-ultra-thin p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      {acct.userAvatar ? (
                        <img
                          src={acct.userAvatar}
                          alt={acct.userHandle ? `@${acct.userHandle}` : acct.accountId}
                          className="size-8 shrink-0 rounded-full border border-border object-cover"
                        />
                      ) : (
                        <div className="flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-fill-tertiary text-text">
                          <i className="i-mgc-social-x-cute-re size-4" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-text">
                          <span className="truncate">
                            {acct.userName || formatAccountDisplayLabel(acct)}
                          </span>
                          {acct.userHandle && acct.userName && (
                            <span className="text-xs text-text-secondary">@{acct.userHandle}</span>
                          )}
                          {acct.isPrimary && (
                            <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent">
                              主账号
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-text-tertiary">ID: {acct.accountId}</div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {renderStatusBadge(acctState, acct, { includeHandle: false })}

                      {!acct.isPrimary && (
                        <Button
                          size="sm"
                          variant="ghost"
                          type="button"
                          isLoading={isPrimaryBusy}
                          disabled={accountActionBusyKey !== null}
                          onClick={() => void handleSetPrimaryAccount(acct)}
                        >
                          设为主账号
                        </Button>
                      )}

                      <Button
                        size="sm"
                        variant={isXAccountWarningState(acct) ? "primary" : "outline"}
                        type="button"
                        isLoading={isReloginBusy}
                        onClick={() => void handleOpenLoginWindow(acct.accountId)}
                      >
                        重新登录
                      </Button>

                      <Button
                        size="sm"
                        variant="ghost"
                        type="button"
                        isLoading={isRemoveBusy}
                        disabled={accountActionBusyKey !== null}
                        onClick={() => void handleRemoveOrClearAccount(acct)}
                        buttonClassName="text-red hover:bg-red/10 hover:text-red"
                      >
                        移除
                      </Button>
                    </div>
                  </div>

                  {(isXAccountWarningState(acct) || acctState === "rate_limited") && (
                    <div
                      className={cn(
                        "rounded-md border px-2.5 py-1.5 text-xs",
                        acctState === "verification_required"
                          ? "border-red/30 bg-red/5 text-red"
                          : "border-amber-500/30 bg-amber-500/5 text-text-secondary",
                      )}
                    >
                      {acctState === "rate_limited" && acctResetText
                        ? `触发限流（${acctResetText}）${acct.lastError ? ` · ${acct.lastError}` : ""}`
                        : acct.lastError || "该账号登录态异常，请重新登录或更新 Cookie。"}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {/* Read-only safety note */}
        <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-fill-quaternary px-3 py-2 text-xs text-text-secondary">
          <i className="i-mgc-safety-certificate-cute-re mt-0.5 size-4 shrink-0 text-text-secondary" />
          <p className="leading-relaxed">
            <span className="font-medium text-text">只读不写安全原则：</span>
            溯洄仅执行低频只读拉取，绝不代发推文、回复、点赞、转发或私信；凭据仅使用应用本地密钥加密保存。未指定账号的旧订阅自动使用主账号。
          </p>
        </div>

        {/* Single-account warning banner & rate limit detail */}
        {accounts.length <= 1 && (
          <>
            <XAccountBanner
              status={effectivePrimaryStatus}
              onAccountUpdated={(next) => {
                void refreshAfterMutation(next)
              }}
            />

            {primaryState === "rate_limited" && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-text-secondary">
                <i className="i-mgc-time-cute-re mt-0.5 size-4 shrink-0 text-amber-500" />
                <div className="select-text space-y-0.5">
                  <div className="font-medium text-text">
                    {singleRateLimitResetText
                      ? `X 接口触发速率限制（${singleRateLimitResetText}）`
                      : "X 接口触发速率限制"}
                  </div>
                  {effectivePrimaryStatus?.lastError && (
                    <p className="break-words">{effectivePrimaryStatus.lastError}</p>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {/* Collapsible Manual Cookie Fallback */}
        {cookiePanelOpen && (
          <form
            onSubmit={(event) => void handleSaveManualCookie(event)}
            data-testid="x-manual-cookie-form"
            className="space-y-3 rounded-lg border border-border bg-material-thin p-3.5"
          >
            {accounts.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-text">
                  {cookieTargetAccountId
                    ? `更新指定账号 Cookie：${formatAccountDisplayLabel(
                        accounts.find((a) => a.accountId === cookieTargetAccountId),
                      )}`
                    : "新增或更新 X 账号（将按 Cookie 自动识别账号，不会覆盖其他账号）"}
                </span>
                {cookieTargetAccountId && (
                  <button
                    type="button"
                    onClick={() => setCookieTargetAccountId(null)}
                    className="text-accent hover:underline"
                  >
                    改为添加新账号
                  </button>
                )}
              </div>
            )}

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
                  onClick={() => {
                    setCookieTargetAccountId(null)
                    setCookiePanelOpen(false)
                  }}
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

        {/* Quick-subscribe section when at least one account is connected */}
        {hasAnyConnectedAccount && selectedAccount && (
          <div className="space-y-4 border-t border-border pt-4" data-testid="x-quick-subscribe">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold text-text">快速订阅 X 内容源</h4>
                <p className="mt-0.5 text-xs text-text-secondary">
                  一键添加到「社交媒体（SocialMedia）」视图，不同账号的订阅源各自独立刷新与去重。
                </p>
              </div>
            </div>

            {/* Account switcher pills when multiple accounts exist */}
            {accounts.length > 1 && (
              <div
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-fill-quaternary p-2"
                data-testid="x-account-switcher"
              >
                <span className="px-1.5 text-xs font-medium text-text-secondary">
                  选择订阅账号：
                </span>
                {accounts.map((acct) => {
                  const isSelected = acct.accountId === selectedAccount.accountId
                  const acctConnected =
                    Boolean(acct.connected) && getXConnectionState(acct) === "connected"

                  return (
                    <button
                      key={acct.accountId}
                      type="button"
                      data-testid={`x-select-account-${acct.accountId}`}
                      aria-pressed={isSelected}
                      onClick={() => setSelectedAccountId(acct.accountId)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                        isSelected
                          ? "border-accent bg-accent/10 text-accent"
                          : "border-border/70 bg-background text-text-secondary hover:bg-fill-tertiary hover:text-text",
                      )}
                    >
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          acctConnected ? "bg-green" : "bg-amber-500",
                        )}
                      />
                      <span>{formatAccountDisplayLabel(acct)}</span>
                      {acct.isPrimary && <span className="text-[10px] opacity-75">(主)</span>}
                    </button>
                  )
                })}
              </div>
            )}

            {!isSelectedAccountConnected ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3.5 py-2.5 text-xs text-text-secondary">
                <span>
                  {`当前所选账号 ${formatAccountDisplayLabel(selectedAccount)} 登录态不可用，请重新登录后再订阅其专属内容源。`}
                </span>
                <Button
                  size="sm"
                  variant="primary"
                  isLoading={loginBusyKey === selectedAccount.accountId}
                  onClick={() => void handleOpenLoginWindow(selectedAccount.accountId)}
                >
                  重新登录
                </Button>
              </div>
            ) : (
              <>
                {/* Core timelines & bookmarks */}
                <div className="space-y-2">
                  {QUICK_SOURCES.map((source) => {
                    const targetUrl = buildQuickSourceUrl(source.kind, selectedScopedAccountId)
                    const targetTitle = buildAccountScopedTitle(source.baseTitle, selectedAccount)
                    const key = targetUrl.toLowerCase()
                    const isSubscribed = isSourceAlreadySubscribed(
                      targetUrl,
                      source.unscopedUrl,
                      isSelectedPrimary,
                    )
                    const isSubscribing = Boolean(subscribingUrls[key])

                    return (
                      <div
                        key={targetUrl}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-material-ultra-thin px-3.5 py-2.5"
                      >
                        <div className="flex min-w-0 items-start gap-2.5">
                          <i
                            className={cn(
                              source.icon,
                              "mt-0.5 size-4 shrink-0 text-text-secondary",
                            )}
                          />
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-text">{source.label}</span>
                              {selectedScopedAccountId && selectedAccount.userHandle && (
                                <span className="rounded bg-fill-secondary px-1.5 py-0.5 text-[11px] font-medium text-text-secondary">
                                  @{selectedAccount.userHandle}
                                </span>
                              )}
                              {source.badge && (
                                <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                                  {source.badge}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-text-secondary">{source.description}</p>
                            <code className="block text-[11px] text-text-tertiary">
                              {targetUrl}
                            </code>
                          </div>
                        </div>

                        <Button
                          size="sm"
                          variant={isSubscribed ? "outline" : "primary"}
                          disabled={isSubscribed}
                          isLoading={isSubscribing}
                          onClick={() => void subscribeToXSource(targetUrl, targetTitle)}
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

                {/* X Lists loader & subscribe */}
                <div className="space-y-2.5 rounded-lg border border-border/70 bg-material-ultra-thin p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-sm font-medium text-text">
                      <i className="i-mgc-list-check-3-cute-re size-4 text-text-secondary" />
                      <span>
                        {accounts.length > 1
                          ? `${formatAccountDisplayLabel(selectedAccount)} 的 X Lists`
                          : "我的 X Lists"}
                      </span>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      isLoading={isLoadingLists}
                      onClick={() => void handleLoadUserLists()}
                    >
                      <i className="i-mgc-refresh-2-cute-re mr-1.5 size-3.5" />
                      <span>{currentUserLists === null ? "加载我的 X Lists" : "刷新 Lists"}</span>
                    </Button>
                  </div>

                  {currentUserLists === null ? (
                    <p className="text-xs text-text-tertiary">
                      按需拉取所选账号创建或关注的 X Lists，可勾选作为独立订阅源。
                    </p>
                  ) : currentUserLists.length === 0 ? (
                    <p className="text-xs text-text-tertiary">当前账号暂未找到可订阅的 X Lists。</p>
                  ) : (
                    <div className="space-y-2">
                      {currentUserLists.map((list) => {
                        const unscopedListUrl = buildXListUrl(list.id)
                        const targetListUrl = selectedScopedAccountId
                          ? buildXListUrl(list.id, selectedScopedAccountId)
                          : list.sourceUrl
                        const targetListTitle = buildAccountScopedTitle(list.name, selectedAccount)
                        const key = targetListUrl.toLowerCase()
                        const isSubscribed = isSourceAlreadySubscribed(
                          targetListUrl,
                          unscopedListUrl,
                          isSelectedPrimary,
                        )
                        const isSubscribing = Boolean(subscribingUrls[key])

                        return (
                          <div
                            key={`${selectedAccountKey}:${list.id}`}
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
                              onClick={() =>
                                void subscribeToXSource(targetListUrl, targetListTitle)
                              }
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
              </>
            )}

            {/* Quick @handle subscribe (account-independent public handle) */}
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
          </div>
        )}
      </div>
    </section>
  )
}
