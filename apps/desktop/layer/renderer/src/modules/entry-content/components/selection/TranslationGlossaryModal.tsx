import { Button } from "@suhui/components/ui/button/index.js"
import { Checkbox } from "@suhui/components/ui/checkbox/index.jsx"
import { Input } from "@suhui/components/ui/input/index.js"
import type { SupportedActionLanguage } from "@suhui/shared"
import type { TranslationGlossaryScope } from "@suhui/shared/translation"
import { translationSyncService } from "@suhui/store/translation/store"
import { cn } from "@suhui/utils"
import { useQueryClient } from "@tanstack/react-query"
import type { FormEvent } from "react"
import { useState } from "react"
import { useTranslation } from "react-i18next"

import { ipcServices } from "~/lib/client"
import type { TextSelectionEvent } from "~/lib/simple-text-selection"
import { toast } from "~/lib/toast"

const MAX_PREFILL_LENGTH = 80

type TranslationGlossaryModalProps = {
  entryId: string
  language: SupportedActionLanguage
  target: "content" | "readabilityContent"
  selection: TextSelectionEvent
  feedId?: string
  feedTitle?: string
  category?: string
  dismiss: () => void
}

export function TranslationGlossaryModal({
  entryId,
  language,
  target,
  selection,
  feedId,
  feedTitle,
  category,
  dismiss,
}: TranslationGlossaryModalProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const selectedText = selection.selectedText.trim()
  const [source, setSource] = useState(
    !selection.isTranslation && selectedText.length <= MAX_PREFILL_LENGTH ? selectedText : "",
  )
  const [preferred, setPreferred] = useState("")
  const [contextHint, setContextHint] = useState("")
  const [scope, setScope] = useState<TranslationGlossaryScope>("global")
  const [retranslate, setRetranslate] = useState(true)
  const [isSaving, setIsSaving] = useState(false)

  const scopes: { value: TranslationGlossaryScope; label: string }[] = [
    { value: "global", label: t("entry_content.translation_glossary.scope_global") },
    ...(category
      ? [
          {
            value: "category" as const,
            label: t("entry_content.translation_glossary.scope_category", { name: category }),
          },
        ]
      : []),
    ...(feedId
      ? [
          {
            value: "feed" as const,
            label: t("entry_content.translation_glossary.scope_feed", {
              name: feedTitle || feedId,
            }),
          },
        ]
      : []),
  ]

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const term = source.trim()
    if (!term || isSaving) return
    setIsSaving(true)
    try {
      if (!ipcServices) throw new Error("翻译设置仅在桌面应用中可用")
      await ipcServices.translation.upsertGlossaryEntry({
        source: term,
        target: preferred.trim(),
        contextHint: contextHint.trim() || undefined,
        scope,
        ...(scope === "category" ? { scopeValue: category, scopeLabel: category } : {}),
        ...(scope === "feed" ? { scopeValue: feedId, scopeLabel: feedTitle || feedId } : {}),
        language,
        enabled: true,
      })
    } catch (error) {
      setIsSaving(false)
      toast.error(t("entry_content.translation_glossary.save_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
      return
    }
    void queryClient.invalidateQueries({ queryKey: ["translation", "glossary"] })
    dismiss()
    if (!retranslate) {
      toast.success(t("entry_content.translation_glossary.saved"))
      return
    }
    try {
      const result = await translationSyncService.retranslateMatches({
        entryId,
        language,
        target,
        matchTerm: term,
        selectedParagraphText: selection.originalParagraphText,
      })
      const failed = result.translation.batchState?.failedBatches ?? []
      if (failed.length > 0) {
        toast.error(t("entry_content.translation_glossary.retranslate_failed"), {
          description: failed.map((item) => item.error).join("\n"),
        })
      } else {
        toast.success(
          result.mode === "none"
            ? t("entry_content.translation_glossary.saved_no_match")
            : t("entry_content.translation_glossary.retranslated", {
                count: result.matchedBatches,
              }),
        )
      }
    } catch (error) {
      toast.error(t("entry_content.translation_glossary.retranslate_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return (
    <div className="center size-full" onClick={dismiss}>
      <form
        className="w-[440px] max-w-[calc(100vw-2rem)] space-y-4 rounded-xl border border-border bg-material-opaque p-5 text-sm text-text shadow-xl"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => void handleSubmit(event)}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">
            {t("entry_content.translation_glossary.title")}
          </h2>
          <button
            type="button"
            aria-label={t("words.close", { ns: "common" })}
            className="rounded p-1 text-text-secondary hover:bg-fill"
            onClick={dismiss}
          >
            <i className="i-mgc-close-cute-re block" />
          </button>
        </div>

        <div className="space-y-1.5 rounded-lg bg-material-medium px-3 py-2 text-xs leading-5 text-text-secondary">
          {selection.isTranslation && (
            <p>
              {t("entry_content.translation_glossary.selected_translation", {
                text: selectedText,
              })}
            </p>
          )}
          {selection.originalParagraphText && (
            <p className="max-h-28 select-text overflow-auto whitespace-pre-wrap break-words text-text">
              {selection.originalParagraphText}
            </p>
          )}
        </div>

        <Field label={t("entry_content.translation_glossary.source")}>
          <Input
            autoFocus
            required
            value={source}
            onChange={(event) => setSource(event.target.value)}
            placeholder={t("entry_content.translation_glossary.source_placeholder")}
          />
        </Field>
        <Field
          label={t("entry_content.translation_glossary.target")}
          hint={t("entry_content.translation_glossary.target_hint")}
        >
          <Input
            value={preferred}
            onChange={(event) => setPreferred(event.target.value)}
            placeholder={t("entry_content.translation_glossary.target_placeholder")}
          />
        </Field>
        <Field label={t("entry_content.translation_glossary.context_hint")}>
          <Input
            value={contextHint}
            onChange={(event) => setContextHint(event.target.value)}
            placeholder={t("entry_content.translation_glossary.context_hint_placeholder")}
          />
        </Field>
        <div className="space-y-1.5">
          <span className="text-xs font-medium text-text">
            {t("entry_content.translation_glossary.scope")}
          </span>
          <div
            className="flex flex-wrap gap-2"
            role="radiogroup"
            aria-label={t("entry_content.translation_glossary.scope")}
          >
            {scopes.map((item) => (
              <button
                key={item.value}
                type="button"
                role="radio"
                aria-checked={scope === item.value}
                className={cn(
                  "max-w-full truncate rounded-full border px-3 py-1 text-xs transition-colors",
                  scope === item.value
                    ? "border-accent bg-accent/10 text-accent"
                    : "border-border text-text-secondary hover:bg-fill",
                )}
                onClick={() => setScope(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <label className="flex cursor-pointer items-start gap-2 text-xs leading-5 text-text-secondary">
          <Checkbox
            size="sm"
            className="mt-0.5"
            checked={retranslate}
            onCheckedChange={(checked) => setRetranslate(checked === true)}
          />
          {t("entry_content.translation_glossary.retranslate")}
        </label>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={dismiss}>
            {t("entry_content.translation_glossary.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={!source.trim()} isLoading={isSaving}>
            {t("entry_content.translation_glossary.save")}
          </Button>
        </div>
      </form>
    </div>
  )
}

function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-medium text-text">{label}</span>
      {children}
      {hint && <span className="block text-xs text-text-tertiary">{hint}</span>}
    </label>
  )
}
