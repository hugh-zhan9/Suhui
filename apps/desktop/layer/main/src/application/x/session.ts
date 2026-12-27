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
import { XAuthExpiredError, XNotConnectedError } from "./types"
import { normalizeXAccountId } from "./url"

export const X_ACCOUNTS_STORE_KEY = "xAccounts" as const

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
    typeof candidate.encryptedCt0 === "string" &&
    typeof candidate.updatedAt === "number" &&
    typeof candidate.status === "string"
  )
}

type StoredXAccountRecord = StoredXSessionRecord & {
  accountId: string
  aliases?: string[]
}
type StoredXAccounts = {
  version: 1
  primaryAccountId: string | null
  accounts: StoredXAccountRecord[]
}

export type XAccountRecordStatus = XAccountStatus & { accountId: string; isPrimary: boolean }
export type XAccountsSnapshot = {
  accounts: XAccountRecordStatus[]
  primaryAccountId: string | null
}

type SaveAccountInput = XSessionCredentials &
  XSessionProfile & {
    accountId?: string | null
    setPrimary?: boolean
    stageUnverifiedReauth?: boolean
  }

function resolveStoredAccount(state: StoredXAccounts, raw: string | null) {
  const id = normalizeXAccountId(raw)
  if (!id) return null
  return (
    state.accounts.find((a) => a.accountId === id) ??
    state.accounts.find((a) => a.aliases?.includes(id)) ??
    state.accounts.find(
      (a) => normalizeXAccountId(a.userId) === id || normalizeXAccountId(a.userHandle) === id,
    ) ??
    null
  )
}

function mergeProfile(profile: XSessionProfile, previous?: XSessionProfile): XSessionProfile {
  const nextUserId = cleanOptionalText(profile.userId)
  const nextUserHandle = cleanOptionalText(profile.userHandle)?.replace(/^@+/, "") || null
  return {
    userId: nextUserId ?? previous?.userId ?? null,
    userHandle: nextUserHandle ?? previous?.userHandle ?? null,
    userName:
      profile.userName === undefined
        ? (previous?.userName ?? null)
        : cleanOptionalText(profile.userName),
    userAvatar:
      profile.userAvatar === undefined
        ? (previous?.userAvatar ?? null)
        : cleanOptionalText(profile.userAvatar),
  }
}

function withoutAccount({ accountId, isPrimary, ...status }: XAccountRecordStatus): XAccountStatus {
  return status
}

export interface XSessionStore {
  listAccounts: () => XAccountRecordStatus[]
  getAccountsSnapshot: () => XAccountsSnapshot
  getAccount: (accountId?: string | null) => XAccountRecordStatus | null
  saveAccount: (input: SaveAccountInput) => XAccountRecordStatus
  setPrimaryAccount: (accountId: string) => XAccountsSnapshot
  removeAccount: (accountId: string) => XAccountsSnapshot
  reconcileAccountProfile: (
    accountId: string,
    profile: XSessionProfile,
  ) => XAccountRecordStatus | null
  saveSession: (input: SaveAccountInput) => XAccountStatus
  saveFromCookieHeader: (cookieInput: string, profile?: XSessionProfile) => XAccountStatus
  getSession: (
    accountId?: string | null,
  ) => (XSessionRecord & { accountId: string; isPrimary: boolean }) | null
  getStatus: (accountId?: string | null) => XAccountStatus
  updateProfile: (
    profile: XSessionProfile,
    options?: { accountId?: string | null },
  ) => XAccountStatus | null
  markStatus: (
    status: Exclude<XSessionStatus, "disconnected">,
    options?: {
      accountId?: string | null
      lastError?: string | null
      rateLimitResetAt?: number | null
      secretsToRedact?: Partial<XSessionCredentials>
    },
  ) => XAccountStatus | null
  clearSession: (accountId?: string | null) => void
}

