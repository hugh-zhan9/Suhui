export type VocabStatus = "new" | "learning" | "mastered"

export type VocabReviewRating = "again" | "hard" | "good" | "easy"

export type VocabContextSource = "rss" | "readability" | "x_reply"

export type VocabSourceFilter = "all" | "rss" | "x"

export interface VocabReviewState {
  stability: number
  difficulty: number
  intervalDays: number
  lapses: number
  lastRating?: VocabReviewRating
}

export interface VocabItem {
  id: string
  lang: string
  term: string
  lemma: string
  phonetic: string | null
  dictSummary: string | null
  aiNote: string | null
  status: VocabStatus
  reviewCount: number
  reviewState: VocabReviewState | null
  dueAt: number | null
  lastReviewedAt: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface VocabContext {
  id: string
  vocabId: string
  entryId: string
  source: VocabContextSource
  sentence: string
  translation: string | null
  quote: string
  prefix: string
  suffix: string
  startOffset: number | null
  endOffset: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface VocabContextWithEntry extends VocabContext {
  articleId: string | null
  articleTitle: string | null
  articleUrl: string | null
  feedId: string | null
  feedTitle: string | null
  feedUrl: string | null
}

export interface VocabItemWithContexts extends VocabItem {
  contexts: VocabContextWithEntry[]
}

export interface VocabUpsertInput {
  id?: string
  lang: string
  term: string
  lemma: string
  phonetic?: string | null
  dictSummary?: string | null
  aiNote?: string | null
  status?: VocabStatus
  reviewCount?: number
  reviewState?: VocabReviewState | null
  dueAt?: number | null
  lastReviewedAt?: number | null
  now?: number
}

export interface VocabUpdateInput {
  term?: string
  phonetic?: string | null
  dictSummary?: string | null
  aiNote?: string | null
  status?: VocabStatus
  reviewCount?: number
  reviewState?: VocabReviewState | null
  dueAt?: number | null
  lastReviewedAt?: number | null
  updatedAt?: number
}

export interface VocabContextAttachInput {
  id?: string
  vocabId: string
  entryId: string
  source: VocabContextSource
  sentence: string
  translation?: string | null
  quote: string
  prefix?: string
  suffix?: string
  startOffset?: number | null
  endOffset?: number | null
  now?: number
}

export interface VocabListQuery {
  lang?: string
  status?: VocabStatus
  sourceType?: VocabSourceFilter
  query?: string
  limit?: number
  offset?: number
  includeDeleted?: boolean
}

export interface VocabListResult {
  items: VocabItemWithContexts[]
  total: number
}

export interface VocabDueQuery {
  now?: number
  lang?: string
  limit?: number
  includeNew?: boolean
}

export interface DictionaryEntry {
  word: string
  lemma: string
  lang: string
  phonetic: string | null
  pos: string | null
  translation: string | null
  definition: string | null
  collins: number | null
  oxford: boolean
  tag: string | null
  frq: number | null
  exchange: string | null
}

export type DictionaryPackState = "not_installed" | "downloading" | "installed" | "error"

export interface DictionaryPackMeta {
  lang: string
  name: string
  source: string
  license: string
  version: string
  estimatedSizeBytes: number
}

export interface DictionaryPackStatus {
  lang: string
  name: string
  state: DictionaryPackState
  installed: boolean
  filePath: string | null
  fileSizeBytes: number | null
  entryCount: number | null
  version: string | null
  updatedAt: number | null
  downloadProgress?: number | null
  error?: string | null
}

export interface AiContextExplanationInput {
  term: string
  sentence: string
  paragraph?: string
  lang: string
  targetLanguage: string
}

export interface AiContextExplanation {
  term: string
  lang: string
  contextMeaning: string
  slangOrNuance?: string | null
  grammarNotes?: string | null
  examples: string[]
  rawMarkdown: string
}

export interface VocabSyncDelta {
  serverTime: number
  since: number
  items: VocabItem[]
  contexts: VocabContext[]
}

export interface VocabSyncMutation {
  items?: VocabItem[]
  contexts?: VocabContext[]
}
