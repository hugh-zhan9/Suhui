import { eq } from "drizzle-orm"

import { db } from "../db"
import { summariesTable } from "../schemas"
import type { SummarySchema } from "../schemas/types"
import type { Resetable } from "./internal/base"
import { writeRows } from "./internal/write"

class SummaryServiceStatic implements Resetable {
  async purgeAllForMaintenance() {
    await db.delete(summariesTable)
  }

  async reset() {
    await this.purgeAllForMaintenance()
  }

  async insertSummary(data: Omit<SummarySchema, "createdAt">) {
    const updateExceptEmpty = Object.fromEntries(
      Object.entries({
        summary: data.summary,
        readabilitySummary: data.readabilitySummary,
      }).filter(([_, value]) => !!value),
    )

    await writeRows(summariesTable, (tx) =>
      tx
        .insert(summariesTable)
        .values({
          ...data,
          createdAt: new Date().toISOString(),
        })
        .onConflictDoUpdate({
          target: [summariesTable.entryId, summariesTable.language],
          set: updateExceptEmpty,
        }),
    )
  }

  async getSummary(entryId: string) {
    const summary = await db.query.summariesTable.findFirst({
      where: eq(summariesTable.entryId, entryId),
    })

    return summary
  }

  async getAllSummaries() {
    const summaries = await db.query.summariesTable.findMany()
    return summaries
  }

  async purgeByEntryIdForMaintenance(entryId: string) {
    await db.delete(summariesTable).where(eq(summariesTable.entryId, entryId))
  }
}

export const summaryService = new SummaryServiceStatic()
