import { Button } from "@suhui/components/ui/button/index.js"
import { Input, TextArea } from "@suhui/components/ui/input/index.js"
import type { SupportedActionLanguage } from "@suhui/shared"
import type {
  VocabContextWithEntry,
  VocabItemWithContexts,
  VocabSourceFilter,
  VocabStatus,
} from "@suhui/shared/vocab"
import type { RuntimeVocabExportFormat } from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { cn } from "@suhui/utils/utils"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import { useActionLanguage } from "~/atoms/settings/general"
import { useNavigateEntry } from "~/hooks/biz/useNavigateEntry"
import { toast } from "~/lib/toast"
import { useSubViewTitle } from "~/modules/app-layout/subview/hooks"

import {
  buildVocabTracebackNavigation,
  dispatchVocabUpdatedEvent,
  formatVocabPhonetic,
  isXVocabContext,
  speakVocabText,
  splitSentenceByTarget,
  VocabReviewView,
} from "./VocabReviewView"

const VOCAB_LIBRARY_QUERY_KEY = ["vocab-library"] as const
const VOCAB_DUE_QUERY_KEY = ["vocab-due-count"] as const

const STATUS_FILTERS: ReadonlyArray<{
  status: VocabStatus | undefined
  labelKey:
    | "vocab.filter.all"
    | "vocab.status.new"
    | "vocab.status.learning"
    | "vocab.status.mastered"
}> = [
  { status: undefined, labelKey: "vocab.filter.all" },
  { status: "new", labelKey: "vocab.status.new" },
  { status: "learning", labelKey: "vocab.status.learning" },
  { status: "mastered", labelKey: "vocab.status.mastered" },
]

const STATUS_ACTIONS: ReadonlyArray<{
  status: VocabStatus
  labelKey: "vocab.status.new" | "vocab.status.learning" | "vocab.status.mastered"
}> = [
  { status: "new", labelKey: "vocab.status.new" },
  { status: "learning", labelKey: "vocab.status.learning" },
  { status: "mastered", labelKey: "vocab.status.mastered" },
]

const SOURCE_FILTERS: ReadonlyArray<{
  source: VocabSourceFilter
  labelKey: "vocab.filter.all" | "vocab.source.rss" | "vocab.source.x"
}> = [
  { source: "all", labelKey: "vocab.filter.all" },
  { source: "rss", labelKey: "vocab.source.rss" },
  { source: "x", labelKey: "vocab.source.x" },
]

function triggerBlobDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  anchor.style.display = "none"
  document.body.append(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    URL.revokeObjectURL(url)
  }
}

function getStatusBadgeClass(status: VocabStatus): string {
  switch (status) {
    case "new": {
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300"
    }
    case "learning": {
      return "bg-sky-500/15 text-sky-700 dark:text-sky-300"
    }
    case "mastered": {
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
    }
  }
}

