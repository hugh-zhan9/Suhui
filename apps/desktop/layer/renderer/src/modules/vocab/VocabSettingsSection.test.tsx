import settingsZhCn from "@locales/settings/zh-CN.json"
import type { RuntimeDictionaryPackStatus } from "@suhui/store/runtime"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL } from "~/lib/client"

import { VocabSettingsSection } from "./VocabSettingsSection"

const {
  listDictionaryPacks,
  downloadDictionaryPack,
  pickAndImportDictionaryPack,
  removeDictionaryPack,
  setGeneralSetting,
  useGeneralSettingKey,
  toastSuccess,
  toastError,
} = vi.hoisted(() => ({
  listDictionaryPacks: vi.fn(),
  downloadDictionaryPack: vi.fn(),
  pickAndImportDictionaryPack: vi.fn(),
  removeDictionaryPack: vi.fn(),
  setGeneralSetting: vi.fn(),
  useGeneralSettingKey: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const raw = (settingsZhCn as Record<string, string>)[key] ?? key
      if (!params) return raw
      return raw.replaceAll(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ""))
    },
  }),
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    vocab: {
      listDictionaryPacks,
      downloadDictionaryPack,
      pickAndImportDictionaryPack,
      removeDictionaryPack,
    },
  },
}))

vi.mock("~/atoms/settings/general", () => ({
  setGeneralSetting,
  useGeneralSettingKey,
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    success: toastSuccess,
    error: toastError,
  },
}))

vi.mock("~/modules/settings/control", () => ({
  SettingDescription: ({ children }: any) => <p>{children}</p>,
  SettingSwitch: ({ checked, onCheckedChange, label }: any) => (
    <label>
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={Boolean(checked)}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
      <span>{label}</span>
    </label>
  ),
}))

vi.mock("~/modules/settings/section", () => ({
  SettingItemGroup: ({ children }: any) => <div>{children}</div>,
}))

vi.mock("@suhui/components/ui/button/index.js", () => ({
  Button: ({ children, variant: _variant, size: _size, buttonClassName, ...props }: any) => (
    <button type="button" className={buttonClassName} {...props}>
      {children}
    </button>
  ),
}))

const makePack = (
  overrides: Partial<RuntimeDictionaryPackStatus> = {},
): RuntimeDictionaryPackStatus => ({
  lang: "en",
  name: "English Core Dictionary (ECDICT)",
  state: "not_installed",
  installed: false,
  filePath: null,
  fileSizeBytes: null,
  entryCount: null,
  version: null,
  updatedAt: null,
  downloadProgress: null,
  error: null,
  description: "MIT 开源英语核心词库（含音标、释义与词形还原）",
  source: "https://example.com/ecdict.sqlite",
  license: "MIT",
  estimatedSizeBytes: 18 * 1024 * 1024,
  lemmaCount: null,
  progress: null,
  ...overrides,
})

