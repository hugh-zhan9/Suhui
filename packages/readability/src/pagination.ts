import { parseHTML } from "linkedom/worker"

export const MAX_ARTICLE_PAGES = 20
export const PAGINATION_CONCURRENCY = 3
export const SUBPAGE_FETCH_TIMEOUT_MS = 6_000
export const PAGINATION_TOTAL_BUDGET_MS = 12_000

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

const INLINE_RUN_SCAN_CONTAINER_TAGS = new Set([
  "body",
  "article",
  "main",
  "div",
  "p",
  "section",
  "nav",
  "ul",
  "ol",
  "li",
  "footer",
  "header",
  "aside",
  "blockquote",
  "figure",
  "figcaption",
])

const INLINE_RUN_BOUNDARY_TAGS = new Set([
  "br",
  "hr",
  "p",
  "div",
  "nav",
  "ul",
  "ol",
  "section",
  "footer",
  "article",
  "main",
  "header",
  "aside",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "figure",
  "table",
  "blockquote",
  "pre",
  "img",
  "video",
  "iframe",
])

const DISALLOWED_INNER_SELECTOR =
  "article, main, table, pre, blockquote, figure, img, video, iframe"

const INLINE_RUN_BOUNDARY_DESCENDANT_SELECTOR =
  "br, hr, p, div, nav, ul, ol, section, footer, article, main, header, aside, h1, h2, h3, h4, h5, h6, figure, table, blockquote, pre, img, video, iframe"

const PAGINATION_ATTR_HINT_PATTERN =
  /\b(?:page-links?|page-numbers|post-nav-links|wp-link-pages|post-page-numbers|entry-pagination|post-pagination|article-pagination|single-page-links|pagination-single|multipages|content-pagination|fenye)\b/i

const PAGINATION_ARIA_LABEL_VALUE_PATTERN = /(?:page|pagination|分页|页码)/i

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

const ARTICLE_CONTAINER_SELECTOR = "article, .entry-content, .entry, .post-content, main"

function normalizeWhitespace(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim()
}

