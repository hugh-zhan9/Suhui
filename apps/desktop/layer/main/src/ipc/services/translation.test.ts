import { describe, expect, it, vi } from "vitest"

const {
  generate,
  getGlossary,
  upsertGlossaryEntry,
  deleteGlossaryEntry,
  resetBuiltInGlossary,
  retranslateMatches,
} = vi.hoisted(() => ({
  generate: vi.fn(),
  getGlossary: vi.fn(),
  upsertGlossaryEntry: vi.fn(),
  deleteGlossaryEntry: vi.fn(),
  resetBuiltInGlossary: vi.fn(),
  retranslateMatches: vi.fn(),
}))

vi.mock("electron-ipc-decorator", () => ({
  IpcMethod: () => () => undefined,
  IpcService: class {},
}))

vi.mock("~/application/translation/service", () => ({
  entryTranslationApplicationService: {
    getConfig: vi.fn(),
    setConfig: vi.fn(),
    testConfig: vi.fn(),
    generate,
    getGlossary,
    upsertGlossaryEntry,
    deleteGlossaryEntry,
    resetBuiltInGlossary,
    retranslateMatches,
  },
}))

import { TRANSLATION_PROGRESS_CHANNEL } from "@suhui/shared/translation"

import { TranslationIpcService } from "./translation"

describe("TranslationIpcService", () => {
  it("sends progress only to the renderer that invoked generate", async () => {
    const send = vi.fn()
    const progress = {
      requestId: "request-1",
      entryId: "entry-1",
      language: "zh-CN",
      completedBatches: 1,
      totalBatches: 2,
      translation: {
        entryId: "entry-1",
        language: "zh-CN",
        title: null,
        description: null,
        content: "partial",
        readabilityContent: null,
      },
    }
    generate.mockImplementationOnce(async (_input, onProgress) => {
      onProgress(progress)
      return progress.translation
    })

    const result = await new TranslationIpcService().generate(
      { sender: { send, isDestroyed: () => false } } as any,
      {
        requestId: "request-1",
        entryId: "entry-1",
        language: "zh-CN",
        target: "content",
        withContent: true,
      },
    )

    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(TRANSLATION_PROGRESS_CHANNEL, progress)
    expect(result).toEqual(progress.translation)
  })

  it("keeps the final translation valid when the invoking renderer has closed", async () => {
    const send = vi.fn()
    const translation = {
      entryId: "entry-closed",
      language: "zh-CN",
      title: null,
      description: null,
      content: "complete",
      readabilityContent: null,
    }
    generate.mockImplementationOnce(async (_input, onProgress) => {
      onProgress({
        requestId: "request-closed",
        entryId: "entry-closed",
        language: "zh-CN",
        completedBatches: 1,
        totalBatches: 1,
        translation,
      })
      return translation
    })

    await expect(
      new TranslationIpcService().generate({ sender: { send, isDestroyed: () => true } } as any, {
        requestId: "request-closed",
        entryId: "entry-closed",
        language: "zh-CN",
        target: "content",
        withContent: true,
      }),
    ).resolves.toEqual(translation)
    expect(send).not.toHaveBeenCalled()
  })

  it("delegates glossary CRUD methods and forwards retranslateMatches progress", async () => {
    const state = { entries: [] }
    getGlossary.mockReturnValueOnce(state)
    upsertGlossaryEntry.mockReturnValueOnce(state)
    deleteGlossaryEntry.mockReturnValueOnce(state)
    resetBuiltInGlossary.mockReturnValueOnce(state)

    const ipc = new TranslationIpcService()
    expect(ipc.getGlossary({} as any)).toEqual(state)
    const entryInput = { source: "cookie", target: "Cookie", scope: "global" as const }
    expect(ipc.upsertGlossaryEntry({} as any, entryInput)).toEqual(state)
    expect(upsertGlossaryEntry).toHaveBeenCalledWith(entryInput)
    expect(ipc.deleteGlossaryEntry({} as any, { id: "builtin:cookie" })).toEqual(state)
    expect(deleteGlossaryEntry).toHaveBeenCalledWith("builtin:cookie")
    expect(ipc.resetBuiltInGlossary({} as any)).toEqual(state)

    const send = vi.fn()
    const progress = {
      requestId: "req-retranslate",
      entryId: "entry-1",
      language: "zh-CN",
      completedBatches: 1,
      totalBatches: 1,
      translation: {
        entryId: "entry-1",
        language: "zh-CN",
        title: "标题",
        description: null,
        content: "<p>新译文</p>",
        readabilityContent: null,
      },
    }
    const retranslatedResult = {
      translation: progress.translation,
      matchedBatches: 1,
      mode: "batches" as const,
    }
    retranslateMatches.mockImplementationOnce(async (_input, onProgress) => {
      onProgress(progress)
      return retranslatedResult
    })

    const res = await ipc.retranslateMatches(
      { sender: { send, isDestroyed: () => false } } as any,
      {
        requestId: "req-retranslate",
        entryId: "entry-1",
        language: "zh-CN",
        target: "content",
        matchTerm: "cookie",
      },
    )
    expect(res).toEqual(retranslatedResult)
    expect(send).toHaveBeenCalledWith(TRANSLATION_PROGRESS_CHANNEL, progress)
  })
})
