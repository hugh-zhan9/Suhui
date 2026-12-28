import { ActionButton } from "@suhui/components/ui/button/action-button.js"
import { IN_ELECTRON } from "@suhui/shared/constants"
import { useEntry } from "@suhui/store/entry/hooks"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useShallow } from "zustand/shallow"

import { useEntryIsInReadability } from "~/atoms/readability"
import {
  downloadEntryImages,
  extractEntryImageUrls,
  extractEntryVideoUrls,
  openDownloadedImageFolder,
} from "~/lib/entry-images"
import { toast } from "~/lib/toast"

import { useEntryContent } from "../hooks"

export interface DownloadEntryImagesButtonProps {
  entryId: string
  className?: string
  id?: string
}

function getFolderDisplayName(directory: string | null): string | undefined {
  if (!directory) return undefined
  const normalized = directory.replaceAll(/[\\/]+$/g, "")
  if (!normalized) return directory
  const segments = normalized.split(/[\\/]/).filter(Boolean)
  return segments.at(-1) || directory
}

export function DownloadEntryImagesButton(props: DownloadEntryImagesButtonProps) {
  if (!IN_ELECTRON) return null
  return <DownloadEntryImagesButtonContent {...props} />
}

function DownloadEntryImagesButtonContent({
  entryId,
  className,
  id,
}: DownloadEntryImagesButtonProps) {
  const entry = useEntry(
    entryId,
    useShallow((state) => ({
      title: state.title,
      url: state.url,
      content: state.content,
      readabilityContent: state.readabilityContent,
      media: state.media,
    })),
  )
  const { content: resolvedContent } = useEntryContent(entryId)
  const isInReadability = useEntryIsInReadability(entryId)

  const [isDownloading, setIsDownloading] = useState(false)
  const inFlightRef = useRef(false)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  const activeHtml = isInReadability
    ? entry?.readabilityContent
    : (resolvedContent ?? entry?.content)

  const imageUrls = useMemo(
    () =>
      extractEntryImageUrls({
        html: activeHtml,
        media: entry?.media,
        baseUrl: entry?.url,
      }),
    [activeHtml, entry?.media, entry?.url],
  )

  const videoUrls = useMemo(
    () =>
      extractEntryVideoUrls({
        html: activeHtml,
        media: entry?.media,
        baseUrl: entry?.url,
      }),
    [activeHtml, entry?.media, entry?.url],
  )

  const mediaUrls = useMemo(
    () => Array.from(new Set([...imageUrls, ...videoUrls])),
    [imageUrls, videoUrls],
  )

  const isVideoOnly = imageUrls.length === 0 && videoUrls.length > 0
  const isMixedMedia = imageUrls.length > 0 && videoUrls.length > 0

  const handleDownload = useCallback(async () => {
    if (inFlightRef.current || mediaUrls.length === 0) return

    inFlightRef.current = true
    setIsDownloading(true)

    const loadingTitle = isVideoOnly
      ? "正在准备下载视频…"
      : isMixedMedia
        ? "正在准备下载媒体…"
        : "正在准备下载图片…"
    const loadingDesc = isVideoOnly
      ? `共 ${videoUrls.length} 个视频`
      : isMixedMedia
        ? `共 ${imageUrls.length} 张图片、${videoUrls.length} 个视频`
        : `共 ${imageUrls.length} 张图片`

    const toastId = toast.loading(loadingTitle, {
      description: loadingDesc,
    })
    let loadingDismissed = false
    const dismissLoadingToast = () => {
      if (loadingDismissed) return
      loadingDismissed = true
      toast.dismiss(toastId)
    }

    const noun = isVideoOnly ? "个视频" : isMixedMedia ? "项媒体" : "张图片"
    const unit = isVideoOnly ? "个" : isMixedMedia ? "项" : "张"
    const failTitle = isVideoOnly ? "视频下载失败" : isMixedMedia ? "媒体下载失败" : "图片下载失败"

    try {
      const result = await downloadEntryImages({
        urls: mediaUrls,
        folderName: entry?.title,
        refererUrl: entry?.url,
      })

      dismissLoadingToast()

      if (result.canceled) {
        return
      }

      const folderLabel = getFolderDisplayName(result.directory)
      const targetDirectory = result.directory
      const action = targetDirectory
        ? {
            label: "打开文件夹",
            onClick: () => {
              void openDownloadedImageFolder(targetDirectory).catch(() => {})
            },
          }
        : undefined

      if (result.succeeded > 0 && result.failed === 0) {
        toast.success(`已下载 ${result.succeeded} ${noun}`, {
          description: folderLabel,
          action,
        })
      } else if (result.succeeded > 0 && result.failed > 0) {
        toast.warning(
          `已下载 ${result.succeeded}/${result.total} ${unit}，${result.failed} ${unit}失败`,
          {
            description: folderLabel,
            action,
          },
        )
      } else {
        toast.error(failTitle, {
          description: isVideoOnly
            ? "未能成功下载任何视频，请检查网络或稍后重试"
            : isMixedMedia
              ? "未能成功下载任何媒体文件，请检查网络或稍后重试"
              : "未能成功下载任何图片，请检查网络或稍后重试",
        })
      }
    } catch (error) {
      dismissLoadingToast()
      toast.error(failTitle, {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      dismissLoadingToast()
      inFlightRef.current = false
      if (isMountedRef.current) {
        setIsDownloading(false)
      }
    }
  }, [
    entry?.title,
    entry?.url,
    imageUrls.length,
    isMixedMedia,
    isVideoOnly,
    mediaUrls,
    videoUrls.length,
  ])

  if (mediaUrls.length === 0) {
    return null
  }

  const label = isVideoOnly
    ? isDownloading
      ? `正在下载视频（共 ${videoUrls.length} 个）…`
      : `下载全部视频（共 ${videoUrls.length} 个）`
    : isMixedMedia
      ? isDownloading
        ? `正在下载图片与视频（共 ${mediaUrls.length} 项）…`
        : `下载全部图片与视频（共 ${mediaUrls.length} 项）`
      : isDownloading
        ? `正在下载图片（共 ${imageUrls.length} 张）…`
        : `下载全部图片（共 ${imageUrls.length} 张）`

  return (
    <ActionButton
      id={id}
      className={className}
      tooltip={label}
      aria-label={label}
      disabled={isDownloading}
      icon={
        <i
          className={
            isDownloading
              ? "i-mgc-loading-3-cute-re animate-spin text-accent motion-reduce:animate-none"
              : "i-mgc-download-2-cute-re"
          }
        />
      }
      onClick={() => {
        void handleDownload()
      }}
    />
  )
}
