import { beforeEach, describe, expect, it, vi } from "vitest"

import { XIpcService } from "./x"

const { openXLoginWindow, fetchCurrentUserProfile, updateProfile, waitUntilUsable, xService } =
  vi.hoisted(() => ({
    openXLoginWindow: vi.fn(),
    fetchCurrentUserProfile: vi.fn(),
    updateProfile: vi.fn(),
    waitUntilUsable: vi.fn(async () => {}),
    xService: {
      getAccountStatus: vi.fn(),
      saveSession: vi.fn(),
      clearSession: vi.fn(),
      listUserLists: vi.fn(),
      previewSource: vi.fn(),
      getCachedReplies: vi.fn(),
      fetchEntryReplies: vi.fn(),
      fetchEntryArticle: vi.fn(),
      unfollowUser: vi.fn(),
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
