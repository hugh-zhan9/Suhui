import { EntryService } from "@suhui/database/services/entry"
import { readability } from "@suhui/readability"
import { and, eq, isNull } from "drizzle-orm"

import {
  isSameSiteArticleUrl,
  mergeEntryPageDateExtra,
  type PageDateInput,
} from "~/application/feed/published-at-fallback"
import { normalizeEntryUrl } from "~/ipc/services/rss-refresh"
import { DBManager } from "~/manager/db"
import { syncLogger } from "~/manager/sync-logger"

import { entryQueryService } from "./query-service"

export class EntryApplicationService {
  async getEntry(entryId: string) {
    return entryQueryService.getDetail(entryId, "desktop-non-deleted")
  }

  async applyPageDateFallback(
    entryId: string,
    pageDate: PageDateInput,
    fetchedUrl?: string,
  ): Promise<{ publishedAt?: number; corrected: boolean }> {
    const entry = await entryQueryService.getDetail(entryId, "desktop-non-deleted")
    if (!entry) return { corrected: false }
    if (fetchedUrl && normalizeEntryUrl(fetchedUrl) !== normalizeEntryUrl(entry.url)) {
      return { corrected: false }
    }

    const db = DBManager.getDB()
    const feed = entry.feedId
      ? await db.query.feedsTable.findFirst({
          where: (feeds) => and(eq(feeds.id, entry.feedId!), isNull(feeds.deletedAt)),
          columns: { url: true, siteUrl: true },
        })
      : null

    const sameSite = isSameSiteArticleUrl({
      articleUrl: entry.url,
      feedSiteUrl: feed?.siteUrl,
      feedUrl: feed?.url,
    })

    const { extra, correction } = mergeEntryPageDateExtra({
      existingExtra: entry.extra ?? null,
      incoming: { ...pageDate, source: "readability" },
      rssPublishedAt: entry.publishedAt,
      sameSite,
    })

    await EntryService.patch({
      id: entryId,
      extra,
      ...(correction ? { publishedAt: correction.publishedAt } : {}),
    })

    return {
      corrected: Boolean(correction),
      ...(correction ? { publishedAt: correction.publishedAt } : {}),
    }
  }

  /**
   * Extracted article body for an entry, fetching it once and keeping it.
   *
   * The desktop reads the same `readabilityContent` column, so whichever side
   * asks first pays for the fetch and both get the result afterwards. The URL
   * comes from the stored entry rather than the caller, so this cannot be used
   * to make the app fetch an arbitrary address.
   */
  async ensureReadabilityContent(entryId: string) {
    const entry = await entryQueryService.getDetail(entryId, "desktop-non-deleted")
    if (!entry) return null
    if (entry.readabilityContent) return entry.readabilityContent

    const url = entry.url
    if (!url || !/^https?:\/\//i.test(url)) return null

    const parsed = await readability(url)
    const content = parsed?.content
    if (!content) return null

    const patch: {
      readabilityContent: string
      readabilityUpdatedAt: number
      extra?: typeof entry.extra
      publishedAt?: number
    } = {
      readabilityContent: content,
      readabilityUpdatedAt: Date.now(),
    }

    if ("pagePublishedAt" in parsed || "pageModifiedAt" in parsed) {
      const db = DBManager.getDB()
      const feed = entry.feedId
        ? await db.query.feedsTable.findFirst({
            where: (feeds) => and(eq(feeds.id, entry.feedId!), isNull(feeds.deletedAt)),
            columns: { url: true, siteUrl: true },
          })
        : null
      const sameSite = isSameSiteArticleUrl({
        articleUrl: entry.url,
        feedSiteUrl: feed?.siteUrl,
        feedUrl: feed?.url,
      })
      const { extra, correction } = mergeEntryPageDateExtra({
        existingExtra: entry.extra ?? null,
        incoming: {
          publishedAt: parsed.pagePublishedAt ?? null,
          modifiedAt: parsed.pageModifiedAt ?? null,
          precision: parsed.pagePublishedPrecision ?? null,
          modifiedPrecision: parsed.pageModifiedPrecision ?? null,
          source: "readability",
        },
        rssPublishedAt: entry.publishedAt,
        sameSite,
      })
      patch.extra = extra
      if (correction) {
        patch.publishedAt = correction.publishedAt
      }
    }

    await EntryService.patchMany({
      entry: patch,
      entryIds: [entryId],
    })
    return content
  }

  async listEntries(options?: { feedId?: string; unreadOnly?: boolean }) {
    const page = await entryQueryService.list({
      scope: options?.feedId ? { kind: "feeds", feedIds: [options.feedId] } : { kind: "timeline" },
      ...(options?.unreadOnly ? { read: false } : {}),
    })
    return page.items
  }

  async updateReadStatus(payload: { entryIds: string[]; read: boolean }) {
    const { entryIds, read } = payload
    if (!entryIds || entryIds.length === 0) return

    await EntryService.patchMany({
      entry: { read },
      entryIds,
    })
    for (const entryId of entryIds) {
      syncLogger.record({
        type: read ? "entry.mark_read" : "entry.mark_unread",
        entityType: "entry",
        entityId: entryId,
      })
    }
  }
}

export const entryApplicationService = new EntryApplicationService()
