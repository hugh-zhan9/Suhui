import { Readability } from "@mozilla/readability"
import chardet from "chardet"
import DOMPurify from "dompurify"
import { parseHTML } from "linkedom/worker"

import type { ArticleDatePrecision, ExtractedArticleDates } from "./article-dates"
import { extractArticleDatesFromDocument } from "./article-dates"
import {
  computePageContentSignature,
  discoverArticlePaginationWithBar,
  isEquivalentArticleHost,
  matchArticleSubpageUrl,
  MAX_ARTICLE_PAGES,
  PAGINATION_CONCURRENCY,
  PAGINATION_TOTAL_BUDGET_MS,
  stripArticlePaginationFromHtml,
  stripDuplicateSubpageTitleHeading,
  SUBPAGE_FETCH_TIMEOUT_MS,
} from "./pagination"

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

const SKIP_LINK_ID_PATTERN = /^skip[-_]?(?:to[-_]?)?(?:main[-_]?)?(?:content|nav|link)$/i
const SKIP_LINK_TEXT_PATTERN = /^skip\s+to\s+(?:main\s+)?content$/i
const SR_ONLY_CLASS_TOKEN_PATTERN = /(?:^|:)(?:sr-only|visually-hidden|screen-reader-text)$/i
const NAV_CONTROL_ID_PATTERN = /^(?:back-button|back-to-top|post-fab)$/i
const NAV_CONTROL_CLASS_TOKENS = new Set([
  "back-button",
  "back-to-top",
  "post-fab",
  "add-comment-btn",
  "skip-link",
  "skip-to-content",
])
const STANDALONE_COMMENT_CTA_TEXT_PATTERN =
  /^(?:(?:add|leave|post|write|view)\s+(?:a\s+|your\s+)?comments?|comment\s+on\s+github|(?:添加|发表|写|查看)评论)$/i
