import fsp from "node:fs/promises"
import os from "node:os"

import path from "pathe"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  buildOrderedImageFileName,
  downloadImageBatch,
  inferImageExtension,
  MAX_BATCH_IMAGES,
  normalizeBatchImageUrls,
  resolveUniqueTargetDirectory,
  sanitizeDownloadFolderName,
} from "./batch-image-download"

function makeImageResponse(
  body: string | Uint8Array,
  options?: { status?: number; contentType?: string | null },
): Response {
  const headers = new Headers()
  if (options?.contentType !== null) {
    headers.set("content-type", options?.contentType ?? "image/jpeg")
  }
  const bodyInit = typeof body === "string" ? body : Buffer.from(body)
  return new Response(bodyInit, {
    status: options?.status ?? 200,
    headers,
  })
}

describe("batch-image-download helpers", () => {
  let tmpRoot: string

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "suhui-batch-image-test-"))
  })

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  })

  describe("normalizeBatchImageUrls", () => {
    it("allows only http/https URLs, deduplicates in order, and caps at MAX_BATCH_IMAGES", () => {
      const normalized = normalizeBatchImageUrls([
        "  https://cdn.example.com/1.webp  ",
        "file:///etc/passwd",
        "data:image/png;base64,AAAA",
        "javascript:alert(1)",
        "ftp://example.com/photo.jpg",
        "not a url",
        "http://cdn.example.com/2.jpg",
        "https://cdn.example.com/1.webp",
        "https://cdn.example.com/3.png?w=1000",
      ])

      expect(normalized).toEqual([
        "https://cdn.example.com/1.webp",
        "http://cdn.example.com/2.jpg",
        "https://cdn.example.com/3.png?w=1000",
      ])

      const oversized = Array.from(
        { length: MAX_BATCH_IMAGES + 25 },
        (_, i) => `https://cdn.example.com/img-${i}.jpg`,
      )
      const capped = normalizeBatchImageUrls(oversized)
      expect(capped).toHaveLength(MAX_BATCH_IMAGES)
      expect(capped[0]).toBe("https://cdn.example.com/img-0.jpg")
      expect(capped.at(-1)).toBe(`https://cdn.example.com/img-${MAX_BATCH_IMAGES - 1}.jpg`)
    })
  })

  describe("sanitizeDownloadFolderName", () => {
    const fixedDate = new Date(2026, 11, 20, 9, 5, 7)

    it("strips control and illegal filename chars, collapses whitespace, and trims trailing dots", () => {
      expect(
        sanitizeDownloadFolderName('  Album:\u0000 "Summer"\n\t/Set*?<>|\\  2026...  ', fixedDate),
      ).toBe("Album Summer Set 2026")
    })

    it("clamps to 80 characters and re-trims trailing dots/spaces", () => {
      const longTitle = `${"a".repeat(78)} ...extra`
      const sanitized = sanitizeDownloadFolderName(longTitle, fixedDate)
      expect(sanitized).toBe("a".repeat(78))
      expect(sanitized.length).toBeLessThanOrEqual(80)
    })

    it("falls back to timestamp folder name for empty, dot-only, or traversal-only inputs", () => {
      expect(sanitizeDownloadFolderName(null, fixedDate)).toBe("images-20261220-090507")
      expect(sanitizeDownloadFolderName(undefined, fixedDate)).toBe("images-20261220-090507")
      expect(sanitizeDownloadFolderName("   ", fixedDate)).toBe("images-20261220-090507")
      expect(sanitizeDownloadFolderName(".", fixedDate)).toBe("images-20261220-090507")
      expect(sanitizeDownloadFolderName("..", fixedDate)).toBe("images-20261220-090507")
      expect(sanitizeDownloadFolderName("../..", fixedDate)).toBe("images-20261220-090507")
      expect(sanitizeDownloadFolderName(' /\\:*?"<>| ', fixedDate)).toBe("images-20261220-090507")
    })

    it("neutralizes path traversal payloads and Windows reserved device names", () => {
      const sanitized = sanitizeDownloadFolderName("../../etc/passwd", fixedDate)
      expect(sanitized).not.toContain("/")
      expect(sanitized).not.toContain("\\")
      expect(sanitized).not.toContain("..")
      expect(sanitized).toBe("etcpasswd")

      expect(sanitizeDownloadFolderName("CON", fixedDate)).toBe("_CON")
    })
  })

  describe("inferImageExtension and buildOrderedImageFileName", () => {
    it("prefers Content-Type over URL query/path hints", () => {
      expect(
        inferImageExtension("https://cdn.example.com/photo.jpg", "image/webp; charset=utf-8"),
      ).toBe(".webp")
      expect(inferImageExtension("https://cdn.example.com/pic", "image/jpeg")).toBe(".jpg")
      expect(inferImageExtension("https://cdn.example.com/pic", "image/png")).toBe(".png")
      expect(inferImageExtension("https://cdn.example.com/pic", "image/gif")).toBe(".gif")
      expect(inferImageExtension("https://cdn.example.com/pic", "image/avif")).toBe(".avif")
      expect(inferImageExtension("https://cdn.example.com/pic", "image/bmp")).toBe(".bmp")
      expect(inferImageExtension("https://cdn.example.com/pic", "image/svg+xml")).toBe(".svg")
      expect(inferImageExtension("https://video.twimg.com/clip", "video/mp4")).toBe(".mp4")
      expect(inferImageExtension("https://cdn.example.com/clip", "video/quicktime")).toBe(".mov")
      expect(inferImageExtension("https://cdn.example.com/clip", "video/webm")).toBe(".webm")
      expect(inferImageExtension("https://cdn.example.com/clip", "video/x-m4v")).toBe(".m4v")
      expect(inferImageExtension("https://cdn.example.com/clip", "video/ogg")).toBe(".ogv")
      expect(
        inferImageExtension(
          "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/abc.mp4?tag=12",
          "application/octet-stream",
        ),
      ).toBe(".mp4")
    })

    it("falls back to ?format= query param, then pathname extension, then .jpg", () => {
      expect(
        inferImageExtension(
          "https://pbs.twimg.com/media/ABC123?format=png&name=4096x4096",
          "application/octet-stream",
        ),
      ).toBe(".png")
      expect(
        inferImageExtension("https://pbs.twimg.com/media/ABC123?format=webp&name=orig", null),
      ).toBe(".webp")
      expect(inferImageExtension("https://cdn.example.com/a/b/shot.avif?v=1", null)).toBe(".avif")
      expect(inferImageExtension("https://cdn.example.com/a/b/shot.jpeg", null)).toBe(".jpg")
      expect(inferImageExtension("https://pbs.twimg.com/media/legacy.png:large", null)).toBe(".png")
      expect(inferImageExtension("https://cdn.example.com/no-extension", null)).toBe(".jpg")
    })

    it("zero-pads ordered filenames with at least 3 digits", () => {
      expect(buildOrderedImageFileName(0, 12, "https://cdn.example.com/1", "image/webp")).toBe(
        "001.webp",
      )
      expect(buildOrderedImageFileName(11, 12, "https://cdn.example.com/12", "image/jpeg")).toBe(
        "012.jpg",
      )
      expect(buildOrderedImageFileName(0, 1200, "https://cdn.example.com/1", "image/png")).toBe(
        "0001.png",
      )
    })
  })

  describe("resolveUniqueTargetDirectory", () => {
    it("confines resolved directory strictly inside parentDir even on traversal inputs", async () => {
      const target = await resolveUniqueTargetDirectory(tmpRoot, "../../etc/passwd")
      expect(path.dirname(path.resolve(target))).toBe(path.resolve(tmpRoot))
      expect(path.relative(path.resolve(tmpRoot), path.resolve(target))).not.toMatch(/^\.\./)
    })

    it("appends (2), (3) when target exists and is non-empty, or is a file/symlink", async () => {
      const first = await resolveUniqueTargetDirectory(tmpRoot, "MissKON Set")
      expect(path.basename(first)).toBe("MissKON Set")

      // Populate first directory so next call cannot reuse it
      await fsp.writeFile(path.join(first, "001.jpg"), "data")

      const second = await resolveUniqueTargetDirectory(tmpRoot, "MissKON Set")
      expect(path.basename(second)).toBe("MissKON Set (2)")

      // Occupy (2) with a file and (3) with a symlink
      await fsp.rmdir(second)
      await fsp.writeFile(second, "not-a-dir")
      const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), "suhui-outside-"))
      try {
        await fsp.symlink(outsideDir, path.join(tmpRoot, "MissKON Set (3)"))

        const fourth = await resolveUniqueTargetDirectory(tmpRoot, "MissKON Set")
        expect(path.basename(fourth)).toBe("MissKON Set (4)")
        expect(path.dirname(path.resolve(fourth))).toBe(path.resolve(tmpRoot))
      } finally {
        await fsp.rm(outsideDir, { recursive: true, force: true })
      }
    })
  })
})

