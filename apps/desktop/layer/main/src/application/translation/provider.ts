import type {
  SupportedActionLanguage,
  TranslationApiProtocol,
  TranslationProviderKind,
} from "@suhui/shared"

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

const endpoint = (baseUrl: string, suffix: string) => {
  const normalized = baseUrl.trim().replace(/\/+$/, "")
  if (!normalized) throw new Error("翻译服务 Base URL 不能为空")
  return normalized.endsWith(suffix) ? normalized : `${normalized}${suffix}`
}

const v1FallbackEndpoint = (baseUrl: string, suffix: string) => {
  const normalized = baseUrl.trim().replace(/\/+$/, "")
  if (!normalized) return undefined
  try {
    const parsed = new URL(normalized)
    if (parsed.pathname !== "" && parsed.pathname !== "/") return undefined
  } catch {
    return undefined
  }
  return `${normalized}/v1${suffix}`
}

const HTML_RESPONSE_ERROR =
  "在线 AI 返回了网页内容（text/html），请检查 Base URL 是否缺少 /v1（例如 https://example.com/v1）或路径配置有误"

const isHtmlContentType = (contentType: string) =>
  contentType.includes("text/html") || contentType.includes("application/xhtml+xml")

const looksLikeHtml = (text: string) => /^<(?:!doctype\s+html|html\b)/i.test(text.trimStart())

const looksLikeSse = (text: string) => /(?:^|\r?\n)\s*data:/m.test(text)

const redactProviderError = (value: string, apiKey: string) => {
  let sanitized = value.replace(/\s+/g, " ").trim()
  if (apiKey) sanitized = sanitized.split(apiKey).join("[REDACTED]")
  return sanitized.replace(/\b(?:sk|key)-[A-Za-z0-9._~+/-]{8,}\b/gi, "[REDACTED]").slice(0, 500)
}

const providerError = async (provider: string, response: Response, apiKey: string) => {
  let detail = ""
  try {
    const body = (await response.clone().json()) as {
      code?: unknown
      message?: unknown
      error?: { code?: unknown; message?: unknown }
    }
    const code = body.error?.code ?? body.code
    const message = body.error?.message ?? body.message
    detail = [code, message]
      .filter((item): item is string => typeof item === "string" && !!item.trim())
      .join(": ")
  } catch {
    // Non-JSON error bodies are intentionally not exposed.
  }
  const safeDetail = redactProviderError(detail, apiKey)
  return new Error(
    `${provider} 翻译请求失败（HTTP ${response.status}）${safeDetail ? `：${safeDetail}` : ""}`,
  )
}

const INLINE_CODE_INPUT_RE = /<code id="\d+">[\s\S]*?<\/code>/g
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

const mapOutsideInlineCode = (
  text: string,
  transform: (prose: string) => string,
  pattern: RegExp,
): string => {
  let out = ""
  let lastIndex = 0
  for (const match of text.matchAll(pattern)) {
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
  const payloadTexts = hasInlineCode
    ? texts.map((text) => mapOutsideInlineCode(text, escapeXmlProse, INLINE_CODE_INPUT_RE))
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
      ...(hasInlineCode ? { tag_handling: "xml", ignore_tags: ["code"] } : {}),
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS.deepl),
  })
  if (!response.ok) throw await providerError("DeepL", response, config.apiKey)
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
  return hasInlineCode
    ? strings.map((text) => mapOutsideInlineCode(text, unescapeXmlProse, INLINE_CODE_OUTPUT_RE))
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

type ReasoningEffort = "none" | "minimal" | "low" | "omit"
type OpenAIResponseBody = {
  status?: unknown
  choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }>
  output_text?: unknown
  output?: Array<{ content?: Array<{ type?: unknown; text?: unknown }> }>
}
type CompletionState = "complete" | "incomplete" | "unknown"

const REASONING_FALLBACK_ORDER: readonly ReasoningEffort[] = ["none", "minimal", "low", "omit"]
const MAX_REASONING_CACHE_ENTRIES = 64
const reasoningModeCache = new Map<string, ReasoningEffort>()
const resolvedEndpointCache = new Map<string, string>()

export const resetReasoningModeCacheForTest = () => {
  reasoningModeCache.clear()
  resolvedEndpointCache.clear()
}

