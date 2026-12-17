import { createHash } from "node:crypto"

type ParsedItem = {
  title: string
  url: string
  content: string
  description: string
  guid: string
  author: string
  publishedAt: number
}

export type ParsedFeed = {
  title: string
  description: string
  siteUrl: string
  image: string
  items: ParsedItem[]
}

const normalizeWhitespace = (value: string) => value.replaceAll(/\s+/g, " ").trim()

const decodeNumericEntities = (value: string) =>
  value
    .replaceAll(/&#(\d+);/g, (_, dec) => {
      const codePoint = Number.parseInt(dec, 10)
      return codePoint > 0x10ffff ? _ : String.fromCodePoint(codePoint)
    })
    .replaceAll(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const codePoint = Number.parseInt(hex, 16)
      return codePoint > 0x10ffff ? _ : String.fromCodePoint(codePoint)
    })

const decodeEntities = (value: string) =>
  decodeNumericEntities(
    value
      .replaceAll("&nbsp;", " ")
      .replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'"),
  )

const decodeEntitiesDeep = (value: string, maxDepth = 4) => {
  let current = value || ""
  for (let index = 0; index < maxDepth; index += 1) {
    const next = decodeEntities(current)
    if (next === current) break
    current = next
  }
  return current
}

const RSS_TIMEZONE_ABBREVIATIONS: Record<string, string> = {
  UTC: "+0000",
  GMT: "+0000",
  HKT: "+0800",
  CST: "+0800",
  JST: "+0900",
  KST: "+0900",
  SGT: "+0800",
}

const stripHtml = (value: string) =>
  value
    .replaceAll(/<script[\s\S]*?<\/script>/gi, " ")
    .replaceAll(/<style[\s\S]*?<\/style>/gi, " ")
    .replaceAll(/<[^>]+>/g, " ")

const toPlainText = (value: string) =>
  normalizeWhitespace(decodeEntitiesDeep(stripHtml(value || "")))

const removeTitlePrefix = (title: string, text: string) => {
  const normalizedTitle = normalizeWhitespace(title)
  const normalizedText = normalizeWhitespace(text)
  if (!normalizedTitle || !normalizedText) return normalizedText

  if (normalizedText === normalizedTitle) return ""

  const escapedTitle = normalizedTitle.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const prefix = new RegExp(`^${escapedTitle}[\\s:：\\-—|·,，。!?！？]*`, "i")
  return normalizeWhitespace(normalizedText.replace(prefix, ""))
}

const pickDescription = (title: string, ...candidates: Array<string | null | undefined>) => {
  for (const candidate of candidates) {
    const plain = toPlainText(candidate || "")
    if (!plain) continue

    const withoutTitle = removeTitlePrefix(title, plain)
    return withoutTitle || plain
  }
  return ""
}

const normalizeTimestampString = (raw: string) => {
  const decoded = decodeEntitiesDeep(raw).trim()
  if (!decoded) return ""

  return decoded.replace(/\b([A-Z]{2,5})\b$/, (abbr) => RSS_TIMEZONE_ABBREVIATIONS[abbr] || abbr)
}

const pickTimestamp = (raw: string) => {
  if (!raw) return 0
  const normalized = normalizeTimestampString(raw)
  if (!normalized) return 0
  // Some feeds localize pubDate, e.g. Lynan's "7 月 15 日，2026".
  // Date-only values use UTC midnight; reject calendar overflow rather than inventing a date.
  const localized = normalized.match(/^(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*[，,]\s*(\d{4})$/)
  if (localized) {
    const [, monthText, dayText, yearText] = localized
    const year = Number(yearText)
    const month = Number(monthText)
    const day = Number(dayText)
    const date = new Date(Date.UTC(year, month - 1, day))
    return date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
      ? date.getTime()
      : 0
  }
  const timestamp = new Date(normalized).getTime()
  return Number.isNaN(timestamp) ? 0 : timestamp
}

const cleanupTagText = (value: string) => {
  return value
    .replaceAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replaceAll(/<!--([\s\S]*?)-->/g, "")
    .trim()
}

const escapeTagName = (name: string) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")

const findTagText = (xml: string, tagNames: string[], html = false) => {
  for (const name of tagNames) {
    const escaped = escapeTagName(name)
    const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i"))
    if (match?.[1]) {
      const text = cleanupTagText(match[1])
      // CDATA can already contain renderable HTML with its own escaped text.
      if (!html || (match[1].includes("<![CDATA[") && /<\/?[a-z][\w:-]*(?=[\s/>])/i.test(text))) {
        return text
      }
      return decodeEntitiesDeep(text)
    }
  }
  return ""
}

const findBlocks = (xml: string, tagName: string) => {
  const escaped = escapeTagName(tagName)
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "gi")
  const result: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    if (match[1]) result.push(match[1])
  }
  return result
}