export function createXSessionStore(deps: XSessionRuntimeDeps = {}): XSessionStore {
  const resolveRuntime = () => deps.getRuntime?.() ?? getMainRuntime()
  const now = () => deps.now?.() ?? Date.now()

  const getDynamicStore = () => resolveRuntime().store as unknown as DynamicStore

  const writeStored = (state: StoredXAccounts) => {
    const store = getDynamicStore()
    if (state.accounts.length === 0) {
      store.delete(X_SESSION_STORE_KEY)
      store.delete(X_ACCOUNTS_STORE_KEY)
      return
    }
    const { accountId, aliases, ...legacy } = state.accounts.find(
      (a) => a.accountId === state.primaryAccountId,
    )!
    store.set(X_ACCOUNTS_STORE_KEY, state)
    store.set(X_SESSION_STORE_KEY, legacy)
  }

  const readStored = (): StoredXAccounts => {
    const store = getDynamicStore()
    const raw = store.get(X_ACCOUNTS_STORE_KEY) as StoredXAccounts | undefined
    if (raw !== undefined) {
      if (
        raw?.version !== 1 ||
        !Array.isArray(raw.accounts) ||
        !raw.accounts.every(
          (a) =>
            isStoredXSessionRecord(a) &&
            normalizeXAccountId(a.accountId) === a.accountId &&
            (a.aliases === undefined ||
              (Array.isArray(a.aliases) &&
                a.aliases.every((al) => normalizeXAccountId(al) === al))),
        ) ||
        !raw.accounts.some((a) => a.accountId === raw.primaryAccountId)
      ) {
        throw new Error("X 账号配置无效")
      }
      return { ...raw, accounts: [...raw.accounts] }
    }
    const legacy = store.get(X_SESSION_STORE_KEY)
    if (!isStoredXSessionRecord(legacy)) return { version: 1, primaryAccountId: null, accounts: [] }
    const accountId =
      normalizeXAccountId(legacy.userId) ?? normalizeXAccountId(legacy.userHandle) ?? "primary"
    const state: StoredXAccounts = {
      version: 1,
      primaryAccountId: accountId,
      accounts: [{ ...legacy, accountId }],
    }
    writeStored(state)
    return state
  }

  let counter = 0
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

  const accountStatus = (
    state: StoredXAccounts,
    account: StoredXAccountRecord,
  ): XAccountRecordStatus => ({
    ...toAccountStatus(account),
    accountId: account.accountId,
    isPrimary: account.accountId === state.primaryAccountId,
  })

  const snapshot = (state: StoredXAccounts): XAccountsSnapshot => ({
    primaryAccountId: state.primaryAccountId,
    accounts: state.accounts.map((a) => accountStatus(state, a)),
  })

  const samePlainAuthToken = (record: StoredXAccountRecord, plainAuthToken: string): boolean => {
    try {
      return decrypt(record.encryptedAuthToken) === plainAuthToken
    } catch {
      return false
    }
  }

  const reconcile = (accountId: string | null | undefined, profile: XSessionProfile) => {
    const state = readStored()
    const target = resolveStoredAccount(state, accountId ?? state.primaryAccountId)
    if (!target) return null
    const id = normalizeXAccountId(profile.userId)
    const targetUserId = normalizeXAccountId(target.userId)
    if (targetUserId && id && targetUserId !== id) {
      // Never overwrite an account that already has a different verified userId;
      // route the profile + credentials to `id`'s own account record instead.
      const existingForId =
        state.accounts.find((a) => a.accountId === id || normalizeXAccountId(a.userId) === id) ??
        null
      const forked: StoredXAccountRecord = {
        ...(existingForId ?? {}),
        encryptedAuthToken: target.encryptedAuthToken,
        encryptedCt0: target.encryptedCt0,
        ...mergeProfile(profile, existingForId ?? undefined),
        accountId: existingForId?.accountId ?? id,
        ...(existingForId?.aliases?.length ? { aliases: existingForId.aliases } : {}),
        status: "connected",
        lastError: null,
        rateLimitResetAt: null,
        updatedAt: now(),
      }
      if (existingForId) state.accounts[state.accounts.indexOf(existingForId)] = forked
      else state.accounts.push(forked)
      writeStored(state)
      return accountStatus(state, forked)
    }
    const other =
      id &&
      state.accounts.find(
        (a) => a !== target && (a.accountId === id || normalizeXAccountId(a.userId) === id),
      )
    const destination = other || target
    const nextAccountId =
      !other &&
      id &&
      (!targetUserId || target.accountId.startsWith("acct_") || target.accountId === "primary")
        ? id
        : destination.accountId
    const siblingIds = new Set(
      state.accounts.filter((a) => a !== target && a !== destination).map((a) => a.accountId),
    )
    const aliasSet = new Set<string>([...(destination.aliases ?? []), ...(target.aliases ?? [])])
    if (!other && target.accountId !== nextAccountId) {
      aliasSet.add(target.accountId)
    }
    aliasSet.delete(nextAccountId)
    for (const sibId of siblingIds) aliasSet.delete(sibId)
    const aliases = aliasSet.size > 0 ? [...aliasSet] : undefined

    const next: StoredXAccountRecord = {
      ...target,
      ...mergeProfile(profile, destination),
      accountId: nextAccountId,
      ...(aliases ? { aliases } : {}),
      status: "connected",
      lastError: null,
      rateLimitResetAt: null,
      updatedAt: now(),
    }
    if (!aliases) delete next.aliases
    state.accounts[state.accounts.indexOf(destination)] = next
    if (other) state.accounts.splice(state.accounts.indexOf(target), 1)
    if (state.primaryAccountId === target.accountId) state.primaryAccountId = next.accountId
    writeStored(state)
    return accountStatus(state, next)
  }

  return {
    getAccountsSnapshot() {
      return snapshot(readStored())
    },
    listAccounts() {
      return this.getAccountsSnapshot().accounts
    },
    getAccount(accountId) {
      const state = readStored()
      const account = resolveStoredAccount(state, accountId ?? state.primaryAccountId)
      return account && accountStatus(state, account)
    },

    saveAccount(input) {
      const authToken = cleanSecretToken(input.authToken, "auth_token")
      const ct0 = cleanSecretToken(input.ct0, "ct0")
      const state = readStored()
      const { accounts } = state
      const profile = mergeProfile(input)
      const id = normalizeXAccountId(profile.userId)
      const handle = normalizeXAccountId(profile.userHandle)
      let existing = input.accountId == null ? null : resolveStoredAccount(state, input.accountId)
      if (existing?.userId && profile.userId && normalizeXAccountId(existing.userId) !== id) {
        existing = null
      }
      if (
        input.stageUnverifiedReauth &&
        existing &&
        (existing.userId || existing.userHandle) &&
        !id &&
        !handle &&
        !samePlainAuthToken(existing, authToken)
      ) {
        existing = null
      }
      if (!existing && id) {
        existing =
          accounts.find((a) => a.accountId === id || normalizeXAccountId(a.userId) === id) ?? null
      }
      if (!existing && handle) {
        existing =
          accounts.find(
            (a) =>
              normalizeXAccountId(a.userHandle) === handle &&
              (!id || !a.userId || normalizeXAccountId(a.userId) === id),
          ) ?? null
      }
      if (!existing && !profile.userId && !profile.userHandle) {
        existing =
          accounts.find((a) => !a.userId && !a.userHandle && samePlainAuthToken(a, authToken)) ??
          null
      }

      let accountId = existing?.accountId ?? id ?? handle
      while (
        !accountId ||
        (!existing &&
          accounts.some((a) => a.accountId === accountId || a.aliases?.includes(accountId!)))
      ) {
        accountId = `acct_${now().toString(36)}_${counter++}`
      }
      const record: StoredXAccountRecord = {
        accountId,
        ...(existing?.aliases?.length ? { aliases: existing.aliases } : {}),
        ...mergeProfile(input, existing ?? undefined),
        encryptedAuthToken: encrypt(authToken),
        encryptedCt0: encrypt(ct0),
        updatedAt: now(),
        lastError: null,
        status: "connected",
        rateLimitResetAt: null,
      }
      if (existing) accounts[accounts.indexOf(existing)] = record
      else accounts.push(record)
      if (!state.primaryAccountId || input.setPrimary === true) {
        state.primaryAccountId = record.accountId
      }
      writeStored(state)
      return accountStatus(state, record)
    },

    saveSession(input) {
      return withoutAccount(this.saveAccount(input))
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

    getSession(accountId) {
      const state = readStored()
      const stored = resolveStoredAccount(state, accountId ?? state.primaryAccountId)
      if (!stored) return null

      let authToken: string
      let ct0: string
      try {
        authToken = decrypt(stored.encryptedAuthToken)
        ct0 = decrypt(stored.encryptedCt0)
      } catch (error) {
        const lastError = "X 登录凭据无法解密，请重新登录"
        this.markStatus("expired", { accountId: stored.accountId, lastError })
        throw new XAuthExpiredError(lastError, { cause: error })
      }

      if (!authToken || !ct0) {
        const lastError = "X 登录凭据为空或已损坏，请重新登录"
        this.markStatus("expired", { accountId: stored.accountId, lastError })
        throw new XAuthExpiredError(lastError)
      }

      // Best-effort migration of any legacy non-v1 ciphertext into local v1 AES-256-GCM format.
      if (
        !isLocalSecretCipher(stored.encryptedAuthToken) ||
        !isLocalSecretCipher(stored.encryptedCt0)
      ) {
        try {
          state.accounts[state.accounts.indexOf(stored)] = {
            ...stored,
            encryptedAuthToken: encrypt(authToken),
            encryptedCt0: encrypt(ct0),
          }
          writeStored(state)
        } catch {
          // Never interrupt a valid read if re-encryption fails.
        }
      }

      const statusView = toAccountStatus(stored)
      return {
        authToken,
        ct0,
        accountId: stored.accountId,
        isPrimary: stored.accountId === state.primaryAccountId,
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

    getStatus(accountId) {
      const state = readStored()
      return toAccountStatus(resolveStoredAccount(state, accountId ?? state.primaryAccountId))
    },

    reconcileAccountProfile: reconcile,

    updateProfile(profile, options) {
      const record = reconcile(options?.accountId, profile)
      return record && withoutAccount(record)
    },

    markStatus(status, options) {
      const state = readStored()
      const stored = resolveStoredAccount(state, options?.accountId ?? state.primaryAccountId)
      if (!stored) return null

      const sanitizedError =
        options?.lastError !== undefined
          ? options.lastError
            ? redactXSecrets(options.lastError, options.secretsToRedact)
            : null
          : (stored.lastError ?? null)

      const next: StoredXAccountRecord = {
        ...stored,
        status,
        lastError: status === "connected" ? null : sanitizedError,
        rateLimitResetAt:
          status === "rate_limited"
            ? (options?.rateLimitResetAt ?? stored.rateLimitResetAt ?? null)
            : null,
        updatedAt: now(),
      }
      state.accounts[state.accounts.indexOf(stored)] = next
      writeStored(state)
      return toAccountStatus(next)
    },

    setPrimaryAccount(accountId) {
      const state = readStored()
      const target = resolveStoredAccount(state, accountId)
      if (!target) throw new XNotConnectedError("未找到指定的 X 账号")
      state.primaryAccountId = target.accountId
      writeStored(state)
      return snapshot(state)
    },

    removeAccount(accountId) {
      const state = readStored()
      const target = resolveStoredAccount(state, accountId)
      if (!target) return snapshot(state)
      state.accounts.splice(state.accounts.indexOf(target), 1)
      if (target.accountId === state.primaryAccountId) {
        state.primaryAccountId = state.accounts[0]?.accountId ?? null
      }
      writeStored(state)
      return snapshot(state)
    },

    clearSession(accountId) {
      if (accountId != null) this.removeAccount(accountId)
      else writeStored({ version: 1, accounts: [], primaryAccountId: null })
    },
  }
}

/** @internal Shared with the synchronous poll check in XApplicationService. */
export const readCursorByStore = new WeakMap<XSessionStore, number>()

export function resolveXReadAccountId(store: XSessionStore): string | undefined {
  const connected = store.listAccounts().filter((a) => a.status === "connected")
  if (connected.length === 0) return undefined

  const cursor = readCursorByStore.get(store) ?? 0
  const account = connected[cursor % connected.length]!
  readCursorByStore.set(store, (cursor + 1) % connected.length)
  return account.accountId
}

export const xSessionStore = createXSessionStore()
