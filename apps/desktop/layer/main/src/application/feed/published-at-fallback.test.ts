import { describe, expect, it, vi } from "vitest"

import {
  fetchArticlePageDates,
  findSuspiciousTimestampClusterIds,
  isSameSiteArticleUrl,
  mergeEntryPageDateExtra,
  reconcileFeedPublishedAtDates,
  resolveCorrectedPublishedAt,
  resolveRefreshEntryPublishedAt,
} from "./published-at-fallback"

const NOW = Date.parse("2026-12-19T02:45:00.000Z")
const YIHONG_PUBLISHED = Date.parse("2020-01-19T12:17:21.000Z")
const YIHONG_MODIFIED = Date.parse("2026-12-17T09:18:34.000Z")
const NAIBA_PUBLISHED = Date.parse("2026-02-20T03:07:01.000Z")
const NAIBA_MODIFIED = Date.parse("2026-09-27T06:57:43.000Z")

describe("isSameSiteArticleUrl", () => {
  it("matches feed siteUrl or feedUrl host ignoring www", () => {
    expect(
      isSameSiteArticleUrl({
        articleUrl: "https://blog.yihong0618.me/posts/issue-102/",
        feedSiteUrl: "https://blog.yihong0618.me/",
        feedUrl: "https://blog.yihong0618.me/rss.xml",
      }),
    ).toBe(true)
    expect(
      isSameSiteArticleUrl({
        articleUrl: "https://www.example.com/posts/1",
        feedSiteUrl: "https://example.com/",
        feedUrl: "https://feeds.feedburner.com/example",
      }),
    ).toBe(true)
  })

  it("rejects third-party external links from link-blogs and aggregators", () => {
    expect(
      isSameSiteArticleUrl({
        articleUrl: "https://old-blog.example/2018/post",
        feedSiteUrl: "https://news.ycombinator.com/",
        feedUrl: "https://news.ycombinator.com/rss",
      }),
    ).toBe(false)
  })
})

describe("resolveCorrectedPublishedAt", () => {
  it("corrects when page modified_time matches RSS pubDate (yihong0618 & naiba cases)", () => {
    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: YIHONG_MODIFIED,
        pageDate: {
          publishedAt: YIHONG_PUBLISHED,
          modifiedAt: YIHONG_MODIFIED,
          precision: "timestamp",
          modifiedPrecision: "timestamp",
        },
        sameSite: true,
        now: NOW,
      }),
    ).toEqual({
      publishedAt: YIHONG_PUBLISHED,
      reason: "rss-matches-modified-time",
    })

    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: NAIBA_MODIFIED,
        pageDate: {
          publishedAt: NAIBA_PUBLISHED,
          modifiedAt: NAIBA_MODIFIED,
          precision: "timestamp",
          modifiedPrecision: "timestamp",
        },
        sameSite: true,
        now: NOW,
      }),
    ).toEqual({
      publishedAt: NAIBA_PUBLISHED,
      reason: "rss-matches-modified-time",
    })
  })

  it("does not backdate external aggregator links without modified_time corroboration", () => {
    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: Date.parse("2026-12-18T10:00:00Z"),
        pageDate: {
          publishedAt: Date.parse("2018-05-01T00:00:00Z"),
          modifiedAt: null,
          precision: "timestamp",
        },
        sameSite: false,
        now: NOW,
      }),
    ).toBeNull()

    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: 0,
        pageDate: {
          publishedAt: Date.parse("2018-05-01T00:00:00Z"),
          modifiedAt: null,
          precision: "timestamp",
        },
        sameSite: false,
        now: NOW,
      }),
    ).toBeNull()
  })

  it("fills missing RSS date for same-site articles and respects 48h timezone buffer", () => {
    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: 0,
        pageDate: {
          publishedAt: Date.UTC(2025, 4, 20),
          modifiedAt: null,
          precision: "date",
        },
        sameSite: true,
        now: NOW,
      }),
    ).toEqual({
      publishedAt: Date.UTC(2025, 4, 20),
      reason: "missing-rss-date",
    })

    // 14h difference from date-only rounding must NOT override an exact RSS timestamp.
    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: Date.parse("2026-05-21T14:00:00Z"),
        pageDate: {
          publishedAt: Date.UTC(2026, 4, 21),
          modifiedAt: Date.UTC(2026, 4, 21),
          precision: "date",
          modifiedPrecision: "date",
        },
        sameSite: true,
        now: NOW,
      }),
    ).toBeNull()

    // >= 48h earlier on same-site is safe even at date-only precision.
    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: Date.parse("2026-12-17T09:18:34Z"),
        pageDate: {
          publishedAt: Date.UTC(2020, 0, 19),
          modifiedAt: null,
          precision: "date",
        },
        sameSite: true,
        now: NOW,
      }),
    ).toEqual({
      publishedAt: Date.UTC(2020, 0, 19),
      reason: "page-published-much-earlier",
    })
  })

  it("never moves valid RSS publishedAt forward or accepts future page timestamps", () => {
    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: YIHONG_PUBLISHED,
        pageDate: {
          publishedAt: YIHONG_MODIFIED,
          modifiedAt: null,
          precision: "timestamp",
        },
        sameSite: true,
        now: NOW,
      }),
    ).toBeNull()

    expect(
      resolveCorrectedPublishedAt({
        rssPublishedAt: 0,
        pageDate: {
          publishedAt: NOW + 7 * 24 * 60 * 60 * 1000,
          modifiedAt: null,
          precision: "timestamp",
        },
        sameSite: true,
        now: NOW,
      }),
    ).toBeNull()
  })
})

