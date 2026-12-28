import type {
  SupportedActionLanguage,
  TranslationApiProtocol,
  TranslationProviderKind,
} from "@suhui/shared"

import type { OpenAIResponseBody } from "../ai/openai-transport"
import {
  endpoint,
  extractResponsesOutputText,
  hasResponsesRefusal,
  HTML_RESPONSE_ERROR,
  looksLikeHtml,
  looksLikeSse,
  readOpenAIStream,
  readProviderError,
  requestOpenAI,
  stripThinking,
} from "../ai/openai-transport"

import type { TranslationTrace } from "./diagnostics"
import { createTranslationTrace, logTranslation, translationErrorKind } from "./diagnostics"
import type { TranslationGlossaryPromptItem } from "./glossary"
import { convertTraditionalToSimplified } from "./zh-script"

export type { TranslationGlossaryPromptItem }

export interface TranslationRequestContext {
  articleTitle?: string
  previousParagraph?: string
  glossary?: TranslationGlossaryPromptItem[]
  hasInlineCode?: boolean
  hasInlineMarkup?: boolean
  segmentBatch?: boolean
}

export type TranslationProviderRuntimeConfig = {
  provider: TranslationProviderKind
  baseUrl: string
  apiKey: string
  model?: string
  apiProtocol?: TranslationApiProtocol
}

type Fetch = typeof globalThis.fetch

const REQUEST_TIMEOUT_MS = { deepl: 60_000, "openai-compatible": 120_000 } as const

const LANGUAGE_MAP: Record<SupportedActionLanguage, string> = {
  en: "EN-US",
  ja: "JA",
  "zh-CN": "ZH-HANS",
  "zh-TW": "ZH-HANT",
  "fr-FR": "FR",
}

const OPENAI_TARGET_LANGUAGE_MAP: Record<SupportedActionLanguage, string> = {
  en: "English (en-US)",
  ja: "Japanese (ja)",
  "zh-CN": "Simplified Chinese (zh-CN)",
  "zh-TW": "Traditional Chinese (zh-TW)",
  "fr-FR": "French (fr-FR)",
}

const redactProviderError = (value: string, apiKey: string) => {
  let sanitized = value.replace(/\s+/g, " ").trim()
  if (apiKey) sanitized = sanitized.split(apiKey).join("[REDACTED]")
  return sanitized.replace(/\b(?:sk|key)-[A-Za-z0-9._~+/-]{8,}\b/gi, "[REDACTED]").slice(0, 500)
}

const providerError = (provider: string, status: number, detail: string, apiKey: string) => {
  const safeDetail = redactProviderError(detail, apiKey)
  return new Error(
    `${provider} 翻译请求失败（HTTP ${status}）${safeDetail ? `：${safeDetail}` : ""}`,
  )
}

const INLINE_XML_INPUT_RE = /<code id="\d+">[\s\S]*?<\/code>|<m id="\d+">|<\/m>/g
const INLINE_XML_OUTPUT_RE = /<code\b[^>]*>[\s\S]*?<\/code>|<m\b[^>]*>|<\/m\s*>/gi
const INLINE_CODE_OUTPUT_RE = /<code\b[^>]*>[\s\S]*?<\/code>/gi
const DEEPL_CONTEXT_MAX_CHARS = 1_000

const escapeXmlProse = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")

const unescapeXmlProse = (value: string) =>
  value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&")

const mapProse = (
  text: string,
  transform: (prose: string) => string,
  pattern: RegExp,
  markers?: TranslationRequestContext,
): string => {
  let out = ""
  let lastIndex = 0
  for (const match of text.matchAll(pattern)) {
    // Decoded literal tags of a non-folded kind are still XML prose.
    if (
      markers &&
      !(match[0].startsWith("<code") ? markers.hasInlineCode : markers.hasInlineMarkup)
    )
      continue
    const start = match.index!
    if (start > lastIndex) out += transform(text.slice(lastIndex, start))
    out += match[0]
    lastIndex = start + match[0].length
  }
  if (lastIndex < text.length) out += transform(text.slice(lastIndex))
  return out
}

