import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { EntryAnnotationService } from "@suhui/database/services/entry-annotation"
import { getMainSqlite } from "@suhui/database/db.main"
import {
  appliedSyncOpsTable,
  entriesTable,
  feedsTable,
  replicaOutboxTable,
  syncChangeLogTable,
  syncPeerStateTable,
  translationsTable,
} from "@suhui/database/schemas/index"
import { resetRuntimeDbType } from "@suhui/database/schemas/runtime"
import { EntryService } from "@suhui/database/services/entry"
import { FeedService } from "@suhui/database/services/feed"
import { TranslationService } from "@suhui/database/services/translation"
import { asc, eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { store } from "~/lib/store"
import { DBManager } from "~/manager/db"
import { RemoteServerManager } from "~/remote/manager"
import { getStaticToken, remoteAuthService } from "~/remote/auth"
import { createNodeRuntime } from "~/runtime/node-runtime"
import { getMainRuntime, resetMainRuntime, setMainRuntime } from "~/runtime/registry"

import { annotationApplicationService as annotations } from "../annotations/service"
import { backupApplicationService as backup } from "../backup/service"
import { entryTranslationApplicationService as translator } from "../translation/service"
import { vocabApplicationService as vocab } from "../vocab/service"
import { settingsApplicationService as settings } from "../settings/service"
import { computeTranslationSourceHash } from "../translation/source-hash"
import { FailoverElector } from "./failover-elector"
import { compareHlc, HlcClock } from "./replica-config"
import { hubCandidates, ReplicaCoordinator } from "./replica-coordinator"
import { ReplicaPushApplier } from "./replica-push-applier"
import { configureSyncWrites, type ReplicaPushOp, syncTransaction } from "./sync-bridge"
import { rowKey, type SyncRow } from "./sync-entities"
import { runWithoutSyncRecording, syncJournal } from "./sync-journal"

vi.mock("@suhui/database/db", async () => {
  const { getMainDB } = await import("@suhui/database/db.main")
  return {
    get db() {
      return getMainDB()
    },
  }
})

it("normalizes ordered candidate URLs and rejects embedded credentials", () => {
  expect(
    hubCandidates([
      " https://A.example.org:443/ ",
      "http://b.example.org/",
      "https://a.example.org",
    ]),
  ).toEqual(["https://a.example.org", "http://b.example.org"])
  expect(() => hubCandidates(["https://user:password@example.org"])).toThrow("主机地址无效")
})

describe("HlcClock", () => {
  it("orders same-millisecond writes, physical clock rollback and remote events", () => {
    const a = new HlcClock("alpha-1"),
      b = new HlcClock("beta-2")
    const first = a.tick(12)
    expect(first).toBe("0000000000012-0000-alpha-1")
    expect(compareHlc(first, b.tick(12))).toBe(-1)
    expect(a.tick(10)).toBe("0000000000012-0001-alpha-1")
    const future = b.tick(200)
    expect(a.receive(future, 30)).toBe("0000000000200-0001-alpha-1")
    expect(a.receive(future, 200)).toBe("0000000000200-0002-alpha-1")
    expect(a.receive(future, 201)).toBe("0000000000201-0000-alpha-1")
    expect(a.receive("0000000000300-9999-beta-2", 201)).toBe("0000000000301-0000-alpha-1")
    expect(() => a.receive("garbage", 30)).toThrow("Invalid HLC")
  })
})

const entry = {
  id: "article",
  guid: "article",
  feedId: "feed",
  content: "<p>Original</p>",
  read: false,
  insertedAt: Date.now(),
  publishedAt: Date.now(),
}
const clusterServerId = randomUUID()
const originNodeId = randomUUID()
const clock = new HlcClock(originNodeId)
const op = (opType: string, payload: SyncRow, entityKey = "article"): ReplicaPushOp => ({
  opId: randomUUID(),
  opType,
  entityKey,
  payload,
  hlc: clock.tick(),
})
const batch = (...ops: ReplicaPushOp[]) => ({ originNodeId, clusterServerId, hubEpoch: 1, ops })
const applier = new ReplicaPushApplier()
let dir: string

describe("replica storage", () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "suhui-replica-test-"))
    vi.stubEnv("DB_TYPE", "sqlite")
    vi.stubEnv("DB_CONN", undefined)
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)
    setMainRuntime(createNodeRuntime({ dataDir: dir }))
    store.set("replicaSyncConfig", { role: "hub", clusterServerId })
    await DBManager.init()
    await DBManager.getDB().insert(entriesTable).values(entry)
  })
  afterEach(async () => {
    await DBManager.close()
    resetRuntimeDbType()
    resetMainRuntime()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })

  it("journals only the changed read states and feed fields", async () => {
    const db = DBManager.getDB()
    const time = Date.now() - 500
    await db.insert(entriesTable).values([
      { ...entry, id: "read", guid: "read", read: true, readUpdatedAt: time },
      { ...entry, id: "unknown", guid: "unknown", read: null },
    ])
    await EntryService.patchMany({ feedIds: ["feed"], entry: { read: true } })
    await EntryService.patchMany({ feedIds: ["feed"], entry: { read: true } })
    const page = await syncJournal.readChangesAfter({ afterSeq: 0 })
    expect(page.changes.map((c) => c.entityKey).sort()).toEqual(["article", "unknown"])
    expect(page.toSeq).toBe(2)
    expect((await EntryService.getEntryMany(["read"]))[0]!.readUpdatedAt).toBe(time)
    const options = {
      preserveRead: true,
      preserveReadability: true,
      preserveExtra: true,
      preserveCorrectedPublishedAt: true,
      skipUnchanged: true,
    }
    const refreshed = { ...entry, insertedAt: entry.insertedAt + 1 }
    await EntryService.upsertMany([refreshed], options)
    expect((await syncJournal.getHandshakeInfo()).currentSeq).toBe(2)
    const edited = {
      ...refreshed,
      content: "<p>Edited</p>",
      categories: ["news"],
      extra: { title_keyword: "news" },
    }
    await EntryService.upsertMany([edited], options)
    await EntryService.upsertMany([edited], options)
    expect((await syncJournal.getHandshakeInfo()).currentSeq).toBe(3)
    expect((await EntryService.getEntryMany([entry.id]))[0]).toMatchObject({
      read: true,
      content: edited.content,
      extra: edited.extra,
    })
  })

  it("blocks the entire outbox behind the backed-off head and removes acknowledged rows", async () => {
    const db = DBManager.getDB()
    store.set("replicaSyncConfig", {
      role: "replica",
      clusterServerId,
      hubUrl: "http://127.0.0.1:41595",
    })
    configureSyncWrites()
    await db
      .insert(syncPeerStateTable)
      .values({ key: "replica", clusterServerId, updatedAt: Date.now() })
    await EntryService.patch({ id: entry.id, read: true })
    const [first] = await db.select().from(replicaOutboxTable)
    await db.update(replicaOutboxTable).set({ retryCount: 1, nextRetryAt: Date.now() + 60000 })
    await EntryService.patch({ id: entry.id, read: false })
    const coordinator = new ReplicaCoordinator()
    const post = vi.fn(async (_url: string, init: RequestInit) => {
      const { ops } = JSON.parse(String(init.body)) as { ops: ReplicaPushOp[] }
      expect(ops.map((op) => op.payload.read)).toEqual([true, false])
      return Response.json({
        data: { results: ops.map(({ opId }) => ({ opId, status: "applied" })) },
      })
    })
    vi.stubGlobal("fetch", post)
    await coordinator.pushPendingOutbox()
    expect(post).not.toHaveBeenCalled()
    await db
      .update(replicaOutboxTable)
      .set({ nextRetryAt: Date.now() })
      .where(eq(replicaOutboxTable.opId, first!.opId))
    await coordinator.pushPendingOutbox()
    expect(post).toHaveBeenCalledOnce()
    expect(await db.select().from(replicaOutboxTable)).toEqual([])
  })

  it("prefers the latest epoch over sequence and uses rank only to break ties", async () => {
    const urls = ["https://p1.example.org", "https://p2.example.org", "https://p3.example.org"]
    const coordinator = new ReplicaCoordinator()
    const nodeId = settings.getNodeId()
    store.set("replicaSyncConfig", { role: "replica", clusterServerId, nodeId, hubUrl: urls[0] })
    configureSyncWrites()
    vi.stubEnv("SUHUI_AUTH_TOKEN", randomUUID())
    const statuses = urls.map((_, rank) => ({
      clusterServerId,
      nodeId: rank === 1 ? nodeId : randomUUID(),
      role: "replica",
      hubEpoch: rank === 0 ? 5 : 4,
      seq: 10 + rank,
      hubUrl: urls[rank === 0 ? 1 : 0],
      failoverEnabled: true,
      minAvailableSeq: 0,
      epochForks: [{ epoch: 4, forkSeq: 9 }],
    }))
    const offline = new Set<string>()
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const base = new URL(url).origin
        if (offline.has(base)) throw new TypeError("offline")
        return Response.json({ data: statuses[urls.indexOf(base)] })
      }),
    )
    const promote = vi.spyOn(coordinator, "promote").mockResolvedValue(undefined)
    const elector = new FailoverElector(coordinator, urls, 400, 100)
    vi.useFakeTimers()
    try {
      elector.schedule()
      await vi.advanceTimersByTimeAsync(500)
      offline.add(urls[0]!)
      await vi.advanceTimersByTimeAsync(500)
      expect(promote).not.toHaveBeenCalled()
      offline.clear()
      statuses[1]!.seq = statuses[2]!.seq
      await vi.advanceTimersByTimeAsync(500)
      expect(promote).not.toHaveBeenCalled()
      offline.add(urls[0]!)
      await vi.advanceTimersByTimeAsync(100)
      expect(promote).toHaveBeenCalledExactlyOnceWith(6)
    } finally {
      await elector.stop()
      vi.useRealTimers()
    }
  })

  it("compares the handover cursor after a concurrent hub write commits", async () => {
    const coordinator = new ReplicaCoordinator()
    const { hubEpoch, currentSeq } = await syncJournal.ensureHubState()
    const write = syncTransaction(async () => {
      await EntryService.patch({ id: entry.id, title: "During handover" })
    })
    const transfer = coordinator.demote("https://candidate.example.org", {
      expectedEpoch: hubEpoch,
      lastAppliedSeq: currentSeq,
    })
    await write
    expect(await transfer).toEqual({ error: "NOT_CAUGHT_UP", currentSeq: currentSeq + 1 })
    expect(await coordinator.getStatus()).toMatchObject({ role: "hub", hubEpoch })
    expect(
      (await syncJournal.readChangesAfter({ afterSeq: currentSeq })).changes[0]?.row,
    ).toMatchObject({ title: "During handover" })
  })

  it("commits promotion, outbox acknowledgements and replay together without double reviewing", async () => {
    const db = DBManager.getDB()
    const nodeId = settings.getNodeId()
    store.set("replicaSyncConfig", { role: "replica", clusterServerId, nodeId })
    configureSyncWrites()
    await db
      .insert(syncPeerStateTable)
      .values({ key: "replica", clusterServerId, nodeId, updatedAt: Date.now() })
    const { item } = await vocab.saveWord({ lang: "en", term: "serendipity" })
    await vocab.review(item.id, "good")
    const pending = await db.select().from(replicaOutboxTable)
    expect(pending.map((row) => row.opType).sort()).toEqual(["vocab.review", "vocab.upsert"])
    const coordinator = new ReplicaCoordinator()
    const broadcast = vi.spyOn(syncJournal, "broadcast")
    vi.spyOn(syncJournal, "recordChanges").mockRejectedValueOnce(new Error("journal unavailable"))
    await expect(coordinator.promote(2)).rejects.toThrow("journal unavailable")
    expect(await db.select().from(replicaOutboxTable)).toEqual(pending)
    expect(await db.select().from(appliedSyncOpsTable)).toEqual([])
    expect(await db.select().from(syncPeerStateTable)).toMatchObject([
      { key: "replica", hubEpoch: 1 },
    ])
    expect(broadcast).not.toHaveBeenCalled()
    await coordinator.promote(2)
    expect(await coordinator.getStatus()).toMatchObject({ role: "hub", currentSeq: 2, hubEpoch: 2 })
    expect(await db.select().from(replicaOutboxTable)).toEqual([])
    expect(await db.select().from(appliedSyncOpsTable)).toHaveLength(2)
    expect(await db.query.vocabItemsTable.findMany()).toMatchObject([
      { id: item.id, reviewCount: 1 },
    ])
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ hubEpoch: 2, seq: 2, originNodeId: nodeId })
  })

  it("does not journal unchanged anchors or let a stale relocation revive a deletion", async () => {
    const saved = await annotations.createHighlight({
      entryId: entry.id,
      source: "rss",
      quote: "Original",
    })
    const before = await syncJournal.getHandshakeInfo()
    expect(await annotations.relocate(entry.id)).toEqual([saved])
    expect((await syncJournal.getHandshakeInfo()).currentSeq).toBe(before.currentSeq)
    await annotations.deleteHighlight(saved.id)
    await EntryAnnotationService.upsertHighlight({
      ...saved,
      status: "orphaned",
      startOffset: null,
      endOffset: null,
    })
    expect((await annotations.list(entry.id)).highlights).toEqual([])
    expect((await syncJournal.getHandshakeInfo()).currentSeq).toBe(before.currentSeq + 1)
  })

  it("invalidates merged hub histories, advances beyond a converted baseline and refuses replica merges", async () => {
    const db = DBManager.getDB()
    await syncJournal.bumpHubEpoch()
    await EntryService.patch({ id: entry.id, title: "Export" })
    const path = join(dir, "hub.suhui-backup")
    await backup.exportToFile(path)
    await backup.restoreFromFile({ path, mode: "merge" })
    expect(await syncJournal.getHandshakeInfo()).toMatchObject({ hubEpoch: 3, currentSeq: 0 })
    expect(await db.select().from(syncChangeLogTable)).toEqual([])
    await db.delete(syncPeerStateTable)
    const { token } = await backup.prepareReplace(path)
    await backup.restoreFromFile({ path, mode: "replace", confirmationToken: token })
    expect((await syncJournal.getHandshakeInfo()).hubEpoch).toBe(3)
    store.set("replicaSyncConfig", { role: "replica", clusterServerId })
    configureSyncWrites()
    await expect(backup.restoreFromFile({ path, mode: "merge" })).rejects.toThrow(
      "副本模式下不支持合并恢复",
    )
  })

  it("merges glossary operations by id and resets only presets", async () => {
    const db = DBManager.getDB()
    const term = (source: string, target: string) => ({
      source,
      target,
      scope: "global" as const,
      language: "zh-CN" as const,
    })
    const original = await translator.upsertGlossaryEntry(term("Inference", "推理"))
    const deleted = original.entries.find((e) => e.source === "Inference")!
    const baseline = store.get("translationGlossary")
    store.set("replicaSyncConfig", { role: "replica", clusterServerId })
    configureSyncWrites()
    await translator.upsertGlossaryEntry(term("Journal", "日志"))
    await translator.deleteGlossaryEntry(deleted.id)
    await translator.resetBuiltInGlossary()
    const ops = (
      await db.select().from(replicaOutboxTable).orderBy(asc(replicaOutboxTable.hlc))
    ).map((row) => ({ ...row, payload: JSON.parse(row.payloadJson) }))
    expect(ops.map((op) => op.payload.translationGlossary)).toEqual([
      { upsert: expect.objectContaining({ source: "Journal" }) },
      { deleteId: deleted.id },
      { resetPresets: true },
    ])
    store.set("replicaSyncConfig", { role: "hub", clusterServerId })
    configureSyncWrites()
    store.set("translationGlossary", baseline)
    await translator.upsertGlossaryEntry(term("Replication", "复制"))
    await applier.apply(batch(...ops))
    const sources = translator.getGlossary().entries.map((e) => e.source)
    expect(sources).toEqual(expect.arrayContaining(["Replication", "Journal"]))
    expect(sources).not.toContain("Inference")
    const page = await syncJournal.readChangesAfter({ afterSeq: 0 })
    expect(page.changes[0]?.row?.translationGlossary).toEqual(store.get("translationGlossary"))
  })

  it("resets an old FSRS schedule when a replica revives a deleted word", async () => {
    const { item } = await vocab.saveWord({ lang: "en", term: "serendipity" })
    await vocab.review(item.id, "good")
    await vocab.delete(item.id)
    const incoming = { ...item, id: randomUUID(), updatedAt: Date.now() + 1 }
    await applier.apply(batch(op("vocab.upsert", incoming, incoming.id)))
    expect(await DBManager.getDB().query.vocabItemsTable.findMany()).toMatchObject([
      {
        id: item.id,
        status: "new",
        reviewCount: 0,
        reviewState: null,
        dueAt: null,
        lastReviewedAt: null,
        deletedAt: null,
      },
    ])
  })

  it("reports node identity and replica lag and retries missing iOS entry mutations only while catching up", async () => {
    vi.stubEnv("SUHUI_BONJOUR", "0")
    vi.stubEnv("SUHUI_PASSWORD", "")
    store.set("replicaSyncConfig", { role: "replica", clusterServerId })
    configureSyncWrites()
    const { baseUrl } = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })
    try {
      const caps = async () => (await (await fetch(baseUrl + "/api/capabilities")).json()).data
      expect(await caps()).toMatchObject({
        serverId: clusterServerId,
        nodeId: settings.getNodeId(),
        replicaLagMs: null,
      })
      await DBManager.getDB()
        .insert(syncPeerStateTable)
        .values({
          key: "replica",
          clusterServerId,
          lastSyncedAt: Date.now() - 500,
          updatedAt: Date.now(),
        })
      expect((await caps()).replicaLagMs).toBeGreaterThanOrEqual(500)
      expect(
        (await (await fetch(baseUrl + "/api/bootstrap")).json()).data.capabilities.nodeId,
      ).toBe(settings.getNodeId())
      for (const [path, body] of [
        ["/api/entries/read", { entryIds: [entry.id, "missing"], read: true }],
        ["/api/entries/star", { entryId: "missing", starred: true, view: 0 }],
        ["/api/notes", { entryId: "missing", content: "Offline" }],
        ["/api/highlights", { entryId: "missing", source: "rss", quote: "Offline" }],
        ["/api/reading-queue/missing", {}],
        [
          "/api/vocab",
          {
            term: "journal",
            lang: "en",
            context: {
              entryId: "missing",
              sentence: "A journal.",
              quote: "journal",
              source: "rss",
            },
          },
        ],
      ] as const) {
        const response = await fetch(baseUrl + path, {
          method: path.includes("queue") ? "PUT" : "POST",
          body: JSON.stringify(body),
        })
        expect(response.status, path).toBe(503)
        expect(await response.json()).toEqual({
          error: { code: "REPLICA_CATCHING_UP", message: "副本正在与主机同步，请稍后重试" },
        })
      }
      expect(await DBManager.getDB().select().from(replicaOutboxTable)).toHaveLength(0)
      const missingNote = await fetch(baseUrl + "/api/notes/" + randomUUID(), {
        method: "PATCH",
        body: JSON.stringify({ content: "Edit", expectedUpdatedAt: Date.now() }),
      })
      expect(missingNote.status).toBe(404)
    } finally {
      await RemoteServerManager.stop()
    }
  })

  it("shares only the cluster identity and fails closed when a configured key cannot decrypt", () => {
    const runtime = getMainRuntime()
    const id = settings.getNodeId()
    expect(settings.getServerId()).toBe(clusterServerId)
    expect(settings.getNodeId()).toBe(id)
    expect(id).not.toBe(clusterServerId)
    store.set("replicaSyncConfig", {
      ...store.get("replicaSyncConfig")!,
      encryptedHubToken: runtime.encryptSecret("key"),
    })
    expect(getStaticToken()).toBe("key")
    vi.stubEnv("SUHUI_AUTH_TOKEN", " priority ")
    expect(getStaticToken()).toBe("priority")
    vi.stubEnv("SUHUI_AUTH_TOKEN", "")
    vi.spyOn(runtime, "isSecretEncryptionAvailable").mockReturnValue(false)
    expect(getStaticToken()).toBeUndefined()
    expect(remoteAuthService.isAuthEnabled()).toBe(true)
  })

  it("SyncJournalService serializes concurrent allocation, deduplicates per page, hydrates live rows and compacts superseded keys", async () => {
    const db = DBManager.getDB()
    const body = "<p>" + "text".repeat(50000) + "</p>"
    await Promise.all([
      EntryService.patch({ id: "article", content: body }),
      FeedService.upsertMany([{ id: "feed", url: "https://example.org/rss" }]),
      EntryService.patch({ id: "article", title: "Recent" }),
    ])
    await settings.updateSettings({ rsshubCustomUrl: "https://feeds.example.org" })
    const pointers = await db.select().from(syncChangeLogTable)
    expect(pointers.map((p) => p.seq)).toEqual([1, 2, 3, 4])
    expect(JSON.stringify(pointers)).not.toContain("text")
    const page = await syncJournal.readChangesAfter({ afterSeq: 0, limit: 3 })
    expect(page).toMatchObject({ fromSeq: 0, toSeq: 3, hasMore: true })
    expect(page.changes.map((c) => c.entity)).toEqual(["feeds", "entries"])
    expect(page.changes[1]).toMatchObject({ seq: 3, row: { title: "Recent", content: body } })
    const tail = await syncJournal.readChangesAfter({ afterSeq: 3 })
    expect(tail.changes[0]?.row).toEqual({
      rsshubCustomUrl: "https://feeds.example.org",
      feedReadability: {},
      translationGlossary: null,
    })
    await syncJournal.compactJournal({ retainCount: 1 })
    expect((await db.select().from(syncChangeLogTable)).map((p) => p.seq)).toEqual([2, 3, 4])
    expect(await syncJournal.getHandshakeInfo()).toMatchObject({
      currentSeq: 4,
      minAvailableSeq: 1,
    })
  })

  it("rolls back both a local write and its sequence on journal failure, and isolates anti-echo across asynchronous calls", async () => {
    const db = DBManager.getDB()
    await syncJournal.ensureHubState()
    const raw = getMainSqlite()
    raw.exec(
      "CREATE TRIGGER refuse_log BEFORE INSERT ON sync_change_log BEGIN SELECT RAISE(ABORT,'refused'); END",
    )
    await expect(EntryService.patch({ id: "article", read: true })).rejects.toThrow()
    expect((await db.select().from(entriesTable))[0]?.read).toBe(false)
    expect((await syncJournal.getHandshakeInfo()).currentSeq).toBe(0)
    raw.exec("DROP TRIGGER refuse_log")
    await Promise.all([
      runWithoutSyncRecording(async () => {
        await Promise.resolve()
        await EntryService.patch({ id: "article", title: "Imported" })
      }),
      FeedService.upsertMany([{ id: "feed", url: "https://example.org/rss" }]),
    ])
    expect((await db.select().from(syncChangeLogTable)).map((row) => row.entity)).toEqual(["feeds"])
  })

  it("accepts 200 operations, rejects 201 and preserves concurrent per-feed settings", async () => {
    await settings.setFeedReadability("feed", true)
    const edit = op("settings.update", { feedReadability: { other: true } }, "main")
    const repeated = Array.from({ length: 200 }, () => edit)
    await expect(applier.apply(batch(...repeated, edit))).rejects.toThrow(
      "INVALID_REPLICA_OPERATION",
    )
    expect(settings.getFeedReadability()).toEqual({ feed: true })
    const { results } = await applier.apply(batch(...repeated))
    expect(results.filter((result) => result.status === "applied")).toHaveLength(1)
    expect(results.filter((result) => result.status === "duplicate")).toHaveLength(199)
    expect(settings.getFeedReadability()).toEqual({ feed: true, other: true })
    await applier.apply(batch(op("settings.update", { feedReadability: { feed: null } }, "main")))
    expect(settings.getFeedReadability()).toEqual({ other: true })
  })

  it("ReplicaPushApplier resolves read ties, preserves article content and rejects a stale batch without recording any op", async () => {
    const db = DBManager.getDB()
    const time = Date.now()
    const older = op("entry.read", { read: false, readUpdatedAt: time })
    const newer = op("entry.read", { read: true, readUpdatedAt: time, content: "discard" })
    await applier.apply(batch(newer, older))
    await applier.apply(batch({ ...older, opId: randomUUID() }))
    expect((await db.select().from(entriesTable))[0]).toMatchObject({
      content: entry.content,
      read: true,
      readUpdatedAt: time,
    })
    const unread = op("entry.read", { read: false, readUpdatedAt: time + 1 })
    await expect(applier.apply({ ...batch(unread), hubEpoch: 2 })).rejects.toThrow(
      "RESYNC_REQUIRED",
    )
    await expect(applier.apply(batch(unread, op("entry.read", { read: "bad" })))).rejects.toThrow()
    expect((await db.select().from(entriesTable))[0]?.read).toBe(true)
    expect(await db.select().from(appliedSyncOpsTable)).toHaveLength(3)
    await applier.apply(batch(unread))
    expect((await db.select().from(entriesTable))[0]?.read).toBe(false)
    expect(
      (await db.select().from(syncChangeLogTable)).every((r) => r.originNodeId === originNodeId),
    ).toBe(true)
  })

  it("ReplicaPushApplier checks translation source hashes, merges non-null fields and rejects stale readability", async () => {
    const db = DBManager.getDB()
    const sourceHash = computeTranslationSourceHash(entry)
    const translation = {
      entryId: "article",
      language: "zh-CN" as const,
      title: "标题",
      sourceHash,
      configHash: "local",
    }
    await TranslationService.replaceTranslation(translation)
    const key = rowKey("translations", translation)
    const payload = {
      ...translation,
      title: null,
      content: "正文",
      createdAt: new Date().toISOString(),
    }
    const stale = op(
      "translation.upsert",
      { ...payload, sourceHash: computeTranslationSourceHash({ title: "changed" }) },
      key,
    )
    expect((await applier.apply(batch(stale))).results[0]?.status).toBe("stale")
    await applier.apply(batch(op("translation.upsert", payload, key)))
    expect((await db.select().from(translationsTable))[0]).toMatchObject({
      title: "标题",
      content: "正文",
    })
    const time = Date.now()
    await applier.apply(
      batch(
        ...["New", "Old", " "].map((text, i) =>
          op("entry.readability", {
            readabilityContent: text,
            readabilityUpdatedAt: time + [0, -1, 2][i]!,
          }),
        ),
      ),
    )
    expect((await db.select().from(entriesTable))[0]?.readabilityContent).toBe("New")
  })

  it("recovers on the same URL only once a retained fork allows the ahead cursor to rewind", async () => {
    const hubUrl = "https://p1.example.org"
    const nodeId = settings.getNodeId()
    vi.stubEnv("SUHUI_AUTH_TOKEN", randomUUID())
    store.set("replicaSyncConfig", {
      role: "replica",
      clusterServerId,
      nodeId,
      hubUrl,
      failoverEnabled: true,
      hubCandidates: [hubUrl],
    })
    const db = DBManager.getDB()
    await db.insert(syncPeerStateTable).values({
      key: "replica",
      clusterServerId,
      nodeId,
      hubEpoch: 1,
      lastAppliedSeq: 100,
      updatedAt: Date.now(),
    })
    const hub = {
      clusterServerId,
      nodeId: originNodeId,
      hubEpoch: 2,
      minAvailableSeq: 98,
      currentSeq: 98,
      epochForks: [] as { epoch: number; forkSeq: number }[],
    }
    const cursors: number[] = []
    vi.stubGlobal("fetch", async (url: string) => {
      const { pathname, searchParams } = new URL(url)
      switch (pathname) {
        case "/api/cluster/status":
          return Response.json({
            data: { ...hub, role: "hub", seq: hub.currentSeq, hubUrl: null, failoverEnabled: true },
          })
        case "/api/replica/handshake":
          return Response.json({ data: hub })
        case "/api/auth/sse-ticket":
          return Response.json({ data: { ticket: randomUUID() } })
        case "/events":
          return new Response("", { headers: { "Content-Type": "text/event-stream" } })
        case "/api/replica/changes":
          cursors.push(Number(searchParams.get("afterSeq")))
          return Response.json({
            data: { hubEpoch: hub.hubEpoch, fromSeq: 98, toSeq: 98, hasMore: false, changes: [] },
          })
        default:
          throw new Error("Unexpected request: " + pathname)
      }
    })
    const coordinator = new ReplicaCoordinator()
    try {
      coordinator.start(50)
      await vi.waitFor(async () =>
        expect(await coordinator.getStatus()).toMatchObject({
          lastError: "RESYNC_REQUIRED",
          hubEpoch: 1,
          lastAppliedSeq: 100,
        }),
      )
      expect(cursors).toEqual([])
      hub.hubEpoch = 3
      hub.epochForks = [
        { epoch: 2, forkSeq: 98 },
        { epoch: 3, forkSeq: 98 },
      ]
      await vi.waitFor(async () =>
        expect(await coordinator.getStatus()).toMatchObject({
          lastError: null,
          hubEpoch: 3,
          lastAppliedSeq: 98,
        }),
      )
      expect(cursors).toEqual([98])
    } finally {
      await coordinator.stop()
    }
  })

  it("ReplicaCoordinator protects pending edits, commits the cursor with the whole page and rejects an expired baseline", async () => {
    const db = DBManager.getDB()
    const hubUrl = "http://127.0.0.1:41595"
    store.set("replicaSyncConfig", { role: "replica", clusterServerId, hubUrl })
    configureSyncWrites()
    await db
      .insert(syncPeerStateTable)
      .values({ key: "replica", clusterServerId, updatedAt: Date.now() })
    await EntryService.patch({
      id: "article",
      read: true,
      readabilityContent: "Local",
      readabilityUpdatedAt: Date.now(),
    })
    const coordinator = new ReplicaCoordinator()
    const hub = {
      clusterServerId,
      hubEpoch: 2,
      minAvailableSeq: 0,
      currentSeq: 2,
      epochForks: [{ epoch: 2, forkSeq: 0 }],
    }
    const page = {
      hubEpoch: 2,
      fromSeq: 0,
      toSeq: 2,
      hasMore: false,
      changes: [
        {
          entity: "entries",
          entityKey: "article",
          seq: 2,
          originNodeId,
          action: "upsert",
          createdAt: Date.now(),
          row: { ...entry, read: false, title: "Changed" },
          hlc: clock.tick(),
        },
        {
          entity: "feeds",
          entityKey: "feed",
          seq: 1,
          originNodeId,
          action: "upsert",
          createdAt: Date.now(),
          row: { id: "feed", url: "https://example.org/rss" },
          hlc: clock.tick(),
        },
      ],
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => Response.json({ data: url.includes("handshake") ? hub : page })),
    )
    try {
      const raw = getMainSqlite()
      raw.exec(
        "CREATE TRIGGER interrupt_page BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT,'interrupted'); END",
      )
      await expect(coordinator.pullChanges()).rejects.toThrow()
      expect(await db.select().from(feedsTable)).toHaveLength(0)
      expect(await db.select().from(syncChangeLogTable)).toHaveLength(0)
      expect(await coordinator.getStatus()).toMatchObject({ lastAppliedSeq: 0, hubEpoch: 1 })
      raw.exec("DROP TRIGGER interrupt_page")
      await coordinator.pullChanges()
      expect((await db.select().from(entriesTable))[0]).toMatchObject({
        read: true,
        title: "Changed",
        readabilityContent: "Local",
      })
      expect(await db.select().from(replicaOutboxTable)).toHaveLength(2)
      expect(await coordinator.getStatus()).toMatchObject({ lastAppliedSeq: 2, hubEpoch: 2 })
      expect(
        await db.select().from(syncChangeLogTable).orderBy(asc(syncChangeLogTable.seq)),
      ).toEqual(page.changes.map(({ row, ...pointer }) => pointer).reverse())
      hub.hubEpoch = page.hubEpoch = 3
      hub.epochForks.push({ epoch: 3, forkSeq: 2 })
      hub.minAvailableSeq = page.fromSeq = 2
      page.changes = []
      await coordinator.pullChanges()
      expect(await coordinator.getStatus()).toMatchObject({ lastAppliedSeq: 2, hubEpoch: 3 })
      hub.hubEpoch = 4
      hub.epochForks.push({ epoch: 4, forkSeq: 2 })
      hub.minAvailableSeq = 3
      hub.currentSeq = 4
      await expect(coordinator.pullChanges()).rejects.toThrow("RESYNC_REQUIRED")
      expect((await coordinator.getStatus()).lastError).toBe("RESYNC_REQUIRED")
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
