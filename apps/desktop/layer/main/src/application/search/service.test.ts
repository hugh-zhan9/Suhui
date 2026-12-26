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
  inboxesTable,
  listsTable,
  subscriptionsTable,
} from "@suhui/database/schemas/index"
import { resetRuntimeDbType } from "@suhui/database/schemas/runtime"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { DBManager } from "../../manager/db"
import { createNodeRuntime } from "../../runtime/node-runtime"
import { resetMainRuntime, setMainRuntime } from "../../runtime/registry"
import { SearchQueryError, searchApplicationService } from "./service"

// Match the main-process build's resolution of the shared database module.
vi.mock("@suhui/database/db", async () => {
  const { getMainDB } = await import("@suhui/database/db.main")
  return {
    get db() {
      return getMainDB()
    },
  }
})

let dataDir: string
const { searchEntries } = searchApplicationService

const entry = (id: string, values: Partial<typeof entriesTable.$inferInsert> = {}) => ({
  id,
  guid: id,
  feedId: "active",
  publishedAt: 100,
  insertedAt: 100,
  ...values,
})

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "suhui-search-"))
  setMainRuntime(createNodeRuntime({ dataDir }))
  vi.stubEnv("DB_TYPE", "sqlite")
  vi.stubEnv("DB_CONN", undefined)
  await DBManager.init()
  const db = DBManager.getDB()
  await db
    .insert(feedsTable)
    .values({ id: "active", title: "Active feed", url: "https://active.test/rss" })
  await db.insert(subscriptionsTable).values({
    id: "sub",
    type: "feed",
    feedId: "active",
    userId: "local",
    view: 0,
    isPrivate: false,
  })
})

afterEach(async () => {
  try {
    await DBManager.close()
  } finally {
    vi.unstubAllEnvs()
    resetRuntimeDbType()
    resetMainRuntime()
    await rm(dataDir, { recursive: true, force: true })
  }
})

it("keeps complete surrogate pairs at both snippet edges", async () => {
  const content = `prefix😀${"a".repeat(59)}needle${"b".repeat(99)}🚀suffix`
  await DBManager.getDB().insert(entriesTable).values(entry("surrogates", { content }))
  const { items } = await searchEntries({ q: "needle" })
  expect(items[0]?.snippet).toBe(`…😀${"a".repeat(59)}needle${"b".repeat(99)}🚀…`)
})

it("matches the title and cleaned content, including readable content, and returns entry metadata", async () => {
  const db = DBManager.getDB()
  await db.insert(entriesTable).values([
    entry("body", {
      title: "Fresh &amp; bright",
      url: "https://active.test/article",
      author: "Reader",
      read: true,
      content:
        '<div data-test="1 > attribute-only">Fresh <strong>&amp;</strong>\n bright &lt;day&gt; &quot;yes&quot; &#39;ok&#39;&nbsp;now</div><script>script-only</script><style>style-only</style>',
      readabilityContent: "<p>Readable version</p>",
      description: "<p>Fresh &amp; bright summary</p>",
    }),
    entry("internal-only", { title: "Separate title", content: "<div>hello</div>" }),
  ])
  await db.insert(collectionsTable).values([
    { entryId: "body", feedId: "active", view: 0 },
    { entryId: "internal-only", feedId: "active", view: 0, deletedAt: 101 },
  ])

  await expect(searchEntries({ q: "  fReSh & BRIGHT  " })).resolves.toEqual({
    items: [
      {
        id: "body",
        feedId: "active",
        feedTitle: "Active feed",
        title: "Fresh &amp; bright",
        url: "https://active.test/article",
        author: "Reader",
        read: true,
        starred: true,
        publishedAt: 100,
        insertedAt: 100,
        matchFields: ["title", "content", "description"],
        snippet: `Fresh & bright <day> "yes" 'ok' now`,
      },
    ],
    nextCursor: null,
  })
  expect((await searchEntries({ q: "readable" })).items[0]).toMatchObject({
    matchFields: ["content"],
    snippet: "Readable version",
  })
  expect((await searchEntries({ q: "separate" })).items[0]).toMatchObject({
    read: false,
    starred: false,
    matchFields: ["title"],
    snippet: "hello",
  })
  for (const q of [
    "div",
    "attribute-only",
    "script-only",
    "style-only",
    "internal-only",
    "fresh bright",
  ]) {
    await expect(searchEntries({ q })).resolves.toEqual({ items: [], nextCursor: null })
  }
})

