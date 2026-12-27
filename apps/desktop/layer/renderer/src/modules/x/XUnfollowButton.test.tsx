// @vitest-environment happy-dom

import type { RuntimeXAccountStatus } from "@suhui/store/runtime"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { __resetUnfollowedXHandlesForTest, dispatchXAccountUpdated } from "./utils"
import { __resetXAccountStatusCacheForTest, XUnfollowButton } from "./XUnfollowButton"

const getAccountStatusSpy = vi.fn()
let listAccounts: ReturnType<typeof vi.fn> | undefined
const unfollowUserSpy = vi.fn()
const toastSuccessSpy = vi.fn()
const toastErrorSpy = vi.fn()
const toastInfoSpy = vi.fn()

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    x: {
      get listAccounts() {
        return listAccounts
      },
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
    listAccounts = undefined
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

  it("lets public tweets unfollow as Bob then defaults to Alice until both are done", async () => {
    const alice = {
      ...connectedStatus,
      accountId: "111",
      userId: "111",
      userHandle: "alice",
      userName: "Alice",
      isPrimary: false,
    }
    const bob = {
      ...connectedStatus,
      accountId: "222",
      userId: "222",
      userHandle: "bob",
      userName: "Bob",
      isPrimary: true,
    }
    listAccounts = vi.fn().mockResolvedValue({ accounts: [alice, bob], primaryAccountId: "222" })
    const result = {
      ok: true,
      userId: "44196397",
      screenName: "karpathy",
      name: "Andrej Karpathy",
      alreadyUnfollowed: false,
    }
    unfollowUserSpy
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce({ ...result, alreadyUnfollowed: true })
    const button = (id: string) =>
      document.querySelector<HTMLButtonElement>(`[data-testid="x-unfollow-${id}"]`)!

    await act(async () =>
      root.render(<XUnfollowButton entryUrl="https://x.com/karpathy/status/1800000001" />),
    )
    expect(getAccountStatusSpy).not.toHaveBeenCalled()
    await act(async () => button("button").click())
    const picker = document.querySelector(
      '[data-testid="x-unfollow-confirm-dialog"] [data-testid="x-unfollow-account-picker"]',
    )
    expect(picker?.textContent).toContain("@alice")
    expect(picker?.textContent).toContain("@bob")
    expect(button("account-option-111").getAttribute("aria-pressed")).toBe("true")
    await act(async () => button("account-option-222").click())
    expect(button("account-option-222").getAttribute("aria-pressed")).toBe("true")
    expect(unfollowUserSpy).not.toHaveBeenCalled()
    await act(async () => button("confirm").click())
    expect(unfollowUserSpy).toHaveBeenNthCalledWith(1, { screenName: "karpathy", accountId: "222" })
    expect(toastSuccessSpy).toHaveBeenCalledWith("已在 X 账号 @bob 中取消关注 @karpathy")
    expect(button("button").disabled).toBe(false)
    expect(document.querySelector('[data-testid="x-unfollow-confirm-dialog"]')).toBeNull()

    await act(async () => button("button").click())
    expect(button("account-option-222").disabled).toBe(true)
    expect(button("account-option-222").textContent).toContain("(已取关)")
    expect(button("account-option-111").getAttribute("aria-pressed")).toBe("true")
    await act(async () => button("confirm").click())
    expect(unfollowUserSpy).toHaveBeenNthCalledWith(2, { screenName: "karpathy", accountId: "111" })
    expect(toastInfoSpy).toHaveBeenCalledWith(expect.stringContaining("@alice"))
    expect(button("button").disabled).toBe(true)
    expect(button("button").textContent).toContain("已取消关注")
  })

  it("reuses the list on mount and refreshes eligibility without allowing a stale response to overwrite it", async () => {
    const alice = {
      ...connectedStatus,
      accountId: "111",
      userId: "111",
      userHandle: "alice",
      userName: "Alice",
      isPrimary: true,
    }
    const self = {
      ...connectedStatus,
      accountId: "44196397",
      userId: "44196397",
      userHandle: "Karpathy",
      userName: "Andrej Karpathy",
      isPrimary: false,
    }
    const expired = { ...alice, connected: false, state: "expired", status: "expired" }
    const snapshot = { accounts: [alice, self], primaryAccountId: "111" }
    let resolvePending!: (value: typeof snapshot) => void
    listAccounts = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePending = resolve
          }),
      )
      .mockResolvedValueOnce({ accounts: [expired, self], primaryAccountId: "111" })
      .mockResolvedValueOnce(snapshot)
    await act(async () => root.render(<XUnfollowButton author="@sama" />))
    await act(async () => root.render(null))
    await act(async () => root.render(<XUnfollowButton author="@karpathy" />))
    const button = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="x-unfollow-button"]')
    expect(button()).not.toBeNull()
    await act(async () => dispatchXAccountUpdated())
    expect(button()).toBeNull()
    await act(async () => resolvePending(snapshot))
    expect(button()).toBeNull()
    await act(async () => dispatchXAccountUpdated(alice))
    await act(async () => button()!.click())
    expect(document.querySelector('[data-testid="x-unfollow-account-picker"]')).toBeNull()
    unfollowUserSpy.mockResolvedValueOnce({
      ok: true,
      userId: "44196397",
      screenName: "karpathy",
      name: "Andrej Karpathy",
      alreadyUnfollowed: false,
    })
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="x-unfollow-confirm"]')!.click(),
    )
    expect(unfollowUserSpy).toHaveBeenCalledWith({ screenName: "karpathy", accountId: "111" })
    expect(button()?.disabled).toBe(true)
  })

  it("uses the bound or controlled account directly even when listAccounts is available", async () => {
    listAccounts = vi.fn()
    const bob = {
      ...connectedStatus,
      accountId: "222",
      userId: "222",
      userHandle: "bob",
      userName: "Bob",
      isPrimary: false,
    }
    getAccountStatusSpy.mockResolvedValueOnce(bob)
    await act(async () => root.render(<XUnfollowButton accountId="222" author="@sama" />))
    expect(getAccountStatusSpy).toHaveBeenCalledWith({ accountId: "222" })
    await act(async () => root.render(<XUnfollowButton accountStatus={bob} author="@karpathy" />))
    expect(getAccountStatusSpy).toHaveBeenCalledTimes(1)
    expect(listAccounts).not.toHaveBeenCalled()
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="x-unfollow-button"]')!.click(),
    )
    expect(document.querySelector('[data-testid="x-unfollow-account-picker"]')).toBeNull()
    unfollowUserSpy.mockResolvedValueOnce({
      ok: true,
      userId: "44196397",
      screenName: "karpathy",
      name: "Andrej Karpathy",
      alreadyUnfollowed: false,
    })
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="x-unfollow-confirm"]')!.click(),
    )
    expect(unfollowUserSpy).toHaveBeenCalledWith({ screenName: "karpathy", accountId: "222" })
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
