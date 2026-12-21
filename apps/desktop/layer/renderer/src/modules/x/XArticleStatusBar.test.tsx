// @vitest-environment happy-dom

import type { EntryModel } from "@suhui/store/entry/types"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { XArticleHydrateResult } from "./utils"
import { __resetXArticleAutoHydrateForTest } from "./utils"
import { XArticleStatusBar } from "./XArticleStatusBar"

const fetchEntryArticleSpy = vi.fn()
const upsertManyInSessionSpy = vi.fn()
const mockEntriesById = new Map<string, EntryModel>()

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    x: {
      fetchEntryArticle: (...args: unknown[]) => fetchEntryArticleSpy(...args),
    },
  },
}))

vi.mock("@suhui/store/entry/getter", () => ({
  getEntry: (id: string) => mockEntriesById.get(id),
}))

vi.mock("@suhui/store/entry/store", () => ({
  entryActions: {
    upsertManyInSession: (...args: unknown[]) => upsertManyInSessionSpy(...args),
  },
}))

const STUB_HTML =
  '<article class="x-tweet" data-x-tweet-id="9001" data-x-author-handle="blackanger"><div class="x-tweet-body"><p><a href="https://x.com/i/article/2134266264524890112" target="_blank" rel="noopener noreferrer">x.com/i/article/2134…</a></p></div></article>'

const PREVIEW_HTML =
  '<article class="x-tweet x-article-tweet" data-x-tweet-id="9001" data-x-article-id="2134266264524890112"><section class="x-article" data-x-article-id="2134266264524890112" data-x-article-state="preview"><h1 class="x-article-title">Preview Title</h1><p>Preview body</p></section></article>'

const FULL_HTML =
  '<article class="x-tweet x-article-tweet" data-x-tweet-id="9001" data-x-article-id="2134266264524890112"><section class="x-article" data-x-article-id="2134266264524890112" data-x-article-state="full"><figure class="x-article-cover"><img src="https://pbs.twimg.com/cover.jpg" /></figure><h1 class="x-article-title">Full Article Title</h1><div class="x-article-body"><p>Paragraph 1</p></div></section></article>'

function makeStoredEntry(overrides: Partial<EntryModel> = {}): EntryModel {
  return {
    id: "entry-stub-1",
    title: "https://x.com/i/article/2134266264524890112",
    url: "https://x.com/blackanger/status/9001",
    content: STUB_HTML,
    description: "https://x.com/i/article/2134266264524890112",
    guid: "x:tweet:9001",
    author: "Blackanger (@blackanger)",
    authorUrl: "https://x.com/blackanger",
    authorAvatar: "https://pbs.twimg.com/avatar.jpg",
    insertedAt: 1_730_000_000_000,
    publishedAt: 1_730_000_000_000,
    media: null,
    categories: null,
    attachments: null,
    extra: null,
    language: null,
    feedId: "feed-x-1",
    inboxHandle: null,
    read: true,
    sources: ["feed"],
    settings: null,
    deletedAt: null,
    readabilityContent: null,
    readabilityUpdatedAt: null,
    recordKind: "detail",
    ...overrides,
  }
}