describe("VocabSettingsSection", () => {
  let container: HTMLDivElement
  let root: Root
  let client: QueryClient
  let ipcListeners: Map<string, (_event: unknown, payload: any) => void>
  let disposeSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    useGeneralSettingKey.mockReturnValue(true)
    ipcListeners = new Map()
    disposeSpy = vi.fn()

    const win = document.defaultView as Window & { electron?: any }
    win.electron = {
      ipcRenderer: {
        on: vi.fn((channel: string, listener: (_event: unknown, payload: any) => void) => {
          ipcListeners.set(channel, listener)
          return disposeSpy
        }),
        removeListener: vi.fn(),
      },
    }
    vi.stubGlobal("window", win)

    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    client.clear()
    container.remove()
    delete (document.defaultView as any).electron
    vi.unstubAllGlobals()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const render = () =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <VocabSettingsSection />
        </QueryClientProvider>,
      ),
    )

  const settle = async () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

  const clickButton = async (label: string) => {
    const button = Array.from(container.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === label,
    )
    expect(button, `button "${label}"`).toBeDefined()
    await act(async () => button!.click())
    await settle()
  }

  it("toggles vocabLearningEnabled and dispatches suhui:vocab-updated", async () => {
    useGeneralSettingKey.mockReturnValue(false)
    listDictionaryPacks.mockResolvedValue([makePack()])
    const updatedSpy = vi.fn()
    window.addEventListener("suhui:vocab-updated", updatedSpy)

    try {
      await render()
      await settle()

      const toggle = container.querySelector('input[type="checkbox"]') as HTMLInputElement
      expect(toggle).not.toBeNull()
      expect(toggle.checked).toBe(false)
      expect(container.textContent).toContain("语言学习（精读与词句本）")

      await act(async () => toggle.click())

      expect(setGeneralSetting).toHaveBeenCalledWith("vocabLearningEnabled", true)
      expect(updatedSpy).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener("suhui:vocab-updated", updatedSpy)
    }
  })

  it("downloads the English pack with live IPC progress updates and disposes listener on unmount", async () => {
    let resolveDownload!: (pack: RuntimeDictionaryPackStatus) => void
    listDictionaryPacks.mockResolvedValue([makePack()])
    downloadDictionaryPack.mockReturnValue(
      new Promise<RuntimeDictionaryPackStatus>((resolve) => {
        resolveDownload = resolve
      }),
    )

    await render()
    await settle()

    expect(container.textContent).toContain("English Core Dictionary (ECDICT)")
    expect(container.textContent).toContain("未安装")
    expect(container.textContent).toContain("约 18.0 MB")

    const downloadBtn = Array.from(container.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "下载英语词库",
    )
    expect(downloadBtn).toBeDefined()
    await act(async () => {
      downloadBtn!.click()
    })

    const progressListener = ipcListeners.get(DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL)
    expect(progressListener).toBeDefined()

    await act(async () => {
      progressListener!(
        {},
        {
          lang: "en",
          phase: "importing",
          downloadedBytes: 5_200_000,
          totalBytes: 5_200_000,
          percent: 64,
          processedEntries: 42000,
        },
      )
    })

    const progressBar = container.querySelector('[role="progressbar"]')
    expect(progressBar).not.toBeNull()
    expect(progressBar?.getAttribute("aria-valuenow")).toBe("64")
    expect(container.textContent).toContain("正在导入词条")
    expect(container.textContent).toContain("64%")

    const installedPack = makePack({
      state: "installed",
      installed: true,
      filePath: "/data/dictionaries/en.sqlite",
      fileSizeBytes: 19_200_000,
      entryCount: 70_000,
      version: "1.0.0",
    })
    listDictionaryPacks.mockResolvedValue([installedPack])

    await act(async () => {
      resolveDownload(installedPack)
    })
    await settle()

    expect(downloadDictionaryPack).toHaveBeenCalledWith("en")
    expect(toastSuccess).toHaveBeenCalledWith("离线词库安装完成")
    expect(container.textContent).toContain("已安装")
    expect(container.textContent).toContain("70,000 词条")
    expect(container.textContent).toContain("移除词库")

    await act(async () => root.unmount())
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })

  it("imports a local dictionary pack and ignores canceled file dialogs", async () => {
    listDictionaryPacks.mockResolvedValue([makePack()])
    pickAndImportDictionaryPack.mockResolvedValueOnce({ canceled: true }).mockResolvedValueOnce({
      canceled: false,
      pack: makePack({
        state: "installed",
        installed: true,
        entryCount: 55_000,
        fileSizeBytes: 14_500_000,
      }),
    })

    await render()
    await settle()

    await clickButton("导入本地词库 (.csv / .sqlite)")
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()

    listDictionaryPacks.mockResolvedValue([
      makePack({
        state: "installed",
        installed: true,
        entryCount: 55_000,
        fileSizeBytes: 14_500_000,
      }),
    ])
    await clickButton("导入本地词库 (.csv / .sqlite)")
    expect(pickAndImportDictionaryPack).toHaveBeenCalledWith("en")
    expect(toastSuccess).toHaveBeenCalledWith("已导入本地词库")
    expect(container.textContent).toContain("55,000 词条")
  })

  it("removes an installed dictionary pack and reports download failures via toast.error", async () => {
    listDictionaryPacks
      .mockResolvedValueOnce([
        makePack({
          state: "installed",
          installed: true,
          entryCount: 70_000,
          fileSizeBytes: 18_000_000,
        }),
      ])
      .mockResolvedValueOnce([makePack()])
    removeDictionaryPack.mockResolvedValue(true)
    downloadDictionaryPack.mockRejectedValueOnce(new Error("网络请求超时"))

    await render()
    await settle()

    await clickButton("移除词库")
    expect(removeDictionaryPack).toHaveBeenCalledWith("en")
    expect(toastSuccess).toHaveBeenCalledWith("已移除离线词库")
    expect(container.textContent).toContain("未安装")

    await clickButton("下载英语词库")
    expect(toastError).toHaveBeenCalledWith("离线词库下载失败", {
      description: "网络请求超时",
    })
  })
})
