import type { VocabContextSource } from "@suhui/shared/vocab"
import type { RuntimeVocabEchoItem } from "@suhui/store/runtime/types"

import { isInsideTranslationElement, TRANSLATION_ELEMENT_SELECTOR } from "./highlight-range"

export const VOCAB_UPDATED_EVENT = "suhui:vocab-updated"
export const LEGACY_VOCAB_UPDATED_EVENT = "vocab-updated"

export const ENTRY_VOCAB_ECHO_HIGHLIGHT_NAME = "suhui-vocab-echo"
export const ENTRY_VOCAB_TRACEBACK_HIGHLIGHT_NAME = "suhui-vocab-traceback"

export const VOCAB_TRACEBACK_PARAM_CONTEXT = "vocabContext"
export const VOCAB_TRACEBACK_PARAM_QUOTE = "vocabQuote"
export const VOCAB_TRACEBACK_PARAM_SOURCE = "vocabSource"

export interface TokenSpan {
  text: string
  normalized: string
  start: number
  end: number
}

export interface VocabEchoMatch {
  vocabId: string
  item: RuntimeVocabEchoItem
  matchedText: string
  range: Range
  sentence: string
}

export interface ExtractedSentenceContext {
  sentence: string
  paragraph: string
  translation: string | null
}

export interface VocabTracebackParams {
  contextId: string | null
  quote: string | null
  source: VocabContextSource | null
}

const ECHO_SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "PRE", "CODE", "SVG", "MATH"])
const SENTENCE_SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT"])

const BLOCK_TAGS = new Set(
  "address article aside blockquote br caption center dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr legend li main menu nav ol p pre section summary table tbody td tfoot th thead tr ul"
    .toUpperCase()
    .split(" "),
)

