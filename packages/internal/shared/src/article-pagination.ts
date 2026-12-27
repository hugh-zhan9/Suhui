const PAGINATION_QUERY_KEYS = new Set(["page", "paged", "p_page", "pagenum"])

const COMMENT_QUERY_KEYS = new Set(["cpage", "replytocom", "comment_page", "comments"])

const IGNORABLE_TRACKING_QUERY_KEY_PATTERN =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|yclid|msclkid|mc_cid|mc_eid|igshid|mkt_tok|spm|from|ref|source)$/i

const STATIC_HTML_EXT_PATTERN = /^(.+?)(?:_1)?\.(s?html?)$/i

const CONTAINER_TAGS = new Set([
  "p",
  "div",
  "nav",
  "ul",
  "ol",
  "section",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
])

const DISALLOWED_INNER_BLOCK_PATTERN =
  /<(?:article|main|table|pre|blockquote|figure|img|video|iframe)\b/i

const PAGINATION_ATTR_HINT_PATTERN =
  /\b(?:page-links?|page-numbers|post-nav-links|wp-link-pages|post-page-numbers|entry-pagination|post-pagination|article-pagination|single-page-links|pagination-single|multipages|content-pagination|fenye)\b/i

const PAGINATION_ARIA_LABEL_PATTERN =
  /\baria-label\s*=\s*(?:"[^"]*(?:page|pagination|分页|页码)[^"]*"|'[^']*(?:page|pagination|分页|页码)[^']*')/i

const LEADING_PAGINATION_LABEL_PATTERN =
  /^(?:(?:page\s+\d+\s+of\s+\d+|第\s*\d+\s*(?:[\/／]\s*\d+\s*)?页|共\s*\d+\s*页)\s*[:：]?|(?:pages?|分页|页码|页|ページ)\s*[:：]?)\s*/i

const MULTIWORD_NAV_PHRASE_PATTERN = /\b(?:next|prev|previous|first|last)\s+page\b/gi

const PAGINATION_NAV_TOKENS = new Set([
  "next",
  "prev",
  "previous",
  "first",
  "last",
  "下一页",
  "上一页",
  "下页",
  "上页",
  "首页",
  "末页",
  "尾页",
  "»",
  "«",
  "›",
  "‹",
  "→",
  "←",
  ">>",
  "<<",
  ">",
  "<",
])

const FALLBACK_SUBPAGE_HREF_PATTERN =
  /(?:\/(?:page\/)?[2-9]\d{0,2}\/?|(?:[_-][2-9]\d{0,2})\.(?:s?html?)|[?&](?:page|paged|p_page|pagenum)=[2-9]\d{0,2})(?:$|[?#])/i

function stripTrailingSlashes(pathname: string): string {
  if (pathname === "/") return "/"
  return pathname.replace(/\/+$/, "") || "/"
}

function parsePositivePageInt(raw: string | null | undefined): number | null {
  return raw && /^[1-9]\d{0,2}$/.test(raw) ? Number(raw) : null
}

function parseHttpUrl(raw: string, base?: URL): URL | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = base ? new URL(trimmed, base) : new URL(trimmed)
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null
  } catch {
    return null
  }
}

function stripLeadingWww(hostname: string): string {
  const lower = hostname.toLowerCase()
  return lower.startsWith("www.") && lower.length > 4 ? lower.slice(4) : lower
}

function normalizedExplicitPort(url: URL): string {
  if (!url.port) return ""
  if (
    (url.protocol === "http:" && url.port === "80") ||
    (url.protocol === "https:" && url.port === "443")
  ) {
    return ""
  }
  return url.port
}

export function isEquivalentArticleHost(a: URL, b: URL): boolean {
  return (
    stripLeadingWww(a.hostname) === stripLeadingWww(b.hostname) &&
    normalizedExplicitPort(a) === normalizedExplicitPort(b)
  )
}

function stripTrackingSearchParams(url: URL): void {
  const toDelete: string[] = []
  for (const key of url.searchParams.keys()) {
    if (
      !PAGINATION_QUERY_KEYS.has(key.toLowerCase()) &&
      !COMMENT_QUERY_KEYS.has(key.toLowerCase()) &&
      IGNORABLE_TRACKING_QUERY_KEY_PATTERN.test(key)
    ) {
      toDelete.push(key)
    }
  }
  for (const key of toDelete) {
    url.searchParams.delete(key)
  }
}

