import { setTimeout as delay } from "node:timers/promises"

import { getMainDB, type MainDb, runInMainTransaction } from "@suhui/database/db.main"
import {
  replicaOutboxTable as outbox,
  syncChangeLogTable as log,
  syncPeerStateTable as peers,
  vocabContextsTable as contexts,
  vocabItemsTable as words,
} from "@suhui/database/schemas/index"
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm"

import { store } from "~/lib/store"
import { DBManager } from "~/manager/db"
import { getStaticToken } from "~/remote/auth"
import { getMainRuntime } from "~/runtime/registry"

import { settingsApplicationService } from "../settings/service"
import { FailoverElector } from "./failover-elector"
import { activeRole, isReplica, nodeClock } from "./replica-config"
import { replicaPushApplier, ReplicaRequestError, type PushResult } from "./replica-push-applier"
import { changeSyncRole, configureSyncWrites, opEntity } from "./sync-bridge"
import {
  applySettings,
  entityOrder,
  keyCondition,
  type Pointer,
  putRow,
  type SyncSettings,
  syncTable,
} from "./sync-entities"
import { notifySyncChanges } from "./sync-events"
import { runWithoutSyncRecording, syncJournal, type SyncJournalService } from "./sync-journal"

type Handshake = Awaited<ReturnType<SyncJournalService["getHandshakeInfo"]>>
type Page = Awaited<ReturnType<SyncJournalService["readChangesAfter"]>>
const offline = "主机 A 当前离线，暂无法拉取新内容，已缓存内容可正常阅读与标注"
const pollInterval = 30_000
const retryDelay = (n: number) => Math.min(60_000, 2000 * 2 ** n)
const replica = () => eq(peers.key, "replica")
const replicaAt = (clusterServerId: string, epoch: number, seq: number) =>
  and(
    replica(),
    eq(peers.clusterServerId, clusterServerId),
    eq(peers.hubEpoch, epoch),
    eq(peers.lastAppliedSeq, seq),
  )
const peer = async (db = getMainDB()) => (await db.select().from(peers).where(replica()))[0]
const pendingBatch = (db: MainDb) =>
  db
    .select()
    .from(outbox)
    .where(eq(outbox.status, "pending"))
    .orderBy(asc(outbox.createdAt), asc(outbox.hlc))
    .limit(100)
const pushOps = (batch: (typeof outbox.$inferSelect)[]) =>
  batch.map(({ opId, opType, entityKey, payloadJson, hlc, baseUpdatedAt }) => ({
    opId,
    opType,
    entityKey,
    payload: JSON.parse(payloadJson),
    hlc,
    baseUpdatedAt,
  }))

export class HubOfflineError extends Error {
  constructor(cause?: unknown) {
    super(offline, { cause })
  }
}

export function hubAddress(url?: string | null) {
  if (!url) throw new HubOfflineError()
  const parsed = new URL(url)
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw new Error("主机地址无效")
  return parsed.href.replace(/\/$/, "")
}

export function hubCandidates(urls: string[]) {
  return [...new Set(urls.map((url) => hubAddress(url.trim())))]
}

