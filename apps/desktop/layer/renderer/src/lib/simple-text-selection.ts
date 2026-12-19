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
  /** The selection starts inside a bilingual translation block. */
  isTranslation?: boolean
  /** Whitespace-collapsed text of the block containing the selection start. */
  paragraphText?: string
  /** Original-language text of that block (its source paragraph for a translation). */
  originalParagraphText?: string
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
            const article = shadowRoot.querySelector("article")
            onTextSelect({
              selectedText,
              ...(article
                ? {
                    ...getArticleSelectionOffsets(article, range),
                    ...getSelectionParagraphContext(article, range),
                  }
                : {}),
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

// Mirrors the leaf blocks paired by `bilingual-html.ts`.
const PARAGRAPH_SELECTOR = "p,h1,h2,h3,h4,h5,h6,li,figcaption,td,th,dt,dd,blockquote,div"
// `bilingual-html.ts` appends translations inside these cells instead of after them.
const NESTED_TRANSLATION_PARENT_SELECTOR = "li,td,th"

// Text of `element` without translation blocks nested inside it.
const blockText = (element: Element) => {
  const clone = element.cloneNode(true) as Element
  for (const translation of clone.querySelectorAll(TRANSLATION_ELEMENT_SELECTOR)) {
    translation.remove()
  }
  return (clone.textContent ?? "").replaceAll(/\s+/g, " ").trim()
}

const findOriginalParagraph = (translation: Element) => {
  const previous = translation.previousElementSibling
  const parent = translation.parentElement
  if (
    parent?.matches(NESTED_TRANSLATION_PARENT_SELECTOR) &&
    !previous?.matches(PARAGRAPH_SELECTOR)
  ) {
    return parent
  }
  return previous
}

export function getSelectionParagraphContext(
  article: Element,
  range: Range,
): Pick<TextSelectionEvent, "isTranslation" | "paragraphText" | "originalParagraphText"> {
  const start =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement
  if (!start || !article.contains(start)) return {}
  const block = start.closest(PARAGRAPH_SELECTOR)
  const paragraph = block && article.contains(block) ? block : article
  const translation = start.closest(TRANSLATION_ELEMENT_SELECTOR)
  if (!translation || !article.contains(translation)) {
    const paragraphText = blockText(paragraph)
    return { isTranslation: false, paragraphText, originalParagraphText: paragraphText }
  }
  const original = findOriginalParagraph(translation)
  return {
    isTranslation: true,
    paragraphText: blockText(paragraph),
    ...(original ? { originalParagraphText: blockText(original) } : {}),
  }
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
