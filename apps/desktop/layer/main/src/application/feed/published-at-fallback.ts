import type {
  EntryPageDateCorrectionReason,
  EntryPageDateMeta,
  ExtraModel,
} from "@suhui/database/schemas/types"
import { EntryService } from "@suhui/database/services/entry"
import type { ArticleDatePrecision, ExtractedArticleDates } from "@suhui/readability"
import { extractArticleDates } from "@suhui/readability"
import { and, eq, isNull } from "drizzle-orm"

import { isPrivateNetworkHost } from "~/ipc/services/feed-discovery"
import { DBManager } from "~/manager/db"
import { getMainRuntime } from "~/runtime/registry"

export const MIN_PLAUSIBLE_PUBLISHED_AT_MS = Date.UTC(1990, 0, 1)
export const MAX_FUTURE_PUBLISHED_AT_TOLERANCE_MS = 24 * 60 * 60 * 1000
export const MODIFIED_TIME_MATCH_TOLERANCE_MS = 2 * 60 * 60 * 1000
export const MODIFIED_TIME_MIN_EARLIER_MS = 6 * 60 * 60 * 1000
export const GENERAL_PAGE_DATE_MIN_EARLIER_MS = 48 * 60 * 60 * 1000

export const CLUSTER_WINDOW_MS = 60 * 1000
export const CLUSTER_MIN_ITEMS = 3
export const CLUSTER_SAMPLE_COUNT = 2
export const SIGNAL_D_FORWARD_JUMP_MS = 48 * 60 * 60 * 1000

export const MAX_PROBE_ITEMS_PER_REFRESH = 25
export const PROBE_CONCURRENCY = 4
export const PROBE_REQUEST_TIMEOUT_MS = 4_000
export const PROBE_MAX_BUDGET_MS = 8_000
export const PROBE_REFRESH_DEADLINE_MS = 20_000
export const PROBE_MAX_REDIRECTS = 3
export const PROBE_MAX_HTML_BYTES = 256 * 1024

export type PageDateInput = {
  publishedAt: number | null
  modifiedAt: number | null
  precision?: ArticleDatePrecision | null
  modifiedPrecision?: ArticleDatePrecision | null
}

export type PublishedAtCorrection = {
  publishedAt: number
  reason: EntryPageDateCorrectionReason
}

const normalizeComparableHost = (rawUrl: string | null | undefined): string | null => {
  if (!rawUrl) return null
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.hostname.toLowerCase().replace(/^www\./, "")
  } catch {
    return null
  }
}

/**
 * External link-blogs and aggregators (e.g. HN, Reddit, linked-list blogs) link
 * to third-party articles whose original date can be years older than the share
 * date. Restrict uncorroborated backdating and refresh probing to articles hosted
 * on the feed's own site.
 */
export const isSameSiteArticleUrl = ({
  articleUrl,
  feedSiteUrl,
  feedUrl,
}: {
  articleUrl?: string | null
  feedSiteUrl?: string | null
  feedUrl?: string | null
}): boolean => {
  const articleHost = normalizeComparableHost(articleUrl)
  if (!articleHost) return false

  const feedSiteHost = normalizeComparableHost(feedSiteUrl)
  if (feedSiteHost && articleHost === feedSiteHost) return true

  const feedHost = normalizeComparableHost(feedUrl)
  if (feedHost && articleHost === feedHost) return true

  return false
}

const isValidPlausibleTimestamp = (value: unknown, now: number): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= MIN_PLAUSIBLE_PUBLISHED_AT_MS &&
  value <= now + MAX_FUTURE_PUBLISHED_AT_TOLERANCE_MS

