import {
  getReadonlyRoute,
  getStableRouterNavigate,
  useReadonlyRouteSelector,
} from "@suhui/components/atoms/route.js"
import { MemoedDangerousHTMLStyle } from "@suhui/components/common/MemoedDangerousHTMLStyle.js"
import { RootPortal } from "@suhui/components/ui/portal/index.js"
import { FeedViewType } from "@suhui/constants"
import type { VocabContextSource } from "@suhui/shared/vocab"
import { runtimeClient } from "@suhui/store/runtime"
import type { RuntimeVocabEchoContext, RuntimeVocabEchoItem } from "@suhui/store/runtime/types"
import { getSubscriptionByFeedId } from "@suhui/store/subscription/getter"
import { cn } from "@suhui/utils"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useGeneralSettingKey } from "~/atoms/settings/general"
import { navigateEntry } from "~/hooks/biz/useNavigateEntry"
import {
  buildTextIndex,
  locateHighlightRanges,
  TRANSLATION_ELEMENT_SELECTOR,
} from "~/lib/highlight-range"
import { getArticleSelectionOffsets } from "~/lib/simple-text-selection"
import { toast } from "~/lib/toast"
import type { VocabEchoMatch, VocabTracebackParams } from "~/lib/vocab-echo"
import {
  dispatchVocabUpdated,
  ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME,
  ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME,
  extractSurroundingSentence,
  hasVocabTracebackParams,
  readVocabTracebackParams,
  scanArticleForVocabEchoes,
  speakOfflineText,
  stopOfflineSpeech,
  stripVocabTracebackParams,
  subscribeVocabUpdated,
  VOCAB_TRACEBACK_PARAM_CONTEXT,
  VOCAB_TRACEBACK_PARAM_QUOTE,
  VOCAB_TRACEBACK_PARAM_SOURCE,
} from "~/lib/vocab-echo"

const TRACEBACK_PULSE_MS = 2500
const HOVER_OPEN_DELAY_MS = 260
const HOVER_CLOSE_DELAY_MS = 220
const CARD_WIDTH = 352
const CARD_MAX_HEIGHT = 420
const VIEWPORT_PADDING = 12

const ECHO_HIGHLIGHT_STYLE = `
::highlight(${ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME}) {
  text-decoration: underline dashed;
  text-decoration-color: rgb(56 189 248 / 0.75);
}

[data-theme="dark"] ::highlight(${ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME}) {
  text-decoration: underline dashed;
  text-decoration-color: rgb(56 189 248 / 0.85);
}

::highlight(${ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME}) {
  background-color: rgb(56 189 248 / 0.34);
}

[data-theme="dark"] ::highlight(${ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME}) {
  background-color: rgb(56 189 248 / 0.38);
}
`

const paintedEchoLayers = new Map<object, Range[]>()
const paintedTracebackLayers = new Map<object, Range[]>()

const flushHighlightRegistry = (name: string, layers: Map<object, Range[]>) => {
  if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") return

  const ranges = [...layers.values()].flat()
  if (ranges.length === 0) {
    CSS.highlights.delete(name)
    return
  }
  CSS.highlights.set(name, new Highlight(...ranges))
}

const normalizeWhitespace = (value: string) => value.trim().replaceAll(/\s+/g, " ")
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

interface SimpleRect {
  top: number
  right: number
  bottom: number
  left: number
  width: number
  height: number
}

interface ActiveEchoState {
  match: VocabEchoMatch
  rect: SimpleRect
  pinned: boolean
}

function getViewport() {
  if (typeof window === "undefined") return { width: 1024, height: 768 }
  const width =
    typeof window.innerWidth === "number" &&
    Number.isFinite(window.innerWidth) &&
    window.innerWidth > 0
      ? window.innerWidth
      : 1024
  const height =
    typeof window.innerHeight === "number" &&
    Number.isFinite(window.innerHeight) &&
    window.innerHeight > 0
      ? window.innerHeight
      : 768
  return { width, height }
}

