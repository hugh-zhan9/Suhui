import type { ExtraModel } from "@suhui/database/schemas/types"
import { EntryService } from "@suhui/database/services/entry"
import { FeedService } from "@suhui/database/services/feed"
import { getActiveVisibilityState } from "@suhui/database/services/internal/active-visibility"
import { and, eq, isNull } from "drizzle-orm"

import { runFeedOperation } from "~/application/feed/operation"
import {
  applyFeedPublishedAtFallbackAfterUpsert,
  isSameSiteArticleUrl,
  resolveRefreshEntryPublishedAt,
} from "~/application/feed/published-at-fallback"
import { localReadingPipeline } from "~/application/local-reading/pipeline"
import {
  getCoveredForYouGuids,
  getIncomingXGuids,
  reconcileXForYouDuplicates,
} from "~/application/x/for-you-dedup"
import { xApplicationService } from "~/application/x/service"
import type { XPollTrigger } from "~/application/x/types"
import {
  XAuthExpiredError,
  XNotConnectedError,
  XPollThrottledError,
  XRateLimitedError,
  XVerificationRequiredError,
} from "~/application/x/types"
import { buildXSourceTitle, isCanonicalXSourceUrl, parseXSourceUrl } from "~/application/x/url"
import { store } from "~/lib/store"
import { DBManager } from "~/manager/db"
import { getMainRuntime } from "~/runtime/registry"

import { fetchFeedUrl } from "../ipc/services/feed-fetch"
import { resolveFeedDocument, resolveXFeedSource } from "../ipc/services/feed-source-resolver"
import {
  defaultPreviewFeedView,
  feedDiscoveryCandidateMaxRedirects,
  feedDiscoveryCandidateTimeoutMs,
  localFeedRefreshBatchConcurrency,
  localFeedRefreshRequestTimeoutMs,
} from "../ipc/services/local-feed-refresh"
import { buildPreviewDiagnostics } from "../ipc/services/preview-feed-diagnostics"
import { buildEntryMediaPayload } from "../ipc/services/rss-entry-media"
import {
  buildExistingEntryReuseIndex,
  buildFailedFeed,
  buildRefreshedFeed,
  buildStableLocalEntryId,
  resolveExistingEntryIdForRefresh,
} from "../ipc/services/rss-refresh"
import { toTimestampMs } from "../ipc/services/rss-time"
import { resolvePreviewFeedUrl } from "../ipc/services/rsshub-external"
import { hydrateScrapedArticleContent } from "../ipc/services/scraped-article-content"
import { resolveFeedSourceTarget } from "../ipc/services/site-scrape-url"

export type FeedRefreshMode = "manual" | "auto"

export type FeedRefreshOptions = {
  mode?: FeedRefreshMode
  trigger?: XPollTrigger
}

export type FeedRefreshResult = {
  feed: any
  entriesCount: number
  skipped?: boolean
  skipReason?: string
}

export type FeedRefreshBatchItemResult = {
  feedId: string
  ok: boolean
  skipped?: boolean
  skipReason?: string
}

const SQL_IN_CHUNK_SIZE = 400

const isXAccountPauseOrThrottleError = (error: unknown): boolean =>
  error instanceof XPollThrottledError ||
  error instanceof XNotConnectedError ||
  error instanceof XAuthExpiredError ||
  error instanceof XVerificationRequiredError ||
  error instanceof XRateLimitedError

