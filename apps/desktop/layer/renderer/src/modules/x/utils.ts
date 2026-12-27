import type { XAccountConnectionState } from "@suhui/shared/x"
import { isXSourceUrl, parseXSourceUrl } from "@suhui/shared/x"
import type { RuntimeXAccountStatus } from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"

export const X_ACCOUNT_UPDATED_EVENT = "suhui:x-account-updated"

const X_WEB_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "m.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "m.twitter.com",
])

const X_TWEET_GUID_RE = /^x:tweet:(\d{1,32})$/i
const X_TWEET_ID_RE = /^\d{1,32}$/
const X_AUTHOR_HANDLE_RE = /^\w{1,15}$/

const X_RESERVED_PATHS = new Set([
  "about",
  "account",
  "bookmarks",
  "compose",
  "download",
  "explore",
  "hashtag",
  "help",
  "home",
  "i",
  "intent",
  "jobs",
  "lists",
  "login",
  "logout",
  "messages",
  "notifications",
  "oauth",
  "privacy",
  "search",
  "settings",
  "share",
  "signup",
  "tos",
])

export function dispatchXAccountUpdated(status?: RuntimeXAccountStatus): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return
  window.dispatchEvent(new CustomEvent(X_ACCOUNT_UPDATED_EVENT, { detail: status ?? null }))
}

export function getXConnectionState(
  status: RuntimeXAccountStatus | null | undefined,
): XAccountConnectionState {
  if (!status) return "disconnected"
  return status.state ?? status.status ?? (status.connected ? "connected" : "disconnected")
}

export function isXAccountWarningState(status: RuntimeXAccountStatus | null | undefined): boolean {
  const state = getXConnectionState(status)
  return state === "expired" || state === "verification_required"
}

export function isXWebUrl(raw: string | null | undefined): boolean {
  if (!raw) return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    return X_WEB_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

export function isXEntry(entry: {
  url?: string | null
  guid?: string | null
  feedUrl?: string | null
}): boolean {
  const guid = entry.guid?.trim() ?? ""
  if (/^x:/i.test(guid)) return true
  if (isXWebUrl(entry.url)) return true
  if (isXWebUrl(guid)) return true
  if (isXSourceUrl(entry.feedUrl)) return true
  return false
}

export function resolveXExternalUrl(entry: {
  url?: string | null
  guid?: string | null
}): string | null {
  if (isXWebUrl(entry.url)) {
    return entry.url!.trim()
  }

  const guid = entry.guid?.trim() ?? ""
  const guidMatch = guid.match(X_TWEET_GUID_RE)
  if (guidMatch?.[1]) {
    return `https://x.com/i/web/status/${guidMatch[1]}`
  }

  if (isXWebUrl(guid)) {
    return guid
  }

  return null
}

export function buildXProfileUrl(handle: string): string | null {
  const cleanHandle = handle.trim().replace(/^@+/, "")
  if (!cleanHandle) return null
  return `https://x.com/${encodeURIComponent(cleanHandle)}`
}

export function buildXReplyPermalink(handle: string, replyId: string): string | null {
  const cleanHandle = handle.trim().replace(/^@+/, "")
  const cleanId = replyId.trim()
  if (!cleanHandle || !X_TWEET_ID_RE.test(cleanId)) return null
  return `https://x.com/${encodeURIComponent(cleanHandle)}/status/${cleanId}`
}

function cleanXAuthorHandle(raw: string | null | undefined): string | null {
  if (!raw) return null
  const cleaned = raw.trim().replace(/^@+/, "")
  if (!X_AUTHOR_HANDLE_RE.test(cleaned)) return null
  if (X_RESERVED_PATHS.has(cleaned.toLowerCase())) return null
  return cleaned
}

function parseXWebUrlSegments(raw: string | null | undefined): string[] | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    if (!X_WEB_HOSTS.has(parsed.hostname.toLowerCase())) return null
    return parsed.pathname
      .split("/")
      .map((seg) => seg.trim())
      .filter(Boolean)
  } catch {
    return null
  }
}

