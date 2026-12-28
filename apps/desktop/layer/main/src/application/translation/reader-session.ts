import type {
  GeneratedEntryTranslation,
  GenerateEntryTranslationInput,
  TranslationBatchFailure,
  TranslationBatchState,
  TranslationGlossaryEntry,
} from "@suhui/shared"

import type { TranslationTrace } from "./diagnostics"
import { logTranslation, translationErrorKind } from "./diagnostics"
import { selectGlossaryForTexts } from "./glossary"
import {
  createHtmlTranslationPlan,
  INLINE_CODE_MARKER_ERROR,
  splitTranslationParagraph,
} from "./html"
import type { TranslationProviderRuntimeConfig, TranslationRequestContext } from "./provider"
import { translateParagraphGroup, translateTexts } from "./provider"
import type { TranslationRequestPool } from "./request-pool"
import { ARTICLE_TRANSLATION_CONCURRENCY, groupParagraphs } from "./request-pool"

export const TRANSLATION_PLAN_VERSION = 3
export interface SavedTranslationBatch {
  batchId: string
  values: string[]
}

export interface ReaderSessionContextOptions {
  articleTitle?: string
  feedId?: string
  category?: string
  getGlossaryEntries?: () => readonly TranslationGlossaryEntry[]
}

// Main owns unfinished sessions; successful slots are also saved through TranslationService.
export class ReaderTranslationSession {
  private readonly plan
  private readonly translated: Array<string | undefined>
  private readonly titleParts: string[]
  private readonly tasks: Array<{
    id: string
    target: TranslationBatchFailure["target"]
    batchIndex: number
    texts: string[]
    offset: number
    done: boolean
    values?: string[]
  }> = []
  private readonly failures = new Map<string, TranslationBatchFailure>()
  private readonly titleResults = new Map<number, string>()

  private revision = 0
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly listeners = new Set<(result: GeneratedEntryTranslation) => void>()

  constructor(
    readonly id: string,
    readonly input: GenerateEntryTranslationInput,
    readonly sourceHash: string,
    readonly configHash: string,
    source: { title?: string | null; content?: string | null; readabilityContent?: string | null },
    private readonly result: GeneratedEntryTranslation,
    saved: SavedTranslationBatch[],
    private readonly save: (batch: SavedTranslationBatch) => Promise<void>,
    private readonly pool: TranslationRequestPool,
    private readonly contextOptions: ReaderSessionContextOptions = {},
  ) {
    this.plan = createHtmlTranslationPlan(result[input.target] ? "" : (source[input.target] ?? ""))
    if (!result[input.target] && source[input.target])
      result[input.target] = this.plan.rebuildPartial([])
    this.translated = Array.from({ length: this.plan.units.length })
    this.titleParts = result.title ? [] : splitTranslationParagraph(source.title ?? "")
    let titleBatch = 0
    this.titleParts.forEach((part, offset) => {
      if (!part.trim()) return
      const batchIndex = ++titleBatch
      this.tasks.push({
        id: `title:${batchIndex}`,
        target: "title",
        batchIndex,
        texts: [part.trim()],
        offset,
        done: false,
      })
    })
    const remainingTitleTasks = this.tasks.splice(1)
    let offset = 0
    this.plan.batches.forEach((texts, index) => {
      this.tasks.push({
        id: `${input.target}:${index + 1}`,
        target: input.target,
        batchIndex: index + 1,
        texts,
        offset,
        done: false,
      })
      offset += texts.length
    })
    this.tasks.push(...remainingTitleTasks)
    for (const batch of saved) {
      const task = this.tasks.find((candidate) => candidate.id === batch.batchId)
      if (
        !task ||
        !Array.isArray(batch.values) ||
        batch.values.length !== task.texts.length ||
        batch.values.some((value) => typeof value !== "string" || !value.trim())
      )
        continue
      if (task.target !== "title") {
        try {
          this.plan.validateBatchTranslations(task.offset, batch.values)
        } catch {
          continue
        }
      }
      task.values = batch.values
      this.completeTask(task)
    }
  }

