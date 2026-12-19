import type {
  DictionaryExchangeCode,
  LanguageTokenizer,
  LemmaLookupFn,
  ParsedEcdictExchange,
  TokenSpan,
} from "./types"

const EXCHANGE_FORM_CODES = new Set<Exclude<DictionaryExchangeCode, "0" | "1">>([
  "p",
  "d",
  "i",
  "3",
  "r",
  "t",
  "s",
])

/**
 * Normalize an ISO language code/BCP-47 tag into its primary lowercase subtag
 * (e.g. `"en-US"` -> `"en"`, `"JA"` -> `"ja"`).
 */
export function normalizeLanguageCode(lang: string): string {
  const cleaned = lang.trim().toLowerCase().replaceAll("_", "-")
  if (!cleaned) return "en"
  const [primary] = cleaned.split("-")
  return primary || cleaned
}

/**
 * ECDICT `sw` (strip-word) key: lowercase ASCII alphanumeric characters only.
 */
export function stripWord(word: string): string {
  return word.replaceAll(/[^a-z0-9]/gi, "").toLowerCase()
}

/**
 * Parse an ECDICT `exchange` string such as:
 * - `"d:perceived/p:perceived/3:perceives/i:perceiving"`
 * - `"0:run/1:p"`
 */
export function parseEcdictExchange(exchange: string | null | undefined): ParsedEcdictExchange {
  const result: ParsedEcdictExchange = { forms: [] }
  if (!exchange) return result

  for (const part of exchange.split("/")) {
    const colonIndex = part.indexOf(":")
    if (colonIndex <= 0) continue
    const code = part.slice(0, colonIndex).trim()
    const value = part.slice(colonIndex + 1).trim()
    if (!value) continue

    if (code === "0") {
      result.lemma = value.toLowerCase()
    } else if (code === "1") {
      result.formCodes = value
    } else if (EXCHANGE_FORM_CODES.has(code as Exclude<DictionaryExchangeCode, "0" | "1">)) {
      result.forms.push({
        type: code as Exclude<DictionaryExchangeCode, "0" | "1">,
        word: value.toLowerCase(),
      })
    }
  }

  return result
}

// Irregular English forms -> canonical lemma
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

// Keep words ending in double-s / Latin -us / -is intact when applying naive -s stripping
const NON_PLURAL_S_ENDINGS = /(?:ss|us|is|os|sis|ics|ness|less|ous)$/i

const DOUBLE_CONSONANT_RE = /([bcdfghj-np-tv-z])\1$/i

/**
 * Heuristic for whether an English stem likely had a silent final `-e` dropped
 * before `-ed` / `-ing` / `-er` / `-est` (e.g. `perceiv` -> `perceive`,
 * `mak` -> `make`, `nic` -> `nice`, `simpl` -> `simple`).
 */
