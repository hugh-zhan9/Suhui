import { useEntry } from "@suhui/store/entry/hooks"
import { cn } from "@suhui/utils/utils"

import { useEntryIsInReadability } from "~/atoms/readability"
import { useGeneralSettingKey } from "~/atoms/settings/general"
import { HTML } from "~/components/ui/markdown/HTML"
import { readableContentMaxWidthClassName } from "~/constants/ui"
import { useRenderStyle } from "~/hooks/biz/useRenderStyle"
import { resolveTranslationHtml } from "~/lib/bilingual-html"
import { normalizeRssContentForRender } from "~/lib/rss-content-normalize"

import { useEntryContent, useEntryMediaInfo } from "../../../hooks"

interface ContentBodyProps {
  entryId: string
  content?: string | null
  className?: string
  compact?: boolean
  noMedia?: boolean
  translation?: {
    content?: string
    title?: string
  }
}

export const ContentBody: React.FC<ContentBodyProps> = ({
  entryId,
  content: propContent,
  className,
  compact = false,
  noMedia = false,
  translation,
}) => {
  const entry = useEntry(entryId, (state) => ({
    content: state.content,
    description: state.description,
    readabilityContent: state.readabilityContent,
    recordKind: state.recordKind,
  }))
  const { content: fetchedContent, isPending: isContentPending } = useEntryContent(entryId)
  const mediaInfo = useEntryMediaInfo(entryId)

  const renderStyle = useRenderStyle({
    baseFontSize: compact ? 14 : 16,
    baseLineHeight: compact ? 1.625 : 1.7,
  })
  const translationMode = useGeneralSettingKey("translationMode")
  const actionLanguage = useGeneralSettingKey("actionLanguage")
  const isInReadabilityMode = useEntryIsInReadability(entryId)

  if (!entry) return null

  const resolvedContent =
    propContent !== undefined
      ? propContent
      : (fetchedContent ?? (isInReadabilityMode ? entry.readabilityContent : entry.content))
  const isDetailPending =
    isContentPending || (entry.recordKind === "summary" && resolvedContent == null)
  const sourceContent = resolvedContent || (!isDetailPending ? entry.description || "" : "")

  const content = normalizeRssContentForRender(
    resolveTranslationHtml({
      sourceHtml: sourceContent,
      translatedHtml: translation?.content,
      mode: translationMode,
      language: actionLanguage,
    }),
  )

  if (!content) return null

  return (
    <HTML
      as="div"
      className={cn(
        "prose dark:prose-invert",
        "prose-blockquote:mt-0",
        "cursor-auto select-text",
        readableContentMaxWidthClassName,
        compact ? "text-sm leading-relaxed" : "text-base leading-relaxed",
        className,
      )}
      contentIdentity={isInReadabilityMode ? `${entryId}:readability` : entryId}
      mediaInfo={mediaInfo}
      noMedia={noMedia}
      style={renderStyle}
    >
      {content}
    </HTML>
  )
}
