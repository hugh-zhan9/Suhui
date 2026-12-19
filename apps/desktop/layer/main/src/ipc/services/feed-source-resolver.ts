import type { XApplicationService, XMappedFeedEntry } from "~/application/x/service"
import { X_DEFAULT_FEED_VIEW, xApplicationService } from "~/application/x/service"
import type { XPollTrigger, XSourceDescriptor } from "~/application/x/types"
import { isCanonicalXSourceUrl, parseXSourceUrl } from "~/application/x/url"

import type { FeedCandidate } from "./feed-discovery"
import { discoverFeedCandidates, looksLikeHtml } from "./feed-discovery"
import { assessFeedStaleness } from "./feed-staleness"
import type { ParsedFeed } from "./rss-parser"
import { parseRssFeed } from "./rss-parser"
import { buildScrapedFeed, extractSiteArticles } from "./site-scrape"
import { buildSiteScrapeUrl } from "./site-scrape-url"

/** Raised when a page is neither a feed, nor advertises one, nor can be scraped. */
export const FEED_DISCOVERY_FAILED = "FEED_DISCOVERY_FAILED"

export type FeedDocumentSource = "direct" | "discovered" | "scraped" | "x"

/**
 * Recognizes `x://...`, `@handle`, `https://x.com/<handle>`, `https://twitter.com/<handle>`,
 * `https://x.com/i/lists/<id>`, `https://x.com/i/bookmarks`, and `https://x.com/home`.
 * Never intercepts `rsshub://twitter/...` or single tweet status links.
 */
export const parseXSourceInput = (input: string | null | undefined): XSourceDescriptor | null =>
  parseXSourceUrl(input)

export type ResolvedXFeedSource = {
  source: "x"
  descriptor: XSourceDescriptor
  /** Canonical `x://...` URL persisted for this subscription. */
  feedUrl: string
  /** Default view (`FeedViewType.SocialMedia = 1`). */
  view: typeof X_DEFAULT_FEED_VIEW
  feed: {
    type: "feed"
    id: string
    url: string
    title: string
    description: string | null
    image: string | null
    siteUrl: string | null
    errorAt: null
    ownerUserId: null
    errorMessage: null
    subscriptionCount: null
    updatesPerWeek: null
    latestEntryPublishedAt: null
    tipUserIds: null
    updatedAt: number
  }
  entries: XMappedFeedEntry[]
  parsed: ParsedFeed
  sourceOptions: FeedSourceChoice
  analytics: {
    updatesPerWeek: null
    subscriptionCount: null
    latestEntryPublishedAt: number | null
    view: typeof X_DEFAULT_FEED_VIEW
  }
}

export type ResolveXFeedSourceOptions = {
  feedId?: string
  trigger?: XPollTrigger
  /**
   * When false (e.g. refreshing an existing feed with `allowDiscovery: false`),
   * only canonical `x://` URLs are resolved through the X client.
   */
  allowWebUrlNormalization?: boolean
  xService?: Pick<XApplicationService, "previewSource">
}

export type FeedSourceOption = {
  url: string
  kind: "feed" | "scraped"
  itemCount: number
  /** Epoch ms of the newest dated item, or null when nothing carries a date. */
  newestPublishedAt: number | null
}

/**
 * What the subscribe screen can offer. `alternatives` is only populated when a
 * real choice exists, so the UI stays quiet in the ordinary case.
 */
export type FeedSourceChoice = {
  active: FeedSourceOption
  alternatives: FeedSourceOption[]
  /** Days the advertised feed trails the page, when that is why a choice exists. */
  staleLagDays?: number
}

export type ResolvedFeedDocument = {
  parsed: ParsedFeed
  /** The url that should be persisted for this feed. */
  feedUrl: string
  source: FeedDocumentSource
  /** Set when a candidate feed was found by discovery. */
  discoveredVia?: FeedCandidate["source"]
  sourceOptions: FeedSourceChoice
}

const newestPublishedAt = (parsed: ParsedFeed) => {
  const stamps = parsed.items.map((item) => item.publishedAt).filter((at) => at > 0)
  return stamps.length > 0 ? Math.max(...stamps) : null
}

const describeSource = (
  url: string,
  kind: FeedSourceOption["kind"],
  parsed: ParsedFeed,
): FeedSourceOption => ({
  url,
  kind,
  itemCount: parsed.items.length,
  newestPublishedAt: newestPublishedAt(parsed),
})

