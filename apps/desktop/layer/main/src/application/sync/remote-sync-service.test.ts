import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  collectionsTable,
  entriesTable,
  entryHighlightsTable,
  entryNotesTable,
  entryTagsTable,
  feedsTable,
  listsTable,
  readingQueueTable,
  subscriptionsTable,
  translationsTable,
  vocabContextsTable,
  vocabItemsTable,
} from "@suhui/database/schemas/index"
import { resetRuntimeDbType } from "@suhui/database/schemas/runtime"
import { VocabService } from "@suhui/database/services/vocab"
import { eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DBManager } from "~/manager/db"
import { createNodeRuntime } from "~/runtime/node-runtime"
import { resetMainRuntime, setMainRuntime } from "~/runtime/registry"

import { entryQueryService } from "../entry/query-service"
import { ruleApplicationService } from "../rules/service"
import { computeTranslationSourceHash } from "../translation/service"
import { remoteSyncApplicationService as sync, RemoteSyncError } from "./remote-sync-service"

// Match the main build's database alias while using the real DBManager connection.
vi.mock("@suhui/database/db", async () => {
  const { getMainDB } = await import("@suhui/database/db.main")
  return {
    get db() {
      return getMainDB()
    },
  }
})

let dataDir: string
const createdAt = "2026-01-01T00:00:00.000Z"
const newestSource = {
  title: "newest-b",
  content: "<p>RSS body</p>",
  readabilityContent: "<p>Readable body</p>",
}
const translation = {
  title: "Titre",
  description: "Résumé",
  content: "<p>Texte RSS</p>",
  readabilityContent: "<p>Texte complet</p>",
  sourceHash: computeTranslationSourceHash(newestSource),
  createdAt,
}
const entry = (id: string, publishedAt: number, insertedAt: number) => ({
  id,
  guid: id,
  feedId: "active-feed",
  title: id,
  publishedAt,
  insertedAt,
})

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "suhui-remote-sync-"))
  vi.stubEnv("DB_TYPE", "sqlite")
  vi.stubEnv("DB_CONN", undefined)
  setMainRuntime(createNodeRuntime({ dataDir, logsDir: join(dataDir, "logs") }))
  await DBManager.init()

  const db = DBManager.getDB()
  await db.insert(feedsTable).values([
    { id: "active-feed", title: "Active Feed", url: "https://active.test/feed" },
    { id: "cancelled-feed", url: "https://cancelled.test/feed" },
    { id: "deleted-feed", url: "https://deleted.test/feed", deletedAt: 10 },
  ])
  await db.insert(listsTable).values({ id: "active-list", title: "Active List", view: 0 })
  const subscription = { userId: "local", view: 0 as const, isPrivate: false }
  await db.insert(subscriptionsTable).values([
    { ...subscription, id: "sub-active", type: "feed", feedId: "active-feed" },
    { ...subscription, id: "sub-cancelled", type: "feed", feedId: "cancelled-feed", deletedAt: 10 },
    { ...subscription, id: "sub-deleted-feed", type: "feed", feedId: "deleted-feed" },
    { ...subscription, id: "sub-list", type: "list", listId: "active-list" },
  ])
  await db.insert(entriesTable).values([
    {
      ...entry("newest-b", 300, 20),
      ...newestSource,
      read: true,
      readabilityUpdatedAt: 80,
      readUpdatedAt: 70,
    },
    { ...entry("newest-a", 300, 20), readabilityContent: "<p>Legacy readable body</p>" },
    { ...entry("earlier", 300, 15), read: false },
    { ...entry("list-entry", 200, 25), feedId: "cancelled-feed", sources: ["active-list"] },
    { ...entry("unsubscribed", 400, 20), feedId: "cancelled-feed" },
    { ...entry("deleted", 500, 20), read: true, deletedAt: 60 },
  ])
  await db.insert(collectionsTable).values([
    { entryId: "newest-b", feedId: "active-feed", view: 0, createdAt },
    { entryId: "earlier", feedId: "active-feed", view: 0, deletedAt: 70 },
  ])
  await db.insert(readingQueueTable).values([
    { entryId: "newest-a", status: "pending", addedAt: 20, updatedAt: 40, deletedAt: 40 },
    { entryId: "earlier", status: "pending", addedAt: 30, updatedAt: 30 },
    { entryId: "newest-b", status: "completed", addedAt: 35, completedAt: 50, updatedAt: 50 },
  ])
  const annotation = { entryId: "newest-b", createdAt: 30, updatedAt: 30 }
  await db.insert(entryNotesTable).values([
    { ...annotation, id: "note-deleted", content: "Old note" },
    { ...annotation, id: "note-updated", content: "Original note", updatedAt: 40 },
    { ...annotation, id: "note-unchanged", content: "Unchanged note", updatedAt: 50 },
  ])
  await db.insert(entryHighlightsTable).values([
    { ...annotation, id: "highlight-deleted", source: "rss", quote: "RSS" },
    {
      ...annotation,
      id: "highlight-updated",
      source: "readability",
      quote: "Readable",
      updatedAt: 40,
    },
    { ...annotation, id: "highlight-unchanged", source: "rss", quote: "body", updatedAt: 50 },
  ])
  await db.insert(translationsTable).values([
    { entryId: "newest-b", language: "fr-FR", ...translation },
    { entryId: "newest-b", language: "en", title: "English title" },
  ])
  await db.insert(vocabItemsTable).values([
    {
      id: "vocab-deleted",
      lang: "en",
      term: "ephemeral",
      lemma: "ephemeral",
      status: "new",
      reviewCount: 0,
      createdAt: 30,
      updatedAt: 30,
    },
    {
      id: "vocab-updated",
      lang: "en",
      term: "serendipity",
      lemma: "serendipity",
      phonetic: "/ˌser.ənˈdɪp.ə.ti/",
      dictSummary: "happy accident",
      status: "learning",
      reviewCount: 1,
      reviewState: {
        stability: 2.5,
        difficulty: 5,
        intervalDays: 2,
        lapses: 0,
        lastRating: "good",
      },
      dueAt: 1000,
      lastReviewedAt: 40,
      createdAt: 30,
      updatedAt: 40,
    },
    {
      id: "vocab-unchanged",
      lang: "en",
      term: "resilient",
      lemma: "resilient",
      status: "mastered",
      reviewCount: 4,
      createdAt: 30,
      updatedAt: 50,
    },
  ])
  await db.insert(vocabContextsTable).values([
    {
      id: "vocab-ctx-deleted",
      vocabId: "vocab-deleted",
      entryId: "newest-b",
      source: "rss",
      sentence: "Ephemeral moments pass quickly.",
      quote: "Ephemeral",
      prefix: "",
      suffix: " moments pass quickly.",
      startOffset: 0,
      endOffset: 9,
      createdAt: 30,
      updatedAt: 30,
    },
    {
      id: "vocab-ctx-updated",
      vocabId: "vocab-updated",
      entryId: "newest-b",
      source: "readability",
      sentence: "Finding it was pure serendipity.",
      translation: "发现它纯属机缘巧合。",
      quote: "serendipity",
      prefix: "Finding it was pure ",
      suffix: ".",
      startOffset: 20,
      endOffset: 31,
      createdAt: 30,
      updatedAt: 40,
    },
    {
      id: "vocab-ctx-unchanged",
      vocabId: "vocab-unchanged",
      entryId: "newest-b",
      source: "x_reply",
      sentence: "Stay resilient under pressure.",
      quote: "resilient",
      prefix: "Stay ",
      suffix: " under pressure.",
      startOffset: 5,
      endOffset: 14,
      createdAt: 30,
      updatedAt: 50,
    },
  ])
})

