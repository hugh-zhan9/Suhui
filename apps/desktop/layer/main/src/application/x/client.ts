import { getMainRuntime } from "~/runtime/registry"
import type { MainRuntime } from "~/runtime/types"

import {
  extractUserProfileFromResponse,
  parseTimelineResponse,
  parseTweetDetailResponse,
  parseUserListsResponse,
} from "./parser"
import type { XSessionStore } from "./session"
import { redactXSecrets, xSessionStore } from "./session"
import type {
  XAccountStatus,
  XListSummary,
  XPollTrigger,
  XSessionCredentials,
  XTimelinePage,
  XTweetDetailResult,
  XUserProfile,
} from "./types"
import {
  XAuthExpiredError,
  XClientError,
  XNotConnectedError,
  XPollThrottledError,
  XRateLimitedError,
  XReadOnlyViolationError,
  XVerificationRequiredError,
} from "./types"
import {
  buildXListSourceUrl,
  buildXUserSourceUrl,
  normalizeXHandle,
  parseXSourceUrl,
  parseXTweetUrl,
  X_BOOKMARKS_URL,
  X_FOLLOWING_URL,
  X_FOR_YOU_URL,
  X_MIN_BACKGROUND_POLL_INTERVAL_MS,
} from "./url"

/**
 * Strict allowlist of read-only X GraphQL operations.
 * Write/mutation operations (CreateTweet, FavoriteTweet, CreateRetweet, Follow, etc.)
 * are intentionally absent and rejected at runtime by `assertReadOnlyOperation`.
 */
export const ALLOWED_READ_ONLY_OPERATIONS = [
  "HomeLatestTimeline",
  "HomeTimeline",
  "Bookmarks",
  "UserByScreenName",
  "UserTweets",
  "ListLatestTweetsTimeline",
  "ListsManagementPageTimeline",
  "TweetDetail",
] as const

export type XReadOnlyOperationName = (typeof ALLOWED_READ_ONLY_OPERATIONS)[number]

const ALLOWED_OPERATION_SET = new Set<string>(ALLOWED_READ_ONLY_OPERATIONS)

export function isReadOnlyXOperation(
  operationName: string,
): operationName is XReadOnlyOperationName {
  return ALLOWED_OPERATION_SET.has(operationName)
}

/** Public web client bearer token embedded in x.com's frontend bundle. */
export const X_PUBLIC_WEB_BEARER_TOKEN =
  "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA"

/** Configurable fallback GraphQL queryIds; refreshed lazily via `discoverQueryIds` on 404. */
export const DEFAULT_X_GRAPHQL_QUERY_IDS: Readonly<Record<XReadOnlyOperationName, string>> = {
  HomeLatestTimeline: "U0cMgXkDRZ5_qxPslcmrKw",
  HomeTimeline: "HJFjzBgCs16TqxewQOeLNg",
  Bookmarks: "xOhkmRac04YFZmOzU9PJHg",
  UserByScreenName: "xc8f1g7BYqr6VTzTbvNlGw",
  UserTweets: "E3opIU6bubble_UserTweets",
  ListLatestTweetsTimeline: "2TemLyqrMpTeAmysdbnVqw",
  ListsManagementPageTimeline: "4717069207764715520",
  TweetDetail: "nBS-WpgA6ZG0CyNHD517Sg",
}

export const DEFAULT_X_GRAPHQL_FEATURES: Readonly<Record<string, boolean>> = {
  rweb_tipjar_consumption_enabled: true,
  responsive_web_graphql_exclude_directive_enabled: true,
  verified_phone_label_enabled: false,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_timeline_navigation_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  communities_web_enable_tweet_community_results_fetch: true,
  c9s_tweet_anatomy_moderator_badge_enabled: true,
  articles_preview_enabled: true,
  responsive_web_edit_tweet_api_enabled: true,
  graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
  view_counts_everywhere_api_enabled: true,
  longform_notetweets_consumption_enabled: true,
  responsive_web_twitter_article_tweet_consumption_enabled: true,
  tweet_awards_web_tipping_enabled: false,
  creator_subscriptions_quote_tweet_preview_enabled: false,
  freedom_of_speech_not_reach_fetch_enabled: true,
  standardized_nudges_misinfo: true,
  tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  rweb_video_timestamps_enabled: true,
  longform_notetweets_rich_text_read_enabled: true,
  longform_notetweets_inline_media_enabled: true,
  responsive_web_enhance_cards_enabled: false,
}

