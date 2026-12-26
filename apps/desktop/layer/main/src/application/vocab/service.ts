import { EntryService } from "@suhui/database/services/entry"
import { TranslationService } from "@suhui/database/services/translation"
import { VocabService } from "@suhui/database/services/vocab"
import { XReplyService } from "@suhui/database/services/x-reply"
import type { SupportedActionLanguage } from "@suhui/shared"
import type {
  AiContextExplanation as SharedAiContextExplanation,
  DictionaryEntry as SharedDictionaryEntry,
  DictionaryPackState,
  DictionaryPackStatus as SharedDictionaryPackStatus,
  VocabContextSource,
  VocabContextWithEntry,
  VocabDueQuery,
  VocabItem,
  VocabItemWithContexts,
  VocabListQuery,
  VocabListResult,
  VocabReviewRating,
  VocabReviewState as SharedVocabReviewState,
  VocabSourceFilter,
  VocabStatus,
} from "@suhui/shared/vocab"

import { DBManager } from "~/manager/db"

import { articleText, createHighlightAnchor } from "../annotations/anchor"
import type {
  DictionaryManager,
  DownloadPackOptions,
  ImportLocalPackOptions,
} from "../dictionary/manager"
import { dictionaryManager as defaultDictionaryManager } from "../dictionary/manager"
import { getLanguageTokenizer, normalizeLanguageCode } from "../dictionary/tokenizer"
import type {
  DictionaryDownloadProgress,
  DictionaryEntry as ManagerDictionaryEntry,
  DictionaryLookupMatchSource,
  DictionaryPackStatus as ManagerDictionaryPackStatus,
} from "../dictionary/types"
import type { ExplainInContextOptions } from "./ai-explain"
import { explainInContext as explainInContextWithAi } from "./ai-explain"
import type { VocabExportItem } from "./export"
import { exportVocabToAnkiTsv, exportVocabToMarkdown } from "./export"
import type { ScheduleReviewResult, VocabReviewState as SchedulerReviewState } from "./review"
import { previewVocabReviewSchedule, scheduleVocabReview } from "./review"

const VALID_LANG_CODE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/
const VALID_VOCAB_STATUSES = new Set<VocabStatus>(["new", "learning", "mastered"])
const VALID_REVIEW_RATINGS = new Set<VocabReviewRating>(["again", "hard", "good", "easy"])
const VALID_CONTEXT_SOURCES = new Set<VocabContextSource>(["rss", "readability", "x_reply"])
const VALID_SOURCE_FILTERS = new Set<VocabSourceFilter>(["all", "rss", "x"])
const VALID_EXPORT_FORMATS = new Set<VocabExportFormat>(["anki-tsv", "markdown"])
const VALID_EXPORT_GROUP_BY = new Set(["lang", "status", "none"])

const MAX_TERM_LENGTH = 500
const MAX_LIST_LIMIT = 500
const DEFAULT_LIST_LIMIT = 50
const MAX_DUE_LIMIT = 200
const DEFAULT_DUE_LIMIT = 20
const CONTEXT_CHUNK_SIZE = 400
const CONTEXT_SNIPPET_RADIUS = 64

export interface VocabApplicationServiceOptions {
  dictionaryManager?: DictionaryManager
  explainInContextImpl?: typeof explainInContextWithAi
  now?: () => number
}

export interface VocabDictionaryPackStatus extends SharedDictionaryPackStatus {
  description: string
  source: string
  license: string
  estimatedSizeBytes: number | null
  lemmaCount: number | null
  progress?: DictionaryDownloadProgress | null
}

export interface VocabLookupDictionaryEntry extends SharedDictionaryEntry {
  matchedBy?: DictionaryLookupMatchSource
}

export interface VocabLookupResult {
  entry: VocabLookupDictionaryEntry | null
  normalizedTerm: string
  lemma: string
  existingItem: VocabItemWithContexts | null
}

export interface VocabListInput extends VocabListQuery {
  /** Optional pagination cursor (non-negative integer offset) as an alternative to `offset`. */
  cursor?: string | number | null
}

export interface VocabListPageResult extends VocabListResult {
  offset: number
  limit: number
  nextCursor: string | null
  hasMore: boolean
}

