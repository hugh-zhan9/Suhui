import { createServer, get, type IncomingMessage, request } from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { remoteAuthService } from "./auth"
import {
  isDirectPrivateLanRequest,
  isLocalPeerRequest,
  isLoopbackPeer,
  isPrivateLanPeer,
  isPrivateLocalReadingRoute,
} from "./manager"

describe("direct private LAN access", () => {
  it("accepts only loopback, private, shared and link-local addresses", () => {
    for (const address of [
      "127.0.0.2",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.42",
      "::ffff:192.168.1.42",
      "100.64.0.5",
      "100.127.255.255",
      "169.254.1.2",
      "::1",
      "0:0:0:0:0:0:0:1",
      "fe80::1%en0",
      "febf::1",
      "fc00::1",
      " FD00::1 ",
    ]) {
      expect(isPrivateLanPeer(address), address).toBe(true)
    }
    for (const address of [
      undefined,
      "",
      "invalid",
      "10.0.0.256",
      "10.0.0.1%en0",
      "172.15.255.255",
      "172.32.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "192.0.2.1",
      "8.8.8.8",
      "::ffff:8.8.8.8",
      "2001:db8::1",
      "fe7f::1",
      "fec0::1",
      "::",
      "fd00::invalid",
    ]) {
      expect(isPrivateLanPeer(address), address).toBe(false)
    }
  })

  const direct = (
    headers: Record<string, string>,
    method = "GET",
    remoteAddress = "192.168.1.42",
  ) => isDirectPrivateLanRequest({ socket: { remoteAddress }, headers, method } as IncomingMessage)

  it("requires a private peer and a strictly local Host without forwarding headers", () => {
    for (const host of [
      "localhost",
      "192.168.1.1:41595",
      "macbook.local:41595",
      "My-Mac.home.LOCAL",
      "[fd00::1]",
      "[fe80::1%en0]:41595",
      "[fe80::1%25en0]:41595",
    ]) {
      expect(direct({ host }), host).toBe(true)
    }
    expect(direct({})).toBe(false)
    for (const host of [
      "non-local.example.test",
      "8.8.8.8",
      "[2001:db8::1]",
      "[localhost]",
      "[10.0.0.1]",
      "fe80::1",
      "[fe80::1%en0]/",
      "macbook.local:abc",
      "macbook.local:",
      "-mac.local",
      "mac..local",
      "user@mac.local",
      "mac.local/path",
    ]) {
      expect(direct({ host }), host).toBe(false)
    }
    const host = "macbook.local:41595"
    expect(direct({ host }, "GET", "192.0.2.1")).toBe(false)
    for (const header of [
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-real-ip",
    ]) {
      expect(direct({ host, [header]: "" }), header).toBe(false)
    }
  })

  it("checks the Origin host and port for writes when present", () => {
    const host = "macbook.local:41595"
    expect(direct({ host }, "POST")).toBe(true)
    expect(direct({ host, origin: "http://MACBOOK.local:41595" }, "POST")).toBe(true)
    for (const origin of ["null", "https://evil.example", "http://macbook.local:4000"]) {
      expect(direct({ host, origin }, "POST"), origin).toBe(false)
    }
    expect(direct({ host, origin: "https://evil.example" }, "GET")).toBe(true)
    expect(direct({ host, origin: "https://evil.example" }, "HEAD")).toBe(true)
  })
})

describe("remote local-reading boundary", () => {
  it("recognizes loopback peers including IPv4-mapped IPv6", () => {
    expect(isLoopbackPeer("127.0.0.1")).toBe(true)
    expect(isLoopbackPeer("::1")).toBe(true)
    expect(isLoopbackPeer("::ffff:127.0.0.1")).toBe(true)
    expect(isLoopbackPeer("192.168.1.50")).toBe(false)
  })

  // A TLS terminator on this same machine dials the server over loopback, so
  // the peer address alone would hand every proxied request the desktop's
  // privileges.
  it("does not treat a proxied request as local even when it arrives over loopback", () => {
    const from = (remoteAddress: string, headers: Record<string, string> = {}) =>
      ({ socket: { remoteAddress }, headers }) as any

    expect(isLocalPeerRequest(from("127.0.0.1"))).toBe(true)
    expect(isLocalPeerRequest(from("::1"))).toBe(true)
    expect(isLocalPeerRequest(from("192.168.1.50"))).toBe(false)

    for (const header of [
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-real-ip",
    ]) {
      expect(isLocalPeerRequest(from("127.0.0.1", { [header]: "anything" }))).toBe(false)
    }
  })

  it("classifies private local-reading routes without blocking OPML", () => {
    expect(isPrivateLocalReadingRoute("/api/rules")).toBe(true)
    expect(isPrivateLocalReadingRoute("/api/entries/e1/annotations")).toBe(true)
    expect(isPrivateLocalReadingRoute("/api/reading-queue/e1")).toBe(true)
    expect(isPrivateLocalReadingRoute("/api/opml")).toBe(false)
    expect(isPrivateLocalReadingRoute("/api/entries")).toBe(false)
  })
})

const bootstrapProviders = vi.hoisted(() => ({
  getCapabilities: vi.fn().mockReturnValue({ auth: "none" }),
  getSettings: vi
    .fn()
    .mockReturnValue({ appearance: "system", rsshubCustomUrl: "", feedReadability: {} }),
  listCollections: vi.fn().mockResolvedValue([]),
  listSubscriptions: vi.fn().mockResolvedValue([]),
  listUnreadCounts: vi.fn().mockResolvedValue([]),
}))

const localFeedRefreshEvents = vi.hoisted(() => ({
  broadcastLocalFeedRefreshCompleted: vi.fn(),
  getAllWindows: vi.fn(
    () =>
      [] as Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }>,
  ),
}))

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: localFeedRefreshEvents.getAllWindows,
  },
  nativeTheme: { themeSource: "system" },
  session: {
    defaultSession: {
      resolveProxy: vi.fn(),
    },
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
}))

vi.mock("electron-ipc-decorator", () => ({
  IpcMethod: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
  IpcService: class {},
}))

const storeValues = vi.hoisted(() => new Map<string, unknown>())

beforeEach(() => {
  storeValues.clear()
})

vi.mock("~/lib/store", () => ({
  store: {
    get: vi.fn((key: string) => storeValues.get(key)),
    set: vi.fn((key: string, value: unknown) => {
      storeValues.set(key, value)
    }),
    delete: vi.fn((key: string) => {
      storeValues.delete(key)
    }),
  },
}))

vi.mock("~/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    log: vi.fn(),
  },
}))

vi.mock("~/manager/db", () => ({
  DBManager: {
    waitUntilUsable: vi.fn().mockResolvedValue(undefined),
    beginMaintenance: vi.fn(),
    registerCutoverParticipant: vi.fn(),
    runTrackedOperation: (fn: () => unknown) => fn(),
    getDB: vi.fn(),
    getDialect: vi.fn(),
  },
}))

vi.mock("~/manager/refresh-audit-log", () => ({
  appendRefreshAuditTrace: vi.fn(),
}))

vi.mock("~/manager/local-feed-refresh-events", () => ({
  LOCAL_FEED_REFRESH_COMPLETED_CHANNEL: "local-feed-refresh-completed",
  broadcastLocalFeedRefreshCompleted: localFeedRefreshEvents.broadcastLocalFeedRefreshCompleted,
}))

vi.mock("~/application/discover/service", () => ({
  discoverApplicationService: {
    request: vi.fn().mockResolvedValue({}),
  },
}))

vi.mock("~/application/feed/service", () => ({
  feedApplicationService: {
    previewFeed: vi.fn().mockResolvedValue({}),
    refreshFeed: vi.fn().mockResolvedValue({}),
    refreshAllFeeds: vi.fn().mockResolvedValue({}),
  },
}))

vi.mock("~/application/agent/service", () => ({
  agentApplicationService: {
    listEntries: vi.fn().mockResolvedValue({ items: [], page: { limit: 20, hasMore: false } }),
    getEntry: vi.fn().mockResolvedValue(null),
    listFeeds: vi.fn().mockResolvedValue({ items: [] }),
    updateReadStatus: vi.fn().mockResolvedValue({ updated: 0, read: true }),
  },
}))

vi.mock("~/application/entry/query-service", () => ({
  entryQueryService: {
    list: vi.fn().mockResolvedValue({
      items: [],
      page: { limit: 20, hasMore: false, nextCursor: null },
    }),
    getDetail: vi.fn().mockResolvedValue(null),
  },
}))

vi.mock("~/application/import-export/service", () => ({
  importExportApplicationService: {
    exportData: vi.fn().mockResolvedValue({ version: 1 }),
    importData: vi.fn().mockResolvedValue({}),
  },
}))

