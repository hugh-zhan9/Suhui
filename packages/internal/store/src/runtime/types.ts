import type { SupportedActionLanguage } from "@suhui/shared"
import type {
  AiContextExplanation,
  DictionaryEntry,
  DictionaryPackStatus,
  VocabContextSource,
  VocabContextWithEntry,
  VocabItemWithContexts,
  VocabListQuery,
  VocabListResult,
  VocabReviewRating,
  VocabSourceFilter,
  VocabStatus,
} from "@suhui/shared/vocab"
import type { XAccountConnectionState, XAccountStatus, XListSummary } from "@suhui/shared/x"

export interface RuntimeDictionaryDownloadProgress {
  phase: "downloading" | "importing" | "installing" | "done"
  downloadedBytes: number
  totalBytes: number | null
  percent: number | null
  processedEntries?: number
}

export interface RuntimeDictionaryPackStatus extends DictionaryPackStatus {
  description: string
  source: string
  license: string
  estimatedSizeBytes: number | null
  lemmaCount: number | null
  progress?: RuntimeDictionaryDownloadProgress | null
}

export interface RuntimeLookupDictionaryEntry extends DictionaryEntry {
  matchedBy?: "exact" | "lowercase" | "lemma_table" | "rule_lemmatizer" | "sw"
}

export interface RuntimeVocabLookupResult {
  entry: RuntimeLookupDictionaryEntry | null
  normalizedTerm: string
  lemma: string
  existingItem: VocabItemWithContexts | null
}

export interface RuntimeVocabListInput extends VocabListQuery {
  cursor?: string | number | null
}

export interface RuntimeVocabListPageResult extends VocabListResult {
  offset: number
  limit: number
  nextCursor: string | null
  hasMore: boolean
}

export interface RuntimeVocabContextInput {
  id?: string
  entryId: string
  source?: VocabContextSource
  sentence: string
  translation?: string | null
  quote?: string
  prefix?: string
  suffix?: string
  startOffset?: number | null
  endOffset?: number | null
}

export interface RuntimeSaveWordInput {
  id?: string
  term: string
  lang?: string
  lemma?: string
  phonetic?: string | null
  dictSummary?: string | null
  aiNote?: string | null
  status?: VocabStatus
  context?: RuntimeVocabContextInput | null
}

export interface RuntimeSaveWordResult {
  item: VocabItemWithContexts
  context: VocabContextWithEntry | null
  created: boolean
}

export interface RuntimeUpdateVocabInput {
  term?: string
  phonetic?: string | null
  dictSummary?: string | null
  aiNote?: string | null
  status?: VocabStatus
}

export interface RuntimeVocabEchoContext {
  id: string
  entryId: string
  source: VocabContextSource
  sentence: string
  translation: string | null
  quote: string
  articleTitle: string | null
  articleUrl: string | null
  feedId: string | null
  createdAt: number
}

export interface RuntimeVocabEchoItem {
  id: string
  lang: string
  term: string
  lemma: string
  phonetic: string | null
  dictSummary: string | null
  aiNote: string | null
  status: Exclude<VocabStatus, "mastered">
  contexts: RuntimeVocabEchoContext[]
}

export interface RuntimeVocabReviewSchedule {
  status: VocabStatus
  reviewCount: number
  lapses: number
  stability: number
  difficulty: number
  dueAt: number
  lastReviewedAt: number
  intervalDays: number
  retrievability: number
}

export interface RuntimeVocabDueReviewItem extends VocabItemWithContexts {
  schedulePreview: Record<VocabReviewRating, RuntimeVocabReviewSchedule>
}

export interface RuntimeReviewVocabOptions {
  now?: number
  requestRetention?: number
}

export interface RuntimeReviewVocabResult {
  item: VocabItemWithContexts
  schedule: RuntimeVocabReviewSchedule
  schedulePreview: Record<VocabReviewRating, RuntimeVocabReviewSchedule>
}

export interface RuntimeVocabExplainInContextInput {
  term: string
  sentence: string
  paragraph?: string
  lang?: string
  targetLanguage?: SupportedActionLanguage
  saveToVocabId?: string
  saveNoteMode?: "append" | "replace"
}

