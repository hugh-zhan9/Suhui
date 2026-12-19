// @vitest-environment happy-dom

import type { VocabItemWithContexts } from "@suhui/shared/vocab"
import type {
  RuntimeDictionaryPackStatus,
  RuntimeVocabLookupResult,
} from "@suhui/store/runtime/types"
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { VOCAB_UPDATED_EVENT } from "~/lib/vocab-echo"

import { VocabLookupPopover } from "./VocabLookupPopover"

const lookupWordSpy = vi.fn()
const getDictionaryPackStatusSpy = vi.fn()
const saveWordSpy = vi.fn()
const addContextSpy = vi.fn()
const updateSpy = vi.fn()
const explainInContextSpy = vi.fn()
const toastSuccessSpy = vi.fn()
const toastErrorSpy = vi.fn()
const openSettingsSpy = vi.fn()

vi.mock("@suhui/components/ui/portal/index.js", () => ({
  RootPortal: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    vocab: {
      lookupWord: (...args: unknown[]) => lookupWordSpy(...args),
      getDictionaryPackStatus: (...args: unknown[]) => getDictionaryPackStatusSpy(...args),
      saveWord: (...args: unknown[]) => saveWordSpy(...args),
      addContext: (...args: unknown[]) => addContextSpy(...args),
      update: (...args: unknown[]) => updateSpy(...args),
      explainInContext: (...args: unknown[]) => explainInContextSpy(...args),
    },
  },
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessSpy(...args),
    error: (...args: unknown[]) => toastErrorSpy(...args),
  },
}))

vi.mock("~/modules/settings/modal/use-setting-modal-hack", () => ({
  useSettingModal: () => openSettingsSpy,
}))

const baseSelection = {
  selectedText: "perceiving",
  startOffset: 12,
  endOffset: 22,
  prefix: "while ",
  suffix: " subtle shifts",
  timestamp: 100,
  rect: { top: 100, right: 200, bottom: 120, left: 100, width: 100, height: 20 },
}

const installedPack: RuntimeDictionaryPackStatus = {
  lang: "en",
  name: "English Core (ECDICT)",
  state: "installed",
  installed: true,
  filePath: "/tmp/en.sqlite",
  fileSizeBytes: 10_000_000,
  entryCount: 50_000,
  version: "1.0.0",
  updatedAt: 1,
  description: "Offline English dictionary",
  source: "ECDICT",
  license: "MIT",
  estimatedSizeBytes: 10_000_000,
  lemmaCount: 20_000,
}

const notInstalledPack: RuntimeDictionaryPackStatus = {
  ...installedPack,
  state: "not_installed",
  installed: false,
  filePath: null,
  fileSizeBytes: null,
  entryCount: null,
}

const makeSavedItem = (overrides: Partial<VocabItemWithContexts> = {}): VocabItemWithContexts => ({
  id: "vocab-1",
  lang: "en",
  term: "perceiving",
  lemma: "perceive",
  phonetic: "pə'si:v",
  dictSummary: "v. 察觉，理解",
  aiNote: null,
  status: "new",
  reviewCount: 0,
  reviewState: null,
  dueAt: null,
  lastReviewedAt: null,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  contexts: [],
  ...overrides,
})

const flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("VocabLookupPopover", () => {
  let container: HTMLDivElement
  let root: Root
  let events: EventTarget

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    events = new EventTarget()
    window.addEventListener = events.addEventListener.bind(events)
    window.removeEventListener = events.removeEventListener.bind(events)
    window.dispatchEvent = events.dispatchEvent.bind(events)
    window.innerWidth = 1024
    window.innerHeight = 768
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)

    lookupWordSpy.mockReset()
    getDictionaryPackStatusSpy.mockReset().mockResolvedValue(installedPack)
    saveWordSpy.mockReset()
    addContextSpy.mockReset()
    updateSpy.mockReset()
    explainInContextSpy.mockReset()
    toastSuccessSpy.mockReset()
    toastErrorSpy.mockReset()
    openSettingsSpy.mockReset()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.body.innerHTML = ""
    vi.unstubAllGlobals()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const findButton = (text: string) =>
    [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes(text),
    ) as HTMLButtonElement

  it("looks up word offline, renders badges/phonetic/translation, speaks offline, and saves word with full context", async () => {
    const lookupRes: RuntimeVocabLookupResult = {
      entry: {
        word: "perceive",
        lemma: "perceive",
        lang: "en",
        phonetic: "pə'si:v",
        pos: "v.",
        translation: "v. 察觉，理解",
        definition: "become aware or conscious of",
        collins: 4,
        oxford: true,
        tag: "cet4",
        frq: 1200,
        exchange: "i:perceiving",
        matchedBy: "lemma_table",
      },
      normalizedTerm: "perceiving",
      lemma: "perceive",
      existingItem: null,
    }
    lookupWordSpy.mockResolvedValue(lookupRes)

    const createdItem = makeSavedItem({
      contexts: [
        {
          id: "ctx-1",
          vocabId: "vocab-1",
          entryId: "entry-1",
          source: "rss",
          sentence: "We keep perceiving subtle shifts.",
          translation: "我们持续察觉细微的变化。",
          quote: "perceiving",
          prefix: "while ",
          suffix: " subtle shifts",
          startOffset: 12,
          endOffset: 22,
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
          articleId: "entry-1",
          articleTitle: "Article",
          articleUrl: "https://example.com",
          feedId: "feed-1",
          feedTitle: "Feed",
          feedUrl: "https://example.com/rss",
        },
      ],
    })
    saveWordSpy.mockResolvedValue({
      item: createdItem,
      context: createdItem.contexts[0],
      created: true,
    })

    const speak = vi.fn()
    const cancel = vi.fn()
    class MockUtterance {
      text: string
      lang = ""
      rate = 1
      voice = null
      constructor(text: string) {
        this.text = text
      }
    }
    vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance)
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: { speak, cancel, getVoices: () => [] },
    })

    const updatedSpy = vi.fn()
    window.addEventListener(VOCAB_UPDATED_EVENT, updatedSpy)

    try {
      await act(async () => {
        root.render(
          <VocabLookupPopover
            entryId="entry-1"
            source="rss"
            selection={baseSelection}
            sentence="We keep perceiving subtle shifts."
            translation="我们持续察觉细微的变化。"
            onClose={vi.fn()}
          />,
        )
        await flushPromises()
      })

      expect(lookupWordSpy).toHaveBeenCalledWith("perceiving", "en")
      expect(container.textContent).toContain("perceive")
      expect(container.textContent).toContain("/pə'si:v/")
      expect(container.textContent).toContain("Collins ★★★★")
      expect(container.textContent).toContain("Oxford")
      expect(container.textContent).toContain("v. 察觉，理解")
      expect(container.textContent).toContain("我们持续察觉细微的变化。")

      // Speak word and sentence offline
      const wordAudioBtn = container.querySelector(
        "button[aria-label='朗读单词']",
      ) as HTMLButtonElement
      const sentenceAudioBtn = container.querySelector(
        "button[aria-label='朗读例句']",
      ) as HTMLButtonElement
      await act(async () => {
        wordAudioBtn.click()
        sentenceAudioBtn.click()
      })
      expect(speak).toHaveBeenCalledTimes(2)
      expect((speak.mock.calls[0]![0] as MockUtterance).text).toBe("perceive")
      expect((speak.mock.calls[1]![0] as MockUtterance).text).toBe(
        "We keep perceiving subtle shifts.",
      )

      // Save word with full sentence + bilingual translation + anchor offsets
      await act(async () => {
        findButton("加入词句本").click()
        await flushPromises()
      })

      expect(saveWordSpy).toHaveBeenCalledWith({
        term: "perceiving",
        lang: "en",
        lemma: "perceive",
        phonetic: "pə'si:v",
        dictSummary: "v. 察觉，理解",
        context: {
          entryId: "entry-1",
          source: "rss",
          sentence: "We keep perceiving subtle shifts.",
          translation: "我们持续察觉细微的变化。",
          quote: "perceiving",
          prefix: "while ",
          suffix: " subtle shifts",
          startOffset: 12,
          endOffset: 22,
        },
      })
      expect(updatedSpy).toHaveBeenCalledOnce()
      expect(container.textContent).toContain("已收录当前例句")
    } finally {
      window.removeEventListener(VOCAB_UPDATED_EVENT, updatedSpy)
    }
  })

  it("shows append-sentence action when word is already saved and calls addContext", async () => {
    const existing = makeSavedItem({
      contexts: [
        {
          id: "ctx-old",
          vocabId: "vocab-1",
          entryId: "entry-0",
          source: "rss",
          sentence: "Old sentence.",
          translation: null,
          quote: "perceive",
          prefix: "",
          suffix: "",
          startOffset: null,
          endOffset: null,
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
          articleId: "entry-0",
          articleTitle: "Old Article",
          articleUrl: null,
          feedId: "feed-1",
          feedTitle: null,
          feedUrl: null,
        },
      ],
    })
    lookupWordSpy.mockResolvedValue({
      entry: null,
      normalizedTerm: "perceiving",
      lemma: "perceive",
      existingItem: existing,
    })
    addContextSpy.mockResolvedValue({
      id: "ctx-new",
      vocabId: "vocab-1",
      entryId: "entry-2",
      source: "readability",
      sentence: "New sentence perceiving change.",
      translation: null,
      quote: "perceiving",
      prefix: "while ",
      suffix: " subtle shifts",
      startOffset: 12,
      endOffset: 22,
      createdAt: 2,
      updatedAt: 2,
      deletedAt: null,
      articleId: "entry-2",
      articleTitle: "New Article",
      articleUrl: null,
      feedId: "feed-1",
      feedTitle: null,
      feedUrl: null,
    })

    await act(async () => {
      root.render(
        <VocabLookupPopover
          entryId="entry-2"
          source="readability"
          selection={baseSelection}
          sentence="New sentence perceiving change."
          onClose={vi.fn()}
        />,
      )
      await flushPromises()
    })

    await act(async () => {
      findButton("追加当前例句").click()
      await flushPromises()
    })

    expect(addContextSpy).toHaveBeenCalledWith("vocab-1", {
      entryId: "entry-2",
      source: "readability",
      sentence: "New sentence perceiving change.",
      translation: null,
      quote: "perceiving",
      prefix: "while ",
      suffix: " subtle shifts",
      startOffset: 12,
      endOffset: 22,
    })
    expect(container.textContent).toContain("已收录当前例句")
  })

  it("prompts to download offline dictionary when pack is missing while allowing AI explain and saving note", async () => {
    getDictionaryPackStatusSpy.mockResolvedValue(notInstalledPack)
    lookupWordSpy.mockResolvedValue({
      entry: null,
      normalizedTerm: "perceiving",
      lemma: "perceive",
      existingItem: null,
    })
    explainInContextSpy.mockResolvedValue({
      explanation: {
        term: "perceiving",
        lang: "en",
        contextMeaning: "在此处指敏锐感知市场趋势变化",
        slangOrNuance: "偏向理性观察",
        grammarNotes: "perceive + sth.",
        examples: ["Investors quickly perceived the shift."],
        rawMarkdown: "**语境含义**：在此处指敏锐感知市场趋势变化",
      },
      savedItem: null,
    })
    saveWordSpy.mockResolvedValue({
      item: makeSavedItem({ aiNote: "**语境含义**：在此处指敏锐感知市场趋势变化" }),
      context: null,
      created: true,
    })

    const onClose = vi.fn()
    await act(async () => {
      root.render(
        <VocabLookupPopover
          entryId="entry-1"
          source="rss"
          selection={baseSelection}
          sentence="We keep perceiving subtle shifts."
          paragraph="We keep perceiving subtle shifts. That matters."
          targetLanguage="zh-CN"
          onClose={onClose}
        />,
      )
      await flushPromises()
    })

    expect(container.textContent).toContain("尚未安装英语离线词典")

    // Run AI contextual explanation even without dictionary pack
    await act(async () => {
      findButton("AI 语境解析").click()
      await flushPromises()
    })

    expect(explainInContextSpy).toHaveBeenCalledWith({
      term: "perceiving",
      sentence: "We keep perceiving subtle shifts.",
      paragraph: "We keep perceiving subtle shifts. That matters.",
      lang: "en",
      targetLanguage: "zh-CN",
    })
    expect(container.textContent).toContain("在此处指敏锐感知市场趋势变化")
    expect(container.textContent).toContain("偏向理性观察")
    expect(container.textContent).toContain("perceive + sth.")
    expect(container.textContent).toContain("Investors quickly perceived the shift.")

    // One-click save AI note creates the word with aiNote
    await act(async () => {
      findButton("保存到词条笔记").click()
      await flushPromises()
    })

    expect(saveWordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        term: "perceiving",
        aiNote: "**语境含义**：在此处指敏锐感知市场趋势变化",
      }),
    )
    expect(container.textContent).toContain("已保存到词条笔记")

    // Clicking settings button opens General settings
    await act(async () => {
      findButton("前往设置下载词库").click()
    })
    expect(openSettingsSpy).toHaveBeenCalledWith("general")
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("updates aiNote via vocab.update when word already exists", async () => {
    const existing = makeSavedItem({ aiNote: "Old note" })
    lookupWordSpy.mockResolvedValue({
      entry: null,
      normalizedTerm: "perceiving",
      lemma: "perceive",
      existingItem: existing,
    })
    explainInContextSpy.mockResolvedValue({
      explanation: {
        term: "perceiving",
        lang: "en",
        contextMeaning: "Fresh explanation",
        slangOrNuance: null,
        grammarNotes: null,
        examples: [],
        rawMarkdown: "Fresh markdown",
      },
      savedItem: null,
    })
    updateSpy.mockResolvedValue(makeSavedItem({ aiNote: "Old note\n\n---\n\nFresh markdown" }))

    await act(async () => {
      root.render(
        <VocabLookupPopover
          entryId="entry-1"
          source="rss"
          selection={baseSelection}
          sentence="We keep perceiving subtle shifts."
          onClose={vi.fn()}
        />,
      )
      await flushPromises()
    })

    await act(async () => {
      findButton("AI 语境解析").click()
      await flushPromises()
    })

    await act(async () => {
      findButton("保存到词条笔记").click()
      await flushPromises()
    })

    expect(updateSpy).toHaveBeenCalledWith("vocab-1", {
      aiNote: "Old note\n\n---\n\nFresh markdown",
    })
  })
})
