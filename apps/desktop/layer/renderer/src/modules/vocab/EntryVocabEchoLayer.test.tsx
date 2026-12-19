// @vitest-environment happy-dom

import { FeedViewType } from "@suhui/constants"
import type { RuntimeVocabEchoItem } from "@suhui/store/runtime/types"
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME,
  ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME,
  VOCAB_UPDATED_EVENT,
} from "~/lib/vocab-echo"

import { EntryVocabEchoLayer } from "./EntryVocabEchoLayer"

let mockVocabEnabled = true
let mockRouteSearch = ""
const mockSubscriptions = new Map<string, { view: FeedViewType }>()
const navigateSpy = vi.fn()
const listActiveForEchoSpy = vi.fn()
const addContextSpy = vi.fn()
const updateSpy = vi.fn()
const toastSuccessSpy = vi.fn()
const toastErrorSpy = vi.fn()

vi.mock("@suhui/components/ui/portal/index.js", () => ({
  RootPortal: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock("@suhui/components/atoms/route.js", () => ({
  useReadonlyRouteSelector: (selector: (route: { location: { search: string } }) => unknown) =>
    selector({ location: { search: mockRouteSearch } }),
  getReadonlyRoute: () => ({
    location: { pathname: "/timeline/articles/feed-1/entry-1", search: mockRouteSearch, hash: "" },
    params: {},
    searchParams: new URLSearchParams(mockRouteSearch),
  }),
  getStableRouterNavigate: () => navigateSpy,
}))

vi.mock("~/atoms/settings/general", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/atoms/settings/general")>()
  return {
    ...actual,
    useGeneralSettingKey: (key: string) =>
      key === "vocabLearningEnabled" ? mockVocabEnabled : false,
  }
})

vi.mock("@suhui/store/subscription/getter", () => ({
  getSubscriptionByFeedId: (feedId: string) => mockSubscriptions.get(feedId),
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    vocab: {
      listActiveForEcho: (...args: unknown[]) => listActiveForEchoSpy(...args),
      addContext: (...args: unknown[]) => addContextSpy(...args),
      update: (...args: unknown[]) => updateSpy(...args),
    },
  },
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessSpy(...args),
    error: (...args: unknown[]) => toastErrorSpy(...args),
  },
}))

class FakeHighlight {
  ranges: Range[]
  constructor(...ranges: Range[]) {
    this.ranges = ranges
  }
}

