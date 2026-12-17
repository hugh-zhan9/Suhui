import { EntryService } from "@suhui/database/services/entry"
import { UnreadService } from "@suhui/database/services/unread"
import { afterEach, describe, expect, it, vi } from "vitest"

import { entryChangeInvalidationCoordinator } from "../entry/change-invalidation"
import { unreadActions, unreadSyncService, useUnreadStore } from "./store"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useUnreadStore.setState({ data: {} })
})
describe("database unread calibration", () => {
  it.each([true, false])("notifies Electron after persisting bulk read=%s", async (read) => {
    const patch = vi.spyOn(EntryService, "patchMany").mockResolvedValue()
    const invoke = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("window", { electron: { ipcRenderer: { invoke } } })
    vi.spyOn(UnreadService, "upsertMany").mockResolvedValue()
    vi.spyOn(UnreadService, "getUnreadAll").mockResolvedValue([])
    vi.spyOn(entryChangeInvalidationCoordinator, "handle").mockResolvedValue("handled")

    if (read) {
      await unreadSyncService.markFeedAsRead("feed", { startTime: 10, endTime: 20 })
    } else {
      await unreadSyncService.markFeedAsUnread("feed")
    }
    expect(patch).toHaveBeenCalledWith({
      feedIds: ["feed"],
      entry: { read },
      time: read ? { startTime: 10, endTime: 20 } : undefined,
    })
    expect(invoke).toHaveBeenCalledExactlyOnceWith("db.notifyBulkReadChanged", ["feed"])
    expect(patch.mock.invocationCallOrder[0]).toBeLessThan(invoke.mock.invocationCallOrder[0]!)
  })

  it("replaces cached counts, including a source becoming fully read or unsubscribed", async () => {
    useUnreadStore.setState({ data: { feed: 99, removed: 80 } })
    vi.spyOn(UnreadService, "getUnreadAll").mockResolvedValue([
      { id: "feed", count: 0 },
      { id: "unopened", count: 37 },
    ])
    await unreadActions.refreshFromDatabase()
    expect(useUnreadStore.getState().data).toEqual({ feed: 0, unopened: 37 })
  })
  it("keeps an optimistic read change made while the query is in flight", async () => {
    useUnreadStore.setState({ data: { feed: 10 } })
    let complete!: (rows: { id: string; count: number }[]) => void
    vi.spyOn(UnreadService, "getUnreadAll").mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve
        }),
    )
    const refresh = unreadActions.refreshFromDatabase()
    unreadActions.upsertManyInSession([{ id: "feed", count: 9 }])
    complete([
      { id: "feed", count: 10 },
      { id: "unopened", count: 37 },
    ])
    await refresh
    expect(useUnreadStore.getState().data).toEqual({ feed: 9, unopened: 37 })
  })
})
