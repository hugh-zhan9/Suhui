import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, request } from "node:http"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  entriesTable,
  replicaOutboxTable as outbox,
  syncPeerStateTable,
  unreadTable,
} from "@suhui/database/schemas/index"
import { resetRuntimeDbType } from "@suhui/database/schemas/runtime"
import { EntryService } from "@suhui/database/services/entry"
import { ListService } from "@suhui/database/services/list"
import { asc, eq } from "drizzle-orm"
import { build } from "esbuild"
import { expect, vi } from "vitest"

import { DBManager } from "~/manager/db"
import { createNodeRuntime } from "~/runtime/node-runtime"
import { resetMainRuntime, setMainRuntime } from "~/runtime/registry"

import { backupApplicationService as backup } from "../backup/service"
import { settingsApplicationService as settings } from "../settings/service"
import { vocabApplicationService as vocab } from "../vocab/service"
import { computeTranslationSourceHash } from "../translation/source-hash"
import { subscriptionApplicationService as subscriptions } from "../subscription/service"
import { ruleApplicationService as rules } from "../rules/service"
import { readingQueueApplicationService as queue } from "../reading-queue/service"
import { dedupApplicationService as dedup } from "../dedup/service"
import { entryApplicationService as entries } from "../entry/service"
import { collectionApplicationService as stars } from "../collection/service"
import { annotationApplicationService as annotations } from "../annotations/service"
import { entryTranslationApplicationService as translator } from "../translation/service"
import { replicaCoordinator as coordinator } from "./replica-coordinator"
import { entityOrder, rowKey, type SyncRow, syncTable } from "./sync-entities"

vi.mock("@suhui/database/db", async () => {
  const { getMainDB } = await import("@suhui/database/db.main")
  return {
    get db() {
      return getMainDB()
    },
  }
})

