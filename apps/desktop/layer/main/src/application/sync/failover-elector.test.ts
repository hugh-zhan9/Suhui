import { fork, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

import { expect, it, onTestFinished, vi } from "vitest"

import { settingsApplicationService as settings } from "../settings/service"
import { FailoverElector } from "./failover-elector"
import { configureSyncWrites } from "./sync-bridge"
import { ReplicaCoordinator } from "./replica-coordinator"
import { createNodeRuntime } from "~/runtime/node-runtime"
import { resetMainRuntime, setMainRuntime } from "~/runtime/registry"
import { bundleReplicaFixture } from "./replica-sync.integration"

const timeout = { timeout: 8000, interval: 40 }

async function createCluster() {
  const main = fileURLToPath(new URL("../../../", import.meta.url))
  const dir = await mkdtemp(join(main, ".replica-"))
  const outfile = join(dir, "node.mjs")
  const token = randomUUID()
  const headers = { Authorization: "Bearer " + token }
  const children = new Map<string, ChildProcess>()

  async function start(name: string, port = "0"): Promise<string> {
    const child = fork(outfile, [dir, name, port], {
      execArgv: [],
      env: {
        ...process.env,
        DB_TYPE: "sqlite",
        DB_CONN: "",
        SUHUI_BONJOUR: "0",
        SUHUI_PASSWORD: "",
        SUHUI_AUTH_TOKEN: token,
      },
    })
    children.set(name, child)
    const [url] = await once(child, "message", { signal: AbortSignal.timeout(10000) })
    return url
  }
  async function stop(name: string) {
    const child = children.get(name)!
    const closed = once(child, "exit", { signal: AbortSignal.timeout(5000) })
    child.kill("SIGTERM")
    expect(await closed).toEqual([0, null])
    children.delete(name)
  }
  async function api(url: string, path: string, body?: unknown) {
    const response = await fetch(url + path, {
      method: body ? "POST" : "GET",
      headers,
      body: JSON.stringify(body),
    })
    expect(response.status, path).toBe(200)
    return (await response.json()).data
  }
  const status = (url: string) => api(url, "/api/cluster/status")
  const write = (url: string, content: string, id?: string) =>
    api(url, "/api/notes", { entryId: "article", content, id })
  async function writeNotes(url: string, count: number, ids?: string[]) {
    for (let i = 0; i < count; i++) await write(url, url + " / " + i, ids?.[i])
  }
  const notes = async (url: string) =>
    (await api(url, "/api/entries/article/annotations")).notes
      .map((note: { content: string }) => note.content)
      .sort()
  function rows(name: string, query: string) {
    const db = new DatabaseSync(join(dir, name, "suhui.db"), { readOnly: true })
    try {
      return db.prepare(query).all()
    } finally {
      db.close()
    }
  }

  onTestFinished(async () => {
    await Promise.all(
      [...children.values()].map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return
        const closed = once(child, "exit")
        child.kill("SIGKILL")
        await closed
      }),
    )
    await rm(dir, { recursive: true, force: true })
  })
  await bundleReplicaFixture(resolve(main, "../../../server/src/failover-node.fixture.ts"), outfile)
  const p1 = await start("P1")
  const [p2, p3, r4] = await Promise.all([start("P2"), start("P3"), start("R4")])
  const candidates = [p1, p2, p3]
  await Promise.all(
    [...children.values()].map(async (child) => {
      const ready = once(child, "message", { signal: AbortSignal.timeout(5000) })
      child.send(candidates)
      expect((await ready)[0]).toBe("configured")
    }),
  )
  return { p1, p2, p3, r4, start, stop, status, api, write, writeNotes, notes, rows, headers }
}

