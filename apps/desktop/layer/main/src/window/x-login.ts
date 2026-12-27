import type { BrowserWindow, Cookie, Event as ElectronEvent, Session } from "electron"
import * as electronModule from "electron"

import type { XSessionStore } from "~/application/x/session"
import { redactXSecrets, xSessionStore } from "~/application/x/session"
import type { XAccountStatus } from "~/application/x/types"

export const X_LOGIN_PARTITION = "persist:suhui-x-login"
export const X_LOGIN_URL = "https://x.com/i/flow/login"

const X_COOKIE_DOMAIN_PATTERN = /(?:^|\.)(?:x|twitter)\.com$/i
const ALLOWED_AUTH_POPUP_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "twitter.com",
  "www.twitter.com",
  "accounts.google.com",
  "appleid.apple.com",
])

export type XLoginWindowResult =
  | {
      status: "authenticated"
      account: XAccountStatus & { accountId?: string; isPrimary?: boolean }
      provisionalCreated?: boolean
    }
  | { status: "cancelled" }

export type OpenXLoginWindowOptions = {
  parent?: BrowserWindow | null
  clearExistingCookies?: boolean
  accountId?: string | null
  sessionStore?: Pick<XSessionStore, "saveSession"> &
    Partial<Pick<XSessionStore, "saveAccount" | "listAccounts">>
  electron?: Pick<typeof electronModule, "BrowserWindow" | "session">
}

let activeLoginWindow: BrowserWindow | null = null
let activeLoginPromise: Promise<XLoginWindowResult> | null = null

function extractUserIdFromTwid(twid?: string): string | null {
  if (!twid) return null
  let decoded = twid
  try {
    decoded = decodeURIComponent(twid)
  } catch {
    // Keep raw twid value if decoding fails.
  }
  const match = decoded.match(/u=(\d+)/)
  return match?.[1] ?? null
}

function isXDomainCookie(cookie: Cookie): boolean {
  const domain = (cookie.domain ?? "").trim().replace(/^\./, "")
  return X_COOKIE_DOMAIN_PATTERN.test(domain)
}

function pickCookieValue(cookies: Cookie[], name: string): string | null {
  const matches = cookies.filter(
    (cookie) => cookie.name === name && isXDomainCookie(cookie) && cookie.value.trim().length > 0,
  )
  if (matches.length === 0) return null

  // Prefer x.com cookies over legacy twitter.com cookies when both exist.
  const xDotCom = matches.find((cookie) => (cookie.domain ?? "").toLowerCase().endsWith("x.com"))
  return (xDotCom ?? matches[0])!.value.trim()
}

async function readXAuthCookies(loginSession: Session): Promise<{
  authToken: string | null
  ct0: string | null
  userId: string | null
}> {
  const [xCookies, twitterCookies] = await Promise.all([
    loginSession.cookies.get({ domain: "x.com" }).catch(() => [] as Cookie[]),
    loginSession.cookies.get({ domain: "twitter.com" }).catch(() => [] as Cookie[]),
  ])
  const combined = [...xCookies, ...twitterCookies]
  const authToken = pickCookieValue(combined, "auth_token")
  const ct0 = pickCookieValue(combined, "ct0")
  const twid = pickCookieValue(combined, "twid")
  return {
    authToken,
    ct0,
    userId: extractUserIdFromTwid(twid ?? undefined),
  }
}

async function clearStaleXAuthCookies(loginSession: Session): Promise<void> {
  const [xCookies, twitterCookies] = await Promise.all([
    loginSession.cookies.get({ domain: "x.com" }).catch(() => [] as Cookie[]),
    loginSession.cookies.get({ domain: "twitter.com" }).catch(() => [] as Cookie[]),
  ])
  const targets = [...xCookies, ...twitterCookies].filter(
    (cookie) =>
      isXDomainCookie(cookie) &&
      (cookie.name === "auth_token" || cookie.name === "ct0" || cookie.name === "twid"),
  )

  await Promise.all(
    targets.map((cookie) => {
      const host = (cookie.domain ?? "x.com").replace(/^\./, "")
      const protocol = cookie.secure ? "https" : "http"
      const cookieUrl = `${protocol}://${host}${cookie.path || "/"}`
      return loginSession.cookies.remove(cookieUrl, cookie.name).catch(() => {})
    }),
  )
}

function isAllowedAuthPopupUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:") return false
    return ALLOWED_AUTH_POPUP_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Opens a visible, user-facing Electron BrowserWindow pointed at X's official
 * login page in an isolated partition (`persist:suhui-x-login`).
 *
 * The user completes authentication and any X verification steps manually; this
 * helper never injects scripts or attempts to automate/bypass login challenges.
 * Once `auth_token` and `ct0` cookies appear, they are encrypted and saved via
 * `xSessionStore`, and the temporary login window is closed cleanly.
 */