const endpointCacheKey = (
  config: TranslationProviderRuntimeConfig,
  apiProtocol: "chat-completions" | "responses",
) => `${config.baseUrl.trim().replace(/\/+$/, "")}|${apiProtocol}`

const setCachedResolvedEndpoint = (key: string, url: string) => {
  resolvedEndpointCache.delete(key)
  resolvedEndpointCache.set(key, url)
  if (resolvedEndpointCache.size > MAX_REASONING_CACHE_ENTRIES) {
    const oldest = resolvedEndpointCache.keys().next().value
    if (oldest !== undefined) resolvedEndpointCache.delete(oldest)
  }
}

const reasoningCacheKey = (
  config: TranslationProviderRuntimeConfig,
  apiProtocol: "chat-completions" | "responses",
) => `${config.baseUrl.trim().replace(/\/+$/, "")}|${config.model?.trim() ?? ""}|${apiProtocol}`

const setCachedReasoningMode = (key: string, mode: ReasoningEffort) => {
  reasoningModeCache.delete(key)
  reasoningModeCache.set(key, mode)
  if (reasoningModeCache.size > MAX_REASONING_CACHE_ENTRIES) {
    const oldest = reasoningModeCache.keys().next().value
    if (oldest !== undefined) reasoningModeCache.delete(oldest)
  }
}

const isReasoningParameterError = (status: number, errorMessage: string) =>
  (status === 400 || status === 422) &&
  /\b(?:reasoning|reasoning_effort|effort)\b/i.test(errorMessage)

const extractResponsesOutputText = (body?: OpenAIResponseBody) => {
  if (!body) return undefined
  if (typeof body.output_text === "string") return body.output_text
  if (!Array.isArray(body.output)) return undefined
  const parts = body.output
    .flatMap((item) => item.content ?? [])
    .filter((item) => item.type === "output_text" && typeof item.text === "string")
    .map((item) => item.text as string)
  return parts.length > 0 ? parts.join("") : undefined
}

const hasResponsesRefusal = (body?: OpenAIResponseBody) =>
  Boolean(body?.output?.some((item) => item.content?.some((part) => part.type === "refusal")))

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

async function* readSseDataEvents(response: Response): AsyncGenerator<string> {
  if (!response.body) {
    const text = await response.text()
    let dataLines: string[] = []
    for (const rawLine of text.split(/\r?\n/)) {
      if (rawLine === "") {
        if (dataLines.length > 0) {
          yield dataLines.join("\n")
          dataLines = []
        }
        continue
      }
      if (rawLine.startsWith("data:")) {
        const value = rawLine.slice(5)
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value)
      }
    }
    if (dataLines.length > 0) yield dataLines.join("\n")
    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8")
  let buffer = ""
  let dataLines: string[] = []

  const flushLine = (rawLine: string): string | null => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line === "") {
      if (dataLines.length === 0) return null
      const eventData = dataLines.join("\n")
      dataLines = []
      return eventData
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5)
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value)
    }
    return null
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newlineIndex = buffer.indexOf("\n")
      while (newlineIndex !== -1) {
        const eventData = flushLine(buffer.slice(0, newlineIndex))
        buffer = buffer.slice(newlineIndex + 1)
        if (eventData !== null) yield eventData
        newlineIndex = buffer.indexOf("\n")
      }
    }
    buffer += decoder.decode()
    if (buffer.length > 0) {
      const eventData = flushLine(buffer)
      if (eventData !== null) yield eventData
    }
    if (dataLines.length > 0) yield dataLines.join("\n")
  } finally {
    reader.releaseLock()
  }
}

