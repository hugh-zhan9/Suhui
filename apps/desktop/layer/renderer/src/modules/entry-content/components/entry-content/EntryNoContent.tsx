import { useTranslation } from "react-i18next"

export const EntryNoContent = () => {
  const { t } = useTranslation("app")

  return (
    <div className="center text-balance text-center text-sm text-zinc-400">
      {t("entry_content.no_content")}
    </div>
  )
}
