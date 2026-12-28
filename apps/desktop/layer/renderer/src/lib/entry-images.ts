import type { MediaModel } from "@suhui/database/schemas/types"

import { ipcServices } from "~/lib/client"

export interface BatchImageDownloadInput {
  urls: string[]
  folderName?: string | null
  refererUrl?: string | null
}

export interface BatchImageDownloadResult {
  canceled: boolean
  directory: string | null
  total: number
  succeeded: number
  failed: number
  failedUrls: string[]
}

export interface EntryImageMediaItem {
  url?: string | null
  type?: string | null
}

export interface ExtractEntryImageUrlsInput {
  html?: string | null
  media?: ReadonlyArray<EntryImageMediaItem> | null
  baseUrl?: string | null
}

type BatchDownloadAppIpc = {
  downloadImages?: (input: BatchImageDownloadInput) => Promise<BatchImageDownloadResult>
  openDownloadedFolder?: (dirPath: string) => Promise<boolean>
}

interface ParsedImageAttrs {
  src: string | null
  dataSrc: string | null
  dataLazySrc: string | null
  dataOriginal: string | null
  dataActualSrc: string | null
  width: string | null
  height: string | null
}

const IMG_TAG_REGEX = /<img\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const IMG_ATTR_REGEX = /([a-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi
const HTML_COMMENT_REGEX = /<!--[\s\S]*?-->/g
const NUMERIC_PX_REGEX = /^(\d+(?:\.\d+)?)(?:\s*px)?$/i
const PLACEHOLDER_BLANK_GIF_REGEX = /(?:^|[/_-])blank\.gif$/i
const TRACKING_GIF_PATH_REGEX = /(?:^|[/_-])(?:spacer|pixel|blank)\.gif$/i
const TRACKING_1X1_REGEX = /(?:^|[^0-9a-z])1x1(?:[^0-9a-z]|$)/i

function parseHttpBaseUrl(baseUrl?: string | null): string | null {
  const trimmed = baseUrl?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null
  } catch {
    return null
  }
}

function resolveHttpImageUrl(raw?: string | null, validBaseUrl?: string | null): string | null {
  const trimmed = raw?.trim()
  if (!trimmed || trimmed.startsWith("#")) return null
  try {
    const parsed = validBaseUrl ? new URL(trimmed, validBaseUrl) : new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null
    }
    return parsed.href
  } catch {
    return null
  }
}

function isPlaceholderImageSrc(raw?: string | null): boolean {
  const trimmed = raw?.trim()
  if (!trimmed) return true
  const lower = trimmed.toLowerCase()
  if (
    lower.startsWith("data:image/svg+xml") ||
    lower.startsWith("data:image/gif") ||
    lower.startsWith("data:") ||
    lower.startsWith("about:") ||
    lower.startsWith("javascript:") ||
    lower.startsWith("blob:")
  ) {
    return true
  }
  const withoutQueryOrHash = lower.split(/[?#]/, 1)[0] ?? ""
  return PLACEHOLDER_BLANK_GIF_REGEX.test(withoutQueryOrHash)
}

function isTinyTrackingDimension(attr?: string | null): boolean {
  const trimmed = attr?.trim()
  if (!trimmed) return false
  const match = NUMERIC_PX_REGEX.exec(trimmed)
  if (!match?.[1]) return false
  const value = Number(match[1])
  return Number.isFinite(value) && value <= 2
}

function isTrackingPixelUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString)
    const pathname = parsed.pathname.toLowerCase()
    if (TRACKING_GIF_PATH_REGEX.test(pathname)) {
      return true
    }
    const pathAndSearch = `${pathname}${parsed.search.toLowerCase()}`
    return TRACKING_1X1_REGEX.test(pathAndSearch)
  } catch {
    return false
  }
}