const parseAttributes = (raw: string) => {
  const attrs: Record<string, string> = {}
  const re = /([:@\w-]+)\s*=\s*(["'])(.*?)\2/g
  let match: RegExpExecArray | null
  while ((match = re.exec(raw))) {
    const key = match[1]
    if (!key) continue
    attrs[key] = decodeEntitiesDeep(match[3] || "")
  }
  return attrs
}

const findLinkHref = (xml: string, preferredRel?: string) => {
  const re = /<link\b([^>]*)>/gi
  let firstHref = ""
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    const attrs = parseAttributes(match[1] || "")
    const href = attrs.href?.trim()
    if (!href) continue
    if (!firstHref) firstHref = href
    if (!preferredRel || attrs.rel === preferredRel) return href
  }
  return firstHref
}

const RSS_TIME_TAGS = ["pubDate", "dc:date", "date", "published", "updated", "isoDate"] as const
const ATOM_TIME_TAGS = ["published", "updated", "dc:date", "date"] as const

const parseRss = (channelXml: string): ParsedFeed => {
  const title = decodeEntitiesDeep(findTagText(channelXml, ["title"]))
  const description = pickDescription(title, findTagText(channelXml, ["description"]))
  const siteUrl = decodeEntities(findTagText(channelXml, ["link"]))
  const imageBlock = findBlocks(channelXml, "image")[0] || ""
  const image = findTagText(imageBlock, ["url"]) || findTagText(channelXml, ["logo"])

  const items: ParsedItem[] = findBlocks(channelXml, "item").map((itemXml) => {
    const itemTitle = decodeEntitiesDeep(findTagText(itemXml, ["title"]))
    const rawDescription = findTagText(itemXml, ["description"], true)
    const rawContent =
      findTagText(itemXml, ["content:encoded", "encoded", "content"], true) || rawDescription

    const url = decodeEntities(findTagText(itemXml, ["link"]))
    const guid =
      findTagText(itemXml, ["guid", "id"]) ||
      url ||
      `hash:${createHash("sha1")
        .update(JSON.stringify([itemTitle, rawContent]))
        .digest("hex")}`
    const author = decodeEntitiesDeep(findTagText(itemXml, ["dc:creator", "author", "name"]))
    const pubDate = findTagText(itemXml, [...RSS_TIME_TAGS])

    return {
      title: itemTitle || "",
      url: url || "",
      content: rawContent || "",
      description: pickDescription(itemTitle || "", rawDescription, rawContent),
      guid,
      author: author || "",
      publishedAt: pickTimestamp(pubDate),
    }
  })

  return { title, description, siteUrl, image, items }
}

const parseAtom = (feedXml: string): ParsedFeed => {
  const title = decodeEntitiesDeep(findTagText(feedXml, ["title"]))
  const description = pickDescription(title, findTagText(feedXml, ["subtitle"]))
  const siteUrl = findLinkHref(feedXml, "alternate") || findTagText(feedXml, ["link"])
  const image = findTagText(feedXml, ["logo"])

  const items: ParsedItem[] = findBlocks(feedXml, "entry").map((entryXml) => {
    const itemTitle = decodeEntitiesDeep(findTagText(entryXml, ["title"]))
    const rawSummary = findTagText(entryXml, ["summary"], true)
    const rawContent = findTagText(entryXml, ["content"], true) || rawSummary
    const url = findLinkHref(entryXml, "alternate") || findTagText(entryXml, ["link"])
    const guid =
      findTagText(entryXml, ["id", "guid"]) ||
      url ||
      `hash:${createHash("sha1")
        .update(JSON.stringify([itemTitle, rawContent]))
        .digest("hex")}`
    const authorBlock = findBlocks(entryXml, "author")[0] || ""
    const author = decodeEntitiesDeep(findTagText(authorBlock || entryXml, ["name", "author"]))
    const pubDate = findTagText(entryXml, [...ATOM_TIME_TAGS])

    return {
      title: itemTitle || "",
      url: url || "",
      content: rawContent || "",
      description: pickDescription(itemTitle || "", rawSummary, rawContent),
      guid,
      author: author || "",
      publishedAt: pickTimestamp(pubDate),
    }
  })

  return { title, description, siteUrl, image, items }
}

export const parseRssFeed = (xml: string): ParsedFeed => {
  const input = (xml || "").trim()
  if (!input.startsWith("<") || !input.includes(">")) {
    throw new Error("Invalid feed XML")
  }

  const channelXml = findBlocks(input, "channel")[0]
  if (channelXml) return parseRss(channelXml)

  const feedXml = findBlocks(input, "feed")[0]
  if (feedXml) return parseAtom(feedXml)

  throw new Error("Unsupported feed format")
}
