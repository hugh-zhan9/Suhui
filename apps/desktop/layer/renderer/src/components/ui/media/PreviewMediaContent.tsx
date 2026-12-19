import type { EntryMedia } from "@follow-app/client-sdk"
import { Spring } from "@suhui/components/constants/spring.js"
import { MotionButtonBase } from "@suhui/components/ui/button/index.js"
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipTrigger,
} from "@suhui/components/ui/tooltip/index.js"
import { IN_ELECTRON } from "@suhui/shared/constants"
import { stopPropagation } from "@suhui/utils/dom"
import { cn } from "@suhui/utils/utils"
import useEmblaCarousel from "embla-carousel-react"
import { WheelGesturesPlugin } from "embla-carousel-wheel-gestures"
import { useAnimationControls } from "motion/react"
import type { FC } from "react"
import * as React from "react"
import { Fragment, use, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { ReactZoomPanPinchRef, ReactZoomPanPinchState } from "react-zoom-pan-pinch"
import { TransformComponent, TransformWrapper } from "react-zoom-pan-pinch"

import { useGeneralSettingKey } from "~/atoms/settings/general"
import { m } from "~/components/common/Motion"
import { GlassButton } from "~/components/ui/button/GlassButton"
import { COPY_MAP } from "~/constants"
import { ipcServices } from "~/lib/client"
import { useReplaceImgUrlIfNeed } from "~/lib/img-proxy"

import { useCurrentModal } from "../modal/stacked/hooks"
import type { VideoPlayerRef } from "./VideoPlayer"
import { VideoPlayer } from "./VideoPlayer"

// Calculate the dynamic scale value and offset
const calculateDragTransforms = (x: number, y: number) => {
  // Minimum scale to 0.7, maximum keep 1.0
  const maxDistance = 300
  const dragDistance = Math.hypot(x, y)
  const progress = Math.min(dragDistance / maxDistance, 1)
  const scale = 1 - progress * 0.3 // From 1.0 to 0.7

  // Calculate the opacity, minimum to 0.5
  const opacity = 1 - progress * 0.5

  return { scale, opacity, x, y }
}

// Framer Motion variants
const modalVariants = {
  initial: { scale: 0.94, opacity: 0 },
  visible: { scale: 1, opacity: 1, x: 0, y: 0 },
  exit: { scale: 0.94, opacity: 0 },
  closing: (dragOffset: { x: number; y: number }) => ({
    scale: 0.3,
    x: dragOffset.x,
    y: dragOffset.y,
    opacity: 0,
  }),
}

const PreviewWrapperDragContext = React.createContext<{
  isDragging: boolean
  lastDragEndAt: number
}>({ isDragging: false, lastDragEndAt: 0 })

const Wrapper: FC<{
  src: string
  children:
    | [React.ReactNode, React.ReactNode | undefined]
    | React.ReactNode
    | ((
        onZoomChange: (isZoomed: boolean) => void,
      ) => [React.ReactNode, React.ReactNode | undefined] | React.ReactNode)
  className?: string
  onZoomChange?: (isZoomed: boolean) => void
  canDragClose?: boolean
}> = ({ children, src, onZoomChange, canDragClose = true }) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const { dismiss } = useCurrentModal()
  const controls = useAnimationControls()

  // Drag close state
  const [isImageZoomed, setIsImageZoomed] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [lastDragEndAt, setLastDragEndAt] = useState(0)
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 })
  const isDraggingRef = useRef(false)
  const lastDragEndAtRef = useRef(0)

  // Combined zoom change callback
  const handleZoomChange = useCallback(
    (isZoomed: boolean) => {
      setIsImageZoomed(isZoomed)
      onZoomChange?.(isZoomed)
    },
    [onZoomChange],
  )

  const renderedChildren = typeof children === "function" ? children(handleZoomChange) : children
  const isArray = Array.isArray(renderedChildren)
  const hasSideContent = isArray && !!renderedChildren[1]

  const enableDragClose = !isImageZoomed && canDragClose

  const handleDrag = useCallback(
    (_: any, info: any) => {
      if (!isDragging) return
      const { offset } = info
      setDragOffset(offset)

      // Real-time update the transform when dragging
      const dragTransforms = calculateDragTransforms(offset.x, offset.y)
      controls.set({
        scale: dragTransforms.scale,
        x: offset.x * 0.3,
        y: offset.y * 0.3,
        opacity: dragTransforms.opacity,
      })
    },
    [isDragging, controls],
  )

  const handleDragEnd = useCallback(
    async (_: any, info: any) => {
      const { offset, velocity } = info
      // Calculate the drag distance and velocity
      const dragDistance = Math.hypot(offset.x, offset.y)
      const velocityDistance = Math.hypot(velocity.x, velocity.y)

      // If the drag distance is greater than 100px or the overall drag distance is greater than 150px or the velocity is greater than 300, close the modal
      const shouldClose =
        offset.y > 100 || dragDistance > 150 || velocity.y > 300 || velocityDistance > 500

      if (shouldClose) {
        // Execute the closing animation
        await controls.start("closing", {
          type: "spring",
          stiffness: 400,
          damping: 40,
          duration: 0.3,
        })
        dismiss()
      } else {
        // Reset to normal state
        const now = performance.now()
        isDraggingRef.current = false
        lastDragEndAtRef.current = now
        setIsDragging(false)
        setLastDragEndAt(now)
        setDragOffset({ x: 0, y: 0 })
        controls.start("visible", {
          ...Spring.presets.snappy,
        })
      }
    },
    [controls, dismiss],
  )

  const handleDragStart = useCallback(() => {
    isDraggingRef.current = true
    setIsDragging(true)
  }, [])

  const handleBackdropClick = useCallback(
    (e: React.MouseEvent) => {
      if (
        e.detail >= 2 ||
        isDraggingRef.current ||
        performance.now() - lastDragEndAtRef.current < 150
      ) {
        return
      }
      const target = e.target as HTMLElement
      if (target.closest("[data-image-container]")) {
        return
      }
      dismiss()
    },
    [dismiss],
  )

  // Initialize the animation
  useEffect(() => {
    controls.start("visible", {
      ...Spring.presets.snappy,
    })
  }, [controls])

  const dragCtxValue = useMemo(() => ({ isDragging, lastDragEndAt }), [isDragging, lastDragEndAt])
  return (
    <PreviewWrapperDragContext value={dragCtxValue}>
      <div
        ref={containerRef}
        className="fixed inset-0 bg-black/80 backdrop-blur-md"
        data-lightbox-backdrop
        onClick={handleBackdropClick}
      >
        <HeaderActions src={src} />
        <m.div
          variants={modalVariants}
          initial="initial"
          animate={controls}
          exit="exit"
          custom={dragOffset}
          className="flex size-full"
          drag={enableDragClose}
          dragConstraints={{ top: 0, bottom: 300, left: -200, right: 200 }}
          dragElastic={{ top: 0, bottom: 0.3, left: 0.2, right: 0.2 }}
          onDragStart={handleDragStart}
          onDrag={handleDrag}
          onDragEnd={handleDragEnd}
          style={{
            cursor: enableDragClose ? (isDragging ? "grabbing" : "grab") : "default",
          }}
        >
          <div
            className={cn(
              "group/left relative flex h-full w-0 grow items-center justify-center overflow-hidden",
              "px-8 pb-8 pt-14 sm:px-12 sm:pb-10",
              hasSideContent && "min-w-96",
            )}
            data-lightbox-stage
          >
            {isArray ? renderedChildren[0] : renderedChildren}
          </div>
          {hasSideContent ? (
            <div
              className="box-border flex h-full w-[400px] min-w-0 shrink-0 flex-col bg-background px-2 pt-14"
              onClick={stopPropagation}
            >
              {isArray ? renderedChildren[1] : null}
            </div>
          ) : undefined}
        </m.div>
      </div>
    </PreviewWrapperDragContext>
  )
}

