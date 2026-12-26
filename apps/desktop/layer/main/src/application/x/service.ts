import type { EntrySchema, MediaModel } from "@suhui/database/schemas/types"
import { EntryService } from "@suhui/database/services/entry"
import type { XReplyOrderBy } from "@suhui/database/services/x-reply"
import { XReplyService } from "@suhui/database/services/x-reply"
import type {
  XAccountStatus as SharedXAccountStatus,
  XReplyItem as SharedXReplyItem,
} from "@suhui/shared/x"

import { isReplica } from "~/application/sync/replica-config"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import { buildStableLocalEntryId } from "~/ipc/services/rss-refresh"
import { DBManager } from "~/manager/db"

import type { XClient } from "./client"
import { createXClient, xClient } from "./client"
import {
  applyHydratedArticleToQuotedTweet,
  applyHydratedArticleToTweet,
  buildArticleDescription,
  detectXArticleLinkInText,
  extractQuotedTweetIdFromHtml,
  mergeSelfThreads,
  renderHydratedEntryArticleHtml,
  renderHydratedQuoteArticleInEntryHtml,
} from "./parser"
import type { XSessionStore } from "./session"
import { xSessionStore } from "./session"
import type {
  XAccountStatus,
  XArticleData,
  XArticleHydrateResult,
  XArticleHydrateTarget,
  XListSummary,
  XNormalizedTweet,
  XPollTrigger,
  XQuotedTweet,
  XSourceDescriptor,
  XThreadEntry,
  XTimelineCursors,
  XUnfollowResult,
  XUnfollowUserInput,
  XUserProfile,
} from "./types"
import {
  toEntryMediaModel,
  XAuthExpiredError,
  XClientError,
  XNotConnectedError,
  XPollThrottledError,
  XRateLimitedError,
  XVerificationRequiredError,
} from "./types"
import { buildXSourceTitle, normalizeXHandle, parseXSourceUrl, parseXTweetUrl } from "./url"

/**
 * Matches `FeedViewType.SocialMedia` (`1`) without importing `@follow-app/client-sdk`
 * into zero-Electron main/server modules.
 */
export const X_DEFAULT_FEED_VIEW = 1 as const

/** Cached on-demand replies remain fresh for 5 minutes unless force-refreshed. */
export const X_REPLIES_CACHE_TTL_MS = 5 * 60 * 1000

/** Minimum cooldown between manual single-account unfollow actions. */
export const X_MIN_UNFOLLOW_INTERVAL_MS = 3_000

/** Maximum X Articles auto-hydrated per timeline sync to keep request volume bounded. */
export const MAX_AUTO_HYDRATE_ARTICLES_PER_SYNC = 5

const AUTO_HYDRATE_ARTICLES_CONCURRENCY = 2

const X_TWEET_GUID_PATTERN = /^x:tweet:(\d{1,32})$/i

export type XServiceAccountStatus = XAccountStatus & SharedXAccountStatus

export type XSaveSessionInput = {
  authToken?: string
  ct0?: string
  cookieHeader?: string
  userId?: string | null
  userHandle?: string | null
  userName?: string | null
  userAvatar?: string | null
  /** Default true; set false to persist without calling X to verify profile. */
  verify?: boolean
}

export type XPreviewFeedMetadata = {
  url: string
  title: string
  description: string | null
  siteUrl: string
  image: string | null
  defaultView: typeof X_DEFAULT_FEED_VIEW
}

export type XMappedFeedEntry = {
  id: string
  feedId: string
  title: string
  url: string | null
  content: string | null
  description: string | null
  guid: string
  author: string | null
  authorUrl: string | null
  authorAvatar: string | null
  publishedAt: number
  insertedAt: number
  media: MediaModel[] | null
  categories: null
  attachments: null
  extra: null
  language: string | null
  inboxHandle: null
  readabilityContent: null
  readabilityUpdatedAt: null
  sources: null
  settings: null
  read: boolean
}

export type XFetchSourceEntriesOptions = {
  trigger?: XPollTrigger
  feedId?: string
  count?: number
  cursor?: string | null
}

export type XPreviewSourceResult = {
  descriptor: XSourceDescriptor
  feed: XPreviewFeedMetadata
  entries: XMappedFeedEntry[]
  cursors: XTimelineCursors
  filteredPromotedCount: number
  fetchedAt: number
}

