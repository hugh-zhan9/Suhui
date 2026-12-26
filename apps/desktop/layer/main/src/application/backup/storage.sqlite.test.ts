import { DatabaseSync } from "node:sqlite"

import { activateMainDB } from "@suhui/database/db.main"
import { sqliteMigrations } from "@suhui/database/drizzle/sqlite-baseline"
import { afterEach, describe, expect, it } from "vitest"

import type { BackupRecord } from "./format"
import { normalizeSqliteValue, SqliteBackupStorage } from "./storage.sqlite"

const openDatabase = () => {
  const raw = new DatabaseSync(":memory:")
  for (const migration of sqliteMigrations) {
    for (const statement of migration.statements) raw.exec(statement)
  }

  const sqlite = {
    exec: (sql: string) => raw.exec(sql),
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql)
      return {
        all: (...params: unknown[]) => stmt.all(...(params as never[])),
        run: (...params: unknown[]) => {
          const info = stmt.run(...(params as never[]))
          return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) }
        },
      }
    },
    close: () => raw.close(),
    pragma: () => {},
  }

  activateMainDB({
    type: "sqlite",
    config: { filePath: ":memory:" },
    db: {} as never,
    sqlite,
  })
  return raw
}

const collect = async (storage: SqliteBackupStorage) => {
  const records: BackupRecord[] = []
  for await (const record of storage.streamRecords()) records.push(record)
  return records
}

