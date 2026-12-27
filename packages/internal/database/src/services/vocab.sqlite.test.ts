import { DatabaseSync } from "node:sqlite"

import {
  buildXBookmarksUrl,
  buildXListUrl,
  buildXTimelineUrl,
  buildXUserUrl,
  isXManualOnlySource,
  isXSourceUrl,
  normalizeXSourceInput,
  parseXSourceUrl,
  X_BOOKMARKS_URL,
  X_TIMELINE_FOLLOWING_URL,
  X_TIMELINE_FOR_YOU_URL,
} from "@suhui/shared/x"
import { is } from "drizzle-orm"
import { PgTable } from "drizzle-orm/pg-core"
import { drizzle as postgresDrizzle } from "drizzle-orm/pg-proxy"
import { SQLiteTable } from "drizzle-orm/sqlite-core"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { sqliteMigrations } from "../drizzle/sqlite-baseline"
import { vocabContextsTable, vocabItemsTable, xEntryRepliesTable } from "../schemas"
import { resetRuntimeDbType, setRuntimeDbType } from "../schemas/runtime"

const database = vi.hoisted(() => ({ current: null as unknown }))
vi.mock("../db", () => ({
  get db() {
    return database.current
  },
}))

const { VocabService } = await import("./vocab")
const { XReplyService } = await import("./x-reply")

const raw = new DatabaseSync(":memory:")
for (const migration of sqliteMigrations) {
  for (const statement of migration.statements) raw.exec(statement)
}

const sqliteDb = drizzle(async (query, params, method) => {
  const statement = raw.prepare(query)
  if (method === "run") {
    statement.run(...(params as never[]))
    return { rows: [] }
  }
  statement.setReturnArrays(true)
  const rows = statement.all(...(params as never[])) as unknown as unknown[][]
  return { rows: method === "get" ? (rows[0] ?? []) : rows }
})

const seedBaseEntries = () => {
  raw.exec(`
    DELETE FROM vocab_contexts;
    DELETE FROM vocab_items;
    DELETE FROM x_entry_replies;
    DELETE FROM entries;
    DELETE FROM feeds;
  `)
  raw.exec(`
    INSERT INTO feeds (id, title, url) VALUES
      ('feed-rss', 'Stratechery', 'https://stratechery.com/feed/'),
      ('feed-x', 'X Following', 'x://timeline/following');
    INSERT INTO entries (id, title, url, feed_id, guid, inserted_at, published_at) VALUES
      ('entry-rss-1', 'Aggregation Theory', 'https://stratechery.com/agg', 'feed-rss', 'g-rss-1', 1000, 1000),
      ('entry-rss-2', 'AI Flywheels', 'https://stratechery.com/fly', 'feed-rss', 'g-rss-2', 2000, 2000),
      ('entry-x-1', 'Tweet about compounding', 'https://x.com/alice/status/1', 'feed-x', 'x-1', 3000, 3000);
  `)
}

beforeEach(() => {
  setRuntimeDbType("sqlite")
  database.current = sqliteDb
  seedBaseEntries()
})

afterEach(() => {
  resetRuntimeDbType()
})

afterAll(() => {
  raw.close()
})

