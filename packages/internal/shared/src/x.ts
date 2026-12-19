export type XSourceKind = "following" | "for-you" | "bookmarks" | "list" | "user"

export const X_URL_SCHEME = "x://" as const
export const X_TIMELINE_FOLLOWING_URL = "x://timeline/following" as const
export const X_TIMELINE_FOR_YOU_URL = "x://timeline/for-you" as const
export const X_BOOKMARKS_URL = "x://bookmarks" as const

export type XSourceUrl =
  | typeof X_TIMELINE_FOLLOWING_URL
  | typeof X_TIMELINE_FOR_YOU_URL
  | typeof X_BOOKMARKS_URL
  | `x://list/${string}`
  | `x://user/${string}`

export type ParsedXSource =
  | { kind: "following"; url: typeof X_TIMELINE_FOLLOWING_URL }
  | { kind: "for-you"; url: typeof X_TIMELINE_FOR_YOU_URL }
  | { kind: "bookmarks"; url: typeof X_BOOKMARKS_URL }
  | { kind: "list"; listId: string; url: `x://list/${string}` }
  | { kind: "user"; handle: string; url: `x://user/${string}` }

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

export function buildXTimelineUrl(kind: "following" | "for-you"): XSourceUrl {
  return kind === "following" ? X_TIMELINE_FOLLOWING_URL : X_TIMELINE_FOR_YOU_URL
}

export function buildXBookmarksUrl(): typeof X_BOOKMARKS_URL {
  return X_BOOKMARKS_URL
}

export function buildXListUrl(listId: string): `x://list/${string}` {
  const normalized = normalizeXListId(listId)
  if (!normalized) {
    throw new Error(`Invalid X list ID: ${listId}`)
  }
  return `x://list/${normalized}`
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

  const rest = trimmed.slice(X_URL_SCHEME.length).replace(/\/+$/, "")
  const segments = rest.split("/").filter(Boolean)
  if (segments.length === 0) return null

  const head = segments[0]!.toLowerCase()
  if (head === "timeline" && segments.length === 2) {
    const sub = segments[1]!.toLowerCase()
    if (sub === "following") {
      return { kind: "following", url: X_TIMELINE_FOLLOWING_URL }
    }
    if (sub === "for-you") {
      return { kind: "for-you", url: X_TIMELINE_FOR_YOU_URL }
    }
    return null
  }

  if (head === "bookmarks" && segments.length === 1) {
    return { kind: "bookmarks", url: X_BOOKMARKS_URL }
  }

  if (head === "list" && segments.length === 2) {
    const listId = normalizeXListId(segments[1]!)
    if (!listId) return null
    return { kind: "list", listId, url: `x://list/${listId}` }
  }

  if (head === "user" && segments.length === 2) {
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