vi.mock("~/application/collection/service", () => ({
  collectionApplicationService: {
    listCollections: bootstrapProviders.listCollections,
    updateEntryStar: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock("~/application/pdf/service", () => ({
  pdfApplicationService: {
    renderEntryPdf: vi.fn().mockResolvedValue(Buffer.from("%PDF-1.7")),
  },
}))

vi.mock("~/application/rsshub/service", () => ({
  rsshubApplicationService: {
    getConfig: vi.fn().mockReturnValue({ customUrl: "" }),
    setConfig: vi.fn().mockImplementation((input) => ({ customUrl: input.customUrl || "" })),
    precheck: vi.fn().mockReturnValue({ ok: true }),
  },
}))

vi.mock("~/application/settings/service", () => ({
  settingsApplicationService: {
    getCapabilities: bootstrapProviders.getCapabilities,
    getSettings: bootstrapProviders.getSettings,
    updateSettings: vi.fn().mockImplementation((input) => ({
      appearance: input.appearance || "system",
      rsshubCustomUrl: input.rsshubCustomUrl || "",
      feedReadability: {},
    })),
  },
}))

vi.mock("~/application/subscription/service", () => ({
  subscriptionApplicationService: {
    listSubscriptions: bootstrapProviders.listSubscriptions,
    createSubscription: vi.fn().mockResolvedValue({}),
    deleteSubscription: vi.fn().mockResolvedValue(undefined),
    deleteSubscriptionsByTargets: vi.fn().mockResolvedValue(undefined),
    updateSubscription: vi.fn().mockResolvedValue({}),
    batchUpdateSubscriptions: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock("~/application/unread/service", () => ({
  unreadApplicationService: {
    listUnreadCounts: bootstrapProviders.listUnreadCounts,
  },
}))

vi.mock("~/application/annotations/service", () => ({
  annotationApplicationService: {
    list: vi.fn().mockResolvedValue({ notes: [], highlights: [] }),
    createNote: vi.fn().mockResolvedValue({}),
    updateNote: vi.fn().mockResolvedValue({}),
    deleteNote: vi.fn().mockResolvedValue(undefined),
    createHighlight: vi.fn().mockResolvedValue({}),
    deleteHighlight: vi.fn().mockResolvedValue(undefined),
    relocate: vi.fn().mockResolvedValue([]),
  },
}))

vi.mock("~/application/dedup/service", () => ({
  dedupApplicationService: {
    splitMember: vi.fn().mockResolvedValue(undefined),
    setRepresentative: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock("~/application/reading-queue/service", () => ({
  readingQueueApplicationService: {
    list: vi.fn().mockResolvedValue([]),
    add: vi.fn().mockResolvedValue({ status: "pending" }),
    complete: vi.fn().mockResolvedValue({ status: "completed" }),
    remove: vi.fn().mockResolvedValue(undefined),
    stats: vi.fn().mockResolvedValue({ pending: 0, completed7Days: 0, completed30Days: 0 }),
  },
}))

vi.mock("~/application/rules/service", () => ({
  ruleApplicationService: {
    listRules: vi.fn().mockResolvedValue([]),
    createRule: vi.fn().mockResolvedValue({}),
    updateRule: vi.fn().mockResolvedValue({}),
    deleteRule: vi.fn().mockResolvedValue(undefined),
    previewHistory: vi.fn().mockResolvedValue({ token: "token", matchCount: 0 }),
    executeHistory: vi.fn().mockResolvedValue({ applied: 0 }),
    getTags: vi.fn().mockResolvedValue([]),
    addTags: vi.fn().mockResolvedValue([]),
    removeTags: vi.fn().mockResolvedValue([]),
    setHidden: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock("~/application/opml/service", () => ({
  opmlApplicationService: {
    export: vi.fn().mockResolvedValue('<opml version="2.0"/>'),
    preview: vi.fn().mockResolvedValue([]),
    import: vi.fn().mockResolvedValue({ imported: 0, skipped: 0, total: 0 }),
  },
}))

import { RemoteServerManager } from "./manager"
import { agentReadStatusMaxEntryIds } from "~/application/agent/types"
import { encodeEntryCursor } from "~/application/entry/query-cursor"
import { entryQueryService } from "~/application/entry/query-service"
import type { EntryListQuery } from "~/application/entry/query-types"
import {
  VocabAiExplainConfigError,
  VocabAiExplainResponseError,
} from "~/application/vocab/ai-explain"
import {
  XAuthExpiredError,
  XClientError,
  XPollThrottledError,
  XRateLimitedError,
  XVerificationRequiredError,
} from "~/application/x/types"
import { DbService } from "~/ipc/services/db"
import { getMainRuntime } from "~/runtime/registry"

describe("RemoteServerManager", () => {
  const readChunkWithTimeout = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    timeoutMs = 300,
  ) =>
    Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])

  afterEach(async () => {
    await RemoteServerManager.stop()
    delete process.env.SUHUI_PERFORMANCE_HARNESS
    delete process.env.SUHUI_PERFORMANCE_PROFILE_ID
    delete process.env.SUHUI_PERFORMANCE_CAPABILITY
    localFeedRefreshEvents.broadcastLocalFeedRefreshCompleted.mockReset()
  })

  it("serves health and status endpoints", async () => {
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
    })

    const healthResponse = await fetch(`${server.baseUrl}/health`)
    expect(healthResponse.status).toBe(200)
    await expect(healthResponse.json()).resolves.toEqual({
      ok: true,
    })

    const statusResponse = await fetch(`${server.baseUrl}/status`)
    expect(statusResponse.status).toBe(200)
    await expect(statusResponse.json()).resolves.toMatchObject({
      running: true,
      host: "127.0.0.1",
      port: server.port,
      baseUrl: server.baseUrl,
    })
  })

  it("exposes shared annotation, cluster, and reading queue services over HTTP", async () => {
    const listAnnotations = vi.fn().mockResolvedValue({ notes: [{ id: "note-1" }], highlights: [] })
    const addToReadingQueue = vi.fn().mockResolvedValue({ entryId: "entry-1", status: "pending" })
    const setClusterRepresentative = vi.fn().mockResolvedValue(undefined)
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      listAnnotations,
      addToReadingQueue,
      setClusterRepresentative,
    })

    const annotations = await fetch(`${server.baseUrl}/api/entries/entry-1/annotations`)
    expect(annotations.status).toBe(200)
    await expect(annotations.json()).resolves.toEqual({
      data: { notes: [{ id: "note-1" }], highlights: [] },
    })

    const queued = await fetch(`${server.baseUrl}/api/reading-queue/entry-1`, { method: "PUT" })
    expect(queued.status).toBe(200)
    expect(listAnnotations).toHaveBeenCalledWith("entry-1")
    expect(addToReadingQueue).toHaveBeenCalledWith("entry-1")

    const representative = await fetch(`${server.baseUrl}/api/clusters/cluster-1/representative`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entryId: "entry-1" }),
    })
    expect(representative.status).toBe(200)
    expect(setClusterRepresentative).toHaveBeenCalledWith({
      clusterId: "cluster-1",
      entryId: "entry-1",
    })
  })

  it("exports, previews, and selectively imports OPML through the shared service", async () => {
    const exportOpml = vi.fn().mockResolvedValue('<opml version="2.0"/>')
    const previewOpml = vi.fn().mockResolvedValue([{ index: 0, url: "https://example.com/feed" }])
    const importOpml = vi.fn().mockResolvedValue({ imported: 1, skipped: 0, total: 1 })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      exportOpml,
      previewOpml,
      importOpml,
    })

    const exported = await fetch(`${server.baseUrl}/api/opml`)
    expect(exported.status).toBe(200)
    await expect(exported.text()).resolves.toContain("<opml")

    const preview = await fetch(`${server.baseUrl}/api/opml/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ xml: "<opml/>" }),
    })
    expect(preview.status).toBe(200)
    expect(previewOpml).toHaveBeenCalledWith("<opml/>")

    const imported = await fetch(`${server.baseUrl}/api/opml/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ xml: "<opml/>", selectedIndexes: [0] }),
    })
    expect(imported.status).toBe(200)
    expect(importOpml).toHaveBeenCalledWith("<opml/>", [0])
  })

  it("keeps the performance refresh route disabled outside a marked harness launch", async () => {
    const server = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })
    const response = await fetch(`${server.baseUrl}/__performance__/refresh-event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ batchId: "batch-1", feedIds: ["feed-1"] }),
    })
    expect(response.status).toBe(404)
    expect(localFeedRefreshEvents.broadcastLocalFeedRefreshCompleted).not.toHaveBeenCalled()
  })

  it("requires the launch-scoped performance capability", async () => {
    process.env.SUHUI_PERFORMANCE_HARNESS = "1"
    process.env.SUHUI_PERFORMANCE_PROFILE_ID = "suhui-performance-t002-normal"
    process.env.SUHUI_PERFORMANCE_CAPABILITY = "a".repeat(64)
    const server = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })
    const response = await fetch(`${server.baseUrl}/__performance__/refresh-event`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Suhui-Performance-Capability": "b".repeat(64),
      },
      body: JSON.stringify({ batchId: "batch-1", feedIds: ["feed-1"] }),
    })
    expect(response.status).toBe(403)
    expect(localFeedRefreshEvents.broadcastLocalFeedRefreshCompleted).not.toHaveBeenCalled()
  })

  it("validates and broadcasts an authorized bounded performance refresh event", async () => {
    const capability = "c".repeat(64)
    process.env.SUHUI_PERFORMANCE_HARNESS = "1"
    process.env.SUHUI_PERFORMANCE_PROFILE_ID = "suhui-performance-t002-normal"
    process.env.SUHUI_PERFORMANCE_CAPABILITY = capability
    localFeedRefreshEvents.broadcastLocalFeedRefreshCompleted.mockReturnValue(1)
    const server = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })
    const request = (body: unknown) =>
      fetch(`${server.baseUrl}/__performance__/refresh-event`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Suhui-Performance-Capability": capability,
        },
        body: JSON.stringify(body),
      })

    expect((await request({ batchId: "batch-1", feedIds: [] })).status).toBe(400)
    expect(localFeedRefreshEvents.broadcastLocalFeedRefreshCompleted).not.toHaveBeenCalled()

    const response = await request({ batchId: "batch-1", feedIds: ["feed-1", "feed-2"] })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ eventCount: 1, feedCount: 2 })
    expect(localFeedRefreshEvents.broadcastLocalFeedRefreshCompleted).toHaveBeenCalledTimes(1)
    expect(localFeedRefreshEvents.broadcastLocalFeedRefreshCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        batchId: "batch-1",
        reason: "refresh",
        source: "performance-harness",
        feedIds: ["feed-1", "feed-2"],
      }),
    )
  })

  it("serves subscriptions from the injected provider", async () => {
    const getSubscriptions = vi.fn().mockResolvedValue([
      {
        id: "sub_1",
        type: "feed",
        feedId: "feed_1",
        userId: "local_user",
        view: 1,
        isPrivate: false,
        title: "Feed One",
        category: "Tech",
      },
    ])

    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions,
    })

    const response = await fetch(`${server.baseUrl}/api/subscriptions`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: [
        {
          id: "sub_1",
          type: "feed",
          feedId: "feed_1",
          userId: "local_user",
          view: 1,
          isPrivate: false,
          title: "Feed One",
          category: "Tech",
        },
      ],
    })
    expect(getSubscriptions).toHaveBeenCalledTimes(1)
  })

  it("serves remote client html and assets from the injected providers", async () => {
    const abortController = new AbortController()
    const getRemoteIndexHtml = vi
      .fn()
      .mockResolvedValue(
        '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/remote-entry.js"></script></body></html>',
      )
    const getRemoteAsset = vi.fn().mockImplementation(async (pathname: string) => {
      if (pathname === "/assets/remote-entry.js") {
        return {
          contentType: "text/javascript; charset=utf-8",
          content: 'console.log("remote-entry")',
        }
      }
      return null
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getRemoteIndexHtml,
      getRemoteAsset,
    })

    const htmlResponse = await fetch(`${server.baseUrl}/`)
    expect(htmlResponse.status).toBe(200)
    expect(htmlResponse.headers.get("content-type")).toContain("text/html")
    const html = await htmlResponse.text()
    expect(html).toContain('<div id="root"></div>')
    expect(html).toContain('src="/assets/remote-entry.js"')
    expect(getRemoteIndexHtml).toHaveBeenCalledTimes(1)

    const jsResponse = await fetch(`${server.baseUrl}/assets/remote-entry.js`)
    expect(jsResponse.status).toBe(200)
    expect(jsResponse.headers.get("content-type")).toContain("javascript")
    await expect(jsResponse.text()).resolves.toContain("remote-entry")
    expect(getRemoteAsset).toHaveBeenCalledWith("/assets/remote-entry.js")

    const eventsResponse = await fetch(`${server.baseUrl}/events`, {
      signal: abortController.signal,
    })
    expect(eventsResponse.status).toBe(200)
    expect(eventsResponse.headers.get("content-type")).toContain("text/event-stream")
    const reader = eventsResponse.body!.getReader()
    const firstChunk = await reader.read()
    const payload = new TextDecoder().decode(firstChunk.value)
    expect(payload).toContain("event: ready")
    expect(payload).toContain('{"connected":true}')
    abortController.abort()
  })

  it("serves the home-screen shell assets from the root and nothing else", async () => {
    const getRemoteAsset = vi.fn().mockImplementation(async (pathname: string) => {
      if (pathname === "/remote-manifest.webmanifest") {
        return {
          contentType: "application/manifest+json; charset=utf-8",
          content: '{"name":"溯洄"}',
        }
      }
      if (pathname === "/remote-sw.js") {
        return { contentType: "text/javascript; charset=utf-8", content: "// sw" }
      }
      return null
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getRemoteAsset,
    })

    // The manifest link resolves against the origin, and a worker can only
    // claim the scope it is served from, so both must live at the root.
    const manifest = await fetch(`${server.baseUrl}/remote-manifest.webmanifest`)
    expect(manifest.status).toBe(200)
    expect(manifest.headers.get("content-type")).toContain("manifest+json")

    const worker = await fetch(`${server.baseUrl}/remote-sw.js`)
    expect(worker.status).toBe(200)
    expect(worker.headers.get("content-type")).toContain("javascript")

    // Opening the root to these paths must not turn it into a file server for
    // the renderer bundle.
    await fetch(`${server.baseUrl}/package.json`)
    expect(getRemoteAsset).not.toHaveBeenCalledWith("/package.json")
  })

  // The owner chose to reach notes and highlights from their phone, so these
  // are deliberately no longer loopback-only. If that is ever reverted, this is
  // the test that should fail first.
  it("serves private reading routes to a non-local caller", async () => {
    const listAnnotations = vi.fn().mockResolvedValue({ notes: [], highlights: [] })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      listAnnotations,
    })

    // Headers a TLS terminator adds, i.e. not a request from this machine.
    const proxied = { "x-forwarded-for": "100.64.0.7" }

    const notes = await fetch(`${server.baseUrl}/api/notes`, { headers: proxied })
    expect(notes.status).not.toBe(403)

    const bootstrap = await fetch(`${server.baseUrl}/api/bootstrap`, { headers: proxied })
    const payload = (await bootstrap.json()) as {
      data: { capabilities: { privateLocalReading: boolean } }
    }
    expect(payload.data.capabilities.privateLocalReading).toBe(true)
  })

  it("returns a bounded additive HTTP page and preserves repeated feed scopes", async () => {
    const listEntries = vi.fn().mockResolvedValue({
      items: [
        {
          id: "entry_1",
          feedId: "feed_1",
          title: "Entry One",
          publishedAt: 1710000000000,
        },
      ],
      page: { limit: 2, hasMore: true, nextCursor: "opaque-cursor" },
    })

    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries,
    })

    const response = await fetch(
      `${server.baseUrl}/api/entries?feedId=feed_1&feedId=feed_2&unreadOnly=true&limit=2`,
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: [
        {
          id: "entry_1",
          feedId: "feed_1",
          title: "Entry One",
          publishedAt: 1710000000000,
        },
      ],
      page: { limit: 2, hasMore: true, nextCursor: "opaque-cursor" },
    })
    expect(listEntries).toHaveBeenCalledWith({
      scope: { kind: "feeds", feedIds: ["feed_1", "feed_2"] },
      read: false,
      limit: 2,
    })
  })

  it("preserves identical items and page semantics through IPC and HTTP", async () => {
    const query: EntryListQuery = {
      scope: { kind: "feeds", feedIds: ["feed_1", "feed_2"] },
      read: false,
      limit: 2,
    }
    const page = {
      items: [
        {
          id: "entry_1",
          feedId: "feed_1",
          title: "Entry One",
          recordKind: "summary",
          read: false,
        },
      ],
      page: { limit: 2, hasMore: true, nextCursor: "opaque-cursor" },
    }
    const list = vi.mocked(entryQueryService.list)
    list.mockClear()
    list.mockResolvedValueOnce(page as never).mockResolvedValueOnce(page as never)

    const ipcPage = await new DbService().listEntries({} as any, query)
    const server = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })
    const response = await fetch(
      `${server.baseUrl}/api/entries?feedId=feed_1&feedId=feed_2&unreadOnly=true&limit=2`,
    )
    const httpPage = await response.json()

    expect(response.status).toBe(200)
    expect({ items: httpPage.data, page: httpPage.page }).toEqual(ipcPage)
    expect(list).toHaveBeenNthCalledWith(1, query)
    expect(list).toHaveBeenNthCalledWith(2, query)
  })

  it.each([
    [
      "list",
      "?listId=list_1&read=true&limit=7",
      {
        scope: { kind: "list", listId: "list_1" },
        read: true,
        limit: 7,
      },
    ],
    [
      "inbox",
      "?inboxId=inbox_1&unreadOnly=1",
      {
        scope: { kind: "inbox", inboxId: "inbox_1" },
        read: false,
      },
    ],
    [
      "collection",
      "?isCollection=true&view=2",
      {
        scope: { kind: "collection", view: 2 },
      },
    ],
    [
      "timeline view/excludePrivate",
      "?view=1&excludePrivate=true",
      {
        scope: { kind: "timeline", view: 1, excludePrivate: true },
      },
    ],
  ] as const)("normalizes positive HTTP %s queries", async (_name, query, expected) => {
    const listEntries = vi.fn().mockResolvedValue({
      items: [],
      page: { limit: 20, hasMore: false, nextCursor: null },
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      listEntries,
    })

    const response = await fetch(`${server.baseUrl}/api/entries${query}`)

    expect(response.status).toBe(200)
    expect(listEntries).toHaveBeenCalledWith(expected)
  })

  it("preserves an opaque HTTP cursor during normalization", async () => {
    const cursor = encodeEntryCursor({
      v: 1,
      publishedAt: 1710000000000,
      insertedAt: 1710000001000,
      id: "entry_1",
    })
    const listEntries = vi.fn().mockResolvedValue({
      items: [],
      page: { limit: 20, hasMore: false, nextCursor: null },
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      listEntries,
    })

    const response = await fetch(
      `${server.baseUrl}/api/entries?feedId=feed_1&cursor=${encodeURIComponent(cursor)}`,
    )

    expect(response.status).toBe(200)
    expect(listEntries).toHaveBeenCalledWith({
      scope: { kind: "feeds", feedIds: ["feed_1"] },
      cursor,
    })
  })

  it("defaults the HTTP list to a bounded timeline page", async () => {
    const listEntries = vi.fn().mockResolvedValue({
      items: [],
      page: { limit: 20, hasMore: false, nextCursor: null },
    })

    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries,
    })

    const response = await fetch(`${server.baseUrl}/api/entries`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: [],
      page: { limit: 20, hasMore: false, nextCursor: null },
    })
    expect(listEntries).toHaveBeenCalledWith({ scope: { kind: "timeline" } })
  })

  it.each([
    ["?feedId=f1&listId=l1", "SUHUI_INVALID_ENTRY_SCOPE"],
    ["?feedId=f1&excludePrivate=true", "SUHUI_INVALID_ENTRY_SCOPE"],
    ["?unreadOnly=true&read=true", "SUHUI_INVALID_READ_FILTER"],
    ["?limit=101", "SUHUI_INVALID_LIMIT"],
    ["?cursor=broken", "SUHUI_INVALID_CURSOR"],
  ])("returns a stable 400 for %s", async (query, code) => {
    const listEntries = vi.fn().mockImplementation(async (input) => {
      if (input.cursor) {
        const { EntryQueryError } = await import("~/application/entry/query-types")
        throw new EntryQueryError("SUHUI_INVALID_CURSOR", "cursor is invalid")
      }
      return { items: [], page: { limit: 20, hasMore: false, nextCursor: null } }
    })
    const server = await RemoteServerManager.start({ host: "127.0.0.1", port: 0, listEntries })

    const response = await fetch(`${server.baseUrl}/api/entries${query}`)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: { code } })
  })

  it("redacts unexpected entry list failures", async () => {
    const listEntries = vi
      .fn()
      .mockRejectedValue(new Error('select * from entries password="secret" /Users/private'))
    const server = await RemoteServerManager.start({ host: "127.0.0.1", port: 0, listEntries })

    const response = await fetch(`${server.baseUrl}/api/entries`)
    const body = await response.text()

    expect(response.status).toBe(500)
    expect(body).toContain("SUHUI_ENTRY_QUERY_INTERNAL_ERROR")
    expect(body).not.toContain("select *")
    expect(body).not.toContain("secret")
    expect(body).not.toContain("/Users/private")
  })

  it("serves agent entries from the injected provider with parsed query options", async () => {
    const getAgentEntries = vi.fn().mockResolvedValue({
      items: [
        {
          id: "entry_1",
          feedId: "feed_1",
          title: "Agent Entry",
          read: false,
        },
      ],
      page: {
        limit: 15,
        hasMore: false,
        nextCursor: null,
      },
    })

    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      getAgentEntries,
    })

    const response = await fetch(
      `${server.baseUrl}/api/agent/entries?feedId=feed_1&read=false&limit=15&cursor=cursor_1&withSummary=true`,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: {
        items: [
          {
            id: "entry_1",
            feedId: "feed_1",
            title: "Agent Entry",
            read: false,
          },
        ],
        page: {
          limit: 15,
          hasMore: false,
          nextCursor: null,
        },
      },
    })
    expect(getAgentEntries).toHaveBeenCalledWith({
      feedId: "feed_1",
      read: false,
      limit: 15,
      cursor: "cursor_1",
      withSummary: true,
    })
  })

  it("rejects invalid agent read query values", async () => {
    const getAgentEntries = vi.fn().mockResolvedValue({
      items: [],
      page: { limit: 20, hasMore: false, nextCursor: null },
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      getAgentEntries,
    })

    const response = await fetch(`${server.baseUrl}/api/agent/entries?read=flase`)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "SUHUI_INVALID_READ_FILTER",
        message: "read must be true, false, 1, or 0",
      },
    })
    expect(getAgentEntries).not.toHaveBeenCalled()
  })

  it("sanitizes unexpected agent errors", async () => {
    const getAgentEntries = vi.fn().mockRejectedValue(new Error("database password leaked"))
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      getAgentEntries,
    })

    const response = await fetch(`${server.baseUrl}/api/agent/entries`)

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "SUHUI_AGENT_INTERNAL_ERROR",
        message: "Agent API failed",
      },
    })
  })

  it("does not persist injected agent providers after restart", async () => {
    const getAgentFeeds = vi.fn().mockResolvedValue({ items: [] })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getAgentFeeds,
    })
    await fetch(`${server.baseUrl}/api/agent/feeds`)
    expect(getAgentFeeds).toHaveBeenCalledTimes(1)

    await RemoteServerManager.stop()
    const restarted = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
    })
    const response = await fetch(`${restarted.baseUrl}/api/agent/feeds`)

    expect(response.status).toBe(200)
    expect(getAgentFeeds).toHaveBeenCalledTimes(1)
  })

  it("returns a 404 agent error when agent entry detail is missing", async () => {
    const getAgentEntry = vi.fn().mockResolvedValue(null)
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      getAgentEntry,
    })

    const response = await fetch(`${server.baseUrl}/api/agent/entries/missing_entry`)

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "SUHUI_ENTRY_NOT_FOUND",
        message: "Entry not found",
      },
    })
    expect(getAgentEntry).toHaveBeenCalledWith("missing_entry")
  })

  it("serves agent feeds from the injected provider", async () => {
    const getAgentFeeds = vi.fn().mockResolvedValue({
      items: [
        {
          id: "feed_1",
          subscriptionId: "feed/feed_1",
          title: "Feed One",
          unreadCount: 3,
        },
      ],
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      getAgentFeeds,
    })

    const response = await fetch(`${server.baseUrl}/api/agent/feeds`)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: {
        items: [
          {
            id: "feed_1",
            subscriptionId: "feed/feed_1",
            title: "Feed One",
            unreadCount: 3,
          },
        ],
      },
    })
    expect(getAgentFeeds).toHaveBeenCalledTimes(1)
  })

  it("updates agent read status through the injected provider", async () => {
    const updateAgentReadStatus = vi.fn().mockResolvedValue({
      updated: 2,
      read: true,
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      updateAgentReadStatus,
    })

    const response = await fetch(`${server.baseUrl}/api/agent/entries/read`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        entryIds: ["entry_1", "entry_2"],
        read: true,
      }),
    })

    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload).toMatchObject({
      data: { updated: 2, read: true },
      batchId: expect.any(String),
      changeSet: { reason: "read", entryIds: ["entry_1", "entry_2"] },
    })
    expect(payload.batchId).toBe(payload.changeSet.batchId)
    expect(updateAgentReadStatus).toHaveBeenCalledWith({
      entryIds: ["entry_1", "entry_2"],
      read: true,
    })
  })

  it.each([
    [
      "missing read",
      { entryIds: ["entry_1"] },
      "SUHUI_INVALID_READ_STATUS",
      "read must be true or false",
    ],
    [
      "null read",
      { entryIds: ["entry_1"], read: null },
      "SUHUI_INVALID_READ_STATUS",
      "read must be true or false",
    ],
    [
      "non-array entryIds",
      { entryIds: "entry_1", read: true },
      "SUHUI_INVALID_ENTRY_IDS",
      "entryIds must be a non-empty string array",
    ],
    [
      "non-string entry ID",
      { entryIds: ["entry_1", 1], read: true },
      "SUHUI_INVALID_ENTRY_IDS",
      "entryIds must be a non-empty string array",
    ],
    [
      "too many entry IDs",
      {
        entryIds: Array.from({ length: agentReadStatusMaxEntryIds + 1 }, (_, index) => {
          return `entry_${index}`
        }),
        read: true,
      },
      "SUHUI_INVALID_ENTRY_IDS",
      `entryIds must include at most ${agentReadStatusMaxEntryIds} ids`,
    ],
  ])("rejects invalid agent read status payloads: %s", async (_name, body, code, message) => {
    const updateAgentReadStatus = vi.fn().mockResolvedValue({ updated: 1, read: true })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      updateAgentReadStatus,
    })

    const response = await fetch(`${server.baseUrl}/api/agent/entries/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: { code, message },
    })
    expect(updateAgentReadStatus).not.toHaveBeenCalled()
  })

  it("rejects malformed agent read status JSON as a 400 client error", async () => {
    const updateAgentReadStatus = vi.fn().mockResolvedValue({ updated: 1, read: true })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      updateAgentReadStatus,
    })

    const response = await fetch(`${server.baseUrl}/api/agent/entries/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    })

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "SUHUI_INVALID_JSON",
        message: "request body must be valid JSON",
      },
    })
    expect(updateAgentReadStatus).not.toHaveBeenCalled()
  })

  it("serves entry detail from the injected provider", async () => {
    const getEntry = vi.fn().mockResolvedValue({
      id: "entry_1",
      title: "Entry One",
      content: "<p>Hello</p>",
      readabilityContent: "<article>Hello</article>",
    })

    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getEntry,
    })

    const response = await fetch(`${server.baseUrl}/api/entries/entry_1`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: {
        id: "entry_1",
        title: "Entry One",
        content: "<p>Hello</p>",
        readabilityContent: "<article>Hello</article>",
      },
    })
    expect(getEntry).toHaveBeenCalledWith("entry_1")
  })

  it("serves an extracted body to the remote reader", async () => {
    const ensureEntryReadability = vi.fn().mockResolvedValue("<article>Extracted</article>")

    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      ensureEntryReadability,
    })

    const response = await fetch(`${server.baseUrl}/api/entries/entry_1/readability`, {
      method: "POST",
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: { content: "<article>Extracted</article>" },
    })
    expect(ensureEntryReadability).toHaveBeenCalledWith("entry_1")
  })

  // The failure branch used to log through an undefined `logger`, so the catch threw
  // before it answered and the phone waited on a response that never came.
  it("answers 502 when extraction fails instead of leaving the request open", async () => {
    const ensureEntryReadability = vi.fn().mockRejectedValue(new Error("upstream unreachable"))
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

    try {
      const server = await RemoteServerManager.start({
        host: "127.0.0.1",
        port: 0,
        ensureEntryReadability,
      })

      const response = await fetch(`${server.baseUrl}/api/entries/entry_1/readability`, {
        method: "POST",
      })

      expect(response.status).toBe(502)
      await expect(response.json()).resolves.toEqual({ error: "REMOTE_READABILITY_FAILED" })
    } finally {
      consoleError.mockRestore()
    }
  })

  it("uses active-relations visibility for default remote detail and PDF", async () => {
    const getDetail = vi.mocked(entryQueryService.getDetail)
    getDetail.mockClear()
    getDetail.mockResolvedValue({
      id: "entry_1",
      title: "Entry One",
      content: "<p>Hello</p>",
      readabilityContent: null,
    } as never)

    const server = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })

    expect((await fetch(`${server.baseUrl}/api/entries/entry_1`)).status).toBe(200)
    expect((await fetch(`${server.baseUrl}/api/entries/entry_1/pdf`)).status).toBe(200)
    expect(getDetail).toHaveBeenNthCalledWith(1, "entry_1", "active-relations")
    expect(getDetail).toHaveBeenNthCalledWith(2, "entry_1", "active-relations")
  })

  it("serves unread counts from the injected provider", async () => {
    const getUnreadCounts = vi.fn().mockResolvedValue([
      { id: "feed_1", count: 3 },
      { id: "feed_2", count: 1 },
    ])

    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getUnreadCounts,
    })

    const response = await fetch(`${server.baseUrl}/api/unread`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: [
        { id: "feed_1", count: 3 },
        { id: "feed_2", count: 1 },
      ],
    })
    expect(getUnreadCounts).toHaveBeenCalledTimes(1)
  })

  it("serves collections from the injected provider", async () => {
    const getCollections = vi.fn().mockResolvedValue([
      {
        entryId: "entry_1",
        feedId: "feed_1",
        view: 1,
        createdAt: "2026-05-09T00:00:00.000Z",
      },
    ])

    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getCollections,
    })

    const response = await fetch(`${server.baseUrl}/api/collections`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: [
        {
          entryId: "entry_1",
          feedId: "feed_1",
          view: 1,
          createdAt: "2026-05-09T00:00:00.000Z",
        },
      ],
    })
    expect(getCollections).toHaveBeenCalledTimes(1)
  })

  it("broadcasts remote events to connected sse clients", async () => {
    const abortController = new AbortController()
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
    })

    const response = await fetch(`${server.baseUrl}/events`, {
      signal: abortController.signal,
    })
    expect(response.status).toBe(200)

    const reader = response.body!.getReader()
    const firstChunk = await readChunkWithTimeout(reader)
    expect(new TextDecoder().decode(firstChunk.value)).toContain("event: ready")

    RemoteServerManager.broadcast("entries.updated", {
      feedId: "feed_1",
    })

    const secondChunk = await readChunkWithTimeout(reader)
    const payload = new TextDecoder().decode(secondChunk.value)
    expect(payload).toContain("event: entries.updated")
    expect(payload).toContain('"feedId":"feed_1"')

    abortController.abort()
  })

  it("updates read status through the injected provider", async () => {
    const updateReadStatus = vi.fn().mockResolvedValue(undefined)
    const send = vi.fn()
    localFeedRefreshEvents.getAllWindows.mockReturnValueOnce([
      { isDestroyed: () => false, webContents: { send } },
    ])
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getUnreadCounts: vi.fn().mockResolvedValue([]),
      updateReadStatus,
    })

    const response = await fetch(`${server.baseUrl}/api/entries/read`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        entryIds: ["entry_1"],
        read: true,
      }),
    })

    expect(response.status).toBe(200)
    const responsePayload = await response.json()
    expect(responsePayload).toMatchObject({
      ok: true,
      batchId: expect.any(String),
      changeSet: { reason: "read", entryIds: ["entry_1"] },
    })
    expect(responsePayload.batchId).toBe(responsePayload.changeSet.batchId)
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenCalledWith("entries.updated", responsePayload.changeSet)
    expect(send).toHaveBeenCalledWith("local-feed-refresh-completed", responsePayload.changeSet)
    broadcast.mockRestore()
    expect(updateReadStatus).toHaveBeenCalledWith({
      entryIds: ["entry_1"],
      read: true,
    })
  })

  it("updates entry star state through the injected provider", async () => {
    const updateEntryStar = vi.fn().mockResolvedValue(undefined)
    const send = vi.fn()
    localFeedRefreshEvents.getAllWindows.mockReturnValueOnce([
      { isDestroyed: () => false, webContents: { send } },
    ])
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      updateEntryStar,
    })

    const response = await fetch(`${server.baseUrl}/api/entries/star`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        entryId: "entry_1",
        starred: true,
        view: 1,
      }),
    })

    expect(response.status).toBe(200)
    const responsePayload = await response.json()
    expect(responsePayload).toMatchObject({
      ok: true,
      batchId: expect.any(String),
      changeSet: { reason: "collection", entryIds: ["entry_1"] },
    })
    expect(responsePayload.batchId).toBe(responsePayload.changeSet.batchId)
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenCalledWith("entries.updated", responsePayload.changeSet)
    expect(send).toHaveBeenCalledWith("local-feed-refresh-completed", responsePayload.changeSet)
    broadcast.mockRestore()
    expect(updateEntryStar).toHaveBeenCalledWith({
      entryId: "entry_1",
      starred: true,
      view: 1,
    })
  })

  it("refreshes a feed through the injected provider", async () => {
    const refreshFeed = vi.fn().mockResolvedValue({
      feed: { id: "feed_1" },
      entriesCount: 2,
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getUnreadCounts: vi.fn().mockResolvedValue([]),
      updateReadStatus: vi.fn().mockResolvedValue(undefined),
      refreshFeed,
    })

    const response = await fetch(`${server.baseUrl}/api/feeds/feed_1/refresh`, {
      method: "POST",
    })

    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload).toMatchObject({
      data: { feed: { id: "feed_1" }, entriesCount: 2 },
      batchId: expect.any(String),
      changeSet: {
        version: 1,
        batchId: expect.any(String),
        reason: "refresh",
        source: "remote",
        scope: "feeds",
        feedIds: ["feed_1"],
        feedId: "feed_1",
        refreshed: 1,
        failed: 0,
        completedAt: expect.any(Number),
      },
    })
    expect(payload.batchId).toBe(payload.changeSet.batchId)
    expect(refreshFeed).toHaveBeenCalledWith("feed_1")
  })

  it("keeps mutation response and SSE batch IDs identical with exact reason mapping", async () => {
    const abortController = new AbortController()
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      refreshFeed: vi.fn().mockResolvedValue({
        feed: { id: "feed_1" },
        entriesCount: 2,
      }),
    })
    const eventsResponse = await fetch(`${server.baseUrl}/events`, {
      signal: abortController.signal,
    })
    const reader = eventsResponse.body!.getReader()
    await readChunkWithTimeout(reader)

    const response = await fetch(`${server.baseUrl}/api/feeds/feed_1/refresh`, {
      method: "POST",
    })
    const payload = await response.json()
    const eventChunk = new TextDecoder().decode((await readChunkWithTimeout(reader)).value)
    const eventPayload = JSON.parse(eventChunk.match(/data: (.+)\n\n/)?.[1] ?? "{}")

    expect(eventChunk).toContain("event: entries.updated")
    expect(eventPayload.batchId).toBe(payload.batchId)
    expect(eventPayload).toEqual(payload.changeSet)
    expect(eventPayload).toMatchObject({ reason: "refresh", feedId: "feed_1" })
    abortController.abort()
  })

  it("refreshes all feeds through the injected provider", async () => {
    const refreshAllFeeds = vi.fn().mockResolvedValue({
      total: 4,
      successCount: 4,
      failCount: 0,
      results: [
        { feedId: "feed_1", ok: true },
        { feedId: "feed_2", ok: true },
        { feedId: "feed_3", ok: true },
        { feedId: "feed_4", ok: true },
      ],
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getUnreadCounts: vi.fn().mockResolvedValue([]),
      updateReadStatus: vi.fn().mockResolvedValue(undefined),
      refreshFeed: vi.fn().mockResolvedValue(undefined),
      refreshAllFeeds,
    })

    const response = await fetch(`${server.baseUrl}/api/feeds/refresh-all`, {
      method: "POST",
    })

    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload).toMatchObject({
      data: {
        total: 4,
        successCount: 4,
        failCount: 0,
      },
      batchId: expect.any(String),
      changeSet: {
        reason: "refresh",
        feedIds: ["feed_1", "feed_2", "feed_3", "feed_4"],
        refreshed: 4,
        failed: 0,
      },
    })
    expect(payload.batchId).toBe(payload.changeSet.batchId)
    expect(refreshAllFeeds).toHaveBeenCalledTimes(1)
  })

  it("publishes one refresh-all event with only unique successful feed IDs and none on zero success", async () => {
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const refreshAllFeeds = vi
      .fn()
      .mockResolvedValueOnce({
        total: 4,
        successCount: 2,
        failCount: 2,
        results: [
          { feedId: "feed_1", ok: true },
          { feedId: "feed_2", ok: false },
          { feedId: "feed_1", ok: true },
          { feedId: " feed_3 ", ok: true },
        ],
      })
      .mockResolvedValueOnce({
        total: 2,
        successCount: 0,
        failCount: 2,
        results: [
          { feedId: "feed_1", ok: false },
          { feedId: "feed_2", ok: false },
        ],
      })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      refreshAllFeeds,
    })

    const partialResponse = await fetch(`${server.baseUrl}/api/feeds/refresh-all`, {
      method: "POST",
    })
    const partialPayload = await partialResponse.json()

    expect(partialPayload.changeSet.feedIds).toEqual(["feed_1", "feed_3"])
    expect(partialPayload.batchId).toBe(partialPayload.changeSet.batchId)
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenCalledWith("entries.updated", partialPayload.changeSet)

    broadcast.mockClear()
    const zeroResponse = await fetch(`${server.baseUrl}/api/feeds/refresh-all`, {
      method: "POST",
    })
    const zeroPayload = await zeroResponse.json()

    expect(zeroPayload).toMatchObject({
      batchId: expect.any(String),
      changeSet: { reason: "refresh", feedIds: [], refreshed: 0, failed: 2 },
    })
    expect(zeroPayload.batchId).toBe(zeroPayload.changeSet.batchId)
    expect(broadcast).not.toHaveBeenCalled()
    broadcast.mockRestore()
  })

  it("creates a subscription through the injected provider", async () => {
    const createSubscription = vi.fn().mockResolvedValue({
      subscription: { id: "feed/feed_1", feedId: "feed_1", title: "Feed One" },
    })
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getUnreadCounts: vi.fn().mockResolvedValue([]),
      updateReadStatus: vi.fn().mockResolvedValue(undefined),
      refreshFeed: vi.fn().mockResolvedValue(undefined),
      refreshAllFeeds: vi.fn().mockResolvedValue(undefined),
      createSubscription,
    })

    const response = await fetch(`${server.baseUrl}/api/subscriptions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url: "https://example.com/feed.xml",
        view: 1,
        title: "Feed One",
      }),
    })

    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload).toMatchObject({
      data: {
        subscription: { id: "feed/feed_1", feedId: "feed_1", title: "Feed One" },
      },
      batchId: expect.any(String),
      changeSet: { reason: "subscription", scope: "all" },
    })
    expect(payload.batchId).toBe(payload.changeSet.batchId)
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenCalledWith("subscriptions.updated", payload.changeSet)
    broadcast.mockRestore()
    expect(createSubscription).toHaveBeenCalledWith({
      url: "https://example.com/feed.xml",
      view: 1,
      title: "Feed One",
    })
  })

  it("deletes a subscription through the injected provider", async () => {
    const deleteSubscription = vi.fn().mockResolvedValue(undefined)
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getUnreadCounts: vi.fn().mockResolvedValue([]),
      updateReadStatus: vi.fn().mockResolvedValue(undefined),
      refreshFeed: vi.fn().mockResolvedValue(undefined),
      refreshAllFeeds: vi.fn().mockResolvedValue(undefined),
      deleteSubscription,
    })

    const response = await fetch(`${server.baseUrl}/api/subscriptions/feed%2Ffeed_1`, {
      method: "DELETE",
    })

    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload).toMatchObject({
      ok: true,
      batchId: expect.any(String),
      changeSet: { reason: "subscription", scope: "all" },
    })
    expect(payload.batchId).toBe(payload.changeSet.batchId)
    expect(deleteSubscription).toHaveBeenCalledWith("feed/feed_1")
  })

  it("updates a subscription through the injected provider", async () => {
    const updateSubscription = vi.fn().mockResolvedValue({
      id: "feed/feed_1",
      title: "Renamed Feed",
      category: "Work",
      view: 0,
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getSubscriptions: vi.fn().mockResolvedValue([]),
      listEntries: vi.fn().mockResolvedValue({
        items: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      }),
      getUnreadCounts: vi.fn().mockResolvedValue([]),
      updateReadStatus: vi.fn().mockResolvedValue(undefined),
      refreshFeed: vi.fn().mockResolvedValue(undefined),
      refreshAllFeeds: vi.fn().mockResolvedValue(undefined),
      updateSubscription,
    } as any)

    const response = await fetch(`${server.baseUrl}/api/subscriptions/feed%2Ffeed_1`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Renamed Feed",
        category: "Work",
        view: 0,
      }),
    })

    expect(response.status).toBe(200)
    const responsePayload = await response.json()
    expect(responsePayload).toMatchObject({
      data: {
        id: "feed/feed_1",
        title: "Renamed Feed",
        category: "Work",
        view: 0,
      },
      batchId: expect.any(String),
      changeSet: { reason: "subscription", scope: "all" },
    })
    expect(responsePayload.batchId).toBe(responsePayload.changeSet.batchId)
    expect(updateSubscription).toHaveBeenCalledWith("feed/feed_1", {
      title: "Renamed Feed",
      category: "Work",
      view: 0,
    })
  })

  it("serves bootstrap, capabilities, and settings through injected providers", async () => {
    const bootstrap = {
      subscriptions: [],
      feeds: [],
      unread: [],
      collections: [],
      settings: { appearance: "system", rsshubCustomUrl: "", feedReadability: {} },
      capabilities: { auth: "none", pdfExport: true },
    }
    const getBootstrap = vi.fn().mockResolvedValue(bootstrap)
    const getCapabilities = vi.fn().mockReturnValue({ auth: "none", pdfExport: true })
    const getSettings = vi.fn().mockReturnValue(bootstrap.settings)
    const updateSettings = vi.fn().mockReturnValue({
      appearance: "dark",
      rsshubCustomUrl: "https://rsshub.example",
      feedReadability: {},
    })
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getBootstrap,
      getCapabilities,
      getSettings,
      updateSettings,
    })

    await expect(
      fetch(`${server.baseUrl}/api/bootstrap`).then((res) => res.json()),
    ).resolves.toEqual({
      data: {
        ...bootstrap,
        capabilities: { ...bootstrap.capabilities, privateLocalReading: true },
      },
    })
    expect(getBootstrap).toHaveBeenCalledTimes(1)
    await expect(
      fetch(`${server.baseUrl}/api/capabilities`).then((res) => res.json()),
    ).resolves.toEqual({
      data: { auth: "none", pdfExport: true },
    })
    const response = await fetch(`${server.baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appearance: "dark", rsshubCustomUrl: "https://rsshub.example" }),
    })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: { appearance: "dark", rsshubCustomUrl: "https://rsshub.example", feedReadability: {} },
    })
    expect(updateSettings).toHaveBeenCalledWith({
      appearance: "dark",
      rsshubCustomUrl: "https://rsshub.example",
    })
  })

  it("persists feed readability patches and notifies desktop windows", async () => {
    const { settingsApplicationService } = await vi.importActual<
      typeof import("~/application/settings/service")
    >("~/application/settings/service")
    const send = vi.fn()
    localFeedRefreshEvents.getAllWindows.mockReturnValue([
      { isDestroyed: () => false, webContents: { send } },
    ])
    try {
      const server = await RemoteServerManager.start({
        host: "127.0.0.1",
        port: 0,
        getSettings: () => settingsApplicationService.getSettings(),
        updateSettings: (payload) => settingsApplicationService.updateSettings(payload),
      })
      const url = `${server.baseUrl}/api/settings`
      const patch = async (feedReadability: Record<string, boolean | null> | null) => {
        const response = await fetch(url, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ feedReadability }),
        })
        expect(response.status).toBe(200)
        return (await response.json()).data.feedReadability
      }

      await expect(fetch(url).then((res) => res.json())).resolves.toEqual({
        data: { appearance: "system", rsshubCustomUrl: "", feedReadability: {} },
      })
      await expect(patch({ feed_1: true, feed_2: false })).resolves.toEqual({
        feed_1: true,
        feed_2: false,
      })
      await expect(patch({ feed_2: true, feed_3: false, "": true })).resolves.toEqual({
        feed_1: true,
        feed_2: true,
        feed_3: false,
      })
      await expect(patch({ feed_1: null })).resolves.toEqual({ feed_2: true, feed_3: false })
      await expect(fetch(url).then((res) => res.json())).resolves.toEqual({
        data: {
          appearance: "system",
          rsshubCustomUrl: "",
          feedReadability: { feed_2: true, feed_3: false },
        },
      })
      await expect(patch(null)).resolves.toEqual({})
      expect(storeValues.get("feedReadability")).toEqual({})
      expect(send).toHaveBeenCalledTimes(4)
      for (const args of send.mock.calls) {
        expect(args).toEqual(["remote-data-updated", "settings.updated", {}])
      }
    } finally {
      localFeedRefreshEvents.getAllWindows.mockReturnValue([])
    }
  })

  it("assembles one complete bootstrap envelope from the default providers", async () => {
    const subscriptions = [
      {
        id: "feed/feed_1",
        type: "feed" as const,
        feedId: "feed_1",
        listId: null,
        inboxId: null,
        userId: "local_user",
        view: 1,
        isPrivate: false,
        title: "Feed One",
        category: "Tech",
      },
    ]
    bootstrapProviders.listSubscriptions.mockResolvedValueOnce(subscriptions as never)
    bootstrapProviders.listUnreadCounts.mockResolvedValueOnce([{ id: "feed_1", count: 3 }])
    bootstrapProviders.listCollections.mockResolvedValueOnce([
      { entryId: "entry_1", feedId: "feed_1", view: 1 },
    ] as never)
    bootstrapProviders.getSettings.mockReturnValueOnce({
      appearance: "system",
      rsshubCustomUrl: "",
      feedReadability: {},
    })
    bootstrapProviders.getCapabilities.mockReturnValueOnce({
      auth: "none",
      pdfExport: true,
    } as never)

    const server = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })
    const response = await fetch(`${server.baseUrl}/api/bootstrap`)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      data: {
        subscriptions,
        feeds: [{ id: "feed_1", title: "Feed One", url: "" }],
        unread: [{ id: "feed_1", count: 3 }],
        collections: [{ entryId: "entry_1", feedId: "feed_1", view: 1 }],
        settings: { appearance: "system", rsshubCustomUrl: "", feedReadability: {} },
        capabilities: { auth: "none", pdfExport: true, privateLocalReading: true },
      },
    })
  })

  it("sanitizes bootstrap provider failures", async () => {
    const getBootstrap = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'select * from entries password="secret" /Users/private?token=hidden postgres://local',
        ),
      )
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getBootstrap,
    })

    const response = await fetch(`${server.baseUrl}/api/bootstrap?token=hidden`)
    const body = await response.text()

    expect(response.status).toBe(500)
    expect(body).toContain("REMOTE_BOOTSTRAP_FAILED")
    expect(body).not.toContain("select *")
    expect(body).not.toContain("secret")
    expect(body).not.toContain("/Users/private")
    expect(body).not.toContain("token=hidden")
    expect(body).not.toContain("postgres://")
  })

  it("supports batch subscription management routes", async () => {
    const batchUpdateSubscriptions = vi.fn().mockResolvedValue(undefined)
    const deleteSubscriptionsByTargets = vi.fn().mockResolvedValue(undefined)
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      batchUpdateSubscriptions,
      deleteSubscriptionsByTargets,
    })

    const patchResponse = await fetch(`${server.baseUrl}/api/subscriptions`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feedIds: ["feed_1", "feed_2"], category: "Work", view: 1 }),
    })
    expect(patchResponse.status).toBe(200)
    expect(batchUpdateSubscriptions).toHaveBeenCalledWith({
      feedIds: ["feed_1", "feed_2"],
      category: "Work",
      view: 1,
    })

    const deleteResponse = await fetch(`${server.baseUrl}/api/subscriptions`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feedIds: ["feed_1"] }),
    })
    expect(deleteResponse.status).toBe(200)
    expect(deleteSubscriptionsByTargets).toHaveBeenCalledWith({ feedIds: ["feed_1"] })
  })

  it("supports feed preview, rsshub, import/export, discover, and pdf routes", async () => {
    const previewFeed = vi.fn().mockResolvedValue({ feed: { id: "feed_1" } })
    const getRsshubConfig = vi.fn().mockReturnValue({ customUrl: "" })
    const setRsshubConfig = vi.fn().mockReturnValue({ customUrl: "https://rsshub.example" })
    const precheckRsshub = vi.fn().mockResolvedValue({ ok: true })
    const discover = vi.fn().mockResolvedValue([{ id: "trend_1" }])
    const exportData = vi.fn().mockResolvedValue({ version: 1, feeds: [] })
    const importData = vi.fn().mockResolvedValue({ feeds: 1 })
    const getEntry = vi.fn().mockResolvedValue({
      id: "entry_1",
      title: "Entry title",
      content: "<p>Entry body</p>",
      readabilityContent: null,
      author: "Author",
      publishedAt: 1_700_000_000_000,
      url: "https://example.com/entry",
    })
    const renderEntryPdf = vi.fn().mockResolvedValue(Buffer.from("%PDF-1.7"))
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getEntry,
      previewFeed,
      getRsshubConfig,
      setRsshubConfig,
      precheckRsshub,
      discover,
      exportData,
      importData,
      renderEntryPdf,
    })

    expect(
      await fetch(`${server.baseUrl}/api/feeds/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "rsshub://example/route" }),
      }).then((res) => res.status),
    ).toBe(200)
    expect(previewFeed).toHaveBeenCalledWith({ url: "rsshub://example/route" })

    await fetch(`${server.baseUrl}/api/rsshub/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customUrl: "https://rsshub.example" }),
    })
    expect(setRsshubConfig).toHaveBeenCalledWith({ customUrl: "https://rsshub.example" })

    await fetch(`${server.baseUrl}/api/rsshub/precheck`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "rsshub://example/route" }),
    })
    expect(precheckRsshub).toHaveBeenCalledWith({ url: "rsshub://example/route" })

    await fetch(`${server.baseUrl}/api/discover/trending/feeds?limit=10`)
    expect(discover).toHaveBeenCalledWith("/trending/feeds", { limit: "10" })

    await expect(fetch(`${server.baseUrl}/api/export`).then((res) => res.json())).resolves.toEqual({
      data: { version: 1, feeds: [] },
    })

    const importResponse = await fetch(`${server.baseUrl}/api/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: 1, feeds: [] }),
    })
    const importPayload = await importResponse.json()
    expect(importPayload).toMatchObject({
      data: { feeds: 1 },
      batchId: expect.any(String),
      changeSet: { reason: "import", scope: "all" },
    })
    expect(importPayload.batchId).toBe(importPayload.changeSet.batchId)
    expect(broadcast).toHaveBeenCalledWith("entries.updated", importPayload.changeSet)
    broadcast.mockRestore()
    expect(importData).toHaveBeenCalledWith({ version: 1, feeds: [] })

    const pdfResponse = await fetch(`${server.baseUrl}/api/entries/entry_1/pdf`)
    expect(pdfResponse.status).toBe(200)
    expect(pdfResponse.headers.get("content-type")).toContain("application/pdf")
    expect(await pdfResponse.text()).toContain("%PDF-1.7")
    expect(getEntry).toHaveBeenCalledWith("entry_1")
    expect(renderEntryPdf).toHaveBeenCalledWith({
      title: "Entry title",
      contentHtml: "<p>Entry body</p>",
      author: "Author",
      publishedAt: expect.any(String),
      url: "https://example.com/entry",
    })
    expect(getRsshubConfig).not.toHaveBeenCalled()
  })

  it("returns a clear error when pdf export has no entry content", async () => {
    const getEntry = vi.fn().mockResolvedValue({
      id: "entry_1",
      title: "Entry title",
      content: "",
      readabilityContent: null,
      description: "",
    })
    const renderEntryPdf = vi.fn()
    const server = await RemoteServerManager.start({
      host: "127.0.0.1",
      port: 0,
      getEntry,
      renderEntryPdf,
    })

    const response = await fetch(`${server.baseUrl}/api/entries/entry_1/pdf`)

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: "REMOTE_ENTRY_CONTENT_EMPTY" })
    expect(renderEntryPdf).not.toHaveBeenCalled()
  })
})

