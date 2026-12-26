import { and, eq, inArray, isNull } from "drizzle-orm"

import { db } from "../db"
import {
  entryRuleApplicationsTable,
  entryRulesTable,
  entryTagsTable,
  entryUserStateTable,
} from "../schemas"
import type { EntryRuleApplicationSchema, EntryRuleSchema, EntryTagSchema } from "../schemas/types"
import { writeRows } from "./internal/write"

class EntryRuleServiceStatic {
  getActiveRules() {
    return db.query.entryRulesTable.findMany({
      where: and(eq(entryRulesTable.enabled, true), isNull(entryRulesTable.deletedAt)),
    })
  }

  getAllRules() {
    return db.query.entryRulesTable.findMany({ where: isNull(entryRulesTable.deletedAt) })
  }

  getRule(id: string) {
    return db.query.entryRulesTable.findFirst({
      where: and(eq(entryRulesTable.id, id), isNull(entryRulesTable.deletedAt)),
    })
  }

  async upsertRule(rule: EntryRuleSchema) {
    await writeRows(entryRulesTable, (tx) =>
      tx
        .insert(entryRulesTable)
        .values(rule)
        .onConflictDoUpdate({
          target: entryRulesTable.id,
          set: {
            name: rule.name,
            enabled: rule.enabled,
            feedIds: rule.feedIds,
            titleKeywords: rule.titleKeywords,
            actions: rule.actions,
            version: rule.version,
            updatedAt: rule.updatedAt,
            deletedAt: rule.deletedAt,
          },
        }),
    )
  }

  async recordApplications(applications: EntryRuleApplicationSchema[]) {
    if (applications.length === 0) return
    await writeRows(entryRuleApplicationsTable, (tx) =>
      tx.insert(entryRuleApplicationsTable).values(applications).onConflictDoNothing(),
    )
  }

  getApplications(ruleId: string, ruleVersion: number, entryIds: string[]) {
    if (entryIds.length === 0) return Promise.resolve([])
    return db.query.entryRuleApplicationsTable.findMany({
      where: and(
        eq(entryRuleApplicationsTable.ruleId, ruleId),
        eq(entryRuleApplicationsTable.ruleVersion, ruleVersion),
        inArray(entryRuleApplicationsTable.entryId, entryIds),
      ),
    })
  }

  async addTags(tags: EntryTagSchema[]) {
    if (tags.length === 0) return
    const now = Date.now()
    await writeRows(entryTagsTable, (tx) =>
      tx
        .insert(entryTagsTable)
        .values(tags.map((tag) => ({ ...tag, updatedAt: tag.updatedAt ?? now, deletedAt: null })))
        .onConflictDoUpdate({
          target: [entryTagsTable.entryId, entryTagsTable.tag],
          set: { updatedAt: now, deletedAt: null },
        }),
    )
  }

  getTags(entryIds: string[]) {
    if (entryIds.length === 0) return Promise.resolve([])
    return db.query.entryTagsTable.findMany({
      where: and(inArray(entryTagsTable.entryId, entryIds), isNull(entryTagsTable.deletedAt)),
    })
  }

  async setHidden(entryId: string, hidden: boolean, updatedAt: number) {
    await writeRows(entryUserStateTable, (tx) =>
      tx.insert(entryUserStateTable).values({ entryId, hidden, updatedAt }).onConflictDoUpdate({
        target: entryUserStateTable.entryId,
        set: { hidden, updatedAt },
      }),
    )
  }

  async removeTags(entryId: string, tags: string[]) {
    if (tags.length === 0) return
    const now = Date.now()
    await writeRows(entryTagsTable, (tx) =>
      tx
        .update(entryTagsTable)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(entryTagsTable.entryId, entryId),
            inArray(entryTagsTable.tag, tags),
            isNull(entryTagsTable.deletedAt),
          ),
        ),
    )
  }
}

export const EntryRuleService = new EntryRuleServiceStatic()
