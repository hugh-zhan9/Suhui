import { Button } from "@suhui/components/ui/button/index.js"
import { Input } from "@suhui/components/ui/input/Input.js"
import { TextArea } from "@suhui/components/ui/input/TextArea.js"
import { Label } from "@suhui/components/ui/label/index.jsx"
import { SegmentGroup, SegmentItem } from "@suhui/components/ui/segment/index.jsx"
import { cn } from "@suhui/utils/utils"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"

import { ipcServices } from "~/lib/client"
import { toast } from "~/lib/toast"

import { SettingDescription, SettingSwitch } from "../control"
import { SettingItemGroup } from "../section"

export type ReplicaSyncRole = "standalone" | "hub" | "replica"

export type ReplicaSyncStatus = {
  role: ReplicaSyncRole
  enabled: boolean
  failoverEnabled: boolean
  hubCandidates: string[]
  hubUrl?: string | null
  hasAuthToken: boolean
  tokenSource?: "env" | "store" | "none"
  clusterServerId: string
  nodeId: string
  pendingCount: number
  connected: boolean
  hubEpoch?: number
  currentSeq?: number
  lastAppliedSeq?: number
  lastSyncedAt?: number | null
  lastError: string | null
  remoteRunning?: boolean
  remoteEndpoints?: string[]
}

type SyncIpc = {
  getStatus: () => Promise<ReplicaSyncStatus>
  updateConfig: (input: {
    role: ReplicaSyncRole
    failoverEnabled?: boolean
    hubCandidates?: string[]
    hubUrl?: string | null
    authToken?: string | null
    clusterServerId?: string | null
  }) => Promise<ReplicaSyncStatus>
  testConnection: (input: {
    hubUrl: string
    authToken?: string | null
    useSavedToken?: boolean
  }) => Promise<{
    clusterServerId: string
    nodeId: string
    hubEpoch: number
    currentSeq: number
    minAvailableSeq: number
    serverTime: number
  }>
  syncNow: () => Promise<ReplicaSyncStatus>
  exportBaselineBackup: (
    filePath?: string,
    rendererSettings?: Record<string, string>,
  ) => Promise<{ path: string; validation: { footer: { recordCount: number } } }>
}

type SaveFileDialogIpc = {
  showSaveFileDialog: (input: {
    defaultPath: string
    filters?: Array<{ name: string; extensions: string[] }>
  }) => Promise<string | null>
}

const ROLE_OPTIONS: Array<{ value: ReplicaSyncRole; label: string }> = [
  { value: "standalone", label: "单机模式" },
  { value: "hub", label: "主机 (Hub)" },
  { value: "replica", label: "副本 (Replica)" },
]

const ROLE_LABELS: Record<ReplicaSyncRole, string> = {
  standalone: "单机模式",
  hub: "主机 (Hub)",
  replica: "副本 (Replica)",
}

const formatTimestamp = (value?: number | null) => {
  if (!value) return "尚未同步"
  return new Date(value).toLocaleString()
}

const captureRendererSettings = () =>
  Object.fromEntries(
    ["follow:general", "follow:ui"].flatMap((key) => {
      const value = window.localStorage.getItem(key)
      return value === null ? [] : [[key, value]]
    }),
  )

const generateRandomToken = () => {
  const bytes = new Uint8Array(24)
  window.crypto.getRandomValues(bytes)
  return `sht_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`
}

const copyText = async (value: string, label: string) => {
  try {
    await navigator.clipboard.writeText(value)
    toast.success(`已复制${label}`)
  } catch (error) {
    toast.error(`复制${label}失败`, {
      description: error instanceof Error ? error.message : String(error),
    })
  }
}

