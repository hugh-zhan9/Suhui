import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"

import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import path from "pathe"
import { describe, expect, it } from "vitest"

import * as sqliteSchema from "../schemas/sqlite"

/**
 * 把 drizzle-kit 生成的 sqlite 迁移链完整应用到内存库，验证：
 * 1. 全部语句在真实 SQLite 引擎上可执行
 * 2. 34 张表齐全，且与 schemas/sqlite.ts 的定义一致
 * 3. 经 drizzle 的 sqlite 方言能真实读写
 *
 * 这里用 Node 内置的 node:sqlite 而不是 better-sqlite3：后者的二进制按 Electron
 * ABI 编译（app 需要），在 vitest 的 Node 运行时里加载不了。两者共用同一套
 * drizzle sqlite 方言，生成的 SQL 完全一致。
 */
const drizzleDir = path.dirname(fileURLToPath(import.meta.url))

const readJournal = () =>
  JSON.parse(readFileSync(path.join(drizzleDir, "meta/_journal.json"), "utf8")) as {
    dialect: string
    entries: Array<{ idx: number; tag: string }>
  }

const applyMigrations = (db: DatabaseSync) => {
  const journal = readJournal()
  const ordered = [...journal.entries].sort((a, b) => a.idx - b.idx)

  for (const entry of ordered) {
    const sql = readFileSync(path.join(drizzleDir, `${entry.tag}.sql`), "utf8")
    for (const statement of sql.split("--> statement-breakpoint")) {
      const trimmed = statement.trim()
      if (trimmed) db.exec(trimmed)
    }
  }
  return ordered.length
}

const listTables = (db: DatabaseSync) =>
  (
    db
      .prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%'")
      .all() as Array<{ name: string }>
  )
    .map((row) => row.name)
    .sort()