export type XFetchSourceEntriesResult = XPreviewSourceResult

export type XFetchEntryRepliesOptions = {
  forceRefresh?: boolean
  orderBy?: XReplyOrderBy
  cacheTtlMs?: number
}

export type XFetchEntryArticleOptions = {
  target?: XArticleHydrateTarget
  forceRefresh?: boolean
}

export type XApplicationServiceDeps = {
  client?: XClient
  sessionStore?: XSessionStore
  now?: () => number
  repliesCacheTtlMs?: number
  minUnfollowIntervalMs?: number
  entryService?: Pick<typeof EntryService, "getEntryMany" | "patch">
  replyService?: Pick<
    typeof XReplyService,
    "getByEntryId" | "getLatestFetchedAt" | "replaceForEntry"
  >
  runTrackedOperation?: <T>(task: () => Promise<T>) => Promise<T>
}

function tweetNeedsArticleHydration(tweet: XNormalizedTweet): boolean {
  if (tweet.article) {
    return !tweet.article.hasFullContent
  }
  if (tweet.links.some((link) => detectXArticleLinkInText(link.expandedUrl) !== null)) {
    return true
  }
  return detectXArticleLinkInText(tweet.text) !== null
}

function quoteNeedsArticleHydration(quote: XQuotedTweet): boolean {
  return (
    !quote.article &&
    Boolean(detectXArticleLinkInText(quote.text) || detectXArticleLinkInText(quote.html))
  )
}

function toSafeAccountStatus(raw: XAccountStatus): XServiceAccountStatus {
  return {
    connected: raw.connected,
    status: raw.status,
    state: raw.status,
    userId: raw.userId ?? null,
    userHandle: raw.userHandle ?? null,
    userName: raw.userName ?? null,
    userAvatar: raw.userAvatar ?? null,
    updatedAt: raw.updatedAt,
    lastError: raw.lastError,
    rateLimitResetAt: raw.rateLimitResetAt,
    retryAfter: raw.rateLimitResetAt,
  }
}

export function buildStableXEntryId(feedId: string, rootTweetId: string): string {
  return buildStableLocalEntryId({
    feedId,
    guid: `x:tweet:${rootTweetId}`,
  })
}

export function extractTweetIdFromEntry(entry: {
  guid?: string | null
  url?: string | null
}): string | null {
  const guid = entry.guid?.trim()
  if (guid) {
    const guidMatch = guid.match(X_TWEET_GUID_PATTERN)
    if (guidMatch?.[1]) return guidMatch[1]
  }

  const fromUrl = parseXTweetUrl(entry.url)
  if (fromUrl?.tweetId) return fromUrl.tweetId

  if (guid) {
    const fromGuidUrl = parseXTweetUrl(guid)
    if (fromGuidUrl?.tweetId) return fromGuidUrl.tweetId
  }

  return null
}

export function mapThreadEntryToEntry(
  thread: XThreadEntry,
  options: { feedId: string; insertedAt: number },
): XMappedFeedEntry & EntrySchema {
  const guid = thread.guid || `x:tweet:${thread.id}`
  const id = buildStableXEntryId(options.feedId, thread.id)
  const media: MediaModel[] | null =
    thread.media.length > 0
      ? thread.media.map((item) => ({
          url: item.url,
          type: item.type,
          ...(item.preview_image_url ? { preview_image_url: item.preview_image_url } : {}),
          ...(typeof item.width === "number" ? { width: item.width } : {}),
          ...(typeof item.height === "number" ? { height: item.height } : {}),
          ...(item.blurhash ? { blurhash: item.blurhash } : {}),
        }))
      : null

  return {
    id,
    feedId: options.feedId,
    title: thread.title || `@${thread.authorHandle}`,
    url: thread.url || null,
    content: thread.contentHtml || null,
    description: thread.description || null,
    guid,
    author: thread.author || null,
    authorUrl: thread.authorUrl || null,
    authorAvatar: thread.authorAvatar ?? null,
    publishedAt:
      Number.isFinite(thread.publishedAt) && thread.publishedAt > 0 ? thread.publishedAt : 0,
    insertedAt: options.insertedAt,
    media,
    categories: null,
    attachments: null,
    extra: null,
    language: thread.lang ?? null,
    inboxHandle: null,
    readabilityContent: null,
    readabilityUpdatedAt: null,
    sources: null,
    settings: null,
    read: false,
  }
}

