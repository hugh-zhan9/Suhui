import { Readability } from "@mozilla/readability"
import chardet from "chardet"
import DOMPurify from "dompurify"
import { parseHTML } from "linkedom/worker"

import type { ArticleDatePrecision, ExtractedArticleDates } from "./article-dates"
import { extractArticleDatesFromDocument } from "./article-dates"

export type {
  ArticleDatePrecision,
  ExtractedArticleDate,
  ExtractedArticleDates,
} from "./article-dates"
export {
  extractArticleDates,
  extractArticleDatesFromDocument,
  parseStructuredArticleDate,
} from "./article-dates"

const isDev = process.env.NODE_ENV === "development"

const userAgents =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36"

// Mozilla's own video host list plus the ones this reader actually meets.
// Readability matches it unanchored, against attribute values and inner HTML.
const ALLOWED_VIDEO_HOST =
  /\/\/(www\.)?((dailymotion|youtube|youtube-nocookie|player\.vimeo|v\.qq|player\.bilibili)\.com|(archive|upload\.wikimedia)\.org|player\.twitch\.tv)/i

// The same hosts as exact embed endpoints. DOMPurify drops every iframe by
// default, which turned an article built around a video into a heading above a
// blank gap; this is what gets to stay. Anchored, because extracted markup
// comes from arbitrary pages and a substring match would accept
// `https://evil.example/?x=//player.bilibili.com/player.html`.
const VIDEO_EMBED_SRC =
  /^(?:https?:)?\/\/(?:www\.)?(?:youtube\.com\/embed\/|youtube-nocookie\.com\/embed\/|player\.bilibili\.com\/player\.html|player\.vimeo\.com\/video\/)/

const DOMPURIFY_BASE_CONFIG = {
  ADD_TAGS: ["iframe"],
  ADD_ATTR: ["allow", "allowfullscreen", "frameborder", "scrolling", "referrerpolicy", "loading"],
}

const LAZY_IMAGE_SRC_ATTRS = [
  "data-src",
  "data-lazy-src",
  "data-original",
  "data-actualsrc",
  "data-url",
] as const

const LAZY_IMAGE_SRCSET_ATTRS = ["data-srcset", "data-lazy-srcset"] as const

const INLINE_PLACEHOLDER_SRC = /^(?:data:image\/(?:svg\+xml|gif|png)|about:)/i
const SPACER_FILENAME_PATTERN =
  /^(?:(?:blank|spacer|pixel|transparent|trans|placeholder|loading|loader|lazy|lazyload|1x1|grey|gray|empty|clear|dummy)(?:[._-](?:1x1|trans|transparent|spacer|pixel|placeholder|img|image|gif|png|svg|icon))*\.(?:gif|png|svg)|(?:blank|spacer|pixel|1x1|placeholder|loading|loader|transparent)(?:[._-](?:1x1|img|image|photo|thumb|placeholder))?\.(?:webp|jpe?g)|(?:s|dot|shim)\.gif)$/i

const VALID_SRCSET_DESCRIPTOR = /^\d+(?:\.\d+)?[wx]$/i

const DEGRADED_TEXT_THRESHOLD = 400
const MIN_GALLERY_IMAGES = 2

const BOILERPLATE_CONTAINER_PATTERN =
  /(?:^|[^a-z])(?:footer|widgets?|copyright|sidebar|cookie|consent|banner)(?:$|[^a-z])/i
const BOILERPLATE_TAG_NAMES = new Set(["footer", "aside", "nav"])
const BOILERPLATE_ROLES = new Set(["contentinfo", "navigation", "complementary"])

const ARTICLE_BODY_SELECTORS = [
  "article .entry-content",
  "article .entry",
  ".entry-content",
  ".post-content",
  "main article",
  "article",
] as const

const LAYOUT_SIDEBAR_CLASS_PATTERN =
  /\b(?:has|with|no|right|left)-sidebar\b|\bsidebar-(?:right|left|none)\b/i
