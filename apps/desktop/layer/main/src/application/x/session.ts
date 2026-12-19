import { isLocalSecretCipher } from "~/runtime/local-secret"
import { getMainRuntime } from "~/runtime/registry"
import type { MainRuntime } from "~/runtime/types"

import type {
  StoredXSessionRecord,
  XAccountStatus,
  XSessionCredentials,
  XSessionProfile,
  XSessionRecord,
  XSessionStatus,
} from "./types"
import { XAuthExpiredError } from "./types"

export const X_SESSION_STORE_KEY = "xSession" as const

type DynamicStore = {
  get: (key: string) => unknown
  set: (key: string, value: unknown) => void
  delete: (key: string) => void
}

type XSessionRuntimeDeps = {
  getRuntime?: () => MainRuntime
  now?: () => number
}

const INVALID_HEADER_CHAR = /[\r\n\0;]/

function cleanSecretToken(raw: string, label: string): string {
  const trimmed = raw
    .trim()
    .replaceAll(/^["']|["']$/g, "")
    .trim()
  if (!trimmed) {
    throw new Error(`X ${label} 不能为空`)
  }
  if (INVALID_HEADER_CHAR.test(trimmed)) {
    throw new Error(`X ${label} 包含非法字符`)
  }
  return trimmed
}

function cleanOptionalText(value?: string | null): string | null {
  if (typeof value !== "string") return null
  return value.trim() || null
}

export function redactXSecrets(value: string, secrets?: Partial<XSessionCredentials>): string {
  let sanitized = value.replaceAll(/\s+/g, " ").trim()
  if (secrets?.authToken) {
    sanitized = sanitized.split(secrets.authToken).join("[REDACTED]")
  }
  if (secrets?.ct0) {
    sanitized = sanitized.split(secrets.ct0).join("[REDACTED]")
  }
  sanitized = sanitized
    .replaceAll(
      /["']?\b(auth_token|authToken|ct0)["']?\s*[:=]\s*["']?[^;\s,"'&}]+["']?/gi,
      "$1=[REDACTED]",
    )
    .replaceAll(/\b(x-csrf-token|cookie|authorization)\s*:\s*[^;\r\n]+/gi, "$1: [REDACTED]")
    .replaceAll(/\bBearer\s+[\w%.~+/-]{12,}/gi, "Bearer [REDACTED]")
  return sanitized.slice(0, 300)
}

export function parseXCookieInput(raw: string): XSessionCredentials & { userId?: string | null } {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error("请粘贴包含 auth_token 和 ct0 的 X Cookie")
  }

  let authToken = ""
  let ct0 = ""
  let twid = ""

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof parsed.auth_token === "string") authToken = parsed.auth_token
      else if (typeof parsed.authToken === "string") authToken = parsed.authToken
      if (typeof parsed.ct0 === "string") ct0 = parsed.ct0
      if (typeof parsed.twid === "string") twid = parsed.twid
    } catch {
      throw new Error("无法解析粘贴的 X Cookie JSON，请提供 auth_token 和 ct0")
    }
  } else {
    const withoutPrefix = trimmed.replace(/^cookie\s*:\s*/i, "")
    const pairs = withoutPrefix.split(/[;\r\n]+/)
    for (const pair of pairs) {
      const eqIndex = pair.indexOf("=")
      if (eqIndex <= 0) continue
      const key = pair.slice(0, eqIndex).trim().toLowerCase()
      const value = pair.slice(eqIndex + 1).trim()
      if (key === "auth_token" && value) authToken = value
      else if (key === "ct0" && value) ct0 = value
      else if (key === "twid" && value) twid = value
    }
  }

  if (!authToken || !ct0) {
    throw new Error("Cookie 中缺少必需的 auth_token 或 ct0 字段")
  }

  let userId: string | null = null
  if (twid) {
    let decodedTwid = twid
    try {
      decodedTwid = decodeURIComponent(twid)
    } catch {
      // Keep raw twid value when percent-decoding fails.
    }
    const idMatch = decodedTwid.match(/u=(\d+)/)
    if (idMatch?.[1]) userId = idMatch[1]
  }

  return {
    authToken: cleanSecretToken(authToken, "auth_token"),
    ct0: cleanSecretToken(ct0, "ct0"),
    userId,
  }
}

