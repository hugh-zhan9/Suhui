import { randomUUID } from "node:crypto"

import type { SupportedActionLanguage } from "@suhui/shared/language"
import type {
  TranslationGlossaryEntry,
  TranslationGlossaryInput,
  TranslationGlossaryScope,
  TranslationGlossaryState,
} from "@suhui/shared/translation"
import { DEFAULT_TRANSLATION_GLOSSARY_PRESETS } from "@suhui/shared/translation"

import { store } from "~/lib/store"
import type { StoredTranslationGlossary } from "~/runtime/types"

export class TranslationInputError extends Error {
  readonly statusCode = 400
  readonly code = "INVALID_TRANSLATION_PAYLOAD"
}

export interface TranslationGlossaryPromptItem {
  source: string
  target: string
  when?: string
}

const SUPPORTED_LANGUAGES = new Set<string>(["en", "ja", "zh-CN", "zh-TW", "fr-FR"])
const SUPPORTED_SCOPES = new Set<string>(["global", "category", "feed"])

const MAX_SOURCE_LENGTH = 120
const MAX_TARGET_LENGTH = 200
const MAX_CONTEXT_HINT_LENGTH = 300
const DEFAULT_MAX_GLOSSARY_ENTRIES = 20
const MAX_REGEX_CACHE_SIZE = 256

const SCOPE_PRIORITY: Record<TranslationGlossaryScope, number> = {
  global: 1,
  category: 2,
  feed: 3,
}

const matcherRegexCache = new Map<string, RegExp>()

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const normalizeGlossaryTerm = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase()

const compareScopeValue = (
  scope: TranslationGlossaryScope,
  left?: string,
  right?: string,
): boolean => {
  if (scope === "global") return true
  if (scope === "category") {
    return (left ?? "").trim().toLowerCase() === (right ?? "").trim().toLowerCase()
  }
  return (left ?? "").trim() === (right ?? "").trim()
}

const buildEnglishInflectionForms = (word: string): string[] => {
  const lower = word.toLowerCase()
  if (!/^[a-z]{2,}$/.test(lower)) return [lower]

  const forms = new Set<string>([lower])

  if (lower.length === 2) {
    forms.add(`${lower}s`)
    return [...forms]
  }

  // Singular -> plural and common verb/participle inflections
  if (/[^aeiou]y$/.test(lower)) {
    const stem = lower.slice(0, -1)
    forms.add(`${stem}ies`)
    forms.add(`${stem}ied`)
    forms.add(`${lower}ing`)
  } else if (/(?:s|sh|ch|x|z)$/.test(lower)) {
    forms.add(`${lower}es`)
    forms.add(`${lower}ed`)
    forms.add(`${lower}ing`)
  } else if (lower.endsWith("e")) {
    forms.add(`${lower}s`)
    if (
      !lower.endsWith("ee") &&
      !lower.endsWith("ie") &&
      !lower.endsWith("ye") &&
      !lower.endsWith("oe")
    ) {
      forms.add(`${lower}d`)
      forms.add(`${lower.slice(0, -1)}ing`)
    } else if (lower.endsWith("ee")) {
      forms.add(`${lower}d`)
      forms.add(`${lower}ing`)
    }
  } else {
    forms.add(`${lower}s`)
    forms.add(`${lower}ed`)
    forms.add(`${lower}ing`)
    const cvcMatch = /[^aeiou][aeiou]([bdfglmnprtz])$/.exec(lower)
    if (cvcMatch) {
      const doubled = `${lower}${cvcMatch[1]}`
      forms.add(`${doubled}ed`)
      forms.add(`${doubled}ing`)
    }
  }

  // Plural -> singular so plural glossary keys also match singular occurrences
  if (lower.endsWith("ies") && lower.length >= 4) {
    forms.add(`${lower.slice(0, -3)}y`)
    forms.add(lower.slice(0, -1))
  } else if (/(?:s|sh|ch|x|z)es$/.test(lower) && lower.length >= 4) {
    forms.add(lower.slice(0, -2))
    forms.add(lower.slice(0, -1))
  } else if (
    lower.endsWith("s") &&
    lower.length >= 4 &&
    !lower.endsWith("ss") &&
    !lower.endsWith("us") &&
    !lower.endsWith("is") &&
    lower !== "news"
  ) {
    forms.add(lower.slice(0, -1))
  }

  return [...forms]
}

const getAsciiTermRegex = (normalizedKey: string, trimmedSource: string): RegExp => {
  const cached = matcherRegexCache.get(normalizedKey)
  if (cached) return cached

  const tokens = trimmedSource.split(/[\s-]+/).filter(Boolean)
  const prefixPatterns = tokens.slice(0, -1).map(escapeRegExp)
  const lastToken = tokens.at(-1)!
  const lastPattern = /^[A-Za-z]{2,}$/.test(lastToken)
    ? `(?:${buildEnglishInflectionForms(lastToken).map(escapeRegExp).join("|")})`
    : escapeRegExp(lastToken)

  const pattern = `(?<![A-Za-z0-9_])${[...prefixPatterns, lastPattern].join("[\\s-]+")}(?![A-Za-z0-9_])`
  const regex = new RegExp(pattern, "i")

  if (matcherRegexCache.size >= MAX_REGEX_CACHE_SIZE) {
    const oldest = matcherRegexCache.keys().next().value
    if (oldest !== undefined) matcherRegexCache.delete(oldest)
  }
  matcherRegexCache.set(normalizedKey, regex)
  return regex
}