describe("X source URL helpers (@suhui/shared/x)", () => {
  it("builds and parses canonical x:// source URLs", () => {
    expect(buildXTimelineUrl("following")).toBe(X_TIMELINE_FOLLOWING_URL)
    expect(buildXTimelineUrl("for-you")).toBe(X_TIMELINE_FOR_YOU_URL)
    expect(buildXBookmarksUrl()).toBe(X_BOOKMARKS_URL)
    expect(buildXListUrl("123456789")).toBe("x://list/123456789")
    expect(buildXUserUrl("@Karpathy")).toBe("x://user/karpathy")

    expect(parseXSourceUrl("x://timeline/following/")).toEqual({
      kind: "following",
      url: "x://timeline/following",
    })
    expect(parseXSourceUrl("x://timeline/for-you")).toEqual({
      kind: "for-you",
      url: "x://timeline/for-you",
    })
    expect(parseXSourceUrl("x://bookmarks")).toEqual({
      kind: "bookmarks",
      url: "x://bookmarks",
    })
    expect(parseXSourceUrl("x://list/987654")).toEqual({
      kind: "list",
      listId: "987654",
      url: "x://list/987654",
    })
    expect(parseXSourceUrl("x://user/OpenAI")).toEqual({
      kind: "user",
      handle: "openai",
      url: "x://user/openai",
    })
    expect(isXSourceUrl("x://user/openai")).toBe(true)
    expect(isXSourceUrl("https://x.com/openai")).toBe(false)
  })

  it("normalizes @handle and x.com / twitter.com URLs while rejecting reserved and tweet URLs", () => {
    expect(normalizeXSourceInput("@PG")).toEqual({
      kind: "user",
      handle: "pg",
      url: "x://user/pg",
    })
    expect(normalizeXSourceInput("https://x.com/sama")).toEqual({
      kind: "user",
      handle: "sama",
      url: "x://user/sama",
    })
    expect(normalizeXSourceInput("https://twitter.com/karpathy/")).toEqual({
      kind: "user",
      handle: "karpathy",
      url: "x://user/karpathy",
    })
    expect(normalizeXSourceInput("https://x.com/i/lists/12345")).toEqual({
      kind: "list",
      listId: "12345",
      url: "x://list/12345",
    })
    expect(normalizeXSourceInput("https://x.com/i/bookmarks")).toEqual({
      kind: "bookmarks",
      url: "x://bookmarks",
    })

    expect(normalizeXSourceInput("https://x.com/home")).toBeNull()
    expect(normalizeXSourceInput("https://x.com/sama/status/12345")).toBeNull()
    expect(normalizeXSourceInput("https://example.com/sama")).toBeNull()
    expect(() => buildXListUrl("not-a-number")).toThrow()
    expect(() => buildXUserUrl("home")).toThrow()
  })

  it("canonicalizes account-scoped X feeds without downgrading malformed scopes", () => {
    expect(parseXSourceUrl("x://timeline/for_you/?account=ABC")).toEqual({
      kind: "for-you",
      url: "x://timeline/for-you?account=abc",
      accountId: "abc",
    })
    expect(isXManualOnlySource("x://timeline/for-you?account=222")).toBe(true)
    expect(buildXTimelineUrl("following", " ABC ")).toBe("x://timeline/following?account=abc")
    expect(buildXBookmarksUrl("ABC")).toBe("x://bookmarks?account=abc")
    expect(buildXListUrl("42", "ABC")).toBe("x://list/42?account=abc")
    expect(parseXSourceUrl("x://list/42///?account=ABC")).toEqual({
      kind: "list",
      listId: "42",
      url: "x://list/42?account=abc",
      accountId: "abc",
    })
    for (const input of [
      "bookmarks?account=",
      "list/42?account=a&account=a",
      "timeline/following?x=1",
      "timeline/for-you?account=%2F",
      "user/alice?account=abc",
    ]) {
      expect(normalizeXSourceInput(`x://${input}`)).toBeNull()
    }
    expect(() => buildXTimelineUrl("following", "")).toThrow("Invalid X account ID")
    expect(() => buildXListUrl("42", "@a")).toThrow("Invalid X account ID")
    expect(() => buildXBookmarksUrl("a/b")).toThrow("Invalid X account ID")
  })

  it("marks only For You as manual-only", () => {
    expect(isXManualOnlySource(X_TIMELINE_FOR_YOU_URL)).toBe(true)
    expect(isXManualOnlySource(X_TIMELINE_FOLLOWING_URL)).toBe(false)
    expect(isXManualOnlySource(X_BOOKMARKS_URL)).toBe(false)
    expect(isXManualOnlySource("x://list/123")).toBe(false)
    expect(isXManualOnlySource("x://user/karpathy")).toBe(false)
  })
})

describe("dual-dialect rebinding for vocab and x_entry_replies tables", () => {
  it("switches table objects cleanly between Postgres and SQLite without Proxy", () => {
    resetRuntimeDbType()
    expect(is(vocabItemsTable, PgTable)).toBe(true)
    expect(is(vocabContextsTable, PgTable)).toBe(true)
    expect(is(xEntryRepliesTable, PgTable)).toBe(true)

    setRuntimeDbType("sqlite")
    expect(is(vocabItemsTable, SQLiteTable)).toBe(true)
    expect(is(vocabContextsTable, SQLiteTable)).toBe(true)
    expect(is(xEntryRepliesTable, SQLiteTable)).toBe(true)

    setRuntimeDbType("postgres")
    expect(is(vocabItemsTable, PgTable)).toBe(true)
    expect(is(vocabContextsTable, PgTable)).toBe(true)
    expect(is(xEntryRepliesTable, PgTable)).toBe(true)
  })
})

