import { FeedViewType } from "@suhui/constants"
import type { UnreadSchema } from "@suhui/database/schemas/types"
import { EntryService } from "@suhui/database/services/entry"
import { UnreadService } from "@suhui/database/services/unread"
import type { MarkAllAsReadRequest } from "@follow-app/client-sdk"
import { isEqual } from "es-toolkit"

import { api } from "../../context"
import { runtimeClient } from "../../runtime"
import {
  markUnreadHydrateDirty,
  reconcileHydratedUnread,
  runWithHydrateSource,
} from "../../hydrate-phases"
import type { Hydratable, Resetable } from "../../lib/base"
import { createTransaction, createZustandStore } from "../../lib/helper"
import { getEntry } from "../entry/getter"
import { entryActions, useEntryStore } from "../entry/store"
import { setFeedUnreadDirty } from "../feed/hooks"
import { getListFeedIds } from "../list/getters"
import { getSubscribedFeedIdAndInboxHandlesByView } from "../subscription/getter"
import {
  applyUnreadCountForAffectedEntries,
  applyUnreadDeltaForAffectedEntries,
} from "./local-unread"
import { invalidateEntriesForUnreadMutation } from "./invalidate-entries"
import type {
  FeedIdOrInboxHandle,
  InsertedBeforeTimeRangeFilter,
  PublishAtTimeRangeFilter,
  UnreadState,
  UnreadStoreModel,
  UnreadUpdateOptions,
} from "./types"

const initialUnreadStore: UnreadState = {
  data: {},
}

export const useUnreadStore = createZustandStore<UnreadState>("unread")(() => initialUnreadStore)
const get = useUnreadStore.getState
const set = useUnreadStore.setState

const X_TWEET_GUID_PREFIX = "x:tweet:"

const isXTweetGuid = (guid: unknown): guid is string =>
  typeof guid === "string" &&
  guid.startsWith(X_TWEET_GUID_PREFIX) &&
  guid.length > X_TWEET_GUID_PREFIX.length

class UnreadSyncService {
  private readonly markReadInFlight = new Set<string>()
  private pendingUnreadRefresh = false

  async resetFromRemote() {
    const { getRuntimeEnv } = await import("../../remote/env")
    if (getRuntimeEnv().isRemote) {
      const { transformUnreadsFromApi } = await import("../../remote/transforms")
      unreadActions.upsertManyInSession(
        transformUnreadsFromApi(await runtimeClient.unread.list()),
        { reset: true },
      )
    } else await unreadActions.refreshFromDatabase()
    return get().data
  }

