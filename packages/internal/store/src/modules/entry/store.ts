import { FeedViewType } from "@suhui/constants"
import { EntryService } from "@suhui/database/services/entry"
import { hasUnmergedArticlePagination } from "@suhui/shared/article-pagination"
import { cloneDeep } from "es-toolkit"
import { debounce } from "es-toolkit/compat"

import {
  markEntryReadHydrateDirty,
  reconcileHydratedEntry,
  runWithHydrateSource,
} from "../../hydrate-phases"
import type { Resetable } from "../../lib/base"
import { createImmerSetter, createTransaction } from "../../lib/helper"
import { storeDbMorph } from "../../morph/store-db"
import { runtimeClient } from "../../runtime"
import { getLocalWriteIpc } from "../../runtime/local-write-ipc"
import { getSubscriptionById } from "../subscription/getter"
import { getDefaultCategory } from "../subscription/utils"
import type {
  FeedIdOrInboxHandle,
  InsertedBeforeTimeRangeFilter,
  PublishAtTimeRangeFilter,
} from "../unread/types"
import type { EntryState } from "./base"
import { defaultState, useEntryStore } from "./base"
import { getEntry } from "./getter"
import type { EntryModel, FetchEntriesProps, FetchEntriesPropsSettings } from "./types"

type EntryId = string
type FeedId = string
type InboxId = string
type Category = string
type ListId = string
export { useEntryStore } from "./base"

const summaryFields = [
  "id",
  "title",
  "url",
  "description",
  "guid",
  "author",
  "authorUrl",
  "authorAvatar",
  "insertedAt",
  "publishedAt",
  "media",
  "categories",
  "attachments",
  "language",
  "feedId",
  "inboxHandle",
  "read",
  "sources",
  "hidden",
  "tags",
  "cluster",
] as const satisfies ReadonlyArray<keyof EntryModel>

const startupSnapshotEntryLimit = 100

const get = useEntryStore.getState
const immerSet = createImmerSetter(useEntryStore)

class EntryActions implements Resetable {
  getFlattenMapEntries() {
    const state = get()
    return state.data
  }

  private dedupeEntriesById(entries: EntryModel[]) {
    if (entries.length <= 1) return entries
    const map = new Map<string, EntryModel>()
    for (const entry of entries) {
      if (!entry?.id) continue
      map.set(entry.id, entry)
    }
    return Array.from(map.values())
  }

  private dedupeSources(sources?: string[] | null) {
    if (!sources || sources.length <= 1) return sources ?? []
    return Array.from(new Set(sources.filter((s): s is string => typeof s === "string" && !!s)))
  }

  private addEntryIdToView({
    draft,
    feedId,
    entryId,
    sources,
    hidePrivateSubscriptionsInTimeline,
  }: {
    draft: EntryState
    feedId?: FeedId | null
    entryId: EntryId
    sources?: string[] | null
    hidePrivateSubscriptionsInTimeline?: boolean
  }) {
    if (!feedId) return

    const subscription = getSubscriptionById(feedId)
    if (!subscription) return
    const ignore =
      (hidePrivateSubscriptionsInTimeline && subscription?.isPrivate) ||
      subscription?.hideFromTimeline

    if (!ignore) {
      if (typeof subscription?.view === "number") {
        draft.entryIdByView[subscription.view as FeedViewType].add(entryId)
      }
      draft.entryIdByView[FeedViewType.All].add(entryId)
    }

    // lists
    for (const s of sources ?? []) {
      const subscription = getSubscriptionById(s)
      if (!subscription) continue
      const ignore =
        (hidePrivateSubscriptionsInTimeline && subscription?.isPrivate) ||
        subscription?.hideFromTimeline

      if (!ignore) {
        if (typeof subscription?.view === "number") {
          draft.entryIdByView[subscription.view as FeedViewType].add(entryId)
        }
        draft.entryIdByView[FeedViewType.All].add(entryId)
      }
    }
  }

