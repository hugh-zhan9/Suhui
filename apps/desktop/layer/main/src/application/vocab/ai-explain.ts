import type { SupportedActionLanguage, TranslationApiProtocol } from "@suhui/shared"

import type { TranslationProviderRuntimeConfig } from "~/application/translation/provider"
import { convertTraditionalToSimplified } from "~/application/translation/zh-script"
import { store } from "~/lib/store"
import { logger } from "~/logger"
import { getMainRuntime, hasMainRuntime } from "~/runtime/registry"

export interface ExplainInContextInput {
  term: string
  sentence: string
  paragraph?: string
  lang: string
  targetLanguage: SupportedActionLanguage
}

export interface AiContextExplanation {
  contextMeaning: string
  slangOrNuance?: string
  grammarNotes?: string
  examples: string[]
  rawMarkdown: string
}

export interface ExplainInContextOptions {
  config?: {
    baseUrl?: string
    apiKey?: string
    model?: string
    apiProtocol?: TranslationApiProtocol
  }
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
}

export class VocabAiExplainInputError extends Error {
  override name = "VocabAiExplainInputError"
  readonly statusCode = 400
  readonly code = "INVALID_VOCAB_EXPLAIN_PAYLOAD"
}

export class VocabAiExplainConfigError extends Error {
  override name = "VocabAiExplainConfigError"
  readonly statusCode = 400
  readonly code = "AI_PROVIDER_UNCONFIGURED"
}

export class VocabAiExplainResponseError extends Error {
  override name = "VocabAiExplainResponseError"
}

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TERM_LENGTH = 200
const MAX_SENTENCE_LENGTH = 4_000
const MAX_PARAGRAPH_LENGTH = 12_000

const TARGET_LANGUAGE_LABELS: Record<SupportedActionLanguage, string> = {
  en: "English (en-US)",
  ja: "Japanese (ja)",
  "zh-CN": "Simplified Chinese (zh-CN)",
  "zh-TW": "Traditional Chinese (zh-TW)",
  "fr-FR": "French (fr-FR)",
}

const SUPPORTED_TARGET_LANGUAGES = new Set<string>(Object.keys(TARGET_LANGUAGE_LABELS))

const HTML_RESPONSE_ERROR =
  "在线 AI 返回了网页内容（text/html），请检查 Base URL 是否缺少 /v1（例如 https://example.com/v1）或路径配置有误"

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "")
  return (
    normalized === "localhost" ||
    normalized === "[::1]" ||
    normalized === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  )
}

function normalizeBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new VocabAiExplainConfigError("在线 AI Base URL 无效")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new VocabAiExplainConfigError("在线 AI Base URL 必须使用 HTTP 或 HTTPS")
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new VocabAiExplainConfigError("在线 AI 服务必须使用 HTTPS；HTTP 仅允许本机回环地址")
  }
  if (url.username || url.password) {
    throw new VocabAiExplainConfigError("在线 AI Base URL 不得包含用户名或密码")
  }
  url.hash = ""
  url.search = ""
  return url.toString().replace(/\/+$/, "")
}

function endpoint(baseUrl: string, suffix: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "")
  return normalized.endsWith(suffix) ? normalized : `${normalized}${suffix}`
}

function v1FallbackEndpoint(baseUrl: string, suffix: string): string | undefined {
  const normalized = baseUrl.trim().replace(/\/+$/, "")
  try {
    const parsed = new URL(normalized)
    if (parsed.pathname !== "" && parsed.pathname !== "/") return undefined
  } catch {
    return undefined
  }
  return `${normalized}/v1${suffix}`
}

