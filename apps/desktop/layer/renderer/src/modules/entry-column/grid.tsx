import { useMobile } from "@suhui/components/hooks/useMobile.js"
import { useScrollViewElement } from "@suhui/components/ui/scroll-area/hooks.js"
import { FeedViewType } from "@suhui/constants"
import { useTypeScriptHappyCallback } from "@suhui/hooks"
import { LRUCache } from "@suhui/utils/lru-cache"
import type { Range, VirtualItem, Virtualizer } from "@tanstack/react-virtual"
import { useVirtualizer } from "@tanstack/react-virtual"
import type { FC, MutableRefObject } from "react"
import {
  Fragment,
  startTransition,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useEventCallback } from "usehooks-ts"

import { useUISettingKey } from "~/atoms/settings/ui"
import { MediaContainerWidthProvider } from "~/components/ui/media/MediaContainerWidthProvider"

import { EntryColumnShortcutHandler } from "./EntryColumnShortcutHandler"
import { EntryItemSkeleton } from "./EntryItemSkeleton"
import { EntryItem } from "./item"
import { PictureMasonry } from "./Items/picture-masonry"
import { shouldRenderGridSkeleton } from "./grid-utils"
import type { EntryListProps } from "./list"

export const EntryColumnGrid: FC<EntryListProps> = (props) => {
  const { entriesIds, feedId, hasNextPage, view, fetchNextPage, refetch } = props

  const isMobile = useMobile()
  const masonry = useUISettingKey("pictureViewMasonry") || isMobile
  const scrollRef = useScrollViewElement()

  // Masonic keeps the items around the viewport rendered, the neighbors of the current entry
  // among them, so the next or previous entry can be brought into view from the DOM
  const handleMasonryScrollTo = useEventCallback((index: number) => {
    const entryId = entriesIds[index]
    if (!entryId) return
    scrollRef
      ?.querySelector(`[data-entry-id="${CSS.escape(entryId)}"]`)
      ?.scrollIntoView({ block: "nearest" })
  })

  if (masonry && view === FeedViewType.Pictures) {
    return (
      <>
        <PictureMasonry
          key={feedId}
          hasNextPage={hasNextPage}
          endReached={fetchNextPage}
          data={entriesIds}
          Footer={props.Footer}
        />
        <EntryColumnShortcutHandler
          refetch={refetch}
          data={entriesIds}
          handleScrollTo={handleMasonryScrollTo}
        />
      </>
    )
  }
  return <VirtualGrid {...props} entriesIds={entriesIds} />
}

const capacity = 3 * 2
const offsetCache = new LRUCache<string, number>(capacity)
const measurementsCache = new LRUCache<string, VirtualItem[]>(capacity)

const ratioMap = {
  [FeedViewType.Pictures]: 1,
  //  16:9
  [FeedViewType.Videos]: 16 / 9,
}

const VirtualGrid: FC<EntryListProps> = (props) => {
  const scrollRef = useScrollViewElement()
  const [containerWidth, setContainerWidth] = useState(0)

  useEffect(() => {
    if (!scrollRef) return
    const handler = () => {
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
      const width = scrollRef.clientWidth - 2 * rem
      setContainerWidth(width)

      measureRef.current?.()
    }

    const observer = new ResizeObserver(handler)
    handler()
    observer.observe(scrollRef)
    return () => {
      observer.disconnect()
    }
  }, [scrollRef])

  const measureRef = useRef<() => void>(undefined)

  if (shouldRenderGridSkeleton(containerWidth)) {
    return <EntryItemSkeleton view={props.view} count={8} />
  }

  return <VirtualGridImpl {...props} containerWidth={containerWidth} measureRef={measureRef} />
}

const VirtualGridImpl: FC<
  EntryListProps & {
    containerWidth: number
    measureRef: MutableRefObject<(() => void) | undefined>
  }
