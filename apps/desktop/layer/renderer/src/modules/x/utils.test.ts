import { describe, expect, it, vi } from "vitest"

import {
  buildXProfileUrl,
  buildXReplyPermalink,
  extractXAuthorHandle,
  formatCompactCount,
  formatXRateLimitReset,
  getXConnectionState,
  htmlToPlainText,
  isXAccountWarningState,
  isXEntry,
  resolveXExternalUrl,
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
})
