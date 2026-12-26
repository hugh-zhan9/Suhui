import {
  collectionsTable,
  entriesTable,
  entryHighlightsTable,
  entryNotesTable,
  feedsTable,
  readingQueueTable,
  translationsTable,
} from "@suhui/database/schemas/index"
import { getActiveVisibilityState } from "@suhui/database/services/internal/active-visibility"
import { VocabService } from "@suhui/database/services/vocab"
import type { SupportedActionLanguage } from "@suhui/shared"
import type { VocabContext, VocabItem } from "@suhui/shared/vocab"
import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm"

import { DBManager } from "~/manager/db"

import { createEntryVisibilityWhere } from "../entry/query-builder"
import { subscriptionApplicationService } from "../subscription/service"
import { computeTranslationSourceHash } from "../translation/source-hash"
import { unreadApplicationService } from "../unread/service"

export type RemoteSyncDelta = {
  serverTime: number
  subscriptions: Awaited<ReturnType<typeof subscriptionApplicationService.listSubscriptions>>
  feeds: Array<{
    id: string
    title: string | null
    url: string
    siteUrl: string | null
    image: string | null
    description: string | null
    errorAt: string | null
    errorMessage: string | null
  }>
  unread: Array<{ id: string; count: number }>
  collections: Array<{
    entryId: string
    feedId: string | null
    view: number
    createdAt: string | null
  }>
  readingQueue: Array<{
    entryId: string
    status: "pending" | "completed"
    addedAt: number
    completedAt: number | null
    updatedAt: number
  }>
  entries: Array<{
    id: string
    feedId: string | null
    title: string | null
    url: string | null
    description: string | null
    author: string | null
    publishedAt: number
    insertedAt: number
    read: boolean
    readUpdatedAt: number | null
    hasReadability: boolean
    readabilityUpdatedAt: number | null
    media: unknown[] | null
    attachments: unknown[] | null
  }>
  hasMoreEntries: boolean
  nextEntryCursor: string | null
  annotations: {
    notes: Array<{
      id: string
      entryId: string
      content: string
      createdAt: number
      updatedAt: number
      deletedAt: number | null
    }>
    highlights: Array<{
      id: string
      entryId: string
      source: "rss" | "readability"
      quote: string
      prefix: string
      suffix: string
      startOffset: number | null
      endOffset: number | null
      status: "active" | "orphaned"
      createdAt: number
      updatedAt: number
      deletedAt: number | null
    }>
  }
  vocabItems: VocabItem[]
  vocabContexts: VocabContext[]
}

export type RemoteReadState = {
  readUpdatedAt: number | null
  read: boolean
  deleted: boolean
  readabilityUpdatedAt: number | null
}

export type RemoteBatchContentItem = Pick<
  RemoteSyncDelta["entries"][number],
  | "id"
  | "feedId"
  | "title"
  | "url"
  | "readabilityUpdatedAt"
  | "description"
  | "author"
  | "publishedAt"
  | "media"
  | "attachments"
> & {
  content: string | null
  readabilityContent: string | null
  translation: Pick<
    typeof translationsTable.$inferSelect,
    "title" | "description" | "content" | "readabilityContent" | "sourceHash" | "createdAt"
  > | null
}

export class RemoteSyncError extends Error {
  readonly statusCode = 400

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "RemoteSyncError"
  }
}

type EntryCursor = { insertedAt: number; id: string; publishedAt?: number }

function decodeEntryCursor(cursor: string, coldSync: boolean): EntryCursor {
  try {
    const bytes = Buffer.from(cursor, "base64url")
    if (bytes.toString("base64url") === cursor) {
      const decoded = JSON.parse(bytes.toString("utf8")) as Partial<EntryCursor> | null
      if (
        decoded &&
        typeof decoded.insertedAt === "number" &&
        Number.isSafeInteger(decoded.insertedAt) &&
        typeof decoded.id === "string" &&
        decoded.id.trim().length > 0 &&
        Object.keys(decoded).length === (coldSync ? 3 : 2) &&
        (coldSync ? Number.isSafeInteger(decoded.publishedAt) : decoded.publishedAt === undefined)
      ) {
        return { insertedAt: decoded.insertedAt, id: decoded.id, publishedAt: decoded.publishedAt }
      }
    }
  } catch {
    // Report decoding failures through the same error as invalid cursor fields.
  }
  throw new RemoteSyncError("SUHUI_INVALID_CURSOR", "entryCursor is invalid")
}

