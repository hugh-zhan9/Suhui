// @vitest-environment happy-dom

import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SocialMediaLayout } from "./SocialMediaLayout"

let mockEntry: {
  feedId: string
  media?: Array<{
    url: string
    type: "photo" | "video"
    preview_image_url?: string
    blurhash?: string
  }>
  url?: string | null
  guid?: string | null
  author?: string | null
  authorUrl?: string | null
  content?: string | null
  title?: string | null
  settings?: {
    translation?: boolean | string
  }
} | null = null

let mockFeed: { id: string; url: string; title?: string } | null = null
let mockSubscription: { category?: string | null } | null = { category: "Social" }
let mockVocabLearningEnabled = false
let mockGlobalTranslationEnabled = false
let mockShowAITranslation = false
let mockResolvedEntryContent: string | null | undefined
let mockTweetHtml = "<p>Hello tweet text</p>"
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
const echoLayerSpy = vi.fn()
const vocabLookupPopoverSpy = vi.fn()
const toolbarSpy = vi.fn()
const repliesSpy = vi.fn()
const accountBannerSpy = vi.fn()
const articleStatusBarSpy = vi.fn()
const unfollowButtonSpy = vi.fn()
const blockButtonSpy = vi.fn()
const translationActionsSpy = vi.fn()
const downloadImagesButtonSpy = vi.fn()
const showAITranslationSpy = vi.fn()
const presentSpy = vi.fn()
const contentBodySpy = vi.fn()
const mediaSpy = vi.fn()
const videoPlayerSpy = vi.fn()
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

