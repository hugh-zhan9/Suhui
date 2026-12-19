// @vitest-environment happy-dom

import type { RuntimeVocabEchoItem } from "@suhui/store/runtime/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  extractSurroundingSentence,
  hasVocabTracebackParams,
  lemmatizeEnglish,
  lemmatizeEnglishCandidates,
  normalizeEnglishText,
  readVocabTracebackParams,
  scanArticleForVocabEchoes,
  speakOfflineText,
  stripVocabTracebackParams,
} from "./vocab-echo"

const makeEchoItem = (
  overrides: Partial<RuntimeVocabEchoItem> & Pick<RuntimeVocabEchoItem, "id" | "term" | "lemma">,
): RuntimeVocabEchoItem => ({
  lang: "en",
  phonetic: null,
  dictSummary: null,
  aiNote: null,
  status: "new",
  contexts: [],
  ...overrides,
})

const renderArticle = (html: string) => {
  document.body.innerHTML = `<article>${html}</article>`
  return document.querySelector("article")!
}

describe("vocab-echo lemmatizer & normalizer", () => {
  it("normalizes curly quotes, dashes, and edge punctuation", () => {
    expect(normalizeEnglishText("  “Flywheel’s”  ")).toBe("flywheel's")
    expect(normalizeEnglishText("long—term!")).toBe("long-term")
    expect(normalizeEnglishText("teachers’")).toBe("teachers'")
  })

  it("lemmatizes irregular verbs, nouns, adjectives, and regular inflections", () => {
    expect(lemmatizeEnglish("ran")).toBe("run")
    expect(lemmatizeEnglish("running")).toBe("run")
    expect(lemmatizeEnglish("perceived")).toBe("perceive")
    expect(lemmatizeEnglish("making")).toBe("make")
    expect(lemmatizeEnglish("children")).toBe("child")
    expect(lemmatizeEnglish("analyses")).toBe("analysis")
    expect(lemmatizeEnglish("better")).toBe("good")
    expect(lemmatizeEnglishCandidates("stopped")).toContain("stop")
    expect(lemmatizeEnglishCandidates("flywheel's")).toContain("flywheel")
    expect(lemmatizeEnglishCandidates("ran out")).toContain("run out")
    expect(lemmatizeEnglishCandidates("business models")).toContain("business model")
  })
})

describe("scanArticleForVocabEchoes", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
  })

  it("matches inflected single words and multi-word phrases longest-first without mutating DOM", () => {
    const html =
      "<p>We <em>ran</em> out of ideas while perceiving long-term business models. Then we ran fast.</p>"
    const article = renderArticle(html)
    const beforeHtml = article.innerHTML

    const items = [
      makeEchoItem({ id: "v-run", term: "run", lemma: "run" }),
      makeEchoItem({ id: "v-run-out", term: "run out", lemma: "run out" }),
      makeEchoItem({ id: "v-perceive", term: "perceive", lemma: "perceive" }),
      makeEchoItem({ id: "v-long-term", term: "long term", lemma: "long term" }),
      makeEchoItem({ id: "v-bm", term: "business model", lemma: "business model" }),
    ]

    const matches = scanArticleForVocabEchoes(article, items)

    expect(article.innerHTML).toBe(beforeHtml)
    expect(matches.map((m) => [m.vocabId, m.matchedText, m.range.toString()])).toEqual([
      ["v-run-out", "ran out", "ran out"],
      ["v-perceive", "perceiving", "perceiving"],
      ["v-long-term", "long-term", "long-term"],
      ["v-bm", "business models", "business models"],
      ["v-run", "ran", "ran"],
    ])
    expect(matches[0]!.sentence).toBe(
      "We ran out of ideas while perceiving long-term business models.",
    )
    expect(matches[4]!.sentence).toBe("Then we ran fast.")
  })

  it("skips SCRIPT, STYLE, NOSCRIPT, PRE, CODE, SVG, MATH, and bilingual translation elements", () => {
    const article = renderArticle(
      `<style>.resilient { color: red; }</style>` +
        `<script>const resilient = true</script>` +
        `<noscript>resilient fallback</noscript>` +
        `<pre><code>const resilient = 1</code></pre>` +
        `<p>Use <code>resilient</code> systems and stay resilient.</p>` +
        `<p data-suhui-translation="true">使用 resilient 译文系统。</p>` +
        `<svg><text>resilient svg</text></svg>` +
        `<math><mi>resilient</mi></math>`,
    )

    const matches = scanArticleForVocabEchoes(article, [
      makeEchoItem({ id: "v-resilient", term: "resilient", lemma: "resilient" }),
    ])

    expect(matches).toHaveLength(1)
    expect(matches[0]!.matchedText).toBe("resilient")
    expect(matches[0]!.sentence).toBe("Use resilient systems and stay resilient.")
  })

  it("does not join phrases across inline <code>, <br>, or paragraph boundaries", () => {
    const article = renderArticle(
      `<p>We ran <code>x</code> out.</p>` + `<p>We ran<br>out.</p>` + `<p>We ran</p><p>out.</p>`,
    )

    const matches = scanArticleForVocabEchoes(article, [
      makeEchoItem({ id: "v-run-out", term: "run out", lemma: "run out" }),
    ])

    expect(matches).toEqual([])
  })

  it("extracts exact sentences for repeated echoes around inline <code>", () => {
    const article = renderArticle(
      `<p>Use <code>foo</code> and run quickly. Another run happens later.</p>`,
    )

    const matches = scanArticleForVocabEchoes(article, [
      makeEchoItem({ id: "v-run", term: "run", lemma: "run" }),
    ])

    expect(matches).toHaveLength(2)
    expect(matches[0]!.sentence).toBe("Use foo and run quickly.")
    expect(matches[1]!.sentence).toBe("Another run happens later.")
  })

  it("ignores non-English and mastered items", () => {
    const article = renderArticle(`<p>Resilient systems thrive.</p>`)
    const matches = scanArticleForVocabEchoes(article, [
      makeEchoItem({ id: "v-ja", lang: "ja", term: "resilient", lemma: "resilient" }),
      makeEchoItem({
        id: "v-mastered",
        term: "thrive",
        lemma: "thrive",
        status: "mastered" as unknown as RuntimeVocabEchoItem["status"],
      }),
    ])
    expect(matches).toEqual([])
  })
})

