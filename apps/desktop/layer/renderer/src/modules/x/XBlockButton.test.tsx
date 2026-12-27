// @vitest-environment happy-dom

import type { RuntimeXAccountStatus } from "@suhui/store/runtime"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { __resetBlockedXHandlesForTest, isXHandleBlocked } from "./utils"
import { XBlockButton } from "./XBlockButton"
import { __resetXAccountStatusCacheForTest, XUnfollowButton } from "./XUnfollowButton"

const { x, removeEntriesByIds, invalidateQueries, resetFromRemote, toast } = vi.hoisted(() => ({
  x: { blockUser: vi.fn(), getAccountStatus: vi.fn(), listAccounts: vi.fn() },
  removeEntriesByIds: vi.fn(),
  invalidateQueries: vi.fn(),
  resetFromRemote: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock("@suhui/store/runtime", () => ({ runtimeClient: { x } }))
vi.mock("@suhui/store/entry/store", () => ({ entryActions: { removeEntriesByIds } }))
vi.mock("@suhui/store/unread/store", () => ({ unreadSyncService: { resetFromRemote } }))
vi.mock("~/lib/query-client", () => ({ queryClient: { invalidateQueries } }))
vi.mock("~/lib/toast", () => ({ toast }))

const reader: RuntimeXAccountStatus = {
  accountId: "111",
  connected: true,
  state: "connected",
  status: "connected",
  userId: "111",
  userHandle: "reader",
  userName: "Reader",
  userAvatar: null,
  updatedAt: 1_760_000_000_000,
  lastError: null,
  rateLimitResetAt: null,
  retryAfter: null,
}
const result = {
  ok: true,
  userId: "999",
  screenName: "Alice_Dev",
  name: "Alice",
  removedEntryIds: ["e1", "e2"],
  preservedEntryCount: 1,
}
const button = (id: string) =>
  document.querySelector<HTMLButtonElement>(`[data-testid="x-block-${id}"]`)!
const click = (id: string) => act(async () => button(id).click())

describe("XBlockButton", () => {
  let root: Root

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
    vi.stubGlobal("window", document.defaultView)
    const container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    __resetBlockedXHandlesForTest()
    __resetXAccountStatusCacheForTest()
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it("hides for self, disconnected accounts and non-X articles", async () => {
    await act(async () =>
      root.render(
        <>
          <XBlockButton author="@READER" accountStatus={reader} />
          <XBlockButton author="@alice_dev" accountStatus={null} />
          <XBlockButton
            entryUrl="https://example.org/alice_dev/status/123"
            accountStatus={reader}
          />
        </>,
      ),
    )
    expect(button("button")).toBeNull()
  })

  it("requires confirmation, submits once and removes only returned IDs across sibling views", async () => {
    let resolve!: (data: typeof result) => void
    x.blockUser.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    await act(async () =>
      root.render(
        <>
          <XBlockButton
            accountId="111"
            entryUrl="https://x.com/alice_dev/status/123"
            accountStatus={reader}
          />
          <XBlockButton authorUrl="https://twitter.com/ALICE_Dev" accountStatus={reader} />
        </>,
      ),
    )
    expect(button("button").dataset.blocked).toBe("false")
    await click("button")
    expect(button("confirm-dialog").textContent).toContain("确认拉黑 @alice_dev？")
    expect(button("confirm-dialog").textContent).toContain("For You")
    expect(button("confirm-dialog").textContent).toContain("未收藏且没有笔记或高亮")
    expect(button("account-picker")).toBeNull()
    await click("cancel")
    expect(button("confirm-dialog")).toBeNull()
    expect(x.blockUser).not.toHaveBeenCalled()
    await click("button")
    await click("confirm")
    expect(button("confirm").disabled).toBe(true)
    expect(x.blockUser).toHaveBeenCalledTimes(1)
    expect(x.blockUser).toHaveBeenCalledWith({ screenName: "alice_dev", accountId: "111" })
    expect(removeEntriesByIds).not.toHaveBeenCalled()
    await act(async () => resolve(result))
    expect(removeEntriesByIds).toHaveBeenCalledWith(["e1", "e2"])
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["entries"] })
    expect(resetFromRemote).toHaveBeenCalledTimes(1)
    expect(button("confirm-dialog")).toBeNull()
    expect(document.querySelectorAll('[data-blocked="true"]:disabled')).toHaveLength(2)
    expect(button("button").textContent).toContain("已拉黑")
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("2 条本地推文"))
  })

  it("shares account reads with unfollow and selects each eligible account independently", async () => {
    const bob = { ...reader, accountId: "222", userId: "222", userName: "Bob", userHandle: "bob" }
    x.listAccounts.mockResolvedValue({ accounts: [reader, bob], primaryAccountId: "111" })
    x.blockUser.mockResolvedValue({ ...result, removedEntryIds: [] })
    await act(async () =>
      root.render(
        <>
          <XUnfollowButton author="@old_name" />
          <XBlockButton author="@old_name" />
        </>,
      ),
    )
    expect(x.listAccounts).toHaveBeenCalledTimes(1)
    await click("button")
    expect(button("account-picker").textContent).toContain("@bob")
    await click("account-option-222")
    expect(x.blockUser).not.toHaveBeenCalled()
    await click("confirm")
    expect(x.blockUser).toHaveBeenNthCalledWith(1, { accountId: "222", screenName: "old_name" })
    expect(isXHandleBlocked("alice_dev", "222")).toBe(true)
    expect(isXHandleBlocked("old_name", "111")).toBe(false)
    await click("button")
    expect(button("account-option-222").disabled).toBe(true)
    expect(button("account-option-111").getAttribute("aria-pressed")).toBe("true")
    await click("confirm")
    expect(x.blockUser).toHaveBeenNthCalledWith(2, { accountId: "111", screenName: "old_name" })
    expect(button("button").disabled).toBe(true)
    expect(removeEntriesByIds).not.toHaveBeenCalled()
    expect(resetFromRemote).not.toHaveBeenCalled()
    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it("reports a failed bound-account write without marking the handle or cleaning entries", async () => {
    x.getAccountStatus.mockResolvedValue(reader)
    x.blockUser.mockRejectedValueOnce(new Error("操作过于频繁"))
    await act(async () => root.render(<XBlockButton accountId="111" author="@alice_dev" />))
    expect(x.listAccounts).not.toHaveBeenCalled()
    await click("button")
    await click("confirm")
    expect(x.blockUser).toHaveBeenCalledWith({ accountId: "111", screenName: "alice_dev" })
    expect(toast.error).toHaveBeenCalledWith("拉黑失败", { description: "操作过于频繁" })
    expect(button("button").dataset.blocked).toBe("false")
    expect(removeEntriesByIds).not.toHaveBeenCalled()
  })
})