export interface VocabContextInput {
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

export interface SaveWordInput {
  id?: string
  term: string
  lang?: string
  lemma?: string
  phonetic?: string | null
  dictSummary?: string | null
  aiNote?: string | null
  status?: VocabStatus
  context?: VocabContextInput | null
}

export interface SaveWordResult {
  item: VocabItemWithContexts
  context: VocabContextWithEntry | null
  created: boolean
}

export interface UpdateVocabInput {
  term?: string
  phonetic?: string | null
  dictSummary?: string | null
  aiNote?: string | null
  status?: VocabStatus
}

export interface VocabEchoContext {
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

export interface VocabEchoItem {
  id: string
  lang: string
  term: string
  lemma: string
  phonetic: string | null
  dictSummary: string | null
  aiNote: string | null
  status: Exclude<VocabStatus, "mastered">
  contexts: VocabEchoContext[]
}

export interface VocabDueReviewItem extends VocabItemWithContexts {
  schedulePreview: Record<VocabReviewRating, ScheduleReviewResult>
}

export interface ReviewVocabOptions {
  now?: number
  requestRetention?: number
}

export interface ReviewVocabResult {
  item: VocabItemWithContexts
  schedule: ScheduleReviewResult
  schedulePreview: Record<VocabReviewRating, ScheduleReviewResult>
}

export interface VocabExplainInContextInput {
  term: string
  sentence: string
  paragraph?: string
  lang?: string
  targetLanguage?: SupportedActionLanguage
  saveToVocabId?: string
  saveNoteMode?: "append" | "replace"
}

export interface VocabExplainInContextResult {
  explanation: SharedAiContextExplanation
  savedItem: VocabItemWithContexts | null
}

export type VocabExportFormat = "anki-tsv" | "markdown"

export interface ExportVocabInput {
  format: VocabExportFormat
  lang?: string
  status?: VocabStatus
  sourceType?: VocabSourceFilter
  query?: string
  title?: string
  groupBy?: "lang" | "status" | "none"
  includeHeader?: boolean
}

export interface ExportVocabResult {
  filename: string
  mimeType: string
  content: string
  itemCount: number
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a non-empty string`)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error(`${field} must not be empty`)
  }
  return trimmed
}

const EDGE_PUNCTUATION_RE =
  /^[\s"'“”()[\]{},.;:!?。、，！？「」『』【】]+|[\s"'“”()[\]{},.;:!?。、，！？「」『』【】]+$/g

function cleanDisplayTerm(value: unknown): string {
  const base = requireNonEmptyString(value, "Vocab term")
    .replaceAll(/[\u200B-\u200D\uFEFF\u00AD]/g, "")
    .replaceAll(/[\u2018\u2019\u2032]/g, "'")
    .replaceAll(/\s+/g, " ")
    .trim()
  if (!base) {
    throw new Error("Vocab term must not be empty")
  }
  const stripped = base.replaceAll(EDGE_PUNCTUATION_RE, "").trim()
  const cleaned = stripped || base
  if (cleaned.length > MAX_TERM_LENGTH) {
    throw new Error(`Vocab term must not exceed ${MAX_TERM_LENGTH} characters`)
  }
  return cleaned
}

function normalizeRequiredLang(lang: unknown): string {
  if (typeof lang !== "string" || !lang.trim()) {
    throw new Error(`Invalid language code: "${String(lang)}"`)
  }
  const normalized = normalizeLanguageCode(lang)
  if (!VALID_LANG_CODE_RE.test(normalized)) {
    throw new Error(`Invalid language code: "${lang}"`)
  }
  return normalized
}

function normalizeOptionalLang(lang: string | undefined): string | undefined {
  if (lang === undefined) return undefined
  if (typeof lang !== "string") {
    throw new TypeError(`Invalid language code: "${String(lang)}"`)
  }
  if (!lang.trim()) return undefined
  return normalizeRequiredLang(lang)
}

function normalizeDefaultLang(lang: string | undefined): string {
  if (lang === undefined) return "en"
  return normalizeRequiredLang(lang)
}

function assertVocabStatus(status: unknown): VocabStatus {
  if (typeof status !== "string" || !VALID_VOCAB_STATUSES.has(status as VocabStatus)) {
    throw new Error(`Invalid vocab status: "${String(status)}"`)
  }
  return status as VocabStatus
}

function assertReviewRating(rating: unknown): VocabReviewRating {
  if (typeof rating !== "string" || !VALID_REVIEW_RATINGS.has(rating as VocabReviewRating)) {
    throw new RangeError(`Unsupported vocab review rating: "${String(rating)}"`)
  }
  return rating as VocabReviewRating
}

function assertContextSource(source: unknown): VocabContextSource {
  if (typeof source !== "string" || !VALID_CONTEXT_SOURCES.has(source as VocabContextSource)) {
    throw new Error(`Invalid vocab context source: "${String(source)}"`)
  }
  return source as VocabContextSource
}

function assertSourceFilter(sourceType: unknown): VocabSourceFilter {
  if (
    typeof sourceType !== "string" ||
    !VALID_SOURCE_FILTERS.has(sourceType as VocabSourceFilter)
  ) {
    throw new Error(`Invalid vocab sourceType: "${String(sourceType)}"`)
  }
  return sourceType as VocabSourceFilter
}

function normalizeNullableText(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string or null`)
  }
  const trimmed = value.trim()
  return trimmed || null
}

function normalizeWhitespace(text: string): string {
  return text.trim().replaceAll(/\s+/g, " ")
}

function validatePageLimit(limit: number | undefined, defaultValue: number, max: number): number {
  if (limit === undefined) return defaultValue
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new Error(`Vocab page limit must be an integer between 1 and ${max}`)
  }
  return limit
}

function validateOffset(offset: number | undefined): number | undefined {
  if (offset === undefined) return undefined
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Vocab pagination offset must be a non-negative integer")
  }
  return offset
}

function parseCursorOffset(cursor: string | number | null | undefined): number {
  if (cursor === undefined || cursor === null || cursor === "") return 0
  if (typeof cursor === "number") {
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new Error("Invalid vocab pagination cursor")
    }
    return cursor
  }
  if (typeof cursor !== "string" || !/^\d+$/.test(cursor.trim())) {
    throw new Error("Invalid vocab pagination cursor")
  }
  const parsed = Number.parseInt(cursor.trim(), 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Invalid vocab pagination cursor")
  }
  return parsed
}

function validateOffsets(
  startOffset: number | null | undefined,
  endOffset: number | null | undefined,
): { startOffset: number | null; endOffset: number | null; provided: boolean } {
  const hasStart = startOffset !== undefined && startOffset !== null
  const hasEnd = endOffset !== undefined && endOffset !== null
  if (!hasStart && !hasEnd) {
    return { startOffset: null, endOffset: null, provided: false }
  }
  if (!hasStart || !hasEnd) {
    throw new Error("Vocab context startOffset and endOffset must both be provided or both omitted")
  }
  if (
    !Number.isInteger(startOffset) ||
    !Number.isInteger(endOffset) ||
    startOffset < 0 ||
    endOffset < startOffset
  ) {
    throw new Error(
      "Vocab context offsets must be non-negative integers with endOffset >= startOffset",
    )
  }
  return { startOffset, endOffset, provided: true }
}

