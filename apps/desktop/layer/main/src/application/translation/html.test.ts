import { describe, expect, it } from "vitest"

import {
  createHtmlTranslationPlan,
  decodeHtmlEntities,
  planSelectiveBlockRetranslation,
  splitTranslationParagraph,
} from "./html"

describe("article HTML translation plan", () => {
  it.each(["&rsquo;", "&#8217;", "&#x2019;"])(
    "keeps entity-encoded apostrophes inside a single paragraph unit: %s",
    (apostrophe) => {
      const text =
        "Scope: this covers the declaration text and the event timeline, the strongest opposing case, the calibration between guilds and industrialization, and the design of a four-layer industrial stack for mathematics. It does not cover the signatories’ individual positions or independent verification of OpenAI’s technical results. Every design in this article is never untested, and is just a result of brainstorming."
      const plan = createHtmlTranslationPlan(`<p>${text.replaceAll("’", apostrophe)}</p>`)
      expect(text.length).toBe(413)
      expect(plan.batches).toEqual([[text]])
      expect(plan.rebuildPartial([])).toBe(`<p>${text}</p>`)
      expect(plan.rebuild(["完整段落的译文。"]).trim()).toBe("<p>完整段落的译文。</p>")
    },
  )

  it("merges entity fragments within inline elements while preserving their boundaries and attributes", () => {
    const plan = createHtmlTranslationPlan(
      '<p>Read &amp; compare <a href="https://example.com" title="keep">OpenAI&rsquo;s results</a> <strong>today&rsquo;s notes</strong>.</p>',
    )
    expect(plan.batches).toEqual([
      ['Read & compare <m id="0">OpenAI’s results</m> <m id="1">today’s notes</m>.'],
    ])
    expect(plan.batchPlainTexts).toEqual(["Read & compare OpenAI’s results today’s notes."])
    expect(plan.rebuildPartial([])).toBe(
      '<p>Read &amp; compare <a href="https://example.com" title="keep">OpenAI’s results</a> <strong>today’s notes</strong>.</p>',
    )
    expect(plan.rebuild(['将<m id="1">今天的笔记</m>与<m id="0">研究结果</m>对照阅读。'])).toBe(
      '<p>将<strong>今天的笔记</strong>与<a href="https://example.com" title="keep">研究结果</a>对照阅读。</p>',
    )
  })

  it("still splits large entity-containing paragraphs without losing decoded punctuation", () => {
    const text = `${"a".repeat(1999)}’${"b".repeat(100)}`
    const plan = createHtmlTranslationPlan(`<p>${text.replace("’", "&rsquo;")}</p>`)
    expect(plan.batches).toHaveLength(2)
    expect(plan.batches.every((batch) => batch.length === 1 && batch[0]!.length <= 2000)).toBe(true)
    expect(plan.units.join("")).toBe(text)
    expect(plan.rebuild(plan.units)).toBe(`<p>${text}</p>`)
  })

  it("translates leaf blocks while preserving media and code", () => {
    const plan = createHtmlTranslationPlan(
      '<div><p>Hello <a href="https://example.com">world</a>.</p><img src="cover.jpg"><pre><code>const hello = 1</code></pre></div>',
    )

    expect(plan.units).toEqual(['Hello <m id="0">world</m>.'])
    const html = plan.rebuild(['你好 <m id="0">世界</m>.'])
    expect(html).toContain('你好 <a href="https://example.com">世界</a>.')
    expect(html).toContain('<img src="cover.jpg">')
    expect(html).toContain("<code>const hello = 1</code>")
    expect(html).not.toContain("data-suhui-translation-unit")
  })

  it("keeps separate paragraphs in separate requests, including a short final paragraph", () => {
    const plan = createHtmlTranslationPlan(
      "<p>First paragraph.</p><p>Second paragraph.</p><p>End.</p>",
    )
    expect(plan.batches).toEqual([["First paragraph."], ["Second paragraph."], ["End."]])
  })

  it("keeps inline text together and honors heading, list, table, div and line-break boundaries", () => {
    const plan = createHtmlTranslationPlan(
      "<h2>Heading</h2><div>Before<p>Hello <strong>world</strong>.</p>After</div><ul><li>One</li><li>Two</li></ul><table><tr><td>Cell A</td><td>Cell B</td></tr></table><p>Line A<br>Line B</p>",
    )
    expect(plan.batches).toEqual([
      ["Heading"],
      ["Before"],
      ['Hello <m id="0">world</m>.'],
      ["After"],
      ["One"],
      ["Two"],
      ["Cell A"],
      ["Cell B"],
      ["Line A"],
      ["Line B"],
    ])
    expect(plan.rebuild(plan.units)).toContain("Hello <strong>world</strong>.")
  })

  it("splits a large paragraph at sentence boundaries and restores the original node", () => {
    const first = `${"a".repeat(1_200)}. `
    const second = `${"b".repeat(1_200)}。`
    const source = `<p>${first}${second}</p>`
    const plan = createHtmlTranslationPlan(source)
    expect(plan.batches).toEqual([[first.trim()], [second]])
    expect(plan.rebuildPartial([undefined, "第二句。"]).includes(`${first}第二句。`)).toBe(true)
    expect(plan.rebuild(["First translated.", "第二句。"])).toBe(
      "<p>First translated. 第二句。</p>",
    )
    expect(plan.rebuildPartial([])).toBe(source)
  })

  it("splits a large paragraph across inline nodes without losing markup or text", () => {
    const source = `<p>${"a".repeat(1_100)} <a href="keep">${"b".repeat(1_100)}</a> end.</p>`
    const plan = createHtmlTranslationPlan(source)
    expect(plan.batches).toEqual([["a".repeat(1100)], [`<m id="0">${"b".repeat(1100)}</m> end.`]])
    expect(plan.batches.every((batch) => batch.join("").length <= 2_000)).toBe(true)
    expect(plan.rebuild(plan.units)).toBe(source)
    expect(plan.rebuild(plan.units.map((text) => text.toUpperCase()))).toContain('href="keep"')
  })

  it("recognizes blank-line paragraphs in a single text node and preserves their whitespace", () => {
    const source = "<div>  First paragraph.\n\n Second paragraph.\r\n\r\nThird.</div>"
    const plan = createHtmlTranslationPlan(source)
    expect(plan.batches).toEqual([["First paragraph."], ["Second paragraph."], ["Third."]])
    expect(plan.rebuild(plan.units)).toBe(source)
    expect(plan.rebuild(["第一段。", "第二段。", "第三段。"])).toBe(
      "<div>  第一段。\n\n 第二段。\r\n\r\n第三段。</div>",
    )
  })

  it("splits long single sentences at words and unbroken text without splitting surrogate pairs", () => {
    const sentence = "word ".repeat(600)
    const parts = splitTranslationParagraph(sentence)
    expect(parts.length).toBeGreaterThan(1)
    expect(
      parts.every((part) =>
        part
          .trim()
          .split(" ")
          .every((word) => word === "word"),
      ),
    ).toBe(true)
    expect(parts.join("")).toBe(sentence)
    const unbroken = `${"a".repeat(1_999)}😀${"b".repeat(2_500)}`
    const chunks = splitTranslationParagraph(unbroken)
    expect(chunks.every((part) => part.length <= 2_000 && part.isWellFormed())).toBe(true)
    expect(chunks.join("")).toBe(unbroken)
    expect(splitTranslationParagraph("a".repeat(2_000))).toEqual(["a".repeat(2_000)])
    expect(splitTranslationParagraph("")).toEqual([])
  })

  it("can rebuild a partial result without exposing tags or attributes", () => {
    const plan = createHtmlTranslationPlan(
      '<p title="private attribute">First <a href="https://example.com/private">second</a></p>',
    )

    expect(plan.units).toEqual(['First <m id="0">second</m>'])
    expect(plan.rebuildPartial(['第一段 <m id="0">second</m>'])).toContain(
      '<p title="private attribute">第一段 <a href="https://example.com/private">second</a></p>',
    )
  })

  it("handles empty input without making a translation unit", () => {
    const plan = createHtmlTranslationPlan("")
    expect(plan.units).toEqual([])
    expect(plan.rebuild([])).toBe("")
  })

  it("does not send code-only HTML to a translation provider", () => {
    const source = '<div><pre><code>const secret = "unchanged"</code></pre></div>'
    const plan = createHtmlTranslationPlan(source)

    expect(plan.units).toEqual([])
    expect(plan.rebuild([])).toContain('const secret = "unchanged"')
  })

  it("keeps tags, attributes, URLs, media, and inline code outside translated units", () => {
    const plan = createHtmlTranslationPlan(
      '<p>Hello <a href="https://example.com/path?q=1">world</a><img src="cover.jpg"><code>npm test</code>.</p>',
    )

    expect(plan.units).toEqual(['Hello <m id="0">world</m>'])
    const html = plan.rebuild(['你好 <m id="0">世界</m>'])
    expect(html).toContain('<a href="https://example.com/path?q=1">世界</a>')
    expect(html).toContain('<img src="cover.jpg">')
    expect(html).toContain("<code>npm test</code>")
  })
})

