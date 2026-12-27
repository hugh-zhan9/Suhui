export type XSourceKind = "following" | "for-you" | "bookmarks" | "list" | "user"

export const X_URL_SCHEME = "x://" as const
export const X_TIMELINE_FOLLOWING_URL = "x://timeline/following" as const
export const X_TIMELINE_FOR_YOU_URL = "x://timeline/for-you" as const
export const X_BOOKMARKS_URL = "x://bookmarks" as const

type AccountUrl<T extends string> = T | `${T}?account=${string}`

export type XSourceUrl = ParsedXSource["url"]

export type ParsedXSource = { accountId?: string } & (
  | { kind: "following"; url: AccountUrl<typeof X_TIMELINE_FOLLOWING_URL> }
  | { kind: "for-you"; url: AccountUrl<typeof X_TIMELINE_FOR_YOU_URL> }
  | { kind: "bookmarks"; url: AccountUrl<typeof X_BOOKMARKS_URL> }
  | { kind: "list"; listId: string; url: `x://list/${string}` }
  | { kind: "user"; handle: string; url: `x://user/${string}` }
)

export type XAccountConnectionState =
  | "disconnected"
  | "connected"
  | "expired"
  | "verification_required"
  | "rate_limited"

export interface XAccountStatus {
  connected: boolean
  state: XAccountConnectionState
  userHandle: string | null
  userName: string | null
  userAvatar: string | null
  updatedAt: number | null
  lastError: string | null
  retryAfter: number | null
}

export interface XListSummary {
  id: string
  name: string
  description: string | null
  memberCount: number
  subscriberCount: number
  isPrivate: boolean
  ownerHandle: string | null
  ownerName: string | null
  sourceUrl: `x://list/${string}`
}

export interface XReplyMediaItem {
  url: string
  type: "photo" | "video"
  preview_image_url?: string
  width?: number
  height?: number
}

export interface XReplyItem {
  id: string
  entryId: string
  parentId: string | null
  authorName: string
  authorHandle: string
  authorAvatar: string | null
  contentHtml: string
  media: XReplyMediaItem[]
  publishedAt: number
  likeCount: number
  replyCount: number
  fetchedAt: number
}

const X_HANDLE_RE = /^[a-z0-9_]{1,15}$/i
const X_LIST_ID_RE = /^\d{1,30}$/
const X_WEB_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
])
const X_RESERVED_PATHS = new Set([
  "home",
  "explore",
  "notifications",
  "messages",
  "settings",
  "search",
  "compose",
  "i",
  "intent",
  "hashtag",
  "login",
  "logout",
  "signup",
  "tos",
  "privacy",
  "about",
  "help",
  "download",
  "share",
])

export function normalizeXHandle(raw: string): string | null {
  const cleaned = raw.trim().replace(/^@+/, "").toLowerCase()
  if (!X_HANDLE_RE.test(cleaned)) return null
  if (X_RESERVED_PATHS.has(cleaned)) return null
  return cleaned
}

export function normalizeXListId(raw: string): string | null {
  const cleaned = raw.trim()
  if (!X_LIST_ID_RE.test(cleaned)) return null
  return cleaned
}

export function normalizeXAccountId(raw: string | null | undefined): string | null {
  const id = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  return /^[a-z0-9_.-]{1,64}$/.test(id) ? id : null
}

export function xAccountQuery(accountId?: string | null): "" | `?account=${string}` {
  if (accountId == null) return ""
  const id = normalizeXAccountId(accountId)
  if (!id) throw new Error("Invalid X account ID")
  return `?account=${id}`
}

export function parseXAccountQuery(rawQuery: string): { accountId?: string } | null {
  if (!rawQuery) return {}
  if (!rawQuery.startsWith("?")) return null
  const body = rawQuery.slice(1)
  if (!body || body.includes("?") || body.includes("&")) return null
  if (!body.startsWith("account=")) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(body.slice("account=".length))
  } catch {
    return null
  }
  const accountId = normalizeXAccountId(decoded)
  return accountId ? { accountId } : null
}

export function buildXTimelineUrl<K extends "following" | "for-you">(
  kind: K,
  accountId?: string | null,
): AccountUrl<`x://timeline/${K}`> {
  return `x://timeline/${kind}${xAccountQuery(accountId)}`
}