function toSimpleRect(rect: DOMRect | DOMRectReadOnly): SimpleRect {
  return {
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  }
}

function hitTestEchoMatches(
  matches: VocabEchoMatch[],
  clientX: number,
  clientY: number,
): { match: VocabEchoMatch; rect: SimpleRect } | null {
  for (const match of matches) {
    const rawRects =
      typeof match.range.getClientRects === "function" ? [...match.range.getClientRects()] : []
    const rects =
      rawRects.length > 0
        ? rawRects
        : typeof match.range.getBoundingClientRect === "function"
          ? [match.range.getBoundingClientRect()]
          : []

    for (const rect of rects) {
      if (rect.width <= 0 && rect.height <= 0) continue
      if (
        clientX >= rect.left - 1 &&
        clientX <= rect.right + 1 &&
        clientY >= rect.top - 1 &&
        clientY <= rect.bottom + 3
      ) {
        return { match, rect: toSimpleRect(rect) }
      }
    }
  }
  return null
}

function hasActiveTextSelection(root: ParentNode): boolean {
  const shadowSel = (root as unknown as Document).getSelection?.()
  if (shadowSel && !shadowSel.isCollapsed && shadowSel.toString().trim().length > 0) {
    return true
  }
  const docSel = typeof document !== "undefined" ? document.getSelection?.() : null
  if (docSel && !docSel.isCollapsed && docSel.toString().trim().length > 0) {
    return true
  }
  return false
}

function locateCaseInsensitiveFallback(article: Element, quote: string): Range[] {
  const target = normalizeWhitespace(quote).toLowerCase()
  if (!target) return []

  const hasTranslations = article.querySelector(TRANSLATION_ELEMENT_SELECTOR) !== null
  const layers = hasTranslations ? (["original", "translation"] as const) : (["all"] as const)

  for (const layer of layers) {
    const index = buildTextIndex(article, layer)
    if (!index.text) continue
    const pos = index.text.toLowerCase().indexOf(target)
    if (pos === -1) continue

    const first = index.positions[pos]
    const last = index.positions[pos + target.length - 1]
    if (!first || !last) continue
    const range = first.node.ownerDocument.createRange()
    range.setStart(first.node, first.offset)
    range.setEnd(last.node, last.offset + 1)
    return [range]
  }
  return []
}

function locateTracebackRanges(
  article: Element,
  traceback: VocabTracebackParams,
  items: RuntimeVocabEchoItem[],
): Range[] {
  let matchedCtx: RuntimeVocabEchoContext | null = null
  if (traceback.contextId) {
    for (const item of items) {
      const ctx = item.contexts.find((c) => c.id === traceback.contextId)
      if (ctx) {
        matchedCtx = ctx
        break
      }
    }
  }

  const candidates: string[] = []
  if (matchedCtx?.sentence) candidates.push(matchedCtx.sentence)
  if (traceback.quote) candidates.push(traceback.quote)
  if (matchedCtx?.quote && matchedCtx.quote !== traceback.quote) {
    candidates.push(matchedCtx.quote)
  }

  for (const candidate of candidates) {
    const exact = locateHighlightRanges(article, [{ quote: candidate }])
    if (exact.length > 0) return exact
  }

  for (const candidate of candidates) {
    const fallback = locateCaseInsensitiveFallback(article, candidate)
    if (fallback.length > 0) return fallback
  }

  return []
}

