import { useReadonlyRouteSelector } from "@suhui/components/atoms/route.js"
import { MemoedDangerousHTMLStyle } from "@suhui/components/common/MemoedDangerousHTMLStyle.js"
import { FeedViewType } from "@suhui/constants"
import type { SupportedActionLanguage } from "@suhui/shared"
import { IN_ELECTRON } from "@suhui/shared/constants"
import { isOnboardingEntry } from "@suhui/store/constants/onboarding"
import { useEntry } from "@suhui/store/entry/hooks"
import { useFeedById } from "@suhui/store/feed/hooks"
import { useIsInbox } from "@suhui/store/inbox/hooks"
import { runtimeClient } from "@suhui/store/runtime"
import { useSubscriptionByFeedId } from "@suhui/store/subscription/hooks"
import { translationSyncService } from "@suhui/store/translation/store"
import { cn } from "@suhui/utils"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import {
  ReadabilityStatus,
  setReadabilityStatus,
  useEntryIsInReadability,
} from "~/atoms/readability"
import { useActionLanguage, useGeneralSettingKey } from "~/atoms/settings/general"
import { useUISettingKey } from "~/atoms/settings/ui"
import { ErrorBoundary } from "~/components/common/ErrorBoundary"
import { ShadowDOM } from "~/components/common/ShadowDOM"
import type { TocRef } from "~/components/ui/markdown/components/Toc"
import { useInPeekModal } from "~/components/ui/modal/inspire/InPeekModal"
import { PlainModal } from "~/components/ui/modal/stacked/custom-modal"
import { useModalStack } from "~/components/ui/modal/stacked/hooks"
import { readableContentMaxWidthClassName } from "~/constants/ui"
import { enableEntryReadability } from "~/hooks/biz/useEntryActions"
import { useRenderStyle } from "~/hooks/biz/useRenderStyle"
import { resolveTranslationHtml } from "~/lib/bilingual-html"
import { locateHighlightRanges } from "~/lib/highlight-range"
import { normalizeRssContentForRender } from "~/lib/rss-content-normalize"
import type { TextSelectionEvent } from "~/lib/simple-text-selection"
import { toast } from "~/lib/toast"
import { extractSurroundingSentence, readVocabTracebackParams } from "~/lib/vocab-echo"
import { EntryContentHTMLRenderer } from "~/modules/renderer/html"
import { EntryContentMarkdownRenderer } from "~/modules/renderer/markdown"
import { EntryVocabEchoLayer } from "~/modules/vocab/EntryVocabEchoLayer"
import { VocabLookupPopover } from "~/modules/vocab/VocabLookupPopover"
import { WrappedElementProvider } from "~/providers/wrapped-element-provider"

import { useEntryContent, useEntryMediaInfo } from "../../hooks"
import { refreshEntryAnnotations, useEntryAnnotations } from "../../hooks/useEntryAnnotations"
import { DeferredEntryAnnotationsPanel } from "../DeferredEntryAnnotationsPanel"
import { ContainerToc } from "../entry-content/accessories/ContainerToc"
import { EntryRenderError } from "../entry-content/EntryRenderError"
import { ReadabilityNotice } from "../entry-content/ReadabilityNotice"
import { EntryAttachments } from "../EntryAttachments"
import { EntryHighlightLayer } from "../EntryHighlightLayer"
import { EntryTitle } from "../EntryTitle"
import { TextSelectionToolbar } from "../selection/TextSelectionToolbar"
import { TranslationGlossaryModal } from "../selection/TranslationGlossaryModal"
import type { EntryLayoutProps } from "./types"

