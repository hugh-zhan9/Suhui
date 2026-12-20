import { ActionButton } from "@suhui/components/ui/button/action-button.js"
import type { SupportedActionLanguage } from "@suhui/shared"
import { IN_ELECTRON } from "@suhui/shared/constants"
import { useIsEntryStarred } from "@suhui/store/collection/hooks"
import { useEntry } from "@suhui/store/entry/hooks"
import { useFeedById } from "@suhui/store/feed/hooks"
import { useInboxById } from "@suhui/store/inbox/hooks"
import { runtimeClient } from "@suhui/store/runtime"
import { useSubscriptionByFeedId } from "@suhui/store/subscription/hooks"
import { useEntryTranslation, useEntryTranslationProgress } from "@suhui/store/translation/hooks"
import { cn, formatEstimatedMins, formatTimeToSeconds } from "@suhui/utils"
import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { useShallow } from "zustand/shallow"

import { setCurrentTranslationOverride, useShowAITranslation } from "~/atoms/ai-translation"
import { useEntryIsInReadability } from "~/atoms/readability"
import { getGeneralSettings, useActionLanguage } from "~/atoms/settings/general"
import { useUISettingKey } from "~/atoms/settings/ui"
import { useShowSourceContent } from "~/atoms/source-content"
import { CommandActionButton } from "~/components/ui/button/CommandActionButton"
import { RelativeTime } from "~/components/ui/datetime"
import { isPDFExportSupportedView } from "~/hooks/biz/export-as-pdf"
import { useNavigateEntry } from "~/hooks/biz/useNavigateEntry"
import { useRouteParams } from "~/hooks/biz/useRouteParams"
import { useFeedSafeUrl } from "~/hooks/common/useFeedSafeUrl"
import { useTitleCaseIfEnglish } from "~/hooks/common/useTitleCaseIfEnglish"
import { ipcServices } from "~/lib/client"
import { normalizeRssTitleForRender } from "~/lib/rss-content-normalize"
import { toast } from "~/lib/toast"
import { COMMAND_ID } from "~/modules/command/commands/id"
import { useRunCommandFn } from "~/modules/command/hooks/use-command"
import type { FeedIconEntry } from "~/modules/feed/feed-icon"
import { FeedIcon } from "~/modules/feed/feed-icon"
import { getPreferredTitle } from "~/store/feed/hooks"

import { EntryTranslation } from "../../entry-column/translation"
import { useEntryTranslationQuery } from "../use-entry-translation-query"
import { DownloadEntryImagesButton } from "./DownloadEntryImagesButton"
import {
  shouldShowOriginalActionButton,
  shouldShowReadabilityActionButton,
} from "./entry-original-action"
import { EntryReadHistory } from "./entry-read-history"

interface EntryLinkProps {
  entryId: string
  compact?: boolean
  containerClassName?: string
  noRecentReader?: boolean
  showOriginalAction?: boolean
}

