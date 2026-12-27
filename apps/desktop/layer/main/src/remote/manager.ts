import { randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { isIP, type AddressInfo } from "node:net"

import { EntryAnnotationService } from "@suhui/database/services/entry-annotation"
import type {
  GenerateEntryTranslationInput,
  RetranslateEntryMatchesInput,
  SupportedActionLanguage,
  TranslationGlossaryInput,
} from "@suhui/shared"
import type { AnnotationLibraryCursor } from "@suhui/shared/annotations"
import { ACTION_LANGUAGE_KEYS } from "@suhui/shared/language"
import {
  createEntryChangeEventV1,
  type EntryChangeEventV1,
  type EntryChangeReason,
  type EntryChangeScope,
} from "@suhui/shared/entry-change"
import type { VocabReviewRating, VocabSourceFilter, VocabStatus } from "@suhui/shared/vocab"
import type { XReplyOrderBy } from "@suhui/database/services/x-reply"

import { agentApplicationService } from "~/application/agent/service"
import { annotationApplicationService } from "~/application/annotations/service"
import { dedupApplicationService } from "~/application/dedup/service"
import { AgentApplicationError, agentReadStatusMaxEntryIds } from "~/application/agent/types"
import { entryQueryService } from "~/application/entry/query-service"
import {
  type EntryListQuery,
  EntryQueryError,
  type EntrySummaryPage,
  normalizeEntryListLimit,
} from "~/application/entry/query-types"
import type {
  AgentEntriesListOptions,
  AgentEntriesListResult,
  AgentEntryDetail,
  AgentFeedsListResult,
  AgentReadStatusResult,
} from "~/application/agent/types"
import { collectionApplicationService } from "~/application/collection/service"
import { discoverApplicationService } from "~/application/discover/service"
import { feedHistoryService } from "~/application/feed/history-service"
import { feedRepairService } from "~/application/feed/repair-service"
import { feedApplicationService } from "~/application/feed/service"
import { importExportApplicationService } from "~/application/import-export/service"
import { opmlApplicationService } from "~/application/opml/service"
import { pdfApplicationService } from "~/application/pdf/service"
import type { EntryPdfInput } from "~/application/pdf/service"
import { rsshubApplicationService } from "~/application/rsshub/service"
import type { RemoteSettings, RemoteSettingsUpdate } from "~/application/settings/service"
import { settingsApplicationService } from "~/application/settings/service"
import { subscriptionApplicationService } from "~/application/subscription/service"
import { readingQueueApplicationService } from "~/application/reading-queue/service"
import { ruleApplicationService } from "~/application/rules/service"
import {
  SearchQueryError,
  searchApplicationService,
  type SearchScope,
} from "~/application/search/service"
import {
  RemoteSyncError,
  remoteSyncApplicationService,
} from "~/application/sync/remote-sync-service"
import { hubAddress, replicaCoordinator } from "~/application/sync/replica-coordinator"
import { activeRole } from "~/application/sync/replica-config"
import {
  replicaPushApplier,
  ReplicaRequestError,
  type PushBatch,
} from "~/application/sync/replica-push-applier"
import { syncJournal } from "~/application/sync/sync-journal"
import type { entryTranslationApplicationService } from "~/application/translation/service"
import {
  VocabAiExplainConfigError,
  VocabAiExplainInputError,
  VocabAiExplainResponseError,
} from "~/application/vocab/ai-explain"
import {
  vocabApplicationService,
  type ExportVocabInput,
  type SaveWordInput,
  type UpdateVocabInput,
  type VocabContextInput,
  type VocabExplainInContextInput,
  type VocabExportFormat,
} from "~/application/vocab/service"
import type { XAccountsListResult, XSaveSessionInput } from "~/application/x/service"
import { xApplicationService } from "~/application/x/service"
import { redactXSecrets } from "~/application/x/session"
import { XClientError } from "~/application/x/types"
import { normalizeXAccountId } from "~/application/x/url"
import { broadcastLocalFeedRefreshCompleted } from "~/manager/local-feed-refresh-events"
import { DBManager } from "~/manager/db"
import { getMainRuntime, hasMainRuntime } from "~/runtime/registry"

import { RemoteAuthError, remoteAuthService } from "./auth"
import {
  resolveAdvertisedEndpoints,
  resolveLanAdvertiseUrl,
  startBonjourAdvertiser,
} from "./bonjour"
import { getRemoteClientAsset, getRemoteClientHtml, isRemotePwaAssetPath } from "./client"
import { REMOTE_SERVER_DEFAULT_HOST, REMOTE_SERVER_DEFAULT_PORT } from "./config"
import { renderQrSvg } from "./qr"
import { getRemoteShellHtml, getRemoteShellScript } from "./shell"

type SubscriptionRecord = Awaited<
  ReturnType<typeof subscriptionApplicationService.listSubscriptions>
>[number]
type CollectionRecord = Awaited<
  ReturnType<typeof collectionApplicationService.listCollections>
>[number]
type BootstrapFeed = {
  id: string
  title: string | null
  url: string
}
type RemoteBootstrapPayload = {
  subscriptions: SubscriptionRecord[]
  feeds: BootstrapFeed[]
  unread: Array<{ id: string; count: number }>
  collections: CollectionRecord[]
  settings: RemoteSettings
  capabilities: unknown
}

type EntryRecord = any
type RemoteTranslationInput = GenerateEntryTranslationInput & { batchKey?: string }

type RemoteServerDependencies = {
  searchEntries: typeof searchApplicationService.searchEntries
  listAnnotationLibrary: typeof annotationApplicationService.listLibrary
  loadFeedHistory: typeof feedHistoryService.loadMore
  getTranslationConfig: () => Promise<
    ReturnType<typeof entryTranslationApplicationService.getConfig>
  >
  setTranslationConfig: typeof entryTranslationApplicationService.setConfig
  testTranslationConfig: typeof entryTranslationApplicationService.testConfig
  translateSelection: typeof entryTranslationApplicationService.translateText
  getPersistedTranslation: typeof entryTranslationApplicationService.getPersistedTranslation
  generateTranslation: (
    input: RemoteTranslationInput,
    onProgress: Parameters<typeof entryTranslationApplicationService.generate>[1],
  ) => ReturnType<typeof entryTranslationApplicationService.generate>
  getTranslationGlossary: () =>
    | Promise<ReturnType<typeof entryTranslationApplicationService.getGlossary>>
    | ReturnType<typeof entryTranslationApplicationService.getGlossary>
  upsertTranslationGlossaryEntry: (
    payload: TranslationGlossaryInput,
  ) =>
    | Promise<ReturnType<typeof entryTranslationApplicationService.upsertGlossaryEntry>>
    | ReturnType<typeof entryTranslationApplicationService.upsertGlossaryEntry>
  deleteTranslationGlossaryEntry: (
    id: string,
  ) =>
    | Promise<ReturnType<typeof entryTranslationApplicationService.deleteGlossaryEntry>>
    | ReturnType<typeof entryTranslationApplicationService.deleteGlossaryEntry>
  resetTranslationGlossaryPresets: () =>
    | Promise<ReturnType<typeof entryTranslationApplicationService.resetBuiltInGlossary>>
    | ReturnType<typeof entryTranslationApplicationService.resetBuiltInGlossary>
  retranslateEntryMatches: (
    input: RetranslateEntryMatchesInput,
    onProgress: Parameters<typeof entryTranslationApplicationService.retranslateMatches>[1],
  ) => ReturnType<typeof entryTranslationApplicationService.retranslateMatches>
  getSyncDelta: typeof remoteSyncApplicationService.getDelta
  getSyncReadStates: typeof remoteSyncApplicationService.getReadStates
  getSyncBatchContent: typeof remoteSyncApplicationService.getBatchContent
  getBootstrap: () => Promise<RemoteBootstrapPayload>
  getCapabilities: () => Promise<unknown> | unknown
  getSettings: () => Promise<RemoteSettings> | RemoteSettings
  updateSettings: (payload: RemoteSettingsUpdate) => Promise<RemoteSettings> | RemoteSettings
  getSubscriptions: () => Promise<SubscriptionRecord[]>
  listEntries: (query: EntryListQuery) => Promise<EntrySummaryPage>
  getEntry: (entryId: string) => Promise<EntryRecord | null>
  ensureEntryReadability: (entryId: string) => Promise<string | null>
  getAgentEntries: (options?: AgentEntriesListOptions) => Promise<AgentEntriesListResult>
  getAgentEntry: (entryId: string) => Promise<AgentEntryDetail | null>
  getAgentFeeds: () => Promise<AgentFeedsListResult>
  updateAgentReadStatus: (payload: {
    entryIds: string[]
    read: boolean
  }) => Promise<AgentReadStatusResult>
  getCollections: () => Promise<unknown[]>
  getUnreadCounts: () => Promise<Array<{ id: string; count: number }>>
  previewFeed: (payload: {
    url: string
    feedId?: string
    allowPublicRsshub?: boolean
  }) => Promise<unknown>
  createSubscription: (payload: {
    url: string
    view: number
    category?: string
    title?: string
  }) => Promise<unknown>
  deleteSubscription: (subscriptionId: string) => Promise<void>
  deleteSubscriptionsByTargets: (payload: {
    ids?: string[]
    feedIds?: string[]
    listIds?: string[]
    inboxIds?: string[]
  }) => Promise<void>
  updateSubscription: (
    subscriptionId: string,
    payload: { title?: string | null; category?: string | null; view?: number },
  ) => Promise<unknown>
  batchUpdateSubscriptions: (payload: {
    feedIds: string[]
    category?: string | null
    view?: number
  }) => Promise<void>
  updateReadStatus: (payload: { entryIds: string[]; read: boolean }) => Promise<string[] | void>
  updateEntryStar: (payload: { entryId: string; starred: boolean; view: number }) => Promise<void>
  refreshFeed: (feedId: string) => Promise<unknown>
  refreshAllFeeds: () => Promise<unknown>
  getRsshubConfig: () => Promise<unknown> | unknown
  setRsshubConfig: (payload: { customUrl?: string }) => Promise<unknown> | unknown
  precheckRsshub: (payload: { url: string; allowPublicFallback?: boolean }) => Promise<unknown>
  discover: (path: string, payload: Record<string, unknown>) => Promise<unknown>
  exportData: () => Promise<unknown>
  importData: (payload: unknown) => Promise<unknown>
  exportOpml: () => Promise<string>
  previewOpml: (xml: string) => Promise<unknown>
  importOpml: (xml: string, selectedIndexes?: number[]) => Promise<unknown>
  listRules: () => Promise<unknown>
  createRule: (payload: any) => Promise<unknown>
  updateRule: (id: string, payload: any) => Promise<unknown>
  deleteRule: (id: string) => Promise<unknown>
  previewRuleHistory: (id: string) => Promise<unknown>
  executeRuleHistory: (token: string) => Promise<unknown>
  getEntryTags: (entryId: string) => Promise<unknown>
  updateEntryTags: (payload: {
    entryId: string
    add?: string[]
    remove?: string[]
  }) => Promise<unknown>
  setEntryHidden: (payload: { entryId: string; hidden: boolean }) => Promise<unknown>
  setClusterRepresentative: (payload: {
    clusterId: string
    entryId: string | null
  }) => Promise<unknown>
  splitClusterMember: (payload: { clusterId: string; entryId: string }) => Promise<unknown>
  listAnnotations: (entryId: string) => Promise<unknown>
  createNote: (payload: {
    entryId: string
    content: string
    id?: string
  }) => Promise<{ entryId: string }>
  updateNote: (payload: {
    id: string
    content: string
    expectedUpdatedAt: number
  }) => Promise<{ entryId: string }>
  deleteNote: (id: string) => Promise<string | void>
  createHighlight: (
    payload: Parameters<typeof annotationApplicationService.createHighlight>[0],
  ) => Promise<{ entryId: string }>
  deleteHighlight: (id: string) => Promise<string | void>
  relocateHighlights: (entryId: string) => Promise<unknown>
  listReadingQueue: (status: "pending" | "completed", limit?: number) => Promise<unknown>
  addToReadingQueue: (entryId: string) => Promise<unknown>
  completeReadingQueue: (entryId: string) => Promise<unknown>
  removeFromReadingQueue: (entryId: string) => Promise<unknown>
  getReadingQueueStats: () => Promise<unknown>
  renderEntryPdf: (payload: EntryPdfInput) => Promise<Buffer>
  listDictionaryPacks: () =>
    | Promise<ReturnType<typeof vocabApplicationService.listDictionaryPacks>>
    | ReturnType<typeof vocabApplicationService.listDictionaryPacks>
  downloadDictionaryPack: (
    lang: string,
    options?: { filterCore?: boolean },
  ) => ReturnType<typeof vocabApplicationService.downloadDictionaryPack>
  removeDictionaryPack: (lang: string) => Promise<boolean> | boolean
  lookupDictionaryWord: typeof vocabApplicationService.lookupWord
  listVocab: typeof vocabApplicationService.list
  getVocab: typeof vocabApplicationService.get
  saveVocabWord: typeof vocabApplicationService.saveWord
  addVocabContext: typeof vocabApplicationService.addContext
  updateVocab: typeof vocabApplicationService.update
  deleteVocab: typeof vocabApplicationService.delete
  listActiveVocabForEcho: typeof vocabApplicationService.listActiveForEcho
  listDueVocab: typeof vocabApplicationService.listDueForReview
  reviewVocab: typeof vocabApplicationService.review
  explainVocabInContext: typeof vocabApplicationService.explainInContext
  exportVocab: typeof vocabApplicationService.exportVocab
  listXAccounts: () => XAccountsListResult | Promise<XAccountsListResult>
  setPrimaryXAccount: (accountId: string) => XAccountsListResult | Promise<XAccountsListResult>
  removeXAccount: (accountId: string) => XAccountsListResult | Promise<XAccountsListResult>
  getXStatus: (
    accountId?: string | null,
  ) =>
    | Promise<ReturnType<typeof xApplicationService.getAccountStatus>>
    | ReturnType<typeof xApplicationService.getAccountStatus>
  saveXSession: typeof xApplicationService.saveSession
  clearXSession: (
    accountId?: string | null,
  ) =>
    | Promise<ReturnType<typeof xApplicationService.clearSession>>
    | ReturnType<typeof xApplicationService.clearSession>
  listXLists: typeof xApplicationService.listUserLists
  getXCachedReplies: typeof xApplicationService.getCachedReplies
  fetchXEntryReplies: typeof xApplicationService.fetchEntryReplies
  fetchXEntryArticle: typeof xApplicationService.fetchEntryArticle
  unfollowXUser: typeof xApplicationService.unfollowUser
  blockXUser: typeof xApplicationService.blockUser
  getRemoteIndexHtml: () => Promise<string | null>
  getRemoteAsset: (
    pathname: string,
  ) => Promise<{ content: Buffer | string; contentType: string } | null>
}

type StartOptions = Partial<{
  host: string
  port: number
}> &
  Partial<RemoteServerDependencies>

type RunningServerStatus = {
  running: true
  host: string
  port: number
  baseUrl: string
}

type StoppedServerStatus = {
  running: false
  host: string | null
  port: number | null
  baseUrl: null
}

type RemoteServerStatus = RunningServerStatus | StoppedServerStatus

type StartResult = RunningServerStatus
type RemoteEventName =
  | "replica.changed"
  | "settings.updated"
  | "ready"
  | "ping"
  | "entries.updated"
  | "subscriptions.updated"
  | "translation.progress"
  | "annotations.updated"
  | "reading-queue.updated"
  | "vocab.updated"
type RemoteEventPayload = Record<string, unknown>
type RemoteMutationEventName = Extract<RemoteEventName, "entries.updated" | "subscriptions.updated">

type RemoteMutationChange = {
  reason: EntryChangeReason
  scope: EntryChangeScope
  feedIds: string[]
  entryIds?: string[]
  refreshed?: number
  failed?: number
  feedId?: string
}

const extractBootstrapFeeds = (subscriptions: SubscriptionRecord[]): BootstrapFeed[] => {
  const feeds = new Map<string, BootstrapFeed>()
  for (const subscription of subscriptions) {
    if (subscription.type !== "feed" || !subscription.feedId || feeds.has(subscription.feedId)) {
      continue
    }
    feeds.set(subscription.feedId, {
      id: subscription.feedId,
      title: subscription.title ?? null,
      url: "",
    })
  }
  return Array.from(feeds.values())
}

const completeRemoteMutation = async <T>({
  operation,
  buildChange,
  event,
  broadcast,
}: {
  operation: () => Promise<T>
  buildChange: (result: T) => RemoteMutationChange
  event: RemoteMutationEventName
  broadcast: (event: RemoteMutationEventName, changeSet: EntryChangeEventV1) => void
}) => {
  const batchId = randomUUID()
  const result = await operation()
  const changeSet = createEntryChangeEventV1({
    batchId,
    source: "remote",
    completedAt: Date.now(),
    ...buildChange(result),
  })
  if (changeSet.reason !== "refresh" || changeSet.feedIds.length > 0) {
    broadcast(event, changeSet)
    if (hasMainRuntime()) {
      getMainRuntime().broadcastFeedRefresh(changeSet)
    }
  }
  return { result, batchId, changeSet }
}

const getRefreshAllChange = (input: unknown): RemoteMutationChange => {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  const rawResults = Array.isArray(value.results) ? value.results : []
  const feedIds: string[] = []
  const seen = new Set<string>()
  for (const rawResult of rawResults) {
    if (!rawResult || typeof rawResult !== "object") continue
    const result = rawResult as Record<string, unknown>
    if (result.ok !== true || typeof result.feedId !== "string") continue
    const feedId = result.feedId.trim()
    if (!feedId || seen.has(feedId)) continue
    seen.add(feedId)
    feedIds.push(feedId)
  }

  const successCount = Number.isInteger(value.successCount)
    ? (value.successCount as number)
    : feedIds.length
  const failCount = Number.isInteger(value.failCount) ? (value.failCount as number) : 0
  return {
    reason: "refresh",
    scope: "feeds",
    feedIds,
    refreshed: Math.max(successCount, 0),
    failed: Math.max(failCount, 0),
  }
}

const json = (response: ServerResponse, statusCode: number, payload: unknown) => {
  response.statusCode = statusCode
  response.setHeader("Content-Type", "application/json; charset=utf-8")
  response.end(JSON.stringify(payload))
}

const requireRemoteAuth = (response: ServerResponse) => {
  response.setHeader("WWW-Authenticate", "Bearer")
  json(response, 401, { error: "REMOTE_AUTH_REQUIRED" })
}

const parseOptionalInteger = (value: string | null) =>
  value === null ? undefined : /^-?\d+$/.test(value) ? Number(value) : NaN

const jsonEntryList = (response: ServerResponse, payload: unknown) => {
  const serialized = JSON.stringify(payload)
  console.info(
    "[PerformanceMetric]",
    JSON.stringify({
      metric: "entry_list_payload_bytes",
      value: Buffer.byteLength(serialized),
    }),
  )
  response.statusCode = 200
  response.setHeader("Content-Type", "application/json; charset=utf-8")
  response.end(serialized)
}

const text = (
  response: ServerResponse,
  statusCode: number,
  payload: string | Buffer,
  contentType: string,
) => {
  response.statusCode = statusCode
  response.setHeader("Content-Type", contentType)
  response.end(payload)
}

const binary = (
  response: ServerResponse,
  statusCode: number,
  payload: Buffer,
  contentType: string,
  headers?: Record<string, string>,
) => {
  response.statusCode = statusCode
  response.setHeader("Content-Type", contentType)
  response.setHeader("Content-Length", payload.byteLength)
  for (const [key, value] of Object.entries(headers ?? {})) {
    response.setHeader(key, value)
  }
  response.end(payload)
}

const getBaseUrl = (host: string, port: number) =>
  `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`
const annotationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const readJsonBody = async <T>(
  request: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
  emptyBody?: T,
): Promise<T> => {
  const chunks: Buffer[] = []
  let receivedBytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    receivedBytes += buffer.byteLength
    if (receivedBytes > maxBytes) {
      throw new AgentApplicationError(
        "SUHUI_REQUEST_TOO_LARGE",
        "request body exceeds the size limit",
        413,
      )
    }
    chunks.push(buffer)
  }

  const raw = Buffer.concat(chunks).toString("utf8")
  if (!raw && emptyBody !== undefined) return emptyBody
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new AgentApplicationError("SUHUI_INVALID_JSON", "request body must be valid JSON", 400)
  }
}

