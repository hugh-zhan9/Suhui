import type { EntryChangeEventV1 } from "@suhui/shared/entry-change"
import { queryClient } from "@suhui/store/context"
import { useEffect, useRef } from "react"

import { NetworkStatus, setNetworkStatus } from "~/atoms/network"
import { hydrateFeedReadability } from "~/atoms/readability"
import { syncLocalFeedRefreshCompleted } from "~/lib/local-feed-refresh-sync"
import { dispatchVocabUpdated } from "~/lib/vocab-echo"
import { refreshEntryAnnotations } from "~/modules/entry-content/hooks/useEntryAnnotations"

export const LocalFeedRefreshSyncProvider = () => {
  const syncQueueRef = useRef(Promise.resolve())

  useEffect(() => {
    void hydrateFeedReadability()
    const ipc = window.electron?.ipcRenderer
    if (!ipc) return

    const dispose = ipc.on(
      "local-feed-refresh-completed",
      (_event, payload: EntryChangeEventV1) => {
        if (payload?.reason === "refresh" && (payload.refreshed ?? 0) > 0) {
          setNetworkStatus(NetworkStatus.ONLINE)
        }

        syncQueueRef.current = syncQueueRef.current
          .catch(() => {})
          .then(async () => {
            await syncLocalFeedRefreshCompleted({ payload })
          })
          .catch((error) => {
            console.warn("[LocalFeedRefreshSyncProvider] failed to sync background refresh", {
              batchId: payload?.batchId,
              reason: error instanceof Error ? error.message : String(error),
              source: payload?.source,
            })
          })
      },
    )
    const disposeRemote = ipc.on(
      "remote-data-updated",
      (_event, event: string, payload?: { entryId?: string; vocabId?: string }) => {
        if (event === "annotations.updated") {
          if (payload?.entryId) void refreshEntryAnnotations(payload.entryId)
          void queryClient().invalidateQueries({ queryKey: ["annotation-library"] })
        } else if (event === "reading-queue.updated") {
          window.dispatchEvent(new CustomEvent("suhui:reading-queue-updated"))
        } else if (event === "vocab.updated") {
          void queryClient().invalidateQueries({ queryKey: ["vocab-library"] })
          void queryClient().invalidateQueries({ queryKey: ["vocab-due-count"] })
          dispatchVocabUpdated()
        } else if (event === "settings.updated") {
          void hydrateFeedReadability()
        }
      },
    )

    return () => {
      dispose()
      disposeRemote()
    }
  }, [])

  return null
}
