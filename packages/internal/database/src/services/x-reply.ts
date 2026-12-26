import type { XReplyItem, XReplyMediaItem } from "@suhui/shared/x"
import { and, asc, desc, eq, max, notInArray } from "drizzle-orm"

import { db } from "../db"
import { xEntryRepliesTable } from "../schemas"
import type { XEntryReplySchema } from "../schemas/types"
import { conflictUpdateAllExcept } from "./internal/utils"
import { writeRows } from "./internal/write"

export type XReplyRow = typeof xEntryRepliesTable.$inferSelect
export type XReplyOrderBy = "publishedAt" | "likes"

const INSERT_CHUNK_SIZE = 100

const parseMediaJson = (mediaJson: string | null | undefined): XReplyMediaItem[] => {
  if (!mediaJson) return []
  try {
    const parsed = JSON.parse(mediaJson)
    return Array.isArray(parsed) ? (parsed as XReplyMediaItem[]) : []
  } catch {
    return []
  }
}

const serializeMediaJson = (media: XReplyMediaItem[] | undefined | null): string | null => {
  if (!media || media.length === 0) return null
  return JSON.stringify(media)
}

const isReplyItemInput = (input: XReplyItem | XEntryReplySchema): input is XReplyItem =>
  "media" in input && Array.isArray(input.media)

const toReplyItem = (row: XReplyRow): XReplyItem => ({
  id: row.id,
  entryId: row.entryId,
  parentId: row.parentId,
  authorName: row.authorName,
  authorHandle: row.authorHandle,
  authorAvatar: row.authorAvatar,
  contentHtml: row.contentHtml,
  media: parseMediaJson(row.mediaJson),
  publishedAt: row.publishedAt,
  likeCount: row.likeCount,
  replyCount: row.replyCount,
  fetchedAt: row.fetchedAt,
})

const toReplyRow = (entryId: string, input: XReplyItem | XEntryReplySchema): XEntryReplySchema => ({
  id: input.id,
  entryId,
  parentId: input.parentId ?? null,
  authorName: input.authorName,
  authorHandle: input.authorHandle,
  authorAvatar: input.authorAvatar ?? null,
  contentHtml: input.contentHtml,
  mediaJson: isReplyItemInput(input) ? serializeMediaJson(input.media) : (input.mediaJson ?? null),
  publishedAt: input.publishedAt,
  likeCount: input.likeCount ?? 0,
  replyCount: input.replyCount ?? 0,
  fetchedAt: input.fetchedAt,
})

class XReplyServiceStatic {
  async getByEntryId(
    entryId: string,
    options?: { orderBy?: XReplyOrderBy },
  ): Promise<XReplyItem[]> {
    const rows = await this.getRawByEntryId(entryId, options)
    return rows.map(toReplyItem)
  }

  async getRawByEntryId(
    entryId: string,
    options?: { orderBy?: XReplyOrderBy },
  ): Promise<XReplyRow[]> {
    const orderBy =
      options?.orderBy === "likes"
        ? [
            desc(xEntryRepliesTable.likeCount),
            asc(xEntryRepliesTable.publishedAt),
            asc(xEntryRepliesTable.id),
          ]
        : [asc(xEntryRepliesTable.publishedAt), asc(xEntryRepliesTable.id)]

    return db
      .select()
      .from(xEntryRepliesTable)
      .where(eq(xEntryRepliesTable.entryId, entryId))
      .orderBy(...orderBy)
  }

  async getLatestFetchedAt(entryId: string): Promise<number | null> {
    const [row] = await db
      .select({ latest: max(xEntryRepliesTable.fetchedAt) })
      .from(xEntryRepliesTable)
      .where(eq(xEntryRepliesTable.entryId, entryId))
    return row?.latest ?? null
  }

  async replaceForEntry(
    entryId: string,
    replies: Array<XReplyItem | XEntryReplySchema>,
  ): Promise<XReplyItem[]> {
    const normalizedEntryId = entryId.trim()
    if (!normalizedEntryId) {
      throw new Error("XReply entryId must not be empty")
    }
    const deduped = new Map<string, XEntryReplySchema>()
    for (const reply of replies) {
      const replyId = reply.id.trim()
      if (!replyId) {
        throw new Error("XReply id must not be empty")
      }
      deduped.set(replyId, toReplyRow(normalizedEntryId, { ...reply, id: replyId }))
    }
    const rows = [...deduped.values()]

    if (rows.length === 0) {
      await this.deleteByEntryId(normalizedEntryId)
      return []
    }

    const incomingIds = rows.map((row) => row.id)

    // When reply count is large, delete first to avoid SQLite bind variable limits in NOT IN.
    if (incomingIds.length > 500) {
      await this.deleteByEntryId(normalizedEntryId)
    }

    const conflictSet = conflictUpdateAllExcept(xEntryRepliesTable as any, ["id"])
    for (let i = 0; i < rows.length; i += INSERT_CHUNK_SIZE) {
      const chunk = rows.slice(i, i + INSERT_CHUNK_SIZE)
      await writeRows(xEntryRepliesTable, (tx) =>
        tx
          .insert(xEntryRepliesTable)
          .values(chunk)
          .onConflictDoUpdate({
            target: xEntryRepliesTable.id,
            set: conflictSet as any,
          }),
      )
    }

    if (incomingIds.length <= 500) {
      await writeRows(
        xEntryRepliesTable,
        (tx) =>
          tx
            .delete(xEntryRepliesTable)
            .where(
              and(
                eq(xEntryRepliesTable.entryId, normalizedEntryId),
                notInArray(xEntryRepliesTable.id, incomingIds),
              ),
            ),
        { remove: true },
      )
    }

    return this.getByEntryId(normalizedEntryId)
  }

  async deleteByEntryId(entryId: string): Promise<void> {
    await writeRows(
      xEntryRepliesTable,
      (tx) => tx.delete(xEntryRepliesTable).where(eq(xEntryRepliesTable.entryId, entryId)),
      { remove: true },
    )
  }
}

export const XReplyService = new XReplyServiceStatic()
