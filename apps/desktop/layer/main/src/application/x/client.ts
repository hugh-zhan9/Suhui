import { getMainRuntime } from "~/runtime/registry"
import type { MainRuntime } from "~/runtime/types"

import {
  extractUserProfileFromResponse,
  parseArticleByTweetIdResponse,
  parseTimelineResponse,
  parseTweetDetailResponse,
  parseUserListsResponse,
} from "./parser"
import type { XSessionStore } from "./session"
import { redactXSecrets, resolveXReadAccountId, xSessionStore } from "./session"
import type {
  XAccountStatus,
  XArticleTweetDetail,
  XListSummary,
  XPollTrigger,
  XSessionCredentials,
  XTimelinePage,
  XTweetDetailResult,
  XUnfollowResult,
  XUnfollowUserInput,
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
  buildXBookmarksSourceUrl,
  buildXFollowingSourceUrl,
  buildXForYouSourceUrl,
  buildXListSourceUrl,
  buildXUserSourceUrl,
  normalizeXHandle,
  parseXSourceUrl,
  parseXTweetUrl,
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
  "ArticleByTweetId",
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

/** Configurable fallback GraphQL queryIds (live-verified from x.com x-web bundles); refreshed lazily via `discoverQueryIds` on 404. */
export const DEFAULT_X_GRAPHQL_QUERY_IDS: Readonly<Record<XReadOnlyOperationName, string>> = {
  HomeLatestTimeline: "JtHCfcPc9h0OV8WPqDjebQ",
  HomeTimeline: "3_cfHWg6F3IzxHNCIqnnEw",
  Bookmarks: "QpYs2xodk8DibtWTZu8ASA",
  UserByScreenName: "GKel4CWaF_QgTXfO5guBEA",
  UserTweets: "5_aQPXHOvZHRYvKGfuMC-w",
  ListLatestTweetsTimeline: "vJI2dL0WzUlL7hA7W4Tjng",
  ListsManagementPageTimeline: "498tYt0IHvYiy1J2VikrLw",
  TweetDetail: "iWMJEy_rWIJ0kgAUcIY2Og",
  ArticleByTweetId: "cdlQRFp3jA0rkHZOQqZM7Q",
}

/** Wire GraphQL operation names used by x.com's live x-web Relay client. */
export const DEFAULT_X_GRAPHQL_WIRE_OPERATION_NAMES: Readonly<
  Record<XReadOnlyOperationName, string>
> = {
  HomeLatestTimeline: "HomeLatestTimelineQuery",
  HomeTimeline: "HomeTimeline",
  Bookmarks: "BookmarkTimeline",
  UserByScreenName: "UserByScreenName",
  UserTweets: "UserTweets",
  ListLatestTweetsTimeline: "ListTimeline",
  ListsManagementPageTimeline: "listsManagementQuery",
  TweetDetail: "TweetDetail",
  ArticleByTweetId: "ArticleByTweetId",
}

/** Strict allowlist mapping wire operation names (both live x-web Relay and legacy responsive-web) back to canonical read-only operations. */
const WIRE_OPERATION_TO_CANONICAL: Readonly<Record<string, XReadOnlyOperationName>> = {
  HomeLatestTimeline: "HomeLatestTimeline",
  HomeLatestTimelineQuery: "HomeLatestTimeline",
  HomeTimeline: "HomeTimeline",
  Bookmarks: "Bookmarks",
  BookmarkTimeline: "Bookmarks",
  UserByScreenName: "UserByScreenName",
  UserTweets: "UserTweets",
  ListLatestTweetsTimeline: "ListLatestTweetsTimeline",
  ListTimeline: "ListLatestTweetsTimeline",
  ListsManagementPageTimeline: "ListsManagementPageTimeline",
  listsManagementQuery: "ListsManagementPageTimeline",
  TweetDetail: "TweetDetail",
  ArticleByTweetId: "ArticleByTweetId",
}

const DEFAULT_X_RELAY_TIMELINE_PROVIDED_VARIABLE_KEYS = [
  "__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider",
  "__relay_internal__pv__xclientsfeaturestweetcomponentssupplementaryframeenabledrelayprovider",
  "__relay_internal__pv__replydownvoteenabledrelayprovider",
  "__relay_internal__pv__xclientsfeaturestweetcomponentspostctapostctafetchenabledrelayprovider",
  "__relay_internal__pv__xclientsfeaturestweetcomponentsgrokanalyzepostrelayprovider",
  "__relay_internal__pv__xclientsfeaturestranslationgroktranslatedpostenabledrelayprovider",
  "__relay_internal__pv__xclientsfeaturestranslationnoteautotranslationenabledrelayprovider",
  "__relay_internal__pv__brandpartnerlabelenabledrelayprovider",
  "__relay_internal__pv__brandpartnerreviewenabledrelayprovider",
  "__relay_internal__pv__xclientsfeaturestweetcomponentsmediavideochaptersfetchenabledrelayprovider",
  "__relay_internal__pv__composerv2enabledrelayprovider",
  "__relay_internal__pv__xclientsfeaturestweetliveeventpostcontextliveeventpostcontextenabledrelayprovider",
  "__relay_internal__pv__xclientsfeaturestweetsportspostcontextenabledrelayprovider",
  "__relay_internal__pv__timelineuserbioautotranslationrelayprovider",
] as const

const DEFAULT_X_RELAY_USER_PROVIDED_VARIABLE_KEYS = [
  "__relay_internal__pv__xclientsfeaturesappviewercansendmoneyrelayprovider",
  "__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider",
] as const

const DEFAULT_X_OPERATION_PROVIDED_VARIABLES: Readonly<
  Record<XReadOnlyOperationName, readonly string[]>
> = {
  HomeLatestTimeline: DEFAULT_X_RELAY_TIMELINE_PROVIDED_VARIABLE_KEYS,
  HomeTimeline: DEFAULT_X_RELAY_TIMELINE_PROVIDED_VARIABLE_KEYS,
  Bookmarks: DEFAULT_X_RELAY_TIMELINE_PROVIDED_VARIABLE_KEYS,
  UserByScreenName: DEFAULT_X_RELAY_USER_PROVIDED_VARIABLE_KEYS,
  UserTweets: DEFAULT_X_RELAY_TIMELINE_PROVIDED_VARIABLE_KEYS,
  ListLatestTweetsTimeline: DEFAULT_X_RELAY_TIMELINE_PROVIDED_VARIABLE_KEYS,
  ListsManagementPageTimeline: DEFAULT_X_RELAY_TIMELINE_PROVIDED_VARIABLE_KEYS,
  TweetDetail: DEFAULT_X_RELAY_TIMELINE_PROVIDED_VARIABLE_KEYS,
  ArticleByTweetId: [],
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
  profile_label_improvements_pcf_label_in_post_enabled: true,
  rweb_video_screen_enabled: false,
  payments_enabled: false,
  premium_content_api_read_enabled: false,
  responsive_web_grok_analyze_button_fetch_trends_enabled: false,
  responsive_web_grok_analyze_post_followups_enabled: false,
  responsive_web_jetfuel_frame: false,
  responsive_web_grok_share_attachment_enabled: false,
  responsive_web_grok_show_grok_translated_post: false,
  responsive_web_grok_analysis_button_from_backend: false,
  responsive_web_grok_image_annotation_enabled: false,
  responsive_web_grok_imagine_annotation_enabled: false,
  responsive_web_grok_community_note_auto_translation_is_enabled: false,
  responsive_web_profile_redirect_enabled: false,
  post_ctas_fetch_enabled: false,
  responsive_web_media_download_video_enabled: false,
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
const MAX_DISCOVERY_SCRIPT_URLS = 6
const MAX_DISCOVERY_CHUNK_URLS = 40
const DISCOVERY_FETCH_CONCURRENCY = 6
const MAX_ERROR_SUMMARY_LENGTH = 300

const AUTH_EXPIRED_X_CODES = new Set([32, 64, 89, 239, 353])
const VERIFICATION_X_CODES = new Set([326])
const RATE_LIMIT_X_CODES = new Set([88])

const CHALLENGE_URL_PATTERN =
  /\/(?:account\/access|account\/login_challenge|i\/flow\/challenge|i\/flow\/consent)/i
const LOGIN_URL_PATTERN = /\/(?:i\/flow\/login|login)(?:[/?#]|$)/i
const CHALLENGE_BODY_PATTERN =
  /\b(?:arkose|funcaptcha|captcha|challenge_required|verify[_ ]your[_ ]identity|temporarily locked|automated behavior|cf-challenge|just a moment)\b/i

export type XOperationWireFormat = "relay" | "legacy"

export type XDiscoveredOperationMeta = {
  queryId: string
  wireOperationName: string
  format: XOperationWireFormat
  featureSwitches: string[]
  fieldToggles: string[]
  providedVariables: string[]
}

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
  accountId?: string | null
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
  code?: number | string
  message?: string
  path?: string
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
      code: typeof item.code === "number" || typeof item.code === "string" ? item.code : undefined,
      message: typeof item.message === "string" ? item.message : undefined,
      path: Array.isArray(item.path)
        ? item.path.filter((seg) => typeof seg === "string" || typeof seg === "number").join(".")
        : undefined,
    }))
}

