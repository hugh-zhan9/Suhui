import type {
  VocabContextWithEntry,
  VocabDueQuery,
  VocabItemWithContexts,
  VocabReviewRating,
} from "@suhui/shared/vocab"
import { dialog } from "electron"
import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"

import type { DictionaryDownloadProgress } from "~/application/dictionary/types"
import type {
  ExportVocabInput,
  ExportVocabResult,
  ReviewVocabOptions,
  ReviewVocabResult,
  SaveWordInput,
  SaveWordResult,
  UpdateVocabInput,
  VocabContextInput,
  VocabDictionaryPackStatus,
  VocabDueReviewItem,
  VocabEchoItem,
  VocabExplainInContextInput,
  VocabExplainInContextResult,
  VocabListInput,
  VocabListPageResult,
  VocabLookupResult,
} from "~/application/vocab/service"
import { vocabApplicationService } from "~/application/vocab/service"
import { DBManager } from "~/manager/db"
import { RemoteServerManager } from "~/remote/manager"

export const DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL = "vocab:dictionary-download-progress"

interface Sender extends Electron.WebContents {
  getOwnerBrowserWindow?: () => Electron.BrowserWindow | null
}

function sendDictionaryProgress(
  context: IpcContext,
  lang: string,
  progress: DictionaryDownloadProgress,
) {
  try {
    if (context.sender?.isDestroyed?.() !== true) {
      context.sender.send(DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL, { lang, ...progress })
    }
  } catch {
    // Progress notifications are best-effort when the invoking renderer is closing.
  }
}

export class VocabIpcService extends IpcService {
  static override readonly groupName = "vocab"

  @IpcMethod()
  listDictionaryPacks(_context: IpcContext): VocabDictionaryPackStatus[] {
    return vocabApplicationService.listDictionaryPacks()
  }

  @IpcMethod()
  getDictionaryPackStatus(_context: IpcContext, lang: string): VocabDictionaryPackStatus {
    return vocabApplicationService.getDictionaryPackStatus(lang)
  }

  @IpcMethod()
  downloadDictionaryPack(
    context: IpcContext,
    lang: string,
    options?: { urlOverride?: string; filterCore?: boolean },
  ): Promise<VocabDictionaryPackStatus> {
    return vocabApplicationService.downloadDictionaryPack(
      lang,
      (progress) => sendDictionaryProgress(context, lang, progress),
      options,
    )
  }

  @IpcMethod()
  importDictionaryPack(
    context: IpcContext,
    lang: string,
    filePath: string,
    options?: { filterCore?: boolean; version?: string },
  ): Promise<VocabDictionaryPackStatus> {
    return vocabApplicationService.importDictionaryPack(lang, filePath, {
      ...options,
      onProgress: (progress) => sendDictionaryProgress(context, lang, progress),
    })
  }

  @IpcMethod()
  async pickAndImportDictionaryPack(
    context: IpcContext,
    lang = "en",
    options?: { filterCore?: boolean; version?: string },
  ): Promise<{ canceled: true } | { canceled: false; pack: VocabDictionaryPackStatus }> {
    const senderWindow = (context.sender as Sender)?.getOwnerBrowserWindow?.() ?? null
    const dialogOptions: Electron.OpenDialogOptions = {
      properties: ["openFile"],
      filters: [
        {
          name: "Dictionary Files (SQLite / ECDICT CSV)",
          extensions: ["sqlite", "db", "csv"],
        },
      ],
    }

    const result = senderWindow
      ? await dialog.showOpenDialog(senderWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)

    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true }
    }

    const pack = await vocabApplicationService.importDictionaryPack(lang, result.filePaths[0], {
      ...options,
      onProgress: (progress) => sendDictionaryProgress(context, lang, progress),
    })

    return { canceled: false, pack }
  }

  @IpcMethod()
  removeDictionaryPack(_context: IpcContext, lang: string): boolean {
    return vocabApplicationService.removeDictionaryPack(lang)
  }

  @IpcMethod()
  async lookupWord(_context: IpcContext, term: string, lang?: string): Promise<VocabLookupResult> {
    await DBManager.waitUntilUsable()
    return vocabApplicationService.lookupWord(term, lang)
  }

  @IpcMethod()
  async list(_context: IpcContext, query?: VocabListInput): Promise<VocabListPageResult> {
    await DBManager.waitUntilUsable()
    return vocabApplicationService.list(query)
  }

  @IpcMethod()
  async get(_context: IpcContext, id: string): Promise<VocabItemWithContexts | null> {
    await DBManager.waitUntilUsable()
    return vocabApplicationService.get(id)
  }

  @IpcMethod()
  async saveWord(_context: IpcContext, input: SaveWordInput): Promise<SaveWordResult> {
    await DBManager.waitUntilUsable()
    const result = await vocabApplicationService.saveWord(input)
    RemoteServerManager.broadcast("vocab.updated", { vocabId: result.item.id })
    return result
  }

  @IpcMethod()
  async addContext(
    _context: IpcContext,
    vocabId: string,
    context: VocabContextInput,
  ): Promise<VocabContextWithEntry> {
    await DBManager.waitUntilUsable()
    const attached = await vocabApplicationService.addContext(vocabId, context)
    RemoteServerManager.broadcast("vocab.updated", { vocabId })
    return attached
  }

  @IpcMethod()
  async update(
    _context: IpcContext,
    id: string,
    patch: UpdateVocabInput,
  ): Promise<VocabItemWithContexts> {
    await DBManager.waitUntilUsable()
    const updated = await vocabApplicationService.update(id, patch)
    RemoteServerManager.broadcast("vocab.updated", { vocabId: updated.id })
    return updated
  }

  @IpcMethod()
  async delete(_context: IpcContext, id: string): Promise<boolean> {
    await DBManager.waitUntilUsable()
    const deleted = await vocabApplicationService.delete(id)
    if (deleted) {
      RemoteServerManager.broadcast("vocab.updated", { vocabId: id })
    }
    return deleted
  }

  @IpcMethod()
  async listActiveForEcho(_context: IpcContext, lang?: string): Promise<VocabEchoItem[]> {
    await DBManager.waitUntilUsable()
    return vocabApplicationService.listActiveForEcho(lang)
  }

  @IpcMethod()
  async listDueForReview(
    _context: IpcContext,
    query?: VocabDueQuery,
  ): Promise<VocabDueReviewItem[]> {
    await DBManager.waitUntilUsable()
    return vocabApplicationService.listDueForReview(query)
  }

  @IpcMethod()
  async review(
    _context: IpcContext,
    id: string,
    rating: VocabReviewRating,
    options?: ReviewVocabOptions,
  ): Promise<ReviewVocabResult> {
    await DBManager.waitUntilUsable()
    const result = await vocabApplicationService.review(id, rating, options)
    RemoteServerManager.broadcast("vocab.updated", { vocabId: result.item.id })
    return result
  }

  @IpcMethod()
  async explainInContext(
    _context: IpcContext,
    input: VocabExplainInContextInput,
  ): Promise<VocabExplainInContextResult> {
    await DBManager.waitUntilUsable()
    const result = await vocabApplicationService.explainInContext(input)
    if (result.savedItem) {
      RemoteServerManager.broadcast("vocab.updated", { vocabId: result.savedItem.id })
    }
    return result
  }

  @IpcMethod()
  async exportVocab(_context: IpcContext, input: ExportVocabInput): Promise<ExportVocabResult> {
    await DBManager.waitUntilUsable()
    return vocabApplicationService.exportVocab(input)
  }
}
