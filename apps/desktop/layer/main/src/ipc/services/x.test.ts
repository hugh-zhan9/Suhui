import { beforeEach, describe, expect, it, vi } from "vitest"

import { XIpcService } from "./x"

const { openXLoginWindow, fetchCurrentUserProfile, updateProfile, waitUntilUsable, xService } =
  vi.hoisted(() => ({
    openXLoginWindow: vi.fn(),
    fetchCurrentUserProfile: vi.fn(),
    updateProfile: vi.fn(),
    waitUntilUsable: vi.fn(async () => {}),
    xService: {
      listAccounts: vi.fn(),
      setPrimaryAccount: vi.fn(),
      removeAccount: vi.fn(),
      verifySavedAccount: vi.fn(),
      getAccountStatus: vi.fn(),
      saveSession: vi.fn(),
      clearSession: vi.fn(),
      listUserLists: vi.fn(),
      previewSource: vi.fn(),
      getCachedReplies: vi.fn(),
      fetchEntryReplies: vi.fn(),
      fetchEntryArticle: vi.fn(),
      unfollowUser: vi.fn(),
      blockUser: vi.fn(),
    },
  }))

vi.mock("electron-ipc-decorator", () => ({
  IpcMethod: () => () => {},
  IpcService: class {},
}))

vi.mock("~/window/x-login", () => ({
  openXLoginWindow,
}))

vi.mock("~/application/x/client", () => ({
  xClient: {
    fetchCurrentUserProfile,
  },
}))

vi.mock("~/application/x/session", () => ({
  xSessionStore: {
    updateProfile,
  },
}))

vi.mock("~/application/x/service", () => ({
  xApplicationService: xService,
}))

vi.mock("~/manager/db", () => ({
  DBManager: {
    waitUntilUsable,
  },
}))

describe("XIpcService", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    waitUntilUsable.mockImplementation(async () => {})
  })

  it("opens the interactive X login window, hydrates user profile, and returns safe status", async () => {
    const ownerWindow = { id: 7 }
    const ctx = {
      sender: {
        getOwnerBrowserWindow: () => ownerWindow,
      },
    } as any
    const safeStatus = {
      connected: true,
      status: "connected",
      state: "connected",
      userId: "42",
      userHandle: "suhui",
      userName: "Suhui",
      userAvatar: "https://example.test/a.png",
      updatedAt: 100,
      lastError: null,
      rateLimitResetAt: null,
      retryAfter: null,
    }
    openXLoginWindow.mockResolvedValueOnce({
      status: "authenticated",
      account: { connected: true, status: "connected" },
    })
    fetchCurrentUserProfile.mockResolvedValueOnce({
      id: "42",
      handle: "suhui",
      name: "Suhui",
      avatarUrl: "https://example.test/a.png",
    })
    xService.getAccountStatus.mockReturnValueOnce(safeStatus)

    const service = new XIpcService()
    const result = await service.openLoginWindow(ctx, { clearExistingCookies: true })

    expect(openXLoginWindow).toHaveBeenCalledWith({
      parent: ownerWindow,
      clearExistingCookies: true,
    })
    expect(updateProfile).toHaveBeenCalledWith({
      userId: "42",
      userHandle: "suhui",
      userName: "Suhui",
      userAvatar: "https://example.test/a.png",
    })
    expect(result).toEqual({ status: "authenticated", account: safeStatus })
  })

  it("verifies the ID returned by login and delegates account selection", async () => {
    const service = new XIpcService()
    const ctx = { sender: {} } as any
    const options = { accountId: "bob" }
    openXLoginWindow.mockResolvedValueOnce({
      status: "authenticated",
      account: { accountId: "222" },
    })
    xService.verifySavedAccount.mockResolvedValueOnce({ accountId: "222", isPrimary: false })
    await expect(service.openLoginWindow(ctx, options)).resolves.toEqual({
      status: "authenticated",
      account: { accountId: "222", isPrimary: false },
    })
    expect(openXLoginWindow).toHaveBeenCalledWith(expect.objectContaining(options))
    expect(xService.verifySavedAccount).toHaveBeenCalledWith("222")
    expect(fetchCurrentUserProfile).not.toHaveBeenCalled()
    service.listAccounts()
    service.setPrimaryAccount(ctx, options)
    service.getAccountStatus(ctx, options)
    await service.listUserLists(ctx, options)
    service.removeAccount(ctx, options)
    service.clearSession(ctx, options)
    expect(xService.listAccounts).toHaveBeenCalledWith()
    expect(xService.setPrimaryAccount).toHaveBeenCalledWith("bob")
    expect(xService.getAccountStatus).toHaveBeenCalledWith("bob")
    expect(xService.listUserLists).toHaveBeenCalledWith(options)
    expect(xService.removeAccount).toHaveBeenCalledWith("bob")
    expect(xService.clearSession).toHaveBeenCalledWith("bob")
  })

  it("returns cancelled when the login window is closed without authenticating", async () => {
    openXLoginWindow.mockResolvedValueOnce({ status: "cancelled" })
    const service = new XIpcService()
    await expect(service.openLoginWindow({ sender: {} } as any)).resolves.toEqual({
      status: "cancelled",
    })
    expect(fetchCurrentUserProfile).not.toHaveBeenCalled()
  })

  it("waits for DB readiness before loading cached or live entry replies or articles", async () => {
    const service = new XIpcService()
    xService.getCachedReplies.mockResolvedValueOnce([])
    xService.fetchEntryReplies.mockResolvedValueOnce([{ id: "r1" }])
    const articleResult = {
      entryId: "e1",
      articleId: "art1",
      articleState: "full" as const,
      title: "X Article",
      description: "Excerpt",
      content: '<article class="x-tweet x-article-tweet"></article>',
      media: null,
    }
    xService.fetchEntryArticle.mockResolvedValueOnce(articleResult)

    await expect(service.getCachedReplies({} as any, "e1", { orderBy: "likes" })).resolves.toEqual(
      [],
    )
    await expect(
      service.fetchEntryReplies({} as any, "e1", { forceRefresh: true }),
    ).resolves.toEqual([{ id: "r1" }])
    await expect(
      service.fetchEntryArticle({} as any, "e1", { forceRefresh: true }),
    ).resolves.toEqual(articleResult)
    expect(xService.fetchEntryArticle).toHaveBeenCalledWith("e1", { forceRefresh: true })
    expect(waitUntilUsable).toHaveBeenCalledTimes(3)
  })

  it("forwards the confirmed block and its cleanup result", async () => {
    const input = { accountId: "222", screenName: "alice_dev" }
    const result = {
      ok: true,
      userId: "999",
      screenName: "alice_dev",
      name: "Alice",
      removedEntryIds: ["e1"],
      preservedEntryCount: 2,
    }
    xService.blockUser.mockResolvedValueOnce(result)
    await expect(new XIpcService().blockUser({} as any, input)).resolves.toEqual(result)
    expect(xService.blockUser).toHaveBeenCalledWith(input)
  })

  it("delegates manual single-user unfollowUser to xApplicationService", async () => {
    const service = new XIpcService()
    const expected = {
      ok: true as const,
      userId: "44196397",
      screenName: "karpathy",
      name: "Andrej Karpathy",
      alreadyUnfollowed: false,
    }
    xService.unfollowUser.mockResolvedValueOnce(expected)

    await expect(service.unfollowUser({} as any, { screenName: "karpathy" })).resolves.toEqual(
      expected,
    )
    expect(xService.unfollowUser).toHaveBeenCalledWith({ screenName: "karpathy" })
  })
})