function toSharedPackStatus(raw: ManagerDictionaryPackStatus): VocabDictionaryPackStatus {
  const state: DictionaryPackState = raw.downloading
    ? "downloading"
    : raw.error
      ? "error"
      : raw.installed
        ? "installed"
        : "not_installed"

  return {
    lang: raw.lang,
    name: raw.meta.name,
    state,
    installed: raw.installed,
    filePath: raw.installed ? raw.filePath : null,
    fileSizeBytes: raw.sizeBytes,
    entryCount: raw.entryCount,
    version: raw.version,
    updatedAt: raw.installedAt,
    downloadProgress: raw.progress?.percent ?? null,
    error: raw.error ?? null,
    description: raw.meta.description,
    source: raw.meta.sourceUrl,
    license: raw.meta.license,
    estimatedSizeBytes: raw.meta.approxInstalledBytes ?? raw.meta.approxDownloadBytes ?? null,
    lemmaCount: raw.lemmaCount,
    progress: raw.progress ?? null,
  }
}

function toSharedDictionaryEntry(
  raw: ManagerDictionaryEntry,
  lang: string,
): VocabLookupDictionaryEntry {
  return {
    word: raw.word,
    lemma: raw.lemma,
    lang,
    phonetic: raw.phonetic ?? null,
    pos: raw.pos ?? null,
    translation: raw.translation ?? null,
    definition: raw.definition ?? null,
    collins: raw.collins ?? null,
    oxford: Boolean(raw.oxford),
    tag: raw.tag ?? null,
    frq: raw.frq ?? null,
    exchange: raw.exchange ?? null,
    matchedBy: raw.matchedBy,
  }
}

function formatDictionarySummary(entry: ManagerDictionaryEntry | null): string | null {
  if (!entry) return null
  const translation = entry.translation?.trim()
  if (translation) return translation
  const definition = entry.definition?.trim()
  if (definition) return definition
  return null
}

function toSchedulerState(item: VocabItem): SchedulerReviewState {
  return {
    status: item.status,
    reviewCount: item.reviewCount,
    lapses: item.reviewState?.lapses ?? 0,
    stability: item.reviewState?.stability ?? 0,
    difficulty: item.reviewState?.difficulty ?? 5,
    dueAt: item.dueAt,
    lastReviewedAt: item.lastReviewedAt,
  }
}

function toEchoItem(item: VocabItemWithContexts): VocabEchoItem {
  return {
    id: item.id,
    lang: item.lang,
    term: item.term,
    lemma: item.lemma,
    phonetic: item.phonetic,
    dictSummary: item.dictSummary,
    aiNote: item.aiNote,
    status: item.status as Exclude<VocabStatus, "mastered">,
    contexts: item.contexts.map((ctx) => ({
      id: ctx.id,
      entryId: ctx.entryId,
      source: ctx.source,
      sentence: ctx.sentence,
      translation: ctx.translation,
      quote: ctx.quote,
      articleTitle: ctx.articleTitle,
      articleUrl: ctx.articleUrl,
      feedId: ctx.feedId,
      createdAt: ctx.createdAt,
    })),
  }
}

function deriveContextFromSentence(
  sentence: string,
  quote: string,
): { matchedQuote: string | null; prefix: string; suffix: string } {
  const collapsedSentence = normalizeWhitespace(sentence)
  const collapsedQuote = normalizeWhitespace(quote)
  if (!collapsedSentence || !collapsedQuote) {
    return { matchedQuote: null, prefix: "", suffix: "" }
  }

  let index = collapsedSentence.indexOf(collapsedQuote)
  if (index < 0) {
    index = collapsedSentence.toLowerCase().indexOf(collapsedQuote.toLowerCase())
  }
  if (index < 0) {
    return { matchedQuote: null, prefix: "", suffix: "" }
  }

  const matchedQuote = collapsedSentence.slice(index, index + collapsedQuote.length)
  return {
    matchedQuote,
    prefix: collapsedSentence.slice(Math.max(0, index - CONTEXT_SNIPPET_RADIUS), index),
    suffix: collapsedSentence.slice(
      index + collapsedQuote.length,
      index + collapsedQuote.length + CONTEXT_SNIPPET_RADIUS,
    ),
  }
}

const isRecoverableAnchorError = (error: unknown) =>
  error instanceof Error &&
  (error.message === "Highlight quote cannot be located" ||
    error.message === "Highlight quote cannot be located uniquely")

function compactNormalized(text: string): string {
  return text.replaceAll(/\s+/g, "").toLowerCase()
}

function anchorMatchesExpectedContext(
  anchor: { prefix: string; suffix: string },
  expectedPrefix: string,
  expectedSuffix: string,
): boolean {
  const wantPrefix = compactNormalized(expectedPrefix)
  const wantSuffix = compactNormalized(expectedSuffix)
  const gotPrefix = compactNormalized(anchor.prefix)
  const gotSuffix = compactNormalized(anchor.suffix)

  if (
    wantPrefix &&
    (!gotPrefix || !(gotPrefix.endsWith(wantPrefix) || wantPrefix.endsWith(gotPrefix)))
  ) {
    return false
  }
  if (
    wantSuffix &&
    (!gotSuffix || !(gotSuffix.startsWith(wantSuffix) || wantSuffix.startsWith(gotSuffix)))
  ) {
    return false
  }
  return true
}