describe("Phase 2B remote routes", () => {
  const listen = { host: "127.0.0.1", port: 0 }

  afterEach(async () => {
    await RemoteServerManager.stop()
    remoteAuthService.resetVolatileStateForTest()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("advertises the public URL in capabilities and bootstrap", async () => {
    vi.stubEnv("SUHUI_PUBLIC_URL", "https://suhui.example.test/")
    const { baseUrl } = await RemoteServerManager.start(listen)
    const endpoints = ["https://suhui.example.test"]

    const capabilities = await fetch(baseUrl + "/api/capabilities")
    expect(capabilities.status).toBe(200)
    await expect(capabilities.json()).resolves.toMatchObject({ data: { endpoints } })

    const bootstrap = await fetch(baseUrl + "/api/bootstrap")
    expect(bootstrap.status).toBe(200)
    await expect(bootstrap.json()).resolves.toMatchObject({
      data: { capabilities: { endpoints } },
    })
  })

  it.each([true, false])("broadcasts desktop star changes (starred=%s)", async (starred) => {
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    await new DbService().updateEntryStar({} as any, { entryId: "entry", starred, view: 1 })
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(
      "entries.updated",
      expect.objectContaining({
        reason: "collection",
        source: "desktop",
        scope: "all",
        feedIds: [],
        entryIds: ["entry"],
      }),
    )
  })

  it("shares a pending start and can restart after a listen failure", async () => {
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, listen.host, resolve))
    try {
      const port = (blocker.address() as AddressInfo).port
      const first = RemoteServerManager.start({ ...listen, port })
      expect(RemoteServerManager.start(listen)).toBe(first)
      await expect(first).rejects.toMatchObject({ code: "EADDRINUSE" })
      expect(RemoteServerManager.getStatus()).toEqual({
        running: false,
        host: null,
        port: null,
        baseUrl: null,
      })

      const retry = RemoteServerManager.start({ host: "::1", port: 0 })
      expect(RemoteServerManager.start(listen)).toBe(retry)
      const { baseUrl, port: actualPort } = await retry
      expect(baseUrl).toBe(`http://[::1]:${actualPort}`)
      expect((await fetch(baseUrl + "/health")).status).toBe(200)
    } finally {
      blocker.close()
    }
  })

  it("ends only the logged-out session's streams and invalidates its outstanding tickets", async () => {
    vi.stubEnv("SUHUI_PASSWORD", "test-password")
    vi.stubEnv("SUHUI_AUTH_TOKEN", "static-test-token")
    const { baseUrl } = await RemoteServerManager.start(listen)
    const session = remoteAuthService.loginWithPassword({
      password: "test-password",
      clientKey: "session",
    })
    const headers = { Authorization: `Bearer ${session.token}` }
    const issueTicket = async () => {
      const result = await fetch(baseUrl + "/api/auth/sse-ticket", { method: "POST", headers })
      expect(result.status).toBe(200)
      const { data } = await result.json()
      return data.ticket
    }
    const connect = async (path: string, headers?: HeadersInit) => {
      const res = await fetch(baseUrl + path, { headers, signal: AbortSignal.timeout(2000) })
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready")
      return reader
    }
    const bearerStream = await connect("/events", headers)
    const ticketStream = await connect(`/events?ticket=${await issueTicket()}`)
    const pendingTicket = await issueTicket()
    const otherStream = await connect("/events", { Authorization: "Bearer static-test-token" })

    const logout = await fetch(baseUrl + "/api/auth/logout", { method: "POST", headers })
    expect(await logout.json()).toEqual({ ok: true, revoked: true })
    expect((await bearerStream.read()).done).toBe(true)
    expect((await ticketStream.read()).done).toBe(true)
    expect((await fetch(`${baseUrl}/events?ticket=${pendingTicket}`)).status).toBe(401)
    RemoteServerManager.broadcast("translation.progress", { entryId: "entry" })
    expect(new TextDecoder().decode((await otherStream.read()).value)).toContain(
      "event: translation.progress",
    )
    await otherStream.cancel()
  })

  it("clears tickets, pairing codes, and login failures when stopped", async () => {
    vi.stubEnv("SUHUI_PASSWORD", "test-password")
    await RemoteServerManager.start(listen)
    const { ticket } = remoteAuthService.issueSseTicket()
    const { code } = remoteAuthService.issuePairingCode()
    const login = { password: "wrong", clientKey: "peer" }
    for (let i = 0; i < 10; i++) expect(() => remoteAuthService.loginWithPassword(login)).toThrow()
    expect(() => remoteAuthService.loginWithPassword(login)).toThrow(
      expect.objectContaining({ statusCode: 429 }),
    )
    await RemoteServerManager.stop()
    expect(remoteAuthService.consumeSseTicket(ticket)).toEqual({ ok: false })
    expect(() => remoteAuthService.claimPairingCode({ code, clientKey: "peer" })).toThrow()
    expect(
      remoteAuthService.loginWithPassword({ ...login, password: "test-password" }).token,
    ).toMatch(/^shs_/)
  })

  it("keeps the public routes open and requires credentials for status, APIs, and SSE", async () => {
    vi.stubEnv("SUHUI_AUTH_TOKEN", "static-test-token")
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      getRemoteAsset: vi.fn().mockResolvedValue({ content: "asset", contentType: "text/plain" }),
    })
    const get = (path: string) => fetch(baseUrl + path)
    for (const path of [
      "/status",
      "/api/bootstrap",
      "/events",
      "/api/auth/logout",
      "/api/auth/sse-ticket",
    ]) {
      const response = await fetch(baseUrl + path, {
        method: path.startsWith("/api/auth/") ? "POST" : "GET",
      })
      expect(response.status, path).toBe(401)
      expect(response.headers.get("WWW-Authenticate"), path).toBe("Bearer")
      expect(await response.json(), path).toEqual({ error: "REMOTE_AUTH_REQUIRED" })
    }
    for (const path of [
      "/health",
      "/",
      "/remote.js",
      "/assets/main.js",
      "/__remote_dev__/main.js",
      "/remote-manifest.webmanifest",
    ]) {
      const response = await get(path)
      expect(response.status, path).toBe(200)
      await response.text()
    }
    expect(await (await get("/api/auth/status")).json()).toEqual({
      data: { required: true, authenticated: false, passwordLogin: false, staticToken: true },
    })
  })

  it("validates password login and limits attempts by socket peer", async () => {
    vi.stubEnv("SUHUI_PASSWORD", "test-password")
    const { baseUrl } = await RemoteServerManager.start(listen)
    const login = (body: unknown, forwardedFor: string) =>
      fetch(baseUrl + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
        body: JSON.stringify(body),
      })
    const malformed = await login({ password: 7 }, "192.0.2.1")
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toEqual({
      error: { code: "INVALID_AUTH_PAYLOAD", message: "password is required" },
    })
    for (let i = 1; i <= 10; i++) {
      const response = await login({ password: "wrong" }, `192.0.2.${i}`)
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: { code: "AUTH_INVALID_CREDENTIALS" } })
    }
    const limited = await login({ password: "test-password" }, "192.0.2.11")
    expect(limited.status).toBe(429)
    expect(await limited.json()).toMatchObject({ error: { code: "AUTH_RATE_LIMITED" } })
  })

  it("allows local pairing creation and requires credentials for non-local peers", async () => {
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    vi.stubEnv("SUHUI_PUBLIC_URL", "https://suhui.example.test/")
    const { baseUrl } = await RemoteServerManager.start(listen)
    const create = (init?: RequestInit) =>
      fetch(baseUrl + "/api/auth/pair/create", { method: "POST", ...init })
    const local = await create()
    expect(local.status).toBe(200)
    const { data } = await local.json()
    expect(data).toMatchObject({
      code: expect.stringMatching(/^shp_[a-f0-9]{48}$/),
      expiresAt: expect.any(Number),
      url: "https://suhui.example.test",
    })
    expect(new URL(data.pairUri).searchParams.get("code")).toBe(data.code)

    const headers = { "X-Forwarded-For": "192.0.2.1" }
    const forbidden = await create({ headers })
    expect(forbidden.status).toBe(403)
    expect(await forbidden.json()).toEqual({ error: "REMOTE_PAIR_CREATE_FORBIDDEN" })

    vi.stubEnv("SUHUI_AUTH_TOKEN", "static-test-token")
    expect((await create({ headers })).status).toBe(403)
    const authenticated = await create({
      headers: { ...headers, Authorization: "Bearer static-test-token" },
      body: JSON.stringify({ publicUrl: "https://override.example.test/" }),
    })
    expect(authenticated.status).toBe(200)
    expect(await authenticated.json()).toMatchObject({
      data: { url: "https://override.example.test" },
    })
  })

  it("exchanges a pairing code over HTTP and rejects replay", async () => {
    vi.stubEnv("SUHUI_AUTH_TOKEN", "static-test-token")
    const { baseUrl } = await RemoteServerManager.start(listen)
    const { code } = remoteAuthService.issuePairingCode()
    const claim = (body: unknown) =>
      fetch(baseUrl + "/api/auth/pair/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    expect((await claim({ code: "" })).status).toBe(400)
    expect((await claim({ code, deviceName: 42 })).status).toBe(400)
    const response = await claim({ code, deviceName: "iPhone" })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        token: expect.stringMatching(/^shs_/),
        sessionId: expect.any(String),
        expiresAt: expect.any(Number),
      },
    })
    const replay = await claim({ code })
    expect(replay.status).toBe(401)
    expect(await replay.json()).toMatchObject({ error: { code: "AUTH_INVALID_PAIRING_CODE" } })
  })

  it("serves the QR page only to direct local peers", async () => {
    vi.stubEnv("SUHUI_AUTH_TOKEN", "static-test-token")
    vi.stubEnv("SUHUI_PUBLIC_URL", "https://suhui.example.test/")
    const { baseUrl } = await RemoteServerManager.start(listen)
    const page = await fetch(baseUrl + "/pair")
    expect(page.status).toBe(200)
    expect(page.headers.get("content-type")).toContain("text/html")
    expect(page.headers.get("cache-control")).toBe("no-store")
    const html = await page.text()
    expect(html).toContain("<svg ")
    expect(html).toContain("https://suhui.example.test")
    expect(html).toContain("Expires in 120s")
    expect(html).toContain("Refresh QR code")

    const proxied = await fetch(baseUrl + "/pair", {
      headers: { "X-Forwarded-For": "192.0.2.1", Authorization: "Bearer static-test-token" },
    })
    expect(proxied.status).toBe(403)
    const nonLocalHostStatus = await new Promise((resolve, reject) => {
      get(baseUrl + "/pair", { headers: { Host: "non-local.example.test" } }, (response) => {
        response.resume()
        resolve(response.statusCode)
      }).on("error", reject)
    })
    expect(nonLocalHostStatus).toBe(403)
  })

  it("returns 400 for oversized pairing QR payloads on both routes", async () => {
    vi.stubEnv("SUHUI_PUBLIC_URL", `https://example.test/${"界".repeat(48)}`)
    const { baseUrl } = await RemoteServerManager.start(listen)
    for (const [path, method] of [
      ["/pair", "GET"],
      ["/api/auth/pair/create", "POST"],
    ]) {
      const res = await fetch(baseUrl + path, { method })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: {
          code: "PAIR_URI_TOO_LONG",
          message: "Pairing URL is too long to encode as a QR code",
        },
      })
    }
  })

  it("allows translation for direct loopback or authenticated requests", async () => {
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)
    const getTranslationConfig = vi.fn().mockResolvedValue({ provider: "deepl" })
    const getPersistedTranslation = vi.fn().mockResolvedValue(null)
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      getTranslationConfig,
      getPersistedTranslation,
    })
    const headers = { "X-Forwarded-For": "192.0.2.1" }
    const paths = ["/api/translation/config", "/api/entries/entry/translation?lang=ja"]
    for (const path of paths) {
      const proxied = await fetch(baseUrl + path, { headers })
      expect(proxied.status).toBe(403)
      expect(await proxied.json()).toEqual({ error: "REMOTE_AUTH_REQUIRED_FOR_TRANSLATION" })
    }
    expect(getTranslationConfig).not.toHaveBeenCalled()
    expect(getPersistedTranslation).not.toHaveBeenCalled()

    expect(await (await fetch(baseUrl + paths[0])).json()).toEqual({ data: { provider: "deepl" } })
    expect(await (await fetch(baseUrl + paths[1])).json()).toEqual({ data: null })
    expect(getPersistedTranslation).toHaveBeenCalledWith("entry", "ja", "content")

    vi.stubEnv("SUHUI_AUTH_TOKEN", "static-test-token")
    const allowed = await fetch(baseUrl + paths[0], {
      headers: { ...headers, Authorization: "Bearer static-test-token" },
    })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual({ data: { provider: "deepl" } })
  })

  it("applies local Host and Origin checks to translation, sync, capabilities, and events", async () => {
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)
    const getSyncBatchContent = vi.fn().mockResolvedValue({ items: [] })
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      getSyncBatchContent,
      getCapabilities: () => ({ translation: true }),
      getBootstrap: vi.fn().mockResolvedValue({ capabilities: { translation: true } }),
    })
    const headers = { "X-Forwarded-For": "192.0.2.1" }
    const denied = await new Promise((resolve, reject) => {
      get(
        baseUrl + "/api/translation/config",
        { headers: { Host: "non-local.example.test" } },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        },
      ).on("error", reject)
    })
    expect(denied).toBe(403)

    const batchContent = (requestHeaders: HeadersInit) =>
      fetch(baseUrl + "/api/sync/batch-content", {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ entryIds: ["entry"], translationLanguage: "ja" }),
      })
    for (const requestHeaders of [
      headers,
      { Origin: "https://different.example" },
      { Origin: "null" },
    ]) {
      const res = await batchContent(requestHeaders)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: "REMOTE_AUTH_REQUIRED_FOR_TRANSLATION" })
    }
    expect(getSyncBatchContent).not.toHaveBeenCalled()
    expect((await batchContent({ Origin: baseUrl })).status).toBe(200)

    for (const path of ["/api/capabilities", "/api/bootstrap"]) {
      for (const [translation, requestHeaders] of [
        [true, {}],
        [false, headers],
      ] as const) {
        const { data } = await (await fetch(baseUrl + path, { headers: requestHeaders })).json()
        expect((path === "/api/bootstrap" ? data.capabilities : data).translation).toBe(translation)
      }
    }

    const decoder = new TextDecoder()
    for (const [allowed, requestHeaders] of [
      [false, headers],
      [true, {}],
    ] as const) {
      const res = await fetch(baseUrl + "/events", {
        headers: requestHeaders,
        signal: AbortSignal.timeout(2000),
      })
      const reader = res.body!.getReader()
      expect(decoder.decode((await reader.read()).value)).toContain("event: ready")
      RemoteServerManager.broadcast("translation.progress", {})
      RemoteServerManager.broadcast("annotations.updated", {})
      let events = ""
      while (!events.includes("event: annotations.updated"))
        events += decoder.decode((await reader.read()).value)
      expect(events.includes("event: translation.progress")).toBe(allowed)
      await reader.cancel()
    }
  })

  it("routes searches, annotations, feed history, and sync to their injected services", async () => {
    const searchEntries = vi.fn().mockResolvedValue({ items: [], nextCursor: null })
    const listAnnotationLibrary = vi.fn().mockResolvedValue({ items: [], nextCursor: null })
    const history = { added: 2, hasMore: true, status: "more", scannedPages: 1 }
    const loadFeedHistory = vi
      .fn()
      .mockResolvedValueOnce(history)
      .mockResolvedValue({ ...history, added: 0 })
    const getSyncDelta = vi.fn().mockResolvedValue({ entries: [] })
    const getSyncReadStates = vi.fn().mockResolvedValue({ states: {} })
    const getSyncBatchContent = vi.fn().mockResolvedValue({ items: [] })
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      searchEntries,
      listAnnotationLibrary,
      loadFeedHistory,
      getSyncDelta,
      getSyncReadStates,
      getSyncBatchContent,
    })
    const cursor = { updatedAt: 42, id: "annotation", kind: "note" }
    const encodedCursor = Buffer.from(JSON.stringify(cursor)).toString("base64url")
    const cases = [
      [
        "/api/search?q=hello&scope=title&feedId=feed&limit=7&cursor=opaque",
        { items: [], nextCursor: null },
      ],
      [
        `/api/annotations?kind=note&limit=5&cursor=${encodedCursor}`,
        { items: [], nextCursor: null },
      ],
      ["/api/sync/delta?since=123&entryLimit=4&entryCursor=opaque", { entries: [] }],
    ] as const
    for (const [path, data] of cases) {
      const response = await fetch(baseUrl + path)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ data })
    }
    const post = async (path: string, body?: unknown) => {
      const response = await fetch(baseUrl + path, { method: "POST", body: JSON.stringify(body) })
      expect(response.status).toBe(200)
      return response.json()
    }
    expect(await post("/api/sync/read-states", { entryIds: ["entry"] })).toEqual({
      data: { states: {} },
    })
    expect(
      await post("/api/sync/batch-content", { entryIds: ["entry"], translationLanguage: "ja" }),
    ).toEqual({ data: { items: [] } })
    expect(await post("/api/feeds/feed/history")).toEqual({ data: history })
    await post("/api/feeds/feed/history")

    expect(searchEntries).toHaveBeenCalledWith({
      q: "hello",
      scope: "title",
      feedId: "feed",
      limit: 7,
      cursor: "opaque",
    })
    expect(listAnnotationLibrary).toHaveBeenCalledWith({ kind: "note", limit: 5, cursor })
    expect(getSyncDelta).toHaveBeenCalledWith({ since: 123, entryLimit: 4, entryCursor: "opaque" })
    expect(getSyncReadStates).toHaveBeenCalledWith(["entry"])
    expect(getSyncBatchContent).toHaveBeenCalledWith({
      entryIds: ["entry"],
      translationLanguage: "ja",
    })
    expect(loadFeedHistory).toHaveBeenCalledWith("feed")
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(
      "entries.updated",
      expect.objectContaining({ feedIds: ["feed"] }),
    )
  })

  it("passes translation operations and progress through the HTTP routes", async () => {
    const translated = {
      entryId: "entry",
      language: "ja",
      title: "題名",
      description: null,
      content: null,
      readabilityContent: null,
    } as const
    const progress = {
      requestId: "req",
      entryId: "entry",
      language: "ja",
      completedBatches: 1,
      totalBatches: 2,
      translation: translated,
    } as const
    const generateTranslation = vi.fn(
      async (_input: unknown, onProgress?: (event: typeof progress) => void) => {
        onProgress?.(progress)
        return translated
      },
    )
    const setTranslationConfig = vi.fn().mockResolvedValue({ provider: "deepl" })
    const testTranslationConfig = vi.fn().mockResolvedValue({ translatedText: "test" })
    const translateSelection = vi.fn().mockResolvedValue({ translatedText: "selection" })
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      generateTranslation,
      setTranslationConfig,
      testTranslationConfig,
      translateSelection,
    })
    const config = {
      provider: "deepl",
      deepl: { baseUrl: "" },
      openAICompatible: { baseUrl: "", model: "" },
    }
    const selection = { text: "hello", language: "ja" }
    const input = {
      language: "ja",
      withContent: true,
      target: "readabilityContent",
      force: true,
      batchKey: "body",
      requestId: "req",
    }
    const cases = [
      ["PUT", "/api/translation/config", config, { provider: "deepl" }],
      ["POST", "/api/translation/test", undefined, { translatedText: "test" }],
      ["POST", "/api/translation/selection", selection, { translatedText: "selection" }],
      ["POST", "/api/entries/entry/translation", input, translated],
    ] as const
    for (const [method, path, body, data] of cases) {
      const response = await fetch(baseUrl + path, { method, body: JSON.stringify(body) })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ data })
    }
    expect(setTranslationConfig).toHaveBeenCalledWith(config)
    expect(testTranslationConfig).toHaveBeenCalledOnce()
    expect(translateSelection).toHaveBeenCalledWith(selection)
    expect(generateTranslation).toHaveBeenCalledWith(
      { entryId: "entry", ...input },
      expect.any(Function),
    )
    expect(broadcast).toHaveBeenCalledExactlyOnceWith("translation.progress", progress)
  })

  it("returns structured 400 errors for invalid business parameters", async () => {
    const { baseUrl } = await RemoteServerManager.start(listen)
    const cases = [
      ["GET", "/api/search?scope=title", undefined, "INVALID_SEARCH_QUERY"],
      ["GET", "/api/search?q=test&cursor=bad!", undefined, "INVALID_SEARCH_CURSOR"],
      ["GET", "/api/annotations?limit=101", undefined, "INVALID_ANNOTATIONS_QUERY"],
      ["GET", "/api/annotations?cursor=bad!", undefined, "INVALID_ANNOTATIONS_CURSOR"],
      ["GET", "/api/sync/delta?since=1.5", undefined, "SUHUI_INVALID_SINCE"],
      ["GET", "/api/sync/delta?entryLimit=0", undefined, "SUHUI_INVALID_LIMIT"],
      ["POST", "/api/sync/read-states", { entryIds: [1] }, "SUHUI_INVALID_ENTRY_IDS"],
      [
        "POST",
        "/api/sync/batch-content",
        { entryIds: [], translationLanguage: "unsupported" },
        "SUHUI_INVALID_TRANSLATION_LANGUAGE",
      ],
      ["GET", "/api/entries/entry/translation", undefined, "INVALID_TRANSLATION_PAYLOAD"],
      [
        "GET",
        "/api/entries/entry/translation?lang=ja&target=bad",
        undefined,
        "INVALID_TRANSLATION_PAYLOAD",
      ],
      [
        "GET",
        "/api/entries/entry/translation?lang=unsupported",
        undefined,
        "INVALID_TRANSLATION_PAYLOAD",
      ],
      ["PUT", "/api/translation/config", {}, "INVALID_TRANSLATION_PAYLOAD"],
      ["POST", "/api/translation/selection", { text: 1 }, "INVALID_TRANSLATION_PAYLOAD"],
      [
        "POST",
        "/api/entries/entry/translation",
        { language: "ja", withContent: "true" },
        "INVALID_TRANSLATION_PAYLOAD",
      ],
    ] as const
    for (const [method, path, body, code] of cases) {
      const response = await fetch(baseUrl + path, { method, body: JSON.stringify(body) })
      expect(response.status, path).toBe(400)
      expect(await response.json(), path).toMatchObject({
        error: { code, message: expect.any(String) },
      })
    }
  })

  it("broadcasts lightweight annotation and reading queue updates after writes", async () => {
    const item = { entryId: "entry" }
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const send = vi.fn()
    const sendToDestroyed = vi.fn()
    localFeedRefreshEvents.getAllWindows.mockReturnValue([
      { isDestroyed: () => false, webContents: { send } },
      { isDestroyed: () => true, webContents: { send: sendToDestroyed } },
    ])
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      createNote: vi.fn().mockResolvedValue(item),
      updateNote: vi.fn().mockResolvedValue(item),
      deleteNote: vi.fn().mockResolvedValue("entry"),
      createHighlight: vi.fn().mockResolvedValue(item),
      deleteHighlight: vi.fn().mockResolvedValue("entry"),
    })
    const cases = [
      ["POST", "/api/notes", item, "annotations.updated"],
      [
        "PATCH",
        "/api/notes/note",
        { content: "edit", expectedUpdatedAt: 1 },
        "annotations.updated",
      ],
      ["DELETE", "/api/notes/note", undefined, "annotations.updated"],
      ["POST", "/api/highlights", item, "annotations.updated"],
      ["DELETE", "/api/highlights/highlight", undefined, "annotations.updated"],
      ["POST", "/api/entries/entry/highlights/relocate", undefined, "annotations.updated"],
      ["PUT", "/api/reading-queue/entry", undefined, "reading-queue.updated"],
      ["POST", "/api/reading-queue/entry/complete", undefined, "reading-queue.updated"],
      ["DELETE", "/api/reading-queue/entry", undefined, "reading-queue.updated"],
    ] as const
    for (const [method, path, body, event] of cases) {
      broadcast.mockClear()
      send.mockClear()
      const response = await fetch(baseUrl + path, { method, body: JSON.stringify(body) })
      expect(response.status, path).toBe(200)
      await response.json()
      expect(broadcast).toHaveBeenCalledExactlyOnceWith(event, item)
      expect(send).toHaveBeenCalledExactlyOnceWith("remote-data-updated", event, item)
    }
    expect(sendToDestroyed).not.toHaveBeenCalled()
    localFeedRefreshEvents.getAllWindows.mockReturnValue([])
  })

  it("validates remote mutation inputs and uses the IDs from the URL", async () => {
    const item = { entryId: "entry" }
    const createNote = vi.fn().mockResolvedValue(item)
    const createHighlight = vi.fn().mockResolvedValue(item)
    const updateNote = vi.fn().mockResolvedValue(item)
    const updateEntryTags = vi.fn().mockResolvedValue(item)
    const updateReadStatus = vi.fn()
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      createNote,
      createHighlight,
      updateNote,
      updateEntryTags,
      updateReadStatus,
      completeReadingQueue: vi.fn().mockRejectedValue(new Error("Reading queue item not found")),
    })
    const mutate = (path: string, body?: unknown, method = "POST") =>
      fetch(baseUrl + path, { method, body: JSON.stringify(body) })

    const id = "0a28e536-be1b-45d7-ab34-936ee4bdaeda"
    for (const [resource, create] of [
      ["notes", createNote],
      ["highlights", createHighlight],
    ] as const) {
      expect((await mutate(`/api/${resource}`, { ...item, id: "" })).status).toBe(400)
      expect((await mutate(`/api/${resource}`, { ...item, id })).status).toBe(200)
      expect(create).toHaveBeenCalledExactlyOnceWith({ ...item, id })
    }
    expect(
      (
        await mutate(
          "/api/notes/note",
          { id: "other", content: "edit", expectedUpdatedAt: 1 },
          "PATCH",
        )
      ).status,
    ).toBe(200)
    expect(updateNote).toHaveBeenCalledWith({ id: "note", content: "edit", expectedUpdatedAt: 1 })
    expect(
      (await mutate("/api/entries/entry/tags", { entryId: "other", add: ["tag"] }, "PATCH")).status,
    ).toBe(200)
    expect(updateEntryTags).toHaveBeenCalledWith({ entryId: "entry", add: ["tag"] })

    for (const body of [
      null,
      { entryIds: [1], read: true },
      { entryIds: ["entry"], read: "true" },
    ]) {
      expect((await mutate("/api/entries/read", body)).status).toBe(400)
    }
    expect(updateReadStatus).not.toHaveBeenCalled()
    const missing = await mutate("/api/reading-queue/entry/complete")
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({
      error: { code: "READING_QUEUE_ITEM_NOT_FOUND", message: "Reading queue item not found" },
    })
  })

  it("routes glossary CRUD and retranslate-matches with auth protection and progress broadcast", async () => {
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)

    const glossaryState = { entries: [] }
    const getTranslationGlossary = vi.fn().mockResolvedValue(glossaryState)
    const upsertTranslationGlossaryEntry = vi.fn().mockResolvedValue(glossaryState)
    const deleteTranslationGlossaryEntry = vi.fn().mockResolvedValue(glossaryState)
    const resetTranslationGlossaryPresets = vi.fn().mockResolvedValue(glossaryState)
    const progress = {
      requestId: "req-retrans",
      entryId: "entry-1",
      language: "zh-CN",
      completedBatches: 1,
      totalBatches: 1,
      translation: {
        entryId: "entry-1",
        language: "zh-CN",
        title: "标题",
        description: null,
        content: "<p>新译文</p>",
        readabilityContent: null,
      },
    } as const
    const retranslateResult = {
      translation: progress.translation,
      matchedBatches: 1,
      mode: "batches" as const,
    }
    const retranslateEntryMatches = vi.fn(
      async (_input: unknown, onProgress?: (event: typeof progress) => void) => {
        onProgress?.(progress)
        return retranslateResult
      },
    )
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      getTranslationGlossary,
      upsertTranslationGlossaryEntry,
      deleteTranslationGlossaryEntry,
      resetTranslationGlossaryPresets,
      retranslateEntryMatches,
    })

    // Non-local proxied requests without auth must be rejected with 403.
    const proxiedHeaders = { "X-Forwarded-For": "192.0.2.1" }
    for (const [method, path, body] of [
      ["GET", "/api/translation/glossary", undefined],
      ["PUT", "/api/translation/glossary", { source: "cookie", target: "Cookie", scope: "global" }],
      ["DELETE", "/api/translation/glossary/builtin%3Acookie", undefined],
      ["POST", "/api/translation/glossary/reset-presets", undefined],
      [
        "POST",
        "/api/entries/entry-1/translation/retranslate-matches",
        { language: "zh-CN", target: "content", matchTerm: "cookie" },
      ],
    ] as const) {
      const denied = await fetch(baseUrl + path, {
        method,
        headers: proxiedHeaders,
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      expect(denied.status, `${method} ${path}`).toBe(403)
      expect(await denied.json()).toEqual({ error: "REMOTE_AUTH_REQUIRED_FOR_TRANSLATION" })
    }
    expect(getTranslationGlossary).not.toHaveBeenCalled()
    expect(retranslateEntryMatches).not.toHaveBeenCalled()

    // Direct loopback requests succeed and forward arguments/progress.
    expect((await fetch(baseUrl + "/api/translation/glossary")).status).toBe(200)
    expect(getTranslationGlossary).toHaveBeenCalledOnce()

    const upsertBody = { source: "cookie", target: "Cookie", scope: "global" }
    const upserted = await fetch(baseUrl + "/api/translation/glossary", {
      method: "PUT",
      body: JSON.stringify(upsertBody),
    })
    expect(upserted.status).toBe(200)
    expect(upsertTranslationGlossaryEntry).toHaveBeenCalledWith(upsertBody)

    const deleted = await fetch(baseUrl + "/api/translation/glossary/builtin%3Acookie", {
      method: "DELETE",
    })
    expect(deleted.status).toBe(200)
    expect(deleteTranslationGlossaryEntry).toHaveBeenCalledWith("builtin:cookie")

    const reset = await fetch(baseUrl + "/api/translation/glossary/reset-presets", {
      method: "POST",
    })
    expect(reset.status).toBe(200)
    expect(resetTranslationGlossaryPresets).toHaveBeenCalledOnce()

    const retranslated = await fetch(
      baseUrl + "/api/entries/entry-1/translation/retranslate-matches",
      {
        method: "POST",
        body: JSON.stringify({
          language: "zh-CN",
          target: "content",
          matchTerm: "cookie",
          selectedParagraphText: "Set a cookie.",
          requestId: "req-retrans",
        }),
      },
    )
    expect(retranslated.status).toBe(200)
    expect(await retranslated.json()).toEqual({ data: retranslateResult })
    expect(retranslateEntryMatches).toHaveBeenCalledWith(
      {
        entryId: "entry-1",
        language: "zh-CN",
        target: "content",
        matchTerm: "cookie",
        selectedParagraphText: "Set a cookie.",
        requestId: "req-retrans",
      },
      expect.any(Function),
    )
    expect(broadcast).toHaveBeenCalledWith("translation.progress", progress)

    // Authenticated proxied requests also succeed.
    vi.stubEnv("SUHUI_AUTH_TOKEN", "static-test-token")
    const authed = await fetch(baseUrl + "/api/entries/entry-1/translation/retranslate-matches", {
      method: "POST",
      headers: { ...proxiedHeaders, Authorization: "Bearer static-test-token" },
      body: JSON.stringify({ language: "zh-CN", target: "content", matchTerm: "cookie" }),
    })
    expect(authed.status).toBe(200)
  })

  it("returns structured 400 errors for invalid glossary and retranslate-matches inputs", async () => {
    const { baseUrl } = await RemoteServerManager.start(listen)
    const cases = [
      ["PUT", "/api/translation/glossary", { source: "", target: "x", scope: "global" }],
      ["PUT", "/api/translation/glossary", { source: "ok", target: "x", scope: "category" }],
      [
        "POST",
        "/api/entries/entry/translation/retranslate-matches",
        { language: "zh-CN", target: "content" },
      ],
      [
        "POST",
        "/api/entries/entry/translation/retranslate-matches",
        { language: "bad", target: "content", matchTerm: "cookie" },
      ],
    ] as const
    for (const [method, path, body] of cases) {
      const response = await fetch(baseUrl + path, { method, body: JSON.stringify(body) })
      expect(response.status, `${method} ${path}`).toBe(400)
      expect(await response.json()).toMatchObject({
        error: { code: "INVALID_TRANSLATION_PAYLOAD", message: expect.any(String) },
      })
    }
  })

  it("routes Vocab, Dictionary, and X REST endpoints matching iOS SuhuiAPIClient contracts", async () => {
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)

    const sampleItem = {
      id: "v1",
      lang: "en",
      term: "flywheel",
      lemma: "flywheel",
      phonetic: "/ˈflaɪwiːl/",
      dictSummary: "n. 飞轮",
      aiNote: null,
      status: "learning" as const,
      reviewCount: 1,
      reviewState: {
        stability: 3,
        difficulty: 5,
        intervalDays: 3,
        lapses: 0,
        lastRating: "good" as const,
      },
      dueAt: 264200000,
      lastReviewedAt: 5000,
      createdAt: 1,
      updatedAt: 5000,
      deletedAt: null,
      contexts: [],
    }
    const sampleContext = {
      id: "c1",
      vocabId: "v1",
      entryId: "e1",
      source: "rss" as const,
      sentence: "Spin the flywheel.",
      translation: null,
      quote: "flywheel",
      prefix: "Spin the ",
      suffix: ".",
      startOffset: 9,
      endOffset: 17,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
      articleId: "e1",
      articleTitle: "Flywheel",
      articleUrl: "https://example.test/flywheel",
      feedId: "f1",
      feedTitle: "Example",
      feedUrl: "https://example.test/rss",
    }
    const sampleExplanation = {
      term: "ship it",
      lang: "en",
      contextMeaning: "立即发布",
      slangOrNuance: "硅谷常用语",
      grammarNotes: null,
      examples: ["Let's ship it."],
      rawMarkdown: "### 语境释义\n立即发布",
    }
    const samplePack = {
      lang: "en",
      name: "English Core (ECDICT)",
      state: "installed" as const,
      installed: true,
      filePath: "/tmp/en.sqlite",
      fileSizeBytes: 1234,
      entryCount: 100,
      version: "ecdict-1.0.28-core",
      updatedAt: 10,
      downloadProgress: null,
      error: null,
      description: "ECDICT",
      source: "https://example.test/ecdict.csv",
      license: "MIT",
      estimatedSizeBytes: 18000000,
      lemmaCount: 50,
      progress: null,
    }
    const sampleXStatus = {
      connected: true,
      status: "connected" as const,
      state: "connected" as const,
      userId: "42",
      userHandle: "suhui",
      userName: "Suhui",
      userAvatar: null,
      updatedAt: 20,
      lastError: null,
      rateLimitResetAt: null,
      retryAfter: null,
    }
    const sampleReply = {
      id: "r1",
      entryId: "e-1",
      parentId: null,
      authorName: "A",
      authorHandle: "a",
      authorAvatar: null,
      contentHtml: "<p>hi</p>",
      media: [],
      publishedAt: 1,
      likeCount: 2,
      replyCount: 0,
      fetchedAt: 3,
    }

    const listVocab = vi.fn().mockResolvedValue({
      items: [sampleItem],
      total: 1,
      offset: 0,
      limit: 20,
      hasMore: false,
      nextCursor: null,
    })
    const getVocab = vi.fn(async (id: string) => (id === "v1" ? sampleItem : null))
    const saveVocabWord = vi.fn().mockResolvedValue({
      item: sampleItem,
      context: sampleContext,
      created: true,
    })
    const addVocabContext = vi.fn().mockResolvedValue(sampleContext)
    const updateVocab = vi.fn().mockResolvedValue({ ...sampleItem, status: "mastered" as const })
    const deleteVocab = vi.fn().mockResolvedValue(true)
    const listActiveVocabForEcho = vi.fn().mockResolvedValue([
      {
        id: "v1",
        lang: "en",
        term: "flywheel",
        lemma: "flywheel",
        phonetic: "/ˈflaɪwiːl/",
        dictSummary: "n. 飞轮",
        aiNote: null,
        status: "learning" as const,
        contexts: [],
      },
    ])
    const listDueVocab = vi.fn().mockResolvedValue([{ ...sampleItem, schedulePreview: {} as any }])
    const reviewVocab = vi.fn().mockResolvedValue({
      item: sampleItem,
      schedule: {
        status: "learning" as const,
        reviewCount: 1,
        lapses: 0,
        stability: 3,
        difficulty: 5,
        intervalDays: 3,
        dueAt: 264200000,
        lastReviewedAt: 5000,
        retrievability: 0.9,
      },
      schedulePreview: {} as any,
    })
    const explainVocabInContext = vi.fn().mockResolvedValue({
      explanation: sampleExplanation,
      savedItem: sampleItem,
    })
    const exportVocab = vi.fn().mockResolvedValue({
      filename: "suhui-vocab-en-2026-12-19.tsv",
      mimeType: "text/tab-separated-values; charset=utf-8",
      content: "flywheel\t/ˈflaɪwiːl/\tn. 飞轮",
      itemCount: 1,
    })
    const listDictionaryPacks = vi.fn().mockReturnValue([samplePack])
    const downloadDictionaryPack = vi.fn().mockResolvedValue(samplePack)
    const removeDictionaryPack = vi.fn().mockReturnValue(true)
    const lookupDictionaryWord = vi.fn().mockResolvedValue({
      entry: {
        word: "flywheel",
        lemma: "flywheel",
        lang: "en",
        phonetic: "/ˈflaɪwiːl/",
        pos: "n.",
        translation: "n. 飞轮",
        definition: "a heavy wheel",
        collins: 2,
        oxford: false,
        tag: null,
        frq: 5000,
        exchange: null,
      },
      normalizedTerm: "flywheel",
      lemma: "flywheel",
      existingItem: sampleItem,
    })
    const getXStatus = vi.fn().mockReturnValue(sampleXStatus)
    const saveXSession = vi.fn().mockResolvedValue(sampleXStatus)
    const clearXSession = vi.fn().mockReturnValue({
      ...sampleXStatus,
      connected: false,
      status: "disconnected" as const,
      state: "disconnected" as const,
      userHandle: null,
    })
    const listXLists = vi.fn().mockResolvedValue([
      {
        id: "99",
        name: "Tech",
        description: null,
        memberCount: 10,
        subscriberCount: 5,
        isPrivate: false,
        ownerHandle: "suhui",
        ownerName: "Suhui",
        bannerUrl: null,
        sourceUrl: "x://list/99" as const,
        webUrl: "https://x.com/i/lists/99" as const,
      },
    ])
    const getXCachedReplies = vi.fn().mockResolvedValue([sampleReply])
    const fetchXEntryReplies = vi.fn().mockResolvedValue([sampleReply])
    const fetchXEntryArticle = vi.fn().mockResolvedValue({
      entryId: "e-1",
      articleId: "art-1",
      articleState: "full" as const,
      title: "Hydrated X Article",
      description: "Excerpt",
      content: '<article class="x-tweet x-article-tweet"></article>',
      media: [{ url: "https://pbs.twimg.com/media/cover.jpg", type: "photo" as const }],
    })
    const unfollowXUser = vi.fn().mockResolvedValue({
      ok: true,
      userId: "44196397",
      screenName: "karpathy",
      name: "Andrej Karpathy",
      alreadyUnfollowed: false,
    })
    const broadcast = vi.spyOn(RemoteServerManager, "broadcast")

    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      listVocab,
      getVocab,
      saveVocabWord,
      addVocabContext,
      updateVocab,
      deleteVocab,
      listActiveVocabForEcho,
      listDueVocab,
      reviewVocab,
      explainVocabInContext,
      exportVocab,
      listDictionaryPacks,
      downloadDictionaryPack,
      removeDictionaryPack,
      lookupDictionaryWord,
      getXStatus,
      saveXSession,
      clearXSession,
      listXLists,
      getXCachedReplies,
      fetchXEntryReplies,
      fetchXEntryArticle,
      unfollowXUser,
    })

    // Vocab routes
    const listRes = await fetch(
      `${baseUrl}/api/vocab?lang=en&status=learning&sourceType=x&query=fly&limit=20&offset=0&includeDeleted=false`,
    )
    expect(listRes.status).toBe(200)
    expect(await listRes.json()).toMatchObject({ data: { items: [{ id: "v1" }], total: 1 } })
    expect(listVocab).toHaveBeenCalledWith({
      lang: "en",
      status: "learning",
      sourceType: "x",
      query: "fly",
      limit: 20,
      offset: 0,
      includeDeleted: false,
    })

    const saveRes = await fetch(`${baseUrl}/api/vocab`, {
      method: "POST",
      body: JSON.stringify({ lang: "en", term: "flywheel", lemma: "flywheel" }),
    })
    expect(saveRes.status).toBe(200)
    expect(await saveRes.json()).toMatchObject({ data: { item: { id: "v1" }, created: true } })
    expect(broadcast).toHaveBeenCalledWith("vocab.updated", { vocabId: "v1" })

    expect((await fetch(`${baseUrl}/api/vocab/v1`)).status).toBe(200)
    const missingVocab = await fetch(`${baseUrl}/api/vocab/does-not-exist`)
    expect(missingVocab.status).toBe(404)
    expect(await missingVocab.json()).toMatchObject({ error: { code: "VOCAB_NOT_FOUND" } })

    const patchRes = await fetch(`${baseUrl}/api/vocab/v1`, {
      method: "PATCH",
      body: JSON.stringify({ dictSummary: null, status: "mastered" }),
    })
    expect(patchRes.status).toBe(200)
    expect(await patchRes.json()).toMatchObject({ data: { id: "v1", status: "mastered" } })
    expect(updateVocab).toHaveBeenCalledWith("v1", { dictSummary: null, status: "mastered" })

    const ctxRes = await fetch(`${baseUrl}/api/vocab/v1/contexts`, {
      method: "POST",
      body: JSON.stringify({
        vocabId: "v1",
        entryId: "e1",
        source: "rss",
        sentence: "Spin the flywheel.",
        quote: "flywheel",
      }),
    })
    expect(ctxRes.status).toBe(200)
    expect(await ctxRes.json()).toMatchObject({ data: { id: "c1", vocabId: "v1" } })

    const dueRes = await fetch(`${baseUrl}/api/vocab/due?lang=en&limit=10&now=5000&includeNew=true`)
    expect(dueRes.status).toBe(200)
    expect(listDueVocab).toHaveBeenCalledWith({
      lang: "en",
      limit: 10,
      now: 5000,
      includeNew: true,
    })

    const echoRes = await fetch(`${baseUrl}/api/vocab/echo?lang=en`)
    expect(echoRes.status).toBe(200)
    expect(listActiveVocabForEcho).toHaveBeenCalledWith("en")

    const reviewRes = await fetch(`${baseUrl}/api/vocab/v1/review`, {
      method: "POST",
      body: JSON.stringify({ rating: "good", now: 5000 }),
    })
    expect(reviewRes.status).toBe(200)
    expect(await reviewRes.json()).toMatchObject({ data: { item: { id: "v1", reviewCount: 1 } } })
    expect(reviewVocab).toHaveBeenCalledWith("v1", "good", { now: 5000 })

    // AI explain returns both flat AiContextExplanation fields (for iOS) and { explanation, savedItem }
    const explainRes = await fetch(`${baseUrl}/api/vocab/ai-explain`, {
      method: "POST",
      body: JSON.stringify({
        term: "ship it",
        sentence: "Let's ship it.",
        lang: "en",
        targetLanguage: "zh-CN",
      }),
    })
    expect(explainRes.status).toBe(200)
    expect(await explainRes.json()).toEqual({
      data: {
        ...sampleExplanation,
        explanation: sampleExplanation,
        savedItem: sampleItem,
      },
    })

    const exportJsonRes = await fetch(`${baseUrl}/api/vocab/export?format=anki-tsv&lang=en`)
    expect(exportJsonRes.status).toBe(200)
    expect(await exportJsonRes.json()).toMatchObject({
      data: { filename: "suhui-vocab-en-2026-12-19.tsv", itemCount: 1 },
    })

    const exportDownloadRes = await fetch(
      `${baseUrl}/api/vocab/export?format=anki-tsv&lang=en&download=1`,
    )
    expect(exportDownloadRes.status).toBe(200)
    expect(exportDownloadRes.headers.get("content-disposition")).toContain(
      'filename="suhui-vocab-en-2026-12-19.tsv"',
    )
    expect(await exportDownloadRes.text()).toBe("flywheel\t/ˈflaɪwiːl/\tn. 飞轮")

    const deleteVocabRes = await fetch(`${baseUrl}/api/vocab/v1`, { method: "DELETE" })
    expect(deleteVocabRes.status).toBe(200)
    expect(await deleteVocabRes.json()).toEqual({ ok: true, deleted: true })

    // Dictionary routes
    const packsRes = await fetch(`${baseUrl}/api/dictionary/packs`)
    expect(packsRes.status).toBe(200)
    expect(await packsRes.json()).toMatchObject({ data: [{ lang: "en", installed: true }] })

    const dlRes = await fetch(`${baseUrl}/api/dictionary/packs/en/download`, {
      method: "POST",
      body: JSON.stringify({ filterCore: true, urlOverride: "http://169.254.169.254/ssrf" }),
    })
    expect(dlRes.status).toBe(200)
    // urlOverride must NEVER be forwarded from remote HTTP requests
    expect(downloadDictionaryPack).toHaveBeenCalledWith("en", { filterCore: true })

    const lookupRes = await fetch(`${baseUrl}/api/dictionary/lookup?term=flywheels&lang=en`)
    expect(lookupRes.status).toBe(200)
    expect(lookupDictionaryWord).toHaveBeenCalledWith("flywheels", "en")

    const removePackRes = await fetch(`${baseUrl}/api/dictionary/packs/en`, { method: "DELETE" })
    expect(removePackRes.status).toBe(200)
    expect(await removePackRes.json()).toEqual({ ok: true, removed: true })

    // X routes
    const xStatusRes = await fetch(`${baseUrl}/api/x/status`)
    expect(xStatusRes.status).toBe(200)
    expect(xStatusRes.headers.get("cache-control")).toBe("no-store")
    const xStatusBody = await xStatusRes.json()
    expect(xStatusBody).toEqual({ data: sampleXStatus })
    expect(JSON.stringify(xStatusBody)).not.toContain("authToken")
    expect(JSON.stringify(xStatusBody)).not.toContain("ct0")

    const putSessionRes = await fetch(`${baseUrl}/api/x/session`, {
      method: "PUT",
      body: JSON.stringify({ authToken: "tok", ct0: "csrf" }),
    })
    expect(putSessionRes.status).toBe(200)
    expect(saveXSession).toHaveBeenCalledWith({ authToken: "tok", ct0: "csrf" })

    const listsRes = await fetch(`${baseUrl}/api/x/lists`)
    expect(listsRes.status).toBe(200)
    expect(await listsRes.json()).toMatchObject({ data: [{ id: "99", sourceUrl: "x://list/99" }] })

    const cachedRepliesRes = await fetch(`${baseUrl}/api/x/entries/e-1/replies?orderBy=likes`)
    expect(cachedRepliesRes.status).toBe(200)
    expect(getXCachedReplies).toHaveBeenCalledWith("e-1", { orderBy: "likes" })

    const fetchRepliesRes = await fetch(`${baseUrl}/api/x/entries/e-1/replies`, {
      method: "POST",
      body: JSON.stringify({ force: true }),
    })
    expect(fetchRepliesRes.status).toBe(200)
    expect(fetchXEntryReplies).toHaveBeenCalledWith("e-1", { forceRefresh: true })

    const fetchArticleRes = await fetch(`${baseUrl}/api/x/entries/e-1/article`, {
      method: "POST",
      body: JSON.stringify({ forceRefresh: true }),
    })
    expect(fetchArticleRes.status).toBe(200)
    expect(fetchArticleRes.headers.get("cache-control")).toBe("no-store")
    expect(await fetchArticleRes.json()).toMatchObject({
      data: {
        entryId: "e-1",
        articleId: "art-1",
        articleState: "full",
        title: "Hydrated X Article",
      },
    })
    expect(fetchXEntryArticle).toHaveBeenCalledWith("e-1", { forceRefresh: true })

    const quoteRes = await fetch(`${baseUrl}/api/x/entries/e-1/article`, {
      method: "POST",
      body: JSON.stringify({ target: "quote" }),
    })
    expect(quoteRes.status).toBe(200)
    expect(fetchXEntryArticle).toHaveBeenLastCalledWith("e-1", { target: "quote" })

    const invalidTarget = await fetch(`${baseUrl}/api/x/entries/e-1/article`, {
      method: "POST",
      body: JSON.stringify({ target: "other" }),
    })
    expect(invalidTarget.status).toBe(400)
    expect(await invalidTarget.json()).toEqual({
      error: { code: "INVALID_X_ARTICLE_PAYLOAD", message: "target must be main or quote" },
    })
    expect(fetchXEntryArticle).toHaveBeenCalledTimes(2)

    const unfollowRes = await fetch(`${baseUrl}/api/x/unfollow`, {
      method: "POST",
      body: JSON.stringify({ screenName: "karpathy" }),
    })
    expect(unfollowRes.status).toBe(200)
    expect(unfollowRes.headers.get("cache-control")).toBe("no-store")
    expect(await unfollowRes.json()).toEqual({
      data: {
        ok: true,
        userId: "44196397",
        screenName: "karpathy",
        name: "Andrej Karpathy",
        alreadyUnfollowed: false,
      },
    })
    expect(unfollowXUser).toHaveBeenCalledWith({ screenName: "karpathy" })

    const delSessionRes = await fetch(`${baseUrl}/api/x/session`, { method: "DELETE" })
    expect(delSessionRes.status).toBe(200)
    expect(await delSessionRes.json()).toMatchObject({ ok: true, data: { connected: false } })
  })

  it("relays vocabulary updates to the desktop runtime", () => {
    const broadcast = vi.spyOn(getMainRuntime(), "broadcastRemoteEvent")
    RemoteServerManager.broadcast("vocab.updated", { vocabId: "v1" })
    expect(broadcast).toHaveBeenCalledExactlyOnceWith("vocab.updated", { vocabId: "v1" })
  })

  it("routes X account selection, deletion and scoped session operations without accepting malformed IDs", async () => {
    const snapshot = {
      primaryAccountId: "222",
      accounts: [
        {
          accountId: "222",
          isPrimary: true,
          userId: "222",
          userHandle: "bob",
          userName: "Bob",
          userAvatar: null,
          connected: true,
          status: "connected",
          state: "connected",
          lastError: null,
          updatedAt: 1760000000000,
          rateLimitResetAt: null,
          retryAfter: null,
        },
      ],
    }
    const empty = { primaryAccountId: null, accounts: [] }
    const listXAccounts = vi.fn().mockReturnValue(snapshot)
    const setPrimaryXAccount = vi.fn().mockResolvedValue(snapshot)
    const removeXAccount = vi.fn().mockReturnValue(empty)
    const getXStatus = vi.fn().mockReturnValue(snapshot.accounts[0])
    const listXLists = vi.fn().mockResolvedValue([])
    const clearXSession = vi.fn().mockReturnValue({ connected: false })
    const saveXSession = vi.fn().mockResolvedValue(snapshot.accounts[0])
    const blockResult = {
      ok: true,
      userId: "999",
      screenName: "alice_dev",
      name: "Alice",
      removedEntryIds: ["entry-1"],
      preservedEntryCount: 2,
    }
    const blockXUser = vi.fn().mockResolvedValue(blockResult)
    const unfollowXUser = vi.fn().mockResolvedValue({
      ok: true,
      userId: "999",
      screenName: "alice",
      name: "Alice",
      alreadyUnfollowed: false,
    })
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      listXAccounts,
      setPrimaryXAccount,
      removeXAccount,
      getXStatus,
      listXLists,
      clearXSession,
      saveXSession,
      unfollowXUser,
      blockXUser,
    })
    const call = (path: string, method = "GET", body?: unknown) =>
      fetch(`${baseUrl}/api/x/${path}`, { method, body: JSON.stringify(body) })
    const res = await call("accounts")
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({ data: snapshot })
    for (const accountId of [null, "", "invalid/id", 123, ["222"]]) {
      const invalid = await call("accounts/primary", "POST", { accountId })
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toMatchObject({ error: { code: "INVALID_X_ACCOUNT_PAYLOAD" } })
    }
    expect(setPrimaryXAccount).not.toHaveBeenCalled()
    expect((await call("accounts/a%2Fb", "DELETE")).status).toBe(400)
    expect(removeXAccount).not.toHaveBeenCalled()
    expect(await (await call("accounts/primary", "POST", { accountId: " BOB " })).json()).toEqual({
      data: snapshot,
    })
    expect(setPrimaryXAccount).toHaveBeenCalledWith("bob")
    expect((await call("status?accountId=222")).status).toBe(200)
    expect(getXStatus).toHaveBeenCalledWith("222")
    expect((await call("lists?accountId=222")).status).toBe(200)
    expect(listXLists).toHaveBeenCalledWith({ accountId: "222" })
    const input = { authToken: "test_auth", ct0: "test_csrf", accountId: "222", setPrimary: true }
    expect((await call("session", "PUT", input)).status).toBe(200)
    expect(saveXSession).toHaveBeenCalledWith(input)
    expect((await call("session", "PUT", { ...input, setPrimary: "true" })).status).toBe(400)
    expect((await call("unfollow", "POST", { userId: "999", accountId: "bad/id" })).status).toBe(
      400,
    )
    expect(unfollowXUser).not.toHaveBeenCalled()
    expect((await call("unfollow", "POST", { userId: "999", accountId: "222" })).status).toBe(200)
    expect(unfollowXUser).toHaveBeenCalledWith({ userId: "999", accountId: "222" })
    for (const body of [
      [],
      {},
      { accountId: "bad/id", userId: "999" },
      { screenName: ["alice_dev"] },
    ]) {
      const invalid = await call("block", "POST", body)
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toMatchObject({ error: { code: "INVALID_X_BLOCK_PAYLOAD" } })
    }
    expect(blockXUser).not.toHaveBeenCalled()
    const blocked = await call("block", "POST", { screenName: " alice_dev ", accountId: "222" })
    expect(blocked.status).toBe(200)
    expect(blocked.headers.get("cache-control")).toBe("no-store")
    expect(await blocked.json()).toEqual({ data: blockResult })
    expect(blockXUser).toHaveBeenCalledWith({ screenName: "alice_dev", accountId: "222" })
    for (const query of ["accountId=", "accountId=222&accountId=111", "accountId=%2F"]) {
      expect((await call(`session?${query}`, "DELETE")).status).toBe(400)
    }
    expect(clearXSession).not.toHaveBeenCalled()
    expect((await call("session?accountId=222", "DELETE")).status).toBe(200)
    expect(clearXSession).toHaveBeenCalledWith("222")
    expect(await (await call("accounts/222", "DELETE")).json()).toEqual({ ok: true, data: empty })
    expect(removeXAccount).toHaveBeenCalledWith("222")
  })

  it("limits direct LAN access to X read/fetch routes and vocabulary AI explain", async () => {
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)
    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      listXAccounts: vi.fn().mockReturnValue({ accounts: [], primaryAccountId: null }),
      getXStatus: vi.fn().mockReturnValue({ connected: true }),
      listXLists: vi.fn().mockResolvedValue([]),
      getXCachedReplies: vi.fn().mockResolvedValue([]),
      fetchXEntryReplies: vi.fn().mockResolvedValue([]),
      fetchXEntryArticle: vi.fn().mockResolvedValue({ entryId: "e1" }),
      explainVocabInContext: vi.fn().mockResolvedValue({ explanation: {}, savedItem: null }),
    })
    const status = (method: string, path: string, headers: Record<string, string> = {}) =>
      new Promise((resolve, reject) => {
        const req = request(
          baseUrl + path,
          {
            method,
            headers: { Host: "macbook.local:41595", ...headers },
          },
          (res) => {
            res.resume()
            resolve(res.statusCode)
          },
        )
        req.on("error", reject)
        if (path === "/api/vocab/ai-explain") {
          req.write(JSON.stringify({ term: "test", sentence: "This is a test." }))
        } else if (path === "/api/sync/batch-content") {
          req.write(JSON.stringify({ entryIds: ["e1"], translationLanguage: "ja" }))
        }
        req.end()
      })

    for (const [method, path] of [
      ["GET", "/api/x/accounts"],
      ["GET", "/api/x/status"],
      ["GET", "/api/x/lists"],
      ["GET", "/api/x/entries/e1/replies"],
      ["POST", "/api/x/entries/e1/replies"],
      ["POST", "/api/x/entries/e1/article"],
      ["POST", "/api/vocab/ai-explain"],
    ] as const) {
      expect(await status(method, path), path).toBe(200)
      expect(await status(method, path, { Host: "non-local.example.test" }), path).toBe(403)
      expect(await status(method, path, { "X-Forwarded-For": "192.168.1.42" }), path).toBe(403)
      if (method === "POST") {
        expect(await status(method, path, { Origin: "https://evil.example" }), path).toBe(403)
      }
    }
    for (const [method, path] of [
      ["POST", "/api/x/accounts/primary"],
      ["DELETE", "/api/x/accounts/222"],
      ["PUT", "/api/x/session"],
      ["DELETE", "/api/x/session"],
      ["POST", "/api/x/unfollow"],
      ["POST", "/api/x/block"],
      ["POST", "/api/x/status"],
      ["GET", "/api/x/entries/e1/article"],
      ["GET", "/api/x"],
      ["GET", "/api/x/unknown"],
      ["GET", "/api/translation/config"],
      ["GET", "/api/entries/e1/translation"],
      ["POST", "/api/entries/e1/translation/retranslate-matches"],
      ["POST", "/api/sync/batch-content"],
      ["POST", "/api/dictionary/packs/en/download"],
      ["DELETE", "/api/dictionary/packs/en"],
      ["GET", "/pair"],
      ["POST", "/api/auth/pair/create"],
    ] as const) {
      expect(await status(method, path), path).toBe(403)
      expect(await status(method, path, { "X-Forwarded-For": "192.168.1.42" }), path).toBe(403)
    }
  })

  it("enforces auth or direct local loopback guards on AI explain, X, and dictionary pack mutations", async () => {
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)

    const explainVocabInContext = vi.fn().mockResolvedValue({
      explanation: {
        term: "test",
        lang: "en",
        contextMeaning: "测试",
        slangOrNuance: null,
        grammarNotes: null,
        examples: [],
        rawMarkdown: "测试",
      },
      savedItem: null,
    })
    const getXStatus = vi.fn().mockReturnValue({
      connected: false,
      status: "disconnected" as const,
      state: "disconnected" as const,
      userId: null,
      userHandle: null,
      userName: null,
      userAvatar: null,
      updatedAt: null,
      lastError: null,
      rateLimitResetAt: null,
      retryAfter: null,
    })
    const saveXSession = vi.fn()
    const clearXSession = vi.fn()
    const listXLists = vi.fn()
    const getXCachedReplies = vi.fn()
    const fetchXEntryReplies = vi.fn()
    const fetchXEntryArticle = vi.fn()
    const unfollowXUser = vi.fn()
    const downloadDictionaryPack = vi.fn().mockResolvedValue({ lang: "en", installed: true })
    const removeDictionaryPack = vi.fn().mockReturnValue(true)

    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      explainVocabInContext,
      getXStatus,
      saveXSession,
      clearXSession,
      listXLists,
      getXCachedReplies,
      fetchXEntryReplies,
      fetchXEntryArticle,
      unfollowXUser,
      downloadDictionaryPack,
      removeDictionaryPack,
    })

    const proxiedHeaders = { "X-Forwarded-For": "192.0.2.1" }
    const guardedCalls: Array<[string, string, unknown?, string?]> = [
      [
        "POST",
        "/api/vocab/ai-explain",
        { term: "test", sentence: "This is a test." },
        "REMOTE_AUTH_REQUIRED_FOR_AI_EXPLAIN",
      ],
      ["GET", "/api/x/status", undefined, "REMOTE_AUTH_REQUIRED_FOR_X"],
      ["PUT", "/api/x/session", { authToken: "a", ct0: "b" }, "REMOTE_AUTH_REQUIRED_FOR_X"],
      ["DELETE", "/api/x/session", undefined, "REMOTE_AUTH_REQUIRED_FOR_X"],
      ["GET", "/api/x/lists", undefined, "REMOTE_AUTH_REQUIRED_FOR_X"],
      ["GET", "/api/x/entries/e1/replies", undefined, "REMOTE_AUTH_REQUIRED_FOR_X"],
      ["POST", "/api/x/entries/e1/replies", { force: true }, "REMOTE_AUTH_REQUIRED_FOR_X"],
      ["POST", "/api/x/entries/e1/article", { forceRefresh: true }, "REMOTE_AUTH_REQUIRED_FOR_X"],
      ["POST", "/api/x/unfollow", { screenName: "karpathy" }, "REMOTE_AUTH_REQUIRED_FOR_X"],
      ["POST", "/api/x/block", { screenName: "karpathy" }, "REMOTE_AUTH_REQUIRED_FOR_X"],
      [
        "POST",
        "/api/dictionary/packs/en/download",
        undefined,
        "REMOTE_AUTH_REQUIRED_FOR_DICTIONARY_MANAGE",
      ],
      [
        "DELETE",
        "/api/dictionary/packs/en",
        undefined,
        "REMOTE_AUTH_REQUIRED_FOR_DICTIONARY_MANAGE",
      ],
    ]

    for (const [method, path, body, expectedCode] of guardedCalls) {
      const proxied = await fetch(baseUrl + path, {
        method,
        headers: proxiedHeaders,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      expect(proxied.status, `${method} ${path}`).toBe(403)
      expect(await proxied.json(), `${method} ${path}`).toMatchObject({
        error: { code: expectedCode },
      })
    }

    // Cross-origin local POST to X session / AI explain must also be blocked when auth is off
    const crossOrigin = await fetch(`${baseUrl}/api/vocab/ai-explain`, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      body: JSON.stringify({ term: "test", sentence: "This is a test." }),
    })
    expect(crossOrigin.status).toBe(403)

    expect(explainVocabInContext).not.toHaveBeenCalled()
    expect(getXStatus).not.toHaveBeenCalled()
    expect(saveXSession).not.toHaveBeenCalled()
    expect(clearXSession).not.toHaveBeenCalled()
    expect(listXLists).not.toHaveBeenCalled()
    expect(getXCachedReplies).not.toHaveBeenCalled()
    expect(fetchXEntryReplies).not.toHaveBeenCalled()
    expect(fetchXEntryArticle).not.toHaveBeenCalled()
    expect(unfollowXUser).not.toHaveBeenCalled()
    expect(downloadDictionaryPack).not.toHaveBeenCalled()
    expect(removeDictionaryPack).not.toHaveBeenCalled()

    // With Bearer auth enabled, missing token gets 401 and valid Bearer token passes even through proxy
    vi.stubEnv("SUHUI_AUTH_TOKEN", "static-test-token")
    const unauth = await fetch(`${baseUrl}/api/x/status`)
    expect(unauth.status).toBe(401)
    expect(await unauth.json()).toEqual({ error: "REMOTE_AUTH_REQUIRED" })

    const authHeaders = { ...proxiedHeaders, Authorization: "Bearer static-test-token" }
    expect((await fetch(`${baseUrl}/api/x/status`, { headers: authHeaders })).status).toBe(200)
    expect(
      (
        await fetch(`${baseUrl}/api/vocab/ai-explain`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ term: "test", sentence: "This is a test." }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${baseUrl}/api/dictionary/packs/en/download`, {
          method: "POST",
          headers: authHeaders,
        })
      ).status,
    ).toBe(200)
  })

  it("maps Vocab/X errors without leaking secrets or sending 401 for upstream X account states", async () => {
    vi.stubEnv("SUHUI_PASSWORD", undefined)
    vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)

    const { baseUrl } = await RemoteServerManager.start({
      ...listen,
      explainVocabInContext: vi
        .fn()
        .mockRejectedValueOnce(new VocabAiExplainConfigError("AI not configured"))
        .mockRejectedValueOnce(new VocabAiExplainResponseError("Invalid AI JSON")),
      saveXSession: vi
        .fn()
        .mockRejectedValue(
          new Error("Invalid auth_token=supersecret1234567890 ct0=csrfsecret987654321"),
        ),
      listXLists: vi
        .fn()
        .mockRejectedValueOnce(new XAuthExpiredError("X 登录态已失效"))
        .mockRejectedValueOnce(new XVerificationRequiredError("需要验证"))
        .mockRejectedValueOnce(
          new XRateLimitedError("限流", { retryAfterMs: 60_000, resetAt: 1_700_000_000 }),
        ),
      fetchXEntryReplies: vi.fn().mockRejectedValue(new Error("Entry not found: missing-id")),
      fetchXEntryArticle: vi
        .fn()
        .mockRejectedValueOnce(
          new XClientError("X_ARTICLE_NOT_FOUND", "未找到该推文对应的 X 长文内容"),
        ),
      blockXUser: vi
        .fn()
        .mockRejectedValueOnce(
          new XPollThrottledError("操作过于频繁，请稍后再试", 1_760_000_003_000, 3000),
        ),
      unfollowXUser: vi
        .fn()
        .mockRejectedValueOnce(
          new XPollThrottledError("操作过于频繁，请稍后再试", 1_700_000_003, 3000),
        ),
    })

    // Validation 400s
    expect((await fetch(`${baseUrl}/api/vocab?status=bad`)).status).toBe(400)
    expect(
      (await fetch(`${baseUrl}/api/vocab`, { method: "POST", body: JSON.stringify({}) })).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${baseUrl}/api/vocab/v1/review`, {
          method: "POST",
          body: JSON.stringify({ rating: "invalid" }),
        })
      ).status,
    ).toBe(400)
    expect((await fetch(`${baseUrl}/api/dictionary/lookup`)).status).toBe(400)
    expect(
      (await fetch(`${baseUrl}/api/x/session`, { method: "PUT", body: JSON.stringify({}) })).status,
    ).toBe(400)
    expect((await fetch(`${baseUrl}/api/x/entries/e1/replies?orderBy=bad`)).status).toBe(400)
    expect(
      (
        await fetch(`${baseUrl}/api/x/entries/e1/article`, {
          method: "POST",
          body: JSON.stringify({ forceRefresh: "yes" }),
        })
      ).status,
    ).toBe(400)
    expect(
      (await fetch(`${baseUrl}/api/x/unfollow`, { method: "POST", body: JSON.stringify({}) }))
        .status,
    ).toBe(400)
    expect(
      (
        await fetch(`${baseUrl}/api/x/unfollow`, {
          method: "POST",
          body: JSON.stringify({ screenName: ["a", "b"] }),
        })
      ).status,
    ).toBe(400)

    // AI explain errors
    const unconfigured = await fetch(`${baseUrl}/api/vocab/ai-explain`, {
      method: "POST",
      body: JSON.stringify({ term: "ship it", sentence: "Ship it now." }),
    })
    expect(unconfigured.status).toBe(400)
    expect(await unconfigured.json()).toMatchObject({ error: { code: "AI_PROVIDER_UNCONFIGURED" } })

    const badAi = await fetch(`${baseUrl}/api/vocab/ai-explain`, {
      method: "POST",
      body: JSON.stringify({ term: "ship it", sentence: "Ship it now." }),
    })
    expect(badAi.status).toBe(502)
    expect(await badAi.json()).toMatchObject({ error: { code: "AI_EXPLAIN_FAILED" } })

    // X session error redacts secrets
    const leaked = await fetch(`${baseUrl}/api/x/session`, {
      method: "PUT",
      body: JSON.stringify({
        authToken: "supersecret1234567890",
        ct0: "csrfsecret987654321",
      }),
    })
    expect(leaked.status).toBe(400)
    const leakedText = await leaked.text()
    expect(leakedText).not.toContain("supersecret1234567890")
    expect(leakedText).not.toContain("csrfsecret987654321")

    // Upstream X errors NEVER return 401 (which logs iOS out of Suhui server) or 403
    const expired = await fetch(`${baseUrl}/api/x/lists`)
    expect(expired.status).toBe(412)
    expect(await expired.json()).toMatchObject({ error: { code: "X_AUTH_EXPIRED" } })

    const verification = await fetch(`${baseUrl}/api/x/lists`)
    expect(verification.status).toBe(423)
    expect(await verification.json()).toMatchObject({ error: { code: "X_VERIFICATION_REQUIRED" } })

    const rateLimited = await fetch(`${baseUrl}/api/x/lists`)
    expect(rateLimited.status).toBe(429)
    expect(await rateLimited.json()).toMatchObject({
      error: { code: "X_RATE_LIMITED", retryAfter: 1_700_000_000 },
    })

    const missingEntry = await fetch(`${baseUrl}/api/x/entries/missing-id/replies`, {
      method: "POST",
    })
    expect(missingEntry.status).toBe(404)
    expect(await missingEntry.json()).toMatchObject({ error: { code: "ENTRY_NOT_FOUND" } })

    const missingArticle = await fetch(`${baseUrl}/api/x/entries/e-no-article/article`, {
      method: "POST",
    })
    expect(missingArticle.status).toBe(404)
    expect(await missingArticle.json()).toMatchObject({
      error: { code: "X_ARTICLE_NOT_FOUND" },
    })

    const throttledBlock = await fetch(`${baseUrl}/api/x/block`, {
      method: "POST",
      body: JSON.stringify({ screenName: "alice_dev" }),
    })
    expect(throttledBlock.status).toBe(429)
    expect(await throttledBlock.json()).toMatchObject({
      error: { code: "X_POLL_THROTTLED", retryAfter: 1_760_000_003_000 },
    })
    const throttledUnfollow = await fetch(`${baseUrl}/api/x/unfollow`, {
      method: "POST",
      body: JSON.stringify({ screenName: "karpathy" }),
    })
    expect(throttledUnfollow.status).toBe(429)
    expect(await throttledUnfollow.json()).toMatchObject({
      error: { code: "X_POLL_THROTTLED", retryAfter: 1_700_000_003 },
    })
  })
})
