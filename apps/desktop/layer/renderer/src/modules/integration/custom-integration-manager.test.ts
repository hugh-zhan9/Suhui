import type { EntryModel } from "@suhui/store/entry/types"
import { describe, expect, it } from "vitest"

import type { PlaceholderContext } from "./custom-integration-manager"
import { CustomIntegrationManager } from "./custom-integration-manager"

describe("CustomIntegrationManager", () => {
  it("converts entry HTML content with strikethrough to markdown", async () => {
    const entry = {
      id: "entry-1",
      guid: "entry-1",
      title: "Example",
      url: "https://example.com/post",
      content: "<p>Price: <del>$10</del> <s>$8</s> <strike>$6</strike> $5</p>",
      author: "Author",
      insertedAt: Date.parse("2026-01-01T00:00:00.000Z"),
      publishedAt: Date.parse("2026-01-01T00:00:00.000Z"),
      description: "Summary",
    } as unknown as EntryModel

    const built = await CustomIntegrationManager.buildPlaceholderContext(entry)
    expect(built.contentMarkdown).toBe("Price: ~~$10~~ ~~$8~~ ~~$6~~ $5\n")
  })
})

const context: PlaceholderContext = {
  title: "Costs $$5 & $& more",
  url: "https://example.com/",
  contentHtml: "<p>$` and $'</p>",
  contentMarkdown: "$$\nE = mc^2\n$$",
  summary: "",
  author: "a",
  publishedAt: "2026-01-01",
  description: "see [url] and [author]",
}

describe("CustomIntegrationManager.replacePlaceholders", () => {
  it("keeps dollar signs in the values", () => {
    expect(
      CustomIntegrationManager.replacePlaceholders(
        "[title] | [content_html] | [content_markdown]",
        context,
      ),
    ).toBe("Costs $$5 & $& more | <p>$` and $'</p> | $$\nE = mc^2\n$$")
  })

  it("keeps dollar signs with JSON escaping", () => {
    const body = CustomIntegrationManager.replacePlaceholders(
      '{"title":"[title]","content":"[content_markdown]"}',
      context,
      { jsonEscape: true },
    )
    expect(JSON.parse(body)).toEqual({
      title: context.title,
      content: context.contentMarkdown,
    })
  })

  it("does not replace placeholders inside the values", () => {
    expect(CustomIntegrationManager.replacePlaceholders("[description]: [url]", context)).toBe(
      "see [url] and [author]: https://example.com/",
    )
    expect(
      CustomIntegrationManager.replacePlaceholders("[title]", { ...context, title: "[url]" }),
    ).toBe("[url]")
  })

  it("replaces every placeholder and keeps unknown ones", () => {
    expect(
      CustomIntegrationManager.replacePlaceholders("[url] [url] [summary][unknown]", context),
    ).toBe("https://example.com/ https://example.com/ [unknown]")
  })
})
