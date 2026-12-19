import type { XAccountConnectionState } from "@suhui/shared/x"
import { isXSourceUrl } from "@suhui/shared/x"
import type { RuntimeXAccountStatus } from "@suhui/store/runtime"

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

const unfollowedXHandles = new Set<string>()
const unfollowedXHandleListeners = new Set<() => void>()

export function normalizeXHandleKey(handle: string): string {
  return handle.trim().replace(/^@+/, "").toLowerCase()
}

export function isXHandleUnfollowed(handle: string): boolean {
  const key = normalizeXHandleKey(handle)
  return key ? unfollowedXHandles.has(key) : false
}

export function markXHandleUnfollowed(handle: string): void {
  const key = normalizeXHandleKey(handle)
  if (!key || unfollowedXHandles.has(key)) return
  unfollowedXHandles.add(key)
  for (const listener of unfollowedXHandleListeners) {
    listener()
  }
}

export function subscribeUnfollowedXHandles(listener: () => void): () => void {
  unfollowedXHandleListeners.add(listener)
  return () => {
    unfollowedXHandleListeners.delete(listener)
  }
}

/** Test-only helper to clear session-scoped unfollowed handles between test cases. */
export function __resetUnfollowedXHandlesForTest(): void {
  unfollowedXHandles.clear()
  for (const listener of unfollowedXHandleListeners) {
    listener()
  }
}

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
