import type { SupportedActionLanguage } from "./language"

export type TranslationProviderKind = "deepl" | "openai-compatible"
export type TranslationApiProtocol = "chat-completions" | "responses"

export interface TranslationProviderConfigView {
  provider: TranslationProviderKind
  deepl: {
    baseUrl: string
    hasApiKey: boolean
  }
  openAICompatible: {
    baseUrl: string
    hasApiKey: boolean
    model: string
    apiProtocol: TranslationApiProtocol
  }
}

export interface TranslationProviderConfigInput {
  provider: TranslationProviderKind
  deepl: {
    baseUrl: string
    apiKey?: string
  }
  openAICompatible: {
    baseUrl: string
    apiKey?: string
    model: string
    apiProtocol?: TranslationApiProtocol
  }
}

export interface GenerateEntryTranslationInput {
  requestId?: string
  entryId: string
  language: SupportedActionLanguage
  target: "content" | "readabilityContent"
  // true: reader title + target body; false/omitted: list title + description.
  // An empty reader body does not switch the request to list metadata.
  withContent?: boolean
  force?: boolean
  retry?: { sessionId: string; batchId: string }
}

export interface TranslationBatchFailure {
  id: string
  target: "title" | "content" | "readabilityContent"
  batchIndex: number
  error: string
}

export interface TranslationBatchState {
  revision?: number
  sessionId: string
  target: "content" | "readabilityContent"
  completedBatches: number
  totalBatches: number
  failedBatches: TranslationBatchFailure[]
}

export interface EntryTranslationProgress {
  requestId: string
  entryId: string
  language: SupportedActionLanguage
  completedBatches: number
  totalBatches: number
  translation: GeneratedEntryTranslation
}

export const TRANSLATION_PROGRESS_CHANNEL = "translation.progress"

export interface GeneratedEntryTranslation {
  batchState?: TranslationBatchState
  entryId: string
  language: SupportedActionLanguage
  title: string | null
  description: string | null
  content: string | null
  readabilityContent: string | null
}

export interface TranslateTextInput {
  text: string
  language: SupportedActionLanguage
  entryId?: string
  articleTitle?: string
  feedId?: string
  category?: string
}

export interface TranslateTextResult {
  translatedText: string
}

export type TranslationGlossaryScope = "global" | "category" | "feed"

export interface TranslationGlossaryEntry {
  id: string
  /** Original term or phrase to match (e.g. "cookie", "rate limit"). */
  source: string
  /** Preferred translation. Empty string or identical to source means keep original term. */
  target: string
  /** Natural-language scenario describing WHEN this rule applies (e.g. tech vs food). */
  contextHint?: string
  scope: TranslationGlossaryScope
  /** Category name when scope === "category", or feedId when scope === "feed". */
  scopeValue?: string
  /** Optional human-readable label (e.g. feed title) for display. */
  scopeLabel?: string
  language: SupportedActionLanguage | "all"
  enabled: boolean
  builtIn?: boolean
  updatedAt: string
}

export interface TranslationGlossaryInput {
  id?: string
  source: string
  target: string
  contextHint?: string
  scope: TranslationGlossaryScope
  scopeValue?: string
  scopeLabel?: string
  language?: SupportedActionLanguage | "all"
  enabled?: boolean
}

export interface TranslationGlossaryState {
  entries: TranslationGlossaryEntry[]
}

export interface RetranslateEntryMatchesInput {
  requestId?: string
  entryId: string
  language: SupportedActionLanguage
  target: "content" | "readabilityContent"
  /** Optional term to match across batches (e.g. newly corrected glossary source). */
  matchTerm?: string
  /** Optional paragraph plain text so the user's current paragraph is always included. */
  selectedParagraphText?: string
}

export interface RetranslateEntryMatchesResult {
  translation: GeneratedEntryTranslation
  matchedBatches: number
  mode: "batches" | "blocks" | "full" | "none"
}

export interface TranslationGlossaryPreset {
  id: string
  source: string
  target: string
  contextHint: string
  language: SupportedActionLanguage
}

export const DEFAULT_TRANSLATION_GLOSSARY_PRESETS: readonly TranslationGlossaryPreset[] = [
  {
    id: "builtin:cookie",
    source: "cookie",
    target: "Cookie",
    contextHint:
      "浏览器、HTTP、登录认证、网络爬虫或软件技术语境；食物或烘焙语境仍按正常语义翻译（如饼干、曲奇）",
    language: "zh-CN",
  },
  {
    id: "builtin:token",
    source: "token",
    target: "Token",
    contextHint:
      "AI 大模型计数、接口认证令牌或编程语言词法分析语境；实体代币或纪念品语境仍按正常语义翻译",
    language: "zh-CN",
  },
  {
    id: "builtin:prompt",
    source: "prompt",
    target: "提示词",
    contextHint: "AI 大模型输入或提示工程语境；表示迅速的、促使或命令行提示符时按正常语义翻译",
    language: "zh-CN",
  },
  {
    id: "builtin:hook",
    source: "hook",
    target: "Hook",
    contextHint:
      "软件开发、React、Git 或系统钩子机制语境；表示日常挂钩或吸引人的钩子时按正常语义翻译",
    language: "zh-CN",
  },
  {
    id: "builtin:agent",
    source: "agent",
    target: "Agent",
    contextHint: "AI 智能体或软件代理程序语境；表示经纪人、特工或化学试剂时按正常语义翻译",
    language: "zh-CN",
  },
  {
    id: "builtin:thread",
    source: "thread",
    target: "线程",
    contextHint:
      "并发编程或操作系统语境；社交平台帖文语境可译为讨论串，缝纫或螺纹语境按正常语义翻译",
    language: "zh-CN",
  },
  {
    id: "builtin:pipeline",
    source: "pipeline",
    target: "流水线",
    contextHint: "CI/CD、数据处理、编译器或机器学习流程语境；输油或输水管道语境仍译为管道",
    language: "zh-CN",
  },
  {
    id: "builtin:endpoint",
    source: "endpoint",
    target: "接口端点",
    contextHint: "Web、REST API 或网络服务地址语境；几何终点语境按正常语义翻译",
    language: "zh-CN",
  },
  {
    id: "builtin:rate-limit",
    source: "rate limit",
    target: "限流",
    contextHint: "API、网络请求或服务频率限制语境",
    language: "zh-CN",
  },
  {
    id: "builtin:payload",
    source: "payload",
    target: "负载数据",
    contextHint: "HTTP 请求/响应、网络协议或消息队列数据体语境；航天器有效载荷语境仍译为有效载荷",
    language: "zh-CN",
  },
] as const
