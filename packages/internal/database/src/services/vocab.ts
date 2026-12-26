import type {
  VocabContext,
  VocabContextAttachInput,
  VocabContextWithEntry,
  VocabDueQuery,
  VocabItem,
  VocabItemWithContexts,
  VocabListQuery,
  VocabListResult,
  VocabReviewState,
  VocabStatus,
  VocabSyncDelta,
  VocabUpdateInput,
  VocabUpsertInput,
} from "@suhui/shared/vocab"
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm"

import { db } from "../db"
import { entriesTable, feedsTable, vocabContextsTable, vocabItemsTable } from "../schemas"
import type { VocabContextSchema, VocabItemSchema } from "../schemas/types"
import { writeDatabase, writeRows } from "./internal/write"

const generateId = () => {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  return `vocab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
}

const normalizeRequired = (value: string, field: string) => {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error(`Vocab ${field} must not be empty`)
  }
  return trimmed
}

export const normalizeVocabLang = (lang: string) => normalizeRequired(lang, "lang").toLowerCase()

export const normalizeVocabLemma = (lemma: string) =>
  normalizeRequired(lemma, "lemma").toLowerCase()

export const normalizeVocabTerm = (term: string) => normalizeRequired(term, "term")

const normalizeWhitespace = (text: string) => text.trim().replaceAll(/\s+/g, " ")

const escapeLikePattern = (raw: string) =>
  raw.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")

class VocabServiceStatic {
  async getById(
    id: string,
    options?: { includeDeleted?: boolean },
  ): Promise<VocabItem | undefined> {
    const [row] = await writeDatabase()
      .select()
      .from(vocabItemsTable)
      .where(
        and(
          eq(vocabItemsTable.id, id),
          options?.includeDeleted ? undefined : isNull(vocabItemsTable.deletedAt),
        ),
      )
      .limit(1)
    return row
  }

  async getByLangAndLemma(
    lang: string,
    lemma: string,
    options?: { includeDeleted?: boolean },
  ): Promise<VocabItem | undefined> {
    const normalizedLang = normalizeVocabLang(lang)
    const normalizedLemma = normalizeVocabLemma(lemma)
    const [row] = await db
      .select()
      .from(vocabItemsTable)
      .where(
        and(
          eq(vocabItemsTable.lang, normalizedLang),
          eq(vocabItemsTable.lemma, normalizedLemma),
          options?.includeDeleted ? undefined : isNull(vocabItemsTable.deletedAt),
        ),
      )
      .limit(1)
    return row
  }

  async getWithContexts(id: string): Promise<VocabItemWithContexts | undefined> {
    const item = await this.getById(id)
    if (!item) return undefined
    const contexts = await this.getContextsByVocabIds([item.id])
    return { ...item, contexts }
  }

  async listActiveByLang(lang: string, statuses?: VocabStatus[]): Promise<VocabItem[]> {
    const normalizedLang = normalizeVocabLang(lang)
    return db
      .select()
      .from(vocabItemsTable)
      .where(
        and(
          eq(vocabItemsTable.lang, normalizedLang),
          isNull(vocabItemsTable.deletedAt),
          statuses && statuses.length > 0 ? inArray(vocabItemsTable.status, statuses) : undefined,
        ),
      )
      .orderBy(desc(vocabItemsTable.updatedAt), desc(vocabItemsTable.id))
  }

  /**
   * Upsert a vocab item keyed by `(lang, lemma)`.
   * - Active row: merges explicitly provided fields and preserves existing metadata/review state.
   * - Soft-deleted row: revives cleanly (`deletedAt = null`) with fresh defaults unless specified.
   */
  async upsert(input: VocabUpsertInput): Promise<VocabItem> {
    const lang = normalizeVocabLang(input.lang)
    const lemma = normalizeVocabLemma(input.lemma)
    const term = normalizeVocabTerm(input.term)
    const now = input.now ?? Date.now()

    const existing = await this.getByLangAndLemma(lang, lemma, { includeDeleted: true })
    const isRevive = existing !== undefined && existing.deletedAt !== null

    const record: VocabItemSchema =
      existing && !isRevive
        ? {
            id: existing.id,
            lang,
            term,
            lemma,
            phonetic: input.phonetic !== undefined ? input.phonetic : existing.phonetic,
            dictSummary: input.dictSummary !== undefined ? input.dictSummary : existing.dictSummary,
            aiNote: input.aiNote !== undefined ? input.aiNote : existing.aiNote,
            status: input.status ?? existing.status,
            reviewCount: input.reviewCount ?? existing.reviewCount,
            reviewState: input.reviewState !== undefined ? input.reviewState : existing.reviewState,
            dueAt: input.dueAt !== undefined ? input.dueAt : existing.dueAt,
            lastReviewedAt:
              input.lastReviewedAt !== undefined ? input.lastReviewedAt : existing.lastReviewedAt,
            createdAt: existing.createdAt,
            updatedAt: now,
            deletedAt: null,
          }
        : {
            id: existing?.id ?? (input.id?.trim() || generateId()),
            lang,
            term,
            lemma,
            phonetic: input.phonetic ?? null,
            dictSummary: input.dictSummary ?? null,
            aiNote: input.aiNote ?? null,
            status: input.status ?? "new",
            reviewCount: input.reviewCount ?? 0,
            reviewState: input.reviewState ?? null,
            dueAt: input.dueAt ?? null,
            lastReviewedAt: input.lastReviewedAt ?? null,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            deletedAt: null,
          }

    const [saved] = await writeRows(
      vocabItemsTable,
      (tx) =>
        tx
          .insert(vocabItemsTable)
          .values(record)
          .onConflictDoUpdate({
            target: [vocabItemsTable.lang, vocabItemsTable.lemma],
            set: {
              term: record.term,
              phonetic: record.phonetic ?? null,
              dictSummary: record.dictSummary ?? null,
              aiNote: record.aiNote ?? null,
              status: record.status ?? "new",
              reviewCount: record.reviewCount ?? 0,
              reviewState: record.reviewState ?? null,
              dueAt: record.dueAt ?? null,
              lastReviewedAt: record.lastReviewedAt ?? null,
              updatedAt: record.updatedAt,
              deletedAt: null,
            },
          }),
      { returning: true },
    )

    if (!saved) {
      throw new Error(`Failed to upsert vocab item for ${lang}:${lemma}`)
    }
    return saved
  }

  async update(id: string, patch: VocabUpdateInput): Promise<VocabItem | undefined> {
    const now = patch.updatedAt ?? Date.now()
    const setValues: Partial<VocabItemSchema> = { updatedAt: now }

    if (patch.term !== undefined) setValues.term = normalizeVocabTerm(patch.term)
    if (patch.phonetic !== undefined) setValues.phonetic = patch.phonetic
    if (patch.dictSummary !== undefined) setValues.dictSummary = patch.dictSummary
    if (patch.aiNote !== undefined) setValues.aiNote = patch.aiNote
    if (patch.status !== undefined) setValues.status = patch.status
    if (patch.reviewCount !== undefined) setValues.reviewCount = patch.reviewCount
    if (patch.reviewState !== undefined) setValues.reviewState = patch.reviewState
    if (patch.dueAt !== undefined) setValues.dueAt = patch.dueAt
    if (patch.lastReviewedAt !== undefined) setValues.lastReviewedAt = patch.lastReviewedAt

    const [updated] = await writeRows(
      vocabItemsTable,
      (tx) =>
        tx
          .update(vocabItemsTable)
          .set(setValues)
          .where(and(eq(vocabItemsTable.id, id), isNull(vocabItemsTable.deletedAt))),
      { returning: true, review: patch.lastReviewedAt != null },
    )

    return updated
  }

  async recordReview(
    id: string,
    review: {
      status: VocabStatus
      reviewCount: number
      reviewState: VocabReviewState | null
      dueAt: number | null
      lastReviewedAt: number
      updatedAt?: number
    },
  ): Promise<VocabItem | undefined> {
    return this.update(id, {
      status: review.status,
      reviewCount: review.reviewCount,
      reviewState: review.reviewState,
      dueAt: review.dueAt,
      lastReviewedAt: review.lastReviewedAt,
      updatedAt: review.updatedAt ?? review.lastReviewedAt,
    })
  }

  async softDelete(id: string, deletedAt = Date.now()): Promise<boolean> {
    const deleted = await writeRows(
      vocabItemsTable,
      (tx) =>
        tx
          .update(vocabItemsTable)
          .set({ deletedAt, updatedAt: deletedAt })
          .where(and(eq(vocabItemsTable.id, id), isNull(vocabItemsTable.deletedAt))),
      { returning: true },
    )

    if (deleted.length === 0) return false

    await writeRows(vocabContextsTable, (tx) =>
      tx
        .update(vocabContextsTable)
        .set({ deletedAt, updatedAt: deletedAt })
        .where(and(eq(vocabContextsTable.vocabId, id), isNull(vocabContextsTable.deletedAt))),
    )

    return true
  }

  /**
   * Attach a sentence context to a vocab item, deduplicating identical occurrences
   * within `(vocabId, entryId, source)` by exact offset+quote or normalized sentence+quote.
   */
  async attachContext(input: VocabContextAttachInput): Promise<VocabContext> {
    const vocabId = normalizeRequired(input.vocabId, "vocabId")
    const entryId = normalizeRequired(input.entryId, "entryId")
    const sentence = normalizeRequired(input.sentence, "sentence")
    const quote = normalizeRequired(input.quote, "quote")
    const now = input.now ?? Date.now()

    const existingRows = await db
      .select()
      .from(vocabContextsTable)
      .where(
        and(
          eq(vocabContextsTable.vocabId, vocabId),
          eq(vocabContextsTable.entryId, entryId),
          eq(vocabContextsTable.source, input.source),
          isNull(vocabContextsTable.deletedAt),
        ),
      )

    const normalizedSentence = normalizeWhitespace(sentence).toLowerCase()
    const normalizedQuote = normalizeWhitespace(quote).toLowerCase()

    const duplicate = existingRows.find((row) => {
      const sameOffsets =
        input.startOffset != null &&
        input.endOffset != null &&
        row.startOffset === input.startOffset &&
        row.endOffset === input.endOffset &&
        normalizeWhitespace(row.quote).toLowerCase() === normalizedQuote
      if (sameOffsets) return true
      return (
        normalizeWhitespace(row.sentence).toLowerCase() === normalizedSentence &&
        normalizeWhitespace(row.quote).toLowerCase() === normalizedQuote
      )
    })

    if (duplicate) {
      const needsUpdate =
        (input.translation != null && input.translation !== duplicate.translation) ||
        (input.startOffset != null && duplicate.startOffset == null) ||
        (input.endOffset != null && duplicate.endOffset == null) ||
        (!!input.prefix && !duplicate.prefix) ||
        (!!input.suffix && !duplicate.suffix)

      if (!needsUpdate) {
        return duplicate
      }

      const [updated] = await writeRows(
        vocabContextsTable,
        (tx) =>
          tx
            .update(vocabContextsTable)
            .set({
              translation: input.translation ?? duplicate.translation,
              prefix: input.prefix || duplicate.prefix,
              suffix: input.suffix || duplicate.suffix,
              startOffset: input.startOffset ?? duplicate.startOffset,
              endOffset: input.endOffset ?? duplicate.endOffset,
              updatedAt: now,
            })
            .where(eq(vocabContextsTable.id, duplicate.id)),
        { returning: true },
      )

      return updated ?? duplicate
    }

    const record: VocabContextSchema = {
      id: input.id?.trim() || generateId(),
      vocabId,
      entryId,
      source: input.source,
      sentence,
      translation: input.translation ?? null,
      quote,
      prefix: input.prefix ?? "",
      suffix: input.suffix ?? "",
      startOffset: input.startOffset ?? null,
      endOffset: input.endOffset ?? null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }

    const [created] = await writeRows(
      vocabContextsTable,
      (tx) => tx.insert(vocabContextsTable).values(record),
      { returning: true },
    )
    if (!created) {
      throw new Error(`Failed to attach vocab context for ${vocabId}`)
    }
    return created
  }

  async getContextsByVocabIds(vocabIds: string[]): Promise<VocabContextWithEntry[]> {
    if (vocabIds.length === 0) return []
    return writeDatabase()
      .select({
        id: vocabContextsTable.id,
        vocabId: vocabContextsTable.vocabId,
        entryId: vocabContextsTable.entryId,
        source: vocabContextsTable.source,
        sentence: vocabContextsTable.sentence,
        translation: vocabContextsTable.translation,
        quote: vocabContextsTable.quote,
        prefix: vocabContextsTable.prefix,
        suffix: vocabContextsTable.suffix,
        startOffset: vocabContextsTable.startOffset,
        endOffset: vocabContextsTable.endOffset,
        createdAt: vocabContextsTable.createdAt,
        updatedAt: vocabContextsTable.updatedAt,
        deletedAt: vocabContextsTable.deletedAt,
        articleId: entriesTable.id,
        articleTitle: entriesTable.title,
        articleUrl: entriesTable.url,
        feedId: entriesTable.feedId,
        feedTitle: feedsTable.title,
        feedUrl: feedsTable.url,
      })
      .from(vocabContextsTable)
      .leftJoin(
        entriesTable,
        and(eq(entriesTable.id, vocabContextsTable.entryId), isNull(entriesTable.deletedAt)),
      )
      .leftJoin(feedsTable, eq(feedsTable.id, entriesTable.feedId))
      .where(
        and(inArray(vocabContextsTable.vocabId, vocabIds), isNull(vocabContextsTable.deletedAt)),
      )
      .orderBy(desc(vocabContextsTable.createdAt), desc(vocabContextsTable.id))
  }

  async getContextsByEntryId(entryId: string): Promise<VocabContext[]> {
    return db
      .select()
      .from(vocabContextsTable)
      .where(and(eq(vocabContextsTable.entryId, entryId), isNull(vocabContextsTable.deletedAt)))
      .orderBy(
        sql`CASE WHEN ${vocabContextsTable.startOffset} IS NULL THEN 1 ELSE 0 END ASC`,
        asc(vocabContextsTable.startOffset),
        asc(vocabContextsTable.createdAt),
      )
  }

  async softDeleteContext(id: string, deletedAt = Date.now()): Promise<boolean> {
    const deleted = await writeRows(
      vocabContextsTable,
      (tx) =>
        tx
          .update(vocabContextsTable)
          .set({ deletedAt, updatedAt: deletedAt })
          .where(and(eq(vocabContextsTable.id, id), isNull(vocabContextsTable.deletedAt))),
      { returning: true },
    )
    return deleted.length > 0
  }

  async list(query: VocabListQuery = {}): Promise<VocabListResult> {
    const limit = Math.max(1, Math.min(query.limit ?? 50, 500))
    const offset = Math.max(0, query.offset ?? 0)
    const conditions = []

    if (!query.includeDeleted) {
      conditions.push(isNull(vocabItemsTable.deletedAt))
    }
    if (query.lang?.trim()) {
      conditions.push(eq(vocabItemsTable.lang, normalizeVocabLang(query.lang)))
    }
    if (query.status) {
      conditions.push(eq(vocabItemsTable.status, query.status))
    }

    if (query.sourceType === "x") {
      conditions.push(
        exists(
          db
            .select({ one: sql`1` })
            .from(vocabContextsTable)
            .leftJoin(entriesTable, eq(entriesTable.id, vocabContextsTable.entryId))
            .leftJoin(feedsTable, eq(feedsTable.id, entriesTable.feedId))
            .where(
              and(
                eq(vocabContextsTable.vocabId, vocabItemsTable.id),
                isNull(vocabContextsTable.deletedAt),
                or(
                  eq(vocabContextsTable.source, "x_reply"),
                  sql`lower(coalesce(${feedsTable.url}, '')) like 'x://%'`,
                ),
              ),
            ),
        ),
      )
    } else if (query.sourceType === "rss") {
      conditions.push(
        exists(
          db
            .select({ one: sql`1` })
            .from(vocabContextsTable)
            .leftJoin(entriesTable, eq(entriesTable.id, vocabContextsTable.entryId))
            .leftJoin(feedsTable, eq(feedsTable.id, entriesTable.feedId))
            .where(
              and(
                eq(vocabContextsTable.vocabId, vocabItemsTable.id),
                isNull(vocabContextsTable.deletedAt),
                ne(vocabContextsTable.source, "x_reply"),
                sql`lower(coalesce(${feedsTable.url}, '')) not like 'x://%'`,
              ),
            ),
        ),
      )
    }

    const search = query.query?.trim()
    if (search) {
      const pattern = `%${escapeLikePattern(search.toLowerCase())}%`
      conditions.push(
        or(
          sql`lower(coalesce(${vocabItemsTable.term}, '')) like ${pattern} escape '!'`,
          sql`lower(coalesce(${vocabItemsTable.lemma}, '')) like ${pattern} escape '!'`,
          sql`lower(coalesce(${vocabItemsTable.dictSummary}, '')) like ${pattern} escape '!'`,
          sql`lower(coalesce(${vocabItemsTable.aiNote}, '')) like ${pattern} escape '!'`,
          exists(
            db
              .select({ one: sql`1` })
              .from(vocabContextsTable)
              .where(
                and(
                  eq(vocabContextsTable.vocabId, vocabItemsTable.id),
                  isNull(vocabContextsTable.deletedAt),
                  or(
                    sql`lower(coalesce(${vocabContextsTable.sentence}, '')) like ${pattern} escape '!'`,
                    sql`lower(coalesce(${vocabContextsTable.translation}, '')) like ${pattern} escape '!'`,
                    sql`lower(coalesce(${vocabContextsTable.quote}, '')) like ${pattern} escape '!'`,
                  ),
                ),
              ),
          ),
        ),
      )
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined

    const [totalRow] = await db.select({ total: count() }).from(vocabItemsTable).where(whereClause)

    const items = await db
      .select()
      .from(vocabItemsTable)
      .where(whereClause)
      .orderBy(desc(vocabItemsTable.updatedAt), desc(vocabItemsTable.id))
      .limit(limit)
      .offset(offset)

    const hydrated = await this.hydrateContexts(items)
    return {
      items: hydrated,
      total: Number(totalRow?.total ?? 0),
    }
  }

  async listDueForReview(query: VocabDueQuery = {}): Promise<VocabItemWithContexts[]> {
    const now = query.now ?? Date.now()
    const limit = Math.max(1, Math.min(query.limit ?? 20, 200))
    const includeNew = query.includeNew ?? true

    const dueClause = includeNew
      ? or(isNull(vocabItemsTable.dueAt), lte(vocabItemsTable.dueAt, now))
      : lte(vocabItemsTable.dueAt, now)

    const items = await db
      .select()
      .from(vocabItemsTable)
      .where(
        and(
          isNull(vocabItemsTable.deletedAt),
          ne(vocabItemsTable.status, "mastered"),
          query.lang?.trim() ? eq(vocabItemsTable.lang, normalizeVocabLang(query.lang)) : undefined,
          dueClause,
        ),
      )
      .orderBy(
        sql`CASE WHEN ${vocabItemsTable.dueAt} IS NULL THEN 1 ELSE 0 END ASC`,
        asc(vocabItemsTable.dueAt),
        asc(vocabItemsTable.createdAt),
        asc(vocabItemsTable.id),
      )
      .limit(limit)

    return this.hydrateContexts(items)
  }

  async getDeltaSince(since: number): Promise<VocabSyncDelta> {
    const serverTime = Date.now()
    const [items, contexts] = await Promise.all([
      db
        .select()
        .from(vocabItemsTable)
        .where(gte(vocabItemsTable.updatedAt, since))
        .orderBy(asc(vocabItemsTable.updatedAt), asc(vocabItemsTable.id)),
      db
        .select()
        .from(vocabContextsTable)
        .where(gte(vocabContextsTable.updatedAt, since))
        .orderBy(asc(vocabContextsTable.updatedAt), asc(vocabContextsTable.id)),
    ])
    return { serverTime, since, items, contexts }
  }

  async upsertItemFromSync(item: VocabItemSchema): Promise<{ applied: boolean; item: VocabItem }> {
    const normalized: VocabItemSchema = {
      ...item,
      id: normalizeRequired(item.id, "id"),
      lang: normalizeVocabLang(item.lang),
      lemma: normalizeVocabLemma(item.lemma),
      term: normalizeVocabTerm(item.term),
    }

    const existingById = await this.getById(normalized.id, { includeDeleted: true })
    if (existingById) {
      if (existingById.updatedAt > normalized.updatedAt) {
        return { applied: false, item: existingById }
      }
      const [updated] = await db
        .update(vocabItemsTable)
        .set({
          lang: normalized.lang,
          term: normalized.term,
          lemma: normalized.lemma,
          phonetic: normalized.phonetic ?? null,
          dictSummary: normalized.dictSummary ?? null,
          aiNote: normalized.aiNote ?? null,
          status: normalized.status ?? "new",
          reviewCount: normalized.reviewCount ?? 0,
          reviewState: normalized.reviewState ?? null,
          dueAt: normalized.dueAt ?? null,
          lastReviewedAt: normalized.lastReviewedAt ?? null,
          updatedAt: normalized.updatedAt,
          deletedAt: normalized.deletedAt ?? null,
        })
        .where(eq(vocabItemsTable.id, existingById.id))
        .returning()
      return { applied: true, item: updated ?? existingById }
    }

    const existingByLemma = await this.getByLangAndLemma(normalized.lang, normalized.lemma, {
      includeDeleted: true,
    })
    if (existingByLemma) {
      if (existingByLemma.updatedAt > normalized.updatedAt) {
        return { applied: false, item: existingByLemma }
      }
      const [updated] = await db
        .update(vocabItemsTable)
        .set({
          term: normalized.term,
          phonetic: normalized.phonetic ?? null,
          dictSummary: normalized.dictSummary ?? null,
          aiNote: normalized.aiNote ?? null,
          status: normalized.status ?? "new",
          reviewCount: normalized.reviewCount ?? 0,
          reviewState: normalized.reviewState ?? null,
          dueAt: normalized.dueAt ?? null,
          lastReviewedAt: normalized.lastReviewedAt ?? null,
          updatedAt: normalized.updatedAt,
          deletedAt: normalized.deletedAt ?? null,
        })
        .where(eq(vocabItemsTable.id, existingByLemma.id))
        .returning()
      return { applied: true, item: updated ?? existingByLemma }
    }

    const [created] = await db.insert(vocabItemsTable).values(normalized).returning()
    if (!created) {
      throw new Error(`Failed to sync vocab item ${normalized.id}`)
    }
    return { applied: true, item: created }
  }

  async upsertContextFromSync(
    context: VocabContextSchema,
  ): Promise<{ applied: boolean; context: VocabContext }> {
    const id = normalizeRequired(context.id, "id")
    const normalizedContext: VocabContextSchema = {
      ...context,
      id,
      vocabId: normalizeRequired(context.vocabId, "vocabId"),
      entryId: normalizeRequired(context.entryId, "entryId"),
    }
    const [existing] = await db
      .select()
      .from(vocabContextsTable)
      .where(eq(vocabContextsTable.id, id))
      .limit(1)

    if (existing && existing.updatedAt > normalizedContext.updatedAt) {
      return { applied: false, context: existing }
    }

    const [saved] = await db
      .insert(vocabContextsTable)
      .values(normalizedContext)
      .onConflictDoUpdate({
        target: vocabContextsTable.id,
        set: {
          vocabId: normalizedContext.vocabId,
          entryId: normalizedContext.entryId,
          source: normalizedContext.source,
          sentence: normalizedContext.sentence,
          translation: normalizedContext.translation ?? null,
          quote: normalizedContext.quote,
          prefix: normalizedContext.prefix ?? "",
          suffix: normalizedContext.suffix ?? "",
          startOffset: normalizedContext.startOffset ?? null,
          endOffset: normalizedContext.endOffset ?? null,
          updatedAt: normalizedContext.updatedAt,
          deletedAt: normalizedContext.deletedAt ?? null,
        },
      })
      .returning()

    if (!saved) {
      throw new Error(`Failed to sync vocab context ${id}`)
    }
    return { applied: true, context: saved }
  }

  private async hydrateContexts(items: VocabItem[]): Promise<VocabItemWithContexts[]> {
    if (items.length === 0) return []
    const contexts = await this.getContextsByVocabIds(items.map((item) => item.id))
    const byVocabId = new Map<string, VocabContextWithEntry[]>()
    for (const ctx of contexts) {
      const bucket = byVocabId.get(ctx.vocabId)
      if (bucket) {
        bucket.push(ctx)
      } else {
        byVocabId.set(ctx.vocabId, [ctx])
      }
    }
    return items.map((item) => ({
      ...item,
      contexts: byVocabId.get(item.id) ?? [],
    }))
  }
}

export const VocabService = new VocabServiceStatic()
