import { randomUUID } from "node:crypto"

import { store } from "~/lib/store"
import { remoteAuthService } from "~/remote/auth"
import { getMainRuntime } from "~/runtime/registry"

export type RemoteCapabilities = {
  serverId: string
  endpoints?: string[]
  auth: "none" | "bearer"
  passwordLogin: boolean
  search: true
  translation: true
  annotationsLibrary: true
  offlineSync: true
  feedHistory: true
  desktopHosted: boolean
  pdfExport: boolean
  rsshubConfig: true
  importExport: true
  nativeFolderPicker: false
  openAtLogin: false
  systemFonts: false
  systemNotifications: false
  systemProxy: false
  tray: false
  windowControls: false
}

export type RemoteSettings = {
  appearance: "light" | "dark" | "system"
  rsshubCustomUrl: string
  feedReadability: Record<string, boolean>
}

export type RemoteSettingsUpdate = Partial<Omit<RemoteSettings, "feedReadability">> & {
  feedReadability?: Record<string, boolean | null> | null
}

const capabilities: Omit<
  RemoteCapabilities,
  "serverId" | "auth" | "passwordLogin" | "desktopHosted" | "pdfExport"
> = {
  search: true,
  translation: true,
  annotationsLibrary: true,
  offlineSync: true,
  feedHistory: true,
  importExport: true,
  nativeFolderPicker: false,
  openAtLogin: false,
  rsshubConfig: true,
  systemFonts: false,
  systemNotifications: false,
  systemProxy: false,
  tray: false,
  windowControls: false,
}

export class SettingsApplicationService {
  getServerId(): string {
    const value = store.get("serverId")
    const storedId = typeof value === "string" ? value.trim() : ""
    if (storedId) return storedId

    const id = randomUUID()
    store.set("serverId", id)
    return id
  }

  getCapabilities(): RemoteCapabilities {
    const runtime = getMainRuntime()
    return {
      ...capabilities,
      serverId: this.getServerId(),
      auth: remoteAuthService.isAuthEnabled() ? "bearer" : "none",
      passwordLogin: remoteAuthService.isPasswordLoginEnabled(),
      desktopHosted: runtime.kind === "electron",
      pdfExport: typeof runtime.renderHtmlToPdf === "function",
    }
  }

  getSettings(): RemoteSettings {
    return {
      appearance: getMainRuntime().getAppearance(),
      rsshubCustomUrl: store.get("rsshubCustomUrl") ?? "",
      feedReadability: this.getFeedReadability(),
    }
  }

  updateSettings(input: RemoteSettingsUpdate) {
    if (input.appearance && ["light", "dark", "system"].includes(input.appearance)) {
      getMainRuntime().setAppearance(input.appearance)
    }

    if (input.rsshubCustomUrl !== undefined) {
      this.setRsshubCustomUrl(input.rsshubCustomUrl)
    }

    const { feedReadability } = input
    if (feedReadability === null) {
      store.set("feedReadability", {})
    } else if (typeof feedReadability === "object" && !Array.isArray(feedReadability)) {
      const next = new Map(Object.entries(this.getFeedReadability()))
      for (const [feedId, enabled] of Object.entries(feedReadability)) {
        if (!feedId) continue
        if (typeof enabled === "boolean") next.set(feedId, enabled)
        else if (enabled === null) next.delete(feedId)
      }
      store.set("feedReadability", Object.fromEntries(next))
    }

    return this.getSettings()
  }

  getFeedReadability(): Record<string, boolean> {
    const value = store.get("feedReadability")
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    return Object.fromEntries(
      Object.entries(value).filter(([feedId, enabled]) => feedId && typeof enabled === "boolean"),
    )
  }

  setFeedReadability(feedId: string, enabled: boolean | null) {
    this.updateSettings({ feedReadability: { [feedId]: enabled } })
  }

  getRsshubCustomUrl() {
    return store.get("rsshubCustomUrl") ?? ""
  }

  setRsshubCustomUrl(url: string) {
    const trimmed = (url || "").trim()
    if (!trimmed) {
      store.delete("rsshubCustomUrl")
      return ""
    }
    store.set("rsshubCustomUrl", trimmed)
    return trimmed
  }
}

export const settingsApplicationService = new SettingsApplicationService()
