import { RootPortal } from "@suhui/components/ui/portal/index.js"
import type { SupportedActionLanguage } from "@suhui/shared"
import type {
  AiContextExplanation,
  VocabContextSource,
  VocabItemWithContexts,
} from "@suhui/shared/vocab"
import { runtimeClient } from "@suhui/store/runtime"
import type {
  RuntimeDictionaryPackStatus,
  RuntimeLookupDictionaryEntry,
  RuntimeVocabContextInput,
  RuntimeVocabLookupResult,
} from "@suhui/store/runtime/types"
import { cn } from "@suhui/utils"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { TextSelectionEvent } from "~/lib/simple-text-selection"
import { toast } from "~/lib/toast"
import { dispatchVocabUpdated, speakOfflineText, stopOfflineSpeech } from "~/lib/vocab-echo"
import { useSettingModal } from "~/modules/settings/modal/use-setting-modal-hack"

export interface VocabLookupPopoverProps {
  entryId: string
  source: VocabContextSource
  selection: TextSelectionEvent
  sentence: string
  paragraph?: string
  translation?: string | null
  targetLanguage?: SupportedActionLanguage
  onClose: () => void
  onOpenSettings?: () => void
}

const POPOVER_WIDTH = 384
const POPOVER_MAX_HEIGHT = 480
const VIEWPORT_PADDING = 12

const normalizeWhitespace = (value: string) => value.trim().replaceAll(/\s+/g, " ")

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

function getViewport() {
  if (typeof window === "undefined") {
    return { width: 1024, height: 768 }
  }
  const width =
    typeof window.innerWidth === "number" &&
    Number.isFinite(window.innerWidth) &&
    window.innerWidth > 0
      ? window.innerWidth
      : 1024
  const height =
    typeof window.innerHeight === "number" &&
    Number.isFinite(window.innerHeight) &&
    window.innerHeight > 0
      ? window.innerHeight
      : 768
  return { width, height }
}

function formatDictSummary(entry: RuntimeLookupDictionaryEntry | null | undefined): string | null {
  if (!entry) return null
  const translation = entry.translation?.trim()
  if (translation) return translation
  const definition = entry.definition?.trim()
  if (definition) return definition
  return null
}

function formatFallbackAiNote(explanation: AiContextExplanation): string {
  const sections: string[] = []
  if (explanation.contextMeaning.trim()) {
    sections.push(`**语境释义**：${explanation.contextMeaning.trim()}`)
  }
  if (explanation.slangOrNuance?.trim()) {
    sections.push(`**俚语 / 语感**：${explanation.slangOrNuance.trim()}`)
  }
  if (explanation.grammarNotes?.trim()) {
    sections.push(`**搭配与句法**：${explanation.grammarNotes.trim()}`)
  }
  if (explanation.examples.length > 0) {
    sections.push(`**例句**：\n${explanation.examples.map((ex) => `- ${ex}`).join("\n")}`)
  }
  return sections.join("\n\n")
}

function mergeAiNote(existingNote: string | null | undefined, incoming: string): string {
  const existing = existingNote?.trim() || ""
  const next = incoming.trim()
  if (!existing) return next
  if (!next || existing.includes(next)) return existing
  return `${existing}\n\n---\n\n${next}`
}

