import { DOMParser } from "linkedom/worker"

const EXCLUDED_ELEMENT_SELECTOR = "pre,script,style,noscript,svg,math"
const PARAGRAPH_ELEMENTS = new Set(
  "ADDRESS ARTICLE ASIDE BLOCKQUOTE DD DIV DL DT FIGCAPTION FIGURE FOOTER H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P SECTION TABLE TBODY TD TFOOT TH THEAD TR UL BR PRE".split(
    " ",
  ),
)

const BLOCK_SELECTOR = "p,h1,h2,h3,h4,h5,h6,li,figcaption,td,th,dt,dd,blockquote,div"
const EXCLUDED_ANCESTOR_SELECTOR = "pre,code,script,style,noscript"

const LARGE_PARAGRAPH_CHARACTERS = 2_000
const FOLDABLE_INLINE_TAGS = new Set(
  "A ABBR B BDI BDO CITE DATA DEL DFN EM I INS KBD MARK Q S SAMP SMALL SPAN STRONG SUB SUP TIME U VAR".split(
    " ",
  ),
)
const MAX_FOLDABLE_INLINE_ELEMENT_LENGTH = 1_500
const MAX_INLINE_CODE_LENGTH = 160
const PREVIOUS_PARAGRAPH_MAX_CHARS = 400
export const INLINE_CODE_MARKER_ERROR = "译文缺少或损坏了原文中的行内代码标记"

