import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"

import { createEntryChangeEventV1 } from "@suhui/shared/entry-change"
import dotenv from "dotenv"

import { backupApplicationService } from "~/application/backup/service"
import { feedApplicationService } from "~/application/feed/service"
import { isReplica } from "~/application/sync/replica-config"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import { reconcileXForYouDuplicates } from "~/application/x/for-you-dedup"
import { DBManager } from "~/manager/db"
import { resolveEnvPaths } from "~/manager/env-loader"
import { appendRefreshAuditLog } from "~/manager/refresh-audit-log"
import { REMOTE_SERVER_DEFAULT_HOST, REMOTE_SERVER_DEFAULT_PORT } from "~/remote/config"
import { RemoteServerManager } from "~/remote/manager"
import { acquireDataDirLock } from "~/runtime/data-dir-lock"
import { createNodeRuntime } from "~/runtime/node-runtime"
import { hasMainRuntime, resetMainRuntime, setMainRuntime } from "~/runtime/registry"

export interface SuhuiServerOptions {
  dataDir?: string
  logsDir?: string
  host?: string
  port?: number
  refreshIntervalMs?: number
  checkIntervalMs?: number
  startupRefreshDelayMs?: number
  staticWebDir?: string
  secretKey?: string
}

export interface RunningSuhuiServer {
  status: Awaited<ReturnType<typeof RemoteServerManager.start>>
  dataDir: string
  dialect: ReturnType<typeof DBManager.getDialect>
  triggerRefresh: () => Promise<void>
  stop: () => Promise<void>
}

export const DEFAULT_REFRESH_INTERVAL_MS = 30 * 60 * 1000

const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
}

