import type { TranslationApiProtocol } from "@suhui/shared"

export const endpoint = (baseUrl: string, suffix: string) => {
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

export const HTML_RESPONSE_ERROR =
  "在线 AI 返回了网页内容（text/html），请检查 Base URL 是否缺少 /v1（例如 https://example.com/v1）或路径配置有误"

const isHtmlContentType = (contentType: string) =>
  contentType.includes("text/html") || contentType.includes("application/xhtml+xml")

export const looksLikeHtml = (text: string) =>
  /^<(?:!doctype\s+html|html\b)/i.test(text.trimStart())

export const looksLikeSse = (text: string) => /(?:^|\r?\n)\s*data:/m.test(text)

type ReasoningEffort = "none" | "minimal" | "low" | "omit"
export type OpenAIResponseBody = {
  status?: unknown
  choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }>
  output_text?: unknown
  output?: Array<{ content?: Array<{ type?: unknown; text?: unknown }> }>
}
export const extractResponsesOutputText = (body?: OpenAIResponseBody) => {
  if (!body) return undefined
  if (typeof body.output_text === "string") return body.output_text
  if (!Array.isArray(body.output)) return undefined
  const parts = body.output
    .flatMap((item) => item.content ?? [])
    .filter((item) => item.type === "output_text" && typeof item.text === "string")
    .map((item) => item.text as string)
  return parts.length > 0 ? parts.join("") : undefined
}

export const hasResponsesRefusal = (body?: OpenAIResponseBody) =>
  Boolean(body?.output?.some((item) => item.content?.some((part) => part.type === "refusal")))

export const stripThinking = (value: string, preserveLiteral = false) =>
  preserveLiteral ? value : value.replace(/^(?:\s*<think(?:\s[^>]*)?>[\s\S]*?<\/think>\s*)+/i, "")

const REASONING_FALLBACK_ORDER: readonly ReasoningEffort[] = ["none", "minimal", "low", "omit"]
const reasoningModeCache = new Map<string, ReasoningEffort>()
const resolvedEndpointCache = new Map<string, string>()
const jsonObjectUnsupportedCache = new Map<string, boolean>()

export const resetOpenAITransportCacheForTest = () => {
  reasoningModeCache.clear()
  resolvedEndpointCache.clear()
  jsonObjectUnsupportedCache.clear()
}

const cache = <T>(entries: Map<string, T>, key: string, value: T) => {
  entries.delete(key)
  entries.set(key, value)
  if (entries.size > 64) entries.delete(entries.keys().next().value!)
}

const lookup = <T>(entries: Map<string, T>, key: string) => {
  const value = entries.get(key)
  if (value !== undefined) cache(entries, key, value)
  return value
}

export const readProviderError = async (response: Response) => {
  let raw = ""
  try {
    raw = await response.text()
    const body = JSON.parse(raw) as {
      code?: unknown
      message?: unknown
      error?: { code?: unknown; message?: unknown }
    }
    const detail = [body.error?.code ?? body.code, body.error?.message ?? body.message]
      .filter((item): item is string => typeof item === "string" && !!item.trim())
      .join(": ")
    return { raw, detail }
  } catch {
    // Only allowlisted JSON fields are suitable for display, after redaction.
    return { raw, detail: "" }
  }
}

