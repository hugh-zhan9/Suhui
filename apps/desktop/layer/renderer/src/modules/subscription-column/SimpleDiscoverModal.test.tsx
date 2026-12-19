// @vitest-environment happy-dom

import { FeedViewType } from "@suhui/constants"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SimpleDiscoverModal } from "./SimpleDiscoverModal"

vi.hoisted(() => {
  if (typeof document !== "undefined" && document.defaultView) {
    ;(globalThis as any).window = document.defaultView
  }
})

const presentSpy = vi.fn()
const feedFormPropsSpy = vi.fn()

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === "string" ? fallback : key),
  }),
}))

vi.mock("~/components/ui/modal/stacked/hooks", () => ({
  useModalStack: () => ({ present: (...args: unknown[]) => presentSpy(...args) }),
}))

vi.mock("~/lib/error-parser", () => ({
  toastFetchError: vi.fn(),
}))

vi.mock("../discover/FeedForm", () => ({
  FeedForm: (props: any) => {
    feedFormPropsSpy(props)
    return <div data-testid="feed-form-mock" />
  },
}))

vi.mock("../rsshub/external-config-modal", () => ({
  ExternalRsshubConfigModal: () => null,
}))

vi.mock("~/lib/client", () => ({
  ipcServices: {},
}))

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
  const tracker = (input as any)._valueTracker
  const previous = input.value
  setter?.call(input, value)
  if (tracker) tracker.setValue(previous)
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

describe("SimpleDiscoverModal", () => {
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

  it("shows X input hints without cloud Search tab and accepts @handle without rewriting to https://", async () => {
    const dismiss = vi.fn()
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <SimpleDiscoverModal dismiss={dismiss} />
        </QueryClientProvider>,
      ),
    )

    // No cloud Search mode reintroduced
    expect(container.textContent).not.toContain("words.search")
    expect(container.textContent).toContain("@handle")
    expect(container.textContent).toContain("https://x.com/<handle>")
    expect(container.textContent).toContain("x://...")

    const input = container.querySelector("input") as HTMLInputElement
    expect(input.placeholder).toContain("@handle")

    await act(async () => {
      setInputValue(input, "@karpathy")
    })
    expect(input.value).toBe("@karpathy")

    const submitButton = container.querySelector('button[type="submit"]') as HTMLButtonElement
    await act(async () => {
      submitButton.click()
    })

    expect(presentSpy).toHaveBeenCalledOnce()
    const modalConfig = presentSpy.mock.calls[0]?.[0] as {
      content: (args: { dismiss: () => void }) => React.ReactElement
    }
    const contentEl = modalConfig.content({ dismiss: vi.fn() })
    expect(contentEl.props).toMatchObject({
      url: "x://user/karpathy",
      defaultValues: { view: FeedViewType.SocialMedia.toString() },
    })
  })
})