const parseOptionalBoolean = (name: string, value: string | null) => {
  if (value === null) return undefined
  const normalized = value.toLowerCase()
  if (normalized === "true" || normalized === "1") return true
  if (normalized === "false" || normalized === "0") return false
  throw new AgentApplicationError(
    "SUHUI_INVALID_READ_FILTER",
    `${name} must be true, false, 1, or 0`,
    400,
  )
}

const parseEntryBoolean = (
  name: string,
  value: string | null,
  code: "SUHUI_INVALID_ENTRY_SCOPE" | "SUHUI_INVALID_READ_FILTER",
) => {
  if (value === null) return undefined
  const normalized = value.toLowerCase()
  if (normalized === "true" || normalized === "1") return true
  if (normalized === "false" || normalized === "0") return false
  throw new EntryQueryError(code, `${name} must be true, false, 1, or 0`)
}

const parseEntryView = (value: string | null) => {
  if (value === null) return undefined
  const view = Number(value)
  if (!Number.isInteger(view)) {
    throw new EntryQueryError("SUHUI_INVALID_ENTRY_SCOPE", "view must be an integer")
  }
  return view
}

export const parseRemoteEntryListQuery = (searchParams: URLSearchParams): EntryListQuery => {
  const hasFeeds = searchParams.has("feedId")
  const hasList = searchParams.has("listId")
  const hasInbox = searchParams.has("inboxId")
  const isCollection = parseEntryBoolean(
    "isCollection",
    searchParams.get("isCollection"),
    "SUHUI_INVALID_ENTRY_SCOPE",
  )
  const explicitScopeCount = [hasFeeds, hasList, hasInbox, isCollection === true].filter(
    Boolean,
  ).length
  if (explicitScopeCount > 1) {
    throw new EntryQueryError(
      "SUHUI_INVALID_ENTRY_SCOPE",
      "feedId, listId, inboxId, and isCollection are mutually exclusive",
    )
  }

  const excludePrivate = parseEntryBoolean(
    "excludePrivate",
    searchParams.get("excludePrivate"),
    "SUHUI_INVALID_ENTRY_SCOPE",
  )
  if (explicitScopeCount > 0 && searchParams.has("excludePrivate")) {
    throw new EntryQueryError(
      "SUHUI_INVALID_ENTRY_SCOPE",
      "excludePrivate is only valid for timeline queries",
    )
  }

  const view = parseEntryView(searchParams.get("view"))
  const scope: EntryListQuery["scope"] = hasFeeds
    ? { kind: "feeds", feedIds: searchParams.getAll("feedId") }
    : hasList
      ? { kind: "list", listId: searchParams.get("listId") ?? "" }
      : hasInbox
        ? { kind: "inbox", inboxId: searchParams.get("inboxId") ?? "" }
        : isCollection === true
          ? { kind: "collection", ...(view === undefined ? {} : { view }) }
          : {
              kind: "timeline",
              ...(view === undefined ? {} : { view }),
              ...(excludePrivate === undefined ? {} : { excludePrivate }),
            }

  const read = parseEntryBoolean("read", searchParams.get("read"), "SUHUI_INVALID_READ_FILTER")
  const unreadOnly = parseEntryBoolean(
    "unreadOnly",
    searchParams.get("unreadOnly"),
    "SUHUI_INVALID_READ_FILTER",
  )
  const includeHidden = parseEntryBoolean(
    "includeHidden",
    searchParams.get("includeHidden"),
    "SUHUI_INVALID_ENTRY_SCOPE",
  )
  const deduplicate = parseEntryBoolean(
    "deduplicate",
    searchParams.get("deduplicate"),
    "SUHUI_INVALID_ENTRY_SCOPE",
  )
  if (unreadOnly === true && read === true) {
    throw new EntryQueryError(
      "SUHUI_INVALID_READ_FILTER",
      "unreadOnly=true conflicts with read=true",
    )
  }

  const limitValue = searchParams.get("limit")
  const limit = limitValue === null ? undefined : normalizeEntryListLimit(Number(limitValue))
  const cursorValue = searchParams.get("cursor")
  if (cursorValue !== null && !cursorValue) {
    throw new EntryQueryError("SUHUI_INVALID_CURSOR", "cursor must be a non-empty string")
  }

  return {
    scope,
    ...(unreadOnly === true ? { read: false } : read === undefined ? {} : { read }),
    ...(limit === undefined ? {} : { limit }),
    ...(cursorValue === null ? {} : { cursor: cursorValue }),
    ...(includeHidden === undefined ? {} : { includeHidden }),
    ...(deduplicate === undefined ? {} : { deduplicate }),
  }
}

const parseAgentEntriesOptions = (url: URL): AgentEntriesListOptions => {
  const feedId = url.searchParams.get("feedId") || undefined
  const read = parseOptionalBoolean("read", url.searchParams.get("read"))
  const limitValue = url.searchParams.get("limit")
  const cursor = url.searchParams.get("cursor") || undefined
  const withSummary = ["1", "true"].includes(
    (url.searchParams.get("withSummary") || "").toLowerCase(),
  )

  return {
    ...(feedId ? { feedId } : {}),
    ...(typeof read === "boolean" ? { read } : {}),
    ...(limitValue ? { limit: Number(limitValue) } : {}),
    ...(cursor ? { cursor } : {}),
    ...(withSummary ? { withSummary } : {}),
  }
}

const validateAgentReadStatusPayload = (
  payload: unknown,
): { entryIds: string[]; read: boolean } => {
  const value = payload as { entryIds?: unknown; read?: unknown } | null

  if (typeof value?.read !== "boolean") {
    throw new AgentApplicationError("SUHUI_INVALID_READ_STATUS", "read must be true or false", 400)
  }

  if (
    !Array.isArray(value.entryIds) ||
    value.entryIds.length === 0 ||
    value.entryIds.some((entryId) => typeof entryId !== "string")
  ) {
    throw new AgentApplicationError(
      "SUHUI_INVALID_ENTRY_IDS",
      "entryIds must be a non-empty string array",
      400,
    )
  }

  if (value.entryIds.length > agentReadStatusMaxEntryIds) {
    throw new AgentApplicationError(
      "SUHUI_INVALID_ENTRY_IDS",
      `entryIds must include at most ${agentReadStatusMaxEntryIds} ids`,
      400,
    )
  }

  return {
    entryIds: value.entryIds,
    read: value.read,
  }
}

const writeAgentError = (response: ServerResponse, error: unknown) => {
  if (error instanceof AgentApplicationError) {
    json(response, error.statusCode, {
      error: {
        code: error.code,
        message: error.message,
      },
    })
    return
  }

  console.error("[RemoteServerManager] agent api failed", error)
  json(response, 500, {
    error: {
      code: "SUHUI_AGENT_INTERNAL_ERROR",
      message: "Agent API failed",
    },
  })
}

const writeEntryQueryError = (response: ServerResponse, error: unknown) => {
  if (error instanceof EntryQueryError) {
    json(response, error.statusCode, {
      error: {
        code: error.code,
        message: error.message,
      },
    })
    return
  }

  console.error("[RemoteServerManager] entry query failed")
  json(response, 500, {
    error: {
      code: "SUHUI_ENTRY_QUERY_INTERNAL_ERROR",
      message: "Entry query failed",
    },
  })
}

const toEntryPdfInput = (entry: EntryRecord): EntryPdfInput => {
  const contentHtml = entry.readabilityContent || entry.content || entry.description || ""
  const publishedAt = entry.publishedAt ? new Date(entry.publishedAt).toLocaleString() : undefined

  return {
    title: entry.title ?? undefined,
    contentHtml,
    author: entry.author ?? undefined,
    publishedAt,
    url: entry.url ?? undefined,
  }
}

const writeSseEvent = (
  response: ServerResponse<IncomingMessage>,
  event: RemoteEventName,
  payload: RemoteEventPayload,
) => {
  response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
}

export const isLoopbackPeer = (address: string | undefined) =>
  address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1"

// Headers a reverse proxy adds when it forwards a request on someone's behalf.
const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
] as const

/**
 * Whether the request really came from this machine's own client.
 *
 * The peer address alone stops being enough once a TLS terminator such as
 * Tailscale Serve or Caddy runs on the same host: it dials the server over
 * loopback, so every request it forwards would otherwise inherit the desktop's
 * privileges and hand notes, highlights and rules to anyone who reaches the
 * proxy.
 *
 * Any forwarding header therefore disqualifies a request. The desktop renderer
 * sends none of them, so this only ever fails closed.
 */
export const isLocalPeerRequest = (request: IncomingMessage) =>
  isLoopbackPeer(request.socket.remoteAddress) &&
  !FORWARDING_HEADERS.some((header) => request.headers[header] !== undefined)

const isLocalBrowserSafeRequest = (request: IncomingMessage) =>
  isLocalPeerRequest(request) &&
  /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? "")

const hasSafeOrigin = (request: IncomingMessage) => {
  const { origin, host } = request.headers
  if (request.method === "GET" || request.method === "HEAD" || origin === undefined) return true
  return URL.canParse(origin) && new URL(origin).host.toLowerCase() === (host ?? "").toLowerCase()
}

const canUseTranslation = (request: IncomingMessage) => {
  if (remoteAuthService.isAuthEnabled()) return remoteAuthService.authenticateRequest(request).ok
  return isLocalBrowserSafeRequest(request) && hasSafeOrigin(request)
}

export const isPrivateLanPeer = (address: string | undefined): boolean => {
  let ip = address?.trim().toLowerCase()
  if (!ip) return false
  if (ip.includes(":")) ip = ip.replace(/%[a-z0-9_.~-]+$/, "")
  if (ip.includes("%")) return false
  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) ip = ip.slice(7)

  const version = isIP(ip)
  if (version === 4) {
    const octets = ip.split(".")
    const first = Number(octets[0])
    const second = Number(octets[1])
    return (
      first === 127 ||
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254)
    )
  }
  return (
    version === 6 &&
    (ip === "::1" ||
      ip === "0:0:0:0:0:0:0:1" ||
      /^fe[89ab][0-9a-f]:/.test(ip) ||
      /^f[cd][0-9a-f]{2}:/.test(ip))
  )
}

const MDNS_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.local$/i

const isPrivateLanHost = (host: string): boolean => {
  const ipv6 = /^\[([a-f0-9:.]+(?:%[a-z0-9_.~-]+)?)\](?::\d+)?$/i.exec(host)?.[1]
  if (ipv6) return ipv6.includes(":") && isPrivateLanPeer(ipv6)
  const hostname = /^([a-z0-9.-]+)(?::\d+)?$/i.exec(host)?.[1]
  if (!hostname) return false
  return (
    hostname.toLowerCase() === "localhost" ||
    MDNS_HOSTNAME.test(hostname) ||
    isPrivateLanPeer(hostname)
  )
}

export const isDirectPrivateLanRequest = (request: IncomingMessage): boolean =>
  isPrivateLanPeer(request.socket.remoteAddress) &&
  !FORWARDING_HEADERS.some((header) => request.headers[header] !== undefined) &&
  isPrivateLanHost(request.headers.host ?? "") &&
  hasSafeOrigin(request)

const canUseDirectLanAccess = (request: IncomingMessage): boolean => {
  if (remoteAuthService.isAuthEnabled()) return remoteAuthService.authenticateRequest(request).ok
  return isDirectPrivateLanRequest(request)
}

export const isPrivateLocalReadingRoute = (pathname: string) =>
  pathname === "/api/rules" ||
  pathname.startsWith("/api/rules/") ||
  pathname === "/api/notes" ||
  pathname.startsWith("/api/notes/") ||
  pathname === "/api/highlights" ||
  pathname.startsWith("/api/highlights/") ||
  pathname === "/api/reading-queue" ||
  pathname.startsWith("/api/reading-queue/") ||
  pathname === "/api/vocab" ||
  pathname.startsWith("/api/vocab/") ||
  pathname === "/api/x" ||
  pathname.startsWith("/api/x/") ||
  /^\/api\/entries\/[^/]+\/(annotations|tags|hidden|highlights\/relocate)$/.test(pathname) ||
  /^\/api\/clusters\/[^/]+\/(representative|split)$/.test(pathname)

const VALID_VOCAB_STATUSES = new Set<VocabStatus>(["new", "learning", "mastered"])
const VALID_VOCAB_SOURCE_FILTERS = new Set<VocabSourceFilter>(["all", "rss", "x"])
const VALID_VOCAB_REVIEW_RATINGS = new Set<VocabReviewRating>(["again", "hard", "good", "easy"])
const VALID_VOCAB_EXPORT_FORMATS = new Set<VocabExportFormat>(["anki-tsv", "markdown"])
const VALID_VOCAB_EXPORT_GROUPS = new Set(["lang", "status", "none"])
const VALID_X_REPLY_ORDER_BY = new Set<XReplyOrderBy>(["publishedAt", "likes"])

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const safeDecodePathSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

const parseOptionalStrictBoolean = (name: string, value: string | null): boolean | undefined => {
  if (value === null) return undefined
  const normalized = value.toLowerCase()
  if (normalized === "true" || normalized === "1") return true
  if (normalized === "false" || normalized === "0") return false
  throw new TypeError(`${name} must be true, false, 1, or 0`)
}

