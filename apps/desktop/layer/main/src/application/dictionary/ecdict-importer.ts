import { randomUUID } from "node:crypto"
import {
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { Readable } from "node:stream"
import { StringDecoder } from "node:string_decoder"

import { dirname } from "pathe"

import { openBetterSqlite3 } from "./sqlite-loader"
import { parseEcdictExchange, stripWord } from "./tokenizer"
import type { SqliteDatabase } from "./types"

export const ECDICT_SCHEMA_VERSION = "1"
export const DEFAULT_MAX_CORE_ENTRIES = 100_000
export const DEFAULT_CORE_RANK_LIMIT = 65_000

export interface EcdictRawRecord {
  word: string
  phonetic: string | null
  definition: string | null
  translation: string | null
  pos: string | null
  collins: number
  oxford: number
  tag: string | null
  bnc: number
  frq: number
  exchange: string | null
}

export interface EcdictImportOptions {
  lang?: string
  version?: string
  sourceUrl?: string
  filterCore?: boolean
  maxEntries?: number
  coreRankLimit?: number
  signal?: AbortSignal
  onProgress?: (stats: { processedRows: number; importedEntries: number }) => void
  beforeCommit?: () => void
}

export interface EcdictImportResult {
  filePath: string
  entryCount: number
  lemmaCount: number
  processedRows: number
  sizeBytes: number
  installedAt: number
  version: string
}

/**
 * Decode ECDICT CSV backslash escapes (`\\n` -> newline, `\\r` -> CR, `\\\\` -> `\\`).
 */
export function decodeEcdictText(value: string | null | undefined): string | null {
  if (!value) return null
  if (!value.includes("\\")) {
    const trimmed = value.trim()
    return trimmed || null
  }
  let out = ""
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    if (ch === "\\" && i + 1 < value.length) {
      const next = value[i + 1]!
      if (next === "n") {
        out += "\n"
        i += 1
        continue
      }
      if (next === "r") {
        out += "\r"
        i += 1
        continue
      }
      if (next === "\\") {
        out += "\\"
        i += 1
        continue
      }
    }
    out += ch
  }
  const trimmed = out.trim()
  return trimmed || null
}

function parseIntSafe(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value !== "string") return 0
  const trimmed = value.trim()
  if (!trimmed) return 0
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function cleanNullable(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed || null
}

export function isValidEcdictWord(word: string): boolean {
  if (!word || word.length > 80) return false
  // Skip bare suffix/prefix fragments like `-gamy`, `-gate`
  if (word.startsWith("-")) return false
  return true
}

/**
 * Determine whether an ECDICT row belongs in the compact core pack (~60k-100k high-value words).
 */
export function isCoreEcdictRecord(
  record: EcdictRawRecord,
  coreRankLimit = DEFAULT_CORE_RANK_LIMIT,
): boolean {
  if (!isValidEcdictWord(record.word)) return false
  if (!record.translation && !record.definition) return false
  if (record.oxford > 0) return true
  if (record.collins > 0) return true
  if (record.tag && record.tag.length > 0) return true
  if (record.frq > 0 && record.frq <= coreRankLimit) return true
  if (record.bnc > 0 && record.bnc <= coreRankLimit) return true
  return false
}

export function detectSqliteMagic(filePath: string): boolean {
  let fd: number | null = null
  try {
    fd = openSync(filePath, "r")
    const buf = Buffer.alloc(16)
    const bytesRead = readSync(fd, buf, 0, 16, 0)
    return bytesRead >= 16 && buf.toString("ascii", 0, 16) === "SQLite format 3\0"
  } catch {
    return false
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function cleanupTempFiles(tmpPath: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      rmSync(`${tmpPath}${suffix}`, { force: true })
    } catch {
      // Best-effort cleanup
    }
  }
}

function createTargetSchema(db: SqliteDatabase) {
  db.pragma("journal_mode = OFF")
  db.pragma("synchronous = OFF")
  db.pragma("temp_store = MEMORY")
  db.exec(`
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE entries (
      word TEXT PRIMARY KEY,
      sw TEXT NOT NULL,
      phonetic TEXT,
      definition TEXT,
      translation TEXT,
      pos TEXT,
      collins INTEGER NOT NULL DEFAULT 0,
      oxford INTEGER NOT NULL DEFAULT 0,
      tag TEXT,
      frq INTEGER NOT NULL DEFAULT 0,
      exchange TEXT
    );

    CREATE TABLE lemmas (
      form TEXT PRIMARY KEY,
      lemma TEXT NOT NULL
    );
  `)
}