it("fences P1, hands back a caught-up P2 and never promotes R4 or an isolated candidate", async () => {
  const { p1, p2, p3, r4, start, stop, status, api, write, notes, rows, headers } =
    await createCluster()
  expect((await fetch(p1 + "/api/cluster/status")).status).toBe(401)
  const initial = await status(p1)
  expect(initial).toMatchObject({ role: "hub", failoverEnabled: true })
  const epoch = initial.hubEpoch
  const handover = {
    candidateNodeId: (await status(p2)).nodeId,
    candidateUrl: p2,
    expectedEpoch: epoch,
    lastAppliedSeq: initial.seq,
  }
  expect(
    (
      await fetch(p1 + "/api/replica/handover", {
        method: "POST",
        body: JSON.stringify(handover),
      })
    ).status,
  ).toBe(401)
  expect(
    (
      await fetch(p2 + "/api/replica/handover", {
        method: "POST",
        headers,
        body: JSON.stringify(handover),
      })
    ).status,
  ).toBe(404)
  const wrongEpoch = await fetch(p1 + "/api/replica/handover", {
    method: "POST",
    headers,
    body: JSON.stringify({ ...handover, expectedEpoch: epoch + 1 }),
  })
  expect(wrongEpoch.status).toBe(409)
  expect(await wrongEpoch.json()).toMatchObject({ error: { code: "EPOCH_MISMATCH" } })
  await write(p1, "before")
  const before = (await status(p1)).seq
  expect(before).toBe(initial.seq + 1)
  const stale = await fetch(p1 + "/api/replica/handover", {
    method: "POST",
    headers,
    body: JSON.stringify(handover),
  })
  expect(stale.status).toBe(409)
  expect(await stale.json()).toEqual({ error: "NOT_CAUGHT_UP", currentSeq: before })
  await vi.waitFor(async () => {
    for (const replica of [p2, p3, r4]) {
      expect(await status(replica)).toMatchObject({
        role: "replica",
        clusterServerId: initial.clusterServerId,
        hubUrl: p1,
        seq: before,
        hubEpoch: epoch,
      })
      expect(await notes(replica)).toEqual(["before"])
    }
  }, timeout)

  const offlineAt = Date.now()
  await stop("P1")
  await write(p2, "offline")
  const pending = rows("P2", "SELECT op_id FROM replica_outbox WHERE status='pending'")
  expect(pending).toHaveLength(1)
  expect((await status(p2)).role).toBe("replica")
  await vi.waitFor(async () => {
    expect(await status(p2)).toMatchObject({ role: "hub", hubEpoch: epoch + 1, seq: before + 1 })
  }, timeout)
  expect(Date.now() - offlineAt).toBeGreaterThanOrEqual(400)
  expect(rows("P2", "SELECT op_id FROM replica_outbox")).toEqual([])
  expect(rows("P2", "SELECT op_id FROM applied_sync_ops")).toEqual(pending)
  expect(
    (await api(p2, "/api/replica/changes?afterSeq=" + initial.seq)).changes.map(
      (c: { seq: number }) => c.seq,
    ),
  ).toEqual([before, before + 1])
  await write(p2, "temporary")
  const finalSeq = before + 2
  await vi.waitFor(async () => {
    for (const replica of [p3, r4]) {
      expect(await status(replica)).toMatchObject({
        role: "replica",
        hubEpoch: epoch + 1,
        hubUrl: p2,
        seq: finalSeq,
      })
      expect(await notes(replica)).toEqual(["before", "offline", "temporary"])
    }
  }, timeout)

  expect(await start("P1", new URL(p1).port)).toBe(p1)
  await vi.waitFor(async () => {
    expect(await status(p1)).toMatchObject({ role: "hub", hubEpoch: epoch + 2, seq: finalSeq })
    for (const replica of [p2, p3, r4]) {
      expect(await status(replica)).toMatchObject({
        role: "replica",
        hubEpoch: epoch + 2,
        hubUrl: p1,
        seq: finalSeq,
      })
    }
  }, timeout)
  expect(
    rows("P1", "SELECT hub_epoch,last_applied_seq FROM sync_peer_state WHERE key='replica'"),
  ).toEqual([{ hub_epoch: epoch + 1, last_applied_seq: finalSeq }])
  await write(p1, "returned")
  await vi.waitFor(async () => {
    for (const url of [p1, p2, p3, r4]) {
      expect(await notes(url)).toEqual(["before", "offline", "returned", "temporary"])
      expect((await status(url)).seq).toBe(finalSeq + 1)
    }
  }, timeout)

  await Promise.all([stop("P1"), stop("P2")])
  await delay(1100)
  for (const url of [p3, r4]) {
    expect(await status(url)).toMatchObject({ role: "replica", hubEpoch: epoch + 2 })
  }
  await Promise.all([stop("P3"), stop("R4")])
}, 45_000)

