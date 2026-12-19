// @vitest-environment happy-dom

import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SocialMediaLayout } from "./SocialMediaLayout"

let mockEntry: {
  feedId: string
  media?: Array<{ url: string; type: "photo" | "video"; preview_image_url?: string }>
  url?: string | null
  guid?: string | null
} | null = null

let mockFeed: { id: string; url: string; title?: string } | null = null
let mockHighlights: Array<{
  id: string
  quote: string
  prefix: string
  suffix: string
  source: "rss" | "readability"
  status: "active" | "orphaned"
}> = []

const shadowDomSpy = vi.fn()
const highlightLayerSpy = vi.fn()
const toolbarSpy = vi.fn()
const repliesSpy = vi.fn()
const accountBannerSpy = vi.fn()
const createHighlightSpy = vi.fn()
const relocateSpy = vi.fn()
const refreshAnnotationsSpy = vi.fn()
const translateTextSpy = vi.fn()
const toastErrorSpy = vi.fn()

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@suhui/shared/constants", () => ({ IN_ELECTRON: true }))

vi.mock("@suhui/store/entry/hooks", () => ({
  useEntry: (_id: string, selector: (state: any) => any) =>
    mockEntry ? selector(mockEntry) : undefined,
}))

vi.mock("@suhui/store/feed/hooks", () => ({
  useFeedById: () => mockFeed,
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    annotations: {
      createHighlight: (...args: unknown[]) => createHighlightSpy(...args),
      relocate: (...args: unknown[]) => relocateSpy(...args),
    },
  },
}))

vi.mock("@suhui/store/translation/store", () => ({
  translationSyncService: {
    translateText: (...args: unknown[]) => translateTextSpy(...args),
  },
}))

vi.mock("~/atoms/readability", () => ({
  useEntryIsInReadability: () => false,
}))

vi.mock("~/atoms/settings/general", () => ({
  useActionLanguage: () => "zh-CN",
}))

vi.mock("~/atoms/settings/ui", () => ({
  useUISettingKey: () => "",
}))

vi.mock("~/constants/ui", () => ({
  readableContentMaxWidthClassName: "max-w-test",
}))

vi.mock("~/components/common/ErrorBoundary", () => ({
  ErrorBoundary: ({ children }: any) => children,
}))

vi.mock("~/components/common/ShadowDOM", () => ({
  ShadowDOM: (props: any) => {
    shadowDomSpy(props)
    return <div data-testid="shadow-dom">{props.children}</div>
  },
}))

vi.mock("~/providers/wrapped-element-provider", () => ({
  WrappedElementProvider: ({ children }: any) => children,
}))

vi.mock("~/components/ui/media/Media", () => ({
  Media: (props: any) => <div data-testid="tweet-media" data-src={props.src} />,
}))

vi.mock("../../hooks/useEntryAnnotations", () => ({
  useEntryAnnotations: () => ({ notes: [], highlights: mockHighlights }),
  refreshEntryAnnotations: (...args: unknown[]) => refreshAnnotationsSpy(...args),
}))

vi.mock("../EntryHighlightLayer", () => ({
  EntryHighlightLayer: (props: any) => {
    highlightLayerSpy(props)
    return <div data-testid="highlight-layer" />
  },
}))

vi.mock("../selection/TextSelectionToolbar", () => ({
  TextSelectionToolbar: (props: any) => {
    toolbarSpy(props)
    return null
  },
}))

vi.mock("../DeferredEntryAnnotationsPanel", () => ({
  DeferredEntryAnnotationsPanel: () => <div data-testid="annotations-panel" />,
}))

vi.mock("./shared/AuthorHeader", () => ({
  AuthorHeader: ({ entryId }: { entryId: string }) => (
    <div data-testid="author-header" data-entry-id={entryId} />
  ),
}))

vi.mock("./shared/ContentBody", () => ({
  ContentBody: ({ entryId }: { entryId: string }) => (
    <div data-testid="content-body" data-entry-id={entryId}>
      Hello tweet text
    </div>
  ),
}))

vi.mock("~/modules/x/XRepliesSection", () => ({
  XRepliesSection: (props: any) => {
    repliesSpy(props)
    return <div data-testid="x-replies-section-mock" data-entry-id={props.entryId} />
  },
}))

vi.mock("~/modules/x/XAccountBanner", () => ({
  XAccountBanner: (props: any) => {
    accountBannerSpy(props)
    return <div data-testid="x-account-banner-mock" />
  },
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorSpy(...args),
  },
}))