const main = fileURLToPath(new URL("../../../", import.meta.url))
export async function bundleReplicaFixture(entry: string, outfile: string) {
  await build({
    entryPoints: [entry],
    outfile,
    tsconfig: resolve(main, "../../../server/tsconfig.json"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    resolveExtensions: [".main.ts", ".tsx", ".ts", ".js", ".json"],
    external: ["better-sqlite3", "pg", "pg-native"],
    define: { ELECTRON: "false" },
    banner: {
      js: 'import {createRequire as makeRequire} from "node:module";const require=makeRequire(import.meta.url);',
    },
  })
}

export async function exerciseReplica(pgUrl?: string) {
  const dir = await mkdtemp(join(main, ".replica-"))
  const outfile = join(dir, "hub.mjs")
  const token = randomUUID()
  await bundleReplicaFixture(join(main, "src/application/sync/replica-hub.fixture.ts"), outfile)
  const hub = fork(outfile, [join(dir, "hub"), token], {
    execArgv: [],
    env: {
      ...process.env,
      DB_TYPE: "sqlite",
      DB_CONN: "",
      SUHUI_BONJOUR: "0",
      SUHUI_PASSWORD: "",
      SUHUI_AUTH_TOKEN: "",
    },
  })
  async function command(name: string) {
    const result = once(hub, "message", { signal: AbortSignal.timeout(15000) })
    hub.send(name)
    const [reply] = await result
    if (reply.error) throw new Error(reply.error)
    return reply.data
  }
  try {
    const { note, path, port, state } = await command("baseline")
    const hubUrl = "http://127.0.0.1:" + port
    const headers = { Authorization: "Bearer " + token }
    expect((await fetch(hubUrl + "/api/replica/handshake")).status).toBe(401)
    expect(
      (await fetch(hubUrl + "/api/replica/changes?afterSeq=0&limit=501", { headers })).status,
    ).toBe(400)
    const text = await readFile(path, "utf8")
    expect(text).toContain('"syncBaseline"')
    expect(text).not.toContain(token)
    vi.stubEnv("DB_TYPE", pgUrl ? "postgres" : "sqlite")
    vi.stubEnv("DB_CONN", pgUrl)
    vi.stubEnv("SUHUI_AUTH_TOKEN", "")
    const runtime = createNodeRuntime({ dataDir: join(dir, "replica") })
    setMainRuntime(runtime)
    const broadcast = vi.spyOn(runtime, "broadcastFeedRefresh")
    const remote = vi.spyOn(runtime, "broadcastRemoteEvent")
    runtime.store.set("replicaSyncConfig", {
      role: "replica",
      hubUrl,
      encryptedHubToken: runtime.encryptSecret(token),
    })
    await DBManager.init()
    const db = DBManager.getDB()
    const { token: confirmationToken } = await backup.prepareReplace(path)
    await backup.restoreFromFile({ path, mode: "replace", confirmationToken })
    const status = await coordinator.getStatus()
    expect(status.clusterServerId).toBe(state.clusterServerId)
    expect(status.nodeId).not.toBe(state.nodeId)
    expect(status.lastAppliedSeq).toBe(state.currentSeq)
    expect(await db.query.xEntryRepliesTable.findMany()).toHaveLength(1)
    coordinator.start()
    await vi.waitFor(async () => expect((await coordinator.getStatus()).connected).toBe(true), {
      timeout: 5000,
    })
    await command("ingest")
    await vi.waitFor(async () => expect((await entries.getEntry("base"))?.read).toBe(true), {
      timeout: 6000,
    })
    expect((await entries.getEntry("tweet2"))?.localSyncedAt).toBeGreaterThan(0)
    expect(await db.query.xEntryRepliesTable.findMany()).toHaveLength(2)
    expect(await rules.getTags("new")).toEqual(["news"])
    await vi.waitFor(async () =>
      expect(await db.select().from(unreadTable).where(eq(unreadTable.id, "rss"))).toEqual([
        { id: "rss", count: 1 },
      ]),
    )
    expect(broadcast).toHaveBeenCalled()
    expect(remote).toHaveBeenCalledWith("reading-queue.updated", {})
    expect(await db.select().from(outbox)).toHaveLength(0)
    await entries.updateReadStatus({ entryIds: ["base"], read: false })
    await vi.waitFor(async () => expect((await coordinator.getStatus()).pendingCount).toBe(0), {
      timeout: 5000,
    })
    expect((await command("snapshot")).entries.find((row: SyncRow) => row.id === "base").read).toBe(
      false,
    )

    await command("cluster")
    await coordinator.pullChanges()
    await command("offline")
    await vi.waitFor(async () => expect((await coordinator.getStatus()).connected).toBe(false))
    await expect(coordinator.proxy("/api/feeds/rss/refresh")).rejects.toThrow("主机 A 当前离线")
    const canonical = await command("concurrent")
    await dedup.setRepresentative("group", "base")
    await dedup.splitMember("group", "new")
    const draft = await annotations.updateNote(note.id, "First draft", note.updatedAt)
    const initial = await db.query.replicaOutboxTable.findFirst({
      where: eq(outbox.entityKey, note.id),
    })
    await annotations.updateNote(note.id, "Replica text", draft.updatedAt)
    const edits = await db.select().from(outbox).where(eq(outbox.entityKey, note.id))
    expect(edits).toHaveLength(1)
    expect(edits[0]!.opId).not.toBe(initial!.opId)
    expect(edits[0]!.baseUpdatedAt).toBe(note.updatedAt)
    await stars.updateEntryStar({ entryId: "base", starred: true, view: 0 })
    await stars.updateEntryStar({ entryId: "base", starred: false, view: 0 })
    await queue.add("base")
    await queue.complete("base")
    await queue.remove("base")
    await rules.addTags("base", ["travel", "science"])
    await rules.removeTags("base", ["travel"])
    await rules.setHidden("base", true)
    await rules.setHidden("base", false)
    await subscriptions.updateSubscription("feed/social", { title: "Edited" })
    await subscriptions.deleteSubscription("feed/social")
    const highlight = await annotations.createHighlight({
      entryId: "base",
      source: "rss",
      quote: "serendipity",
    })
    await annotations.deleteHighlight(highlight.id)
    const { item } = await vocab.saveWord({
      term: "serendipity",
      lang: "en",
      context: {
        entryId: "base",
        sentence: "Pure serendipity in action.",
        quote: "serendipity",
        source: "rss",
      },
    })
    expect(item.id).not.toBe(canonical)
    await vocab.review(item.id, "good")
    await EntryService.patch({
      id: "base",
      readabilityContent: "<p>Article body</p>",
      readabilityUpdatedAt: Date.now(),
    })
    const sourceHash = computeTranslationSourceHash((await entries.getEntry("base"))!)
    runtime.store.set("translationProviderConfig", {
      provider: "deepl",
      deepl: {
        baseUrl: "https://api-free.deepl.com",
        encryptedApiKey: runtime.encryptSecret("fixture"),
      },
      openAICompatible: { baseUrl: "https://api.openai.com/v1", model: "" },
    })
    const provider = vi.spyOn(runtime, "fetchTranslation").mockImplementation(async (_, init) => {
      const { text } = JSON.parse(String(init!.body))
      return Response.json({
        translations: text.map((value: string) => ({
          text: value === "Article body" ? "正文" : "标题",
        })),
      })
    })
    const translate = {
      entryId: "base",
      language: "zh-CN" as const,
      target: "readabilityContent" as const,
      withContent: true,
    }
    expect((await translator.generate(translate)).readabilityContent).toBe("<p>正文</p>")
    expect(provider).toHaveBeenCalledTimes(2)
    await settings.updateSettings({
      feedReadability: { rss: true },
      rsshubCustomUrl: "https://feeds.example.org",
    })
    await ListService.upsertMany([
      { id: "reading", title: "Reading", view: 0, feedIds: JSON.stringify(["rss"]) },
    ])
    await ListService.deleteList("reading")
    const pending = await db
      .select()
      .from(outbox)
      .where(eq(outbox.status, "pending"))
      .orderBy(asc(outbox.hlc))
    const review = pending.find((op) => op.opType === "vocab.review")!
    expect(review).toBeDefined()
    await expect(coordinator.pushPendingOutbox()).rejects.toThrow("主机 A 当前离线")
    expect(
      (await db.select().from(outbox).where(eq(outbox.opId, review.opId)))[0]!.retryCount,
    ).toBeGreaterThan(0)
    await command("online")
    // Deliver A's same-lemma row while B's review is still waiting for its retry.
    await coordinator.pullChanges()
    expect((await annotations.list("base")).notes[0]?.content).toBe("Replica text")
    expect(await db.query.vocabItemsTable.findMany()).toMatchObject([
      { id: item.id, reviewCount: 1 },
    ])
    await vi.waitFor(async () => expect((await coordinator.getStatus()).pendingCount).toBe(0), {
      timeout: 12000,
      interval: 100,
    })
    await coordinator.pullChanges()
    expect(await db.select().from(outbox)).toHaveLength(0)
    const replay = await fetch(hubUrl + "/api/replica/push", {
      method: "POST",
      headers,
      body: JSON.stringify({
        originNodeId: status.nodeId,
        clusterServerId: state.clusterServerId,
        hubEpoch: state.hubEpoch,
        ops: [{ ...review, payload: JSON.parse(review.payloadJson) }],
      }),
    })
    expect((await replay.json()).data.results[0].status).toBe("duplicate")
    const snapshot = await command("snapshot")
    expect(snapshot.entry_notes.map((row: SyncRow) => row.content).sort()).toEqual([
      "Hub text",
      "[同步冲突副本] Replica text",
    ])
    expect(snapshot.vocab_items).toMatchObject([{ id: canonical, reviewCount: 1 }])
    expect(snapshot.vocab_contexts).toMatchObject([{ vocabId: canonical }])
    expect(snapshot.entry_highlights[0].deletedAt).toBeGreaterThan(0)
    expect(snapshot.subscriptions.find((row: SyncRow) => row.id === "feed/social")).toMatchObject({
      title: "Edited",
      deletedAt: expect.any(Number),
    })
    expect(
      snapshot.collections.find((row: SyncRow) => row.entryId === "base").deletedAt,
    ).toBeGreaterThan(0)
    expect(snapshot.reading_queue.find((row: SyncRow) => row.entryId === "base")).toMatchObject({
      status: "completed",
      deletedAt: expect.any(Number),
    })
    expect(snapshot.entry_user_state.find((row: SyncRow) => row.entryId === "base").hidden).toBe(
      false,
    )
    expect(
      snapshot.entry_tags.find((row: SyncRow) => row.tag === "travel").deletedAt,
    ).toBeGreaterThan(0)
    expect(
      snapshot.content_clusters.find((row: SyncRow) => row.id === "group")
        .manualRepresentativeEntryId,
    ).toBe("base")
    expect(snapshot.content_cluster_exclusions).toMatchObject([{ entryId: "new" }])
    expect(
      snapshot.content_cluster_members.find((row: SyncRow) => row.entryId === "new"),
    ).toBeUndefined()
    expect(snapshot.translations[0].sourceHash).toBe(sourceHash)
    expect(snapshot.translation_batches).toHaveLength(2)
    expect(snapshot.lists[0].deletedAt).toBeGreaterThan(0)
    expect((await (await fetch(hubUrl + "/api/settings", { headers })).json()).data).toMatchObject({
      feedReadability: { rss: true },
      rsshubCustomUrl: "https://feeds.example.org",
    })
    expect((await translator.generate(translate)).readabilityContent).toBe("<p>正文</p>")
    expect(provider).toHaveBeenCalledTimes(2)
    expect((await command("reuse")).readabilityContent).toBe("<p>正文</p>")
    for (const entity of entityOrder) {
      if (entity === "settings") continue
      expect(snapshot[entity].length, entity).toBeGreaterThan(0)
      const normalize = (rows: SyncRow[]) =>
        rows
          .map(({ localSyncedAt, ...row }) => row)
          .sort((a, b) => rowKey(entity, a).localeCompare(rowKey(entity, b)))
      expect(normalize(await db.select().from(syncTable(entity))), entity).toEqual(
        normalize(snapshot[entity]),
      )
    }

    await coordinator.stop()
    await command("many")
    let pages = 0
    const relay = createServer((req, res) => {
      if (req.url!.includes("/changes?") && ++pages === 2) {
        res.destroy()
        return
      }
      const upstream = request(hubUrl + req.url, { headers, method: req.method }, (response) => {
        res.writeHead(response.statusCode!)
        response.pipe(res)
      })
      upstream.on("error", (error) => res.destroy(error))
      req.pipe(upstream)
    })
    relay.listen(0, "127.0.0.1")
    await once(relay, "listening")
    const config = runtime.store.get("replicaSyncConfig")!
    runtime.store.set("replicaSyncConfig", {
      ...config,
      hubUrl: "http://127.0.0.1:" + (relay.address() as { port: number }).port,
    })
    try {
      const { ReplicaCoordinator } = await import("./replica-coordinator")
      const manual = new ReplicaCoordinator()
      const before = (await manual.getStatus()).lastAppliedSeq!
      await expect(manual.pullChanges()).rejects.toThrow("主机 A 当前离线")
      expect((await manual.getStatus()).lastAppliedSeq).toBe(before + 300)
      await manual.pullChanges()
      expect((await manual.getStatus()).lastAppliedSeq).toBe(before + 305)
      expect(await db.select({ id: entriesTable.id }).from(entriesTable)).toHaveLength(309)
      const restored = await command("replace")
      expect(restored.hubEpoch).toBe(state.hubEpoch + 1)
      expect(restored.currentSeq).toBe(0)
      await expect(manual.pullChanges()).rejects.toThrow("RESYNC_REQUIRED")
      expect((await db.select().from(syncPeerStateTable))[0]).toMatchObject({
        lastError: "RESYNC_REQUIRED",
        lastAppliedSeq: before + 305,
      })
      expect(await entries.getEntry("page-304")).toBeTruthy()
    } finally {
      relay.closeAllConnections()
      relay.close()
    }
  } finally {
    await coordinator.stop()
    await DBManager.close()
    resetRuntimeDbType()
    resetMainRuntime()
    vi.unstubAllEnvs()
    hub.kill()
    await rm(dir, { recursive: true, force: true })
  }
}