  private addEntryIdToCategory({
    draft,
    feedId,
    entryId,
  }: {
    draft: EntryState
    feedId?: FeedId | null
    entryId: EntryId
  }) {
    if (!feedId) return
    const subscription = getSubscriptionById(feedId)
    const category = subscription?.category || getDefaultCategory(subscription)
    if (!category) return
    const entryIdSetByCategory = draft.entryIdByCategory[category]
    if (!entryIdSetByCategory) {
      draft.entryIdByCategory[category] = new Set([entryId])
    } else {
      entryIdSetByCategory.add(entryId)
    }
  }

  private addEntryIdToFeed({
    draft,
    feedId,
    entryId,
  }: {
    draft: EntryState
    feedId?: FeedId | null
    entryId: EntryId
  }) {
    if (!feedId) return
    const entryIdSetByFeed = draft.entryIdByFeed[feedId]
    if (!entryIdSetByFeed) {
      draft.entryIdByFeed[feedId] = new Set([entryId])
    } else {
      entryIdSetByFeed.add(entryId)
    }
  }

  private addEntryIdToInbox({
    draft,
    inboxHandle,
    entryId,
  }: {
    draft: EntryState
    inboxHandle?: InboxId | null
    entryId: EntryId
  }) {
    if (!inboxHandle) return
    const entryIdSetByInbox = draft.entryIdByInbox[inboxHandle]
    if (!entryIdSetByInbox) {
      draft.entryIdByInbox[inboxHandle] = new Set([entryId])
    } else {
      entryIdSetByInbox.add(entryId)
    }
  }

  private addEntryIdToList({
    draft,
    listId,
    entryId,
  }: {
    draft: EntryState
    listId?: ListId | null
    entryId: EntryId
  }) {
    if (!listId) return
    const entryIdSetByList = draft.entryIdByList[listId]
    if (!entryIdSetByList) {
      draft.entryIdByList[listId] = new Set([entryId])
    } else {
      entryIdSetByList.add(entryId)
    }
  }

  private upsertProjectionInSession(
    entries: EntryModel[],
    projection: "summary" | "detail",
    options?: FetchEntriesPropsSettings,
  ) {
    if (entries.length === 0) return
    const { unreadOnly, hidePrivateSubscriptionsInTimeline } = options || {}
    const dedupedEntries = this.dedupeEntriesById(entries)

    immerSet((draft) => {
      for (const entry of dedupedEntries) {
        draft.entryIdSet.add(entry.id)
        const current = draft.data[entry.id]
        if (projection === "summary") {
          const merged = current ? { ...current } : ({ id: entry.id } as EntryModel)
          for (const field of summaryFields) {
            if (field === "read" && current && draft.dirtyReadEntryIds.has(entry.id)) continue
            if (field in entry) {
              ;(merged as any)[field] = entry[field]
            }
          }
          merged.recordKind = current?.recordKind === "detail" ? "detail" : "summary"
          draft.data[entry.id] = merged
        } else {
          draft.data[entry.id] = {
            ...current,
            ...entry,
            ...(current && draft.dirtyReadEntryIds.has(entry.id) ? { read: current.read } : {}),
            recordKind: "detail",
          }
          draft.detailLoadedEntryIds.add(entry.id)
        }

        const mergedEntry = draft.data[entry.id]!
        const { feedId, inboxHandle, read, sources } = mergedEntry
        if (unreadOnly && read) continue

        if (inboxHandle) {
          this.addEntryIdToInbox({
            draft,
            inboxHandle,
            entryId: entry.id,
          })
        } else {
          this.addEntryIdToFeed({
            draft,
            feedId,
            entryId: entry.id,
          })
        }

        this.addEntryIdToView({
          draft,
          feedId,
          entryId: entry.id,
          sources,
          hidePrivateSubscriptionsInTimeline,
        })

        this.addEntryIdToCategory({
          draft,
          feedId,
          entryId: entry.id,
        })

        this.dedupeSources(entry.sources)
          ?.filter((s) => !!s && s !== "feed")
          .forEach((s) => {
            this.addEntryIdToList({
              draft,
              listId: s,
              entryId: entry.id,
            })
          })
      }
    })
  }

