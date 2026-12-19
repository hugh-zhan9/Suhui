import { runtimeClient } from "@suhui/store/runtime"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { NavLink } from "react-router"

import { useGeneralSettingKey } from "~/atoms/settings/general"

export function VocabLibraryLink() {
  const { t } = useTranslation("app")
  const enabled = useGeneralSettingKey("vocabLearningEnabled")
  const [dueCount, setDueCount] = useState(0)

  useEffect(() => {
    if (!enabled) {
      setDueCount(0)
      return
    }

    let cancelled = false
    const refreshDueCount = async () => {
      try {
        const dueItems = await runtimeClient.vocab.listDueForReview({ limit: 100 })
        if (!cancelled) {
          setDueCount(Array.isArray(dueItems) ? dueItems.length : 0)
        }
      } catch {
        // Sidebar badge refresh is best-effort and should stay quiet when offline or unavailable.
      }
    }

    void refreshDueCount()

    const handleVocabUpdated = () => {
      void refreshDueCount()
    }

    window.addEventListener("suhui:vocab-updated", handleVocabUpdated)
    window.addEventListener("vocab-updated", handleVocabUpdated)
    return () => {
      cancelled = true
      window.removeEventListener("suhui:vocab-updated", handleVocabUpdated)
      window.removeEventListener("vocab-updated", handleVocabUpdated)
    }
  }, [enabled])

  if (!enabled) return null

  const badgeText = dueCount > 99 ? "99+" : String(dueCount)

  return (
    <NavLink
      to="/vocabulary"
      onClick={(event) => event.stopPropagation()}
      className={({ isActive }) =>
        `no-drag-region mx-3 mb-2 flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${isActive ? "bg-fill text-text" : "text-text-secondary hover:bg-fill-quaternary hover:text-text"}`
      }
    >
      <i className="i-mgc-book-6-cute-re size-4 shrink-0" aria-hidden />
      <span className="truncate">{t("vocab.title")}</span>
      {dueCount > 0 && (
        <span
          className="ml-auto shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-accent"
          aria-label={t("vocab.due_badge", { count: dueCount })}
        >
          {badgeText}
        </span>
      )}
    </NavLink>
  )
}
