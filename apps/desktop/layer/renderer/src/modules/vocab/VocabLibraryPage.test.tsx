import appZhCn from "@locales/app/zh-CN.json"
import { FeedViewType } from "@suhui/constants"
import type {
  RuntimeVocabDueReviewItem,
  RuntimeVocabListPageResult,
  VocabContextWithEntry,
  VocabItemWithContexts,
} from "@suhui/store/runtime"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { VocabLibraryPage } from "./VocabLibraryPage"

const {
  listVocab,
  listDueForReview,
  updateVocab,
  deleteVocab,
  explainInContext,
  exportVocab,
  navigateEntry,
  toastSuccess,
  toastError,
  toastInfo,
} = vi.hoisted(() => {
  // setup-file.ts replaces globalThis.window with a minimal stub lacking document;
  // restore happy-dom's real window before react-dom loads so input/textarea onChange works.
  if (typeof document !== "undefined" && document.defaultView) {
    ;(globalThis as any).window = document.defaultView
  }
  return {
    listVocab: vi.fn(),
    listDueForReview: vi.fn(),
    updateVocab: vi.fn(),
    deleteVocab: vi.fn(),
    explainInContext: vi.fn(),
    exportVocab: vi.fn(),
    navigateEntry: vi.fn(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    toastInfo: vi.fn(),
  }
})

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
      list: listVocab,
      listDueForReview,
      update: updateVocab,
      delete: deleteVocab,
      explainInContext,
      exportVocab,
    },
  },
}))

vi.mock("@suhui/store/subscription/getter", () => ({
  getSubscriptionByFeedId: () => {},
}))

vi.mock("~/atoms/settings/general", () => ({
  useActionLanguage: () => "zh-CN",
}))

vi.mock("~/hooks/biz/useNavigateEntry", () => ({
  useNavigateEntry: () => navigateEntry,
}))

vi.mock("~/modules/app-layout/subview/hooks", () => ({
  useSubViewTitle: vi.fn(),
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    success: toastSuccess,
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

vi.mock("@suhui/components/ui/input/index.js", () => ({
  Input: (props: any) => <input {...props} />,
  TextArea: (props: any) => <textarea {...props} />,
}))

const makeContext = (overrides: Partial<VocabContextWithEntry> = {}): VocabContextWithEntry => ({
  id: "ctx-1",
  vocabId: "v1",
  entryId: "e1",
  source: "readability",
  sentence: "She ran a remarkable distributed systems benchmark.",
  translation: "她跑了一项出色的分布式系统基准测试。",
  quote: "ran a remarkable",
  prefix: "She ",
  suffix: " distributed",
  startOffset: 4,
  endOffset: 20,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  deletedAt: null,
  articleId: "e1",
  articleTitle: "Systems Engineering Deep Dive",
  articleUrl: "https://systems.example.com/bench",
  feedId: "f1",
  feedTitle: "Systems Weekly",
  feedUrl: "https://systems.example.com/feed.xml",
  ...overrides,
})

const makeItem = (overrides: Partial<VocabItemWithContexts> = {}): VocabItemWithContexts => ({
  id: "v1",
  lang: "en",
  term: "ran",
  lemma: "run",
  phonetic: "ræn",
  dictSummary: "v. 运行；经营（run 的过去式）",
  aiNote: "在工程语境中常指执行基准测试或程序。",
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
      id: "ctx-x",
      entryId: "tweet-55",
      source: "rss",
      sentence: "We ran into a subtle race condition on prod.",
      translation: null,
      quote: "ran into",
      articleId: "tweet-55",
      articleTitle: "@dev_ops thread",
      articleUrl: "https://x.com/dev_ops/status/55",
      feedId: "feed-x",
      feedTitle: "X Following",
      feedUrl: "x://timeline/following",
    }),
  ],
  ...overrides,
})

const makePage = (
  items: VocabItemWithContexts[],
  overrides: Partial<RuntimeVocabListPageResult> = {},
): RuntimeVocabListPageResult => ({
  items,
  total: items.length,
  offset: 0,
  limit: 50,
  nextCursor: null,
  hasMore: false,
  ...overrides,
})