  upsertSummaries(entries: EntryModel[], options?: FetchEntriesPropsSettings) {
    this.upsertProjectionInSession(entries, "summary", options)
  }

  upsertDetails(entries: EntryModel[], options?: FetchEntriesPropsSettings) {
    this.upsertProjectionInSession(entries, "detail", options)
  }

  isDetailLoaded(entryId: string) {
    return get().detailLoadedEntryIds.has(entryId)
  }

  markReadMutationSettled(entryIds: string[]) {
    if (entryIds.length === 0) return
    immerSet((draft) => {
      entryIds.forEach((entryId) => draft.dirtyReadEntryIds.delete(entryId))
    })
  }

  upsertManyInSession(entries: EntryModel[], options?: FetchEntriesPropsSettings) {
    const summaries = entries.filter((entry) => entry.recordKind === "summary")
    const details = entries.filter((entry) => entry.recordKind !== "summary")
    if (summaries.length > 0) this.upsertSummaries(summaries, options)
    if (details.length > 0) this.upsertDetails(details, options)
  }

  restoreStartupSummariesInSession(
    entries: EntryModel[],
    options?: { protectedEntryIds?: Iterable<string> },
  ) {
    const protectedEntryIds = new Set(options?.protectedEntryIds ?? [])
    const incoming = this.dedupeEntriesById(entries)
      .filter((entry) => entry.recordKind === "summary")
      .slice(0, startupSnapshotEntryLimit)
      .map((entry) => ({ ...entry, recordKind: "summary" as const }))
    const incomingIds = new Set(incoming.map(({ id }) => id))

    immerSet((draft) => {
      const priorSnapshotIds = draft.startupSnapshotEntryIds ?? new Set<string>()
      for (const entryId of priorSnapshotIds) {
        if (incomingIds.has(entryId)) continue

        const current = draft.data[entryId]
        if (!current) continue
        if (
          protectedEntryIds.has(entryId) ||
          current.recordKind === "detail" ||
          draft.detailLoadedEntryIds.has(entryId) ||
          draft.dirtyReadEntryIds.has(entryId)
        ) {
          continue
        }

        delete draft.data[entryId]
      }

      draft.startupSnapshotEntryIds = incomingIds
    })

    this.upsertSummaries(
      incoming.map((entry) => reconcileHydratedEntry(entry, get().data[entry.id])),
    )
    this.rebuildIndexesInSession()
  }

  rebuildIndexesInSession() {
    immerSet((draft) => {
      draft.entryIdByView = {
        [FeedViewType.All]: new Set(),
        [FeedViewType.Articles]: new Set(),
        [FeedViewType.Audios]: new Set(),
        [FeedViewType.Notifications]: new Set(),
        [FeedViewType.Pictures]: new Set(),
        [FeedViewType.SocialMedia]: new Set(),
        [FeedViewType.Videos]: new Set(),
      }
      draft.entryIdByFeed = {}
      draft.entryIdByInbox = {}
      draft.entryIdByCategory = {}
      draft.entryIdByList = {}
      draft.entryIdSet = new Set(Object.keys(draft.data))

      for (const entry of Object.values(draft.data)) {
        if (!entry?.id) continue

        const { feedId, inboxHandle } = entry
        if (inboxHandle) {
          this.addEntryIdToInbox({
            draft,
            inboxHandle,
            entryId: entry.id,
          })
        } else {
          this.addEntryIdToFeed({
            draft,
            feedId,
            entryId: entry.id,
          })
        }

        this.addEntryIdToView({
          draft,
          feedId,
          entryId: entry.id,
          sources: entry.sources,
        })

        this.addEntryIdToCategory({
          draft,
          feedId,
          entryId: entry.id,
        })

        this.dedupeSources(entry.sources)
          ?.filter((s) => !!s && s !== "feed")
          .forEach((s) => {
            this.addEntryIdToList({
              draft,
              listId: s,
              entryId: entry.id,
            })
          })
      }
    })
  }

