import { Button } from "@suhui/components/ui/button/index.js"
import { getEntry } from "@suhui/store/entry/getter"
import { entryActions } from "@suhui/store/entry/store"
import type { EntryModel } from "@suhui/store/entry/types"
import { cn } from "@suhui/utils/utils"
import { useCallback, useEffect, useRef, useState } from "react"

import type { XArticleHydrateResult } from "./utils"
import {
  deleteInFlightXArticleRequest,
  extractQuotedXArticleUrl,
  extractXArticleUrl,
  fetchXEntryArticle,
  getErrorMessage,
  getInFlightXArticleRequest,
  getQuotedXArticleState,
  getXArticleContentState,
  hasAutoAttemptedXArticle,
  hasLinkedMainXArticle,
  isXWebUrl,
  markXArticleAutoAttempted,
  needsXArticleHydration,
  sanitizeXArticleErrorMessage,
  setInFlightXArticleRequest,
} from "./utils"

export interface XArticleStatusBarProps {
  entryId: string
  content?: string | null
  title?: string | null
  externalUrl?: string | null
  className?: string
}

type HydrateTarget = "main" | "quote"

function getRequestKey(entryId: string, target: HydrateTarget): string {
  return target === "quote" ? `${entryId}:quote` : entryId
}

function isArticleNotFoundError(error: unknown): boolean {
  const message = getErrorMessage(error)
  return /X_ARTICLE_NOT_FOUND|未找到(?:该|引用)推文对应的\s*X\s*长文/i.test(message)
}

function applyHydratedArticleToStore(
  entryId: string,
  result: XArticleHydrateResult,
  target: HydrateTarget,
): void {
  const existing = getEntry(entryId)
  if (!existing) return
  const nextEntry: EntryModel =
    target === "quote"
      ? {
          ...existing,
          content: result.content || existing.content,
          recordKind: "detail",
        }
      : {
          ...existing,
          title: result.title || existing.title,
          description: result.description ?? existing.description,
          content: result.content || existing.content,
          media: result.media ?? existing.media,
          recordKind: "detail",
        }
  entryActions.upsertManyInSession([nextEntry])
}

function resolveReadOnXUrl(input: {
  target: HydrateTarget
  externalUrl?: string | null
  content?: string | null
  title?: string | null
}): string | null {
  if (input.target === "quote") {
    return (
      extractQuotedXArticleUrl(input.content) ??
      (isXWebUrl(input.externalUrl) ? input.externalUrl!.trim() : null)
    )
  }
  if (isXWebUrl(input.externalUrl)) {
    return input.externalUrl!.trim()
  }
  return extractXArticleUrl({ content: input.content, title: input.title })
}