describe("VocabService on real SQLite", () => {
  it("upserts by (lang, lemma), preserves unspecified fields on update, and round-trips reviewState JSON", async () => {
    const created = await VocabService.upsert({
      id: "v-run",
      lang: "EN",
      term: "Running",
      lemma: "Run",
      phonetic: "/rʌn/",
      dictSummary: "v. to move swiftly on foot",
      aiNote: "Used idiomatically for operating software.",
      reviewState: {
        stability: 2.75,
        difficulty: 4.5,
        intervalDays: 3,
        lapses: 0,
        lastRating: "good",
      },
      now: 1000,
    })

    expect(created).toMatchObject({
      id: "v-run",
      lang: "en",
      term: "Running",
      lemma: "run",
      status: "new",
      reviewCount: 0,
      createdAt: 1000,
      updatedAt: 1000,
      deletedAt: null,
      reviewState: {
        stability: 2.75,
        difficulty: 4.5,
        intervalDays: 3,
        lapses: 0,
        lastRating: "good",
      },
    })

    const rawRow = raw
      .prepare("SELECT review_state FROM vocab_items WHERE id = ?")
      .get("v-run") as { review_state: string }
    expect(JSON.parse(rawRow.review_state)).toEqual(created.reviewState)

    // Upsert with same (lang, lemma) merges provided fields and preserves existing aiNote/reviewState
    const updated = await VocabService.upsert({
      lang: "en",
      term: "ran",
      lemma: "run",
      status: "learning",
      now: 2000,
    })

    expect(updated.id).toBe("v-run")
    expect(updated.term).toBe("ran")
    expect(updated.status).toBe("learning")
    expect(updated.aiNote).toBe("Used idiomatically for operating software.")
    expect(updated.reviewState).toEqual(created.reviewState)
    expect(updated.createdAt).toBe(1000)
    expect(updated.updatedAt).toBe(2000)

    await expect(VocabService.upsert({ lang: "  ", term: "x", lemma: "x" })).rejects.toThrow(
      "Vocab lang must not be empty",
    )
  })

  it("soft-deletes item and its contexts, and revives cleanly on re-add without resurrecting old contexts", async () => {
    const item = await VocabService.upsert({
      id: "v-moat",
      lang: "en",
      term: "moat",
      lemma: "moat",
      dictSummary: "competitive advantage",
      aiNote: "Old note",
      status: "learning",
      reviewCount: 4,
      reviewState: { stability: 10, difficulty: 3, intervalDays: 10, lapses: 0 },
      dueAt: 5000,
      now: 1000,
    })
    await VocabService.attachContext({
      id: "ctx-old",
      vocabId: item.id,
      entryId: "entry-rss-1",
      source: "rss",
      sentence: "Distribution is the strongest moat.",
      quote: "moat",
      now: 1100,
    })

    expect(await VocabService.softDelete(item.id, 3000)).toBe(true)
    expect(await VocabService.softDelete(item.id, 3500)).toBe(false)
    expect(await VocabService.getById(item.id)).toBeUndefined()
    expect(await VocabService.getByLangAndLemma("en", "moat")).toBeUndefined()
    expect(await VocabService.getContextsByVocabIds([item.id])).toEqual([])

    // Re-adding the same (lang, lemma) revives cleanly with fresh defaults
    const revived = await VocabService.upsert({
      lang: "en",
      term: "moats",
      lemma: "moat",
      dictSummary: "durable advantage",
      now: 4000,
    })

    expect(revived.id).toBe("v-moat")
    expect(revived.deletedAt).toBeNull()
    expect(revived.term).toBe("moats")
    expect(revived.dictSummary).toBe("durable advantage")
    expect(revived.aiNote).toBeNull()
    expect(revived.status).toBe("new")
    expect(revived.reviewCount).toBe(0)
    expect(revived.reviewState).toBeNull()
    expect(revived.dueAt).toBeNull()
    expect(revived.updatedAt).toBe(4000)

    // Old soft-deleted context stays deleted
    const withContexts = await VocabService.getWithContexts(revived.id)
    expect(withContexts?.contexts).toEqual([])
  })

  it("accumulates multi-article contexts, deduplicates repeated captures, and preserves orphaned article contexts", async () => {
    const item = await VocabService.upsert({
      id: "v-flywheel",
      lang: "en",
      term: "flywheel",
      lemma: "flywheel",
      now: 1000,
    })

    const ctx1 = await VocabService.attachContext({
      id: "ctx-1",
      vocabId: item.id,
      entryId: "entry-rss-2",
      source: "rss",
      sentence: "AI   creates   a compounding flywheel.",
      quote: "flywheel",
      prefix: "compounding ",
      suffix: ".",
      startOffset: 24,
      endOffset: 32,
      now: 1100,
    })

    // Exact duplicate (with extra whitespace) deduplicates and enriches translation
    const ctx1Dup = await VocabService.attachContext({
      vocabId: item.id,
      entryId: "entry-rss-2",
      source: "rss",
      sentence: "AI creates a compounding flywheel.",
      translation: "AI 形成了复利飞轮。",
      quote: "flywheel",
      now: 1200,
    })
    expect(ctx1Dup.id).toBe(ctx1.id)
    expect(ctx1Dup.translation).toBe("AI 形成了复利飞轮。")
    expect(ctx1Dup.startOffset).toBe(24)

    // Re-attaching with same content does not create another row
    const ctx1Noop = await VocabService.attachContext({
      vocabId: item.id,
      entryId: "entry-rss-2",
      source: "rss",
      sentence: "AI creates a compounding flywheel.",
      quote: "flywheel",
      startOffset: 24,
      endOffset: 32,
      now: 1300,
    })
    expect(ctx1Noop.id).toBe(ctx1.id)

    // Second article adds a distinct context
    const ctx2 = await VocabService.attachContext({
      id: "ctx-2",
      vocabId: item.id,
      entryId: "entry-x-1",
      source: "x_reply",
      sentence: "Best take on the flywheel effect today.",
      quote: "flywheel",
      now: 1400,
    })
    expect(ctx2.id).toBe("ctx-2")

    const withContexts = await VocabService.getWithContexts(item.id)
    expect(withContexts?.contexts).toHaveLength(2)
    expect(withContexts?.contexts[0]).toMatchObject({
      id: "ctx-2",
      articleTitle: "Tweet about compounding",
      feedUrl: "x://timeline/following",
    })
    expect(withContexts?.contexts[1]).toMatchObject({
      id: "ctx-1",
      articleTitle: "AI Flywheels",
      feedTitle: "Stratechery",
    })

    // Deleting source entry still keeps the saved context readable
    raw.exec("UPDATE entries SET deleted_at = 9999 WHERE id = 'entry-rss-2'")
    const afterDelete = await VocabService.getWithContexts(item.id)
    expect(afterDelete?.contexts).toHaveLength(2)
    const orphaned = afterDelete?.contexts.find((c) => c.id === "ctx-1")
    expect(orphaned?.articleId).toBeNull()
    expect(orphaned?.sentence).toBe("AI   creates   a compounding flywheel.")

    // Deleting a single context leaves sibling intact
    expect(await VocabService.softDeleteContext("ctx-2", 2000)).toBe(true)
    expect(await VocabService.getContextsByEntryId("entry-rss-2")).toHaveLength(1)
  })

  it("filters by lang, status, sourceType (rss vs x), and searches term/note/sentences safely", async () => {
    const vRss = await VocabService.upsert({
      id: "v-1",
      lang: "en",
      term: "aggregation",
      lemma: "aggregation",
      dictSummary: "gathering into a whole",
      status: "learning",
      now: 1000,
    })
    await VocabService.attachContext({
      vocabId: vRss.id,
      entryId: "entry-rss-1",
      source: "readability",
      sentence: "Aggregation theory explains 100% of internet platforms.",
      quote: "Aggregation",
      now: 1100,
    })

    const vX = await VocabService.upsert({
      id: "v-2",
      lang: "en",
      term: "cooked",
      lemma: "cook",
      aiNote: "X slang meaning exhausted or doomed",
      status: "new",
      now: 2000,
    })
    await VocabService.attachContext({
      vocabId: vX.id,
      entryId: "entry-x-1",
      source: "rss",
      sentence: "We are completely cooked if latency doubles.",
      translation: "延迟翻倍我们就彻底完了。",
      quote: "cooked",
      now: 2100,
    })

    const vJa = await VocabService.upsert({
      id: "v-3",
      lang: "ja",
      term: "懐かしい",
      lemma: "懐かしい",
      status: "mastered",
      now: 3000,
    })
    await VocabService.attachContext({
      vocabId: vJa.id,
      entryId: "entry-x-1",
      source: "x_reply",
      sentence: "懐かしい写真だね！",
      quote: "懐かしい",
      now: 3100,
    })

    expect((await VocabService.list({ lang: "en" })).items.map((i) => i.id)).toEqual(["v-2", "v-1"])
    expect((await VocabService.list({ status: "mastered" })).items.map((i) => i.id)).toEqual([
      "v-3",
    ])
    expect((await VocabService.list({ sourceType: "rss" })).items.map((i) => i.id)).toEqual(["v-1"])
    expect((await VocabService.list({ sourceType: "x" })).items.map((i) => i.id)).toEqual([
      "v-3",
      "v-2",
    ])

    // Search across aiNote, context translation, and literal '%' wildcard escaping
    expect((await VocabService.list({ query: "SLANG" })).items.map((i) => i.id)).toEqual(["v-2"])
    expect((await VocabService.list({ query: "延迟翻倍" })).items.map((i) => i.id)).toEqual(["v-2"])
    expect((await VocabService.list({ query: "100%" })).items.map((i) => i.id)).toEqual(["v-1"])
    expect((await VocabService.list({ query: "100_not_match" })).items).toEqual([])

    // Pagination + total count
    const page1 = await VocabService.list({ limit: 2, offset: 0 })
    expect(page1.total).toBe(3)
    expect(page1.items.map((i) => i.id)).toEqual(["v-3", "v-2"])
    const page2 = await VocabService.list({ limit: 2, offset: 2 })
    expect(page2.total).toBe(3)
    expect(page2.items.map((i) => i.id)).toEqual(["v-1"])
  })

  it("queries due review items in overdue-first order and excludes mastered, future, and deleted items", async () => {
    const now = 10_000

    await VocabService.upsert({
      id: "v-due-late",
      lang: "en",
      term: "b",
      lemma: "b",
      status: "learning",
      dueAt: 9_000,
      now: 1000,
    })
    await VocabService.upsert({
      id: "v-due-early",
      lang: "en",
      term: "a",
      lemma: "a",
      status: "learning",
      dueAt: 5_000,
      now: 1100,
    })
    await VocabService.upsert({
      id: "v-new",
      lang: "en",
      term: "c",
      lemma: "c",
      status: "new",
      dueAt: null,
      now: 1200,
    })
    await VocabService.upsert({
      id: "v-future",
      lang: "en",
      term: "d",
      lemma: "d",
      status: "learning",
      dueAt: 20_000,
      now: 1300,
    })
    await VocabService.upsert({
      id: "v-mastered",
      lang: "en",
      term: "e",
      lemma: "e",
      status: "mastered",
      dueAt: 1_000,
      now: 1400,
    })
    const vDeleted = await VocabService.upsert({
      id: "v-deleted",
      lang: "en",
      term: "f",
      lemma: "f",
      status: "learning",
      dueAt: 1_000,
      now: 1500,
    })
    await VocabService.softDelete(vDeleted.id, 1600)

    const due = await VocabService.listDueForReview({ now, lang: "en" })
    expect(due.map((item) => item.id)).toEqual(["v-due-early", "v-due-late", "v-new"])

    const dueOnlyScheduled = await VocabService.listDueForReview({
      now,
      lang: "en",
      includeNew: false,
    })
    expect(dueOnlyScheduled.map((item) => item.id)).toEqual(["v-due-early", "v-due-late"])

    const reviewed = await VocabService.recordReview("v-due-early", {
      status: "mastered",
      reviewCount: 5,
      reviewState: {
        stability: 30,
        difficulty: 2.1,
        intervalDays: 30,
        lapses: 0,
        lastRating: "easy",
      },
      dueAt: null,
      lastReviewedAt: now,
    })
    expect(reviewed?.status).toBe("mastered")
    expect(reviewed?.reviewCount).toBe(5)
    expect((await VocabService.listDueForReview({ now, lang: "en" })).map((i) => i.id)).toEqual([
      "v-due-late",
      "v-new",
    ])
  })

  it("supports incremental sync deltas (including tombstones) and LWW sync merges", async () => {
    const v1 = await VocabService.upsert({
      id: "v-sync-1",
      lang: "en",
      term: "leverage",
      lemma: "leverage",
      now: 1000,
    })
    const c1 = await VocabService.attachContext({
      id: "c-sync-1",
      vocabId: v1.id,
      entryId: "entry-rss-1",
      source: "rss",
      sentence: "Code is permissionless leverage.",
      quote: "leverage",
      now: 1500,
    })

    const v2 = await VocabService.upsert({
      id: "v-sync-2",
      lang: "en",
      term: "ephemeral",
      lemma: "ephemeral",
      now: 2000,
    })
    await VocabService.softDelete(v2.id, 2500)

    const delta = await VocabService.getDeltaSince(1500)
    expect(delta.since).toBe(1500)
    expect(delta.items.map((item) => ({ id: item.id, deletedAt: item.deletedAt }))).toEqual([
      { id: "v-sync-2", deletedAt: 2500 },
    ])
    expect(delta.contexts.map((ctx) => ctx.id)).toEqual([c1.id])

    // Stale sync write is rejected
    const stale = await VocabService.upsertItemFromSync({
      ...v1,
      aiNote: "stale overwrite",
      updatedAt: 900,
    })
    expect(stale.applied).toBe(false)
    expect((await VocabService.getById(v1.id))?.aiNote).toBeNull()

    // Newer cross-device write with different ID but same (lang, lemma) merges cleanly without unique error
    const merged = await VocabService.upsertItemFromSync({
      id: "remote-other-id",
      lang: "en",
      term: "leveraging",
      lemma: "leverage",
      aiNote: "Synced note from iOS",
      status: "learning",
      reviewCount: 2,
      createdAt: 1000,
      updatedAt: 3000,
      deletedAt: null,
    })
    expect(merged.applied).toBe(true)
    expect(merged.item.id).toBe(v1.id)
    expect(merged.item.aiNote).toBe("Synced note from iOS")

    // Context LWW sync
    const staleCtx = await VocabService.upsertContextFromSync({
      ...c1,
      translation: "stale",
      updatedAt: 1000,
    })
    expect(staleCtx.applied).toBe(false)

    const freshCtx = await VocabService.upsertContextFromSync({
      ...c1,
      translation: "代码是无需许可的杠杆。",
      updatedAt: 3500,
    })
    expect(freshCtx.applied).toBe(true)
    expect(freshCtx.context.translation).toBe("代码是无需许可的杠杆。")
  })

  it("generates valid parameterized Postgres SQL for list, due review, and delta queries", async () => {
    setRuntimeDbType("postgres")
    const execute = vi.fn(async (_sql: string, _params: unknown[], _method: string) => ({
      rows: [],
    }))
    database.current = postgresDrizzle(execute)

    await VocabService.list({ lang: "en", status: "learning", sourceType: "x", query: "cook%test" })
    await VocabService.listDueForReview({ now: 10_000, lang: "en", limit: 15 })
    await VocabService.getDeltaSince(5_000)

    const queries = execute.mock.calls.map(([sqlText]) => sqlText)
    expect(queries.some((q) => q.includes('"vocab_items"') && q.includes("escape '!'"))).toBe(true)
    expect(queries.some((q) => q.includes('"vocab_contexts"') && q.includes("x://%"))).toBe(true)
    expect(queries.some((q) => q.includes('"vocab_items"') && q.includes("CASE WHEN"))).toBe(true)
    const allParams = execute.mock.calls.flatMap(([, params]) => params ?? [])
    expect(allParams).toContain("%cook!%test%")
    expect(allParams).toContain(5_000)
  })
})

