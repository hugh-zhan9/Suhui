import * as Dialog from "@radix-ui/react-dialog"
import { Button } from "@suhui/components/ui/button/index.js"
import type { RuntimeXAccountStatus } from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { cn } from "@suhui/utils/utils"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"

import { toast } from "~/lib/toast"

import {
  dispatchXAccountUpdated,
  extractXAuthorHandle,
  getErrorMessage,
  isXHandleUnfollowed,
  isXHandleBlocked,
  subscribeBlockedXHandles,
  normalizeXHandleKey,
  subscribeUnfollowedXHandles,
  X_ACCOUNT_UPDATED_EVENT,
} from "./utils"

const cachedAccounts = new Map<string | null, RuntimeXAccountStatus[]>()
const accountSubscriptions = new Map<string | null, { count: number; dispose: () => void }>()
const accountListeners = new Set<() => void>()

function subscribeAccounts(listener: () => void) {
  accountListeners.add(listener)
  return () => accountListeners.delete(listener)
}

function updateCachedAccounts(key: string | null, accounts: RuntimeXAccountStatus[]) {
  cachedAccounts.set(key, accounts)
  for (const listener of accountListeners) listener()
}

/** Test-only helper to clear the module-level X account status cache between test cases. */
export function __resetXAccountStatusCacheForTest(): void {
  cachedAccounts.clear()
}

export interface XUserActionButtonProps {
  /** Optional bound X accountId when viewing an entry from an account-scoped feed. */
  accountId?: string | null
  entryUrl?: string | null
  author?: string | null
  authorUrl?: string | null
  /** Optional controlled account status; when omitted, fetches and subscribes automatically. */
  accountStatus?: RuntimeXAccountStatus | null
  className?: string
}