function isStoredXSessionRecord(value: unknown): value is StoredXSessionRecord {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<StoredXSessionRecord>
  return (
    typeof candidate.encryptedAuthToken === "string" &&
    candidate.encryptedAuthToken.length > 0 &&
    typeof candidate.encryptedCt0 === "string" &&
    candidate.encryptedCt0.length > 0 &&
    typeof candidate.updatedAt === "number" &&
    typeof candidate.status === "string"
  )
}

export interface XSessionStore {
  saveSession: (input: XSessionCredentials & XSessionProfile) => XAccountStatus
  saveFromCookieHeader: (cookieInput: string, profile?: XSessionProfile) => XAccountStatus
  getSession: () => XSessionRecord | null
  getStatus: () => XAccountStatus
  updateProfile: (profile: XSessionProfile) => XAccountStatus | null
  markStatus: (
    status: Exclude<XSessionStatus, "disconnected">,
    options?: {
      lastError?: string | null
      rateLimitResetAt?: number | null
      secretsToRedact?: Partial<XSessionCredentials>
    },
  ) => XAccountStatus | null
  clearSession: () => void
}

export function createXSessionStore(deps: XSessionRuntimeDeps = {}): XSessionStore {
  const resolveRuntime = () => deps.getRuntime?.() ?? getMainRuntime()
  const now = () => deps.now?.() ?? Date.now()

  const getDynamicStore = () => resolveRuntime().store as unknown as DynamicStore

  const readStored = (): StoredXSessionRecord | null => {
    const raw = getDynamicStore().get(X_SESSION_STORE_KEY)
    return isStoredXSessionRecord(raw) ? raw : null
  }

  const writeStored = (record: StoredXSessionRecord) => {
    getDynamicStore().set(X_SESSION_STORE_KEY, record)
  }

  const encrypt = (plain: string): string => {
    const runtime = resolveRuntime()
    if (!runtime.isSecretEncryptionAvailable()) {
      throw new Error("当前运行环境无法安全加密保存 X 会话凭据")
    }
    const cipher = runtime.encryptSecret(plain)
    if (!cipher || cipher === plain || cipher.includes(plain)) {
      throw new Error("X 会话凭据加密校验失败，已拒绝写入明文")
    }
    return cipher
  }

  const decrypt = (cipher: string): string => {
    const runtime = resolveRuntime()
    if (!runtime.isSecretEncryptionAvailable()) {
      throw new Error("当前运行环境无法安全解密 X 会话凭据")
    }
    return runtime.decryptSecret(cipher)
  }

  const toAccountStatus = (stored: StoredXSessionRecord | null): XAccountStatus => {
    if (!stored) {
      return {
        connected: false,
        status: "disconnected",
        userId: null,
        userHandle: null,
        userName: null,
        userAvatar: null,
        updatedAt: null,
        lastError: null,
        rateLimitResetAt: null,
      }
    }

    let effectiveStatus = stored.status
    let effectiveResetAt = stored.rateLimitResetAt ?? null
    let effectiveLastError = stored.lastError ?? null

    if (
      effectiveStatus === "rate_limited" &&
      effectiveResetAt !== null &&
      now() >= effectiveResetAt
    ) {
      effectiveStatus = "connected"
      effectiveResetAt = null
      effectiveLastError = null
    }

    return {
      connected: effectiveStatus === "connected" || effectiveStatus === "rate_limited",
      status: effectiveStatus,
      userId: stored.userId ?? null,
      userHandle: stored.userHandle ?? null,
      userName: stored.userName ?? null,
      userAvatar: stored.userAvatar ?? null,
      updatedAt: stored.updatedAt,
      lastError: effectiveLastError,
      rateLimitResetAt: effectiveResetAt,
    }
  }

  return {
    saveSession(input) {
      const authToken = cleanSecretToken(input.authToken, "auth_token")
      const ct0 = cleanSecretToken(input.ct0, "ct0")
      const existing = readStored()

      const nextUserId = cleanOptionalText(input.userId)
      const nextUserHandle = cleanOptionalText(input.userHandle)?.replace(/^@+/, "") || null
      const isAccountSwitch = Boolean(
        existing &&
        ((nextUserId && existing.userId && nextUserId !== existing.userId) ||
          (nextUserHandle &&
            existing.userHandle &&
            nextUserHandle.toLowerCase() !== existing.userHandle.toLowerCase())),
      )
      const fallbackProfile = isAccountSwitch ? null : existing

      const record: StoredXSessionRecord = {
        encryptedAuthToken: encrypt(authToken),
        encryptedCt0: encrypt(ct0),
        userId: input.userId !== undefined ? nextUserId : (fallbackProfile?.userId ?? null),
        userHandle:
          input.userHandle !== undefined ? nextUserHandle : (fallbackProfile?.userHandle ?? null),
        userName:
          input.userName !== undefined
            ? cleanOptionalText(input.userName)
            : (fallbackProfile?.userName ?? null),
        userAvatar:
          input.userAvatar !== undefined
            ? cleanOptionalText(input.userAvatar)
            : (fallbackProfile?.userAvatar ?? null),
        updatedAt: now(),
        lastError: null,
        status: "connected",
        rateLimitResetAt: null,
      }

      writeStored(record)
      return toAccountStatus(record)
    },

    saveFromCookieHeader(cookieInput, profile) {
      const parsed = parseXCookieInput(cookieInput)
      return this.saveSession({
        authToken: parsed.authToken,
        ct0: parsed.ct0,
        userId: profile?.userId ?? parsed.userId ?? undefined,
        userHandle: profile?.userHandle,
        userName: profile?.userName,
        userAvatar: profile?.userAvatar,
      })
    },

    getSession() {
      const stored = readStored()
      if (!stored) return null

      let authToken: string
      let ct0: string
      try {
        authToken = decrypt(stored.encryptedAuthToken)
        ct0 = decrypt(stored.encryptedCt0)
      } catch (error) {
        writeStored({
          ...stored,
          status: "expired",
          lastError: "X 登录凭据无法解密，请重新登录",
          rateLimitResetAt: null,
          updatedAt: now(),
        })
        throw new XAuthExpiredError("X 登录凭据无法解密，请重新登录", { cause: error })
      }

      if (!authToken || !ct0) {
        writeStored({
          ...stored,
          status: "expired",
          lastError: "X 登录凭据为空或已损坏，请重新登录",
          rateLimitResetAt: null,
          updatedAt: now(),
        })
        throw new XAuthExpiredError("X 登录凭据为空或已损坏，请重新登录")
      }

      // Best-effort migration of any legacy non-v1 ciphertext into local v1 AES-256-GCM format.
      if (
        !isLocalSecretCipher(stored.encryptedAuthToken) ||
        !isLocalSecretCipher(stored.encryptedCt0)
      ) {
        try {
          writeStored({
            ...stored,
            encryptedAuthToken: encrypt(authToken),
            encryptedCt0: encrypt(ct0),
          })
        } catch {
          // Never interrupt a valid read if re-encryption fails.
        }
      }

      const statusView = toAccountStatus(stored)
      return {
        authToken,
        ct0,
        userId: statusView.userId,
        userHandle: statusView.userHandle,
        userName: statusView.userName,
        userAvatar: statusView.userAvatar,
        updatedAt: stored.updatedAt,
        lastError: statusView.lastError,
        status: statusView.status,
        rateLimitResetAt: statusView.rateLimitResetAt,
      }
    },

    getStatus() {
      return toAccountStatus(readStored())
    },

    updateProfile(profile) {
      const stored = readStored()
      if (!stored) return null
      const next: StoredXSessionRecord = {
        ...stored,
        userId:
          profile.userId !== undefined
            ? cleanOptionalText(profile.userId)
            : (stored.userId ?? null),
        userHandle:
          profile.userHandle !== undefined
            ? cleanOptionalText(profile.userHandle)?.replace(/^@+/, "") || null
            : (stored.userHandle ?? null),
        userName:
          profile.userName !== undefined
            ? cleanOptionalText(profile.userName)
            : (stored.userName ?? null),
        userAvatar:
          profile.userAvatar !== undefined
            ? cleanOptionalText(profile.userAvatar)
            : (stored.userAvatar ?? null),
        updatedAt: now(),
      }
      writeStored(next)
      return toAccountStatus(next)
    },

    markStatus(status, options) {
      const stored = readStored()
      if (!stored) return null

      const sanitizedError =
        options?.lastError !== undefined
          ? options.lastError
            ? redactXSecrets(options.lastError, options.secretsToRedact)
            : null
          : (stored.lastError ?? null)

      const next: StoredXSessionRecord = {
        ...stored,
        status,
        lastError: status === "connected" ? null : sanitizedError,
        rateLimitResetAt:
          status === "rate_limited"
            ? (options?.rateLimitResetAt ?? stored.rateLimitResetAt ?? null)
            : null,
        updatedAt: now(),
      }
      writeStored(next)
      return toAccountStatus(next)
    },

    clearSession() {
      getDynamicStore().delete(X_SESSION_STORE_KEY)
    },
  }
}

export const xSessionStore = createXSessionStore()
