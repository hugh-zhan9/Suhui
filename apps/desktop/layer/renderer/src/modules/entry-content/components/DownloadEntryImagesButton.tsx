import { ActionButton } from "@suhui/components/ui/button/action-button.js"
import { IN_ELECTRON } from "@suhui/shared/constants"
import { useEntry } from "@suhui/store/entry/hooks"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useShallow } from "zustand/shallow"

import { useEntryIsInReadability } from "~/atoms/readability"
import {
  downloadEntryImages,
  extractEntryImageUrls,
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

  const handleDownload = useCallback(async () => {
    if (inFlightRef.current || imageUrls.length === 0) return

    inFlightRef.current = true
    setIsDownloading(true)

    const toastId = toast.loading("正在准备下载图片…", {
      description: `共 ${imageUrls.length} 张图片`,
    })
    let loadingDismissed = false
    const dismissLoadingToast = () => {
      if (loadingDismissed) return
      loadingDismissed = true
      toast.dismiss(toastId)
    }

    try {
      const result = await downloadEntryImages({
        urls: imageUrls,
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
        toast.success(`已下载 ${result.succeeded} 张图片`, {
          description: folderLabel,
          action,
        })
      } else if (result.succeeded > 0 && result.failed > 0) {
        toast.warning(`已下载 ${result.succeeded}/${result.total} 张，${result.failed} 张失败`, {
          description: folderLabel,
          action,
        })
      } else {
        toast.error("图片下载失败", {
          description: "未能成功下载任何图片，请检查网络或稍后重试",
        })
      }
    } catch (error) {
      dismissLoadingToast()
      toast.error("图片下载失败", {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      dismissLoadingToast()
      inFlightRef.current = false
      if (isMountedRef.current) {
        setIsDownloading(false)
      }
    }
  }, [entry?.title, entry?.url, imageUrls])

  if (imageUrls.length === 0) {
    return null
  }

  const label = isDownloading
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