  private async updateUnreadStatus({
    ids,
    time,
    read,
    request,
  }: {
    ids: FeedIdOrInboxHandle[]
    time?: PublishAtTimeRangeFilter | InsertedBeforeTimeRangeFilter
    read: boolean
    request: () => Promise<UnreadStoreModel>
  }) {
    if (!ids || ids.length === 0) return

    const currentUnreadList = ids.map((id) => ({ id, count: get().data[id] || 0 }))
    const newUnreadListWhenNoTimeFilter = ids.map((id) => ({ id, count: 0 }))

    let affectedEntryIds: string[] = []

    const tx = createTransaction<unknown, unknown, UnreadStoreModel>()

    tx.store(() => {
      affectedEntryIds = entryActions.markEntryReadStatusInSession({
        ids,
        read,
        time,
      })

      if (!time && read) {
        unreadActions.upsertManyInSession(newUnreadListWhenNoTimeFilter)
      } else {
        const currentCounts = Object.fromEntries(
          currentUnreadList.map((item) => [item.id, item.count]),
        )
        const affectedEntries = affectedEntryIds
          .map((entryId) => getEntry(entryId))
          .filter((entry): entry is NonNullable<typeof entry> => !!entry)
          .map((entry) => ({ feedId: entry.feedId, inboxHandle: entry.inboxHandle }))

        const nextUnreadList = read
          ? applyUnreadDeltaForAffectedEntries({
              currentCounts,
              affectedEntries,
            })
          : applyUnreadCountForAffectedEntries({
              currentCounts,
              affectedEntries,
              operation: "increment",
            })
        unreadActions.upsertManyInSession(nextUnreadList)
      }
    })

    tx.request(request)

    tx.rollback(async () => {
      entryActions.markEntryReadStatusInSession({
        entryIds: affectedEntryIds,
        read: !read,
      })
      entryActions.markReadMutationSettled(affectedEntryIds)

      unreadActions.upsertManyInSession(currentUnreadList)
    })

    tx.persist(async (_s, _c, res) => {
      if (!time && read) {
        await UnreadService.upsertMany(newUnreadListWhenNoTimeFilter)
      } else {
        if (read && res) {
          await unreadActions.changeBatch(res, "decrement")
        } else {
          const currentCounts = Object.fromEntries(
            currentUnreadList.map((item) => [item.id, item.count]),
          )
          const affectedEntries = affectedEntryIds
            .map((entryId) => getEntry(entryId))
            .filter((entry): entry is NonNullable<typeof entry> => !!entry)
            .map((entry) => ({ feedId: entry.feedId, inboxHandle: entry.inboxHandle }))

          const nextUnreadList = read
            ? applyUnreadDeltaForAffectedEntries({
                currentCounts,
                affectedEntries,
              })
            : applyUnreadCountForAffectedEntries({
                currentCounts,
                affectedEntries,
                operation: "increment",
              })

          await UnreadService.upsertMany(nextUnreadList)
        }
      }

      await EntryService.patchMany({
        feedIds: ids,
        entry: { read },
        time,
      })
      const ipc = typeof window === "undefined" ? undefined : (window as any).electron?.ipcRenderer
      if (ipc) {
        await Promise.resolve(ipc.invoke("db.notifyBulkReadChanged", ids)).catch(() => undefined)
      }
    })

    ids.forEach((id) => {
      if (id) {
        setFeedUnreadDirty(id)
      }
    })

    await tx.run()
    entryActions.markReadMutationSettled(affectedEntryIds)

    await this.resetFromRemote()
    await invalidateEntriesForUnreadMutation(affectedEntryIds)
  }

  async markBatchAsRead({
    view,
    filter,
    time,
    excludePrivate,
  }: {
    view: FeedViewType | undefined
    filter?: {
      feedId?: string
      listId?: string
      feedIdList?: string[]
      inboxId?: string
      insertedBefore?: number
    } | null
    time?: PublishAtTimeRangeFilter | InsertedBeforeTimeRangeFilter
    excludePrivate: boolean
  }) {
    const request = async () => {
      // [Local Mode] No remote API call for mark-all-as-read
      // Return empty object as the store/persist layers handle state locally
      return {} as UnreadStoreModel
    }

    if (filter?.feedIdList) {
      await this.updateUnreadStatus({ ids: filter.feedIdList, time, read: true, request })
    } else if (filter?.feedId) {
      await this.updateUnreadStatus({ ids: [filter.feedId], time, read: true, request })
    } else if (filter?.listId) {
      const feedIds = getListFeedIds(filter.listId)
      if (feedIds && feedIds.length > 0) {
        await this.updateUnreadStatus({ ids: feedIds, time, read: true, request })
      }
    } else if (filter?.inboxId) {
      await this.updateUnreadStatus({ ids: [filter.inboxId], time, read: true, request })
    } else {
      const feedIdAndInboxHandles = getSubscribedFeedIdAndInboxHandlesByView({
        view,
        excludePrivate,
        excludeHidden: true,
      })
      await this.updateUnreadStatus({ ids: feedIdAndInboxHandles, time, read: true, request })
    }
  }

  async markViewAsRead(view: FeedViewType, excludePrivate: boolean) {
    await this.markBatchAsRead({
      view: view === FeedViewType.All ? undefined : view,
      excludePrivate,
    })
  }

