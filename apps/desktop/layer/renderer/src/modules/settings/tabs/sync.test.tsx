import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
;(globalThis as { React?: typeof React }).React = React

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  updateConfig: vi.fn(),
  testConnection: vi.fn(),
  syncNow: vi.fn(),
  exportBaselineBackup: vi.fn(),
}))

vi.mock("~/lib/client", () => ({
  ipcServices: {
    sync: mocks,
    app: { showSaveFileDialog: vi.fn() },
  },
}))

vi.mock("~/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

import type { ReplicaSyncStatus } from "./sync"
import { SettingSync } from "./sync"

const renderWithStatus = (status: ReplicaSyncStatus) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  queryClient.setQueryData(["settings", "replica-sync-status"], status)
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <SettingSync />
    </QueryClientProvider>,
  )
}

describe("SettingSync", () => {
  it("renders standalone status and role selector", () => {
    const html = renderWithStatus({
      role: "standalone",
      enabled: false,
      failoverEnabled: false,
      hubCandidates: [],
      hasAuthToken: false,
      tokenSource: "none",
      clusterServerId: "cluster-1",
      nodeId: "node-12345678",
      pendingCount: 0,
      connected: false,
      lastError: null,
      remoteRunning: false,
      remoteEndpoints: [],
    })
    expect(html).toContain("单机模式（未启用双机同步）")
    expect(html).toContain("主机 (Hub)")
    expect(html).toContain("副本 (Replica)")
    expect(html).not.toContain("自动选主容灾")
  })

  it("renders hub status with sequence and advertised endpoints", () => {
    const html = renderWithStatus({
      role: "hub",
      enabled: true,
      failoverEnabled: true,
      hubCandidates: ["http://192.168.1.10:3000", "http://192.168.1.11:3000"],
      hasAuthToken: true,
      tokenSource: "store",
      clusterServerId: "cluster-hub",
      nodeId: "node-hub-1234",
      pendingCount: 0,
      connected: false,
      hubEpoch: 2,
      currentSeq: 42,
      lastError: null,
      remoteRunning: true,
      remoteEndpoints: ["http://192.168.1.10:3000", "http://100.64.0.2:3000"],
    })
    expect(html).toContain("主机运行中 · Epoch 2 · 变更序号 #42")
    expect(html).toContain("cluster-hub")
    expect(html).toContain("http://192.168.1.10:3000")
    expect(html).toContain("http://100.64.0.2:3000")
    expect(html).toContain("导出同步基准备份")
    expect(html).toContain("自动选主容灾")
    expect(html).toContain("候选主机优先级列表")
    expect(html).toContain("http://192.168.1.10:3000\nhttp://192.168.1.11:3000")
  })

  it("renders replica RESYNC_REQUIRED alert cleanly", () => {
    const html = renderWithStatus({
      role: "replica",
      enabled: true,
      failoverEnabled: false,
      hubCandidates: [],
      hubUrl: "http://100.64.0.2:3000",
      hasAuthToken: true,
      tokenSource: "store",
      clusterServerId: "cluster-hub",
      nodeId: "node-rep-1234",
      pendingCount: 3,
      connected: false,
      hubEpoch: 1,
      lastAppliedSeq: 15,
      lastSyncedAt: 1700000000000,
      lastError: "RESYNC_REQUIRED",
    })
    expect(html).toContain("需要重新对齐基线")
    expect(html).toContain("待推送：3 条")
    expect(html).toContain("自动选主容灾")
    expect(html).toContain("立即同步")
    expect(html).toContain("http://100.64.0.2:3000")
  })
})
