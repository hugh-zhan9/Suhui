import * as Dialog from "@radix-ui/react-dialog"
import { Button } from "@suhui/components/ui/button/index.js"
import type { RuntimeXAccountStatus } from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { cn } from "@suhui/utils/utils"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"

import { toast } from "~/lib/toast"

import {
  dispatchXAccountUpdated,
  extractXAuthorHandle,
  getErrorMessage,
  isXHandleUnfollowed,
  markXHandleUnfollowed,
  normalizeXHandleKey,
  subscribeUnfollowedXHandles,
  X_ACCOUNT_UPDATED_EVENT,
} from "./utils"

const PRIMARY_ACCOUNT_CACHE_KEY = "__primary__"
const cachedXAccountStatusByKey = new Map<string, RuntimeXAccountStatus | null>()
const xAccountStatusListeners = new Set<
  (cacheKey: string, status: RuntimeXAccountStatus | null) => void
>()

function resolveAccountCacheKey(accountId?: string | null): string {
  return accountId?.trim().toLowerCase() || PRIMARY_ACCOUNT_CACHE_KEY
}

function updateCachedXAccountStatus(cacheKey: string, next: RuntimeXAccountStatus | null): void {
  cachedXAccountStatusByKey.set(cacheKey, next)
  for (const listener of xAccountStatusListeners) {
    listener(cacheKey, next)
  }
}

/** Test-only helper to clear the module-level X account status cache between test cases. */
export function __resetXAccountStatusCacheForTest(): void {
  cachedXAccountStatusByKey.clear()
}

export interface XUnfollowButtonProps {
  /** Optional bound X accountId when viewing an entry from an account-scoped feed. */
  accountId?: string | null
  entryUrl?: string | null
  author?: string | null
  authorUrl?: string | null
  /** Optional controlled account status; when omitted, fetches and subscribes automatically. */
  accountStatus?: RuntimeXAccountStatus | null
  className?: string
}