export const DEFAULT_X_USER_FEATURES: Readonly<Record<string, boolean>> = {
  hidden_profile_subscriptions_enabled: true,
  rweb_tipjar_consumption_enabled: true,
  responsive_web_graphql_exclude_directive_enabled: true,
  verified_phone_label_enabled: false,
  subscriptions_verification_info_is_identity_verified_enabled: true,
  subscriptions_verification_info_verified_since_enabled: true,
  highlights_tweets_tab_enabled: true,
  responsive_web_twitter_article_notes_tab_enabled: true,
  subscriptions_feature_can_gift_premium: true,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  responsive_web_graphql_timeline_navigation_enabled: true,
}

export const DEFAULT_X_FIELD_TOGGLES: Readonly<Record<string, boolean>> = {
  withArticleRichContentState: true,
  withArticlePlainText: false,
  withGrokAnalyze: false,
  withDisallowedReplyControls: false,
}

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000
const DEFAULT_RATE_LIMIT_FALLBACK_MS = 15 * 60 * 1000
const DEFAULT_QUERY_ID_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const DEFAULT_QUERY_ID_DISCOVERY_COOLDOWN_MS = 15 * 60 * 1000
const MAX_DISCOVERY_SCRIPT_URLS = 3

const AUTH_EXPIRED_X_CODES = new Set([32, 64, 89, 239, 353])
const VERIFICATION_X_CODES = new Set([326])
const RATE_LIMIT_X_CODES = new Set([88])

const CHALLENGE_URL_PATTERN =
  /\/(?:account\/access|account\/login_challenge|i\/flow\/challenge|i\/flow\/consent)/i
const LOGIN_URL_PATTERN = /\/(?:i\/flow\/login|login)(?:[/?#]|$)/i
const CHALLENGE_BODY_PATTERN =
  /\b(?:arkose|funcaptcha|captcha|challenge_required|verify[_ ]your[_ ]identity|temporarily locked|automated behavior|cf-challenge|just a moment)\b/i

export type XFetch = (url: string, init: RequestInit) => Promise<Response>

export type XClientOptions = {
  sessionStore?: XSessionStore
  fetchImpl?: XFetch
  baseUrl?: string
  webOrigin?: string
  bearerToken?: string
  queryIds?: Partial<Record<XReadOnlyOperationName, string>>
  features?: Record<string, boolean>
  minBackgroundPollIntervalMs?: number
  allowBackgroundForYou?: boolean
  requestTimeoutMs?: number
  queryIdCacheTtlMs?: number
  queryIdDiscoveryCooldownMs?: number
  now?: () => number
}

export type XRequestOptions = {
  signal?: AbortSignal
  timeoutMs?: number
}

export type XTimelineFetchOptions = XRequestOptions & {
  count?: number
  cursor?: string | null
  trigger?: XPollTrigger
}

export type XTweetDetailFetchOptions = XRequestOptions & {
  cursor?: string | null
}

type XGraphQLErrorEntry = {
  code?: number
  message?: string
}

function getDefaultRuntimeFetch(): XFetch {
  const runtime = getMainRuntime() as MainRuntime & { fetch?: XFetch }
  if (typeof runtime.fetch === "function") {
    return (url, init) => runtime.fetch!(url, init)
  }
  return (url, init) => runtime.fetchFeed(url, init)
}

function parseRetryAfterHeader(
  headers: Headers,
  nowMs: number,
): { retryAfterMs: number; resetAt: number } {
  const rateLimitReset = headers.get("x-rate-limit-reset")?.trim()
  if (rateLimitReset && /^\d+$/.test(rateLimitReset)) {
    const resetAt = Number(rateLimitReset) * 1000
    if (Number.isFinite(resetAt) && resetAt > nowMs) {
      return {
        retryAfterMs: Math.max(1000, resetAt - nowMs),
        resetAt,
      }
    }
  }

  const retryAfter = headers.get("retry-after")?.trim()
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      const retryAfterMs = Math.max(1000, Number(retryAfter) * 1000)
      return { retryAfterMs, resetAt: nowMs + retryAfterMs }
    }
    const retryDateMs = Date.parse(retryAfter)
    if (!Number.isNaN(retryDateMs) && retryDateMs > nowMs) {
      return { retryAfterMs: Math.max(1000, retryDateMs - nowMs), resetAt: retryDateMs }
    }
  }

  return {
    retryAfterMs: DEFAULT_RATE_LIMIT_FALLBACK_MS,
    resetAt: nowMs + DEFAULT_RATE_LIMIT_FALLBACK_MS,
  }
}

function extractGraphQLErrors(payload: unknown): XGraphQLErrorEntry[] {
  if (!payload || typeof payload !== "object") return []
  const { errors } = payload as { errors?: unknown }
  if (!Array.isArray(errors)) return []
  return errors
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      code: typeof item.code === "number" ? item.code : undefined,
      message: typeof item.message === "string" ? item.message : undefined,
    }))
}