const ENGLISH_TOKEN_RE = /[A-Z0-9]+(?:['’][A-Z]+|-[A-Z0-9]+)*/gi
const NON_PLURAL_S_ENDINGS = /(?:ss|us|is|os|sis|ics|ness|less|ous)$/i
const DOUBLE_CONSONANT_RE = /([bcdfghj-np-tv-z])\1$/i

// Mirrors `apps/desktop/layer/main/src/application/dictionary/tokenizer.ts`
// and `apps/ios/SuhuiCore/Sources/SuhuiCore/Dictionary/EnglishTokenizer.swift`.
const IRREGULAR_VERBS: Record<string, string> = {
  am: "be",
  is: "be",
  are: "be",
  was: "be",
  were: "be",
  been: "be",
  being: "be",
  has: "have",
  had: "have",
  having: "have",
  does: "do",
  did: "do",
  done: "do",
  doing: "do",
  goes: "go",
  went: "go",
  gone: "go",
  going: "go",
  ran: "run",
  running: "run",
  ate: "eat",
  eaten: "eat",
  took: "take",
  taken: "take",
  gave: "give",
  given: "give",
  saw: "see",
  seen: "see",
  made: "make",
  said: "say",
  got: "get",
  gotten: "get",
  knew: "know",
  known: "know",
  thought: "think",
  came: "come",
  found: "find",
  told: "tell",
  became: "become",
  shown: "show",
  left: "leave",
  felt: "feel",
  brought: "bring",
  began: "begin",
  begun: "begin",
  kept: "keep",
  held: "hold",
  wrote: "write",
  written: "write",
  stood: "stand",
  heard: "hear",
  meant: "mean",
  met: "meet",
  paid: "pay",
  sat: "sit",
  spoke: "speak",
  spoken: "speak",
  lay: "lie",
  lain: "lie",
  led: "lead",
  grew: "grow",
  grown: "grow",
  lost: "lose",
  fell: "fall",
  fallen: "fall",
  sent: "send",
  built: "build",
  understood: "understand",
  drew: "draw",
  drawn: "draw",
  broke: "break",
  broken: "break",
  spent: "spend",
  rose: "rise",
  risen: "rise",
  drove: "drive",
  driven: "drive",
  bought: "buy",
  wore: "wear",
  worn: "wear",
  chose: "choose",
  chosen: "choose",
  flew: "fly",
  flown: "fly",
  forgot: "forget",
  forgotten: "forget",
  swam: "swim",
  swum: "swim",
  sang: "sing",
  sung: "sing",
  drank: "drink",
  drunk: "drink",
  threw: "throw",
  thrown: "throw",
  caught: "catch",
  taught: "teach",
  fought: "fight",
  sought: "seek",
  woke: "wake",
  woken: "wake",
  stole: "steal",
  stolen: "steal",
  shook: "shake",
  shaken: "shake",
  rode: "ride",
  ridden: "ride",
  froze: "freeze",
  frozen: "freeze",
  hid: "hide",
  hidden: "hide",
  bit: "bite",
  bitten: "bite",
  blew: "blow",
  blown: "blow",
  tore: "tear",
  torn: "tear",
  swore: "swear",
  sworn: "swear",
  forgave: "forgive",
  forgiven: "forgive",
  forbade: "forbid",
  forbidden: "forbid",
  sank: "sink",
  sunk: "sink",
  shrank: "shrink",
  shrunk: "shrink",
  sprang: "spring",
  sprung: "spring",
  struck: "strike",
  stricken: "strike",
  hung: "hang",
  dug: "dig",
  stuck: "stick",
  spun: "spin",
  won: "win",
  lit: "light",
  slid: "slide",
  fed: "feed",
  bled: "bleed",
  bred: "breed",
  fled: "flee",
  sped: "speed",
  wept: "weep",
  slept: "sleep",
  swept: "sweep",
  crept: "creep",
  dealt: "deal",
  dreamt: "dream",
  learnt: "learn",
  burnt: "burn",
  bent: "bend",
  lent: "lend",
  bound: "bind",
  shone: "shine",
  shot: "shoot",
  sold: "sell",
  laid: "lay",
  clung: "cling",
  flung: "fling",
  slung: "sling",
  stung: "sting",
  swung: "swing",
  wrung: "wring",
  arose: "arise",
  arisen: "arise",
  awoke: "awake",
  awoken: "awake",
  bore: "bear",
  borne: "bear",
  beaten: "beat",
  mistook: "mistake",
  mistaken: "mistake",
  underwent: "undergo",
  undergone: "undergo",
  withdrew: "withdraw",
  withdrawn: "withdraw",
  overcame: "overcome",
  overtook: "overtake",
  overtaken: "overtake",
  outgrew: "outgrow",
  outgrown: "outgrow",
  forsook: "forsake",
  forsaken: "forsake",
  proved: "prove",
  proven: "prove",
  sown: "sow",
  wove: "weave",
  woven: "weave",
  trod: "tread",
  trodden: "tread",
  stridden: "stride",
  strode: "stride",
  strove: "strive",
  striven: "strive",
  swollen: "swell",
  thrived: "thrive",
  throve: "thrive",
  thriven: "thrive",
  undid: "undo",
  undone: "undo",
  upheld: "uphold",
  withstood: "withstand",
}

const IRREGULAR_NOUNS: Record<string, string> = {
  children: "child",
  men: "man",
  women: "woman",
  people: "person",
  mice: "mouse",
  geese: "goose",
  feet: "foot",
  teeth: "tooth",
  oxen: "ox",
  lice: "louse",
  cacti: "cactus",
  fungi: "fungus",
  nuclei: "nucleus",
  syllabi: "syllabus",
  alumni: "alumnus",
  alumnae: "alumna",
  analyses: "analysis",
  axes: "axis",
  bases: "basis",
  crises: "crisis",
  diagnoses: "diagnosis",
  ellipses: "ellipsis",
  hypotheses: "hypothesis",
  oases: "oasis",
  parentheses: "parenthesis",
  synopses: "synopsis",
  syntheses: "synthesis",
  theses: "thesis",
  phenomena: "phenomenon",
  criteria: "criterion",
  automata: "automaton",
  data: "datum",
  media: "medium",
  curricula: "curriculum",
  memoranda: "memorandum",
  bacteria: "bacterium",
  strata: "stratum",
  indices: "index",
  appendices: "appendix",
  matrices: "matrix",
  vertices: "vertex",
  vortices: "vortex",
  knives: "knife",
  wives: "wife",
  lives: "life",
  wolves: "wolf",
  halves: "half",
  calves: "calf",
  leaves: "leaf",
  loaves: "loaf",
  shelves: "shelf",
  thieves: "thief",
  elves: "elf",
  sheaves: "sheaf",
  selves: "self",
  scarves: "scarf",
  wharves: "wharf",
  hooves: "hoof",
  heroes: "hero",
  potatoes: "potato",
  tomatoes: "tomato",
  echoes: "echo",
  vetoes: "veto",
  embargoes: "embargo",
  torpedoes: "torpedo",
  mosquitoes: "mosquito",
  volcanoes: "volcano",
}

const IRREGULAR_ADJECTIVES: Record<string, string> = {
  better: "good",
  best: "good",
  worse: "bad",
  worst: "bad",
  farther: "far",
  farthest: "far",
  further: "far",
  furthest: "far",
  elder: "old",
  eldest: "old",
  less: "little",
  least: "little",
  more: "much",
  most: "much",
}

const ENGLISH_CONTRACTIONS: Record<string, readonly string[]> = {
  "ain't": ["be", "not"],
  "aren't": ["are", "not"],
  "can't": ["can", "not"],
  cannot: ["can", "not"],
  "couldn't": ["could", "not"],
  "didn't": ["do", "not"],
  "doesn't": ["do", "not"],
  "don't": ["do", "not"],
  "hadn't": ["have", "not"],
  "hasn't": ["have", "not"],
  "haven't": ["have", "not"],
  "he'd": ["he", "would"],
  "he'll": ["he", "will"],
  "he's": ["he", "be"],
  "i'd": ["i", "would"],
  "i'll": ["i", "will"],
  "i'm": ["i", "be"],
  "i've": ["i", "have"],
  "isn't": ["be", "not"],
  "it'd": ["it", "would"],
  "it'll": ["it", "will"],
  "it's": ["it", "be"],
  "let's": ["let", "us"],
  "mightn't": ["might", "not"],
  "mustn't": ["must", "not"],
  "needn't": ["need", "not"],
  "shan't": ["shall", "not"],
  "she'd": ["she", "would"],
  "she'll": ["she", "will"],
  "she's": ["she", "be"],
  "shouldn't": ["should", "not"],
  "that's": ["that", "be"],
  "there's": ["there", "be"],
  "they'd": ["they", "would"],
  "they'll": ["they", "will"],
  "they're": ["they", "be"],
  "they've": ["they", "have"],
  "wasn't": ["be", "not"],
  "we'd": ["we", "would"],
  "we'll": ["we", "will"],
  "we're": ["we", "be"],
  "we've": ["we", "have"],
  "weren't": ["be", "not"],
  "what's": ["what", "be"],
  "where's": ["where", "be"],
  "who's": ["who", "be"],
  "won't": ["will", "not"],
  "wouldn't": ["would", "not"],
  "y'all": ["you", "all"],
  "you'd": ["you", "would"],
  "you'll": ["you", "will"],
  "you're": ["you", "be"],
  "you've": ["you", "have"],
}

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "vs",
  "etc",
  "e.g",
  "i.e",
  "no",
  "fig",
  "inc",
  "ltd",
  "st",
  "co",
  "dept",
  "est",
  "vol",
  "approx",
  "u.s",
  "u.k",
])

