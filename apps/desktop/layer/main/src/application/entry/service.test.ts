import { DatabaseSync } from "node:sqlite"

import { sqliteMigrations } from "@suhui/database/drizzle/sqlite-baseline"
import { resetRuntimeDbType, setRuntimeDbType } from "@suhui/database/schemas/runtime"
import * as schema from "@suhui/database/schemas/sqlite"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DbService } from "~/ipc/services/db"
import { RemoteServerManager } from "~/remote/manager"

import { entryApplicationService } from "./service"

const { database, syncLoggerRecord } = vi.hoisted(() => ({
  database: { db: undefined as any },
  syncLoggerRecord: vi.fn(),
}))

vi.mock("@suhui/database/db", () => ({
  get db() {
    return database.db
  },
}))

vi.mock("~/manager/db", () => ({
  DBManager: {
    getDB: () => database.db,
    waitUntilUsable: async () => {},
    runTrackedOperation: <T>(operation: () => Promise<T>) => operation(),
  },
}))

vi.mock("~/manager/sync-logger", () => ({
  syncLogger: { record: syncLoggerRecord },
}))

vi.mock("~/manager/sync-applier", () => ({
  drainPendingOps: vi.fn(async () => {}),
}))

vi.mock("~/manager/refresh-audit-log", () => ({
  appendRefreshAuditTrace: vi.fn(),
}))

vi.mock("~/manager/local-feed-refresh-events", () => ({
  LOCAL_FEED_REFRESH_COMPLETED_CHANNEL: "local-feed-refresh-completed",
  broadcastLocalFeedRefreshCompleted: vi.fn(),
}))

vi.mock("~/lib/store", () => ({
  store: {
    get: vi.fn(() => ""),
    set: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock("~/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    log: vi.fn(),
  },
}))

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  session: { defaultSession: { resolveProxy: vi.fn(async () => "DIRECT") } },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
}))

vi.mock("electron-ipc-decorator", () => ({
  IpcMethod: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
  IpcService: class {},
}))

const raw = new DatabaseSync(":memory:")
database.db = drizzle(
  async (sql, params, method) => {
    const statement = raw.prepare(sql)
    statement.setReturnArrays(true)
    if (method === "run") {
      statement.run(...(params as never[]))
      return { rows: [] }
    }
    const rows = statement.all(...(params as never[])) as unknown as unknown[][]
    return { rows: method === "get" ? (rows[0] ?? []) : rows }
  },
  { schema },
)
for (const migration of sqliteMigrations) {
  for (const statement of migration.statements) raw.exec(statement)
}

function insertFeed(id: string, url: string) {
  raw.prepare("INSERT INTO feeds (id, url, title) VALUES (?, ?, ?)").run(id, url, id)
}

function insertEntry(input: {
  id: string
  feedId: string
  guid: string
  read?: boolean
  deletedAt?: number | null
}) {
  raw
    .prepare(
      `INSERT INTO entries (id, feed_id, guid, title, url, published_at, inserted_at, read, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.feedId,
      input.guid,
      `Title ${input.id}`,
      `https://example.com/${input.id}`,
      1_760_000_000_000,
      1_760_000_001_000,
      input.read ? 1 : 0,
      input.deletedAt ?? null,
    )
}

function insertClusterMember(clusterId: string, entryId: string, fingerprint = clusterId) {
  raw
    .prepare(
      `INSERT OR IGNORE INTO content_clusters (id, manual_representative_entry_id, created_at, updated_at)
       VALUES (?, NULL, 1, 1)`,
    )
    .run(clusterId)
  raw
    .prepare(
      `INSERT INTO content_cluster_members (entry_id, cluster_id, fingerprint, basis, algorithm_version, created_at)
       VALUES (?, ?, ?, 'canonical_url', 1, 1)`,
    )
    .run(entryId, clusterId, fingerprint)
}

