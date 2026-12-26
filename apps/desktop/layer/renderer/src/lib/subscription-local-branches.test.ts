import { FeedViewType } from "@suhui/constants"
import { SubscriptionService } from "@suhui/database/services/subscription"
import { listActions } from "@suhui/store/list/store"
import { beforeEach, describe, expect, it, vi } from "vitest"

const {
  ipcInvokeMock,
  remoteBatchUpdateMock,
  remoteCategoryDeleteMock,
  remoteCategoryUpdateMock,
  invalidateQueriesMock,
} = vi.hoisted(() => ({
  ipcInvokeMock: vi.fn(),
  remoteBatchUpdateMock: vi.fn(),
  remoteCategoryDeleteMock: vi.fn(),
  remoteCategoryUpdateMock: vi.fn(),
  invalidateQueriesMock: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@suhui/store/context", () => ({
  api: () => ({
    subscriptions: {
      batchUpdate: remoteBatchUpdateMock,
      update: vi.fn(),
    },
    categories: {
      delete: remoteCategoryDeleteMock,
      update: remoteCategoryUpdateMock,
    },
  }),
  queryClient: () => ({
    invalidateQueries: invalidateQueriesMock,
  }),
}))

vi.mock("@suhui/database/services/subscription", () => ({
  SubscriptionService: {
    patchMany: vi.fn().mockResolvedValue(undefined),
    patch: vi.fn().mockResolvedValue(undefined),
    upsertMany: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    reset: vi.fn().mockResolvedValue(undefined),
    getSubscriptionAll: vi.fn().mockResolvedValue([]),
  },
}))

import {
  subscriptionActions,
  subscriptionSyncService,
  useSubscriptionStore,
} from "@suhui/store/subscription/store"
import { useEntryStore } from "@suhui/store/entry/store"

const makeEmptySetMap = () => ({
  [FeedViewType.All]: new Set<string>(),
  [FeedViewType.Articles]: new Set<string>(),
  [FeedViewType.Audios]: new Set<string>(),
  [FeedViewType.Notifications]: new Set<string>(),
  [FeedViewType.Pictures]: new Set<string>(),
  [FeedViewType.SocialMedia]: new Set<string>(),
  [FeedViewType.Videos]: new Set<string>(),
})

const resetSubscriptionStore = () => {
  useSubscriptionStore.setState({
    data: {},
    feedIdByView: makeEmptySetMap(),
    listIdByView: makeEmptySetMap(),
    categories: makeEmptySetMap(),
    subscriptionIdSet: new Set<string>(),
    categoryOpenStateByView: {
      [FeedViewType.All]: {},
      [FeedViewType.Articles]: {},
      [FeedViewType.Audios]: {},
      [FeedViewType.Notifications]: {},
      [FeedViewType.Pictures]: {},
      [FeedViewType.SocialMedia]: {},
      [FeedViewType.Videos]: {},
    },
  })
}

const resetEntryStore = () => {
  useEntryStore.setState({
    data: {},
    entryIdByView: {
      [FeedViewType.All]: new Set<string>(),
      [FeedViewType.Articles]: new Set<string>(),
      [FeedViewType.Audios]: new Set<string>(),
      [FeedViewType.Notifications]: new Set<string>(),
      [FeedViewType.Pictures]: new Set<string>(),
      [FeedViewType.SocialMedia]: new Set<string>(),
      [FeedViewType.Videos]: new Set<string>(),
    },
    entryIdByCategory: {},
    entryIdByFeed: {},
    entryIdByInbox: {},
    entryIdByList: {},
    entryIdSet: new Set<string>(),
  })
}