vi.mock("@suhui/store/subscription/hooks", () => ({
  useSubscriptionByFeedId: () => mockSubscription,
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

vi.mock("~/atoms/ai-translation", () => ({
  useShowAITranslation: (...args: unknown[]) => {
    showAITranslationSpy(...args)
    return mockShowAITranslation
  },
}))

vi.mock("~/atoms/readability", () => ({
  useEntryIsInReadability: () => false,
}))

vi.mock("~/atoms/settings/general", () => ({
  useActionLanguage: () => "zh-CN",
  useGeneralSettingKey: (key: string) => {
    if (key === "vocabLearningEnabled") return mockVocabLearningEnabled
    if (key === "translation") return mockGlobalTranslationEnabled
    return false
  },
}))

vi.mock("~/atoms/settings/ui", () => ({
  useUISettingKey: () => "",
}))

vi.mock("~/components/ui/modal/stacked/hooks", () => ({
  useModalStack: () => ({ present: presentSpy }),
}))

vi.mock("~/components/ui/modal/stacked/custom-modal", () => ({
  PlainModal: () => null,
}))

vi.mock("../../hooks", () => ({
  useEntryContent: () => ({
    content: mockResolvedEntryContent !== undefined ? mockResolvedEntryContent : mockEntry?.content,
    isPending: false,
  }),
}))

vi.mock("../DownloadEntryImagesButton", () => ({
  DownloadEntryImagesButton: (props: any) => {
    downloadImagesButtonSpy(props)
    return (
      <div
        data-testid="download-entry-images-button-mock"
        data-entry-id={props.entryId}
        data-button-id={props.id ?? ""}
      />
    )
  },
}))

vi.mock("../EntryTitle", () => ({
  EntryTitleTranslationActions: (props: any) => {
    translationActionsSpy(props)
    return (
      <div
        data-testid="entry-title-translation-actions-mock"
        data-entry-id={props.entryId}
        data-translation-enabled={String(!!props.translationEnabled)}
      />
    )
  },
}))

vi.mock("../selection/TranslationGlossaryModal", () => ({
  TranslationGlossaryModal: () => null,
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
  Media: (props: any) => {
    mediaSpy(props)
    return (
      <div data-testid="tweet-media" data-src={props.src} data-popper={String(!!props.popper)} />
    )
  },
}))

vi.mock("~/components/ui/media/VideoPlayer", () => ({
  VideoPlayer: (props: any) => {
    videoPlayerSpy(props)
    return (
      <div
        data-testid="tweet-video-player"
        data-src={props.src}
        data-poster={props.poster}
        data-variant={props.variant}
        data-autoplay={String(props.autoPlay)}
      />
    )
  },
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

vi.mock("~/modules/vocab/EntryVocabEchoLayer", () => ({
  EntryVocabEchoLayer: (props: any) => {
    echoLayerSpy(props)
    return <div data-testid="vocab-echo-layer" />
  },
}))

vi.mock("~/modules/vocab/VocabLookupPopover", () => ({
  VocabLookupPopover: (props: any) => {
    vocabLookupPopoverSpy(props)
    return <div data-testid="vocab-lookup-popover" />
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
  ContentBody: (props: any) => {
    contentBodySpy(props)
    return (
      <div
        data-testid="content-body"
        data-entry-id={props.entryId}
        data-no-media={String(!!props.noMedia)}
        className={props.className}
        dangerouslySetInnerHTML={{ __html: mockTweetHtml }}
      />
    )
  },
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

vi.mock("~/modules/x/XArticleStatusBar", () => ({
  XArticleStatusBar: (props: any) => {
    articleStatusBarSpy(props)
    return (
      <div
        data-testid="x-article-status-bar-mock"
        data-entry-id={props.entryId}
        data-external-url={props.externalUrl ?? ""}
      />
    )
  },
}))

vi.mock("~/modules/x/XBlockButton", () => ({
  XBlockButton: (props: unknown) => {
    blockButtonSpy(props)
    return <div data-testid="x-block-button-mock" />
  },
}))

vi.mock("~/modules/x/XUnfollowButton", () => ({
  XUnfollowButton: (props: any) => {
    unfollowButtonSpy(props)
    return (
      <div
        data-testid="x-unfollow-button-mock"
        data-url={props.entryUrl ?? ""}
        data-author={props.author ?? ""}
        data-author-url={props.authorUrl ?? ""}
      />
    )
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
    mockVocabLearningEnabled = false
    mockGlobalTranslationEnabled = false
    mockShowAITranslation = false
    mockResolvedEntryContent = undefined
    mockSubscription = { category: "Social" }
    mockTweetHtml = "<p>Hello tweet text</p>"
    mockEntry = {
      feedId: "feed-x-1",
      url: "https://x.com/karpathy/status/1800000001",
      guid: "x:tweet:1800000001",
      title: "Karpathy tweet",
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
    expect(repliesSpy).toHaveBeenCalledWith({ entryId: "entry-x-1", onLookupVocab: undefined })
    expect(container.querySelector('[data-testid="tweet-media"]')).not.toBeNull()
    expect(echoLayerSpy).not.toHaveBeenCalled()
    expect(toolbarSpy.mock.calls.at(-1)?.[0]?.onLookupVocab).toBeUndefined()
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
      entryId: "entry-x-1",
      articleTitle: "Karpathy tweet",
      feedId: "feed-x-1",
      category: "Social",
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

  it("mounts EntryVocabEchoLayer inside ShadowDOM and wires VocabLookupPopover for tweet body and X replies when vocabLearningEnabled is true", async () => {
    mockVocabLearningEnabled = true
    mockTweetHtml =
      `<p>Shipping fast matters. We built resilient inference pipelines for X threads.</p>` +
      `<p data-suhui-translation="true">快速发布很重要。我们为 X 讨论串构建了有韧性的推理管线。</p>`

    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-1" />))

    // EntryVocabEchoLayer is mounted inside ShadowDOM with source="rss"
    const shadow = container.querySelector('[data-testid="shadow-dom"]')
    expect(shadow?.querySelector('[data-testid="vocab-echo-layer"]')).not.toBeNull()
    expect(echoLayerSpy).toHaveBeenCalledWith({ entryId: "entry-x-1", source: "rss" })

    // TextSelectionToolbar receives onLookupVocab -> extracts sentence & bilingual translation
    const onLookupVocab = toolbarSpy.mock.calls.at(-1)?.[0]?.onLookupVocab
    expect(onLookupVocab).toBeTypeOf("function")

    await act(async () => {
      onLookupVocab({
        selectedText: "resilient",
        prefix: "We built ",
        suffix: " inference pipelines",
        startOffset: 31,
        endOffset: 40,
        timestamp: 100,
        rect: { top: 40, right: 120, bottom: 60, left: 40, width: 80, height: 20 },
      })
    })

    expect(vocabLookupPopoverSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryId: "entry-x-1",
        source: "rss",
        sentence: "We built resilient inference pipelines for X threads.",
        translation: "快速发布很重要。我们为 X 讨论串构建了有韧性的推理管线。",
        targetLanguage: "zh-CN",
      }),
    )

    // XRepliesSection also receives onLookupVocab and opens VocabLookupPopover with source="x_reply"
    const replyOnLookup = repliesSpy.mock.calls.at(-1)?.[0]?.onLookupVocab
    expect(replyOnLookup).toBeTypeOf("function")

    await act(async () => {
      replyOnLookup({
        selection: {
          selectedText: "transformer",
          timestamp: 200,
          rect: { top: 180, right: 260, bottom: 200, left: 180, width: 80, height: 20 },
        },
        sentence: "Great breakdown of transformer attention!",
        paragraph: "Great breakdown of transformer attention!",
        translation: "对 Transformer 注意力的精彩拆解！",
      })
    })

    expect(vocabLookupPopoverSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryId: "entry-x-1",
        source: "x_reply",
        sentence: "Great breakdown of transformer attention!",
        translation: "对 Transformer 注意力的精彩拆解！",
        targetLanguage: "zh-CN",
      }),
    )

    // Closing popover unmounts it
    const onClose = vocabLookupPopoverSpy.mock.calls.at(-1)?.[0]?.onClose
    await act(async () => onClose())
    expect(container.querySelector('[data-testid="vocab-lookup-popover"]')).toBeNull()
  })

  it("renders interactive sound-enabled VideoPlayer for video media and popper Media for photo media", async () => {
    mockEntry = {
      feedId: "feed-x-1",
      url: "https://x.com/karpathy/status/1800000002",
      guid: "x:tweet:1800000002",
      media: [
        {
          url: "https://video.twimg.com/ext_tw_video/12345/pu/vid/1280x720/clip.mp4",
          type: "video",
          preview_image_url: "https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/poster.jpg",
        },
        {
          url: "https://pbs.twimg.com/media/photo1.jpg",
          type: "photo",
          preview_image_url: "https://pbs.twimg.com/media/photo1_small.jpg",
          blurhash: "LKO2?U%2Tw=w",
        },
      ],
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-2" />))

    // Video renders VideoPlayer with variant="player", autoPlay={false}, poster, and sizing classes
    expect(container.querySelector('[data-testid="tweet-video-player"]')).not.toBeNull()
    expect(videoPlayerSpy).toHaveBeenCalledTimes(1)
    expect(videoPlayerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        src: "https://video.twimg.com/ext_tw_video/12345/pu/vid/1280x720/clip.mp4",
        poster: "https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/poster.jpg",
        variant: "player",
        autoPlay: false,
        className: "max-h-[75vh] w-full rounded-lg bg-black object-contain",
      }),
    )

    // Photo renders Media with popper enabled for framed lightbox preview
    expect(container.querySelector('[data-testid="tweet-media"]')).not.toBeNull()
    expect(mediaSpy).toHaveBeenCalledTimes(1)
    expect(mediaSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        src: "https://pbs.twimg.com/media/photo1.jpg",
        type: "photo",
        previewImageUrl: "https://pbs.twimg.com/media/photo1_small.jpg",
        blurhash: "LKO2?U%2Tw=w",
        popper: true,
      }),
    )

    // noMedia suppresses both video player and photo media
    mediaSpy.mockClear()
    videoPlayerSpy.mockClear()
    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-2" noMedia />))
    expect(container.querySelector('[data-testid="tweet-video-player"]')).toBeNull()
    expect(container.querySelector('[data-testid="tweet-media"]')).toBeNull()
    expect(videoPlayerSpy).not.toHaveBeenCalled()
    expect(mediaSpy).not.toHaveBeenCalled()
  })

  it("mounts XUnfollowButton with author props for X entries and omits it for non-X social entries", async () => {
    unfollowButtonSpy.mockClear()
    mockEntry = {
      feedId: "feed-x-1",
      url: "https://x.com/karpathy/status/1800000001",
      guid: "x:tweet:1800000001",
      author: "Andrej Karpathy (@karpathy)",
      authorUrl: "https://x.com/karpathy",
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-1" />))

    expect(container.querySelector('[data-testid="x-unfollow-button-mock"]')).not.toBeNull()
    expect(blockButtonSpy).toHaveBeenCalledWith(unfollowButtonSpy.mock.calls.at(-1)![0])
    expect(unfollowButtonSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        entryUrl: "https://x.com/karpathy/status/1800000001",
        author: "Andrej Karpathy (@karpathy)",
        authorUrl: "https://x.com/karpathy",
      }),
    )

    unfollowButtonSpy.mockClear()
    articleStatusBarSpy.mockClear()
    mockFeed = {
      id: "feed-masto-1",
      url: "https://mastodon.social/@user.rss",
      title: "Mastodon User",
    }
    mockEntry = {
      feedId: "feed-masto-1",
      url: "https://mastodon.social/@user/12345",
      guid: "masto:12345",
      author: "Mastodon User",
      authorUrl: "https://mastodon.social/@user",
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-masto-1" />))
    expect(container.querySelector('[data-testid="x-unfollow-button-mock"]')).toBeNull()
    expect(unfollowButtonSpy).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="x-block-button-mock"]')).toBeNull()
    expect(container.querySelector('[data-testid="x-article-status-bar-mock"]')).toBeNull()
    expect(articleStatusBarSpy).not.toHaveBeenCalled()
  })

  it("preserves inline media and skips duplicate bottom gallery for X Articles while mounting XArticleStatusBar", async () => {
    const articleHtml =
      '<article class="x-tweet x-article-tweet" data-x-tweet-id="1800000010" data-x-article-id="2134266264524890112"><section class="x-article" data-x-article-id="2134266264524890112" data-x-article-state="full"><figure class="x-article-cover"><img src="https://pbs.twimg.com/media/cover.jpg" /></figure><h1 class="x-article-title">Deep Systems Notes</h1><div class="x-article-body"><p>Paragraph 1</p><figure class="x-article-media"><img src="https://pbs.twimg.com/media/diagram.jpg" /></figure></div></section></article>'
    mockTweetHtml = articleHtml
    mockEntry = {
      feedId: "feed-x-1",
      url: "https://x.com/blackanger/status/1800000010",
      guid: "x:tweet:1800000010",
      author: "Blackanger (@blackanger)",
      authorUrl: "https://x.com/blackanger",
      title: "Deep Systems Notes",
      content: articleHtml,
      media: [
        { url: "https://pbs.twimg.com/media/cover.jpg", type: "photo" },
        { url: "https://pbs.twimg.com/media/diagram.jpg", type: "photo" },
      ],
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-article-1" />))

    // Inline media MUST stay enabled for X Articles so cover & figures render in-place
    expect(contentBodySpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryId: "entry-x-article-1",
        noMedia: false,
        className: expect.stringContaining("x-article-prose"),
      }),
    )

    // Bottom gallery MUST be skipped to avoid duplicating cover & inline images
    expect(container.querySelector('[data-testid="tweet-media"]')).toBeNull()
    expect(container.querySelector('[data-testid="tweet-video-player"]')).toBeNull()
    expect(mediaSpy).not.toHaveBeenCalled()
    expect(videoPlayerSpy).not.toHaveBeenCalled()

    // XArticleStatusBar is mounted with entry context
    expect(articleStatusBarSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryId: "entry-x-article-1",
        content: articleHtml,
        title: "Deep Systems Notes",
        externalUrl: "https://x.com/blackanger/status/1800000010",
      }),
    )

    // Explicit noMedia prop still disables inline media even for X Articles
    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-article-1" noMedia />))
    expect(contentBodySpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryId: "entry-x-article-1",
        noMedia: true,
      }),
    )
    expect(container.querySelector('[data-testid="tweet-media"]')).toBeNull()
  })

  it("keeps standard photo tweet inline-media suppression and bottom gallery unchanged", async () => {
    const regularTweetHtml =
      '<article class="x-tweet" data-x-tweet-id="1800000011"><div class="x-tweet-body"><p>Photo update</p><figure class="x-tweet-media"><img src="https://pbs.twimg.com/media/photo1.jpg" /></figure></div></article>'
    mockTweetHtml = regularTweetHtml
    mockEntry = {
      feedId: "feed-x-1",
      url: "https://x.com/karpathy/status/1800000011",
      guid: "x:tweet:1800000011",
      content: regularTweetHtml,
      title: "Photo update",
      media: [{ url: "https://pbs.twimg.com/media/photo1.jpg", type: "photo" }],
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-photo-1" />))

    expect(contentBodySpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryId: "entry-x-photo-1",
        noMedia: true,
      }),
    )
    expect(container.querySelector('[data-testid="tweet-media"]')).not.toBeNull()
    expect(mediaSpy).toHaveBeenCalledTimes(1)
  })

  it("mounts EntryTitleTranslationActions in the header for both X and non-X social entries", async () => {
    mockShowAITranslation = true
    mockEntry = {
      feedId: "feed-x-1",
      url: "https://x.com/karpathy/status/1800000001",
      guid: "x:tweet:1800000001",
      settings: { translation: true },
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-1" />))

    expect(showAITranslationSpy).toHaveBeenCalledWith("entry-x-1", true)
    expect(
      container.querySelector('[data-testid="entry-title-translation-actions-mock"]'),
    ).not.toBeNull()
    expect(translationActionsSpy).toHaveBeenLastCalledWith({
      entryId: "entry-x-1",
      translationEnabled: true,
    })
    expect(
      container.querySelector('[data-testid="download-entry-images-button-mock"]'),
    ).not.toBeNull()
    expect(downloadImagesButtonSpy).toHaveBeenLastCalledWith({
      entryId: "entry-x-1",
      id: "entry-x-1/download-images/social",
    })

    // Non-X social media entries also get translation actions in the header
    translationActionsSpy.mockClear()
    downloadImagesButtonSpy.mockClear()
    mockShowAITranslation = false
    mockEntry = {
      feedId: "feed-masto-1",
      url: "https://mastodon.social/@user/123456",
      guid: "mastodon:123456",
      media: [],
    }
    mockFeed = {
      id: "feed-masto-1",
      url: "https://mastodon.social/@user.rss",
      title: "Mastodon User",
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-masto-1" />))

    expect(
      container.querySelector('[data-testid="entry-title-translation-actions-mock"]'),
    ).not.toBeNull()
    expect(translationActionsSpy).toHaveBeenLastCalledWith({
      entryId: "entry-masto-1",
      translationEnabled: false,
    })
    expect(
      container.querySelector('[data-testid="download-entry-images-button-mock"]'),
    ).not.toBeNull()
    expect(downloadImagesButtonSpy).toHaveBeenLastCalledWith({
      entryId: "entry-masto-1",
      id: "entry-masto-1/download-images/social",
    })
  })

  it("wires onCorrectTranslation to open TranslationGlossaryModal when translation is enabled or present", async () => {
    const { PlainModal } = await import("~/components/ui/modal/stacked/custom-modal")
    const { TranslationGlossaryModal } = await import("../selection/TranslationGlossaryModal")

    // Disabled and no translation content -> omitted
    mockGlobalTranslationEnabled = false
    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-1" />))
    expect(toolbarSpy.mock.calls.at(-1)?.[0]?.onCorrectTranslation).toBeUndefined()

    // Present when translation content exists even if global toggle is off
    await act(async () =>
      root.render(
        <SocialMediaLayout entryId="entry-x-1" translation={{ content: "<p>已翻译正文</p>" }} />,
      ),
    )
    const onCorrectTranslation = toolbarSpy.mock.calls.at(-1)?.[0]?.onCorrectTranslation
    expect(onCorrectTranslation).toBeTypeOf("function")

    const selected = {
      selectedText: "上下文",
      isTranslation: true,
      originalParagraphText: "Context matters.",
      timestamp: 0,
      rect: { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
    }
    onCorrectTranslation(selected)

    expect(presentSpy).toHaveBeenCalledOnce()
    const modal = presentSpy.mock.calls[0]![0]
    expect(modal.CustomModalComponent).toBe(PlainModal)
    expect(modal.id).toBe("translation-glossary-correction")
    const dismiss = vi.fn()
    const element = modal.content({ dismiss })
    expect(element.type).toBe(TranslationGlossaryModal)
    expect(element.props).toEqual({
      entryId: "entry-x-1",
      language: "zh-CN",
      target: "content",
      selection: selected,
      feedId: "feed-x-1",
      feedTitle: "X · Following",
      category: "Social",
      dismiss,
    })

    // Also enabled when global translation setting is true
    mockGlobalTranslationEnabled = true
    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-1" />))
    expect(toolbarSpy.mock.calls.at(-1)?.[0]?.onCorrectTranslation).toBeTypeOf("function")
  })

  it("uses resolvedContent from useEntryContent for ContentBody and X Article detection before Zustand entry.content syncs", async () => {
    const hydratedArticleHtml =
      '<article class="x-tweet x-article-tweet" data-x-tweet-id="1800000099" data-x-article-id="2134266264524890999"><section class="x-article" data-x-article-id="2134266264524890999" data-x-article-state="full"><h1 class="x-article-title">Hydrated Early</h1><div class="x-article-body"><p>Body</p></div></section></article>'
    mockEntry = {
      feedId: "feed-x-1",
      url: "https://x.com/yetone/status/1800000099",
      guid: "x:tweet:1800000099",
      title: "Hydrated Early",
      content: undefined,
      media: [{ url: "https://pbs.twimg.com/media/cover.jpg", type: "photo" }],
    }
    mockResolvedEntryContent = hydratedArticleHtml

    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-99" />))

    expect(contentBodySpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryId: "entry-x-99",
        content: hydratedArticleHtml,
        noMedia: false,
        className: expect.stringContaining("x-article-prose"),
      }),
    )
    expect(articleStatusBarSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryId: "entry-x-99",
        content: hydratedArticleHtml,
      }),
    )
    expect(container.querySelector("article")?.dataset.xArticleState).toBe("full")
    expect(mediaSpy).not.toHaveBeenCalled()
  })

  it("forwards feed bound accountId to XAccountBanner and XUnfollowButton for account-scoped X feeds", async () => {
    accountBannerSpy.mockClear()
    unfollowButtonSpy.mockClear()
    mockFeed = {
      id: "feed-x-bob",
      url: "x://timeline/following?account=222",
      title: "X · Following (@bob)",
    }
    mockEntry = {
      feedId: "feed-x-bob",
      url: "https://x.com/karpathy/status/1800000055",
      guid: "x:tweet:1800000055",
      author: "Andrej Karpathy (@karpathy)",
      authorUrl: "https://x.com/karpathy",
    }

    await act(async () => root.render(<SocialMediaLayout entryId="entry-x-bob" />))

    expect(accountBannerSpy).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: "222" }))
    expect(blockButtonSpy).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: "222" }))
    expect(unfollowButtonSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accountId: "222",
        entryUrl: "https://x.com/karpathy/status/1800000055",
      }),
    )
  })
})