function decodeHtmlEntities(input: string): string {
  return input.replaceAll(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|quot|apos|lt|gt));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex) {
        const codePoint = Number.parseInt(hex, 16)
        return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : match
      }
      if (dec) {
        const codePoint = Number.parseInt(dec, 10)
        return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : match
      }
      switch (named) {
        case "amp": {
          return "&"
        }
        case "quot": {
          return '"'
        }
        case "apos": {
          return "'"
        }
        case "lt": {
          return "<"
        }
        case "gt": {
          return ">"
        }
        default: {
          return match
        }
      }
    },
  )
}

function parseImgTagsWithDomParser(html: string): ParsedImageAttrs[] {
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, "text/html")
  const images = doc.querySelectorAll("img")
  const results: ParsedImageAttrs[] = []

  for (const img of images) {
    results.push({
      src: img.getAttribute("src"),
      dataSrc: img.dataset.src ?? null,
      dataLazySrc: img.dataset.lazySrc ?? null,
      dataOriginal: img.dataset.original ?? null,
      dataActualSrc: img.dataset.actualsrc ?? null,
      width: img.getAttribute("width"),
      height: img.getAttribute("height"),
    })
  }

  return results
}

function parseImgTagsWithRegex(html: string): ParsedImageAttrs[] {
  const cleanedHtml = html.replaceAll(HTML_COMMENT_REGEX, "")
  const results: ParsedImageAttrs[] = []

  for (const tagMatch of cleanedHtml.matchAll(IMG_TAG_REGEX)) {
    const rawAttrs = tagMatch[1] ?? ""
    const attrs = new Map<string, string>()

    for (const attrMatch of rawAttrs.matchAll(IMG_ATTR_REGEX)) {
      const name = attrMatch[1]?.toLowerCase()
      if (!name) continue
      const rawValue = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? ""
      if (!attrs.has(name)) {
        attrs.set(name, decodeHtmlEntities(rawValue))
      }
    }

    results.push({
      src: attrs.get("src") ?? null,
      dataSrc: attrs.get("data-src") ?? null,
      dataLazySrc: attrs.get("data-lazy-src") ?? null,
      dataOriginal: attrs.get("data-original") ?? null,
      dataActualSrc: attrs.get("data-actualsrc") ?? null,
      width: attrs.get("width") ?? null,
      height: attrs.get("height") ?? null,
    })
  }

  return results
}

function extractImageDescriptorsFromHtml(html: string): ParsedImageAttrs[] {
  if (typeof DOMParser !== "undefined") {
    return parseImgTagsWithDomParser(html)
  }
  return parseImgTagsWithRegex(html)
}

function pickImageUrlFromAttrs(
  attrs: ParsedImageAttrs,
  validBaseUrl: string | null,
): string | null {
  if (isTinyTrackingDimension(attrs.width) || isTinyTrackingDimension(attrs.height)) {
    return null
  }

  const candidates = [
    attrs.src,
    attrs.dataSrc,
    attrs.dataLazySrc,
    attrs.dataOriginal,
    attrs.dataActualSrc,
  ]

  for (const candidate of candidates) {
    if (isPlaceholderImageSrc(candidate)) {
      continue
    }
    const resolved = resolveHttpImageUrl(candidate, validBaseUrl)
    if (!resolved) {
      continue
    }
    if (isTrackingPixelUrl(resolved)) {
      continue
    }
    return resolved
  }

  return null
}

export function extractEntryImageUrls({
  html,
  media,
  baseUrl,
}: ExtractEntryImageUrlsInput): string[] {
  const validBaseUrl = parseHttpBaseUrl(baseUrl)
  const urls: string[] = []
  const seen = new Set<string>()

  const pushUnique = (url: string | null) => {
    if (!url || seen.has(url)) return
    seen.add(url)
    urls.push(url)
  }

  if (html && html.trim().length > 0) {
    const descriptors = extractImageDescriptorsFromHtml(html)
    for (const attrs of descriptors) {
      pushUnique(pickImageUrlFromAttrs(attrs, validBaseUrl))
    }
  }

  if (media && media.length > 0) {
    for (const item of media) {
      if (item?.type !== "photo") continue
      pushUnique(resolveHttpImageUrl(item.url, validBaseUrl))
    }
  }

  return urls
}

