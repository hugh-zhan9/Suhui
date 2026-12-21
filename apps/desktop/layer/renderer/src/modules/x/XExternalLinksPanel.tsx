import { Button } from "@suhui/components/ui/button/index.js"
import { IN_ELECTRON } from "@suhui/shared/constants"
import { cn } from "@suhui/utils/utils"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { ErrorBoundary } from "~/components/common/ErrorBoundary"
import { ShadowDOM } from "~/components/common/ShadowDOM"
import { HTML } from "~/components/ui/markdown/HTML"
import { ipcServices } from "~/lib/client"
import { normalizeRssContentForRender } from "~/lib/rss-content-normalize"
import { EntryRenderError } from "~/modules/entry-content/components/entry-content/EntryRenderError"

import type { XExternalLinkItem } from "./utils"
import { extractExternalLinksFromTweetHtml, getErrorMessage } from "./utils"

interface ExtractedExternalArticle {
  title: string | null
  siteName: string | null
  byline: string | null
  content: string
}

interface LinkReaderState {
  expanded: boolean
  loading: boolean
  article: ExtractedExternalArticle | null
  error: string | null
}

const MAX_CACHED_LINK_ARTICLES = 30
const externalArticleCache = new Map<string, ExtractedExternalArticle>()

function getCachedExternalArticle(url: string): ExtractedExternalArticle | undefined {
  const hit = externalArticleCache.get(url)
  if (!hit) return undefined
  externalArticleCache.delete(url)
  externalArticleCache.set(url, hit)
  return hit
}

function setCachedExternalArticle(url: string, article: ExtractedExternalArticle): void {
  if (externalArticleCache.has(url)) {
    externalArticleCache.delete(url)
  }
  externalArticleCache.set(url, article)
  if (externalArticleCache.size > MAX_CACHED_LINK_ARTICLES) {
    const oldest = externalArticleCache.keys().next().value
    if (oldest !== undefined) externalArticleCache.delete(oldest)
  }
}

/** Test-only helper to clear cached external link extractions between test cases. */
export function __resetExternalLinkCacheForTest(): void {
  externalArticleCache.clear()
}