type VocabLookupState = {
  selection: TextSelectionEvent
  sentence: string
  paragraph: string
  translation: string | null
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

export const ArticleLayout: React.FC<EntryLayoutProps> = ({
  entryId,
  compact = false,
  noMedia = false,
  translation,
}) => {
  const entry = useEntry(entryId, (state) => ({
    feedId: state.feedId,
    inboxId: state.inboxHandle,
    title: state.title,
    url: state.url,
    readabilityContent: state.readabilityContent,
  }))
  const feed = useFeedById(entry?.feedId)
  const subscription = useSubscriptionByFeedId(entry?.feedId)
  const isInbox = useIsInbox(entry?.inboxId)

  const { t } = useTranslation()
  const { present } = useModalStack()
  const actionLanguage = useActionLanguage() as SupportedActionLanguage
  const translationEnabled = useGeneralSettingKey("translation")
  const vocabLearningEnabled = useGeneralSettingKey("vocabLearningEnabled") === true
  const routeSearch = useReadonlyRouteSelector((route) => route.location.search)
  const { content } = useEntryContent(entryId)
  const isInReadability = useEntryIsInReadability(entryId)
  const customCSS = useUISettingKey("customCSS")
  const [selection, setSelection] = useState<TextSelectionEvent | null>(null)
  const [vocabLookup, setVocabLookup] = useState<VocabLookupState | null>(null)
  const articleAnchorRef = useRef<HTMLSpanElement>(null)
  const autoReadabilityKeyRef = useRef<string | null>(null)
  const { highlights } = useEntryAnnotations(entryId)
  const source = isInReadability ? "readability" : "rss"

  useEffect(() => {
    void runtimeClient.annotations
      .relocate(entryId)
      .catch(() => {})
      .then(() => refreshEntryAnnotations(entryId))
      .catch(() => {})
  }, [entryId])

  useEffect(() => {
    setVocabLookup(null)
  }, [entryId, source, vocabLearningEnabled])

  // Switch to readability mode automatically when traceback URL specifies vocabSource=readability
  useEffect(() => {
    if (!vocabLearningEnabled || isInReadability) return
    const traceback = readVocabTracebackParams(routeSearch)
    if (traceback?.source !== "readability") return

    const key = `${entryId}:${traceback.contextId ?? traceback.quote ?? ""}`
    if (autoReadabilityKeyRef.current === key) return

    if (entry?.url && /^https?:\/\//i.test(entry.url)) {
      autoReadabilityKeyRef.current = key
      void enableEntryReadability({ id: entryId, url: entry.url, silent: true })
    } else if (entry?.readabilityContent?.trim()) {
      autoReadabilityKeyRef.current = key
      setReadabilityStatus({ [entryId]: ReadabilityStatus.SUCCESS })
    }
  }, [
    vocabLearningEnabled,
    isInReadability,
    routeSearch,
    entryId,
    entry?.url,
    entry?.readabilityContent,
  ])

  const handleLookupVocab = useCallback((selected: TextSelectionEvent) => {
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
    })
    setSelection(null)
  }, [])

  const paintedHighlights = useMemo(
    () => highlights.filter((item) => item.status === "active" && item.source === source),
    [highlights, source],
  )

  if (!entry) return null

  return (
    <div className={cn(readableContentMaxWidthClassName, "mx-auto mt-1 px-4")}>
      <EntryTitle
        entryId={entryId}
        compact={compact}
        containerClassName="mt-12"
        showOriginalAction
      />

      <WrappedElementProvider boundingDetection>
        <div className="mx-auto mb-32 mt-6 max-w-full cursor-auto text-[0.94rem]">
          <ErrorBoundary fallback={EntryRenderError}>
            <ReadabilityNotice entryId={entryId} />
            <ShadowDOM
              injectHostStyles={!isInbox}
              textSelectionEnabled
              onTextSelect={setSelection}
              onSelectionClear={() => setSelection(null)}
            >
              {!!customCSS && <MemoedDangerousHTMLStyle>{customCSS}</MemoedDangerousHTMLStyle>}

              <Renderer
                entryId={entryId}
                view={FeedViewType.Articles}
                feedId={feed?.id || ""}
                noMedia={noMedia}
                content={content}
                translation={translation}
              />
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
                source={source}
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

      <DeferredEntryAnnotationsPanel entryId={entryId} key={entryId} />

      <EntryAttachments entryId={entryId} />
    </div>
  )
}

const Renderer: React.FC<{
  entryId: string
  view: FeedViewType
  feedId: string
  noMedia?: boolean
  content?: Nullable<string>
  translation?: {
    content?: string
    title?: string
  }
}> = ({ entryId, view, feedId, noMedia = false, content = "", translation }) => {
  const mediaInfo = useEntryMediaInfo(entryId)
  const isMarkdownEntry = useMemo(() => {
    return isOnboardingEntry(entryId)
  }, [entryId])
  const readerRenderInlineStyle = useUISettingKey("readerRenderInlineStyle")
  const stableRenderStyle = useRenderStyle()
  const isInPeekModal = useInPeekModal()
  const translationMode = useGeneralSettingKey("translationMode")
  const actionLanguage = useGeneralSettingKey("actionLanguage")

  const tocRef = useRef<TocRef | null>(null)
  const contentAccessories = useMemo(
    () => (isInPeekModal ? undefined : <ContainerToc ref={tocRef} stickyClassName="top-48" />),
    [isInPeekModal],
  )

  useEffect(() => {
    if (tocRef) {
      tocRef.current?.refreshItems()
    }
  }, [content, tocRef])

  const ContentRenderer = useMemo(() => {
    return isMarkdownEntry ? EntryContentMarkdownRenderer : EntryContentHTMLRenderer
  }, [isMarkdownEntry])
  return (
    <ContentRenderer
      view={view}
      feedId={feedId}
      entryId={entryId}
      mediaInfo={mediaInfo}
      noMedia={noMedia}
      accessory={contentAccessories}
      as="article"
      className="autospace-normal prose !max-w-full hyphens-auto dark:prose-invert prose-h1:text-[1.6em] prose-h1:font-bold prose-li:my-1.5"
      style={stableRenderStyle}
      renderInlineStyle={readerRenderInlineStyle}
      {...(!isMarkdownEntry ? { contentIdentity: `${entryId}:${content ?? ""}` } : {})}
    >
      {normalizeRssContentForRender(
        resolveTranslationHtml({
          sourceHtml: content ?? "",
          translatedHtml: translation?.content,
          mode: translationMode,
          language: actionLanguage,
        }),
      )}
    </ContentRenderer>
  )
}
