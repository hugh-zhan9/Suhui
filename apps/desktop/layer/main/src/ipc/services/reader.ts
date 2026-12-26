import fs from "node:fs"

import { callWindowExpose } from "@suhui/shared/bridge"
import { app, BrowserWindow } from "electron"
import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts"
import path from "pathe"
import type { ModelResult } from "vscode-languagedetection"

import { entryApplicationService } from "~/application/entry/service"
import { isReplica } from "~/application/sync/replica-config"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"

import { detectCodeStringLanguage } from "../../modules/language-detection"
import { readArticleWithDiagnostics } from "./reader-readability"

const tts = new MsEdgeTTS()

interface ReadabilityInput {
  url: string
  html?: string
  entryId?: string
}

interface TtsInput {
  id: string
  text: string
  voice: string
}

interface DetectCodeStringLanguageInput {
  codeString: string
}

export class ReaderService extends IpcService {
  static override readonly groupName = "reader"

  @IpcMethod()
  async readability(_context: IpcContext, input: ReadabilityInput) {
    const { url } = input

    if (!url) {
      return null
    }
    if (isReplica() && input.entryId) {
      const { content } = await replicaCoordinator.proxy<{ content: string | null }>(
        `/api/entries/${encodeURIComponent(input.entryId)}/readability`,
      )
      return content ? { content, correctedPublishedAt: undefined, synced: true } : null
    }
    const result = await readArticleWithDiagnostics(url, input.entryId)
    if (!result) {
      return null
    }

    let correctedPublishedAt: number | undefined
    if (input.entryId && ("pagePublishedAt" in result || "pageModifiedAt" in result)) {
      try {
        const applied = await entryApplicationService.applyPageDateFallback(
          input.entryId,
          {
            publishedAt: result.pagePublishedAt ?? null,
            modifiedAt: result.pageModifiedAt ?? null,
            precision: result.pagePublishedPrecision ?? null,
            modifiedPrecision: result.pageModifiedPrecision ?? null,
          },
          url,
        )
        if (applied.corrected && applied.publishedAt !== undefined) {
          correctedPublishedAt = applied.publishedAt
        }
      } catch {
        // Page date fallback must never block or fail reading mode extraction.
      }
    }

    return correctedPublishedAt !== undefined ? { ...result, correctedPublishedAt } : result
  }

  @IpcMethod()
  async tts(context: IpcContext, input: TtsInput): Promise<string | null> {
    const { id, text, voice } = input
    if (!text) {
      return null
    }

    const window = BrowserWindow.fromWebContents(context.sender)
    if (!window) return null

    try {
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3, {})
    } catch (error: unknown) {
      console.error("Failed to set voice", error)
      if (error instanceof Error) {
        callWindowExpose(window).toast.error(error.message, {
          duration: 1000,
        })
      } else {
        callWindowExpose(window).toast.error("Failed to set voice", {
          duration: 1000,
        })
      }
      return null
    }

    const dirPath = path.join(app.getPath("userData"), "Cache", "tts", id)
    const possibleFilePathList = ["mp3", "webm"].map((ext) => {
      return path.join(dirPath, `audio.${ext}`)
    })
    const filePath = possibleFilePathList.find((p) => fs.existsSync(p))
    if (filePath) {
      return filePath
    } else {
      fs.mkdirSync(dirPath, { recursive: true })
      const { audioFilePath } = await tts.toFile(dirPath, text)
      return audioFilePath
    }
  }

  @IpcMethod()
  async getVoices(context: IpcContext) {
    const window = BrowserWindow.fromWebContents(context.sender)
    try {
      const voices = await tts.getVoices()
      return voices
    } catch (error) {
      console.error("Failed to get voices", error)
      if (!window) return
      if (error instanceof Error) {
        void callWindowExpose(window).toast.error(error.message, { duration: 1000 })
        return
      }
      callWindowExpose(window).toast.error("Failed to get voices", { duration: 1000 })
    }
  }

  @IpcMethod()
  async detectCodeStringLanguage(
    _context: IpcContext,
    input: DetectCodeStringLanguageInput,
  ): Promise<ModelResult | undefined> {
    const { codeString } = input
    const languages = detectCodeStringLanguage(codeString)

    let finalLanguage: ModelResult | undefined
    for await (const language of languages) {
      if (!finalLanguage) {
        finalLanguage = language
        continue
      }
      if (language.confidence > finalLanguage.confidence) {
        finalLanguage = language
      }
    }

    return finalLanguage
  }
}