function formatReadabilityError(raw: string): string {
  const cleaned = raw.replaceAll(/\s+/g, " ").trim()
  if (!cleaned || /READABILITY_FAILED/i.test(cleaned)) {
    return "未能提取该网页正文（可能是动态应用、反爬或需要登录），建议在浏览器查看。"
  }
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}…` : cleaned
}

export interface XExternalLinksPanelProps {
  entryId: string
  content?: string | null
  className?: string
}

export const XExternalLinksPanel = ({ entryId, content, className }: XExternalLinksPanelProps) => {
  const links = useMemo<XExternalLinkItem[]>(
    () => extractExternalLinksFromTweetHtml(content),
    [content],
  )

  const [stateByUrl, setStateByUrl] = useState<Record<string, LinkReaderState>>({})
  const mountedRef = useRef(true)
  const entryIdRef = useRef(entryId)
  entryIdRef.current = entryId

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setStateByUrl({})
  }, [entryId])

  const loadLinkArticle = useCallback(async (url: string, forceRefresh = false) => {
    const targetEntryId = entryIdRef.current
    if (!forceRefresh) {
      const cached = getCachedExternalArticle(url)
      if (cached) {
        setStateByUrl((prev) => ({
          ...prev,
          [url]: { expanded: true, loading: false, article: cached, error: null },
        }))
        return
      }
    }

    setStateByUrl((prev) => ({
      ...prev,
      [url]: {
        expanded: true,
        loading: true,
        article: prev[url]?.article ?? null,
        error: null,
      },
    }))

    try {
      const fetcher = ipcServices?.reader?.readability
      if (typeof fetcher !== "function") {
        throw new Error("当前环境不支持站内正文提取，请点击右侧在浏览器打开。")
      }
      // Deliberately omit `entryId` so external link extraction never mutates the tweet's metadata.
      const result = await fetcher({ url })
      const rawHtml = result?.content?.trim() ?? ""
      if (!rawHtml) {
        throw new Error("该网页没有可提取的正文内容，建议在浏览器查看。")
      }
      const article: ExtractedExternalArticle = {
        title: result?.title?.trim() || null,
        siteName: result?.siteName?.trim() || null,
        byline: result?.byline?.trim() || null,
        content: normalizeRssContentForRender(rawHtml),
      }
      setCachedExternalArticle(url, article)
      if (mountedRef.current && entryIdRef.current === targetEntryId) {
        setStateByUrl((prev) => ({
          ...prev,
          [url]: { expanded: true, loading: false, article, error: null },
        }))
      }
    } catch (error) {
      if (mountedRef.current && entryIdRef.current === targetEntryId) {
        setStateByUrl((prev) => ({
          ...prev,
          [url]: {
            expanded: true,
            loading: false,
            article: prev[url]?.article ?? null,
            error: formatReadabilityError(getErrorMessage(error)),
          },
        }))
      }
    }
  }, [])

  const toggleLink = useCallback(
    (url: string) => {
      const current = stateByUrl[url]
      if (current?.expanded) {
        setStateByUrl((prev) => ({
          ...prev,
          [url]: {
            expanded: false,
            loading: false,
            article: prev[url]?.article ?? null,
            error: prev[url]?.error ?? null,
          },
        }))
        return
      }
      void loadLinkArticle(url, false)
    },
    [loadLinkArticle, stateByUrl],
  )

  if (!IN_ELECTRON || links.length === 0) return null

  return (
    <section
      data-testid="x-external-links-panel"
      aria-label="推文外链站内阅读"
      className={cn(
        "space-y-2.5 rounded-xl border border-border/80 bg-fill-quaternary/35 p-3.5",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-text-secondary">
        <i className="i-mgc-link-cute-re size-3.5 text-text-tertiary" />
        <span>文中链接</span>
        <span className="text-text-tertiary">· 按需站内阅读</span>
      </div>

      <div className="space-y-2">
        {links.map((item) => {
          const linkState = stateByUrl[item.url]
          const isExpanded = Boolean(linkState?.expanded)
          const isLoading = Boolean(linkState?.loading)
          return (
            <div
              key={item.url}
              data-testid="x-external-link-card"
              className="overflow-hidden rounded-lg border border-border/70 bg-background/80"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="shrink-0 rounded bg-fill-tertiary px-1.5 py-0.5 text-[11px] font-medium text-text-secondary">
                    {item.hostname}
                  </span>
                  <span className="min-w-0 truncate text-xs text-text" title={item.url}>
                    {item.displayLabel}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="x-external-link-toggle"
                    disabled={isLoading}
                    onClick={() => toggleLink(item.url)}
                  >
                    {isLoading ? (
                      <>
                        <i className="i-mgc-loading-3-cute-re mr-1.5 size-3.5 animate-spin text-accent" />
                        <span>提取中…</span>
                      </>
                    ) : isExpanded ? (
                      <>
                        <i className="i-mgc-up-cute-re mr-1 size-3.5" />
                        <span>收起正文</span>
                      </>
                    ) : (
                      <>
                        <i className="i-mgc-docment-cute-re mr-1.5 size-3.5" />
                        <span>展开阅读</span>
                      </>
                    )}
                  </Button>

                  <a
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="在浏览器打开"
                    data-testid="x-external-link-open"
                    className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-background text-text-secondary transition-colors hover:bg-fill-tertiary hover:text-text"
                  >
                    <i className="i-mgc-external-link-cute-re size-3.5" />
                  </a>
                </div>
              </div>

              {isExpanded && (
                <div
                  data-testid="x-external-link-reader"
                  className="border-t border-border/70 px-4 py-3.5"
                >
                  {isLoading && (
                    <div className="flex items-center gap-2 py-4 text-xs text-text-secondary">
                      <i className="i-mgc-loading-3-cute-re size-4 animate-spin text-accent" />
                      <span>正在提取网页正文…</span>
                    </div>
                  )}

                  {!isLoading && linkState?.error && (
                    <div
                      role="alert"
                      data-testid="x-external-link-error"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-text-secondary"
                    >
                      <span className="min-w-0 flex-1">{linkState.error}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid="x-external-link-retry"
                        onClick={() => void loadLinkArticle(item.url, true)}
                      >
                        重试
                      </Button>
                    </div>
                  )}

                  {!isLoading && linkState?.article && (
                    <div className="space-y-3">
                      {(linkState.article.title ||
                        linkState.article.siteName ||
                        linkState.article.byline) && (
                        <header className="space-y-1 border-b border-border/60 pb-2.5">
                          {linkState.article.title && (
                            <h3 className="text-base font-semibold leading-snug text-text">
                              {linkState.article.title}
                            </h3>
                          )}
                          {(linkState.article.siteName || linkState.article.byline) && (
                            <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                              {linkState.article.siteName && (
                                <span>{linkState.article.siteName}</span>
                              )}
                              {linkState.article.siteName && linkState.article.byline && (
                                <span aria-hidden>·</span>
                              )}
                              {linkState.article.byline && <span>{linkState.article.byline}</span>}
                            </div>
                          )}
                        </header>
                      )}

                      <ErrorBoundary fallback={EntryRenderError}>
                        <ShadowDOM injectHostStyles>
                          <HTML
                            as="div"
                            className="prose max-w-none cursor-auto select-text text-sm leading-relaxed dark:prose-invert"
                            contentIdentity={`x-link:${item.url}`}
                          >
                            {linkState.article.content}
                          </HTML>
                        </ShadowDOM>
                      </ErrorBoundary>
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}