export const matchesGlossaryTerm = (text: string, source: string): boolean => {
  const trimmedSource = source.trim()
  if (!trimmedSource || !text) return false

  const isAsciiTerm = /^[A-Za-z0-9]/.test(trimmedSource) && /[A-Za-z0-9]$/.test(trimmedSource)
  if (!isAsciiTerm) {
    return text.toLowerCase().includes(trimmedSource.toLowerCase())
  }

  const key = trimmedSource.replace(/[\s-]+/g, " ").toLowerCase()
  return getAsciiTermRegex(key, trimmedSource).test(text)
}

const buildBuiltInEntries = (now: string): TranslationGlossaryEntry[] =>
  DEFAULT_TRANSLATION_GLOSSARY_PRESETS.map((preset) => ({
    id: preset.id,
    source: preset.source,
    target: preset.target,
    contextHint: preset.contextHint,
    scope: "global",
    language: preset.language,
    enabled: true,
    builtIn: true,
    updatedAt: now,
  }))

const readOrInitGlossary = (): StoredTranslationGlossary => {
  const stored = store.get("translationGlossary")
  if (stored?.initialized === true) {
    return {
      initialized: true,
      entries: Array.isArray(stored.entries) ? stored.entries.map((entry) => ({ ...entry })) : [],
    }
  }
  const initialized: StoredTranslationGlossary = {
    initialized: true,
    entries: buildBuiltInEntries(new Date().toISOString()),
  }
  store.set("translationGlossary", initialized)
  return {
    initialized: true,
    entries: initialized.entries.map((entry) => ({ ...entry })),
  }
}

const saveGlossaryEntries = (entries: TranslationGlossaryEntry[]): TranslationGlossaryState => {
  const next = entries.map((entry) => ({ ...entry }))
  store.set("translationGlossary", { initialized: true, entries: next })
  return { entries: next.map((entry) => ({ ...entry })) }
}

export const getGlossaryEntries = (): TranslationGlossaryEntry[] => readOrInitGlossary().entries

export const getGlossaryState = (): TranslationGlossaryState => ({
  entries: getGlossaryEntries(),
})

export const upsertGlossaryEntry = (input: TranslationGlossaryInput) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TranslationInputError("术语表条目参数无效")
  }
  if (input.id !== undefined && typeof input.id !== "string") {
    throw new TranslationInputError("术语 ID 格式无效")
  }
  if (typeof input.source !== "string") {
    throw new TranslationInputError("术语原文不能为空")
  }
  const source = input.source.trim()
  if (!source) {
    throw new TranslationInputError("术语原文不能为空")
  }
  if (source.length > MAX_SOURCE_LENGTH) {
    throw new TranslationInputError(`术语原文不能超过 ${MAX_SOURCE_LENGTH} 个字符`)
  }
  if (typeof input.target !== "string") {
    throw new TranslationInputError("术语译文格式无效")
  }
  const target = input.target.trim()
  if (target.length > MAX_TARGET_LENGTH) {
    throw new TranslationInputError(`术语译文不能超过 ${MAX_TARGET_LENGTH} 个字符`)
  }
  if (input.contextHint !== undefined && typeof input.contextHint !== "string") {
    throw new TranslationInputError("适用语境说明格式无效")
  }
  const contextHint = input.contextHint?.trim() || undefined
  if (contextHint && contextHint.length > MAX_CONTEXT_HINT_LENGTH) {
    throw new TranslationInputError(`适用语境说明不能超过 ${MAX_CONTEXT_HINT_LENGTH} 个字符`)
  }
  if (typeof input.scope !== "string" || !SUPPORTED_SCOPES.has(input.scope)) {
    throw new TranslationInputError("不支持的术语作用域")
  }
  const scope = input.scope as TranslationGlossaryScope

  let scopeValue: string | undefined
  let scopeLabel: string | undefined
  if (scope !== "global") {
    if (typeof input.scopeValue !== "string" || !input.scopeValue.trim()) {
      throw new TranslationInputError("分类或订阅源作用域必须指定目标值")
    }
    scopeValue = input.scopeValue.trim()
    if (input.scopeLabel !== undefined && typeof input.scopeLabel !== "string") {
      throw new TranslationInputError("作用域显示名称格式无效")
    }
    scopeLabel = input.scopeLabel?.trim() || undefined
  }

  const rawLanguage = input.language ?? "zh-CN"
  if (
    typeof rawLanguage !== "string" ||
    (rawLanguage !== "all" && !SUPPORTED_LANGUAGES.has(rawLanguage))
  ) {
    throw new TranslationInputError("不支持的术语目标语言")
  }
  const language = rawLanguage as SupportedActionLanguage | "all"

  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new TranslationInputError("术语启用状态必须为布尔值")
  }

  const entries = getGlossaryEntries()
  const requestedId = input.id?.trim() || undefined
  const normalizedSource = normalizeGlossaryTerm(source)

  let existingIndex = -1
  if (requestedId) {
    existingIndex = entries.findIndex((entry) => entry.id === requestedId)
  } else {
    existingIndex = entries.findIndex(
      (entry) =>
        normalizeGlossaryTerm(entry.source) === normalizedSource &&
        entry.scope === scope &&
        compareScopeValue(scope, entry.scopeValue, scopeValue) &&
        entry.language === language,
    )
  }

  const existing = existingIndex >= 0 ? entries[existingIndex] : undefined
  const now = new Date().toISOString()
  const nextEntry: TranslationGlossaryEntry = {
    id: existing ? existing.id : randomUUID(),
    source,
    target,
    ...(contextHint ? { contextHint } : {}),
    scope,
    ...(scopeValue ? { scopeValue } : {}),
    ...(scopeLabel ? { scopeLabel } : {}),
    language,
    enabled: input.enabled ?? existing?.enabled ?? true,
    ...(existing?.builtIn ? { builtIn: true } : {}),
    updatedAt: now,
  }

  if (existingIndex >= 0) {
    entries[existingIndex] = nextEntry
  } else {
    entries.push(nextEntry)
  }

  return { ...saveGlossaryEntries(entries), upsert: nextEntry }
}

