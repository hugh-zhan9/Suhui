import { DatabaseSync } from "node:sqlite"

import { drizzle } from "drizzle-orm/sqlite-proxy"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { sqliteMigrations } from "../drizzle/sqlite-baseline"
import { resetRuntimeDbType, setRuntimeDbType } from "../schemas/runtime"
import * as schema from "../schemas/sqlite"

/**
 * 真实 SQLite 引擎 + 真实 service 代码的回归测试。
 *
 * 转换到 SQLite 之后标记已读全线报
 * "SQLite3 can only bind numbers, strings, bigints, buffers, and null"：
 * 主进程虽然连的是 sqlite，用的却还是 Postgres 的表对象，`read: true` 被原样绑进去。
 * 这里跑通的是 EntryService → drizzle → sqlite 的完整链路。
 */
const raw = new DatabaseSync(":memory:")

const proxyDb = drizzle(
  async (sql, params, method) => {
    const stmt = raw.prepare(sql)
    if (method === "run") {
      stmt.run(...(params as never[]))
      return { rows: [] }
    }
    const rows = stmt.all(...(params as never[])) as Record<string, unknown>[]
    const values = rows.map((row) => Object.values(row))
    return { rows: method === "get" ? values[0]! : values }
  },
  { schema },
)

vi.mock("../db", () => ({ db: proxyDb }))

const { EntryService } = await import("./entry")
const { CollectionService } = await import("./collection")
const { SubscriptionService } = await import("./subscription")
const { ListService } = await import("./list")
const { ReadingQueueService } = await import("./reading-queue")
const { ContentClusterService } = await import("./content-cluster")
const { EntryRuleService } = await import("./entry-rule")

