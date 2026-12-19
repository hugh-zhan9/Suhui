import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { createElectronRuntime } from "./electron-runtime"
import { isLocalSecretCipher } from "./local-secret"
import { createNodeRuntime } from "./node-runtime"

describe("local app-data secret storage", () => {
  const dirs: string[] = []
  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "suhui-local-secret-"))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("encrypts and decrypts in Electron using app userData without invoking safeStorage", () => {
    const userData = makeDir()
    const encryptString = vi.fn(() => {
      throw new Error("should not call safeStorage.encryptString")
    })
    const decryptString = vi.fn(() => {
      throw new Error("should not call safeStorage.decryptString")
    })
    const isEncryptionAvailable = vi.fn(() => false)
    const mockElectron = {
      app: { getPath: () => userData },
      safeStorage: { isEncryptionAvailable, encryptString, decryptString },
    } as unknown as typeof import("electron")

    const runtime1 = createElectronRuntime({ electron: mockElectron })
    expect(runtime1.isSecretEncryptionAvailable()).toBe(true)

    const cipher = runtime1.encryptSecret("sk-live-secret-key")
    expect(isLocalSecretCipher(cipher)).toBe(true)
    expect(cipher).not.toContain("sk-live-secret-key")
    expect(statSync(join(userData, ".secret-key")).mode & 0o777).toBe(0o600)

    // Survives app restart and is directly readable by standalone Node server too.
    const runtime2 = createElectronRuntime({ electron: mockElectron })
    expect(runtime2.decryptSecret(cipher)).toBe("sk-live-secret-key")
    expect(createNodeRuntime({ dataDir: userData }).decryptSecret(cipher)).toBe(
      "sk-live-secret-key",
    )

    expect(encryptString).not.toHaveBeenCalled()
    expect(decryptString).not.toHaveBeenCalled()
    expect(isEncryptionAvailable).not.toHaveBeenCalled()
  })

  it("falls back to safeStorage only when reading a legacy non-v1 ciphertext", () => {
    const userData = makeDir()
    const decryptString = vi.fn((buf: Buffer) => buf.toString().replace(/^legacy:/, ""))
    const mockElectron = {
      app: { getPath: () => userData },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: vi.fn(),
        decryptString,
      },
    } as unknown as typeof import("electron")

    const runtime = createElectronRuntime({ electron: mockElectron })
    const legacyCipher = Buffer.from("legacy:old-key").toString("base64")
    expect(runtime.decryptSecret(legacyCipher)).toBe("old-key")
    expect(decryptString).toHaveBeenCalledOnce()
  })
})