export const XUserActionButton = ({
  action,
  onConfirm,
  accountId,
  entryUrl,
  author,
  authorUrl,
  accountStatus: controlledStatus,
  className,
}: XUserActionButtonProps & {
  action: "block" | "unfollow"
  onConfirm: (handle: string, accountId: string | null, accountTag: string) => Promise<void>
}) => {
  const blocking = action === "block"
  const label = blocking ? "拉黑" : "取消关注"
  const isDone = blocking ? isXHandleBlocked : isXHandleUnfollowed
  const cleanAccountId = accountId?.trim() || null
  const cacheKey = cleanAccountId?.toLowerCase() ?? null
  const isControlled = controlledStatus !== undefined
  const hasAccountList =
    !isControlled && !cleanAccountId && typeof runtimeClient.x.listAccounts === "function"
  const fetchedAccounts = useSyncExternalStore(
    subscribeAccounts,
    () => cachedAccounts.get(cacheKey) ?? null,
    () => null,
  )
  const [confirmation, setConfirmation] = useState<{
    handle: string
    accountId: string | null
  } | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const mountedRef = useRef(true)

  const handle = extractXAuthorHandle({
    url: entryUrl,
    authorUrl,
    author,
  })
  const handleKey = handle ? normalizeXHandleKey(handle) : ""
  const accounts = isControlled
    ? controlledStatus
      ? [controlledStatus]
      : []
    : (fetchedAccounts ?? [])
  const eligibleAccounts = accounts.filter(
    (acct) =>
      acct.connected && (!acct.userHandle || normalizeXHandleKey(acct.userHandle) !== handleKey),
  )
  const doneCount = useSyncExternalStore(
    blocking ? subscribeBlockedXHandles : subscribeUnfollowedXHandles,
    () =>
      eligibleAccounts.filter((acct) => isDone(handleKey, cleanAccountId ?? acct.accountId)).length,
    () => 0,
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (isControlled || !handle) return

    // The two adjacent actions share one status request and one account-change listener.
    const release = () => {
      const active = accountSubscriptions.get(cacheKey)!
      if (--active.count === 0) {
        active.dispose()
        accountSubscriptions.delete(cacheKey)
      }
    }
    const active = accountSubscriptions.get(cacheKey)
    if (active) {
      active.count++
      return release
    }

    let request = 0
    const loadAccounts = async () => {
      const current = ++request
      try {
        let next: RuntimeXAccountStatus[]
        if (hasAccountList) {
          next = (await runtimeClient.x.listAccounts()).accounts
        } else {
          const status = cleanAccountId
            ? await runtimeClient.x.getAccountStatus({ accountId: cleanAccountId })
            : await runtimeClient.x.getAccountStatus()
          next = [status]
        }
        if (current === request) updateCachedAccounts(cacheKey, next)
      } catch {
        // Status refresh is non-blocking. Keep the last known account snapshot.
      }
    }
    void loadAccounts()

    const handleUpdated = (event: Event) => {
      const { detail } = event as CustomEvent<RuntimeXAccountStatus | null>
      if (
        hasAccountList ||
        !detail ||
        (cacheKey ? detail.accountId?.toLowerCase() !== cacheKey : detail.isPrimary === false)
      ) {
        void loadAccounts()
      } else {
        request++
        updateCachedAccounts(cacheKey, [detail])
      }
    }
    const canListen =
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function" &&
      typeof window.removeEventListener === "function"
    if (canListen) {
      window.addEventListener(X_ACCOUNT_UPDATED_EVENT, handleUpdated)
    }

    accountSubscriptions.set(cacheKey, {
      count: 1,
      dispose() {
        request++
        if (canListen) window.removeEventListener(X_ACCOUNT_UPDATED_EVENT, handleUpdated)
      },
    })
    return release
  }, [cacheKey, cleanAccountId, handle, isControlled, hasAccountList])

  if (!handle || eligibleAccounts.length === 0) return null

  const selectedAccount = eligibleAccounts.find(
    (acct) => (cleanAccountId ?? acct.accountId ?? null) === confirmation?.accountId,
  )
  const targetId = confirmation?.accountId
  const acctTag = targetId && selectedAccount?.userHandle ? ` @${selectedAccount.userHandle} ` : ""

  const handleConfirm = async () => {
    if (!selectedAccount || submittingRef.current) return
    submittingRef.current = true
    setIsSubmitting(true)
    try {
      await onConfirm(handle, targetId ?? null, acctTag)
      if (mountedRef.current) setConfirmation(null)
    } catch (error) {
      toast.error(`${label}失败`, {
        description: getErrorMessage(error),
      })
      if (hasAccountList) {
        dispatchXAccountUpdated()
      } else {
        const refresh = targetId
          ? runtimeClient.x.getAccountStatus({ accountId: targetId })
          : runtimeClient.x.getAccountStatus()
        void refresh.then(dispatchXAccountUpdated).catch(() => {})
      }
    } finally {
      submittingRef.current = false
      if (mountedRef.current) {
        setIsSubmitting(false)
      }
    }
  }

  if (doneCount === eligibleAccounts.length) {
    return (
      <button
        type="button"
        disabled
        data-testid={`x-${action}-button`}
        {...(blocking ? { "data-blocked": "true" } : { "data-unfollowed": "true" })}
        aria-label={`已${label} @${handle}`}
        className={cn(
          "inline-flex shrink-0 cursor-default items-center gap-1.5 rounded-full border border-border/70 bg-fill-tertiary/60 px-3 py-1.5 text-xs font-medium text-text-tertiary",
          className,
        )}
      >
        <i className="i-mgc-check-circle-cute-re size-3.5" />
        <span>已{label}</span>
      </button>
    )
  }

  return (
    <>
      <button
        type="button"
        data-testid={`x-${action}-button`}
        {...(blocking ? { "data-blocked": "false" } : { "data-unfollowed": "false" })}
        onClick={() => {
          const first = eligibleAccounts.find(
            (acct) => !isDone(handle, cleanAccountId ?? acct.accountId),
          )!
          setConfirmation({ handle, accountId: cleanAccountId ?? first.accountId ?? null })
        }}
        className={cn(
          "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:border-red/40 hover:bg-red/5 hover:text-red",
          className,
        )}
      >
        <i
          className={cn(
            "size-3.5",
            blocking ? "i-mgc-minus-circle-cute-fi" : "i-mgc-user-3-cute-re",
          )}
        />
        <span>{label}</span>
      </button>

      <Dialog.Root
        open={
          confirmation?.handle === handle && Boolean(selectedAccount) && !isDone(handle, targetId)
        }
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !isSubmitting) setConfirmation(null)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-[1px]" />
          <Dialog.Content
            data-testid={`x-${action}-confirm-dialog`}
            className="fixed left-1/2 top-1/2 z-[101] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-background p-5 shadow-xl focus:outline-none"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <i className="i-mgc-warning-cute-re size-5 shrink-0 text-red" />
                <Dialog.Title className="text-base font-semibold text-text">
                  {`确认${label} @${handle}？`}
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
              {blocking
                ? `将在你的 X 账号${acctTag}中拉黑 @${handle}，解除双方的关注关系，For You 将不再推荐对方的推文。本地会立即清理所有订阅中 @${handle} 未收藏且没有笔记或高亮的推文，已收藏或做过标注的推文会保留。`
                : `这会直接在你的 X 账号${acctTag}中取消关注 @${handle}（属于账号写操作）。后续「X · Following」同步将不再拉取 TA 的新推文，本地已保存的文章与笔记不会被删除。`}
            </Dialog.Description>

            {!cleanAccountId && eligibleAccounts.length > 1 && (
              <fieldset data-testid={`x-${action}-account-picker`} className="mt-4">
                <legend className="mb-2 text-sm font-medium text-text">
                  选择{blocking ? "拉黑" : "取关"}账号
                </legend>
                <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto">
                  {eligibleAccounts.map((acct) => {
                    const done = isDone(handle, acct.accountId)
                    const selected = targetId === acct.accountId
                    return (
                      <button
                        key={acct.accountId}
                        type="button"
                        data-testid={`x-${action}-account-option-${acct.accountId}`}
                        aria-pressed={selected}
                        disabled={done || isSubmitting}
                        onClick={() => setConfirmation({ handle, accountId: acct.accountId! })}
                        className={cn(
                          "rounded-full border px-3 py-1.5 text-sm disabled:opacity-50",
                          selected
                            ? "border-accent bg-accent/10 text-accent"
                            : "border-border text-text-secondary hover:bg-fill-tertiary",
                        )}
                      >
                        <span>{acct.userHandle ? `@${acct.userHandle}` : acct.accountId}</span>
                        {done && <span> (已{blocking ? "拉黑" : "取关"})</span>}
                      </button>
                    )
                  })}
                </div>
              </fieldset>
            )}

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isSubmitting}
                data-testid={`x-${action}-cancel`}
                onClick={() => setConfirmation(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                isLoading={isSubmitting}
                disabled={isSubmitting}
                data-testid={`x-${action}-confirm`}
                buttonClassName="bg-red-500 text-white hover:bg-red-600"
                onClick={() => void handleConfirm()}
              >
                确认{label}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}