export function buildXBookmarksUrl(accountId?: string | null): AccountUrl<typeof X_BOOKMARKS_URL> {
  return `${X_BOOKMARKS_URL}${xAccountQuery(accountId)}`
}

export function buildXListUrl(listId: string, accountId?: string | null): `x://list/${string}` {
  const normalized = normalizeXListId(listId)
  if (!normalized) {
    throw new Error(`Invalid X list ID: ${listId}`)
  }
  return `x://list/${normalized}${xAccountQuery(accountId)}`
}

export function buildXUserUrl(handle: string): `x://user/${string}` {
  const normalized = normalizeXHandle(handle)
  if (!normalized) {
    throw new Error(`Invalid X handle: ${handle}`)
  }
  return `x://user/${normalized}`
}

export function parseXSourceUrl(url: string | null | undefined): ParsedXSource | null {
  if (!url) return null
  const trimmed = url.trim()
  if (!/^x:\/\//i.test(trimmed)) return null

  if (trimmed.includes("#")) return null
  const queryStart = trimmed.indexOf("?")
  const account = parseXAccountQuery(queryStart === -1 ? "" : trimmed.slice(queryStart))
  if (!account) return null
  const rest = trimmed
    .slice(X_URL_SCHEME.length, queryStart === -1 ? undefined : queryStart)
    .replace(/\/+$/, "")
  const segments = rest.split("/").filter(Boolean)
  if (segments.length === 0) return null

  const head = segments[0]!.toLowerCase()
  if (head === "timeline" && segments.length === 2) {
    const sub = segments[1]!.toLowerCase()
    if (sub === "following") {
      return {
        kind: "following",
        url: buildXTimelineUrl("following", account.accountId),
        ...account,
      }
    }
    if (sub === "for-you" || sub === "for_you" || sub === "foryou") {
      return { kind: "for-you", url: buildXTimelineUrl("for-you", account.accountId), ...account }
    }
    return null
  }

  if (head === "bookmarks" && segments.length === 1) {
    return { kind: "bookmarks", url: buildXBookmarksUrl(account.accountId), ...account }
  }

  if (head === "list" && segments.length === 2) {
    const listId = normalizeXListId(segments[1]!)
    if (!listId) return null
    return { kind: "list", listId, url: buildXListUrl(listId, account.accountId), ...account }
  }

  if (head === "user" && !account.accountId && segments.length === 2) {
    const handle = normalizeXHandle(segments[1]!)
    if (!handle) return null
    return { kind: "user", handle, url: `x://user/${handle}` }
  }

  return null
}

export function isXSourceUrl(url: string | null | undefined): url is XSourceUrl {
  return parseXSourceUrl(url) !== null
}

export function normalizeXSourceInput(input: string): ParsedXSource | null {
  const trimmed = input.trim()
  if (!trimmed) return null

  const direct = parseXSourceUrl(trimmed)
  if (direct) return direct

  if (trimmed.startsWith("@")) {
    const handle = normalizeXHandle(trimmed)
    return handle ? { kind: "user", handle, url: `x://user/${handle}` } : null
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch {
    return null
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return null
  if (!X_WEB_HOSTS.has(parsedUrl.hostname.toLowerCase())) return null

  const segments = parsedUrl.pathname.split("/").filter(Boolean)
  if (segments.length === 0) return null

  if (segments[0]!.toLowerCase() === "i") {
    const sub = segments[1]?.toLowerCase()
    if (sub === "lists" && segments.length === 3) {
      const listId = normalizeXListId(segments[2]!)
      return listId ? { kind: "list", listId, url: `x://list/${listId}` } : null
    }
    if (sub === "bookmarks" && segments.length === 2) {
      return { kind: "bookmarks", url: X_BOOKMARKS_URL }
    }
    return null
  }

  if (segments.length === 1) {
    const handle = normalizeXHandle(segments[0]!)
    return handle ? { kind: "user", handle, url: `x://user/${handle}` } : null
  }

  return null
}

export function isXManualOnlySource(
  urlOrSource: string | ParsedXSource | null | undefined,
): boolean {
  if (!urlOrSource) return false
  const parsed = typeof urlOrSource === "string" ? parseXSourceUrl(urlOrSource) : urlOrSource
  return parsed?.kind === "for-you"
}
