import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createNodeRuntime } from "~/runtime/node-runtime"
import { resetMainRuntime, setMainRuntime } from "~/runtime/registry"

import {
  explainInContext,
  sanitizeAiErrorMessage,
  VocabAiExplainConfigError,
  VocabAiExplainInputError,
  VocabAiExplainResponseError,
} from "./ai-explain"

describe("vocab AI contextual explainer", () => {
  let tempDir: string
  const secretKey = "sk-suhui-super-secret-key-987654321"

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "suhui-vocab-ai-test-"))
    const runtime = createNodeRuntime({ dataDir: tempDir })
    setMainRuntime(runtime)
    runtime.store.set("translationProviderConfig", {
      provider: "openai-compatible",
      deepl: { baseUrl: "https://api-free.deepl.com" },
      openAICompatible: {
        baseUrl: "https://ai.example.com/v1",
        encryptedApiKey: runtime.encryptSecret(secretKey),
        model: "gpt-4o-mini",
        apiProtocol: "chat-completions",
      },
    })
  })

  afterEach(() => {
    resetMainRuntime()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it.each(["chat-completions", "responses"] as const)(
    "reuses stored OpenAI-compatible config & returns structured explanation (%s)",
    async (apiProtocol) => {
      const runtime = createNodeRuntime({ dataDir: tempDir })
      setMainRuntime(runtime)
      const current = runtime.store.get("translationProviderConfig")!
      runtime.store.set("translationProviderConfig", {
        ...current,
        openAICompatible: {
          ...current.openAICompatible,
          apiProtocol,
        },
      })

      const aiJson = JSON.stringify({
        contextMeaning: "在這裡指「放手讓對方發揮、做出好東西」。",
        slangOrNuance: "源自英文網際網路俚語 let him cook，表達對對方能力的信任。",
        grammarNotes: "固定口語搭配 let + sb + cook。",
        examples: [
          "Don't interrupt her design sprint—let her cook.",
          "The engineering team is cooking something big for v3.",
        ],
      })

      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(
          JSON.stringify(
            apiProtocol === "responses"
              ? {
                  status: "completed",
                  output: [{ content: [{ type: "output_text", text: aiJson }] }],
                }
              : {
                  choices: [{ finish_reason: "stop", message: { content: aiJson } }],
                },
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )

      const result = await explainInContext(
        {
          term: "cook",
          sentence: "Let them cook, the v2 release is going to be wild.",
          paragraph:
            "Everyone doubted the rewrite. Let them cook, the v2 release is going to be wild.",
          lang: "en",
          targetLanguage: "zh-CN",
        },
        { fetchImpl: fetchMock },
      )

      expect(fetchMock).toHaveBeenCalledOnce()
      const [calledUrl, calledInit] = fetchMock.mock.calls[0]!
      expect(calledUrl).toBe(
        apiProtocol === "responses"
          ? "https://ai.example.com/v1/responses"
          : "https://ai.example.com/v1/chat/completions",
      )
      expect((calledInit?.headers as Record<string, string>).Authorization).toBe(
        `Bearer ${secretKey}`,
      )

      // zh-CN target converts Traditional Chinese characters to Simplified
      expect(result.contextMeaning).toContain("这里")
      expect(result.slangOrNuance).toContain("俚语")
      expect(result.grammarNotes).toContain("let + sb + cook")
      expect(result.examples).toHaveLength(2)
      expect(result.rawMarkdown).toContain("### 语境释义")
      expect(result.rawMarkdown).toContain("### 俚语与细微含义")
      expect(result.rawMarkdown).toContain("### 搭配与句法")
      expect(result.rawMarkdown).toContain("### 例句")
    },
  )

  it("falls back to /v1 when baseUrl lacks path and supports SSE + fenced JSON", async () => {
    const ssePayload = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "```json\n" } }] })}`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              content: JSON.stringify({
                contextMeaning: "A self-reinforcing momentum loop.",
                examples: ["Word of mouth powered their growth flywheel."],
              }),
            },
          },
        ],
      })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "\n```" }, finish_reason: "stop" }] })}`,
      "data: [DONE]",
    ].join("\n\n")

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("<html>Not Found</html>", {
          status: 404,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(ssePayload, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        }),
      )

    const result = await explainInContext(
      {
        term: "flywheel",
        sentence: "Their referral flywheel compounded every quarter.",
        lang: "en",
        targetLanguage: "en",
      },
      {
        config: { baseUrl: "https://proxy.example.com", apiKey: secretKey, model: "gpt-4o-mini" },
        fetchImpl: fetchMock,
      },
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]![0]).toBe("https://proxy.example.com/chat/completions")
    expect(fetchMock.mock.calls[1]![0]).toBe("https://proxy.example.com/v1/chat/completions")
    expect(result.contextMeaning).toBe("A self-reinforcing momentum loop.")
    expect(result.examples).toEqual(["Word of mouth powered their growth flywheel."])
    expect(result.rawMarkdown).toContain("### Context Meaning")
  })

  it("strictly validates model JSON shape and rejects incomplete/malformed outputs", async () => {
    const makeFetch = (body: unknown) =>
      vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )

    // Missing contextMeaning
    await expect(
      explainInContext(
        { term: "run", sentence: "They ran fast.", lang: "en", targetLanguage: "zh-CN" },
        {
          fetchImpl: makeFetch({
            choices: [
              { finish_reason: "stop", message: { content: JSON.stringify({ examples: [] }) } },
            ],
          }),
        },
      ),
    ).rejects.toThrow(VocabAiExplainResponseError)

    // Non-array examples
    await expect(
      explainInContext(
        { term: "run", sentence: "They ran fast.", lang: "en", targetLanguage: "zh-CN" },
        {
          fetchImpl: makeFetch({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({ contextMeaning: "跑", examples: "not-an-array" }),
                },
              },
            ],
          }),
        },
      ),
    ).rejects.toThrow(VocabAiExplainResponseError)

    // Truncated output (finish_reason: length)
    await expect(
      explainInContext(
        { term: "run", sentence: "They ran fast.", lang: "en", targetLanguage: "zh-CN" },
        {
          fetchImpl: makeFetch({
            choices: [
              {
                finish_reason: "length",
                message: {
                  content: JSON.stringify({ contextMeaning: "跑", examples: ["Run!"] }),
                },
              },
            ],
          }),
        },
      ),
    ).rejects.toThrow(/未完成/)
  })

  it("never leaks API keys in HTTP errors or network errors", async () => {
    const customApiKey = "my_custom_opaque_token_xyz999"

    const httpErrorFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "invalid_api_key",
            message: `Incorrect API key provided: ${customApiKey} (Authorization: Bearer ${secretKey})`,
          },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
    )

    try {
      await explainInContext(
        { term: "run", sentence: "Run fast.", lang: "en", targetLanguage: "zh-CN" },
        { config: { apiKey: customApiKey }, fetchImpl: httpErrorFetch },
      )
      expect.unreachable("should have thrown")
    } catch (error) {
      const { message } = error as Error
      expect(message).toContain("HTTP 401")
      expect(message).toContain("[REDACTED]")
      expect(message).not.toContain(customApiKey)
      expect(message).not.toContain(secretKey)
    }

    const networkErrorFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(
        new Error(
          `ECONNREFUSED https://ai.example.com?api_key=${encodeURIComponent(customApiKey)}`,
        ),
      )

    try {
      await explainInContext(
        { term: "run", sentence: "Run fast.", lang: "en", targetLanguage: "zh-CN" },
        { config: { apiKey: customApiKey }, fetchImpl: networkErrorFetch },
      )
      expect.unreachable("should have thrown")
    } catch (error) {
      const { message } = error as Error
      expect(message).not.toContain(customApiKey)
      expect(message).toContain("[REDACTED]")
    }

    expect(sanitizeAiErrorMessage("Bearer abcdef123456 sk-live1234567890", "")).toBe(
      "Bearer [REDACTED] [REDACTED]",
    )
  })

  it("validates inputs and blocks unconfigured or cross-origin credential reuse", async () => {
    await expect(
      explainInContext({ term: " ", sentence: "Hello.", lang: "en", targetLanguage: "zh-CN" }),
    ).rejects.toThrow(VocabAiExplainInputError)

    // Cross-origin baseUrl override must NOT reuse stored API key
    await expect(
      explainInContext(
        { term: "run", sentence: "Run.", lang: "en", targetLanguage: "zh-CN" },
        { config: { baseUrl: "https://other-host.example.com/v1" } },
      ),
    ).rejects.toThrow(VocabAiExplainConfigError)

    // Non-HTTPS remote URL rejected
    await expect(
      explainInContext(
        { term: "run", sentence: "Run.", lang: "en", targetLanguage: "zh-CN" },
        { config: { baseUrl: "http://remote.example.com/v1", apiKey: secretKey } },
      ),
    ).rejects.toThrow(VocabAiExplainConfigError)
  })
})
