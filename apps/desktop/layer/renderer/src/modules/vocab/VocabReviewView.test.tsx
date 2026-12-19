import appZhCn from "@locales/app/zh-CN.json"
import { FeedViewType } from "@suhui/constants"
import type {
  RuntimeVocabDueReviewItem,
  VocabContextWithEntry,
  VocabReviewRating,
} from "@suhui/store/runtime"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { VocabReviewView } from "./VocabReviewView"

const { listDueForReview, reviewVocab, navigateEntry, toastError, toastInfo } = vi.hoisted(() => ({
  listDueForReview: vi.fn(),
  reviewVocab: vi.fn(),
  navigateEntry: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const raw = (appZhCn as Record<string, string>)[key] ?? key
      if (!params) return raw
      return raw.replaceAll(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ""))
    },
  }),
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    vocab: {
      listDueForReview,
      review: reviewVocab,
    },
  },
}))

vi.mock("@suhui/store/subscription/getter", () => ({
  getSubscriptionByFeedId: () => {},
}))

vi.mock("~/hooks/biz/useNavigateEntry", () => ({
  useNavigateEntry: () => navigateEntry,
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    error: toastError,
    info: toastInfo,
  },
}))

vi.mock("@suhui/components/ui/button/index.js", () => ({
  Button: ({ children, variant: _variant, size: _size, buttonClassName, ...props }: any) => (
    <button type="button" className={buttonClassName} {...props}>
      {children}
    </button>
  ),
}))

const makeContext = (overrides: Partial<VocabContextWithEntry> = {}): VocabContextWithEntry => ({
  id: "ctx-1",
  vocabId: "v1",
  entryId: "entry-1",
  source: "rss",
  sentence: "It was a serendipitous encounter in Tokyo.",
  translation: "那是在东京的一次意外邂逅。",
  quote: "serendipitous",
  prefix: "It was a ",
  suffix: " encounter",
  startOffset: 9,
  endOffset: 22,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  deletedAt: null,
  articleId: "entry-1",
  articleTitle: "Notes from Tokyo",
  articleUrl: "https://blog.example.com/tokyo",
  feedId: "feed-1",
  feedTitle: "Design Journal",
  feedUrl: "https://blog.example.com/rss.xml",
  ...overrides,
})

const makeSchedule = (
  intervalDays: number,
  status: "new" | "learning" | "mastered" = "learning",
) => ({
  status,
  reviewCount: 1,
  lapses: 0,
  stability: intervalDays,
  difficulty: 5,
  dueAt: Date.now() + Math.round(intervalDays * 86_400_000),
  lastReviewedAt: Date.now(),
  intervalDays,
  retrievability: 1,
})

const makeDueCard = (
  overrides: Partial<RuntimeVocabDueReviewItem> = {},
): RuntimeVocabDueReviewItem => ({
  id: "v1",
  lang: "en",
  term: "serendipitous",
  lemma: "serendipitous",
  phonetic: "ˌser.ənˈdɪp.ɪ.təs",
  dictSummary: "adj. 偶然发现的；机缘巧合的",
  aiNote: "强调令人惊喜的偶然巧合。",
  status: "new",
  reviewCount: 0,
  reviewState: null,
  dueAt: null,
  lastReviewedAt: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  deletedAt: null,
  contexts: [
    makeContext(),
    makeContext({
      id: "ctx-2",
      entryId: "tweet-99",
      source: "x_reply",
      sentence: "Truly serendipitous timing on this launch!",
      quote: "serendipitous",
      articleId: "tweet-99",
      articleTitle: "@alice launch thread",
      articleUrl: "https://x.com/alice/status/99",
      feedId: "feed-x",
      feedTitle: "X Following",
      feedUrl: "x://timeline/following",
    }),
  ],
  schedulePreview: {
    again: makeSchedule(10 / 1440, "learning"),
    hard: makeSchedule(1, "learning"),
    good: makeSchedule(3, "learning"),
    easy: makeSchedule(7, "mastered"),
  },
  ...overrides,
})