it("matches live notes, highlights and tags in order and chooses the first matching snippet", async () => {
  const db = DBManager.getDB()
  await db.insert(entriesTable).values(entry("annotated", { content: "<p>Body only</p>" }))
  await db.insert(entryNotesTable).values([
    { id: "n1", entryId: "annotated", content: "Note shared phrase", createdAt: 1, updatedAt: 1 },
    {
      id: "n2",
      entryId: "annotated",
      content: "Deleted annotation",
      createdAt: 1,
      updatedAt: 2,
      deletedAt: 2,
    },
  ])
  await db.insert(entryHighlightsTable).values([
    {
      id: "h1",
      entryId: "annotated",
      source: "rss",
      quote: "Highlight shared phrase",
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "h2",
      entryId: "annotated",
      source: "rss",
      quote: "Deleted annotation",
      createdAt: 1,
      updatedAt: 2,
      deletedAt: 2,
    },
  ])
  await db.insert(entryTagsTable).values([
    { entryId: "annotated", tag: "shared phrase tag", createdAt: 1 },
    { entryId: "annotated", tag: "Deleted annotation", createdAt: 1, updatedAt: 2, deletedAt: 2 },
  ])

  for (const [q, matchFields, snippet] of [
    ["note", ["note"], "Note shared phrase"],
    ["highlight", ["highlight"], "Highlight shared phrase"],
    ["tag", ["tag"], "shared phrase tag"],
    ["SHARED PHRASE", ["note", "highlight", "tag"], "Note shared phrase"],
  ] as const) {
    expect((await searchEntries({ q })).items).toMatchObject([
      { id: "annotated", matchFields, snippet },
    ])
  }
  expect((await searchEntries({ q: "Deleted annotation" })).items).toEqual([])
  for (const q of ["body only", "note"]) {
    expect((await searchEntries({ q, scope: "title" })).items).toEqual([])
  }
})

it("keeps only entries visible through current feed, list or inbox subscriptions", async () => {
  const db = DBManager.getDB()
  await db.insert(feedsTable).values([
    { id: "canceled", url: "https://canceled.test/rss" },
    { id: "never-followed", url: "https://never-followed.test/rss" },
    { id: "deleted-feed", url: "https://deleted.test/rss", deletedAt: 200 },
  ])
  await db.insert(listsTable).values({ id: "list", title: "List", view: 0 })
  await db.insert(inboxesTable).values({ id: "inbox", title: "Inbox", secret: "test" })
  const subscription = { userId: "local", view: 0, isPrivate: false } as const
  await db.insert(subscriptionsTable).values([
    { ...subscription, id: "canceled-sub", type: "feed", feedId: "canceled", deletedAt: 200 },
    { ...subscription, id: "deleted-feed-sub", type: "feed", feedId: "deleted-feed" },
    { ...subscription, id: "list-sub", type: "list", listId: "list" },
    { ...subscription, id: "inbox-sub", type: "inbox", inboxId: "inbox" },
  ])
  await db
    .insert(entriesTable)
    .values([
      entry("visible", { title: "Match" }),
      entry("list-member", { title: "Match", feedId: null, sources: ["list"] }),
      entry("inbox-member", { title: "Match", feedId: null, inboxHandle: "inbox" }),
      entry("deleted-entry", { title: "Match", deletedAt: 200 }),
      entry("canceled-entry", { title: "Match", feedId: "canceled" }),
      entry("unsubscribed-entry", { title: "Match", feedId: "never-followed" }),
      entry("deleted-feed-entry", { title: "Match", feedId: "deleted-feed" }),
    ])
  expect((await searchEntries({ q: "match" })).items.map(({ id }) => id)).toEqual([
    "visible",
    "list-member",
    "inbox-member",
  ])
  await expect(searchEntries({ q: "match", feedId: "canceled" })).resolves.toEqual({
    items: [],
    nextCursor: null,
  })
})

