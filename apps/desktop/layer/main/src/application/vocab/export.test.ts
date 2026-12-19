import { describe, expect, it } from "vitest"

import type { VocabExportItem } from "./export"
import { exportVocabToAnkiTsv, exportVocabToMarkdown } from "./export"

const SAMPLE_ITEMS: VocabExportItem[] = [
  {
    term: "flywheel",
    lemma: "flywheel",
    lang: "en",
    phonetic: "ˈflaɪwiːl",
    pos: "n.",
    dictSummary: "n. 飞轮；惯性轮\n比喻自增强循环",
    aiNote: "在商业语境下指正反馈飞轮。\n注意：a < b & c > d\twith tab",
    status: "learning",
    tags: ["tech blog", "startup"],
    contexts: [
      {
        sentence:
          'The product "flywheel" keeps spinning when <script>alert(1)</script> runs.\tFast!',
        translation: "产品飞轮会持续运转。",
        sourceTitle: "Scaling [AI] Products",
        sourceUrl: "https://example.com/posts/flywheel",
      },
      {
        sentence: "Building a data flywheel takes patience.",
        sourceTitle: "Scaling [AI] Products",
        sourceUrl: "https://example.com/posts/flywheel",
      },
    ],
  },
  {
    term: "cook",
    lemma: "cook",
    lang: "en",
    phonetic: "/kʊk/",
    dictSummary: "v. 烹饪；（俚语）大展身手",
    aiNote: 'X 推文常见俚语 "let him cook"。',
    status: "new",
    contexts: [
      {
        sentence: "Let them cook, the v2 release looks wild.",
        sourceTitle: "X Thread @dev",
        sourceUrl: "javascript:alert(1)",
      },
    ],
  },
  {
    term: "納得",
    lemma: "納得",
    lang: "ja",
    phonetic: "なっとく",
    dictSummary: "理解，信服",
    status: "mastered",
    contexts: [
      {
        sentence: "その説明には納得した。",
        translation: "那个解释让我信服了。",
        sourceTitle: "Tech Blog JP",
      },
    ],
  },
]

describe("vocab exporters (Anki TSV & Markdown)", () => {
  it("exports valid 7-column Anki TSV with HTML escaping and <br> formatting", () => {
    const tsv = exportVocabToAnkiTsv(SAMPLE_ITEMS)
    const lines = tsv.trimEnd().split("\n")

    expect(lines[0]).toBe("#separator:tab")
    expect(lines[1]).toBe("#html:true")
    expect(lines[3]).toBe("#tags column:7")

    const dataRows = lines.filter((line) => !line.startsWith("#"))
    expect(dataRows).toHaveLength(3)

    for (const row of dataRows) {
      const columns = row.split("\t")
      expect(columns).toHaveLength(7)
      // No raw CR/LF inside any cell
      expect(row).not.toMatch(/[\r\n]/)
    }

    const flywheelCols = dataRows[0]!.split("\t")
    expect(flywheelCols[0]).toBe("flywheel")
    expect(flywheelCols[1]).toBe("/ˈflaɪwiːl/")
    expect(flywheelCols[2]).toBe("n. 飞轮；惯性轮<br>比喻自增强循环")

    // HTML injection neutralized, quotes escaped, target term bolded, contexts joined by <br><br>
    expect(flywheelCols[3]).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(flywheelCols[3]).toContain("&quot;<b>flywheel</b>&quot;")
    expect(flywheelCols[3]).toContain("<i>产品飞轮会持续运转。</i>")
    expect(flywheelCols[3]).toContain("<br><br>")
    expect(flywheelCols[3]).not.toContain("<script>")

    // Tabs and HTML entities inside AI note safely escaped
    expect(flywheelCols[4]).toContain("a &lt; b &amp; c &gt; d with tab")
    expect(flywheelCols[4]).toContain("<br>")

    // Deduplicated source column
    expect(flywheelCols[5]).toBe("Scaling [AI] Products (https://example.com/posts/flywheel)")

    // Tags sanitized (spaces -> underscore)
    expect(flywheelCols[6]).toContain("suhui")
    expect(flywheelCols[6]).toContain("lang::en")
    expect(flywheelCols[6]).toContain("status::learning")
    expect(flywheelCols[6]).toContain("tech_blog")
  })

  it("supports omitting Anki TSV header comments", () => {
    const tsv = exportVocabToAnkiTsv([SAMPLE_ITEMS[0]!], { includeHeader: false })
    expect(tsv.startsWith("flywheel\t")).toBe(true)
    expect(tsv.trimEnd().split("\n")).toHaveLength(1)
  })

  it("exports grouped Markdown with sourced sentences, safe links, and AI notes", () => {
    const md = exportVocabToMarkdown(SAMPLE_ITEMS, {
      title: "My Reading Notebook",
      groupBy: "lang",
      exportedAt: new Date("2026-12-19T00:00:00.000Z"),
    })

    expect(md).toContain("# My Reading Notebook")
    expect(md).toContain("Total entries: 3")
    expect(md).toContain("## Language: en")
    expect(md).toContain("## Language: ja")
    expect(md).toContain("### flywheel `/ˈflaɪwiːl/`")
    // Both sentences from the same article grouped under a single Source heading
    const sourceMatches = md.match(/https:\/\/example\.com\/posts\/flywheel/g) ?? []
    expect(sourceMatches).toHaveLength(1)
    expect(md).toContain("[Scaling \\[AI\\] Products](<https://example.com/posts/flywheel>)")
    expect(md).toContain("**AI Note**")
    // Unsafe javascript: URL is NOT rendered as a clickable link
    expect(md).not.toContain("javascript:alert(1)")
    expect(md).toContain("- Source: X Thread @dev")
  })

  it("supports status grouping and empty lists in Markdown export", () => {
    const byStatus = exportVocabToMarkdown(SAMPLE_ITEMS, { groupBy: "status" })
    expect(byStatus).toContain("## Status: learning")
    expect(byStatus).toContain("## Status: new")
    expect(byStatus).toContain("## Status: mastered")

    const empty = exportVocabToMarkdown([])
    expect(empty).toContain("_No vocabulary entries._")
  })
})
