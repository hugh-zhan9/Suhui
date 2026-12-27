import { runtimeClient } from "@suhui/store/runtime"

import { toast } from "~/lib/toast"

import { markXHandleUnfollowed } from "./utils"
import { XUserActionButton, type XUserActionButtonProps } from "./XUserActionButton"

export { __resetXAccountStatusCacheForTest } from "./XUserActionButton"
export type XUnfollowButtonProps = XUserActionButtonProps

export const XUnfollowButton = (props: XUnfollowButtonProps) => (
  <XUserActionButton
    {...props}
    action="unfollow"
    onConfirm={async (handle, accountId, acctTag) => {
      const result = await runtimeClient.x.unfollowUser(
        accountId ? { screenName: handle, accountId } : { screenName: handle },
      )
      const resolvedHandle = result.screenName || handle
      markXHandleUnfollowed(handle, accountId)
      markXHandleUnfollowed(resolvedHandle, accountId)
      if (result.alreadyUnfollowed) {
        toast.info(`你当前并未${acctTag ? `在${acctTag}中` : ""}关注 @${resolvedHandle}`)
      } else {
        toast.success(`已在 X 账号${acctTag}中取消关注 @${resolvedHandle}`)
      }
    }}
  />
)