function combineAbortSignals(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`X request timed out after ${timeoutMs}ms`))
  }, timeoutMs)

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error("X request aborted"))
  }

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort()
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true })
    }
  }

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      externalSignal?.removeEventListener("abort", onExternalAbort)
    },
  }
}

export function extractQueryIdsFromBundle(
  bundleSource: string,
): Partial<Record<XReadOnlyOperationName, string>> {
  const found: Partial<Record<XReadOnlyOperationName, string>> = {}
  const patterns = [
    /queryId\s*:\s*["']([\w-]{8,64})["']\s*,\s*operationName\s*:\s*["'](\w+)["']/g,
    /operationName\s*:\s*["'](\w+)["']\s*,\s*queryId\s*:\s*["']([\w-]{8,64})["']/g,
  ]

  for (const [idx, pattern] of patterns.entries()) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(bundleSource)) !== null) {
      const queryId = idx === 0 ? match[1] : match[2]
      const operationName = idx === 0 ? match[2] : match[1]
      if (queryId && operationName && isReadOnlyXOperation(operationName)) {
        found[operationName] = queryId
      }
    }
  }

  return found
}

function extractMainScriptUrls(html: string, webOrigin: string): string[] {
  const allowedOriginHost = new URL(webOrigin).hostname.toLowerCase()
  const urls: string[] = []
  const seen = new Set<string>()
  const scriptPattern = /https?:\/\/[^\s"'<>]+?\/main\.[\w-]+\.js(?:\?[^\s"'<>]*)?/g

  let match: RegExpExecArray | null
  while ((match = scriptPattern.exec(html)) !== null) {
    const candidate = match[0]
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue
      const host = parsed.hostname.toLowerCase()
      if (host !== "abs.twimg.com" && host !== allowedOriginHost) continue
      if (seen.has(parsed.href)) continue
      seen.add(parsed.href)
      urls.push(parsed.href)
      if (urls.length >= MAX_DISCOVERY_SCRIPT_URLS) break
    } catch {
      // Skip malformed URL candidates.
    }
  }
  return urls
}

export class XClient {
  private readonly sessionStore: XSessionStore
  private readonly customFetch?: XFetch
  private readonly baseUrl: string
  private readonly webOrigin: string
  private readonly bearerToken: string
  private readonly features: Record<string, boolean>
  private readonly minBackgroundPollIntervalMs: number
  private readonly allowBackgroundForYou: boolean
  private readonly requestTimeoutMs: number
  private readonly queryIdCacheTtlMs: number
  private readonly queryIdDiscoveryCooldownMs: number
  private readonly now: () => number

  private readonly queryIds: Record<XReadOnlyOperationName, string>
  private queryIdsDiscoveredAt = 0
  private lastDiscoveryAttemptAt = 0
  private readonly lastBackgroundPollBySource = new Map<string, number>()
  private readonly userIdByHandleCache = new Map<string, { userId: string; cachedAt: number }>()

  constructor(options: XClientOptions = {}) {
    this.sessionStore = options.sessionStore ?? xSessionStore
    this.customFetch = options.fetchImpl
    this.baseUrl = (options.baseUrl ?? "https://x.com/i/api/graphql").replace(/\/+$/, "")
    this.webOrigin = (options.webOrigin ?? "https://x.com").replace(/\/+$/, "")
    this.bearerToken = options.bearerToken ?? X_PUBLIC_WEB_BEARER_TOKEN
    this.features = { ...DEFAULT_X_GRAPHQL_FEATURES, ...options.features }
    // Floor at 15 minutes to enforce conservative background polling rate limits.
    this.minBackgroundPollIntervalMs = Math.max(
      X_MIN_BACKGROUND_POLL_INTERVAL_MS,
      options.minBackgroundPollIntervalMs ?? X_MIN_BACKGROUND_POLL_INTERVAL_MS,
    )
    this.allowBackgroundForYou = options.allowBackgroundForYou ?? false
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.queryIdCacheTtlMs = options.queryIdCacheTtlMs ?? DEFAULT_QUERY_ID_CACHE_TTL_MS
    this.queryIdDiscoveryCooldownMs =
      options.queryIdDiscoveryCooldownMs ?? DEFAULT_QUERY_ID_DISCOVERY_COOLDOWN_MS
    this.now = options.now ?? (() => Date.now())
    this.queryIds = {
      ...DEFAULT_X_GRAPHQL_QUERY_IDS,
      ...options.queryIds,
    }
  }

  getStatus(): XAccountStatus {
    return this.sessionStore.getStatus()
  }

  getQueryId(operationName: XReadOnlyOperationName): string {
    return this.queryIds[operationName]
  }

