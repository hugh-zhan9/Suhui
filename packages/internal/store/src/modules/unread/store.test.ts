import { UnreadService } from "@suhui/database/services/unread"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { runtimeClient } from "../../runtime"
import { defaultState as defaultEntryState } from "../entry/base"
import { useEntryStore } from "../entry/store"
import type { EntryModel } from "../entry/types"
import * as feedHooks from "../feed/hooks"
import { unreadSyncService, useUnreadStore } from "./store"

function makeEntry(overrides: Partial<EntryModel> & { id: string; feedId: string }): EntryModel {
  return {
    title: `Entry ${overrides.id}`,
    url: `https://example.com/${overrides.id}`,
    content: null,
    description: null,
    guid: `guid:${overrides.id}`,
    author: null,
    authorUrl: null,
    authorAvatar: null,
    publishedAt: 1_760_000_000_000,
    insertedAt: 1_760_000_001_000,
    media: null,
    categories: null,
    attachments: null,
    extra: null,
    language: null,
    inboxHandle: null,
    readabilityContent: null,
    readabilityUpdatedAt: null,
    sources: null,
    settings: null,
    deletedAt: null,
    read: false,
    ...overrides,
  }
}

function seedEntries(entries: EntryModel[]) {
  const data = Object.fromEntries(entries.map((entry) => [entry.id, entry]))
  useEntryStore.setState({
    ...defaultEntryState,
    data,
    entryIdSet: new Set(entries.map((entry) => entry.id)),
    dirtyReadEntryIds: new Set(),
    detailLoadedEntryIds: new Set(),
    startupSnapshotEntryIds: new Set(),
  })
}

let desktopUpdateResult: undefined

