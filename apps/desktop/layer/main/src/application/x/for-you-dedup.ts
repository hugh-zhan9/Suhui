import { randomUUID } from "node:crypto"

import {
  collectionsTable,
  entriesTable,
  entryHighlightsTable,
  entryNotesTable,
  feedsTable,
  readingQueueTable,
  subscriptionsTable,
} from "@suhui/database/schemas/index"
import { EntryService } from "@suhui/database/services/entry"
import { UnreadService } from "@suhui/database/services/unread"
import { createEntryChangeEventV1 } from "@suhui/shared/entry-change"
import { and, eq, inArray, isNull, sql } from "drizzle-orm"

import { isReplica } from "~/application/sync/replica-config"
import { parseXSourceInput } from "~/ipc/services/feed-source-resolver"
import { DBManager } from "~/manager/db"
import { getMainRuntime } from "~/runtime/registry"

import { xSessionStore } from "./session"
import type { XSourceDescriptor } from "./types"

const tweetGuid = /^x:tweet:\d{1,32}$/i

export function getIncomingXGuids(entries: { guid: string }[]) {
  return [...new Set(entries.map(({ guid }) => guid).filter((guid) => tweetGuid.test(guid)))]
}

function* chunks(values: string[]) {
  for (let i = 0; i < values.length; i += 500) yield values.slice(i, i + 500)
}

async function loadXFeeds() {
  const rows = await DBManager.getDB()
    .selectDistinct({ id: feedsTable.id, url: feedsTable.url })
    .from(feedsTable)
    .innerJoin(subscriptionsTable, eq(subscriptionsTable.feedId, feedsTable.id))
    .where(
      and(
        isNull(feedsTable.deletedAt),
        eq(subscriptionsTable.type, "feed"),
        isNull(subscriptionsTable.deletedAt),
      ),
    )

  const defaultKey = xSessionStore.getAccount()?.accountId.toLowerCase() ?? "__default__"
  const resolveAccountKey = (accountId?: string | null) =>
    accountId
      ? (xSessionStore.getAccount(accountId)?.accountId ?? accountId).toLowerCase()
      : defaultKey
  const feeds = rows.flatMap(({ id, url }) => {
    const source = parseXSourceInput(url)
    if (!source) return []
    const key = source.kind === "user" ? "*" : resolveAccountKey(source.accountId)
    return [{ id, key, forYou: source.kind === "for_you" }]
  })
  const siblings = (id: string, key: string) =>
    feeds.filter((feed) => feed.id !== id && (feed.key === key || feed.key === "*"))
  return { feeds, resolveAccountKey, siblings }
}

type EntryRow = { id: string; feedId: string; guid: string; read: boolean }

async function loadCoveredRows(feedIds: string[], guids: string[]) {
  const byGuid = new Map<string, EntryRow[]>()
  for (const ids of chunks(feedIds)) {
    for (const batch of chunks(guids)) {
      const rows = await DBManager.getDB()
        .select({
          id: entriesTable.id,
          feedId: entriesTable.feedId,
          guid: entriesTable.guid,
          read: entriesTable.read,
        })
        .from(entriesTable)
        .where(
          and(
            isNull(entriesTable.deletedAt),
            inArray(entriesTable.feedId, ids),
            inArray(entriesTable.guid, batch),
          ),
        )
      for (const row of rows) {
        if (!row.feedId) continue
        const list = byGuid.get(row.guid) ?? []
        list.push({ id: row.id, feedId: row.feedId, guid: row.guid, read: Boolean(row.read) })
        byGuid.set(row.guid, list)
      }
    }
  }
  return byGuid
}

export async function getCoveredForYouGuids(
  feedId: string,
  source: XSourceDescriptor | null,
  guids: string[],
) {
  if (source?.kind !== "for_you" || !guids.length) return new Set<string>()
  const { siblings, resolveAccountKey } = await loadXFeeds()
  const key = resolveAccountKey(source.accountId)
  const covered = await loadCoveredRows(
    siblings(feedId, key).map(({ id }) => id),
    guids,
  )
  return new Set(covered.keys())
}

type Candidate = { id: string; feedId: string; read: boolean }