export class RemoteSyncApplicationService {
  async getDelta({
    since = 0,
    entryLimit = 200,
    entryCursor,
  }: {
    since?: number
    entryLimit?: number
    entryCursor?: string | null
  } = {}): Promise<RemoteSyncDelta> {
    return DBManager.runTrackedOperation(async () => {
      if (!Number.isSafeInteger(since) || since < 0) {
        throw new RemoteSyncError("SUHUI_INVALID_SINCE", "since must be a non-negative integer")
      }
      if (!Number.isInteger(entryLimit) || entryLimit < 1 || entryLimit > 500) {
        throw new RemoteSyncError(
          "SUHUI_INVALID_LIMIT",
          "entryLimit must be an integer from 1 to 500",
        )
      }

      const coldSync = since === 0
      const cursor = entryCursor == null ? null : decodeEntryCursor(entryCursor, coldSync)
      const serverTime = Date.now()
      const db = DBManager.getDB()
      const visibility = await getActiveVisibilityState()
      const cursorWhere =
        cursor &&
        (cursor.publishedAt === undefined
          ? sql`(${entriesTable.insertedAt}, ${entriesTable.id}) > (${cursor.insertedAt}, ${cursor.id})`
          : sql`(${entriesTable.publishedAt}, ${entriesTable.insertedAt}, ${entriesTable.id}) < (${cursor.publishedAt}, ${cursor.insertedAt}, ${cursor.id})`)

      const [
        subscriptions,
        feeds,
        unread,
        collections,
        readingQueue,
        rows,
        notes,
        highlights,
        vocabDelta,
      ] = await Promise.all([
        subscriptionApplicationService.listSubscriptions(),
        visibility.activeFeedIds.size === 0
          ? Promise.resolve([])
          : db
              .select({
                id: feedsTable.id,
                title: feedsTable.title,
                url: feedsTable.url,
                siteUrl: feedsTable.siteUrl,
                image: feedsTable.image,
                description: feedsTable.description,
                errorAt: feedsTable.errorAt,
                errorMessage: feedsTable.errorMessage,
              })
              .from(feedsTable)
              .where(
                and(
                  inArray(feedsTable.id, [...visibility.activeFeedIds]),
                  isNull(feedsTable.deletedAt),
                ),
              ),
        unreadApplicationService.listUnreadCounts(),
        db
          .select({
            entryId: collectionsTable.entryId,
            feedId: collectionsTable.feedId,
            view: collectionsTable.view,
            createdAt: collectionsTable.createdAt,
          })
          .from(collectionsTable)
          .where(isNull(collectionsTable.deletedAt)),
        db
          .select({
            entryId: readingQueueTable.entryId,
            status: readingQueueTable.status,
            addedAt: readingQueueTable.addedAt,
            completedAt: readingQueueTable.completedAt,
            updatedAt: readingQueueTable.updatedAt,
          })
          .from(readingQueueTable)
          .where(isNull(readingQueueTable.deletedAt))
          .orderBy(desc(readingQueueTable.updatedAt)),
        db
          .select({
            id: entriesTable.id,
            feedId: entriesTable.feedId,
            title: entriesTable.title,
            url: entriesTable.url,
            description: entriesTable.description,
            author: entriesTable.author,
            publishedAt: entriesTable.publishedAt,
            insertedAt: entriesTable.insertedAt,
            read: entriesTable.read,
            readUpdatedAt: entriesTable.readUpdatedAt,
            hasReadability:
              sql`CASE WHEN ${entriesTable.readabilityUpdatedAt} IS NOT NULL OR ${entriesTable.readabilityContent} <> '' THEN 1 ELSE 0 END`.mapWith(
                Boolean,
              ),
            readabilityUpdatedAt: entriesTable.readabilityUpdatedAt,
            media: entriesTable.media,
            attachments: entriesTable.attachments,
          })
          .from(entriesTable)
          .leftJoin(feedsTable, eq(feedsTable.id, entriesTable.feedId))
          .where(
            and(
              isNull(entriesTable.deletedAt),
              isNull(feedsTable.deletedAt),
              createEntryVisibilityWhere(entriesTable, visibility),
              coldSync
                ? undefined
                : or(gte(entriesTable.insertedAt, since), gte(entriesTable.localSyncedAt, since)),
              cursorWhere ?? undefined,
            ),
          )
          .orderBy(
            ...(coldSync
              ? [
                  desc(entriesTable.publishedAt),
                  desc(entriesTable.insertedAt),
                  desc(entriesTable.id),
                ]
              : [asc(entriesTable.insertedAt), asc(entriesTable.id)]),
          )
          .limit(entryLimit + 1),
        db
          .select()
          .from(entryNotesTable)
          .where(gte(entryNotesTable.updatedAt, since))
          .orderBy(asc(entryNotesTable.updatedAt)),
        db
          .select()
          .from(entryHighlightsTable)
          .where(gte(entryHighlightsTable.updatedAt, since))
          .orderBy(asc(entryHighlightsTable.updatedAt)),
        VocabService.getDeltaSince(since),
      ])

      const entries = rows
        .slice(0, entryLimit)
        .map((entry) => ({ ...entry, read: entry.read === true }))
      const hasMoreEntries = rows.length > entryLimit
      let nextEntryCursor: string | null = null
      if (hasMoreEntries) {
        const { id, publishedAt, insertedAt } = entries[entryLimit - 1]!
        const next = coldSync ? { publishedAt, insertedAt, id } : { insertedAt, id }
        nextEntryCursor = Buffer.from(JSON.stringify(next)).toString("base64url")
      }

      return {
        serverTime,
        subscriptions,
        feeds,
        unread,
        collections,
        readingQueue,
        entries,
        hasMoreEntries,
        nextEntryCursor,
        annotations: { notes, highlights },
        vocabItems: vocabDelta.items,
        vocabContexts: vocabDelta.contexts,
      }
    })
  }

