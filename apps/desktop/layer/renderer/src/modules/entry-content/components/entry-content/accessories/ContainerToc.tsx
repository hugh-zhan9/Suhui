import { getViewport } from "@suhui/components/hooks/useViewport.js"
import { CircleProgress } from "@suhui/components/icons/Progress.js"
import { MotionButtonBase } from "@suhui/components/ui/button/index.js"
import { RootPortal } from "@suhui/components/ui/portal/index.jsx"
import { useScrollViewElement } from "@suhui/components/ui/scroll-area/hooks.js"
import { springScrollTo } from "@suhui/utils/scroller"
import { cn } from "@suhui/utils/utils"
import { useStore } from "jotai"
import { memo, useEffect, useState } from "react"

import { setAIPanelVisibility } from "~/atoms/settings/ai"
import type { TocRef } from "~/components/ui/markdown/components/Toc"
import { Toc } from "~/components/ui/markdown/components/Toc"
import { useFeature } from "~/hooks/biz/useFeature"
import { useWrappedElement, useWrappedElementSize } from "~/providers/wrapped-element-provider"

const useReadPercent = () => {
  const y = 55
  const { h } = useWrappedElementSize()

  const scrollElement = useScrollViewElement()
  const [readState, setReadState] = useState({ percent: 0, scrollTop: 0, scrollable: false })

  const store = useStore()
  useEffect(() => {
    if (!scrollElement) return

    let frame = 0
    let lastPercent = -1
    let lastScrollTop = -1
    let lastScrollable: boolean | null = null

    const update = () => {
      frame = 0
      const scrollTop = scrollElement.scrollTop
      const scrollable = scrollElement.scrollHeight > scrollElement.clientHeight + 24
      const winHeight = getViewport(store).h
      const deltaHeight = Math.min(scrollTop, winHeight)
      const percent =
        Math.floor(Math.min(Math.max(0, ((scrollTop - y + deltaHeight) / h) * 100), 100)) || 0

      if (percent === lastPercent && scrollTop === lastScrollTop && scrollable === lastScrollable) {
        return
      }

      lastPercent = percent
      lastScrollTop = scrollTop
      lastScrollable = scrollable
      setReadState({ percent, scrollTop, scrollable })
    }

    const handler = () => {
      if (frame) return
      frame = requestAnimationFrame(update)
    }

    update()
    scrollElement.addEventListener("scroll", handler, { passive: true })
    return () => {
      scrollElement.removeEventListener("scroll", handler)
      if (frame) {
        cancelAnimationFrame(frame)
      }
    }
  }, [h, scrollElement, store])

  return [readState.percent, readState.scrollTop, readState.scrollable] as const
}

const BackTopIndicator: Component = memo(({ className }) => {
  const [readPercent, , scrollable] = useReadPercent()
  const scrollElement = useScrollViewElement()
  const aiEnabled = useFeature("ai")

  if (!scrollable) return null

  return (
    <span
      className={cn(
        "mt-2 flex grow flex-col px-2 font-sans text-sm text-gray-800 dark:text-neutral-300",
        className,
      )}
    >
      <div className="flex items-center gap-2 tabular-nums">
        <CircleProgress percent={readPercent!} size={14} strokeWidth={2} />
        <span>{readPercent}%</span>
        <br />
      </div>
      {aiEnabled && (
        <MotionButtonBase
          onClick={() => {
            setAIPanelVisibility(true)
          }}
          className={cn(
            "mt-1 flex flex-nowrap items-center gap-2 text-sm opacity-50 transition-all duration-500 hover:opacity-100",
          )}
        >
          <i className="i-mgc-ai-cute-re" />
          <span>Ask AI</span>
        </MotionButtonBase>
      )}
      <MotionButtonBase
        onClick={() => {
          springScrollTo(0, scrollElement!)
        }}
        className={cn(
          "mt-1 flex flex-nowrap items-center gap-2 opacity-50 transition-all duration-500 hover:opacity-100",
          readPercent! > 10 ? "" : "pointer-events-none opacity-0",
        )}
      >
        <i className="i-mingcute-arrow-up-circle-line" />
        <span className="whitespace-nowrap">Back Top</span>
      </MotionButtonBase>
    </span>
  )
})

export const ContainerToc = memo(
  ({
    ref,
    className,
    stickyClassName,
  }: ComponentType & {
    ref?: React.Ref<TocRef | null>
    className?: string
    stickyClassName?: string
  }) => {
    const wrappedElement = useWrappedElement()

    return (
      <RootPortal to={wrappedElement!}>
        <div
          className={cn(
            "group absolute right-[-130px] top-0 hidden h-full w-[100px] @[770px]:block",
            className,
          )}
          data-hide-in-print
        >
          <div className={cn("sticky top-0", stickyClassName)}>
            <Toc
              ref={ref}
              className={cn(
                "flex flex-col items-end animate-in fade-in-0 slide-in-from-bottom-12 easing-spring spring-soft",
                "max-h-[calc(100vh-100px)] overflow-auto scrollbar-none",
                "@[700px]:-translate-x-12 @[800px]:-translate-x-4 @[900px]:translate-x-0 @[900px]:items-start",
              )}
            />
            <BackTopIndicator
              className={
                "@[700px]:-translate-x-4 @[800px]:-translate-x-8 @[900px]:translate-x-0 @[900px]:items-start"
              }
            />
          </div>
        </div>
      </RootPortal>
    )
  },
)
