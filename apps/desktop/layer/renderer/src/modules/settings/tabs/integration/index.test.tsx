// @vitest-environment happy-dom

import settingsEn from "@locales/settings/en.json"
import { defaultIntegrationSettings } from "@suhui/shared/settings/defaults"
import type { IntegrationSettings } from "@suhui/shared/settings/interface"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { COMMAND_ID } from "~/modules/command/commands/id"
import { isMutationCommandId } from "~/modules/command/mutation-command-ids"

import { SettingIntegration } from "./index"

const {
  setSyncSpy,
  getIntegrationSettingsSpy,
  setIntegrationSettingSpy,
  downloadJsonFileSpy,
  selectJsonFileSpy,
  toastSuccessSpy,
  toastErrorSpy,
  customIntegrationSectionSpy,
} = vi.hoisted(() => ({
  setSyncSpy: vi.fn(),
  getIntegrationSettingsSpy: vi.fn<() => IntegrationSettings>(),
  setIntegrationSettingSpy: vi.fn(),
  downloadJsonFileSpy: vi.fn(),
  selectJsonFileSpy: vi.fn<() => Promise<string>>(),
  toastSuccessSpy: vi.fn(),
  toastErrorSpy: vi.fn(),
  customIntegrationSectionSpy: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: vi.fn(() => ({
    t: (key: string) => (settingsEn as Record<string, string>)[key] ?? key,
  })),
}))

vi.mock("@suhui/components/ui/button/index.js", () => ({
  Button: ({ children, variant: _variant, size: _size, buttonClassName, ...props }: any) => (
    <button type="button" className={buttonClassName} {...props}>
      {children}
    </button>
  ),
}))

vi.mock("@suhui/components/ui/divider/index.js", () => ({
  Divider: () => <hr data-testid="divider" />,
}))

vi.mock("~/atoms/settings/integration", () => ({
  getIntegrationSettings: () => getIntegrationSettingsSpy(),
  setIntegrationSetting: (...args: unknown[]) => setIntegrationSettingSpy(...args),
}))

vi.mock("~/lib/export", () => ({
  downloadJsonFile: (...args: unknown[]) => downloadJsonFileSpy(...args),
  selectJsonFile: () => selectJsonFileSpy(),
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessSpy(...args),
    error: (...args: unknown[]) => toastErrorSpy(...args),
  },
}))

vi.mock("~/modules/x/XSettingsSection", () => ({
  XSettingsSection: () => <section data-testid="x-settings-section">X Settings Section</section>,
}))

vi.mock("../../modal/hooks", () => ({
  useSetSettingCanSync: vi.fn(() => setSyncSpy),
}))

vi.mock("./CustomIntegrationSection", () => ({
  CustomIntegrationSection: (props: { searchQuery: string }) => {
    customIntegrationSectionSpy(props)
    return (
      <section data-testid="custom-integration-section" data-search-query={props.searchQuery}>
        Custom Integration Section
      </section>
    )
  },
}))

const REMOVED_INTEGRATION_NAMES = [
  "Cubox",
  "Obsidian",
  "Outline",
  "Readwise",
  "Zotero",
  "Instapaper",
  "Readeck",
  "Eagle",
  "qBittorrent",
] as const

