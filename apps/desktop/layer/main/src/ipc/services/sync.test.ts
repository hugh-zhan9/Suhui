import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { resetRuntimeDbType } from "@suhui/database/schemas/runtime"
import { expect, it, vi } from "vitest"

import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import { activeRole } from "~/application/sync/replica-config"
import { syncTransaction } from "~/application/sync/sync-bridge"
import { syncJournal } from "~/application/sync/sync-journal"
import { settingsApplicationService } from "~/application/settings/service"
import { DBManager } from "~/manager/db"
import { RemoteServerManager } from "~/remote/manager"
import { createNodeRuntime } from "~/runtime/node-runtime"
import { setMainRuntime, resetMainRuntime } from "~/runtime/registry"

import { SyncService } from "./sync"

vi.mock("electron-ipc-decorator", () => ({ IpcService: class {}, IpcMethod: () => () => {} }))

it("advertises the hub, invalidates standalone gaps and only reuses credentials explicitly", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "suhui-sync-ipc-"))
  const ctx = {} as never
  const service = new SyncService()
  vi.stubEnv("SUHUI_BONJOUR", "0")
  vi.stubEnv("SUHUI_AUTH_TOKEN", "")
  vi.stubEnv("SUHUI_PUBLIC_URL", "https://reader.example.org")
  vi.stubEnv("DB_TYPE", "sqlite")
  vi.stubEnv("DB_CONN", undefined)
  setMainRuntime(createNodeRuntime({ dataDir }))
  try {
    await DBManager.init()
    const { baseUrl } = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })
    const first = await service.updateConfig(ctx, { role: "hub", authToken: "test-credential" })
    expect(first).toMatchObject({
      failoverEnabled: false,
      hubCandidates: [],
      remoteRunning: true,
      remoteEndpoints: ["https://reader.example.org"],
    })
    const configured = await service.updateConfig(ctx, {
      role: "hub",
      failoverEnabled: true,
      hubCandidates: [baseUrl + "/", baseUrl],
    })
    expect(configured).toMatchObject({
      hubEpoch: first.hubEpoch,
      failoverEnabled: true,
      hubCandidates: [baseUrl],
    })
    await expect(
      service.updateConfig(ctx, {
        role: "hub",
        hubCandidates: ["file:///invalid"],
      }),
    ).rejects.toThrow("主机地址无效")
    expect((await service.getStatus(ctx)).hubCandidates).toEqual([baseUrl])
    expect(
      (await service.updateConfig(ctx, { role: "hub", failoverEnabled: false })).hubEpoch,
    ).toBe(first.hubEpoch)
    await service.updateConfig(ctx, { role: "standalone" })
    await settingsApplicationService.setFeedReadability("rss", true)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const bump = syncJournal.bumpHubEpoch.bind(syncJournal)
    vi.spyOn(syncJournal, "bumpHubEpoch").mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      await bump()
    })
    const rejoining = service.updateConfig(ctx, { role: "hub" })
    await entered.promise
    const concurrent = syncTransaction(async () => {
      const before = activeRole
      await settingsApplicationService.setFeedReadability("rss", false)
      return [before, activeRole]
    })
    release.resolve()
    const rejoined = await rejoining
    expect(await concurrent).toEqual(["hub", "hub"])
    expect((await syncJournal.getHandshakeInfo()).currentSeq).toBe(1)
    expect(rejoined.hubEpoch).toBe(first.hubEpoch! + 1)
    await expect(service.testConnection(ctx, { hubUrl: baseUrl })).rejects.toThrow("HTTP 401")
    expect(
      await service.testConnection(ctx, { hubUrl: baseUrl, useSavedToken: true }),
    ).toMatchObject({ nodeId: first.nodeId, hubEpoch: rejoined.hubEpoch })
  } finally {
    vi.restoreAllMocks()
    await replicaCoordinator.stop()
    await RemoteServerManager.stop()
    await DBManager.close()
    resetRuntimeDbType()
    resetMainRuntime()
    vi.unstubAllEnvs()
    await rm(dataDir, { recursive: true, force: true })
  }
})
