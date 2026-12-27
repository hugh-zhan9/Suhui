import { Button } from "@suhui/components/ui/button/index.js"
import { IN_ELECTRON } from "@suhui/shared/constants"
import type { RuntimeXAccountStatus } from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { cn } from "@suhui/utils/utils"
import { useCallback, useEffect, useState } from "react"

import { toast } from "~/lib/toast"

import {
  dispatchXAccountUpdated,
  getErrorMessage,
  getXConnectionState,
  isXAccountWarningState,
  X_ACCOUNT_UPDATED_EVENT,
} from "./utils"

export interface XAccountBannerProps {
  /** Optional bound X accountId for account-scoped feeds. */
  accountId?: string | null
  /** Optional controlled status; when omitted, fetches and subscribes automatically. */
  status?: RuntimeXAccountStatus | null
  onAccountUpdated?: (next: RuntimeXAccountStatus) => void
  className?: string
}

async function fetchEffectiveBannerStatus(
  accountId?: string | null,
): Promise<RuntimeXAccountStatus | null> {
  const cleanId = accountId?.trim() || null
  if (cleanId) {
    return runtimeClient.x.getAccountStatus({ accountId: cleanId })
  }
  if (typeof runtimeClient.x.listAccounts === "function") {
    const { accounts } = await runtimeClient.x.listAccounts()
    const primaryWarning = accounts.find((acct) => acct.isPrimary && isXAccountWarningState(acct))
    if (primaryWarning) return primaryWarning
    const anyWarning = accounts.find((acct) => isXAccountWarningState(acct))
    if (anyWarning) return anyWarning
    return accounts.find((acct) => acct.isPrimary) ?? accounts[0] ?? null
  }
  return runtimeClient.x.getAccountStatus()
}

export const XAccountBanner = ({
  accountId,
  status: controlledStatus,
  onAccountUpdated,
  className,
}: XAccountBannerProps) => {
  const [fetchedStatus, setFetchedStatus] = useState<RuntimeXAccountStatus | null>(null)
  const [isLoggingIn, setIsLoggingIn] = useState(false)

  const isControlled = controlledStatus !== undefined
  const status = isControlled ? controlledStatus : fetchedStatus

  const loadStatus = useCallback(async () => {
    try {
      const next = await fetchEffectiveBannerStatus(accountId)
      setFetchedStatus(next)
    } catch {
      // Non-blocking banner: avoid surfacing noisy errors if status check fails transiently.
    }
  }, [accountId])

  useEffect(() => {
    if (isControlled) return

    let active = true
    void fetchEffectiveBannerStatus(accountId)
      .then((next) => {
        if (active) setFetchedStatus(next)
      })
      .catch(() => {})

    const handleUpdated = (event: Event) => {
      const { detail } = event as CustomEvent<RuntimeXAccountStatus | null>
      if (detail && (!accountId || !detail.accountId || detail.accountId === accountId)) {
        if (!accountId && typeof runtimeClient.x.listAccounts === "function") {
          void loadStatus()
        } else {
          setFetchedStatus(detail)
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
      if (canListen) {
        window.removeEventListener(X_ACCOUNT_UPDATED_EVENT, handleUpdated)
      }
    }
  }, [accountId, isControlled, loadStatus])

  const targetAccountId = status?.accountId ?? accountId ?? null

  const handleRelogin = useCallback(async () => {
    if (!IN_ELECTRON) {
      toast.info("请在桌面端「设置 → 集成 → X 只读客户端」中重新登录或更新 Cookie")
      return
    }
    setIsLoggingIn(true)
    try {
      const result = targetAccountId
        ? await runtimeClient.x.openLoginWindow({ accountId: targetAccountId })
        : await runtimeClient.x.openLoginWindow()
      if (result.status === "authenticated") {
        if (!isControlled) setFetchedStatus(result.account)
        dispatchXAccountUpdated(result.account)
        onAccountUpdated?.(result.account)
        const handleLabel = result.account.userHandle ? ` @${result.account.userHandle}` : ""
        toast.success(`X 账号${handleLabel}已重新连接`)
      }
    } catch (error) {
      toast.error("重新登录 X 失败", {
        description: getErrorMessage(error),
      })
    } finally {
      setIsLoggingIn(false)
    }
  }, [isControlled, onAccountUpdated, targetAccountId])

  if (!isXAccountWarningState(status)) return null

  const state = getXConnectionState(status)
  const isVerification = state === "verification_required"
  const handleTag = status?.userHandle ? `@${status.userHandle}` : null

  return (
    <div
      role="alert"
      data-testid="x-account-banner"
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-sm",
        isVerification
          ? "border-red/30 bg-red/5 text-text"
          : "border-amber-500/30 bg-amber-500/5 text-text",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <i
          className={cn(
            "mt-0.5 size-4 shrink-0",
            isVerification
              ? "i-mgc-safe-alert-cute-re text-red"
              : "i-mgc-warning-cute-re text-amber-500",
          )}
        />
        <div className="min-w-0 space-y-0.5">
          <div className="font-medium leading-snug">
            {isVerification
              ? `${handleTag ? `X 账号 ${handleTag} ` : "X 账号"}需要人工安全验证，已暂停自动刷新`
              : `${handleTag ? `${handleTag} 的 ` : ""}X 登录态已失效，已暂停自动刷新`}
          </div>
          <p className="select-text break-words text-xs text-text-secondary">
            {status?.lastError ||
              (isVerification
                ? "请重新登录或在 X 官网完成验证后继续拉取最新推文。"
                : "请重新登录 X 账号，或在设置 → 集成中更新 Cookie。")}
          </p>
        </div>
      </div>

      <Button
        size="sm"
        variant="primary"
        isLoading={isLoggingIn}
        onClick={() => void handleRelogin()}
        buttonClassName="shrink-0"
      >
        {handleTag ? `重新登录 X (${handleTag})` : "重新登录 X"}
      </Button>
    </div>
  )
}
