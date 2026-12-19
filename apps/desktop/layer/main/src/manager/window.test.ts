import { EventEmitter } from "node:events"

import type { BrowserWindow } from "electron"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  ask: vi.fn(),
  browserWindowOptions: [] as Array<Record<string, unknown>>,
  createdWindows: [] as Array<any>,
  getDisplayMatching: vi.fn(),
  getPrimaryDisplay: vi.fn(),
  openExternal: vi.fn(),
  storeGet: vi.fn(),
  storeSet: vi.fn(),
}))

class FakeWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() })
  center = vi.fn()
  focus = vi.fn()
  getBounds = vi.fn(() => ({ x: 10, y: 20, width: 1200, height: 800 }))
  getNormalBounds = vi.fn(() => ({ x: 30, y: 40, width: 1000, height: 700 }))
  isDestroyed = () => false
  isMaximized = vi.fn(() => false)
  loadURL = vi.fn()
  maximize = vi.fn()
  show = vi.fn()
}

vi.mock("@electron-toolkit/utils", () => ({ is: { dev: false } }))
vi.mock("@suhui/shared", () => ({ LEGACY_APP_PROTOCOL: "suhui" }))
vi.mock("@suhui/shared/bridge", () => ({
  callWindowExpose: () => ({ dialog: { ask: mocks.ask } }),
  WindowState: {},
}))
vi.mock("@suhui/shared/constants", () => ({ APP_PROTOCOL: "suhui", DEV: false }))
vi.mock("electron", () => ({
  BrowserWindow: class {
    constructor(options: Record<string, unknown>) {
      mocks.browserWindowOptions.push(options)
      const win = new FakeWindow()
      mocks.createdWindows.push(win)
      return win
    }
  },
  screen: {
    getDisplayMatching: mocks.getDisplayMatching,
    getPrimaryDisplay: mocks.getPrimaryDisplay,
  },
  shell: { openExternal: mocks.openExternal },
}))
vi.mock("~/env", () => ({ isWindows: false }))
vi.mock("~/helper", () => ({
  filePathToAppUrl: (filePath: string) => `app://suhui.io${filePath}`,
  getIconPath: () => "",
}))
vi.mock("~/lib/i18n", () => ({ t: (key: string) => key }))
vi.mock("~/lib/store", () => ({ store: { get: mocks.storeGet, set: mocks.storeSet } }))
vi.mock("~/lib/tray", () => ({ getTrayConfig: () => false }))
vi.mock("~/lib/utils", () => ({ refreshBound: vi.fn() }))
vi.mock("~/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), log: vi.fn(), warn: vi.fn() },
}))
vi.mock("~/manager/window-diagnostics", () => ({ snapshotBrowserWindow: vi.fn() }))
vi.mock("~/updater/hot-updater", () => ({ loadDynamicRenderEntry: vi.fn() }))

const { WindowManager } = await import("./window")

describe("main window navigation", () => {
  const navigate = (url: string) => {
    const window = new FakeWindow()
    const bindEvents = Reflect.get(WindowManager, "bindEvents") as (window: BrowserWindow) => void
    bindEvents.call(WindowManager, window as unknown as BrowserWindow)

    const event = { preventDefault: vi.fn() }
    window.webContents.emit("will-navigate", event, url)
    return event
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.ask.mockResolvedValue(true)
  })

  it("keeps the app's own pages, e.g. on a reload", () => {
    const event = navigate("app://suhui.io/Applications/溯洄.app/renderer/index.html#/timeline")

    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(mocks.openExternal).not.toHaveBeenCalled()
  })

  it("opens web pages in the browser instead of the window", () => {
    const event = navigate("https://example.com/suhui-nav-test")

    expect(event.preventDefault).toHaveBeenCalled()
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/suhui-nav-test")
  })

  it("blocks other local pages", () => {
    for (const url of ["app://other.host/tmp/page.html", "file:///tmp/page.html", "not a url"]) {
      const event = navigate(url)
      expect(event.preventDefault).toHaveBeenCalled()
    }
    expect(mocks.openExternal).not.toHaveBeenCalled()
  })

  it("leaves the app's deep links to the system", () => {
    const event = navigate("suhui://feed?id=1")

    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it("asks before opening another app", async () => {
    const event = navigate("mailto:someone@example.com")

    expect(event.preventDefault).toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(mocks.openExternal).toHaveBeenCalledWith("mailto:someone@example.com")
    })
    expect(mocks.ask).toHaveBeenCalledTimes(1)
  })
})