describe("SocialMediaLayout", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    mockEntry = {
      feedId: "feed-x-1",
      url: "https://x.com/karpathy/status/1800000001",
      guid: "x:tweet:1800000001",
      media: [{ url: "https://pbs.twimg.com/media/img1.jpg", type: "photo" }],
    }
    mockFeed = {
      id: "feed-x-1",
      url: "x://timeline/following",
      title: "X · Following",
    }
    mockHighlights = [
      {
        id: "hl-1",
        quote: "Hello tweet",
        prefix: "",
        suffix: " text",
        source: "rss",
        status: "active",
      },
      {
        id: "hl-orphaned",
        quote: "Old quote",
        prefix: "",
        suffix: "",
        source: "rss",
        status: "orphaned",
      },
    ]
    relocateSpy.mockImplementation(async () => {})
    refreshAnnotationsSpy.mockImplementation(async () => {})
    createHighlightSpy.mockImplementation(async () => {})
    translateTextSpy.mockResolvedValue({ translatedText: "你好推文" })

    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    vi.clearAllMocks()
  })

  it("wraps tweet content in ShadowDOM with article, EntryHighlightLayer, TextSelectionToolbar, Open-in-X link, and XRepliesSection", async () => {
    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-1" />))

    // ShadowDOM enabled for text selection with host styles
    expect(shadowDomSpy).toHaveBeenCalled()
    expect(shadowDomSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      injectHostStyles: true,
      textSelectionEnabled: true,
    })

    // <article> element exists inside ShadowDOM so highlight & selection anchor projections work
    const shadow = container.querySelector('[data-testid="shadow-dom"]')
    expect(shadow?.querySelector("article")).not.toBeNull()

    // Active RSS highlights are passed to EntryHighlightLayer
    expect(highlightLayerSpy).toHaveBeenCalled()
    expect(highlightLayerSpy.mock.calls.at(-1)?.[0]?.highlights).toEqual([mockHighlights[0]])

    // External read-only link "在 X 中打开"
    const openLink = container.querySelector('[data-testid="open-in-x-link"]') as HTMLAnchorElement
    expect(openLink).not.toBeNull()
    expect(openLink.textContent).toContain("在 X 中打开")
    expect(openLink.getAttribute("href")).toBe("https://x.com/karpathy/status/1800000001")
    expect(openLink.getAttribute("target")).toBe("_blank")
    expect(openLink.getAttribute("rel")).toContain("noopener")

    // On-demand replies & warning banner rendered for X entries
    expect(accountBannerSpy).toHaveBeenCalled()
    expect(repliesSpy).toHaveBeenCalledWith({ entryId: "entry-x-1" })
    expect(container.querySelector('[data-testid="tweet-media"]')).not.toBeNull()
  })

  it("wires TextSelectionToolbar translate and highlight actions with copyable error handling", async () => {
    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-1" />))

    const toolbarProps = toolbarSpy.mock.calls.at(-1)?.[0]
    expect(toolbarProps?.entryId).toBe("entry-x-1")

    // Translate selection
    await expect(toolbarProps.onTranslate({ selectedText: "Hello tweet" })).resolves.toBe(
      "你好推文",
    )
    expect(translateTextSpy).toHaveBeenCalledWith({
      text: "Hello tweet",
      language: "zh-CN",
    })

    // Create highlight
    await toolbarProps.onHighlight({
      selectedText: "Hello tweet",
      startOffset: 0,
      endOffset: 11,
      prefix: "",
      suffix: " text",
      timestamp: 0,
      rect: { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
    })
    expect(createHighlightSpy).toHaveBeenCalledWith({
      entryId: "entry-x-1",
      source: "rss",
      quote: "Hello tweet",
      startOffset: 0,
      endOffset: 11,
      prefix: "",
      suffix: " text",
    })
    expect(refreshAnnotationsSpy).toHaveBeenCalledWith("entry-x-1")

    // Mixed translation boundary blocked cleanly
    createHighlightSpy.mockClear()
    await toolbarProps.onHighlight({
      selectedText: "Hello\n你好",
      crossesTranslationBoundary: true,
      timestamp: 0,
      rect: { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
    })
    expect(createHighlightSpy).not.toHaveBeenCalled()
    expect(toastErrorSpy).toHaveBeenCalledWith("entry_content.selection_toolbar.highlight_failed", {
      description: "entry_content.selection_toolbar.highlight_mixed_translation",
    })

    // Highlight error puts raw error into copyable toast description
    toastErrorSpy.mockClear()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      createHighlightSpy.mockRejectedValueOnce(new Error("Highlight quote cannot be located"))
      await toolbarProps.onHighlight({
        selectedText: "Missing quote",
        timestamp: 0,
        rect: { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
      })
      expect(toastErrorSpy).toHaveBeenCalledWith(
        "entry_content.selection_toolbar.highlight_failed",
        { description: "Highlight quote cannot be located" },
      )
    } finally {
      consoleError.mockRestore()
    }
  })

  it("omits X-specific controls (Open in X, XRepliesSection, XAccountBanner) for non-X social entries", async () => {
    mockEntry = {
      feedId: "feed-mastodon-1",
      url: "https://mastodon.social/@user/123456",
      guid: "mastodon:123456",
      media: [],
    }
    mockFeed = {
      id: "feed-mastodon-1",
      url: "https://mastodon.social/@user.rss",
      title: "Mastodon User",
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-masto-1" />))

    expect(container.querySelector('[data-testid="open-in-x-link"]')).toBeNull()
    expect(repliesSpy).not.toHaveBeenCalled()
    expect(accountBannerSpy).not.toHaveBeenCalled()
    // Selection toolbar & highlight layer still work for all SocialMedia entries!
    expect(shadowDomSpy).toHaveBeenCalled()
    expect(toolbarSpy).toHaveBeenCalled()
  })
})