export async function openXLoginWindow(
  options: OpenXLoginWindowOptions = {},
): Promise<XLoginWindowResult> {
  if (activeLoginPromise) {
    if (activeLoginWindow && !activeLoginWindow.isDestroyed()) {
      activeLoginWindow.focus()
    }
    return activeLoginPromise
  }

  const electron = options.electron ?? electronModule
  const store = options.sessionStore ?? xSessionStore
  const clearExistingCookies = options.clearExistingCookies ?? true

  const promise = (async (): Promise<XLoginWindowResult> => {
    const loginSession = electron.session.fromPartition(X_LOGIN_PARTITION)
    if (clearExistingCookies) {
      await clearStaleXAuthCookies(loginSession)
    }

    const win = new electron.BrowserWindow({
      width: 520,
      height: 760,
      show: true,
      resizable: true,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      title: "登录 X 账号",
      parent: options.parent ?? undefined,
      webPreferences: {
        partition: X_LOGIN_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    })

    activeLoginWindow = win

    // Allow legitimate SSO login popups (e.g., Google / Apple sign-in) inside the same isolated partition.
    win.webContents.setWindowOpenHandler?.(({ url }) => {
      if (!isAllowedAuthPopupUrl(url)) {
        return { action: "deny" }
      }
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          autoHideMenuBar: true,
          webPreferences: {
            partition: X_LOGIN_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
          },
        },
      }
    })

    return new Promise<XLoginWindowResult>((resolve, reject) => {
      let settled = false
      let checkInFlight = false
      let recheckQueued = false

      const cleanup = () => {
        loginSession.cookies.removeListener("changed", onCookieChanged)
        if (activeLoginWindow === win) {
          activeLoginWindow = null
        }
        if (activeLoginPromise === promise) {
          activeLoginPromise = null
        }
      }

      const finishResolve = (result: XLoginWindowResult) => {
        if (settled) return
        settled = true
        cleanup()
        if (!win.isDestroyed()) {
          win.close()
        }
        resolve(result)
      }

      const finishReject = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        if (!win.isDestroyed()) {
          win.close()
        }
        const safeMessage = redactXSecrets(error instanceof Error ? error.message : String(error))
        reject(new Error(safeMessage || "保存 X 登录状态失败"))
      }

      const checkForSessionCookies = async () => {
        if (settled) return
        if (checkInFlight) {
          recheckQueued = true
          return
        }
        checkInFlight = true
        try {
          const { authToken, ct0, userId } = await readXAuthCookies(loginSession)
          if (settled) return
          if (authToken && ct0) {
            const existingIds = store.listAccounts
              ? new Set(store.listAccounts().map((a) => a.accountId))
              : null
            const account = store.saveAccount
              ? store.saveAccount({
                  authToken,
                  ct0,
                  ...(userId ? { userId } : {}),
                  accountId: options.accountId,
                  stageUnverifiedReauth: Boolean(options.accountId && !userId),
                })
              : store.saveSession({
                  authToken,
                  ct0,
                  ...(userId ? { userId } : {}),
                })
            const provisionalCreated = Boolean(
              existingIds && account.accountId && !existingIds.has(account.accountId),
            )
            finishResolve({
              status: "authenticated",
              account,
              ...(provisionalCreated ? { provisionalCreated: true } : {}),
            })
            return
          }
        } catch (error) {
          finishReject(error)
          return
        } finally {
          checkInFlight = false
          if (recheckQueued && !settled) {
            recheckQueued = false
            void checkForSessionCookies()
          }
        }
      }

      const onCookieChanged = (
        _event: ElectronEvent,
        cookie: Cookie,
        _cause: string,
        removed: boolean,
      ) => {
        if (removed || settled) return
        if (!isXDomainCookie(cookie)) return
        if (cookie.name !== "auth_token" && cookie.name !== "ct0") return
        void checkForSessionCookies()
      }

      loginSession.cookies.on("changed", onCookieChanged)

      win.webContents.on("did-navigate", () => {
        void checkForSessionCookies()
      })
      win.webContents.on("did-navigate-in-page", () => {
        void checkForSessionCookies()
      })
      win.webContents.on("did-finish-load", () => {
        void checkForSessionCookies()
      })

      win.on("closed", () => {
        finishResolve({ status: "cancelled" })
      })

      void win.loadURL(X_LOGIN_URL).catch((error) => {
        if (!settled && !win.isDestroyed()) {
          finishReject(error)
        }
      })
    })
  })()

  activeLoginPromise = promise
  promise.catch(() => {
    if (activeLoginPromise === promise) {
      activeLoginPromise = null
    }
  })

  return promise
}

export function closeXLoginWindow(): void {
  if (activeLoginWindow && !activeLoginWindow.isDestroyed()) {
    activeLoginWindow.close()
  }
}
