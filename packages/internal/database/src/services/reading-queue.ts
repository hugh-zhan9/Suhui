import { and, count, desc, eq, gte, isNull } from "drizzle-orm"

import { db } from "../db"
import { readingQueueTable } from "../schemas"
import type { ReadingQueueSchema } from "../schemas/types"
import { writeRows } from "./internal/write"

class ReadingQueueServiceStatic {
  get(entryId: string) {
    return db.query.readingQueueTable.findFirst({
      where: and(eq(readingQueueTable.entryId, entryId), isNull(readingQueueTable.deletedAt)),
    })
  }

  async upsert(item: ReadingQueueSchema) {
    await writeRows(readingQueueTable, (tx) =>
      tx
        .insert(readingQueueTable)
        .values({ ...item, deletedAt: null })
        .onConflictDoUpdate({
          target: readingQueueTable.entryId,
          set: {
            status: item.status,
            addedAt: item.addedAt,
            completedAt: item.completedAt,
            updatedAt: item.updatedAt,
            deletedAt: null,
          },
        }),
    )
  }

  async remove(entryId: string) {
    const now = Date.now()
    await writeRows(readingQueueTable, (tx) =>
      tx
        .update(readingQueueTable)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(readingQueueTable.entryId, entryId), isNull(readingQueueTable.deletedAt))),
    )
  }

  list(status: "pending" | "completed", limit = 100) {
    return db.query.readingQueueTable.findMany({
      where: and(eq(readingQueueTable.status, status), isNull(readingQueueTable.deletedAt)),
      orderBy:
        status === "pending"
          ? desc(readingQueueTable.addedAt)
          : desc(readingQueueTable.completedAt),
      limit,
    })
  }

  completedSince(since: number) {
    return db.query.readingQueueTable.findMany({
      where: and(gte(readingQueueTable.completedAt, since), isNull(readingQueueTable.deletedAt)),
      columns: { entryId: true, completedAt: true },
    })
  }

  async countByStatus(status: "pending" | "completed", since?: number) {
    const [result] = await db
      .select({ count: count() })
      .from(readingQueueTable)
      .where(
        and(
          isNull(readingQueueTable.deletedAt),
          eq(readingQueueTable.status, status),
          status === "completed" && since !== undefined
            ? gte(readingQueueTable.completedAt, since)
            : undefined,
        ),
      )
    return result?.count ?? 0
  }
}

export const ReadingQueueService = new ReadingQueueServiceStatic()