export function sanitizeAiErrorMessage(value: string, apiKey: string): string {
  let sanitized = value.replaceAll(/\s+/g, " ").trim()
  if (apiKey) {
    sanitized = sanitized.split(apiKey).join("[REDACTED]")
    const encoded = encodeURIComponent(apiKey)
    if (encoded && encoded !== apiKey) {
      sanitized = sanitized.split(encoded).join("[REDACTED]")
    }
  }
  sanitized = sanitized
    .replaceAll(/\bBearer\s+[\w.~+/-]{4,}\b/gi, "Bearer [REDACTED]")
    .replaceAll(/\b(?:sk|key|api|tok)-[\w.~+/-]{6,}\b/gi, "[REDACTED]")
    .replaceAll(/\bAIza[\w-]{16,}\b/g, "[REDACTED]")
    .replaceAll(/([?&](?:api_?key|key|token)=)[^&\s]+/gi, "$1[REDACTED]")
  return sanitized.slice(0, 400)
}

function isHtmlContentType(contentType: string): boolean {
  return contentType.includes("text/html") || contentType.includes("application/xhtml+xml")
}

function looksLikeHtml(text: string): boolean {
  return /^<(?:!doctype\s+html|html\b)/i.test(text.trimStart())
}

function looksLikeSse(text: string): boolean {
  return /(?:^|\r?\n)\s*data:/m.test(text)
}

async function formatHttpProviderError(response: Response, apiKey: string): Promise<Error> {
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
    // Non-JSON error bodies are intentionally not exposed verbatim.
  }
  const safeDetail = sanitizeAiErrorMessage(detail, apiKey)
  return new Error(
    `AI 语境解析请求失败（HTTP ${response.status}）${safeDetail ? `：${safeDetail}` : ""}`,
  )
}

/**
 * Resolve the configured OpenAI-compatible AI provider from Suhui's shared
 * `translationProviderConfig` store, decrypting the API key via `MainRuntime`.
 */
export function resolveConfiguredOpenAIProvider(
  override?: ExplainInContextOptions["config"],
): TranslationProviderRuntimeConfig & { provider: "openai-compatible"; model: string } {
  const stored = hasMainRuntime()
    ? store.get("translationProviderConfig")?.openAICompatible
    : undefined

  const rawBaseUrl = override?.baseUrl ?? stored?.baseUrl ?? ""
  const rawModel = override?.model ?? stored?.model ?? ""
  const apiProtocol: TranslationApiProtocol =
    (override?.apiProtocol ?? stored?.apiProtocol) === "responses"
      ? "responses"
      : "chat-completions"

  const normalizedBaseUrl = rawBaseUrl.trim() ? normalizeBaseUrl(rawBaseUrl) : ""

  let apiKey = override?.apiKey?.trim() ?? ""
  if (!apiKey && stored?.encryptedApiKey && normalizedBaseUrl) {
    // Only reuse stored API key when targeting the same origin as the stored config.
    let sameOrigin = !override?.baseUrl
    if (override?.baseUrl && stored.baseUrl?.trim()) {
      try {
        sameOrigin = new URL(normalizedBaseUrl).origin === new URL(stored.baseUrl.trim()).origin
      } catch {
        sameOrigin = false
      }
    }
    if (sameOrigin) {
      const runtime = getMainRuntime()
      if (!runtime.isSecretEncryptionAvailable()) {
        throw new VocabAiExplainConfigError("当前系统无法读取在线 AI API Key")
      }
      apiKey = runtime.decryptSecret(stored.encryptedApiKey).trim()
    }
  }

  if (!normalizedBaseUrl || !rawModel.trim() || !apiKey) {
    throw new VocabAiExplainConfigError(
      "AI 语境解析需要先在翻译设置中配置在线 AI（OpenAI-compatible）的 Base URL、模型与 API Key",
    )
  }

  return {
    provider: "openai-compatible",
    baseUrl: normalizedBaseUrl,
    apiKey,
    model: rawModel.trim(),
    apiProtocol,
  }
}

type OpenAIResponseBody = {
  status?: unknown
  choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }>
  output_text?: unknown
  output?: Array<{ content?: Array<{ type?: unknown; text?: unknown }> }>
}

