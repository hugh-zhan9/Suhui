import { act, createElement, Fragment } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"

import {
  getNetworkStatus,
  NetworkStatus,
  setNetworkStatus,
  subscribeNetworkStatus,
} from "~/atoms/network"
import { NetworkStatusIndicator } from "~/modules/app/NetworkStatusIndicator"

import { LocalFeedRefreshSyncProvider } from "./local-feed-refresh-sync-provider"

const { hydrateFeedReadability, refreshEntryAnnotations, invalidateQueries } = vi.hoisted(() => ({
  hydrateFeedReadability: vi.fn(),
  refreshEntryAnnotations: vi.fn(),
  invalidateQueries: vi.fn(),
}))

vi.mock("@suhui/store/context", () => ({ queryClient: () => ({ invalidateQueries }) }))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("~/atoms/readability", () => ({ hydrateFeedReadability }))
vi.mock("~/lib/local-feed-refresh-sync", () => ({ syncLocalFeedRefreshCompleted: vi.fn() }))
vi.mock("~/modules/entry-content/hooks/useEntryAnnotations", () => ({ refreshEntryAnnotations }))

const setupIpc = () => {
  const domWindow = document.defaultView!
  const dispose = vi.fn()
  const on = vi.fn((_channel: string, _listener: (...args: any[]) => void) => dispose)
  Object.defineProperty(domWindow, "electron", {
    configurable: true,
    value: { ipcRenderer: { on } },
  })
  vi.stubGlobal("window", domWindow)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  return { domWindow, on, dispose }
}

afterEach(() => {
  Reflect.deleteProperty(document.defaultView!, "electron")
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it("hydrates feed preferences on mount and refreshes desktop state on IPC events", async () => {
  const { domWindow, on, dispose } = setupIpc()
  const queueUpdated = vi.fn()
  const vocabUpdated = vi.fn()
  domWindow.addEventListener("suhui:reading-queue-updated", queueUpdated)
  domWindow.addEventListener("suhui:vocab-updated", vocabUpdated)
  const root = createRoot(document.createElement("div"))

  try {
    await act(async () => root.render(createElement(LocalFeedRefreshSyncProvider)))
    expect(hydrateFeedReadability).toHaveBeenCalledTimes(1)
    const listener = on.mock.calls.find(([channel]) => channel === "remote-data-updated")![1]
    listener({}, "annotations.updated", { entryId: "entry" })
    expect(refreshEntryAnnotations).toHaveBeenCalledExactlyOnceWith("entry")
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["annotation-library"] })

    listener({}, "reading-queue.updated", {})
    expect(queueUpdated).toHaveBeenCalledTimes(1)

    listener({}, "vocab.updated", { vocabId: "v1" })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["vocab-library"] })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["vocab-due-count"] })
    expect(vocabUpdated).toHaveBeenCalledTimes(1)

    listener({}, "settings.updated", {})
    expect(hydrateFeedReadability).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => root.unmount())
    domWindow.removeEventListener("suhui:reading-queue-updated", queueUpdated)
    domWindow.removeEventListener("suhui:vocab-updated", vocabUpdated)
  }
  expect(dispose).toHaveBeenCalledTimes(2)
})

it("hides the offline indicator after a successful refresh until the next offline event", async () => {
  const { on } = setupIpc()
  const container = document.createElement("div")
  const root = createRoot(container)
  const previousStatus = getNetworkStatus()
  const unsubscribe = subscribeNetworkStatus()

  try {
    window.dispatchEvent(new Event("offline"))
    await act(async () => {
      root.render(
        createElement(
          Fragment,
          null,
          createElement(LocalFeedRefreshSyncProvider),
          createElement(NetworkStatusIndicator),
        ),
      )
    })
    const listener = on.mock.calls.find(
      ([channel]) => channel === "local-feed-refresh-completed",
    )![1]
    expect(getNetworkStatus()).toBe(NetworkStatus.OFFLINE)
    expect(container.textContent).toContain("sync_indicator.offline")

    for (const payload of [
      { reason: "refresh", refreshed: 0, failed: 1 },
      { reason: "refresh", refreshed: -1 },
      { reason: "refresh" },
      { reason: "read", refreshed: 1 },
    ]) {
      await act(async () => listener({}, payload))
      expect(getNetworkStatus()).toBe(NetworkStatus.OFFLINE)
    }

    await act(async () => {
      listener({}, { reason: "refresh", refreshed: 1, failed: 1 })
      expect(getNetworkStatus()).toBe(NetworkStatus.ONLINE)
    })
    expect(container.firstChild).toBeNull()

    await act(async () => {
      window.dispatchEvent(new Event("offline"))
    })
    expect(getNetworkStatus()).toBe(NetworkStatus.OFFLINE)
    expect(container.textContent).toContain("sync_indicator.offline")
  } finally {
    await act(async () => root.unmount())
    unsubscribe()
    setNetworkStatus(previousStatus)
  }
})
