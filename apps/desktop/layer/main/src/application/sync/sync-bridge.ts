import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"

import { getMainDB, type MainDb, runInMainTransaction } from "@suhui/database/db.main"
import { entriesTable, replicaOutboxTable, vocabItemsTable } from "@suhui/database/schemas/index"
import { setWriteRecorder } from "@suhui/database/services/internal/write"
import { and, eq, getTableColumns, getTableName } from "drizzle-orm"

import { store } from "~/lib/store"
import { DBManager } from "~/manager/db"

import { computeTranslationSourceHash } from "../translation/source-hash"
import { nodeClock, setActiveRole, activeRole } from "./replica-config"
import {
  keyColumns,
  type Pointer,
  rowKey,
  type SyncEntity,
  type SyncRow,
  type GlossaryPatch,
  type TableEntity,
} from "./sync-entities"
import { recordingSuppressed, syncJournal } from "./sync-journal"

export type ReplicaPushOp = {
  opId: string
  opType: string
  entityKey: string
  payload: SyncRow
  hlc: string
  baseUpdatedAt?: number | null
}

const operations = {
  "entry.read": "entries",
  "entry.readability": "entries",
  "entry.delete": "entries",
  "collection.set": "collections",
  "reading_queue.upsert": "reading_queue",
  "reading_queue.delete": "reading_queue",
  "entry_tags.upsert": "entry_tags",
  "entry_tags.delete": "entry_tags",
  "entry_user_state.set": "entry_user_state",
  "subscription.upsert": "subscriptions",
  "subscription.delete": "subscriptions",
  "list.upsert": "lists",
  "list.delete": "lists",
  "rule.upsert": "entry_rules",
  "rule.delete": "entry_rules",
  "rule.apply": "entry_rule_applications",
  "cluster.representative": "content_clusters",
  "cluster.split": "content_cluster_exclusions",
  "cluster.member": "content_cluster_members",
  "note.create": "entry_notes",
  "note.update": "entry_notes",
  "note.delete": "entry_notes",
  "highlight.create": "entry_highlights",
  "highlight.update": "entry_highlights",
  "highlight.delete": "entry_highlights",
  "vocab.upsert": "vocab_items",
  "vocab.delete": "vocab_items",
  "vocab.review": "vocab_items",
  "vocab_context.upsert": "vocab_contexts",
  "vocab_context.delete": "vocab_contexts",
  "translation.upsert": "translations",
  "translation_batch.upsert": "translation_batches",
  "translation_batch.delete": "translation_batches",
  "summary.upsert": "summaries",
  "settings.update": "settings",
  "inbox.upsert": "inboxes",
  "user.upsert": "users",
  "chat.upsert": "ai_chat_sessions",
  "message.upsert": "ai_chat_messages",
} as const satisfies Record<string, SyncEntity>
export function opEntity(type: string): SyncEntity {
  if (!Object.hasOwn(operations, type)) throw new Error("Unknown replica operation")
  return operations[type as keyof typeof operations]
}

type Write = Pointer & { opType?: string; payload?: SyncRow; baseUpdatedAt?: number }
const scope = new AsyncLocalStorage<{ tx: MainDb; changes: Write[] }>()
let schedulePush: (() => void) | undefined
const writes = new Set<Promise<unknown>>()
let switching: Promise<void> | undefined

// Drain admitted transactions before comparing the handover cursor. New writes
// must select their recorder under the new role, including on PostgreSQL.
export async function changeSyncRole<T>(change: () => Promise<T>): Promise<T> {
  while (switching) await switching
  let release!: () => void
  switching = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    await Promise.allSettled(writes)
    return await change()
  } finally {
    switching = undefined
    release()
  }
}

