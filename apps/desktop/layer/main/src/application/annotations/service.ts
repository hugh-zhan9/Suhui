import { randomUUID } from "node:crypto"

import type { EntryHighlightSchema } from "@suhui/database/schemas/types"
import { EntryService } from "@suhui/database/services/entry"
import { EntryAnnotationService } from "@suhui/database/services/entry-annotation"
import type { AnnotationLibraryQuery } from "@suhui/shared/annotations"

import { DBManager } from "~/manager/db"

import { articleText, createHighlightAnchor, relocateHighlightAnchor } from "./anchor"

const annotationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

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
    const anchor = createHighlightAnchor(text, input)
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
    const relocated: EntryHighlightSchema[] = []
    for (const highlight of highlights) {
      const text = this.getSourceTextOrNull(entry, highlight.source)
      const next = text
        ? relocateHighlightAnchor(text, highlight)
        : { ...highlight, startOffset: null, endOffset: null, status: "orphaned" as const }
      const updated = { ...highlight, ...next, updatedAt: Date.now() }
      await EntryAnnotationService.upsertHighlight(updated)
      relocated.push(updated)
    }
    return relocated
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
