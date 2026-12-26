import { getMainPgPool, type MainDb } from "@suhui/database/db.main"
import { drizzle } from "drizzle-orm/node-postgres"
import type { PoolClient } from "pg"

import type { BackupEntity, BackupRecord } from "./format"

export type RestoreMode = "merge" | "replace"

export type TableDefinition = {
  entity: Exclude<BackupEntity, "settings">
  table: string
  keyColumns: string[]
}

export const backupTables: TableDefinition[] = [
  { entity: "feeds", table: "feeds", keyColumns: ["id"] },
  { entity: "subscriptions", table: "subscriptions", keyColumns: ["id"] },
  { entity: "inboxes", table: "inboxes", keyColumns: ["id"] },
  { entity: "lists", table: "lists", keyColumns: ["id"] },
  { entity: "unread", table: "unread", keyColumns: ["subscription_id"] },
  { entity: "users", table: "users", keyColumns: ["id"] },
  { entity: "entries", table: "entries", keyColumns: ["id"] },
  { entity: "x_entry_replies", table: "x_entry_replies", keyColumns: ["id"] },
  { entity: "collections", table: "collections", keyColumns: ["entry_id"] },
  { entity: "summaries", table: "summaries", keyColumns: ["entry_id", "language"] },
  { entity: "translations", table: "translations", keyColumns: ["entry_id", "language"] },
  {
    entity: "translation_batches",
    table: "translation_batches",
    keyColumns: ["entry_id", "language", "source_hash", "plan_version", "target", "batch_id"],
  },
  { entity: "ai_chat_sessions", table: "ai_chat_sessions", keyColumns: ["id"] },
  { entity: "ai_chat_messages", table: "ai_chat_messages", keyColumns: ["id"] },
  { entity: "applied_sync_ops", table: "applied_sync_ops", keyColumns: ["op_id"] },
  { entity: "content_clusters", table: "content_clusters", keyColumns: ["id"] },
  {
    entity: "content_cluster_members",
    table: "content_cluster_members",
    keyColumns: ["entry_id"],
  },
  {
    entity: "content_cluster_exclusions",
    table: "content_cluster_exclusions",
    keyColumns: ["entry_id"],
  },
  { entity: "entry_rules", table: "entry_rules", keyColumns: ["id"] },
  {
    entity: "entry_rule_applications",
    table: "entry_rule_applications",
    keyColumns: ["rule_id", "entry_id", "rule_version"],
  },
  { entity: "entry_user_state", table: "entry_user_state", keyColumns: ["entry_id"] },
  { entity: "entry_tags", table: "entry_tags", keyColumns: ["entry_id", "tag"] },
  { entity: "entry_notes", table: "entry_notes", keyColumns: ["id"] },
  { entity: "entry_highlights", table: "entry_highlights", keyColumns: ["id"] },
  { entity: "reading_queue", table: "reading_queue", keyColumns: ["entry_id"] },
  { entity: "vocab_items", table: "vocab_items", keyColumns: ["id"] },
  { entity: "vocab_contexts", table: "vocab_contexts", keyColumns: ["id"] },
]

export const definitionsByEntity = new Map<BackupEntity, TableDefinition>(
  backupTables.map((definition) => [definition.entity, definition]),
)

export type BackupRestoreTransaction = {
  readonly db?: MainDb
  clear: () => Promise<void>
  upsert: (records: BackupRecord[]) => Promise<void>
  stageSettings: (settings: Record<string, unknown>) => Promise<void>
  commit: () => Promise<void>
  rollback: () => Promise<void>
}

export interface BackupStorage {
  streamRecords: () => AsyncIterable<BackupRecord>
  beginRestore: (mode?: RestoreMode) => Promise<BackupRestoreTransaction>
  readPendingSettings: (target: "main" | "renderer") => Promise<Record<string, unknown> | null>
  markSettingsApplied: (target: "main" | "renderer") => Promise<void>
}