export function VocabLookupPopover({
  entryId,
  source,
  selection,
  sentence,
  paragraph,
  translation = null,
  targetLanguage = "zh-CN",
  onClose,
  onOpenSettings,
}: VocabLookupPopoverProps) {
  const openSettingModal = useSettingModal()
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const lookupReqRef = useRef(0)
  const aiReqRef = useRef(0)

  const [viewport, setViewport] = useState(() => getViewport())
  const [isLookingUp, setIsLookingUp] = useState(true)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [lookupResult, setLookupResult] = useState<RuntimeVocabLookupResult | null>(null)
  const [packStatus, setPackStatus] = useState<RuntimeDictionaryPackStatus | null>(null)
  const [savedItem, setSavedItem] = useState<VocabItemWithContexts | null>(null)

  const [isSavingWord, setIsSavingWord] = useState(false)
  const [isExplaining, setIsExplaining] = useState(false)
  const [explainError, setExplainError] = useState<string | null>(null)
  const [explanation, setExplanation] = useState<AiContextExplanation | null>(null)
  const [isSavingNote, setIsSavingNote] = useState(false)
  const [noteSaved, setNoteSaved] = useState(false)

  const effectiveSentence = useMemo(
    () => normalizeWhitespace(sentence) || normalizeWhitespace(selection.selectedText),
    [sentence, selection.selectedText],
  )
  const effectiveTranslation = useMemo(
    () => (translation ? normalizeWhitespace(translation) || null : null),
    [translation],
  )

  useEffect(() => {
    const handleResize = () => setViewport(getViewport())
    window.addEventListener?.("resize", handleResize)
    return () => {
      lookupReqRef.current += 1
      aiReqRef.current += 1
      window.removeEventListener?.("resize", handleResize)
      stopOfflineSpeech()
    }
  }, [])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && popoverRef.current?.contains(event.target)) return
      onClose()
    }
    window.addEventListener?.("keydown", handleKeyDown)
    window.addEventListener?.("pointerdown", handlePointerDown, true)
    return () => {
      window.removeEventListener?.("keydown", handleKeyDown)
      window.removeEventListener?.("pointerdown", handlePointerDown, true)
    }
  }, [onClose])

  // Immediate <1ms offline SQLite lookup
  useEffect(() => {
    const reqId = ++lookupReqRef.current
    aiReqRef.current += 1
    setIsLookingUp(true)
    setLookupError(null)
    setLookupResult(null)
    setSavedItem(null)
    setExplanation(null)
    setExplainError(null)
    setNoteSaved(false)

    const lookupPromise = runtimeClient.vocab.lookupWord(selection.selectedText, "en")
    const packPromise =
      typeof runtimeClient.vocab.getDictionaryPackStatus === "function"
        ? runtimeClient.vocab.getDictionaryPackStatus("en").catch(() => null)
        : Promise.resolve(null)

    void Promise.all([lookupPromise, packPromise])
      .then(([result, status]) => {
        if (reqId !== lookupReqRef.current) return
        setLookupResult(result)
        setPackStatus(status)
        setSavedItem(result.existingItem ?? null)
      })
      .catch((error: unknown) => {
        if (reqId !== lookupReqRef.current) return
        const message = error instanceof Error ? error.message : String(error)
        setLookupError(message)
      })
      .finally(() => {
        if (reqId === lookupReqRef.current) setIsLookingUp(false)
      })
  }, [selection.selectedText, selection.timestamp, entryId])

  const hasCurrentContext = useMemo(() => {
    if (!savedItem) return false
    const target = effectiveSentence.toLowerCase()
    return savedItem.contexts.some(
      (ctx) =>
        ctx.entryId === entryId && normalizeWhitespace(ctx.sentence).toLowerCase() === target,
    )
  }, [savedItem, entryId, effectiveSentence])

  const buildContextPayload = useCallback((): RuntimeVocabContextInput => {
    return {
      entryId,
      source,
      sentence: effectiveSentence,
      translation: effectiveTranslation,
      quote: selection.selectedText,
      prefix: selection.prefix ?? "",
      suffix: selection.suffix ?? "",
      startOffset: selection.startOffset ?? null,
      endOffset: selection.endOffset ?? null,
    }
  }, [
    entryId,
    source,
    effectiveSentence,
    effectiveTranslation,
    selection.selectedText,
    selection.prefix,
    selection.suffix,
    selection.startOffset,
    selection.endOffset,
  ])

  const handleSaveOrAppend = useCallback(async () => {
    if (isSavingWord) return
    setIsSavingWord(true)
    try {
      if (!savedItem) {
        const result = await runtimeClient.vocab.saveWord({
          term: selection.selectedText,
          lang: "en",
          lemma: lookupResult?.lemma || undefined,
          phonetic: lookupResult?.entry?.phonetic ?? undefined,
          dictSummary: formatDictSummary(lookupResult?.entry),
          context: buildContextPayload(),
        })
        setSavedItem(result.item)
        dispatchVocabUpdated()
        toast.success("已加入词句本")
      } else {
        const added = await runtimeClient.vocab.addContext(savedItem.id, buildContextPayload())
        setSavedItem((prev) => {
          if (!prev) return prev
          const exists = prev.contexts.some((ctx) => ctx.id === added.id)
          return exists ? prev : { ...prev, contexts: [added, ...prev.contexts] }
        })
        dispatchVocabUpdated()
        toast.success("已追加当前例句")
      }
    } catch (error) {
      toast.error(savedItem ? "追加例句失败" : "加入词句本失败", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setIsSavingWord(false)
    }
  }, [isSavingWord, savedItem, selection.selectedText, lookupResult, buildContextPayload])

  const handleExplainInContext = useCallback(async () => {
    if (isExplaining) return
    const reqId = ++aiReqRef.current
    setIsExplaining(true)
    setExplainError(null)
    setNoteSaved(false)
    try {
      const result = await runtimeClient.vocab.explainInContext({
        term: selection.selectedText,
        sentence: effectiveSentence,
        paragraph: paragraph?.trim() || undefined,
        lang: "en",
        targetLanguage,
      })
      if (reqId !== aiReqRef.current) return
      setExplanation(result.explanation)
      if (result.savedItem) {
        setSavedItem(result.savedItem)
      }
    } catch (error) {
      if (reqId !== aiReqRef.current) return
      const message = error instanceof Error ? error.message : String(error)
      setExplainError(message)
      toast.error("AI 语境解析失败", {
        description: message,
      })
    } finally {
      if (reqId === aiReqRef.current) setIsExplaining(false)
    }
  }, [isExplaining, selection.selectedText, effectiveSentence, paragraph, targetLanguage])

  const handleSaveAiNote = useCallback(async () => {
    if (!explanation || isSavingNote) return
    setIsSavingNote(true)
    try {
      const markdown = explanation.rawMarkdown?.trim() || formatFallbackAiNote(explanation)
      if (savedItem) {
        const nextNote = mergeAiNote(savedItem.aiNote, markdown)
        const updated = await runtimeClient.vocab.update(savedItem.id, { aiNote: nextNote })
        setSavedItem(updated)
      } else {
        const result = await runtimeClient.vocab.saveWord({
          term: selection.selectedText,
          lang: "en",
          lemma: lookupResult?.lemma || undefined,
          phonetic: lookupResult?.entry?.phonetic ?? undefined,
          dictSummary: formatDictSummary(lookupResult?.entry),
          aiNote: markdown,
          context: buildContextPayload(),
        })
        setSavedItem(result.item)
      }
      setNoteSaved(true)
      dispatchVocabUpdated()
      toast.success("已保存到词条笔记")
    } catch (error) {
      toast.error("保存词条笔记失败", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setIsSavingNote(false)
    }
  }, [
    explanation,
    isSavingNote,
    savedItem,
    selection.selectedText,
    lookupResult,
    buildContextPayload,
  ])

  const handleOpenSettings = useCallback(() => {
    if (onOpenSettings) {
      onOpenSettings()
    } else {
      try {
        openSettingModal("general")
      } catch {
        // Ignore when setting modal hook is unavailable outside full app shell.
      }
    }
    onClose()
  }, [onOpenSettings, openSettingModal, onClose])

  const position = useMemo(() => {
    const width = Math.max(240, Math.min(POPOVER_WIDTH, viewport.width - VIEWPORT_PADDING * 2))
    const left = clamp(
      selection.rect.left,
      VIEWPORT_PADDING,
      Math.max(VIEWPORT_PADDING, viewport.width - width - VIEWPORT_PADDING),
    )

    const belowTop = selection.rect.bottom + VIEWPORT_PADDING
    const availableBelow = viewport.height - belowTop - VIEWPORT_PADDING
    const availableAbove = selection.rect.top - VIEWPORT_PADDING * 2

    if (availableBelow >= 200 || availableBelow >= availableAbove) {
      return {
        top: belowTop,
        left,
        width,
        maxHeight: Math.max(160, Math.min(POPOVER_MAX_HEIGHT, availableBelow)),
      }
    }

    const maxHeight = Math.max(160, Math.min(POPOVER_MAX_HEIGHT, availableAbove))
    return {
      top: Math.max(VIEWPORT_PADDING, selection.rect.top - VIEWPORT_PADDING - maxHeight),
      left,
      width,
      maxHeight,
    }
  }, [selection.rect, viewport])

  const entry = lookupResult?.entry ?? null
  const displayWord = entry?.word || lookupResult?.normalizedTerm || selection.selectedText.trim()
  const displayLemma = lookupResult?.lemma || entry?.lemma || ""
  const showLemmaBadge =
    Boolean(displayLemma) && displayLemma.toLowerCase() !== displayWord.toLowerCase()
  const showSentenceAudio =
    Boolean(effectiveSentence) && effectiveSentence.toLowerCase() !== displayWord.toLowerCase()
  const isPackMissing = Boolean(packStatus && !packStatus.installed)

  return (
    <RootPortal>
      <div
        ref={popoverRef}
        role="dialog"
        aria-label="查词与语境解析"
        className="pointer-events-auto fixed z-[75] flex flex-col overflow-hidden rounded-xl border border-border/70 bg-material-opaque text-text shadow-xl backdrop-blur-background"
        style={{
          top: position.top,
          left: position.left,
          width: position.width,
          maxHeight: position.maxHeight,
        }}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-2 border-b border-border/60 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="select-text break-words text-base font-semibold text-text">
                {displayWord}
              </span>
              {showLemmaBadge && (
                <span className="rounded bg-fill-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary">
                  词根: {displayLemma}
                </span>
              )}
              {entry?.collins && entry.collins > 0 ? (
                <span
                  className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400"
                  title="柯林斯星级"
                >
                  Collins {"★".repeat(Math.min(5, entry.collins))}
                </span>
              ) : null}
              {entry?.oxford ? (
                <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[11px] font-medium text-sky-600 dark:text-sky-400">
                  Oxford
                </span>
              ) : null}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-text-secondary">
              {entry?.phonetic ? <span className="select-text">/{entry.phonetic}/</span> : null}
              {entry?.pos ? (
                <span className="rounded bg-fill-quaternary px-1.5 py-0.5 text-[11px]">
                  {entry.pos}
                </span>
              ) : null}
              <button
                type="button"
                aria-label="朗读单词"
                title="离线朗读单词"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-text-secondary transition-colors hover:bg-fill hover:text-text"
                onClick={() => speakOfflineText(displayWord, "en")}
              >
                <i className="i-mgc-volume-cute-re text-sm" />
                <span>发音</span>
              </button>
              {savedItem ? (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] text-emerald-600 dark:text-emerald-400">
                  已在词句本
                </span>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭"
            className="shrink-0 rounded-md p-1 text-text-secondary transition-colors hover:bg-fill hover:text-text"
            onClick={onClose}
          >
            <i className="i-mgc-close-cute-re block text-base" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 select-text space-y-3 overflow-y-auto overscroll-contain px-4 py-3 text-sm">
          {isLookingUp ? (
            <div className="flex items-center gap-2 py-2 text-xs text-text-secondary">
              <i className="i-mgc-loading-3-cute-re animate-spin" />
              <span>正在查询本地词典…</span>
            </div>
          ) : lookupError ? (
            <div className="rounded-lg border border-red/30 bg-red/5 px-3 py-2 text-xs text-red">
              <p className="font-medium">离线查词失败</p>
              <p className="mt-1 break-words text-text-secondary">{lookupError}</p>
            </div>
          ) : entry ? (
            <div className="space-y-1.5">
              {entry.translation ? (
                <p className="whitespace-pre-line leading-relaxed text-text">{entry.translation}</p>
              ) : null}
              {entry.definition && entry.definition !== entry.translation ? (
                <p className="whitespace-pre-line text-xs leading-relaxed text-text-secondary">
                  {entry.definition}
                </p>
              ) : null}
            </div>
          ) : isPackMissing ? (
            <div className="space-y-2 rounded-lg border border-border/70 bg-fill-quaternary/60 px-3 py-2.5 text-xs">
              <p className="font-medium text-text">尚未安装英语离线词典</p>
              <p className="leading-relaxed text-text-secondary">
                可前往「设置 → 通用 →
                语言学习」下载离线英语词库以启用本地秒查；你现在仍可直接加入词句本或使用 AI
                语境解析。
              </p>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-text transition-colors hover:bg-fill"
                onClick={handleOpenSettings}
              >
                <i className="i-mgc-settings-7-cute-re text-sm" />
                <span>前往设置下载词库</span>
              </button>
            </div>
          ) : (
            <div className="rounded-lg border border-border/60 bg-fill-quaternary/50 px-3 py-2 text-xs text-text-secondary">
              <span>
                {packStatus?.installed
                  ? "离线词典未收录该词条，你仍可直接加入词句本或使用 AI 语境解析。"
                  : "未命中离线词条。若尚未下载英语离线词库，可前往设置下载；你仍可直接加入词句本或使用 AI 语境解析。"}
              </span>
              {!packStatus?.installed ? (
                <button
                  type="button"
                  className="ml-2 inline-flex items-center gap-0.5 text-accent hover:underline"
                  onClick={handleOpenSettings}
                >
                  前往设置
                </button>
              ) : null}
            </div>
          )}

          {/* Surrounding sentence context */}
          {effectiveSentence ? (
            <div className="rounded-lg border border-border/50 bg-fill-quaternary/40 px-3 py-2 text-xs">
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-text-tertiary">
                <span>所在原句</span>
                {showSentenceAudio ? (
                  <button
                    type="button"
                    aria-label="朗读例句"
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-text-secondary transition-colors hover:bg-fill hover:text-text"
                    onClick={() => speakOfflineText(effectiveSentence, "en")}
                  >
                    <i className="i-mgc-volume-cute-re text-xs" />
                    <span>朗读整句</span>
                  </button>
                ) : null}
              </div>
              <p className="leading-relaxed text-text">{effectiveSentence}</p>
              {effectiveTranslation ? (
                <p className="mt-1.5 border-t border-border/40 pt-1.5 leading-relaxed text-text-secondary">
                  {effectiveTranslation}
                </p>
              ) : null}
            </div>
          ) : null}

          {/* AI Contextual Explanation Section */}
          {isExplaining ? (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-border/60 bg-fill-quaternary/50 px-3 py-2.5 text-xs text-text-secondary"
            >
              <i className="i-mgc-loading-3-cute-re animate-spin" />
              <span>AI 正在结合上下文解析…</span>
            </div>
          ) : explainError ? (
            <div className="space-y-1.5 rounded-lg border border-red/30 bg-red/5 px-3 py-2 text-xs">
              <p className="font-medium text-red">AI 语境解析失败</p>
              <p className="break-words text-text-secondary">{explainError}</p>
            </div>
          ) : explanation ? (
            <div className="space-y-2 rounded-lg border border-accent/25 bg-accent/5 px-3 py-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 font-semibold text-text">
                  <i className="i-mingcute-sparkles-2-line text-sm text-accent" />
                  <span>AI 语境解析</span>
                </span>
                <button
                  type="button"
                  disabled={isSavingNote || noteSaved}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                    noteSaved
                      ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                      : "bg-accent text-white hover:opacity-90 disabled:opacity-60",
                  )}
                  onClick={() => void handleSaveAiNote()}
                >
                  <i
                    className={
                      noteSaved
                        ? "i-mgc-check-cute-re"
                        : isSavingNote
                          ? "i-mgc-loading-3-cute-re animate-spin"
                          : "i-mgc-add-cute-re"
                    }
                  />
                  <span>{noteSaved ? "已保存到词条笔记" : "保存到词条笔记"}</span>
                </button>
              </div>

              <div className="space-y-1.5 leading-relaxed">
                <div>
                  <span className="font-medium text-text">语境含义：</span>
                  <span className="text-text">{explanation.contextMeaning}</span>
                </div>
                {explanation.slangOrNuance ? (
                  <div>
                    <span className="font-medium text-text">俚语 / 语感：</span>
                    <span className="text-text-secondary">{explanation.slangOrNuance}</span>
                  </div>
                ) : null}
                {explanation.grammarNotes ? (
                  <div>
                    <span className="font-medium text-text">搭配与句法：</span>
                    <span className="text-text-secondary">{explanation.grammarNotes}</span>
                  </div>
                ) : null}
                {explanation.examples.length > 0 ? (
                  <div>
                    <span className="font-medium text-text">迁移例句：</span>
                    <ul className="mt-1 list-disc space-y-1 pl-4 text-text-secondary">
                      {explanation.examples.map((example) => (
                        <li key={example}>{example}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        {/* Footer actions */}
        <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-fill-quaternary/30 px-4 py-2.5">
          <button
            type="button"
            disabled={isSavingWord || hasCurrentContext}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
              hasCurrentContext
                ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                : "bg-accent text-white hover:opacity-90 disabled:opacity-60",
            )}
            onClick={() => void handleSaveOrAppend()}
          >
            <i
              className={
                isSavingWord
                  ? "i-mgc-loading-3-cute-re animate-spin"
                  : hasCurrentContext
                    ? "i-mgc-check-cute-re"
                    : "i-mgc-add-cute-re"
              }
            />
            <span>
              {hasCurrentContext ? "已收录当前例句" : savedItem ? "追加当前例句" : "加入词句本"}
            </span>
          </button>

          <button
            type="button"
            disabled={isExplaining}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-text transition-colors hover:bg-fill disabled:opacity-60"
            onClick={() => void handleExplainInContext()}
          >
            <i
              className={
                isExplaining ? "i-mgc-loading-3-cute-re animate-spin" : "i-mingcute-sparkles-2-line"
              }
            />
            <span>{explanation ? "重新 AI 解析" : "AI 语境解析"}</span>
          </button>
        </div>
      </div>
    </RootPortal>
  )
}