export const resolveCorrectedPublishedAt = ({
  rssPublishedAt,
  pageDate,
  sameSite,
  now = Date.now(),
}: {
  rssPublishedAt: number
  pageDate: PageDateInput | null | undefined
  sameSite: boolean
  now?: number
}): PublishedAtCorrection | null => {
  if (!pageDate || !isValidPlausibleTimestamp(pageDate.publishedAt, now)) return null
  const pagePublishedAt = pageDate.publishedAt

  // Missing RSS publish date: fill only for same-site articles.
  if (!Number.isFinite(rssPublishedAt) || rssPublishedAt <= 0) {
    if (!sameSite) return null
    return { publishedAt: pagePublishedAt, reason: "missing-rss-date" }
  }

  // Never move a valid RSS publish date forward (protects against broken page
  // templates emitting build/render timestamps in article:published_time).
  if (pagePublishedAt >= rssPublishedAt) return null

  // Strongest corroboration: page modified_time matches RSS pubDate, and page
  // published_time is materially earlier (requires timezone-aware timestamps).
  if (
    pageDate.precision === "timestamp" &&
    pageDate.modifiedPrecision === "timestamp" &&
    isValidPlausibleTimestamp(pageDate.modifiedAt, now) &&
    Math.abs(rssPublishedAt - pageDate.modifiedAt) <= MODIFIED_TIME_MATCH_TOLERANCE_MS &&
    rssPublishedAt - pagePublishedAt >= MODIFIED_TIME_MIN_EARLIER_MS
  ) {
    return { publishedAt: pagePublishedAt, reason: "rss-matches-modified-time" }
  }

  // General fallback for same-site articles: 48h strictly dominates timezone
  // offsets (-12..+14h) and date-only UTC midnight rounding.
  if (sameSite && rssPublishedAt - pagePublishedAt >= GENERAL_PAGE_DATE_MIN_EARLIER_MS) {
    return { publishedAt: pagePublishedAt, reason: "page-published-much-earlier" }
  }

  return null
}

export const mergeEntryPageDateExtra = ({
  existingExtra,
  incoming,
  rssPublishedAt,
  sameSite,
  now = Date.now(),
}: {
  existingExtra?: ExtraModel | null
  incoming: PageDateInput & { source: "readability" | "probe" }
  rssPublishedAt: number
  sameSite: boolean
  now?: number
}): {
  extra: ExtraModel
  correction: PublishedAtCorrection | null
} => {
  const prev = existingExtra?.pageDate
  // Full Readability HTML supersedes a bounded head probe; a later probe never
  // downgrades dates already extracted by full Readability.
  const keepExistingReadability =
    incoming.source === "probe" && prev?.source === "readability" && prev.publishedAt !== null

  const effective: PageDateInput = keepExistingReadability
    ? {
        publishedAt: prev.publishedAt,
        modifiedAt: prev.modifiedAt,
        precision: prev.precision ?? null,
        modifiedPrecision: prev.modifiedPrecision ?? null,
      }
    : {
        publishedAt: incoming.publishedAt,
        modifiedAt: incoming.modifiedAt,
        precision: incoming.precision ?? null,
        modifiedPrecision: incoming.modifiedPrecision ?? null,
      }

  const correction = resolveCorrectedPublishedAt({
    rssPublishedAt,
    pageDate: effective,
    sameSite,
    now,
  })

  // If the entry was already corrected earlier (so DB publishedAt already equals
  // the page's publishedAt), preserve the corrected flag across a later
  // readability re-fetch so refresh conflict guards keep protecting it.
  const preserveAlreadyCorrected =
    !correction &&
    Boolean(prev?.corrected) &&
    effective.publishedAt !== null &&
    Number.isFinite(rssPublishedAt) &&
    rssPublishedAt > 0 &&
    Math.abs(rssPublishedAt - effective.publishedAt) <= MODIFIED_TIME_MIN_EARLIER_MS

  const effectiveCorrected = Boolean(correction) || preserveAlreadyCorrected
  const effectiveReason =
    correction?.reason ?? (preserveAlreadyCorrected ? prev?.reason : undefined)

  const pageDate: EntryPageDateMeta = {
    publishedAt: effective.publishedAt,
    modifiedAt: effective.modifiedAt,
    ...(effective.precision ? { precision: effective.precision } : {}),
    ...(effective.modifiedPrecision ? { modifiedPrecision: effective.modifiedPrecision } : {}),
    source: keepExistingReadability ? "readability" : incoming.source,
    checkedAt: now,
    corrected: effectiveCorrected,
    ...(effectiveReason ? { reason: effectiveReason } : {}),
  }

  return {
    extra: {
      ...(existingExtra ?? {}),
      pageDate,
    },
    correction,
  }
}

