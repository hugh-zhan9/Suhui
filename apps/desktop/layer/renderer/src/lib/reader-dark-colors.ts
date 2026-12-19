import type { Element, Root, RootContent } from "hast"

const protectedTags = new Set([
  "pre",
  "code",
  "svg",
  "math",
  "img",
  "picture",
  "video",
  "iframe",
  "canvas",
])
const colorProperties = [
  "color",
  "background",
  "background-color",
  "background-image",
  "-webkit-text-fill-color",
  "text-shadow",
  "opacity",
  "filter",
]

/** Copy only changed nodes: cached source trees still render unchanged in light mode. */
export const normalizeReaderDarkColors = (tree: Root): Root => {
  const parser = document.createElement("span")
  const visit = (node: RootContent): RootContent => {
    if (node.type !== "element" || protectedTags.has(node.tagName)) return node
    let properties = node.properties
    if (typeof properties.style === "string") {
      parser.style.cssText = properties.style
      for (const property of colorProperties) parser.style.removeProperty(property)
      properties = { ...properties, style: parser.style.cssText }
    }
    const children = node.children.map((child) =>
      visit(child as RootContent),
    ) as Element["children"]
    return { ...node, properties, children }
  }
  return { ...tree, children: tree.children.map(visit) }
}

const svgPaintProperties = new Set([
  "fill",
  "stroke",
  "color",
  "stop-color",
  "flood-color",
  "lighting-color",
  "background-color",
  "border-color",
])

const svgPaintAttributes = [
  "fill",
  "stroke",
  "color",
  "stopColor",
  "stop-color",
  "floodColor",
  "flood-color",
  "lightingColor",
  "lighting-color",
] as const

