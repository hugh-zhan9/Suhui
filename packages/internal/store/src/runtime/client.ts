import { FeedViewType } from "@suhui/constants"
import { EntryService } from "@suhui/database/services/entry"
import { SubscriptionService } from "@suhui/database/services/subscription"
import type { EntryChangeResponse } from "@suhui/shared/entry-change"
import type {
  AiContextExplanation,
  VocabContextWithEntry,
  VocabDueQuery,
  VocabItemWithContexts,
  VocabReviewRating,
} from "@suhui/shared/vocab"
import type { XReplyItem } from "@suhui/shared/x"

import { getLocalWriteIpc } from "./local-write-ipc"

import type {
  RuntimeDictionaryPackStatus,
  RuntimeExportVocabInput,
  RuntimeExportVocabResult,
  RuntimePickAndImportDictionaryPackResult,
  RuntimeReviewVocabOptions,
  RuntimeReviewVocabResult,
  RuntimeSaveWordInput,
  RuntimeSaveWordResult,
  RuntimeUpdateVocabInput,
  RuntimeVocabContextInput,
  RuntimeVocabDueReviewItem,
  RuntimeVocabEchoItem,
  RuntimeVocabExplainInContextInput,
  RuntimeVocabExplainInContextResult,
  RuntimeVocabListInput,
  RuntimeVocabListPageResult,
  RuntimeVocabLookupResult,
  RuntimeXAccountsListResult,
  RuntimeXAccountStatus,
  RuntimeXArticleHydrateResult,
  RuntimeXFetchEntryArticleOptions,
  RuntimeXFetchEntryRepliesOptions,
  RuntimeXFetchSourceEntriesOptions,
  RuntimeXListSummary,
  RuntimeXLoginWindowResult,
  RuntimeXPreviewSourceResult,
  RuntimeXReplyOrderBy,
  RuntimeXSaveSessionInput,
  RuntimeXBlockResult,
  RuntimeXBlockUserInput,
  RuntimeXUnfollowResult,
  RuntimeXUnfollowUserInput,
} from "./types"

import { dbStoreMorph } from "../morph/db-store"
import { buildSubscriptionDbId, storeDbMorph } from "../morph/store-db"
import { entryChangeInvalidationCoordinator } from "../modules/entry/change-invalidation"
import type {
  EntryModel,
  FetchEntriesProps,
  RuntimeEntryListQuery,
  RuntimeEntrySummaryPage,
} from "../modules/entry/types"
import type { FeedModel } from "../modules/feed/types"
import type { SubscriptionForm, SubscriptionModel } from "../modules/subscription/types"
import { getRuntimeEnv } from "../remote/env"
import type {
  RemoteBootstrapPayload,
  RemoteSettings as RemoteBootstrapSettings,
} from "../remote/bootstrap"
import {
  parseRemoteBootstrapPayload,
  transformCollectionsFromApi,
  transformEntryFromApi,
  transformSubscriptionFromApi,
  type CollectionRecord,
  type EntryRecord,
  type SubscriptionRecord,
  type UnreadRecord,
} from "../remote/transforms"

type IpcRendererLike = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
}

type RuntimeFetchEntriesOptions = FetchEntriesProps & {
  localFallbackEntries?: EntryModel[]
}

type RuntimeSubscriptionListResult = {
  subscriptions: SubscriptionModel[]
  feeds: Array<Partial<FeedModel> & { id: string }>
}

type SubscriptionDeleteTargets = {
  ids?: string[]
  feedIds?: string[]
  listIds?: string[]
  inboxIds?: string[]
}

type RemoteSettings = RemoteBootstrapSettings & { feedReadability: Record<string, boolean> }
type RemoteSettingsUpdate = Partial<RemoteBootstrapSettings> & {
  feedReadability?: Record<string, boolean | null> | null
}

const getIpc = (): IpcRendererLike | null => {
  if (typeof window === "undefined") return null
  return ((window as any).electron?.ipcRenderer as IpcRendererLike | undefined) ?? null
}

const jsonRequest = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json() as Promise<T>
}

const apiJsonRequest = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  })
  if (!response.ok) {
    let message = `HTTP ${response.status}`
    try {
      const body = (await response.json()) as {
        error?: string | { code?: string; message?: string }
      }
      if (typeof body?.error === "string" && body.error) {
        message = body.error
      } else if (body?.error && typeof body.error === "object") {
        message = body.error.message || body.error.code || message
      }
    } catch {
      // Fall back to HTTP status text when response body is not JSON.
    }
    throw new Error(message)
  }
  return response.json() as Promise<T>
}

const requireIpc = (): IpcRendererLike => {
  const ipc = getIpc()
  if (!ipc) {
    throw new Error("Electron IPC is not available in this runtime")
  }
  return ipc
}

function xAccountQuery(options?: { accountId?: string | null }) {
  return options?.accountId == null ? "" : `?accountId=${encodeURIComponent(options.accountId)}`
}

const DEFAULT_DISCONNECTED_X_STATUS: RuntimeXAccountStatus = {
  accountId: null,
  isPrimary: false,
  connected: false,
  state: "disconnected",
  status: "disconnected",
  userId: null,
  userHandle: null,
  userName: null,
  userAvatar: null,
  updatedAt: null,
  lastError: null,
  rateLimitResetAt: null,
  retryAfter: null,
}

const handleRemoteMutationResponse = <T extends object>(
  response: EntryChangeResponse<T>,
): EntryChangeResponse<T> => {
  void entryChangeInvalidationCoordinator.handle(response.changeSet, "response").catch(() => {
    console.error("[RuntimeClient] Remote mutation cache calibration failed", {
      batchId: response.batchId,
    })
  })
  return response
}

