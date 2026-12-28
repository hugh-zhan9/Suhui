import { EntryService } from "@suhui/database/services/entry"
import { FeedService } from "@suhui/database/services/feed"
import { InboxService } from "@suhui/database/services/inbox"
import { ListService } from "@suhui/database/services/list"
import { SubscriptionService } from "@suhui/database/services/subscription"
import { and, eq, isNull } from "drizzle-orm"

import { isReplica } from "~/application/sync/replica-config"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import {
  getCoveredForYouGuids,
  getIncomingXGuids,
  reconcileXForYouDuplicates,
} from "~/application/x/for-you-dedup"
import { parseXSourceInput } from "~/ipc/services/feed-source-resolver"
import { findDuplicateFeed, normalizeFeedUrlForDedup } from "~/ipc/services/rss-dedup"
import {
  buildExistingEntryReuseIndex,
  buildStableLocalEntryId,
  resolveExistingEntryIdForRefresh,
} from "~/ipc/services/rss-refresh"
import { resolvePublishedAtMs, toTimestampMs } from "~/ipc/services/rss-time"
import { DBManager } from "~/manager/db"
import { FeedRefreshService } from "~/manager/feed-refresh"

import { runFeedOperation } from "../feed/operation"
import { applyFeedPublishedAtFallbackAfterUpsert } from "../feed/published-at-fallback"
import { localReadingPipeline } from "../local-reading/pipeline"

type CreateSubscriptionPayload = {
  url: string
  view: number
  category?: string
  title?: string
}

type DeleteTargetsPayload = {
  ids?: string[]
  feedIds?: string[]
  listIds?: string[]
  inboxIds?: string[]
}

const createSubscriptionLocks = new Map<string, Promise<void>>()

const runSerializedByFeedUrl = async <T>(feedUrl: string, task: () => Promise<T>): Promise<T> => {
  const lockKey = normalizeFeedUrlForDedup(feedUrl) || feedUrl.trim()
  const previous = createSubscriptionLocks.get(lockKey) || Promise.resolve()
  let releaseCurrent!: () => void
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve
  })
  const tail = previous.catch(() => undefined).then(() => current)

  createSubscriptionLocks.set(lockKey, tail)
  await previous.catch(() => undefined)

  try {
    return await task()
  } finally {
    releaseCurrent()
    if (createSubscriptionLocks.get(lockKey) === tail) {
      createSubscriptionLocks.delete(lockKey)
    }
  }
}

export class SubscriptionApplicationService {
  async listSubscriptions() {
    const subscriptions = await SubscriptionService.getSubscriptionAll()

    const [feeds, lists, inboxes] = await Promise.all([
      FeedService.getFeedAll(),
      ListService.getListAll(),
      InboxService.getInboxAll(),
    ])

    const feedTitleById = new Map(feeds.map((feed) => [feed.id, feed.title ?? null]))
    const listTitleById = new Map(lists.map((list) => [list.id, list.title ?? null]))
    const inboxTitleById = new Map(inboxes.map((inbox) => [inbox.id, inbox.title ?? null]))

    return subscriptions.map((subscription) => {
      if (subscription.title) return subscription

      let fallbackTitle: string | null = null

      if (subscription.type === "feed" && subscription.feedId) {
        fallbackTitle = feedTitleById.get(subscription.feedId) ?? null
      } else if (subscription.type === "list" && subscription.listId) {
        fallbackTitle = listTitleById.get(subscription.listId) ?? null
      } else if (subscription.type === "inbox" && subscription.inboxId) {
        fallbackTitle = inboxTitleById.get(subscription.inboxId) ?? null
      }

      return {
        ...subscription,
        title: fallbackTitle,
      }
    })
  }

  async createSubscription(payload: CreateSubscriptionPayload) {
    const feedUrl = (payload.url || "").trim()
    if (!feedUrl) {
      throw new Error("Feed URL is required")
    }

    if (isReplica())
      return replicaCoordinator.proxy<
        Awaited<ReturnType<SubscriptionApplicationService["createSubscriptionUnlocked"]>>
      >("/api/subscriptions", payload)
    return runSerializedByFeedUrl(feedUrl, () => this.createSubscriptionUnlocked(payload, feedUrl))
  }

