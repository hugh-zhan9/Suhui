import fsp from "node:fs/promises"
import os from "node:os"

import path from "pathe"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { StoreKey } from "~/lib/store"

import { AppService } from "./app"

const mocks = vi.hoisted(() => ({
  appGetPath: vi.fn(() => "/mock/downloads"),
  showOpenDialog: vi.fn(),
  openPath: vi.fn(),
  storeGet: vi.fn(),
  storeSet: vi.fn(),
  downloadImageBatch: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("electron", () => ({
  app: {
    getPath: mocks.appGetPath,
    getVersion: vi.fn(() => "1.0.0"),
    getAppPath: vi.fn(() => "/tmp"),
    getLoginItemSettings: vi.fn(() => ({ wasOpenedAsHidden: false })),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  clipboard: {
    readText: vi.fn(() => ""),
  },
  dialog: {
    showOpenDialog: mocks.showOpenDialog,
    showSaveDialog: vi.fn(),
  },
  session: {
    defaultSession: {
      clearCache: vi.fn(),
    },
  },
  shell: {
    openPath: mocks.openPath,
    openExternal: vi.fn(),
  },
}))

vi.mock("@suhui/shared/bridge", () => ({
  callWindowExpose: vi.fn(() => ({
    toast: {
      success: mocks.toastSuccess,
      error: mocks.toastError,
    },
  })),
}))

vi.mock("@suhui/shared/constants", () => ({
  DEV: false,
  MODE: "production",
  ModeEnum: {
    production: "production",
    development: "development",
    staging: "staging",
  },
}))

vi.mock("electron-ipc-decorator", () => ({
  IpcMethod: () => () => {},
  IpcService: class {},
}))

vi.mock("~/application/pdf/service", () => ({
  pdfApplicationService: {
    renderEntryPdf: vi.fn(),
  },
}))

vi.mock("~/lib/batch-image-download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/lib/batch-image-download")>()
  return {
    ...actual,
    downloadImageBatch: mocks.downloadImageBatch,
  }
})

vi.mock("~/lib/store", () => ({
  StoreKey: {
    CacheSizeLimit: "cacheSizeLimit",
    DbConfigOverride: "dbConfigOverride",
    LastImageDownloadDir: "lastImageDownloadDir",
  },
  store: {
    get: mocks.storeGet,
    set: mocks.storeSet,
    delete: vi.fn(),
  },
}))

vi.mock("~/manager/app", () => ({
  AppManager: {},
}))

vi.mock("~/manager/db", () => ({
  DBManager: {
    getEffectiveConfig: vi.fn(),
    getDefaultSqlitePath: vi.fn(),
    getStatus: vi.fn(),
    switchDatabase: vi.fn(),
  },
}))

vi.mock("~/manager/db-config-view", () => ({
  buildDbConfigView: vi.fn(),
}))

vi.mock("~/manager/env-loader", () => ({
  getDesktopEnvInfo: vi.fn(),
}))

vi.mock("~/manager/window", () => ({
  WindowManager: {},
}))

vi.mock("~/updater/hot-updater", () => ({
  cleanupOldRender: vi.fn(),
  loadDynamicRenderEntry: vi.fn(),
}))

vi.mock("~/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    verbose: vi.fn(),
  },
  revealLogFile: vi.fn(),
}))

vi.mock("../../lib/download", () => ({
  downloadFile: vi.fn(),
}))

vi.mock("./ready-to-show", () => ({
  shouldShowMainWindowOnReady: vi.fn(() => true),
}))

function createMockContext(ownerWindow?: Record<string, unknown> | null) {
  const resolvedWindow = ownerWindow === undefined ? { id: 1 } : ownerWindow
  return {
    sender: {
      getOwnerBrowserWindow: () => resolvedWindow,
    },
  } as any
}

