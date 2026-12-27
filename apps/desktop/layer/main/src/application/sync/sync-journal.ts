import { AsyncLocalStorage } from "node:async_hooks"

import { getMainDB, type MainDb, runInMainTransaction } from "@suhui/database/db.main"
import {
  syncChangeLogTable as log,
  syncPeerStateTable as peers,
} from "@suhui/database/schemas/index"
import { and, asc, eq, gt, like, lte, sql } from "drizzle-orm"

import { settingsApplicationService as settings } from "../settings/service"
import { isReplica, nodeClock } from "./replica-config"
import {
  type Change,
  entityOrder,
  loadRows,
  type Pointer,
  rowKey,
  syncSettings,
  type SyncEntity,
} from "./sync-entities"

const suppressed = new AsyncLocalStorage<boolean>()
export const runWithoutSyncRecording = <T>(fn: () => T) => suppressed.run(true, fn)
export const recordingSuppressed = () => suppressed.getStore() === true

type JournalEvent = { seq: number; hubEpoch: number; originNodeId: string }
type EpochFork = { epoch: number; forkSeq: number }

export class SyncJournalService {
  broadcast?: (event: JournalEvent) => void

  async ensureHubState(db = getMainDB()) {
    const [row] = await db.select().from(peers).where(eq(peers.key, "hub"))
    const clusterServerId = settings.getServerId()
    const nodeId = settings.getNodeId()
    if (row && row.clusterServerId === clusterServerId && row.nodeId === nodeId) return row
    const identity = { updatedAt: Date.now(), clusterServerId, nodeId }
    const [created] = await db
      .insert(peers)
      .values({ key: "hub", ...identity })
      .onConflictDoUpdate({ target: peers.key, set: identity })
      .returning()
    return created!
  }

  // Reserve the whole range with one row lock. The caller publishes only after COMMIT.
  async recordChanges(changes: Pointer[], db: MainDb): Promise<JournalEvent | undefined> {
    if (!changes.length) return
    const clock = nodeClock()
    const [state] = await db
      .insert(peers)
      .values({
        key: "hub",
        updatedAt: Date.now(),
        clusterServerId: settings.getServerId(),
        nodeId: clock.nodeId,
        currentSeq: changes.length,
      })
      .onConflictDoUpdate({
        target: peers.key,
        set: { updatedAt: Date.now(), currentSeq: sql`${peers.currentSeq} + ${changes.length}` },
      })
      .returning()
    const { currentSeq, hubEpoch } = state!
    const now = Date.now()
    for (let i = 0; i < changes.length; i += 200) {
      await db.insert(log).values(
        changes.slice(i, i + 200).map((change, j) => ({
          entity: change.entity,
          entityKey: change.entityKey,
          action: change.action,
          seq: currentSeq - changes.length + i + j + 1,
          createdAt: now,
          originNodeId: change.originNodeId ?? clock.nodeId,
          hlc: change.hlc ?? clock.tick(now),
        })),
      )
    }
    if (Math.floor(currentSeq / 10000) !== Math.floor((currentSeq - changes.length) / 10000))
      await this.compactJournal({ watermark: currentSeq }, db)
    return { seq: currentSeq, hubEpoch, originNodeId: changes.at(-1)!.originNodeId ?? clock.nodeId }
  }

  async readChangesAfter({ afterSeq, limit = 300 }: { afterSeq: number; limit?: number }) {
    const { hubEpoch, currentSeq } = await this.ensureHubState()
    const db = getMainDB()
    const batch = await db
      .select()
      .from(log)
      .where(gt(log.seq, afterSeq))
      .orderBy(asc(log.seq))
      .limit(limit)
    const toSeq = batch.at(-1)?.seq ?? afterSeq
    const groups = new Map<SyncEntity, Map<string, Change>>()
    for (const item of batch) {
      const entity = item.entity as SyncEntity
      let group = groups.get(entity)
      if (!group) {
        group = new Map()
        groups.set(entity, group)
      }
      group.set(item.entityKey, { ...item, entity, row: null })
    }
    const changes: Change[] = []
    for (const entity of entityOrder) {
      const group = groups.get(entity)
      if (!group) continue
      if (entity === "settings") {
        for (const item of group.values()) item.row = syncSettings()
      } else {
        for (const row of await loadRows(db, entity, [...group.keys()])) {
          const item = group.get(rowKey(entity, row))!
          item.row = row
          item.action = row.deletedAt == null ? "upsert" : "delete"
        }
      }
      for (const item of group.values()) {
        if (!item.row) item.action = "delete"
        changes.push(item)
      }
    }
    return { hubEpoch, fromSeq: afterSeq, toSeq, hasMore: toSeq < currentSeq, changes }
  }

