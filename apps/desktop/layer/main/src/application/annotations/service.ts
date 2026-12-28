import { randomUUID } from "node:crypto"

import type { EntryHighlightSchema } from "@suhui/database/schemas/types"
import { EntryService } from "@suhui/database/services/entry"
import { EntryAnnotationService } from "@suhui/database/services/entry-annotation"
import { TranslationService } from "@suhui/database/services/translation"
import type { AnnotationLibraryQuery } from "@suhui/shared/annotations"

import { DBManager } from "~/manager/db"

import { createHtmlTranslationPlan } from "../translation/html"
import { TRANSLATION_PLAN_VERSION } from "../translation/reader-session"
import { computeTranslationSourceHash } from "../translation/source-hash"
import { articleText, createHighlightAnchor, relocateHighlightAnchor } from "./anchor"

const annotationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const isQuoteNotFoundError = (error: unknown) =>
  error instanceof Error && error.message === "Highlight quote cannot be located"

export class AnnotationApplicationService {
  listLibrary(input: AnnotationLibraryQuery = {}) {
    const { kind, cursor, limit = 50 } = input
    if (kind !== undefined && kind !== "note" && kind !== "highlight") {
      throw new Error("Invalid annotation kind")
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Annotation page size must be between 1 and 100")
    }
    if (
      cursor &&
      (!Number.isSafeInteger(cursor.updatedAt) ||
        typeof cursor.id !== "string" ||
        !cursor.id ||
        (cursor.kind !== "note" && cursor.kind !== "highlight"))
    ) {
      throw new Error("Invalid annotation cursor")
    }
    return EntryAnnotationService.listLibrary({ kind, cursor, limit })
  }

  async list(entryId: string) {
    const [notes, highlights] = await Promise.all([
      EntryAnnotationService.getNotes([entryId]),
      EntryAnnotationService.getHighlights([entryId]),
    ])
    return { notes, highlights }
  }

  async createNote(entryId: string, content: string, id?: string) {
    return DBManager.runTrackedOperation(() => this.createNoteUnlocked(entryId, content, id))
  }

  private async createNoteUnlocked(entryId: string, content: string, id?: string) {
    if (id !== undefined) {
      if (typeof id !== "string" || !annotationIdPattern.test(id)) {
        throw new Error("Invalid annotation ID")
      }
      const existing = await EntryAnnotationService.getNote(id)
      if (existing?.entryId === entryId) return existing
    }
    await this.getEntry(entryId)
    const normalized = content.trim()
    if (!normalized) throw new Error("Note content is empty")
    const now = Date.now()
    const note = {
      id: id ?? randomUUID(),
      entryId,
      content: normalized,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }
    const created = await EntryAnnotationService.createNote(note)
    if (created) return created
    const existing = await EntryAnnotationService.getNote(note.id)
    if (existing?.entryId === entryId) return existing
    throw new Error("Note ID is already in use")
  }

  async updateNote(id: string, content: string, expectedUpdatedAt: number) {
    return DBManager.runTrackedOperation(() =>
      this.updateNoteUnlocked(id, content, expectedUpdatedAt),
    )
  }

  private async updateNoteUnlocked(id: string, content: string, expectedUpdatedAt: number) {
    const normalized = content.trim()
    if (!normalized) throw new Error("Note content is empty")
    const nextUpdatedAt = Math.max(Date.now(), expectedUpdatedAt + 1)
    const updated = await EntryAnnotationService.updateNoteIfUnchanged(
      id,
      normalized,
      expectedUpdatedAt,
      nextUpdatedAt,
    )
    if (updated) return updated
    if (!(await EntryAnnotationService.getNote(id))) throw new Error("Note not found")
    throw new Error("Note was changed by another edit")
  }

  deleteNote(id: string) {
    return DBManager.runTrackedOperation(() => EntryAnnotationService.deleteNote(id, Date.now()))
  }