function extractResponsesOutputText(body?: OpenAIResponseBody): string | undefined {
  if (!body) return undefined
  if (typeof body.output_text === "string") return body.output_text
  if (!Array.isArray(body.output)) return undefined
  const parts = body.output
    .flatMap((item) => item.content ?? [])
    .filter((item) => item.type === "output_text" && typeof item.text === "string")
    .map((item) => item.text as string)
  return parts.length > 0 ? parts.join("") : undefined
}

function hasResponsesRefusal(body?: OpenAIResponseBody): boolean {
  return Boolean(
    body?.output?.some((item) => item.content?.some((part) => part.type === "refusal")),
  )
}

function parseSseText(rawText: string, useResponses: boolean, apiKey: string): string {
  let deltaText = ""
  let sawDelta = false
  let doneText: string | undefined
  let finalResponse: OpenAIResponseBody | undefined
  let terminalType: string | undefined
  let finishReason: string | undefined
  let refused = false

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") continue

    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(data) as unknown
      if (!parsed || typeof parsed !== "object") continue
      payload = parsed as Record<string, unknown>
    } catch {
      throw new VocabAiExplainResponseError("在线 AI 流式响应包含无效 JSON")
    }

    if (useResponses) {
      const eventType = typeof payload.type === "string" ? payload.type : ""
      if (eventType === "error") {
        const msg =
          typeof (payload.error as { message?: unknown } | undefined)?.message === "string"
            ? (payload.error as { message: string }).message
            : typeof payload.message === "string"
              ? payload.message
              : ""
        const safe = sanitizeAiErrorMessage(msg, apiKey)
        throw new VocabAiExplainResponseError(`在线 AI 语境解析流式失败${safe ? `：${safe}` : ""}`)
      }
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
      continue
    }

    if (payload.error) {
      const msg =
        typeof (payload.error as { message?: unknown }).message === "string"
          ? (payload.error as { message: string }).message
          : ""
      const safe = sanitizeAiErrorMessage(msg, apiKey)
      throw new VocabAiExplainResponseError(`在线 AI 语境解析流式失败${safe ? `：${safe}` : ""}`)
    }
    const choice = Array.isArray(payload.choices)
      ? (payload.choices[0] as
          | { finish_reason?: unknown; delta?: { content?: unknown; refusal?: unknown } }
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
  }

  if (useResponses) {
    if (refused || hasResponsesRefusal(finalResponse)) {
      throw new VocabAiExplainResponseError("在线 AI 拒绝生成语境解析")
    }
    if (
      terminalType === "response.failed" ||
      terminalType === "response.cancelled" ||
      finalResponse?.status === "failed" ||
      finalResponse?.status === "cancelled"
    ) {
      throw new VocabAiExplainResponseError("在线 AI 报告语境解析生成失败")
    }
    if (
      terminalType === "response.incomplete" ||
      (typeof finalResponse?.status === "string" &&
        ["incomplete", "in_progress", "queued"].includes(finalResponse.status))
    ) {
      throw new VocabAiExplainResponseError("在线 AI 报告语境解析未完成")
    }
    const content = sawDelta
      ? deltaText
      : (doneText ?? extractResponsesOutputText(finalResponse) ?? "")
    if (!content.trim()) {
      throw new VocabAiExplainResponseError("在线 AI 返回了空的语境解析")
    }
    return content
  }

  if (refused || finishReason === "content_filter") {
    throw new VocabAiExplainResponseError("在线 AI 拒绝生成语境解析")
  }
  if (finishReason === "length") {
    throw new VocabAiExplainResponseError("在线 AI 报告语境解析未完成")
  }
  if (!sawDelta || !deltaText.trim()) {
    throw new VocabAiExplainResponseError("在线 AI 返回了空的语境解析")
  }
  return deltaText
}