> = (props) => {
  const {
    entriesIds,
    feedId,
    onRangeChange,
    fetchNextPage,
    refetch,
    view,
    Footer,
    hasNextPage,
    listRef,
    measureRef,
    containerWidth,
  } = props
  const scrollRef = useScrollViewElement()

  const columns = useMemo(() => {
    const width = containerWidth
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    let columnCount = 1 // default (grid-cols-1)
    if (width >= 32 * rem) columnCount = 2 // @lg (32rem)
    if (width >= 48 * rem) columnCount = 3 // @3xl (48rem)
    if (width >= 72 * rem) columnCount = 4 // @6xl (72rem)
    if (width >= 80 * rem) columnCount = 5 // @8xl (80rem)

    return Array.from({ length: columnCount }).fill(width / columnCount) as number[]
  }, [containerWidth])

  const pictureViewImageOnly = useUISettingKey("pictureViewImageOnly")
  const isImageOnly = view === FeedViewType.Pictures && pictureViewImageOnly

  // Calculate rows based on entries
  const rows = useMemo(() => {
    const itemsPerRow = columns.length
    const rowCount = Math.ceil(entriesIds.length / itemsPerRow)
    return Array.from({ length: rowCount }, (_, index) =>
      entriesIds.slice(index * itemsPerRow, (index + 1) * itemsPerRow),
    )
  }, [entriesIds, columns.length])

  const rowCacheKey = `${feedId}-row`
  const columnCacheKey = `${feedId}-column`

  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: columns.length,
    getScrollElement: () => scrollRef,
    estimateSize: (i) => columns[i]!,
    overscan: 5,
    initialOffset: offsetCache.get(columnCacheKey) ?? 0,
    initialMeasurementsCache: measurementsCache.get(columnCacheKey) ?? [],
    onChange: useTypeScriptHappyCallback(
      (virtualizer: Virtualizer<HTMLElement, Element>) => {
        if (!virtualizer.isScrolling) {
          measurementsCache.put(columnCacheKey, virtualizer.measurementsCache)
          offsetCache.put(columnCacheKey, virtualizer.scrollOffset ?? 0)
        }
      },
      [columnCacheKey],
    ),
  })

  const rowVirtualizer = useVirtualizer({
    count: rows.length + (hasNextPage ? 1 : 0) + (Footer && entriesIds.length > 0 ? 1 : 0),
    estimateSize: () => {
      return columns[0]! / ratioMap[view] + (!isImageOnly ? 58 : 0)
    },
    overscan: 5,
    gap: 8,
    getScrollElement: () => scrollRef,
    initialOffset: offsetCache.get(rowCacheKey) ?? 0,
    initialMeasurementsCache: measurementsCache.get(rowCacheKey) ?? [],
    paddingEnd: 32,
    onChange: useTypeScriptHappyCallback(
      (virtualizer: Virtualizer<HTMLElement, Element>) => {
        if (!virtualizer.isScrolling) {
          measurementsCache.put(rowCacheKey, virtualizer.measurementsCache)
          offsetCache.put(rowCacheKey, virtualizer.scrollOffset ?? 0)
        }

        if (!virtualizer.range) return

        const columnCount = columns.length
        const realRange = {
          startIndex: virtualizer.range.startIndex * columnCount,
          endIndex: virtualizer.range.endIndex * columnCount,
        }

        onRangeChange?.(realRange as Range)
      },
      [rowCacheKey, columns.length, onRangeChange],
    ),
  })

  useEffect(() => {
    if (!listRef) return
    listRef.current = rowVirtualizer
  }, [rowVirtualizer, listRef])

  useLayoutEffect(() => {
    measureRef.current = () => {
      rowVirtualizer.measure()
      columnVirtualizer.measure()
    }
    measureRef.current?.()
  }, [columnVirtualizer, measureRef, rowVirtualizer, isImageOnly])

  const virtualItems = rowVirtualizer.getVirtualItems()
  useEffect(() => {
    if (!hasNextPage) return

    const lastItem = virtualItems.at(-1)

    if (!lastItem) {
      return
    }

    const isLoaderRow = lastItem.index >= rows.length

    if (isLoaderRow) {
      fetchNextPage()
    }
  }, [fetchNextPage, hasNextPage, rows.length, virtualItems])

  // The entries fill the rows from left to right, so the row of an entry follows from its index
  const handleScrollTo = useEventCallback((index: number) => {
    rowVirtualizer.scrollToIndex(Math.floor(index / columns.length))
  })

  const [ready, setReady] = useState(false)

  useEffect(() => {
    startTransition(() => {
      setReady(true)
    })
  }, [])

  return (
    <div
      className="relative mx-4"
      style={{
        height: `${rowVirtualizer.getTotalSize()}px`,
      }}
    >
      {rowVirtualizer.getVirtualItems().map((virtualRow) => {
        const footerRowIndex = rows.length + (hasNextPage ? 1 : 0)
        const isFooterRow = Footer && entriesIds.length > 0 && virtualRow.index === footerRowIndex

        if (isFooterRow && ready) {
          return (
            <div
              key={virtualRow.key}
              className="absolute left-0 top-4 w-full"
              style={{
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {typeof Footer === "function" ? <Footer /> : Footer}
            </div>
          )
        }

        return (
          <Fragment key={virtualRow.key}>
            {columnVirtualizer.getVirtualItems().map((virtualColumn) => {
              const currentRow = rows[virtualRow.index] || []
              const columnIndex = virtualColumn.index
              const isDataRow = virtualRow.index < rows.length
              const hasEntry = currentRow[columnIndex]
              const isSkeletonRow = virtualRow.index === rows.length

              let content: React.ReactNode = null
              if (isDataRow && hasEntry) {
                content = ready && <EntryItem entryId={currentRow[columnIndex]!} view={view} />
              } else if (
                (isDataRow && !hasEntry && hasNextPage) ||
                (isSkeletonRow && hasNextPage && ready)
              ) {
                content = ready && <EntryItemSkeleton view={view} count={1} />
              }

              if (!content) return null

              return (
                <div
                  ref={columnVirtualizer.measureElement}
                  key={virtualColumn.key}
                  data-index={virtualColumn.index}
                  className="absolute left-0 top-4"
                  style={{
                    height: `${virtualRow.size}px`,
                    width: `${virtualColumn.size}px`,
                    transform: `translateX(${virtualColumn.start}px) translateY(${virtualRow.start}px)`,
                  }}
                >
                  <MediaContainerWidthProvider width={columns[virtualColumn.index] ?? 0}>
                    {content}
                  </MediaContainerWidthProvider>
                </div>
              )
            })}
          </Fragment>
        )
      })}

      <EntryColumnShortcutHandler
        refetch={refetch}
        data={entriesIds}
        handleScrollTo={handleScrollTo}
      />
    </div>
  )
}