  async markFeedAsRead(feedId: string | string[], time?: PublishAtTimeRangeFilter) {
    const feedIds = Array.isArray(feedId) ? feedId : [feedId]

    await this.markBatchAsRead({
      view: undefined,
      excludePrivate: false,
      filter: {
        feedIdList: feedIds,
      },
      time,
    })
  }

  async markFeedAsUnread(feedId: string | string[]) {
    const feedIds = Array.isArray(feedId) ? feedId : [feedId]
    if (feedIds.length === 0) return
    await this.updateUnreadStatus({
      ids: feedIds,
      read: false,
      request: async () => ({}) as UnreadStoreModel,
    })
  }

  async markListAsRead(listId: string, time?: PublishAtTimeRangeFilter) {
    await this.markBatchAsRead({
      view: undefined,
      excludePrivate: false,
      filter: {
        listId,
      },
      time,
    })
  }

  async markListAsUnread(listId: string) {
    const feedIds = getListFeedIds(listId)
    if (!feedIds || feedIds.length === 0) return
    await this.updateUnreadStatus({
      ids: feedIds,
      read: false,
      request: async () => ({}) as UnreadStoreModel,
    })
  }

  private collectLoadedSiblingEntries(
    entryId: string,
    entry: NonNullable<ReturnType<typeof getEntry>>,
    read: boolean,
  ) {
    const entryMap = useEntryStore.getState().data
    const clusterCandidateIds = new Set<string>(entry.cluster?.entryIds ?? [])
    const isXTweet = isXTweetGuid(entry.guid)
    const siblingMap = new Map<string, typeof entry>([[entryId, entry]])

    for (const candidate of Object.values(entryMap)) {
      if (!candidate?.id) continue
      const inForwardCluster = clusterCandidateIds.has(candidate.id)
      const inReverseCluster = candidate.cluster?.entryIds?.includes(entryId) ?? false
      const sameXTweetGuid = isXTweet && candidate.guid === entry.guid

      if (inForwardCluster || inReverseCluster || sameXTweetGuid) {
        if (candidate.cluster?.entryIds) {
          for (const cid of candidate.cluster.entryIds) {
            clusterCandidateIds.add(cid)
          }
        }
        if (candidate.id === entryId || candidate.read !== read) {
          siblingMap.set(candidate.id, candidate)
        }
      }
    }

    for (const cid of clusterCandidateIds) {
      if (siblingMap.has(cid)) continue
      const candidate = entryMap[cid]
      if (candidate && candidate.read !== read) {
        siblingMap.set(cid, candidate)
      }
    }

    const hasUnloadedClusterSibling = Array.from(clusterCandidateIds).some(
      (cid) => cid !== entryId && !entryMap[cid],
    )

    return {
      siblingEntries: Array.from(siblingMap.values()),
      hasUnloadedClusterSibling,
      isXTweet,
    }
  }