function getReadMap(ids: string[]) {
  const rows = raw
    .prepare(`SELECT id, read FROM entries WHERE id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as Array<{ id: string; read: number | null }>
  return Object.fromEntries(rows.map((row) => [row.id, Boolean(row.read)]))
}

beforeEach(() => {
  setRuntimeDbType("sqlite")
  syncLoggerRecord.mockReset()
  raw.exec(
    "DELETE FROM content_cluster_members; DELETE FROM content_clusters; DELETE FROM entries; DELETE FROM feeds;",
  )
})

afterEach(async () => {
  await RemoteServerManager.stop()
  vi.restoreAllMocks()
  resetRuntimeDbType()
})

afterAll(() => {
  raw.close()
})

describe("EntryApplicationService.updateReadStatus", () => {
  it("syncs read and unread state across all non-deleted X feeds sharing the exact x:tweet:* guid even without clustering", async () => {
    insertFeed("fx-following", "x://timeline/following")
    insertFeed("fx-foryou", "x://timeline/for-you")
    insertFeed("fx-bookmarks", "x://bookmarks")
    insertFeed("fx-lists", "x://list/42")

    insertEntry({ id: "e-following", feedId: "fx-following", guid: "x:tweet:10001", read: false })
    insertEntry({ id: "e-foryou", feedId: "fx-foryou", guid: "x:tweet:10001", read: false })
    insertEntry({ id: "e-bookmarks", feedId: "fx-bookmarks", guid: "x:tweet:10001", read: false })
    insertEntry({
      id: "e-deleted",
      feedId: "fx-lists",
      guid: "x:tweet:10001",
      read: false,
      deletedAt: 1_760_000_005_000,
    })
    insertEntry({ id: "e-other", feedId: "fx-following", guid: "x:tweet:10002", read: false })

    const readAffected = await entryApplicationService.updateReadStatus({
      entryIds: ["e-following"],
      read: true,
    })

    expect(readAffected).toHaveLength(3)
    expect(readAffected).toEqual(expect.arrayContaining(["e-following", "e-foryou", "e-bookmarks"]))
    expect(getReadMap(["e-following", "e-foryou", "e-bookmarks", "e-deleted", "e-other"])).toEqual({
      "e-following": true,
      "e-foryou": true,
      "e-bookmarks": true,
      "e-deleted": false,
      "e-other": false,
    })
    expect(syncLoggerRecord).toHaveBeenCalledTimes(3)
    expect(syncLoggerRecord.mock.calls.map(([op]) => op)).toEqual(
      expect.arrayContaining([
        { type: "entry.mark_read", entityType: "entry", entityId: "e-following" },
        { type: "entry.mark_read", entityType: "entry", entityId: "e-foryou" },
        { type: "entry.mark_read", entityType: "entry", entityId: "e-bookmarks" },
      ]),
    )

    syncLoggerRecord.mockClear()
    const unreadAffected = await entryApplicationService.updateReadStatus({
      entryIds: ["e-foryou"],
      read: false,
    })

    expect(unreadAffected).toHaveLength(3)
    expect(unreadAffected).toEqual(
      expect.arrayContaining(["e-following", "e-foryou", "e-bookmarks"]),
    )
    expect(getReadMap(["e-following", "e-foryou", "e-bookmarks", "e-deleted", "e-other"])).toEqual({
      "e-following": false,
      "e-foryou": false,
      "e-bookmarks": false,
      "e-deleted": false,
      "e-other": false,
    })
    expect(syncLoggerRecord.mock.calls.map(([op]) => op)).toEqual(
      expect.arrayContaining([
        { type: "entry.mark_unread", entityType: "entry", entityId: "e-following" },
        { type: "entry.mark_unread", entityType: "entry", entityId: "e-foryou" },
        { type: "entry.mark_unread", entityType: "entry", entityId: "e-bookmarks" },
      ]),
    )
  })

  it("syncs read and unread state across all non-deleted siblings in content_cluster_members for RSS clusters", async () => {
    insertFeed("rss-1", "https://a.example.com/feed.xml")
    insertFeed("rss-2", "https://b.example.com/feed.xml")
    insertFeed("rss-3", "https://c.example.com/feed.xml")

    insertEntry({ id: "e-rss-1", feedId: "rss-1", guid: "rss-guid-1", read: false })
    insertEntry({ id: "e-rss-2", feedId: "rss-2", guid: "rss-guid-2", read: false })
    insertEntry({
      id: "e-rss-deleted",
      feedId: "rss-3",
      guid: "rss-guid-3",
      read: false,
      deletedAt: 1_760_000_005_000,
    })
    insertEntry({ id: "e-rss-other", feedId: "rss-1", guid: "rss-guid-other", read: false })

    insertClusterMember("cluster-rss", "e-rss-1")
    insertClusterMember("cluster-rss", "e-rss-2")
    insertClusterMember("cluster-rss", "e-rss-deleted")

    const affected = await entryApplicationService.updateReadStatus({
      entryIds: ["e-rss-1"],
      read: true,
    })

    expect(affected).toHaveLength(2)
    expect(affected).toEqual(expect.arrayContaining(["e-rss-1", "e-rss-2"]))
    expect(getReadMap(["e-rss-1", "e-rss-2", "e-rss-deleted", "e-rss-other"])).toEqual({
      "e-rss-1": true,
      "e-rss-2": true,
      "e-rss-deleted": false,
      "e-rss-other": false,
    })

    await entryApplicationService.updateReadStatus({ entryIds: ["e-rss-2"], read: false })
    expect(getReadMap(["e-rss-1", "e-rss-2", "e-rss-deleted", "e-rss-other"])).toEqual({
      "e-rss-1": false,
      "e-rss-2": false,
      "e-rss-deleted": false,
      "e-rss-other": false,
    })
  })

  it("expands transitively when a cluster links an RSSHub entry with an X tweet that also has an unclustered X sibling", async () => {
    insertFeed("rsshub-x", "rsshub://twitter/user/karpathy")
    insertFeed("fx-following", "x://timeline/following")
    insertFeed("fx-foryou", "x://timeline/for-you")

    insertEntry({
      id: "e-rsshub",
      feedId: "rsshub-x",
      guid: "https://x.com/karpathy/status/555",
      read: false,
    })
    insertEntry({ id: "e-x1", feedId: "fx-following", guid: "x:tweet:555", read: false })
    insertEntry({ id: "e-x2", feedId: "fx-foryou", guid: "x:tweet:555", read: false })

    insertClusterMember("cluster-mixed", "e-rsshub")
    insertClusterMember("cluster-mixed", "e-x1")

    const affected = await entryApplicationService.updateReadStatus({
      entryIds: ["e-rsshub"],
      read: true,
    })
    expect(affected).toHaveLength(3)
    expect(affected).toEqual(expect.arrayContaining(["e-rsshub", "e-x1", "e-x2"]))
    expect(getReadMap(["e-rsshub", "e-x1", "e-x2"])).toEqual({
      "e-rsshub": true,
      "e-x1": true,
      "e-x2": true,
    })

    const unreadAffected = await entryApplicationService.updateReadStatus({
      entryIds: ["e-x2"],
      read: false,
    })
    expect(unreadAffected).toHaveLength(3)
    expect(unreadAffected).toEqual(expect.arrayContaining(["e-rsshub", "e-x1", "e-x2"]))
    expect(getReadMap(["e-rsshub", "e-x1", "e-x2"])).toEqual({
      "e-rsshub": false,
      "e-x1": false,
      "e-x2": false,
    })
  })

  it("returns empty array and skips sibling expansion when target entries are empty or soft-deleted", async () => {
    insertFeed("fx-following", "x://timeline/following")
    insertFeed("fx-foryou", "x://timeline/for-you")
    insertEntry({
      id: "e-del",
      feedId: "fx-following",
      guid: "x:tweet:999",
      read: false,
      deletedAt: 1_760_000_005_000,
    })
    insertEntry({ id: "e-live", feedId: "fx-foryou", guid: "x:tweet:999", read: false })

    expect(await entryApplicationService.updateReadStatus({ entryIds: [], read: true })).toEqual([])
    expect(
      await entryApplicationService.updateReadStatus({ entryIds: ["e-del"], read: true }),
    ).toEqual([])
    expect(getReadMap(["e-del", "e-live"])).toEqual({ "e-del": false, "e-live": false })
    expect(syncLoggerRecord).not.toHaveBeenCalled()
  })

  it("broadcasts all expanded sibling entryIds through DbService.updateReadStatus and Remote /api/entries/read", async () => {
    insertFeed("fx-following", "x://timeline/following")
    insertFeed("fx-foryou", "x://timeline/for-you")
    insertEntry({ id: "e-following", feedId: "fx-following", guid: "x:tweet:777", read: false })
    insertEntry({ id: "e-foryou", feedId: "fx-foryou", guid: "x:tweet:777", read: false })

    const broadcastSpy = vi.spyOn(RemoteServerManager, "broadcast")
    const dbService = new DbService()
    const ipcAffected = await dbService.updateReadStatus({} as any, {
      entryIds: ["e-following"],
      read: true,
    })

    expect(ipcAffected).toEqual(expect.arrayContaining(["e-following", "e-foryou"]))
    expect(broadcastSpy).toHaveBeenCalledWith(
      "entries.updated",
      expect.objectContaining({
        reason: "read",
        source: "desktop",
        entryIds: expect.arrayContaining(["e-following", "e-foryou"]),
      }),
    )

    broadcastSpy.mockClear()
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      updateReadStatus: (payload) => entryApplicationService.updateReadStatus(payload),
    })

    const response = await fetch(`${server.baseUrl}/api/entries/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entryIds: ["e-foryou"], read: false }),
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as { changeSet: { reason: string; entryIds: string[] } }
    expect(body.changeSet.reason).toBe("read")
    expect(body.changeSet.entryIds).toHaveLength(2)
    expect(body.changeSet.entryIds).toEqual(expect.arrayContaining(["e-following", "e-foryou"]))
    expect(broadcastSpy).toHaveBeenCalledWith("entries.updated", body.changeSet)
    expect(getReadMap(["e-following", "e-foryou"])).toEqual({
      "e-following": false,
      "e-foryou": false,
    })
  })
})
