import type { XReplyOrderBy } from "@suhui/database/services/x-reply"
import type { XReplyItem as SharedXReplyItem } from "@suhui/shared/x"
import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"

import { xClient } from "~/application/x/client"
import type {
  XAccountsListResult,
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
  XBlockResult,
  XBlockUserInput,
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
  getAccountStatus(
    _context: IpcContext,
    options?: { accountId?: string | null },
  ): XServiceAccountStatus {
    return xApplicationService.getAccountStatus(options?.accountId)
  }

  @IpcMethod()
  listAccounts(): XAccountsListResult | Promise<XAccountsListResult> {
    if (typeof xApplicationService.listAccountsWithHandleBackfill === "function") {
      return xApplicationService.listAccountsWithHandleBackfill()
    }
    return xApplicationService.listAccounts()
  }

  @IpcMethod()
  setPrimaryAccount(_context: IpcContext, input: { accountId: string }): XAccountsListResult {
    return xApplicationService.setPrimaryAccount(input.accountId)
  }

  @IpcMethod()
  removeAccount(_context: IpcContext, input: { accountId: string }): XAccountsListResult {
    return xApplicationService.removeAccount(input.accountId)
  }

  @IpcMethod()
  async openLoginWindow(
    context: IpcContext,
    options?: { clearExistingCookies?: boolean; accountId?: string | null },
  ): Promise<XIpcLoginWindowResult> {
    const parent = (context.sender as Sender)?.getOwnerBrowserWindow?.() ?? null
    const result = await openXLoginWindow({
      parent,
      clearExistingCookies: options?.clearExistingCookies,
      accountId: options?.accountId,
    })

    if (result.status === "cancelled") {
      return { status: "cancelled" }
    }

    if (result.account.accountId) {
      const verifyOptions = result.provisionalCreated
        ? {
            ...(options?.accountId ? { targetAccountId: options.accountId } : {}),
            provisionalCreated: true,
          }
        : undefined
      return {
        status: "authenticated",
        account: verifyOptions
          ? await xApplicationService.verifySavedAccount(result.account.accountId, verifyOptions)
          : await xApplicationService.verifySavedAccount(result.account.accountId),
      }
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
  clearSession(
    _context: IpcContext,
    options?: { accountId?: string | null },
  ): XServiceAccountStatus {
    return xApplicationService.clearSession(options?.accountId)
  }

  @IpcMethod()
  listUserLists(
    _context: IpcContext,
    options?: { accountId?: string | null },
  ): Promise<XListSummary[]> {
    return xApplicationService.listUserLists(options)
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
  blockUser(_context: IpcContext, input: XBlockUserInput): Promise<XBlockResult> {
    return xApplicationService.blockUser(input)
  }

  @IpcMethod()
  unfollowUser(_context: IpcContext, input: XUnfollowUserInput): Promise<XUnfollowResult> {
    return xApplicationService.unfollowUser(input)
  }
}
