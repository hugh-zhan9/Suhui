import { beforeEach, describe, expect, it, vi } from "vitest"

import { DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL, VocabIpcService } from "./vocab"

const { showOpenDialog, waitUntilUsable, broadcast, vocabService } = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  waitUntilUsable: vi.fn(async () => {}),
  broadcast: vi.fn(),
  vocabService: {
    listDictionaryPacks: vi.fn(),
    getDictionaryPackStatus: vi.fn(),
    downloadDictionaryPack: vi.fn(),
    importDictionaryPack: vi.fn(),
    removeDictionaryPack: vi.fn(),
    lookupWord: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    saveWord: vi.fn(),
    addContext: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    listActiveForEcho: vi.fn(),
    listDueForReview: vi.fn(),
    review: vi.fn(),
    explainInContext: vi.fn(),
    exportVocab: vi.fn(),
  },
}))

vi.mock("electron", () => ({
  dialog: {
    showOpenDialog,
  },
}))

vi.mock("electron-ipc-decorator", () => ({
  IpcMethod: () => () => {},
  IpcService: class {},
}))

vi.mock("~/manager/db", () => ({
  DBManager: {
    waitUntilUsable,
  },
}))

vi.mock("~/remote/manager", () => ({
  RemoteServerManager: {
    broadcast,
  },
}))

vi.mock("~/application/vocab/service", () => ({
  vocabApplicationService: vocabService,
}))

describe("VocabIpcService", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    waitUntilUsable.mockImplementation(async () => {})
  })

  it("forwards dictionary download progress only to an active sender", async () => {
    const send = vi.fn()
    const status = { lang: "en", installed: true }
    vocabService.downloadDictionaryPack.mockImplementationOnce(async (_lang, onProgress) => {
      onProgress?.({
        phase: "downloading",
        downloadedBytes: 50,
        totalBytes: 100,
        percent: 50,
      })
      return status
    })

    const service = new VocabIpcService()
    const result = await service.downloadDictionaryPack(
      { sender: { send, isDestroyed: () => false } } as any,
      "en",
      { filterCore: true },
    )

    expect(result).toEqual(status)
    expect(send).toHaveBeenCalledWith(DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL, {
      lang: "en",
      phase: "downloading",
      downloadedBytes: 50,
      totalBytes: 100,
      percent: 50,
    })
  })

  it("handles pickAndImportDictionaryPack dialog cancel and file selection", async () => {
    const ownerWindow = { id: 1 }
    const ctx = {
      sender: {
        send: vi.fn(),
        isDestroyed: () => false,
        getOwnerBrowserWindow: () => ownerWindow,
      },
    } as any
    const service = new VocabIpcService()

    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(service.pickAndImportDictionaryPack(ctx, "en")).resolves.toEqual({
      canceled: true,
    })
    expect(vocabService.importDictionaryPack).not.toHaveBeenCalled()

    const importedPack = { lang: "en", installed: true }
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/tmp/ecdict.sqlite"] })
    vocabService.importDictionaryPack.mockResolvedValueOnce(importedPack)

    await expect(
      service.pickAndImportDictionaryPack(ctx, "en", { filterCore: true }),
    ).resolves.toEqual({
      canceled: false,
      pack: importedPack,
    })
    expect(showOpenDialog).toHaveBeenLastCalledWith(
      ownerWindow,
      expect.objectContaining({
        properties: ["openFile"],
        filters: [expect.objectContaining({ extensions: ["sqlite", "db", "csv"] })],
      }),
    )
    expect(vocabService.importDictionaryPack).toHaveBeenCalledWith(
      "en",
      "/tmp/ecdict.sqlite",
      expect.objectContaining({ filterCore: true, onProgress: expect.any(Function) }),
    )
  })

  it("waits for DB readiness and broadcasts vocab.updated on mutations", async () => {
    const ctx = { sender: {} } as any
    const service = new VocabIpcService()

    vocabService.saveWord.mockResolvedValueOnce({
      item: { id: "v1" },
      context: null,
      created: true,
    })
    await service.saveWord(ctx, { term: "flywheel" })
    expect(waitUntilUsable).toHaveBeenCalled()
    expect(broadcast).toHaveBeenCalledWith("vocab.updated", { vocabId: "v1" })

    vocabService.delete.mockResolvedValueOnce(false)
    broadcast.mockClear()
    await expect(service.delete(ctx, "missing")).resolves.toBe(false)
    expect(broadcast).not.toHaveBeenCalled()

    vocabService.explainInContext.mockResolvedValueOnce({
      explanation: { term: "ship it" },
      savedItem: { id: "v2" },
    })
    await service.explainInContext(ctx, { term: "ship it", sentence: "Ship it." })
    expect(broadcast).toHaveBeenCalledWith("vocab.updated", { vocabId: "v2" })
  })
})
