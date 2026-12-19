/**
 * Maps stored highlight anchors onto the rendered article DOM.
 *
 * Highlights are anchored in the main process against a whitespace-collapsed plain
 * text projection of the entry HTML (`application/annotations/anchor.ts`). The rendered
 * DOM keeps neither those offsets nor that whitespace, so the quote is re-located
 * against an equivalent projection rebuilt from the live text nodes.
 */

export type LocatableHighlight = {
  quote: string
  prefix?: string | null
  suffix?: string | null
}

export type TextLayer = "all" | "original" | "translation"

type TextPosition = { node: Text; offset: number }

/** A `null` position is a separator synthesised at a block boundary; no text node backs it. */
export type TextIndex = { text: string; positions: (TextPosition | null)[] }

const WHITESPACE = /\s/
const SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT"])
export const TRANSLATION_ELEMENT_SELECTOR = '[data-suhui-translation="true"]'

/**
 * Elements whose boundaries the browser serialises as a line break (or tab) in a
 * selection, so the anchored quote carries one space there even when the source HTML has
 * no whitespace between them. Mirrors `BLOCK_TAG_PATTERN` in the main process
 * (`application/annotations/anchor.ts`).
 */
const BLOCK_TAGS = new Set(
  "address article aside blockquote br caption center dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr legend li main menu nav ol p pre section summary table tbody td tfoot th thead tr ul"
    .toUpperCase()
    .split(" "),
)

const collapseWhitespace = (value: string) => value.replaceAll(/\s+/g, " ")

export const isInsideTranslationElement = (node: Node, container: Element): boolean => {
  let element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  while (element && element !== container) {
    if (element.getAttribute("data-suhui-translation") === "true") return true
    element = element.parentElement
  }
  return false
}

/** The closest block-level ancestor of `node` below `container`, or `container` itself. */
const nearestBlock = (node: Node, container: Element): Element => {
  let element = node.parentElement
  while (element && element !== container) {
    if (BLOCK_TAGS.has(element.tagName)) return element
    element = element.parentElement
  }
  return container
}

export const buildTextIndex = (container: Element, layer: TextLayer = "all"): TextIndex => {
  const walker = container.ownerDocument.createTreeWalker(
    container,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode: (node) => {
        if (node.nodeType !== Node.ELEMENT_NODE) {
          if (layer === "translation" && !isInsideTranslationElement(node, container)) {
            return NodeFilter.FILTER_SKIP
          }
          return NodeFilter.FILTER_ACCEPT
        }
        const element = node as Element
        const { tagName } = element
        if (SKIPPED_TAGS.has(tagName)) return NodeFilter.FILTER_REJECT
        if (layer === "original" && element.getAttribute("data-suhui-translation") === "true") {
          return NodeFilter.FILTER_REJECT
        }
        // Only <br> is visited as an element: it separates text without owning any.
        if (tagName !== "BR") return NodeFilter.FILTER_SKIP
        if (layer === "translation" && !isInsideTranslationElement(element, container)) {
          return NodeFilter.FILTER_SKIP
        }
        return NodeFilter.FILTER_ACCEPT
      },
    },
  )

  let text = ""
  const positions: (TextPosition | null)[] = []
  let currentBlock: Element | null = null

  const separate = () => {
    if (text.length > 0 && !text.endsWith(" ")) {
      text += " "
      positions.push(null)
    }
  }

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      separate()
      continue
    }

    const block = nearestBlock(node, container)
    if (block !== currentBlock) separate()
    currentBlock = block

    const { data } = node as Text
    // Walked by UTF-16 code unit so the recorded offsets stay valid for Range boundaries.
    let offset = 0
    while (offset < data.length) {
      const char = data[offset]!
      if (WHITESPACE.test(char)) {
        if (text.length > 0 && !text.endsWith(" ")) {
          text += " "
          positions.push({ node: node as Text, offset })
        }
      } else {
        text += char
        positions.push({ node: node as Text, offset })
      }
      offset += 1
    }
  }

  return { text, positions }
}

const findAllOccurrences = (text: string, quote: string) => {
  const found: number[] = []
  let index = text.indexOf(quote)
  while (index >= 0) {
    found.push(index)
    index = text.indexOf(quote, index + 1)
  }
  return found
}

/**
 * Counts how many characters of the stored context still surround a candidate match,
 * mirroring the scoring the main process uses when it anchors a highlight.
 */