  async mirrorPage(
    { changes, fromSeq, toSeq }: { changes: Change[]; fromSeq: number; toSeq: number },
    db: MainDb,
  ) {
    if (!changes.length) return
    await db
      .insert(log)
      .values(
        changes.map(({ seq, entity, entityKey, action, createdAt, originNodeId, hlc }) => ({
          seq,
          entity,
          entityKey,
          action,
          createdAt,
          originNodeId,
          hlc,
        })),
      )
      .onConflictDoUpdate({
        target: log.seq,
        set: {
          entity: sql`excluded.entity`,
          entityKey: sql`excluded.entity_key`,
          action: sql`excluded.action`,
          createdAt: sql`excluded.created_at`,
          originNodeId: sql`excluded.origin_node_id`,
          hlc: sql`excluded.hlc`,
        },
      })
    if (Math.floor(toSeq / 10000) !== Math.floor(fromSeq / 10000))
      await this.compactJournal({ watermark: toSeq }, db)
  }

  async compactJournal(
    { retainCount = 50000, watermark }: { retainCount?: number; watermark?: number } = {},
    db = getMainDB(),
  ) {
    const cutoff =
      watermark !== undefined
        ? watermark - retainCount
        : isReplica()
          ? sql`(SELECT last_applied_seq FROM sync_peer_state WHERE key='replica') - ${retainCount}`
          : sql`(SELECT current_seq FROM sync_peer_state WHERE key='hub') - ${retainCount}`
    await db.delete(log).where(sql`${log.seq} <= ${cutoff}
      AND EXISTS (SELECT 1 FROM sync_change_log newer WHERE newer.entity = ${log.entity}
      AND newer.entity_key = ${log.entityKey} AND newer.seq > ${log.seq})`)
  }

  async saveForks(db: MainDb, forks: EpochFork[]) {
    const clusterServerId = settings.getServerId()
    const nodeId = settings.getNodeId()
    const updatedAt = Date.now()
    await db
      .insert(peers)
      .values(
        forks.map(({ epoch, forkSeq }) => ({
          key: "epoch:" + epoch,
          clusterServerId,
          nodeId,
          updatedAt,
          hubEpoch: epoch,
          currentSeq: forkSeq,
        })),
      )
      .onConflictDoUpdate({
        target: peers.key,
        set: { clusterServerId, nodeId, updatedAt, currentSeq: sql`excluded.current_seq` },
      })
    const cutoff = forks.at(-1)!.epoch - 64
    if (cutoff > 0)
      await db.delete(peers).where(and(like(peers.key, "epoch:%"), lte(peers.hubEpoch, cutoff)))
  }

  async clearHistory(db: MainDb) {
    await db.delete(log)
    await db.delete(peers).where(like(peers.key, "epoch:%"))
  }

  async history(currentSeq: number, hubEpoch: number) {
    const db = getMainDB()
    const [first] = await db.select({ seq: log.seq }).from(log).orderBy(asc(log.seq)).limit(1)
    const epochForks = await db
      .select({ epoch: peers.hubEpoch, forkSeq: peers.currentSeq })
      .from(peers)
      .where(
        and(
          like(peers.key, "epoch:%"),
          eq(peers.clusterServerId, settings.getServerId()),
          lte(peers.hubEpoch, hubEpoch),
        ),
      )
      .orderBy(asc(peers.hubEpoch))
    return { minAvailableSeq: first ? first.seq - 1 : currentSeq, epochForks }
  }

  resumeSeq(
    oldEpoch: number,
    seq: number,
    hub: {
      hubEpoch: number
      seq: number
      minAvailableSeq: number
      epochForks: EpochFork[]
    },
  ) {
    if (hub.hubEpoch < oldEpoch) return null
    if (hub.hubEpoch > oldEpoch) {
      const forks = hub.epochForks.filter(({ epoch }) => epoch > oldEpoch && epoch <= hub.hubEpoch)
      if (!forks.length) return null
      const safeForkSeq = Math.min(...forks.map(({ forkSeq }) => forkSeq))
      seq = Math.min(seq, safeForkSeq)
    }
    return seq >= hub.minAvailableSeq && seq <= hub.seq ? seq : null
  }

  async getHandshakeInfo() {
    const { clusterServerId, nodeId, hubEpoch, currentSeq } = await this.ensureHubState()
    return {
      clusterServerId,
      nodeId,
      hubEpoch,
      currentSeq,
      ...(await this.history(currentSeq, hubEpoch)),
      serverTime: Date.now(),
    }
  }

  async bumpHubEpoch(db?: MainDb, baselineEpoch = 0): Promise<void> {
    if (!db) return runInMainTransaction((tx) => this.bumpHubEpoch(tx, baselineEpoch))
    const { hubEpoch } = await this.ensureHubState(db)
    await db
      .update(peers)
      .set({
        updatedAt: Date.now(),
        hubEpoch: Math.max(hubEpoch, baselineEpoch) + 1,
        currentSeq: 0,
      })
      .where(eq(peers.key, "hub"))
    await this.clearHistory(db)
  }
}

export const syncJournal = new SyncJournalService()
