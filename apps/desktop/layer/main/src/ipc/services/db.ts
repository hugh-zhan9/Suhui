import { randomUUID } from "node:crypto"

import { executeMainRawSql } from "@suhui/database/db.main"
import type {
  CollectionSchema,
  EntrySchema,
  ExtraModel,
  ListSchema,
  SubscriptionSchema,
} from "@suhui/database/schemas/types"
import { CollectionService } from "@suhui/database/services/collection"
import { EntryService } from "@suhui/database/services/entry"
import { FeedService } from "@suhui/database/services/feed"
import { InboxService } from "@suhui/database/services/inbox"
import { UserService } from "@suhui/database/services/user"
import { summaryService } from "@suhui/database/services/summary"
import { TranslationService } from "@suhui/database/services/translation"
import { ListService } from "@suhui/database/services/list"
import { SubscriptionService } from "@suhui/database/services/subscription"
import { createEntryChangeEventV1 } from "@suhui/shared/entry-change"
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm"
import { session } from "electron"
import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"

import {
  collectionApplicationService,
  type UpdateEntryStarPayload,
} from "~/application/collection/service"
import { entryQueryService } from "~/application/entry/query-service"
import type { EntryListQuery } from "~/application/entry/query-types"
import { entryApplicationService } from "~/application/entry/service"
import { feedHistoryService } from "~/application/feed/history-service"
import { runFeedOperation } from "~/application/feed/operation"
import {
  applyFeedPublishedAtFallbackAfterUpsert,
  isSameSiteArticleUrl,
  resolveRefreshEntryPublishedAt,
} from "~/application/feed/published-at-fallback"
import { feedRepairService } from "~/application/feed/repair-service"
import { feedApplicationService } from "~/application/feed/service"
import { localReadingPipeline } from "~/application/local-reading/pipeline"
import { subscriptionApplicationService } from "~/application/subscription/service"
import { isReplica } from "~/application/sync/replica-config"
import { X_DEFAULT_FEED_VIEW } from "~/application/x/service"
import { isCanonicalXSourceUrl } from "~/application/x/url"
import { store } from "~/lib/store"
import { logger } from "~/logger"
import { DBManager } from "~/manager/db"
import type { DbType } from "~/manager/db-config"
import { FeedRefreshService } from "~/manager/feed-refresh"
import { broadcastLocalFeedRefreshCompleted } from "~/manager/local-feed-refresh-events"
import { appendRefreshAuditTrace } from "~/manager/refresh-audit-log"
import { RemoteServerManager } from "~/remote/manager"
import { debugStartupReadTrace } from "~/startup-read-trace"

import { mapExecuteResult } from "./db-execute-result"
import { fetchFeedUrl } from "./feed-fetch"
import { parseXSourceInput, resolveFeedDocument } from "./feed-source-resolver"
import {
  defaultPreviewFeedView,
  feedDiscoveryCandidateMaxRedirects,
  feedDiscoveryCandidateTimeoutMs,
  isLocalFeedRefreshCandidate,
  localFeedRefreshBatchConcurrency,
  localFeedRefreshRequestTimeoutMs,
} from "./local-feed-refresh"
import { buildPreviewDiagnostics } from "./preview-feed-diagnostics"
import { buildEntryMediaPayload } from "./rss-entry-media"
import {
  buildExistingEntryReuseIndex,
  buildFailedFeed,
  buildRefreshedFeed,
  buildStableLocalEntryId,
  resolveExistingEntryIdForRefresh,
} from "./rss-refresh"
import { resolvePublishedAtMs, toTimestampMs } from "./rss-time"
import { resolvePreviewFeedUrl } from "./rsshub-external"
import { hydrateScrapedArticleContent } from "./scraped-article-content"
import { resolveFeedSourceTarget } from "./site-scrape-url"

type RefreshSource =
  | "manual-single"
  | "manual-batch"
  | "startup-auto"
  | "interval-auto"
  | "internal"

type RefreshTrace = {
  traceId: string
  source: RefreshSource
  mode: "single" | "batch" | "preview" | "add"
  feedId?: string
  feedUrl?: string
  batchTraceId?: string
}

type RefreshInvocationMeta = {
  source?: RefreshSource
  traceId?: string
  batchTraceId?: string
}

type BatchRefreshResult = {
  feedId: string
  ok: boolean
  skipped?: boolean
  entriesCount?: number
  error?: string
}

const isAutoRefreshSource = (source: RefreshSource) =>
  source === "startup-auto" || source === "interval-auto"

const collectSuccessfulBatchFeedIds = (results: BatchRefreshResult[]) => {
  const seen = new Set<string>()
  const feedIds: string[] = []
  for (const result of results) {
    const feedId = result.feedId.trim()
    if (!result.ok || result.skipped || !feedId || seen.has(feedId)) continue
    seen.add(feedId)
    feedIds.push(feedId)
  }
  return feedIds
}

const buildRefreshTrace = (
  mode: RefreshTrace["mode"],
  data: Omit<RefreshTrace, "traceId" | "mode"> & { traceId?: string },
): RefreshTrace => ({
  traceId: data.traceId || randomUUID(),
  source: data.source,
  mode,
  feedId: data.feedId,
  feedUrl: data.feedUrl,
  batchTraceId: data.batchTraceId,
})

