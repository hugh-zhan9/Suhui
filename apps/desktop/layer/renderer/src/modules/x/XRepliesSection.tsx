import { Button } from "@suhui/components/ui/button/index.js"
import type { SupportedActionLanguage } from "@suhui/shared"
import { IN_ELECTRON } from "@suhui/shared/constants"
import type { XReplyItem } from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { translationSyncService } from "@suhui/store/translation/store"
import { cn } from "@suhui/utils/utils"
import { useCallback, useEffect, useRef, useState } from "react"

import { useActionLanguage } from "~/atoms/settings/general"
import { RelativeTime } from "~/components/ui/datetime"
import { HTML } from "~/components/ui/markdown/HTML"
import { Media } from "~/components/ui/media/Media"
import { copyToClipboard } from "~/lib/clipboard"
import type { TextSelectionEvent } from "~/lib/simple-text-selection"
import { getArticleSelectionOffsets } from "~/lib/simple-text-selection"
import { toast } from "~/lib/toast"
import { extractSurroundingSentence } from "~/lib/vocab-echo"

import {
  buildXProfileUrl,
  buildXReplyPermalink,
  formatCompactCount,
  getErrorMessage,
  htmlToPlainText,
} from "./utils"

export interface XReplyVocabLookupRequest {
  selection: TextSelectionEvent
  sentence: string
  paragraph: string
  translation: string | null
}

export interface XRepliesSectionProps {
  entryId: string
  className?: string
  onLookupVocab?: (request: XReplyVocabLookupRequest) => void
}

interface ReplyTranslationState {
  loading: boolean
  text: string | null
  visible: boolean
}

interface ActiveReplySelection {
  replyId: string
  request: XReplyVocabLookupRequest
}

const REPLY_LOOKUP_VIEWPORT_PADDING = 12
const REPLY_LOOKUP_PILL_WIDTH = 84
const REPLY_LOOKUP_PILL_HEIGHT = 34

