import { createHash } from "node:crypto"

import type { Session } from "electron"
import * as electronModule from "electron"
import log from "electron-log"
import Store from "electron-store"

import { store } from "../lib/store"
import { LOCAL_FEED_REFRESH_COMPLETED_CHANNEL } from "../manager/local-feed-refresh-events"
import { createLocalSecretCipher, isLocalSecretCipher } from "./local-secret"
import { setMainRuntime } from "./registry"
import type { MainRuntime, RuntimeLogger, RuntimeStoreData } from "./types"

export function createElectronRuntime(overrides?: {
  electron?: typeof import("electron")
}): MainRuntime {
  const electron = overrides?.electron ?? electronModule
  let electronStore: Store<RuntimeStoreData> | undefined
  const getStore = () => (electronStore ??= new Store<RuntimeStoreData>({ name: "db" }))
  const localSecretCipher = createLocalSecretCipher({
    getDataDir: () =>
      "app" in electron && typeof electron.app?.getPath === "function"
        ? electron.app.getPath("userData")
        : undefined,
  })

  let logger: RuntimeLogger | undefined
  let directSessionPromise: Promise<Session> | undefined
  const translationSessions = new Map<string, Promise<Session>>()

  const getTranslationSession = () => {
    const proxyUri = store.get("proxy") ?? undefined
    const sessionKey = proxyUri ? createHash("sha256").update(proxyUri).digest("hex") : "system"
    const cachedSession = translationSessions.get(sessionKey)
    if (cachedSession) return cachedSession

    // Each proxy config gets a separate pool so changes cannot reroute in-flight requests.
    const translationSession = electron.session.fromPartition(`suhui-translation-${sessionKey}`, {
      cache: false,
    })
    const proxyConfig = proxyUri
      ? { proxyRules: `${proxyUri},direct://`, proxyBypassRules: "<local>" }
      : { mode: "system" as const }
    const sessionPromise = translationSession.setProxy(proxyConfig).then(() => translationSession)
    translationSessions.set(sessionKey, sessionPromise)
    void sessionPromise.catch(() => {
      if (translationSessions.get(sessionKey) === sessionPromise) {
        translationSessions.delete(sessionKey)
      }
    })
    return sessionPromise
  }

  return {
    kind: "electron",
    getUserDataPath: () => electron.app.getPath("userData"),
    getLogsPath: () => electron.app.getPath("logs"),
    store: {
      get store() {
        return getStore().store
      },
      get: (key) => getStore().get(key),
      set: (key, value) => getStore().set(key, value),
      delete: (key) => getStore().delete(key),
    },
    get logger() {
      if (!logger) {
        const scoped = log.scope("main")
        log.initialize()
        const getLogFilePath = () => log.transports.file.getFile().path
        logger = {
          info: (...args) => scoped.info(...args),
          warn: (...args) => scoped.warn(...args),
          error: (...args) => scoped.error(...args),
          debug: (...args) => scoped.debug(...args),
          log: (...args) => scoped.log(...args),
          verbose: (...args) => scoped.verbose(...args),
          getLogFilePath,
          revealLogFile: () => electron.shell.openPath(getLogFilePath()),
        }

        if ("app" in electron && electron.app?.on) {
          electron.app.on("before-quit", () => {
            scoped.info("App is quitting")
            log.transports.console.level = false
          })
          electron.app.on("will-quit", () => {
            scoped.info("App will quit")
          })
        }
      }
      return logger
    },
    async fetchFeed(url, { direct, ...init }) {
      if (!direct) return electron.session.defaultSession.fetch(url, init)

      directSessionPromise ??= (async () => {
        const directSession = electron.session.fromPartition("suhui-direct-fetch")
        await directSession.setProxy({ mode: "direct" })
        return directSession
      })()
      return (await directSessionPromise).fetch(url, init)
    },
    resolveProxy: (url) => electron.session.defaultSession.resolveProxy(url),
    async fetchTranslation(input, init) {
      const translationSession = await getTranslationSession()
      return translationSession.fetch(input instanceof URL ? input.toString() : input, {
        ...init,
        credentials: "omit",
      })
    },
    isSecretEncryptionAvailable: () => true,
    encryptSecret: (plain) => localSecretCipher.encryptSecret(plain),
    decryptSecret(cipher) {
      if (isLocalSecretCipher(cipher)) {
        return localSecretCipher.decryptSecret(cipher)
      }
      // One-time compatibility fallback for legacy safeStorage ciphertexts stored
      // before migrating to local app-data encryption; callers immediately re-encrypt
      // into the local `v1:` format so macOS Keychain is not queried again.
      if (!("safeStorage" in electron) || !electron.safeStorage?.isEncryptionAvailable()) {
        throw new Error("无法读取旧版钥匙串中的翻译 API Key，请在翻译设置中重新保存 API Key")
      }
      return electron.safeStorage.decryptString(Buffer.from(cipher, "base64"))
    },
    getAppearance: () => electron.nativeTheme.themeSource,
    setAppearance: (value) => {
      electron.nativeTheme.themeSource = value
    },
    showErrorBox: (title, content) => electron.dialog.showErrorBox(title, content),
    broadcastFeedRefresh(payload) {
      for (const window of electron.BrowserWindow.getAllWindows()) {
        if (window.isDestroyed()) continue
        window.webContents.send(LOCAL_FEED_REFRESH_COMPLETED_CHANNEL, payload)
      }
    },
    broadcastRemoteEvent(event, payload) {
      for (const window of electron.BrowserWindow.getAllWindows()) {
        if (window.isDestroyed()) continue
        window.webContents.send("remote-data-updated", event, payload)
      }
    },
    async renderHtmlToPdf(html) {
      const printWindow = new electron.BrowserWindow({
        show: false,
        width: 1200,
        height: 1600,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })

      try {
        await printWindow.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`)
        await printWindow.webContents.executeJavaScript(
          "document.fonts ? document.fonts.ready.then(() => true) : Promise.resolve(true)",
        )
        return await printWindow.webContents.printToPDF({
          preferCSSPageSize: true,
          printBackground: true,
        })
      } finally {
        if (!printWindow.isDestroyed()) {
          printWindow.destroy()
        }
      }
    },
  }
}

export function installElectronRuntime() {
  setMainRuntime(createElectronRuntime())
}