async function parseOpenAIResponseContent(
  response: Response,
  useResponses: boolean,
  apiKey: string,
): Promise<string> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  const rawText = await response.text()

  if (isHtmlContentType(contentType) || looksLikeHtml(rawText)) {
    throw new VocabAiExplainResponseError(HTML_RESPONSE_ERROR)
  }
  if (contentType.includes("text/event-stream")) {
    return parseSseText(rawText, useResponses, apiKey)
  }

  let body: OpenAIResponseBody
  try {
    body = JSON.parse(rawText) as OpenAIResponseBody
  } catch {
    if (looksLikeSse(rawText)) {
      return parseSseText(rawText, useResponses, apiKey)
    }
    throw new VocabAiExplainResponseError("在线 AI 返回的 HTTP 响应不是有效的 JSON")
  }

  const refused = useResponses
    ? hasResponsesRefusal(body)
    : body.choices?.[0]?.finish_reason === "content_filter" ||
      (typeof body.choices?.[0]?.message?.refusal === "string" &&
        !!body.choices[0].message.refusal.trim())
  if (refused) throw new VocabAiExplainResponseError("在线 AI 拒绝生成语境解析")

  if (useResponses && (body.status === "failed" || body.status === "cancelled")) {
    throw new VocabAiExplainResponseError("在线 AI 报告语境解析生成失败")
  }
  const incomplete = useResponses
    ? typeof body.status === "string" &&
      ["incomplete", "in_progress", "queued"].includes(body.status)
    : body.choices?.[0]?.finish_reason === "length"
  if (incomplete) {
    throw new VocabAiExplainResponseError("在线 AI 报告语境解析未完成")
  }

  const content = useResponses
    ? extractResponsesOutputText(body)
    : body.choices?.[0]?.message?.content
  if (typeof content !== "string" || !content.trim()) {
    throw new VocabAiExplainResponseError("在线 AI 返回了空的语境解析")
  }
  return content
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim()
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    // Allow a single outer markdown JSON code fence
    const fenced = trimmed.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i)
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim()) as unknown
    }
    const start = trimmed.indexOf("{")
    const end = trimmed.lastIndexOf("}")
    if (start === -1 || end <= start) {
      throw new SyntaxError("No JSON object found")
    }
    return JSON.parse(trimmed.slice(start, end + 1)) as unknown
  }
}

function buildExplanationMarkdown(
  fields: Omit<AiContextExplanation, "rawMarkdown">,
  targetLanguage: SupportedActionLanguage,
): string {
  const isZh = targetLanguage === "zh-CN" || targetLanguage === "zh-TW"
  const sections: string[] = [
    isZh
      ? `### 语境释义\n${fields.contextMeaning}`
      : `### Context Meaning\n${fields.contextMeaning}`,
  ]
  if (fields.slangOrNuance) {
    sections.push(
      isZh
        ? `### 俚语与细微含义\n${fields.slangOrNuance}`
        : `### Slang & Nuance\n${fields.slangOrNuance}`,
    )
  }
  if (fields.grammarNotes) {
    sections.push(
      isZh
        ? `### 搭配与句法\n${fields.grammarNotes}`
        : `### Grammar & Collocations\n${fields.grammarNotes}`,
    )
  }
  if (fields.examples.length > 0) {
    const bulletList = fields.examples.map((ex) => `- ${ex}`).join("\n")
    sections.push(isZh ? `### 例句\n${bulletList}` : `### Examples\n${bulletList}`)
  }
  return sections.join("\n\n")
}

