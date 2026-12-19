import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createNodeRuntime } from "~/runtime/node-runtime"
import { setMainRuntime } from "~/runtime/registry"

import type { XFetch } from "./client"
import { createXClient, extractQueryIdsFromBundle, isReadOnlyXOperation } from "./client"
import { createXSessionStore } from "./session"
import {
  XAuthExpiredError,
  XNotConnectedError,
  XPollThrottledError,
  XRateLimitedError,
  XReadOnlyViolationError,
  XVerificationRequiredError,
} from "./types"
import { X_FOLLOWING_URL, X_FOR_YOU_URL, X_MIN_BACKGROUND_POLL_INTERVAL_MS } from "./url"

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  if (!headers.has("content-type")) headers.set("content-type", "application/json")
  return new Response(JSON.stringify(body), { ...init, headers })
}

function makeSimpleTimelinePayload(
  tweetId: string,
  text: string,
  container: "home" | "bookmarks" | "user" | "list" = "home",
) {
  const instructions = [
    {
      type: "TimelineAddEntries",
      entries: [
        {
          entryId: `tweet-${tweetId}`,
          content: {
            entryType: "TimelineTimelineItem",
            itemContent: {
              tweet_results: {
                result: {
                  __typename: "Tweet",
                  rest_id: tweetId,
                  core: {
                    user_results: {
                      result: {
                        __typename: "User",
                        rest_id: "u_1",
                        legacy: {
                          screen_name: "suhui_dev",
                          name: "Suhui Dev",
                          profile_image_url_https: "https://pbs.twimg.com/avatar.jpg",
                        },
                      },
                    },
                  },
                  legacy: {
                    id_str: tweetId,
                    conversation_id_str: tweetId,
                    created_at: "Fri Dec 18 15:00:00 +0000 2026",
                    full_text: text,
                    lang: "en",
                    favorite_count: 12,
                    retweet_count: 3,
                    reply_count: 1,
                    quote_count: 0,
                  },
                },
              },
            },
          },
        },
      ],
    },
  ]

  if (container === "home") {
    return { data: { home: { home_timeline_urt: { instructions } } } }
  }
  if (container === "bookmarks") {
    return { data: { bookmark_timeline_v2: { timeline: { instructions } } } }
  }
  if (container === "user") {
    return { data: { user: { result: { timeline_v2: { timeline: { instructions } } } } } }
  }
  return { data: { list: { tweets_timeline: { timeline: { instructions } } } } }
}

