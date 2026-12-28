import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  resetReasoningModeCacheForTest,
  translateTexts,
  translateWithDeepL,
  translateWithOpenAICompatible,
} from "./provider"

vi.mock("~/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }))

const sseResponse = (chunks: string[]) => {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  )
}

describe("translation providers", () => {
  beforeEach(() => resetReasoningModeCacheForTest())
  it.each(["chat-completions", "responses"] as const)(
    "translates a single item as literal text with %s instead of requiring model-generated JSON",
    async (apiProtocol) => {
      const text = 'A declaration about "Mathematics and AI". A path: C:\\notes.'
      const translation = '一份关于"数学与 AI"的声明。\n路径：C:\\notes。引用：```示例```'
      const fetchImpl = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify(
            apiProtocol === "responses"
              ? {
                  status: "completed",
                  output: [{ content: [{ type: "output_text", text: translation }] }],
                }
              : { choices: [{ finish_reason: "stop", message: { content: translation } }] },
          ),
        ),
      )
      await expect(
        translateWithOpenAICompatible(
          {
            provider: "openai-compatible",
            baseUrl: "https://ai.example/v1",
            apiKey: "secret",
            model: "model",
            apiProtocol,
          },
          [text],
          "zh-CN",
          fetchImpl,
        ),
      ).resolves.toEqual([translation])
      const body = JSON.parse(fetchImpl.mock.calls[0]![1].body)
      const instructions = body.instructions ?? body.messages[0].content
      expect(instructions).toContain("Return only the translated text")
      expect(instructions).toContain("from any source language or script")
      expect(instructions).toContain("Simplified Chinese (zh-CN)")
      expect(instructions).not.toContain("Leave text that needs no translation unchanged")
      expect(JSON.parse(body.input ?? body.messages[1].content)).toEqual({
        targetLanguage: "Simplified Chinese (zh-CN)",
        text,
      })
      expect(fetchImpl).toHaveBeenCalledOnce()
    },
  )

  it("keeps literal JSON-looking source text as text without unwrapping or repairing it", async () => {
    const text = '{"translations":["an example"]}'
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ output_text: text })))
    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example/v1",
          apiKey: "secret",
          model: "model",
          apiProtocol: "responses",
        },
        [text],
        "en",
        fetchImpl,
      ),
    ).resolves.toEqual([text])
  })

  it.each(["chat-completions", "responses"] as const)(
    "rejects unfinished output from %s even when it looks usable",
    async (apiProtocol) => {
      for (const texts of [["first"], ["first", "second"]]) {
        const content =
          texts.length === 1 ? "部分译文" : JSON.stringify({ translations: ["第一", "第二"] })
        const fetchImpl = vi
          .fn()
          .mockResolvedValue(
            new Response(
              JSON.stringify(
                apiProtocol === "responses"
                  ? { status: "incomplete", output_text: content }
                  : { choices: [{ finish_reason: "length", message: { content } }] },
              ),
            ),
          )
        await expect(
          translateWithOpenAICompatible(
            {
              provider: "openai-compatible",
              baseUrl: "https://ai.example/v1",
              apiKey: "secret",
              model: "model",
              apiProtocol,
            },
            texts,
            "zh-CN",
            fetchImpl,
          ),
        ).rejects.toMatchObject({ validationIssue: "incomplete_output" })
        expect(fetchImpl).toHaveBeenCalledOnce()
      }
    },
  )

  it.each([
    {
      apiProtocol: "responses" as const,
      response: {
        status: "completed",
        output: [{ content: [{ type: "refusal", refusal: "private-reason" }] }],
      },
    },
    {
      apiProtocol: "chat-completions" as const,
      response: {
        choices: [{ message: { content: "private-reason", refusal: "private-reason" } }],
      },
    },
    {
      apiProtocol: "chat-completions" as const,
      response: { choices: [{ finish_reason: "content_filter", message: { content: "partial" } }] },
    },
  ])(
    "does not accept a provider refusal as a single-item translation: $apiProtocol",
    async ({ apiProtocol, response }) => {
      const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify(response)))
      await expect(
        translateWithOpenAICompatible(
          {
            provider: "openai-compatible",
            baseUrl: "https://ai.example/v1",
            apiKey: "secret",
            model: "model",
            apiProtocol,
          },
          ["Hello"],
          "zh-CN",
          fetchImpl,
        ),
      ).rejects.toMatchObject({
        validationIssue: "refused_output",
        message: "在线 AI 拒绝生成译文",
      })
      expect(fetchImpl).toHaveBeenCalledOnce()
    },
  )

  it("does not call the provider for an empty batch", async () => {
    const fetchImpl = vi.fn()
    await expect(
      translateWithOpenAICompatible(
        { provider: "openai-compatible", baseUrl: "https://ai.example/v1", apiKey: "secret" },
        [],
        "zh-CN",
        fetchImpl,
      ),
    ).resolves.toEqual([])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each(["failed", "cancelled", "in_progress", "queued"])(
    "rejects an explicitly non-successful Responses result: %s",
    async (status) => {
      for (const texts of [["first"], ["first", "second"]]) {
        const output_text =
          texts.length === 1 ? "部分译文" : JSON.stringify({ translations: ["第一", "第二"] })
        const fetchImpl = vi
          .fn()
          .mockResolvedValue(new Response(JSON.stringify({ status, output_text })))
        await expect(
          translateWithOpenAICompatible(
            {
              provider: "openai-compatible",
              baseUrl: "https://ai.example/v1",
              apiKey: "secret",
              model: "model",
              apiProtocol: "responses",
            },
            texts,
            "zh-CN",
            fetchImpl,
          ),
        ).rejects.toMatchObject({
          validationIssue: ["failed", "cancelled"].includes(status)
            ? "failed_output"
            : "incomplete_output",
        })
        expect(fetchImpl).toHaveBeenCalledOnce()
      }
    },
  )

  it.each(["", "  "])("rejects an empty single-item translation: %j", async (content) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ output_text: content })))
    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example/v1",
          apiKey: "secret",
          model: "model",
          apiProtocol: "responses",
        },
        ["Hello"],
        "zh-CN",
        fetchImpl,
      ),
    ).rejects.toMatchObject({ validationIssue: "empty_output" })
  })

  it.each(["chat-completions", "responses"] as const)(
    "preserves literal code fences, braces and escaped quotes inside valid %s JSON",
    async (apiProtocol) => {
      const translations = ['示例 ```json\n{"text":"引号"}\n``` 结束', '括号 } 和 "引用"']
      for (const fenced of [false, true]) {
        const json = JSON.stringify({ translations })
        const content = fenced ? `\`\`\`json\n${json}\n\`\`\`` : json
        const fetchImpl = vi
          .fn()
          .mockResolvedValue(
            new Response(
              JSON.stringify(
                apiProtocol === "responses"
                  ? { output_text: content }
                  : { choices: [{ message: { content } }] },
              ),
            ),
          )
        await expect(
          translateWithOpenAICompatible(
            {
              provider: "openai-compatible",
              baseUrl: "https://ai.example/v1",
              apiKey: "secret",
              model: "model",
              apiProtocol,
            },
            ["first", "second"],
            "zh-CN",
            fetchImpl,
          ),
        ).resolves.toEqual(translations)
        expect(fetchImpl).toHaveBeenCalledOnce()
      }
    },
  )

  it.each(["chat-completions", "responses"] as const)(
    "preserves separate inline fragments and punctuation with %s",
    async (apiProtocol) => {
      const translations = ["阅读", "这篇文章", "。"]
      const content = JSON.stringify({ translations })
      const fetchImpl = vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify(
              apiProtocol === "responses"
                ? { output_text: content }
                : { choices: [{ message: { content } }] },
            ),
          ),
        )
      const texts = ["Read", "this article", "."]
      await expect(
        translateWithOpenAICompatible(
          {
            provider: "openai-compatible",
            baseUrl: "https://ai.example.com/v1",
            apiKey: "secret",
            model: "model",
            apiProtocol,
          },
          texts,
          "zh-CN",
          fetchImpl,
        ),
      ).resolves.toEqual(translations)
      const request = JSON.parse(fetchImpl.mock.calls[0]![1].body)
      const instructions = request.instructions ?? request.messages[0].content
      expect(instructions).toContain("exactly 3 strings")
      expect(instructions).toContain("never merge, split, reorder or omit")
      expect(instructions).toContain("from any source language or script")
      expect(instructions).toContain("Simplified Chinese (zh-CN)")
      expect(instructions).not.toContain("text that needs no translation")
      expect(JSON.parse(request.input ?? request.messages[1].content)).toEqual({
        targetLanguage: "Simplified Chinese (zh-CN)",
        texts,
      })
      expect(fetchImpl).toHaveBeenCalledOnce()
    },
  )

  it.each([
    [null, "invalid_shape", undefined],
    [{}, "invalid_shape", undefined],
    [{ translations: "merged" }, "invalid_shape", undefined],
    [{ translations: [] }, "count_mismatch", 0],
    [{ translations: ["merged"] }, "count_mismatch", 1],
    [{ translations: ["a", "b", "c", "d"] }, "count_mismatch", 4],
    [{ translations: ["a", null, "c"] }, "invalid_item", 3],
    [{ translations: [{ text: "a" }, "b", "c"] }, "invalid_item", 3],
  ] as const)(
    "rejects malformed translation results without guessing slot mappings: %j",
    async (result, validationIssue, receivedCount) => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ output_text: JSON.stringify(result) })))
      await expect(
        translateWithOpenAICompatible(
          {
            provider: "openai-compatible",
            baseUrl: "https://ai.example.com/v1",
            apiKey: "secret",
            model: "model",
            apiProtocol: "responses",
          },
          ["first", "linked", "last"],
          "zh-CN",
          fetchImpl,
        ),
      ).rejects.toMatchObject({
        name: "TranslationResponseError",
        validationIssue,
        expectedCount: 3,
        receivedCount,
      })
      expect(fetchImpl).toHaveBeenCalledOnce()
    },
  )

  it.each(["chat-completions", "responses"] as const)(
    "allows 120 seconds per %s request and still aborts without retrying",
    async (apiProtocol) => {
      vi.useFakeTimers()
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
        const controller = new AbortController()
        setTimeout(
          () => controller.abort(new DOMException("timed out", "TimeoutError")),
          milliseconds,
        )
        return controller.signal
      })
      let signal!: AbortSignal
      const fetchImpl = vi.fn(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            signal = init!.signal!
            signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          }),
      )
      try {
        const job = translateWithOpenAICompatible(
          {
            provider: "openai-compatible",
            baseUrl: "https://ai.example.com/v1",
            apiKey: "secret",
            model: "model",
            apiProtocol,
          },
          ["Hello"],
          "zh-CN",
          fetchImpl,
        )
        const rejected = expect(job).rejects.toMatchObject({ name: "TimeoutError" })
        await vi.advanceTimersByTimeAsync(90_000)
        expect(signal.aborted).toBe(false)
        await vi.advanceTimersByTimeAsync(30_000)
        await rejected
        expect(signal.aborted).toBe(true)
        expect(fetchImpl).toHaveBeenCalledOnce()
      } finally {
        timeout.mockRestore()
        vi.useRealTimers()
      }
    },
  )

  it("uses the official DeepL JSON contract without exposing the key in the URL", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ translations: [{ text: "你好" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )

    await expect(
      translateWithDeepL(
        {
          provider: "deepl",
          baseUrl: "https://api-free.deepl.com/",
          apiKey: "secret-key",
        },
        ["Hello"],
        "zh-CN",
        fetchImpl,
      ),
    ).resolves.toEqual(["你好"])

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api-free.deepl.com/v2/translate",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "DeepL-Auth-Key secret-key" }),
      }),
    )
    const request = fetchImpl.mock.calls[0]![1] as RequestInit
    expect(JSON.parse(request.body as string)).toMatchObject({
      text: ["Hello"],
      target_lang: "ZH-HANS",
    })
    expect(JSON.parse(request.body as string)).not.toHaveProperty("tag_handling")
    expect(fetchImpl.mock.calls[0]![0]).not.toContain("secret-key")
  })

  it("uses an OpenAI-compatible chat completion and accepts fenced multi-item JSON", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"translations":["你好","世界"]}\n```' } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )

    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example.com/v1",
          apiKey: "ai-secret",
          model: "example-model",
          apiProtocol: "chat-completions",
        },
        ["Hello", "World"],
        "zh-CN",
        fetchImpl,
      ),
    ).resolves.toEqual(["你好", "世界"])

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://ai.example.com/v1/chat/completions",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer ai-secret" }),
      }),
    )
    const request = fetchImpl.mock.calls[0]![1] as RequestInit
    expect(JSON.parse(request.body as string)).toMatchObject({
      model: "example-model",
      temperature: 0,
    })
  })

  it("uses the Responses API without falling back to chat completions", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "你好" }],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )

    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example.com/v1",
          apiKey: "ai-secret",
          model: "grok-4.6",
          apiProtocol: "responses",
        },
        ["Hello"],
        "zh-CN",
        fetchImpl,
      ),
    ).resolves.toEqual(["你好"])

    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://ai.example.com/v1/responses")
    const request = fetchImpl.mock.calls[0]![1] as RequestInit
    expect(JSON.parse(request.body as string)).toMatchObject({
      model: "grok-4.6",
      instructions: expect.any(String),
      input: expect.any(String),
    })
  })

  it("shows a bounded provider reason without exposing credentials", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "model_not_found",
            message: `unknown provider for model; leaked ai-secret sk-${"x".repeat(40)} ${"z".repeat(700)}`,
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    )

    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example.com/v1",
          apiKey: "ai-secret",
          model: "grok-4.6",
          apiProtocol: "chat-completions",
        },
        ["Hello"],
        "zh-CN",
        fetchImpl,
      ),
    ).rejects.toSatisfy((error: Error) => {
      expect(error.message).toContain("HTTP 400")
      expect(error.message).toContain("model_not_found")
      expect(error.message).toContain("unknown provider for model")
      expect(error.message).not.toContain("ai-secret")
      expect(error.message).not.toContain("sk-")
      expect(error.message.length).toBeLessThanOrEqual(560)
      return true
    })
  })

  it("streams Responses API deltas while ignoring reasoning deltas and requesting reasoning effort none", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        sseResponse([
          'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"thinking..."}\n\n',
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"或许不该"}\n\n',
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"去的 BOCHK"}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
        ]),
      )

    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example.com/v1",
          apiKey: "ai-secret",
          model: "grok-4.7",
          apiProtocol: "responses",
        },
        ["或許不該去的 BOCHK"],
        "zh-CN",
        fetchImpl,
      ),
    ).resolves.toEqual(["或许不该去的 BOCHK"])

    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body)
    expect(body).toMatchObject({
      model: "grok-4.7",
      stream: true,
      reasoning: { effort: "none" },
    })
  })

  it("streams Chat Completions deltas while ignoring reasoning_content and requesting reasoning_effort none", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "secret thoughts" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: '{"translations":["' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: '你好","世界"]}' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        ]),
      )

    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example.com/v1",
          apiKey: "ai-secret",
          model: "chat-model",
          apiProtocol: "chat-completions",
        },
        ["Hello", "World"],
        "zh-CN",
        fetchImpl,
      ),
    ).resolves.toEqual(["你好", "世界"])

    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body)
    expect(body).toMatchObject({
      model: "chat-model",
      stream: true,
      reasoning_effort: "none",
    })
  })

  it.each(["responses", "chat-completions"] as const)(
    "falls back across unsupported reasoning effort values and caches the working mode for %s",
    async (apiProtocol) => {
      const seenBodies: Array<Record<string, unknown>> = []
      const fetchImpl = vi.fn().mockImplementation(async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
        seenBodies.push(parsed)
        const effort =
          apiProtocol === "responses"
            ? (parsed.reasoning as { effort?: string } | undefined)?.effort
            : (parsed.reasoning_effort as string | undefined)
        if (effort === "none" || effort === "minimal") {
          return new Response(
            JSON.stringify({
              error: { message: `Unsupported reasoning effort value: ${effort}` },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          )
        }
        return sseResponse(
          apiProtocol === "responses"
            ? [
                'data: {"type":"response.output_text.delta","delta":"你好"}\n\n',
                'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
              ]
            : [
                'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":"stop"}]}\n\n',
                "data: [DONE]\n\n",
              ],
        )
      })

      const cfg = {
        provider: "openai-compatible" as const,
        baseUrl: "https://ai.example.com/v1",
        apiKey: "ai-secret",
        model: "grok-low-only",
        apiProtocol,
      }
      await expect(
        translateWithOpenAICompatible(cfg, ["Hello"], "zh-CN", fetchImpl),
      ).resolves.toEqual(["你好"])
      await expect(
        translateWithOpenAICompatible(cfg, ["World"], "zh-CN", fetchImpl),
      ).resolves.toEqual(["你好"])

      const efforts = seenBodies.map((body) =>
        apiProtocol === "responses"
          ? (body.reasoning as { effort?: string } | undefined)?.effort
          : body.reasoning_effort,
      )
      expect(efforts).toEqual(["none", "minimal", "low", "low"])
    },
  )

  it("rejects incomplete and refused SSE streams", async () => {
    const incompleteFetch = vi
      .fn()
      .mockResolvedValue(
        sseResponse([
          'data: {"type":"response.output_text.delta","delta":"半截"}\n\n',
          'data: {"type":"response.incomplete","response":{"status":"incomplete"}}\n\n',
        ]),
      )
    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example.com/v1",
          apiKey: "secret",
          model: "model",
          apiProtocol: "responses",
        },
        ["Hello"],
        "zh-CN",
        incompleteFetch,
      ),
    ).rejects.toMatchObject({ validationIssue: "incomplete_output" })

    const refusedFetch = vi
      .fn()
      .mockResolvedValue(
        sseResponse([
          'data: {"choices":[{"delta":{"refusal":"nope"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
      )
    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example.com/v1",
          apiKey: "secret",
          model: "model",
          apiProtocol: "chat-completions",
        },
        ["Hello"],
        "zh-CN",
        refusedFetch,
      ),
    ).rejects.toMatchObject({ validationIssue: "refused_output" })
  })

  it("normalizes leftover Traditional Chinese into Simplified Chinese for zh-CN without altering zh-TW", async () => {
    const echoTraditional = vi
      .fn()
      .mockImplementation(async () =>
        sseResponse([
          'data: {"type":"response.output_text.delta","delta":"或許不該去的 BOCHK（軟體與網絡）"}\n\n',
          'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
        ]),
      )
    const cfg = {
      provider: "openai-compatible" as const,
      baseUrl: "https://ai.example.com/v1",
      apiKey: "secret",
      model: "grok-4.7",
      apiProtocol: "responses" as const,
    }
    await expect(
      translateTexts(cfg, ["或許不該去的 BOCHK（軟體與網絡）"], "zh-CN", echoTraditional),
    ).resolves.toEqual(["或许不该去的 BOCHK（软件与网络）"])
    await expect(
      translateTexts(cfg, ["或許不該去的 BOCHK（軟體與網絡）"], "zh-TW", echoTraditional),
    ).resolves.toEqual(["或許不該去的 BOCHK（軟體與網絡）"])
  })

  it("auto-falls back to /v1 when a root Base URL returns HTML (New API SPA) and caches /v1", async () => {
    const requestedUrls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requestedUrls.push(url)
      if (url === "https://gateway.example/chat/completions") {
        return new Response("<!doctype html><html><title>New API</title></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })
      }
      if (url === "https://gateway.example/v1/chat/completions") {
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ])
      }
      return new Response("not found", { status: 404 })
    })
    const cfg = {
      provider: "openai-compatible" as const,
      baseUrl: "https://gateway.example",
      apiKey: "secret",
      model: "grok-chat-fast",
      apiProtocol: "chat-completions" as const,
    }
    await expect(
      translateWithOpenAICompatible(cfg, ["Hello"], "zh-CN", fetchImpl),
    ).resolves.toEqual(["你好"])
    await expect(
      translateWithOpenAICompatible(cfg, ["Hello"], "zh-CN", fetchImpl),
    ).resolves.toEqual(["你好"])
    expect(requestedUrls).toEqual([
      "https://gateway.example/chat/completions",
      "https://gateway.example/v1/chat/completions",
      "https://gateway.example/v1/chat/completions",
    ])
  })

  it("parses SSE bodies sent with text/plain header and consecutive data lines without blank lines", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(
          [
            'data: {"choices":[{"delta":{"content":"流式"}}]}',
            'data: {"choices":[{"delta":{"content":"成功"},"finish_reason":"stop"}]}',
            "data: [DONE]",
          ].join("\n"),
          { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } },
        ),
      )
    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example/v1",
          apiKey: "secret",
          model: "grok-chat-fast",
          apiProtocol: "chat-completions",
        },
        ["Stream ok"],
        "zh-CN",
        fetchImpl,
      ),
    ).resolves.toEqual(["流式成功"])
  })

  it("reports a clear error when an explicit non-root URL returns HTML", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response("<!doctype html><html><body>Web page</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    )
    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example/wrong-path",
          apiKey: "secret",
          model: "grok-chat-fast",
          apiProtocol: "chat-completions",
        },
        ["Hello"],
        "zh-CN",
        fetchImpl,
      ),
    ).rejects.toThrow("text/html")
  })

  it("includes context, glossary, and inline-code instructions in OpenAI-compatible requests", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ output_text: '请检查 <code id="0">Set-Cookie</code> 头。' }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )

    await expect(
      translateWithOpenAICompatible(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example/v1",
          apiKey: "secret",
          model: "model",
          apiProtocol: "responses",
        },
        ['Check the <code id="0">Set-Cookie</code> header.'],
        "zh-CN",
        fetchImpl,
        {
          articleTitle: "HTTP Authentication Guide",
          previousParagraph: "Browsers send credentials automatically.",
          glossary: [{ source: "cookie", target: "Cookie", when: "HTTP 与浏览器语境" }],
          hasInlineCode: true,
        },
      ),
    ).resolves.toEqual(['请检查 <code id="0">Set-Cookie</code> 头。'])

    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body)
    expect(body.instructions).toContain("idiomatic")
    expect(body.instructions).toContain("read-only background")
    expect(body.instructions).toContain('"when"')
    expect(body.instructions).toContain('<code id="0">...</code>')
    expect(JSON.parse(body.input)).toEqual({
      targetLanguage: "Simplified Chinese (zh-CN)",
      context: {
        articleTitle: "HTTP Authentication Guide",
        previousParagraph: "Browsers send credentials automatically.",
      },
      glossary: [{ source: "cookie", target: "Cookie", when: "HTTP 与浏览器语境" }],
      text: 'Check the <code id="0">Set-Cookie</code> header.',
    })
  })

  it("sends DeepL context capped at 1000 chars and handles XML escaping/unescaping for inline code", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          translations: [
            {
              text: '比较 &quot;A &amp; B&quot; &lt; 10 并运行 <code id="0">x &lt; y &amp;&amp; z &gt; 0</code>。',
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )

    const longPrev = "P".repeat(1200)
    await expect(
      translateWithDeepL(
        {
          provider: "deepl",
          baseUrl: "https://api-free.deepl.com",
          apiKey: "secret",
        },
        ['Compare "A & B" < 10 and run <code id="0">x &lt; y &amp;&amp; z &gt; 0</code>.'],
        "zh-CN",
        fetchImpl,
        {
          articleTitle: "Guide",
          previousParagraph: longPrev,
          hasInlineCode: true,
        },
      ),
    ).resolves.toEqual([
      '比较 "A & B" < 10 并运行 <code id="0">x &lt; y &amp;&amp; z &gt; 0</code>。',
    ])

    const sent = JSON.parse(fetchImpl.mock.calls[0]![1].body)
    expect(sent.tag_handling).toBe("xml")
    expect(sent.ignore_tags).toEqual(["code"])
    expect(sent.context).toHaveLength(1000)
    expect(sent.context.startsWith("Guide\nPPP")).toBe(true)
    expect(sent.text).toEqual([
      'Compare &quot;A &amp; B&quot; &lt; 10 and run <code id="0">x &lt; y &amp;&amp; z &gt; 0</code>.',
    ])
  })

  it("converts Traditional Chinese prose to Simplified without altering inline code tags", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          output_text: '設定 <code id="0">軟體變數</code> 與網絡。',
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )

    await expect(
      translateTexts(
        {
          provider: "openai-compatible",
          baseUrl: "https://ai.example/v1",
          apiKey: "secret",
          model: "model",
          apiProtocol: "responses",
        },
        ['Configure <code id="0">軟體變數</code> and network.'],
        "zh-CN",
        fetchImpl,
        undefined,
        { hasInlineCode: true },
      ),
    ).resolves.toEqual(['设定 <code id="0">軟體變數</code> 与网络。'])
  })
})

describe("paragraph and formatting transport", () => {
  const config = {
    provider: "openai-compatible" as const,
    baseUrl: "https://ai.example/v1",
    apiKey: "secret",
    model: "model",
  }

  it("sends XML segments with context and reorders results by id without stripping source newlines", async () => {
    const content =
      '<think>ignored</think>\n```xml\n<SEG ID=1>\n\nNext\r\n</SEG>\n<seg id="0">\r\n<m id="0">部落格</m> <code id="0">軟體</code>\n</seg>\n```'
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(Response.json({ choices: [{ message: { content } }] }))
    const texts = ['<m id="0">Blog</m> <code id="0">軟體</code>', "\nNext\n"]
    const glossary = [{ source: "Blog", target: "博客" }]
    await expect(
      translateTexts(config, texts, "zh-CN", fetchImpl, undefined, {
        segmentBatch: true,
        previousParagraph: "Intro",
        glossary,
        hasInlineCode: true,
        hasInlineMarkup: true,
      }),
    ).resolves.toEqual(['<m id="0">博客</m> <code id="0">軟體</code>', "\n\nNext\r\n"])
    const { messages } = JSON.parse(fetchImpl.mock.calls[0]![1].body)
    expect(messages[0].content).toContain('<m id="0">')
    expect(messages[0].content).toContain('<seg id="1">')
    expect(JSON.parse(messages[1].content)).toEqual({
      targetLanguage: "Simplified Chinese (zh-CN)",
      glossary,
      context: { previousParagraph: "Intro" },
      segments:
        '<seg id="0"><m id="0">Blog</m> <code id="0">軟體</code></seg>\n<seg id="1">\nNext\n</seg>',
    })
  })

  it("accepts relay JSON for grouped output, strips leading thinking, preserves mid-prose <think>, and rejects CoT-only output", async () => {
    for (const [texts, content, expected] of [
      [["a", "b"], '<think type="cot">{bad}</think>{"translations":["A","B"]}', ["A", "B"]],
      [["a"], "<think>ignore</think>\nAnswer", ["Answer"]],
      [["<think>literal</think>"], "<think>literal</think>", ["<think>literal</think>"]],
      [
        ["DeepSeek wraps reasoning in tags"],
        "DeepSeek 用 <think>推理过程</think> 标签包裹思考。",
        ["DeepSeek 用 <think>推理过程</think> 标签包裹思考。"],
      ],
    ] as const) {
      await expect(
        translateWithOpenAICompatible(
          config,
          [...texts],
          "en",
          async () => Response.json({ choices: [{ message: { content } }] }),
          { segmentBatch: true },
        ),
      ).resolves.toEqual(expected)
    }

    await expect(
      translateWithOpenAICompatible(config, ["Hello"], "zh-CN", async () =>
        Response.json({ choices: [{ message: { content: "<think>only CoT</think>" } }] }),
      ),
    ).rejects.toMatchObject({ validationIssue: "empty_output" })
  })

  it("escapes literal markup when only code was folded", async () => {
    const input = 'literal <m id="0"> <code id="0">x</code>'
    const xml = 'literal &lt;m id=&quot;0&quot;&gt; <code id="0">x</code>'
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ translations: [{ text: xml }] }))
    await expect(
      translateWithDeepL({ ...config, provider: "deepl" }, [input], "ja", fetchImpl, {
        hasInlineCode: true,
      }),
    ).resolves.toEqual([input])
    expect(JSON.parse(fetchImpl.mock.calls[0]![1].body).text).toEqual([xml])
  })

  it.each([true, false])(
    "escapes only DeepL XML prose with markup (code: %s)",
    async (hasInlineCode) => {
      const code = hasInlineCode ? '<code id="0">x &lt; y</code>' : ""
      const text = `<m id="0">"A" & B < C > 'D' ${code}</m>`
      const xml = `<m id="0">&quot;A&quot; &amp; B &lt; C &gt; &apos;D&apos; ${code}</m>`
      const fetchImpl = vi.fn().mockResolvedValue(Response.json({ translations: [{ text: xml }] }))
      await expect(
        translateWithDeepL({ ...config, provider: "deepl" }, [text], "ja", fetchImpl, {
          hasInlineMarkup: true,
          hasInlineCode,
        }),
      ).resolves.toEqual([text])
      const body = JSON.parse(fetchImpl.mock.calls[0]![1].body)
      expect(body.text).toEqual([xml])
      expect(body.tag_handling).toBe("xml")
      expect(body.ignore_tags).toEqual(hasInlineCode ? ["code"] : undefined)
    },
  )
})