describe("extractSurroundingSentence", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
  })

  it("extracts the full containing sentence without splitting on abbreviations or decimals", () => {
    const article = renderArticle(
      `<p>First sentence here. Dr. Smith measured 3.14 units (e.g. a salient shift) in the lab. Third sentence.</p>`,
    )
    const textNode = article.querySelector("p")!.firstChild as Text
    const start = textNode.data.indexOf("salient")
    const range = document.createRange()
    range.setStart(textNode, start)
    range.setEnd(textNode, start + "salient".length)

    const ctx = extractSurroundingSentence(article, range)
    expect(ctx.sentence).toBe("Dr. Smith measured 3.14 units (e.g. a salient shift) in the lab.")
    expect(ctx.translation).toBeNull()
  })

  it("captures paired bilingual sibling translation paragraph", () => {
    const article = renderArticle(
      `<p>First sentence. We build <strong>resilient</strong> tools for daily reading.</p>` +
        `<p class="suhui-bilingual-translation" data-suhui-translation="true" lang="zh-CN">第一句。我们为日常阅读打造有韧性的工具。</p>`,
    )
    const strongText = article.querySelector("strong")!.firstChild as Text
    const range = document.createRange()
    range.setStart(strongText, 0)
    range.setEnd(strongText, strongText.data.length)

    const ctx = extractSurroundingSentence(article, range)
    expect(ctx.sentence).toBe("We build resilient tools for daily reading.")
    expect(ctx.translation).toBe("第一句。我们为日常阅读打造有韧性的工具。")
  })

  it("captures child bilingual translation inside <li> without polluting original sentence", () => {
    const article = renderArticle(
      `<ul><li>Keep local caches warm.<div class="suhui-bilingual-translation" data-suhui-translation="true">保持本地缓存预热。</div></li></ul>`,
    )
    const liText = article.querySelector("li")!.firstChild as Text
    const start = liText.data.indexOf("caches")
    const range = document.createRange()
    range.setStart(liText, start)
    range.setEnd(liText, start + "caches".length)

    const ctx = extractSurroundingSentence(article, range)
    expect(ctx.sentence).toBe("Keep local caches warm.")
    expect(ctx.paragraph).toBe("Keep local caches warm.")
    expect(ctx.translation).toBe("保持本地缓存预热。")
  })
})

describe("speakOfflineText", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("invokes speechSynthesis with a matching local voice and cancels prior speech", () => {
    const cancel = vi.fn()
    const speak = vi.fn()
    const localEnVoice = {
      lang: "en-US",
      localService: true,
      name: "Samantha",
    } as SpeechSynthesisVoice
    const remoteEnVoice = {
      lang: "en-US",
      localService: false,
      name: "Cloud",
    } as SpeechSynthesisVoice
    const getVoices = vi.fn(() => [remoteEnVoice, localEnVoice])

    class MockUtterance {
      text: string
      lang = ""
      rate = 1
      voice: SpeechSynthesisVoice | null = null
      constructor(text: string) {
        this.text = text
      }
    }

    vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance)
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: { cancel, speak, getVoices },
    })

    expect(speakOfflineText("  resilient  ", "en")).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
    expect(speak).toHaveBeenCalledOnce()
    const utterance = speak.mock.calls[0]![0] as MockUtterance
    expect(utterance.text).toBe("resilient")
    expect(utterance.lang).toBe("en-US")
    expect(utterance.voice).toBe(localEnVoice)
  })

  it("returns false cleanly when speechSynthesis is unavailable or text is blank", () => {
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: undefined,
    })
    expect(speakOfflineText("resilient")).toBe(false)
    expect(speakOfflineText("   ")).toBe(false)
  })
})

describe("traceback URL query helpers", () => {
  it("parses and strips vocab traceback query parameters while preserving other params", () => {
    const search = "?foo=1&vocabContext=ctx-9&vocabQuote=run%20out&vocabSource=readability&bar=2"
    expect(hasVocabTracebackParams(search)).toBe(true)
    expect(readVocabTracebackParams(search)).toEqual({
      contextId: "ctx-9",
      quote: "run out",
      source: "readability",
    })
    expect(stripVocabTracebackParams(search)).toBe("?foo=1&bar=2")
    expect(stripVocabTracebackParams("?vocabContext=ctx-9")).toBe("")
  })
})
