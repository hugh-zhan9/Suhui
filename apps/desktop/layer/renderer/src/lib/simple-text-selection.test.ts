// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest"

import { getArticleSelectionOffsets } from "./simple-text-selection"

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
