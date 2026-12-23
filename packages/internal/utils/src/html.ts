import type { Element, Parent, Root, Text } from "hast"
import type { Schema } from "hast-util-sanitize"
import type { Components } from "hast-util-to-jsx-runtime"
import { toJsxRuntime } from "hast-util-to-jsx-runtime"
import { toText } from "hast-util-to-text"
import { Fragment, jsx, jsxs } from "react/jsx-runtime"
import rehypeInferDescriptionMeta from "rehype-infer-description-meta"
import rehypeParse from "rehype-parse"
import rehypeSanitize, { defaultSchema } from "rehype-sanitize"
import rehypeStringify from "rehype-stringify"
import { unified } from "unified"
import type { Node } from "unist"
import { visit } from "unist-util-visit"
import { visitParents } from "unist-util-visit-parents"

export type ParseHtmlOptions = {
  renderInlineStyle?: boolean
  noMedia?: boolean
  components?: Components
  scrollEnabled?: boolean
}

export type ParseHtmlTreeOptions = Omit<ParseHtmlOptions, "components" | "scrollEnabled">

const foreignContentTagNames = new Set(["svg", "math"])

/**
 * Remove the <style> elements inside <svg> or <math> that hold anything but CSS text. There the
 * HTML parser reads style text as markup, and serializers such as renderToString write it
 * unescaped, so a "<" in it becomes an element when the output is parsed again. Run it after
 * sanitizing, which unwraps elements such as <foreignObject> and moves their children up.
 */
function rehypeRemoveForeignContentStyleMarkup() {
  const isCssText = (element: Element) =>
    element.children.every((child) => child.type === "text" && !child.value.includes("<"))

  function remove(tree: Parent, inForeignContent: boolean): void {
    tree.children = tree.children.filter((child) => {
      if (child.type !== "element") return true
      if (inForeignContent && child.tagName === "style" && !isCssText(child)) return false

      remove(child, inForeignContent || foreignContentTagNames.has(child.tagName))
      return true
    })
  }
  return (tree: Root) => remove(tree, false)
}

/**
 * Remove the last <br> element in the tree
 */
function rehypeTrimEndBrElement() {
  function trim(tree: Parent): void {
    if (!Array.isArray(tree.children) || tree.children.length === 0) {
      return
    }

    for (let i = tree.children.length - 1; i >= 0; i--) {
      const item = tree.children[i]!
      if (item.type === "element") {
        if (item.tagName === "br") {
          tree.children.pop()
          continue
        } else {
          trim(item)
        }
      }
      break
    }
  }
  return trim
}

export const parseHtmlToHast = (content: string, options?: ParseHtmlTreeOptions): Root => {
  const { renderInlineStyle = false, noMedia = false } = options || {}

  const rehypeSchema: Schema = { ...defaultSchema }
  rehypeSchema.tagNames = [...rehypeSchema.tagNames!, "math"]

  if (noMedia) {
    rehypeSchema.tagNames = rehypeSchema.tagNames?.filter(
      (tag) => tag !== "img" && tag !== "picture",
    )
  } else {
    rehypeSchema.tagNames = [
      ...rehypeSchema.tagNames!,
      "video",
      "iframe",
      "style",
      "figure",
      "figcaption",
      // SVG
      "svg",
      "g",
      "ellipse",
      "text",
      "polygon",
      "path",
      "title",
      "rect",
      "line",
      "circle",
      "use",
    ]
    rehypeSchema.attributes = {
      ...rehypeSchema.attributes,
      "*": renderInlineStyle
        ? [...rehypeSchema.attributes!["*"]!, "style", "class"]
        : rehypeSchema.attributes!["*"]!,
      video: ["src", "poster"],
      iframe: [
        "src",
        "width",
        "height",
        "frameborder",
        "allowfullscreen",
        "sandbox",
        "loading",
        "referrerPolicy",
        "title",
        "id",
        "class",
      ],
      source: ["src", "type"],

      svg: [
        "width",
        "height",
        "viewBox",
        "xmlns",
        "version",
        "preserveAspectRatio",
        "xmlns:xlink",
        "xml:space",
        "fill",
        "stroke",
        "stroke-width",
      ],
      g: ["transform", "fill", "stroke", "stroke-width"],
      path: ["d", "fill", "stroke", "stroke-width", "transform"],
      polygon: ["points", "fill", "stroke", "stroke-width", "transform"],
      circle: ["cx", "cy", "r", "fill", "stroke", "stroke-width", "transform"],
      ellipse: ["cx", "cy", "rx", "ry", "fill", "stroke", "stroke-width", "transform"],
      rect: [
        "x",
        "y",
        "width",
        "height",
        "fill",
        "stroke",
        "stroke-width",
        "transform",
        "rx",
        "ry",
      ],
      line: ["x1", "y1", "x2", "y2", "stroke", "stroke-width", "transform"],
      text: ["x", "y", "fill", "font-size", "font-family", "text-anchor", "transform"],
      use: ["href", "xlink:href", "x", "y", "width", "height", "transform"],
    }
  }

  // Presentation metadata only; URLs, events and other attributes still use the same sanitizer.
  rehypeSchema.attributes = {
    ...rehypeSchema.attributes,
    // Only these pre class tokens carry diagram semantics; do not enable arbitrary
    // classes/styles/events when source-site styling is disabled.
    pre: [...(rehypeSchema.attributes?.pre ?? []), ["className", "mermaid", "language-mermaid"]],
    "*": [
      ...(rehypeSchema.attributes?.["*"] ?? []),
      ["dataSuhuiTranslation", "true"],
      ["dataSuhuiTranslationRetry", /^[a-f0-9-]{36}:(?:content|readabilityContent):[1-9]\d*$/],
      ["dataSuhuiArticleMeta", "reactions"],
    ],
  }

  const pipeline = unified()
    .use(rehypeParse, { fragment: true })
    .use(rehypeSanitize, rehypeSchema)
    .use(rehypeRemoveForeignContentStyleMarkup)
    .use(rehypeTrimEndBrElement)
    .use(rehypeInferDescriptionMeta)
    .use(rehypeStringify)

  const tree = pipeline.parse(content)

  rehypeUrlToAnchor(tree)

  // console.log("tree", tree)

  const result = pipeline.runSync(tree, content) as Root
  if (noMedia) {
    // Keep diagram source as code in text-only previews; do not create an image.
    visit(result, "element", (node) => {
      if (
        (node.tagName === "pre" || node.tagName === "code") &&
        Array.isArray(node.properties.className)
      ) {
        node.properties.className = node.properties.className.filter(
          (name) => name !== "mermaid" && name !== "language-mermaid",
        )
      }
    })
  }
  return result
}

