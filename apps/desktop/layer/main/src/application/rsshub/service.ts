import { settingsApplicationService } from "~/application/settings/service"
import { resolvePreviewFeedUrl } from "~/ipc/services/rsshub-external"

export class RsshubApplicationService {
  getConfig() {
    return {
      customUrl: settingsApplicationService.getRsshubCustomUrl(),
    }
  }

  async setConfig(input: { customUrl?: string }) {
    const customUrl = await settingsApplicationService.setRsshubCustomUrl(input.customUrl ?? "")
    return { customUrl }
  }

  precheck(input: { url: string; allowPublicFallback?: boolean }) {
    const customBaseUrl = settingsApplicationService.getRsshubCustomUrl()
    const resolvedUrl = resolvePreviewFeedUrl(input.url, {
      customBaseUrl,
      allowPublicFallback: input.allowPublicFallback === true,
    })
    return {
      ok: true,
      customUrl: customBaseUrl,
      resolvedUrl,
    }
  }
}

export const rsshubApplicationService = new RsshubApplicationService()
