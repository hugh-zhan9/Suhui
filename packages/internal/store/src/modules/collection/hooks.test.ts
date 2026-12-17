import { FeedViewType } from "@suhui/constants"
import { CollectionService } from "@suhui/database/services/collection"
import { afterEach, describe, expect, it, vi } from "vitest"

import { getCollectionEntryIds } from "./hooks"
import { collectionActions, useCollectionStore } from "./store"

afterEach(() => {
  vi.restoreAllMocks()
  useCollectionStore.setState({ collections: {} })
})

describe("collection hooks", () => {
  it("drops cached collections that were removed from the database", async () => {
    collectionActions.upsertManyInSession([
      { entryId: "removed", feedId: "feed", view: FeedViewType.Articles, createdAt: "2026-12-16" },
    ])
    vi.spyOn(CollectionService, "getCollectionAll").mockResolvedValue([])
    await collectionActions.hydrate()
    expect(useCollectionStore.getState().collections).toEqual({})
  })

  it("收藏列表应返回全部收藏，不受当前 view 过滤", () => {
    const ids = getCollectionEntryIds(
      {
        "entry-1": {
          entryId: "entry-1",
          view: FeedViewType.Articles,
          createdAt: "2026-02-26T00:00:00.000Z",
        },
        "entry-2": {
          entryId: "entry-2",
          view: FeedViewType.SocialMedia,
          createdAt: "2026-02-26T01:00:00.000Z",
        },
      } as any,
      FeedViewType.Articles,
    )

    expect(ids).toEqual(["entry-2", "entry-1"])
  })
})