const headerActionsVariants = {
  initial: { opacity: 0, translateY: "-20px" },
  animate: { opacity: 1, translateY: "0px" },
  exit: { opacity: 0, translateY: "-20px" },
}

const HEADER_ACTION_BUTTON_CLASS =
  "no-drag-region pointer-events-auto relative flex size-9 items-center justify-center rounded-full border border-white/15 bg-white/10 text-base text-white opacity-85 shadow-sm backdrop-blur-md transition-all duration-200 ease-out hover:border-white/30 hover:bg-white/20 hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"

const HEADER_CLOSE_BUTTON_CLASS =
  "no-drag-region pointer-events-auto relative ml-2 flex size-9 items-center justify-center rounded-full border border-white/25 bg-white/20 text-lg text-white opacity-95 shadow-lg backdrop-blur-md transition-all duration-200 ease-out hover:border-red-400/50 hover:bg-red-500/75 hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"

const NO_DRAG_STYLE = { WebkitAppRegion: "no-drag" } as React.CSSProperties

const LightboxHeaderButton: FC<{
  description: string
  onClick: () => void
  className: string
  children: React.ReactNode
}> = ({ description, onClick, className, children }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <m.button
        type="button"
        aria-label={description}
        style={NO_DRAG_STYLE}
        className={className}
        whileTap={{ scale: 0.94 }}
        transition={Spring.presets.snappy}
        onClick={(e) => {
          e.stopPropagation()
          onClick()
        }}
      >
        <span className="center relative z-10 flex">{children}</span>
      </m.button>
    </TooltipTrigger>
    <TooltipPortal>
      <TooltipContent>{description}</TooltipContent>
    </TooltipPortal>
  </Tooltip>
)

