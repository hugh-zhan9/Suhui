import { randomUUID } from "node:crypto"

import type { MainDb } from "@suhui/database/db.main"
import {
  appliedSyncOpsTable,
  entriesTable,
  syncChangeLogTable as log,
  vocabItemsTable as words,
} from "@suhui/database/schemas/index"
import type { VocabReviewRating } from "@suhui/shared/vocab"
import { and, desc, eq, or } from "drizzle-orm"

import { store } from "~/lib/store"

import { mergeFeedReadability, settingsApplicationService } from "../settings/service"
import { computeTranslationSourceHash } from "../translation/source-hash"
import { vocabApplicationService } from "../vocab/service"
import { activeRole, compareHlc, nodeClock } from "./replica-config"
import { opEntity, type ReplicaPushOp, syncTransaction } from "./sync-bridge"
import {
  applySettings,
  mergeGlossaryPatch,
  type GlossaryPatch,
  keyCondition,
  loadRows,
  type Pointer,
  putRow,
  rowKey,
  type SyncRow,
  type SyncSettings,
  syncTable,
} from "./sync-entities"
import { notifySyncChanges } from "./sync-events"
import { runWithoutSyncRecording, syncJournal } from "./sync-journal"

export type PushBatch = {
  originNodeId: string
  clusterServerId: string
  hubEpoch: number
  ops: ReplicaPushOp[]
}
export type PushResult = {
  opId: string
  status: "applied" | "conflict_copied" | "duplicate" | "stale"
  canonicalId?: string
  conflictNoteId?: string
  latestSeq: number
}

export class ReplicaRequestError extends Error {
  constructor(
    readonly statusCode = 400,
    readonly code = "INVALID_REPLICA_OPERATION",
  ) {
    super(code)
  }
}

const version = (row: SyncRow) => {
  const time = row.updatedAt ?? row.appliedAt ?? row.createdAt ?? 0
  return Math.max(
    Number(row.deletedAt ?? 0),
    typeof time === "string" ? Date.parse(time) : Number(time),
  )
}

async function resolveWord(db: MainDb, id: string, payload: SyncRow) {
  const [item] = await db
    .select()
    .from(words)
    .where(
      or(
        eq(words.id, id),
        and(eq(words.lang, String(payload.lang)), eq(words.lemma, String(payload.lemma))),
      ),
    )
  return item
}

export class ReplicaPushApplier {
  async apply(input: PushBatch, local?: { db: MainDb; changes: Pointer[] }) {
    if (
      !input?.originNodeId ||
      typeof input.originNodeId !== "string" ||
      !Array.isArray(input.ops) ||
      input.ops.length > 200
    )
      throw new ReplicaRequestError()
    const changes: Pointer[] = local?.changes ?? []
    const settings: SyncSettings = {}
    const results: PushResult[] = []
    const applyBatch = async (db: MainDb) => {
      if (!local && activeRole !== "hub") throw new ReplicaRequestError(404, "NOT_A_HUB")
      const state = await syncJournal.ensureHubState(db)
      if (state.clusterServerId !== input.clusterServerId || state.hubEpoch !== input.hubEpoch)
        throw new ReplicaRequestError(409, "RESYNC_REQUIRED")
      const clock = nodeClock()
      for (const op of input.ops) {
        if (
          typeof op?.opType !== "string" ||
          !op?.opId ||
          typeof op.opId !== "string" ||
          !op.entityKey ||
          typeof op.entityKey !== "string" ||
          !op.payload ||
          typeof op.payload !== "object" ||
          Array.isArray(op.payload) ||
          !/^\d{13}-\d{4}-.+$/.test(op.hlc)
        )
          throw new ReplicaRequestError()
        const [inserted] = await db
          .insert(appliedSyncOpsTable)
          .values({ opId: op.opId, appliedAt: Date.now() })
          .onConflictDoNothing()
          .returning()
        const result: PushResult = {
          opId: op.opId,
          status: inserted ? "applied" : "duplicate",
          latestSeq: state.currentSeq,
        }
        results.push(result)
        if (!inserted) {
          if (op.opType.startsWith("vocab."))
            result.canonicalId = (await resolveWord(db, op.entityKey, op.payload))?.id
          continue
        }
        clock.receive(op.hlc)
        const start = changes.length
        if (local) {
          // The outbox and its mutation committed together. Publish the live
          // row without applying a review or creating a conflict copy twice.
          changes.push({
            entity: opEntity(op.opType),
            entityKey: op.entityKey,
            action:
              op.opType.endsWith(".delete") || op.payload.deletedAt != null || op.payload.removed
                ? "delete"
                : "upsert",
          })
        } else await this.applyOp(db, op, result, changes, settings)
        for (const change of changes.slice(start)) {
          change.originNodeId = input.originNodeId
          change.hlc ??= op.hlc
        }
        result.latestSeq += changes.length
      }
    }
    if (local) {
      await applyBatch(local.db)
      return { results }
    }
    const event = await runWithoutSyncRecording(() =>
      syncTransaction(async (db) => {
        await applyBatch(db)
        return syncJournal.recordChanges(changes, db)
      }),
    )
    applySettings(settings)
    if (event) syncJournal.broadcast?.(event)
    await notifySyncChanges(changes)
    return { results }
  }

