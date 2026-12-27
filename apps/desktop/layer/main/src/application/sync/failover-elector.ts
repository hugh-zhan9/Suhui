import { getMainRuntime } from "~/runtime/registry"
import { getStaticToken } from "~/remote/auth"

import { settingsApplicationService as settings } from "../settings/service"
import { activeRole } from "./replica-config"
import type { ReplicaCoordinator } from "./replica-coordinator"
import { syncJournal } from "./sync-journal"

type Status = Awaited<ReturnType<ReplicaCoordinator["clusterStatus"]>>
type Candidate = Status & { url: string; rank: number }

export class FailoverElector {
  private timer?: NodeJS.Timeout
  private readonly controller = new AbortController()
  private checking?: Promise<void>
  private unhealthySince?: number
  private lastCheckAt?: number
  private unhealthyTicks = 0
  private maxEpoch = 0

  constructor(
    private readonly coordinator: ReplicaCoordinator,
    private readonly candidates: string[],
    private readonly timeoutMs = 90_000,
    private readonly intervalMs = 10_000,
  ) {}

  schedule(delayMs = 0) {
    if (this.controller.signal.aborted || this.checking) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.checking = this.check()
        .catch((error) => {
          if (!this.controller.signal.aborted)
            getMainRuntime().logger.warn("[sync] election failed", String(error))
        })
        .finally(() => {
          this.checking = undefined
          this.schedule(this.intervalMs)
        })
    }, delayMs).unref()
  }

  async stop() {
    clearTimeout(this.timer)
    this.controller.abort()
    await this.checking
  }

  private async check() {
    const token = getStaticToken()
    if (!token) throw new Error("自动选主需要共享静态令牌")
    const clusterServerId = settings.getServerId()
    const nodeId = settings.getNodeId()
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(4000)])
    const headers = { Authorization: "Bearer " + token }
    const results = await Promise.allSettled(
      this.candidates.map(async (url, rank): Promise<Candidate> => {
        const response = await fetch(url + "/api/cluster/status", {
          headers,
          signal,
          redirect: "error",
        })
        if (!response.ok) throw new Error("HTTP " + response.status)
        const { data } = (await response.json()) as { data: Status }
        return { ...data, url, rank }
      }),
    )
    if (this.controller.signal.aborted) return
    const online = results.flatMap((result) =>
      result.status === "fulfilled" && result.value.clusterServerId === clusterServerId
        ? [result.value]
        : [],
    )
    const self = online.find((peer) => peer.nodeId === nodeId)
    // A follower outside the candidate list still has an epoch to protect.
    const local = self ?? (await this.coordinator.clusterStatus())
    const others = online.filter((peer) => peer.nodeId !== nodeId)
    const epoch = Math.max(local.hubEpoch, ...others.map((peer) => peer.hubEpoch))
    const best = others
      .filter((peer) => peer.role === "hub" && peer.hubEpoch === epoch)
      .sort((a, b) => a.rank - b.rank)[0]
    this.maxEpoch = Math.max(this.maxEpoch, epoch)
    const now = Date.now()
    const suspended = this.lastCheckAt !== undefined && now - this.lastCheckAt > this.intervalMs * 3
    this.lastCheckAt = now
    if (best || activeRole === "hub") {
      this.unhealthySince = undefined
      this.unhealthyTicks = 0
    }

    if (activeRole === "hub") {
      const higherPriority = !!best && best.rank < (self?.rank ?? Infinity)
      if (epoch > local.hubEpoch || higherPriority)
        await this.coordinator.demote(best?.url ?? null, { hubEpoch: epoch, higherPriority })
      return
    }
    if (activeRole !== "replica") return
    if (best) {
      if (
        this.coordinator.requiresResync &&
        (!local.hubEpoch || syncJournal.resumeSeq(local.hubEpoch, local.seq, best) === null)
      )
        return
      if (best.url !== this.coordinator.hubUrl || this.coordinator.requiresResync) {
        await this.coordinator.redirect(best.url)
      } else if (
        self &&
        self.rank < best.rank &&
        self.seq === best.seq &&
        self.hubEpoch === best.hubEpoch
      ) {
        await this.coordinator.promote(best.hubEpoch + 1, {
          seq: self.seq,
          request: async () => {
            const response = await fetch(best.url + "/api/replica/handover", {
              method: "POST",
              headers: { ...headers, "Content-Type": "application/json" },
              body: JSON.stringify({
                candidateNodeId: nodeId,
                candidateUrl: self.url,
                expectedEpoch: best.hubEpoch,
                lastAppliedSeq: self.seq,
              }),
              signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(4000)]),
              redirect: "error",
            })
            if (response.status === 409) return false
            if (!response.ok) throw new Error("Handover HTTP " + response.status)
            const { data } = await response.json()
            if (
              data.clusterServerId !== clusterServerId ||
              data.newEpoch !== best.hubEpoch + 1 ||
              data.finalSeq !== self.seq
            )
              throw new Error("Invalid handover acknowledgement")
            return true
          },
        })
      }
      return
    }

    if (this.unhealthySince === undefined || suspended) {
      this.unhealthySince = now
      this.unhealthyTicks = 0
    }
    this.unhealthyTicks++
    if (
      !self ||
      (this.candidates.length >= 3 && !others.length) ||
      this.unhealthyTicks < 2 ||
      now - this.unhealthySince < this.timeoutMs
    )
      return
    const winner = online
      .filter((peer) => peer.role === "replica" && peer.failoverEnabled && peer.hubEpoch > 0)
      .sort((a, b) => b.hubEpoch - a.hubEpoch || b.seq - a.seq || a.rank - b.rank)[0]
    if (winner?.nodeId !== nodeId) return
    await this.coordinator.promote(this.maxEpoch + 1)
    this.unhealthySince = undefined
  }
}
