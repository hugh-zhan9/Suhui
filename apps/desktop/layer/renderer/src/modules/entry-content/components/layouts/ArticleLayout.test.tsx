// @vitest-environment happy-dom

import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ArticleLayout } from "./ArticleLayout"

const entryTitleSpy = vi.fn()
let mockVocabLearningEnabled = false
let mockRouteSearch = ""
let mockIsInReadability = false
let mockEntryUrl: string | null = "https://example.com/post"
let mockEntryHtml = "<p>ok</p>"
const enableEntryReadabilitySpy = vi.fn()
const setReadabilityStatusSpy = vi.fn()
const echoLayerSpy = vi.fn()
const vocabLookupPopoverSpy = vi.fn()

vi.mock("../EntryTitle", () => ({
  EntryTitle: (props: any) => {
    entryTitleSpy(props)
    return <div data-entry-title="mock" />
  },
}))

vi.mock("@suhui/store/entry/hooks", () => ({
  useEntry: () => ({
    feedId: "feed-1",
    inboxId: null,
    title: "HTTP state",
    url: mockEntryUrl,
    readabilityContent: null,
  }),
}))

vi.mock("@suhui/store/feed/hooks", () => ({
  useFeedById: () => ({ id: "feed-1", title: "Web Weekly" }),
}))

vi.mock("@suhui/store/subscription/hooks", () => ({
  useSubscriptionByFeedId: () => ({ category: "Tech" }),
}))

const presentSpy = vi.fn()

vi.mock("~/components/ui/modal/stacked/hooks", () => ({
  useModalStack: () => ({ present: presentSpy }),
}))

vi.mock("~/components/ui/modal/stacked/custom-modal", () => ({
  PlainModal: () => null,
}))

vi.mock("../selection/TranslationGlossaryModal", () => ({
  TranslationGlossaryModal: () => null,
}))

vi.mock("@suhui/store/inbox/hooks", () => ({
  useIsInbox: () => false,
}))

vi.mock("@suhui/shared/constants", () => ({ IN_ELECTRON: true }))

vi.mock("~/atoms/settings/ui", () => ({
  useUISettingKey: () => "",
}))

vi.mock("@suhui/components/atoms/route.js", () => ({
  useReadonlyRouteSelector: (selector: (route: { location: { search: string } }) => unknown) =>
    selector({ location: { search: mockRouteSearch } }),
}))

vi.mock("~/atoms/settings/general", () => ({
  useActionLanguage: () => "zh-CN",
  useGeneralSettingKey: (key: string) =>
    key === "vocabLearningEnabled" ? mockVocabLearningEnabled : "default",
}))

vi.mock("~/atoms/readability", () => ({
  ReadabilityStatus: { INITIAL: 1, WAITING: 2, SUCCESS: 3, FAILURE: 4 },
  setReadabilityStatus: (...args: unknown[]) => setReadabilityStatusSpy(...args),
  useEntryIsInReadability: () => mockIsInReadability,
}))

vi.mock("~/hooks/biz/useEntryActions", () => ({
  enableEntryReadability: (...args: unknown[]) => enableEntryReadabilitySpy(...args),
}))

vi.mock("~/modules/vocab/EntryVocabEchoLayer", () => ({
  EntryVocabEchoLayer: (props: any) => {
    echoLayerSpy(props)
    return <div data-vocab-echo-layer="mock" />
  },
}))

vi.mock("~/modules/vocab/VocabLookupPopover", () => ({
  VocabLookupPopover: (props: any) => {
    vocabLookupPopoverSpy(props)
    return <div data-vocab-lookup-popover="mock" />
  },
}))

vi.mock("~/constants/ui", () => ({
  readableContentMaxWidthClassName: "max-w-test",
}))

vi.mock("~/lib/bilingual-html", () => ({
  resolveTranslationHtml: ({ sourceHtml }: any) => sourceHtml,
}))

vi.mock("~/lib/rss-content-normalize", () => ({
  normalizeRssContentForRender: (html: string) => html,
}))

vi.mock("../../hooks", () => ({
  useEntryContent: () => ({ content: mockEntryHtml }),
  useEntryMediaInfo: () => null,
}))

vi.mock("~/components/common/ErrorBoundary", () => ({
  ErrorBoundary: ({ children }: any) => children,
}))

vi.mock("~/components/common/ShadowDOM", () => ({
  ShadowDOM: ({ children }: any) => children,
}))

vi.mock("~/components/common/MemoedDangerousHTMLStyle", () => ({
  MemoedDangerousHTMLStyle: ({ children }: any) => <>{children}</>,
}))

vi.mock("~/providers/wrapped-element-provider", () => ({
  WrappedElementProvider: ({ children }: any) => children,
}))

vi.mock("../entry-content/ReadabilityNotice", () => ({
  ReadabilityNotice: () => null,
}))

