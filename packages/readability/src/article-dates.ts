import { parseHTML } from "linkedom/worker"

export type ArticleDatePrecision = "timestamp" | "date"

export type ExtractedArticleDate = {
  timestamp: number
  precision: ArticleDatePrecision
  raw: string
}

export type ExtractedArticleDates = {
  published: ExtractedArticleDate | null
  modified: ExtractedArticleDate | null
}

const MONTH_INDEX: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

const PUBLISHED_META_KEYS = new Set([
  "article:published_time",
  "og:article:published_time",
  "pubdate",
  "publish_date",
  "publishdate",
  "dc.date.issued",
  "dcterms.issued",
  "parsely-pub-date",
  "sailthru.date",
  "citation_publication_date",
])

const MODIFIED_META_KEYS = new Set([
  "article:modified_time",
  "og:article:modified_time",
  "og:updated_time",
  "dcterms.modified",
])

const JSON_LD_ARTICLE_TYPES = new Set([
  "article",
  "blogposting",
  "newsarticle",
  "techarticle",
  "scholarlyarticle",
  "report",
  "socialmediaposting",
  "posting",
  "liveblogposting",
  "analysisnewsarticle",
  "opinionnewsarticle",
  "reviewnewsarticle",
])

const MAX_JSON_LD_SCRIPTS = 20
const MAX_JSON_LD_CHARS = 256 * 1024

const EXCLUDED_MICROFORMAT_ANCESTOR =
  'nav, header, footer, aside, [itemprop="comment"], .comments, #comments, .comment'

const inPlausibleYearRange = (date: Date) => {
  const year = date.getUTCFullYear()
  return year >= 1990 && year <= 2100
}

const utcMidnightFromParts = (year: number, month: number, day: number): number | null => {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }
  return inPlausibleYearRange(date) ? date.getTime() : null
}

/**
 * Strictly parses a structured publish/modified date string into epoch ms and
 * precision. Rejects bare years, year-months, template placeholders, and
 * calendar overflows. Offset-less ISO datetimes are anchored to UTC midnight
 * with "date" precision so desktop and server produce identical results.
 */
