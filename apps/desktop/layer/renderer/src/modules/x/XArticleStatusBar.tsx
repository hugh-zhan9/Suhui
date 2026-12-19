import { Button } from "@suhui/components/ui/button/index.js"
import { getEntry } from "@suhui/store/entry/getter"
import { entryActions } from "@suhui/store/entry/store"
import type { EntryModel } from "@suhui/store/entry/types"
import { cn } from "@suhui/utils/utils"
import { useCallback, useEffect, useRef, useState } from "react"

import type { XArticleHydrateResult } from "./utils"
import {
  deleteInFlightXArticleRequest,
  extractXArticleUrl,
  fetchXEntryArticle,
  getErrorMessage,
  getInFlightXArticleRequest,
  getXArticleContentState,
  hasAutoAttemptedXArticle,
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

function applyHydratedArticleToStore(entryId: string, result: XArticleHydrateResult): void {
  const existing = getEntry(entryId)
  if (!existing) return
  const nextEntry: EntryModel = {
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
  externalUrl?: string | null
  content?: string | null
  title?: string | null
}): string | null {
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
  const contentState = getXArticleContentState(content, title)
  const shouldHydrate = needsXArticleHydration({ content, title })
  const readOnXUrl = resolveReadOnXUrl({ externalUrl, content, title })

  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [hydratedState, setHydratedState] = useState<"full" | "preview" | null>(null)

  const currentEntryIdRef = useRef(entryId)
  currentEntryIdRef.current = entryId
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runHydrate = useCallback(async (targetEntryId: string, forceRefresh: boolean) => {
    if (!targetEntryId) return

    let request = getInFlightXArticleRequest(targetEntryId)
    if (request) {
      if (forceRefresh) return
    } else {
      const createdRequest = (async () => {
        const result = forceRefresh
          ? await fetchXEntryArticle(targetEntryId, { forceRefresh: true })
          : await fetchXEntryArticle(targetEntryId)
        applyHydratedArticleToStore(targetEntryId, result)
        return result
      })()
      setInFlightXArticleRequest(targetEntryId, createdRequest)
      void createdRequest.then(
        () => deleteInFlightXArticleRequest(targetEntryId, createdRequest),
        () => deleteInFlightXArticleRequest(targetEntryId, createdRequest),
      )
      request = createdRequest
    }

    if (mountedRef.current && currentEntryIdRef.current === targetEntryId) {
      setIsLoading(true)
      setErrorMessage(null)
    }

    try {
      const result = await request
      if (mountedRef.current && currentEntryIdRef.current === targetEntryId) {
        setHydratedState(result.articleState)
        setErrorMessage(null)
      }
    } catch (error) {
      if (mountedRef.current && currentEntryIdRef.current === targetEntryId) {
        setErrorMessage(sanitizeXArticleErrorMessage(getErrorMessage(error)))
      }
    } finally {
      if (mountedRef.current && currentEntryIdRef.current === targetEntryId) {
        setIsLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    setIsLoading(false)
    setErrorMessage(null)
    setHydratedState(null)
  }, [entryId])

  useEffect(() => {
    if (getInFlightXArticleRequest(entryId)) {
      void runHydrate(entryId, false)
      return
    }
    if (!shouldHydrate) return
    if (hasAutoAttemptedXArticle(entryId)) return
    markXArticleAutoAttempted(entryId)
    void runHydrate(entryId, false)
  }, [entryId, shouldHydrate, runHydrate])

  const effectiveState = contentState === "full" ? "full" : (hydratedState ?? contentState)

  if (isLoading) {
    return (
      <div
        role="status"
        data-testid="x-article-status-bar"
        data-state="loading"
        className={cn(
          "inline-flex items-center gap-2 rounded-full border border-border/70 bg-fill-quaternary/70 px-3 py-1.5 text-xs text-text-secondary",
          className,
        )}
      >
        <i className="i-mgc-loading-3-cute-re size-3.5 animate-spin text-accent" />
        <span>正在加载 X 长文全文…</span>
      </div>
    )
  }

  if (effectiveState === "full") {
    return null
  }

  const isError = errorMessage !== null
  if (!isError && effectiveState !== "preview" && effectiveState !== "stub") {
    return null
  }

  const actionLabel =
    isError || effectiveState === "stub" || hydratedState === "preview"
      ? "重试加载长文"
      : "刷新长文"

  return (
    <div
      role={isError ? "alert" : "status"}
      data-testid="x-article-status-bar"
      data-state={isError ? "error" : effectiveState}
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
          <div className="font-medium leading-snug text-text">
            {isError
              ? "未能加载 X 长文全文"
              : effectiveState === "preview"
                ? hydratedState === "preview"
                  ? "当前仅获取到 X 长文预览内容"
                  : "当前显示为 X 长文预览"
                : "检测到 X 长文链接，尚未加载全文"}
          </div>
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
          onClick={() => void runHydrate(entryId, true)}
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
