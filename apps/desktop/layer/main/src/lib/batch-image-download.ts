import fsp from "node:fs/promises"

import path from "pathe"

export const MAX_BATCH_IMAGES = 500
const DEFAULT_CONCURRENCY = 4
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_VIDEO_TIMEOUT_MS = 120_000
const DEFAULT_RETRY_DELAY_MS = 200
const MAX_FOLDER_NAME_LENGTH = 80
const MAX_DUPLICATE_SUFFIX = 999

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
const IMAGE_ACCEPT_HEADER = "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"

const ILLEGAL_FILENAME_CHARS = new Set(["/", "\\", ":", "*", "?", '"', "<", ">", "|"])
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

const CONTENT_TYPE_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/pjpeg": ".jpg",
  "image/png": ".png",
  "image/apng": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/x-ms-bmp": ".bmp",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-m4v": ".m4v",
  "video/ogg": ".ogv",
}

const FORMAT_TO_EXT: Record<string, string> = {
  jpg: ".jpg",
  jpeg: ".jpg",
  png: ".png",
  webp: ".webp",
  gif: ".gif",
  avif: ".avif",
  bmp: ".bmp",
  svg: ".svg",
  mp4: ".mp4",
  mov: ".mov",
  webm: ".webm",
  m4v: ".m4v",
  ogv: ".ogv",
}

const PATH_EXT_TO_EXT: Record<string, string> = {
  ".jpg": ".jpg",
  ".jpeg": ".jpg",
  ".png": ".png",
  ".webp": ".webp",
  ".gif": ".gif",
  ".avif": ".avif",
  ".bmp": ".bmp",
  ".svg": ".svg",
  ".mp4": ".mp4",
  ".mov": ".mov",
  ".webm": ".webm",
  ".m4v": ".m4v",
  ".ogv": ".ogv",
}

function isLikelyVideoUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.hostname.toLowerCase() === "video.twimg.com") return true
    const ext = path.extname(parsed.pathname).toLowerCase()
    return ext === ".mp4" || ext === ".mov" || ext === ".webm" || ext === ".m4v" || ext === ".ogv"
  } catch {
    return false
  }
}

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

export interface DownloadImageBatchOptions extends BatchImageDownloadInput {
  parentDir: string
  concurrency?: number
  timeoutMs?: number
  retryDelayMs?: number
  fetchImpl?: typeof fetch
  now?: Date
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function formatTimestamp(now: Date = new Date()): string {
  return [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
    "-",
    pad2(now.getHours()),
    pad2(now.getMinutes()),
    pad2(now.getSeconds()),
  ].join("")
}

function fallbackFolderName(now?: Date): string {
  return `images-${formatTimestamp(now)}`
}

export function normalizeBatchImageUrls(urls: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(urls)) return []

  const seen = new Set<string>()
  const normalized: string[] = []

  for (const raw of urls) {
    if (typeof raw !== "string") continue
    const trimmed = raw.trim()
    if (!trimmed) continue

    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      continue
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue

    const { href } = parsed
    if (seen.has(href)) continue
    seen.add(href)
    normalized.push(href)

    if (normalized.length >= MAX_BATCH_IMAGES) break
  }

  return normalized
}