const COMMENT_CTA_HASH_PATTERN = /#(?:new_comment_field|respond|leave-a-comment|comment-form)$/i
const HEADING_ANCHOR_ONLY_TEXT_PATTERN = /^[#¶§]*$/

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
  // DOMPurify caches `Element.prototype.{parentNode,remove,cloneNode}` and invokes
  // them via `.call(node)` on Comment/Text nodes as well as Elements. In linkedom,
  // `parentNode` is an own instance property (not on prototypes) and Element's
  // `remove`/`cloneNode` read internal `[END]` markers that CharacterData nodes lack,
  // throwing `TypeError` on any HTML comment or unwrapped text node. Shim only the
  // temporary purifier window without mutating linkedom's global prototypes.
  const RealElement = parser.window.Element
  const RealCharacterData = parser.window.CharacterData
  const RealComment = parser.window.Comment
  const RealText = parser.window.Text
  const RealNode = parser.window.Node
  const realElementRemove = RealElement.prototype.remove
  const realCharacterDataRemove = RealCharacterData?.prototype?.remove
  const realElementCloneNode = RealElement.prototype.cloneNode
  const realCommentCloneNode = RealComment?.prototype?.cloneNode
  const realTextCloneNode = RealText?.prototype?.cloneNode
  const realNodeCloneNode = RealNode?.prototype?.cloneNode

  const elementProtoShim = Object.create(RealElement.prototype)
  Object.defineProperties(elementProtoShim, {
    parentNode: {
      get(this: Node) {
        return Object.getOwnPropertyDescriptor(this, "parentNode")?.value ?? null
      },
      configurable: true,
    },
    remove: {
      value(this: ChildNode) {
        if (this instanceof RealElement) return realElementRemove.call(this)
        if (realCharacterDataRemove && (this.nodeType === 3 || this.nodeType === 8)) {
          return realCharacterDataRemove.call(this)
        }
        const parent = Object.getOwnPropertyDescriptor(this, "parentNode")?.value as Node | null
        if (parent) parent.removeChild(this)
      },
      configurable: true,
    },
    cloneNode: {
      value(this: Node, deep?: boolean) {
        if (this instanceof RealElement) return realElementCloneNode.call(this, deep)
        if (this.nodeType === 8 && realCommentCloneNode)
          return realCommentCloneNode.call(this, deep)
        if (this.nodeType === 3 && realTextCloneNode) return realTextCloneNode.call(this, deep)
        if (realNodeCloneNode) return realNodeCloneNode.call(this, deep)
        return this.cloneNode(deep)
      },
      configurable: true,
    },
  })

  function ShimElement() {}
  ShimElement.prototype = elementProtoShim
  Object.defineProperty(ShimElement, Symbol.hasInstance, {
    value: (instance: unknown) => instance instanceof RealElement,
  })
  Object.defineProperty(win, "Element", {
    value: ShimElement,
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
      img.removeAttribute("srcset")
    }

    // If src is still missing or a placeholder, promote the first safe candidate from srcset.
    const updatedSrc = img.getAttribute("src")?.trim() ?? ""
    if ((!updatedSrc || isPlaceholderImageSrc(updatedSrc)) && finalSrcset) {
      const firstFromSrcset = parseSrcsetCandidates(finalSrcset)[0]?.url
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
    if (finalSrcset) {
      source.setAttribute("srcset", finalSrcset)
    } else if (currentSrcset) {
      source.removeAttribute("srcset")
    }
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

  const wrapsPrimaryArticle = () =>
    tag === "main" || Boolean(el.querySelector(LAYOUT_WRAPPER_GUARD_SELECTOR))

  if (
    classTokens.some(
      (token) => token === "e3lan" || token.startsWith("e3lan-") || token.startsWith("ad-"),
    )
  ) {
    if (tag === "article") return false
    return !wrapsPrimaryArticle() && !el.querySelector("article")
  }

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

function stripAuxiliaryChrome(document: Document, baseUrl: string) {
  let basePath = ""
  try {
    const parsed = new URL(baseUrl)
    basePath = `${parsed.origin}${parsed.pathname}`
  } catch {
    basePath = ""
  }

  const toRemove: Element[] = []
  for (const el of document.querySelectorAll("*")) {
    const tag = el.tagName?.toLowerCase() ?? ""
    if (tag === "html" || tag === "body" || tag === "article" || tag === "main") continue

    const id = (el.getAttribute("id") ?? "").trim()
    const classTokens = (el.getAttribute("class") ?? "").trim().split(/\s+/).filter(Boolean)
    const lowerTokens = classTokens.map((token) => token.toLowerCase())

    // 1. Off-screen accessibility skip links (e.g. "Skip to content")
    if (tag === "a") {
      const href = (el.getAttribute("href") ?? "").trim()
      const text = normalizeText(el.textContent ?? "")
      const isHashTarget =
        href.startsWith("#") || (Boolean(basePath) && href.startsWith(`${basePath}#`))
      if (
        SKIP_LINK_ID_PATTERN.test(id) ||
        lowerTokens.includes("skip-link") ||
        lowerTokens.includes("skip-to-content") ||
        (isHashTarget && SKIP_LINK_TEXT_PATTERN.test(text))
      ) {
        toRemove.push(el)
        continue
      }
    }

    // 2. Screen-reader-only helper nodes (only short non-container elements)
    if (
      (tag === "span" || tag === "a" || tag === "button" || tag === "p" || tag === "div") &&
      classTokens.some((token) => SR_ONLY_CLASS_TOKEN_PATTERN.test(token)) &&
      !el.querySelector("article, main, img, video, iframe, pre, table, ul, ol") &&
      normalizeText(el.textContent ?? "").length <= 120
    ) {
      toRemove.push(el)
      continue
    }

    // 3. Page navigation controls & comment CTA buttons (e.g. "Go back", back-to-top FAB, "Add comment")
    if (
      NAV_CONTROL_ID_PATTERN.test(id) ||
      lowerTokens.some((token) => NAV_CONTROL_CLASS_TOKENS.has(token))
    ) {
      if (!el.querySelector("article, main")) {
        toRemove.push(el)
        continue
      }
    }

    // 4. Standalone comment CTA links/buttons regardless of CSS class names
    if ((tag === "a" || tag === "button") && !el.querySelector("img, picture, video")) {
      const text = normalizeText(el.textContent ?? "")
      const href = (el.getAttribute("href") ?? "").trim()
      const matchesCta =
        STANDALONE_COMMENT_CTA_TEXT_PATTERN.test(text) ||
        (tag === "a" && text.length <= 40 && COMMENT_CTA_HASH_PATTERN.test(href))
      if (matchesCta) {
        const parent = el.parentElement
        const parentTag = parent?.tagName?.toLowerCase() ?? ""
        const parentText = normalizeText(parent?.textContent ?? "")
        // Only strip when standalone in its container, never an inline link inside a prose sentence.
        if (parent && parentTag !== "article" && parentTag !== "main" && parentText === text) {
          toRemove.push(el)
        }
      }
    }
  }

  for (const el of toRemove) {
    const parent = el.parentElement
    el.remove()
    if (
      parent &&
      (parent.tagName?.toLowerCase() === "div" || parent.tagName?.toLowerCase() === "p") &&
      normalizeText(parent.textContent ?? "").length === 0 &&
      !parent.querySelector("img, video, iframe, audio, picture, svg, hr")
    ) {
      parent.remove()
    }
  }
}

function hasLeakedPageChrome(html: string): boolean {
  const { document } = parseHTML(wrapHtmlFragment(html))
  if (document.querySelector("header, #skip-to-content, #back-button")) {
    return true
  }
  const mainEl = document.querySelector("main")
  const articleEl = document.querySelector("article")
  if (mainEl && articleEl && mainEl.contains(articleEl)) {
    const mainText = normalizeText(mainEl.textContent ?? "")
    const articleText = normalizeText(articleEl.textContent ?? "")
    if (articleText.length > 0 && mainText.length > articleText.length) {
      return true
    }
    if (
      Array.from(mainEl.children).some(
        (child) =>
          child !== articleEl &&
          !child.contains(articleEl) &&
          child.tagName?.toLowerCase() === "hr",
      )
    ) {
      return true
    }
  }
  return false
}

function findUniqueArticleCandidate(document: Document): Element | null {
  for (const selector of ARTICLE_BODY_SELECTORS) {
    const matches = Array.from(document.querySelectorAll(selector))
    if (matches.length !== 1) continue
    const candidate = matches[0]!
    const textLength = normalizeText(candidate.textContent ?? "").length
    if (textLength >= 20 || countRealImages(candidate) > 0) {
      return candidate
    }
  }
  return null
}

function isReactionCountsText(text: string): boolean {
  if (!text || text.length > 200) return false
  if (!/\d/.test(text)) return false
  // Exclude regular prose headings/paragraphs containing letters in any script.
  return !/\p{L}/u.test(text)
}

function findNextSignificantSibling(node: Element): Element | null {
  let cursor = node.nextSibling
  while (cursor) {
    if (cursor.nodeType === 3) {
      if (normalizeText(cursor.textContent ?? "").length > 0) return null
    } else if (cursor.nodeType === 1) {
      return cursor as Element
    }
    cursor = cursor.nextSibling
  }
  return null
}

function normalizeExtractedArticleHtml(html: string): {
  content: string
  textContent: string
  length: number
} {
  const { document } = parseHTML(wrapHtmlFragment(html))

  // 1. Strip empty or permalink-symbol-only heading anchor links (e.g. `#`, `¶`)
  for (const link of Array.from(document.querySelectorAll("h1 a, h2 a, h3 a, h4 a, h5 a, h6 a"))) {
    if (link.querySelector("img, svg, picture, video")) continue
    const text = normalizeText(link.textContent ?? "")
    if (HEADING_ANCHOR_ONLY_TEXT_PATTERN.test(text)) {
      link.remove()
    }
  }

  // 2. Compact trailing "Reactions" heading + emoji counts into a single semantic meta paragraph
  for (const heading of Array.from(document.querySelectorAll("h2, h3, h4, h5, h6"))) {
    const id = (heading.getAttribute("id") ?? "").trim().toLowerCase()
    const headingText = normalizeText(heading.textContent ?? "")
    if (id !== "reactions" && headingText.toLowerCase() !== "reactions") continue

    const nextEl = findNextSignificantSibling(heading)
    if (!nextEl) continue
    const nextTag = nextEl.tagName?.toLowerCase() ?? ""
    if (nextTag !== "p" && nextTag !== "div") continue

    const countsText = normalizeText(nextEl.textContent ?? "")
    if (!isReactionCountsText(countsText)) continue

    const metaParagraph = document.createElement("p")
    metaParagraph.setAttribute("data-suhui-article-meta", "reactions")
    const label = document.createElement("strong")
    label.textContent = headingText || "Reactions"
    metaParagraph.append(label)
    metaParagraph.append(document.createTextNode(` ${countsText}`))

    heading.replaceWith(metaParagraph)
    nextEl.remove()
  }

  // 3. Remove empty decorative <header> elements left behind after stripping navigation
  for (const header of Array.from(document.querySelectorAll("header"))) {
    if (
      normalizeText(header.textContent ?? "").length === 0 &&
      !header.querySelector("img, video, iframe, audio, picture")
    ) {
      header.remove()
    }
  }

  const content = (document.body?.innerHTML ?? html).trim()
  const textContent = document.body?.textContent ?? ""
  return {
    content,
    textContent,
    length: textContent.length,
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
  const normalized = parsed.content ? normalizeExtractedArticleHtml(parsed.content) : null
  return {
    ...parsed,
    ...(normalized
      ? {
          content: normalized.content,
          textContent: normalized.textContent,
          length: normalized.length,
        }
      : {}),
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

const EMPTY_PAGE_SIGNATURE = JSON.stringify(["", []])
const noopDiagnostic = () => {}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

function resolveSameSiteEffectiveUrl(baseUrl: string, responseUrl: string): URL {
  const requestedUrl = new URL(baseUrl)
  let effectiveUrl = new URL(requestedUrl.href)
  if (responseUrl) {
    try {
      const redirected = new URL(responseUrl)
      const isHttpsDowngrade = requestedUrl.protocol === "https:" && redirected.protocol === "http:"
      if (
        (redirected.protocol === "http:" || redirected.protocol === "https:") &&
        !isHttpsDowngrade &&
        isEquivalentArticleHost(requestedUrl, redirected)
      ) {
        effectiveUrl = redirected
      }
    } catch {
      // Keep requestedUrl when response.url is not a valid absolute URL.
    }
  }
  effectiveUrl.username = ""
  effectiveUrl.password = ""
  effectiveUrl.hash = ""
  return effectiveUrl
}

function unwrapReadabilityPageWrapper(html: string): { isWrapped: boolean; innerHtml: string } {
  const trimmed = html.trim()
  if (!trimmed) return { isWrapped: false, innerHtml: "" }
  const { document } = parseHTML(wrapHtmlFragment(trimmed))
  const body = document.body
  if (!body || body.children.length !== 1) {
    return { isWrapped: false, innerHtml: trimmed }
  }
  const onlyChild = body.children[0]!
  if (
    onlyChild.tagName?.toLowerCase() === "div" &&
    onlyChild.getAttribute("id") === "readability-page-1"
  ) {
    return { isWrapped: true, innerHtml: onlyChild.innerHTML.trim() }
  }
  return { isWrapped: false, innerHtml: trimmed }
}

function mergeDiscoveredSubpages(target: Map<number, string>, source: Map<number, string>): void {
  for (const [pageNum, url] of source) {
    if (!target.has(pageNum)) {
      target.set(pageNum, url)
    }
  }
}

async function fetchAndExtractSubpage({
  pageNum,
  subUrl,
  effectiveArticleUrl,
  timeoutMs,
}: {
  pageNum: number
  subUrl: string
  effectiveArticleUrl: string
  timeoutMs: number
}): Promise<
  | { ok: false; pageNum: number; transient: boolean }
  | { ok: true; pageNum: number; content: string; discovered: Map<number, string> }
> {
  const controller = new AbortController()
  const timer = setTimeout(
    () => {
      controller.abort(new Error(`Sub-page ${pageNum} fetch timed out`))
    },
    Math.max(1, timeoutMs),
  )

  try {
    const requestedSubUrl = new URL(subUrl)
    const subResponse = await fetch(subUrl, {
      headers: { "User-Agent": userAgents, Accept: "text/html" },
      signal: controller.signal,
    })
    if (!subResponse.ok) {
      return { ok: false, pageNum, transient: isTransientHttpStatus(subResponse.status) }
    }

    let subEffectiveUrl = new URL(subUrl)
    if (subResponse.url) {
      try {
        const redirected = new URL(subResponse.url)
        const isHttpsDowngrade =
          requestedSubUrl.protocol === "https:" && redirected.protocol === "http:"
        if (
          (redirected.protocol !== "http:" && redirected.protocol !== "https:") ||
          isHttpsDowngrade ||
          matchArticleSubpageUrl(effectiveArticleUrl, redirected.href) !== pageNum
        ) {
          return { ok: false, pageNum, transient: false }
        }
        subEffectiveUrl = redirected
      } catch {
        return { ok: false, pageNum, transient: false }
      }
    }
    subEffectiveUrl.username = ""
    subEffectiveUrl.password = ""
    subEffectiveUrl.hash = ""

    const safeSubBaseUrl = `${subEffectiveUrl.origin}${subEffectiveUrl.pathname}`
    const subDirtyHtml = await decodeResponseBodyChars(subResponse, noopDiagnostic)
    const extracted = extractSinglePageFromHtml(safeSubBaseUrl, subDirtyHtml, effectiveArticleUrl)
    if (!extracted.result?.content) {
      return { ok: false, pageNum, transient: false }
    }

    return {
      ok: true,
      pageNum,
      content: extracted.result.content,
      discovered: extracted.discoveredSubpages,
    }
  } catch {
    return { ok: false, pageNum, transient: true }
  } finally {
    clearTimeout(timer)
  }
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

    const effectiveUrl = resolveSameSiteEffectiveUrl(baseUrl, response.url)
    const effectiveArticleUrl = effectiveUrl.href
    const safeBaseUrl = `${effectiveUrl.origin}${effectiveUrl.pathname}`

    const page1 = extractSinglePageFromHtml(safeBaseUrl, dirtyDocumentString, effectiveArticleUrl)
    const page1Result = page1.result
    if (!page1Result || page1.discoveredSubpages.size === 0) {
      report({ phase: "completed", characters: page1Result?.content?.length ?? 0 })
      return page1Result
    }

    const visitedUrls = new Set<string>([effectiveArticleUrl])
    const attemptedPageNumbers = new Set<number>([1])
    const queuedSubpages = new Map<number, string>()
    for (const [pageNum, url] of page1.discoveredSubpages) {
      if (pageNum >= 2 && !visitedUrls.has(url)) {
        queuedSubpages.set(pageNum, url)
      }
    }

    const page1Content = page1Result.content ?? ""
    const page1Stripped = stripArticlePaginationFromHtml(page1Content, effectiveArticleUrl)
    const acceptedPages = new Map<number, string>([[1, page1Stripped.html]])
    const acceptedSignatures = new Set<string>([computePageContentSignature(page1Stripped.html)])
    const page1WithoutTitle = stripDuplicateSubpageTitleHeading(
      page1Stripped.html,
      page1Result.title,
    )
    if (page1WithoutTitle !== page1Stripped.html) {
      const bodySig = computePageContentSignature(page1WithoutTitle)
      if (bodySig !== EMPTY_PAGE_SIGNATURE) {
        acceptedSignatures.add(bodySig)
      }
    }

    const deadlineMs = Date.now() + PAGINATION_TOTAL_BUDGET_MS
    let hadTransientSubpageFailure = false

    while (queuedSubpages.size > 0 && attemptedPageNumbers.size < MAX_ARTICLE_PAGES) {
      const remainingBudgetMs = deadlineMs - Date.now()
      if (remainingBudgetMs <= 0) {
        hadTransientSubpageFailure = true
        break
      }

      const remainingSlots = MAX_ARTICLE_PAGES - attemptedPageNumbers.size
      const batch = Array.from(queuedSubpages.entries())
        .sort((a, b) => a[0] - b[0])
        .slice(0, Math.min(PAGINATION_CONCURRENCY, remainingSlots))

      for (const [pageNum, subUrl] of batch) {
        queuedSubpages.delete(pageNum)
        attemptedPageNumbers.add(pageNum)
        visitedUrls.add(subUrl)
      }

      const batchResults = await Promise.all(
        batch.map(([pageNum, subUrl]) =>
          fetchAndExtractSubpage({
            pageNum,
            subUrl,
            effectiveArticleUrl,
            timeoutMs: Math.min(SUBPAGE_FETCH_TIMEOUT_MS, remainingBudgetMs),
          }),
        ),
      )

      batchResults.sort((a, b) => a.pageNum - b.pageNum)
      for (const subResult of batchResults) {
        if (!subResult.ok) {
          if (subResult.transient) {
            hadTransientSubpageFailure = true
          }
          continue
        }

        for (const [newPageNum, newUrl] of subResult.discovered) {
          if (
            newPageNum >= 2 &&
            !attemptedPageNumbers.has(newPageNum) &&
            !queuedSubpages.has(newPageNum) &&
            !visitedUrls.has(newUrl)
          ) {
            queuedSubpages.set(newPageNum, newUrl)
          }
        }

        const { html: withoutBar } = stripArticlePaginationFromHtml(
          subResult.content,
          effectiveArticleUrl,
          { allowFirstPageOnlyBar: true },
        )
        const cleanedSubHtml = stripDuplicateSubpageTitleHeading(withoutBar, page1Result.title)
        const sig = computePageContentSignature(cleanedSubHtml)
        if (sig === EMPTY_PAGE_SIGNATURE || acceptedSignatures.has(sig)) {
          continue
        }
        acceptedSignatures.add(sig)
        acceptedPages.set(subResult.pageNum, cleanedSubHtml)
      }
    }

    const sortedPages = Array.from(acceptedPages.entries()).sort((a, b) => a[0] - b[0])
    const page1Unwrapped = unwrapReadabilityPageWrapper(sortedPages[0]![1])
    const fragments = sortedPages
      .map(([, fragment]) => unwrapReadabilityPageWrapper(fragment).innerHtml)
      .filter(Boolean)

    const retainedBarCandidate = page1Stripped.strippedBarHtml ?? page1.discoveredBarHtml
    if (hadTransientSubpageFailure && retainedBarCandidate) {
      const sanitizedBar = sanitizeFragmentHtml(retainedBarCandidate).trim()
      if (sanitizedBar) {
        fragments.push(sanitizedBar)
      }
    }

    const combinedInner = fragments.join("\n")
    const mergedHtml = page1Unwrapped.isWrapped
      ? `<div id="readability-page-1" class="page">${combinedInner}</div>`
      : combinedInner

    const normalized = normalizeExtractedArticleHtml(mergedHtml)
    const finalResult = {
      ...page1Result,
      content: normalized.content,
      textContent: normalized.textContent,
      length: normalized.length,
    }

    report({ phase: "completed", characters: finalResult.content.length })
    return finalResult
  } catch (error) {
    report({ phase, error })
    throw error
  }
}

/** Extract without making another network request; callers own URL and response validation. */
export function readabilityFromHtml(baseUrl: string, dirtyDocumentString: string) {
  return extractSinglePageFromHtml(baseUrl, dirtyDocumentString).result
}

function extractSinglePageFromHtml(
  baseUrl: string,
  dirtyDocumentString: string,
  paginationDiscoveryUrl?: string,
) {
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

  stripAuxiliaryChrome(document, baseUrl)

  const preparedDiscovery = paginationDiscoveryUrl
    ? discoverArticlePaginationWithBar(document, paginationDiscoveryUrl)
    : { subpages: new Map<number, string>(), firstBarHtml: null }
  const discoveredSubpages = preparedDiscovery.subpages
  let discoveredBarHtml = preparedDiscovery.firstBarHtml

  // Snapshot the prepared DOM before Mozilla Readability mutates it in-place.
  const preparedDocumentHtml = document.toString()

  const extractResult = () => {
    const reader = new Readability(document, READABILITY_OPTIONS)
    const parsed = reader.parse()

    const parsedTextLength = (parsed?.textContent ?? "").trim().length
    const parsedHasRealImage = parsed?.content ? hasRealImageInHtml(parsed.content) : false
    const leakedPageChrome = Boolean(parsed?.content && hasLeakedPageChrome(parsed.content))
    const isPotentiallyDegraded =
      !parsed ||
      leakedPageChrome ||
      (!parsedHasRealImage && parsedTextLength < DEGRADED_TEXT_THRESHOLD)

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

    if (leakedPageChrome || isFooterFallback || !parsed) {
      const articleCandidate = findUniqueArticleCandidate(cloneDoc)
      if (articleCandidate) {
        const recovered = buildRecoveredArticleResult({
          candidate: articleCandidate,
          cloneDoc,
          parsed,
          isFooterFallback,
          pageMeta,
          dates,
        })
        if (recovered) return recovered
      }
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

  const result = extractResult()
  if (paginationDiscoveryUrl && result?.content) {
    const { document: extractedDoc } = parseHTML(wrapHtmlFragment(result.content))
    const extractedDiscovery = discoverArticlePaginationWithBar(
      extractedDoc,
      paginationDiscoveryUrl,
      { scopeToArticleContainers: false },
    )
    mergeDiscoveredSubpages(discoveredSubpages, extractedDiscovery.subpages)
    if (!discoveredBarHtml && extractedDiscovery.firstBarHtml) {
      discoveredBarHtml = extractedDiscovery.firstBarHtml
    }
  }

  return { result, discoveredSubpages, discoveredBarHtml }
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