function defaultValueForProvidedVariable(variableName: string): boolean {
  return variableName.toLowerCase().includes("viewerisloggedin")
}

function isAllowedPublicAssetUrl(candidate: string, allowedOriginHost: string): string | null {
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    const host = parsed.hostname.toLowerCase()
    if (host !== "abs.twimg.com" && host !== allowedOriginHost) return null
    return parsed.href
  } catch {
    return null
  }
}

function extractBalancedBlock(source: string, openBraceIndex: number, maxLength = 4096): string {
  if (openBraceIndex < 0 || source[openBraceIndex] !== "{") return ""
  let depth = 0
  let inQuote: string | null = null
  const limit = Math.min(source.length, openBraceIndex + maxLength)
  for (let i = openBraceIndex; i < limit; i++) {
    const ch = source[i]!
    if (inQuote) {
      if (ch === "\\") {
        i++
        continue
      }
      if (ch === inQuote) inQuote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch
      continue
    }
    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return source.slice(openBraceIndex, i + 1)
    }
  }
  return source.slice(openBraceIndex, limit)
}

function extractEnclosingObjectBlock(source: string, matchIndex: number, maxRadius = 2048): string {
  const searchStart = Math.max(0, matchIndex - maxRadius)
  let depth = 0
  let openIndex = -1
  for (let i = matchIndex; i >= searchStart; i--) {
    const ch = source[i]!
    if (ch === "}") depth++
    else if (ch === "{") {
      if (depth === 0) {
        openIndex = i
        break
      }
      depth--
    }
  }
  if (openIndex < 0)
    return source.slice(searchStart, Math.min(source.length, matchIndex + maxRadius))
  return extractBalancedBlock(source, openIndex, maxRadius * 2)
}

