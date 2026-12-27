import { DatabaseSync } from "node:sqlite"

import { sqliteMigrations } from "@suhui/database/drizzle/sqlite-baseline"
import { resetRuntimeDbType, setRuntimeDbType } from "@suhui/database/schemas/runtime"
import * as schema from "@suhui/database/schemas/sqlite"
import { EntryService } from "@suhui/database/services/entry"
import { readability } from "@suhui/readability"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AnnotationApplicationService } from "~/application/annotations/service"
import { entryApplicationService } from "~/application/entry/service"
import { DbService } from "~/ipc/services/db"

import { FeedRefreshService } from "./feed-refresh"

const database = vi.hoisted(() => ({ db: undefined as any }))
vi.mock("@suhui/database/db", () => ({
  get db() {
    return database.db
  },
}))
vi.mock("~/manager/db", () => ({
  DBManager: {
    getDB: () => database.db,
    waitUntilUsable: async () => {},
    runTrackedOperation: (operation: () => Promise<unknown>) => operation(),
  },
}))
vi.mock("electron", () => ({ session: { defaultSession: { resolveProxy: vi.fn() } } }))
vi.mock("electron-ipc-decorator", () => ({
  IpcMethod: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
  IpcService: class {},
}))
vi.mock("~/lib/store", () => ({ store: { get: vi.fn(), set: vi.fn(), delete: vi.fn() } }))
vi.mock("~/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}))
vi.mock("~/manager/refresh-audit-log", () => ({ appendRefreshAuditTrace: vi.fn() }))
vi.mock("~/manager/local-feed-refresh-events", () => ({
  broadcastLocalFeedRefreshCompleted: vi.fn(),
}))
vi.mock("~/application/local-reading/pipeline", () => ({
  localReadingPipeline: { processNewEntries: async () => {} },
}))
vi.mock("@suhui/readability", async () => {
  const actual = await vi.importActual<typeof import("@suhui/readability")>("@suhui/readability")
  return {
    ...actual,
    readability: vi.fn(),
  }
})

const raw = new DatabaseSync(":memory:")
database.db = drizzle(
  async (sql, params, method) => {
    const statement = raw.prepare(sql)
    statement.setReturnArrays(true)
    if (method === "run") {
      statement.run(...(params as never[]))
      return { rows: [] }
    }
    // node:sqlite's types do not reflect setReturnArrays(true).
    const rows = statement.all(...(params as never[])) as unknown as unknown[][]
    return { rows: method === "get" ? (rows[0] ?? []) : rows }
  },
  { schema },
)
for (const migration of sqliteMigrations) {
  for (const statement of migration.statements) raw.exec(statement)
}

beforeEach(() => {
  vi.mocked(readability).mockClear()
  setRuntimeDbType("sqlite")
  raw.exec(
    "DELETE FROM entry_highlights; DELETE FROM entries; DELETE FROM subscriptions; DELETE FROM feeds;",
  )
  raw.exec("INSERT INTO feeds (id, url) VALUES ('f1', 'https://example.com/feed')")
})
afterEach(() => {
  vi.restoreAllMocks()
  resetRuntimeDbType()
})
afterAll(() => raw.close())

describe.each(["manual", "background"] as const)("%s refresh preserves local state", (mode) => {
  it("skips unchanged articles even when the refresh timestamp changes", async () => {
    const row = {
      id: "e1",
      feedId: "f1",
      guid: "g1",
      title: "Article",
      content: "<p>Body</p>",
      publishedAt: Date.now() - 1000,
      insertedAt: Date.now() - 500,
      read: false,
    }
    await EntryService.upsertMany([row])
    const preview = { feed: { title: "Example" }, entries: [{ ...row, insertedAt: Date.now() }] }
    if (mode === "manual") {
      const service = new DbService()
      vi.spyOn(service as any, "buildPreviewData").mockResolvedValue(preview)
      await service.refreshFeed({} as any, "f1")
    } else {
      vi.spyOn(FeedRefreshService, "buildPreviewData").mockResolvedValue(preview as any)
      await FeedRefreshService.refreshFeed("f1")
    }
    expect((await EntryService.getEntryMany(["e1"]))[0]?.insertedAt).toBe(row.insertedAt)
  })

  it("keeps cached text and highlights while updating RSS and inserting new articles", async () => {
    const rssEntry = {
      id: "e1",
      feedId: "f1",
      guid: "g1",
      url: "https://example.com/1",
      title: "Original",
      content: "RSS summary",
      publishedAt: 1,
      insertedAt: 1,
      read: false,
      readabilityContent: null,
      readabilityUpdatedAt: null,
    }
    await EntryService.upsertMany([rssEntry] as any)
    const annotations = new AnnotationApplicationService()
    const html = "<p>不是模型变得足够聪明，而是人失去了判断能力。</p>"
    await EntryService.patch({ id: "e1", readabilityContent: html, readabilityUpdatedAt: 100 })
    const saved = await annotations.createHighlight({
      entryId: "e1",
      source: "readability",
      quote: "不是模型变得足够聪明",
    })

    const preview = {
      feed: { title: "Updated feed" },
      entries: [
        { ...rssEntry, title: "Updated", content: "Updated RSS summary" },
        { ...rssEntry, id: "e2", guid: "g2", title: "New article", url: "https://example.com/2" },
      ],
    }
    const upsertMany = EntryService.upsertMany.bind(EntryService)
    vi.spyOn(EntryService, "upsertMany").mockImplementationOnce(async (entries, options) => {
      await EntryService.patch({ id: "e1", read: true })
      await upsertMany(entries, options)
    })
    if (mode === "manual") {
      const service = new DbService()
      vi.spyOn(service as any, "buildPreviewData").mockResolvedValue(preview)
      await service.refreshFeed({} as any, "f1")
    } else {
      vi.spyOn(FeedRefreshService, "buildPreviewData").mockResolvedValue(preview as any)
      await FeedRefreshService.refreshFeed("f1")
    }

    const entries = await EntryService.getEntryMany(["e1", "e2"])
    expect(entries.find((entry) => entry.id === "e1")).toMatchObject({
      title: "Updated",
      content: "Updated RSS summary",
      readabilityContent: html,
      readabilityUpdatedAt: 100,
      read: true,
    })
    expect(entries.find((entry) => entry.id === "e2")).toMatchObject({
      readabilityContent: null,
      readabilityUpdatedAt: null,
      read: false,
    })
    await expect(annotations.relocate("e1")).resolves.toEqual([
      expect.objectContaining({ id: saved.id, status: "active" }),
    ])
    await expect(
      annotations.createHighlight({
        entryId: "e1",
        source: "readability",
        quote: "而是人失去了判断能力",
      }),
    ).resolves.toMatchObject({ status: "active" })
  })

  it("preserves page-corrected publishedAt and extra across refreshes and concurrent readability races, while still fixing publishedAt=0", async () => {
    const published = Date.parse("2020-01-19T12:17:21.000Z")
    const modified = Date.parse("2026-12-17T09:18:34.000Z")
    const bumpedModified = Date.parse("2026-12-20T12:00:00.000Z")
    const validLynanDate = Date.parse("2026-07-15T00:00:00.000Z")

    raw.exec(
      "UPDATE feeds SET url = 'https://blog.yihong0618.me/rss.xml', site_url = 'https://blog.yihong0618.me/' WHERE id = 'f1'",
    )
    await EntryService.upsertMany([
      {
        id: "e-already-corrected",
        feedId: "f1",
        guid: "https://blog.yihong0618.me/posts/issue-102/",
        url: "https://blog.yihong0618.me/posts/issue-102/",
        title: "vscode-gcores开发笔记1",
        content: "summary",
        publishedAt: modified,
        insertedAt: 1,
        read: false,
        extra: { title_keyword: "gcores" },
      },
      {
        id: "e-race",
        feedId: "f1",
        guid: "https://blog.yihong0618.me/posts/issue-111/",
        url: "https://blog.yihong0618.me/posts/issue-111/",
        title: "vscode-gcores 开发笔记 2",
        content: "summary",
        publishedAt: modified,
        insertedAt: 1,
        read: false,
        extra: null,
      },
      {
        id: "e-zero",
        feedId: "f1",
        guid: "https://blog.yihong0618.me/posts/issue-zero/",
        url: "https://blog.yihong0618.me/posts/issue-zero/",
        title: "zero-date entry",
        content: "summary",
        publishedAt: 0,
        insertedAt: 1,
        read: false,
        extra: null,
      },
    ] as any)

    const applied = await entryApplicationService.applyPageDateFallback(
      "e-already-corrected",
      {
        publishedAt: published,
        modifiedAt: modified,
        precision: "timestamp",
        modifiedPrecision: "timestamp",
      },
      "https://blog.yihong0618.me/posts/issue-102/",
    )
    expect(applied).toEqual({ corrected: true, publishedAt: published })

    const preview = {
      feed: {
        title: "yihong0618's Blog",
        url: "https://blog.yihong0618.me/rss.xml",
        siteUrl: "https://blog.yihong0618.me/",
      },
      entries: [
        {
          id: "fresh-1",
          feedId: "f1",
          guid: "https://blog.yihong0618.me/posts/issue-102/",
          url: "https://blog.yihong0618.me/posts/issue-102/",
          title: "vscode-gcores开发笔记1",
          content: "summary",
          publishedAt: bumpedModified,
          insertedAt: 2,
          read: false,
          extra: null,
        },
        {
          id: "fresh-2",
          feedId: "f1",
          guid: "https://blog.yihong0618.me/posts/issue-111/",
          url: "https://blog.yihong0618.me/posts/issue-111/",
          title: "vscode-gcores 开发笔记 2",
          content: "summary",
          publishedAt: bumpedModified,
          insertedAt: 2,
          read: false,
          extra: null,
        },
        {
          id: "fresh-3",
          feedId: "f1",
          guid: "https://blog.yihong0618.me/posts/issue-zero/",
          url: "https://blog.yihong0618.me/posts/issue-zero/",
          title: "zero-date entry",
          content: "summary",
          publishedAt: validLynanDate,
          insertedAt: 2,
          read: false,
          extra: null,
        },
      ],
    }

    const upsertMany = EntryService.upsertMany.bind(EntryService)
    vi.spyOn(EntryService, "upsertMany").mockImplementationOnce(async (entries, options) => {
      await entryApplicationService.applyPageDateFallback(
        "e-race",
        {
          publishedAt: published,
          modifiedAt: modified,
          precision: "timestamp",
          modifiedPrecision: "timestamp",
        },
        "https://blog.yihong0618.me/posts/issue-111/",
      )
      await upsertMany(entries, options)
    })

    if (mode === "manual") {
      const service = new DbService()
      vi.spyOn(service as any, "buildPreviewData").mockResolvedValue(preview)
      await service.refreshFeed({} as any, "f1")
    } else {
      vi.spyOn(FeedRefreshService, "buildPreviewData").mockResolvedValue(preview as any)
      await FeedRefreshService.refreshFeed("f1")
    }

    const after = await EntryService.getEntryMany(["e-already-corrected", "e-race", "e-zero"])
    const row1 = after.find((entry) => entry.id === "e-already-corrected")
    const row2 = after.find((entry) => entry.id === "e-race")
    const row3 = after.find((entry) => entry.id === "e-zero")

    expect(row1?.publishedAt).toBe(published)
    expect(row1?.extra).toMatchObject({
      title_keyword: "gcores",
      pageDate: { corrected: true, publishedAt: published },
    })
    expect(row2?.publishedAt).toBe(published)
    expect(row2?.extra).toMatchObject({
      pageDate: { corrected: true, publishedAt: published },
    })
    expect(row3?.publishedAt).toBe(validLynanDate)
  })
})

it("stores extracted text with a timestamp and reuses it on the next read", async () => {
  raw.exec(
    "INSERT INTO entries (id, feed_id, guid, url, inserted_at, published_at) VALUES ('e1', 'f1', 'g1', 'https://example.com/1', 1, 1)",
  )
  const content = "<p>Extracted article</p>"
  vi.mocked(readability).mockResolvedValueOnce({ content } as Awaited<
    ReturnType<typeof readability>
  >)
  vi.spyOn(Date, "now").mockReturnValue(1234)

  await expect(entryApplicationService.ensureReadabilityContent("e1")).resolves.toBe(content)
  await expect(EntryService.getEntryMany(["e1"])).resolves.toMatchObject([
    { readabilityContent: content, readabilityUpdatedAt: 1234 },
  ])
  await expect(entryApplicationService.ensureReadabilityContent("e1")).resolves.toBe(content)
  expect(readability).toHaveBeenCalledExactlyOnceWith("https://example.com/1")
})

describe("cached first page", () => {
  const url = "https://example.com/post/"
  const first =
    '<p>First</p><div class="page-link">Pages: 1 <a href="2/">2</a> <a href="3/">3</a></div>'

  beforeEach(() => {
    raw
      .prepare(
        "INSERT INTO entries (id, feed_id, guid, url, inserted_at, published_at, source_content, readability_updated_at) VALUES ('e1', 'f1', 'g1', ?, 1, 1, ?, 100)",
      )
      .run(url, first)
  })

  it("refreshes and persists the complete article once, then reuses it", async () => {
    const content = "<p>First</p><p>Second</p><p>Third</p>"
    vi.mocked(readability).mockResolvedValueOnce({ content } as Awaited<
      ReturnType<typeof readability>
    >)
    vi.spyOn(Date, "now").mockReturnValue(1234)

    await expect(entryApplicationService.ensureReadabilityContent("e1")).resolves.toBe(content)
    await expect(EntryService.getEntryMany(["e1"])).resolves.toMatchObject([
      { readabilityContent: content, readabilityUpdatedAt: 1234 },
    ])
    await expect(entryApplicationService.ensureReadabilityContent("e1")).resolves.toBe(content)
    expect(readability).toHaveBeenCalledExactlyOnceWith(url)
  })

  it.each(["offline", "empty", "degraded-partial"])(
    "keeps cached partial content when extraction is %s",
    async (failure) => {
      const fullerCached = `<p>First</p><p>Second</p><p>Fourth</p>${first}`
      raw.prepare("UPDATE entries SET source_content = ? WHERE id = 'e1'").run(fullerCached)

      if (failure === "offline") vi.mocked(readability).mockRejectedValueOnce(new Error("offline"))
      else if (failure === "empty") vi.mocked(readability).mockResolvedValueOnce(null)
      else
        vi.mocked(readability).mockResolvedValueOnce({ content: first } as Awaited<
          ReturnType<typeof readability>
        >)

      await expect(entryApplicationService.ensureReadabilityContent("e1")).resolves.toBe(
        fullerCached,
      )
      expect(readability).toHaveBeenCalledExactlyOnceWith(url)
      await expect(EntryService.getEntryMany(["e1"])).resolves.toMatchObject([
        { readabilityContent: fullerCached, readabilityUpdatedAt: 100 },
      ])
    },
  )
})

it("corrects publishedAt and preserves existing extra inside ensureReadabilityContent, and ignores mismatched URLs", async () => {
  const published = Date.parse("2020-01-19T12:17:21.000Z")
  const modified = Date.parse("2026-12-17T09:18:34.000Z")
  raw.exec(
    "UPDATE feeds SET url = 'https://blog.yihong0618.me/rss.xml', site_url = 'https://blog.yihong0618.me/' WHERE id = 'f1'",
  )
  await EntryService.upsertMany([
    {
      id: "e-readability-date",
      feedId: "f1",
      guid: "g-date",
      url: "https://blog.yihong0618.me/posts/issue-102/",
      title: "vscode-gcores开发笔记1",
      publishedAt: modified,
      insertedAt: 1,
      extra: { title_keyword: "keep-me" },
    },
  ] as any)

  const content = "<p>Extracted article</p>"
  vi.mocked(readability).mockResolvedValueOnce({
    content,
    pagePublishedAt: published,
    pagePublishedPrecision: "timestamp",
    pageModifiedAt: modified,
    pageModifiedPrecision: "timestamp",
  } as Awaited<ReturnType<typeof readability>>)

  await expect(
    entryApplicationService.ensureReadabilityContent("e-readability-date"),
  ).resolves.toBe(content)
  const [saved] = await EntryService.getEntryMany(["e-readability-date"])
  expect(saved?.publishedAt).toBe(published)
  expect(saved?.readabilityContent).toBe(content)
  expect(saved?.extra).toMatchObject({
    title_keyword: "keep-me",
    pageDate: {
      source: "readability",
      corrected: true,
      reason: "rss-matches-modified-time",
      publishedAt: published,
      modifiedAt: modified,
    },
  })

  const mismatched = await entryApplicationService.applyPageDateFallback(
    "e-readability-date",
    {
      publishedAt: Date.parse("2015-01-01T00:00:00.000Z"),
      modifiedAt: null,
      precision: "timestamp",
    },
    "https://blog.yihong0618.me/posts/different-post/",
  )
  expect(mismatched).toEqual({ corrected: false })
  const [stillSame] = await EntryService.getEntryMany(["e-readability-date"])
  expect(stillSame?.publishedAt).toBe(published)
})

it("refreshes at most eight feeds at once and reports failures per feed", async () => {
  const feedIds = Array.from({ length: 10 }, (_, index) => `feed-${index}`)
  const insertFeed = raw.prepare(
    "INSERT INTO feeds (id, url) VALUES (?, 'https://example.com/feed')",
  )
  const subscribe = raw.prepare(
    "INSERT INTO subscriptions (id, feed_id, type, user_id, view, is_private, hide_from_timeline, created_at) VALUES (?, ?, 'feed', 'local', 0, 0, 0, '2026-09-15')",
  )
  for (const feedId of feedIds) {
    insertFeed.run(feedId)
    subscribe.run(feedId, feedId)
  }
  let active = 0
  let peak = 0
  vi.spyOn(FeedRefreshService, "refreshFeed").mockImplementation(async (feedId) => {
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    if (feedId === "feed-1") throw new Error("Feed failed")
    return { feed: {}, entriesCount: 0 } as Awaited<
      ReturnType<typeof FeedRefreshService.refreshFeed>
    >
  })

  const result = await FeedRefreshService.refreshAll()
  expect(peak).toBe(8)
  expect(result).toMatchObject({ total: 10, successCount: 9, failCount: 1 })
  expect(result.results).toHaveLength(10)
  expect(result.results).toEqual(
    expect.arrayContaining(feedIds.map((feedId) => ({ feedId, ok: feedId !== "feed-1" }))),
  )
})