function stripTrailingSlashes(pathname: string): string {
  if (pathname === "/") return "/"
  const stripped = pathname.replace(/\/+$/, "")
  return stripped || "/"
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

export function isPaginationTokenSequence(rawText: string): {
  valid: boolean
  hasExplicitLabel: boolean
  numericTokens: number[]
} {
  const normalized = normalizeWhitespace(rawText)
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

function cleanSubpageFetchUrl(articleBaseUrl: string, candidateHref: string): string | null {
  const base = parseHttpUrl(articleBaseUrl)
  if (!base) return null
  const resolved = parseHttpUrl(candidateHref, base)
  if (!resolved) return null
  if (
    base.protocol === "https:" &&
    resolved.protocol === "http:" &&
    isEquivalentArticleHost(base, resolved)
  ) {
    resolved.protocol = "https:"
  }
  resolved.username = ""
  resolved.password = ""
  resolved.hash = ""
  return resolved.href
}

function collectTextChunks(node: Node, out: string[]): void {
  if (node.nodeType === 3) {
    const value = node.textContent ?? ""
    if (value) out.push(value)
    return
  }
  for (const child of Array.from(node.childNodes)) {
    collectTextChunks(child, out)
  }
}

function extractNodesTokenText(nodes: Iterable<Node>): string {
  const chunks: string[] = []
  for (const node of nodes) {
    collectTextChunks(node, chunks)
  }
  return normalizeWhitespace(chunks.join(" "))
}

function elementHasPaginationAttrHint(el: Element): boolean {
  const cls = el.getAttribute("class") ?? ""
  const id = el.getAttribute("id") ?? ""
  const aria = el.getAttribute("aria-label") ?? ""
  if (
    PAGINATION_ATTR_HINT_PATTERN.test(cls) ||
    PAGINATION_ATTR_HINT_PATTERN.test(id) ||
    PAGINATION_ARIA_LABEL_VALUE_PATTERN.test(aria)
  ) {
    return true
  }
  for (const child of Array.from(el.querySelectorAll("[class], [id], [aria-label]"))) {
    const childCls = child.getAttribute("class") ?? ""
    const childId = child.getAttribute("id") ?? ""
    const childAria = child.getAttribute("aria-label") ?? ""
    if (
      PAGINATION_ATTR_HINT_PATTERN.test(childCls) ||
      PAGINATION_ATTR_HINT_PATTERN.test(childId) ||
      PAGINATION_ARIA_LABEL_VALUE_PATTERN.test(childAria)
    ) {
      return true
    }
  }
  return false
}

function evaluatePaginationAnchors(
  anchors: Element[],
  tokenText: string,
  hasAttrHint: boolean,
  articleBaseUrl: string,
  allowFirstPageOnlyBar = false,
): Map<number, string> | null {
  if (anchors.length === 0 || anchors.length > 100) return null

  const tokenCheck = isPaginationTokenSequence(tokenText)
  if (!tokenCheck.valid) return null

  const subpages = new Map<number, string>()
  let firstPageLinkCount = 0
  for (const anchor of anchors) {
    const href = (anchor.getAttribute("href") ?? "").trim()
    const subpage = matchArticleSubpageUrl(articleBaseUrl, href)
    if (subpage !== null) {
      if (!subpages.has(subpage)) {
        const cleaned = cleanSubpageFetchUrl(articleBaseUrl, href)
        if (!cleaned) return null
        subpages.set(subpage, cleaned)
      }
      continue
    }
    if (isArticleFirstPageUrl(articleBaseUrl, href)) {
      firstPageLinkCount++
      continue
    }
    return null
  }

  if (subpages.size === 0 && !(allowFirstPageOnlyBar && firstPageLinkCount > 0)) return null

  if (!tokenCheck.hasExplicitLabel && !hasAttrHint) {
    const hasPage1 = tokenCheck.numericTokens.includes(1)
    const hasPage2 = tokenCheck.numericTokens.includes(2) || subpages.has(2)
    if (!(hasPage1 && hasPage2) && subpages.size < 2) {
      return null
    }
  }

  return subpages
}

type MatchedPaginationBar =
  | {
      kind: "element"
      element: Element
      subpages: Map<number, string>
    }
  | {
      kind: "inline-run"
      nodes: ChildNode[]
      subpages: Map<number, string>
    }

function hasAncestorInSet(el: Element, set: Set<Element>): boolean {
  let cursor = el.parentElement
  while (cursor) {
    if (set.has(cursor)) return true
    cursor = cursor.parentElement
  }
  return false
}

function isInlineRunBoundary(node: ChildNode): boolean {
  if (node.nodeType !== 1) return false
  const el = node as Element
  const tag = el.tagName?.toLowerCase() ?? ""
  if (INLINE_RUN_BOUNDARY_TAGS.has(tag)) return true
  return Boolean(el.querySelector(INLINE_RUN_BOUNDARY_DESCENDANT_SELECTOR))
}

function findPaginationMatches(
  document: Document,
  articleBaseUrl: string,
  scopeToArticleContainers: boolean,
  allowFirstPageOnlyBar = false,
): MatchedPaginationBar[] {
  if (!parseHttpUrl(articleBaseUrl)) return []

  let searchRoots: Element[] = []
  if (scopeToArticleContainers) {
    searchRoots = Array.from(document.querySelectorAll(ARTICLE_CONTAINER_SELECTOR))
  }
  if (searchRoots.length === 0 && document.body) {
    searchRoots = [document.body]
  }
  if (searchRoots.length === 0) return []

  const matches: MatchedPaginationBar[] = []
  const matchedElements = new Set<Element>()

  for (const root of searchRoots) {
    const candidates: Element[] = []
    if (CONTAINER_TAGS.has(root.tagName?.toLowerCase() ?? "")) {
      candidates.push(root)
    }
    for (const el of root.querySelectorAll(
      "p, div, nav, ul, ol, section, footer, h1, h2, h3, h4, h5, h6",
    )) {
      candidates.push(el)
    }

    for (const el of candidates) {
      if (matchedElements.has(el) || hasAncestorInSet(el, matchedElements)) continue
      if (el.querySelector(DISALLOWED_INNER_SELECTOR)) continue

      const anchors = Array.from(el.querySelectorAll("a"))
      const tokenText = extractNodesTokenText([el])
      const subpages = evaluatePaginationAnchors(
        anchors,
        tokenText,
        elementHasPaginationAttrHint(el),
        articleBaseUrl,
        allowFirstPageOnlyBar,
      )
      if (!subpages) continue

      matchedElements.add(el)
      matches.push({ kind: "element", element: el, subpages })
    }
  }

  const scannedContainers = new Set<Element>()
  for (const root of searchRoots) {
    const containers: Element[] = [root, ...Array.from(root.querySelectorAll("*"))]
    for (const container of containers) {
      if (scannedContainers.has(container)) continue
      scannedContainers.add(container)

      const tag = container.tagName?.toLowerCase() ?? ""
      if (!INLINE_RUN_SCAN_CONTAINER_TAGS.has(tag)) continue
      if (matchedElements.has(container) || hasAncestorInSet(container, matchedElements)) continue

      let currentRun: ChildNode[] = []
      const flushRun = () => {
        if (currentRun.length === 0) return
        const runNodes = currentRun
        currentRun = []

        const anchors: Element[] = []
        let hasAttrHint = false
        for (const node of runNodes) {
          if (node.nodeType !== 1) continue
          const el = node as Element
          if (el.tagName?.toLowerCase() === "a") anchors.push(el)
          for (const a of el.querySelectorAll("a")) anchors.push(a)
          if (!hasAttrHint && elementHasPaginationAttrHint(el)) hasAttrHint = true
        }
        if (anchors.length === 0) return

        const tokenText = extractNodesTokenText(runNodes)
        const subpages = evaluatePaginationAnchors(
          anchors,
          tokenText,
          hasAttrHint,
          articleBaseUrl,
          allowFirstPageOnlyBar,
        )
        if (subpages) {
          matches.push({ kind: "inline-run", nodes: runNodes, subpages })
        }
      }

      for (const child of Array.from(container.childNodes)) {
        if (child.nodeType === 8) continue
        if (child.nodeType === 1 && matchedElements.has(child as Element)) {
          flushRun()
          continue
        }
        if (isInlineRunBoundary(child)) {
          flushRun()
          continue
        }
        currentRun.push(child)
      }
      flushRun()
    }
  }

  return matches
}

export function discoverArticlePaginationWithBar(
  document: Document,
  articleBaseUrl: string,
  options?: { scopeToArticleContainers?: boolean },
): { subpages: Map<number, string>; firstBarHtml: string | null } {
  const discovered = new Map<number, string>()
  let firstBarHtml: string | null = null
  const matches = findPaginationMatches(
    document,
    articleBaseUrl,
    options?.scopeToArticleContainers ?? true,
  )
  for (const match of matches) {
    if (firstBarHtml === null) {
      if (match.kind === "element") {
        firstBarHtml = match.element.outerHTML.trim() || null
      } else {
        const serialized = serializeNodes(document, match.nodes)
        if (serialized) firstBarHtml = `<p>${serialized}</p>`
      }
    }
    for (const [pageNum, url] of match.subpages) {
      if (!discovered.has(pageNum)) {
        discovered.set(pageNum, url)
      }
    }
  }
  return { subpages: discovered, firstBarHtml }
}

export function discoverArticlePagination(
  document: Document,
  articleBaseUrl: string,
  options?: { scopeToArticleContainers?: boolean },
): Map<number, string> {
  return discoverArticlePaginationWithBar(document, articleBaseUrl, options).subpages
}

function serializeNodes(document: Document, nodes: ChildNode[]): string {
  const wrapper = document.createElement("div")
  for (const node of nodes) {
    wrapper.append(node.cloneNode(true))
  }
  return wrapper.innerHTML.trim()
}

function cleanupEmptyWrappers(startParent: Element | null): void {
  let cursor = startParent
  while (cursor) {
    const tag = cursor.tagName?.toLowerCase() ?? ""
    if (tag !== "p" && tag !== "div") break
    if (cursor.getAttribute("id") === "readability-page-1") break
    if (
      normalizeWhitespace(cursor.textContent ?? "").length === 0 &&
      !cursor.querySelector("img, video, iframe, audio, picture, svg, hr")
    ) {
      const next = cursor.parentElement
      cursor.remove()
      cursor = next
    } else {
      break
    }
  }
}

function removePrecedingOrphanBr(firstRunNode: ChildNode): void {
  let cursor = firstRunNode.previousSibling
  const whitespaceNodes: ChildNode[] = []
  while (cursor) {
    if (cursor.nodeType === 3 && normalizeWhitespace(cursor.textContent ?? "") === "") {
      whitespaceNodes.push(cursor)
      cursor = cursor.previousSibling
      continue
    }
    if (cursor.nodeType === 1 && (cursor as Element).tagName?.toLowerCase() === "br") {
      for (const ws of whitespaceNodes) ws.remove()
      whitespaceNodes.length = 0
      const prev = cursor.previousSibling
      ;(cursor as Element).remove()
      cursor = prev
      continue
    }
    break
  }
}

export function stripArticlePaginationFromHtml(
  fragmentHtml: string,
  articleBaseUrl: string,
  options?: { allowFirstPageOnlyBar?: boolean },
): { html: string; strippedBarHtml: string | null } {
  const { document } = parseHTML(`<!doctype html><html><body>${fragmentHtml}</body></html>`)
  const matches = findPaginationMatches(
    document,
    articleBaseUrl,
    false,
    options?.allowFirstPageOnlyBar ?? false,
  )
  if (matches.length === 0) {
    return { html: fragmentHtml, strippedBarHtml: null }
  }

  let strippedBarHtml: string | null = null

  for (const match of matches) {
    if (match.kind === "element") {
      if (strippedBarHtml === null) {
        strippedBarHtml = match.element.outerHTML.trim()
      }
      const parent = match.element.parentElement
      match.element.remove()
      cleanupEmptyWrappers(parent)
      continue
    }

    if (strippedBarHtml === null) {
      const serialized = serializeNodes(document, match.nodes)
      if (serialized) strippedBarHtml = serialized
    }
    const parent = match.nodes[0]?.parentElement ?? null
    if (match.nodes[0]) {
      removePrecedingOrphanBr(match.nodes[0])
    }
    for (const node of match.nodes) {
      if (node.nodeType === 1) {
        ;(node as Element).remove()
      } else {
        node.parentNode?.removeChild(node)
      }
    }
    cleanupEmptyWrappers(parent)
  }

  return {
    html: (document.body?.innerHTML ?? fragmentHtml).trim(),
    strippedBarHtml,
  }
}

const TRANSPARENT_CONTAINERS = new Set(["div", "section", "article", "main"])

function findFirstSignificantElement(root: Element): Element | null {
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 8) continue
    if (child.nodeType === 3) {
      if (normalizeWhitespace(child.textContent ?? "").length > 0) {
        return null
      }
      continue
    }
    if (child.nodeType !== 1) continue
    const el = child as Element
    const tag = el.tagName?.toLowerCase() ?? ""
    if (tag === "h1" || tag === "h2") return el
    if (TRANSPARENT_CONTAINERS.has(tag)) {
      if (
        normalizeWhitespace(el.textContent ?? "").length === 0 &&
        !el.querySelector("img, video, iframe, audio, picture, svg, hr")
      ) {
        continue
      }
      return findFirstSignificantElement(el)
    }
    return el
  }
  return null
}