const bareCssVarPattern = /\bvar\(\s*(--[\w-]+)\s*\)/g
const cssVarDeclarationPattern = /(--[\w-]+)\s*:/g
const styleDeclPattern = /(^|;)(\s*[\w-]+\s*:\s*)([^;]+)/g
const svgStyleRuleDeclPattern =
  /(^|[{;]\s*)(fill|stroke|color|stop-color|flood-color|lighting-color|background-color|border-color)(\s*:\s*)([^;{}]+)/gi

// Host Tailwind/shadcn tokens defined on #shadow-html/[data-theme] as raw HSL/RGB channel
// triples rather than valid CSS colors. A bare `var(--border)` in an article SVG would
// resolve to `0 0% 22.1%` (invalid paint) and never trigger a CSS var() fallback.
const hostChannelColorVars = new Set(["--border", "--background", "--color-background"])

const backgroundTokens = new Set(["bg", "background", "surface", "canvas", "paper", "card"])
const foregroundTokens = new Set(["fg", "foreground", "ink", "text", "stroke", "body"])
const mutedTokens = new Set([
  "muted",
  "subtle",
  "secondary",
  "tertiary",
  "gray",
  "grey",
  "slate",
  "zinc",
  "neutral",
  "stone",
  "axis",
  "grid",
  "border",
  "line",
  "rule",
  "divider",
  "caption",
])
const chromaticFallbacks: Array<{ tokens: Set<string>; dark: string; light: string }> = [
  {
    tokens: new Set(["blue", "sky", "cyan", "indigo", "accent", "primary", "link", "brand"]),
    dark: "#60a5fa",
    light: "#2563eb",
  },
  {
    tokens: new Set(["red", "rose", "crimson", "danger", "error"]),
    dark: "#f87171",
    light: "#dc2626",
  },
  {
    tokens: new Set(["green", "emerald", "teal", "success"]),
    dark: "#4ade80",
    light: "#15803d",
  },
  {
    tokens: new Set(["yellow", "amber", "gold", "warning"]),
    dark: "#fbbf24",
    light: "#b45309",
  },
  {
    tokens: new Set(["orange"]),
    dark: "#fb923c",
    light: "#c2410c",
  },
  {
    tokens: new Set(["purple", "violet", "magenta", "pink", "fuchsia"]),
    dark: "#c084fc",
    light: "#7e22ce",
  },
]

const fallbackColorForCssVar = (varName: string, isDark: boolean): string => {
  const tokens = varName
    .slice(2)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

  if (
    tokens.some((token) => backgroundTokens.has(token)) &&
    !tokens.some((token) => foregroundTokens.has(token))
  ) {
    return isDark ? "#1e1e1e" : "#ffffff"
  }

  for (const entry of chromaticFallbacks) {
    if (tokens.some((token) => entry.tokens.has(token))) {
      return isDark ? entry.dark : entry.light
    }
  }

  if (tokens.some((token) => mutedTokens.has(token))) {
    return isDark ? "#9ca3af" : "#6b7280"
  }

  return "currentColor"
}

const injectPaintVarFallbacks = (value: string, isDark: boolean, definedVars: Set<string>) =>
  value.includes("var(")
    ? value.replace(bareCssVarPattern, (_, varName: string) => {
        const fallback = fallbackColorForCssVar(varName, isDark)
        if (!definedVars.has(varName) && hostChannelColorVars.has(varName)) {
          return fallback
        }
        return `var(${varName}, ${fallback})`
      })
    : value

const rewriteSvgInlineStyle = (style: string, isDark: boolean, definedVars: Set<string>) => {
  if (!style.includes("var(")) return style
  return style.replace(
    styleDeclPattern,
    (match, separator: string, nameAndColon: string, value: string) => {
      const property = nameAndColon.split(":")[0]!.trim().toLowerCase()
      if (svgPaintProperties.has(property)) {
        return `${separator}${nameAndColon}${injectPaintVarFallbacks(value, isDark, definedVars)}`
      }
      if (property === "background") {
        const trimmed = value.replace(/\s*!important\s*$/i, "").trim()
        if (/^var\(\s*--[\w-]+\s*\)$/.test(trimmed)) {
          return `${separator}${nameAndColon}${injectPaintVarFallbacks(value, isDark, definedVars)}`
        }
      }
      return match
    },
  )
}

const rewriteSvgStylesheetText = (css: string, isDark: boolean, definedVars: Set<string>) => {
  if (!css.includes("var(")) return css
  return css.replace(
    svgStyleRuleDeclPattern,
    (_match, prefix: string, property: string, colon: string, value: string) =>
      `${prefix}${property}${colon}${injectPaintVarFallbacks(value, isDark, definedVars)}`,
  )
}

const collectDefinedSvgVars = (node: RootContent, vars: Set<string>) => {
  if (node.type !== "element") return
  if (typeof node.properties.style === "string" && node.properties.style.includes("--")) {
    for (const match of node.properties.style.matchAll(cssVarDeclarationPattern)) {
      vars.add(match[1]!)
    }
  }
  if (node.tagName === "style") {
    for (const child of node.children) {
      if (child.type === "text" && child.value.includes("--")) {
        for (const match of child.value.matchAll(cssVarDeclarationPattern)) {
          vars.add(match[1]!)
        }
      }
    }
    return
  }
  for (const child of node.children) {
    collectDefinedSvgVars(child as RootContent, vars)
  }
}

/**
 * Source-site stylesheets are stripped by Readability/RSS, so inline `<svg>` paint rules
 * using bare CSS custom properties (e.g. `fill: var(--ink)`, `stroke: var(--blue)`) become
 * invalid at computed-value time: `stroke` turns into `none` and `fill` falls back to black.
 * Injecting theme-aware fallbacks via `var(--x, fallback)` preserves any locally defined
 * variable while making stripped diagrams readable in both dark and light modes.
 * Copy-on-write: returns the original node untouched when nothing inside changes.
 */
export const normalizeReaderSvgColors = (tree: Root, isDark: boolean): Root => {
  const visitSvgSubtree = (node: RootContent, definedVars: Set<string>): RootContent => {
    if (node.type !== "element") return node

    if (node.tagName === "style") {
      let styleChanged = false
      const nextChildren = node.children.map((child) => {
        if (child.type !== "text") return child
        const nextValue = rewriteSvgStylesheetText(child.value, isDark, definedVars)
        if (nextValue === child.value) return child
        styleChanged = true
        return { ...child, value: nextValue }
      }) as Element["children"]
      return styleChanged ? { ...node, children: nextChildren } : node
    }

    let nextProperties = node.properties
    let propChanged = false

    if (typeof node.properties.style === "string") {
      const nextStyle = rewriteSvgInlineStyle(node.properties.style, isDark, definedVars)
      if (nextStyle !== node.properties.style) {
        nextProperties = { ...nextProperties, style: nextStyle }
        propChanged = true
      }
    }

    for (const attr of svgPaintAttributes) {
      const value = node.properties[attr]
      if (typeof value !== "string") continue
      const nextValue = injectPaintVarFallbacks(value, isDark, definedVars)
      if (nextValue !== value) {
        if (!propChanged) nextProperties = { ...nextProperties }
        nextProperties[attr] = nextValue
        propChanged = true
      }
    }

    let childChanged = false
    const nextChildren = node.children.map((child) => {
      const updated = visitSvgSubtree(child as RootContent, definedVars)
      if (updated !== child) childChanged = true
      return updated
    }) as Element["children"]

    if (!propChanged && !childChanged) return node
    return { ...node, properties: nextProperties, children: nextChildren }
  }

  const visitRoot = (node: RootContent): RootContent => {
    if (node.type !== "element") return node
    if (node.tagName === "svg") {
      const definedVars = new Set<string>()
      collectDefinedSvgVars(node, definedVars)
      return visitSvgSubtree(node, definedVars)
    }

    let childChanged = false
    const nextChildren = node.children.map((child) => {
      const updated = visitRoot(child as RootContent)
      if (updated !== child) childChanged = true
      return updated
    }) as Element["children"]

    return childChanged ? { ...node, children: nextChildren } : node
  }

  let rootChanged = false
  const nextChildren = tree.children.map((child) => {
    const updated = visitRoot(child)
    if (updated !== child) rootChanged = true
    return updated
  })
  return rootChanged ? { ...tree, children: nextChildren } : tree
}

const root = '#follow-entry-render[data-reader-dark="true"]'
const text = `${root} :where(p, div, section, article, span, font, li, ul, ol, dl, dt, dd, blockquote, h1, h2, h3, h4, h5, h6, strong, b, em, i, a, table, thead, tbody, tr, td, th, figure, figcaption):not(:where(pre *, code *, svg *, math *))`
export const readerDarkColorStyles = `
${root} { color: var(--tw-prose-body, #d1d5db) !important; background-color: transparent !important; }
${text} { color: inherit !important; -webkit-text-fill-color: currentColor !important; background-color: transparent !important; background-image: none !important; text-shadow: none !important; opacity: 1 !important; }
${root} a:not(:where(pre *, code *, svg *, math *)) { color: var(--tw-prose-links, #93c5fd) !important; }
`
