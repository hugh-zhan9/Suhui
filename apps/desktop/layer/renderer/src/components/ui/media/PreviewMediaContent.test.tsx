/* eslint-disable @eslint-react/hooks-extra/no-unnecessary-use-prefix, @eslint-react/hooks-extra/ensure-custom-hooks-using-other-hooks */
import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { PreviewMediaContent } from "./PreviewMediaContent"

const mocks = vi.hoisted(() => ({
  dismiss: vi.fn(),
  download: vi.fn(),
  emblaScrollPrev: vi.fn(),
  emblaScrollNext: vi.fn(),
  emblaOn: vi.fn(),
  latestOnTransformed: null as null | ((ref: any, state: { scale: number }) => void),
  inElectron: true,
}))

vi.mock("@suhui/shared/constants", () => ({
  get IN_ELECTRON() {
    return mocks.inElectron
  },
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const dict: Record<string, string> = {
        "common:words.close": "Close",
        "common:words.download": "Download",
        "command.subscription.open_in_browser.title": "Open in Browser",
        "command.subscription.open_in_tab.title": "Open in Tab",
      }
      return dict[key] ?? key
    },
  }),
}))

vi.mock("~/constants", () => ({
  COPY_MAP: {
    OpenInBrowser: () => "command.subscription.open_in_browser.title",
  },
}))

vi.mock("~/atoms/settings/general", () => ({
  useGeneralSettingKey: () => false,
}))

vi.mock("~/lib/client", () => ({
  ipcServices: {
    app: {
      download: mocks.download,
    },
  },
}))

vi.mock("~/lib/img-proxy", () => ({
  useReplaceImgUrlIfNeed: () => (url: string) => url,
}))

vi.mock("../modal/stacked/hooks", () => ({
  useCurrentModal: () => ({
    dismiss: mocks.dismiss,
    ref: { current: null },
  }),
}))

vi.mock("embla-carousel-react", () => ({
  default: () => [
    () => {},
    {
      on: mocks.emblaOn,
      selectedScrollSnap: () => 0,
      scrollPrev: mocks.emblaScrollPrev,
      scrollNext: mocks.emblaScrollNext,
    },
  ],
}))

vi.mock("embla-carousel-wheel-gestures", () => ({
  WheelGesturesPlugin: () => ({}),
}))

vi.mock("react-zoom-pan-pinch", () => ({
  TransformWrapper: ({
    children,
    onTransformed,
  }: {
    children: React.ReactNode
    onTransformed?: (ref: any, state: { scale: number }) => void
  }) => {
    mocks.latestOnTransformed = onTransformed ?? null
    return <div data-testid="transform-wrapper">{children}</div>
  },
  TransformComponent: ({
    children,
    wrapperProps,
    wrapperClass,
    contentClass,
  }: {
    children: React.ReactNode
    wrapperProps?: React.HTMLAttributes<HTMLDivElement>
    wrapperClass?: string
    contentClass?: string
  }) => (
    <div {...wrapperProps} className={wrapperClass} data-testid="transform-component-wrapper">
      <div className={contentClass} data-testid="transform-component-content">
        {children}
      </div>
    </div>
  ),
}))

vi.mock("./VideoPlayer", () => ({
  VideoPlayer: ({
    src,
    className,
    onClick,
  }: {
    src: string
    className?: string
    onClick?: React.MouseEventHandler<HTMLVideoElement>
  }) => (
    <div className="group center relative size-full" data-testid="video-player-wrapper">
      <video src={src} className={className} onClick={onClick} data-testid="video-player" />
    </div>
  ),
}))

vi.mock("motion/react", async () => {
  const actual = await vi.importActual<typeof import("motion/react")>("motion/react")
  const createMotionMock = (tag: "div" | "button") =>
    function MotionMock({
      variants: _variants,
      initial: _initial,
      animate: _animate,
      exit: _exit,
      custom: _custom,
      transition: _transition,
      drag: _drag,
      dragConstraints: _dragConstraints,
      dragElastic: _dragElastic,
      onDragStart: _onDragStart,
      onDrag: _onDrag,
      onDragEnd: _onDragEnd,
      whileHover: _whileHover,
      whileTap: _whileTap,
      ...rest
    }: any) {
      return React.createElement(tag, rest)
    }

  return {
    ...actual,
    useAnimationControls: () => ({
      start: vi.fn(async () => {}),
      set: vi.fn(),
    }),
    m: {
      div: createMotionMock("div"),
      button: createMotionMock("button"),
    },
  }
})

vi.mock("~/components/common/Motion", () => {
  const createMotionMock = (tag: "div" | "button") =>
    function MotionMock({
      variants: _variants,
      initial: _initial,
      animate: _animate,
      exit: _exit,
      custom: _custom,
      transition: _transition,
      drag: _drag,
      dragConstraints: _dragConstraints,
      dragElastic: _dragElastic,
      onDragStart: _onDragStart,
      onDrag: _onDrag,
      onDragEnd: _onDragEnd,
      whileHover: _whileHover,
      whileTap: _whileTap,
      ...rest
    }: any) {
      return React.createElement(tag, rest)
    }

  return {
    m: {
      div: createMotionMock("div"),
      button: createMotionMock("button"),
    },
  }
})