describe("mergeEntryPageDateExtra & resolveRefreshEntryPublishedAt", () => {
  it("preserves existing extra keys, enforces readability > probe precedence, and keeps corrected across re-readability", () => {
    const first = mergeEntryPageDateExtra({
      existingExtra: { title_keyword: "vscode" },
      incoming: {
        publishedAt: YIHONG_PUBLISHED,
        modifiedAt: YIHONG_MODIFIED,
        precision: "timestamp",
        modifiedPrecision: "timestamp",
        source: "readability",
      },
      rssPublishedAt: YIHONG_MODIFIED,
      sameSite: true,
      now: NOW,
    })
    expect(first.correction?.publishedAt).toBe(YIHONG_PUBLISHED)
    expect(first.extra.title_keyword).toBe("vscode")
    expect(first.extra.pageDate?.corrected).toBe(true)

    // A later probe finding nothing must not downgrade readability metadata.
    const afterProbe = mergeEntryPageDateExtra({
      existingExtra: first.extra,
      incoming: {
        publishedAt: null,
        modifiedAt: null,
        source: "probe",
      },
      rssPublishedAt: YIHONG_MODIFIED,
      sameSite: true,
      now: NOW + 1000,
    })
    expect(afterProbe.extra.pageDate?.source).toBe("readability")
    expect(afterProbe.extra.pageDate?.publishedAt).toBe(YIHONG_PUBLISHED)

    // Re-running readability when DB publishedAt is already corrected keeps corrected=true.
    const afterReReadability = mergeEntryPageDateExtra({
      existingExtra: first.extra,
      incoming: {
        publishedAt: YIHONG_PUBLISHED,
        modifiedAt: YIHONG_MODIFIED,
        precision: "timestamp",
        modifiedPrecision: "timestamp",
        source: "readability",
      },
      rssPublishedAt: YIHONG_PUBLISHED,
      sameSite: true,
      now: NOW + 2000,
    })
    expect(afterReReadability.extra.pageDate?.corrected).toBe(true)
    expect(afterReReadability.extra.pageDate?.reason).toBe("rss-matches-modified-time")
  })

  it("protects stored page date on refresh even when modified_time bumps again and promotes corrected=true", () => {
    const previouslyUnmodifiedExtra = {
      pageDate: {
        publishedAt: YIHONG_PUBLISHED,
        modifiedAt: YIHONG_PUBLISHED,
        precision: "timestamp" as const,
        modifiedPrecision: "timestamp" as const,
        source: "probe" as const,
        checkedAt: NOW - 10_000,
        corrected: false,
      },
    }
    const bumped = resolveRefreshEntryPublishedAt({
      existingPublishedAt: YIHONG_PUBLISHED,
      existingExtra: previouslyUnmodifiedExtra,
      incomingRssPublishedAt: Date.parse("2026-12-20T01:00:00Z"),
      sameSite: true,
      now: NOW,
    })
    expect(bumped.publishedAt).toBe(YIHONG_PUBLISHED)
    expect(bumped.promotedCorrectionExtra?.pageDate?.corrected).toBe(true)
  })
})