export class FeedRefreshService {
  public static async buildPreviewData(
    feedUrl: string,
    preferredFeedId?: string,
    allowPublicFallback = false,
    diagnosticsEnabled = false,
    {
      allowDiscovery = true,
      allowScraping = true,
      trigger = "manual",
    }: { allowDiscovery?: boolean; allowScraping?: boolean; trigger?: XPollTrigger } = {},
  ) {
    const resolvedX = await resolveXFeedSource(feedUrl, {
      feedId: preferredFeedId,
      trigger,
      allowWebUrlNormalization: allowDiscovery,
    })
    if (resolvedX) {
      return {
        feed: resolvedX.feed,
        entries: resolvedX.entries,
        subscription: undefined,
        sourceOptions: resolvedX.sourceOptions,
        analytics: resolvedX.analytics,
      }
    }

    const customBaseUrl = (store.get("rsshubCustomUrl") as string) ?? ""
    const sourceTarget = resolveFeedSourceTarget(feedUrl)
    const resolvedUrl = resolvePreviewFeedUrl(sourceTarget.requestUrl, {
      customBaseUrl,
      allowPublicFallback,
    })

    if (diagnosticsEnabled) {
      const beforeDiagnostics = await buildPreviewDiagnostics({
        phase: "before",
        inputUrl: feedUrl,
        requestedUrl: resolvedUrl,
        finalUrl: resolvedUrl,
        redirectChain: [],
        resolveProxy: (url) => getMainRuntime().resolveProxy(url),
      })
      console.info("[FeedRefreshService.buildPreviewData] diagnostics", beforeDiagnostics)
    }

    const fetchResult = await fetchFeedUrl(resolvedUrl, {
      timeoutMs: localFeedRefreshRequestTimeoutMs,
    })

    if (diagnosticsEnabled) {
      const afterDiagnostics = await buildPreviewDiagnostics({
        phase: "after",
        inputUrl: feedUrl,
        requestedUrl: resolvedUrl,
        finalUrl: fetchResult.finalUrl,
        redirectChain: fetchResult.redirectChain,
        resolveProxy: (url) => getMainRuntime().resolveProxy(url),
      })
      console.info("[FeedRefreshService.buildPreviewData] diagnostics", afterDiagnostics)
    }

    const resolvedDocument = await resolveFeedDocument({
      mode: sourceTarget.mode,
      allowScraping,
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

  static async refreshFeed(
    feedId: string,
    options?: FeedRefreshOptions,
  ): Promise<FeedRefreshResult> {
    return DBManager.runTrackedOperation(() =>
      runFeedOperation(feedId, () => this.refreshFeedUnlocked(feedId, options)),
    )
  }

  public static async refreshXFeedRecord(
    existingFeed: any,
    feedId: string,
    mode: FeedRefreshMode,
    trigger: XPollTrigger,
  ): Promise<FeedRefreshResult> {
    const db = DBManager.getDB()
    const descriptor = parseXSourceUrl(existingFeed.url)

    if (mode === "auto") {
      if (descriptor?.kind === "for_you") {
        return {
          feed: existingFeed,
          entriesCount: 0,
          skipped: true,
          skipReason: "For You 推荐流默认仅支持手动按需刷新，不执行后台轮询",
        }
      }
      const pollCheck = xApplicationService.canPollSource(existingFeed.url, "background")
      if (!pollCheck.allowed) {
        return {
          feed: existingFeed,
          entriesCount: 0,
          skipped: true,
          skipReason: pollCheck.reason,
        }
      }
    }

    try {
      const fetched = await xApplicationService.fetchFeedEntries(existingFeed.url, {
        trigger,
        feedId,
      })

      const fallbackTitle = buildXSourceTitle(fetched.descriptor)
      const keepExistingTitle =
        Boolean(
          existingFeed.title && existingFeed.title.trim() && existingFeed.title !== "Untitled Feed",
        ) && fetched.feed.title === fallbackTitle
      const refreshedFeed = buildRefreshedFeed(
        existingFeed as any,
        {
          ...fetched.feed,
          title: keepExistingTitle ? existingFeed.title : fetched.feed.title,
        } as any,
      )

      await FeedService.upsertMany([refreshedFeed] as any)

      const { entries } = fetched
      let entriesCount = 0
      if (entries.length > 0) {
        const existingEntries = await db.query.entriesTable.findMany({
          where: (entriesTable) => eq(entriesTable.feedId, feedId),
          columns: {
            id: true,
            deletedAt: true,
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

        const incomingXGuids = getIncomingXGuids(entries)
        const covered = await getCoveredForYouGuids(feedId, fetched.descriptor, incomingXGuids)
        const alreadyReadGuids = new Set<string>()
        for (let i = 0; i < incomingXGuids.length; i += SQL_IN_CHUNK_SIZE) {
          const chunk = incomingXGuids.slice(i, i + SQL_IN_CHUNK_SIZE)
          const readRows = await db.query.entriesTable.findMany({
            where: (entriesTable, { inArray }) =>
              and(
                isNull(entriesTable.deletedAt),
                inArray(entriesTable.guid, chunk),
                eq(entriesTable.read, true),
              ),
            columns: { guid: true },
          })
          for (const row of readRows) {
            if (row.guid) alreadyReadGuids.add(row.guid)
          }
        }

        const splitReadEntryIdsToMarkRead = new Set<string>()
        const entriesToSave = entries.flatMap((entry) => {
          const existingEntryId = resolveExistingEntryIdForRefresh(existingReuseIndex, entry as any)
          const resolvedId = existingEntryId || entry.id
          const existing = existingById.get(resolvedId)
          if (!existing && covered.has(entry.guid)) return []
          const parsedExistingInsertedAt = toTimestampMs(existing?.insertedAt)
          const existingInsertedAt =
            parsedExistingInsertedAt !== null && parsedExistingInsertedAt > 0
              ? parsedExistingInsertedAt
              : null
          const existingRead = existingReuseIndex.readById.get(existingEntryId || "") ?? false
          const isAlreadyReadAcrossX =
            typeof entry.guid === "string" && alreadyReadGuids.has(entry.guid)

          if (
            existingEntryId &&
            existing?.deletedAt == null &&
            !existingRead &&
            isAlreadyReadAcrossX
          ) {
            splitReadEntryIdsToMarkRead.add(existingEntryId)
          }

          return {
            ...entry,
            id: resolvedId,
            feedId,
            read: existingRead || isAlreadyReadAcrossX || Boolean(entry.read),
            publishedAt: toTimestampMs(entry.publishedAt) ?? 0,
            insertedAt: existingInsertedAt ?? toTimestampMs(entry.insertedAt) ?? Date.now(),
            readabilityUpdatedAt: toTimestampMs(entry.readabilityUpdatedAt),
          }
        })

        entriesCount = entriesToSave.length
        if (entriesCount > 0) {
          await EntryService.upsertMany(entriesToSave as any, {
            preserveReadability: true,
            preserveRead: true,
            preserveDeleted: true,
            preserveExtra: true,
            preserveCorrectedPublishedAt: true,
            skipUnchanged: true,
          })
        }
        if (incomingXGuids.length) {
          await reconcileXForYouDuplicates({
            guids: incomingXGuids,
            broadcast: fetched.descriptor.kind !== "for_you",
          })
        }
        if (splitReadEntryIdsToMarkRead.size > 0) {
          const splitIds = Array.from(splitReadEntryIdsToMarkRead)
          for (let i = 0; i < splitIds.length; i += SQL_IN_CHUNK_SIZE) {
            await EntryService.patchMany({
              entry: { read: true },
              entryIds: splitIds.slice(i, i + SQL_IN_CHUNK_SIZE),
            })
          }
        }
        const newEntryIds = entriesToSave
          .filter((entry) => !existingById.has(entry.id))
          .map((entry) => entry.id)
        await localReadingPipeline.processNewEntries(newEntryIds)
      }

      return {
        feed: refreshedFeed,
        entriesCount,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (isXAccountPauseOrThrottleError(error)) {
        if (mode === "auto") {
          return {
            feed: existingFeed,
            entriesCount: 0,
            skipped: true,
            skipReason: reason,
          }
        }
        throw error
      }
      await FeedService.upsertMany([buildFailedFeed(existingFeed as any, reason)] as any)
      throw error
    }
  }

  private static async refreshFeedUnlocked(
    feedId: string,
    options?: FeedRefreshOptions,
  ): Promise<FeedRefreshResult> {
    const refreshStartedAt = Date.now()
    const db = DBManager.getDB()
    const existingFeed = await db.query.feedsTable.findFirst({
      where: (feeds) => and(eq(feeds.id, feedId), isNull(feeds.deletedAt)),
    })
    if (!existingFeed?.url) {
      throw new Error(`Feed not found: ${feedId}`)
    }

    if (isCanonicalXSourceUrl(existingFeed.url)) {
      const mode: FeedRefreshMode = options?.mode ?? "manual"
      const trigger: XPollTrigger = options?.trigger ?? (mode === "auto" ? "background" : "manual")
      return this.refreshXFeedRecord(existingFeed, feedId, mode, trigger)
    }

    try {
      const preview = await this.buildPreviewData(existingFeed.url, feedId, false, false, {
        allowDiscovery: false,
      })
      const refreshedFeed = buildRefreshedFeed(existingFeed as any, preview.feed as any)

      await FeedService.upsertMany([refreshedFeed] as any)

      const { entries } = preview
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
        const rawRssPublishedAtById = new Map<string, number>()
        const promotedExtraPatches: Array<{ id: string; extra: ExtraModel }> = []

        const entriesToSave = entries.map((entry) => {
          const existingEntryId = resolveExistingEntryIdForRefresh(existingReuseIndex, entry as any)
          const resolvedId = existingEntryId || entry.id
          const existing = existingEntryId ? existingById.get(existingEntryId) : undefined
          // Missing publishedAt must stay "unknown" instead of being rewritten as fetch time.
          const incomingRssPublishedAt = toTimestampMs(entry.publishedAt) ?? 0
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

      return {
        feed: refreshedFeed,
        entriesCount: entries.length,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      await FeedService.upsertMany([buildFailedFeed(existingFeed as any, reason)] as any)
      throw error
    }
  }

  static async refreshAll(options: { mode?: FeedRefreshMode } = {}) {
    const mode: FeedRefreshMode = options.mode ?? "auto"
    const db = DBManager.getDB()
    const visibility = await getActiveVisibilityState()
    const activeFeedIds = Array.from(visibility.activeFeedIds)
    if (activeFeedIds.length === 0) {
      return {
        total: 0,
        successCount: 0,
        failCount: 0,
        skippedCount: 0,
        results: [] as FeedRefreshBatchItemResult[],
      }
    }
    const feeds = await db.query.feedsTable.findMany({
      where: (feeds, { inArray }) => and(inArray(feeds.id, activeFeedIds), isNull(feeds.deletedAt)),
      columns: { id: true, url: true },
    })

    const targets = feeds.filter((f) => !!f.url)

    const refreshResults: FeedRefreshBatchItemResult[] = []
    let cursor = 0
    const runWorker = async () => {
      for (let index = cursor++; index < targets.length; index = cursor++) {
        const feedId = targets[index]!.id
        try {
          const result = await this.refreshFeed(feedId, { mode })
          refreshResults[index] = result?.skipped
            ? { feedId, ok: true, skipped: true, skipReason: result.skipReason }
            : { feedId, ok: true }
        } catch {
          refreshResults[index] = { feedId, ok: false }
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(localFeedRefreshBatchConcurrency, targets.length) }, runWorker),
    )
    const skippedCount = refreshResults.filter((result) => result.skipped).length
    const successCount = refreshResults.filter((result) => result.ok && !result.skipped).length
    const failCount = refreshResults.filter((result) => !result.ok).length

    console.info(
      `[FeedRefreshService.refreshAll] Completed, mode=${mode}, success=${successCount}, skipped=${skippedCount}, fail=${failCount}, total=${targets.length}`,
    )

    return {
      total: targets.length,
      successCount,
      failCount,
      skippedCount,
      results: refreshResults,
    }
  }
}
