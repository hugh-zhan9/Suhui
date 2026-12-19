import { hastToContent, parseHtmlToHast } from "@suhui/utils/html"
import type { Element } from "hast"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { normalizeReaderDarkColors, normalizeReaderSvgColors } from "./reader-dark-colors"

const GEEKPLUX_SVG_HTML = `<figure><svg viewBox="0 0 520 300" role="img" style="display:block;width:100%;max-width:560px;height:auto;overflow:visible"><rect x="70" y="30" width="24" height="220" style="fill:var(--blue);opacity:0.08" /><path d="M70 250H500M70 30V250" style="fill:none;stroke:var(--muted);stroke-width:1" /><text x="62" y="40" style="fill:var(--muted);font-size:16px;text-anchor:end">how hard</text><path d="M70 52 C 81 52, 79 196, 94 198 C 180 212, 360 220, 500 224" style="fill:none;stroke:var(--blue);stroke-width:3;stroke-linecap:round" /><circle cx="70" cy="52" r="6" style="fill:var(--blue)" /><text x="86" y="44" style="fill:var(--ink);font-size:24px;font-style:italic">not today</text></svg><figcaption>A sketch, not data.</figcaption></figure>`

describe("dark article colors", () => {
  it("removes conflicting author colors, even important declarations, while keeping layout and the cached light tree", () => {
    const tree = parseHtmlToHast(
      '<section style="background:#fff"><p style="color:#000!important; background-color:white; font-size:18px; text-align:center">文字</p></section>',
      { renderInlineStyle: true },
    )
    const original = JSON.stringify(tree)
    const dark = normalizeReaderDarkColors(tree)
    const section = dark.children.find(
      (node) => node.type === "element" && node.tagName === "section",
    ) as Element
    const paragraph = section.children.find((node) => node.type === "element") as Element
    expect(paragraph.properties.style).not.toMatch(/color|background/)
    expect(paragraph.properties.style).toContain("font-size: 18px")
    expect(paragraph.properties.style).toContain("text-align: center")
    expect(JSON.stringify(tree)).toBe(original)
  })
  it("preserves image and SVG colors and code syntax highlighting", () => {
    const tree = parseHtmlToHast(
      '<pre><code style="color:red">code</code></pre><svg><path fill="#000" /></svg><img src="https://example.com/image.png" style="background:white">',
      { renderInlineStyle: true },
    )
    const dark = normalizeReaderDarkColors(tree)
    for (const node of tree.children.filter((node) => node.type === "element"))
      expect(dark.children).toContain(node)
  })
})

describe("inline SVG CSS variable fallbacks", () => {
  it("injects readable theme-aware fallbacks for bare CSS vars in SVG diagrams without mutating the cached tree", () => {
    const tree = parseHtmlToHast(GEEKPLUX_SVG_HTML, { renderInlineStyle: true })
    const original = JSON.stringify(tree)

    const darkTree = normalizeReaderSvgColors(normalizeReaderDarkColors(tree), true)
    const darkMarkup = renderToStaticMarkup(hastToContent(darkTree))
    expect(darkMarkup).toContain("fill:var(--blue, #60a5fa)")
    expect(darkMarkup).toContain("stroke:var(--blue, #60a5fa)")
    expect(darkMarkup).toContain("stroke:var(--muted, #9ca3af)")
    expect(darkMarkup).toContain("fill:var(--muted, #9ca3af)")
    expect(darkMarkup).toContain("fill:var(--ink, currentColor)")
    expect(darkMarkup).toContain("opacity:0.08")
    expect(darkMarkup).toContain("<figcaption>A sketch, not data.</figcaption>")

    const lightTree = normalizeReaderSvgColors(tree, false)
    const lightMarkup = renderToStaticMarkup(hastToContent(lightTree))
    expect(lightMarkup).toContain("fill:var(--blue, #2563eb)")
    expect(lightMarkup).toContain("stroke:var(--muted, #6b7280)")
    expect(lightMarkup).toContain("fill:var(--ink, currentColor)")

    expect(JSON.stringify(tree)).toBe(original)
  })

  it("handles SVG presentation attributes and nested SVG style rules while leaving non-paint vars and existing fallbacks untouched", () => {
    const tree = parseHtmlToHast(
      '<svg><style>.curve { stroke: var(--red); font-family: var(--sans); }</style><path stroke="var(--green)" fill="var(--custom, #123456)" style="font-family:var(--mono);stroke-width:var(--w);color:var(--text-muted) !important" /></svg>',
      { renderInlineStyle: true },
    )

    const darkMarkup = renderToStaticMarkup(hastToContent(normalizeReaderSvgColors(tree, true)))
    expect(darkMarkup).toContain("stroke: var(--red, #f87171)")
    expect(darkMarkup).toContain("font-family: var(--sans)")
    expect(darkMarkup).toContain('stroke="var(--green, #4ade80)"')
    expect(darkMarkup).toContain('fill="var(--custom, #123456)"')
    expect(darkMarkup).toContain("font-family:var(--mono)")
    expect(darkMarkup).toContain("stroke-width:var(--w)")
    expect(darkMarkup).toContain("color:var(--text-muted, #9ca3af)")
  })

  it("returns the exact same tree reference when no SVG has bare CSS custom properties", () => {
    const tree = parseHtmlToHast('<p>plain</p><svg><path fill="#000" /></svg>', {
      renderInlineStyle: true,
    })
    expect(normalizeReaderSvgColors(tree, true)).toBe(tree)
  })

  it("avoids host raw-channel variable collisions like --border unless defined inside the SVG", () => {
    const colliding = parseHtmlToHast(
      '<svg><path style="stroke:var(--border)" /><rect style="fill:var(--background)" /></svg>',
      { renderInlineStyle: true },
    )
    const darkMarkup = renderToStaticMarkup(
      hastToContent(normalizeReaderSvgColors(colliding, true)),
    )
    expect(darkMarkup).toContain("stroke:#9ca3af")
    expect(darkMarkup).toContain("fill:#1e1e1e")

    const local = parseHtmlToHast(
      '<svg style="--border:#ff00aa"><path style="stroke:var(--border)" /></svg>',
      { renderInlineStyle: true },
    )
    const localMarkup = renderToStaticMarkup(hastToContent(normalizeReaderSvgColors(local, true)))
    expect(localMarkup).toContain("stroke:var(--border, #9ca3af)")
  })
})