/**
 * Shared refresh-time publishedAt merge helper used by both manual (DbService)
 * and background/server (FeedRefreshService) refresh paths.
 */
export const resolveRefreshEntryPublishedAt = ({
  existingPublishedAt,
  existingExtra,
  incomingRssPublishedAt,
  sameSite,
  now = Date.now(),
}: {
  existingPublishedAt?: number | null
  existingExtra?: ExtraModel | null
  incomingRssPublishedAt: number
  sameSite: boolean
  now?: number
}): {
  publishedAt: number
  promotedCorrectionExtra?: ExtraModel
} => {
  const pageDate = existingExtra?.pageDate
  if (!pageDate) {
    return { publishedAt: incomingRssPublishedAt }
  }

  const correction = resolveCorrectedPublishedAt({
    rssPublishedAt: incomingRssPublishedAt,
    pageDate,
    sameSite,
    now,
  })
  if (correction) {
    // If this entry previously had pageDate recorded with corrected=false (e.g.
    // RSS originally matched publish time, then a later edit bumped pubDate),
    // promote corrected=true so future SQL conflict guards protect it too.
    const promotedCorrectionExtra =
      !pageDate.corrected || pageDate.reason !== correction.reason
        ? {
            ...(existingExtra ?? {}),
            pageDate: {
              ...pageDate,
              corrected: true,
              reason: correction.reason,
            },
          }
        : undefined
    return {
      publishedAt: correction.publishedAt,
      promotedCorrectionExtra,
    }
  }

  if (
    pageDate.corrected &&
    typeof existingPublishedAt === "number" &&
    existingPublishedAt > 0 &&
    (incomingRssPublishedAt <= 0 ||
      incomingRssPublishedAt > existingPublishedAt + MODIFIED_TIME_MIN_EARLIER_MS)
  ) {
    return { publishedAt: existingPublishedAt }
  }

  return { publishedAt: incomingRssPublishedAt }
}

/**
 * Detects Signal B strictly on raw incoming RSS timestamps: >= 3 distinct
 * non-round-hour entries within a 60-second sliding window.
 */
export const findSuspiciousTimestampClusterIds = (
  items: Array<{ id: string; rssPublishedAt: number }>,
): Set<string> => {
  const eligible = items
    .filter((item) => item.rssPublishedAt > 0 && item.rssPublishedAt % 3_600_000 !== 0)
    .sort((left, right) => left.rssPublishedAt - right.rssPublishedAt)

  const clustered = new Set<string>()
  let right = 0
  for (let left = 0; left < eligible.length; left += 1) {
    while (
      right < eligible.length &&
      eligible[right]!.rssPublishedAt - eligible[left]!.rssPublishedAt <= CLUSTER_WINDOW_MS
    ) {
      right += 1
    }
    if (right - left >= CLUSTER_MIN_ITEMS) {
      for (let index = left; index < right; index += 1) {
        clustered.add(eligible[index]!.id)
      }
    }
  }

  return clustered
}

const isClusterAlreadyNegativelySampled = (
  clusterIds: Set<string>,
  existingById: Map<string, { extra?: ExtraModel | null }>,
) => {
  let negativeCount = 0
  for (const id of clusterIds) {
    const pageDate = existingById.get(id)?.extra?.pageDate
    if (pageDate && !pageDate.corrected) {
      negativeCount += 1
      if (negativeCount >= CLUSTER_SAMPLE_COUNT) return true
    }
  }
  return false
}

const isSafeProbeUrl = (rawUrl: string): URL | null => {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    if (parsed.username || parsed.password) return null
    // Reject single-label intranet hostnames (e.g. http://router/) alongside private ranges.
    if (!parsed.hostname.includes(".")) return null
    if (isPrivateNetworkHost(parsed.hostname)) return null
    parsed.hash = ""
    return parsed
  } catch {
    return null
  }
}

const isHtmlContentType = (contentType: string | null) => {
  if (!contentType) return true
  return /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)
}

