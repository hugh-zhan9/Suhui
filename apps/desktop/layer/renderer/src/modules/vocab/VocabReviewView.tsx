import { Button } from "@suhui/components/ui/button/index.js"
import { FeedViewType } from "@suhui/constants"
import type {
  RuntimeVocabDueReviewItem,
  VocabContextWithEntry,
  VocabReviewRating,
} from "@suhui/store/runtime"
import { runtimeClient } from "@suhui/store/runtime"
import { getSubscriptionByFeedId } from "@suhui/store/subscription/getter"
import { cn } from "@suhui/utils/utils"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import { useNavigateEntry } from "~/hooks/biz/useNavigateEntry"
import { toast } from "~/lib/toast"

const TTS_LOCALE_BY_LANG: Record<string, string> = {
  en: "en-US",
  ja: "ja-JP",
  fr: "fr-FR",
  es: "es-ES",
  de: "de-DE",
  ko: "ko-KR",
  zh: "zh-CN",
}

export function speakVocabText(text: string, lang = "en"): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (
    typeof window === "undefined" ||
    window.speechSynthesis === undefined ||
    typeof SpeechSynthesisUtterance === "undefined"
  ) {
    return false
  }

  try {
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(trimmed)
    const normalizedLang = lang.trim() || "en"
    const baseLang = normalizedLang.toLowerCase().split("-")[0] ?? "en"
    utterance.lang = normalizedLang.includes("-")
      ? normalizedLang
      : (TTS_LOCALE_BY_LANG[baseLang] ?? normalizedLang)
    window.speechSynthesis.speak(utterance)
    return true
  } catch {
    return false
  }
}

export function formatVocabPhonetic(phonetic: string | null | undefined): string | null {
  const trimmed = phonetic?.trim()
  if (!trimmed) return null
  if (
    (trimmed.startsWith("/") && trimmed.endsWith("/")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return trimmed
  }
  return `/${trimmed}/`
}

export function formatReviewInterval(intervalDays: number): string {
  if (!Number.isFinite(intervalDays) || intervalDays <= 0) return "<1 分钟"
  if (intervalDays < 1 / 24) {
    const minutes = Math.max(1, Math.round(intervalDays * 24 * 60))
    return `${minutes} 分钟`
  }
  if (intervalDays < 1) {
    const hours = Math.max(1, Math.round(intervalDays * 24))
    return `${hours} 小时`
  }
  if (intervalDays < 30) {
    const days = Math.max(1, Math.round(intervalDays))
    return `${days} 天`
  }
  if (intervalDays < 365) {
    const months = (intervalDays / 30).toFixed(1).replace(/\.0$/, "")
    return `${months} 个月`
  }
  const years = (intervalDays / 365).toFixed(1).replace(/\.0$/, "")
  return `${years} 年`
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function splitSentenceByTarget(
  sentence: string,
  candidates: Array<string | null | undefined>,
): Array<{ text: string; matched: boolean; offset: number }> {
  if (!sentence) return []

  const seen = new Set<string>()
  const needles: string[] = []
  for (const raw of candidates) {
    const trimmed = raw?.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    needles.push(trimmed)
  }

  for (const needle of needles) {
    const isAsciiWord = /^[a-z0-9][a-z0-9' -]*[a-z0-9]$|^[a-z0-9]$/i.test(needle)
    const pattern = isAsciiWord
      ? new RegExp(`\\b(${escapeRegExp(needle)})\\b`, "gi")
      : new RegExp(`(${escapeRegExp(needle)})`, "gi")

    const parts: Array<{ text: string; matched: boolean; offset: number }> = []
    let lastIndex = 0
    let found = false
    for (const match of sentence.matchAll(pattern)) {
      const start = match.index ?? 0
      const matchedText = match[0]
      if (!matchedText) continue
      found = true
      if (start > lastIndex) {
        parts.push({ text: sentence.slice(lastIndex, start), matched: false, offset: lastIndex })
      }
      parts.push({ text: matchedText, matched: true, offset: start })
      lastIndex = start + matchedText.length
    }

    if (found) {
      if (lastIndex < sentence.length) {
        parts.push({ text: sentence.slice(lastIndex), matched: false, offset: lastIndex })
      }
      return parts
    }
  }

  return [{ text: sentence, matched: false, offset: 0 }]
}

export function isXVocabContext(
  context: Pick<VocabContextWithEntry, "source" | "feedUrl" | "articleUrl">,
): boolean {
  if (context.source === "x_reply") return true
  if (context.feedUrl?.toLowerCase().startsWith("x://")) return true
  if (
    context.articleUrl &&
    /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i.test(context.articleUrl)
  ) {
    return true
  }
  return false
}

export function buildVocabTracebackNavigation(context: VocabContextWithEntry): {
  entryId: string
  feedId: string | null
  view: FeedViewType
  backPath: string
} {
  const normalizedFeedId = context.feedId?.trim() || null
  const subscription = normalizedFeedId ? getSubscriptionByFeedId(normalizedFeedId) : undefined
  const view =
    subscription?.view ??
    (isXVocabContext(context) ? FeedViewType.SocialMedia : FeedViewType.Articles)
  const quote = context.quote?.trim() || context.sentence?.trim() || ""
  const query = `vocabContext=${encodeURIComponent(context.id)}&vocabSource=${encodeURIComponent(context.source)}&vocabQuote=${encodeURIComponent(quote)}`

  return {
    entryId: `${encodeURIComponent(context.entryId)}?${query}`,
    feedId: normalizedFeedId,
    view,
    backPath: "/vocabulary",
  }
}

export function dispatchVocabUpdatedEvent() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("suhui:vocab-updated"))
  }
}