export function sanitizeDownloadFolderName(raw?: string | null, now?: Date): string {
  if (typeof raw !== "string") return fallbackFolderName(now)

  const stripped = Array.from(raw, (char) => {
    const code = char.codePointAt(0) ?? 0
    if (code === 0x09 || code === 0x0a || code === 0x0d) return " "
    if (code <= 0x1f || code === 0x7f) return ""
    if (ILLEGAL_FILENAME_CHARS.has(char)) return ""
    return char
  }).join("")

  let cleaned = stripped
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^(?:\.{2,}\s*)+/, "")
    .replace(/[. ]+$/, "")
    .trim()

  if (Array.from(cleaned).length > MAX_FOLDER_NAME_LENGTH) {
    cleaned = Array.from(cleaned)
      .slice(0, MAX_FOLDER_NAME_LENGTH)
      .join("")
      .replace(/[. ]+$/, "")
      .trim()
  }

  if (!cleaned || cleaned === "." || cleaned === ".." || /^\.+$/.test(cleaned)) {
    return fallbackFolderName(now)
  }

  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`
  }

  return cleaned
}

function assertStrictlyInsideParent(resolvedParent: string, candidateDir: string): string {
  const resolvedCandidate = path.resolve(candidateDir)
  const rel = path.relative(resolvedParent, resolvedCandidate)

  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    path.isAbsolute(rel) ||
    rel.includes("/") ||
    rel.includes("\\")
  ) {
    throw new Error(`Target directory escapes parent directory: ${candidateDir}`)
  }

  return resolvedCandidate
}

async function tryCreateOrReuseEmptyDirectory(
  resolvedParent: string,
  folderName: string,
): Promise<{ directory: string; created: boolean } | null> {
  const candidate = assertStrictlyInsideParent(
    resolvedParent,
    path.join(resolvedParent, folderName),
  )

  try {
    await fsp.mkdir(candidate)
    return { directory: candidate, created: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error
    }
  }

  const stat = await fsp.lstat(candidate)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return null
  }

  const entries = await fsp.readdir(candidate)
  if (entries.length === 0) {
    return { directory: candidate, created: false }
  }

  return null
}

async function resolveAndPrepareTargetDirectory(
  parentDir: string,
  rawFolderName?: string | null,
  now?: Date,
): Promise<{ directory: string; created: boolean }> {
  if (typeof parentDir !== "string" || !parentDir.trim()) {
    throw new Error("Parent directory is required")
  }

  const resolvedParent = path.resolve(parentDir)
  const parentStat = await fsp.stat(resolvedParent)
  if (!parentStat.isDirectory()) {
    throw new Error(`Parent path is not a directory: ${resolvedParent}`)
  }

  const baseName = sanitizeDownloadFolderName(rawFolderName, now)

  const direct = await tryCreateOrReuseEmptyDirectory(resolvedParent, baseName)
  if (direct) return direct

  for (let suffix = 2; suffix <= MAX_DUPLICATE_SUFFIX; suffix++) {
    const candidate = await tryCreateOrReuseEmptyDirectory(
      resolvedParent,
      `${baseName} (${suffix})`,
    )
    if (candidate) return candidate
  }

  const shortBase =
    Array.from(baseName).length > 60
      ? Array.from(baseName)
          .slice(0, 60)
          .join("")
          .replace(/[. ]+$/, "")
          .trim() || "images"
      : baseName
  const stamp = formatTimestamp(now)

  const stamped = await tryCreateOrReuseEmptyDirectory(resolvedParent, `${shortBase}-${stamp}`)
  if (stamped) return stamped

  for (let extra = 2; extra <= 999; extra++) {
    const extraCandidate = await tryCreateOrReuseEmptyDirectory(
      resolvedParent,
      `${shortBase}-${stamp}-${extra}`,
    )
    if (extraCandidate) return extraCandidate
  }

  throw new Error(`Failed to allocate unique target directory inside ${resolvedParent}`)
}

export async function resolveUniqueTargetDirectory(
  parentDir: string,
  rawFolderName?: string | null,
  now?: Date,
): Promise<string> {
  const { directory } = await resolveAndPrepareTargetDirectory(parentDir, rawFolderName, now)
  return directory
}

export function inferImageExtension(url: string, contentType?: string | null): string {
  if (typeof contentType === "string" && contentType.trim()) {
    const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
    const mapped = CONTENT_TYPE_TO_EXT[mime]
    if (mapped) return mapped
  }

  try {
    const parsed = new URL(url)

    const formatParam = parsed.searchParams.get("format")?.trim().toLowerCase().replace(/^\./, "")
    if (formatParam && FORMAT_TO_EXT[formatParam]) {
      return FORMAT_TO_EXT[formatParam]
    }

    const cleanedPathname = parsed.pathname.replace(/:(?:orig|large|medium|small|thumb)$/i, "")
    const ext = path.extname(cleanedPathname).toLowerCase()
    if (ext && PATH_EXT_TO_EXT[ext]) {
      return PATH_EXT_TO_EXT[ext]
    }
  } catch {
    // Fall through to default extension
  }

  return ".jpg"
}

/**
 * Builds a clean, collision-free zero-padded filename (e.g. `001.webp`, `046.jpg`).
 *
 * @param index Zero-based index of the image in the batch (formatted as 1-based).
 * @param total Total number of images in the batch (minimum 3 digits).
 * @param url Source image URL.
 * @param contentType Optional HTTP Content-Type header value.
 */
export function buildOrderedImageFileName(
  index: number,
  total: number,
  url: string,
  contentType?: string | null,
): string {
  const safeTotal = Math.max(1, Math.floor(total))
  const safeOrder = Math.max(1, Math.floor(index) + 1)
  const digits = Math.max(3, String(safeTotal).length)
  const prefix = String(safeOrder).padStart(digits, "0")
  const ext = inferImageExtension(url, contentType)
  return `${prefix}${ext}`
}

function resolveRefererHeader(refererUrl?: string | null): string | null {
  if (typeof refererUrl !== "string" || !refererUrl.trim()) return null
  try {
    const parsed = new URL(refererUrl.trim())
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return `${parsed.origin}/`
  } catch {
    return null
  }
}

function isRejectedContentType(contentType?: string | null): boolean {
  if (typeof contentType !== "string" || !contentType.trim()) return false
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
  return (
    mime.startsWith("text/html") ||
    mime.startsWith("application/json") ||
    mime === "application/xhtml+xml"
  )
}

function isTransientStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function cancelBodySafely(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Ignore stream cancellation errors
  }
}

async function writeResponseToPartFile(
  response: Response,
  partPath: string,
  signal: AbortSignal,
): Promise<number> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader()
    const onAbort = () => {
      void reader.cancel(signal.reason).catch(() => {})
    }
    if (signal.aborted) {
      onAbort()
      throw signal.reason ?? new Error("Download aborted")
    }
    signal.addEventListener("abort", onAbort, { once: true })

    let fileHandle: fsp.FileHandle | null = null
    let totalBytes = 0

    try {
      fileHandle = await fsp.open(partPath, "w")

      while (true) {
        if (signal.aborted) {
          throw signal.reason ?? new Error("Download aborted")
        }
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          let offset = 0
          while (offset < value.byteLength) {
            const { bytesWritten } = await fileHandle.write(
              value,
              offset,
              value.byteLength - offset,
            )
            if (bytesWritten <= 0) {
              throw new Error("Failed to write image bytes to disk")
            }
            offset += bytesWritten
            totalBytes += bytesWritten
          }
        }
      }
      return totalBytes
    } finally {
      signal.removeEventListener("abort", onAbort)
      try {
        reader.releaseLock()
      } catch {
        // Ignore lock release errors
      }
      if (fileHandle) {
        await fileHandle.close().catch(() => {})
      }
    }
  }

  if (typeof response.arrayBuffer === "function") {
    if (signal.aborted) {
      throw signal.reason ?? new Error("Download aborted")
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (signal.aborted) {
      throw signal.reason ?? new Error("Download aborted")
    }
    await fsp.writeFile(partPath, buffer)
    return buffer.byteLength
  }

  throw new Error("Response has no readable body")
}

async function downloadSingleImage(params: {
  url: string
  index: number
  total: number
  targetDir: string
  refererHeader: string | null
  timeoutMs: number
  retryDelayMs: number
  fetchImpl: typeof fetch
}): Promise<boolean> {
  const { url, index, total, targetDir, refererHeader, timeoutMs, retryDelayMs, fetchImpl } = params

  let useReferer = false
  let usedRefererFallback = false
  let usedTransientRetry = false

  while (true) {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error(`Image download timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    let partPath: string | null = null

    try {
      const headers: Record<string, string> = {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: isLikelyVideoUrl(url) ? "*/*" : IMAGE_ACCEPT_HEADER,
      }
      const init: RequestInit = {
        method: "GET",
        headers,
        redirect: "follow",
        signal: controller.signal,
      }

      if (useReferer && refererHeader) {
        headers.Referer = refererHeader
      } else {
        init.referrerPolicy = "no-referrer"
      }

      const response = await fetchImpl(url, init)

      if (!response.ok) {
        await cancelBodySafely(response)

        if (
          (response.status === 401 || response.status === 403) &&
          !usedRefererFallback &&
          refererHeader
        ) {
          usedRefererFallback = true
          useReferer = true
          continue
        }

        if (isTransientStatus(response.status) && !usedTransientRetry) {
          usedTransientRetry = true
          await delay(retryDelayMs)
          continue
        }

        return false
      }

      const contentType = response.headers.get("content-type")
      if (isRejectedContentType(contentType)) {
        await cancelBodySafely(response)
        return false
      }

      const fileName = buildOrderedImageFileName(index, total, url, contentType)
      const destPath = assertStrictlyInsideParent(targetDir, path.join(targetDir, fileName))
      partPath = `${destPath}.part`

      const bytesWritten = await writeResponseToPartFile(response, partPath, controller.signal)
      if (bytesWritten <= 0) {
        await fsp.unlink(partPath).catch(() => {})
        return false
      }

      await fsp.rename(partPath, destPath)
      partPath = null
      return true
    } catch {
      if (partPath) {
        await fsp.unlink(partPath).catch(() => {})
        partPath = null
      }

      if (!usedTransientRetry) {
        usedTransientRetry = true
        await delay(retryDelayMs)
        continue
      }

      return false
    } finally {
      clearTimeout(timer)
      if (partPath) {
        await fsp.unlink(partPath).catch(() => {})
      }
    }
  }
}

