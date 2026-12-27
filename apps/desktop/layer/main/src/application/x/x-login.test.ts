import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"

import type { Cookie } from "electron"
import { join } from "pathe"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createNodeRuntime } from "~/runtime/node-runtime"
import { openXLoginWindow, X_LOGIN_PARTITION, X_LOGIN_URL } from "~/window/x-login"

import { createXSessionStore } from "./session"

type EventListenerFn = (...args: unknown[]) => void

function createSimpleEmitter() {
  const listenersByEvent = new Map<string, Set<EventListenerFn>>()

  return {
    on(event: string, listener: EventListenerFn) {
      let set = listenersByEvent.get(event)
      if (!set) {
        set = new Set()
        listenersByEvent.set(event, set)
      }
      set.add(listener)
    },
    removeListener(event: string, listener: EventListenerFn) {
      listenersByEvent.get(event)?.delete(listener)
    },
    emit(event: string, ...args: unknown[]) {
      const set = listenersByEvent.get(event)
      if (!set) return
      for (const listener of set) {
        listener(...args)
      }
    },
    listenerCount(event: string) {
      return listenersByEvent.get(event)?.size ?? 0
    },
  }
}

type MockLoginWindowHandle = {
  destroyed: boolean
  loadedUrl: string | null
  focus: ReturnType<typeof vi.fn>
  webContents: ReturnType<typeof createSimpleEmitter> & {
    setWindowOpenHandler: ReturnType<typeof vi.fn>
    executeJavaScript: ReturnType<typeof vi.fn>
  }
  on: (event: string, listener: EventListenerFn) => void
  isDestroyed: () => boolean
  loadURL: (url: string) => Promise<void>
  close: () => void
}

function createMockElectronLoginHarness(initialCookies: Cookie[] = []) {
  const cookieEmitter = createSimpleEmitter()
  const cookieJar: Cookie[] = [...initialCookies]
  const removedCookies: Array<{ url: string; name: string }> = []
  let lastWindowOptions: Record<string, unknown> | null = null
  let lastWindow: MockLoginWindowHandle | null = null

  const mockSession = {
    cookies: {
      get: vi.fn(async (filter: { domain?: string }) => {
        if (!filter?.domain) return [...cookieJar]
        return cookieJar.filter((c) => (c.domain ?? "").endsWith(filter.domain!))
      }),
      remove: vi.fn(async (url: string, name: string) => {
        removedCookies.push({ url, name })
        for (let i = cookieJar.length - 1; i >= 0; i -= 1) {
          if (cookieJar[i]!.name === name) cookieJar.splice(i, 1)
        }
      }),
      on: vi.fn((event: string, listener: EventListenerFn) => {
        cookieEmitter.on(event, listener)
      }),
      removeListener: vi.fn((event: string, listener: EventListenerFn) => {
        cookieEmitter.removeListener(event, listener)
      }),
    },
  }

  function MockBrowserWindow(options: Record<string, unknown>): MockLoginWindowHandle {
    const windowEmitter = createSimpleEmitter()
    const webContentsEmitter = createSimpleEmitter()

    const handle: MockLoginWindowHandle = {
      destroyed: false,
      loadedUrl: null,
      focus: vi.fn(),
      webContents: {
        ...webContentsEmitter,
        setWindowOpenHandler: vi.fn(),
        executeJavaScript: vi.fn(() => {
          throw new Error("x-login must never inject scripts into X login pages")
        }),
      },
      on: (event, listener) => windowEmitter.on(event, listener),
      isDestroyed: () => handle.destroyed,
      async loadURL(url: string) {
        handle.loadedUrl = url
      },
      close() {
        if (handle.destroyed) return
        handle.destroyed = true
        windowEmitter.emit("closed")
      },
    }

    lastWindowOptions = options
    lastWindow = handle
    return handle
  }

  const electron = {
    BrowserWindow: MockBrowserWindow as unknown as typeof import("electron").BrowserWindow,
    session: {
      fromPartition: vi.fn((partition: string) => {
        expect(partition).toBe(X_LOGIN_PARTITION)
        return mockSession as unknown as import("electron").Session
      }),
    },
  } as unknown as Pick<typeof import("electron"), "BrowserWindow" | "session">

  const pushCookie = (cookie: Cookie) => {
    cookieJar.push(cookie)
    cookieEmitter.emit("changed", {}, cookie, "explicit", false)
  }

  return {
    electron,
    mockSession,
    cookieEmitter,
    removedCookies,
    pushCookie,
    getLastWindowOptions: () => lastWindowOptions,
    getLastWindow: () => lastWindow,
  }
}