function createBatchWriter(db: SqliteDatabase) {
  const insertEntryStmt = db.prepare(`
    INSERT OR IGNORE INTO entries (
      word, sw, phonetic, definition, translation, pos, collins, oxford, tag, frq, exchange
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertLemmaDirectStmt = db.prepare(`
    INSERT OR REPLACE INTO lemmas (form, lemma) VALUES (?, ?)
  `)
  const insertLemmaReverseStmt = db.prepare(`
    INSERT OR IGNORE INTO lemmas (form, lemma) VALUES (?, ?)
  `)

  const pendingEntries: EcdictRawRecord[] = []
  const pendingDirectLemmas: Array<[string, string]> = []
  const pendingReverseLemmas: Array<[string, string]> = []

  const flushBatch = db.transaction(() => {
    for (const row of pendingEntries) {
      insertEntryStmt.run(
        row.word,
        stripWord(row.word),
        row.phonetic,
        row.definition,
        row.translation,
        row.pos,
        row.collins,
        row.oxford ? 1 : 0,
        row.tag,
        row.frq,
        row.exchange,
      )
    }
    for (const [form, lemma] of pendingReverseLemmas) {
      insertLemmaReverseStmt.run(form, lemma)
    }
    for (const [form, lemma] of pendingDirectLemmas) {
      insertLemmaDirectStmt.run(form, lemma)
    }
    pendingEntries.length = 0
    pendingDirectLemmas.length = 0
    pendingReverseLemmas.length = 0
  })

  return {
    addEntry(row: EcdictRawRecord) {
      pendingEntries.push(row)
      if (row.exchange) {
        const parsed = parseEcdictExchange(row.exchange)
        const baseLower = row.word.toLowerCase()
        if (parsed.lemma && parsed.lemma !== baseLower) {
          pendingDirectLemmas.push([baseLower, parsed.lemma])
        }
        for (const form of parsed.forms) {
          if (form.word && form.word !== baseLower) {
            pendingReverseLemmas.push([form.word, baseLower])
          }
        }
      }
      if (pendingEntries.length >= 2000) flushBatch()
    },
    addDirectLemmaFromSkippedRow(word: string, exchange: string | null) {
      if (!exchange) return
      const parsed = parseEcdictExchange(exchange)
      const form = word.toLowerCase()
      if (parsed.lemma && parsed.lemma !== form) {
        pendingDirectLemmas.push([form, parsed.lemma])
        if (pendingDirectLemmas.length >= 4000) flushBatch()
      }
    },
    addExplicitLemma(form: string, lemma: string) {
      const f = form.trim().toLowerCase()
      const l = lemma.trim().toLowerCase()
      if (f && l && f !== l) {
        pendingDirectLemmas.push([f, l])
        if (pendingDirectLemmas.length >= 4000) flushBatch()
      }
    },
    flush() {
      if (
        pendingEntries.length > 0 ||
        pendingDirectLemmas.length > 0 ||
        pendingReverseLemmas.length > 0
      ) {
        flushBatch()
      }
    },
  }
}

function finalizeTargetDb(
  db: SqliteDatabase,
  meta: { lang: string; version: string; sourceUrl?: string; installedAt: number },
): { entryCount: number; lemmaCount: number } {
  db.exec(`
    CREATE INDEX idx_entries_word_nocase ON entries (word COLLATE NOCASE);
    CREATE INDEX idx_entries_sw ON entries (sw);
    CREATE INDEX idx_lemmas_lemma ON lemmas (lemma);
  `)

  // Ensure every lemma points to an entry that exists in this compact pack.
  db.exec(`
    DELETE FROM lemmas
    WHERE NOT EXISTS (
      SELECT 1 FROM entries WHERE entries.word = lemmas.lemma COLLATE NOCASE
    );
  `)

  const entryRow = db.prepare("SELECT COUNT(*) AS count FROM entries").get() as
    | { count: number }
    | undefined
  const lemmaRow = db.prepare("SELECT COUNT(*) AS count FROM lemmas").get() as
    | { count: number }
    | undefined
  const entryCount = Number(entryRow?.count ?? 0)
  const lemmaCount = Number(lemmaRow?.count ?? 0)

  if (entryCount === 0) {
    throw new Error("Dictionary import produced 0 valid entries")
  }

  const insertMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
  insertMeta.run("schema_version", ECDICT_SCHEMA_VERSION)
  insertMeta.run("lang", meta.lang)
  insertMeta.run("version", meta.version)
  insertMeta.run("entry_count", String(entryCount))
  insertMeta.run("lemma_count", String(lemmaCount))
  insertMeta.run("installed_at", String(meta.installedAt))
  if (meta.sourceUrl) insertMeta.run("source_url", meta.sourceUrl)

  db.exec("ANALYZE;")
  // Switch back to DELETE journal mode so no -wal/-shm sidecars exist for readonly opening.
  db.pragma("journal_mode = DELETE")
  db.pragma("synchronous = NORMAL")

  return { entryCount, lemmaCount }
}

/**
 * Streaming RFC-4180 CSV parser yielding each record as a string array.
 * Handles UTF-8 chunk boundaries, quoted fields, escaped `""`, and CRLF/LF.
 */
export async function* parseCsvRowsStream(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  signal?: AbortSignal,
): AsyncGenerator<string[]> {
  const decoder = new StringDecoder("utf8")
  let row: string[] = []
  let field = ""
  let inQuotes = false
  let pendingQuote = false
  let pendingCR = false
  let firstChunk = true

  const processChunk = (text: string): string[][] => {
    const completed: string[][] = []
    let startIndex = 0
    if (firstChunk) {
      firstChunk = false
      if (text.startsWith("\uFEFF")) startIndex = 1
    }

    for (let i = startIndex; i < text.length; i += 1) {
      const ch = text[i]!

      if (pendingCR) {
        pendingCR = false
        if (ch === "\n") continue
      }

      if (inQuotes) {
        if (pendingQuote) {
          pendingQuote = false
          if (ch === '"') {
            field += '"'
            continue
          }
          inQuotes = false
          // Fall through to handle separator/newline after closing quote
        } else {
          if (ch === '"') {
            pendingQuote = true
          } else {
            field += ch
          }
          continue
        }
      }

      switch (ch) {
        case '"': {
          if (field.length === 0) {
            inQuotes = true
          } else {
            field += ch
          }

          break
        }
        case ",": {
          row.push(field)
          field = ""

          break
        }
        case "\r":
        case "\n": {
          row.push(field)
          field = ""
          if (row.length > 1 || row[0] !== "") {
            completed.push(row)
          }
          row = []
          if (ch === "\r") pendingCR = true

          break
        }
        default: {
          field += ch
        }
      }
    }

    return completed
  }

  for await (const chunk of stream) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Dictionary import aborted")
    }
    const text =
      typeof chunk === "string"
        ? chunk
        : decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    for (const parsedRow of processChunk(text)) {
      yield parsedRow
    }
  }

  const remaining = decoder.end()
  if (remaining) {
    for (const parsedRow of processChunk(remaining)) {
      yield parsedRow
    }
  }

  if (pendingQuote) {
    inQuotes = false
    pendingQuote = false
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    if (row.length > 1 || row[0] !== "") {
      yield row
    }
  }
}

interface CsvColumnMap {
  word: number
  phonetic: number
  definition: number
  translation: number
  pos: number
  collins: number
  oxford: number
  tag: number
  bnc: number
  frq: number
  exchange: number
}

function resolveCsvColumns(header: string[]): CsvColumnMap {
  const indexByName = new Map<string, number>()
  header.forEach((name, idx) => {
    indexByName.set(name.trim().toLowerCase(), idx)
  })
  const word = indexByName.get("word")
  if (word === undefined) {
    throw new Error("Invalid ECDICT CSV: missing required 'word' header column")
  }
  return {
    word,
    phonetic: indexByName.get("phonetic") ?? -1,
    definition: indexByName.get("definition") ?? -1,
    translation: indexByName.get("translation") ?? -1,
    pos: indexByName.get("pos") ?? -1,
    collins: indexByName.get("collins") ?? -1,
    oxford: indexByName.get("oxford") ?? -1,
    tag: indexByName.get("tag") ?? -1,
    bnc: indexByName.get("bnc") ?? -1,
    frq: indexByName.get("frq") ?? -1,
    exchange: indexByName.get("exchange") ?? -1,
  }
}

function rowToEcdictRecord(cols: CsvColumnMap, row: string[]): EcdictRawRecord | null {
  const word = (row[cols.word] ?? "").trim()
  if (!word) return null
  const get = (idx: number) => (idx >= 0 ? row[idx] : undefined)
  return {
    word,
    phonetic: cleanNullable(get(cols.phonetic)),
    definition: decodeEcdictText(get(cols.definition)),
    translation: decodeEcdictText(get(cols.translation)),
    pos: cleanNullable(get(cols.pos)),
    collins: parseIntSafe(get(cols.collins)),
    oxford: parseIntSafe(get(cols.oxford)) > 0 ? 1 : 0,
    tag: cleanNullable(get(cols.tag)),
    bnc: parseIntSafe(get(cols.bnc)),
    frq: parseIntSafe(get(cols.frq)),
    exchange: cleanNullable(get(cols.exchange)),
  }
}

/**
 * Stream an ECDICT CSV source into a compact local SQLite pack atomically (`.tmp` + rename).
 */
export async function importEcdictCsvStreamToSqlite(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  outputPath: string,
  options: EcdictImportOptions = {},
): Promise<EcdictImportResult> {
  const lang = options.lang ?? "en"
  const version = options.version ?? "ecdict-core"
  const filterCore = options.filterCore ?? true
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CORE_ENTRIES
  const coreRankLimit = options.coreRankLimit ?? DEFAULT_CORE_RANK_LIMIT

  mkdirSync(dirname(outputPath), { recursive: true })
  const tmpPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`

  let db: SqliteDatabase | null = null
  let committed = false
  try {
    db = openBetterSqlite3(tmpPath)
    createTargetSchema(db)
    const writer = createBatchWriter(db)

    let cols: CsvColumnMap | null = null
    let processedRows = 0
    let importedEntries = 0

    for await (const rawRow of parseCsvRowsStream(stream, options.signal)) {
      if (!cols) {
        cols = resolveCsvColumns(rawRow)
        continue
      }
      processedRows += 1
      const record = rowToEcdictRecord(cols, rawRow)
      if (!record) continue

      const keep =
        importedEntries < maxEntries &&
        (filterCore
          ? isCoreEcdictRecord(record, coreRankLimit)
          : isValidEcdictWord(record.word) && Boolean(record.translation || record.definition))

      if (keep) {
        writer.addEntry(record)
        importedEntries += 1
      } else {
        writer.addDirectLemmaFromSkippedRow(record.word, record.exchange)
      }

      if (processedRows % 5000 === 0) {
        options.onProgress?.({ processedRows, importedEntries })
      }
    }

    if (!cols) {
      throw new Error("Invalid ECDICT CSV: file is empty")
    }

    writer.flush()
    const installedAt = Date.now()
    const { entryCount, lemmaCount } = finalizeTargetDb(db, {
      lang,
      version,
      sourceUrl: options.sourceUrl,
      installedAt,
    })

    db.close()
    db = null

    options.onProgress?.({ processedRows, importedEntries: entryCount })
    options.beforeCommit?.()
    renameSync(tmpPath, outputPath)
    committed = true

    const sizeBytes = statSync(outputPath).size
    return {
      filePath: outputPath,
      entryCount,
      lemmaCount,
      processedRows,
      sizeBytes,
      installedAt,
      version,
    }
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // Ignore close errors during cleanup
      }
    }
    if (!committed) {
      cleanupTempFiles(tmpPath)
    }
  }
}