const LAYOUT_COMMENT_CLASS_PATTERN =
  /\b(?:comments-open|comments-closed|has-comments|allow-comments|no-comments)\b/i

type ExtractedPageMetadata = {
  title: string | null
  siteName: string | null
  byline: string | null
  excerpt: string | null
  lang: string | null
  dir: string | null
}

function wrapHtmlFragment(fragmentHtml: string): string {
  return `<!doctype html><html><body>${fragmentHtml}</body></html>`
}

function ensureFullHtmlDocument(html: string): string {
  const withoutComments = html.replaceAll(/<!--[\s\S]*?-->/g, "")
  const hasHtml = /<html[\s>]/i.test(withoutComments)
  const hasBody = /<body[\s>]/i.test(withoutComments)
  if (hasHtml && hasBody) return html
  if (hasBody) return `<!doctype html><html>${html}</html>`
  if (hasHtml) {
    if (/<\/head\s*>/i.test(html)) {
      return html.replace(/<\/head\s*>/i, "$&<body>").replace(/<\/html\s*>/i, "</body>$&")
    }
    return html.replace(/<html[^>]*>/i, "$&<body>").replace(/<\/html\s*>/i, "</body>$&")
  }
  return wrapHtmlFragment(html)
}

function createPurifier() {
  const parser = parseHTML("<!doctype html><html><head></head><body></body></html>")
  const win = Object.create(parser.window) as Window & typeof globalThis
  // linkedom/worker omits NodeFilter and document.implementation.createHTMLDocument,
  // which DOMPurify 3.x requires for `isSupported`. Without them DOMPurify returns
  // dirty HTML untouched.
  Object.defineProperty(win, "NodeFilter", {
    value: { SHOW_ELEMENT: 1, SHOW_COMMENT: 128, SHOW_TEXT: 4 },
    configurable: true,
  })
  Object.defineProperty(parser.document, "implementation", {
    value: {
      createHTMLDocument: () =>
        parseHTML("<!doctype html><html><head></head><body></body></html>").document,
    },
    configurable: true,
  })
  const purify = DOMPurify(win)
  purify.addHook("uponSanitizeElement", (node, data) => {
    if (data.tagName !== "iframe") return
    const src = (node as Element).getAttribute?.("src") ?? ""
    if (!VIDEO_EMBED_SRC.test(src)) (node as Element).remove()
  })
  return purify
}

function sanitizeFragmentHtml(fragmentHtml: string): string {
  const purify = createPurifier()
  try {
    return purify.sanitize(wrapHtmlFragment(fragmentHtml), {
      ...DOMPURIFY_BASE_CONFIG,
      FORBID_TAGS: ["style"],
      WHOLE_DOCUMENT: false,
    })
  } finally {
    purify.removeHook("uponSanitizeElement")
  }
}

function extractPageMetadataFromDocument(document: Document): ExtractedPageMetadata {
  const metaValues = new Map<string, string>()
  for (const meta of document.querySelectorAll("meta")) {
    const content = meta.getAttribute("content")?.trim()
    if (!content) continue
    const key = (meta.getAttribute("property") || meta.getAttribute("name") || "")
      .trim()
      .toLowerCase()
    if (key && !metaValues.has(key)) {
      metaValues.set(key, content)
    }
  }

  const rawArticleAuthor = metaValues.get("article:author")
  const nonUrlArticleAuthor =
    rawArticleAuthor && !/^https?:\/\//i.test(rawArticleAuthor) ? rawArticleAuthor : null
  const relAuthorText = document.querySelector('[rel="author"]')?.textContent?.trim() || null
  const validRelAuthor = relAuthorText && relAuthorText.length < 100 ? relAuthorText : null

  const title =
    metaValues.get("og:title") ||
    metaValues.get("twitter:title") ||
    document.title?.trim() ||
    document.querySelector("article h1, h1")?.textContent?.trim() ||
    null

  return {
    title,
    siteName: metaValues.get("og:site_name") || null,
    byline: metaValues.get("author") || nonUrlArticleAuthor || validRelAuthor || null,
    excerpt: metaValues.get("og:description") || metaValues.get("description") || null,
    lang: document.documentElement?.getAttribute("lang")?.trim() || null,
    dir: document.documentElement?.getAttribute("dir")?.trim() || null,
  }
}