function hasSameNonPaginationQuery(
  base: URL,
  candidate: URL,
): { matchesBase: boolean; candidatePage: number | null } {
  let candidatePage: number | null = null
  let paginationKeyCount = 0

  for (const [key, value] of candidate.searchParams.entries()) {
    const lowerKey = key.toLowerCase()
    if (COMMENT_QUERY_KEYS.has(lowerKey)) {
      return { matchesBase: false, candidatePage: null }
    }
    if (PAGINATION_QUERY_KEYS.has(lowerKey)) {
      paginationKeyCount++
      if (paginationKeyCount > 1) {
        return { matchesBase: false, candidatePage: null }
      }
      const parsed = parsePositivePageInt(value)
      if (parsed === null) {
        return { matchesBase: false, candidatePage: null }
      }
      if (parsed >= 2) {
        candidatePage = parsed
      }
      continue
    }
    if (base.searchParams.get(key) !== value) {
      return { matchesBase: false, candidatePage: null }
    }
  }

  for (const [key, value] of base.searchParams.entries()) {
    const lowerKey = key.toLowerCase()
    if (PAGINATION_QUERY_KEYS.has(lowerKey)) continue
    if (candidate.searchParams.get(key) !== value) {
      return { matchesBase: false, candidatePage: null }
    }
  }

  return { matchesBase: true, candidatePage }
}

/**
 * Checks whether `candidateHref` points to page `k >= 2` of the same article as `baseUrl`.
 * Returns the 1-based integer page number (`>= 2`) when matched, or `null` otherwise.
 */
export function matchArticleSubpageUrl(baseUrl: string, candidateHref: string): number | null {
  const trimmedHref = candidateHref.trim()
  if (!trimmedHref || trimmedHref.startsWith("#")) return null

  const base = parseHttpUrl(baseUrl)
  if (!base) return null
  const candidate = parseHttpUrl(trimmedHref, base)
  if (!candidate || !isEquivalentArticleHost(base, candidate)) return null

  base.hash = ""
  candidate.hash = ""
  stripTrackingSearchParams(base)
  stripTrackingSearchParams(candidate)

  for (const key of candidate.searchParams.keys()) {
    if (COMMENT_QUERY_KEYS.has(key.toLowerCase())) return null
  }

  const basePath = stripTrailingSlashes(base.pathname)
  const candPath = stripTrailingSlashes(candidate.pathname)

  if (candPath === basePath) {
    if (candidate.search === base.search) return null
    const queryCheck = hasSameNonPaginationQuery(base, candidate)
    return queryCheck.matchesBase ? queryCheck.candidatePage : null
  }

  if (basePath === "/" || candidate.search !== base.search) {
    return null
  }

  if (candPath.startsWith(`${basePath}/`)) {
    const remainder = candPath.slice(basePath.length + 1)
    const directPage = parsePositivePageInt(remainder)
    if (directPage !== null && directPage >= 2) return directPage

    const pageSegmentMatch = remainder.match(/^page\/([1-9]\d{0,2})$/i)
    if (pageSegmentMatch) {
      const pageNum = parsePositivePageInt(pageSegmentMatch[1])
      if (pageNum !== null && pageNum >= 2) return pageNum
    }
  }

  const htmlMatch = basePath.match(STATIC_HTML_EXT_PATTERN)
  if (htmlMatch) {
    const stem = htmlMatch[1]!
    const ext = htmlMatch[2]!.toLowerCase()
    if (candPath.slice(-ext.length - 1).toLowerCase() === `.${ext}`) {
      const withoutExt = candPath.slice(0, -(ext.length + 1))
      if (
        withoutExt.startsWith(`${stem}_`) ||
        withoutExt.startsWith(`${stem}-`) ||
        withoutExt.startsWith(`${stem}/`)
      ) {
        const suffix = withoutExt.slice(stem.length + 1)
        const pageNum = parsePositivePageInt(suffix)
        if (pageNum !== null && pageNum >= 2) return pageNum
      }
    }
  }

  return null
}

/**
 * Checks whether `candidateHref` points to Page 1 of `baseUrl` itself (without a `#fragment`).
 */
