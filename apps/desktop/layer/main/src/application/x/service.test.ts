import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { sqliteMigrations } from "@suhui/database/drizzle/sqlite-baseline"
import { resetRuntimeDbType, setRuntimeDbType } from "@suhui/database/schemas/runtime"
import * as schema from "@suhui/database/schemas/sqlite"
import { EntryService } from "@suhui/database/services/entry"
import { XReplyService } from "@suhui/database/services/x-reply"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import { join } from "pathe"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createNodeRuntime } from "~/runtime/node-runtime"

import type { XFetch } from "./client"
import { createXClient } from "./client"
import {
  buildStableXEntryId,
  createXApplicationService,
  extractTweetIdFromEntry,
  X_DEFAULT_FEED_VIEW,
  X_MIN_UNFOLLOW_INTERVAL_MS,
  X_REPLIES_CACHE_TTL_MS,
} from "./service"
import { createXSessionStore } from "./session"
import {
  XAuthExpiredError,
  XClientError,
  XNotConnectedError,
  XPollThrottledError,
  XVerificationRequiredError,
} from "./types"
import {
  X_BOOKMARKS_URL,
  X_FOLLOWING_URL,
  X_FOR_YOU_URL,
  X_MIN_BACKGROUND_POLL_INTERVAL_MS,
} from "./url"

const database = vi.hoisted(() => ({ db: undefined as any }))
vi.mock("@suhui/database/db", () => ({
  get db() {
    return database.db
  },
}))

const raw = new DatabaseSync(":memory:")
database.db = drizzle(
  async (sql, params, method) => {
    const statement = raw.prepare(sql)
    statement.setReturnArrays(true)
    if (method === "run") {
      statement.run(...(params as never[]))
      return { rows: [] }
    }
    const rows = statement.all(...(params as never[])) as unknown as unknown[][]
    return { rows: method === "get" ? (rows[0] ?? []) : rows }
  },
  { schema },
)
for (const migration of sqliteMigrations) {
  for (const statement of migration.statements) raw.exec(statement)
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  if (!headers.has("content-type")) headers.set("content-type", "application/json")
  return new Response(JSON.stringify(body), { ...init, headers })
}

function makeTweetResult({
  id,
  text,
  authorId = "u_karpathy",
  handle = "karpathy",
  name = "Andrej Karpathy",
  avatar = "https://pbs.twimg.com/karpathy.jpg",
  conversationId = id,
  inReplyToStatusId,
  inReplyToUserId,
  createdAt = "Fri Dec 18 15:00:00 +0000 2026",
  likeCount = 42,
  replyCount = 5,
  mediaUrl,
}: {
  id: string
  text: string
  authorId?: string
  handle?: string
  name?: string
  avatar?: string
  conversationId?: string
  inReplyToStatusId?: string
  inReplyToUserId?: string
  createdAt?: string
  likeCount?: number
  replyCount?: number
  mediaUrl?: string
}) {
  return {
    __typename: "Tweet",
    rest_id: id,
    core: {
      user_results: {
        result: {
          __typename: "User",
          rest_id: authorId,
          legacy: {
            screen_name: handle,
            name,
            profile_image_url_https: avatar,
          },
        },
      },
    },
    legacy: {
      id_str: id,
      conversation_id_str: conversationId,
      in_reply_to_status_id_str: inReplyToStatusId,
      in_reply_to_user_id_str: inReplyToUserId,
      created_at: createdAt,
      full_text: text,
      lang: "en",
      favorite_count: likeCount,
      retweet_count: 7,
      reply_count: replyCount,
      quote_count: 1,
      ...(mediaUrl
        ? {
            extended_entities: {
              media: [
                {
                  type: "photo",
                  media_url_https: mediaUrl,
                  original_info: { width: 1200, height: 800 },
                },
              ],
            },
          }
        : {}),
    },
  }
}