type ReviewDisplayMode = "highlight" | "cloze"

const RATING_OPTIONS: ReadonlyArray<{
  rating: VocabReviewRating
  shortcut: "1" | "2" | "3" | "4"
  labelKey:
    | "vocab.review.rating.again"
    | "vocab.review.rating.hard"
    | "vocab.review.rating.good"
    | "vocab.review.rating.easy"
  toneClass: string
}> = [
  {
    rating: "again",
    shortcut: "1",
    labelKey: "vocab.review.rating.again",
    toneClass:
      "border-red-500/30 bg-red-500/5 hover:border-red-500/60 hover:bg-red-500/10 text-red-700 dark:text-red-300",
  },
  {
    rating: "hard",
    shortcut: "2",
    labelKey: "vocab.review.rating.hard",
    toneClass:
      "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/60 hover:bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  {
    rating: "good",
    shortcut: "3",
    labelKey: "vocab.review.rating.good",
    toneClass:
      "border-sky-500/30 bg-sky-500/5 hover:border-sky-500/60 hover:bg-sky-500/10 text-sky-700 dark:text-sky-300",
  },
  {
    rating: "easy",
    shortcut: "4",
    labelKey: "vocab.review.rating.easy",
    toneClass:
      "border-emerald-500/30 bg-emerald-500/5 hover:border-emerald-500/60 hover:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
]

interface SessionStats {
  totalReviewed: number
  masteredCount: number
  counts: Record<VocabReviewRating, number>
}

const INITIAL_STATS: SessionStats = {
  totalReviewed: 0,
  masteredCount: 0,
  counts: {
    again: 0,
    hard: 0,
    good: 0,
    easy: 0,
  },
}

export interface VocabReviewViewProps {
  lang?: string
  onClose: () => void
  onSessionChange?: () => void
  onTracebackContext?: (context: VocabContextWithEntry) => void
}

export function VocabReviewView({
  lang,
  onClose,
  onSessionChange,
  onTracebackContext,
}: VocabReviewViewProps) {
  const { t } = useTranslation("app")
  const navigateEntry = useNavigateEntry()

  const [cards, setCards] = useState<RuntimeVocabDueReviewItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [currentIndex, setCurrentIndex] = useState(0)
  const [isFlipped, setIsFlipped] = useState(false)
  const [displayMode, setDisplayMode] = useState<ReviewDisplayMode>("highlight")
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [stats, setStats] = useState<SessionStats>(INITIAL_STATS)

  const loadDueCards = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const due = await runtimeClient.vocab.listDueForReview({
        ...(lang ? { lang } : {}),
        limit: 100,
      })
      setCards(due)
      setCurrentIndex(0)
      setIsFlipped(false)
      setStats(INITIAL_STATS)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [lang])

  useEffect(() => {
    void loadDueCards()
  }, [loadDueCards])

  const currentCard = cards[currentIndex] ?? null
  const isCompleted = !loading && !loadError && cards.length > 0 && currentIndex >= cards.length
  const isEmpty = !loading && !loadError && cards.length === 0

  const primaryContext = currentCard?.contexts[0] ?? null
  const secondaryContexts = useMemo(
    () => (currentCard ? currentCard.contexts.slice(1) : []),
    [currentCard],
  )

  const handleSpeak = useCallback(
    (text: string, textLang?: string) => {
      const ok = speakVocabText(text, textLang)
      if (!ok) {
        toast.info(t("vocab.toast.tts_unavailable"))
      }
    },
    [t],
  )

  const handleTraceback = useCallback(
    (context: VocabContextWithEntry) => {
      if (!context.articleId) return
      if (onTracebackContext) {
        onTracebackContext(context)
        return
      }
      navigateEntry(buildVocabTracebackNavigation(context))
    },
    [navigateEntry, onTracebackContext],
  )

  const handleRate = useCallback(
    async (rating: VocabReviewRating) => {
      if (!currentCard || isSubmitting) return
      setIsSubmitting(true)
      try {
        const result = await runtimeClient.vocab.review(currentCard.id, rating)
        dispatchVocabUpdatedEvent()
        onSessionChange?.()
        setStats((prev) => ({
          totalReviewed: prev.totalReviewed + 1,
          masteredCount:
            prev.masteredCount +
            (currentCard.status !== "mastered" && result.schedule.status === "mastered" ? 1 : 0),
          counts: {
            ...prev.counts,
            [rating]: prev.counts[rating] + 1,
          },
        }))
        setIsFlipped(false)
        setCurrentIndex((prev) => prev + 1)
      } catch (error) {
        toast.error(t("vocab.review.submit_failed"), {
          description: error instanceof Error ? error.message : String(error),
        })
      } finally {
        setIsSubmitting(false)
      }
    },
    [currentCard, isSubmitting, onSessionChange, t],
  )

  useEffect(() => {
    if (!currentCard) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return
      }

      if (!isFlipped) {
        if (event.code === "Space" || event.key === " ") {
          event.preventDefault()
          setIsFlipped(true)
        }
        return
      }

      if (isSubmitting) return

      const matched = RATING_OPTIONS.find((option) => option.shortcut === event.key)
      if (matched) {
        event.preventDefault()
        void handleRate(matched.rating)
      }
    }

    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [currentCard, handleRate, isFlipped, isSubmitting])

  const renderSentence = (
    sentence: string,
    mode: ReviewDisplayMode,
    quote?: string | null,
    term?: string | null,
    lemma?: string | null,
  ) => {
    const segments = splitSentenceByTarget(sentence, [quote, term, lemma])
    return segments.map((segment) => {
      if (!segment.matched) {
        return <span key={`text:${segment.offset}`}>{segment.text}</span>
      }
      if (mode === "cloze") {
        return (
          <span
            key={`cloze:${segment.offset}`}
            data-testid="vocab-cloze-blank"
            className="mx-0.5 inline-block rounded border-b-2 border-accent bg-fill-quaternary px-2.5 py-0.5 font-mono text-sm font-semibold text-accent"
          >
            ______
          </span>
        )
      }
      return (
        <mark
          key={`mark:${segment.offset}`}
          className="rounded bg-accent/20 px-1 py-0.5 font-semibold text-text"
        >
          {segment.text}
        </mark>
      )
    })
  }

  const getContextSourceLabel = (context: VocabContextWithEntry) => {
    if (context.source === "x_reply") return t("vocab.source.x_reply")
    if (isXVocabContext(context)) return t("vocab.source.x")
    if (context.source === "readability") return t("vocab.source.readability")
    return t("vocab.source.rss")
  }

  const handleCardSurfaceClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (isFlipped) return
    const target = event.target as HTMLElement | null
    if (target?.closest("button, a, input, textarea, select")) return
    setIsFlipped(true)
  }

  const progressPercent =
    cards.length > 0 ? Math.min(100, Math.round((currentIndex / cards.length) * 100)) : 0

  return (
    <section
      className="mx-auto w-full max-w-3xl space-y-6 px-6 pb-10"
      aria-label={t("vocab.review.title")}
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t("vocab.review.back")}
          </Button>
          <div>
            <h1 className="text-xl font-semibold text-text">{t("vocab.review.title")}</h1>
            {currentCard && (
              <p className="text-xs text-text-secondary">
                {t("vocab.review.progress", {
                  current: currentIndex + 1,
                  total: cards.length,
                })}
              </p>
            )}
          </div>
        </div>

        {currentCard && (
          <div
            className="flex gap-1 rounded-lg bg-fill-quaternary p-1"
            role="group"
            aria-label="显示模式"
          >
            <Button
              size="sm"
              variant={displayMode === "highlight" ? "primary" : "ghost"}
              aria-pressed={displayMode === "highlight"}
              onClick={() => setDisplayMode("highlight")}
            >
              {t("vocab.review.mode.highlight")}
            </Button>
            <Button
              size="sm"
              variant={displayMode === "cloze" ? "primary" : "ghost"}
              aria-pressed={displayMode === "cloze"}
              onClick={() => setDisplayMode("cloze")}
            >
              {t("vocab.review.mode.cloze")}
            </Button>
          </div>
        )}
      </header>

      {cards.length > 0 && (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={cards.length}
          aria-valuenow={Math.min(currentIndex, cards.length)}
          className="h-1.5 w-full overflow-hidden rounded-full bg-fill-quaternary"
        >
          <div
            className="h-full rounded-full bg-accent transition-all duration-300"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
      )}

      {loading && (
        <p role="status" className="py-16 text-center text-sm text-text-secondary">
          {t("vocab.review.loading")}
        </p>
      )}

      {loadError && (
        <div role="alert" className="space-y-3 rounded-xl border border-border p-6">
          <p className="font-medium text-text">{t("vocab.review.load_failed")}</p>
          <p className="select-text break-words text-sm text-text-secondary">{loadError}</p>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => void loadDueCards()}>
              {t("vocab.reload")}
            </Button>
            <Button size="sm" variant="ghost" onClick={onClose}>
              {t("vocab.review.back")}
            </Button>
          </div>
        </div>
      )}

      {isEmpty && (
        <div className="space-y-4 rounded-2xl border border-dashed border-border px-6 py-16 text-center">
          <p className="text-lg font-semibold text-text">{t("vocab.review.empty.title")}</p>
          <p className="mx-auto max-w-md text-sm text-text-secondary">
            {t("vocab.review.empty.description")}
          </p>
          <div className="flex items-center justify-center gap-3 pt-2">
            <Button size="sm" variant="primary" onClick={onClose}>
              {t("vocab.review.back")}
            </Button>
            <Button size="sm" variant="outline" onClick={() => void loadDueCards()}>
              {t("vocab.review.recheck")}
            </Button>
          </div>
        </div>
      )}

      {isCompleted && (
        <div className="space-y-5 rounded-2xl border border-border bg-material-thin px-6 py-12 text-center">
          <div className="space-y-2">
            <h2 className="text-xl font-semibold text-text">{t("vocab.review.complete.title")}</h2>
            <p className="text-sm text-text-secondary">
              {t("vocab.review.complete.summary", { count: stats.totalReviewed })}
            </p>
            {stats.masteredCount > 0 && (
              <p className="text-xs font-medium text-emerald-700 dark:text-emerald-300">
                {t("vocab.review.complete.mastered", { count: stats.masteredCount })}
              </p>
            )}
          </div>

          <div className="mx-auto grid max-w-md grid-cols-4 gap-2 text-xs">
            {RATING_OPTIONS.map((option) => (
              <div
                key={option.rating}
                className="rounded-lg border border-border bg-background/70 px-2 py-3"
              >
                <div className="text-lg font-semibold tabular-nums text-text">
                  {stats.counts[option.rating]}
                </div>
                <div className="mt-0.5 text-text-secondary">{t(option.labelKey)}</div>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-center gap-3 pt-2">
            <Button size="sm" variant="primary" onClick={onClose}>
              {t("vocab.review.back")}
            </Button>
            <Button size="sm" variant="outline" onClick={() => void loadDueCards()}>
              {t("vocab.review.complete.more")}
            </Button>
          </div>
        </div>
      )}

      {currentCard && (
        <div className="space-y-5">
          <div
            onClick={handleCardSurfaceClick}
            className={cn(
              "space-y-5 rounded-2xl border border-border bg-material-thin p-6 shadow-sm transition-colors",
              !isFlipped && "cursor-pointer hover:border-accent/50",
            )}
          >
            {/* Front: Real sentence context + TTS + source title */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-fill-quaternary px-2 py-0.5 font-mono uppercase text-text">
                  {currentCard.lang}
                </span>
                {primaryContext && (
                  <span className="rounded bg-fill-quaternary px-2 py-0.5">
                    {getContextSourceLabel(primaryContext)}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => handleSpeak(currentCard.term, currentCard.lang)}
                >
                  <i className="i-mgc-volume-cute-re mr-1 size-3.5" aria-hidden />
                  {t("vocab.detail.pronounce_word")}
                </Button>
                {primaryContext?.sentence && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => handleSpeak(primaryContext.sentence, currentCard.lang)}
                  >
                    <i className="i-mgc-volume-cute-re mr-1 size-3.5" aria-hidden />
                    {t("vocab.detail.pronounce_sentence")}
                  </Button>
                )}
              </div>
            </div>

            {primaryContext ? (
              <div className="space-y-3">
                {displayMode === "highlight" && !isFlipped && (
                  <div className="text-2xl font-semibold tracking-tight text-text">
                    {currentCard.term}
                  </div>
                )}
                <blockquote className="select-text whitespace-pre-wrap break-words border-l-2 border-accent pl-4 text-base leading-relaxed text-text">
                  {renderSentence(
                    primaryContext.sentence,
                    isFlipped ? "highlight" : displayMode,
                    primaryContext.quote,
                    currentCard.term,
                    currentCard.lemma,
                  )}
                </blockquote>
                <div className="flex items-center justify-between gap-3 text-xs text-text-secondary">
                  <span className="truncate">
                    {`${primaryContext.articleId ? primaryContext.articleTitle || t("vocab.detail.untitled_article") : t("vocab.detail.article_unavailable")}${primaryContext.feedTitle ? ` · ${primaryContext.feedTitle}` : ""}`}
                  </span>
                </div>
              </div>
            ) : (
              <div className="py-6 text-center">
                <div className="text-3xl font-semibold tracking-tight text-text">
                  {displayMode === "cloze" && !isFlipped ? "______" : currentCard.term}
                </div>
              </div>
            )}

            {!isFlipped ? (
              <div className="flex flex-col items-center gap-2 border-t border-border pt-5">
                <Button size="sm" variant="primary" onClick={() => setIsFlipped(true)}>
                  {t("vocab.review.show_answer")}
                </Button>
                <p className="text-xs text-text-tertiary">{t("vocab.review.flip_hint")}</p>
              </div>
            ) : (
              /* Back: Meaning, phonetic, AI note, all contexts & traceback */
              <div className="space-y-5 border-t border-border pt-5">
                <div className="flex flex-wrap items-baseline gap-2.5">
                  <h2 className="select-text text-2xl font-semibold text-text">
                    {currentCard.term}
                  </h2>
                  {formatVocabPhonetic(currentCard.phonetic) && (
                    <span className="select-text font-mono text-sm text-text-secondary">
                      {formatVocabPhonetic(currentCard.phonetic)}
                    </span>
                  )}
                  {currentCard.lemma.toLowerCase() !== currentCard.term.toLowerCase() && (
                    <span className="text-xs text-text-tertiary">
                      {t("vocab.detail.lemma")}: {currentCard.lemma}
                    </span>
                  )}
                </div>

                {primaryContext?.translation && (
                  <p className="select-text text-sm italic text-text-secondary">
                    {primaryContext.translation}
                  </p>
                )}

                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                    {t("vocab.detail.dict_summary")}
                  </h3>
                  <p className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed text-text">
                    {currentCard.dictSummary || t("vocab.detail.no_dict_summary")}
                  </p>
                </div>

                {currentCard.aiNote && (
                  <div className="space-y-1.5 rounded-xl border border-border/80 bg-background/60 p-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                      {t("vocab.detail.ai_note")}
                    </h3>
                    <div className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed text-text">
                      {currentCard.aiNote}
                    </div>
                  </div>
                )}

                {primaryContext?.articleId && (
                  <div className="flex items-center justify-between gap-3 rounded-lg bg-fill-quaternary/60 px-3 py-2 text-xs">
                    <button
                      type="button"
                      className="min-w-0 truncate text-left font-medium text-accent hover:underline"
                      onClick={() => handleTraceback(primaryContext)}
                    >
                      {primaryContext.articleTitle || t("vocab.detail.untitled_article")}
                    </button>
                    <Button
                      size="sm"
                      variant="ghost"
                      buttonClassName="shrink-0"
                      onClick={() => handleTraceback(primaryContext)}
                    >
                      {t("vocab.detail.traceback")}
                    </Button>
                  </div>
                )}

                {secondaryContexts.length > 0 && (
                  <div className="space-y-2.5">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                      {t("vocab.review.other_contexts", { count: secondaryContexts.length })}
                    </h3>
                    <ul className="space-y-2.5">
                      {secondaryContexts.map((ctx) => (
                        <li
                          key={ctx.id}
                          className="space-y-2 rounded-lg border border-border/70 bg-background/50 p-3 text-xs"
                        >
                          <p className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed text-text">
                            {renderSentence(
                              ctx.sentence,
                              "highlight",
                              ctx.quote,
                              currentCard.term,
                              currentCard.lemma,
                            )}
                          </p>
                          {ctx.translation && (
                            <p className="select-text text-text-secondary">{ctx.translation}</p>
                          )}
                          <div className="flex items-center justify-between gap-2 pt-1 text-text-secondary">
                            {ctx.articleId ? (
                              <button
                                type="button"
                                className="min-w-0 truncate text-left font-medium text-accent hover:underline"
                                onClick={() => handleTraceback(ctx)}
                              >
                                {ctx.articleTitle || t("vocab.detail.untitled_article")}
                              </button>
                            ) : (
                              <span className="truncate">
                                {t("vocab.detail.article_unavailable")}
                              </span>
                            )}
                            <div className="flex shrink-0 items-center gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => handleSpeak(ctx.sentence, currentCard.lang)}
                              >
                                {t("vocab.detail.pronounce_sentence")}
                              </Button>
                              {ctx.articleId && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => handleTraceback(ctx)}
                                >
                                  {t("vocab.detail.traceback")}
                                </Button>
                              )}
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>

          {isFlipped && (
            <div className="space-y-2">
              <div
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
                role="group"
                aria-label="FSRS 复习评分"
              >
                {RATING_OPTIONS.map((option) => {
                  const preview = currentCard.schedulePreview?.[option.rating]
                  const intervalLabel = preview ? formatReviewInterval(preview.intervalDays) : ""
                  return (
                    <button
                      key={option.rating}
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => void handleRate(option.rating)}
                      className={cn(
                        "flex flex-col items-center justify-center gap-1 rounded-xl border p-3 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                        option.toneClass,
                      )}
                    >
                      <span className="text-sm font-semibold">
                        {option.shortcut} {t(option.labelKey)}
                      </span>
                      {intervalLabel && <span className="text-xs opacity-80">{intervalLabel}</span>}
                    </button>
                  )
                })}
              </div>
              <p className="text-center text-xs text-text-tertiary">
                {t("vocab.review.rate_hint")}
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