describe("VocabReviewView", () => {
  let container: HTMLDivElement
  let root: Root
  let speakSpy: ReturnType<typeof vi.fn>
  let cancelSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    speakSpy = vi.fn()
    cancelSpy = vi.fn()

    const win = document.defaultView!
    Object.defineProperty(win, "speechSynthesis", {
      value: { speak: speakSpy, cancel: cancelSpy },
      configurable: true,
      writable: true,
    })
    vi.stubGlobal("window", win)
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        text: string
        lang = ""
        constructor(text: string) {
          this.text = text
        }
      },
    )

    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    delete (document.defaultView as any).speechSynthesis
    vi.unstubAllGlobals()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const settle = async () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

  const findButton = (predicate: (text: string) => boolean) =>
    Array.from(container.querySelectorAll("button")).find((btn) =>
      predicate(btn.textContent?.trim() ?? ""),
    )

  it("supports highlight/cloze modes, offline TTS, Space flip, traceback, and 1-4 FSRS ratings through completion", async () => {
    const card1 = makeDueCard()
    const card2 = makeDueCard({
      id: "v2",
      term: "ephemeral",
      lemma: "ephemeral",
      phonetic: "ɪˈfem.ər.əl",
      dictSummary: "adj. 短暂的",
      aiNote: null,
      contexts: [
        makeContext({
          id: "ctx-3",
          vocabId: "v2",
          entryId: "entry-2",
          sentence: "Trends on social media are often ephemeral.",
          quote: "ephemeral",
          articleId: "entry-2",
          articleTitle: "Media Essay",
        }),
      ],
    })
    listDueForReview.mockResolvedValue([card1, card2])
    reviewVocab.mockImplementation(async (id: string, rating: VocabReviewRating) => ({
      item: id === "v1" ? card1 : card2,
      schedule: makeSchedule(
        rating === "easy" ? 21 : 3,
        rating === "easy" ? "mastered" : "learning",
      ),
      schedulePreview: card1.schedulePreview,
    }))

    const onClose = vi.fn()
    const onSessionChange = vi.fn()
    const updatedSpy = vi.fn()
    window.addEventListener("suhui:vocab-updated", updatedSpy)

    try {
      await act(async () =>
        root.render(<VocabReviewView onClose={onClose} onSessionChange={onSessionChange} />),
      )
      await settle()

      // Front: highlight mode by default
      expect(container.textContent).toContain("第 1 / 2 张")
      expect(container.querySelector("mark")?.textContent).toBe("serendipitous")
      expect(container.textContent).toContain("Notes from Tokyo")

      // Offline TTS on front should NOT flip the card
      const speakWordBtn = findButton((t) => t.includes("朗读单词"))
      expect(speakWordBtn).toBeDefined()
      await act(async () => speakWordBtn!.click())
      expect(cancelSpy).toHaveBeenCalledTimes(1)
      expect(speakSpy).toHaveBeenCalledWith(
        expect.objectContaining({ text: "serendipitous", lang: "en-US" }),
      )
      expect(container.textContent).toContain("显示答案")

      const speakSentenceBtn = findButton((t) => t.includes("朗读原句"))
      await act(async () => speakSentenceBtn!.click())
      expect(speakSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          text: "It was a serendipitous encounter in Tokyo.",
          lang: "en-US",
        }),
      )

      // Toggle cloze mode
      const clozeBtn = findButton((t) => t === "挖空自测")
      expect(clozeBtn).toBeDefined()
      await act(async () => clozeBtn!.click())
      expect(container.querySelector('[data-testid="vocab-cloze-blank"]')?.textContent).toBe(
        "______",
      )

      // Flip with Spacebar
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }),
        )
      })

      // Back reveals phonetic, meaning, AI note, secondary X context, and FSRS intervals
      expect(container.textContent).toContain("/ˌser.ənˈdɪp.ɪ.təs/")
      expect(container.textContent).toContain("adj. 偶然发现的；机缘巧合的")
      expect(container.textContent).toContain("强调令人惊喜的偶然巧合")
      expect(container.textContent).toContain("Truly serendipitous timing on this launch!")
      expect(container.textContent).toContain("10 分钟")
      expect(container.textContent).toContain("1 天")
      expect(container.textContent).toContain("3 天")
      expect(container.textContent).toContain("7 天")

      // Traceback click on secondary X context navigates to SocialMedia view with query params
      const xTitleBtn = findButton((t) => t === "@alice launch thread")
      expect(xTitleBtn).toBeDefined()
      await act(async () => xTitleBtn!.click())
      expect(navigateEntry).toHaveBeenCalledWith({
        entryId: "tweet-99?vocabContext=ctx-2&vocabSource=x_reply&vocabQuote=serendipitous",
        feedId: "feed-x",
        view: FeedViewType.SocialMedia,
        backPath: "/vocabulary",
      })

      // Rate card 1 via keyboard shortcut "3" (good)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }))
      })
      await settle()
      expect(reviewVocab).toHaveBeenCalledWith("v1", "good")
      expect(updatedSpy).toHaveBeenCalledTimes(1)
      expect(onSessionChange).toHaveBeenCalledTimes(1)

      // Now on card 2
      expect(container.textContent).toContain("第 2 / 2 张")

      // Flip card 2 via button and click "4 已掌握"
      const showAnswerBtn = findButton((t) => t === "显示答案")
      await act(async () => showAnswerBtn!.click())
      const easyBtn = findButton((t) => t.includes("4 已掌握"))
      expect(easyBtn).toBeDefined()
      await act(async () => easyBtn!.click())
      await settle()

      expect(reviewVocab).toHaveBeenCalledWith("v2", "easy")
      expect(container.textContent).toContain("本轮复习已完成")
      expect(container.textContent).toContain("本次共复习 2 个词条")
      expect(container.textContent).toContain("其中 1 个已进入掌握状态")
    } finally {
      window.removeEventListener("suhui:vocab-updated", updatedSpy)
    }
  })

  it("renders calm empty state when no cards are due", async () => {
    listDueForReview.mockResolvedValue([])
    const onClose = vi.fn()

    await act(async () => root.render(<VocabReviewView onClose={onClose} />))
    await settle()

    expect(container.textContent).toContain("今日暂无待复习词条")
    const backBtn = findButton((t) => t === "返回词句本")
    await act(async () => backBtn!.click())
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
