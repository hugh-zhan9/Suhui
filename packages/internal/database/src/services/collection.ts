import { and, eq, inArray, isNull } from "drizzle-orm"

import { db } from "../db"
import { collectionsTable } from "../schemas"
import type { CollectionSchema } from "../schemas/types"
import type { Resetable } from "./internal/base"
import { conflictUpdateAllExcept } from "./internal/utils"
import { writeRows } from "./internal/write"

class CollectionServiceStatic implements Resetable {
  async purgeAllForMaintenance() {
    await db.delete(collectionsTable).execute()
  }

  async reset() {
    await this.purgeAllForMaintenance()
  }

  async upsertMany(collections: CollectionSchema[], options?: { reset?: boolean }) {
    if (collections.length === 0) return

    if (options?.reset) {
      await this.purgeAllForMaintenance()
    }

    const now = Date.now()
    await writeRows(collectionsTable, (tx) =>
      tx
        .insert(collectionsTable)
        .values(
          collections.map((item) => ({
            ...item,
            updatedAt: item.updatedAt ?? now,
            deletedAt: null,
          })),
        )
        .onConflictDoUpdate({
          target: [collectionsTable.entryId],
          set: conflictUpdateAllExcept(collectionsTable, ["entryId"]),
        }),
    )
  }

  async delete(entryId: string) {
    const now = Date.now()
    await writeRows(collectionsTable, (tx) =>
      tx
        .update(collectionsTable)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(collectionsTable.entryId, entryId), isNull(collectionsTable.deletedAt))),
    )
  }

  async deleteMany(entryId: string[]) {
    if (entryId.length === 0) return
    const now = Date.now()
    await writeRows(collectionsTable, (tx) =>
      tx
        .update(collectionsTable)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(inArray(collectionsTable.entryId, entryId), isNull(collectionsTable.deletedAt))),
    )
  }

  getCollectionMany(entryId: string[]) {
    return db.query.collectionsTable.findMany({
      where: and(inArray(collectionsTable.entryId, entryId), isNull(collectionsTable.deletedAt)),
    })
  }

  getCollectionAll() {
    return db.query.collectionsTable.findMany({
      where: isNull(collectionsTable.deletedAt),
    })
  }
}

export const CollectionService = new CollectionServiceStatic()
