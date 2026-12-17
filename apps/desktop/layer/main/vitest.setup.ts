import { beforeAll, beforeEach } from "vitest"

async function installTestRuntime() {
  const electron = await import("electron").catch(() => undefined)
  if (!electron) return

  const { createElectronRuntime } = await import("./src/runtime/electron-runtime")
  const { setMainRuntime } = await import("./src/runtime/registry")
  setMainRuntime(createElectronRuntime({ electron }))
}

beforeAll(installTestRuntime)
beforeEach(installTestRuntime)