const CLOSING_PUNCTUATION = new Set(['"', "'", "”", "’", ")", "]", "」", "』", "）"])
const CJK_SENTENCE_END = new Set(["。", "！", "？"])
const ASCII_SENTENCE_END = new Set([".", "!", "?"])

const MAX_SENTENCE_WINDOW = 560

export function dispatchVocabUpdated(): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return
  window.dispatchEvent(new CustomEvent(VOCAB_UPDATED_EVENT))
}

export function subscribeVocabUpdated(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function")
    return () => {}
  window.addEventListener(VOCAB_UPDATED_EVENT, listener)
  window.addEventListener(LEGACY_VOCAB_UPDATED_EVENT, listener)
  return () => {
    window.removeEventListener?.(VOCAB_UPDATED_EVENT, listener)
    window.removeEventListener?.(LEGACY_VOCAB_UPDATED_EVENT, listener)
  }
}

export function normalizeLanguageCode(lang: string): string {
  const cleaned = lang.trim().toLowerCase().replaceAll("_", "-")
  if (!cleaned) return "en"
  const [primary] = cleaned.split("-")
  return primary || cleaned
}

function prefersSilentE(stem: string): boolean {
  if (stem.length < 2) return false
  if (/(?:[vczu]|[bcdfghjkmnp-tvwxz]l)$/i.test(stem)) return true
  if (/(?:at|id|ud|dg|rg|nc|rc|ng|rs|ns|ls|pr|tr|dr|br|cr|gr|fr)$/i.test(stem)) return true
  if (/(?:^|[^aeiou])[aeiou][bdfgj-nprstz]$/i.test(stem)) {
    if (
      /(?:open|listen|happen|enter|offer|suffer|differ|visit|limit|edit|credit|develop|gallop)$/i.test(
        stem,
      )
    ) {
      return false
    }
    return true
  }
  return false
}

function pushUnique(target: string[], candidate: string | null | undefined) {
  if (!candidate) return
  const normalized = candidate.trim().toLowerCase()
  if (!normalized || target.includes(normalized)) return
  target.push(normalized)
}