vi.mock("../EntryAttachments", () => ({
  EntryAttachments: () => null,
}))

vi.mock("../EntryAnnotationsPanel", () => ({
  EntryAnnotationsPanel: () => null,
}))

vi.mock("~/modules/renderer/html", () => ({
  EntryContentHTMLRenderer: ({ children, as: Tag = "div" }: any) => {
    const El = Tag
    return (
      <El
        dangerouslySetInnerHTML={{
          __html: typeof children === "string" ? children : "",
        }}
      />
    )
  },
}))

vi.mock("~/modules/renderer/markdown", () => ({
  EntryContentMarkdownRenderer: ({ children }: any) => <div>{children}</div>,
}))

vi.mock("~/hooks/biz/useRenderStyle", () => ({
  useRenderStyle: () => ({}),
}))

vi.mock("~/components/ui/modal/inspire/InPeekModal", () => ({
  useInPeekModal: () => false,
}))

const toolbarSpy = vi.fn()
const toastErrorSpy = vi.fn()
const createHighlightSpy = vi.fn()
const translateTextSpy = vi.fn()

vi.mock("../selection/TextSelectionToolbar", () => ({
  TextSelectionToolbar: (props: any) => {
    toolbarSpy(props)
    return null
  },
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    annotations: {
      createHighlight: (...args: unknown[]) => createHighlightSpy(...args),
      relocate: () => Promise.resolve(),
    },
  },
}))

vi.mock("@suhui/store/translation/store", () => ({
  translationSyncService: {
    translateText: (...args: unknown[]) => translateTextSpy(...args),
  },
}))

vi.mock("../../hooks/useEntryAnnotations", () => ({
  useEntryAnnotations: () => ({ notes: [], highlights: [] }),
  refreshEntryAnnotations: () => Promise.resolve(),
}))

vi.mock("~/lib/toast", () => ({
  toast: { error: (...args: unknown[]) => toastErrorSpy(...args) },
}))

describe("ArticleLayout original action wiring", () => {
  beforeEach(() => {
    entryTitleSpy.mockClear()
  })

  it("is the only path that opts EntryTitle into the visible original-action button", () => {
    renderToStaticMarkup(<ArticleLayout entryId="entry-1" />)

    expect(entryTitleSpy).toHaveBeenCalled()
    expect(entryTitleSpy.mock.calls[0]?.[0]).toMatchObject({
      entryId: "entry-1",
      showOriginalAction: true,
    })
  })
})

describe("ArticleLayout highlight failure toast", () => {
  beforeEach(() => {
    toolbarSpy.mockClear()
    toastErrorSpy.mockClear()
    createHighlightSpy.mockReset()
  })

  it("puts the anchoring error into the copyable toast description", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      createHighlightSpy.mockRejectedValue(
        new Error(
          "Error invoking remote method 'localReading.createHighlight': Error: Highlight quote cannot be located",
        ),
      )
      renderToStaticMarkup(<ArticleLayout entryId="entry-1" />)

      const onHighlight = toolbarSpy.mock.calls.at(-1)?.[0]?.onHighlight
      expect(onHighlight).toBeTypeOf("function")

      await onHighlight({
        selectedText: "PRODUCT.md：记录产品目标",
        timestamp: 0,
        rect: { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
      })

      expect(createHighlightSpy).toHaveBeenCalledOnce()
      expect(toastErrorSpy).toHaveBeenCalledOnce()
      const [title, options] = toastErrorSpy.mock.calls[0]!
      expect(title).toBe("entry_content.selection_toolbar.highlight_failed")
      expect(options?.description).toContain("Highlight quote cannot be located")
    } finally {
      consoleError.mockRestore()
    }
  })

  it("shows a localized guidance toast without calling IPC when selection crosses original and translated text", async () => {
    renderToStaticMarkup(<ArticleLayout entryId="entry-1" />)
    const onHighlight = toolbarSpy.mock.calls.at(-1)?.[0]?.onHighlight

    await onHighlight({
      selectedText: "Original text\n译文段落",
      crossesTranslationBoundary: true,
      timestamp: 0,
      rect: { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
    })

    expect(createHighlightSpy).not.toHaveBeenCalled()
    expect(toastErrorSpy).toHaveBeenCalledWith("entry_content.selection_toolbar.highlight_failed", {
      description: "entry_content.selection_toolbar.highlight_mixed_translation",
    })
  })
})

