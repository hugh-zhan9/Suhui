import { beforeEach, describe, expect, it, vi } from "vitest"

import { TRANSLATION_PLAN_VERSION } from "../translation/reader-session"
import { computeTranslationSourceHash } from "../translation/source-hash"
import { AnnotationApplicationService } from "./service"

const {
  getEntryMany,
  getHighlights,
  upsertHighlight,
  createHighlight,
  getHighlight,
  createNote,
  getNote,
  runTrackedOperation,
  listLibrary,
  getTranslationsByEntryId,
  getBatchesByEntryId,
} = vi.hoisted(() => ({
  getEntryMany: vi.fn(),
  getHighlights: vi.fn(),
  upsertHighlight: vi.fn(),
  createHighlight: vi.fn(async (highlight) => highlight),
  getHighlight: vi.fn(),
  createNote: vi.fn(async (note) => note),
  getNote: vi.fn(),
  listLibrary: vi.fn(),
  runTrackedOperation: vi.fn((operation: () => Promise<unknown>) => operation()),
  getTranslationsByEntryId: vi.fn(async () => []),
  getBatchesByEntryId: vi.fn(async () => []),
}))

vi.mock("@suhui/database/services/entry", () => ({ EntryService: { getEntryMany } }))
vi.mock("@suhui/database/services/entry-annotation", () => ({
  EntryAnnotationService: {
    getNotes: vi.fn(),
    getHighlights,
    upsertHighlight,
    createHighlight,
    getHighlight,
    createNote,
    getNote,
    listLibrary,
  },
}))
vi.mock("@suhui/database/services/translation", () => ({
  TranslationService: {
    getTranslationsByEntryId,
    getBatchesByEntryId,
  },
}))
vi.mock("~/manager/db", () => ({
  DBManager: { runTrackedOperation },
}))