const INLINE_TOKEN_RE = /<code id="\d+">[\s\S]*?<\/code>|<m id="\d+">|<\/m>/g
const INLINE_CODE_ID_RE = /<code\b[^>]*\bid=["']?(\d+)["']?[^>]*>[\s\S]*?<\/code>/gi
const INLINE_CODE_TAG_RE = /<code\b[^>]*>([\s\S]*?)<\/code>/gi
const INLINE_CODE_HAS_ID_ATTR_RE = /^<code\b[^>]*\bid=/i
const INLINE_BACKTICK_RE = /`([^`\r\n]+)`/g

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  mdash: "—",
  ndash: "–",
  hellip: "…",
}

export const decodeHtmlEntities = (value: string): string =>
  value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, named) => {
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match
  })

const escapeCodePreview = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

const decodeCodePreview = (text: string) =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")

const findContainingRange = (
  position: number,
  ranges: ReadonlyArray<readonly [number, number]>,
): readonly [number, number] | undefined => {
  for (const range of ranges) {
    if (position > range[0] && position < range[1]) return range
    if (range[0] >= position) break
  }
  return undefined
}

const splitParagraphWithAtomicRanges = (
  text: string,
  atomicRanges: ReadonlyArray<readonly [number, number]>,
): string[] => {
  const parts: string[] = []
  let start = 0
  while (text.length - start > LARGE_PARAGRAPH_CHARACTERS) {
    const window = text.slice(start, start + LARGE_PARAGRAPH_CHARACTERS)
    let end = 0
    for (const match of window.matchAll(/[.!?。！？；;]["'”’」』）)]*\s*/gu)) {
      const candidate = match.index + match[0].length
      if (!findContainingRange(start + candidate, atomicRanges)) {
        end = candidate
      }
    }
    if (!end) {
      for (const match of window.matchAll(/\s+/gu)) {
        const candidate = match.index + match[0].length
        if (!findContainingRange(start + candidate, atomicRanges)) {
          end = candidate
        }
      }
    }
    if (!end) {
      end = window.length
      const inside = findContainingRange(start + end, atomicRanges)
      if (inside) {
        end = inside[0] > start ? inside[0] - start : inside[1] - start
      } else if (/[\uD800-\uDBFF]/u.test(window[end - 1]!)) {
        // A long unbroken word may need a hard split, but not inside a surrogate pair.
        end -= 1
      }
    }
    if (end <= 0) end = window.length
    parts.push(text.slice(start, start + end))
    start += end
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts
}

// Keep ordinary paragraphs intact. Only large paragraphs need sentence/word
// boundaries; slices retain whitespace and keep outer inline tokens atomic.
export const splitTranslationParagraph = (text: string) => {
  const atomicRanges: Array<[number, number]> = []
  let depth = 0
  let start = 0
  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    if (match[0].startsWith("<m ")) {
      if (depth++ === 0) start = match.index
    } else if (match[0] === "</m>") {
      if (depth && --depth === 0) atomicRanges.push([start, match.index + match[0].length])
    } else if (!depth) {
      atomicRanges.push([match.index, match.index + match[0].length])
    }
  }
  return splitParagraphWithAtomicRanges(text, atomicRanges)
}

const parse = (html: string) =>
  new DOMParser().parseFromString(
    `<!doctype html><html><head></head><body>${html}</body></html>`,
    "text/html",
  )

const isFoldableInlineCode = (element: Element): boolean => {
  if (element.tagName !== "CODE") return false
  if (element.children.length > 0) return false
  const text = element.textContent ?? ""
  return text.length > 0 && text.length <= MAX_INLINE_CODE_LENGTH && !/[\r\n]/.test(text)
}

const isFoldableInlineElement = (element: Element): boolean => {
  if (!FOLDABLE_INLINE_TAGS.has(element.tagName)) return false
  const text = element.textContent ?? ""
  return (
    text.length <= MAX_FOLDABLE_INLINE_ELEMENT_LENGTH &&
    !!text.trim() &&
    !/\r?\n[\t \r]*\n/u.test(text) &&
    [...element.childNodes].every(isRunNode)
  )
}

const isRunNode = (node: Node): boolean =>
  node.nodeType === 3 ||
  (node.nodeType === 1 &&
    (isFoldableInlineCode(node as Element) || isFoldableInlineElement(node as Element)))

type RunAtom = { kind: "text"; text: string } | { kind: "inline"; element: Element }

const serializeInline = (
  node: Node,
  codes: Element[],
  markups: Element[],
  prose: string[],
): string => {
  if (node.nodeType === 3) {
    const text = node.textContent ?? ""
    prose.push(text)
    return text
  }
  const element = node as Element
  if (element.tagName === "CODE") {
    const id = codes.push(element) - 1
    return `<code id="${id}">${escapeCodePreview(element.textContent ?? "")}</code>`
  }
  const id = markups.push(element) - 1
  const inner = [...node.childNodes]
    .map((child) => serializeInline(child, codes, markups, prose))
    .join("")
  return `<m id="${id}">${inner}</m>`
}

type RunFragment = {
  order: number
  subOrder: number
  atoms: RunAtom[]
  index?: number
  codes: Element[]
  markups: Element[]
  proseText: string
  leadingWhitespace: string
  trailingWhitespace: string
}

type InlineRun = {
  parent: Node
  currentNodes: Node[]
  fragments: RunFragment[]
}

type ParagraphSlice = {
  run: InlineRun
  order: number
  atoms: RunAtom[]
}

const collectRunsAndParagraphs = (document: ReturnType<typeof parse>) => {
  const runs: InlineRun[] = []
  const paragraphs: ParagraphSlice[][] = []
  let paragraph: ParagraphSlice[] = []

  const finishParagraph = () => {
    if (paragraph.length > 0) paragraphs.push(paragraph)
    paragraph = []
  }

  const visitChildren = (parent: Node) => {
    const children = [...parent.childNodes]
    let idx = 0
    let runEnd = 0
    let foldMarkup = true
    let foldCode = true
    while (idx < children.length) {
      const child = children[idx]!
      if (idx >= runEnd) {
        runEnd = idx
        while (runEnd < children.length && isRunNode(children[runEnd]!)) runEnd++
        const literal = children
          .slice(idx, runEnd)
          .map((node) => node.textContent)
          .join("")
        foldMarkup = !/<\/?m\b/i.test(literal)
        foldCode = !/<\/?code\b/i.test(literal)
      }
      const runNodes: Node[] = []
      while (idx < runEnd) {
        const node = children[idx]!
        if (node.nodeType === 1) {
          const element = node as Element
          if (element.tagName === "CODE" ? !foldCode : !foldMarkup) break
          if (element.childElementCount) {
            const codes: Element[] = []
            const preview = serializeInline(element, codes, [], [])
            // Many nested tags or escaped code previews can exceed the text-only limit.
            if ((!foldCode && codes.length) || preview.length > LARGE_PARAGRAPH_CHARACTERS) break
          }
        }
        runNodes.push(node)
        idx++
      }
      if (runNodes.length) {
        const run: InlineRun = {
          parent,
          currentNodes: [...runNodes],
          fragments: [],
        }
        runs.push(run)
        let order = 0
        let currentAtoms: RunAtom[] = []
        const flushSlice = () => {
          if (currentAtoms.length > 0) {
            paragraph.push({ run, order: order++, atoms: currentAtoms })
            currentAtoms = []
          }
        }
        for (const runNode of runNodes) {
          if (runNode.nodeType === 3) {
            const value = runNode.textContent ?? ""
            value.split(/(\r?\n[\t \r]*\n[\t \r\n]*)/u).forEach((part, partIndex) => {
              if (partIndex % 2 === 1) {
                flushSlice()
                finishParagraph()
                run.fragments.push({
                  order: order++,
                  subOrder: 0,
                  atoms: [{ kind: "text", text: part }],
                  codes: [],
                  markups: [],
                  proseText: part,
                  leadingWhitespace: "",
                  trailingWhitespace: "",
                })
              } else if (part) {
                currentAtoms.push({ kind: "text", text: part })
              }
            })
          } else {
            currentAtoms.push({ kind: "inline", element: runNode as Element })
          }
        }
        flushSlice()
        continue
      }

      idx += 1
      const element = child.nodeType === 1 ? (child as Element) : undefined
      if (!element) continue
      const isParagraph = PARAGRAPH_ELEMENTS.has(element.tagName)
      if (isParagraph) finishParagraph()
      if (element.matches(EXCLUDED_ELEMENT_SELECTOR) || element.tagName === "CODE") continue
      visitChildren(element)
      if (isParagraph) finishParagraph()
    }
  }

  visitChildren(document.body)
  finishParagraph()
  return { runs, paragraphs }
}

type CodeReplacementSpan = {
  start: number
  end: number
  codeIndex: number
}

const buildUniqueCodeTextMap = (codes: readonly Element[]): Map<string, number> | null => {
  const map = new Map<string, number>()
  for (let i = 0; i < codes.length; i += 1) {
    const text = codes[i]!.textContent ?? ""
    if (map.has(text)) return null
    map.set(text, i)
  }
  return map
}

const parseInlineCodeSpans = (
  translated: string,
  codes: readonly Element[],
  originalProse: string,
): CodeReplacementSpan[] => {
  // 1. Primary: every expected id in 0..codes.length - 1 appears exactly once, no unknown IDs.
  const idMatches: CodeReplacementSpan[] = []
  const seenIds = new Set<number>()
  let idValid = true
  for (const match of translated.matchAll(INLINE_CODE_ID_RE)) {
    const codeIndex = Number(match[1])
    if (
      !Number.isInteger(codeIndex) ||
      codeIndex < 0 ||
      codeIndex >= codes.length ||
      seenIds.has(codeIndex)
    ) {
      idValid = false
      break
    }
    seenIds.add(codeIndex)
    idMatches.push({
      start: match.index!,
      end: match.index! + match[0].length,
      codeIndex,
    })
  }
  if (idValid && idMatches.length === codes.length) {
    return idMatches
  }

  const uniqueTextMap = buildUniqueCodeTextMap(codes)
  if (!uniqueTextMap) {
    throw new Error(INLINE_CODE_MARKER_ERROR)
  }

  // 2a. Strict zero-ambiguity recovery: <code>...</code> without id attribute, exact count & unique text match.
  const tagMatches = [...translated.matchAll(INLINE_CODE_TAG_RE)]
  if (
    tagMatches.length === codes.length &&
    tagMatches.every((match) => !INLINE_CODE_HAS_ID_ATTR_RE.test(match[0]))
  ) {
    const recovered: CodeReplacementSpan[] = []
    const used = new Set<number>()
    let ok = true
    for (const match of tagMatches) {
      const decoded = decodeCodePreview(match[1]!)
      const codeIndex = uniqueTextMap.get(decoded)
      if (codeIndex === undefined || used.has(codeIndex)) {
        ok = false
        break
      }
      used.add(codeIndex)
      recovered.push({
        start: match.index!,
        end: match.index! + match[0].length,
        codeIndex,
      })
    }
    if (ok && used.size === codes.length) {
      return recovered
    }
  }

  // 2b. Strict zero-ambiguity recovery: `...` only when original prose had no backticks.
  if (!originalProse.includes("`")) {
    const backtickMatches = [...translated.matchAll(INLINE_BACKTICK_RE)]
    if (backtickMatches.length === codes.length) {
      const recovered: CodeReplacementSpan[] = []
      const used = new Set<number>()
      let ok = true
      for (const match of backtickMatches) {
        const codeIndex = uniqueTextMap.get(match[1]!)
        if (codeIndex === undefined || used.has(codeIndex)) {
          ok = false
          break
        }
        used.add(codeIndex)
        recovered.push({
          start: match.index!,
          end: match.index! + match[0].length,
          codeIndex,
        })
      }
      if (ok && used.size === codes.length) {
        return recovered
      }
    }
  }

  throw new Error(INLINE_CODE_MARKER_ERROR)
}