const HeaderActions: FC<{
  src: string
}> = ({ src }) => {
  const { t } = useTranslation(["shortcuts", "common"])
  const { dismiss } = useCurrentModal()
  const openInBrowserLabel = t(COPY_MAP.OpenInBrowser())
  const downloadLabel = t("common:words.download")
  const closeLabel = `${t("common:words.close")} (Esc)`

  return (
    <m.div
      className="pointer-events-none absolute inset-x-0 top-0 z-[100] flex h-14 items-center justify-end px-4"
      variants={headerActionsVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      transition={Spring.presets.smooth}
      data-lightbox-header
    >
      <div
        className="no-drag-region pointer-events-auto flex items-center gap-2"
        style={NO_DRAG_STYLE}
        onClick={stopPropagation}
        data-lightbox-actions
      >
        <LightboxHeaderButton
          className={HEADER_ACTION_BUTTON_CLASS}
          description={openInBrowserLabel}
          onClick={() => window.open(src)}
        >
          <i className="i-mgc-external-link-cute-re" />
        </LightboxHeaderButton>
        {IN_ELECTRON && (
          <LightboxHeaderButton
            className={HEADER_ACTION_BUTTON_CLASS}
            description={downloadLabel}
            onClick={() => {
              ipcServices?.app.download(src)
            }}
          >
            <i className="i-mgc-download-2-cute-re" />
          </LightboxHeaderButton>
        )}

        <LightboxHeaderButton
          className={HEADER_CLOSE_BUTTON_CLASS}
          description={closeLabel}
          onClick={dismiss}
        >
          <i className="i-mgc-close-cute-re" />
        </LightboxHeaderButton>
      </div>
    </m.div>
  )
}

export interface PreviewMediaProps extends EntryMedia {
  fallbackUrl?: string
}
export const PreviewMediaContent: FC<{
  media: PreviewMediaProps[]
  initialIndex?: number
  children?: React.ReactNode
  onZoomChange?: (isZoomed: boolean) => void
}> = ({ media, initialIndex = 0, children, onZoomChange }) => {
  const autoPlayVideo = useGeneralSettingKey("autoPlayVideo")
  const videoRefs = useRef<(VideoPlayerRef | null)[]>([])
  const [emblaRef, emblaApi] = useEmblaCarousel({ loop: true, startIndex: initialIndex }, [
    WheelGesturesPlugin(),
  ])
  const [currentMedia, setCurrentMedia] = useState(media[initialIndex])

  // This only to delay show
  const [currentSlideIndex, setCurrentSlideIndex] = useState(initialIndex)

  useEffect(() => {
    if (emblaApi) {
      emblaApi.on("select", () => {
        const realIndex = emblaApi.selectedScrollSnap()
        setCurrentMedia(media[realIndex])
        setCurrentSlideIndex(realIndex)
      })
    }
  }, [emblaApi, media])

  const { ref } = useCurrentModal()

  // Keyboard
  useEffect(() => {
    if (!emblaApi) return
    const $container = ref.current
    if (!$container) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") emblaApi?.scrollPrev()
      if (e.key === "ArrowRight") emblaApi?.scrollNext()
    }
    $container.addEventListener("keydown", handleKeyDown)
    return () => $container.removeEventListener("keydown", handleKeyDown)
  }, [emblaApi, ref])

  const setVideoRef = useCallback((el: VideoPlayerRef | null, index: number) => {
    videoRefs.current[index] = el
  }, [])

  // Pause all videos when slide change
  // And play the current video if it's a video
  useEffect(() => {
    videoRefs.current.forEach((video) => {
      video?.controls.pause()
    })
    const currentVideo = videoRefs.current[currentSlideIndex]
    if (currentVideo && autoPlayVideo) {
      currentVideo.controls.play()
    }
  }, [autoPlayVideo, currentSlideIndex])

  const hasSideContent = Boolean(children)

  if (media.length === 0) return null
  if (media.length === 1) {
    const src = media[0]!.url!
    const { type } = media[0]!
    const isVideo = type === "video"
    return (
      <Wrapper src={src} onZoomChange={onZoomChange} canDragClose={!isVideo}>
        {(handleZoomChange) => [
          <Fragment key={src}>
            {isVideo ? (
              <VideoPlayer
                src={src}
                controls
                autoPlay={autoPlayVideo}
                muted
                className={cn(
                  "max-h-[calc(100vh-7rem)] rounded-lg object-contain shadow-2xl",
                  hasSideContent ? "max-w-full" : "max-w-[calc(100vw-6rem)]",
                )}
                onClick={stopPropagation}
              />
            ) : (
              <FallbackableImage
                fallbackUrl={media[0]!.fallbackUrl}
                alt="cover"
                src={src}
                height={media[0]!.height}
                width={media[0]!.width}
                blurhash={media[0]!.blurhash}
                hasSideContent={hasSideContent}
                onZoomChange={handleZoomChange}
              />
            )}
          </Fragment>,
          children,
        ]}
      </Wrapper>
    )
  }
  const currentSrc = currentMedia?.url ?? media[0]!.url!
  return (
    <Wrapper src={currentSrc} onZoomChange={onZoomChange} canDragClose={false}>
      {(handleZoomChange) => [
        <div key={"left"} className="group size-full overflow-hidden" ref={emblaRef}>
          <div className="flex size-full">
            {media.map((med, i) => (
              <div
                className="mr-2 flex size-full flex-none items-center justify-center"
                key={med.url}
              >
                {med.type === "video" ? (
                  <VideoPlayer
                    ref={(el) => setVideoRef(el, i)}
                    src={med.url}
                    muted
                    controls
                    className={cn(
                      "max-h-[calc(100vh-7rem)] rounded-lg object-contain shadow-2xl",
                      hasSideContent ? "max-w-full" : "max-w-[calc(100vw-6rem)]",
                    )}
                    onClick={stopPropagation}
                  />
                ) : (
                  <FallbackableImage
                    fallbackUrl={med.fallbackUrl}
                    alt="cover"
                    src={med.url}
                    loading="lazy"
                    height={med.height}
                    width={med.width}
                    blurhash={med.blurhash}
                    hasSideContent={hasSideContent}
                    onZoomChange={handleZoomChange}
                  />
                )}
              </div>
            ))}
          </div>

          {currentSlideIndex > 0 && (
            <GlassButton
              className="absolute left-2 top-1/2 z-[100] flex size-8 -translate-y-1/2 items-center justify-center rounded-full border-white/15 bg-black/45 text-white opacity-75 backdrop-blur-sm duration-200 hover:bg-black/70 hover:opacity-100 group-hover:opacity-100 lg:left-4 lg:size-10"
              onClick={() => {
                emblaApi?.scrollPrev()
              }}
            >
              <i className="i-mingcute-left-line text-lg lg:text-xl" />
            </GlassButton>
          )}

          {currentSlideIndex < media.length - 1 && (
            <GlassButton
              className="absolute right-2 top-1/2 z-[100] flex size-8 -translate-y-1/2 items-center justify-center rounded-full border-white/15 bg-black/45 text-white opacity-75 backdrop-blur-sm duration-200 hover:bg-black/70 hover:opacity-100 group-hover:opacity-100 lg:right-4 lg:size-10"
              onClick={() => {
                emblaApi?.scrollNext()
              }}
            >
              <i className="i-mingcute-right-line text-lg lg:text-xl" />
            </GlassButton>
          )}
        </div>,
        children,
      ]}
    </Wrapper>
  )
}