const refreshLog = (
  level: "info" | "warn" | "error",
  trace: RefreshTrace,
  stage: string,
  extra: Record<string, unknown> = {},
) => {
  const event = appendRefreshAuditTrace(trace, level, stage, extra)
  logger[level]("[RefreshTrace]", event)
}

const recordRefreshBatchEventCount = (batchId: string, value: 0 | 1) => {
  logger.info("[PerformanceMetric]", {
    metric: "refresh_batch_event_count",
    batchId,
    value,
  })
}

const withTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> => {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export class DbService extends IpcService {
  static override readonly groupName = "db"

  private async waitForDatabase() {
    await DBManager.waitUntilUsable()
  }

  private async buildPreviewData(
    feedUrl: string,
    preferredFeedId?: string,
    allowPublicFallback = false,
    diagnosticsEnabled = false,
    trace?: RefreshTrace,
    { allowDiscovery = true }: { allowDiscovery?: boolean } = {},
  ) {
    const customBaseUrl = store.get("rsshubCustomUrl") ?? ""
    const sourceTarget = resolveFeedSourceTarget(feedUrl)
    const resolvedUrl = resolvePreviewFeedUrl(sourceTarget.requestUrl, {
      customBaseUrl,
      allowPublicFallback,
    })

    if (trace) {
      refreshLog("info", trace, "preview.start", {
        requestedUrl: feedUrl,
        resolvedUrl,
        preferredFeedId: preferredFeedId || null,
        allowPublicFallback,
        diagnosticsEnabled,
      })
    }

    if (diagnosticsEnabled) {
      const beforeDiagnostics = await buildPreviewDiagnostics({
        phase: "before",
        inputUrl: feedUrl,
        requestedUrl: resolvedUrl,
        finalUrl: resolvedUrl,
        redirectChain: [],
        resolveProxy: (url) => session.defaultSession.resolveProxy(url),
      })
      console.info("[db.previewFeed] diagnostics", beforeDiagnostics)
    }

    const fetchResult = await fetchFeedUrl(resolvedUrl, {
      timeoutMs: localFeedRefreshRequestTimeoutMs,
      onResponse: ({ requestUrl, statusCode, location }) => {
        if (trace) {
          refreshLog("info", trace, "fetch.response", {
            requestUrl,
            statusCode,
            location,
          })
        }
      },
      onError: ({ requestUrl, error }) => {
        if (!trace) return
        const stage = error.message.includes("timed out")
          ? "fetch.request_timeout"
          : "fetch.request_error"
        refreshLog("error", trace, stage, {
          requestUrl,
          reason: error.message,
          timeoutMs:
            stage === "fetch.request_timeout" ? localFeedRefreshRequestTimeoutMs : undefined,
        })
      },
    })

    if (trace) {
      refreshLog("info", trace, "fetch.completed", {
        finalUrl: fetchResult.finalUrl,
        redirectCount: fetchResult.redirectChain.length,
        redirectChain: fetchResult.redirectChain,
        statusCode: fetchResult.statusCode || null,
        bodyBytes: Buffer.byteLength(fetchResult.body, "utf-8"),
      })
    }

    if (diagnosticsEnabled) {
      const afterDiagnostics = await buildPreviewDiagnostics({
        phase: "after",
        inputUrl: feedUrl,
        requestedUrl: resolvedUrl,
        finalUrl: fetchResult.finalUrl,
        redirectChain: fetchResult.redirectChain,
        resolveProxy: (url) => session.defaultSession.resolveProxy(url),
      })
      console.info("[db.previewFeed] diagnostics", afterDiagnostics)
    }

    const resolvedDocument = await resolveFeedDocument({
      mode: sourceTarget.mode,
      // relative hrefs and the scrape target must resolve against the document
      // we actually received, not the url we asked for
      requestUrl: fetchResult.finalUrl || resolvedUrl,
      body: fetchResult.body,
      contentType: fetchResult.contentType,
      // an indirect url (rsshub://) resolves to an instance address, which must
      // never be persisted as the feed's own url
      allowDiscovery: allowDiscovery && resolvedUrl === sourceTarget.requestUrl,
      fetchCandidate: async (candidateUrl) => {
        const candidateResult = await fetchFeedUrl(candidateUrl, {
          timeoutMs: feedDiscoveryCandidateTimeoutMs,
          maxRedirects: feedDiscoveryCandidateMaxRedirects,
        })
        return { body: candidateResult.body, contentType: candidateResult.contentType }
      },
    })
    const { parsed } = resolvedDocument
    // Only a feed found by discovery or scraping replaces the stored url; a
    // direct hit keeps the user-entered url so rsshub:// stays instance-agnostic.
    const persistedFeedUrl =
      resolvedDocument.source === "direct" ? feedUrl : resolvedDocument.feedUrl

    if (trace) {
      refreshLog("info", trace, "parse.completed", {
        parsedTitle: parsed.title || null,
        parsedSiteUrl: parsed.siteUrl || null,
        itemCount: parsed.items.length,
        newestPublishedAt: parsed.items[0]?.publishedAt || null,
        documentSource: resolvedDocument.source,
        discoveredVia: resolvedDocument.discoveredVia ?? null,
        persistedFeedUrl,
      })
    }

    const feedId =
      preferredFeedId || `local_feed_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
    const now = Date.now()

    const feed = {
      type: "feed" as const,
      id: feedId,
      url: persistedFeedUrl,
      title: parsed.title || "Untitled Feed",
      description: parsed.description || null,
      image: parsed.image || null,
      siteUrl: parsed.siteUrl || null,
      errorAt: null,
      ownerUserId: null,
      errorMessage: null,
      subscriptionCount: null,
      updatesPerWeek: null,
      latestEntryPublishedAt: null,
      tipUserIds: null,
      updatedAt: now,
    }

    // A scraped listing carries only an excerpt, so pull the full article text
    // for entries that have none stored yet. Entries we already have are
    // skipped, which keeps a refresh to the newly discovered articles.
    const scrapedContentByEntryId =
      resolvedDocument.source === "scraped"
        ? await hydrateScrapedArticleContent({
            feedId,
            items: parsed.items,
            onError: ({ url, reason }) =>
              console.warn("[scraped article content] skipped", { url, reason }),
          })
        : new Map<string, string>()

    const entries = parsed.items.slice(0, 50).map((item) => {
      const entryId = buildStableLocalEntryId({
        feedId,
        guid: item.guid,
        url: item.url,
        title: item.title,
        publishedAt: item.publishedAt,
      })
      const content = scrapedContentByEntryId.get(entryId) ?? item.content
      const mediaPayload = buildEntryMediaPayload({
        content,
        url: item.url,
      })

      return {
        id: entryId,
        feedId,
        title: item.title || "Untitled",
        url: item.url || null,
        content: content || null,
        description: item.description || null,
        guid: item.guid,
        author: item.author || null,
        authorUrl: null,
        authorAvatar: null,
        publishedAt: item.publishedAt,
        insertedAt: now,
        media: mediaPayload.media.length > 0 ? mediaPayload.media : null,
        categories: null,
        attachments: mediaPayload.attachments.length > 0 ? mediaPayload.attachments : null,
        extra: null,
        language: null,
        inboxHandle: null,
        readabilityContent: null,
        readabilityUpdatedAt: null,
        sources: null,
        settings: null,
        read: false,
      }
    })

    if (trace) {
      refreshLog("info", trace, "preview.completed", {
        previewFeedId: feedId,
        previewEntryCount: entries.length,
      })
    }

    return {
      feed,
      entries,
      subscription: undefined,
      sourceOptions: resolvedDocument.sourceOptions,
      analytics: {
        updatesPerWeek: null,
        subscriptionCount: null,
        latestEntryPublishedAt: entries[0]?.publishedAt || null,
        view: defaultPreviewFeedView,
      },
    }
  }

  @IpcMethod()
  async getDialect(): Promise<DbType> {
    return DBManager.getDialect()
  }

  @IpcMethod()
  async executeRawSql(
    _context: IpcContext,
    sql: string,
    params?: unknown[],
    method?: "run" | "all" | "get" | "values",
  ) {
    try {
      await this.waitForDatabase()
      const result = await executeMainRawSql(sql, params ?? [], method ?? "all")
      return mapExecuteResult(method, result)
    } catch (error: any) {
      console.error(`[DbService] Error executing SQL: ${sql} with params:`, params, error)
      return { rows: [] }
    }
  }

  @IpcMethod()
  async getFeeds(_context: IpcContext) {
    await this.waitForDatabase()
    const db = DBManager.getDB()
    return db.query.feedsTable.findMany({
      where: (feeds) => isNull(feeds.deletedAt),
    })
  }

  @IpcMethod()
  async getSubscriptions(_context: IpcContext) {
    await this.waitForDatabase()
    return subscriptionApplicationService.listSubscriptions()
  }

  @IpcMethod()
  async getEntry(_context: IpcContext, entryId: string) {
    await this.waitForDatabase()
    return entryQueryService.getDetail(entryId, "desktop-non-deleted")
  }

  @IpcMethod()
  async listEntries(_context: IpcContext, query: EntryListQuery) {
    await this.waitForDatabase()
    return entryQueryService.list(query)
  }

  @IpcMethod()
  async getEntries(_context: IpcContext, feedId?: string) {
    await this.waitForDatabase()
    const result = await entryQueryService.list({
      scope: feedId ? { kind: "feeds", feedIds: [feedId] } : { kind: "timeline" },
      limit: 100,
    })
    return result.items
  }

  @IpcMethod()
  async updateReadStatus(_context: IpcContext, payload: { entryIds: string[]; read: boolean }) {
    await this.waitForDatabase()
    const { entryIds, read } = payload
    if (!entryIds || entryIds.length === 0) return []
    debugStartupReadTrace(
      "[startup-read-trace] db.updateReadStatus",
      () => ({
        count: entryIds.length,
        read,
        firstIds: entryIds.slice(0, 10),
        stack: new Error().stack,
      }),
      (message, data) => logger.info(message, data),
    )
    const expandedEntryIds = await entryApplicationService.updateReadStatus(payload)
    const affectedEntryIds = Array.isArray(expandedEntryIds) ? expandedEntryIds : entryIds
    if (affectedEntryIds.length > 0) {
      RemoteServerManager.broadcast(
        "entries.updated",
        createEntryChangeEventV1({
          batchId: randomUUID(),
          reason: "read",
          source: "desktop",
          scope: "all",
          feedIds: [],
          entryIds: affectedEntryIds,
          completedAt: Date.now(),
        }),
      )
    }
    console.info(`[DbService] Updated read=${read} for ${affectedEntryIds.length} entries`)
    return affectedEntryIds
  }

  @IpcMethod()
  async getUnreadCount(_context: IpcContext) {
    await this.waitForDatabase()
    return 0
  }

  @IpcMethod()
  async previewFeed(
    _context: IpcContext,
    form: { url: string; feedId?: string; allowPublicRsshub?: boolean },
  ) {
    const inputUrl = (form?.url || "").trim()
    if (!inputUrl) {
      throw new Error("[db.previewFeed] feed url is required")
    }
    try {
      return await feedApplicationService.previewFeed({
        url: inputUrl,
        feedId: form.feedId,
        allowPublicRsshub: form?.allowPublicRsshub === true,
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      console.error("[db.previewFeed] failed", {
        url: inputUrl,
        feedId: form?.feedId,
        reason,
      })
      throw new Error(`[db.previewFeed] failed for ${inputUrl}: ${reason}`)
    }
  }

  @IpcMethod()
  async addFeed(
    _context: IpcContext,
    form: { url: string; view: number; category?: string; title?: string },
  ) {
    const trace = buildRefreshTrace("add", {
      source: "internal",
      feedUrl: form.url,
    })
    try {
      await this.waitForDatabase()
      const resolvedView =
        typeof form.view === "number" && Number.isFinite(form.view)
          ? form.view
          : parseXSourceInput(form.url)
            ? X_DEFAULT_FEED_VIEW
            : defaultPreviewFeedView
      refreshLog("info", trace, "add.start", {
        view: resolvedView,
        category: form.category || null,
        customTitle: form.title || null,
      })
      const result = await subscriptionApplicationService.createSubscription({
        ...form,
        view: resolvedView,
      })
      if (isReplica()) return result
      RemoteServerManager.broadcast(
        "subscriptions.updated",
        createEntryChangeEventV1({
          batchId: randomUUID(),
          reason: "subscription",
          source: "desktop",
          scope: "all",
          feedIds: (result as any)?.feed?.id ? [(result as any).feed.id] : [],
          completedAt: Date.now(),
        }),
      )
      refreshLog("info", trace, "add.completed", {
        feedId: (result as any)?.feed?.id || null,
        title: (result as any)?.feed?.title || null,
        entryCount: (result as any)?.entries?.length ?? 0,
      })
      return result
    } catch (e: any) {
      refreshLog("error", trace, "add.failed", {
        reason: e?.message || String(e),
      })
      throw new Error(`Failed to add feed: ${e.message}`)
    }
  }

  @IpcMethod()
  async refreshFeed(_context: IpcContext, feedId: string, meta?: RefreshInvocationMeta) {
    await this.waitForDatabase()
    if (isReplica()) return feedApplicationService.refreshFeed(feedId)
    return DBManager.runTrackedOperation(() =>
      runFeedOperation(feedId, () => this.refreshFeedUnlocked(feedId, meta)),
    )
  }

  @IpcMethod()
  async repairFeed(_context: IpcContext, feedId: string) {
    await this.waitForDatabase()
    if (isReplica()) return feedRepairService.repair(feedId)
    const result = await feedRepairService.repair(feedId)
    const changeSet = createEntryChangeEventV1({
      batchId: randomUUID(),
      reason: "refresh",
      source: "manual-repair",
      scope: "feeds",
      feedIds: [feedId],
      completedAt: Date.now(),
    })
    broadcastLocalFeedRefreshCompleted(changeSet)
    if (result.added > 0 || result.url !== result.previousUrl) {
      RemoteServerManager.broadcast("entries.updated", changeSet)
    }
    return result
  }

  @IpcMethod()
  async loadFeedHistory(_context: IpcContext, feedId: string) {
    await this.waitForDatabase()
    if (isReplica()) return feedHistoryService.loadMore(feedId)
    const result = await feedHistoryService.loadMore(feedId)
    if (result.added > 0) {
      RemoteServerManager.broadcast(
        "entries.updated",
        createEntryChangeEventV1({
          batchId: randomUUID(),
          reason: "refresh",
          source: "desktop",
          scope: "feeds",
          feedIds: [feedId],
          completedAt: Date.now(),
        }),
      )
    }
    return result
  }

  private async write<T>(operation: () => Promise<T>) {
    await this.waitForDatabase()
    return DBManager.runTrackedOperation(operation)
  }

  @IpcMethod()
  async updateBulkReadStatus(
    _context: IpcContext,
    payload: {
      feedIds: string[]
      read: boolean
      time?: Parameters<typeof EntryService.patchMany>[0]["time"]
    },
  ) {
    const { feedIds, read, time } = payload
    if (feedIds.length === 0) return
    await this.write(() => EntryService.patchMany({ feedIds, entry: { read }, time }))
    RemoteServerManager.broadcast(
      "entries.updated",
      createEntryChangeEventV1({
        batchId: randomUUID(),
        reason: "read",
        source: "desktop",
        scope: "feeds",
        feedIds,
        completedAt: Date.now(),
      }),
    )
  }

  private broadcastCollections(entryIds: string[]) {
    RemoteServerManager.broadcast(
      "entries.updated",
      createEntryChangeEventV1({
        batchId: randomUUID(),
        reason: "collection",
        source: "desktop",
        scope: "all",
        feedIds: [],
        entryIds,
        completedAt: Date.now(),
      }),
    )
  }

  @IpcMethod()
  async updateEntryStar(_context: IpcContext, payload: UpdateEntryStarPayload) {
    await this.write(() => collectionApplicationService.updateEntryStar(payload))
    this.broadcastCollections([payload.entryId])
  }

  @IpcMethod()
  async upsertCollections(
    _context: IpcContext,
    rows: CollectionSchema[],
    options?: { reset?: boolean },
  ) {
    if (rows.length === 0) return
    await this.write(() => CollectionService.upsertMany(rows, options))
    this.broadcastCollections(rows.map((row) => row.entryId))
  }

  @IpcMethod()
  async deleteCollections(_context: IpcContext, entryIds: string[]) {
    if (entryIds.length === 0) return
    await this.write(() => CollectionService.deleteMany(entryIds))
    this.broadcastCollections(entryIds)
  }

  @IpcMethod()
  async upsertEntries(_context: IpcContext, rows: EntrySchema[]) {
    return this.write(() => EntryService.upsertMany(rows))
  }

  @IpcMethod()
  async patchEntry(_context: IpcContext, patch: Parameters<typeof EntryService.patch>[0]) {
    return this.write(() => EntryService.patch(patch))
  }

  @IpcMethod()
  async deleteEntries(_context: IpcContext, entryIds: string[]) {
    return this.write(() => EntryService.deleteMany(entryIds))
  }

  @IpcMethod()
  async upsertSubscriptions(_context: IpcContext, rows: SubscriptionSchema[]) {
    return this.write(() => SubscriptionService.upsertMany(rows))
  }

  @IpcMethod()
  async upsertInboxes(_context: IpcContext, rows: Parameters<typeof InboxService.upsertMany>[0]) {
    return this.write(() => InboxService.upsertMany(rows))
  }

  @IpcMethod()
  async upsertUsers(_context: IpcContext, rows: Parameters<typeof UserService.upsertMany>[0]) {
    return this.write(() => UserService.upsertMany(rows))
  }

  @IpcMethod()
  async removeCurrentUser(_context: IpcContext) {
    return this.write(() => UserService.removeCurrentUser())
  }

  @IpcMethod()
  async insertSummary(
    _context: IpcContext,
    row: Parameters<typeof summaryService.insertSummary>[0],
  ) {
    return this.write(() => summaryService.insertSummary(row))
  }

  @IpcMethod()
  async insertTranslation(
    _context: IpcContext,
    row: Parameters<typeof TranslationService.insertTranslation>[0],
  ) {
    return this.write(() => TranslationService.insertTranslation(row))
  }

  @IpcMethod()
  async upsertLists(_context: IpcContext, rows: ListSchema[]) {
    return this.write(() => ListService.upsertMany(rows))
  }

  @IpcMethod()
  async purgeForMaintenance(
    _context: IpcContext,
    target: "collections" | "entries" | "subscriptions" | "lists",
  ) {
    const services = {
      collections: CollectionService,
      entries: EntryService,
      subscriptions: SubscriptionService,
      lists: ListService,
    }
    return this.write(() => services[target].purgeAllForMaintenance())
  }

  private async refreshFeedUnlocked(feedId: string, meta?: RefreshInvocationMeta) {
    const refreshStartedAt = Date.now()
    const trace = buildRefreshTrace("single", {
      source: meta?.source || "manual-single",
      traceId: meta?.traceId,
      batchTraceId: meta?.batchTraceId,
      feedId,
    })
    try {
      const db = DBManager.getDB()
      refreshLog("info", trace, "refresh.start")
      const existingFeed = await db.query.feedsTable.findFirst({
        where: (feeds) => and(eq(feeds.id, feedId), isNull(feeds.deletedAt)),
        columns: {
          id: true,
          url: true,
          title: true,
          description: true,
          image: true,
          siteUrl: true,
          errorAt: true,
          ownerUserId: true,
          errorMessage: true,
          subscriptionCount: true,
          updatesPerWeek: true,
          latestEntryPublishedAt: true,
          tipUserIds: true,
          updatedAt: true,
        },
      })
      if (!existingFeed?.url) {
        refreshLog("error", trace, "refresh.feed_not_found")
        throw new Error(`Feed not found: ${feedId}`)
      }
      trace.feedUrl = existingFeed.url
      refreshLog("info", trace, "refresh.feed_loaded", {
        title: existingFeed.title || null,
        ownerUserId: existingFeed.ownerUserId || null,
      })

      if (isCanonicalXSourceUrl(existingFeed.url)) {
        const mode = isAutoRefreshSource(trace.source) ? "auto" : "manual"
        const trigger = mode === "auto" ? "background" : "manual"
        const xResult = await FeedRefreshService.refreshXFeedRecord(
          existingFeed,
          feedId,
          mode,
          trigger,
        )
        if (xResult.skipped) {
          refreshLog("info", trace, "refresh.x_skipped", {
            reason: "x_background_poll_policy",
          })
          return xResult
        }
        refreshLog("info", trace, "refresh.completed", {
          entriesCount: xResult.entriesCount,
        })
        if (meta?.batchTraceId) return xResult

        const changeSet = createEntryChangeEventV1({
          batchId: trace.traceId,
          reason: "refresh",
          source: trace.source,
          scope: "feeds",
          feedIds: [feedId],
          refreshed: 1,
          failed: 0,
          completedAt: Date.now(),
          feedId,
        })
        broadcastLocalFeedRefreshCompleted(changeSet)
        RemoteServerManager.broadcast("entries.updated", changeSet)
        recordRefreshBatchEventCount(changeSet.batchId, 1)
        return {
          ...xResult,
          batchId: changeSet.batchId,
          changeSet,
        }
      }

      const preview = await this.buildPreviewData(existingFeed.url, feedId, false, false, trace, {
        allowDiscovery: false,
      })
      const refreshedFeed = buildRefreshedFeed(existingFeed as any, preview.feed as any)

      refreshLog("info", trace, "refresh.persist_feed", {
        title: refreshedFeed.title,
      })
      await FeedService.upsertMany([refreshedFeed] as any)

      const { entries } = preview
      refreshLog("info", trace, "refresh.preview_entries_ready", {
        previewEntryCount: entries.length,
      })
      if (entries.length > 0) {
        const existingEntries = await db.query.entriesTable.findMany({
          where: (entriesTable) =>
            and(eq(entriesTable.feedId, feedId), isNull(entriesTable.deletedAt)),
          columns: {
            id: true,
            guid: true,
            url: true,
            title: true,
            publishedAt: true,
            insertedAt: true,
            read: true,
            extra: true,
          },
        })
        const existingReuseIndex = buildExistingEntryReuseIndex(existingEntries as any)
        const existingById = new Map(existingEntries.map((entry) => [entry.id, entry]))

        refreshLog("info", trace, "refresh.existing_entries_loaded", {
          existingEntryCount: existingEntries.length,
        })

        const rawRssPublishedAtById = new Map<string, number>()
        const promotedExtraPatches: Array<{ id: string; extra: ExtraModel }> = []

        const entriesToSave = entries.map((entry) => {
          const existingEntryId = resolveExistingEntryIdForRefresh(existingReuseIndex, entry as any)
          const resolvedId = existingEntryId || entry.id
          const existing = existingEntryId ? existingById.get(existingEntryId) : undefined
          const incomingRssPublishedAt = resolvePublishedAtMs(entry.publishedAt)
          rawRssPublishedAtById.set(resolvedId, incomingRssPublishedAt)

          const { publishedAt, promotedCorrectionExtra } = resolveRefreshEntryPublishedAt({
            existingPublishedAt: existing?.publishedAt,
            existingExtra: existing?.extra ?? null,
            incomingRssPublishedAt,
            sameSite: isSameSiteArticleUrl({
              articleUrl: entry.url,
              feedSiteUrl: refreshedFeed.siteUrl,
              feedUrl: refreshedFeed.url,
            }),
          })
          if (promotedCorrectionExtra) {
            promotedExtraPatches.push({ id: resolvedId, extra: promotedCorrectionExtra })
          }

          return {
            ...entry,
            id: resolvedId,
            read: existingReuseIndex.readById.get(existingEntryId || "") ?? entry.read,
            publishedAt,
            insertedAt: toTimestampMs(entry.insertedAt) ?? Date.now(),
            readabilityUpdatedAt: toTimestampMs(entry.readabilityUpdatedAt),
          }
        })
        const reusedEntryCount = entriesToSave.filter((entry) =>
          existingReuseIndex.readById.has(entry.id),
        ).length
        refreshLog("info", trace, "refresh.persist_entries", {
          upsertEntryCount: entriesToSave.length,
          reusedEntryCount,
          newEntryCount: Math.max(entriesToSave.length - reusedEntryCount, 0),
        })
        await EntryService.upsertMany(entriesToSave as any, {
          preserveReadability: true,
          preserveRead: true,
          preserveExtra: true,
          preserveCorrectedPublishedAt: true,
          skipUnchanged: true,
        })
        await applyFeedPublishedAtFallbackAfterUpsert({
          feed: { url: refreshedFeed.url, siteUrl: refreshedFeed.siteUrl },
          entries: entriesToSave.map((entry) => ({
            id: entry.id,
            url: entry.url ?? null,
            rssPublishedAt: rawRssPublishedAtById.get(entry.id) ?? 0,
          })),
          existingById,
          promotedExtraPatches,
          refreshStartedAt,
        })
        const newEntryIds = entriesToSave
          .filter((entry) => !existingReuseIndex.readById.has(entry.id))
          .map((entry) => entry.id)
        await localReadingPipeline.processNewEntries(newEntryIds)
      }

      refreshLog("info", trace, "refresh.completed", {
        entriesCount: entries.length,
      })

      const refreshResult = {
        feed: refreshedFeed,
        entriesCount: entries.length,
      }
      if (meta?.batchTraceId) return refreshResult

      const changeSet = createEntryChangeEventV1({
        batchId: trace.traceId,
        reason: "refresh",
        source: trace.source,
        scope: "feeds",
        feedIds: [feedId],
        refreshed: 1,
        failed: 0,
        completedAt: Date.now(),
        feedId,
      })
      broadcastLocalFeedRefreshCompleted(changeSet)
      RemoteServerManager.broadcast("entries.updated", changeSet)
      recordRefreshBatchEventCount(changeSet.batchId, 1)
      return {
        ...refreshResult,
        batchId: changeSet.batchId,
        changeSet,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      try {
        const db = DBManager.getDB()
        const existingFeed = await db.query.feedsTable.findFirst({
          where: (feeds) => and(eq(feeds.id, feedId), isNull(feeds.deletedAt)),
          columns: {
            id: true,
            url: true,
            title: true,
            description: true,
            image: true,
            siteUrl: true,
            errorAt: true,
            ownerUserId: true,
            errorMessage: true,
            subscriptionCount: true,
            updatesPerWeek: true,
            latestEntryPublishedAt: true,
            tipUserIds: true,
            updatedAt: true,
          },
        })
        if (existingFeed && !isCanonicalXSourceUrl(existingFeed.url)) {
          await FeedService.upsertMany([buildFailedFeed(existingFeed as any, reason)] as any)
          refreshLog("warn", trace, "refresh.persist_failure_state", {
            reason,
          })
        }
      } catch (persistError) {
        refreshLog("error", trace, "refresh.persist_failure_state_failed", {
          reason: persistError instanceof Error ? persistError.message : String(persistError),
        })
      }
      refreshLog("error", trace, "refresh.failed", {
        reason,
      })
      throw error
    }
  }

  @IpcMethod()
  async refreshLocalSubscribedFeeds(_context: IpcContext, meta?: RefreshInvocationMeta) {
    await this.waitForDatabase()
    if (isReplica()) {
      const { total, successCount, failCount, results } =
        await feedApplicationService.refreshAllFeeds()
      const batchId = randomUUID()
      const changeSet = createEntryChangeEventV1({
        batchId,
        source: "replica",
        reason: "refresh",
        scope: "feeds",
        feedIds: collectSuccessfulBatchFeedIds(results),
        refreshed: successCount,
        failed: failCount,
        completedAt: Date.now(),
      })
      return { total, refreshed: successCount, failed: failCount, results, batchId, changeSet }
    }
    const batchTrace = buildRefreshTrace("batch", {
      source: meta?.source || "manual-batch",
      traceId: meta?.traceId,
      batchTraceId: meta?.batchTraceId,
    })
    const batchStartedAt = Date.now()
    const db = DBManager.getDB()
    refreshLog("info", batchTrace, "batch.start")
    const subscriptions = await db.query.subscriptionsTable.findMany({
      where: (subscriptions) =>
        and(
          eq(subscriptions.type, "feed"),
          isNotNull(subscriptions.feedId),
          isNull(subscriptions.deletedAt),
        ),
      columns: {
        feedId: true,
      },
    })

    const feedIds = Array.from(
      new Set(
        subscriptions
          .map((subscription) => subscription.feedId)
          .filter((feedId): feedId is string => !!feedId),
      ),
    )

    if (feedIds.length === 0) {
      const batchResult = { total: 0, refreshed: 0, failed: 0, results: [] as BatchRefreshResult[] }
      const changeSet = createEntryChangeEventV1({
        batchId: batchTrace.traceId,
        reason: "refresh",
        source: batchTrace.source,
        scope: "feeds",
        feedIds: [],
        refreshed: 0,
        failed: 0,
        completedAt: Date.now(),
      })
      refreshLog("info", batchTrace, "batch.no_subscriptions", {
        batchId: changeSet.batchId,
        refresh_batch_event_count: 0,
      })
      recordRefreshBatchEventCount(changeSet.batchId, 0)
      return { ...batchResult, batchId: changeSet.batchId, changeSet }
    }
    refreshLog("info", batchTrace, "batch.subscription_ids_loaded", {
      subscribedFeedCount: feedIds.length,
    })

    const feeds = await db.query.feedsTable.findMany({
      where: (feeds) => and(inArray(feeds.id, feedIds), isNull(feeds.deletedAt)),
      columns: {
        id: true,
        url: true,
        ownerUserId: true,
      },
    })

    const localFeeds = feeds.filter((feed) =>
      isLocalFeedRefreshCandidate({
        url: feed.url,
        ownerUserId: feed.ownerUserId,
      }),
    )
    refreshLog("info", batchTrace, "batch.refresh_candidates_resolved", {
      candidateCount: localFeeds.length,
      skippedCount: feeds.length - localFeeds.length,
    })

    refreshLog("info", batchTrace, "batch.concurrency_config", {
      concurrency: localFeedRefreshBatchConcurrency,
      requestTimeoutMs: localFeedRefreshRequestTimeoutMs,
    })

    const results: BatchRefreshResult[] = []
    let cursor = 0
    const runNext = async (): Promise<void> => {
      const current = localFeeds[cursor++]
      if (!current) return

      try {
        refreshLog("info", batchTrace, "batch.feed_start", {
          targetFeedId: current.id,
          targetFeedUrl: current.url || null,
        })
        const result = await withTimeout(
          this.refreshFeed(_context, current.id, {
            source: batchTrace.source,
            batchTraceId: batchTrace.traceId,
          }),
          localFeedRefreshRequestTimeoutMs + 5_000,
          `refreshFeed(${current.id})`,
        )
        const skipped = "skipped" in result && result.skipped === true
        results.push(
          skipped
            ? {
                feedId: current.id,
                ok: true,
                skipped: true,
                entriesCount: 0,
              }
            : {
                feedId: current.id,
                ok: true,
                entriesCount: result.entriesCount,
              },
        )
        refreshLog("info", batchTrace, skipped ? "batch.feed_skipped" : "batch.feed_completed", {
          targetFeedId: current.id,
          entriesCount: result.entriesCount,
        })
      } catch (error) {
        results.push({
          feedId: current.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
        refreshLog("error", batchTrace, "batch.feed_failed", {
          targetFeedId: current.id,
          reason: error instanceof Error ? error.message : String(error),
        })
      }

      await runNext()
    }

    await Promise.all(
      Array.from({ length: Math.min(localFeedRefreshBatchConcurrency, localFeeds.length) }, () =>
        runNext(),
      ),
    )

    const batchResult = {
      total: localFeeds.length,
      refreshed: results.filter((result) => result.ok && !result.skipped).length,
      failed: results.filter((result) => !result.ok).length,
      results,
    }
    const changeSet = createEntryChangeEventV1({
      batchId: batchTrace.traceId,
      reason: "refresh",
      source: batchTrace.source,
      scope: "feeds",
      feedIds: collectSuccessfulBatchFeedIds(batchResult.results),
      refreshed: batchResult.refreshed,
      failed: batchResult.failed,
      completedAt: Date.now(),
    })
    const refreshBatchEventCount = changeSet.feedIds.length > 0 ? 1 : 0
    refreshLog("info", batchTrace, "batch.completed", {
      batchId: changeSet.batchId,
      total: localFeeds.length,
      refreshed: batchResult.refreshed,
      failed: batchResult.failed,
      durationMs: Date.now() - batchStartedAt,
      refresh_batch_event_count: refreshBatchEventCount,
    })
    if (refreshBatchEventCount === 1) {
      broadcastLocalFeedRefreshCompleted(changeSet)
      RemoteServerManager.broadcast("entries.updated", changeSet)
    }
    recordRefreshBatchEventCount(changeSet.batchId, refreshBatchEventCount)
    return {
      ...batchResult,
      batchId: changeSet.batchId,
      changeSet,
    }
  }

  @IpcMethod()
  async deleteSubscriptionByTargets(
    _context: IpcContext,
    targets: { ids: string[]; feedIds: string[]; listIds: string[]; inboxIds: string[] },
  ) {
    await this.waitForDatabase()
    const totalTargets =
      (targets.ids?.length ?? 0) +
      (targets.feedIds?.length ?? 0) +
      (targets.listIds?.length ?? 0) +
      (targets.inboxIds?.length ?? 0)
    if (totalTargets === 0) return
    console.info(`[DbService] Deleting subscriptions, targets=${totalTargets}`)
    try {
      await subscriptionApplicationService.deleteSubscriptionsByTargets(targets)
      RemoteServerManager.broadcast(
        "subscriptions.updated",
        createEntryChangeEventV1({
          batchId: randomUUID(),
          reason: "subscription",
          source: "desktop",
          scope: "all",
          feedIds: targets.feedIds ?? [],
          completedAt: Date.now(),
        }),
      )
      return
    } catch (e: any) {
      console.error("[DbService] deleteSubscriptionByTargets error:", e)
      throw new Error(`Failed to delete subscriptions: ${e.message}`)
    }
  }

  @IpcMethod()
  async updateSubscription(
    _context: IpcContext,
    subscriptionId: string,
    payload: { title?: string | null; category?: string | null; view?: number },
  ) {
    await this.waitForDatabase()
    const updated = await subscriptionApplicationService.updateSubscription(subscriptionId, payload)
    RemoteServerManager.broadcast(
      "subscriptions.updated",
      createEntryChangeEventV1({
        batchId: randomUUID(),
        reason: "subscription",
        source: "desktop",
        scope: "all",
        feedIds: [],
        completedAt: Date.now(),
      }),
    )
    return updated
  }

  @IpcMethod()
  async batchUpdateSubscriptions(
    _context: IpcContext,
    payload: { feedIds: string[]; category?: string | null; view?: number },
  ) {
    await this.waitForDatabase()
    await subscriptionApplicationService.batchUpdateSubscriptions(payload)
    RemoteServerManager.broadcast(
      "subscriptions.updated",
      createEntryChangeEventV1({
        batchId: randomUUID(),
        reason: "subscription",
        source: "desktop",
        scope: "all",
        feedIds: payload.feedIds ?? [],
        completedAt: Date.now(),
      }),
    )
  }
}