describe("failed batch markers", () => {
  it("places each marker beside its failed source, outside links, and removes it after success", () => {
    const plan = createHtmlTranslationPlan(
      '<p>First</p><p>Read <a href="https://example.com">link</a></p><iframe src="movie"></iframe>',
    )
    const html = plan.rebuildPartial(["首段"], new Map([[1, "session:content:2"]]))
    expect(html).toContain(
      '<a href="https://example.com">link</a><span data-suhui-translation-retry="session:content:2"></span>',
    )
    expect(html).toContain("首段")
    expect(html).toContain('<iframe src="movie"></iframe>')
    const complete = plan.rebuildPartial(["首段", '读<m id="0">链接</m>'])
    expect(complete).not.toContain("translation-retry")
    expect(complete).toContain("链接")
  })
  it("keeps separately retryable failed chunks in the same large paragraph", () => {
    const plan = createHtmlTranslationPlan(`<p>${"A".repeat(4500)}</p>`)
    expect(plan.batches).toHaveLength(3)
    const html = plan.rebuildPartial(
      [undefined, "译B"],
      new Map([
        [0, "first"],
        [2, "third"],
      ]),
    )
    expect(html.match(/data-suhui-translation-retry/g)).toHaveLength(2)
    expect(html).toContain("译B")
  })
})