it("elects P3 at 100 ahead of P2 at 98, then hands back only after P2 catches up", async () => {
  const { p1, p2, p3, start, stop, status, notes, rows, writeNotes } = await createCluster()
  await writeNotes(p1, 96)
  await vi.waitFor(async () => expect((await status(p2)).seq).toBe(98), timeout)
  await stop("P2")
  await writeNotes(p1, 2)
  await vi.waitFor(async () => expect((await status(p3)).seq).toBe(100), timeout)
  await stop("P1")
  await start("P2", new URL(p2).port)
  await vi.waitFor(async () => {
    expect(await status(p2)).toMatchObject({ role: "hub", hubEpoch: 3, seq: 100 })
    expect(await status(p3)).toMatchObject({ role: "replica", hubEpoch: 3, hubUrl: p2, seq: 100 })
  }, timeout)
  expect(rows("P3", "SELECT hub_epoch,current_seq FROM sync_peer_state WHERE key='hub'")).toEqual([
    { hub_epoch: 2, current_seq: 100 },
  ])
  expect(await notes(p2)).toEqual(await notes(p3))
  expect(await notes(p2)).toHaveLength(98)
}, 45_000)

it("fences a returning e1 hub on evidence from an e2 replica alone, without redirecting that replica backwards", async () => {
  const { p1, p2, p3, r4, start, stop, status, write, notes, rows } = await createCluster()
  await stop("P1")
  await vi.waitFor(
    async () => expect(await status(p2)).toMatchObject({ role: "hub", hubEpoch: 2 }),
    timeout,
  )
  await write(p2, "only on epoch two")
  await vi.waitFor(async () => {
    for (const url of [p3, r4]) expect(await status(url)).toMatchObject({ hubEpoch: 2, seq: 3 })
  }, timeout)
  await stop("P2")
  await start("P1", new URL(p1).port)
  await vi.waitFor(async () => {
    expect(await status(p1)).toMatchObject({ role: "hub", hubEpoch: 4, seq: 3 })
    for (const url of [p3, r4])
      expect(await status(url)).toMatchObject({ role: "replica", hubEpoch: 4, seq: 3, hubUrl: p1 })
  }, timeout)
  expect(rows("P3", "SELECT hub_epoch,current_seq FROM sync_peer_state WHERE key='hub'")).toEqual([
    { hub_epoch: 3, current_seq: 3 },
  ])
  expect(await notes(p1)).toEqual(["only on epoch two"])
  expect((await status(p1)).epochForks).toEqual([
    { epoch: 2, forkSeq: 2 },
    { epoch: 3, forkSeq: 3 },
    { epoch: 4, forkSeq: 3 },
  ])
}, 45_000)

it("rewinds a pure follower from 100 to 98 before replaying the new hub's 99 through 101", async () => {
  const { p1, p2, p3, r4, start, stop, status, notes, writeNotes, rows } = await createCluster()
  await writeNotes(p1, 96)
  await vi.waitFor(async () => {
    for (const url of [p2, p3]) expect((await status(url)).seq).toBe(98)
  }, timeout)
  await Promise.all([stop("P2"), stop("P3")])
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  await writeNotes(p1, 2, ids)
  await vi.waitFor(async () => expect((await status(r4)).seq).toBe(100), timeout)
  await Promise.all([stop("R4"), stop("P1")])
  await Promise.all([start("P2", new URL(p2).port), start("P3", new URL(p3).port)])
  await vi.waitFor(
    async () => expect(await status(p2)).toMatchObject({ role: "hub", hubEpoch: 2, seq: 98 }),
    timeout,
  )
  await writeNotes(p2, 3, ids)
  await start("R4", new URL(r4).port)
  await vi.waitFor(
    async () => expect(await status(r4)).toMatchObject({ role: "replica", hubEpoch: 2, seq: 101 }),
    timeout,
  )
  expect(await notes(r4)).toEqual(await notes(p2))
  expect(
    rows("R4", "SELECT seq, origin_node_id FROM sync_change_log WHERE seq>98 ORDER BY seq"),
  ).toEqual(rows("P2", "SELECT seq, origin_node_id FROM sync_change_log WHERE seq>98 ORDER BY seq"))
}, 45_000)