function clearTracebackQueryParams(): void {
  const route = getReadonlyRoute()
  const navigate = getStableRouterNavigate()
  if (navigate && hasVocabTracebackParams(route.location.search)) {
    const cleanedSearch = stripVocabTracebackParams(route.location.search)
    void navigate(`${route.location.pathname}${cleanedSearch}${route.location.hash}`, {
      replace: true,
    })
  }

  if (typeof window === "undefined" || typeof window.history?.replaceState !== "function") return

  if (hasVocabTracebackParams(window.location.search)) {
    const cleanedSearch = stripVocabTracebackParams(window.location.search)
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${cleanedSearch}${window.location.hash}`,
    )
    return
  }

  const hashQueryIndex = window.location.hash.indexOf("?")
  if (hashQueryIndex !== -1) {
    const hashBase = window.location.hash.slice(0, hashQueryIndex)
    const hashQuery = window.location.hash.slice(hashQueryIndex)
    if (hasVocabTracebackParams(hashQuery)) {
      const cleanedHashQuery = stripVocabTracebackParams(hashQuery)
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${window.location.search}${hashBase}${cleanedHashQuery}`,
      )
    }
  }
}

export interface EntryVocabEchoLayerProps {
  entryId: string
  source: VocabContextSource
}

export function EntryVocabEchoLayer({ entryId, source }: EntryVocabEchoLayerProps) {
  const vocabLearningEnabled = useGeneralSettingKey("vocabLearningEnabled") === true
  if (!vocabLearningEnabled) return null

  return <ActiveEntryVocabEchoLayer entryId={entryId} source={source} />
}

