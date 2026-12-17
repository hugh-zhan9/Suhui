import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { acquireDataDirLock } from "./data-dir-lock"
import { createNodeRuntime } from "./node-runtime"

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "suhui-runtime-"))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

describe("Node runtime", () => {
  it("persists settings to a private config file across runtime instances", () => {
    const runtime = createNodeRuntime({ dataDir })
    expect(runtime.getAppearance()).toBe("system")
    runtime.setAppearance("dark")
    runtime.store.set("cacheSizeLimit", 512)

    const configPath = join(dataDir, "config.json")
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
      appearance: "dark",
      cacheSizeLimit: 512,
    })
    expect(statSync(configPath).mode & 0o777).toBe(0o600)

    const restarted = createNodeRuntime({ dataDir })
    expect(restarted.getAppearance()).toBe("dark")
    expect(restarted.store.get("cacheSizeLimit")).toBe(512)
    restarted.store.delete("cacheSizeLimit")
    expect(createNodeRuntime({ dataDir }).store.get("cacheSizeLimit")).toBeUndefined()
  })

  it("generates a private key lazily and decrypts with it after restart", () => {
    vi.stubEnv("SUHUI_SECRET_KEY", undefined)
    const runtime = createNodeRuntime({ dataDir })
    const keyPath = join(dataDir, ".secret-key")
    expect(runtime.isSecretEncryptionAvailable()).toBe(true)
    expect(existsSync(keyPath)).toBe(false)

    const ciphertext = runtime.encryptSecret("翻译 API key")
    expect(ciphertext).toMatch(/^v1:/)
    expect(readFileSync(keyPath, "utf8")).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(keyPath).mode & 0o777).toBe(0o600)
    expect(createNodeRuntime({ dataDir }).decryptSecret(ciphertext)).toBe("翻译 API key")
  })

  it("rejects tampered ciphertext and decryption with a different key", () => {
    const runtime = createNodeRuntime({ dataDir, secretKey: "explicit-key" })
    const ciphertext = runtime.encryptSecret("translation key")
    expect(runtime.decryptSecret(ciphertext)).toBe("translation key")
    expect(existsSync(join(dataDir, ".secret-key"))).toBe(false)

    const bytes = Buffer.from(ciphertext.slice(3), "base64")
    bytes[28] = bytes[28]! ^ 1
    expect(() => runtime.decryptSecret(`v1:${bytes.toString("base64")}`)).toThrow()
    const other = createNodeRuntime({ dataDir, secretKey: "different-key" })
    expect(() => other.decryptSecret(ciphertext)).toThrow()
  })
})

describe("data directory lock", () => {
  it("reports an active owner and allows acquisition after release", () => {
    const first = acquireDataDirLock(dataDir, { mode: "server", host: "127.0.0.1", port: 3333 })
    expect(first.acquired).toBe(true)
    if (!first.acquired) throw new Error("Expected to acquire the lock")

    expect(acquireDataDirLock(`${dataDir}/.`, { mode: "desktop" })).toEqual({
      acquired: false,
      owner: {
        pid: process.pid,
        hostname: hostname(),
        mode: "server",
        host: "127.0.0.1",
        port: 3333,
        startedAt: expect.any(String),
      },
    })
    first.release()
    expect(existsSync(first.lockPath)).toBe(false)
    const second = acquireDataDirLock(dataDir, { mode: "desktop" })
    expect(second.acquired).toBe(true)
    if (second.acquired) second.release()
  })

  it("reclaims a stale lock with the same PID and hostname", () => {
    const lockPath = join(dataDir, ".suhui-server.lock")
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, hostname: hostname(), mode: "desktop" }),
    )
    const lock = acquireDataDirLock(dataDir, { mode: "server" })
    expect(lock.acquired).toBe(true)
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ mode: "server" })
    if (lock.acquired) lock.release()
  })

  it("keeps a lock owned by a process that denies the liveness probe", () => {
    const lockPath = join(dataDir, ".suhui-server.lock")
    const owner = { pid: process.pid, mode: "server", startedAt: new Date().toISOString() }
    writeFileSync(lockPath, JSON.stringify(owner))
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("Permission denied"), { code: "EPERM" })
    })

    expect(acquireDataDirLock(dataDir, { mode: "desktop" })).toEqual({ acquired: false, owner })
  })

  it("replaces a dead owner's lock and releases the replacement", () => {
    const deadPid = 12345
    const lockPath = join(dataDir, ".suhui-server.lock")
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, mode: "server" }))
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" })
    })

    const lock = acquireDataDirLock(dataDir, { mode: "desktop" })
    expect(probe).toHaveBeenCalledWith(deadPid, 0)
    expect(lock.acquired).toBe(true)
    if (!lock.acquired) throw new Error("Expected to replace the stale lock")
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({
      pid: process.pid,
      mode: "desktop",
    })
    lock.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  it("replaces a malformed lock and leaves another owner's lock alone on release", () => {
    const lockPath = join(dataDir, ".suhui-server.lock")
    writeFileSync(lockPath, "{")
    expect(acquireDataDirLock(dataDir, { mode: "server" })).toEqual({
      acquired: false,
      owner: null,
    })
    const stale = (Date.now() - 2000) / 1000
    utimesSync(lockPath, stale, stale)
    const lock = acquireDataDirLock(dataDir, { mode: "server" })
    expect(lock.acquired).toBe(true)
    if (!lock.acquired) throw new Error("Expected to replace the malformed lock")

    writeFileSync(lockPath, JSON.stringify({ pid: process.pid + 1 }))
    lock.release()
    expect(existsSync(lockPath)).toBe(true)
  })
})