// For avoiding xss attack from readability, the raw document string should be sanitized.
// The xss attack in electron may lead to more serious outcomes than browser environment.
// It may allows remotely execute malicious scripts in main process.
// Before the sanitizing, the DOMPurify requires a `window` environment provided by linkedom.
function sanitizeHTMLAndExtractDates(dirtyDocumentString: string): {
  sanitizedDocumentString: string
  dates: ExtractedArticleDates
  pageMeta: ExtractedPageMetadata
} {
  const parser = parseHTML(dirtyDocumentString)
  // Extract structured publish/modified dates and plain-text page metadata from raw
  // metadata before DOMPurify strips <meta> and JSON-LD scripts. Article HTML content
  // still comes exclusively from the sanitized document below.
  const dates = extractArticleDatesFromDocument(parser.document)
  const pageMeta = extractPageMetadataFromDocument(parser.document)
  const purify = createPurifier()
  try {
    // How do DOMPurify changes the origin html structure,
    // You can refer its document https://github.com/cure53/DOMPurify?tab=readme-ov-file#can-i-configure-dompurify
    const sanitizedDocumentString = purify.sanitize(ensureFullHtmlDocument(dirtyDocumentString), {
      ...DOMPURIFY_BASE_CONFIG,
      WHOLE_DOCUMENT: true,
    })
    return { sanitizedDocumentString, dates, pageMeta }
  } finally {
    purify.removeHook("uponSanitizeElement")
  }
}

function stripAsciiControlAndWhitespace(input: string): string {
  let out = ""
  for (let i = 0; i < input.length; i++) {
    const code = input.codePointAt(i) ?? 0
    if (code > 0x20) out += input[i]
  }
  return out
}

function isSafeMediaUrl(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim() ?? ""
  if (!trimmed) return false
  // Browsers strip ASCII control chars & whitespace when parsing schemes, so inspect
  // the compacted form to block obfuscated schemes like `java\tscript:`.
  const compact = stripAsciiControlAndWhitespace(trimmed)
  if (!compact) return false
  const schemeMatch = compact.match(/^([a-z][a-z0-9+.-]*):/i)
  if (schemeMatch) {
    const protocol = schemeMatch[1]!.toLowerCase()
    return protocol === "http" || protocol === "https"
  }
  const firstDelimiter = compact.search(/[/?#]/)
  const prefix = firstDelimiter === -1 ? compact : compact.slice(0, firstDelimiter)
  return !prefix.includes(":")
}

function isPlaceholderImageSrc(rawSrc: string | null | undefined): boolean {
  const trimmed = rawSrc?.trim() ?? ""
  if (!trimmed) return true
  if (INLINE_PLACEHOLDER_SRC.test(trimmed)) return true
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? ""
  const filename = withoutQuery.slice(withoutQuery.lastIndexOf("/") + 1).toLowerCase()
  return SPACER_FILENAME_PATTERN.test(filename)
}

function resolveSafeMediaUrl(baseUrl: string, rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!isSafeMediaUrl(trimmed)) return null
  const resolved = replaceRelativeAddress(baseUrl, trimmed)
  if (!resolved || !/^https?:\/\//i.test(resolved)) return null
  return resolved
}

function parseSrcsetCandidates(rawSrcset: string): Array<{ url: string; descriptor: string }> {
  const candidates: Array<{ url: string; descriptor: string }> = []
  const input = rawSrcset.trim()
  let index = 0
  const len = input.length

  while (index < len) {
    while (index < len && (input[index] === "," || (input.codePointAt(index) ?? 0) <= 0x20)) {
      index++
    }
    if (index >= len) break

    const urlStart = index
    while (index < len && (input.codePointAt(index) ?? 0) > 0x20) {
      index++
    }
    let url = input.slice(urlStart, index)

    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "")
      if (url) candidates.push({ url, descriptor: "" })
      continue
    }

    while (index < len && (input.codePointAt(index) ?? 0) <= 0x20) {
      index++
    }

    const descStart = index
    while (index < len && input[index] !== ",") {
      index++
    }
    const descriptor = input.slice(descStart, index).trim()
    if (url) candidates.push({ url, descriptor })
    if (index < len && input[index] === ",") index++
  }

  return candidates
}

