// @vitest-environment happy-dom

import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { BatchImageDownloadResult } from "~/lib/entry-images"

import { DownloadEntryImagesButton } from "./DownloadEntryImagesButton"

const state = vi.hoisted(() => ({
  inElectron: true,
  isInReadability: false,
  resolvedContent: undefined as string | null | undefined,
  entry: null as {
    title?: string | null
    url?: string | null
    content?: string | null
    readabilityContent?: string | null
    media?: Array<{ url: string; type: "photo" | "video" }> | null
  } | null,
}))

const downloadImagesSpy = vi.fn()
const openDownloadedFolderSpy = vi.fn()
const toastLoadingSpy = vi.fn()
const toastDismissSpy = vi.fn()
const toastSuccessSpy = vi.fn()
const toastWarningSpy = vi.fn()
const toastErrorSpy = vi.fn()

vi.mock("@suhui/shared/constants", () => ({
  get IN_ELECTRON() {
    return state.inElectron
  },
}))

vi.mock("@suhui/store/entry/hooks", () => ({
  useEntry: (_id: string, selector: (entry: any) => any) =>
    state.entry ? selector(state.entry) : undefined,
}))

vi.mock("../hooks", () => ({
  useEntryContent: () => ({
    content: state.resolvedContent !== undefined ? state.resolvedContent : state.entry?.content,
  }),
}))

vi.mock("~/atoms/readability", () => ({
  useEntryIsInReadability: () => state.isInReadability,
}))

vi.mock("~/lib/client", () => ({
  ipcServices: {
    app: {
      downloadImages: (...args: unknown[]) => downloadImagesSpy(...args),
      openDownloadedFolder: (...args: unknown[]) => openDownloadedFolderSpy(...args),
    },
  },
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    loading: (...args: unknown[]) => toastLoadingSpy(...args),
    dismiss: (...args: unknown[]) => toastDismissSpy(...args),
    success: (...args: unknown[]) => toastSuccessSpy(...args),
    warning: (...args: unknown[]) => toastWarningSpy(...args),
    error: (...args: unknown[]) => toastErrorSpy(...args),
  },
}))

vi.mock("@suhui/components/ui/button/action-button.js", () => ({
  ActionButton: ({ id, className, tooltip, disabled, icon, onClick, ...rest }: any) => (
    <button
      id={id}
      type="button"
      className={className}
      data-tooltip={tooltip}
      aria-label={rest["aria-label"]}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
    </button>
  ),
}))

