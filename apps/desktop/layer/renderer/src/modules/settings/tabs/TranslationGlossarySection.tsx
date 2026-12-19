import { Button } from "@suhui/components/ui/button/index.js"
import { Input } from "@suhui/components/ui/input/index.js"
import { ResponsiveSelect } from "@suhui/components/ui/select/responsive.js"
import { Switch } from "@suhui/components/ui/switch/index.jsx"
import type { SupportedActionLanguage } from "@suhui/shared"
import { ACTION_LANGUAGE_MAP } from "@suhui/shared"
import type {
  TranslationGlossaryEntry,
  TranslationGlossaryInput,
  TranslationGlossaryScope,
  TranslationGlossaryState,
} from "@suhui/shared/translation"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import { useActionLanguage } from "~/atoms/settings/general"
import { ipcServices } from "~/lib/client"
import { toast } from "~/lib/toast"

import { SettingDescription } from "../control"
import { SettingItemGroup } from "../section"

const GLOSSARY_QUERY_KEY = ["translation", "glossary"]

type GlossaryLanguage = SupportedActionLanguage | "all"

type GlossaryDraft = {
  id?: string
  source: string
  target: string
  contextHint: string
  scope: TranslationGlossaryScope
  scopeValue: string
  scopeLabel?: string
  language: GlossaryLanguage
  enabled: boolean
}

const getTranslationIpc = () => {
  if (!ipcServices) throw new Error("翻译设置仅在桌面应用中可用")
  return ipcServices.translation
}

const toInput = (entry: TranslationGlossaryEntry | GlossaryDraft): TranslationGlossaryInput => ({
  id: entry.id,
  source: entry.source.trim(),
  target: entry.target.trim(),
  contextHint: entry.contextHint?.trim() || undefined,
  scope: entry.scope,
  ...(entry.scope === "global"
    ? {}
    : { scopeValue: entry.scopeValue?.trim(), scopeLabel: entry.scopeLabel }),
  language: entry.language,
  enabled: entry.enabled,
})

const toDraft = (entry: TranslationGlossaryEntry): GlossaryDraft => ({
  id: entry.id,
  source: entry.source,
  target: entry.target,
  contextHint: entry.contextHint ?? "",
  scope: entry.scope,
  scopeValue: entry.scopeValue ?? "",
  scopeLabel: entry.scopeLabel,
  language: entry.language,
  enabled: entry.enabled,
})