function sanitizeAndResolveSrcset(baseUrl: string, rawSrcset: string): string | null {
  const parsed = parseSrcsetCandidates(rawSrcset)
  const resolved: string[] = []

  for (const { url, descriptor } of parsed) {
    if (isPlaceholderImageSrc(url)) continue
    const safeUrl = resolveSafeMediaUrl(baseUrl, url)
    if (!safeUrl) continue
    if (descriptor && !VALID_SRCSET_DESCRIPTOR.test(descriptor)) continue
    resolved.push(descriptor ? `${safeUrl} ${descriptor}` : safeUrl)
  }

  return resolved.length > 0 ? resolved.join(", ") : null
}

function promoteLazyImages(document: Document, baseUrl: string) {
  for (const img of document.querySelectorAll("img")) {
    const currentSrc = img.getAttribute("src")?.trim() ?? ""

    if (!currentSrc || isPlaceholderImageSrc(currentSrc)) {
      for (const attr of LAZY_IMAGE_SRC_ATTRS) {
        const candidate = img.getAttribute(attr)?.trim()
        if (!candidate || isPlaceholderImageSrc(candidate)) continue
        const resolved = resolveSafeMediaUrl(baseUrl, candidate)
        if (resolved) {
          img.setAttribute("src", resolved)
          break
        }
      }
    }

    const currentSrcset = img.getAttribute("srcset")?.trim() ?? ""
    let finalSrcset = currentSrcset ? sanitizeAndResolveSrcset(baseUrl, currentSrcset) : null
    if (!finalSrcset) {
      for (const attr of LAZY_IMAGE_SRCSET_ATTRS) {
        const candidateSrcset = img.getAttribute(attr)?.trim()
        if (!candidateSrcset) continue
        const resolved = sanitizeAndResolveSrcset(baseUrl, candidateSrcset)
        if (resolved) {
          finalSrcset = resolved
          break
        }
      }
    }

    if (finalSrcset) {
      img.setAttribute("srcset", finalSrcset)
    } else if (currentSrcset) {
      const hasUnsafe = parseSrcsetCandidates(currentSrcset).some(
        ({ url }) => !isPlaceholderImageSrc(url) && !isSafeMediaUrl(url),
      )
      if (hasUnsafe) img.removeAttribute("srcset")
    }

    // If src is still missing or a placeholder, promote the first safe candidate from srcset.
    const updatedSrc = img.getAttribute("src")?.trim() ?? ""
    if ((!updatedSrc || isPlaceholderImageSrc(updatedSrc)) && finalSrcset) {
      const firstFromSrcset = finalSrcset.split(",", 1)[0]?.trim().split(/\s+/, 1)[0]
      if (firstFromSrcset && /^https?:\/\//i.test(firstFromSrcset)) {
        img.setAttribute("src", firstFromSrcset)
      }
    }

    // Remove lazy attributes once inspected so Mozilla Readability's _fixLazyImages
    // cannot overwrite a real or higher-priority src, and unsafe schemes cannot linger.
    for (const attr of LAZY_IMAGE_SRC_ATTRS) {
      img.removeAttribute(attr)
    }
    for (const attr of LAZY_IMAGE_SRCSET_ATTRS) {
      img.removeAttribute(attr)
    }
  }

  for (const source of document.querySelectorAll("picture source")) {
    const currentSrcset = source.getAttribute("srcset")?.trim() ?? ""
    let finalSrcset = currentSrcset ? sanitizeAndResolveSrcset(baseUrl, currentSrcset) : null
    if (!finalSrcset) {
      for (const attr of LAZY_IMAGE_SRCSET_ATTRS) {
        const candidateSrcset = source.getAttribute(attr)?.trim()
        if (!candidateSrcset) continue
        const resolved = sanitizeAndResolveSrcset(baseUrl, candidateSrcset)
        if (resolved) {
          finalSrcset = resolved
          break
        }
      }
    }
    if (finalSrcset) source.setAttribute("srcset", finalSrcset)
    for (const attr of LAZY_IMAGE_SRCSET_ATTRS) {
      source.removeAttribute(attr)
    }
  }
}

