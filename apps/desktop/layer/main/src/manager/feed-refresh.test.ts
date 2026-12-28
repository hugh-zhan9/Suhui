import { DatabaseSync } from "node:sqlite"

import { sqliteMigrations } from "@suhui/database/drizzle/sqlite-baseline"
import { resetRuntimeDbType, setRuntimeDbType } from "@suhui/database/schemas/runtime"
import * as schema from "@suhui/database/schemas/sqlite"
import { EntryService } from "@suhui/database/services/entry"
import { UnreadService } from "@suhui/database/services/unread"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { localReadingPipeline } from "~/application/local-reading/pipeline"
import { subscriptionApplicationService } from "~/application/subscription/service"
import { setActiveRole } from "~/application/sync/replica-config"
import { reconcileXForYouDuplicates } from "~/application/x/for-you-dedup"
import {
  buildStableXEntryId,
  X_DEFAULT_FEED_VIEW,
  xApplicationService,
} from "~/application/x/service"
import { xSessionStore } from "~/application/x/session"
import { XPollThrottledError, XVerificationRequiredError } from "~/application/x/types"
import { parseXSourceUrl } from "~/application/x/url"
import { DbService } from "~/ipc/services/db"
import { DBManager } from "~/manager/db"
import { RemoteServerManager } from "~/remote/manager"
import { getMainRuntime } from "~/runtime/registry"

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
    isReady: () => true,
    waitUntilUsable: async () => {},
    runTrackedOperation: <T>(operation: () => Promise<T>) => operation(),
  },
}))

