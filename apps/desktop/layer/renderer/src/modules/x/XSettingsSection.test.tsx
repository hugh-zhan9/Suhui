// @vitest-environment happy-dom

import { FeedViewType } from "@suhui/constants"
import type { RuntimeXAccountStatus, RuntimeXListSummary } from "@suhui/store/runtime"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { XSettingsSection } from "./XSettingsSection"

vi.hoisted(() => {
  if (typeof document !== "undefined" && document.defaultView) {
    ;(globalThis as any).window = document.defaultView
  }
})

const getAccountStatusSpy = vi.fn()
const listAccountsSpy = vi.fn()
const setPrimaryAccountSpy = vi.fn()
const removeAccountSpy = vi.fn()
const openLoginWindowSpy = vi.fn()
const saveSessionSpy = vi.fn()
const clearSessionSpy = vi.fn()
const listUserListsSpy = vi.fn()
const subscribeSpy = vi.fn()
const toastSuccessSpy = vi.fn()
const toastErrorSpy = vi.fn()
const toastWarningSpy = vi.fn()
const toastInfoSpy = vi.fn()

let mockFeeds: Record<string, { id: string; url: string }> = {}
let mockSubscriptions: Record<string, { feedId?: string | null }> = {}
let multiAccountEnabled = false

vi.mock("@suhui/shared/constants", () => ({ IN_ELECTRON: true }))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    get x() {
      const base = {
        getAccountStatus: (...args: unknown[]) => getAccountStatusSpy(...args),
        openLoginWindow: (...args: unknown[]) => openLoginWindowSpy(...args),
        saveSession: (...args: unknown[]) => saveSessionSpy(...args),
        clearSession: (...args: unknown[]) => clearSessionSpy(...args),
        listUserLists: (...args: unknown[]) => listUserListsSpy(...args),
      }
      if (!multiAccountEnabled) return base
      return {
        ...base,
        listAccounts: (...args: unknown[]) => listAccountsSpy(...args),
        setPrimaryAccount: (...args: unknown[]) => setPrimaryAccountSpy(...args),
        removeAccount: (...args: unknown[]) => removeAccountSpy(...args),
      }
    },
  },
}))

vi.mock("@suhui/store/feed/store", () => ({
  useFeedStore: (selector: (state: { feeds: typeof mockFeeds }) => unknown) =>
    selector({ feeds: mockFeeds }),
}))

vi.mock("@suhui/store/subscription/store", () => ({
  subscriptionSyncService: {
    subscribe: (...args: unknown[]) => subscribeSpy(...args),
  },
  useSubscriptionStore: (selector: (state: { data: typeof mockSubscriptions }) => unknown) =>
    selector({ data: mockSubscriptions }),
}))

vi.mock("~/modules/settings/section", () => ({
  SettingSectionTitle: ({ title }: { title: React.ReactNode }) => <h3>{title}</h3>,
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessSpy(...args),
    error: (...args: unknown[]) => toastErrorSpy(...args),
    warning: (...args: unknown[]) => toastWarningSpy(...args),
    info: (...args: unknown[]) => toastInfoSpy(...args),
  },
}))

const makeStatus = (overrides: Partial<RuntimeXAccountStatus> = {}): RuntimeXAccountStatus => ({
  connected: false,
  state: "disconnected",
  status: "disconnected",
  userId: null,
  userHandle: null,
  userName: null,
  userAvatar: null,
  updatedAt: null,
  lastError: null,
  rateLimitResetAt: null,
  retryAfter: null,
  ...overrides,
})

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
  const tracker = (input as any)._valueTracker
  const previous = input.value
  setter?.call(input, value)
  if (tracker) {
    tracker.setValue(previous)
  }
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

