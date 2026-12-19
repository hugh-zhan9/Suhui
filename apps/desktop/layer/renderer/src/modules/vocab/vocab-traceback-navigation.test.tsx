// @vitest-environment happy-dom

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

import { getNavigateEntryPath } from "~/hooks/biz/useNavigateEntry"

import { VocabLibraryPage } from "./VocabLibraryPage"
import { buildVocabTracebackNavigation, VocabReviewView } from "./VocabReviewView"

const {
  listVocab,
  listDueForReview,
  routerNavigateSpy,
  mockSubscriptions,
  mockRouteState,
  toastError,
  toastInfo,
  toastSuccess,
} = vi.hoisted(() => {
  if (typeof document !== "undefined" && document.defaultView) {
    ;(globalThis as any).window = document.defaultView
  }
  return {
    listVocab: vi.fn(),
    listDueForReview: vi.fn(),
    routerNavigateSpy: vi.fn(),
    mockSubscriptions: new Map<string, { view: FeedViewType }>(),
    mockRouteState: {
      pathname: "/vocabulary",
      search: "",
      params: {} as Record<string, string | undefined>,
    },
    toastError: vi.fn(),
    toastInfo: vi.fn(),
    toastSuccess: vi.fn(),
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

vi.mock("@suhui/components/atoms/route.js", () => ({
  getReadonlyRoute: () => ({
    location: {
      pathname: mockRouteState.pathname,
      search: mockRouteState.search,
      hash: "",
    },
    params: mockRouteState.params,
    searchParams: new URLSearchParams(mockRouteState.search),
  }),
  getStableRouterNavigate: () => routerNavigateSpy,
}))

vi.mock("@suhui/components/hooks/useMobile.js", () => ({
  useMobile: () => false,
}))

vi.mock("@suhui/components/ui/sheet/context.js", () => ({
  useSheetContext: () => null,
}))

vi.mock("@suhui/store/subscription/getter", () => ({
  getSubscriptionByFeedId: (feedId: string) => mockSubscriptions.get(feedId),
}))

vi.mock("@suhui/store/entry/getter", () => ({
  getEntry: () => {},
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    vocab: {
      list: listVocab,
      listDueForReview,
    },
  },
}))

vi.mock("~/atoms/settings/general", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/atoms/settings/general")>()
  return {
    ...actual,
    useActionLanguage: () => "zh-CN",
  }
})

vi.mock("~/modules/app-layout/subview/hooks", () => ({
  useSubViewTitle: vi.fn(),
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    error: toastError,
    info: toastInfo,
    success: toastSuccess,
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
  entryId: "entry/old 1",
  source: "readability",
  sentence: "She ran a remarkable distributed systems benchmark.",
  translation: null,
  quote: "ran a remarkable",
  prefix: "",
  suffix: "",
  startOffset: null,
  endOffset: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  deletedAt: null,
  articleId: "entry/old 1",
  articleTitle: "Systems Deep Dive",
  articleUrl: "https://systems.example.com/bench",
  feedId: "feed/1",
  feedTitle: "Systems Weekly",
  feedUrl: "https://systems.example.com/feed.xml",
  ...overrides,
})

const makeItem = (contexts: VocabContextWithEntry[]): VocabItemWithContexts => ({
  id: "v1",
  lang: "en",
  term: "ran",
  lemma: "run",
  phonetic: "ræn",
  dictSummary: "v. 运行",
  aiNote: null,
  status: "new",
  reviewCount: 0,
  reviewState: null,
  dueAt: null,
  lastReviewedAt: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  deletedAt: null,
  contexts,
})

const makeDueItem = (contexts: VocabContextWithEntry[]): RuntimeVocabDueReviewItem => ({
  ...makeItem(contexts),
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

describe("Vocab traceback navigation end-to-end (real navigateEntry & getNavigateEntryPath)", () => {
  let container: HTMLDivElement
  let root: Root
  let client: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    mockSubscriptions.clear()
    mockRouteState.pathname = "/vocabulary"
    mockRouteState.search = ""
    mockRouteState.params = {}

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
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const settle = async () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
    })

  const findButton = (predicate: (text: string) => boolean) =>
    Array.from(container.querySelectorAll("button")).find((btn) =>
      predicate(btn.textContent?.trim() ?? ""),
    )

  it("VocabLibraryPage navigates via real navigateEntry without /timeline/undefined or literal null feedId", async () => {
    mockSubscriptions.set("feed/social-sub", { view: FeedViewType.SocialMedia })
    // Even if route params happened to hold a stale feedId, null/empty context.feedId must resolve to "all"
    mockRouteState.params = { feedId: "stale-feed" }

    const contexts: VocabContextWithEntry[] = [
      makeContext(),
      makeContext({
        id: "ctx-null-feed",
        entryId: "entry-null-1",
        source: "rss",
        quote: "   ",
        sentence: "Fallback sentence quote.",
        articleId: "entry-null-1",
        articleTitle: "Null Feed Article",
        feedId: null,
      }),
      makeContext({
        id: "ctx-empty-x",
        entryId: "tweet/99?a=1",
        source: "x_reply",
        quote: "serendipitous",
        articleId: "tweet/99?a=1",
        articleTitle: "Empty Feed X Reply",
        articleUrl: "https://x.com/alice/status/99",
        feedId: "",
        feedUrl: "x://timeline/following",
      }),
      makeContext({
        id: "ctx-sub-view",
        entryId: "sub-post-1",
        source: "rss",
        quote: "sub view",
        articleId: "sub-post-1",
        articleTitle: "Subscribed Social Post",
        articleUrl: "https://example.com/social/1",
        feedId: "feed/social-sub",
        feedUrl: "https://example.com/social.xml",
      }),
    ]

    const page: RuntimeVocabListPageResult = {
      items: [makeItem(contexts)],
      total: 1,
      offset: 0,
      limit: 50,
      nextCursor: null,
      hasMore: false,
    }
    listVocab.mockResolvedValue(page)
    listDueForReview.mockResolvedValue([])

    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <VocabLibraryPage />
        </QueryClientProvider>,
      ),
    )
    await settle()

    // 1. RSS readability context with special characters in feedId and entryId
    await act(async () => findButton((t) => t === "Systems Deep Dive")!.click())
    expect(routerNavigateSpy).toHaveBeenLastCalledWith(
      "/timeline/articles/feed%2F1/entry%2Fold%201?vocabContext=ctx-1&vocabSource=readability&vocabQuote=ran%20a%20remarkable",
    )

    // 2. Null feedId + whitespace-only quote -> uses "all" (never literal "null") and falls back to sentence
    await act(async () => findButton((t) => t === "Null Feed Article")!.click())
    expect(routerNavigateSpy).toHaveBeenLastCalledWith(
      "/timeline/articles/all/entry-null-1?vocabContext=ctx-null-feed&vocabSource=rss&vocabQuote=Fallback%20sentence%20quote.",
    )

    // 3. Empty-string feedId on X reply -> resolves to social-media/all and encodes entryId with / and ?
    await act(async () => findButton((t) => t === "Empty Feed X Reply")!.click())
    expect(routerNavigateSpy).toHaveBeenLastCalledWith(
      "/timeline/social-media/all/tweet%2F99%3Fa%3D1?vocabContext=ctx-empty-x&vocabSource=x_reply&vocabQuote=serendipitous",
    )

    // 4. Subscription view override -> resolves to social-media with encoded feedId
    await act(async () => findButton((t) => t === "Subscribed Social Post")!.click())
    expect(routerNavigateSpy).toHaveBeenLastCalledWith(
      "/timeline/social-media/feed%2Fsocial-sub/sub-post-1?vocabContext=ctx-sub-view&vocabSource=rss&vocabQuote=sub%20view",
    )

    // Assert none of the emitted URLs ever contain /timeline/undefined or literal /null/
    for (const [url] of routerNavigateSpy.mock.calls) {
      expect(url).not.toContain("/timeline/undefined/")
      expect(url).not.toContain("/null/")
    }
  })

  it("VocabReviewView navigates via real navigateEntry and getNavigateEntryPath never emits undefined or literal null", async () => {
    const xReplyCtx = makeContext({
      id: "ctx-rev-x",
      entryId: "tweet-77",
      source: "x_reply",
      quote: "ephemeral",
      articleId: "tweet-77",
      articleTitle: "@bob launch tweet",
      articleUrl: "https://x.com/bob/status/77",
      feedId: null,
      feedUrl: "x://timeline/following",
    })
    listDueForReview.mockResolvedValue([makeDueItem([xReplyCtx])])

    await act(async () => root.render(<VocabReviewView onClose={vi.fn()} />))
    await settle()

    // Flip card to reveal traceback button
    await act(async () => findButton((t) => t === "显示答案")!.click())
    await act(async () => findButton((t) => t === "@bob launch tweet")!.click())

    const expectedUrl =
      "/timeline/social-media/all/tweet-77?vocabContext=ctx-rev-x&vocabSource=x_reply&vocabQuote=ephemeral"
    expect(routerNavigateSpy).toHaveBeenLastCalledWith(expectedUrl)

    // Also confirm getNavigateEntryPath directly with buildVocabTracebackNavigation produces the exact same safe URL
    expect(getNavigateEntryPath(buildVocabTracebackNavigation(xReplyCtx))).toBe(expectedUrl)
    expect(getNavigateEntryPath(buildVocabTracebackNavigation(makeContext()))).toBe(
      "/timeline/articles/feed%2F1/entry%2Fold%201?vocabContext=ctx-1&vocabSource=readability&vocabQuote=ran%20a%20remarkable",
    )
  })
})
