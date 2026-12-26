import type { VocabContext, VocabItem } from "@suhui/shared/vocab"
import { describe, expectTypeOf, it } from "vitest"

import type * as pgSchema from "./postgres"
import type * as sqliteSchema from "./sqlite"

/**
 * D6：两个方言必须推导出相同的域类型，否则 schemas/types.ts 派生的
 * EntrySchema / FeedSchema 等会变成联合类型并级联到全仓库。
 *
 * 这里逐表断言 $inferSelect 与 $inferInsert 双向可赋值（即类型等价）。
 */
describe("两个方言的推导类型等价", () => {
  it("syncChangeLog", () => {
    expectTypeOf<typeof sqliteSchema.syncChangeLogTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.syncChangeLogTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.syncChangeLogTable.$inferInsert>().toEqualTypeOf<
      typeof pgSchema.syncChangeLogTable.$inferInsert
    >()
  })
  it("replicaOutbox", () => {
    expectTypeOf<typeof sqliteSchema.replicaOutboxTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.replicaOutboxTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.replicaOutboxTable.$inferInsert>().toEqualTypeOf<
      typeof pgSchema.replicaOutboxTable.$inferInsert
    >()
  })
  it("syncPeerState", () => {
    expectTypeOf<typeof sqliteSchema.syncPeerStateTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.syncPeerStateTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.syncPeerStateTable.$inferInsert>().toEqualTypeOf<
      typeof pgSchema.syncPeerStateTable.$inferInsert
    >()
  })
  it("translation batches", () => {
    expectTypeOf<typeof sqliteSchema.translationBatchesTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.translationBatchesTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.translationBatchesTable.$inferInsert>().toEqualTypeOf<
      typeof pgSchema.translationBatchesTable.$inferInsert
    >()
  })
  it("entries", () => {
    expectTypeOf<typeof sqliteSchema.entriesTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.entriesTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.entriesTable.$inferInsert>().toEqualTypeOf<
      typeof pgSchema.entriesTable.$inferInsert
    >()
  })

  it("feeds", () => {
    expectTypeOf<typeof sqliteSchema.feedsTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.feedsTable.$inferSelect
    >()
  })

  it("subscriptions（含 boolean 列）", () => {
    expectTypeOf<typeof sqliteSchema.subscriptionsTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.subscriptionsTable.$inferSelect
    >()
  })

  it("entry_rules（含三个 jsonb 列）", () => {
    expectTypeOf<typeof sqliteSchema.entryRulesTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.entryRulesTable.$inferSelect
    >()
  })

  it("时间戳是 number 而不是 Date", () => {
    expectTypeOf<
      typeof sqliteSchema.entriesTable.$inferSelect.publishedAt
    >().toEqualTypeOf<number>()
    expectTypeOf<typeof sqliteSchema.entriesTable.$inferSelect.insertedAt>().toEqualTypeOf<number>()
  })

  // read 列没有 notNull，所以是 boolean | null；关键是它不能是 number
  it("read 是 boolean 而不是 number", () => {
    expectTypeOf<typeof sqliteSchema.entriesTable.$inferSelect.read>().toEqualTypeOf<
      boolean | null
    >()
    expectTypeOf<typeof sqliteSchema.entriesTable.$inferSelect.read>().toEqualTypeOf<
      typeof pgSchema.entriesTable.$inferSelect.read
    >()
  })

  it("jsonb 对应列保留 $type 标注的具体类型", () => {
    expectTypeOf<typeof sqliteSchema.entriesTable.$inferSelect.categories>().toEqualTypeOf<
      typeof pgSchema.entriesTable.$inferSelect.categories
    >()
  })

  it("新补的两张表也对齐", () => {
    expectTypeOf<typeof sqliteSchema.backupRestoreSettingsTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.backupRestoreSettingsTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.contentClusterRebuildStateTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.contentClusterRebuildStateTable.$inferSelect
    >()
  })

  it("vocab_items、vocab_contexts、x_entry_replies 双方言类型等价", () => {
    expectTypeOf<typeof sqliteSchema.vocabItemsTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.vocabItemsTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.vocabItemsTable.$inferInsert>().toEqualTypeOf<
      typeof pgSchema.vocabItemsTable.$inferInsert
    >()
    expectTypeOf<typeof sqliteSchema.vocabContextsTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.vocabContextsTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.vocabContextsTable.$inferInsert>().toEqualTypeOf<
      typeof pgSchema.vocabContextsTable.$inferInsert
    >()
    expectTypeOf<typeof sqliteSchema.xEntryRepliesTable.$inferSelect>().toEqualTypeOf<
      typeof pgSchema.xEntryRepliesTable.$inferSelect
    >()
    expectTypeOf<typeof sqliteSchema.xEntryRepliesTable.$inferInsert>().toEqualTypeOf<
      typeof pgSchema.xEntryRepliesTable.$inferInsert
    >()
    expectTypeOf<typeof pgSchema.vocabItemsTable.$inferSelect>().toEqualTypeOf<VocabItem>()
    expectTypeOf<typeof pgSchema.vocabContextsTable.$inferSelect>().toEqualTypeOf<VocabContext>()
  })
})
