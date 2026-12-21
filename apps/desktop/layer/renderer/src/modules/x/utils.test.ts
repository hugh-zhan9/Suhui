import { runtimeClient } from "@suhui/store/runtime"
import { describe, expect, it, vi } from "vitest"

import {
  buildXProfileUrl,
  buildXReplyPermalink,
  extractExternalLinksFromTweetHtml,
  extractQuotedXArticleUrl,
  extractXArticleUrl,
  extractXAuthorHandle,
  fetchXEntryArticle,
  formatCompactCount,
  formatXRateLimitReset,
  getQuotedXArticleState,
  getXArticleContentState,
  getXConnectionState,
  hasLinkedMainXArticle,
  htmlToPlainText,
  isXAccountWarningState,
  isXArticleContent,
  isXEntry,
  needsXArticleHydration,
  resolveXExternalUrl,
  sanitizeXArticleErrorMessage,
} from "./utils"

describe("modules/x/utils", () => {
  it("identifies X entries by guid, x.com/twitter.com url, or x:// feed url", () => {
    expect(isXEntry({ guid: "x:tweet:1800000001" })).toBe(true)
    expect(isXEntry({ url: "https://x.com/karpathy/status/1800000001" })).toBe(true)
    expect(isXEntry({ url: "https://twitter.com/sama/status/12345" })).toBe(true)
    expect(isXEntry({ url: "https://mobile.x.com/openai/status/999" })).toBe(true)
    expect(isXEntry({ feedUrl: "x://timeline/following" })).toBe(true)
    expect(isXEntry({ url: "https://example.com/post/1", guid: "post-1" })).toBe(false)
    expect(isXEntry({ url: "https://notx.com/user/status/1" })).toBe(false)
    expect(isXEntry({ feedUrl: "https://mastodon.social/@user.rss" })).toBe(false)
  })

  it("resolves external X url from tweet url or x:tweet guid", () => {
    expect(
      resolveXExternalUrl({
        url: "https://x.com/karpathy/status/1800000001",
        guid: "x:tweet:1800000001",
      }),
    ).toBe("https://x.com/karpathy/status/1800000001")

    expect(
      resolveXExternalUrl({
        url: null,
        guid: "x:tweet:1800000001",
      }),
    ).toBe("https://x.com/i/web/status/1800000001")

    expect(resolveXExternalUrl({ url: "https://example.com/post", guid: "abc" })).toBeNull()
  })

  it("builds profile and reply URLs cleanly with stripped @ and URL encoding", () => {
    expect(buildXProfileUrl("@@karpathy")).toBe("https://x.com/karpathy")
    expect(buildXProfileUrl("alice/evil?x=1")).toBe("https://x.com/alice%2Fevil%3Fx%3D1")
    expect(buildXProfileUrl("  @  ")).toBeNull()
    expect(buildXReplyPermalink("@karpathy", "1800000009")).toBe(
      "https://x.com/karpathy/status/1800000009",
    )
    expect(buildXReplyPermalink("alice/evil", "1800000009")).toBe(
      "https://x.com/alice%2Fevil/status/1800000009",
    )
    expect(buildXReplyPermalink("karpathy", "non-numeric")).toBeNull()
  })

  it("formats rate-limit reset timestamps cleanly", () => {
    const now = Date.UTC(2026, 11, 19, 8, 0, 0)
    const in15Min = now + 15 * 60_000
    expect(formatXRateLimitReset(in15Min, now)).toContain("约 15 分钟后恢复")
    expect(formatXRateLimitReset(Math.floor(in15Min / 1000), now)).toContain("约 15 分钟后恢复")
    expect(formatXRateLimitReset(now - 5000, now)).toBe("现已可重试")
    expect(formatXRateLimitReset(null, now)).toBeNull()
  })

  it("extracts plain text via inert DOMParser without innerHTML XSS or script text leaks", () => {
    const createElementSpy = vi.spyOn(document, "createElement")
    try {
      expect(htmlToPlainText("<p>Hello <b>world</b> &amp; friends!</p>")).toBe(
        "Hello world & friends!",
      )
      expect(
        htmlToPlainText(
          '<p>Safe text</p><img src="https://evil.example/x.png" onerror="window.__xss=1"><script>alert(1)</script><style>.x{color:red}</style>',
        ),
      ).toBe("Safe text")
      expect((globalThis as any).__xss).toBeUndefined()
      expect(createElementSpy).not.toHaveBeenCalled()
    } finally {
      createElementSpy.mockRestore()
    }

    expect(formatCompactCount(0)).toBe("0")
    expect(formatCompactCount(420)).toBe("420")
    expect(formatCompactCount(12_500)).toBe("12.5K")
    expect(formatCompactCount(2_000_000)).toBe("2M")
  })

  it("detects warning account states accurately", () => {
    const base = {
      connected: false,
      userHandle: "tester",
      userName: "Tester",
      userAvatar: null,
      updatedAt: 1,
      lastError: null,
      retryAfter: null,
      rateLimitResetAt: null,
    }
    expect(getXConnectionState(null)).toBe("disconnected")
    expect(isXAccountWarningState({ ...base, state: "expired", status: "expired" })).toBe(true)
    expect(
      isXAccountWarningState({
        ...base,
        state: "verification_required",
        status: "verification_required",
      }),
    ).toBe(true)
    expect(
      isXAccountWarningState({ ...base, connected: true, state: "connected", status: "connected" }),
    ).toBe(false)
    expect(isXAccountWarningState({ ...base, state: "rate_limited", status: "rate_limited" })).toBe(
      false,
    )
  })

  it("extracts X author handles from tweet URL, authorUrl, or author text while rejecting reserved paths", () => {
    expect(
      extractXAuthorHandle({
        url: "https://x.com/karpathy/status/1800000001?s=20",
        authorUrl: "https://x.com/other",
        author: "Other (@other)",
      }),
    ).toBe("karpathy")

    expect(
      extractXAuthorHandle({
        url: "https://twitter.com/OpenAI/status/1800000002",
      }),
    ).toBe("OpenAI")

    expect(
      extractXAuthorHandle({
        url: "https://x.com/i/web/status/1800000003",
        authorUrl: "https://mobile.x.com/sama/",
      }),
    ).toBe("sama")

    expect(
      extractXAuthorHandle({
        url: "https://x.com/i/status/1800000004",
        authorUrl: "https://x.com/home",
        author: "Andrej Karpathy (@karpathy)",
      }),
    ).toBe("karpathy")

    expect(extractXAuthorHandle({ author: "@paulg" })).toBe("paulg")
    expect(extractXAuthorHandle({ author: "  @sama  " })).toBe("sama")

    // Rejects reserved X paths, emails, non-X hosts, and plain display names.
    for (const reserved of [
      "i",
      "home",
      "explore",
      "search",
      "notifications",
      "messages",
      "settings",
      "compose",
      "intent",
    ]) {
      expect(extractXAuthorHandle({ authorUrl: `https://x.com/${reserved}` })).toBeNull()
      expect(extractXAuthorHandle({ author: `@${reserved}` })).toBeNull()
      expect(
        extractXAuthorHandle({ url: `https://x.com/${reserved}/status/1800000005` }),
      ).toBeNull()
    }

    expect(extractXAuthorHandle({ author: "alice@example.com" })).toBeNull()
    expect(extractXAuthorHandle({ author: "Just Display Name" })).toBeNull()
    expect(extractXAuthorHandle({ url: "https://example.com/karpathy/status/123" })).toBeNull()
  })

  it("identifies rendered X Article HTML reliably without false positives on regular tweets or literal text", () => {
    expect(
      isXArticleContent(
        '<article class="x-tweet x-article-tweet" data-x-tweet-id="1" data-x-article-id="2134"><section class="x-article" data-x-article-id="2134" data-x-article-state="full"><h1>Title</h1></section></article>',
      ),
    ).toBe(true)
    expect(isXArticleContent('<section class="x-article"><p>Preview</p></section>')).toBe(true)
    expect(isXArticleContent('<div data-x-article-id="2134266264524890112"></div>')).toBe(true)
    expect(
      isXArticleContent('<article class="x-tweet x-article-tweet"><p>Body</p></article>'),
    ).toBe(true)

    expect(
      isXArticleContent(
        '<article class="x-tweet"><div class="x-tweet-body"><p><a href="https://x.com/i/article/2134266264524890112">x.com/i/article/2134…</a></p></div></article>',
      ),
    ).toBe(false)
    expect(isXArticleContent("<p>Discussing data-x-article-id=123 in plain text</p>")).toBe(false)
    expect(isXArticleContent(null)).toBe(false)
    expect(isXArticleContent()).toBe(false)
  })

  it("classifies X Article content states (full, preview, stub, null) and protects commentary/quote tweets", () => {
    const fullHtml =
      '<article class="x-tweet x-article-tweet" data-x-article-id="100"><section class="x-article" data-x-article-id="100" data-x-article-state="full"><h1 class="x-article-title">Deep Dive</h1><div class="x-article-body"><p>See also https://x.com/i/article/999</p></div></section></article>'
    const previewHtml =
      '<article class="x-tweet x-article-tweet" data-x-article-id="100"><section class="x-article" data-x-article-id="100" data-x-article-state="preview"><p>Preview snippet</p></section></article>'
    const legacyStubHtml =
      '<article class="x-tweet" data-x-tweet-id="9001" data-x-author-handle="blackanger"><div class="x-tweet-body"><p><a href="https://x.com/i/article/2134266264524890112" target="_blank" rel="noopener noreferrer">x.com/i/article/2134…</a></p></div></article>'
    const retweetedStubHtml =
      '<article class="x-tweet"><div class="x-retweet-banner" data-x-retweeted-by="alice">Retweeted by Alice (@alice)</div><div class="x-tweet-body"><p><a href="https://mobile.x.com/i/article/2134266264524890112">x.com/i/article/2134…</a></p></div></article>'
    const shortLeadInStubHtml =
      '<article class="x-tweet"><div class="x-tweet-body"><p>新文章：<a href="https://twitter.com/i/article/2134266264524890112">x.com/i/article/2134…</a></p></div></article>'
    const commentaryTweetHtml =
      '<article class="x-tweet"><div class="x-tweet-body"><p>Really thoughtful essay on database internals and storage engines, worth reading end to end: <a href="https://x.com/i/article/2134266264524890112">x.com/i/article/2134…</a></p></div></article>'
    const quoteArticleTweetHtml =
      '<article class="x-tweet"><div class="x-tweet-body"><p>Recommended</p></div><blockquote class="x-quote-tweet" data-x-quote-id="222"><header class="x-quote-header"><strong>Bob</strong> <a href="https://x.com/bob/status/222">@bob</a></header><div class="x-quote-body"><p><a href="https://x.com/i/article/2134266264524890112">x.com/i/article/2134…</a></p></div></blockquote></article>'

    expect(getXArticleContentState(fullHtml)).toBe("full")
    expect(needsXArticleHydration({ content: fullHtml })).toBe(false)

    expect(getXArticleContentState(previewHtml)).toBe("preview")
    expect(needsXArticleHydration({ content: previewHtml })).toBe(true)

    expect(getXArticleContentState(legacyStubHtml)).toBe("stub")
    expect(
      getXArticleContentState(legacyStubHtml, "https://x.com/i/article/2134266264524890112"),
    ).toBe("stub")
    expect(
      needsXArticleHydration({
        content: legacyStubHtml,
        title: "https://x.com/i/article/2134266264524890112",
      }),
    ).toBe(true)

    expect(getXArticleContentState(retweetedStubHtml)).toBe("stub")
    expect(getXArticleContentState(shortLeadInStubHtml)).toBe("stub")
    expect(getXArticleContentState(null, "https://x.com/i/article/2134266264524890112")).toBe(
      "stub",
    )

    // Long commentary linking someone else's X Article is NOT treated as an auto-hydrate stub
    expect(getXArticleContentState(commentaryTweetHtml)).toBeNull()
    expect(needsXArticleHydration({ content: commentaryTweetHtml })).toBe(false)

    // Quote tweet referencing an article is NOT treated as a stub of the outer tweet
    expect(getXArticleContentState(quoteArticleTweetHtml)).toBeNull()
    expect(needsXArticleHydration({ content: quoteArticleTweetHtml })).toBe(false)

    // Regular tweet without any article link
    expect(getXArticleContentState("<article class='x-tweet'><p>Hello</p></article>")).toBeNull()
  })

  it("extracts canonical X Article URLs and sanitizes secret-bearing error messages", () => {
    expect(
      extractXArticleUrl({
        content: '<a href="https://m.twitter.com/i/article/2134266264524890112">link</a>',
      }),
    ).toBe("https://x.com/i/article/2134266264524890112")
    expect(
      extractXArticleUrl({
        content: '<section class="x-article" data-x-article-id="2134266264524890112"></section>',
      }),
    ).toBe("https://x.com/i/article/2134266264524890112")
    expect(
      extractXArticleUrl({
        content: null,
        title: "https://x.com/i/article/2134266264524890112",
      }),
    ).toBe("https://x.com/i/article/2134266264524890112")
    expect(extractXArticleUrl({ content: "<p>Hello</p>", title: "Hello" })).toBeNull()

    expect(
      sanitizeXArticleErrorMessage(
        "Request failed with auth_token=supersecret123; ct0=csrftoken456; Bearer tok_abc.def",
      ),
    ).toBe("Request failed with auth_token=[redacted]; ct0=[redacted]; Bearer [redacted]")
    expect(sanitizeXArticleErrorMessage("   ")).toBe("请求失败，请稍后重试")
  })

  it("forwards fetchXEntryArticle through runtimeClient.x adapter and throws cleanly if unavailable", async () => {
    const xBag = runtimeClient.x as Record<string, unknown>
    const previous = xBag.fetchEntryArticle
    try {
      delete xBag.fetchEntryArticle
      await expect(fetchXEntryArticle("entry-1")).rejects.toThrow("暂不支持自动加载 X 长文")

      const mockResult = {
        entryId: "entry-1",
        articleId: "2134266264524890112",
        articleState: "full" as const,
        title: "Full Article",
        description: "Summary",
        content: '<section class="x-article" data-x-article-state="full"><h1>Full</h1></section>',
        media: null,
      }
      const spy = vi.fn().mockResolvedValue(mockResult)
      xBag.fetchEntryArticle = spy

      await expect(fetchXEntryArticle("entry-1", { forceRefresh: true })).resolves.toEqual(
        mockResult,
      )
      expect(spy).toHaveBeenCalledWith("entry-1", { forceRefresh: true })
    } finally {
      if (previous === undefined) {
        delete xBag.fetchEntryArticle
      } else {
        xBag.fetchEntryArticle = previous
      }
    }
  })

  it("detects commentary-linked main X Articles and quoted X Article states cleanly", () => {
    const commentaryTweet =
      '<article class="x-tweet"><div class="x-tweet-body"><p>如果你喜欢用 Antigravity 一定要看看这篇长文 <a href="https://x.com/i/article/2134115503853748224">x.com/i/article/2134…</a></p></div></article>'
    expect(hasLinkedMainXArticle(commentaryTweet)).toBe(true)
    expect(
      hasLinkedMainXArticle(
        '<article class="x-tweet"><section class="x-article" data-x-article-state="full"><p>https://x.com/i/article/1</p></section></article>',
      ),
    ).toBe(false)

    const quoteStub =
      '<article class="x-tweet"><div class="x-tweet-body"><p>Outer</p></div><blockquote class="x-quote-tweet" data-x-quote-id="2133511178219647145"><div class="x-quote-body"><p><a href="https://x.com/i/article/2133509957995892736">x.com/i/article/2133…</a></p></div></blockquote></article>'
    expect(hasLinkedMainXArticle(quoteStub)).toBe(false)
    expect(getQuotedXArticleState(quoteStub)).toBe("stub")
    expect(extractQuotedXArticleUrl(quoteStub)).toBe("https://x.com/i/article/2133509957995892736")

    const quotePreview =
      '<article class="x-tweet"><blockquote class="x-quote-tweet" data-x-quote-id="2132"><div class="x-quote-article" data-x-quote-article-id="2131"><p>Snippet</p></div></blockquote></article>'
    expect(getQuotedXArticleState(quotePreview)).toBe("preview")
    expect(extractQuotedXArticleUrl(quotePreview)).toBe("https://x.com/i/article/2131")

    const quoteFull =
      '<article class="x-tweet"><blockquote class="x-quote-tweet" data-x-quote-id="2132"><section class="x-quote-article" data-x-quote-article-id="2131" data-x-quote-article-state="full"><p>Body</p></section></blockquote></article>'
    expect(getQuotedXArticleState(quoteFull)).toBe("full")
  })

  it("extracts deduplicated public external web links while filtering X, media, and private addresses", () => {
    const html = `<article class="x-tweet"><div class="x-tweet-body"><p>
      Read <a href="https://www.paulgraham.com/superlinear.html#top">Superlinear Returns</a>
      and <a href="https://www.paulgraham.com/superlinear.html#other">duplicate</a>
      and <a href="https://arxiv.org/abs/2612.28623">arxiv.org/abs/2612…</a>
      ignoring <a href="https://x.com/i/article/123">x article</a>,
      <a href="https://t.co/short">t.co</a>,
      <a href="https://example.com/pic.png">img</a>,
      <a href="http://localhost:3000/secret">local</a>,
      <a href="http://192.168.1.5/router">lan</a>
    </p></div></article>`

    expect(extractExternalLinksFromTweetHtml(html)).toEqual([
      {
        url: "https://www.paulgraham.com/superlinear.html",
        hostname: "paulgraham.com",
        displayLabel: "Superlinear Returns",
      },
      {
        url: "https://arxiv.org/abs/2612.28623",
        hostname: "arxiv.org",
        displayLabel: "arxiv.org/abs/2612.28623",
      },
    ])
  })
})
