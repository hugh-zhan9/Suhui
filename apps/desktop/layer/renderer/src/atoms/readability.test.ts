import { expect, it, vi } from "vitest"

import {
  getFeedReadabilityMap,
  hydrateFeedReadability,
  setFeedReadabilityPreference,
  shouldAutoEnableReadability,
} from "./readability"

const { getFeedReadability, setFeedReadability } = vi.hoisted(() => ({
  getFeedReadability: vi.fn(),
  setFeedReadability: vi.fn(),
}))

vi.mock("~/lib/client", () => ({
  ipcServices: { setting: { getFeedReadability, setFeedReadability } },
}))
vi.mock("@suhui/store/runtime", () => ({ runtimeClient: {} }))

it("enables readability for missing content and a 72-character RSS summary", () => {
  expect(shouldAutoEnableReadability()).toBe(true)
  expect(shouldAutoEnableReadability(`<p>${"文".repeat(72)}</p>`)).toBe(true)
})

it("measures decoded text without tags, hidden elements or repeated whitespace", () => {
  const hidden = "x".repeat(600)
  expect(
    shouldAutoEnableReadability(
      `<script>${hidden}</script><style>${hidden}</style><noscript>${hidden}</noscript>` +
        ` <p>${"字".repeat(498)}${"&nbsp;".repeat(50)}   </p>`,
    ),
  ).toBe(true)
  expect(shouldAutoEnableReadability(`<p>${"文".repeat(500)}</p>`)).toBe(false)
})

it.each(["阅读全文 »", "...", "[ … ]", "Read more →", "&#x2026;", "&#8230;", "&hellip;"])(
  "identifies a long summary ending in %s",
  (ending) => {
    expect(shouldAutoEnableReadability(`<p>${"文".repeat(500)} ${ending}</p>`)).toBe(true)
  },
)

it("hydrates preferences and immediately updates the cache when a choice is saved", async () => {
  const storage = new Map<string, string>()
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  })
  getFeedReadability.mockResolvedValue({ first: true, second: false })
  try {
    await hydrateFeedReadability()
    expect(getFeedReadabilityMap()).toEqual({ first: true, second: false })

    const saving = setFeedReadabilityPreference("first", false)
    expect(getFeedReadabilityMap()).toEqual({ first: false, second: false })
    expect(storage.get("suhui:feed-readability")).toBe('{"first":false,"second":false}')
    await saving
    expect(setFeedReadability).toHaveBeenCalledWith({ feedId: "first", enabled: false })

    await setFeedReadabilityPreference("second", null)
    expect(getFeedReadabilityMap()).toEqual({ first: false })
    expect(setFeedReadability).toHaveBeenCalledWith({ feedId: "second", enabled: null })
  } finally {
    vi.unstubAllGlobals()
  }
})