  async upsertMany(entries: EntryModel[]) {
    const tx = createTransaction()
    tx.store(() => {
      runWithHydrateSource("user_write", () => {
        this.upsertManyInSession(entries)
      })
    })

    tx.persist(async () => {
      const rows = entries.map((e) => storeDbMorph.toEntrySchema(e))
      const ipc = getLocalWriteIpc()
      if (ipc) await ipc.invoke("db.upsertEntries", rows)
      else await EntryService.upsertMany(rows)
    })

    await tx.run()
  }

  updateEntryContentInSession({
    entryId,
    content,
    readabilityContent,
    readabilityUpdatedAt,
  }: {
    entryId: EntryId
    content?: string
    readabilityContent?: string
    readabilityUpdatedAt?: number
  }) {
    immerSet((draft) => {
      const entry = draft.data[entryId]
      if (!entry) return
      if (content) {
        entry.content = content
      }
      if (readabilityContent) {
        entry.readabilityContent = readabilityContent
        entry.readabilityUpdatedAt = readabilityUpdatedAt ?? entry.readabilityUpdatedAt ?? null
      }
    })
  }

  updateEntryPublishedAtInSession(entryId: EntryId, publishedAt: number) {
    if (!Number.isFinite(publishedAt) || publishedAt <= 0) return
    immerSet((draft) => {
      const entry = draft.data[entryId]
      if (!entry) return
      entry.publishedAt = publishedAt
    })
  }

  async updateEntryContent({
    entryId,
    content,
    readabilityContent,
    readabilityUpdatedAt = Date.now(),
  }: {
    entryId: EntryId
    content?: string
    readabilityContent?: string
    readabilityUpdatedAt?: number
  }) {
    if (!content && !readabilityContent) return
    const patch = {
      id: entryId,
      ...(content ? { content } : {}),
      ...(readabilityContent ? { readabilityContent, readabilityUpdatedAt } : {}),
    }
    const ipc = getLocalWriteIpc()
    if (ipc) await ipc.invoke("db.patchEntry", patch)
    else await EntryService.patch(patch)
    this.updateEntryContentInSession({
      entryId,
      content,
      readabilityContent,
      readabilityUpdatedAt,
    })
  }

  markEntryReadStatusInSession({
    entryIds,
    ids,
    read,
    time,
  }: {
    entryIds?: EntryId[]
    ids?: FeedIdOrInboxHandle[]
    read: boolean
    time?: PublishAtTimeRangeFilter | InsertedBeforeTimeRangeFilter
  }) {
    const affectedEntryIds = new Set<EntryId>()

    immerSet((draft) => {
      if (entryIds) {
        for (const entryId of entryIds) {
          const entry = draft.data[entryId]
          if (!entry) {
            continue
          }

          if (
            time &&
            "startTime" in time &&
            (+new Date(entry.publishedAt) < time.startTime ||
              +new Date(entry.publishedAt) > time.endTime)
          ) {
            continue
          }
          if (
            time &&
            "insertedBefore" in time &&
            +new Date(entry.insertedAt) >= time.insertedBefore
          ) {
            continue
          }

          if (entry.read !== read) {
            markEntryReadHydrateDirty(entryId)
            entry.read = read
            draft.dirtyReadEntryIds.add(entryId)
            affectedEntryIds.add(entryId)
          }
        }
      }

      if (ids) {
        const entries = Array.from(draft.entryIdSet)
          .map((id) => draft.data[id])
          .filter((entry): entry is EntryModel => {
            if (!entry) return false
            const id = entry.inboxHandle || entry.feedId || ""
            if (!id) return false
            return ids.includes(id)
          })

        for (const entry of entries) {
          if (
            time &&
            "startTime" in time &&
            (+new Date(entry.publishedAt) < time.startTime ||
              +new Date(entry.publishedAt) > time.endTime)
          ) {
            continue
          }
          if (
            time &&
            "insertedBefore" in time &&
            +new Date(entry.insertedAt) >= time.insertedBefore
          ) {
            continue
          }

          if (entry.read !== read) {
            markEntryReadHydrateDirty(entry.id)
            entry.read = read
            draft.dirtyReadEntryIds.add(entry.id)
            affectedEntryIds.add(entry.id)
          }
        }
      }
    })

    return Array.from(affectedEntryIds)
  }

