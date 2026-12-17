import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { format } from "node:util"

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

  const secretKeyPath = join(dataDir, ".secret-key")
  const readOrCreateSecret = () => {
    try {
      return readFileSync(secretKeyPath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    const secret = randomBytes(32).toString("hex")
    try {
      writeFileSync(secretKeyPath, secret, { mode: 0o600, flag: "wx" })
      return secret
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      return readFileSync(secretKeyPath, "utf8")
    }
  }
  let key: Buffer | undefined
  const getKey = () =>
    (key ??= createHash("sha256")
      .update(options?.secretKey || process.env.SUHUI_SECRET_KEY || readOrCreateSecret())
      .digest())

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
    encryptSecret(plain) {
      const iv = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", getKey(), iv)
      const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
      return `v1:${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")}`
    },
    decryptSecret(cipher) {
      const encoded = cipher.slice(3)
      const data = Buffer.from(encoded, "base64")
      if (!cipher.startsWith("v1:") || data.length < 28 || data.toString("base64") !== encoded) {
        throw new Error("Invalid encrypted secret")
      }

      const decipher = createDecipheriv("aes-256-gcm", getKey(), data.subarray(0, 12))
      decipher.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8")
    },
    getAppearance: () => store.get("appearance") ?? "system",
    setAppearance: (value) => store.set("appearance", value),
    showErrorBox: (title, content) => logger.error(title, content),
    broadcastFeedRefresh: () => {},
    broadcastRemoteEvent: () => {},
    renderHtmlToPdf: undefined,
  }
}