function matchesMainTitle(headingText: string, mainTitle: string): boolean {
  const normHeading = normalizeWhitespace(headingText).toLowerCase()
  const normTitle = normalizeWhitespace(mainTitle).toLowerCase()
  if (!normHeading || !normTitle) return false
  if (normHeading === normTitle) return true
  const withoutPageSuffix = normHeading
    .replace(/(?:\s+-\s+page\s+\d+|\s+\(\d+\)|\s+第\s*\d+\s*页)$/i, "")
    .trim()
  return withoutPageSuffix === normTitle
}

export function stripDuplicateSubpageTitleHeading(
  fragmentHtml: string,
  mainTitle: string | null | undefined,
): string {
  if (!mainTitle || !normalizeWhitespace(mainTitle)) return fragmentHtml
  const { document } = parseHTML(`<!doctype html><html><body>${fragmentHtml}</body></html>`)
  const body = document.body
  if (!body) return fragmentHtml

  const firstEl = findFirstSignificantElement(body)
  if (!firstEl) return fragmentHtml
  const tag = firstEl.tagName?.toLowerCase() ?? ""
  if (tag !== "h1" && tag !== "h2") return fragmentHtml

  if (!matchesMainTitle(firstEl.textContent ?? "", mainTitle)) {
    return fragmentHtml
  }

  const parent = firstEl.parentElement
  firstEl.remove()
  cleanupEmptyWrappers(parent)
  return (body.innerHTML ?? fragmentHtml).trim()
}

export function computePageContentSignature(fragmentHtml: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${fragmentHtml}</body></html>`)
  const text = normalizeWhitespace(document.body?.textContent ?? "")
  const mediaUrls: string[] = []
  for (const el of document.querySelectorAll("img, source, video, iframe")) {
    const tag = el.tagName?.toLowerCase() ?? ""
    const raw =
      tag === "source" ? (el.getAttribute("srcset") ?? "") : (el.getAttribute("src") ?? "")
    const trimmed = raw.trim()
    if (trimmed) mediaUrls.push(trimmed)
  }
  return JSON.stringify([text, mediaUrls])
}
