import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { IncomingMessage } from "node:http"
import { Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { createNodeRuntime } from "../runtime/node-runtime"
import { resetMainRuntime, setMainRuntime } from "../runtime/registry"
import { remoteAuthService } from "./auth"

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "suhui-remote-auth-"))
  setMainRuntime(createNodeRuntime({ dataDir, logsDir: join(dataDir, "logs") }))
  vi.stubEnv("SUHUI_AUTH_TOKEN", undefined)
  vi.stubEnv("SUHUI_PASSWORD", undefined)
})

afterEach(() => {
  remoteAuthService.resetVolatileStateForTest()
  resetMainRuntime()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

it("allows requests when no credentials are configured", () => {
  const request = new IncomingMessage(new Socket())

  expect(remoteAuthService.isAuthEnabled()).toBe(false)
  expect(remoteAuthService.authenticateRequest(request)).toEqual({ ok: true, kind: "none" })
  expect(remoteAuthService.getAuthStatus(request)).toEqual({
    required: false,
    passwordLogin: false,
    staticToken: false,
    authenticated: true,
  })
  expect(() => remoteAuthService.loginWithPassword({ password: "secret" })).toThrow(
    expect.objectContaining({
      name: "RemoteAuthError",
      statusCode: 400,
      code: "AUTH_PASSWORD_NOT_CONFIGURED",
    }),
  )
})

it("authenticates only the configured static bearer token", () => {
  vi.stubEnv("SUHUI_AUTH_TOKEN", "  static-secret  ")
  vi.stubEnv("SUHUI_PASSWORD", "  ")
  const request = new IncomingMessage(new Socket())

  expect(remoteAuthService.authenticateRequest(request)).toEqual({ ok: false })
  request.headers.authorization = "bEaReR static-secret"
  expect(remoteAuthService.extractBearerToken(request)).toBe("static-secret")
  expect(remoteAuthService.authenticateRequest(request)).toEqual({ ok: true, kind: "static" })
  expect(remoteAuthService.getAuthStatus(request)).toEqual({
    required: true,
    passwordLogin: false,
    staticToken: true,
    authenticated: true,
  })
  request.headers.authorization = "Bearer wrong-token"
  expect(remoteAuthService.authenticateRequest(request)).toEqual({ ok: false })
  expect(remoteAuthService.logoutByToken("static-secret")).toBe(false)
})

it("persists only the session hash, authenticates after restart, and revokes on logout", () => {
  vi.stubEnv("SUHUI_PASSWORD", "  main-password  ")
  const now = Date.now()
  vi.spyOn(Date, "now").mockReturnValue(now)
  const { token, sessionId, expiresAt } = remoteAuthService.loginWithPassword({
    password: "main-password",
    deviceName: "Laptop",
  })
  expect(token).toMatch(/^shs_[a-f0-9]{64}$/)
  expect(expiresAt).toBe(now + 90 * 24 * 60 * 60 * 1000)

  const configPath = join(dataDir, "config.json")
  const config = readFileSync(configPath, "utf8")
  expect(config).not.toContain(token)
  expect(JSON.parse(config)).toEqual({
    remoteAuthSessions: [
      {
        id: sessionId,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        label: "Laptop",
        createdAt: now,
        expiresAt,
        lastUsedAt: now,
      },
    ],
  })

  const restarted = createNodeRuntime({ dataDir, logsDir: join(dataDir, "logs") })
  setMainRuntime(restarted)
  const touchInterval = 5 * 60 * 1000
  expect(remoteAuthService.authenticateToken(token, now + touchInterval)).toEqual({
    ok: true,
    kind: "session",
    sessionId,
  })
  expect(readFileSync(configPath, "utf8")).toBe(config)
  remoteAuthService.authenticateToken(token, now + touchInterval + 1)
  expect(JSON.parse(readFileSync(configPath, "utf8")).remoteAuthSessions[0].lastUsedAt).toBe(
    now + touchInterval + 1,
  )
  expect(remoteAuthService.authenticateToken(token, expiresAt)).toEqual({ ok: false })
  expect(remoteAuthService.logoutByToken(token)).toBe(true)
  expect(remoteAuthService.authenticateToken(token)).toEqual({ ok: false })
  expect(remoteAuthService.logoutByToken(token)).toBe(false)
})

it("retains the 32 most recently used sessions", () => {
  vi.stubEnv("SUHUI_PASSWORD", "main-password")
  const now = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  const input = { password: "main-password" }
  const first = remoteAuthService.loginWithPassword(input)
  clock.mockReturnValue(now + 1)
  const oldest = remoteAuthService.loginWithPassword(input)
  clock.mockReturnValue(now + 2)
  for (let i = 0; i < 30; i++) remoteAuthService.loginWithPassword(input)

  clock.mockReturnValue(now + 6 * 60 * 1000)
  expect(remoteAuthService.authenticateToken(first.token).ok).toBe(true)
  const newest = remoteAuthService.loginWithPassword(input)

  const config = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"))
  expect(config.remoteAuthSessions).toHaveLength(32)
  expect(remoteAuthService.authenticateToken(first.token).ok).toBe(true)
  expect(remoteAuthService.authenticateToken(newest.token).ok).toBe(true)
  expect(remoteAuthService.authenticateToken(oldest.token)).toEqual({ ok: false })
})

it("rate-limits a client for 60 seconds after its tenth failed login", () => {
  vi.stubEnv("SUHUI_PASSWORD", "main-password")
  const now = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  const clientKey = "192.0.2.1"
  const login = { password: "main-password", clientKey }
  for (let i = 0; i < 10; i++) {
    clock.mockReturnValue(now + i * 1000)
    expect(() => remoteAuthService.loginWithPassword({ password: "wrong", clientKey })).toThrow(
      expect.objectContaining({ statusCode: 401, code: "AUTH_INVALID_CREDENTIALS" }),
    )
  }

  clock.mockReturnValue(now + 68_999)
  expect(() => remoteAuthService.loginWithPassword(login)).toThrow(
    expect.objectContaining({ statusCode: 429, code: "AUTH_RATE_LIMITED" }),
  )
  expect(remoteAuthService.loginWithPassword({ ...login, clientKey: "192.0.2.2" }).token).toMatch(
    /^shs_/,
  )
  clock.mockReturnValue(now + 69_000)
  expect(remoteAuthService.loginWithPassword(login).token).toMatch(/^shs_/)
})

it("accepts each SSE ticket once and rejects expired tickets", () => {
  const now = Date.now()
  const first = remoteAuthService.issueSseTicket("session-id", now)
  expect(first.expiresAt).toBe(now + 60_000)
  expect(remoteAuthService.consumeSseTicket(first.ticket, first.expiresAt - 1)).toEqual({
    ok: true,
    sessionId: "session-id",
  })
  expect(remoteAuthService.consumeSseTicket(first.ticket, first.expiresAt - 1)).toEqual({
    ok: false,
  })

  const second = remoteAuthService.issueSseTicket(undefined, now)
  expect(remoteAuthService.consumeSseTicket(second.ticket, second.expiresAt)).toEqual({ ok: false })
})

it("evicts the oldest outstanding SSE ticket at capacity", () => {
  const now = Date.now()
  const first = remoteAuthService.issueSseTicket(undefined, now)
  for (let i = 0; i < 255; i++) remoteAuthService.issueSseTicket(undefined, now)
  const last = remoteAuthService.issueSseTicket(undefined, now)

  expect(remoteAuthService.consumeSseTicket(first.ticket, now)).toEqual({ ok: false })
  expect(remoteAuthService.consumeSseTicket(last.ticket, now)).toEqual({ ok: true })
})

it.each(["SUHUI_AUTH_TOKEN", "SUHUI_PASSWORD"] as const)(
  "exchanges a pairing code for a 90-day session with %s",
  (credential) => {
    vi.stubEnv(credential, "secret")
    const now = Date.now()
    const { code, expiresAt } = remoteAuthService.issuePairingCode(now)
    expect(code).toMatch(/^shp_[a-f0-9]{48}$/)
    expect(expiresAt).toBe(now + 120_000)

    const claimed = remoteAuthService.claimPairingCode({ code, deviceName: "iPhone" }, now)
    expect(claimed).toEqual({
      token: expect.stringMatching(/^shs_[a-f0-9]{64}$/),
      sessionId: expect.any(String),
      expiresAt: now + 90 * 24 * 60 * 60 * 1000,
    })
    expect(remoteAuthService.authenticateToken(claimed.token!, now)).toEqual({
      ok: true,
      kind: "session",
      sessionId: claimed.sessionId,
    })
    const config = readFileSync(join(dataDir, "config.json"), "utf8")
    expect(config).not.toContain(claimed.token)
    expect(JSON.parse(config).remoteAuthSessions).toMatchObject([
      { label: "iPhone", tokenHash: createHash("sha256").update(claimed.token!).digest("hex") },
    ])
    expect(() => remoteAuthService.claimPairingCode({ code }, now)).toThrow(
      expect.objectContaining({ statusCode: 401, code: "AUTH_INVALID_PAIRING_CODE" }),
    )
  },
)

it("consumes a pairing code without persisting a session when auth is disabled", () => {
  const { code } = remoteAuthService.issuePairingCode()
  expect(remoteAuthService.claimPairingCode({ code })).toEqual({
    token: null,
    sessionId: null,
    expiresAt: null,
  })
  expect(() => remoteAuthService.claimPairingCode({ code })).toThrow(
    expect.objectContaining({ statusCode: 401, code: "AUTH_INVALID_PAIRING_CODE" }),
  )
})

it("rejects expired pairing codes and evicts the oldest at capacity", () => {
  const now = Date.now()
  const expired = remoteAuthService.issuePairingCode(now)
  expect(() => remoteAuthService.claimPairingCode(expired, expired.expiresAt)).toThrow(
    expect.objectContaining({ statusCode: 401, code: "AUTH_INVALID_PAIRING_CODE" }),
  )
  const oldest = remoteAuthService.issuePairingCode(now)
  for (let i = 0; i < 31; i++) remoteAuthService.issuePairingCode(now)
  const newest = remoteAuthService.issuePairingCode(now)
  expect(() => remoteAuthService.claimPairingCode(oldest, now)).toThrow(
    expect.objectContaining({ statusCode: 401, code: "AUTH_INVALID_PAIRING_CODE" }),
  )
  expect(remoteAuthService.claimPairingCode(newest, now).token).toBeNull()
})

it("shares the client rate limit between password and pairing attempts", () => {
  vi.stubEnv("SUHUI_PASSWORD", "main-password")
  const now = Date.now()
  vi.spyOn(Date, "now").mockReturnValue(now)
  const clientKey = "192.0.2.1"
  const { code } = remoteAuthService.issuePairingCode(now)
  for (let i = 0; i < 10; i++) {
    expect(() => remoteAuthService.claimPairingCode({ code: "wrong", clientKey }, now)).toThrow(
      expect.objectContaining({ statusCode: 401, code: "AUTH_INVALID_PAIRING_CODE" }),
    )
  }
  const limited = expect.objectContaining({ statusCode: 429, code: "AUTH_RATE_LIMITED" })
  expect(() => remoteAuthService.claimPairingCode({ code, clientKey }, now)).toThrow(limited)
  expect(() =>
    remoteAuthService.loginWithPassword({ password: "main-password", clientKey }),
  ).toThrow(limited)
  expect(remoteAuthService.claimPairingCode({ code, clientKey }, now + 60_000).token).toMatch(
    /^shs_/,
  )
})
