import type { FeedViewType } from "@suhui/constants"
import { parseXSourceUrl } from "@suhui/shared/x"
import { and, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm"

import { db } from "../db"
import { feedsTable, subscriptionsTable } from "../schemas"
import type { SubscriptionSchema } from "../schemas/types"
import type { Resetable } from "./internal/base"
import { writeRows } from "./internal/write"

type DeleteTargets = {
  ids?: string[]
  feedIds?: string[]
  listIds?: string[]
  inboxIds?: string[]
}

type SubscriptionDeleteResult = {
  feedId: string | null
  listId: string | null
  inboxId: string | null
  type: "feed" | "list" | "inbox"
}

export const collectCleanupTargets = (results: SubscriptionDeleteResult[]) => {
  const feedIds = new Set<string>()
  const listIds = new Set<string>()
  const inboxIds = new Set<string>()

  for (const result of results) {
    if (result.type === "feed" && result.feedId) {
      feedIds.add(result.feedId)
    }
    if (result.type === "list" && result.listId) {
      listIds.add(result.listId)
    }
    if (result.type === "inbox" && result.inboxId) {
      inboxIds.add(result.inboxId)
    }
  }

  return {
    feedIds: Array.from(feedIds),
    listIds: Array.from(listIds),
    inboxIds: Array.from(inboxIds),
  }
}

const SITE_SCRAPE_PROTOCOL = "sitescrape:"

const parseSiteScrapeTarget = (value: string): string | null => {
  if (!value.toLowerCase().startsWith(SITE_SCRAPE_PROTOCOL)) return null
  const target = value.slice(SITE_SCRAPE_PROTOCOL.length)
  try {
    const parsed = new URL(target)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.toString()
  } catch {
    return null
  }
}

const normalizeFeedUrlForSubscriptionDedup = (value?: string | null): string | null => {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null

  const scrapeTarget = parseSiteScrapeTarget(trimmed)
  if (scrapeTarget) {
    const normalizedTarget = normalizeFeedUrlForSubscriptionDedup(scrapeTarget)
    return normalizedTarget && `${SITE_SCRAPE_PROTOCOL}${normalizedTarget}`
  }

  if (/^x:\/\//i.test(trimmed)) {
    const parsedX = parseXSourceUrl(trimmed)
    if (parsedX) return parsedX.url
    try {
      const url = new URL(trimmed)
      url.hash = ""
      const pathname = url.pathname.replace(/\/+$/, "").toLowerCase()
      return `x://${url.host.toLowerCase()}${pathname}${url.search}`
    } catch {
      return trimmed.replace(/\/+$/, "").toLowerCase()
    }
  }

  try {
    const url = new URL(trimmed)
    url.hash = ""
    const pathname = url.pathname.replace(/\/+$/, "")
    if (url.protocol === "rsshub:") {
      return `${url.protocol}//${url.host.toLowerCase()}${pathname}${url.search}`
    }
    url.search = ""
    return `${url.protocol}//${url.host.toLowerCase()}${pathname}`
  } catch {
    return trimmed.replace(/\/+$/, "")
  }
}

export const deduplicateFeedSubscriptionsByUrl = <
  T extends Pick<SubscriptionSchema, "feedId" | "type">,
>(
  subscriptions: T[],
  feeds: Array<{ id?: string | null; feedId?: string | null; url?: string | null }>,
): T[] => {
  const feedUrlById = new Map<string, string | null>()
  for (const feed of feeds) {
    const id = feed.id || feed.feedId
    if (id) {
      feedUrlById.set(id, feed.url ?? null)
    }
  }

  const seenFeedUrlKeys = new Set<string>()
  return subscriptions.filter((subscription) => {
    if (subscription.type !== "feed" || !subscription.feedId) return true

    const key = normalizeFeedUrlForSubscriptionDedup(feedUrlById.get(subscription.feedId))
    if (!key) return true
    if (seenFeedUrlKeys.has(key)) return false

    seenFeedUrlKeys.add(key)
    return true
  })
}

class SubscriptionServiceStatic implements Resetable {
  async getSubscriptionAll() {
    const subscriptions = await db.query.subscriptionsTable.findMany({
      where: isNull(subscriptionsTable.deletedAt),
    })

    const feedIds = Array.from(
      new Set(
        subscriptions
          .filter((subscription) => subscription.type === "feed" && subscription.feedId)
          .map((subscription) => subscription.feedId!),
      ),
    )
    if (feedIds.length === 0) return subscriptions

    const feeds = await db.query.feedsTable.findMany({
      where: and(inArray(feedsTable.id, feedIds), isNull(feedsTable.deletedAt)),
      columns: {
        id: true,
        url: true,
      },
    })

    return deduplicateFeedSubscriptionsByUrl(subscriptions, feeds as any)
  }

  async purgeAllForMaintenance() {
    await db.delete(subscriptionsTable).execute()
  }
  async reset() {
    await this.purgeAllForMaintenance()
  }
  async upsertMany(subscriptions: SubscriptionSchema[]) {
    if (subscriptions.length === 0) return
    const now = Date.now()
    await writeRows(subscriptionsTable, (tx) =>
      tx
        .insert(subscriptionsTable)
        .values(subscriptions.map((item) => ({ ...item, updatedAt: now })))
        .onConflictDoUpdate({
          target: [subscriptionsTable.id],
          set: {
            category: sql`excluded.category`,
            createdAt: sql`excluded.created_at`,
            feedId: sql`excluded.feed_id`,
            listId: sql`excluded.list_id`,
            inboxId: sql`excluded.inbox_id`,
            isPrivate: sql`excluded.is_private`,
            hideFromTimeline: sql`excluded.hide_from_timeline`,
            title: sql`excluded.title`,
            userId: sql`excluded.user_id`,
            view: sql`excluded.view`,
            updatedAt: sql`excluded.updated_at`,
            deletedAt: sql`excluded.deleted_at`,
          },
        }),
    )
  }

  async patch(subscription: Partial<SubscriptionSchema> & { id: string }) {
    await writeRows(subscriptionsTable, (tx) =>
      tx
        .update(subscriptionsTable)
        .set({ ...subscription, updatedAt: subscription.updatedAt ?? Date.now() })
        .where(
          and(eq(subscriptionsTable.id, subscription.id), isNull(subscriptionsTable.deletedAt)),
        ),
    )
  }

  async patchMany({ feedIds, data }: { feedIds: string[]; data: Partial<SubscriptionSchema> }) {
    await writeRows(subscriptionsTable, (tx) =>
      tx
        .update(subscriptionsTable)
        .set({ ...data, updatedAt: data.updatedAt ?? Date.now() })
        .where(
          and(inArray(subscriptionsTable.feedId, feedIds), isNull(subscriptionsTable.deletedAt)),
        ),
    )
  }

  async deleteNotExists(existsIds: string[], view?: FeedViewType) {
    const notExistsIds = await db.query.subscriptionsTable.findMany({
      where: and(
        notInArray(subscriptionsTable.id, existsIds),
        isNull(subscriptionsTable.deletedAt),
        typeof view === "number" ? eq(subscriptionsTable.view, view) : undefined,
      ),
      columns: {
        id: true,
      },
    })
    if (notExistsIds.length === 0) return

    await this.delete(notExistsIds.map((s) => s.id))
  }

  async delete(id: string | string[]) {
    const ids = Array.isArray(id) ? id : [id]
    await this.deleteByTargets({ ids })
  }

  async deleteByTargets({ ids = [], feedIds = [], listIds = [], inboxIds = [] }: DeleteTargets) {
    const conditions = [
      ids.length > 0 ? inArray(subscriptionsTable.id, ids) : undefined,
      feedIds.length > 0 ? inArray(subscriptionsTable.feedId, feedIds) : undefined,
      listIds.length > 0 ? inArray(subscriptionsTable.listId, listIds) : undefined,
      inboxIds.length > 0 ? inArray(subscriptionsTable.inboxId, inboxIds) : undefined,
    ].filter(Boolean)

    if (conditions.length === 0) return

    const whereClause = conditions.length === 1 ? conditions[0]! : or(...conditions)

    const now = Date.now()
    await writeRows(subscriptionsTable, (tx) =>
      tx
        .update(subscriptionsTable)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(whereClause, isNull(subscriptionsTable.deletedAt))),
    )
  }
}
export const SubscriptionService = new SubscriptionServiceStatic()
