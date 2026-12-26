import { EntryService } from "@suhui/database/services/entry"
import { vi } from "vitest"

const { waitUntilUsable, getDB } = vi.hoisted(() => ({
  waitUntilUsable: vi.fn(),
  getDB: vi.fn(),
}))

const { broadcastLocalFeedRefreshCompleted } = vi.hoisted(() => ({
  broadcastLocalFeedRefreshCompleted: vi.fn(),
}))

const { queryList, queryGetDetail } = vi.hoisted(() => ({
  queryList: vi.fn(),
  queryGetDetail: vi.fn(),
}))

const { loggerInfo, loggerWarn, loggerError } = vi.hoisted(() => ({
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}))

const { feedUpsertMany, entryUpsertMany } = vi.hoisted(() => ({
  feedUpsertMany: vi.fn(),
  entryUpsertMany: vi.fn(),
}))

vi.mock("@suhui/database/services/feed", () => ({
  FeedService: { upsertMany: feedUpsertMany },
}))

vi.mock("@suhui/database/services/entry", () => ({
  EntryService: { upsertMany: entryUpsertMany, patchMany: vi.fn() },
}))

vi.mock("electron", () => ({
  session: {
    defaultSession: {
      resolveProxy: vi.fn(),
    },
  },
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

vi.mock("~/lib/store", () => ({
  store: {
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock("~/logger", () => ({
  logger: {
    info: loggerInfo,
    warn: loggerWarn,
    error: loggerError,
    log: vi.fn(),
  },
}))

vi.mock("~/manager/db", () => ({
  DBManager: {
    runTrackedOperation: <T>(task: () => Promise<T>) => task(),
    waitUntilUsable,
    getDB,
    getDialect: vi.fn(),
  },
}))

vi.mock("~/manager/refresh-audit-log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/manager/refresh-audit-log")>()
  return {
    ...actual,
    appendRefreshAuditTrace: vi.fn((trace, level, stage, extra) =>
      actual.buildRefreshAuditEvent(trace, level, stage, extra),
    ),
  }
})

vi.mock("~/manager/local-feed-refresh-events", () => ({
  broadcastLocalFeedRefreshCompleted,
}))

vi.mock("~/application/entry/query-service", () => ({
  entryQueryService: {
    list: queryList,
    getDetail: queryGetDetail,
  },
}))

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { feedHistoryService } from "~/application/feed/history-service"
import { feedRepairService } from "~/application/feed/repair-service"
import { RemoteServerManager } from "~/remote/manager"

import { DbService } from "./db"

describe("DbService", () => {
  afterEach(() => vi.restoreAllMocks())

  beforeEach(() => {
    waitUntilUsable.mockReset()
    waitUntilUsable.mockResolvedValue(undefined)
    getDB.mockReset()
    broadcastLocalFeedRefreshCompleted.mockReset()
    queryList.mockReset()
    queryGetDetail.mockReset()
    loggerInfo.mockReset()
    loggerWarn.mockReset()
    loggerError.mockReset()
    feedUpsertMany.mockReset()
    feedUpsertMany.mockResolvedValue(undefined)
    entryUpsertMany.mockReset()
    entryUpsertMany.mockResolvedValue(undefined)
  })

  it("persists the bulk read filter before broadcasting once", async () => {
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const feedIds = ["feed-1", "feed-2"]
    const time = { insertedBefore: 500 }
    await new DbService().updateBulkReadStatus({} as any, { feedIds, read: false, time })
    expect(EntryService.patchMany).toHaveBeenCalledWith({ feedIds, entry: { read: false }, time })
    expect(EntryService.patchMany).toHaveBeenCalledBefore(broadcast)
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(
      "entries.updated",
      expect.objectContaining({
        version: 1,
        reason: "read",
        source: "desktop",
        scope: "feeds",
        feedIds,
      }),
    )
  })

  it("does not broadcast empty or rejected bulk writes", async () => {
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const service = new DbService()
    await service.updateBulkReadStatus({} as any, { feedIds: [], read: true })
    vi.mocked(EntryService.patchMany).mockRejectedValueOnce(new Error("write failed"))
    await expect(
      service.updateBulkReadStatus({} as any, { feedIds: ["feed"], read: true }),
    ).rejects.toThrow("write failed")
    expect(broadcast).not.toHaveBeenCalled()
  })

  it("broadcasts repairs that add articles or change the source URL", async () => {
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const service = new DbService()
    const oldUrl = "https://example.com/feed"
    const repair = vi.spyOn(feedRepairService, "repair")
    for (const [added, url, changed] of [
      [0, oldUrl, false],
      [0, "https://example.com/new", true],
      [1, oldUrl, true],
    ] as const) {
      broadcast.mockClear()
      repair.mockResolvedValueOnce({ feedId: "feed-1", previousUrl: oldUrl, url, added })
      await service.repairFeed({} as any, "feed-1")
      expect(broadcast).toHaveBeenCalledTimes(Number(changed))
      if (changed) {
        expect(broadcast).toHaveBeenCalledWith(
          "entries.updated",
          expect.objectContaining({ reason: "refresh", scope: "feeds", feedIds: ["feed-1"] }),
        )
      }
    }
  })

  it("broadcasts history loads only when articles are added", async () => {
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const empty = { added: 0, hasMore: false, status: "complete", scannedPages: 1 } as const
    const service = new DbService()
    vi.spyOn(feedHistoryService, "loadMore")
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ ...empty, added: 1 })
    await expect(service.loadFeedHistory({} as any, "feed-1")).resolves.toEqual(empty)
    expect(broadcast).not.toHaveBeenCalled()
    await expect(service.loadFeedHistory({} as any, "feed-1")).resolves.toMatchObject({ added: 1 })
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(
      "entries.updated",
      expect.objectContaining({ reason: "refresh", scope: "feeds", feedIds: ["feed-1"] }),
    )
  })

  it("maps db.listEntries directly and keeps deprecated getEntries bounded", async () => {
    queryList
      .mockResolvedValueOnce({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      })
      .mockResolvedValueOnce({
        items: [{ id: "entry-1", recordKind: "summary" }],
        page: { limit: 100, hasMore: false, nextCursor: null },
      })

    const service = new DbService()
    const page = await service.listEntries({} as any, { scope: { kind: "timeline" } })

    expect(queryList).toHaveBeenCalledWith({ scope: { kind: "timeline" } })
    expect(page.page.limit).toBe(20)

    await expect(service.getEntries({} as any, "feed-1")).resolves.toEqual([
      { id: "entry-1", recordKind: "summary" },
    ])
    expect(queryList).toHaveBeenLastCalledWith({
      scope: { kind: "feeds", feedIds: ["feed-1"] },
      limit: 100,
    })
  })

  it("uses the desktop-non-deleted detail visibility policy", async () => {
    queryGetDetail.mockResolvedValue({ id: "entry-1", recordKind: "detail" })

    const service = new DbService()

    await expect(service.getEntry({} as any, "entry-1")).resolves.toEqual({
      id: "entry-1",
      recordKind: "detail",
    })
    expect(queryGetDetail).toHaveBeenCalledWith("entry-1", "desktop-non-deleted")
  })

  it("should expose preview and local refresh methods", () => {
    const service = new DbService()
    expect(service.previewFeed).toBeDefined()
    expect(service.refreshLocalSubscribedFeeds).toBeDefined()
  })

  it("returns and publishes one standalone single-feed ChangeSet with feedId", async () => {
    getDB.mockReturnValue({
      query: {
        feedsTable: {
          findFirst: vi.fn().mockResolvedValue({
            id: "feed-1",
            url: "https://feed-1.example/rss.xml",
            title: "Feed One",
            description: null,
            image: null,
            siteUrl: null,
            errorAt: null,
            ownerUserId: null,
            errorMessage: null,
            subscriptionCount: null,
            updatesPerWeek: null,
            latestEntryPublishedAt: null,
            tipUserIds: null,
            updatedAt: 1,
          }),
        },
      },
    })

    const service = new DbService()
    vi.spyOn(service as any, "buildPreviewData").mockResolvedValue({
      feed: {
        id: "feed-1",
        url: "https://feed-1.example/rss.xml",
        title: "Feed One",
        updatedAt: 2,
      },
      entries: [],
    })

    const result = await service.refreshFeed({} as any, "feed-1", {
      source: "manual-single",
      traceId: "batch-single",
    })

    expect(result).toMatchObject({
      entriesCount: 0,
      batchId: "batch-single",
      changeSet: {
        batchId: "batch-single",
        reason: "refresh",
        feedIds: ["feed-1"],
        feedId: "feed-1",
        refreshed: 1,
        failed: 0,
      },
    })
    expect(broadcastLocalFeedRefreshCompleted).toHaveBeenCalledTimes(1)
    expect("changeSet" in result).toBe(true)
    if (!("changeSet" in result)) throw new Error("Expected standalone refresh ChangeSet")
    expect(broadcastLocalFeedRefreshCompleted).toHaveBeenCalledWith(result.changeSet)
  })

  it.each([1, 10, 50])("emits one completed ChangeSet for %i successful feeds", async (size) => {
    const feeds = Array.from({ length: size }, (_, index) => ({
      id: `feed-${index + 1}`,
      url: `https://feed-${index + 1}.example/rss.xml`,
      ownerUserId: null,
    }))
    getDB.mockReturnValue({
      query: {
        subscriptionsTable: {
          findMany: vi.fn().mockResolvedValue(feeds.map((feed) => ({ feedId: feed.id }))),
        },
        feedsTable: {
          findMany: vi.fn().mockResolvedValue(feeds),
        },
      },
    })

    const service = new DbService()
    vi.spyOn(service, "refreshFeed").mockResolvedValue({ entriesCount: 3 } as never)

    const result = await service.refreshLocalSubscribedFeeds({} as any, {
      source: "startup-auto",
      traceId: `batch-${size}`,
    })

    expect(result.batchId).toBe(`batch-${size}`)
    expect(result.changeSet).toMatchObject({
      batchId: `batch-${size}`,
      reason: "refresh",
      source: "startup-auto",
      scope: "feeds",
      refreshed: size,
      failed: 0,
    })
    expect(result.changeSet.feedIds).toHaveLength(size)
    expect(broadcastLocalFeedRefreshCompleted).toHaveBeenCalledTimes(1)
    expect(broadcastLocalFeedRefreshCompleted).toHaveBeenCalledWith(result.changeSet)
    expect(loggerInfo).toHaveBeenCalledWith("[PerformanceMetric]", {
      metric: "refresh_batch_event_count",
      batchId: `batch-${size}`,
      value: 1,
    })
  })

  it("scopes partial failures to unique successful feed IDs and preserves audit results", async () => {
    getDB.mockReturnValue({
      query: {
        subscriptionsTable: {
          findMany: vi
            .fn()
            .mockResolvedValue([{ feedId: "feed-1" }, { feedId: "feed-2" }, { feedId: "feed-1" }]),
        },
        feedsTable: {
          findMany: vi.fn().mockResolvedValue([
            { id: "feed-1", url: "https://feed-1.example/rss.xml", ownerUserId: null },
            { id: "feed-2", url: "https://feed-2.example/rss.xml", ownerUserId: null },
          ]),
        },
      },
    })

    const service = new DbService()
    vi.spyOn(service, "refreshFeed").mockImplementation(async (_context, feedId) => {
      if (feedId === "feed-2") throw new Error("refresh failed")
      return { entriesCount: 3 } as never
    })

    const result = await service.refreshLocalSubscribedFeeds({} as any, {
      source: "manual-batch",
      traceId: "batch-partial",
    })

    expect(result).toMatchObject({ total: 2, refreshed: 1, failed: 1 })
    expect(result.results).toEqual([
      { feedId: "feed-1", ok: true, entriesCount: 3 },
      { feedId: "feed-2", ok: false, error: "refresh failed" },
    ])
    expect(result.changeSet.feedIds).toEqual(["feed-1"])
    expect(broadcastLocalFeedRefreshCompleted).toHaveBeenCalledTimes(1)
    expect(broadcastLocalFeedRefreshCompleted).toHaveBeenCalledWith(result.changeSet)
  })

  it("redacts sensitive refresh trace fields while retaining batch diagnostics", async () => {
    const secretQuery = "query-token-secret"
    const secretTitle = "Confidential Feed Title"
    const secretConnection = "postgres://reader:password@localhost:5432/private"
    const secretSql = "SELECT content FROM entries WHERE token = 'sql-token-secret'"
    const secretPath = "/Users/private/Documents/feed.xml"
    const secretBody = "private article body"
    const secretError = "raw refresh failure detail"
    const feedUrl = `https://feeds.example/rss.xml?token=${secretQuery}`

    getDB.mockReturnValue({
      query: {
        subscriptionsTable: {
          findMany: vi.fn().mockResolvedValue([{ feedId: "feed-secret" }]),
        },
        feedsTable: {
          findMany: vi
            .fn()
            .mockResolvedValue([{ id: "feed-secret", url: feedUrl, ownerUserId: null }]),
        },
      },
    })

    const service = new DbService()
    vi.spyOn(service, "refreshFeed").mockRejectedValue(
      new Error(
        `${secretError}; title=${secretTitle}; database=${secretConnection}; sql=${secretSql}; path=${secretPath}; content=${secretBody}`,
      ),
    )

    const result = await service.refreshLocalSubscribedFeeds({} as any, {
      source: "startup-auto",
      traceId: "batch-secret",
    })

    expect(result).toMatchObject({ batchId: "batch-secret", refreshed: 0, failed: 1 })
    const refreshTraceCalls = [
      ...loggerInfo.mock.calls,
      ...loggerWarn.mock.calls,
      ...loggerError.mock.calls,
    ]
      .filter(([label]) => label === "[RefreshTrace]")
      .map(([, payload]) => payload)
    expect(refreshTraceCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          traceId: "batch-secret",
          source: "startup-auto",
          stage: "batch.feed_start",
          targetFeedId: "feed-secret",
          targetFeedUrl: "https://feeds.example/rss.xml",
        }),
        expect.objectContaining({
          traceId: "batch-secret",
          source: "startup-auto",
          stage: "batch.feed_failed",
          status: "failed",
          targetFeedId: "feed-secret",
        }),
        expect.objectContaining({
          traceId: "batch-secret",
          source: "startup-auto",
          stage: "batch.completed",
          batchId: "batch-secret",
          total: 1,
          refreshed: 0,
          failed: 1,
        }),
      ]),
    )

    const serializedCalls = JSON.stringify(refreshTraceCalls)
    for (const forbidden of [
      secretQuery,
      secretTitle,
      secretConnection,
      secretSql,
      secretPath,
      secretBody,
      secretError,
    ]) {
      expect(serializedCalls).not.toContain(forbidden)
    }
  })

  it("returns a zero-success ChangeSet without publishing an event", async () => {
    getDB.mockReturnValue({
      query: {
        subscriptionsTable: {
          findMany: vi.fn().mockResolvedValue([{ feedId: "feed-1" }]),
        },
        feedsTable: {
          findMany: vi
            .fn()
            .mockResolvedValue([
              { id: "feed-1", url: "https://feed-1.example/rss.xml", ownerUserId: null },
            ]),
        },
      },
    })

    const service = new DbService()
    vi.spyOn(service, "refreshFeed").mockRejectedValue(new Error("refresh failed"))

    const result = await service.refreshLocalSubscribedFeeds({} as any, {
      source: "interval-auto",
      traceId: "batch-zero",
    })

    expect(result).toMatchObject({ total: 1, refreshed: 0, failed: 1, batchId: "batch-zero" })
    expect(result.changeSet.feedIds).toEqual([])
    expect(broadcastLocalFeedRefreshCompleted).not.toHaveBeenCalled()
    expect(loggerInfo).toHaveBeenCalledWith("[PerformanceMetric]", {
      metric: "refresh_batch_event_count",
      batchId: "batch-zero",
      value: 0,
    })
    const metricPayload = loggerInfo.mock.calls.find(
      ([label]) => label === "[PerformanceMetric]",
    )?.[1]
    expect(JSON.stringify(metricPayload)).not.toMatch(
      /content|title|https?:|sql|connection|string|\/Users\//i,
    )
  })
})
