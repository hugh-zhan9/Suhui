import { createHash } from "node:crypto"

import { EntryService } from "@suhui/database/services/entry"
import { SubscriptionService } from "@suhui/database/services/subscription"
import { TranslationService } from "@suhui/database/services/translation"
import type {
  EntryTranslationProgress,
  GeneratedEntryTranslation,
  GenerateEntryTranslationInput,
  RetranslateEntryMatchesInput,
  RetranslateEntryMatchesResult,
  SupportedActionLanguage,
  TranslateTextInput,
  TranslateTextResult,
  TranslationGlossaryInput,
  TranslationGlossaryState,
  TranslationProviderConfigInput,
  TranslationProviderConfigView,
} from "@suhui/shared"

import { isReplica } from "~/application/sync/replica-config"
import { HubOfflineError, replicaCoordinator } from "~/application/sync/replica-coordinator"
import type { StoredTranslationProviderConfig } from "~/lib/store"
import { store } from "~/lib/store"
import { DBManager } from "~/manager/db"
import { isLocalSecretCipher } from "~/runtime/local-secret"
import { getMainRuntime } from "~/runtime/registry"

import { recordSettings } from "../sync/sync-bridge"
import type { TranslationTrace } from "./diagnostics"
import { createTranslationTrace, logTranslation, translationErrorKind } from "./diagnostics"
import {
  deleteGlossaryEntry,
  getGlossaryEntries,
  getGlossaryState,
  matchesGlossaryTerm,
  resetBuiltInGlossary,
  selectGlossaryForTexts,
  TranslationInputError,
  upsertGlossaryEntry,
} from "./glossary"
import {
  createHtmlTranslationPlan,
  decodeHtmlEntities,
  planSelectiveBlockRetranslation,
  splitTranslationParagraph,
} from "./html"
import type { TranslationProviderRuntimeConfig, TranslationRequestContext } from "./provider"
import { translateParagraphGroup, translateTexts } from "./provider"
import type { SavedTranslationBatch } from "./reader-session"
import { ReaderTranslationSession, TRANSLATION_PLAN_VERSION } from "./reader-session"
import { groupParagraphs, TranslationRequestPool } from "./request-pool"
import { computeTranslationSourceHash } from "./source-hash"

export { TranslationInputError }

const DEFAULT_CONFIG: StoredTranslationProviderConfig = {
  provider: "deepl",
  deepl: {
    baseUrl: "https://api-free.deepl.com",
  },
  openAICompatible: {
    baseUrl: "https://api.openai.com/v1",
    model: "",
    apiProtocol: "chat-completions",
  },
}

const SUPPORTED_LANGUAGES = new Set(["en", "ja", "zh-CN", "zh-TW", "fr-FR"])
const fetchTranslation: typeof globalThis.fetch = (input, init) =>
  getMainRuntime().fetchTranslation(input, init)

const isLoopbackHostname = (hostname: string) => {
  const normalized = hostname.toLowerCase().replace(/\.$/, "")
  return (
    normalized === "localhost" ||
    normalized === "[::1]" ||
    normalized === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  )
}

const normalizeBaseUrl = (value: string) => {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new TranslationInputError("翻译服务 Base URL 无效")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TranslationInputError("翻译服务 Base URL 必须使用 HTTP 或 HTTPS")
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new TranslationInputError("在线翻译服务必须使用 HTTPS；HTTP 仅允许本机回环地址")
  }
  if (url.username || url.password) {
    throw new TranslationInputError("翻译服务 Base URL 不得包含用户名或密码")
  }
  url.hash = ""
  url.search = ""
  return url.toString().replace(/\/$/, "")
}

const encrypt = (value: string) => {
  if (!getMainRuntime().isSecretEncryptionAvailable()) {
    throw new Error("当前系统无法安全保存翻译服务 API Key")
  }
  return getMainRuntime().encryptSecret(value)
}

const decrypt = (value?: string | null) => {
  if (!value) return ""
  if (!getMainRuntime().isSecretEncryptionAvailable()) {
    throw new Error("当前系统无法读取翻译服务 API Key")
  }
  return getMainRuntime().decryptSecret(value)
}

