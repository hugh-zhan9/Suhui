import type { ExtraModel } from "@suhui/database/schemas/types"
import { EntryService } from "@suhui/database/services/entry"
import { FeedService } from "@suhui/database/services/feed"
import { getActiveVisibilityState } from "@suhui/database/services/internal/active-visibility"
import { and, eq, inArray, isNull } from "drizzle-orm"

import { runFeedOperation } from "~/application/feed/operation"
import {
  applyFeedPublishedAtFallbackAfterUpsert,
  isSameSiteArticleUrl,
  resolveRefreshEntryPublishedAt,
} from "~/application/feed/published-at-fallback"
import { localReadingPipeline } from "~/application/local-reading/pipeline"
import { store } from "~/lib/store"
import { DBManager } from "~/manager/db"
import { drainPendingOps } from "~/manager/sync-applier"
import { getMainRuntime } from "~/runtime/registry"

import { fetchFeedUrl } from "../ipc/services/feed-fetch"
import { resolveFeedDocument } from "../ipc/services/feed-source-resolver"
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

export class FeedRefreshService {
  public static async buildPreviewData(
    feedUrl: string,
    preferredFeedId?: string,
    allowPublicFallback = false,
    diagnosticsEnabled = false,
    {
      allowDiscovery = true,
      allowScraping = true,
    }: { allowDiscovery?: boolean; allowScraping?: boolean } = {},
  ) {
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

  static async refreshFeed(feedId: string) {
    return DBManager.runTrackedOperation(() =>
      runFeedOperation(feedId, () => this.refreshFeedUnlocked(feedId)),
    )
  }

  private static async refreshFeedUnlocked(feedId: string) {
    const refreshStartedAt = Date.now()
    const db = DBManager.getDB()
    const existingFeed = await db.query.feedsTable.findFirst({
      where: (feeds) => and(eq(feeds.id, feedId), isNull(feeds.deletedAt)),
    })
    if (!existingFeed?.url) {
      throw new Error(`Feed not found: ${feedId}`)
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

      // 尝试重试由于前置依赖缺失而 pending 的同步操作（后台执行）
      drainPendingOps().catch((err) => {
        console.error("[FeedRefreshService] error draining pending ops after refresh:", err)
      })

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

  static async refreshAll() {
    const db = DBManager.getDB()
    const visibility = await getActiveVisibilityState()
    const activeFeedIds = Array.from(visibility.activeFeedIds)
    if (activeFeedIds.length === 0) {
      return {
        total: 0,
        successCount: 0,
        failCount: 0,
        results: [] as Array<{ feedId: string; ok: boolean }>,
      }
    }
    const feeds = await db.query.feedsTable.findMany({
      where: (feeds, { inArray }) => and(inArray(feeds.id, activeFeedIds), isNull(feeds.deletedAt)),
      columns: { id: true, url: true },
    })

    const targets = feeds.filter((f) => !!f.url)

    const refreshResults: Array<{ feedId: string; ok: boolean }> = []
    let cursor = 0
    const runWorker = async () => {
      for (let index = cursor++; index < targets.length; index = cursor++) {
        const feedId = targets[index]!.id
        try {
          await this.refreshFeed(feedId)
          refreshResults[index] = { feedId, ok: true }
        } catch {
          refreshResults[index] = { feedId, ok: false }
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(localFeedRefreshBatchConcurrency, targets.length) }, runWorker),
    )
    const successCount = refreshResults.filter((result) => result.ok).length
    const failCount = targets.length - successCount

    console.info(
      `[FeedRefreshService.refreshAll] Completed, success=${successCount}, fail=${failCount}, total=${targets.length}`,
    )

    return {
      total: targets.length,
      successCount,
      failCount,
      results: refreshResults,
    }
  }
}