export const XUnfollowButton = ({
  accountId,
  entryUrl,
  author,
  authorUrl,
  accountStatus: controlledStatus,
  className,
}: XUnfollowButtonProps) => {
  const cleanAccountId = accountId?.trim() || null
  const cacheKey = resolveAccountCacheKey(cleanAccountId)
  const [fetchedStatus, setFetchedStatus] = useState<RuntimeXAccountStatus | null>(
    () => cachedXAccountStatusByKey.get(cacheKey) ?? null,
  )
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const mountedRef = useRef(true)

  const isControlled = controlledStatus !== undefined
  const status = isControlled ? controlledStatus : fetchedStatus

  const handle = extractXAuthorHandle({
    url: entryUrl,
    authorUrl,
    author,
  })
  const handleKey = handle ? normalizeXHandleKey(handle) : ""
  const unfollowScopeId = cleanAccountId ?? status?.accountId ?? null

  const isUnfollowed = useSyncExternalStore(
    subscribeUnfollowedXHandles,
    () => (handle ? isXHandleUnfollowed(handle, unfollowScopeId) : false),
    () => false,
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const fetchTargetAccountStatus = useCallback(
    () =>
      cleanAccountId
        ? runtimeClient.x.getAccountStatus({ accountId: cleanAccountId })
        : runtimeClient.x.getAccountStatus(),
    [cleanAccountId],
  )

  const loadStatus = useCallback(async () => {
    try {
      const next = await fetchTargetAccountStatus()
      updateCachedXAccountStatus(cacheKey, next)
      if (mountedRef.current) setFetchedStatus(next)
    } catch {
      // Non-blocking: hide button gracefully if status check fails transiently.
    }
  }, [cacheKey, fetchTargetAccountStatus])

  useEffect(() => {
    if (isControlled || !handle) return

    let active = true
    const handleCacheUpdate = (updatedKey: string, next: RuntimeXAccountStatus | null) => {
      if (active && updatedKey === cacheKey) setFetchedStatus(next)
    }
    xAccountStatusListeners.add(handleCacheUpdate)

    const existingCached = cachedXAccountStatusByKey.get(cacheKey)
    if (existingCached !== undefined) {
      setFetchedStatus(existingCached)
    } else {
      setFetchedStatus(null)
    }

    void fetchTargetAccountStatus()
      .then((next) => {
        updateCachedXAccountStatus(cacheKey, next)
        if (active) setFetchedStatus(next)
      })
      .catch(() => {})

    const handleUpdated = (event: Event) => {
      const { detail } = event as CustomEvent<RuntimeXAccountStatus | null>
      if (
        detail &&
        (!cleanAccountId || detail.accountId?.toLowerCase() === cleanAccountId.toLowerCase())
      ) {
        if (!cleanAccountId && detail.isPrimary === false) {
          void loadStatus()
        } else {
          updateCachedXAccountStatus(cacheKey, detail)
        }
      } else {
        void loadStatus()
      }
    }
    const canListen =
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function" &&
      typeof window.removeEventListener === "function"
    if (canListen) {
      window.addEventListener(X_ACCOUNT_UPDATED_EVENT, handleUpdated)
    }

    return () => {
      active = false
      xAccountStatusListeners.delete(handleCacheUpdate)
      if (canListen) {
        window.removeEventListener(X_ACCOUNT_UPDATED_EVENT, handleUpdated)
      }
    }
  }, [cacheKey, cleanAccountId, fetchTargetAccountStatus, handle, isControlled, loadStatus])

  const handleConfirmUnfollow = useCallback(async () => {
    if (!handle || submittingRef.current) return
    submittingRef.current = true
    setIsSubmitting(true)
    try {
      const result = cleanAccountId
        ? await runtimeClient.x.unfollowUser({ screenName: handle, accountId: cleanAccountId })
        : await runtimeClient.x.unfollowUser({ screenName: handle })
      const resolvedHandle = result.screenName || handle
      markXHandleUnfollowed(handle, unfollowScopeId)
      if (result.screenName) {
        markXHandleUnfollowed(result.screenName, unfollowScopeId)
      }
      if (mountedRef.current) {
        setConfirmOpen(false)
      }
      const acctTag = cleanAccountId && status?.userHandle ? ` @${status.userHandle}` : ""
      if (result.alreadyUnfollowed) {
        toast.info(`你当前并未${acctTag ? `在${acctTag}中` : ""}关注 @${resolvedHandle}`)
      } else {
        toast.success(`已在 X 账号${acctTag}中取消关注 @${resolvedHandle}`)
      }
    } catch (error) {
      toast.error("取消关注失败", {
        description: getErrorMessage(error),
      })
      void fetchTargetAccountStatus()
        .then((fresh) => {
          updateCachedXAccountStatus(cacheKey, fresh)
          if (mountedRef.current && !isControlled) setFetchedStatus(fresh)
          dispatchXAccountUpdated(fresh)
        })
        .catch(() => {})
    } finally {
      submittingRef.current = false
      if (mountedRef.current) {
        setIsSubmitting(false)
      }
    }
  }, [
    cacheKey,
    cleanAccountId,
    fetchTargetAccountStatus,
    handle,
    isControlled,
    status?.userHandle,
    unfollowScopeId,
  ])

  if (!handle) return null
  if (!status?.connected) return null
  if (status.userHandle && normalizeXHandleKey(status.userHandle) === handleKey) return null

  const boundHandleLabel = cleanAccountId && status.userHandle ? ` @${status.userHandle}` : ""

  if (isUnfollowed) {
    return (
      <button
        type="button"
        disabled
        data-testid="x-unfollow-button"
        data-unfollowed="true"
        aria-label={`已取消关注 @${handle}`}
        className={cn(
          "inline-flex shrink-0 cursor-default items-center gap-1.5 rounded-full border border-border/70 bg-fill-tertiary/60 px-3 py-1.5 text-xs font-medium text-text-tertiary",
          className,
        )}
      >
        <i className="i-mgc-check-circle-cute-re size-3.5" />
        <span>已取消关注</span>
      </button>
    )
  }

  return (
    <>
      <button
        type="button"
        data-testid="x-unfollow-button"
        data-unfollowed="false"
        onClick={() => setConfirmOpen(true)}
        className={cn(
          "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:border-red/40 hover:bg-red/5 hover:text-red",
          className,
        )}
      >
        <i className="i-mgc-user-3-cute-re size-3.5" />
        <span>取消关注</span>
      </button>

      <Dialog.Root
        open={confirmOpen}
        onOpenChange={(nextOpen) => {
          if (!isSubmitting) setConfirmOpen(nextOpen)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-[1px]" />
          <Dialog.Content
            data-testid="x-unfollow-confirm-dialog"
            className="fixed left-1/2 top-1/2 z-[101] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-background p-5 shadow-xl focus:outline-none"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <i className="i-mgc-warning-cute-re size-5 shrink-0 text-red" />
                <Dialog.Title className="text-base font-semibold text-text">
                  {`确认取消关注 @${handle}？`}
                </Dialog.Title>
              </div>
              <Dialog.Close
                type="button"
                disabled={isSubmitting}
                aria-label="关闭"
                className="rounded-md p-1 text-text-secondary transition-colors hover:bg-fill-tertiary hover:text-text disabled:pointer-events-none disabled:opacity-50"
              >
                <i className="i-mgc-close-cute-re size-4" />
              </Dialog.Close>
            </div>

            <Dialog.Description className="mt-3 text-sm leading-relaxed text-text-secondary">
              {`这会直接在你的 X 账号${boundHandleLabel}中取消关注 @${handle}（属于账号写操作）。后续「X · Following」同步将不再拉取 TA 的新推文，本地已保存的文章与笔记不会被删除。`}
            </Dialog.Description>

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isSubmitting}
                data-testid="x-unfollow-cancel"
                onClick={() => setConfirmOpen(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                isLoading={isSubmitting}
                disabled={isSubmitting}
                data-testid="x-unfollow-confirm"
                buttonClassName="bg-red-500 text-white hover:bg-red-600"
                onClick={() => void handleConfirmUnfollow()}
              >
                确认取消关注
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}