describe("DownloadEntryImagesButton", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    state.inElectron = true
    state.isInReadability = false
    state.resolvedContent = undefined
    state.entry = {
      title: "4K Wallpaper Pack",
      url: "https://example.com/posts/wallpapers",
      content: '<p><img src="https://cdn.example.com/1.webp" /><img src="/img/2.jpg" /></p>',
      readabilityContent: null,
      media: [{ type: "photo", url: "https://cdn.example.com/3.png" }],
    }
    toastLoadingSpy.mockReturnValue("toast-loading-1")
    openDownloadedFolderSpy.mockResolvedValue(true)

    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    vi.clearAllMocks()
  })

  it("hides cleanly when there are 0 downloadable images/videos or outside Electron", async () => {
    state.entry = {
      title: "Text Only",
      url: "https://example.com/text",
      content:
        '<p>Just text</p><img src="https://track.example.com/1x1.gif" width="1" /><video src="https://cdn.example.com/live.m3u8"></video>',
      media: [{ type: "video", url: "https://www.youtube.com/embed/dQw4w9WgXcQ" }],
    }

    await act(async () =>
      root.render(<DownloadEntryImagesButton entryId="entry-text" id="btn-text" />),
    )
    expect(container.querySelector("button")).toBeNull()

    state.entry = {
      title: "Has Image",
      url: "https://example.com/img",
      content: '<img src="https://cdn.example.com/1.jpg" />',
    }
    state.inElectron = false
    await act(async () =>
      root.render(<DownloadEntryImagesButton entryId="entry-img" id="btn-img" />),
    )
    expect(container.querySelector("button")).toBeNull()
  })

  it("supports video-only and mixed photo+video entries with tailored tooltips and toasts", async () => {
    state.entry = {
      title: "X Video Tweet",
      url: "https://x.com/alice/status/123",
      content:
        '<video controls src="https://video.twimg.com/ext_tw_video/1/pu/vid/clip.mp4"></video>',
      media: [{ type: "video", url: "https://video.twimg.com/ext_tw_video/1/pu/vid/clip.mp4" }],
    }
    downloadImagesSpy.mockResolvedValueOnce({
      canceled: false,
      directory: "/Users/alice/Downloads/X Video Tweet",
      total: 1,
      succeeded: 1,
      failed: 0,
      failedUrls: [],
    })

    await act(async () => root.render(<DownloadEntryImagesButton entryId="entry-video" />))
    let button = container.querySelector("button") as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.dataset.tooltip).toBe("下载全部视频（共 1 个）")

    await act(async () => {
      button.click()
    })
    expect(toastLoadingSpy).toHaveBeenCalledWith("正在准备下载视频…", {
      description: "共 1 个视频",
    })
    expect(downloadImagesSpy).toHaveBeenCalledWith({
      urls: ["https://video.twimg.com/ext_tw_video/1/pu/vid/clip.mp4"],
      folderName: "X Video Tweet",
      refererUrl: "https://x.com/alice/status/123",
    })
    expect(toastSuccessSpy).toHaveBeenCalledWith(
      "已下载 1 个视频",
      expect.objectContaining({ description: "X Video Tweet" }),
    )

    // Mixed photo + video entry
    toastLoadingSpy.mockClear()
    toastSuccessSpy.mockClear()
    downloadImagesSpy.mockClear()
    state.entry = {
      title: "Mixed Post",
      url: "https://x.com/alice/status/456",
      content: '<p><img src="https://pbs.twimg.com/media/p1.jpg" /></p>',
      media: [
        { type: "photo", url: "https://pbs.twimg.com/media/p2.png" },
        { type: "video", url: "https://video.twimg.com/ext_tw_video/2/pu/vid/clip2.mp4" },
      ],
    }
    downloadImagesSpy.mockResolvedValueOnce({
      canceled: false,
      directory: "/Users/alice/Downloads/Mixed Post",
      total: 3,
      succeeded: 3,
      failed: 0,
      failedUrls: [],
    })

    await act(async () => root.render(<DownloadEntryImagesButton entryId="entry-mixed" />))
    button = container.querySelector("button") as HTMLButtonElement
    expect(button.dataset.tooltip).toBe("下载全部图片与视频（共 3 项）")

    await act(async () => {
      button.click()
    })
    expect(toastLoadingSpy).toHaveBeenCalledWith("正在准备下载媒体…", {
      description: "共 2 张图片、1 个视频",
    })
    expect(downloadImagesSpy).toHaveBeenCalledWith({
      urls: [
        "https://pbs.twimg.com/media/p1.jpg",
        "https://pbs.twimg.com/media/p2.png",
        "https://video.twimg.com/ext_tw_video/2/pu/vid/clip2.mp4",
      ],
      folderName: "Mixed Post",
      refererUrl: "https://x.com/alice/status/456",
    })
    expect(toastSuccessSpy).toHaveBeenCalledWith(
      "已下载 3 项媒体",
      expect.objectContaining({ description: "Mixed Post" }),
    )
  })

  it("renders with image count tooltip and handles loading -> success toast with open-folder action", async () => {
    let resolveDownload!: (result: BatchImageDownloadResult) => void
    downloadImagesSpy.mockImplementationOnce(
      () =>
        new Promise<BatchImageDownloadResult>((resolve) => {
          resolveDownload = resolve
        }),
    )

    await act(async () =>
      root.render(
        <DownloadEntryImagesButton
          entryId="entry-1"
          id="entry-1/download-images/detail-title"
          className="shrink-0"
        />,
      ),
    )

    const button = container.querySelector("button") as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.id).toBe("entry-1/download-images/detail-title")
    expect(button.dataset.tooltip).toBe("下载全部图片（共 3 张）")
    expect(button.getAttribute("aria-label")).toBe("下载全部图片（共 3 张）")
    expect(button.disabled).toBe(false)
    expect(button.querySelector("i")?.className).toBe("i-mgc-download-2-cute-re")

    // Start download
    await act(async () => {
      button.click()
    })

    expect(toastLoadingSpy).toHaveBeenCalledWith("正在准备下载图片…", {
      description: "共 3 张图片",
    })
    expect(downloadImagesSpy).toHaveBeenCalledWith({
      urls: [
        "https://cdn.example.com/1.webp",
        "https://example.com/img/2.jpg",
        "https://cdn.example.com/3.png",
      ],
      folderName: "4K Wallpaper Pack",
      refererUrl: "https://example.com/posts/wallpapers",
    })
    expect(button.disabled).toBe(true)
    expect(button.dataset.tooltip).toBe("正在下载图片（共 3 张）…")
    expect(button.querySelector("i")?.className).toContain("i-mgc-loading-3-cute-re")
    expect(button.querySelector("i")?.className).toContain("animate-spin")

    // Resolve with full success
    await act(async () => {
      resolveDownload({
        canceled: false,
        directory: "/Users/alice/Downloads/4K Wallpaper Pack",
        total: 3,
        succeeded: 3,
        failed: 0,
        failedUrls: [],
      })
    })

    expect(toastDismissSpy).toHaveBeenCalledTimes(1)
    expect(toastDismissSpy).toHaveBeenCalledWith("toast-loading-1")
    expect(toastSuccessSpy).toHaveBeenCalledTimes(1)
    const [successMsg, successOpts] = toastSuccessSpy.mock.calls[0]!
    expect(successMsg).toBe("已下载 3 张图片")
    expect(successOpts.description).toBe("4K Wallpaper Pack")
    expect(successOpts.action?.label).toBe("打开文件夹")

    // Click "打开文件夹" action
    successOpts.action.onClick()
    expect(openDownloadedFolderSpy).toHaveBeenCalledWith("/Users/alice/Downloads/4K Wallpaper Pack")

    // Back to idle state
    expect(button.disabled).toBe(false)
    expect(button.querySelector("i")?.className).toBe("i-mgc-download-2-cute-re")
  })

  it("shows warning toast with open-folder action on partial failure", async () => {
    downloadImagesSpy.mockResolvedValueOnce({
      canceled: false,
      directory: "/Users/alice/Downloads/Set (2)/",
      total: 3,
      succeeded: 2,
      failed: 1,
      failedUrls: ["https://cdn.example.com/3.png"],
    })

    await act(async () => root.render(<DownloadEntryImagesButton entryId="entry-1" />))
    await act(async () => {
      container.querySelector("button")?.click()
    })

    expect(toastDismissSpy).toHaveBeenCalledWith("toast-loading-1")
    expect(toastWarningSpy).toHaveBeenCalledTimes(1)
    const [warnMsg, warnOpts] = toastWarningSpy.mock.calls[0]!
    expect(warnMsg).toBe("已下载 2/3 张，1 张失败")
    expect(warnOpts.description).toBe("Set (2)")
    expect(warnOpts.action?.label).toBe("打开文件夹")
    warnOpts.action.onClick()
    expect(openDownloadedFolderSpy).toHaveBeenCalledWith("/Users/alice/Downloads/Set (2)/")
  })

  it("silently dismisses loading toast when user cancels folder dialog", async () => {
    downloadImagesSpy.mockResolvedValueOnce({
      canceled: true,
      directory: null,
      total: 3,
      succeeded: 0,
      failed: 0,
      failedUrls: [],
    })

    await act(async () => root.render(<DownloadEntryImagesButton entryId="entry-1" />))
    await act(async () => {
      container.querySelector("button")?.click()
    })

    expect(toastDismissSpy).toHaveBeenCalledTimes(1)
    expect(toastDismissSpy).toHaveBeenCalledWith("toast-loading-1")
    expect(toastSuccessSpy).not.toHaveBeenCalled()
    expect(toastWarningSpy).not.toHaveBeenCalled()
    expect(toastErrorSpy).not.toHaveBeenCalled()
  })

  it("shows error toast when all images fail or IPC throws", async () => {
    downloadImagesSpy.mockResolvedValueOnce({
      canceled: false,
      directory: null,
      total: 3,
      succeeded: 0,
      failed: 3,
      failedUrls: [
        "https://cdn.example.com/1.webp",
        "https://example.com/img/2.jpg",
        "https://cdn.example.com/3.png",
      ],
    })

    await act(async () => root.render(<DownloadEntryImagesButton entryId="entry-1" />))
    await act(async () => {
      container.querySelector("button")?.click()
    })

    expect(toastErrorSpy).toHaveBeenCalledWith("图片下载失败", {
      description: "未能成功下载任何图片，请检查网络或稍后重试",
    })

    toastErrorSpy.mockClear()
    downloadImagesSpy.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await act(async () => {
      container.querySelector("button")?.click()
    })

    expect(toastErrorSpy).toHaveBeenCalledWith("图片下载失败", {
      description: "EACCES: permission denied",
    })
  })

  it("prefers readabilityContent when Readability mode is active", async () => {
    state.isInReadability = true
    state.entry = {
      title: "Full Gallery",
      url: "https://example.com/gallery",
      content: '<img src="https://cdn.example.com/thumb.jpg" />',
      readabilityContent:
        '<img src="https://cdn.example.com/full-1.jpg" /><img src="https://cdn.example.com/full-2.jpg" />',
      media: [],
    }
    downloadImagesSpy.mockResolvedValueOnce({
      canceled: true,
      directory: null,
      total: 2,
      succeeded: 0,
      failed: 0,
      failedUrls: [],
    })

    await act(async () => root.render(<DownloadEntryImagesButton entryId="entry-readability" />))

    const button = container.querySelector("button") as HTMLButtonElement
    expect(button.dataset.tooltip).toBe("下载全部图片（共 2 张）")

    await act(async () => {
      button.click()
    })
    expect(downloadImagesSpy).toHaveBeenCalledWith({
      urls: ["https://cdn.example.com/full-1.jpg", "https://cdn.example.com/full-2.jpg"],
      folderName: "Full Gallery",
      refererUrl: "https://example.com/gallery",
    })
  })

  it("prevents concurrent downloads on rapid double-clicks via in-flight ref guard", async () => {
    let resolveDownload!: (result: BatchImageDownloadResult) => void
    downloadImagesSpy.mockImplementation(
      () =>
        new Promise<BatchImageDownloadResult>((resolve) => {
          resolveDownload = resolve
        }),
    )

    await act(async () => root.render(<DownloadEntryImagesButton entryId="entry-1" />))
    const button = container.querySelector("button") as HTMLButtonElement

    // Fire two clicks synchronously in the same tick before disabled state commits
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })

    expect(downloadImagesSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveDownload({
        canceled: true,
        directory: null,
        total: 3,
        succeeded: 0,
        failed: 0,
        failedUrls: [],
      })
    })

    // After settling, a subsequent click works again
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    expect(downloadImagesSpy).toHaveBeenCalledTimes(2)
  })
})
