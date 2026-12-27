import { useEntry } from "@suhui/store/entry/hooks"
import { useEffect, useRef } from "react"

import { shouldAutoEnableReadability, useFeedReadabilityMap } from "~/atoms/readability"
import { enableShowSourceContent } from "~/atoms/source-content"
import { enableEntryReadability } from "~/hooks/biz/useEntryActions"

export const ApplyEntryActions = ({
  entryId,
  isContentPending = false,
}: {
  entryId: string
  isContentPending?: boolean
}) => {
  const entry = useEntry(entryId, (s) => ({
    feedId: s.feedId,
    url: s.url,
    content: s.content,
    readabilityContent: s.readabilityContent,
    readability: s.settings?.readability,
    sourceContent: s.settings?.sourceContent,
  }))
  const feedReadability = useFeedReadabilityMap()
  const feedPref = entry?.feedId ? feedReadability[entry.feedId] : undefined
  const hasAutoEnabled = useRef(false)

  useEffect(() => {
    if (hasAutoEnabled.current || feedPref === false || !entry?.url) return
    if (!/^https?:\/\//i.test(entry.url) || !URL.canParse(entry.url)) return
    if (
      feedPref === true ||
      (!isContentPending &&
        (entry.readability ||
          entry.readabilityContent?.trim() ||
          shouldAutoEnableReadability(entry.content, entry.url)))
    ) {
      hasAutoEnabled.current = true
      void enableEntryReadability({ id: entryId, url: entry.url, silent: true })
    }
  }, [entry, entryId, feedPref, isContentPending])

  return entry?.sourceContent ? <ViewSourceContentAutoToggleEffect id={entryId} /> : null
}

const ViewSourceContentAutoToggleEffect = ({ id }: { id: string }) => {
  useEffect(() => {
    enableShowSourceContent()
  }, [id])
  return null
}
