import { entryActions } from "@suhui/store/entry/store"
import { runtimeClient } from "@suhui/store/runtime"
import { unreadSyncService } from "@suhui/store/unread/store"

import { queryClient } from "~/lib/query-client"
import { toast } from "~/lib/toast"

import { getErrorMessage, markXHandleBlocked } from "./utils"
import { XUserActionButton, type XUserActionButtonProps } from "./XUserActionButton"

export const XBlockButton = (props: XUserActionButtonProps) => (
  <XUserActionButton
    {...props}
    action="block"
    onConfirm={async (handle, accountId, acctTag) => {
      const result = await runtimeClient.x.blockUser(
        accountId ? { screenName: handle, accountId } : { screenName: handle },
      )
      markXHandleBlocked(handle, accountId)
      markXHandleBlocked(result.screenName, accountId)
      const count = result.removedEntryIds.length
      if (count > 0) {
        entryActions.removeEntriesByIds(result.removedEntryIds)
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: ["entries"] }),
          unreadSyncService.resetFromRemote(),
        ]).catch((error) =>
          toast.error("刷新本地列表失败", { description: getErrorMessage(error) }),
        )
      }
      toast.success(
        `已在 X 账号${acctTag}中拉黑 @${result.screenName || handle}，清理了 ${count} 条本地推文`,
      )
    }}
  />
)
