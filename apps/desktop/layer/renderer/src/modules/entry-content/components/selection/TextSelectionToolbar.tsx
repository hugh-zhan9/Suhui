import { Spring } from "@suhui/components/constants/spring.js"
import { RootPortal } from "@suhui/components/ui/portal/index.js"
import { cn } from "@suhui/utils"
import { m } from "motion/react"
import type { CSSProperties, MouseEventHandler } from "react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { PlainModal } from "~/components/ui/modal/stacked/custom-modal"
import { useModalStack } from "~/components/ui/modal/stacked/hooks"
import { copyToClipboard } from "~/lib/clipboard"
import type { TextSelectionEvent } from "~/lib/simple-text-selection"
import { toast } from "~/lib/toast"

import { SharePosterModal } from "./SharePosterModal"

const styles = {
  toolbar: {
    backgroundImage:
      "linear-gradient(to bottom right, rgba(var(--color-background) / 0.98), rgba(var(--color-background) / 0.95))",
    boxShadow:
      "0 8px 24px rgba(0, 0, 0, 0.12), 0 4px 12px rgba(0, 0, 0, 0.08), 0 2px 6px rgba(0, 0, 0, 0.06), 0 4px 16px hsl(var(--fo-a) / 0.08), 0 2px 8px hsl(var(--fo-a) / 0.06), 0 1px 3px rgba(0, 0, 0, 0.04)",
  } as CSSProperties,
  innerGlow: {
    background:
      "linear-gradient(to bottom right, hsl(var(--fo-a) / 0.02), transparent, hsl(var(--fo-a) / 0.02))",
  } as CSSProperties,
}

type TextSelectionToolbarProps = {
  selection: TextSelectionEvent | null
  onRequestClose: () => void
  onAskAI?: (selection: TextSelectionEvent) => void
  onHighlight?: (selection: TextSelectionEvent) => Promise<void> | void
  onTranslate?: (selection: TextSelectionEvent) => Promise<string>
  onCorrectTranslation?: (selection: TextSelectionEvent) => void
  onLookupVocab?: (selection: TextSelectionEvent) => void
  entryId?: string
}

const DEFAULT_DIMENSIONS = {
  width: 220,
  height: 48,
}

const VIEWPORT_PADDING = 12