describe("XArticleStatusBar", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    __resetXArticleAutoHydrateForTest()
    mockEntriesById.clear()
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    vi.clearAllMocks()
  })

  it("renders nothing and does not fetch for regular tweets or already-full X Articles", async () => {
    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId="entry-regular"
          content='<article class="x-tweet"><div class="x-tweet-body"><p>Plain tweet</p></div></article>'
          title="Plain tweet"
        />,
      ),
    )
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
    expect(fetchEntryArticleSpy).not.toHaveBeenCalled()

    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId="entry-full"
          content={FULL_HTML}
          title="Full Article Title"
          externalUrl="https://x.com/blackanger/status/9001"
        />,
      ),
    )
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
    expect(fetchEntryArticleSpy).not.toHaveBeenCalled()
  })

  it("auto-hydrates a bare X Article stub once, shows loading pill, preserves read status in store, and hides bar on full result", async () => {
    const stored = makeStoredEntry({ id: "entry-stub-1", read: true })
    mockEntriesById.set(stored.id, stored)

    let resolveFetch!: (value: XArticleHydrateResult) => void
    fetchEntryArticleSpy.mockReturnValueOnce(
      new Promise<XArticleHydrateResult>((resolve) => {
        resolveFetch = resolve
      }),
    )

    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId={stored.id}
          content={STUB_HTML}
          title={stored.title}
          externalUrl={stored.url}
        />,
      ),
    )

    expect(fetchEntryArticleSpy).toHaveBeenCalledTimes(1)
    expect(fetchEntryArticleSpy).toHaveBeenCalledWith(stored.id)

    const loadingBar = container.querySelector(
      '[data-testid="x-article-status-bar"]',
    ) as HTMLElement | null
    expect(loadingBar?.dataset.state).toBe("loading")
    expect(loadingBar?.textContent).toContain("正在加载 X 长文全文…")

    await act(async () => {
      resolveFetch({
        entryId: stored.id,
        articleId: "2134266264524890112",
        articleState: "full",
        title: "Full Article Title",
        description: "Rich summary",
        content: FULL_HTML,
        media: [{ url: "https://pbs.twimg.com/cover.jpg", type: "photo" }],
      })
    })

    expect(upsertManyInSessionSpy).toHaveBeenCalledTimes(1)
    expect(upsertManyInSessionSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        id: stored.id,
        feedId: "feed-x-1",
        author: "Blackanger (@blackanger)",
        read: true,
        title: "Full Article Title",
        description: "Rich summary",
        content: FULL_HTML,
        media: [{ url: "https://pbs.twimg.com/cover.jpg", type: "photo" }],
        recordKind: "detail",
      }),
    ])

    // Once full, the status bar disappears cleanly without clutter
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
  })

  it("prevents auto-retry loops on error, redacts secrets, and retries with forceRefresh: true on click", async () => {
    const stored = makeStoredEntry({ id: "entry-err-1", read: false })
    mockEntriesById.set(stored.id, stored)

    fetchEntryArticleSpy.mockRejectedValueOnce(
      new Error("X_AUTH_EXPIRED auth_token=secret_value ct0=csrf_value"),
    )

    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId={stored.id}
          content={STUB_HTML}
          title={stored.title}
          externalUrl={stored.url}
        />,
      ),
    )

    expect(fetchEntryArticleSpy).toHaveBeenCalledTimes(1)
    const bar = container.querySelector(
      '[data-testid="x-article-status-bar"]',
    ) as HTMLElement | null
    expect(bar?.dataset.state).toBe("error")
    const errText = container.querySelector('[data-testid="x-article-error-message"]')?.textContent
    expect(errText).toContain("X_AUTH_EXPIRED")
    expect(errText).not.toContain("secret_value")
    expect(errText).not.toContain("csrf_value")

    const openLink = container.querySelector(
      '[data-testid="x-article-open-in-x"]',
    ) as HTMLAnchorElement | null
    expect(openLink?.getAttribute("href")).toBe("https://x.com/blackanger/status/9001")
    expect(openLink?.textContent).toContain("在 X 中阅读")

    // Re-rendering and remounting must NOT auto-retry again in the same session
    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId={stored.id}
          content={STUB_HTML}
          title={stored.title}
          externalUrl={stored.url}
        />,
      ),
    )
    await act(async () => root.unmount())
    root = createRoot(container)
    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId={stored.id}
          content={STUB_HTML}
          title={stored.title}
          externalUrl={stored.url}
        />,
      ),
    )
    expect(fetchEntryArticleSpy).toHaveBeenCalledTimes(1)

    // Manual retry explicitly passes { forceRefresh: true }
    fetchEntryArticleSpy.mockResolvedValueOnce({
      entryId: stored.id,
      articleId: "2134266264524890112",
      articleState: "full",
      title: "Recovered Full Title",
      description: "Recovered summary",
      content: FULL_HTML,
      media: null,
    })

    const retryBtn = container.querySelector(
      '[data-testid="x-article-retry-btn"]',
    ) as HTMLButtonElement
    expect(retryBtn.textContent).toContain("重试加载长文")
    await act(async () => {
      retryBtn.click()
    })

    expect(fetchEntryArticleSpy).toHaveBeenCalledTimes(2)
    expect(fetchEntryArticleSpy).toHaveBeenLastCalledWith(stored.id, { forceRefresh: true })
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
  })

  it("shows retry/refresh and Read-on-X fallback when article remains in preview state", async () => {
    const stored = makeStoredEntry({ id: "entry-prev-1", content: PREVIEW_HTML })
    mockEntriesById.set(stored.id, stored)

    fetchEntryArticleSpy.mockResolvedValueOnce({
      entryId: stored.id,
      articleId: "2134266264524890112",
      articleState: "preview",
      title: "Preview Title",
      description: "Preview body",
      content: PREVIEW_HTML,
      media: null,
    })

    await act(async () =>
      root.render(
        <XArticleStatusBar entryId={stored.id} content={PREVIEW_HTML} title="Preview Title" />,
      ),
    )

    expect(fetchEntryArticleSpy).toHaveBeenCalledTimes(1)
    const bar = container.querySelector(
      '[data-testid="x-article-status-bar"]',
    ) as HTMLElement | null
    expect(bar?.dataset.state).toBe("preview")
    expect(container.querySelector('[data-testid="x-article-retry-btn"]')?.textContent).toContain(
      "重试加载长文",
    )
    const openLink = container.querySelector(
      '[data-testid="x-article-open-in-x"]',
    ) as HTMLAnchorElement
    expect(openLink.getAttribute("href")).toBe("https://x.com/i/article/2134266264524890112")
    expect(openLink.textContent).toContain("在 X 中阅读")

    // Remounting an already-attempted preview entry does NOT auto-fetch and shows subtle "刷新长文"
    await act(async () => root.unmount())
    root = createRoot(container)
    await act(async () =>
      root.render(
        <XArticleStatusBar entryId={stored.id} content={PREVIEW_HTML} title="Preview Title" />,
      ),
    )
    expect(fetchEntryArticleSpy).toHaveBeenCalledTimes(1)
    const refreshBtn = container.querySelector(
      '[data-testid="x-article-retry-btn"]',
    ) as HTMLButtonElement
    expect(refreshBtn.textContent).toContain("刷新长文")

    fetchEntryArticleSpy.mockResolvedValueOnce({
      entryId: stored.id,
      articleId: "2134266264524890112",
      articleState: "full",
      title: "Now Full",
      description: "Full body",
      content: FULL_HTML,
      media: null,
    })
    await act(async () => {
      refreshBtn.click()
    })
    expect(fetchEntryArticleSpy).toHaveBeenLastCalledWith(stored.id, { forceRefresh: true })
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
  })

  it("ignores stale UI state updates when switching entries mid-flight while still updating the old entry in store", async () => {
    const oldEntry = makeStoredEntry({ id: "entry-old-1" })
    mockEntriesById.set(oldEntry.id, oldEntry)

    let resolveOld!: (value: XArticleHydrateResult) => void
    fetchEntryArticleSpy.mockReturnValueOnce(
      new Promise<XArticleHydrateResult>((resolve) => {
        resolveOld = resolve
      }),
    )

    await act(async () =>
      root.render(
        <XArticleStatusBar entryId={oldEntry.id} content={STUB_HTML} title={oldEntry.title} />,
      ),
    )
    expect(
      (container.querySelector('[data-testid="x-article-status-bar"]') as HTMLElement | null)
        ?.dataset.state,
    ).toBe("loading")

    // Switch to a regular non-article entry before old request settles
    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId="entry-new-regular"
          content='<article class="x-tweet"><p>Normal tweet</p></article>'
          title="Normal tweet"
        />,
      ),
    )
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()

    await act(async () => {
      resolveOld({
        entryId: oldEntry.id,
        articleId: "2134266264524890112",
        articleState: "preview",
        title: "Old Preview",
        description: "Old summary",
        content: PREVIEW_HTML,
        media: null,
      })
    })

    // Old entry is updated in store, but new entry's UI stays untouched
    expect(upsertManyInSessionSpy).toHaveBeenCalledWith([
      expect.objectContaining({ id: oldEntry.id, title: "Old Preview" }),
    ])
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
  })

  it("auto-hydrates bare quoted X Article stubs with target=quote and preserves outer tweet title/media", async () => {
    const quoteStubHtml =
      '<article class="x-tweet" data-x-tweet-id="2133563175652196616"><div class="x-tweet-body"><p>Outer commentary</p></div><blockquote class="x-quote-tweet" data-x-quote-id="2133511178219647145"><header class="x-quote-header"><strong>AlexZ</strong> <a href="https://x.com/blackanger/status/2133511178219647145">@blackanger</a></header><div class="x-quote-body"><p><a href="https://x.com/i/article/2133509957995892736">x.com/i/article/2133…</a></p></div></blockquote></article>'
    const quoteFullHtml =
      '<article class="x-tweet" data-x-tweet-id="2133563175652196616"><div class="x-tweet-body"><p>Outer commentary</p></div><blockquote class="x-quote-tweet" data-x-quote-id="2133511178219647145"><header class="x-quote-header"><strong>AlexZ</strong></header><section class="x-quote-article" data-x-quote-article-id="2133509957995892736" data-x-quote-article-state="full"><h2>Quoted Full</h2><div class="x-quote-article-body"><p>Body</p></div></section></blockquote></article>'
    const stored = makeStoredEntry({
      id: "entry-quote-stub-1",
      title: "Outer commentary",
      description: "Outer description",
      content: quoteStubHtml,
      media: [{ url: "https://pbs.twimg.com/outer.jpg", type: "photo" }],
    })
    mockEntriesById.set(stored.id, stored)

    fetchEntryArticleSpy.mockResolvedValueOnce({
      entryId: stored.id,
      articleId: "2133509957995892736",
      articleState: "full",
      title: "Should not overwrite outer",
      description: "Should not overwrite desc",
      content: quoteFullHtml,
      media: null,
    })

    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId={stored.id}
          content={quoteStubHtml}
          title={stored.title}
          externalUrl={stored.url}
        />,
      ),
    )

    expect(fetchEntryArticleSpy).toHaveBeenCalledTimes(1)
    expect(fetchEntryArticleSpy).toHaveBeenCalledWith(stored.id, { target: "quote" })
    expect(upsertManyInSessionSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        id: stored.id,
        title: "Outer commentary",
        description: "Outer description",
        content: quoteFullHtml,
        media: [{ url: "https://pbs.twimg.com/outer.jpg", type: "photo" }],
      }),
    ])
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
  })

  it("shows on-demand expand button for quoted X Article previews without auto-fetching", async () => {
    const quotePreviewHtml =
      '<article class="x-tweet"><div class="x-tweet-body"><p>Great breakdown</p></div><blockquote class="x-quote-tweet" data-x-quote-id="2132089128166776885"><header class="x-quote-header"><strong>Author</strong></header><div class="x-quote-article" data-x-quote-article-id="2132084496115580928" data-x-quote-article-state="preview"><div class="x-quote-article-title"><strong>Quoted Title</strong></div><p class="x-quote-article-preview">Snippet</p></div></blockquote></article>'
    const stored = makeStoredEntry({
      id: "entry-quote-prev-1",
      title: "Great breakdown",
      content: quotePreviewHtml,
    })
    mockEntriesById.set(stored.id, stored)

    await act(async () =>
      root.render(
        <XArticleStatusBar entryId={stored.id} content={quotePreviewHtml} title={stored.title} />,
      ),
    )

    expect(fetchEntryArticleSpy).not.toHaveBeenCalled()
    const bar = container.querySelector('[data-testid="x-article-status-bar"]') as HTMLElement
    expect(bar?.dataset.target).toBe("quote")
    expect(bar?.dataset.state).toBe("preview")
    const btn = container.querySelector('[data-testid="x-article-retry-btn"]') as HTMLButtonElement
    expect(btn.textContent).toContain("展开引用长文")
    const openLink = container.querySelector(
      '[data-testid="x-article-open-in-x"]',
    ) as HTMLAnchorElement
    expect(openLink.getAttribute("href")).toBe("https://x.com/i/article/2132084496115580928")

    fetchEntryArticleSpy.mockResolvedValueOnce({
      entryId: stored.id,
      articleId: "2132084496115580928",
      articleState: "full",
      title: "Great breakdown",
      description: null,
      content: quotePreviewHtml.replace(
        'data-x-quote-article-state="preview"',
        'data-x-quote-article-state="full"',
      ),
      media: null,
    })

    await act(async () => {
      btn.click()
    })
    expect(fetchEntryArticleSpy).toHaveBeenCalledWith(stored.id, { target: "quote" })
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
  })

  it("silently suppresses X_ARTICLE_NOT_FOUND when auto-hydrating commentary tweets with an inline X Article link", async () => {
    const commentaryHtml =
      '<article class="x-tweet"><div class="x-tweet-body"><p>Long commentary recommending someone else article end to end <a href="https://x.com/i/article/2134115503853748224">x.com/i/article/2134…</a></p></div></article>'
    fetchEntryArticleSpy.mockRejectedValueOnce(
      new Error("X_ARTICLE_NOT_FOUND: 未找到该推文对应的 X 长文内容"),
    )

    await act(async () =>
      root.render(
        <XArticleStatusBar
          entryId="entry-commentary-1"
          content={commentaryHtml}
          title="Long commentary"
        />,
      ),
    )

    expect(fetchEntryArticleSpy).toHaveBeenCalledTimes(1)
    expect(fetchEntryArticleSpy).toHaveBeenCalledWith("entry-commentary-1")
    expect(container.querySelector('[data-testid="x-article-status-bar"]')).toBeNull()
  })
})
