import { join } from "node:path"

import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"

import { backupApplicationService } from "~/application/backup/service"
import { settingsApplicationService } from "~/application/settings/service"
import {
  hubAddress,
  hubCandidates,
  replicaCoordinator,
} from "~/application/sync/replica-coordinator"
import { changeSyncRole } from "~/application/sync/sync-bridge"
import { syncJournal } from "~/application/sync/sync-journal"
import { store } from "~/lib/store"
import { DBManager } from "~/manager/db"
import { getAdvertisedEndpoints, RemoteServerManager } from "~/remote/manager"
import { getMainRuntime } from "~/runtime/registry"
import type { ReplicaSyncRole } from "~/runtime/types"

export class SyncService extends IpcService {
  static override readonly groupName = "sync"

  @IpcMethod()
  async getStatus(_ctx: IpcContext) {
    await DBManager.waitUntilUsable()
    const remote = RemoteServerManager.getStatus()
    const tokenSource: "env" | "store" | "none" = process.env.SUHUI_AUTH_TOKEN?.trim()
      ? "env"
      : store.get("replicaSyncConfig")?.encryptedHubToken
        ? "store"
        : "none"
    return {
      ...(await replicaCoordinator.getStatus()),
      tokenSource,
      remoteRunning: remote.running,
      remoteEndpoints: getAdvertisedEndpoints(remote),
    }
  }

  @IpcMethod()
  async updateConfig(
    _ctx: IpcContext,
    input: {
      role: ReplicaSyncRole
      hubUrl?: string | null
      authToken?: string | null
      clusterServerId?: string | null
      failoverEnabled?: boolean
      hubCandidates?: string[]
      failoverTimeoutMs?: number
    },
  ) {
    await DBManager.waitUntilUsable()
    if (!["standalone", "hub", "replica"].includes(input.role)) throw new Error("无效的同步角色")
    const nodeId = settingsApplicationService.getNodeId()
    const config = store.get("replicaSyncConfig")
    const runtime = getMainRuntime()
    const next = { ...config, role: input.role, nodeId }
    if (input.failoverEnabled !== undefined) next.failoverEnabled = input.failoverEnabled
    if (input.hubCandidates !== undefined) next.hubCandidates = hubCandidates(input.hubCandidates)
    if (input.failoverTimeoutMs !== undefined) {
      if (!Number.isSafeInteger(input.failoverTimeoutMs) || input.failoverTimeoutMs <= 0)
        throw new Error("自动选主超时时间无效")
      next.failoverTimeoutMs = input.failoverTimeoutMs
    }
    if (input.hubUrl !== undefined)
      next.hubUrl = input.hubUrl?.trim() ? hubAddress(input.hubUrl.trim()) : null
    if (input.clusterServerId !== undefined)
      next.clusterServerId = input.clusterServerId?.trim() || null
    if (input.authToken !== undefined) {
      const token = input.authToken?.trim()
      if (token && !runtime.isSecretEncryptionAvailable())
        throw new Error("当前无法安全保存同步令牌")
      next.encryptedHubToken = token ? runtime.encryptSecret(token) : null
    }
    await replicaCoordinator.stop()
    await changeSyncRole(async () => {
      const previous = store.get("replicaSyncConfig")?.role
      store.set("replicaSyncConfig", next)
      if (input.role === "hub") {
        if (previous !== "hub") await syncJournal.bumpHubEpoch()
        else await syncJournal.ensureHubState()
      }
      replicaCoordinator.start()
    })
    return this.getStatus(_ctx)
  }

  @IpcMethod()
  testConnection(
    _ctx: IpcContext,
    input: { hubUrl: string; authToken?: string | null; useSavedToken?: boolean },
  ) {
    return replicaCoordinator.testConnection(input)
  }

  @IpcMethod()
  async syncNow(_ctx: IpcContext) {
    await DBManager.waitUntilUsable()
    await replicaCoordinator.syncNow()
    return this.getStatus(_ctx)
  }

  @IpcMethod()
  async exportBaselineBackup(
    _ctx: IpcContext,
    filePath?: string,
    rendererSettings?: Record<string, string>,
  ) {
    await DBManager.waitUntilUsable()
    if (store.get("replicaSyncConfig")?.role !== "hub")
      throw new Error("请在主机 A 导出同步基准备份")
    const path =
      filePath ?? join(getMainRuntime().getUserDataPath(), `baseline-${Date.now()}.suhui-backup`)
    return {
      path,
      validation: await backupApplicationService.exportToFile(path, undefined, rendererSettings),
    }
  }
}
