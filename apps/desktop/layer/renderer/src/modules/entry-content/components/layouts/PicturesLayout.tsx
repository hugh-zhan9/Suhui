import { useEntry } from "@suhui/store/entry/hooks"
import { cn } from "@suhui/utils/utils"

import { usePreviewMedia } from "~/components/ui/media/hooks"
import { SwipeMedia } from "~/components/ui/media/SwipeMedia"
import { readableContentMaxWidthClassName } from "~/constants/ui"

import { DownloadEntryImagesButton } from "../DownloadEntryImagesButton"
import { AuthorHeader, ContentBody } from "./shared"
import type { EntryLayoutProps } from "./types"

export const PicturesLayout: React.FC<EntryLayoutProps> = ({
  entryId,
  compact = false,
  noMedia = false,
  translation,
}) => {
  const entry = useEntry(entryId, (state) => ({ media: state.media, id: state.id }))
  const previewMedia = usePreviewMedia()

  if (!entry) return null

  return (
    <div className="group mx-auto max-w-4xl space-y-6 p-6">
      {!noMedia && (
        <SwipeMedia
          media={entry?.media || []}
          className={cn("aspect-square", "w-full shrink-0 rounded-md [&_img]:rounded-md")}
          imgClassName="object-contain"
          onPreview={previewMedia}
          proxySize={null}
        />
      )}

      {/* Single Author header without avatar + batch image download */}
      <div
        className={cn(
          "mx-auto flex items-start justify-between gap-3",
          readableContentMaxWidthClassName,
        )}
      >
        <AuthorHeader entryId={entryId} className="min-w-0 flex-1" />
        <DownloadEntryImagesButton
          entryId={entryId}
          id={`${entryId}/download-images/pictures`}
          className="shrink-0"
        />
      </div>

      {/* Text Content Section */}
      <ContentBody
        entryId={entryId}
        translation={translation}
        compact={compact}
        noMedia={true}
        className="mx-auto"
      />
    </div>
  )
}
