// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest"

import { getArticleSelectionOffsets, getSelectionParagraphContext } from "./simple-text-selection"

const renderArticle = (html: string) => {
  document.body.innerHTML = `<article>${html}</article>`
  return document.querySelector("article")!
}

describe("getArticleSelectionOffsets", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
  })

  const bilingualHtml =
    "<p>First original para. Repeat here.</p>" +
    '<p data-suhui-translation="true">第一段译文。重复词在这里。</p>' +
    "<p>Second original para. Repeat here.</p>" +
    '<p data-suhui-translation="true">第二段译文。重复词在这里。</p>'

  it("uses only original-layer context for original selections in bilingual mode", () => {
    const article = renderArticle(bilingualHtml)
    const secondOriginal = article.querySelectorAll("p")[2]!
    const textNode = secondOriginal.firstChild as Text
    const start = textNode.data.indexOf("Repeat")
    const range = document.createRange()
    range.setStart(textNode, start)
    range.setEnd(textNode, start + "Repeat".length)

    const result = getArticleSelectionOffsets(article, range)
    expect(result.crossesTranslationBoundary).toBeUndefined()
    expect(result.prefix).toBe("First original para. Repeat here. Second original para. ")
    expect(result.suffix).toBe(" here.")
  })

  it("uses only translation-layer context for translated selections in bilingual mode", () => {
    const article = renderArticle(bilingualHtml)
    const secondTranslation = article.querySelectorAll("p")[3]!
    const textNode = secondTranslation.firstChild as Text
    const start = textNode.data.indexOf("重复词")
    const range = document.createRange()
    range.setStart(textNode, start)
    range.setEnd(textNode, start + "重复词".length)

    const result = getArticleSelectionOffsets(article, range)
    expect(result.crossesTranslationBoundary).toBeUndefined()
    expect(result.prefix).toBe("第一段译文。重复词在这里。 第二段译文。")
    expect(result.suffix).toBe("在这里。")
  })

  it("treats triple-click ending at offset 0 of the next original paragraph as pure translation", () => {
    const article = renderArticle(bilingualHtml)
    const firstTranslation = article.querySelectorAll("p")[1]!
    const nextOriginal = article.querySelectorAll("p")[2]!
    const range = document.createRange()
    range.setStart(firstTranslation.firstChild!, 0)
    range.setEnd(nextOriginal.firstChild!, 0)

    const result = getArticleSelectionOffsets(article, range)
    expect(result.crossesTranslationBoundary).toBeUndefined()
    expect(result.startOffset).toBe(0)
    expect(result.endOffset).toBe("第一段译文。重复词在这里。".length)
    expect(result.suffix).toBe(" 第二段译文。重复词在这里。")
  })

  it("flags selections that span both original and translated paragraphs", () => {
    const article = renderArticle(bilingualHtml)
    const firstOriginal = article.querySelectorAll("p")[0]!
    const firstTranslation = article.querySelectorAll("p")[1]!
    const range = document.createRange()
    range.setStart(firstOriginal.firstChild!, 0)
    range.setEnd(firstTranslation.firstChild!, 4)

    const result = getArticleSelectionOffsets(article, range)
    expect(result).toEqual({ crossesTranslationBoundary: true })
  })
})

describe("getSelectionParagraphContext", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
  })

  const selectIn = (element: Element, text: string) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    for (
      let node = walker.nextNode() as Text | null;
      node;
      node = walker.nextNode() as Text | null
    ) {
      const start = node.data.indexOf(text)
      if (start === -1) continue
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + text.length)
      return range
    }
    throw new Error(`text not found: ${text}`)
  }

  const paragraphPair =
    "<p>Browsers send   <strong>cookies</strong>\n with every request.</p>" +
    '<p data-suhui-translation="true">浏览器会在每次请求时发送 <strong>饼干</strong>。</p>'

  it("uses the selected original paragraph for both texts", () => {
    const article = renderArticle(paragraphPair)
    const range = selectIn(article.querySelector("strong")!, "cookies")

    expect(getSelectionParagraphContext(article, range)).toEqual({
      isTranslation: false,
      paragraphText: "Browsers send cookies with every request.",
      originalParagraphText: "Browsers send cookies with every request.",
    })
  })

  it("maps a translated paragraph back to its source sibling", () => {
    const article = renderArticle(paragraphPair)
    const range = selectIn(article.querySelectorAll("p")[1]!, "饼干")

    expect(getSelectionParagraphContext(article, range)).toEqual({
      isTranslation: true,
      paragraphText: "浏览器会在每次请求时发送 饼干。",
      originalParagraphText: "Browsers send cookies with every request.",
    })
  })

  it("excludes nested translations from an original list item", () => {
    const article = renderArticle(
      "<ul><li>Clear the <code>cookie</code> store" +
        '<div data-suhui-translation="true">清除 <code>cookie</code> 存储</div></li></ul>',
    )
    const range = selectIn(article.querySelector("li > code")!, "cookie")

    expect(getSelectionParagraphContext(article, range)).toEqual({
      isTranslation: false,
      paragraphText: "Clear the cookie store",
      originalParagraphText: "Clear the cookie store",
    })
  })

  it("maps a nested list-item translation back to its parent text", () => {
    const article = renderArticle(
      "<ul><li>Clear the <code>cookie</code> store" +
        '<div data-suhui-translation="true">清除饼干存储</div></li></ul>',
    )
    const range = selectIn(article.querySelector("[data-suhui-translation]")!, "饼干")

    expect(getSelectionParagraphContext(article, range)).toEqual({
      isTranslation: true,
      paragraphText: "清除饼干存储",
      originalParagraphText: "Clear the cookie store",
    })
  })

  it("maps a nested paragraph pair inside a list item to its sibling paragraph", () => {
    const article = renderArticle(
      '<ul><li><p>First cookie</p><p data-suhui-translation="true">第一个饼干</p>' +
        "<p>Second paragraph</p></li></ul>",
    )
    const range = selectIn(article.querySelector("[data-suhui-translation]")!, "饼干")

    expect(getSelectionParagraphContext(article, range)).toMatchObject({
      isTranslation: true,
      originalParagraphText: "First cookie",
    })
  })
})
