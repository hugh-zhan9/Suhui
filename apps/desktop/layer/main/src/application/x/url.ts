import {
  buildXBookmarksUrl,
  buildXTimelineUrl,
  parseXAccountQuery,
  xAccountQuery,
} from "@suhui/shared/x"

import type { XParsedTweetUrl, XPollMode, XSourceDescriptor } from "./types"

export { normalizeXAccountId } from "@suhui/shared/x"

export const X_SOURCE_PROTOCOL = "x:"

export const X_FOLLOWING_URL = "x://timeline/following" as const
export const X_FOR_YOU_URL = "x://timeline/for-you" as const
export const X_BOOKMARKS_URL = "x://bookmarks" as const

export const X_MIN_BACKGROUND_POLL_INTERVAL_MS = 15 * 60 * 1000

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

const X_HANDLE_PATTERN = /^\w{1,15}$/
const X_NUMERIC_ID_PATTERN = /^\d{1,32}$/

const RESERVED_WEB_PATHS = new Set([
  "about",
  "account",
  "bookmarks",
  "compose",
  "download",
  "explore",
  "hashtag",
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

export function isValidXHandle(handle: string): boolean {
  return X_HANDLE_PATTERN.test(handle)
}

export function normalizeXHandle(raw: string): string | null {
  const trimmed = raw.trim().replace(/^@+/, "")
  if (!X_HANDLE_PATTERN.test(trimmed)) return null
  return trimmed.toLowerCase()
}

export function buildXUserSourceUrl(handle: string): `x://user/${string}` | null {
  const normalized = normalizeXHandle(handle)
  if (!normalized) return null
  return `x://user/${normalized}`
}

export function buildXFollowingSourceUrl(accountId?: string | null) {
  return buildXTimelineUrl("following", accountId)
}

export function buildXForYouSourceUrl(accountId?: string | null) {
  return buildXTimelineUrl("for-you", accountId)
}

export const buildXBookmarksSourceUrl = buildXBookmarksUrl

export function buildXListSourceUrl(
  listId: string,
  accountId?: string | null,
): `x://list/${string}` | null {
  const trimmed = listId.trim()
  if (!X_NUMERIC_ID_PATTERN.test(trimmed)) return null
  return `x://list/${trimmed}${xAccountQuery(accountId)}`
}

function makeDescriptorForHandle(handle: string): XSourceDescriptor | null {
  const normalized = normalizeXHandle(handle)
  if (!normalized) return null
  return {
    kind: "user",
    handle: normalized,
    canonicalUrl: `x://user/${normalized}`,
    webUrl: `https://x.com/${normalized}`,
    defaultPollMode: "background",
  }
}

function makeDescriptorForList(
  listId: string,
  account: { accountId?: string } = {},
): XSourceDescriptor | null {
  const trimmed = listId.trim()
  const canonicalUrl = buildXListSourceUrl(trimmed, account.accountId)
  if (!canonicalUrl) return null
  return {
    ...account,
    kind: "list",
    listId: trimmed,
    canonicalUrl,
    webUrl: `https://x.com/i/lists/${trimmed}`,
    defaultPollMode: "background",
  }
}

function parseCanonicalXProtocol(raw: string): XSourceDescriptor | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== X_SOURCE_PROTOCOL || raw.includes("#")) return null
  const trimmedRaw = raw.trim()
  const queryStart = trimmedRaw.indexOf("?")
  const account = parseXAccountQuery(queryStart === -1 ? "" : trimmedRaw.slice(queryStart))
  if (!account) return null

  const host = parsed.hostname.toLowerCase()
  const segments = parsed.pathname
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean)

  if (host === "timeline") {
    const timelineKind = segments[0]?.toLowerCase()
    if (segments.length !== 1) return null
    if (timelineKind === "following") {
      return {
        kind: "following",
        ...account,
        canonicalUrl: buildXFollowingSourceUrl(account.accountId),
        webUrl: "https://x.com/home",
        defaultPollMode: "background",
      }
    }
    if (timelineKind === "for-you" || timelineKind === "foryou" || timelineKind === "for_you") {
      return {
        kind: "for_you",
        ...account,
        canonicalUrl: buildXForYouSourceUrl(account.accountId),
        webUrl: "https://x.com/home",
        defaultPollMode: "manual",
      }
    }
    return null
  }

  if (host === "bookmarks" && segments.length === 0) {
    return {
      kind: "bookmarks",
      ...account,
      canonicalUrl: buildXBookmarksSourceUrl(account.accountId),
      webUrl: "https://x.com/i/bookmarks",
      defaultPollMode: "background",
    }
  }

  if (host === "list" && segments.length === 1 && segments[0]) {
    return makeDescriptorForList(segments[0], account)
  }

  if (host === "user" && !account.accountId && segments.length === 1 && segments[0]) {
    return makeDescriptorForHandle(segments[0])
  }

  return null
}

