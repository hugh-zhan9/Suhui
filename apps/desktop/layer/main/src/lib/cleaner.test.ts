import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  loggerInfo: vi.fn(),
  storeGet: vi.fn(),
  userDataDir: "",
}))

vi.mock("@suhui/shared/bridge", () => ({
  callWindowExpose: vi.fn(),
}))
vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => mocks.userDataDir),
  },
  dialog: {
    showMessageBox: vi.fn(),
  },
}))
vi.mock("~/helper", () => ({
  getIconPath: () => "",
}))
vi.mock("~/logger", () => ({
  logger: {
    error: vi.fn(),
    info: mocks.loggerInfo,
  },
}))
vi.mock("~/manager/window", () => ({
  WindowManager: {
    getMainWindow: vi.fn(),
  },
}))
vi.mock("./i18n", () => ({
  t: (key: string) => key,
}))
vi.mock("./store", () => ({
  StoreKey: {
    CacheSizeLimit: "cacheSizeLimit",
  },
  store: {
    get: mocks.storeGet,
  },
}))

const { clearCacheCronJob, getCacheDir, getCacheSize } = await import("./cleaner")

const createSizedFile = async (filePath: string, size: number, mtimeMs: number) => {
  await fsp.writeFile(filePath, "")
  await fsp.truncate(filePath, size)
  const time = new Date(mtimeMs)
  await fsp.utimes(filePath, time, time)
}

describe("HTTP cache cleaner", () => {
  let tempDir = ""

  beforeEach(async () => {
    vi.clearAllMocks()
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "suhui-cleaner-test-"))
    mocks.userDataDir = tempDir
  })

  afterEach(async () => {
    vi.useRealTimers()
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true })
    }
  })

  it("uses capitalized Cache directory under userData", async () => {
    const cacheDir = getCacheDir()
    expect(cacheDir).toBe(path.join(tempDir, "Cache"))

    await fsp.mkdir(path.join(cacheDir, "Cache_Data"), { recursive: true })
    await createSizedFile(path.join(cacheDir, "Cache_Data", "f_000001"), 4096, 1000)

    expect(await getCacheSize()).toBe(4096)
  })

  it("evicts oldest cache entries down to 50MB below limit while keeping index files", async () => {
    const dataDir = path.join(getCacheDir(), "Cache_Data")
    await fsp.mkdir(dataDir, { recursive: true })

    const mb = 1024 * 1024
    // Limit = 60 MB. Total = 62 MB -> target cleanup = (62 - 60) + 50 = 52 MB.
    // Oldest entry (30 MB) + middle entry (25 MB) = 55 MB >= 52 MB evicted;
    // newest entry (6 MB) and index (1 MB) must stay.
    await createSizedFile(path.join(dataDir, "index"), 1 * mb, 1000)
    await createSizedFile(path.join(dataDir, "f_oldest"), 30 * mb, 2000)
    await createSizedFile(path.join(dataDir, "f_middle"), 25 * mb, 3000)
    await createSizedFile(path.join(dataDir, "f_newest"), 6 * mb, 4000)

    vi.useFakeTimers()
    mocks.storeGet.mockReturnValue(60)
    const stop = clearCacheCronJob()
    try {
      vi.advanceTimersByTime(10 * 60 * 1000)
      vi.useRealTimers()
      await vi.waitFor(() => {
        expect(mocks.loggerInfo).toHaveBeenCalledWith(`Cleaned ${55 * mb} bytes cache`)
      })
    } finally {
      stop()
    }

    const remaining = (await fsp.readdir(dataDir)).sort()
    expect(remaining).toEqual(["f_newest", "index"])
  })
})