  get state(): TranslationBatchState {
    return {
      sessionId: this.id,
      revision: this.revision,
      target: this.input.target,
      completedBatches: this.tasks.filter((task) => task.target !== "title" && task.done).length,
      totalBatches: this.plan.batches.length,
      failedBatches: [...this.failures.values()],
    }
  }

  snapshot(): GeneratedEntryTranslation {
    const markers = new Map<number, string>()
    for (const task of this.tasks) {
      if (task.target !== "title" && this.failures.has(task.id)) {
        markers.set(task.offset + task.texts.length - 1, `${this.id}:${task.id}`)
      }
    }
    if (this.plan.batches.length > 0)
      this.result[this.input.target] = this.plan.rebuildPartial(this.translated, markers)
    if (
      this.titleParts.length > 0 &&
      this.tasks.filter((task) => task.target === "title").every((task) => task.done)
    ) {
      this.result.title = this.titleParts
        .map((part, index) => this.titleResults.get(index) ?? part)
        .join("")
    }
    return { ...this.result, batchState: this.state }
  }

  async run(
    config: () => TranslationProviderRuntimeConfig,
    fetchImpl: typeof globalThis.fetch,
    trace: TranslationTrace,
    onProgress: (result: GeneratedEntryTranslation) => void,
    retryBatchId?: string,
  ) {
    if (retryBatchId && !this.failures.has(retryBatchId))
      throw new Error("该批次已完成或不属于此翻译会话")
    const tasks = retryBatchId
      ? this.tasks.filter((task) => task.id === retryBatchId)
      : this.tasks.filter((task) => !task.done)
    logTranslation(trace, retryBatchId ? "batch.retry_started" : "body.planned", {
      sessionId: this.id,
      totalBatches: this.plan.batches.length,
      characters: this.plan.units.reduce((sum, text) => sum + text.length, 0),
    })
    // Resolve credentials once, before batch isolation. A denied key must not be
    // requested again for every paragraph. Fully saved runs need no credentials.
    onProgress(this.snapshot())
    const needsProvider = tasks.some((task) => !task.values)
    const runtime = needsProvider ? config() : undefined
    const glossaryEntries = needsProvider ? (this.contextOptions.getGlossaryEntries?.() ?? []) : []
    this.listeners.add(onProgress)
    const groups = groupParagraphs(tasks)
    type Task = (typeof tasks)[number]
    const batchTrace = (task: Task) => ({
      ...trace,
      target: task.target,
      batchIndex: task.batchIndex,
      totalBatches:
        task.target === "title"
          ? this.tasks.length - this.plan.batches.length
          : this.plan.batches.length,
    })
    const report = () => {
      this.revision += 1
      for (const listener of this.listeners) listener(this.snapshot())
      logTranslation(trace, "body.progress", {
        completedBatches: this.state.completedBatches,
        totalBatches: this.state.totalBatches,
        failedBatches: this.failures.size,
      })
    }
    const fail = (task: Task, error: unknown) => {
      const message = error instanceof Error ? error.message : "翻译请求失败"
      this.failures.set(task.id, {
        id: task.id,
        target: task.target,
        batchIndex: task.batchIndex,
        error: message.includes(trace.traceId) ? message : `${message}\n诊断 ID：${trace.traceId}`,
      })
      logTranslation(batchTrace(task), "batch.failed", { errorKind: translationErrorKind(error) })
      report()
    }

    const runGroup = async (group: Task[]) => {
      const contexts = group.map((task) =>
        task.values ? undefined : this.buildRequestContext(task, glossaryEntries),
      )
      if (group.length > 1) {
        let results: Array<string | undefined>
        try {
          results = await translateParagraphGroup(
            runtime!,
            group.map((task) => task.texts[0]!),
            this.input.language,
            fetchImpl,
            batchTrace(group[0]!),
            contexts,
          )
        } catch (error) {
          for (const task of group) fail(task, error)
          return
        }
        group.forEach((task, i) => {
          const value = results[i]
          if (value === undefined) return
          try {
            this.plan.validateBatchTranslations(task.offset, [value])
            task.values = [value]
          } catch (error) {
            if (!(error instanceof Error && error.message === INLINE_CODE_MARKER_ERROR)) throw error
          }
        })
      }

      // Publish valid slots before spending any time translating missing ones.
      const ordered = group.map((task, i) => ({ task, context: contexts[i] }))
      ordered.sort((a, b) => Number(!!b.task.values) - Number(!!a.task.values))
      for (const { task, context } of ordered) {
        if (!task.values) {
          try {
            const values = await translateTexts(
              runtime!,
              task.texts,
              this.input.language,
              fetchImpl,
              batchTrace(task),
              context,
            )
            if (task.target !== "title") this.plan.validateBatchTranslations(task.offset, values)
            task.values = values
          } catch (error) {
            fail(task, error)
            continue
          }
        }
        try {
          await this.save({ batchId: task.id, values: task.values })
        } catch (error) {
          logTranslation(batchTrace(task), "batch.persist_failed", {
            errorKind: translationErrorKind(error),
          })
          fail(task, new Error("译文保存到数据库失败，请重试保存", { cause: error }))
          continue
        }
        this.completeTask(task)
        report()
      }
    }
    let next = 0
    const worker = async () => {
      while (next < groups.length) {
        const group = groups[next++]!
        let pending = this.inFlight.get(group[0]!.id)
        if (!pending) {
          pending = this.pool
            .run(() => runGroup(group))
            .finally(() => {
              for (const task of group) this.inFlight.delete(task.id)
            })
          for (const task of group) this.inFlight.set(task.id, pending)
        }
        await pending
      }
    }
    try {
      const settled = await Promise.allSettled(
        Array.from({ length: Math.min(ARTICLE_TRANSLATION_CONCURRENCY, groups.length) }, worker),
      )
      const failed = settled.find((result) => result.status === "rejected")
      if (failed?.status === "rejected") throw failed.reason
      return this.snapshot()
    } finally {
      this.listeners.delete(onProgress)
    }
  }