export function configureSyncWrites(flush?: () => void) {
  schedulePush = flush
  const role = store.get("replicaSyncConfig")?.role ?? "standalone"
  setActiveRole(role)
  if (role === "standalone") {
    setWriteRecorder(undefined)
    return
  }
  setWriteRecorder(
    async (table, build, options) => {
      const entity = getTableName(table) as TableEntity
      if (recordingSuppressed()) {
        const query = build(scope.getStore()?.tx ?? getMainDB())
        if (options.returning) return query.returning()
        await query
        return []
      }
      return syncTransaction(async (tx, changes) => {
        const role = activeRole
        const query = build(tx)
        const { deletedAt } = getTableColumns(table)
        const fields = keyColumns(entity)
        if (entity === "entries" && role === "replica") {
          if (options.read)
            Object.assign(fields, {
              read: entriesTable.read,
              readUpdatedAt: entriesTable.readUpdatedAt,
            })
          if (options.readability)
            Object.assign(fields, {
              readabilityContent: entriesTable.readabilityContent,
              readabilityUpdatedAt: entriesTable.readabilityUpdatedAt,
            })
        }
        if (deletedAt) fields.deletedAt = deletedAt
        const rows =
          (role === "hub" || entity === "entries") && !options.returning
            ? await query.returning(fields)
            : await query.returning()
        for (const row of rows) {
          const entityKey = rowKey(entity, row)
          const removed = options.remove || row.deletedAt != null
          const pointer: Pointer = { entity, entityKey, action: removed ? "delete" : "upsert" }
          if (role === "hub") {
            changes.push(pointer)
            continue
          }
          const emit = (opType: keyof typeof operations, payload: SyncRow = row) => {
            changes.push({ ...pointer, opType, payload, baseUpdatedAt: options.baseUpdatedAt })
          }
          switch (entity) {
            case "entries":
              if (removed) emit("entry.delete", { deletedAt: row.deletedAt })
              if (options.read)
                emit("entry.read", { read: row.read, readUpdatedAt: row.readUpdatedAt })
              if (options.readability && row.readabilityContent)
                emit("entry.readability", {
                  readabilityContent: row.readabilityContent,
                  readabilityUpdatedAt: row.readabilityUpdatedAt,
                })
              break
            case "entry_notes":
              emit(
                removed
                  ? "note.delete"
                  : options.baseUpdatedAt !== undefined
                    ? "note.update"
                    : "note.create",
              )
              break
            case "entry_highlights":
              emit(
                removed
                  ? "highlight.delete"
                  : row.createdAt === row.updatedAt
                    ? "highlight.create"
                    : "highlight.update",
              )
              break
            case "vocab_items":
              if (options.review)
                emit("vocab.review", {
                  lang: row.lang,
                  lemma: row.lemma,
                  rating: (row.reviewState as { lastRating: string }).lastRating,
                  reviewedAt: row.lastReviewedAt,
                })
              else emit(removed ? "vocab.delete" : "vocab.upsert")
              break
            case "vocab_contexts": {
              const [item] = await tx
                .select({ lang: vocabItemsTable.lang, lemma: vocabItemsTable.lemma })
                .from(vocabItemsTable)
                .where(eq(vocabItemsTable.id, String(row.vocabId)))
              emit(removed ? "vocab_context.delete" : "vocab_context.upsert", { ...row, ...item })
              break
            }
            case "translation_batches":
              emit(removed ? "translation_batch.delete" : "translation_batch.upsert")
              break
            case "translations":
            case "summaries": {
              const [source] = await tx
                .select({
                  title: entriesTable.title,
                  description: entriesTable.description,
                  content: entriesTable.content,
                  readabilityContent: entriesTable.readabilityContent,
                  readabilityUpdatedAt: entriesTable.readabilityUpdatedAt,
                })
                .from(entriesTable)
                .where(eq(entriesTable.id, String(row.entryId)))
              emit(entity === "translations" ? "translation.upsert" : "summary.upsert", {
                ...row,
                sourceHash: row.sourceHash ?? computeTranslationSourceHash(source!),
                sourceReadabilityContent: source!.readabilityContent,
                readabilityUpdatedAt: source!.readabilityUpdatedAt,
              })
              break
            }
            case "content_cluster_members":
              emit("cluster.member", { ...row, removed, updatedAt: Date.now() })
              break
            case "feeds":
            case "x_entry_replies":
              throw new Error("请在主机 A 上更新订阅内容")
            case "collections":
              emit("collection.set")
              break
            case "reading_queue":
              emit(removed ? "reading_queue.delete" : "reading_queue.upsert")
              break
            case "entry_tags":
              emit(removed ? "entry_tags.delete" : "entry_tags.upsert")
              break
            case "entry_user_state":
              emit("entry_user_state.set")
              break
            case "subscriptions":
              emit(removed ? "subscription.delete" : "subscription.upsert")
              break
            case "lists":
              emit(removed ? "list.delete" : "list.upsert")
              break
            case "entry_rules":
              emit(removed ? "rule.delete" : "rule.upsert")
              break
            case "entry_rule_applications":
              emit("rule.apply")
              break
            case "content_clusters":
              emit("cluster.representative")
              break
            case "content_cluster_exclusions":
              emit("cluster.split")
              break
            case "inboxes":
              emit("inbox.upsert")
              break
            case "users":
              emit("user.upsert")
              break
            case "ai_chat_sessions":
              emit("chat.upsert")
              break
            case "ai_chat_messages":
              emit("message.upsert")
              break
          }
        }
        return rows
      })
    },
    () => scope.getStore()?.tx,
  )
}

