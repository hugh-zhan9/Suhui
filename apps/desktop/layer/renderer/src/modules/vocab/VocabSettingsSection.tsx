import { Button } from "@suhui/components/ui/button/index.js"
import type {
  RuntimeDictionaryDownloadProgress,
  RuntimeDictionaryPackStatus,
} from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { cn } from "@suhui/utils/utils"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"

import { setGeneralSetting, useGeneralSettingKey } from "~/atoms/settings/general"
import { DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL } from "~/lib/client"
import { toast } from "~/lib/toast"
import { SettingDescription, SettingSwitch } from "~/modules/settings/control"
import { SettingItemGroup } from "~/modules/settings/section"

const DICTIONARY_PACKS_QUERY_KEY = ["vocab", "dictionary-packs"] as const

type DictionaryProgressEvent = RuntimeDictionaryDownloadProgress & {
  lang?: string
}

function formatBytes(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function dispatchVocabUpdated() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("suhui:vocab-updated"))
  }
}

export const VocabSettingsSection = () => {
  const { t } = useTranslation("settings")
  const queryClient = useQueryClient()
  const vocabLearningEnabled = useGeneralSettingKey("vocabLearningEnabled")

  const [busyByLang, setBusyByLang] = useState<
    Record<string, "download" | "import" | "remove" | undefined>
  >({})
  const [progressByLang, setProgressByLang] = useState<
    Record<string, RuntimeDictionaryDownloadProgress | undefined>
  >({})

  const packsQuery = useQuery({
    queryKey: DICTIONARY_PACKS_QUERY_KEY,
    queryFn: () => runtimeClient.vocab.listDictionaryPacks(),
    refetchOnMount: "always",
    retry: false,
  })

  useEffect(() => {
    const ipc = window.electron?.ipcRenderer as
      | {
          on?: (
            channel: string,
            listener: (_event: unknown, payload: DictionaryProgressEvent) => void,
          ) => (() => void) | unknown
          removeListener?: (
            channel: string,
            listener: (_event: unknown, payload: DictionaryProgressEvent) => void,
          ) => void
        }
      | undefined

    if (!ipc?.on) return

    const listener = (_event: unknown, payload: DictionaryProgressEvent) => {
      if (!payload || typeof payload !== "object") return
      const lang = (payload.lang || "en").toLowerCase()
      setProgressByLang((current) => ({
        ...current,
        [lang]: {
          phase: payload.phase,
          downloadedBytes: payload.downloadedBytes,
          totalBytes: payload.totalBytes,
          percent: payload.percent,
          processedEntries: payload.processedEntries,
        },
      }))
    }

    const dispose = ipc.on(DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL, listener)
    return () => {
      if (typeof dispose === "function") {
        dispose()
      } else {
        ipc.removeListener?.(DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL, listener)
      }
    }
  }, [])

  const upsertPackInCache = (updatedPack: RuntimeDictionaryPackStatus) => {
    queryClient.setQueryData<RuntimeDictionaryPackStatus[]>(DICTIONARY_PACKS_QUERY_KEY, (prev) => {
      if (!prev) return [updatedPack]
      const index = prev.findIndex((item) => item.lang === updatedPack.lang)
      if (index === -1) return [...prev, updatedPack]
      const next = [...prev]
      next[index] = updatedPack
      return next
    })
  }

  const handleToggleEnabled = (checked: boolean) => {
    setGeneralSetting("vocabLearningEnabled", checked)
    dispatchVocabUpdated()
  }

  const handleDownload = async (pack: RuntimeDictionaryPackStatus) => {
    const lang = pack.lang.toLowerCase()
    if (busyByLang[lang]) return

    setBusyByLang((current) => ({ ...current, [lang]: "download" }))
    setProgressByLang((current) => ({
      ...current,
      [lang]: {
        phase: "downloading",
        downloadedBytes: 0,
        totalBytes: pack.estimatedSizeBytes ?? null,
        percent: 0,
      },
    }))

    try {
      const updated = await runtimeClient.vocab.downloadDictionaryPack(pack.lang)
      upsertPackInCache(updated)
      void queryClient.invalidateQueries({ queryKey: DICTIONARY_PACKS_QUERY_KEY })
      toast.success(t("general.vocab.dictionary.download_succeeded"))
    } catch (error) {
      toast.error(t("general.vocab.dictionary.download_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
      void queryClient.invalidateQueries({ queryKey: DICTIONARY_PACKS_QUERY_KEY })
    } finally {
      setBusyByLang((current) => ({ ...current, [lang]: undefined }))
      setProgressByLang((current) => ({ ...current, [lang]: undefined }))
    }
  }

  const handleImportLocal = async (pack: RuntimeDictionaryPackStatus) => {
    const lang = pack.lang.toLowerCase()
    if (busyByLang[lang]) return

    setBusyByLang((current) => ({ ...current, [lang]: "import" }))
    try {
      const result = await runtimeClient.vocab.pickAndImportDictionaryPack(pack.lang)
      if (result.canceled) return
      upsertPackInCache(result.pack)
      void queryClient.invalidateQueries({ queryKey: DICTIONARY_PACKS_QUERY_KEY })
      toast.success(t("general.vocab.dictionary.import_succeeded"))
    } catch (error) {
      toast.error(t("general.vocab.dictionary.import_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
      void queryClient.invalidateQueries({ queryKey: DICTIONARY_PACKS_QUERY_KEY })
    } finally {
      setBusyByLang((current) => ({ ...current, [lang]: undefined }))
      setProgressByLang((current) => ({ ...current, [lang]: undefined }))
    }
  }

  const handleRemove = async (pack: RuntimeDictionaryPackStatus) => {
    const lang = pack.lang.toLowerCase()
    if (busyByLang[lang]) return

    setBusyByLang((current) => ({ ...current, [lang]: "remove" }))
    try {
      await runtimeClient.vocab.removeDictionaryPack(pack.lang)
      await queryClient.invalidateQueries({ queryKey: DICTIONARY_PACKS_QUERY_KEY })
      toast.success(t("general.vocab.dictionary.remove_succeeded"))
    } catch (error) {
      toast.error(t("general.vocab.dictionary.remove_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setBusyByLang((current) => ({ ...current, [lang]: undefined }))
    }
  }

  const packs = packsQuery.data ?? []

  return (
    <SettingItemGroup>
      <SettingSwitch
        checked={vocabLearningEnabled}
        className="mt-4"
        onCheckedChange={handleToggleEnabled}
        label={t("general.vocab.enable.label")}
      />
      <SettingDescription>{t("general.vocab.enable.description")}</SettingDescription>

      <div className="mt-5 space-y-3 rounded-xl border border-border bg-material-thin p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-medium text-text">{t("general.vocab.dictionary.title")}</h3>
          <p className="text-xs leading-relaxed text-text-secondary">
            {t("general.vocab.dictionary.description")}
          </p>
          {!vocabLearningEnabled && (
            <p className="text-xs text-text-tertiary">
              {t("general.vocab.dictionary.disabled_hint")}
            </p>
          )}
        </div>

        {packsQuery.isPending && (
          <p role="status" className="py-3 text-xs text-text-secondary">
            {t("general.vocab.dictionary.loading")}
          </p>
        )}

        {packsQuery.isError && (
          <div role="alert" className="space-y-2 rounded-lg border border-border p-3 text-xs">
            <p className="font-medium text-text">{t("general.vocab.dictionary.load_failed")}</p>
            <p className="select-text break-words text-text-secondary">
              {packsQuery.error instanceof Error
                ? packsQuery.error.message
                : String(packsQuery.error)}
            </p>
            <Button
              size="sm"
              variant="outline"
              disabled={packsQuery.isFetching}
              onClick={() => void packsQuery.refetch()}
            >
              {t("general.vocab.dictionary.retry")}
            </Button>
          </div>
        )}

        {!packsQuery.isPending && !packsQuery.isError && packs.length > 0 && (
          <ul className="space-y-3" aria-label={t("general.vocab.dictionary.title")}>
            {packs.map((pack) => {
              const langKey = pack.lang.toLowerCase()
              const busyAction = busyByLang[langKey]
              const liveProgress = progressByLang[langKey] ?? pack.progress ?? null
              const isInstalling =
                busyAction === "download" || busyAction === "import" || pack.state === "downloading"
              const isBusy = Boolean(busyAction) || pack.state === "downloading"

              const displayState = isInstalling ? "downloading" : pack.state
              const installedSize = formatBytes(pack.fileSizeBytes)
              const estimatedSize = formatBytes(pack.estimatedSizeBytes)
              const percentValue =
                typeof liveProgress?.percent === "number" && Number.isFinite(liveProgress.percent)
                  ? Math.max(0, Math.min(100, Math.round(liveProgress.percent)))
                  : null

              const phaseText = liveProgress
                ? liveProgress.phase === "importing"
                  ? t("general.vocab.dictionary.phase.importing")
                  : liveProgress.phase === "installing"
                    ? t("general.vocab.dictionary.phase.installing")
                    : liveProgress.phase === "done"
                      ? t("general.vocab.dictionary.phase.done")
                      : t("general.vocab.dictionary.phase.downloading")
                : t("general.vocab.dictionary.phase.downloading")

              const downloadButtonLabel = pack.installed
                ? t("general.vocab.dictionary.redownload")
                : langKey === "en"
                  ? t("general.vocab.dictionary.download_en")
                  : t("general.vocab.dictionary.download")

              return (
                <li
                  key={pack.lang}
                  className="space-y-3 rounded-lg border border-border/80 bg-background/60 p-3.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-text">{pack.name}</span>
                        <span className="rounded bg-fill-quaternary px-1.5 py-0.5 font-mono text-[11px] uppercase text-text-secondary">
                          {pack.lang}
                        </span>
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[11px] font-medium",
                            displayState === "installed" &&
                              "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                            displayState === "downloading" &&
                              "bg-sky-500/15 text-sky-700 dark:text-sky-300",
                            displayState === "error" &&
                              "bg-red-500/15 text-red-700 dark:text-red-300",
                            displayState === "not_installed" &&
                              "bg-fill-quaternary text-text-secondary",
                          )}
                        >
                          {t(`general.vocab.dictionary.status.${displayState}`)}
                        </span>
                      </div>

                      {pack.description && (
                        <p className="text-xs text-text-secondary">{pack.description}</p>
                      )}

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-tertiary">
                        {typeof pack.entryCount === "number" && (
                          <span>
                            {t("general.vocab.dictionary.entries", {
                              count: pack.entryCount.toLocaleString() as unknown as number,
                            })}
                          </span>
                        )}
                        {installedSize ? (
                          <span>{installedSize}</span>
                        ) : estimatedSize ? (
                          <span>
                            {t("general.vocab.dictionary.estimated_size", {
                              size: estimatedSize,
                            })}
                          </span>
                        ) : null}
                        {pack.version && <span>v{pack.version}</span>}
                        {pack.license && <span>{pack.license}</span>}
                      </div>
                    </div>
                  </div>

                  {pack.error && !isInstalling && (
                    <p
                      role="alert"
                      className="select-text break-words rounded bg-red-500/10 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-300"
                    >
                      {pack.error}
                    </p>
                  )}

                  {isInstalling && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs text-text-secondary">
                        <span>
                          {`${phaseText}${
                            typeof liveProgress?.processedEntries === "number" &&
                            liveProgress.processedEntries > 0
                              ? ` (${liveProgress.processedEntries.toLocaleString()})`
                              : ""
                          }`}
                        </span>
                        <span className="font-mono">
                          {percentValue !== null
                            ? `${percentValue}%`
                            : formatBytes(liveProgress?.downloadedBytes) || ""}
                        </span>
                      </div>
                      <div
                        role="progressbar"
                        aria-label={phaseText}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={percentValue ?? undefined}
                        className="h-1.5 w-full overflow-hidden rounded-full bg-fill-quaternary"
                      >
                        <div
                          className={cn(
                            "h-full rounded-full bg-accent transition-all duration-200",
                            percentValue === null && "w-1/3 animate-pulse",
                          )}
                          style={percentValue !== null ? { width: `${percentValue}%` } : undefined}
                        />
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <Button
                      size="sm"
                      variant={pack.installed ? "outline" : "primary"}
                      disabled={isBusy}
                      onClick={() => void handleDownload(pack)}
                    >
                      {downloadButtonLabel}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => void handleImportLocal(pack)}
                    >
                      {t("general.vocab.dictionary.import_local")}
                    </Button>
                    {pack.installed && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => void handleRemove(pack)}
                      >
                        {t("general.vocab.dictionary.remove")}
                      </Button>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </SettingItemGroup>
  )
}