export async function importEcdictCsvFileToSqlite(
  csvPath: string,
  outputPath: string,
  options: EcdictImportOptions = {},
): Promise<EcdictImportResult> {
  const stream = createReadStream(csvPath)
  return importEcdictCsvStreamToSqlite(stream, outputPath, options)
}

/**
 * Convert a web `ReadableStream<Uint8Array>` (from `fetch`) into an `AsyncIterable`
 * and stream directly into a compact SQLite pack.
 */
export async function importEcdictWebStreamToSqlite(
  webStream: ReadableStream<Uint8Array>,
  outputPath: string,
  options: EcdictImportOptions = {},
): Promise<EcdictImportResult> {
  const nodeStream = Readable.fromWeb(webStream as never)
  return importEcdictCsvStreamToSqlite(nodeStream, outputPath, options)
}

/**
 * Import an official ECDICT SQLite (`stardict` table) or Suhui SQLite (`entries` table)
 * into a compact local SQLite pack atomically (`.tmp` + rename).
 */
export function importEcdictSqliteToSqlite(
  sourcePath: string,
  outputPath: string,
  options: EcdictImportOptions = {},
): EcdictImportResult {
  const lang = options.lang ?? "en"
  const version = options.version ?? "ecdict-sqlite-core"
  const filterCore = options.filterCore ?? true
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CORE_ENTRIES
  const coreRankLimit = options.coreRankLimit ?? DEFAULT_CORE_RANK_LIMIT

  mkdirSync(dirname(outputPath), { recursive: true })
  const tmpPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`

  let sourceDb: SqliteDatabase | null = null
  let targetDb: SqliteDatabase | null = null
  let committed = false

  try {
    sourceDb = openBetterSqlite3(sourcePath, { readonly: true, fileMustExist: true })
    const tables = new Set(
      (
        sourceDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string
        }>
      ).map((row) => row.name),
    )

    const sourceTable = tables.has("stardict")
      ? "stardict"
      : tables.has("entries")
        ? "entries"
        : null
    if (!sourceTable) {
      throw new Error("Unsupported SQLite dictionary: expected 'stardict' or 'entries' table")
    }

    const columns = new Set(
      (sourceDb.prepare(`PRAGMA table_info(${sourceTable})`).all() as Array<{ name: string }>).map(
        (col) => col.name,
      ),
    )
    if (!columns.has("word")) {
      throw new Error(`Invalid SQLite dictionary table '${sourceTable}': missing 'word' column`)
    }

    const selectCol = (name: string) => (columns.has(name) ? name : `NULL AS ${name}`)
    const query = `
      SELECT
        word,
        ${selectCol("phonetic")},
        ${selectCol("definition")},
        ${selectCol("translation")},
        ${selectCol("pos")},
        ${selectCol("collins")},
        ${selectCol("oxford")},
        ${selectCol("tag")},
        ${selectCol("bnc")},
        ${selectCol("frq")},
        ${selectCol("exchange")}
      FROM ${sourceTable}
    `

    targetDb = openBetterSqlite3(tmpPath)
    createTargetSchema(targetDb)
    const writer = createBatchWriter(targetDb)

    let processedRows = 0
    let importedEntries = 0

    for (const raw of sourceDb.prepare(query).iterate() as IterableIterator<
      Record<string, unknown>
    >) {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Dictionary import aborted")
      }
      processedRows += 1
      const word = typeof raw.word === "string" ? raw.word.trim() : ""
      if (!word) continue

      const record: EcdictRawRecord = {
        word,
        phonetic: cleanNullable(raw.phonetic),
        definition: decodeEcdictText(typeof raw.definition === "string" ? raw.definition : null),
        translation: decodeEcdictText(typeof raw.translation === "string" ? raw.translation : null),
        pos: cleanNullable(raw.pos),
        collins: parseIntSafe(raw.collins),
        oxford: parseIntSafe(raw.oxford) > 0 ? 1 : 0,
        tag: cleanNullable(raw.tag),
        bnc: parseIntSafe(raw.bnc),
        frq: parseIntSafe(raw.frq),
        exchange: cleanNullable(raw.exchange),
      }

      const keep =
        importedEntries < maxEntries &&
        (filterCore
          ? isCoreEcdictRecord(record, coreRankLimit)
          : isValidEcdictWord(record.word) && Boolean(record.translation || record.definition))

      if (keep) {
        writer.addEntry(record)
        importedEntries += 1
      } else {
        writer.addDirectLemmaFromSkippedRow(record.word, record.exchange)
      }

      if (processedRows % 5000 === 0) {
        options.onProgress?.({ processedRows, importedEntries })
      }
    }

    if (tables.has("lemmas")) {
      for (const row of sourceDb
        .prepare("SELECT form, lemma FROM lemmas")
        .iterate() as IterableIterator<{ form?: unknown; lemma?: unknown }>) {
        if (typeof row.form === "string" && typeof row.lemma === "string") {
          writer.addExplicitLemma(row.form, row.lemma)
        }
      }
    }

    writer.flush()
    const installedAt = Date.now()
    const { entryCount, lemmaCount } = finalizeTargetDb(targetDb, {
      lang,
      version,
      sourceUrl: options.sourceUrl,
      installedAt,
    })

    targetDb.close()
    targetDb = null
    sourceDb.close()
    sourceDb = null

    options.onProgress?.({ processedRows, importedEntries: entryCount })
    options.beforeCommit?.()
    renameSync(tmpPath, outputPath)
    committed = true

    const sizeBytes = statSync(outputPath).size
    return {
      filePath: outputPath,
      entryCount,
      lemmaCount,
      processedRows,
      sizeBytes,
      installedAt,
      version,
    }
  } finally {
    if (sourceDb) {
      try {
        sourceDb.close()
      } catch {
        // Ignore close errors
      }
    }
    if (targetDb) {
      try {
        targetDb.close()
      } catch {
        // Ignore close errors
      }
    }
    if (!committed) {
      cleanupTempFiles(tmpPath)
    }
  }
}
