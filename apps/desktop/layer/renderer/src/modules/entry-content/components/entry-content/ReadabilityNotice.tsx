import { Button } from "@suhui/components/ui/button/index.js"
import { LoadingWithIcon } from "@suhui/components/ui/loading/index.jsx"
import { useEntry } from "@suhui/store/entry/hooks"
import { useTranslation } from "react-i18next"

import {
  ReadabilityStatus,
  setReadabilityStatus,
  useEntryInReadabilityStatus,
  useEntryIsInReadability,
} from "~/atoms/readability"

export const ReadabilityNotice = ({ entryId }: { entryId: string }) => {
  const { t } = useTranslation()
  const { t: T } = useTranslation("common")
  const result = useEntry(entryId, (state) => state.readabilityContent)
  const isInReadability = useEntryIsInReadability(entryId)
  const status = useEntryInReadabilityStatus(entryId)

  if (!isInReadability) {
    return null
  }

  return (
    <div className="grow">
      {result ? (
        <p className="mb-3 flex items-center gap-1.5 rounded-md border border-blue-200/50 bg-blue-50/25 px-2.5 py-1.5 text-xs text-blue-700/85 dark:border-blue-800/30 dark:bg-blue-950/20 dark:text-blue-300/80">
          <i className="i-mgc-information-cute-re shrink-0 text-sm" />
          {t("entry_content.readability_notice")}
        </p>
      ) : (
        <>
          {status === ReadabilityStatus.FAILURE ? (
            <div className="center mt-36 flex flex-col items-center gap-3">
              <i className="i-mgc-warning-cute-re text-4xl text-red" />
              <span className="text-balance text-center text-sm">
                {t("entry_content.fetching_content_failed")}
              </span>
              <Button
                variant="outline"
                onClick={() => {
                  setReadabilityStatus({
                    [entryId]: ReadabilityStatus.INITIAL,
                  })
                }}
              >
                {T("words.back")}
              </Button>
            </div>
          ) : status === ReadabilityStatus.WAITING ? (
            <div className="center mt-32 flex flex-col gap-2">
              <LoadingWithIcon size="large" icon={<i className="i-mgc-docment-cute-re" />} />
              <span className="text-sm">{t("entry_content.fetching_content")}</span>
            </div>
          ) : (
            <div className="center mt-32">
              <span className="text-sm">{t("entry_content.no_content")}</span>
            </div>
          )}
        </>
      )}
    </div>
  )
}