describe("inline code folding and batch contexts", () => {
  it("folds contiguous inline code into one sentence unit and preserves original attributes, reordering, and XSS safety", () => {
    const plan = createHtmlTranslationPlan(
      '<p>Run <code class="cmd" data-k="1">npm test</code> before <code class="cmd">a &lt; b &amp;&amp; c &gt; d</code> in CI.</p>',
    )
    expect(plan.batches).toEqual([
      [
        'Run <code id="0">npm test</code> before <code id="1">a &lt; b &amp;&amp; c &gt; d</code> in CI.',
      ],
    ])
    expect(plan.batchHasInlineCode).toEqual([true])
    expect(plan.batchPlainTexts).toEqual(["Run npm test before a < b && c > d in CI."])

    // Model reorders code 1 before code 0 and attempts injected HTML/inner text tampering.
    const rebuilt = plan.rebuild([
      '在 CI 中先于 <code id="1">tampered</code> 运行 <b>safe</b> <code id="0">evil</code>。',
    ])
    expect(rebuilt).toBe(
      '<p>在 CI 中先于 <code class="cmd">a &lt; b &amp;&amp; c &gt; d</code> 运行 &lt;b&gt;safe&lt;/b&gt; <code class="cmd" data-k="1">npm test</code>。</p>',
    )

    // Partial rebuild restores untouched original nodes when untranslated.
    expect(plan.rebuildPartial([undefined])).toBe(
      '<p>Run <code class="cmd" data-k="1">npm test</code> before <code class="cmd">a &lt; b &amp;&amp; c &gt; d</code> in CI.</p>',
    )
  })

  it("emits zero units for code-only paragraphs and keeps non-foldable code elements excluded", () => {
    const codeOnly = createHtmlTranslationPlan(
      "<p><code>only-code</code></p><p><code>a</code> <code>b</code>.</p>",
    )
    expect(codeOnly.units).toEqual([])
    expect(codeOnly.batches).toEqual([])
    expect(codeOnly.rebuild([])).toBe(
      "<p><code>only-code</code></p><p><code>a</code> <code>b</code>.</p>",
    )

    const longCode = "x".repeat(161)
    const nonFoldable = createHtmlTranslationPlan(
      `<p>Before <code>line1\nline2</code> mid <code><span>nested</span></code> tail <code>${longCode}</code> end <code></code> done.</p>`,
    )
    expect(nonFoldable.batches).toEqual([["Before", "mid", "tail", "end", "done."]])
    expect(nonFoldable.batchHasInlineCode).toEqual([false])
    expect(nonFoldable.rebuild(["前", "中", "尾", "末", "完。"])).toBe(
      `<p>前 <code>line1\nline2</code> 中 <code><span>nested</span></code> 尾 <code>${longCode}</code> 末 <code></code> 完。</p>`,
    )
  })

  it("supports strict zero-ambiguity recovery and throws on missing, unknown, or ambiguous inline code markers", () => {
    const plan = createHtmlTranslationPlan(
      '<p>Use <code class="a">foo</code> and <code class="b">bar</code>.</p>',
    )

    // 2a: <code> without id matching uniquely
    expect(plan.rebuild(["使用 <code>bar</code> 和 <code>foo</code>。"])).toBe(
      '<p>使用 <code class="b">bar</code> 和 <code class="a">foo</code>。</p>',
    )

    // 2b: backtick recovery when original prose has no backticks
    expect(plan.rebuild(["使用 `foo` 和 `bar`。"])).toBe(
      '<p>使用 <code class="a">foo</code> 和 <code class="b">bar</code>。</p>',
    )

    // Reject missing tag, duplicate id, unknown id
    expect(() => plan.rebuild(["使用 foo 和 bar。"])).toThrow(
      "译文缺少或损坏了原文中的行内代码标记",
    )
    expect(() =>
      plan.rebuild(['使用 <code id="0">foo</code> 和 <code id="0">bar</code>。']),
    ).toThrow("译文缺少或损坏了原文中的行内代码标记")
    expect(() =>
      plan.rebuild(['使用 <code id="0">foo</code> 和 <code id="9">bar</code>。']),
    ).toThrow("译文缺少或损坏了原文中的行内代码标记")

    // Reject backtick recovery when original prose already contains backticks
    const withBacktickProse = createHtmlTranslationPlan(
      "<p>Literal `tick` with <code>foo</code>.</p>",
    )
    expect(() => withBacktickProse.rebuild(["字面 `tick` 与 `foo`。"])).toThrow(
      "译文缺少或损坏了原文中的行内代码标记",
    )

    // Reject ambiguous duplicate code texts when id is omitted
    const duplicateCodes = createHtmlTranslationPlan(
      '<p>Compare <code class="a">same</code> with <code class="b">same</code>.</p>',
    )
    expect(() => duplicateCodes.rebuild(["比较 <code>same</code> 和 <code>same</code>。"])).toThrow(
      "译文缺少或损坏了原文中的行内代码标记",
    )
  })

  it("never splits an inline code token across large paragraph boundaries", () => {
    const prefix = "a".repeat(1995)
    const suffix = "b".repeat(500)
    const plan = createHtmlTranslationPlan(`<p>${prefix}<code>npm.test run</code>${suffix}</p>`)
    expect(plan.batches).toHaveLength(2)
    expect(plan.batches[0]).toEqual([prefix])
    expect(plan.batches[1]).toEqual([`<code id="0">npm.test run</code>${suffix}`])
    expect(plan.batchHasInlineCode).toEqual([false, true])
    expect(plan.rebuild(["甲", '<code id="0">npm.test run</code>乙'])).toBe(
      "<p>甲<code>npm.test run</code>乙</p>",
    )

    const direct = splitTranslationParagraph(`${prefix}<code id="0">a.b c</code>${suffix}`)
    expect(direct).toEqual([prefix, `<code id="0">a.b c</code>${suffix}`])
  })

  it("populates batchContexts with previous paragraph plain text capped at 400 characters", () => {
    const longPara = `Intro with <code>cookie</code> ${"x".repeat(450)}`
    const plan = createHtmlTranslationPlan(`<p>${longPara}</p><p>Second paragraph.</p>`)
    expect(plan.batchContexts).toHaveLength(2)
    expect(plan.batchContexts[0]).toEqual({})
    expect(plan.batchContexts[1]!.previousParagraph).toHaveLength(400)
    expect(plan.batchContexts[1]!.previousParagraph).toContain("Intro with cookie ")
  })

  it("decodes HTML entities without mangling angle-bracket identifiers", () => {
    expect(decodeHtmlEntities("OpenAI&rsquo;s &lt;Suspense&gt; &amp; &#x2019;")).toBe(
      "OpenAI’s <Suspense> & ’",
    )
  })
})