export const EntryTitle = ({
  entryId,
  compact,
  containerClassName,
  noRecentReader,
  showOriginalAction = false,
}: EntryLinkProps) => {
  const entry = useEntry(
    entryId,
    useShallow((state) => {
      /// keep-sorted
      const {
        author,
        authorAvatar,
        authorUrl,
        content,
        feedId,
        inboxHandle,
        language,
        publishedAt,
        read,
        readabilityContent,
        settings,
        title,
      } = state

      const attachments = state.attachments || []
      const { duration_in_seconds } =
        attachments?.find((attachment) => attachment.duration_in_seconds) ?? {}
      const seconds = duration_in_seconds ? formatTimeToSeconds(duration_in_seconds) : undefined
      const estimatedMins = seconds ? formatEstimatedMins(Math.floor(seconds / 60)) : undefined

      const media = state.media || []
      const firstPhoto = media.find((a) => a.type === "photo")
      const firstPhotoUrl = firstPhoto?.url

      /// keep-sorted
      return {
        author,
        authorAvatar,
        authorUrl,
        content,
        estimatedMins,
        feedId,
        firstPhotoUrl,
        inboxId: inboxHandle,
        language,
        publishedAt,
        read,
        readabilityContent,
        title,
        translation: settings?.translation,
      }
    }),
  )

  const hideRecentReader = useUISettingKey("hideRecentReader")

  const feed = useFeedById(entry?.feedId)
  const inbox = useInboxById(entry?.inboxId)
  const subscription = useSubscriptionByFeedId(entry?.feedId)
  const populatedFullHref = useFeedSafeUrl(entryId)
  const enableTranslation = useShowAITranslation(entryId, !!entry?.translation)
  const actionLanguage = useActionLanguage()
  const translation = useEntryTranslation({
    entryId,
    language: actionLanguage,
    enabled: enableTranslation,
    respectEntrySetting: false,
  })

  const titleCaseIfEnglish = useTitleCaseIfEnglish()

  const dateFormat = useUISettingKey("dateFormat")
  const showSourceContent = useShowSourceContent()
  const isInReadability = useEntryIsInReadability(entryId)

  const navigateEntry = useNavigateEntry()
  const { view, entryId: routeEntryId } = useRouteParams()
  const isStarred = useIsEntryStarred(entryId)
  const runCmdFn = useRunCommandFn()
  const toggleStar = runCmdFn(COMMAND_ID.entry.star, [{ entryId, view }])
  const toggleRead = runCmdFn(COMMAND_ID.entry.read, [{ entryId }])
  const toggleSourceContent = runCmdFn(COMMAND_ID.entry.viewSourceContent, [
    { entryId, siteUrl: feed?.siteUrl },
  ])
  const toggleReadability = runCmdFn(COMMAND_ID.entry.readability, [
    { entryId, entryUrl: populatedFullHref ?? "" },
  ])
  const exportView = subscription?.view ?? view
  const isCurrentEntryInRoute = routeEntryId === entryId
  const canShowExportAsPDF = isCurrentEntryInRoute && isPDFExportSupportedView(exportView)
  const canShowOriginalAction = shouldShowOriginalActionButton({
    showOriginalAction,
    url: populatedFullHref,
  })
  const canShowReadabilityAction = shouldShowReadabilityActionButton({
    showOriginalAction,
    url: populatedFullHref,
  })

  const iconEntry: FeedIconEntry = useMemo(
    () => ({
      firstPhotoUrl: entry?.firstPhotoUrl,
      authorAvatar: entry?.authorAvatar,
    }),
    [entry?.firstPhotoUrl, entry?.authorAvatar],
  )

  const titleEntry = useMemo(
    () => ({
      authorUrl: entry?.authorUrl,
    }),
    [entry?.authorUrl],
  )

  const LinkTarget = populatedFullHref ? "a" : "span"
  const linkProps = populatedFullHref
    ? { href: populatedFullHref, target: "_blank", rel: "noopener noreferrer" }
    : {}
  if (!entry) return null

  const exportAsPDF = async () => {
    if (!isCurrentEntryInRoute) {
      return
    }
    const contentHtml = entry.readabilityContent || entry.content || ""
    if (!contentHtml.trim()) {
      toast.error("导出失败：正文为空", { duration: 2000 })
      return
    }
    const { pdfSavePath } = getGeneralSettings()
    const result = await ipcServices?.app.exportEntryAsPDF({
      title: entry.title ?? undefined,
      savePath: pdfSavePath || undefined,
      contentHtml,
      sourceName: getPreferredTitle(feed || inbox, titleEntry) ?? undefined,
      author: entry.author ?? undefined,
      publishedAt: entry.publishedAt ? new Date(entry.publishedAt).toLocaleString() : undefined,
      url: populatedFullHref ?? undefined,
    })
    if (result?.success) {
      toast.success("导出 PDF 成功", { duration: 2000 })
    }
  }

  return compact ? (
    <div className="-mx-6 flex cursor-button items-center gap-2 rounded-lg p-6 transition-colors @sm:-mx-3 @sm:p-3">
      <FeedIcon fallback target={feed || inbox} entry={iconEntry} size={50} />
      <div className="leading-6">
        <div className="flex items-center gap-1 text-base font-semibold">
          <span>{entry.author || feed?.title || inbox?.title}</span>
        </div>
        <div className="text-zinc-500">
          <RelativeTime date={entry.publishedAt} />
        </div>
      </div>
    </div>
  ) : (
    <div className={cn("group relative block min-w-0", containerClassName)}>
      <div className="flex flex-col gap-3">
        <div>
          <LinkTarget
            {...linkProps}
            className={cn(
              "inline-block max-w-full cursor-link select-text break-words text-[1.7rem] font-bold leading-normal duration-200",
              populatedFullHref
                ? "cursor-link hover:multi-[scale-[1.01];opacity-95]"
                : "cursor-default",
            )}
          >
            <EntryTranslation
              source={titleCaseIfEnglish(normalizeRssTitleForRender(entry.title), entry.language)}
              target={titleCaseIfEnglish(
                normalizeRssTitleForRender(translation?.title),
                actionLanguage,
              )}
              className="autospace-normal inline-block select-text hyphens-auto text-text duration-200"
              inline={false}
            />
          </LinkTarget>
        </div>

        {/* Meta Information and detail actions */}
        <div
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm"
          data-entry-title-meta-row=""
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 text-text-secondary [&>div:hover]:multi-[text-text] [&>div]:transition-colors">
            <div
              className="flex items-center text-xs font-medium"
              onClick={() =>
                navigateEntry({
                  feedId: feed?.id,
                })
              }
            >
              <FeedIcon fallback target={feed || inbox} entry={iconEntry} size={16} />
              {getPreferredTitle(feed || inbox, titleEntry)}
            </div>

            {entry.author && (
              <div className="flex items-center gap-1.5">
                <i className="i-mgc-user-3-cute-re text-base" />
                {entry.authorUrl ? (
                  <a
                    href={entry.authorUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-medium transition-colors hover:text-text"
                  >
                    {entry.author}
                  </a>
                ) : (
                  <span className="text-xs font-medium">{entry.author}</span>
                )}
              </div>
            )}

            <div className="flex items-center gap-1.5">
              <i className="i-mgc-calendar-time-add-cute-re text-base" />
              <span className="text-xs tabular-nums">
                <RelativeTime date={entry.publishedAt} dateFormatTemplate={dateFormat} />
              </span>
            </div>

            {entry.estimatedMins && (
              <div className="flex items-center gap-1.5">
                <i className="i-mgc-time-cute-re text-base" />
                <span className="text-xs tabular-nums">{entry.estimatedMins}</span>
              </div>
            )}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1" data-entry-title-actions="">
            {IN_ELECTRON && (
              <EntryTitleTranslationActions
                entryId={entryId}
                translationEnabled={enableTranslation}
              />
            )}
            <CommandActionButton
              commandId={COMMAND_ID.entry.read}
              active={!!entry.read}
              onClick={toggleRead}
              id={`${entryId}/${COMMAND_ID.entry.read}/detail-title`}
            />
            {canShowReadabilityAction && (
              <CommandActionButton
                commandId={COMMAND_ID.entry.readability}
                active={isInReadability}
                onClick={toggleReadability}
                id={`${entryId}/${COMMAND_ID.entry.readability}/detail-title`}
              />
            )}
            {canShowOriginalAction && (
              <CommandActionButton
                commandId={COMMAND_ID.entry.viewSourceContent}
                active={showSourceContent}
                onClick={toggleSourceContent}
                id={`${entryId}/${COMMAND_ID.entry.viewSourceContent}/detail-title`}
              />
            )}
            {canShowExportAsPDF && (
              <ActionButton
                tooltip="导出 PDF"
                icon={<i className="i-mgc-pdf-cute-re" />}
                onClick={exportAsPDF}
                id={`${entryId}/${COMMAND_ID.entry.exportAsPDF}/detail-title`}
              />
            )}
            <DownloadEntryImagesButton
              entryId={entryId}
              id={`${entryId}/download-images/detail-title`}
            />
            <CommandActionButton
              commandId={COMMAND_ID.entry.star}
              active={isStarred}
              onClick={toggleStar}
              id={`${entryId}/${COMMAND_ID.entry.star}/detail-title`}
            />
            <ActionButton
              tooltip="稍后读"
              icon={<i className="i-mgc-time-cute-re" />}
              onClick={() => void runtimeClient.readingQueue.add(entryId)}
              id={`${entryId}/reading-queue/detail-title`}
            />
          </div>
        </div>
        {/* Recent Readers */}
        {!noRecentReader && !hideRecentReader && <EntryReadHistory entryId={entryId} />}
      </div>
    </div>
  )
}

export function EntryTitleTranslationActions({
  entryId,
  translationEnabled,
}: {
  entryId: string
  translationEnabled: boolean
}) {
  const { t } = useTranslation("app")
  const actionLanguage = useActionLanguage() as SupportedActionLanguage
  const translationProgress = useEntryTranslationProgress(entryId, actionLanguage)
  const translationQuery = useEntryTranslationQuery(entryId)
  const hasBatchFailures = !!translationProgress?.batchState?.failedBatches.length
  const retrying =
    !!translationProgress?.retryingBatchIds?.length || !!translationProgress?.generationActive
  const translationError =
    !translationQuery?.isFetching && !retrying
      ? (translationQuery?.error ??
        (translationProgress?.error ? new Error(translationProgress.error) : null))
      : null
  const isIncomplete =
    hasBatchFailures && !translationError && !translationQuery?.isFetching && !retrying
  const isComplete =
    !translationQuery?.isFetching &&
    !translationError &&
    translationQuery?.isSuccess &&
    !hasBatchFailures &&
    !retrying
  const isTranslating = translationEnabled && !translationError && !isComplete && !isIncomplete
  const translationTooltip = !translationEnabled
    ? t("entry.translation.enable")
    : isIncomplete
      ? t("entry.translation.partial_failure")
      : translationError
        ? t("entry.translation.failed")
        : isTranslating &&
            translationProgress?.status === "partial" &&
            translationProgress.totalBatches > 0
          ? t("entry.translation.progress", {
              completed: translationProgress.completedBatches,
              total: translationProgress.totalBatches,
            })
          : isComplete
            ? t("entry.translation.complete")
            : t("entry.translation.translating")

  return (
    <>
      <ActionButton
        aria-pressed={translationEnabled}
        tooltip={translationTooltip}
        tooltipDescription={translationEnabled ? translationError?.message : undefined}
        active={translationEnabled}
        icon={
          <i
            className={cn(
              isTranslating
                ? "i-mgc-loading-3-cute-re animate-spin text-accent motion-reduce:animate-none"
                : "i-mgc-translate-2-cute-re",
              translationEnabled && (translationError || isIncomplete) && "text-red",
            )}
          />
        }
        onClick={() =>
          setCurrentTranslationOverride(entryId, translationEnabled ? "force-off" : "force-on")
        }
        id={`${entryId}/translation/detail-title`}
      />
      {translationEnabled && !isTranslating && (
        <ActionButton
          tooltip={t("entry.translation.restart")}
          aria-label={t("entry.translation.restart")}
          icon={<i className="i-mgc-refresh-2-cute-re" />}
          onClick={() => {
            void translationQuery?.retranslate().catch((error) =>
              toast.error("翻译失败", {
                description: error instanceof Error ? error.message : String(error),
              }),
            )
          }}
          id={`${entryId}/translation-restart/detail-title`}
        />
      )}
    </>
  )
}