function prefersSilentE(stem: string): boolean {
  if (stem.length < 2) return false
  // Stems ending in v, c, z, u, or consonant+l (simpl, tabl, handl, settl) take silent -e
  if (/(?:[vczu]|[bcdfghjkmnp-tvwxz]l)$/i.test(stem)) return true
  // Stems ending in -at, -id, -ud, -is, -dg, -rg, -nc, -rc, -ng (chang/rang), -rs, -ns, -ls
  if (/(?:at|id|ud|dg|rg|nc|rc|ng|rs|ns|ls|pr|tr|dr|br|cr|gr|fr)$/i.test(stem)) return true
  // Short vowel + single consonant (CVC) excluding w, x, y (e.g. mak, tak, lov, nam, hop, us, clos, writ, nic)
  if (/(?:^|[^aeiou])[aeiou][bdfgj-nprstz]$/i.test(stem)) {
    // Exclude common non-silent-e endings like -en, -er, -el, -et, -it, -ot, -ut, -op, -ap, -ip, -an, -in, -on, -un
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

function normalizeEnglishText(input: string): string {
  return input
    .replaceAll(/[\u200B-\u200D\uFEFF\u00AD]/g, "")
    .replaceAll(/[\u2018\u2019\u2032`]/g, "'")
    .replaceAll(/[\u201C\u201D\u2033]/g, '"')
    .replaceAll(/[\u2013\u2014]/g, "-")
    .trim()
    .replaceAll(/^[^a-z0-9]+|[^a-z0-9']+$/gi, "")
    .replaceAll(/'+$/g, (match, offset, full) => {
      // Preserve trailing apostrophe for plural possessive like `teachers'` only before stripping
      return offset > 0 && full[offset - 1]?.toLowerCase() === "s" ? "'" : ""
    })
    .replaceAll(/\s+/g, " ")
    .toLowerCase()
}

function expandEnglishContractions(input: string): string[] {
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

  // Irregular tables first
  pushUnique(candidates, IRREGULAR_VERBS[word])
  pushUnique(candidates, IRREGULAR_NOUNS[word])
  pushUnique(candidates, IRREGULAR_ADJECTIVES[word])

  // Possessives & contractions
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

  // Noun / 3rd-person singular plural/present rules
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

  // Past tense / past participle (-ied, -ed)
  if (word.length > 4 && word.endsWith("ied")) {
    pushUnique(candidates, `${word.slice(0, -3)}y`)
  }
  if (word.length > 3 && word.endsWith("ed")) {
    const stem = word.slice(0, -2)
    if (stem.length >= 3 && DOUBLE_CONSONANT_RE.test(stem)) {
      pushUnique(candidates, stem.slice(0, -1))
    }
    if (prefersSilentE(stem)) {
      pushUnique(candidates, word.slice(0, -1)) // e.g. perceived -> perceive, loved -> love
      pushUnique(candidates, stem)
    } else {
      pushUnique(candidates, stem) // e.g. walked -> walk, played -> play
      pushUnique(candidates, word.slice(0, -1))
    }
  }

  // Present participle / gerund (-ying, -ing)
  if (word.length > 4 && word.endsWith("ying")) {
    pushUnique(candidates, `${word.slice(0, -4)}ie`) // dying -> die, lying -> lie
    pushUnique(candidates, `${word.slice(0, -3)}`) // studying -> study
  }
  if (word.length > 4 && word.endsWith("ing")) {
    const stem = word.slice(0, -3)
    if (stem.length >= 3 && DOUBLE_CONSONANT_RE.test(stem)) {
      pushUnique(candidates, stem.slice(0, -1)) // running -> run, stopping -> stop
    }
    if (prefersSilentE(stem)) {
      pushUnique(candidates, `${stem}e`) // making -> make, perceiving -> perceive
      pushUnique(candidates, stem)
    } else {
      pushUnique(candidates, stem) // walking -> walk, testing -> test
      pushUnique(candidates, `${stem}e`)
    }
  }

  // Comparative / superlative (-ier, -iest, -er, -est)
  if (word.length > 4 && word.endsWith("ier")) {
    pushUnique(candidates, `${word.slice(0, -3)}y`) // easier -> easy
  }
  if (word.length > 5 && word.endsWith("iest")) {
    pushUnique(candidates, `${word.slice(0, -4)}y`) // easiest -> easy
  }
  if (word.length > 3 && word.endsWith("er")) {
    const stem = word.slice(0, -2)
    if (stem.length >= 3 && DOUBLE_CONSONANT_RE.test(stem)) {
      pushUnique(candidates, stem.slice(0, -1)) // bigger -> big
    }
    if (prefersSilentE(stem)) {
      pushUnique(candidates, word.slice(0, -1)) // larger -> large, nicer -> nice
      pushUnique(candidates, stem)
    } else {
      pushUnique(candidates, stem) // faster -> fast, smaller -> small
      pushUnique(candidates, word.slice(0, -1))
    }
  }
  if (word.length > 4 && word.endsWith("est")) {
    const stem = word.slice(0, -3)
    if (stem.length >= 3 && DOUBLE_CONSONANT_RE.test(stem)) {
      pushUnique(candidates, stem.slice(0, -1)) // biggest -> big
    }
    if (prefersSilentE(stem)) {
      pushUnique(candidates, word.slice(0, -2)) // largest -> large, nicest -> nice
      pushUnique(candidates, stem)
    } else {
      pushUnique(candidates, stem) // fastest -> fast, smallest -> small
      pushUnique(candidates, word.slice(0, -2))
    }
  }

  return candidates
}

const ENGLISH_TOKEN_RE = /[A-Z0-9]+(?:['’][A-Z]+|-[A-Z0-9]+)*/gi

export const englishTokenizer: LanguageTokenizer = {
  lang: "en",

  normalize(input: string): string {
    return normalizeEnglishText(input)
  },

  tokenize(text: string): TokenSpan[] {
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
  },

  expandContractions(input: string): string[] {
    return expandEnglishContractions(input)
  },

  lemmatizeCandidates(word: string, lookupLemma?: LemmaLookupFn): string[] {
    const normalized = normalizeEnglishText(word)
    if (!normalized) return []

    const candidates: string[] = []

    // 1. Authoritative lookup table (e.g. ECDICT lemmas table)
    if (lookupLemma) {
      const fromTable = lookupLemma(normalized)
      if (fromTable) pushUnique(candidates, fromTable)
    }

    // 2. Multi-word phrasal verb/noun phrases (e.g. "ran out" -> "run out")
    if (normalized.includes(" ")) {
      const parts = normalized.split(" ").filter(Boolean)
      const first = parts[0]
      if (first && parts.length >= 2) {
        const tail = parts.slice(1).join(" ")
        const firstFromTable = lookupLemma?.(first)
        if (firstFromTable && firstFromTable !== first) {
          pushUnique(candidates, `${firstFromTable} ${tail}`)
        }
        for (const headCandidate of generateSingleWordRuleCandidates(first)) {
          pushUnique(candidates, `${headCandidate} ${tail}`)
        }
      }
      pushUnique(candidates, normalized)
      return candidates
    }

    // 3. Possessive-stripped table lookup (e.g. "flywheel's" -> "flywheel", "teachers'" -> "teacher")
    if (normalized.endsWith("'s")) {
      const stripped = normalized.slice(0, -2)
      if (stripped) {
        if (lookupLemma) {
          const fromTable = lookupLemma(stripped)
          if (fromTable) pushUnique(candidates, fromTable)
        }
        pushUnique(candidates, stripped)
      }
    } else if (normalized.endsWith("s'")) {
      const stripped = normalized.slice(0, -1)
      if (stripped) {
        if (lookupLemma) {
          const fromTable = lookupLemma(stripped)
          if (fromTable) pushUnique(candidates, fromTable)
        }
        for (const nested of generateSingleWordRuleCandidates(stripped)) {
          if (lookupLemma) {
            const chained = lookupLemma(nested)
            if (chained) pushUnique(candidates, chained)
          }
          pushUnique(candidates, nested)
        }
        pushUnique(candidates, stripped)
      }
    }

    // 4. Irregular + morphological suffix fallback
    for (const candidate of generateSingleWordRuleCandidates(normalized)) {
      if (lookupLemma) {
        const chained = lookupLemma(candidate)
        if (chained) pushUnique(candidates, chained)
      }
      pushUnique(candidates, candidate)
    }

    // 5. Base normalized token as final fallback
    pushUnique(candidates, normalized)
    return candidates
  },

  lemmatize(word: string, lookupLemma?: LemmaLookupFn): string {
    const candidates = this.lemmatizeCandidates(word, lookupLemma)
    return candidates[0] ?? normalizeEnglishText(word)
  },
}

/**
 * Factory for future CJK / Unicode language tokenizers (e.g. `ja`, `ko`) using
 * `Intl.Segmenter` when available, with an optional language-specific dictionary-form hook.
 */
export function createIntlSegmenterTokenizer(
  lang: string,
  options?: {
    lemmatizeHook?: (word: string, lookupLemma?: LemmaLookupFn) => string[]
  },
): LanguageTokenizer {
  const normalizedLang = normalizeLanguageCode(lang)
  const SegmenterCtor =
    typeof Intl !== "undefined" && "Segmenter" in Intl ? Intl.Segmenter : undefined
  const segmenter = SegmenterCtor
    ? new SegmenterCtor(normalizedLang, { granularity: "word" })
    : null

  return {
    lang: normalizedLang,

    normalize(input: string): string {
      return input
        .replaceAll(/[\u200B-\u200D\uFEFF]/g, "")
        .trim()
        .replaceAll(/\s+/g, " ")
        .toLowerCase()
    },

    tokenize(text: string): TokenSpan[] {
      const tokens: TokenSpan[] = []
      if (!text) return tokens

      if (segmenter) {
        for (const segment of segmenter.segment(text)) {
          if (!segment.isWordLike) continue
          const normalized = this.normalize(segment.segment)
          if (!normalized) continue
          tokens.push({
            text: segment.segment,
            normalized,
            start: segment.index,
            end: segment.index + segment.segment.length,
          })
        }
        return tokens
      }

      const fallbackRe = /[\p{L}\p{N}]+/gu
      let match: RegExpExecArray | null
      while ((match = fallbackRe.exec(text)) !== null) {
        const raw = match[0]
        tokens.push({
          text: raw,
          normalized: raw.toLowerCase(),
          start: match.index,
          end: match.index + raw.length,
        })
      }
      return tokens
    },

    expandContractions(input: string): string[] {
      const normalized = this.normalize(input)
      return normalized ? [normalized] : []
    },

    lemmatizeCandidates(word: string, lookupLemma?: LemmaLookupFn): string[] {
      const normalized = this.normalize(word)
      if (!normalized) return []
      const candidates: string[] = []
      if (lookupLemma) {
        const fromTable = lookupLemma(normalized)
        if (fromTable) pushUnique(candidates, fromTable)
      }
      if (options?.lemmatizeHook) {
        for (const c of options.lemmatizeHook(normalized, lookupLemma)) {
          pushUnique(candidates, c)
        }
      }
      pushUnique(candidates, normalized)
      return candidates
    },

    lemmatize(word: string, lookupLemma?: LemmaLookupFn): string {
      return this.lemmatizeCandidates(word, lookupLemma)[0] ?? this.normalize(word)
    },
  }
}

const tokenizerRegistry = new Map<string, LanguageTokenizer>([["en", englishTokenizer]])

export function registerLanguageTokenizer(tokenizer: LanguageTokenizer): void {
  const key = normalizeLanguageCode(tokenizer.lang)
  tokenizerRegistry.set(key, tokenizer)
}

export function unregisterLanguageTokenizer(lang: string): boolean {
  const key = normalizeLanguageCode(lang)
  if (key === "en") return false
  return tokenizerRegistry.delete(key)
}

export function listRegisteredTokenizerLangs(): string[] {
  return [...tokenizerRegistry.keys()].sort()
}

export function getLanguageTokenizer(lang: string): LanguageTokenizer {
  const key = normalizeLanguageCode(lang)
  const registered = tokenizerRegistry.get(key)
  if (registered) return registered
  return createIntlSegmenterTokenizer(key)
}
