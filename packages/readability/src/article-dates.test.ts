import { describe, expect, it } from "vitest"

import { extractArticleDates, parseStructuredArticleDate, readabilityFromHtml } from "./index"

describe("parseStructuredArticleDate", () => {
  it("parses ISO timestamps with explicit timezone as timestamp precision", () => {
    expect(parseStructuredArticleDate("2020-01-19T12:17:21.000Z")).toEqual({
      timestamp: Date.parse("2020-01-19T12:17:21.000Z"),
      precision: "timestamp",
      raw: "2020-01-19T12:17:21.000Z",
    })
    expect(parseStructuredArticleDate("2020-01-19T20:17:21+0800")).toEqual({
      timestamp: Date.parse("2020-01-19T12:17:21.000Z"),
      precision: "timestamp",
      raw: "2020-01-19T20:17:21+0800",
    })
  })

  it("anchors offset-less ISO datetimes to UTC midnight with date precision", () => {
    expect(parseStructuredArticleDate("2020-01-19T12:17:21")).toEqual({
      timestamp: Date.UTC(2020, 0, 19),
      precision: "date",
      raw: "2020-01-19T12:17:21",
    })
  })

  it("parses RFC 2822, numeric dates, CJK dates, and English day/month dates", () => {
    expect(parseStructuredArticleDate("Thu, 17 Dec 2026 09:18:34 GMT")).toMatchObject({
      timestamp: Date.parse("2026-12-17T09:18:34.000Z"),
      precision: "timestamp",
    })
    expect(parseStructuredArticleDate("2020-01-19")).toMatchObject({
      timestamp: Date.UTC(2020, 0, 19),
      precision: "date",
    })
    expect(parseStructuredArticleDate("2020年1月19日")).toMatchObject({
      timestamp: Date.UTC(2020, 0, 19),
      precision: "date",
    })
    expect(parseStructuredArticleDate("19 Jan, 2020")).toMatchObject({
      timestamp: Date.UTC(2020, 0, 19),
      precision: "date",
    })
  })

  it("rejects partial dates, template placeholders, and calendar overflows", () => {
    for (const invalid of [
      "",
      "2020",
      "2020-01",
      "2026-02-30",
      "2026-02-30T10:00:00Z",
      "${publishedAt}",
      "{{date}}",
      "1980-01-01",
    ]) {
      expect(parseStructuredArticleDate(invalid), invalid).toBeNull()
    }
  })
})

describe("extractArticleDates", () => {
  it("extracts published and modified timestamps from AstroPaper meta tags (yihong0618 fixture)", () => {
    const html = `<!doctype html>
<html>
  <head>
    <meta property="article:published_time" content="2020-01-19T12:17:21.000Z">
    <meta property="article:modified_time" content="2026-12-17T09:18:34.000Z">
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"BlogPosting","datePublished":"2020-01-19T12:17:21.000Z","dateModified":"2026-12-17T09:18:34.000Z"}</script>
  </head>
  <body><article><p>Body</p></article></body>
</html>`
    expect(extractArticleDates(html)).toEqual({
      published: {
        timestamp: Date.parse("2020-01-19T12:17:21.000Z"),
        precision: "timestamp",
        raw: "2020-01-19T12:17:21.000Z",
      },
      modified: {
        timestamp: Date.parse("2026-12-17T09:18:34.000Z"),
        precision: "timestamp",
        raw: "2026-12-17T09:18:34.000Z",
      },
    })
  })

  it("extracts from JSON-LD @graph, @type arrays, and @value objects while ignoring WebPage and comments", () => {
    const html = `<!doctype html>
<html>
  <head>
    <script type="application/ld+json">{bad json</script>
    <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", "datePublished": "2010-01-01T00:00:00Z" },
          {
            "@type": ["https://schema.org/BlogPosting", "Article"],
            "datePublished": { "@value": "2026-02-20T03:07:01Z" },
            "dateModified": ["invalid", "2026-09-27T06:57:43Z"],
            "comment": [{ "@type": "Comment", "datePublished": "2026-12-18T00:00:00Z" }]
          }
        ]
      }
    </script>
  </head>
  <body></body>
</html>`
    expect(extractArticleDates(html)).toMatchObject({
      published: { timestamp: Date.parse("2026-02-20T03:07:01Z"), precision: "timestamp" },
      modified: { timestamp: Date.parse("2026-09-27T06:57:43Z"), precision: "timestamp" },
    })
  })

  it("extracts microformat dt-published from article body while ignoring comments and sidebars", () => {
    const html = `<!doctype html>
<html>
  <body>
    <aside><time class="dt-published" datetime="2015-01-01T00:00:00Z">2015</time></aside>
    <section class="comments"><time class="dt-published" datetime="2016-01-01T00:00:00Z">2016</time></section>
    <article>
      <time class="dt-published" datetime="2026-02-20T03:07:01Z">Feb 20, 2026</time>
      <time class="dt-updated" datetime="2026-09-27T06:57:43Z">Sep 27, 2026</time>
    </article>
  </body>
</html>`
    expect(extractArticleDates(html)).toMatchObject({
      published: { timestamp: Date.parse("2026-02-20T03:07:01Z"), precision: "timestamp" },
      modified: { timestamp: Date.parse("2026-09-27T06:57:43Z"), precision: "timestamp" },
    })
  })

  it("exposes extracted page dates through readabilityFromHtml while still stripping scripts from content", () => {
    const html = `<!doctype html>
<html>
  <head>
    <title>vscode-gcores开发笔记1</title>
    <meta property="article:published_time" content="2020-01-19T12:17:21.000Z">
    <meta property="article:modified_time" content="2026-12-17T09:18:34.000Z">
  </head>
  <body>
    <article>
      <script>alert("xss")</script>
      <p>${"This is a real article paragraph with enough content for Readability. ".repeat(15)}</p>
    </article>
  </body>
</html>`
    const parsed = readabilityFromHtml("https://blog.yihong0618.me", html)
    expect(parsed).not.toBeNull()
    expect(parsed?.content).not.toContain("<script")
    expect(parsed?.pagePublishedAt).toBe(Date.parse("2020-01-19T12:17:21.000Z"))
    expect(parsed?.pagePublishedPrecision).toBe("timestamp")
    expect(parsed?.pageModifiedAt).toBe(Date.parse("2026-12-17T09:18:34.000Z"))
    expect(parsed?.pageModifiedPrecision).toBe("timestamp")
    expect(parsed?.publishedTime).toBe("2020-01-19T12:17:21.000Z")
  })
})