export function validateAiExplanationPayload(
  rawContent: string,
  targetLanguage: SupportedActionLanguage,
): AiContextExplanation {
  let parsed: unknown
  try {
    parsed = extractJsonObject(rawContent)
  } catch {
    throw new VocabAiExplainResponseError("在线 AI 返回的语境解析不是有效的 JSON 结构")
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new VocabAiExplainResponseError("在线 AI 返回的语境解析格式无效（需要 JSON 对象）")
  }

  const record = parsed as Record<string, unknown>
  if (typeof record.contextMeaning !== "string" || !record.contextMeaning.trim()) {
    throw new VocabAiExplainResponseError("在线 AI 返回的语境解析缺少有效的 contextMeaning 字段")
  }

  if (
    record.slangOrNuance !== undefined &&
    record.slangOrNuance !== null &&
    typeof record.slangOrNuance !== "string"
  ) {
    throw new VocabAiExplainResponseError("在线 AI 返回的 slangOrNuance 字段必须为字符串")
  }
  if (
    record.grammarNotes !== undefined &&
    record.grammarNotes !== null &&
    typeof record.grammarNotes !== "string"
  ) {
    throw new VocabAiExplainResponseError("在线 AI 返回的 grammarNotes 字段必须为字符串")
  }
  if (!Array.isArray(record.examples) || record.examples.some((item) => typeof item !== "string")) {
    throw new VocabAiExplainResponseError("在线 AI 返回的 examples 字段必须为字符串数组")
  }

  const normalizeText = (value: string) =>
    targetLanguage === "zh-CN" ? convertTraditionalToSimplified(value.trim()) : value.trim()

  const contextMeaning = normalizeText(record.contextMeaning)
  const slangOrNuance =
    typeof record.slangOrNuance === "string" && record.slangOrNuance.trim()
      ? normalizeText(record.slangOrNuance)
      : undefined
  const grammarNotes =
    typeof record.grammarNotes === "string" && record.grammarNotes.trim()
      ? normalizeText(record.grammarNotes)
      : undefined
  const examples = record.examples
    .map((item) => normalizeText(item as string))
    .filter(Boolean)
    .slice(0, 5)

  const structured: Omit<AiContextExplanation, "rawMarkdown"> = {
    contextMeaning,
    ...(slangOrNuance ? { slangOrNuance } : {}),
    ...(grammarNotes ? { grammarNotes } : {}),
    examples,
  }

  return {
    ...structured,
    rawMarkdown: buildExplanationMarkdown(structured, targetLanguage),
  }
}

function validateExplainInput(input: ExplainInContextInput) {
  if (!input || typeof input !== "object") {
    throw new VocabAiExplainInputError("AI 语境解析参数无效")
  }
  if (typeof input.term !== "string" || !input.term.trim()) {
    throw new VocabAiExplainInputError("待解析词条不能为空")
  }
  if (input.term.trim().length > MAX_TERM_LENGTH) {
    throw new VocabAiExplainInputError(`待解析词条不能超过 ${MAX_TERM_LENGTH} 个字符`)
  }
  if (typeof input.sentence !== "string" || !input.sentence.trim()) {
    throw new VocabAiExplainInputError("原句上下文不能为空")
  }
  if (input.sentence.length > MAX_SENTENCE_LENGTH) {
    throw new VocabAiExplainInputError(`原句上下文不能超过 ${MAX_SENTENCE_LENGTH} 个字符`)
  }
  if (input.paragraph !== undefined) {
    if (typeof input.paragraph !== "string") {
      throw new VocabAiExplainInputError("段落上下文必须为字符串")
    }
    if (input.paragraph.length > MAX_PARAGRAPH_LENGTH) {
      throw new VocabAiExplainInputError(`段落上下文不能超过 ${MAX_PARAGRAPH_LENGTH} 个字符`)
    }
  }
  if (typeof input.lang !== "string" || !input.lang.trim()) {
    throw new VocabAiExplainInputError("源语言代码不能为空")
  }
  if (!SUPPORTED_TARGET_LANGUAGES.has(input.targetLanguage)) {
    throw new VocabAiExplainInputError("不支持的目标解释语言")
  }
}

/**
 * Explain a word/phrase in its real reading sentence/paragraph context using
 * Suhui's configured OpenAI-compatible AI provider.
 */
