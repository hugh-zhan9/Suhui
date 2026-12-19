import { beforeEach, describe, expect, it, vi } from "vitest"

const { connect, query, release } = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
}))

vi.mock("@suhui/database/db.main", () => ({
  getMainPgPool: () => ({ connect }),
}))

import { PostgresBackupStorage } from "./storage"

describe("PostgresBackupStorage restore isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    query.mockResolvedValue({ rows: [] })
    connect.mockResolvedValue({ query, release })
  })

  it("waits for existing writes by locking restore tables before returning a transaction", async () => {
    const storage = new PostgresBackupStorage()

    const transaction = await storage.beginRestore()

    expect(query.mock.calls[0]?.[0]).toBe("BEGIN")
    expect(query.mock.calls[1]?.[0]).toMatch(/^LOCK TABLE /)
    expect(query.mock.calls[1]?.[0]).toContain('"entries"')
    expect(query.mock.calls[1]?.[0]).toContain('"entry_notes"')
    expect(query.mock.calls[1]?.[0]).toContain('"vocab_items"')
    expect(query.mock.calls[1]?.[0]).toContain('"vocab_contexts"')
    expect(query.mock.calls[1]?.[0]).toContain('"pending_sync_ops"')
    await transaction.rollback()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("rolls back and releases the client when lock acquisition fails", async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error("lock failed"))
    const storage = new PostgresBackupStorage()

    await expect(storage.beginRestore()).rejects.toThrow("lock failed")

    expect(query).toHaveBeenCalledWith("ROLLBACK")
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("keeps active/read state and rejects older timestamped rows during merge", async () => {
    const transaction = await new PostgresBackupStorage().beginRestore("merge")
    await transaction.upsert([
      {
        type: "record",
        entity: "entries",
        key: '["entry-1"]',
        value: { id: "entry-1", read: false, deleted_at: 10 },
      },
    ])
    expect(query.mock.calls.at(-1)?.[0]).toContain('"entries"."read" IS TRUE')
    expect(query.mock.calls.at(-1)?.[0]).toContain('"entries"."deleted_at" IS NULL')

    await transaction.upsert([
      {
        type: "record",
        entity: "entry_notes",
        key: '["note-1"]',
        value: { id: "note-1", updated_at: 10, deleted_at: null },
      },
    ])
    expect(query.mock.calls.at(-1)?.[0]).toContain(
      'WHERE EXCLUDED."updated_at" >= "entry_notes"."updated_at"',
    )
    await transaction.rollback()
  })

  it("clears an interrupted cluster rebuild during replace restore", async () => {
    const transaction = await new PostgresBackupStorage().beginRestore("replace")

    await transaction.clear()

    expect(query).toHaveBeenCalledWith('DELETE FROM "content_cluster_rebuild_state"')
    await transaction.rollback()
  })
  it("guards complete translation and batch timestamps during merge", async () => {
    const transaction = await new PostgresBackupStorage().beginRestore("merge")
    await transaction.upsert([
      {
        type: "record",
        entity: "translations",
        key: "t",
        value: {
          entry_id: "e",
          language: "zh-CN",
          content: "old",
          created_at: "2020-01-01T00:00:00.000Z",
        },
      },
    ])
    expect(query.mock.calls.at(-1)?.[0]).toContain(
      'WHERE EXCLUDED."created_at" >= "translations"."created_at"',
    )
    await transaction.upsert([
      {
        type: "record",
        entity: "translation_batches",
        key: "b",
        value: {
          entry_id: "e",
          language: "zh-CN",
          source_hash: "s",
          plan_version: 1,
          target: "content",
          batch_id: "content:1",
          config_hash: "c",
          values: ["old"],
          updated_at: "2020-01-01T00:00:00.000Z",
        },
      },
    ])
    expect(query.mock.calls.at(-1)?.[0]).toContain(
      'WHERE EXCLUDED."updated_at" >= "translation_batches"."updated_at"',
    )
    await transaction.rollback()
  })

  it("clears vocab_contexts before vocab_items during replace restore", async () => {
    const transaction = await new PostgresBackupStorage().beginRestore("replace")

    await transaction.clear()

    const sqlCalls = query.mock.calls.map(([statement]) => String(statement))
    const deleteContextsIdx = sqlCalls.indexOf('DELETE FROM "vocab_contexts"')
    const deleteItemsIdx = sqlCalls.indexOf('DELETE FROM "vocab_items"')
    expect(deleteContextsIdx).toBeGreaterThan(-1)
    expect(deleteItemsIdx).toBeGreaterThan(deleteContextsIdx)
    await transaction.rollback()
  })

  it("guards vocab_items and vocab_contexts LWW timestamps, soft deletes, and (lang, lemma) remapping during merge", async () => {
    const transaction = await new PostgresBackupStorage().beginRestore("merge")
    query.mockResolvedValueOnce({
      rows: [{ id: "vocab-local", lang: "en", lemma: "run" }],
    })

    await transaction.upsert([
      {
        type: "record",
        entity: "vocab_items",
        key: '["vocab-backup"]',
        value: {
          id: "vocab-backup",
          lang: "en",
          term: "running",
          lemma: "run",
          updated_at: 200,
          deleted_at: null,
        },
      },
    ])

    const vocabInsertCall = query.mock.calls.at(-1)
    expect(vocabInsertCall?.[0]).toContain('INSERT INTO "vocab_items"')
    expect(vocabInsertCall?.[0]).toContain('"vocab_items"."deleted_at" IS NULL')
    expect(vocabInsertCall?.[0]).toContain(
      'WHERE EXCLUDED."updated_at" >= "vocab_items"."updated_at"',
    )
    expect(JSON.parse(vocabInsertCall?.[1]?.[0] as string)).toMatchObject([
      { id: "vocab-local", lang: "en", lemma: "run", term: "running" },
    ])

    await transaction.upsert([
      {
        type: "record",
        entity: "vocab_contexts",
        key: '["ctx-1"]',
        value: {
          id: "ctx-1",
          vocab_id: "vocab-backup",
          entry_id: "entry-1",
          source: "rss",
          sentence: "She kept running.",
          quote: "running",
          prefix: "She kept ",
          suffix: ".",
          created_at: 200,
          updated_at: 200,
          deleted_at: null,
        },
      },
    ])

    const contextInsertCall = query.mock.calls.at(-1)
    expect(contextInsertCall?.[0]).toContain('INSERT INTO "vocab_contexts"')
    expect(contextInsertCall?.[0]).toContain('"vocab_contexts"."deleted_at" IS NULL')
    expect(contextInsertCall?.[0]).toContain(
      'WHERE EXCLUDED."updated_at" >= "vocab_contexts"."updated_at"',
    )
    expect(JSON.parse(contextInsertCall?.[1]?.[0] as string)).toMatchObject([
      { id: "ctx-1", vocab_id: "vocab-local" },
    ])
    await transaction.rollback()
  })
})