const getStoredConfig = (): StoredTranslationProviderConfig => {
  const stored = store.get("translationProviderConfig")
  return {
    provider: stored?.provider ?? DEFAULT_CONFIG.provider,
    deepl: { ...DEFAULT_CONFIG.deepl, ...stored?.deepl },
    openAICompatible: {
      ...DEFAULT_CONFIG.openAICompatible,
      ...stored?.openAICompatible,
    },
  }
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

const sourceHash = computeTranslationSourceHash

export { computeTranslationSourceHash }

const configHash = (config: StoredTranslationProviderConfig) =>
  config.provider === "deepl"
    ? hash({
        provider: config.provider,
        baseUrl: config.deepl.baseUrl,
        encryptedApiKey: config.deepl.encryptedApiKey ?? null,
      })
    : hash({
        provider: config.provider,
        baseUrl: config.openAICompatible.baseUrl,
        encryptedApiKey: config.openAICompatible.encryptedApiKey ?? null,
        model: config.openAICompatible.model,
        apiProtocol: config.openAICompatible.apiProtocol ?? "chat-completions",
      })

const toView = (config: StoredTranslationProviderConfig): TranslationProviderConfigView => ({
  provider: config.provider,
  deepl: {
    baseUrl: config.deepl.baseUrl,
    hasApiKey: !!config.deepl.encryptedApiKey,
  },
  openAICompatible: {
    baseUrl: config.openAICompatible.baseUrl,
    hasApiKey: !!config.openAICompatible.encryptedApiKey,
    model: config.openAICompatible.model,
    apiProtocol: config.openAICompatible.apiProtocol ?? "chat-completions",
  },
})

const decryptAndMigrateApiKey = (
  provider: "deepl" | "openAICompatible",
  config: StoredTranslationProviderConfig,
) => {
  const cipher = config[provider].encryptedApiKey
  if (!cipher) return ""
  const plain = decrypt(cipher)
  if (plain && !isLocalSecretCipher(cipher)) {
    try {
      const migratedCipher = encrypt(plain)
      const latest = getStoredConfig()
      if (latest[provider].encryptedApiKey === cipher) {
        store.set("translationProviderConfig", {
          ...latest,
          [provider]: {
            ...latest[provider],
            encryptedApiKey: migratedCipher,
          },
        })
        config[provider].encryptedApiKey = migratedCipher
      }
    } catch {
      // Best-effort migration: never break an active translation request.
    }
  }
  return plain
}

const runtimeConfig = (
  config: StoredTranslationProviderConfig,
): TranslationProviderRuntimeConfig =>
  config.provider === "deepl"
    ? {
        provider: "deepl",
        baseUrl: normalizeBaseUrl(config.deepl.baseUrl),
        apiKey: decryptAndMigrateApiKey("deepl", config),
      }
    : {
        provider: "openai-compatible",
        baseUrl: normalizeBaseUrl(config.openAICompatible.baseUrl),
        apiKey: decryptAndMigrateApiKey("openAICompatible", config),
        model: config.openAICompatible.model,
        apiProtocol: config.openAICompatible.apiProtocol ?? "chat-completions",
      }

type TranslationProgressCallback = (progress: EntryTranslationProgress) => void

type EntryTranslationMeta = {
  articleTitle?: string
  feedId?: string
  category?: string
}

const resolveFeedCategory = async (feedId?: string | null): Promise<string | undefined> => {
  const normalizedFeedId = feedId?.trim()
  if (!normalizedFeedId) return undefined
  try {
    const subscriptions = await SubscriptionService.getSubscriptionAll()
    const matched = subscriptions.find(
      (sub) => sub.type === "feed" && sub.feedId === normalizedFeedId && sub.category?.trim(),
    )
    return matched?.category?.trim() || undefined
  } catch {
    return undefined
  }
}

const resolveEntryTranslationMeta = async (entry?: {
  title?: string | null
  feedId?: string | null
}): Promise<EntryTranslationMeta> => {
  const articleTitle = entry?.title
    ? decodeHtmlEntities(entry.title).replace(/\s+/g, " ").trim() || undefined
    : undefined
  const feedId = entry?.feedId?.trim() || undefined
  const category = await resolveFeedCategory(feedId)
  return {
    ...(articleTitle ? { articleTitle } : {}),
    ...(feedId ? { feedId } : {}),
    ...(category ? { category } : {}),
  }
}

const normalizeMatchText = (value: string) => value.replace(/\s+/g, " ").trim()

const matchesSelectedParagraph = (plainText: string, selectedNormalized: string): boolean => {
  const normalized = normalizeMatchText(plainText)
  if (!normalized || !selectedNormalized) return false
  if (normalized === selectedNormalized) return true
  const lower = normalized.toLowerCase()
  const targetLower = selectedNormalized.toLowerCase()
  if (lower.includes(targetLower)) return true
  return lower.length >= 8 && targetLower.includes(lower)
}

export class EntryTranslationApplicationService {
  private queues = new Map<string, Promise<unknown>>()
  private retryJobs = new Map<string, Set<Promise<GeneratedEntryTranslation>>>()
  private pools = new Map<string, TranslationRequestPool>()
  private pauses = 0
  private readerSessions = new Map<string, ReaderTranslationSession>()
  private configurationBarrier: Promise<void> = Promise.resolve()

  constructor() {
    let release: (() => void) | undefined
    DBManager.registerCutoverParticipant("translation", {
      quiesce: async () => {
        release = await this.pauseForDatabaseChange()
      },
      resume: () => {
        release?.()
        release = undefined
      },
    })
  }

  async pauseForDatabaseChange() {
    this.pauses += 1
    await Promise.allSettled(this.activeJobs())
    this.readerSessions.clear()
    this.pools.clear()
    return () => {
      this.pauses -= 1
    }
  }

  private activeJobs() {
    return [...this.queues.values(), ...[...this.retryJobs.values()].flatMap((jobs) => [...jobs])]
  }

  private cleanupUnusedPools() {
    for (const poolKey of this.pools.keys()) {
      if (
        !this.queues.has(poolKey) &&
        !this.retryJobs.has(poolKey) &&
        ![...this.readerSessions.values()].some(
          (session) => `${session.input.entryId}:${session.input.language}` === poolKey,
        )
      ) {
        this.pools.delete(poolKey)
      }
    }
  }

  getConfig(): TranslationProviderConfigView {
    return toView(getStoredConfig())
  }

  getGlossary(): TranslationGlossaryState {
    return getGlossaryState()
  }

  async upsertGlossaryEntry(input: TranslationGlossaryInput): Promise<TranslationGlossaryState> {
    const { entries, upsert } = upsertGlossaryEntry(input)
    await recordSettings({ translationGlossary: { upsert } })
    return { entries }
  }

  async deleteGlossaryEntry(id: string): Promise<TranslationGlossaryState> {
    const result = deleteGlossaryEntry(id)
    await recordSettings({ translationGlossary: { deleteId: id.trim() } })
    return result
  }

  async resetBuiltInGlossary(): Promise<TranslationGlossaryState> {
    const result = resetBuiltInGlossary()
    await recordSettings({ translationGlossary: { resetPresets: true } })
    return result
  }

  async getPersistedTranslation(
    entryId: string,
    language: SupportedActionLanguage,
    target: "content" | "readabilityContent" = "content",
  ) {
    return DBManager.runTrackedOperation(async () => {
      if (!SUPPORTED_LANGUAGES.has(language)) throw new TranslationInputError("不支持的目标语言")
      const [entry] = await EntryService.getEntryMany([entryId])
      if (!entry) return null

      const currentSourceHash = sourceHash(entry)
      const row = await TranslationService.getTranslation(entryId, language)
      const cached = row?.sourceHash === currentSourceHash ? row : undefined
      const result = {
        entryId,
        language,
        title: cached?.title ?? null,
        description: cached?.description ?? null,
        content: cached?.content ?? null,
        readabilityContent: cached?.readabilityContent ?? null,
      }
      if (cached && (cached[target] || (!entry[target] && cached.title))) {
        const totalBatches = createHtmlTranslationPlan(entry[target] ?? "").batches.length
        return { ...result, complete: true, completedBatches: totalBatches, totalBatches }
      }

      const saved = await TranslationService.getBatches(
        entryId,
        language,
        currentSourceHash,
        TRANSLATION_PLAN_VERSION,
      )
      if (saved.length === 0) {
        if (!cached) return null
        const totalBatches = createHtmlTranslationPlan(entry[target] ?? "").batches.length
        return { ...result, complete: false, completedBatches: 0, totalBatches }
      }

      const session = new ReaderTranslationSession(
        "",
        { entryId, language, target },
        currentSourceHash,
        "",
        entry,
        result,
        saved,
        async () => {},
        new TranslationRequestPool(),
      )
      const { batchState: _batchState, ...fields } = session.snapshot()
      const { completedBatches, totalBatches } = session.state
      return { ...fields, complete: false, completedBatches, totalBatches }
    })
  }

  async setConfig(input: TranslationProviderConfigInput): Promise<TranslationProviderConfigView> {
    if (
      typeof input?.deepl?.baseUrl !== "string" ||
      typeof input.openAICompatible?.baseUrl !== "string" ||
      typeof input.openAICompatible.model !== "string" ||
      (input.deepl.apiKey !== undefined && typeof input.deepl.apiKey !== "string") ||
      (input.openAICompatible.apiKey !== undefined &&
        typeof input.openAICompatible.apiKey !== "string")
    ) {
      throw new TranslationInputError("翻译服务配置不完整")
    }
    if (input.provider !== "deepl" && input.provider !== "openai-compatible") {
      throw new TranslationInputError("不支持的翻译服务")
    }
    if (
      input.openAICompatible.apiProtocol !== undefined &&
      input.openAICompatible.apiProtocol !== "chat-completions" &&
      input.openAICompatible.apiProtocol !== "responses"
    ) {
      throw new TranslationInputError("不支持的在线 AI API 协议")
    }
    const activeJobs = this.activeJobs()
    const update = this.configurationBarrier.then(async () => {
      await Promise.allSettled(activeJobs)
      const current = getStoredConfig()
      const deeplBaseUrl = input.deepl.baseUrl.trim()
        ? normalizeBaseUrl(input.deepl.baseUrl)
        : current.deepl.baseUrl
      const aiBaseUrl = input.openAICompatible.baseUrl.trim()
        ? normalizeBaseUrl(input.openAICompatible.baseUrl)
        : current.openAICompatible.baseUrl
      const next: StoredTranslationProviderConfig = {
        provider: input.provider,
        deepl: {
          baseUrl: deeplBaseUrl,
          encryptedApiKey: input.deepl.apiKey?.trim()
            ? encrypt(input.deepl.apiKey.trim())
            : new URL(deeplBaseUrl).origin === new URL(current.deepl.baseUrl).origin
              ? current.deepl.encryptedApiKey
              : undefined,
        },
        openAICompatible: {
          baseUrl: aiBaseUrl,
          encryptedApiKey: input.openAICompatible.apiKey?.trim()
            ? encrypt(input.openAICompatible.apiKey.trim())
            : new URL(aiBaseUrl).origin === new URL(current.openAICompatible.baseUrl).origin
              ? current.openAICompatible.encryptedApiKey
              : undefined,
          model: input.openAICompatible.model.trim(),
          apiProtocol: input.openAICompatible.apiProtocol ?? "chat-completions",
        },
      }
      if (next.provider === "openai-compatible" && !next.openAICompatible.model) {
        throw new TranslationInputError("在线 AI 模型不能为空")
      }
      store.set("translationProviderConfig", next)
      return next
    })
    this.configurationBarrier = update.then(
      () => {},
      () => {},
    )
    return toView(await update)
  }

  async testConfig() {
    const translated = await translateTexts(
      runtimeConfig(getStoredConfig()),
      ["Hello"],
      "zh-CN",
      fetchTranslation,
      createTranslationTrace("config-test"),
    )
    return { translatedText: translated[0] ?? "" }
  }

  async translateText(input: TranslateTextInput): Promise<TranslateTextResult> {
    if (typeof input?.text !== "string" || !input.text.trim()) {
      throw new TranslationInputError("待翻译文本不能为空")
    }
    if (input.text.length > 20_000)
      throw new TranslationInputError("待翻译文本不能超过 20,000 个字符")
    if (!SUPPORTED_LANGUAGES.has(input.language))
      throw new TranslationInputError("不支持的目标语言")

    let articleTitle =
      typeof input.articleTitle === "string" && input.articleTitle.trim()
        ? decodeHtmlEntities(input.articleTitle).replace(/\s+/g, " ").trim()
        : undefined
    let feedId = typeof input.feedId === "string" ? input.feedId.trim() || undefined : undefined
    let category =
      typeof input.category === "string" ? input.category.trim() || undefined : undefined

    if (
      typeof input.entryId === "string" &&
      input.entryId.trim() &&
      (!articleTitle || !feedId || !category)
    ) {
      try {
        const [entry] = await EntryService.getEntryMany([input.entryId.trim()])
        if (entry) {
          if (!articleTitle && entry.title) {
            articleTitle = decodeHtmlEntities(entry.title).replace(/\s+/g, " ").trim() || undefined
          }
          if (!feedId && entry.feedId) {
            feedId = entry.feedId.trim() || undefined
          }
        }
      } catch {
        // Metadata enrichment is best-effort and must not block selection translation.
      }
    }
    if (feedId && !category) {
      category = await resolveFeedCategory(feedId)
    }

    const glossary = selectGlossaryForTexts(getGlossaryEntries(), [input.text], {
      language: input.language,
      feedId,
      category,
    })
    const requestContext: TranslationRequestContext | undefined =
      articleTitle || glossary.length > 0
        ? {
            ...(articleTitle ? { articleTitle } : {}),
            ...(glossary.length > 0 ? { glossary } : {}),
          }
        : undefined

    const translated = await translateTexts(
      runtimeConfig(getStoredConfig()),
      [input.text],
      input.language,
      fetchTranslation,
      createTranslationTrace("selection"),
      requestContext,
    )
    return { translatedText: translated[0] ?? "" }
  }

  generate(
    input: GenerateEntryTranslationInput,
    onProgress?: TranslationProgressCallback,
  ): Promise<GeneratedEntryTranslation> {
    if (this.pauses) throw new Error("数据库维护中，请稍后继续翻译")
    if (input?.withContent !== undefined && typeof input.withContent !== "boolean") {
      throw new TranslationInputError("翻译正文选项必须为布尔值")
    }
    if (input?.force !== undefined && typeof input.force !== "boolean")
      throw new TranslationInputError("重新翻译参数无效")
    if (input?.force === true && (!input.withContent || input.retry))
      throw new TranslationInputError("重新翻译参数无效")
    if (typeof input?.entryId !== "string" || !input.entryId.trim()) {
      throw new TranslationInputError("待翻译文章 ID 不能为空")
    }
    if (
      input.requestId !== undefined &&
      (typeof input.requestId !== "string" ||
        !input.requestId.trim() ||
        input.requestId.length > 128)
    ) {
      throw new TranslationInputError("翻译 requestId 无效")
    }
    if (!SUPPORTED_LANGUAGES.has(input.language))
      throw new TranslationInputError("不支持的目标语言")
    if (input.target !== "content" && input.target !== "readabilityContent") {
      throw new TranslationInputError("不支持的翻译正文类型")
    }
    if (
      input.retry !== undefined &&
      (!input.withContent ||
        typeof input.retry?.sessionId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(input.retry.sessionId) ||
        typeof input.retry.batchId !== "string" ||
        !/^(?:title|content|readabilityContent):[1-9]\d*$/.test(input.retry.batchId))
    ) {
      throw new TranslationInputError("翻译重试参数无效")
    }
    const { configurationBarrier } = this
    const trace: TranslationTrace = {
      ...createTranslationTrace("article", input.entryId),
      target: input.target,
      scope: input.withContent ? "reader" : "list",
    }
    const queuedAt = performance.now()
    logTranslation(trace, "job.queued")
    const key = `${input.entryId}:${input.language}`
    const previous = this.queues.get(key) ?? Promise.resolve(null)
    const dependencies = [previous, ...(input.retry ? [] : (this.retryJobs.get(key) ?? []))]
    const job = DBManager.runTrackedOperation(async () => {
      await Promise.allSettled(dependencies)
      logTranslation(trace, "job.waiting_configuration", {
        queueMs: Math.round(performance.now() - queuedAt),
      })
      await configurationBarrier
      logTranslation(trace, "job.started", {
        queueMs: Math.round(performance.now() - queuedAt),
        proxyMode: store.get("proxy") ? "custom" : "system",
      })
      if (isReplica()) {
        try {
          return await replicaCoordinator.proxy<GeneratedEntryTranslation>(
            `/api/entries/${encodeURIComponent(input.entryId)}/translation`,
            input,
          )
        } catch (error) {
          const config = this.getConfig()
          const localKey =
            config.provider === "deepl" ? config.deepl.hasApiKey : config.openAICompatible.hasApiKey
          if (!(error instanceof HubOfflineError) || !localKey) throw error
        }
      }
      const result = await this.generateNow(input, onProgress, trace)
      logTranslation(
        trace,
        result.batchState?.failedBatches.length ? "job.partial" : "job.completed",
        {
          elapsedMs: Math.round(performance.now() - queuedAt),
        },
      )
      return result
    })
      .catch((error: unknown) => {
        logTranslation(trace, "job.failed", {
          elapsedMs: Math.round(performance.now() - queuedAt),
          errorKind: translationErrorKind(error),
        })
        if (error instanceof Error && !error.message.includes(trace.traceId)) {
          const ErrorType = error instanceof TranslationInputError ? TranslationInputError : Error
          throw new ErrorType(`${error.message}\n诊断 ID：${trace.traceId}`, { cause: error })
        }
        throw error
      })
      .finally(() => {
        if (this.queues.get(key) === job) this.queues.delete(key)
        const retries = this.retryJobs.get(key)
        retries?.delete(job)
        if (!retries?.size) this.retryJobs.delete(key)
        this.cleanupUnusedPools()
      })
    if (input.retry) {
      const retries = this.retryJobs.get(key) ?? new Set()
      retries.add(job)
      this.retryJobs.set(key, retries)
    } else this.queues.set(key, job)
    return job
  }

  retranslateMatches(
    input: RetranslateEntryMatchesInput,
    onProgress?: TranslationProgressCallback,
  ): Promise<RetranslateEntryMatchesResult> {
    if (this.pauses) throw new Error("数据库维护中，请稍后继续翻译")
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TranslationInputError("局部重译参数无效")
    }
    if (typeof input.entryId !== "string" || !input.entryId.trim()) {
      throw new TranslationInputError("待翻译文章 ID 不能为空")
    }
    if (
      input.requestId !== undefined &&
      (typeof input.requestId !== "string" ||
        !input.requestId.trim() ||
        input.requestId.length > 128)
    ) {
      throw new TranslationInputError("翻译 requestId 无效")
    }
    if (!SUPPORTED_LANGUAGES.has(input.language)) {
      throw new TranslationInputError("不支持的目标语言")
    }
    if (input.target !== "content" && input.target !== "readabilityContent") {
      throw new TranslationInputError("不支持的翻译正文类型")
    }
    if (input.matchTerm !== undefined && typeof input.matchTerm !== "string") {
      throw new TranslationInputError("匹配术语格式无效")
    }
    if (
      input.selectedParagraphText !== undefined &&
      typeof input.selectedParagraphText !== "string"
    ) {
      throw new TranslationInputError("选中段落文本格式无效")
    }
    if (!input.matchTerm?.trim() && !input.selectedParagraphText?.trim()) {
      throw new TranslationInputError("请至少提供匹配术语或选中段落文本")
    }

    const { configurationBarrier } = this
    const trace: TranslationTrace = {
      ...createTranslationTrace("article", input.entryId),
      target: input.target,
      scope: "reader",
    }
    const queuedAt = performance.now()
    logTranslation(trace, "job.queued")
    const key = `${input.entryId}:${input.language}`
    const previous = this.queues.get(key) ?? Promise.resolve(null)
    const dependencies = [previous, ...(this.retryJobs.get(key) ?? [])]
    const job = DBManager.runTrackedOperation(async () => {
      await Promise.allSettled(dependencies)
      logTranslation(trace, "job.waiting_configuration", {
        queueMs: Math.round(performance.now() - queuedAt),
      })
      await configurationBarrier
      logTranslation(trace, "job.started", {
        queueMs: Math.round(performance.now() - queuedAt),
        proxyMode: store.get("proxy") ? "custom" : "system",
      })
      const result = await this.retranslateMatchesNow(input, onProgress, trace)
      logTranslation(
        trace,
        result.translation.batchState?.failedBatches.length ? "job.partial" : "job.completed",
        {
          elapsedMs: Math.round(performance.now() - queuedAt),
        },
      )
      return result
    })
      .catch((error: unknown) => {
        logTranslation(trace, "job.failed", {
          elapsedMs: Math.round(performance.now() - queuedAt),
          errorKind: translationErrorKind(error),
        })
        if (error instanceof Error && !error.message.includes(trace.traceId)) {
          const ErrorType = error instanceof TranslationInputError ? TranslationInputError : Error
          throw new ErrorType(`${error.message}\n诊断 ID：${trace.traceId}`, { cause: error })
        }
        throw error
      })
      .finally(() => {
        if (this.queues.get(key) === job) this.queues.delete(key)
        this.cleanupUnusedPools()
      })
    this.queues.set(key, job)
    return job
  }

  private async generateNow(
    input: GenerateEntryTranslationInput,
    onProgress?: TranslationProgressCallback,
    trace: TranslationTrace = createTranslationTrace("article", input.entryId),
  ): Promise<GeneratedEntryTranslation> {
    logTranslation(trace, "source.loading")
    const [entry] = await EntryService.getEntryMany([input.entryId])
    if (!entry) throw new TranslationInputError("待翻译文章不存在")

    const storedConfig = getStoredConfig()
    const currentSourceHash = sourceHash(entry)
    const currentConfigHash = configHash(storedConfig)
    logTranslation(trace, "cache.reading")
    const cached = await TranslationService.getTranslation(input.entryId, input.language)
    const cacheIsCurrent = cached?.sourceHash === currentSourceHash
    const result: GeneratedEntryTranslation = {
      entryId: input.entryId,
      language: input.language,
      title: cacheIsCurrent ? (cached.title ?? null) : null,
      description: cacheIsCurrent ? (cached.description ?? null) : null,
      content: cacheIsCurrent ? (cached.content ?? null) : null,
      readabilityContent: cacheIsCurrent ? (cached.readabilityContent ?? null) : null,
    }
    if (input.force) {
      for (const [id, session] of this.readerSessions) {
        if (session.input.entryId === input.entryId && session.input.language === input.language)
          this.readerSessions.delete(id)
      }
      await TranslationService.clearBatches(
        input.entryId,
        input.language,
        currentSourceHash,
        input.target,
      )
      result.title = null
      result[input.target] = null
      await TranslationService.replaceTranslation({
        ...result,
        sourceHash: currentSourceHash,
        configHash: currentConfigHash,
      })
    }
    if (
      input.withContent &&
      !input.retry &&
      (result.title || !entry.title?.trim()) &&
      (result[input.target] || !entry[input.target]?.trim())
    ) {
      logTranslation(trace, "cache.reused")
      return result
    }
    if (input.withContent) {
      return this.generateReader(
        input,
        result,
        entry,
        currentSourceHash,
        currentConfigHash,
        storedConfig,
        onProgress,
        trace,
      )
    }
    const fields = ["title", "description"] as const
    const needsTextTranslation = fields.some((field) => !result[field] && !!entry[field]?.trim())
    if (!needsTextTranslation) {
      logTranslation(trace, "cache.reused")
      if (cached && !cacheIsCurrent) {
        await TranslationService.replaceTranslation({
          ...result,
          sourceHash: currentSourceHash,
          configHash: currentConfigHash,
        })
      }
      return result
    }

    const config = runtimeConfig(storedConfig)
    const meta = await resolveEntryTranslationMeta(entry)
    const glossaryEntries = getGlossaryEntries()
    const missingTextFields = fields.filter((field) => !result[field] && !!entry[field]?.trim())
    for (const field of missingTextFields) {
      const parts = entry[field]!.split(/(\r?\n[\t \r]*\n[\t \r\n]*)/u).flatMap(
        splitTranslationParagraph,
      )
      let previousParagraph: string | undefined
      let batchIndex = 0
      const tasks = parts.flatMap((part, offset) => {
        const source = part.trim()
        if (!source) return []
        const glossary = selectGlossaryForTexts(glossaryEntries, [source], {
          language: input.language,
          feedId: meta.feedId,
          category: meta.category,
        })
        const context: TranslationRequestContext = { glossary }
        if (field === "description") {
          context.articleTitle = meta.articleTitle
          context.previousParagraph = previousParagraph
          previousParagraph = source.replace(/\s+/g, " ").slice(0, 400)
        }
        return [{ target: field, batchIndex: ++batchIndex, texts: [source], offset, context }]
      })
      const fieldTrace = { ...trace, target: field, totalBatches: tasks.length }
      for (const group of groupParagraphs(tasks)) {
        const values =
          group.length > 1
            ? await translateParagraphGroup(
                config,
                group.map((task) => task.texts[0]!),
                input.language,
                fetchTranslation,
                { ...fieldTrace, batchIndex: group[0]!.batchIndex },
                group.map((task) => task.context),
              )
            : []
        for (const [i, task] of group.entries()) {
          const text =
            values[i] ??
            (
              await translateTexts(
                config,
                task.texts,
                input.language,
                fetchTranslation,
                { ...fieldTrace, batchIndex: task.batchIndex },
                task.context,
              )
            )[0]!
          const part = parts[task.offset]!
          parts[task.offset] = part.replace(task.texts[0]!, () => text)
        }
      }
      result[field] = parts.join("")
    }
    logTranslation(trace, "cache.writing")
    await TranslationService.replaceTranslation({
      ...result,
      sourceHash: currentSourceHash,
      configHash: currentConfigHash,
    })
    return result
  }

  private async retranslateMatchesNow(
    input: RetranslateEntryMatchesInput,
    onProgress: TranslationProgressCallback | undefined,
    trace: TranslationTrace,
  ): Promise<RetranslateEntryMatchesResult> {
    logTranslation(trace, "source.loading")
    const [entry] = await EntryService.getEntryMany([input.entryId])
    if (!entry) throw new TranslationInputError("待翻译文章不存在")

    const storedConfig = getStoredConfig()
    const currentSourceHash = sourceHash(entry)
    const currentConfigHash = configHash(storedConfig)
    logTranslation(trace, "cache.reading")
    const cached = await TranslationService.getTranslation(input.entryId, input.language)
    const cacheIsCurrent = cached?.sourceHash === currentSourceHash
    const cachedResult: GeneratedEntryTranslation = {
      entryId: input.entryId,
      language: input.language,
      title: cacheIsCurrent ? (cached.title ?? null) : null,
      description: cacheIsCurrent ? (cached.description ?? null) : null,
      content: cacheIsCurrent ? (cached.content ?? null) : null,
      readabilityContent: cacheIsCurrent ? (cached.readabilityContent ?? null) : null,
    }

    const matchTerm = input.matchTerm?.trim() ?? ""
    const selectedNormalized = input.selectedParagraphText
      ? normalizeMatchText(input.selectedParagraphText)
      : ""
    const matchesText = (plainText: string) =>
      (Boolean(matchTerm) && matchesGlossaryTerm(plainText, matchTerm)) ||
      (Boolean(selectedNormalized) && matchesSelectedParagraph(plainText, selectedNormalized))

    const sourceHtml = entry[input.target] ?? ""
    const plan = createHtmlTranslationPlan(sourceHtml)
    const matchedBodyBatchIds = new Set<string>()
    plan.batchPlainTexts.forEach((plainText, index) => {
      if (matchesText(plainText)) {
        matchedBodyBatchIds.add(`${input.target}:${index + 1}`)
      }
    })

    const decodedTitle = entry.title ? normalizeMatchText(decodeHtmlEntities(entry.title)) : ""
    const titleMatched = Boolean(
      decodedTitle &&
      ((matchTerm && matchesGlossaryTerm(decodedTitle, matchTerm)) ||
        (selectedNormalized && decodedTitle.toLowerCase() === selectedNormalized.toLowerCase())),
    )

    if (matchedBodyBatchIds.size === 0 && !titleMatched) {
      return { translation: cachedResult, matchedBatches: 0, mode: "none" }
    }

    const saved = await TranslationService.getBatches(
      input.entryId,
      input.language,
      currentSourceHash,
      TRANSLATION_PLAN_VERSION,
    )
    const meta = await resolveEntryTranslationMeta(entry)
    const titleParts = titleMatched ? splitTranslationParagraph(entry.title ?? "") : []
    const titleTaskCount = titleParts.filter((part) => part.trim()).length

    const savedTargetBatchIds = new Set(
      saved
        .filter((batch) => batch.batchId.startsWith(`${input.target}:`))
        .map((batch) => batch.batchId),
    )
    const hasAllNonMatchedSavedBatches =
      plan.batches.length === 0 ||
      plan.batches.every((_, index) => {
        const id = `${input.target}:${index + 1}`
        return matchedBodyBatchIds.has(id) || savedTargetBatchIds.has(id)
      })
    const useBatchesMode =
      matchedBodyBatchIds.size === 0
        ? saved.length > 0 || !cachedResult[input.target]
        : !cachedResult[input.target] ||
          (savedTargetBatchIds.size > 0 && hasAllNonMatchedSavedBatches)

    // Mode "batches": v2 batches exist in DB (or no cached full translation yet).
    if (useBatchesMode) {
      const keptSaved = saved.filter(
        (batch) =>
          !matchedBodyBatchIds.has(batch.batchId) &&
          !(titleMatched && batch.batchId.startsWith("title:")),
      )
      const workingResult: GeneratedEntryTranslation = {
        ...cachedResult,
        ...(titleMatched ? { title: null } : {}),
        ...(matchedBodyBatchIds.size > 0 ? { [input.target]: null } : {}),
      }
      const translation = await this.runReaderSession({
        input: {
          entryId: input.entryId,
          language: input.language,
          target: input.target,
          withContent: true,
          requestId: input.requestId,
        },
        cachedResult,
        workingResult,
        entry,
        meta,
        currentSourceHash,
        currentConfigHash,
        storedConfig,
        saved: keptSaved,
        onProgress,
        trace,
      })
      return {
        translation,
        matchedBatches: matchedBodyBatchIds.size + titleTaskCount,
        mode: "batches",
      }
    }

    // Mode "blocks": legacy v1 full cache without v2 batches.
    const existingTargetHtml = cachedResult[input.target]!
    const blockPlan =
      matchedBodyBatchIds.size > 0
        ? planSelectiveBlockRetranslation(sourceHtml, existingTargetHtml, matchesText)
        : null

    if (matchedBodyBatchIds.size === 0 || (blockPlan && blockPlan.blocks.length > 0)) {
      for (const [id, previous] of this.readerSessions) {
        if (
          previous.input.entryId === input.entryId &&
          previous.input.language === input.language &&
          previous.input.target === input.target
        ) {
          this.readerSessions.delete(id)
        }
      }
      const config = runtimeConfig(storedConfig)
      const glossaryEntries = getGlossaryEntries()
      const key = `${input.entryId}:${input.language}`
      let pool = this.pools.get(key)
      if (!pool) {
        pool = new TranslationRequestPool()
        this.pools.set(key, pool)
      }

      let nextBodyHtml = existingTargetHtml
      if (blockPlan && blockPlan.blocks.length > 0) {
        const retranslatedByIndex = new Map<number, string>()
        const totalBlocks = blockPlan.blocks.length
        await Promise.all(
          blockPlan.blocks.map((block, blockPos) =>
            pool!.run(async () => {
              const miniPlan = createHtmlTranslationPlan(block.sourceInnerHtml)
              if (miniPlan.batches.length === 0) return
              const translatedUnits: string[] = []
              for (let batchIdx = 0; batchIdx < miniPlan.batches.length; batchIdx += 1) {
                const batchTexts = miniPlan.batches[batchIdx]!
                const plainText = miniPlan.batchPlainTexts[batchIdx]
                const previousParagraph =
                  batchIdx === 0
                    ? block.previousParagraph
                    : miniPlan.batchContexts[batchIdx]?.previousParagraph
                const hasInlineCode = miniPlan.batchHasInlineCode[batchIdx] === true
                const hasInlineMarkup = miniPlan.batchHasInlineMarkup[batchIdx] === true
                const glossary = selectGlossaryForTexts(
                  glossaryEntries,
                  plainText ? [plainText, ...batchTexts] : batchTexts,
                  {
                    language: input.language,
                    feedId: meta.feedId,
                    category: meta.category,
                  },
                )
                const requestContext: TranslationRequestContext | undefined =
                  meta.articleTitle ||
                  previousParagraph ||
                  glossary.length > 0 ||
                  hasInlineCode ||
                  hasInlineMarkup
                    ? {
                        ...(meta.articleTitle ? { articleTitle: meta.articleTitle } : {}),
                        ...(previousParagraph ? { previousParagraph } : {}),
                        ...(glossary.length > 0 ? { glossary } : {}),
                        ...(hasInlineCode ? { hasInlineCode: true } : {}),
                        ...(hasInlineMarkup ? { hasInlineMarkup: true } : {}),
                      }
                    : undefined
                const values = await translateTexts(
                  config,
                  batchTexts,
                  input.language,
                  fetchTranslation,
                  {
                    ...trace,
                    target: input.target,
                    batchIndex: blockPos + 1,
                    totalBatches: totalBlocks,
                  },
                  requestContext,
                )
                translatedUnits.push(...values)
              }
              retranslatedByIndex.set(block.index, miniPlan.rebuild(translatedUnits))
            }),
          ),
        )
        nextBodyHtml = blockPlan.splice(retranslatedByIndex)
      }

      let nextTitle = cachedResult.title
      if (titleMatched && entry.title?.trim()) {
        const translatedTitleParts: string[] = []
        let batchIndex = 0
        for (const part of titleParts) {
          if (!part.trim()) {
            translatedTitleParts.push(part)
            continue
          }
          const source = part.trim()
          const textStart = part.indexOf(source)
          const glossary = selectGlossaryForTexts(glossaryEntries, [source], {
            language: input.language,
            feedId: meta.feedId,
            category: meta.category,
          })
          const [text] = await translateTexts(
            config,
            [source],
            input.language,
            fetchTranslation,
            {
              ...trace,
              target: "title",
              batchIndex: ++batchIndex,
              totalBatches: titleTaskCount,
            },
            glossary.length > 0 ? { glossary } : undefined,
          )
          translatedTitleParts.push(
            `${part.slice(0, textStart)}${text}${part.slice(textStart + source.length)}`,
          )
        }
        nextTitle = translatedTitleParts.join("")
      }

      const complete: GeneratedEntryTranslation = {
        ...cachedResult,
        title: nextTitle,
        [input.target]: nextBodyHtml,
      }
      logTranslation(trace, "cache.writing")
      await TranslationService.replaceTranslation(
        {
          ...complete,
          sourceHash: currentSourceHash,
          configHash: currentConfigHash,
        },
        input.target,
      )
      const matchedBatches = (blockPlan?.blocks.length ?? 0) + titleTaskCount
      if (input.requestId) {
        onProgress?.({
          requestId: input.requestId,
          entryId: input.entryId,
          language: input.language,
          completedBatches: matchedBatches,
          totalBatches: matchedBatches,
          translation: complete,
        })
      }
      return { translation: complete, matchedBatches, mode: "blocks" }
    }

    // Mode "full": fallback when legacy block structure does not align.
    for (const [id, session] of this.readerSessions) {
      if (session.input.entryId === input.entryId && session.input.language === input.language) {
        this.readerSessions.delete(id)
      }
    }
    await TranslationService.clearBatches(
      input.entryId,
      input.language,
      currentSourceHash,
      input.target,
    )
    const resetResult: GeneratedEntryTranslation = {
      ...cachedResult,
      title: null,
      [input.target]: null,
    }
    await TranslationService.replaceTranslation(
      {
        ...resetResult,
        sourceHash: currentSourceHash,
        configHash: currentConfigHash,
      },
      input.target,
    )
    const translation = await this.generateReader(
      {
        entryId: input.entryId,
        language: input.language,
        target: input.target,
        withContent: true,
        force: true,
        requestId: input.requestId,
      },
      resetResult,
      entry,
      currentSourceHash,
      currentConfigHash,
      storedConfig,
      onProgress,
      trace,
    )
    return {
      translation,
      matchedBatches: plan.batches.length,
      mode: "full",
    }
  }

  private async generateReader(
    input: GenerateEntryTranslationInput,
    cachedResult: GeneratedEntryTranslation,
    entry: {
      feedId?: string | null
      title?: string | null
      content?: string | null
      readabilityContent?: string | null
    },
    currentSourceHash: string,
    currentConfigHash: string,
    storedConfig: StoredTranslationProviderConfig,
    onProgress: TranslationProgressCallback | undefined,
    trace: TranslationTrace,
  ) {
    let checkpoint = input.retry ? this.readerSessions.get(input.retry.sessionId) : undefined
    if (
      input.retry &&
      (!checkpoint ||
        checkpoint.input.entryId !== input.entryId ||
        checkpoint.input.language !== input.language ||
        checkpoint.input.target !== input.target ||
        checkpoint.sourceHash !== currentSourceHash)
    ) {
      throw new TranslationInputError("翻译会话已过期或原文已变化，请重新打开文章继续翻译")
    }
    if (
      input.retry &&
      !checkpoint!.state.failedBatches.some(({ id }) => id === input.retry!.batchId)
    ) {
      throw new TranslationInputError("该批次已完成或不属于此翻译会话")
    }
    if (checkpoint) {
      return this.executeReaderCheckpoint({
        checkpoint,
        input,
        cachedResult,
        currentSourceHash,
        currentConfigHash,
        storedConfig,
        onProgress,
        trace,
      })
    }

    const [saved, meta] = await Promise.all([
      TranslationService.getBatches(
        input.entryId,
        input.language,
        currentSourceHash,
        TRANSLATION_PLAN_VERSION,
      ),
      resolveEntryTranslationMeta(entry),
    ])
    return this.runReaderSession({
      input,
      cachedResult,
      workingResult: cachedResult,
      entry,
      meta,
      currentSourceHash,
      currentConfigHash,
      storedConfig,
      saved,
      onProgress,
      trace,
    })
  }

  private async runReaderSession(params: {
    input: GenerateEntryTranslationInput
    cachedResult: GeneratedEntryTranslation
    workingResult: GeneratedEntryTranslation
    entry: {
      feedId?: string | null
      title?: string | null
      content?: string | null
      readabilityContent?: string | null
    }
    meta: EntryTranslationMeta
    currentSourceHash: string
    currentConfigHash: string
    storedConfig: StoredTranslationProviderConfig
    saved: SavedTranslationBatch[]
    onProgress: TranslationProgressCallback | undefined
    trace: TranslationTrace
  }) {
    const {
      input,
      cachedResult,
      workingResult,
      entry,
      meta,
      currentSourceHash,
      currentConfigHash,
      storedConfig,
      saved,
      onProgress,
      trace,
    } = params
    const key = `${input.entryId}:${input.language}`
    let pool = this.pools.get(key)
    if (!pool) {
      pool = new TranslationRequestPool()
      this.pools.set(key, pool)
    }
    for (const [id, previous] of this.readerSessions) {
      if (
        previous.input.entryId === input.entryId &&
        previous.input.language === input.language &&
        previous.input.target === input.target
      ) {
        this.readerSessions.delete(id)
      }
    }
    const checkpoint = new ReaderTranslationSession(
      trace.traceId,
      { ...input, retry: undefined },
      currentSourceHash,
      currentConfigHash,
      entry,
      workingResult,
      saved,
      async (batch) => {
        await TranslationService.saveBatch({
          ...batch,
          entryId: input.entryId,
          language: input.language,
          sourceHash: currentSourceHash,
          planVersion: TRANSLATION_PLAN_VERSION,
          target: batch.batchId.split(":")[0] as "title" | "content" | "readabilityContent",
          configHash: configHash(getStoredConfig()),
          updatedAt: new Date().toISOString(),
        })
      },
      pool,
      {
        articleTitle: meta.articleTitle,
        feedId: meta.feedId,
        category: meta.category,
        getGlossaryEntries,
      },
    )
    return this.executeReaderCheckpoint({
      checkpoint,
      input,
      cachedResult,
      currentSourceHash,
      currentConfigHash,
      storedConfig,
      onProgress,
      trace,
    })
  }

  private async executeReaderCheckpoint(params: {
    checkpoint: ReaderTranslationSession
    input: GenerateEntryTranslationInput
    cachedResult: GeneratedEntryTranslation
    currentSourceHash: string
    currentConfigHash: string
    storedConfig: StoredTranslationProviderConfig
    onProgress: TranslationProgressCallback | undefined
    trace: TranslationTrace
  }) {
    const {
      checkpoint,
      input,
      cachedResult,
      currentSourceHash,
      currentConfigHash,
      storedConfig,
      onProgress,
      trace,
    } = params
    // Retain before running so even a cache-write failure cannot lose successful slots.
    this.readerSessions.delete(checkpoint.id)
    this.readerSessions.set(checkpoint.id, checkpoint)
    while (this.readerSessions.size > 16)
      this.readerSessions.delete(this.readerSessions.keys().next().value!)
    const result = await checkpoint.run(
      () => runtimeConfig(storedConfig),
      fetchTranslation,
      trace,
      (translation) => {
        if (!input.requestId) return
        onProgress?.({
          requestId: input.requestId,
          entryId: input.entryId,
          language: input.language,
          completedBatches: translation.batchState!.completedBatches,
          totalBatches: translation.batchState!.totalBatches,
          translation,
        })
      },
      input.retry?.batchId,
    )
    if (result.batchState!.failedBatches.length > 0) return result
    logTranslation(trace, "cache.writing")
    const { batchState: _batchState, ...fields } = result
    // The other scope may have completed since this checkpoint was retained.
    const complete = {
      ...cachedResult,
      ...fields,
      description: cachedResult.description,
      [input.target === "content" ? "readabilityContent" : "content"]:
        cachedResult[input.target === "content" ? "readabilityContent" : "content"],
    }
    await TranslationService.replaceTranslation(
      {
        ...complete,
        sourceHash: currentSourceHash,
        configHash: currentConfigHash,
      },
      input.target,
    )
    this.readerSessions.delete(checkpoint.id)
    return { ...complete, batchState: result.batchState }
  }
}

export const entryTranslationApplicationService = new EntryTranslationApplicationService()