function ActiveEntryVocabEchoLayer({ entryId, source }: EntryVocabEchoLayerProps) {
  const anchorRef = useRef<HTMLSpanElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const matchesRef = useRef<VocabEchoMatch[]>([])
  const itemsRef = useRef<RuntimeVocabEchoItem[]>([])
  const activeEchoRef = useRef<ActiveEchoState | null>(null)
  const hoverOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverTargetKeyRef = useRef<string | null>(null)
  const tracebackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tracebackTokenRef = useRef<object>({})
  const handledTracebackKeyRef = useRef<string | null>(null)

  const routeSearch = useReadonlyRouteSelector((route) => route.location.search)
  const [windowLocationTick, setWindowLocationTick] = useState(0)
  const [items, setItems] = useState<RuntimeVocabEchoItem[]>([])
  const [itemsLoaded, setItemsLoaded] = useState(false)
  const [activeEcho, setActiveEcho] = useState<ActiveEchoState | null>(null)
  const [isMutating, setIsMutating] = useState(false)
  const [viewport, setViewport] = useState(() => getViewport())

  itemsRef.current = items
  activeEchoRef.current = activeEcho

  const traceback = useMemo(() => {
    void windowLocationTick
    return readVocabTracebackParams(routeSearch)
  }, [routeSearch, windowLocationTick])

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current) {
      clearTimeout(hoverOpenTimerRef.current)
      hoverOpenTimerRef.current = null
    }
    if (hoverCloseTimerRef.current) {
      clearTimeout(hoverCloseTimerRef.current)
      hoverCloseTimerRef.current = null
    }
  }, [])

  const closeCard = useCallback(() => {
    clearHoverTimers()
    hoverTargetKeyRef.current = null
    setActiveEcho(null)
  }, [clearHoverTimers])

  useEffect(() => {
    const handleResize = () => setViewport(getViewport())
    const handleNav = () => setWindowLocationTick((v) => v + 1)
    window.addEventListener?.("resize", handleResize)
    window.addEventListener?.("popstate", handleNav)
    window.addEventListener?.("hashchange", handleNav)
    return () => {
      window.removeEventListener?.("resize", handleResize)
      window.removeEventListener?.("popstate", handleNav)
      window.removeEventListener?.("hashchange", handleNav)
      stopOfflineSpeech()
    }
  }, [])

  // Reset per-entry state when switching articles
  useEffect(() => {
    closeCard()
    handledTracebackKeyRef.current = null
  }, [entryId, source, closeCard])

  // Fetch active non-mastered items & refresh on vocab update events
  useEffect(() => {
    let active = true
    let requestSeq = 0

    const fetchItems = () => {
      const seq = ++requestSeq
      void runtimeClient.vocab
        .listActiveForEcho()
        .then((next) => {
          if (!active || seq !== requestSeq) return
          setItems(next ?? [])
        })
        .catch(() => {
          if (!active || seq !== requestSeq) return
        })
        .finally(() => {
          if (active && seq === requestSeq) {
            setItemsLoaded(true)
          }
        })
    }

    fetchItems()
    const unsubscribe = subscribeVocabUpdated(fetchItems)
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  // Keep activeEcho item reference fresh whenever `items` updates
  useEffect(() => {
    setActiveEcho((prev) => {
      if (!prev) return null
      const latest = items.find((item) => item.id === prev.match.vocabId)
      if (!latest) return null
      if (latest === prev.match.item) return prev
      return {
        ...prev,
        match: {
          ...prev.match,
          item: latest,
        },
      }
    })
  }, [items])

  // Paint echo underlines via CSS Custom Highlight API & attach hit-test listeners
  useEffect(() => {
    const anchor = anchorRef.current
    if (!anchor) return

    const root = anchor.getRootNode() as ParentNode
    if (typeof root.querySelector !== "function") return

    const token = {}
    let frame = 0

    const apply = () => {
      const article = root.querySelector("article")
      const nextMatches = article ? scanArticleForVocabEchoes(article, items) : []
      matchesRef.current = nextMatches
      paintedEchoLayers.set(
        token,
        nextMatches.map((match) => match.range),
      )
      flushHighlightRegistry(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME, paintedEchoLayers)
    }

    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(apply)
    })
    observer.observe(root as Node, { childList: true, subtree: true, characterData: true })
    apply()

    const handleClick = (event: Event) => {
      const mouseEvent = event as MouseEvent
      if (mouseEvent.button !== 0) return
      if (mouseEvent.target instanceof Node && cardRef.current?.contains(mouseEvent.target)) return
      if (hasActiveTextSelection(root)) return

      const hit = hitTestEchoMatches(matchesRef.current, mouseEvent.clientX, mouseEvent.clientY)
      if (hit) {
        clearHoverTimers()
        hoverTargetKeyRef.current = null
        setActiveEcho({ match: hit.match, rect: hit.rect, pinned: true })
      } else if (activeEchoRef.current) {
        closeCard()
      }
    }

    const handleMouseMove = (event: Event) => {
      const mouseEvent = event as MouseEvent
      if (mouseEvent.buttons !== 0) return
      if (mouseEvent.target instanceof Node && cardRef.current?.contains(mouseEvent.target)) return
      if (activeEchoRef.current?.pinned) return
      if (hasActiveTextSelection(root)) return

      const hit = hitTestEchoMatches(matchesRef.current, mouseEvent.clientX, mouseEvent.clientY)
      if (hit) {
        if (hoverCloseTimerRef.current) {
          clearTimeout(hoverCloseTimerRef.current)
          hoverCloseTimerRef.current = null
        }
        const key = `${hit.match.vocabId}:${Math.round(hit.rect.top)}:${Math.round(hit.rect.left)}`
        if (hoverTargetKeyRef.current === key && activeEchoRef.current) return
        hoverTargetKeyRef.current = key
        if (hoverOpenTimerRef.current) clearTimeout(hoverOpenTimerRef.current)
        hoverOpenTimerRef.current = setTimeout(() => {
          hoverOpenTimerRef.current = null
          setActiveEcho({ match: hit.match, rect: hit.rect, pinned: false })
        }, HOVER_OPEN_DELAY_MS)
      } else {
        hoverTargetKeyRef.current = null
        if (hoverOpenTimerRef.current) {
          clearTimeout(hoverOpenTimerRef.current)
          hoverOpenTimerRef.current = null
        }
        if (activeEchoRef.current && !activeEchoRef.current.pinned && !hoverCloseTimerRef.current) {
          hoverCloseTimerRef.current = setTimeout(() => {
            hoverCloseTimerRef.current = null
            setActiveEcho((prev) => (prev && !prev.pinned ? null : prev))
          }, HOVER_CLOSE_DELAY_MS)
        }
      }
    }

    const handleMouseLeave = () => {
      hoverTargetKeyRef.current = null
      if (hoverOpenTimerRef.current) {
        clearTimeout(hoverOpenTimerRef.current)
        hoverOpenTimerRef.current = null
      }
      if (activeEchoRef.current && !activeEchoRef.current.pinned && !hoverCloseTimerRef.current) {
        hoverCloseTimerRef.current = setTimeout(() => {
          hoverCloseTimerRef.current = null
          setActiveEcho((prev) => (prev && !prev.pinned ? null : prev))
        }, HOVER_CLOSE_DELAY_MS)
      }
    }

    root.addEventListener("click", handleClick)
    root.addEventListener("mousemove", handleMouseMove)
    root.addEventListener("mouseleave", handleMouseLeave)

    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      clearHoverTimers()
      root.removeEventListener("click", handleClick)
      root.removeEventListener("mousemove", handleMouseMove)
      root.removeEventListener("mouseleave", handleMouseLeave)
      matchesRef.current = []
      paintedEchoLayers.delete(token)
      flushHighlightRegistry(ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME, paintedEchoLayers)
    }
  }, [items, clearHoverTimers, closeCard])

  // Dismiss echo card on Escape or outside pointerdown
  useEffect(() => {
    if (!activeEcho) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeCard()
    }
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && cardRef.current?.contains(event.target)) return
      const anchor = anchorRef.current
      const root = anchor?.getRootNode()
      if (root && event.composedPath?.().includes(root)) {
        const hit = hitTestEchoMatches(matchesRef.current, event.clientX, event.clientY)
        if (hit) return
      }
      closeCard()
    }
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && cardRef.current?.contains(event.target)) return
      closeCard()
    }
    window.addEventListener?.("keydown", handleKeyDown)
    window.addEventListener?.("pointerdown", handlePointerDown, true)
    window.addEventListener?.("scroll", handleScroll, true)
    return () => {
      window.removeEventListener?.("keydown", handleKeyDown)
      window.removeEventListener?.("pointerdown", handlePointerDown, true)
      window.removeEventListener?.("scroll", handleScroll, true)
    }
  }, [activeEcho, closeCard])

  // URL query-param traceback: locate quote -> smooth scroll to center -> pulse 2.5s -> clean params
  useEffect(() => {
    if (!traceback || !itemsLoaded) return
    if (traceback.source === "readability" && source !== "readability") return

    const tracebackKey = `${entryId}:${source}:${traceback.contextId ?? ""}:${traceback.quote ?? ""}`
    if (handledTracebackKeyRef.current === tracebackKey) return

    const anchor = anchorRef.current
    if (!anchor) return
    const root = anchor.getRootNode() as ParentNode
    if (typeof root.querySelector !== "function") return

    const token = tracebackTokenRef.current
    let frame = 0

    const tryTraceback = (): boolean => {
      if (handledTracebackKeyRef.current === tracebackKey) return true
      const article = root.querySelector("article")
      if (!article) return false

      const ranges = locateTracebackRanges(article, traceback, itemsRef.current)
      if (ranges.length === 0) return false

      handledTracebackKeyRef.current = tracebackKey

      const firstRange = ranges[0]!
      const targetEl =
        firstRange.startContainer instanceof Element
          ? firstRange.startContainer
          : firstRange.startContainer.parentElement
      targetEl?.scrollIntoView?.({
        behavior: "smooth",
        block: "center",
        inline: "nearest",
      })

      paintedTracebackLayers.set(token, ranges)
      flushHighlightRegistry(ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME, paintedTracebackLayers)

      if (tracebackTimerRef.current) clearTimeout(tracebackTimerRef.current)
      tracebackTimerRef.current = setTimeout(() => {
        tracebackTimerRef.current = null
        paintedTracebackLayers.delete(token)
        flushHighlightRegistry(ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME, paintedTracebackLayers)
      }, TRACEBACK_PULSE_MS)

      clearTracebackQueryParams()
      return true
    }

    if (tryTraceback()) return

    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (tryTraceback()) {
          observer.disconnect()
        }
      })
    })
    observer.observe(root as Node, { childList: true, subtree: true, characterData: true })

    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [entryId, source, traceback, itemsLoaded])

  // Clean up traceback highlight on unmount or entry change
  useEffect(() => {
    const token = tracebackTokenRef.current
    return () => {
      if (tracebackTimerRef.current) {
        clearTimeout(tracebackTimerRef.current)
        tracebackTimerRef.current = null
      }
      paintedTracebackLayers.delete(token)
      flushHighlightRegistry(ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME, paintedTracebackLayers)
    }
  }, [entryId])

  const hasCurrentContextSaved = useMemo(() => {
    if (!activeEcho) return false
    const targetSentence = normalizeWhitespace(activeEcho.match.sentence).toLowerCase()
    return activeEcho.match.item.contexts.some(
      (ctx) =>
        ctx.entryId === entryId &&
        normalizeWhitespace(ctx.sentence).toLowerCase() === targetSentence,
    )
  }, [activeEcho, entryId])

  const handleAppendCurrentSentence = useCallback(async () => {
    if (!activeEcho || isMutating) return
    setIsMutating(true)
    try {
      const anchor = anchorRef.current
      const root = anchor?.getRootNode() as ParentNode | undefined
      const article =
        root && typeof root.querySelector === "function" ? root.querySelector("article") : null

      const extracted = article
        ? extractSurroundingSentence(article, activeEcho.match.range)
        : {
            sentence: activeEcho.match.sentence,
            paragraph: activeEcho.match.sentence,
            translation: null,
          }
      const offsets = article ? getArticleSelectionOffsets(article, activeEcho.match.range) : {}

      const sentenceToSave =
        extracted.sentence || activeEcho.match.sentence || activeEcho.match.matchedText
      const created = await runtimeClient.vocab.addContext(activeEcho.match.vocabId, {
        entryId,
        source,
        sentence: sentenceToSave,
        translation: extracted.translation,
        quote: activeEcho.match.matchedText,
        prefix: offsets.prefix ?? "",
        suffix: offsets.suffix ?? "",
        startOffset: offsets.startOffset ?? null,
        endOffset: offsets.endOffset ?? null,
      })

      const newContext: RuntimeVocabEchoContext = {
        id: created.id,
        entryId: created.entryId,
        source: created.source,
        sentence: created.sentence,
        translation: created.translation,
        quote: created.quote,
        articleTitle: created.articleTitle,
        articleUrl: created.articleUrl,
        feedId: created.feedId,
        createdAt: created.createdAt,
      }

      setItems((prev) =>
        prev.map((item) => {
          if (item.id !== activeEcho.match.vocabId) return item
          if (item.contexts.some((ctx) => ctx.id === newContext.id)) return item
          return { ...item, contexts: [newContext, ...item.contexts] }
        }),
      )
      dispatchVocabUpdated()
      toast.success("已追加当前例句")
    } catch (error) {
      toast.error("追加例句失败", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setIsMutating(false)
    }
  }, [activeEcho, isMutating, entryId, source])

  const handleMarkMastered = useCallback(async () => {
    if (!activeEcho || isMutating) return
    const targetId = activeEcho.match.vocabId
    setIsMutating(true)
    try {
      await runtimeClient.vocab.update(targetId, { status: "mastered" })
      setItems((prev) => prev.filter((item) => item.id !== targetId))
      closeCard()
      dispatchVocabUpdated()
      toast.success("已标为已掌握")
    } catch (error) {
      toast.error("更新掌握状态失败", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setIsMutating(false)
    }
  }, [activeEcho, isMutating, closeCard])

  const handleNavigateContext = useCallback(
    (ctx: RuntimeVocabEchoContext) => {
      const normalizedFeedId = ctx.feedId?.trim() || null
      const subscriptionView = normalizedFeedId
        ? getSubscriptionByFeedId(normalizedFeedId)?.view
        : undefined
      const isXArticleUrl = Boolean(
        ctx.articleUrl && /^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(ctx.articleUrl),
      )
      const view =
        subscriptionView ??
        (ctx.source === "x_reply" || isXArticleUrl
          ? FeedViewType.SocialMedia
          : FeedViewType.Articles)
      const params = new URLSearchParams()
      params.set(VOCAB_TRACEBACK_PARAM_CONTEXT, ctx.id)
      params.set(VOCAB_TRACEBACK_PARAM_SOURCE, ctx.source)
      params.set(VOCAB_TRACEBACK_PARAM_QUOTE, ctx.quote?.trim() || ctx.sentence?.trim() || "")
      closeCard()
      navigateEntry({
        entryId: `${encodeURIComponent(ctx.entryId)}?${params.toString()}`,
        feedId: normalizedFeedId,
        view,
      })
    },
    [closeCard],
  )

  const cardPosition = useMemo(() => {
    if (!activeEcho) return null
    const width = Math.max(240, Math.min(CARD_WIDTH, viewport.width - VIEWPORT_PADDING * 2))
    const left = clamp(
      activeEcho.rect.left,
      VIEWPORT_PADDING,
      Math.max(VIEWPORT_PADDING, viewport.width - width - VIEWPORT_PADDING),
    )
    const belowTop = activeEcho.rect.bottom + 8
    const availableBelow = viewport.height - belowTop - VIEWPORT_PADDING
    const availableAbove = activeEcho.rect.top - VIEWPORT_PADDING - 8

    if (availableBelow >= 180 || availableBelow >= availableAbove) {
      return {
        top: belowTop,
        left,
        width,
        maxHeight: Math.max(150, Math.min(CARD_MAX_HEIGHT, availableBelow)),
      }
    }
    const maxHeight = Math.max(150, Math.min(CARD_MAX_HEIGHT, availableAbove))
    return {
      top: Math.max(VIEWPORT_PADDING, activeEcho.rect.top - 8 - maxHeight),
      left,
      width,
      maxHeight,
    }
  }, [activeEcho, viewport])

  return (
    <>
      <MemoedDangerousHTMLStyle>{ECHO_HIGHLIGHT_STYLE}</MemoedDangerousHTMLStyle>
      <span ref={anchorRef} aria-hidden style={{ display: "none" }} />
      {activeEcho && cardPosition ? (
        <RootPortal>
          <div
            ref={cardRef}
            role="dialog"
            aria-label={`生词复现：${activeEcho.match.item.term}`}
            className="pointer-events-auto fixed z-[74] flex flex-col overflow-hidden rounded-xl border border-border/70 bg-material-opaque text-text shadow-xl backdrop-blur-background"
            style={{
              top: cardPosition.top,
              left: cardPosition.left,
              width: cardPosition.width,
              maxHeight: cardPosition.maxHeight,
            }}
            onMouseEnter={() => {
              if (hoverCloseTimerRef.current) {
                clearTimeout(hoverCloseTimerRef.current)
                hoverCloseTimerRef.current = null
              }
            }}
            onMouseLeave={() => {
              if (!activeEcho.pinned) {
                hoverCloseTimerRef.current = setTimeout(() => {
                  hoverCloseTimerRef.current = null
                  setActiveEcho((prev) => (prev && !prev.pinned ? null : prev))
                }, HOVER_CLOSE_DELAY_MS)
              }
            }}
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="select-text font-semibold text-text">
                    {activeEcho.match.item.term}
                  </span>
                  {activeEcho.match.item.lemma.toLowerCase() !==
                  activeEcho.match.item.term.toLowerCase() ? (
                    <span className="rounded bg-fill-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary">
                      {activeEcho.match.item.lemma}
                    </span>
                  ) : null}
                  <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[11px] text-sky-600 dark:text-sky-400">
                    {activeEcho.match.item.status === "learning" ? "巩固中" : "生词"}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-2 text-xs text-text-secondary">
                  {activeEcho.match.item.phonetic ? (
                    <span className="select-text">/{activeEcho.match.item.phonetic}/</span>
                  ) : null}
                  <button
                    type="button"
                    aria-label="朗读单词"
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-text-secondary transition-colors hover:bg-fill hover:text-text"
                    onClick={() =>
                      speakOfflineText(activeEcho.match.item.term, activeEcho.match.item.lang)
                    }
                  >
                    <i className="i-mgc-volume-cute-re text-sm" />
                    <span>发音</span>
                  </button>
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭"
                className="shrink-0 rounded-md p-1 text-text-secondary transition-colors hover:bg-fill hover:text-text"
                onClick={closeCard}
              >
                <i className="i-mgc-close-cute-re block text-sm" />
              </button>
            </div>

            {/* Body */}
            <div className="flex-1 select-text space-y-2.5 overflow-y-auto overscroll-contain px-3.5 py-2.5 text-xs">
              {activeEcho.match.item.dictSummary ? (
                <p className="whitespace-pre-line text-sm leading-relaxed text-text">
                  {activeEcho.match.item.dictSummary}
                </p>
              ) : null}

              {activeEcho.match.item.aiNote ? (
                <div className="rounded-lg border border-accent/20 bg-accent/5 px-2.5 py-2">
                  <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-accent">
                    <i className="i-mingcute-sparkles-2-line" />
                    <span>AI 语境笔记</span>
                  </div>
                  <p className="whitespace-pre-line leading-relaxed text-text">
                    {activeEcho.match.item.aiNote}
                  </p>
                </div>
              ) : null}

              {activeEcho.match.item.contexts.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-text-tertiary">
                    已存例句 ({activeEcho.match.item.contexts.length})
                  </div>
                  <ul className="space-y-1.5">
                    {activeEcho.match.item.contexts.slice(0, 4).map((ctx) => (
                      <li
                        key={ctx.id}
                        className="rounded-md border border-border/50 bg-fill-quaternary/40 px-2.5 py-1.5"
                      >
                        <p className="leading-relaxed text-text">{ctx.sentence}</p>
                        {ctx.translation ? (
                          <p className="mt-1 text-text-secondary">{ctx.translation}</p>
                        ) : null}
                        {ctx.articleTitle ? (
                          <button
                            type="button"
                            className="mt-1 inline-flex max-w-full items-center gap-1 truncate text-[11px] text-accent hover:underline"
                            onClick={() => handleNavigateContext(ctx)}
                          >
                            <span className="truncate">{ctx.articleTitle}</span>
                            <i className="i-mgc-arrow-right-up-cute-re shrink-0 text-xs" />
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>

            {/* Footer actions */}
            <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-fill-quaternary/30 px-3.5 py-2">
              <button
                type="button"
                disabled={isMutating || hasCurrentContextSaved}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                  hasCurrentContextSaved
                    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                    : "bg-accent text-white hover:opacity-90 disabled:opacity-60",
                )}
                onClick={() => void handleAppendCurrentSentence()}
              >
                <i
                  className={hasCurrentContextSaved ? "i-mgc-check-cute-re" : "i-mgc-add-cute-re"}
                />
                <span>{hasCurrentContextSaved ? "已收录当前例句" : "追加当前例句"}</span>
              </button>

              <button
                type="button"
                disabled={isMutating}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-text transition-colors hover:bg-fill disabled:opacity-60"
                onClick={() => void handleMarkMastered()}
              >
                <i className="i-mgc-check-circle-cute-re" />
                <span>标为已掌握</span>
              </button>
            </div>
          </div>
        </RootPortal>
      ) : null}
    </>
  )
}