export function VocabLibraryPage() {
  const { t } = useTranslation("app")
  useSubViewTitle(t("vocab.title"), t("vocab.title"))

  const queryClient = useQueryClient()
  const navigateEntry = useNavigateEntry()
  const actionLanguage = useActionLanguage() as SupportedActionLanguage

  const [reviewMode, setReviewMode] = useState(false)
  const [lang, setLang] = useState<string>("")
  const [status, setStatus] = useState<VocabStatus>()
  const [sourceFilter, setSourceFilter] = useState<VocabSourceFilter>("all")
  const [searchInput, setSearchInput] = useState("")
  const deferredSearch = useDeferredValue(searchInput.trim())

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [noteDraft, setNoteDraft] = useState("")
  const [isSavingNote, setIsSavingNote] = useState(false)
  const [isExplaining, setIsExplaining] = useState(false)
  const [isUpdatingStatus, setIsUpdatingStatus] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [exportingFormat, setExportingFormat] = useState<RuntimeVocabExportFormat | null>(null)

  const listQuery = useInfiniteQuery({
    queryKey: [
      ...VOCAB_LIBRARY_QUERY_KEY,
      lang || "all",
      status ?? "all",
      sourceFilter,
      deferredSearch,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      runtimeClient.vocab.list({
        ...(lang ? { lang } : {}),
        ...(status ? { status } : {}),
        ...(sourceFilter !== "all" ? { sourceType: sourceFilter } : {}),
        ...(deferredSearch ? { query: deferredSearch } : {}),
        cursor: pageParam,
        limit: 50,
      }),
    getNextPageParam: (page) => (page.hasMore ? (page.nextCursor ?? undefined) : undefined),
    staleTime: 0,
    retry: false,
  })

  const dueQuery = useQuery({
    queryKey: [...VOCAB_DUE_QUERY_KEY, lang || "all"],
    queryFn: () =>
      runtimeClient.vocab.listDueForReview({
        ...(lang ? { lang } : {}),
        limit: 100,
      }),
    staleTime: 0,
    retry: false,
  })

  const items = useMemo(
    () => listQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [listQuery.data],
  )
  const totalCount = listQuery.data?.pages[0]?.total ?? items.length
  const dueCount = dueQuery.data?.length ?? 0

  const selectedItem = useMemo<VocabItemWithContexts | null>(() => {
    if (items.length === 0) return null
    if (selectedId) {
      const matched = items.find((item) => item.id === selectedId)
      if (matched) return matched
    }
    return items[0] ?? null
  }, [items, selectedId])

  useEffect(() => {
    if (selectedItem && selectedItem.id !== selectedId) {
      setSelectedId(selectedItem.id)
    } else if (!selectedItem && selectedId !== null) {
      setSelectedId(null)
    }
  }, [selectedId, selectedItem])

  useEffect(() => {
    setNoteDraft(selectedItem?.aiNote ?? "")
  }, [selectedItem?.id, selectedItem?.aiNote])

  const refreshAll = useCallback(async () => {
    await Promise.all([listQuery.refetch(), dueQuery.refetch()])
  }, [dueQuery, listQuery])

  useEffect(() => {
    const handleExternalUpdate = () => {
      void queryClient.invalidateQueries({ queryKey: VOCAB_LIBRARY_QUERY_KEY })
      void queryClient.invalidateQueries({ queryKey: VOCAB_DUE_QUERY_KEY })
    }
    window.addEventListener("suhui:vocab-updated", handleExternalUpdate)
    window.addEventListener("vocab-updated", handleExternalUpdate)
    return () => {
      window.removeEventListener("suhui:vocab-updated", handleExternalUpdate)
      window.removeEventListener("vocab-updated", handleExternalUpdate)
    }
  }, [queryClient])

  const handleSpeak = (text: string, textLang?: string) => {
    const ok = speakVocabText(text, textLang)
    if (!ok) {
      toast.info(t("vocab.toast.tts_unavailable"))
    }
  }

  const handleTraceback = (context: VocabContextWithEntry) => {
    if (!context.articleId) return
    navigateEntry(buildVocabTracebackNavigation(context))
  }

  const handleStatusChange = async (item: VocabItemWithContexts, nextStatus: VocabStatus) => {
    if (isUpdatingStatus || item.status === nextStatus) return
    setIsUpdatingStatus(true)
    try {
      await runtimeClient.vocab.update(item.id, { status: nextStatus })
      dispatchVocabUpdatedEvent()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: VOCAB_LIBRARY_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: VOCAB_DUE_QUERY_KEY }),
      ])
      toast.success(t("vocab.toast.status_updated"))
    } catch (error) {
      toast.error(t("vocab.toast.status_update_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setIsUpdatingStatus(false)
    }
  }

  const handleSaveNote = async (item: VocabItemWithContexts) => {
    if (isSavingNote) return
    setIsSavingNote(true)
    try {
      const normalized = noteDraft.trim() || null
      const updated = await runtimeClient.vocab.update(item.id, { aiNote: normalized })
      setNoteDraft(updated.aiNote ?? "")
      dispatchVocabUpdatedEvent()
      await queryClient.invalidateQueries({ queryKey: VOCAB_LIBRARY_QUERY_KEY })
      toast.success(t("vocab.toast.note_saved"))
    } catch (error) {
      toast.error(t("vocab.toast.note_save_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setIsSavingNote(false)
    }
  }

  const handleAiExplain = async (item: VocabItemWithContexts) => {
    if (isExplaining) return
    setIsExplaining(true)
    try {
      const firstSentence = item.contexts[0]?.sentence?.trim() || item.term
      const result = await runtimeClient.vocab.explainInContext({
        term: item.term,
        sentence: firstSentence,
        lang: item.lang,
        targetLanguage: actionLanguage,
        saveToVocabId: item.id,
        saveNoteMode: item.aiNote?.trim() ? "append" : "replace",
      })
      const nextNote = result.savedItem?.aiNote ?? result.explanation.rawMarkdown
      setNoteDraft(nextNote)
      dispatchVocabUpdatedEvent()
      await queryClient.invalidateQueries({ queryKey: VOCAB_LIBRARY_QUERY_KEY })
      toast.success(t("vocab.toast.ai_explain_succeeded"))
    } catch (error) {
      toast.error(t("vocab.toast.ai_explain_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setIsExplaining(false)
    }
  }

  const handleDelete = async (item: VocabItemWithContexts) => {
    if (isDeleting) return
    setIsDeleting(true)
    try {
      await runtimeClient.vocab.delete(item.id)
      dispatchVocabUpdatedEvent()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: VOCAB_LIBRARY_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: VOCAB_DUE_QUERY_KEY }),
      ])
      toast.success(t("vocab.toast.deleted"))
    } catch (error) {
      toast.error(t("vocab.toast.delete_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setIsDeleting(false)
    }
  }

  const handleExport = async (format: RuntimeVocabExportFormat) => {
    if (exportingFormat) return
    setExportingFormat(format)
    try {
      const result = await runtimeClient.vocab.exportVocab({
        format,
        ...(lang ? { lang } : {}),
        ...(status ? { status } : {}),
        ...(sourceFilter !== "all" ? { sourceType: sourceFilter } : {}),
        ...(deferredSearch ? { query: deferredSearch } : {}),
      })
      if (result.itemCount === 0) {
        toast.info(t("vocab.toast.export_empty"))
        return
      }
      triggerBlobDownload(result.filename, result.content, result.mimeType)
      toast.success(t("vocab.toast.export_succeeded", { count: result.itemCount }))
    } catch (error) {
      toast.error(t("vocab.toast.export_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setExportingFormat(null)
    }
  }

  const getStatusLabel = (value: VocabStatus) => {
    switch (value) {
      case "new": {
        return t("vocab.status.new")
      }
      case "learning": {
        return t("vocab.status.learning")
      }
      case "mastered": {
        return t("vocab.status.mastered")
      }
    }
  }

  const getContextSourceLabel = (context: VocabContextWithEntry) => {
    if (context.source === "x_reply") return t("vocab.source.x_reply")
    if (isXVocabContext(context)) return t("vocab.source.x")
    if (context.source === "readability") return t("vocab.source.readability")
    return t("vocab.source.rss")
  }

  const hasActiveFilters = Boolean(lang || status || sourceFilter !== "all" || deferredSearch)
  const noteIsDirty = selectedItem ? noteDraft !== (selectedItem.aiNote ?? "") : false

  if (reviewMode) {
    return (
      <VocabReviewView
        lang={lang || undefined}
        onClose={() => {
          setReviewMode(false)
          void refreshAll()
        }}
        onSessionChange={() => {
          void queryClient.invalidateQueries({ queryKey: VOCAB_LIBRARY_QUERY_KEY })
          void queryClient.invalidateQueries({ queryKey: VOCAB_DUE_QUERY_KEY })
        }}
        onTracebackContext={handleTraceback}
      />
    )
  }

  return (
    <main className="mx-auto w-full max-w-6xl space-y-6 px-6 pb-10">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-semibold text-text">{t("vocab.title")}</h1>
            {dueCount > 0 && (
              <span className="rounded-full bg-accent/15 px-2.5 py-0.5 text-xs font-medium text-accent">
                {t("vocab.due_badge", { count: dueCount })}
              </span>
            )}
          </div>
          <p className="text-sm text-text-secondary">{t("vocab.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" onClick={() => setReviewMode(true)}>
            {`${t("vocab.start_review")}${dueCount > 0 ? ` (${dueCount})` : ""}`}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={exportingFormat !== null}
            onClick={() => void handleExport("anki-tsv")}
          >
            {t("vocab.export_anki")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={exportingFormat !== null}
            onClick={() => void handleExport("markdown")}
          >
            {t("vocab.export_markdown")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={listQuery.isFetching || dueQuery.isFetching}
            onClick={() => void refreshAll()}
          >
            {t("vocab.refresh")}
          </Button>
        </div>
      </header>

      {/* Filter Bar */}
      <section className="space-y-3 rounded-xl border border-border bg-material-thin p-4">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-text-secondary">
            <span>{t("vocab.filter.language")}</span>
            <select
              aria-label={t("vocab.filter.language")}
              value={lang}
              onChange={(event) => setLang(event.target.value)}
              className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-text focus:border-accent focus:outline-none"
            >
              <option value="">{t("vocab.filter.all_languages")}</option>
              <option value="en">{t("vocab.filter.lang_en")}</option>
            </select>
          </label>

          <div
            className="flex flex-wrap gap-1 rounded-lg bg-fill-quaternary p-1"
            role="group"
            aria-label={t("vocab.filter.status")}
          >
            {STATUS_FILTERS.map((filter) => (
              <Button
                key={filter.labelKey}
                size="sm"
                variant={status === filter.status ? "primary" : "ghost"}
                aria-pressed={status === filter.status}
                onClick={() => setStatus(filter.status)}
              >
                {t(filter.labelKey)}
              </Button>
            ))}
          </div>

          <div
            className="flex flex-wrap gap-1 rounded-lg bg-fill-quaternary p-1"
            role="group"
            aria-label={t("vocab.filter.source")}
          >
            {SOURCE_FILTERS.map((filter) => (
              <Button
                key={filter.source}
                size="sm"
                variant={sourceFilter === filter.source ? "primary" : "ghost"}
                aria-pressed={sourceFilter === filter.source}
                onClick={() => setSourceFilter(filter.source)}
              >
                {t(filter.labelKey)}
              </Button>
            ))}
          </div>
        </div>

        <div className="relative">
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder={t("vocab.search_placeholder")}
            aria-label={t("vocab.search_placeholder")}
          />
        </div>
      </section>

      {listQuery.isPending && (
        <p role="status" className="py-12 text-center text-sm text-text-secondary">
          {t("vocab.loading")}
        </p>
      )}

      {listQuery.isError && (
        <div role="alert" className="space-y-3 rounded-xl border border-border p-5">
          <p className="font-medium text-text">{t("vocab.load_failed")}</p>
          <p className="select-text break-words text-sm text-text-secondary">
            {listQuery.error instanceof Error ? listQuery.error.message : String(listQuery.error)}
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={listQuery.isFetching}
            onClick={() =>
              void (listQuery.isFetchNextPageError
                ? listQuery.fetchNextPage()
                : listQuery.refetch())
            }
          >
            {t("vocab.reload")}
          </Button>
        </div>
      )}

      {!listQuery.isPending && !listQuery.isError && items.length === 0 && (
        <div className="rounded-xl border border-dashed border-border px-6 py-16 text-center">
          <p className="font-medium text-text">
            {hasActiveFilters ? t("vocab.empty.filtered") : t("vocab.empty.title")}
          </p>
          <p className="mt-2 text-sm text-text-secondary">{t("vocab.empty.description")}</p>
        </div>
      )}

      {items.length > 0 && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          {/* Left column: Word list */}
          <div className="space-y-3">
            <ul className="space-y-2.5" aria-label={t("vocab.title")}>
              {items.map((item) => {
                const isSelected = selectedItem?.id === item.id
                const formattedPhonetic = formatVocabPhonetic(item.phonetic)
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => setSelectedId(item.id)}
                      className={cn(
                        "w-full space-y-2 rounded-xl border p-4 text-left transition-colors",
                        isSelected
                          ? "border-accent bg-accent/5 shadow-sm"
                          : "border-border bg-material-thin hover:border-border/80 hover:bg-fill-quaternary/40",
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-baseline gap-2">
                            <span className="truncate text-base font-semibold text-text">
                              {item.term}
                            </span>
                            {formattedPhonetic && (
                              <span className="truncate font-mono text-xs text-text-secondary">
                                {formattedPhonetic}
                              </span>
                            )}
                          </div>
                        </div>
                        <span
                          className={cn(
                            "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
                            getStatusBadgeClass(item.status),
                          )}
                        >
                          {getStatusLabel(item.status)}
                        </span>
                      </div>

                      {(item.dictSummary || item.aiNote) && (
                        <p className="line-clamp-2 text-xs leading-relaxed text-text-secondary">
                          {item.dictSummary || item.aiNote}
                        </p>
                      )}

                      <div className="flex items-center justify-between gap-2 text-[11px] text-text-tertiary">
                        <span className="font-mono uppercase">{item.lang}</span>
                        <span>{t("vocab.contexts_count", { count: item.contexts.length })}</span>
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs text-text-secondary">
              <span>
                {t("vocab.count_summary", {
                  shown: items.length,
                  total: totalCount,
                })}
              </span>
              {listQuery.hasNextPage && !listQuery.isFetchNextPageError && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={listQuery.isFetching}
                  onClick={() => void listQuery.fetchNextPage()}
                >
                  {listQuery.isFetchingNextPage ? t("vocab.loading_more") : t("vocab.load_more")}
                </Button>
              )}
            </div>
          </div>

          {/* Right column: Detail pane */}
          <section
            aria-label="词条详情"
            className="h-fit space-y-6 rounded-xl border border-border bg-material-thin p-6"
          >
            {!selectedItem ? (
              <p className="py-12 text-center text-sm text-text-secondary">
                {t("vocab.detail.select_prompt")}
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-baseline gap-2.5">
                      <h2 className="select-text text-2xl font-semibold text-text">
                        {selectedItem.term}
                      </h2>
                      {formatVocabPhonetic(selectedItem.phonetic) && (
                        <span className="select-text font-mono text-sm text-text-secondary">
                          {formatVocabPhonetic(selectedItem.phonetic)}
                        </span>
                      )}
                      <span className="rounded bg-fill-quaternary px-1.5 py-0.5 font-mono text-[11px] uppercase text-text-secondary">
                        {selectedItem.lang}
                      </span>
                    </div>

                    {selectedItem.lemma.toLowerCase() !== selectedItem.term.toLowerCase() && (
                      <p className="text-xs text-text-secondary">
                        {t("vocab.detail.lemma")}:{" "}
                        <span className="select-text font-mono text-text">
                          {selectedItem.lemma}
                        </span>
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleSpeak(selectedItem.term, selectedItem.lang)}
                    >
                      <i className="i-mgc-volume-cute-re mr-1.5 size-3.5" aria-hidden />
                      {t("vocab.detail.pronounce_word")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={isDeleting}
                      onClick={() => void handleDelete(selectedItem)}
                    >
                      {t("vocab.detail.delete")}
                    </Button>
                  </div>
                </div>

                {/* Mastery status quick toggle */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-xs font-medium text-text-secondary">
                    {t("vocab.filter.status")}
                  </span>
                  <div
                    className="flex gap-1 rounded-lg bg-fill-quaternary p-1"
                    role="group"
                    aria-label="切换掌握度"
                  >
                    {STATUS_ACTIONS.map((option) => (
                      <Button
                        key={option.status}
                        size="sm"
                        disabled={isUpdatingStatus}
                        variant={selectedItem.status === option.status ? "primary" : "ghost"}
                        aria-pressed={selectedItem.status === option.status}
                        onClick={() => void handleStatusChange(selectedItem, option.status)}
                      >
                        {t(option.labelKey)}
                      </Button>
                    ))}
                  </div>
                </div>

                {/* Dictionary summary */}
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                    {t("vocab.detail.dict_summary")}
                  </h3>
                  <p className="select-text whitespace-pre-wrap break-words rounded-lg bg-background/60 p-3.5 text-sm leading-relaxed text-text">
                    {selectedItem.dictSummary || t("vocab.detail.no_dict_summary")}
                  </p>
                </div>

                {/* AI context note (inline editable + AI Context Explain) */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                      {t("vocab.detail.ai_note")}
                    </h3>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isExplaining}
                        onClick={() => void handleAiExplain(selectedItem)}
                      >
                        {isExplaining
                          ? t("vocab.detail.ai_explaining")
                          : t("vocab.detail.ai_explain")}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={isSavingNote || !noteIsDirty}
                        onClick={() => void handleSaveNote(selectedItem)}
                      >
                        {isSavingNote ? t("vocab.detail.saving") : t("vocab.detail.save_note")}
                      </Button>
                    </div>
                  </div>
                  <TextArea
                    aria-label={t("vocab.detail.ai_note")}
                    rows={4}
                    value={noteDraft}
                    onChange={(event) => setNoteDraft(event.target.value)}
                    placeholder={t("vocab.detail.ai_note_placeholder")}
                    className="select-text text-sm leading-relaxed"
                  />
                </div>

                {/* Saved real-sentence contexts */}
                <div className="space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                    {t("vocab.detail.contexts", { count: selectedItem.contexts.length })}
                  </h3>

                  {selectedItem.contexts.length === 0 ? (
                    <p className="text-sm text-text-secondary">{t("vocab.detail.no_contexts")}</p>
                  ) : (
                    <ul className="space-y-3" aria-label="原句列表">
                      {selectedItem.contexts.map((ctx) => {
                        const segments = splitSentenceByTarget(ctx.sentence, [
                          ctx.quote,
                          selectedItem.term,
                          selectedItem.lemma,
                        ])
                        const articleLabel = ctx.articleId
                          ? ctx.articleTitle || t("vocab.detail.untitled_article")
                          : t("vocab.detail.article_unavailable")

                        return (
                          <li
                            key={ctx.id}
                            className="space-y-3 rounded-xl border border-border/80 bg-background/60 p-4"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="rounded bg-fill-quaternary px-2 py-0.5 text-text">
                                  {getContextSourceLabel(ctx)}
                                </span>
                                <time dateTime={new Date(ctx.createdAt).toISOString()}>
                                  {new Date(ctx.createdAt).toLocaleString()}
                                </time>
                              </div>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => handleSpeak(ctx.sentence, selectedItem.lang)}
                              >
                                <i className="i-mgc-volume-cute-re mr-1 size-3.5" aria-hidden />
                                {t("vocab.detail.pronounce_sentence")}
                              </Button>
                            </div>

                            <blockquote className="select-text whitespace-pre-wrap break-words border-l-2 border-accent pl-3.5 text-sm leading-relaxed text-text">
                              {segments.map((segment) =>
                                segment.matched ? (
                                  <mark
                                    key={`mark:${segment.offset}`}
                                    className="rounded bg-accent/20 px-1 py-0.5 font-semibold text-text"
                                  >
                                    {segment.text}
                                  </mark>
                                ) : (
                                  <span key={`text:${segment.offset}`}>{segment.text}</span>
                                ),
                              )}
                            </blockquote>

                            {ctx.translation && (
                              <p className="select-text text-xs leading-relaxed text-text-secondary">
                                {ctx.translation}
                              </p>
                            )}

                            <div className="flex items-center justify-between gap-3 border-t border-border/70 pt-2.5">
                              <div className="min-w-0">
                                {ctx.articleId ? (
                                  <button
                                    type="button"
                                    className="block max-w-full truncate text-left text-sm font-medium text-accent hover:underline"
                                    onClick={() => handleTraceback(ctx)}
                                  >
                                    {articleLabel}
                                  </button>
                                ) : (
                                  <p className="truncate text-sm font-medium text-text-secondary">
                                    {articleLabel}
                                  </p>
                                )}
                                {ctx.feedTitle && (
                                  <p className="mt-0.5 truncate text-xs text-text-tertiary">
                                    {ctx.feedTitle}
                                  </p>
                                )}
                              </div>

                              {ctx.articleId && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  buttonClassName="shrink-0"
                                  onClick={() => handleTraceback(ctx)}
                                >
                                  {t("vocab.detail.traceback")}
                                </Button>
                              )}
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </main>
  )
}