export const parseStructuredArticleDate = (
  raw: string | null | undefined,
): ExtractedArticleDate | null => {
  if (!raw) return null
  const value = String(raw).trim()
  if (!value || value.includes("${") || value.includes("{{")) return null

  // ISO-8601 full datetime with explicit timezone offset (Z, +08:00, +0800, -05:00).
  const isoWithOffset = value.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}:?\d{2})$/i,
  )
  if (isoWithOffset) {
    const year = Number(isoWithOffset[1])
    const month = Number(isoWithOffset[2])
    const day = Number(isoWithOffset[3])
    const hour = Number(isoWithOffset[4])
    const minute = Number(isoWithOffset[5])
    const second = Number(isoWithOffset[6] ?? "0")
    if (
      utcMidnightFromParts(year, month, day) === null ||
      hour > 23 ||
      minute > 59 ||
      second > 60
    ) {
      return null
    }
    const offsetRaw = isoWithOffset[8]!
    const normalizedOffset = /^[+-]\d{4}$/.test(offsetRaw)
      ? `${offsetRaw.slice(0, 3)}:${offsetRaw.slice(3)}`
      : offsetRaw.toUpperCase()
    const frac = isoWithOffset[7] ? `.${isoWithOffset[7].slice(0, 3).padEnd(3, "0")}` : ""
    const normalized = `${isoWithOffset[1]}-${isoWithOffset[2]}-${isoWithOffset[3]}T${isoWithOffset[4]}:${isoWithOffset[5]}:${isoWithOffset[6] ?? "00"}${frac}${normalizedOffset}`
    const timestamp = Date.parse(normalized)
    if (!Number.isFinite(timestamp)) return null
    const date = new Date(timestamp)
    return inPlausibleYearRange(date) ? { timestamp, precision: "timestamp", raw: value } : null
  }

  // ISO-8601 datetime WITHOUT timezone offset: keep deterministic UTC day precision.
  const isoWithoutOffset = value.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/,
  )
  if (isoWithoutOffset) {
    const timestamp = utcMidnightFromParts(
      Number(isoWithoutOffset[1]),
      Number(isoWithoutOffset[2]),
      Number(isoWithoutOffset[3]),
    )
    return timestamp !== null ? { timestamp, precision: "date", raw: value } : null
  }

  // RFC 2822 / HTTP-date with explicit timezone (e.g. "Thu, 17 Dec 2026 09:18:34 GMT").
  const rfc2822 = value.match(
    /^(?:[A-Za-z]{3},\s*)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(GMT|UTC|[+-]\d{4})$/i,
  )
  if (rfc2822) {
    const day = Number(rfc2822[1])
    const month = MONTH_INDEX[rfc2822[2]!.toLowerCase()]
    const year = Number(rfc2822[3])
    if (!month || utcMidnightFromParts(year, month, day) === null) return null
    const timestamp = Date.parse(value)
    if (!Number.isFinite(timestamp)) return null
    const date = new Date(timestamp)
    return inPlausibleYearRange(date) ? { timestamp, precision: "timestamp", raw: value } : null
  }

  // Date-only numeric formats: YYYY-MM-DD, YYYY/MM/DD, YYYY.MM.DD, YYYY年M月D日
  const numericDate = value.match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/)
  if (numericDate) {
    const timestamp = utcMidnightFromParts(
      Number(numericDate[1]),
      Number(numericDate[2]),
      Number(numericDate[3]),
    )
    return timestamp !== null ? { timestamp, precision: "date", raw: value } : null
  }

  // Explicit English month-first or day-first dates (e.g. "Jan 19, 2020", "19 Jan, 2020")
  const monthFirst = value.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i)
  if (monthFirst) {
    const month = MONTH_INDEX[monthFirst[1]!.slice(0, 3).toLowerCase()]
    if (month) {
      const timestamp = utcMidnightFromParts(Number(monthFirst[3]), month, Number(monthFirst[2]))
      if (timestamp !== null) return { timestamp, precision: "date", raw: value }
    }
  }

  const dayFirst = value.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\.?,?\s+(\d{4})$/i)
  if (dayFirst) {
    const month = MONTH_INDEX[dayFirst[2]!.slice(0, 3).toLowerCase()]
    if (month) {
      const timestamp = utcMidnightFromParts(Number(dayFirst[3]), month, Number(dayFirst[1]))
      if (timestamp !== null) return { timestamp, precision: "date", raw: value }
    }
  }

  return null
}

const normalizeSchemaType = (raw: string) => {
  const trimmed = raw.trim().toLowerCase()
  const hashIndex = trimmed.lastIndexOf("#")
  const slashIndex = trimmed.lastIndexOf("/")
  const colonIndex = trimmed.lastIndexOf(":")
  const sep = Math.max(hashIndex, slashIndex, colonIndex)
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed
}

const isJsonLdArticleNode = (node: Record<string, unknown>) => {
  const rawType = node["@type"]
  const types = Array.isArray(rawType) ? rawType : typeof rawType === "string" ? [rawType] : []
  return types.some(
    (item) => typeof item === "string" && JSON_LD_ARTICLE_TYPES.has(normalizeSchemaType(item)),
  )
}

const readJsonLdDateField = (value: unknown): ExtractedArticleDate | null => {
  if (typeof value === "string") return parseStructuredArticleDate(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      const parsed = readJsonLdDateField(item)
      if (parsed) return parsed
    }
    return null
  }
  if (value && typeof value === "object" && "@value" in value) {
    const inner = (value as Record<string, unknown>)["@value"]
    return typeof inner === "string" ? parseStructuredArticleDate(inner) : null
  }
  return null
}

const collectTopLevelJsonLdNodes = (parsed: unknown): Record<string, unknown>[] => {
  const nodes: Record<string, unknown>[] = []
  const queue = Array.isArray(parsed) ? [...parsed] : [parsed]
  for (const item of queue) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    nodes.push(record)
    if (Array.isArray(record["@graph"])) {
      for (const graphItem of record["@graph"]) {
        if (graphItem && typeof graphItem === "object" && !Array.isArray(graphItem)) {
          nodes.push(graphItem as Record<string, unknown>)
        }
      }
    }
  }
  return nodes
}

