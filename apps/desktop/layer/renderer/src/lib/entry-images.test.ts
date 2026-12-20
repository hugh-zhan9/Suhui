import { afterEach, describe, expect, it, vi } from "vitest"

import {
  downloadEntryImages,
  extractEntryImageUrls,
  openDownloadedImageFolder,
} from "./entry-images"

const ipcMock = vi.hoisted(() => ({
  app: {
    downloadImages: vi.fn(),
    openDownloadedFolder: vi.fn(),
  } as {
    downloadImages?: ReturnType<typeof vi.fn>
    openDownloadedFolder?: ReturnType<typeof vi.fn>
  },
}))

vi.mock("~/lib/client", () => ({
  ipcServices: ipcMock,
}))

describe("extractEntryImageUrls", () => {
  it("extracts HTML img URLs in reading order and merges deduplicated photo media", () => {
    const html = `
      <article>
        <p><img src="https://cdn.example.com/1.jpg" /></p>
        <p><img src="https://cdn.example.com/2.webp" /></p>
        <p><img src="https://cdn.example.com/1.jpg" /></p>
      </article>
    `

    const urls = extractEntryImageUrls({
      html,
      media: [
        { type: "photo", url: "https://cdn.example.com/2.webp" },
        { type: "video", url: "https://video.example.com/clip.mp4" },
        { type: "photo", url: "https://cdn.example.com/3.png" },
      ],
      baseUrl: "https://example.com/posts/hello",
    })

    expect(urls).toEqual([
      "https://cdn.example.com/1.jpg",
      "https://cdn.example.com/2.webp",
      "https://cdn.example.com/3.png",
    ])
  })

  it("falls back from missing or placeholder src to lazy image attributes", () => {
    const html = `
      <img data-src="https://cdn.example.com/missing-src.jpg" />
      <img src="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%3E%3C/svg%3E" data-src="https://cdn.example.com/from-svg.jpg" />
      <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-lazy-src="https://cdn.example.com/from-gif.jpg" />
      <img src="about:blank" data-original="https://cdn.example.com/from-about.jpg" />
      <img src="/static/blank.gif?v=1" data-actualsrc="https://cdn.example.com/from-blank.jpg" />
      <img src="https://cdn.example.com/direct.jpg" data-src="https://cdn.example.com/ignored.jpg" />
    `

    expect(
      extractEntryImageUrls({
        html,
        baseUrl: "https://example.com/article",
      }),
    ).toEqual([
      "https://cdn.example.com/missing-src.jpg",
      "https://cdn.example.com/from-svg.jpg",
      "https://cdn.example.com/from-gif.jpg",
      "https://cdn.example.com/from-about.jpg",
      "https://cdn.example.com/from-blank.jpg",
      "https://cdn.example.com/direct.jpg",
    ])
  })

  it("resolves relative URLs against valid http/https baseUrl and skips unresolvable or non-http(s) URLs", () => {
    const html = `
      <img src="/uploads/a.jpg" />
      <img src="gallery/b.png" />
      <img src="//img.example.com/c.webp" />
      <img src="data:image/png;base64,AAAA" />
      <img src="javascript:alert(1)" />
      <img src="blob:https://example.com/1234" />
      <img src="file:///etc/passwd" />
      <img src="#anchor" />
    `

    expect(
      extractEntryImageUrls({
        html,
        baseUrl: "https://blog.example.com/posts/2026/",
      }),
    ).toEqual([
      "https://blog.example.com/uploads/a.jpg",
      "https://blog.example.com/posts/2026/gallery/b.png",
      "https://img.example.com/c.webp",
    ])

    expect(
      extractEntryImageUrls({
        html: '<img src="/relative.jpg" /><img src="https://cdn.example.com/abs.jpg" />',
        baseUrl: "javascript:alert(1)",
      }),
    ).toEqual(["https://cdn.example.com/abs.jpg"])
  })

  it("filters out tiny tracking pixels without false positives on real photo URLs", () => {
    const html = `
      <img src="https://track.example.com/open.png" width="1" height="1" />
      <img src="https://track.example.com/open2.png" width="2px" />
      <img src="https://track.example.com/open3.png" height="0" />
      <img src="https://track.example.com/1x1.png" />
      <img src="https://track.example.com/assets/spacer.gif" />
      <img src="https://track.example.com/assets/pixel.gif?uid=42" />
      <img src="https://cdn.example.com/photo-21x150.jpg" width="100%" />
      <img src="https://pbs.twimg.com/media/GAb1x1Cd.jpg?format=jpg&amp;name=large" width="" />
      <img src="https://cdn.example.com/real.jpg" width="800" height="600" />
    `

    expect(extractEntryImageUrls({ html })).toEqual([
      "https://cdn.example.com/photo-21x150.jpg",
      "https://pbs.twimg.com/media/GAb1x1Cd.jpg?format=jpg&name=large",
      "https://cdn.example.com/real.jpg",
    ])
  })

  it("falls back cleanly to regex parsing when DOMParser is unavailable", () => {
    const originalDOMParser = globalThis.DOMParser
    Reflect.deleteProperty(globalThis, "DOMParser")
    try {
      const html = `
        <!-- <img src="https://cdn.example.com/commented.jpg" /> -->
        <IMG SRC="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="https://pbs.twimg.com/media/photo1?format=jpg&amp;name=orig" />
        <img src='/assets/photo2.webp' width="1200" />
        <img src="https://track.example.com/open.png" width=1 height=1 />
      `

      expect(
        extractEntryImageUrls({
          html,
          baseUrl: "https://example.com/gallery/item",
          media: [{ type: "photo", url: "https://example.com/assets/photo2.webp" }],
        }),
      ).toEqual([
        "https://pbs.twimg.com/media/photo1?format=jpg&name=orig",
        "https://example.com/assets/photo2.webp",
      ])
    } finally {
      globalThis.DOMParser = originalDOMParser
    }
  })

  it("ignores non-http(s) media entries and returns empty array for empty input", () => {
    expect(extractEntryImageUrls({})).toEqual([])
    expect(
      extractEntryImageUrls({
        media: [
          { type: "photo", url: "javascript:void(0)" },
          { type: "photo", url: "data:image/png;base64,AAA" },
          { type: "photo", url: "https://cdn.example.com/ok.jpg" },
        ],
      }),
    ).toEqual(["https://cdn.example.com/ok.jpg"])
  })
})

