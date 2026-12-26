import type { PgTable, PgColumn } from "drizzle-orm/pg-core"

import { db } from "../../db"
import type { DB } from "../../types"

type Mutation = PromiseLike<unknown> & {
  returning(): PromiseLike<Record<string, unknown>[]>
  returning(fields: Record<string, PgColumn>): PromiseLike<Record<string, unknown>[]>
}
type WriteOptions = {
  transaction?: DB
  returning?: boolean
  remove?: boolean
  baseUpdatedAt?: number
  read?: boolean
  readability?: boolean
  review?: boolean
}
type Recorder = (
  table: PgTable,
  build: (tx: DB) => Mutation,
  options: WriteOptions,
) => Promise<Record<string, unknown>[]>
let recorder: Recorder | undefined

let transaction: (() => DB | undefined) | undefined
export const writeDatabase = () => transaction?.() ?? db
export function setWriteRecorder(value: Recorder | undefined, current?: () => DB | undefined) {
  transaction = current
  recorder = value
}

// In standalone mode execute exactly the original query, without RETURNING or a transaction.
export function writeRows<T extends PgTable>(
  table: T,
  build: (tx: DB) => Mutation,
  options: WriteOptions & { returning: true },
): Promise<T["$inferSelect"][]>
export function writeRows(
  table: PgTable,
  build: (tx: DB) => Mutation,
  options?: WriteOptions,
): Promise<void>
export async function writeRows(
  table: PgTable,
  build: (tx: DB) => Mutation,
  options: WriteOptions = {},
): Promise<Record<string, unknown>[] | void> {
  if (recorder) return recorder(table, build, options)
  const query = build(options.transaction ?? db)
  if (options.returning) return query.returning()
  await query
}