export const requestOpenAI = async (
  config: { baseUrl: string; apiKey: string; model?: string; apiProtocol?: TranslationApiProtocol },
  options: {
    systemPrompt: string
    userPrompt: string
    temperature: number
    jsonObject?: boolean
    fetchImpl: typeof globalThis.fetch
    signal: AbortSignal
    httpError: (status: number, detail: string) => Error
    htmlError: () => Error
  },
) => {
  const useResponses = config.apiProtocol === "responses"
  const suffix = useResponses ? "/responses" : "/chat/completions"
  const directUrl = endpoint(config.baseUrl, suffix)
  const v1Url = v1FallbackEndpoint(config.baseUrl, suffix)
  const model = config.model!.trim()
  const key = `${directUrl}|${model}`
  let url = lookup(resolvedEndpointCache, directUrl) ?? directUrl
  let mode = lookup(reasoningModeCache, key) ?? "none"
  let jsonObject = !useResponses && options.jsonObject && !lookup(jsonObjectUnsupportedCache, key)
  while (true) {
    const response = await options.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
      },
      body: JSON.stringify({
        model,
        stream: true,
        ...(useResponses
          ? {
              instructions: options.systemPrompt,
              input: options.userPrompt,
              ...(mode === "omit" ? {} : { reasoning: { effort: mode } }),
            }
          : {
              temperature: options.temperature,
              messages: [
                { role: "system", content: options.systemPrompt },
                { role: "user", content: options.userPrompt },
              ],
              ...(mode === "omit" ? {} : { reasoning_effort: mode }),
              ...(jsonObject ? { response_format: { type: "json_object" } } : {}),
            }),
      }),
      signal: options.signal,
    })
    const html = isHtmlContentType(response.headers.get("content-type")?.toLowerCase() ?? "")
    const missing = response.status === 404 || response.status === 405
    if (v1Url && url !== v1Url && ((response.ok && html) || missing)) {
      await response.body?.cancel().catch(() => {})
      url = v1Url
      continue
    }
    if (url === v1Url && !html && !missing) cache(resolvedEndpointCache, directUrl, url)
    if (response.ok) {
      if (html) {
        await response.body?.cancel().catch(() => {})
        throw options.htmlError()
      }
      cache(reasoningModeCache, key, mode)
      return response
    }
    const { raw, detail } = await readProviderError(response)
    if (response.status === 400 || response.status === 422) {
      if (jsonObject && /\b(?:response_format|json_object)\b/i.test(raw)) {
        jsonObject = false
        cache(jsonObjectUnsupportedCache, key, true)
        continue
      }
      if (mode !== "omit" && /\b(?:reasoning|reasoning_effort|effort)\b/i.test(raw)) {
        mode = REASONING_FALLBACK_ORDER[REASONING_FALLBACK_ORDER.indexOf(mode) + 1]!
        continue
      }
    }
    throw options.httpError(response.status, detail)
  }
}

async function* readLines(response: Response) {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      let end = buffer.indexOf("\n")
      while (end !== -1) {
        yield buffer.slice(0, end).replace(/\r$/, "")
        buffer = buffer.slice(end + 1)
        end = buffer.indexOf("\n")
      }
      if (done) break
    }
    if (buffer) yield buffer
  } finally {
    reader.releaseLock()
  }
}

// Some relays omit blank separators. A complete JSON payload ends an event,
// while incomplete data lines are joined per SSE until the event boundary.
async function* readOpenAIEvents(response: Response, invalidJson: () => Error) {
  let data = ""
  for await (const line of readLines(response)) {
    if (!line && data) throw invalidJson()
    if (!line.startsWith("data:")) continue
    const part = line.slice(5).trim()
    if (!part) continue
    if (!data && part === "[DONE]") {
      yield "[DONE]" as const
      return
    }
    data = data ? `${data}\n${part}` : part
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      continue
    }
    data = ""
    if (parsed && typeof parsed === "object") yield parsed as Record<string, unknown>
  }
  if (data) throw invalidJson()
}

export async function readOpenAIStream(
  response: Response,
  useResponses: boolean,
  invalidJson: () => Error,
  streamError: (payload: Record<string, unknown>) => Error,
) {
  let deltaText = ""
  let sawDelta = false
  let doneText: string | undefined
  let finalResponse: OpenAIResponseBody | undefined
  let terminalType: string | undefined
  let finishReason: string | undefined
  let refused = false
  let doneSeen = false

  for await (const payload of readOpenAIEvents(response, invalidJson)) {
    if (payload === "[DONE]") {
      doneSeen = true
      break
    }
    if (useResponses) {
      const eventType = typeof payload.type === "string" ? payload.type : ""
      if (eventType === "error") throw streamError(payload)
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

    if (payload.error) throw streamError(payload)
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
  }

  const content = sawDelta ? deltaText : (doneText ?? extractResponsesOutputText(finalResponse))
  const failed =
    terminalType === "response.failed" ||
    terminalType === "response.cancelled" ||
    finalResponse?.status === "failed" ||
    finalResponse?.status === "cancelled"
  const incomplete =
    finishReason === "length" ||
    terminalType === "response.incomplete" ||
    (typeof finalResponse?.status === "string" &&
      ["incomplete", "in_progress", "queued"].includes(finalResponse.status))
  const complete =
    finishReason === "stop" ||
    terminalType === "response.completed" ||
    finalResponse?.status === "completed" ||
    doneSeen
  const completionState: "complete" | "incomplete" | "unknown" = incomplete
    ? "incomplete"
    : complete
      ? "complete"
      : "unknown"
  return {
    content,
    failed,
    completionState,
    refused: refused || finishReason === "content_filter" || hasResponsesRefusal(finalResponse),
  }
}
