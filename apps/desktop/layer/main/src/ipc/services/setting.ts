import { createRequire } from "node:module"

import { app } from "electron"
import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"

import { settingsApplicationService } from "~/application/settings/service"
import { WindowManager } from "~/manager/window"

import { setProxyConfig, updateProxy } from "../../lib/proxy"
import { store } from "../../lib/store"
import { getTrayConfig, setTrayConfig } from "../../lib/tray"

const require = createRequire(import.meta.url)

interface SetLoginItemSettingsInput {
  openAtLogin: boolean
  openAsHidden?: boolean
  path?: string
  args?: string[]
}

export class SettingService extends IpcService {
  static override readonly groupName = "setting"

  @IpcMethod()
  getLoginItemSettings(_context: IpcContext): Electron.LoginItemSettings {
    return app.getLoginItemSettings()
  }

  @IpcMethod()
  setLoginItemSettings(_context: IpcContext, input: SetLoginItemSettingsInput): void {
    app.setLoginItemSettings(input)
  }

  @IpcMethod()
  openSettingWindow(_context: IpcContext): void {
    WindowManager.showSetting()
  }

  @IpcMethod()
  async getSystemFonts(_context: IpcContext): Promise<string[]> {
    const fonts = await require("font-list").getFonts()
    return fonts.map((font: string) => font.replaceAll('"', ""))
  }

  @IpcMethod()
  getAppearance(_context: IpcContext): "light" | "dark" | "system" {
    return settingsApplicationService.getSettings().appearance
  }

  @IpcMethod()
  async setAppearance(
    _context: IpcContext,
    appearance: "light" | "dark" | "system",
  ): Promise<void> {
    await settingsApplicationService.updateSettings({ appearance })
  }

  @IpcMethod()
  getFeedReadability(_context: IpcContext): Record<string, boolean> {
    return settingsApplicationService.getFeedReadability()
  }

  @IpcMethod()
  async setFeedReadability(
    _context: IpcContext,
    payload: { feedId: string; enabled: boolean | null },
  ): Promise<void> {
    await settingsApplicationService.setFeedReadability(payload.feedId, payload.enabled)
  }

  @IpcMethod()
  getMinimizeToTray(_context: IpcContext): boolean {
    return getTrayConfig()
  }

  @IpcMethod()
  setMinimizeToTray(_context: IpcContext, minimize: boolean): void {
    setTrayConfig(minimize)
  }

  @IpcMethod()
  getProxyConfig(_context: IpcContext) {
    const proxy = store.get("proxy")
    return proxy ?? undefined
  }

  @IpcMethod()
  setProxyConfig(_context: IpcContext, config: string) {
    const result = setProxyConfig(config)
    updateProxy()
    return result
  }

  @IpcMethod()
  getMessagingToken(_context: IpcContext): string | null {
    return store.get("notifications-credentials") as string | null
  }

  @IpcMethod()
  getRsshubCustomUrl(_context: IpcContext): string {
    return settingsApplicationService.getRsshubCustomUrl()
  }

  @IpcMethod()
  async setRsshubCustomUrl(_context: IpcContext, url: string): Promise<void> {
    await settingsApplicationService.setRsshubCustomUrl(url)
  }
}