it("replays the entire split history for a former hub more than 200 writes past the fork", async () => {
  const { p1, p2, p3, r4, start, stop, status, notes, writeNotes, rows, write } =
    await createCluster()
  await write(p1, "common")
  await vi.waitFor(async () => {
    for (const url of [p2, p3]) expect((await status(url)).seq).toBe(3)
  }, timeout)
  await Promise.all([stop("P2"), stop("P3")])
  const ids = Array.from({ length: 210 }, () => randomUUID())
  await writeNotes(p1, 210, ids)
  await vi.waitFor(async () => expect((await status(r4)).seq).toBe(213), timeout)
  await Promise.all([stop("R4"), stop("P1")])
  await Promise.all([start("P2", new URL(p2).port), start("P3", new URL(p3).port)])
  await vi.waitFor(
    async () => expect(await status(p2)).toMatchObject({ role: "hub", hubEpoch: 2, seq: 3 }),
    timeout,
  )
  await writeNotes(p2, 205, ids)
  await start("P1", new URL(p1).port)
  await vi.waitFor(
    async () => expect(await status(p1)).toMatchObject({ role: "hub", hubEpoch: 3, seq: 208 }),
    timeout,
  )
  expect(await notes(p1)).toContain(p2 + " / 0")
  expect(
    rows("P1", "SELECT seq,origin_node_id FROM sync_change_log WHERE seq>3 ORDER BY seq"),
  ).toEqual(rows("P2", "SELECT seq,origin_node_id FROM sync_change_log WHERE seq>3 ORDER BY seq"))
  // R4 skipped epoch 2. It must use min(3, 208), not the last handover's 208.
  await start("R4", new URL(r4).port)
  await vi.waitFor(
    async () => expect(await status(r4)).toMatchObject({ hubEpoch: 3, seq: 208 }),
    timeout,
  )
  expect(await notes(r4)).toContain(p2 + " / 0")
  expect(
    rows("R4", "SELECT seq,origin_node_id FROM sync_change_log WHERE seq>3 ORDER BY seq"),
  ).toEqual(rows("P1", "SELECT seq,origin_node_id FROM sync_change_log WHERE seq>3 ORDER BY seq"))
}, 45_000)

it("restarts the continuous failure window on the first probe after a sleeping clock jumps", async () => {
  const dir = await mkdtemp(join(fileURLToPath(new URL("../../../", import.meta.url)), ".replica-"))
  const runtime = createNodeRuntime({ dataDir: dir })
  setMainRuntime(runtime)
  const urls = ["https://p1.example.org", "https://p2.example.org"]
  runtime.store.set("replicaSyncConfig", {
    role: "replica",
    nodeId: randomUUID(),
    clusterServerId: randomUUID(),
    failoverEnabled: true,
    hubCandidates: urls,
    hubUrl: urls[0],
  })
  configureSyncWrites()
  vi.stubEnv("SUHUI_AUTH_TOKEN", randomUUID())
  const coordinator = new ReplicaCoordinator()
  const promote = vi.spyOn(coordinator, "promote").mockResolvedValue(undefined)
  const elector = new FailoverElector(coordinator, urls, 400, 100)
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (new URL(url).origin === urls[0]) throw new TypeError("offline")
      return Response.json({
        data: {
          nodeId: settings.getNodeId(),
          clusterServerId: settings.getServerId(),
          role: "replica",
          hubEpoch: 1,
          seq: 98,
          hubUrl: urls[0],
          failoverEnabled: true,
          minAvailableSeq: 0,
          epochForks: [],
        },
      })
    }),
  )
  vi.useFakeTimers()
  try {
    elector.schedule()
    await vi.advanceTimersByTimeAsync(0)
    vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000)
    await vi.advanceTimersByTimeAsync(100)
    expect(promote).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(399)
    expect(promote).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(promote).toHaveBeenCalledExactlyOnceWith(2)
  } finally {
    await elector.stop()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    resetMainRuntime()
    await rm(dir, { recursive: true, force: true })
  }
})