  private async createSubscriptionUnlocked(payload: CreateSubscriptionPayload, feedUrl: string) {
    const createStartedAt = Date.now()
    const db = DBManager.getDB()
    const existingFeeds = await db.query.feedsTable.findMany({
      where: (feeds) => isNull(feeds.deletedAt),
      columns: { id: true, url: true, siteUrl: true },
    })

    const preview = await FeedRefreshService.buildPreviewData(feedUrl)
    const xSource = parseXSourceInput(preview.feed.url)
    const xGuids = xSource ? getIncomingXGuids(preview.entries) : []
    const duplicateFeed = findDuplicateFeed(
      existingFeeds as any,
      preview.feed.url,
      preview.feed.siteUrl,
    )

    if (duplicateFeed) {
      return runFeedOperation(duplicateFeed.id, async () => {
        // Reuse the identity and reading data, but honor the validated source
        // selected by the user instead of silently returning an old endpoint.
        const existingEntries = await db.query.entriesTable.findMany({
          where: (entries) => eq(entries.feedId, duplicateFeed.id),
          columns: { id: true, guid: true, url: true, title: true, publishedAt: true, read: true },
        })
        const reuseIndex = buildExistingEntryReuseIndex(existingEntries as any)
        const existingIds = new Set(existingEntries.map((entry) => entry.id))
        const covered = await getCoveredForYouGuids(duplicateFeed.id, xSource, xGuids)
        const entriesToInsert = preview.entries.flatMap((entry) => {
          const id =
            resolveExistingEntryIdForRefresh(reuseIndex, entry as any) ||
            buildStableLocalEntryId({
              ...entry,
              feedId: duplicateFeed.id,
            })
          if (existingIds.has(id) || covered.has(entry.guid)) return []
          existingIds.add(id)
          return [
            {
              ...entry,
              id,
              feedId: duplicateFeed.id,
              publishedAt: resolvePublishedAtMs(entry.publishedAt),
              insertedAt: toTimestampMs(entry.insertedAt) ?? Date.now(),
              readabilityUpdatedAt: toTimestampMs(entry.readabilityUpdatedAt),
            },
          ]
        })
        // Include soft-deleted rows in identity matching, and only insert missing
        // articles: re-subscribing must not overwrite read state or cached bodies.
        if (entriesToInsert.length) await EntryService.upsertMany(entriesToInsert as any)
        await FeedService.patch(duplicateFeed.id, {
          url: preview.feed.url,
          updatedAt: Date.now(),
          errorAt: null,
          errorMessage: null,
        })
        await localReadingPipeline.processNewEntries(entriesToInsert.map((entry) => entry.id))
        return this.resolveDuplicateFeedSubscription(db, duplicateFeed, payload, xGuids)
      })
    }

    const feed = {
      ...preview.feed,
      title: payload.title || preview.feed.title,
      updatedAt: toTimestampMs(preview.feed.updatedAt) ?? Date.now(),
    }
    await FeedService.upsertMany([feed] as any)

    const subscription = {
      id: `feed/${feed.id}`,
      feedId: feed.id,
      userId: "local_user_id",
      view: payload.view,
      isPrivate: false,
      hideFromTimeline: false,
      title: payload.title || preview.feed.title || null,
      category: payload.category || null,
      type: "feed" as const,
      listId: null,
      inboxId: null,
      createdAt: new Date().toISOString(),
    }
    await SubscriptionService.upsertMany([subscription] as any)

    const covered = await getCoveredForYouGuids(feed.id, xSource, xGuids)
    const previewEntries = preview.entries.filter((entry) => !covered.has(entry.guid))
    const entries = previewEntries.map((entry) => ({
      ...entry,
      publishedAt: resolvePublishedAtMs(entry.publishedAt),
      insertedAt: toTimestampMs(entry.insertedAt) ?? Date.now(),
      readabilityUpdatedAt: toTimestampMs(entry.readabilityUpdatedAt),
    }))
    if (entries.length) await EntryService.upsertMany(entries as any)
    if (xGuids.length) await reconcileXForYouDuplicates({ guids: xGuids, broadcast: true })
    const fallback = await applyFeedPublishedAtFallbackAfterUpsert({
      feed: { url: feed.url, siteUrl: feed.siteUrl },
      entries: entries.map((entry) => ({
        id: entry.id,
        url: entry.url ?? null,
        rssPublishedAt: entry.publishedAt,
      })),
      existingById: new Map(),
      refreshStartedAt: createStartedAt,
      maxBudgetMs: 4_000,
    })
    await localReadingPipeline.processNewEntries(entries.map((entry) => entry.id))

    const responseEntries =
      fallback.correctedById.size > 0
        ? previewEntries.map((entry) => {
            const correctedPublishedAt = fallback.correctedById.get(entry.id)
            return correctedPublishedAt !== undefined
              ? { ...entry, publishedAt: correctedPublishedAt }
              : entry
          })
        : previewEntries

    return {
      feed: { ...feed, type: "feed" as const },
      subscription,
      entries: responseEntries,
    }
  }