export const SettingSync = () => {
  const syncIpc = ipcServices?.sync as SyncIpc | undefined
  const appIpc = ipcServices?.app as SaveFileDialogIpc | undefined

  const {
    data: status,
    isLoading,
    refetch,
  } = useQuery({
    queryKey: ["settings", "replica-sync-status"],
    queryFn: async () => (syncIpc ? syncIpc.getStatus() : null),
    refetchInterval: (query) => {
      const role = query.state.data?.role
      return role === "replica" || role === "hub" ? 5000 : false
    },
  })

  const [roleDraft, setRole] = useState<ReplicaSyncRole>()
  const [urlDraft, setHubUrl] = useState<string>()
  const [failoverDraft, setFailoverEnabled] = useState<boolean>()
  const [candidatesDraft, setCandidates] = useState<string>()
  const role = roleDraft ?? status?.role ?? "standalone"
  const hubUrl = urlDraft ?? status?.hubUrl ?? ""
  const failoverEnabled = failoverDraft ?? status?.failoverEnabled ?? false
  const candidates = candidatesDraft ?? status?.hubCandidates.join("\n") ?? ""
  const [authToken, setAuthToken] = useState("")
  const [clusterDraft, setClusterServerId] = useState<string>()
  const clusterServerId = clusterDraft ?? status?.clusterServerId ?? ""
  const [showAdvancedClusterId, setShowAdvancedClusterId] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [probeSummary, setProbeSummary] = useState<string | null>(null)

  const tokenPlaceholder =
    status?.tokenSource === "env"
      ? "已通过环境变量 SUHUI_AUTH_TOKEN 配置（此处留空则继续沿用）"
      : status?.hasAuthToken
        ? "已加密保存共享令牌（留空则保持不变）"
        : "输入与另一台电脑及 iPhone 相同的静态令牌"

  const handleGenerateToken = async () => {
    const token = generateRandomToken()
    setAuthToken(token)
    await copyText(token, "新生成的共享令牌")
  }

  const handleSave = async () => {
    if (!syncIpc || saving) return
    const trimmedHubUrl = hubUrl.trim()
    if (role === "replica" && !trimmedHubUrl) {
      toast.error("请先填写主机地址", {
        description:
          "例如局域网地址 http://192.168.1.10:3000 或 Tailscale 地址 http://100.x.x.x:3000",
      })
      return
    }
    if (role === "hub" && status?.role !== "hub") {
      const confirmed = window.confirm(
        "切换为主机 (Hub) 会创建新的同步代际 (Epoch)。如果你之前已有副本机，需要重新导出并恢复基准备份。确认继续？",
      )
      if (!confirmed) return
    }

    setSaving(true)
    try {
      const payload: Parameters<SyncIpc["updateConfig"]>[0] = { role }
      if (role !== "standalone") {
        payload.failoverEnabled = failoverEnabled
        payload.hubCandidates = candidates
          .split("\n")
          .map((url) => url.trim())
          .filter(Boolean)
      }
      if (role === "replica") {
        payload.hubUrl = trimmedHubUrl
      } else if (role === "standalone") {
        payload.hubUrl = null
      }
      if (authToken.trim()) {
        payload.authToken = authToken.trim()
      }
      if (showAdvancedClusterId && clusterServerId.trim()) {
        payload.clusterServerId = clusterServerId.trim()
      }

      const next = await syncIpc.updateConfig(payload)
      setAuthToken("")
      setProbeSummary(null)
      toast.success(`已保存并切换到${ROLE_LABELS[next.role]}`)
      await refetch()
      setRole(undefined)
      setHubUrl(undefined)
      setClusterServerId(undefined)
      setFailoverEnabled(undefined)
      setCandidates(undefined)
    } catch (error) {
      toast.error("保存同步配置失败", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setSaving(false)
    }
  }

  const handleTestConnection = async () => {
    if (!syncIpc || testing) return
    const trimmedHubUrl = hubUrl.trim()
    if (!trimmedHubUrl) {
      toast.error("请先填写主机地址")
      return
    }
    setTesting(true)
    setProbeSummary(null)
    const startedAt = performance.now()
    try {
      const handshake = await syncIpc.testConnection({
        hubUrl: trimmedHubUrl,
        authToken: authToken.trim() || undefined,
        useSavedToken: !authToken.trim() && Boolean(status?.hasAuthToken),
      })
      const rttMs = Math.max(1, Math.round(performance.now() - startedAt))
      if (!clusterServerId.trim() && handshake.clusterServerId) {
        setClusterServerId(handshake.clusterServerId)
      }
      const summary = `连通正常 (${rttMs} ms) · Epoch ${handshake.hubEpoch} · 当前序号 #${handshake.currentSeq}`
      setProbeSummary(summary)
      toast.success("已连通主机 A", { description: summary })
    } catch (error) {
      toast.error("无法连接主机 A", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setTesting(false)
    }
  }

  const handleSyncNow = async () => {
    if (!syncIpc || syncing) return
    setSyncing(true)
    try {
      const next = await syncIpc.syncNow()
      toast.success("同步已完成", {
        description: `已同步至序号 #${next.lastAppliedSeq ?? 0}，待推送 ${next.pendingCount} 条`,
      })
      await refetch()
    } catch (error) {
      toast.error("同步失败", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setSyncing(false)
    }
  }

  const handleExportBaseline = async () => {
    if (!syncIpc || exporting) return
    setExporting(true)
    try {
      const defaultPath = `suhui-baseline-${new Date().toISOString().slice(0, 10)}.suhui-backup`
      const targetPath = appIpc
        ? await appIpc.showSaveFileDialog({
            defaultPath,
            filters: [{ name: "Suhui Backup", extensions: ["suhui-backup"] }],
          })
        : undefined
      if (appIpc && !targetPath) return
      const result = await syncIpc.exportBaselineBackup(
        targetPath ?? undefined,
        captureRendererSettings(),
      )
      toast.success("同步基准备份已导出", {
        description: `共 ${result.validation.footer.recordCount} 条记录，保存至 ${result.path}`,
      })
    } catch (error) {
      toast.error("导出基准备份失败", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setExporting(false)
    }
  }

  if (!syncIpc) {
    return (
      <SettingItemGroup>
        <SettingDescription>多设备同步仅在 Electron 桌面端可用。</SettingDescription>
      </SettingItemGroup>
    )
  }

  const activeRole = status?.role ?? "standalone"
  const isResyncRequired = status?.lastError === "RESYNC_REQUIRED"
  const statusTone =
    activeRole === "standalone"
      ? "neutral"
      : isResyncRequired || status?.lastError
        ? "error"
        : activeRole === "hub"
          ? status?.remoteRunning
            ? "ok"
            : "warn"
          : status?.connected
            ? "ok"
            : "warn"

  const statusHeadline =
    isLoading || !status
      ? "正在读取同步状态..."
      : activeRole === "standalone"
        ? "单机模式（未启用双机同步）"
        : activeRole === "hub"
          ? status.remoteRunning
            ? `主机运行中 · Epoch ${status.hubEpoch ?? 1} · 变更序号 #${status.currentSeq ?? 0}`
            : "主机模式已启用，但远程 HTTP 服务未启动"
          : isResyncRequired
            ? "需要重新对齐基线（主机代际或日志范围已变更）"
            : status.connected
              ? `已连接主机 A · 序号 #${status.lastAppliedSeq ?? 0}`
              : "等待连接主机 A（离线可正常阅读与标注）"

  return (
    <div className="mt-4 space-y-6">
      <div className="rounded-lg border border-border bg-fill-quaternary p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-medium text-text">
              <span
                className={cn(
                  "inline-block size-2 shrink-0 rounded-full",
                  statusTone === "ok" && "bg-emerald-500",
                  statusTone === "warn" && "bg-amber-500",
                  statusTone === "error" && "bg-red-500",
                  statusTone === "neutral" && "bg-zinc-400",
                )}
              />
              <span>{statusHeadline}</span>
            </div>
            {status && activeRole !== "standalone" && (
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-secondary">
                <span>集群 ID：{status.clusterServerId}</span>
                <span>节点 ID：{status.nodeId.slice(0, 8)}</span>
                {activeRole === "replica" && (
                  <>
                    <span>待推送：{status.pendingCount} 条</span>
                    <span>最近同步：{formatTimestamp(status.lastSyncedAt)}</span>
                  </>
                )}
              </div>
            )}
          </div>
          {activeRole === "replica" && (
            <Button
              size="sm"
              variant="outline"
              disabled={syncing || isResyncRequired}
              onClick={() => void handleSyncNow()}
            >
              {syncing ? "同步中..." : "立即同步"}
            </Button>
          )}
        </div>

        {status?.lastError && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
            {isResyncRequired ? (
              <span>
                检测到主机 A 的同步代际已重置或历史日志已超出增量范围。请在主机 A
                重新导出「同步基准备份」，再在本机「数据 → 完整替换恢复」导入后即可恢复实时同步。
              </span>
            ) : (
              <span className="select-text">最近同步错误：{status.lastError}</span>
            )}
          </div>
        )}
      </div>

      <SettingItemGroup>
        <div className="mb-3 flex items-center justify-between gap-4">
          <Label className="text-sm font-medium">本机同步角色</Label>
          <SegmentGroup
            className="h-8"
            value={role}
            onValueChanged={(value) => {
              setRole(value as ReplicaSyncRole)
              setProbeSummary(null)
            }}
          >
            {ROLE_OPTIONS.map((option) => (
              <SegmentItem key={option.value} value={option.value} label={option.label} />
            ))}
          </SegmentGroup>
        </div>
        <SettingDescription>
          推荐由 24 小时常开机作为「主机 (Hub)」统一抓取 RSS / X 源；另一台电脑设为「副本
          (Replica)」，通过局域网或 Tailscale 与主机双向异步同步。iPhone 无需开
          Tailscale，进入任一局域网即可自动无缝切换。
        </SettingDescription>
      </SettingItemGroup>

      {role !== "standalone" && (
        <SettingItemGroup>
          <SettingSwitch
            label="自动选主容灾（Auto-Failover）"
            checked={failoverEnabled}
            onCheckedChange={setFailoverEnabled}
          />
          {failoverEnabled && (
            <div className="space-y-1.5">
              <Label htmlFor="sync-hub-candidates">候选主机优先级列表</Label>
              <TextArea
                id="sync-hub-candidates"
                rows={3}
                className="resize-y font-mono text-xs"
                placeholder={"http://192.168.1.10:41595\nhttp://192.168.1.11:41595"}
                value={candidates}
                onChange={(event) => setCandidates(event.target.value)}
              />
              <SettingDescription>
                每行一个 URL，按优先级从高到低排列。各节点使用相同的列表和共享静态令牌。
                候选主机需开启远程访问，未列入的副本只跟随当前主机。
              </SettingDescription>
            </div>
          )}
        </SettingItemGroup>
      )}

      {role === "standalone" && (
        <SettingItemGroup>
          <SettingDescription>
            单机模式下本机独立运行，不记录变更日志，也不向外连接其他 Suhui 主机。
          </SettingDescription>
          <div className="mt-3">
            <Button
              disabled={saving || activeRole === "standalone"}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中..." : "切换为单机模式"}
            </Button>
          </div>
        </SettingItemGroup>
      )}

      {role === "hub" && (
        <SettingItemGroup>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="sync-hub-token" className="text-sm font-medium">
                共享静态令牌
              </Label>
              <div className="flex items-center gap-2">
                <Input
                  id="sync-hub-token"
                  type="password"
                  value={authToken}
                  onChange={(event) => setAuthToken(event.target.value)}
                  placeholder={tokenPlaceholder}
                  className="flex-1 text-xs"
                />
                <Button variant="outline" size="sm" onClick={() => void handleGenerateToken()}>
                  生成随机令牌
                </Button>
              </div>
              <SettingDescription>
                主机 A、副本机 B 与 iPhone 共用同一个静态令牌。令牌会使用系统钥匙串加密保存。
              </SettingDescription>
            </div>

            {status?.remoteEndpoints && status.remoteEndpoints.length > 0 && (
              <div className="space-y-1.5">
                <Label className="text-sm font-medium">本机可访问地址（供副本机填写）</Label>
                <div className="space-y-1.5">
                  {status.remoteEndpoints.map((endpoint) => (
                    <div
                      key={endpoint}
                      className="flex items-center justify-between rounded-md border border-border bg-fill-quaternary px-3 py-1.5 text-xs"
                    >
                      <code className="select-text text-text">{endpoint}</code>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void copyText(endpoint, "主机地址")}
                      >
                        复制
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button disabled={saving} onClick={() => void handleSave()}>
                {saving ? "保存中..." : "保存主机配置"}
              </Button>
              <Button
                variant="outline"
                disabled={exporting || activeRole !== "hub"}
                onClick={() => void handleExportBaseline()}
              >
                {exporting ? "导出中..." : "导出同步基准备份"}
              </Button>
              {status?.clusterServerId && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void copyText(status.clusterServerId, "集群 ID")}
                >
                  复制集群 ID
                </Button>
              )}
            </div>

            <div className="rounded-md border border-border/70 bg-fill-quaternary/60 p-3 text-xs leading-relaxed text-text-secondary">
              <div className="mb-1 font-medium text-text">首次部署步骤（以本机为初始基准）</div>
              <ol className="list-inside list-decimal space-y-1">
                <li>设置并保存上方的共享静态令牌（确保主机远程访问已开启）。</li>
                <li>点击「导出同步基准备份」生成 `.suhui-backup` 文件。</li>
                <li>
                  在副本机 B 打开「数据 →
                  完整替换恢复」导入该备份，再切到「副本」填写本机地址（局域网或 Tailscale
                  地址）和同一令牌即可。
                </li>
              </ol>
            </div>
          </div>
        </SettingItemGroup>
      )}

      {role === "replica" && (
        <SettingItemGroup>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="sync-replica-hub-url" className="text-sm font-medium">
                主机 A 地址
              </Label>
              <Input
                id="sync-replica-hub-url"
                value={hubUrl}
                onChange={(event) => {
                  setHubUrl(event.target.value)
                  setProbeSummary(null)
                }}
                placeholder="例如 http://192.168.1.10:3000 或 Tailscale 地址 http://100.x.x.x:3000"
                className="text-xs"
              />
              <SettingDescription>
                现在局域网联调可先填局域网 IP；分网后直接改成主机 A 的 Tailscale IP 或 MagicDNS
                地址并保存，不会重置数据。
              </SettingDescription>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="sync-replica-token" className="text-sm font-medium">
                共享静态令牌
              </Label>
              <Input
                id="sync-replica-token"
                type="password"
                value={authToken}
                onChange={(event) => setAuthToken(event.target.value)}
                placeholder={tokenPlaceholder}
                className="text-xs"
              />
            </div>

            <div>
              <button
                type="button"
                className="text-xs text-text-secondary underline-offset-2 hover:text-text hover:underline"
                onClick={() => setShowAdvancedClusterId((prev) => !prev)}
              >
                {showAdvancedClusterId ? "收起高级选项" : "高级：手动指定集群 ID（通常自动继承）"}
              </button>
              {showAdvancedClusterId && (
                <div className="mt-2 space-y-1.5">
                  <Input
                    value={clusterServerId}
                    onChange={(event) => setClusterServerId(event.target.value)}
                    placeholder="从基准备份自动继承，留空则不改动"
                    className="text-xs"
                  />
                  <SettingDescription>
                    恢复主机 A 的基准备份后会自动写入集群 ID，使 iPhone
                    在两个局域网间无缝切换时不清空离线库。
                  </SettingDescription>
                </div>
              )}
            </div>

            {probeSummary && (
              <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400">
                {probeSummary}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                variant="outline"
                disabled={testing}
                onClick={() => void handleTestConnection()}
              >
                {testing ? "测试中..." : "测试连接"}
              </Button>
              <Button disabled={saving} onClick={() => void handleSave()}>
                {saving ? "保存中..." : "保存副本配置"}
              </Button>
            </div>
          </div>
        </SettingItemGroup>
      )}
    </div>
  )
}
