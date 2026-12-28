import { afterEach, describe, expect, it, vi } from "vitest"

import {
  downloadEntryImages,
  extractEntryImageUrls,
  extractEntryVideoUrls,
  mergeEntryMediaWithHtmlImages,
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

describe("extractEntryVideoUrls", () => {
  it("extracts <video src>, <source src>, and video/animated_gif media while skipping HLS and embed hosts", () => {
    const html = `
      <article>
        <video controls src="https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/a.mp4?tag=12"></video>
        <video controls>
          <source src="/media/clip-b.webm" type="video/webm" />
          <source src="/media/clip-b-fallback.mp4" type="video/mp4" />
        </video>
        <video src="https://video.twimg.com/ext_tw_video/1/pu/pl/master.m3u8"></video>
        <video src="blob:https://example.com/123"></video>
      </article>
    `

    expect(
      extractEntryVideoUrls({
        html,
        baseUrl: "https://example.com/posts/hello",
        media: [
          {
            type: "video",
            url: "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/a.mp4?tag=12",
          },
          { type: "animated_gif", url: "https://video.twimg.com/tweet_video/loop.mp4" },
          { type: "video", url: "https://www.youtube.com/embed/dQw4w9WgXcQ" },
          { type: "video", url: "https://player.bilibili.com/player.html?bvid=BV1xx" },
          { type: "photo", url: "https://cdn.example.com/photo.jpg" },
        ],
      }),
    ).toEqual([
      "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/a.mp4?tag=12",
      "https://example.com/media/clip-b.webm",
      "https://video.twimg.com/tweet_video/loop.mp4",
    ])
  })

  it("falls back cleanly to regex parsing when DOMParser is unavailable", () => {
    const originalDOMParser = globalThis.DOMParser
    Reflect.deleteProperty(globalThis, "DOMParser")
    try {
      const html = `
        <!-- <video src="https://cdn.example.com/commented.mp4"></video> -->
        <video controls src="https://video.twimg.com/vid/1.mp4?tag=12&amp;v=1"></video>
        <video><source src="/clips/2.mov" type="video/quicktime" /></video>
      `
      expect(
        extractEntryVideoUrls({
          html,
          baseUrl: "https://example.com/article",
        }),
      ).toEqual(["https://video.twimg.com/vid/1.mp4?tag=12&v=1", "https://example.com/clips/2.mov"])
    } finally {
      globalThis.DOMParser = originalDOMParser
    }
  })
})

describe("mergeEntryMediaWithHtmlImages", () => {
  const media = [
    { type: "video", url: "https://example.com/clip.mp4" },
    {
      type: "photo",
      url: "https://example.com/1.jpg",
      width: 800,
      height: 600,
      blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
      preview_image_url: "https://example.com/thumb.jpg",
    },
  ] as const

  it("preserves RSS order and metadata and appends new photos once in document order", () => {
    const html = '<img src="/1.jpg"><img src="2.jpg"><img data-src="2.jpg"><img src="/3.jpg">'
    const merged = mergeEntryMediaWithHtmlImages({
      media,
      html,
      baseUrl: "https://example.com/post/",
    })
    expect(merged).toEqual([
      ...media,
      { type: "photo", url: "https://example.com/post/2.jpg" },
      { type: "photo", url: "https://example.com/3.jpg" },
    ])
    expect(media).toHaveLength(2)
  })

  it("returns a copy for RSS-only media and supports HTML-only galleries", () => {
    const copy = mergeEntryMediaWithHtmlImages({ media, html: null })
    expect(copy).toEqual(media)
    expect(copy).not.toBe(media)
    expect(mergeEntryMediaWithHtmlImages({})).toEqual([])
    expect(
      mergeEntryMediaWithHtmlImages({ html: '<img src="https://example.com/2.jpg">' }),
    ).toEqual([{ type: "photo", url: "https://example.com/2.jpg" }])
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