const readBoundedHtmlForDates = async (response: Response): Promise<ExtractedArticleDates> => {
  const body = response.body
  if (!body) {
    const text = (await response.text()).slice(0, PROBE_MAX_HTML_BYTES)
    return extractArticleDates(text)
  }

  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: false })
  let receivedBytes = 0
  let html = ""
  let checkedHead = false

  try {
    while (receivedBytes < PROBE_MAX_HTML_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue

      const remaining = PROBE_MAX_HTML_BYTES - receivedBytes
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value
      receivedBytes += chunk.byteLength
      html += decoder.decode(chunk, { stream: true })

      if (!checkedHead && /<\/head>/i.test(html)) {
        checkedHead = true
        const headDates = extractArticleDates(html)
        if (headDates.published) {
          return headDates
        }
      }
    }
    html += decoder.decode()
    return extractArticleDates(html)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

/**
 * Fetches structured article dates from an HTML page with strict SSRF, redirect,
 * timeout, content-type, and byte-size bounds. Returns `null` on transport/HTTP
 * failure (so transient errors are not cached as "no date on page").
 */
export const fetchArticlePageDates = async (
  rawUrl: string,
  {
    timeoutMs = PROBE_REQUEST_TIMEOUT_MS,
    signal,
    fetchFeed = (url, init) => getMainRuntime().fetchFeed(url, init),
  }: {
    timeoutMs?: number
    signal?: AbortSignal
    fetchFeed?: (url: string, init: RequestInit & { direct?: boolean }) => Promise<Response>
  } = {},
): Promise<ExtractedArticleDates | null> => {
  const initialUrl = isSafeProbeUrl(rawUrl)
  if (!initialUrl || signal?.aborted) return null

  const controller = new AbortController()
  const onParentAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener("abort", onParentAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error("Probe timed out")), timeoutMs)

  try {
    let currentUrl = initialUrl
    const visited = new Set<string>()

    for (let hop = 0; hop <= PROBE_MAX_REDIRECTS; hop += 1) {
      if (visited.has(currentUrl.href)) return null
      visited.add(currentUrl.href)

      const response = await fetchFeed(currentUrl.href, {
        headers: {
          "User-Agent": "Suhui-RSS-Reader/1.0",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        },
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
      })

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location")
        await response.body?.cancel().catch(() => {})
        if (!location) return null
        let resolved: string
        try {
          resolved = new URL(location, currentUrl).href
        } catch {
          return null
        }
        const safeNext = isSafeProbeUrl(resolved)
        if (!safeNext) return null
        currentUrl = safeNext
        continue
      }

      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => {})
        // Treat permanent client errors (e.g. 404/410/403) as terminal "no date"
        // so dead links do not starve newer/older entries on every refresh;
        // keep 408/429/5xx transient.
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408 &&
          response.status !== 429
        ) {
          return { published: null, modified: null }
        }
        return null
      }

      if (!isHtmlContentType(response.headers.get("content-type"))) {
        await response.body?.cancel().catch(() => {})
        return { published: null, modified: null }
      }

      return await readBoundedHtmlForDates(response)
    }

    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onParentAbort)
  }
}

export const computeProbeBudgetMs = (refreshStartedAt: number, now = Date.now()) => {
  const elapsed = Math.max(0, now - refreshStartedAt)
  return Math.min(PROBE_MAX_BUDGET_MS, Math.max(0, PROBE_REFRESH_DEADLINE_MS - elapsed))
}

export type ReconcileFeedEntryInput = {
  id: string
  url: string | null
  rssPublishedAt: number
}

export type ReconcileExistingEntryInput = {
  id: string
  publishedAt: number
  extra?: ExtraModel | null
}

