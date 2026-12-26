import { eq } from "drizzle-orm"

import { db } from "../db"
import { usersTable } from "../schemas"
import type { UserSchema } from "../schemas/types"
import type { Resetable } from "./internal/base"
import { conflictUpdateAllExcept } from "./internal/utils"
import { writeRows } from "./internal/write"

class UserServiceStatic implements Resetable {
  getUserAll() {
    return db.query.usersTable.findMany()
  }

  async upsertMany(users: UserSchema[]) {
    if (users.length === 0) return
    await writeRows(usersTable, (tx) =>
      tx
        .insert(usersTable)
        .values(users)
        .onConflictDoUpdate({
          target: [usersTable.id],
          set: conflictUpdateAllExcept(usersTable, ["id"]),
        }),
    )
  }

  async removeCurrentUser() {
    await writeRows(usersTable, (tx) =>
      tx.update(usersTable).set({ isMe: false }).where(eq(usersTable.isMe, true)),
    )
  }

  async purgeAllForMaintenance() {
    await db.delete(usersTable).execute()
  }

  async reset() {
    await this.purgeAllForMaintenance()
  }
}

export const UserService = new UserServiceStatic()
