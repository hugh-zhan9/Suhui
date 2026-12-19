import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { format } from "node:util"

import { createLocalSecretCipher } from "./local-secret"
import type { MainRuntime, RuntimeLogger, RuntimeStore, RuntimeStoreData } from "./types"

export function createNodeRuntime(options?: {
  dataDir?: string
  logsDir?: string
  secretKey?: string
}): MainRuntime {
  const dataDir = options?.dataDir || process.env.SUHUI_DATA_DIR || resolve(process.cwd(), "data")
  const logsDir = options?.logsDir || process.env.SUHUI_LOG_DIR || join(dataDir, "logs")
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(logsDir, { recursive: true })

  const configPath = join(dataDir, "config.json")
  let data: RuntimeStoreData = {}
  try {
    data = JSON.parse(readFileSync(configPath, "utf8")) as RuntimeStoreData
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }

  const save = (next: RuntimeStoreData) => {
    const tempPath = `${configPath}.${randomUUID()}.tmp`
    try {
      writeFileSync(tempPath, JSON.stringify(next, null, 2), { mode: 0o600, flag: "wx" })
      renameSync(tempPath, configPath)
      data = next
    } finally {
      rmSync(tempPath, { force: true })
    }
  }

  const store: RuntimeStore = {
    get store() {
      return structuredClone(data)
    },
    get: (key) => data[key],
    set: (key, value) => save({ ...data, [key]: value }),
    delete(key) {
      const next = { ...data }
      delete next[key]
      save(next)
    },
  }

  const logFilePath = join(logsDir, "main.log")
  const writeLog = (level: "info" | "warn" | "error" | "debug" | "log", args: unknown[]) => {
    console[level](...args)
    appendFileSync(logFilePath, `${new Date().toISOString()} [${level}] ${format(...args)}\n`)
  }
  const logger: RuntimeLogger = {
    info: (...args) => writeLog("info", args),
    warn: (...args) => writeLog("warn", args),
    error: (...args) => writeLog("error", args),
    debug: (...args) => writeLog("debug", args),
    log: (...args) => writeLog("log", args),
    getLogFilePath: () => logFilePath,
  }

  const localSecretCipher = createLocalSecretCipher({
    getDataDir: () => dataDir,
    secretKey: options?.secretKey || process.env.SUHUI_SECRET_KEY,
  })

  return {
    kind: "server",
    getUserDataPath: () => dataDir,
    getLogsPath: () => logsDir,
    store,
    logger,
    fetchFeed: (url, { direct: _direct, ...init }) => globalThis.fetch(url, init),
    async resolveProxy() {
      if (process.env.NODE_USE_ENV_PROXY === "1") {
        const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY
        if (proxy) return `PROXY ${proxy}`
      }
      return "DIRECT"
    },
    fetchTranslation: (input, init) => globalThis.fetch(input, { ...init, credentials: "omit" }),
    isSecretEncryptionAvailable: () => true,
    encryptSecret: (plain) => localSecretCipher.encryptSecret(plain),
    decryptSecret: (cipher) => localSecretCipher.decryptSecret(cipher),
    getAppearance: () => store.get("appearance") ?? "system",
    setAppearance: (value) => store.set("appearance", value),
    showErrorBox: (title, content) => logger.error(title, content),
    broadcastFeedRefresh: () => {},
    broadcastRemoteEvent: () => {},
    renderHtmlToPdf: undefined,
  }
}