  async createHighlight(input: {
    id?: string
    entryId: string
    source: "rss" | "readability"
    quote: string
    prefix?: string
    suffix?: string
    startOffset?: number | null
    endOffset?: number | null
  }) {
    return DBManager.runTrackedOperation(() => this.createHighlightUnlocked(input))
  }

  private async createHighlightUnlocked(input: {
    id?: string
    entryId: string
    source: "rss" | "readability"
    quote: string
    prefix?: string
    suffix?: string
    startOffset?: number | null
    endOffset?: number | null
  }) {
    if (input.id !== undefined) {
      if (typeof input.id !== "string" || !annotationIdPattern.test(input.id)) {
        throw new Error("Invalid annotation ID")
      }
      const existing = await EntryAnnotationService.getHighlight(input.id)
      if (existing?.entryId === input.entryId) return existing
    }
    const entry = await this.getEntry(input.entryId)
    const text = this.getSourceText(entry, input.source)
    let anchor: ReturnType<typeof createHighlightAnchor>
    try {
      anchor = createHighlightAnchor(text, input)
    } catch (error) {
      if (!isQuoteNotFoundError(error)) throw error
      anchor = await this.createTranslatedHighlightAnchor(entry, input)
    }
    const now = Date.now()
    const highlight = {
      id: input.id ?? randomUUID(),
      entryId: input.entryId,
      source: input.source,
      ...anchor,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }
    const created = await EntryAnnotationService.createHighlight(highlight)
    if (created) return created
    const existing = await EntryAnnotationService.getHighlight(highlight.id)
    if (existing?.entryId === input.entryId) return existing
    throw new Error("Highlight ID is already in use")
  }

  deleteHighlight(id: string) {
    return DBManager.runTrackedOperation(() =>
      EntryAnnotationService.deleteHighlight(id, Date.now()),
    )
  }

  async relocate(entryId: string) {
    return DBManager.runTrackedOperation(() => this.relocateUnlocked(entryId))
  }

  private async relocateUnlocked(entryId: string) {
    const entry = await this.getEntry(entryId)
    const highlights = await EntryAnnotationService.getHighlights([entryId])
    const translatedCandidates = new Map<"rss" | "readability", string[]>()
    const getCandidates = async (source: "rss" | "readability") => {
      const cached = translatedCandidates.get(source)
      if (cached) return cached
      const loaded = await this.getTranslatedCandidateTexts(entry, source)
      translatedCandidates.set(source, loaded)
      return loaded
    }
    const relocated: EntryHighlightSchema[] = []
    for (const highlight of highlights) {
      const text = this.getSourceTextOrNull(entry, highlight.source)
      let next = text
        ? relocateHighlightAnchor(text, highlight)
        : { ...highlight, startOffset: null, endOffset: null, status: "orphaned" as const }
      if (next.status === "orphaned" && text) {
        for (const candidate of await getCandidates(highlight.source)) {
          const candidateAnchor = relocateHighlightAnchor(candidate, highlight)
          if (candidateAnchor.status === "active") {
            next = candidateAnchor
            break
          }
        }
      }
      if (
        next.startOffset === highlight.startOffset &&
        next.endOffset === highlight.endOffset &&
        next.status === highlight.status &&
        next.prefix === highlight.prefix &&
        next.suffix === highlight.suffix
      ) {
        relocated.push(highlight)
        continue
      }
      const updated = { ...highlight, ...next, updatedAt: Date.now() }
      await EntryAnnotationService.upsertHighlight(updated)
      relocated.push(updated)
    }
    return relocated
  }

  private async createTranslatedHighlightAnchor(
    entry: Awaited<ReturnType<typeof EntryService.getEntryMany>>[number],
    input: {
      source: "rss" | "readability"
      quote: string
      prefix?: string
      suffix?: string
      startOffset?: number | null
      endOffset?: number | null
    },
  ) {
    const candidates = await this.getTranslatedCandidateTexts(entry, input.source)
    for (const candidate of candidates) {
      try {
        return createHighlightAnchor(candidate, input)
      } catch (error) {
        if (!isQuoteNotFoundError(error)) throw error
      }
    }
    throw new Error("Highlight quote cannot be located")
  }