export interface RuntimeVocabExplainInContextResult {
  explanation: AiContextExplanation
  savedItem: VocabItemWithContexts | null
}

export type RuntimeVocabExportFormat = "anki-tsv" | "markdown"

export interface RuntimeExportVocabInput {
  format: RuntimeVocabExportFormat
  lang?: string
  status?: VocabStatus
  sourceType?: VocabSourceFilter
  query?: string
  title?: string
  groupBy?: "lang" | "status" | "none"
  includeHeader?: boolean
}

export interface RuntimeExportVocabResult {
  filename: string
  mimeType: string
  content: string
  itemCount: number
}

export type RuntimePickAndImportDictionaryPackResult =
  | { canceled: true }
  | { canceled: false; pack: RuntimeDictionaryPackStatus }

export interface RuntimeXAccountStatus extends XAccountStatus {
  accountId?: string | null
  isPrimary?: boolean
  status: XAccountConnectionState
  userId?: string | null
  rateLimitResetAt: number | null
}

export type RuntimeXAccountItem = RuntimeXAccountStatus & { accountId: string; isPrimary: boolean }
export type RuntimeXAccountsListResult = {
  accounts: RuntimeXAccountItem[]
  primaryAccountId: string | null
}

export interface RuntimeXSaveSessionInput {
  accountId?: string | null
  setPrimary?: boolean
  authToken?: string
  ct0?: string
  cookieHeader?: string
  userId?: string | null
  userHandle?: string | null
  userName?: string | null
  userAvatar?: string | null
  verify?: boolean
}

export type RuntimeXLoginWindowResult =
  | { status: "authenticated"; account: RuntimeXAccountStatus }
  | { status: "cancelled" }

export interface RuntimeXListSummary extends XListSummary {
  bannerUrl?: string | null
  webUrl?: `https://x.com/i/lists/${string}`
}

export type RuntimeXReplyOrderBy = "publishedAt" | "likes"

export interface RuntimeXFetchSourceEntriesOptions {
  trigger?: "background" | "manual"
  feedId?: string
  count?: number
  cursor?: string | null
}

export interface RuntimeXFetchEntryRepliesOptions {
  forceRefresh?: boolean
  orderBy?: RuntimeXReplyOrderBy
  cacheTtlMs?: number
}

export interface RuntimeXFetchEntryArticleOptions {
  target?: "main" | "quote"
  forceRefresh?: boolean
}

export interface RuntimeXArticleMediaModel {
  url: string
  type: "photo" | "video"
  preview_image_url?: string
  width?: number
  height?: number
  blurhash?: string
}

export interface RuntimeXArticleHydrateResult {
  entryId: string
  articleId: string | null
  articleState: "full" | "preview"
  title: string
  description: string | null
  content: string
  media: RuntimeXArticleMediaModel[] | null
}

export interface RuntimeXUnfollowUserInput {
  accountId?: string | null
  userId?: string
  screenName?: string
}

export interface RuntimeXUnfollowResult {
  ok: true
  userId: string
  screenName: string
  name: string
  alreadyUnfollowed: boolean
}

export interface RuntimeXBlockUserInput {
  accountId?: string | null
  userId?: string
  screenName?: string
}

export interface RuntimeXBlockResult {
  ok: true
  userId: string
  screenName: string
  name: string
  removedEntryIds: string[]
  preservedEntryCount: number
}

export interface RuntimeXPreviewSourceResult {
  descriptor: {
    accountId?: string
    kind: "following" | "for_you" | "bookmarks" | "list" | "user"
    canonicalUrl: string
    webUrl: string
    defaultPollMode: "background" | "manual"
    listId?: string
    handle?: string
  }
  feed: {
    url: string
    title: string
    description: string | null
    siteUrl: string
    image: string | null
    defaultView: 1
  }
  entries: unknown[]
  cursors: {
    top: string | null
    bottom: string | null
  }
  filteredPromotedCount: number
  fetchedAt: number
}

export {
  type VocabContextWithEntry,
  type VocabDueQuery,
  type VocabItemWithContexts,
  type VocabReviewRating,
} from "@suhui/shared/vocab"
export { type XReplyItem } from "@suhui/shared/x"
