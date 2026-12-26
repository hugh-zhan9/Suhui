import { and, eq, isNull } from "drizzle-orm"

import { db } from "../db"
import { listsTable } from "../schemas"
import type { ListSchema } from "../schemas/types"
import type { Resetable } from "./internal/base"
import { conflictUpdateAllExcept } from "./internal/utils"
import { writeRows } from "./internal/write"

class ListServiceStatic implements Resetable {
  async purgeAllForMaintenance() {
    await db.delete(listsTable).execute()
  }

  async reset() {
    await this.purgeAllForMaintenance()
  }

  async upsertMany(lists: ListSchema[]) {
    if (lists.length === 0) return
    const now = Date.now()
    await writeRows(listsTable, (tx) =>
      tx
        .insert(listsTable)
        .values(lists.map((item) => ({ ...item, updatedAt: now, deletedAt: null })))
        .onConflictDoUpdate({
          target: [listsTable.id],
          set: conflictUpdateAllExcept(listsTable, ["id"]),
        }),
    )
  }

  async deleteList(listId: string) {
    const now = Date.now()
    await writeRows(listsTable, (tx) =>
      tx
        .update(listsTable)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(listsTable.id, listId), isNull(listsTable.deletedAt))),
    )
  }

  getListAll() {
    return db.query.listsTable.findMany({
      where: isNull(listsTable.deletedAt),
    })
  }
}

export const ListService = new ListServiceStatic()