describe("XSettingsSection", () => {
  let container: HTMLDivElement
  let root: Root
  let originalWindow: typeof globalThis.window

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    originalWindow = globalThis.window
    if (document.defaultView) {
      ;(globalThis as any).window = document.defaultView
    }
    mockFeeds = {}
    mockSubscriptions = {}
    multiAccountEnabled = false
    subscribeSpy.mockImplementation(async () => {})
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

  const findButton = (label: string) =>
    Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes(label),
    ) as HTMLButtonElement | undefined

  it("renders disconnected status, read-only safety note, and interactive login flow", async () => {
    getAccountStatusSpy.mockResolvedValueOnce(makeStatus())
    const connectedStatus = makeStatus({
      connected: true,
      state: "connected",
      status: "connected",
      userHandle: "karpathy",
      userName: "Andrej Karpathy",
    })
    openLoginWindowSpy.mockResolvedValueOnce({
      status: "authenticated",
      account: connectedStatus,
    })

    await act(async () => root.render(<XSettingsSection />))

    expect(container.querySelector('[data-testid="x-status-badge"]')?.textContent).toContain(
      "未连接",
    )
    expect(container.textContent).toContain("只读不写安全原则")
    expect(container.querySelector('[data-testid="x-quick-subscribe"]')).toBeNull()
    expect(container.querySelector('[data-testid="x-manual-cookie-form"]')).toBeNull()

    await act(async () => {
      findButton("登录 X 账号")!.click()
    })

    expect(openLoginWindowSpy).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-testid="x-status-badge"]')?.textContent).toContain(
      "已连接 @karpathy",
    )
    expect(container.querySelector('[data-testid="x-quick-subscribe"]')).not.toBeNull()
    expect(container.textContent).toContain("手动刷新 / 按需拉取，避免后台空转")
  })

  it("supports collapsible manual Cookie paste fallback and disconnects cleanly", async () => {
    getAccountStatusSpy.mockResolvedValueOnce(makeStatus())
    saveSessionSpy.mockResolvedValueOnce(
      makeStatus({
        connected: true,
        state: "connected",
        status: "connected",
        userHandle: "tester",
      }),
    )
    clearSessionSpy.mockResolvedValueOnce(makeStatus())

    await act(async () => root.render(<XSettingsSection />))

    await act(async () => {
      findButton("手动粘贴 Cookie")!.click()
    })
    const form = container.querySelector('[data-testid="x-manual-cookie-form"]') as HTMLFormElement
    expect(form).not.toBeNull()

    const textarea = container.querySelector("#x-cookie-header-input") as HTMLTextAreaElement
    await act(async () => {
      setInputValue(textarea, "auth_token=tok123; ct0=csrf456")
    })
    expect(textarea.value).toBe("auth_token=tok123; ct0=csrf456")

    await act(async () => {
      findButton("保存 Cookie")!.click()
    })

    expect(saveSessionSpy).toHaveBeenCalledWith({
      cookieHeader: "auth_token=tok123; ct0=csrf456",
    })
    expect(container.querySelector('[data-testid="x-status-badge"]')?.textContent).toContain(
      "已连接 @tester",
    )
    expect(container.querySelector('[data-testid="x-manual-cookie-form"]')).toBeNull()

    await act(async () => {
      findButton("断开连接")!.click()
    })

    expect(clearSessionSpy).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-testid="x-status-badge"]')?.textContent).toContain(
      "未连接",
    )
    expect(container.querySelector('[data-testid="x-quick-subscribe"]')).toBeNull()
  })

  it("shows rate-limited reset time and expired warning banner accurately", async () => {
    const resetAt = Date.now() + 10 * 60_000
    getAccountStatusSpy.mockResolvedValueOnce(
      makeStatus({
        state: "rate_limited",
        status: "rate_limited",
        rateLimitResetAt: resetAt,
        retryAfter: resetAt,
        lastError: "Rate limited (429)",
      }),
    )

    await act(async () => root.render(<XSettingsSection />))
    expect(container.querySelector('[data-testid="x-status-badge"]')?.textContent).toContain(
      "触发限流",
    )
    expect(container.textContent).toContain("分钟后恢复")

    await act(async () => root.unmount())
    root = createRoot(container)
    getAccountStatusSpy.mockResolvedValueOnce(
      makeStatus({
        state: "verification_required",
        status: "verification_required",
        lastError: "Needs verification",
      }),
    )

    await act(async () => root.render(<XSettingsSection />))
    expect(container.querySelector('[data-testid="x-status-badge"]')?.textContent).toContain(
      "需要安全验证",
    )
    expect(container.querySelector('[data-testid="x-account-banner"]')).not.toBeNull()
  })

  it("quick-subscribes timelines, bookmarks, user lists, and @handle into SocialMedia view", async () => {
    mockFeeds = {
      feed_following: { id: "feed_following", url: "x://timeline/following" },
    }
    mockSubscriptions = {
      feed_following: { feedId: "feed_following" },
    }

    getAccountStatusSpy.mockResolvedValueOnce(
      makeStatus({
        connected: true,
        state: "connected",
        status: "connected",
        userHandle: "karpathy",
      }),
    )

    const sampleLists: RuntimeXListSummary[] = [
      {
        id: "1739201928374",
        name: "AI Researchers",
        description: "Top ML engineers",
        memberCount: 42,
        subscriberCount: 10,
        isPrivate: true,
        ownerHandle: "karpathy",
        ownerName: "Andrej Karpathy",
        sourceUrl: "x://list/1739201928374",
      },
    ]
    listUserListsSpy.mockResolvedValueOnce(sampleLists)

    await act(async () => root.render(<XSettingsSection />))

    // Following is already subscribed from store; For You & Bookmarks can be subscribed
    const quickPanel = container.querySelector('[data-testid="x-quick-subscribe"]') as HTMLElement
    expect(quickPanel.textContent).toContain("x://timeline/following")
    expect(quickPanel.textContent).toContain("x://timeline/for-you")
    expect(quickPanel.textContent).toContain("x://bookmarks")
    expect(quickPanel.textContent).toContain("手动刷新 / 按需拉取，避免后台空转")

    // Click subscribe for "For You" (first non-disabled "订阅" button in quick list)
    const subscribeButtons = Array.from(quickPanel.querySelectorAll("button")).filter(
      (btn) => btn.textContent?.trim() === "订阅" && !btn.disabled,
    )
    expect(subscribeButtons.length).toBeGreaterThanOrEqual(2)

    await act(async () => {
      subscribeButtons[0]!.click()
    })
    expect(subscribeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "x://timeline/for-you",
        view: FeedViewType.SocialMedia,
      }),
    )

    // Subscribe to @handle
    const handleInput = container.querySelector(
      'input[aria-label="输入 X 博主用户名"]',
    ) as HTMLInputElement
    await act(async () => {
      setInputValue(handleInput, "@OpenAI")
    })
    expect(handleInput.value).toBe("@OpenAI")
    await act(async () => {
      findButton("订阅博主")!.click()
    })
    expect(subscribeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "x://user/openai",
        view: FeedViewType.SocialMedia,
      }),
    )

    // Load X Lists and subscribe to a list
    await act(async () => {
      findButton("加载我的 X Lists")!.click()
    })
    expect(listUserListsSpy).toHaveBeenCalledOnce()
    expect(container.textContent).toContain("AI Researchers")
    expect(container.textContent).toContain("42 位成员")
    expect(container.textContent).toContain("私密")

    const listSubscribeBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) =>
        btn.textContent?.trim() === "订阅" &&
        btn.closest("div")?.textContent?.includes("AI Researchers"),
    ) as HTMLButtonElement
    expect(listSubscribeBtn).toBeDefined()

    await act(async () => {
      listSubscribeBtn.click()
    })
    expect(subscribeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "x://list/1739201928374",
        title: "AI Researchers",
        view: FeedViewType.SocialMedia,
      }),
    )
  })

  it("supports separate auth_token/ct0 input and validates invalid @handle without wiping failed handle input", async () => {
    getAccountStatusSpy.mockResolvedValueOnce(makeStatus())
    saveSessionSpy.mockResolvedValueOnce(
      makeStatus({
        connected: true,
        state: "connected",
        status: "connected",
        userHandle: "separate_user",
      }),
    )

    await act(async () => root.render(<XSettingsSection />))

    await act(async () => {
      findButton("手动粘贴 Cookie")!.click()
    })
    const authTokenInput = container.querySelector("#x-auth-token-input") as HTMLInputElement
    const ct0Input = container.querySelector("#x-ct0-input") as HTMLInputElement
    await act(async () => {
      setInputValue(authTokenInput, "auth_sep_1")
      setInputValue(ct0Input, "ct0_sep_2")
    })
    await act(async () => {
      findButton("保存 Cookie")!.click()
    })
    expect(saveSessionSpy).toHaveBeenCalledWith({
      authToken: "auth_sep_1",
      ct0: "ct0_sep_2",
    })

    // Invalid handle shows copyable error toast and does not call subscribe
    const handleInput = container.querySelector(
      'input[aria-label="输入 X 博主用户名"]',
    ) as HTMLInputElement
    await act(async () => {
      setInputValue(handleInput, "@bad-handle!")
    })
    await act(async () => {
      findButton("订阅博主")!.click()
    })
    expect(subscribeSpy).not.toHaveBeenCalled()
    expect(toastErrorSpy).toHaveBeenCalledWith(
      "无效的 X 用户名或链接",
      expect.objectContaining({ description: expect.stringContaining("@karpathy") }),
    )

    // Failed subscribe keeps handle input intact for retry
    subscribeSpy.mockRejectedValueOnce(new Error("X_RATE_LIMITED: 429"))
    await act(async () => {
      setInputValue(handleInput, "@sama")
    })
    await act(async () => {
      findButton("订阅博主")!.click()
    })
    expect(subscribeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "x://user/sama",
        view: FeedViewType.SocialMedia,
      }),
    )
    expect(handleInput.value).toBe("@sama")
    expect(toastErrorSpy).toHaveBeenCalledWith("订阅 @sama 失败", {
      description: "X_RATE_LIMITED: 429",
    })
  })

  it("manages multiple X accounts side-by-side with account-scoped quick subscriptions, lists, primary switching, and removal", async () => {
    multiAccountEnabled = true
    mockFeeds = {
      legacy_following: { id: "legacy_following", url: "x://timeline/following" },
    }
    mockSubscriptions = {
      legacy_following: { feedId: "legacy_following" },
    }

    const alice = {
      ...makeStatus({
        connected: true,
        state: "connected",
        status: "connected",
        userId: "111",
        userHandle: "alice",
        userName: "Alice",
      }),
      accountId: "111",
      isPrimary: true,
    }
    const bob = {
      ...makeStatus({
        connected: true,
        state: "connected",
        status: "connected",
        userId: "222",
        userHandle: "bob",
        userName: "Bob",
      }),
      accountId: "222",
      isPrimary: false,
    }

    listAccountsSpy.mockResolvedValue({
      accounts: [alice, bob],
      primaryAccountId: "111",
    })

    await act(async () => root.render(<XSettingsSection />))

    expect(container.querySelector('[data-testid="x-status-badge"]')?.textContent).toContain(
      "已连接 2/2 个 X 账号",
    )
    expect(container.querySelectorAll('[data-testid="x-account-card"]')).toHaveLength(2)

    // Primary account Alice recognizes legacy unscoped x://timeline/following as already subscribed.
    const quickPanel = container.querySelector('[data-testid="x-quick-subscribe"]') as HTMLElement
    expect(quickPanel.textContent).toContain("x://timeline/following?account=111")
    const aliceButtons = Array.from(quickPanel.querySelectorAll("button")).filter((btn) =>
      btn.textContent?.includes("已订阅"),
    )
    expect(aliceButtons).toHaveLength(1)

    // Switch quick-subscribe tab to Bob ("222"): Following is NOT subscribed for Bob and uses ?account=222!
    const bobTab = container.querySelector(
      '[data-testid="x-select-account-222"]',
    ) as HTMLButtonElement
    await act(async () => {
      bobTab.click()
    })

    expect(quickPanel.textContent).toContain("x://timeline/following?account=222")
    const bobSubscribeBtns = Array.from(quickPanel.querySelectorAll("button")).filter(
      (btn) => btn.textContent?.trim() === "订阅" && !btn.disabled,
    )
    expect(bobSubscribeBtns).toHaveLength(3)

    await act(async () => {
      bobSubscribeBtns[0]!.click()
    })
    expect(subscribeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "x://timeline/following?account=222",
        title: "X · Following (@bob)",
        view: FeedViewType.SocialMedia,
      }),
    )

    // Load X Lists for Bob passes { accountId: "222" } and scopes list URL to ?account=222
    listUserListsSpy.mockResolvedValueOnce([
      {
        id: "9988",
        name: "Bob Private List",
        description: null,
        memberCount: 7,
        subscriberCount: 1,
        isPrivate: true,
        ownerHandle: "bob",
        ownerName: "Bob",
        sourceUrl: "x://list/9988?account=222",
      },
    ])
    await act(async () => {
      findButton("加载我的 X Lists")!.click()
    })
    expect(listUserListsSpy).toHaveBeenCalledWith({ accountId: "222" })

    const bobListBtn = Array.from(quickPanel.querySelectorAll("button")).find(
      (btn) =>
        btn.textContent?.trim() === "订阅" &&
        btn.closest("div")?.textContent?.includes("Bob Private List"),
    ) as HTMLButtonElement
    await act(async () => {
      bobListBtn.click()
    })
    expect(subscribeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "x://list/9988?account=222",
        title: "Bob Private List (@bob)",
        view: FeedViewType.SocialMedia,
      }),
    )

    // Promote Bob to primary account
    setPrimaryAccountSpy.mockResolvedValueOnce({
      accounts: [
        { ...alice, isPrimary: false },
        { ...bob, isPrimary: true },
      ],
      primaryAccountId: "222",
    })
    await act(async () => {
      findButton("设为主账号")!.click()
    })
    expect(setPrimaryAccountSpy).toHaveBeenCalledWith("222")

    // Remove Alice leaves Bob connected
    removeAccountSpy.mockResolvedValueOnce({
      accounts: [{ ...bob, isPrimary: true }],
      primaryAccountId: "222",
    })
    const aliceCard = container.querySelector(
      '[data-testid="x-account-card"][data-account-id="111"]',
    ) as HTMLElement
    const removeAliceBtn = Array.from(aliceCard.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("移除"),
    ) as HTMLButtonElement
    await act(async () => {
      removeAliceBtn.click()
    })
    expect(removeAccountSpy).toHaveBeenCalledWith("111")
    expect(container.querySelector('[data-testid="x-status-badge"]')?.textContent).toContain(
      "已连接 @bob",
    )
  })
})