async function request<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  url = store.get("replicaSyncConfig")?.hubUrl,
  token = getStaticToken(),
): Promise<T> {
  const address = hubAddress(url)
  const timeout = AbortSignal.timeout(
    path.includes("/translation") || path.includes("/feeds/") ? 300000 : 30000,
  )
  let response
  try {
    response = await fetch(address + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      redirect: "error",
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new HubOfflineError(error)
  }
  if (response.status === 409 && path.startsWith("/api/replica/"))
    throw new Error("RESYNC_REQUIRED")
  if (!response.ok) throw new Error("主机 A 请求失败 (HTTP " + response.status + ")")
  return (await response.json()).data
}

export class ReplicaCoordinator {
  private elector?: FailoverElector
  private resume?: NodeJS.Immediate
  private controller?: AbortController
  private poll?: NodeJS.Timeout
  private flush?: NodeJS.Timeout
  private stream?: Promise<void>
  private work = Promise.resolve()
  private paused = false
  private resync = false
  private connected = false
  private pullQueued = false
  private lastPullAt: number | null = null
  private pendingPulls = 0
  private lastError: string | null = null

  get isCatchingUp() {
    return (
      isReplica() &&
      (!this.connected ||
        this.pendingPulls > 0 ||
        this.lastError !== null ||
        this.lastPullAt === null ||
        Date.now() - this.lastPullAt > pollInterval)
    )
  }

  async getReplicaLagMs() {
    const lastSyncedAt = (await peer())?.lastSyncedAt
    return lastSyncedAt == null ? null : Math.max(0, Date.now() - lastSyncedAt)
  }

  start(checkIntervalMs?: number) {
    const config = store.get("replicaSyncConfig")
    if (
      config?.role !== "standalone" &&
      config?.failoverEnabled &&
      config.hubCandidates?.length &&
      !this.elector
    ) {
      this.elector = new FailoverElector(
        this,
        hubCandidates(config.hubCandidates),
        config.failoverTimeoutMs,
        checkIntervalMs,
      )
      this.elector.schedule()
    }
    if (config?.role === "hub" || config?.role === "replica") {
      DBManager.registerCutoverParticipant("replica", {
        quiesce: () => this.pause(),
        resume: () => {
          this.resume = setImmediate(() => this.start(checkIntervalMs))
        },
      })
    }
    this.activateRole()
  }

  private activateRole() {
    this.lastError = null
    configureSyncWrites(() => this.scheduleFlush())
    this.paused = false
    if (!isReplica() || this.controller) return
    this.resync = false
    this.pullQueued = false
    this.lastPullAt = null
    if (!store.get("replicaSyncConfig")?.hubUrl) return
    this.controller = new AbortController()
    this.poll = setInterval(() => this.background(), pollInterval)
    this.poll.unref()
    this.stream = this.listen(this.controller.signal)
    this.background()
  }

  private async pause() {
    clearImmediate(this.resume)
    await this.elector?.stop()
    this.elector = undefined
    await changeSyncRole(() => this.stopReplica())
  }

  private async stopReplica() {
    this.paused = true
    clearInterval(this.poll)
    clearTimeout(this.flush)
    this.controller?.abort()
    await Promise.all([this.stream, this.work])
    this.controller = undefined
  }

  async stop() {
    DBManager.unregisterCutoverParticipant("replica")
    await this.pause()
  }

  get hubUrl() {
    return store.get("replicaSyncConfig")?.hubUrl ?? null
  }

  get requiresResync() {
    return this.resync
  }

  private follow(hubUrl: string | null) {
    store.set("replicaSyncConfig", { ...store.get("replicaSyncConfig"), role: "replica", hubUrl })
    this.activateRole()
  }

  async redirect(url: string) {
    await changeSyncRole(async () => {
      if (!isReplica()) return
      await this.stopReplica()
      this.follow(url)
    })
  }

  async demote(
    url: string | null,
    target:
      | { expectedEpoch: number; lastAppliedSeq: number }
      | { hubEpoch: number; higherPriority: boolean },
  ) {
    return changeSyncRole(async () => {
      const result = await DBManager.runTrackedOperation(() =>
        runInMainTransaction(async (tx) => {
          if (activeRole !== "hub" || this.paused) throw new ReplicaRequestError(404, "NOT_A_HUB")
          const { hubEpoch, currentSeq, clusterServerId, nodeId } =
            await syncJournal.ensureHubState(tx)
          // Fencing stops hub writes immediately. Keep the old cursor until
          // pull validates the new hub's forks, even if no hub is online yet.
          let newEpoch = hubEpoch
          if ("expectedEpoch" in target) {
            if (hubEpoch !== target.expectedEpoch)
              throw new ReplicaRequestError(409, "EPOCH_MISMATCH")
            if (currentSeq !== target.lastAppliedSeq) return { error: "NOT_CAUGHT_UP", currentSeq }
            newEpoch = hubEpoch + 1
            await syncJournal.saveForks(tx, [{ epoch: newEpoch, forkSeq: currentSeq }])
          } else {
            if (
              target.hubEpoch < hubEpoch ||
              (target.hubEpoch === hubEpoch && !target.higherPriority)
            )
              return
          }
          const now = Date.now()
          const state = {
            clusterServerId,
            nodeId,
            hubEpoch: newEpoch,
            lastAppliedSeq: currentSeq,
            lastSyncedAt: now,
            lastError: null,
            updatedAt: now,
          }
          await tx
            .insert(peers)
            .values({ key: "replica", ...state })
            .onConflictDoUpdate({ target: peers.key, set: state })
          return { newEpoch, finalSeq: currentSeq, clusterServerId }
        }),
      )
      if (result && "newEpoch" in result) this.follow(url)
      return result
    })
  }

  async promote(newEpoch: number, handover?: { seq: number; request: () => Promise<boolean> }) {
    await changeSyncRole(async () => {
      if (!isReplica() || this.resync) return
      const nodeId = settingsApplicationService.getNodeId()
      const clusterServerId = settingsApplicationService.getServerId()
      if (handover) {
        if (!this.connected || this.pendingPulls) return
        const status = await this.getStatus()
        if (
          status.pendingCount ||
          status.lastAppliedSeq !== handover.seq ||
          status.hubEpoch !== newEpoch - 1 ||
          !(await handover.request())
        )
          return
      }
      await this.stopReplica()
      try {
        const event = await DBManager.runTrackedOperation(() =>
          runInMainTransaction(async (tx) => {
            const state = await peer(tx)
            if (!state || state.clusterServerId !== clusterServerId)
              throw new Error("RESYNC_REQUIRED")
            const hubEpoch = Math.max(state.hubEpoch + 1, newEpoch)
            const currentSeq = handover?.seq ?? state.lastAppliedSeq
            await syncJournal.saveForks(tx, [{ epoch: hubEpoch, forkSeq: currentSeq }])
            const hub = { clusterServerId, nodeId, hubEpoch, currentSeq, updatedAt: Date.now() }
            await tx
              .insert(peers)
              .values({ key: "hub", ...hub })
              .onConflictDoUpdate({ target: peers.key, set: hub })
            const changes: Pointer[] = []
            while (!handover) {
              const batch = await pendingBatch(tx)
              if (!batch.length) break
              await replicaPushApplier.apply(
                { originNodeId: nodeId, clusterServerId, hubEpoch, ops: pushOps(batch) },
                { db: tx, changes },
              )
              await tx.delete(outbox).where(
                inArray(
                  outbox.opId,
                  batch.map((row) => row.opId),
                ),
              )
            }
            return changes.length
              ? (await syncJournal.recordChanges(changes, tx))!
              : { seq: currentSeq, hubEpoch, originNodeId: nodeId }
          }),
        )
        store.set("replicaSyncConfig", {
          ...store.get("replicaSyncConfig"),
          role: "hub",
          hubUrl: null,
        })
        this.activateRole()
        syncJournal.broadcast?.(event)
      } finally {
        if (isReplica()) this.activateRole()
      }
    })
  }

  async clusterStatus() {
    const role = activeRole
    const clusterServerId = settingsApplicationService.getServerId()
    const nodeId = settingsApplicationService.getNodeId()
    const hub = role === "hub" ? await syncJournal.getHandshakeInfo() : undefined
    const state = role === "replica" ? await peer() : undefined
    const seq = hub?.currentSeq ?? state?.lastAppliedSeq ?? 0
    const history =
      hub ??
      (state
        ? await syncJournal.history(seq, state.hubEpoch)
        : { minAvailableSeq: 0, epochForks: [] })
    return {
      clusterServerId,
      nodeId,
      role,
      hubEpoch: hub?.hubEpoch ?? state?.hubEpoch ?? 0,
      seq,
      minAvailableSeq: history.minAvailableSeq,
      epochForks: history.epochForks,
      hubUrl: this.hubUrl,
      failoverEnabled: store.get("replicaSyncConfig")?.failoverEnabled ?? false,
    }
  }

  async getStatus() {
    const config = store.get("replicaSyncConfig")
    const state = isReplica()
      ? await peer()
      : config?.role === "hub"
        ? await syncJournal.ensureHubState()
        : undefined
    const [count] = isReplica()
      ? await getMainDB()
          .select({ pending: sql<number>`count(*)`.mapWith(Number) })
          .from(outbox)
          .where(eq(outbox.status, "pending"))
      : []
    return {
      role: config?.role ?? "standalone",
      enabled: config?.role === "hub" || isReplica(),
      hubUrl: config?.hubUrl,
      failoverEnabled: config?.failoverEnabled ?? false,
      hubCandidates: hubCandidates(config?.hubCandidates ?? []),
      hasAuthToken: !!getStaticToken(),
      clusterServerId: settingsApplicationService.getServerId(),
      nodeId: settingsApplicationService.getNodeId(),
      pendingCount: count?.pending ?? 0,
      connected: this.connected,
      hubEpoch: state?.hubEpoch,
      currentSeq: state?.currentSeq,
      lastAppliedSeq: state?.lastAppliedSeq,
      lastSyncedAt: state?.lastSyncedAt,
      lastError: this.lastError ?? state?.lastError ?? null,
    }
  }

  testConnection(input: { hubUrl: string; authToken?: string | null; useSavedToken?: boolean }) {
    return request<Handshake>(
      "/api/replica/handshake",
      undefined,
      undefined,
      input.hubUrl,
      input.authToken?.trim() || (input.useSavedToken ? getStaticToken() : ""),
    )
  }

  private scheduleFlush(ms = 250) {
    if (!this.controller || this.paused || this.resync) return
    clearTimeout(this.flush)
    this.flush = setTimeout(() => this.background(), ms)
    this.flush.unref()
  }

  private background(pullOnly = false) {
    if (this.paused || this.resync) return
    if (pullOnly && this.pullQueued) return
    if (pullOnly) this.pullQueued = true
    void (pullOnly ? this.pullChanges() : this.syncNow()).catch((error) => {
      if (!this.paused) getMainRuntime().logger.warn("[sync]", error.message)
    })
  }

  private enqueue(task: () => Promise<void>, pull = false) {
    if (pull) this.pendingPulls++
    const run = this.work.then(async () => {
      if (!isReplica() || this.paused) return
      if (this.resync) throw new Error("RESYNC_REQUIRED")
      try {
        await DBManager.runTrackedOperation(task)
        this.lastError = null
      } catch (error) {
        if (this.paused) throw error
        const lastError = error instanceof Error ? error.message : String(error)
        this.lastError = lastError
        this.resync = lastError === "RESYNC_REQUIRED"
        if (error instanceof HubOfflineError) this.elector?.schedule()
        if (this.resync) this.controller?.abort()
        await getMainDB().update(peers).set({ lastError, updatedAt: Date.now() }).where(replica())
        throw error
      }
    })
    this.work = run.then(
      () => {},
      () => {},
    )
    return pull
      ? run.finally(() => {
          this.pendingPulls--
        })
      : run
  }

  syncNow() {
    return this.enqueue(async () => {
      await this.pull()
      await this.push()
    }, true)
  }
  pushPendingOutbox() {
    return this.enqueue(() => this.push())
  }
  pullChanges() {
    return this.enqueue(() => {
      this.pullQueued = false
      return this.pull()
    }, true)
  }

  private async push() {
    const db = getMainDB()
    while (!this.paused) {
      const batch = await pendingBatch(db)
      if (!batch.length) return
      const wait = batch[0]!.nextRetryAt - Date.now()
      if (wait > 0) {
        this.scheduleFlush(wait)
        return
      }
      const state = await peer()
      if (!state || state.clusterServerId !== settingsApplicationService.getServerId())
        throw new Error("RESYNC_REQUIRED")
      const ops = pushOps(batch)
      let results: PushResult[]
      try {
        const data = await request<{ results: PushResult[] }>(
          "/api/replica/push",
          {
            originNodeId: settingsApplicationService.getNodeId(),
            clusterServerId: state.clusterServerId,
            hubEpoch: state.hubEpoch,
            ops,
          },
          this.controller?.signal,
        )
        results = data.results
        if (
          results.length !== ops.length ||
          results.some(
            (r, i) =>
              r.opId !== ops[i]!.opId ||
              !["applied", "duplicate", "conflict_copied", "stale"].includes(r.status),
          )
        )
          throw new Error("Invalid replica acknowledgement")
      } catch (error) {
        if (this.paused || (error instanceof Error && error.message === "RESYNC_REQUIRED"))
          throw error
        const ms = retryDelay(Math.max(...batch.map((row) => row.retryCount)))
        await db
          .update(outbox)
          .set({
            retryCount: sql`${outbox.retryCount}+1`,
            nextRetryAt: Date.now() + ms,
            updatedAt: Date.now(),
            lastError: String(error),
          })
          .where(
            inArray(
              outbox.opId,
              batch.map((row) => row.opId),
            ),
          )
        this.scheduleFlush(ms)
        throw error
      }
      await runWithoutSyncRecording(() =>
        runInMainTransaction(async (tx) => {
          for (const [i, op] of ops.entries()) {
            const { canonicalId } = results[i]!
            if (!canonicalId || !op.opType.startsWith("vocab.") || canonicalId === op.entityKey)
              continue
            await tx
              .update(contexts)
              .set({ vocabId: canonicalId })
              .where(eq(contexts.vocabId, op.entityKey))
            await tx.update(words).set({ id: canonicalId }).where(eq(words.id, op.entityKey))
          }
          await tx.delete(outbox).where(
            inArray(
              outbox.opId,
              batch.map((row) => row.opId),
            ),
          )
        }),
      )
      if (batch.length < 100) return
    }
  }

  private async pull() {
    const state = await peer()
    if (!state) throw new Error("RESYNC_REQUIRED")
    const hub = await request<Handshake>(
      "/api/replica/handshake",
      undefined,
      this.controller?.signal,
    )
    const { clusterServerId, epochForks } = hub
    if (
      clusterServerId !== settingsApplicationService.getServerId() ||
      clusterServerId !== state.clusterServerId
    )
      throw new Error("RESYNC_REQUIRED")
    if (hub.hubEpoch < state.hubEpoch) throw new Error("STALE_HUB_EPOCH")
    const cursor = syncJournal.resumeSeq(state.hubEpoch, state.lastAppliedSeq, {
      ...hub,
      seq: hub.currentSeq,
    })
    if (cursor === null) throw new Error("RESYNC_REQUIRED")
    if (cursor < state.lastAppliedSeq) {
      await runInMainTransaction(async (tx) => {
        const changed = await tx
          .update(peers)
          .set({ lastAppliedSeq: cursor, updatedAt: Date.now() })
          .where(replicaAt(clusterServerId, state.hubEpoch, state.lastAppliedSeq))
          .returning({ key: peers.key })
        if (!changed.length) throw new Error("RESYNC_REQUIRED")
        await tx.delete(log).where(gt(log.seq, cursor))
      })
    }
    let after = cursor
    while (!this.paused) {
      const page = await request<Page>(
        "/api/replica/changes?afterSeq=" + after + "&limit=300",
        undefined,
        this.controller?.signal,
      )
      if (
        page.hubEpoch !== hub.hubEpoch ||
        page.fromSeq !== after ||
        !Number.isSafeInteger(page.toSeq) ||
        page.toSeq < after ||
        (page.hasMore && page.toSeq === after)
      )
        throw new Error("RESYNC_REQUIRED")
      await this.applyPage(page, state.hubEpoch, clusterServerId, epochForks)
      state.hubEpoch = hub.hubEpoch
      if (!page.hasMore) {
        this.lastPullAt = Date.now()
        return
      }
      after = page.toSeq
    }
  }

  private async applyPage(
    page: Page,
    previousEpoch: number,
    clusterServerId: string,
    epochForks: Handshake["epochForks"],
  ) {
    const settings: SyncSettings = {}
    const clock = nodeClock()
    const sorted = page.changes.sort(
      (a, b) => entityOrder.indexOf(a.entity) - entityOrder.indexOf(b.entity),
    )
    await runWithoutSyncRecording(() =>
      runInMainTransaction(async (tx) => {
        const pending = sorted.length
          ? await tx
              .select({ type: outbox.opType, key: outbox.entityKey })
              .from(outbox)
              .where(
                and(
                  eq(outbox.status, "pending"),
                  inArray(
                    outbox.entityKey,
                    sorted.map((c) => c.entityKey),
                  ),
                ),
              )
          : []
        const protectedKeys = new Map<string, Set<string>>()
        for (const op of pending) {
          const key = opEntity(op.type) + ":" + op.key
          const types = protectedKeys.get(key) ?? new Set<string>()
          types.add(op.type)
          protectedKeys.set(key, types)
        }
        const now = Date.now()
        for (const change of sorted) {
          const { entity, entityKey: key, row } = change
          clock.receive(change.hlc)
          const protectedRow = protectedKeys.get(entity + ":" + key)
          if (protectedRow && entity !== "entries") continue
          if (entity === "settings") {
            Object.assign(settings, row)
            continue
          }
          if (!row) {
            if (!protectedRow) await tx.delete(syncTable(entity)).where(keyCondition(entity, key))
            continue
          }
          if (entity === "entries") row.localSyncedAt = now
          if (entity === "vocab_items") {
            const [same] = await tx
              .select({ id: words.id, pending: outbox.opId })
              .from(words)
              .leftJoin(
                outbox,
                and(
                  eq(outbox.entityKey, words.id),
                  eq(outbox.status, "pending"),
                  inArray(outbox.opType, ["vocab.upsert", "vocab.review", "vocab.delete"]),
                ),
              )
              .where(and(eq(words.lang, String(row.lang)), eq(words.lemma, String(row.lemma))))
              .limit(1)
            if (same?.pending) continue
            if (same && same.id !== key) {
              await tx.update(contexts).set({ vocabId: key }).where(eq(contexts.vocabId, same.id))
              await tx.update(words).set({ id: key }).where(eq(words.id, same.id))
            }
          }
          await putRow(tx, entity, row, protectedRow)
        }
        await syncJournal.mirrorPage(page, tx)
        if (previousEpoch < page.hubEpoch) await syncJournal.saveForks(tx, epochForks)
        const changed = await tx
          .update(peers)
          .set({
            hubEpoch: page.hubEpoch,
            lastAppliedSeq: page.toSeq,
            lastSyncedAt: now,
            lastError: null,
            updatedAt: now,
          })
          .where(replicaAt(clusterServerId, previousEpoch, page.fromSeq))
          .returning({ key: peers.key })
        if (!changed.length) throw new Error("RESYNC_REQUIRED")
      }),
    )
    applySettings(settings)
    await notifySyncChanges(sorted)
  }

  async proxy<T>(path: string, body: unknown = {}): Promise<T> {
    if (this.resync) throw new Error("RESYNC_REQUIRED")
    if (this.paused) throw new Error("数据库维护中，请稍后重试")
    return DBManager.runTrackedOperation(async () => {
      const data = await request<T>(path, body, this.controller?.signal).catch((error) => {
        if (error instanceof HubOfflineError) this.elector?.schedule()
        throw error
      })
      await this.pullChanges()
      return data
    })
  }

  private async listen(signal: AbortSignal) {
    let failures = 0
    while (!signal.aborted) {
      try {
        const token = getStaticToken()
        const ticket = token
          ? await request<{ ticket: string }>("/api/auth/sse-ticket", {}, signal)
          : null
        const response = await fetch(
          hubAddress(store.get("replicaSyncConfig")?.hubUrl) +
            "/events" +
            (ticket ? "?ticket=" + encodeURIComponent(ticket.ticket) : ""),
          { signal, redirect: "error" },
        )
        if (!response.ok || !response.body) throw new Error("SSE HTTP " + response.status)
        this.connected = true
        failures = 0
        const decoder = new TextDecoder()
        let buffer = ""
        const reader = response.body.getReader()
        while (!signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const events = buffer.split(/\r?\n\r?\n/)
          buffer = events.pop()!
          if (events.some((event) => /^event:\s*(replica\.changed|ready)\s*$/m.test(event)))
            this.background(true)
        }
      } catch (error) {
        if (!signal.aborted) getMainRuntime().logger.warn("[sync] SSE disconnected", String(error))
      } finally {
        this.connected = false
      }
      if (!signal.aborted) {
        this.elector?.schedule()
        try {
          await delay(retryDelay(failures++), undefined, { signal })
        } catch (error) {
          if (!signal.aborted) throw error
        }
      }
    }
  }
}

export const replicaCoordinator = new ReplicaCoordinator()