describe("SettingIntegration", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    getIntegrationSettingsSpy.mockReturnValue({ ...defaultIntegrationSettings })
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.clearAllMocks()
  })

  it("renders XSettingsSection, CustomIntegrationSection, and BottomTip without built-in third-party integrations or search bar", async () => {
    await act(async () => root.render(<SettingIntegration />))

    expect(container.querySelector('[data-testid="x-settings-section"]')).not.toBeNull()
    const customSection = container.querySelector<HTMLElement>(
      '[data-testid="custom-integration-section"]',
    )
    expect(customSection).not.toBeNull()
    expect(customSection?.dataset.searchQuery).toBe("")
    expect(customIntegrationSectionSpy).toHaveBeenCalledWith({ searchQuery: "" })

    // BottomTip remains intact
    expect(container.textContent).toContain(settingsEn["integration.tip"])
    expect(container.textContent).toContain(settingsEn["integration.export.button"])
    expect(container.textContent).toContain(settingsEn["integration.import.button"])

    // Redundant search bar and built-in integrations section are gone
    expect(container.querySelector('input[aria-label="Search integrations"]')).toBeNull()
    expect(container.querySelector("input")).toBeNull()

    const lowerText = (container.textContent ?? "").toLowerCase()
    expect(lowerText).not.toContain("built-in integration")
    expect(lowerText).not.toContain("内置集成")
    for (const name of REMOVED_INTEGRATION_NAMES) {
      expect(lowerText).not.toContain(name.toLowerCase())
    }

    // Disables setting sync while mounted, re-enables on unmount
    expect(setSyncSpy).toHaveBeenCalledWith(false)
    await act(async () => root.unmount())
    expect(setSyncSpy).toHaveBeenCalledWith(true)
    root = createRoot(container)
  })

  it("exports integration settings and ignores legacy built-in keys when importing", async () => {
    await act(async () => root.render(<SettingIntegration />))

    const findButton = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes(label),
      ) as HTMLButtonElement | undefined

    await act(async () => {
      findButton(settingsEn["integration.export.button"])!.click()
    })
    expect(downloadJsonFileSpy).toHaveBeenCalledOnce()
    expect(toastSuccessSpy).toHaveBeenCalledWith(settingsEn["integration.export.success"])

    selectJsonFileSpy.mockResolvedValueOnce(
      JSON.stringify({
        enableCubox: true,
        cuboxToken: "legacy-token",
        enableObsidian: true,
        enableCustomIntegration: true,
        customIntegration: [
          {
            id: "hook-1",
            name: "Webhook",
            icon: "i-mgc-webhook-cute-re",
            type: "http",
            enabled: true,
          },
        ],
      }),
    )

    await act(async () => {
      findButton(settingsEn["integration.import.button"])!.click()
    })

    expect(setIntegrationSettingSpy).toHaveBeenCalledWith("enableCustomIntegration", true)
    expect(setIntegrationSettingSpy).toHaveBeenCalledWith("customIntegration", expect.any(Array))
    expect(setIntegrationSettingSpy).not.toHaveBeenCalledWith("enableCubox", expect.anything())
    expect(setIntegrationSettingSpy).not.toHaveBeenCalledWith("cuboxToken", expect.anything())
    expect(setIntegrationSettingSpy).not.toHaveBeenCalledWith("enableObsidian", expect.anything())
    expect(toastSuccessSpy).toHaveBeenCalledWith(settingsEn["integration.import.success"])
  })

  it("removes all 9 built-in integration command IDs and settings defaults while keeping custom integration", () => {
    expect(COMMAND_ID.integration).toEqual({
      custom: "integration:custom",
    })

    expect(isMutationCommandId(COMMAND_ID.integration.custom)).toBe(true)
    expect(isMutationCommandId("integration:custom:hook-1")).toBe(true)

    for (const removedId of [
      "integration:save-to-eagle",
      "integration:save-to-readwise",
      "integration:save-to-instapaper",
      "integration:save-to-obsidian",
      "integration:save-to-outline",
      "integration:save-to-readeck",
      "integration:save-to-cubox",
      "integration:save-to-zotero",
      "integration:save-to-qbittorrent",
    ]) {
      expect(isMutationCommandId(removedId)).toBe(false)
    }

    expect(defaultIntegrationSettings).toHaveProperty("enableCustomIntegration", false)
    expect(defaultIntegrationSettings).toHaveProperty("customIntegration", [])

    for (const removedKey of [
      "enableEagle",
      "enableReadwise",
      "readwiseToken",
      "enableInstapaper",
      "instapaperUsername",
      "instapaperPassword",
      "enableObsidian",
      "obsidianVaultPath",
      "enableOutline",
      "outlineEndpoint",
      "outlineToken",
      "outlineCollection",
      "enableReadeck",
      "readeckEndpoint",
      "readeckToken",
      "enableCubox",
      "cuboxToken",
      "enableCuboxAutoMemo",
      "enableZotero",
      "zoteroUserID",
      "zoteroToken",
      "enableQBittorrent",
      "qbittorrentHost",
      "qbittorrentUsername",
      "qbittorrentPassword",
    ]) {
      expect(defaultIntegrationSettings).not.toHaveProperty(removedKey)
    }
  })
})