vi.mock("~/remote/manager", () => ({
  RemoteServerManager: { broadcast: vi.fn() },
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
    if (method === "get")
      return { rows: statement.get(...(params as never[])) as unknown as unknown[] }
    return { rows: statement.all(...(params as never[])) as unknown as unknown[][] }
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
  vi.clearAllMocks()
  vi.spyOn(xSessionStore, "getAccount").mockReturnValue(null)
  vi.spyOn(getMainRuntime(), "broadcastFeedRefresh").mockImplementation(() => {})
  fetchFeedUrl.mockReset()
  for (const key of Object.keys(storeValues)) delete storeValues[key]
  raw.exec(`
    DELETE FROM collections; DELETE FROM entry_notes; DELETE FROM entry_highlights;
    DELETE FROM reading_queue; DELETE FROM unread;
    DELETE FROM entries; DELETE FROM subscriptions; DELETE FROM feeds;
  `)
})

afterEach(() => {
  setActiveRole("standalone")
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

  function xResult(url: string, feedId: string, ...tweets: string[]) {
    const descriptor = parseXSourceUrl(url)!
    return {
      descriptor,
      feed: {
        url,
        title: "X Feed",
        description: null,
        siteUrl: descriptor.webUrl,
        image: null,
        defaultView: X_DEFAULT_FEED_VIEW,
      },
      entries: tweets.map((id) => makeMappedXEntry(feedId, id, `Tweet ${id}`)),
      cursors: { top: null, bottom: null },
      filteredPromotedCount: 0,
      fetchedAt: 1_760_000_005_000,
    }
  }

  function refreshX(feedId: string, ...tweets: string[]) {
    vi.spyOn(xApplicationService, "fetchFeedEntries").mockImplementationOnce(async (url) =>
      xResult(url, feedId, ...tweets),
    )
    return FeedRefreshService.refreshFeed(feedId)
  }

  function subscribeX(url: string, ...tweets: string[]) {
    vi.spyOn(xApplicationService, "previewSource").mockImplementationOnce(async (_, options) =>
      xResult(url, options!.feedId!, ...tweets),
    )
    return subscriptionApplicationService.createSubscription({ url, view: X_DEFAULT_FEED_VIEW })
  }

  function tweetRow(feedId: string, id: string) {
    return raw
      .prepare("SELECT deleted_at FROM entries WHERE feed_id = ? AND guid = ?")
      .get(feedId, `x:tweet:${id}`)
  }

  it("filters new For You entries before upsert and the reading pipeline, including fully covered batches", async () => {
    subscribeFeed("following", "x://timeline/following?account=A")
    subscribeFeed("fy", "x://timeline/for-you?account=a")
    await refreshX("following", "101")
    const save = vi.spyOn(EntryService, "upsertMany")

    expect(await refreshX("fy", "101", "102")).toMatchObject({ entriesCount: 1 })
    expect(save.mock.calls[0]![0].map((entry) => entry.guid)).toEqual(["x:tweet:102"])
    expect(localReadingPipeline.processNewEntries).toHaveBeenLastCalledWith([
      buildStableXEntryId("fy", "102"),
    ])
    expect(tweetRow("fy", "101")).toBeUndefined()
    expect(tweetRow("fy", "102")).toMatchObject({ deleted_at: null })
    expect(await refreshX("fy", "101")).toMatchObject({ entriesCount: 0 })
    expect(save).toHaveBeenCalledTimes(1)
  })

  it("soft-deletes only unprotected For You copies and publishes the affected feed once", async () => {
    subscribeFeed("fy", "x://timeline/for-you?account=a")
    subscribeFeed("following", "x://timeline/following?account=a")
    const tweets = ["201", "202", "203", "204", "205"]
    await refreshX("fy", ...tweets)
    expect(await UnreadService.getUnreadAll()).toContainEqual({ id: "fy", count: 5 })
    raw
      .prepare("INSERT INTO collections (entry_id, feed_id, view) VALUES (?, 'fy', 1)")
      .run(buildStableXEntryId("fy", "202"))
    raw
      .prepare(
        "INSERT INTO entry_notes (id, entry_id, content, created_at, updated_at) VALUES ('note', ?, 'Keep', 1, 1)",
      )
      .run(buildStableXEntryId("fy", "203"))
    raw
      .prepare(
        "INSERT INTO entry_highlights (id, entry_id, source, quote, created_at, updated_at) VALUES ('highlight', ?, 'rss', 'Tweet 204', 1, 1)",
      )
      .run(buildStableXEntryId("fy", "204"))
    raw
      .prepare(
        "INSERT INTO reading_queue (entry_id, status, added_at, updated_at) VALUES (?, 'pending', 1, 1)",
      )
      .run(buildStableXEntryId("fy", "205"))

    await refreshX("following", ...tweets)
    expect(tweetRow("fy", "201")).toMatchObject({ deleted_at: expect.any(Number) })
    for (const id of tweets.slice(1)) expect(tweetRow("fy", id)).toMatchObject({ deleted_at: null })
    expect(raw.prepare("SELECT count FROM unread WHERE subscription_id = 'fy'").get()).toEqual({
      count: 4,
    })
    expect(getMainRuntime().broadcastFeedRefresh).toHaveBeenCalledTimes(1)
    const event = vi.mocked(getMainRuntime().broadcastFeedRefresh).mock.calls[0]![0]
    expect(event).toMatchObject({
      reason: "refresh",
      source: "main",
      scope: "feeds",
      feedIds: ["fy"],
    })
    expect(RemoteServerManager.broadcast).toHaveBeenCalledWith("entries.updated", event)
    await refreshX("fy", ...tweets)
    expect(tweetRow("fy", "201")).toMatchObject({ deleted_at: expect.any(Number) })
    expect(RemoteServerManager.broadcast).toHaveBeenCalledTimes(1)
  })

  it.each(["timeline/following", "bookmarks", "list/123"])(
    "isolates another account's %s but lets public users cover either account",
    async (path) => {
      subscribeFeed("fy", "x://timeline/for-you?account=a")
      subscribeFeed("private", `x://${path}?account=b`)
      subscribeFeed("public", "x://user/karpathy")
      await refreshX("private", "301")
      await refreshX("fy", "301", "302")
      await refreshX("private", "302")
      for (const id of ["301", "302"])
        expect(tweetRow("fy", id)).toMatchObject({ deleted_at: null })
      await refreshX("public", "301", "303")
      expect(tweetRow("fy", "301")).toMatchObject({ deleted_at: expect.any(Number) })
      await refreshX("fy", "303")
      expect(tweetRow("fy", "303")).toBeUndefined()
      expect(tweetRow("fy", "302")).toMatchObject({ deleted_at: null })
    },
  )

  it("filters new and repeated For You subscriptions and reconciles new and reactivated X sources", async () => {
    const url = "x://timeline/for-you?account=a"
    const list = "x://list/12?account=a"
    await subscribeX("x://bookmarks?account=a", "401")
    const created = await subscribeX(url, "401", "402")
    const id = created.feed!.id
    expect(created.entries.map((entry) => entry.guid)).toEqual(["x:tweet:402"])
    expect(localReadingPipeline.processNewEntries).toHaveBeenLastCalledWith([
      buildStableXEntryId(id, "402"),
    ])
    const repeated = await subscribeX(url, "401", "402", "403")
    expect(repeated.entries.map((entry) => entry.guid).sort()).toEqual([
      "x:tweet:402",
      "x:tweet:403",
    ])
    expect(localReadingPipeline.processNewEntries).toHaveBeenLastCalledWith([
      repeated.entries.find((entry) => entry.guid === "x:tweet:403")!.id,
    ])
    expect(tweetRow(id, "401")).toBeUndefined()
    const added = await subscribeX(list, "402")
    expect(tweetRow(id, "402")).toMatchObject({ deleted_at: expect.any(Number) })
    raw.prepare("UPDATE subscriptions SET deleted_at = 1 WHERE feed_id = ?").run(added.feed!.id)
    await subscribeX(list, "403")
    expect(tweetRow(id, "403")).toMatchObject({ deleted_at: expect.any(Number) })
  })

  it("sweeps legacy aliases once, ignoring inactive sources, deleted copies, and other accounts", async () => {
    vi.mocked(xSessionStore.getAccount).mockImplementation((accountId?: string | null) =>
      !accountId || accountId.toLowerCase() === "a"
        ? {
            connected: true,
            status: "connected",
            accountId: "A",
            isPrimary: true,
            lastError: null,
            updatedAt: 1_760_000_000_000,
            rateLimitResetAt: null,
          }
        : null,
    )
    subscribeFeed("legacy", "x://timeline/for-you")
    subscribeFeed("scoped", "x://timeline/for-you?account=a")
    subscribeFeed("following", "x://timeline/following")
    subscribeFeed("other", "x://timeline/for-you?account=b")
    subscribeFeed("inactive", "x://bookmarks?account=a")
    subscribeFeed("removed", "x://list/321?account=a")
    raw.exec(
      "UPDATE subscriptions SET deleted_at = 1 WHERE feed_id = 'inactive'; UPDATE feeds SET deleted_at = 1 WHERE id = 'removed'",
    )
    await EntryService.upsertMany([
      ...["501", "502", "503", "504", "505", "506"].map((id) =>
        makeMappedXEntry("scoped", id, "Tweet"),
      ),
      makeMappedXEntry("other", "501", "Tweet"),
      makeMappedXEntry("following", "501", "Tweet"),
      makeMappedXEntry("legacy", "502", "Tweet"),
      makeMappedXEntry("inactive", "503", "Tweet"),
      makeMappedXEntry("removed", "504", "Tweet"),
      { ...makeMappedXEntry("following", "505", "Tweet"), deletedAt: 1_760_000_000_000 },
    ])
    raw
      .prepare("INSERT INTO collections (entry_id, view, deleted_at) VALUES (?, 1, 1)")
      .run(buildStableXEntryId("scoped", "501"))
    raw
      .prepare("INSERT INTO collections (entry_id, view) VALUES (?, 1)")
      .run(buildStableXEntryId("scoped", "502"))

    setActiveRole("replica")
    expect(await reconcileXForYouDuplicates()).toEqual({ removedEntryIds: [] })
    setActiveRole("standalone")
    vi.spyOn(DBManager, "isReady").mockReturnValueOnce(false)
    expect(await reconcileXForYouDuplicates()).toEqual({ removedEntryIds: [] })
    const result = await reconcileXForYouDuplicates()
    expect(result.removedEntryIds.sort()).toEqual(
      [buildStableXEntryId("scoped", "501"), buildStableXEntryId("legacy", "502")].sort(),
    )
    expect(tweetRow("other", "501")).toMatchObject({ deleted_at: null })
    for (const id of ["502", "503", "504", "505", "506"])
      expect(tweetRow("scoped", id)).toMatchObject({ deleted_at: null })
    expect(await reconcileXForYouDuplicates()).toEqual({ removedEntryIds: [] })
    await refreshX("legacy", "506")
    expect(tweetRow("legacy", "506")).toBeUndefined()
  })

  it("reconciles only incoming tweets on For You refresh without an extra broadcast", async () => {
    subscribeFeed("fy", "x://timeline/for-you")
    subscribeFeed("following", "x://timeline/following")
    await EntryService.upsertMany(
      ["601", "602"].flatMap((id) => [
        makeMappedXEntry("fy", id, "Old"),
        makeMappedXEntry("following", id, "Tweet"),
      ]),
    )
    await refreshX("fy", "601")
    expect(tweetRow("fy", "601")).toMatchObject({ deleted_at: expect.any(Number) })
    expect(tweetRow("fy", "602")).toMatchObject({ deleted_at: null })
    expect(raw.prepare("SELECT count FROM unread WHERE subscription_id = 'fy'").get()).toEqual({
      count: 1,
    })
    expect(getMainRuntime().broadcastFeedRefresh).not.toHaveBeenCalled()
    expect(RemoteServerManager.broadcast).not.toHaveBeenCalled()
  })

  it("chunks cleanup beyond 500 tweets and preserves one unprotected copy across For You aliases", async () => {
    subscribeFeed("first", "x://timeline/for-you")
    subscribeFeed("second", "x://timeline/for-you?account=a")
    vi.mocked(xSessionStore.getAccount).mockReturnValue({
      connected: true,
      status: "connected",
      accountId: "a",
      isPrimary: true,
      lastError: null,
      updatedAt: 1_760_000_000_000,
      rateLimitResetAt: null,
    })
    const tweets = Array.from({ length: 501 }, (_, i) => String(i + 1))
    const guids = tweets.map((id) => `x:tweet:${id}`)
    for (const feed of ["first", "second"]) {
      await EntryService.upsertMany(tweets.map((id) => makeMappedXEntry(feed, id, "Tweet")))
    }
    const remove = vi.spyOn(EntryService, "deleteMany")
    const result = await reconcileXForYouDuplicates({ guids, broadcast: true })
    expect(result.removedEntryIds).toHaveLength(501)
    expect(remove.mock.calls.map(([ids]) => ids.length)).toEqual([500, 1])
    expect(
      raw.prepare("SELECT count(DISTINCT guid) AS n FROM entries WHERE deleted_at IS NULL").get(),
    ).toEqual({ n: 501 })
    expect(RemoteServerManager.broadcast).toHaveBeenCalledTimes(1)
    expect(await reconcileXForYouDuplicates()).toEqual({ removedEntryIds: [] })
  })

  it("propagates read state from removed For You copy to surviving sibling and resolves account aliases", async () => {
    vi.mocked(xSessionStore.getAccount).mockImplementation((accountId?: string | null) => {
      if (!accountId || accountId === "temp_a" || accountId.toLowerCase() === "a") {
        return {
          connected: true,
          status: "connected",
          accountId: "A",
          isPrimary: true,
          lastError: null,
          updatedAt: 1_760_000_000_000,
          rateLimitResetAt: null,
        }
      }
      return null
    })
    subscribeFeed("fy", "x://timeline/for-you?account=temp_a")
    subscribeFeed("following", "x://timeline/following?account=A")
    await EntryService.upsertMany([
      { ...makeMappedXEntry("fy", "901", "Already read in For You"), read: true },
      { ...makeMappedXEntry("following", "901", "Unread copy in Following"), read: false },
    ])

    const result = await reconcileXForYouDuplicates({ broadcast: true })
    expect(result.removedEntryIds).toEqual([buildStableXEntryId("fy", "901")])
    expect(tweetRow("fy", "901")).toMatchObject({ deleted_at: expect.any(Number) })
    const [surviving] = await EntryService.getEntryMany([buildStableXEntryId("following", "901")])
    expect(surviving?.read).toBe(true)
    expect(
      raw.prepare("SELECT count FROM unread WHERE subscription_id = 'following'").get(),
    ).toEqual({ count: 0 })
  })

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
    subscribeFeed("fx-bookmarks", "x://bookmarks", "X · Bookmarks")
    subscribeFeed("fx-lists", "x://list/77", "X · Lists")

    const originalSplitInsertedAt = 1_700_000_111_000
    const originalUnreadInsertedAt = 1_700_000_222_000
    const bookmarkSplitId = buildStableXEntryId("fx-bookmarks", "8801")
    const bookmarkUnreadId = buildStableXEntryId("fx-bookmarks", "8802")

    // Seed:
    // - 7701 is already read in Following (not yet in Bookmarks)
    // - 7702 is unread in Following (not yet in Bookmarks)
    // - 7703 is read ONLY in a soft-deleted row in Lists (should NOT mark Bookmarks read)
    // - 8801 is already read in Following AND already stored as unread (split-read) in Bookmarks
    // - 8802 is already stored as unread in Bookmarks with an earlier insertedAt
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
        ...makeMappedXEntry("fx-bookmarks", "8801", "Split-read local copy"),
        id: bookmarkSplitId,
        read: false,
        insertedAt: originalSplitInsertedAt,
      },
      {
        ...makeMappedXEntry("fx-bookmarks", "8802", "Existing unread copy"),
        id: bookmarkUnreadId,
        read: false,
        insertedAt: originalUnreadInsertedAt,
      },
    ] as any)

    vi.spyOn(xApplicationService, "fetchFeedEntries").mockResolvedValueOnce({
      descriptor: parseXSourceUrl("x://bookmarks")!,
      feed: {
        url: "x://bookmarks",
        title: "X · Bookmarks",
        description: null,
        siteUrl: "https://x.com/home",
        image: null,
        defaultView: X_DEFAULT_FEED_VIEW,
      },
      entries: [
        {
          ...makeMappedXEntry("fx-bookmarks", "7701", "Read in Following"),
          insertedAt: 1_760_000_999_001,
          read: false,
        },
        {
          ...makeMappedXEntry("fx-bookmarks", "7702", "Unread in Following"),
          insertedAt: 1_760_000_999_002,
          read: false,
        },
        {
          ...makeMappedXEntry("fx-bookmarks", "7703", "Deleted read copy"),
          insertedAt: 1_760_000_999_003,
          read: false,
        },
        {
          ...makeMappedXEntry("fx-bookmarks", "8801", "Split-read local copy updated"),
          insertedAt: 1_760_000_999_004,
          read: false,
        },
        {
          ...makeMappedXEntry("fx-bookmarks", "8802", "Existing unread copy updated"),
          insertedAt: 1_760_000_999_005,
          read: false,
        },
      ],
      cursors: { top: null, bottom: null },
      filteredPromotedCount: 0,
      fetchedAt: 1_760_000_999_999,
    })

    await FeedRefreshService.refreshFeed("fx-bookmarks")

    const entries = await EntryService.getEntryMany([
      buildStableXEntryId("fx-bookmarks", "7701"),
      buildStableXEntryId("fx-bookmarks", "7702"),
      buildStableXEntryId("fx-bookmarks", "7703"),
      bookmarkSplitId,
      bookmarkUnreadId,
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
      id: bookmarkSplitId,
      title: "Split-read local copy updated",
      read: true,
      insertedAt: originalSplitInsertedAt,
    })
    expect(byGuid.get("x:tweet:8802")).toMatchObject({
      id: bookmarkUnreadId,
      title: "Existing unread copy updated",
      read: false,
      insertedAt: originalUnreadInsertedAt,
    })
  })
})
