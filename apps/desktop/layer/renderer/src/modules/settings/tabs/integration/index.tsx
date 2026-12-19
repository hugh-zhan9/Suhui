import { Button } from "@suhui/components/ui/button/index.js"
import { Divider } from "@suhui/components/ui/divider/index.js"
import { useCallback, useEffect } from "react"
import { useTranslation } from "react-i18next"

import { getIntegrationSettings, setIntegrationSetting } from "~/atoms/settings/integration"
import { downloadJsonFile, selectJsonFile } from "~/lib/export"
import { toast } from "~/lib/toast"
import { XSettingsSection } from "~/modules/x/XSettingsSection"

import { useSetSettingCanSync } from "../../modal/hooks"
import { CustomIntegrationSection } from "./CustomIntegrationSection"

export const SettingIntegration = () => {
  const setSync = useSetSettingCanSync()

  useEffect(() => {
    setSync(false)
    return () => {
      setSync(true)
    }
  }, [setSync])

  return (
    <div className="mt-4 space-y-8">
      {/* X Read-only Client Section */}
      <XSettingsSection />

      <Divider />

      {/* Custom Integration Section */}
      <CustomIntegrationSection searchQuery="" />

      <BottomTip />
    </div>
  )
}

const BottomTip = () => {
  const { t } = useTranslation("settings")

  const handleExport = useCallback(() => {
    try {
      const settings = getIntegrationSettings()
      const jsonData = JSON.stringify(settings, null, 2)
      const filename = `suhui-integration-settings-${new Date().toISOString().split("T")[0]}.json`
      downloadJsonFile(jsonData, filename)
      toast.success(t("integration.export.success"))
    } catch (error) {
      console.error("Failed to export integration settings:", error)
      toast.error(t("integration.export.error"))
    }
  }, [t])

  const handleImport = useCallback(async () => {
    try {
      const jsonData = await selectJsonFile()
      const settings = JSON.parse(jsonData)

      // Validate the imported settings structure
      if (typeof settings !== "object" || settings === null) {
        throw new Error("Invalid settings format")
      }

      // Get current settings to use as a base for validation
      const currentSettings = getIntegrationSettings()

      // Only apply settings that exist in the current schema
      let importCount = 0
      Object.entries(settings).forEach(([key, value]) => {
        if (key in currentSettings) {
          setIntegrationSetting(key as any, value)
          importCount++
        }
      })

      if (importCount === 0) {
        throw new Error("No valid settings found in the imported file")
      }

      toast.success(t("integration.import.success"))
    } catch (error) {
      if (error instanceof Error && error.message === "No file selected") {
        // User cancelled file selection, don't show error
        return
      }
      console.error("Failed to import integration settings:", error)
      if (error instanceof SyntaxError) {
        toast.error(t("integration.import.invalid"))
      } else {
        toast.error(t("integration.import.error"))
      }
    }
  }, [t])

  return (
    <div className="mt-6 space-y-4">
      <Divider />
      <div className="flex flex-col gap-3">
        <p className="text-text-tertiary">
          <small>{t("integration.tip")}</small>
        </p>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleExport}
            buttonClassName="flex items-center gap-2"
          >
            <i className="i-mgc-download-2-cute-re mr-2 size-4" />
            {t("integration.export.button")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleImport}
            buttonClassName="flex items-center gap-2"
          >
            <i className="i-mgc-file-upload-cute-re mr-2 size-4" />
            {t("integration.import.button")}
          </Button>
        </div>
      </div>
    </div>
  )
}