function buildXFeedMetadata(
  descriptor: XSourceDescriptor,
  entries: XThreadEntry[],
  accountStatus: XServiceAccountStatus,
  userProfile?: XUserProfile | null,
): XPreviewFeedMetadata {
  const defaultTitle = buildXSourceTitle(descriptor)

  if (descriptor.kind === "user") {
    const matchedAuthor = entries.find(
      (entry) =>
        !entry.retweetedBy && entry.authorHandle.toLowerCase() === descriptor.handle.toLowerCase(),
    )
    const displayName = userProfile?.name?.trim() || matchedAuthor?.author?.trim() || null
    const handle = userProfile?.handle || matchedAuthor?.authorHandle || descriptor.handle
    const title =
      displayName && displayName.toLowerCase() !== handle.toLowerCase()
        ? `${displayName} (@${handle})`
        : `@${handle}`
    return {
      url: descriptor.canonicalUrl,
      title,
      description: userProfile?.bio?.trim() || null,
      siteUrl: descriptor.webUrl,
      image: userProfile?.avatarUrl ?? matchedAuthor?.authorAvatar ?? null,
      defaultView: X_DEFAULT_FEED_VIEW,
    }
  }

  if (descriptor.kind === "following") {
    return {
      url: descriptor.canonicalUrl,
      title: defaultTitle,
      description: "X Following timeline",
      siteUrl: descriptor.webUrl,
      image: accountStatus.userAvatar,
      defaultView: X_DEFAULT_FEED_VIEW,
    }
  }

  if (descriptor.kind === "for_you") {
    return {
      url: descriptor.canonicalUrl,
      title: defaultTitle,
      description: "X For You timeline (manual refresh)",
      siteUrl: descriptor.webUrl,
      image: accountStatus.userAvatar,
      defaultView: X_DEFAULT_FEED_VIEW,
    }
  }

  if (descriptor.kind === "bookmarks") {
    return {
      url: descriptor.canonicalUrl,
      title: defaultTitle,
      description: "X Bookmarks",
      siteUrl: descriptor.webUrl,
      image: accountStatus.userAvatar,
      defaultView: X_DEFAULT_FEED_VIEW,
    }
  }

  return {
    url: descriptor.canonicalUrl,
    title: defaultTitle,
    description: null,
    siteUrl: descriptor.webUrl,
    image: null,
    defaultView: X_DEFAULT_FEED_VIEW,
  }
}

export class XApplicationService {
  private readonly sessionStore: XSessionStore
  private readonly client: XClient
  private readonly now: () => number
  private readonly repliesCacheTtlMs: number
  private readonly minUnfollowIntervalMs: number
  private lastUnfollowAt: number | null = null
  private unfollowInFlight = false
  private readonly entryService: Pick<typeof EntryService, "getEntryMany" | "patch">
  private readonly replyService: Pick<
    typeof XReplyService,
    "getByEntryId" | "getLatestFetchedAt" | "replaceForEntry"
  >
  private readonly runTrackedOperation: <T>(task: () => Promise<T>) => Promise<T>

  constructor(deps: XApplicationServiceDeps = {}) {
    this.sessionStore = deps.sessionStore ?? xSessionStore
    this.now = deps.now ?? (() => Date.now())
    this.client =
      deps.client ??
      (deps.sessionStore
        ? createXClient({ sessionStore: this.sessionStore, now: this.now })
        : xClient)
    this.repliesCacheTtlMs = deps.repliesCacheTtlMs ?? X_REPLIES_CACHE_TTL_MS
    this.minUnfollowIntervalMs = Math.max(
      0,
      deps.minUnfollowIntervalMs ?? X_MIN_UNFOLLOW_INTERVAL_MS,
    )
    this.entryService = deps.entryService ?? EntryService
    this.replyService = deps.replyService ?? XReplyService
    this.runTrackedOperation =
      deps.runTrackedOperation ?? ((task) => DBManager.runTrackedOperation(task))
  }

  getAccountStatus(): XServiceAccountStatus {
    return toSafeAccountStatus(this.sessionStore.getStatus())
  }