const makeEchoItem = (
  overrides: Partial<RuntimeVocabEchoItem> & Pick<RuntimeVocabEchoItem, "id" | "term" | "lemma">,
): RuntimeVocabEchoItem => ({
  lang: "en",
  phonetic: "rɪˈzɪliənt",
  dictSummary: "adj. 有韧性的，能迅速恢复的",
  aiNote: "强调系统在故障下的恢复能力",
  status: "learning",
  contexts: [
    {
      id: "ctx-prev",
      entryId: "entry-old",
      source: "rss",
      sentence: "Prior teams built resilient pipelines.",
      translation: "之前的团队搭建了有韧性的流水线。",
      quote: "resilient",
      articleTitle: "Prior Engineering Notes",
      articleUrl: "https://example.com/old",
      feedId: "feed-1",
      createdAt: 1,
    },
  ],
  ...overrides,
})

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe("EntryVocabEchoLayer", () => {
  let container: HTMLDivElement
  let root: Root
  let registry: Map<string, FakeHighlight>
  let events: EventTarget

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    events = new EventTarget()
    window.addEventListener = events.addEventListener.bind(events)
    window.removeEventListener = events.removeEventListener.bind(events)
    window.dispatchEvent = events.dispatchEvent.bind(events)
    window.innerWidth = 1024
    window.innerHeight = 768
    mockVocabEnabled = true
    mockRouteSearch = ""
    mockSubscriptions.clear()
    registry = new Map()
    vi.stubGlobal("Highlight", FakeHighlight)
    vi.stubGlobal("CSS", { highlights: registry })

    listActiveForEchoSpy.mockReset().mockResolvedValue([])
    addContextSpy.mockReset()
    updateSpy.mockReset()
    navigateSpy.mockReset()
    toastSuccessSpy.mockReset()
    toastErrorSpy.mockReset()

    document.body.innerHTML = `<article><p>Modern teams ran out of patience and built resilient systems.</p></article>`
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await act(async () => root.unmount())
    container.remove()
    document.body.innerHTML = ""
    vi.unstubAllGlobals()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  it("stays completely inactive when vocabLearningEnabled is false", async () => {
    mockVocabEnabled = false
    listActiveForEchoSpy.mockResolvedValue([
      makeEchoItem({ id: "v-1", term: "resilient", lemma: "resilient" }),
    ])

    await act(async () => {
      root.render(<EntryVocabEchoLayer entryId="entry-1" source="rss" />)
      await flushMicrotasks()
    })

    expect(listActiveForEchoSpy).not.toHaveBeenCalled()
    expect(registry.has(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME)).toBe(false)
  })

  it("paints echo underlines via CSS Custom Highlight API and refreshes on vocab-updated event", async () => {
    const firstBatch = [makeEchoItem({ id: "v-1", term: "resilient", lemma: "resilient" })]
    const secondBatch = [
      ...firstBatch,
      makeEchoItem({ id: "v-2", term: "run out", lemma: "run out" }),
    ]
    listActiveForEchoSpy.mockResolvedValueOnce(firstBatch).mockResolvedValueOnce(secondBatch)

    const articleBefore = document.querySelector("article")!.innerHTML

    await act(async () => {
      root.render(<EntryVocabEchoLayer entryId="entry-1" source="rss" />)
      await flushMicrotasks()
    })

    expect(document.querySelector("article")!.innerHTML).toBe(articleBefore)
    const firstPainted = registry.get(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME)
    expect(firstPainted?.ranges.map((r) => r.toString())).toEqual(["resilient"])

    await act(async () => {
      window.dispatchEvent(new CustomEvent(VOCAB_UPDATED_EVENT))
      await flushMicrotasks()
    })

    const secondPainted = registry.get(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME)
    expect(secondPainted?.ranges.map((r) => r.toString())).toEqual(["ran out", "resilient"])
  })

  it("opens floating card on click hit-test, appends current sentence, and clears underline on mark mastered", async () => {
    const item = makeEchoItem({ id: "v-1", term: "resilient", lemma: "resilient" })
    const createdCtx = {
      id: "ctx-current",
      vocabId: "v-1",
      entryId: "entry-1",
      source: "rss" as const,
      sentence: "Modern teams ran out of patience and built resilient systems.",
      translation: null,
      quote: "resilient",
      prefix: "",
      suffix: "",
      startOffset: null,
      endOffset: null,
      createdAt: 2,
      updatedAt: 2,
      deletedAt: null,
      articleId: "entry-1",
      articleTitle: "Current Article",
      articleUrl: null,
      feedId: "feed-1",
      feedTitle: null,
      feedUrl: null,
    }
    let currentDbItems: RuntimeVocabEchoItem[] = [item]
    listActiveForEchoSpy.mockImplementation(async () => currentDbItems)
    addContextSpy.mockImplementation(async () => {
      currentDbItems = [
        {
          ...item,
          contexts: [
            {
              id: createdCtx.id,
              entryId: createdCtx.entryId,
              source: createdCtx.source,
              sentence: createdCtx.sentence,
              translation: createdCtx.translation,
              quote: createdCtx.quote,
              articleTitle: createdCtx.articleTitle,
              articleUrl: createdCtx.articleUrl,
              feedId: createdCtx.feedId,
              createdAt: createdCtx.createdAt,
            },
            ...item.contexts,
          ],
        },
      ]
      return createdCtx
    })
    updateSpy.mockImplementation(async () => {
      currentDbItems = []
      return { ...item, status: "mastered" }
    })

    await act(async () => {
      root.render(<EntryVocabEchoLayer entryId="entry-1" source="rss" />)
      await flushMicrotasks()
    })

    const painted = registry.get(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME)
    expect(painted?.ranges).toHaveLength(1)
    const targetRange = painted!.ranges[0]!
    const fakeRect = {
      top: 120,
      bottom: 140,
      left: 200,
      right: 280,
      width: 80,
      height: 20,
      x: 200,
      y: 120,
      toJSON: () => ({}),
    } as DOMRect
    targetRange.getClientRects = () => [fakeRect] as unknown as DOMRectList

    await act(async () => {
      document.dispatchEvent(
        new MouseEvent("click", { bubbles: true, button: 0, clientX: 220, clientY: 130 }),
      )
      await flushMicrotasks()
    })

    expect(container.textContent).toContain("resilient")
    expect(container.textContent).toContain("adj. 有韧性的，能迅速恢复的")
    expect(container.textContent).toContain("强调系统在故障下的恢复能力")
    expect(container.textContent).toContain("Prior Engineering Notes")

    const findBtn = (label: string) =>
      [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes(label),
      ) as HTMLButtonElement

    // Append current sentence
    await act(async () => {
      findBtn("追加当前例句").click()
      await flushMicrotasks()
    })
    expect(addContextSpy).toHaveBeenCalledWith(
      "v-1",
      expect.objectContaining({
        entryId: "entry-1",
        source: "rss",
        sentence: "Modern teams ran out of patience and built resilient systems.",
        quote: "resilient",
      }),
    )
    expect(container.textContent).toContain("已收录当前例句")

    // Mark mastered clears underline immediately
    await act(async () => {
      findBtn("标为已掌握").click()
      await flushMicrotasks()
    })
    expect(updateSpy).toHaveBeenCalledWith("v-1", { status: "mastered" })
    expect(registry.has(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME)).toBe(false)
    expect(container.querySelector("[role='dialog']")).toBeNull()
  })

  it("opens floating card after a short hover delay over an echoed range", async () => {
    vi.useFakeTimers()
    const item = makeEchoItem({ id: "v-1", term: "resilient", lemma: "resilient" })
    listActiveForEchoSpy.mockResolvedValue([item])

    await act(async () => {
      root.render(<EntryVocabEchoLayer entryId="entry-1" source="rss" />)
      await flushMicrotasks()
    })

    const targetRange = registry.get(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME)!.ranges[0]!
    const fakeRect = {
      top: 120,
      bottom: 140,
      left: 200,
      right: 280,
      width: 80,
      height: 20,
      x: 200,
      y: 120,
      toJSON: () => ({}),
    } as DOMRect
    targetRange.getClientRects = () => [fakeRect] as unknown as DOMRectList

    await act(async () => {
      document.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, buttons: 0, clientX: 220, clientY: 130 }),
      )
    })
    expect(container.querySelector("[role='dialog']")).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(container.querySelector("[role='dialog']")).not.toBeNull()
    expect(container.textContent).toContain("resilient")
  })

  it("handles URL query-param traceback: scrolls into center, pulses 2.5s, and strips transient query params", async () => {
    vi.useFakeTimers()
    mockRouteSearch =
      "?keep=1&vocabContext=ctx-1&vocabQuote=built%20resilient%20systems&vocabSource=rss"

    const p = document.querySelector("article p")!
    const scrollIntoViewSpy = vi.fn()
    p.scrollIntoView = scrollIntoViewSpy

    await act(async () => {
      root.render(<EntryVocabEchoLayer entryId="entry-1" source="rss" />)
      await flushMicrotasks()
    })

    expect(scrollIntoViewSpy).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
      inline: "nearest",
    })
    const pulse = registry.get(ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME)
    expect(pulse?.ranges.map((r) => r.toString())).toEqual(["built resilient systems"])
    expect(navigateSpy).toHaveBeenCalledWith("/timeline/articles/feed-1/entry-1?keep=1", {
      replace: true,
    })

    await act(async () => {
      vi.advanceTimersByTime(2500)
    })
    expect(registry.has(ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME)).toBe(false)
  })

  it("waits for readability source before performing readability traceback", async () => {
    vi.useFakeTimers()
    mockRouteSearch =
      "?vocabContext=ctx-r&vocabQuote=built%20resilient%20systems&vocabSource=readability"

    const p = document.querySelector("article p")!
    const scrollIntoViewSpy = vi.fn()
    p.scrollIntoView = scrollIntoViewSpy

    await act(async () => {
      root.render(<EntryVocabEchoLayer entryId="entry-1" source="rss" />)
      await flushMicrotasks()
    })

    expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    expect(navigateSpy).not.toHaveBeenCalled()

    await act(async () => {
      root.render(<EntryVocabEchoLayer entryId="entry-1" source="readability" />)
      await flushMicrotasks()
    })

    expect(scrollIntoViewSpy).toHaveBeenCalledOnce()
    expect(registry.has(ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME)).toBe(true)
    expect(navigateSpy).toHaveBeenCalledWith("/timeline/articles/feed-1/entry-1", {
      replace: true,
    })
  })

  it("navigates to prior context article/tweet via real navigateEntry with valid timelineId, encoded IDs, and traceback params", async () => {
    mockSubscriptions.set("feed/social-1", { view: FeedViewType.SocialMedia })
    const item = makeEchoItem({
      id: "v-1",
      term: "resilient",
      lemma: "resilient",
      contexts: [
        {
          id: "ctx-rss",
          entryId: "entry/old 1",
          source: "readability",
          sentence: "Prior teams built resilient pipelines.",
          translation: null,
          quote: "resilient",
          articleTitle: "Prior Engineering Notes",
          articleUrl: "https://example.com/old",
          feedId: "feed/1",
          createdAt: 1,
        },
        {
          id: "ctx-x",
          entryId: "tweet-42",
          source: "rss",
          sentence: "Stay resilient on X.",
          translation: null,
          quote: "resilient",
          articleTitle: "Tweet Thread",
          articleUrl: "https://x.com/alice/status/42",
          feedId: null,
          createdAt: 2,
        },
        {
          id: "ctx-sub",
          entryId: "sub-99",
          source: "rss",
          sentence: "Subscription view override.",
          translation: null,
          quote: "resilient",
          articleTitle: "Social Subscription Post",
          articleUrl: "https://example.com/social",
          feedId: "feed/social-1",
          createdAt: 3,
        },
      ],
    })
    listActiveForEchoSpy.mockResolvedValue([item])

    await act(async () => {
      root.render(<EntryVocabEchoLayer entryId="entry-1" source="rss" />)
      await flushMicrotasks()
    })

    const openCard = async () => {
      const targetRange = registry.get(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME)!.ranges[0]!
      const fakeRect = {
        top: 120,
        bottom: 140,
        left: 200,
        right: 280,
        width: 80,
        height: 20,
        x: 200,
        y: 120,
        toJSON: () => ({}),
      } as DOMRect
      targetRange.getClientRects = () => [fakeRect] as unknown as DOMRectList
      await act(async () => {
        document.dispatchEvent(
          new MouseEvent("click", { bubbles: true, button: 0, clientX: 220, clientY: 130 }),
        )
        await flushMicrotasks()
      })
    }

    const clickLink = async (title: string) => {
      const btn = [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes(title),
      ) as HTMLButtonElement
      expect(btn).toBeDefined()
      await act(async () => {
        btn.click()
        await flushMicrotasks()
      })
    }

    await openCard()
    await clickLink("Prior Engineering Notes")
    expect(navigateSpy).toHaveBeenLastCalledWith(
      "/timeline/articles/feed%2F1/entry%2Fold%201?vocabContext=ctx-rss&vocabSource=readability&vocabQuote=resilient",
    )

    await openCard()
    await clickLink("Tweet Thread")
    expect(navigateSpy).toHaveBeenLastCalledWith(
      "/timeline/social-media/all/tweet-42?vocabContext=ctx-x&vocabSource=rss&vocabQuote=resilient",
    )

    await openCard()
    await clickLink("Social Subscription Post")
    expect(navigateSpy).toHaveBeenLastCalledWith(
      "/timeline/social-media/feed%2Fsocial-1/sub-99?vocabContext=ctx-sub&vocabSource=rss&vocabQuote=resilient",
    )
  })
})