export type CandidateFetch = (url: string) => Promise<{ body: string; contentType?: string }>

/** How many discovery candidates may be requested before giving up. */
export const MAX_DISCOVERY_CANDIDATES = 8
const CANDIDATE_BATCH_SIZE = 4
/** Wall-clock ceiling for the whole probing phase, independent of per-request timeouts. */
export const DISCOVERY_BUDGET_MS = 20_000

const parseCandidate = (body: string) => {
  try {
    const parsed = parseRssFeed(body)
    return parsed.items.length > 0 ? parsed : null
  } catch {
    return null
  }
}

const probeCandidates = async (
  candidates: FeedCandidate[],
  fetchCandidate: CandidateFetch,
  now: () => number = Date.now,
) => {
  const limited = candidates.slice(0, MAX_DISCOVERY_CANDIDATES)
  const deadline = now() + DISCOVERY_BUDGET_MS

  for (let offset = 0; offset < limited.length; offset += CANDIDATE_BATCH_SIZE) {
    // a per-request timeout does not bound the phase: redirects multiply it
    if (now() >= deadline) return null
    const batch = limited.slice(offset, offset + CANDIDATE_BATCH_SIZE)
    const results = await Promise.all(
      batch.map(async (candidate) => {
        try {
          const response = await fetchCandidate(candidate.url)
          return { candidate, parsed: parseCandidate(response.body) }
        } catch {
          return { candidate, parsed: null }
        }
      }),
    )
    // preserve candidate ranking inside the batch
    const hit = results.find((result) => result.parsed)
    if (hit?.parsed) return { candidate: hit.candidate, parsed: hit.parsed }
  }

  return null
}

const scrapePage = (body: string, requestUrl: string) => {
  const scraped = extractSiteArticles(body, requestUrl)
  if (scraped.rejectedReason) return { rejectedReason: scraped.rejectedReason, resolved: null }

  const parsed = buildScrapedFeed({ html: body, pageUrl: requestUrl, articles: scraped.articles })
  const feedUrl = buildSiteScrapeUrl(requestUrl)

  return {
    rejectedReason: null,
    resolved: {
      parsed,
      feedUrl,
      source: "scraped" as const,
      sourceOptions: {
        active: describeSource(feedUrl, "scraped", parsed),
        alternatives: [],
      },
    },
  }
}

/**
 * Turns a fetched response into a parsed feed.
 *
 * `scrape` mode reads the response as an article listing. `feed` mode parses it
 * as a feed document and, only when that fails on an HTML page, looks for a feed
 * the page advertises and finally falls back to scraping the page itself.
 */
export const resolveFeedDocument = async ({
  mode,
  requestUrl,
  body,
  contentType,
  fetchCandidate,
  allowDiscovery = true,
  allowScraping = true,
  now,
}: {
  mode: "feed" | "scrape"
  requestUrl: string
  body: string
  contentType?: string
  fetchCandidate: CandidateFetch
  /**
   * Discovery and scraping belong to the subscribe flow. A refresh of an
   * existing feed must keep failing loudly when its url stops serving a feed,
   * instead of silently adopting whatever the host now returns.
   */
  allowDiscovery?: boolean
  /** Explicit source repair only accepts real RSS/Atom, never generated pages. */
  allowScraping?: boolean
  now?: () => number
}): Promise<ResolvedFeedDocument> => {
  if (mode === "scrape") {
    const { rejectedReason, resolved } = scrapePage(body, requestUrl)
    if (!resolved) {
      throw new Error(`${FEED_DISCOVERY_FAILED}: ${requestUrl} scrape rejected (${rejectedReason})`)
    }
    return resolved
  }

  try {
    const parsed = parseRssFeed(body)
    return {
      parsed,
      feedUrl: requestUrl,
      source: "direct",
      sourceOptions: {
        active: describeSource(requestUrl, "feed", parsed),
        alternatives: [],
      },
    }
  } catch (parseError) {
    if (!allowDiscovery) throw parseError
    if (!looksLikeHtml(body, contentType)) throw parseError

    const candidates = discoverFeedCandidates(body, requestUrl)
    const hit = await probeCandidates(candidates, fetchCandidate, now)
    if (hit) {
      const feedOption = describeSource(hit.candidate.url, "feed", hit.parsed)
      // the page html is already in hand, so checking whether the advertised
      // feed still tracks the site costs no extra request
      const scrapeAttempt = allowScraping ? scrapePage(body, requestUrl) : { resolved: null }
      const staleness = assessFeedStaleness({
        feedItems: hit.parsed.items,
        pageArticles: scrapeAttempt.resolved?.parsed.items ?? [],
      })

      if (staleness.stale && scrapeAttempt.resolved) {
        // the advertised feed stopped tracking the site: lead with the page and
        // keep the feed as the explicit alternative
        return {
          ...scrapeAttempt.resolved,
          sourceOptions: {
            active: scrapeAttempt.resolved.sourceOptions.active,
            alternatives: [feedOption],
            ...(staleness.lagDays === null ? {} : { staleLagDays: staleness.lagDays }),
          },
        }
      }

      return {
        parsed: hit.parsed,
        feedUrl: hit.candidate.url,
        source: "discovered",
        discoveredVia: hit.candidate.source,
        sourceOptions: { active: feedOption, alternatives: [] },
      }
    }

    const { rejectedReason, resolved } = allowScraping
      ? scrapePage(body, requestUrl)
      : { rejectedReason: "scraping disabled", resolved: null }
    if (resolved) return resolved

    throw new Error(
      `${FEED_DISCOVERY_FAILED}: ${requestUrl} has no discoverable feed ` +
        `(${candidates.length} candidates checked, scrape rejected: ${rejectedReason})`,
    )
  }
}