function parsePixelDimension(raw: string | null): number | null {
  if (!raw) return null
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i)
  return match ? Number(match[1]) : null
}

function isRealContentImage(img: Element): boolean {
  const src = img.getAttribute("src")?.trim() ?? ""
  if (!src || isPlaceholderImageSrc(src) || !isSafeMediaUrl(src)) return false
  const width = parsePixelDimension(img.getAttribute("width"))
  const height = parsePixelDimension(img.getAttribute("height"))
  if ((width !== null && width <= 1) || (height !== null && height <= 1)) return false
  return true
}

function countRealImages(root: ParentNode): number {
  let count = 0
  for (const img of root.querySelectorAll("img")) {
    if (isRealContentImage(img)) count++
  }
  return count
}

function hasRealImageInHtml(html: string): boolean {
  const { document } = parseHTML(wrapHtmlFragment(html))
  return countRealImages(document) > 0
}

function isBoilerplateElement(el: Element): boolean {
  const tag = el.tagName?.toLowerCase() ?? ""
  if (BOILERPLATE_TAG_NAMES.has(tag)) return true
  const role = (el.getAttribute("role") ?? "").trim().toLowerCase()
  if (BOILERPLATE_ROLES.has(role)) return true
  const id = el.getAttribute("id") ?? ""
  const className = el.getAttribute("class") ?? ""
  return BOILERPLATE_CONTAINER_PATTERN.test(id) || BOILERPLATE_CONTAINER_PATTERN.test(className)
}

function isFooterOrWidgetMarkup(html: string): boolean {
  const { document } = parseHTML(wrapHtmlFragment(html))
  const root = document.body
  if (!root) return false

  let current: Element = root
  while (current.children.length === 1) {
    const onlyChild = current.children[0]!
    if (isBoilerplateElement(onlyChild)) return true
    const childTag = onlyChild.tagName?.toLowerCase()
    if (childTag !== "div" && childTag !== "section") break
    current = onlyChild
  }

  const meaningfulChildren = Array.from(current.children).filter(
    (child) =>
      (child.textContent ?? "").trim().length > 0 ||
      Boolean(child.querySelector("img, iframe, video")),
  )
  return (
    meaningfulChildren.length > 0 &&
    meaningfulChildren.every((child) => isBoilerplateElement(child))
  )
}

function normalizeText(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim()
}

function wasExtractedFromStrippedBoilerplate(
  parsed: ReadabilityParsed,
  cleanedCloneDoc: Document,
): boolean {
  const rawHtml = parsed.content ?? ""
  if (!rawHtml) return false
  const { document: parsedDoc } = parseHTML(wrapHtmlFragment(rawHtml))
  let longestBlock = ""
  for (const el of parsedDoc.querySelectorAll("p, li, div")) {
    const text = normalizeText(el.textContent ?? "")
    if (text.length > longestBlock.length && el.querySelectorAll("p, div").length === 0) {
      longestBlock = text
    }
  }
  const probeText = longestBlock || normalizeText(parsed.textContent ?? "")
  if (!probeText) return false
  const remainingText = normalizeText(cleanedCloneDoc.body?.textContent ?? "")
  return !remainingText.includes(probeText)
}

