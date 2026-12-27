// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@suhui/database/services/entry", () => ({
  EntryService: {
    patchMany: vi.fn(),
  },
}))

vi.mock("@suhui/database/services/feed", () => ({
  FeedService: {},
}))

vi.mock("@suhui/database/services/subscription", () => ({
  SubscriptionService: {
    deleteByTargets: vi.fn(),
    patch: vi.fn(),
    patchMany: vi.fn(),
  },
}))

const { runtimeClient } = await import("./client")

const setRemoteRuntime = (value: boolean) => {
  ;(window as any).__REMOTE_RUNTIME__ = value
}

const setIpc = (invoke: ReturnType<typeof vi.fn> | null) => {
  ;(window as any).electron = invoke ? { ipcRenderer: { invoke } } : undefined
}

const jsonResponse = (data: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  })

describe("runtimeClient", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    setRemoteRuntime(false)
    setIpc(null)
  })

  it("loads and validates metadata with one bootstrap request", async () => {
    const payload = {
      subscriptions: [],
      feeds: [],
      unread: [],
      collections: [],
      settings: { appearance: "system", rsshubCustomUrl: "" },
      capabilities: { pdfExport: true },
    }
    const fetchMock = vi.fn(async () => jsonResponse({ data: payload }))
    vi.stubGlobal("fetch", fetchMock)

    await expect(runtimeClient.bootstrap.get()).resolves.toEqual(payload)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/bootstrap",
      expect.objectContaining({ headers: {} }),
    )
  })

  it("rejects a malformed bootstrap envelope", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        data: {
          subscriptions: [],
          feeds: [],
          unread: [],
          collections: [],
          settings: { appearance: "system", rsshubCustomUrl: "" },
          capabilities: {},
        },
        extra: true,
      }),
    )
    vi.stubGlobal("fetch", fetchMock)

    await expect(runtimeClient.bootstrap.get()).rejects.toThrow(
      "Invalid remote bootstrap: envelope",
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("sends one normalized HTTP query and returns the server page unchanged", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        data: [
          { id: "entry-1", title: "One", feedId: "feed-a", publishedAt: 30, read: false },
          { id: "entry-2", title: "Two", feedId: "feed-b", publishedAt: 20, read: false },
        ],
        page: { limit: 20, hasMore: true, nextCursor: "opaque-next" },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    setRemoteRuntime(true)

    const page = await runtimeClient.entries.list({
      feedIdList: ["feed-a", "feed-b", "feed-a"],
      read: false,
      limit: 20,
      pageParam: "opaque-current",
    })

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/entries?feedId=feed-a&feedId=feed-b&read=false&limit=20&cursor=opaque-current",
      expect.objectContaining({ headers: {} }),
    )
    expect((page as any).data.map((entry: { id: string }) => entry.id)).toEqual([
      "entry-1",
      "entry-2",
    ])
    expect((page as any).page).toEqual({
      limit: 20,
      hasMore: true,
      nextCursor: "opaque-next",
    })
  })

  it("sends one multi-feed IPC query and returns the server page unchanged", async () => {
    const invoke = vi.fn(async () => ({
      items: [{ id: "entry-1", title: "One", feedId: "feed-a", publishedAt: 30, read: false }],
      page: { limit: 20, hasMore: true, nextCursor: "opaque-next" },
    }))
    setIpc(invoke)

    const page = await runtimeClient.entries.list({
      feedIdList: ["feed-a", "feed-b", "feed-a"],
      limit: 20,
    })

    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith("db.listEntries", {
      scope: { kind: "feeds", feedIds: ["feed-a", "feed-b"] },
      limit: 20,
    })
    expect((page as any).page.nextCursor).toBe("opaque-next")
  })

  it("keeps the non-runtime fallback bounded, opaque, and summary-only", async () => {
    const page = await runtimeClient.entries.list({
      limit: 1,
      localFallbackEntries: [
        {
          id: "e1",
          publishedAt: 20,
          insertedAt: 20,
          read: false,
          content: "body",
          readabilityContent: "readable",
        },
        { id: "e2", publishedAt: 10, insertedAt: 10, read: false, content: "older" },
      ] as any,
    })

    expect(page.data).toHaveLength(1)
    expect(page.data[0]).not.toHaveProperty("content")
    expect(page.data[0]).not.toHaveProperty("readabilityContent")
    expect(page.page.nextCursor).toMatch(/^memory-v1:/)
  })

  it("uses HTTP for remote subscription mutations", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: { ok: true } }))
    vi.stubGlobal("fetch", fetchMock)
    setRemoteRuntime(true)

    await runtimeClient.subscriptions.create({
      url: "https://example.com/feed.xml",
      view: 1 as any,
      category: "News",
      title: "Example",
      isPrivate: false,
      hideFromTimeline: false,
      feedId: null,
      listId: undefined,
    })
    await runtimeClient.subscriptions.updateById("feed/feed-a", {
      title: "Renamed",
      category: "Tech",
      view: 1,
    })
    await runtimeClient.subscriptions.deleteByTargets({ feedIds: ["feed-a"] })
    await runtimeClient.subscriptions.batchUpdate({
      feedIds: ["feed-a", "feed-b"],
      category: null,
      view: 1,
    })

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/subscriptions",
      expect.objectContaining({ method: "POST" }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/subscriptions/feed%2Ffeed-a",
      expect.objectContaining({ method: "PATCH" }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/subscriptions",
      expect.objectContaining({ method: "DELETE" }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      "/api/subscriptions",
      expect.objectContaining({ method: "PATCH" }),
    )
  })

  it("uses IPC for desktop runtime mutations", async () => {
    const invoke = vi.fn(async () => ({ ok: true }))
    setIpc(invoke)

    await runtimeClient.subscriptions.create({
      url: "https://example.com/feed.xml",
      view: 1 as any,
      category: null,
      title: null,
      isPrivate: false,
      hideFromTimeline: false,
      feedId: null,
      listId: undefined,
    })
    await runtimeClient.subscriptions.updateById("feed/feed-a", { title: "Renamed" })
    await runtimeClient.entries.updateReadStatus({ entryIds: ["entry-1"], read: true })

    expect(invoke).toHaveBeenCalledWith(
      "db.addFeed",
      expect.objectContaining({ url: "https://example.com/feed.xml" }),
    )
    expect(invoke).toHaveBeenCalledWith("db.updateSubscription", "feed/feed-a", {
      title: "Renamed",
    })
    expect(invoke).toHaveBeenCalledWith("db.updateReadStatus", {
      entryIds: ["entry-1"],
      read: true,
    })
  })

  it("returns per-account block cleanup results over both IPC and HTTP", async () => {
    const input = { accountId: "222", screenName: "alice_dev" }
    const result = {
      ok: true,
      userId: "999",
      screenName: "alice_dev",
      name: "Alice",
      removedEntryIds: ["entry-1"],
      preservedEntryCount: 2,
    }
    const invoke = vi.fn().mockResolvedValue(result)
    setIpc(invoke)
    expect(await runtimeClient.x.blockUser(input)).toEqual(result)
    expect(invoke).toHaveBeenCalledWith("x.blockUser", input)

    setRemoteRuntime(true)
    const fetchMock = vi.fn(async () => jsonResponse({ data: result }))
    vi.stubGlobal("fetch", fetchMock)
    expect(await runtimeClient.x.blockUser(input)).toEqual(result)
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/x/block",
      expect.objectContaining({ method: "POST", body: JSON.stringify(input) }),
    )
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it("passes X account options through IPC and preserves zero-argument calls", async () => {
    const invoke = vi.fn()
    setIpc(invoke)
    const options = { accountId: "222" }
    await runtimeClient.x.listAccounts()
    await runtimeClient.x.setPrimaryAccount("222")
    await runtimeClient.x.removeAccount("222")
    expect(invoke).toHaveBeenCalledWith("x.listAccounts")
    expect(invoke).toHaveBeenCalledWith("x.setPrimaryAccount", options)
    expect(invoke).toHaveBeenCalledWith("x.removeAccount", options)
    for (const method of [
      "getAccountStatus",
      "clearSession",
      "listUserLists",
      "openLoginWindow",
    ] as const) {
      await runtimeClient.x[method]()
      expect(invoke).toHaveBeenLastCalledWith(`x.${method}`)
      await runtimeClient.x[method](options)
      expect(invoke).toHaveBeenLastCalledWith(`x.${method}`, options)
    }
  })

  it("uses account routes and query parameters in remote mode", async () => {
    const result = { accounts: [], primaryAccountId: null }
    const fetchMock = vi.fn(async () => jsonResponse({ data: result }))
    vi.stubGlobal("fetch", fetchMock)
    setRemoteRuntime(true)
    const options = { accountId: "222" }
    expect(await runtimeClient.x.listAccounts()).toEqual(result)
    expect(await runtimeClient.x.setPrimaryAccount("222")).toEqual(result)
    expect(await runtimeClient.x.removeAccount("222")).toEqual(result)
    await runtimeClient.x.getAccountStatus(options)
    await runtimeClient.x.listUserLists(options)
    await runtimeClient.x.clearSession(options)
    expect(fetchMock).toHaveBeenCalledWith("/api/x/accounts", expect.anything())
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/x/accounts/primary",
      expect.objectContaining({ method: "POST", body: JSON.stringify(options) }),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/x/accounts/222",
      expect.objectContaining({ method: "DELETE" }),
    )
    expect(fetchMock).toHaveBeenCalledWith("/api/x/status?accountId=222", expect.anything())
    expect(fetchMock).toHaveBeenCalledWith("/api/x/lists?accountId=222", expect.anything())
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/x/session?accountId=222",
      expect.objectContaining({ method: "DELETE" }),
    )
  })

  it("routes vocab and x operations through IPC on desktop", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "vocab.listDictionaryPacks") return [{ lang: "en", installed: true }]
      if (channel === "vocab.lookupWord") {
        return { entry: null, normalizedTerm: "run", lemma: "run", existingItem: null }
      }
      if (channel === "vocab.saveWord") {
        return { item: { id: "v1" }, context: null, created: true }
      }
      if (channel === "x.getAccountStatus") {
        return { connected: true, state: "connected", status: "connected" }
      }
      if (channel === "x.openLoginWindow") {
        return { status: "authenticated", account: { connected: true, state: "connected" } }
      }
      if (channel === "x.fetchEntryReplies") return [{ id: "r1" }]
      if (channel === "x.fetchEntryArticle") {
        return {
          entryId: "e1",
          articleId: "art1",
          articleState: "full",
          title: "Article Title",
          description: "Excerpt",
          content: '<article class="x-tweet x-article-tweet"></article>',
          media: null,
        }
      }
      if (channel === "x.unfollowUser") {
        return {
          ok: true,
          userId: "44196397",
          screenName: "karpathy",
          name: "Andrej Karpathy",
          alreadyUnfollowed: false,
        }
      }
      return
    })
    setIpc(invoke)

    await expect(runtimeClient.vocab.listDictionaryPacks()).resolves.toEqual([
      { lang: "en", installed: true },
    ])
    await runtimeClient.vocab.lookupWord("running", "en")
    await runtimeClient.vocab.saveWord({ term: "running", lang: "en" })
    await runtimeClient.vocab.review("v1", "good", { now: 123 })
    await runtimeClient.x.getAccountStatus()
    await runtimeClient.x.openLoginWindow({ clearExistingCookies: true })
    await runtimeClient.x.fetchEntryReplies("e1", { forceRefresh: true })
    await expect(
      runtimeClient.x.fetchEntryArticle("e1", { forceRefresh: true, target: "quote" }),
    ).resolves.toMatchObject({
      entryId: "e1",
      articleId: "art1",
      articleState: "full",
    })
    await expect(runtimeClient.x.unfollowUser({ screenName: "karpathy" })).resolves.toEqual({
      ok: true,
      userId: "44196397",
      screenName: "karpathy",
      name: "Andrej Karpathy",
      alreadyUnfollowed: false,
    })

    expect(invoke).toHaveBeenCalledWith("vocab.listDictionaryPacks")
    expect(invoke).toHaveBeenCalledWith("vocab.lookupWord", "running", "en")
    expect(invoke).toHaveBeenCalledWith("vocab.saveWord", { term: "running", lang: "en" })
    expect(invoke).toHaveBeenCalledWith("vocab.review", "v1", "good", { now: 123 })
    expect(invoke).toHaveBeenCalledWith("x.getAccountStatus")
    expect(invoke).toHaveBeenCalledWith("x.openLoginWindow", { clearExistingCookies: true })
    expect(invoke).toHaveBeenCalledWith("x.fetchEntryReplies", "e1", { forceRefresh: true })
    expect(invoke).toHaveBeenCalledWith("x.fetchEntryArticle", "e1", {
      forceRefresh: true,
      target: "quote",
    })
    expect(invoke).toHaveBeenCalledWith("x.unfollowUser", { screenName: "karpathy" })
  })

  it("routes vocab, dictionary, and x operations through HTTP in remote mode", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/dictionary/packs") {
        return jsonResponse({ data: [{ lang: "en", installed: true }] })
      }
      if (url.startsWith("/api/dictionary/lookup?")) {
        return jsonResponse({
          data: { entry: null, normalizedTerm: "flywheel", lemma: "flywheel", existingItem: null },
        })
      }
      if (url === "/api/vocab" && init?.method === "POST") {
        return jsonResponse({ data: { item: { id: "v1" }, context: null, created: true } })
      }
      if (url === "/api/vocab/ai-explain") {
        return jsonResponse({
          data: {
            term: "ship it",
            lang: "en",
            contextMeaning: "发布",
            slangOrNuance: null,
            grammarNotes: null,
            examples: [],
            rawMarkdown: "发布",
            savedItem: null,
          },
        })
      }
      if (url === "/api/x/status") {
        return jsonResponse({
          data: { connected: true, state: "connected", status: "connected" },
        })
      }
      if (url === "/api/x/entries/e-1/replies" && init?.method === "POST") {
        return jsonResponse({ data: [{ id: "r1" }] })
      }
      if (url === "/api/x/entries/e-1/article" && init?.method === "POST") {
        return jsonResponse({
          data: {
            entryId: "e-1",
            articleId: "art-1",
            articleState: "full",
            title: "Remote X Article",
            description: "Excerpt",
            content: '<article class="x-tweet x-article-tweet"></article>',
            media: null,
          },
        })
      }
      if (url === "/api/x/unfollow" && init?.method === "POST") {
        return jsonResponse({
          data: {
            ok: true,
            userId: "44196397",
            screenName: "karpathy",
            name: "Andrej Karpathy",
            alreadyUnfollowed: false,
          },
        })
      }
      if (url === "/api/x/session" && init?.method === "DELETE") {
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ data: {} })
    })
    vi.stubGlobal("fetch", fetchMock)
    setRemoteRuntime(true)

    await expect(runtimeClient.vocab.getDictionaryPackStatus("en")).resolves.toEqual({
      lang: "en",
      installed: true,
    })
    await runtimeClient.vocab.lookupWord("flywheel", "en")
    await runtimeClient.vocab.saveWord({ term: "flywheel", lang: "en" })
    const explained = await runtimeClient.vocab.explainInContext({
      term: "ship it",
      sentence: "Ship it.",
    })
    expect(explained).toEqual({
      explanation: {
        term: "ship it",
        lang: "en",
        contextMeaning: "发布",
        slangOrNuance: null,
        grammarNotes: null,
        examples: [],
        rawMarkdown: "发布",
      },
      savedItem: null,
    })
    await expect(runtimeClient.x.openLoginWindow()).rejects.toThrow("only available on Desktop")
    await runtimeClient.x.getAccountStatus()
    await runtimeClient.x.fetchEntryReplies("e-1", { forceRefresh: true })
    await expect(
      runtimeClient.x.fetchEntryArticle("e-1", { forceRefresh: true, target: "quote" }),
    ).resolves.toMatchObject({
      entryId: "e-1",
      articleId: "art-1",
      articleState: "full",
      title: "Remote X Article",
    })
    await expect(runtimeClient.x.unfollowUser({ screenName: "karpathy" })).resolves.toEqual({
      ok: true,
      userId: "44196397",
      screenName: "karpathy",
      name: "Andrej Karpathy",
      alreadyUnfollowed: false,
    })
    await expect(runtimeClient.x.clearSession()).resolves.toMatchObject({
      connected: false,
      state: "disconnected",
    })

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/dictionary/lookup?term=flywheel&lang=en",
      expect.anything(),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/x/entries/e-1/replies",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ force: true, forceRefresh: true }),
      }),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/x/entries/e-1/article",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ forceRefresh: true, target: "quote" }),
      }),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/x/unfollow",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ screenName: "karpathy" }),
      }),
    )
  })
})