  async saveSession(input: XSaveSessionInput): Promise<XServiceAccountStatus> {
    const authToken = input.authToken?.trim()
    const ct0 = input.ct0?.trim()
    const cookieHeader = input.cookieHeader?.trim()

    if (authToken && ct0) {
      this.sessionStore.saveSession({
        authToken,
        ct0,
        userId: input.userId,
        userHandle: input.userHandle,
        userName: input.userName,
        userAvatar: input.userAvatar,
      })
    } else if (cookieHeader) {
      this.sessionStore.saveFromCookieHeader(cookieHeader, {
        userId: input.userId,
        userHandle: input.userHandle,
        userName: input.userName,
        userAvatar: input.userAvatar,
      })
    } else {
      throw new Error("请提供 authToken 和 ct0，或粘贴包含二者的 X Cookie")
    }

    if (input.verify !== false) {
      try {
        const profile = await this.client.fetchCurrentUserProfile()
        if (profile) {
          this.sessionStore.updateProfile({
            userId: profile.id,
            userHandle: profile.handle,
            userName: profile.name,
            userAvatar: profile.avatarUrl,
          })
        }
      } catch (error) {
        if (
          error instanceof XAuthExpiredError ||
          error instanceof XVerificationRequiredError ||
          error instanceof XRateLimitedError
        ) {
          const current = this.sessionStore.getStatus()
          if (current.status === "connected") {
            const nextStatus =
              error instanceof XAuthExpiredError
                ? "expired"
                : error instanceof XVerificationRequiredError
                  ? "verification_required"
                  : "rate_limited"
            this.sessionStore.markStatus(nextStatus, {
              lastError: error.message,
              rateLimitResetAt: error.resetAt ?? null,
              secretsToRedact: { authToken, ct0 },
            })
          }
        }
        // Offline / transient network errors keep the newly saved session marked connected.
      }
    }

    return this.getAccountStatus()
  }

  clearSession(): XServiceAccountStatus {
    this.sessionStore.clearSession()
    return this.getAccountStatus()
  }

  async listUserLists(): Promise<XListSummary[]> {
    return this.client.fetchUserLists()
  }

  canPollSource(
    sourceUrl: string,
    trigger: XPollTrigger = "background",
  ): { allowed: boolean; reason?: string; nextAllowedAt?: number; remainingMs?: number } {
    return this.client.canPollSource(sourceUrl, trigger)
  }

  async previewSource(
    input: string,
    options: XFetchSourceEntriesOptions = {},
  ): Promise<XPreviewSourceResult> {
    const descriptor = parseXSourceUrl(input)
    if (!descriptor) {
      throw new XClientError("X_INVALID_SOURCE", `不支持的 X 内容源地址：${input}`)
    }

    let userProfile: XUserProfile | null = null
    if (descriptor.kind === "user" && typeof this.client.fetchUserByScreenName === "function") {
      // Warms xClient's handle->userId cache so `fetchSource` below does not repeat this lookup.
      userProfile = (await this.client.fetchUserByScreenName(descriptor.handle)) ?? null
    }

    return this.fetchDescriptorEntries(descriptor, options, userProfile)
  }

  async fetchSourceEntries(
    canonicalUrl: string,
    options: XFetchSourceEntriesOptions = {},
  ): Promise<XFetchSourceEntriesResult> {
    const descriptor = parseXSourceUrl(canonicalUrl)
    if (!descriptor) {
      throw new XClientError("X_INVALID_SOURCE", `不支持的 X 内容源地址：${canonicalUrl}`)
    }
    return this.fetchDescriptorEntries(descriptor, options)
  }

  /** Alias for feed-refresh pipeline ergonomics. */
  async fetchFeedEntries(
    canonicalUrl: string,
    options: XFetchSourceEntriesOptions = {},
  ): Promise<XFetchSourceEntriesResult> {
    return this.fetchSourceEntries(canonicalUrl, options)
  }

