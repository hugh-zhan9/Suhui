// @vitest-environment happy-dom

import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ContentBody } from "./ContentBody"

let mockEntry: {
  content?: string | null
  description?: string | null
  readabilityContent?: string | null
  recordKind?: "summary" | "detail"
} | null = null

let mockEntryContentState: {
  content?: string | null
  isPending: boolean
} = {
  content: undefined,
  isPending: false,
}

let mockMediaInfo: Record<string, { width?: number; height?: number }> | undefined
let mockIsInReadability = false

const htmlSpy = vi.fn()

vi.mock("@suhui/store/entry/hooks", () => ({
  useEntry: (_id: string, selector: (state: any) => any) =>
    mockEntry ? selector(mockEntry) : undefined,
}))

vi.mock("../../../hooks", () => ({
  useEntryContent: () => mockEntryContentState,
  useEntryMediaInfo: () => mockMediaInfo,
}))

vi.mock("~/atoms/readability", () => ({
  useEntryIsInReadability: () => mockIsInReadability,
}))

vi.mock("~/atoms/settings/general", () => ({
  useGeneralSettingKey: (key: string) => (key === "translationMode" ? "bilingual" : "zh-CN"),
}))

vi.mock("~/hooks/biz/useRenderStyle", () => ({
  useRenderStyle: () => ({ fontSize: "16px" }),
}))

vi.mock("~/constants/ui", () => ({
  readableContentMaxWidthClassName: "max-w-test",
}))

vi.mock("~/lib/bilingual-html", () => ({
  resolveTranslationHtml: ({
    sourceHtml,
    translatedHtml,
  }: {
    sourceHtml: string
    translatedHtml?: string
  }) =>
    translatedHtml
      ? `${sourceHtml}<p data-suhui-translation="true">${translatedHtml}</p>`
      : sourceHtml,
}))

vi.mock("~/lib/rss-content-normalize", () => ({
  normalizeRssContentForRender: (html: string) => html,
}))

vi.mock("~/components/ui/markdown/HTML", () => ({
  HTML: (props: any) => {
    htmlSpy(props)
    return (
      <div
        data-testid="html-renderer"
        data-content-identity={props.contentIdentity ?? ""}
        dangerouslySetInnerHTML={{
          __html: typeof props.children === "string" ? props.children : "",
        }}
      />
    )
  },
}))

describe("ContentBody", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    mockEntry = {
      content: undefined,
      description: "Plain summary text without quoted tweet",
      readabilityContent: null,
      recordKind: "summary",
    }
    mockEntryContentState = {
      content: undefined,
      isPending: false,
    }
    mockMediaInfo = {
      "https://pbs.twimg.com/media/photo1.jpg": { width: 1200, height: 800 },
    }
    mockIsInReadability = false

    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    vi.clearAllMocks()
  })

  it("never flashes plain-text description while detail content is pending or summary-only", async () => {
    mockEntryContentState = { content: undefined, isPending: true }

    await act(async () => root.render(<ContentBody entryId="entry-x-1" />))

    expect(container.querySelector('[data-testid="html-renderer"]')).toBeNull()
    expect(htmlSpy).not.toHaveBeenCalled()

    // Even before React Query flips isPending, a summary-only entry without resolved content must not flash description
    mockEntryContentState = { content: undefined, isPending: false }
    await act(async () => root.render(<ContentBody entryId="entry-x-1" />))

    expect(container.querySelector('[data-testid="html-renderer"]')).toBeNull()
    expect(htmlSpy).not.toHaveBeenCalled()
  })

  it("renders full HTML from useEntryContent immediately even before Zustand entry.content syncs, passing contentIdentity and mediaInfo", async () => {
    const fullTweetHtml =
      '<article class="x-tweet"><p>Main tweet</p><blockquote class="x-quote-tweet"><p>Quoted tweet</p></blockquote></article>'
    mockEntry = {
      content: undefined,
      description: "Plain summary text without quoted tweet",
      readabilityContent: null,
      recordKind: "summary",
    }
    mockEntryContentState = {
      content: fullTweetHtml,
      isPending: false,
    }

    await act(async () => root.render(<ContentBody entryId="entry-x-1" />))

    expect(htmlSpy).toHaveBeenCalledTimes(1)
    expect(htmlSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        contentIdentity: "entry-x-1",
        mediaInfo: mockMediaInfo,
        children: fullTweetHtml,
      }),
    )
    expect(container.textContent).toContain("Quoted tweet")
    expect(container.textContent).not.toContain("Plain summary text")
  })

  it("prefers explicit content prop and passes translation HTML cleanly", async () => {
    const propHtml = "<article><p>Explicit tweet body</p></article>"
    mockEntry = {
      content: "<p>Stale store content</p>",
      description: "Plain summary",
      readabilityContent: null,
      recordKind: "detail",
    }

    await act(async () =>
      root.render(
        <ContentBody
          entryId="entry-x-2"
          content={propHtml}
          translation={{ content: "翻译后的推文正文" }}
        />,
      ),
    )

    expect(htmlSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        contentIdentity: "entry-x-2",
        mediaInfo: mockMediaInfo,
        children: `${propHtml}<p data-suhui-translation="true">翻译后的推文正文</p>`,
      }),
    )
  })

  it("falls back to entry.description only after detail has loaded with empty content", async () => {
    mockEntry = {
      content: null,
      description: "Description-only RSS item",
      readabilityContent: null,
      recordKind: "detail",
    }
    mockEntryContentState = {
      content: null,
      isPending: false,
    }

    await act(async () => root.render(<ContentBody entryId="entry-rss-1" />))

    expect(htmlSpy).toHaveBeenCalledTimes(1)
    expect(htmlSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        contentIdentity: "entry-rss-1",
        children: "Description-only RSS item",
      }),
    )
  })

  it("falls back to entry.description when content prop explicitly resolves empty and detail is not pending", async () => {
    mockEntry = {
      content: undefined,
      description: "Explicit empty content fallback",
      readabilityContent: null,
      recordKind: "summary",
    }
    mockEntryContentState = {
      content: "",
      isPending: false,
    }

    await act(async () => root.render(<ContentBody entryId="entry-empty-1" content="" />))

    expect(htmlSpy).toHaveBeenCalledTimes(1)
    expect(htmlSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        contentIdentity: "entry-empty-1",
        children: "Explicit empty content fallback",
      }),
    )
  })

  it("scopes contentIdentity separately when readability mode is active", async () => {
    mockIsInReadability = true
    mockEntry = {
      content: "<p>RSS body</p>",
      description: "Summary",
      readabilityContent: "<p>Readability body</p>",
      recordKind: "detail",
    }
    mockEntryContentState = {
      content: "<p>Readability body</p>",
      isPending: false,
    }

    await act(async () => root.render(<ContentBody entryId="entry-read-1" />))

    expect(htmlSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        contentIdentity: "entry-read-1:readability",
        children: "<p>Readability body</p>",
      }),
    )
  })
})