export function isArticleFirstPageUrl(baseUrl: string, candidateHref: string): boolean {
  const trimmedHref = candidateHref.trim()
  if (!trimmedHref || trimmedHref.includes("#")) return false

  const base = parseHttpUrl(baseUrl)
  if (!base) return false
  const candidate = parseHttpUrl(trimmedHref, base)
  if (!candidate || !isEquivalentArticleHost(base, candidate)) return false
  stripTrackingSearchParams(base)
  stripTrackingSearchParams(candidate)

  const basePath = stripTrailingSlashes(base.pathname)
  const candPath = stripTrailingSlashes(candidate.pathname)

  if (candPath === basePath) {
    if (candidate.search === base.search) return true
    const queryCheck = hasSameNonPaginationQuery(base, candidate)
    return queryCheck.matchesBase && queryCheck.candidatePage === null
  }

  if (basePath !== "/" && candidate.search === base.search) {
    if (candPath === `${basePath}/1` || candPath.toLowerCase() === `${basePath}/page/1`) {
      return true
    }
    const htmlMatch = basePath.match(STATIC_HTML_EXT_PATTERN)
    if (htmlMatch) {
      const stem = htmlMatch[1]!
      const ext = htmlMatch[2]!.toLowerCase()
      const lowerCand = candPath.toLowerCase()
      const lowerStem = stem.toLowerCase()
      if (
        lowerCand === `${lowerStem}.${ext}` ||
        lowerCand === `${lowerStem}_1.${ext}` ||
        lowerCand === `${lowerStem}-1.${ext}`
      ) {
        return true
      }
    }
  }

  return false
}

