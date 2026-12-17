import type { MainRuntime } from "./types"

let currentRuntime: MainRuntime | null = null

export function setMainRuntime(runtime: MainRuntime) {
  currentRuntime = runtime
}

export function resetMainRuntime() {
  currentRuntime = null
}

export function hasMainRuntime() {
  return currentRuntime !== null
}

export function getMainRuntime(): MainRuntime {
  if (!currentRuntime) throw new Error("MainRuntime is not initialized")
  return currentRuntime
}