describe("subscription local branches", () => {
  beforeEach(async () => {
    resetSubscriptionStore()
    resetEntryStore()

    remoteBatchUpdateMock.mockReset()
    remoteCategoryDeleteMock.mockReset()
    remoteCategoryUpdateMock.mockReset()
    invalidateQueriesMock.mockClear()

    remoteBatchUpdateMock.mockRejectedValue(new Error("should not call remote batchUpdate"))
    remoteCategoryDeleteMock.mockRejectedValue(
      new Error("should not call remote categories.delete"),
    )
    remoteCategoryUpdateMock.mockRejectedValue(
      new Error("should not call remote categories.update"),
    )

    ipcInvokeMock.mockReset()
    ipcInvokeMock.mockResolvedValue(undefined)
    ;(globalThis as any).window = {
      electron: { ipcRenderer: { invoke: ipcInvokeMock } },
    }

    await subscriptionActions.upsertManyInSession([
      {
        feedId: "feed-a",
        listId: null,
        inboxId: null,
        userId: "local_user_id",
        view: FeedViewType.Articles,
        isPrivate: false,
        hideFromTimeline: false,
        title: "Feed A",
        category: "cat-a",
        createdAt: new Date().toISOString(),
        type: "feed",
      },
    ])
  })

  it("persists lists and their subscription changes through IPC", async () => {
    const view = FeedViewType.Articles
    await listActions.upsertMany([
      { id: "l1", title: "Reading", type: "list", view, feedIds: ["feed-a"] },
    ])
    await subscriptionActions.upsertMany([
      { type: "list", listId: "l1", isPrivate: false, userId: "local", view },
    ])
    await subscriptionSyncService.changeListView({ listId: "l1", view: FeedViewType.Notifications })
    expect(ipcInvokeMock).toHaveBeenCalledTimes(3)
    expect(ipcInvokeMock).toHaveBeenNthCalledWith(1, "db.upsertLists", [
      expect.objectContaining({ id: "l1", feedIds: '["feed-a"]' }),
    ])
    expect(ipcInvokeMock).toHaveBeenNthCalledWith(2, "db.upsertSubscriptions", [
      expect.objectContaining({ id: "list/l1" }),
    ])
    expect(ipcInvokeMock).toHaveBeenNthCalledWith(
      3,
      "db.updateSubscription",
      "list/l1",
      expect.objectContaining({ view: FeedViewType.Notifications }),
    )
    expect(SubscriptionService.patch).not.toHaveBeenCalled()
    expect(SubscriptionService.upsertMany).not.toHaveBeenCalled()
  })

  it("本地模式 batchUpdateSubscription 不应请求远端", async () => {
    await expect(
      subscriptionSyncService.batchUpdateSubscription({
        feedIds: ["feed-a"],
        view: FeedViewType.Notifications,
        category: "cat-b",
      }),
    ).resolves.toBeUndefined()

    expect(remoteBatchUpdateMock).not.toHaveBeenCalled()
  })

  it("本地模式 deleteCategory 不应请求远端", async () => {
    await expect(
      subscriptionSyncService.deleteCategory({
        category: "cat-a",
        view: FeedViewType.Articles,
      }),
    ).resolves.toBeUndefined()

    expect(SubscriptionService.patchMany).not.toHaveBeenCalled()
    expect(ipcInvokeMock).toHaveBeenCalledTimes(1)
    expect(remoteCategoryDeleteMock).not.toHaveBeenCalled()
  })

  it("本地模式 renameCategory 不应请求远端", async () => {
    await expect(
      subscriptionSyncService.renameCategory({
        lastCategory: "cat-a",
        newCategory: "cat-b",
        view: FeedViewType.Articles,
      }),
    ).resolves.toBeUndefined()

    expect(SubscriptionService.patchMany).not.toHaveBeenCalled()
    expect(ipcInvokeMock).toHaveBeenCalledTimes(1)
    expect(remoteCategoryUpdateMock).not.toHaveBeenCalled()
  })

  it("编辑订阅切换视图后应触发 entries 失效刷新", async () => {
    await expect(
      subscriptionSyncService.edit({
        feedId: "feed-a",
        listId: null,
        inboxId: null,
        userId: "local_user_id",
        view: FeedViewType.SocialMedia,
        isPrivate: false,
        hideFromTimeline: false,
        title: "Feed A",
        category: "cat-a",
        createdAt: new Date().toISOString(),
        type: "feed",
      }),
    ).resolves.toBeUndefined()

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ["entries"],
    })
    expect(useSubscriptionStore.getState().feedIdByView[FeedViewType.Articles].has("feed-a")).toBe(
      false,
    )
    expect(
      useSubscriptionStore.getState().feedIdByView[FeedViewType.SocialMedia].has("feed-a"),
    ).toBe(true)
  })
})