describe("ArticleLayout selected-text translation", () => {
  beforeEach(() => {
    toolbarSpy.mockClear()
    translateTextSpy.mockReset().mockResolvedValue({ translatedText: "选区译文" })
  })

  it("sends only the selected text after the toolbar action is invoked", async () => {
    renderToStaticMarkup(<ArticleLayout entryId="entry-1" />)
    const onTranslate = toolbarSpy.mock.calls.at(-1)?.[0]?.onTranslate

    await expect(onTranslate({ selectedText: "Selected text" })).resolves.toBe("选区译文")
    expect(translateTextSpy).toHaveBeenCalledWith({
      text: "Selected text",
      language: "zh-CN",
      entryId: "entry-1",
      articleTitle: "HTTP state",
      feedId: "feed-1",
      category: "Tech",
    })
  })
})

describe("ArticleLayout translation correction", () => {
  beforeEach(() => {
    toolbarSpy.mockClear()
    presentSpy.mockClear()
  })

  it("opens the glossary modal with the reader context for the selection", async () => {
    const { PlainModal } = await import("~/components/ui/modal/stacked/custom-modal")
    const { TranslationGlossaryModal } = await import("../selection/TranslationGlossaryModal")
    renderToStaticMarkup(<ArticleLayout entryId="entry-1" />)
    const onCorrectTranslation = toolbarSpy.mock.calls.at(-1)?.[0]?.onCorrectTranslation
    expect(onCorrectTranslation).toBeTypeOf("function")

    const selected = {
      selectedText: "饼干",
      isTranslation: true,
      originalParagraphText: "Send cookies.",
      timestamp: 0,
      rect: { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
    }
    onCorrectTranslation(selected)

    expect(presentSpy).toHaveBeenCalledOnce()
    const modal = presentSpy.mock.calls[0]![0]
    expect(modal.CustomModalComponent).toBe(PlainModal)
    const dismiss = vi.fn()
    const element = modal.content({ dismiss })
    expect(element.type).toBe(TranslationGlossaryModal)
    expect(element.props).toEqual({
      entryId: "entry-1",
      language: "zh-CN",
      target: "content",
      selection: selected,
      feedId: "feed-1",
      feedTitle: "Web Weekly",
      category: "Tech",
      dismiss,
    })
  })
})

describe("ArticleLayout vocab close-reading integration", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    mockVocabLearningEnabled = false
    mockRouteSearch = ""
    mockIsInReadability = false
    mockEntryUrl = "https://example.com/post"
    mockEntryHtml =
      `<p>Intro sentence. We build resilient tools for close reading.</p>` +
      `<p data-suhui-translation="true">开场句。我们为精读构建有韧性的工具。</p>`
    toolbarSpy.mockClear()
    echoLayerSpy.mockClear()
    vocabLookupPopoverSpy.mockClear()
    enableEntryReadabilitySpy.mockReset().mockImplementation(async () => {})
    setReadabilityStatusSpy.mockReset()

    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.body.innerHTML = ""
    mockVocabLearningEnabled = false
    mockRouteSearch = ""
    mockIsInReadability = false
    mockEntryHtml = "<p>ok</p>"
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  it("hides echo layer and 查词 action when vocabLearningEnabled is false", async () => {
    await act(async () => {
      root.render(<ArticleLayout entryId="entry-1" />)
    })

    expect(echoLayerSpy).not.toHaveBeenCalled()
    expect(toolbarSpy.mock.calls.at(-1)?.[0]?.onLookupVocab).toBeUndefined()
  })

  it("mounts EntryVocabEchoLayer and wires 查词 to VocabLookupPopover with extracted sentence and bilingual translation", async () => {
    mockVocabLearningEnabled = true

    await act(async () => {
      root.render(<ArticleLayout entryId="entry-1" />)
    })

    expect(echoLayerSpy).toHaveBeenCalledWith({ entryId: "entry-1", source: "rss" })
    const onLookupVocab = toolbarSpy.mock.calls.at(-1)?.[0]?.onLookupVocab
    expect(onLookupVocab).toBeTypeOf("function")

    await act(async () => {
      onLookupVocab({
        selectedText: "resilient",
        prefix: "We build ",
        suffix: " tools for close reading.",
        startOffset: 25,
        endOffset: 34,
        timestamp: 1,
        rect: { top: 40, right: 120, bottom: 60, left: 40, width: 80, height: 20 },
      })
    })

    expect(vocabLookupPopoverSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: "entry-1",
        source: "rss",
        sentence: "We build resilient tools for close reading.",
        translation: "开场句。我们为精读构建有韧性的工具。",
        targetLanguage: "zh-CN",
      }),
    )
  })

  it("automatically switches to readability mode when traceback query param specifies vocabSource=readability", async () => {
    mockVocabLearningEnabled = true
    mockRouteSearch = "?vocabContext=ctx-r&vocabSource=readability&vocabQuote=resilient"

    await act(async () => {
      root.render(<ArticleLayout entryId="entry-1" />)
    })

    expect(enableEntryReadabilitySpy).toHaveBeenCalledWith({
      id: "entry-1",
      url: "https://example.com/post",
      silent: true,
    })
  })
})