export async function syncTransaction<T>(
  fn: (tx: MainDb, changes: Write[]) => Promise<T>,
): Promise<T> {
  const current = scope.getStore()
  if (current) return fn(current.tx, current.changes)
  while (switching) await switching
  const role = activeRole
  const changes: Write[] = []
  let event: Awaited<ReturnType<typeof syncJournal.recordChanges>>
  const write = DBManager.runTrackedOperation(() =>
    runInMainTransaction(async (tx) => {
      const value = await scope.run({ tx, changes }, () => fn(tx, changes))
      if (!changes.length || recordingSuppressed()) return value
      if (role === "hub") event = await syncJournal.recordChanges(changes, tx)
      if (role === "replica") {
        const clock = nodeClock()
        const now = Date.now()
        const pending: (typeof replicaOutboxTable.$inferInsert)[] = []
        for (const { opType, entityKey, payload, baseUpdatedAt } of changes) {
          const edit = {
            opId: randomUUID(),
            payloadJson: JSON.stringify(payload),
            hlc: clock.tick(now),
            updatedAt: now,
          }
          if (opType === "note.update") {
            const box = replicaOutboxTable
            // Keep the first edit's optimistic base and FIFO position.
            const updated = await tx
              .update(box)
              .set(edit)
              .where(
                and(
                  eq(box.entityKey, entityKey),
                  eq(box.opType, opType),
                  eq(box.status, "pending"),
                  eq(box.retryCount, 0),
                ),
              )
              .returning({ id: box.opId })
            if (updated.length) continue
          }
          pending.push({ ...edit, opType: opType!, entityKey, baseUpdatedAt, createdAt: now })
        }
        for (let i = 0; i < pending.length; i += 100) {
          await tx.insert(replicaOutboxTable).values(pending.slice(i, i + 100))
        }
      }
      return value
    }),
  )
  writes.add(write)
  try {
    const result = await write
    if (event) syncJournal.broadcast?.(event)
    if (role === "replica" && changes.length && !recordingSuppressed()) schedulePush?.()
    return result
  } finally {
    writes.delete(write)
  }
}

export async function recordSettings(payload: {
  rsshubCustomUrl?: string | null
  translationGlossary?: GlossaryPatch
  feedReadability?: Record<string, boolean | null> | null
}) {
  const role = activeRole
  if (role === "standalone" || recordingSuppressed()) return
  await syncTransaction(async (_, changes) => {
    changes.push({
      entity: "settings",
      entityKey: "main",
      action: "upsert",
      opType: "settings.update",
      payload,
    })
  })
}
