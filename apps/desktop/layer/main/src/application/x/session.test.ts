import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { isLocalSecretCipher } from "~/runtime/local-secret"
import { createNodeRuntime } from "~/runtime/node-runtime"
import type { MainRuntime } from "~/runtime/types"

import {
  createXSessionStore,
  parseXCookieInput,
  redactXSecrets,
  X_SESSION_STORE_KEY,
} from "./session"
import { XAuthExpiredError } from "./types"

describe("X encrypted session store", () => {
  let dataDir: string
  let nowMs: number

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "suhui-x-session-"))
    nowMs = 1_760_000_000_000
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  it("encrypts auth_token and ct0 on disk without plaintext leakage and survives restart", () => {
    const authToken = "a1b2c3d4e5f60718293a4b5c6d7e8f9011223344"
    const ct0 = "ffeeddccbbaa99887766554433221100deadbeef"

    const runtime1 = createNodeRuntime({ dataDir })
    const store1 = createXSessionStore({ getRuntime: () => runtime1, now: () => nowMs })

    expect(store1.getStatus()).toEqual({
      connected: false,
      status: "disconnected",
      userId: null,
      userHandle: null,
      userName: null,
      userAvatar: null,
      updatedAt: null,
      lastError: null,
      rateLimitResetAt: null,
    })
    expect(store1.getSession()).toBeNull()

    const savedStatus = store1.saveSession({
      authToken,
      ct0,
      userHandle: "@SuhuiReader",
      userName: "Suhui Reader",
    })

    expect(savedStatus).toEqual({
      connected: true,
      status: "connected",
      userId: null,
      userHandle: "SuhuiReader",
      userName: "Suhui Reader",
      userAvatar: null,
      updatedAt: nowMs,
      lastError: null,
      rateLimitResetAt: null,
    })
    // Public status view must never carry token fields.
    expect(JSON.stringify(savedStatus)).not.toContain(authToken)
    expect(JSON.stringify(savedStatus)).not.toContain(ct0)

    // Verify raw persisted config file on disk never contains plaintext credentials.
    const rawConfig = readFileSync(join(dataDir, "config.json"), "utf8")
    expect(rawConfig).not.toContain(authToken)
    expect(rawConfig).not.toContain(ct0)

    const parsedConfig = JSON.parse(rawConfig) as Record<string, Record<string, unknown>>
    const persisted = parsedConfig[X_SESSION_STORE_KEY]!
    expect(isLocalSecretCipher(String(persisted.encryptedAuthToken))).toBe(true)
    expect(isLocalSecretCipher(String(persisted.encryptedCt0))).toBe(true)
    expect(persisted).not.toHaveProperty("authToken")
    expect(persisted).not.toHaveProperty("ct0")

    // Reopen from a brand new runtime instance (simulating restart / server handoff).
    const runtime2 = createNodeRuntime({ dataDir })
    const store2 = createXSessionStore({ getRuntime: () => runtime2, now: () => nowMs })
    const decrypted = store2.getSession()
    expect(decrypted).toMatchObject({
      authToken,
      ct0,
      userHandle: "SuhuiReader",
      userName: "Suhui Reader",
      status: "connected",
    })

    store2.clearSession()
    expect(store2.getSession()).toBeNull()
    expect(store2.getStatus().status).toBe("disconnected")
  })

  it("parses manual Cookie header, multiline, and JSON fallback inputs safely", () => {
    const runtime = createNodeRuntime({ dataDir })
    const store = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })

    const parsed = parseXCookieInput(
      "Cookie: guest_id=v1%3A123; auth_token=tok_secret_123; ct0=csrf_secret_456; twid=u%3D998877",
    )
    expect(parsed).toEqual({
      authToken: "tok_secret_123",
      ct0: "csrf_secret_456",
      userId: "998877",
    })

    const status = store.saveFromCookieHeader(
      JSON.stringify({ auth_token: "tok_json_111", ct0: "csrf_json_222", twid: "u=555" }),
    )
    expect(status.connected).toBe(true)
    expect(status.userId).toBe("555")
    expect(store.getSession()).toMatchObject({
      authToken: "tok_json_111",
      ct0: "csrf_json_222",
      userId: "555",
    })

    expect(() => parseXCookieInput("guest_id=123")).toThrow(/auth_token/)
    expect(() => store.saveSession({ authToken: "bad\r\ninjected", ct0: "valid_ct0" })).toThrow(
      /非法字符/,
    )
  })

  it("redacts secrets in status errors and auto-clears rate limit after cooldown expires", () => {
    const runtime = createNodeRuntime({ dataDir })
    const store = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })

    store.saveSession({ authToken: "my_super_secret_auth", ct0: "my_super_secret_ct0" })

    const resetAt = nowMs + 60_000
    const limited = store.markStatus("rate_limited", {
      lastError:
        "HTTP 429 Cookie: auth_token=my_super_secret_auth; ct0=my_super_secret_ct0 Bearer AAAAA1234567890",
      rateLimitResetAt: resetAt,
      secretsToRedact: { authToken: "my_super_secret_auth", ct0: "my_super_secret_ct0" },
    })

    expect(limited?.status).toBe("rate_limited")
    expect(limited?.rateLimitResetAt).toBe(resetAt)
    expect(limited?.lastError).not.toContain("my_super_secret_auth")
    expect(limited?.lastError).not.toContain("my_super_secret_ct0")
    expect(limited?.lastError).not.toContain("AAAAA1234567890")

    // Advance past rateLimitResetAt -> effective status recovers automatically.
    nowMs = resetAt + 1
    expect(store.getStatus()).toMatchObject({
      connected: true,
      status: "connected",
      rateLimitResetAt: null,
      lastError: null,
    })

    expect(
      redactXSecrets("auth_token=abc123; ct0=xyz789 x-csrf-token: xyz789", {
        authToken: "abc123",
        ct0: "xyz789",
      }),
    ).not.toMatch(/abc123|xyz789/)
  })

  it("fails explicitly on tampered ciphertext and marks session expired without silent fallback", () => {
    const runtime1 = createNodeRuntime({ dataDir, secretKey: "key-one" })
    const store1 = createXSessionStore({ getRuntime: () => runtime1, now: () => nowMs })
    store1.saveSession({ authToken: "tok_123456", ct0: "ct0_123456" })

    // Reading with a different encryption key simulates tampered / unreadable secret material.
    const runtime2 = createNodeRuntime({ dataDir, secretKey: "key-two" })
    const store2 = createXSessionStore({ getRuntime: () => runtime2, now: () => nowMs })

    expect(() => store2.getSession()).toThrow(XAuthExpiredError)
    expect(store2.getStatus()).toMatchObject({
      connected: false,
      status: "expired",
    })
  })

  it("refuses saving credentials when runtime secret encryption is unavailable", () => {
    const runtime = createNodeRuntime({ dataDir })
    const unsafeRuntime: MainRuntime = {
      ...runtime,
      isSecretEncryptionAvailable: () => false,
    }
    const store = createXSessionStore({ getRuntime: () => unsafeRuntime, now: () => nowMs })

    expect(() => store.saveSession({ authToken: "tok_abc", ct0: "ct0_def" })).toThrow(/加密/)
  })

  it("clears stale profile metadata when switching to a different X account", () => {
    const runtime = createNodeRuntime({ dataDir })
    const store = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })

    store.saveSession({
      authToken: "tok_account_a",
      ct0: "ct0_account_a",
      userId: "111",
      userHandle: "alice",
      userName: "Alice",
      userAvatar: "https://pbs.twimg.com/alice.jpg",
    })

    // Re-logging in with a different userId without profile fields must not inherit Alice's handle/avatar.
    const switched = store.saveSession({
      authToken: "tok_account_b",
      ct0: "ct0_account_b",
      userId: "222",
    })
    expect(switched).toMatchObject({
      connected: true,
      userId: "222",
      userHandle: null,
      userName: null,
      userAvatar: null,
    })
  })
})