const LAYOUT_WRAPPER_GUARD_SELECTOR =
  "main, article .entry-content, article .entry, .entry-content, .post-content"

function isStrippableBoilerplate(el: Element): boolean {
  const tag = el.tagName?.toLowerCase() ?? ""
  if (tag === "html" || tag === "body") return false
  if (
    tag === "footer" ||
    tag === "nav" ||
    tag === "aside" ||
    tag === "script" ||
    tag === "style" ||
    tag === "noscript" ||
    tag === "template" ||
    tag === "form"
  ) {
    return true
  }

  const role = (el.getAttribute("role") ?? "").trim().toLowerCase()
  if (role === "contentinfo" || role === "navigation") return true

  const id = (el.getAttribute("id") ?? "").toLowerCase()
  const className = (el.getAttribute("class") ?? "").toLowerCase()
  const classTokens = className ? className.split(/\s+/).filter(Boolean) : []

  if (
    classTokens.some(
      (token) => token === "e3lan" || token.startsWith("e3lan-") || token.startsWith("ad-"),
    )
  ) {
    return true
  }

  const wrapsPrimaryArticle = () =>
    tag === "main" || Boolean(el.querySelector(LAYOUT_WRAPPER_GUARD_SELECTOR))

  if (id.includes("footer") || className.includes("footer") || className.includes("widget")) {
    return !wrapsPrimaryArticle()
  }
  if (className.includes("sidebar")) {
    if (
      LAYOUT_SIDEBAR_CLASS_PATTERN.test(className) &&
      (tag === "article" || wrapsPrimaryArticle() || Boolean(el.querySelector("article")))
    ) {
      return false
    }
    return !wrapsPrimaryArticle()
  }
  if (className.includes("related") || className.includes("share")) {
    if (tag === "article") return false
    return !wrapsPrimaryArticle()
  }
  if (className.includes("comment")) {
    if (tag === "article") return false
    if (
      LAYOUT_COMMENT_CLASS_PATTERN.test(className) &&
      (wrapsPrimaryArticle() || Boolean(el.querySelector("article")))
    ) {
      return false
    }
    return !wrapsPrimaryArticle()
  }

  return false
}

function stripBoilerplateElements(document: Document) {
  const toRemove: Element[] = []
  for (const el of document.querySelectorAll("*")) {
    if (isStrippableBoilerplate(el)) {
      toRemove.push(el)
    }
  }
  for (const el of toRemove) {
    el.remove()
  }
}

function findImageRichArticleCandidate(document: Document): Element | null {
  for (const selector of ARTICLE_BODY_SELECTORS) {
    let bestElement: Element | null = null
    let bestCount = MIN_GALLERY_IMAGES - 1
    for (const candidate of document.querySelectorAll(selector)) {
      const imageCount = countRealImages(candidate)
      if (imageCount > bestCount) {
        bestCount = imageCount
        bestElement = candidate
      }
    }
    if (bestElement) return bestElement
  }
  return null
}

/**
 * Decodes the response body of a `fetch` request into a string, ensuring proper character set handling.
 * @throws Will return "Failed to decode response content." if the decoding process encounters any errors.
 */
async function decodeResponseBodyChars(
  res: Response,
  report: (event: ReadabilityDiagnostic) => void,
) {
  // Read the response body as an ArrayBuffer
  const buffer = await res.arrayBuffer()
  // Step 1: Get charset from Content-Type header
  const contentType = res.headers.get("content-type")
  const httpCharset = contentType?.match(/charset=([\w-]+)/i)?.[1]
  // Step 2: Use charset from Content-Type header or fall back to chardet
  const detectedCharset = httpCharset || chardet.detect(Buffer.from(buffer)) || "utf-8"
  report({ phase: "decoding" })
  // Step 3: Decode the response body using the detected charset
  try {
    const decodedText = new TextDecoder(detectedCharset, { fatal: false }).decode(buffer)
    return decodedText
  } catch (error) {
    report({ phase: "decoding", error })
    return "Failed to decode response content."
  }
}

