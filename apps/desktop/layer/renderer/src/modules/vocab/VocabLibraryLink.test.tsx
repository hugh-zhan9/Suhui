import appZhCn from "@locales/app/zh-CN.json"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { MemoryRouter, useLocation } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { VocabLibraryLink } from "./VocabLibraryLink"

const { useGeneralSettingKey, listDueForReview } = vi.hoisted(() => ({
  useGeneralSettingKey: vi.fn(),
  listDueForReview: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const raw = (appZhCn as Record<string, string>)[key] ?? key
      if (!params) return raw
      return raw.replaceAll(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ""))
    },
  }),
}))

vi.mock("~/atoms/settings/general", () => ({
  useGeneralSettingKey,
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    vocab: {
      listDueForReview,
    },
  },
}))

function CurrentPath() {
  return <output>{useLocation().pathname}</output>
}

describe("VocabLibraryLink", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal("window", document.defaultView)
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const settle = async () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

  it("renders nothing when vocabLearningEnabled is false", async () => {
    useGeneralSettingKey.mockReturnValue(false)
    listDueForReview.mockResolvedValue([{ id: "v1" }])

    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/timeline/articles/all"]}>
          <VocabLibraryLink />
        </MemoryRouter>,
      ),
    )
    await settle()

    expect(container.querySelector("a")).toBeNull()
    expect(listDueForReview).not.toHaveBeenCalled()
  })

  it("navigates to /vocabulary without bubbling, shows due badge, and refreshes on suhui:vocab-updated", async () => {
    useGeneralSettingKey.mockReturnValue(true)
    listDueForReview
      .mockResolvedValueOnce([{ id: "v1" }, { id: "v2" }, { id: "v3" }])
      .mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ id: `v${i}` })))
    const backHome = vi.fn()

    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/timeline/articles/all"]}>
          <div onClick={backHome}>
            <VocabLibraryLink />
          </div>
          <CurrentPath />
        </MemoryRouter>,
      ),
    )
    await settle()

    const link = container.querySelector("a")!
    expect(link).not.toBeNull()
    expect(link.textContent).toContain("词句本")
    expect(link.textContent).toContain("3")

    await act(async () => link.click())
    expect(container.querySelector("output")?.textContent).toBe("/vocabulary")
    expect(link.getAttribute("aria-current")).toBe("page")
    expect(backHome).not.toHaveBeenCalled()

    await act(async () => {
      window.dispatchEvent(new CustomEvent("suhui:vocab-updated"))
    })
    await settle()

    expect(listDueForReview).toHaveBeenCalledTimes(2)
    expect(link.textContent).toContain("99+")
  })
})
