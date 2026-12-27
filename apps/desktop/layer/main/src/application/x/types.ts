export type XSourceKind = "following" | "for_you" | "bookmarks" | "list" | "user"

export type XPollMode = "background" | "manual"

export type XPollTrigger = "background" | "manual"

export type XSourceDescriptor = { accountId?: string } & (
  | {
      kind: "following"
      canonicalUrl: "x://timeline/following" | `x://timeline/following?account=${string}`
      webUrl: "https://x.com/home"
      defaultPollMode: "background"
    }
  | {
      kind: "for_you"
      canonicalUrl: "x://timeline/for-you" | `x://timeline/for-you?account=${string}`
      webUrl: "https://x.com/home"
      defaultPollMode: "manual"
    }
  | {
      kind: "bookmarks"
      canonicalUrl: "x://bookmarks" | `x://bookmarks?account=${string}`
      webUrl: "https://x.com/i/bookmarks"
      defaultPollMode: "background"
    }
  | {
      kind: "list"
      listId: string
      canonicalUrl: `x://list/${string}`
      webUrl: `https://x.com/i/lists/${string}`
      defaultPollMode: "background"
    }
  | {
      kind: "user"
      handle: string
      canonicalUrl: `x://user/${string}`
      webUrl: `https://x.com/${string}`
      defaultPollMode: "background"
    }
)

export type XParsedTweetUrl = {
  handle: string | null
  tweetId: string
  canonicalUrl: string
}

export type XSessionStatus =
  | "disconnected"
  | "connected"
  | "expired"
  | "verification_required"
  | "rate_limited"

export type XSessionCredentials = {
  authToken: string
  ct0: string
}

export type XSessionProfile = {
  userId?: string | null
  userHandle?: string | null
  userName?: string | null
  userAvatar?: string | null
}

export type XSessionRecord = XSessionCredentials &
  XSessionProfile & {
    updatedAt: number
    lastError?: string | null
    status: XSessionStatus
    rateLimitResetAt?: number | null
  }

export type StoredXSessionRecord = XSessionProfile & {
  encryptedAuthToken: string
  encryptedCt0: string
  updatedAt: number
  lastError?: string | null
  status: XSessionStatus
  rateLimitResetAt?: number | null
}

export type XAccountStatus = XSessionProfile & {
  connected: boolean
  status: XSessionStatus
  updatedAt: number | null
  lastError: string | null
  rateLimitResetAt: number | null
}

/** Matches Suhui's EntryModel `media` item shape (`packages/internal/database/src/schemas/types.ts`). */
export type XEntryMediaModel = {
  url: string
  type: "photo" | "video"
  preview_image_url?: string
  width?: number
  height?: number
  blurhash?: string
}

export type XMediaItem = XEntryMediaModel & {
  mediaKind?: "photo" | "video" | "animated_gif"
  altText?: string
  durationMs?: number
}

export type XUserProfile = {
  id: string
  handle: string
  name: string
  avatarUrl: string | null
  verified?: boolean
  bio?: string | null
  followersCount?: number
  followingCount?: number
  following?: boolean
}

export type XUnfollowUserInput = {
  accountId?: string | null
  userId?: string
  screenName?: string
}

export type XUnfollowResult = {
  ok: true
  userId: string
  screenName: string
  name: string
  alreadyUnfollowed: boolean
}

export interface XBlockUserInput {
  accountId?: string | null
  userId?: string
  screenName?: string
}

export interface XBlockResult {
  ok: true
  userId: string
  screenName: string
  name: string
  removedEntryIds: string[]
  preservedEntryCount: number
}

export type XLinkEntity = {
  url: string
  expandedUrl: string
  displayUrl: string
}

export type XLinkCard = {
  url: string
  title?: string
  description?: string
  domain?: string
  imageUrl?: string
}

export type XEngagementMetrics = {
  likeCount: number
  retweetCount: number
  replyCount: number
  quoteCount: number
  bookmarkCount?: number
  viewCount?: number
}

export type XArticleData = {
  id: string
  url: string
  title: string
  previewText: string
  plainText: string
  contentHtml: string
  hasFullContent: boolean
  coverImage: XMediaItem | null
  media: XMediaItem[]
  publishedAt: number
}

export type XArticleHydrateTarget = "main" | "quote"

export type XArticleState = "full" | "preview"

export type XArticleTweetDetail = {
  tweetId: string
  article: XArticleData
  author: XUserProfile | null
  tweet: XNormalizedTweet | null
}

export type XArticleHydrateResult = {
  entryId: string
  articleId: string | null
  articleState: XArticleState
  title: string
  description: string | null
  content: string
  media: XEntryMediaModel[] | null
}

export type XQuotedTweet = {
  id: string
  url: string
  author: XUserProfile
  text: string
  html: string
  publishedAt: number
  media: XMediaItem[]
  card?: XLinkCard | null
  article?: XArticleData | null
}

export type XNormalizedTweet = {
  id: string
  conversationId: string
  inReplyToStatusId: string | null
  inReplyToUserId: string | null
  url: string
  author: XUserProfile
  text: string
  html: string
  description: string
  publishedAt: number
  lang: string | null
  isLongTweet: boolean
  media: XMediaItem[]
  links: XLinkEntity[]
  hashtags: string[]
  mentions: string[]
  card: XLinkCard | null
  article?: XArticleData | null
  quotedTweet: XQuotedTweet | null
  retweetedBy: XUserProfile | null
  retweetedTweetId: string | null
  metrics: XEngagementMetrics
}