export function extractXAuthorHandle(input: {
  url?: string | null
  authorUrl?: string | null
  author?: string | null
}): string | null {
  const urlSegments = parseXWebUrlSegments(input.url)
  if (
    urlSegments &&
    urlSegments.length >= 3 &&
    urlSegments[1]?.toLowerCase() === "status" &&
    X_TWEET_ID_RE.test(urlSegments[2] ?? "")
  ) {
    const fromTweetUrl = cleanXAuthorHandle(urlSegments[0])
    if (fromTweetUrl) return fromTweetUrl
  }

  const authorUrlSegments = parseXWebUrlSegments(input.authorUrl)
  if (authorUrlSegments) {
    if (authorUrlSegments.length === 1) {
      const fromProfile = cleanXAuthorHandle(authorUrlSegments[0])
      if (fromProfile) return fromProfile
    } else if (
      authorUrlSegments.length >= 3 &&
      authorUrlSegments[1]?.toLowerCase() === "status" &&
      X_TWEET_ID_RE.test(authorUrlSegments[2] ?? "")
    ) {
      const fromAuthorStatus = cleanXAuthorHandle(authorUrlSegments[0])
      if (fromAuthorStatus) return fromAuthorStatus
    }
  }

  const author = input.author?.trim()
  if (author) {
    const exactMatch = /^@(\w{1,15})$/.exec(author)
    if (exactMatch?.[1]) {
      const fromExact = cleanXAuthorHandle(exactMatch[1])
      if (fromExact) return fromExact
    }
    const parenMatch = /\(\s*@(\w{1,15})\s*\)/.exec(author)
    if (parenMatch?.[1]) {
      const fromParen = cleanXAuthorHandle(parenMatch[1])
      if (fromParen) return fromParen
    }
  }

  return null
}

export function normalizeXHandleKey(handle: string): string {
  return handle.trim().replace(/^@+/, "").toLowerCase()
}

export function extractXFeedAccountId(feedUrl?: string | null): string | undefined {
  return parseXSourceUrl(feedUrl)?.accountId
}

function buildAccountHandleKey(handle: string, accountId?: string | null): string {
  const handleKey = normalizeXHandleKey(handle)
  if (!handleKey) return ""
  const accountKey = accountId?.trim().toLowerCase() || "*"
  return `${accountKey}:${handleKey}`
}

function createHandleStore() {
  const handles = new Set<string>()
  const listeners = new Set<() => void>()
  return {
    has(handle: string, accountId?: string | null) {
      return handles.has(buildAccountHandleKey(handle, accountId))
    },
    mark(handle: string, accountId?: string | null) {
      const key = buildAccountHandleKey(handle, accountId)
      if (!key || handles.has(key)) return
      handles.add(key)
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    reset() {
      handles.clear()
      for (const listener of listeners) listener()
    },
  }
}

export const {
  has: isXHandleUnfollowed,
  mark: markXHandleUnfollowed,
  subscribe: subscribeUnfollowedXHandles,
  reset: __resetUnfollowedXHandlesForTest,
} = createHandleStore()

export const {
  has: isXHandleBlocked,
  mark: markXHandleBlocked,
  subscribe: subscribeBlockedXHandles,
  reset: __resetBlockedXHandlesForTest,
} = createHandleStore()

export function normalizeEpochMs(timestamp: number | null | undefined): number | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null
  return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp
}

export function formatXRateLimitReset(
  resetAt: number | null | undefined,
  now: number = Date.now(),
): string | null {
  const resetMs = normalizeEpochMs(resetAt)
  if (!resetMs) return null

  const remainingMs = resetMs - now
  if (remainingMs <= 0) {
    return "现已可重试"
  }

  const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60_000))
  const date = new Date(resetMs)
  const hh = String(date.getHours()).padStart(2, "0")
  const mm = String(date.getMinutes()).padStart(2, "0")
  return `约 ${remainingMinutes} 分钟后恢复（${hh}:${mm}）`
}

export function htmlToPlainText(html: string): string {
  if (!html) return ""
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(html, "text/html")
    for (const node of doc.body.querySelectorAll("script, style, noscript")) {
      node.remove()
    }
    const text = doc.body.textContent ?? ""
    return text.replaceAll(/\s+/g, " ").trim()
  }
  return html
    .replaceAll(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
}