beforeEach(() => {
  vi.spyOn(UnreadService, "upsertMany").mockResolvedValue()
  vi.spyOn(UnreadService, "getUnreadAll").mockRejectedValue(new Error("no db in unit test"))
  useUnreadStore.setState({ data: {} })
  useEntryStore.setState({
    ...defaultEntryState,
    data: {},
    entryIdSet: new Set(),
    dirtyReadEntryIds: new Set(),
    detailLoadedEntryIds: new Set(),
    startupSnapshotEntryIds: new Set(),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("unreadSyncService.markEntryReadStatus sibling synchronization", () => {
  it("optimistically syncs loaded cross-feed X tweet siblings, updates each feed's unread count, and settles all siblings", async () => {
    seedEntries([
      makeEntry({ id: "e-following", feedId: "feed-following", guid: "x:tweet:42", read: false }),
      makeEntry({ id: "e-foryou", feedId: "feed-foryou", guid: "x:tweet:42", read: false }),
      makeEntry({ id: "e-bookmarks", feedId: "feed-bookmarks", guid: "x:tweet:42", read: true }),
      makeEntry({ id: "e-other", feedId: "feed-other", guid: "x:tweet:99", read: false }),
    ])
    useUnreadStore.setState({
      data: {
        "feed-following": 3,
        "feed-foryou": 5,
        "feed-bookmarks": 2,
        "feed-other": 4,
      },
    })

    let resolveRequest!: () => void
    const deferred = new Promise<void>((resolve) => {
      resolveRequest = resolve
    })
    const updateSpy = vi
      .spyOn(runtimeClient.entries, "updateReadStatus")
      .mockImplementation(async () => {
        await deferred
        return desktopUpdateResult
      })
    const dirtySpy = vi.spyOn(feedHooks, "setFeedUnreadDirty").mockImplementation(() => {})

    const pending = unreadSyncService.markRead("e-following")

    // Optimistically updated before backend request finishes.
    const optimisticEntries = useEntryStore.getState()
    expect(optimisticEntries.data["e-following"]?.read).toBe(true)
    expect(optimisticEntries.data["e-foryou"]?.read).toBe(true)
    expect(optimisticEntries.data["e-bookmarks"]?.read).toBe(true)
    expect(optimisticEntries.data["e-other"]?.read).toBe(false)
    expect(optimisticEntries.dirtyReadEntryIds.has("e-following")).toBe(true)
    expect(optimisticEntries.dirtyReadEntryIds.has("e-foryou")).toBe(true)
    expect(optimisticEntries.dirtyReadEntryIds.has("e-bookmarks")).toBe(false)

    expect(useUnreadStore.getState().data).toEqual({
      "feed-following": 2,
      "feed-foryou": 4,
      "feed-bookmarks": 2,
      "feed-other": 4,
    })

    resolveRequest()
    await pending

    expect(updateSpy).toHaveBeenCalledExactlyOnceWith({
      entryIds: ["e-following"],
      read: true,
    })
    expect(useEntryStore.getState().dirtyReadEntryIds.size).toBe(0)
    expect(dirtySpy).toHaveBeenCalledWith("feed-following")
    expect(dirtySpy).toHaveBeenCalledWith("feed-foryou")
    expect(dirtySpy).not.toHaveBeenCalledWith("feed-bookmarks")
  })

  it("syncs folded cluster siblings in both forward and reverse lookup directions for read and unread", async () => {
    seedEntries([
      makeEntry({
        id: "e-rss-1",
        feedId: "feed-rss-1",
        guid: "rss-guid-1",
        read: false,
        cluster: {
          id: "cluster-1",
          representativeEntryId: "e-rss-1",
          sourceCount: 2,
          entryIds: ["e-rss-1", "e-rss-2"],
        },
      }),
      makeEntry({
        id: "e-rss-2",
        feedId: "feed-rss-2",
        guid: "rss-guid-2",
        read: false,
      }),
    ])
    useUnreadStore.setState({ data: { "feed-rss-1": 4, "feed-rss-2": 6 } })

    vi.spyOn(runtimeClient.entries, "updateReadStatus").mockResolvedValue(desktopUpdateResult)
    const dirtySpy = vi.spyOn(feedHooks, "setFeedUnreadDirty").mockImplementation(() => {})

    await unreadSyncService.markRead("e-rss-1")
    expect(useEntryStore.getState().data["e-rss-1"]?.read).toBe(true)
    expect(useEntryStore.getState().data["e-rss-2"]?.read).toBe(true)
    expect(useUnreadStore.getState().data).toEqual({ "feed-rss-1": 3, "feed-rss-2": 5 })
    expect(dirtySpy).toHaveBeenCalledWith("feed-rss-1")
    expect(dirtySpy).toHaveBeenCalledWith("feed-rss-2")

    // Reverse lookup: marking e-rss-2 unread finds e-rss-1 via e-rss-1.cluster.entryIds.
    await unreadSyncService.markUnread("e-rss-2")
    expect(useEntryStore.getState().data["e-rss-1"]?.read).toBe(false)
    expect(useEntryStore.getState().data["e-rss-2"]?.read).toBe(false)
    expect(useUnreadStore.getState().data).toEqual({ "feed-rss-1": 4, "feed-rss-2": 6 })
    expect(useEntryStore.getState().dirtyReadEntryIds.size).toBe(0)
  })

  it("rolls back all optimistic siblings and unread counts when the backend request fails", async () => {
    seedEntries([
      makeEntry({ id: "e-following", feedId: "feed-following", guid: "x:tweet:42", read: false }),
      makeEntry({ id: "e-foryou", feedId: "feed-foryou", guid: "x:tweet:42", read: false }),
    ])
    useUnreadStore.setState({ data: { "feed-following": 3, "feed-foryou": 5 } })

    vi.spyOn(runtimeClient.entries, "updateReadStatus").mockRejectedValueOnce(new Error("DB error"))
    const dirtySpy = vi.spyOn(feedHooks, "setFeedUnreadDirty").mockImplementation(() => {})

    await expect(unreadSyncService.markRead("e-following")).rejects.toThrow("DB error")

    expect(useEntryStore.getState().data["e-following"]?.read).toBe(false)
    expect(useEntryStore.getState().data["e-foryou"]?.read).toBe(false)
    expect(useEntryStore.getState().dirtyReadEntryIds.size).toBe(0)
    expect(useUnreadStore.getState().data).toEqual({ "feed-following": 3, "feed-foryou": 5 })
    expect(dirtySpy).not.toHaveBeenCalled()
  })

  it("calibrates desktop unread counts from database when unloaded cluster or X siblings may have changed", async () => {
    seedEntries([
      makeEntry({
        id: "e-following",
        feedId: "feed-following",
        guid: "x:tweet:77",
        read: false,
        cluster: {
          id: "cluster-77",
          representativeEntryId: "e-following",
          sourceCount: 2,
          entryIds: ["e-following", "e-foryou-unloaded"],
        },
      }),
    ])
    useUnreadStore.setState({ data: { "feed-following": 3, "feed-foryou": 5 } })

    vi.spyOn(runtimeClient.entries, "updateReadStatus").mockResolvedValue(desktopUpdateResult)
    const getUnreadAllSpy = vi.spyOn(UnreadService, "getUnreadAll").mockResolvedValue([
      { id: "feed-following", count: 2 },
      { id: "feed-foryou", count: 4 },
    ])

    await unreadSyncService.markRead("e-following")

    expect(getUnreadAllSpy).toHaveBeenCalledTimes(1)
    expect(useUnreadStore.getState().data).toEqual({
      "feed-following": 2,
      "feed-foryou": 4,
    })
  })

  it("marks any extra loaded entries returned by remote changeSet.entryIds", async () => {
    seedEntries([
      makeEntry({ id: "e-rss-1", feedId: "feed-rss-1", guid: "rss-1", read: false }),
      makeEntry({ id: "e-rss-2", feedId: "feed-rss-2", guid: "rss-2", read: false }),
    ])
    useUnreadStore.setState({ data: { "feed-rss-1": 2, "feed-rss-2": 2 } })

    vi.spyOn(runtimeClient.entries, "updateReadStatus").mockResolvedValue({
      ok: true,
      batchId: "batch-1",
      changeSet: {
        version: 1,
        batchId: "batch-1",
        reason: "read",
        source: "remote",
        scope: "all",
        feedIds: [],
        entryIds: ["e-rss-1", "e-rss-2"],
        completedAt: 1_760_000_002_000,
      },
    })
    const dirtySpy = vi.spyOn(feedHooks, "setFeedUnreadDirty").mockImplementation(() => {})

    await unreadSyncService.markRead("e-rss-1")

    expect(useEntryStore.getState().data["e-rss-1"]?.read).toBe(true)
    expect(useEntryStore.getState().data["e-rss-2"]?.read).toBe(true)
    expect(useEntryStore.getState().dirtyReadEntryIds.size).toBe(0)
    expect(dirtySpy).toHaveBeenCalledWith("feed-rss-1")
    expect(dirtySpy).toHaveBeenCalledWith("feed-rss-2")
  })

  it("coalesces database unread calibration across rapid consecutive X markRead calls", async () => {
    seedEntries([
      makeEntry({ id: "e-x-1", feedId: "feed-following", guid: "x:tweet:101", read: false }),
      makeEntry({ id: "e-x-2", feedId: "feed-following", guid: "x:tweet:102", read: false }),
    ])
    useUnreadStore.setState({ data: { "feed-following": 10, "feed-foryou": 5 } })

    const resolvers: Array<() => void> = []
    vi.spyOn(runtimeClient.entries, "updateReadStatus").mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        resolvers.push(resolve)
      })
      return desktopUpdateResult
    })
    const getUnreadAllSpy = vi.spyOn(UnreadService, "getUnreadAll").mockResolvedValue([
      { id: "feed-following", count: 8 },
      { id: "feed-foryou", count: 4 },
    ])

    const first = unreadSyncService.markRead("e-x-1")
    const second = unreadSyncService.markRead("e-x-2")

    // First completes while second is still in flight: no premature DB overwrite yet.
    resolvers[0]!()
    await first
    expect(getUnreadAllSpy).not.toHaveBeenCalled()
    expect(useUnreadStore.getState().data["feed-following"]).toBe(8)

    // Second completes: single coalesced DB refresh runs.
    resolvers[1]!()
    await second
    expect(getUnreadAllSpy).toHaveBeenCalledTimes(1)
    expect(useUnreadStore.getState().data).toEqual({
      "feed-following": 8,
      "feed-foryou": 4,
    })
  })
})
