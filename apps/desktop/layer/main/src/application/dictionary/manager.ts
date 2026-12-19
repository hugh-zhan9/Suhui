import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs"

import { extname, join } from "pathe"

import { getMainRuntime, hasMainRuntime } from "~/runtime/registry"

import {
  detectSqliteMagic,
  importEcdictCsvFileToSqlite,
  importEcdictCsvStreamToSqlite,
  importEcdictSqliteToSqlite,
} from "./ecdict-importer"
import { openBetterSqlite3 } from "./sqlite-loader"
import {
  getLanguageTokenizer,
  normalizeLanguageCode,
  parseEcdictExchange,
  stripWord,
} from "./tokenizer"
import type {
  DictionaryDownloadProgress,
  DictionaryEntry,
  DictionaryLookupMatchSource,
  DictionaryPackMeta,
  DictionaryPackStatus,
  SqliteDatabase,
  SqlitePreparedStatement,
} from "./types"

const VALID_LANG_CODE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000
const DEFAULT_IDLE_CHUNK_TIMEOUT_MS = 30_000
const AUTO_CORE_FILTER_SIZE_THRESHOLD_BYTES = 5 * 1024 * 1024

/**
 * Verified reachable MIT-licensed official skywind3000/ECDICT raw CSV source.
 * Verified via HTTP/2 200 HEAD check (66,009,548 bytes uncompressed; gzip-transferred).
 */
export const OFFICIAL_ECDICT_EN_CSV_URL =
  "https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv"

export const BUILT_IN_DICTIONARY_PACKS: Readonly<Record<string, DictionaryPackMeta>> = {
  en: {
    lang: "en",
    name: "English Core (ECDICT)",
    description:
      "MIT-licensed ECDICT core vocabulary (~70k-90k high-frequency words, phonetics, Collins/Oxford markers, and lemma inflections)",
    license: "MIT",
    sourceUrl: OFFICIAL_ECDICT_EN_CSV_URL,
    sourceFormat: "ecdict-csv",
    version: "ecdict-1.0.28-core",
    approxDownloadBytes: 66_009_548,
    approxInstalledBytes: 18_000_000,
  },
}

interface RawEntryRow {
  word: string
  sw: string
  phonetic: string | null
  definition: string | null
  translation: string | null
  pos: string | null
  collins: number | null
  oxford: number | null
  tag: string | null
  frq: number | null
  exchange: string | null
}

interface OpenedPackHandle {
  db: SqliteDatabase
  filePath: string
  mtimeMs: number
  size: number
  exactStmt: SqlitePreparedStatement
  nocaseStmt: SqlitePreparedStatement
  swStmt: SqlitePreparedStatement
  lemmaStmt: SqlitePreparedStatement | null
  metaStmt: SqlitePreparedStatement | null
}

interface ActiveDownloadState {
  progress: DictionaryDownloadProgress
}

export interface DictionaryManagerOptions {
  dictionariesDir?: string
  fetchImpl?: typeof globalThis.fetch
  downloadTimeoutMs?: number
  idleChunkTimeoutMs?: number
}

export interface DownloadPackOptions {
  signal?: AbortSignal
  timeoutMs?: number
  idleChunkTimeoutMs?: number
  urlOverride?: string
  filterCore?: boolean
}

export interface ImportLocalPackOptions {
  filterCore?: boolean
  version?: string
  onProgress?: (progress: DictionaryDownloadProgress) => void
  signal?: AbortSignal
}

function assertValidLang(lang: string): string {
  const normalized = normalizeLanguageCode(lang)
  if (!VALID_LANG_CODE_RE.test(normalized)) {
    throw new Error(`Invalid dictionary language code: "${lang}"`)
  }
  return normalized
}

function createCustomPackMeta(lang: string): DictionaryPackMeta {
  return {
    lang,
    name: `Custom Dictionary (${lang})`,
    description: `Locally imported offline SQLite dictionary pack for ${lang}`,
    license: "Custom",
    sourceUrl: "",
    sourceFormat: "ecdict-sqlite",
    version: "local",
  }
}