export type XThreadEntry = {
  id: string
  guid: string
  conversationId: string
  url: string
  title: string
  description: string
  contentHtml: string
  author: string
  authorHandle: string
  authorUrl: string
  authorAvatar: string | null
  publishedAt: number
  lang: string | null
  media: XEntryMediaModel[]
  richMedia: XMediaItem[]
  isThread: boolean
  threadTweetIds: string[]
  partCount: number
  retweetedBy: XUserProfile | null
  quotedTweet: XQuotedTweet | null
  card: XLinkCard | null
  article?: XArticleData | null
  metrics: XEngagementMetrics
  parts: XNormalizedTweet[]
}

export type XReplyItem = {
  id: string
  entryId?: string
  parentId: string | null
  conversationId: string
  url: string
  authorName: string
  authorHandle: string
  authorAvatar: string | null
  text: string
  contentHtml: string
  media: XEntryMediaModel[]
  publishedAt: number
  likeCount: number
  replyCount: number
  retweetCount: number
  lang: string | null
}

export type XListSummary = {
  id: string
  name: string
  description: string | null
  memberCount: number
  subscriberCount: number
  isPrivate: boolean
  ownerHandle: string | null
  ownerName: string | null
  bannerUrl: string | null
  sourceUrl: `x://list/${string}`
  webUrl: `https://x.com/i/lists/${string}`
}

export type XTimelineCursors = {
  top: string | null
  bottom: string | null
}

export type XTimelinePage = {
  entries: XThreadEntry[]
  rawTweets: XNormalizedTweet[]
  cursors: XTimelineCursors
  filteredPromotedCount: number
  fetchedAt: number
}

export type XTweetDetailResult = {
  focalTweet: XThreadEntry | null
  replies: XReplyItem[]
  bottomCursor: string | null
  filteredPromotedCount: number
  fetchedAt: number
}

export type XClientErrorCode =
  | "X_NOT_CONNECTED"
  | "X_AUTH_EXPIRED"
  | "X_VERIFICATION_REQUIRED"
  | "X_RATE_LIMITED"
  | "X_READ_ONLY_VIOLATION"
  | "X_POLL_THROTTLED"
  | "X_INVALID_SOURCE"
  | "X_ARTICLE_NOT_FOUND"
  | "X_HTTP_ERROR"
  | "X_PARSE_ERROR"

export class XClientError extends Error {
  override name = "XClientError"

  constructor(
    readonly code: XClientErrorCode,
    message: string,
    readonly options?: {
      statusCode?: number
      retryAfterMs?: number
      resetAt?: number
      xErrorCodes?: number[]
      cause?: unknown
    },
  ) {
    super(message)
  }

  get statusCode(): number | undefined {
    return this.options?.statusCode
  }

  get retryAfterMs(): number | undefined {
    return this.options?.retryAfterMs
  }

  get resetAt(): number | undefined {
    return this.options?.resetAt
  }

  get xErrorCodes(): number[] | undefined {
    return this.options?.xErrorCodes
  }
}

export class XNotConnectedError extends XClientError {
  override name = "XNotConnectedError"

  constructor(message = "尚未连接 X 账号，请先登录") {
    super("X_NOT_CONNECTED", message)
  }
}

export class XAuthExpiredError extends XClientError {
  override name = "XAuthExpiredError"

  constructor(
    message = "X 登录态已失效，请重新登录",
    options?: { statusCode?: number; xErrorCodes?: number[]; cause?: unknown },
  ) {
    super("X_AUTH_EXPIRED", message, options)
  }
}

export class XVerificationRequiredError extends XClientError {
  override name = "XVerificationRequiredError"

  constructor(
    message = "X 账号需要人工安全验证，已暂停自动刷新，请重新登录或在 X 官网完成验证",
    options?: { statusCode?: number; xErrorCodes?: number[]; cause?: unknown },
  ) {
    super("X_VERIFICATION_REQUIRED", message, options)
  }
}

export class XRateLimitedError extends XClientError {
  override name = "XRateLimitedError"

  constructor(
    message: string,
    options: { statusCode?: number; retryAfterMs: number; resetAt: number; xErrorCodes?: number[] },
  ) {
    super("X_RATE_LIMITED", message, options)
  }
}

export class XReadOnlyViolationError extends XClientError {
  override name = "XReadOnlyViolationError"

  constructor(message: string) {
    super("X_READ_ONLY_VIOLATION", message)
  }
}

export class XPollThrottledError extends XClientError {
  override name = "XPollThrottledError"

  constructor(
    message: string,
    readonly nextAllowedAt?: number,
    readonly remainingMs?: number,
  ) {
    super("X_POLL_THROTTLED", message, {
      retryAfterMs: remainingMs,
      resetAt: nextAllowedAt,
    })
  }
}

export function toEntryMediaModel(item: XMediaItem): XEntryMediaModel {
  const result: XEntryMediaModel = {
    url: item.url,
    type: item.type,
  }
  if (item.preview_image_url) result.preview_image_url = item.preview_image_url
  if (typeof item.width === "number" && item.width > 0) result.width = item.width
  if (typeof item.height === "number" && item.height > 0) result.height = item.height
  if (item.blurhash) result.blurhash = item.blurhash
  return result
}
