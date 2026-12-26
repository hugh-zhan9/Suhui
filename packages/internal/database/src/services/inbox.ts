import { and, eq, isNull } from "drizzle-orm"

import { db } from "../db"
import { inboxesTable } from "../schemas"
import type { InboxSchema } from "../schemas/types"
import type { Resetable } from "./internal/base"
import { conflictUpdateAllExcept } from "./internal/utils"
import { writeRows } from "./internal/write"

class InboxServiceStatic implements Resetable {
  async purgeAllForMaintenance() {
    await db.delete(inboxesTable).execute()
  }

  async reset() {
    await this.purgeAllForMaintenance()
  }

  async deleteById(id: string) {
    await writeRows(inboxesTable, (tx) =>
      tx
        .update(inboxesTable)
        .set({ deletedAt: Date.now() })
        .where(and(eq(inboxesTable.id, id), isNull(inboxesTable.deletedAt))),
    )
  }

  getInboxAll() {
    return db.query.inboxesTable.findMany({
      where: isNull(inboxesTable.deletedAt),
    })
  }

  async upsertMany(inboxes: InboxSchema[]) {
    if (inboxes.length === 0) return
    await writeRows(inboxesTable, (tx) =>
      tx
        .insert(inboxesTable)
        .values(inboxes)
        .onConflictDoUpdate({
          target: [inboxesTable.id],
          set: conflictUpdateAllExcept(inboxesTable, ["id"]),
        }),
    )
  }
}

export const InboxService = new InboxServiceStatic()
