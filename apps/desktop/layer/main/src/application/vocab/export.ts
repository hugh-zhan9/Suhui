export interface VocabExportContext {
  sentence: string
  translation?: string | null
  sourceTitle?: string | null
  sourceUrl?: string | null
  source?: string | null
  createdAt?: number | null
}

export interface VocabExportItem {
  term: string
  lemma?: string | null
  lang: string
  phonetic?: string | null
  pos?: string | null
  dictSummary?: string | null
  aiNote?: string | null
  status?: "new" | "learning" | "mastered" | string
  contexts?: readonly VocabExportContext[]
  tags?: readonly string[]
}

export interface AnkiTsvExportOptions {
  includeHeader?: boolean
}

export interface MarkdownExportOptions {
  title?: string
  groupBy?: "lang" | "status" | "none"
  exportedAt?: Date
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

/**
 * Sanitize arbitrary multi-line text into a single-line HTML-safe Anki TSV cell:
 * - Escapes HTML entities (`&`, `<`, `>`, `"`, `'`) so quotes and angle brackets
 *   cannot break Anki's TSV parser or inject raw HTML.
 * - Replaces tabs with spaces and line breaks with `<br>`.
 */
function formatAnkiHtmlCell(value: string | null | undefined): string {
  if (!value) return ""
  return escapeHtml(value)
    .replaceAll(/\t+/g, " ")
    .replaceAll(/\r\n|\r|\n/g, "<br>")
    .trim()
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function highlightTermInHtmlSentence(sentence: string, term: string): string {
  const escapedSentence = formatAnkiHtmlCell(sentence)
  const trimmedTerm = term.trim()
  if (!trimmedTerm) return escapedSentence
  const escapedTerm = escapeHtml(trimmedTerm).replaceAll(/\t+/g, " ")
  if (!escapedTerm) return escapedSentence

  // Highlight case-insensitively on word boundaries for ASCII terms, or exact substring otherwise
  const isAsciiWord = /^[a-z0-9][a-z0-9' -]*[a-z0-9]$/i.test(trimmedTerm)
  const pattern = isAsciiWord
    ? new RegExp(`\\b(${escapeRegExp(escapedTerm)})\\b`, "gi")
    : new RegExp(`(${escapeRegExp(escapedTerm)})`, "gi")

  return escapedSentence.replace(pattern, "<b>$1</b>")
}

function formatAnkiContexts(item: VocabExportItem): string {
  const contexts = item.contexts ?? []
  if (contexts.length === 0) return ""

  return contexts
    .map((ctx) => {
      const lines: string[] = []
      const highlighted = highlightTermInHtmlSentence(ctx.sentence, item.term)
      if (highlighted) lines.push(highlighted)
      const translated = formatAnkiHtmlCell(ctx.translation)
      if (translated) lines.push(`<i>${translated}</i>`)
      const sourceLabel = formatAnkiHtmlCell(ctx.sourceTitle || ctx.sourceUrl || "")
      if (sourceLabel) lines.push(`— ${sourceLabel}`)
      return lines.join("<br>")
    })
    .filter(Boolean)
    .join("<br><br>")
}

function formatAnkiSources(item: VocabExportItem): string {
  const contexts = item.contexts ?? []
  const seen = new Set<string>()
  const lines: string[] = []

  for (const ctx of contexts) {
    const title = formatAnkiHtmlCell(ctx.sourceTitle)
    const url = formatAnkiHtmlCell(ctx.sourceUrl)
    const label = title && url ? `${title} (${url})` : title || url
    if (!label || seen.has(label)) continue
    seen.add(label)
    lines.push(label)
  }

  return lines.join("<br>")
}

function sanitizeAnkiTag(tag: string): string {
  return tag
    .trim()
    .replaceAll(/\s+/g, "_")
    .replaceAll(/[^\p{L}\p{N}_:-]/gu, "")
}

function formatAnkiTags(item: VocabExportItem): string {
  const tags = new Set<string>(["suhui"])
  const langTag = sanitizeAnkiTag(item.lang.toLowerCase())
  if (langTag) tags.add(`lang::${langTag}`)
  if (item.status) {
    const statusTag = sanitizeAnkiTag(item.status.toLowerCase())
    if (statusTag) tags.add(`status::${statusTag}`)
  }
  for (const custom of item.tags ?? []) {
    const cleaned = sanitizeAnkiTag(custom)
    if (cleaned) tags.add(cleaned)
  }
  return [...tags].join(" ")
}

/**
 * Export vocabulary items to Anki-importable TSV (`#separator:tab`, `#html:true`).
 * Columns (7): Term | Phonetic | Meaning | Contexts | AI Note | Sources | Tags
 */
export function exportVocabToAnkiTsv(
  items: readonly VocabExportItem[],
  options: AnkiTsvExportOptions = {},
): string {
  const includeHeader = options.includeHeader ?? true
  const lines: string[] = []

  if (includeHeader) {
    lines.push(
      "#separator:tab",
      "#html:true",
      "#columns:Term\tPhonetic\tMeaning\tContexts\tAI Note\tSources\tTags",
      "#tags column:7",
    )
  }

  for (const item of items) {
    const phoneticText = item.phonetic?.trim()
      ? item.phonetic.trim().startsWith("/")
        ? item.phonetic.trim()
        : `/${item.phonetic.trim()}/`
      : ""

    const cells = [
      formatAnkiHtmlCell(item.term),
      formatAnkiHtmlCell(phoneticText),
      formatAnkiHtmlCell(item.dictSummary),
      formatAnkiContexts(item),
      formatAnkiHtmlCell(item.aiNote),
      formatAnkiSources(item),
      formatAnkiTags(item),
    ].map((cell) => cell.replaceAll(/[\t\r\n]+/g, " "))

    lines.push(cells.join("\t"))
  }

  return `${lines.join("\n")}\n`
}

function escapeMarkdownInline(text: string): string {
  return text.replaceAll(/([\\[\]`])/g, "\\$1").replaceAll(/\r\n|\r|\n/g, " ")
}

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false
  try {
    const parsed = new URL(url.trim())
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function formatBlockquote(text: string): string {
  return text
    .trim()
    .split(/\r\n|\r|\n/)
    .map((line) => `> ${line}`)
    .join("\n")
}

function renderMarkdownItem(item: VocabExportItem): string {
  const lines: string[] = []
  const headingParts = [`### ${escapeMarkdownInline(item.term.trim())}`]
  if (item.phonetic?.trim()) {
    const ph = item.phonetic.trim()
    headingParts.push(ph.startsWith("/") ? `\`${ph}\`` : `\`/${ph}/\``)
  }
  lines.push(headingParts.join(" "))

  const metaParts: string[] = []
  if (item.lemma && item.lemma.toLowerCase() !== item.term.trim().toLowerCase()) {
    metaParts.push(`Lemma: \`${escapeMarkdownInline(item.lemma)}\``)
  }
  if (item.pos?.trim()) metaParts.push(`POS: ${escapeMarkdownInline(item.pos.trim())}`)
  if (item.lang.trim()) metaParts.push(`Lang: \`${escapeMarkdownInline(item.lang.trim())}\``)
  if (item.status?.trim()) metaParts.push(`Status: \`${escapeMarkdownInline(item.status.trim())}\``)
  if (metaParts.length > 0) {
    lines.push("", metaParts.join(" · "))
  }

  if (item.dictSummary?.trim()) {
    lines.push("", "**Dictionary**", "", item.dictSummary.trim())
  }

  const contexts = item.contexts ?? []
  if (contexts.length > 0) {
    lines.push("", "**Contexts**")
    // Group contexts by source key so multiple quotes from the same article/thread stay grouped
    const groupedBySource = new Map<
      string,
      { label: string; url: string | null; items: VocabExportContext[] }
    >()

    for (const ctx of contexts) {
      const title = ctx.sourceTitle?.trim() || ""
      const url = isSafeHttpUrl(ctx.sourceUrl) ? ctx.sourceUrl.trim() : null
      const sourceKey = `${title}|${url ?? ""}`
      const existing = groupedBySource.get(sourceKey)
      if (existing) {
        existing.items.push(ctx)
      } else {
        groupedBySource.set(sourceKey, {
          label: title || url || "Saved Context",
          url,
          items: [ctx],
        })
      }
    }

    for (const group of groupedBySource.values()) {
      const sourceHeading = group.url
        ? `- Source: [${escapeMarkdownInline(group.label)}](<${group.url}>)`
        : `- Source: ${escapeMarkdownInline(group.label)}`
      lines.push("", sourceHeading)
      for (const ctx of group.items) {
        if (ctx.sentence.trim()) {
          lines.push("", formatBlockquote(ctx.sentence))
        }
        if (ctx.translation?.trim()) {
          lines.push(`> *${ctx.translation.trim().replaceAll(/\r\n|\r|\n/g, " ")}*`)
        }
      }
    }
  }

  if (item.aiNote?.trim()) {
    lines.push("", "**AI Note**", "", item.aiNote.trim())
  }

  return lines.join("\n")
}

/**
 * Export vocabulary items to clean, grouped Markdown with sourced context sentences and AI notes.
 */
export function exportVocabToMarkdown(
  items: readonly VocabExportItem[],
  options: MarkdownExportOptions = {},
): string {
  const title = options.title?.trim() || "Suhui Vocabulary Notebook"
  const groupBy = options.groupBy ?? "lang"
  const lines: string[] = [`# ${title}`, ""]

  const summaryParts = [`Total entries: ${items.length}`]
  if (options.exportedAt) {
    summaryParts.push(`Exported: ${options.exportedAt.toISOString()}`)
  }
  lines.push(summaryParts.join(" · "))

  if (items.length === 0) {
    lines.push("", "_No vocabulary entries._")
    return `${lines.join("\n")}\n`
  }

  if (groupBy === "none") {
    for (const item of items) {
      lines.push("", renderMarkdownItem(item))
    }
    return `${lines.join("\n")}\n`
  }

  const groups = new Map<string, VocabExportItem[]>()
  for (const item of items) {
    const key =
      groupBy === "status"
        ? item.status?.trim().toLowerCase() || "new"
        : item.lang?.trim().toLowerCase() || "unknown"
    const bucket = groups.get(key)
    if (bucket) bucket.push(item)
    else groups.set(key, [item])
  }

  for (const [groupKey, groupItems] of groups) {
    const heading = groupBy === "status" ? `## Status: ${groupKey}` : `## Language: ${groupKey}`
    lines.push("", heading)
    for (const item of groupItems) {
      lines.push("", renderMarkdownItem(item))
    }
  }

  return `${lines.join("\n")}\n`
}
