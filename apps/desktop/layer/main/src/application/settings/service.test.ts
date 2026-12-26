import { beforeEach, expect, it, vi } from "vitest"

import { SettingsApplicationService, settingsApplicationService } from "./service"

const values = vi.hoisted(() => new Map<string, unknown>())

vi.mock("~/lib/store", () => ({
  store: {
    get: (key: string) => values.get(key),
    set: (key: string, value: unknown) => values.set(key, value),
  },
}))
vi.mock("~/remote/auth", () => ({
  remoteAuthService: {
    isAuthEnabled: () => false,
    isPasswordLoginEnabled: () => false,
  },
}))
vi.mock("electron", () => ({ nativeTheme: { themeSource: "system" } }))

beforeEach(() => values.clear())

it("persists a stable server UUID", () => {
  const id = settingsApplicationService.getServerId()

  expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  expect(values.get("serverId")).toBe(id)
  expect(settingsApplicationService.getServerId()).toBe(id)
  expect(new SettingsApplicationService().getServerId()).toBe(id)
})

it("includes the trimmed stored server ID in capabilities", () => {
  values.set("serverId", "  existing-id  ")

  expect(settingsApplicationService.getCapabilities().serverId).toBe("existing-id")
})

it("reads only boolean preferences with nonempty feed IDs", () => {
  expect(settingsApplicationService.getFeedReadability()).toEqual({})
  values.set("feedReadability", [true, false])
  expect(settingsApplicationService.getFeedReadability()).toEqual({})
  values.set("feedReadability", { first: true, second: false, "": true, invalid: "true" })
  expect(settingsApplicationService.getSettings().feedReadability).toEqual({
    first: true,
    second: false,
  })
})

it("merges preferences, removes a single key, and clears the map", async () => {
  await settingsApplicationService.setFeedReadability("first", true)
  await settingsApplicationService.updateSettings({ feedReadability: { second: false, "": true } })
  expect(values.get("feedReadability")).toEqual({ first: true, second: false })

  await settingsApplicationService.setFeedReadability("first", null)
  expect(values.get("feedReadability")).toEqual({ second: false })

  expect(
    (await settingsApplicationService.updateSettings({ feedReadability: null })).feedReadability,
  ).toEqual({})
  expect(values.get("feedReadability")).toEqual({})
})