const VIDEO_OR_SOURCE_TAG_REGEX = /<(?:video|source)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const WEB_VIDEO_EMBED_HOSTS = ["youtu.be", "youtube.com", "youtube-nocookie.com", "bilibili.com"]

function isDownloadableHttpVideoUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    const pathname = parsed.pathname.toLowerCase()
    if (pathname.endsWith(".m3u8")) return false
    const host = parsed.hostname.toLowerCase()
    const isEmbedHost = WEB_VIDEO_EMBED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))
    if (isEmbedHost && !/\.(?:mp4|m4v|webm|mov|ogv)$/.test(pathname)) {
      return false
    }
    return true
  } catch {
    return false
  }
}

export function extractEntryVideoUrls({
  html,
  media,
  baseUrl,
}: ExtractEntryImageUrlsInput): string[] {
  const validBaseUrl = parseHttpBaseUrl(baseUrl)
  const urls: string[] = []
  const seen = new Set<string>()

  const pushUnique = (raw?: string | null) => {
    const resolved = resolveHttpImageUrl(raw, validBaseUrl)
    if (!resolved || seen.has(resolved) || !isDownloadableHttpVideoUrl(resolved)) return
    seen.add(resolved)
    urls.push(resolved)
  }

  if (html && html.trim().length > 0) {
    if (typeof DOMParser !== "undefined") {
      const doc = new DOMParser().parseFromString(html, "text/html")
      for (const video of doc.querySelectorAll("video")) {
        const directSrc = video.getAttribute("src")
        if (directSrc) {
          pushUnique(directSrc)
        } else {
          for (const source of video.querySelectorAll("source[src]")) {
            const src = source.getAttribute("src")
            if (src) {
              pushUnique(src)
              break
            }
          }
        }
      }
    } else {
      const cleanedHtml = html.replaceAll(HTML_COMMENT_REGEX, "")
      for (const tagMatch of cleanedHtml.matchAll(VIDEO_OR_SOURCE_TAG_REGEX)) {
        const rawAttrs = tagMatch[1] ?? ""
        for (const attrMatch of rawAttrs.matchAll(IMG_ATTR_REGEX)) {
          if (attrMatch[1]?.toLowerCase() === "src") {
            const rawValue = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? ""
            pushUnique(decodeHtmlEntities(rawValue))
            break
          }
        }
      }
    }
  }

  if (media && media.length > 0) {
    for (const item of media) {
      const kind = item?.type?.toLowerCase()
      if (kind !== "video" && kind !== "animated_gif") continue
      pushUnique(item?.url)
    }
  }

  return urls
}

export function mergeEntryMediaWithHtmlImages(input: {
  media?: ReadonlyArray<MediaModel> | null
  html?: string | null
  baseUrl?: string | null
}): MediaModel[] {
  const media = input.media ? [...input.media] : []
  if (!input.html) return media

  const existing = new Set(media.map((item) => item.url))
  for (const url of extractEntryImageUrls({ html: input.html, baseUrl: input.baseUrl })) {
    if (!existing.has(url)) media.push({ url, type: "photo" })
  }
  return media
}

const getBatchDownloadAppIpc = () => ipcServices?.app as BatchDownloadAppIpc | undefined

export async function downloadEntryImages(
  input: BatchImageDownloadInput,
): Promise<BatchImageDownloadResult> {
  const downloadImages = getBatchDownloadAppIpc()?.downloadImages
  if (!downloadImages) {
    throw new Error("当前版本暂不支持批量下载图片")
  }
  return await downloadImages(input)
}

export async function openDownloadedImageFolder(dirPath: string): Promise<boolean> {
  const openDownloadedFolder = getBatchDownloadAppIpc()?.openDownloadedFolder
  if (!openDownloadedFolder || !dirPath) {
    return false
  }
  return await openDownloadedFolder(dirPath)
}