describe("entry-images IPC adapter", () => {
  afterEach(() => {
    vi.clearAllMocks()
    ipcMock.app.downloadImages = vi.fn()
    ipcMock.app.openDownloadedFolder = vi.fn()
  })

  it("forwards downloadEntryImages and openDownloadedImageFolder to ipcServices.app", async () => {
    const expected = {
      canceled: false,
      directory: "/Users/test/Downloads/Gallery",
      total: 2,
      succeeded: 2,
      failed: 0,
      failedUrls: [],
    }
    ipcMock.app.downloadImages!.mockResolvedValueOnce(expected)
    ipcMock.app.openDownloadedFolder!.mockResolvedValueOnce(true)

    const result = await downloadEntryImages({
      urls: ["https://cdn.example.com/1.jpg", "https://cdn.example.com/2.jpg"],
      folderName: "Gallery",
      refererUrl: "https://example.com/post",
    })
    expect(result).toEqual(expected)
    expect(ipcMock.app.downloadImages).toHaveBeenCalledWith({
      urls: ["https://cdn.example.com/1.jpg", "https://cdn.example.com/2.jpg"],
      folderName: "Gallery",
      refererUrl: "https://example.com/post",
    })

    await expect(openDownloadedImageFolder("/Users/test/Downloads/Gallery")).resolves.toBe(true)
    expect(ipcMock.app.openDownloadedFolder).toHaveBeenCalledWith("/Users/test/Downloads/Gallery")
  })

  it("handles missing IPC methods gracefully", async () => {
    ipcMock.app.downloadImages = undefined
    ipcMock.app.openDownloadedFolder = undefined

    await expect(downloadEntryImages({ urls: ["https://cdn.example.com/1.jpg"] })).rejects.toThrow(
      "当前版本暂不支持批量下载图片",
    )
    await expect(openDownloadedImageFolder("/Users/test/Downloads/Gallery")).resolves.toBe(false)
  })
})