  resetByView({ view, entries }: { view?: FeedViewType; entries: EntryModel[] }) {
    if (view === undefined) return
    immerSet((draft) => {
      draft.entryIdByView[view] = new Set(entries.map((e) => e.id))
    })
  }

  resetByCategory({ category, entries }: { category?: Category; entries: EntryModel[] }) {
    if (!category) return
    immerSet((draft) => {
      draft.entryIdByCategory[category] = new Set(entries.map((e) => e.id))
    })
  }

  resetByFeed({ feedId, entries }: { feedId?: FeedId; entries: EntryModel[] }) {
    if (!feedId) return
    immerSet((draft) => {
      draft.entryIdByFeed[feedId] = new Set(entries.map((e) => e.id))
    })
  }

  resetByInbox({ inboxId, entries }: { inboxId?: InboxId; entries: EntryModel[] }) {
    if (!inboxId) return
    immerSet((draft) => {
      draft.entryIdByInbox[inboxId] = new Set(entries.map((e) => e.id))
    })
  }

  resetByList({ listId, entries }: { listId?: ListId; entries: EntryModel[] }) {
    if (!listId) return
    immerSet((draft) => {
      draft.entryIdByList[listId] = new Set(entries.map((e) => e.id))
    })
  }

  removeEntriesByIds(entryIds: EntryId[]) {
    immerSet((draft) => {
      const indexes = [
        ...Object.values(draft.entryIdByFeed),
        ...Object.values(draft.entryIdByInbox),
        ...Object.values(draft.entryIdByCategory),
        ...Object.values(draft.entryIdByList),
        ...Object.values(draft.entryIdByView),
      ]
      for (const id of entryIds) {
        delete draft.data[id]
        draft.entryIdSet.delete(id)
        draft.detailLoadedEntryIds.delete(id)
        draft.dirtyReadEntryIds.delete(id)
        draft.startupSnapshotEntryIds.delete(id)
        for (const index of indexes) index.delete(id)
      }
    })
  }

  deleteInboxEntryById(entryId: EntryId) {
    const entry = get().data[entryId]
    if (!entry || !entry.inboxHandle) return

    immerSet((draft) => {
      delete draft.data[entryId]
      draft.entryIdSet.delete(entryId)
      draft.detailLoadedEntryIds.delete(entryId)
      draft.dirtyReadEntryIds.delete(entryId)
      draft.entryIdByInbox[entry.inboxHandle!]?.delete(entryId)
      draft.entryIdByView[FeedViewType.All].delete(entryId)
    })
  }

  async reset() {
    const tx = createTransaction()
    tx.store(() => {
      immerSet(() => defaultState)
    })

    tx.persist(async () => {
      const ipc = getLocalWriteIpc()
      if (ipc) await ipc.invoke("db.purgeForMaintenance", "entries")
      else await EntryService.purgeAllForMaintenance()
    })

    await tx.run()
  }
}

class EntrySyncServices {
  private readonly detailRequests = new Map<EntryId, Promise<EntryModel | null>>()

  async fetchEntries(props: FetchEntriesProps) {
    const startedAt = performance.now()
    const result = await runtimeClient.entries.list({
      ...props,
      localFallbackEntries: Object.values(get().data),
    })

    // Load into Zustand store for detail-view lookups
    if (result.data.length > 0) {
      try {
        entryActions.upsertSummaries(result.data)
      } catch (err) {
        console.error("[Antigravity] upsertSummaries error", err)
      }
    }

    if ((globalThis as any).__suhuiPerformanceDebug === true) {
      console.info(
        "[Antigravity] fetchEntries returning page:",
        result.data.length,
        "cursor:",
        props.pageParam ?? "initial",
      )
    }
    console.info("[PerformanceMetric]", {
      metric: "entry_fetch_to_store_ms",
      value: Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100),
    })

