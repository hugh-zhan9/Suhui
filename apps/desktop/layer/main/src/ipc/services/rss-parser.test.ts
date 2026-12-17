import { describe, expect, it } from "vitest"

import { parseRssFeed } from "./rss-parser"

describe("rss parser", () => {
  it.each([
    ["RSS", "<rss><channel>", "item", "description", "</channel></rss>"],
    ["Atom", "<feed>", "entry", "summary", "</feed>"],
  ])(
    "generates stable %s GUIDs from the title and body when both IDs and links are missing",
    (_, start, tag, bodyTag, end) => {
      const parseItem = (body: string) =>
        parseRssFeed(
          `${start}<${tag}><title>Article</title><${bodyTag}>${body}</${bodyTag}></${tag}>${end}`,
        ).items[0]!
      const { guid } = parseItem("First body")
      expect(guid).toMatch(/^hash:[0-9a-f]{40}$/)
      expect(parseItem("First body").guid).toBe(guid)
      expect(parseItem("Second body").guid).not.toBe(guid)
    },
  )

  it("decodes XML entities in RSS site and article links", () => {
    const parsed = parseRssFeed(
      "<rss><channel><link>https://example.com/?a=1&amp;b=2</link><item><link>https://example.com/post?a=1&amp;b=2</link></item></channel></rss>",
    )
    expect(parsed.siteUrl).toBe("https://example.com/?a=1&b=2")
    expect(parsed.items[0]).toMatchObject({
      url: "https://example.com/post?a=1&b=2",
      guid: "https://example.com/post?a=1&b=2",
    })
  })

  it("preserves escaped code inside CDATA HTML", () => {
    const content = "<p><code>&lt;div&gt;X&lt;/div&gt;</code></p>"
    const parsed = parseRssFeed(
      `<rss><channel><item><content:encoded><![CDATA[${content}]]></content:encoded></item></channel></rss>`,
    )
    expect(parsed.items[0]).toMatchObject({ content, description: "<div>X</div>" })
  })

  it.each([
    ["rss", "<rss><channel>", "</channel></rss>"],
    ["atom", "<feed>", "</feed>"],
  ])("decodes %s feed titles", (_, start, end) => {
    const parsed = parseRssFeed(`${start}<title><![CDATA[Lynan&amp;#39;s Page]]></title>${end}`)
    expect(parsed.title).toBe("Lynan's Page")
    expect(parsed.items).toEqual([])
  })

  it("decodes numeric and double-escaped entities in RSS and Atom item titles and authors", () => {
    const rss = parseRssFeed(
      `<rss><channel><title>Blog</title><item><title>&#x4ece; 0 &#x5230; 1 &amp;#39;Agent&#39;</title><author>&#x9752;&#x96f2;</author><link>https://example.com/1</link></item></channel></rss>`,
    )
    expect(rss.items[0]?.title).toBe("从 0 到 1 'Agent'")
    expect(rss.items[0]?.author).toBe("青雲")

    const atom = parseRssFeed(
      `<feed><title>Blog</title><entry><title>&#x642d;&#x5efa; &amp;amp; Test</title><author><name>&#x9752;&#x96f2;</name></author><id>1</id></entry></feed>`,
    )
    expect(atom.items[0]?.title).toBe("搭建 & Test")
    expect(atom.items[0]?.author).toBe("青雲")
  })

  it("应去除描述中重复标题与 HTML 噪音", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Test Feed</title>
    <link>https://example.com</link>
    <description>Test feed description</description>
    <item>
      <title>How to Integrate Services With LLM</title>
      <link>https://example.com/post-1</link>
      <guid>post-1</guid>
      <description><![CDATA[
        <p>How to Integrate Services With LLM 如何用大语言模型集成各个服务，提高工作效率</p>
        <h2>什么是 AI 智能体（AI Agent）</h2>
        <h3>二级标题</h3>
      ]]></description>
      <pubDate>Wed, 25 Feb 2026 10:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`

    const parsed = parseRssFeed(xml)
    const item = parsed.items[0]

    expect(item).toBeDefined()
    expect(item?.title).toBe("How to Integrate Services With LLM")
    expect(item?.description).not.toMatch(/^How to Integrate Services With LLM/)
    expect(item?.description).toContain("如何用大语言模型集成各个服务")
  })

  it("应把转义的 HTML 正文解码为可渲染内容", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Encoded Feed</title>
    <item>
      <title>Encoded HTML Content</title>
      <link>https://example.com/post-2</link>
      <guid>post-2</guid>
      <description>&lt;p&gt;&lt;img src="https://example.com/a.jpg" referrerpolicy="no-referrer"&gt;&lt;/p&gt;</description>
      <pubDate>Wed, 25 Feb 2026 10:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`

    const parsed = parseRssFeed(xml)
    const item = parsed.items[0]

    expect(item?.content).toContain("<img")
    expect(item?.content).not.toContain("&lt;img")
  })

  it("应处理双重转义与数字实体，避免正文显示标签原文", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Double Encoded Feed</title>
    <item>
      <title>Double Encoded HTML</title>
      <link>https://example.com/post-3</link>
      <guid>post-3</guid>
      <description>&amp;lt;p&amp;gt;&#60;strong&#62;Hello&#60;/strong&#62;&amp;lt;a href=&quot;https://example.com&quot;&amp;gt;link&amp;lt;/a&amp;gt;&amp;lt;/p&amp;gt;</description>
      <pubDate>Wed, 25 Feb 2026 10:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`

    const parsed = parseRssFeed(xml)
    const item = parsed.items[0]

    expect(item?.content).toContain("<p>")
    expect(item?.content).toContain("<strong>Hello</strong>")
    expect(item?.content).toContain('<a href="https://example.com">link</a>')
    expect(item?.content).not.toContain("&lt;p&gt;")
    expect(item?.content).not.toContain("&#60;strong&#62;")
  })

  it("应过滤没有有效字段的空 item，避免入库 Untitled 空内容", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Empty Items Feed</title>
    <item></item>
    <item><title>ok</title><link>https://example.com/ok</link></item>
  </channel>
</rss>`
    const parsed = parseRssFeed(xml)
    expect(parsed.items).toHaveLength(1)
    expect(parsed.items[0]?.title).toBe("ok")
  })

  it("应支持从 dc:date 提取发布时间", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>DC Feed</title>
    <item>
      <title>with dc date</title>
      <link>https://example.com/dc</link>
      <guid>dc-1</guid>
      <dc:date>2026-03-25T10:00:00Z</dc:date>
    </item>
  </channel>
</rss>`

    const parsed = parseRssFeed(xml)

    expect(parsed.items[0]?.publishedAt).toBe(new Date("2026-03-25T10:00:00Z").getTime())
  })

  it("应先解码 pubDate 中的 HTML 实体再解析时区", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Entity Date Feed</title>
    <item>
      <title>entity date</title>
      <link>https://example.com/entity-date</link>
      <guid>entity-date-1</guid>
      <pubDate>Sat, 02 Aug 2025 15:00:00 &#43;0800</pubDate>
    </item>
  </channel>
</rss>`

    const parsed = parseRssFeed(xml)

    expect(parsed.items[0]?.publishedAt).toBe(new Date("Sat, 02 Aug 2025 15:00:00 +0800").getTime())
  })

  it("应支持将 HKT 这类 RSS 时区缩写规范化为标准偏移", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>HKT Feed</title>
    <item>
      <title>hkt date</title>
      <link>https://example.com/hkt-date</link>
      <guid>hkt-date-1</guid>
      <pubDate>Thu, 12 Mar 2026 22:14:16 HKT</pubDate>
    </item>
  </channel>
</rss>`

    const parsed = parseRssFeed(xml)

    expect(parsed.items[0]?.publishedAt).toBe(new Date("Thu, 12 Mar 2026 22:14:16 +0800").getTime())
  })

  it("缺失或无效发布时间时应返回 0，而不是当前时间", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>No Date Feed</title>
    <item>
      <title>no date</title>
      <link>https://example.com/no-date</link>
      <guid>no-date-1</guid>
    </item>
    <item>
      <title>bad date</title>
      <link>https://example.com/bad-date</link>
      <guid>bad-date-1</guid>
      <pubDate>not-a-date</pubDate>
    </item>
  </channel>
</rss>`

    const parsed = parseRssFeed(xml)

    expect(parsed.items[0]?.publishedAt).toBe(0)
    expect(parsed.items[1]?.publishedAt).toBe(0)
  })
})