export const translateWithDeepL = async (
  config: TranslationProviderRuntimeConfig,
  texts: string[],
  language: SupportedActionLanguage,
  fetchImpl: Fetch = globalThis.fetch,
  requestContext?: TranslationRequestContext,
): Promise<string[]> => {
  if (texts.length === 0) return []
  const hasInlineCode = requestContext?.hasInlineCode === true
  const xml = hasInlineCode || requestContext?.hasInlineMarkup
  const payloadTexts = xml
    ? texts.map((text) => mapProse(text, escapeXmlProse, INLINE_XML_INPUT_RE, requestContext))
    : texts
  const contextString = [
    requestContext?.articleTitle?.trim(),
    requestContext?.previousParagraph?.trim(),
  ]
    .filter((item): item is string => Boolean(item))
    .join("\n")
    .slice(0, DEEPL_CONTEXT_MAX_CHARS)

  const response = await fetchImpl(endpoint(config.baseUrl, "/v2/translate"), {
    method: "POST",
    headers: {
      Authorization: `DeepL-Auth-Key ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text: payloadTexts,
      target_lang: LANGUAGE_MAP[language],
      preserve_formatting: true,
      ...(contextString ? { context: contextString } : {}),
      ...(xml ? { tag_handling: "xml" } : {}),
      ...(hasInlineCode ? { ignore_tags: ["code"] } : {}),
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS.deepl),
  })
  if (!response.ok) {
    const { detail } = await readProviderError(response)
    throw providerError("DeepL", response.status, detail, config.apiKey)
  }
  const body = (await response.json()) as { translations?: Array<{ text?: unknown }> }
  const translations = body.translations?.map((item) => item.text)
  if (
    !translations ||
    translations.length !== texts.length ||
    translations.some((item) => typeof item !== "string")
  ) {
    throw new Error("DeepL 返回了无效的翻译结果")
  }
  const strings = translations as string[]
  return xml
    ? strings.map((text) => mapProse(text, unescapeXmlProse, INLINE_XML_OUTPUT_RE))
    : strings
}

class TranslationJsonError extends SyntaxError {
  constructor(
    readonly parseStage: "response_body" | "translation_json",
    readonly outputCharacters?: number,
    readonly completionState?: "complete" | "incomplete" | "unknown",
  ) {
    super(
      parseStage === "response_body"
        ? "在线 AI 的 HTTP 响应不是完整有效的 JSON"
        : "在线 AI 生成的译文不是完整有效的 JSON",
    )
  }
}

const extractJsonObject = (value: string) => {
  // Parse the whole value first: code fences can be literal translation text.
  const candidate = value.trim()
  try {
    return JSON.parse(candidate) as unknown
  } catch {
    const start = candidate.indexOf("{")
    const end = candidate.lastIndexOf("}")
    if (start === -1 || end <= start) throw new SyntaxError("Invalid translation JSON")
    return JSON.parse(candidate.slice(start, end + 1)) as unknown
  }
}

class TranslationResponseError extends Error {
  override name = "TranslationResponseError"

  constructor(
    readonly validationIssue:
      | "invalid_shape"
      | "count_mismatch"
      | "invalid_item"
      | "empty_output"
      | "incomplete_output"
      | "refused_output"
      | "failed_output",
    readonly expectedCount: number,
    readonly receivedCount?: number,
    readonly segments?: Map<number, string>,
  ) {
    const reason =
      validationIssue === "failed_output"
        ? "在线 AI 报告译文生成失败"
        : validationIssue === "empty_output"
          ? "在线 AI 返回了空译文"
          : validationIssue === "refused_output"
            ? "在线 AI 拒绝生成译文"
            : validationIssue === "incomplete_output"
              ? "在线 AI 报告译文生成未完成"
              : validationIssue === "invalid_shape"
                ? "在线 AI 返回的翻译结果格式无效（需要 translations 数组）"
                : validationIssue === "count_mismatch"
                  ? `在线 AI 返回的翻译条目数量不匹配（预期 ${expectedCount} 条，实际 ${receivedCount} 条）`
                  : "在线 AI 返回的翻译条目类型无效（每条必须是字符串）"
    super(reason)
  }
}

type CompletionState = "complete" | "incomplete" | "unknown"

export { resetOpenAITransportCacheForTest as resetReasoningModeCacheForTest } from "../ai/openai-transport"

const formatStreamProviderError = (payload: unknown, apiKey: string) => {
  const body =
    payload && typeof payload === "object"
      ? (payload as {
          code?: unknown
          message?: unknown
          error?: { code?: unknown; message?: unknown }
        })
      : {}
  const code = body.error?.code ?? body.code
  const message = body.error?.message ?? body.message
  const detail = [code, message]
    .filter((item): item is string => typeof item === "string" && !!item.trim())
    .join(": ")
  const safeDetail = redactProviderError(detail, apiKey)
  return new Error(`在线 AI 流式翻译失败${safeDetail ? `：${safeDetail}` : ""}`)
}

const parseOpenAIStreamResponse = async (
  response: Response,
  useResponses: boolean,
  expectedCount: number,
  apiKey: string,
): Promise<{ content: string; completionState: CompletionState }> => {
  const { content, completionState, failed, refused } = await readOpenAIStream(
    response,
    useResponses,
    () => new TranslationJsonError("response_body"),
    (payload) => formatStreamProviderError(payload, apiKey),
  )
  if (refused) throw new TranslationResponseError("refused_output", expectedCount)
  if (failed) throw new TranslationResponseError("failed_output", expectedCount)
  if (completionState === "incomplete")
    throw new TranslationResponseError("incomplete_output", expectedCount)
  if (content === undefined) throw new TranslationResponseError("empty_output", expectedCount)
  return { content, completionState }
}

const parseOpenAIJsonResponse = async (
  response: Response,
  useResponses: boolean,
  expectedCount: number,
  apiKey: string,
): Promise<{ content: string; completionState: CompletionState }> => {
  const rawText = await response.text()
  if (looksLikeHtml(rawText)) {
    throw new Error(HTML_RESPONSE_ERROR)
  }
  let body: OpenAIResponseBody
  try {
    body = JSON.parse(rawText) as OpenAIResponseBody
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      if (looksLikeSse(rawText)) {
        return parseOpenAIStreamResponse(new Response(rawText), useResponses, expectedCount, apiKey)
      }
      throw new TranslationJsonError("response_body")
    }
    throw error
  }
  const refused = useResponses
    ? hasResponsesRefusal(body)
    : body.choices?.[0]?.finish_reason === "content_filter" ||
      (typeof body.choices?.[0]?.message?.refusal === "string" &&
        !!body.choices[0].message.refusal.trim())
  if (refused) throw new TranslationResponseError("refused_output", expectedCount)
  const content = useResponses
    ? extractResponsesOutputText(body)
    : body.choices?.[0]?.message?.content
  if (typeof content !== "string") throw new Error("在线 AI 返回了无效的翻译结果")
  if (useResponses && (body.status === "failed" || body.status === "cancelled")) {
    throw new TranslationResponseError("failed_output", expectedCount)
  }
  const completionState: CompletionState = useResponses
    ? typeof body.status === "string" &&
      ["incomplete", "in_progress", "queued"].includes(body.status)
      ? "incomplete"
      : body.status === "completed"
        ? "complete"
        : "unknown"
    : body.choices?.[0]?.finish_reason === "length"
      ? "incomplete"
      : body.choices?.[0]?.finish_reason === "stop"
        ? "complete"
        : "unknown"
  if (completionState === "incomplete") {
    throw new TranslationResponseError("incomplete_output", expectedCount)
  }
  return { content, completionState }
}

const parseSegments = (content: string, texts: string[]) => {
  const segments = new Map<number, string>()
  const seen = new Set<number>()
  // A missing closing tag must not consume the next intact segment.
  const pattern = /<seg\b[^>]*?\bid=["']?(\d+)["']?(?=\s|>)[^>]*>((?:(?!<seg\b)[\s\S])*?)<\/seg>/gi
  for (const match of content.matchAll(pattern)) {
    const id = Number(match[1])
    const source = texts[id]
    if (source === undefined) continue
    if (seen.has(id)) {
      segments.delete(id)
      continue
    }
    seen.add(id)
    let value = match[2]!
    if (!/^\r?\n/.test(source)) value = value.replace(/^\r?\n/, "")
    if (!/\n$/.test(source)) value = value.replace(/\r?\n$/, "")
    if (value.trim() || !source.trim()) segments.set(id, value)
  }
  if (segments.size !== texts.length) {
    throw new TranslationResponseError("count_mismatch", texts.length, segments.size, segments)
  }
  return texts.map((_, index) => segments.get(index)!)
}

export const translateWithOpenAICompatible = async (
  config: TranslationProviderRuntimeConfig,
  texts: string[],
  language: SupportedActionLanguage,
  fetchImpl: Fetch = globalThis.fetch,
  requestContext?: TranslationRequestContext,
): Promise<string[]> => {
  if (texts.length === 0) return []
  if (!config.model?.trim()) throw new Error("在线 AI 模型不能为空")

  const singleText = texts.length === 1
  const segmentBatch = !singleText && requestContext?.segmentBatch === true
  const targetLanguage = OPENAI_TARGET_LANGUAGE_MAP[language]
  const sharedGuidance = [
    "Produce natural, accurate, idiomatic translations that fit the domain context; avoid literal word-for-word mistranslations of technical or domain terminology and idioms.",
    'If "context" ("articleTitle", "previousParagraph") is provided in the JSON input, use it only as read-only background to disambiguate terminology and tone—never translate or include any part of "context" in the output.',
    'If "glossary" is provided in the JSON input, each rule has "source", "target", and optional "when". Apply "target" only when the rule\'s "when" scenario matches the actual meaning in this text (if "when" does not fit the context, such as food versus software, translate normally according to context).',
    'If the input contains inline code placeholders like <code id="0">...</code>, preserve every <code id="N">...</code> tag with its exact id and unmodified inner code text; you may reorder surrounding prose naturally around them.',
    'Preserve inline formatting markers like <m id="0">...</m> with their exact ids and nesting. Translate their contents and reorder the marked phrases naturally.',
  ]
  const systemPrompt = segmentBatch
    ? [
        `Translate all ${texts.length} segments naturally and coherently into ${targetLanguage}. Keep terminology consistent across paragraphs.`,
        ...sharedGuidance,
        'Keep each <code id="K">...</code> and <m id="K">...</m> within its own segment. Never merge, split or omit segments.',
        `Return ONLY <seg id="0">...</seg> through <seg id="${texts.length - 1}">...</seg>, one per line, without commentary, code fences or JSON escaping.`,
      ].join(" ")
    : singleText
      ? [
          `Translate and convert the input text from any source language or script faithfully and naturally into ${targetLanguage}.`,
          `Always output in ${targetLanguage}, including converting between different scripts or regional forms so the result strictly uses ${targetLanguage}.`,
          ...sharedGuidance,
          "The input contains one text. Return only the translated text itself, without a JSON wrapper, labels, commentary or surrounding code fences.",
          "Preserve punctuation, paragraph breaks, literal code, URLs, identifiers, and proper acronyms from the source.",
        ].join(" ")
      : [
          `Translate and convert every item in the input texts array from any source language or script faithfully and naturally into ${targetLanguage}. Do not add commentary or markup.`,
          `Always output in ${targetLanguage}, including converting between different scripts or regional forms so every translated item strictly uses ${targetLanguage}.`,
          ...sharedGuidance,
          `The input texts array contains exactly ${texts.length} items. Return a translations array containing exactly ${texts.length} strings in the same order.`,
          "Each output at index i must translate only texts[i]. Neighboring items may be fragments of the same paragraph separated by inline formatting; use them as context but never merge, split, reorder or omit array items.",
          "Keep punctuation-only items, empty strings, literal code, URLs, identifiers, and proper acronyms in their original positions.",
          'Return only one JSON object with the key "translations". Check the array length and that every item is a string before responding.',
        ].join(" ")

  const contextPayload: Record<string, string> = {}
  if (requestContext?.articleTitle?.trim()) {
    contextPayload.articleTitle = requestContext.articleTitle.trim()
  }
  if (requestContext?.previousParagraph?.trim()) {
    contextPayload.previousParagraph = requestContext.previousParagraph.trim()
  }
  const glossaryPayload =
    requestContext?.glossary
      ?.filter((item) => item.source.trim() && item.target.trim())
      .map((item) => ({
        source: item.source.trim(),
        target: item.target.trim(),
        ...(item.when?.trim() ? { when: item.when.trim() } : {}),
      })) ?? []

  const userPrompt = JSON.stringify({
    targetLanguage,
    ...(Object.keys(contextPayload).length > 0 ? { context: contextPayload } : {}),
    ...(glossaryPayload.length > 0 ? { glossary: glossaryPayload } : {}),
    ...(segmentBatch
      ? { segments: texts.map((text, i) => `<seg id="${i}">${text}</seg>`).join("\n") }
      : singleText
        ? { text: texts[0] }
        : { texts }),
  })
  const useResponses = config.apiProtocol === "responses"
  const response = await requestOpenAI(config, {
    systemPrompt,
    userPrompt,
    temperature: 0,
    fetchImpl,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS["openai-compatible"]),
    httpError: (status, detail) => providerError("在线 AI", status, detail, config.apiKey),
    htmlError: () => new Error(HTML_RESPONSE_ERROR),
  })

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  const { content: rawContent, completionState } = contentType.includes("text/event-stream")
    ? await parseOpenAIStreamResponse(response, useResponses, texts.length, config.apiKey)
    : await parseOpenAIJsonResponse(response, useResponses, texts.length, config.apiKey)

  const preserveLiteralThink = texts.some((item) => /<think\b/i.test(item))
  const content = stripThinking(rawContent, preserveLiteralThink)
  if (singleText) {
    if (texts[0]!.trim() && !content.trim()) {
      throw new TranslationResponseError("empty_output", 1)
    }
    // A single result has no slot ambiguity. Do not make its punctuation obey JSON syntax.
    return [content]
  }
  if (segmentBatch && !content.trim() && texts.some((item) => item.trim())) {
    throw new TranslationResponseError("empty_output", texts.length)
  }
  if (segmentBatch && /<seg\b/i.test(content)) return parseSegments(content, texts)
  let parsed: unknown
  try {
    parsed = extractJsonObject(content)
  } catch {
    throw new TranslationJsonError("translation_json", content.length, completionState)
  }
  if (!parsed || typeof parsed !== "object" || !("translations" in parsed)) {
    throw new TranslationResponseError("invalid_shape", texts.length)
  }
  const { translations } = parsed
  if (!Array.isArray(translations)) {
    throw new TranslationResponseError("invalid_shape", texts.length)
  }
  if (translations.length !== texts.length) {
    throw new TranslationResponseError("count_mismatch", texts.length, translations.length)
  }
  if (segmentBatch) {
    const valid = new Map<number, string>()
    translations.forEach((item, i) => {
      if (typeof item === "string" && (item.trim() || !texts[i]!.trim())) valid.set(i, item)
    })
    if (valid.size !== texts.length)
      throw new TranslationResponseError("invalid_item", texts.length, translations.length, valid)
  } else if (translations.some((item) => typeof item !== "string")) {
    throw new TranslationResponseError("invalid_item", texts.length, translations.length)
  }
  return translations as string[]
}

export const translateTexts = async (
  config: TranslationProviderRuntimeConfig,
  texts: string[],
  language: SupportedActionLanguage,
  fetchImpl: Fetch = globalThis.fetch,
  trace: TranslationTrace = createTranslationTrace("selection"),
  requestContext?: TranslationRequestContext,
) => {
  if (!config.apiKey.trim()) throw new Error("翻译服务 API Key 尚未配置")
  if (texts.length === 0) return []
  const started = performance.now()
  const timeoutMs = REQUEST_TIMEOUT_MS[config.provider]
  const details = {
    provider: config.provider,
    protocol:
      config.provider === "deepl"
        ? ("deepl" as const)
        : (config.apiProtocol ?? ("chat-completions" as const)),
    characters: texts.reduce((total, text) => total + text.length, 0),
    textCount: texts.length,
    timeoutMs,
    outputFormat:
      config.provider === "deepl"
        ? ("provider_json" as const)
        : texts.length === 1
          ? ("text" as const)
          : requestContext?.segmentBatch
            ? ("xml_segments" as const)
            : ("json_array" as const),
  }
  let phase: "waiting_response" | "reading_response" = "waiting_response"
  let httpStatus: number | undefined
  logTranslation(trace, "request.started", details)
  const tracedFetch: Fetch = async (input, init) => {
    const response = await fetchImpl(input, init)
    phase = "reading_response"
    httpStatus = response.status
    logTranslation(trace, "request.headers", {
      ...details,
      httpStatus,
      elapsedMs: Math.round(performance.now() - started),
    })
    return response
  }
  try {
    const rawResult = await (config.provider === "deepl"
      ? translateWithDeepL(config, texts, language, tracedFetch, requestContext)
      : translateWithOpenAICompatible(config, texts, language, tracedFetch, requestContext))
    const result = language === "zh-CN" ? rawResult.map(simplifyProse) : rawResult
    logTranslation(trace, "request.completed", {
      ...details,
      httpStatus,
      elapsedMs: Math.round(performance.now() - started),
    })
    return result
  } catch (error) {
    const errorKind = translationErrorKind(error)
    logTranslation(trace, "request.failed", {
      ...details,
      phase,
      httpStatus,
      errorKind,
      elapsedMs: Math.round(performance.now() - started),
      ...(error instanceof TranslationJsonError
        ? {
            parseStage: error.parseStage,
            outputCharacters: error.outputCharacters,
            completionState: error.completionState,
          }
        : {}),
      ...(error instanceof TranslationResponseError
        ? {
            validationIssue: error.validationIssue,
            expectedCount: error.expectedCount,
            receivedCount: error.receivedCount,
          }
        : {}),
    })
    if (errorKind === "timeout") {
      const target =
        trace.target === "title"
          ? "标题"
          : trace.target === "description"
            ? "摘要"
            : trace.operation === "selection"
              ? "选区"
              : trace.operation === "config-test"
                ? "测试文本"
                : "正文"
      const batch = trace.batchIndex ? `第 ${trace.batchIndex}/${trace.totalBatches} 批，` : ""
      const detail = phase === "waiting_response" ? "尚未收到响应头" : "读取响应结果时超时"
      const timeout = new Error(
        `${target}翻译超时（${timeoutMs / 1000} 秒，${batch}${details.characters} 字符；${detail}）。诊断 ID：${trace.traceId}`,
        { cause: error },
      )
      timeout.name = "TimeoutError"
      throw timeout
    }
    throw error
  }
}

const simplifyProse = (text: string) =>
  mapProse(text, convertTraditionalToSimplified, INLINE_CODE_OUTPUT_RE)

// Only format failures leave holes for single-paragraph translation. Transport
// and completion errors propagate to the entire group without another request.
export const translateParagraphGroup = async (
  config: TranslationProviderRuntimeConfig,
  texts: string[],
  language: SupportedActionLanguage,
  fetchImpl: Fetch,
  trace: TranslationTrace,
  contexts: Array<TranslationRequestContext | undefined>,
): Promise<Array<string | undefined>> => {
  const glossary = new Map<string, TranslationGlossaryPromptItem>()
  for (const context of contexts) {
    for (const item of context?.glossary ?? []) glossary.set(item.source, item)
  }
  try {
    return await translateTexts(config, texts, language, fetchImpl, trace, {
      ...contexts[0],
      segmentBatch: true,
      glossary: [...glossary.values()],
      hasInlineCode: contexts.some((context) => context?.hasInlineCode),
      hasInlineMarkup: contexts.some((context) => context?.hasInlineMarkup),
    })
  } catch (error) {
    if (error instanceof TranslationJsonError && error.parseStage === "translation_json") return []
    if (
      error instanceof TranslationResponseError &&
      ["invalid_shape", "count_mismatch", "invalid_item"].includes(error.validationIssue)
    ) {
      return texts.map((_, i) => {
        const value = error.segments?.get(i)
        return value !== undefined && language === "zh-CN" ? simplifyProse(value) : value
      })
    }
    throw error
  }
}
