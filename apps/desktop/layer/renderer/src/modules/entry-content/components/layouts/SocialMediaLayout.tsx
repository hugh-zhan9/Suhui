import { MemoedDangerousHTMLStyle } from "@suhui/components/common/MemoedDangerousHTMLStyle.js"
import type { SupportedActionLanguage } from "@suhui/shared"
import { IN_ELECTRON } from "@suhui/shared/constants"
import type { VocabContextSource } from "@suhui/shared/vocab"
import { useEntry } from "@suhui/store/entry/hooks"
import { useFeedById } from "@suhui/store/feed/hooks"
import { runtimeClient } from "@suhui/store/runtime"
import { useSubscriptionByFeedId } from "@suhui/store/subscription/hooks"
import { translationSyncService } from "@suhui/store/translation/store"
import { cn } from "@suhui/utils/utils"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { useShowAITranslation } from "~/atoms/ai-translation"
import { useEntryIsInReadability } from "~/atoms/readability"
import { useActionLanguage, useGeneralSettingKey } from "~/atoms/settings/general"
import { useUISettingKey } from "~/atoms/settings/ui"
import { ErrorBoundary } from "~/components/common/ErrorBoundary"
import { ShadowDOM } from "~/components/common/ShadowDOM"
import { Media } from "~/components/ui/media/Media"
import { VideoPlayer } from "~/components/ui/media/VideoPlayer"
import { PlainModal } from "~/components/ui/modal/stacked/custom-modal"
import { useModalStack } from "~/components/ui/modal/stacked/hooks"
import { readableContentMaxWidthClassName } from "~/constants/ui"
import { locateHighlightRanges } from "~/lib/highlight-range"
import type { TextSelectionEvent } from "~/lib/simple-text-selection"
import { toast } from "~/lib/toast"
import { extractSurroundingSentence } from "~/lib/vocab-echo"
import { EntryVocabEchoLayer } from "~/modules/vocab/EntryVocabEchoLayer"
import { VocabLookupPopover } from "~/modules/vocab/VocabLookupPopover"
import {
  extractXFeedAccountId,
  getQuotedXArticleState,
  getXArticleContentState,
  isXArticleContent,
  isXEntry,
  resolveXExternalUrl,
} from "~/modules/x/utils"
import { XAccountBanner } from "~/modules/x/XAccountBanner"
import { XArticleStatusBar } from "~/modules/x/XArticleStatusBar"
import { XExternalLinksPanel } from "~/modules/x/XExternalLinksPanel"
import type { XReplyVocabLookupRequest } from "~/modules/x/XRepliesSection"
import { XRepliesSection } from "~/modules/x/XRepliesSection"
import { XBlockButton } from "~/modules/x/XBlockButton"
import { XUnfollowButton } from "~/modules/x/XUnfollowButton"
import { WrappedElementProvider } from "~/providers/wrapped-element-provider"

import { useEntryContent } from "../../hooks"
import { refreshEntryAnnotations, useEntryAnnotations } from "../../hooks/useEntryAnnotations"
import { DeferredEntryAnnotationsPanel } from "../DeferredEntryAnnotationsPanel"
import { DownloadEntryImagesButton } from "../DownloadEntryImagesButton"
import { EntryRenderError } from "../entry-content/EntryRenderError"
import { EntryHighlightLayer } from "../EntryHighlightLayer"
import { EntryTitleTranslationActions } from "../EntryTitle"
import { TextSelectionToolbar } from "../selection/TextSelectionToolbar"
import { TranslationGlossaryModal } from "../selection/TranslationGlossaryModal"
import { AuthorHeader } from "./shared/AuthorHeader"
import { ContentBody } from "./shared/ContentBody"
import { shouldDisableInlineMediaInSocialLayout } from "./social-media-layout-utils"
import type { EntryLayoutProps } from "./types"

type VocabLookupState = {
  selection: TextSelectionEvent
  sentence: string
  paragraph: string
  translation: string | null
  source: VocabContextSource
}