function tryCreateAnchor(
  plainText: string,
  input: {
    quote: string
    prefix: string
    suffix: string
    startOffset: number | null
    endOffset: number | null
  },
) {
  if (!plainText) return null
  try {
    const anchor = createHighlightAnchor(plainText, input)
    if (!anchorMatchesExpectedContext(anchor, input.prefix, input.suffix)) {
      return null
    }
    return anchor
  } catch (error) {
    if (isRecoverableAnchorError(error)) return null
    throw error
  }
}

function buildExportFilename(
  format: VocabExportFormat,
  options: { lang?: string; status?: VocabStatus; now: number },
): string {
  const datePart = new Date(options.now).toISOString().slice(0, 10)
  const segments = ["suhui-vocab"]
  if (options.lang) segments.push(options.lang)
  if (options.status) segments.push(options.status)
  segments.push(datePart)
  const ext = format === "anki-tsv" ? "tsv" : "md"
  return `${segments.join("-")}.${ext}`
}

export class VocabApplicationService {
  private readonly dictionaryManager: DictionaryManager
  private readonly explainInContextImpl: typeof explainInContextWithAi
  private readonly now: () => number

  constructor(options: VocabApplicationServiceOptions = {}) {
    this.dictionaryManager = options.dictionaryManager ?? defaultDictionaryManager
    this.explainInContextImpl = options.explainInContextImpl ?? explainInContextWithAi
    this.now = options.now ?? (() => Date.now())
  }

  // ---------------------------------------------------------------------------
  // 1. Dictionary packs & <1ms local lookup
  // ---------------------------------------------------------------------------

  listDictionaryPacks(): VocabDictionaryPackStatus[] {
    return this.dictionaryManager.listPacks().map(toSharedPackStatus)
  }

  getDictionaryPackStatus(lang: string): VocabDictionaryPackStatus {
    const normalizedLang = normalizeRequiredLang(lang)
    return toSharedPackStatus(this.dictionaryManager.getPackStatus(normalizedLang))
  }

  async downloadDictionaryPack(
    lang: string,
    onProgress?: (progress: DictionaryDownloadProgress) => void,
    options?: DownloadPackOptions,
  ): Promise<VocabDictionaryPackStatus> {
    const normalizedLang = normalizeRequiredLang(lang)
    const status = await this.dictionaryManager.downloadPack(normalizedLang, onProgress, options)
    return toSharedPackStatus(status)
  }

  async importDictionaryPack(
    lang: string,
    filePath: string,
    options?: ImportLocalPackOptions,
  ): Promise<VocabDictionaryPackStatus> {
    const normalizedLang = normalizeRequiredLang(lang)
    const normalizedPath = requireNonEmptyString(filePath, "Dictionary filePath")
    const status = await this.dictionaryManager.importLocalPack(
      normalizedLang,
      normalizedPath,
      options,
    )
    return toSharedPackStatus(status)
  }

  removeDictionaryPack(lang: string): boolean {
    const normalizedLang = normalizeRequiredLang(lang)
    return this.dictionaryManager.removePack(normalizedLang)
  }

