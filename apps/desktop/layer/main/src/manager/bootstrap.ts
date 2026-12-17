import { mkdirSync, rmSync } from "node:fs"

import { electronApp, optimizer } from "@electron-toolkit/utils"
import { callWindowExpose } from "@suhui/shared/bridge"
import { DEV, LEGACY_APP_PROTOCOL } from "@suhui/shared/constants"
import { env } from "@suhui/shared/env.desktop"
import { createBuildSafeHeaders } from "@suhui/utils/headers"
import { parse } from "cookie-es"
import { app, BrowserWindow, dialog, net, protocol, session } from "electron"
import { join } from "pathe"

import { appendBootLog } from "~/manager/boot-log"
import { DBManager } from "~/manager/db"
import { appendRefreshAuditLog } from "~/manager/refresh-audit-log"
import { shouldForwardRendererConsoleError } from "~/manager/renderer-console-filter"
import { SyncManager } from "~/manager/sync"
import { configureSettingSyncNotifier } from "~/manager/sync-applier"
import { configureSyncLogger } from "~/manager/sync-logger"
import { WindowManager } from "~/manager/window"
import { snapshotBrowserWindow } from "~/manager/window-diagnostics"

import { backupApplicationService } from "../application/backup/service"
import { DbService } from "../ipc/services/db"
import { migrateAuthCookiesToNewApiDomain } from "../lib/auth-cookie-migration"
import { handleUrlRouting } from "../lib/router"
import { store } from "../lib/store"
import { updateNotificationsToken } from "../lib/user"
import { logger } from "../logger"
import { initializeRemoteAccess, shutdownRemoteAccess } from "../remote/lifecycle"
import { acquireDataDirLock } from "../runtime/data-dir-lock"
import { cleanupOldRender } from "../updater/hot-updater"
import { AppManager } from "./app"
import { logNetworkRequestError } from "./network-error-log"

const apiURL = process.env["VITE_API_URL"] || import.meta.env.VITE_API_URL
const bootLogPath = join(app.getPath("logs"), "boot.log")
const buildSafeHeaders = createBuildSafeHeaders(env.VITE_WEB_URL, [
  env.VITE_OPENPANEL_API_URL || "",
  env.VITE_API_URL,
  "https://readwise.io",
])
const localFeedRefreshIntervalMs = 30 * 60 * 1000
let localFeedRefreshRunning: Promise<void> | null = null
let syncRunning: Promise<void> | null = null
let dbCutoverPaused = false

const runGitSync = async (reason: "startup" | "interval" | "quit") => {
  if (dbCutoverPaused) {
    logger.warn("[Sync] git sync skipped during DB cutover", { reason })
    return
  }
  if (syncRunning) {
    logger.warn("[Sync] git sync skipped because a previous run is still active", { reason })
    return syncRunning
  }

  syncRunning = (async () => {
    try {
      await SyncManager.gitSync()
    } finally {
      syncRunning = null
    }
  })()

  return syncRunning
}