vi.mock("@suhui/components/ui/tooltip/index.js", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipPortal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <span data-testid="tooltip-content">{children}</span>
  ),
}))

describe("PreviewMediaContent lightbox framing and interactions", () => {
  let container: HTMLDivElement
  let root: Root
  let originalWindowOpen: typeof window.open
  let windowOpenMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    mocks.inElectron = true
    mocks.latestOnTransformed = null
    originalWindowOpen = window.open
    windowOpenMock = vi.fn()
    ;(window as any).open = windowOpenMock

    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    ;(window as any).open = originalWindowOpen
    vi.clearAllMocks()
  })

  const renderLightbox = (props: React.ComponentProps<typeof PreviewMediaContent>) =>
    act(async () => {
      root.render(<PreviewMediaContent {...props} />)
    })

  it("frames single images with dark backdrop, top/outer clearance, and tight bounded image container", async () => {
    await renderLightbox({
      media: [{ url: "https://example.com/photo.jpg", type: "photo" }],
    })

    const backdrop = container.querySelector("[data-lightbox-backdrop]") as HTMLElement
    expect(backdrop).not.toBeNull()
    expect(backdrop.className).toContain("bg-black/80")
    expect(backdrop.className).toContain("backdrop-blur-md")

    const stage = container.querySelector("[data-lightbox-stage]") as HTMLElement
    expect(stage).not.toBeNull()
    expect(stage.className).toContain("pt-14")
    expect(stage.className).toContain("px-8")
    expect(stage.className).toContain("pb-8")
    expect(stage.className).toContain("sm:px-12")
    expect(stage.className).toContain("sm:pb-10")

    const imageContainer = container.querySelector("[data-image-container]") as HTMLElement
    expect(imageContainer).not.toBeNull()
    expect(imageContainer.classList.contains("h-full")).toBe(false)
    expect(imageContainer.className).toContain("max-h-full")
    expect(imageContainer.className).toContain("max-w-full")
    expect(imageContainer.className).toContain("rounded-lg")
    expect(imageContainer.className).toContain("shadow-2xl")

    const img = imageContainer.querySelector("img") as HTMLImageElement
    expect(img).not.toBeNull()
    expect(img.classList.contains("h-full")).toBe(false)
    expect(img.className).toContain("max-h-[calc(100vh-7rem)]")
    expect(img.className).toContain("max-w-[calc(100vw-6rem)]")
    expect(img.className).toContain("object-contain")
  })

  it("renders visible non-draggable header actions with Esc hint on Close", async () => {
    await renderLightbox({
      media: [{ url: "https://example.com/photo.jpg", type: "photo" }],
    })

    const header = container.querySelector("[data-lightbox-header]") as HTMLElement
    expect(header.className).toContain("top-0")
    expect(header.className).toContain("h-14")
    expect(header.className).toContain("px-4")
    expect(header.className).toContain("pointer-events-none")

    const actionCluster = container.querySelector("[data-lightbox-actions]") as HTMLElement
    expect(actionCluster.className).toContain("pointer-events-auto")
    expect(actionCluster.className).toContain("no-drag-region")

    const openButton = actionCluster.querySelector(
      'button[aria-label="Open in Browser"]',
    ) as HTMLButtonElement
    const downloadButton = actionCluster.querySelector(
      'button[aria-label="Download"]',
    ) as HTMLButtonElement
    const closeButton = actionCluster.querySelector(
      'button[aria-label="Close (Esc)"]',
    ) as HTMLButtonElement

    expect(openButton).not.toBeNull()
    expect(downloadButton).not.toBeNull()
    expect(closeButton).not.toBeNull()

    for (const button of [openButton, downloadButton, closeButton]) {
      expect(button.className).not.toContain("opacity-0")
      expect(button.className).not.toContain("group-hover/left:opacity-100")
      expect(button.className).toContain("no-drag-region")
      expect(button.className).toContain("pointer-events-auto")
    }
    expect(openButton.className).toContain("opacity-85")
    expect(openButton.className).toContain("hover:opacity-100")
    expect(downloadButton.className).toContain("opacity-85")
    expect(downloadButton.className).toContain("hover:opacity-100")

    await act(async () => actionCluster.click())
    expect(mocks.dismiss).not.toHaveBeenCalled()

    await act(async () => openButton.click())
    expect(windowOpenMock).toHaveBeenCalledWith("https://example.com/photo.jpg")
    expect(mocks.dismiss).not.toHaveBeenCalled()

    await act(async () => downloadButton.click())
    expect(mocks.download).toHaveBeenCalledWith("https://example.com/photo.jpg")
    expect(mocks.dismiss).not.toHaveBeenCalled()

    await act(async () => closeButton.click())
    expect(mocks.dismiss).toHaveBeenCalledTimes(1)
  })

  it("hides the Electron-only download button outside Electron while keeping Open and Close visible", async () => {
    mocks.inElectron = false
    await renderLightbox({
      media: [{ url: "https://example.com/photo.jpg", type: "photo" }],
    })

    const actionCluster = container.querySelector("[data-lightbox-actions]") as HTMLElement
    expect(actionCluster.querySelector('button[aria-label="Open in Browser"]')).not.toBeNull()
    expect(actionCluster.querySelector('button[aria-label="Download"]')).toBeNull()
    expect(actionCluster.querySelector('button[aria-label="Close (Esc)"]')).not.toBeNull()
  })

  it("dismisses when clicking dark scrim outside the image, but not when clicking the image or double-clicking", async () => {
    await renderLightbox({
      media: [{ url: "https://example.com/photo.jpg", type: "photo" }],
    })

    const imageContainer = container.querySelector("[data-image-container]") as HTMLElement
    const img = imageContainer.querySelector("img") as HTMLImageElement
    const transformWrapper = container.querySelector(
      '[data-testid="transform-component-wrapper"]',
    ) as HTMLElement
    const backdrop = container.querySelector("[data-lightbox-backdrop]") as HTMLElement

    await act(async () => {
      img.click()
      imageContainer.click()
    })
    expect(mocks.dismiss).not.toHaveBeenCalled()

    await act(async () => {
      transformWrapper.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }))
    })
    expect(mocks.dismiss).not.toHaveBeenCalled()

    await act(async () => {
      transformWrapper.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))
    })
    expect(mocks.dismiss).toHaveBeenCalledTimes(1)

    mocks.dismiss.mockClear()

    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))
    })
    expect(mocks.dismiss).toHaveBeenCalledTimes(1)
  })

  it("keeps side content split bounded and non-dismissing on click", async () => {
    await renderLightbox({
      media: [{ url: "https://example.com/photo.jpg", type: "photo" }],
      children: <div data-testid="side-panel">Metadata panel</div>,
    })

    const sidePanel = container.querySelector('[data-testid="side-panel"]') as HTMLElement
    expect(sidePanel).not.toBeNull()

    const img = container.querySelector("[data-image-container] img") as HTMLImageElement
    expect(img.className).toContain("max-w-full")
    expect(img.className).not.toContain("max-w-[calc(100vw-6rem)]")

    await act(async () => sidePanel.click())
    expect(mocks.dismiss).not.toHaveBeenCalled()
  })

  it("applies the same bounded framing to single video and multi-image carousel slides", async () => {
    await renderLightbox({
      media: [{ url: "https://example.com/clip.mp4", type: "video" }],
    })

    const video = container.querySelector('[data-testid="video-player"]') as HTMLVideoElement
    expect(video).not.toBeNull()
    expect(video.classList.contains("h-full")).toBe(false)
    expect(video.className).toContain("max-h-[calc(100vh-7rem)]")
    expect(video.className).toContain("max-w-[calc(100vw-6rem)]")
    expect(video.className).toContain("rounded-lg")
    expect(video.className).toContain("shadow-2xl")

    await act(async () => video.click())
    expect(mocks.dismiss).not.toHaveBeenCalled()

    const stage = container.querySelector("[data-lightbox-stage]") as HTMLElement
    await act(async () => {
      stage.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))
    })
    expect(mocks.dismiss).toHaveBeenCalledTimes(1)
    mocks.dismiss.mockClear()

    await renderLightbox({
      media: [
        { url: "https://example.com/slide-1.jpg", type: "photo" },
        { url: "https://example.com/slide-2.mp4", type: "video" },
      ],
    })

    const imageContainer = container.querySelector("[data-image-container]") as HTMLElement
    expect(imageContainer.classList.contains("h-full")).toBe(false)
    const carouselVideo = container.querySelector(
      '[data-testid="video-player"]',
    ) as HTMLVideoElement
    expect(carouselVideo.classList.contains("size-full")).toBe(false)
    expect(carouselVideo.className).toContain("max-h-[calc(100vh-7rem)]")
    expect(carouselVideo.className).toContain("rounded-lg")
  })

  it("propagates zoom state changes from TransformWrapper", async () => {
    const onZoomChange = vi.fn()
    await renderLightbox({
      media: [{ url: "https://example.com/photo.jpg", type: "photo" }],
      onZoomChange,
    })

    expect(mocks.latestOnTransformed).not.toBeNull()
    await act(async () => {
      mocks.latestOnTransformed?.({}, { scale: 2 })
    })
    expect(onZoomChange).toHaveBeenLastCalledWith(true)

    await act(async () => {
      mocks.latestOnTransformed?.({}, { scale: 1 })
    })
    expect(onZoomChange).toHaveBeenLastCalledWith(false)
  })
})
