import { isReplica } from "~/application/sync/replica-config"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import { FeedRefreshService } from "~/manager/feed-refresh"

export class FeedApplicationService {
  async previewFeed(input: { url: string; feedId?: string; allowPublicRsshub?: boolean }) {
    const url = (input.url || "").trim()
    if (!url) {
      throw new Error("Feed URL is required")
    }
    return FeedRefreshService.buildPreviewData(
      url,
      input.feedId,
      input.allowPublicRsshub === true,
      true,
    )
  }

  async refreshFeed(feedId: string) {
    if (isReplica())
      return replicaCoordinator.proxy<Awaited<ReturnType<typeof FeedRefreshService.refreshFeed>>>(
        `/api/feeds/${encodeURIComponent(feedId)}/refresh`,
      )
    return FeedRefreshService.refreshFeed(feedId)
  }

  async refreshAllFeeds() {
    if (isReplica())
      return replicaCoordinator.proxy<Awaited<ReturnType<typeof FeedRefreshService.refreshAll>>>(
        "/api/feeds/refresh-all",
      )
    return FeedRefreshService.refreshAll()
  }
}

export const feedApplicationService = new FeedApplicationService()