const FallbackableImage: FC<
  Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src"> & {
    src: string
    containerClassName?: string
    fallbackUrl?: string
    blurhash?: string
    hasSideContent?: boolean
    onZoomChange?: (isZoomed: boolean) => void
  }
> = ({
  src,
  fallbackUrl,
  containerClassName,
  hasSideContent = false,
  onZoomChange,
  loading,
  alt,
}) => {
  const replaceImgUrlIfNeed = useReplaceImgUrlIfNeed()
  const [currentSrc, setCurrentSrc] = useState(() => replaceImgUrlIfNeed(src))
  const [isAllError, setIsAllError] = useState(false)

  const [isLoading, setIsLoading] = useState(true)

  const [currentState, setCurrentState] = useState<"proxy" | "origin" | "fallback">(() =>
    currentSrc === src ? "origin" : "proxy",
  )

  const handleError = useCallback(() => {
    switch (currentState) {
      case "proxy": {
        if (currentSrc !== src) {
          setCurrentSrc(src)
          setCurrentState("origin")
        } else {
          if (fallbackUrl) {
            setCurrentSrc(fallbackUrl)
            setCurrentState("fallback")
          }
        }

        break
      }
      case "origin": {
        if (fallbackUrl) {
          setCurrentSrc(fallbackUrl)
          setCurrentState("fallback")
        } else {
          setIsAllError(true)
        }
        break
      }
      case "fallback": {
        setIsAllError(true)
      }
    }
  }, [currentSrc, currentState, fallbackUrl, src])

  return (
    <div className={cn("relative flex size-full items-center justify-center", containerClassName)}>
      {!isAllError && currentSrc && (
        <DOMImageViewer
          minZoom={1}
          maxZoom={2}
          src={currentSrc}
          alt={alt ?? "preview"}
          loading={loading}
          highResLoaded={!isLoading}
          hasSideContent={hasSideContent}
          onLoad={() => setIsLoading(false)}
          onError={handleError}
          onZoomChange={onZoomChange}
        />
      )}
      {isAllError && (
        <div className="center pointer-events-none absolute inset-0">
          <div
            className="center pointer-events-auto flex-col gap-3 rounded-xl bg-black/50 px-6 py-5 text-white backdrop-blur-sm"
            onClick={stopPropagation}
            tabIndex={-1}
          >
            <i className="i-mgc-close-cute-re text-[60px] text-red-400" />

            <span>Failed to load image</span>
            <div className="center gap-2">
              <MotionButtonBase
                className="pointer-events-auto underline underline-offset-4"
                onClick={() => {
                  setCurrentSrc(replaceImgUrlIfNeed(src))
                  setIsAllError(false)
                }}
              >
                Retry
              </MotionButtonBase>
              or
              <a
                className="pointer-events-auto underline underline-offset-4"
                href={src}
                target="_blank"
                rel="noreferrer"
              >
                Visit Original
              </a>
            </div>
          </div>
        </div>
      )}

      {currentState === "fallback" && (
        <div
          className="absolute bottom-8 left-1/2 mt-4 -translate-x-1/2 rounded-lg bg-material-thick px-3 py-2 text-center text-xs text-text opacity-70 backdrop-blur-background"
          onClick={stopPropagation}
        >
          <span>
            This image is preview in low quality, because the original image is not available.
          </span>
          <br />
          <span>
            You can{" "}
            <a
              href={src}
              target="_blank"
              rel="noreferrer"
              className="underline duration-200 hover:text-accent"
            >
              visit the original image
            </a>{" "}
            if you want to see the full quality.
          </span>
        </div>
      )}
    </div>
  )
}

