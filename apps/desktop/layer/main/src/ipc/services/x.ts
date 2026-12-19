import type { XReplyOrderBy } from "@suhui/database/services/x-reply"
import type { XReplyItem as SharedXReplyItem } from "@suhui/shared/x"
import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"

import { xClient } from "~/application/x/client"
import type {
  XFetchEntryArticleOptions,
  XFetchEntryRepliesOptions,
  XFetchSourceEntriesOptions,
  XPreviewSourceResult,
  XSaveSessionInput,
  XServiceAccountStatus,
} from "~/application/x/service"
import { xApplicationService } from "~/application/x/service"
import { xSessionStore } from "~/application/x/session"
import type {
  XArticleHydrateResult,
  XListSummary,
  XUnfollowResult,
  XUnfollowUserInput,
} from "~/application/x/types"
import { DBManager } from "~/manager/db"
import { openXLoginWindow } from "~/window/x-login"

interface Sender extends Electron.WebContents {
  getOwnerBrowserWindow?: () => Electron.BrowserWindow | null
}

export type XIpcLoginWindowResult =
  | { status: "authenticated"; account: XServiceAccountStatus }
  | { status: "cancelled" }

export class XIpcService extends IpcService {
  static override readonly groupName = "x"

  @IpcMethod()
  getAccountStatus(_context: IpcContext): XServiceAccountStatus {
    return xApplicationService.getAccountStatus()
  }

  @IpcMethod()
  async openLoginWindow(
    context: IpcContext,
    options?: { clearExistingCookies?: boolean },
  ): Promise<XIpcLoginWindowResult> {
    const parent = (context.sender as Sender)?.getOwnerBrowserWindow?.() ?? null
    const result = await openXLoginWindow({
      parent,
      clearExistingCookies: options?.clearExistingCookies,
    })

    if (result.status === "cancelled") {
      return { status: "cancelled" }
    }

    try {
      const profile = await xClient.fetchCurrentUserProfile()
      if (profile) {
        xSessionStore.updateProfile({
          userId: profile.id,
          userHandle: profile.handle,
          userName: profile.name,
          userAvatar: profile.avatarUrl,
        })
      }
    } catch {
      // Offline / transient network errors keep the newly saved session marked connected;
      // auth/challenge/rate-limit errors are already reflected on xSessionStore by xClient.
    }

    return {
      status: "authenticated",
      account: xApplicationService.getAccountStatus(),
    }
  }

  @IpcMethod()
  saveSession(_context: IpcContext, input: XSaveSessionInput): Promise<XServiceAccountStatus> {
    return xApplicationService.saveSession(input)
  }

  @IpcMethod()
  clearSession(_context: IpcContext): XServiceAccountStatus {
    return xApplicationService.clearSession()
  }

  @IpcMethod()
  listUserLists(_context: IpcContext): Promise<XListSummary[]> {
    return xApplicationService.listUserLists()
  }

  @IpcMethod()
  previewSource(
    _context: IpcContext,
    input: string,
    options?: XFetchSourceEntriesOptions,
  ): Promise<XPreviewSourceResult> {
    return xApplicationService.previewSource(input, options)
  }

  @IpcMethod()
  async getCachedReplies(
    _context: IpcContext,
    entryId: string,
    options?: { orderBy?: XReplyOrderBy },
  ): Promise<SharedXReplyItem[]> {
    await DBManager.waitUntilUsable()
    return xApplicationService.getCachedReplies(entryId, options)
  }

  @IpcMethod()
  async fetchEntryReplies(
    _context: IpcContext,
    entryId: string,
    options?: XFetchEntryRepliesOptions,
  ): Promise<SharedXReplyItem[]> {
    await DBManager.waitUntilUsable()
    return xApplicationService.fetchEntryReplies(entryId, options)
  }

  @IpcMethod()
  async fetchEntryArticle(
    _context: IpcContext,
    entryId: string,
    options?: XFetchEntryArticleOptions,
  ): Promise<XArticleHydrateResult> {
    await DBManager.waitUntilUsable()
    return xApplicationService.fetchEntryArticle(entryId, options)
  }

  @IpcMethod()
  unfollowUser(_context: IpcContext, input: XUnfollowUserInput): Promise<XUnfollowResult> {
    return xApplicationService.unfollowUser(input)
  }
}