describe("downloadImageBatch", () => {
  let tmpRoot: string

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "suhui-batch-download-"))
  })

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  })

  it("downloads ordered zero-padded images with Content-Type and ?format= sniffing and bounded concurrency", async () => {
    const urls = [
      "https://cdn.example.com/img-1",
      "https://pbs.twimg.com/media/pic2?format=png&name=orig",
      "https://cdn.example.com/img-3.gif",
      "https://cdn.example.com/img-4",
      "https://cdn.example.com/img-5",
      "https://cdn.example.com/img-6",
      "https://cdn.example.com/img-7",
      "https://cdn.example.com/img-8",
      "https://cdn.example.com/img-9",
      "https://cdn.example.com/img-10",
      "https://cdn.example.com/img-11",
      "https://cdn.example.com/img-12",
      // Duplicate & unsafe entries must be skipped
      "https://cdn.example.com/img-1",
      "file:///etc/hosts",
      "javascript:alert(1)",
    ]

    let inFlight = 0
    let maxInFlight = 0

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)

      // Initial attempt must omit Referer and send browser headers
      const headers = new Headers(init?.headers)
      expect(headers.get("referer")).toBeNull()
      expect(init?.referrerPolicy).toBe("no-referrer")
      expect(headers.get("user-agent")).toContain("Mozilla/5.0")
      expect(headers.get("accept")).toContain("image/")

      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlight--

      if (url.endsWith("/img-1")) {
        return makeImageResponse("img-1-bytes", { contentType: "image/webp" })
      }
      if (url.includes("pbs.twimg.com")) {
        return makeImageResponse("img-2-bytes", { contentType: "application/octet-stream" })
      }
      if (url.endsWith(".gif")) {
        return makeImageResponse("img-3-bytes", { contentType: null })
      }
      return makeImageResponse(`bytes:${url}`, { contentType: "image/jpeg" })
    })

    const result = await downloadImageBatch({
      urls,
      parentDir: tmpRoot,
      folderName: "Photo Set 2026",
      concurrency: 3,
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result.canceled).toBe(false)
    expect(result.total).toBe(12)
    expect(result.succeeded).toBe(12)
    expect(result.failed).toBe(0)
    expect(result.failedUrls).toEqual([])
    expect(result.directory).toBe(path.join(path.resolve(tmpRoot), "Photo Set 2026"))
    expect(maxInFlight).toBeLessThanOrEqual(3)

    const files = (await fsp.readdir(result.directory!)).sort()
    expect(files).toEqual([
      "001.webp",
      "002.png",
      "003.gif",
      "004.jpg",
      "005.jpg",
      "006.jpg",
      "007.jpg",
      "008.jpg",
      "009.jpg",
      "010.jpg",
      "011.jpg",
      "012.jpg",
    ])
    expect(await fsp.readFile(path.join(result.directory!, "001.webp"), "utf8")).toBe("img-1-bytes")
    expect(await fsp.readFile(path.join(result.directory!, "002.png"), "utf8")).toBe("img-2-bytes")
  })

  it("retries HTTP 403 once with Referer origin fallback", async () => {
    const seenReferers: Array<string | null> = []

    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const referer = headers.get("referer")
      seenReferers.push(referer)

      if (!referer) {
        return new Response("Forbidden", { status: 403 })
      }
      return makeImageResponse("hotlink-ok", { contentType: "image/webp" })
    })

    const result = await downloadImageBatch({
      urls: ["https://img.cdn.example.com/protected.webp"],
      parentDir: tmpRoot,
      folderName: "Hotlink Test",
      refererUrl: "https://site.example.com/posts/123?secret=token",
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result.succeeded).toBe(1)
    expect(result.failed).toBe(0)
    expect(seenReferers).toEqual([null, "https://site.example.com/"])
    expect(await fsp.readFile(path.join(result.directory!, "001.webp"), "utf8")).toBe("hotlink-ok")
  })

  it("retries transient HTTP 503 once and succeeds", async () => {
    let attempts = 0
    const fetchImpl = vi.fn(async () => {
      attempts++
      if (attempts === 1) {
        return new Response("Service Unavailable", { status: 503 })
      }
      return makeImageResponse("recovered", { contentType: "image/png" })
    })

    const result = await downloadImageBatch({
      urls: ["https://cdn.example.com/flaky.png"],
      parentDir: tmpRoot,
      folderName: "Transient Test",
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(attempts).toBe(2)
    expect(result.succeeded).toBe(1)
    expect(result.failed).toBe(0)
    expect(await fsp.readdir(result.directory!)).toEqual(["001.png"])
  })

  it("retries network error and HTTP 429 once, and does not retry 403 with invalid refererUrl", async () => {
    let networkAttempts = 0
    let rateLimitAttempts = 0
    let forbiddenAttempts = 0

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/net.jpg")) {
        networkAttempts++
        if (networkAttempts === 1) throw new TypeError("fetch failed")
        return makeImageResponse("net-ok", { contentType: "image/jpeg" })
      }
      if (url.endsWith("/429.png")) {
        rateLimitAttempts++
        if (rateLimitAttempts === 1) return new Response("Too Many Requests", { status: 429 })
        return makeImageResponse("rate-ok", { contentType: "image/png" })
      }
      forbiddenAttempts++
      return new Response("Forbidden", { status: 403 })
    })

    const result = await downloadImageBatch({
      urls: [
        "https://cdn.example.com/net.jpg",
        "https://cdn.example.com/429.png",
        "https://cdn.example.com/403.jpg",
      ],
      parentDir: tmpRoot,
      folderName: "Retry Edges",
      refererUrl: "javascript:alert(1)",
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(networkAttempts).toBe(2)
    expect(rateLimitAttempts).toBe(2)
    expect(forbiddenAttempts).toBe(1)
    expect(result.succeeded).toBe(2)
    expect(result.failed).toBe(1)
    expect(result.failedUrls).toEqual(["https://cdn.example.com/403.jpg"])
  })

  it("aborts stalled requests via timeoutMs without leaving .part files", async () => {
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(init.signal?.reason ?? new Error("aborted"))
            },
            { once: true },
          )
        }),
    )

    const result = await downloadImageBatch({
      urls: ["https://cdn.example.com/hang.jpg"],
      parentDir: tmpRoot,
      folderName: "Timeout Test",
      timeoutMs: 25,
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result.succeeded).toBe(0)
    expect(result.failed).toBe(1)
    expect(result.directory).toBeNull()
    expect(await fsp.readdir(tmpRoot)).toEqual([])
  })

  it("rejects HTTP 200 HTML and JSON error responses without saving files", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/html.jpg")) {
        return new Response("<html><body>Blocked</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      }
      if (url.endsWith("/json.jpg")) {
        return new Response('{"error":"denied"}', {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return makeImageResponse("real-image", { contentType: "image/jpeg" })
    })

    const result = await downloadImageBatch({
      urls: [
        "https://cdn.example.com/html.jpg",
        "https://cdn.example.com/json.jpg",
        "https://cdn.example.com/ok.jpg",
      ],
      parentDir: tmpRoot,
      folderName: "Reject Non Image",
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result.total).toBe(3)
    expect(result.succeeded).toBe(1)
    expect(result.failed).toBe(2)
    expect(result.failedUrls).toEqual([
      "https://cdn.example.com/html.jpg",
      "https://cdn.example.com/json.jpg",
    ])
    expect(await fsp.readdir(result.directory!)).toEqual(["003.jpg"])
  })

  it("cleans up .part files on mid-stream partial failures", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/broken.webp")) {
        let sentFirstChunk = false
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirstChunk) {
              sentFirstChunk = true
              controller.enqueue(new TextEncoder().encode("partial-bytes"))
              return
            }
            controller.error(new Error("connection reset mid-stream"))
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "image/webp" },
        })
      }
      return makeImageResponse("good-image", { contentType: "image/webp" })
    })

    const result = await downloadImageBatch({
      urls: ["https://cdn.example.com/good.webp", "https://cdn.example.com/broken.webp"],
      parentDir: tmpRoot,
      folderName: "Partial Cleanup",
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result.succeeded).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.failedUrls).toEqual(["https://cdn.example.com/broken.webp"])

    const files = await fsp.readdir(result.directory!)
    expect(files).toEqual(["001.webp"])
    expect(files.some((f) => f.endsWith(".part"))).toBe(false)
  })

  it("removes newly created empty target directory and returns directory: null when all downloads fail", async () => {
    const fetchImpl = vi.fn(async () => new Response("Not Found", { status: 404 }))

    const result = await downloadImageBatch({
      urls: ["https://cdn.example.com/missing-1.jpg", "https://cdn.example.com/missing-2.jpg"],
      parentDir: tmpRoot,
      folderName: "All Failed",
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result).toEqual({
      canceled: false,
      directory: null,
      total: 2,
      succeeded: 0,
      failed: 2,
      failedUrls: [
        "https://cdn.example.com/missing-1.jpg",
        "https://cdn.example.com/missing-2.jpg",
      ],
    })
    expect(await fsp.readdir(tmpRoot)).toEqual([])
  })

  it("returns empty result without creating a directory when no valid URLs are provided", async () => {
    const fetchImpl = vi.fn()

    const result = await downloadImageBatch({
      urls: ["file:///etc/passwd", "data:image/gif;base64,R0lGODlhAQABAAAAACw="],
      parentDir: tmpRoot,
      folderName: "Should Not Exist",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result).toEqual({
      canceled: false,
      directory: null,
      total: 0,
      succeeded: 0,
      failed: 0,
      failedUrls: [],
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(await fsp.readdir(tmpRoot)).toEqual([])
  })

  it("downloads video URLs alongside images with Accept: */* and .mp4 extension", async () => {
    const seenAccepts: Array<[string, string | null]> = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      seenAccepts.push([url, headers.get("accept")])
      if (url.includes("video.twimg.com")) {
        return makeImageResponse("mp4-bytes", { contentType: "video/mp4" })
      }
      return makeImageResponse("jpg-bytes", { contentType: "image/jpeg" })
    })

    const result = await downloadImageBatch({
      urls: [
        "https://pbs.twimg.com/media/p1.jpg",
        "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/clip.mp4?tag=12",
      ],
      parentDir: tmpRoot,
      folderName: "Mixed Media",
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result.succeeded).toBe(2)
    expect(result.failed).toBe(0)
    expect(seenAccepts).toEqual([
      ["https://pbs.twimg.com/media/p1.jpg", expect.stringContaining("image/")],
      ["https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/clip.mp4?tag=12", "*/*"],
    ])
    const files = (await fsp.readdir(result.directory!)).sort()
    expect(files).toEqual(["001.jpg", "002.mp4"])
    expect(await fsp.readFile(path.join(result.directory!, "002.mp4"), "utf8")).toBe("mp4-bytes")
  })
})
