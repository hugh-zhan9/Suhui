import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createNodeRuntime } from "~/runtime/node-runtime"
import { setMainRuntime } from "~/runtime/registry"

import type { XFetch } from "./client"
import {
  ALLOWED_READ_ONLY_OPERATIONS,
  createXClient,
  extractOperationsFromBundle,
  extractQueryIdsFromBundle,
  extractWebpackChunkUrls,
  extractXWebRouteChunkUrls,
  isReadOnlyXOperation,
} from "./client"
import { createXSessionStore } from "./session"
import {
  XAuthExpiredError,
  XClientError,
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

  it("throttles background polling by canonical scoped URL and never polls scoped For You", async () => {
    const fetchMock = vi.fn<XFetch>(async () =>
      jsonResponse(makeSimpleTimelinePayload("101", "post")),
    )
    const { client, sessionStore } = setupConnectedClient(fetchMock)
    sessionStore.saveAccount({ userId: "222", authToken: "bob_token", ct0: "bob_csrf" })
    const a = `${X_FOLLOWING_URL}?account=reader`
    const b = `${X_FOLLOWING_URL}?account=222`
    const background = { trigger: "background" } as const
    await client.fetchSource(a, background)
    expect(client.canPollSource(a).allowed).toBe(false)
    expect(client.canPollSource(b).allowed).toBe(true)
    await client.fetchSource(b, background)
    expect(client.canPollSource(b).allowed).toBe(false)
    await expect(client.fetchSource(a, background)).rejects.toThrow(XPollThrottledError)
    const forYou = `${X_FOR_YOU_URL}?account=222`
    expect(client.canPollSource(forYou).allowed).toBe(false)
    await expect(client.fetchSource(forYou, background)).rejects.toThrow(XPollThrottledError)
    await expect(client.fetchSource(`${X_FOLLOWING_URL}?account=333`)).rejects.toThrow(
      "绑定的 X 账号（333）未连接",
    )
    expect(
      fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("x-csrf-token")),
    ).toEqual(["secret_ct0_token_value", "bob_csrf"])
    nowMs += 1000
    sessionStore.saveAccount({ userId: "222", authToken: "new_bob_token", ct0: "new_bob_csrf" })
    expect(client.canPollSource(a).allowed).toBe(false)
    expect(client.canPollSource(b).allowed).toBe(true)
  })

  it.each([
    [401, "expired", "X_AUTH_EXPIRED"],
    [429, "rate_limited", "X_RATE_LIMITED"],
    [403, "verification_required", "X_VERIFICATION_REQUIRED"],
  ] as const)("isolates a %i response to the bound account", async (status, state, code) => {
    const fetchMock = vi
      .fn<XFetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { errors: status === 403 ? [{ code: 326, message: "Account locked" }] : [] },
          { status, headers: { "retry-after": "120" } },
        ),
      )
    const { client, sessionStore } = setupConnectedClient(fetchMock)
    sessionStore.saveAccount({
      userId: "222",
      userHandle: "bob",
      authToken: "bob_token",
      ct0: "bob_csrf",
    })
    const bound = "x://bookmarks?account=222"
    await expect(client.fetchSource(bound)).rejects.toMatchObject({ code })
    expect(sessionStore.getStatus("222").status).toBe(state)
    expect(sessionStore.getStatus().status).toBe("connected")
    expect(client.canPollSource(bound).allowed).toBe(false)
    expect(client.canPollSource("x://bookmarks").allowed).toBe(true)
    await expect(client.fetchSource(bound)).rejects.toThrow("@bob")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("pins errors to the requesting account through a primary switch and limits fallback to public reads", async () => {
    const fetchMock = vi.fn<XFetch>()
    const { client, sessionStore } = setupConnectedClient(fetchMock)
    sessionStore.saveAccount({ userId: "222", authToken: "bob_token", ct0: "bob_csrf" })
    fetchMock.mockImplementationOnce(async () => {
      sessionStore.setPrimaryAccount("222")
      return new Response("<html>challenge</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })
    })
    await expect(client.unfollowUser({ userId: "123" })).rejects.toThrow(XVerificationRequiredError)
    expect(sessionStore.getStatus("reader").status).toBe("verification_required")
    expect(sessionStore.getStatus().status).toBe("connected")
    sessionStore.setPrimaryAccount("reader")
    for (const url of [X_FOLLOWING_URL, X_FOR_YOU_URL, "x://bookmarks", "x://list/42"]) {
      await expect(client.fetchSource(url)).rejects.toThrow(XVerificationRequiredError)
      await expect(client.fetchSource(url, { accountId: "222" })).rejects.toThrow(
        XVerificationRequiredError,
      )
    }
    fetchMock.mockResolvedValueOnce(
      jsonResponse(makeSimpleTimelinePayload("123", "public", "user")),
    )
    expect(client.canPollSource("x://user/123").allowed).toBe(true)
    await client.fetchSource("x://user/123")
    expect(new Headers(fetchMock.mock.calls[1]![1].headers).get("x-csrf-token")).toBe("bob_csrf")
    await expect(client.fetchSource("x://user/123", { accountId: "reader" })).rejects.toThrow(
      XVerificationRequiredError,
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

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
      if (url.includes("/BookmarkTimeline") || url.includes("/Bookmarks")) {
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
      if (url.includes("/ListTimeline") || url.includes("/ListLatestTweetsTimeline")) {
        return jsonResponse(makeSimpleTimelinePayload("105", "List tweet", "list"))
      }
      if (url.includes("/listsManagementQuery") || url.includes("/ListsManagementPageTimeline")) {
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

  it("parses webpack chunk maps, fetches only targeted lazy chunks, and merges discovered featureSwitches/fieldToggles", async () => {
    const htmlWithChunkMap = `
      <html>
        <script src="https://abs.twimg.com/responsive-web/client-web/main.aaa11111.js"></script>
        <script>
          window.__chunkMap = {
            "api": "1111aaaa",
            "bundle.Bookmarks": "2222bbbb",
            "bundle.Lists": "3333cccc",
            "shared~bundle.Bookmarks~bundle.Lists": "4444dddd",
            "bundle.Settings": "5555eeee",
            "bundle.Grok": "6666ffff",
            "i18n/zh": "7777aaaa"
          };
          var p = "https://abs.twimg.com/responsive-web/client-web/" + chunkId + "." + hash + "a.js";
        </script>
      </html>
    `

    const bookmarkChunkUrls = extractWebpackChunkUrls(htmlWithChunkMap, "https://x.com", [
      "Bookmarks",
    ])
    expect(bookmarkChunkUrls).toContain(
      "https://abs.twimg.com/responsive-web/client-web/api.1111aaaa.a.js",
    )
    expect(bookmarkChunkUrls).toContain(
      "https://abs.twimg.com/responsive-web/client-web/bundle.Bookmarks.2222bbbb.a.js",
    )
    expect(bookmarkChunkUrls).toContain(
      "https://abs.twimg.com/responsive-web/client-web/shared~bundle.Bookmarks~bundle.Lists.4444dddd.a.js",
    )
    expect(bookmarkChunkUrls.some((u) => u.includes("bundle.Settings"))).toBe(false)
    expect(bookmarkChunkUrls.some((u) => u.includes("bundle.Grok"))).toBe(false)
    expect(bookmarkChunkUrls.some((u) => u.includes("i18n/zh"))).toBe(false)

    const fetchedAssetUrls: string[] = []
    let retriedBookmarksUrl = ""
    const fetchMock = vi.fn<XFetch>(async (url, init) => {
      if (url === "https://x.com/") {
        expect(new Headers(init.headers).get("cookie")).toBeNull()
        return new Response(htmlWithChunkMap, { status: 200 })
      }
      if (url.startsWith("https://abs.twimg.com/")) {
        expect(new Headers(init.headers).get("cookie")).toBeNull()
        fetchedAssetUrls.push(url)
        if (url.endsWith("main.aaa11111.js")) {
          return new Response(
            `{queryId:"HOME_MAIN_111111",operationName:"HomeTimeline",metadata:{featureSwitches:["existing_flag"],fieldToggles:[]}}`,
            { status: 200 },
          )
        }
        if (url.includes("bundle.Bookmarks.2222bbbb.a.js")) {
          return new Response(
            `{queryId:"LAZY_BOOKMARKS_77777",operationName:"Bookmarks",metadata:{featureSwitches:["brand_new_required_switch_2027","rweb_tipjar_consumption_enabled"],fieldToggles:["withNewBookmarkToggle"]}}`,
            { status: 200 },
          )
        }
        return new Response("/* empty chunk */", { status: 200 })
      }
      if (url.includes("/LAZY_BOOKMARKS_77777/Bookmarks")) {
        retriedBookmarksUrl = url
        return jsonResponse(makeSimpleTimelinePayload("991", "Loaded from lazy chunk", "bookmarks"))
      }
      return new Response("Not Found", { status: 404 })
    })

    const { client } = setupConnectedClient(fetchMock, {
      queryIds: { Bookmarks: "STALE_BOOKMARKS_ID" },
    })

    const page = await client.fetchBookmarks()
    expect(page.entries[0]!.id).toBe("991")
    expect(client.getQueryId("Bookmarks")).toBe("LAZY_BOOKMARKS_77777")
    expect(client.getWireOperationName("Bookmarks")).toBe("Bookmarks")
    expect(fetchedAssetUrls.some((u) => u.includes("bundle.Settings"))).toBe(false)
    expect(fetchedAssetUrls.some((u) => u.includes("bundle.Grok"))).toBe(false)

    // Newly discovered feature switch is defaulted to false without overwriting existing true defaults.
    const features = client.getFeatures()
    expect(features.brand_new_required_switch_2027).toBe(false)
    expect(features.rweb_tipjar_consumption_enabled).toBe(true)

    const parsedRetryUrl = new URL(retriedBookmarksUrl)
    const sentFeatures = JSON.parse(parsedRetryUrl.searchParams.get("features") ?? "{}") as Record<
      string,
      boolean
    >
    const sentFieldToggles = JSON.parse(
      parsedRetryUrl.searchParams.get("fieldToggles") ?? "{}",
    ) as Record<string, boolean>
    expect(sentFeatures.brand_new_required_switch_2027).toBe(false)
    expect(sentFieldToggles.withNewBookmarkToggle).toBe(false)
  })

  it("discovers x-web Vite/Relay route chunks, extracts providedVariables, and ignores Relay mutations", async () => {
    const entryHtml = `
      <!doctype html><html><head>
        <link rel="modulepreload" href="https://abs.twimg.com/x-web/x-web/entry-client-logged-out-abc123.js" />
      </head></html>
    `
    const entryJs = `
      import "./assets/startup-vendor-999999.js";
      import "./assets/startup-111111.js";
      import "./assets/startup-dynamic-222222.js";
    `
    const startupJs = `
      var q1={params:{id:\`LIVE_USER_BY_NAME_1\`,metadata:{},name:\`UserByScreenName\`,operationKind:\`query\`,text:null,providedVariables:{__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider:a,__relay_internal__pv__new_user_flag_2027:b}}};
      var m1={params:{id:\`MUTATION_CREATE_TWEET\`,metadata:{},name:\`CreateTweet\`,operationKind:\`mutation\`,text:null}};
      var m2={params:{id:\`MUTATION_FAKE_BOOKMARK\`,metadata:{},name:\`BookmarkTimeline\`,operationKind:\`mutation\`,text:null}};
    `
    const dynamicJs = `
      function rHome(){a=()=>W(()=>import(\`./home-chunk.js\`));b=g(\`/home\`)({})})))()}
      function rBm(){a=()=>W(()=>import(\`./bookmarks-chunk.js\`));b=g(\`/i/history/\`)({})})))()}
      function rLists(){a=()=>W(()=>import(\`./lists-chunk.js\`));b=g(\`/$username/lists/\`)({})})))()}
      function rListTl(){a=()=>W(()=>import(\`./list-tl-route.js\`));b=g(\`/i/lists/$listId/\`)({})})))()}
      function rUserTl(){a=()=>W(()=>import(\`./user-tl-route.js\`));b=g(\`/$username/_profile/all\`)({})})))()}
      function rDetail(){a=()=>W(()=>import(\`./detail-route.js\`));b=g(\`/$username/status/$id/\`)({})})))()}
    `
    expect(
      extractXWebRouteChunkUrls(
        dynamicJs,
        "https://abs.twimg.com/x-web/x-web/assets/startup-dynamic-222222.js",
        "https://x.com",
        ["Bookmarks"],
      ),
    ).toEqual(["https://abs.twimg.com/x-web/x-web/assets/bookmarks-chunk.js"])

    const parsedStartupOps = extractOperationsFromBundle(startupJs)
    expect(parsedStartupOps.UserByScreenName).toEqual({
      queryId: "LIVE_USER_BY_NAME_1",
      wireOperationName: "UserByScreenName",
      format: "relay",
      featureSwitches: [],
      fieldToggles: [],
      providedVariables: [
        "__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider",
        "__relay_internal__pv__new_user_flag_2027",
      ],
    })
    // Relay mutations (even with an allowlisted name) must be ignored.
    expect(parsedStartupOps.Bookmarks).toBeUndefined()

    const fetchMock = vi.fn<XFetch>(async (url, init) => {
      if (url === "https://x.com/") {
        expect(new Headers(init.headers).get("cookie")).toBeNull()
        return new Response(entryHtml, { status: 200 })
      }
      if (url.endsWith("entry-client-logged-out-abc123.js")) return new Response(entryJs)
      if (url.endsWith("startup-111111.js")) return new Response(startupJs)
      if (url.endsWith("startup-dynamic-222222.js")) return new Response(dynamicJs)
      if (url.endsWith("home-chunk.js")) {
        return new Response(
          `params:{id:\`LIVE_HOME_FORYOU_1\`,metadata:{},name:\`HomeTimeline\`,operationKind:\`query\`,text:null,providedVariables:{__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider:a}}
           params:{id:\`LIVE_HOME_LATEST_1\`,metadata:{},name:\`HomeLatestTimelineQuery\`,operationKind:\`query\`,text:null,providedVariables:{__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider:a}}`,
        )
      }
      if (url.endsWith("bookmarks-chunk.js")) {
        return new Response(
          `params:{id:\`LIVE_BOOKMARKS_1\`,metadata:{},name:\`BookmarkTimeline\`,operationKind:\`query\`,text:null,providedVariables:{__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider:a,__relay_internal__pv__extra_bm_pv:b}}`,
        )
      }
      if (url.endsWith("lists-chunk.js")) {
        return new Response(
          `params:{id:\`LIVE_LISTS_MGMT_1\`,metadata:{},name:\`listsManagementQuery\`,operationKind:\`query\`,text:null}`,
        )
      }
      if (url.endsWith("list-tl-route.js")) {
        return new Response(`import { q } from "./list-tl-query.js";`)
      }
      if (url.endsWith("list-tl-query.js")) {
        return new Response(
          `params:{id:\`LIVE_LIST_TL_1\`,metadata:{},name:\`ListTimeline\`,operationKind:\`query\`,text:null}`,
        )
      }
      if (url.endsWith("user-tl-route.js")) {
        return new Response(`import { q } from "./user-tl-query.js";`)
      }
      if (url.endsWith("user-tl-query.js")) {
        return new Response(
          `params:{id:\`LIVE_USER_TWEETS_1\`,metadata:{},name:\`UserTweets\`,operationKind:\`query\`,text:null}`,
        )
      }
      if (url.endsWith("detail-route.js")) {
        return new Response(`import { q } from "./detail-query.js";`)
      }
      if (url.endsWith("detail-query.js")) {
        return new Response(
          `params:{id:\`LIVE_TWEET_DETAIL_1\`,metadata:{},name:\`TweetDetail\`,operationKind:\`query\`,text:null}
           params:{id:\`LIVE_ARTICLE_BY_TWEET_1\`,metadata:{},name:\`ArticleByTweetId\`,operationKind:\`query\`,text:null}`,
        )
      }
      if (url.includes("/LIVE_BOOKMARKS_1/BookmarkTimeline")) {
        const sentVars = JSON.parse(new URL(url).searchParams.get("variables") ?? "{}") as Record<
          string,
          unknown
        >
        expect(
          sentVars.__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider,
        ).toBe(true)
        expect(sentVars.__relay_internal__pv__extra_bm_pv).toBe(false)
        return jsonResponse(makeSimpleTimelinePayload("777", "Relay bookmark", "bookmarks"))
      }
      return new Response("Not Found", { status: 404 })
    })

    const { client } = setupConnectedClient(fetchMock)
    const discovered = await client.discoverQueryIds({ force: true })

    for (const op of ALLOWED_READ_ONLY_OPERATIONS) {
      expect(discovered[op]).toBeTruthy()
    }
    expect(discovered).toEqual({
      HomeTimeline: "LIVE_HOME_FORYOU_1",
      HomeLatestTimeline: "LIVE_HOME_LATEST_1",
      Bookmarks: "LIVE_BOOKMARKS_1",
      UserByScreenName: "LIVE_USER_BY_NAME_1",
      UserTweets: "LIVE_USER_TWEETS_1",
      ListLatestTweetsTimeline: "LIVE_LIST_TL_1",
      ListsManagementPageTimeline: "LIVE_LISTS_MGMT_1",
      TweetDetail: "LIVE_TWEET_DETAIL_1",
      ArticleByTweetId: "LIVE_ARTICLE_BY_TWEET_1",
    })
    // Must never download startup-vendor-*.js.
    expect(fetchMock.mock.calls.some(([u]) => u.includes("startup-vendor"))).toBe(false)

    const bm = await client.fetchBookmarks()
    expect(bm.entries[0]!.id).toBe("777")
  })

  it("still runs per-operation 404 discovery for Bookmarks/Lists even after HomeTimeline already discovered within TTL, while honoring per-op cooldown", async () => {
    let discoveryPageFetches = 0
    const fetchMock = vi.fn<XFetch>(async (url) => {
      if (url === "https://x.com/") {
        discoveryPageFetches += 1
        return new Response(
          `<html>
            <script src="https://abs.twimg.com/responsive-web/client-web/main.111111.js"></script>
            <script>
              var m = {"bundle.Bookmarks":"22222222","bundle.Lists":"33333333"};
              var base = "https://abs.twimg.com/responsive-web/client-web/";
            </script>
          </html>`,
          { status: 200 },
        )
      }
      if (url.endsWith("main.111111.js")) {
        return new Response(`{queryId:"FRESH_HOME_12345",operationName:"HomeTimeline"}`)
      }
      if (url.includes("bundle.Bookmarks.22222222.js")) {
        return new Response(`{queryId:"FRESH_BM_12345",operationName:"Bookmarks"}`)
      }
      if (url.includes("bundle.Lists.33333333.js")) {
        return new Response(
          `{queryId:"FRESH_LISTS_12345",operationName:"ListsManagementPageTimeline"}`,
        )
      }
      if (url.includes("/FRESH_HOME_12345/HomeTimeline")) {
        return jsonResponse(makeSimpleTimelinePayload("1", "For You ok", "home"))
      }
      if (url.includes("/FRESH_BM_12345/Bookmarks")) {
        return jsonResponse(makeSimpleTimelinePayload("2", "Bookmarks ok", "bookmarks"))
      }
      if (url.includes("/FRESH_LISTS_12345/ListsManagementPageTimeline")) {
        return jsonResponse({
          data: { viewer: { owned_lists: [{ id_str: "42", name: "Core" }] } },
        })
      }
      return new Response("Not Found", { status: 404 })
    })

    const { client } = setupConnectedClient(fetchMock, {
      queryIds: {
        HomeTimeline: "STALE_HOME_1",
        Bookmarks: "STALE_BM_1",
        ListsManagementPageTimeline: "STALE_LISTS_1",
      },
    })

    // 1. HomeTimeline 404s -> discovers HomeTimeline from main.js (NOT Bookmarks or Lists).
    const forYou = await client.fetchForYouTimeline()
    expect(forYou.entries[0]!.id).toBe("1")
    expect(discoveryPageFetches).toBe(1)

    // 2. Immediately (within TTL!) Bookmarks 404s -> MUST still discover Bookmarks from lazy chunk!
    const bookmarks = await client.fetchBookmarks()
    expect(bookmarks.entries[0]!.id).toBe("2")
    expect(discoveryPageFetches).toBe(2)

    // 3. Immediately (within TTL!) Lists 404s -> MUST still discover Lists from lazy chunk!
    const lists = await client.fetchUserLists()
    expect(lists).toHaveLength(1)
    expect(lists[0]!.id).toBe("42")
    expect(discoveryPageFetches).toBe(3)

    // 4. Per-operation cooldown: if Bookmarks 404s again immediately, it must NOT loop discovery.
    fetchMock.mockImplementationOnce(async () => new Response("Not Found", { status: 404 }))
    await expect(client.fetchBookmarks()).rejects.toThrow(XClientError)
    expect(discoveryPageFetches).toBe(3)
  })

  it("includes operation name and sanitized GraphQL error message on HTTP 400/422/404 without leaking secrets", async () => {
    const fetchMock = vi.fn<XFetch>(async () =>
      jsonResponse(
        {
          errors: [
            {
              code: "GRAPHQL_VALIDATION_FAILED",
              message:
                "The following features cannot be null: missing_flag_xyz (cookie auth_token=secret_auth_token_value)",
              path: ["variable", "withIdentity"],
            },
          ],
        },
        { status: 400 },
      ),
    )

    const { client } = setupConnectedClient(fetchMock)

    let caught: unknown
    try {
      await client.fetchUserByScreenName("karpathy")
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(XClientError)
    const err = caught as XClientError
    expect(err.statusCode).toBe(400)
    expect(err.message).toContain("[UserByScreenName]")
    expect(err.message).toContain("HTTP 400")
    expect(err.message).toContain("missing_flag_xyz")
    expect(err.message).toContain("variable.withIdentity")
    expect(err.message).not.toContain("secret_auth_token_value")
    expect(err.message).not.toContain("secret_ct0_token_value")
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
    sessionStore.saveSession({ userHandle: "reader", authToken: "new_tok", ct0: "new_ct0" })
    fetchMock.mockResolvedValueOnce(
      new Response("", {
        status: 302,
        headers: { location: "https://x.com/account/access" },
      }),
    )
    await expect(client.fetchBookmarks()).rejects.toThrow(XVerificationRequiredError)
    expect(sessionStore.getStatus().status).toBe("verification_required")

    // HTTP 200 HTML challenge page (no cf-mitigated header or challenge URL) must also classify & pause.
    sessionStore.saveSession({ userHandle: "reader", authToken: "new_tok_2", ct0: "new_ct0_2" })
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
    sessionStore.saveSession({ userHandle: "reader", authToken: "new_tok_3", ct0: "new_ct0_3" })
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

  it("blocks one account directly by normalized handle or numeric ID with authenticated form POST", async () => {
    const fetchMock = vi.fn<XFetch>(async () =>
      jsonResponse({ id_str: "999", screen_name: "Alice_Dev", name: "Alice" }),
    )
    const { client } = setupConnectedClient(fetchMock)
    await expect(client.blockUser({ screenName: "@Alice_Dev" })).resolves.toEqual({
      ok: true,
      userId: "999",
      screenName: "Alice_Dev",
      name: "Alice",
    })
    await client.blockUser({ userId: "999", screenName: "Alice_Dev" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://x.com/i/api/1.1/blocks/create.json",
      expect.objectContaining({
        method: "POST",
        credentials: "omit",
        redirect: "manual",
        body: "screen_name=alice_dev",
      }),
    )
    expect(fetchMock.mock.calls[1]![1].body).toBe("user_id=999")
    await expect(
      client.blockUser({ userId: "invalid", screenName: "Alice_Dev" }),
    ).rejects.toMatchObject({ code: "X_INVALID_SOURCE" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const headers = new Headers(fetchMock.mock.calls[0]![1].headers)
    expect(headers.get("origin")).toBe("https://x.com")
    expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded")
    expect(headers.get("x-csrf-token")).toBe("secret_ct0_token_value")
    expect(headers.get("cookie")).toBe(
      "auth_token=secret_auth_token_value; ct0=secret_ct0_token_value",
    )
  })

  it("classifies block non-JSON and challenge responses without retrying", async () => {
    const fetchMock = vi
      .fn<XFetch>()
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(
        new Response("<html>challenge</html>", { headers: { "Content-Type": "text/html" } }),
      )
    const { client } = setupConnectedClient(fetchMock)
    await expect(client.blockUser({ userId: "999" })).rejects.toMatchObject({
      code: "X_PARSE_ERROR",
    })
    await expect(client.blockUser({ userId: "999" })).rejects.toThrow(XVerificationRequiredError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  describe("manual single-user unfollowUser", () => {
    it("posts to REST v1.1 friendships/destroy.json with proper auth headers and prefers user_id", async () => {
      const calls: Array<{ url: string; method?: string; headers: Headers; body: string }> = []
      const fetchMock = vi.fn<XFetch>(async (url, init) => {
        calls.push({
          url,
          method: init.method,
          headers: new Headers(init.headers),
          body: typeof init.body === "string" ? init.body : "",
        })
        return jsonResponse({
          id_str: "44196397",
          screen_name: "karpathy",
          name: "Andrej Karpathy",
          following: false,
        })
      })

      const { client } = setupConnectedClient(fetchMock)

      const byId = await client.unfollowUser({ userId: "44196397", screenName: "@karpathy" })
      expect(byId).toEqual({
        ok: true,
        userId: "44196397",
        screenName: "karpathy",
        name: "Andrej Karpathy",
        alreadyUnfollowed: false,
      })

      const byHandle = await client.unfollowUser({ screenName: "@Karpathy" })
      expect(byHandle.screenName).toBe("karpathy")

      expect(calls).toHaveLength(2)
      expect(calls[0]!.url).toBe("https://x.com/i/api/1.1/friendships/destroy.json")
      expect(calls[0]!.method).toBe("POST")
      expect(calls[0]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded")
      expect(calls[0]!.headers.get("origin")).toBe("https://x.com")
      expect(calls[0]!.headers.get("referer")).toBe("https://x.com/")
      expect(calls[0]!.headers.get("x-csrf-token")).toBe("secret_ct0_token_value")
      expect(calls[0]!.headers.get("x-twitter-auth-type")).toBe("OAuth2Session")
      expect(calls[0]!.headers.get("x-twitter-active-user")).toBe("yes")
      expect(calls[0]!.headers.get("cookie")).toBe(
        "auth_token=secret_auth_token_value; ct0=secret_ct0_token_value",
      )
      expect(calls[0]!.body).toBe("user_id=44196397")
      expect(calls[1]!.body).toBe("screen_name=karpathy")

      // GraphQL mutations MUST remain strictly rejected.
      expect(ALLOWED_READ_ONLY_OPERATIONS).not.toContain("UnfollowUser")
      await expect(client.requestGraphQL("UnfollowUser", {})).rejects.toThrow(
        XReadOnlyViolationError,
      )
    })

    it("rejects empty, invalid, or batch-like targets with zero network calls", async () => {
      const fetchMock = vi.fn<XFetch>()
      const { client } = setupConnectedClient(fetchMock)

      await expect(client.unfollowUser({})).rejects.toThrow(XClientError)
      await expect(client.unfollowUser({ userId: "not-a-number" })).rejects.toThrow(XClientError)
      await expect(client.unfollowUser({ screenName: "bad-handle!" })).rejects.toThrow(XClientError)
      await expect(client.unfollowUser(["a", "b"] as any)).rejects.toThrow(XClientError)
      await expect(client.unfollowUser({ screenName: ["a", "b"] as any })).rejects.toThrow(
        XClientError,
      )
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("classifies challenge HTML, 401/403, 429, and 404 errors and redacts secrets", async () => {
      const fetchMock = vi.fn<XFetch>()
      const { client, sessionStore } = setupConnectedClient(fetchMock)

      // 1. HTML challenge -> XVerificationRequiredError + verification_required status
      fetchMock.mockResolvedValueOnce(
        new Response("<html><title>Just a moment...</title><body>cf-challenge</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )
      await expect(client.unfollowUser({ screenName: "karpathy" })).rejects.toThrow(
        XVerificationRequiredError,
      )
      expect(sessionStore.getStatus().status).toBe("verification_required")

      // 2. 401 -> XAuthExpiredError + expired status
      sessionStore.saveSession({
        userHandle: "reader",
        authToken: "secret_auth_token_value",
        ct0: "secret_ct0_token_value",
      })
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { errors: [{ code: 32, message: "Could not authenticate you." }] },
          { status: 401 },
        ),
      )
      await expect(client.unfollowUser({ screenName: "karpathy" })).rejects.toThrow(
        XAuthExpiredError,
      )
      expect(sessionStore.getStatus().status).toBe("expired")

      // 3. 429 -> XRateLimitedError + rate_limited status
      sessionStore.saveSession({
        userHandle: "reader",
        authToken: "secret_auth_token_value",
        ct0: "secret_ct0_token_value",
      })
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { errors: [{ code: 88, message: "Rate limit exceeded" }] },
          {
            status: 429,
            headers: { "retry-after": "120" },
          },
        ),
      )
      await expect(client.unfollowUser({ screenName: "karpathy" })).rejects.toThrow(
        XRateLimitedError,
      )
      expect(sessionStore.getStatus().status).toBe("rate_limited")

      // 4. 404 -> XClientError with redacted secrets
      sessionStore.saveSession({
        userHandle: "reader",
        authToken: "secret_auth_token_value",
        ct0: "secret_ct0_token_value",
      })
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            errors: [
              {
                code: 50,
                message:
                  "User not found auth_token=secret_auth_token_value ct0=secret_ct0_token_value",
              },
            ],
          },
          { status: 404 },
        ),
      )
      const err = await client.unfollowUser({ screenName: "ghost" }).catch((e) => e)
      expect(err).toBeInstanceOf(XClientError)
      expect(err.code).toBe("X_HTTP_ERROR")
      expect(err.statusCode).toBe(404)
      expect(err.message).not.toContain("secret_auth_token_value")
      expect(err.message).not.toContain("secret_ct0_token_value")
    })
  })

  describe("read-only ArticleByTweetId", () => {
    it("fetches full X Article via read-only GET without features or providedVariables and discovers rotated queryId on 404", async () => {
      expect(ALLOWED_READ_ONLY_OPERATIONS).toContain("ArticleByTweetId")
      expect(isReadOnlyXOperation("ArticleByTweetId")).toBe(true)

      const calls: Array<{ url: string; method?: string }> = []
      const fetchMock = vi.fn<XFetch>(async (url, init) => {
        calls.push({ url, method: init.method })
        if (url.includes("/cdlQRFp3jA0rkHZOQqZM7Q/ArticleByTweetId")) {
          const parsed = new URL(url)
          expect(parsed.searchParams.has("features")).toBe(false)
          expect(parsed.searchParams.has("fieldToggles")).toBe(false)
          expect(JSON.parse(parsed.searchParams.get("variables") ?? "{}")).toEqual({
            restId: "190000000001",
          })
          return jsonResponse({
            data: {
              tweet_result_by_rest_id: {
                result: {
                  __typename: "Tweet",
                  rest_id: "190000000001",
                  core: {
                    user_results: {
                      result: {
                        __typename: "User",
                        rest_id: "u_art",
                        core: { screen_name: "writer", name: "Article Writer" },
                      },
                    },
                  },
                  article: {
                    article_results: {
                      result: {
                        rest_id: "art_99",
                        title: "Read-Only X Article",
                        preview_text: "Preview text",
                        content_state: {
                          blocks: [{ key: "b1", text: "Full article body", type: "unstyled" }],
                          entity_map: [],
                        },
                      },
                    },
                  },
                },
              },
            },
          })
        }
        return new Response("Not Found", { status: 404 })
      })

      const { client } = setupConnectedClient(fetchMock)
      const detail = await client.fetchArticleByTweetId("https://x.com/writer/status/190000000001")
      expect(calls).toHaveLength(1)
      expect(calls[0]!.method).toBe("GET")
      expect(detail).not.toBeNull()
      expect(detail!.tweetId).toBe("190000000001")
      expect(detail!.article).toMatchObject({
        id: "art_99",
        title: "Read-Only X Article",
        hasFullContent: true,
        contentHtml: "<p>Full article body</p>",
      })

      // Invalid tweet ID rejects with zero extra network calls.
      await expect(client.fetchArticleByTweetId("not-a-tweet")).rejects.toThrow(XClientError)
      expect(calls).toHaveLength(1)
    })

    it("returns null when tweet has no article and auto-discovers ArticleByTweetId on 404", async () => {
      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (url === "https://x.com/") {
          return new Response(
            `<link rel="modulepreload" href="https://abs.twimg.com/x-web/x-web/entry-client-abc.js" />`,
          )
        }
        if (url.endsWith("entry-client-abc.js")) {
          return new Response(`import "./assets/startup-dynamic-xyz.js";`)
        }
        if (url.endsWith("startup-dynamic-xyz.js")) {
          return new Response(
            `function rArt(){a=()=>W(()=>import(\`./article-chunk.js\`));b=g(\`/$username/article/$id/\`)({})})))()}`,
          )
        }
        if (url.endsWith("article-chunk.js")) {
          return new Response(
            `params:{id:\`ROTATED_ARTICLE_QID_9\`,metadata:{},name:\`ArticleByTweetId\`,operationKind:\`query\`,text:null}`,
          )
        }
        if (url.includes("/ROTATED_ARTICLE_QID_9/ArticleByTweetId")) {
          return jsonResponse({
            data: {
              tweet_result_by_rest_id: {
                result: {
                  __typename: "Tweet",
                  rest_id: "190000000002",
                  legacy: { full_text: "plain" },
                },
              },
            },
          })
        }
        return new Response("Not Found", { status: 404 })
      })

      const { client } = setupConnectedClient(fetchMock, {
        queryIds: { ArticleByTweetId: "STALE_ARTICLE_QID" },
      })

      const result = await client.fetchArticleByTweetId("190000000002")
      expect(result).toBeNull()
      expect(client.getQueryId("ArticleByTweetId")).toBe("ROTATED_ARTICLE_QID_9")
    })
  })
})