  private async markEntryReadStatus({ entryId, read }: { entryId: string; read: boolean }) {
    const entry = getEntry(entryId)
    if (!entry || entry.read === read || (!entry.feedId && !entry.inboxHandle)) return

    const { siblingEntries, hasUnloadedClusterSibling, isXTweet } =
      this.collectLoadedSiblingEntries(entryId, entry, read)
    const siblingIds = siblingEntries.map((item) => item.id)
    const siblingIdSet = new Set(siblingIds)

    const unreadDeltasBySource = new Map<FeedIdOrInboxHandle, number>()
    const affectedFeedIds = new Set<string>()
    for (const sibling of siblingEntries) {
      const targetId: FeedIdOrInboxHandle = sibling.inboxHandle || sibling.feedId || ""
      if (targetId) {
        unreadDeltasBySource.set(targetId, (unreadDeltasBySource.get(targetId) ?? 0) + 1)
      }
      if (sibling.feedId) {
        affectedFeedIds.add(sibling.feedId)
      }
    }

    const extraInFlightIds = siblingIds.filter(
      (id) => id !== entryId && !this.markReadInFlight.has(id),
    )
    for (const id of extraInFlightIds) {
      this.markReadInFlight.add(id)
    }

    entryActions.markEntryReadStatusInSession({ entryIds: siblingIds, read })
    const rollbackDeltas = new Map<FeedIdOrInboxHandle, number>()
    for (const [targetId, count] of unreadDeltasBySource) {
      if (read) {
        const previousCount = unreadActions.removeUnread(targetId, count)
        rollbackDeltas.set(
          targetId,
          typeof previousCount === "number" ? Math.min(previousCount, count) : count,
        )
      } else {
        unreadActions.addUnread(targetId, count)
        rollbackDeltas.set(targetId, count)
      }
    }

    const rollback = () => {
      entryActions.markEntryReadStatusInSession({ entryIds: siblingIds, read: !read })
      entryActions.markReadMutationSettled(siblingIds)
      for (const [targetId, delta] of rollbackDeltas) {
        if (delta <= 0) continue
        if (read) {
          unreadActions.addUnread(targetId, delta)
        } else {
          unreadActions.removeUnread(targetId, delta)
        }
      }
    }

    try {
      const result = await runtimeClient.entries.updateReadStatus({ entryIds: [entryId], read })
      const extraReturnedIds = (result?.changeSet?.entryIds ?? []).filter(
        (id) => !siblingIdSet.has(id),
      )
      if (extraReturnedIds.length > 0) {
        entryActions.markEntryReadStatusInSession({ entryIds: extraReturnedIds, read })
        entryActions.markReadMutationSettled(extraReturnedIds)
        for (const extraId of extraReturnedIds) {
          const extraEntry = getEntry(extraId)
          if (extraEntry?.feedId) {
            affectedFeedIds.add(extraEntry.feedId)
          }
        }
      }
      entryActions.markReadMutationSettled(siblingIds)
      if (hasUnloadedClusterSibling || isXTweet) {
        this.pendingUnreadRefresh = true
      }
    } catch (error) {
      rollback()
      throw error
    } finally {
      for (const id of extraInFlightIds) {
        this.markReadInFlight.delete(id)
      }
    }

    for (const feedId of affectedFeedIds) {
      setFeedUnreadDirty(feedId)
    }
  }

  private async emitMarkReadEvent({ entryId, read }: { entryId: string; read: boolean }) {
    if (!entryId) return

    const currentEntry = getEntry(entryId)
    if (!currentEntry || currentEntry.read === read) return
    if (this.markReadInFlight.has(entryId)) return

    this.markReadInFlight.add(entryId)
    try {
      await this.markEntryReadStatus({ entryId, read })
    } finally {
      this.markReadInFlight.delete(entryId)
      if (this.markReadInFlight.size === 0 && this.pendingUnreadRefresh) {
        this.pendingUnreadRefresh = false
        const { getRuntimeEnv } = await import("../../remote/env")
        if (!getRuntimeEnv().isRemote) {
          await unreadActions.refreshFromDatabase().catch(() => {})
        }
      }
    }
  }

  async markRead(entryId: string) {
    return this.emitMarkReadEvent({ entryId, read: true })
  }

  async markUnread(entryId: string) {
    return this.emitMarkReadEvent({ entryId, read: false })
  }

  async markEntryAsRead(entryId: string) {
    return this.markRead(entryId)
  }

  async markEntryAsUnread(entryId: string) {
    return this.markUnread(entryId)
  }
}

class UnreadActions implements Hydratable, Resetable {
  async hydrate() {
    const unreads = await UnreadService.getUnreadAll()
    runWithHydrateSource("hydrate_critical", () => this.restoreHydratedSnapshotInSession(unreads))
  }

