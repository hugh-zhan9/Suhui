import { describe, expect, it } from "vitest"

import { findDuplicateFeed, normalizeFeedUrlForDedup } from "./rss-dedup"

describe("rss dedup", () => {
  it("同一 feed url 视为重复（忽略尾斜杠）", () => {
    const duplicate = findDuplicateFeed(
      [{ id: "f1", url: "https://example.com/rss/", siteUrl: "https://example.com" }],
      "https://example.com/rss",
      null,
    )
    expect(duplicate?.id).toBe("f1")
  })

  it("同一站点 host 同目录下的标准订阅源别名视为重复", () => {
    const duplicate = findDuplicateFeed(
      [{ id: "f1", url: "https://example.com/feed.xml", siteUrl: "https://example.com" }],
      "https://example.com/rss",
      "https://example.com/posts",
    )
    expect(duplicate?.id).toBe("f1")
  })

  it("不同站点 host 不应视为重复", () => {
    const duplicate = findDuplicateFeed(
      [{ id: "f1", url: "https://example.com/feed.xml", siteUrl: "https://example.com" }],
      "https://other.example/rss",
      "https://other.example/posts",
    )
    expect(duplicate).toBeUndefined()
  })

  it("同一目标站点下的不同 rsshub:// 路由不应视为重复", () => {
    const duplicate = findDuplicateFeed(
      [
        {
          id: "f1",
          url: "rsshub://everia/category/chinese",
          siteUrl: "https://everia.club/category/chinese/",
        },
      ],
      "rsshub://everia/category/korea",
      "https://everia.club/category/korea/",
    )
    expect(duplicate).toBeUndefined()
  })

  it("同一 rsshub:// 路由（忽略尾斜杠与域名大小写）视为重复，但不同 query 参数不视为重复", () => {
    const same = findDuplicateFeed(
      [{ id: "f1", url: "rsshub://Everia/category/chinese/", siteUrl: "https://everia.club" }],
      "rsshub://everia/category/chinese",
      "https://everia.club",
    )
    expect(same?.id).toBe("f1")

    const differentQuery = findDuplicateFeed(
      [
        {
          id: "f2",
          url: "rsshub://github/trending?language=go",
          siteUrl: "https://github.com/trending",
        },
      ],
      "rsshub://github/trending?language=rust",
      "https://github.com/trending",
    )
    expect(differentQuery).toBeUndefined()
  })

  it("同一站点不同子目录/分类的订阅源不应视为重复", () => {
    const duplicate = findDuplicateFeed(
      [
        {
          id: "f1",
          url: "https://nasdaddy.com/categories/nas%E6%95%99%E7%A8%8B/index.xml",
          siteUrl: "https://nasdaddy.com/categories/nas%E6%95%99%E7%A8%8B/",
        },
      ],
      "https://nasdaddy.com/posts/index.xml",
      "https://nasdaddy.com/posts/",
    )
    expect(duplicate).toBeUndefined()
  })

  it("sitescrape 源与同站点真实订阅源不应因 siteUrl 视为重复", () => {
    const duplicate = findDuplicateFeed(
      [{ id: "f1", url: "https://example.com/rss.xml", siteUrl: "https://example.com" }],
      "sitescrape:https://example.com/news",
      "https://example.com",
    )
    expect(duplicate).toBeUndefined()
  })

  it("外部 RSSHub 实例 HTTP URL 上的不同路由不应因目标 siteUrl 视为重复", () => {
    const duplicate = findDuplicateFeed(
      [
        {
          id: "f1",
          url: "https://rsshub.example.com/everia/category/chinese",
          siteUrl: "https://everia.club/category/chinese/",
        },
      ],
      "https://rsshub.example.com/everia/category/korea",
      "https://everia.club/category/korea/",
    )
    expect(duplicate).toBeUndefined()
  })
})