    return result
  }

  async fetchEntryDetail(entryId: EntryId | undefined, _isInbox?: boolean) {
    if (!entryId) return null

    const cached = getEntry(entryId)
    if (cached && entryActions.isDetailLoaded(entryId)) return cached

    const pending = this.detailRequests.get(entryId)
    if (pending) return pending

    const request = runtimeClient.entries.getDetail(entryId).then((entry) => {
      if (entry) {
        entryActions.upsertDetails([entry])
        return entry
      }

      return null
    })

    this.detailRequests.set(entryId, request)
    try {
      return await request
    } finally {
      if (this.detailRequests.get(entryId) === request) {
        this.detailRequests.delete(entryId)
      }
    }
  }

  // A proxied extraction was already committed by the replica pull.
  async fetchEntryReadabilityContent(
    entryId: EntryId,
    resolveContent: () => Promise<{ synced: true; content: string } | string | null | undefined>,
  ) {
    const entry = getEntry(entryId)
    if (!entry?.url) return entry
    const hasRecentCache = Boolean(
      entry.readabilityContent &&
      entry.readabilityUpdatedAt &&
      new Date(entry.readabilityUpdatedAt).getTime() > Date.now() - 1000 * 60 * 60 * 24 * 3,
    )
    if (hasRecentCache && !hasUnmergedArticlePagination(entry.readabilityContent, entry.url)) {
      return entry
    }

    let readabilityContent: Awaited<ReturnType<typeof resolveContent>>
    try {
      readabilityContent = await resolveContent()
    } catch (error) {
      if (hasRecentCache) return entry
      throw error
    }
    const nextHtml =
      typeof readabilityContent === "object" && readabilityContent !== null
        ? readabilityContent.content
        : readabilityContent
    if (
      hasRecentCache &&
      entry.readabilityContent &&
      (!nextHtml ||
        (hasUnmergedArticlePagination(nextHtml, entry.url) &&
          nextHtml.length <= entry.readabilityContent.length))
    ) {
      return entry
    }

    if (readabilityContent && typeof readabilityContent === "object") {
      entryActions.updateEntryContentInSession({
        entryId,
        readabilityContent: readabilityContent.content,
      })
    } else if (readabilityContent) {
      await entryActions.updateEntryContent({
        entryId,
        readabilityContent,
      })
    }
    return entry
  }

  async fetchEntryContentByStream(_remoteEntryIds?: string[]) {
    // [Local Mode] Entry contents are fully fetched from local storage.
    // No need to query remote stream API.
    return
  }

  async fetchEntryReadHistory(_entryId: EntryId, _size: number) {
    // [Local Mode] No remote read-history endpoint. Keep the UI stable with local empty history.
    return {
      entryReadHistories: {
        userIds: [],
      },
      total: 0,
      users: {},
    }
  }

  async deleteInboxEntry(entryId: string) {
    const entry = get().data[entryId]
    if (!entry || !entry.inboxHandle) return
    const tx = createTransaction()
    const currentEntry = cloneDeep(entry)

    tx.store(() => {
      entryActions.deleteInboxEntryById(entryId)
    })
    tx.rollback(() => {
      entryActions.upsertManyInSession([currentEntry])
    })
    tx.request(async () => {
      const ipc = getLocalWriteIpc()
      if (ipc) await ipc.invoke("db.deleteEntries", [entryId])
      else await EntryService.deleteMany([entryId])
    })
    await tx.run()
  }
}

export const entrySyncServices = new EntrySyncServices()
export const entryActions = new EntryActions()
export const debouncedFetchEntryContentByStream = debounce(
  entrySyncServices.fetchEntryContentByStream,
  1000,
)
