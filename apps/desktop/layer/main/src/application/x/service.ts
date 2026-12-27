import { randomUUID } from "node:crypto"

import { db } from "@suhui/database/db"
import {
  collectionsTable,
  entriesTable,
  entryHighlightsTable,
  entryNotesTable,
  readingQueueTable,
} from "@suhui/database/schemas/index"
import type { EntrySchema, MediaModel } from "@suhui/database/schemas/types"
import { EntryService } from "@suhui/database/services/entry"
import { writeRows } from "@suhui/database/services/internal/write"
import { UnreadService } from "@suhui/database/services/unread"
import type { XReplyOrderBy } from "@suhui/database/services/x-reply"
import { XReplyService } from "@suhui/database/services/x-reply"
import { createEntryChangeEventV1 } from "@suhui/shared/entry-change"
import type {
  XAccountStatus as SharedXAccountStatus,
  XReplyItem as SharedXReplyItem,
} from "@suhui/shared/x"
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm"

import { isReplica } from "~/application/sync/replica-config"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import { buildStableLocalEntryId } from "~/ipc/services/rss-refresh"
import { DBManager } from "~/manager/db"
import { getMainRuntime } from "~/runtime/registry"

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
import type { XAccountRecordStatus, XAccountsSnapshot, XSessionStore } from "./session"
import {
  parseXCookieInput,
  readCursorByStore,
  resolveXReadAccountId,
  xSessionStore,
} from "./session"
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
  XBlockResult,
  XBlockUserInput,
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
import {
  buildXSourceTitle,
  normalizeXAccountId,
  normalizeXHandle,
  parseXSourceUrl,
  parseXTweetUrl,
} from "./url"

/**
 * Matches `FeedViewType.SocialMedia` (`1`) without importing `@follow-app/client-sdk`
 * into zero-Electron main/server modules.
 */
export const X_DEFAULT_FEED_VIEW = 1 as const

/** Cached on-demand replies remain fresh for 5 minutes unless force-refreshed. */
export const X_REPLIES_CACHE_TTL_MS = 5 * 60 * 1000

/** Minimum cooldown for each manual X account action. */
export const X_MIN_UNFOLLOW_INTERVAL_MS = 3_000

/** Maximum X Articles auto-hydrated per timeline sync to keep request volume bounded. */
export const MAX_AUTO_HYDRATE_ARTICLES_PER_SYNC = 5

const AUTO_HYDRATE_ARTICLES_CONCURRENCY = 2

const X_TWEET_GUID_PATTERN = /^x:tweet:(\d{1,32})$/i

export type XServiceAccountStatus = XAccountStatus &
  SharedXAccountStatus & {
    accountId?: string | null
    isPrimary?: boolean
  }
export type XServiceAccountItem = XServiceAccountStatus & { accountId: string; isPrimary: boolean }
export type XAccountsListResult = {
  accounts: XServiceAccountItem[]
  primaryAccountId: string | null
}