  private async applyOp(
    db: MainDb,
    op: ReplicaPushOp,
    result: PushResult,
    changes: Pointer[],
    settings: SyncSettings,
  ) {
    const { opType: type, payload, entityKey: key } = op
    let entity
    try {
      entity = opEntity(type)
    } catch {
      throw new ReplicaRequestError()
    }
    const point: Pointer = { entity, entityKey: key, action: "upsert" }
    // Even a losing write needs the authoritative pointer if the replica advanced
    // over the original change while protecting its pending local edit.
    changes.push(point)
    if (entity === "settings") {
      if (key !== "main") throw new ReplicaRequestError()
      if (payload.rsshubCustomUrl !== undefined)
        settings.rsshubCustomUrl = payload.rsshubCustomUrl as string | null
      if (payload.translationGlossary !== undefined) {
        const patch = payload.translationGlossary as GlossaryPatch
        if (
          !patch ||
          typeof patch !== "object" ||
          !(
            ("upsert" in patch && typeof patch.upsert?.id === "string" && patch.upsert.id) ||
            ("deleteId" in patch && typeof patch.deleteId === "string" && patch.deleteId) ||
            ("resetPresets" in patch && patch.resetPresets === true)
          )
        )
          throw new ReplicaRequestError()
        settings.translationGlossary = mergeGlossaryPatch(
          settings.translationGlossary ?? store.get("translationGlossary"),
          patch,
        )
      }
      if (payload.feedReadability !== undefined) {
        const patch = payload.feedReadability
        if (typeof patch !== "object" || Array.isArray(patch)) throw new ReplicaRequestError()
        settings.feedReadability = mergeFeedReadability(
          settings.feedReadability ?? settingsApplicationService.getFeedReadability(),
          patch as Record<string, boolean | null> | null,
        )
      }
      return
    }
    const row = { ...payload }
    if (entity === "entry_notes" || entity === "entry_highlights")
      point.entryId = String(row.entryId)
    if (entity === "entries") {
      const [current] = await db
        .select({
          readUpdatedAt: entriesTable.readUpdatedAt,
          readabilityUpdatedAt: entriesTable.readabilityUpdatedAt,
          deletedAt: entriesTable.deletedAt,
        })
        .from(entriesTable)
        .where(eq(entriesTable.id, key))
      if (!current || current.deletedAt != null) {
        result.status = "stale"
        return
      }
      if (type === "entry.read") {
        if (typeof row.read !== "boolean" || !Number.isSafeInteger(row.readUpdatedAt))
          throw new ReplicaRequestError()
        const time = Number(row.readUpdatedAt)
        if (time <= (current.readUpdatedAt ?? 0)) {
          const previous = changes
            .slice(0, -1)
            .reverse()
            .find((change) => change.entity === "entries" && change.entityKey === key)
          const last =
            previous ??
            (
              await db
                .select({ hlc: log.hlc })
                .from(log)
                .where(and(eq(log.entity, "entries"), eq(log.entityKey, key)))
                .orderBy(desc(log.seq))
                .limit(1)
            )[0]
          if (
            time < (current.readUpdatedAt ?? 0) ||
            (last?.hlc && compareHlc(op.hlc, last.hlc) <= 0)
          ) {
            point.hlc = last?.hlc
            result.status = "stale"
            return
          }
        }
        await db
          .update(entriesTable)
          .set({ read: row.read, readUpdatedAt: time })
          .where(eq(entriesTable.id, key))
      } else if (type === "entry.readability") {
        if (
          typeof row.readabilityContent !== "string" ||
          !row.readabilityContent.trim() ||
          !(Number(row.readabilityUpdatedAt) > (current.readabilityUpdatedAt ?? 0))
        ) {
          result.status = "stale"
          return
        }
        await db
          .update(entriesTable)
          .set({
            readabilityContent: row.readabilityContent,
            readabilityUpdatedAt: Number(row.readabilityUpdatedAt),
          })
          .where(eq(entriesTable.id, key))
      } else {
        if (!Number.isSafeInteger(row.deletedAt)) throw new ReplicaRequestError()
        await db
          .update(entriesTable)
          .set({ deletedAt: Number(row.deletedAt) })
          .where(eq(entriesTable.id, key))
        point.action = "delete"
      }
      return
    }
    let existingWord: typeof words.$inferSelect | undefined
    if (entity === "vocab_items" || entity === "vocab_contexts") {
      const id = entity === "vocab_items" ? key : String(row.vocabId)
      const word = await resolveWord(db, id, row)
      const canonicalId = word?.id ?? id
      result.canonicalId = canonicalId
      if (entity === "vocab_items") {
        existingWord = word
        point.entityKey = canonicalId
        if (type === "vocab.review") {
          if (
            !Number.isSafeInteger(row.reviewedAt) ||
            !["again", "hard", "good", "easy"].includes(String(row.rating)) ||
            !word
          )
            throw new ReplicaRequestError()
          if (word.deletedAt != null) {
            result.status = "stale"
            return
          }
          await vocabApplicationService.review(canonicalId, row.rating as VocabReviewRating, {
            now: Number(row.reviewedAt),
          })
          return
        }
        row.id = canonicalId
        if (word && word.deletedAt == null) {
          for (const field of [
            "createdAt",
            "reviewCount",
            "reviewState",
            "lastReviewedAt",
            "dueAt",
          ] as const)
            row[field] = word[field]
          if (word.reviewCount > 0 && row.reviewCount !== payload.reviewCount)
            row.status = word.status
        }
      } else {
        if (!word) throw new ReplicaRequestError()
        row.vocabId = canonicalId
        if (word.deletedAt != null && !row.deletedAt) {
          result.status = "stale"
          return
        }
        delete row.lang
        delete row.lemma
      }
    }
    let payloadKey: string
    try {
      payloadKey = rowKey(entity, row)
    } catch {
      throw new ReplicaRequestError()
    }
    if (payloadKey !== point.entityKey) throw new ReplicaRequestError()
    if ((entity === "entry_notes" || entity === "entry_highlights") && !row.entryId)
      throw new ReplicaRequestError()
    if (entity === "entry_notes" && (typeof row.content !== "string" || !row.content.trim()))
      throw new ReplicaRequestError()
    const current: SyncRow | undefined =
      entity === "vocab_items" ? existingWord : (await loadRows(db, entity, [point.entityKey]))[0]
    if (
      type === "note.update" &&
      current &&
      current.updatedAt !== op.baseUpdatedAt &&
      current.content !== row.content
    ) {
      const conflictNoteId = randomUUID()
      const now = Date.now()
      await putRow(db, "entry_notes", {
        ...row,
        id: conflictNoteId,
        entryId: current.entryId,
        content: "[同步冲突副本] " + row.content,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      })
      changes.push({
        entity,
        entityKey: conflictNoteId,
        action: "upsert",
        entryId: String(current.entryId),
      })
      result.status = "conflict_copied"
      result.conflictNoteId = conflictNoteId
      return
    }
    if (type === "translation_batch.delete" || (type === "cluster.member" && row.removed)) {
      if (current && version(current) > version(row)) {
        result.status = "stale"
        return
      }
      await db.delete(syncTable(entity)).where(keyCondition(entity, key))
      point.action = "delete"
      return
    }
    if (entity === "translations" || entity === "translation_batches" || entity === "summaries") {
      const entryId = String(row.entryId)
      const [entry] = await db.select().from(entriesTable).where(eq(entriesTable.id, entryId))
      if (!entry) throw new ReplicaRequestError()
      const body = row.sourceReadabilityContent
      const newer =
        typeof body === "string" &&
        body.trim() &&
        Number(row.readabilityUpdatedAt) > (entry.readabilityUpdatedAt ?? 0)
      if (newer) entry.readabilityContent = body
      if (computeTranslationSourceHash(entry) !== row.sourceHash) {
        result.status = "stale"
        return
      }
      if (newer) {
        await db
          .update(entriesTable)
          .set({
            readabilityContent: entry.readabilityContent,
            readabilityUpdatedAt: Number(row.readabilityUpdatedAt),
          })
          .where(eq(entriesTable.id, entryId))
        changes.push({ entity: "entries", entityKey: entryId, action: "upsert" })
      }
      delete row.sourceReadabilityContent
      delete row.readabilityUpdatedAt
      if (entity === "summaries") delete row.sourceHash
      if (current && entity !== "translation_batches" && current.sourceHash === row.sourceHash) {
        for (const field of [
          "title",
          "description",
          "content",
          "readabilityContent",
          "summary",
          "readabilitySummary",
        ]) {
          if (
            field in current &&
            (row[field] == null || (version(current) > version(row) && current[field] != null))
          )
            row[field] = current[field]
        }
        if (version(current) > version(row)) row.createdAt = current.createdAt
      }
    }
    if (
      current &&
      (version(current) > version(row) ||
        (version(current) === version(row) && current.deletedAt != null && row.deletedAt == null))
    ) {
      result.status = "stale"
      return
    }
    await putRow(db, entity, row)
    if (row.deletedAt != null) point.action = "delete"
  }
}

export const replicaPushApplier = new ReplicaPushApplier()
