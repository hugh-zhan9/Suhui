import { describe, expect, it } from "vitest"

import { collectCleanupTargets, deduplicateFeedSubscriptionsByUrl } from "./subscription"

describe("collectCleanupTargets", () => {
  it("应按订阅类型聚合并去重 feed/list/inbox 清理目标", () => {
    const result = collectCleanupTargets([
      { type: "feed", feedId: "feed-1", listId: null, inboxId: null },
      { type: "feed", feedId: "feed-1", listId: null, inboxId: null },
      { type: "list", feedId: null, listId: "list-1", inboxId: null },
      { type: "inbox", feedId: null, listId: null, inboxId: "inbox-1" },
    ])

    expect(result.feedIds).toEqual(["feed-1"])
    expect(result.listIds).toEqual(["list-1"])
    expect(result.inboxIds).toEqual(["inbox-1"])
  })

  it("应按归一化 feed url 去重重复 feed 订阅", () => {
    const result = deduplicateFeedSubscriptionsByUrl(
      [
        { id: "feed/feed-1", type: "feed", feedId: "feed-1" },
        { id: "feed/feed-2", type: "feed", feedId: "feed-2" },
        { id: "list/list-1", type: "list", listId: "list-1" },
      ] as any[],
      [
        { id: "feed-1", url: "https://blog.yasking.org/rss.xml" },
        { id: "feed-2", url: "https://blog.yasking.org/rss.xml/" },
      ] as any[],
    )

    expect(result.map((subscription) => subscription.id)).toEqual(["feed/feed-1", "list/list-1"])
  })

  it("不应将不同 X 账号的 account-scoped 时间线/书签/列表订阅误判为重复 URL，同时对同一 X 源保持去重", () => {
    const result = deduplicateFeedSubscriptionsByUrl(
      [
        { id: "feed/x-following-legacy", type: "feed", feedId: "x-following-legacy" },
        { id: "feed/x-following-acct2", type: "feed", feedId: "x-following-acct2" },
        { id: "feed/x-following-acct2-dup", type: "feed", feedId: "x-following-acct2-dup" },
        { id: "feed/x-foryou-legacy", type: "feed", feedId: "x-foryou-legacy" },
        { id: "feed/x-foryou-acct2", type: "feed", feedId: "x-foryou-acct2" },
        { id: "feed/x-bookmarks-legacy", type: "feed", feedId: "x-bookmarks-legacy" },
        { id: "feed/x-bookmarks-acct2", type: "feed", feedId: "x-bookmarks-acct2" },
        { id: "feed/x-list-acct1", type: "feed", feedId: "x-list-acct1" },
        { id: "feed/x-list-acct2", type: "feed", feedId: "x-list-acct2" },
        { id: "feed/x-user-1", type: "feed", feedId: "x-user-1" },
        { id: "feed/x-user-1-dup", type: "feed", feedId: "x-user-1-dup" },
        { id: "feed/rsshub-a", type: "feed", feedId: "rsshub-a" },
        { id: "feed/rsshub-b", type: "feed", feedId: "rsshub-b" },
        { id: "feed/web-rss", type: "feed", feedId: "web-rss" },
        { id: "feed/web-scrape", type: "feed", feedId: "web-scrape" },
      ] as any[],
      [
        { id: "x-following-legacy", url: "x://timeline/following" },
        { id: "x-following-acct2", url: "x://timeline/following?account=1221299634158460929" },
        {
          id: "x-following-acct2-dup",
          url: "x://timeline/following/?account=1221299634158460929",
        },
        { id: "x-foryou-legacy", url: "x://timeline/for-you" },
        { id: "x-foryou-acct2", url: "x://timeline/for-you?account=1221299634158460929" },
        { id: "x-bookmarks-legacy", url: "x://bookmarks" },
        { id: "x-bookmarks-acct2", url: "x://bookmarks?account=1221299634158460929" },
        { id: "x-list-acct1", url: "x://list/42?account=1450735505532989441" },
        { id: "x-list-acct2", url: "x://list/42?account=1221299634158460929" },
        { id: "x-user-1", url: "x://user/OpenAI" },
        { id: "x-user-1-dup", url: "x://user/openai/" },
        { id: "rsshub-a", url: "rsshub://telegram/channel/foo?filter=a" },
        { id: "rsshub-b", url: "rsshub://telegram/channel/foo?filter=b" },
        { id: "web-rss", url: "https://example.com/news" },
        { id: "web-scrape", url: "sitescrape:https://example.com/news?page=2" },
      ] as any[],
    )

    expect(result.map((subscription) => subscription.id)).toEqual([
      "feed/x-following-legacy",
      "feed/x-following-acct2",
      "feed/x-foryou-legacy",
      "feed/x-foryou-acct2",
      "feed/x-bookmarks-legacy",
      "feed/x-bookmarks-acct2",
      "feed/x-list-acct1",
      "feed/x-list-acct2",
      "feed/x-user-1",
      "feed/rsshub-a",
      "feed/rsshub-b",
      "feed/web-rss",
      "feed/web-scrape",
    ])
  })
})