const isVocabValidationError = (error: unknown): error is Error =>
  error instanceof TypeError ||
  error instanceof RangeError ||
  (error instanceof Error &&
    /^(?:Invalid |Unsupported |Vocab |Dictionary |saveToVocabId |includeNew |Review timestamp )/.test(
      error.message,
    ))

const writeVocabError = (response: ServerResponse, error: unknown) => {
  if (error instanceof AgentApplicationError) {
    json(response, error.statusCode, {
      error: { code: error.code, message: error.message },
    })
    return
  }
  if (error instanceof VocabAiExplainInputError || error instanceof VocabAiExplainConfigError) {
    json(response, error.statusCode, {
      error: { code: error.code, message: error.message },
    })
    return
  }
  if (error instanceof VocabAiExplainResponseError) {
    json(response, 502, {
      error: { code: "AI_EXPLAIN_FAILED", message: error.message },
    })
    return
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError") {
      json(response, 504, {
        error: { code: "AI_EXPLAIN_TIMEOUT", message: error.message },
      })
      return
    }
    if (error.message.startsWith("AI 语境解析请求失败")) {
      json(response, 502, {
        error: { code: "AI_EXPLAIN_FAILED", message: error.message },
      })
      return
    }
    if (error.message === "Vocab item not found") {
      json(response, 404, {
        error: { code: "VOCAB_NOT_FOUND", message: error.message },
      })
      return
    }
    if (error.message.startsWith("No downloadable dictionary pack is registered")) {
      json(response, 404, {
        error: { code: "DICTIONARY_PACK_NOT_FOUND", message: error.message },
      })
      return
    }
    if (
      error.message.includes("already downloading") ||
      error.message.includes("currently downloading") ||
      error.message.includes("while downloading")
    ) {
      json(response, 409, {
        error: { code: "DICTIONARY_PACK_BUSY", message: error.message },
      })
      return
    }
    if (isVocabValidationError(error)) {
      json(response, 400, {
        error: { code: "INVALID_VOCAB_PAYLOAD", message: error.message },
      })
      return
    }
  }
  throw error
}

const mapXErrorStatusCode = (code: XClientError["code"]): number => {
  switch (code) {
    case "X_INVALID_SOURCE": {
      return 400
    }
    case "X_ARTICLE_NOT_FOUND": {
      return 404
    }
    case "X_READ_ONLY_VIOLATION": {
      return 405
    }
    case "X_NOT_CONNECTED":
    case "X_AUTH_EXPIRED": {
      return 412
    }
    case "X_VERIFICATION_REQUIRED": {
      return 423
    }
    case "X_RATE_LIMITED":
    case "X_POLL_THROTTLED": {
      return 429
    }
    default: {
      return 502
    }
  }
}

const writeXError = (
  response: ServerResponse,
  error: unknown,
  secretsToRedact?: { authToken?: string; ct0?: string; cookieHeader?: string },
) => {
  const safe = (message: string) => {
    let out = redactXSecrets(message, {
      authToken: secretsToRedact?.authToken,
      ct0: secretsToRedact?.ct0,
    })
    const cookieHeader = secretsToRedact?.cookieHeader?.trim()
    if (cookieHeader) {
      out = out.split(cookieHeader).join("[REDACTED]")
    }
    return out
  }

  if (error instanceof AgentApplicationError) {
    json(response, error.statusCode, {
      error: { code: error.code, message: safe(error.message) },
    })
    return
  }
  if (error instanceof XClientError) {
    json(response, mapXErrorStatusCode(error.code), {
      error: {
        code: error.code,
        message: safe(error.message),
        ...(error.resetAt !== undefined ? { retryAfter: error.resetAt } : {}),
      },
    })
    return
  }
  if (error instanceof Error) {
    if (error.message.startsWith("Entry not found:")) {
      json(response, 404, {
        error: { code: "ENTRY_NOT_FOUND", message: safe(error.message) },
      })
      return
    }
    if (
      error.message === "entryId is required" ||
      error.message.includes("authToken") ||
      error.message.includes("auth_token") ||
      error.message.includes("ct0") ||
      error.message.includes("Cookie")
    ) {
      json(response, 400, {
        error: { code: "INVALID_X_PAYLOAD", message: safe(error.message) },
      })
      return
    }
  }
  throw error
}

const isAuthorizedPerformanceHarnessRequest = (request: IncomingMessage) => {
  const expected = process.env.SUHUI_PERFORMANCE_CAPABILITY
  const profileId = process.env.SUHUI_PERFORMANCE_PROFILE_ID
  const provided = request.headers["x-suhui-performance-capability"]
  if (
    process.env.SUHUI_PERFORMANCE_HARNESS !== "1" ||
    !profileId?.startsWith("suhui-performance-") ||
    !expected ||
    !/^[a-f0-9]{64}$/.test(expected) ||
    typeof provided !== "string" ||
    !isLocalPeerRequest(request)
  ) {
    return false
  }
  const expectedBytes = Buffer.from(expected)
  const providedBytes = Buffer.from(provided)
  return (
    expectedBytes.length === providedBytes.length && timingSafeEqual(expectedBytes, providedBytes)
  )
}

type SseClient = {
  response: ServerResponse<IncomingMessage>
  allowTranslation: boolean
  sessionId?: string
}

export function getAdvertisedEndpoints(status: RemoteServerStatus): string[] {
  return status.running
    ? resolveAdvertisedEndpoints(status.host, status.port, process.env.SUHUI_PUBLIC_URL)
    : []
}

function writeCatchUpError(request: IncomingMessage, response: ServerResponse, error: unknown) {
  if (activeRole !== "replica" || request.method === "GET" || !replicaCoordinator.isCatchingUp)
    return false
  if (
    !/^\/api\/(?:entries\/(?:read|star)|notes|highlights|reading-queue|vocab)(?:[/?]|$)/.test(
      request.url!,
    )
  )
    return false
  if (
    !(error instanceof Error) ||
    !(
      error.message === "REMOTE_ENTRY_NOT_FOUND" ||
      error.message === "Entry not found" ||
      ("statusCode" in error && error.statusCode === 404)
    )
  )
    return false
  json(response, 503, {
    error: { code: "REPLICA_CATCHING_UP", message: "副本正在与主机同步，请稍后重试" },
  })
  return true
}

