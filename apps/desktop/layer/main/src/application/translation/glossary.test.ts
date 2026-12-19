import { beforeEach, describe, expect, it, vi } from "vitest"

const { stored } = vi.hoisted(() => ({
  stored: new Map<string, unknown>(),
}))

vi.mock("~/lib/store", () => ({
  store: {
    get: (key: string) => stored.get(key),
    set: (key: string, value: unknown) => stored.set(key, value),
    delete: (key: string) => stored.delete(key),
  },
}))

import { DEFAULT_TRANSLATION_GLOSSARY_PRESETS } from "@suhui/shared/translation"

import {
  deleteGlossaryEntry,
  getGlossaryEntries,
  getGlossaryState,
  matchesGlossaryTerm,
  resetBuiltInGlossary,
  selectGlossaryForTexts,
  TranslationInputError,
  upsertGlossaryEntry,
} from "./glossary"

describe("translation glossary store", () => {
  beforeEach(() => {
    stored.clear()
  })

  it("initializes built-in presets once and never resurrects deleted presets", () => {
    const initial = getGlossaryState()
    expect(initial.entries).toHaveLength(DEFAULT_TRANSLATION_GLOSSARY_PRESETS.length)
    expect(initial.entries[0]).toMatchObject({
      id: DEFAULT_TRANSLATION_GLOSSARY_PRESETS[0]!.id,
      source: DEFAULT_TRANSLATION_GLOSSARY_PRESETS[0]!.source,
      target: DEFAULT_TRANSLATION_GLOSSARY_PRESETS[0]!.target,
      scope: "global",
      enabled: true,
      builtIn: true,
    })

    for (const entry of initial.entries) {
      deleteGlossaryEntry(entry.id)
    }

    const afterDeletingAll = getGlossaryState()
    expect(afterDeletingAll.entries).toEqual([])
    expect(getGlossaryEntries()).toEqual([])
    expect(stored.get("translationGlossary")).toEqual({ initialized: true, entries: [] })
  })

  it("upserts custom entries, updates built-in entries preserving builtIn, and deduplicates without id", () => {
    const first = getGlossaryState()
    const cookiePreset = first.entries.find((item) => item.id === "builtin:cookie")!

    const editedBuiltIn = upsertGlossaryEntry({
      id: cookiePreset.id,
      source: "cookie",
      target: "",
      contextHint: "浏览器技术语境",
      scope: "global",
      language: "zh-CN",
      enabled: false,
    })
    const updatedCookie = editedBuiltIn.entries.find((item) => item.id === "builtin:cookie")!
    expect(updatedCookie).toMatchObject({
      id: "builtin:cookie",
      target: "",
      contextHint: "浏览器技术语境",
      enabled: false,
      builtIn: true,
    })

    const added = upsertGlossaryEntry({
      source: "  Zero Copy ",
      target: "零拷贝",
      contextHint: "系统编程语境",
      scope: "category",
      scopeValue: "  Systems ",
      scopeLabel: "Systems",
      language: "zh-CN",
    })
    const created = added.entries.find((item) => item.source === "Zero Copy")!
    expect(created).toMatchObject({
      source: "Zero Copy",
      target: "零拷贝",
      scope: "category",
      scopeValue: "Systems",
      scopeLabel: "Systems",
      language: "zh-CN",
      enabled: true,
    })
    expect(created.builtIn).toBeUndefined()

    // Upserting without id with equivalent normalized (source, scope, scopeValue, language) updates in place.
    const updated = upsertGlossaryEntry({
      source: "zero  copy",
      target: "零复制",
      scope: "category",
      scopeValue: "systems",
      language: "zh-CN",
    })
    const matching = updated.entries.filter((item) => item.source.toLowerCase().includes("zero"))
    expect(matching).toHaveLength(1)
    expect(matching[0]!.id).toBe(created.id)
    expect(matching[0]!.target).toBe("零复制")
  })

  it("restores all built-in presets while preserving custom entries", () => {
    getGlossaryState()
    deleteGlossaryEntry("builtin:cookie")
    upsertGlossaryEntry({
      id: "builtin:token",
      source: "token",
      target: "自定义词元",
      scope: "global",
      language: "zh-CN",
    })
    const customAdded = upsertGlossaryEntry({
      source: "quorum",
      target: "法定人数",
      scope: "feed",
      scopeValue: "feed-1",
      language: "zh-CN",
    })
    const customId = customAdded.entries.find((item) => item.source === "quorum")!.id

    const reset = resetBuiltInGlossary()
    expect(reset.entries.find((item) => item.id === "builtin:cookie")).toMatchObject({
      target: "Cookie",
      builtIn: true,
      enabled: true,
    })
    expect(reset.entries.find((item) => item.id === "builtin:token")).toMatchObject({
      target: "Token",
      builtIn: true,
    })
    expect(reset.entries.find((item) => item.id === customId)).toMatchObject({
      source: "quorum",
      target: "法定人数",
      scope: "feed",
      scopeValue: "feed-1",
    })
  })

  it("rejects invalid glossary inputs with TranslationInputError", () => {
    const invalidInputs = [
      null,
      { source: "   ", target: "x", scope: "global" },
      { source: "a".repeat(121), target: "x", scope: "global" },
      { source: "ok", target: "b".repeat(201), scope: "global" },
      { source: "ok", target: "x", contextHint: "c".repeat(301), scope: "global" },
      { source: "ok", target: "x", scope: "unknown" },
      { source: "ok", target: "x", scope: "category" },
      { source: "ok", target: "x", scope: "feed", scopeValue: "   " },
      { source: "ok", target: "x", scope: "global", language: "de" },
      { source: "ok", target: "x", scope: "global", enabled: "yes" },
    ]
    for (const input of invalidInputs) {
      expect(() => upsertGlossaryEntry(input as never)).toThrow(TranslationInputError)
    }
    expect(() => deleteGlossaryEntry("  ")).toThrow(TranslationInputError)
  })
})