const extractFromMetaTags = (document: Document): ExtractedArticleDates => {
  let published: ExtractedArticleDate | null = null
  let modified: ExtractedArticleDate | null = null

  for (const meta of document.querySelectorAll("meta")) {
    const content = meta.getAttribute("content")
    if (!content) continue

    const prop = (meta.getAttribute("property") || meta.getAttribute("name") || "")
      .trim()
      .toLowerCase()
    const itemProp = (meta.getAttribute("itemprop") || "").trim().toLowerCase()

    if (!published && (PUBLISHED_META_KEYS.has(prop) || itemProp === "datepublished")) {
      published = parseStructuredArticleDate(content)
    }
    if (!modified && (MODIFIED_META_KEYS.has(prop) || itemProp === "datemodified")) {
      modified = parseStructuredArticleDate(content)
    }
    if (published && modified) break
  }

  return { published, modified }
}

const extractFromJsonLd = (document: Document): ExtractedArticleDates => {
  let published: ExtractedArticleDate | null = null
  let modified: ExtractedArticleDate | null = null
  const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).slice(
    0,
    MAX_JSON_LD_SCRIPTS,
  )

  for (const script of scripts) {
    const rawText = (script.textContent || "").trim()
    if (!rawText || rawText.length > MAX_JSON_LD_CHARS) continue
    const cleaned = rawText.replace(/^<!--\s*/, "").replace(/\s*-->$/, "")
    let parsed: unknown
    try {
      parsed = JSON.parse(cleaned)
    } catch {
      continue
    }

    for (const node of collectTopLevelJsonLdNodes(parsed)) {
      if (!isJsonLdArticleNode(node)) continue
      if (!published) published = readJsonLdDateField(node.datePublished)
      if (!modified) modified = readJsonLdDateField(node.dateModified)
      if (published && modified) return { published, modified }
    }
  }

  return { published, modified }
}

const readElementDate = (element: Element): ExtractedArticleDate | null => {
  return (
    parseStructuredArticleDate(element.getAttribute("datetime")) ??
    parseStructuredArticleDate(element.getAttribute("dateTime")) ??
    parseStructuredArticleDate(element.getAttribute("content")) ??
    parseStructuredArticleDate(element.textContent)
  )
}

const extractFromMicroformats = (document: Document): ExtractedArticleDates => {
  let published: ExtractedArticleDate | null = null
  let modified: ExtractedArticleDate | null = null

  for (const el of document.querySelectorAll('time.dt-published, [itemprop="datePublished"]')) {
    if (el.tagName?.toLowerCase() === "meta") continue
    if (el.closest?.(EXCLUDED_MICROFORMAT_ANCESTOR)) continue
    const parsed = readElementDate(el)
    if (parsed) {
      published = parsed
      break
    }
  }

  for (const el of document.querySelectorAll('time.dt-updated, [itemprop="dateModified"]')) {
    if (el.tagName?.toLowerCase() === "meta") continue
    if (el.closest?.(EXCLUDED_MICROFORMAT_ANCESTOR)) continue
    const parsed = readElementDate(el)
    if (parsed) {
      modified = parsed
      break
    }
  }

  return { published, modified }
}

/**
 * Extracts structured article publish and modified dates from a raw parsed
 * document BEFORE DOMPurify strips `<head>`, `<meta>`, and JSON-LD scripts.
 */
export const extractArticleDatesFromDocument = (document: Document): ExtractedArticleDates => {
  const fromMeta = extractFromMetaTags(document)
  if (fromMeta.published && fromMeta.modified) return fromMeta

  const fromJsonLd = extractFromJsonLd(document)
  const publishedAfterJsonLd = fromMeta.published ?? fromJsonLd.published
  const modifiedAfterJsonLd = fromMeta.modified ?? fromJsonLd.modified
  if (publishedAfterJsonLd && modifiedAfterJsonLd) {
    return { published: publishedAfterJsonLd, modified: modifiedAfterJsonLd }
  }

  const fromMicroformats = extractFromMicroformats(document)
  return {
    published: publishedAfterJsonLd ?? fromMicroformats.published,
    modified: modifiedAfterJsonLd ?? fromMicroformats.modified,
  }
}

export const extractArticleDates = (html: string): ExtractedArticleDates => {
  if (!html || !html.trim()) return { published: null, modified: null }
  const { document } = parseHTML(html)
  return extractArticleDatesFromDocument(document)
}