export type ReadabilityDiagnostic = {
  phase: "request" | "reading_response" | "decoding" | "extracting" | "completed"
  httpStatus?: number
  characters?: number
  error?: unknown
}

type ReadabilityParsed = NonNullable<ReturnType<Readability<string>["parse"]>>

const READABILITY_OPTIONS = {
  debug: isDev,
  // keep classes to set the right code language
  // https://github.com/hugh-zhan9/Follow/issues/1058
  keepClasses: true,
  // Readability drops embeds outside its own host list, which does not
  // include Bilibili, so it removed the frame the sanitizer had just kept.
  // Widening it cannot let anything new back in: sanitizeHTMLString already
  // ran and only the hosts above survive it.
  allowedVideoRegex: ALLOWED_VIDEO_HOST,
}

function attachMetadataAndDates(
  parsed: ReadabilityParsed,
  pageMeta: ExtractedPageMetadata,
  dates: ExtractedArticleDates,
) {
  return {
    ...parsed,
    title: parsed.title || pageMeta.title || "",
    byline: parsed.byline || pageMeta.byline || null,
    siteName: parsed.siteName || pageMeta.siteName || null,
    excerpt: parsed.excerpt || pageMeta.excerpt || "",
    lang: parsed.lang || pageMeta.lang || null,
    dir: parsed.dir || pageMeta.dir || null,
    publishedTime: parsed.publishedTime || dates.published?.raw || null,
    pagePublishedAt: dates.published?.timestamp ?? null,
    pagePublishedPrecision: (dates.published?.precision ?? null) as ArticleDatePrecision | null,
    pageModifiedAt: dates.modified?.timestamp ?? null,
    pageModifiedPrecision: (dates.modified?.precision ?? null) as ArticleDatePrecision | null,
  }
}

function buildRecoveredArticleResult({
  candidate,
  cloneDoc,
  parsed,
  isFooterFallback,
  pageMeta,
  dates,
}: {
  candidate: Element
  cloneDoc: Document
  parsed: ReadabilityParsed | null
  isFooterFallback: boolean
  pageMeta: ExtractedPageMetadata
  dates: ExtractedArticleDates
}) {
  const cleanedHtml = sanitizeFragmentHtml(candidate.innerHTML).trim()
  if (!cleanedHtml) return null

  const { document: fragmentDoc } = parseHTML(wrapHtmlFragment(cleanedHtml))
  const textContent = fragmentDoc.body?.textContent ?? ""

  let firstParagraph = ""
  for (const p of fragmentDoc.querySelectorAll("p")) {
    const text = p.textContent?.trim()
    if (text) {
      firstParagraph = text
      break
    }
  }

  const fallbackExcerpt =
    pageMeta.excerpt ||
    (!isFooterFallback ? parsed?.excerpt : null) ||
    firstParagraph ||
    textContent.trim().slice(0, 200) ||
    ""

  const title =
    parsed?.title ||
    pageMeta.title ||
    cloneDoc.querySelector("article h1, h1")?.textContent?.trim() ||
    ""

  const recovered: ReadabilityParsed = {
    title,
    content: cleanedHtml,
    textContent,
    length: textContent.length,
    excerpt: fallbackExcerpt,
    byline: parsed?.byline || pageMeta.byline || null,
    dir: candidate.getAttribute("dir")?.trim() || parsed?.dir || pageMeta.dir || null,
    siteName: parsed?.siteName || pageMeta.siteName || null,
    lang: candidate.getAttribute("lang")?.trim() || parsed?.lang || pageMeta.lang || null,
    publishedTime: parsed?.publishedTime || dates.published?.raw || null,
  }

  return attachMetadataAndDates(recovered, pageMeta, dates)
}