function parseXWebUrl(raw: string): XSourceDescriptor | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
  if (!X_WEB_HOSTS.has(parsed.hostname.toLowerCase())) return null

  const segments = parsed.pathname
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean)

  if (segments.length === 0) return null

  const first = segments[0]!.toLowerCase()

  if (first === "home" && segments.length === 1) {
    return {
      kind: "following",
      canonicalUrl: X_FOLLOWING_URL,
      webUrl: "https://x.com/home",
      defaultPollMode: "background",
    }
  }

  if (first === "i") {
    const second = segments[1]?.toLowerCase()
    if (second === "bookmarks" && segments.length === 2) {
      return {
        kind: "bookmarks",
        canonicalUrl: X_BOOKMARKS_URL,
        webUrl: "https://x.com/i/bookmarks",
        defaultPollMode: "background",
      }
    }
    if (second === "lists" && segments.length === 3 && segments[2]) {
      return makeDescriptorForList(segments[2])
    }
    return null
  }

  if (first === "lists" && segments.length === 2 && segments[1]) {
    return makeDescriptorForList(segments[1])
  }

  if (RESERVED_WEB_PATHS.has(first)) return null

  // Single tweet links (/<handle>/status/<id>) are not user feed subscriptions.
  if (segments.length === 1) {
    return makeDescriptorForHandle(segments[0]!)
  }

  // Allow profile sub-tabs like /<handle>/media or /<handle>/highlights? Only /<handle>
  // is treated as a user feed so tweet status links or follower pages are never misparsed.
  return null
}

/**
 * Parses and normalizes canonical `x://...` URLs, bare `@handle` references,
 * and `https://x.com/...` / `https://twitter.com/...` profile, list, bookmark,
 * and home URLs. Leaves `rsshub://twitter/...` untouched (returns `null`).
 */
export function parseXSourceUrl(input: string | null | undefined): XSourceDescriptor | null {
  if (!input) return null
  const trimmed = input.trim()
  if (!trimmed) return null

  if (/^rsshub:/i.test(trimmed)) return null

  if (/^x:\/\//i.test(trimmed)) {
    return parseCanonicalXProtocol(trimmed)
  }

  if (trimmed.startsWith("@")) {
    // Reject email-like or multi-segment strings; require exact `@handle`.
    if (/^@\w{1,15}$/.test(trimmed)) {
      return makeDescriptorForHandle(trimmed)
    }
    return null
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return parseXWebUrl(trimmed)
  }

  // Handle schemeless `x.com/<handle>` or `twitter.com/i/lists/<id>` user input.
  if (/^(?:(?:www|mobile|m)\.)?(?:x\.com|twitter\.com)\//i.test(trimmed)) {
    return parseXWebUrl(`https://${trimmed}`)
  }

  return null
}

export function normalizeXSourceUrl(input: string | null | undefined): string | null {
  return parseXSourceUrl(input)?.canonicalUrl ?? null
}

export function isCanonicalXSourceUrl(input: string | null | undefined): boolean {
  if (!input) return false
  const trimmed = input.trim()
  if (!/^x:\/\//i.test(trimmed)) return false
  return parseCanonicalXProtocol(trimmed) !== null
}

export function isXSourceUrl(input: string | null | undefined): boolean {
  return parseXSourceUrl(input) !== null
}

export function parseXTweetUrl(input: string | null | undefined): XParsedTweetUrl | null {
  if (!input) return null
  const trimmed = input.trim()
  if (!trimmed) return null

  let parsed: URL
  try {
    parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }

  if (!X_WEB_HOSTS.has(parsed.hostname.toLowerCase())) return null

  const segments = parsed.pathname
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean)

  // Support /<handle>/status/<id> and /i/web/status/<id> or /i/status/<id>
  if (segments.length >= 3 && segments[1]?.toLowerCase() === "status" && segments[2]) {
    const tweetId = segments[2]
    if (!X_NUMERIC_ID_PATTERN.test(tweetId)) return null
    const rawHandle = segments[0]!
    const handle = rawHandle.toLowerCase() === "i" ? null : normalizeXHandle(rawHandle)
    if (rawHandle.toLowerCase() !== "i" && !handle) return null
    return {
      handle,
      tweetId,
      canonicalUrl: handle
        ? `https://x.com/${handle}/status/${tweetId}`
        : `https://x.com/i/status/${tweetId}`,
    }
  }

  if (
    segments.length >= 4 &&
    segments[0]?.toLowerCase() === "i" &&
    segments[1]?.toLowerCase() === "web" &&
    segments[2]?.toLowerCase() === "status" &&
    segments[3]
  ) {
    const tweetId = segments[3]
    if (!X_NUMERIC_ID_PATTERN.test(tweetId)) return null
    return {
      handle: null,
      tweetId,
      canonicalUrl: `https://x.com/i/status/${tweetId}`,
    }
  }

  return null
}

export function buildXSourceTitle(
  descriptor: XSourceDescriptor,
  accountHandle?: string | null,
): string {
  const handle = accountHandle && normalizeXHandle(accountHandle)
  const suffix = descriptor.accountId ? ` (${handle ? `@${handle}` : descriptor.accountId})` : ""
  switch (descriptor.kind) {
    case "following": {
      return `X · Following${suffix}`
    }
    case "for_you": {
      return `X · For You${suffix}`
    }
    case "bookmarks": {
      return `X · Bookmarks${suffix}`
    }
    case "list": {
      return `X List #${descriptor.listId}${suffix}`
    }
    case "user": {
      return `@${descriptor.handle}`
    }
  }
}

export function getDefaultXPollPolicy(descriptor: XSourceDescriptor): {
  mode: XPollMode
  minBackgroundIntervalMs: number
} {
  return {
    mode: descriptor.defaultPollMode,
    minBackgroundIntervalMs: X_MIN_BACKGROUND_POLL_INTERVAL_MS,
  }
}