export const hastToContent = (hastTree: Root, components?: Components) =>
  toJsxRuntime(hastTree, {
    Fragment,
    ignoreInvalidStyle: true,
    jsx: (type, props, key) => jsx(type as any, props, key),
    jsxs: (type, props, key) => jsxs(type as any, props, key),
    passNode: true,
    components,
  })

export const parseHtml = (content: string, options?: ParseHtmlOptions) => {
  const { components, ...treeOptions } = options || {}
  const hastTree = parseHtmlToHast(content, treeOptions)

  const images = [] as string[]

  visit(hastTree, "element", (node) => {
    if (node.tagName === "img" && node.properties.src) {
      images.push(node.properties.src as string)
    }
  })

  return {
    hastTree,
    images,
    toContent: () => hastToContent(hastTree, components),
    toText: () => toText(hastTree),
  }
}

// A URL in prose ends at whitespace or at CJK and fullwidth punctuation such as "，" or "。"
const urlRegex = /https?:\/\/[^\s\u3001-\u303F\uFF01-\uFF0F\uFF1A-\uFF20]+/g

// Like GFM autolinks, leave out the punctuation that ends a sentence, and a ")" that closes a
// parenthesis opened before the URL
const trimUrlTrailingPunctuation = (url: string) => {
  let end = url.length
  while (end > 0) {
    const char = url[end - 1]!
    if (/[.,:;!?'"*_~\u2018-\u201F\u2026]/.test(char)) {
      end -= 1
      continue
    }
    if (char === ")") {
      const head = url.slice(0, end)
      if (head.split(")").length > head.split("(").length) {
        end -= 1
        continue
      }
    }
    break
  }
  return url.slice(0, end)
}

function rehypeUrlToAnchor(tree: Node) {
  const tagsShouldNotBeWrapped = new Set(["a", "pre", "code"])
  // https://chatgpt.com/share/37e0ceec-5c9e-4086-b9d6-5afc1af13bb0
  visitParents(tree as any, "text", (node: Text, ancestors: Node[]) => {
    if (
      ancestors.some(
        (ancestor) =>
          "tagName" in ancestor && tagsShouldNotBeWrapped.has((ancestor as Element).tagName),
      )
    ) {
      return
    }

    const parent = ancestors.at(-1)

    const text = node.value
    const matches = [...text.matchAll(urlRegex)]

    if (matches.length === 0 || !parent || !("children" in parent)) return

    if ((parent as Element).tagName === "a") {
      return
    }

    const newNodes: (Text | Element)[] = []
    let lastIndex = 0

    matches.forEach((match) => {
      const url = trimUrlTrailingPunctuation(match[0])
      const urlIndex = match.index || 0

      if (urlIndex > lastIndex) {
        newNodes.push({
          type: "text",
          value: text.slice(lastIndex, urlIndex),
        })
      }

      newNodes.push({
        type: "element",
        tagName: "a",
        properties: { href: url },
        children: [{ type: "text", value: url }],
      })

      lastIndex = urlIndex + url.length
    })

    if (lastIndex < text.length) {
      newNodes.push({
        type: "text",
        value: text.slice(lastIndex),
      })
    }

    const index = (parent.children as (Text | Element)[]).indexOf(node)
    ;(parent.children as (Text | Element)[]).splice(index, 1, ...newNodes)
  })
}
