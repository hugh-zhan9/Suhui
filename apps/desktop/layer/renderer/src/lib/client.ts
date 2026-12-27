import { scheduleSkipNextIndexedDbMigration } from "@suhui/database/db.desktop"
import type {
  GeneratedEntryTranslation,
  GenerateEntryTranslationInput,
  RetranslateEntryMatchesInput,
  RetranslateEntryMatchesResult,
  TranslationGlossaryInput,
  TranslationGlossaryState,
  TranslationProviderConfigInput,
  TranslationProviderConfigView,
} from "@suhui/shared/translation"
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
  VocabContextWithEntry,
  VocabDueQuery,
  VocabItemWithContexts,
  VocabReviewRating,
  XReplyItem,
} from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import type { IpcRenderer } from "electron"
import { createIpcProxy } from "electron-ipc-decorator/client"

import { clearDbScopedPersistedRendererState } from "~/store/utils/clear"

import type { IpcServices } from "../../../main/src/ipc"
import { clearRendererQueryCache } from "./query-client"

type DiscoverIpc = {
  getTrendingFeeds: (input: { language?: string; view?: number; limit?: number }) => Promise<any>
  rsshub: (input: {
    category?: string
    categories?: string
    lang?: string
    namespace?: string
  }) => Promise<any>
  rsshubAnalytics: (input: { lang?: string }) => Promise<any>
  rsshubRoute: (input: { route: string }) => Promise<any>
}

type TranslationIpc = {
  getConfig: () => Promise<TranslationProviderConfigView>
  setConfig: (input: TranslationProviderConfigInput) => Promise<TranslationProviderConfigView>
  testConfig: () => Promise<{ translatedText: string }>
  generate: (input: GenerateEntryTranslationInput) => Promise<GeneratedEntryTranslation>
  getGlossary: () => Promise<TranslationGlossaryState>
  upsertGlossaryEntry: (input: TranslationGlossaryInput) => Promise<TranslationGlossaryState>
  deleteGlossaryEntry: (input: { id: string }) => Promise<TranslationGlossaryState>
  resetBuiltInGlossary: () => Promise<TranslationGlossaryState>
  retranslateMatches: (
    input: RetranslateEntryMatchesInput,
  ) => Promise<RetranslateEntryMatchesResult>
}

export type VocabIpc = {
  listDictionaryPacks: () => Promise<RuntimeDictionaryPackStatus[]>
  getDictionaryPackStatus: (lang: string) => Promise<RuntimeDictionaryPackStatus>
  downloadDictionaryPack: (
    lang: string,
    options?: { urlOverride?: string; filterCore?: boolean },
  ) => Promise<RuntimeDictionaryPackStatus>
  importDictionaryPack: (
    lang: string,
    filePath: string,
    options?: { filterCore?: boolean; version?: string },
  ) => Promise<RuntimeDictionaryPackStatus>
  pickAndImportDictionaryPack: (
    lang?: string,
    options?: { filterCore?: boolean; version?: string },
  ) => Promise<RuntimePickAndImportDictionaryPackResult>
  removeDictionaryPack: (lang: string) => Promise<boolean>
  lookupWord: (term: string, lang?: string) => Promise<RuntimeVocabLookupResult>
  list: (query?: RuntimeVocabListInput) => Promise<RuntimeVocabListPageResult>
  get: (id: string) => Promise<VocabItemWithContexts | null>
  saveWord: (input: RuntimeSaveWordInput) => Promise<RuntimeSaveWordResult>
  addContext: (vocabId: string, context: RuntimeVocabContextInput) => Promise<VocabContextWithEntry>
  update: (id: string, patch: RuntimeUpdateVocabInput) => Promise<VocabItemWithContexts>
  delete: (id: string) => Promise<boolean>
  listActiveForEcho: (lang?: string) => Promise<RuntimeVocabEchoItem[]>
  listDueForReview: (query?: VocabDueQuery) => Promise<RuntimeVocabDueReviewItem[]>
  review: (
    id: string,
    rating: VocabReviewRating,
    options?: RuntimeReviewVocabOptions,
  ) => Promise<RuntimeReviewVocabResult>
  explainInContext: (
    input: RuntimeVocabExplainInContextInput,
  ) => Promise<RuntimeVocabExplainInContextResult>
  exportVocab: (input: RuntimeExportVocabInput) => Promise<RuntimeExportVocabResult>
}

