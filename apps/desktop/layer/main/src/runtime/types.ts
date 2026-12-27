import type { EntryChangeEventV1 } from "@suhui/shared/entry-change"
import type { TranslationGlossaryEntry } from "@suhui/shared/translation"

export type StoredTranslationGlossary = {
  initialized: boolean
  entries: TranslationGlossaryEntry[]
}

export type StoredTranslationProviderConfig = {
  provider: "deepl" | "openai-compatible"
  deepl: {
    baseUrl: string
    encryptedApiKey?: string | null
  }
  openAICompatible: {
    baseUrl: string
    encryptedApiKey?: string | null
    model: string
    apiProtocol?: "chat-completions" | "responses"
  }
}

export type ReplicaSyncRole = "standalone" | "hub" | "replica"
export type StoredReplicaSyncConfig = {
  role: ReplicaSyncRole
  failoverEnabled?: boolean
  hubCandidates?: string[]
  failoverTimeoutMs?: number
  hubUrl?: string | null
  encryptedHubToken?: string | null
  clusterServerId?: string | null
  nodeId?: string | null
}

export type RuntimeStoreData = {
  replicaSyncConfig?: StoredReplicaSyncConfig
  dbConfigOverride?: {
    dbConn: string
    dbPassword?: string | null
    dbUser?: string | null
  } | null
  "notifications-credentials"?: {
    gcm: { androidId: string; securityToken: string; appId: string; token: string }
    fcm: {
      token: string
      installation: {
        token: string
        createdAt: number
        expiresIn: number
        refreshToken: string
        fid: string
      }
    }
    keys: { privateKey: string; publicKey: string; authSecret: string }
    config: { projectId: string; vapidKey: string; bundleId: string }
  } | null
  "notifications-persistent-ids"?: string[] | null
  appearance?: "light" | "dark" | "system" | null
  cacheSizeLimit?: number | null
  feedReadability?: Record<string, boolean>
  rendererSettings?: Record<string, string>
  syncBaseline?: { clusterServerId: string; hubEpoch: number; baselineSeq: number }
  minimizeToTray?: boolean | null
  proxy?: string | null
  remoteAuthSessions?: Array<{
    id: string
    tokenHash: string
    label: string
    createdAt: number
    expiresAt: number
    lastUsedAt: number
  }> | null
  rsshubAutoStart?: boolean | null
  rsshubCustomUrl?: string | null
  rsshubRuntimeMode?: "lite" | "official" | null
  rsshubTwitterCookie?: string | null
  serverId?: string | null
  translationGlossary?: StoredTranslationGlossary | null
  translationProviderConfig?: StoredTranslationProviderConfig | null
  user?: string | null
  windowState?: {
    height: number
    isMaximized?: boolean
    width: number
    x: number
    y: number
  } | null
}

export interface RuntimeStore {
  readonly store: RuntimeStoreData
  get<K extends keyof RuntimeStoreData>(key: K): RuntimeStoreData[K] | undefined
  set<K extends keyof RuntimeStoreData>(key: K, value: RuntimeStoreData[K]): void
  delete<K extends keyof RuntimeStoreData>(key: K): void
}

export interface RuntimeLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug(...args: unknown[]): void
  log(...args: unknown[]): void
  verbose?(...args: unknown[]): void
  getLogFilePath(): string
  revealLogFile?(): Promise<string>
}

export interface MainRuntime {
  kind: "electron" | "server"
  getUserDataPath(): string
  getLogsPath(): string
  store: RuntimeStore
  logger: RuntimeLogger
  fetchFeed(url: string, init: RequestInit & { direct?: boolean }): Promise<Response>
  resolveProxy(url: string): Promise<string>
  fetchTranslation(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  isSecretEncryptionAvailable(): boolean
  encryptSecret(plain: string): string
  decryptSecret(cipher: string): string
  getAppearance(): "light" | "dark" | "system"
  setAppearance(value: "light" | "dark" | "system"): void
  showErrorBox(title: string, content: string): void
  broadcastFeedRefresh(payload: EntryChangeEventV1): void
  broadcastRemoteEvent?(
    event: "annotations.updated" | "reading-queue.updated" | "settings.updated" | "vocab.updated",
    payload: { entryId?: string; vocabId?: string },
  ): void
  renderHtmlToPdf?(html: string): Promise<Buffer>
}
