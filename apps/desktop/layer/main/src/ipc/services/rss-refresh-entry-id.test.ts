import { describe, expect, it } from "vitest"

import {
  buildEntryIdentityKey,
  buildEntryTitlePublishedKey,
  buildExistingEntryReuseIndex,
  buildStableLocalEntryId,
  resolveExistingEntryIdForRefresh,
} from "./rss-refresh"

describe("buildStableLocalEntryId", () => {
  it("同一 feed + guid 生成稳定且一致的 id", () => {
    const a = buildStableLocalEntryId({
      feedId: "feed_1",
      guid: "https://example.com/post/1",
      url: null,
      title: "Post 1",
      publishedAt: 1730000000000,
    })
    const b = buildStableLocalEntryId({
      feedId: "feed_1",
      guid: "https://example.com/post/1",
      url: null,
      title: "Post 1",
      publishedAt: 1730000000000,
    })

    expect(a).toBe(b)
  })

  it("不同 feed 上相同 guid 不应冲突", () => {
    const a = buildStableLocalEntryId({
      feedId: "feed_1",
      guid: "same-guid",
      url: null,
      title: "Post",
      publishedAt: 1730000000000,
    })
    const b = buildStableLocalEntryId({
      feedId: "feed_2",
      guid: "same-guid",
      url: null,
      title: "Post",
      publishedAt: 1730000000000,
    })

    expect(a).not.toBe(b)
  })
})

describe("buildEntryIdentityKey", () => {
  it("优先使用 guid 作为身份键，支持刷新时复用既有条目状态", () => {
    const key = buildEntryIdentityKey({
      guid: "https://example.com/post/1",
      url: "https://example.com/alt",
      title: "Post 1",
      publishedAt: 1730000000000,
    })
    expect(key).toBe("guid:https://example.com/post/1")
  })
})

describe("buildEntryTitlePublishedKey", () => {
  it("仅在标题和发布时间都有效时生成回退键", () => {
    expect(
      buildEntryTitlePublishedKey({
        title: "  同一篇文章  ",
        publishedAt: 1730000000000,
      }),
    ).toBe("tp:同一篇文章|1730000000000")

    expect(
      buildEntryTitlePublishedKey({
        title: "同一篇文章",
        publishedAt: new Date(1730000000000).toISOString(),
      }),
    ).toBe("tp:同一篇文章|1730000000000")

    expect(
      buildEntryTitlePublishedKey({
        title: "同一篇文章",
        publishedAt: 0,
      }),
    ).toBeNull()
  })
})

describe("resolveExistingEntryIdForRefresh", () => {
  it("URL 形式的 guid 仅差末尾斜杠或 hash 时，应复用既有条目并保留已读状态", () => {
    const reuseIndex = buildExistingEntryReuseIndex([
      {
        id: "entry_with_slash",
        guid: "https://www.echovic.com/blog/when-code-is-no-longer-the-bottleneck/",
        url: "https://www.echovic.com/blog/when-code-is-no-longer-the-bottleneck/",
        title: "当代码不再是瓶颈",
        publishedAt: 1787788800000,
        insertedAt: 10,
        read: true,
      },
    ])

    expect(
      resolveExistingEntryIdForRefresh(reuseIndex, {
        guid: "https://www.echovic.com/blog/when-code-is-no-longer-the-bottleneck",
        url: "https://www.echovic.com/blog/when-code-is-no-longer-the-bottleneck#top",
        title: "&#x5f53;&#x4ee3;&#x7801;&#x4e0d;&#x518d;&#x662f;&#x74f6;&#x9888;",
        publishedAt: 1787788800000,
      }),
    ).toBe("entry_with_slash")
    expect(reuseIndex.readById.get("entry_with_slash")).toBe(true)
  })
  it("guid/url 改变但标题与发布时间相同时，复用较新的既有条目", () => {
    const reuseIndex = buildExistingEntryReuseIndex([
      {
        id: "entry_old",
        guid: "https://example.com/old-slug",
        url: "https://example.com/old-slug",
        title: "同一篇文章",
        publishedAt: 1730000000000,
        insertedAt: 10,
        read: false,
      },
      {
        id: "entry_new",
        guid: "https://example.com/new-slug",
        url: "https://example.com/new-slug",
        title: "同一篇文章",
        publishedAt: 1730000000000,
        insertedAt: 20,
        read: true,
      },
    ])

    expect(
      resolveExistingEntryIdForRefresh(reuseIndex, {
        guid: "https://example.com/final-slug",
        url: "https://example.com/final-slug",
        title: "同一篇文章",
        publishedAt: 1730000000000,
      }),
    ).toBe("entry_new")
    expect(reuseIndex.readById.get("entry_new")).toBe(true)
  })

  it("命中原始 guid 时优先复用精确身份键，不回退到标题时间匹配", () => {
    const reuseIndex = buildExistingEntryReuseIndex([
      {
        id: "entry_exact",
        guid: "https://example.com/post",
        url: "https://example.com/post",
        title: "同一篇文章",
        publishedAt: 1730000000000,
        insertedAt: 10,
        read: false,
      },
      {
        id: "entry_newer_same_title",
        guid: "https://example.com/post-renamed",
        url: "https://example.com/post-renamed",
        title: "同一篇文章",
        publishedAt: 1730000000000,
        insertedAt: 20,
        read: true,
      },
    ])

    expect(
      resolveExistingEntryIdForRefresh(reuseIndex, {
        guid: "https://example.com/post",
        url: "https://example.com/post",
        title: "同一篇文章",
        publishedAt: 1730000000000,
      }),
    ).toBe("entry_exact")
  })
})

describe("history URL identity", () => {
  it("reuses a historical ID when RSS supplies a different GUID, preserving read state", () => {
    const index = buildExistingEntryReuseIndex([
      {
        id: "local_history_example",
        url: "https://blog.test/old/",
        guid: "https://blog.test/old",
        title: "Old title",
        publishedAt: 1,
        read: true,
      },
    ])
    expect(
      resolveExistingEntryIdForRefresh(index, {
        guid: "rss-new-guid",
        url: "https://blog.test/old/#top",
        title: "Updated title",
        publishedAt: 2,
      }),
    ).toBe("local_history_example")
    expect(index.readById.get("local_history_example")).toBe(true)
  })
  it("does not merge ordinary RSS entries with distinct GUIDs at the same permalink", () => {
    const index = buildExistingEntryReuseIndex([
      {
        id: "local_entry_1",
        url: "https://blog.test/live/",
        guid: "rss-guid-1",
        title: "Update 1",
        publishedAt: 1,
      },
    ])
    expect(
      resolveExistingEntryIdForRefresh(index, {
        guid: "rss-guid-2",
        url: "https://blog.test/live/",
        title: "Update 2",
        publishedAt: 2,
      }),
    ).toBeNull()
  })
})
