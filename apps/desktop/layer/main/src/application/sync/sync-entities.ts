import type { MainDb } from "@suhui/database/db.main"
import * as schema from "@suhui/database/schemas/index"
import { and, eq, getTableColumns, inArray, or, sql } from "drizzle-orm"
import type { PgColumn, PgTable } from "drizzle-orm/pg-core"

import { store } from "~/lib/store"
import type { RuntimeStoreData, StoredTranslationGlossary } from "~/runtime/types"

import { backupTables } from "../backup/storage"
import { resetGlossaryPresets } from "../translation/glossary"

const tables = {
  feeds: "feedsTable",
  subscriptions: "subscriptionsTable",
  inboxes: "inboxesTable",
  lists: "listsTable",
  users: "usersTable",
  entries: "entriesTable",
  x_entry_replies: "xEntryRepliesTable",
  collections: "collectionsTable",
  reading_queue: "readingQueueTable",
  entry_tags: "entryTagsTable",
  entry_user_state: "entryUserStateTable",
  entry_notes: "entryNotesTable",
  entry_highlights: "entryHighlightsTable",
  vocab_items: "vocabItemsTable",
  vocab_contexts: "vocabContextsTable",
  translations: "translationsTable",
  translation_batches: "translationBatchesTable",
  summaries: "summariesTable",
  entry_rules: "entryRulesTable",
  entry_rule_applications: "entryRuleApplicationsTable",
  content_clusters: "contentClustersTable",
  content_cluster_members: "contentClusterMembersTable",
  content_cluster_exclusions: "contentClusterExclusionsTable",
  ai_chat_sessions: "aiChatTable",
  ai_chat_messages: "aiChatMessagesTable",
} as const satisfies Record<string, keyof typeof schema>

export type TableEntity = keyof typeof tables
export type SyncEntity = TableEntity | "settings"
export type SyncRow = Record<string, unknown>
export type Pointer = {
  entity: SyncEntity
  entityKey: string
  action: "upsert" | "delete"
  hlc?: string
  originNodeId?: string
  entryId?: string
}
export type Change = Pointer & {
  hlc: string
  originNodeId: string
  seq: number
  createdAt: number
  row: SyncRow | null
}
export const entityOrder: SyncEntity[] = [...(Object.keys(tables) as TableEntity[]), "settings"]

// Keep column codecs attached to the current dialect, including after a DB switch.
export function syncTable(entity: TableEntity): PgTable {
  if (!Object.hasOwn(tables, entity)) throw new Error("Invalid sync entity")
  return schema[tables[entity]]
}

const keys = new Map<TableEntity, string[]>()
for (const definition of backupTables) {
  const entity = definition.entity as TableEntity
  if (!Object.hasOwn(tables, entity)) continue
  const columns = Object.entries(getTableColumns(syncTable(entity)))
  keys.set(
    entity,
    definition.keyColumns.map((key) => columns.find(([, column]) => column.name === key)![0]),
  )
}

export function rowKey(entity: TableEntity, row: SyncRow) {
  const values = keys.get(entity)!.map((key) => row[key])
  if (values.some((value) => value == null)) throw new Error("Missing sync key for " + entity)
  return values.length === 1 ? String(values[0]) : JSON.stringify(values)
}

export function keyColumns(entity: TableEntity) {
  const columns = getTableColumns(syncTable(entity))
  return Object.fromEntries(keys.get(entity)!.map((key) => [key, columns[key]!])) as Record<
    string,
    PgColumn
  >
}

export function keyCondition(entity: TableEntity, key: string) {
  const columns = Object.values(keyColumns(entity))
  const values = columns.length === 1 ? [key] : JSON.parse(key)
  return and(...columns.map((column, i) => eq(column, values[i])))
}

export async function loadRows(db: MainDb, entity: TableEntity, ids: string[]) {
  const columns = Object.values(keyColumns(entity))
  const where =
    columns.length === 1
      ? inArray(columns[0]!, ids)
      : or(...ids.map((key) => keyCondition(entity, key)))
  return db.select().from(syncTable(entity)).where(where)
}

export async function putRow(db: MainDb, entity: TableEntity, row: SyncRow, pending?: Set<string>) {
  const table = syncTable(entity)
  const pk = keyColumns(entity)
  const columns = getTableColumns(table)
  const set = Object.fromEntries(
    Object.entries(columns)
      .filter(([key]) => !(key in pk) && key in row)
      .map(([key, column]) => [key, sql`excluded.${sql.identifier(column.name)}`]),
  )
  if (entity === "entries") {
    const t = schema.entriesTable
    const preserveRead = sql`COALESCE(${t.readUpdatedAt}, 0) > COALESCE(excluded.read_updated_at, 0)`
    const preserveBody = sql`NULLIF(trim(${t.readabilityContent}), '') IS NOT NULL AND
       (NULLIF(trim(excluded.source_content), '') IS NULL OR COALESCE(${t.readabilityUpdatedAt},0) > COALESCE(excluded.readability_updated_at,0))`
    for (const key of [
      "read",
      "readUpdatedAt",
      "readabilityContent",
      "readabilityUpdatedAt",
    ] as const) {
      const reading = key === "read" || key === "readUpdatedAt"
      if (pending?.has(reading ? "entry.read" : "entry.readability")) delete set[key]
      else
        set[key] =
          sql`CASE WHEN ${reading ? preserveRead : preserveBody} THEN ${t[key]} ELSE ${set[key]} END`
    }
    if (pending?.has("entry.delete")) delete set.deletedAt
  }
  await db
    .insert(table)
    .values(row)
    .onConflictDoUpdate({ target: Object.values(pk), set })
}

export type SyncSettings = Pick<
  RuntimeStoreData,
  "rsshubCustomUrl" | "feedReadability" | "translationGlossary"
>
export type GlossaryPatch =
  | { upsert: StoredTranslationGlossary["entries"][number] }
  | { deleteId: string }
  | { resetPresets: true }

export function mergeGlossaryPatch(
  current: StoredTranslationGlossary | null | undefined,
  patch: GlossaryPatch,
): StoredTranslationGlossary {
  if ("resetPresets" in patch)
    return { initialized: true, entries: resetGlossaryPresets(current?.entries ?? []) }
  const entries = current?.entries ?? resetGlossaryPresets([])
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  if ("upsert" in patch) byId.set(patch.upsert.id, patch.upsert)
  else byId.delete(patch.deleteId)
  return { initialized: true, entries: [...byId.values()] }
}

export function syncSettings(): SyncSettings {
  return {
    rsshubCustomUrl: store.get("rsshubCustomUrl") ?? null,
    feedReadability: store.get("feedReadability") ?? {},
    translationGlossary: store.get("translationGlossary") ?? null,
  }
}
export function applySettings(input: SyncSettings) {
  for (const key of ["rsshubCustomUrl", "feedReadability", "translationGlossary"] as const) {
    if (input[key] !== undefined) store.set(key, input[key])
  }
}