function toDictionaryEntry(
  row: RawEntryRow,
  matchedBy: DictionaryLookupMatchSource,
  resolvedLemma?: string,
): DictionaryEntry {
  const exchangeLemma = parseEcdictExchange(row.exchange).lemma
  const lemma = (resolvedLemma ?? exchangeLemma ?? row.word).toLowerCase()
  const collins = typeof row.collins === "number" && row.collins > 0 ? row.collins : null
  const frq = typeof row.frq === "number" && row.frq > 0 ? row.frq : null
  return {
    word: row.word,
    lemma,
    phonetic: row.phonetic || null,
    pos: row.pos || null,
    translation: row.translation || null,
    definition: row.definition || null,
    collins,
    oxford: Boolean(row.oxford),
    exchange: row.exchange || null,
    tag: row.tag || null,
    frq,
    matchedBy,
  }
}

async function* readWebBodyWithProgress(
  body: ReadableStream<Uint8Array>,
  totalBytes: number | null,
  idleTimeoutMs: number,
  signal: AbortSignal,
  onBytes: (downloadedBytes: number) => void,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  let downloadedBytes = 0
  let lastEmitAt = 0
  let finished = false

  const abortError = () =>
    signal.reason instanceof Error ? signal.reason : new Error("Download aborted")

  let rejectAbort: ((error: Error) => void) | null = null
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject
  })
  // Prevent unhandled rejection if abort fires when not awaiting abortPromise
  abortPromise.catch(() => {})

  const onAbort = () => {
    rejectAbort?.(abortError())
  }
  if (signal.aborted) {
    onAbort()
  } else {
    signal.addEventListener("abort", onAbort, { once: true })
  }

  const readWithIdleTimeout = async () => {
    if (signal.aborted) throw abortError()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(
          `Dictionary download stalled for ${Math.round(idleTimeoutMs / 1000)}s`,
        )
        err.name = "TimeoutError"
        reject(err)
      }, idleTimeoutMs)
    })
    try {
      return await Promise.race([reader.read(), timeoutPromise, abortPromise])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  try {
    while (true) {
      const { value, done } = await readWithIdleTimeout()
      if (done) {
        finished = true
        break
      }
      if (value && value.byteLength > 0) {
        downloadedBytes += value.byteLength
        const now = Date.now()
        if (now - lastEmitAt >= 120 || (totalBytes !== null && downloadedBytes >= totalBytes)) {
          lastEmitAt = now
          onBytes(downloadedBytes)
        }
        yield value
      }
    }
    onBytes(downloadedBytes)
  } finally {
    signal.removeEventListener("abort", onAbort)
    if (!finished) {
      await reader.cancel().catch(() => {})
    }
    reader.releaseLock()
  }
}

export class DictionaryManager {
  private readonly customDir?: string
  private readonly fetchImpl?: typeof globalThis.fetch
  private readonly defaultTimeoutMs: number
  private readonly defaultIdleTimeoutMs: number
  private readonly handles = new Map<string, OpenedPackHandle>()
  private readonly activeDownloads = new Map<string, ActiveDownloadState>()
  private readonly lastErrors = new Map<string, string>()

  constructor(options: DictionaryManagerOptions = {}) {
    this.customDir = options.dictionariesDir
    this.fetchImpl = options.fetchImpl
    this.defaultTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
    this.defaultIdleTimeoutMs = options.idleChunkTimeoutMs ?? DEFAULT_IDLE_CHUNK_TIMEOUT_MS
  }

  getDictionariesDir(): string {
    if (this.customDir) return this.customDir
    return join(getMainRuntime().getUserDataPath(), "dictionaries")
  }

  getPackFilePath(lang: string): string {
    const normalized = assertValidLang(lang)
    return join(this.getDictionariesDir(), `${normalized}.sqlite`)
  }

  private getFetchImpl(): typeof globalThis.fetch {
    if (this.fetchImpl) return this.fetchImpl
    if (hasMainRuntime()) {
      return (input, init) => getMainRuntime().fetchFeed(String(input), init ?? {})
    }
    return globalThis.fetch
  }

  private closeHandle(lang: string) {
    const existing = this.handles.get(lang)
    if (!existing) return
    this.handles.delete(lang)
    try {
      existing.db.close()
    } catch {
      // Ignore close errors
    }
  }

  close() {
    for (const lang of this.handles.keys()) {
      this.closeHandle(lang)
    }
  }