const schemaTableNames = () => {
  const source = readFileSync(path.join(drizzleDir, "../schemas/sqlite.ts"), "utf8")
  return [...source.matchAll(/sqliteTable\(\s*"([a-z_]+)"/g)].map((m) => m[1]!).sort()
}

describe("sqlite 迁移链", () => {
  it("全部迁移可在真实 SQLite 引擎上依序执行", () => {
    const db = new DatabaseSync(":memory:")
    const applied = applyMigrations(db)

    expect(applied).toBeGreaterThanOrEqual(1)
    // 断言基线确实建出了库，而不是空跑
    expect(listTables(db).length).toBeGreaterThanOrEqual(34)
    db.close()
  })

  it("journal 与磁盘上的 SQL 文件一一对应", () => {
    const journal = readJournal()

    expect(journal.dialect).toBe("sqlite")
    for (const entry of journal.entries) {
      expect(() => readFileSync(path.join(drizzleDir, `${entry.tag}.sql`), "utf8")).not.toThrow()
    }
  })

  it("迁移后的表集合覆盖 schema 定义的全部 34 张表", () => {
    const db = new DatabaseSync(":memory:")
    applyMigrations(db)

    const actual = listTables(db)
    const expected = schemaTableNames()

    expect(expected.length).toBeGreaterThanOrEqual(34)
    expect(actual).toEqual(expect.arrayContaining(expected))
    db.close()
  })

  it("creates the sync indexes and defaults without dropping pending operations", () => {
    const raw = new DatabaseSync(":memory:")
    applyMigrations(raw)
    raw.exec(`
      INSERT INTO sync_peer_state (key, updated_at) VALUES ('hub', 1755648000000);
      INSERT INTO replica_outbox (op_id, op_type, entity_key, payload_json, hlc, created_at, updated_at)
        VALUES ('op1', 'read', 'e1', '{}', '1755648000000:0:node', 1755648000000, 1755648000000);
      INSERT INTO sync_change_log (seq, entity, entity_key, action, hlc, origin_node_id, created_at)
        VALUES (4294967297, 'entry', 'e1', 'upsert', '1755648000000:0:node', 'node', 1755648000000);
    `)
    expect(listTables(raw)).toContain("pending_sync_ops")
    expect(raw.prepare("SELECT * FROM sync_peer_state").get()).toMatchObject({
      hub_epoch: 1,
      current_seq: 0,
      last_applied_seq: 0,
    })
    expect(raw.prepare("SELECT * FROM replica_outbox").get()).toMatchObject({
      status: "pending",
      retry_count: 0,
      next_retry_at: 0,
    })
    expect(raw.prepare("SELECT seq FROM sync_change_log").get()).toMatchObject({ seq: 4294967297 })
    expect(
      raw
        .prepare("PRAGMA index_info(idx_sync_change_log_entity_key)")
        .all()
        .map((row) => row.name),
    ).toEqual(["entity", "entity_key"])
    expect(
      raw
        .prepare("PRAGMA index_info(idx_replica_outbox_status_retry)")
        .all()
        .map((row) => row.name),
    ).toEqual(["status", "next_retry_at"])
    raw.close()
  })

  it("经 drizzle sqlite 方言可读写，且时间戳是 number", async () => {
    const raw = new DatabaseSync(":memory:")
    applyMigrations(raw)

    const db = drizzle(async (sql, params, method) => {
      const stmt = raw.prepare(sql)
      if (method === "run") {
        stmt.run(...(params as never[]))
        return { rows: [] }
      }
      const rows = (stmt.all(...(params as never[])) as Record<string, unknown>[]).map((r) =>
        Object.values(r),
      )
      return { rows: method === "get" ? (rows[0] ?? []) : rows }
    })

    await db.insert(sqliteSchema.feedsTable).values({
      id: "feed-1",
      url: "https://example.com/atom.xml",
      title: "鸟窝",
      updatedAt: 1787000000000,
    })

    const rows = await db
      .select()
      .from(sqliteSchema.feedsTable)
      .where(eq(sqliteSchema.feedsTable.id, "feed-1"))

    expect(rows).toHaveLength(1)
    expect(rows[0]!.title).toBe("鸟窝")
    expect(typeof rows[0]!.updatedAt).toBe("number")
    raw.close()
  })

  it("jsonb 对应列在 sqlite 侧按 JSON 文本往返", async () => {
    const raw = new DatabaseSync(":memory:")
    applyMigrations(raw)

    const db = drizzle(async (sql, params, method) => {
      const stmt = raw.prepare(sql)
      if (method === "run") {
        stmt.run(...(params as never[]))
        return { rows: [] }
      }
      const rows = (stmt.all(...(params as never[])) as Record<string, unknown>[]).map((r) =>
        Object.values(r),
      )
      return { rows: method === "get" ? (rows[0] ?? []) : rows }
    })

    await db.insert(sqliteSchema.entriesTable).values({
      id: "entry-1",
      feedId: "feed-1",
      title: "标题",
      guid: "g1",
      insertedAt: 1787000000000,
      publishedAt: 1787000000000,
      categories: ["AI", "Coding"],
    })

    const rows = await db.select().from(sqliteSchema.entriesTable)

    expect(rows[0]!.categories).toEqual(["AI", "Coding"])
    raw.close()
  })
})

describe("sqlite 迁移账本", () => {
  const ledger = "__suhui_migrations"

  /** 复刻 db.main.ts 的 migrateMainSqliteDB 逻辑，验证幂等语义 */
  const migrate = (
    db: DatabaseSync,
    beforeStatement?: (migrationTag: string, statementIndex: number) => void,
  ) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${ledger} (tag text primary key, applied_at integer not null)`,
    )
    const applied = new Set(
      (db.prepare(`select tag from ${ledger}`).all() as { tag: string }[]).map((r) => r.tag),
    )
    let count = 0
    for (const migration of readJournal().entries.sort((a, b) => a.idx - b.idx)) {
      if (applied.has(migration.tag)) continue
      const sql = readFileSync(path.join(drizzleDir, `${migration.tag}.sql`), "utf8")
      db.exec("BEGIN IMMEDIATE")
      try {
        let statementIndex = 0
        for (const chunk of sql.split("--> statement-breakpoint")) {
          const trimmed = chunk.trim()
          if (!trimmed) continue
          beforeStatement?.(migration.tag, statementIndex++)
          db.exec(trimmed)
        }
        db.prepare(`insert into ${ledger} (tag, applied_at) values (?, ?)`).run(
          migration.tag,
          Date.now(),
        )
        db.exec("COMMIT")
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
      count += 1
    }
    return count
  }

  it("第二次运行不再重复应用（drizzle-kit 生成的是裸 CREATE TABLE，必须靠账本幂等）", () => {
    const db = new DatabaseSync(":memory:")

    expect(migrate(db)).toBeGreaterThanOrEqual(1)
    expect(migrate(db)).toBe(0)
    db.close()
  })

  it("账本表与业务表共存", () => {
    const db = new DatabaseSync(":memory:")
    migrate(db)

    const tables = listTables(db)
    expect(tables).toContain(ledger)
    expect(tables.filter((t) => t !== ledger).length).toBeGreaterThanOrEqual(34)
    db.close()
  })

  it("单个迁移中途失败会整体回滚，随后可以安全重跑", () => {
    const db = new DatabaseSync(":memory:")
    const secondMigration = readJournal().entries.sort((a, b) => a.idx - b.idx)[1]
    expect(secondMigration).toBeDefined()

    expect(() =>
      migrate(db, (tag, statementIndex) => {
        if (tag === secondMigration!.tag && statementIndex === 1) {
          throw new Error("simulated interruption")
        }
      }),
    ).toThrow("simulated interruption")

    const columnsAfterFailure = db.prepare("pragma table_info(translations)").all() as Array<{
      name: string
    }>
    expect(columnsAfterFailure.map((column) => column.name)).not.toContain("source_hash")
    expect(db.prepare(`select tag from ${ledger} where tag = ?`).all(secondMigration!.tag)).toEqual(
      [],
    )

    expect(migrate(db)).toBe(readJournal().entries.length - 1)
    const columnsAfterRetry = db.prepare("pragma table_info(translations)").all() as Array<{
      name: string
    }>
    expect(columnsAfterRetry.map((column) => column.name)).toEqual(
      expect.arrayContaining(["source_hash", "config_hash"]),
    )
    db.close()
  })
})