export const TranslationGlossarySection = () => {
  const { t } = useTranslation("settings")
  const queryClient = useQueryClient()
  const actionLanguage = useActionLanguage()
  const [draft, setDraft] = useState<GlossaryDraft | null>(null)
  const [search, setSearch] = useState("")
  const [isBusy, setIsBusy] = useState(false)
  const query = useQuery({
    queryKey: GLOSSARY_QUERY_KEY,
    queryFn: () => getTranslationIpc().getGlossary(),
    enabled: !!ipcServices,
  })

  const entries = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    const all = query.data?.entries ?? []
    if (!keyword) return all
    return all.filter((entry) =>
      [entry.source, entry.target, entry.contextHint, entry.scopeLabel, entry.scopeValue].some(
        (value) => value?.toLowerCase().includes(keyword),
      ),
    )
  }, [query.data, search])

  const run = async (action: () => Promise<TranslationGlossaryState>, success?: string) => {
    setIsBusy(true)
    try {
      queryClient.setQueryData(GLOSSARY_QUERY_KEY, await action())
      if (success) toast.success(success)
      return true
    } catch (error) {
      toast.error(t("general.translation_glossary.action_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
      return false
    } finally {
      setIsBusy(false)
    }
  }

  const handleSave = async () => {
    if (!draft) return
    const saved = await run(
      () => getTranslationIpc().upsertGlossaryEntry(toInput(draft)),
      t("general.translation_glossary.saved"),
    )
    if (saved) setDraft(null)
  }

  const scopeLabel = (entry: TranslationGlossaryEntry) => {
    const name = entry.scopeLabel || entry.scopeValue
    if (entry.scope === "category")
      return t("general.translation_glossary.scope_category", { name })
    if (entry.scope === "feed") return t("general.translation_glossary.scope_feed", { name })
    return t("general.translation_glossary.scope_global")
  }

  const draftValid =
    !!draft?.source.trim() && (draft.scope === "global" || !!draft.scopeValue.trim())

  return (
    <SettingItemGroup>
      <div className="mt-5 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <label className="text-sm font-medium text-text">
            {t("general.translation_glossary.label")}
          </label>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={() =>
                setDraft({
                  source: "",
                  target: "",
                  contextHint: "",
                  scope: "global",
                  scopeValue: "",
                  language:
                    actionLanguage in ACTION_LANGUAGE_MAP
                      ? (actionLanguage as SupportedActionLanguage)
                      : "all",
                  enabled: true,
                })
              }
            >
              {t("general.translation_glossary.add")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={isBusy}
              onClick={() =>
                void run(
                  () => getTranslationIpc().resetBuiltInGlossary(),
                  t("general.translation_glossary.reset_done"),
                )
              }
            >
              {t("general.translation_glossary.reset")}
            </Button>
          </div>
        </div>
        <SettingDescription className="w-full">
          {t("general.translation_glossary.description")}
        </SettingDescription>

        {draft && (
          <GlossaryForm
            draft={draft}
            onChange={setDraft}
            onCancel={() => setDraft(null)}
            onSave={() => void handleSave()}
            disabled={isBusy || !draftValid}
          />
        )}

        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t("general.translation_glossary.search_placeholder")}
        />

        {query.isError ? (
          <p className="text-xs text-red">
            {`${t("general.translation_glossary.load_failed")}: ${
              query.error instanceof Error ? query.error.message : String(query.error)
            }`}
          </p>
        ) : entries.length === 0 ? (
          <p className="py-2 text-xs text-text-secondary">
            {query.isLoading
              ? t("general.translation_glossary.loading")
              : t("general.translation_glossary.empty")}
          </p>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {entries.map((entry) => (
              <li key={entry.id} className="flex items-start gap-3 px-3 py-2">
                <Switch
                  size="sm"
                  className="mt-0.5"
                  checked={entry.enabled}
                  disabled={isBusy}
                  aria-label={t("general.translation_glossary.enabled")}
                  onCheckedChange={(enabled) =>
                    void run(() =>
                      getTranslationIpc().upsertGlossaryEntry(toInput({ ...entry, enabled })),
                    )
                  }
                />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-sm text-text">
                    <span className="font-medium">{entry.source}</span>
                    <span className="text-text-tertiary">→</span>
                    <span>{entry.target || t("general.translation_glossary.keep_original")}</span>
                    <span className="rounded bg-fill px-1.5 text-xs text-text-secondary">
                      {scopeLabel(entry)}
                    </span>
                    {entry.builtIn && (
                      <span className="rounded bg-accent/10 px-1.5 text-xs text-accent">
                        {t("general.translation_glossary.built_in")}
                      </span>
                    )}
                  </div>
                  {entry.contextHint && (
                    <p className="text-xs text-text-secondary">{entry.contextHint}</p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() => setDraft(toDraft(entry))}
                  >
                    {t("general.translation_glossary.edit")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() =>
                      void run(
                        () => getTranslationIpc().deleteGlossaryEntry({ id: entry.id }),
                        t("general.translation_glossary.deleted"),
                      )
                    }
                  >
                    {t("general.translation_glossary.delete")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </SettingItemGroup>
  )
}

function GlossaryForm({
  draft,
  onChange,
  onCancel,
  onSave,
  disabled,
}: {
  draft: GlossaryDraft
  onChange: (draft: GlossaryDraft) => void
  onCancel: () => void
  onSave: () => void
  disabled: boolean
}) {
  const { t } = useTranslation("settings")
  const update = (patch: Partial<GlossaryDraft>) => onChange({ ...draft, ...patch })

  return (
    <div className="space-y-3 rounded-lg border border-border bg-material-medium p-3">
      <div className="grid grid-cols-2 gap-3">
        <label className="block text-xs font-medium text-text">
          {t("general.translation_glossary.source")}
          <Input
            autoFocus
            className="mt-1.5"
            value={draft.source}
            onChange={(event) => update({ source: event.target.value })}
            placeholder="cookie"
          />
        </label>
        <label className="block text-xs font-medium text-text">
          {t("general.translation_glossary.target")}
          <Input
            className="mt-1.5"
            value={draft.target}
            onChange={(event) => update({ target: event.target.value })}
            placeholder={t("general.translation_glossary.target_placeholder")}
          />
        </label>
      </div>
      <label className="block text-xs font-medium text-text">
        {t("general.translation_glossary.context_hint")}
        <Input
          className="mt-1.5"
          value={draft.contextHint}
          onChange={(event) => update({ contextHint: event.target.value })}
          placeholder={t("general.translation_glossary.context_hint_placeholder")}
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <ResponsiveSelect
          size="sm"
          triggerClassName="w-36"
          value={draft.scope}
          onValueChange={(scope) =>
            update({
              scope: scope as TranslationGlossaryScope,
              scopeValue: "",
              scopeLabel: undefined,
            })
          }
          items={[
            { label: t("general.translation_glossary.scope_global"), value: "global" },
            { label: t("general.translation_glossary.scope_type_category"), value: "category" },
            { label: t("general.translation_glossary.scope_type_feed"), value: "feed" },
          ]}
        />
        {draft.scope !== "global" && (
          <Input
            className="w-48 flex-none"
            value={draft.scopeValue}
            onChange={(event) => update({ scopeValue: event.target.value, scopeLabel: undefined })}
            placeholder={
              draft.scope === "category"
                ? t("general.translation_glossary.scope_category_placeholder")
                : t("general.translation_glossary.scope_feed_placeholder")
            }
          />
        )}
        <ResponsiveSelect
          size="sm"
          triggerClassName="w-36"
          value={draft.language}
          onValueChange={(language) => update({ language: language as GlossaryLanguage })}
          items={[
            { label: t("general.translation_glossary.language_all"), value: "all" },
            ...Object.values(ACTION_LANGUAGE_MAP).map(({ label, value }) => ({ label, value })),
          ]}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t("general.translation_glossary.cancel")}
        </Button>
        <Button size="sm" disabled={disabled} onClick={onSave}>
          {t("actions.save")}
        </Button>
      </div>
    </div>
  )
}