describe("Electron visible X login window helper", () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "suhui-x-login-"))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  it("clears stale cookies, watches for manual login auth_token + ct0, encrypts and cleans up", async () => {
    const runtime = createNodeRuntime({ dataDir })
    const sessionStore = createXSessionStore({ getRuntime: () => runtime })

    const staleCookies: Cookie[] = [
      {
        name: "auth_token",
        value: "stale_expired_token",
        domain: ".x.com",
        path: "/",
        secure: true,
        sameSite: "no_restriction",
      },
      {
        name: "ct0",
        value: "stale_ct0",
        domain: ".x.com",
        path: "/",
        secure: true,
        sameSite: "lax",
      },
    ]
    const harness = createMockElectronLoginHarness(staleCookies)

    const loginPromise = openXLoginWindow({
      electron: harness.electron,
      sessionStore,
    })

    // Wait for async stale cookie clearing and window creation.
    await vi.waitFor(() => {
      expect(harness.getLastWindow()).not.toBeNull()
    })

    const win = harness.getLastWindow()!
    expect(win.loadedUrl).toBe(X_LOGIN_URL)
    expect(harness.removedCookies.map((c) => c.name)).toEqual(
      expect.arrayContaining(["auth_token", "ct0"]),
    )

    // Verify visible sandboxed BrowserWindow in isolated partition.
    expect(harness.getLastWindowOptions()).toMatchObject({
      show: true,
      webPreferences: {
        partition: X_LOGIN_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    })

    // Only ct0 arriving first (pre-login CSRF token) must NOT prematurely complete login.
    harness.pushCookie({
      name: "ct0",
      value: "fresh_ct0_token_abc",
      domain: ".x.com",
      path: "/",
      secure: true,
      sameSite: "lax",
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(win.isDestroyed()).toBe(false)
    expect(sessionStore.getSession()).toBeNull()

    // Once user finishes manual login and auth_token + twid appear, session is encrypted and window closes.
    harness.pushCookie({
      name: "twid",
      value: "u%3D123456789",
      domain: ".x.com",
      path: "/",
      secure: true,
      sameSite: "no_restriction",
    })
    harness.pushCookie({
      name: "auth_token",
      value: "fresh_auth_token_xyz",
      domain: ".x.com",
      path: "/",
      secure: true,
      sameSite: "no_restriction",
    })

    const result = await loginPromise
    expect(result.status).toBe("authenticated")
    if (result.status === "authenticated") {
      expect(result.account.connected).toBe(true)
      expect(result.account.userId).toBe("123456789")
      expect(result.account.accountId).toBe("123456789")
    }
    expect(win.isDestroyed()).toBe(true)
    expect(harness.cookieEmitter.listenerCount("changed")).toBe(0)
    expect(win.webContents.executeJavaScript).not.toHaveBeenCalled()

    // Decrypted session matches, while raw disk file contains zero plaintext tokens.
    expect(sessionStore.getSession()).toMatchObject({
      authToken: "fresh_auth_token_xyz",
      ct0: "fresh_ct0_token_abc",
      userId: "123456789",
    })
    const diskConfig = readFileSync(join(dataDir, "config.json"), "utf8")
    expect(diskConfig).not.toContain("fresh_auth_token_xyz")
    expect(diskConfig).not.toContain("fresh_ct0_token_abc")
  })

  it("resolves cancelled and cleans up listeners when user closes the window manually", async () => {
    const runtime = createNodeRuntime({ dataDir })
    const sessionStore = createXSessionStore({ getRuntime: () => runtime })
    const harness = createMockElectronLoginHarness()

    const loginPromise = openXLoginWindow({
      electron: harness.electron,
      sessionStore,
    })

    await vi.waitFor(() => {
      expect(harness.getLastWindow()).not.toBeNull()
    })

    // Concurrent call focuses the existing login window instead of spawning a second one.
    const secondCall = openXLoginWindow({
      electron: harness.electron,
      sessionStore,
    })
    expect(harness.getLastWindow()!.focus).toHaveBeenCalledTimes(1)

    harness.getLastWindow()!.close()

    await expect(loginPromise).resolves.toEqual({ status: "cancelled" })
    await expect(secondCall).resolves.toEqual({ status: "cancelled" })
    expect(harness.cookieEmitter.listenerCount("changed")).toBe(0)
    expect(sessionStore.getSession()).toBeNull()
  })
})