const makeDueItem = (): RuntimeVocabDueReviewItem => ({
  ...makeItem(),
  schedulePreview: {
    again: {
      status: "learning",
      reviewCount: 1,
      lapses: 1,
      stability: 0.4,
      difficulty: 7,
      dueAt: 1,
      lastReviewedAt: 1,
      intervalDays: 10 / 1440,
      retrievability: 1,
    },
    hard: {
      status: "learning",
      reviewCount: 1,
      lapses: 0,
      stability: 1,
      difficulty: 6,
      dueAt: 1,
      lastReviewedAt: 1,
      intervalDays: 1,
      retrievability: 1,
    },
    good: {
      status: "learning",
      reviewCount: 1,
      lapses: 0,
      stability: 3,
      difficulty: 5,
      dueAt: 1,
      lastReviewedAt: 1,
      intervalDays: 3,
      retrievability: 1,
    },
    easy: {
      status: "learning",
      reviewCount: 1,
      lapses: 0,
      stability: 7,
      difficulty: 3.2,
      dueAt: 1,
      lastReviewedAt: 1,
      intervalDays: 7,
      retrievability: 1,
    },
  },
})

describe("VocabLibraryPage", () => {
  let container: HTMLDivElement
  let root: Root
  let client: QueryClient
  let speakSpy: ReturnType<typeof vi.fn>
  let cancelSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    speakSpy = vi.fn()
    cancelSpy = vi.fn()
    listDueForReview.mockResolvedValue([makeDueItem()])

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
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    client.clear()
    container.remove()
    delete (document.defaultView as any).speechSynthesis
    vi.unstubAllGlobals()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const render = () =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <VocabLibraryPage />
        </QueryClientProvider>,
      ),
    )

  const settle = async () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
    })

  const findButton = (predicate: (text: string) => boolean) =>
    Array.from(container.querySelectorAll("button")).find((btn) =>
      predicate(btn.textContent?.trim() ?? ""),
    )

  const setNativeValue = (
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string,
  ) => {
    const win = document.defaultView!
    const proto =
      element instanceof win.HTMLTextAreaElement
        ? win.HTMLTextAreaElement.prototype
        : element instanceof win.HTMLSelectElement
          ? win.HTMLSelectElement.prototype
          : win.HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
    setter?.call(element, value)
    element.dispatchEvent(new win.Event("input", { bubbles: true }))
    element.dispatchEvent(new win.Event("change", { bubbles: true }))
  }

  it("displays word details, lemma, phonetic, TTS, all contexts, and performs one-click traceback with query params", async () => {
    listVocab.mockResolvedValue(makePage([makeItem()]))

    await render()
    await settle()

    expect(container.textContent).toContain("词句本")
    expect(container.textContent).toContain("1 待复习")
    expect(container.textContent).toContain("词元: run")
    expect(container.textContent).toContain("/ræn/")
    expect(container.textContent).toContain("v. 运行；经营（run 的过去式）")
    expect(container.textContent).toContain("Systems Engineering Deep Dive")
    expect(container.textContent).toContain("@dev_ops thread")

    // Offline pronunciation for word
    const speakWordBtn = findButton((text) => text.includes("朗读单词"))
    await act(async () => speakWordBtn!.click())
    expect(speakSpy).toHaveBeenCalledWith(expect.objectContaining({ text: "ran", lang: "en-US" }))

    // One-click traceback on RSS readability context
    const rssTitleBtn = findButton((text) => text === "Systems Engineering Deep Dive")
    expect(rssTitleBtn).toBeDefined()
    await act(async () => rssTitleBtn!.click())
    expect(navigateEntry).toHaveBeenCalledWith({
      entryId: "e1?vocabContext=ctx-1&vocabSource=readability&vocabQuote=ran%20a%20remarkable",
      feedId: "f1",
      view: FeedViewType.Articles,
      backPath: "/vocabulary",
    })

    // One-click traceback on X tweet context
    const xTitleBtn = findButton((text) => text === "@dev_ops thread")
    expect(xTitleBtn).toBeDefined()
    await act(async () => xTitleBtn!.click())
    expect(navigateEntry).toHaveBeenCalledWith({
      entryId: "tweet-55?vocabContext=ctx-x&vocabSource=rss&vocabQuote=ran%20into",
      feedId: "feed-x",
      view: FeedViewType.SocialMedia,
      backPath: "/vocabulary",
    })
  })

  it("filters by language, mastery status, source type, and keyword search at the query boundary", async () => {
    listVocab.mockResolvedValue(makePage([]))

    await render()
    await settle()

    expect(listVocab).toHaveBeenLastCalledWith({ cursor: undefined, limit: 50 })
    expect(container.textContent).toContain("还没有收藏词条")

    // Language selector -> English
    const langSelect = container.querySelector('select[aria-label="语种"]') as HTMLSelectElement
    await act(async () => setNativeValue(langSelect, "en"))
    await settle()
    expect(listVocab).toHaveBeenLastCalledWith({ lang: "en", cursor: undefined, limit: 50 })

    // Status tab -> 巩固中 (learning)
    const learningBtn = findButton((text) => text === "巩固中")
    await act(async () => learningBtn!.click())
    await settle()
    expect(listVocab).toHaveBeenLastCalledWith({
      lang: "en",
      status: "learning",
      cursor: undefined,
      limit: 50,
    })

    // Source filter -> X 推文
    const xFilterBtn = findButton((text) => text === "X 推文")
    await act(async () => xFilterBtn!.click())
    await settle()
    expect(listVocab).toHaveBeenLastCalledWith({
      lang: "en",
      status: "learning",
      sourceType: "x",
      cursor: undefined,
      limit: 50,
    })

    // Live search input
    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement
    await act(async () => setNativeValue(searchInput, "benchmark"))
    await settle()
    expect(listVocab).toHaveBeenLastCalledWith({
      lang: "en",
      status: "learning",
      sourceType: "x",
      query: "benchmark",
      cursor: undefined,
      limit: 50,
    })
    expect(container.textContent).toContain("没有符合筛选条件的词条")
  })

  it("supports inline AI note editing, AI Context Explain, status quick-toggle, and delete with suhui:vocab-updated events", async () => {
    let currentItem = makeItem()
    listVocab.mockImplementation(async () => makePage([currentItem]))
    updateVocab.mockImplementation(async (_id: string, patch: any) => {
      currentItem = { ...currentItem, ...patch }
      return currentItem
    })
    explainInContext.mockImplementation(async () => {
      const nextNote =
        "自定义笔记内容\n\n---\n\n### 语境释义\n执行了某项基准测试\n\n### 例句\n- We **ran** the `benchmark`."
      currentItem = { ...currentItem, aiNote: nextNote }
      return {
        explanation: {
          term: "ran",
          lang: "en",
          contextMeaning: "执行了某项基准测试",
          slangOrNuance: null,
          grammarNotes: "run 的过去式",
          examples: ["We ran the tests."],
          rawMarkdown: "### 语境释义\n执行了某项基准测试",
        },
        savedItem: currentItem,
      }
    })
    deleteVocab.mockResolvedValue(true)

    const updatedSpy = vi.fn()
    window.addEventListener("suhui:vocab-updated", updatedSpy)

    try {
      await render()
      await settle()

      // Default view for saved note: formatted preview + Saved badge + Edit Note (no disabled Save button)
      expect(container.querySelector("textarea")).toBeNull()
      expect(
        container.querySelector('[data-testid="vocab-ai-note-preview"]')?.textContent,
      ).toContain("在工程语境中常指执行基准测试或程序。")
      expect(
        container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')?.textContent,
      ).toContain("已保存")
      expect(findButton((text) => text === "保存笔记")).toBeUndefined()

      // Enter edit mode -> edit inline note & save
      const editBtn = findButton((text) => text === "编辑笔记")
      expect(editBtn).toBeDefined()
      await act(async () => editBtn!.click())

      const textarea = container.querySelector("textarea") as HTMLTextAreaElement
      expect(textarea).not.toBeNull()
      expect(textarea.getAttribute("rows")).toBe("7")
      await act(async () => setNativeValue(textarea, "自定义笔记内容"))
      expect(container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')).toBeNull()
      const saveNoteBtn = findButton((text) => text === "保存笔记")
      expect(saveNoteBtn?.disabled).toBe(false)
      await act(async () => saveNoteBtn!.click())
      await settle()

      expect(updateVocab).toHaveBeenCalledWith("v1", { aiNote: "自定义笔记内容" })
      expect(toastSuccess).toHaveBeenCalledWith("已保存笔记")
      // Returns to formatted preview with Saved badge
      expect(container.querySelector("textarea")).toBeNull()
      expect(
        container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')?.textContent,
      ).toContain("已保存")

      // Trigger AI Context Explain (uses first context sentence)
      const aiBtn = findButton((text) => text === "AI 语境解析")
      await act(async () => aiBtn!.click())
      await settle()

      expect(explainInContext).toHaveBeenCalledWith({
        term: "ran",
        sentence: "She ran a remarkable distributed systems benchmark.",
        lang: "en",
        targetLanguage: "zh-CN",
        saveToVocabId: "v1",
        saveNoteMode: "append",
      })
      expect(toastSuccess).toHaveBeenCalledWith("已完成 AI 语境解析并保存到笔记")
      const previewAfterAi = container.querySelector('[data-testid="vocab-ai-note-preview"]')!
      expect(previewAfterAi.querySelector("h4")?.textContent).toBe("语境释义")
      expect(previewAfterAi.querySelector("hr")).not.toBeNull()
      expect(previewAfterAi.querySelector("strong")?.textContent).toBe("ran")
      expect(previewAfterAi.querySelector("code")?.textContent).toBe("benchmark")
      expect(
        container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')?.textContent,
      ).toContain("已保存")

      // Quick status toggle inside detail pane -> 已掌握
      const statusGroup = container.querySelector('[aria-label="切换掌握度"]')!
      const masteredBtn = Array.from(statusGroup.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "已掌握",
      )
      await act(async () => masteredBtn!.click())
      await settle()
      expect(updateVocab).toHaveBeenCalledWith("v1", { status: "mastered" })

      // Delete word
      const deleteBtn = findButton((text) => text === "删除")
      await act(async () => deleteBtn!.click())
      await settle()
      expect(deleteVocab).toHaveBeenCalledWith("v1")
      expect(toastSuccess).toHaveBeenCalledWith("已删除词条")
      expect(updatedSpy).toHaveBeenCalledTimes(4)
    } finally {
      window.removeEventListener("suhui:vocab-updated", updatedSpy)
    }
  })

  it("renders structured Markdown safely in reading view and supports Cancel in edit mode", async () => {
    const markdownNote = [
      "### 语境释义",
      "表示**执行**某个 `benchmark`（*基准测试*），同时安全转义 <script>alert(1)</script> <img src=x onerror=alert(1)>。",
      "",
      "### 例句",
      "- We **ran** the `distributed` test suite.",
      "- She ran a fast profiling pass.",
      "",
      "> Notes on usage",
    ].join("\n")

    listVocab.mockResolvedValue(makePage([makeItem({ aiNote: markdownNote })]))

    await render()
    await settle()

    const preview = container.querySelector('[data-testid="vocab-ai-note-preview"]')!
    expect(preview).not.toBeNull()
    expect(container.querySelector("textarea")).toBeNull()
    expect(
      container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')?.textContent,
    ).toContain("已保存")
    expect(findButton((text) => text === "保存笔记")).toBeUndefined()

    // Structured Markdown elements rendered cleanly (no raw ### prefix)
    const headings = Array.from(preview.querySelectorAll("h4")).map((el) => el.textContent)
    expect(headings).toEqual(["语境释义", "例句"])
    expect(preview.textContent).not.toContain("###")
    expect(Array.from(preview.querySelectorAll("strong")).map((el) => el.textContent)).toEqual([
      "执行",
      "ran",
    ])
    expect(Array.from(preview.querySelectorAll("code")).map((el) => el.textContent)).toEqual([
      "benchmark",
      "distributed",
    ])
    expect(preview.querySelector("em")?.textContent).toBe("基准测试")
    expect(preview.querySelectorAll("ul > li")).toHaveLength(2)
    expect(preview.querySelector("blockquote")?.textContent).toBe("Notes on usage")

    // Raw HTML is never injected into DOM
    expect(preview.querySelector("script")).toBeNull()
    expect(preview.querySelector("img")).toBeNull()
    expect(preview.textContent).toContain("<script>alert(1)</script>")

    // Click Edit -> shows rows=7 textarea, Saved badge while clean, Cancel button, no disabled Save button
    const editBtn = findButton((text) => text === "编辑笔记")!
    await act(async () => editBtn.click())
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    expect(textarea).not.toBeNull()
    expect(textarea.getAttribute("rows")).toBe("7")
    expect(textarea.value).toBe(markdownNote)
    expect(
      container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')?.textContent,
    ).toContain("已保存")
    expect(findButton((text) => text === "保存笔记")).toBeUndefined()
    expect(findButton((text) => text === "取消")).toBeDefined()

    // Modify draft -> Saved badge hides, active Save button appears
    await act(async () => setNativeValue(textarea, "未保存的草稿"))
    expect(container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')).toBeNull()
    expect(findButton((text) => text === "保存笔记")?.disabled).toBe(false)

    // Cancel discards draft and returns cleanly to formatted Markdown preview with Saved badge
    const cancelBtn = findButton((text) => text === "取消")!
    await act(async () => cancelBtn.click())
    expect(container.querySelector("textarea")).toBeNull()
    expect(container.querySelector('[data-testid="vocab-ai-note-preview"]')?.textContent).toContain(
      "语境释义",
    )
    expect(
      container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')?.textContent,
    ).toContain("已保存")
    expect(updateVocab).not.toHaveBeenCalled()
  })

  it("shows expanded textarea when note is empty and switches to formatted preview after AI explain", async () => {
    let currentItem = makeItem({ aiNote: null })
    listVocab.mockImplementation(async () => makePage([currentItem]))
    explainInContext.mockImplementation(async () => {
      const rawMarkdown = "### 语境释义\n运行基准测试\n\n### 例句\n- We ran the benchmark."
      currentItem = { ...currentItem, aiNote: rawMarkdown }
      return {
        explanation: {
          term: "ran",
          lang: "en",
          contextMeaning: "运行基准测试",
          slangOrNuance: null,
          grammarNotes: null,
          examples: ["We ran the benchmark."],
          rawMarkdown,
        },
        savedItem: currentItem,
      }
    })

    await render()
    await settle()

    // Empty note: shows expanded 7-row textarea directly, no Saved badge, no disabled Save button
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    expect(textarea).not.toBeNull()
    expect(textarea.getAttribute("rows")).toBe("7")
    expect(container.querySelector('[data-testid="vocab-ai-note-preview"]')).toBeNull()
    expect(container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')).toBeNull()
    expect(findButton((text) => text === "保存笔记")).toBeUndefined()

    // AI Context Explain stays accessible and switches cleanly to formatted preview + Saved badge
    const aiBtn = findButton((text) => text === "AI 语境解析")!
    expect(aiBtn).toBeDefined()
    await act(async () => aiBtn.click())
    await settle()

    expect(explainInContext).toHaveBeenCalledWith(
      expect.objectContaining({ saveToVocabId: "v1", saveNoteMode: "replace" }),
    )
    expect(container.querySelector("textarea")).toBeNull()
    const preview = container.querySelector('[data-testid="vocab-ai-note-preview"]')!
    expect(preview).not.toBeNull()
    expect(Array.from(preview.querySelectorAll("h4")).map((el) => el.textContent)).toEqual([
      "语境释义",
      "例句",
    ])
    expect(preview.querySelectorAll("ul > li")).toHaveLength(1)
    expect(
      container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')?.textContent,
    ).toContain("已保存")
    expect(findButton((text) => text === "编辑笔记")).toBeDefined()
  })

  it("allows saving a manual note from empty state, clearing it back to empty, and renders ordered lists & code blocks", async () => {
    let currentItem = makeItem({ aiNote: null })
    listVocab.mockImplementation(async () => makePage([currentItem]))
    updateVocab.mockImplementation(async (_id: string, patch: any) => {
      currentItem = { ...currentItem, ...patch }
      return currentItem
    })

    await render()
    await settle()

    // Empty state: type a note with ordered list + code fence -> save
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    expect(textarea).not.toBeNull()
    const manualMarkdown = "1. First step\n2. Second step\n\n```\nconst x = 1\n```"
    await act(async () => setNativeValue(textarea, manualMarkdown))

    const saveBtn = findButton((text) => text === "保存笔记")!
    expect(saveBtn).toBeDefined()
    expect(saveBtn.disabled).toBe(false)
    await act(async () => saveBtn.click())
    await settle()

    expect(updateVocab).toHaveBeenCalledWith("v1", { aiNote: manualMarkdown })
    const preview = container.querySelector('[data-testid="vocab-ai-note-preview"]')!
    expect(preview.querySelectorAll("ol > li")).toHaveLength(2)
    expect(preview.querySelector("pre > code")?.textContent).toBe("const x = 1")
    expect(
      container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')?.textContent,
    ).toContain("已保存")

    // Edit and clear note -> saves null and returns to empty textarea without Saved badge
    await act(async () => findButton((text) => text === "编辑笔记")!.click())
    const editArea = container.querySelector("textarea") as HTMLTextAreaElement
    await act(async () => setNativeValue(editArea, "   "))
    await act(async () => findButton((text) => text === "保存笔记")!.click())
    await settle()

    expect(updateVocab).toHaveBeenLastCalledWith("v1", { aiNote: null })
    expect(container.querySelector('[data-testid="vocab-ai-note-preview"]')).toBeNull()
    expect(container.querySelector('[data-testid="vocab-ai-note-saved-badge"]')).toBeNull()
    expect(container.querySelector("textarea")).not.toBeNull()
  })

  it("exports Anki TSV and Markdown via Blob downloads and opens VocabReviewView", async () => {
    listVocab.mockResolvedValue(makePage([makeItem()]))
    exportVocab
      .mockResolvedValueOnce({
        filename: "suhui-vocab-2026-12-19.tsv",
        mimeType: "text/tab-separated-values; charset=utf-8",
        content: "#separator:tab\nran\t/ræn/\n",
        itemCount: 1,
      })
      .mockResolvedValueOnce({
        filename: "suhui-vocab-2026-12-19.md",
        mimeType: "text/markdown; charset=utf-8",
        content: "# Suhui Vocabulary\n",
        itemCount: 1,
      })

    const createObjectURL = vi.fn().mockReturnValue("blob:suhui-export")
    const revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    try {
      await render()
      await settle()

      const ankiBtn = findButton((text) => text === "导出 Anki (TSV)")
      await act(async () => ankiBtn!.click())
      await settle()
      expect(exportVocab).toHaveBeenCalledWith({ format: "anki-tsv" })
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:suhui-export")
      expect(toastSuccess).toHaveBeenCalledWith("已导出 1 个词条")

      const mdBtn = findButton((text) => text === "导出 Markdown")
      await act(async () => mdBtn!.click())
      await settle()
      expect(exportVocab).toHaveBeenCalledWith({ format: "markdown" })
      expect(clickSpy).toHaveBeenCalledTimes(2)

      // Enter review mode
      const reviewBtn = findButton((text) => text.startsWith("开始复习"))
      await act(async () => reviewBtn!.click())
      await settle()
      expect(container.textContent).toContain("语境卡片复习")

      // Return from review mode
      const backBtn = findButton((text) => text === "返回词句本")
      await act(async () => backBtn!.click())
      await settle()
      expect(container.textContent).toContain("词句本")
    } finally {
      clickSpy.mockRestore()
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
    }
  })

  it("reports load failures without disguising them as empty state", async () => {
    listVocab
      .mockRejectedValueOnce(new Error("词库连接失败"))
      .mockResolvedValueOnce(makePage([makeItem()]))

    await render()
    await settle()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("词库连接失败")
    expect(container.textContent).not.toContain("还没有收藏词条")

    const reloadBtn = findButton((text) => text === "重新加载")
    await act(async () => reloadBtn!.click())
    await settle()

    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain("Systems Engineering Deep Dive")
  })
})