const contextScore = (
  text: string,
  start: number,
  quoteLength: number,
  prefix: string,
  suffix: string,
) => {
  let score = 0

  const actualPrefix = text.slice(Math.max(0, start - prefix.length), start)
  for (let index = 1; index <= Math.min(actualPrefix.length, prefix.length); index++) {
    if (actualPrefix.at(-index) !== prefix.at(-index)) break
    score += 1
  }

  const quoteEnd = start + quoteLength
  const actualSuffix = text.slice(quoteEnd, quoteEnd + suffix.length)
  for (let index = 0; index < Math.min(actualSuffix.length, suffix.length); index++) {
    if (actualSuffix[index] !== suffix[index]) break
    score += 1
  }

  return score
}

const createRange = (index: TextIndex, start: number, end: number) => {
  const first = index.positions[start]
  const last = index.positions[end - 1]
  if (!first || !last) return null

  const range = first.node.ownerDocument.createRange()
  range.setStart(first.node, first.offset)
  range.setEnd(last.node, last.offset + 1)
  return range
}

const createRangesForLayer = (
  container: Element,
  index: TextIndex,
  start: number,
  end: number,
  splitByBlock: boolean,
): Range[] => {
  if (!splitByBlock) {
    const single = createRange(index, start, end)
    return single ? [single] : []
  }

  // In bilingual mode, interleaved sibling blocks belong to the opposite layer;
  // emitting one Range per block prevents a cross-paragraph highlight from painting
  // over the other layer's paragraph sitting between them.
  const ranges: Range[] = []
  let segmentFirst: TextPosition | null = null
  let segmentLast: TextPosition | null = null
  let segmentBlock: Element | null = null

  const flush = () => {
    if (!segmentFirst || !segmentLast) return
    const range = segmentFirst.node.ownerDocument.createRange()
    range.setStart(segmentFirst.node, segmentFirst.offset)
    range.setEnd(segmentLast.node, segmentLast.offset + 1)
    ranges.push(range)
    segmentFirst = null
    segmentLast = null
    segmentBlock = null
  }

  for (let i = start; i < end; i++) {
    const pos = index.positions[i]
    if (!pos) continue
    const block = nearestBlock(pos.node, container)
    if (segmentBlock && block !== segmentBlock) flush()
    if (!segmentFirst) {
      segmentFirst = pos
      segmentBlock = block
    }
    segmentLast = pos
  }
  flush()
  return ranges
}

const locateInIndex = (
  container: Element,
  index: TextIndex,
  highlight: LocatableHighlight,
  splitByBlock: boolean,
): Range[] => {
  if (!index.text) return []
  const quote = collapseWhitespace(highlight.quote).trim()
  if (!quote) return []

  const occurrences = findAllOccurrences(index.text, quote)
  if (occurrences.length === 0) return []

  let start = occurrences[0]!
  if (occurrences.length > 1) {
    const prefix = collapseWhitespace(highlight.prefix ?? "")
    const suffix = collapseWhitespace(highlight.suffix ?? "")
    let bestScore = -1
    for (const candidate of occurrences) {
      const score = contextScore(index.text, candidate, quote.length, prefix, suffix)
      if (score > bestScore) {
        bestScore = score
        start = candidate
      }
    }
  }

  return createRangesForLayer(container, index, start, start + quote.length, splitByBlock)
}

/**
 * Resolves each highlight to DOM range(s) inside `container`. Quotes that no longer
 * appear in the rendered text are skipped; a quote that appears several times is
 * painted at the occurrence whose surrounding text best matches the stored context.
 * In bilingual mode, original and translated layers are indexed separately so neither
 * disrupts cross-paragraph matching or context scoring of the other.
 */
export const locateHighlightRanges = (
  container: Element,
  highlights: LocatableHighlight[],
): Range[] => {
  if (highlights.length === 0) return []

  const hasBilingualTranslations = container.querySelector(TRANSLATION_ELEMENT_SELECTOR) !== null
  if (!hasBilingualTranslations) {
    const index = buildTextIndex(container, "all")
    if (!index.text) return []
    const ranges: Range[] = []
    for (const highlight of highlights) {
      ranges.push(...locateInIndex(container, index, highlight, false))
    }
    return ranges
  }

  const originalIndex = buildTextIndex(container, "original")
  let translationIndex: TextIndex | null = null
  const getTranslationIndex = () => (translationIndex ??= buildTextIndex(container, "translation"))

  const ranges: Range[] = []
  for (const highlight of highlights) {
    const originalRanges = locateInIndex(container, originalIndex, highlight, true)
    if (originalRanges.length > 0) {
      ranges.push(...originalRanges)
      continue
    }
    ranges.push(...locateInIndex(container, getTranslationIndex(), highlight, true))
  }

  return ranges
}
