import { isCanonicalXSourceUrl, parseXSourceUrl } from "~/application/x/url"

import { parseSiteScrapeUrl, SITE_SCRAPE_PROTOCOL } from "./site-scrape-url"

type FeedLike = {
  id: string
  url: string | null
  siteUrl: string | null
}

const STANDARD_SITE_FEED_FILENAME = /^(?:feed|rss|rss2|atom|index)(?:\.(?:xml|rss|atom|json))?$/i

export const normalizeFeedUrlForDedup = (value?: string | null): string | null => {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null

  // sitescrape: carries an opaque target url, so normalize the target and keep
  // the prefix; a scraped source must never dedup against a real feed url
  const scrapeTarget = parseSiteScrapeUrl(trimmed)
  if (scrapeTarget) {
    const normalizedTarget = normalizeFeedUrlForDedup(scrapeTarget)
    return normalizedTarget && `${SITE_SCRAPE_PROTOCOL}${normalizedTarget}`
  }

  // Preserve x:// URLs intact as unique canonical dedup keys without collapsing
  // distinct timelines, lists, bookmarks, or user feeds (or colliding with rsshub://).
  if (/^x:\/\//i.test(trimmed)) {
    const parsedX = parseXSourceUrl(trimmed)
    if (parsedX) return parsedX.canonicalUrl
    try {
      const url = new URL(trimmed)
      url.hash = ""
      const pathname = url.pathname.replace(/\/+$/, "").toLowerCase()
      return `x://${url.host.toLowerCase()}${pathname}${url.search}`
    } catch {
      return trimmed.replace(/\/+$/, "").toLowerCase()
    }
  }

  try {
    const url = new URL(trimmed)
    url.hash = ""
    const pathname = url.pathname.replace(/\/+$/, "")
    if (url.protocol === "rsshub:") {
      // rsshub:// routes encode filter parameters in query strings
      return `${url.protocol}//${url.host.toLowerCase()}${pathname}${url.search}`
    }
    // 站点去重不依赖 query，避免同一 RSS 因追踪参数重复
    url.search = ""
    return `${url.protocol}//${url.host.toLowerCase()}${pathname}`
  } catch {
    return trimmed.replace(/\/+$/, "")
  }
}

const normalizeHost = (hostname: string) => hostname.toLowerCase().replace(/^www\./, "")

const normalizeSiteHostForDedup = (value?: string | null) => {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    return normalizeHost(url.hostname)
  } catch {
    return null
  }
}

/**
 * Only standard same-directory feed aliases on the site's own host (e.g.
 * `/atom.xml` vs `/rss.xml` on `senjianlu.com`) should reuse an existing feed
 * identity. Distinct `rsshub://` routes, `sitescrape:` targets, and category /
 * sub-path feeds on the same host must coexist as separate subscriptions.
 */
const getStandardFeedAliasScope = (
  feedUrl?: string | null,
  siteUrl?: string | null,
): string | null => {
  if (!feedUrl || parseSiteScrapeUrl(feedUrl) || isCanonicalXSourceUrl(feedUrl)) return null
  if (/^x:\/\//i.test(feedUrl.trim())) return null

  try {
    const parsedFeed = new URL(feedUrl)
    if (parsedFeed.protocol !== "http:" && parsedFeed.protocol !== "https:") {
      return null
    }
    if (parsedFeed.search) return null

    const siteHost = normalizeSiteHostForDedup(siteUrl)
    const feedHost = normalizeHost(parsedFeed.hostname)
    if (!siteHost || feedHost !== siteHost) return null

    const trimmedPath = parsedFeed.pathname.replace(/\/+$/, "")
    const lastSlash = trimmedPath.lastIndexOf("/")
    if (lastSlash === -1) return null

    const filename = trimmedPath.slice(lastSlash + 1)
    if (!STANDARD_SITE_FEED_FILENAME.test(filename)) return null

    const parentDir = trimmedPath.slice(0, lastSlash)
    return `${feedHost}${parentDir}`
  } catch {
    return null
  }
}

export const findDuplicateFeed = (
  existingFeeds: FeedLike[],
  nextFeedUrl: string,
  nextSiteUrl?: string | null,
) => {
  const nextFeedNormalized = normalizeFeedUrlForDedup(nextFeedUrl)
  if (!nextFeedNormalized) return

  const duplicateByFeedUrl = existingFeeds.find(
    (feed) => normalizeFeedUrlForDedup(feed.url) === nextFeedNormalized,
  )
  if (duplicateByFeedUrl) return duplicateByFeedUrl

  const nextAliasScope = getStandardFeedAliasScope(nextFeedUrl, nextSiteUrl)
  if (!nextAliasScope) return

  return existingFeeds.find(
    (feed) => getStandardFeedAliasScope(feed.url, feed.siteUrl) === nextAliasScope,
  )
}
