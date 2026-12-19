import { afterEach, describe, expect, it } from "vitest"

import {
  createIntlSegmenterTokenizer,
  englishTokenizer,
  getLanguageTokenizer,
  listRegisteredTokenizerLangs,
  normalizeLanguageCode,
  parseEcdictExchange,
  registerLanguageTokenizer,
  stripWord,
  unregisterLanguageTokenizer,
} from "./tokenizer"

describe("dictionary tokenizer & lemmatizer", () => {
  afterEach(() => {
    unregisterLanguageTokenizer("ja")
    unregisterLanguageTokenizer("ko")
  })

  it("normalizes language codes, stripWord keys, and English punctuation", () => {
    expect(normalizeLanguageCode("en-US")).toBe("en")
    expect(normalizeLanguageCode("JA_jp")).toBe("ja")
    expect(stripWord("Long-Time!")).toBe("longtime")
    expect(englishTokenizer.normalize("  “Flywheel,”  ")).toBe("flywheel")
    expect(englishTokenizer.normalize("self\u2014driving")).toBe("self-driving")
    expect(englishTokenizer.normalize("don\u2019t")).toBe("don't")
  })

  it("tokenizes English text with accurate offsets", () => {
    const text = "We're building self-driving flywheels, aren't we?"
    const tokens = englishTokenizer.tokenize(text)
    expect(tokens.map((t) => t.normalized)).toEqual([
      "we're",
      "building",
      "self-driving",
      "flywheels",
      "aren't",
      "we",
    ])
    for (const token of tokens) {
      expect(text.slice(token.start, token.end)).toBe(token.text)
    }
  })

  it("expands English contractions and possessives", () => {
    expect(englishTokenizer.expandContractions("don't")).toEqual(["do", "not"])
    expect(englishTokenizer.expandContractions("won't")).toEqual(["will", "not"])
    expect(englishTokenizer.expandContractions("we're")).toEqual(["we", "be"])
    expect(englishTokenizer.expandContractions("flywheel's")).toEqual(["flywheel"])
    expect(englishTokenizer.expandContractions("teachers'")).toEqual(["teachers"])
  })

  it("lemmatizes irregulars and morphological inflections cleanly", () => {
    expect(englishTokenizer.lemmatize("ran")).toBe("run")
    expect(englishTokenizer.lemmatize("went")).toBe("go")
    expect(englishTokenizer.lemmatize("children")).toBe("child")
    expect(englishTokenizer.lemmatize("analyses")).toBe("analysis")
    expect(englishTokenizer.lemmatize("better")).toBe("good")
    expect(englishTokenizer.lemmatize("easier")).toBe("easy")
    expect(englishTokenizer.lemmatize("easiest")).toBe("easy")
    expect(englishTokenizer.lemmatize("flywheels")).toBe("flywheel")
    expect(englishTokenizer.lemmatize("flywheel's")).toBe("flywheel")
    expect(englishTokenizer.lemmatize("teachers'")).toBe("teacher")
    expect(englishTokenizer.lemmatize("stopping")).toBe("stop")
    expect(englishTokenizer.lemmatize("walked")).toBe("walk")
    expect(englishTokenizer.lemmatize("perceived")).toBe("perceive")
    expect(englishTokenizer.lemmatize("making")).toBe("make")
    expect(englishTokenizer.lemmatize("faster")).toBe("fast")
    expect(englishTokenizer.lemmatize("nicer")).toBe("nice")
    expect(englishTokenizer.lemmatize("boxes")).toBe("box")
    expect(englishTokenizer.lemmatize("flies")).toBe("fly")
    expect(englishTokenizer.lemmatize("dying")).toBe("die")
    expect(englishTokenizer.lemmatize("ran out")).toBe("run out")
  })

  it("prefers authoritative lookupLemma callback over rule fallback", () => {
    const customTable: Record<string, string> = {
      saw: "see",
      left: "leave",
    }
    expect(englishTokenizer.lemmatize("saw", (f) => customTable[f] ?? null)).toBe("see")
    expect(englishTokenizer.lemmatize("left", (f) => customTable[f] ?? null)).toBe("leave")
  })

  it("parses ECDICT exchange strings in both base and inflected directions", () => {
    expect(parseEcdictExchange("d:perceived/p:perceived/3:perceives/i:perceiving")).toEqual({
      forms: [
        { type: "d", word: "perceived" },
        { type: "p", word: "perceived" },
        { type: "3", word: "perceives" },
        { type: "i", word: "perceiving" },
      ],
    })
    expect(parseEcdictExchange("0:run/1:p")).toEqual({
      lemma: "run",
      formCodes: "p",
      forms: [],
    })
  })

  it("supports registering custom language tokenizers for future ja/ko packs", () => {
    const jaTokenizer = createIntlSegmenterTokenizer("ja", {
      lemmatizeHook: (word) => (word === "食べた" ? ["食べる"] : []),
    })
    registerLanguageTokenizer(jaTokenizer)

    expect(listRegisteredTokenizerLangs()).toContain("ja")
    const resolved = getLanguageTokenizer("ja-JP")
    expect(resolved.lang).toBe("ja")
    expect(resolved.lemmatize("食べた")).toBe("食べる")
    expect(resolved.tokenize("日本語の勉強").length).toBeGreaterThan(0)
  })
})