describe("AnnotationApplicationService library", () => {
  beforeEach(() => vi.clearAllMocks())

  it("uses a bounded default and forwards a typed cursor", async () => {
    listLibrary.mockResolvedValue({ items: [], nextCursor: null })
    const service = new AnnotationApplicationService()
    await service.listLibrary()
    expect(listLibrary).toHaveBeenLastCalledWith({ limit: 50 })
    const input = {
      kind: "note" as const,
      cursor: { updatedAt: 12, id: "n1", kind: "note" as const },
      limit: 100,
    }
    await service.listLibrary(input)
    expect(listLibrary).toHaveBeenLastCalledWith(input)
  })

  it.each([0, -1, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid page size %s before querying",
    (limit) => {
      expect(() => new AnnotationApplicationService().listLibrary({ limit })).toThrow("page size")
      expect(listLibrary).not.toHaveBeenCalled()
    },
  )

  it("rejects malformed filters and cursors", () => {
    const service = new AnnotationApplicationService()
    expect(() => service.listLibrary({ kind: "invalid" as never })).toThrow("kind")
    expect(() => service.listLibrary({ cursor: { id: "", updatedAt: 1, kind: "note" } })).toThrow(
      "cursor",
    )
    expect(() =>
      service.listLibrary({ cursor: { id: "n1", updatedAt: Number.NaN, kind: "note" } }),
    ).toThrow("cursor")
    expect(listLibrary).not.toHaveBeenCalled()
  })
})

describe("AnnotationApplicationService relocation", () => {
  beforeEach(() => vi.clearAllMocks())

  it("registers annotation mutations with the maintenance barrier", async () => {
    getEntryMany.mockResolvedValue([{ id: "entry-1" }])
    const service = new AnnotationApplicationService()

    await service.createNote("entry-1", "note")

    expect(runTrackedOperation).toHaveBeenCalledOnce()
  })

  it("returns an existing note for the same client ID and entry", async () => {
    const id = "0a28e536-be1b-45d7-ab34-936ee4bdaeda"
    const existing = { id, entryId: "entry-1", content: "original", deletedAt: null }
    getNote.mockResolvedValueOnce(existing)
    const service = new AnnotationApplicationService()
    await expect(service.createNote("entry-1", "retry", id)).resolves.toEqual(existing)
    expect(createNote).not.toHaveBeenCalled()
  })

  it("marks highlights orphaned when their source disappeared and continues other sources", async () => {
    getEntryMany.mockResolvedValue([
      { id: "entry-1", content: null, readabilityContent: "<p>kept quote here</p>" },
    ])
    getHighlights.mockResolvedValue([
      {
        id: "rss-highlight",
        entryId: "entry-1",
        source: "rss",
        quote: "old quote",
        prefix: "",
        suffix: "",
        startOffset: 0,
        endOffset: 9,
        status: "active",
      },
      {
        id: "readability-highlight",
        entryId: "entry-1",
        source: "readability",
        quote: "kept quote",
        prefix: "",
        suffix: " here",
        startOffset: null,
        endOffset: null,
        status: "orphaned",
      },
    ])

    const result = await new AnnotationApplicationService().relocate("entry-1")

    expect(result[0]).toMatchObject({
      id: "rss-highlight",
      status: "orphaned",
      startOffset: null,
      endOffset: null,
    })
    expect(result[1]).toMatchObject({ id: "readability-highlight", status: "active" })
    expect(upsertHighlight).toHaveBeenCalledTimes(2)
  })

  it("anchors and relocates highlights created on translated readability content", async () => {
    const entry = {
      id: "entry-1",
      title: "Not Today, So Today",
      description: null,
      content: "<p>Summary</p>",
      readabilityContent:
        '<p>As the title says: the day you are not in the mood is the best day.</p><p>I first came across this idea in Haruki Murakami\'s book <a href="https://example.com"><em>What I Talk About When I Talk About Running</em></a>. The same goes for the gym.</p>',
    }
    const translatedHtml =
      '<p>正如标题所说：当你没有心情去做某事的那天，通常是开始它最好的日子。</p><p>我首次在村上春树的作品中接触到了这个想法 <a href="https://example.com"><em>《我谈跑步，我谈跑步时谈的东西》</em></a>. 同样的情况也适用于健身房。</p>'
    getEntryMany.mockResolvedValue([entry])
    getTranslationsByEntryId.mockResolvedValue([
      {
        entryId: "entry-1",
        language: "zh-CN",
        sourceHash: computeTranslationSourceHash(entry),
        readabilityContent: translatedHtml,
        content: null,
      },
    ])

    const service = new AnnotationApplicationService()
    const created = await service.createHighlight({
      entryId: "entry-1",
      source: "readability",
      quote:
        "我首次在村上春树的作品中接触到了这个想法 《我谈跑步，我谈跑步时谈的东西》. 同样的情况也适用于健身房。",
    })

    expect(created).toMatchObject({
      entryId: "entry-1",
      source: "readability",
      status: "active",
      quote:
        "我首次在村上春树的作品中接触到了这个想法 《我谈跑步，我谈跑步时谈的东西》. 同样的情况也适用于健身房。",
    })
    expect(created.prefix).toContain("正如标题所说")

    getHighlights.mockResolvedValue([created])
    const relocated = await service.relocate("entry-1")
    expect(relocated[0]).toMatchObject({ id: created.id, status: "active" })
  })

  it("anchors highlights against saved partial translation batches before full translation completes", async () => {
    const entry = {
      id: "entry-2",
      title: "Progressive",
      description: null,
      content: null,
      readabilityContent: "<p>First paragraph.</p><p>Second paragraph.</p>",
    }
    getEntryMany.mockResolvedValue([entry])
    getTranslationsByEntryId.mockResolvedValue([])
    getBatchesByEntryId.mockResolvedValue([
      {
        entryId: "entry-2",
        language: "zh-CN",
        sourceHash: computeTranslationSourceHash(entry),
        planVersion: TRANSLATION_PLAN_VERSION,
        target: "readabilityContent",
        batchId: "readabilityContent:1",
        values: ["第一段译文。"],
      },
    ])

    const service = new AnnotationApplicationService()
    const created = await service.createHighlight({
      entryId: "entry-2",
      source: "readability",
      quote: "第一段译文。",
    })

    expect(created).toMatchObject({ status: "active", quote: "第一段译文。" })
  })

  it("does not query translations when the quote already matches original content", async () => {
    getEntryMany.mockResolvedValue([
      { id: "entry-3", content: "<p>Original quote</p>", readabilityContent: null },
    ])
    const service = new AnnotationApplicationService()

    const created = await service.createHighlight({
      entryId: "entry-3",
      source: "rss",
      quote: "Original quote",
    })

    expect(created.status).toBe("active")
    expect(getTranslationsByEntryId).not.toHaveBeenCalled()
    expect(getBatchesByEntryId).not.toHaveBeenCalled()
  })

  it("rethrows ambiguous errors when a translated quote appears multiple times without context", async () => {
    const entry = {
      id: "entry-4",
      title: "Dup",
      description: null,
      content: "<p>One and two.</p>",
      readabilityContent: null,
    }
    getEntryMany.mockResolvedValue([entry])
    getTranslationsByEntryId.mockResolvedValue([
      {
        entryId: "entry-4",
        language: "zh-CN",
        sourceHash: computeTranslationSourceHash(entry),
        content: "<p>重复片段 和 重复片段。</p>",
        readabilityContent: null,
      },
    ])

    const service = new AnnotationApplicationService()
    await expect(
      service.createHighlight({
        entryId: "entry-4",
        source: "rss",
        quote: "重复片段",
      }),
    ).rejects.toThrow("Highlight quote cannot be located uniquely")
  })
})