export function TextSelectionToolbar({
  selection,
  onRequestClose,
  onAskAI,
  onHighlight,
  onTranslate,
  onCorrectTranslation,
  onLookupVocab,
  entryId,
}: TextSelectionToolbarProps) {
  const { t } = useTranslation()
  const { present } = useModalStack()
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const [toolbarSize, setToolbarSize] = useState(DEFAULT_DIMENSIONS)
  const [copied, setCopied] = useState(false)
  const [isTranslating, setIsTranslating] = useState(false)
  const [translatedText, setTranslatedText] = useState<string | null>(null)
  const translationRequest = useRef(0)
  const translationRef = useRef<HTMLDivElement | null>(null)
  const [viewport, setViewport] = useState(() => getViewport())

  useLayoutEffect(() => {
    setTranslatedText(null)
    setIsTranslating(false)
    return () => {
      translationRequest.current += 1
    }
  }, [selection, entryId])

  useEffect(() => {
    const handleResize = () => setViewport(getViewport())
    window.addEventListener("resize", handleResize)
    return () => {
      window.removeEventListener("resize", handleResize)
    }
  }, [])

  useEffect(() => {
    if (!selection) return

    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && translationRef.current?.contains(event.target)) return
      onRequestClose()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onRequestClose()
    }
    window.addEventListener("scroll", handleScroll, true)
    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("scroll", handleScroll, true)
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [selection, onRequestClose])

  const hasVocabLookup = Boolean(onLookupVocab)
  const hasCorrectTranslation = Boolean(onCorrectTranslation)

  useLayoutEffect(() => {
    if (!selection || !toolbarRef.current) return
    const rect = toolbarRef.current.getBoundingClientRect()
    setToolbarSize({
      width: rect.width || DEFAULT_DIMENSIONS.width,
      height: rect.height || DEFAULT_DIMENSIONS.height,
    })
  }, [selection, copied, hasVocabLookup, hasCorrectTranslation])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1600)
    return () => clearTimeout(timer)
  }, [copied])

  const position = useMemo(() => {
    if (!selection) return null
    const { rect } = selection
    const toolbarHeight = toolbarSize.height || DEFAULT_DIMENSIONS.height
    const toolbarWidth = toolbarSize.width || DEFAULT_DIMENSIONS.width
    const viewportWidth = viewport.width || toolbarWidth

    let top = rect.top - toolbarHeight - VIEWPORT_PADDING
    if (top < VIEWPORT_PADDING) {
      top = rect.bottom + VIEWPORT_PADDING
    }

    let left = rect.left + rect.width / 2 - toolbarWidth / 2
    const maxLeft = Math.max(VIEWPORT_PADDING, viewportWidth - toolbarWidth - VIEWPORT_PADDING)
    left = clamp(left, VIEWPORT_PADDING, maxLeft)

    return { top, left }
  }, [selection, toolbarSize, viewport])

  const handleCopy = useCallback(async () => {
    if (!selection) return
    await copyToClipboard(selection.selectedText)
    setCopied(true)
  }, [selection])

  const handleShare = useCallback(() => {
    if (!selection || !entryId) return
    present({
      CustomModalComponent: PlainModal,
      title: t("entry_content.selection_toolbar.share_poster"),
      id: "share-poster",
      content: () => <SharePosterModal selectedText={selection.selectedText} entryId={entryId} />,
      clickOutsideToDismiss: true,
    })
    onRequestClose()
  }, [selection, entryId, present, onRequestClose, t])

  const handleTranslate = useCallback(async () => {
    if (!selection || !selection.selectedText.trim() || !onTranslate || isTranslating) return
    if (translatedText !== null) return
    const request = ++translationRequest.current
    setIsTranslating(true)
    try {
      const result = await onTranslate(selection)
      if (request === translationRequest.current) setTranslatedText(result)
    } catch (error) {
      if (request !== translationRequest.current) return
      toast.error(t("entry_content.selection_toolbar.translation_failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (request === translationRequest.current) setIsTranslating(false)
    }
  }, [isTranslating, onTranslate, selection, t, translatedText])

  const handleMouseDown: MouseEventHandler<HTMLDivElement> = (event) => {
    event.preventDefault()
  }

  if (!selection || !position) return null

  const belowSelection = Math.max(
    selection.rect.bottom + VIEWPORT_PADDING,
    position.top >= selection.rect.bottom ? position.top + toolbarSize.height + 8 : 0,
  )
  const translationWidth = Math.max(0, Math.min(360, viewport.width - VIEWPORT_PADDING * 2))
  // Keep the result anchored to the selection, including at the bottom edge
  // where there is no room for a readable result below it.
  const availableBelow = viewport.height - belowSelection - VIEWPORT_PADDING
  const aboveSelection = Math.min(selection.rect.top - VIEWPORT_PADDING, position.top - 8)
  const translationTop =
    availableBelow >= 96 ? belowSelection : Math.max(VIEWPORT_PADDING, aboveSelection - 320)
  const translationMaxHeight = Math.max(
    0,
    Math.min(320, availableBelow >= 96 ? availableBelow : aboveSelection - translationTop),
  )

  return (
    <RootPortal>
      <m.div
        ref={toolbarRef}
        style={{
          top: position.top,
          left: position.left,
          ...styles.toolbar,
        }}
        className="pointer-events-auto fixed z-[70] rounded-xl border border-border/50 bg-material-ultra-thick p-px backdrop-blur-background"
        onMouseDown={handleMouseDown}
        layout="position"
        initial={{ opacity: 0, y: 4, scale: 0.95 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={Spring.presets.smooth}
      >
        {/* Inner glow layer */}
        <div className="pointer-events-none absolute inset-0 rounded-xl" style={styles.innerGlow} />
        <div className="relative flex items-center gap-1 text-[0.85rem] font-medium text-text">
          <ToolbarButton
            iconClassName={copied ? "i-mgc-check-cute-re" : "i-mgc-copy-cute-re"}
            label={
              copied
                ? t("entry_content.selection_toolbar.copied")
                : t("entry_content.selection_toolbar.copy")
            }
            onClick={handleCopy}
            active={copied}
          />
          {entryId ? (
            <ToolbarButton
              iconClassName="i-mgc-share-forward-cute-re"
              label={t("entry_content.selection_toolbar.share")}
              onClick={handleShare}
            />
          ) : null}
          {onLookupVocab && selection.selectedText.trim() ? (
            <ToolbarButton
              iconClassName="i-mgc-book-6-cute-re"
              label="查词"
              onClick={() => onLookupVocab(selection)}
            />
          ) : null}
          {onHighlight ? (
            <ToolbarButton
              iconClassName="i-mgc-highlighter-cute-re"
              label={t("entry_content.selection_toolbar.highlight")}
              onClick={() => {
                void onHighlight(selection)
                onRequestClose()
              }}
            />
          ) : null}
          {onTranslate ? (
            <ToolbarButton
              iconClassName={
                isTranslating ? "i-mgc-loading-3-cute-re animate-spin" : "i-mgc-translate-2-cute-re"
              }
              label={
                isTranslating
                  ? t("entry_content.selection_toolbar.translating")
                  : t("entry_content.selection_toolbar.translate")
              }
              onClick={() => void handleTranslate()}
              disabled={isTranslating || translatedText !== null}
            />
          ) : null}
          {onCorrectTranslation ? (
            <ToolbarButton
              iconClassName="i-mgc-edit-cute-re"
              label={t("entry_content.selection_toolbar.correct_translation")}
              onClick={() => {
                onCorrectTranslation(selection)
                onRequestClose()
              }}
            />
          ) : null}
          {onAskAI ? (
            <ToolbarButton
              iconClassName="i-mingcute-sparkles-2-line"
              label={t("entry_content.selection_toolbar.ask_ai")}
              onClick={() => onAskAI(selection)}
            />
          ) : null}
        </div>
      </m.div>
      {(isTranslating || translatedText !== null) && (
        <div
          ref={translationRef}
          role="region"
          aria-label={t("entry_content.selection_toolbar.translation_title")}
          aria-live="polite"
          aria-busy={isTranslating}
          className="pointer-events-auto fixed z-[70] select-text overflow-auto overscroll-contain rounded-lg border border-border/50 bg-material-opaque px-4 py-3 text-sm leading-7 text-text shadow-sm"
          style={{
            top: translationTop,
            left: clamp(
              selection.rect.left,
              VIEWPORT_PADDING,
              viewport.width - translationWidth - VIEWPORT_PADDING,
            ),
            width: translationWidth,
            maxHeight: translationMaxHeight,
          }}
        >
          <button
            type="button"
            aria-label={t("words.close", { ns: "common" })}
            className="float-right ml-2 rounded p-1 text-text-secondary hover:bg-fill"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onRequestClose}
          >
            <i className="i-mgc-close-cute-re block" />
          </button>
          <div className="whitespace-pre-wrap break-words">
            {isTranslating ? t("entry_content.selection_toolbar.translating") : translatedText}
          </div>
        </div>
      )}
    </RootPortal>
  )
}

type ToolbarButtonProps = {
  iconClassName: string
  label: string
  onClick?: () => void
  active?: boolean
  disabled?: boolean
}

function ToolbarButton({ iconClassName, label, onClick, active, disabled }: ToolbarButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm transition-all duration-200 disabled:cursor-wait disabled:opacity-60",
        active
          ? "bg-fill/80 text-text shadow-sm"
          : "text-text-secondary hover:bg-fill/60 hover:text-text active:scale-95",
      )}
      aria-label={label}
    >
      <i className={cn("text-base", iconClassName)} />
      <span>{label}</span>
    </button>
  )
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

function getViewport() {
  if (typeof window === "undefined") {
    return { width: 0, height: 0 }
  }

  return { width: window.innerWidth, height: window.innerHeight }
}