export type XIpc = {
  getAccountStatus: () => Promise<RuntimeXAccountStatus>
  openLoginWindow: (options?: {
    clearExistingCookies?: boolean
  }) => Promise<RuntimeXLoginWindowResult>
  saveSession: (input: RuntimeXSaveSessionInput) => Promise<RuntimeXAccountStatus>
  clearSession: () => Promise<RuntimeXAccountStatus>
  listUserLists: () => Promise<RuntimeXListSummary[]>
  previewSource: (
    input: string,
    options?: RuntimeXFetchSourceEntriesOptions,
  ) => Promise<RuntimeXPreviewSourceResult>
  getCachedReplies: (
    entryId: string,
    options?: { orderBy?: RuntimeXReplyOrderBy },
  ) => Promise<XReplyItem[]>
  fetchEntryReplies: (
    entryId: string,
    options?: RuntimeXFetchEntryRepliesOptions,
  ) => Promise<XReplyItem[]>
  fetchEntryArticle: (
    entryId: string,
    options?: RuntimeXFetchEntryArticleOptions,
  ) => Promise<RuntimeXArticleHydrateResult>
  blockUser: (input: RuntimeXBlockUserInput) => Promise<RuntimeXBlockResult>
  unfollowUser: (input: RuntimeXUnfollowUserInput) => Promise<RuntimeXUnfollowResult>
}

export const DICTIONARY_DOWNLOAD_PROGRESS_CHANNEL = "vocab:dictionary-download-progress"

export type RendererDbConfigView = {
  dbType: "postgres"
  dbConn: string
  dbUser: string
  dbPasswordMasked: string
  effectiveSource: "env" | "store-override"
  overrideActive: boolean
  envSource?: string
  envCandidates: string[]
}

export type RendererDbSwitchInput = {
  dbConn: string
  dbUser: string
  dbPassword?: string
}

type AppDbConfigIpc = {
  getDbConfig?: () => Promise<RendererDbConfigView> | RendererDbConfigView
  resetDbConfigOverride?: () => Promise<unknown> | unknown
  setDbConfig?: (input: RendererDbSwitchInput) => Promise<unknown> | unknown
  updateDbConfig?: (input: RendererDbSwitchInput) => Promise<unknown> | unknown
  switchDbConfig?: (input: RendererDbSwitchInput) => Promise<unknown> | unknown
}

export const ipcServices = createIpcProxy<
  IpcServices & { discover: DiscoverIpc; translation: TranslationIpc; vocab: VocabIpc; x: XIpc }
>(window.electron?.ipcRenderer as unknown as IpcRenderer)

export const vocabClient = runtimeClient.vocab
export const xClient = runtimeClient.x

const getDbConfigIpc = () => (ipcServices?.app ?? undefined) as AppDbConfigIpc | undefined

const resolveDbSwitchMethod = () => {
  const appIpc = getDbConfigIpc()
  return appIpc?.switchDbConfig ?? appIpc?.updateDbConfig ?? appIpc?.setDbConfig
}

export const canSwitchRendererDbConfig = () => Boolean(resolveDbSwitchMethod())

export const getRendererDbConfig = async (): Promise<RendererDbConfigView | null> => {
  const config = await getDbConfigIpc()?.getDbConfig?.()
  return (config ?? null) as RendererDbConfigView | null
}

export const switchRendererDbConfig = async (input: RendererDbSwitchInput) => {
  const switchMethod = resolveDbSwitchMethod()
  if (!switchMethod) {
    throw new Error("Current build does not support runtime database switching yet.")
  }
  return await switchMethod(input)
}

export const resetRendererDbConfigOverride = async () => {
  const resetMethod = getDbConfigIpc()?.resetDbConfigOverride
  if (!resetMethod) {
    throw new Error("Current build does not support resetting the runtime database override yet.")
  }
  return await resetMethod()
}

export const resetRendererAfterDatabaseSwitch = async () => {
  await clearRendererQueryCache()
  clearDbScopedPersistedRendererState()
  scheduleSkipNextIndexedDbMigration()
  window.location.reload()
}