export async function reconcileXForYouDuplicates(options?: {
  guids?: string[]
  broadcast?: boolean
}) {
  const removedEntryIds: string[] = []
  if (!DBManager.isReady() || isReplica()) return { removedEntryIds }

  const db = DBManager.getDB()
  const { feeds, siblings } = await loadXFeeds()
  const affected = new Set<string>()
  const entryIdsToMarkRead = new Set<string>()
  // Legacy and account-bound For You feeds can share one account. Scan their
  // rows together so aliases never remove each other's last copy.
  const scopes = new Map<string, { otherIds: string[]; byGuid: Map<string, Candidate[]> }>()
  const copiesByFeed = new Map<string, Map<string, Candidate[]>>()
  for (const { id, key, forYou } of feeds) {
    if (!forYou) continue
    let scope = scopes.get(key)
    if (!scope) {
      const covering = siblings(id, key)
      if (!covering.length) continue
      const otherIds = covering.filter((feed) => !feed.forYou).map((feed) => feed.id)
      scope = { otherIds, byGuid: new Map() }
      scopes.set(key, scope)
    }
    copiesByFeed.set(id, scope.byGuid)
  }

  const forYouIds = [...copiesByFeed.keys()]
  if (!forYouIds.length) return { removedEntryIds }
  for (const batch of options?.guids?.length ? chunks(options.guids) : [undefined]) {
    const rows = await db
      .select({
        id: entriesTable.id,
        feedId: entriesTable.feedId,
        guid: entriesTable.guid,
        read: entriesTable.read,
      })
      .from(entriesTable)
      .where(
        and(
          inArray(entriesTable.feedId, forYouIds),
          isNull(entriesTable.deletedAt),
          sql`${entriesTable.guid} LIKE 'x:tweet:%'`,
          batch ? inArray(entriesTable.guid, batch) : undefined,
        ),
      )
    for (const { id, feedId, guid, read } of rows) {
      if (!feedId || !tweetGuid.test(guid)) continue
      const byGuid = copiesByFeed.get(feedId)!
      const copies = byGuid.get(guid) ?? []
      copies.push({ id, feedId, read: Boolean(read) })
      byGuid.set(guid, copies)
    }
  }

  for (const { otherIds, byGuid } of scopes.values()) {
    const coveredByGuid = await loadCoveredRows(otherIds, [...byGuid.keys()])
    const duplicates = [...byGuid].filter(
      ([guid, copies]) =>
        coveredByGuid.has(guid) || copies.some((copy) => copy.feedId !== copies[0]!.feedId),
    )
    const protectedIds = new Set<string>()
    const candidateIds = duplicates.flatMap(([, copies]) => copies.map(({ id }) => id))
    for (const batch of chunks(candidateIds)) {
      for (const table of [
        collectionsTable,
        entryNotesTable,
        entryHighlightsTable,
        readingQueueTable,
      ]) {
        const rows = await db
          .select({ entryId: table.entryId })
          .from(table)
          .where(and(inArray(table.entryId, batch), isNull(table.deletedAt)))
        for (const { entryId } of rows) protectedIds.add(entryId)
      }
    }
    for (const [guid, copies] of duplicates) {
      const coveredRows = coveredByGuid.get(guid) ?? []
      const removable = copies.filter(({ id }) => !protectedIds.has(id))
      // Keep one stable copy when neither another source nor a protected row survives.
      if (coveredRows.length === 0 && removable.length === copies.length) {
        removable.sort((a, b) => a.feedId.localeCompare(b.feedId))
        removable.shift()
      }
      const removedIdsForGuid = new Set(removable.map(({ id }) => id))
      const anyRemovedRead = removable.some(({ read }) => read)
      if (anyRemovedRead) {
        const survivingRows = [
          ...coveredRows,
          ...copies.filter(({ id }) => !removedIdsForGuid.has(id)),
        ]
        for (const row of survivingRows) {
          if (!row.read) {
            entryIdsToMarkRead.add(row.id)
            affected.add(row.feedId)
          }
        }
      }
      for (const { id, feedId } of removable) {
        removedEntryIds.push(id)
        affected.add(feedId)
      }
    }
  }

  if (!removedEntryIds.length && !entryIdsToMarkRead.size) return { removedEntryIds }
  for (const batch of chunks([...entryIdsToMarkRead])) {
    await EntryService.patchMany({ entry: { read: true }, entryIds: batch })
  }
  for (const batch of chunks(removedEntryIds)) await EntryService.deleteMany(batch)
  const counts = await UnreadService.getUnreadAll()
  await UnreadService.upsertMany(counts)
  if (options?.broadcast) {
    const event = createEntryChangeEventV1({
      batchId: randomUUID(),
      reason: "refresh",
      source: "main",
      scope: "feeds",
      feedIds: [...affected],
      completedAt: Date.now(),
    })
    const { RemoteServerManager } = await import("~/remote/manager")
    getMainRuntime().broadcastFeedRefresh(event)
    RemoteServerManager.broadcast("entries.updated", event)
  }
  return { removedEntryIds }
}
