import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  entriesTable,
  entryNotesTable,
  feedsTable,
  subscriptionsTable,
} from "@suhui/database/schemas/index"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { DBManager } from "~/manager/db"

import { startSuhuiServer, type RunningSuhuiServer } from "./server"

let dataDir: string
let server: RunningSuhuiServer | undefined

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "suhui-server-"))
  vi.stubEnv("DB_TYPE", "sqlite")
  vi.stubEnv("DB_CONN", undefined)
})

afterEach(async () => {
  try {
    await server?.stop()
  } finally {
    server = undefined
    vi.unstubAllEnvs()
    await rm(dataDir, { recursive: true, force: true })
  }
})

const options = { host: "127.0.0.1", port: 0, refreshIntervalMs: 0 }

async function getJson(baseUrl: string, pathname: string) {
  const response = await fetch(baseUrl + pathname)
  expect(response.status, pathname).toBe(200)
  expect(response.headers.get("content-type"), pathname).toContain("application/json")
  return response.json()
}

it("serves the reader API, rejects a locked directory, and preserves SQLite after restart", async () => {
  server = await startSuhuiServer({ ...options, dataDir })
  const { status, dialect } = server
  const { baseUrl } = status
  const lockPath = join(dataDir, ".suhui-server.lock")
  const dbPath = join(dataDir, "suhui.db")

  expect(dialect).toBe("sqlite")
  expect(status.port).toBeGreaterThan(0)
  expect(existsSync(lockPath)).toBe(true)
  expect(await getJson(baseUrl, "/health")).toEqual({ ok: true })
  expect(await getJson(baseUrl, "/status")).toEqual(status)
  expect(await getJson(baseUrl, "/api/capabilities")).toMatchObject({
    data: { desktopHosted: false, pdfExport: false },
  })
  expect(await getJson(baseUrl, "/api/cluster/status")).toMatchObject({
    data: { role: "standalone", hubEpoch: 0, seq: 0, failoverEnabled: false },
  })
  expect(await getJson(baseUrl, "/api/bootstrap")).toMatchObject({
    data: { subscriptions: [], feeds: [], unread: [], collections: [] },
  })
  expect(await getJson(baseUrl, "/api/unread")).toEqual({ data: [] })

  await expect(startSuhuiServer({ ...options, dataDir })).rejects.toThrow(
    `Data directory is in use: ${dataDir} (mode server, PID ${process.pid})`,
  )
  await server.triggerRefresh()
  expect(await readFile(join(dataDir, "logs/refresh.log"), "utf8")).toContain(
    "batch.no_subscriptions",
  )
  await Promise.all([server.stop(), server.stop()])
  expect(existsSync(lockPath)).toBe(false)
  await expect(fetch(baseUrl + "/health")).rejects.toThrow()
  const database = await readFile(dbPath)
  expect(database.subarray(0, 16).toString()).toBe("SQLite format 3\0")

  const staticWebDir = join(dataDir, "web")
  await mkdir(join(staticWebDir, "assets"), { recursive: true })
  await writeFile(join(staticWebDir, "remote.html"), '<script src="/assets/main.js"></script>')
  await writeFile(join(staticWebDir, "assets/main.js"), 'console.log("Suhui")')
  server = await startSuhuiServer({ ...options, dataDir, staticWebDir })
  expect(await getJson(server.status.baseUrl, "/api/unread")).toEqual({ data: [] })
  const index = await fetch(server.status.baseUrl)
  expect(await index.text()).toContain("/assets/main.js")
  const asset = await fetch(server.status.baseUrl + "/assets/main.js")
  expect(asset.headers.get("content-type")).toContain("text/javascript")
  expect(await asset.text()).toBe('console.log("Suhui")')
  await server.stop()
  expect(await readFile(dbPath)).toEqual(database)
})

it("closes the database and releases the directory when listening fails", async () => {
  const occupied = createServer()
  occupied.listen(0, options.host)
  await once(occupied, "listening")
  try {
    const address = occupied.address()
    if (!address || typeof address === "string") throw new Error("Expected a TCP address")
    await expect(
      startSuhuiServer({ ...options, dataDir, port: address.port }),
    ).rejects.toMatchObject({
      code: "EADDRINUSE",
    })
    expect(existsSync(join(dataDir, ".suhui-server.lock"))).toBe(false)
    server = await startSuhuiServer({ ...options, dataDir })
    expect(await getJson(server.status.baseUrl, "/health")).toEqual({ ok: true })
  } finally {
    occupied.close()
  }
})

