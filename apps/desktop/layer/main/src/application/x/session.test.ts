import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
  resolveXReadAccountId,
  X_ACCOUNTS_STORE_KEY,
  X_SESSION_STORE_KEY,
} from "./session"
import { XAuthExpiredError, XNotConnectedError } from "./types"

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

  it("migrates legacy ciphertext, mirrors the selected account and promotes in insertion order", () => {
    const runtime = createNodeRuntime({ dataDir })
    const path = join(dataDir, "config.json")
    const config = () => JSON.parse(readFileSync(path, "utf8"))
    const legacy = {
      encryptedAuthToken: runtime.encryptSecret("legacy_secret_auth"),
      encryptedCt0: runtime.encryptSecret("legacy_secret_csrf"),
      userId: "111",
      userHandle: "Alice",
      status: "connected",
      updatedAt: nowMs,
    }
    writeFileSync(path, JSON.stringify({ [X_SESSION_STORE_KEY]: legacy }))
    const migratedRuntime = createNodeRuntime({ dataDir })
    const store = createXSessionStore({ getRuntime: () => migratedRuntime, now: () => nowMs })
    expect(store.getAccountsSnapshot()).toMatchObject({
      primaryAccountId: "111",
      accounts: [{ accountId: "111", isPrimary: true }],
    })
    expect(config()[X_ACCOUNTS_STORE_KEY]).toEqual({
      version: 1,
      primaryAccountId: "111",
      accounts: [{ ...legacy, accountId: "111" }],
    })
    expect(store.getSession(" ALICE ")).toMatchObject({
      authToken: "legacy_secret_auth",
      accountId: "111",
    })
    const second = {
      authToken: "second_secret_auth",
      ct0: "second_secret_csrf",
      userId: "222",
      userHandle: "Bob",
    }
    expect(store.saveAccount({ ...second, accountId: "111" })).toMatchObject({
      accountId: "222",
      isPrimary: false,
      userHandle: "Bob",
    })
    expect(store.getSession("missing")).toBeNull()
    expect(store.getStatus("missing").status).toBe("disconnected")
    expect(store.markStatus("expired", { accountId: "missing" })).toBeNull()
    expect(store.getStatus()).toMatchObject({ userHandle: "Alice", status: "connected" })
    expect(() => store.setPrimaryAccount("missing")).toThrow(XNotConnectedError)
    expect(store.setPrimaryAccount("bob").primaryAccountId).toBe("222")
    expect(config()[X_SESSION_STORE_KEY]).toMatchObject({ userId: "222" })
    expect(config()[X_SESSION_STORE_KEY]).not.toHaveProperty("accountId")
    nowMs += 1000
    store.markStatus("expired", {
      accountId: "222",
      lastError: "failure second_secret_auth second_secret_csrf",
      secretsToRedact: second,
    })
    expect(store.listAccounts().map((a) => [a.accountId, a.status])).toEqual([
      ["111", "connected"],
      ["222", "expired"],
    ])
    expect(store.getAccount("222")?.lastError).toBe("failure [REDACTED] [REDACTED]")
    expect(readFileSync(path, "utf8")).not.toMatch(/(second|legacy)_secret_(auth|csrf)/)
    const reopenedRuntime = createNodeRuntime({ dataDir })
    const reopened = createXSessionStore({ getRuntime: () => reopenedRuntime })
    expect(reopened.getSession()?.authToken).toBe(second.authToken)
    expect(reopened.removeAccount("BOB").primaryAccountId).toBe("111")
    expect(config()[X_SESSION_STORE_KEY]).toEqual(legacy)
    reopened.clearSession("111")
    expect(config()).not.toHaveProperty(X_SESSION_STORE_KEY)
    expect(config()).not.toHaveProperty(X_ACCOUNTS_STORE_KEY)
  })

  it("rotates public reads per store and skips unhealthy accounts regardless of primary", () => {
    const runtime = createNodeRuntime({ dataDir })
    const store = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })
    const other = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })
    for (const userId of ["111", "222", "333"]) {
      store.saveAccount({ userId, authToken: `token_${userId}`, ct0: `csrf_${userId}` })
    }
    store.setPrimaryAccount("333")
    expect(resolveXReadAccountId(store)).toBe("111")
    expect(resolveXReadAccountId(other)).toBe("111")
    expect(resolveXReadAccountId(store)).toBe("222")
    expect(resolveXReadAccountId(store)).toBe("333")

    store.markStatus("rate_limited", { accountId: "222", rateLimitResetAt: nowMs + 60_000 })
    expect(resolveXReadAccountId(store)).toBe("111")
    expect(resolveXReadAccountId(store)).toBe("333")
    expect(resolveXReadAccountId(store)).toBe("111")
    store.markStatus("expired", { accountId: "111" })
    expect(resolveXReadAccountId(store)).toBe("333")
    store.markStatus("verification_required", { accountId: "333" })
    expect(resolveXReadAccountId(store)).toBeUndefined()
    nowMs += 60_000
    expect(resolveXReadAccountId(store)).toBe("222")
  })

  it("upgrades a provisional primary and merges fresh login credentials into an existing secondary", () => {
    const runtime = createNodeRuntime({ dataDir })
    const store = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })
    const credentials = { authToken: "first_auth_token", ct0: "first_csrf_token" }
    const tmp = store.saveAccount(credentials)
    expect(tmp.accountId).toMatch(/^acct_/)
    expect(store.saveAccount(credentials).accountId).toBe(tmp.accountId)
    expect(
      store.reconcileAccountProfile(tmp.accountId, { userId: "111", userHandle: "alice" }),
    ).toMatchObject({ accountId: "111", isPrimary: true })
    expect(store.getAccount(tmp.accountId)).toMatchObject({ accountId: "111", isPrimary: true })
    store.saveAccount({
      authToken: "old_auth_token",
      ct0: "old_csrf_token",
      userId: "222",
      userHandle: "bob",
    })
    store.markStatus("expired", { accountId: "222", lastError: "expired" })
    const fresh = store.saveAccount({ authToken: "new_auth_token", ct0: "new_csrf_token" })
    expect(
      store.reconcileAccountProfile(fresh.accountId, {
        userId: "222",
        userHandle: "BobNew",
        userName: "Bob",
      }),
    ).toMatchObject({
      accountId: "222",
      isPrimary: false,
      userHandle: "BobNew",
      status: "connected",
      lastError: null,
    })
    expect(store.getSession("bobnew")).toMatchObject({
      authToken: "new_auth_token",
      ct0: "new_csrf_token",
    })
    expect(store.getSession()).toMatchObject(credentials)
    expect(store.getAccountsSnapshot().accounts.map((a) => a.accountId)).toEqual(["111", "222"])
    expect(
      store.saveAccount({ ...credentials, userHandle: "BOBNEW", setPrimary: true }),
    ).toMatchObject({ accountId: "222", isPrimary: true })
    expect(store.listAccounts()).toHaveLength(2)
    store.clearSession()
    expect(store.getAccountsSnapshot()).toEqual({ accounts: [], primaryAccountId: null })
  })

  it("expires only the account whose ciphertext cannot be decrypted", () => {
    const runtime = createNodeRuntime({ dataDir })
    const store = createXSessionStore({ getRuntime: () => runtime })
    store.saveAccount({ authToken: "primary_auth", ct0: "primary_csrf", userId: "111" })
    store.saveAccount({ authToken: "secondary_auth", ct0: "secondary_csrf", userId: "222" })
    const other = createNodeRuntime({ dataDir, secretKey: "wrong-secret" })
    const reopened = createXSessionStore({ getRuntime: () => other })
    expect(() => reopened.getSession("222")).toThrow(XAuthExpiredError)
    expect(reopened.getStatus("222").status).toBe("expired")
    expect(reopened.getStatus().status).toBe("connected")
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

  it("keeps distinct offline unnamed cookies separate, reuses same auth_token, and preserves provisional ID aliases after upgrade", () => {
    const runtime = createNodeRuntime({ dataDir })
    const store = createXSessionStore({ getRuntime: () => runtime, now: () => nowMs })

    // Offline save 1 (no userId / handle) -> provisional acct_...
    const acct1 = store.saveAccount({ authToken: "tok_offline_alice", ct0: "ct0_1" })
    expect(acct1.accountId).toMatch(/^acct_/)
    expect(acct1.isPrimary).toBe(true)

    // Re-saving exact same auth_token updates acct1 in place without creating duplicates.
    const acct1Updated = store.saveAccount({ authToken: "tok_offline_alice", ct0: "ct0_1_new" })
    expect(acct1Updated.accountId).toBe(acct1.accountId)
    expect(store.listAccounts()).toHaveLength(1)

    // Offline save 2 with a DIFFERENT auth_token must NOT overwrite acct1.
    const acct2 = store.saveAccount({ authToken: "tok_offline_carol", ct0: "ct0_2" })
    expect(acct2.accountId).not.toBe(acct1.accountId)
    expect(store.listAccounts()).toHaveLength(2)

    // When acct1 later reconciles its verified X profile ("111"), feeds subscribed under
    // provisional `acct1.accountId` keep resolving to account "111" via stored alias!
    const reconciled = store.reconcileAccountProfile(acct1.accountId, {
      userId: "111",
      userHandle: "alice",
      userName: "Alice",
    })
    expect(reconciled).toMatchObject({
      accountId: "111",
      isPrimary: true,
      userId: "111",
      userHandle: "alice",
    })
    expect(store.getAccount(acct1.accountId)).toMatchObject({
      accountId: "111",
      userHandle: "alice",
    })
    expect(store.getSession(acct1.accountId)).toMatchObject({
      accountId: "111",
      authToken: "tok_offline_alice",
      ct0: "ct0_1_new",
    })

    // Survives disk reload across runtime restart
    const runtimeReloaded = createNodeRuntime({ dataDir })
    const storeReloaded = createXSessionStore({
      getRuntime: () => runtimeReloaded,
      now: () => nowMs,
    })
    expect(storeReloaded.getAccount(acct1.accountId)?.accountId).toBe("111")
    expect(storeReloaded.listAccounts().map((a) => a.accountId)).toEqual(["111", acct2.accountId])
  })
})