describe("X read-only GraphQL client", () => {
  let dataDir: string
  let nowMs: number

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "suhui-x-client-"))
    nowMs = 1_760_000_000_000
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  function setupConnectedClient(fetchImpl: XFetch, options?: Parameters<typeof createXClient>[0]) {
    const runtime = createNodeRuntime({ dataDir })
    const sessionStore = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })
    sessionStore.saveSession({
      authToken: "secret_auth_token_value",
      ct0: "secret_ct0_token_value",
      userHandle: "reader",
    })
    const client = createXClient({
      sessionStore,
      fetchImpl,
      now: () => nowMs,
      ...options,
    })
    return { client, sessionStore }
  }

  it("executes all read-only endpoints with GET, proper auth headers, and handle-to-id caching", async () => {
    const calls: Array<{ url: string; method?: string; headers: Headers }> = []
    const fetchMock = vi.fn<XFetch>(async (url, init) => {
      calls.push({ url, method: init.method, headers: new Headers(init.headers) })
      if (url.includes("/HomeLatestTimeline")) {
        return jsonResponse(makeSimpleTimelinePayload("101", "Following post", "home"))
      }
      if (url.includes("/HomeTimeline")) {
        return jsonResponse(makeSimpleTimelinePayload("102", "For You post", "home"))
      }
      if (url.includes("/Bookmarks")) {
        return jsonResponse(makeSimpleTimelinePayload("103", "Bookmarked post", "bookmarks"))
      }
      if (url.includes("/UserByScreenName")) {
        return jsonResponse({
          data: {
            user: {
              result: {
                __typename: "User",
                rest_id: "44196397",
                legacy: { screen_name: "karpathy", name: "Andrej Karpathy" },
              },
            },
          },
        })
      }
      if (url.includes("/UserTweets")) {
        return jsonResponse(makeSimpleTimelinePayload("104", "User tweet", "user"))
      }
      if (url.includes("/ListLatestTweetsTimeline")) {
        return jsonResponse(makeSimpleTimelinePayload("105", "List tweet", "list"))
      }
      if (url.includes("/ListsManagementPageTimeline")) {
        return jsonResponse({
          data: {
            viewer: {
              owned_lists: [
                { id_str: "999", name: "Systems", member_count: 10, subscriber_count: 2 },
              ],
            },
          },
        })
      }
      if (url.includes("/TweetDetail")) {
        const focalResult = makeSimpleTimelinePayload("101", "Focal tweet", "home").data.home!
          .home_timeline_urt.instructions[0]!.entries[0]!.content.itemContent.tweet_results.result
        const replyResult = makeSimpleTimelinePayload("201", "Top reply!", "home").data.home!
          .home_timeline_urt.instructions[0]!.entries[0]!.content.itemContent.tweet_results.result
        return jsonResponse({
          data: {
            threaded_conversation_with_injections_v2: {
              instructions: [
                {
                  type: "TimelineAddEntries",
                  entries: [
                    {
                      entryId: "tweet-101",
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: focalResult,
                          },
                        },
                      },
                    },
                    {
                      entryId: "conversationthread-201",
                      content: {
                        items: [
                          {
                            entryId: "conversationthread-201-tweet-201",
                            item: {
                              itemContent: {
                                tweet_results: {
                                  result: replyResult,
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        })
      }
      return new Response("Not found", { status: 404 })
    })

    const { client } = setupConnectedClient(fetchMock)

    const following = await client.fetchSource(X_FOLLOWING_URL)
    expect(following.entries[0]!.id).toBe("101")

    const forYou = await client.fetchSource(X_FOR_YOU_URL)
    expect(forYou.entries[0]!.id).toBe("102")

    const bookmarks = await client.fetchBookmarks()
    expect(bookmarks.entries[0]!.id).toBe("103")

    const userPage1 = await client.fetchUserTweets("@karpathy")
    expect(userPage1.entries[0]!.id).toBe("104")
    // Second call for same handle reuses cached userId without repeating UserByScreenName.
    await client.fetchUserTweets("karpathy")
    expect(calls.filter((c) => c.url.includes("/UserByScreenName"))).toHaveLength(1)

    const listPage = await client.fetchListTweets("999")
    expect(listPage.entries[0]!.id).toBe("105")

    const lists = await client.fetchUserLists()
    expect(lists).toHaveLength(1)
    expect(lists[0]!.sourceUrl).toBe("x://list/999")

    const detail = await client.fetchTweetReplies("https://x.com/suhui_dev/status/101")
    expect(detail.focalTweet?.id).toBe("101")
    expect(detail.replies).toHaveLength(1)
    expect(detail.replies[0]!.id).toBe("201")

    // Every single call must be HTTP GET with proper CSRF + cookie auth headers.
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call.method).toBe("GET")
      expect(call.headers.get("x-csrf-token")).toBe("secret_ct0_token_value")
      expect(call.headers.get("cookie")).toContain("auth_token=secret_auth_token_value")
      expect(call.headers.get("cookie")).toContain("ct0=secret_ct0_token_value")
      expect(call.headers.get("x-twitter-auth-type")).toBe("OAuth2Session")
    }
  })

  it("strictly refuses all write/mutation GraphQL operations with zero network calls", async () => {
    const fetchMock = vi.fn<XFetch>()
    const { client } = setupConnectedClient(fetchMock)

    const forbiddenMutations = [
      "CreateTweet",
      "DeleteTweet",
      "FavoriteTweet",
      "UnfavoriteTweet",
      "CreateRetweet",
      "CreateBookmark",
      "FollowUser",
      "SendDM",
    ]

    for (const op of forbiddenMutations) {
      expect(isReadOnlyXOperation(op)).toBe(false)
      await expect(client.requestGraphQL(op, {})).rejects.toThrow(XReadOnlyViolationError)
    }

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("discovers updated read-only queryIds on HTTP 404 and ignores mutation queryIds in bundles", async () => {
    const bundleSource = `
      {queryId:"NEW_HOME_ID_12345",operationName:"HomeLatestTimeline"}
      {queryId:"MUTATION_SHOULD_IGNORE",operationName:"CreateTweet"}
      {operationName:"Bookmarks",queryId:"NEW_BOOKMARKS_98765"}
    `
    expect(extractQueryIdsFromBundle(bundleSource)).toEqual({
      HomeLatestTimeline: "NEW_HOME_ID_12345",
      Bookmarks: "NEW_BOOKMARKS_98765",
    })

    const fetchMock = vi.fn<XFetch>(async (url, init) => {
      if (url === "https://x.com/") {
        // Discovery fetches public shell without sending user auth cookies.
        expect(new Headers(init.headers).get("cookie")).toBeNull()
        return new Response(
          `<html><script src="https://abs.twimg.com/responsive-web/client-web/main.abc123.js"></script></html>`,
          { status: 200 },
        )
      }
      if (url === "https://abs.twimg.com/responsive-web/client-web/main.abc123.js") {
        return new Response(bundleSource, { status: 200 })
      }
      if (url.includes("/NEW_HOME_ID_12345/HomeLatestTimeline")) {
        return jsonResponse(makeSimpleTimelinePayload("888", "Recovered after queryId rotation"))
      }
      return new Response("Not Found", { status: 404 })
    })

    const { client } = setupConnectedClient(fetchMock, {
      queryIds: { HomeLatestTimeline: "STALE_QUERY_ID" },
    })

    const page = await client.fetchFollowingTimeline()
    expect(page.entries[0]!.id).toBe("888")
    expect(client.getQueryId("HomeLatestTimeline")).toBe("NEW_HOME_ID_12345")
    expect(client.getQueryId("Bookmarks")).toBe("NEW_BOOKMARKS_98765")
  })

  it("classifies 401/403 into XAuthExpiredError, marks session expired, and pauses subsequent polling", async () => {
    const fetchMock = vi.fn<XFetch>(async () =>
      jsonResponse(
        {
          errors: [
            {
              code: 32,
              message: "Could not authenticate you with auth_token=secret_auth_token_value",
            },
          ],
        },
        { status: 401 },
      ),
    )

    const { client, sessionStore } = setupConnectedClient(fetchMock)

    await expect(client.fetchFollowingTimeline()).rejects.toThrow(XAuthExpiredError)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const status = sessionStore.getStatus()
    expect(status.status).toBe("expired")
    expect(status.connected).toBe(false)
    expect(status.lastError).not.toContain("secret_auth_token_value")

    // Subsequent calls must pause immediately without hitting X again.
    await expect(client.fetchBookmarks()).rejects.toThrow(XAuthExpiredError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(client.canPollSource(X_FOLLOWING_URL, "background").allowed).toBe(false)
  })

  it("classifies verification / anti-bot challenges into XVerificationRequiredError without bypassing or retrying", async () => {
    const fetchMock = vi.fn<XFetch>(async () =>
      jsonResponse(
        {
          errors: [
            {
              code: 326,
              message: "To protect our users from spam, this account is temporarily locked.",
            },
          ],
        },
        { status: 403 },
      ),
    )

    const { client, sessionStore } = setupConnectedClient(fetchMock)

    await expect(client.fetchFollowingTimeline()).rejects.toThrow(XVerificationRequiredError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sessionStore.getStatus().status).toBe("verification_required")

    // Polling stays paused cleanly until user re-authenticates.
    await expect(client.fetchFollowingTimeline()).rejects.toThrow(XVerificationRequiredError)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Also classifies Cloudflare / redirect challenge headers cleanly.
    sessionStore.saveSession({ authToken: "new_tok", ct0: "new_ct0" })
    fetchMock.mockResolvedValueOnce(
      new Response("", {
        status: 302,
        headers: { location: "https://x.com/account/access" },
      }),
    )
    await expect(client.fetchBookmarks()).rejects.toThrow(XVerificationRequiredError)
    expect(sessionStore.getStatus().status).toBe("verification_required")

    // HTTP 200 HTML challenge page (no cf-mitigated header or challenge URL) must also classify & pause.
    sessionStore.saveSession({ authToken: "new_tok_2", ct0: "new_ct0_2" })
    fetchMock.mockResolvedValueOnce(
      new Response(
        "<html><head><title>Just a moment...</title></head><body>cf-challenge</body></html>",
        {
          status: 200,
          headers: { "content-type": "text/html" },
        },
      ),
    )
    await expect(client.fetchFollowingTimeline()).rejects.toThrow(XVerificationRequiredError)
    expect(sessionStore.getStatus().status).toBe("verification_required")
    const callsAfter200TimelineChallenge = fetchMock.mock.calls.length
    await expect(client.fetchBookmarks()).rejects.toThrow(XVerificationRequiredError)
    expect(fetchMock).toHaveBeenCalledTimes(callsAfter200TimelineChallenge)

    // HTTP 200 HTML challenge page on fetchCurrentUserProfile must also classify & pause.
    sessionStore.saveSession({ authToken: "new_tok_3", ct0: "new_ct0_3" })
    fetchMock.mockResolvedValueOnce(
      new Response(
        "<html><head><title>Just a moment...</title></head><body>Checking browser</body></html>",
        {
          status: 200,
          headers: { "content-type": "text/html" },
        },
      ),
    )
    await expect(client.fetchCurrentUserProfile()).rejects.toThrow(XVerificationRequiredError)
    expect(sessionStore.getStatus().status).toBe("verification_required")
    const callsAfterProfileChallenge = fetchMock.mock.calls.length
    await expect(client.fetchCurrentUserProfile()).rejects.toThrow(XVerificationRequiredError)
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterProfileChallenge)
  })

  it("classifies HTTP 429 into XRateLimitedError with retry-after metadata and pauses until reset", async () => {
    const resetEpochSec = Math.floor((nowMs + 120_000) / 1000)
    const fetchMock = vi.fn<XFetch>(async () =>
      jsonResponse(
        { errors: [{ code: 88, message: "Rate limit exceeded" }] },
        {
          status: 429,
          headers: { "x-rate-limit-reset": String(resetEpochSec) },
        },
      ),
    )

    const { client, sessionStore } = setupConnectedClient(fetchMock)

    let caught: unknown
    try {
      await client.fetchFollowingTimeline()
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(XRateLimitedError)
    const rateErr = caught as XRateLimitedError
    expect(rateErr.resetAt).toBe(resetEpochSec * 1000)
    expect(rateErr.retryAfterMs).toBeGreaterThanOrEqual(119_000)
    expect(sessionStore.getStatus().status).toBe("rate_limited")

    // Immediate retry must be paused locally without hitting X.
    await expect(client.fetchBookmarks()).rejects.toThrow(XRateLimitedError)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // After cooldown expires, requests resume automatically.
    nowMs = resetEpochSec * 1000 + 1000
    fetchMock.mockResolvedValueOnce(
      jsonResponse(makeSimpleTimelinePayload("555", "Resumed!", "bookmarks")),
    )
    const page = await client.fetchBookmarks()
    expect(page.entries[0]!.id).toBe("555")
  })

  it("enforces >= 15 min minimum background poll interval and marks For You manual-only by default", async () => {
    const fetchMock = vi.fn<XFetch>(async (url) => {
      if (url.includes("/HomeTimeline")) {
        return jsonResponse(makeSimpleTimelinePayload("300", "For You on-demand"))
      }
      return jsonResponse(makeSimpleTimelinePayload("301", "Following background"))
    })

    // Even if caller passes a lower interval (e.g. 5s), client floors it to 15 minutes.
    const { client } = setupConnectedClient(fetchMock, {
      minBackgroundPollIntervalMs: 5_000,
    })

    // For You refuses background polling by default, but allows manual/on-demand polling.
    expect(client.canPollSource(X_FOR_YOU_URL, "background").allowed).toBe(false)
    await expect(client.fetchForYouTimeline({ trigger: "background" })).rejects.toThrow(
      XPollThrottledError,
    )
    expect(fetchMock).not.toHaveBeenCalled()

    const manualForYou = await client.fetchForYouTimeline({ trigger: "manual" })
    expect(manualForYou.entries[0]!.id).toBe("300")

    // Following allows first background poll, then throttles for 15 full minutes.
    const bg1 = await client.fetchFollowingTimeline({ trigger: "background" })
    expect(bg1.entries[0]!.id).toBe("301")

    nowMs += 10 * 60 * 1000 // +10 minutes (< 15 min)
    expect(client.canPollSource(X_FOLLOWING_URL, "background").allowed).toBe(false)
    await expect(client.fetchFollowingTimeline({ trigger: "background" })).rejects.toThrow(
      XPollThrottledError,
    )

    nowMs += X_MIN_BACKGROUND_POLL_INTERVAL_MS // past 15 min window
    expect(client.canPollSource(X_FOLLOWING_URL, "background").allowed).toBe(true)
    const bg2 = await client.fetchFollowingTimeline({ trigger: "background" })
    expect(bg2.entries[0]!.id).toBe("301")
  })

  it("throws XNotConnectedError when no session has been stored", async () => {
    const runtime = createNodeRuntime({ dataDir })
    const sessionStore = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })
    const fetchMock = vi.fn<XFetch>()
    const client = createXClient({ sessionStore, fetchImpl: fetchMock, now: () => nowMs })

    await expect(client.fetchFollowingTimeline()).rejects.toThrow(XNotConnectedError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("fetches current user profile read-only and uses getMainRuntime() fetch when fetchImpl is omitted", async () => {
    const runtime = createNodeRuntime({ dataDir })
    const fetchFeedSpy = vi.fn<typeof runtime.fetchFeed>(async (url) => {
      if (url.includes("/i/api/1.1/account/settings.json")) {
        return jsonResponse({ screen_name: "suhui_reader" })
      }
      if (url.includes("/UserByScreenName")) {
        return jsonResponse({
          data: {
            user: {
              result: {
                __typename: "User",
                rest_id: "777888",
                legacy: {
                  screen_name: "suhui_reader",
                  name: "Suhui Reader",
                  profile_image_url_https: "https://pbs.twimg.com/suhui.jpg",
                },
              },
            },
          },
        })
      }
      return new Response("Not Found", { status: 404 })
    })

    setMainRuntime({ ...runtime, fetchFeed: fetchFeedSpy })
    const sessionStore = createXSessionStore({ now: () => nowMs })
    sessionStore.saveSession({ authToken: "tok_runtime", ct0: "ct0_runtime" })

    const client = createXClient({ sessionStore, now: () => nowMs })
    const profile = await client.fetchCurrentUserProfile()

    expect(profile).toMatchObject({
      id: "777888",
      handle: "suhui_reader",
      name: "Suhui Reader",
      avatarUrl: "https://pbs.twimg.com/suhui.jpg",
    })
    expect(sessionStore.getStatus()).toMatchObject({
      connected: true,
      userId: "777888",
      userHandle: "suhui_reader",
      userName: "Suhui Reader",
      userAvatar: "https://pbs.twimg.com/suhui.jpg",
    })
    expect(fetchFeedSpy).toHaveBeenCalledTimes(2)
  })
})