describe("localized RSS publication dates", () => {
  const parseDate = (date: string) =>
    parseRssFeed(
      `<rss><channel><title>Blog</title><item><title>Article</title><guid>article-1</guid><pubDate>${date}</pubDate></item></channel></rss>`,
    ).items[0]!.publishedAt

  it.each([
    ["7 月 15 日，2026", "2026-07-15"],
    ["6月21日,2026", "2026-06-21"],
    ["2 月 29 日，2024", "2024-02-29"],
    ["7&#160;月 15 日，2026", "2026-07-15"],
  ])("parses %s as a date-only UTC timestamp", (input, expected) => {
    expect(parseDate(input)).toBe(Date.parse(`${expected}T00:00:00Z`))
  })

  it.each([
    "2 月 29 日，2026",
    "4 月 31 日，2026",
    "13 月 1 日，2026",
    "0 月 1 日，2026",
    "1 月 0 日，2026",
    "7 月 15 日",
    "7 月，2026",
  ])("keeps invalid or incomplete date %s unknown", (input) => {
    expect(parseDate(input)).toBe(0)
  })

  it("keeps recent RSS articles ahead of older backfilled articles", () => {
    const recent = { id: "rss", publishedAt: parseDate("7 月 15 日，2026") }
    const history = { id: "history", publishedAt: Date.parse("2025-12-27T16:00:00Z") }
    expect(
      [history, recent].sort((a, b) => b.publishedAt - a.publishedAt).map((entry) => entry.id),
    ).toEqual(["rss", "history"])
  })
})