const DOMImageViewer: FC<{
  height?: number
  width?: number
  onZoomChange?: (isZoomed: boolean) => any
  minZoom: number
  maxZoom: number
  src: string
  alt: string
  highResLoaded: boolean
  hasSideContent?: boolean
  loading?: "lazy" | "eager"
  onLoad?: () => void
  onError?: () => void
}> = ({
  height,
  width,
  onZoomChange,
  minZoom,
  maxZoom,
  src,
  alt,
  highResLoaded,
  hasSideContent = false,
  loading = "eager",
  onLoad,
  onError,
}) => {
  const { isDragging: isModalDragging, lastDragEndAt } = use(PreviewWrapperDragContext)
  const onTransformed = useCallback(
    (ref: ReactZoomPanPinchRef, state: Omit<ReactZoomPanPinchState, "previousScale">) => {
      const isZoomed = state.scale !== 1
      onZoomChange?.(isZoomed)
    },
    [onZoomChange],
  )
  const transformRef = useRef<ReactZoomPanPinchRef>(null)

  useEffect(() => {
    if (transformRef.current) {
      transformRef.current.resetTransform()
    }
  }, [src])

  const { dismiss } = useCurrentModal()

  return (
    <div className="relative size-full">
      <TransformWrapper
        ref={transformRef}
        initialScale={1}
        minScale={minZoom}
        maxScale={maxZoom}
        wheel={{
          step: 0.1,
        }}
        pinch={{
          step: 0.5,
        }}
        doubleClick={{
          step: 2,
          mode: "toggle",
          animationTime: 200,
          animationType: "easeInOutCubic",
        }}
        limitToBounds={true}
        centerOnInit={true}
        smooth={true}
        centerZoomedOut
        alignmentAnimation={{
          sizeX: 0,
          sizeY: 0,
          velocityAlignmentTime: 0.2,
        }}
        velocityAnimation={{
          sensitivity: 1,
          animationTime: 0.2,
        }}
        onTransformed={onTransformed}
      >
        <TransformComponent
          wrapperProps={{
            onClick: (e) => {
              if (
                (e as React.MouseEvent).detail >= 2 ||
                isModalDragging ||
                performance.now() - lastDragEndAt < 150
              ) {
                stopPropagation(e)
                return
              }
              const target = e.target as HTMLElement
              // If click is not on the image container, treat it as overlay click and dismiss
              if (!target.closest("[data-image-container]")) {
                stopPropagation(e)
                dismiss()
                return
              }
              stopPropagation(e)
            },
          }}
          wrapperClass="!w-full !h-full !absolute !inset-0 cursor-default"
          contentClass="!w-full !h-full flex items-center justify-center"
        >
          <div
            className="relative flex max-h-full max-w-full cursor-grab items-center justify-center overflow-hidden rounded-lg shadow-2xl"
            onClick={stopPropagation}
            tabIndex={-1}
            data-image-container
          >
            <img
              height={height}
              width={width}
              src={src || undefined}
              alt={alt}
              className={cn(
                "block size-auto max-h-[calc(100vh-7rem)] object-contain transition-opacity duration-150",
                hasSideContent ? "max-w-full" : "max-w-[calc(100vw-6rem)]",
                highResLoaded ? "opacity-100" : "opacity-0",
              )}
              draggable={false}
              loading={loading}
              decoding="async"
              onLoad={onLoad}
              onClick={stopPropagation}
              onError={onError}
            />
          </div>
        </TransformComponent>
      </TransformWrapper>
    </div>
  )
}
