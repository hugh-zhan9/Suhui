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

import { setActiveRole } from "~/application/sync/replica-config"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import { DBManager } from "~/manager/db"
import { RemoteServerManager } from "~/remote/manager"
import { getMainRuntime } from "~/runtime/registry"
import { createNodeRuntime } from "~/runtime/node-runtime"

import type { XFetch } from "./client"
import { createXClient } from "./client"
import {
  buildStableXEntryId,
  createXApplicationService,
  extractTweetIdFromEntry,
  MAX_AUTO_HYDRATE_ARTICLES_PER_SYNC,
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
    raw.exec(`DELETE FROM x_entry_replies; DELETE FROM reading_queue; DELETE FROM collections;
      DELETE FROM entry_notes; DELETE FROM entry_highlights; DELETE FROM unread;
      DELETE FROM entries; DELETE FROM subscriptions; DELETE FROM feeds;`)
    vi.spyOn(DBManager, "getDB").mockReturnValue(database.db)
    dataDir = mkdtempSync(join(tmpdir(), "suhui-x-service-"))
    nowMs = 1_760_000_000_000
  })

  afterEach(() => {
    setActiveRole("standalone")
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
        accountId: "9001",
        isPrimary: true,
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

    it("verifies only newly saved credentials, merges a second login and labels the bound feed", async () => {
      const fetchMock = vi.fn<XFetch>(async (url, init) => {
        expect(new Headers(init.headers).get("x-csrf-token")).toBe("new_bob_csrf")
        if (url.endsWith("/account/settings.json")) return jsonResponse({ screen_name: "bob" })
        if (url.includes("/UserByScreenName"))
          return jsonResponse({
            data: {
              user: {
                result: {
                  __typename: "User",
                  rest_id: "222",
                  legacy: {
                    screen_name: "bob",
                    name: "Bob",
                    profile_image_url_https: "https://pbs.twimg.com/bob.jpg",
                  },
                },
              },
            },
          })
        return jsonResponse({ data: {} })
      })
      const { service, sessionStore } = setupService(fetchMock)
      await service.saveSession({
        userId: "111",
        userHandle: "alice",
        authToken: "alice_token",
        ct0: "alice_csrf",
        verify: false,
      })
      await service.saveSession({
        userId: "222",
        authToken: "old_bob_token",
        ct0: "old_bob_csrf",
        verify: false,
      })
      const saved = await service.saveSession({
        cookieHeader: "auth_token=new_bob_token; ct0=new_bob_csrf",
      })
      expect(saved).toMatchObject({ accountId: "222", isPrimary: false, userHandle: "bob" })
      expect(sessionStore.getSession("222")?.authToken).toBe("new_bob_token")
      expect(service.getAccountStatus()).toMatchObject({
        accountId: "111",
        isPrimary: true,
        userHandle: "alice",
      })
      expect(service.listAccounts().accounts.map((a) => a.accountId)).toEqual(["111", "222"])
      const preview = await service.fetchFeedEntries("x://timeline/following?account=222")
      expect(preview.feed).toMatchObject({
        title: "X · Following (@bob)",
        image: "https://pbs.twimg.com/bob.jpg",
      })
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(service.setPrimaryAccount("bob").primaryAccountId).toBe("222")
      expect(service.removeAccount("222").primaryAccountId).toBe("111")
      expect(service.getAccountStatus("222")).toMatchObject({
        accountId: null,
        isPrimary: false,
        state: "disconnected",
      })
    })

    it("uses the entry feed binding for replies and articles, and only switches accounts for unbound reads", async () => {
      raw.exec(`INSERT INTO feeds (id,url) VALUES ('feed-1','x://list/42?account=222');
        INSERT INTO entries (id,feed_id,guid,title,inserted_at,published_at) VALUES ('entry-1','feed-1','x:tweet:123','Post',1760000000000,1760000000000)`)
      const { client, sessionStore } = setupService(vi.fn<XFetch>())
      sessionStore.saveAccount({ userId: "111", authToken: "alice_token", ct0: "alice_csrf" })
      sessionStore.saveAccount({ userId: "222", authToken: "bob_token", ct0: "bob_csrf" })
      const getFeedById = vi.fn(
        async (id: string) =>
          raw.prepare("SELECT url FROM feeds WHERE id=?").get(id) as { url: string },
      )
      const service = createXApplicationService({
        client,
        sessionStore,
        feedService: { getFeedById },
      })
      const replies = vi.spyOn(client, "fetchTweetReplies").mockRejectedValue(new Error("offline"))
      const article = vi.spyOn(client, "fetchArticleByTweetId").mockResolvedValue(null)
      await expect(service.fetchEntryArticle("entry-1")).rejects.toMatchObject({
        code: "X_ARTICLE_NOT_FOUND",
      })
      expect(article).toHaveBeenCalledWith("123", { accountId: "222" })
      await expect(service.fetchEntryReplies("entry-1", { forceRefresh: true })).rejects.toThrow(
        "offline",
      )
      expect(replies).toHaveBeenCalledWith("123", { accountId: "222" })
      raw.exec("UPDATE feeds SET url='x://user/alice' WHERE id='feed-1'")
      await expect(service.fetchEntryReplies("entry-1", { forceRefresh: true })).rejects.toThrow(
        "offline",
      )
      expect(replies).toHaveBeenLastCalledWith("123", { accountId: "111" })
      await expect(service.fetchEntryArticle("entry-1")).rejects.toMatchObject({
        code: "X_ARTICLE_NOT_FOUND",
      })
      expect(article).toHaveBeenLastCalledWith("123", { accountId: "222" })
      sessionStore.markStatus("rate_limited", {
        accountId: "111",
        rateLimitResetAt: nowMs + 60_000,
      })
      await expect(service.fetchEntryArticle("entry-1")).rejects.toMatchObject({
        code: "X_ARTICLE_NOT_FOUND",
      })
      expect(article).toHaveBeenLastCalledWith("123", { accountId: "222" })
      expect(getFeedById).toHaveBeenCalledWith("feed-1")
    })

    it("isolates unfollow cooldown and auth failures by account", async () => {
      const fetchMock = vi
        .fn<XFetch>()
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(jsonResponse({ id_str: "999", screen_name: "someone" }))
      const { service, sessionStore } = setupService(fetchMock)
      sessionStore.saveAccount({ userId: "111", authToken: "alice_token", ct0: "alice_csrf" })
      sessionStore.saveAccount({ userId: "222", authToken: "bob_token", ct0: "bob_csrf" })
      await expect(service.unfollowUser({ accountId: " ", userId: "999" })).rejects.toMatchObject({
        code: "X_INVALID_SOURCE",
        statusCode: 400,
      })
      await expect(service.unfollowUser({ accountId: "222", userId: "999" })).rejects.toThrow(
        XAuthExpiredError,
      )
      expect(service.getAccountStatus("222").status).toBe("expired")
      await expect(service.unfollowUser({ userId: "999" })).resolves.toMatchObject({ ok: true })
      expect(
        fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("x-csrf-token")),
      ).toEqual(["bob_csrf", "alice_csrf"])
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
      await service.saveSession({
        userId: "222",
        userHandle: "bob",
        authToken: "bob_token",
        ct0: "bob_csrf",
        verify: false,
      })
      expect((await service.listUserLists({ accountId: "BOB" }))[0]?.sourceUrl).toBe(
        "x://list/123456?account=222",
      )
    })
  })

  describe("feed preview & entry fetching", () => {
    it("does not consume a public read turn when checking background poll eligibility", async () => {
      const fetchMock = vi.fn<XFetch>(async () => jsonResponse(makeTimelinePayload([], "user")))
      const { service, sessionStore } = setupService(fetchMock)
      sessionStore.saveAccount({ userId: "111", authToken: "alice_token", ct0: "alice_csrf" })
      sessionStore.saveAccount({ userId: "222", authToken: "bob_token", ct0: "bob_csrf" })

      const url = "x://user/44196397"
      expect(service.canPollSource(url).allowed).toBe(true)
      await service.fetchFeedEntries(url, { trigger: "background" })
      expect(service.canPollSource(url).allowed).toBe(false)
      nowMs += X_MIN_BACKGROUND_POLL_INTERVAL_MS
      expect(service.canPollSource(url).allowed).toBe(true)
      await service.fetchFeedEntries(url, { trigger: "background" })
      expect(
        fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("x-csrf-token")),
      ).toEqual(["alice_csrf", "bob_csrf"])
    })

    it("rotates public reads once per preview or fetch and skips unavailable accounts", async () => {
      const fetchMock = vi.fn<XFetch>(async (url) => {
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
        return jsonResponse(makeTimelinePayload([], "user"))
      })
      const { service, sessionStore } = setupService(fetchMock)
      for (const userId of ["111", "222", "333"]) {
        sessionStore.saveAccount({ userId, authToken: `token_${userId}`, ct0: `csrf_${userId}` })
      }

      await service.previewSource("@karpathy")
      await service.previewSource("@karpathy")
      const url = "x://user/karpathy"
      await service.fetchSourceEntries(url)
      await service.fetchSourceEntries(url)
      sessionStore.markStatus("rate_limited", {
        accountId: "222",
        rateLimitResetAt: nowMs + 60_000,
      })
      await service.fetchSourceEntries(url)
      await service.fetchSourceEntries(url)
      sessionStore.markStatus("expired", { accountId: "111" })
      await service.fetchSourceEntries(url)

      expect(
        fetchMock.mock.calls.map(([url, init]) => [
          new URL(url).pathname.split("/").at(-1),
          new Headers(init.headers).get("x-csrf-token"),
        ]),
      ).toEqual([
        ["UserByScreenName", "csrf_111"],
        ["UserTweets", "csrf_111"],
        ["UserByScreenName", "csrf_222"],
        ["UserTweets", "csrf_222"],
        ["UserTweets", "csrf_333"],
        ["UserTweets", "csrf_111"],
        ["UserTweets", "csrf_333"],
        ["UserTweets", "csrf_111"],
        ["UserTweets", "csrf_333"],
      ])
    })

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

  describe("confirmed blockUser", () => {
    const result = { id_str: "999", screen_name: "Alice_Dev", name: "Alice" }

    it("removes only matching unprotected tweets, updates the queue and unread count, and broadcasts once", async () => {
      const fetchMock = vi.fn<XFetch>(async () => jsonResponse(result))
      const { service, trackedSpy } = setupService(fetchMock)
      await service.saveSession({
        userId: "111",
        userHandle: "reader",
        authToken: "tok",
        ct0: "ct0",
        verify: false,
      })
      const refresh = vi
        .spyOn(getMainRuntime(), "broadcastFeedRefresh")
        .mockImplementation(() => {})
      const broadcast = vi.spyOn(RemoteServerManager, "broadcast").mockImplementation(() => {})
      const feedId = "fx-foryou"
      raw.exec(`INSERT INTO feeds (id, url, title) VALUES ('fx-foryou', 'x://timeline/for-you', 'X · For You');
        INSERT INTO subscriptions (id, feed_id, type, user_id, view, is_private, hide_from_timeline, created_at)
        VALUES ('feed/fx-foryou', 'fx-foryou', 'feed', 'local', 1, 0, 0, '2025-10-01');`)
      const id = (tweet: string) => buildStableXEntryId(feedId, tweet)
      const tweet = (
        num: string,
        authorUrl: string | null = "https://x.com/Alice_Dev",
        url = `https://x.com/alice_dev/status/${num}`,
      ) => ({
        id: id(num),
        feedId,
        guid: `x:tweet:${num}`,
        url,
        authorUrl,
        content: "<p>Tweet</p>",
        insertedAt: nowMs - 2000,
        publishedAt: nowMs - 3000,
        read: false,
      })
      await EntryService.upsertMany([
        tweet("101"),
        tweet("102"),
        tweet("103"),
        tweet("104"),
        tweet("105", null, "https://mobile.twitter.com/ALICE_DEV/status/105?s=20"),
        tweet("106", null, "https://x.com/aliceXdev/status/106"),
        tweet("107", "https://www.x.com/bob"),
        tweet("108", null, "https://example.org/alice_dev/status/108"),
        tweet("109", null, "https://x.com/alice_dev/status/not-a-tweet"),
        { ...tweet("110"), deletedAt: nowMs - 1000 },
        tweet("111", "https://www.twitter.com/Old_Name/", "https://x.com/i/status/111"),
      ])
      await database.db.insert(schema.collectionsTable).values([
        { entryId: id("102"), feedId, view: X_DEFAULT_FEED_VIEW },
        { entryId: id("101"), feedId, view: X_DEFAULT_FEED_VIEW, deletedAt: nowMs - 500 },
      ])
      const times = { createdAt: nowMs - 1000, updatedAt: nowMs - 500 }
      await database.db.insert(schema.entryNotesTable).values([
        { id: "note-1", entryId: id("103"), content: "Saved note", ...times },
        { id: "note-2", entryId: id("102"), content: "Starred note", ...times },
        {
          id: "note-3",
          entryId: id("105"),
          content: "Removed note",
          ...times,
          deletedAt: nowMs - 500,
        },
      ])
      await database.db.insert(schema.entryHighlightsTable).values({
        id: "highlight-1",
        entryId: id("104"),
        source: "rss",
        quote: "Tweet",
        startOffset: 0,
        endOffset: 5,
        ...times,
      })
      await database.db.insert(schema.readingQueueTable).values(
        ["101", "102"].map((num) => ({
          entryId: id(num),
          status: "pending",
          addedAt: nowMs - 1000,
          updatedAt: nowMs - 1000,
        })),
      )

      const blocked = await service.blockUser({ accountId: "111", screenName: "@Old_Name" })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]![1].body).toBe("screen_name=old_name")
      expect(trackedSpy).toHaveBeenCalledTimes(1)
      expect(blocked.removedEntryIds.sort()).toEqual(["101", "105", "111"].map(id).sort())
      expect(blocked.preservedEntryCount).toBe(3)
      const active = raw.prepare("SELECT id FROM entries WHERE deleted_at IS NULL").all()
      expect(active.map((row) => row.id).sort()).toEqual(
        ["102", "103", "104", "106", "107", "108", "109"].map(id).sort(),
      )
      expect(
        raw.prepare("SELECT count(*) AS n FROM entries WHERE deleted_at IS NOT NULL").get(),
      ).toEqual({ n: 4 })
      const queue = raw.prepare(
        "SELECT deleted_at, updated_at FROM reading_queue WHERE entry_id = ?",
      )
      expect(queue.get(id("101"))).toEqual({ deleted_at: nowMs, updated_at: nowMs })
      expect(queue.get(id("102"))).toMatchObject({ deleted_at: null })
      expect(raw.prepare("SELECT count FROM unread WHERE subscription_id = ?").get(feedId)).toEqual(
        { count: 7 },
      )
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(refresh).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "refresh",
          source: "main",
          scope: "feeds",
          feedIds: [feedId],
          completedAt: nowMs,
        }),
      )
      expect(broadcast.mock.calls).toEqual([
        ["entries.updated", refresh.mock.calls[0]![0]],
        ["reading-queue.updated"],
      ])
      nowMs += X_MIN_UNFOLLOW_INTERVAL_MS
      await expect(service.blockUser({ userId: "999" })).resolves.toMatchObject({
        removedEntryIds: [],
        preservedEntryCount: 3,
      })
      expect(broadcast).toHaveBeenCalledTimes(2)
    })

    it("batches more than 500 removals across feeds and emits one refresh without queue changes", async () => {
      const { service } = setupService(async () => jsonResponse(result))
      await service.saveSession({ userId: "111", authToken: "tok", ct0: "ct0", verify: false })
      const refresh = vi
        .spyOn(getMainRuntime(), "broadcastFeedRefresh")
        .mockImplementation(() => {})
      const broadcast = vi.spyOn(RemoteServerManager, "broadcast").mockImplementation(() => {})
      const remove = vi.spyOn(EntryService, "deleteMany")
      raw.exec(`INSERT INTO feeds (id, url, title) VALUES ('fx-following', 'x://timeline/following', 'X · Following'),
        ('fx-foryou', 'x://timeline/for-you', 'X · For You');`)
      const entries = Array.from({ length: 501 }, (_, i) => {
        const feedId = i % 2 ? "fx-following" : "fx-foryou"
        const tweet = String(1000 + i)
        return {
          id: buildStableXEntryId(feedId, tweet),
          feedId,
          guid: `x:tweet:${tweet}`,
          url: `https://x.com/alice_dev/status/${tweet}`,
          insertedAt: nowMs - 1000,
          publishedAt: nowMs - 2000,
          read: false,
        }
      })
      await EntryService.upsertMany(entries)
      const blocked = await service.blockUser({ userId: "999" })
      expect(blocked.removedEntryIds).toHaveLength(501)
      expect(remove.mock.calls.map(([ids]) => ids.length)).toEqual([500, 1])
      expect(await EntryService.getEntryAll()).toHaveLength(0)
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(refresh.mock.calls[0]![0]).toMatchObject({
        feedIds: expect.arrayContaining(["fx-following", "fx-foryou"]),
      })
      expect(broadcast.mock.calls).toEqual([["entries.updated", refresh.mock.calls[0]![0]]])
    })

    it("rejects self and invalid targets, throttles per account and isolates expired credentials", async () => {
      const fetchMock = vi
        .fn<XFetch>()
        .mockResolvedValueOnce(jsonResponse(result))
        .mockResolvedValueOnce(
          jsonResponse(
            { errors: [{ code: 32, message: "Could not authenticate you" }] },
            { status: 401 },
          ),
        )
      const { service } = setupService(fetchMock)
      for (const userId of ["111", "222"]) {
        await service.saveSession({
          userId,
          userHandle: `reader${userId}`,
          authToken: `tok${userId}`,
          ct0: `csrf${userId}`,
          verify: false,
        })
      }
      for (const target of [{ userId: "111" }, { screenName: "@Reader111" }]) {
        await expect(service.blockUser(target)).rejects.toMatchObject({
          code: "X_INVALID_SOURCE",
          statusCode: 400,
          message: "不能拉黑当前登录的 X 账号自身",
        })
      }
      for (const target of [
        {},
        { userId: "bad" },
        { screenName: "bad!" },
        { accountId: "bad/id", userId: "999" },
      ]) {
        await expect(service.blockUser(target)).rejects.toThrow(XClientError)
      }
      expect(fetchMock).not.toHaveBeenCalled()
      const first = service.blockUser({ userId: "999" })
      await expect(service.blockUser({ userId: "998" })).rejects.toThrow(XPollThrottledError)
      await expect(first).resolves.toMatchObject({
        ok: true,
        removedEntryIds: [],
        preservedEntryCount: 0,
      })
      await expect(service.blockUser({ userId: "998" })).rejects.toThrow(XPollThrottledError)
      await expect(service.blockUser({ userId: "999", accountId: "222" })).rejects.toThrow(
        XAuthExpiredError,
      )
      expect(service.getAccountStatus("222").status).toBe("expired")
      expect(service.getAccountStatus("111").status).toBe("connected")
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("proxies a disconnected replica account to the hub after validation", async () => {
      const { service } = setupService(vi.fn<XFetch>())
      setActiveRole("replica")
      const response = {
        ok: true,
        userId: "999",
        screenName: "alice_dev",
        name: "Alice",
        removedEntryIds: [],
        preservedEntryCount: 0,
      }
      const proxy = vi.spyOn(replicaCoordinator, "proxy").mockResolvedValue(response)
      await expect(service.blockUser({ accountId: "bad/id", userId: "999" })).rejects.toThrow(
        XClientError,
      )
      expect(proxy).not.toHaveBeenCalled()
      const target = { accountId: "222", screenName: "alice_dev" }
      await expect(service.blockUser(target)).resolves.toEqual(response)
      expect(proxy).toHaveBeenCalledWith("/api/x/block", target)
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

  describe("X Article auto-hydration on sync & on-demand fetchEntryArticle", () => {
    it("auto-hydrates up to MAX_AUTO_HYDRATE_ARTICLES_PER_SYNC articles with bounded concurrency <= 2 and stays fail-soft on errors", async () => {
      let inFlight = 0
      let maxInFlight = 0
      const hydratedTweetIds: string[] = []

      const timelineTweets = Array.from({ length: 7 }, (_, idx) => {
        const id = String(5001 + idx)
        if (idx === 1) {
          // Bare /i/article/ link tweet with no timeline article metadata
          return {
            ...makeTweetResult({
              id,
              text: `https://t.co/art${idx}`,
            }),
            legacy: {
              ...makeTweetResult({ id, text: `https://t.co/art${idx}` }).legacy,
              entities: {
                urls: [
                  {
                    url: `https://t.co/art${idx}`,
                    expanded_url: `https://x.com/i/article/${9001 + idx}`,
                    display_url: `x.com/i/article/${9001 + idx}`,
                  },
                ],
              },
            },
          }
        }
        return {
          ...makeTweetResult({
            id,
            text: `https://t.co/art${idx}`,
          }),
          article: {
            article_results: {
              result: {
                rest_id: String(9001 + idx),
                title: `Article Preview ${idx + 1}`,
                preview_text: `Preview excerpt ${idx + 1}`,
              },
            },
          },
        }
      })

      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (url.includes("/HomeLatestTimeline")) {
          return jsonResponse(makeTimelinePayload(timelineTweets as any, "home"))
        }
        if (url.includes("/ArticleByTweetId")) {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          const vars = JSON.parse(new URL(url).searchParams.get("variables") ?? "{}") as {
            restId: string
          }
          hydratedTweetIds.push(vars.restId)
          await new Promise((resolve) => setTimeout(resolve, 15))
          inFlight -= 1

          // Tweet 5003 fails with HTTP 500 -> sync must stay fail-soft and keep preview card.
          if (vars.restId === "5003") {
            return new Response("Upstream failure", { status: 500 })
          }

          return jsonResponse({
            data: {
              tweet_result_by_rest_id: {
                result: {
                  __typename: "Tweet",
                  rest_id: vars.restId,
                  article: {
                    article_results: {
                      result: {
                        rest_id: `full_${vars.restId}`,
                        title: `Hydrated Title ${vars.restId}`,
                        preview_text: `Hydrated excerpt ${vars.restId}`,
                        cover_media_results: {
                          result: {
                            media_info: {
                              __typename: "ApiImage",
                              original_img_url: `https://pbs.twimg.com/media/cover_${vars.restId}.jpg`,
                            },
                          },
                        },
                        content_state: {
                          blocks: [
                            { key: "b1", text: `Full body for ${vars.restId}`, type: "unstyled" },
                          ],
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

      const { service } = setupService(fetchMock)
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })

      const result = await service.fetchSourceEntries(X_FOLLOWING_URL, {
        feedId: "feed-x-following",
      })

      expect(result.entries).toHaveLength(7)
      expect(hydratedTweetIds).toHaveLength(MAX_AUTO_HYDRATE_ARTICLES_PER_SYNC)
      expect(maxInFlight).toBeLessThanOrEqual(2)

      // Hydrated article (including bare /i/article/ link tweet 5002) has full body & cover media
      const entry5002 = result.entries.find((e) => e.guid === "x:tweet:5002")!
      expect(entry5002.title).toBe("Hydrated Title 5002")
      expect(entry5002.content).toContain('data-x-article-state="full"')
      expect(entry5002.content).toContain("Full body for 5002")
      expect(entry5002.media).toEqual([
        { url: "https://pbs.twimg.com/media/cover_5002.jpg", type: "photo" },
      ])

      // Failed hydration on 5003 kept its preview card without failing timeline sync
      const entry5003 = result.entries.find((e) => e.guid === "x:tweet:5003")!
      expect(entry5003.title).toBe("Article Preview 3")
      expect(entry5003.content).toContain('data-x-article-state="preview"')

      // 6th & 7th articles beyond MAX_AUTO_HYDRATE_ARTICLES_PER_SYNC remain previews
      const entry5006 = result.entries.find((e) => e.guid === "x:tweet:5006")!
      expect(entry5006.content).toContain('data-x-article-state="preview"')
    })

    it("uses the remaining sync budget for bare quotes, keeps previews compact and tolerates failures", async () => {
      const quotes = ["41", "42", "43", "44"].map((id, index) => ({
        ...makeTweetResult({ id: String(100 + index), text: "Outer comment" }),
        quoted_status_result: {
          result: {
            ...makeTweetResult({ id, text: `https://x.com/i/article/9${id}` }),
            ...(id === "41"
              ? {
                  article: {
                    article_results: { result: { rest_id: "941", title: "Existing preview" } },
                  },
                }
              : {}),
          },
        },
      }))
      const direct = ["21", "22", "23"].map((id) =>
        makeTweetResult({ id, text: `https://x.com/i/article/8${id}` }),
      )
      const ids: string[] = []
      const { service } = setupService(async (url) => {
        if (url.includes("/HomeLatestTimeline"))
          return jsonResponse(makeTimelinePayload([...quotes, ...direct]))
        const { restId } = JSON.parse(new URL(url).searchParams.get("variables")!)
        ids.push(restId)
        if (restId === "43") return new Response("Upstream failure", { status: 500 })
        return jsonResponse({
          data: {
            tweet_result_by_rest_id: {
              result: {
                __typename: "Tweet",
                rest_id: restId,
                article: {
                  article_results: {
                    result: {
                      rest_id: `9${restId}`,
                      title: "Quote title",
                      preview_text: "Short excerpt",
                      plain_text: "Full article body",
                    },
                  },
                },
              },
            },
          },
        })
      })
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })
      const { entries } = await service.fetchSourceEntries(X_FOLLOWING_URL)
      expect(ids).toEqual(["21", "22", "23", "42", "43"])
      const entry = entries.find((e) => e.guid === "x:tweet:101")!
      expect(entry.title).toBe("Outer comment")
      expect(entry.content).toContain(
        'class="x-quote-article" data-x-quote-article-id="942" data-x-quote-article-state="preview"',
      )
      expect(entry.content).toContain("Short excerpt")
      expect(entry.content).not.toMatch(/Full article body|x-quote-body|x-article-tweet/)
      expect(entries.find((e) => e.guid === "x:tweet:100")?.content).toContain("Existing preview")
      expect(entries.find((e) => e.guid === "x:tweet:102")?.content).toContain(
        "https://x.com/i/article/943",
      )
      expect(entries.find((e) => e.guid === "x:tweet:103")?.content).toContain(
        "https://x.com/i/article/944",
      )
    })

    it("patches only quote content in SQLite and caches it independently of the main article", async () => {
      raw.exec("INSERT INTO feeds (id, url) VALUES ('feed-q', 'x://timeline/following')")
      const outer = {
        title: "Outer title",
        description: "Outer description",
        media: [{ type: "photo" as const, url: "https://example.com/outer.jpg" }],
      }
      const main =
        '<article class="x-tweet"><section class="x-article" data-x-article-id="111" data-x-article-state="full">Outer body</section>'
      await EntryService.upsertMany([
        {
          ...outer,
          id: "entry-q",
          feedId: "feed-q",
          guid: "x:tweet:12",
          url: "https://x.com/alice/status/12",
          content:
            main +
            '<blockquote class="x-quote-tweet" data-x-quote-id="42"><div class="x-quote-body"><p>https://x.com/i/article/942</p></div></blockquote></article>',
          publishedAt: nowMs,
          insertedAt: nowMs,
          read: true,
        },
      ])
      raw.exec(
        "INSERT INTO entry_notes (id, entry_id, content, created_at, updated_at) VALUES ('note-q', 'entry-q', 'Keep me', 1000, 1000)",
      )
      const patch = vi.spyOn(EntryService, "patch")
      const ids: string[] = []
      const { service } = setupService(async (url) => {
        const { restId } = JSON.parse(new URL(url).searchParams.get("variables")!)
        ids.push(restId)
        return jsonResponse({
          data: {
            tweet_result_by_rest_id: {
              result: {
                __typename: "Tweet",
                rest_id: restId,
                article:
                  ids.length > 2
                    ? null
                    : {
                        article_results: {
                          result: {
                            rest_id: "942",
                            title: "Quoted article",
                            plain_text: `Updated body ${ids.length}`,
                          },
                        },
                      },
              },
            },
          },
        })
      })
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })
      const result = await service.fetchEntryArticle(" entry-q ", { target: "quote" })
      expect(result).toMatchObject({
        ...outer,
        entryId: "entry-q",
        articleId: "942",
        articleState: "full",
      })
      expect(result.content).toContain(main)
      expect(result.content).toContain('data-x-quote-article-state="full"')
      expect(result.content).toContain("Updated body 1")
      expect(patch).toHaveBeenCalledWith({ id: "entry-q", content: result.content })
      expect(await service.fetchEntryArticle("entry-q", { target: "quote" })).toEqual(result)
      expect(ids).toEqual(["42"])
      const force = { target: "quote" as const, forceRefresh: true }
      const refreshed = await service.fetchEntryArticle("entry-q", force)
      expect(refreshed.content).toContain("Updated body 2")
      expect(refreshed.content).not.toContain("Updated body 1")
      await expect(service.fetchEntryArticle("entry-q", force)).rejects.toMatchObject({
        code: "X_ARTICLE_NOT_FOUND",
        message: "未找到引用推文对应的 X 长文内容",
      })
      expect(ids).toEqual(["42", "42", "42"])
      expect(patch).toHaveBeenCalledTimes(2)
      const [entry] = await EntryService.getEntryMany(["entry-q"])
      expect(entry).toMatchObject({ ...outer, read: true, content: refreshed.content })
      expect(
        raw.prepare("SELECT content FROM entry_notes WHERE id = 'note-q'").get(),
      ).toMatchObject({ content: "Keep me" })
    })

    it("hydrates an existing SQLite entry on demand, caches full content, supports forceRefresh, preserves commentary, read status, and annotations", async () => {
      raw.exec("INSERT INTO feeds (id, url) VALUES ('feed-x-art', 'x://timeline/following')")
      await EntryService.upsertMany([
        {
          id: "entry-art-1",
          feedId: "feed-x-art",
          guid: "x:tweet:70001",
          url: "https://x.com/alice/status/70001",
          title: "https://x.com/i/article/88001",
          description: "https://x.com/i/article/88001",
          content:
            '<article class="x-tweet" data-x-tweet-id="70001" data-x-author-handle="alice"><div class="x-tweet-body"><p>Author note: <a href="https://x.com/i/article/88001">x.com/i/article/88001</a></p></div></article>',
          publishedAt: nowMs - 10_000,
          insertedAt: nowMs - 10_000,
          media: null,
          read: true,
        },
        {
          id: "entry-no-art",
          feedId: "feed-x-art",
          guid: "x:tweet:70002",
          url: "https://x.com/alice/status/70002",
          title: "Plain tweet",
          content: "<p>No article here</p>",
          publishedAt: nowMs - 5_000,
          insertedAt: nowMs - 5_000,
          read: false,
        },
      ] as any)

      // Seed an annotation note to verify fetchEntryArticle NEVER deletes annotations
      raw.exec(
        "INSERT INTO entry_notes (id, entry_id, content, created_at, updated_at) VALUES ('note-1', 'entry-art-1', 'Keep this note!', 1000, 1000)",
      )

      let callCount = 0
      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (!url.includes("/ArticleByTweetId")) return new Response("Not Found", { status: 404 })
        const vars = JSON.parse(new URL(url).searchParams.get("variables") ?? "{}") as {
          restId: string
        }
        if (vars.restId === "70002") {
          return jsonResponse({
            data: {
              tweet_result_by_rest_id: {
                result: { __typename: "Tweet", rest_id: "70002", legacy: { full_text: "Plain" } },
              },
            },
          })
        }
        callCount += 1
        return jsonResponse({
          data: {
            tweet_result_by_rest_id: {
              result: {
                __typename: "Tweet",
                rest_id: "70001",
                article: {
                  article_results: {
                    result: {
                      rest_id: "88001",
                      title: callCount === 1 ? "SQLite Deep Dive" : "SQLite Deep Dive (Rev 2)",
                      preview_text: "Why WAL mode matters.",
                      cover_media_results: {
                        result: {
                          media_info: {
                            __typename: "ApiImage",
                            original_img_url: "https://pbs.twimg.com/media/wal-cover.jpg",
                            original_img_width: 1200,
                            original_img_height: 675,
                          },
                        },
                      },
                      content_state: {
                        blocks: [
                          {
                            key: "p1",
                            text:
                              callCount === 1
                                ? "Full article content v1."
                                : "Full article content v2.",
                            type: "unstyled",
                          },
                        ],
                        entity_map: [],
                      },
                    },
                  },
                },
              },
            },
          },
        })
      })

      const trackedSpy = vi.fn((task: () => Promise<any>) => task())
      const { service } = setupService(fetchMock, trackedSpy)
      await service.saveSession({ authToken: "tok", ct0: "ct0", verify: false })

      const hydrated = await service.fetchEntryArticle("entry-art-1")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(trackedSpy).toHaveBeenCalledTimes(1)
      expect(hydrated).toMatchObject({
        entryId: "entry-art-1",
        articleId: "88001",
        articleState: "full",
        title: "SQLite Deep Dive",
        description: "Why WAL mode matters.",
        media: [
          {
            url: "https://pbs.twimg.com/media/wal-cover.jpg",
            type: "photo",
            width: 1200,
            height: 675,
          },
        ],
      })
      expect(hydrated.content).toContain('<div class="x-tweet-body"><p>Author note:</p></div>')
      expect(hydrated.content).toContain('data-x-article-state="full"')
      expect(hydrated.content).toContain("Full article content v1.")

      // Verify SQLite preserved `read: true` and existing notes!
      const [persisted] = await EntryService.getEntryMany(["entry-art-1"])
      expect(persisted!.read).toBe(true)
      expect(persisted!.title).toBe("SQLite Deep Dive")
      const noteRow = raw.prepare("SELECT content FROM entry_notes WHERE id = 'note-1'").get() as {
        content: string
      }
      expect(noteRow.content).toBe("Keep this note!")

      // Second call without forceRefresh returns cached full article without calling X!
      const cached = await service.fetchEntryArticle("entry-art-1")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(cached).toEqual(hydrated)

      // forceRefresh: true re-fetches and patches DB cleanly
      const refreshed = await service.fetchEntryArticle("entry-art-1", { forceRefresh: true })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(refreshed.title).toBe("SQLite Deep Dive (Rev 2)")
      expect(refreshed.content).toContain("Full article content v2.")

      // Tweet without article throws clean X_ARTICLE_NOT_FOUND
      const notFoundErr = await service.fetchEntryArticle("entry-no-art").catch((e) => e)
      expect(notFoundErr).toBeInstanceOf(XClientError)
      expect(notFoundErr.code).toBe("X_ARTICLE_NOT_FOUND")
      expect(notFoundErr.message).toBe("未找到该推文对应的 X 长文内容")

      await expect(
        service.fetchEntryArticle("entry-no-art", { target: "quote" }),
      ).rejects.toMatchObject({
        code: "X_ARTICLE_NOT_FOUND",
        message: "未找到引用推文对应的 X 长文内容",
      })

      // Missing entry throws Entry not found
      await expect(service.fetchEntryArticle("missing-entry")).rejects.toThrow(/Entry not found/)
    })

    it("does not overwrite an existing account when re-login without twid verifies as a different X user", async () => {
      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (url.endsWith("/account/settings.json")) return jsonResponse({ screen_name: "bob" })
        if (url.includes("/UserByScreenName")) {
          return jsonResponse({
            data: {
              user: {
                result: {
                  __typename: "User",
                  rest_id: "222",
                  legacy: {
                    screen_name: "bob",
                    name: "Bob",
                    profile_image_url_https: "https://pbs.twimg.com/bob.jpg",
                  },
                },
              },
            },
          })
        }
        return new Response("Not found", { status: 404 })
      })

      const { service, sessionStore } = setupService(fetchMock)
      sessionStore.saveAccount({
        authToken: "alice_tok",
        ct0: "alice_ct0",
        userId: "111",
        userHandle: "alice",
        userName: "Alice",
      })

      // User targeted accountId "111" for re-login without twid, but pasted Bob's cookie.
      const savedBob = await service.saveSession({
        accountId: "111",
        authToken: "bob_tok",
        ct0: "bob_ct0",
      })

      expect(savedBob).toMatchObject({
        accountId: "222",
        isPrimary: false,
        userId: "222",
        userHandle: "bob",
      })
      const snapshot = service.listAccounts()
      expect(snapshot.primaryAccountId).toBe("111")
      expect(snapshot.accounts.map((a) => ({ id: a.accountId, handle: a.userHandle }))).toEqual([
        { id: "111", handle: "alice" },
        { id: "222", handle: "bob" },
      ])
    })

    it("preserves screen_name when UserByScreenName fails and lazily backfills missing handles", async () => {
      const fetchMock = vi.fn<XFetch>(async (url) => {
        if (url.endsWith("/account/settings.json")) return jsonResponse({ screen_name: "alice_x" })
        return new Response("Not found", { status: 404 })
      })

      const { service, sessionStore } = setupService(fetchMock)
      sessionStore.saveAccount({
        authToken: "alice_tok",
        ct0: "alice_ct0",
        userId: "1450735505532989441",
      })
      expect(service.listAccounts().accounts[0]?.userHandle).toBeNull()

      const hydrated = await service.listAccountsWithHandleBackfill()
      expect(hydrated.accounts[0]).toMatchObject({
        accountId: "1450735505532989441",
        userHandle: "alice_x",
        status: "connected",
      })

      const callsAfterFirst = fetchMock.mock.calls.length
      await service.listAccountsWithHandleBackfill()
      expect(fetchMock.mock.calls.length).toBe(callsAfterFirst)
    })
  })
})
