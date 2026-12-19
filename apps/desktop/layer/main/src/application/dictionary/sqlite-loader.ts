import { createRequire } from "node:module"

import type { SqliteDatabase } from "./types"

const nodeRequire = createRequire(import.meta.url)

type BetterSqlite3Constructor = new (
  filePath: string,
  options?: { readonly?: boolean; fileMustExist?: boolean },
) => SqliteDatabase

let cachedCtor: BetterSqlite3Constructor | null = null

/**
 * Lazily require `better-sqlite3` via `createRequire` so both Electron packaging
 * and standalone Node.js server bundles work without static native imports.
 */
export function openBetterSqlite3(
  filePath: string,
  options?: { readonly?: boolean; fileMustExist?: boolean },
): SqliteDatabase {
  if (!cachedCtor) {
    cachedCtor = nodeRequire("better-sqlite3") as BetterSqlite3Constructor
  }
  const Database = cachedCtor
  return new Database(filePath, options)
}
