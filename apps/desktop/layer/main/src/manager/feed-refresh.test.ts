import { DatabaseSync } from "node:sqlite"

import { sqliteMigrations } from "@suhui/database/drizzle/sqlite-baseline"
import { resetRuntimeDbType, setRuntimeDbType } from "@suhui/database/schemas/runtime"
import * as schema from "@suhui/database/schemas/sqlite"
import { EntryService } from "@suhui/database/services/entry"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { localReadingPipeline } from "~/application/local-reading/pipeline"
import {
  buildStableXEntryId,
  X_DEFAULT_FEED_VIEW,
  xApplicationService,
} from "~/application/x/service"
import { XPollThrottledError, XVerificationRequiredError } from "~/application/x/types"
import { parseXSourceUrl } from "~/application/x/url"
import { DbService } from "~/ipc/services/db"

import { FeedRefreshService } from "./feed-refresh"

const { fetchFeedUrl, database, storeValues } = vi.hoisted(() => ({
  fetchFeedUrl: vi.fn(),
  database: { db: undefined as any },
  storeValues: {} as Record<string, string>,
}))

vi.mock("@suhui/database/db", () => ({
  get db() {
    return database.db
  },
}))

vi.mock("../ipc/services/feed-fetch", () => ({
  fetchFeedUrl,
}))