const createTextNode = (document: ReturnType<typeof parse>, text: string) =>
  document.createTextNode(text) as unknown as Node

const appendTextNode = (nodes: Node[], text: string, document: ReturnType<typeof parse>) => {
  if (!text) return
  const last = nodes.at(-1)
  if (last && last.nodeType === 3) {
    last.textContent = `${last.textContent ?? ""}${text}`
  } else {
    nodes.push(createTextNode(document, text))
  }
}

const buildFragmentNodes = (
  fragment: RunFragment,
  translated: string | null | undefined,
  document: ReturnType<typeof parse>,
): Node[] => {
  const nodes: Node[] = []
  if (translated == null) {
    for (const atom of fragment.atoms) {
      if (atom.kind === "text") {
        appendTextNode(nodes, atom.text, document)
      } else {
        nodes.push(atom.element.cloneNode(true))
      }
    }
    return nodes
  }

  appendTextNode(nodes, fragment.leadingWhitespace, document)
  const parseMarkup = fragment.markups.length > 0 || !/<\/?m\b/i.test(fragment.proseText)
  const stack: Array<{ id: number; element: Node } | null> = []
  const active = new Set<number>()
  let parent: Node | undefined
  const append = (node: Node) => {
    if (parent) parent.appendChild(node)
    else nodes.push(node)
  }
  const appendProse = (text: string) => {
    let cursor = 0
    if (parseMarkup) {
      for (const match of text.matchAll(/<m\b[^>]*>|<\/m\s*>/gi)) {
        if (match.index > cursor) append(createTextNode(document, text.slice(cursor, match.index)))
        cursor = match.index + match[0].length
        if (match[0].startsWith("</")) {
          const closed = stack.pop()
          if (closed) {
            active.delete(closed.id)
            parent = closed.element.parentNode ?? undefined
          }
          continue
        }
        const id = Number(/\sid=(["']?)(\d+)\1(?=\s|\/?>)/i.exec(match[0])?.[2])
        const original = fragment.markups[id]
        if (!original || active.has(id)) {
          // Its closing tag must not pop an enclosing valid element.
          stack.push(null)
          continue
        }
        const element = original.cloneNode(false)
        append(element)
        stack.push({ id, element })
        active.add(id)
        parent = element
      }
    }
    if (cursor < text.length) append(createTextNode(document, text.slice(cursor)))
  }
  const spans = fragment.codes.length
    ? parseInlineCodeSpans(translated, fragment.codes, fragment.proseText)
    : []
  let cursor = 0
  for (const span of spans) {
    appendProse(translated.slice(cursor, span.start))
    append(fragment.codes[span.codeIndex]!.cloneNode(true))
    cursor = span.end
  }
  appendProse(translated.slice(cursor))
  appendTextNode(nodes, fragment.trailingWhitespace, document)
  return nodes
}

export type HtmlTranslationPlan = {
  units: string[]
  batches: string[][]
  batchHasInlineCode: boolean[]
  batchHasInlineMarkup: boolean[]
  batchPlainTexts: string[]
  batchContexts: Array<{ previousParagraph?: string }>
  validateBatchTranslations: (offset: number, values: readonly string[]) => void
  rebuild: (translations: string[]) => string
  rebuildPartial: (
    translations: Array<string | null | undefined>,
    markers?: Map<number, string>,
  ) => string
}

type MeasuredAtom = RunAtom & { serializedLength: number }

type MeasuredSlice = {
  run: InlineRun
  order: number
  atoms: MeasuredAtom[]
  subOrder: number
}

export const createHtmlTranslationPlan = (html: string): HtmlTranslationPlan => {
  const document = parse(html)
  // Entity decoding can create adjacent text nodes. Merge them before assigning
  // translation slots, without crossing element boundaries or losing punctuation.
  document.body.normalize()
  const { runs, paragraphs } = collectRunsAndParagraphs(document)
  const units: string[] = []
  const batches: string[][] = []
  const batchHasInlineCode: boolean[] = []
  const batchHasInlineMarkup: boolean[] = []
  const batchPlainTexts: string[] = []
  const batchContexts: Array<{ previousParagraph?: string }> = []
  const unitFragments: RunFragment[] = []

  let previousBatchPlainText: string | undefined

  for (const paragraph of paragraphs) {
    let combinedText = ""
    const atomicRanges: Array<[number, number]> = []
    const measuredSlices: MeasuredSlice[] = []
    const measuredCodes: Element[] = []
    const measuredMarkups: Element[] = []

    for (const slice of paragraph) {
      const measuredAtoms: MeasuredAtom[] = []
      for (const atom of slice.atoms) {
        const start = combinedText.length
        if (atom.kind === "text") {
          combinedText += atom.text
        } else {
          combinedText += serializeInline(atom.element, measuredCodes, measuredMarkups, [])
          atomicRanges.push([start, combinedText.length])
        }
        measuredAtoms.push({ ...atom, serializedLength: combinedText.length - start })
      }
      measuredSlices.push({
        run: slice.run,
        order: slice.order,
        atoms: measuredAtoms,
        subOrder: 0,
      })
    }

    let sliceIndex = 0
    let atomIndex = 0
    let charOffset = 0

    for (const part of splitParagraphWithAtomicRanges(combinedText, atomicRanges)) {
      const batch: string[] = []
      let hasInlineCode = false
      let hasInlineMarkup = false
      const plainParts: string[] = []
      let remaining = part.length

      while (remaining > 0) {
        const slice = measuredSlices[sliceIndex]!
        const fragmentAtoms: RunAtom[] = []

        while (remaining > 0 && atomIndex < slice.atoms.length) {
          const atom = slice.atoms[atomIndex]!
          if (atom.kind === "text") {
            const take = Math.min(remaining, atom.text.length - charOffset)
            const piece = atom.text.slice(charOffset, charOffset + take)
            if (piece) {
              fragmentAtoms.push({ kind: "text", text: piece })
              plainParts.push(piece)
            }
            charOffset += take
            remaining -= take
            if (charOffset === atom.text.length) {
              atomIndex += 1
              charOffset = 0
            }
          } else {
            fragmentAtoms.push(atom)
            plainParts.push(atom.element.textContent ?? "")
            remaining -= atom.serializedLength
            atomIndex += 1
            charOffset = 0
          }
        }

        const codes: Element[] = []
        const markups: Element[] = []
        const prose: string[] = []
        const raw = fragmentAtoms
          .map((atom) => {
            if (atom.kind === "inline") return serializeInline(atom.element, codes, markups, prose)
            prose.push(atom.text)
            return atom.text
          })
          .join("")
        const proseText = prose.join("")

        const fragment: RunFragment = {
          order: slice.order,
          subOrder: slice.subOrder++,
          atoms: fragmentAtoms,
          codes,
          markups,
          proseText,
          leadingWhitespace: "",
          trailingWhitespace: "",
        }

        // Only emit a translation unit if non-code prose has at least one letter or number.
        if (/[\p{L}\p{N}]/u.test(proseText)) {
          const translatable = raw.trim()
          const textStart = raw.indexOf(translatable)
          fragment.index = units.length
          fragment.leadingWhitespace = raw.slice(0, textStart)
          fragment.trailingWhitespace = raw.slice(textStart + translatable.length)
          units.push(translatable)
          unitFragments.push(fragment)
          batch.push(translatable)
          if (codes.length > 0) hasInlineCode = true
          if (markups.length > 0) hasInlineMarkup = true
        }

        slice.run.fragments.push(fragment)

        if (atomIndex === slice.atoms.length) {
          sliceIndex += 1
          atomIndex = 0
          charOffset = 0
        }
      }

      if (batch.length > 0) {
        const plainText = plainParts.join("").replace(/\s+/g, " ").trim()
        batches.push(batch)
        batchHasInlineCode.push(hasInlineCode)
        batchHasInlineMarkup.push(hasInlineMarkup)
        batchPlainTexts.push(plainText)
        batchContexts.push(
          previousBatchPlainText
            ? { previousParagraph: previousBatchPlainText.slice(0, PREVIOUS_PARAGRAPH_MAX_CHARS) }
            : {},
        )
        if (plainText) previousBatchPlainText = plainText
      }
    }
  }

  for (const run of runs) {
    run.fragments.sort((a, b) => a.order - b.order || a.subOrder - b.subOrder)
  }

  const validateBatchTranslations = (offset: number, values: readonly string[]) => {
    for (let i = 0; i < values.length; i += 1) {
      const fragment = unitFragments[offset + i]
      if (!fragment || fragment.codes.length === 0) continue
      parseInlineCodeSpans(values[i]!, fragment.codes, fragment.proseText)
    }
  }

  let previousMarkers: Element[] = []
  const applyTranslations = (
    translations: Array<string | null | undefined>,
    markers = new Map<number, string>(),
  ) => {
    // Validate inline code markers before mutating DOM so failures never leave partial/corrupted state.
    for (let unitIndex = 0; unitIndex < unitFragments.length; unitIndex += 1) {
      const translated = translations[unitIndex]
      const fragment = unitFragments[unitIndex]!
      if (translated != null && fragment.codes.length > 0) {
        parseInlineCodeSpans(translated, fragment.codes, fragment.proseText)
      }
    }

    previousMarkers.forEach((marker) => marker.remove())
    previousMarkers = []

    for (const run of runs) {
      const nextNodes: Node[] = []
      const pendingMarkers: Array<{ markerId: string; anchorNode?: Node }> = []

      for (const fragment of run.fragments) {
        const translated = fragment.index === undefined ? null : translations[fragment.index]
        const fragmentNodes = buildFragmentNodes(fragment, translated, document)
        nextNodes.push(...fragmentNodes)
        const markerId = fragment.index === undefined ? undefined : markers.get(fragment.index)
        if (markerId) {
          pendingMarkers.push({
            markerId,
            anchorNode: fragmentNodes.at(-1) ?? nextNodes.at(-1),
          })
        }
      }

      const insertionNodes = nextNodes.length > 0 ? nextNodes : [createTextNode(document, "")]
      const firstAnchor = run.currentNodes[0]
      if (firstAnchor && firstAnchor.parentNode === run.parent) {
        for (const node of insertionNodes) {
          run.parent.insertBefore(node, firstAnchor)
        }
      } else {
        for (const node of insertionNodes) {
          run.parent.appendChild(node)
        }
      }
      for (const oldNode of run.currentNodes) {
        if (oldNode.parentNode === run.parent) {
          run.parent.removeChild(oldNode)
        }
      }
      run.currentNodes = insertionNodes

      for (const { markerId, anchorNode } of pendingMarkers) {
        const marker = document.createElement("span", {})
        marker.dataset.suhuiTranslationRetry = markerId
        let anchor: Node = anchorNode ?? run.currentNodes.at(-1)!
        // Never nest a retry control inside an article link.
        const link = (anchor.parentNode as Element | null)?.closest?.("a")
        if (link) anchor = link
        anchor.parentNode?.insertBefore(marker, anchor.nextSibling)
        previousMarkers.push(marker)
      }
    }

    return document.body.innerHTML
  }

  return {
    units,
    batches,
    batchHasInlineCode,
    batchHasInlineMarkup,
    batchPlainTexts,
    batchContexts,
    validateBatchTranslations,
    rebuild: (translations) => {
      if (translations.length !== units.length) {
        throw new Error("翻译结果与原文文本节点数量不匹配")
      }
      return applyTranslations(translations)
    },
    rebuildPartial: applyTranslations,
  }
}

const leafBlocks = (document: ReturnType<typeof parse>) =>
  [...document.querySelectorAll(BLOCK_SELECTOR)].filter((element) => {
    if (element.closest(EXCLUDED_ANCESTOR_SELECTOR)) return false
    if (!(element.textContent ?? "").trim()) return false
    return ![...element.querySelectorAll(BLOCK_SELECTOR)].some(
      (child) => (child.textContent ?? "").trim().length > 0,
    )
  })

export interface SelectiveBlockMatch {
  index: number
  sourceInnerHtml: string
  plainText: string
  previousParagraph?: string
}

export interface SelectiveBlockRetranslationPlan {
  blocks: SelectiveBlockMatch[]
  splice: (retranslatedInnerHtmlByIndex: Map<number, string>) => string
}

export const planSelectiveBlockRetranslation = (
  sourceHtml: string,
  existingTranslatedHtml: string,
  predicate: (plainText: string) => boolean,
): SelectiveBlockRetranslationPlan | null => {
  const sourceDoc = parse(sourceHtml)
  const translatedDoc = parse(existingTranslatedHtml)
  const sourceBlocks = leafBlocks(sourceDoc)
  const translatedBlocks = leafBlocks(translatedDoc)
  if (sourceBlocks.length === 0 || sourceBlocks.length !== translatedBlocks.length) {
    return null
  }
  const plainTexts = sourceBlocks.map((block) =>
    (block.textContent ?? "").replace(/\s+/g, " ").trim(),
  )
  const blocks: SelectiveBlockMatch[] = []
  for (let index = 0; index < sourceBlocks.length; index += 1) {
    const plainText = plainTexts[index]!
    if (!predicate(plainText)) continue
    const prev = index > 0 ? plainTexts[index - 1] : undefined
    blocks.push({
      index,
      sourceInnerHtml: sourceBlocks[index]!.innerHTML,
      plainText,
      ...(prev ? { previousParagraph: prev.slice(0, PREVIOUS_PARAGRAPH_MAX_CHARS) } : {}),
    })
  }
  return {
    blocks,
    splice: (retranslatedInnerHtmlByIndex) => {
      for (const [index, innerHtml] of retranslatedInnerHtmlByIndex) {
        const target = translatedBlocks[index]
        if (target) target.innerHTML = innerHtml
      }
      return translatedDoc.body.innerHTML
    },
  }
}
