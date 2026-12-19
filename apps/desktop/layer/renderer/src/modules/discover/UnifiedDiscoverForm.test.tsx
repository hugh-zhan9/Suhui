// @vitest-environment happy-dom

import { FeedViewType } from "@suhui/constants"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { detectInputType, UnifiedDiscoverForm } from "./UnifiedDiscoverForm"

vi.hoisted(() => {
  if (typeof document !== "undefined" && document.defaultView) {
    ;(globalThis as any).window = document.defaultView
  }
})

const presentSpy = vi.fn()
const dismissAllSpy = vi.fn()
const toastFetchErrorSpy = vi.fn()

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("react-router", () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}))
vi.mock("~/components/ui/modal/stacked/hooks", () => ({
  useModalStack: () => ({
    present: (...args: unknown[]) => presentSpy(...args),
    dismissAll: (...args: unknown[]) => dismissAllSpy(...args),
  }),
}))
vi.mock("~/hooks/common/useRequireLogin", () => ({
  useRequireLogin: () => ({ ensureLogin: () => true }),
}))
vi.mock("~/lib/client", () => ({ ipcServices: {} }))
vi.mock("~/lib/error-parser", () => ({
  toastFetchError: (...args: unknown[]) => toastFetchErrorSpy(...args),
}))
vi.mock("../rsshub/external-config-modal", () => ({ ExternalRsshubConfigModal: () => null }))
vi.mock("./DiscoverFeedCard", () => ({ DiscoverFeedCard: () => null }))
vi.mock("./DiscoverImport", () => ({ DiscoverImport: () => null }))
vi.mock("./DiscoverTransform", () => ({ DiscoverTransform: () => null }))
vi.mock("./FeedForm", () => ({ FeedForm: () => <div data-testid="feed-form-mock" /> }))

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
  const tracker = (input as any)._valueTracker
  const previous = input.value
  setter?.call(input, value)
  if (tracker) tracker.setValue(previous)
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

describe("UnifiedDiscoverForm", () => {
  let container: HTMLDivElement
  let root: Root
  let queryClient: QueryClient
  let originalWindow: typeof globalThis.window

  beforeEach(() => {
    ;(globalThis as any).React = React
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    originalWindow = globalThis.window
    if (document.defaultView) {
      ;(globalThis as any).window = document.defaultView
    }
    queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    })
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    ;(globalThis as any).window = originalWindow
    vi.clearAllMocks()
  })

  it("recognizes X handles, X profile/list/bookmarks URLs, and x:// scheme", () => {
    expect(detectInputType("@karpathy")).toBe("x")
    expect(detectInputType("https://x.com/karpathy")).toBe("x")
    expect(detectInputType("https://twitter.com/sama")).toBe("x")
    expect(detectInputType("https://x.com/i/lists/1739201928374")).toBe("x")
    expect(detectInputType("https://x.com/i/bookmarks")).toBe("x")
    expect(detectInputType("x://timeline/following")).toBe("x")
    expect(detectInputType("x://timeline/for-you")).toBe("x")
    expect(detectInputType("x://bookmarks")).toBe("x")
    expect(detectInputType("x://list/1739201928374")).toBe("x")
    expect(detectInputType("x://user/openai")).toBe("x")
  })

  it("preserves rsshub:// and normal http/https RSS detection", () => {
    expect(detectInputType("rsshub://twitter/user/sama")).toBe("rsshub")
    expect(detectInputType("https://example.com/feed.xml")).toBe("rss")
    expect(detectInputType("http://blog.example.com")).toBe("rss")
    expect(detectInputType("plain keyword")).toBe("search")
  })

  it("submits @handle directly to FeedForm normalized to x://user/<handle> in SocialMedia view", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <UnifiedDiscoverForm />
        </QueryClientProvider>,
      ),
    )

    const input = container.querySelector("input") as HTMLInputElement
    expect(input.placeholder).toContain("@handle")
    expect(input.placeholder).toContain("x://...")

    await act(async () => {
      setInputValue(input, "@karpathy")
    })
    expect(container.textContent).toContain("X 内容源（将归入社交媒体视图）")

    const submitButton = container.querySelector('button[type="submit"]') as HTMLButtonElement
    await act(async () => {
      submitButton.click()
    })

    expect(presentSpy).toHaveBeenCalledOnce()
    const modalConfig = presentSpy.mock.calls[0]?.[0] as {
      content: () => React.ReactElement
    }
    const contentEl = modalConfig.content()
    expect(contentEl.props).toMatchObject({
      url: "x://user/karpathy",
      defaultValues: { view: FeedViewType.SocialMedia.toString() },
    })
  })
})
