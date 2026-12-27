import { describe, expect, it } from "vitest"

import {
  buildXBookmarksSourceUrl,
  buildXFollowingSourceUrl,
  buildXForYouSourceUrl,
  buildXListSourceUrl,
  buildXSourceTitle,
  buildXUserSourceUrl,
  getDefaultXPollPolicy,
  isCanonicalXSourceUrl,
  isValidXHandle,
  isXSourceUrl,
  normalizeXAccountId,
  normalizeXHandle,
  normalizeXSourceUrl,
  parseXSourceUrl,
  parseXTweetUrl,
  X_BOOKMARKS_URL,
  X_FOLLOWING_URL,
  X_FOR_YOU_URL,
  X_MIN_BACKGROUND_POLL_INTERVAL_MS,
} from "./url"

describe("X URL parsing and normalization", () => {
  it("parses canonical x:// source URLs", () => {
    expect(parseXSourceUrl("x://timeline/following")).toEqual({
      kind: "following",
      canonicalUrl: X_FOLLOWING_URL,
      webUrl: "https://x.com/home",
      defaultPollMode: "background",
    })

    expect(parseXSourceUrl("x://timeline/for-you")).toEqual({
      kind: "for_you",
      canonicalUrl: X_FOR_YOU_URL,
      webUrl: "https://x.com/home",
      defaultPollMode: "manual",
    })

    expect(parseXSourceUrl("x://timeline/foryou")).toMatchObject({
      kind: "for_you",
      canonicalUrl: X_FOR_YOU_URL,
    })

    expect(parseXSourceUrl("x://bookmarks")).toEqual({
      kind: "bookmarks",
      canonicalUrl: X_BOOKMARKS_URL,
      webUrl: "https://x.com/i/bookmarks",
      defaultPollMode: "background",
    })

    expect(parseXSourceUrl("x://list/1739201928374")).toEqual({
      kind: "list",
      listId: "1739201928374",
      canonicalUrl: "x://list/1739201928374",
      webUrl: "https://x.com/i/lists/1739201928374",
      defaultPollMode: "background",
    })

    expect(parseXSourceUrl("x://user/OpenAI")).toEqual({
      kind: "user",
      handle: "openai",
      canonicalUrl: "x://user/openai",
      webUrl: "https://x.com/openai",
      defaultPollMode: "background",
    })
  })

  it.each([
    ["timeline/following", "following", "X · Following"],
    ["timeline/for_you", "for_you", "X · For You"],
    ["bookmarks", "bookmarks", "X · Bookmarks"],
    ["list/42", "list", "X List #42"],
  ])("preserves the account on %s and labels the source", (path, kind, title) => {
    const descriptor = parseXSourceUrl(`x://${path}///?account=%20Team.A-2_1%20`)!
    expect(descriptor).toMatchObject({
      kind,
      accountId: "team.a-2_1",
      canonicalUrl: `x://${path.replace("for_you", "for-you")}?account=team.a-2_1`,
    })
    expect(buildXSourceTitle(descriptor, "@Alice")).toBe(`${title} (@alice)`)
    expect(buildXSourceTitle(descriptor)).toBe(`${title} (team.a-2_1)`)
  })

  it("validates account IDs and never drops invalid query parameters", () => {
    expect(normalizeXAccountId(" A_b.9- ")).toBe("a_b.9-")
    expect(normalizeXAccountId("a".repeat(64))).toBe("a".repeat(64))
    for (const id of ["", "@name", "a/b", "a b", "用户", "a".repeat(65)]) {
      expect(normalizeXAccountId(id)).toBeNull()
      expect(() => buildXFollowingSourceUrl(id)).toThrow("Invalid X account ID")
    }
    expect(buildXForYouSourceUrl(" A ")).toBe("x://timeline/for-you?account=a")
    expect(buildXBookmarksSourceUrl("22")).toBe("x://bookmarks?account=22")
    expect(buildXListSourceUrl("42", "22")).toBe("x://list/42?account=22")
    for (const query of [
      "",
      "account",
      "account=",
      "account=%20",
      "account=a%20b",
      "account=aa/b",
      "account=a&account=b",
      "account=a&",
      "&account=a",
      "account=a?account=b",
      "Account=a",
      "foo=2",
      "account=a&foo=2",
    ]) {
      expect(parseXSourceUrl(`x://timeline/following/?${query}`)).toBeNull()
    }
    expect(parseXSourceUrl("x://user/alice?account=222")).toBeNull()
    expect(buildXSourceTitle(parseXSourceUrl(X_FOLLOWING_URL)!, "alice")).toBe("X · Following")
  })

  it("normalizes @handle and x.com / twitter.com web URLs", () => {
    expect(normalizeXSourceUrl("@Sama")).toBe("x://user/sama")
    expect(normalizeXSourceUrl("https://x.com/Karpathy/")).toBe("x://user/karpathy")
    expect(normalizeXSourceUrl("https://twitter.com/OpenAI?lang=en")).toBe("x://user/openai")
    expect(normalizeXSourceUrl("https://mobile.x.com/i/lists/123456789")).toBe("x://list/123456789")
    expect(normalizeXSourceUrl("https://twitter.com/lists/987654321/")).toBe("x://list/987654321")
    expect(normalizeXSourceUrl("https://x.com/i/bookmarks")).toBe("x://bookmarks")
    expect(normalizeXSourceUrl("https://x.com/home")).toBe("x://timeline/following")
    expect(normalizeXSourceUrl("x.com/paulg")).toBe("x://user/paulg")
  })

  it("rejects reserved paths, single tweet links, invalid handles, and preserves rsshub:// compatibility", () => {
    expect(parseXSourceUrl("rsshub://twitter/user/sama")).toBeNull()
    expect(parseXSourceUrl("https://rsshub.app/twitter/user/sama")).toBeNull()
    expect(parseXSourceUrl("https://x.com/sama/status/1800000000000")).toBeNull()
    expect(parseXSourceUrl("https://x.com/explore")).toBeNull()
    expect(parseXSourceUrl("https://x.com/i/flow/login")).toBeNull()
    expect(parseXSourceUrl("https://x.com/settings")).toBeNull()
    expect(parseXSourceUrl("user@example.com")).toBeNull()
    expect(parseXSourceUrl("@invalid-dash")).toBeNull()
    expect(parseXSourceUrl("@way_too_long_handle_123")).toBeNull()
    expect(parseXSourceUrl("x://list/not-a-number")).toBeNull()
    expect(parseXSourceUrl("x://timeline/unknown")).toBeNull()
    expect(parseXSourceUrl("https://example.com/feed.xml")).toBeNull()
    expect(isCanonicalXSourceUrl("https://x.com/sama")).toBe(false)
    expect(isCanonicalXSourceUrl("x://user/sama")).toBe(true)
    expect(isXSourceUrl("@sama")).toBe(true)
  })

  it("parses single X/Twitter status URLs for on-demand reply lookup", () => {
    expect(parseXTweetUrl("https://x.com/OpenAI/status/1890123456789012345?s=20")).toEqual({
      handle: "openai",
      tweetId: "1890123456789012345",
      canonicalUrl: "https://x.com/openai/status/1890123456789012345",
    })
    expect(parseXTweetUrl("https://twitter.com/i/web/status/1890123456789012345")).toEqual({
      handle: null,
      tweetId: "1890123456789012345",
      canonicalUrl: "https://x.com/i/status/1890123456789012345",
    })
    expect(parseXTweetUrl("https://x.com/sama")).toBeNull()
    expect(parseXTweetUrl("https://example.com/sama/status/123")).toBeNull()
  })

  it("exposes helper builders, titles, and conservative poll policies", () => {
    expect(isValidXHandle("sama")).toBe(true)
    expect(isValidXHandle("bad-handle")).toBe(false)
    expect(normalizeXHandle(" @Karpathy ")).toBe("karpathy")
    expect(buildXUserSourceUrl("@Karpathy")).toBe("x://user/karpathy")
    expect(buildXListSourceUrl("42")).toBe("x://list/42")
    expect(buildXListSourceUrl("abc")).toBeNull()

    const following = parseXSourceUrl(X_FOLLOWING_URL)!
    const forYou = parseXSourceUrl(X_FOR_YOU_URL)!
    const list = parseXSourceUrl("x://list/777")!
    const user = parseXSourceUrl("@karpathy")!

    expect(buildXSourceTitle(following)).toBe("X · Following")
    expect(buildXSourceTitle(forYou)).toBe("X · For You")
    expect(buildXSourceTitle(list)).toBe("X List #777")
    expect(buildXSourceTitle(user)).toBe("@karpathy")

    expect(getDefaultXPollPolicy(following)).toEqual({
      mode: "background",
      minBackgroundIntervalMs: X_MIN_BACKGROUND_POLL_INTERVAL_MS,
    })
    expect(getDefaultXPollPolicy(forYou)).toEqual({
      mode: "manual",
      minBackgroundIntervalMs: X_MIN_BACKGROUND_POLL_INTERVAL_MS,
    })
  })
})