const parseOpenAIStreamResponse = async (
  response: Response,
  useResponses: boolean,
  expectedCount: number,
  apiKey: string,
): Promise<{ content: string; completionState: CompletionState }> => {
  let deltaText = ""
  let sawDelta = false
  let doneText: string | undefined
  let finalResponse: OpenAIResponseBody | undefined
  let terminalType: string | undefined
  let finishReason: string | undefined
  let refused = false
  let doneSeen = false

  const processDataItem = (trimmed: string): boolean => {
    if (!trimmed) return false
    if (trimmed === "[DONE]") {
      doneSeen = true
      return true
    }
    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (!parsed || typeof parsed !== "object") return false
      payload = parsed as Record<string, unknown>
    } catch {
      throw new TranslationJsonError("response_body")
    }

    if (useResponses) {
      const eventType = typeof payload.type === "string" ? payload.type : ""
      if (eventType === "error") throw formatStreamProviderError(payload, apiKey)
      if (eventType === "response.output_text.delta" && typeof payload.delta === "string") {
        deltaText += payload.delta
        sawDelta = true
      } else if (eventType === "response.output_text.done" && typeof payload.text === "string") {
        doneText = payload.text
      } else if (eventType === "response.refusal.delta" || eventType === "response.refusal.done") {
        refused = true
      } else if (
        eventType === "response.completed" ||
        eventType === "response.incomplete" ||
        eventType === "response.failed" ||
        eventType === "response.cancelled"
      ) {
        terminalType = eventType
        if (payload.response && typeof payload.response === "object") {
          finalResponse = payload.response as OpenAIResponseBody
        }
      }
      return false
    }

    if (payload.error) throw formatStreamProviderError(payload, apiKey)
    const choice = Array.isArray(payload.choices)
      ? (payload.choices[0] as
          | {
              finish_reason?: unknown
              delta?: { content?: unknown; refusal?: unknown }
            }
          | undefined)
      : undefined
    if (typeof choice?.delta?.content === "string") {
      deltaText += choice.delta.content
      sawDelta = true
    }
    if (typeof choice?.delta?.refusal === "string" && choice.delta.refusal.trim()) {
      refused = true
    }
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason
    }
    return false
  }

  for await (const rawData of readSseDataEvents(response)) {
    const trimmed = rawData.trim()
    if (!trimmed) continue
    try {
      if (processDataItem(trimmed)) break
    } catch (error) {
      // Tolerate proxies that emit consecutive `data:` lines without blank-line separators.
      if (error instanceof TranslationJsonError && trimmed.includes("\n")) {
        let stop = false
        for (const line of trimmed.split(/\r?\n/)) {
          if (processDataItem(line.trim())) {
            stop = true
            break
          }
        }
        if (stop) break
        continue
      }
      throw error
    }
  }

  if (useResponses) {
    if (refused || hasResponsesRefusal(finalResponse)) {
      throw new TranslationResponseError("refused_output", expectedCount)
    }
    if (
      terminalType === "response.failed" ||
      terminalType === "response.cancelled" ||
      finalResponse?.status === "failed" ||
      finalResponse?.status === "cancelled"
    ) {
      throw new TranslationResponseError("failed_output", expectedCount)
    }
    const completionState: CompletionState =
      terminalType === "response.incomplete" ||
      (typeof finalResponse?.status === "string" &&
        ["incomplete", "in_progress", "queued"].includes(finalResponse.status))
        ? "incomplete"
        : terminalType === "response.completed" || finalResponse?.status === "completed" || doneSeen
          ? "complete"
          : "unknown"
    if (completionState === "incomplete") {
      throw new TranslationResponseError("incomplete_output", expectedCount)
    }
    const content = sawDelta
      ? deltaText
      : (doneText ?? extractResponsesOutputText(finalResponse) ?? "")
    if (
      !sawDelta &&
      doneText === undefined &&
      extractResponsesOutputText(finalResponse) === undefined
    ) {
      throw new TranslationResponseError("empty_output", expectedCount)
    }
    return { content, completionState }
  }

  if (refused || finishReason === "content_filter") {
    throw new TranslationResponseError("refused_output", expectedCount)
  }
  const completionState: CompletionState =
    finishReason === "length"
      ? "incomplete"
      : finishReason === "stop" || doneSeen
        ? "complete"
        : "unknown"
  if (completionState === "incomplete") {
    throw new TranslationResponseError("incomplete_output", expectedCount)
  }
  if (!sawDelta) {
    throw new TranslationResponseError("empty_output", expectedCount)
  }
  return { content: deltaText, completionState }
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
  const targetLanguage = OPENAI_TARGET_LANGUAGE_MAP[language]
  const sharedGuidance = [
    "Produce natural, accurate, idiomatic translations that fit the domain context; avoid literal word-for-word mistranslations of technical or domain terminology and idioms.",
    'If "context" ("articleTitle", "previousParagraph") is provided in the JSON input, use it only as read-only background to disambiguate terminology and tone—never translate or include any part of "context" in the output.',
    'If "glossary" is provided in the JSON input, each rule has "source", "target", and optional "when". Apply "target" only when the rule\'s "when" scenario matches the actual meaning in this text (if "when" does not fit the context, such as food versus software, translate normally according to context).',
    'If the input contains inline code placeholders like <code id="0">...</code>, preserve every <code id="N">...</code> tag with its exact id and unmodified inner code text; you may reorder surrounding prose naturally around them.',
  ]
  const systemPrompt = singleText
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
    ...(singleText ? { text: texts[0] } : { texts }),
  })
  const apiProtocol = config.apiProtocol === "responses" ? "responses" : "chat-completions"
  const useResponses = apiProtocol === "responses"
  const suffix = useResponses ? "/responses" : "/chat/completions"
  const directUrl = endpoint(config.baseUrl, suffix)
  const v1Url = v1FallbackEndpoint(config.baseUrl, suffix)
  const epKey = endpointCacheKey(config, apiProtocol)
  let targetUrl = resolvedEndpointCache.get(epKey) ?? directUrl
  let triedV1Fallback = !v1Url || targetUrl === v1Url
  const cacheKey = reasoningCacheKey(config, apiProtocol)
  const preferredMode = reasoningModeCache.get(cacheKey) ?? "none"
  const startIndex = REASONING_FALLBACK_ORDER.indexOf(preferredMode)
  const modes = REASONING_FALLBACK_ORDER.slice(startIndex === -1 ? 0 : startIndex)
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS["openai-compatible"])

  let response: Response | undefined
  let activeMode: ReasoningEffort = modes[0]!
  for (let index = 0; index < modes.length; index += 1) {
    const mode = modes[index]!
    activeMode = mode
    const candidate = await fetchImpl(targetUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
      },
      body: JSON.stringify(
        useResponses
          ? {
              model: config.model.trim(),
              instructions: systemPrompt,
              input: userPrompt,
              stream: true,
              ...(mode === "omit" ? {} : { reasoning: { effort: mode } }),
            }
          : {
              model: config.model.trim(),
              temperature: 0,
              stream: true,
              ...(mode === "omit" ? {} : { reasoning_effort: mode }),
              messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userPrompt },
              ],
            },
      ),
      signal,
    })
    const candidateContentType = candidate.headers.get("content-type")?.toLowerCase() ?? ""
    const isHtml = isHtmlContentType(candidateContentType)
    if (
      !triedV1Fallback &&
      v1Url &&
      ((candidate.ok && isHtml) || candidate.status === 404 || candidate.status === 405)
    ) {
      await candidate.body?.cancel().catch(() => {})
      targetUrl = v1Url
      triedV1Fallback = true
      index -= 1
      continue
    }
    if (candidate.ok) {
      if (isHtml) {
        await candidate.body?.cancel().catch(() => {})
        throw new Error(HTML_RESPONSE_ERROR)
      }
      if (targetUrl === v1Url && v1Url) {
        setCachedResolvedEndpoint(epKey, v1Url)
      }
      response = candidate
      setCachedReasoningMode(cacheKey, activeMode)
      break
    }
    if (
      targetUrl === v1Url &&
      v1Url &&
      !isHtml &&
      candidate.status !== 404 &&
      candidate.status !== 405
    ) {
      setCachedResolvedEndpoint(epKey, v1Url)
    }
    const err = await providerError("在线 AI", candidate, config.apiKey)
    const hasNext = index + 1 < modes.length
    if (hasNext && isReasoningParameterError(candidate.status, err.message)) {
      continue
    }
    throw err
  }
  if (!response) throw new Error("在线 AI 翻译请求失败")

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  const { content, completionState } = contentType.includes("text/event-stream")
    ? await parseOpenAIStreamResponse(response, useResponses, texts.length, config.apiKey)
    : await parseOpenAIJsonResponse(response, useResponses, texts.length, config.apiKey)

  if (singleText) {
    if (texts[0]!.trim() && !content.trim()) {
      throw new TranslationResponseError("empty_output", 1)
    }
    // A single result has no slot ambiguity. Do not make its punctuation obey JSON syntax.
    return [content]
  }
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
  if (translations.some((item) => typeof item !== "string")) {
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
    const result =
      language === "zh-CN"
        ? rawResult.map((item) =>
            requestContext?.hasInlineCode
              ? mapOutsideInlineCode(item, convertTraditionalToSimplified, INLINE_CODE_OUTPUT_RE)
              : convertTraditionalToSimplified(item),
          )
        : rawResult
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