export async function downloadImageBatch(
  options: DownloadImageBatchOptions,
): Promise<BatchImageDownloadResult> {
  const validUrls = normalizeBatchImageUrls(options.urls)
  if (validUrls.length === 0) {
    return {
      canceled: false,
      directory: null,
      total: 0,
      succeeded: 0,
      failed: 0,
      failedUrls: [],
    }
  }

  const { directory: targetDir, created: createdTargetDir } =
    await resolveAndPrepareTargetDirectory(options.parentDir, options.folderName, options.now)

  const refererHeader = resolveRefererHeader(options.refererUrl)
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY))
  const explicitTimeoutMs =
    options.timeoutMs !== undefined ? Math.max(1, Math.floor(options.timeoutMs)) : null
  const retryDelayMs = Math.max(0, Math.floor(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS))
  const fetchImpl = options.fetchImpl ?? globalThis.fetch

  const outcomes = Array.from<boolean>({ length: validUrls.length }).fill(false)
  let cursor = 0

  const workerCount = Math.min(concurrency, validUrls.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = cursor++
      if (index >= validUrls.length) break
      const url = validUrls[index]!
      const timeoutMs =
        explicitTimeoutMs ?? (isLikelyVideoUrl(url) ? DEFAULT_VIDEO_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
      outcomes[index] = await downloadSingleImage({
        url,
        index,
        total: validUrls.length,
        targetDir,
        refererHeader,
        timeoutMs,
        retryDelayMs,
        fetchImpl,
      })
    }
  })

  await Promise.all(workers)

  let succeeded = 0
  const failedUrls: string[] = []
  for (const [i, url] of validUrls.entries()) {
    if (outcomes[i]) {
      succeeded++
    } else {
      failedUrls.push(url)
    }
  }

  const failed = failedUrls.length
  if (succeeded === 0) {
    if (createdTargetDir) {
      await fsp.rmdir(targetDir).catch(() => {})
    }
    return {
      canceled: false,
      directory: null,
      total: validUrls.length,
      succeeded: 0,
      failed,
      failedUrls,
    }
  }

  return {
    canceled: false,
    directory: targetDir,
    total: validUrls.length,
    succeeded,
    failed,
    failedUrls,
  }
}
