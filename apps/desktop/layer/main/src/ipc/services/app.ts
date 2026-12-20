import { existsSync, statSync } from "node:fs"
import fsp from "node:fs/promises"
import { fileURLToPath } from "node:url"

import { callWindowExpose } from "@suhui/shared/bridge"
import { DEV } from "@suhui/shared/constants"
import { app, BrowserWindow, clipboard, dialog, session, shell } from "electron"
import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"
import path from "pathe"

import { pdfApplicationService } from "~/application/pdf/service"
import { START_IN_TRAY_ARGS } from "~/constants/app"
import type { BatchImageDownloadInput, BatchImageDownloadResult } from "~/lib/batch-image-download"
import { downloadImageBatch, normalizeBatchImageUrls } from "~/lib/batch-image-download"
import { getCacheDir, getCacheSize } from "~/lib/cleaner"
import { getDownloadFileName } from "~/lib/download-file-name"
import { i18n } from "~/lib/i18n"
import { store, StoreKey } from "~/lib/store"
import { registerAppTray } from "~/lib/tray"
import { logger, revealLogFile } from "~/logger"
import { AppManager } from "~/manager/app"
import { DBManager } from "~/manager/db"
import type { DbConfigOverride } from "~/manager/db-config"
import type { DbConfigView } from "~/manager/db-config-view"
import { buildDbConfigView } from "~/manager/db-config-view"
import { getDesktopEnvInfo } from "~/manager/env-loader"
import { WindowManager } from "~/manager/window"
import { cleanupOldRender, loadDynamicRenderEntry } from "~/updater/hot-updater"

import { downloadFile } from "../../lib/download"
import { shouldShowMainWindowOnReady } from "./ready-to-show"

interface WindowActionInput {
  action: "close" | "minimize" | "maximum"
}

interface SwitchDbConfigInput {
  dbConn: string
  dbUser?: string
  dbPassword?: string
}

interface RendererErrorLogInput {
  type: "window-error" | "unhandled-rejection"
  message: string
  location?: string
  stack?: string
}

interface ExportEntryAsPDFInput {
  title?: string
  savePath?: string
  contentHtml?: string
  sourceName?: string
  author?: string
  publishedAt?: string
  url?: string
}

interface Sender extends Electron.WebContents {
  getOwnerBrowserWindow: () => Electron.BrowserWindow | null
}

const MAX_APPROVED_DOWNLOAD_FOLDERS = 50
const approvedDownloadFolders = new Set<string>()