describe("findSuspiciousTimestampClusterIds", () => {
  it("flags 3+ non-round-hour timestamps within 60s and ignores round-hour midnight timestamps", () => {
    const clustered = findSuspiciousTimestampClusterIds([
      { id: "a", rssPublishedAt: Date.parse("2026-12-17T09:18:34Z") },
      { id: "b", rssPublishedAt: Date.parse("2026-12-17T09:18:33Z") },
      { id: "c", rssPublishedAt: Date.parse("2026-12-17T09:18:26Z") },
      { id: "d", rssPublishedAt: Date.parse("2026-12-17T15:07:16Z") },
    ])
    expect([...clustered].sort()).toEqual(["a", "b", "c"])

    // China local midnight (16:00:00Z) posts on same day are excluded.
    const roundHours = findSuspiciousTimestampClusterIds([
      { id: "m1", rssPublishedAt: Date.parse("2026-12-17T16:00:00Z") },
      { id: "m2", rssPublishedAt: Date.parse("2026-12-17T16:00:00Z") },
      { id: "m3", rssPublishedAt: Date.parse("2026-12-17T16:00:00Z") },
    ])
    expect(roundHours.size).toBe(0)
  })
})

describe("reconcileFeedPublishedAtDates", () => {
  const feed = { url: "https://blog.yihong0618.me/rss.xml", siteUrl: "https://blog.yihong0618.me/" }

  it("makes 0 requests for a normal non-clustered feed", async () => {
    const fetchPageDates = vi.fn()
    const patchEntry = vi.fn()
    const result = await reconcileFeedPublishedAtDates({
      feed,
      entries: [
        {
          id: "e1",
          url: "https://blog.yihong0618.me/posts/1/",
          rssPublishedAt: Date.parse("2026-12-18T10:00:01Z"),
        },
        {
          id: "e2",
          url: "https://blog.yihong0618.me/posts/2/",
          rssPublishedAt: Date.parse("2026-12-15T08:12:03Z"),
        },
        {
          id: "e3",
          url: "https://blog.yihong0618.me/posts/3/",
          rssPublishedAt: Date.parse("2026-12-10T05:30:11Z"),
        },
      ],
      existingById: new Map(),
      budgetMs: 8_000,
      now: NOW,
      fetchPageDates,
      patchEntry,
    })
    expect(result).toEqual({ probed: 0, corrected: 0, correctedById: new Map() })
    expect(fetchPageDates).not.toHaveBeenCalled()
  })

  it("expands from Stage 1 cluster samples to fix all items on a modified-time feed, then makes 0 requests on refresh #2", async () => {
    const entries = [
      {
        id: "dota",
        url: "https://blog.yihong0618.me/posts/issue-348/",
        rssPublishedAt: Date.parse("2026-12-17T15:07:16Z"),
      },
      {
        id: "c1",
        url: "https://blog.yihong0618.me/posts/issue-102/",
        rssPublishedAt: Date.parse("2026-12-17T09:18:34Z"),
      },
      {
        id: "c2",
        url: "https://blog.yihong0618.me/posts/issue-111/",
        rssPublishedAt: Date.parse("2026-12-17T09:18:33Z"),
      },
      {
        id: "c3",
        url: "https://blog.yihong0618.me/posts/issue-197/",
        rssPublishedAt: Date.parse("2026-12-17T09:18:32Z"),
      },
    ]
    const pageDatesByUrl: Record<string, { pub: string; mod: string }> = {
      "https://blog.yihong0618.me/posts/issue-348/": {
        pub: "2026-10-08T14:21:58.000Z",
        mod: "2026-12-17T15:07:16.000Z",
      },
      "https://blog.yihong0618.me/posts/issue-102/": {
        pub: "2020-01-19T12:17:21.000Z",
        mod: "2026-12-17T09:18:34.000Z",
      },
      "https://blog.yihong0618.me/posts/issue-111/": {
        pub: "2020-01-25T10:00:00.000Z",
        mod: "2026-12-17T09:18:33.000Z",
      },
      "https://blog.yihong0618.me/posts/issue-197/": {
        pub: "2021-03-01T10:00:00.000Z",
        mod: "2026-12-17T09:18:32.000Z",
      },
    }
    const fetchPageDates = vi.fn(async (url: string) => {
      const spec = pageDatesByUrl[url]!
      return {
        published: {
          timestamp: Date.parse(spec.pub),
          precision: "timestamp" as const,
          raw: spec.pub,
        },
        modified: {
          timestamp: Date.parse(spec.mod),
          precision: "timestamp" as const,
          raw: spec.mod,
        },
      }
    })
    const stored = new Map<string, { id: string; publishedAt: number; extra: any }>()
    const patchEntry = vi.fn(async ({ id, extra, publishedAt }: any) => {
      stored.set(id, { id, publishedAt: publishedAt ?? 0, extra })
    })

    const first = await reconcileFeedPublishedAtDates({
      feed,
      entries,
      existingById: new Map(),
      budgetMs: 8_000,
      now: NOW,
      fetchPageDates,
      patchEntry,
    })
    expect(first.probed).toBe(4)
    expect(first.corrected).toBe(4)
    expect(first.correctedById.get("dota")).toBe(Date.parse("2026-10-08T14:21:58.000Z"))
    expect(first.correctedById.get("c1")).toBe(YIHONG_PUBLISHED)

    // Second refresh with stored pageDate makes 0 HTTP requests.
    fetchPageDates.mockClear()
    const second = await reconcileFeedPublishedAtDates({
      feed,
      entries,
      existingById: stored,
      budgetMs: 8_000,
      now: NOW + 60_000,
      fetchPageDates,
      patchEntry,
    })
    expect(second.probed).toBe(0)
    expect(fetchPageDates).not.toHaveBeenCalled()
  })

  it("stops after 2 negative cluster samples and suppresses repeat probing on subsequent refreshes", async () => {
    const entries = [
      {
        id: "p1",
        url: "https://blog.yihong0618.me/posts/p1/",
        rssPublishedAt: Date.parse("2026-12-17T09:18:34Z"),
      },
      {
        id: "p2",
        url: "https://blog.yihong0618.me/posts/p2/",
        rssPublishedAt: Date.parse("2026-12-17T09:18:33Z"),
      },
      {
        id: "p3",
        url: "https://blog.yihong0618.me/posts/p3/",
        rssPublishedAt: Date.parse("2026-12-17T09:18:32Z"),
      },
      {
        id: "p4",
        url: "https://blog.yihong0618.me/posts/p4/",
        rssPublishedAt: Date.parse("2026-12-17T09:18:31Z"),
      },
    ]
    const fetchPageDates = vi.fn(async (_url: string) => ({
      published: {
        timestamp: Date.parse("2026-12-17T09:18:34Z"),
        precision: "timestamp" as const,
        raw: "2026-12-17T09:18:34Z",
      },
      modified: null,
    }))
    const stored = new Map<string, { id: string; publishedAt: number; extra: any }>()
    const patchEntry = vi.fn(async ({ id, extra }: any) => {
      stored.set(id, { id, publishedAt: Date.parse("2026-12-17T09:18:34Z"), extra })
    })

    const first = await reconcileFeedPublishedAtDates({
      feed,
      entries,
      existingById: new Map(),
      budgetMs: 8_000,
      now: NOW,
      fetchPageDates,
      patchEntry,
    })
    expect(first.probed).toBe(2)
    expect(first.corrected).toBe(0)

    fetchPageDates.mockClear()
    const second = await reconcileFeedPublishedAtDates({
      feed,
      entries,
      existingById: stored,
      budgetMs: 8_000,
      now: NOW + 60_000,
      fetchPageDates,
      patchEntry,
    })
    expect(second.probed).toBe(0)
    expect(fetchPageDates).not.toHaveBeenCalled()
  })

  it("triggers Signal D when an unprobed entry jumps forward >= 48h and does not cache transient fetch failures", async () => {
    const fetchPageDates = vi.fn().mockResolvedValueOnce(null)
    const patchEntry = vi.fn()
    const entry = {
      id: "e1",
      url: "https://blog.yihong0618.me/posts/issue-102/",
      rssPublishedAt: YIHONG_MODIFIED,
    }
    const existingById = new Map([["e1", { id: "e1", publishedAt: YIHONG_PUBLISHED, extra: null }]])

    const failed = await reconcileFeedPublishedAtDates({
      feed,
      entries: [entry],
      existingById,
      budgetMs: 8_000,
      now: NOW,
      fetchPageDates,
      patchEntry,
    })
    expect(failed.probed).toBe(0)
    expect(patchEntry).not.toHaveBeenCalled()
  })
})

