// @vitest-environment happy-dom

import type { RuntimeXAccountStatus } from "@suhui/store/runtime"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { __resetUnfollowedXHandlesForTest, dispatchXAccountUpdated } from "./utils"
import { __resetXAccountStatusCacheForTest, XUnfollowButton } from "./XUnfollowButton"

const getAccountStatusSpy = vi.fn()
const unfollowUserSpy = vi.fn()
const toastSuccessSpy = vi.fn()
const toastErrorSpy = vi.fn()
const toastInfoSpy = vi.fn()

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    x: {
      getAccountStatus: (...args: unknown[]) => getAccountStatusSpy(...args),
      unfollowUser: (...args: unknown[]) => unfollowUserSpy(...args),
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

const connectedStatus: RuntimeXAccountStatus = {
  connected: true,
  state: "connected",
  status: "connected",
  userId: "10001",
  userHandle: "reader_me",
  userName: "Reader Me",
  userAvatar: null,
  updatedAt: 1_700_000_000_000,
  lastError: null,
  rateLimitResetAt: null,
  retryAfter: null,
}

const disconnectedStatus: RuntimeXAccountStatus = {
  ...connectedStatus,
  connected: false,
  state: "disconnected",
  status: "disconnected",
  userId: null,
  userHandle: null,
  userName: null,
}

describe("XUnfollowButton", () => {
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
    __resetUnfollowedXHandlesForTest()
    __resetXAccountStatusCacheForTest()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    ;(globalThis as any).window = originalWindow
    __resetUnfollowedXHandlesForTest()
    __resetXAccountStatusCacheForTest()
    vi.clearAllMocks()
  })

  it("renders nothing when handle is missing, account is disconnected, or author is self", async () => {
    await act(async () =>
      root.render(
        <XUnfollowButton
          entryUrl="https://example.com/post/1"
          author="Some Blog"
          accountStatus={connectedStatus}
        />,
      ),
    )
    expect(container.querySelector('[data-testid="x-unfollow-button"]')).toBeNull()

    await act(async () =>
      root.render(
        <XUnfollowButton
          entryUrl="https://x.com/karpathy/status/1800000001"
          accountStatus={disconnectedStatus}
        />,
      ),
    )
    expect(container.querySelector('[data-testid="x-unfollow-button"]')).toBeNull()

    await act(async () =>
      root.render(
        <XUnfollowButton
          entryUrl="https://x.com/reader_me/status/1800000002"
          accountStatus={connectedStatus}
        />,
      ),
    )
    expect(container.querySelector('[data-testid="x-unfollow-button"]')).toBeNull()
  })

  it("opens accessible confirmation dialog (never window.confirm), unfollows once confirmed, and syncs across sibling buttons", async () => {
    const windowConfirmSpy = vi.spyOn(window, "confirm")
    let resolveUnfollow!: (value: unknown) => void
    unfollowUserSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUnfollow = resolve
        }),
    )

    try {
      await act(async () =>
        root.render(
          <div>
            <div data-testid="tweet-1">
              <XUnfollowButton
                entryUrl="https://x.com/karpathy/status/1800000001"
                accountStatus={connectedStatus}
              />
            </div>
            <div data-testid="tweet-2">
              <XUnfollowButton
                entryUrl="https://x.com/Karpathy/status/1800000099"
                accountStatus={connectedStatus}
              />
            </div>
          </div>,
        ),
      )

      const firstBtn = container.querySelector(
        '[data-testid="tweet-1"] [data-testid="x-unfollow-button"]',
      ) as HTMLButtonElement
      expect(firstBtn).not.toBeNull()
      expect(firstBtn.textContent).toContain("取消关注")

      // Clicking pill opens confirmation dialog without issuing any write yet.
      await act(async () => {
        firstBtn.click()
      })
      expect(windowConfirmSpy).not.toHaveBeenCalled()
      expect(unfollowUserSpy).not.toHaveBeenCalled()

      const dialog = document.body.querySelector('[data-testid="x-unfollow-confirm-dialog"]')
      expect(dialog).not.toBeNull()
      expect(dialog?.textContent).toContain("确认取消关注 @karpathy？")
      expect(dialog?.textContent).toContain(
        "这会直接在你的 X 账号中取消关注 @karpathy（属于账号写操作）",
      )
      expect(dialog?.textContent).toContain("本地已保存的文章与笔记不会被删除")

      // Cancel closes dialog without calling unfollowUser.
      const cancelBtn = document.body.querySelector(
        '[data-testid="x-unfollow-cancel"]',
      ) as HTMLButtonElement
      await act(async () => {
        cancelBtn.click()
      })
      expect(document.body.querySelector('[data-testid="x-unfollow-confirm-dialog"]')).toBeNull()
      expect(unfollowUserSpy).not.toHaveBeenCalled()

      // Re-open and confirm.
      await act(async () => {
        firstBtn.click()
      })
      const confirmBtn = document.body.querySelector(
        '[data-testid="x-unfollow-confirm"]',
      ) as HTMLButtonElement
      await act(async () => {
        confirmBtn.click()
      })

      // In-flight: button disabled and API called once with single screenName.
      expect(unfollowUserSpy).toHaveBeenCalledTimes(1)
      expect(unfollowUserSpy).toHaveBeenCalledWith({ screenName: "karpathy" })
      expect(confirmBtn.disabled).toBe(true)

      // Resolve unfollow.
      await act(async () => {
        resolveUnfollow({
          ok: true,
          userId: "44196397",
          screenName: "karpathy",
          name: "Andrej Karpathy",
          alreadyUnfollowed: false,
        })
      })

      expect(toastSuccessSpy).toHaveBeenCalledWith("已在 X 账号中取消关注 @karpathy")
      expect(document.body.querySelector('[data-testid="x-unfollow-confirm-dialog"]')).toBeNull()

      // Both tweets by @karpathy (regardless of case) immediately show 已取消关注.
      const updatedFirst = container.querySelector(
        '[data-testid="tweet-1"] [data-testid="x-unfollow-button"]',
      ) as HTMLButtonElement
      const updatedSecond = container.querySelector(
        '[data-testid="tweet-2"] [data-testid="x-unfollow-button"]',
      ) as HTMLButtonElement
      expect(updatedFirst.disabled).toBe(true)
      expect(updatedFirst.textContent).toContain("已取消关注")
      expect(updatedSecond.disabled).toBe(true)
      expect(updatedSecond.textContent).toContain("已取消关注")
    } finally {
      windowConfirmSpy.mockRestore()
    }
  })

  it("shows info toast when alreadyUnfollowed and error toast on failure", async () => {
    getAccountStatusSpy.mockResolvedValue(connectedStatus)
    unfollowUserSpy.mockResolvedValueOnce({
      ok: true,
      userId: "9001",
      screenName: "sama",
      name: "Sam Altman",
      alreadyUnfollowed: true,
    })

    await act(async () => root.render(<XUnfollowButton author="Sam Altman (@sama)" />))

    const btn = container.querySelector('[data-testid="x-unfollow-button"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    await act(async () => {
      btn.click()
    })
    const confirmBtn = document.body.querySelector(
      '[data-testid="x-unfollow-confirm"]',
    ) as HTMLButtonElement
    await act(async () => {
      confirmBtn.click()
    })

    expect(toastInfoSpy).toHaveBeenCalledWith("你当前并未关注 @sama")
    expect(
      (container.querySelector('[data-testid="x-unfollow-button"]') as HTMLButtonElement)
        .textContent,
    ).toContain("已取消关注")

    // Error flow on another handle
    unfollowUserSpy.mockRejectedValueOnce(new Error("操作过于频繁，请稍后再试"))
    await act(async () =>
      root.render(
        <XUnfollowButton
          entryUrl="https://x.com/paulg/status/1800000100"
          accountStatus={connectedStatus}
        />,
      ),
    )

    const paulgBtn = container.querySelector(
      '[data-testid="x-unfollow-button"]',
    ) as HTMLButtonElement
    await act(async () => {
      paulgBtn.click()
    })
    const confirmPaulg = document.body.querySelector(
      '[data-testid="x-unfollow-confirm"]',
    ) as HTMLButtonElement
    await act(async () => {
      confirmPaulg.click()
    })

    expect(toastErrorSpy).toHaveBeenCalledWith("取消关注失败", {
      description: "操作过于频繁，请稍后再试",
    })
    expect(
      (container.querySelector('[data-testid="x-unfollow-button"]') as HTMLButtonElement).disabled,
    ).toBe(false)
  })

  it("caches account status at module level so subsequent tweet views render synchronously on frame 0 without header pop-in", async () => {
    getAccountStatusSpy.mockResolvedValueOnce(connectedStatus)

    // First tweet mount resolves and warms module-level cache
    await act(async () =>
      root.render(<XUnfollowButton entryUrl="https://x.com/karpathy/status/1800000001" />),
    )
    expect(container.querySelector('[data-testid="x-unfollow-button"]')).not.toBeNull()

    // Unmount first tweet
    await act(async () => root.render(null))

    // Second tweet mount with an unresolved background status fetch must STILL render synchronously from cache
    let resolveBackgroundRefresh!: (value: RuntimeXAccountStatus) => void
    getAccountStatusSpy.mockImplementationOnce(
      () =>
        new Promise<RuntimeXAccountStatus>((resolve) => {
          resolveBackgroundRefresh = resolve
        }),
    )

    await act(async () =>
      root.render(<XUnfollowButton entryUrl="https://x.com/yetone/status/1800000002" />),
    )
    const immediateBtn = container.querySelector(
      '[data-testid="x-unfollow-button"]',
    ) as HTMLButtonElement
    expect(immediateBtn).not.toBeNull()
    expect(immediateBtn.textContent).toContain("取消关注")

    // Background refresh still reconciles if account later disconnects
    await act(async () => {
      resolveBackgroundRefresh(disconnectedStatus)
    })
    expect(container.querySelector('[data-testid="x-unfollow-button"]')).toBeNull()

    // X_ACCOUNT_UPDATED_EVENT updates cache for future mounts too
    await act(async () => {
      dispatchXAccountUpdated(connectedStatus)
    })
    expect(container.querySelector('[data-testid="x-unfollow-button"]')).not.toBeNull()

    await act(async () => root.render(null))
    getAccountStatusSpy.mockImplementationOnce(() => new Promise(() => {}))
    await act(async () =>
      root.render(<XUnfollowButton entryUrl="https://x.com/paulg/status/1800000003" />),
    )
    expect(container.querySelector('[data-testid="x-unfollow-button"]')).not.toBeNull()
  })

  it("isolates unfollow calls and unfollowed state per bound accountId", async () => {
    const aliceStatus: RuntimeXAccountStatus = {
      ...connectedStatus,
      accountId: "111",
      isPrimary: true,
      userId: "111",
      userHandle: "alice",
    }
    const bobStatus: RuntimeXAccountStatus = {
      ...connectedStatus,
      accountId: "222",
      isPrimary: false,
      userId: "222",
      userHandle: "bob",
    }

    unfollowUserSpy.mockResolvedValueOnce({
      ok: true,
      userId: "44196397",
      screenName: "karpathy",
      name: "Andrej Karpathy",
      alreadyUnfollowed: false,
    })

    await act(async () =>
      root.render(
        <div>
          <div data-testid="alice-tweet">
            <XUnfollowButton
              accountId="111"
              entryUrl="https://x.com/karpathy/status/1800000001"
              accountStatus={aliceStatus}
            />
          </div>
          <div data-testid="bob-tweet">
            <XUnfollowButton
              accountId="222"
              entryUrl="https://x.com/karpathy/status/1800000001"
              accountStatus={bobStatus}
            />
          </div>
        </div>,
      ),
    )

    const bobBtn = container.querySelector(
      '[data-testid="bob-tweet"] [data-testid="x-unfollow-button"]',
    ) as HTMLButtonElement
    await act(async () => {
      bobBtn.click()
    })

    const dialog = document.body.querySelector('[data-testid="x-unfollow-confirm-dialog"]')
    expect(dialog?.textContent).toContain("@bob")

    await act(async () => {
      ;(
        document.body.querySelector('[data-testid="x-unfollow-confirm"]') as HTMLButtonElement
      ).click()
    })

    expect(unfollowUserSpy).toHaveBeenCalledWith({ screenName: "karpathy", accountId: "222" })
    expect(
      (
        container.querySelector(
          '[data-testid="bob-tweet"] [data-testid="x-unfollow-button"]',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true)
    expect(
      (
        container.querySelector(
          '[data-testid="alice-tweet"] [data-testid="x-unfollow-button"]',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(false)
  })
})
