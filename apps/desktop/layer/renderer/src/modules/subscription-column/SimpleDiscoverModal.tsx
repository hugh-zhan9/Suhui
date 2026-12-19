import { zodResolver } from "@hookform/resolvers/zod"
import { Button } from "@suhui/components/ui/button/index.js"
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@suhui/components/ui/form/index.jsx"
import { Input } from "@suhui/components/ui/input/index.js"
import { SegmentGroup, SegmentItem } from "@suhui/components/ui/segment/index.js"
import { FeedViewType } from "@suhui/constants"
import { normalizeXSourceInput } from "@suhui/shared/x"
import { useMutation } from "@tanstack/react-query"
import type { ChangeEvent } from "react"
import { useCallback } from "react"
import { useForm } from "react-hook-form"
import { useTranslation } from "react-i18next"
import { z } from "zod"

import { useModalStack } from "~/components/ui/modal/stacked/hooks"
import { ipcServices } from "~/lib/client"
import { toastFetchError } from "~/lib/error-parser"
import { parseRsshubLocalError } from "~/lib/rsshub-local-error"

import { FeedForm } from "../discover/FeedForm"
import { ExternalRsshubConfigModal } from "../rsshub/external-config-modal"
import { ensureRsshubRuntimeReady } from "./rsshub-precheck"
import { getSimpleDiscoverModes, shouldShowDiscoverJumpHint } from "./simple-discover-options"

const formSchema = z.object({
  keyword: z.string().min(1),
  type: z.enum(["rss", "rsshub"]),
})

const typeConfig = {
  rss: {
    label: "discover.rss_url",
    placeholder: "https://example.com/feed.xml、@handle、https://x.com/handle 或 x://...",
    hint: "支持 RSS/Atom 订阅地址、网页地址，或直接粘贴 X 博主（@handle、https://x.com/<handle>）与 x://... 源。",
    prefix: null as readonly string[] | null,
    default: "",
  },
  rsshub: {
    label: "discover.rss_hub_route",
    placeholder: "rsshub://github/issue/follow/follow",
    hint: "输入 rsshub:// 路由地址（需在设置中配置外部 RSSHub 实例）。",
    prefix: ["rsshub://"] as readonly string[],
    default: "rsshub://",
  },
} as const

