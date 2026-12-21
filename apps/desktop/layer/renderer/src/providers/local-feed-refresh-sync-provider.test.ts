import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"

import { LocalFeedRefreshSyncProvider } from "./local-feed-refresh-sync-provider"

const { hydrateFeedReadability, refreshEntryAnnotations, invalidateQueries } = vi.hoisted(() => ({
  hydrateFeedReadability: vi.fn(),
  refreshEntryAnnotations: vi.fn(),
  invalidateQueries: vi.fn(),
}))

vi.mock("@suhui/store/context", () => ({ queryClient: () => ({ invalidateQueries }) }))
vi.mock("~/atoms/readability", () => ({ hydrateFeedReadability }))
vi.mock("~/lib/local-feed-refresh-sync", () => ({ syncLocalFeedRefreshCompleted: vi.fn() }))
vi.mock("~/modules/entry-content/hooks/useEntryAnnotations", () => ({ refreshEntryAnnotations }))

it("hydrates feed preferences on mount and refreshes desktop state on IPC events", async () => {
  const domWindow = document.defaultView!
  const dispose = vi.fn()
  const on = vi.fn((_channel: string, _listener: (...args: any[]) => void) => dispose)
  Object.defineProperty(domWindow, "electron", {
    configurable: true,
    value: { ipcRenderer: { on } },
  })
  vi.stubGlobal("window", domWindow)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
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
    Reflect.deleteProperty(domWindow, "electron")
    vi.unstubAllGlobals()
  }
  expect(dispose).toHaveBeenCalledTimes(2)
})