  private buildRequestContext(
    task: (typeof this.tasks)[number],
    glossaryEntries: readonly TranslationGlossaryEntry[],
  ): TranslationRequestContext | undefined {
    if (task.target === "title") {
      const glossary = selectGlossaryForTexts(glossaryEntries, task.texts, {
        language: this.input.language,
        feedId: this.contextOptions.feedId,
        category: this.contextOptions.category,
      })
      return glossary.length > 0 ? { glossary } : undefined
    }

    const planIndex = task.batchIndex - 1
    const plainText = this.plan.batchPlainTexts[planIndex]
    const previousParagraph = this.plan.batchContexts[planIndex]?.previousParagraph
    const hasInlineCode = this.plan.batchHasInlineCode[planIndex] === true
    const hasInlineMarkup = this.plan.batchHasInlineMarkup[planIndex] === true
    const glossary = selectGlossaryForTexts(
      glossaryEntries,
      plainText ? [plainText, ...task.texts] : task.texts,
      {
        language: this.input.language,
        feedId: this.contextOptions.feedId,
        category: this.contextOptions.category,
      },
    )

    const context: TranslationRequestContext = {
      ...(this.contextOptions.articleTitle
        ? { articleTitle: this.contextOptions.articleTitle }
        : {}),
      ...(previousParagraph ? { previousParagraph } : {}),
      ...(glossary.length > 0 ? { glossary } : {}),
      ...(hasInlineCode ? { hasInlineCode: true } : {}),
      ...(hasInlineMarkup ? { hasInlineMarkup: true } : {}),
    }
    return Object.keys(context).length > 0 ? context : undefined
  }

  private completeTask(task: (typeof this.tasks)[number]) {
    if (task.target === "title") {
      const part = this.titleParts[task.offset]!
      const start = part.indexOf(part.trim())
      this.titleResults.set(
        task.offset,
        `${part.slice(0, start)}${task.values![0]}${part.slice(start + part.trim().length)}`,
      )
    } else {
      task.values!.forEach((value, index) => {
        this.translated[task.offset + index] = value
      })
    }
    task.done = true
    this.failures.delete(task.id)
  }
}