function resolveSelectedRange(
  root: ParentNode,
  article: Element,
  selected: TextSelectionEvent,
): Range | null {
  const candidates = [
    (root as unknown as Document).getSelection?.(),
    typeof document !== "undefined" ? document.getSelection?.() : null,
  ]
  const expected = selected.selectedText.trim().replaceAll(/\s+/g, " ")
  for (const sel of candidates) {
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) continue
    try {
      const range = sel.getRangeAt(0)
      if (!article.contains(range.startContainer)) continue
      const rangeText = range.toString().trim().replaceAll(/\s+/g, " ")
      if (rangeText === expected) return range
    } catch {
      // Ignore invalid ranges
    }
  }
  const [located] = locateHighlightRanges(article, [
    {
      quote: selected.selectedText,
      prefix: selected.prefix,
      suffix: selected.suffix,
    },
  ])
  return located ?? null
}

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
    author: state.author,
    authorUrl: state.authorUrl,
    content: state.content,
    title: state.title,
    translation: state.settings?.translation,
  }))
  const feed = useFeedById(entry?.feedId)
  const subscription = useSubscriptionByFeedId(entry?.feedId)

  const { t } = useTranslation()
  const { present } = useModalStack()
  const actionLanguage = useActionLanguage() as SupportedActionLanguage
  const translationEnabled = useGeneralSettingKey("translation")
  const enableTranslation = useShowAITranslation(entryId, !!entry?.translation)
  const vocabLearningEnabled = useGeneralSettingKey("vocabLearningEnabled") === true
  const { content: resolvedContent } = useEntryContent(entryId)
  const isInReadability = useEntryIsInReadability(entryId)
  const customCSS = useUISettingKey("customCSS")
  const [selection, setSelection] = useState<TextSelectionEvent | null>(null)
  const [vocabLookup, setVocabLookup] = useState<VocabLookupState | null>(null)
  const articleAnchorRef = useRef<HTMLSpanElement>(null)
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

  useEffect(() => {
    setVocabLookup(null)
  }, [entryId, source, vocabLearningEnabled])

  const handleLookupVocab = useCallback(
    (selected: TextSelectionEvent) => {
      const anchor = articleAnchorRef.current
      const root = anchor?.getRootNode() as ParentNode | undefined
      const article =
        root && typeof root.querySelector === "function" ? root.querySelector("article") : null
      const range = root && article ? resolveSelectedRange(root, article, selected) : null
      const extracted =
        article && range
          ? extractSurroundingSentence(article, range)
          : {
              sentence: selected.selectedText,
              paragraph: selected.selectedText,
              translation: null,
            }
      setVocabLookup({
        selection: selected,
        sentence: extracted.sentence,
        paragraph: extracted.paragraph,
        translation: extracted.translation,
        source,
      })
      setSelection(null)
    },
    [source],
  )

  const handleLookupReplyVocab = useCallback((request: XReplyVocabLookupRequest) => {
    setVocabLookup({
      selection: request.selection,
      sentence: request.sentence,
      paragraph: request.paragraph,
      translation: request.translation,
      source: "x_reply",
    })
    setSelection(null)
  }, [])

  const paintedHighlights = useMemo(
    () => highlights.filter((item) => item.status === "active" && item.source === source),
    [highlights, source],
  )

  if (!entry || !feed) return null

  const xEntry = isXEntry({
    url: entry.url,
    guid: entry.guid,
    feedUrl: feed.url,
  })
  const boundXAccountId = xEntry ? extractXFeedAccountId(feed.url) : undefined
  const xExternalUrl = xEntry ? resolveXExternalUrl(entry) : null
  const effectiveContent = resolvedContent ?? entry.content
  const isArticle = xEntry && isXArticleContent(effectiveContent)
  const articleState = xEntry ? getXArticleContentState(effectiveContent, entry.title) : null
  const hasFullQuotedArticle = xEntry && getQuotedXArticleState(effectiveContent) === "full"
  const hasOuterVideoMedia = Boolean(entry?.media?.some((m) => m.type === "video"))
  const renderInlineArticleMedia = isArticle || (hasFullQuotedArticle && !hasOuterVideoMedia)

  const disableInlineMedia = shouldDisableInlineMediaInSocialLayout({
    noMedia: !!noMedia,
    mediaCount: entry?.media?.length ?? 0,
    isXArticle: renderInlineArticleMedia,
  })

  return (
    <div className={cn(readableContentMaxWidthClassName, "mx-auto space-y-5 pb-20 pt-12")}>
      {xEntry && <XAccountBanner accountId={boundXAccountId} />}

      {/* Author header + actions (translation, and for X: manual confirmed unfollow & external X link) */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <AuthorHeader entryId={entryId} className="min-w-0 flex-1" />

        {(IN_ELECTRON || xEntry) && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {IN_ELECTRON && (
              <>
                <EntryTitleTranslationActions
                  entryId={entryId}
                  translationEnabled={enableTranslation}
                />
                <DownloadEntryImagesButton
                  entryId={entryId}
                  id={`${entryId}/download-images/social`}
                />
              </>
            )}
            {xEntry && (
              <>
                <XUnfollowButton
                  accountId={boundXAccountId}
                  entryUrl={entry.url}
                  author={entry.author}
                  authorUrl={entry.authorUrl}
                />
                <XBlockButton
                  accountId={boundXAccountId}
                  entryUrl={entry.url}
                  author={entry.author}
                  authorUrl={entry.authorUrl}
                />
                {xExternalUrl && (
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
              </>
            )}
          </div>
        )}
      </div>

      {xEntry && (
        <XArticleStatusBar
          entryId={entryId}
          content={effectiveContent}
          title={entry.title}
          externalUrl={xExternalUrl}
        />
      )}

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

              <article data-x-article-state={articleState ?? undefined}>
                <ContentBody
                  entryId={entryId}
                  content={resolvedContent}
                  translation={translation}
                  compact={compact}
                  className={cn(
                    "text-base leading-relaxed",
                    xEntry && "x-tweet-prose",
                    isArticle && "x-article-prose",
                    articleState === "preview" && "x-article-prose-preview",
                  )}
                  noMedia={disableInlineMedia}
                />
              </article>
              <span ref={articleAnchorRef} aria-hidden style={{ display: "none" }} />
              <EntryHighlightLayer highlights={paintedHighlights} />
              {vocabLearningEnabled ? (
                <EntryVocabEchoLayer entryId={entryId} source={source} />
              ) : null}
            </ShadowDOM>

            <TextSelectionToolbar
              entryId={entryId}
              selection={selection}
              onRequestClose={() => setSelection(null)}
              onLookupVocab={vocabLearningEnabled ? handleLookupVocab : undefined}
              onTranslate={
                IN_ELECTRON
                  ? async (selected) => {
                      const result = await translationSyncService.translateText({
                        text: selected.selectedText,
                        language: actionLanguage,
                        entryId,
                        articleTitle: entry.title ?? undefined,
                        feedId: feed?.id,
                        category: subscription?.category ?? undefined,
                      })
                      return result.translatedText
                    }
                  : undefined
              }
              onCorrectTranslation={
                IN_ELECTRON &&
                (translationEnabled || Boolean(translation?.content || translation?.title))
                  ? (selected) =>
                      present({
                        CustomModalComponent: PlainModal,
                        title: t("entry_content.translation_glossary.title"),
                        id: "translation-glossary-correction",
                        content: ({ dismiss }) => (
                          <TranslationGlossaryModal
                            entryId={entryId}
                            language={actionLanguage}
                            target={isInReadability ? "readabilityContent" : "content"}
                            selection={selected}
                            feedId={feed?.id}
                            feedTitle={feed?.title ?? undefined}
                            category={subscription?.category ?? undefined}
                            dismiss={dismiss}
                          />
                        ),
                        clickOutsideToDismiss: true,
                      })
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
            {vocabLearningEnabled && vocabLookup ? (
              <VocabLookupPopover
                entryId={entryId}
                source={vocabLookup.source}
                selection={vocabLookup.selection}
                sentence={vocabLookup.sentence}
                paragraph={vocabLookup.paragraph}
                translation={vocabLookup.translation}
                targetLanguage={actionLanguage}
                onClose={() => setVocabLookup(null)}
              />
            ) : null}
          </ErrorBoundary>
        </div>
      </WrappedElementProvider>

      {/* Media gallery (skipped when inline article/quoted-article media renders in-place) */}
      {!renderInlineArticleMedia &&
        entry.media &&
        entry.media.length > 0 &&
        !noMedia &&
        entry.media.map((m) => (
          <div key={m.url} className="mt-4 flex justify-center">
            {m.type === "video" ? (
              <VideoPlayer
                src={m.url}
                poster={m.preview_image_url}
                variant="player"
                autoPlay={false}
                className="max-h-[75vh] w-full rounded-lg bg-black object-contain"
              />
            ) : (
              <Media
                src={m.url}
                type={m.type}
                previewImageUrl={m.preview_image_url}
                blurhash={m.blurhash}
                popper
              />
            )}
          </div>
        ))}

      {/* On-demand Readability preview for external web links inside X tweets */}
      {xEntry && <XExternalLinksPanel entryId={entryId} content={effectiveContent} />}

      {/* On-demand Top Replies for X entries */}
      {xEntry && (
        <XRepliesSection
          entryId={entryId}
          onLookupVocab={vocabLearningEnabled ? handleLookupReplyVocab : undefined}
        />
      )}

      <DeferredEntryAnnotationsPanel entryId={entryId} key={entryId} />
    </div>
  )
}