function clampReplyCoord(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function getReplyViewport() {
  if (typeof window === "undefined") return { width: 1024, height: 768 }
  const width =
    typeof window.innerWidth === "number" &&
    Number.isFinite(window.innerWidth) &&
    window.innerWidth > 0
      ? window.innerWidth
      : 1024
  const height =
    typeof window.innerHeight === "number" &&
    Number.isFinite(window.innerHeight) &&
    window.innerHeight > 0
      ? window.innerHeight
      : 768
  return { width, height }
}

export const XRepliesSection = ({ entryId, className, onLookupVocab }: XRepliesSectionProps) => {
  const actionLanguage = useActionLanguage() as SupportedActionLanguage
  const [replies, setReplies] = useState<XReplyItem[]>([])
  const [hasLoadedCache, setHasLoadedCache] = useState(false)
  const [hasFetchedRemote, setHasFetchedRemote] = useState(false)
  const [isCollapsed, setIsCollapsed] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [translations, setTranslations] = useState<Record<string, ReplyTranslationState>>({})
  const [activeReplySelection, setActiveReplySelection] = useState<ActiveReplySelection | null>(
    null,
  )

  const currentEntryIdRef = useRef(entryId)
  currentEntryIdRef.current = entryId
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lookupPillRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    let active = true
    setReplies([])
    setHasLoadedCache(false)
    setHasFetchedRemote(false)
    setIsCollapsed(false)
    setIsLoading(false)
    setErrorMessage(null)
    setCopiedId(null)
    setTranslations({})
    setActiveReplySelection(null)

    void runtimeClient.x
      .getCachedReplies(entryId)
      .then((cached) => {
        if (!active || currentEntryIdRef.current !== entryId) return
        setReplies(Array.isArray(cached) ? cached : [])
        setHasLoadedCache(true)
      })
      .catch(() => {
        if (!active || currentEntryIdRef.current !== entryId) return
        setHasLoadedCache(true)
      })

    return () => {
      active = false
    }
  }, [entryId])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!onLookupVocab) {
      setActiveReplySelection(null)
    }
  }, [onLookupVocab])

  useEffect(() => {
    if (!activeReplySelection) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActiveReplySelection(null)
    }
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && lookupPillRef.current?.contains(event.target)) return
      setActiveReplySelection(null)
    }
    const handleScroll = () => {
      setActiveReplySelection(null)
    }
    window.addEventListener?.("keydown", handleKeyDown)
    window.addEventListener?.("pointerdown", handlePointerDown, true)
    window.addEventListener?.("scroll", handleScroll, true)
    return () => {
      window.removeEventListener?.("keydown", handleKeyDown)
      window.removeEventListener?.("pointerdown", handlePointerDown, true)
      window.removeEventListener?.("scroll", handleScroll, true)
    }
  }, [activeReplySelection])

  const handleReplyMouseUp = useCallback(
    (reply: XReplyItem, event: React.MouseEvent<HTMLDivElement>) => {
      if (!onLookupVocab) return
      const sel = typeof window !== "undefined" ? window.getSelection?.() : null
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setActiveReplySelection(null)
        return
      }
      const container = event.currentTarget
      let range: Range
      try {
        range = sel.getRangeAt(0)
      } catch {
        setActiveReplySelection(null)
        return
      }
      if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
        return
      }
      const selectedText = sel.toString().trim()
      if (!selectedText) {
        setActiveReplySelection(null)
        return
      }
      const offsets = getArticleSelectionOffsets(container, range)
      const extracted = extractSurroundingSentence(container, range)
      const rawRect = range.getBoundingClientRect()
      const rect = {
        top: rawRect.top,
        right: rawRect.right,
        bottom: rawRect.bottom,
        left: rawRect.left,
        width: rawRect.width,
        height: rawRect.height,
      }
      const replyTranslationState = translations[reply.id]
      const replyTranslation =
        replyTranslationState?.visible && replyTranslationState.text
          ? replyTranslationState.text
          : extracted.translation

      setActiveReplySelection({
        replyId: reply.id,
        request: {
          selection: {
            selectedText,
            ...offsets,
            timestamp: Date.now(),
            rect,
          },
          sentence: extracted.sentence || selectedText,
          paragraph: extracted.paragraph || selectedText,
          translation: replyTranslation,
        },
      })
    },
    [onLookupVocab, translations],
  )

  const handleFetchReplies = useCallback(
    async (forceRefresh: boolean) => {
      const targetEntryId = entryId
      setIsCollapsed(false)
      setIsLoading(true)
      setErrorMessage(null)
      try {
        const fetched = await runtimeClient.x.fetchEntryReplies(targetEntryId, {
          forceRefresh,
        })
        if (currentEntryIdRef.current !== targetEntryId) return
        setReplies(Array.isArray(fetched) ? fetched : [])
        setHasFetchedRemote(true)
      } catch (error) {
        if (currentEntryIdRef.current !== targetEntryId) return
        const message = getErrorMessage(error)
        setErrorMessage(message)
        toast.error("加载热门回复失败", {
          description: message,
        })
      } finally {
        if (currentEntryIdRef.current === targetEntryId) {
          setIsLoading(false)
        }
      }
    },
    [entryId],
  )

  const handleCopyReply = useCallback(async (reply: XReplyItem) => {
    const plain = htmlToPlainText(reply.contentHtml)
    if (!plain) return
    await copyToClipboard(plain)
    setCopiedId(reply.id)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      setCopiedId((current) => (current === reply.id ? null : current))
    }, 1600)
  }, [])

  const handleTranslateReply = useCallback(
    async (reply: XReplyItem) => {
      const existing = translations[reply.id]
      if (existing?.loading) return
      if (existing?.text !== null && existing?.text !== undefined) {
        setTranslations((prev) => ({
          ...prev,
          [reply.id]: { ...existing, visible: !existing.visible },
        }))
        return
      }

      const plain = htmlToPlainText(reply.contentHtml)
      if (!plain) return

      const targetEntryId = entryId
      setTranslations((prev) => ({
        ...prev,
        [reply.id]: { loading: true, text: null, visible: true },
      }))

      try {
        const result = await translationSyncService.translateText({
          text: plain,
          language: actionLanguage,
        })
        if (currentEntryIdRef.current !== targetEntryId) return
        setTranslations((prev) => ({
          ...prev,
          [reply.id]: {
            loading: false,
            text: result.translatedText,
            visible: true,
          },
        }))
      } catch (error) {
        if (currentEntryIdRef.current !== targetEntryId) return
        setTranslations((prev) => {
          const next = { ...prev }
          delete next[reply.id]
          return next
        })
        toast.error("翻译回复失败", {
          description: getErrorMessage(error),
        })
      }
    },
    [actionLanguage, entryId, translations],
  )

  const hasReplies = replies.length > 0
  const showRefreshAction = hasReplies || hasFetchedRemote
  const toggleCollapsed = useCallback(() => {
    setIsCollapsed((prev) => {
      if (!prev) setActiveReplySelection(null)
      return !prev
    })
  }, [])

  return (
    <section
      data-testid="x-replies-section"
      className={cn(
        "mt-6 rounded-xl border border-border bg-material-ultra-thin p-4",
        !isCollapsed && "space-y-3",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {showRefreshAction ? (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!isCollapsed}
            className="flex items-center gap-2 rounded-md py-0.5 text-left transition-opacity hover:opacity-80"
          >
            <i className="i-mgc-social-x-cute-re size-4 text-text-secondary" />
            <h3 className="text-sm font-semibold text-text">热门回复</h3>
            {hasReplies && (
              <span className="rounded-full bg-fill-secondary px-2 py-0.5 text-xs tabular-nums text-text-secondary">
                {replies.length} 条
              </span>
            )}
          </button>
        ) : (
          <div className="flex items-center gap-2">
            <i className="i-mgc-social-x-cute-re size-4 text-text-secondary" />
            <h3 className="text-sm font-semibold text-text">热门回复</h3>
          </div>
        )}

        <div className="flex items-center gap-2">
          {showRefreshAction && (
            <Button
              size="sm"
              variant="outline"
              aria-expanded={!isCollapsed}
              onClick={toggleCollapsed}
            >
              <i
                className={cn(
                  "mr-1 size-3.5",
                  isCollapsed ? "i-mingcute-down-line" : "i-mingcute-up-line",
                )}
              />
              <span>{isCollapsed ? "展开" : "收起"}</span>
            </Button>
          )}
          <Button
            size="sm"
            variant={showRefreshAction ? "outline" : "primary"}
            isLoading={isLoading}
            onClick={() => void handleFetchReplies(showRefreshAction)}
          >
            <i
              className={cn(
                "mr-1.5 size-3.5",
                showRefreshAction ? "i-mgc-refresh-2-cute-re" : "i-mingcute-down-line",
              )}
            />
            <span>{showRefreshAction ? "刷新回复" : "展开热门回复"}</span>
          </Button>
        </div>
      </div>

      {!isCollapsed && errorMessage && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-lg border border-red/30 bg-red/5 px-3 py-2 text-xs text-text-secondary"
        >
          <span className="select-text break-words">{errorMessage}</span>
          <button
            type="button"
            onClick={() => void handleFetchReplies(true)}
            className="shrink-0 font-medium text-accent hover:underline"
          >
            重试
          </button>
        </div>
      )}

      {!isCollapsed && !hasReplies && hasFetchedRemote && !isLoading && !errorMessage && (
        <p className="py-2 text-center text-xs text-text-tertiary">暂无热门回复</p>
      )}

      {!isCollapsed &&
        !hasReplies &&
        !hasFetchedRemote &&
        hasLoadedCache &&
        !isLoading &&
        !errorMessage && (
          <p className="text-xs text-text-tertiary">
            按需加载该推文下的热门回复，列表刷新不会自动拉取评论。
          </p>
        )}

      {!isCollapsed && hasReplies && (
        <div className="space-y-3">
          {replies.map((reply) => {
            const replyTranslation = translations[reply.id]
            const cleanHandle = reply.authorHandle.trim().replace(/^@+/, "")
            const profileUrl = buildXProfileUrl(reply.authorHandle)
            const permalink = buildXReplyPermalink(reply.authorHandle, reply.id)
            const initial = (reply.authorName || cleanHandle || "X").slice(0, 1).toUpperCase()

            return (
              <article
                key={reply.id}
                data-testid="x-reply-card"
                className="space-y-2.5 rounded-lg border border-border/70 bg-background p-3.5"
              >
                {/* Author meta row */}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    {reply.authorAvatar ? (
                      <img
                        src={reply.authorAvatar}
                        alt={reply.authorName || reply.authorHandle}
                        className="size-8 shrink-0 rounded-full border border-border/60 object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-fill-secondary text-xs font-semibold text-text-secondary">
                        {initial}
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 text-sm">
                        <span className="truncate font-semibold text-text">
                          {reply.authorName || (cleanHandle ? `@${cleanHandle}` : "X")}
                        </span>
                        {profileUrl && (
                          <a
                            href={profileUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="truncate text-xs text-text-tertiary hover:underline"
                          >
                            @{cleanHandle}
                          </a>
                        )}
                        {reply.publishedAt > 0 && (
                          <>
                            <span className="text-xs text-text-quaternary">·</span>
                            <span className="text-xs text-text-tertiary">
                              <RelativeTime date={reply.publishedAt} />
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  {permalink && (
                    <a
                      href={permalink}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="在 X 中查看原回复"
                      className="shrink-0 rounded p-1 text-text-tertiary transition-colors hover:bg-fill-tertiary hover:text-text"
                    >
                      <i className="i-mgc-external-link-cute-re block size-3.5" />
                    </a>
                  )}
                </div>

                {/* Reply HTML body (sanitized through Suhui <HTML>) */}
                <div
                  data-testid="x-reply-body"
                  onMouseUp={
                    onLookupVocab ? (event) => handleReplyMouseUp(reply, event) : undefined
                  }
                >
                  <HTML
                    as="div"
                    className="prose prose-sm max-w-none cursor-auto select-text text-sm leading-relaxed text-text dark:prose-invert prose-p:my-1"
                  >
                    {reply.contentHtml}
                  </HTML>
                </div>

                {/* Inline translation output */}
                {replyTranslation?.visible && replyTranslation.text && (
                  <div
                    data-testid="x-reply-translation"
                    className="select-text whitespace-pre-wrap break-words rounded-md border border-border/60 bg-fill-quaternary px-3 py-2 text-xs leading-relaxed text-text-secondary"
                  >
                    {replyTranslation.text}
                  </div>
                )}

                {/* Media preview */}
                {reply.media && reply.media.length > 0 && (
                  <div
                    className={cn(
                      "grid gap-2",
                      reply.media.length > 1 ? "grid-cols-2" : "grid-cols-1",
                    )}
                  >
                    {reply.media.map((item) => (
                      <div
                        key={item.url}
                        className="overflow-hidden rounded-lg border border-border/50"
                      >
                        <Media
                          src={item.url}
                          type={item.type}
                          previewImageUrl={item.preview_image_url}
                        />
                      </div>
                    ))}
                  </div>
                )}

                {/* Counts & Actions */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-text-tertiary">
                  <div className="flex items-center gap-3 tabular-nums">
                    <span className="inline-flex items-center gap-1" title="点赞数">
                      <i className="i-mgc-star-cute-re size-3.5" />
                      <span>{formatCompactCount(reply.likeCount)}</span>
                    </span>
                    <span className="inline-flex items-center gap-1" title="回复数">
                      <i className="i-mgc-share-forward-cute-re size-3.5" />
                      <span>{formatCompactCount(reply.replyCount)}</span>
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleCopyReply(reply)}
                      className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-text-secondary transition-colors hover:bg-fill-tertiary hover:text-text"
                    >
                      <i
                        className={cn(
                          "size-3.5",
                          copiedId === reply.id ? "i-mgc-check-cute-re" : "i-mgc-copy-cute-re",
                        )}
                      />
                      <span>{copiedId === reply.id ? "已复制" : "复制"}</span>
                    </button>

                    {IN_ELECTRON && (
                      <button
                        type="button"
                        disabled={replyTranslation?.loading}
                        onClick={() => void handleTranslateReply(reply)}
                        className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-text-secondary transition-colors hover:bg-fill-tertiary hover:text-text disabled:opacity-60"
                      >
                        <i
                          className={cn(
                            "size-3.5",
                            replyTranslation?.loading
                              ? "i-mgc-loading-3-cute-re animate-spin"
                              : "i-mgc-translate-2-cute-re",
                          )}
                        />
                        <span>
                          {replyTranslation?.loading
                            ? "翻译中…"
                            : replyTranslation?.visible && replyTranslation.text
                              ? "隐藏译文"
                              : "翻译"}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {onLookupVocab &&
        activeReplySelection &&
        (() => {
          const { rect } = activeReplySelection.request.selection
          const viewport = getReplyViewport()
          const preferredTop = rect.top - REPLY_LOOKUP_PILL_HEIGHT - 8
          const top =
            preferredTop >= REPLY_LOOKUP_VIEWPORT_PADDING
              ? preferredTop
              : Math.min(
                  rect.bottom + 8,
                  Math.max(
                    REPLY_LOOKUP_VIEWPORT_PADDING,
                    viewport.height - REPLY_LOOKUP_PILL_HEIGHT - REPLY_LOOKUP_VIEWPORT_PADDING,
                  ),
                )
          const left = clampReplyCoord(
            rect.left + rect.width / 2 - REPLY_LOOKUP_PILL_WIDTH / 2,
            REPLY_LOOKUP_VIEWPORT_PADDING,
            Math.max(
              REPLY_LOOKUP_VIEWPORT_PADDING,
              viewport.width - REPLY_LOOKUP_PILL_WIDTH - REPLY_LOOKUP_VIEWPORT_PADDING,
            ),
          )
          return (
            <button
              ref={lookupPillRef}
              type="button"
              data-testid="x-reply-vocab-lookup-btn"
              aria-label="查词"
              style={{ top, left }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const { request } = activeReplySelection
                setActiveReplySelection(null)
                onLookupVocab(request)
              }}
              className="fixed z-[70] inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-material-ultra-thick px-3 py-1.5 text-xs font-medium text-text shadow-lg backdrop-blur-background transition-colors hover:bg-fill"
            >
              <i className="i-mgc-book-6-cute-re text-sm" />
              <span>查词</span>
            </button>
          )
        })()}
    </section>
  )
}