export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0"
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  if (count >= 10_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}K`
  return count.toLocaleString()
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export type XArticleContentState = "full" | "preview" | "stub"

export interface XArticleHydrateMedia {
  url: string
  type: "photo" | "video"
  preview_image_url?: string
  width?: number
  height?: number
  blurhash?: string
}

export interface XArticleHydrateResult {
  entryId: string
  articleId: string | null
  articleState: "full" | "preview"
  title: string
  description: string | null
  content: string
  media: XArticleHydrateMedia[] | null
}

export interface FetchXEntryArticleOptions {
  forceRefresh?: boolean
  target?: "main" | "quote"
}

export interface XExternalLinkItem {
  url: string
  hostname: string
  displayLabel: string
}

type RuntimeXArticleClient = {
  fetchEntryArticle?: (
    entryId: string,
    options?: FetchXEntryArticleOptions,
  ) => Promise<XArticleHydrateResult>
}

const X_ARTICLE_SECTION_RE = /<section\b[^>]+\bclass=["'][^"']*\bx-article\b[^"']*["']/i
const X_ARTICLE_TWEET_RE = /<article\b[^>]+\bclass=["'][^"']*\bx-article-tweet\b[^"']*["']/i
const X_ARTICLE_DATA_ID_ATTR_RE = /<[^>]+\bdata-x-article-id\s*=/i
const X_ARTICLE_DATA_ID_VALUE_RE = /<[^>]+\bdata-x-article-id=["'](\d{1,32})["']/i
const X_ARTICLE_STATE_FULL_RE = /<[^>]+\bdata-x-article-state=["']full["']/i
const X_ARTICLE_STATE_PREVIEW_RE = /<[^>]+\bdata-x-article-state=["']preview["']/i
const X_QUOTE_ID_ATTR_RE = /\bdata-x-quote-id=["'](\d{1,32})["']/i
const X_QUOTE_STATUS_URL_RE =
  /https?:\/\/(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\/\w{1,15}\/status\/(\d{1,32})\b/i
const X_QUOTE_ARTICLE_STATE_FULL_RE = /<[^>]+\bdata-x-quote-article-state=["']full["']/i
const X_QUOTE_ARTICLE_BLOCK_RE =
  /<(?:div|section)\b[^>]+\bclass=["'][^"']*\bx-quote-article\b[^"']*["']|<[^>]+\bdata-x-quote-article-id=/i
const X_QUOTE_ARTICLE_ID_VALUE_RE = /<[^>]+\bdata-x-quote-article-id=["'](\d{1,32})["']/i
const X_ARTICLE_URL_RE =
  /https?:\/\/(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\/(?:i|\w{1,15})\/articles?\/(\d{1,32})\b/i
const X_ARTICLE_DISPLAY_LINK_RE =
  /(?:https?:\/\/)?(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\/(?:i|\w{1,15})\/articles?\/[^\s<"'()]+/gi
const X_ARTICLE_EXACT_DISPLAY_LINK_RE =
  /^(?:https?:\/\/)?(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\/(?:i|\w{1,15})\/articles?\/\S*$/i
const X_ARTICLE_STUB_MAX_EXTRA_CHARS = 15
const X_EXTERNAL_IGNORED_HOSTS = new Set([
  ...X_WEB_HOSTS,
  "t.co",
  "pbs.twimg.com",
  "video.twimg.com",
  "pic.twitter.com",
  "pic.x.com",
])
const X_EXTERNAL_BINARY_EXT_RE =
  /\.(?:jpe?g|png|gif|webp|avif|svg|ico|bmp|mp4|mov|m4v|webm|m3u8|mp3|wav|ogg|m4a|pdf|zip|tar|gz|dmg|pkg|exe)$/i
const MAX_EXTERNAL_LINKS_PER_TWEET = 6

const xArticleAutoAttemptedEntryIds = new Set<string>()
const xArticleInFlightRequests = new Map<string, Promise<XArticleHydrateResult>>()

export function hasAutoAttemptedXArticle(entryId: string): boolean {
  return xArticleAutoAttemptedEntryIds.has(entryId)
}

export function markXArticleAutoAttempted(entryId: string): void {
  xArticleAutoAttemptedEntryIds.add(entryId)
}

export function getInFlightXArticleRequest(
  entryId: string,
): Promise<XArticleHydrateResult> | undefined {
  return xArticleInFlightRequests.get(entryId)
}

export function setInFlightXArticleRequest(
  entryId: string,
  request: Promise<XArticleHydrateResult>,
): void {
  xArticleInFlightRequests.set(entryId, request)
}

export function deleteInFlightXArticleRequest(
  entryId: string,
  request: Promise<XArticleHydrateResult>,
): void {
  if (xArticleInFlightRequests.get(entryId) === request) {
    xArticleInFlightRequests.delete(entryId)
  }
}

/** Test-only helper to clear session-scoped X Article hydration state between test cases. */
export function __resetXArticleAutoHydrateForTest(): void {
  xArticleAutoAttemptedEntryIds.clear()
  xArticleInFlightRequests.clear()
}

export function isXArticleContent(content?: string | null): boolean {
  if (!content) return false
  return (
    X_ARTICLE_SECTION_RE.test(content) ||
    X_ARTICLE_TWEET_RE.test(content) ||
    X_ARTICLE_DATA_ID_ATTR_RE.test(content)
  )
}

export function extractXArticleUrl(input: {
  content?: string | null
  title?: string | null
}): string | null {
  if (input.content) {
    const urlMatch = X_ARTICLE_URL_RE.exec(input.content)
    if (urlMatch?.[1]) {
      return `https://x.com/i/article/${urlMatch[1]}`
    }
    const idMatch = X_ARTICLE_DATA_ID_VALUE_RE.exec(input.content)
    if (idMatch?.[1]) {
      return `https://x.com/i/article/${idMatch[1]}`
    }
  }
  if (input.title) {
    const titleMatch = X_ARTICLE_URL_RE.exec(input.title)
    if (titleMatch?.[1]) {
      return `https://x.com/i/article/${titleMatch[1]}`
    }
  }
  return null
}

