import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { ApplyEntryActions } from "./ApplyEntryActions"

const { enableEntryReadability, entry, preferences, shouldAutoEnableReadability } = vi.hoisted(
  () => ({
    enableEntryReadability: vi.fn(),
    entry: { feedId: "feed", url: "https://example.com/article", content: "<p>RSS summary</p>" },
    preferences: {} as Record<string, boolean>,
    shouldAutoEnableReadability: vi.fn(() => true),
  }),
)

vi.mock("@suhui/store/entry/hooks", () => ({
  useEntry: (_id: string, selector: (value: typeof entry) => unknown) => selector(entry),
}))
vi.mock("~/atoms/readability", () => ({
  shouldAutoEnableReadability,
  useFeedReadabilityMap: () => preferences,
}))
vi.mock("~/atoms/source-content", () => ({ enableShowSourceContent: vi.fn() }))
vi.mock("~/hooks/biz/useEntryActions", () => ({ enableEntryReadability }))

let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal("window", document.defaultView!)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  enableEntryReadability.mockClear()
  shouldAutoEnableReadability.mockClear()
  entry.url = "https://example.com/article"
  delete preferences.feed
  root = createRoot(document.createElement("div"))
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})

it("waits for RSS detail and enables readability only once per opening", async () => {
  await act(async () => root.render(<ApplyEntryActions entryId="entry" isContentPending />))
  expect(shouldAutoEnableReadability).not.toHaveBeenCalled()
  expect(enableEntryReadability).not.toHaveBeenCalled()

  await act(async () => root.render(<ApplyEntryActions entryId="entry" />))
  expect(shouldAutoEnableReadability).toHaveBeenCalledExactlyOnceWith(entry.content, entry.url)
  expect(enableEntryReadability).toHaveBeenCalledExactlyOnceWith({
    id: "entry",
    url: entry.url,
    silent: true,
  })

  await act(async () => root.render(<ApplyEntryActions entryId="entry" />))
  expect(enableEntryReadability).toHaveBeenCalledTimes(1)
})

it("respects a saved off choice and applies a saved on choice while detail is pending", async () => {
  preferences.feed = false
  await act(async () => root.render(<ApplyEntryActions entryId="entry" />))
  expect(shouldAutoEnableReadability).not.toHaveBeenCalled()
  expect(enableEntryReadability).not.toHaveBeenCalled()

  preferences.feed = true
  await act(async () => root.render(<ApplyEntryActions entryId="entry" isContentPending />))
  expect(enableEntryReadability).toHaveBeenCalledExactlyOnceWith({
    id: "entry",
    url: entry.url,
    silent: true,
  })
})

it("skips a malformed HTTP URL even when readability is preferred", async () => {
  preferences.feed = true
  entry.url = "https://"
  await act(async () => root.render(<ApplyEntryActions entryId="entry" />))
  expect(enableEntryReadability).not.toHaveBeenCalled()
})