  private openPackHandle(lang: string): OpenedPackHandle | null {
    const filePath = this.getPackFilePath(lang)
    if (!existsSync(filePath)) {
      this.closeHandle(lang)
      return null
    }

    let mtimeMs: number
    let size: number
    try {
      const stat = statSync(filePath)
      mtimeMs = stat.mtimeMs
      size = stat.size
    } catch {
      this.closeHandle(lang)
      return null
    }

    const cached = this.handles.get(lang)
    if (
      cached &&
      cached.filePath === filePath &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size
    ) {
      return cached
    }
    if (cached) this.closeHandle(lang)

    const db = openBetterSqlite3(filePath, { readonly: true, fileMustExist: true })
    try {
      const tableNames = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string
          }>
        ).map((row) => row.name),
      )
      const handle: OpenedPackHandle = {
        db,
        filePath,
        mtimeMs,
        size,
        exactStmt: db.prepare(
          "SELECT word, sw, phonetic, definition, translation, pos, collins, oxford, tag, frq, exchange FROM entries WHERE word = ? LIMIT 1",
        ),
        nocaseStmt: db.prepare(
          "SELECT word, sw, phonetic, definition, translation, pos, collins, oxford, tag, frq, exchange FROM entries WHERE word = ? COLLATE NOCASE LIMIT 1",
        ),
        swStmt: db.prepare(
          "SELECT word, sw, phonetic, definition, translation, pos, collins, oxford, tag, frq, exchange FROM entries WHERE sw = ? LIMIT 1",
        ),
        lemmaStmt: tableNames.has("lemmas")
          ? db.prepare("SELECT lemma FROM lemmas WHERE form = ? LIMIT 1")
          : null,
        metaStmt: tableNames.has("meta") ? db.prepare("SELECT key, value FROM meta") : null,
      }
      this.handles.set(lang, handle)
      return handle
    } catch (error) {
      try {
        db.close()
      } catch {
        // Ignore
      }
      throw error
    }
  }

  private readPackMetadata(handle: OpenedPackHandle): {
    entryCount: number | null
    lemmaCount: number | null
    installedAt: number | null
    version: string | null
  } {
    const meta = new Map<string, string>()
    if (handle.metaStmt) {
      try {
        for (const row of handle.metaStmt.all() as Array<{ key: string; value: string }>) {
          meta.set(row.key, row.value)
        }
      } catch {
        // Fallback below
      }
    }

    let entryCount = meta.has("entry_count") ? Number(meta.get("entry_count")) : null
    if (entryCount === null || !Number.isFinite(entryCount)) {
      const row = handle.db.prepare("SELECT COUNT(*) AS count FROM entries").get() as
        | { count: number }
        | undefined
      entryCount = row ? Number(row.count) : null
    }

    let lemmaCount = meta.has("lemma_count") ? Number(meta.get("lemma_count")) : null
    if (lemmaCount === null || !Number.isFinite(lemmaCount)) {
      try {
        const row = handle.db.prepare("SELECT COUNT(*) AS count FROM lemmas").get() as
          | { count: number }
          | undefined
        lemmaCount = row ? Number(row.count) : null
      } catch {
        lemmaCount = null
      }
    }

    const installedAtRaw = meta.has("installed_at") ? Number(meta.get("installed_at")) : null
    const installedAt =
      installedAtRaw !== null && Number.isFinite(installedAtRaw)
        ? installedAtRaw
        : Math.round(handle.mtimeMs)
    const version = meta.get("version") ?? null

    return { entryCount, lemmaCount, installedAt, version }
  }

  getPackStatus(lang: string): DictionaryPackStatus {
    const normalized = assertValidLang(lang)
    const meta = BUILT_IN_DICTIONARY_PACKS[normalized] ?? createCustomPackMeta(normalized)
    const filePath = this.getPackFilePath(normalized)
    const activeDownload = this.activeDownloads.get(normalized)
    const lastError = this.lastErrors.get(normalized)

    if (!existsSync(filePath)) {
      return {
        lang: normalized,
        meta,
        installed: false,
        downloading: Boolean(activeDownload),
        filePath,
        sizeBytes: null,
        entryCount: null,
        lemmaCount: null,
        installedAt: null,
        version: null,
        ...(activeDownload ? { progress: activeDownload.progress } : {}),
        ...(lastError ? { error: lastError } : {}),
      }
    }

    const stat = statSync(filePath)
    let entryCount: number | null = null
    let lemmaCount: number | null = null
    let installedAt: number | null = Math.round(stat.mtimeMs)
    let version: string | null = null
    let readError: string | undefined

    try {
      const handle = this.openPackHandle(normalized)
      if (handle) {
        const info = this.readPackMetadata(handle)
        entryCount = info.entryCount
        lemmaCount = info.lemmaCount
        installedAt = info.installedAt
        version = info.version
      }
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error)
    }

    return {
      lang: normalized,
      meta,
      installed: readError === undefined,
      downloading: Boolean(activeDownload),
      filePath,
      sizeBytes: stat.size,
      entryCount,
      lemmaCount,
      installedAt,
      version,
      ...(activeDownload ? { progress: activeDownload.progress } : {}),
      ...(readError || lastError ? { error: readError ?? lastError } : {}),
    }
  }

  listPacks(): DictionaryPackStatus[] {
    const langs = new Set<string>(Object.keys(BUILT_IN_DICTIONARY_PACKS))
    const dir = this.getDictionariesDir()
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".sqlite")) continue
        const lang = entry.name.slice(0, -".sqlite".length)
        if (VALID_LANG_CODE_RE.test(lang)) {
          langs.add(lang)
        }
      }
    }
    return [...langs].sort().map((lang) => this.getPackStatus(lang))
  }

  async downloadPack(
    lang: string,
    onProgress?: (progress: DictionaryDownloadProgress) => void,
    options: DownloadPackOptions = {},
  ): Promise<DictionaryPackStatus> {
    const normalized = assertValidLang(lang)
    const meta = BUILT_IN_DICTIONARY_PACKS[normalized]
    const downloadUrl = options.urlOverride ?? meta?.sourceUrl
    if (!downloadUrl) {
      throw new Error(`No downloadable dictionary pack is registered for language "${normalized}"`)
    }
    if (this.activeDownloads.has(normalized)) {
      throw new Error(`Dictionary pack "${normalized}" is already downloading`)
    }

    const dir = this.getDictionariesDir()
    mkdirSync(dir, { recursive: true })
    const targetPath = this.getPackFilePath(normalized)

    const controller = new AbortController()
    const totalTimeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    const idleTimeoutMs = options.idleChunkTimeoutMs ?? this.defaultIdleTimeoutMs
    const overallTimer = setTimeout(() => {
      const err = new Error(
        `Dictionary pack "${normalized}" download timed out after ${Math.round(totalTimeoutMs / 1000)}s`,
      )
      err.name = "TimeoutError"
      controller.abort(err)
    }, totalTimeoutMs)

    const onExternalAbort = () => {
      controller.abort(
        options.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error("Dictionary download aborted"),
      )
    }
    if (options.signal) {
      if (options.signal.aborted) {
        onExternalAbort()
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true })
      }
    }

    const initialProgress: DictionaryDownloadProgress = {
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: meta?.approxDownloadBytes ?? null,
      percent: 0,
    }
    this.activeDownloads.set(normalized, { progress: initialProgress })
    this.lastErrors.delete(normalized)

    const emitProgress = (next: DictionaryDownloadProgress) => {
      this.activeDownloads.set(normalized, { progress: next })
      onProgress?.(next)
    }
    emitProgress(initialProgress)

    try {
      const fetchImpl = this.getFetchImpl()
      const response = await fetchImpl(downloadUrl, {
        method: "GET",
        signal: controller.signal,
      })

      if (!response.ok) {
        throw new Error(
          `Failed to download dictionary pack "${normalized}" (HTTP ${response.status})`,
        )
      }
      if (!response.body) {
        throw new Error(`Dictionary download response for "${normalized}" has no body`)
      }

      const contentLengthHeader = response.headers.get("content-length")
      const parsedLength = contentLengthHeader
        ? Number.parseInt(contentLengthHeader, 10)
        : Number.NaN
      const totalBytes =
        Number.isFinite(parsedLength) && parsedLength > 0
          ? parsedLength
          : (meta?.approxDownloadBytes ?? null)

      let downloadedBytes = 0
      const byteStream = readWebBodyWithProgress(
        response.body,
        totalBytes,
        idleTimeoutMs,
        controller.signal,
        (bytes) => {
          downloadedBytes = bytes
          const percent =
            totalBytes && totalBytes > 0
              ? Math.min(99, Math.round((bytes / totalBytes) * 100))
              : null
          emitProgress({
            phase: "downloading",
            downloadedBytes: bytes,
            totalBytes,
            percent,
          })
        },
      )

      const result = await importEcdictCsvStreamToSqlite(byteStream, targetPath, {
        lang: normalized,
        version: meta?.version ?? "ecdict-core",
        sourceUrl: downloadUrl,
        filterCore: options.filterCore ?? true,
        signal: controller.signal,
        onProgress: ({ importedEntries }) => {
          const percent =
            totalBytes && totalBytes > 0
              ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
              : null
          emitProgress({
            phase: "importing",
            downloadedBytes,
            totalBytes,
            percent,
            processedEntries: importedEntries,
          })
        },
        beforeCommit: () => {
          emitProgress({
            phase: "installing",
            downloadedBytes,
            totalBytes,
            percent: 99,
          })
          this.closeHandle(normalized)
        },
      })

      emitProgress({
        phase: "done",
        downloadedBytes: Math.max(downloadedBytes, result.sizeBytes),
        totalBytes: Math.max(totalBytes ?? 0, downloadedBytes, result.sizeBytes) || null,
        percent: 100,
        processedEntries: result.entryCount,
      })

      this.activeDownloads.delete(normalized)
      return this.getPackStatus(normalized)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastErrors.set(normalized, message)
      throw error
    } finally {
      clearTimeout(overallTimer)
      options.signal?.removeEventListener("abort", onExternalAbort)
      this.activeDownloads.delete(normalized)
    }
  }

  async importLocalPack(
    lang: string,
    filePath: string,
    options: ImportLocalPackOptions = {},
  ): Promise<DictionaryPackStatus> {
    const normalized = assertValidLang(lang)
    if (this.activeDownloads.has(normalized)) {
      throw new Error(`Dictionary pack "${normalized}" is currently downloading`)
    }
    if (!existsSync(filePath)) {
      throw new Error(`Local dictionary file does not exist: ${filePath}`)
    }

    const stat = statSync(filePath)
    if (!stat.isFile()) {
      throw new Error(`Local dictionary path is not a file: ${filePath}`)
    }

    const dir = this.getDictionariesDir()
    mkdirSync(dir, { recursive: true })
    const targetPath = this.getPackFilePath(normalized)

    const isSqlite =
      detectSqliteMagic(filePath) ||
      [".sqlite", ".sqlite3", ".db"].includes(extname(filePath).toLowerCase())

    // Auto-apply core filtering for full-size ECDICT dumps (>= 5MB), while importing
    // all valid rows for smaller custom local CSV/SQLite packs unless explicitly set.
    const filterCore = options.filterCore ?? stat.size >= AUTO_CORE_FILTER_SIZE_THRESHOLD_BYTES

    const meta = BUILT_IN_DICTIONARY_PACKS[normalized]
    const version = options.version ?? (meta ? `${meta.version}-local` : "local")

    this.lastErrors.delete(normalized)
    options.onProgress?.({
      phase: "importing",
      downloadedBytes: stat.size,
      totalBytes: stat.size,
      percent: 0,
    })

    try {
      const importOptions = {
        lang: normalized,
        version,
        filterCore,
        signal: options.signal,
        onProgress: ({ importedEntries }: { processedRows: number; importedEntries: number }) => {
          options.onProgress?.({
            phase: "importing",
            downloadedBytes: stat.size,
            totalBytes: stat.size,
            percent: null,
            processedEntries: importedEntries,
          })
        },
        beforeCommit: () => {
          options.onProgress?.({
            phase: "installing",
            downloadedBytes: stat.size,
            totalBytes: stat.size,
            percent: 99,
          })
          this.closeHandle(normalized)
        },
      }

      const result = isSqlite
        ? importEcdictSqliteToSqlite(filePath, targetPath, importOptions)
        : await importEcdictCsvFileToSqlite(filePath, targetPath, importOptions)

      options.onProgress?.({
        phase: "done",
        downloadedBytes: stat.size,
        totalBytes: stat.size,
        percent: 100,
        processedEntries: result.entryCount,
      })

      return this.getPackStatus(normalized)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastErrors.set(normalized, message)
      throw error
    }
  }

  removePack(lang: string): boolean {
    const normalized = assertValidLang(lang)
    if (this.activeDownloads.has(normalized)) {
      throw new Error(`Cannot remove dictionary pack "${normalized}" while downloading`)
    }
    this.closeHandle(normalized)
    this.lastErrors.delete(normalized)

    const targetPath = this.getPackFilePath(normalized)
    const existed = existsSync(targetPath)
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        rmSync(`${targetPath}${suffix}`, { force: true })
      } catch {
        // Ignore cleanup errors
      }
    }
    return existed
  }

  /**
   * Resolve a word's canonical lemma using the installed pack's `lemmas` table
   * with rule-based lemmatizer fallback.
   */
  lookupLemma(word: string, lang = "en"): string {
    const normalizedLang = assertValidLang(lang)
    const tokenizer = getLanguageTokenizer(normalizedLang)
    const normalizedWord = tokenizer.normalize(word)
    if (!normalizedWord) return ""

    const handle = this.openPackHandle(normalizedLang)
    const dbLookup = handle?.lemmaStmt
      ? (form: string) => {
          const row = handle.lemmaStmt!.get(form) as { lemma?: string } | undefined
          return row?.lemma ?? null
        }
      : undefined

    return tokenizer.lemmatize(normalizedWord, dbLookup)
  }

  /**
   * `<1ms` read-only SQLite lookup:
   * exact match -> lowercase -> `lemmas` table -> rule lemmatizer -> `sw` fallback.
   */
  lookup(word: string, lang = "en"): DictionaryEntry | null {
    const trimmed = word.trim()
    if (!trimmed) return null

    const normalizedLang = assertValidLang(lang)
    const handle = this.openPackHandle(normalizedLang)
    if (!handle) return null

    // 1. Exact match on raw trimmed input
    const exactRow = handle.exactStmt.get(trimmed) as RawEntryRow | undefined
    if (exactRow) {
      return toDictionaryEntry(exactRow, "exact")
    }

    const tokenizer = getLanguageTokenizer(normalizedLang)
    const normalizedWord = tokenizer.normalize(trimmed)
    if (!normalizedWord) return null

    // 2. Lowercase / normalized match
    if (normalizedWord !== trimmed) {
      const lowerExact = handle.exactStmt.get(normalizedWord) as RawEntryRow | undefined
      if (lowerExact) {
        return toDictionaryEntry(lowerExact, "lowercase")
      }
    }
    const nocaseRow = handle.nocaseStmt.get(normalizedWord) as RawEntryRow | undefined
    if (nocaseRow) {
      return toDictionaryEntry(nocaseRow, "lowercase")
    }

    // 3. Authoritative `lemmas` table lookup (including possessive-stripped form)
    const dbLookupLemma = (form: string): string | null => {
      if (!handle.lemmaStmt) return null
      const lemmaRow = handle.lemmaStmt.get(form) as { lemma?: string } | undefined
      return lemmaRow?.lemma ?? null
    }

    const lemmaFormsToCheck = [normalizedWord]
    if (normalizedWord.endsWith("'s")) lemmaFormsToCheck.push(normalizedWord.slice(0, -2))
    else if (normalizedWord.endsWith("s'")) lemmaFormsToCheck.push(normalizedWord.slice(0, -1))

    for (const form of lemmaFormsToCheck) {
      const mappedLemma = dbLookupLemma(form)
      if (!mappedLemma) continue
      const lemmaEntry =
        (handle.exactStmt.get(mappedLemma) as RawEntryRow | undefined) ??
        (handle.nocaseStmt.get(mappedLemma) as RawEntryRow | undefined)
      if (lemmaEntry) {
        return toDictionaryEntry(lemmaEntry, "lemma_table", mappedLemma)
      }
    }

    // 4. Rule-based lemmatizer fallback (irregulars, suffixes, contractions, phrasal verbs)
    const candidates = tokenizer.lemmatizeCandidates(normalizedWord, dbLookupLemma)
    for (const candidate of candidates) {
      if (candidate === normalizedWord) continue
      const candidateEntry =
        (handle.exactStmt.get(candidate) as RawEntryRow | undefined) ??
        (handle.nocaseStmt.get(candidate) as RawEntryRow | undefined)
      if (candidateEntry) {
        return toDictionaryEntry(candidateEntry, "rule_lemmatizer", candidateEntry.word)
      }
    }

    // 5. Strip-word (`sw`) fuzzy fallback for hyphen/space variants (e.g. "long time" <-> "long-time")
    const sw = stripWord(normalizedWord)
    if (sw.length >= 2) {
      const swRow = handle.swStmt.get(sw) as RawEntryRow | undefined
      if (swRow) {
        return toDictionaryEntry(swRow, "sw")
      }
    }

    return null
  }
}

export const dictionaryManager = new DictionaryManager()