export const deleteGlossaryEntry = (id: string): TranslationGlossaryState => {
  if (typeof id !== "string" || !id.trim()) {
    throw new TranslationInputError("术语 ID 不能为空")
  }
  const trimmedId = id.trim()
  const entries = getGlossaryEntries().filter((entry) => entry.id !== trimmedId)
  return saveGlossaryEntries(entries)
}

export function resetGlossaryPresets(entries: TranslationGlossaryEntry[]) {
  const presetIds = new Set(DEFAULT_TRANSLATION_GLOSSARY_PRESETS.map((preset) => preset.id))
  const customEntries = entries.filter((entry) => !presetIds.has(entry.id))
  const restored = buildBuiltInEntries(new Date().toISOString())
  return [...restored, ...customEntries]
}

export const resetBuiltInGlossary = (): TranslationGlossaryState =>
  saveGlossaryEntries(resetGlossaryPresets(getGlossaryEntries()))

export interface SelectGlossaryOptions {
  language: SupportedActionLanguage
  feedId?: string
  category?: string
  maxEntries?: number
}

const compareEntryPrecedence = (
  candidate: TranslationGlossaryEntry,
  incumbent: TranslationGlossaryEntry,
): number => {
  const scopeDiff = SCOPE_PRIORITY[candidate.scope] - SCOPE_PRIORITY[incumbent.scope]
  if (scopeDiff !== 0) return scopeDiff
  const langDiff = Number(candidate.language !== "all") - Number(incumbent.language !== "all")
  if (langDiff !== 0) return langDiff
  return candidate.updatedAt.localeCompare(incumbent.updatedAt)
}

export const selectGlossaryForTexts = (
  entries: readonly TranslationGlossaryEntry[],
  texts: readonly string[],
  options: SelectGlossaryOptions,
): TranslationGlossaryPromptItem[] => {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_GLOSSARY_ENTRIES
  if (entries.length === 0 || texts.length === 0 || maxEntries <= 0) return []

  const combined = texts.filter((item) => typeof item === "string" && item.length > 0).join("\n")
  if (!combined.trim()) return []

  const normalizedCategory = options.category?.trim().toLowerCase() ?? ""
  const normalizedFeedId = options.feedId?.trim() ?? ""

  const winners = new Map<string, TranslationGlossaryEntry>()
  for (const entry of entries) {
    if (!entry.enabled) continue
    if (entry.language !== "all" && entry.language !== options.language) continue

    if (entry.scope === "category") {
      if (!normalizedCategory || entry.scopeValue?.trim().toLowerCase() !== normalizedCategory) {
        continue
      }
    } else if (entry.scope === "feed") {
      if (!normalizedFeedId || entry.scopeValue?.trim() !== normalizedFeedId) {
        continue
      }
    }

    if (!matchesGlossaryTerm(combined, entry.source)) continue

    const key = normalizeGlossaryTerm(entry.source)
    const incumbent = winners.get(key)
    if (!incumbent || compareEntryPrecedence(entry, incumbent) > 0) {
      winners.set(key, entry)
    }
  }

  return [...winners.values()]
    .sort((left, right) => compareEntryPrecedence(right, left))
    .slice(0, maxEntries)
    .map((entry) => ({
      source: entry.source.trim(),
      target: entry.target.trim() || entry.source.trim(),
      ...(entry.contextHint?.trim() ? { when: entry.contextHint.trim() } : {}),
    }))
}