  async getReadStates(entryIds: string[]): Promise<{ states: Record<string, RemoteReadState> }> {
    return DBManager.runTrackedOperation(async () => {
      if (
        !Array.isArray(entryIds) ||
        entryIds.length > 500 ||
        entryIds.some((id) => typeof id !== "string")
      ) {
        throw new RemoteSyncError(
          "SUHUI_INVALID_ENTRY_IDS",
          "entryIds must be an array of at most 500 strings",
        )
      }
      const ids = [...new Set(entryIds)]
      if (ids.length === 0) return { states: {} }

      const rows = await DBManager.getDB()
        .select({
          id: entriesTable.id,
          read: entriesTable.read,
          readUpdatedAt: entriesTable.readUpdatedAt,
          deletedAt: entriesTable.deletedAt,
          readabilityUpdatedAt: entriesTable.readabilityUpdatedAt,
        })
        .from(entriesTable)
        .where(inArray(entriesTable.id, ids))
      const rowsById = new Map(rows.map((row) => [row.id, row]))
      const states = Object.fromEntries(
        ids.map((id) => {
          const row = rowsById.get(id)
          return [
            id,
            {
              read: row?.read === true,
              readUpdatedAt: row?.readUpdatedAt ?? null,
              deleted: !row || row.deletedAt !== null,
              readabilityUpdatedAt: row?.readabilityUpdatedAt ?? null,
            },
          ]
        }),
      )
      return { states }
    })
  }

  async getBatchContent({
    entryIds,
    translationLanguage,
  }: {
    entryIds: string[]
    translationLanguage?: SupportedActionLanguage
  }): Promise<{ items: RemoteBatchContentItem[] }> {
    return DBManager.runTrackedOperation(async () => {
      if (
        !Array.isArray(entryIds) ||
        entryIds.length > 50 ||
        entryIds.some((id) => typeof id !== "string")
      ) {
        throw new RemoteSyncError(
          "SUHUI_INVALID_ENTRY_IDS",
          "entryIds must be an array of at most 50 strings",
        )
      }
      if (entryIds.length === 0) return { items: [] }

      const db = DBManager.getDB()
      const visibility = await getActiveVisibilityState()
      const rows = await db
        .select({
          id: entriesTable.id,
          feedId: entriesTable.feedId,
          title: entriesTable.title,
          url: entriesTable.url,
          content: entriesTable.content,
          readabilityContent: entriesTable.readabilityContent,
          readabilityUpdatedAt: entriesTable.readabilityUpdatedAt,
          description: entriesTable.description,
          author: entriesTable.author,
          publishedAt: entriesTable.publishedAt,
          media: entriesTable.media,
          attachments: entriesTable.attachments,
        })
        .from(entriesTable)
        .leftJoin(feedsTable, eq(feedsTable.id, entriesTable.feedId))
        .where(
          and(
            inArray(entriesTable.id, entryIds),
            isNull(entriesTable.deletedAt),
            isNull(feedsTable.deletedAt),
            createEntryVisibilityWhere(entriesTable, visibility),
          ),
        )

      const translations =
        translationLanguage && rows.length > 0
          ? await db
              .select({
                entryId: translationsTable.entryId,
                title: translationsTable.title,
                description: translationsTable.description,
                content: translationsTable.content,
                readabilityContent: translationsTable.readabilityContent,
                sourceHash: translationsTable.sourceHash,
                createdAt: translationsTable.createdAt,
              })
              .from(translationsTable)
              .where(
                and(
                  inArray(
                    translationsTable.entryId,
                    rows.map(({ id }) => id),
                  ),
                  eq(translationsTable.language, translationLanguage),
                ),
              )
          : []
      const translationsById = new Map(
        translations.map(({ entryId, ...translation }) => [entryId, translation]),
      )
      return {
        items: rows.map((row) => {
          const translation = translationsById.get(row.id)
          return {
            ...row,
            translation:
              translation && translation.sourceHash === computeTranslationSourceHash(row)
                ? translation
                : null,
          }
        }),
      }
    })
  }
}

export const remoteSyncApplicationService = new RemoteSyncApplicationService()