  private async getTranslatedCandidateTexts(
    entry: Awaited<ReturnType<typeof EntryService.getEntryMany>>[number],
    source: "rss" | "readability",
  ): Promise<string[]> {
    const target = source === "readability" ? "readabilityContent" : "content"
    const sourceHtml = entry[target]
    if (!sourceHtml) return []

    const currentSourceHash = computeTranslationSourceHash(entry)
    const rows = await TranslationService.getTranslationsByEntryId(entry.id)
    const candidates: string[] = []
    const coveredLanguages = new Set<string>()

    const orderedRows = [...rows].sort((left, right) => {
      const leftCurrent = left.sourceHash === currentSourceHash ? 0 : 1
      const rightCurrent = right.sourceHash === currentSourceHash ? 0 : 1
      return leftCurrent - rightCurrent
    })

    for (const row of orderedRows) {
      const html = row[target]
      if (!html) continue
      if (row.sourceHash === currentSourceHash) coveredLanguages.add(row.language)
      const text = articleText(html)
      if (text && !candidates.includes(text)) candidates.push(text)
    }

    const savedBatches = await TranslationService.getBatchesByEntryId(entry.id)
    const batchesByLanguage = new Map<string, typeof savedBatches>()
    for (const batch of savedBatches) {
      if (
        batch.target !== target ||
        batch.sourceHash !== currentSourceHash ||
        batch.planVersion !== TRANSLATION_PLAN_VERSION ||
        coveredLanguages.has(batch.language)
      ) {
        continue
      }
      const list = batchesByLanguage.get(batch.language) ?? []
      list.push(batch)
      batchesByLanguage.set(batch.language, list)
    }

    if (batchesByLanguage.size > 0) {
      const plan = createHtmlTranslationPlan(sourceHtml)
      const batchOffsets = new Map<string, { offset: number; length: number }>()
      let offset = 0
      plan.batches.forEach((texts, index) => {
        batchOffsets.set(`${target}:${index + 1}`, { offset, length: texts.length })
        offset += texts.length
      })

      for (const batches of batchesByLanguage.values()) {
        const translated = Array.from<string | undefined>({ length: plan.units.length })
        let applied = 0
        for (const batch of batches) {
          const slot = batchOffsets.get(batch.batchId)
          if (
            !slot ||
            !Array.isArray(batch.values) ||
            batch.values.length !== slot.length ||
            batch.values.some((value) => typeof value !== "string" || !value.trim())
          ) {
            continue
          }
          try {
            plan.validateBatchTranslations(slot.offset, batch.values)
          } catch {
            continue
          }
          batch.values.forEach((value, idx) => {
            translated[slot.offset + idx] = value
          })
          applied += 1
        }
        if (applied > 0) {
          const partialText = articleText(plan.rebuildPartial(translated))
          if (partialText && !candidates.includes(partialText)) candidates.push(partialText)
        }
      }
    }

    return candidates
  }

  private async getEntry(entryId: string) {
    const [entry] = await EntryService.getEntryMany([entryId])
    if (!entry) throw new Error("Entry not found")
    return entry
  }

  private getSourceText(
    entry: Awaited<ReturnType<typeof EntryService.getEntryMany>>[number],
    source: "rss" | "readability",
  ) {
    const html = source === "readability" ? entry.readabilityContent : entry.content
    if (!html) throw new Error(`Entry ${source} content is empty`)
    return articleText(html)
  }

  private getSourceTextOrNull(
    entry: Awaited<ReturnType<typeof EntryService.getEntryMany>>[number],
    source: "rss" | "readability",
  ) {
    const html = source === "readability" ? entry.readabilityContent : entry.content
    return html ? articleText(html) : null
  }
}

export const annotationApplicationService = new AnnotationApplicationService()
