import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import type { IncomingMessage } from "node:http"

import { getMainRuntime, hasMainRuntime } from "../runtime/registry"
import { store } from "../lib/store"

const SESSION_TTL = 90 * 24 * 60 * 60 * 1000
const MAX_SESSIONS = 32
const SESSION_TOUCH_INTERVAL = 5 * 60 * 1000
const SSE_TICKET_TTL = 60 * 1000
const MAX_SSE_TICKETS = 256
const PAIRING_CODE_TTL = 120 * 1000
const MAX_PAIRING_CODES = 32
const LOGIN_WINDOW = 60 * 1000
const MAX_LOGIN_FAILURES = 10

export function getStaticToken(): string | undefined {
  const env = process.env.SUHUI_AUTH_TOKEN?.trim()
  if (env) return env
  if (!hasMainRuntime()) return
  const config = store.get("replicaSyncConfig")
  if (!config?.encryptedHubToken || (config.role !== "hub" && config.role !== "replica")) return
  const runtime = getMainRuntime()
  if (!runtime.isSecretEncryptionAvailable()) return
  try {
    return runtime.decryptSecret(config.encryptedHubToken).trim() || undefined
  } catch {
    runtime.logger.error("[sync] 无法解密同步令牌，请重新设置")
    return
  }
}

function getPassword(): string | undefined {
  return process.env.SUHUI_PASSWORD?.trim() || undefined
}

function safeEqualSecret(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest(),
  )
}

export class RemoteAuthError extends Error {
  constructor(
    readonly statusCode: 400 | 401 | 429,
    readonly code:
      | "AUTH_PASSWORD_NOT_CONFIGURED"
      | "AUTH_INVALID_CREDENTIALS"
      | "AUTH_INVALID_PAIRING_CODE"
      | "AUTH_RATE_LIMITED",
    message: string,
  ) {
    super(message)
    this.name = "RemoteAuthError"
  }
}

class RemoteAuthManager {
  private readonly loginFailures = new Map<string, { count: number; expiresAt: number }>()
  private readonly sseTickets = new Map<string, { expiresAt: number; sessionId?: string }>()
  private readonly pairingCodes = new Map<string, number>()

  isAuthEnabled(): boolean {
    return this.isPasswordLoginEnabled() || this.isStaticTokenEnabled()
  }

  isPasswordLoginEnabled(): boolean {
    return getPassword() !== undefined
  }

  isStaticTokenEnabled(): boolean {
    if (process.env.SUHUI_AUTH_TOKEN?.trim()) return true
    if (!hasMainRuntime()) return false
    const config = store.get("replicaSyncConfig")
    // A configured but unreadable key must never open the server to anonymous requests.
    return !!config?.encryptedHubToken && (config.role === "hub" || config.role === "replica")
  }

  getAuthStatus(request: IncomingMessage): {
    required: boolean
    passwordLogin: boolean
    staticToken: boolean
    authenticated: boolean
  } {
    const passwordLogin = this.isPasswordLoginEnabled()
    const staticToken = this.isStaticTokenEnabled()
    return {
      required: passwordLogin || staticToken,
      passwordLogin,
      staticToken,
      authenticated: this.authenticateRequest(request).ok,
    }
  }

  extractBearerToken(request: IncomingMessage): string | null {
    return request.headers.authorization?.trim().match(/^Bearer +(\S+)$/i)?.[1] ?? null
  }

  authenticateToken(
    token: string,
    now = Date.now(),
  ): { ok: true; kind: "static" | "session"; sessionId?: string } | { ok: false } {
    const staticToken = getStaticToken()
    if (staticToken && safeEqualSecret(token, staticToken)) return { ok: true, kind: "static" }

    const tokenHash = createHash("sha256").update(token).digest("hex")
    const sessions = store.get("remoteAuthSessions") ?? []
    const session = sessions.find(
      (session) => session.expiresAt > now && safeEqualSecret(tokenHash, session.tokenHash),
    )
    if (!session) return { ok: false }

    if (now - session.lastUsedAt > SESSION_TOUCH_INTERVAL) {
      store.set(
        "remoteAuthSessions",
        sessions.map((item) => (item === session ? { ...item, lastUsedAt: now } : item)),
      )
    }
    return { ok: true, kind: "session", sessionId: session.id }
  }

  authenticateRequest(
    request: IncomingMessage,
  ): { ok: true; kind: "none" | "static" | "session"; sessionId?: string } | { ok: false } {
    if (!this.isAuthEnabled()) return { ok: true, kind: "none" }

    const token = this.extractBearerToken(request)
    return token === null ? { ok: false } : this.authenticateToken(token)
  }

  loginWithPassword({
    password,
    deviceName,
    clientKey = "",
  }: {
    password: string
    deviceName?: string
    clientKey?: string
  }): { token: string; sessionId: string; expiresAt: number } {
    const configuredPassword = getPassword()
    if (!configuredPassword) {
      throw new RemoteAuthError(
        400,
        "AUTH_PASSWORD_NOT_CONFIGURED",
        "Password login is not configured",
      )
    }

    const now = Date.now()
    this.checkLoginRateLimit(clientKey, now)
    if (!safeEqualSecret(password, configuredPassword)) {
      this.recordLoginFailure(clientKey, now)
      throw new RemoteAuthError(401, "AUTH_INVALID_CREDENTIALS", "Invalid password")
    }

    const session = this.issueSession(deviceName, now)
    this.loginFailures.delete(clientKey)
    return session
  }