const createRequestHandler =
  (
    deps: RemoteServerDependencies,
    getStatus: () => RemoteServerStatus,
    onSseConnect: (request: IncomingMessage, client: SseClient) => void,
    broadcast: (event: RemoteEventName, payload: RemoteEventPayload) => void,
    disconnectSession: (sessionId: string) => void,
  ) =>
  async (request: IncomingMessage, response: ServerResponse) => {
    const method = request.method || "GET"
    const url = new URL(request.url || "/", "http://127.0.0.1")

    if (method === "GET" && url.pathname === "/health") {
      json(response, 200, { ok: true })
      return
    }

    if (method === "POST" && url.pathname === "/__performance__/refresh-event") {
      if (
        process.env.SUHUI_PERFORMANCE_HARNESS !== "1" ||
        !process.env.SUHUI_PERFORMANCE_PROFILE_ID?.startsWith("suhui-performance-")
      ) {
        json(response, 404, { error: "REMOTE_ROUTE_NOT_FOUND" })
        return
      }
      if (!isAuthorizedPerformanceHarnessRequest(request)) {
        json(response, 403, { error: "PERFORMANCE_HARNESS_FORBIDDEN" })
        return
      }
      const payload = await readJsonBody<{ batchId: string; feedIds: string[] }>(request)
      if (
        typeof payload.batchId !== "string" ||
        !Array.isArray(payload.feedIds) ||
        payload.feedIds.length < 1 ||
        payload.feedIds.length > 50 ||
        payload.feedIds.some((feedId) => typeof feedId !== "string" || !feedId.trim())
      ) {
        json(response, 400, { error: "INVALID_PERFORMANCE_REFRESH_EVENT" })
        return
      }
      const changeSet = createEntryChangeEventV1({
        batchId: payload.batchId,
        reason: "refresh",
        source: "performance-harness",
        scope: "feeds",
        feedIds: payload.feedIds,
        refreshed: payload.feedIds.length,
        failed: 0,
        completedAt: Date.now(),
      })
      json(response, 200, {
        eventCount: broadcastLocalFeedRefreshCompleted(changeSet),
        feedCount: changeSet.feedIds.length,
      })
      return
    }

    if (method === "GET" && url.pathname === "/") {
      const remoteHtml = await deps.getRemoteIndexHtml()
      text(response, 200, remoteHtml || getRemoteShellHtml(), "text/html; charset=utf-8")
      return
    }

    if (method === "GET" && url.pathname === "/remote.js") {
      text(response, 200, getRemoteShellScript(), "text/javascript; charset=utf-8")
      return
    }

    if (
      method === "GET" &&
      (url.pathname.startsWith("/assets/") ||
        url.pathname.startsWith("/__remote_dev__/") ||
        isRemotePwaAssetPath(url.pathname))
    ) {
      const asset = await deps.getRemoteAsset(url.pathname)
      if (asset) {
        text(response, 200, asset.content, asset.contentType)
        return
      }
    }

    if (method === "GET" && url.pathname === "/api/auth/status") {
      json(response, 200, { data: remoteAuthService.getAuthStatus(request) })
      return
    }

    if (method === "POST" && url.pathname === "/api/auth/login") {
      const payload = await readJsonBody<{ password?: unknown; deviceName?: unknown } | null>(
        request,
      )
      if (typeof payload?.password !== "string" || !payload.password.trim()) {
        json(response, 400, {
          error: { code: "INVALID_AUTH_PAYLOAD", message: "password is required" },
        })
        return
      }
      if (payload.deviceName !== undefined && typeof payload.deviceName !== "string") {
        json(response, 400, {
          error: { code: "INVALID_AUTH_PAYLOAD", message: "deviceName must be a string" },
        })
        return
      }
      const data = remoteAuthService.loginWithPassword({
        password: payload.password,
        deviceName: payload.deviceName,
        clientKey: request.socket.remoteAddress || "unknown",
      })
      json(response, 200, { data })
      return
    }

    if (method === "POST" && url.pathname === "/api/auth/pair/claim") {
      const payload = await readJsonBody<{ code?: unknown; deviceName?: unknown } | null>(request)
      if (typeof payload?.code !== "string" || !payload.code.trim()) {
        json(response, 400, {
          error: { code: "INVALID_AUTH_PAYLOAD", message: "code is required" },
        })
        return
      }
      if (payload.deviceName !== undefined && typeof payload.deviceName !== "string") {
        json(response, 400, {
          error: { code: "INVALID_AUTH_PAYLOAD", message: "deviceName must be a string" },
        })
        return
      }
      const data = remoteAuthService.claimPairingCode({
        code: payload.code,
        deviceName: payload.deviceName,
        clientKey: request.socket.remoteAddress || "unknown",
      })
      response.setHeader("Cache-Control", "no-store")
      json(response, 200, { data })
      return
    }

    const isPairPage = method === "GET" && url.pathname === "/pair"
    if (isPairPage || (method === "POST" && url.pathname === "/api/auth/pair/create")) {
      if (
        !isLocalBrowserSafeRequest(request) &&
        (isPairPage ||
          !remoteAuthService.isAuthEnabled() ||
          !remoteAuthService.authenticateRequest(request).ok)
      ) {
        json(response, 403, { error: "REMOTE_PAIR_CREATE_FORBIDDEN" })
        return
      }

      const payload = isPairPage
        ? undefined
        : await readJsonBody<{ publicUrl?: unknown }>(request, undefined, {})
      if (payload?.publicUrl !== undefined && typeof payload.publicUrl !== "string") {
        json(response, 400, {
          error: { code: "INVALID_AUTH_PAYLOAD", message: "publicUrl must be a string" },
        })
        return
      }
      const status = getStatus() as RunningServerStatus
      const serverUrl = resolveLanAdvertiseUrl(
        status.host,
        status.port,
        payload?.publicUrl || process.env.SUHUI_PUBLIC_URL,
      )
      const { code, expiresAt } = remoteAuthService.issuePairingCode()
      const pairUri = `suhui://pair?url=${encodeURIComponent(serverUrl)}&code=${encodeURIComponent(code)}`
      response.setHeader("Cache-Control", "no-store")
      if (Buffer.byteLength(pairUri, "utf8") > 271) {
        json(response, 400, {
          error: {
            code: "PAIR_URI_TOO_LONG",
            message: "Pairing URL is too long to encode as a QR code",
          },
        })
        return
      }
      if (!isPairPage) {
        json(response, 200, { data: { code, expiresAt, url: serverUrl, pairUri } })
        return
      }

      const address = serverUrl
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
      response.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
      )
      text(
        response,
        200,
        `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair with Suhui</title>
<style>
  body { margin: 3rem auto; padding: 0 1rem; max-width: 35rem; font: 16px system-ui; text-align: center; }
  svg { display: block; margin: 1rem auto; max-width: 100%; height: auto; }
  code { overflow-wrap: anywhere; }
  button { font: inherit; padding: .5rem 1rem; cursor: pointer; }
</style>
<h1>Pair with Suhui iOS</h1>
<code>${address}</code>
${renderQrSvg(pairUri)}
<p id="expiry">Expires in 120s</p>
<button type="button" id="refresh">Refresh QR code</button>
<script>
  const expiry = document.getElementById("expiry");
  const update = () => {
    const seconds = Math.ceil((${expiresAt} - Date.now()) / 1000);
    expiry.textContent = seconds > 0 ? "Expires in " + seconds + "s" : "Code expired";
  };
  document.getElementById("refresh").onclick = () => location.reload();
  update();
  setInterval(update, 1000);
</script>
</html>`,
        "text/html; charset=utf-8",
      )
      return
    }

    const authResult = remoteAuthService.authenticateRequest(request)
    if (method === "GET" && url.pathname === "/events") {
      const ticket = url.searchParams.get("ticket")
      const eventAuth =
        !authResult.ok && ticket !== null ? remoteAuthService.consumeSseTicket(ticket) : authResult
      if (!eventAuth.ok) {
        requireRemoteAuth(response)
        return
      }
      onSseConnect(request, {
        response,
        allowTranslation: remoteAuthService.isAuthEnabled() ? true : canUseTranslation(request),
        sessionId: eventAuth.sessionId,
      })
      return
    }

    if ((url.pathname === "/status" || url.pathname.startsWith("/api/")) && !authResult.ok) {
      requireRemoteAuth(response)
      return
    }

    if (method === "POST" && url.pathname === "/api/auth/logout") {
      const token = remoteAuthService.extractBearerToken(request)
      const { revoked, sessionId } =
        token === null ? { revoked: false } : remoteAuthService.logoutByTokenWithSession(token)
      if (revoked && sessionId) disconnectSession(sessionId)
      json(response, 200, { ok: true, revoked })
      return
    }

    if (method === "POST" && url.pathname === "/api/auth/sse-ticket") {
      json(response, 200, {
        data: remoteAuthService.issueSseTicket(authResult.ok ? authResult.sessionId : undefined),
      })
      return
    }

    if (method === "GET" && url.pathname === "/api/cluster/status") {
      json(response, 200, {
        data: await DBManager.runTrackedOperation(() => replicaCoordinator.clusterStatus()),
      })
      return
    }

    if (url.pathname.startsWith("/api/replica/")) {
      if (activeRole !== "hub") {
        json(response, 404, { error: "NOT_A_HUB" })
        return
      }
      if (!canUseTranslation(request)) {
        requireRemoteAuth(response)
        return
      }
      if (method === "POST" && url.pathname === "/api/replica/handover") {
        // Changing the upstream also directs the shared token to that address.
        if (!authResult.ok || authResult.kind !== "static") {
          requireRemoteAuth(response)
          return
        }
        const input = await readJsonBody<{
          candidateNodeId: string
          candidateUrl: string
          expectedEpoch: number
          lastAppliedSeq: number
        }>(request)
        if (
          typeof input?.candidateNodeId !== "string" ||
          !input.candidateNodeId.trim() ||
          input.candidateNodeId === settingsApplicationService.getNodeId() ||
          typeof input.candidateUrl !== "string" ||
          !Number.isSafeInteger(input.expectedEpoch) ||
          input.expectedEpoch < 1 ||
          !Number.isSafeInteger(input.lastAppliedSeq) ||
          input.lastAppliedSeq < 0
        )
          throw new ReplicaRequestError()
        let candidateUrl: string
        try {
          candidateUrl = hubAddress(input.candidateUrl)
        } catch {
          throw new ReplicaRequestError()
        }
        const result = await replicaCoordinator.demote(candidateUrl, input)
        if (result && "error" in result) json(response, 409, result)
        else json(response, 200, { data: result })
        return
      }
      if (method === "GET" && url.pathname === "/api/replica/handshake") {
        json(response, 200, {
          data: await DBManager.runTrackedOperation(() => syncJournal.getHandshakeInfo()),
        })
        return
      }
      if (method === "GET" && url.pathname === "/api/replica/changes") {
        const afterSeq = parseOptionalInteger(url.searchParams.get("afterSeq")) ?? 0
        const limit = parseOptionalInteger(url.searchParams.get("limit")) ?? 300
        if (
          !Number.isSafeInteger(afterSeq) ||
          afterSeq < 0 ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 500
        )
          throw new ReplicaRequestError()
        json(response, 200, {
          data: await DBManager.runTrackedOperation(() =>
            syncJournal.readChangesAfter({ afterSeq, limit }),
          ),
        })
        return
      }
      if (method === "POST" && url.pathname === "/api/replica/push") {
        const input = await readJsonBody<PushBatch>(request, 32 * 1024 * 1024)
        json(response, 200, { data: await replicaPushApplier.apply(input) })
        return
      }
    }
    if (method === "POST" && /^\/api\/feeds\/[^/]+\/repair$/.test(url.pathname)) {
      if (!canUseTranslation(request)) {
        requireRemoteAuth(response)
        return
      }
      const feedId = decodeURIComponent(url.pathname.split("/")[3]!)
      const mutation = await completeRemoteMutation({
        operation: () => feedRepairService.repair(feedId),
        buildChange: () => ({ reason: "refresh", scope: "feeds", feedIds: [feedId] }),
        event: "entries.updated",
        broadcast,
      })
      json(response, 200, { data: mutation.result })
      return
    }

    const entryTranslationRoute = /^\/api\/entries\/[^/]+\/translation$/.test(url.pathname)
    const entryRetranslateMatchesRoute =
      /^\/api\/entries\/[^/]+\/translation\/retranslate-matches$/.test(url.pathname)
    if (
      (entryTranslationRoute ||
        entryRetranslateMatchesRoute ||
        url.pathname.startsWith("/api/translation/")) &&
      !canUseTranslation(request)
    ) {
      json(response, 403, { error: "REMOTE_AUTH_REQUIRED_FOR_TRANSLATION" })
      return
    }

    if (url.pathname === "/api/vocab/ai-explain" && !canUseDirectLanAccess(request)) {
      json(response, 403, {
        error: {
          code: "REMOTE_AUTH_REQUIRED_FOR_AI_EXPLAIN",
          message: "Authentication or direct local access is required for AI explain",
        },
      })
      return
    }

    if (url.pathname === "/api/x" || url.pathname.startsWith("/api/x/")) {
      const isReadOrFetch =
        (method === "GET" && url.pathname === "/api/x/accounts") ||
        (method === "GET" && url.pathname === "/api/x/status") ||
        (method === "GET" && url.pathname === "/api/x/lists") ||
        ((method === "GET" || method === "POST") &&
          /^\/api\/x\/entries\/[^/]+\/replies$/.test(url.pathname)) ||
        (method === "POST" && /^\/api\/x\/entries\/[^/]+\/article$/.test(url.pathname))
      const allowed = isReadOrFetch ? canUseDirectLanAccess(request) : canUseTranslation(request)
      if (!allowed) {
        json(response, 403, {
          error: {
            code: "REMOTE_AUTH_REQUIRED_FOR_X",
            message: "Authentication or direct local access is required for X routes",
          },
        })
        return
      }
    }

    if (
      ((method === "POST" && /^\/api\/dictionary\/packs\/[^/]+\/download$/.test(url.pathname)) ||
        (method === "DELETE" && /^\/api\/dictionary\/packs\/[^/]+$/.test(url.pathname))) &&
      !canUseTranslation(request)
    ) {
      json(response, 403, {
        error: {
          code: "REMOTE_AUTH_REQUIRED_FOR_DICTIONARY_MANAGE",
          message: "Authentication or direct local access is required to manage dictionary packs",
        },
      })
      return
    }

    if (method === "GET" && url.pathname === "/status") {
      json(response, 200, getStatus())
      return
    }

    if (url.pathname.startsWith("/api/")) {
      await DBManager.waitUntilUsable()
    }

    if (method === "GET" && url.pathname === "/api/search") {
      const data = await deps.searchEntries({
        q: url.searchParams.get("q") ?? "",
        scope: (url.searchParams.get("scope") ?? undefined) as SearchScope | undefined,
        feedId: url.searchParams.get("feedId") ?? undefined,
        limit: parseOptionalInteger(url.searchParams.get("limit")),
        cursor: url.searchParams.get("cursor") ?? undefined,
      })
      json(response, 200, { data })
      return
    }

    if (method === "GET" && url.pathname === "/api/annotations") {
      const kind = url.searchParams.get("kind") ?? undefined
      const limit = parseOptionalInteger(url.searchParams.get("limit"))
      if (
        (kind !== undefined && kind !== "note" && kind !== "highlight") ||
        (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100))
      ) {
        json(response, 400, {
          error: { code: "INVALID_ANNOTATIONS_QUERY", message: "Invalid annotation kind or limit" },
        })
        return
      }
      const encodedCursor = url.searchParams.get("cursor")
      let cursor: AnnotationLibraryCursor | undefined
      if (encodedCursor !== null) {
        try {
          const bytes = Buffer.from(encodedCursor, "base64url")
          const decoded = JSON.parse(bytes.toString("utf8")) as AnnotationLibraryCursor | null
          if (
            bytes.toString("base64url") === encodedCursor &&
            decoded &&
            Number.isSafeInteger(decoded.updatedAt) &&
            typeof decoded.id === "string" &&
            decoded.id.trim() &&
            (decoded.kind === "note" || decoded.kind === "highlight")
          ) {
            cursor = decoded
          }
        } catch {
          // Invalid cursor encodings and fields share the same response.
        }
        if (!cursor) {
          json(response, 400, {
            error: { code: "INVALID_ANNOTATIONS_CURSOR", message: "Invalid annotation cursor" },
          })
          return
        }
      }
      json(response, 200, { data: await deps.listAnnotationLibrary({ kind, limit, cursor }) })
      return
    }

    if (method === "GET" && url.pathname === "/api/sync/delta") {
      const data = await deps.getSyncDelta({
        since: parseOptionalInteger(url.searchParams.get("since")),
        entryLimit: parseOptionalInteger(url.searchParams.get("entryLimit")),
        entryCursor: url.searchParams.get("entryCursor") ?? undefined,
      })
      json(response, 200, { data })
      return
    }

    if (method === "POST" && url.pathname === "/api/sync/read-states") {
      const payload = await readJsonBody<{ entryIds: string[] } | null>(request)
      if (!Array.isArray(payload?.entryIds)) {
        throw new RemoteSyncError("SUHUI_INVALID_ENTRY_IDS", "entryIds must be an array")
      }
      json(response, 200, { data: await deps.getSyncReadStates(payload.entryIds) })
      return
    }

    if (method === "POST" && url.pathname === "/api/sync/batch-content") {
      const payload = await readJsonBody<
        Parameters<RemoteServerDependencies["getSyncBatchContent"]>[0] | null
      >(request)
      if (payload?.translationLanguage !== undefined && !canUseTranslation(request)) {
        json(response, 403, { error: "REMOTE_AUTH_REQUIRED_FOR_TRANSLATION" })
        return
      }
      if (!Array.isArray(payload?.entryIds)) {
        throw new RemoteSyncError("SUHUI_INVALID_ENTRY_IDS", "entryIds must be an array")
      }
      const { entryIds, translationLanguage } = payload
      if (
        translationLanguage !== undefined &&
        !ACTION_LANGUAGE_KEYS.includes(translationLanguage)
      ) {
        throw new RemoteSyncError(
          "SUHUI_INVALID_TRANSLATION_LANGUAGE",
          "translationLanguage is unsupported",
        )
      }
      json(response, 200, {
        data: await deps.getSyncBatchContent({ entryIds, translationLanguage }),
      })
      return
    }

    if (
      entryTranslationRoute ||
      entryRetranslateMatchesRoute ||
      url.pathname.startsWith("/api/translation/")
    ) {
      const { TranslationInputError } = await import("~/application/translation/service")
      try {
        if (method === "GET" && url.pathname === "/api/translation/config") {
          json(response, 200, { data: await deps.getTranslationConfig() })
          return
        }

        if (method === "PUT" && url.pathname === "/api/translation/config") {
          json(response, 200, {
            data: await deps.setTranslationConfig(await readJsonBody(request)),
          })
          return
        }

        if (method === "POST" && url.pathname === "/api/translation/test") {
          json(response, 200, { data: await deps.testTranslationConfig() })
          return
        }

        if (method === "POST" && url.pathname === "/api/translation/selection") {
          json(response, 200, { data: await deps.translateSelection(await readJsonBody(request)) })
          return
        }

        if (method === "GET" && url.pathname === "/api/translation/glossary") {
          json(response, 200, { data: await deps.getTranslationGlossary() })
          return
        }

        if (method === "PUT" && url.pathname === "/api/translation/glossary") {
          json(response, 200, {
            data: await deps.upsertTranslationGlossaryEntry(await readJsonBody(request)),
          })
          return
        }

        if (method === "POST" && url.pathname === "/api/translation/glossary/reset-presets") {
          json(response, 200, { data: await deps.resetTranslationGlossaryPresets() })
          return
        }

        if (method === "DELETE" && /^\/api\/translation\/glossary\/[^/]+$/.test(url.pathname)) {
          let id: string
          try {
            id = decodeURIComponent(url.pathname.slice("/api/translation/glossary/".length))
          } catch {
            throw new TranslationInputError("术语 ID 编码无效")
          }
          json(response, 200, { data: await deps.deleteTranslationGlossaryEntry(id) })
          return
        }

        if (entryTranslationRoute && method === "GET") {
          const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
          const language = url.searchParams.get("lang") as SupportedActionLanguage | null
          const target = url.searchParams.get("target") ?? "content"
          if (!language) throw new TranslationInputError("lang is required")
          if (target !== "content" && target !== "readabilityContent") {
            throw new TranslationInputError("target must be content or readabilityContent")
          }
          json(response, 200, {
            data: await deps.getPersistedTranslation(entryId, language, target),
          })
          return
        }

        if (entryTranslationRoute && method === "POST") {
          const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
          const payload = await readJsonBody<Omit<RemoteTranslationInput, "entryId"> | null>(
            request,
          )
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            throw new TranslationInputError("Translation payload must be an object")
          }
          const {
            language,
            withContent,
            target = "content",
            force,
            retry,
            batchKey,
            requestId,
          } = payload
          const data = await deps.generateTranslation(
            {
              entryId,
              language,
              withContent,
              target,
              force,
              retry,
              batchKey,
              requestId: requestId === undefined ? randomUUID() : requestId,
            },
            (progress) => broadcast("translation.progress", { ...progress }),
          )
          json(response, 200, { data })
          return
        }

        if (entryRetranslateMatchesRoute && method === "POST") {
          const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
          const payload = await readJsonBody<Omit<RetranslateEntryMatchesInput, "entryId"> | null>(
            request,
          )
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            throw new TranslationInputError("Translation payload must be an object")
          }
          const {
            language,
            target = "content",
            matchTerm,
            selectedParagraphText,
            requestId,
          } = payload
          const data = await deps.retranslateEntryMatches(
            {
              entryId,
              language,
              target,
              matchTerm,
              selectedParagraphText,
              requestId: requestId === undefined ? randomUUID() : requestId,
            },
            (progress) => broadcast("translation.progress", { ...progress }),
          )
          json(response, 200, { data })
          return
        }
      } catch (error) {
        if (!(error instanceof TranslationInputError)) throw error
        json(response, error.statusCode, { error: { code: error.code, message: error.message } })
        return
      }
    }

    if (method === "GET" && url.pathname === "/api/bootstrap") {
      try {
        const bootstrap = await deps.getBootstrap()
        const endpoints = getAdvertisedEndpoints(getStatus())
        const baseCapabilities =
          bootstrap.capabilities && typeof bootstrap.capabilities === "object"
            ? (bootstrap.capabilities as Record<string, unknown>)
            : {}
        json(response, 200, {
          data: {
            ...bootstrap,
            capabilities: {
              ...baseCapabilities,
              ...(endpoints.length > 0 ? { endpoints } : {}),
              ...(baseCapabilities.translation !== undefined
                ? {
                    translation:
                      Boolean(baseCapabilities.translation) && canUseTranslation(request),
                  }
                : {}),
              // Opened to every peer along with the routes themselves.
              privateLocalReading: true,
            },
          },
        })
      } catch {
        console.error("[RemoteServerManager] bootstrap failed")
        json(response, 500, { error: "REMOTE_BOOTSTRAP_FAILED" })
      }
      return
    }

    if (method === "GET" && url.pathname === "/api/capabilities") {
      const base = (await deps.getCapabilities()) as Record<string, unknown>
      const endpoints = getAdvertisedEndpoints(getStatus())
      json(response, 200, {
        data: {
          ...base,
          ...(activeRole === "replica"
            ? { replicaLagMs: await replicaCoordinator.getReplicaLagMs() }
            : {}),
          ...(endpoints.length > 0 ? { endpoints } : {}),
          translation: base.translation && canUseTranslation(request),
        },
      })
      return
    }

    if (method === "GET" && url.pathname === "/api/settings") {
      json(response, 200, { data: await deps.getSettings() })
      return
    }

    if (method === "PATCH" && url.pathname === "/api/settings") {
      const payload = await readJsonBody<RemoteSettingsUpdate>(request)
      json(response, 200, { data: await deps.updateSettings(payload) })
      if (payload.feedReadability !== undefined && hasMainRuntime()) {
        getMainRuntime().broadcastRemoteEvent?.("settings.updated", {})
      }
      return
    }

    if (method === "GET" && url.pathname === "/api/agent/entries") {
      try {
        const result = await deps.getAgentEntries(parseAgentEntriesOptions(url))
        json(response, 200, { data: result })
      } catch (error) {
        writeAgentError(response, error)
      }
      return
    }

    if (method === "GET" && url.pathname === "/api/agent/feeds") {
      try {
        const result = await deps.getAgentFeeds()
        json(response, 200, { data: result })
      } catch (error) {
        writeAgentError(response, error)
      }
      return
    }

    if (method === "GET" && url.pathname.startsWith("/api/agent/entries/")) {
      try {
        const entryId = decodeURIComponent(url.pathname.replace("/api/agent/entries/", ""))
        const entry = await deps.getAgentEntry(entryId)
        if (!entry) {
          json(response, 404, {
            error: {
              code: "SUHUI_ENTRY_NOT_FOUND",
              message: "Entry not found",
            },
          })
          return
        }
        json(response, 200, { data: entry })
      } catch (error) {
        writeAgentError(response, error)
      }
      return
    }

    if (method === "POST" && url.pathname === "/api/agent/entries/read") {
      try {
        const payload = validateAgentReadStatusPayload(await readJsonBody<unknown>(request))
        const mutation = await completeRemoteMutation({
          operation: () => deps.updateAgentReadStatus(payload),
          buildChange: () => ({
            reason: "read",
            scope: "all",
            feedIds: [],
            entryIds: payload.entryIds,
          }),
          event: "entries.updated",
          broadcast,
        })
        json(response, 200, {
          data: mutation.result,
          batchId: mutation.batchId,
          changeSet: mutation.changeSet,
        })
      } catch (error) {
        writeAgentError(response, error)
      }
      return
    }

    if (method === "GET" && url.pathname === "/api/entries") {
      try {
        const result = await deps.listEntries(parseRemoteEntryListQuery(url.searchParams))
        jsonEntryList(response, { data: result.items, page: result.page })
      } catch (error) {
        writeEntryQueryError(response, error)
      }
      return
    }

    if (
      method === "GET" &&
      url.pathname.startsWith("/api/entries/") &&
      url.pathname.endsWith("/pdf")
    ) {
      const entryId = decodeURIComponent(
        url.pathname.replace("/api/entries/", "").replace("/pdf", ""),
      )
      const entry = await deps.getEntry(entryId)
      if (!entry) {
        json(response, 404, { error: "REMOTE_ENTRY_NOT_FOUND" })
        return
      }
      const pdfInput = toEntryPdfInput(entry)
      if (!pdfInput.contentHtml?.trim()) {
        json(response, 422, { error: "REMOTE_ENTRY_CONTENT_EMPTY" })
        return
      }
      const buffer = await deps.renderEntryPdf(pdfInput)
      binary(response, 200, buffer, "application/pdf", {
        "Content-Disposition": `inline; filename="${entryId}.pdf"`,
      })
      return
    }

    if (method === "GET" && url.pathname.match(/^\/api\/entries\/[^/]+\/(annotations|tags)$/)) {
      const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
      const data = url.pathname.endsWith("/annotations")
        ? await deps.listAnnotations(entryId)
        : await deps.getEntryTags(entryId)
      json(response, 200, { data })
      return
    }

    // The remote reader opens articles in reading mode, so it asks for the
    // extracted body when the entry has none cached yet.
    if (method === "POST" && url.pathname.match(/^\/api\/entries\/[^/]+\/readability$/)) {
      const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
      try {
        const content = await deps.ensureEntryReadability(entryId)
        json(response, 200, { data: { content } })
      } catch (error) {
        console.error("[RemoteServerManager] readability failed", error)
        json(response, 502, { error: "REMOTE_READABILITY_FAILED" })
      }
      return
    }

    if (method === "GET" && url.pathname.match(/^\/api\/entries\/[^/]+$/)) {
      const entryId = decodeURIComponent(url.pathname.replace("/api/entries/", ""))
      const entry = await deps.getEntry(entryId)
      json(response, 200, { data: entry })
      return
    }

    if (method === "PATCH" && url.pathname.match(/^\/api\/clusters\/[^/]+\/representative$/)) {
      const clusterId = decodeURIComponent(url.pathname.split("/")[3]!)
      const payload = await readJsonBody<{ entryId: string | null }>(request)
      if (payload.entryId !== null && typeof payload.entryId !== "string") {
        json(response, 400, { error: "INVALID_CLUSTER_REPRESENTATIVE" })
        return
      }
      await deps.setClusterRepresentative({ clusterId, entryId: payload.entryId })
      json(response, 200, { ok: true })
      return
    }

    if (method === "POST" && url.pathname.match(/^\/api\/clusters\/[^/]+\/split$/)) {
      const clusterId = decodeURIComponent(url.pathname.split("/")[3]!)
      const payload = await readJsonBody<{ entryId: string }>(request)
      if (typeof payload.entryId !== "string" || !payload.entryId.trim()) {
        json(response, 400, { error: "INVALID_CLUSTER_MEMBER" })
        return
      }
      await deps.splitClusterMember({ clusterId, entryId: payload.entryId })
      json(response, 200, { ok: true })
      return
    }

    if (method === "POST" && url.pathname === "/api/feeds/preview") {
      const payload = await readJsonBody<{
        url: string
        feedId?: string
        allowPublicRsshub?: boolean
      }>(request)
      json(response, 200, { data: await deps.previewFeed(payload) })
      return
    }

    if (method === "GET" && url.pathname === "/api/unread") {
      const unreadCounts = await deps.getUnreadCounts()
      json(response, 200, { data: unreadCounts })
      return
    }

    if (method === "GET" && url.pathname === "/api/collections") {
      json(response, 200, { data: await deps.getCollections() })
      return
    }

    if (method === "POST" && url.pathname === "/api/subscriptions") {
      const payload = await readJsonBody<{
        url: string
        view: number
        category?: string
        title?: string
      }>(request)
      const mutation = await completeRemoteMutation({
        operation: () => deps.createSubscription(payload),
        buildChange: () => ({
          reason: "subscription",
          scope: "all",
          feedIds: [],
        }),
        event: "subscriptions.updated",
        broadcast,
      })
      json(response, 200, {
        data: mutation.result,
        batchId: mutation.batchId,
        changeSet: mutation.changeSet,
      })
      return
    }

    if (method === "PATCH" && url.pathname === "/api/subscriptions") {
      const payload = await readJsonBody<{
        feedIds: string[]
        category?: string | null
        view?: number
      }>(request)
      const mutation = await completeRemoteMutation({
        operation: () => deps.batchUpdateSubscriptions(payload),
        buildChange: () => ({
          reason: "subscription",
          scope: "all",
          feedIds: payload.feedIds,
        }),
        event: "subscriptions.updated",
        broadcast,
      })
      json(response, 200, { ok: true, batchId: mutation.batchId, changeSet: mutation.changeSet })
      return
    }

    if (method === "DELETE" && url.pathname === "/api/subscriptions") {
      const payload = await readJsonBody<{
        ids?: string[]
        feedIds?: string[]
        listIds?: string[]
        inboxIds?: string[]
      }>(request)
      const mutation = await completeRemoteMutation({
        operation: () => deps.deleteSubscriptionsByTargets(payload),
        buildChange: () => ({
          reason: "subscription",
          scope: "all",
          feedIds: payload.feedIds ?? [],
        }),
        event: "subscriptions.updated",
        broadcast,
      })
      json(response, 200, { ok: true, batchId: mutation.batchId, changeSet: mutation.changeSet })
      return
    }

    if (method === "DELETE" && url.pathname.startsWith("/api/subscriptions/")) {
      const subscriptionId = decodeURIComponent(url.pathname.replace("/api/subscriptions/", ""))
      const mutation = await completeRemoteMutation({
        operation: () => deps.deleteSubscription(subscriptionId),
        buildChange: () => ({ reason: "subscription", scope: "all", feedIds: [] }),
        event: "subscriptions.updated",
        broadcast,
      })
      json(response, 200, { ok: true, batchId: mutation.batchId, changeSet: mutation.changeSet })
      return
    }

    if (method === "PATCH" && url.pathname.startsWith("/api/subscriptions/")) {
      const subscriptionId = decodeURIComponent(url.pathname.replace("/api/subscriptions/", ""))
      const payload = await readJsonBody<{
        title?: string | null
        category?: string | null
        view?: number
      }>(request)
      const mutation = await completeRemoteMutation({
        operation: () => deps.updateSubscription(subscriptionId, payload),
        buildChange: () => ({ reason: "subscription", scope: "all", feedIds: [] }),
        event: "subscriptions.updated",
        broadcast,
      })
      json(response, 200, {
        data: mutation.result,
        batchId: mutation.batchId,
        changeSet: mutation.changeSet,
      })
      return
    }

    if (method === "POST" && url.pathname === "/api/entries/read") {
      const payload = await readJsonBody<{ entryIds: string[]; read: boolean } | null>(request)
      if (
        !Array.isArray(payload?.entryIds) ||
        !payload.entryIds.every((id) => typeof id === "string") ||
        typeof payload.read !== "boolean"
      ) {
        json(response, 400, { error: "INVALID_READ_STATUS_PAYLOAD" })
        return
      }
      const mutation = await completeRemoteMutation({
        operation: () => deps.updateReadStatus(payload),
        buildChange: (affectedEntryIds) => ({
          reason: "read",
          scope: "all",
          feedIds: [],
          entryIds: Array.isArray(affectedEntryIds) ? affectedEntryIds : payload.entryIds,
        }),
        event: "entries.updated",
        broadcast,
      })
      json(response, 200, { ok: true, batchId: mutation.batchId, changeSet: mutation.changeSet })
      return
    }

    if (method === "POST" && url.pathname === "/api/entries/star") {
      const payload = await readJsonBody<{
        entryId: string
        starred: boolean
        view: number
      }>(request)
      const mutation = await completeRemoteMutation({
        operation: () => deps.updateEntryStar(payload),
        buildChange: () => ({
          reason: "collection",
          scope: "all",
          feedIds: [],
          entryIds: [payload.entryId],
        }),
        event: "entries.updated",
        broadcast,
      })
      json(response, 200, { ok: true, batchId: mutation.batchId, changeSet: mutation.changeSet })
      return
    }

    if (method === "POST" && /^\/api\/feeds\/[^/]+\/history$/.test(url.pathname)) {
      const feedId = decodeURIComponent(url.pathname.split("/")[3]!)
      const data = await deps.loadFeedHistory(feedId)
      if (data.added > 0) {
        const changeSet = createEntryChangeEventV1({
          batchId: randomUUID(),
          source: "remote",
          completedAt: Date.now(),
          reason: "refresh",
          scope: "feeds",
          feedIds: [feedId],
          refreshed: 1,
          failed: 0,
          feedId,
        })
        broadcast("entries.updated", changeSet)
        if (hasMainRuntime()) {
          getMainRuntime().broadcastFeedRefresh(changeSet)
        }
      }
      json(response, 200, { data })
      return
    }

    if (method === "POST" && url.pathname === "/api/feeds/refresh-all") {
      const mutation = await completeRemoteMutation({
        operation: () => deps.refreshAllFeeds(),
        buildChange: getRefreshAllChange,
        event: "entries.updated",
        broadcast,
      })
      json(response, 200, {
        data: mutation.result,
        batchId: mutation.batchId,
        changeSet: mutation.changeSet,
      })
      return
    }

    if (
      method === "POST" &&
      url.pathname.startsWith("/api/feeds/") &&
      url.pathname.endsWith("/refresh")
    ) {
      const feedId = decodeURIComponent(
        url.pathname.replace("/api/feeds/", "").replace("/refresh", ""),
      )
      const mutation = await completeRemoteMutation({
        operation: () => deps.refreshFeed(feedId),
        buildChange: () => ({
          reason: "refresh",
          scope: "feeds",
          feedIds: [feedId],
          feedId,
          refreshed: 1,
          failed: 0,
        }),
        event: "entries.updated",
        broadcast,
      })
      json(response, 200, {
        data: mutation.result,
        batchId: mutation.batchId,
        changeSet: mutation.changeSet,
      })
      return
    }

    if (method === "GET" && url.pathname === "/api/subscriptions") {
      const subscriptions = await deps.getSubscriptions()
      json(response, 200, { data: subscriptions })
      return
    }

    if (method === "GET" && url.pathname === "/api/rsshub/config") {
      json(response, 200, { data: await deps.getRsshubConfig() })
      return
    }

    if (method === "PUT" && url.pathname === "/api/rsshub/config") {
      const payload = await readJsonBody<{ customUrl?: string }>(request)
      json(response, 200, { data: await deps.setRsshubConfig(payload) })
      return
    }

    if (method === "POST" && url.pathname === "/api/rsshub/precheck") {
      const payload = await readJsonBody<{ url: string; allowPublicFallback?: boolean }>(request)
      json(response, 200, { data: await deps.precheckRsshub(payload) })
      return
    }

    if (method === "GET" && url.pathname.startsWith("/api/discover/")) {
      const discoverPath = `/${url.pathname.replace("/api/discover/", "")}`
      const payload = Object.fromEntries(url.searchParams.entries())
      json(response, 200, { data: await deps.discover(discoverPath, payload) })
      return
    }

    if (method === "GET" && url.pathname === "/api/export") {
      json(response, 200, { data: await deps.exportData() })
      return
    }

    if (method === "POST" && url.pathname === "/api/import") {
      const payload = await readJsonBody<unknown>(request)
      const mutation = await completeRemoteMutation({
        operation: () => deps.importData(payload),
        buildChange: () => ({ reason: "import", scope: "all", feedIds: [] }),
        event: "entries.updated",
        broadcast,
      })
      json(response, 200, {
        data: mutation.result,
        batchId: mutation.batchId,
        changeSet: mutation.changeSet,
      })
      return
    }

    if (method === "GET" && url.pathname === "/api/opml") {
      text(response, 200, await deps.exportOpml(), "text/x-opml; charset=utf-8")
      return
    }

    if (method === "POST" && url.pathname === "/api/opml/preview") {
      const payload = await readJsonBody<{ xml: string }>(request, 10 * 1024 * 1024)
      if (typeof payload.xml !== "string") {
        json(response, 400, { error: "INVALID_OPML" })
        return
      }
      json(response, 200, { data: await deps.previewOpml(payload.xml) })
      return
    }

    if (method === "POST" && url.pathname === "/api/opml/import") {
      const payload = await readJsonBody<{ xml: string; selectedIndexes?: number[] }>(
        request,
        10 * 1024 * 1024,
      )
      if (
        typeof payload.xml !== "string" ||
        (payload.selectedIndexes !== undefined &&
          (!Array.isArray(payload.selectedIndexes) ||
            payload.selectedIndexes.some((index) => !Number.isInteger(index) || index < 0)))
      ) {
        json(response, 400, { error: "INVALID_OPML_IMPORT" })
        return
      }
      json(response, 200, {
        data: await deps.importOpml(payload.xml, payload.selectedIndexes),
      })
      return
    }

    if (method === "GET" && url.pathname === "/api/rules") {
      json(response, 200, { data: await deps.listRules() })
      return
    }

    if (method === "POST" && url.pathname === "/api/rules") {
      json(response, 200, { data: await deps.createRule(await readJsonBody(request)) })
      return
    }

    if (method === "PATCH" && url.pathname.startsWith("/api/rules/")) {
      const id = decodeURIComponent(url.pathname.replace("/api/rules/", ""))
      json(response, 200, { data: await deps.updateRule(id, await readJsonBody(request)) })
      return
    }

    if (method === "DELETE" && url.pathname.startsWith("/api/rules/")) {
      const id = decodeURIComponent(url.pathname.replace("/api/rules/", ""))
      await deps.deleteRule(id)
      json(response, 200, { ok: true })
      return
    }

    if (method === "POST" && url.pathname.match(/^\/api\/rules\/[^/]+\/preview$/)) {
      const id = decodeURIComponent(url.pathname.split("/")[3]!)
      json(response, 200, { data: await deps.previewRuleHistory(id) })
      return
    }

    if (method === "POST" && url.pathname === "/api/rules/history/execute") {
      const payload = await readJsonBody<{ token: string }>(request)
      json(response, 200, { data: await deps.executeRuleHistory(payload.token) })
      return
    }

    if (method === "PATCH" && url.pathname.match(/^\/api\/entries\/[^/]+\/tags$/)) {
      const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
      const payload = await readJsonBody<{ add?: string[]; remove?: string[] }>(request)
      json(response, 200, { data: await deps.updateEntryTags({ ...payload, entryId }) })
      return
    }

    if (method === "PATCH" && url.pathname.match(/^\/api\/entries\/[^/]+\/hidden$/)) {
      const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
      const payload = await readJsonBody<{ hidden: boolean }>(request)
      await deps.setEntryHidden({ entryId, hidden: payload.hidden })
      json(response, 200, { ok: true })
      return
    }

    if (method === "POST" && url.pathname === "/api/notes") {
      const payload =
        await readJsonBody<Parameters<RemoteServerDependencies["createNote"]>[0]>(request)
      if (
        payload?.id !== undefined &&
        (typeof payload.id !== "string" || !annotationIdPattern.test(payload.id))
      ) {
        json(response, 400, { error: "INVALID_ANNOTATION_ID" })
        return
      }
      try {
        const data = await deps.createNote(payload)
        broadcast("annotations.updated", { entryId: data.entryId })
        json(response, 200, { data })
      } catch (error) {
        if (error instanceof Error && error.message === "Note ID is already in use") {
          json(response, 409, { error: { code: "NOTE_CONFLICT", message: error.message } })
          return
        }
        throw error
      }
      return
    }

    if (method === "PATCH" && url.pathname.startsWith("/api/notes/")) {
      const id = decodeURIComponent(url.pathname.replace("/api/notes/", ""))
      const payload = await readJsonBody<{ content: string; expectedUpdatedAt: number }>(request)
      try {
        const data = await deps.updateNote({ ...payload, id })
        broadcast("annotations.updated", { entryId: data.entryId })
        json(response, 200, { data })
      } catch (error) {
        if (error instanceof Error) {
          if (error.message === "Note was changed by another edit") {
            json(response, 409, { error: { code: "NOTE_CONFLICT", message: error.message } })
            return
          }
          if (error.message === "Note not found") {
            json(response, 404, { error: { code: "NOTE_NOT_FOUND", message: error.message } })
            return
          }
          if (error.message === "Note content is empty") {
            json(response, 400, { error: { code: "INVALID_NOTE_CONTENT", message: error.message } })
            return
          }
        }
        throw error
      }
      return
    }

    if (method === "DELETE" && url.pathname.startsWith("/api/notes/")) {
      const entryId = await deps.deleteNote(
        decodeURIComponent(url.pathname.replace("/api/notes/", "")),
      )
      if (entryId !== undefined) broadcast("annotations.updated", { entryId })
      json(response, 200, { ok: true })
      return
    }

    if (method === "POST" && url.pathname === "/api/highlights") {
      const payload =
        await readJsonBody<Parameters<RemoteServerDependencies["createHighlight"]>[0]>(request)
      if (
        payload?.id !== undefined &&
        (typeof payload.id !== "string" || !annotationIdPattern.test(payload.id))
      ) {
        json(response, 400, { error: "INVALID_ANNOTATION_ID" })
        return
      }
      try {
        const data = await deps.createHighlight(payload)
        broadcast("annotations.updated", { entryId: data.entryId })
        json(response, 200, { data })
      } catch (error) {
        if (error instanceof Error && error.message === "Highlight ID is already in use") {
          json(response, 409, { error: { code: "HIGHLIGHT_CONFLICT", message: error.message } })
          return
        }
        throw error
      }
      return
    }

    if (method === "DELETE" && url.pathname.startsWith("/api/highlights/")) {
      const entryId = await deps.deleteHighlight(
        decodeURIComponent(url.pathname.replace("/api/highlights/", "")),
      )
      if (entryId !== undefined) broadcast("annotations.updated", { entryId })
      json(response, 200, { ok: true })
      return
    }

    if (method === "POST" && url.pathname.match(/^\/api\/entries\/[^/]+\/highlights\/relocate$/)) {
      const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
      const data = await deps.relocateHighlights(entryId)
      broadcast("annotations.updated", { entryId })
      json(response, 200, { data })
      return
    }

    if (method === "GET" && url.pathname === "/api/reading-queue") {
      const status = url.searchParams.get("status") === "completed" ? "completed" : "pending"
      const limit = url.searchParams.has("limit")
        ? Number(url.searchParams.get("limit"))
        : undefined
      json(response, 200, { data: await deps.listReadingQueue(status, limit) })
      return
    }

    if (method === "GET" && url.pathname === "/api/reading-queue/stats") {
      json(response, 200, { data: await deps.getReadingQueueStats() })
      return
    }

    if (method === "PUT" && url.pathname.match(/^\/api\/reading-queue\/[^/]+$/)) {
      const entryId = decodeURIComponent(url.pathname.replace("/api/reading-queue/", ""))
      const data = await deps.addToReadingQueue(entryId)
      broadcast("reading-queue.updated", { entryId })
      json(response, 200, { data })
      return
    }

    if (method === "POST" && url.pathname.match(/^\/api\/reading-queue\/[^/]+\/complete$/)) {
      const entryId = decodeURIComponent(url.pathname.split("/")[3]!)
      try {
        const data = await deps.completeReadingQueue(entryId)
        broadcast("reading-queue.updated", { entryId })
        json(response, 200, { data })
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "Reading queue item not found")
          throw error
        json(response, 404, {
          error: { code: "READING_QUEUE_ITEM_NOT_FOUND", message: error.message },
        })
      }
      return
    }

    if (method === "DELETE" && url.pathname.startsWith("/api/reading-queue/")) {
      const entryId = decodeURIComponent(url.pathname.replace("/api/reading-queue/", ""))
      await deps.removeFromReadingQueue(entryId)
      broadcast("reading-queue.updated", { entryId })
      json(response, 200, { ok: true })
      return
    }

    // -------------------------------------------------------------------------
    // Vocab & Dictionary API
    // -------------------------------------------------------------------------

    if (url.pathname === "/api/vocab" || url.pathname.startsWith("/api/vocab/")) {
      try {
        if (method === "GET" && url.pathname === "/api/vocab") {
          const lang = url.searchParams.get("lang") ?? undefined
          const status = url.searchParams.get("status") ?? undefined
          const sourceType = url.searchParams.get("sourceType") ?? undefined
          const query = url.searchParams.get("query") ?? undefined
          const limit = parseOptionalInteger(url.searchParams.get("limit"))
          const offset = parseOptionalInteger(url.searchParams.get("offset"))
          const cursor = url.searchParams.get("cursor") ?? undefined
          const includeDeleted = parseOptionalStrictBoolean(
            "includeDeleted",
            url.searchParams.get("includeDeleted"),
          )

          if (status !== undefined && !VALID_VOCAB_STATUSES.has(status as VocabStatus)) {
            throw new Error(`Invalid vocab status: "${status}"`)
          }
          if (
            sourceType !== undefined &&
            !VALID_VOCAB_SOURCE_FILTERS.has(sourceType as VocabSourceFilter)
          ) {
            throw new Error(`Invalid vocab sourceType: "${sourceType}"`)
          }
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
            throw new Error("Vocab page limit must be an integer between 1 and 500")
          }
          if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
            throw new Error("Vocab pagination offset must be a non-negative integer")
          }

          const data = await deps.listVocab({
            ...(lang !== undefined ? { lang } : {}),
            ...(status !== undefined ? { status: status as VocabStatus } : {}),
            ...(sourceType !== undefined ? { sourceType: sourceType as VocabSourceFilter } : {}),
            ...(query !== undefined ? { query } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(includeDeleted !== undefined ? { includeDeleted } : {}),
          })
          json(response, 200, { data })
          return
        }

        if (method === "POST" && url.pathname === "/api/vocab") {
          const payload = await readJsonBody<unknown>(request)
          if (!isPlainObject(payload) || typeof payload.term !== "string" || !payload.term.trim()) {
            throw new Error("Invalid saveWord input: term is required")
          }
          const data = await deps.saveVocabWord(payload as unknown as SaveWordInput)
          broadcast("vocab.updated", { vocabId: data.item.id })
          json(response, 200, { data })
          return
        }

        if (method === "GET" && url.pathname === "/api/vocab/due") {
          const lang = url.searchParams.get("lang") ?? undefined
          const limit = parseOptionalInteger(url.searchParams.get("limit"))
          const now = parseOptionalInteger(url.searchParams.get("now"))
          const includeNew = parseOptionalStrictBoolean(
            "includeNew",
            url.searchParams.get("includeNew"),
          )

          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
            throw new Error("Vocab page limit must be an integer between 1 and 200")
          }
          if (now !== undefined && !Number.isSafeInteger(now)) {
            throw new RangeError("Review timestamp `now` must be a finite number")
          }

          const data = await deps.listDueVocab({
            ...(lang !== undefined ? { lang } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(now !== undefined ? { now } : {}),
            ...(includeNew !== undefined ? { includeNew } : {}),
          })
          json(response, 200, { data })
          return
        }

        if (method === "GET" && url.pathname === "/api/vocab/echo") {
          const lang = url.searchParams.get("lang") ?? undefined
          const data = await deps.listActiveVocabForEcho(lang)
          json(response, 200, { data })
          return
        }

        if (method === "GET" && url.pathname === "/api/vocab/export") {
          const format = (url.searchParams.get("format") ?? "anki-tsv") as VocabExportFormat
          const lang = url.searchParams.get("lang") ?? undefined
          const status = url.searchParams.get("status") ?? undefined
          const sourceType = url.searchParams.get("sourceType") ?? undefined
          const query = url.searchParams.get("query") ?? undefined
          const title = url.searchParams.get("title") ?? undefined
          const groupBy = url.searchParams.get("groupBy") ?? undefined
          const includeHeader = parseOptionalStrictBoolean(
            "includeHeader",
            url.searchParams.get("includeHeader"),
          )

          if (!VALID_VOCAB_EXPORT_FORMATS.has(format)) {
            throw new Error(`Unsupported vocab export format: "${String(format)}"`)
          }
          if (status !== undefined && !VALID_VOCAB_STATUSES.has(status as VocabStatus)) {
            throw new Error(`Invalid vocab status: "${status}"`)
          }
          if (
            sourceType !== undefined &&
            !VALID_VOCAB_SOURCE_FILTERS.has(sourceType as VocabSourceFilter)
          ) {
            throw new Error(`Invalid vocab sourceType: "${sourceType}"`)
          }
          if (groupBy !== undefined && !VALID_VOCAB_EXPORT_GROUPS.has(groupBy)) {
            throw new Error(`Invalid vocab export groupBy: "${groupBy}"`)
          }

          const result = await deps.exportVocab({
            format,
            ...(lang !== undefined ? { lang } : {}),
            ...(status !== undefined ? { status: status as VocabStatus } : {}),
            ...(sourceType !== undefined ? { sourceType: sourceType as VocabSourceFilter } : {}),
            ...(query !== undefined ? { query } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(groupBy !== undefined ? { groupBy: groupBy as ExportVocabInput["groupBy"] } : {}),
            ...(includeHeader !== undefined ? { includeHeader } : {}),
          })

          const download = parseOptionalStrictBoolean("download", url.searchParams.get("download"))
          if (download) {
            const safeFilename = result.filename.replaceAll(/[^\w.-]/g, "_")
            response.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`)
            text(response, 200, result.content, result.mimeType)
            return
          }

          json(response, 200, { data: result })
          return
        }

        if (method === "POST" && url.pathname === "/api/vocab/ai-explain") {
          const payload = await readJsonBody<unknown>(request)
          if (
            !isPlainObject(payload) ||
            typeof payload.term !== "string" ||
            !payload.term.trim() ||
            typeof payload.sentence !== "string" ||
            !payload.sentence.trim()
          ) {
            throw new VocabAiExplainInputError("term and sentence are required")
          }
          const result = await deps.explainVocabInContext(
            payload as unknown as VocabExplainInContextInput,
          )
          if (result.savedItem) {
            broadcast("vocab.updated", { vocabId: result.savedItem.id })
          }
          json(response, 200, {
            data: {
              ...result.explanation,
              explanation: result.explanation,
              savedItem: result.savedItem,
            },
          })
          return
        }

        if (method === "POST" && /^\/api\/vocab\/[^/]+\/contexts$/.test(url.pathname)) {
          const vocabId = safeDecodePathSegment(url.pathname.split("/")[3]!)
          if (!vocabId || !vocabId.trim()) {
            throw new Error("Vocab id must not be empty")
          }
          const payload = await readJsonBody<unknown>(request)
          if (
            !isPlainObject(payload) ||
            typeof payload.entryId !== "string" ||
            !payload.entryId.trim() ||
            typeof payload.sentence !== "string" ||
            !payload.sentence.trim()
          ) {
            throw new Error("Invalid vocab context input: entryId and sentence are required")
          }
          const data = await deps.addVocabContext(vocabId, payload as unknown as VocabContextInput)
          broadcast("vocab.updated", { vocabId })
          json(response, 200, { data })
          return
        }

        if (method === "POST" && /^\/api\/vocab\/[^/]+\/review$/.test(url.pathname)) {
          const id = safeDecodePathSegment(url.pathname.split("/")[3]!)
          if (!id || !id.trim()) {
            throw new Error("Vocab id must not be empty")
          }
          const payload = await readJsonBody<unknown>(request)
          if (
            !isPlainObject(payload) ||
            typeof payload.rating !== "string" ||
            !VALID_VOCAB_REVIEW_RATINGS.has(payload.rating as VocabReviewRating)
          ) {
            throw new RangeError(
              `Unsupported vocab review rating: "${String(isPlainObject(payload) ? payload.rating : payload)}"`,
            )
          }
          if (
            payload.now !== undefined &&
            (typeof payload.now !== "number" || !Number.isFinite(payload.now))
          ) {
            throw new RangeError("Review timestamp `now` must be a finite number")
          }
          if (
            payload.requestRetention !== undefined &&
            (typeof payload.requestRetention !== "number" ||
              !Number.isFinite(payload.requestRetention) ||
              payload.requestRetention <= 0 ||
              payload.requestRetention >= 1)
          ) {
            throw new RangeError("requestRetention must be strictly between 0 and 1")
          }
          const data = await deps.reviewVocab(id, payload.rating as VocabReviewRating, {
            ...(payload.now !== undefined ? { now: payload.now } : {}),
            ...(payload.requestRetention !== undefined
              ? { requestRetention: payload.requestRetention }
              : {}),
          })
          broadcast("vocab.updated", { vocabId: data.item.id })
          json(response, 200, { data })
          return
        }

        if (/^\/api\/vocab\/[^/]+$/.test(url.pathname)) {
          const id = safeDecodePathSegment(url.pathname.slice("/api/vocab/".length))
          if (!id || !id.trim()) {
            throw new Error("Vocab id must not be empty")
          }
          if (id === "due" || id === "echo" || id === "export" || id === "ai-explain") {
            json(response, 404, { error: "REMOTE_ROUTE_NOT_FOUND" })
            return
          }

          if (method === "GET") {
            const item = await deps.getVocab(id)
            if (!item) {
              json(response, 404, {
                error: { code: "VOCAB_NOT_FOUND", message: "Vocab item not found" },
              })
              return
            }
            json(response, 200, { data: item })
            return
          }

          if (method === "PATCH") {
            const payload = await readJsonBody<unknown>(request)
            if (!isPlainObject(payload)) {
              throw new Error("Invalid vocab update patch")
            }
            const data = await deps.updateVocab(id, payload as UpdateVocabInput)
            broadcast("vocab.updated", { vocabId: data.id })
            json(response, 200, { data })
            return
          }

          if (method === "DELETE") {
            const deleted = await deps.deleteVocab(id)
            if (deleted) {
              broadcast("vocab.updated", { vocabId: id })
            }
            json(response, 200, { ok: true, deleted })
            return
          }
        }
      } catch (error) {
        if (!writeCatchUpError(request, response, error)) writeVocabError(response, error)
        return
      }
    }

    if (url.pathname.startsWith("/api/dictionary/")) {
      try {
        if (method === "GET" && url.pathname === "/api/dictionary/packs") {
          json(response, 200, { data: await deps.listDictionaryPacks() })
          return
        }

        if (method === "POST" && /^\/api\/dictionary\/packs\/[^/]+\/download$/.test(url.pathname)) {
          const lang = safeDecodePathSegment(url.pathname.split("/")[4]!)
          if (!lang || !lang.trim()) {
            throw new Error(`Invalid dictionary language code: "${String(lang)}"`)
          }
          const payload = await readJsonBody<unknown>(request, undefined, {})
          if (!isPlainObject(payload)) {
            throw new Error("Invalid dictionary download options")
          }
          if (payload.filterCore !== undefined && typeof payload.filterCore !== "boolean") {
            throw new TypeError("Invalid dictionary download filterCore: must be a boolean")
          }
          // Never allow arbitrary URL overrides over remote HTTP (SSRF protection).
          const data = await deps.downloadDictionaryPack(
            lang,
            payload.filterCore !== undefined ? { filterCore: payload.filterCore } : undefined,
          )
          json(response, 200, { data })
          return
        }

        if (method === "DELETE" && /^\/api\/dictionary\/packs\/[^/]+$/.test(url.pathname)) {
          const lang = safeDecodePathSegment(url.pathname.split("/")[4]!)
          if (!lang || !lang.trim()) {
            throw new Error(`Invalid dictionary language code: "${String(lang)}"`)
          }
          const removed = await deps.removeDictionaryPack(lang)
          json(response, 200, { ok: true, removed })
          return
        }

        if (method === "GET" && url.pathname === "/api/dictionary/lookup") {
          const term = url.searchParams.get("term") ?? ""
          if (!term.trim()) {
            throw new Error("Vocab term must not be empty")
          }
          const lang = url.searchParams.get("lang") || undefined
          json(response, 200, { data: await deps.lookupDictionaryWord(term, lang) })
          return
        }
      } catch (error) {
        writeVocabError(response, error)
        return
      }
    }

    // -------------------------------------------------------------------------
    // X Reader API (read-only queries, session management & confirmed single-user actions; guarded above)
    // -------------------------------------------------------------------------

    if (url.pathname.startsWith("/api/x/")) {
      let xSecretsToRedact: { authToken?: string; ct0?: string; cookieHeader?: string } | undefined
      try {
        response.setHeader("Cache-Control", "no-store")
        const accountIds = url.searchParams.getAll("accountId")
        const accountId = normalizeXAccountId(accountIds[0])
        if (accountIds.length > 1 || (accountIds.length > 0 && !accountId)) {
          json(response, 400, {
            error: { code: "INVALID_X_ACCOUNT_PAYLOAD", message: "Invalid X account ID" },
          })
          return
        }
        if (method === "GET" && url.pathname === "/api/x/accounts") {
          json(response, 200, { data: await deps.listXAccounts() })
          return
        }
        if (method === "POST" && url.pathname === "/api/x/accounts/primary") {
          const payload = await readJsonBody<unknown>(request, undefined, {})
          const id =
            isPlainObject(payload) && typeof payload.accountId === "string"
              ? normalizeXAccountId(payload.accountId)
              : null
          if (!id) {
            json(response, 400, {
              error: { code: "INVALID_X_ACCOUNT_PAYLOAD", message: "Invalid X account ID" },
            })
            return
          }
          json(response, 200, { data: await deps.setPrimaryXAccount(id) })
          return
        }
        if (method === "DELETE" && /^\/api\/x\/accounts\/[^/]+$/.test(url.pathname)) {
          const id = normalizeXAccountId(
            safeDecodePathSegment(url.pathname.slice("/api/x/accounts/".length)),
          )
          if (!id) {
            json(response, 400, {
              error: { code: "INVALID_X_ACCOUNT_PAYLOAD", message: "Invalid X account ID" },
            })
            return
          }
          json(response, 200, { ok: true, data: await deps.removeXAccount(id) })
          return
        }

        if (method === "GET" && url.pathname === "/api/x/status") {
          json(response, 200, { data: await deps.getXStatus(accountId ?? undefined) })
          return
        }

        if (
          method === "POST" &&
          (url.pathname === "/api/x/unfollow" || url.pathname === "/api/x/block")
        ) {
          const block = url.pathname === "/api/x/block"
          const code = block ? "INVALID_X_BLOCK_PAYLOAD" : "INVALID_X_UNFOLLOW_PAYLOAD"
          const payload = await readJsonBody<unknown>(request)
          if (!isPlainObject(payload)) {
            json(response, 400, {
              error: {
                code,
                message: `${block ? "Block" : "Unfollow"} payload must be a JSON object`,
              },
            })
            return
          }
          const requestedId =
            typeof payload.accountId === "string" ? normalizeXAccountId(payload.accountId) : null
          if (
            (payload.accountId != null && !requestedId) ||
            (payload.userId !== undefined && typeof payload.userId !== "string") ||
            (payload.screenName !== undefined && typeof payload.screenName !== "string")
          ) {
            json(response, 400, {
              error: {
                code,
                message: "Invalid accountId, userId or screenName",
              },
            })
            return
          }
          const userId = typeof payload.userId === "string" ? payload.userId.trim() : undefined
          const screenName =
            typeof payload.screenName === "string" ? payload.screenName.trim() : undefined
          if (!userId && !screenName) {
            json(response, 400, {
              error: {
                code,
                message: "userId or screenName is required",
              },
            })
            return
          }
          const data = await (block ? deps.blockXUser : deps.unfollowXUser)({
            ...(requestedId ? { accountId: requestedId } : {}),
            ...(userId ? { userId } : {}),
            ...(screenName ? { screenName } : {}),
          })
          json(response, 200, { data })
          return
        }

        if (method === "PUT" && url.pathname === "/api/x/session") {
          const payload = await readJsonBody<unknown>(request)
          if (!isPlainObject(payload)) {
            json(response, 400, {
              error: {
                code: "INVALID_X_SESSION_PAYLOAD",
                message: "X session payload must be a JSON object",
              },
            })
            return
          }
          if (
            (payload.accountId != null &&
              (typeof payload.accountId !== "string" || !normalizeXAccountId(payload.accountId))) ||
            (payload.setPrimary !== undefined && typeof payload.setPrimary !== "boolean")
          ) {
            json(response, 400, {
              error: {
                code: "INVALID_X_SESSION_PAYLOAD",
                message: "Invalid accountId or setPrimary",
              },
            })
            return
          }
          const authToken = typeof payload.authToken === "string" ? payload.authToken : undefined
          const ct0 = typeof payload.ct0 === "string" ? payload.ct0 : undefined
          const cookieHeader =
            typeof payload.cookieHeader === "string" ? payload.cookieHeader : undefined
          xSecretsToRedact = { authToken, ct0, cookieHeader }

          const hasTokenPair = Boolean(authToken?.trim() && ct0?.trim())
          const hasCookieHeader = Boolean(cookieHeader?.trim())
          if (!hasTokenPair && !hasCookieHeader) {
            json(response, 400, {
              error: {
                code: "INVALID_X_SESSION_PAYLOAD",
                message: "authToken and ct0, or cookieHeader, are required",
              },
            })
            return
          }

          const data = await deps.saveXSession(payload as unknown as XSaveSessionInput)
          json(response, 200, { data })
          return
        }

        if (method === "DELETE" && url.pathname === "/api/x/session") {
          const data = await deps.clearXSession(accountId ?? undefined)
          json(response, 200, { ok: true, data })
          return
        }

        if (method === "GET" && url.pathname === "/api/x/lists") {
          json(response, 200, {
            data: await deps.listXLists(accountId ? { accountId } : undefined),
          })
          return
        }

        if (/^\/api\/x\/entries\/[^/]+\/replies$/.test(url.pathname)) {
          const entryId = safeDecodePathSegment(url.pathname.split("/")[4]!)
          if (!entryId || !entryId.trim()) {
            json(response, 400, {
              error: { code: "INVALID_X_PAYLOAD", message: "entryId is required" },
            })
            return
          }

          if (method === "GET") {
            const rawOrderBy = url.searchParams.get("orderBy")
            if (rawOrderBy !== null && !VALID_X_REPLY_ORDER_BY.has(rawOrderBy as XReplyOrderBy)) {
              json(response, 400, {
                error: {
                  code: "INVALID_X_REPLIES_QUERY",
                  message: "orderBy must be publishedAt or likes",
                },
              })
              return
            }
            const data = await deps.getXCachedReplies(
              entryId,
              rawOrderBy ? { orderBy: rawOrderBy as XReplyOrderBy } : undefined,
            )
            json(response, 200, { data })
            return
          }

          if (method === "POST") {
            const payload = await readJsonBody<unknown>(request, undefined, {})
            if (!isPlainObject(payload)) {
              json(response, 400, {
                error: {
                  code: "INVALID_X_REPLIES_PAYLOAD",
                  message: "Replies refresh payload must be a JSON object",
                },
              })
              return
            }
            if (payload.force !== undefined && typeof payload.force !== "boolean") {
              json(response, 400, {
                error: { code: "INVALID_X_REPLIES_PAYLOAD", message: "force must be a boolean" },
              })
              return
            }
            if (payload.forceRefresh !== undefined && typeof payload.forceRefresh !== "boolean") {
              json(response, 400, {
                error: {
                  code: "INVALID_X_REPLIES_PAYLOAD",
                  message: "forceRefresh must be a boolean",
                },
              })
              return
            }
            if (
              payload.orderBy !== undefined &&
              (typeof payload.orderBy !== "string" ||
                !VALID_X_REPLY_ORDER_BY.has(payload.orderBy as XReplyOrderBy))
            ) {
              json(response, 400, {
                error: {
                  code: "INVALID_X_REPLIES_PAYLOAD",
                  message: "orderBy must be publishedAt or likes",
                },
              })
              return
            }

            const forceRefresh =
              payload.forceRefresh !== undefined
                ? payload.forceRefresh
                : payload.force !== undefined
                  ? payload.force
                  : undefined
            const data = await deps.fetchXEntryReplies(entryId, {
              ...(forceRefresh !== undefined ? { forceRefresh } : {}),
              ...(payload.orderBy !== undefined
                ? { orderBy: payload.orderBy as XReplyOrderBy }
                : {}),
            })
            json(response, 200, { data })
            return
          }
        }

        if (method === "POST" && /^\/api\/x\/entries\/[^/]+\/article$/.test(url.pathname)) {
          const entryId = safeDecodePathSegment(url.pathname.split("/")[4]!)
          if (!entryId || !entryId.trim()) {
            json(response, 400, {
              error: { code: "INVALID_X_PAYLOAD", message: "entryId is required" },
            })
            return
          }

          const payload = await readJsonBody<unknown>(request, undefined, {})
          if (!isPlainObject(payload)) {
            json(response, 400, {
              error: {
                code: "INVALID_X_ARTICLE_PAYLOAD",
                message: "Article hydrate payload must be a JSON object",
              },
            })
            return
          }
          if (payload.force !== undefined && typeof payload.force !== "boolean") {
            json(response, 400, {
              error: { code: "INVALID_X_ARTICLE_PAYLOAD", message: "force must be a boolean" },
            })
            return
          }
          if (payload.forceRefresh !== undefined && typeof payload.forceRefresh !== "boolean") {
            json(response, 400, {
              error: {
                code: "INVALID_X_ARTICLE_PAYLOAD",
                message: "forceRefresh must be a boolean",
              },
            })
            return
          }

          const forceRefresh =
            payload.forceRefresh !== undefined
              ? payload.forceRefresh
              : payload.force !== undefined
                ? payload.force
                : undefined
          const { target } = payload
          if (target !== undefined && target !== "main" && target !== "quote") {
            json(response, 400, {
              error: {
                code: "INVALID_X_ARTICLE_PAYLOAD",
                message: "target must be main or quote",
              },
            })
            return
          }
          const data = await deps.fetchXEntryArticle(
            entryId,
            forceRefresh !== undefined || target !== undefined
              ? { forceRefresh, target }
              : undefined,
          )
          json(response, 200, { data })
          return
        }
      } catch (error) {
        writeXError(response, error, xSecretsToRedact)
        return
      }
    }

    json(response, 404, { error: "REMOTE_ROUTE_NOT_FOUND" })
  }

class RemoteServerManagerStatic {
  private server: ReturnType<typeof createServer> | null = null
  private startPromise: Promise<StartResult> | undefined
  private bonjour: ReturnType<typeof startBonjourAdvertiser> | undefined
  private sseClients = new Set<SseClient>()
  private sseHeartbeats = new Map<ServerResponse<IncomingMessage>, ReturnType<typeof setInterval>>()
  private status: RemoteServerStatus = {
    running: false,
    host: null,
    port: null,
    baseUrl: null,
  }

  private createDefaultDependencies(): RemoteServerDependencies {
    return {
      searchEntries: (query) => searchApplicationService.searchEntries(query),
      listAnnotationLibrary: (query) => annotationApplicationService.listLibrary(query),
      loadFeedHistory: (feedId) => feedHistoryService.loadMore(feedId),
      getTranslationConfig: async () =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.getConfig(),
      setTranslationConfig: async (payload) =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.setConfig(payload),
      testTranslationConfig: async () =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.testConfig(),
      translateSelection: async (payload) =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.translateText(payload),
      getPersistedTranslation: async (entryId, language, target) =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.getPersistedTranslation(entryId, language, target),
      generateTranslation: async (payload, onProgress) =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.generate(payload, onProgress),
      getTranslationGlossary: async () =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.getGlossary(),
      upsertTranslationGlossaryEntry: async (payload) =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.upsertGlossaryEntry(payload),
      deleteTranslationGlossaryEntry: async (id) =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.deleteGlossaryEntry(id),
      resetTranslationGlossaryPresets: async () =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.resetBuiltInGlossary(),
      retranslateEntryMatches: async (payload, onProgress) =>
        (
          await import("~/application/translation/service")
        ).entryTranslationApplicationService.retranslateMatches(payload, onProgress),
      getSyncDelta: (query) => remoteSyncApplicationService.getDelta(query),
      getSyncReadStates: (entryIds) => remoteSyncApplicationService.getReadStates(entryIds),
      getSyncBatchContent: (payload) => remoteSyncApplicationService.getBatchContent(payload),
      getCapabilities: () => settingsApplicationService.getCapabilities(),
      getSettings: () => settingsApplicationService.getSettings(),
      updateSettings: (payload) => settingsApplicationService.updateSettings(payload),
      getBootstrap: async () => {
        const { unreadApplicationService } = await import("~/application/unread/service")
        const [subscriptions, unread, collections, settings, capabilities] = await Promise.all([
          subscriptionApplicationService.listSubscriptions(),
          unreadApplicationService.listUnreadCounts(),
          collectionApplicationService.listCollections(),
          Promise.resolve(settingsApplicationService.getSettings()),
          Promise.resolve(settingsApplicationService.getCapabilities()),
        ])
        return {
          subscriptions,
          feeds: extractBootstrapFeeds(subscriptions),
          unread,
          collections,
          settings,
          capabilities,
        }
      },
      getSubscriptions: () => subscriptionApplicationService.listSubscriptions(),
      listEntries: (query) => entryQueryService.list(query),
      getEntry: (entryId) => entryQueryService.getDetail(entryId, "active-relations"),
      ensureEntryReadability: async (entryId) => {
        const { entryApplicationService } = await import("~/application/entry/service")
        return entryApplicationService.ensureReadabilityContent(entryId)
      },
      getAgentEntries: (options) => agentApplicationService.listEntries(options),
      getAgentEntry: (entryId) => agentApplicationService.getEntry(entryId),
      getAgentFeeds: () => agentApplicationService.listFeeds(),
      updateAgentReadStatus: async (payload) => {
        return agentApplicationService.updateReadStatus(payload)
      },
      getCollections: () => collectionApplicationService.listCollections(),
      getUnreadCounts: async () => {
        const { unreadApplicationService } = await import("~/application/unread/service")
        return unreadApplicationService.listUnreadCounts()
      },
      createSubscription: async (payload) => {
        return subscriptionApplicationService.createSubscription(payload)
      },
      deleteSubscription: async (subscriptionId) => {
        await subscriptionApplicationService.deleteSubscription(subscriptionId)
      },
      deleteSubscriptionsByTargets: async (payload) => {
        await subscriptionApplicationService.deleteSubscriptionsByTargets(payload)
      },
      updateSubscription: async (subscriptionId, payload) => {
        return subscriptionApplicationService.updateSubscription(subscriptionId, payload)
      },
      batchUpdateSubscriptions: async (payload) => {
        await subscriptionApplicationService.batchUpdateSubscriptions(payload)
      },
      previewFeed: (payload) => feedApplicationService.previewFeed(payload),
      updateReadStatus: async (payload) => {
        const { entryApplicationService } = await import("~/application/entry/service")
        return entryApplicationService.updateReadStatus(payload, replicaCoordinator.isCatchingUp)
      },
      updateEntryStar: async (payload) => {
        await collectionApplicationService.updateEntryStar(payload)
      },
      refreshFeed: async (feedId) => {
        const { feedApplicationService } = await import("~/application/feed/service")
        return feedApplicationService.refreshFeed(feedId)
      },
      refreshAllFeeds: async () => {
        const { feedApplicationService } = await import("~/application/feed/service")
        return feedApplicationService.refreshAllFeeds()
      },
      getRsshubConfig: () => rsshubApplicationService.getConfig(),
      setRsshubConfig: (payload) => rsshubApplicationService.setConfig(payload),
      precheckRsshub: (payload) => Promise.resolve(rsshubApplicationService.precheck(payload)),
      discover: (path, payload) => discoverApplicationService.request(path, payload),
      exportData: () => importExportApplicationService.exportData(),
      importData: async (payload) => {
        return importExportApplicationService.importData(payload)
      },
      exportOpml: () => opmlApplicationService.export(),
      previewOpml: (xml) => opmlApplicationService.preview(xml),
      importOpml: (xml, selectedIndexes) => opmlApplicationService.import(xml, selectedIndexes),
      listRules: () => ruleApplicationService.listRules(),
      createRule: (payload) => ruleApplicationService.createRule(payload),
      updateRule: (id, payload) => ruleApplicationService.updateRule(id, payload),
      deleteRule: (id) => ruleApplicationService.deleteRule(id),
      previewRuleHistory: (id) => ruleApplicationService.previewHistory(id),
      executeRuleHistory: (token) => ruleApplicationService.executeHistory(token),
      getEntryTags: (entryId) => ruleApplicationService.getTags(entryId),
      updateEntryTags: async (payload) => {
        if (payload.remove?.length) {
          await ruleApplicationService.removeTags(payload.entryId, payload.remove)
        }
        if (payload.add?.length) {
          return ruleApplicationService.addTags(payload.entryId, payload.add)
        }
        return ruleApplicationService.getTags(payload.entryId)
      },
      setEntryHidden: (payload) =>
        ruleApplicationService.setHidden(payload.entryId, payload.hidden),
      setClusterRepresentative: (payload) =>
        dedupApplicationService.setRepresentative(payload.clusterId, payload.entryId),
      splitClusterMember: (payload) =>
        dedupApplicationService.splitMember(payload.clusterId, payload.entryId),
      listAnnotations: (entryId) => annotationApplicationService.list(entryId),
      createNote: (payload) =>
        annotationApplicationService.createNote(payload.entryId, payload.content, payload.id),
      updateNote: (payload) =>
        annotationApplicationService.updateNote(
          payload.id,
          payload.content,
          payload.expectedUpdatedAt,
        ),
      deleteNote: (id) =>
        DBManager.runTrackedOperation(async () => {
          const note = await EntryAnnotationService.getNote(id)
          await annotationApplicationService.deleteNote(id)
          return note?.entryId
        }),
      createHighlight: (payload) => annotationApplicationService.createHighlight(payload),
      deleteHighlight: (id) =>
        DBManager.runTrackedOperation(async () => {
          const highlight = await EntryAnnotationService.getHighlight(id)
          await annotationApplicationService.deleteHighlight(id)
          return highlight?.entryId
        }),
      relocateHighlights: (entryId) => annotationApplicationService.relocate(entryId),
      listReadingQueue: (status, limit) => readingQueueApplicationService.list(status, limit),
      addToReadingQueue: (entryId) => readingQueueApplicationService.add(entryId),
      completeReadingQueue: (entryId) => readingQueueApplicationService.complete(entryId),
      removeFromReadingQueue: (entryId) => readingQueueApplicationService.remove(entryId),
      getReadingQueueStats: () => readingQueueApplicationService.stats(),
      renderEntryPdf: (payload) => pdfApplicationService.renderEntryPdf(payload),
      listDictionaryPacks: () => vocabApplicationService.listDictionaryPacks(),
      downloadDictionaryPack: (lang, options) =>
        vocabApplicationService.downloadDictionaryPack(lang, undefined, options),
      removeDictionaryPack: (lang) => vocabApplicationService.removeDictionaryPack(lang),
      lookupDictionaryWord: (term, lang) => vocabApplicationService.lookupWord(term, lang),
      listVocab: (query) => vocabApplicationService.list(query),
      getVocab: (id) => vocabApplicationService.get(id),
      saveVocabWord: (input) =>
        vocabApplicationService.saveWord(input, replicaCoordinator.isCatchingUp),
      addVocabContext: (vocabId, context) =>
        vocabApplicationService.addContext(vocabId, context, replicaCoordinator.isCatchingUp),
      updateVocab: (id, patch) => vocabApplicationService.update(id, patch),
      deleteVocab: (id) => vocabApplicationService.delete(id),
      listActiveVocabForEcho: (lang) => vocabApplicationService.listActiveForEcho(lang),
      listDueVocab: (query) => vocabApplicationService.listDueForReview(query),
      reviewVocab: (id, rating, options) => vocabApplicationService.review(id, rating, options),
      explainVocabInContext: (input, options) =>
        vocabApplicationService.explainInContext(input, options),
      exportVocab: (input) => vocabApplicationService.exportVocab(input),
      listXAccounts: () => xApplicationService.listAccountsWithHandleBackfill(),
      setPrimaryXAccount: (id) => xApplicationService.setPrimaryAccount(id),
      removeXAccount: (id) => xApplicationService.removeAccount(id),
      getXStatus: (id) => xApplicationService.getAccountStatus(id),
      saveXSession: (input) => xApplicationService.saveSession(input),
      clearXSession: (id) => xApplicationService.clearSession(id),
      listXLists: (options) => xApplicationService.listUserLists(options),
      getXCachedReplies: (entryId, options) =>
        xApplicationService.getCachedReplies(entryId, options),
      fetchXEntryReplies: (entryId, options) =>
        xApplicationService.fetchEntryReplies(entryId, options),
      fetchXEntryArticle: (entryId, options) =>
        xApplicationService.fetchEntryArticle(entryId, options),
      unfollowXUser: (input) => xApplicationService.unfollowUser(input),
      blockXUser: (input) => xApplicationService.blockUser(input),
      getRemoteIndexHtml: () => getRemoteClientHtml(),
      getRemoteAsset: (pathname) => getRemoteClientAsset(pathname),
    }
  }

  private deps: RemoteServerDependencies = this.createDefaultDependencies()

  start(options?: StartOptions): Promise<StartResult> {
    if (this.startPromise) return this.startPromise
    if (this.server) return Promise.resolve(this.status as RunningServerStatus)
    this.startPromise = this.startListening(options).finally(() => {
      this.startPromise = undefined
    })
    return this.startPromise
  }

  private async startListening(options?: StartOptions): Promise<StartResult> {
    const host = options?.host || REMOTE_SERVER_DEFAULT_HOST
    const port = options?.port ?? REMOTE_SERVER_DEFAULT_PORT
    this.deps = {
      ...this.createDefaultDependencies(),
      ...(options?.searchEntries ? { searchEntries: options.searchEntries } : {}),
      ...(options?.listAnnotationLibrary
        ? { listAnnotationLibrary: options.listAnnotationLibrary }
        : {}),
      ...(options?.loadFeedHistory ? { loadFeedHistory: options.loadFeedHistory } : {}),
      ...(options?.getTranslationConfig
        ? { getTranslationConfig: options.getTranslationConfig }
        : {}),
      ...(options?.setTranslationConfig
        ? { setTranslationConfig: options.setTranslationConfig }
        : {}),
      ...(options?.testTranslationConfig
        ? { testTranslationConfig: options.testTranslationConfig }
        : {}),
      ...(options?.translateSelection ? { translateSelection: options.translateSelection } : {}),
      ...(options?.getPersistedTranslation
        ? { getPersistedTranslation: options.getPersistedTranslation }
        : {}),
      ...(options?.generateTranslation ? { generateTranslation: options.generateTranslation } : {}),
      ...(options?.getTranslationGlossary
        ? { getTranslationGlossary: options.getTranslationGlossary }
        : {}),
      ...(options?.upsertTranslationGlossaryEntry
        ? { upsertTranslationGlossaryEntry: options.upsertTranslationGlossaryEntry }
        : {}),
      ...(options?.deleteTranslationGlossaryEntry
        ? { deleteTranslationGlossaryEntry: options.deleteTranslationGlossaryEntry }
        : {}),
      ...(options?.resetTranslationGlossaryPresets
        ? { resetTranslationGlossaryPresets: options.resetTranslationGlossaryPresets }
        : {}),
      ...(options?.retranslateEntryMatches
        ? { retranslateEntryMatches: options.retranslateEntryMatches }
        : {}),
      ...(options?.getSyncDelta ? { getSyncDelta: options.getSyncDelta } : {}),
      ...(options?.getSyncReadStates ? { getSyncReadStates: options.getSyncReadStates } : {}),
      ...(options?.getSyncBatchContent ? { getSyncBatchContent: options.getSyncBatchContent } : {}),
      ...(options?.getBootstrap ? { getBootstrap: options.getBootstrap } : {}),
      ...(options?.getCapabilities ? { getCapabilities: options.getCapabilities } : {}),
      ...(options?.getSettings ? { getSettings: options.getSettings } : {}),
      ...(options?.updateSettings ? { updateSettings: options.updateSettings } : {}),
      ...(options?.getSubscriptions ? { getSubscriptions: options.getSubscriptions } : {}),
      ...(options?.listEntries ? { listEntries: options.listEntries } : {}),
      ...(options?.getEntry ? { getEntry: options.getEntry } : {}),
      ...(options?.ensureEntryReadability
        ? { ensureEntryReadability: options.ensureEntryReadability }
        : {}),
      ...(options?.getAgentEntries ? { getAgentEntries: options.getAgentEntries } : {}),
      ...(options?.getAgentEntry ? { getAgentEntry: options.getAgentEntry } : {}),
      ...(options?.getAgentFeeds ? { getAgentFeeds: options.getAgentFeeds } : {}),
      ...(options?.updateAgentReadStatus
        ? { updateAgentReadStatus: options.updateAgentReadStatus }
        : {}),
      ...(options?.getCollections ? { getCollections: options.getCollections } : {}),
      ...(options?.getUnreadCounts ? { getUnreadCounts: options.getUnreadCounts } : {}),
      ...(options?.previewFeed ? { previewFeed: options.previewFeed } : {}),
      ...(options?.createSubscription ? { createSubscription: options.createSubscription } : {}),
      ...(options?.deleteSubscription ? { deleteSubscription: options.deleteSubscription } : {}),
      ...(options?.deleteSubscriptionsByTargets
        ? { deleteSubscriptionsByTargets: options.deleteSubscriptionsByTargets }
        : {}),
      ...(options?.updateSubscription ? { updateSubscription: options.updateSubscription } : {}),
      ...(options?.batchUpdateSubscriptions
        ? { batchUpdateSubscriptions: options.batchUpdateSubscriptions }
        : {}),
      ...(options?.updateReadStatus ? { updateReadStatus: options.updateReadStatus } : {}),
      ...(options?.updateEntryStar ? { updateEntryStar: options.updateEntryStar } : {}),
      ...(options?.refreshFeed ? { refreshFeed: options.refreshFeed } : {}),
      ...(options?.refreshAllFeeds ? { refreshAllFeeds: options.refreshAllFeeds } : {}),
      ...(options?.getRsshubConfig ? { getRsshubConfig: options.getRsshubConfig } : {}),
      ...(options?.setRsshubConfig ? { setRsshubConfig: options.setRsshubConfig } : {}),
      ...(options?.precheckRsshub ? { precheckRsshub: options.precheckRsshub } : {}),
      ...(options?.discover ? { discover: options.discover } : {}),
      ...(options?.exportData ? { exportData: options.exportData } : {}),
      ...(options?.importData ? { importData: options.importData } : {}),
      ...(options?.exportOpml ? { exportOpml: options.exportOpml } : {}),
      ...(options?.previewOpml ? { previewOpml: options.previewOpml } : {}),
      ...(options?.importOpml ? { importOpml: options.importOpml } : {}),
      ...(options?.listRules ? { listRules: options.listRules } : {}),
      ...(options?.createRule ? { createRule: options.createRule } : {}),
      ...(options?.updateRule ? { updateRule: options.updateRule } : {}),
      ...(options?.deleteRule ? { deleteRule: options.deleteRule } : {}),
      ...(options?.previewRuleHistory ? { previewRuleHistory: options.previewRuleHistory } : {}),
      ...(options?.executeRuleHistory ? { executeRuleHistory: options.executeRuleHistory } : {}),
      ...(options?.getEntryTags ? { getEntryTags: options.getEntryTags } : {}),
      ...(options?.updateEntryTags ? { updateEntryTags: options.updateEntryTags } : {}),
      ...(options?.setEntryHidden ? { setEntryHidden: options.setEntryHidden } : {}),
      ...(options?.setClusterRepresentative
        ? { setClusterRepresentative: options.setClusterRepresentative }
        : {}),
      ...(options?.splitClusterMember ? { splitClusterMember: options.splitClusterMember } : {}),
      ...(options?.listAnnotations ? { listAnnotations: options.listAnnotations } : {}),
      ...(options?.createNote ? { createNote: options.createNote } : {}),
      ...(options?.updateNote ? { updateNote: options.updateNote } : {}),
      ...(options?.deleteNote ? { deleteNote: options.deleteNote } : {}),
      ...(options?.createHighlight ? { createHighlight: options.createHighlight } : {}),
      ...(options?.deleteHighlight ? { deleteHighlight: options.deleteHighlight } : {}),
      ...(options?.relocateHighlights ? { relocateHighlights: options.relocateHighlights } : {}),
      ...(options?.listReadingQueue ? { listReadingQueue: options.listReadingQueue } : {}),
      ...(options?.addToReadingQueue ? { addToReadingQueue: options.addToReadingQueue } : {}),
      ...(options?.completeReadingQueue
        ? { completeReadingQueue: options.completeReadingQueue }
        : {}),
      ...(options?.removeFromReadingQueue
        ? { removeFromReadingQueue: options.removeFromReadingQueue }
        : {}),
      ...(options?.getReadingQueueStats
        ? { getReadingQueueStats: options.getReadingQueueStats }
        : {}),
      ...(options?.renderEntryPdf ? { renderEntryPdf: options.renderEntryPdf } : {}),
      ...(options?.listDictionaryPacks ? { listDictionaryPacks: options.listDictionaryPacks } : {}),
      ...(options?.downloadDictionaryPack
        ? { downloadDictionaryPack: options.downloadDictionaryPack }
        : {}),
      ...(options?.removeDictionaryPack
        ? { removeDictionaryPack: options.removeDictionaryPack }
        : {}),
      ...(options?.lookupDictionaryWord
        ? { lookupDictionaryWord: options.lookupDictionaryWord }
        : {}),
      ...(options?.listVocab ? { listVocab: options.listVocab } : {}),
      ...(options?.getVocab ? { getVocab: options.getVocab } : {}),
      ...(options?.saveVocabWord ? { saveVocabWord: options.saveVocabWord } : {}),
      ...(options?.addVocabContext ? { addVocabContext: options.addVocabContext } : {}),
      ...(options?.updateVocab ? { updateVocab: options.updateVocab } : {}),
      ...(options?.deleteVocab ? { deleteVocab: options.deleteVocab } : {}),
      ...(options?.listActiveVocabForEcho
        ? { listActiveVocabForEcho: options.listActiveVocabForEcho }
        : {}),
      ...(options?.listDueVocab ? { listDueVocab: options.listDueVocab } : {}),
      ...(options?.reviewVocab ? { reviewVocab: options.reviewVocab } : {}),
      ...(options?.explainVocabInContext
        ? { explainVocabInContext: options.explainVocabInContext }
        : {}),
      ...(options?.exportVocab ? { exportVocab: options.exportVocab } : {}),
      ...(options?.listXAccounts ? { listXAccounts: options.listXAccounts } : {}),
      ...(options?.setPrimaryXAccount ? { setPrimaryXAccount: options.setPrimaryXAccount } : {}),
      ...(options?.removeXAccount ? { removeXAccount: options.removeXAccount } : {}),
      ...(options?.getXStatus ? { getXStatus: options.getXStatus } : {}),
      ...(options?.saveXSession ? { saveXSession: options.saveXSession } : {}),
      ...(options?.clearXSession ? { clearXSession: options.clearXSession } : {}),
      ...(options?.listXLists ? { listXLists: options.listXLists } : {}),
      ...(options?.getXCachedReplies ? { getXCachedReplies: options.getXCachedReplies } : {}),
      ...(options?.fetchXEntryReplies ? { fetchXEntryReplies: options.fetchXEntryReplies } : {}),
      ...(options?.fetchXEntryArticle ? { fetchXEntryArticle: options.fetchXEntryArticle } : {}),
      ...(options?.unfollowXUser ? { unfollowXUser: options.unfollowXUser } : {}),
      ...(options?.blockXUser ? { blockXUser: options.blockXUser } : {}),
      ...(options?.getRemoteIndexHtml ? { getRemoteIndexHtml: options.getRemoteIndexHtml } : {}),
      ...(options?.getRemoteAsset ? { getRemoteAsset: options.getRemoteAsset } : {}),
    }

    const server = createServer((request, response) => {
      void createRequestHandler(
        this.deps,
        () => this.getStatus(),
        (incomingRequest, client) => this.handleSseConnect(incomingRequest, client),
        (event, changeSet) => this.broadcast(event, changeSet),
        (sessionId) => {
          for (const client of this.sseClients) {
            if (client.sessionId !== sessionId) continue
            this.cleanupSseClient(client)
            client.response.end()
          }
        },
      )(request, response).catch((error) => {
        if (response.headersSent) {
          response.end()
          return
        }
        if (writeCatchUpError(request, response, error)) return
        if (
          error instanceof AgentApplicationError ||
          error instanceof RemoteAuthError ||
          error instanceof SearchQueryError ||
          error instanceof ReplicaRequestError ||
          error instanceof RemoteSyncError
        ) {
          json(response, error.statusCode, {
            error: { code: error.code, message: error.message },
          })
          return
        }
        console.error("[RemoteServerManager] request failed")
        json(response, 500, { error: "REMOTE_REQUEST_FAILED" })
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, host, () => {
        server.off("error", reject)
        resolve()
      })
    })

    this.server = server
    const address = server.address() as AddressInfo
    this.status = {
      running: true,
      host,
      port: address.port,
      baseUrl: getBaseUrl(host, address.port),
    }
    if (!isLoopbackPeer(address.address) && host.toLowerCase() !== "localhost") {
      this.bonjour = startBonjourAdvertiser({
        serviceName: "Suhui",
        port: address.port,
        authRequired: remoteAuthService.isAuthEnabled(),
      })
    }

    return this.status
  }

  async stop() {
    if (this.startPromise) await this.startPromise.catch(() => undefined)
    this.bonjour?.stop()
    this.bonjour = undefined
    const currentServer = this.server
    this.server = null
    for (const client of this.sseClients) {
      this.cleanupSseClient(client)
      client.response.end()
    }

    if (currentServer) {
      await new Promise<void>((resolve, reject) => {
        currentServer.close((error) => {
          if (error) {
            reject(error)
            return
          }
          resolve()
        })
      })
    }

    this.status = {
      running: false,
      host: null,
      port: null,
      baseUrl: null,
    }
    this.deps = this.createDefaultDependencies()
    remoteAuthService.clearVolatileState()
  }

  getStatus(): RemoteServerStatus {
    return this.status
  }

  broadcast(event: RemoteEventName, payload: RemoteEventPayload = {}) {
    if (
      (event === "settings.updated" ||
        event === "annotations.updated" ||
        event === "reading-queue.updated" ||
        event === "vocab.updated") &&
      hasMainRuntime()
    ) {
      getMainRuntime().broadcastRemoteEvent?.(event, payload)
    }
    for (const client of this.sseClients) {
      if (event !== "translation.progress" || client.allowTranslation) {
        writeSseEvent(client.response, event, payload)
      }
    }
  }

  private handleSseConnect(request: IncomingMessage, client: SseClient) {
    const { response } = client
    response.statusCode = 200
    response.setHeader("Content-Type", "text/event-stream; charset=utf-8")
    response.setHeader("Cache-Control", "no-cache, no-transform")
    response.setHeader("Connection", "keep-alive")
    response.setHeader("X-Accel-Buffering", "no")
    this.sseClients.add(client)
    writeSseEvent(response, "ready", { connected: true })

    const heartbeat = setInterval(() => {
      writeSseEvent(response, "ping", {})
    }, 15000)
    this.sseHeartbeats.set(response, heartbeat)

    request.on("close", () => {
      this.cleanupSseClient(client)
      response.end()
    })
  }

  private cleanupSseClient(client: SseClient) {
    const { response } = client
    const heartbeat = this.sseHeartbeats.get(response)
    if (heartbeat) {
      clearInterval(heartbeat)
      this.sseHeartbeats.delete(response)
    }

    this.sseClients.delete(client)
  }
}

export const RemoteServerManager = new RemoteServerManagerStatic()
syncJournal.broadcast = (event) => RemoteServerManager.broadcast("replica.changed", event)