export async function readability(
  baseUrl: string,
  onDiagnostic?: (event: ReadabilityDiagnostic) => void,
) {
  let phase: ReadabilityDiagnostic["phase"] = "request"
  const report = (event: ReadabilityDiagnostic) => {
    phase = event.phase
    try {
      onDiagnostic?.(event)
    } catch {
      // Observability must not affect extraction or replace the original error.
    }
  }
  try {
    report({ phase })
    const response = await fetch(baseUrl, {
      headers: { "User-Agent": userAgents, Accept: "text/html" },
    })
    report({ phase: "reading_response", httpStatus: response.status })
    const dirtyDocumentString = await decodeResponseBodyChars(response, report)
    report({ phase: "extracting", characters: dirtyDocumentString.length })
    const parsedUrl = new URL(baseUrl)
    const safeBaseUrl = `${parsedUrl.origin}${parsedUrl.pathname}`
    const result = readabilityFromHtml(safeBaseUrl, dirtyDocumentString)
    report({ phase: "completed", characters: result?.content?.length ?? 0 })
    return result
  } catch (error) {
    report({ phase, error })
    throw error
  }
}

/** Extract without making another network request; callers own URL and response validation. */
export function readabilityFromHtml(baseUrl: string, dirtyDocumentString: string) {
  const { sanitizedDocumentString, dates, pageMeta } =
    sanitizeHTMLAndExtractDates(dirtyDocumentString)

  // FIXME: linkedom does not handle relative addresses in strings. Refer to
  // @see https://github.com/WebReflection/linkedom/issues/153
  // JSDOM handles it correctly, but JSDOM introduces canvas binding.
  const { document } = parseHTML(sanitizedDocumentString)

  promoteLazyImages(document, baseUrl)

  document.querySelectorAll("a").forEach((a) => {
    const href = a.getAttribute("href")?.trim()
    if (href) a.setAttribute("href", replaceRelativeAddress(baseUrl, href))
  })
  ;(["img", "audio", "video"] as const).forEach((tag) => {
    document.querySelectorAll(tag).forEach((el) => {
      const src = el.getAttribute("src")?.trim()
      if (src) el.setAttribute("src", replaceRelativeAddress(baseUrl, src))
    })
  })

  // Snapshot the prepared DOM before Mozilla Readability mutates it in-place.
  const preparedDocumentHtml = document.toString()

  const reader = new Readability(document, READABILITY_OPTIONS)
  const parsed = reader.parse()

  const parsedTextLength = (parsed?.textContent ?? "").trim().length
  const parsedHasRealImage = parsed?.content ? hasRealImageInHtml(parsed.content) : false
  const isPotentiallyDegraded =
    !parsed || (!parsedHasRealImage && parsedTextLength < DEGRADED_TEXT_THRESHOLD)

  if (!isPotentiallyDegraded) {
    return attachMetadataAndDates(parsed, pageMeta, dates)
  }

  const { document: cloneDoc } = parseHTML(preparedDocumentHtml)
  stripBoilerplateElements(cloneDoc)
  const isFooterFallback = Boolean(
    parsed?.content &&
    (isFooterOrWidgetMarkup(parsed.content) ||
      wasExtractedFromStrippedBoilerplate(parsed, cloneDoc)),
  )

  const galleryCandidate = findImageRichArticleCandidate(cloneDoc)
  if (galleryCandidate) {
    const recovered = buildRecoveredArticleResult({
      candidate: galleryCandidate,
      cloneDoc,
      parsed,
      isFooterFallback,
      pageMeta,
      dates,
    })
    if (recovered) return recovered
  }

  if (isFooterFallback) {
    const retried = new Readability(cloneDoc, READABILITY_OPTIONS).parse()
    if (retried && !(retried.content && isFooterOrWidgetMarkup(retried.content))) {
      return attachMetadataAndDates(retried, pageMeta, dates)
    }
    return null
  }

  if (!parsed) return null
  return attachMetadataAndDates(parsed, pageMeta, dates)
}

const replaceRelativeAddress = (baseUrl: string, url: string) => {
  const trimmed = url.trim()
  if (!trimmed) return ""
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed
  }
  try {
    return new URL(trimmed, baseUrl).href
  } catch {
    return trimmed
  }
}