export async function startSuhuiServer(
  options: SuhuiServerOptions = {},
): Promise<RunningSuhuiServer> {
  const dataDir =
    options.dataDir || process.env.SUHUI_DATA_DIR || path.resolve(process.cwd(), "data")
  const fileEnv: Record<string, string> = {}
  // The data directory takes precedence over the workspace. Explicit process env wins over both.
  for (const envPath of resolveEnvPaths({
    userDataPath: dataDir,
    workspacePath: process.cwd(),
  }).reverse()) {
    if (!existsSync(envPath)) continue
    const { error } = dotenv.config({ path: envPath, processEnv: fileEnv, override: false })
    if (error) throw error
  }
  const env = { ...fileEnv, ...process.env }
  const logsDir = options.logsDir || env.SUHUI_LOG_DIR || path.join(dataDir, "logs")
  const host = options.host || env.SUHUI_HOST || REMOTE_SERVER_DEFAULT_HOST
  const port =
    options.port ?? (env.SUHUI_PORT ? Number(env.SUHUI_PORT) : REMOTE_SERVER_DEFAULT_PORT)
  const refreshIntervalMs =
    options.refreshIntervalMs ??
    (env.SUHUI_REFRESH_INTERVAL_MS
      ? Number(env.SUHUI_REFRESH_INTERVAL_MS)
      : DEFAULT_REFRESH_INTERVAL_MS)
  const startupRefreshDelayMs = options.startupRefreshDelayMs ?? 5000
  const staticWebDir = options.staticWebDir || env.SUHUI_STATIC_WEB_DIR

  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("Port must be an integer between 0 and 65535")
  }
  for (const [name, value] of Object.entries({ refreshIntervalMs, startupRefreshDelayMs })) {
    if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
      throw new Error(`${name} must be an integer between 0 and 2147483647`)
    }
  }

  const runtime = createNodeRuntime({ dataDir, logsDir, secretKey: options.secretKey })
  const lock = acquireDataDirLock(dataDir, { mode: "server", host, port })
  if (!lock.acquired) {
    const { owner } = lock
    throw new Error(
      `Data directory is in use: ${dataDir} (${owner ? `mode ${owner.mode}, PID ${owner.pid}` : "unknown owner"})`,
    )
  }
  if (hasMainRuntime()) {
    lock.release()
    throw new Error("A Suhui runtime is already active in this process")
  }

  const addedEnv = Object.entries(fileEnv).filter(([key]) => process.env[key] === undefined)
  Object.assign(process.env, Object.fromEntries(addedEnv))
  setMainRuntime(runtime)

  let startupTimer: ReturnType<typeof setTimeout> | undefined
  let intervalTimer: ReturnType<typeof setInterval> | undefined
  let refreshRunning: Promise<void> | undefined
  let stopPromise: Promise<void> | undefined

  const runRefresh = async (source: "manual-batch" | "startup-auto" | "interval-auto") => {
    if (stopPromise || isReplica()) return
    if (refreshRunning) {
      appendRefreshAuditLog({
        level: "warn",
        stage: "runner.skipped",
        source,
        reason: "previous_run_still_active",
      })
      return
    }

    const batchTraceId = randomUUID()
    refreshRunning = (async () => {
      appendRefreshAuditLog({ level: "info", stage: "batch.start", source, batchTraceId })
      try {
        const result = await feedApplicationService.refreshAllFeeds()
        const feedIds = result.results.filter(({ ok }) => ok).map(({ feedId }) => feedId)
        if (feedIds.length > 0) {
          RemoteServerManager.broadcast(
            "entries.updated",
            createEntryChangeEventV1({
              batchId: batchTraceId,
              reason: "refresh",
              source,
              scope: "all",
              feedIds,
              refreshed: result.successCount,
              failed: result.failCount,
              completedAt: Date.now(),
            }),
          )
        }
        appendRefreshAuditLog({
          level: "info",
          stage: result.total === 0 ? "batch.no_subscriptions" : "batch.completed",
          source,
          batchTraceId,
          total: result.total,
          refreshed: result.successCount,
          failed: result.failCount,
        })
      } catch (error) {
        appendRefreshAuditLog({ level: "error", stage: "runner.failed", source, batchTraceId })
        throw error
      }
    })()
    try {
      await refreshRunning
    } finally {
      refreshRunning = undefined
    }
  }

  const stop = () =>
    (stopPromise ??= (async () => {
      clearTimeout(startupTimer)
      clearInterval(intervalTimer)
      try {
        await replicaCoordinator.stop()
        await RemoteServerManager.stop()
      } finally {
        try {
          await Promise.allSettled([refreshRunning])
          await DBManager.close()
        } finally {
          try {
            lock.release()
          } finally {
            resetMainRuntime()
            for (const [key, value] of addedEnv) {
              if (process.env[key] === value) delete process.env[key]
            }
          }
        }
      }
    })())

  try {
    await DBManager.init()
    await backupApplicationService.recoverPendingMainSettings()
    try {
      if (!isReplica()) await reconcileXForYouDuplicates({ broadcast: true })
    } catch (error) {
      runtime.logger.error("[Startup] X For You duplicate cleanup failed", error)
    }
    const webRoot = staticWebDir ? path.resolve(staticWebDir) : undefined
    const remoteHtml = webRoot && path.join(webRoot, "remote.html")
    const useStaticWeb = webRoot && remoteHtml && existsSync(remoteHtml)
    const status = await RemoteServerManager.start({
      host,
      port,
      getRemoteIndexHtml: async () => (useStaticWeb ? readFile(remoteHtml, "utf8") : null),
      getRemoteAsset: async (pathname) => {
        if (!useStaticWeb || pathname.startsWith("/__remote_dev__/")) return null
        const file = path.resolve(webRoot, `.${pathname}`)
        if (!file.startsWith(webRoot + path.sep) || !existsSync(file)) return null
        return {
          content: await readFile(file),
          contentType: contentTypes[path.extname(file)] || "application/octet-stream",
        }
      },
    })
    replicaCoordinator.start(options.checkIntervalMs)
    if (refreshIntervalMs > 0) {
      const refresh = (source: "startup-auto" | "interval-auto") => {
        void runRefresh(source).catch((error) =>
          runtime.logger.error("[Refresh] refresh failed", error),
        )
      }
      startupTimer = setTimeout(() => refresh("startup-auto"), startupRefreshDelayMs)
      intervalTimer = setInterval(() => refresh("interval-auto"), refreshIntervalMs)
    }
    return {
      status,
      dataDir,
      dialect: DBManager.getDialect(),
      triggerRefresh: () => runRefresh("manual-batch"),
      stop,
    }
  } catch (error) {
    try {
      await stop()
    } catch (cleanupError) {
      // After a failed listen, stop clears the manager but Node reports no listener to close.
      if ((cleanupError as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
        throw new AggregateError([error, cleanupError], "Suhui startup and cleanup failed")
      }
    }
    throw error
  }
}
