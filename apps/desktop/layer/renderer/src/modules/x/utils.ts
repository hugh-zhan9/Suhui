import type { XAccountConnectionState } from "@suhui/shared/x"
import { isXSourceUrl } from "@suhui/shared/x"
import type { RuntimeXAccountStatus } from "@suhui/store/runtime"

export const X_ACCOUNT_UPDATED_EVENT = "suhui:x-account-updated"

const X_WEB_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
])

const X_TWEET_GUID_RE = /^x:tweet:(\d{1,32})$/i
const X_TWEET_ID_RE = /^\d{1,32}$/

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