function decodeBasicEntities(input: string): string {
  return input
    .replaceAll(/&nbsp;|&#160;|&#xa0;/gi, " ")
    .replaceAll(/&raquo;|&#187;|&#xbb;/gi, "»")
    .replaceAll(/&laquo;|&#171;|&#xab;/gi, "«")
    .replaceAll(/&rsaquo;|&#8250;|&#x203a;/gi, "›")
    .replaceAll(/&lsaquo;|&#8249;|&#x2039;/gi, "‹")
    .replaceAll(/&hellip;|&#8230;|&#x2026;/gi, "…")
    .replaceAll(/&rarr;|&#8594;/gi, "→")
    .replaceAll(/&larr;|&#8592;/gi, "←")
    .replaceAll(/&middot;|&#183;/gi, "·")
    .replaceAll(/&amp;/gi, "&")
    .replaceAll(/&gt;/gi, ">")
    .replaceAll(/&lt;/gi, "<")
    .replaceAll(/&quot;/gi, '"')
    .replaceAll(/&#39;|&apos;/gi, "'")
}

function stripTagsToText(html: string): string {
  return decodeBasicEntities(html.replaceAll(/<[^>]+>/g, " "))
    .replaceAll(/\s+/g, " ")
    .trim()
}

export function isPaginationTokenSequence(rawText: string): {
  valid: boolean
  hasExplicitLabel: boolean
  numericTokens: number[]
} {
  const normalized = rawText.replaceAll(/\s+/g, " ").trim()
  if (!normalized || normalized.length > 360) {
    return { valid: false, hasExplicitLabel: false, numericTokens: [] }
  }

  let rest = normalized
  let hasExplicitLabel = false
  const labelMatch = rest.match(LEADING_PAGINATION_LABEL_PATTERN)
  if (labelMatch && labelMatch[0].length > 0) {
    hasExplicitLabel = true
    rest = rest.slice(labelMatch[0].length).trim()
  }

  if (!rest) {
    return { valid: false, hasExplicitLabel, numericTokens: [] }
  }

  const collapsedPhrases = rest.replaceAll(MULTIWORD_NAV_PHRASE_PATTERN, (match) =>
    match.split(/\s+/)[0]!.toLowerCase(),
  )

  const rawTokens = collapsedPhrases
    .split(/[\s|,·•/／\-–—[\]()]+/)
    .map((t) => t.trim())
    .filter(Boolean)

  if (rawTokens.length === 0 || rawTokens.length > 120) {
    return { valid: false, hasExplicitLabel, numericTokens: [] }
  }

  const numericTokens: number[] = []
  let hasNavToken = false

  for (const token of rawTokens) {
    const cleaned = token.replace(/^[.:：]+|[.:：]+$/g, "")
    if (!cleaned) continue
    if (cleaned === "…" || /^\.{2,3}$/.test(cleaned)) {
      continue
    }
    const pageInt = parsePositivePageInt(cleaned)
    if (pageInt !== null) {
      numericTokens.push(pageInt)
      continue
    }
    if (PAGINATION_NAV_TOKENS.has(cleaned.toLowerCase())) {
      hasNavToken = true
      continue
    }
    return { valid: false, hasExplicitLabel, numericTokens: [] }
  }

  if (numericTokens.length === 0 && !hasNavToken) {
    return { valid: false, hasExplicitLabel, numericTokens: [] }
  }

  return { valid: true, hasExplicitLabel, numericTokens }
}

function extractAnchorHrefs(fragmentHtml: string): string[] {
  const hrefs: string[] = []
  const anchorRegex = /<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
  let match: RegExpExecArray | null
  while ((match = anchorRegex.exec(fragmentHtml)) !== null) {
    const attrs = match[1] ?? ""
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i)
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? ""
    hrefs.push(decodeBasicEntities(rawHref).trim())
  }
  return hrefs
}

function evaluateCandidatePaginationSlice(
  attrs: string,
  innerHtml: string,
  validArticleUrl: string | null,
): boolean {
  if (innerHtml.length > 12_000 || !/<a\b/i.test(innerHtml)) return false
  if (DISALLOWED_INNER_BLOCK_PATTERN.test(innerHtml)) return false

  const hrefs = extractAnchorHrefs(innerHtml)
  if (hrefs.length === 0 || hrefs.length > 100) return false

  const fullText = stripTagsToText(innerHtml)
  const tokenCheck = isPaginationTokenSequence(fullText)
  if (!tokenCheck.valid) return false

  const hasAttrHint =
    PAGINATION_ATTR_HINT_PATTERN.test(attrs) ||
    PAGINATION_ARIA_LABEL_PATTERN.test(attrs) ||
    PAGINATION_ATTR_HINT_PATTERN.test(innerHtml)

  const subpageNumbers = new Set<number>()

  if (validArticleUrl) {
    for (const href of hrefs) {
      const subpage = matchArticleSubpageUrl(validArticleUrl, href)
      if (subpage !== null) {
        subpageNumbers.add(subpage)
        continue
      }
      if (isArticleFirstPageUrl(validArticleUrl, href)) {
        continue
      }
      return false
    }
    if (subpageNumbers.size === 0) return false
  } else {
    let fallbackMatches = 0
    for (const href of hrefs) {
      if (!href || href.startsWith("#") || /^javascript:/i.test(href)) return false
      if (FALLBACK_SUBPAGE_HREF_PATTERN.test(href)) {
        fallbackMatches++
      }
    }
    if (fallbackMatches === 0) return false
    for (const n of tokenCheck.numericTokens) {
      if (n >= 2) subpageNumbers.add(n)
    }
  }

  if (tokenCheck.hasExplicitLabel || hasAttrHint) {
    return true
  }

  const hasPage1 = tokenCheck.numericTokens.includes(1)
  const hasPage2 = tokenCheck.numericTokens.includes(2) || subpageNumbers.has(2)
  return (hasPage1 && hasPage2) || (Boolean(validArticleUrl) && subpageNumbers.size >= 2)
}

/**
 * Lightweight, zero-DOM check for whether an article HTML fragment still contains
 * an unmerged multi-page pagination bar (such as WordPress `Pages: 1 2 3 4 5`).
 */
export function hasUnmergedArticlePagination(
  html?: string | null,
  articleUrl?: string | null,
): boolean {
  if (!html || !/<a\b/i.test(html)) return false

  const validArticleUrl = articleUrl && parseHttpUrl(articleUrl) ? articleUrl.trim() : null

  const cleaned = html
    .replaceAll(/<!--[\s\S]*?-->/g, "")
    .replaceAll(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")

  const stack: Array<{ tag: string; attrs: string; innerStart: number }> = []
  const tagRegex = /<(\/?)([a-z][a-z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
  let match: RegExpExecArray | null

  while ((match = tagRegex.exec(cleaned)) !== null) {
    const isClosing = match[1] === "/"
    const tag = match[2]!.toLowerCase()
    const attrs = match[3] ?? ""

    if (!CONTAINER_TAGS.has(tag)) continue

    if (!isClosing) {
      if (!attrs.trimEnd().endsWith("/")) {
        stack.push({ tag, attrs, innerStart: match.index + match[0].length })
      }
      continue
    }

    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i]!.tag === tag) {
        const opened = stack[i]!
        stack.length = i
        const innerHtml = cleaned.slice(opened.innerStart, match.index)
        if (evaluateCandidatePaginationSlice(opened.attrs, innerHtml, validArticleUrl)) {
          return true
        }
        break
      }
    }
  }

  const segments = cleaned.split(
    /(?:<\/?(?:p|div|nav|ul|ol|section|footer|article|main|header|aside|hr|br|h[1-6]|figure|table|blockquote)\b(?:"[^"]*"|'[^']*'|[^>"'])*>)+/gi,
  )
  for (const segment of segments) {
    if (!segment || segment.length > 4000 || !/<a\b/i.test(segment)) continue
    if (evaluateCandidatePaginationSlice("", segment, validArticleUrl)) {
      return true
    }
  }

  return false
}
