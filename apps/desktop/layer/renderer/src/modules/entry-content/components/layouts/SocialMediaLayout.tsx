import { MemoedDangerousHTMLStyle } from "@suhui/components/common/MemoedDangerousHTMLStyle.js"
import type { SupportedActionLanguage } from "@suhui/shared"
import { IN_ELECTRON } from "@suhui/shared/constants"
import { useEntry } from "@suhui/store/entry/hooks"
import { useFeedById } from "@suhui/store/feed/hooks"
import { runtimeClient } from "@suhui/store/runtime"
import { translationSyncService } from "@suhui/store/translation/store"
import { cn } from "@suhui/utils/utils"
import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import { useEntryIsInReadability } from "~/atoms/readability"
import { useActionLanguage } from "~/atoms/settings/general"
import { useUISettingKey } from "~/atoms/settings/ui"
import { ErrorBoundary } from "~/components/common/ErrorBoundary"
import { ShadowDOM } from "~/components/common/ShadowDOM"
import { Media } from "~/components/ui/media/Media"
import { readableContentMaxWidthClassName } from "~/constants/ui"
import type { TextSelectionEvent } from "~/lib/simple-text-selection"
import { toast } from "~/lib/toast"
import { isXEntry, resolveXExternalUrl } from "~/modules/x/utils"
import { XAccountBanner } from "~/modules/x/XAccountBanner"
import { XRepliesSection } from "~/modules/x/XRepliesSection"
import { WrappedElementProvider } from "~/providers/wrapped-element-provider"

import { refreshEntryAnnotations, useEntryAnnotations } from "../../hooks/useEntryAnnotations"
import { DeferredEntryAnnotationsPanel } from "../DeferredEntryAnnotationsPanel"
import { EntryRenderError } from "../entry-content/EntryRenderError"
import { EntryHighlightLayer } from "../EntryHighlightLayer"
import { TextSelectionToolbar } from "../selection/TextSelectionToolbar"
import { AuthorHeader } from "./shared/AuthorHeader"
import { ContentBody } from "./shared/ContentBody"
import { shouldDisableInlineMediaInSocialLayout } from "./social-media-layout-utils"
import type { EntryLayoutProps } from "./types"

export const SocialMediaLayout: React.FC<EntryLayoutProps> = ({
  entryId,
  compact = false,
  noMedia = false,
  translation,
}) => {
  const entry = useEntry(entryId, (state) => ({
    feedId: state.feedId,
    media: state.media,
    url: state.url,
    guid: state.guid,
  }))
  const feed = useFeedById(entry?.feedId)

  const { t } = useTranslation()
  const actionLanguage = useActionLanguage() as SupportedActionLanguage
  const isInReadability = useEntryIsInReadability(entryId)
  const customCSS = useUISettingKey("customCSS")
  const [selection, setSelection] = useState<TextSelectionEvent | null>(null)
  const { highlights } = useEntryAnnotations(entryId)
  const source = isInReadability ? "readability" : "rss"

  useEffect(() => {
    setSelection(null)
    void runtimeClient.annotations
      .relocate(entryId)
      .catch(() => {})
      .then(() => refreshEntryAnnotations(entryId))
      .catch(() => {})
  }, [entryId])

  const paintedHighlights = useMemo(
    () => highlights.filter((item) => item.status === "active" && item.source === source),
    [highlights, source],
  )

  if (!entry || !feed) return null

  const disableInlineMedia = shouldDisableInlineMediaInSocialLayout({
    noMedia: !!noMedia,
    mediaCount: entry?.media?.length ?? 0,
  })

  const xEntry = isXEntry({
    url: entry.url,
    guid: entry.guid,
    feedUrl: feed.url,
  })
  const xExternalUrl = xEntry ? resolveXExternalUrl(entry) : null

  return (
    <div className={cn(readableContentMaxWidthClassName, "mx-auto space-y-5 pb-20 pt-12")}>
      {xEntry && <XAccountBanner />}

      {/* Author header + read-only external X link */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <AuthorHeader entryId={entryId} className="min-w-0 flex-1" />

        {xEntry && xExternalUrl && (
          <a
            href={xExternalUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="open-in-x-link"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:border-border/80 hover:bg-fill-tertiary hover:text-text"
          >
            <i className="i-mgc-social-x-cute-re size-3.5" />
            <span>在 X 中打开</span>
            <i className="i-mgc-external-link-cute-re size-3 text-text-tertiary" />
          </a>
        )}
      </div>

      {/* Main content wrapped in ShadowDOM with selection toolbar & highlight painting */}
      <WrappedElementProvider boundingDetection>
        <div className="max-w-full cursor-auto">
          <ErrorBoundary fallback={EntryRenderError}>
            <ShadowDOM
              injectHostStyles
              textSelectionEnabled
              onTextSelect={setSelection}
              onSelectionClear={() => setSelection(null)}
            >
              {!!customCSS && <MemoedDangerousHTMLStyle>{customCSS}</MemoedDangerousHTMLStyle>}

              <article>
                <ContentBody
                  entryId={entryId}
                  translation={translation}
                  compact={compact}
                  className="text-base leading-relaxed"
                  noMedia={disableInlineMedia}
                />
              </article>
              <EntryHighlightLayer highlights={paintedHighlights} />
            </ShadowDOM>

            <TextSelectionToolbar
              entryId={entryId}
              selection={selection}
              onRequestClose={() => setSelection(null)}
              onTranslate={
                IN_ELECTRON
                  ? async (selected) => {
                      const result = await translationSyncService.translateText({
                        text: selected.selectedText,
                        language: actionLanguage,
                      })
                      return result.translatedText
                    }
                  : undefined
              }
              onHighlight={async (selected) => {
                if (selected.crossesTranslationBoundary) {
                  toast.error(t("entry_content.selection_toolbar.highlight_failed"), {
                    description: t("entry_content.selection_toolbar.highlight_mixed_translation"),
                  })
                  return
                }
                try {
                  await runtimeClient.annotations.createHighlight({
                    entryId,
                    source,
                    quote: selected.selectedText,
                    startOffset: selected.startOffset,
                    endOffset: selected.endOffset,
                    prefix: selected.prefix,
                    suffix: selected.suffix,
                  })
                  await refreshEntryAnnotations(entryId)
                } catch (error) {
                  console.error("Failed to create highlight:", error)
                  toast.error(t("entry_content.selection_toolbar.highlight_failed"), {
                    description: error instanceof Error ? error.message : String(error),
                  })
                }
              }}
            />
          </ErrorBoundary>
        </div>
      </WrappedElementProvider>

      {/* Media gallery */}
      {entry.media &&
        entry.media.length > 0 &&
        !noMedia &&
        entry.media.map((m) => (
          <div key={m.url} className="mt-4 flex justify-center">
            <Media
              src={m.url}
              type={m.type}
              previewImageUrl={m.preview_image_url}
              blurhash={m.blurhash}
            />
          </div>
        ))}

      {/* On-demand Top Replies for X entries */}
      {xEntry && <XRepliesSection entryId={entryId} />}

      <DeferredEntryAnnotationsPanel entryId={entryId} key={entryId} />
    </div>
  )
}