function makeTimelinePayload(
  tweetResults: ReturnType<typeof makeTweetResult>[],
  container: "home" | "bookmarks" | "user" | "list" = "home",
) {
  const instructions = [
    {
      type: "TimelineAddEntries",
      entries: tweetResults.map((result) => ({
        entryId: `tweet-${result.rest_id}`,
        content: {
          entryType: "TimelineTimelineItem",
          itemContent: {
            tweet_results: { result },
          },
        },
      })),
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

describe("XApplicationService", () => {
  let dataDir: string
  let nowMs: number

  beforeEach(() => {
    setRuntimeDbType("sqlite")
    raw.exec("DELETE FROM x_entry_replies; DELETE FROM entries; DELETE FROM feeds;")
    dataDir = mkdtempSync(join(tmpdir(), "suhui-x-service-"))
    nowMs = 1_760_000_000_000
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetRuntimeDbType()
    rmSync(dataDir, { recursive: true, force: true })
  })

  afterAll(() => {
    raw.close()
  })

  function setupService(
    fetchImpl: XFetch,
    trackedSpy = vi.fn((task: () => Promise<any>) => task()),
  ) {
    const runtime = createNodeRuntime({ dataDir })
    const sessionStore = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })
    const client = createXClient({ sessionStore, fetchImpl, now: () => nowMs })
    const service = createXApplicationService({
      client,
      sessionStore,
      now: () => nowMs,
      entryService: EntryService,
      replyService: XReplyService,
      runTrackedOperation: trackedSpy,
    })
    return { service, client, sessionStore, trackedSpy }
  }

  describe("account & session management", () => {
    it("saves encrypted session, verifies current user online, never exposes secrets, and clears cleanly", async () => {
      const authToken = "secret_auth_token_abc123"
      const ct0 = "secret_ct0_token_xyz789"
      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (url.endsWith("/i/api/1.1/account/settings.json")) {
          return jsonResponse({ screen_name: "suhui_reader" })
        }
        if (url.includes("/UserByScreenName")) {
          return jsonResponse({
            data: {
              user: {
                result: {
                  __typename: "User",
                  rest_id: "9001",
                  legacy: {
                    screen_name: "suhui_reader",
                    name: "Suhui Reader",
                    profile_image_url_https: "https://pbs.twimg.com/reader.jpg",
                  },
                },
              },
            },
          })
        }
        return new Response("Not found", { status: 404 })
      })

      const { service } = setupService(fetchMock)

      expect(service.getAccountStatus()).toMatchObject({
        connected: false,
        status: "disconnected",
        state: "disconnected",
        userHandle: null,
        userName: null,
        updatedAt: null,
        lastError: null,
        rateLimitResetAt: null,
        retryAfter: null,
      })

      const status = await service.saveSession({ authToken, ct0 })
      expect(status).toEqual({
        connected: true,
        status: "connected",
        state: "connected",
        userId: "9001",
        userHandle: "suhui_reader",
        userName: "Suhui Reader",
        userAvatar: "https://pbs.twimg.com/reader.jpg",
        updatedAt: nowMs,
        lastError: null,
        rateLimitResetAt: null,
        retryAfter: null,
      })
      expect(JSON.stringify(status)).not.toContain(authToken)
      expect(JSON.stringify(status)).not.toContain(ct0)
      expect(service.getAccountStatus()).toEqual(status)

      const cleared = service.clearSession()
      expect(cleared).toMatchObject({
        connected: false,
        status: "disconnected",
        state: "disconnected",
        userHandle: null,
      })
    })

    it("supports cookieHeader fallback and stays connected when offline during verification", async () => {
      const fetchMock = vi.fn<XFetch>(async () => {
        throw new TypeError("fetch failed: ENOTFOUND")
      })
      const { service } = setupService(fetchMock)

      const status = await service.saveSession({
        cookieHeader: "Cookie: auth_token=cookie_auth_111; ct0=cookie_ct0_222; twid=u%3D777",
      })
      expect(status).toMatchObject({
        connected: true,
        status: "connected",
        state: "connected",
        userId: "777",
        lastError: null,
      })
      expect(JSON.stringify(status)).not.toContain("cookie_auth_111")
      expect(JSON.stringify(status)).not.toContain("cookie_ct0_222")
    })

    it("marks session expired or verification_required when online verification fails auth/challenge", async () => {
      const fetchMock = vi.fn<XFetch>(async () => new Response("Unauthorized", { status: 401 }))
      const { service } = setupService(fetchMock)

      const expired = await service.saveSession({
        authToken: "expired_auth_secret",
        ct0: "expired_ct0_secret",
      })
      expect(expired).toMatchObject({
        connected: false,
        status: "expired",
        state: "expired",
      })
      expect(expired.lastError).toBeTruthy()
      expect(expired.lastError).not.toContain("expired_auth_secret")

      fetchMock.mockResolvedValueOnce(
        new Response("<html>Please verify your identity via arkose challenge</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )
      const challenged = await service.saveSession({
        authToken: "challenge_auth_secret",
        ct0: "challenge_ct0_secret",
      })
      expect(challenged).toMatchObject({
        connected: false,
        status: "verification_required",
        state: "verification_required",
      })
    })

    it("lists subscribed/owned X Lists via xClient.fetchUserLists", async () => {
      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (url.includes("/ListsManagementPageTimeline")) {
          return jsonResponse({
            data: {
              viewer: {
                owned_lists: [
                  {
                    id_str: "123456",
                    name: "AI Systems",
                    description: "Core AI researchers",
                    member_count: 25,
                    subscriber_count: 10,
                    mode: "Private",
                  },
                ],
              },
            },
          })
        }
        return new Response("Not found", { status: 404 })
      })
      const { service } = setupService(fetchMock)
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })

      const lists = await service.listUserLists()
      expect(lists).toHaveLength(1)
      expect(lists[0]).toMatchObject({
        id: "123456",
        name: "AI Systems",
        isPrivate: true,
        sourceUrl: "x://list/123456",
      })
    })
  })

  describe("feed preview & entry fetching", () => {
    it("previews @handle / x.com / x:// sources with SocialMedia default view and maps merged threads into EntrySchema", async () => {
      const calls: string[] = []
      const fetchMock = vi.fn<XFetch>(async (url) => {
        calls.push(url)
        if (url.includes("/UserByScreenName")) {
          return jsonResponse({
            data: {
              user: {
                result: {
                  __typename: "User",
                  rest_id: "44196397",
                  legacy: {
                    screen_name: "karpathy",
                    name: "Andrej Karpathy",
                    description: "Building AI systems",
                    profile_image_url_https: "https://pbs.twimg.com/karpathy.jpg",
                  },
                },
              },
            },
          })
        }
        if (url.includes("/UserTweets")) {
          return jsonResponse(
            makeTimelinePayload(
              [
                makeTweetResult({
                  id: "2001",
                  conversationId: "2001",
                  text: "Thread part 1: Local-first readers are underrated.",
                  authorId: "44196397",
                  mediaUrl: "https://pbs.twimg.com/media/photo1.jpg",
                }),
                makeTweetResult({
                  id: "2002",
                  conversationId: "2001",
                  inReplyToStatusId: "2001",
                  inReplyToUserId: "44196397",
                  text: "Thread part 2: Full-text search + offline dictionary completes the loop.",
                  authorId: "44196397",
                  createdAt: "Fri Dec 18 15:01:00 +0000 2026",
                }),
              ],
              "user",
            ),
          )
        }
        return new Response("Not found", { status: 404 })
      })

      const { service } = setupService(fetchMock)
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })

      const preview = await service.previewSource("@Karpathy", { feedId: "feed-x-karpathy" })

      // UserByScreenName is called once and cached for UserTweets.
      expect(calls.filter((u) => u.includes("/UserByScreenName"))).toHaveLength(1)
      expect(calls.filter((u) => u.includes("/UserTweets"))).toHaveLength(1)

      expect(preview.feed).toEqual({
        url: "x://user/karpathy",
        title: "Andrej Karpathy (@karpathy)",
        description: "Building AI systems",
        siteUrl: "https://x.com/karpathy",
        image: "https://pbs.twimg.com/karpathy.jpg",
        defaultView: X_DEFAULT_FEED_VIEW,
      })

      expect(preview.entries).toHaveLength(1)
      const [entry] = preview.entries
      expect(entry).toMatchObject({
        id: buildStableXEntryId("feed-x-karpathy", "2001"),
        feedId: "feed-x-karpathy",
        guid: "x:tweet:2001",
        url: "https://x.com/karpathy/status/2001",
        author: "Andrej Karpathy",
        authorUrl: "https://x.com/karpathy",
        authorAvatar: "https://pbs.twimg.com/karpathy.jpg",
        language: "en",
        read: false,
      })
      expect(entry!.content).toContain("Thread part 1")
      expect(entry!.content).toContain("Thread part 2")
      expect(entry!.media).toEqual([
        {
          url: "https://pbs.twimg.com/media/photo1.jpg",
          type: "photo",
          width: 1200,
          height: 800,
        },
      ])
      expect(entry!.publishedAt).toBe(Date.parse("Fri Dec 18 15:00:00 +0000 2026"))
    })

    it("rejects rsshub://twitter/... and enforces For You manual-only & >=15m background poll floor", async () => {
      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (url.includes("/HomeLatestTimeline")) {
          return jsonResponse(
            makeTimelinePayload([makeTweetResult({ id: "3001", text: "Following" })], "home"),
          )
        }
        if (url.includes("/HomeTimeline")) {
          return jsonResponse(
            makeTimelinePayload([makeTweetResult({ id: "3002", text: "For You" })], "home"),
          )
        }
        if (url.includes("/Bookmarks")) {
          return jsonResponse(
            makeTimelinePayload([makeTweetResult({ id: "3003", text: "Bookmark" })], "bookmarks"),
          )
        }
        return new Response("Not found", { status: 404 })
      })

      const { service } = setupService(fetchMock)
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })

      await expect(service.previewSource("rsshub://twitter/user/karpathy")).rejects.toThrow(
        XClientError,
      )

      // Background poll of For You is refused with zero network calls.
      await expect(
        service.fetchSourceEntries(X_FOR_YOU_URL, { trigger: "background" }),
      ).rejects.toThrow(XPollThrottledError)
      expect(fetchMock).not.toHaveBeenCalled()

      // Manual fetch of For You is allowed.
      const manualForYou = await service.fetchFeedEntries(X_FOR_YOU_URL, { trigger: "manual" })
      expect(manualForYou.entries[0]!.guid).toBe("x:tweet:3002")

      // First background poll of Following succeeds; immediate second poll within 15 min is throttled.
      const bg1 = await service.fetchSourceEntries(X_FOLLOWING_URL, { trigger: "background" })
      expect(bg1.entries[0]!.guid).toBe("x:tweet:3001")
      await expect(
        service.fetchSourceEntries(X_FOLLOWING_URL, { trigger: "background" }),
      ).rejects.toThrow(XPollThrottledError)

      // Advancing past 15-min floor allows background poll again.
      nowMs += X_MIN_BACKGROUND_POLL_INTERVAL_MS + 1000
      const bg2 = await service.fetchSourceEntries(X_FOLLOWING_URL, { trigger: "background" })
      expect(bg2.entries[0]!.guid).toBe("x:tweet:3001")

      // Bookmarks preview via web URL normalizes to x://bookmarks.
      const bm = await service.previewSource("https://x.com/i/bookmarks")
      expect(bm.feed.url).toBe(X_BOOKMARKS_URL)
      expect(bm.feed.defaultView).toBe(1)
    })
  })

  describe("on-demand top replies with SQLite persistence & TTL cache", () => {
    it("extracts tweet ID from guid or url", () => {
      expect(extractTweetIdFromEntry({ guid: "x:tweet:18901234567890", url: null })).toBe(
        "18901234567890",
      )
      expect(
        extractTweetIdFromEntry({
          guid: "other-guid",
          url: "https://x.com/karpathy/status/18901234567891?s=20",
        }),
      ).toBe("18901234567891")
      expect(
        extractTweetIdFromEntry({
          guid: "https://twitter.com/i/web/status/18901234567892",
          url: null,
        }),
      ).toBe("18901234567892")
      expect(
        extractTweetIdFromEntry({
          guid: "blog-post-1",
          url: "https://blog.example.com/posts/1",
        }),
      ).toBeNull()
    })

    it("fetches replies on demand, persists inside runTrackedOperation, serves fresh cache < 5m, and supports forceRefresh / TTL expiry", async () => {
      raw.exec("INSERT INTO feeds (id, url) VALUES ('feed-x-1', 'x://timeline/following')")
      await EntryService.upsertMany([
        {
          id: "entry-x-101",
          feedId: "feed-x-1",
          guid: "x:tweet:101",
          url: "https://x.com/karpathy/status/101",
          title: "Focal tweet",
          content: "<p>Focal tweet</p>",
          publishedAt: 1_760_000_000_000,
          insertedAt: 1_760_000_000_000,
          read: false,
        },
        {
          id: "entry-rss-1",
          feedId: "feed-x-1",
          guid: "rss-guid-1",
          url: "https://blog.example.com/post-1",
          title: "Normal blog post",
          content: "<p>Blog</p>",
          publishedAt: 1_760_000_000_000,
          insertedAt: 1_760_000_000_000,
          read: false,
        },
      ] as any)

      let fetchCount = 0
      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (!url.includes("/TweetDetail")) return new Response("Not found", { status: 404 })
        fetchCount += 1
        const focalResult = makeTweetResult({ id: "101", text: "Focal tweet" })
        const reply1 = makeTweetResult({
          id: fetchCount === 1 ? "201" : "202",
          conversationId: "101",
          inReplyToStatusId: "101",
          authorId: "u_reply",
          handle: "alice",
          name: "Alice",
          text: fetchCount === 1 ? "First top reply!" : "Updated top reply!",
          likeCount: fetchCount === 1 ? 88 : 199,
          mediaUrl: "https://pbs.twimg.com/media/reply-pic.jpg",
        })
        return jsonResponse({
          data: {
            threaded_conversation_with_injections_v2: {
              instructions: [
                {
                  type: "TimelineAddEntries",
                  entries: [
                    {
                      entryId: "tweet-101",
                      content: { itemContent: { tweet_results: { result: focalResult } } },
                    },
                    {
                      entryId: `conversationthread-${reply1.rest_id}`,
                      content: {
                        items: [
                          {
                            entryId: `conversationthread-${reply1.rest_id}-tweet-${reply1.rest_id}`,
                            item: { itemContent: { tweet_results: { result: reply1 } } },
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
      })

      const trackedSpy = vi.fn((task: () => Promise<any>) => task())
      const { service } = setupService(fetchMock, trackedSpy)
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })

      expect(await service.getCachedReplies("entry-x-101")).toEqual([])

      // First fetch hits TweetDetail and persists via DBManager.runTrackedOperation.
      const first = await service.fetchEntryReplies("entry-x-101")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(trackedSpy).toHaveBeenCalledTimes(1)
      expect(first).toHaveLength(1)
      expect(first[0]).toMatchObject({
        id: "201",
        entryId: "entry-x-101",
        parentId: "101",
        authorName: "Alice",
        authorHandle: "alice",
        likeCount: 88,
        fetchedAt: nowMs,
      })
      expect(first[0]!.media).toEqual([
        {
          url: "https://pbs.twimg.com/media/reply-pic.jpg",
          type: "photo",
          width: 1200,
          height: 800,
        },
      ])

      // Direct cached read matches persisted rows.
      expect(await service.getCachedReplies("entry-x-101")).toEqual(first)

      // Within 5 min TTL without forceRefresh -> returns cached replies without hitting X.
      nowMs += 2 * 60 * 1000
      const cached = await service.fetchEntryReplies("entry-x-101")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(cached).toEqual(first)

      // forceRefresh bypasses fresh TTL and replaces stale cached replies.
      const forced = await service.fetchEntryReplies("entry-x-101", { forceRefresh: true })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(trackedSpy).toHaveBeenCalledTimes(2)
      expect(forced.map((r) => r.id)).toEqual(["202"])
      expect(forced[0]!.likeCount).toBe(199)

      // After TTL (>= 5 min) expires, refetches automatically even without forceRefresh.
      nowMs += X_REPLIES_CACHE_TTL_MS
      await service.fetchEntryReplies("entry-x-101")
      expect(fetchMock).toHaveBeenCalledTimes(3)

      // Rejects missing entry or non-X entry cleanly.
      await expect(service.fetchEntryReplies("missing-entry")).rejects.toThrow(/Entry not found/)
      await expect(service.fetchEntryReplies("entry-rss-1")).rejects.toThrow(XClientError)
    })
  })

  describe("manual single-user unfollowUser", () => {
    it("resolves screenName profile first, skips write POST when already unfollowed, and preserves local SQLite entries", async () => {
      await EntryService.upsertMany([
        {
          id: "entry-keep-1",
          feedId: "feed-x-following",
          title: "Saved tweet to keep",
          url: "https://x.com/karpathy/status/1800000101",
          content: "<p>Important note</p>",
          description: "Important note",
          guid: "x:tweet:1800000101",
          author: "Andrej Karpathy",
          authorUrl: "https://x.com/karpathy",
          authorAvatar: null,
          publishedAt: nowMs - 10_000,
          insertedAt: nowMs - 10_000,
          media: null,
          categories: null,
          attachments: null,
          extra: null,
          language: "en",
          inboxHandle: null,
          readabilityContent: null,
          readabilityUpdatedAt: null,
          sources: null,
          settings: null,
          read: false,
        },
      ])

      const calls: Array<{ url: string; method?: string; body?: string }> = []
      const fetchMock = vi.fn<XFetch>(async (url, init) => {
        calls.push({
          url,
          method: init.method,
          body: typeof init.body === "string" ? init.body : undefined,
        })
        if (url.includes("/UserByScreenName")) {
          if (url.includes("already_off")) {
            return jsonResponse({
              data: {
                user: {
                  result: {
                    __typename: "User",
                    rest_id: "9001",
                    core: { screen_name: "already_off", name: "Already Off" },
                    relationship_perspectives: { following: false },
                  },
                },
              },
            })
          }
          return jsonResponse({
            data: {
              user: {
                result: {
                  __typename: "User",
                  rest_id: "44196397",
                  core: { screen_name: "karpathy", name: "Andrej Karpathy" },
                  relationship_perspectives: { following: true },
                },
              },
            },
          })
        }
        if (url.endsWith("/i/api/1.1/friendships/destroy.json")) {
          return jsonResponse({
            id_str: "44196397",
            screen_name: "karpathy",
            name: "Andrej Karpathy",
            following: false,
          })
        }
        return new Response("Not Found", { status: 404 })
      })

      const { service } = setupService(fetchMock)
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })

      // 1. User currently followed -> resolves profile then POSTs friendships/destroy.json with user_id
      const result = await service.unfollowUser({ screenName: "@Karpathy" })
      expect(result).toEqual({
        ok: true,
        userId: "44196397",
        screenName: "karpathy",
        name: "Andrej Karpathy",
        alreadyUnfollowed: false,
      })
      expect(calls.map((c) => c.method)).toEqual(["GET", "POST"])
      expect(calls[1]!.body).toBe("user_id=44196397")

      // Local SQLite entries MUST remain untouched.
      const kept = await EntryService.getEntryMany(["entry-keep-1"])
      expect(kept).toHaveLength(1)
      expect(kept[0]!.id).toBe("entry-keep-1")

      // 2. Rapid second call within 3000ms cooldown -> throttled with zero extra network calls
      nowMs += X_MIN_UNFOLLOW_INTERVAL_MS - 500
      const throttled = await service
        .unfollowUser({ screenName: "already_off" })
        .catch((err) => err)
      expect(throttled).toBeInstanceOf(XPollThrottledError)
      expect(throttled.message).toContain("操作过于频繁，请稍后再试")
      expect(calls).toHaveLength(2)

      // 3. After cooldown passes, profile.following === false returns alreadyUnfollowed: true with NO POST
      nowMs += 500
      const already = await service.unfollowUser({ screenName: "already_off" })
      expect(already).toEqual({
        ok: true,
        userId: "9001",
        screenName: "already_off",
        name: "Already Off",
        alreadyUnfollowed: true,
      })
      expect(calls).toHaveLength(3)
      expect(calls[2]!.method).toBe("GET")
    })

    it("rejects disconnected sessions, invalid inputs, and updates session status on auth/challenge errors", async () => {
      const fetchMock = vi.fn<XFetch>()
      const { service, sessionStore } = setupService(fetchMock)

      // Disconnected
      await expect(service.unfollowUser({ screenName: "karpathy" })).rejects.toThrow(
        XNotConnectedError,
      )
      expect(fetchMock).not.toHaveBeenCalled()

      // Invalid / empty / batch
      await service.saveSession({ authToken: "secret_tok", ct0: "secret_ct0", verify: false })
      await expect(service.unfollowUser({})).rejects.toThrow(XClientError)
      await expect(service.unfollowUser({ screenName: "not valid!" })).rejects.toThrow(XClientError)
      await expect(service.unfollowUser(["a", "b"] as any)).rejects.toThrow(XClientError)
      expect(fetchMock).not.toHaveBeenCalled()

      // 401 -> marks session expired
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ errors: [{ code: 32, message: "Bad auth" }] }, { status: 401 }),
      )
      await expect(service.unfollowUser({ userId: "44196397" })).rejects.toThrow(XAuthExpiredError)
      expect(sessionStore.getStatus().status).toBe("expired")

      // Challenge -> marks session verification_required
      nowMs += X_MIN_UNFOLLOW_INTERVAL_MS
      await service.saveSession({ authToken: "secret_tok", ct0: "secret_ct0", verify: false })
      fetchMock.mockResolvedValueOnce(
        new Response("<html><body>challenge_required</body></html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        }),
      )
      await expect(service.unfollowUser({ userId: "44196397" })).rejects.toThrow(
        XVerificationRequiredError,
      )
      expect(sessionStore.getStatus().status).toBe("verification_required")
    })
  })
})