function rememberApprovedDownloadFolder(dirPath: string): void {
  const resolved = path.resolve(dirPath)
  if (approvedDownloadFolders.has(resolved)) {
    approvedDownloadFolders.delete(resolved)
  }
  approvedDownloadFolders.add(resolved)
  while (approvedDownloadFolders.size > MAX_APPROVED_DOWNLOAD_FOLDERS) {
    const oldest = approvedDownloadFolders.values().next().value
    if (oldest === undefined) break
    approvedDownloadFolders.delete(oldest)
  }
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

export class AppService extends IpcService {
  static override readonly groupName = "app"
  private hasHandledReadyToShowMainWindow = false

  @IpcMethod()
  getAppVersion(_context: IpcContext): string {
    return app.getVersion()
  }

  @IpcMethod()
  getDbConfig(_context: IpcContext): DbConfigView {
    return buildDbConfigView({
      env: process.env,
      envInfo: getDesktopEnvInfo(),
      override:
        (store.get(StoreKey.DbConfigOverride) as DbConfigOverride | null | undefined) ?? null,
      defaultSqlitePath: DBManager.getDefaultSqlitePath(),
    })
  }

  @IpcMethod()
  getDatabaseStatus(_context: IpcContext) {
    return DBManager.getStatus()
  }

  @IpcMethod()
  async switchDbConfig(_context: IpcContext, input: SwitchDbConfigInput): Promise<DbConfigView> {
    const currentConfig = DBManager.getEffectiveConfig()
    const normalizedInput = {
      dbType: currentConfig.dbType,
      dbConn: input.dbConn?.trim() ?? "",
      dbUser: input.dbUser?.trim() ?? currentConfig.dbUser,
      dbPassword: input.dbPassword ?? currentConfig.dbPassword,
    }

    if (!normalizedInput.dbConn) {
      throw new Error("DB_CONN is required")
    }

    await DBManager.switchDatabase(normalizedInput)

    return this.getDbConfig({} as IpcContext)
  }

  @IpcMethod()
  async resetDbConfigOverride(_context: IpcContext): Promise<DbConfigView> {
    await DBManager.switchDatabase(null)
    return this.getDbConfig({} as IpcContext)
  }

  @IpcMethod()
  switchAppLocale(context: IpcContext, input: string): void {
    i18n.changeLanguage(input)
    AppManager.registerMenuAndContextMenu()
    registerAppTray()

    app.commandLine.appendSwitch("lang", input)
  }

  @IpcMethod()
  rendererUpdateReload(_context: IpcContext): void {
    const __dirname = fileURLToPath(new URL(".", import.meta.url))
    const allWindows = BrowserWindow.getAllWindows()
    const dynamicRenderEntry = loadDynamicRenderEntry()

    const appLoadEntry = dynamicRenderEntry || path.resolve(__dirname, "../renderer/index.html")
    logger.info("appLoadEntry", appLoadEntry)
    const mainWindow = WindowManager.getMainWindow()

    for (const window of allWindows) {
      if (window === mainWindow) {
        if (DEV) {
          logger.verbose("[rendererUpdateReload]: skip reload in dev")
          break
        }
        window.loadFile(appLoadEntry)
      } else window.destroy()
    }

    setTimeout(() => {
      cleanupOldRender()
    }, 1000)
  }

  @IpcMethod()
  async openExternal(_context: IpcContext, url: string): Promise<void> {
    if (!url) return

    await shell.openExternal(url)
  }

  @IpcMethod()
  windowAction(context: IpcContext, input: WindowActionInput): void {
    if (context.sender.getType() === "window") {
      const window: BrowserWindow | null = (context.sender as Sender).getOwnerBrowserWindow()

      if (!window) return
      switch (input.action) {
        case "close": {
          window.close()
          break
        }
        case "minimize": {
          window.minimize()
          break
        }
        case "maximum": {
          if (window.isMaximized()) {
            window.unmaximize()
          } else {
            window.maximize()
          }
          break
        }
      }
    }
  }

  @IpcMethod()
  readClipboard(_context: IpcContext): string {
    return clipboard.readText()
  }

  @IpcMethod()
  async download(context: IpcContext, input: string): Promise<void> {
    const senderWindow = (context.sender as Sender).getOwnerBrowserWindow()
    const dialogOptions: Electron.SaveDialogOptions = {
      defaultPath: getDownloadFileName(input),
    }
    // Attached to the window it was asked from, like the PDF export
    const result = senderWindow
      ? await dialog.showSaveDialog(senderWindow, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled) return

    try {
      await downloadFile(input, result.filePath)

      if (senderWindow && !senderWindow.isDestroyed()) {
        callWindowExpose(senderWindow).toast.success("Download success!", {
          duration: 1000,
        })
      }
    } catch (err) {
      if (senderWindow && !senderWindow.isDestroyed()) {
        callWindowExpose(senderWindow).toast.error("Download failed!", {
          duration: 1000,
        })
      }
      throw err
    }
  }

  @IpcMethod()
  async downloadImages(
    context: IpcContext,
    input: BatchImageDownloadInput,
  ): Promise<BatchImageDownloadResult> {
    const validUrls = normalizeBatchImageUrls(input?.urls)
    if (validUrls.length === 0) {
      return {
        canceled: false,
        directory: null,
        total: 0,
        succeeded: 0,
        failed: 0,
        failedUrls: [],
      }
    }

    const rememberedDir = store.get(StoreKey.LastImageDownloadDir)
    const existingRememberedDir =
      typeof rememberedDir === "string" &&
      rememberedDir.trim().length > 0 &&
      isExistingDirectory(rememberedDir)
        ? rememberedDir
        : null

    const senderWindow = (context?.sender as Sender | undefined)?.getOwnerBrowserWindow?.() ?? null
    const dialogOptions: Electron.OpenDialogOptions = {
      title: "选择图片保存目录",
      buttonLabel: "保存到此文件夹",
      defaultPath: existingRememberedDir || app.getPath("downloads"),
      properties: ["openDirectory", "createDirectory"],
    }
    const dialogResult = senderWindow
      ? await dialog.showOpenDialog(senderWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)

    const parentDir = dialogResult.filePaths[0]
    if (dialogResult.canceled || !parentDir) {
      return {
        canceled: true,
        directory: null,
        total: validUrls.length,
        succeeded: 0,
        failed: 0,
        failedUrls: [],
      }
    }

    store.set(StoreKey.LastImageDownloadDir, parentDir)

    const result = await downloadImageBatch({
      urls: validUrls,
      parentDir,
      folderName: input?.folderName,
      refererUrl: input?.refererUrl,
    })

    if (result.directory) {
      rememberApprovedDownloadFolder(result.directory)
    }

    return result
  }

  @IpcMethod()
  async openDownloadedFolder(_context: IpcContext, dirPath: string): Promise<boolean> {
    if (typeof dirPath !== "string" || !dirPath.trim()) {
      return false
    }

    const resolved = path.resolve(dirPath)
    if (!approvedDownloadFolders.has(resolved) || !isExistingDirectory(resolved)) {
      return false
    }

    const errorMessage = await shell.openPath(resolved)
    return errorMessage === ""
  }

  @IpcMethod()
  getAppPath(_context: IpcContext): string {
    return app.getAppPath()
  }

  @IpcMethod()
  resolveAppAsarPath(context: IpcContext, input: string): string {
    if (input.startsWith("file://")) {
      input = fileURLToPath(input)
    }

    if (path.isAbsolute(input)) {
      return input
    }

    return path.join(app.getAppPath(), input)
  }

  @IpcMethod()
  readyToShowMainWindow(_context: IpcContext) {
    const window = WindowManager.getMainWindow()
    const shouldShowWindow = shouldShowMainWindowOnReady({
      wasOpenedAsHidden: app.getLoginItemSettings().wasOpenedAsHidden,
      startInTray: process.argv.includes(START_IN_TRAY_ARGS),
      handledOnce: this.hasHandledReadyToShowMainWindow,
    })

    if (shouldShowWindow && window && !window.isDestroyed()) {
      WindowManager.showMainWindow(window)
    }
    this.hasHandledReadyToShowMainWindow = true
  }

  @IpcMethod()
  openCacheFolder(_context: IpcContext): void {
    shell.openPath(getCacheDir())
  }

  @IpcMethod()
  getCacheLimit(_context: IpcContext): number {
    return store.get(StoreKey.CacheSizeLimit) || 0
  }

  @IpcMethod()
  async clearCache(_context: IpcContext): Promise<void> {
    // Through Chromium, which owns the cache files while the app runs, instead of deleting them
    // under it or, on Windows, running a batch file in a console window
    await session.defaultSession.clearCache().catch((error) => {
      logger.error("Failed to clear cache", error)
    })
  }

  @IpcMethod()
  limitCacheSize(_context: IpcContext, input: number): void {
    if (input === 0) {
      store.delete(StoreKey.CacheSizeLimit)
    } else {
      store.set(StoreKey.CacheSizeLimit, input)
    }
  }

  @IpcMethod()
  revealLogFile(_context: IpcContext) {
    return revealLogFile()
  }

  @IpcMethod()
  getCacheSize(_context: IpcContext) {
    return getCacheSize()
  }

  @IpcMethod()
  reportRendererError(_context: IpcContext, input: RendererErrorLogInput): void {
    logger.error("[renderer-error]", {
      ...input,
      phase: "startup",
    })
  }

  @IpcMethod()
  async showFolderDialog(context: IpcContext): Promise<string | null> {
    const senderWindow = (context.sender as Sender).getOwnerBrowserWindow()
    if (!senderWindow) return null

    const result = await dialog.showOpenDialog(senderWindow, {
      properties: ["openDirectory", "createDirectory"],
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  }

  @IpcMethod()
  async showOpenFileDialog(
    context: IpcContext,
    input?: { filters?: Array<{ name: string; extensions: string[] }> },
  ): Promise<string | null> {
    const senderWindow = (context.sender as Sender).getOwnerBrowserWindow()
    if (!senderWindow) return null
    const result = await dialog.showOpenDialog(senderWindow, {
      properties: ["openFile"],
      filters: input?.filters,
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  }

  @IpcMethod()
  async showSaveFileDialog(
    context: IpcContext,
    input: {
      defaultPath: string
      filters?: Array<{ name: string; extensions: string[] }>
    },
  ): Promise<string | null> {
    const senderWindow = (context.sender as Sender).getOwnerBrowserWindow()
    if (!senderWindow) return null
    const result = await dialog.showSaveDialog(senderWindow, input)
    return result.canceled ? null : (result.filePath ?? null)
  }

  private escapeHtml(value?: string): string {
    if (!value) return ""
    return value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;")
  }

  private buildEntryPrintHtml(input: ExportEntryAsPDFInput): string {
    const title = this.escapeHtml(input.title || "article")
    const sourceName = this.escapeHtml(input.sourceName || "")
    const author = this.escapeHtml(input.author || "")
    const publishedAt = this.escapeHtml(input.publishedAt || "")
    const url = this.escapeHtml(input.url || "")
    const content = input.contentHtml || ""

    return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <style>
      :root { color-scheme: light; }
      html, body { margin: 0; padding: 0; background: #fff; color: #111; }
      body {
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB",
          "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "Segoe UI",
          system-ui, sans-serif;
        line-height: 1.7;
        font-size: 16px;
      }
      main { max-width: 820px; margin: 0 auto; padding: 32px 24px 48px; }
      h1 { margin: 0 0 12px; font-size: 34px; line-height: 1.3; font-weight: 700; }
      .meta { color: #666; font-size: 14px; margin-bottom: 24px; }
      .meta span { margin-right: 12px; }
      .content img, .content video, .content iframe { max-width: 100%; height: auto; }
      .content pre, .content code { white-space: pre-wrap; word-break: break-word; }
      .content table { border-collapse: collapse; max-width: 100%; overflow-x: auto; display: block; }
      .content a { color: #0a7a43; text-decoration: none; }
      .source-link { margin-top: 20px; font-size: 13px; color: #666; word-break: break-all; }
      @page { margin: 14mm 10mm 14mm; }
    </style>
  </head>
  <body>
    <main>
      <h1>${title}</h1>
      <div class="meta">
        ${sourceName ? `<span>${sourceName}</span>` : ""}
        ${author ? `<span>${author}</span>` : ""}
        ${publishedAt ? `<span>${publishedAt}</span>` : ""}
      </div>
      <article class="content">${content}</article>
      ${url ? `<div class="source-link">原文链接：${url}</div>` : ""}
    </main>
  </body>
</html>`
  }

  @IpcMethod()
  async exportEntryAsPDF(
    context: IpcContext,
    input: ExportEntryAsPDFInput,
  ): Promise<{ success: boolean; canceled?: boolean }> {
    const senderWindow = (context.sender as Sender).getOwnerBrowserWindow()
    if (!senderWindow) return { success: false }

    // 清洗标题为安全文件名：兼容中英文标点与常见非法字符
    const normalizedTitle = (input.title || "article")
      .normalize("NFKC")
      .replaceAll(/[/\\?%*:|"<>]/g, "_")
      .replaceAll("：", "_")
      .replaceAll(/\s+/g, " ")
      .trim()
      .replaceAll(/[. ]+$/g, "")
    const safeName =
      Array.from(normalizedTitle)
        .filter((char) => {
          const code = char.codePointAt(0) ?? 0
          return !(code <= 0x1f || code === 0x7f)
        })
        .join("") || "article"

    let filePath: string

    if (input.savePath) {
      // 配置了默认路径：直接写入，不弹对话框
      filePath = path.join(input.savePath, `${safeName}.pdf`)
    } else {
      // 未配置默认路径：弹出系统「另存为」对话框
      const result = await dialog.showSaveDialog(senderWindow, {
        defaultPath: path.join(app.getPath("downloads"), `${safeName}.pdf`),
        filters: [{ name: "PDF Files", extensions: ["pdf"] }],
      })
      if (result.canceled || !result.filePath) return { success: false, canceled: true }
      filePath = result.filePath
    }

    try {
      const pdfBuffer = await pdfApplicationService.renderEntryPdf(input)
      await fsp.writeFile(filePath, pdfBuffer)
    } catch (error) {
      console.error("[AppService] exportEntryAsPDF failed", error)
      return { success: false }
    }
    return { success: true }
  }
}