  private async hydrateTimelineArticlesFailSoft(
    rawTweets: XNormalizedTweet[],
  ): Promise<XNormalizedTweet[] | null> {
    if (rawTweets.length === 0 || typeof this.client.fetchArticleByTweetId !== "function") {
      return null
    }

    const candidateIds = new Set<string>()
    for (const tweet of rawTweets) {
      if (tweetNeedsArticleHydration(tweet)) candidateIds.add(tweet.id)
      if (candidateIds.size >= MAX_AUTO_HYDRATE_ARTICLES_PER_SYNC) break
    }
    // Direct articles get first use of the shared request budget.
    for (const { quotedTweet: quote } of rawTweets) {
      if (candidateIds.size >= MAX_AUTO_HYDRATE_ARTICLES_PER_SYNC) break
      if (quote && quoteNeedsArticleHydration(quote)) candidateIds.add(quote.id)
    }
    const candidates = [...candidateIds]
    if (candidates.length === 0) return null

    const hydratedByTweetId = new Map<string, XArticleData>()
    let cursor = 0
    let stopHydrating = false
    const workerCount = Math.min(AUTO_HYDRATE_ARTICLES_CONCURRENCY, candidates.length)

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!stopHydrating && cursor < candidates.length) {
          const tweetId = candidates[cursor++]!
          try {
            const detail = await this.client.fetchArticleByTweetId(tweetId)
            if (detail?.article) {
              hydratedByTweetId.set(tweetId, detail.article)
            }
          } catch (error) {
            if (
              error instanceof XRateLimitedError ||
              error instanceof XAuthExpiredError ||
              error instanceof XVerificationRequiredError
            ) {
              stopHydrating = true
            }
            // Strictly fail-soft: keep preview card so timeline sync never fails.
          }
        }
      }),
    )

    if (hydratedByTweetId.size === 0) return null

    return rawTweets.map((tweet) => {
      const hydrated = hydratedByTweetId.get(tweet.id)
      const result =
        hydrated && tweetNeedsArticleHydration(tweet)
          ? applyHydratedArticleToTweet(tweet, hydrated)
          : tweet
      const quote = tweet.quotedTweet
      const quotedArticle = quote && hydratedByTweetId.get(quote.id)
      return quote && quotedArticle && quoteNeedsArticleHydration(quote)
        ? { ...result, quotedTweet: applyHydratedArticleToQuotedTweet(quote, quotedArticle) }
        : result
    })
  }

  private async fetchDescriptorEntries(
    descriptor: XSourceDescriptor,
    options: XFetchSourceEntriesOptions,
    userProfile?: XUserProfile | null,
  ): Promise<XFetchSourceEntriesResult> {
    const trigger = options.trigger ?? "manual"
    const page = await this.client.fetchSource(descriptor.canonicalUrl, {
      trigger,
      count: options.count,
      cursor: options.cursor,
    })

    const hydratedRawTweets = await this.hydrateTimelineArticlesFailSoft(page.rawTweets)
    const threadEntries = hydratedRawTweets ? mergeSelfThreads(hydratedRawTweets) : page.entries

    const feedId = options.feedId ?? descriptor.canonicalUrl
    const insertedAt = page.fetchedAt || this.now()
    const seenGuids = new Set<string>()
    const entries: XMappedFeedEntry[] = []

    for (const thread of threadEntries) {
      const mapped = mapThreadEntryToEntry(thread, { feedId, insertedAt })
      if (seenGuids.has(mapped.guid)) continue
      seenGuids.add(mapped.guid)
      entries.push(mapped)
    }

    const feed = buildXFeedMetadata(descriptor, threadEntries, this.getAccountStatus(), userProfile)

    return {
      descriptor,
      feed,
      entries,
      cursors: page.cursors,
      filteredPromotedCount: page.filteredPromotedCount,
      fetchedAt: page.fetchedAt,
    }
  }

  async fetchEntryArticle(
    entryId: string,
    options: XFetchEntryArticleOptions = {},
  ): Promise<XArticleHydrateResult> {
    if (isReplica())
      return replicaCoordinator.proxy(
        `/api/x/entries/${encodeURIComponent(entryId)}/article`,
        options,
      )
    const normalizedEntryId = entryId.trim()
    if (!normalizedEntryId) {
      throw new Error("entryId is required")
    }

    const [entry] = await this.entryService.getEntryMany([normalizedEntryId])
    if (!entry) {
      throw new Error(`Entry not found: ${normalizedEntryId}`)
    }

    const target = options.target ?? "main"
    const existingContent = entry.content ?? ""
    if (target === "quote") {
      const quoteTweetId = extractQuotedTweetIdFromHtml(existingContent)
      if (!quoteTweetId) {
        throw new XClientError("X_ARTICLE_NOT_FOUND", "未找到引用推文对应的 X 长文内容")
      }
      const outerEntry = {
        entryId: normalizedEntryId,
        title: entry.title ?? "",
        description: entry.description ?? null,
        media: Array.isArray(entry.media) ? entry.media : null,
      }
      if (
        !options.forceRefresh &&
        /data-x-quote-article-state=(["'])full\1/i.test(existingContent)
      ) {
        return {
          ...outerEntry,
          articleId: /data-x-quote-article-id=(["'])([^"']+)\1/i.exec(existingContent)?.[2] ?? null,
          articleState: "full",
          content: existingContent,
        }
      }

      const detail = await this.client.fetchArticleByTweetId(quoteTweetId)
      if (!detail?.article) {
        throw new XClientError("X_ARTICLE_NOT_FOUND", "未找到引用推文对应的 X 长文内容")
      }
      const content = renderHydratedQuoteArticleInEntryHtml({
        existingContent,
        quoteTweetId,
        article: detail.article,
        fallbackUrl: detail.tweet?.url ?? `https://x.com/i/web/status/${quoteTweetId}`,
      })
      await this.runTrackedOperation(() =>
        this.entryService.patch({ id: normalizedEntryId, content }),
      )
      return {
        ...outerEntry,
        articleId: detail.article.id || null,
        articleState: detail.article.hasFullContent ? "full" : "preview",
        content,
      }
    }

    const tweetId = extractTweetIdFromEntry(entry)
    if (!tweetId) {
      throw new XClientError(
        "X_INVALID_SOURCE",
        `条目 ${normalizedEntryId} 不是有效的 X 推文，无法加载长文`,
      )
    }

    if (!options.forceRefresh && /data-x-article-state=(["'])full\1/i.test(existingContent)) {
      const idMatch = /data-x-article-id=(["'])([^"']+)\1/i.exec(existingContent)
      return {
        entryId: normalizedEntryId,
        articleId: idMatch?.[2] ?? null,
        articleState: "full",
        title: entry.title ?? "",
        description: entry.description ?? null,
        content: existingContent,
        media: Array.isArray(entry.media) ? entry.media : null,
      }
    }

    const detail = await this.client.fetchArticleByTweetId(tweetId)
    if (!detail?.article) {
      throw new XClientError("X_ARTICLE_NOT_FOUND", "未找到该推文对应的 X 长文内容")
    }

    const { article } = detail
    const parsedEntryUrl = parseXTweetUrl(entry.url)
    const authorHandle =
      detail.author?.handle || detail.tweet?.author.handle || parsedEntryUrl?.handle || null
    const title =
      article.title.trim() ||
      entry.title?.trim() ||
      detail.tweet?.text.split("\n")[0]?.trim() ||
      `@${authorHandle || "x"}`
    const description =
      buildArticleDescription(article, entry.description ?? "") || entry.description || null
    const content = renderHydratedEntryArticleHtml({
      tweetId,
      article,
      authorHandle,
      fallbackUrl: entry.url,
      existingContent,
      hydratedTweet: detail.tweet,
    })

    const existingMedia = Array.isArray(entry.media) && entry.media.length > 0 ? entry.media : null
    const media: MediaModel[] | null =
      existingMedia ?? (article.coverImage ? [toEntryMediaModel(article.coverImage)] : null)

    await this.runTrackedOperation(() =>
      this.entryService.patch({
        id: normalizedEntryId,
        title,
        description,
        content,
        media,
      }),
    )

    return {
      entryId: normalizedEntryId,
      articleId: article.id || null,
      articleState: article.hasFullContent ? "full" : "preview",
      title,
      description,
      content,
      media,
    }
  }

  async getCachedReplies(
    entryId: string,
    options?: { orderBy?: XReplyOrderBy },
  ): Promise<SharedXReplyItem[]> {
    const normalizedEntryId = entryId.trim()
    if (!normalizedEntryId) return []
    return this.replyService.getByEntryId(normalizedEntryId, options)
  }

  async fetchEntryReplies(
    entryId: string,
    options: XFetchEntryRepliesOptions = {},
  ): Promise<SharedXReplyItem[]> {
    if (isReplica())
      return replicaCoordinator.proxy(
        `/api/x/entries/${encodeURIComponent(entryId)}/replies`,
        options,
      )
    const normalizedEntryId = entryId.trim()
    if (!normalizedEntryId) {
      throw new Error("entryId is required")
    }

    const [entry] = await this.entryService.getEntryMany([normalizedEntryId])
    if (!entry) {
      throw new Error(`Entry not found: ${normalizedEntryId}`)
    }

    const tweetId = extractTweetIdFromEntry(entry)
    if (!tweetId) {
      throw new XClientError(
        "X_INVALID_SOURCE",
        `条目 ${normalizedEntryId} 不是有效的 X 推文，无法加载回复`,
      )
    }

    const ttlMs = options.cacheTtlMs ?? this.repliesCacheTtlMs
    if (!options.forceRefresh) {
      const latestFetchedAt = await this.replyService.getLatestFetchedAt(normalizedEntryId)
      if (latestFetchedAt !== null) {
        const ageMs = this.now() - latestFetchedAt
        if (ageMs >= 0 && ageMs < ttlMs) {
          return this.replyService.getByEntryId(normalizedEntryId, {
            orderBy: options.orderBy,
          })
        }
      }
    }

    const detail = await this.client.fetchTweetReplies(tweetId)
    const fetchedAt = detail.fetchedAt || this.now()
    const replyItems: SharedXReplyItem[] = detail.replies.map((reply) => ({
      id: reply.id,
      entryId: normalizedEntryId,
      parentId: reply.parentId ?? null,
      authorName: reply.authorName,
      authorHandle: reply.authorHandle,
      authorAvatar: reply.authorAvatar ?? null,
      contentHtml: reply.contentHtml,
      media: reply.media.map((item) => ({
        url: item.url,
        type: item.type,
        ...(item.preview_image_url ? { preview_image_url: item.preview_image_url } : {}),
        ...(typeof item.width === "number" ? { width: item.width } : {}),
        ...(typeof item.height === "number" ? { height: item.height } : {}),
      })),
      publishedAt: reply.publishedAt,
      likeCount: reply.likeCount,
      replyCount: reply.replyCount,
      fetchedAt,
    }))

    const saved = await this.runTrackedOperation(() =>
      this.replyService.replaceForEntry(normalizedEntryId, replyItems),
    )

    if (options.orderBy && options.orderBy !== "publishedAt") {
      return this.replyService.getByEntryId(normalizedEntryId, { orderBy: options.orderBy })
    }
    return saved
  }

  /**
   * Manual-only, confirmed single-account unfollow action.
   * Enforces single-target validation, per-service cooldown throttling, and leaves
   * all locally stored entries/notes intact. Never called from background sync.
   */
  async unfollowUser(input: XUnfollowUserInput): Promise<XUnfollowResult> {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new XClientError("X_INVALID_SOURCE", "请指定单个要取消关注的 X 用户")
    }
    if (
      (input.userId !== undefined && typeof input.userId !== "string") ||
      (input.screenName !== undefined && typeof input.screenName !== "string")
    ) {
      throw new XClientError("X_INVALID_SOURCE", "请指定单个要取消关注的 X 用户")
    }

    const rawUserId = input.userId?.trim() ?? ""
    const rawScreenName = input.screenName?.trim() ?? ""

    if (rawUserId && !/^\d{1,32}$/.test(rawUserId)) {
      throw new XClientError("X_INVALID_SOURCE", `无效的 X 用户 ID：${rawUserId}`)
    }
    const normalizedHandle = rawScreenName ? normalizeXHandle(rawScreenName) : null
    if (rawScreenName && !normalizedHandle) {
      throw new XClientError("X_INVALID_SOURCE", `无效的 X 用户名：${rawScreenName}`)
    }
    if (!rawUserId && !normalizedHandle) {
      throw new XClientError("X_INVALID_SOURCE", "请提供有效的 X 用户名或用户 ID")
    }

    const status = this.sessionStore.getStatus()
    if (status.status === "disconnected") {
      throw new XNotConnectedError()
    }
    if (status.status === "expired") {
      throw new XAuthExpiredError(status.lastError || "X 登录态已失效，请重新登录")
    }
    if (status.status === "verification_required") {
      throw new XVerificationRequiredError(
        status.lastError || "X 账号需要人工安全验证，已暂停自动刷新，请重新登录或在 X 官网完成验证",
      )
    }

    const nowMs = this.now()
    if (
      status.status === "rate_limited" &&
      status.rateLimitResetAt &&
      nowMs < status.rateLimitResetAt
    ) {
      const remainingMs = Math.max(1000, status.rateLimitResetAt - nowMs)
      throw new XRateLimitedError(
        status.lastError || `X 接口限流冷却中，请在 ${Math.ceil(remainingMs / 1000)} 秒后重试`,
        {
          statusCode: 429,
          retryAfterMs: remainingMs,
          resetAt: status.rateLimitResetAt,
        },
      )
    }

    const session = this.sessionStore.getSession()
    if (!session) {
      throw new XNotConnectedError()
    }

    if (this.unfollowInFlight) {
      const nextAllowedAt = nowMs + this.minUnfollowIntervalMs
      throw new XPollThrottledError(
        "操作过于频繁，请稍后再试",
        nextAllowedAt,
        this.minUnfollowIntervalMs,
      )
    }
    if (this.lastUnfollowAt !== null && this.minUnfollowIntervalMs > 0) {
      const nextAllowedAt = this.lastUnfollowAt + this.minUnfollowIntervalMs
      if (nowMs < nextAllowedAt) {
        throw new XPollThrottledError(
          "操作过于频繁，请稍后再试",
          nextAllowedAt,
          nextAllowedAt - nowMs,
        )
      }
    }

    this.unfollowInFlight = true
    this.lastUnfollowAt = nowMs

    const markHealthyIfNeeded = () => {
      const current = this.sessionStore.getStatus()
      if (
        current.status !== "connected" ||
        current.lastError !== null ||
        current.rateLimitResetAt !== null
      ) {
        this.sessionStore.markStatus("connected")
      }
    }

    try {
      let targetUserId = rawUserId
      let targetScreenName = normalizedHandle ?? ""
      let resolvedProfile: XUserProfile | null = null

      if (!targetUserId && targetScreenName) {
        resolvedProfile = await this.client.fetchUserByScreenName(targetScreenName)
        if (resolvedProfile.following === false) {
          markHealthyIfNeeded()
          return {
            ok: true,
            userId: resolvedProfile.id,
            screenName: resolvedProfile.handle,
            name: resolvedProfile.name,
            alreadyUnfollowed: true,
          }
        }
        targetUserId = /^\d{1,32}$/.test(resolvedProfile.id) ? resolvedProfile.id : ""
        targetScreenName = normalizeXHandle(resolvedProfile.handle) ?? targetScreenName
      }

      const result = await this.client.unfollowUser({
        ...(targetUserId ? { userId: targetUserId } : {}),
        ...(targetScreenName ? { screenName: targetScreenName } : {}),
      })
      markHealthyIfNeeded()
      return {
        ok: true,
        userId: result.userId || targetUserId,
        screenName: result.screenName || targetScreenName,
        name: result.name || resolvedProfile?.name || result.screenName || targetScreenName,
        alreadyUnfollowed: result.alreadyUnfollowed,
      }
    } catch (error) {
      if (
        error instanceof XAuthExpiredError ||
        error instanceof XVerificationRequiredError ||
        error instanceof XRateLimitedError
      ) {
        const current = this.sessionStore.getStatus()
        if (current.status === "connected") {
          const nextStatus =
            error instanceof XAuthExpiredError
              ? "expired"
              : error instanceof XVerificationRequiredError
                ? "verification_required"
                : "rate_limited"
          this.sessionStore.markStatus(nextStatus, {
            lastError: error.message,
            rateLimitResetAt: error.resetAt ?? null,
            secretsToRedact: { authToken: session.authToken, ct0: session.ct0 },
          })
        }
      }
      throw error
    } finally {
      this.unfollowInFlight = false
    }
  }
}

export function createXApplicationService(deps?: XApplicationServiceDeps): XApplicationService {
  return new XApplicationService(deps)
}

export const xApplicationService = createXApplicationService()