export function normalizeEnglishText(input: string): string {
  return input
    .replaceAll(/[\u200B-\u200D\uFEFF\u00AD]/g, "")
    .replaceAll(/[\u2018\u2019\u2032`]/g, "'")
    .replaceAll(/[\u201C\u201D\u2033]/g, '"')
    .replaceAll(/[\u2013\u2014]/g, "-")
    .trim()
    .replaceAll(/^[^a-z0-9]+|[^a-z0-9']+$/gi, "")
    .replaceAll(/'+$/g, (_match, offset, full) => {
      return offset > 0 && full[offset - 1]?.toLowerCase() === "s" ? "'" : ""
    })
    .replaceAll(/\s+/g, " ")
    .toLowerCase()
}

export function expandEnglishContractions(input: string): string[] {
  const normalized = normalizeEnglishText(input)
  if (!normalized) return []

  const direct = ENGLISH_CONTRACTIONS[normalized]
  if (direct) return [...direct]

  if (normalized.endsWith("n't") && normalized.length > 3) {
    return [normalized.slice(0, -3), "not"]
  }
  if (normalized.endsWith("'re") && normalized.length > 3) {
    return [normalized.slice(0, -3), "be"]
  }
  if (normalized.endsWith("'ve") && normalized.length > 3) {
    return [normalized.slice(0, -3), "have"]
  }
  if (normalized.endsWith("'ll") && normalized.length > 3) {
    return [normalized.slice(0, -3), "will"]
  }
  if (normalized.endsWith("'m") && normalized.length > 2) {
    return [normalized.slice(0, -2), "be"]
  }
  if (normalized.endsWith("'d") && normalized.length > 2) {
    return [normalized.slice(0, -2), "would"]
  }
  if (normalized.endsWith("'s") && normalized.length > 2) {
    return [normalized.slice(0, -2)]
  }
  if (normalized.endsWith("s'") && normalized.length > 2) {
    return [normalized.slice(0, -1)]
  }

  return [normalized]
}

function generateSingleWordRuleCandidates(word: string): string[] {
  const candidates: string[] = []

  pushUnique(candidates, IRREGULAR_VERBS[word])
  pushUnique(candidates, IRREGULAR_NOUNS[word])
  pushUnique(candidates, IRREGULAR_ADJECTIVES[word])

  if (word.includes("'")) {
    const expanded = expandEnglishContractions(word)
    const head = expanded[0]
    if (head && head !== word) {
      pushUnique(candidates, head)
      for (const nested of generateSingleWordRuleCandidates(head)) {
        pushUnique(candidates, nested)
      }
    }
  }

  if (word.length > 4 && word.endsWith("ies")) {
    pushUnique(candidates, `${word.slice(0, -3)}y`)
  }
  if (word.length > 4 && word.endsWith("ves")) {
    pushUnique(candidates, `${word.slice(0, -3)}fe`)
    pushUnique(candidates, `${word.slice(0, -3)}f`)
  }
  if (
    word.length > 4 &&
    (word.endsWith("ches") ||
      word.endsWith("shes") ||
      word.endsWith("xes") ||
      word.endsWith("zes") ||
      word.endsWith("sses") ||
      word.endsWith("oes"))
  ) {
    pushUnique(candidates, word.slice(0, -2))
  }
  if (word.length > 3 && word.endsWith("es")) {
    pushUnique(candidates, word.slice(0, -1))
    pushUnique(candidates, word.slice(0, -2))
  }
  if (word.length > 2 && word.endsWith("s") && !NON_PLURAL_S_ENDINGS.test(word)) {
    pushUnique(candidates, word.slice(0, -1))
  }

  if (word.length > 4 && word.endsWith("ied")) {
    pushUnique(candidates, `${word.slice(0, -3)}y`)
  }
  if (word.length > 3 && word.endsWith("ed")) {
    const stem = word.slice(0, -2)
    if (stem.length >= 3 && DOUBLE_CONSONANT_RE.test(stem)) {
      pushUnique(candidates, stem.slice(0, -1))
    }
    if (prefersSilentE(stem)) {
      pushUnique(candidates, word.slice(0, -1))
      pushUnique(candidates, stem)
    } else {
      pushUnique(candidates, stem)
      pushUnique(candidates, word.slice(0, -1))
    }
  }

  if (word.length > 4 && word.endsWith("ying")) {
    pushUnique(candidates, `${word.slice(0, -4)}ie`)
    pushUnique(candidates, word.slice(0, -3))
  }
  if (word.length > 4 && word.endsWith("ing")) {
    const stem = word.slice(0, -3)
    if (stem.length >= 3 && DOUBLE_CONSONANT_RE.test(stem)) {
      pushUnique(candidates, stem.slice(0, -1))
    }
    if (prefersSilentE(stem)) {
      pushUnique(candidates, `${stem}e`)
      pushUnique(candidates, stem)
    } else {
      pushUnique(candidates, stem)
      pushUnique(candidates, `${stem}e`)
    }
  }

  if (word.length > 4 && word.endsWith("ier")) {
    pushUnique(candidates, `${word.slice(0, -3)}y`)
  }
  if (word.length > 5 && word.endsWith("iest")) {
    pushUnique(candidates, `${word.slice(0, -4)}y`)
  }
  if (word.length > 3 && word.endsWith("er")) {
    const stem = word.slice(0, -2)
    if (stem.length >= 3 && DOUBLE_CONSONANT_RE.test(stem)) {
      pushUnique(candidates, stem.slice(0, -1))
    }
    if (prefersSilentE(stem)) {
      pushUnique(candidates, word.slice(0, -1))
      pushUnique(candidates, stem)
    } else {
      pushUnique(candidates, stem)
      pushUnique(candidates, word.slice(0, -1))
    }
  }
  if (word.length > 4 && word.endsWith("est")) {
    const stem = word.slice(0, -3)
    if (stem.length >= 3 && DOUBLE_CONSONANT_RE.test(stem)) {
      pushUnique(candidates, stem.slice(0, -1))
    }
    if (prefersSilentE(stem)) {
      pushUnique(candidates, word.slice(0, -2))
      pushUnique(candidates, stem)
    } else {
      pushUnique(candidates, stem)
      pushUnique(candidates, word.slice(0, -2))
    }
  }

  return candidates
}

export function tokenizeEnglish(text: string): TokenSpan[] {
  const tokens: TokenSpan[] = []
  if (!text) return tokens

  ENGLISH_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ENGLISH_TOKEN_RE.exec(text)) !== null) {
    const raw = match[0]
    const normalized = normalizeEnglishText(raw)
    if (!normalized) continue
    tokens.push({
      text: raw,
      normalized,
      start: match.index,
      end: match.index + raw.length,
    })
  }
  return tokens
}

export function lemmatizeEnglishCandidates(word: string): string[] {
  const normalized = normalizeEnglishText(word)
  if (!normalized) return []

  const candidates: string[] = []

  if (normalized.includes(" ")) {
    const parts = normalized.split(" ").filter(Boolean)
    const first = parts[0]
    if (first && parts.length >= 2) {
      const tail = parts.slice(1).join(" ")
      for (const headCandidate of generateSingleWordRuleCandidates(first)) {
        pushUnique(candidates, `${headCandidate} ${tail}`)
      }
      const last = parts.at(-1)
      if (last) {
        const prefix = parts.slice(0, -1).join(" ")
        for (const tailCandidate of generateSingleWordRuleCandidates(last)) {
          pushUnique(candidates, `${prefix} ${tailCandidate}`)
        }
      }
    }
    pushUnique(candidates, normalized)
    return candidates
  }

  if (normalized.endsWith("'s")) {
    const stripped = normalized.slice(0, -2)
    if (stripped) pushUnique(candidates, stripped)
  } else if (normalized.endsWith("s'")) {
    const stripped = normalized.slice(0, -1)
    if (stripped) {
      for (const nested of generateSingleWordRuleCandidates(stripped)) {
        pushUnique(candidates, nested)
      }
      pushUnique(candidates, stripped)
    }
  }

  for (const candidate of generateSingleWordRuleCandidates(normalized)) {
    pushUnique(candidates, candidate)
  }

  pushUnique(candidates, normalized)
  return candidates
}

export function lemmatizeEnglish(word: string): string {
  return lemmatizeEnglishCandidates(word)[0] ?? normalizeEnglishText(word)
}

interface TextPosition {
  node: Text
  offset: number
}

interface BlockTextSegment {
  block: Element
  text: string
  positions: (TextPosition | null)[]
}

const collapseWhitespace = (value: string) => value.replaceAll(/\s+/g, " ").trim()

function nearestBlock(node: Node, container: Element): Element {
  let element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  while (element && element !== container) {
    if (BLOCK_TAGS.has(element.tagName.toUpperCase())) return element
    element = element.parentElement
  }
  return container
}

function isTranslationElement(element: Element): boolean {
  return (element as HTMLElement).dataset?.suhuiTranslation === "true"
}

function isEchoSkippedElement(element: Element): boolean {
  if (ECHO_SKIPPED_TAGS.has(element.tagName.toUpperCase())) return true
  return isTranslationElement(element)
}

function hasEchoSkippedAncestor(node: Node, container: Element): boolean {
  let element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  while (element && element !== container) {
    if (isEchoSkippedElement(element)) return true
    element = element.parentElement
  }
  return false
}

function collectEchoSegments(article: Element): BlockTextSegment[] {
  const segments: BlockTextSegment[] = []
  let current: BlockTextSegment | null = null

  const flush = () => {
    if (current && current.text.length > 0) {
      segments.push(current)
    }
    current = null
  }

  const pushBarrier = (block: Element) => {
    if (current && current.block === block && current.text.length > 0) {
      // Non-whitespace sentinel prevents words separated by <code>/<svg>/<br> from joining into a phrase.
      current.text += "\u0000"
      current.positions.push(null)
    }
  }

  const walker = article.ownerDocument.createTreeWalker(
    article,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode: (node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element
          const tag = el.tagName.toUpperCase()
          if (isEchoSkippedElement(el)) {
            if (tag === "CODE" || tag === "SVG" || tag === "MATH") {
              pushBarrier(nearestBlock(el, article))
            }
            return NodeFilter.FILTER_REJECT
          }
          if (tag === "BR") return NodeFilter.FILTER_ACCEPT
          return NodeFilter.FILTER_SKIP
        }
        return NodeFilter.FILTER_ACCEPT
      },
    },
  )

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      flush()
      continue
    }

    const textNode = node as Text
    if (!textNode.data || hasEchoSkippedAncestor(textNode, article)) continue

    const block = nearestBlock(textNode, article)
    if (!current || current.block !== block) {
      flush()
      current = { block, text: "", positions: [] }
    }

    const { data } = textNode
    let offset = 0
    while (offset < data.length) {
      current.text += data[offset]!
      current.positions.push({ node: textNode, offset })
      offset += 1
    }
  }

  flush()
  return segments
}

function areTokensPhraseAdjacent(
  tokens: TokenSpan[],
  start: number,
  count: number,
  text: string,
): boolean {
  for (let offset = 0; offset < count - 1; offset++) {
    const gap = text.slice(tokens[start + offset]!.end, tokens[start + offset + 1]!.start)
    if (!gap) continue
    for (const ch of gap) {
      if (ch !== "-" && !/\s/.test(ch)) {
        return false
      }
    }
  }
  return true
}

function createRangeFromSegment(
  segment: BlockTextSegment,
  start: number,
  end: number,
): Range | null {
  let first: TextPosition | null = null
  let last: TextPosition | null = null
  for (let i = start; i < end; i++) {
    const pos = segment.positions[i]
    if (!pos) continue
    if (!first) first = pos
    last = pos
  }
  if (!first || !last) return null

  const range = first.node.ownerDocument.createRange()
  range.setStart(first.node, first.offset)
  range.setEnd(last.node, last.offset + 1)
  return range
}

function isSentenceBoundaryAt(text: string, index: number): boolean {
  const ch = text[index]!
  if (ch === "\n") return true
  if (CJK_SENTENCE_END.has(ch)) return true
  if (!ASCII_SENTENCE_END.has(ch)) return false

  // Skip ellipsis (`...`)
  if (ch === "." && (text[index - 1] === "." || text[index + 1] === ".")) return false

  // Skip decimal numbers like `3.14`
  if (
    ch === "." &&
    index > 0 &&
    index + 1 < text.length &&
    /\d/.test(text[index - 1]!) &&
    /\d/.test(text[index + 1]!)
  ) {
    return false
  }

  // Must be at end of text or followed by whitespace / closing quote + whitespace
  let after = index + 1
  while (after < text.length && CLOSING_PUNCTUATION.has(text[after]!)) {
    after += 1
  }
  if (after < text.length && !/\s/.test(text[after]!)) {
    return false
  }

  if (ch === ".") {
    // Check abbreviations (`Mr.`, `Dr.`, `e.g.`, `U.S.`) or single uppercase initials (`J.`)
    const before = text.slice(0, index)
    const tokenMatch = before.match(/(?:^|[\s(["'“‘])([a-z](?:\.[a-z])*)$/i)
    if (tokenMatch) {
      const token = tokenMatch[1]!.toLowerCase()
      if (ABBREVIATIONS.has(token)) return false
      if (token.length === 1 && /[A-Z]/.test(tokenMatch[1]!)) return false
    }
    const wordMatch = before.match(/([a-z.]+)$/i)
    if (wordMatch && ABBREVIATIONS.has(wordMatch[1]!.toLowerCase())) {
      return false
    }
  }

  return true
}

function extractSentenceSlice(text: string, selStart: number, selEnd: number): string {
  const cleaned = text
  if (!cleaned.trim()) return ""

  const clampedStart = Math.max(0, Math.min(selStart, cleaned.length))
  const clampedEnd = Math.max(clampedStart, Math.min(selEnd, cleaned.length))

  let sentStart = 0
  for (let i = clampedStart - 1; i >= 0; i--) {
    if (isSentenceBoundaryAt(cleaned, i)) {
      let cursor = i + 1
      while (cursor < clampedStart && CLOSING_PUNCTUATION.has(cleaned[cursor]!)) {
        cursor += 1
      }
      sentStart = cursor
      break
    }
  }

  let sentEnd = cleaned.length
  for (let i = Math.max(0, clampedEnd - 1); i < cleaned.length; i++) {
    if (isSentenceBoundaryAt(cleaned, i)) {
      let cursor = i + 1
      while (cursor < cleaned.length && CLOSING_PUNCTUATION.has(cleaned[cursor]!)) {
        cursor += 1
      }
      sentEnd = cursor
      break
    }
  }

  let sentence = collapseWhitespace(cleaned.slice(sentStart, sentEnd))
  if (sentence.length > MAX_SENTENCE_WINDOW) {
    const half = Math.floor(MAX_SENTENCE_WINDOW / 2)
    const center = Math.floor((clampedStart + clampedEnd) / 2)
    const winStart = Math.max(sentStart, center - half)
    const winEnd = Math.min(sentEnd, center + half)
    sentence = collapseWhitespace(cleaned.slice(winStart, winEnd))
  }
  return sentence
}

function buildBlockReadableIndex(
  block: Element,
  excludeTranslations: boolean,
): { text: string; positions: (TextPosition | null)[] } {
  const walker = block.ownerDocument.createTreeWalker(
    block,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode: (node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element
          const tag = el.tagName.toUpperCase()
          if (SENTENCE_SKIPPED_TAGS.has(tag)) return NodeFilter.FILTER_REJECT
          if (excludeTranslations && isTranslationElement(el)) {
            return NodeFilter.FILTER_REJECT
          }
          if (tag === "BR") return NodeFilter.FILTER_ACCEPT
          return NodeFilter.FILTER_SKIP
        }
        return NodeFilter.FILTER_ACCEPT
      },
    },
  )

  let text = ""
  const positions: (TextPosition | null)[] = []

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (text.length > 0 && !text.endsWith("\n")) {
        text += "\n"
        positions.push(null)
      }
      continue
    }

    const textNode = node as Text
    const { data } = textNode
    let offset = 0
    while (offset < data.length) {
      const ch = data[offset]!
      if (/\s/.test(ch)) {
        if (text.length > 0 && !text.endsWith(" ") && !text.endsWith("\n")) {
          text += " "
          positions.push({ node: textNode, offset })
        }
      } else {
        text += ch
        positions.push({ node: textNode, offset })
      }
      offset += 1
    }
  }

  return { text, positions }
}

function findMatchingTranslationText(
  block: Element,
  article: Element,
  selectionInTranslation: boolean,
): string | null {
  if (selectionInTranslation) return null

  // Case A: `li`, `td`, `th` append translation as a child element inside the source block.
  const childTranslation = block.querySelector(TRANSLATION_ELEMENT_SELECTOR)
  if (childTranslation && childTranslation !== block) {
    const text = collapseWhitespace(childTranslation.textContent ?? "")
    if (text) return text
  }

  // Case B: `p`, `h1`-`h6`, `blockquote`, `div`, etc. place translation as immediate next sibling.
  let current: Element | null = block
  while (current && current !== article) {
    const next = current.nextElementSibling
    if (next && isTranslationElement(next)) {
      const text = collapseWhitespace(next.textContent ?? "")
      if (text) return text
    }
    current = current.parentElement
  }

  return null
}

/**
 * Extracts the full surrounding sentence, paragraph text, and paired bilingual translation
 * (if present) for a DOM `Range` inside an `<article>`.
 */
export function extractSurroundingSentence(
  article: Element,
  range: Range,
): ExtractedSentenceContext {
  const fallbackText = collapseWhitespace(range.toString())
  if (!article.contains(range.startContainer) && !article.contains(range.endContainer)) {
    return { sentence: fallbackText, paragraph: fallbackText, translation: null }
  }

  const selectionInTranslation = isInsideTranslationElement(range.startContainer, article)
  const block = nearestBlock(range.startContainer, article)
  const index = buildBlockReadableIndex(block, !selectionInTranslation)
  const paragraph = collapseWhitespace(index.text)
  const translation = findMatchingTranslationText(block, article, selectionInTranslation)

  if (!index.text.trim()) {
    return { sentence: fallbackText, paragraph: fallbackText, translation }
  }

  const doc = article.ownerDocument
  const nodeRange = doc.createRange()
  let selStart = -1
  let selEnd = -1

  for (let i = 0; i < index.positions.length; i++) {
    const pos = index.positions[i]
    if (!pos) continue

    let inside = false
    if (range.startContainer === pos.node && range.endContainer === pos.node) {
      inside = pos.offset >= range.startOffset && pos.offset < range.endOffset
    } else if (range.startContainer === pos.node) {
      inside = pos.offset >= range.startOffset
    } else if (range.endContainer === pos.node) {
      inside = pos.offset < range.endOffset
    } else {
      try {
        nodeRange.setStart(pos.node, pos.offset)
        nodeRange.setEnd(pos.node, pos.offset + 1)
        inside =
          range.compareBoundaryPoints(Range.START_TO_START, nodeRange) <= 0 &&
          range.compareBoundaryPoints(Range.END_TO_END, nodeRange) >= 0
      } catch {
        inside = false
      }
    }

    if (inside) {
      if (selStart === -1) selStart = i
      selEnd = i + 1
    }
  }

  if (selStart === -1) {
    // Fallback: locate the collapsed quote text inside the block
    const quoteIdx = fallbackText
      ? index.text.toLowerCase().indexOf(fallbackText.toLowerCase())
      : -1
    if (quoteIdx >= 0) {
      selStart = quoteIdx
      selEnd = quoteIdx + fallbackText.length
    } else {
      return {
        sentence: paragraph || fallbackText,
        paragraph: paragraph || fallbackText,
        translation,
      }
    }
  }

  const sentence = extractSentenceSlice(index.text, selStart, selEnd) || paragraph || fallbackText
  return {
    sentence,
    paragraph: paragraph || sentence,
    translation,
  }
}

/**
 * Scans an `<article>` DOM for active non-mastered English vocabulary words and phrases
 * without mutating the DOM. Skips `SCRIPT`, `STYLE`, `NOSCRIPT`, `PRE`, `CODE`, `SVG`,
 * `MATH`, and `[data-suhui-translation="true"]`.
 */
export function scanArticleForVocabEchoes(
  article: Element,
  items: RuntimeVocabEchoItem[],
): VocabEchoMatch[] {
  if (items.length === 0) return []

  const singleWordMap = new Map<string, RuntimeVocabEchoItem>()
  const phrasesByLength = new Map<number, Map<string, RuntimeVocabEchoItem>>()
  let maxPhraseLength = 1

  const registerKey = (raw: string, item: RuntimeVocabEchoItem) => {
    const normalized = normalizeEnglishText(raw).replaceAll("-", " ").replaceAll(/\s+/g, " ").trim()
    if (!normalized) return
    const words = normalized.split(" ").filter(Boolean)
    if (words.length === 1) {
      const key = words[0]!
      if (!singleWordMap.has(key)) singleWordMap.set(key, item)
    } else if (words.length > 1 && words.length <= 8) {
      const key = words.join(" ")
      let bucket = phrasesByLength.get(words.length)
      if (!bucket) {
        bucket = new Map()
        phrasesByLength.set(words.length, bucket)
      }
      if (!bucket.has(key)) bucket.set(key, item)
      if (words.length > maxPhraseLength) maxPhraseLength = words.length
    }
  }

  for (const item of items) {
    if ((item.status as string) === "mastered") continue
    if (normalizeLanguageCode(item.lang) !== "en") continue
    registerKey(item.lemma, item)
    if (normalizeEnglishText(item.term) !== normalizeEnglishText(item.lemma)) {
      registerKey(item.term, item)
    }
  }

  if (singleWordMap.size === 0 && phrasesByLength.size === 0) return []

  const segments = collectEchoSegments(article)
  if (segments.length === 0) return []

  const matches: VocabEchoMatch[] = []

  const matchPhrase = (
    tokens: TokenSpan[],
    bucket: Map<string, RuntimeVocabEchoItem>,
  ): RuntimeVocabEchoItem | null => {
    const parts = tokens.map((token) => token.normalized)
    const direct = bucket.get(parts.join(" "))
    if (direct) return direct

    const tail = parts.slice(1).join(" ")
    for (const headCandidate of lemmatizeEnglishCandidates(parts[0]!)) {
      const hit = bucket.get(`${headCandidate} ${tail}`)
      if (hit) return hit
    }

    if (parts.length >= 2) {
      const prefix = parts.slice(0, -1).join(" ")
      for (const tailCandidate of lemmatizeEnglishCandidates(parts.at(-1)!)) {
        const hit = bucket.get(`${prefix} ${tailCandidate}`)
        if (hit) return hit
      }
    }
    return null
  }

  const matchSingleToken = (token: TokenSpan): RuntimeVocabEchoItem | null => {
    const direct = singleWordMap.get(token.normalized)
    if (direct) return direct

    for (const candidate of lemmatizeEnglishCandidates(token.normalized)) {
      const hit = singleWordMap.get(candidate)
      if (hit) return hit
    }

    if (token.normalized.includes("-")) {
      const spaced = token.normalized.replaceAll("-", " ").replaceAll(/\s+/g, " ").trim()
      const parts = spaced.split(" ").filter(Boolean)
      const bucket = phrasesByLength.get(parts.length)
      const hit = bucket?.get(spaced)
      if (hit) return hit
    }

    return null
  }

  for (const segment of segments) {
    const tokens = tokenizeEnglish(segment.text)
    if (tokens.length === 0) continue

    let index = 0
    while (index < tokens.length) {
      let matchedPhraseLength = 0

      if (maxPhraseLength >= 2) {
        const upper = Math.min(maxPhraseLength, tokens.length - index)
        for (let length = upper; length >= 2; length--) {
          const bucket = phrasesByLength.get(length)
          if (!bucket) continue
          if (!areTokensPhraseAdjacent(tokens, index, length, segment.text)) continue

          const phraseTokens = tokens.slice(index, index + length)
          const hit = matchPhrase(phraseTokens, bucket)
          if (hit) {
            const first = phraseTokens[0]!
            const last = phraseTokens.at(-1)!
            const range = createRangeFromSegment(segment, first.start, last.end)
            if (range) {
              const matchedText = segment.text.slice(first.start, last.end)
              const sentence = resolveEchoSentence(
                article,
                range,
                segment.text,
                first.start,
                last.end,
                matchedText,
              )
              matches.push({
                vocabId: hit.id,
                item: hit,
                matchedText,
                range,
                sentence,
              })
            }
            matchedPhraseLength = length
            break
          }
        }
      }

      if (matchedPhraseLength > 0) {
        index += matchedPhraseLength
        continue
      }

      const token = tokens[index]!
      const hit = matchSingleToken(token)
      if (hit) {
        const range = createRangeFromSegment(segment, token.start, token.end)
        if (range) {
          const sentence = resolveEchoSentence(
            article,
            range,
            segment.text,
            token.start,
            token.end,
            token.text,
          )
          matches.push({
            vocabId: hit.id,
            item: hit,
            matchedText: token.text,
            range,
            sentence,
          })
        }
      }
      index += 1
    }
  }

  return matches
}

function resolveEchoSentence(
  article: Element,
  range: Range,
  segmentText: string,
  spanStart: number,
  spanEnd: number,
  matchedText: string,
): string {
  // Fast path: if segment text has no skipped inline barriers, slice directly from it
  if (!segmentText.includes("\u0000")) {
    const sliced = extractSentenceSlice(segmentText, spanStart, spanEnd)
    if (sliced) return sliced
  }
  const extracted = extractSurroundingSentence(article, range).sentence
  return extracted || collapseWhitespace(matchedText)
}

const DEFAULT_SPEECH_LANG_MAP: Record<string, string> = {
  en: "en-US",
  ja: "ja-JP",
  fr: "fr-FR",
  es: "es-ES",
  de: "de-DE",
  ko: "ko-KR",
  zh: "zh-CN",
}

function resolveSpeechLang(lang: string): string {
  const cleaned = lang.trim().replaceAll("_", "-")
  if (!cleaned) return "en-US"
  if (cleaned.includes("-")) return cleaned
  return DEFAULT_SPEECH_LANG_MAP[cleaned.toLowerCase()] ?? cleaned
}

/**
 * Speaks `text` offline using `window.speechSynthesis` when available.
 * Returns `true` if speech was queued, `false` if unavailable or empty.
 */
export function speakOfflineText(text: string, lang = "en-US"): boolean {
  const cleaned = collapseWhitespace(text)
  if (!cleaned) return false
  if (
    typeof window === "undefined" ||
    window.speechSynthesis === undefined ||
    typeof SpeechSynthesisUtterance === "undefined"
  ) {
    return false
  }

  try {
    const synth = window.speechSynthesis
    const resolvedLang = resolveSpeechLang(lang)
    const primary = normalizeLanguageCode(resolvedLang)
    synth.cancel?.()

    const utterance = new SpeechSynthesisUtterance(cleaned)
    utterance.lang = resolvedLang
    utterance.rate = 0.96

    const voices = typeof synth.getVoices === "function" ? synth.getVoices() : []
    if (voices.length > 0) {
      const exactLocal = voices.find(
        (voice) => voice.localService && voice.lang.toLowerCase() === resolvedLang.toLowerCase(),
      )
      const primaryLocal = voices.find(
        (voice) => voice.localService && normalizeLanguageCode(voice.lang) === primary,
      )
      const fallbackVoice = voices.find((voice) => normalizeLanguageCode(voice.lang) === primary)
      const selected = exactLocal ?? primaryLocal ?? fallbackVoice
      if (selected) utterance.voice = selected
    }

    synth.speak(utterance)
    return true
  } catch {
    return false
  }
}

export function stopOfflineSpeech(): void {
  if (typeof window === "undefined" || window.speechSynthesis === undefined) return
  try {
    window.speechSynthesis.cancel?.()
  } catch {
    // Ignore errors from unavailable/broken speechSynthesis backends.
  }
}

function parseSearchParamsString(search: string): URLSearchParams {
  const cleaned = search.startsWith("?") ? search.slice(1) : search
  return new URLSearchParams(cleaned)
}

function extractHashQuery(hash: string): string {
  const qIndex = hash.indexOf("?")
  return qIndex !== -1 ? hash.slice(qIndex) : ""
}

function parseVocabSourceParam(value: string | null): VocabContextSource | null {
  if (value === "rss" || value === "readability" || value === "x_reply") {
    return value
  }
  return null
}

/**
 * Reads traceback query parameters (`vocabContext`, `vocabQuote`, `vocabSource`) from
 * React Router's location search string, falling back to `window.location.search` and
 * `window.location.hash` query params (for HashRouter / non-router test environments).
 */
export function readVocabTracebackParams(routeSearch?: string): VocabTracebackParams | null {
  const candidates: string[] = []
  if (routeSearch) candidates.push(routeSearch)
  if (typeof window !== "undefined") {
    if (window.location.search) candidates.push(window.location.search)
    const hashQuery = extractHashQuery(window.location.hash)
    if (hashQuery) candidates.push(hashQuery)
  }

  for (const raw of candidates) {
    const params = parseSearchParamsString(raw)
    const contextId = params.get(VOCAB_TRACEBACK_PARAM_CONTEXT)?.trim() || null
    const quote = params.get(VOCAB_TRACEBACK_PARAM_QUOTE)?.trim() || null
    const source = parseVocabSourceParam(params.get(VOCAB_TRACEBACK_PARAM_SOURCE))
    if (contextId || quote) {
      return { contextId, quote, source }
    }
  }
  return null
}

export function hasVocabTracebackParams(search: string): boolean {
  const params = parseSearchParamsString(search)
  return (
    params.has(VOCAB_TRACEBACK_PARAM_CONTEXT) ||
    params.has(VOCAB_TRACEBACK_PARAM_QUOTE) ||
    params.has(VOCAB_TRACEBACK_PARAM_SOURCE)
  )
}

export function stripVocabTracebackParams(search: string): string {
  const params = parseSearchParamsString(search)
  params.delete(VOCAB_TRACEBACK_PARAM_CONTEXT)
  params.delete(VOCAB_TRACEBACK_PARAM_QUOTE)
  params.delete(VOCAB_TRACEBACK_PARAM_SOURCE)
  const serialized = params.toString()
  return serialized ? `?${serialized}` : ""
}
