import { getEntry } from "@suhui/store/entry/getter"
import { useMemo } from "react"

import { useIntegrationSettingKey } from "~/atoms/settings/integration"
import { toast } from "~/lib/toast"
import { CustomIntegrationManager } from "~/modules/integration/custom-integration-manager"

import { useRegisterCommandEffect } from "../hooks/use-register-command"
import { defineFollowCommand } from "../registry/command"
import type { Command, CommandCategory, FollowCommandId } from "../types"
import { COMMAND_ID } from "./id"

export const useRegisterIntegrationCommands = () => {
  useRegisterCustomIntegrationCommands()
}

const category: CommandCategory = "category.integration"

const useRegisterCustomIntegrationCommands = () => {
  const customIntegrations = useIntegrationSettingKey("customIntegration")
  const enableCustomIntegration = useIntegrationSettingKey("enableCustomIntegration")

  // Register main custom integration command
  useRegisterCommandEffect(
    !enableCustomIntegration || !customIntegrations || customIntegrations.length === 0
      ? []
      : defineFollowCommand({
          id: COMMAND_ID.integration.custom,
          label: "Custom Integration",
          icon: <i className="i-mgc-webhook-cute-re" />,
          category,
          run: async () => {},
        }),
    {
      deps: [customIntegrations, enableCustomIntegration],
    },
  )

  useRegisterCustomIntegrationVisualCommands()
}

const useRegisterCustomIntegrationVisualCommands = () => {
  const customIntegrations = useIntegrationSettingKey("customIntegration")
  const enableCustomIntegration = useIntegrationSettingKey("enableCustomIntegration")

  const visualCommands = useMemo(() => {
    if (!enableCustomIntegration || !customIntegrations || customIntegrations.length === 0) {
      return []
    }
    return customIntegrations.map((integration) => {
      return defineFollowCommand({
        id: `integration:custom:${integration.id}` as FollowCommandId,
        label: integration.name,
        icon: <i className={integration.icon} />,

        category,
        run: async ({ entryId }: { entryId: string }) => {
          const entry = getEntry(entryId)
          if (!entry) {
            toast.error(`Failed to save to ${integration.name}: entry is not available`, {
              duration: 3000,
            })
            return
          }

          await CustomIntegrationManager.executeWithToast(integration, entry)
        },
      })
    })
  }, [customIntegrations, enableCustomIntegration])

  useRegisterCommandEffect(visualCommands, {
    deps: [visualCommands],
  })
}

export type CustomIntegrationCommand = Command<{
  id: typeof COMMAND_ID.integration.custom
  fn: (payload: { entryId: string }) => void
}>

export type IntegrationCommand = CustomIntegrationCommand