describe("main window state", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.browserWindowOptions.length = 0
    mocks.createdWindows.length = 0
    mocks.getPrimaryDisplay.mockReturnValue({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      workAreaSize: { width: 1440, height: 900 },
    })
    mocks.getDisplayMatching.mockReturnValue({
      workArea: { x: 1440, y: 0, width: 2560, height: 1440 },
      workAreaSize: { width: 2560, height: 1440 },
    })
  })

  it("saves the current bounds of a window that is not maximized", () => {
    const window = new FakeWindow()
    WindowManager.saveMainWindowState(window as unknown as BrowserWindow)

    expect(mocks.storeSet).toHaveBeenCalledWith("windowState", {
      x: 10,
      y: 20,
      width: 1200,
      height: 800,
      isMaximized: false,
    })
  })

  it("saves the bounds a maximized window returns to", () => {
    const window = new FakeWindow()
    window.isMaximized.mockReturnValue(true)
    WindowManager.saveMainWindowState(window as unknown as BrowserWindow)

    expect(mocks.storeSet).toHaveBeenCalledWith("windowState", {
      x: 30,
      y: 40,
      width: 1000,
      height: 700,
      isMaximized: true,
    })
  })

  it("maximizes a window saved as maximized only the first time it is shown", () => {
    const window = new FakeWindow()
    const maximizeOnFirstShow = Reflect.get(WindowManager, "maximizeOnFirstShow") as WeakSet<object>
    maximizeOnFirstShow.add(window)

    WindowManager.showMainWindow(window as unknown as BrowserWindow)
    WindowManager.showMainWindow(window as unknown as BrowserWindow)

    expect(window.show).toHaveBeenCalledTimes(2)
    expect(window.maximize).toHaveBeenCalledTimes(1)
  })

  it("reopens on the saved secondary display without shrinking or re-centering, and maximizes on first show", () => {
    mocks.storeGet.mockReturnValue({
      x: 1600,
      y: 120,
      width: 2000,
      height: 1200,
      isMaximized: true,
    })

    const window = WindowManager.createMainWindow() as unknown as FakeWindow

    expect(mocks.getDisplayMatching).toHaveBeenCalledWith({
      x: 1600,
      y: 120,
      width: 2000,
      height: 1200,
    })
    expect(mocks.browserWindowOptions[0]).toMatchObject({
      x: 1600,
      y: 120,
      width: 2000,
      height: 1200,
    })

    window.emit("ready-to-show")

    expect(window.center).not.toHaveBeenCalled()
    expect(window.show).toHaveBeenCalledTimes(1)
    expect(window.maximize).toHaveBeenCalledTimes(1)
    expect(window.focus).toHaveBeenCalledTimes(1)
  })

  it("centers a fresh window without saved coordinates on ready-to-show", () => {
    mocks.storeGet.mockReturnValue(undefined)

    const window = WindowManager.createMainWindow() as unknown as FakeWindow

    expect(mocks.getDisplayMatching).not.toHaveBeenCalled()
    expect(mocks.browserWindowOptions[0]).toMatchObject({
      width: 1440,
      height: 900,
      x: undefined,
      y: undefined,
    })

    window.emit("ready-to-show")

    expect(window.center).toHaveBeenCalledTimes(1)
    expect(window.show).toHaveBeenCalledTimes(1)
    expect(window.maximize).not.toHaveBeenCalled()
  })
})
