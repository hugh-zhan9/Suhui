import type { Handle } from "mdast-util-to-markdown"

import { parseHtml } from "~/lib/parse-html"

// `<del>`, `<s>` and `<strike>` become `delete` nodes in `hast-util-to-mdast`,
// which `mdast-util-to-markdown` can't serialize without a `delete` handler.
const deleteHandler: Handle & { peek: () => string } = Object.assign(
  ((node, _parent, state, info) => {
    const tracker = state.createTracker(info)
    const exit = state.enter("phrasing")
    const before = tracker.move("~~")
    const value = state.containerPhrasing(node, {
      ...tracker.current(),
      before,
      after: "~",
    })
    tracker.move(value)
    const after = tracker.move("~~")
    exit()
    return `${before}${value}${after}`
  }) as Handle,
  { peek: () => "~" },
)

export const convertHtmlToIntegrationMarkdown = async (content: string) => {
  if (!content) return ""

  try {
    const [toMarkdown, toMdast, gfmTableToMarkdown] = await Promise.all([
      import("mdast-util-to-markdown").then((m) => m.toMarkdown),
      import("hast-util-to-mdast").then((m) => m.toMdast),
      import("mdast-util-gfm-table").then((m) => m.gfmTableToMarkdown),
    ])
    return toMarkdown(toMdast(parseHtml(content).hastTree), {
      extensions: [gfmTableToMarkdown()],
      handlers: {
        break: () => "\n",
        delete: deleteHandler,
      },
    })
  } catch {
    return content
  }
}