export async function explainInContext(
  input: ExplainInContextInput,
  options: ExplainInContextOptions = {},
): Promise<AiContextExplanation> {
  validateExplainInput(input)

  const config = resolveConfiguredOpenAIProvider(options.config)
  const fetchImpl: typeof globalThis.fetch =
    options.fetchImpl ??
    (hasMainRuntime()
      ? (req, init) => getMainRuntime().fetchTranslation(req, init)
      : globalThis.fetch)

  const targetLanguageLabel = TARGET_LANGUAGE_LABELS[input.targetLanguage]
  const useResponses = config.apiProtocol === "responses"
  const suffix = useResponses ? "/responses" : "/chat/completions"
  const directUrl = endpoint(config.baseUrl, suffix)
  const fallbackUrl = v1FallbackEndpoint(config.baseUrl, suffix)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const systemPrompt = [
    `You are a concise, precise language-learning tutor explaining a word or expression in its real reading context.`,
    `Write all explanations in ${targetLanguageLabel}. Keep example sentences natural in the source language (${input.lang}) with brief translations in ${targetLanguageLabel} if helpful.`,
    `Return ONLY a single valid JSON object with these exact keys:`,
    `- "contextMeaning": string (required, accurate meaning in THIS specific sentence, especially for polysemous words or figurative usage)`,
    `- "slangOrNuance": string (optional, explain slang, idiom, register, tone, or cultural meme if relevant; omit or empty string if plain literal usage)`,
    `- "grammarNotes": string (optional, key collocation, phrasal verb structure, or grammatical role in this sentence)`,
    `- "examples": string[] (required, 1 to 2 natural, idiomatic example sentences demonstrating the same sense)`,
    `Do not wrap the JSON in markdown commentary outside the JSON object.`,
  ].join(" ")

  const userPayload = JSON.stringify({
    term: input.term.trim(),
    sourceLanguage: input.lang.trim(),
    targetLanguage: targetLanguageLabel,
    sentence: input.sentence.trim(),
    ...(input.paragraph?.trim() ? { paragraph: input.paragraph.trim() } : {}),
  })

  const buildRequestInit = (): RequestInit => ({
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(
      useResponses
        ? {
            model: config.model,
            instructions: systemPrompt,
            input: userPayload,
          }
        : {
            model: config.model,
            temperature: 0.2,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPayload },
            ],
          },
    ),
    signal: AbortSignal.timeout(timeoutMs),
  })

  const startedAt = performance.now()
  try {
    let response = await fetchImpl(directUrl, buildRequestInit())
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
    if (
      fallbackUrl &&
      ((response.ok && isHtmlContentType(contentType)) ||
        response.status === 404 ||
        response.status === 405)
    ) {
      await response.body?.cancel().catch(() => {})
      response = await fetchImpl(fallbackUrl, buildRequestInit())
    }

    if (!response.ok) {
      throw await formatHttpProviderError(response, config.apiKey)
    }

    const content = await parseOpenAIResponseContent(response, useResponses, config.apiKey)
    const explanation = validateAiExplanationPayload(content, input.targetLanguage)

    if (hasMainRuntime()) {
      try {
        logger.info(
          "[vocab-ai-explain]",
          JSON.stringify({
            event: "completed",
            protocol: config.apiProtocol,
            lang: input.lang,
            targetLanguage: input.targetLanguage,
            elapsedMs: Math.round(performance.now() - startedAt),
          }),
        )
      } catch {
        // Logging must never break explanation results.
      }
    }

    return explanation
  } catch (error) {
    if (
      error instanceof VocabAiExplainInputError ||
      error instanceof VocabAiExplainConfigError ||
      error instanceof VocabAiExplainResponseError
    ) {
      throw error
    }

    const rawMessage = error instanceof Error ? error.message : String(error)
    const safeMessage = sanitizeAiErrorMessage(rawMessage, config.apiKey)
    if (error instanceof Error && error.name === "TimeoutError") {
      const timeoutError = new Error(`AI 语境解析请求超时（${Math.round(timeoutMs / 1000)} 秒）`)
      timeoutError.name = "TimeoutError"
      throw timeoutError
    }
    throw new Error(safeMessage || "AI 语境解析请求失败")
  }
}