const seed = () => {
  raw.exec("delete from entries; delete from subscriptions; delete from feeds;")
  raw.exec(`INSERT INTO feeds (id, url) VALUES ('f1', 'https://example.com/feed');
    INSERT INTO subscriptions (id, feed_id, type, user_id, view, is_private, hide_from_timeline, created_at) VALUES ('feed/f1', 'f1', 'feed', 'local', 0, 0, 0, '2026-09-15');`)
  raw
    .prepare(
      `insert into entries (id, feed_id, title, url, guid, read, inserted_at, published_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run("e1", "f1", "文章一", "https://example.com/1", "g1", null, 1, 1)
}

beforeEach(() => {
  setRuntimeDbType("sqlite")
  seed()
})

afterEach(() => {
  vi.restoreAllMocks()
  resetRuntimeDbType()
})

describe("EntryService 在真实 SQLite 上", () => {
  it("timestamps only read changes and preserves the clocks on refresh", async () => {
    const row = raw.prepare(
      "SELECT read, read_updated_at, local_synced_at FROM entries WHERE id='e1'",
    )
    await EntryService.patch({ id: "e1", read: true, readUpdatedAt: 10, localSyncedAt: 15 })
    await EntryService.patchMany({ entryIds: ["e1"], entry: { title: "Updated" } })
    expect(row.get()).toMatchObject({ read: 1, read_updated_at: 10 })
    vi.spyOn(Date, "now").mockReturnValue(20)
    await EntryService.patchMany({ feedIds: ["f1"], entry: { read: false } })
    await EntryService.upsertMany(
      [{ id: "e1", guid: "g1", feedId: "f1", publishedAt: 1, insertedAt: 1, read: true }],
      { preserveRead: true },
    )
    expect(row.get()).toMatchObject({ read: 0, read_updated_at: 20, local_synced_at: 15 })
  })

  it("preserves read on conflict only when requested", async () => {
    const updated = {
      id: "e1",
      feedId: "f1",
      guid: "g1",
      insertedAt: 1,
      publishedAt: 1,
      read: true,
      title: "New title",
    }
    const select = raw.prepare("SELECT title, read FROM entries WHERE id = ?")
    await EntryService.upsertMany([updated, { ...updated, id: "e2" }], { preserveRead: true })
    expect(select.get("e1")).toMatchObject({ title: "New title", read: null })
    expect(select.get("e2")).toMatchObject({ read: 1 })

    await EntryService.upsertMany([updated])
    expect(select.get("e1")).toMatchObject({ read: 1 })
  })

  it("pages search documents without detail payloads or deleted rows", async () => {
    const insert = raw.prepare(
      "insert into entries (id, guid, feed_id, title, content, source_content, inserted_at, published_at) values (?, 'guid', 'f1', 'Search title', 'Search body', 'Large cached detail', 1, 1)",
    )
    for (let i = 0; i < 205; i++) insert.run(`search-${String(i).padStart(3, "0")}`)
    raw.exec("update entries set deleted_at = 1 where id = 'e1'")
    expect(await EntryService.getSearchCount()).toBe(205)
    const first = await EntryService.getSearchPage()
    expect(first).toHaveLength(200)
    expect(first[0]).toEqual({
      id: "search-000",
      feedId: "f1",
      title: "Search title",
      content: "Search body",
      description: null,
    })
    const second = await EntryService.getSearchPage(first.at(-1)!.id)
    expect(second).toHaveLength(5)
    expect(second[0]!.id).toBe("search-200")
    expect(await EntryService.getSearchPage(second.at(-1)!.id)).toEqual([])
  })

  it("excludes retained articles immediately after unsubscribing and restores them on resubscribe", async () => {
    expect(await EntryService.getSearchCount()).toBe(1)
    raw.exec("UPDATE subscriptions SET deleted_at = 1")
    expect(await EntryService.getSearchCount()).toBe(0)
    expect(await EntryService.getSearchPage()).toEqual([])
    expect(raw.prepare("SELECT count(*) AS count FROM entries").get()).toMatchObject({ count: 1 })
    raw.exec("UPDATE subscriptions SET deleted_at = NULL")
    expect(await EntryService.getSearchPage()).toHaveLength(1)
    raw.exec("UPDATE feeds SET deleted_at = 1")
    expect(await EntryService.getSearchCount()).toBe(0)
  })

  it("标记已读写入 1，而不是抛 bind 错误", async () => {
    await EntryService.patchMany({ entry: { read: true }, entryIds: ["e1"] })

    const row = raw.prepare("select read from entries where id = 'e1'").get() as { read: unknown }
    expect(row.read).toBe(1)
  })

  it("标记未读写入 0", async () => {
    await EntryService.patchMany({ entry: { read: true }, entryIds: ["e1"] })
    await EntryService.patchMany({ entry: { read: false }, entryIds: ["e1"] })

    const row = raw.prepare("select read from entries where id = 'e1'").get() as { read: unknown }
    expect(row.read).toBe(0)
  })

  it("JSON 列写入的是文本，能被 json_each 读到", async () => {
    await EntryService.patchMany({ entry: { categories: ["tech", "rss"] }, entryIds: ["e1"] })

    const row = raw.prepare("select categories from entries where id = 'e1'").get() as {
      categories: string
    }
    expect(JSON.parse(row.categories)).toEqual(["tech", "rss"])
  })
})

describe("sync timestamps and tombstones", () => {
  it("hides removed queue items from every read and restores them on upsert", async () => {
    const item = {
      entryId: "e1",
      status: "completed" as const,
      addedAt: 1,
      completedAt: 2,
      updatedAt: 2,
    }
    await ReadingQueueService.upsert(item)
    vi.spyOn(Date, "now").mockReturnValue(10)
    await ReadingQueueService.remove("e1")
    expect(raw.prepare("SELECT * FROM reading_queue").get()).toMatchObject({
      updated_at: 10,
      deleted_at: 10,
    })
    expect(await ReadingQueueService.get("e1")).toBeUndefined()
    expect(await ReadingQueueService.list("completed")).toEqual([])
    expect(await ReadingQueueService.completedSince(1)).toEqual([])
    expect(await ReadingQueueService.countByStatus("completed", 1)).toBe(0)
    await ReadingQueueService.upsert({ ...item, updatedAt: 20 })
    expect(await ReadingQueueService.get("e1")).toMatchObject({ updatedAt: 20, deletedAt: null })
    expect(await ReadingQueueService.countByStatus("completed")).toBe(1)
  })

  it("revives a removed tag and a cluster exclusion without duplicating their keys", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10)
    const tag = { entryId: "e1", tag: "rss", createdAt: 1 }
    await EntryRuleService.addTags([tag])
    await EntryRuleService.removeTags("e1", ["rss"])
    expect(await EntryRuleService.getTags(["e1"])).toEqual([])
    expect(raw.prepare("SELECT * FROM entry_tags").get()).toMatchObject({
      updated_at: 10,
      deleted_at: 10,
    })
    await ContentClusterService.excludeMember("e1", "old", 10)
    raw.exec("UPDATE content_cluster_exclusions SET deleted_at = 11, updated_at = 11")
    expect(await ContentClusterService.getExclusions(["e1"])).toEqual([])
    now.mockReturnValue(20)
    await EntryRuleService.addTags([tag])
    await ContentClusterService.excludeMember("e1", "new", 20)
    expect(await EntryRuleService.getTags(["e1"])).toEqual([
      { ...tag, updatedAt: 20, deletedAt: null },
    ])
    expect(await ContentClusterService.getExclusions(["e1"])).toMatchObject([
      { fingerprint: "new", updatedAt: 20, deletedAt: null },
    ])
  })

  it("maintains collection, subscription and list timestamps through writes and deletes", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10)
    const collection = { entryId: "e1", feedId: "f1", view: 0 as const }
    const list = { id: "l1", title: "List", view: 0 as const }
    await CollectionService.upsertMany([collection])
    await ListService.upsertMany([list])
    await SubscriptionService.patch({ id: "feed/f1", title: "Updated" })
    for (const table of ["collections", "lists", "subscriptions"]) {
      expect(raw.prepare(`SELECT updated_at FROM ${table}`).get()).toMatchObject({ updated_at: 10 })
    }
    now.mockReturnValue(20)
    await CollectionService.deleteMany(["e1"])
    await ListService.deleteList("l1")
    await SubscriptionService.deleteByTargets({ feedIds: ["f1"] })
    for (const table of ["collections", "lists", "subscriptions"]) {
      expect(raw.prepare(`SELECT * FROM ${table}`).get()).toMatchObject({
        updated_at: 20,
        deleted_at: 20,
      })
    }
    now.mockReturnValue(30)
    await CollectionService.upsertMany([{ ...collection, deletedAt: 20 }])
    await ListService.upsertMany([{ ...list, updatedAt: 10 }])
    await SubscriptionService.upsertMany([
      { id: "feed/f1", feedId: "f1", userId: "local", view: 0, type: "feed", isPrivate: false },
    ])
    for (const table of ["collections", "lists", "subscriptions"]) {
      expect(raw.prepare(`SELECT * FROM ${table}`).get()).toMatchObject({
        updated_at: 30,
        deleted_at: null,
      })
    }
  })
})

// 迁移只跑一次，建表后各用例复用
for (const migration of sqliteMigrations) {
  for (const statement of migration.statements) raw.exec(statement)
}