function stripArticleDisplayLinks(text: string): string {
  return text.replaceAll(X_ARTICLE_DISPLAY_LINK_RE, " ").replaceAll(/\s+/g, " ").trim()
}

function isBareXArticleStub(content?: string | null, title?: string | null): boolean {
  const hasTitleArticleUrl = Boolean(title && X_ARTICLE_URL_RE.test(title))
  const trimmedContent = content?.trim() ?? ""

  if (!trimmedContent) {
    if (!hasTitleArticleUrl) return false
    return stripArticleDisplayLinks(title ?? "").length <= X_ARTICLE_STUB_MAX_EXTRA_CHARS
  }

  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(trimmedContent, "text/html")
    for (const node of doc.body.querySelectorAll("script, style, noscript, .x-retweet-banner")) {
      node.remove()
    }

    const quoteNodes = Array.from(doc.body.querySelectorAll(".x-quote-tweet"))
    let hasOuterArticleUrl = false
    for (const anchor of doc.body.querySelectorAll("a[href]")) {
      const href = anchor.getAttribute("href") ?? ""
      if (!X_ARTICLE_URL_RE.test(href)) continue
      if (!quoteNodes.some((quote) => quote.contains(anchor))) {
        hasOuterArticleUrl = true
        break
      }
    }
    if (!hasOuterArticleUrl) {
      const clone = doc.body.cloneNode(true) as HTMLElement
      for (const quote of clone.querySelectorAll(".x-quote-tweet")) {
        quote.remove()
      }
      hasOuterArticleUrl = X_ARTICLE_URL_RE.test(clone.textContent ?? "")
    }

    if (!hasOuterArticleUrl && (!hasTitleArticleUrl || quoteNodes.length > 0)) {
      return false
    }

    for (const anchor of doc.body.querySelectorAll("a")) {
      if (quoteNodes.some((quote) => quote.contains(anchor))) continue
      const href = anchor.getAttribute("href") ?? ""
      const text = (anchor.textContent ?? "").trim()
      if (X_ARTICLE_URL_RE.test(href) || X_ARTICLE_EXACT_DISPLAY_LINK_RE.test(text)) {
        anchor.remove()
      }
    }

    const remaining = stripArticleDisplayLinks(doc.body.textContent ?? "")
    return remaining.length <= X_ARTICLE_STUB_MAX_EXTRA_CHARS
  }

  // Regex fallback when DOMParser is unavailable
  const hasQuote = /<blockquote\b[^>]+\bclass=["'][^"']*\bx-quote-tweet\b[^"']*["']/i.test(
    trimmedContent,
  )
  const withoutQuote = trimmedContent.replaceAll(
    /<blockquote\b[^>]+\bclass=["'][^"']*\bx-quote-tweet\b[^"']*["'][^>]*>[\s\S]*?<\/blockquote>/gi,
    " ",
  )
  const hasOuterArticleUrl = X_ARTICLE_URL_RE.test(withoutQuote)
  if (!hasOuterArticleUrl && (!hasTitleArticleUrl || hasQuote)) {
    return false
  }

  const withoutRetweetAndArticleAnchors = trimmedContent
    .replaceAll(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replaceAll(
      /<div\b[^>]+\bclass=["'][^"']*\bx-retweet-banner\b[^"']*["'][^>]*>[\s\S]*?<\/div>/gi,
      " ",
    )
    .replaceAll(/<a\b[^>]+\bhref=["'][^"']*\/i\/article\/\d[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, " ")
    .replaceAll(/<[^>]+>/g, " ")

  const remaining = stripArticleDisplayLinks(withoutRetweetAndArticleAnchors)
  return remaining.length <= X_ARTICLE_STUB_MAX_EXTRA_CHARS
}

export function getXArticleContentState(
  content?: string | null,
  title?: string | null,
): XArticleContentState | null {
  if (content) {
    if (X_ARTICLE_STATE_FULL_RE.test(content)) return "full"
    if (X_ARTICLE_STATE_PREVIEW_RE.test(content)) return "preview"
    if (isXArticleContent(content)) return null
  }
  return isBareXArticleStub(content, title) ? "stub" : null
}

export function needsXArticleHydration(input: {
  content?: string | null
  title?: string | null
}): boolean {
  const state = getXArticleContentState(input.content, input.title)
  return state === "stub" || state === "preview"
}

function findQuoteBlockRange(content: string): { start: number; end: number } | null {
  const opening = /<blockquote\b[^>]*\bclass=["'][^"']*\bx-quote-tweet\b[^"']*["'][^>]*>/i.exec(
    content,
  )
  if (!opening) return null
  let depth = 1
  const afterOpen = opening.index + opening[0].length
  for (const tag of content.slice(afterOpen).matchAll(/<\/?blockquote\b[^>]*>/gi)) {
    depth += tag[0].startsWith("</") ? -1 : 1
    if (depth === 0) {
      return { start: opening.index, end: afterOpen + tag.index + tag[0].length }
    }
  }
  return { start: opening.index, end: content.length }
}

function stripQuoteBlocksHtml(content: string): string {
  let result = content
  while (true) {
    const range = findQuoteBlockRange(result)
    if (!range) break
    result = `${result.slice(0, range.start)} ${result.slice(range.end)}`
  }
  return result
}

export function hasLinkedMainXArticle(content?: string | null, title?: string | null): boolean {
  if (
    content &&
    (X_ARTICLE_STATE_FULL_RE.test(content) || X_ARTICLE_STATE_PREVIEW_RE.test(content))
  ) {
    return false
  }
  const trimmed = content?.trim() ?? ""
  if (trimmed) {
    const withoutQuote = stripQuoteBlocksHtml(trimmed)
    if (X_ARTICLE_URL_RE.test(withoutQuote)) return true
  }
  if (title && X_ARTICLE_URL_RE.test(title) && !findQuoteBlockRange(trimmed)) {
    return true
  }
  return false
}

function extractQuoteBlockHtml(content?: string | null): string | null {
  if (!content) return null
  const range = findQuoteBlockRange(content)
  return range ? content.slice(range.start, range.end) : null
}

function extractQuoteTweetId(quoteHtml: string): string | null {
  const attrMatch = X_QUOTE_ID_ATTR_RE.exec(quoteHtml)
  if (attrMatch?.[1]) return attrMatch[1]
  const statusMatch = X_QUOTE_STATUS_URL_RE.exec(quoteHtml)
  return statusMatch?.[1] ?? null
}

export function getQuotedXArticleState(content?: string | null): XArticleContentState | null {
  const quoteHtml = extractQuoteBlockHtml(content)
  if (!quoteHtml) return null
  if (X_QUOTE_ARTICLE_STATE_FULL_RE.test(quoteHtml)) return "full"
  const quoteTweetId = extractQuoteTweetId(quoteHtml)
  if (!quoteTweetId) return null
  if (X_QUOTE_ARTICLE_BLOCK_RE.test(quoteHtml)) return "preview"
  if (X_ARTICLE_URL_RE.test(quoteHtml)) return "stub"
  return null
}

export function extractQuotedXArticleUrl(content?: string | null): string | null {
  const quoteHtml = extractQuoteBlockHtml(content)
  if (!quoteHtml) return null
  const urlMatch = X_ARTICLE_URL_RE.exec(quoteHtml)
  if (urlMatch?.[1]) return `https://x.com/i/article/${urlMatch[1]}`
  const idMatch = X_QUOTE_ARTICLE_ID_VALUE_RE.exec(quoteHtml)
  if (idMatch?.[1]) return `https://x.com/i/article/${idMatch[1]}`
  const quoteTweetId = extractQuoteTweetId(quoteHtml)
  return quoteTweetId ? `https://x.com/i/web/status/${quoteTweetId}` : null
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return true
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split(".").map(Number)
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 172 && b !== undefined && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b !== undefined && b >= 64 && b <= 127)
    ) {
      return true
    }
  }
  if (host.includes(":")) {
    const clean = host.split("%")[0] ?? host
    if (
      clean === "::1" ||
      clean === "::" ||
      /^fe[89ab][0-9a-f]:/i.test(clean) ||
      /^f[cd][0-9a-f]{2}:/i.test(clean)
    ) {
      return true
    }
  }
  return false
}

function formatExternalLinkLabel(parsed: URL, anchorText: string): string {
  const cleanAnchor = anchorText.replaceAll(/\s+/g, " ").trim()
  const looksLikeRawOrTruncatedUrl =
    !cleanAnchor ||
    /^https?:\/\//i.test(cleanAnchor) ||
    /^[a-z0-9.-]+\.[a-z]{2,}(?:\/|\u2026|\.\.\.)/i.test(cleanAnchor)
  if (!looksLikeRawOrTruncatedUrl && cleanAnchor.length >= 3 && cleanAnchor.length <= 120) {
    return cleanAnchor
  }
  const decodedPath = (() => {
    try {
      return decodeURIComponent(parsed.pathname)
    } catch {
      return parsed.pathname
    }
  })().replace(/\/+$/, "")
  const shortHost = parsed.hostname.replace(/^www\./i, "")
  if (!decodedPath || decodedPath === "/") return shortHost
  const combined = `${shortHost}${decodedPath}`
  return combined.length > 72 ? `${combined.slice(0, 69)}…` : combined
}

export function extractExternalLinksFromTweetHtml(html?: string | null): XExternalLinkItem[] {
  const trimmed = html?.trim()
  if (!trimmed) return []

  const candidates: Array<{ href: string; text: string }> = []
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(trimmed, "text/html")
    for (const anchor of doc.body.querySelectorAll("a[href]")) {
      const href = anchor.getAttribute("href")?.trim() ?? ""
      if (!href) continue
      candidates.push({ href, text: anchor.textContent ?? "" })
    }
  } else {
    for (const match of trimmed.matchAll(
      /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    )) {
      const href = match[1]?.trim() ?? ""
      const text = (match[2] ?? "").replaceAll(/<[^>]+>/g, " ")
      if (href) candidates.push({ href, text })
    }
  }

  const seen = new Set<string>()
  const result: XExternalLinkItem[] = []
  for (const item of candidates) {
    let parsed: URL
    try {
      parsed = new URL(item.href)
    } catch {
      continue
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue
    const hostnameLower = parsed.hostname.toLowerCase()
    if (X_EXTERNAL_IGNORED_HOSTS.has(hostnameLower)) continue
    if (isPrivateOrLocalHostname(hostnameLower)) continue
    if (X_EXTERNAL_BINARY_EXT_RE.test(parsed.pathname)) continue

    parsed.hash = ""
    const normalized = parsed.toString()
    if (seen.has(normalized)) continue
    seen.add(normalized)

    result.push({
      url: normalized,
      hostname: hostnameLower.replace(/^www\./i, ""),
      displayLabel: formatExternalLinkLabel(parsed, item.text),
    })
    if (result.length >= MAX_EXTERNAL_LINKS_PER_TWEET) break
  }

  return result
}

export function sanitizeXArticleErrorMessage(raw: string): string {
  const cleaned = raw
    .replaceAll(/\b(auth_token|ct0|cookie|authorization)\s*[:=]\s*[^\s;,]+/gi, "$1=[redacted]")
    .replaceAll(/\bBearer\s+[\w.~+/=-]+/gi, "Bearer [redacted]")
    .replaceAll(/\s+/g, " ")
    .trim()
  if (!cleaned) return "请求失败，请稍后重试"
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned
}

export async function fetchXEntryArticle(
  entryId: string,
  options?: FetchXEntryArticleOptions,
): Promise<XArticleHydrateResult> {
  const xClient = (runtimeClient as { x?: RuntimeXArticleClient }).x
  const fetcher =
    typeof xClient?.fetchEntryArticle === "function" ? xClient.fetchEntryArticle : null
  if (!fetcher) {
    throw new Error("当前版本暂不支持自动加载 X 长文，请稍后重试或在 X 中阅读")
  }
  return options === undefined
    ? fetcher.call(xClient, entryId)
    : fetcher.call(xClient, entryId, options)
}