describe("SqliteBackupStorage", () => {
  let raw: DatabaseSync | null = null

  afterEach(() => {
    raw?.close()
    raw = null
  })

  it("merges nullable legacy clocks and protects newer replies and tombstones", async () => {
    raw = openDatabase()
    raw.exec(`
      INSERT INTO entry_tags (entry_id, tag, created_at) VALUES ('e1', 'tag', 1);
      INSERT INTO x_entry_replies (id, entry_id, author_name, author_handle, content_html, published_at, fetched_at)
        VALUES ('r1', 'e1', 'Name', 'handle', 'new', 1, 30);
    `)
    const storage = new SqliteBackupStorage()
    const records = await collect(storage)
    const tag = records.find((record) => record.entity === "entry_tags")!
    const reply = records.find((record) => record.entity === "x_entry_replies")!
    const tx = await storage.beginRestore("merge")
    await tx.upsert([{ ...tag, value: { ...tag.value, updated_at: 20 } }])
    expect(raw.prepare("SELECT updated_at FROM entry_tags").get()).toMatchObject({ updated_at: 20 })
    raw.exec("UPDATE entry_tags SET deleted_at=30, updated_at=30")
    await tx.upsert([tag])
    await tx.upsert([{ ...tag, value: { entry_id: "e1", tag: "tag", created_at: 10 } }])
    await tx.upsert([{ ...reply, value: { ...reply.value, content_html: "old", fetched_at: 10 } }])
    await tx.commit()
    expect(raw.prepare("SELECT * FROM entry_tags").get()).toMatchObject({
      created_at: 1,
      deleted_at: 30,
      updated_at: 30,
    })
    expect(raw.prepare("SELECT * FROM x_entry_replies").get()).toMatchObject({
      content_html: "new",
      fetched_at: 30,
    })
  })

  it("导出按表遍历并生成主键 key", async () => {
    raw = openDatabase()
    raw.exec(
      `insert into feeds (id, url, title) values ('f1', 'https://a', 'A'), ('f2', 'https://b', 'B')`,
    )

    const records = await collect(new SqliteBackupStorage())
    const feeds = records.filter((r) => r.entity === "feeds")

    expect(feeds.map((r) => r.key)).toEqual(['["f1"]', '["f2"]'])
    expect(feeds[0]!.value).toMatchObject({ id: "f1", url: "https://a" })
  })

  it("复合主键的 key 含全部键列", async () => {
    raw = openDatabase()
    raw.exec(`insert into summaries (entry_id, summary, language) values ('e1', 's', 'zh-CN')`)

    const records = await collect(new SqliteBackupStorage())
    expect(records.find((r) => r.entity === "summaries")?.key).toBe('["e1","zh-CN"]')
  })

  it("merge 不复活墓碑：本地存活的行不被备份里的 deleted_at 覆盖", async () => {
    raw = openDatabase()
    raw.exec(`insert into feeds (id, url, deleted_at) values ('f1', 'https://a', null)`)

    const storage = new SqliteBackupStorage()
    const tx = await storage.beginRestore("merge")
    await tx.upsert([
      {
        type: "record",
        entity: "feeds",
        key: '["f1"]',
        value: { id: "f1", url: "https://a", deleted_at: 123 },
      },
    ])
    await tx.commit()

    expect(raw.prepare("select deleted_at from feeds where id='f1'").get()).toMatchObject({
      deleted_at: null,
    })
  })

  it("merge 下 entries.read 单调：本地已读不会被备份的未读覆盖", async () => {
    raw = openDatabase()
    raw.exec(
      `insert into entries (id, feed_id, title, guid, inserted_at, published_at, read)
       values ('e1', 'f1', 't', 'g', 1, 1, 1)`,
    )

    const storage = new SqliteBackupStorage()
    const tx = await storage.beginRestore("merge")
    await tx.upsert([
      {
        type: "record",
        entity: "entries",
        key: '["e1"]',
        value: {
          id: "e1",
          feed_id: "f1",
          title: "t",
          guid: "g",
          inserted_at: 1,
          published_at: 1,
          read: 0,
        },
      },
    ])
    await tx.commit()

    expect(raw.prepare("select read from entries where id='e1'").get()).toMatchObject({ read: 1 })
  })

  it("replace 模式清空业务表与瞬态表", async () => {
    raw = openDatabase()
    raw.exec(`insert into feeds (id, url) values ('f1', 'https://a')`)
    raw.exec(
      `insert into pending_sync_ops (op_id, op_json, retry_after, created_at) values ('o1', '{}', 0, 1)`,
    )

    const storage = new SqliteBackupStorage()
    const tx = await storage.beginRestore("replace")
    await tx.clear()
    await tx.commit()

    expect(raw.prepare("select count(*) c from feeds").get()).toMatchObject({ c: 0 })
    expect(raw.prepare("select count(*) c from pending_sync_ops").get()).toMatchObject({ c: 0 })
  })

  it("回滚后写入不落库", async () => {
    raw = openDatabase()

    const storage = new SqliteBackupStorage()
    const tx = await storage.beginRestore("merge")
    await tx.upsert([
      { type: "record", entity: "feeds", key: '["f9"]', value: { id: "f9", url: "https://x" } },
    ])
    await tx.rollback()

    expect(raw.prepare("select count(*) c from feeds").get()).toMatchObject({ c: 0 })
  })

  it("设置暂存与已应用标记往返", async () => {
    raw = openDatabase()
    const storage = new SqliteBackupStorage()

    const tx = await storage.beginRestore("merge")
    await tx.stageSettings({ appearance: "dark" })
    await tx.commit()

    expect(await storage.readPendingSettings("main")).toEqual({ appearance: "dark" })
    await storage.markSettingsApplied("main")
    expect(await storage.readPendingSettings("main")).toBeNull()
    // renderer 侧独立
    expect(await storage.readPendingSettings("renderer")).toEqual({ appearance: "dark" })
  })

  it("拒绝混合实体的批次", async () => {
    raw = openDatabase()
    const tx = await new SqliteBackupStorage().beginRestore("merge")

    await expect(
      tx.upsert([
        { type: "record", entity: "feeds", key: '["a"]', value: { id: "a" } },
        { type: "record", entity: "entries", key: '["b"]', value: { id: "b" } },
      ]),
    ).rejects.toThrow("one database entity")
    await tx.rollback()
  })
  it("backs up partial batches and complete translations without letting an old merge undo a retranslation", async () => {
    raw = openDatabase()
    raw.exec(`INSERT INTO entries (id, guid, inserted_at, published_at) VALUES ('entry','entry',0,0);
      INSERT INTO translations (entry_id, language, content, created_at) VALUES ('entry','zh-CN','old complete','2020-01-01T00:00:00.000Z');
      INSERT INTO translation_batches (entry_id, language, source_hash, plan_version, target, batch_id, config_hash, "values", updated_at)
        VALUES ('entry','zh-CN','source',1,'content','content:1','model','["old batch"]','2020-01-01T00:00:00.000Z');`)
    const storage = new SqliteBackupStorage()
    const records = await collect(storage)
    expect(records.find((record) => record.entity === "translation_batches")?.value.values).toEqual(
      ["old batch"],
    )
    raw.exec(`UPDATE translations SET content='new complete', created_at='2026-01-01T00:00:00.000Z';
      UPDATE translation_batches SET "values"='["new batch"]', updated_at='2026-01-01T00:00:00.000Z';`)
    const merge = await storage.beginRestore("merge")
    for (const record of records) await merge.upsert([record])
    await merge.commit()
    expect(raw.prepare("SELECT content FROM translations").get()?.content).toBe("new complete")
    expect(raw.prepare('SELECT "values" FROM translation_batches').get()?.values).toBe(
      '["new batch"]',
    )
    const replace = await storage.beginRestore("replace")
    await replace.clear()
    for (const record of records) await replace.upsert([record])
    await replace.commit()
    expect(raw.prepare("SELECT content FROM translations").get()?.content).toBe("old complete")
    expect(raw.prepare('SELECT "values" FROM translation_batches').get()?.values).toBe(
      '["old batch"]',
    )
  })

  it("exports and round-trips vocab_items (with JSON review_state) and vocab_contexts", async () => {
    raw = openDatabase()
    raw.exec(`
      INSERT INTO vocab_items (
        id, lang, term, lemma, phonetic, dict_summary, ai_note, status,
        review_count, review_state, due_at, last_reviewed_at, created_at, updated_at, deleted_at
      ) VALUES
        (
          'v1', 'en', 'serendipity', 'serendipity', '/ˌser.ənˈdɪp.ə.ti/', 'happy accident',
          'Contextual nuance', 'learning', 2,
          '{"stability":4.2,"difficulty":5.1,"intervalDays":4,"lapses":0,"lastRating":"good"}',
          1760000000000, 1759654400000, 1759000000000, 1759654400000, NULL
        ),
        (
          'v2', 'en', 'ephemeral', 'ephemeral', NULL, 'short-lived', NULL, 'new',
          0, NULL, NULL, NULL, 1759000001000, 1759000002000, 1759000002000
        );
      INSERT INTO vocab_contexts (
        id, vocab_id, entry_id, source, sentence, translation, quote,
        prefix, suffix, start_offset, end_offset, created_at, updated_at, deleted_at
      ) VALUES (
        'c1', 'v1', 'entry-1', 'readability', 'Finding it was pure serendipity.',
        '发现它纯属机缘巧合。', 'serendipity', 'Finding it was pure ', '.', 20, 31,
        1759000000000, 1759000005000, NULL
      );
    `)

    const storage = new SqliteBackupStorage()
    const records = await collect(storage)
    const vocabItems = records.filter((record) => record.entity === "vocab_items")
    const vocabContexts = records.filter((record) => record.entity === "vocab_contexts")

    expect(vocabItems.map((record) => record.key)).toEqual(['["v1"]', '["v2"]'])
    expect(vocabItems[0]!.value.review_state).toEqual({
      stability: 4.2,
      difficulty: 5.1,
      intervalDays: 4,
      lapses: 0,
      lastRating: "good",
    })
    expect(vocabItems[1]!.value.review_state).toBeNull()
    expect(vocabItems[1]!.value.deleted_at).toBe(1759000002000)
    expect(vocabContexts.map((record) => record.key)).toEqual(['["c1"]'])
    expect(vocabContexts[0]!.value).toMatchObject({
      id: "c1",
      vocab_id: "v1",
      entry_id: "entry-1",
      source: "readability",
      start_offset: 20,
      end_offset: 31,
    })

    // Replace clears existing rows and restores verbatim
    raw.exec(`UPDATE vocab_items SET ai_note = 'mutated' WHERE id = 'v1'`)
    const replaceTx = await storage.beginRestore("replace")
    await replaceTx.clear()
    expect(raw.prepare("SELECT count(*) AS c FROM vocab_items").get()).toMatchObject({ c: 0 })
    expect(raw.prepare("SELECT count(*) AS c FROM vocab_contexts").get()).toMatchObject({ c: 0 })
    await replaceTx.upsert(vocabItems)
    await replaceTx.upsert(vocabContexts)
    await replaceTx.commit()

    const restoredItem = raw.prepare("SELECT * FROM vocab_items WHERE id = 'v1'").get() as Record<
      string,
      unknown
    >
    expect(restoredItem.ai_note).toBe("Contextual nuance")
    expect(JSON.parse(restoredItem.review_state as string)).toEqual({
      stability: 4.2,
      difficulty: 5.1,
      intervalDays: 4,
      lapses: 0,
      lastRating: "good",
    })
    expect(raw.prepare("SELECT deleted_at FROM vocab_items WHERE id = 'v2'").get()).toMatchObject({
      deleted_at: 1759000002000,
    })
    expect(raw.prepare("SELECT * FROM vocab_contexts WHERE id = 'c1'").get()).toMatchObject({
      vocab_id: "v1",
      sentence: "Finding it was pure serendipity.",
      start_offset: 20,
      end_offset: 31,
    })
  })

  it("merges vocab_items and vocab_contexts with LWW updated_at and soft-delete semantics", async () => {
    raw = openDatabase()
    raw.exec(`
      INSERT INTO vocab_items (
        id, lang, term, lemma, ai_note, status, review_count, created_at, updated_at, deleted_at
      ) VALUES
        ('v-newer-local', 'en', 'resilient', 'resilient', 'local newer', 'mastered', 5, 10, 200, NULL),
        ('v-older-local', 'en', 'lucid', 'lucid', 'local older', 'new', 0, 10, 100, NULL),
        ('v-live-local', 'en', 'candid', 'candid', 'keep alive', 'learning', 1, 10, 100, NULL),
        ('v-deleted-newer', 'en', 'stale', 'stale', 'deleted newer', 'new', 0, 10, 200, 200),
        ('v-deleted-older', 'en', 'revive', 'revive', 'deleted older', 'new', 0, 10, 100, 100);
      INSERT INTO vocab_contexts (
        id, vocab_id, entry_id, source, sentence, translation, quote,
        prefix, suffix, start_offset, end_offset, created_at, updated_at, deleted_at
      ) VALUES
        ('c-newer-local', 'v-newer-local', 'e1', 'rss', 'Local newer sentence', NULL, 'resilient', '', '', NULL, NULL, 10, 200, NULL),
        ('c-older-local', 'v-older-local', 'e1', 'rss', 'Local older sentence', NULL, 'lucid', '', '', NULL, NULL, 10, 100, NULL),
        ('c-live-local', 'v-live-local', 'e1', 'rss', 'Live context', NULL, 'candid', '', '', NULL, NULL, 10, 100, NULL),
        ('c-deleted-newer', 'v-deleted-newer', 'e1', 'rss', 'Deleted context', NULL, 'stale', '', '', NULL, NULL, 10, 200, 200);
    `)

    const storage = new SqliteBackupStorage()
    const mergeTx = await storage.beginRestore("merge")
    await mergeTx.upsert([
      {
        type: "record",
        entity: "vocab_items",
        key: '["v-newer-local"]',
        value: {
          id: "v-newer-local",
          lang: "en",
          term: "resilient",
          lemma: "resilient",
          ai_note: "backup older",
          status: "new",
          review_count: 1,
          created_at: 10,
          updated_at: 150,
          deleted_at: null,
        },
      },
      {
        type: "record",
        entity: "vocab_items",
        key: '["v-older-local"]',
        value: {
          id: "v-older-local",
          lang: "en",
          term: "lucid",
          lemma: "lucid",
          ai_note: "backup newer",
          status: "learning",
          review_count: 3,
          created_at: 10,
          updated_at: 250,
          deleted_at: null,
        },
      },
      {
        type: "record",
        entity: "vocab_items",
        key: '["v-live-local"]',
        value: {
          id: "v-live-local",
          lang: "en",
          term: "candid",
          lemma: "candid",
          ai_note: "backup tombstoned",
          status: "learning",
          review_count: 1,
          created_at: 10,
          updated_at: 250,
          deleted_at: 250,
        },
      },
      {
        type: "record",
        entity: "vocab_items",
        key: '["v-deleted-newer"]',
        value: {
          id: "v-deleted-newer",
          lang: "en",
          term: "stale",
          lemma: "stale",
          ai_note: "older active backup",
          status: "new",
          review_count: 0,
          created_at: 10,
          updated_at: 150,
          deleted_at: null,
        },
      },
      {
        type: "record",
        entity: "vocab_items",
        key: '["v-deleted-older"]',
        value: {
          id: "v-deleted-older",
          lang: "en",
          term: "revive",
          lemma: "revive",
          ai_note: "revived from backup",
          status: "learning",
          review_count: 2,
          created_at: 10,
          updated_at: 250,
          deleted_at: null,
        },
      },
      {
        type: "record",
        entity: "vocab_items",
        key: '["v-new-tombstone"]',
        value: {
          id: "v-new-tombstone",
          lang: "en",
          term: "gone",
          lemma: "gone",
          ai_note: null,
          status: "new",
          review_count: 0,
          created_at: 10,
          updated_at: 180,
          deleted_at: 180,
        },
      },
    ])
    await mergeTx.upsert([
      {
        type: "record",
        entity: "vocab_contexts",
        key: '["c-newer-local"]',
        value: {
          id: "c-newer-local",
          vocab_id: "v-newer-local",
          entry_id: "e1",
          source: "rss",
          sentence: "Backup older sentence",
          translation: "旧译文",
          quote: "resilient",
          prefix: "",
          suffix: "",
          start_offset: null,
          end_offset: null,
          created_at: 10,
          updated_at: 150,
          deleted_at: null,
        },
      },
      {
        type: "record",
        entity: "vocab_contexts",
        key: '["c-older-local"]',
        value: {
          id: "c-older-local",
          vocab_id: "v-older-local",
          entry_id: "e1",
          source: "rss",
          sentence: "Backup newer sentence",
          translation: "新译文",
          quote: "lucid",
          prefix: "",
          suffix: "",
          start_offset: 0,
          end_offset: 5,
          created_at: 10,
          updated_at: 250,
          deleted_at: null,
        },
      },
      {
        type: "record",
        entity: "vocab_contexts",
        key: '["c-live-local"]',
        value: {
          id: "c-live-local",
          vocab_id: "v-live-local",
          entry_id: "e1",
          source: "rss",
          sentence: "Live context",
          translation: null,
          quote: "candid",
          prefix: "",
          suffix: "",
          start_offset: null,
          end_offset: null,
          created_at: 10,
          updated_at: 250,
          deleted_at: 250,
        },
      },
      {
        type: "record",
        entity: "vocab_contexts",
        key: '["c-deleted-newer"]',
        value: {
          id: "c-deleted-newer",
          vocab_id: "v-deleted-newer",
          entry_id: "e1",
          source: "rss",
          sentence: "Older active backup context",
          translation: null,
          quote: "stale",
          prefix: "",
          suffix: "",
          start_offset: null,
          end_offset: null,
          created_at: 10,
          updated_at: 150,
          deleted_at: null,
        },
      },
    ])
    await mergeTx.commit()

    expect(
      raw
        .prepare(
          "SELECT ai_note, status, updated_at, deleted_at FROM vocab_items WHERE id = 'v-newer-local'",
        )
        .get(),
    ).toMatchObject({
      ai_note: "local newer",
      status: "mastered",
      updated_at: 200,
      deleted_at: null,
    })
    expect(
      raw
        .prepare(
          "SELECT ai_note, status, review_count, updated_at FROM vocab_items WHERE id = 'v-older-local'",
        )
        .get(),
    ).toMatchObject({
      ai_note: "backup newer",
      status: "learning",
      review_count: 3,
      updated_at: 250,
    })
    expect(
      raw.prepare("SELECT deleted_at FROM vocab_items WHERE id = 'v-live-local'").get(),
    ).toMatchObject({ deleted_at: null })
    expect(
      raw
        .prepare(
          "SELECT ai_note, updated_at, deleted_at FROM vocab_items WHERE id = 'v-deleted-newer'",
        )
        .get(),
    ).toMatchObject({ ai_note: "deleted newer", updated_at: 200, deleted_at: 200 })
    expect(
      raw
        .prepare(
          "SELECT ai_note, status, updated_at, deleted_at FROM vocab_items WHERE id = 'v-deleted-older'",
        )
        .get(),
    ).toMatchObject({
      ai_note: "revived from backup",
      status: "learning",
      updated_at: 250,
      deleted_at: null,
    })
    expect(
      raw.prepare("SELECT deleted_at FROM vocab_items WHERE id = 'v-new-tombstone'").get(),
    ).toMatchObject({ deleted_at: 180 })

    expect(
      raw
        .prepare(
          "SELECT sentence, translation, updated_at FROM vocab_contexts WHERE id = 'c-newer-local'",
        )
        .get(),
    ).toMatchObject({ sentence: "Local newer sentence", translation: null, updated_at: 200 })
    expect(
      raw
        .prepare(
          "SELECT sentence, translation, updated_at FROM vocab_contexts WHERE id = 'c-older-local'",
        )
        .get(),
    ).toMatchObject({ sentence: "Backup newer sentence", translation: "新译文", updated_at: 250 })
    expect(
      raw.prepare("SELECT deleted_at FROM vocab_contexts WHERE id = 'c-live-local'").get(),
    ).toMatchObject({ deleted_at: null })
    expect(
      raw
        .prepare("SELECT sentence, deleted_at FROM vocab_contexts WHERE id = 'c-deleted-newer'")
        .get(),
    ).toMatchObject({ sentence: "Deleted context", deleted_at: 200 })
  })

  it("resolves (lang, lemma) collisions on vocab_items merge without unique constraint errors and remaps vocab_contexts", async () => {
    raw = openDatabase()
    raw.exec(`
      INSERT INTO vocab_items (
        id, lang, term, lemma, ai_note, status, review_count, created_at, updated_at, deleted_at
      ) VALUES
        ('v-local-newer', 'en', 'run', 'run', 'keep local', 'mastered', 4, 10, 300, NULL),
        ('v-local-older', 'en', 'walk', 'walk', 'old local', 'new', 0, 10, 100, NULL);
    `)

    const storage = new SqliteBackupStorage()
    const mergeTx = await storage.beginRestore("merge")
    await mergeTx.upsert([
      {
        type: "record",
        entity: "vocab_items",
        key: '["v-backup-older"]',
        value: {
          id: "v-backup-older",
          lang: "en",
          term: "running",
          lemma: "run",
          ai_note: "stale backup",
          status: "new",
          review_count: 1,
          created_at: 10,
          updated_at: 150,
          deleted_at: null,
        },
      },
      {
        type: "record",
        entity: "vocab_items",
        key: '["v-backup-newer"]',
        value: {
          id: "v-backup-newer",
          lang: "en",
          term: "walking",
          lemma: "walk",
          ai_note: "fresh backup",
          status: "learning",
          review_count: 2,
          created_at: 10,
          updated_at: 250,
          deleted_at: null,
        },
      },
    ])
    await mergeTx.upsert([
      {
        type: "record",
        entity: "vocab_contexts",
        key: '["c-from-older"]',
        value: {
          id: "c-from-older",
          vocab_id: "v-backup-older",
          entry_id: "e1",
          source: "rss",
          sentence: "Keep running every morning.",
          translation: null,
          quote: "running",
          prefix: "Keep ",
          suffix: " every morning.",
          start_offset: 5,
          end_offset: 12,
          created_at: 150,
          updated_at: 150,
          deleted_at: null,
        },
      },
      {
        type: "record",
        entity: "vocab_contexts",
        key: '["c-from-newer"]',
        value: {
          id: "c-from-newer",
          vocab_id: "v-backup-newer",
          entry_id: "e2",
          source: "x_reply",
          sentence: "Walking clears the mind.",
          translation: null,
          quote: "Walking",
          prefix: "",
          suffix: " clears the mind.",
          start_offset: 0,
          end_offset: 7,
          created_at: 250,
          updated_at: 250,
          deleted_at: null,
        },
      },
    ])
    await mergeTx.commit()

    expect(raw.prepare("SELECT count(*) AS c FROM vocab_items").get()).toMatchObject({ c: 2 })
    expect(
      raw
        .prepare(
          "SELECT id, term, ai_note, status, updated_at FROM vocab_items WHERE lemma = 'run'",
        )
        .get(),
    ).toMatchObject({
      id: "v-local-newer",
      term: "run",
      ai_note: "keep local",
      status: "mastered",
      updated_at: 300,
    })
    expect(
      raw
        .prepare(
          "SELECT id, term, ai_note, status, updated_at FROM vocab_items WHERE lemma = 'walk'",
        )
        .get(),
    ).toMatchObject({
      id: "v-local-older",
      term: "walking",
      ai_note: "fresh backup",
      status: "learning",
      updated_at: 250,
    })
    expect(raw.prepare("SELECT id, vocab_id FROM vocab_contexts ORDER BY id").all()).toEqual([
      { id: "c-from-newer", vocab_id: "v-local-older" },
      { id: "c-from-older", vocab_id: "v-local-newer" },
    ])
  })
})

describe("normalizeSqliteValue", () => {
  it("布尔转 0/1（SQLite 不接受 JS 布尔）", () => {
    expect(normalizeSqliteValue(true)).toBe(1)
    expect(normalizeSqliteValue(false)).toBe(0)
  })

  it("对象与数组序列化为 JSON 文本", () => {
    expect(normalizeSqliteValue({ a: 1 })).toBe('{"a":1}')
    expect(normalizeSqliteValue(["x"])).toBe('["x"]')
  })

  it("null 与 undefined 归一为 null", () => {
    expect(normalizeSqliteValue(null)).toBeNull()
    expect(normalizeSqliteValue(undefined)).toBeNull()
  })

  it("数字与字符串原样透传", () => {
    expect(normalizeSqliteValue(42)).toBe(42)
    expect(normalizeSqliteValue("s")).toBe("s")
  })
})
