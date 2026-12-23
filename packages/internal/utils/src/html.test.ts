import type { Root, RootContent } from "hast"
import { describe, expect, it } from "vitest"

import { parseHtml, parseHtmlToHast } from "./html"

describe("translation presentation metadata", () => {
  it.each([false, true])(
    "preserves only the translation marker while retaining sanitization (noMedia: %s)",
    (noMedia) => {
      const tree = parseHtmlToHast(
        '<p data-suhui-translation="true" onclick="alert(1)">Translation<a href="javascript:alert(1)">link</a></p><p data-suhui-translation="arbitrary">Source</p><script>alert(1)</script>',
        { noMedia },
      )
      const output = JSON.stringify(tree)
      expect(output).toContain('"dataSuhuiTranslation":"true"')
      expect(output).not.toMatch(/onclick|onClick|javascript:|arbitrary|"tagName":"script"/)
    },
  )
  it("allows only a batch marker with a session id, leaving script/event filtering intact", () => {
    const id = "00000000-0000-0000-0000-000000000000:content:2"
    const tree = parseHtmlToHast(
      `<span data-suhui-translation-retry="${id}" onclick="alert(1)"></span><span data-suhui-translation-retry="arbitrary"></span>`,
    )
    const output = JSON.stringify(tree)
    expect(output).toContain(`"dataSuhuiTranslationRetry":"${id}"`)
    expect(output).not.toMatch(/onclick|onClick|arbitrary/)
  })

  it.each([false, true])(
    "preserves only the reactions article meta marker without broadening sanitization (noMedia: %s)",
    (noMedia) => {
      const tree = parseHtmlToHast(
        '<p data-suhui-article-meta="reactions" onclick="alert(1)"><strong>Reactions</strong> 👍 27</p><p data-suhui-article-meta="arbitrary">Other</p>',
        { noMedia },
      )
      const output = JSON.stringify(tree)
      expect(output).toContain('"dataSuhuiArticleMeta":"reactions"')
      expect(output).not.toMatch(/onclick|onClick|arbitrary/)
    },
  )
})

describe("Mermaid code block metadata", () => {
  it.each([false, true])(
    "retains only diagram pre classes without broadening sanitization (noMedia: %s)",
    (noMedia) => {
      const tree = parseHtmlToHast(
        '<pre class="not-prose mermaid injected" style="color:red" onclick="alert(1)">graph TD; A--&gt;B</pre><pre class="language-mermaid extra">graph TD; C--&gt;D</pre><pre><code class="language-mermaid">graph TD; E--&gt;F</code></pre><script>alert(1)</script>',
        { noMedia },
      )
      const output = JSON.stringify(tree)
      if (noMedia) {
        expect(output).not.toContain("mermaid")
        expect(output).toContain("graph TD; A-->B")
      } else {
        expect(output).toContain('"className":["mermaid"]')
        expect(output).toContain('"className":["language-mermaid"]')
      }
      expect(output).not.toMatch(
        /injected|not-prose|extra|color:red|onClick|onclick|"tagName":"script"/,
      )
    },
  )
})

describe("links in plain text", () => {
  const linkOf = (html: string) => {
    const result = parseHtml(html)
    const links: Array<{ href: unknown; text: string }> = []
    const walk = (node: any) => {
      if (node.type === "element" && node.tagName === "a") {
        links.push({ href: node.properties.href, text: node.children[0]?.value })
      }
      node.children?.forEach(walk)
    }
    walk(result.hastTree)
    return { links, text: result.toText() }
  }

  it.each([
    ["<p>Read it at https://example.com/post.</p>", "https://example.com/post"],
    ["<p>Is it https://example.com/post?</p>", "https://example.com/post"],
    ["<p>Sources: https://example.com/a, https://example.com/b</p>", "https://example.com/a"],
    ["<p>The paper (https://example.com/paper) says so</p>", "https://example.com/paper"],
    ["<p>原文链接：https://example.com/post，欢迎阅读。</p>", "https://example.com/post"],
    ["<p>详见https://example.com/post。</p>", "https://example.com/post"],
  ])("leaves the punctuation after the URL out of the link: %s", (html, href) => {
    const { links, text } = linkOf(html)

    expect(links[0]).toEqual({ href, text: href })
    expect(text).toBe(html.replaceAll(/<\/?p>/g, ""))
  })

  it("keeps parentheses that belong to the URL", () => {
    const href = "https://en.wikipedia.org/wiki/Rust_(programming_language)"

    expect(linkOf(`<p>See ${href}.</p>`).links).toEqual([{ href, text: href }])
  })
})

describe("style elements in SVG and MathML", () => {
  const styleTextsOf = (html: string) => {
    const texts: string[][] = []
    const walk = (node: Root | RootContent) => {
      if (node.type === "element" && node.tagName === "style") {
        texts.push(node.children.map((child) => (child.type === "text" ? child.value : child.type)))
      }
      if ("children" in node) node.children.forEach(walk)
    }
    walk(parseHtml(html).hastTree)
    return texts
  }

  it("keeps an SVG style element that holds CSS text", () => {
    const css = ".a > .b { fill: red }"

    expect(
      styleTextsOf(`<svg><style>${css}</style><rect width="1" height="1"></rect></svg>`),
    ).toEqual([[css]])
  })

  it.each([
    ["encoded markup", `<svg><style>&lt;img src="x"&gt;</style></svg>`],
    ["encoded markup in a nested element", `<svg><g><style>&lt;img src="x"&gt;</style></g></svg>`],
    [
      "markup moved up from foreignObject",
      `<svg><foreignObject><style><img src="x"></style></foreignObject></svg>`,
    ],
    ["markup moved up from a MathML element", `<math><mi><style><img src="x"></style></mi></math>`],
    ["an element", `<svg><style><a href="https://example.com/">a</a></style></svg>`],
  ])("drops a style element holding %s", (_, html) => {
    expect(styleTextsOf(`<p>Text</p>${html}`)).toEqual([])
  })

  it("leaves style elements outside SVG and MathML alone", () => {
    const css = `.a::after { content: "<" }`

    expect(styleTextsOf(`<style>${css}</style><p>Text</p>`)).toEqual([[css]])
  })
})

describe("figure and figcaption", () => {
  it("preserves figcaption blocks including bilingual translation captions", () => {
    const tree = parseHtmlToHast(
      '<figure><svg viewBox="0 0 10 10"></svg><figcaption>A sketch.</figcaption><figcaption data-suhui-translation="true">一个草图。</figcaption></figure>',
    )
    const output = JSON.stringify(tree)
    expect(output).toContain('"tagName":"figure"')
    expect(output).toContain('"tagName":"figcaption"')
    expect(output).toContain('"dataSuhuiTranslation":"true"')
  })
})