describe("sitescrape 源的去重键", () => {
  it("生成结构正常的键，且不与站点真实订阅源冲突", () => {
    expect(normalizeFeedUrlForDedup("sitescrape:https://example.com/news?page=2")).toBe(
      "sitescrape:https://example.com/news",
    )
    expect(normalizeFeedUrlForDedup("sitescrape:https://example.com/news")).not.toBe(
      normalizeFeedUrlForDedup("https://example.com/news"),
    )
  })

  it("同一抓取目标的不同写法归一为同一个键", () => {
    expect(normalizeFeedUrlForDedup("sitescrape:https://example.com/news/")).toBe(
      normalizeFeedUrlForDedup("sitescrape:https://example.com/news"),
    )
  })
})

describe("x:// 源的去重键与身份隔离", () => {
  it("规范化同一 x:// 源的不同大小写与尾斜杠写法", () => {
    expect(normalizeFeedUrlForDedup("x://user/OpenAI/")).toBe("x://user/openai")
    expect(normalizeFeedUrlForDedup("x://timeline/foryou/")).toBe("x://timeline/for-you")
    expect(normalizeFeedUrlForDedup("x://timeline/following/")).toBe("x://timeline/following")
    expect(normalizeFeedUrlForDedup("x://bookmarks/")).toBe("x://bookmarks")
    expect(normalizeFeedUrlForDedup("x://list/123456/")).toBe("x://list/123456")
  })

  it("同一时间线在不同账号和未绑定订阅之间保留独立身份", () => {
    const siteUrl = "https://x.com/home"
    const existing = [{ id: "following-a", url: "x://timeline/following?account=alice", siteUrl }]
    expect(findDuplicateFeed(existing, "x://timeline/following/?account=ALICE", siteUrl)?.id).toBe(
      "following-a",
    )
    expect(
      findDuplicateFeed(existing, "x://timeline/following?account=bob", siteUrl),
    ).toBeUndefined()
    expect(findDuplicateFeed(existing, "x://timeline/following", siteUrl)).toBeUndefined()
  })

  it("不同 X 内容源即使共享相同 siteUrl 也绝不合并去重", () => {
    const existing = [
      { id: "f-following", url: "x://timeline/following", siteUrl: "https://x.com/home" },
      { id: "f-bookmarks", url: "x://bookmarks", siteUrl: "https://x.com/i/bookmarks" },
      { id: "f-user-a", url: "x://user/karpathy", siteUrl: "https://x.com/karpathy" },
      { id: "f-list-1", url: "x://list/111", siteUrl: "https://x.com/i/lists/111" },
    ]

    expect(
      findDuplicateFeed(existing, "x://timeline/for-you", "https://x.com/home"),
    ).toBeUndefined()
    expect(findDuplicateFeed(existing, "x://user/sama", "https://x.com/sama")).toBeUndefined()
    expect(findDuplicateFeed(existing, "x://list/222", "https://x.com/i/lists/222")).toBeUndefined()
  })

  it("同一 x:// 源视为重复，但绝不与 rsshub://twitter/... 或 sitescrape: 冲突", () => {
    const existing = [
      { id: "f-x", url: "x://user/karpathy", siteUrl: "https://x.com/karpathy" },
      {
        id: "f-rsshub",
        url: "rsshub://twitter/user/karpathy",
        siteUrl: "https://x.com/karpathy",
      },
    ]

    expect(findDuplicateFeed(existing, "x://user/Karpathy/", "https://x.com/karpathy")?.id).toBe(
      "f-x",
    )
    expect(
      findDuplicateFeed(
        [
          {
            id: "f-rsshub",
            url: "rsshub://twitter/user/karpathy",
            siteUrl: "https://x.com/karpathy",
          },
        ],
        "x://user/karpathy",
        "https://x.com/karpathy",
      ),
    ).toBeUndefined()
    expect(
      findDuplicateFeed(
        [{ id: "f-x", url: "x://user/karpathy", siteUrl: "https://x.com/karpathy" }],
        "sitescrape:https://x.com/karpathy",
        "https://x.com/karpathy",
      ),
    ).toBeUndefined()
  })
})
