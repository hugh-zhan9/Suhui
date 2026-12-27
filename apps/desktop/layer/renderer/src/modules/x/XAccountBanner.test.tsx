// @vitest-environment happy-dom

import type { RuntimeXAccountStatus } from "@suhui/store/runtime"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { XAccountBanner } from "./XAccountBanner"

const getAccountStatusSpy = vi.fn()
let listAccounts: ReturnType<typeof vi.fn> | undefined
const openLoginWindowSpy = vi.fn()
const toastSuccessSpy = vi.fn()
const toastErrorSpy = vi.fn()
const toastInfoSpy = vi.fn()

vi.mock("@suhui/shared/constants", () => ({ IN_ELECTRON: true }))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    x: {
      get listAccounts() {
        return listAccounts
      },
      getAccountStatus: (...args: unknown[]) => getAccountStatusSpy(...args),
      openLoginWindow: (...args: unknown[]) => openLoginWindowSpy(...args),
    },
  },
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessSpy(...args),
    error: (...args: unknown[]) => toastErrorSpy(...args),
    info: (...args: unknown[]) => toastInfoSpy(...args),
  },
}))

const makeStatus = (overrides: Partial<RuntimeXAccountStatus>): RuntimeXAccountStatus => ({
  connected: false,
  state: "disconnected",
  status: "disconnected",
  userId: null,
  userHandle: "karpathy",
  userName: "Andrej Karpathy",
  userAvatar: null,
  updatedAt: 1_700_000_000_000,
  lastError: null,
  rateLimitResetAt: null,
  retryAfter: null,
  ...overrides,
})

describe("XAccountBanner", () => {
  let container: HTMLDivElement
  let root: Root
  let originalWindow: typeof globalThis.window

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    originalWindow = globalThis.window
    if (document.defaultView) {
      ;(globalThis as any).window = document.defaultView
    }
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    ;(globalThis as any).window = originalWindow
    listAccounts = undefined
    vi.clearAllMocks()
  })

  it("renders nothing when connected or disconnected", async () => {
    await act(async () =>
      root.render(
        <XAccountBanner
          status={makeStatus({ connected: true, state: "connected", status: "connected" })}
        />,
      ),
    )
    expect(container.querySelector('[data-testid="x-account-banner"]')).toBeNull()

    await act(async () => root.render(<XAccountBanner status={makeStatus({})} />))
    expect(container.querySelector('[data-testid="x-account-banner"]')).toBeNull()
  })

  it("renders warning banner for expired session and triggers re-login", async () => {
    const onAccountUpdated = vi.fn()
    const refreshed = makeStatus({
      connected: true,
      state: "connected",
      status: "connected",
      userHandle: "karpathy",
    })
    openLoginWindowSpy.mockResolvedValueOnce({ status: "authenticated", account: refreshed })

    await act(async () =>
      root.render(
        <XAccountBanner
          status={makeStatus({
            state: "expired",
            status: "expired",
            lastError: "Cookie expired (401)",
          })}
          onAccountUpdated={onAccountUpdated}
        />,
      ),
    )

    const banner = container.querySelector('[data-testid="x-account-banner"]')
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain("X 登录态已失效")
    expect(banner?.textContent).toContain("Cookie expired (401)")

    const button = container.querySelector("button") as HTMLButtonElement
    expect(button.textContent).toContain("重新登录 X")

    await act(async () => {
      button.click()
    })

    expect(openLoginWindowSpy).toHaveBeenCalledOnce()
    expect(onAccountUpdated).toHaveBeenCalledWith(refreshed)
    expect(toastSuccessSpy).toHaveBeenCalledWith("X 账号 @karpathy已重新连接")
  })

  it("loads status automatically when uncontrolled and shows verification warning", async () => {
    getAccountStatusSpy.mockResolvedValueOnce(
      makeStatus({
        state: "verification_required",
        status: "verification_required",
        lastError: "Arkose challenge required",
      }),
    )

    await act(async () => root.render(<XAccountBanner />))

    const banner = container.querySelector('[data-testid="x-account-banner"]')
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain("需要人工安全验证")
    expect(banner?.textContent).toContain("Arkose challenge required")
  })

  it("reports the first warning in account order even when a later account is primary", async () => {
    listAccounts = vi.fn().mockResolvedValue({
      primaryAccountId: "222",
      accounts: [
        makeStatus({
          accountId: "111",
          userId: "111",
          userHandle: "alice",
          userName: "Alice",
          isPrimary: false,
          state: "expired",
          status: "expired",
        }),
        makeStatus({
          accountId: "222",
          userId: "222",
          userHandle: "bob",
          userName: "Bob",
          isPrimary: true,
          state: "verification_required",
          status: "verification_required",
        }),
      ],
    })
    await act(async () => root.render(<XAccountBanner />))
    expect(container.querySelector('[data-testid="x-account-banner"]')?.textContent).toContain(
      "@alice",
    )
  })

  it("scopes status check and re-login window to a bound accountId when provided", async () => {
    getAccountStatusSpy.mockResolvedValueOnce(
      makeStatus({
        accountId: "222",
        userHandle: "bob",
        state: "expired",
        status: "expired",
        lastError: "Bob token expired",
      }),
    )
    openLoginWindowSpy.mockResolvedValueOnce({
      status: "authenticated",
      account: makeStatus({
        accountId: "222",
        connected: true,
        state: "connected",
        status: "connected",
        userHandle: "bob",
      }),
    })

    await act(async () => root.render(<XAccountBanner accountId="222" />))

    expect(getAccountStatusSpy).toHaveBeenCalledWith({ accountId: "222" })
    const banner = container.querySelector('[data-testid="x-account-banner"]')
    expect(banner?.textContent).toContain("@bob")
    expect(banner?.textContent).toContain("Bob token expired")

    await act(async () => {
      ;(container.querySelector("button") as HTMLButtonElement).click()
    })
    expect(openLoginWindowSpy).toHaveBeenCalledWith({ accountId: "222" })
  })
})
