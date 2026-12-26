import { randomUUID } from "node:crypto"

import { store } from "~/lib/store"
import { remoteAuthService } from "~/remote/auth"
import { getMainRuntime } from "~/runtime/registry"

import { recordSettings } from "../sync/sync-bridge"

export type RemoteCapabilities = {
  serverId: string
  nodeId: string
  replicaLagMs?: number | null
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
  "serverId" | "nodeId" | "auth" | "passwordLogin" | "desktopHosted" | "pdfExport"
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

export function mergeFeedReadability(
  current: Record<string, boolean>,
  patch: Record<string, boolean | null> | null,
) {
  if (patch === null) return {}
  const next = new Map(Object.entries(current))
  for (const [feedId, enabled] of Object.entries(patch)) {
    if (!feedId) continue
    if (typeof enabled === "boolean") next.set(feedId, enabled)
    else if (enabled === null) next.delete(feedId)
  }
  return Object.fromEntries(next)
}

export class SettingsApplicationService {
  getServerId(): string {
    const cluster = store.get("replicaSyncConfig")?.clusterServerId?.trim()
    if (cluster) return cluster
    const value = store.get("serverId")
    const storedId = typeof value === "string" ? value.trim() : ""
    if (storedId) return storedId

    const id = randomUUID()
    store.set("serverId", id)
    return id
  }

  getNodeId(): string {
    const config = store.get("replicaSyncConfig")
    const existing = config?.nodeId?.trim()
    if (existing) return existing
    const nodeId = randomUUID()
    store.set("replicaSyncConfig", { role: "standalone", ...config, nodeId })
    return nodeId
  }

  getCapabilities(): RemoteCapabilities {
    const runtime = getMainRuntime()
    return {
      ...capabilities,
      serverId: this.getServerId(),
      nodeId: this.getNodeId(),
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

  async updateSettings(input: RemoteSettingsUpdate) {
    if (input.appearance && ["light", "dark", "system"].includes(input.appearance)) {
      getMainRuntime().setAppearance(input.appearance)
    }

    if (input.rsshubCustomUrl !== undefined) {
      this.writeRsshubUrl(input.rsshubCustomUrl)
    }

    const { feedReadability } = input
    if (feedReadability !== undefined) {
      store.set("feedReadability", mergeFeedReadability(this.getFeedReadability(), feedReadability))
    }

    const result = this.getSettings()
    if (input.rsshubCustomUrl !== undefined || feedReadability !== undefined)
      await recordSettings({
        ...(input.rsshubCustomUrl !== undefined ? { rsshubCustomUrl: result.rsshubCustomUrl } : {}),
        ...(feedReadability !== undefined ? { feedReadability } : {}),
      })
    return result
  }

  getFeedReadability(): Record<string, boolean> {
    const value = store.get("feedReadability")
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    return Object.fromEntries(
      Object.entries(value).filter(([feedId, enabled]) => feedId && typeof enabled === "boolean"),
    )
  }

  setFeedReadability(feedId: string, enabled: boolean | null) {
    return this.updateSettings({ feedReadability: { [feedId]: enabled } })
  }

  getRsshubCustomUrl() {
    return store.get("rsshubCustomUrl") ?? ""
  }

  async setRsshubCustomUrl(url: string) {
    const rsshubCustomUrl = this.writeRsshubUrl(url)
    await recordSettings({ rsshubCustomUrl })
    return rsshubCustomUrl
  }

  private writeRsshubUrl(url: string) {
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