export const XArticleStatusBar = ({
  entryId,
  content,
  title,
  externalUrl,
  className,
}: XArticleStatusBarProps) => {
  const mainContentState = getXArticleContentState(content, title)
  const mainNeedsHydrate = needsXArticleHydration({ content, title })
  const linkedMainArticle = mainContentState === null && hasLinkedMainXArticle(content, title)
  const quoteContentState = getQuotedXArticleState(content)

  const activeTarget: HydrateTarget =
    mainNeedsHydrate || linkedMainArticle
      ? "main"
      : quoteContentState === "stub" || quoteContentState === "preview"
        ? "quote"
        : "main"

  const contentState =
    activeTarget === "quote"
      ? quoteContentState
      : (mainContentState ?? (linkedMainArticle ? "stub" : null))
  const shouldAutoHydrate =
    activeTarget === "quote" ? quoteContentState === "stub" : mainNeedsHydrate || linkedMainArticle
  const silentNotFoundOnAuto = activeTarget === "main" && linkedMainArticle
  const readOnXUrl = resolveReadOnXUrl({ target: activeTarget, externalUrl, content, title })

  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [hydratedState, setHydratedState] = useState<"full" | "preview" | null>(null)
  const [suppressedNotFound, setSuppressedNotFound] = useState(false)

  const currentEntryIdRef = useRef(entryId)
  currentEntryIdRef.current = entryId
  const activeTargetRef = useRef(activeTarget)
  activeTargetRef.current = activeTarget
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runHydrate = useCallback(
    async (
      targetEntryId: string,
      target: HydrateTarget,
      forceRefresh: boolean,
      suppressNotFound: boolean,
    ) => {
      if (!targetEntryId) return
      const requestKey = getRequestKey(targetEntryId, target)

      let request = getInFlightXArticleRequest(requestKey)
      if (request) {
        if (forceRefresh) return
      } else {
        const createdRequest = (async () => {
          const result =
            target === "quote"
              ? await fetchXEntryArticle(
                  targetEntryId,
                  forceRefresh ? { target: "quote", forceRefresh: true } : { target: "quote" },
                )
              : forceRefresh
                ? await fetchXEntryArticle(targetEntryId, { forceRefresh: true })
                : await fetchXEntryArticle(targetEntryId)
          applyHydratedArticleToStore(targetEntryId, result, target)
          return result
        })()
        setInFlightXArticleRequest(requestKey, createdRequest)
        void createdRequest.then(
          () => deleteInFlightXArticleRequest(requestKey, createdRequest),
          () => deleteInFlightXArticleRequest(requestKey, createdRequest),
        )
        request = createdRequest
      }

      if (
        mountedRef.current &&
        currentEntryIdRef.current === targetEntryId &&
        activeTargetRef.current === target
      ) {
        setIsLoading(true)
        setErrorMessage(null)
        setSuppressedNotFound(false)
      }

      try {
        const result = await request
        if (
          mountedRef.current &&
          currentEntryIdRef.current === targetEntryId &&
          activeTargetRef.current === target
        ) {
          setHydratedState(result.articleState)
          setErrorMessage(null)
          setSuppressedNotFound(false)
        }
      } catch (error) {
        if (
          mountedRef.current &&
          currentEntryIdRef.current === targetEntryId &&
          activeTargetRef.current === target
        ) {
          if (suppressNotFound && isArticleNotFoundError(error)) {
            setSuppressedNotFound(true)
            setErrorMessage(null)
          } else {
            setErrorMessage(sanitizeXArticleErrorMessage(getErrorMessage(error)))
          }
        }
      } finally {
        if (
          mountedRef.current &&
          currentEntryIdRef.current === targetEntryId &&
          activeTargetRef.current === target
        ) {
          setIsLoading(false)
        }
      }
    },
    [],
  )

  useEffect(() => {
    setIsLoading(false)
    setErrorMessage(null)
    setHydratedState(null)
    setSuppressedNotFound(false)
  }, [entryId, activeTarget])

  useEffect(() => {
    const requestKey = getRequestKey(entryId, activeTarget)
    if (getInFlightXArticleRequest(requestKey)) {
      void runHydrate(entryId, activeTarget, false, silentNotFoundOnAuto)
      return
    }
    if (!shouldAutoHydrate) return
    if (hasAutoAttemptedXArticle(requestKey)) {
      if (silentNotFoundOnAuto) setSuppressedNotFound(true)
      return
    }
    markXArticleAutoAttempted(requestKey)
    void runHydrate(entryId, activeTarget, false, silentNotFoundOnAuto)
  }, [entryId, activeTarget, shouldAutoHydrate, silentNotFoundOnAuto, runHydrate])

  const effectiveState = contentState === "full" ? "full" : (hydratedState ?? contentState)

  if (isLoading) {
    return (
      <div
        role="status"
        data-testid="x-article-status-bar"
        data-state="loading"
        data-target={activeTarget}
        className={cn(
          "inline-flex items-center gap-2 rounded-full border border-border/70 bg-fill-quaternary/70 px-3 py-1.5 text-xs text-text-secondary",
          className,
        )}
      >
        <i className="i-mgc-loading-3-cute-re size-3.5 animate-spin text-accent" />
        <span>{activeTarget === "quote" ? "正在加载引用 X 长文…" : "正在加载 X 长文全文…"}</span>
      </div>
    )
  }

  if (effectiveState === "full" || suppressedNotFound) {
    return null
  }

  const isError = errorMessage !== null
  if (!isError && effectiveState !== "preview" && effectiveState !== "stub") {
    return null
  }

  const isQuote = activeTarget === "quote"
  const actionLabel = isQuote
    ? isError || hydratedState === "preview"
      ? "重试加载引用长文"
      : "展开引用长文"
    : isError || effectiveState === "stub" || hydratedState === "preview"
      ? "重试加载长文"
      : "刷新长文"

  const statusHeading = isError
    ? isQuote
      ? "未能加载引用 X 长文全文"
      : "未能加载 X 长文全文"
    : effectiveState === "preview"
      ? isQuote
        ? hydratedState === "preview"
          ? "当前仅获取到引用 X 长文预览内容"
          : "引用了 X 长文（当前显示预览）"
        : hydratedState === "preview"
          ? "当前仅获取到 X 长文预览内容"
          : "当前显示为 X 长文预览"
      : isQuote
        ? "引用推文包含 X 长文链接，尚未加载全文"
        : "检测到 X 长文链接，尚未加载全文"

  return (
    <div
      role={isError ? "alert" : "status"}
      data-testid="x-article-status-bar"
      data-state={isError ? "error" : effectiveState}
      data-target={activeTarget}
      className={cn(
        "flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs",
        isError
          ? "border-amber-500/30 bg-amber-500/5 text-text"
          : "border-border/80 bg-fill-quaternary/60 text-text",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <i
          className={cn(
            "mt-0.5 size-4 shrink-0",
            isError
              ? "i-mgc-warning-cute-re text-amber-500"
              : "i-mgc-docment-cute-re text-text-secondary",
          )}
        />
        <div className="min-w-0 space-y-0.5">
          <div className="font-medium leading-snug text-text">{statusHeading}</div>
          {isError && errorMessage && (
            <p
              data-testid="x-article-error-message"
              className="select-text break-words text-text-secondary"
            >
              {errorMessage}
            </p>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="x-article-retry-btn"
          onClick={() =>
            void runHydrate(
              entryId,
              activeTarget,
              isQuote ? isError || hydratedState === "preview" : true,
              false,
            )
          }
        >
          <i className="i-mgc-refresh-2-cute-re mr-1.5 size-3.5" />
          <span>{actionLabel}</span>
        </Button>

        {readOnXUrl && (
          <a
            href={readOnXUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="x-article-open-in-x"
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:border-border/80 hover:bg-fill-tertiary hover:text-text"
          >
            <span>在 X 中阅读</span>
            <i className="i-mgc-external-link-cute-re size-3 text-text-tertiary" />
          </a>
        )}
      </div>
    </div>
  )
}