describe("glossary term matching and selection", () => {
  it("matches ASCII terms with safe word boundaries, plurals, and space/hyphen inflections", () => {
    expect(matchesGlossaryTerm("Browser sends a cookie header.", "cookie")).toBe(true)
    expect(matchesGlossaryTerm("Clear your Cookies before signing in.", "cookie")).toBe(true)
    expect(matchesGlossaryTerm("Read the cookie value.", "cookies")).toBe(true)
    expect(matchesGlossaryTerm("My favorite cookbook recipe.", "cookie")).toBe(false)
    expect(matchesGlossaryTerm("This is uncookied dough.", "cookie")).toBe(false)

    expect(matchesGlossaryTerm("Configure HTTP proxies in settings.", "proxy")).toBe(true)
    expect(matchesGlossaryTerm("Set a reverse proxy.", "proxies")).toBe(true)
    expect(matchesGlossaryTerm("Define two CSS classes.", "class")).toBe(true)
    expect(matchesGlossaryTerm("Define a base class.", "classes")).toBe(true)
    expect(matchesGlossaryTerm("A classic architecture.", "class")).toBe(false)

    expect(matchesGlossaryTerm("API rate-limit exceeded", "rate limit")).toBe(true)
    expect(matchesGlossaryTerm("Strict rate limits apply", "rate limit")).toBe(true)
    expect(matchesGlossaryTerm("Enable rate-limiting middleware", "rate limit")).toBe(true)
    expect(matchesGlossaryTerm("Requests were rate limited", "rate limit")).toBe(true)
    expect(matchesGlossaryTerm("A pirate limit does not match", "rate limit")).toBe(false)

    expect(matchesGlossaryTerm("Trigger a webhook event", "hook")).toBe(false)
    expect(matchesGlossaryTerm("Register a React hook", "hook")).toBe(true)
  })

  it("matches CJK and non-Latin terms by case-insensitive substring", () => {
    expect(matchesGlossaryTerm("这是一篇关于提示词工程的文章", "提示词")).toBe(true)
    expect(matchesGlossaryTerm("学习 react 组件的最佳实践", "React 组件")).toBe(true)
    expect(matchesGlossaryTerm("完全不相关的内容", "提示词")).toBe(false)
  })

  it("handles pathological long repetitive inputs quickly without ReDoS", () => {
    const huge = `${"rate ".repeat(5_000)}x`
    const started = performance.now()
    expect(matchesGlossaryTerm(huge, "rate limit")).toBe(false)
    expect(performance.now() - started).toBeLessThan(100)
  })

  it("selects enabled language/scope matches with feed > category > global precedence and caps results", () => {
    const entries = [
      {
        id: "g1",
        source: "cookie",
        target: "Cookie(global)",
        contextHint: "tech",
        scope: "global" as const,
        language: "zh-CN" as const,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "c1",
        source: "cookie",
        target: "Cookie(category)",
        contextHint: "browser category",
        scope: "category" as const,
        scopeValue: "Engineering",
        language: "zh-CN" as const,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "f1",
        source: "cookie",
        target: "",
        scope: "feed" as const,
        scopeValue: "feed-42",
        language: "all" as const,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "disabled",
        source: "token",
        target: "Token",
        scope: "global" as const,
        language: "zh-CN" as const,
        enabled: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "other-lang",
        source: "prompt",
        target: "プロンプト",
        scope: "global" as const,
        language: "ja" as const,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "cat-other",
        source: "agent",
        target: "智能体",
        scope: "category" as const,
        scopeValue: "Cooking",
        language: "zh-CN" as const,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "g2",
        source: "pipeline",
        target: "流水线",
        contextHint: "CI/CD",
        scope: "global" as const,
        language: "zh-CN" as const,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]

    // Feed scope wins over category and global; empty target keeps original source; contextHint omitted when empty.
    expect(
      selectGlossaryForTexts(
        entries,
        ["The cookies and tokens flow through the prompt agent pipeline."],
        {
          language: "zh-CN",
          category: " engineering ",
          feedId: "feed-42",
        },
      ),
    ).toEqual([
      { source: "cookie", target: "cookie" },
      { source: "pipeline", target: "流水线", when: "CI/CD" },
    ])

    // Without feedId, category wins over global (case-insensitive trimmed).
    expect(
      selectGlossaryForTexts(entries, ["Check cookies and pipelines."], {
        language: "zh-CN",
        category: "ENGINEERING",
      }),
    ).toEqual([
      { source: "cookie", target: "Cookie(category)", when: "browser category" },
      { source: "pipeline", target: "流水线", when: "CI/CD" },
    ])

    // Respects maxEntries cap, prioritizing narrower scope.
    expect(
      selectGlossaryForTexts(entries, ["Check cookies and pipelines."], {
        language: "zh-CN",
        category: "engineering",
        maxEntries: 1,
      }),
    ).toEqual([{ source: "cookie", target: "Cookie(category)", when: "browser category" }])
  })
})