describe("XReplyService on real SQLite", () => {
  it("reads, replaces, orders, and clears cached replies per entryId without affecting other entries", async () => {
    expect(await XReplyService.getByEntryId("entry-x-1")).toEqual([])
    expect(await XReplyService.getLatestFetchedAt("entry-x-1")).toBeNull()

    const initial = await XReplyService.replaceForEntry("entry-x-1", [
      {
        id: "reply-2",
        entryId: "entry-x-1",
        parentId: "entry-x-1",
        authorName: "Bob",
        authorHandle: "bob",
        authorAvatar: "https://pbs.twimg.com/bob.jpg",
        contentHtml: "<p>Second reply, most liked!</p>",
        media: [{ url: "https://pbs.twimg.com/m1.jpg", type: "photo", width: 800, height: 600 }],
        publishedAt: 2000,
        likeCount: 120,
        replyCount: 8,
        fetchedAt: 5000,
      },
      {
        id: "reply-1",
        entryId: "entry-x-1",
        parentId: "entry-x-1",
        authorName: "Alice",
        authorHandle: "alice",
        authorAvatar: null,
        contentHtml: "<p>First reply</p>",
        media: [],
        publishedAt: 1000,
        likeCount: 15,
        replyCount: 1,
        fetchedAt: 5000,
      },
      // Duplicate ID in batch: last one wins cleanly
      {
        id: "reply-1",
        entryId: "entry-x-1",
        parentId: "entry-x-1",
        authorName: "Alice",
        authorHandle: "alice",
        authorAvatar: null,
        contentHtml: "<p>First reply updated</p>",
        media: [],
        publishedAt: 1000,
        likeCount: 20,
        replyCount: 2,
        fetchedAt: 5100,
      },
    ])

    expect(initial.map((r) => r.id)).toEqual(["reply-1", "reply-2"])
    expect(initial[0]?.contentHtml).toBe("<p>First reply updated</p>")
    expect(initial[0]?.likeCount).toBe(20)
    expect(initial[1]?.media).toEqual([
      { url: "https://pbs.twimg.com/m1.jpg", type: "photo", width: 800, height: 600 },
    ])
    expect(await XReplyService.getLatestFetchedAt("entry-x-1")).toBe(5100)

    const byLikes = await XReplyService.getByEntryId("entry-x-1", { orderBy: "likes" })
    expect(byLikes.map((r) => r.id)).toEqual(["reply-2", "reply-1"])

    // Add replies for another entry to verify isolation
    await XReplyService.replaceForEntry("entry-x-other", [
      {
        id: "reply-other",
        entryId: "entry-x-other",
        parentId: null,
        authorName: "Carol",
        authorHandle: "carol",
        authorAvatar: null,
        contentHtml: "<p>Other entry</p>",
        media: [],
        publishedAt: 3000,
        likeCount: 5,
        replyCount: 0,
        fetchedAt: 5200,
      },
    ])

    // Replace entry-x-1 with updated set: reply-1 removed, reply-2 updated, reply-3 added
    const replaced = await XReplyService.replaceForEntry("entry-x-1", [
      {
        id: "reply-2",
        entryId: "entry-x-1",
        parentId: "entry-x-1",
        authorName: "Bob",
        authorHandle: "bob",
        authorAvatar: "https://pbs.twimg.com/bob.jpg",
        contentHtml: "<p>Second reply refreshed</p>",
        media: [],
        publishedAt: 2000,
        likeCount: 150,
        replyCount: 10,
        fetchedAt: 6000,
      },
      {
        id: "reply-3",
        entryId: "entry-x-1",
        parentId: "reply-2",
        authorName: "Dave",
        authorHandle: "dave",
        authorAvatar: null,
        contentHtml: "<p>Nested reply</p>",
        media: [],
        publishedAt: 2500,
        likeCount: 3,
        replyCount: 0,
        fetchedAt: 6000,
      },
    ])

    expect(replaced.map((r) => r.id)).toEqual(["reply-2", "reply-3"])
    expect(replaced[0]?.likeCount).toBe(150)
    expect(replaced[1]?.parentId).toBe("reply-2")
    expect(await XReplyService.getLatestFetchedAt("entry-x-1")).toBe(6000)

    // Other entry's replies untouched
    expect((await XReplyService.getByEntryId("entry-x-other")).map((r) => r.id)).toEqual([
      "reply-other",
    ])

    // Replacing with empty array clears entry-x-1 only
    expect(await XReplyService.replaceForEntry("entry-x-1", [])).toEqual([])
    expect(await XReplyService.getByEntryId("entry-x-1")).toEqual([])
    expect((await XReplyService.getByEntryId("entry-x-other")).map((r) => r.id)).toEqual([
      "reply-other",
    ])

    // Malformed media_json in DB does not crash read
    raw.exec("UPDATE x_entry_replies SET media_json = '{bad json' WHERE id = 'reply-other'")
    const safeRead = await XReplyService.getByEntryId("entry-x-other")
    expect(safeRead[0]?.media).toEqual([])

    await XReplyService.deleteByEntryId("entry-x-other")
    expect(await XReplyService.getByEntryId("entry-x-other")).toEqual([])
  })
})
