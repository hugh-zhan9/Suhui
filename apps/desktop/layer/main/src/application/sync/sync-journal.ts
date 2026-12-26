import { AsyncLocalStorage } from "node:async_hooks"

import { getMainDB, type MainDb, runInMainTransaction } from "@suhui/database/db.main"
import {
  syncChangeLogTable as log,
  syncPeerStateTable as peers,
} from "@suhui/database/schemas/index"
import { asc, eq, gt, sql } from "drizzle-orm"

import { settingsApplicationService as settings } from "../settings/service"
import { nodeClock } from "./replica-config"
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
      await this.compactJournal({}, db)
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

  async compactJournal({ retainCount = 50000 } = {}, db = getMainDB()) {
    await db.delete(log)
      .where(sql`${log.seq} <= (SELECT current_seq FROM sync_peer_state WHERE key='hub') - ${retainCount}
      AND EXISTS (SELECT 1 FROM sync_change_log newer WHERE newer.entity = ${log.entity}
      AND newer.entity_key = ${log.entityKey} AND newer.seq > ${log.seq})`)
  }

  async getHandshakeInfo() {
    const { clusterServerId, nodeId, hubEpoch, currentSeq } = await this.ensureHubState()
    const [first] = await getMainDB()
      .select({ seq: log.seq })
      .from(log)
      .orderBy(asc(log.seq))
      .limit(1)
    return {
      clusterServerId,
      nodeId,
      hubEpoch,
      currentSeq,
      minAvailableSeq: first ? first.seq - 1 : currentSeq,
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
    await db.delete(log)
  }
}

export const syncJournal = new SyncJournalService()
