/**
 * Simple text selection utilities for ShadowDOM
 */

import type { TextLayer } from "./highlight-range"
import {
  buildTextIndex,
  isInsideTranslationElement,
  TRANSLATION_ELEMENT_SELECTOR,
} from "./highlight-range"

export interface SelectionRect {
  top: number
  right: number
  bottom: number
  left: number
  width: number
  height: number
}

export interface TextSelectionEvent {
  selectedText: string
  startOffset?: number
  endOffset?: number
  prefix?: string
  suffix?: string
  crossesTranslationBoundary?: boolean
  timestamp: number
  rect: SelectionRect
}

/**
 * Add text selection listener to ShadowDOM container
 */
export function addTextSelectionListener(
  shadowRoot: ShadowRoot,
  onTextSelect: (event: TextSelectionEvent) => void,
  onSelectionClear?: () => void,
): () => void {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  const handleSelectionChange = () => {
    if (debounceTimer) clearTimeout(debounceTimer)

    debounceTimer = setTimeout(() => {
      const selection = (shadowRoot as unknown as Document).getSelection?.()
      if (!selection) return

      // Check if selection is within our shadow root
      try {
        const range = selection.getRangeAt(0)
        if (!shadowRoot.contains(range.commonAncestorContainer)) return

        if (!selection.isCollapsed) {
          const selectedText = selection.toString().trim()
          if (selectedText) {
            const offsets = getArticleTextOffsets(shadowRoot, range)
            onTextSelect({
              selectedText,
              ...offsets,
              timestamp: Date.now(),
              rect: normalizeRect(range.getBoundingClientRect()),
            })
          }
          return
        }
      } catch {
        // Uncaught IndexSizeError: Failed to execute 'getRangeAt' on 'Selection': 0 is not a valid index.
        return
      }
      onSelectionClear?.()
    }, 200)
  }

  document.addEventListener("selectionchange", handleSelectionChange)

  return () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    document.removeEventListener("selectionchange", handleSelectionChange)
  }
}

const CONTEXT_LENGTH = 64
const SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT"])

function collectSelectedTextSlices(article: Element, range: Range) {
  const slices = new Map<Text, { start: number; end: number }>()
  const doc = article.ownerDocument
  const walker = doc.createTreeWalker(article, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (node.nodeType === Node.ELEMENT_NODE) {
        return SKIPPED_TAGS.has((node as Element).tagName)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_SKIP
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })
  const nodeRange = doc.createRange()

  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const node = current as Text
    if (node.data.length === 0) continue

    nodeRange.selectNodeContents(node)

    let start: number
    if (range.startContainer === node) {
      start = range.startOffset
    } else if (range.compareBoundaryPoints(Range.START_TO_START, nodeRange) <= 0) {
      start = 0
    } else {
      continue
    }

    let end: number
    if (range.endContainer === node) {
      end = range.endOffset
    } else if (range.compareBoundaryPoints(Range.END_TO_END, nodeRange) >= 0) {
      end = node.data.length
    } else {
      continue
    }

    if (end > start) {
      slices.set(node, { start, end })
    }
  }

  return slices
}

export function getArticleSelectionOffsets(article: Element, range: Range) {
  if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) {
    return {}
  }
  try {
    const slices = collectSelectedTextSlices(article, range)
    if (slices.size === 0) return {}

    let layer: TextLayer = "all"
    if (article.querySelector(TRANSLATION_ELEMENT_SELECTOR) !== null) {
      let hasOriginal = false
      let hasTranslation = false
      for (const [node, { start, end }] of slices) {
        if (!node.data.slice(start, end).trim()) continue
        if (isInsideTranslationElement(node, article)) {
          hasTranslation = true
        } else {
          hasOriginal = true
        }
        if (hasOriginal && hasTranslation) {
          return { crossesTranslationBoundary: true }
        }
      }
      layer = hasTranslation ? "translation" : "original"
    }

    const index = buildTextIndex(article, layer)
    let startOffset = -1
    let endOffset = 0
    for (let i = 0; i < index.positions.length; i++) {
      const point = index.positions[i]
      if (!point) continue
      const slice = slices.get(point.node)
      if (!slice || point.offset < slice.start || point.offset >= slice.end) continue
      if (startOffset === -1) startOffset = i
      endOffset = i + 1
    }
    if (startOffset < 0) return {}

    while (startOffset < endOffset && index.text[startOffset] === " ") startOffset += 1
    while (endOffset > startOffset && index.text[endOffset - 1] === " ") endOffset -= 1
    if (startOffset >= endOffset) return {}

    return {
      startOffset,
      endOffset,
      prefix: index.text.slice(Math.max(0, startOffset - CONTEXT_LENGTH), startOffset),
      suffix: index.text.slice(endOffset, endOffset + CONTEXT_LENGTH),
    }
  } catch {
    return {}
  }
}

function getArticleTextOffsets(shadowRoot: ShadowRoot, range: Range) {
  const article = shadowRoot.querySelector("article")
  if (!article) return {}
  return getArticleSelectionOffsets(article, range)
}

function normalizeRect(rect: DOMRect | DOMRectReadOnly): SelectionRect {
  return {
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  }
}