it("filters by feed and paginates by publication time, insertion time and ID", async () => {
  const db = DBManager.getDB()
  await db.insert(feedsTable).values({ id: "other", url: "https://other.test/rss" })
  await db.insert(subscriptionsTable).values({
    id: "other-sub",
    type: "feed",
    feedId: "other",
    userId: "local",
    view: 0,
    isPrivate: false,
  })
  await db
    .insert(entriesTable)
    .values([
      entry("a-newest", { title: "Match", publishedAt: 101 }),
      entry("a-fresher", { title: "Match", insertedAt: 101 }),
      entry("z", { title: "Match" }),
      entry("m", { title: "Intermediate miss" }),
      entry("a", { title: "Match" }),
      entry("other", { title: "Match", feedId: "other", publishedAt: 102 }),
    ])
  const query = { q: "match", scope: "title", feedId: "active", limit: 2 } as const
  const first = await searchEntries(query)
  expect(first.items.map(({ id }) => id)).toEqual(["a-newest", "a-fresher"])
  expect(JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"))).toEqual({
    publishedAt: 100,
    insertedAt: 101,
    id: "a-fresher",
  })
  const second = await searchEntries({ ...query, cursor: first.nextCursor })
  expect(second.items.map(({ id }) => id)).toEqual(["z", "a"])
  expect(second.nextCursor).toBeNull()
})

it("resumes after the 2,000-entry scan budget when a page has no matches", async () => {
  const db = DBManager.getDB()
  for (let offset = 0; offset < 2000; offset += 200) {
    await db.insert(entriesTable).values(
      Array.from({ length: 200 }, (_, index) => {
        const publishedAt = offset + index + 1
        return entry(`noise-${publishedAt}`, { publishedAt, title: "Noise" })
      }),
    )
  }
  await expect(searchEntries({ q: "target" })).resolves.toEqual({ items: [], nextCursor: null })
  await db.insert(entriesTable).values(entry("target", { title: "Target", publishedAt: 0 }))

  const first = await searchEntries({ q: "target" })
  expect(first.items).toEqual([])
  expect(JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"))).toEqual({
    publishedAt: 1,
    insertedAt: 100,
    id: "noise-1",
  })
  const second = await searchEntries({ q: "target", cursor: first.nextCursor })
  expect(second.items.map(({ id }) => id)).toEqual(["target"])
  expect(second.nextCursor).toBeNull()
})

it.each([
  [{ q: "  " }, "INVALID_SEARCH_QUERY"],
  [{ q: "x".repeat(201) }, "INVALID_SEARCH_QUERY"],
  [{ q: "word", scope: "bad" as "all" }, "INVALID_SEARCH_QUERY"],
  [{ q: "word", limit: 51 }, "INVALID_SEARCH_QUERY"],
  [{ q: "word", cursor: "" }, "INVALID_SEARCH_CURSOR"],
  [{ q: "word", cursor: "not a cursor" }, "INVALID_SEARCH_CURSOR"],
  [{ q: "word", cursor: Buffer.from("{}").toString("base64url") }, "INVALID_SEARCH_CURSOR"],
] as const)("rejects invalid input %j with a typed 400 error", async (query, code) => {
  const result = searchEntries(query)
  await expect(result).rejects.toBeInstanceOf(SearchQueryError)
  await expect(result).rejects.toMatchObject({ statusCode: 400, code })
})