export type XSaveSessionInput = {
  accountId?: string | null
  setPrimary?: boolean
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
  feedService?: {
    getFeedById?: (id: string) => Promise<{ url?: string | null } | null | undefined>
  }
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

function toSafeAccountStatus(raw: XAccountRecordStatus): XServiceAccountItem
function toSafeAccountStatus(raw: XAccountStatus): XServiceAccountStatus
function toSafeAccountStatus(
  raw: XAccountStatus & Partial<XAccountRecordStatus>,
): XServiceAccountStatus {
  return {
    accountId: raw.accountId ?? null,
    isPrimary: raw.isPrimary ?? false,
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

function toAccountList(snapshot: XAccountsSnapshot): XAccountsListResult {
  return { ...snapshot, accounts: snapshot.accounts.map((account) => toSafeAccountStatus(account)) }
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
  const defaultTitle = buildXSourceTitle(descriptor, accountStatus.userHandle)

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
    image: descriptor.accountId ? accountStatus.userAvatar : null,
    defaultView: X_DEFAULT_FEED_VIEW,
  }
}

const blockHosts = [
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
]

function extractBlockAuthor(raw: string | null, statusOnly = false) {
  if (!raw) return null
  const url = URL.parse(raw)
  if (!url || !blockHosts.includes(url.hostname) || !/^https?:$/.test(url.protocol)) return null
  const match = statusOnly
    ? /^\/(\w{1,15})\/status\/\d{1,32}\/?$/i.exec(url.pathname)
    : /^\/(\w{1,15})\/?$/i.exec(url.pathname)
  return match?.[1]?.toLowerCase()
}

export class XApplicationService {
  private readonly sessionStore: XSessionStore
  private readonly client: XClient
  private readonly now: () => number
  private readonly repliesCacheTtlMs: number
  private readonly minUnfollowIntervalMs: number
  private readonly lastUnfollowAt = new Map<string, number>()
  private readonly unfollowInFlight = new Set<string>()
  private readonly lastBlockAt = new Map<string, number>()
  private readonly blockInFlight = new Set<string>()
  private readonly handleBackfillAt = new Map<string, number>()
  private readonly feedService: XApplicationServiceDeps["feedService"]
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
    this.feedService = deps.feedService ?? {
      getFeedById: async (id) =>
        db.query.feedsTable.findFirst({
          where: (feeds) => eq(feeds.id, id),
          columns: { url: true },
        }),
    }
    this.entryService = deps.entryService ?? EntryService
    this.replyService = deps.replyService ?? XReplyService
    this.runTrackedOperation =
      deps.runTrackedOperation ?? ((task) => DBManager.runTrackedOperation(task))
  }

  getAccountStatus(accountId?: string | null): XServiceAccountStatus {
    return toSafeAccountStatus(
      this.sessionStore.getAccount(accountId) ?? this.sessionStore.getStatus(accountId),
    )
  }

  listAccounts(): XAccountsListResult {
    return toAccountList(this.sessionStore.getAccountsSnapshot())
  }

  async listAccountsWithHandleBackfill(): Promise<XAccountsListResult> {
    if (typeof this.client.fetchCurrentUserProfile === "function") {
      const nowMs = this.now()
      const missing = this.sessionStore
        .listAccounts()
        .filter(
          (acct) =>
            acct.status === "connected" &&
            !acct.userHandle &&
            nowMs - (this.handleBackfillAt.get(acct.accountId) ?? 0) >= 10 * 60 * 1000,
        )
      if (missing.length > 0) {
        await Promise.allSettled(
          missing.map(async (acct) => {
            this.handleBackfillAt.set(acct.accountId, nowMs)
            await this.client.fetchCurrentUserProfile({
              accountId: acct.accountId,
              timeoutMs: 6000,
            })
          }),
        )
      }
    }
    return this.listAccounts()
  }

  setPrimaryAccount(accountId: string): XAccountsListResult {
    return toAccountList(this.sessionStore.setPrimaryAccount(accountId))
  }

  removeAccount(accountId: string): XAccountsListResult {
    return toAccountList(this.sessionStore.removeAccount(accountId))
  }

  private markAccountError(
    accountId: string,
    error: unknown,
    secretsToRedact?: { authToken?: string; ct0?: string },
  ) {
    const status =
      error instanceof XAuthExpiredError
        ? "expired"
        : error instanceof XVerificationRequiredError
          ? "verification_required"
          : error instanceof XRateLimitedError
            ? "rate_limited"
            : null
    if (
      status &&
      error instanceof XClientError &&
      this.sessionStore.getStatus(accountId).status === "connected"
    ) {
      this.sessionStore.markStatus(status, {
        accountId,
        lastError: error.message,
        rateLimitResetAt: error.resetAt ?? null,
        secretsToRedact,
      })
    }
  }

  async verifySavedAccount(
    accountId: string,
    options?: {
      authToken?: string
      ct0?: string
      targetAccountId?: string | null
      provisionalCreated?: boolean
    },
  ): Promise<XServiceAccountItem> {
    let resolvedId = accountId
    try {
      // fetchCurrentUserProfile reconciles provisional IDs and duplicate logins.
      const profile = await this.client.fetchCurrentUserProfile({ accountId })
      resolvedId = profile.id
    } catch (error) {
      // Offline / transient network errors leave the newly saved session connected.
      this.markAccountError(accountId, error, options)
    }

    const record = this.sessionStore.getAccount(resolvedId)
    if (!record) throw new XNotConnectedError("未找到指定的 X 账号")

    const targetExisting =
      options?.targetAccountId != null
        ? this.sessionStore.getAccount(options.targetAccountId)
        : null
    if (
      options?.provisionalCreated &&
      targetExisting &&
      targetExisting.accountId !== record.accountId &&
      record.accountId === accountId &&
      !record.userId &&
      !record.connected
    ) {
      // Newly staged provisional re-auth failed fatally (401/403/326) without resolving a profile:
      // remove ONLY the slot created by this call and reflect the error on the target account.
      this.sessionStore.removeAccount(accountId)
      if (record.status !== "disconnected") {
        this.sessionStore.markStatus(record.status, {
          accountId: targetExisting.accountId,
          lastError: record.lastError,
          rateLimitResetAt: record.rateLimitResetAt,
        })
      }
      const fallbackRecord = this.sessionStore.getAccount(targetExisting.accountId)
      if (fallbackRecord) return toSafeAccountStatus(fallbackRecord)
    }

    return toSafeAccountStatus(record)
  }

  async saveSession(input: XSaveSessionInput): Promise<XServiceAccountStatus> {
    const authToken = input.authToken?.trim()
    const ct0 = input.ct0?.trim()
    const cookieHeader = input.cookieHeader?.trim()
    const credentials =
      authToken && ct0
        ? { authToken, ct0, userId: input.userId }
        : cookieHeader
          ? parseXCookieInput(cookieHeader)
          : null
    if (!credentials) throw new Error("请提供 authToken 和 ct0，或粘贴包含二者的 X Cookie")

    const resolvedUserId = input.userId ?? credentials.userId ?? undefined
    const existingIds = new Set(this.sessionStore.listAccounts().map((a) => a.accountId))
    const saved = this.sessionStore.saveAccount({
      ...input,
      ...credentials,
      userId: resolvedUserId,
      stageUnverifiedReauth: Boolean(input.verify !== false && input.accountId && !resolvedUserId),
    })
    if (input.verify === false) return toSafeAccountStatus(saved)

    const provisionalCreated = !existingIds.has(saved.accountId)
    return this.verifySavedAccount(saved.accountId, {
      authToken: credentials.authToken,
      ct0: credentials.ct0,
      targetAccountId: input.accountId,
      provisionalCreated,
    })
  }

  clearSession(accountId?: string | null): XServiceAccountStatus {
    this.sessionStore.clearSession(accountId)
    return this.getAccountStatus()
  }

  async listUserLists(options?: { accountId?: string | null }): Promise<XListSummary[]> {
    const accountId = options?.accountId
    const account = accountId == null ? null : this.sessionStore.getAccount(accountId)
    if (accountId != null && !account) throw new XNotConnectedError("未找到指定的 X 账号")
    const lists = await this.client.fetchUserLists({ accountId })
    if (!account) return lists
    return lists.map((item) => ({
      ...item,
      sourceUrl: `x://list/${item.id}?account=${account.accountId}`,
    }))
  }

  private async entryReadOptions(feedId?: string | null) {
    if (feedId) {
      const feed = await this.feedService?.getFeedById?.(feedId)
      const accountId = parseXSourceUrl(feed?.url)?.accountId
      if (accountId) return { accountId }
    }
    return { accountId: resolveXReadAccountId(this.sessionStore) }
  }

  canPollSource(
    sourceUrl: string,
    trigger: XPollTrigger = "background",
  ): { allowed: boolean; reason?: string; nextAllowedAt?: number; remainingMs?: number } {
    // The synchronous client check resolves a public account too. Only actual reads take a turn.
    const cursor = readCursorByStore.get(this.sessionStore) ?? 0
    try {
      return this.client.canPollSource(sourceUrl, trigger)
    } finally {
      readCursorByStore.set(this.sessionStore, cursor)
    }
  }

  async previewSource(
    input: string,
    options: XFetchSourceEntriesOptions = {},
  ): Promise<XPreviewSourceResult> {
    const descriptor = parseXSourceUrl(input)
    if (!descriptor) {
      throw new XClientError("X_INVALID_SOURCE", `不支持的 X 内容源地址：${input}`)
    }

    const readAccountId =
      descriptor.kind === "user" ? resolveXReadAccountId(this.sessionStore) : undefined
    let userProfile: XUserProfile | null = null
    if (descriptor.kind === "user" && typeof this.client.fetchUserByScreenName === "function") {
      // Warms xClient's handle->userId cache so `fetchSource` below does not repeat this lookup.
      userProfile =
        (await this.client.fetchUserByScreenName(descriptor.handle, {
          accountId: readAccountId,
        })) ?? null
    }

    return this.fetchDescriptorEntries(descriptor, options, userProfile, readAccountId)
  }

  async fetchSourceEntries(
    canonicalUrl: string,
    options: XFetchSourceEntriesOptions = {},
  ): Promise<XFetchSourceEntriesResult> {
    const descriptor = parseXSourceUrl(canonicalUrl)
    if (!descriptor) {
      throw new XClientError("X_INVALID_SOURCE", `不支持的 X 内容源地址：${canonicalUrl}`)
    }
    const readAccountId =
      descriptor.kind === "user" ? resolveXReadAccountId(this.sessionStore) : undefined
    return this.fetchDescriptorEntries(descriptor, options, undefined, readAccountId)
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
    accountId?: string | null,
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
            const detail = await this.client.fetchArticleByTweetId(tweetId, { accountId })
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
    resolvedReadAccountId?: string,
  ): Promise<XFetchSourceEntriesResult> {
    const trigger = options.trigger ?? "manual"
    const accountId = descriptor.kind === "user" ? resolvedReadAccountId : descriptor.accountId
    const account = this.getAccountStatus(accountId)
    const page = await this.client.fetchSource(descriptor.canonicalUrl, {
      accountId,
      trigger,
      count: options.count,
      cursor: options.cursor,
    })

    const hydratedRawTweets = await this.hydrateTimelineArticlesFailSoft(
      page.rawTweets,
      account.accountId,
    )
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

    const feed = buildXFeedMetadata(descriptor, threadEntries, account, userProfile)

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

      const detail = await this.client.fetchArticleByTweetId(
        quoteTweetId,
        await this.entryReadOptions(entry.feedId),
      )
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

    const detail = await this.client.fetchArticleByTweetId(
      tweetId,
      await this.entryReadOptions(entry.feedId),
    )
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

    const detail = await this.client.fetchTweetReplies(
      tweetId,
      await this.entryReadOptions(entry.feedId),
    )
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

  private validateManualTarget(
    input: XBlockUserInput | XUnfollowUserInput,
    action: "取消关注" | "拉黑",
  ) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new XClientError("X_INVALID_SOURCE", `请指定单个要${action}的 X 用户`)
    }
    if (
      (input.userId !== undefined && typeof input.userId !== "string") ||
      (input.screenName !== undefined && typeof input.screenName !== "string")
    ) {
      throw new XClientError("X_INVALID_SOURCE", `请指定单个要${action}的 X 用户`)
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

    const requestedId = normalizeXAccountId(input.accountId)
    if (input.accountId != null && !requestedId) {
      throw new XClientError("X_INVALID_SOURCE", "无效的 X 账号 ID", { statusCode: 400 })
    }
    return {
      rawUserId,
      normalizedHandle,
      requestedId,
      status: this.sessionStore.getStatus(requestedId),
    }
  }

  private requireManualSession(requestedId: string | null, status: XAccountStatus) {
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

    const session = this.sessionStore.getSession(requestedId)
    if (!session) {
      throw new XNotConnectedError()
    }

    return session
  }

  private beginManualWrite(accountId: string, inFlight: Set<string>, lastAt: Map<string, number>) {
    const nowMs = this.now()
    if (inFlight.has(accountId)) {
      const nextAllowedAt = nowMs + this.minUnfollowIntervalMs
      throw new XPollThrottledError(
        "操作过于频繁，请稍后再试",
        nextAllowedAt,
        this.minUnfollowIntervalMs,
      )
    }
    const lastWriteAt = lastAt.get(accountId)
    if (lastWriteAt !== undefined && this.minUnfollowIntervalMs > 0) {
      const nextAllowedAt = lastWriteAt + this.minUnfollowIntervalMs
      if (nowMs < nextAllowedAt) {
        throw new XPollThrottledError(
          "操作过于频繁，请稍后再试",
          nextAllowedAt,
          nextAllowedAt - nowMs,
        )
      }
    }

    inFlight.add(accountId)
    lastAt.set(accountId, nowMs)
  }

  private markHealthyIfNeeded(accountId: string) {
    const current = this.sessionStore.getStatus(accountId)
    if (
      current.status !== "connected" ||
      current.lastError !== null ||
      current.rateLimitResetAt !== null
    ) {
      this.sessionStore.markStatus("connected", { accountId })
    }
  }

  /**
   * Manual-only, confirmed single-account unfollow action.
   * Enforces single-target validation, per-account cooldown throttling, and leaves
   * all locally stored entries/notes intact. Never called from background sync.
   */
  async unfollowUser(input: XUnfollowUserInput): Promise<XUnfollowResult> {
    const { rawUserId, normalizedHandle, requestedId, status } = this.validateManualTarget(
      input,
      "取消关注",
    )
    const session = this.requireManualSession(requestedId, status)
    const { accountId } = session
    this.beginManualWrite(accountId, this.unfollowInFlight, this.lastUnfollowAt)
    try {
      let targetUserId = rawUserId
      let targetScreenName = normalizedHandle ?? ""
      let resolvedProfile: XUserProfile | null = null

      if (!targetUserId && targetScreenName) {
        resolvedProfile = await this.client.fetchUserByScreenName(targetScreenName, { accountId })
        if (resolvedProfile.following === false) {
          this.markHealthyIfNeeded(accountId)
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

      const result = await this.client.unfollowUser(
        {
          ...(targetUserId ? { userId: targetUserId } : {}),
          ...(targetScreenName ? { screenName: targetScreenName } : {}),
        },
        { accountId },
      )
      this.markHealthyIfNeeded(accountId)
      return {
        ok: true,
        userId: result.userId || targetUserId,
        screenName: result.screenName || targetScreenName,
        name: result.name || resolvedProfile?.name || result.screenName || targetScreenName,
        alreadyUnfollowed: result.alreadyUnfollowed,
      }
    } catch (error) {
      this.markAccountError(accountId, error, session)
      throw error
    } finally {
      this.unfollowInFlight.delete(accountId)
    }
  }

  async blockUser(input: XBlockUserInput): Promise<XBlockResult> {
    const { rawUserId, normalizedHandle, requestedId, status } = this.validateManualTarget(
      input,
      "拉黑",
    )
    if (isReplica() && status.status === "disconnected") {
      return replicaCoordinator.proxy<XBlockResult>("/api/x/block", input)
    }
    const session = this.requireManualSession(requestedId, status)
    const { accountId } = session
    if (
      (rawUserId && session.userId === rawUserId) ||
      (normalizedHandle &&
        session.userHandle &&
        normalizeXHandle(session.userHandle)?.toLowerCase() === normalizedHandle.toLowerCase())
    ) {
      throw new XClientError("X_INVALID_SOURCE", "不能拉黑当前登录的 X 账号自身", {
        statusCode: 400,
      })
    }
    this.beginManualWrite(accountId, this.blockInFlight, this.lastBlockAt)
    try {
      const result = await this.client.blockUser(
        {
          ...(rawUserId ? { userId: rawUserId } : {}),
          ...(normalizedHandle ? { screenName: normalizedHandle } : {}),
        },
        { accountId },
      )
      this.markHealthyIfNeeded(accountId)

      return await this.runTrackedOperation(async () => {
        const handles = new Set(
          [normalizedHandle, normalizeXHandle(result.screenName)].filter((h) => h !== null),
        )
        if (handles.size === 0) {
          return { ...result, removedEntryIds: [], preservedEntryCount: 0 }
        }
        const profiles = [...handles].flatMap((handle) =>
          blockHosts.map((host) => `https://${host}/${handle}`),
        )
        const db = DBManager.getDB()
        const rows = await db
          .select({
            id: entriesTable.id,
            feedId: entriesTable.feedId,
            authorUrl: entriesTable.authorUrl,
            url: entriesTable.url,
          })
          .from(entriesTable)
          .where(
            and(
              isNull(entriesTable.deletedAt),
              or(
                inArray(sql`lower(rtrim(${entriesTable.authorUrl}, '/'))`, profiles),
                ...profiles.map((profile) => {
                  const prefix = profile.replace(/[!%_\\]/g, "!$&")
                  return sql`lower(${entriesTable.url}) LIKE ${prefix + "/status/%"} ESCAPE '!'`
                }),
              ),
            ),
          )
        const candidates = rows.filter((row) => {
          const author = extractBlockAuthor(row.authorUrl) ?? extractBlockAuthor(row.url, true)
          return author && handles.has(author)
        })
        const candidateIds = candidates.map((row) => row.id)
        const preservedIds = new Set<string>()
        for (let i = 0; i < candidateIds.length; i += 500) {
          const chunk = candidateIds.slice(i, i + 500)
          for (const table of [collectionsTable, entryNotesTable, entryHighlightsTable]) {
            const protectedRows = await db
              .select({ entryId: table.entryId })
              .from(table)
              .where(and(inArray(table.entryId, chunk), isNull(table.deletedAt)))
            for (const row of protectedRows) preservedIds.add(row.entryId)
          }
        }
        const removedEntryIds = candidateIds.filter((id) => !preservedIds.has(id))
        if (removedEntryIds.length > 0) {
          const now = this.now()
          let queueChanged = false
          for (let i = 0; i < removedEntryIds.length; i += 500) {
            const chunk = removedEntryIds.slice(i, i + 500)
            await EntryService.deleteMany(chunk)
            const updated = await writeRows(
              readingQueueTable,
              (tx) =>
                tx
                  .update(readingQueueTable)
                  .set({ deletedAt: now, updatedAt: now })
                  .where(
                    and(
                      inArray(readingQueueTable.entryId, chunk),
                      isNull(readingQueueTable.deletedAt),
                    ),
                  ),
              { returning: true },
            )
            if (updated.length) queueChanged = true
          }
          const counts = await UnreadService.getUnreadAll()
          await UnreadService.upsertMany(counts)
          const affectedFeedIds = [
            ...new Set(
              candidates.flatMap(({ id, feedId }) =>
                feedId && !preservedIds.has(id) ? [feedId] : [],
              ),
            ),
          ]
          const event = createEntryChangeEventV1({
            batchId: randomUUID(),
            reason: "refresh",
            source: "main",
            scope: affectedFeedIds.length > 0 ? "feeds" : "all",
            feedIds: affectedFeedIds,
            completedAt: now,
          })
          const { RemoteServerManager } = await import("~/remote/manager")
          getMainRuntime().broadcastFeedRefresh(event)
          RemoteServerManager.broadcast("entries.updated", event)
          if (queueChanged) RemoteServerManager.broadcast("reading-queue.updated")
        }
        return { ...result, removedEntryIds, preservedEntryCount: preservedIds.size }
      })
    } catch (error) {
      this.markAccountError(accountId, error, session)
      throw error
    } finally {
      this.blockInFlight.delete(accountId)
    }
  }
}

export function createXApplicationService(deps?: XApplicationServiceDeps): XApplicationService {
  return new XApplicationService(deps)
}

export const xApplicationService = createXApplicationService()