  async refreshFromDatabase() {
    const before = get().data
    const unreads = await UnreadService.getUnreadAll()
    const current = get().data
    const nextData = Object.fromEntries(unreads.map(({ id, count }) => [id, count]))
    for (const id of new Set([...Object.keys(before), ...Object.keys(current)])) {
      if (before[id] !== current[id]) {
        if (current[id] === undefined) delete nextData[id]
        else nextData[id] = current[id]!
      }
    }
    set({ data: nextData })
  }

  restoreHydratedSnapshotInSession(unreads: UnreadSchema[]) {
    const state = useUnreadStore.getState()
    const nextData: UnreadStoreModel = {}

    for (const unread of unreads) {
      nextData[unread.id] = reconcileHydratedUnread(unread, {
        id: unread.id,
        count: state.data[unread.id] ?? unread.count,
      }).count
    }

    set({
      data: nextData,
    })
  }

  upsertManyInSession(
    unreads: UnreadSchema[],
    options?: UnreadUpdateOptions & { source?: "hydrate" | "runtime" | "rollback" },
  ) {
    const state = useUnreadStore.getState()
    const nextData = options?.reset ? {} : { ...state.data }
    for (const unread of unreads) {
      if (
        options?.source !== "hydrate" &&
        options?.source !== "rollback" &&
        nextData[unread.id] !== unread.count
      ) {
        markUnreadHydrateDirty(unread.id)
      }
      nextData[unread.id] = unread.count
    }
    set({
      data: nextData,
    })
  }

  async upsertMany(unreads: UnreadSchema[] | UnreadStoreModel, options?: UnreadUpdateOptions) {
    const normalizedUnreads = Array.isArray(unreads)
      ? unreads
      : Object.entries(unreads).map(([id, count]) => ({ id, count }))

    const tx = createTransaction()
    tx.store(() =>
      runWithHydrateSource("user_write", () =>
        this.upsertManyInSession(normalizedUnreads, options),
      ),
    )
    tx.persist(() => UnreadService.upsertMany(normalizedUnreads, options))
    await tx.run()
  }

  async changeBatch(updates: UnreadStoreModel, type: "decrement" | "increment") {
    const state = useUnreadStore.getState()
    const dataToUpsert = Object.entries(updates).map(([id, count]) => {
      const currentCount = state.data[id] || 0
      return {
        id,
        count: type === "increment" ? currentCount + count : Math.max(0, currentCount - count),
      }
    })
    await this.upsertMany(dataToUpsert)
  }

  addUnread(id: FeedIdOrInboxHandle, count = 1) {
    const state = useUnreadStore.getState()
    const cur = state.data[id] ?? 0
    if (count <= 0) return cur
    this.upsertMany([{ id, count: cur + count }])
    return cur
  }

  removeUnread(id: FeedIdOrInboxHandle, count = 1) {
    const state = useUnreadStore.getState()
    const cur = state.data[id] ?? 0
    if (count <= 0) return cur
    this.upsertMany([{ id, count: Math.max(0, cur - count) }])
    return cur
  }

  incrementById(id: FeedIdOrInboxHandle, count: number) {
    return count > 0 ? this.addUnread(id, count) : this.removeUnread(id, -count)
  }

  async updateById(id: FeedIdOrInboxHandle | undefined | null, count: number) {
    if (!id) return
    const state = useUnreadStore.getState()
    const cur = state.data[id] ?? 0
    if (cur === count) return
    await this.upsertMany([{ id, count }])
  }

  subscribeUnreadCount(fn: (count: number) => void, immediately?: boolean) {
    const handler = (state: UnreadState): void => {
      let unread = 0
      for (const key in state.data) {
        unread += state.data[key] ?? 0
      }

      fn(unread)
    }
    if (immediately) {
      handler(get())
    }
    return useUnreadStore.subscribe(handler)
  }

  async reset() {
    const tx = createTransaction()
    tx.store(() => {
      set(initialUnreadStore)
    })

    tx.persist(() => {
      return UnreadService.reset()
    })

    await tx.run()
  }
}

export const unreadActions = new UnreadActions()
export const unreadSyncService = new UnreadSyncService()
