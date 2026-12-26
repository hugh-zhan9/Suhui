import { randomUUID } from "node:crypto"

import { UnreadService } from "@suhui/database/services/unread"
import { createEntryChangeEventV1 } from "@suhui/shared/entry-change"

import { getMainRuntime } from "~/runtime/registry"

import type { Pointer } from "./sync-entities"

export async function notifySyncChanges(
  changes: (Pointer & { row?: Record<string, unknown> | null; entryId?: string })[],
) {
  if (!changes.length) return
  const { RemoteServerManager } = await import("~/remote/manager")
  const entities = new Set(changes.map((c) => c.entity))
  const subscriptions =
    entities.has("subscriptions") ||
    entities.has("feeds") ||
    entities.has("lists") ||
    entities.has("inboxes")
  if (subscriptions || entities.has("entries")) {
    const counts = await UnreadService.getUnreadAll()
    await UnreadService.upsertMany(counts)
  }
  const event = createEntryChangeEventV1({
    batchId: randomUUID(),
    reason: subscriptions ? "subscription" : "import",
    source: "replica",
    scope: "all",
    feedIds: [],
    completedAt: Date.now(),
  })
  getMainRuntime().broadcastFeedRefresh(event)
  RemoteServerManager.broadcast(subscriptions ? "subscriptions.updated" : "entries.updated", event)
  const annotations = new Set(
    changes
      .filter((item) => item.entity === "entry_notes" || item.entity === "entry_highlights")
      .map((item) => item.entryId ?? item.row?.entryId),
  )
  for (const entryId of annotations)
    RemoteServerManager.broadcast("annotations.updated", { entryId })
  if (entities.has("reading_queue")) RemoteServerManager.broadcast("reading-queue.updated")
  if (entities.has("vocab_items") || entities.has("vocab_contexts"))
    RemoteServerManager.broadcast("vocab.updated")
  if (entities.has("settings")) RemoteServerManager.broadcast("settings.updated")
}