export function SimpleDiscoverModal({ dismiss }: { dismiss: () => void }) {
  const { t } = useTranslation()
  const { present } = useModalStack()
  const discoverModes = getSimpleDiscoverModes()

  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      keyword: "",
      type: "rss",
    },
  })

  const watchedType = form.watch("type")
  const currentConfig = typeConfig[watchedType]

  const openFeedForm = (rawInput: string) => {
    const trimmed = rawInput.trim()
    const parsedX = normalizeXSourceInput(trimmed)
    const feedUrl = parsedX ? parsedX.url : trimmed
    present({
      title: t("feed_form.add_feed"),
      content: ({ dismiss: dismissFeedForm }) => (
        <FeedForm
          url={feedUrl}
          defaultValues={parsedX ? { view: FeedViewType.SocialMedia.toString() } : undefined}
          onSuccess={() => {
            dismissFeedForm()
            dismiss()
          }}
        />
      ),
    })
  }

  const openExternalRsshubModal = async (feedUrl: string) => {
    const settingIpc = ipcServices?.setting as
      | {
          getRsshubCustomUrl?: () => Promise<string>
          setRsshubCustomUrl?: (url: string) => Promise<void> | void
        }
      | undefined
    if (!settingIpc?.setRsshubCustomUrl) {
      throw new Error("RSSHUB_EXTERNAL_UNCONFIGURED: 未配置外部 RSSHub 实例")
    }
    const currentUrl = (await settingIpc.getRsshubCustomUrl?.()) ?? ""
    present({
      title: "配置外部 RSSHub",
      content: ({ dismiss: dismissModal }) => (
        <ExternalRsshubConfigModal
          initialUrl={currentUrl}
          onCancel={dismissModal}
          onSave={async (url) => {
            await settingIpc.setRsshubCustomUrl?.(url)
            dismissModal()
            openFeedForm(feedUrl)
          }}
          onUsePublic={async () => {
            await settingIpc.setRsshubCustomUrl?.("https://rsshub.app")
            dismissModal()
            openFeedForm(feedUrl)
          }}
        />
      ),
    })
  }

  const mutation = useMutation({
    mutationFn: async ({ keyword, type }: { keyword: string; type: string }) => {
      if (type === "rsshub") {
        try {
          const settingIpc = ipcServices?.setting as
            | {
                getRsshubCustomUrl?: () => Promise<string>
              }
            | undefined
          await ensureRsshubRuntimeReady({
            getCustomUrl: async () => settingIpc?.getRsshubCustomUrl?.(),
          })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          if (parseRsshubLocalError(reason) === "external_unconfigured") {
            await openExternalRsshubModal(keyword)
            return []
          }
          throw error
        }
      }
      openFeedForm(keyword)
      return []
    },
    onError: (error) => {
      toastFetchError(error as Error)
    },
  })

  const handleKeywordChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const trimmedKeyword = event.target.value.trimStart()
      const { prefix } = currentConfig

      if (!prefix) {
        if (trimmedKeyword.startsWith("https://https://")) {
          form.setValue("keyword", trimmedKeyword.slice("https://".length), {
            shouldValidate: true,
          })
          return
        }
        if (trimmedKeyword.startsWith("http://http://")) {
          form.setValue("keyword", trimmedKeyword.slice("http://".length), {
            shouldValidate: true,
          })
          return
        }
        form.setValue("keyword", trimmedKeyword, { shouldValidate: true })
        return
      }

      const isValidPrefix = prefix.find((p) => trimmedKeyword.startsWith(p))
      if (!isValidPrefix) {
        form.setValue("keyword", prefix[0]!)
        return
      }

      if (trimmedKeyword.startsWith(`${isValidPrefix}${isValidPrefix}`)) {
        form.setValue("keyword", trimmedKeyword.slice(isValidPrefix.length))
        return
      }

      form.setValue("keyword", trimmedKeyword)
    },
    [form, currentConfig],
  )

  const handleTypeChange = useCallback(
    (value: string) => {
      form.setValue("type", value as any)
      const newConfig = typeConfig[value as keyof typeof typeConfig]
      if (newConfig.default) {
        form.setValue("keyword", newConfig.default)
      } else {
        form.setValue("keyword", "")
      }
    },
    [form],
  )

  function onSubmit(values: z.infer<typeof formSchema>) {
    mutation.mutate(values)
  }

  return (
    <div className="flex min-h-[400px] w-[600px] flex-col">
      <div className="mb-6">
        <p className="text-sm text-text-secondary">
          {t("discover.find_feeds_description", "Find and add new feeds to your collection")}
        </p>
      </div>

      <Form {...form}>
        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
          {/* Type Selector */}
          <FormField
            control={form.control}
            name="type"
            render={({ field }) => (
              <FormItem className="relative">
                <FormControl>
                  <SegmentGroup value={field.value} onValueChanged={handleTypeChange}>
                    {discoverModes.map((mode) => (
                      <SegmentItem
                        key={mode}
                        value={mode}
                        label={mode === "rss" ? t("words.rss") : t("words.rsshub")}
                      />
                    ))}
                  </SegmentGroup>
                </FormControl>
                {shouldShowDiscoverJumpHint() ? (
                  <div className="absolute bottom-0 right-0 flex flex-col flex-wrap items-end gap-1 text-sm text-text-secondary" />
                ) : null}
              </FormItem>
            )}
          />

          {/* Input Field */}
          <FormField
            control={form.control}
            name="keyword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{t(currentConfig.label)}</FormLabel>
                <FormControl>
                  <Input
                    placeholder={currentConfig.placeholder}
                    {...field}
                    onChange={handleKeywordChange}
                  />
                </FormControl>
                <p className="text-xs text-text-tertiary">{currentConfig.hint}</p>
                <FormMessage />
              </FormItem>
            )}
          />

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-3">
            <Button type="button" variant="outline" onClick={dismiss}>
              {t("words.cancel", { ns: "common" })}
            </Button>
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending ? t("words.searching", "Searching...") : t("discover.preview")}
            </Button>
          </div>
        </form>
      </Form>
    </div>
  )
}