vi.mock("~/lib/store", () => ({
  store: {
    get: vi.fn((key: string) => storeValues[key] ?? ""),
    set: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock("~/manager/db", () => ({
  DBManager: {
    getDB: () => database.db,
    waitUntilUsable: async () => {},
    runTrackedOperation: <T>(operation: () => Promise<T>) => operation(),
  },
}))

vi.mock("~/manager/refresh-audit-log", () => ({
  appendRefreshAuditTrace: vi.fn(),
}))

vi.mock("~/manager/local-feed-refresh-events", () => ({
  broadcastLocalFeedRefreshCompleted: vi.fn(),
}))

vi.mock("~/application/local-reading/pipeline", () => ({
  localReadingPipeline: { processNewEntries: vi.fn(async () => {}) },
}))

vi.mock("electron", () => ({
  session: { defaultSession: { resolveProxy: vi.fn(async () => "DIRECT") } },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
}))

vi.mock("electron-ipc-decorator", () => ({
  IpcMethod: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
  IpcService: class {},
}))

vi.mock("~/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    log: vi.fn(),
  },
}))

const raw = new DatabaseSync(":memory:")
database.db = drizzle(
  async (sql, params, method) => {
    const statement = raw.prepare(sql)
    statement.setReturnArrays(true)
    if (method === "run") {
      statement.run(...(params as never[]))
      return { rows: [] }
    }
    const rows = statement.all(...(params as never[])) as unknown as unknown[][]
    return { rows: method === "get" ? (rows[0] ?? []) : rows }
  },
  { schema },
)
for (const migration of sqliteMigrations) {
  for (const statement of migration.statements) raw.exec(statement)
}

function makeMappedXEntry(
  feedId: string,
  tweetId: string,
  text: string,
  publishedAt = 1_760_000_000_000,
) {
  return {
    id: buildStableXEntryId(feedId, tweetId),
    feedId,
    title: text,
    url: `https://x.com/karpathy/status/${tweetId}`,
    content: `<article class="x-tweet"><p>${text}</p></article>`,
    description: text,
    guid: `x:tweet:${tweetId}`,
    author: "Andrej Karpathy",
    authorUrl: "https://x.com/karpathy",
    authorAvatar: "https://pbs.twimg.com/karpathy.jpg",
    publishedAt,
    insertedAt: publishedAt + 1000,
    media: null,
    categories: null,
    attachments: null,
    extra: null,
    language: "en",
    inboxHandle: null,
    readabilityContent: null,
    readabilityUpdatedAt: null,
    sources: null,
    settings: null,
    read: false,
  }
}

beforeEach(() => {
  setRuntimeDbType("sqlite")
  fetchFeedUrl.mockReset()
  for (const key of Object.keys(storeValues)) delete storeValues[key]
  raw.exec("DELETE FROM entries; DELETE FROM subscriptions; DELETE FROM feeds;")
})

afterEach(() => {
  vi.restoreAllMocks()
  resetRuntimeDbType()
})

afterAll(() => {
  raw.close()
})

describe("FeedRefreshService.buildPreviewData", () => {
  it("reuses the shared feed fetch adapter for refresh preview data", async () => {
    fetchFeedUrl.mockResolvedValue({
      body: `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Verne in GitHub</title><link href="https://blog.einverne.info/" rel="alternate" /><entry><title>Entry 1</title><link href="https://blog.einverne.info/post/1" rel="alternate" /><id>entry-1</id><updated>2026-04-08T00:00:00-05:00</updated><content type="html">hello</content></entry></feed>`,
      finalUrl: "https://blog.einverne.info/feed.xml",
      redirectChain: [],
      statusCode: 200,
    })

    const preview = await FeedRefreshService.buildPreviewData("https://blog.einverne.info/feed.xml")

    expect(fetchFeedUrl).toHaveBeenCalledWith(
      "https://blog.einverne.info/feed.xml",
      expect.objectContaining({
        timeoutMs: 30000,
      }),
    )
    expect(preview.feed.title).toBe("Verne in GitHub")
    expect(preview.entries).toHaveLength(1)
    expect(preview.analytics.view).toBe(0)
  })

  it("routes @handle / x.com / x:// inputs through XApplicationService with SocialMedia view and never intercepts rsshub://twitter/...", async () => {
    const previewSpy = vi.spyOn(xApplicationService, "previewSource").mockResolvedValue({
      descriptor: parseXSourceUrl("x://user/karpathy")!,
      feed: {
        url: "x://user/karpathy",
        title: "Andrej Karpathy (@karpathy)",
        description: "AI researcher",
        siteUrl: "https://x.com/karpathy",
        image: "https://pbs.twimg.com/karpathy.jpg",
        defaultView: X_DEFAULT_FEED_VIEW,
      },
      entries: [makeMappedXEntry("feed-x-u1", "5001", "Hello from native X")],
      cursors: { top: null, bottom: null },
      filteredPromotedCount: 0,
      fetchedAt: 1_760_000_005_000,
    })

    const xPreview = await FeedRefreshService.buildPreviewData("@Karpathy", "feed-x-u1")
    expect(fetchFeedUrl).not.toHaveBeenCalled()
    expect(previewSpy).toHaveBeenCalledWith("x://user/karpathy", {
      feedId: "feed-x-u1",
      trigger: "manual",
    })
    expect(xPreview.feed.url).toBe("x://user/karpathy")
    expect(xPreview.analytics.view).toBe(X_DEFAULT_FEED_VIEW)
    expect(xPreview.entries[0]!.guid).toBe("x:tweet:5001")

    // rsshub://twitter/... must still pass through RSSHub HTTP fetch untouched.
    storeValues.rsshubCustomUrl = "https://rsshub.local"
    fetchFeedUrl.mockResolvedValueOnce({
      body: `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>RSSHub Twitter</title><item><title>Old RSSHub Tweet</title><link>https://twitter.com/karpathy/status/1</link><guid>1</guid></item></channel></rss>`,
      finalUrl: "https://rsshub.local/twitter/user/karpathy",
      redirectChain: [],
      statusCode: 200,
    })

    const rsshubPreview = await FeedRefreshService.buildPreviewData(
      "rsshub://twitter/user/karpathy",
    )
    expect(fetchFeedUrl).toHaveBeenCalledTimes(1)
    expect(rsshubPreview.feed.url).toBe("rsshub://twitter/user/karpathy")
    expect(rsshubPreview.analytics.view).toBe(0)
  })
})

describe("FeedRefreshService X feed refresh policy & persistence", () => {
  const subscribeFeed = (id: string, url: string, title = "X Feed") => {
    raw.prepare("INSERT INTO feeds (id, url, title) VALUES (?, ?, ?)").run(id, url, title)
    raw
      .prepare(
        "INSERT INTO subscriptions (id, feed_id, type, user_id, view, is_private, hide_from_timeline, created_at) VALUES (?, ?, 'feed', 'local', 1, 0, 0, '2026-12-18')",
      )
      .run(`feed/${id}`, id)
  }

  it("skips account-bound For You before consulting the background poller", async () => {
    subscribeFeed("fx-scoped", "x://timeline/for-you?account=222", "X · For You (@bob)")
    const poll = vi.spyOn(xApplicationService, "canPollSource")
    const fetch = vi.spyOn(xApplicationService, "fetchFeedEntries")
    await expect(
      FeedRefreshService.refreshFeed("fx-scoped", { mode: "auto" }),
    ).resolves.toMatchObject({ skipped: true, entriesCount: 0 })
    expect(poll).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it("skips x://timeline/for-you and paused/throttled x:// feeds cleanly during auto refresh without error spam", async () => {
    subscribeFeed("fx-foryou", "x://timeline/for-you", "X · For You")
    subscribeFeed("fx-following", "x://timeline/following", "X · Following")
    subscribeFeed("fx-list", "x://list/999", "AI Systems")

    const canPollSpy = vi.spyOn(xApplicationService, "canPollSource").mockImplementation((url) => {
      if (url === "x://timeline/following") {
        return { allowed: false, reason: "距离上次后台拉取不足 15 分钟，已跳过" }
      }
      return { allowed: true }
    })
    const fetchSpy = vi
      .spyOn(xApplicationService, "fetchFeedEntries")
      .mockImplementation(async (url, opts) => {
        if (url === "x://list/999") {
          throw new XVerificationRequiredError("需要人工安全验证")
        }
        return {
          descriptor: parseXSourceUrl(url)!,
          feed: {
            url,
            title: "X Feed",
            description: null,
            siteUrl: "https://x.com/home",
            image: null,
            defaultView: X_DEFAULT_FEED_VIEW,
          },
          entries: [makeMappedXEntry(opts?.feedId || "fx", "7001", "Tweet")],
          cursors: { top: null, bottom: null },
          filteredPromotedCount: 0,
          fetchedAt: 1_760_000_000_000,
        }
      })

    const result = await FeedRefreshService.refreshAll({ mode: "auto" })

    // For You was skipped before fetch; Following was skipped by 15m poll floor; List hit verification pause.
    expect(canPollSpy).toHaveBeenCalledWith("x://timeline/following", "background")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledWith("x://list/999", {
      trigger: "background",
      feedId: "fx-list",
    })
    expect(result).toMatchObject({
      total: 3,
      successCount: 0,
      failCount: 0,
      skippedCount: 3,
    })

    // None of the three X feeds should be polluted with broken-feed errorAt / errorMessage.
    const feedRows = raw
      .prepare("SELECT id, error_at, error_message FROM feeds ORDER BY id")
      .all() as Array<{ id: string; error_at: string | null; error_message: string | null }>
    expect(feedRows).toEqual([
      { id: "fx-following", error_at: null, error_message: null },
      { id: "fx-foryou", error_at: null, error_message: null },
      { id: "fx-list", error_at: null, error_message: null },
    ])
  })

  it("refreshes x:// feeds on explicit manual refresh, preserves existing read state, stable entry IDs, and custom list titles", async () => {
    subscribeFeed("fx-foryou", "x://timeline/for-you", "X · For You")
    subscribeFeed("fx-list", "x://list/999", "AI Systems")

    const stableId = buildStableXEntryId("fx-foryou", "8001")
    await EntryService.upsertMany([
      {
        ...makeMappedXEntry("fx-foryou", "8001", "Original part 1"),
        id: stableId,
        read: true,
      },
    ] as any)

    const fetchSpy = vi
      .spyOn(xApplicationService, "fetchFeedEntries")
      .mockImplementation(async (url, opts) => {
        if (url === "x://timeline/for-you") {
          return {
            descriptor: parseXSourceUrl(url)!,
            feed: {
              url,
              title: "X · For You",
              description: "X For You timeline (manual refresh)",
              siteUrl: "https://x.com/home",
              image: null,
              defaultView: X_DEFAULT_FEED_VIEW,
            },
            entries: [
              // Same root tweet 8001 now expanded with part 2 + brand new tweet 8002.
              makeMappedXEntry(opts!.feedId!, "8001", "Original part 1 + part 2"),
              makeMappedXEntry(opts!.feedId!, "8002", "Fresh tweet"),
            ],
            cursors: { top: null, bottom: null },
            filteredPromotedCount: 0,
            fetchedAt: 1_760_000_010_000,
          }
        }
        return {
          descriptor: parseXSourceUrl(url)!,
          feed: {
            url,
            title: "X List #999",
            description: null,
            siteUrl: "https://x.com/i/lists/999",
            image: null,
            defaultView: X_DEFAULT_FEED_VIEW,
          },
          entries: [makeMappedXEntry(opts!.feedId!, "9001", "List post")],
          cursors: { top: null, bottom: null },
          filteredPromotedCount: 0,
          fetchedAt: 1_760_000_010_000,
        }
      })

    const manualForYou = await FeedRefreshService.refreshFeed("fx-foryou")
    expect(fetchSpy).toHaveBeenCalledWith("x://timeline/for-you", {
      trigger: "manual",
      feedId: "fx-foryou",
    })
    expect(manualForYou.entriesCount).toBe(2)

    const entries = await EntryService.getEntryMany([
      stableId,
      buildStableXEntryId("fx-foryou", "8002"),
    ])
    expect(entries).toHaveLength(2)
    expect(entries.find((e) => e.id === stableId)).toMatchObject({
      id: stableId,
      guid: "x:tweet:8001",
      title: "Original part 1 + part 2",
      read: true,
    })
    expect(entries.find((e) => e.guid === "x:tweet:8002")).toMatchObject({
      read: false,
    })

    // Custom list title "AI Systems" is preserved when fetch returns fallback "X List #999".
    await FeedRefreshService.refreshFeed("fx-list")
    const listRow = raw.prepare("SELECT title FROM feeds WHERE id = 'fx-list'").get() as {
      title: string
    }
    expect(listRow.title).toBe("AI Systems")
  })

  it("handles x:// feeds cleanly inside DbService.refreshLocalSubscribedFeeds auto vs manual batch", async () => {
    subscribeFeed("fx-foryou", "x://timeline/for-you", "X · For You")
    subscribeFeed("fx-following", "x://timeline/following", "X · Following")

    vi.spyOn(xApplicationService, "canPollSource").mockReturnValue({ allowed: true })
    const fetchSpy = vi
      .spyOn(xApplicationService, "fetchFeedEntries")
      .mockImplementation(async (url, opts) => {
        if (opts?.trigger === "background" && url === "x://timeline/following") {
          throw new XPollThrottledError("throttled")
        }
        return {
          descriptor: parseXSourceUrl(url)!,
          feed: {
            url,
            title: url === "x://timeline/for-you" ? "X · For You" : "X · Following",
            description: null,
            siteUrl: "https://x.com/home",
            image: null,
            defaultView: X_DEFAULT_FEED_VIEW,
          },
          entries: [makeMappedXEntry(opts!.feedId!, "9101", "Manual refresh tweet")],
          cursors: { top: null, bottom: null },
          filteredPromotedCount: 0,
          fetchedAt: 1_760_000_020_000,
        }
      })

    const dbService = new DbService()

    const autoBatch = await dbService.refreshLocalSubscribedFeeds({} as any, {
      source: "startup-auto",
    })
    expect(autoBatch).toMatchObject({ total: 2, refreshed: 0, failed: 0 })
    expect(autoBatch.changeSet.feedIds).toEqual([])
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledWith("x://timeline/following", {
      trigger: "background",
      feedId: "fx-following",
    })

    fetchSpy.mockClear()
    const manualBatch = await dbService.refreshLocalSubscribedFeeds({} as any, {
      source: "manual-batch",
    })
    expect(manualBatch).toMatchObject({ total: 2, refreshed: 2, failed: 0 })
    expect(manualBatch.changeSet.feedIds).toEqual(
      expect.arrayContaining(["fx-foryou", "fx-following"]),
    )
    expect(fetchSpy).toHaveBeenCalledWith("x://timeline/for-you", {
      trigger: "manual",
      feedId: "fx-foryou",
    })
  })

  it("propagates auth pause errors on explicit manual refresh without spamming feeds.error_message, and defaults DbService.addFeed view to SocialMedia for x:// feeds", async () => {
    subscribeFeed("fx-paused", "x://timeline/following", "X · Following")
    vi.spyOn(xApplicationService, "fetchFeedEntries").mockRejectedValueOnce(
      new XVerificationRequiredError("需要人工安全验证"),
    )

    await expect(FeedRefreshService.refreshFeed("fx-paused")).rejects.toThrow(
      XVerificationRequiredError,
    )
    const row = raw
      .prepare("SELECT error_at, error_message FROM feeds WHERE id = 'fx-paused'")
      .get() as { error_at: string | null; error_message: string | null }
    expect(row).toEqual({ error_at: null, error_message: null })

    // DbService.addFeed preserves FeedViewType.SocialMedia (1) default for x:// sources when view is omitted.
    vi.spyOn(xApplicationService, "previewSource").mockResolvedValueOnce({
      descriptor: parseXSourceUrl("x://bookmarks")!,
      feed: {
        url: "x://bookmarks",
        title: "X · Bookmarks",
        description: "X Bookmarks",
        siteUrl: "https://x.com/i/bookmarks",
        image: null,
        defaultView: X_DEFAULT_FEED_VIEW,
      },
      entries: [makeMappedXEntry("fx-bm-preview", "9201", "Bookmarked tweet")],
      cursors: { top: null, bottom: null },
      filteredPromotedCount: 0,
      fetchedAt: 1_760_000_030_000,
    })

    const dbService = new DbService()
    const added = await dbService.addFeed({} as any, {
      url: "https://x.com/i/bookmarks",
      view: undefined as unknown as number,
    })
    expect(added.feed?.url).toBe("x://bookmarks")
    expect(added.subscription?.view).toBe(X_DEFAULT_FEED_VIEW)
  })

  it("keeps a deleted X tweet deleted when the timeline returns changed content", async () => {
    const url = "x://timeline/for-you"
    subscribeFeed("fx-foryou", url)
    subscribeFeed("fx-following", "x://timeline/following")
    const original = makeMappedXEntry("fx-foryou", "8801", "Original")
    await EntryService.upsertMany([
      original,
      { ...makeMappedXEntry("fx-following", "8801", "Original"), read: true },
    ])
    await EntryService.deleteMany([original.id])
    const patch = vi.spyOn(EntryService, "patchMany")
    const fresh = makeMappedXEntry("fx-foryou", "8802", "New tweet")
    vi.spyOn(xApplicationService, "fetchFeedEntries").mockResolvedValueOnce({
      descriptor: parseXSourceUrl(url)!,
      feed: {
        url,
        title: "X · For You",
        description: null,
        siteUrl: "https://x.com/home",
        image: null,
        defaultView: X_DEFAULT_FEED_VIEW,
      },
      entries: [makeMappedXEntry("fx-foryou", "8801", "Edited tweet"), fresh],
      cursors: { top: null, bottom: null },
      filteredPromotedCount: 0,
      fetchedAt: 1_760_000_999_999,
    })
    await FeedRefreshService.refreshFeed("fx-foryou")
    expect(
      raw.prepare("SELECT deleted_at, read FROM entries WHERE id = ?").get(original.id),
    ).toMatchObject({ deleted_at: expect.any(Number), read: 0 })
    expect(patch).not.toHaveBeenCalled()
    expect(localReadingPipeline.processNewEntries).toHaveBeenLastCalledWith([fresh.id])
  })

  it("inserts already-read cross-feed X tweets as read, harmonizes existing split-read rows, and preserves insertedAt on refresh", async () => {
    subscribeFeed("fx-following", "x://timeline/following", "X · Following")
    subscribeFeed("fx-foryou", "x://timeline/for-you", "X · For You")
    subscribeFeed("fx-lists", "x://list/77", "X · Lists")

    const originalSplitInsertedAt = 1_700_000_111_000
    const originalUnreadInsertedAt = 1_700_000_222_000
    const forYouSplitId = buildStableXEntryId("fx-foryou", "8801")
    const forYouUnreadId = buildStableXEntryId("fx-foryou", "8802")

    // Seed:
    // - 7701 is already read in Following (not yet in For You)
    // - 7702 is unread in Following (not yet in For You)
    // - 7703 is read ONLY in a soft-deleted row in Lists (should NOT mark For You read)
    // - 8801 is already read in Following AND already stored as unread (split-read) in For You
    // - 8802 is already stored as unread in For You with an earlier insertedAt
    await EntryService.upsertMany([
      {
        ...makeMappedXEntry("fx-following", "7701", "Read in Following"),
        read: true,
      },
      {
        ...makeMappedXEntry("fx-following", "7702", "Unread in Following"),
        read: false,
      },
      {
        ...makeMappedXEntry("fx-lists", "7703", "Deleted read copy"),
        read: true,
        deletedAt: 1_760_000_000_500,
      },
      {
        ...makeMappedXEntry("fx-following", "8801", "Already read elsewhere"),
        read: true,
      },
      {
        ...makeMappedXEntry("fx-foryou", "8801", "Split-read local copy"),
        id: forYouSplitId,
        read: false,
        insertedAt: originalSplitInsertedAt,
      },
      {
        ...makeMappedXEntry("fx-foryou", "8802", "Existing unread copy"),
        id: forYouUnreadId,
        read: false,
        insertedAt: originalUnreadInsertedAt,
      },
    ] as any)

    vi.spyOn(xApplicationService, "fetchFeedEntries").mockResolvedValueOnce({
      descriptor: parseXSourceUrl("x://timeline/for-you")!,
      feed: {
        url: "x://timeline/for-you",
        title: "X · For You",
        description: null,
        siteUrl: "https://x.com/home",
        image: null,
        defaultView: X_DEFAULT_FEED_VIEW,
      },
      entries: [
        {
          ...makeMappedXEntry("fx-foryou", "7701", "Read in Following"),
          insertedAt: 1_760_000_999_001,
          read: false,
        },
        {
          ...makeMappedXEntry("fx-foryou", "7702", "Unread in Following"),
          insertedAt: 1_760_000_999_002,
          read: false,
        },
        {
          ...makeMappedXEntry("fx-foryou", "7703", "Deleted read copy"),
          insertedAt: 1_760_000_999_003,
          read: false,
        },
        {
          ...makeMappedXEntry("fx-foryou", "8801", "Split-read local copy updated"),
          insertedAt: 1_760_000_999_004,
          read: false,
        },
        {
          ...makeMappedXEntry("fx-foryou", "8802", "Existing unread copy updated"),
          insertedAt: 1_760_000_999_005,
          read: false,
        },
      ],
      cursors: { top: null, bottom: null },
      filteredPromotedCount: 0,
      fetchedAt: 1_760_000_999_999,
    })

    await FeedRefreshService.refreshFeed("fx-foryou")

    const entries = await EntryService.getEntryMany([
      buildStableXEntryId("fx-foryou", "7701"),
      buildStableXEntryId("fx-foryou", "7702"),
      buildStableXEntryId("fx-foryou", "7703"),
      forYouSplitId,
      forYouUnreadId,
    ])
    const byGuid = new Map(entries.map((entry) => [entry.guid, entry]))

    expect(byGuid.get("x:tweet:7701")).toMatchObject({
      read: true,
      insertedAt: 1_760_000_999_001,
    })
    expect(byGuid.get("x:tweet:7702")).toMatchObject({
      read: false,
      insertedAt: 1_760_000_999_002,
    })
    expect(byGuid.get("x:tweet:7703")).toMatchObject({
      read: false,
      insertedAt: 1_760_000_999_003,
    })
    expect(byGuid.get("x:tweet:8801")).toMatchObject({
      id: forYouSplitId,
      title: "Split-read local copy updated",
      read: true,
      insertedAt: originalSplitInsertedAt,
    })
    expect(byGuid.get("x:tweet:8802")).toMatchObject({
      id: forYouUnreadId,
      title: "Existing unread copy updated",
      read: false,
      insertedAt: originalUnreadInsertedAt,
    })
  })
})