describe("AppService batch image download IPC", () => {
  let tmpRoot: string

  beforeEach(async () => {
    vi.clearAllMocks()
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "suhui-app-ipc-images-"))
    mocks.appGetPath.mockReturnValue(tmpRoot)
    mocks.storeGet.mockReturnValue(null)
    mocks.openPath.mockResolvedValue("")
  })

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  })

  it("returns empty result without opening a dialog when no valid URLs exist", async () => {
    const service = new AppService()

    const result = await service.downloadImages(createMockContext(), {
      urls: ["file:///etc/passwd", "javascript:alert(1)", ""],
      folderName: "Ignored",
    })

    expect(result).toEqual({
      canceled: false,
      directory: null,
      total: 0,
      succeeded: 0,
      failed: 0,
      failedUrls: [],
    })
    expect(mocks.showOpenDialog).not.toHaveBeenCalled()
    expect(mocks.downloadImageBatch).not.toHaveBeenCalled()
  })

  it("returns canceled result without persisting store or downloading when folder picker is canceled", async () => {
    const service = new AppService()
    const ownerWindow = { id: 7 }
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })

    const result = await service.downloadImages(createMockContext(ownerWindow), {
      urls: [
        "https://cdn.example.com/1.jpg",
        "https://cdn.example.com/1.jpg",
        "https://cdn.example.com/2.webp",
      ],
      folderName: "My Gallery",
    })

    expect(mocks.showOpenDialog).toHaveBeenCalledWith(ownerWindow, {
      title: "选择图片保存目录",
      buttonLabel: "保存到此文件夹",
      defaultPath: tmpRoot,
      properties: ["openDirectory", "createDirectory"],
    })
    expect(result).toEqual({
      canceled: true,
      directory: null,
      total: 2,
      succeeded: 0,
      failed: 0,
      failedUrls: [],
    })
    expect(mocks.storeSet).not.toHaveBeenCalled()
    expect(mocks.downloadImageBatch).not.toHaveBeenCalled()
  })

  it("uses remembered LastImageDownloadDir when it exists and falls back to downloads if deleted", async () => {
    const service = new AppService()
    const rememberedDir = path.join(tmpRoot, "remembered")
    await fsp.mkdir(rememberedDir)
    mocks.storeGet.mockReturnValueOnce(rememberedDir)
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })

    await service.downloadImages(createMockContext({ id: 2 }), {
      urls: ["https://cdn.example.com/1.jpg"],
    })

    expect(mocks.showOpenDialog).toHaveBeenLastCalledWith(
      { id: 2 },
      expect.objectContaining({ defaultPath: rememberedDir }),
    )

    // Non-existent remembered directory falls back to app.getPath("downloads")
    mocks.storeGet.mockReturnValueOnce(path.join(tmpRoot, "does-not-exist"))
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })

    await service.downloadImages(createMockContext({ id: 2 }), {
      urls: ["https://cdn.example.com/1.jpg"],
    })

    expect(mocks.showOpenDialog).toHaveBeenLastCalledWith(
      { id: 2 },
      expect.objectContaining({ defaultPath: tmpRoot }),
    )
  })

  it("persists chosen parentDir, runs downloadImageBatch, approves returned folder, and does not double-toast", async () => {
    const service = new AppService()
    const chosenParent = path.join(tmpRoot, "chosen-parent")
    const createdSubfolder = path.join(chosenParent, "Article Photos")
    await fsp.mkdir(createdSubfolder, { recursive: true })

    mocks.showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: [chosenParent],
    })
    mocks.downloadImageBatch.mockResolvedValueOnce({
      canceled: false,
      directory: createdSubfolder,
      total: 2,
      succeeded: 2,
      failed: 0,
      failedUrls: [],
    })

    const result = await service.downloadImages(createMockContext({ id: 3 }), {
      urls: [
        "https://cdn.example.com/a.webp",
        "data:image/png;base64,AA==",
        "https://cdn.example.com/b.jpg",
      ],
      folderName: "Article Photos",
      refererUrl: "https://blog.example.com/post/1",
    })

    expect(mocks.storeSet).toHaveBeenCalledWith(StoreKey.LastImageDownloadDir, chosenParent)
    expect(mocks.downloadImageBatch).toHaveBeenCalledWith({
      urls: ["https://cdn.example.com/a.webp", "https://cdn.example.com/b.jpg"],
      parentDir: chosenParent,
      folderName: "Article Photos",
      refererUrl: "https://blog.example.com/post/1",
    })
    expect(result.directory).toBe(createdSubfolder)
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()

    // Approved folder can be opened via openDownloadedFolder
    const opened = await service.openDownloadedFolder(createMockContext(), createdSubfolder)
    expect(opened).toBe(true)
    expect(mocks.openPath).toHaveBeenCalledWith(path.resolve(createdSubfolder))
  })

  it("rejects arbitrary unapproved folders and deleted/non-directory paths in openDownloadedFolder", async () => {
    const service = new AppService()
    const unapprovedDir = path.join(tmpRoot, "unapproved-folder")
    await fsp.mkdir(unapprovedDir)

    expect(await service.openDownloadedFolder(createMockContext(), unapprovedDir)).toBe(false)
    expect(await service.openDownloadedFolder(createMockContext(), "/etc")).toBe(false)
    expect(await service.openDownloadedFolder(createMockContext(), "")).toBe(false)
    expect(await service.openDownloadedFolder(createMockContext(), null as unknown as string)).toBe(
      false,
    )
    expect(mocks.openPath).not.toHaveBeenCalled()

    // Approve a folder, then delete it — openDownloadedFolder must reject it
    const ephemeralDir = path.join(tmpRoot, "ephemeral")
    await fsp.mkdir(ephemeralDir)
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [tmpRoot] })
    mocks.downloadImageBatch.mockResolvedValueOnce({
      canceled: false,
      directory: ephemeralDir,
      total: 1,
      succeeded: 1,
      failed: 0,
      failedUrls: [],
    })
    await service.downloadImages(createMockContext(), {
      urls: ["https://cdn.example.com/1.jpg"],
    })
    await fsp.rm(ephemeralDir, { recursive: true, force: true })

    expect(await service.openDownloadedFolder(createMockContext(), ephemeralDir)).toBe(false)
    expect(mocks.openPath).not.toHaveBeenCalled()
  })

  it("returns false when shell.openPath returns a non-empty error string", async () => {
    const service = new AppService()
    const targetDir = path.join(tmpRoot, "shell-fail")
    await fsp.mkdir(targetDir)

    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [tmpRoot] })
    mocks.downloadImageBatch.mockResolvedValueOnce({
      canceled: false,
      directory: targetDir,
      total: 1,
      succeeded: 1,
      failed: 0,
      failedUrls: [],
    })
    await service.downloadImages(createMockContext(), {
      urls: ["https://cdn.example.com/1.jpg"],
    })

    mocks.openPath.mockResolvedValueOnce("Failed to open path")
    expect(await service.openDownloadedFolder(createMockContext(), targetDir)).toBe(false)
  })

  it("bounds session-approved folders to the 50 most recent paths", async () => {
    const service = new AppService()
    const createdDirs: string[] = []

    for (let i = 0; i < 51; i++) {
      const dir = path.join(tmpRoot, `folder-${i}`)
      await fsp.mkdir(dir)
      createdDirs.push(dir)

      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [tmpRoot] })
      mocks.downloadImageBatch.mockResolvedValueOnce({
        canceled: false,
        directory: dir,
        total: 1,
        succeeded: 1,
        failed: 0,
        failedUrls: [],
      })

      await service.downloadImages(createMockContext(), {
        urls: [`https://cdn.example.com/${i}.jpg`],
      })
    }

    // Oldest (index 0) was evicted; newest (index 50) remains approved
    expect(await service.openDownloadedFolder(createMockContext(), createdDirs[0]!)).toBe(false)
    expect(await service.openDownloadedFolder(createMockContext(), createdDirs[50]!)).toBe(true)
    expect(mocks.openPath).toHaveBeenCalledTimes(1)
    expect(mocks.openPath).toHaveBeenCalledWith(path.resolve(createdDirs[50]!))
  })
})