  issuePairingCode(now = Date.now()): { code: string; expiresAt: number } {
    const code = `shp_${randomBytes(24).toString("hex")}`
    const expiresAt = now + PAIRING_CODE_TTL
    this.pairingCodes.set(code, expiresAt)
    if (this.pairingCodes.size > MAX_PAIRING_CODES) {
      this.pairingCodes.delete(this.pairingCodes.keys().next().value!)
    }
    return { code, expiresAt }
  }

  claimPairingCode(
    { code, deviceName, clientKey = "" }: { code: string; deviceName?: string; clientKey?: string },
    now = Date.now(),
  ): { token: string | null; sessionId: string | null; expiresAt: number | null } {
    this.checkLoginRateLimit(clientKey, now)
    for (const [issuedCode, expiresAt] of this.pairingCodes) {
      if (expiresAt > now && safeEqualSecret(code, issuedCode)) {
        this.pairingCodes.delete(issuedCode)
        this.loginFailures.delete(clientKey)
        return this.isAuthEnabled()
          ? this.issueSession(deviceName, now)
          : { token: null, sessionId: null, expiresAt: null }
      }
    }
    this.recordLoginFailure(clientKey, now)
    throw new RemoteAuthError(401, "AUTH_INVALID_PAIRING_CODE", "Invalid or expired pairing code")
  }

  private checkLoginRateLimit(clientKey: string, now: number): void {
    for (const [key, failures] of this.loginFailures) {
      if (failures.expiresAt <= now) this.loginFailures.delete(key)
    }
    const failures = this.loginFailures.get(clientKey)
    if (failures && failures.count >= MAX_LOGIN_FAILURES) {
      throw new RemoteAuthError(
        429,
        "AUTH_RATE_LIMITED",
        "Too many login attempts. Try again in 60 seconds",
      )
    }
  }

  private recordLoginFailure(clientKey: string, now: number): void {
    const failures = this.loginFailures.get(clientKey)
    const count = (failures?.count ?? 0) + 1
    const expiresAt =
      failures && count < MAX_LOGIN_FAILURES ? failures.expiresAt : now + LOGIN_WINDOW
    this.loginFailures.set(clientKey, { count, expiresAt })
  }

  private issueSession(deviceName: string | undefined, now: number) {
    const token = `shs_${randomBytes(32).toString("hex")}`
    const sessionId = randomUUID()
    const expiresAt = now + SESSION_TTL
    const session = {
      id: sessionId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      label: deviceName?.trim() || "Remote device",
      createdAt: now,
      expiresAt,
      lastUsedAt: now,
    }
    const sessions = (store.get("remoteAuthSessions") ?? []).filter((item) => item.expiresAt > now)
    sessions.unshift(session)
    sessions.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    store.set("remoteAuthSessions", sessions.slice(0, MAX_SESSIONS))
    return { token, sessionId, expiresAt }
  }

  logoutByToken(token: string): boolean {
    return this.logoutByTokenWithSession(token).revoked
  }

  logoutByTokenWithSession(token: string): { revoked: boolean; sessionId?: string } {
    const staticToken = getStaticToken()
    if (staticToken && safeEqualSecret(token, staticToken)) return { revoked: false }

    const tokenHash = createHash("sha256").update(token).digest("hex")
    const sessions = store.get("remoteAuthSessions") ?? []
    const session = sessions.find((session) => safeEqualSecret(tokenHash, session.tokenHash))
    if (!session) return { revoked: false }

    store.set(
      "remoteAuthSessions",
      sessions.filter((item) => item.id !== session.id),
    )
    for (const [ticket, { sessionId }] of this.sseTickets) {
      if (sessionId === session.id) this.sseTickets.delete(ticket)
    }
    return { revoked: true, sessionId: session.id }
  }

  issueSseTicket(sessionId?: string, now = Date.now()): { ticket: string; expiresAt: number } {
    const ticket = randomBytes(32).toString("hex")
    const expiresAt = now + SSE_TICKET_TTL
    this.sseTickets.set(ticket, { expiresAt, sessionId })
    if (this.sseTickets.size > MAX_SSE_TICKETS) {
      this.sseTickets.delete(this.sseTickets.keys().next().value!)
    }
    return { ticket, expiresAt }
  }

  consumeSseTicket(
    ticket: string,
    now = Date.now(),
  ): { ok: true; sessionId?: string } | { ok: false } {
    const entry = this.sseTickets.get(ticket)
    this.sseTickets.delete(ticket)
    return entry && now < entry.expiresAt ? { ok: true, sessionId: entry.sessionId } : { ok: false }
  }

  clearVolatileState(): void {
    this.loginFailures.clear()
    this.sseTickets.clear()
    this.pairingCodes.clear()
  }

  resetVolatileStateForTest(): void {
    this.clearVolatileState()
  }
}

export const remoteAuthService = new RemoteAuthManager()