describe("fetchArticlePageDates", () => {
  it("blocks private network hosts and dotless intranet hosts initially and across redirects", async () => {
    const fetchFeed = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:8080/secret" },
      }),
    )

    expect(await fetchArticlePageDates("http://127.0.0.1/article", { fetchFeed })).toBeNull()
    expect(await fetchArticlePageDates("http://router/admin", { fetchFeed })).toBeNull()
    expect(fetchFeed).not.toHaveBeenCalled()

    expect(
      await fetchArticlePageDates("https://blog.yihong0618.me/posts/issue-102/", { fetchFeed }),
    ).toBeNull()
    expect(fetchFeed).toHaveBeenCalledOnce()
  })

  it("treats permanent 4xx (404) as terminal empty result while keeping 429/5xx transient", async () => {
    const notFoundFetch = vi.fn().mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
    expect(
      await fetchArticlePageDates("https://blog.yihong0618.me/gone", { fetchFeed: notFoundFetch }),
    ).toEqual({ published: null, modified: null })

    const rateLimitedFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("Too Many Requests", { status: 429 }))
    expect(
      await fetchArticlePageDates("https://blog.yihong0618.me/busy", {
        fetchFeed: rateLimitedFetch,
      }),
    ).toBeNull()
  })

  it("stops early once </head> contains publish dates and skips non-HTML responses", async () => {
    const headChunk = new TextEncoder().encode(
      `<!doctype html><html><head><meta property="article:published_time" content="2020-01-19T12:17:21.000Z"><meta property="article:modified_time" content="2026-12-17T09:18:34.000Z"></head><body>`,
    )
    let pullCount = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pullCount += 1
          if (pullCount === 1) {
            controller.enqueue(headChunk)
          } else {
            controller.enqueue(new Uint8Array(64 * 1024))
          }
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    )
    const fetchFeed = vi.fn().mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    )
    const dates = await fetchArticlePageDates("https://blog.yihong0618.me/posts/issue-102/", {
      fetchFeed,
    })
    expect(dates?.published?.timestamp).toBe(YIHONG_PUBLISHED)
    expect(dates?.modified?.timestamp).toBe(YIHONG_MODIFIED)
    expect(pullCount).toBe(1)
    expect(cancelled).toBe(true)

    const pdfFetch = vi.fn().mockResolvedValueOnce(
      new Response("binary", {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }),
    )
    expect(
      await fetchArticlePageDates("https://blog.yihong0618.me/file.pdf", { fetchFeed: pdfFetch }),
    ).toEqual({ published: null, modified: null })
  })
})
