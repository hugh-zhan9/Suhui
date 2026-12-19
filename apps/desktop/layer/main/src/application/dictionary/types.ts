export type DictionarySourceFormat = "ecdict-csv" | "ecdict-sqlite"

export interface DictionaryPackMeta {
  lang: string
  name: string
  description: string
  license: string
  sourceUrl: string
  sourceFormat: DictionarySourceFormat
  version: string
  approxDownloadBytes?: number
  approxInstalledBytes?: number
}

export interface DictionaryDownloadProgress {
  phase: "downloading" | "importing" | "installing" | "done"
  downloadedBytes: number
  totalBytes: number | null
  percent: number | null
  processedEntries?: number
}

export interface DictionaryPackStatus {
  lang: string
  meta: DictionaryPackMeta
  installed: boolean
  downloading: boolean
  filePath: string
  sizeBytes: number | null
  entryCount: number | null
  lemmaCount: number | null
  installedAt: number | null
  version: string | null
  progress?: DictionaryDownloadProgress
  error?: string
}

export type DictionaryExchangeCode = "p" | "d" | "i" | "3" | "r" | "t" | "s" | "0" | "1"

export interface ParsedEcdictExchange {
  lemma?: string
  formCodes?: string
  forms: Array<{ type: Exclude<DictionaryExchangeCode, "0" | "1">; word: string }>
}

export type DictionaryLookupMatchSource =
  | "exact"
  | "lowercase"
  | "lemma_table"
  | "rule_lemmatizer"
  | "sw"

export interface DictionaryEntry {
  word: string
  lemma: string
  phonetic: string | null
  pos: string | null
  translation: string | null
  definition: string | null
  collins: number | null
  oxford: boolean
  exchange: string | null
  tag?: string | null
  frq?: number | null
  matchedBy?: DictionaryLookupMatchSource
}

export interface TokenSpan {
  text: string
  normalized: string
  start: number
  end: number
}

export type LemmaLookupFn = (form: string) => string | null

export interface LanguageTokenizer {
  readonly lang: string
  normalize: (input: string) => string
  tokenize: (text: string) => TokenSpan[]
  expandContractions: (input: string) => string[]
  lemmatize: (word: string, lookupLemma?: LemmaLookupFn) => string
  lemmatizeCandidates: (word: string, lookupLemma?: LemmaLookupFn) => string[]
}

export interface SqlitePreparedStatement {
  get: (...params: unknown[]) => unknown
  all: (...params: unknown[]) => unknown[]
  run: (...params: unknown[]) => { changes: number; lastInsertRowid: number | bigint }
  iterate: (...params: unknown[]) => IterableIterator<unknown>
}

export interface SqliteDatabase {
  exec: (sql: string) => void
  prepare: (sql: string) => SqlitePreparedStatement
  pragma: (source: string) => unknown
  transaction: <T extends (...args: never[]) => unknown>(fn: T) => T
  close: () => void
}