  canPollSource(
    sourceUrl: string,
    trigger: XPollTrigger = "background",
  ): { allowed: boolean; reason?: string; nextAllowedAt?: number; remainingMs?: number } {
    const status = this.sessionStore.getStatus()
    if (status.status === "disconnected") {
      return { allowed: false, reason: "尚未连接 X 账号" }
    }
    if (status.status === "expired") {
      return { allowed: false, reason: status.lastError || "X 登录态已失效，请重新登录" }
    }
    if (status.status === "verification_required") {
      return {
        allowed: false,
        reason: status.lastError || "X 账号需要人工安全验证，已暂停自动刷新",
      }
    }
    if (
      status.status === "rate_limited" &&
      status.rateLimitResetAt &&
      this.now() < status.rateLimitResetAt
    ) {
      return {
        allowed: false,
        reason: status.lastError || "X 接口触发限流，已暂停轮询",
        nextAllowedAt: status.rateLimitResetAt,
        remainingMs: status.rateLimitResetAt - this.now(),
      }
    }

    const descriptor = parseXSourceUrl(sourceUrl)
    const canonical = descriptor?.canonicalUrl ?? sourceUrl

    if (trigger === "background") {
      if (canonical === X_FOR_YOU_URL && !this.allowBackgroundForYou) {
        return {
          allowed: false,
          reason: "For You 推荐流默认仅支持手动按需刷新，不执行后台轮询",
        }
      }
      const lastPollAt = this.lastBackgroundPollBySource.get(canonical)
      const sessionUpdatedAt = status.updatedAt ?? 0
      if (lastPollAt !== undefined && lastPollAt >= sessionUpdatedAt) {
        const nextAllowedAt = lastPollAt + this.minBackgroundPollIntervalMs
        if (this.now() < nextAllowedAt) {
          return {
            allowed: false,
            reason: `距离上次后台拉取不足 ${Math.ceil(this.minBackgroundPollIntervalMs / 60_000)} 分钟，已跳过`,
            nextAllowedAt,
            remainingMs: nextAllowedAt - this.now(),
          }
        }
      }
    }

    return { allowed: true }
  }

  private assertReadOnlyOperation(
    operationName: string,
  ): asserts operationName is XReadOnlyOperationName {
    if (!isReadOnlyXOperation(operationName)) {
      throw new XReadOnlyViolationError(
        `Refused non-read-only or unsupported X GraphQL operation "${operationName}"`,
      )
    }
  }

  private assertSessionReady(): XSessionCredentials {
    const status = this.sessionStore.getStatus()
    if (status.status === "disconnected") {
      throw new XNotConnectedError()
    }
    if (status.status === "expired") {
      throw new XAuthExpiredError(status.lastError || "X 登录态已失效，请重新登录")
    }
    if (status.status === "verification_required") {
      throw new XVerificationRequiredError(
        status.lastError || "X 账号需要人工安全验证，已暂停自动刷新，请重新登录或在 X 官网完成验证",
      )
    }
    if (
      status.status === "rate_limited" &&
      status.rateLimitResetAt &&
      this.now() < status.rateLimitResetAt
    ) {
      const remainingMs = Math.max(1000, status.rateLimitResetAt - this.now())
      throw new XRateLimitedError(
        status.lastError || `X 接口限流冷却中，请在 ${Math.ceil(remainingMs / 1000)} 秒后重试`,
        {
          statusCode: 429,
          retryAfterMs: remainingMs,
          resetAt: status.rateLimitResetAt,
        },
      )
    }

    const session = this.sessionStore.getSession()
    if (!session) throw new XNotConnectedError()
    return { authToken: session.authToken, ct0: session.ct0 }
  }

  private enforcePollGuard(sourceKey: string, trigger: XPollTrigger): void {
    if (trigger !== "background") return

    if (sourceKey === X_FOR_YOU_URL && !this.allowBackgroundForYou) {
      throw new XPollThrottledError(
        "X For You 推荐流默认仅在手动刷新或打开时按需拉取，禁止后台轮询",
      )
    }

    const lastPollAt = this.lastBackgroundPollBySource.get(sourceKey)
    const sessionUpdatedAt = this.sessionStore.getStatus().updatedAt ?? 0
    if (lastPollAt !== undefined && lastPollAt >= sessionUpdatedAt) {
      const nextAllowedAt = lastPollAt + this.minBackgroundPollIntervalMs
      if (this.now() < nextAllowedAt) {
        const remainingMs = nextAllowedAt - this.now()
        throw new XPollThrottledError(
          `X 后台轮询受最小间隔保护，需等待 ${Math.ceil(remainingMs / 1000)} 秒后再次拉取`,
          nextAllowedAt,
          remainingMs,
        )
      }
    }

    this.lastBackgroundPollBySource.set(sourceKey, this.now())
  }