function extractQuotedStringList(block: string, fieldName: string): string[] {
  const listPattern = new RegExp(`${fieldName}\\s*:\\s*\\[([^\\]]*)\\]`)
  const match = listPattern.exec(block)
  if (!match?.[1]) return []
  const items: string[] = []
  const seen = new Set<string>()
  const itemPattern = /["'`]([\w-]+)["'`]/g
  let itemMatch: RegExpExecArray | null
  while ((itemMatch = itemPattern.exec(match[1])) !== null) {
    const val = itemMatch[1]
    if (val && !seen.has(val)) {
      seen.add(val)
      items.push(val)
    }
  }
  return items
}

export function extractOperationsFromBundle(
  bundleSource: string,
): Partial<Record<XReadOnlyOperationName, XDiscoveredOperationMeta>> {
  const found: Partial<Record<XReadOnlyOperationName, XDiscoveredOperationMeta>> = {}

  // 1. Classic responsive-web webpack definitions:
  //    {queryId:"...",operationName:"...",metadata:{featureSwitches:[...],fieldToggles:[...]}}
  const legacyPatterns = [
    /queryId\s*:\s*["'`]([\w-]{8,64})["'`]\s*,\s*operationName\s*:\s*["'`](\w+)["'`]/g,
    /operationName\s*:\s*["'`](\w+)["'`]\s*,\s*queryId\s*:\s*["'`]([\w-]{8,64})["'`]/g,
  ]

  for (const [idx, pattern] of legacyPatterns.entries()) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(bundleSource)) !== null) {
      const queryId = idx === 0 ? match[1] : match[2]
      const rawOperationName = idx === 0 ? match[2] : match[1]
      const canonical = rawOperationName ? WIRE_OPERATION_TO_CANONICAL[rawOperationName] : undefined
      if (!queryId || !rawOperationName || !canonical) continue

      const block = extractEnclosingObjectBlock(bundleSource, match.index)
      const featureSwitches = extractQuotedStringList(block, "featureSwitches")
      const fieldToggles = extractQuotedStringList(block, "fieldToggles")

      found[canonical] = {
        queryId,
        wireOperationName: rawOperationName,
        format: "legacy",
        featureSwitches,
        fieldToggles,
        providedVariables: [],
      }
    }
  }

  // 2. Live x-web Relay ConcreteRequest params:
  //    params:{id:`...`,metadata:{},name:`...`,operationKind:`query`,text:null,providedVariables:{...}}
  const relayParamsPattern = /params\s*:\s*\{\s*id\s*:\s*["'`]([\w-]{8,64})["'`]/g
  let relayMatch: RegExpExecArray | null
  while ((relayMatch = relayParamsPattern.exec(bundleSource)) !== null) {
    const queryId = relayMatch[1]
    if (!queryId) continue
    const braceIndex = bundleSource.indexOf("{", relayMatch.index)
    const paramsBlock = extractBalancedBlock(bundleSource, braceIndex, 4096)

    // Strictly enforce read-only Relay queries; never accept mutations.
    const kindMatch = /operationKind\s*:\s*["'`](\w+)["'`]/.exec(paramsBlock)
    if (kindMatch?.[1] !== "query") continue

    const nameMatch = /name\s*:\s*["'`](\w+)["'`]/.exec(paramsBlock)
    const rawOperationName = nameMatch?.[1]
    const canonical = rawOperationName ? WIRE_OPERATION_TO_CANONICAL[rawOperationName] : undefined
    if (!rawOperationName || !canonical) continue

    const providedVariables: string[] = []
    const seenVars = new Set<string>()
    const pvStart = paramsBlock.indexOf("providedVariables")
    if (pvStart !== -1) {
      const pvBrace = paramsBlock.indexOf("{", pvStart)
      const pvBlock = extractBalancedBlock(paramsBlock, pvBrace, 3072)
      const pvKeyPattern = /(__relay_internal__pv__\w+)/g
      let pvMatch: RegExpExecArray | null
      while ((pvMatch = pvKeyPattern.exec(pvBlock)) !== null) {
        const key = pvMatch[1]
        if (key && !seenVars.has(key)) {
          seenVars.add(key)
          providedVariables.push(key)
        }
      }
    }

    found[canonical] = {
      queryId,
      wireOperationName: rawOperationName,
      format: "relay",
      featureSwitches: [],
      fieldToggles: [],
      providedVariables,
    }
  }

  return found
}

export function extractQueryIdsFromBundle(
  bundleSource: string,
): Partial<Record<XReadOnlyOperationName, string>> {
  const ops = extractOperationsFromBundle(bundleSource)
  const found: Partial<Record<XReadOnlyOperationName, string>> = {}
  for (const [op, meta] of Object.entries(ops)) {
    if (meta?.queryId && isReadOnlyXOperation(op)) {
      found[op] = meta.queryId
    }
  }
  return found
}

function extractEntryScriptUrlsFromHtml(
  html: string,
  webOrigin: string,
): { xWebEntryUrls: string[]; legacyMainUrls: string[] } {
  const allowedOriginHost = new URL(webOrigin).hostname.toLowerCase()
  const xWebEntryUrls: string[] = []
  const legacyMainUrls: string[] = []
  const seen = new Set<string>()

  const xWebPattern = /https?:\/\/[^\s"'<>]+?\/entry-client[\w.-]*\.js(?:\?[^\s"'<>]*)?/g
  let match: RegExpExecArray | null
  while ((match = xWebPattern.exec(html)) !== null) {
    const safeUrl = isAllowedPublicAssetUrl(match[0], allowedOriginHost)
    if (!safeUrl || seen.has(safeUrl)) continue
    seen.add(safeUrl)
    xWebEntryUrls.push(safeUrl)
    if (xWebEntryUrls.length >= MAX_DISCOVERY_SCRIPT_URLS) break
  }

  const legacyMainPattern = /https?:\/\/[^\s"'<>]+?\/main\.[\w-]+\.js(?:\?[^\s"'<>]*)?/g
  while ((match = legacyMainPattern.exec(html)) !== null) {
    const safeUrl = isAllowedPublicAssetUrl(match[0], allowedOriginHost)
    if (!safeUrl || seen.has(safeUrl)) continue
    seen.add(safeUrl)
    legacyMainUrls.push(safeUrl)
    if (legacyMainUrls.length >= MAX_DISCOVERY_SCRIPT_URLS) break
  }

  return { xWebEntryUrls, legacyMainUrls }
}

const WEBPACK_OPERATION_CHUNK_KEYWORDS: Readonly<
  Record<XReadOnlyOperationName, readonly string[]>
> = {
  HomeLatestTimeline: ["home", "timeline", "api", "endpoints"],
  HomeTimeline: ["home", "timeline", "api", "endpoints"],
  Bookmarks: ["bookmark", "history", "api", "endpoints"],
  UserByScreenName: ["profile", "user", "api", "endpoints"],
  UserTweets: ["profile", "user", "api", "endpoints"],
  ListLatestTweetsTimeline: ["list", "sphere", "api", "endpoints"],
  ListsManagementPageTimeline: ["list", "sphere", "api", "endpoints"],
  TweetDetail: ["tweetdetail", "conversation", "status", "tweet", "api", "endpoints"],
  ArticleByTweetId: ["article", "tweetdetail", "status", "tweet", "api", "endpoints"],
}

export function extractWebpackChunkUrls(
  source: string,
  webOrigin: string,
  targetOperations: readonly XReadOnlyOperationName[] = ALLOWED_READ_ONLY_OPERATIONS,
): string[] {
  const allowedOriginHost = new URL(webOrigin).hostname.toLowerCase()
  const baseMatch =
    /https?:\/\/[^\s"'<>]+?\/responsive-web\/client-web(?:-[\w-]+)?\//.exec(source) ??
    /["'`](https?:\/\/[^\s"'<>]+?\/client-web(?:-[\w-]+)?\/)["'`]/.exec(source)
  const rawBaseUrl = baseMatch?.[1] ?? baseMatch?.[0]
  if (!rawBaseUrl) return []

  const safeBaseUrl = isAllowedPublicAssetUrl(rawBaseUrl, allowedOriginHost)
  if (!safeBaseUrl) return []

  const suffix = /\+\s*["'`]\.a\.js["'`]|\+\s*["'`]a\.js["'`]/.test(source) ? "a.js" : ".js"
  const keywords = new Set<string>()
  for (const op of targetOperations) {
    for (const kw of WEBPACK_OPERATION_CHUNK_KEYWORDS[op]) keywords.add(kw)
  }

  const chunkHashEntries: Array<{ name: string; hash: string; priority: number }> = []
  const seenNames = new Set<string>()
  const mapBlockPattern = /\{([^{}]{10,160000})\}/g
  let blockMatch: RegExpExecArray | null

  while ((blockMatch = mapBlockPattern.exec(source)) !== null) {
    const inner = blockMatch[1]
    if (!inner || (!inner.includes("bundle.") && !/\bapi\s*:\s*["'`]/.test(inner))) continue

    const entryPattern = /(?:["'`]([^"'`]+)["'`]|([\w$.~-]+))\s*:\s*["'`]([a-f0-9]{6,20})["'`]/g
    let entryMatch: RegExpExecArray | null
    while ((entryMatch = entryPattern.exec(inner)) !== null) {
      const name = entryMatch[1] ?? entryMatch[2]
      const hash = entryMatch[3]
      if (!name || !hash || seenNames.has(name)) continue
      const lower = name.toLowerCase()
      if (
        lower.startsWith("i18n/") ||
        lower.startsWith("ondemand.") ||
        lower.startsWith("vendor")
      ) {
        continue
      }
      const isDirectApi = lower === "api" || lower === "endpoints"
      const matchesKeyword = Array.from(keywords).some((kw) => lower.includes(kw))
      if (!isDirectApi && !matchesKeyword) continue

      seenNames.add(name)
      const priority = isDirectApi ? 0 : lower.startsWith("bundle.") ? 1 : 2
      chunkHashEntries.push({ name, hash, priority })
    }
  }

  chunkHashEntries.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))

  const urls: string[] = []
  const seenUrls = new Set<string>()
  for (const entry of chunkHashEntries) {
    const sep = suffix.startsWith(".") ? "" : "."
    const candidate = `${safeBaseUrl}${entry.name}.${entry.hash}${sep}${suffix}`
    const safeUrl = isAllowedPublicAssetUrl(candidate, allowedOriginHost)
    if (!safeUrl || seenUrls.has(safeUrl)) continue
    seenUrls.add(safeUrl)
    urls.push(safeUrl)
    if (urls.length >= MAX_DISCOVERY_CHUNK_URLS) break
  }

  return urls
}

const XWEB_OPERATION_ROUTES: Readonly<Record<XReadOnlyOperationName, readonly string[]>> = {
  HomeLatestTimeline: ["/home"],
  HomeTimeline: ["/home"],
  Bookmarks: ["/i/history/", "/i/history", "/i/bookmarks/", "/i/bookmarks"],
  UserByScreenName: ["/$username/_profile/all", "/$username/_profile/", "/$username"],
  UserTweets: ["/$username/_profile/all", "/$username/_profile/"],
  ListLatestTweetsTimeline: ["/i/lists/$listId/", "/i/lists/$listId"],
  ListsManagementPageTimeline: ["/$username/lists/", "/i/lists"],
  TweetDetail: ["/$username/status/$id/"],
  ArticleByTweetId: [
    "/$username/status/$id/",
    "/$username/article/$id/",
    "/$username/article/$id",
    "/i/article/$id",
    "/i/article/$id/",
  ],
}

function extractXWebStartupUrls(
  entrySource: string,
  entryScriptUrl: string,
  webOrigin: string,
): { startupUrl: string | null; startupDynamicUrl: string | null } {
  const allowedOriginHost = new URL(webOrigin).hostname.toLowerCase()
  let startupUrl: string | null = null
  let startupDynamicUrl: string | null = null

  const refPattern = /["'`](\.?\/?(?:assets\/)?startup(?:-[\w-]+)?\.js)["'`]/g
  let match: RegExpExecArray | null
  while ((match = refPattern.exec(entrySource)) !== null) {
    const rel = match[1]
    if (!rel || rel.includes("startup-vendor-")) continue
    try {
      const resolved = new URL(rel, entryScriptUrl).href
      const safeUrl = isAllowedPublicAssetUrl(resolved, allowedOriginHost)
      if (!safeUrl) continue
      if (rel.includes("startup-dynamic-")) {
        startupDynamicUrl ??= safeUrl
      } else {
        startupUrl ??= safeUrl
      }
    } catch {
      // Skip invalid relative paths.
    }
  }

  return { startupUrl, startupDynamicUrl }
}

type XWebRouteChunkTarget = {
  url: string
  ops: XReadOnlyOperationName[]
}

function extractXWebRouteChunkTargets(
  dynamicSource: string,
  dynamicScriptUrl: string,
  webOrigin: string,
  targetOperations: readonly XReadOnlyOperationName[] = ALLOWED_READ_ONLY_OPERATIONS,
): XWebRouteChunkTarget[] {
  const allowedOriginHost = new URL(webOrigin).hostname.toLowerCase()
  const opsByRoute = new Map<string, Set<XReadOnlyOperationName>>()
  for (const op of targetOperations) {
    for (const route of XWEB_OPERATION_ROUTES[op]) {
      let set = opsByRoute.get(route)
      if (!set) {
        set = new Set<XReadOnlyOperationName>()
        opsByRoute.set(route, set)
      }
      set.add(op)
    }
  }
  if (opsByRoute.size === 0) return []

  const opsByUrl = new Map<string, Set<XReadOnlyOperationName>>()
  const orderedUrls: string[] = []

  for (const [routePath, routeOps] of opsByRoute) {
    const escapedPath = routePath.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const routePattern = new RegExp(`\\b[A-Za-z_$][\\w$]*\\(["'\`]${escapedPath}["'\`]\\)`, "g")
    let routeMatch: RegExpExecArray | null
    while ((routeMatch = routePattern.exec(dynamicSource)) !== null) {
      const fnStart = Math.max(0, dynamicSource.lastIndexOf("function ", routeMatch.index))
      const blockEndIdx = dynamicSource.indexOf("})))()}", routeMatch.index)
      const fnEnd =
        blockEndIdx !== -1
          ? Math.min(dynamicSource.length, blockEndIdx + 7)
          : Math.min(dynamicSource.length, routeMatch.index + 800)
      const block = dynamicSource.slice(fnStart, fnEnd)

      const importPattern = /import\(\s*["'`](\.\/[^"'`]+\.js)["'`]\s*\)/g
      let impMatch: RegExpExecArray | null
      while ((impMatch = importPattern.exec(block)) !== null) {
        const rel = impMatch[1]
        if (!rel) continue
        try {
          const resolved = new URL(rel, dynamicScriptUrl).href
          const safeUrl = isAllowedPublicAssetUrl(resolved, allowedOriginHost)
          if (!safeUrl) continue
          let urlOps = opsByUrl.get(safeUrl)
          if (!urlOps) {
            if (orderedUrls.length >= MAX_DISCOVERY_CHUNK_URLS) continue
            urlOps = new Set<XReadOnlyOperationName>()
            opsByUrl.set(safeUrl, urlOps)
            orderedUrls.push(safeUrl)
          }
          for (const op of routeOps) urlOps.add(op)
        } catch {
          // Skip malformed URLs.
        }
      }
    }
  }

  return orderedUrls.map((url) => ({
    url,
    ops: Array.from(opsByUrl.get(url)!),
  }))
}

export function extractXWebRouteChunkUrls(
  dynamicSource: string,
  dynamicScriptUrl: string,
  webOrigin: string,
  targetOperations: readonly XReadOnlyOperationName[] = ALLOWED_READ_ONLY_OPERATIONS,
): string[] {
  return extractXWebRouteChunkTargets(
    dynamicSource,
    dynamicScriptUrl,
    webOrigin,
    targetOperations,
  ).map((target) => target.url)
}

function extractRelativeModuleImports(
  chunkSource: string,
  chunkUrl: string,
  webOrigin: string,
): string[] {
  const allowedOriginHost = new URL(webOrigin).hostname.toLowerCase()
  const urls: string[] = []
  const seen = new Set<string>()
  const importPattern = /from\s*["'`](\.\/[^"'`]+\.js)["'`]/g
  let match: RegExpExecArray | null
  while ((match = importPattern.exec(chunkSource)) !== null) {
    const rel = match[1]
    if (!rel || rel.includes("startup-")) continue
    try {
      const resolved = new URL(rel, chunkUrl).href
      const safeUrl = isAllowedPublicAssetUrl(resolved, allowedOriginHost)
      if (!safeUrl || seen.has(safeUrl)) continue
      seen.add(safeUrl)
      urls.push(safeUrl)
    } catch {
      // Skip malformed URLs.
    }
  }
  return urls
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
  private readonly wireOperationNames: Record<XReadOnlyOperationName, string>
  private readonly operationFormats: Record<XReadOnlyOperationName, XOperationWireFormat>
  private readonly providedVariablesByOp = new Map<XReadOnlyOperationName, string[]>()
  private readonly fieldTogglesByOp = new Map<XReadOnlyOperationName, string[]>()
  private readonly discoveredAtByOp = new Map<XReadOnlyOperationName, number>()
  private readonly lastDiscoveryAttemptByOp = new Map<XReadOnlyOperationName, number>()
  private lastFullDiscoveryAttemptAt = 0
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
    this.wireOperationNames = {
      ...DEFAULT_X_GRAPHQL_WIRE_OPERATION_NAMES,
    }
    this.operationFormats = {
      HomeLatestTimeline: "relay",
      HomeTimeline: "relay",
      Bookmarks: "relay",
      UserByScreenName: "relay",
      UserTweets: "relay",
      ListLatestTweetsTimeline: "relay",
      ListsManagementPageTimeline: "relay",
      TweetDetail: "relay",
      ArticleByTweetId: "relay",
    }
    for (const op of ALLOWED_READ_ONLY_OPERATIONS) {
      this.providedVariablesByOp.set(op, [...DEFAULT_X_OPERATION_PROVIDED_VARIABLES[op]])
    }
  }

  getStatus(accountId?: string | null): XAccountStatus {
    return this.sessionStore.getStatus(accountId)
  }

  getQueryId(operationName: XReadOnlyOperationName): string {
    return this.queryIds[operationName]
  }

  getWireOperationName(operationName: XReadOnlyOperationName): string {
    return this.wireOperationNames[operationName]
  }

  getFeatures(): Readonly<Record<string, boolean>> {
    return { ...this.features }
  }

  canPollSource(
    sourceUrl: string,
    trigger: XPollTrigger = "background",
  ): { allowed: boolean; reason?: string; nextAllowedAt?: number; remainingMs?: number } {
    const descriptor = parseXSourceUrl(sourceUrl)
    if (!descriptor) return { allowed: false, reason: "不支持的 X 内容源地址" }
    const accountId =
      descriptor.kind === "user" ? resolveXReadAccountId(this.sessionStore) : descriptor.accountId
    const status = this.sessionStore.getStatus(accountId)
    if (status.status === "disconnected") {
      return {
        allowed: false,
        reason:
          accountId != null
            ? `绑定的 X 账号（${accountId}）未连接，请重新登录该账号`
            : "尚未连接 X 账号",
      }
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

    const canonical = descriptor.canonicalUrl

    if (trigger === "background") {
      if (descriptor.kind === "for_you" && !this.allowBackgroundForYou) {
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

  private assertSessionReady(accountId?: string | null) {
    const status = this.sessionStore.getAccount(accountId)
    if (!status || status.status === "disconnected") {
      throw new XNotConnectedError(
        accountId == null ? undefined : `绑定的 X 账号（${accountId}）未连接，请重新登录该账号`,
      )
    }
    const prefix = accountId != null && status.userHandle ? `@${status.userHandle} ` : ""
    if (status.status === "expired") {
      throw new XAuthExpiredError(prefix + (status.lastError || "X 登录态已失效，请重新登录"))
    }
    if (status.status === "verification_required") {
      throw new XVerificationRequiredError(
        prefix +
          (status.lastError ||
            "X 账号需要人工安全验证，已暂停自动刷新，请重新登录或在 X 官网完成验证"),
      )
    }
    if (
      status.status === "rate_limited" &&
      status.rateLimitResetAt &&
      this.now() < status.rateLimitResetAt
    ) {
      const remainingMs = Math.max(1000, status.rateLimitResetAt - this.now())
      throw new XRateLimitedError(
        prefix +
          (status.lastError || `X 接口限流冷却中，请在 ${Math.ceil(remainingMs / 1000)} 秒后重试`),
        {
          statusCode: 429,
          retryAfterMs: remainingMs,
          resetAt: status.rateLimitResetAt,
        },
      )
    }

    const session = this.sessionStore.getSession(status.accountId)
    if (!session) throw new XNotConnectedError()
    return {
      authToken: session.authToken,
      ct0: session.ct0,
      accountId: session.accountId,
      userHandle: session.userHandle ?? null,
    }
  }

  private enforcePollGuard(
    sourceKey: string,
    trigger: XPollTrigger,
    accountId?: string | null,
  ): void {
    if (trigger !== "background") return

    if (parseXSourceUrl(sourceKey)?.kind === "for_you" && !this.allowBackgroundForYou) {
      throw new XPollThrottledError(
        "X For You 推荐流默认仅在手动刷新或打开时按需拉取，禁止后台轮询",
      )
    }

    const lastPollAt = this.lastBackgroundPollBySource.get(sourceKey)
    const sessionUpdatedAt = this.sessionStore.getStatus(accountId).updatedAt ?? 0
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

  /**
   * Narrowly scoped manual-only POST helper strictly limited to X's REST v1.1
   * `friendships/destroy.json` endpoint for single-account confirmed unfollow.
   * GraphQL timeline/query operations remain strictly read-only GET.
   */
  private async executeManualUnfollowPost(
    headers: Headers,
    body: URLSearchParams,
    options?: XRequestOptions,
  ): Promise<Response> {
    const url = `${this.webOrigin}/i/api/1.1/friendships/destroy.json`
    const fetchImpl = this.customFetch ?? getDefaultRuntimeFetch()
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs
    const { signal, cleanup } = combineAbortSignals(timeoutMs, options?.signal)

    try {
      return await fetchImpl(url, {
        method: "POST",
        headers,
        body: body.toString(),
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
    credentials: XSessionCredentials & { accountId: string },
    operationName?: string,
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
      .map((item) => {
        const msg = item.message?.trim()
        if (!msg) return null
        return item.path ? `${msg} (${item.path})` : msg
      })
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
        accountId: credentials.accountId,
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
        accountId: credentials.accountId,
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
        accountId: credentials.accountId,
        lastError: msg,
        secretsToRedact: credentials,
      })
      throw new XAuthExpiredError(msg, { statusCode: status, xErrorCodes })
    }

    const detail = xErrorSummary ? `HTTP ${status}: ${xErrorSummary}` : `HTTP ${status}`
    const redacted = redactXSecrets(detail, credentials)
    const safeSummary =
      redacted.length > MAX_ERROR_SUMMARY_LENGTH
        ? `${redacted.slice(0, MAX_ERROR_SUMMARY_LENGTH - 1)}…`
        : redacted
    const opPrefix = operationName ? ` [${operationName}]` : ""
    throw new XClientError("X_HTTP_ERROR", `X 请求失败${opPrefix}（${safeSummary}）`, {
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

  private applyDiscoveredOperations(
    discoveredMeta: Partial<Record<XReadOnlyOperationName, XDiscoveredOperationMeta>>,
    nowMs: number,
  ): Partial<Record<XReadOnlyOperationName, string>> {
    const discoveredIds: Partial<Record<XReadOnlyOperationName, string>> = {}

    for (const [op, meta] of Object.entries(discoveredMeta)) {
      if (!meta?.queryId || !isReadOnlyXOperation(op)) continue
      this.queryIds[op] = meta.queryId
      this.wireOperationNames[op] = meta.wireOperationName
      this.operationFormats[op] = meta.format
      this.discoveredAtByOp.set(op, nowMs)
      discoveredIds[op] = meta.queryId

      for (const flag of meta.featureSwitches) {
        if (!(flag in this.features)) {
          this.features[flag] = false
        }
      }
      if (meta.fieldToggles.length > 0) {
        this.fieldTogglesByOp.set(op, [...meta.fieldToggles])
      }
      if (meta.providedVariables.length > 0) {
        this.providedVariablesByOp.set(op, [...meta.providedVariables])
      }
    }

    return discoveredIds
  }

  private buildProvidedVariablesFor(
    operationName: XReadOnlyOperationName,
  ): Record<string, boolean> {
    const keys =
      this.providedVariablesByOp.get(operationName) ??
      DEFAULT_X_OPERATION_PROVIDED_VARIABLES[operationName]
    const result: Record<string, boolean> = {}
    for (const key of keys) {
      result[key] = defaultValueForProvidedVariable(key)
    }
    return result
  }

  private buildFieldTogglesFor(
    operationName: XReadOnlyOperationName,
    explicitToggles?: Record<string, boolean>,
  ): Record<string, boolean> | undefined {
    const discovered = this.fieldTogglesByOp.get(operationName)
    if (!explicitToggles && (!discovered || discovered.length === 0)) {
      return undefined
    }
    const merged: Record<string, boolean> = {}
    if (discovered) {
      for (const key of discovered) {
        merged[key] = key in DEFAULT_X_FIELD_TOGGLES ? DEFAULT_X_FIELD_TOGGLES[key]! : false
      }
    }
    if (explicitToggles) {
      Object.assign(merged, explicitToggles)
    }
    return merged
  }

  /**
   * Read-only discovery of current GraphQL queryIds, featureSwitches, fieldToggles,
   * and Relay providedVariables from X's public frontend JS bundles (supporting both
   * live `x-web` Vite/Relay ESM chunks and classic `responsive-web` webpack chunks).
   * Respects per-operation TTL and cooldown; never sends auth cookies to public static assets.
   */
  async discoverQueryIds(
    options?: {
      force?: boolean
      targetOperation?: XReadOnlyOperationName
      failingQueryId?: string
    } & XRequestOptions,
  ): Promise<Partial<Record<XReadOnlyOperationName, string>>> {
    const nowMs = this.now()
    const targetOp = options?.targetOperation

    if (targetOp) {
      const discoveredAt = this.discoveredAtByOp.get(targetOp) ?? 0
      const isFreshAndDifferent =
        discoveredAt > 0 &&
        nowMs - discoveredAt < this.queryIdCacheTtlMs &&
        (!options?.failingQueryId || this.queryIds[targetOp] !== options.failingQueryId)
      if (!options?.force && isFreshAndDifferent) {
        return { [targetOp]: this.queryIds[targetOp] }
      }

      const lastAttemptAt = this.lastDiscoveryAttemptByOp.get(targetOp) ?? 0
      if (
        !options?.force &&
        lastAttemptAt > 0 &&
        nowMs - lastAttemptAt < this.queryIdDiscoveryCooldownMs
      ) {
        return {}
      }
      this.lastDiscoveryAttemptByOp.set(targetOp, nowMs)
    } else {
      const allFresh = ALLOWED_READ_ONLY_OPERATIONS.every((op) => {
        const discoveredAt = this.discoveredAtByOp.get(op) ?? 0
        return discoveredAt > 0 && nowMs - discoveredAt < this.queryIdCacheTtlMs
      })
      if (!options?.force && allFresh) {
        return { ...this.queryIds }
      }
      if (
        !options?.force &&
        this.lastFullDiscoveryAttemptAt > 0 &&
        nowMs - this.lastFullDiscoveryAttemptAt < this.queryIdDiscoveryCooldownMs
      ) {
        return {}
      }
      this.lastFullDiscoveryAttemptAt = nowMs
    }

    const targetOps: XReadOnlyOperationName[] = targetOp
      ? [targetOp]
      : ALLOWED_READ_ONLY_OPERATIONS.filter((op) => {
          if (options?.force) return true
          const discoveredAt = this.discoveredAtByOp.get(op) ?? 0
          return discoveredAt === 0 || nowMs - discoveredAt >= this.queryIdCacheTtlMs
        })

    const missingOps = new Set<XReadOnlyOperationName>(targetOps)
    const userAgent =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    const publicHtmlHeaders = new Headers({
      Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      "User-Agent": userAgent,
    })
    const publicJsHeaders = new Headers({
      Accept: "application/javascript,*/*;q=0.8",
      "User-Agent": userAgent,
    })

    const pageResp = await this.executeReadOnlyGet(`${this.webOrigin}/`, publicHtmlHeaders, options)
    if (!pageResp.ok) {
      return {}
    }

    const html = await pageResp.text()
    const discoveredMeta: Partial<Record<XReadOnlyOperationName, XDiscoveredOperationMeta>> = {}
    const visitedUrls = new Set<string>()
    let fetchedChunks = 0

    const recordFromSource = (source: string) => {
      const extracted = extractOperationsFromBundle(source)
      for (const [op, meta] of Object.entries(extracted)) {
        if (!meta || !isReadOnlyXOperation(op)) continue
        discoveredMeta[op] = meta
        missingOps.delete(op)
      }
    }

    const fetchPublicScript = async (url: string): Promise<string | null> => {
      if (visitedUrls.has(url)) return null
      visitedUrls.add(url)
      const resp = await this.executeReadOnlyGet(url, publicJsHeaders, options)
      if (!resp.ok) return null
      return resp.text()
    }

    const { xWebEntryUrls, legacyMainUrls } = extractEntryScriptUrlsFromHtml(html, this.webOrigin)

    // Path A: Live x-web (Vite ESM + Relay) discovery
    for (const entryUrl of xWebEntryUrls) {
      if (missingOps.size === 0) break
      const entrySource = await fetchPublicScript(entryUrl)
      if (!entrySource) continue
      recordFromSource(entrySource)

      const { startupUrl, startupDynamicUrl } = extractXWebStartupUrls(
        entrySource,
        entryUrl,
        this.webOrigin,
      )

      if (startupUrl || startupDynamicUrl) {
        const [startupSource, dynamicSource] = await Promise.all([
          startupUrl && missingOps.size > 0 ? fetchPublicScript(startupUrl) : Promise.resolve(null),
          startupDynamicUrl && missingOps.size > 0
            ? fetchPublicScript(startupDynamicUrl)
            : Promise.resolve(null),
        ])
        if (startupSource) recordFromSource(startupSource)
        if (dynamicSource) recordFromSource(dynamicSource)

        if (dynamicSource && startupDynamicUrl && missingOps.size > 0) {
          const routeTargets = extractXWebRouteChunkTargets(
            dynamicSource,
            startupDynamicUrl,
            this.webOrigin,
            Array.from(missingOps),
          )

          const secondHopByUrl = new Map<string, Set<XReadOnlyOperationName>>()
          const secondHopUrls: string[] = []

          const runChunkBatch = async (
            items: XWebRouteChunkTarget[],
            collectSecondHop: boolean,
          ) => {
            let cursor = 0
            while (
              cursor < items.length &&
              missingOps.size > 0 &&
              fetchedChunks < MAX_DISCOVERY_CHUNK_URLS
            ) {
              const batch: XWebRouteChunkTarget[] = []
              while (
                cursor < items.length &&
                batch.length < DISCOVERY_FETCH_CONCURRENCY &&
                fetchedChunks + batch.length < MAX_DISCOVERY_CHUNK_URLS
              ) {
                const candidate = items[cursor++]!
                if (visitedUrls.has(candidate.url)) continue
                if (!candidate.ops.some((op) => missingOps.has(op))) continue
                batch.push(candidate)
              }
              if (batch.length === 0) break

              fetchedChunks += batch.length
              const sources = await Promise.all(
                batch.map(async (item) => ({
                  item,
                  source: await fetchPublicScript(item.url),
                })),
              )

              for (const { item, source } of sources) {
                if (!source) continue
                recordFromSource(source)
                if (!collectSecondHop) continue
                const stillMissingOps = item.ops.filter((op) => missingOps.has(op))
                if (stillMissingOps.length === 0) continue
                for (const subUrl of extractRelativeModuleImports(
                  source,
                  item.url,
                  this.webOrigin,
                )) {
                  if (visitedUrls.has(subUrl)) continue
                  let opsSet = secondHopByUrl.get(subUrl)
                  if (!opsSet) {
                    opsSet = new Set<XReadOnlyOperationName>()
                    secondHopByUrl.set(subUrl, opsSet)
                    secondHopUrls.push(subUrl)
                  }
                  for (const op of stillMissingOps) opsSet.add(op)
                }
              }
            }
          }

          await runChunkBatch(routeTargets, true)

          if (missingOps.size > 0 && secondHopUrls.length > 0) {
            const secondHopTargets: XWebRouteChunkTarget[] = secondHopUrls.map((url) => ({
              url,
              ops: Array.from(secondHopByUrl.get(url)!),
            }))
            await runChunkBatch(secondHopTargets, false)
          }
        }
      }
    }

    // Path B: Classic responsive-web webpack bundle & lazy chunk-map discovery
    if (missingOps.size > 0) {
      const webpackSources: string[] = [html]
      for (const mainUrl of legacyMainUrls) {
        if (missingOps.size === 0) break
        const mainSource = await fetchPublicScript(mainUrl)
        if (!mainSource) continue
        recordFromSource(mainSource)
        webpackSources.push(mainSource)
      }

      if (missingOps.size > 0) {
        const chunkUrls: string[] = []
        const seenChunkUrls = new Set<string>()
        for (const src of webpackSources) {
          for (const chunkUrl of extractWebpackChunkUrls(
            src,
            this.webOrigin,
            Array.from(missingOps),
          )) {
            if (visitedUrls.has(chunkUrl) || seenChunkUrls.has(chunkUrl)) continue
            seenChunkUrls.add(chunkUrl)
            chunkUrls.push(chunkUrl)
          }
        }

        for (const chunkUrl of chunkUrls) {
          if (missingOps.size === 0 || fetchedChunks >= MAX_DISCOVERY_CHUNK_URLS) break
          const chunkSource = await fetchPublicScript(chunkUrl)
          if (!chunkSource) continue
          fetchedChunks += 1
          recordFromSource(chunkSource)
        }
      }
    }

    return this.applyDiscoveredOperations(discoveredMeta, nowMs)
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
    const credentials = this.assertSessionReady(options?.accountId)

    const sendOnce = async (
      queryId: string,
      wireOperationName: string,
      format: XOperationWireFormat,
    ) => {
      const params = new URLSearchParams()
      const requestVariables =
        format === "relay"
          ? { ...this.buildProvidedVariablesFor(operationName), ...variables }
          : variables
      params.set("variables", JSON.stringify(requestVariables))

      const featuresToSend = options?.features ?? (format === "legacy" ? this.features : undefined)
      if (featuresToSend && Object.keys(featuresToSend).length > 0) {
        params.set("features", JSON.stringify(featuresToSend))
      }

      const fieldToggles = this.buildFieldTogglesFor(operationName, options?.fieldToggles)
      if (
        fieldToggles &&
        Object.keys(fieldToggles).length > 0 &&
        (format === "legacy" || options?.fieldToggles)
      ) {
        params.set("fieldToggles", JSON.stringify(fieldToggles))
      }

      const url = `${this.baseUrl}/${encodeURIComponent(queryId)}/${encodeURIComponent(wireOperationName)}?${params.toString()}`
      const headers = this.buildAuthenticatedHeaders(credentials)
      return this.executeReadOnlyGet(url, headers, options)
    }

    let queryId = this.queryIds[operationName]
    let wireName = this.wireOperationNames[operationName]
    let format = this.operationFormats[operationName]
    let response = await sendOnce(queryId, wireName, format)

    // If X rotated the GraphQL queryId hash (HTTP 404), attempt targeted read-only asset discovery.
    if (response.status === 404) {
      const discovered = await this.discoverQueryIds({
        ...options,
        targetOperation: operationName,
        failingQueryId: queryId,
      })
      const nextQueryId = discovered[operationName]
      const nextWireName = this.wireOperationNames[operationName]
      const nextFormat = this.operationFormats[operationName]
      if (nextQueryId && (nextQueryId !== queryId || nextWireName !== wireName)) {
        queryId = nextQueryId
        wireName = nextWireName
        format = nextFormat
        response = await sendOnce(queryId, wireName, format)
      }

      // Compatibility fallback when an endpoint/mock serves the canonical legacy operation name
      // (e.g. `Bookmarks` / `ListsManagementPageTimeline`) instead of x-web's Relay wire alias.
      if (response.status === 404 && wireName !== operationName) {
        response = await sendOnce(queryId, operationName, "legacy")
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
      this.classifyAndPauseOnErrorResponse(
        response,
        bodyText,
        parsedBody,
        credentials,
        operationName,
      )
    }

    if (parsedBody === null) {
      if (this.isNonJsonChallengeOrLogin(response, bodyText)) {
        this.classifyAndPauseOnErrorResponse(response, bodyText, null, credentials, operationName)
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
        this.classifyAndPauseOnErrorResponse(
          response,
          bodyText,
          parsedBody,
          credentials,
          operationName,
        )
      }
    }

    return parsedBody
  }

  async fetchFollowingTimeline(options: XTimelineFetchOptions = {}): Promise<XTimelinePage> {
    this.assertSessionReady(options.accountId)
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(buildXFollowingSourceUrl(options.accountId), trigger, options.accountId)

    const variables: Record<string, unknown> = {
      count: options.count ?? 40,
      enableRanking: false,
      includePromotedContent: false,
      latestControlAvailable: true,
      requestContext: "launch",
    }
    if (options.cursor) variables.cursor = options.cursor

    const payload = await this.requestGraphQL("HomeLatestTimeline", variables, options)
    return parseTimelineResponse(payload, this.now())
  }

  async fetchForYouTimeline(options: XTimelineFetchOptions = {}): Promise<XTimelinePage> {
    this.assertSessionReady(options.accountId)
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(buildXForYouSourceUrl(options.accountId), trigger, options.accountId)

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
    this.assertSessionReady(options.accountId)
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(buildXBookmarksSourceUrl(options.accountId), trigger, options.accountId)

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
        screenName: normalized,
        withIdentity: true,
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

    const { accountId } = this.assertSessionReady(
      options.accountId ?? resolveXReadAccountId(this.sessionStore),
    )
    options = { ...options, accountId }
    const sourceKey = normalizedHandle
      ? (buildXUserSourceUrl(normalizedHandle) ?? `x://user/${normalizedHandle}`)
      : `x://user/${trimmed}`
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(sourceKey, trigger, accountId)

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
      ...(normalizedHandle ? { screenName: normalizedHandle } : {}),
      userId,
      count: options.count ?? 40,
      sortByMostLiked: false,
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
    const sourceUrl = buildXListSourceUrl(listId, options.accountId)
    if (!sourceUrl) {
      throw new XClientError("X_INVALID_SOURCE", `无效的 X List ID：${listId}`)
    }

    this.assertSessionReady(options.accountId)
    const trigger = options.trigger ?? "manual"
    this.enforcePollGuard(sourceUrl, trigger, options.accountId)

    const variables: Record<string, unknown> = {
      listId: listId.trim(),
      count: options.count ?? 40,
    }
    if (options.cursor) variables.cursor = options.cursor

    const payload = await this.requestGraphQL("ListLatestTweetsTimeline", variables, options)
    return parseTimelineResponse(payload, this.now())
  }

  async fetchCurrentUserProfile(options: XRequestOptions = {}): Promise<XUserProfile> {
    const credentials = this.assertSessionReady(options?.accountId)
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
    const cleanedHandle = typeof screenName === "string" ? screenName.trim().replace(/^@+/, "") : ""
    if (!cleanedHandle) {
      throw new XClientError("X_PARSE_ERROR", "无法读取当前 X 账号信息")
    }

    const partialReconciled = this.sessionStore.reconcileAccountProfile(credentials.accountId, {
      ...(credentials.userId ? { userId: credentials.userId } : {}),
      userHandle: cleanedHandle,
    })
    const effectiveAccountId = partialReconciled?.accountId ?? credentials.accountId

    try {
      const profile = await this.fetchUserByScreenName(cleanedHandle, {
        ...options,
        accountId: effectiveAccountId,
      })
      this.sessionStore.reconcileAccountProfile(effectiveAccountId, {
        userId: profile.id,
        userHandle: profile.handle,
        userName: profile.name,
        userAvatar: profile.avatarUrl,
      })
      return profile
    } catch (error) {
      if (
        error instanceof XAuthExpiredError ||
        error instanceof XVerificationRequiredError ||
        error instanceof XRateLimitedError ||
        !credentials.userId
      ) {
        throw error
      }
      return {
        id: credentials.userId,
        handle: cleanedHandle,
        name: credentials.userName || cleanedHandle,
        avatarUrl: credentials.userAvatar ?? null,
        bio: null,
        followersCount: null,
        followingCount: null,
        verified: false,
      }
    }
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
      withFocalTweet: !options.cursor,
      withRuxInjections: false,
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

  async fetchArticleByTweetId(
    tweetIdOrUrl: string,
    options: XRequestOptions = {},
  ): Promise<XArticleTweetDetail | null> {
    const trimmed = tweetIdOrUrl.trim()
    const tweetId = /^\d{1,32}$/.test(trimmed) ? trimmed : parseXTweetUrl(trimmed)?.tweetId
    if (!tweetId) {
      throw new XClientError("X_INVALID_SOURCE", `无效的推文 ID 或链接：${tweetIdOrUrl}`)
    }

    const payload = await this.requestGraphQL("ArticleByTweetId", { restId: tweetId }, options)
    return parseArticleByTweetIdResponse(payload, tweetId)
  }

  /**
   * Manual-only, single-target write action to unfollow one X user via REST v1.1
   * `POST /i/api/1.1/friendships/destroy.json`.
   * Never invoked by background sync/pollers; GraphQL queries remain strictly read-only.
   */
  async unfollowUser(
    target: XUnfollowUserInput,
    options: XRequestOptions = {},
  ): Promise<XUnfollowResult> {
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      throw new XClientError("X_INVALID_SOURCE", "请指定单个要取消关注的 X 用户")
    }
    if (
      (target.userId !== undefined && typeof target.userId !== "string") ||
      (target.screenName !== undefined && typeof target.screenName !== "string")
    ) {
      throw new XClientError("X_INVALID_SOURCE", "请指定单个要取消关注的 X 用户")
    }

    const rawUserId = target.userId?.trim() ?? ""
    const rawScreenName = target.screenName?.trim() ?? ""

    if (rawUserId && !/^\d{1,32}$/.test(rawUserId)) {
      throw new XClientError("X_INVALID_SOURCE", `无效的 X 用户 ID：${rawUserId}`)
    }
    const normalizedScreenName = rawScreenName ? normalizeXHandle(rawScreenName) : null
    if (rawScreenName && !normalizedScreenName) {
      throw new XClientError("X_INVALID_SOURCE", `无效的 X 用户名：${rawScreenName}`)
    }
    if (!rawUserId && !normalizedScreenName) {
      throw new XClientError("X_INVALID_SOURCE", "请提供有效的 X 用户名或用户 ID")
    }

    const credentials = this.assertSessionReady(options.accountId ?? target.accountId)
    const headers = this.buildAuthenticatedHeaders(credentials)
    headers.set("Origin", this.webOrigin)
    headers.set("Content-Type", "application/x-www-form-urlencoded")

    const body = new URLSearchParams()
    if (rawUserId) {
      body.set("user_id", rawUserId)
    } else if (normalizedScreenName) {
      body.set("screen_name", normalizedScreenName)
    }

    const response = await this.executeManualUnfollowPost(headers, body, options)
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
      this.classifyAndPauseOnErrorResponse(
        response,
        bodyText,
        parsedBody,
        credentials,
        "friendships/destroy",
      )
    }

    if (parsedBody === null || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      if (this.isNonJsonChallengeOrLogin(response, bodyText)) {
        this.classifyAndPauseOnErrorResponse(
          response,
          bodyText,
          null,
          credentials,
          "friendships/destroy",
        )
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
      if (contentType.includes("text/html") || /^\s*<(?:!doctype|html)\b/i.test(bodyText)) {
        const msg = "X 账号触发安全验证或风控拦截，已暂停自动刷新，请前往 X 官网完成验证后重新登录"
        this.sessionStore.markStatus("verification_required", {
          accountId: credentials.accountId,
          lastError: msg,
          secretsToRedact: credentials,
        })
        throw new XVerificationRequiredError(msg, { statusCode: response.status })
      }
      throw new XClientError("X_PARSE_ERROR", "X 返回了非 JSON 响应")
    }

    const userObj = parsedBody as Record<string, unknown>
    const errors = extractGraphQLErrors(parsedBody)
    if (errors.length > 0 && !userObj.id_str && !userObj.screen_name) {
      this.classifyAndPauseOnErrorResponse(
        response,
        bodyText,
        parsedBody,
        credentials,
        "friendships/destroy",
      )
    }

    const userId =
      (typeof userObj.id_str === "string" && userObj.id_str.trim()) ||
      (typeof userObj.id === "number" && Number.isFinite(userObj.id) ? String(userObj.id) : "") ||
      rawUserId
    const screenName =
      (typeof userObj.screen_name === "string" && userObj.screen_name.trim()) ||
      normalizedScreenName ||
      ""
    const name = (typeof userObj.name === "string" && userObj.name.trim()) || screenName

    if (!userId && !screenName) {
      throw new XClientError("X_PARSE_ERROR", "X 取消关注响应缺少用户信息")
    }

    return {
      ok: true,
      userId,
      screenName,
      name,
      alreadyUnfollowed: false,
    }
  }

  async fetchSource(
    sourceUrl: string,
    options: XTimelineFetchOptions = {},
  ): Promise<XTimelinePage> {
    const descriptor = parseXSourceUrl(sourceUrl)
    if (!descriptor) {
      throw new XClientError("X_INVALID_SOURCE", `不支持的 X 内容源地址：${sourceUrl}`)
    }

    if (descriptor.kind !== "user") options = { ...options, accountId: descriptor.accountId }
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