const runLocalFeedRefresh = async (reason: "startup" | "interval") => {
  const source = reason === "startup" ? "startup-auto" : "interval-auto"
  if (dbCutoverPaused) {
    appendRefreshAuditLog({
      level: "warn",
      stage: "runner.skipped",
      source,
      reason: "db_cutover_in_progress",
    })
    logger.warn("[Refresh] local feed refresh skipped during DB cutover", { reason })
    return
  }
  if (localFeedRefreshRunning) {
    appendRefreshAuditLog({
      level: "warn",
      stage: "runner.skipped",
      source,
      reason: "previous_run_still_active",
    })
    logger.warn("[Refresh] local feed refresh skipped because a previous run is still active", {
      reason,
    })
    return localFeedRefreshRunning
  }

  localFeedRefreshRunning = (async () => {
    try {
      const result = await new DbService().refreshLocalSubscribedFeeds({} as any, {
        source,
      })
      logger.info("[Refresh] local feed refresh completed", {
        reason,
        total: result.total,
        refreshed: result.refreshed,
        failed: result.failed,
      })
    } catch (error) {
      appendRefreshAuditLog({
        level: "error",
        stage: "runner.failed",
        source,
        reason: error instanceof Error ? error.message : String(error),
      })
      logger.error("[Refresh] local feed refresh failed", {
        reason,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      localFeedRefreshRunning = null
    }
  })()

  return localFeedRefreshRunning
}

export class BootstrapManager {
  public static async start() {
    appendBootLog(bootLogPath, "manager:start")
    configureSyncLogger(() => SyncManager)
    configureSettingSyncNotifier((entityId, payload) => {
      const mainWindow = WindowManager.getMainWindow()
      if (mainWindow && !mainWindow.isDestroyed()) {
        callWindowExpose(mainWindow).syncSettingUpdate(entityId, payload)
      }
    })

    const gotTheLock = app.requestSingleInstanceLock()
    if (!gotTheLock) {
      appendBootLog(bootLogPath, "manager:single-instance-denied")
      app.quit()
      return
    }
    appendBootLog(bootLogPath, "manager:single-instance-ok")

    const dataDir = app.getPath("userData")
    mkdirSync(dataDir, { recursive: true })
    const dataDirLock = acquireDataDirLock(dataDir, { mode: "desktop" })
    if (!dataDirLock.acquired) {
      const { owner } = dataDirLock
      const address = owner?.host ? `，地址 ${owner.host}:${owner.port ?? "未知"}` : ""
      dialog.showErrorBox(
        "数据目录已被占用",
        `${dataDir}\n${owner ? `占用进程 ${owner.mode}，PID ${owner.pid}${address}` : "无法识别占用进程"}`,
      )
      app.quit()
      return
    }

    DBManager.registerCutoverParticipant("bootstrap-background-jobs", {
      quiesce: async () => {
        dbCutoverPaused = true
        await Promise.allSettled([localFeedRefreshRunning, syncRunning].filter(Boolean))
      },
      resume: () => {
        dbCutoverPaused = false
      },
    })

    logger.info("[Startup] DBManager.init:start")
    DBManager.init({ background: true })
      .then(async () => {
        logger.info("[Startup] DBManager.init:done")
        const effective = DBManager.getEffectiveConfig()
        appendBootLog(bootLogPath, "manager:db-ready", {
          dbType: effective.dbType,
          source: effective.source,
        })
        try {
          await backupApplicationService.recoverPendingMainSettings()
        } catch (error) {
          // Keep the durable journal for the next startup; settings projection
          // must not turn an otherwise usable database into a startup failure.
          logger.error("[Startup] pending restored settings could not be applied", error)
        }
        logger.info("[Startup] SyncManager.init:start")
        await SyncManager.init()
        logger.info("[Startup] SyncManager.init:done")
        appendBootLog(bootLogPath, "manager:sync-ready")
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        appendBootLog(bootLogPath, "manager:db-failed", { error: message })
        logger.error("[Startup] DBManager.init:failed", message)
      })

    AppManager.init()
    logger.info("[Startup] AppManager.init:done")
    appendBootLog(bootLogPath, "manager:app-init")

    this.registerAppEvents(dataDirLock.release)
  }

  private static registerAppEvents(releaseDataDirLock: () => void) {
    let quitting = false
    let quitComplete = false
    let remoteStarting: Promise<void> | undefined
    let startupTimer: ReturnType<typeof setTimeout> | undefined
    let syncTimer: ReturnType<typeof setInterval> | undefined
    let refreshTimer: ReturnType<typeof setInterval> | undefined

    app.on("second-instance", (_, commandLine) => {
      const mainWindow = WindowManager.getMainWindow()
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
      }

      const url = commandLine.pop()
      if (url) {
        this.handleOpen(url)
      }
    })

    app.whenReady().then(async () => {
      if (quitting) return
      appendBootLog(bootLogPath, "manager:when-ready")
      protocol.handle("app", (request) => {
        try {
          const urlObj = new URL(request.url)
          return net.fetch(`file://${urlObj.pathname}`)
        } catch {
          logger.error("app protocol error", request.url)
          return new Response("Not found", { status: 404 })
        }
      })

      app.on("browser-window-created", (_, window) => {
        optimizer.watchWindowShortcuts(window)
        window.webContents.on("console-message", (_event, level, message, line, sourceId) => {
          if (
            shouldForwardRendererConsoleError({
              level,
              message,
              sourceId,
            })
          ) {
            logger.error("[Renderer Error]", message, line, sourceId)
          }
        })
      })

      electronApp.setAppUserModelId(`re.${LEGACY_APP_PROTOCOL}`)

      session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
        details.requestHeaders = buildSafeHeaders({
          url: details.url,
          headers: details.requestHeaders,
        })

        callback({ cancel: false, requestHeaders: details.requestHeaders })
      })

      session.defaultSession.webRequest.onErrorOccurred((details) => {
        logNetworkRequestError(details, logger)
      })

      await migrateAuthCookiesToNewApiDomain(session.defaultSession, {
        currentApiURL: env.VITE_API_URL,
      })
      if (quitting) return

      logger.info("[Startup] WindowManager.getMainWindowOrCreate:start")
      const mainWindow = WindowManager.getMainWindowOrCreate()
      logger.info(
        "[Startup] WindowManager.getMainWindowOrCreate:done",
        snapshotBrowserWindow(mainWindow),
      )
      appendBootLog(bootLogPath, "manager:window-created")

      remoteStarting = initializeRemoteAccess()
      await remoteStarting
      if (quitting) return

      app.on("open-url", (_, url) => {
        const activeWindow = WindowManager.getMainWindowOrCreate()
        if (activeWindow && !activeWindow.isDestroyed()) {
          if (activeWindow.isMinimized()) activeWindow.restore()
          activeWindow.focus()
        }
        url && this.handleOpen(url)
      })

      if (DEV) {
        this.installDevTools()
      }

      // 延迟 5s 执行首次并设置定时同步以免阻塞启动
      startupTimer = setTimeout(() => {
        runGitSync("startup").catch((err) => logger.error("[Sync] auto sync on start failed:", err))
        runLocalFeedRefresh("startup").catch((err) =>
          logger.error("[Refresh] auto local refresh on start failed:", err),
        )
        syncTimer = setInterval(
          () => {
            runGitSync("interval").catch((err) => logger.error("[Sync] periodic sync failed:", err))
          },
          10 * 60 * 1000,
        )
        refreshTimer = setInterval(() => {
          runLocalFeedRefresh("interval").catch((err) =>
            logger.error("[Refresh] periodic local refresh failed:", err),
          )
        }, localFeedRefreshIntervalMs)
      }, 5000)
    })

    app.on("before-quit", async (e) => {
      if (quitComplete) return
      e.preventDefault()
      if (quitting) return
      quitting = true
      clearTimeout(startupTimer)
      clearInterval(syncTimer)
      clearInterval(refreshTimer)

      try {
        if (SyncManager.hasSyncRepo()) await runGitSync("quit")
      } catch (error) {
        logger.error("[Sync] auto sync on quit failed:", error)
      }

      try {
        const window = WindowManager.getMainWindow()
        if (window && !window.isDestroyed()) {
          store.set(WindowManager.windowStateStoreKey, window.getBounds())
        }
        BrowserWindow.getAllWindows().forEach((window) => window.destroy())
        await remoteStarting
        await shutdownRemoteAccess()
        if (app.isReady()) {
          await session.defaultSession.cookies.flushStore()
          await cleanupOldRender()
        }
        if (import.meta.env.DEV) {
          rmSync(join(app.getPath("userData"), "Cache"), { recursive: true, force: true })
          rmSync(join(app.getPath("userData"), "Code Cache"), { recursive: true, force: true })
        }
      } catch (error) {
        logger.error("[Shutdown] desktop cleanup failed:", error)
      } finally {
        await Promise.allSettled([localFeedRefreshRunning, syncRunning])
        try {
          await DBManager.close()
        } catch (error) {
          logger.error("[Shutdown] database close failed:", error)
        } finally {
          releaseDataDirLock()
          quitComplete = true
          app.quit()
        }
      }
    })

    app.on("window-all-closed", () => {
      app.quit()
    })
  }

  private static installDevTools() {
    import("electron-devtools-installer").then(
      ({ default: installExtension, REDUX_DEVTOOLS, REACT_DEVELOPER_TOOLS }) => {
        ;[
          REDUX_DEVTOOLS,
          REACT_DEVELOPER_TOOLS,
          { id: "acndjpgkpaclldomagafnognkcgjignd" },
        ].forEach((extension) => {
          installExtension(extension, {
            loadExtensionOptions: { allowFileAccess: true },
          })
            .then((extension) => console.info(`Added Extension:  ${extension.name}`))
            .catch((err) => console.info("An error occurred:", err))
        })

        session.defaultSession.getAllExtensions().forEach((e) => {
          session.defaultSession.loadExtension(e.path)
        })
      },
    )
  }

  private static async handleOpen(url: string) {
    const mainWindow = WindowManager.getMainWindow()
    if (!mainWindow) return

    const isValid = URL.canParse(url)
    if (!isValid) return
    const urlObj = new URL(url)

    if (urlObj.hostname === "auth" || urlObj.pathname === "//auth") {
      const token = urlObj.searchParams.get("token")

      if (token) {
        await callWindowExpose(mainWindow).applyOneTimeToken(token)
      } else {
        const ck = urlObj.searchParams.get("ck")
        const userId = urlObj.searchParams.get("userId")

        if (ck && apiURL) {
          const cookie = parse(atob(ck), { decode: (value) => value })
          Object.keys(cookie).forEach(async (name) => {
            const value = cookie[name]!
            await mainWindow.webContents.session.cookies.set({
              url: apiURL,
              name,
              value,
              secure: true,
              httpOnly: true,
              domain: new URL(apiURL).hostname,
              sameSite: "no_restriction",
              expirationDate: new Date().setDate(new Date().getDate() + 30),
            })
          })

          if (userId) {
            await callWindowExpose(mainWindow).clearIfLoginOtherAccount(userId)
          }
          mainWindow.reload()

          updateNotificationsToken()
        }
      }
    } else {
      handleUrlRouting(url)
    }
  }
}
