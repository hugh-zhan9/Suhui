import { useEntry } from "@suhui/store/entry/hooks"
import { useMemo } from "react"

import { useEntryIsInReadability } from "~/atoms/readability"
import { mergeEntryMediaWithHtmlImages } from "~/lib/entry-images"

import { ImageGallery } from "../actions/picture-gallery"

export const ImageGalleryContent = ({ entryId }: { entryId: string }) => {
  const entry = useEntry(entryId, (state) => ({
    media: state.media,
    readabilityContent: state.readabilityContent,
    url: state.url,
  }))
  const isInReadability = useEntryIsInReadability(entryId)
  const resolvedMedia = useMemo(
    () =>
      mergeEntryMediaWithHtmlImages({
        media: entry?.media,
        html: isInReadability ? entry?.readabilityContent : null,
        baseUrl: entry?.url,
      }),
    [entry?.media, entry?.readabilityContent, entry?.url, isInReadability],
  )
  return <ImageGallery images={resolvedMedia} />
}