const normalizeIds = (ids: Array<string | undefined>) =>
  Array.from(
    new Set(
      ids
        .flatMap((id) => id?.split(",") ?? [])
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  )

export const toEntryListQuery = (props: FetchEntriesProps): RuntimeEntryListQuery => {
  const feedIds = normalizeIds([props.feedId, ...(props.feedIdList ?? [])]).sort()
  const view = props.view === FeedViewType.All ? undefined : props.view
  const scope: RuntimeEntryListQuery["scope"] = props.listId
    ? { kind: "list", listId: props.listId }
    : props.inboxId
      ? { kind: "inbox", inboxId: props.inboxId }
      : props.isCollection
        ? { kind: "collection", ...(view === undefined ? {} : { view }) }
        : feedIds.length > 0
          ? { kind: "feeds", feedIds }
          : {
              kind: "timeline",
              ...(view === undefined ? {} : { view }),
              ...(props.excludePrivate === undefined
                ? {}
                : { excludePrivate: props.excludePrivate }),
            }

  return {
    scope,
    ...(props.read === undefined ? {} : { read: props.read }),
    ...(props.includeHidden === undefined ? {} : { includeHidden: props.includeHidden }),
    ...(props.deduplicate === undefined ? {} : { deduplicate: props.deduplicate }),
    ...(props.limit === undefined ? {} : { limit: props.limit }),
    ...(props.pageParam === undefined ? {} : { cursor: props.pageParam }),
  }
}

const appendRemoteEntryQuery = (params: URLSearchParams, query: RuntimeEntryListQuery) => {
  switch (query.scope.kind) {
    case "timeline":
      if (query.scope.view !== undefined) params.set("view", String(query.scope.view))
      if (query.scope.excludePrivate !== undefined) {
        params.set("excludePrivate", String(query.scope.excludePrivate))
      }
      break
    case "feeds":
      query.scope.feedIds.forEach((feedId) => params.append("feedId", feedId))
      break
    case "list":
      params.set("listId", query.scope.listId)
      break
    case "inbox":
      params.set("inboxId", query.scope.inboxId)
      break
    case "collection":
      params.set("isCollection", "true")
      if (query.scope.view !== undefined) params.set("view", String(query.scope.view))
      break
  }
  if (query.read !== undefined) params.set("read", String(query.read))
  if (query.includeHidden !== undefined) params.set("includeHidden", String(query.includeHidden))
  if (query.deduplicate !== undefined) params.set("deduplicate", String(query.deduplicate))
  if (query.limit !== undefined) params.set("limit", String(query.limit))
  if (query.cursor !== undefined) params.set("cursor", query.cursor)
}

const fetchRemoteEntries = async (props: FetchEntriesProps): Promise<RuntimeEntrySummaryPage> => {
  const query = toEntryListQuery(props)
  const params = new URLSearchParams()
  appendRemoteEntryQuery(params, query)

  const response = await jsonRequest<{
    data: EntryRecord[]
    page: RuntimeEntrySummaryPage["page"]
  }>(`/api/entries${params.toString() ? `?${params.toString()}` : ""}`)
  return {
    data: (response.data ?? []).map(transformEntryFromApi),
    page: response.page,
  }
}

const fetchDesktopEntries = async (props: FetchEntriesProps): Promise<RuntimeEntrySummaryPage> => {
  const ipc = getIpc()
  if (!ipc)
    return { data: [], page: { limit: props.limit ?? 20, hasMore: false, nextCursor: null } }

  const result = (await ipc.invoke("db.listEntries", toEntryListQuery(props))) as {
    items: any[]
    page: RuntimeEntrySummaryPage["page"]
  }
  return {
    data: (result.items ?? []).map((entry) => dbStoreMorph.toEntryModel(entry)),
    page: result.page,
  }
}

const encodeMemoryCursor = (entry: EntryModel) =>
  `memory-v1:${encodeURIComponent(JSON.stringify([entry.publishedAt, entry.insertedAt, entry.id]))}`

const decodeMemoryCursor = (cursor: string | undefined) => {
  if (!cursor?.startsWith("memory-v1:")) return null
  try {
    const value = JSON.parse(decodeURIComponent(cursor.slice("memory-v1:".length)))
    if (!Array.isArray(value) || value.length !== 3) return null
    return { publishedAt: Number(value[0]), insertedAt: Number(value[1]), id: String(value[2]) }
  } catch {
    return null
  }
}

const compareEntries = (a: EntryModel, b: EntryModel) =>
  b.publishedAt - a.publishedAt || b.insertedAt - a.insertedAt || b.id.localeCompare(a.id)

const isAfterMemoryCursor = (
  entry: EntryModel,
  cursor: { publishedAt: number; insertedAt: number; id: string },
) =>
  entry.publishedAt < cursor.publishedAt ||
  (entry.publishedAt === cursor.publishedAt && entry.insertedAt < cursor.insertedAt) ||
  (entry.publishedAt === cursor.publishedAt &&
    entry.insertedAt === cursor.insertedAt &&
    entry.id < cursor.id)

const toRuntimeSummary = (entry: EntryModel): EntryModel =>
  ({
    id: entry.id,
    title: entry.title,
    url: entry.url,
    description: entry.description,
    guid: entry.guid,
    author: entry.author,
    authorUrl: entry.authorUrl,
    authorAvatar: entry.authorAvatar,
    insertedAt: entry.insertedAt,
    publishedAt: entry.publishedAt,
    media: entry.media,
    categories: entry.categories,
    attachments: entry.attachments,
    language: entry.language,
    feedId: entry.feedId,
    inboxHandle: entry.inboxHandle,
    read: entry.read ?? false,
    sources: entry.sources,
    recordKind: "summary",
  }) as EntryModel

const filterLocalEntries = (props: RuntimeFetchEntriesOptions): RuntimeEntrySummaryPage => {
  const query = toEntryListQuery(props)
  const scope = query.scope
  let entries = props.localFallbackEntries ?? []

  if (scope.kind === "feeds") {
    const feedSet = new Set(scope.feedIds)
    entries = entries.filter((entry) => !!entry.feedId && feedSet.has(entry.feedId))
  } else if (scope.kind === "inbox") {
    entries = entries.filter((entry) => entry.inboxHandle === scope.inboxId)
  } else if (scope.kind === "list") {
    entries = entries.filter((entry) => entry.sources?.includes(scope.listId))
  }

  if (typeof query.read === "boolean") {
    entries = entries.filter((entry) => !!entry.read === query.read)
  }

  entries = Array.from(new Map(entries.map((entry) => [entry.id, entry])).values())
  entries.sort(compareEntries)

  const cursor = decodeMemoryCursor(query.cursor)
  if (cursor) entries = entries.filter((entry) => isAfterMemoryCursor(entry, cursor))

  const limit = query.limit ?? 20
  const hasMore = entries.length > limit
  const data = entries.splice(0, limit).map(toRuntimeSummary)
  return {
    data,
    page: {
      limit,
      hasMore,
      nextCursor: hasMore && data.length > 0 ? encodeMemoryCursor(data[data.length - 1]!) : null,
    },
  }
}

const parseFeedViaProxy = async (subscription: SubscriptionForm) => {
  const feedUrl = subscription.url || ""
  const response = await fetch(`/api/rss-proxy?url=${encodeURIComponent(feedUrl)}`)
  if (!response.ok) throw new Error(`Failed to fetch feed: ${response.status}`)

  const xml = new DOMParser().parseFromString(await response.text(), "text/xml")
  const channel = xml.querySelector("rss > channel")
  const atomFeed = xml.querySelector("feed")
  const feedTitle =
    channel?.querySelector("title")?.textContent?.trim() ||
    atomFeed?.querySelector("title")?.textContent?.trim() ||
    "Untitled Feed"
  const siteUrl =
    channel?.querySelector("link")?.textContent?.trim() ||
    atomFeed?.querySelector("link[rel='alternate']")?.getAttribute("href") ||
    ""
  const description =
    channel?.querySelector("description")?.textContent?.trim() ||
    atomFeed?.querySelector("subtitle")?.textContent?.trim() ||
    ""
  const feedId =
    subscription.feedId || `local_feed_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`

  return {
    feed: {
      type: "feed" as const,
      id: feedId,
      title: subscription.title || feedTitle,
      url: feedUrl,
      description: description || null,
      image: null,
      errorAt: null,
      siteUrl: siteUrl || null,
      ownerUserId: null,
      errorMessage: null,
      subscriptionCount: null,
      updatesPerWeek: null,
      latestEntryPublishedAt: null,
      tipUserIds: null,
      updatedAt: null,
    },
    subscription: {
      id: `feed/${feedId}`,
      feedId,
      userId: "local_user_id",
      view: subscription.view,
      isPrivate: false,
      hideFromTimeline: subscription.hideFromTimeline ?? false,
      title: subscription.title || feedTitle || null,
      category: subscription.category || null,
      type: "feed" as const,
      listId: null,
      inboxId: null,
      createdAt: new Date().toISOString(),
    },
    entries: [],
  }
}

export const runtimeClient = {
  backup: {
    async getPendingRendererSettings(): Promise<Record<string, string> | null> {
      if (getRuntimeEnv().isRemote) return null
      return (await getIpc()?.invoke("localReading.getPendingRendererSettings")) as Record<
        string,
        string
      > | null
    },
    async acknowledgeRendererSettings(): Promise<void> {
      if (getRuntimeEnv().isRemote) return
      await getIpc()?.invoke("localReading.acknowledgeRendererSettings")
    },
  },

  bootstrap: {
    async get(): Promise<RemoteBootstrapPayload> {
      const response = await jsonRequest<unknown>("/api/bootstrap")
      if (
        typeof response !== "object" ||
        response === null ||
        Array.isArray(response) ||
        Object.keys(response).length !== 1 ||
        !Object.hasOwn(response, "data")
      ) {
        throw new Error("Invalid remote bootstrap: envelope")
      }
      return parseRemoteBootstrapPayload((response as { data: unknown }).data)
    },
  },

  entries: {
    async list(props: RuntimeFetchEntriesOptions): Promise<RuntimeEntrySummaryPage> {
      if (getRuntimeEnv().isRemote) return fetchRemoteEntries(props)
      if (getIpc()) return fetchDesktopEntries(props)
      return filterLocalEntries(props)
    },

    async getDetail(entryId: string): Promise<EntryModel | null> {
      if (getRuntimeEnv().isRemote) {
        const response = await fetch(`/api/entries/${encodeURIComponent(entryId)}`)
        if (!response.ok) {
          if (response.status === 404) return null
          throw new Error(`HTTP ${response.status}`)
        }
        const { data } = (await response.json()) as { data: EntryRecord | null }
        return data ? transformEntryFromApi(data) : null
      }

      const ipc = getIpc()
      if (ipc) {
        const entry = await ipc.invoke("db.getEntry", entryId)
        return entry ? dbStoreMorph.toEntryModel(entry as any) : null
      }

      return null
    },

    /**
     * Extracted article body, fetched once by the desktop and cached with the
     * entry. Remote-only: the desktop reaches the same content through its own
     * reading-mode command.
     */
    async ensureReadability(entryId: string): Promise<string | null> {
      if (!getRuntimeEnv().isRemote) return null
      const { data } = await jsonRequest<{ data: { content: string | null } }>(
        `/api/entries/${encodeURIComponent(entryId)}/readability`,
        { method: "POST" },
      )
      return data?.content ?? null
    },

    async updateReadStatus(payload: { entryIds: string[]; read: boolean }) {
      if (getRuntimeEnv().isRemote) {
        const response = await jsonRequest<EntryChangeResponse<{ ok: boolean }>>(
          "/api/entries/read",
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
        )
        return handleRemoteMutationResponse(response)
      }

      const ipc = getLocalWriteIpc()
      if (ipc) {
        await ipc.invoke("db.updateReadStatus", payload)
        return
      }

      await EntryService.patchMany({
        entry: { read: payload.read },
        entryIds: payload.entryIds,
      })
    },
  },

  subscriptions: {
    async list(
      view: number | undefined,
      local: RuntimeSubscriptionListResult,
    ): Promise<RuntimeSubscriptionListResult> {
      const ipc = getIpc()
      if (!getRuntimeEnv().isRemote && ipc) {
        const [rawSubscriptions, rawFeeds] = await Promise.all([
          ipc.invoke("db.getSubscriptions"),
          ipc.invoke("db.getFeeds"),
        ])
        const subscriptions = ((rawSubscriptions as any[]) || []).map((subscription) =>
          dbStoreMorph.toSubscriptionModel(subscription),
        )
        const filtered =
          view !== undefined
            ? subscriptions.filter((subscription) => subscription.view === view)
            : subscriptions
        const feedIds = new Set(filtered.map((subscription) => subscription.feedId).filter(Boolean))
        return {
          subscriptions: filtered,
          feeds: ((rawFeeds as Array<Partial<FeedModel> & { id: string }>) || []).filter((feed) =>
            feedIds.has(feed.id),
          ),
        }
      }

      if (!getRuntimeEnv().isRemote) {
        const subscriptions =
          view !== undefined
            ? local.subscriptions.filter((subscription) => subscription.view === view)
            : local.subscriptions
        const feedIds = new Set(
          subscriptions.map((subscription) => subscription.feedId).filter(Boolean),
        )
        return {
          subscriptions,
          feeds: local.feeds.filter((feed) => feedIds.has(feed.id)),
        }
      }

      const { data } = await jsonRequest<{ data: SubscriptionRecord[] }>("/api/subscriptions")
      const subscriptions = (data || []).map(transformSubscriptionFromApi)
      const filtered =
        view !== undefined
          ? subscriptions.filter((subscription) => subscription.view === view)
          : subscriptions
      const feeds = Array.from(
        new Set(filtered.map((subscription) => subscription.feedId).filter(Boolean)),
      ).map((id) => ({
        id: id!,
        title: filtered.find((subscription) => subscription.feedId === id)?.title || null,
        url: "",
      }))
      return { subscriptions: filtered, feeds }
    },

    async create(subscription: SubscriptionForm): Promise<any> {
      if (getRuntimeEnv().isRemote) {
        const response = await jsonRequest<EntryChangeResponse<{ data: unknown }>>(
          "/api/subscriptions",
          {
            method: "POST",
            body: JSON.stringify(subscription),
          },
        )
        return handleRemoteMutationResponse(response)
      }

      const ipc = getIpc()
      if (ipc) return ipc.invoke("db.addFeed", subscription)
      return parseFeedViaProxy(subscription)
    },

    async update(subscription: SubscriptionModel) {
      if (!getRuntimeEnv().isRemote && typeof window === "undefined") {
        await SubscriptionService.patch(storeDbMorph.toSubscriptionSchema(subscription))
        return
      }

      const subscriptionId = buildSubscriptionDbId(subscription)
      const payload = {
        title: subscription.title ?? null,
        category: subscription.category ?? null,
        view: subscription.view,
      }

      return this.updateById(subscriptionId, payload)
    },

    async updateById(
      subscriptionId: string,
      payload: { title?: string | null; category?: string | null; view?: number },
    ) {
      if (getRuntimeEnv().isRemote) {
        const response = await jsonRequest<EntryChangeResponse<{ data?: unknown }>>(
          `/api/subscriptions/${encodeURIComponent(subscriptionId)}`,
          {
            method: "PATCH",
            body: JSON.stringify(payload),
          },
        )
        return handleRemoteMutationResponse(response)
      }

      const ipc = getIpc()
      if (ipc) {
        await ipc.invoke("db.updateSubscription", subscriptionId, payload)
        return
      }

      throw new Error("Cannot update subscription without a full subscription model")
    },

    async deleteByTargets(payload: SubscriptionDeleteTargets) {
      if (getRuntimeEnv().isRemote) {
        const response = await jsonRequest<EntryChangeResponse<{ ok: boolean }>>(
          "/api/subscriptions",
          {
            method: "DELETE",
            body: JSON.stringify(payload),
          },
        )
        return handleRemoteMutationResponse(response)
      }

      const ipc = getLocalWriteIpc()
      if (ipc) {
        await ipc.invoke("db.deleteSubscriptionByTargets", payload)
        return
      }

      await SubscriptionService.deleteByTargets(payload)
    },

    async batchUpdate(payload: { feedIds: string[]; category?: string | null; view?: number }) {
      if (getRuntimeEnv().isRemote) {
        const response = await jsonRequest<EntryChangeResponse<{ ok: boolean }>>(
          "/api/subscriptions",
          {
            method: "PATCH",
            body: JSON.stringify(payload),
          },
        )
        return handleRemoteMutationResponse(response)
      }

      const ipc = getLocalWriteIpc()
      if (ipc) {
        await ipc.invoke("db.batchUpdateSubscriptions", payload)
        return
      }

      await SubscriptionService.patchMany({
        feedIds: payload.feedIds,
        data: {
          ...(payload.view !== undefined ? { view: payload.view } : {}),
          ...(payload.category !== undefined ? { category: payload.category } : {}),
        },
      })
    },
  },

  feeds: {
    async preview(input: {
      url: string
      feedId?: string
      allowPublicRsshub?: boolean
    }): Promise<any> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: any }>("/api/feeds/preview", {
          method: "POST",
          body: JSON.stringify(input),
        })
        return data
      }

      const ipc = getIpc()
      if (ipc) return ipc.invoke("db.previewFeed", input)
      return parseFeedViaProxy({
        url: input.url,
        feedId: input.feedId ?? null,
        view: FeedViewType.Articles,
        category: null,
        hideFromTimeline: false,
        isPrivate: false,
        listId: undefined,
        title: null,
      })
    },

    async refresh(feedId?: string) {
      if (getRuntimeEnv().isRemote) {
        const response = feedId
          ? await jsonRequest<EntryChangeResponse<{ data: unknown }>>(
              `/api/feeds/${encodeURIComponent(feedId)}/refresh`,
              { method: "POST" },
            )
          : await jsonRequest<EntryChangeResponse<{ data: unknown }>>("/api/feeds/refresh-all", {
              method: "POST",
            })
        return handleRemoteMutationResponse(response)
      }

      const ipc = getIpc()
      if (!ipc) return
      return feedId
        ? ipc.invoke("db.refreshFeed", feedId)
        : ipc.invoke("db.refreshLocalSubscribedFeeds")
    },
  },

  unread: {
    async list(): Promise<UnreadRecord[]> {
      const { data } = await jsonRequest<{ data: UnreadRecord[] }>("/api/unread")
      return data || []
    },
  },

  collections: {
    async list() {
      const { data } = await jsonRequest<{ data: CollectionRecord[] }>("/api/collections")
      return transformCollectionsFromApi(data || [])
    },

    async updateEntryStar(payload: { entryId: string; starred: boolean; view: number }) {
      if (getRuntimeEnv().isRemote) {
        const response = await jsonRequest<EntryChangeResponse<{ ok: boolean }>>(
          "/api/entries/star",
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
        )
        return handleRemoteMutationResponse(response)
      }

      const { collectionSyncService } = await import("../modules/collection/store")
      if (payload.starred) {
        await collectionSyncService.starEntry({
          entryId: payload.entryId,
          view: payload.view,
          invalidate: true,
        })
      } else {
        await collectionSyncService.unstarEntry({
          entryId: payload.entryId,
          invalidate: true,
        })
      }
    },
  },

  settings: {
    async get(): Promise<RemoteSettings> {
      const { data } = await jsonRequest<{ data: RemoteSettings }>("/api/settings")
      return data
    },

    async update(payload: RemoteSettingsUpdate): Promise<RemoteSettings> {
      const { data } = await jsonRequest<{ data: RemoteSettings }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify(payload),
      })
      return data
    },
  },

  rsshub: {
    async precheck(payload: { url: string; allowPublicFallback?: boolean }) {
      return jsonRequest("/api/rsshub/precheck", {
        method: "POST",
        body: JSON.stringify(payload),
      })
    },
  },

  importExport: {
    async exportData() {
      const { data } = await jsonRequest<{ data: unknown }>("/api/export")
      return data
    },

    async importData(payload: unknown) {
      const response = await jsonRequest<EntryChangeResponse<{ data: unknown }>>("/api/import", {
        method: "POST",
        body: typeof payload === "string" ? payload : JSON.stringify(payload),
      })
      return handleRemoteMutationResponse(response)
    },
  },

  opml: {
    async export(): Promise<string> {
      if (getRuntimeEnv().isRemote) {
        const response = await fetch("/api/opml")
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.text()
      }
      return (await getIpc()?.invoke("localReading.exportOpml")) as string
    },
    async preview(xml: string) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown[] }>("/api/opml/preview", {
          method: "POST",
          body: JSON.stringify({ xml }),
        })
        return data
      }
      return getIpc()?.invoke("localReading.previewOpml", xml)
    },
    async import(xml: string, selectedIndexes?: number[]) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>("/api/opml/import", {
          method: "POST",
          body: JSON.stringify({ xml, selectedIndexes }),
        })
        return data
      }
      return getIpc()?.invoke("localReading.importOpml", { xml, selectedIndexes })
    },
  },

  rules: {
    async list() {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown[] }>("/api/rules")
        return data
      }
      const ipc = getIpc()
      if (!ipc) return []
      return ipc.invoke("localReading.listRules")
    },
    async create(payload: unknown) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>("/api/rules", {
          method: "POST",
          body: JSON.stringify(payload),
        })
        return data
      }
      return getIpc()?.invoke("localReading.createRule", payload)
    },
    async update(id: string, payload: unknown) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>(
          `/api/rules/${encodeURIComponent(id)}`,
          {
            method: "PATCH",
            body: JSON.stringify(payload),
          },
        )
        return data
      }
      return getIpc()?.invoke("localReading.updateRule", id, payload)
    },
    async delete(id: string) {
      if (getRuntimeEnv().isRemote) {
        await jsonRequest(`/api/rules/${encodeURIComponent(id)}`, { method: "DELETE" })
        return
      }
      await getIpc()?.invoke("localReading.deleteRule", id)
    },
    async previewHistory(id: string) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>(
          `/api/rules/${encodeURIComponent(id)}/preview`,
          { method: "POST" },
        )
        return data
      }
      return getIpc()?.invoke("localReading.previewRuleHistory", id)
    },
    async executeHistory(token: string) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>("/api/rules/history/execute", {
          method: "POST",
          body: JSON.stringify({ token }),
        })
        return data
      }
      return getIpc()?.invoke("localReading.executeRuleHistory", token)
    },
  },

  annotations: {
    async list(entryId: string): Promise<any> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>(
          `/api/entries/${encodeURIComponent(entryId)}/annotations`,
        )
        return data
      }
      return getIpc()?.invoke("localReading.listAnnotations", entryId)
    },
    async createNote(entryId: string, content: string) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>("/api/notes", {
          method: "POST",
          body: JSON.stringify({ entryId, content }),
        })
        return data
      }
      return getIpc()?.invoke("localReading.createNote", { entryId, content })
    },
    async updateNote(id: string, content: string, expectedUpdatedAt: number) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>(
          `/api/notes/${encodeURIComponent(id)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ content, expectedUpdatedAt }),
          },
        )
        return data
      }
      return getIpc()?.invoke("localReading.updateNote", { id, content, expectedUpdatedAt })
    },
    async deleteNote(id: string) {
      if (getRuntimeEnv().isRemote) {
        await jsonRequest(`/api/notes/${encodeURIComponent(id)}`, { method: "DELETE" })
        return
      }
      await getIpc()?.invoke("localReading.deleteNote", id)
    },
    async createHighlight(payload: unknown) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>("/api/highlights", {
          method: "POST",
          body: JSON.stringify(payload),
        })
        return data
      }
      return getIpc()?.invoke("localReading.createHighlight", payload)
    },
    async deleteHighlight(id: string) {
      if (getRuntimeEnv().isRemote) {
        await jsonRequest(`/api/highlights/${encodeURIComponent(id)}`, { method: "DELETE" })
        return
      }
      await getIpc()?.invoke("localReading.deleteHighlight", id)
    },
    async relocate(entryId: string) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>(
          `/api/entries/${encodeURIComponent(entryId)}/highlights/relocate`,
          { method: "POST" },
        )
        return data
      }
      return getIpc()?.invoke("localReading.relocateHighlights", entryId)
    },
  },

  entryOrganization: {
    async tags(entryId: string) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown[] }>(
          `/api/entries/${encodeURIComponent(entryId)}/tags`,
        )
        return data
      }
      return getIpc()?.invoke("localReading.getEntryTags", entryId)
    },
    async updateTags(entryId: string, payload: { add?: string[]; remove?: string[] }) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown[] }>(
          `/api/entries/${encodeURIComponent(entryId)}/tags`,
          { method: "PATCH", body: JSON.stringify(payload) },
        )
        return data
      }
      return getIpc()?.invoke("localReading.setEntryTags", { entryId, ...payload })
    },
    async setHidden(entryId: string, hidden: boolean) {
      if (getRuntimeEnv().isRemote) {
        await jsonRequest(`/api/entries/${encodeURIComponent(entryId)}/hidden`, {
          method: "PATCH",
          body: JSON.stringify({ hidden }),
        })
        return
      }
      await getIpc()?.invoke("localReading.setEntryHidden", { entryId, hidden })
    },
  },

  clusters: {
    async rebuild(): Promise<{ processed: number; clustered: number } | undefined> {
      if (getRuntimeEnv().isRemote) return undefined
      return getIpc()?.invoke("localReading.rebuildClusters") as
        | Promise<{
            processed: number
            clustered: number
          }>
        | undefined
    },
    async setRepresentative(clusterId: string, entryId: string | null) {
      if (getRuntimeEnv().isRemote) {
        await jsonRequest(`/api/clusters/${encodeURIComponent(clusterId)}/representative`, {
          method: "PATCH",
          body: JSON.stringify({ entryId }),
        })
        return
      }
      await getIpc()?.invoke("localReading.setClusterRepresentative", { clusterId, entryId })
    },
    async splitMember(clusterId: string, entryId: string) {
      if (getRuntimeEnv().isRemote) {
        await jsonRequest(`/api/clusters/${encodeURIComponent(clusterId)}/split`, {
          method: "POST",
          body: JSON.stringify({ entryId }),
        })
        return
      }
      await getIpc()?.invoke("localReading.splitClusterMember", { clusterId, entryId })
    },
  },

  readingQueue: {
    async list(status: "pending" | "completed" = "pending", limit = 100) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown[] }>(
          `/api/reading-queue?status=${status}&limit=${limit}`,
        )
        return data
      }
      return getIpc()?.invoke("localReading.listReadingQueue", { status, limit })
    },
    async add(entryId: string) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>(
          `/api/reading-queue/${encodeURIComponent(entryId)}`,
          { method: "PUT" },
        )
        return data
      }
      return getIpc()?.invoke("localReading.addToReadingQueue", entryId)
    },
    async complete(entryId: string) {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>(
          `/api/reading-queue/${encodeURIComponent(entryId)}/complete`,
          { method: "POST" },
        )
        return data
      }
      return getIpc()?.invoke("localReading.completeReadingQueue", entryId)
    },
    async remove(entryId: string) {
      if (getRuntimeEnv().isRemote) {
        await jsonRequest(`/api/reading-queue/${encodeURIComponent(entryId)}`, { method: "DELETE" })
        return
      }
      await getIpc()?.invoke("localReading.removeFromReadingQueue", entryId)
    },
    async stats() {
      if (getRuntimeEnv().isRemote) {
        const { data } = await jsonRequest<{ data: unknown }>("/api/reading-queue/stats")
        return data
      }
      return getIpc()?.invoke("localReading.getReadingQueueStats")
    },
  },

  pdf: {
    async exportEntry(entryId: string): Promise<Blob> {
      const response = await fetch(`/api/entries/${encodeURIComponent(entryId)}/pdf`)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.blob()
    },
  },

  vocab: {
    async listDictionaryPacks(): Promise<RuntimeDictionaryPackStatus[]> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeDictionaryPackStatus[] }>(
          "/api/dictionary/packs",
        )
        return data ?? []
      }
      const ipc = getIpc()
      if (!ipc) return []
      return (await ipc.invoke("vocab.listDictionaryPacks")) as RuntimeDictionaryPackStatus[]
    },

    async getDictionaryPackStatus(lang: string): Promise<RuntimeDictionaryPackStatus | null> {
      if (getRuntimeEnv().isRemote) {
        const packs = await this.listDictionaryPacks()
        const normalized = lang.trim().toLowerCase()
        return packs.find((pack) => pack.lang.toLowerCase() === normalized) ?? null
      }
      const ipc = getIpc()
      if (!ipc) return null
      return (await ipc.invoke(
        "vocab.getDictionaryPackStatus",
        lang,
      )) as RuntimeDictionaryPackStatus
    },

    async downloadDictionaryPack(
      lang: string,
      options?: { urlOverride?: string; filterCore?: boolean },
    ): Promise<RuntimeDictionaryPackStatus> {
      if (getRuntimeEnv().isRemote) {
        const body =
          options?.filterCore !== undefined
            ? JSON.stringify({ filterCore: options.filterCore })
            : undefined
        const { data } = await apiJsonRequest<{ data: RuntimeDictionaryPackStatus }>(
          `/api/dictionary/packs/${encodeURIComponent(lang)}/download`,
          { method: "POST", ...(body ? { body } : {}) },
        )
        return data
      }
      return (await requireIpc().invoke(
        "vocab.downloadDictionaryPack",
        lang,
        options,
      )) as RuntimeDictionaryPackStatus
    },

    async importDictionaryPack(
      lang: string,
      filePath: string,
      options?: { filterCore?: boolean; version?: string },
    ): Promise<RuntimeDictionaryPackStatus> {
      if (getRuntimeEnv().isRemote) {
        throw new Error("Local dictionary file import is only available on Desktop")
      }
      return (await requireIpc().invoke(
        "vocab.importDictionaryPack",
        lang,
        filePath,
        options,
      )) as RuntimeDictionaryPackStatus
    },

    async pickAndImportDictionaryPack(
      lang = "en",
      options?: { filterCore?: boolean; version?: string },
    ): Promise<RuntimePickAndImportDictionaryPackResult> {
      if (getRuntimeEnv().isRemote) {
        throw new Error("Local dictionary file import is only available on Desktop")
      }
      return (await requireIpc().invoke(
        "vocab.pickAndImportDictionaryPack",
        lang,
        options,
      )) as RuntimePickAndImportDictionaryPackResult
    },

    async removeDictionaryPack(lang: string): Promise<boolean> {
      if (getRuntimeEnv().isRemote) {
        const res = await apiJsonRequest<{ ok: boolean; removed?: boolean }>(
          `/api/dictionary/packs/${encodeURIComponent(lang)}`,
          { method: "DELETE" },
        )
        return res.removed ?? Boolean(res.ok)
      }
      return (await requireIpc().invoke("vocab.removeDictionaryPack", lang)) as boolean
    },

    async lookupWord(term: string, lang?: string): Promise<RuntimeVocabLookupResult> {
      if (getRuntimeEnv().isRemote) {
        const params = new URLSearchParams({ term })
        if (lang) params.set("lang", lang)
        const { data } = await apiJsonRequest<{ data: RuntimeVocabLookupResult }>(
          `/api/dictionary/lookup?${params.toString()}`,
        )
        return data
      }
      return (await requireIpc().invoke("vocab.lookupWord", term, lang)) as RuntimeVocabLookupResult
    },

    async list(query?: RuntimeVocabListInput): Promise<RuntimeVocabListPageResult> {
      if (getRuntimeEnv().isRemote) {
        const params = new URLSearchParams()
        if (query?.lang) params.set("lang", query.lang)
        if (query?.status) params.set("status", query.status)
        if (query?.sourceType) params.set("sourceType", query.sourceType)
        if (query?.query) params.set("query", query.query)
        if (query?.limit !== undefined) params.set("limit", String(query.limit))
        if (query?.offset !== undefined) params.set("offset", String(query.offset))
        if (query?.cursor !== undefined && query.cursor !== null) {
          params.set("cursor", String(query.cursor))
        }
        if (query?.includeDeleted !== undefined) {
          params.set("includeDeleted", String(query.includeDeleted))
        }
        const qs = params.toString()
        const { data } = await apiJsonRequest<{ data: RuntimeVocabListPageResult }>(
          `/api/vocab${qs ? `?${qs}` : ""}`,
        )
        return data
      }
      const ipc = getIpc()
      if (!ipc) {
        return {
          items: [],
          total: 0,
          offset: query?.offset ?? 0,
          limit: query?.limit ?? 50,
          hasMore: false,
          nextCursor: null,
        }
      }
      return (await ipc.invoke("vocab.list", query)) as RuntimeVocabListPageResult
    },

    async get(id: string): Promise<VocabItemWithContexts | null> {
      if (getRuntimeEnv().isRemote) {
        const response = await fetch(`/api/vocab/${encodeURIComponent(id)}`)
        if (response.status === 404) return null
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const { data } = (await response.json()) as { data: VocabItemWithContexts | null }
        return data ?? null
      }
      const ipc = getIpc()
      if (!ipc) return null
      return (await ipc.invoke("vocab.get", id)) as VocabItemWithContexts | null
    },

    async saveWord(input: RuntimeSaveWordInput): Promise<RuntimeSaveWordResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeSaveWordResult }>("/api/vocab", {
          method: "POST",
          body: JSON.stringify(input),
        })
        return data
      }
      return (await requireIpc().invoke("vocab.saveWord", input)) as RuntimeSaveWordResult
    },

    async addContext(
      vocabId: string,
      context: RuntimeVocabContextInput,
    ): Promise<VocabContextWithEntry> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: VocabContextWithEntry }>(
          `/api/vocab/${encodeURIComponent(vocabId)}/contexts`,
          {
            method: "POST",
            body: JSON.stringify(context),
          },
        )
        return data
      }
      return (await requireIpc().invoke(
        "vocab.addContext",
        vocabId,
        context,
      )) as VocabContextWithEntry
    },

    async update(id: string, patch: RuntimeUpdateVocabInput): Promise<VocabItemWithContexts> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: VocabItemWithContexts }>(
          `/api/vocab/${encodeURIComponent(id)}`,
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        )
        return data
      }
      return (await requireIpc().invoke("vocab.update", id, patch)) as VocabItemWithContexts
    },

    async delete(id: string): Promise<boolean> {
      if (getRuntimeEnv().isRemote) {
        const res = await apiJsonRequest<{ ok: boolean; deleted?: boolean }>(
          `/api/vocab/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        )
        return res.deleted ?? Boolean(res.ok)
      }
      return (await requireIpc().invoke("vocab.delete", id)) as boolean
    },

    async listActiveForEcho(lang?: string): Promise<RuntimeVocabEchoItem[]> {
      if (getRuntimeEnv().isRemote) {
        const qs = lang ? `?lang=${encodeURIComponent(lang)}` : ""
        const { data } = await apiJsonRequest<{ data: RuntimeVocabEchoItem[] }>(
          `/api/vocab/echo${qs}`,
        )
        return data ?? []
      }
      const ipc = getIpc()
      if (!ipc) return []
      return (await ipc.invoke("vocab.listActiveForEcho", lang)) as RuntimeVocabEchoItem[]
    },

    async listDueForReview(query?: VocabDueQuery): Promise<RuntimeVocabDueReviewItem[]> {
      if (getRuntimeEnv().isRemote) {
        const params = new URLSearchParams()
        if (query?.lang) params.set("lang", query.lang)
        if (query?.limit !== undefined) params.set("limit", String(query.limit))
        if (query?.now !== undefined) params.set("now", String(query.now))
        if (query?.includeNew !== undefined) params.set("includeNew", String(query.includeNew))
        const qs = params.toString()
        const { data } = await apiJsonRequest<{ data: RuntimeVocabDueReviewItem[] }>(
          `/api/vocab/due${qs ? `?${qs}` : ""}`,
        )
        return data ?? []
      }
      const ipc = getIpc()
      if (!ipc) return []
      return (await ipc.invoke("vocab.listDueForReview", query)) as RuntimeVocabDueReviewItem[]
    },

    async review(
      id: string,
      rating: VocabReviewRating,
      options?: RuntimeReviewVocabOptions,
    ): Promise<RuntimeReviewVocabResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeReviewVocabResult }>(
          `/api/vocab/${encodeURIComponent(id)}/review`,
          {
            method: "POST",
            body: JSON.stringify({ rating, ...options }),
          },
        )
        return data
      }
      return (await requireIpc().invoke(
        "vocab.review",
        id,
        rating,
        options,
      )) as RuntimeReviewVocabResult
    },

    async explainInContext(
      input: RuntimeVocabExplainInContextInput,
    ): Promise<RuntimeVocabExplainInContextResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{
          data: AiContextExplanation & {
            explanation?: AiContextExplanation
            savedItem?: VocabItemWithContexts | null
          }
        }>("/api/vocab/ai-explain", {
          method: "POST",
          body: JSON.stringify(input),
        })
        const explanation: AiContextExplanation = data.explanation ?? {
          term: data.term,
          lang: data.lang,
          contextMeaning: data.contextMeaning,
          slangOrNuance: data.slangOrNuance ?? null,
          grammarNotes: data.grammarNotes ?? null,
          examples: data.examples,
          rawMarkdown: data.rawMarkdown,
        }
        return {
          explanation,
          savedItem: data.savedItem ?? null,
        }
      }
      return (await requireIpc().invoke(
        "vocab.explainInContext",
        input,
      )) as RuntimeVocabExplainInContextResult
    },

    async exportVocab(input: RuntimeExportVocabInput): Promise<RuntimeExportVocabResult> {
      if (getRuntimeEnv().isRemote) {
        const params = new URLSearchParams({ format: input.format })
        if (input.lang) params.set("lang", input.lang)
        if (input.status) params.set("status", input.status)
        if (input.sourceType) params.set("sourceType", input.sourceType)
        if (input.query) params.set("query", input.query)
        if (input.title) params.set("title", input.title)
        if (input.groupBy) params.set("groupBy", input.groupBy)
        if (input.includeHeader !== undefined) {
          params.set("includeHeader", String(input.includeHeader))
        }
        const { data } = await apiJsonRequest<{ data: RuntimeExportVocabResult }>(
          `/api/vocab/export?${params.toString()}`,
        )
        return data
      }
      return (await requireIpc().invoke("vocab.exportVocab", input)) as RuntimeExportVocabResult
    },
  },

  x: {
    async listAccounts(): Promise<RuntimeXAccountsListResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeXAccountsListResult }>(
          "/api/x/accounts",
        )
        return data
      }
      return (await requireIpc().invoke("x.listAccounts")) as RuntimeXAccountsListResult
    },

    async setPrimaryAccount(accountId: string): Promise<RuntimeXAccountsListResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeXAccountsListResult }>(
          "/api/x/accounts/primary",
          {
            method: "POST",
            body: JSON.stringify({ accountId }),
          },
        )
        return data
      }
      return (await requireIpc().invoke("x.setPrimaryAccount", {
        accountId,
      })) as RuntimeXAccountsListResult
    },

    async removeAccount(accountId: string): Promise<RuntimeXAccountsListResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ ok: true; data: RuntimeXAccountsListResult }>(
          `/api/x/accounts/${encodeURIComponent(accountId)}`,
          { method: "DELETE" },
        )
        return data
      }
      return (await requireIpc().invoke("x.removeAccount", {
        accountId,
      })) as RuntimeXAccountsListResult
    },

    async getAccountStatus(options?: {
      accountId?: string | null
    }): Promise<RuntimeXAccountStatus> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeXAccountStatus }>(
          `/api/x/status${xAccountQuery(options)}`,
        )
        return data
      }
      const ipc = getIpc()
      if (!ipc) return DEFAULT_DISCONNECTED_X_STATUS
      return (await ipc.invoke(
        "x.getAccountStatus",
        ...(options ? [options] : []),
      )) as RuntimeXAccountStatus
    },

    async openLoginWindow(options?: {
      accountId?: string | null
      clearExistingCookies?: boolean
    }): Promise<RuntimeXLoginWindowResult> {
      if (getRuntimeEnv().isRemote) {
        throw new Error("Interactive X login window is only available on Desktop")
      }
      return (await requireIpc().invoke(
        "x.openLoginWindow",
        ...(options ? [options] : []),
      )) as RuntimeXLoginWindowResult
    },

    async saveSession(input: RuntimeXSaveSessionInput): Promise<RuntimeXAccountStatus> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeXAccountStatus }>("/api/x/session", {
          method: "PUT",
          body: JSON.stringify(input),
        })
        return data
      }
      return (await requireIpc().invoke("x.saveSession", input)) as RuntimeXAccountStatus
    },

    async clearSession(options?: { accountId?: string | null }): Promise<RuntimeXAccountStatus> {
      if (getRuntimeEnv().isRemote) {
        const res = await apiJsonRequest<{ ok: boolean; data?: RuntimeXAccountStatus }>(
          `/api/x/session${xAccountQuery(options)}`,
          { method: "DELETE" },
        )
        return res.data ?? DEFAULT_DISCONNECTED_X_STATUS
      }
      return (await requireIpc().invoke(
        "x.clearSession",
        ...(options ? [options] : []),
      )) as RuntimeXAccountStatus
    },

    async listUserLists(options?: { accountId?: string | null }): Promise<RuntimeXListSummary[]> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeXListSummary[] }>(
          `/api/x/lists${xAccountQuery(options)}`,
        )
        return data ?? []
      }
      const ipc = getIpc()
      if (!ipc) return []
      return (await ipc.invoke(
        "x.listUserLists",
        ...(options ? [options] : []),
      )) as RuntimeXListSummary[]
    },

    async previewSource(
      input: string,
      options?: RuntimeXFetchSourceEntriesOptions,
    ): Promise<RuntimeXPreviewSourceResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeXPreviewSourceResult }>(
          "/api/feeds/preview",
          {
            method: "POST",
            body: JSON.stringify({ url: input }),
          },
        )
        return data
      }
      return (await requireIpc().invoke(
        "x.previewSource",
        input,
        options,
      )) as RuntimeXPreviewSourceResult
    },

    async getCachedReplies(
      entryId: string,
      options?: { orderBy?: RuntimeXReplyOrderBy },
    ): Promise<XReplyItem[]> {
      if (getRuntimeEnv().isRemote) {
        const qs = options?.orderBy ? `?orderBy=${encodeURIComponent(options.orderBy)}` : ""
        const { data } = await apiJsonRequest<{ data: XReplyItem[] }>(
          `/api/x/entries/${encodeURIComponent(entryId)}/replies${qs}`,
        )
        return data ?? []
      }
      const ipc = getIpc()
      if (!ipc) return []
      return (await ipc.invoke("x.getCachedReplies", entryId, options)) as XReplyItem[]
    },

    async fetchEntryReplies(
      entryId: string,
      options?: RuntimeXFetchEntryRepliesOptions,
    ): Promise<XReplyItem[]> {
      if (getRuntimeEnv().isRemote) {
        const body: Record<string, unknown> = {}
        if (options?.forceRefresh !== undefined) {
          body.force = options.forceRefresh
          body.forceRefresh = options.forceRefresh
        }
        if (options?.orderBy !== undefined) {
          body.orderBy = options.orderBy
        }
        const { data } = await apiJsonRequest<{ data: XReplyItem[] }>(
          `/api/x/entries/${encodeURIComponent(entryId)}/replies`,
          {
            method: "POST",
            ...(Object.keys(body).length > 0 ? { body: JSON.stringify(body) } : {}),
          },
        )
        return data ?? []
      }
      return (await requireIpc().invoke("x.fetchEntryReplies", entryId, options)) as XReplyItem[]
    },

    async fetchEntryArticle(
      entryId: string,
      options?: RuntimeXFetchEntryArticleOptions,
    ): Promise<RuntimeXArticleHydrateResult> {
      if (getRuntimeEnv().isRemote) {
        const body: Record<string, unknown> = {}
        if (options?.forceRefresh !== undefined) {
          body.forceRefresh = options.forceRefresh
        }
        if (options?.target !== undefined) {
          body.target = options.target
        }
        const { data } = await apiJsonRequest<{ data: RuntimeXArticleHydrateResult }>(
          `/api/x/entries/${encodeURIComponent(entryId)}/article`,
          {
            method: "POST",
            ...(Object.keys(body).length > 0 ? { body: JSON.stringify(body) } : {}),
          },
        )
        return data
      }
      return (await requireIpc().invoke(
        "x.fetchEntryArticle",
        entryId,
        options,
      )) as RuntimeXArticleHydrateResult
    },

    async unfollowUser(input: RuntimeXUnfollowUserInput): Promise<RuntimeXUnfollowResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeXUnfollowResult }>("/api/x/unfollow", {
          method: "POST",
          body: JSON.stringify(input),
        })
        return data
      }
      return (await requireIpc().invoke("x.unfollowUser", input)) as RuntimeXUnfollowResult
    },

    async blockUser(input: RuntimeXBlockUserInput): Promise<RuntimeXBlockResult> {
      if (getRuntimeEnv().isRemote) {
        const { data } = await apiJsonRequest<{ data: RuntimeXBlockResult }>("/api/x/block", {
          method: "POST",
          body: JSON.stringify(input),
        })
        return data
      }
      return (await requireIpc().invoke("x.blockUser", input)) as RuntimeXBlockResult
    },
  },

  events: {
    connect(): EventSource {
      return new EventSource("/events")
    },
  },
}