/**
 * Resolves native X content sources (`x://...`, `@handle`, `x.com/...`, `twitter.com/...`)
 * via `xApplicationService.previewSource(...)` with default `FeedViewType.SocialMedia` (`1`).
 * Returns `null` for non-X URLs (including `rsshub://twitter/...`), allowing the caller to
 * proceed with the normal HTTP / RSS / discovery pipeline.
 */
export const resolveXFeedSource = async (
  input: string,
  options: ResolveXFeedSourceOptions = {},
): Promise<ResolvedXFeedSource | null> => {
  const trimmed = (input || "").trim()
  if (!trimmed) return null

  const allowWebUrlNormalization = options.allowWebUrlNormalization ?? true
  if (!allowWebUrlNormalization && !isCanonicalXSourceUrl(trimmed)) {
    return null
  }

  const descriptor = parseXSourceInput(trimmed)
  if (!descriptor) return null

  const service = options.xService ?? xApplicationService
  const feedId =
    options.feedId || `local_feed_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
  const preview = await service.previewSource(descriptor.canonicalUrl, {
    feedId,
    trigger: options.trigger ?? "manual",
  })

  const now = preview.fetchedAt || Date.now()
  const entries = preview.entries.slice(0, 50)
  const parsed: ParsedFeed = {
    title: preview.feed.title,
    description: preview.feed.description ?? "",
    siteUrl: preview.feed.siteUrl,
    image: preview.feed.image ?? "",
    items: entries.map((entry) => ({
      title: entry.title,
      url: entry.url ?? "",
      content: entry.content ?? "",
      description: entry.description ?? "",
      guid: entry.guid,
      author: entry.author ?? "",
      publishedAt: entry.publishedAt,
    })),
  }

  const feed = {
    type: "feed" as const,
    id: feedId,
    url: preview.feed.url,
    title: preview.feed.title,
    description: preview.feed.description,
    image: preview.feed.image,
    siteUrl: preview.feed.siteUrl,
    errorAt: null,
    ownerUserId: null,
    errorMessage: null,
    subscriptionCount: null,
    updatesPerWeek: null,
    latestEntryPublishedAt: null,
    tipUserIds: null,
    updatedAt: now,
  }

  const defaultView = preview.feed.defaultView ?? X_DEFAULT_FEED_VIEW
  const latestPublishedAt = newestPublishedAt(parsed)
  const sourceOptions: FeedSourceChoice = {
    active: describeSource(preview.feed.url, "feed", parsed),
    alternatives: [],
  }

  return {
    source: "x",
    descriptor: preview.descriptor,
    feedUrl: preview.feed.url,
    view: defaultView,
    feed,
    entries,
    parsed,
    sourceOptions,
    analytics: {
      updatesPerWeek: null,
      subscriptionCount: null,
      latestEntryPublishedAt: latestPublishedAt,
      view: defaultView,
    },
  }
}
