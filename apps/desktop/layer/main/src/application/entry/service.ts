import { EntryService } from "@suhui/database/services/entry"
import { readability } from "@suhui/readability"
import { hasUnmergedArticlePagination } from "@suhui/shared/article-pagination"
import { and, eq, isNull } from "drizzle-orm"

import {
  isSameSiteArticleUrl,
  mergeEntryPageDateExtra,
  type PageDateInput,
} from "~/application/feed/published-at-fallback"
import { isReplica } from "~/application/sync/replica-config"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import { normalizeEntryUrl } from "~/ipc/services/rss-refresh"
import { DBManager } from "~/manager/db"

import { entryQueryService } from "./query-service"

const X_TWEET_GUID_PREFIX = "x:tweet:"
const SQL_IN_CHUNK_SIZE = 400

const isXTweetGuid = (guid: unknown): guid is string =>
  typeof guid === "string" &&
  guid.startsWith(X_TWEET_GUID_PREFIX) &&
  guid.length > X_TWEET_GUID_PREFIX.length

const chunkStrings = (values: string[], size = SQL_IN_CHUNK_SIZE): string[][] => {
  if (values.length === 0) return []
  if (values.length <= size) return [values]
  const chunks: string[][] = []
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size))
  }
  return chunks
}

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
   * Reuse the extracted article unless it still contains an unmerged pagination bar.
   *
   * The desktop reads the same `readabilityContent` column, so whichever side
   * asks first pays for the fetch and both get the result afterwards. The URL
   * comes from the stored entry rather than the caller, so this cannot be used
   * to make the app fetch an arbitrary address.
   */
  async ensureReadabilityContent(entryId: string) {
    const entry = await entryQueryService.getDetail(entryId, "desktop-non-deleted")
    if (!entry) return null
    const cached = entry.readabilityContent
    if (cached && !hasUnmergedArticlePagination(cached, entry.url)) return cached

    const url = entry.url
    if (!url || !/^https?:\/\//i.test(url)) return cached || null

    if (isReplica()) {
      try {
        const proxied = (
          await replicaCoordinator.proxy<{ content: string | null }>(
            `/api/entries/${encodeURIComponent(entryId)}/readability`,
          )
        ).content
        return proxied || cached || null
      } catch (error) {
        if (cached) return cached
        throw error
      }
    }

    let parsed
    try {
      parsed = await readability(url)
    } catch (error) {
      if (cached) return cached
      throw error
    }
    if (!parsed?.content) return cached || null
    const { content } = parsed
    if (cached && hasUnmergedArticlePagination(content, url) && content.length <= cached.length) {
      return cached
    }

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

  private async expandReadStatusEntryIds(
    entryIds: string[],
    requireAll: boolean,
  ): Promise<string[]> {
    const requestedIds = Array.from(
      new Set(entryIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
    )
    if (requestedIds.length === 0) return []

    const db = DBManager.getDB()
    const targetEntries: Array<{ id: string; guid: string }> = []
    for (const chunk of chunkStrings(requestedIds)) {
      const rows = await db.query.entriesTable.findMany({
        where: (entries, { inArray }) => and(inArray(entries.id, chunk), isNull(entries.deletedAt)),
        columns: { id: true, guid: true },
      })
      targetEntries.push(...rows)
    }

    if (requireAll && targetEntries.length !== requestedIds.length)
      throw new Error("REMOTE_ENTRY_NOT_FOUND")
    if (targetEntries.length === 0) return []

    const affectedEntryIds = new Set<string>()
    const queriedXGuids = new Set<string>()
    const initialXGuids: string[] = []

    for (const entry of targetEntries) {
      affectedEntryIds.add(entry.id)
      if (isXTweetGuid(entry.guid) && !queriedXGuids.has(entry.guid)) {
        queriedXGuids.add(entry.guid)
        initialXGuids.push(entry.guid)
      }
    }

    // 1. Expand X tweets across all feeds sharing the exact x:tweet:* guid (even before clustering).
    if (initialXGuids.length > 0) {
      for (const chunk of chunkStrings(initialXGuids)) {
        const siblingXEntries = await db.query.entriesTable.findMany({
          where: (entries, { inArray }) =>
            and(inArray(entries.guid, chunk), isNull(entries.deletedAt)),
          columns: { id: true },
        })
        for (const sibling of siblingXEntries) {
          affectedEntryIds.add(sibling.id)
        }
      }
    }

    // 2. Expand folded cluster siblings across all clusters containing any affected entry.
    const clusterIds = new Set<string>()
    for (const chunk of chunkStrings(Array.from(affectedEntryIds))) {
      const memberships = await db.query.contentClusterMembersTable.findMany({
        where: (member, { inArray }) => inArray(member.entryId, chunk),
        columns: { clusterId: true },
      })
      for (const membership of memberships) {
        if (membership.clusterId) clusterIds.add(membership.clusterId)
      }
    }

    if (clusterIds.size > 0) {
      const candidateMemberIds = new Set<string>()
      for (const chunk of chunkStrings(Array.from(clusterIds))) {
        const members = await db.query.contentClusterMembersTable.findMany({
          where: (member, { inArray }) => inArray(member.clusterId, chunk),
          columns: { entryId: true },
        })
        for (const member of members) {
          if (member.entryId && !affectedEntryIds.has(member.entryId)) {
            candidateMemberIds.add(member.entryId)
          }
        }
      }

      if (candidateMemberIds.size > 0) {
        const newlyDiscoveredXGuids: string[] = []
        for (const chunk of chunkStrings(Array.from(candidateMemberIds))) {
          const activeMembers = await db.query.entriesTable.findMany({
            where: (entries, { inArray }) =>
              and(inArray(entries.id, chunk), isNull(entries.deletedAt)),
            columns: { id: true, guid: true },
          })
          for (const member of activeMembers) {
            affectedEntryIds.add(member.id)
            if (isXTweetGuid(member.guid) && !queriedXGuids.has(member.guid)) {
              queriedXGuids.add(member.guid)
              newlyDiscoveredXGuids.push(member.guid)
            }
          }
        }

        if (newlyDiscoveredXGuids.length > 0) {
          for (const chunk of chunkStrings(newlyDiscoveredXGuids)) {
            const extraXSiblings = await db.query.entriesTable.findMany({
              where: (entries, { inArray }) =>
                and(inArray(entries.guid, chunk), isNull(entries.deletedAt)),
              columns: { id: true },
            })
            for (const sibling of extraXSiblings) {
              affectedEntryIds.add(sibling.id)
            }
          }
        }
      }
    }

    return Array.from(affectedEntryIds)
  }

  async updateReadStatus(
    payload: { entryIds: string[]; read: boolean },
    requireAll = false,
  ): Promise<string[]> {
    const { entryIds, read } = payload
    if (!entryIds || entryIds.length === 0) return []

    const affectedEntryIds = await this.expandReadStatusEntryIds(entryIds, requireAll)
    if (affectedEntryIds.length === 0) return []

    for (const chunk of chunkStrings(affectedEntryIds)) {
      await EntryService.patchMany({
        entry: { read },
        entryIds: chunk,
      })
    }
    return affectedEntryIds
  }
}

export const entryApplicationService = new EntryApplicationService()