describe("selective block retranslation helper", () => {
  it("matches aligned leaf blocks and splices only retranslated blocks", () => {
    const source = "<p>Intro paragraph.</p><p>Use <code>cookie</code> here.</p><p>Closing note.</p>"
    const existing = "<p>旧引言。</p><p>在这里使用饼干。</p><p>旧结语。</p>"
    const plan = planSelectiveBlockRetranslation(source, existing, (text) =>
      text.toLowerCase().includes("cookie"),
    )
    expect(plan).not.toBeNull()
    expect(plan!.blocks).toEqual([
      {
        index: 1,
        sourceInnerHtml: "Use <code>cookie</code> here.",
        plainText: "Use cookie here.",
        previousParagraph: "Intro paragraph.",
      },
    ])
    const spliced = plan!.splice(new Map([[1, "在这里使用 <code>cookie</code>。"]]))
    expect(spliced).toBe("<p>旧引言。</p><p>在这里使用 <code>cookie</code>。</p><p>旧结语。</p>")
  })

  it("returns null when source and translated block counts diverge", () => {
    expect(planSelectiveBlockRetranslation("<p>A</p><p>B</p>", "<p>甲</p>", () => true)).toBeNull()
  })
})

describe("inline formatting placeholders", () => {
  it("numbers nested elements in pre-order, keeps code strict, and treats model HTML as text", () => {
    const source =
      '<p><a href="keep">Read <strong>more</strong> and run <code class="cmd">npm test</code></a>.</p>'
    const plan = createHtmlTranslationPlan(source)
    expect(plan.units).toEqual([
      '<m id="0">Read <m id="1">more</m> and run <code id="0">npm test</code></m>.',
    ])
    expect(plan.batchPlainTexts).toEqual(["Read more and run npm test."])
    expect(plan.batchHasInlineCode).toEqual([true])
    expect(plan.batchHasInlineMarkup).toEqual([true])
    expect(plan.rebuild(plan.units.map((text) => text.toUpperCase()))).toBe(
      '<p><a href="keep">READ <strong>MORE</strong> AND RUN <code class="cmd">npm test</code></a>.</p>',
    )
    expect(
      plan.rebuild([
        '<M ID=0 onclick="evil()">运行 <code id="0">bad</code> <m id=1><script>evil()</script></m></M><b>x</b>',
      ]),
    ).toBe(
      '<p><a href="keep">运行 <code class="cmd">npm test</code> <strong>&lt;script&gt;evil()&lt;/script&gt;</strong></a>&lt;b&gt;x&lt;/b&gt;</p>',
    )
    for (const code of ["<code>npm test</code>", "`npm test`"]) {
      expect(plan.rebuild([`<m id='0'>运行 ${code}</m>`])).toBe(
        '<p><a href="keep">运行 <code class="cmd">npm test</code></a></p>',
      )
    }
    for (const bad of ["", "<code>wrong</code>", '<code id="0">a</code><code id="0">b</code>']) {
      expect(() => plan.rebuild([`<m id="0">运行${bad}</m>`])).toThrow(
        "译文缺少或损坏了原文中的行内代码标记",
      )
    }
    expect(plan.rebuildPartial([])).toBe(source)
  })

  it.each([
    ["plain", "plain"],
    ["</m>one<m id=99>two</m><m>three</m>", "onetwothree"],
    ["<m id=0>one<m id=0>two</m>three", "<em>onetwothree</em>"],
    ["<m id=0>one</m><m id=0>two</m>", "<em>one</em><em>two</em>"],
    ['<m id="0x">one</m><m id="0">two', "one<em>two</em>"],
  ])("tolerates malformed or omitted formatting in %s", (input, output) => {
    expect(createHtmlTranslationPlan("<p><em>One</em></p>").rebuild([input])).toBe(
      `<p>${output}</p>`,
    )
  })

  it("does not reinterpret decoded literal markers or disable unrelated markers", () => {
    const markup = createHtmlTranslationPlan(
      '<p>Literal &lt;m id="0"&gt; <em>text</em> run <code>x</code></p>',
    )
    expect(markup.batchHasInlineMarkup).toEqual([false])
    expect(markup.batchHasInlineCode).toEqual([true])
    expect(markup.rebuild(markup.units)).toBe(
      '<p>Literal &lt;m id="0"&gt; <em>text</em> run <code>x</code></p>',
    )
    const code = createHtmlTranslationPlan(
      "<p>Literal &lt;/CODE&gt; <strong>text</strong> <code>secret</code></p>",
    )
    expect(code.units).toEqual(['Literal </CODE> <m id="0">text</m>'])
    expect(code.batchHasInlineCode).toEqual([false])
    expect(code.rebuild(code.units)).toBe(
      "<p>Literal &lt;/CODE&gt; <strong>text</strong> <code>secret</code></p>",
    )
  })

  it("keeps nested spans atomic, resets ids per chunk, and descends into oversized or multi-paragraph elements", () => {
    const before = "a".repeat(1450)
    const after = "b".repeat(1100)
    const source = `<p><i>${before}</i> <a href="keep"><em>${after}</em><code>x</code></a> end.</p>`
    const plan = createHtmlTranslationPlan(source)
    const second = `<m id="0"><m id="1">${after}</m><code id="0">x</code></m> end.`
    expect(plan.units).toEqual([`<m id="0">${before}</m>`, second])
    expect(splitTranslationParagraph(before + second)).toEqual([before, second])
    expect(plan.rebuild(plan.units)).toBe(source)
    for (const text of ["a".repeat(3000), "first\n\nsecond", "<b>x</b>".repeat(200)]) {
      const html = `<p><em>${text}</em></p>`
      const large = createHtmlTranslationPlan(html)
      expect(large.batches.length).toBeGreaterThan(1)
      expect(large.units.every((value) => value.length <= 2000)).toBe(true)
      expect(large.rebuild(large.units)).toBe(html)
    }
  })
})