  private async resolveDuplicateFeedSubscription(
    db: ReturnType<typeof DBManager.getDB>,
    duplicateFeed: { id: string },
    payload: CreateSubscriptionPayload,
    xGuids: string[],
  ) {
    const existingFeed = await db.query.feedsTable.findFirst({
      where: (feeds) => and(eq(feeds.id, duplicateFeed.id), isNull(feeds.deletedAt)),
    })
    const existingSubscription = await db.query.subscriptionsTable.findFirst({
      where: (subscriptions) =>
        and(
          eq(subscriptions.feedId, duplicateFeed.id),
          eq(subscriptions.type, "feed"),
          isNull(subscriptions.deletedAt),
        ),
    })

    const subscription =
      existingSubscription ??
      ({
        id: `feed/${duplicateFeed.id}`,
        feedId: duplicateFeed.id,
        userId: "local_user_id",
        view: payload.view,
        isPrivate: false,
        hideFromTimeline: false,
        title: payload.title || existingFeed?.title || null,
        category: payload.category || null,
        type: "feed" as const,
        listId: null,
        inboxId: null,
        createdAt: new Date().toISOString(),
      } as const)

    if (!existingSubscription) {
      await SubscriptionService.upsertMany([subscription] as any)
    }

    // Re-subscribing can reactivate a feed. Reconcile only once it is visible.
    if (xGuids.length) await reconcileXForYouDuplicates({ guids: xGuids, broadcast: true })

    const entries = await db.query.entriesTable.findMany({
      where: (entries) => and(eq(entries.feedId, duplicateFeed.id), isNull(entries.deletedAt)),
      orderBy: (entries, { desc }) => [desc(entries.publishedAt)],
      limit: 50,
    })

    return {
      feed: existingFeed,
      subscription,
      entries,
    }
  }

  async deleteSubscription(subscriptionId: string) {
    if (!subscriptionId) return

    await SubscriptionService.delete(subscriptionId)
  }

  async updateSubscription(
    subscriptionId: string,
    payload: {
      title?: string | null
      category?: string | null
      view?: number
    },
  ) {
    await SubscriptionService.patch({
      id: subscriptionId,
      ...payload,
    })

    return SubscriptionService.getSubscriptionAll().then(
      (subscriptions) =>
        subscriptions.find((subscription) => subscription.id === subscriptionId) || null,
    )
  }

  async batchUpdateSubscriptions(payload: {
    feedIds: string[]
    category?: string | null
    view?: number
  }) {
    const feedIds = Array.from(new Set((payload.feedIds || []).filter(Boolean)))
    if (feedIds.length === 0) return

    await SubscriptionService.patchMany({
      feedIds,
      data: {
        ...(typeof payload.view === "number" ? { view: payload.view } : {}),
        ...(payload.category !== undefined ? { category: payload.category } : {}),
      },
    } as any)
  }

  async deleteSubscriptionsByTargets(targets: DeleteTargetsPayload) {
    await SubscriptionService.deleteByTargets(targets)
  }
}

export const subscriptionApplicationService = new SubscriptionApplicationService()
