import type { SupportedActionLanguage, TranslationApiProtocol } from "@suhui/shared"

import type { TranslationProviderRuntimeConfig } from "~/application/translation/provider"
import { convertTraditionalToSimplified } from "~/application/translation/zh-script"
import { store } from "~/lib/store"
import { logger } from "~/logger"
import { getMainRuntime, hasMainRuntime } from "~/runtime/registry"

import type { OpenAIResponseBody } from "../ai/openai-transport"
import {
  extractResponsesOutputText,
  hasResponsesRefusal,
  HTML_RESPONSE_ERROR,
  looksLikeHtml,
  looksLikeSse,
  readOpenAIStream,
  requestOpenAI,
  stripThinking,
} from "../ai/openai-transport"

export { resetOpenAITransportCacheForTest as resetVocabAiTransportCacheForTest } from "../ai/openai-transport"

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

async function parseSseText(
  response: Response,
  useResponses: boolean,
  apiKey: string,
): Promise<string> {
  const { content, completionState, failed, refused } = await readOpenAIStream(
    response,
    useResponses,
    () => new VocabAiExplainResponseError("在线 AI 流式响应包含无效 JSON"),
    (payload) => {
      const nested = (payload.error as { message?: unknown } | undefined)?.message
      const message = typeof nested === "string" ? nested : payload.message
      const safe = sanitizeAiErrorMessage(typeof message === "string" ? message : "", apiKey)
      return new VocabAiExplainResponseError(`在线 AI 语境解析流式失败${safe ? `：${safe}` : ""}`)
    },
  )
  if (refused) throw new VocabAiExplainResponseError("在线 AI 拒绝生成语境解析")
  if (failed) throw new VocabAiExplainResponseError("在线 AI 报告语境解析生成失败")
  if (completionState === "incomplete")
    throw new VocabAiExplainResponseError("在线 AI 报告语境解析未完成")
  if (!content?.trim()) throw new VocabAiExplainResponseError("在线 AI 返回了空的语境解析")
  return content
}

async function parseOpenAIResponseContent(
  response: Response,
  useResponses: boolean,
  apiKey: string,
): Promise<string> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  if (contentType.includes("text/event-stream")) return parseSseText(response, useResponses, apiKey)
  const rawText = await response.text()

  if (looksLikeHtml(rawText)) {
    throw new VocabAiExplainResponseError(HTML_RESPONSE_ERROR)
  }

  let body: OpenAIResponseBody
  try {
    body = JSON.parse(rawText) as OpenAIResponseBody
  } catch {
    if (looksLikeSse(rawText)) {
      return parseSseText(new Response(rawText), useResponses, apiKey)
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
  const text = stripThinking(raw).trim()
  try {
    return JSON.parse(text) as unknown
  } catch {
    // Fenced or annotated output can contain braces in prose and quoted strings.
    let depth = 0
    let start = 0
    let quoted = false
    let fallbackObject: Record<string, unknown> | undefined
    for (let i = 0; i < text.length; i++) {
      const char = text[i]
      if (quoted) {
        if (char === "\\") i++
        else if (char === '"') quoted = false
      } else if (char === "{") {
        if (depth++ === 0) start = i
      } else if (depth && char === '"') {
        quoted = true
      } else if (depth && char === "}" && --depth === 0) {
        try {
          const candidate = JSON.parse(text.slice(start, i + 1)) as unknown
          if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
            if ("contextMeaning" in candidate || "examples" in candidate) return candidate
            fallbackObject ??= candidate as Record<string, unknown>
          }
        } catch {
          // A balanced pair in the surrounding prose need not be JSON.
        }
      }
    }
    if (fallbackObject) return fallbackObject
    throw new SyntaxError("No JSON object found")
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

  const startedAt = performance.now()
  try {
    const response = await requestOpenAI(config, {
      systemPrompt,
      userPrompt: userPayload,
      temperature: 0.2,
      jsonObject: true,
      fetchImpl,
      signal: AbortSignal.timeout(timeoutMs),
      httpError: (status, detail) => {
        const safe = sanitizeAiErrorMessage(detail, config.apiKey)
        return new Error(`AI 语境解析请求失败（HTTP ${status}）${safe ? `：${safe}` : ""}`)
      },
      htmlError: () => new VocabAiExplainResponseError(HTML_RESPONSE_ERROR),
    })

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