it("authenticates reader and SSE requests against a real SQLite server", async () => {
  vi.stubEnv("SUHUI_PASSWORD", "server-test-password")
  vi.stubEnv("SUHUI_AUTH_TOKEN", "server-test-static-token")
  server = await startSuhuiServer({ ...options, dataDir })
  const { baseUrl } = server.status
  expect(server.dialect).toBe("sqlite")

  const db = DBManager.getDB()
  await db.insert(feedsTable).values({ id: "feed", url: "https://example.test/rss" })
  await db.insert(subscriptionsTable).values({
    id: "subscription",
    type: "feed",
    feedId: "feed",
    userId: "local",
    view: 0,
    isPrivate: false,
  })
  await db.insert(entriesTable).values({
    id: "entry",
    guid: "entry",
    feedId: "feed",
    title: "Suhui article",
    read: true,
    content: "<p>Article body</p>",
    publishedAt: 1,
    insertedAt: 2,
  })
  await db.insert(entryNotesTable).values({
    id: "note",
    entryId: "entry",
    content: "My note",
    createdAt: 3,
    updatedAt: 3,
  })

  const unauthorized = await fetch(baseUrl + "/api/bootstrap")
  expect(unauthorized.status).toBe(401)
  expect(unauthorized.headers.get("WWW-Authenticate")).toBe("Bearer")
  expect(await unauthorized.json()).toEqual({ error: "REMOTE_AUTH_REQUIRED" })
  expect(await getJson(baseUrl, "/api/auth/status")).toEqual({
    data: { required: true, passwordLogin: true, staticToken: true, authenticated: false },
  })

  const login = await fetch(baseUrl + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "server-test-password", deviceName: "Reader" }),
  })
  expect(login.status).toBe(200)
  const { data: credentials } = await login.json()
  expect(credentials).toMatchObject({
    token: expect.stringMatching(/^shs_/),
    sessionId: expect.any(String),
    expiresAt: expect.any(Number),
  })
  expect(credentials.expiresAt).toBeGreaterThan(Date.now())
  const headers = { Authorization: `Bearer ${credentials.token}` }
  const sessionJson = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(baseUrl + path, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    expect(response.status, path).toBe(200)
    return response.json()
  }
  expect(await sessionJson("/api/bootstrap")).toMatchObject({
    data: {
      subscriptions: [{ feedId: "feed" }],
      capabilities: {
        auth: "bearer",
        passwordLogin: true,
        search: true,
        translation: true,
        annotationsLibrary: true,
        offlineSync: true,
        feedHistory: true,
      },
    },
  })
  expect(await sessionJson("/api/search?q=Suhui")).toMatchObject({
    data: { items: [{ id: "entry", title: "Suhui article" }] },
  })
  expect(await sessionJson("/api/annotations?kind=note")).toMatchObject({
    data: { items: [{ id: "note", entryId: "entry", content: "My note" }] },
  })
  expect(await sessionJson("/api/sync/delta?since=1")).toMatchObject({
    data: {
      feeds: [{ id: "feed" }],
      entries: [{ id: "entry" }],
      annotations: { notes: [{ id: "note" }] },
    },
  })
  expect(await sessionJson("/api/sync/read-states", "POST", { entryIds: ["entry"] })).toEqual({
    data: {
      states: {
        entry: { read: true, deleted: false, readUpdatedAt: null, readabilityUpdatedAt: null },
      },
    },
  })
  expect(
    await sessionJson("/api/sync/batch-content", "POST", { entryIds: ["entry"] }),
  ).toMatchObject({
    data: { items: [{ id: "entry", content: "<p>Article body</p>", translation: null }] },
  })
  expect(await sessionJson("/api/translation/config")).toMatchObject({
    data: { provider: "deepl", deepl: { hasApiKey: false } },
  })

  const {
    data: { ticket, expiresAt },
  } = await sessionJson("/api/auth/sse-ticket", "POST")
  expect(expiresAt).toBeGreaterThan(Date.now())
  for (const [path, init] of [
    ["/events", { headers }],
    [`/events?ticket=${ticket}`, {}],
  ] as const) {
    const response = await fetch(baseUrl + path, { ...init, signal: AbortSignal.timeout(5000) })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const reader = response.body!.getReader()
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready")
    } finally {
      await reader.cancel()
    }
  }
  const ticketReplay = await fetch(baseUrl + `/events?ticket=${ticket}`)
  expect(ticketReplay.status).toBe(401)
  expect(await ticketReplay.json()).toEqual({ error: "REMOTE_AUTH_REQUIRED" })

  expect(await sessionJson("/api/auth/logout", "POST")).toEqual({ ok: true, revoked: true })
  const revoked = await fetch(baseUrl + "/api/bootstrap", { headers })
  expect(revoked.status).toBe(401)
  expect(await revoked.json()).toEqual({ error: "REMOTE_AUTH_REQUIRED" })
  const staticToken = await fetch(baseUrl + "/api/bootstrap", {
    headers: { Authorization: "Bearer server-test-static-token" },
  })
  expect(staticToken.status).toBe(200)
  expect(await staticToken.json()).toMatchObject({ data: { subscriptions: [{ feedId: "feed" }] } })
})