  async lookupWord(term: string, lang = "en"): Promise<VocabLookupResult> {
    const cleanedTerm = cleanDisplayTerm(term)
    const normalizedLang = normalizeRequiredLang(lang)
    const tokenizer = getLanguageTokenizer(normalizedLang)
    const normalizedTerm = tokenizer.normalize(cleanedTerm)

    const rawEntry = this.dictionaryManager.lookup(cleanedTerm, normalizedLang)
    const entry = rawEntry ? toSharedDictionaryEntry(rawEntry, normalizedLang) : null

    const lemma =
      rawEntry?.lemma ||
      (normalizedTerm ? this.dictionaryManager.lookupLemma(cleanedTerm, normalizedLang) : "") ||
      normalizedTerm

    let existingItem: VocabItemWithContexts | null = null
    if (lemma) {
      const existing = await VocabService.getByLangAndLemma(normalizedLang, lemma)
      if (existing) {
        const contexts = await VocabService.getContextsByVocabIds([existing.id])
        existingItem = { ...existing, contexts }
      }
    }

    return {
      entry,
      normalizedTerm,
      lemma,
      existingItem,
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Vocab CRUD & Contexts
  // ---------------------------------------------------------------------------

  async list(query: VocabListInput = {}): Promise<VocabListPageResult> {
    const lang = normalizeOptionalLang(query.lang)
    const status = query.status !== undefined ? assertVocabStatus(query.status) : undefined
    const sourceType =
      query.sourceType !== undefined ? assertSourceFilter(query.sourceType) : undefined
    const limit = validatePageLimit(query.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT)
    const explicitOffset = validateOffset(query.offset)
    const cursorOffset =
      query.cursor !== undefined && query.cursor !== null && query.cursor !== ""
        ? parseCursorOffset(query.cursor)
        : undefined
    const offset = explicitOffset ?? cursorOffset ?? 0

    const result = await VocabService.list({
      lang,
      status,
      sourceType,
      query: query.query,
      limit,
      offset,
      includeDeleted: query.includeDeleted,
    })

    const nextOffset = offset + result.items.length
    const hasMore = nextOffset < result.total
    return {
      items: result.items,
      total: result.total,
      offset,
      limit,
      hasMore,
      nextCursor: hasMore ? String(nextOffset) : null,
    }
  }

  async get(id: string): Promise<VocabItemWithContexts | null> {
    const normalizedId = requireNonEmptyString(id, "Vocab id")
    const item = await VocabService.getWithContexts(normalizedId)
    return item ?? null
  }

  async saveWord(input: SaveWordInput, requireEntry = false): Promise<SaveWordResult> {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid saveWord input")
    }
    const cleanedTerm = cleanDisplayTerm(input.term)
    const normalizedLang = normalizeDefaultLang(input.lang)
    const status = input.status !== undefined ? assertVocabStatus(input.status) : undefined
    const explicitPhonetic = normalizeNullableText(input.phonetic, "Vocab phonetic")
    const explicitDictSummary = normalizeNullableText(input.dictSummary, "Vocab dictSummary")
    const explicitAiNote = normalizeNullableText(input.aiNote, "Vocab aiNote")
    const validatedContext =
      input.context !== undefined && input.context !== null
        ? this.validateContextInput(input.context, cleanedTerm)
        : null

    const tokenizer = getLanguageTokenizer(normalizedLang)
    const rawEntry = this.dictionaryManager.lookup(cleanedTerm, normalizedLang)

    let resolvedLemma: string
    if (input.lemma !== undefined) {
      const trimmedLemma = requireNonEmptyString(input.lemma, "Vocab lemma")
      resolvedLemma = (tokenizer.normalize(trimmedLemma) || trimmedLemma).toLowerCase()
    } else {
      resolvedLemma = (
        rawEntry?.lemma ||
        this.dictionaryManager.lookupLemma(cleanedTerm, normalizedLang) ||
        tokenizer.normalize(cleanedTerm) ||
        cleanedTerm
      ).toLowerCase()
    }

    const autoPhonetic = rawEntry?.phonetic?.trim() || null
    const autoDictSummary = formatDictionarySummary(rawEntry)

    return DBManager.runTrackedOperation(async () => {
      const now = this.now()
      const existingBefore = await VocabService.getByLangAndLemma(normalizedLang, resolvedLemma, {
        includeDeleted: true,
      })
      const wasActive = existingBefore !== undefined && existingBefore.deletedAt === null
      const created = !wasActive

      const phonetic =
        explicitPhonetic !== undefined
          ? explicitPhonetic
          : !wasActive || !existingBefore?.phonetic
            ? autoPhonetic
            : undefined

      const dictSummary =
        explicitDictSummary !== undefined
          ? explicitDictSummary
          : !wasActive || !existingBefore?.dictSummary
            ? autoDictSummary
            : undefined

      const contextAnchor = validatedContext
        ? await this.resolveContextAnchor(validatedContext, requireEntry)
        : null
      const saved = await VocabService.upsert({
        id: input.id,
        lang: normalizedLang,
        term: wasActive ? existingBefore.term : cleanedTerm,
        lemma: resolvedLemma,
        phonetic,
        dictSummary,
        aiNote: explicitAiNote,
        status,
        now,
      })

      let attachedContextId: string | null = null
      if (validatedContext && contextAnchor) {
        const attached = await this.attachValidatedContext(
          saved.id,
          validatedContext,
          contextAnchor,
          now,
        )
        attachedContextId = attached.id
      }

      const hydrated = (await VocabService.getWithContexts(saved.id)) ?? {
        ...saved,
        contexts: [],
      }
      const context = attachedContextId
        ? (hydrated.contexts.find((ctx) => ctx.id === attachedContextId) ?? null)
        : null

      return {
        item: hydrated,
        context,
        created,
      }
    })
  }

  async addContext(
    vocabId: string,
    contextInput: VocabContextInput,
    requireEntry = false,
  ): Promise<VocabContextWithEntry> {
    const normalizedVocabId = requireNonEmptyString(vocabId, "Vocab id")
    if (!contextInput || typeof contextInput !== "object") {
      throw new Error("Invalid vocab context input")
    }

    return DBManager.runTrackedOperation(async () => {
      const existingItem = await VocabService.getById(normalizedVocabId)
      if (!existingItem) {
        throw new Error("Vocab item not found")
      }

      const validated = this.validateContextInput(contextInput, existingItem.term)
      const attached = await this.attachValidatedContext(
        existingItem.id,
        validated,
        await this.resolveContextAnchor(validated, requireEntry),
        this.now(),
      )
      const enrichedList = await VocabService.getContextsByVocabIds([existingItem.id])
      const enriched = enrichedList.find((ctx) => ctx.id === attached.id)
      if (enriched) return enriched

      return {
        ...attached,
        articleId: null,
        articleTitle: null,
        articleUrl: null,
        feedId: null,
        feedTitle: null,
        feedUrl: null,
      }
    })
  }

  async update(id: string, patch: UpdateVocabInput): Promise<VocabItemWithContexts> {
    const normalizedId = requireNonEmptyString(id, "Vocab id")
    if (!patch || typeof patch !== "object") {
      throw new Error("Invalid vocab update patch")
    }

    const term = patch.term !== undefined ? cleanDisplayTerm(patch.term) : undefined
    const status = patch.status !== undefined ? assertVocabStatus(patch.status) : undefined
    const phonetic = normalizeNullableText(patch.phonetic, "Vocab phonetic")
    const dictSummary = normalizeNullableText(patch.dictSummary, "Vocab dictSummary")
    const aiNote = normalizeNullableText(patch.aiNote, "Vocab aiNote")

    return DBManager.runTrackedOperation(async () => {
      const updated = await VocabService.update(normalizedId, {
        term,
        phonetic,
        dictSummary,
        aiNote,
        status,
        updatedAt: this.now(),
      })
      if (!updated) {
        throw new Error("Vocab item not found")
      }
      return (await VocabService.getWithContexts(updated.id)) ?? { ...updated, contexts: [] }
    })
  }

  async delete(id: string): Promise<boolean> {
    const normalizedId = requireNonEmptyString(id, "Vocab id")
    return DBManager.runTrackedOperation(() => VocabService.softDelete(normalizedId, this.now()))
  }

  async listActiveForEcho(lang?: string): Promise<VocabEchoItem[]> {
    const normalizedLang = normalizeOptionalLang(lang)

    if (normalizedLang) {
      const items = await VocabService.listActiveByLang(normalizedLang, ["new", "learning"])
      if (items.length === 0) return []
      const contextsByVocabId = await this.loadContextsMap(items.map((item) => item.id))
      return items.map((item) =>
        toEchoItem({
          ...item,
          contexts: contextsByVocabId.get(item.id) ?? [],
        }),
      )
    }

    const [newItems, learningItems] = await Promise.all([
      this.fetchAllItems({ status: "new" }),
      this.fetchAllItems({ status: "learning" }),
    ])

    return [...newItems, ...learningItems]
      .sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id))
      .map(toEchoItem)
  }

  // ---------------------------------------------------------------------------
  // 3. Spaced Repetition Review (FSRS)
  // ---------------------------------------------------------------------------

  async listDueForReview(query: VocabDueQuery = {}): Promise<VocabDueReviewItem[]> {
    const lang = normalizeOptionalLang(query.lang)
    const limit = validatePageLimit(query.limit, DEFAULT_DUE_LIMIT, MAX_DUE_LIMIT)
    const now = query.now ?? this.now()
    if (!Number.isFinite(now)) {
      throw new RangeError("Review timestamp `now` must be a finite number")
    }
    if (query.includeNew !== undefined && typeof query.includeNew !== "boolean") {
      throw new TypeError("includeNew must be a boolean")
    }

    const items = await VocabService.listDueForReview({
      lang,
      limit,
      now,
      includeNew: query.includeNew,
    })

    return items.map((item) => ({
      ...item,
      schedulePreview: previewVocabReviewSchedule(toSchedulerState(item), now),
    }))
  }

  async review(
    id: string,
    rating: VocabReviewRating,
    options: ReviewVocabOptions = {},
  ): Promise<ReviewVocabResult> {
    const normalizedId = requireNonEmptyString(id, "Vocab id")
    const validRating = assertReviewRating(rating)
    const now = options.now ?? this.now()
    if (!Number.isFinite(now)) {
      throw new RangeError("Review timestamp `now` must be a finite number")
    }
    if (
      options.requestRetention !== undefined &&
      (!Number.isFinite(options.requestRetention) ||
        options.requestRetention <= 0 ||
        options.requestRetention >= 1)
    ) {
      throw new RangeError("requestRetention must be strictly between 0 and 1")
    }

    return DBManager.runTrackedOperation(async () => {
      const existing = await VocabService.getById(normalizedId)
      if (!existing) {
        throw new Error("Vocab item not found")
      }

      const scheduled = scheduleVocabReview({
        state: toSchedulerState(existing),
        rating: validRating,
        now,
        requestRetention: options.requestRetention,
      })

      const nextReviewState: SharedVocabReviewState = {
        stability: scheduled.stability,
        difficulty: scheduled.difficulty,
        intervalDays: scheduled.intervalDays,
        lapses: scheduled.lapses,
        lastRating: validRating,
      }

      const updated = await VocabService.recordReview(existing.id, {
        status: scheduled.status,
        reviewCount: scheduled.reviewCount,
        reviewState: nextReviewState,
        dueAt: scheduled.dueAt,
        lastReviewedAt: scheduled.lastReviewedAt,
        updatedAt: now,
      })
      if (!updated) {
        throw new Error("Vocab item not found")
      }

      const hydrated = (await VocabService.getWithContexts(updated.id)) ?? {
        ...updated,
        contexts: [],
      }
      const schedulePreview = previewVocabReviewSchedule(
        scheduled,
        scheduled.dueAt,
        options.requestRetention,
      )

      return {
        item: hydrated,
        schedule: scheduled,
        schedulePreview,
      }
    })
  }

  // ---------------------------------------------------------------------------
  // 4. AI Contextual Explanation & Export
  // ---------------------------------------------------------------------------

  async explainInContext(
    input: VocabExplainInContextInput,
    options?: ExplainInContextOptions,
  ): Promise<VocabExplainInContextResult> {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid explainInContext input")
    }
    const cleanedTerm = cleanDisplayTerm(input.term)
    const sentence = requireNonEmptyString(input.sentence, "Vocab context sentence")
    const normalizedLang = normalizeDefaultLang(input.lang)
    const targetLanguage: SupportedActionLanguage = input.targetLanguage ?? "zh-CN"
    const saveNoteMode = input.saveNoteMode ?? "append"
    if (saveNoteMode !== "append" && saveNoteMode !== "replace") {
      throw new Error(`Invalid saveNoteMode: "${String(saveNoteMode)}"`)
    }

    const normalizedSaveId =
      input.saveToVocabId !== undefined
        ? requireNonEmptyString(input.saveToVocabId, "saveToVocabId")
        : null

    if (normalizedSaveId) {
      const target = await VocabService.getById(normalizedSaveId)
      if (!target) {
        throw new Error("Vocab item not found")
      }
    }

    const rawExplanation = await this.explainInContextImpl(
      {
        term: cleanedTerm,
        sentence,
        paragraph: input.paragraph,
        lang: normalizedLang,
        targetLanguage,
      },
      options,
    )

    const explanation: SharedAiContextExplanation = {
      term: cleanedTerm,
      lang: normalizedLang,
      contextMeaning: rawExplanation.contextMeaning,
      slangOrNuance: rawExplanation.slangOrNuance ?? null,
      grammarNotes: rawExplanation.grammarNotes ?? null,
      examples: rawExplanation.examples,
      rawMarkdown: rawExplanation.rawMarkdown,
    }

    if (!normalizedSaveId) {
      return {
        explanation,
        savedItem: null,
      }
    }

    const savedItem = await DBManager.runTrackedOperation(async () => {
      const latest = await VocabService.getById(normalizedSaveId)
      if (!latest) {
        throw new Error("Vocab item not found")
      }

      const existingNote = latest.aiNote?.trim() || ""
      let nextAiNote: string
      if (saveNoteMode === "replace" || !existingNote) {
        nextAiNote = explanation.rawMarkdown
      } else if (existingNote.includes(explanation.rawMarkdown)) {
        nextAiNote = existingNote
      } else {
        nextAiNote = `${existingNote}\n\n---\n\n${explanation.rawMarkdown}`
      }

      const updated = await VocabService.update(latest.id, {
        aiNote: nextAiNote,
        updatedAt: this.now(),
      })
      if (!updated) {
        throw new Error("Vocab item not found")
      }
      return (await VocabService.getWithContexts(updated.id)) ?? { ...updated, contexts: [] }
    })

    return {
      explanation,
      savedItem,
    }
  }

  async exportVocab(input: ExportVocabInput): Promise<ExportVocabResult> {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid exportVocab input")
    }
    if (!VALID_EXPORT_FORMATS.has(input.format)) {
      throw new Error(`Unsupported vocab export format: "${String(input.format)}"`)
    }
    const lang = normalizeOptionalLang(input.lang)
    const status = input.status !== undefined ? assertVocabStatus(input.status) : undefined
    const sourceType =
      input.sourceType !== undefined ? assertSourceFilter(input.sourceType) : undefined
    if (input.groupBy !== undefined && !VALID_EXPORT_GROUP_BY.has(input.groupBy)) {
      throw new Error(`Invalid vocab export groupBy: "${String(input.groupBy)}"`)
    }

    const items = await this.fetchAllItems({
      lang,
      status,
      sourceType,
      query: input.query,
    })

    const exportItems: VocabExportItem[] = items.map((item) => ({
      term: item.term,
      lemma: item.lemma,
      lang: item.lang,
      phonetic: item.phonetic,
      dictSummary: item.dictSummary,
      aiNote: item.aiNote,
      status: item.status,
      contexts: item.contexts.map((ctx) => ({
        sentence: ctx.sentence,
        translation: ctx.translation,
        sourceTitle: ctx.articleTitle || ctx.feedTitle,
        sourceUrl: ctx.articleUrl || ctx.feedUrl,
        source: ctx.source,
        createdAt: ctx.createdAt,
      })),
    }))

    const now = this.now()
    const filename = buildExportFilename(input.format, { lang, status, now })

    if (input.format === "anki-tsv") {
      return {
        filename,
        mimeType: "text/tab-separated-values; charset=utf-8",
        content: exportVocabToAnkiTsv(exportItems, { includeHeader: input.includeHeader }),
        itemCount: exportItems.length,
      }
    }

    return {
      filename,
      mimeType: "text/markdown; charset=utf-8",
      content: exportVocabToMarkdown(exportItems, {
        title: input.title,
        groupBy: input.groupBy,
        exportedAt: new Date(now),
      }),
      itemCount: exportItems.length,
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private validateContextInput(
    input: VocabContextInput,
    fallbackQuote: string,
  ): {
    id?: string
    entryId: string
    source: VocabContextSource
    sentence: string
    translation: string | null
    quote: string
    quoteExplicit: boolean
    prefix: string
    suffix: string
    startOffset: number | null
    endOffset: number | null
    offsetsProvided: boolean
  } {
    const entryId = requireNonEmptyString(input.entryId, "Vocab context entryId")
    const source = assertContextSource(input.source ?? "rss")
    const sentence = requireNonEmptyString(input.sentence, "Vocab context sentence")
    const translation =
      normalizeNullableText(input.translation, "Vocab context translation") ?? null
    const explicitQuote = typeof input.quote === "string" ? normalizeWhitespace(input.quote) : ""
    const quote = explicitQuote || normalizeWhitespace(fallbackQuote)
    if (!quote) {
      throw new Error("Vocab context quote must not be empty")
    }
    if (input.prefix !== undefined && typeof input.prefix !== "string") {
      throw new TypeError("Vocab context prefix must be a string")
    }
    if (input.suffix !== undefined && typeof input.suffix !== "string") {
      throw new TypeError("Vocab context suffix must be a string")
    }
    const offsets = validateOffsets(input.startOffset, input.endOffset)

    return {
      id: input.id,
      entryId,
      source,
      sentence,
      translation,
      quote,
      quoteExplicit: Boolean(explicitQuote),
      prefix: input.prefix ?? "",
      suffix: input.suffix ?? "",
      startOffset: offsets.startOffset,
      endOffset: offsets.endOffset,
      offsetsProvided: offsets.provided,
    }
  }

  private async attachValidatedContext(
    vocabId: string,
    validated: ReturnType<VocabApplicationService["validateContextInput"]>,
    resolved: Awaited<ReturnType<VocabApplicationService["resolveContextAnchor"]>>,
    now: number,
  ) {
    // Deduplicate identical (entryId, normalized sentence) occurrences for this word
    const existingContexts = await VocabService.getContextsByVocabIds([vocabId])
    const targetSentence = normalizeWhitespace(validated.sentence).toLowerCase()
    const sameSentence = existingContexts.find(
      (ctx) =>
        ctx.entryId === validated.entryId &&
        normalizeWhitespace(ctx.sentence).toLowerCase() === targetSentence,
    )

    if (
      sameSentence &&
      (sameSentence.source !== validated.source ||
        normalizeWhitespace(sameSentence.quote).toLowerCase() !==
          normalizeWhitespace(resolved.quote).toLowerCase())
    ) {
      return sameSentence
    }

    return VocabService.attachContext({
      id: validated.id,
      vocabId,
      entryId: validated.entryId,
      source: validated.source,
      sentence: validated.sentence,
      translation: validated.translation,
      quote: resolved.quote,
      prefix: resolved.prefix,
      suffix: resolved.suffix,
      startOffset: resolved.startOffset,
      endOffset: resolved.endOffset,
      now,
    })
  }

  private async resolveContextAnchor(
    validated: ReturnType<VocabApplicationService["validateContextInput"]>,
    requireEntry: boolean,
  ): Promise<{
    quote: string
    prefix: string
    suffix: string
    startOffset: number | null
    endOffset: number | null
  }> {
    const derived = deriveContextFromSentence(validated.sentence, validated.quote)
    const effectiveQuote =
      !validated.quoteExplicit && derived.matchedQuote ? derived.matchedQuote : validated.quote
    const effectivePrefix = validated.prefix || derived.prefix
    const effectiveSuffix = validated.suffix || derived.suffix

    const anchorInput = {
      quote: effectiveQuote,
      prefix: effectivePrefix,
      suffix: effectiveSuffix,
      startOffset: validated.startOffset,
      endOffset: validated.endOffset,
    }

    if (validated.source === "x_reply") {
      const replies = await XReplyService.getByEntryId(validated.entryId)
      const normalizedSentence = normalizeWhitespace(validated.sentence).toLowerCase()
      const candidateReplies = replies.filter((reply) => {
        if (!reply.contentHtml) return false
        const replyText = articleText(reply.contentHtml)
        return replyText.toLowerCase().includes(normalizedSentence)
      })
      for (const reply of candidateReplies) {
        const anchor = tryCreateAnchor(articleText(reply.contentHtml), anchorInput)
        if (anchor) {
          return {
            quote: anchor.quote,
            prefix: anchor.prefix,
            suffix: anchor.suffix,
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
          }
        }
      }
      return {
        quote: effectiveQuote,
        prefix: effectivePrefix,
        suffix: effectiveSuffix,
        startOffset: validated.offsetsProvided ? validated.startOffset : null,
        endOffset: validated.offsetsProvided ? validated.endOffset : null,
      }
    }

    const [entry] = await EntryService.getEntryMany([validated.entryId])
    if (!entry) {
      if (requireEntry) throw new Error("REMOTE_ENTRY_NOT_FOUND")
      return {
        quote: effectiveQuote,
        prefix: effectivePrefix,
        suffix: effectiveSuffix,
        startOffset: validated.offsetsProvided ? validated.startOffset : null,
        endOffset: validated.offsetsProvided ? validated.endOffset : null,
      }
    }

    const html = validated.source === "readability" ? entry.readabilityContent : entry.content
    if (!html) {
      return {
        quote: effectiveQuote,
        prefix: effectivePrefix,
        suffix: effectiveSuffix,
        startOffset: validated.offsetsProvided ? validated.startOffset : null,
        endOffset: validated.offsetsProvided ? validated.endOffset : null,
      }
    }

    const primaryAnchor = tryCreateAnchor(articleText(html), anchorInput)
    if (primaryAnchor) {
      return {
        quote: primaryAnchor.quote,
        prefix: primaryAnchor.prefix,
        suffix: primaryAnchor.suffix,
        startOffset: primaryAnchor.startOffset,
        endOffset: primaryAnchor.endOffset,
      }
    }

    // Fallback to persisted translated HTML blocks when the selection came from a translation
    const targetField = validated.source === "readability" ? "readabilityContent" : "content"
    const translations = await TranslationService.getTranslationsByEntryId(entry.id)
    for (const row of translations) {
      const translatedHtml = row[targetField]
      if (!translatedHtml) continue
      const translatedAnchor = tryCreateAnchor(articleText(translatedHtml), anchorInput)
      if (translatedAnchor) {
        return {
          quote: translatedAnchor.quote,
          prefix: translatedAnchor.prefix,
          suffix: translatedAnchor.suffix,
          startOffset: translatedAnchor.startOffset,
          endOffset: translatedAnchor.endOffset,
        }
      }
    }

    // Never fail word save when the quote came from an ephemeral translated block or altered DOM
    return {
      quote: effectiveQuote,
      prefix: effectivePrefix,
      suffix: effectiveSuffix,
      startOffset: null,
      endOffset: null,
    }
  }

  private async loadContextsMap(vocabIds: string[]): Promise<Map<string, VocabContextWithEntry[]>> {
    const byVocabId = new Map<string, VocabContextWithEntry[]>()
    for (let i = 0; i < vocabIds.length; i += CONTEXT_CHUNK_SIZE) {
      const chunk = vocabIds.slice(i, i + CONTEXT_CHUNK_SIZE)
      const rows = await VocabService.getContextsByVocabIds(chunk)
      for (const row of rows) {
        const bucket = byVocabId.get(row.vocabId)
        if (bucket) {
          bucket.push(row)
        } else {
          byVocabId.set(row.vocabId, [row])
        }
      }
    }
    return byVocabId
  }

  private async fetchAllItems(
    query: Omit<VocabListQuery, "limit" | "offset">,
  ): Promise<VocabItemWithContexts[]> {
    const all: VocabItemWithContexts[] = []
    let offset = 0

    while (true) {
      const page = await VocabService.list({
        ...query,
        limit: MAX_LIST_LIMIT,
        offset,
      })
      all.push(...page.items)
      if (page.items.length === 0 || all.length >= page.total) {
        break
      }
      offset += page.items.length
    }

    return all
  }
}

export const vocabApplicationService = new VocabApplicationService()
