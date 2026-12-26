import type { ReplicaSyncRole } from "~/runtime/types"

import { settingsApplicationService } from "../settings/service"

export let activeRole: ReplicaSyncRole = "standalone"
export const isReplica = () => activeRole === "replica"
export function setActiveRole(role: ReplicaSyncRole) {
  activeRole = role
}

export const compareHlc = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1)

export class HlcClock {
  private ms = -1
  private counter = 0
  constructor(readonly nodeId: string) {}

  tick(now = Date.now()) {
    return this.advance(now, -1, 0)
  }

  receive(remoteHlc: string, now = Date.now()) {
    if (!/^\d{13}-\d{4}-.+$/.test(remoteHlc)) throw new Error("Invalid HLC")
    return this.advance(now, Number(remoteHlc.slice(0, 13)), Number(remoteHlc.slice(14, 18)))
  }

  private advance(now: number, remoteMs: number, count: number) {
    const ms = Math.max(now, this.ms, remoteMs)
    this.counter = Math.max(ms === this.ms ? this.counter : -1, ms === remoteMs ? count : -1) + 1
    this.ms = ms + Math.floor(this.counter / 10000)
    this.counter %= 10000
    if (!Number.isSafeInteger(this.ms) || this.ms < 0 || this.ms > 9999999999999)
      throw new Error("Invalid HLC time")
    return [
      String(this.ms).padStart(13, "0"),
      String(this.counter).padStart(4, "0"),
      this.nodeId,
    ].join("-")
  }
}

let clock: HlcClock | undefined
export function nodeClock() {
  const id = settingsApplicationService.getNodeId()
  if (clock?.nodeId !== id) clock = new HlcClock(id)
  return clock
}