export const quoteIdentifier = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`

// Both dialects use the same merge policy. Legacy bundles omit the new clocks,
// and rows created before the migration have NULL clocks.
export function restoreConflictAction(
  definition: TableDefinition,
  columns: string[],
  mode: RestoreMode,
) {
  const { entity } = definition
  const table = quoteIdentifier(definition.table)
  const updates = columns
    .filter((column) => !definition.keyColumns.includes(column))
    .map((column) => {
      const quoted = quoteIdentifier(column)
      const local = `${table}.${quoted}`
      const incoming = `EXCLUDED.${quoted}`
      if (mode === "merge" && column === "deleted_at") {
        return `${quoted} = CASE WHEN ${local} IS NULL THEN NULL ELSE ${incoming} END`
      }
      if (mode === "merge" && entity === "entries") {
        if (column === "read")
          return `${quoted} = CASE WHEN ${local} IS TRUE OR ${incoming} IS TRUE THEN TRUE ELSE COALESCE(${local}, ${incoming}) END`
        if (column === "read_updated_at" || column === "local_synced_at") {
          return `${quoted} = CASE WHEN ${local} IS NULL OR ${incoming} > ${local} THEN ${incoming} ELSE ${local} END`
        }
      }
      return `${quoted} = ${incoming}`
    })
  if (updates.length === 0) return "DO NOTHING"
  const action = `DO UPDATE SET ${updates.join(", ")}`
  if (mode === "replace") return action

  const timestamp =
    entity === "translations"
      ? "created_at"
      : entity === "x_entry_replies"
        ? "fetched_at"
        : "updated_at"
  const clock = quoteIdentifier(timestamp)
  if (columns.includes(timestamp)) {
    return `${action} WHERE EXCLUDED.${clock} >= ${table}.${clock} OR ${table}.${clock} IS NULL`
  }
  if (
    ["collections", "subscriptions", "lists", "entry_tags", "content_cluster_exclusions"].includes(
      entity,
    )
  ) {
    return `${action} WHERE ${table}.${clock} IS NULL`
  }
  return action
}

const keyFor = (value: Record<string, unknown>, columns: string[]) =>
  JSON.stringify(columns.map((column) => value[column]))

export class PostgresBackupStorage implements BackupStorage {
  async *streamRecords(): AsyncGenerator<BackupRecord> {
    const client = await getMainPgPool().connect()
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      let cursorIndex = 0
      for (const definition of backupTables) {
        const cursor = `suhui_backup_${cursorIndex++}`
        const order = definition.keyColumns.map(quoteIdentifier).join(", ")
        await client.query(
          `DECLARE ${quoteIdentifier(cursor)} NO SCROLL CURSOR FOR SELECT row_to_json(t) AS value FROM ${quoteIdentifier(definition.table)} t ORDER BY ${order}`,
        )
        while (true) {
          const result = await client.query<{ value: Record<string, unknown> }>(
            `FETCH FORWARD 200 FROM ${quoteIdentifier(cursor)}`,
          )
          if (result.rows.length === 0) break
          for (const row of result.rows) {
            yield {
              type: "record",
              entity: definition.entity,
              key: keyFor(row.value, definition.keyColumns),
              value: row.value,
            }
          }
        }
        await client.query(`CLOSE ${quoteIdentifier(cursor)}`)
      }
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  async beginRestore(mode: RestoreMode = "merge"): Promise<BackupRestoreTransaction> {
    const client = await getMainPgPool().connect()
    try {
      await client.query("BEGIN")
      // Lock parents before dependants to avoid conflicting lock order with normal writes.
      const lockedTables = [
        ...backupTables.map((definition) => definition.table),
        "pending_sync_ops",
        "backup_restore_settings",
        "content_cluster_rebuild_state",
      ]
      await client.query(
        `LOCK TABLE ${Array.from(new Set(lockedTables)).map(quoteIdentifier).join(", ")} IN ACCESS EXCLUSIVE MODE`,
      )
      // A new restore supersedes any older renderer projection. Keeping this
      // delete in the same transaction preserves the previous journal if the
      // new restore rolls back.
      await client.query("DELETE FROM backup_restore_settings WHERE id = 1")
      return new PostgresRestoreTransaction(client, mode)
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      client.release()
      throw error
    }
  }

  async readPendingSettings(target: "main" | "renderer") {
    const appliedColumn = target === "main" ? "main_applied" : "renderer_applied"
    const result = await getMainPgPool().query<{ settings: Record<string, unknown> }>(
      `SELECT settings FROM backup_restore_settings WHERE id = 1 AND ${appliedColumn} IS FALSE`,
    )
    return result.rows[0]?.settings ?? null
  }

  async markSettingsApplied(target: "main" | "renderer") {
    const appliedColumn = target === "main" ? "main_applied" : "renderer_applied"
    await getMainPgPool().query(
      `UPDATE backup_restore_settings SET ${appliedColumn} = TRUE WHERE id = 1`,
    )
  }
}

class PostgresRestoreTransaction implements BackupRestoreTransaction {
  private finished = false
  private readonly remappedVocabIds = new Map<string, string>()

  constructor(
    private readonly client: PoolClient,
    private readonly mode: RestoreMode,
  ) {}

  get db() {
    return drizzle(this.client) as unknown as MainDb
  }

  async clear() {
    // Pending work is transient and must not mutate the restored snapshot later.
    // The applied-op ledger is portable and restored from the bundle so historical
    // sync operations remain idempotent.
    await this.client.query('DELETE FROM "replica_outbox"')
    await this.client.query("DELETE FROM sync_peer_state WHERE key = 'replica'")
    await this.client.query('DELETE FROM "pending_sync_ops"')
    await this.client.query('DELETE FROM "content_cluster_rebuild_state"')
    for (const definition of [...backupTables].reverse()) {
      await this.client.query(`DELETE FROM ${quoteIdentifier(definition.table)}`)
    }
  }

  async upsert(records: BackupRecord[]) {
    if (records.length === 0) return
    const definition = definitionsByEntity.get(records[0]!.entity)
    if (!definition || records.some((record) => record.entity !== definition.entity)) {
      throw new Error("Restore batches must contain one database entity")
    }
    const columns = Object.keys(records[0]!.value)
    if (
      columns.length === 0 ||
      records.some((record) => Object.keys(record.value).join("\0") !== columns.join("\0"))
    ) {
      throw new Error(`Inconsistent columns for ${definition.entity}`)
    }
    const effectiveRecords =
      this.mode === "merge" && definition.entity === "vocab_items"
        ? await this.resolveVocabItemMergeConflicts(records)
        : this.mode === "merge" &&
            definition.entity === "vocab_contexts" &&
            this.remappedVocabIds.size > 0
          ? this.remapVocabContextRecords(records)
          : records
    const quotedColumns = columns.map(quoteIdentifier).join(", ")
    const conflictColumns = definition.keyColumns.map(quoteIdentifier).join(", ")
    const conflictAction = restoreConflictAction(definition, columns, this.mode)

    await this.client.query(
      `INSERT INTO ${quoteIdentifier(definition.table)} (${quotedColumns}) SELECT ${quotedColumns} FROM json_populate_recordset(NULL::${quoteIdentifier(definition.table)}, $1::json) ON CONFLICT (${conflictColumns}) ${conflictAction}`,
      [JSON.stringify(effectiveRecords.map((record) => record.value))],
    )
  }

  private async resolveVocabItemMergeConflicts(records: BackupRecord[]): Promise<BackupRecord[]> {
    const candidates = records
      .filter(
        (record) =>
          typeof record.value.id === "string" &&
          typeof record.value.lang === "string" &&
          typeof record.value.lemma === "string",
      )
      .map((record) => ({
        id: record.value.id as string,
        lang: record.value.lang as string,
        lemma: record.value.lemma as string,
      }))
    if (candidates.length === 0) return records

    const result = await this.client.query<{ id: string; lang: string; lemma: string }>(
      `SELECT v."id", v."lang", v."lemma" FROM "vocab_items" v
       WHERE v."id" = ANY($1::text[])
          OR EXISTS (
            SELECT 1 FROM json_to_recordset($2::json) AS x("lang" text, "lemma" text)
            WHERE v."lang" = x."lang" AND v."lemma" = x."lemma"
          )`,
      [
        candidates.map((candidate) => candidate.id),
        JSON.stringify(candidates.map(({ lang, lemma }) => ({ lang, lemma }))),
      ],
    )
    if (result.rows.length === 0) return records

    const existingIds = new Set(result.rows.map((row) => row.id))
    const existingIdByLangLemma = new Map(
      result.rows.map((row) => [`${row.lang}\0${row.lemma}`, row.id] as const),
    )

    return records.map((record) => {
      const { id, lang, lemma } = record.value
      if (typeof id !== "string" || typeof lang !== "string" || typeof lemma !== "string") {
        return record
      }
      if (existingIds.has(id)) return record
      const existingId = existingIdByLangLemma.get(`${lang}\0${lemma}`)
      if (!existingId || existingId === id) return record
      this.remappedVocabIds.set(id, existingId)
      return {
        ...record,
        key: JSON.stringify([existingId]),
        value: { ...record.value, id: existingId },
      }
    })
  }

  private remapVocabContextRecords(records: BackupRecord[]): BackupRecord[] {
    return records.map((record) => {
      const vocabId = record.value.vocab_id
      if (typeof vocabId !== "string") return record
      const mapped = this.remappedVocabIds.get(vocabId)
      if (!mapped) return record
      return {
        ...record,
        value: { ...record.value, vocab_id: mapped },
      }
    })
  }

  async stageSettings(settings: Record<string, unknown>) {
    await this.client.query(
      `INSERT INTO backup_restore_settings (id, settings, main_applied, renderer_applied, created_at)
       VALUES (1, $1::jsonb, FALSE, FALSE, $2)
       ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, main_applied = FALSE,
         renderer_applied = FALSE, created_at = EXCLUDED.created_at`,
      [JSON.stringify(settings), Date.now()],
    )
  }

  async commit() {
    if (this.finished) return
    try {
      await this.client.query("COMMIT")
      this.finished = true
    } catch (error) {
      await this.client.query("ROLLBACK").catch(() => {})
      this.finished = true
      throw error
    } finally {
      this.client.release()
    }
  }

  async rollback() {
    if (this.finished) return
    this.finished = true
    try {
      await this.client.query("ROLLBACK")
    } finally {
      this.client.release()
    }
  }
}