export const reconcileFeedPublishedAtDates = async ({
  feed,
  entries,
  existingById,
  budgetMs,
  now = Date.now(),
  maxItems = MAX_PROBE_ITEMS_PER_REFRESH,
  concurrency = PROBE_CONCURRENCY,
  fetchPageDates = (url, options) => fetchArticlePageDates(url, options),
  readLatestExtra,
  patchEntry,
}: {
  feed: { url: string; siteUrl?: string | null }
  entries: ReconcileFeedEntryInput[]
  existingById: Map<string, ReconcileExistingEntryInput>
  budgetMs: number
  now?: number
  maxItems?: number
  concurrency?: number
  fetchPageDates?: (
    url: string,
    options: { timeoutMs: number; signal: AbortSignal },
  ) => Promise<ExtractedArticleDates | null>
  readLatestExtra?: (id: string) => Promise<ExtraModel | null | undefined>
  patchEntry: (patch: { id: string; extra: ExtraModel; publishedAt?: number }) => Promise<void>
}): Promise<{ probed: number; corrected: number; correctedById: Map<string, number> }> => {
  const correctedById = new Map<string, number>()
  if (budgetMs < 1_000 || entries.length === 0 || feed.url.startsWith("sitescrape:")) {
    return { probed: 0, corrected: 0, correctedById }
  }

  const sameSiteEntries = entries.filter(
    (entry) =>
      entry.url &&
      isSafeProbeUrl(entry.url) !== null &&
      isSameSiteArticleUrl({
        articleUrl: entry.url,
        feedSiteUrl: feed.siteUrl,
        feedUrl: feed.url,
      }),
  )
  if (sameSiteEntries.length === 0) {
    return { probed: 0, corrected: 0, correctedById }
  }

  const uncheckedByNewest = [...sameSiteEntries]
    .filter((entry) => !existingById.get(entry.id)?.extra?.pageDate)
    .sort((left, right) => right.rssPublishedAt - left.rssPublishedAt)
  if (uncheckedByNewest.length === 0) {
    return { probed: 0, corrected: 0, correctedById }
  }

  // Signal A: feed already has a confirmed modified-time / earlier-page correction.
  let feedConfirmedModifiedTime = false
  for (const existing of existingById.values()) {
    const pageDate = existing.extra?.pageDate
    if (pageDate?.corrected && pageDate.reason !== "missing-rss-date") {
      feedConfirmedModifiedTime = true
      break
    }
  }

  // Signal B: >= 3 non-round-hour incoming RSS timestamps within 60s, not yet
  // disproven by negative samples in that same cluster.
  const clusterIds = findSuspiciousTimestampClusterIds(sameSiteEntries)
  const signalBActive =
    clusterIds.size >= CLUSTER_MIN_ITEMS &&
    !isClusterAlreadyNegativelySampled(clusterIds, existingById)

  // Signal D: unprobed existing entry jumped forward by >= 48h.
  const signalDJumpEntries = uncheckedByNewest.filter((entry) => {
    const existing = existingById.get(entry.id)
    return (
      existing !== undefined &&
      existing.publishedAt > 0 &&
      entry.rssPublishedAt >= existing.publishedAt + SIGNAL_D_FORWARD_JUMP_MS
    )
  })

  if (!feedConfirmedModifiedTime && !signalBActive && signalDJumpEntries.length === 0) {
    return { probed: 0, corrected: 0, correctedById }
  }

  const budgetController = new AbortController()
  const deadline = Date.now() + budgetMs
  const budgetTimer = setTimeout(
    () => budgetController.abort(new Error("Feed probe budget exhausted")),
    budgetMs,
  )

  let probed = 0
  let corrected = 0
  const visitedIds = new Set<string>()

  const probeBatch = async (batch: ReconcileFeedEntryInput[]) => {
    let confirmedModifiedTimeInBatch = false
    const targets = batch.filter((item) => {
      if (visitedIds.has(item.id)) return false
      visitedIds.add(item.id)
      return true
    })
    let cursor = 0

    const worker = async () => {
      while (cursor < targets.length) {
        if (budgetController.signal.aborted) return
        const remainingMs = deadline - Date.now()
        if (remainingMs < 300) return

        const entry = targets[cursor++]!
        if (!entry.url) continue

        const dates = await fetchPageDates(entry.url, {
          timeoutMs: Math.min(PROBE_REQUEST_TIMEOUT_MS, remainingMs),
          signal: budgetController.signal,
        })
        if (!dates) continue

        probed += 1
        const existing = existingById.get(entry.id)
        const latestExtra = readLatestExtra
          ? await readLatestExtra(entry.id).catch(() => existing?.extra ?? null)
          : (existing?.extra ?? null)
        const { extra, correction } = mergeEntryPageDateExtra({
          existingExtra: latestExtra ?? null,
          incoming: {
            publishedAt: dates.published?.timestamp ?? null,
            modifiedAt: dates.modified?.timestamp ?? null,
            precision: dates.published?.precision ?? null,
            modifiedPrecision: dates.modified?.precision ?? null,
            source: "probe",
          },
          rssPublishedAt: entry.rssPublishedAt,
          sameSite: true,
          now,
        })

        try {
          await patchEntry({
            id: entry.id,
            extra,
            ...(correction ? { publishedAt: correction.publishedAt } : {}),
          })
          if (correction) {
            corrected += 1
            correctedById.set(entry.id, correction.publishedAt)
            if (correction.reason !== "missing-rss-date") {
              confirmedModifiedTimeInBatch = true
            }
          }
        } catch {
          // Best-effort safeguard: never fail the feed refresh.
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()))
    return confirmedModifiedTimeInBatch
  }

  try {
    if (feedConfirmedModifiedTime) {
      await probeBatch(uncheckedByNewest.slice(0, maxItems))
    } else {
      // Stage 1: probe jumping entries and up to 2 samples from the cluster.
      const clusterSamples = signalBActive
        ? uncheckedByNewest
            .filter((entry) => clusterIds.has(entry.id))
            .slice(0, CLUSTER_SAMPLE_COUNT)
        : []
      const stage1Map = new Map<string, ReconcileFeedEntryInput>()
      for (const item of [...signalDJumpEntries.slice(0, 4), ...clusterSamples]) {
        stage1Map.set(item.id, item)
      }
      const confirmed = await probeBatch(Array.from(stage1Map.values()).slice(0, maxItems))

      // Stage 2: only expand across the rest of the feed if Stage 1 confirmed drift.
      if (confirmed && !budgetController.signal.aborted && visitedIds.size < maxItems) {
        const remainingSlots = maxItems - visitedIds.size
        const stage2Targets = uncheckedByNewest
          .filter((entry) => !visitedIds.has(entry.id))
          .slice(0, remainingSlots)
        if (stage2Targets.length > 0) {
          await probeBatch(stage2Targets)
        }
      }
    }
  } finally {
    clearTimeout(budgetTimer)
  }

  return { probed, corrected, correctedById }
}

export const applyFeedPublishedAtFallbackAfterUpsert = async ({
  feed,
  entries,
  existingById,
  promotedExtraPatches = [],
  refreshStartedAt,
  maxBudgetMs = PROBE_MAX_BUDGET_MS,
}: {
  feed: { url: string; siteUrl?: string | null }
  entries: ReconcileFeedEntryInput[]
  existingById: Map<string, ReconcileExistingEntryInput>
  promotedExtraPatches?: Array<{ id: string; extra: ExtraModel }>
  refreshStartedAt: number
  maxBudgetMs?: number
}) => {
  try {
    const db = DBManager.getDB()
    const readLatestExtra = async (id: string) => {
      const row = await db.query.entriesTable.findFirst({
        where: (entriesTable) => and(eq(entriesTable.id, id), isNull(entriesTable.deletedAt)),
        columns: { extra: true },
      })
      return row?.extra ?? null
    }

    for (const patch of promotedExtraPatches) {
      const latest = await readLatestExtra(patch.id)
      await EntryService.patch({
        id: patch.id,
        extra: {
          ...(latest ?? {}),
          ...(patch.extra.pageDate ? { pageDate: patch.extra.pageDate } : {}),
        },
      })
    }

    const budgetMs = Math.min(maxBudgetMs, computeProbeBudgetMs(refreshStartedAt))
    return await reconcileFeedPublishedAtDates({
      feed,
      entries,
      existingById,
      budgetMs,
      readLatestExtra,
      patchEntry: async ({ id, extra, publishedAt }) => {
        await EntryService.patch({
          id,
          extra,
          ...(publishedAt !== undefined ? { publishedAt } : {}),
        })
      },
    })
  } catch {
    return { probed: 0, corrected: 0, correctedById: new Map<string, number>() }
  }
}