  private async executeReadOnlyGet(
    url: string,
    headers: Headers,
    options?: XRequestOptions & { method?: string },
  ): Promise<Response> {
    const method = (options?.method ?? "GET").toUpperCase()
    if (method !== "GET") {
      throw new XReadOnlyViolationError(
        `Refused HTTP ${method} request: Suhui X client strictly allows read-only GET requests`,
      )
    }

    const fetchImpl = this.customFetch ?? getDefaultRuntimeFetch()
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs
    const { signal, cleanup } = combineAbortSignals(timeoutMs, options?.signal)

    try {
      return await fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "manual",
        credentials: "omit",
        signal,
      })
    } finally {
      cleanup()
    }
  }

  private buildAuthenticatedHeaders(credentials: XSessionCredentials): Headers {
    return new Headers({
      Authorization: `Bearer ${this.bearerToken}`,
      "x-csrf-token": credentials.ct0,
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-active-user": "yes",
      "x-twitter-client-language": "en",
      Cookie: `auth_token=${credentials.authToken}; ct0=${credentials.ct0}`,
      Accept: "application/json",
      Referer: `${this.webOrigin}/`,
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    })
  }

  private classifyAndPauseOnErrorResponse(
    response: Response,
    bodyText: string,
    parsedBody: unknown,
    credentials: XSessionCredentials,
  ): never {
    const { status } = response
    const location = response.headers.get("location") ?? ""
    const responseUrl = response.url ?? ""
    const cfMitigated = response.headers.get("cf-mitigated")?.toLowerCase() ?? ""
    const xErrors = extractGraphQLErrors(parsedBody)
    const xErrorCodes = xErrors
      .map((item) => item.code)
      .filter((code): code is number => typeof code === "number")
    const xErrorSummary = xErrors
      .map((item) => item.message)
      .filter(Boolean)
      .join("; ")

    // 1. Verification / anti-bot / account lock challenge -> NEVER bypass; pause immediately.
    const isChallenge =
      cfMitigated.includes("challenge") ||
      CHALLENGE_URL_PATTERN.test(location) ||
      CHALLENGE_URL_PATTERN.test(responseUrl) ||
      xErrorCodes.some((code) => VERIFICATION_X_CODES.has(code)) ||
      CHALLENGE_BODY_PATTERN.test(xErrorSummary) ||
      ((status >= 400 || parsedBody === null) && CHALLENGE_BODY_PATTERN.test(bodyText))

    if (isChallenge) {
      const msg = "X 账号触发安全验证或风控拦截，已暂停自动刷新，请前往 X 官网完成验证后重新登录"
      this.sessionStore.markStatus("verification_required", {
        lastError: msg,
        secretsToRedact: credentials,
      })
      throw new XVerificationRequiredError(msg, { statusCode: status, xErrorCodes })
    }

    // 2. Rate limit (HTTP 429 or X error code 88) -> pause polling until reset window.
    if (status === 429 || xErrorCodes.some((code) => RATE_LIMIT_X_CODES.has(code))) {
      const { retryAfterMs, resetAt } = parseRetryAfterHeader(response.headers, this.now())
      const msg = `X 接口触发频率限制（HTTP ${status}），将在 ${Math.ceil(retryAfterMs / 1000)} 秒后恢复`
      this.sessionStore.markStatus("rate_limited", {
        lastError: msg,
        rateLimitResetAt: resetAt,
        secretsToRedact: credentials,
      })
      throw new XRateLimitedError(msg, {
        statusCode: status,
        retryAfterMs,
        resetAt,
        xErrorCodes,
      })
    }

    // 3. Auth expired / invalid CSRF / login redirect (401, 403, or auth error codes).
    const isAuthExpired =
      status === 401 ||
      status === 403 ||
      (status >= 300 && status < 400 && LOGIN_URL_PATTERN.test(location)) ||
      LOGIN_URL_PATTERN.test(responseUrl) ||
      xErrorCodes.some((code) => AUTH_EXPIRED_X_CODES.has(code))

    if (isAuthExpired) {
      const msg = "X 登录态已失效或 Cookie 已过期，请重新登录"
      this.sessionStore.markStatus("expired", {
        lastError: msg,
        secretsToRedact: credentials,
      })
      throw new XAuthExpiredError(msg, { statusCode: status, xErrorCodes })
    }

    const safeSummary = redactXSecrets(xErrorSummary || `HTTP ${status}`, credentials)
    throw new XClientError("X_HTTP_ERROR", `X 请求失败（${safeSummary}）`, {
      statusCode: status,
      xErrorCodes,
    })
  }

  private isNonJsonChallengeOrLogin(response: Response, bodyText: string): boolean {
    const cfMitigated = response.headers.get("cf-mitigated")?.toLowerCase() ?? ""
    const responseUrl = response.url ?? ""
    return (
      cfMitigated.includes("challenge") ||
      CHALLENGE_URL_PATTERN.test(responseUrl) ||
      LOGIN_URL_PATTERN.test(responseUrl) ||
      CHALLENGE_BODY_PATTERN.test(bodyText)
    )
  }

  /**
   * Read-only discovery of current GraphQL queryIds from X's public frontend JS bundle.
   * Respects TTL and cooldown; never sends auth cookies to public static assets.
   */
  async discoverQueryIds(
    options?: { force?: boolean } & XRequestOptions,
  ): Promise<Partial<Record<XReadOnlyOperationName, string>>> {
    const nowMs = this.now()
    if (
      !options?.force &&
      this.queryIdsDiscoveredAt > 0 &&
      nowMs - this.queryIdsDiscoveredAt < this.queryIdCacheTtlMs
    ) {
      return { ...this.queryIds }
    }
    if (
      !options?.force &&
      this.lastDiscoveryAttemptAt > 0 &&
      nowMs - this.lastDiscoveryAttemptAt < this.queryIdDiscoveryCooldownMs
    ) {
      return {}
    }

    this.lastDiscoveryAttemptAt = nowMs

    const publicHeaders = new Headers({
      Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    })

    const pageResp = await this.executeReadOnlyGet(`${this.webOrigin}/`, publicHeaders, options)
    if (!pageResp.ok) {
      return {}
    }

    const html = await pageResp.text()
    const scriptUrls = extractMainScriptUrls(html, this.webOrigin)
    const discovered: Partial<Record<XReadOnlyOperationName, string>> = {}

    for (const scriptUrl of scriptUrls) {
      const jsHeaders = new Headers({
        Accept: "application/javascript,*/*;q=0.8",
        "User-Agent": publicHeaders.get("User-Agent")!,
      })
      const jsResp = await this.executeReadOnlyGet(scriptUrl, jsHeaders, options)
      if (!jsResp.ok) continue
      const source = await jsResp.text()
      Object.assign(discovered, extractQueryIdsFromBundle(source))
    }

    for (const [op, id] of Object.entries(discovered)) {
      if (id && isReadOnlyXOperation(op)) {
        this.queryIds[op] = id
      }
    }

    if (Object.keys(discovered).length > 0) {
      this.queryIdsDiscoveredAt = nowMs
    }

    return discovered
  }

  /**
   * Executes a strictly read-only GraphQL GET query against X.
   * Exposed for safe internal use and test assertions against read-only enforcement.
   */
  async requestGraphQL(
    operationName: string,
    variables: Record<string, unknown>,
    options?: {
      features?: Record<string, boolean>
      fieldToggles?: Record<string, boolean>
    } & XRequestOptions,
  ): Promise<unknown> {
    this.assertReadOnlyOperation(operationName)
    const credentials = this.assertSessionReady()

    const sendOnce = async (queryId: string) => {
      const params = new URLSearchParams()
      params.set("variables", JSON.stringify(variables))
      params.set("features", JSON.stringify(options?.features ?? this.features))
      if (options?.fieldToggles) {
        params.set("fieldToggles", JSON.stringify(options.fieldToggles))
      }

      const url = `${this.baseUrl}/${encodeURIComponent(queryId)}/${operationName}?${params.toString()}`
      const headers = this.buildAuthenticatedHeaders(credentials)
      return this.executeReadOnlyGet(url, headers, options)
    }

    let queryId = this.queryIds[operationName]
    let response = await sendOnce(queryId)

    // If X rotated the GraphQL queryId hash (HTTP 404), attempt one read-only asset discovery.
    if (response.status === 404) {
      const discovered = await this.discoverQueryIds(options)
      const nextQueryId = discovered[operationName]
      if (nextQueryId && nextQueryId !== queryId) {
        queryId = nextQueryId
        response = await sendOnce(queryId)
      }
    }

    const bodyText = await response.text()
    let parsedBody: unknown = null
    if (bodyText.trim()) {
      try {
        parsedBody = JSON.parse(bodyText) as unknown
      } catch {
        parsedBody = null
      }
    }

    if (!response.ok) {
      this.classifyAndPauseOnErrorResponse(response, bodyText, parsedBody, credentials)
    }

    if (parsedBody === null) {
      if (this.isNonJsonChallengeOrLogin(response, bodyText)) {
        this.classifyAndPauseOnErrorResponse(response, bodyText, null, credentials)
      }
      throw new XClientError("X_PARSE_ERROR", "X 返回了非 JSON 响应")
    }

    // Even on HTTP 200, inspect fatal auth / challenge / rate-limit GraphQL error codes.
    const errors = extractGraphQLErrors(parsedBody)
    if (errors.length > 0) {
      const hasFatalCode = errors.some(
        (err) =>
          typeof err.code === "number" &&
          (AUTH_EXPIRED_X_CODES.has(err.code) ||
            VERIFICATION_X_CODES.has(err.code) ||
            RATE_LIMIT_X_CODES.has(err.code)),
      )
      const { data } = parsedBody as { data?: unknown }
      const hasUsableData = Boolean(
        data && typeof data === "object" && Object.keys(data as Record<string, unknown>).length > 0,
      )

      if (hasFatalCode || !hasUsableData) {
        this.classifyAndPauseOnErrorResponse(response, bodyText, parsedBody, credentials)
      }
    }

    return parsedBody
  }

  async fetchFollowingTimeline(options: XTimelineFetchOptions = {}): Promise<XTimelinePage> {
    this.assertSessionReady()
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(X_FOLLOWING_URL, trigger)

    const variables: Record<string, unknown> = {
      count: options.count ?? 40,
      includePromotedContent: false,
      latestControlAvailable: true,
      requestContext: "launch",
    }
    if (options.cursor) variables.cursor = options.cursor

    const payload = await this.requestGraphQL("HomeLatestTimeline", variables, options)
    return parseTimelineResponse(payload, this.now())
  }

  async fetchForYouTimeline(options: XTimelineFetchOptions = {}): Promise<XTimelinePage> {
    this.assertSessionReady()
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(X_FOR_YOU_URL, trigger)

    const variables: Record<string, unknown> = {
      count: options.count ?? 40,
      includePromotedContent: false,
      latestControlAvailable: true,
      requestContext: "launch",
    }
    if (options.cursor) variables.cursor = options.cursor

    const payload = await this.requestGraphQL("HomeTimeline", variables, options)
    return parseTimelineResponse(payload, this.now())
  }

  async fetchBookmarks(options: XTimelineFetchOptions = {}): Promise<XTimelinePage> {
    this.assertSessionReady()
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(X_BOOKMARKS_URL, trigger)

    const variables: Record<string, unknown> = {
      count: options.count ?? 40,
      includePromotedContent: false,
    }
    if (options.cursor) variables.cursor = options.cursor

    const payload = await this.requestGraphQL("Bookmarks", variables, options)
    return parseTimelineResponse(payload, this.now())
  }

  async fetchUserByScreenName(
    handle: string,
    options: XRequestOptions = {},
  ): Promise<XUserProfile> {
    const normalized = normalizeXHandle(handle)
    if (!normalized) {
      throw new XClientError("X_INVALID_SOURCE", `无效的 X 用户名：${handle}`)
    }

    const payload = await this.requestGraphQL(
      "UserByScreenName",
      {
        screen_name: normalized,
        withSafetyModeUserFields: true,
      },
      {
        ...options,
        features: { ...DEFAULT_X_USER_FEATURES, ...this.features },
      },
    )

    const profile = extractUserProfileFromResponse(payload)
    if (!profile) {
      throw new XClientError("X_PARSE_ERROR", `未找到 X 用户 @${normalized}`)
    }
    this.userIdByHandleCache.set(normalized, { userId: profile.id, cachedAt: this.now() })
    return profile
  }

  async fetchUserTweets(
    handleOrUserId: string,
    options: XTimelineFetchOptions = {},
  ): Promise<XTimelinePage> {
    const trimmed = handleOrUserId.trim()
    const isNumericId = /^\d+$/.test(trimmed)
    const normalizedHandle = isNumericId ? null : normalizeXHandle(trimmed)
    if (!isNumericId && !normalizedHandle) {
      throw new XClientError("X_INVALID_SOURCE", `无效的 X 用户标识：${handleOrUserId}`)
    }

    this.assertSessionReady()
    const sourceKey = normalizedHandle
      ? (buildXUserSourceUrl(normalizedHandle) ?? `x://user/${normalizedHandle}`)
      : `x://user/${trimmed}`
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(sourceKey, trigger)

    let userId = trimmed
    if (normalizedHandle) {
      const cached = this.userIdByHandleCache.get(normalizedHandle)
      if (cached && this.now() - cached.cachedAt < this.queryIdCacheTtlMs) {
        userId = cached.userId
      } else {
        const profile = await this.fetchUserByScreenName(normalizedHandle, options)
        userId = profile.id
      }
    }

    const variables: Record<string, unknown> = {
      userId,
      count: options.count ?? 40,
      includePromotedContent: false,
      withQuickPromoteEligibilityTweetFields: false,
      withVoice: true,
      withV2Timeline: true,
    }
    if (options.cursor) variables.cursor = options.cursor

    const payload = await this.requestGraphQL("UserTweets", variables, options)
    return parseTimelineResponse(payload, this.now())
  }

  async fetchListTweets(
    listId: string,
    options: XTimelineFetchOptions = {},
  ): Promise<XTimelinePage> {
    const sourceUrl = buildXListSourceUrl(listId)
    if (!sourceUrl) {
      throw new XClientError("X_INVALID_SOURCE", `无效的 X List ID：${listId}`)
    }

    this.assertSessionReady()
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(sourceUrl, trigger)

    const variables: Record<string, unknown> = {
      listId: listId.trim(),
      count: options.count ?? 40,
    }
    if (options.cursor) variables.cursor = options.cursor

    const payload = await this.requestGraphQL("ListLatestTweetsTimeline", variables, options)
    return parseTimelineResponse(payload, this.now())
  }

  async fetchCurrentUserProfile(options: XRequestOptions = {}): Promise<XUserProfile> {
    const credentials = this.assertSessionReady()
    const url = `${this.webOrigin}/i/api/1.1/account/settings.json`
    const headers = this.buildAuthenticatedHeaders(credentials)
    const response = await this.executeReadOnlyGet(url, headers, options)
    const bodyText = await response.text()

    let parsedBody: unknown = null
    if (bodyText.trim()) {
      try {
        parsedBody = JSON.parse(bodyText) as unknown
      } catch {
        parsedBody = null
      }
    }

    if (!response.ok) {
      this.classifyAndPauseOnErrorResponse(response, bodyText, parsedBody, credentials)
    }

    if (parsedBody === null) {
      if (this.isNonJsonChallengeOrLogin(response, bodyText)) {
        this.classifyAndPauseOnErrorResponse(response, bodyText, null, credentials)
      }
      throw new XClientError("X_PARSE_ERROR", "X 返回了非 JSON 响应")
    }

    const screenName =
      parsedBody && typeof parsedBody === "object"
        ? (parsedBody as { screen_name?: unknown }).screen_name
        : null
    if (typeof screenName !== "string" || !screenName.trim()) {
      throw new XClientError("X_PARSE_ERROR", "无法读取当前 X 账号信息")
    }

    const profile = await this.fetchUserByScreenName(screenName, options)
    this.sessionStore.updateProfile({
      userId: profile.id,
      userHandle: profile.handle,
      userName: profile.name,
      userAvatar: profile.avatarUrl,
    })
    return profile
  }

  async fetchUserLists(options: XRequestOptions = {}): Promise<XListSummary[]> {
    const payload = await this.requestGraphQL(
      "ListsManagementPageTimeline",
      { count: 100 },
      options,
    )
    return parseUserListsResponse(payload)
  }

  async fetchTweetReplies(
    tweetIdOrUrl: string,
    options: XTweetDetailFetchOptions = {},
  ): Promise<XTweetDetailResult> {
    const trimmed = tweetIdOrUrl.trim()
    const tweetId = /^\d+$/.test(trimmed) ? trimmed : parseXTweetUrl(trimmed)?.tweetId
    if (!tweetId) {
      throw new XClientError("X_INVALID_SOURCE", `无效的推文 ID 或链接：${tweetIdOrUrl}`)
    }

    const variables: Record<string, unknown> = {
      focalTweetId: tweetId,
      with_rux_injections: false,
      rankingMode: "Relevance",
      includePromotedContent: false,
      withCommunity: true,
      withQuickPromoteEligibilityTweetFields: false,
      withBirdwatchNotes: true,
      withVoice: true,
    }
    if (options.cursor) variables.cursor = options.cursor

    const payload = await this.requestGraphQL("TweetDetail", variables, {
      ...options,
      fieldToggles: { ...DEFAULT_X_FIELD_TOGGLES },
    })
    return parseTweetDetailResponse(payload, { focalTweetId: tweetId, fetchedAt: this.now() })
  }

  async fetchSource(
    sourceUrl: string,
    options: XTimelineFetchOptions = {},
  ): Promise<XTimelinePage> {
    const descriptor = parseXSourceUrl(sourceUrl)
    if (!descriptor) {
      throw new XClientError("X_INVALID_SOURCE", `不支持的 X 内容源地址：${sourceUrl}`)
    }

    switch (descriptor.kind) {
      case "following": {
        return this.fetchFollowingTimeline(options)
      }
      case "for_you": {
        return this.fetchForYouTimeline(options)
      }
      case "bookmarks": {
        return this.fetchBookmarks(options)
      }
      case "list": {
        return this.fetchListTweets(descriptor.listId, options)
      }
      case "user": {
        return this.fetchUserTweets(descriptor.handle, options)
      }
    }
  }
}

export function createXClient(options?: XClientOptions): XClient {
  return new XClient(options)
}

export const xClient = createXClient()