it("pairs a device over HTTP with a one-time code on a real SQLite server", async () => {
  vi.stubEnv("SUHUI_AUTH_TOKEN", "server-test-static-token")
  vi.stubEnv("SUHUI_PUBLIC_URL", undefined)
  server = await startSuhuiServer({ ...options, dataDir })
  expect(server.dialect).toBe("sqlite")
  const { baseUrl } = server.status
  const post = (path: string, body?: unknown) =>
    fetch(baseUrl + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })

  const created = await post("/api/auth/pair/create", { publicUrl: baseUrl })
  expect(created.status).toBe(200)
  const { data } = await created.json()
  const pair = new URL(data.pairUri)
  expect(pair.protocol).toBe("suhui:")
  expect(pair.hostname).toBe("pair")
  expect(pair.searchParams.get("url")).toBe(baseUrl)
  const code = pair.searchParams.get("code")
  expect(code).toBe(data.code)
  const claim = () => post("/api/auth/pair/claim", { code, deviceName: "iPhone" })
  const claimed = await claim()
  expect(claimed.status).toBe(200)
  const { data: credentials } = await claimed.json()
  expect(credentials.token).toMatch(/^shs_/)
  const bootstrap = await fetch(baseUrl + "/api/bootstrap", {
    headers: { Authorization: `Bearer ${credentials.token}` },
  })
  expect(bootstrap.status).toBe(200)
  expect(await bootstrap.json()).toMatchObject({ data: { subscriptions: [] } })
  const replay = await claim()
  expect(replay.status).toBe(401)
  expect(await replay.json()).toMatchObject({ error: { code: "AUTH_INVALID_PAIRING_CODE" } })
})

it("cold starts the Node bundle and shuts down on SIGTERM with exit code 0", async () => {
  const bundle = fileURLToPath(new URL("../dist/index.mjs", import.meta.url))
  // The explicit process environment must win even if the data directory has a DB config.
  await writeFile(join(dataDir, ".env"), "DB_TYPE=postgres\n")
  const child = spawn(
    process.execPath,
    [
      bundle,
      "--host",
      options.host,
      "--port",
      "0",
      "--data-dir",
      dataDir,
      "--refresh-interval-ms",
      "0",
    ],
    { cwd: dataDir, stdio: ["ignore", "pipe", "pipe"] },
  )
  const exited = once(child, "close")
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk
  })
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk
  })

  try {
    const baseUrl = await vi.waitFor(
      () => {
        const match = stdout.match(/Suhui server listening on (http:\/\/127\.0\.0\.1:\d+)/)
        expect(match?.[1], stdout + stderr).toBeDefined()
        expect(stdout, stdout + stderr).toContain(`Local QR page: ${match![1]!}/pair`)
        return match![1]!
      },
      { timeout: 5000 },
    )
    expect(stdout).toContain("Database: sqlite")
    expect(stdout).toContain("Pair with Suhui iOS (valid for 120s):")
    expect(stdout).toMatch(/[▀▄█]/)
    expect(stdout).toContain(`Local QR page: ${baseUrl}/pair`)
    expect(await getJson(baseUrl, "/health")).toEqual({ ok: true })
    expect(child.kill("SIGTERM")).toBe(true)
    expect(await exited).toEqual([0, null])
    expect(existsSync(join(dataDir, ".suhui-server.lock"))).toBe(false)
    await expect(fetch(baseUrl + "/health")).rejects.toThrow()
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
  }
})