afterEach(async () => {
  try {
    await DBManager.close()
  } finally {
    resetMainRuntime()
    resetRuntimeDbType()
    vi.unstubAllEnvs()
    await rm(dataDir, { recursive: true, force: true })
  }
})

describe("RemoteSyncApplicationService", () => {
  it("includes a newly replicated older entry at the incremental boundary", async () => {
    const since = Date.now()
    await DBManager.getDB()
      .update(entriesTable)
      .set({ localSyncedAt: since })
      .where(eq(entriesTable.id, "earlier"))
    expect((await sync.getDelta({ since })).entries.map((entry) => entry.id)).toEqual(["earlier"])
    expect((await sync.getDelta({ since: since + 1 })).entries).toEqual([])
  })

  it("excludes tombstones from both entry views and restores rule actions once", async () => {
    const db = DBManager.getDB()
    const entryId = "newest-a"
    await db
      .insert(entryTagsTable)
      .values({ entryId, tag: "news", createdAt: 1, updatedAt: 2, deletedAt: 2 })
    for (const deduplicate of [false, true]) {
      const page = await entryQueryService.list({
        scope: { kind: "feeds", feedIds: ["active-feed"] },
        deduplicate,
      })
      expect(page.items.find((item) => item.id === entryId)?.tags).toEqual([])
    }
    await ruleApplicationService.createRule({
      name: "Read news",
      feedIds: ["active-feed"],
      titleKeywords: [],
      actions: { markRead: true, star: true, tags: ["news"], addToReadingQueue: true },
    })
    expect(await ruleApplicationService.processNewEntries([entryId])).toMatchObject({ applied: 1 })
    expect(await ruleApplicationService.processNewEntries([entryId])).toMatchObject({ applied: 0 })
    const row = await db.query.entriesTable.findFirst({ where: eq(entriesTable.id, entryId) })
    expect(row?.readUpdatedAt).toBeGreaterThan(40)
    const updatedAt = row!.readUpdatedAt
    expect(
      await db.query.entryTagsTable.findFirst({ where: eq(entryTagsTable.entryId, entryId) }),
    ).toMatchObject({ tag: "news", updatedAt, deletedAt: null })
    expect(
      await db.query.collectionsTable.findFirst({ where: eq(collectionsTable.entryId, entryId) }),
    ).toMatchObject({ updatedAt, deletedAt: null })
    const delta = await sync.getDelta({ entryLimit: 1, entryCursor: null })
    expect(delta.readingQueue.find((item) => item.entryId === entryId)).toMatchObject({
      status: "pending",
      addedAt: updatedAt,
      updatedAt,
    })
  })

  it("cold-syncs current metadata, annotations and descending summary pages", async () => {
    const first = await sync.getDelta({ entryLimit: 1, entryCursor: null })
    expect(first.subscriptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "sub-active", title: "Active Feed" }),
        expect.objectContaining({ id: "sub-list", title: "Active List" }),
      ]),
    )
    expect(first.subscriptions.map(({ id }) => id)).not.toContain("sub-cancelled")
    expect(first.feeds).toEqual([
      {
        id: "active-feed",
        title: "Active Feed",
        url: "https://active.test/feed",
        siteUrl: null,
        image: null,
        description: null,
        errorAt: null,
        errorMessage: null,
      },
    ])
    expect(first.unread).toEqual([{ id: "active-feed", count: 2 }])
    expect(first.collections).toEqual([
      { entryId: "newest-b", feedId: "active-feed", view: 0, createdAt },
    ])
    expect(first.readingQueue.map(({ entryId, status }) => [entryId, status])).toEqual([
      ["newest-b", "completed"],
      ["earlier", "pending"],
    ])
    expect(first.entries).toEqual([
      {
        id: "newest-b",
        feedId: "active-feed",
        title: "newest-b",
        url: null,
        description: null,
        author: null,
        publishedAt: 300,
        insertedAt: 20,
        read: true,
        readUpdatedAt: 70,
        hasReadability: true,
        readabilityUpdatedAt: 80,
        media: null,
        attachments: null,
      },
    ])
    expect(first.hasMoreEntries).toBe(true)
    expect(JSON.parse(Buffer.from(first.nextEntryCursor!, "base64url").toString())).toEqual({
      publishedAt: 300,
      insertedAt: 20,
      id: "newest-b",
    })
    expect(first.annotations.notes.map(({ id }) => id)).toEqual([
      "note-deleted",
      "note-updated",
      "note-unchanged",
    ])
    expect(first.annotations.highlights.map(({ id }) => id)).toEqual([
      "highlight-deleted",
      "highlight-updated",
      "highlight-unchanged",
    ])
    expect(first.vocabItems.map(({ id }) => id)).toEqual([
      "vocab-deleted",
      "vocab-updated",
      "vocab-unchanged",
    ])
    expect(first.vocabItems[1]).toMatchObject({
      id: "vocab-updated",
      lang: "en",
      term: "serendipity",
      lemma: "serendipity",
      reviewState: {
        stability: 2.5,
        difficulty: 5,
        intervalDays: 2,
        lapses: 0,
        lastRating: "good",
      },
      deletedAt: null,
    })
    expect(first.vocabContexts.map(({ id }) => id)).toEqual([
      "vocab-ctx-deleted",
      "vocab-ctx-updated",
      "vocab-ctx-unchanged",
    ])

    const rest = await sync.getDelta({ entryCursor: first.nextEntryCursor })
    expect(rest.entries.map(({ id, read, hasReadability }) => [id, read, hasReadability])).toEqual([
      ["newest-a", false, true],
      ["earlier", false, false],
      ["list-entry", false, false],
    ])
    expect(rest.hasMoreEntries).toBe(false)
    expect(rest.nextEntryCursor).toBeNull()
  })

  it("includes the watermark boundary, paginates inserts and keeps annotation tombstones", async () => {
    const { serverTime: since } = await sync.getDelta()
    const db = DBManager.getDB()
    await db
      .insert(entriesTable)
      .values([
        entry("late-b", 500, since),
        entry("late-a", 100, since),
        entry("late-c", 50, since + 1),
      ])
    await db
      .update(entryNotesTable)
      .set({ content: "Edited note", updatedAt: since })
      .where(eq(entryNotesTable.id, "note-updated"))
    await db
      .update(entryNotesTable)
      .set({ updatedAt: since + 1, deletedAt: since + 1 })
      .where(eq(entryNotesTable.id, "note-deleted"))
    await db
      .update(entryHighlightsTable)
      .set({ status: "orphaned", updatedAt: since })
      .where(eq(entryHighlightsTable.id, "highlight-updated"))
    await db
      .update(entryHighlightsTable)
      .set({ updatedAt: since + 2, deletedAt: since + 2 })
      .where(eq(entryHighlightsTable.id, "highlight-deleted"))
    await db
      .update(vocabItemsTable)
      .set({ aiNote: "Updated contextual note", updatedAt: since })
      .where(eq(vocabItemsTable.id, "vocab-updated"))
    await db
      .update(vocabItemsTable)
      .set({ updatedAt: since + 1, deletedAt: since + 1 })
      .where(eq(vocabItemsTable.id, "vocab-deleted"))
    await db
      .update(vocabContextsTable)
      .set({ translation: "更新后的译文", updatedAt: since })
      .where(eq(vocabContextsTable.id, "vocab-ctx-updated"))
    await db
      .update(vocabContextsTable)
      .set({ updatedAt: since + 2, deletedAt: since + 2 })
      .where(eq(vocabContextsTable.id, "vocab-ctx-deleted"))

    const first = await sync.getDelta({ since, entryLimit: 1 })
    expect(first.entries.map(({ id }) => id)).toEqual(["late-a"])
    expect(first.hasMoreEntries).toBe(true)
    expect(JSON.parse(Buffer.from(first.nextEntryCursor!, "base64url").toString())).toEqual({
      insertedAt: since,
      id: "late-a",
    })
    expect(first.annotations.notes).toMatchObject([
      { id: "note-updated", content: "Edited note", updatedAt: since, deletedAt: null },
      { id: "note-deleted", updatedAt: since + 1, deletedAt: since + 1 },
    ])
    expect(first.annotations.highlights).toMatchObject([
      { id: "highlight-updated", status: "orphaned", updatedAt: since, deletedAt: null },
      { id: "highlight-deleted", updatedAt: since + 2, deletedAt: since + 2 },
    ])
    expect(first.vocabItems).toMatchObject([
      {
        id: "vocab-updated",
        aiNote: "Updated contextual note",
        updatedAt: since,
        deletedAt: null,
      },
      { id: "vocab-deleted", updatedAt: since + 1, deletedAt: since + 1 },
    ])
    expect(first.vocabContexts).toMatchObject([
      {
        id: "vocab-ctx-updated",
        vocabId: "vocab-updated",
        translation: "更新后的译文",
        updatedAt: since,
        deletedAt: null,
      },
      {
        id: "vocab-ctx-deleted",
        vocabId: "vocab-deleted",
        updatedAt: since + 2,
        deletedAt: since + 2,
      },
    ])
    const rest = await sync.getDelta({ since, entryCursor: first.nextEntryCursor })
    expect(rest.entries.map(({ id }) => id)).toEqual(["late-b", "late-c"])
    expect(rest.vocabItems.map(({ id }) => id)).toEqual(["vocab-updated", "vocab-deleted"])
    expect(rest.vocabContexts.map(({ id }) => id)).toEqual([
      "vocab-ctx-updated",
      "vocab-ctx-deleted",
    ])
    expect(rest.hasMoreEntries).toBe(false)
    expect(rest.nextEntryCursor).toBeNull()
  })

  it("rejects invalid delta inputs with a 400 error", async () => {
    const incrementalCursor = Buffer.from(
      JSON.stringify({ insertedAt: 20, id: "newest-a" }),
    ).toString("base64url")
    for (const input of [
      { since: -1 },
      { since: 0.5 },
      { entryLimit: 0 },
      { entryLimit: 501 },
      { entryCursor: "" },
      { entryCursor: "invalid!" },
      { entryCursor: incrementalCursor },
    ]) {
      const request = sync.getDelta(input)
      await expect(request).rejects.toBeInstanceOf(RemoteSyncError)
      await expect(request).rejects.toMatchObject({ statusCode: 400 })
    }
  })

  it("returns read states for distinct IDs, including deleted and missing entries", async () => {
    await expect(
      sync.getReadStates(["newest-b", "earlier", "deleted", "missing", "newest-b"]),
    ).resolves.toEqual({
      states: {
        "newest-b": { readUpdatedAt: 70, read: true, deleted: false, readabilityUpdatedAt: 80 },
        earlier: { readUpdatedAt: null, read: false, deleted: false, readabilityUpdatedAt: null },
        deleted: { readUpdatedAt: null, read: true, deleted: true, readabilityUpdatedAt: null },
        missing: { readUpdatedAt: null, read: false, deleted: true, readabilityUpdatedAt: null },
      },
    })
    await expect(sync.getReadStates([])).resolves.toEqual({ states: {} })
    await expect(
      sync.getReadStates(Array.from({ length: 501 }, (_, i) => `entry-${i}`)),
    ).rejects.toMatchObject({ statusCode: 400, code: "SUHUI_INVALID_ENTRY_IDS" })
  })

  it("returns visible article bodies and only the requested stored translation", async () => {
    const { items } = await sync.getBatchContent({
      entryIds: ["newest-b", "earlier", "unsubscribed", "deleted", "missing"],
      translationLanguage: "fr-FR",
    })
    expect(items).toHaveLength(2)
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "newest-b",
          content: "<p>RSS body</p>",
          readabilityContent: "<p>Readable body</p>",
          readabilityUpdatedAt: 80,
          translation,
        }),
        expect.objectContaining({ id: "earlier", translation: null }),
      ]),
    )
    await expect(sync.getBatchContent({ entryIds: [] })).resolves.toEqual({ items: [] })
    await expect(
      sync.getBatchContent({ entryIds: Array.from({ length: 51 }, (_, i) => `entry-${i}`) }),
    ).rejects.toMatchObject({ statusCode: 400, code: "SUHUI_INVALID_ENTRY_IDS" })
  })

  it("excludes entries with a deleted feed and drops stale translations", async () => {
    const db = DBManager.getDB()
    await db.insert(entriesTable).values([
      { ...entry("deleted-feed-entry", 400, 25), feedId: "deleted-feed", sources: ["active-list"] },
      { ...entry("feedless", 399, 25), feedId: null, sources: ["active-list"] },
    ])
    const delta = await sync.getDelta()
    expect(delta.entries.map(({ id }) => id)).toContain("feedless")
    expect(delta.entries.map(({ id }) => id)).not.toContain("deleted-feed-entry")

    await db
      .update(entriesTable)
      .set({ content: "New body" })
      .where(eq(entriesTable.id, "newest-b"))
    const { items } = await sync.getBatchContent({
      entryIds: ["newest-b", "feedless", "deleted-feed-entry"],
      translationLanguage: "fr-FR",
    })
    expect(items).toHaveLength(2)
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "newest-b", translation: null }),
        expect.objectContaining({ id: "feedless", translation: null }),
      ]),
    )
  })

  it("delegates vocab delta sync to VocabService.getDeltaSince with deterministic tie-breaking and empty deltas", async () => {
    const spy = vi.spyOn(VocabService, "getDeltaSince")
    const db = DBManager.getDB()
    const boundary = Date.now() + 10_000

    await db.insert(vocabItemsTable).values([
      {
        id: "vocab-tie-b",
        lang: "en",
        term: "zeta",
        lemma: "zeta",
        status: "new",
        reviewCount: 0,
        createdAt: boundary,
        updatedAt: boundary,
      },
      {
        id: "vocab-tie-a",
        lang: "en",
        term: "alpha",
        lemma: "alpha",
        status: "new",
        reviewCount: 0,
        createdAt: boundary,
        updatedAt: boundary,
      },
    ])
    await db.insert(vocabContextsTable).values([
      {
        id: "ctx-tie-b",
        vocabId: "vocab-tie-b",
        entryId: "newest-b",
        source: "rss",
        sentence: "Zeta sentence.",
        quote: "Zeta",
        prefix: "",
        suffix: " sentence.",
        createdAt: boundary,
        updatedAt: boundary,
      },
      {
        id: "ctx-tie-a",
        vocabId: "vocab-tie-a",
        entryId: "newest-b",
        source: "rss",
        sentence: "Alpha sentence.",
        quote: "Alpha",
        prefix: "",
        suffix: " sentence.",
        createdAt: boundary,
        updatedAt: boundary,
      },
    ])

    const delta = await sync.getDelta({ since: boundary })
    expect(spy).toHaveBeenCalledWith(boundary)
    expect(delta.vocabItems.map(({ id }) => id)).toEqual(["vocab-tie-a", "vocab-tie-b"])
    expect(delta.vocabContexts.map(({ id }) => id)).toEqual(["ctx-tie-a", "ctx-tie-b"])

    const empty = await sync.getDelta({ since: boundary + 1 })
    expect(spy).toHaveBeenLastCalledWith(boundary + 1)
    expect(empty.vocabItems).toEqual([])
    expect(empty.vocabContexts).toEqual([])

    spy.mockRestore()
  })
})
