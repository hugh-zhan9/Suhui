import type { DiscoveryItem } from "@follow-app/client-sdk"
import { zodResolver } from "@hookform/resolvers/zod"
import { Button, MotionButtonBase } from "@suhui/components/ui/button/index.js"
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@suhui/components/ui/form/index.jsx"
import { Input } from "@suhui/components/ui/input/index.js"
import { FeedViewType } from "@suhui/constants"
import { normalizeXSourceInput } from "@suhui/shared/x"
import { cn } from "@suhui/utils/utils"
import { useMutation } from "@tanstack/react-query"
import { produce } from "immer"
import type { ChangeEvent, CompositionEvent } from "react"
import { startTransition, useCallback, useEffect, useMemo, useRef } from "react"
import { useForm } from "react-hook-form"
import { useTranslation } from "react-i18next"
import { useSearchParams } from "react-router"
import { z } from "zod"

import { useModalStack } from "~/components/ui/modal/stacked/hooks"
import { useRequireLogin } from "~/hooks/common/useRequireLogin"
import { ipcServices } from "~/lib/client"
import { toastFetchError } from "~/lib/error-parser"
import { parseRsshubLocalError } from "~/lib/rsshub-local-error"

import { ExternalRsshubConfigModal } from "../rsshub/external-config-modal"
import { ensureRsshubRuntimeReady } from "../subscription-column/rsshub-precheck"
import {
  getDiscoverSearchData,
  setDiscoverSearchData,
  useDiscoverSearchData,
} from "./atoms/discover"
import { DiscoverFeedCard } from "./DiscoverFeedCard"
import { DiscoverImport } from "./DiscoverImport"
import { DiscoverTransform } from "./DiscoverTransform"
import { FeedForm } from "./FeedForm"

// Auto-detect input type
export function detectInputType(value: string): "rss" | "rsshub" | "x" | "search" {
  const trimmed = value.trim()
  if (trimmed.startsWith("rsshub://")) {
    return "rsshub"
  }
  if (normalizeXSourceInput(trimmed) !== null) {
    return "x"
  }
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return "rss"
  }
  return "search"
}

const searchSchema = z.object({
  keyword: z.string().min(1),
})

const rssSchema = z.object({
  keyword: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://") || value.startsWith("http://"), {
      message: "RSS URL must start with http:// or https://",
    }),
})

const rsshubSchema = z.object({
  keyword: z.string().url().startsWith("rsshub://"),
})

type SearchFormData = z.infer<typeof searchSchema>

// Compact Tool Link Component
interface ToolLinkProps {
  icon: string
  label: string
  onClick: () => void
}

function ToolLink({ icon, label, onClick }: ToolLinkProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors",
        "text-text-secondary hover:bg-fill-secondary hover:text-text",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1",
      )}
    >
      <i className={cn(icon, "size-3.5 shrink-0")} />
      <span>{label}</span>
    </button>
  )
}

export function UnifiedDiscoverForm() {
  const [searchParams, setSearchParams] = useSearchParams()
  const keywordFromSearch = searchParams.get("keyword") || ""
  const { t } = useTranslation()
  const { ensureLogin } = useRequireLogin()
  const { present, dismissAll } = useModalStack()

  // Auto-detect input type based on current value
  const form = useForm<SearchFormData>({
    resolver: zodResolver(searchSchema),
    defaultValues: {
      keyword: keywordFromSearch || "",
    },
    mode: "all",
  })

  const { watch, trigger } = form
  const keyword = watch("keyword")
  const atomKey = useRef(keywordFromSearch || keyword || "")

  const detectedType = useMemo(() => {
    const active = keyword || keywordFromSearch
    if (active) {
      return detectInputType(active)
    }
    return "search"
  }, [keyword, keywordFromSearch])

  // Validate default value from search params
  useEffect(() => {
    if (!keywordFromSearch) {
      return
    }
    trigger("keyword")
  }, [trigger, keywordFromSearch])

  const discoverSearchData = useDiscoverSearchData()?.[atomKey.current] || []

  const mutation = useMutation({
    mutationFn: async ({ keyword }: { keyword: string }) => {
      const inputType = detectInputType(keyword)

      // For X sources (@handle, https://x.com/<handle>, x://...), normalize and open FeedForm in SocialMedia view
      if (inputType === "x") {
        const parsedX = normalizeXSourceInput(keyword)
        if (!parsedX) {
          throw new Error("无效的 X 内容源地址")
        }
        present({
          title: t("feed_form.add_feed"),
          content: () => (
            <FeedForm
              url={parsedX.url}
              onSuccess={dismissAll}
              defaultValues={{ view: FeedViewType.SocialMedia.toString() }}
            />
          ),
        })
        return []
      }

      // For RSS/RSSHub, validate and show feed form modal directly
      if (inputType === "rss") {
        const validated = rssSchema.safeParse({ keyword })
        if (!validated.success) {
          throw new Error("Invalid RSS URL")
        }
        present({
          title: t("feed_form.add_feed"),
          content: () => (
            <FeedForm
              url={keyword}
              onSuccess={dismissAll}
              defaultValues={{ view: FeedViewType.Articles.toString() }}
            />
          ),
        })
        return []
      }

      if (inputType === "rsshub") {
        const validated = rsshubSchema.safeParse({ keyword })
        if (!validated.success) {
          throw new Error("Invalid RSSHub route")
        }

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
            const settingIpc = ipcServices?.setting as
              | {
                  getRsshubCustomUrl?: () => Promise<string>
                  setRsshubCustomUrl?: (url: string) => Promise<void> | void
                }
              | undefined
            if (settingIpc?.setRsshubCustomUrl) {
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
                      present({
                        title: t("feed_form.add_feed"),
                        content: () => (
                          <FeedForm
                            url={keyword}
                            onSuccess={dismissAll}
                            defaultValues={{ view: FeedViewType.Articles.toString() }}
                          />
                        ),
                      })
                    }}
                    onUsePublic={async () => {
                      await settingIpc.setRsshubCustomUrl?.("https://rsshub.app")
                      dismissModal()
                      present({
                        title: t("feed_form.add_feed"),
                        content: () => (
                          <FeedForm
                            url={keyword}
                            onSuccess={dismissAll}
                            defaultValues={{ view: FeedViewType.Articles.toString() }}
                          />
                        ),
                      })
                    }}
                  />
                ),
              })
              return []
            }
          }
          throw error
        }

        present({
          title: t("feed_form.add_feed"),
          content: () => (
            <FeedForm
              url={keyword}
              onSuccess={dismissAll}
              defaultValues={{ view: FeedViewType.Articles.toString() }}
            />
          ),
        })
        return []
      }

      // 本地版没有全网搜索索引：能处理的是「网页/订阅源地址」、X 源（@handle / x.com / x://...）与 rsshub:// 路由。
      // 给地址时上面的分支已经走本地发现＋抓取，这里只需说清楚要输入什么。
      throw new Error(
        "本地版没有全网搜索索引。请直接粘贴网页/订阅源地址（http/https）、X 博主（@handle / https://x.com/<handle> / x://...）或 rsshub:// 路由。",
      )
    },
    onError: (error) => {
      toastFetchError(error as Error)
    },
  })

  const handleKeywordChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const { value } = event.currentTarget
      // During composition, update raw value without validation
      if ((event.nativeEvent as InputEvent)?.isComposing) {
        form.setValue("keyword", value, { shouldValidate: false })
        return
      }

      startTransition(() => {
        form.setValue("keyword", value, { shouldValidate: true })
        setSearchParams(
          (prev) => {
            const newParams = new URLSearchParams(prev)
            if (value.trim()) {
              newParams.set("keyword", value.trim())
            } else {
              newParams.delete("keyword")
            }
            return newParams
          },
          {
            replace: true,
          },
        )
      })
    },
    [form, setSearchParams],
  )

  const handleCompositionEnd = useCallback(
    (event: CompositionEvent<HTMLInputElement>) => {
      const { value } = event.currentTarget
      form.setValue("keyword", value, { shouldValidate: true })
      setSearchParams(
        (prev) => {
          const newParams = new URLSearchParams(prev)
          if (value.trim()) {
            newParams.set("keyword", value.trim())
          } else {
            newParams.delete("keyword")
          }
          return newParams
        },
        {
          replace: true,
        },
      )
    },
    [form, setSearchParams],
  )

  const handleSuccess = useCallback(
    (item: DiscoveryItem) => {
      const currentData = getDiscoverSearchData()
      if (!currentData) return
      setDiscoverSearchData(
        produce(currentData, (draft) => {
          const sub = (draft[atomKey.current] || []).find((i) => {
            if (item.feed) {
              return i.feed?.id === item.feed.id
            }
            if (item.list) {
              return i.list?.id === item.list.id
            }
            return false
          })
          if (!sub) return
          sub.subscriptionCount = -~(sub.subscriptionCount as number)
        }),
      )
    },
    [atomKey],
  )

  const handleUnSubscribed = useCallback(
    (item: DiscoveryItem) => {
      const currentData = getDiscoverSearchData()
      if (!currentData) return
      setDiscoverSearchData(
        produce(currentData, (draft) => {
          const sub = (draft[atomKey.current] || []).find(
            (i) => i.feed?.id === item.feed?.id || i.list?.id === item.list?.id,
          )
          if (!sub) return
          sub.subscriptionCount = Number.isNaN(sub.subscriptionCount)
            ? 0
            : (sub.subscriptionCount as number) - 1
        }),
      )
    },
    [atomKey],
  )

  function onSubmit(values: SearchFormData) {
    if (!ensureLogin()) {
      return
    }
    atomKey.current = values.keyword
    mutation.mutate({ keyword: values.keyword })
  }

  return (
    <>
      <Form {...form}>
        <form
          onSubmit={form.handleSubmit(onSubmit)}
          className="w-full max-w-2xl"
          data-testid="discover-form"
        >
          <div className="p-6">
            <FormField
              control={form.control}
              name="keyword"
              render={({ field }) => (
                <FormItem className="mb-4">
                  <FormLabel className="mb-2 text-headline font-bold text-text">
                    {t("discover.any_url_or_keyword")}
                  </FormLabel>
                  <FormControl>
                    <Input
                      autoFocus
                      {...field}
                      value={field.value || ""}
                      onChange={handleKeywordChange}
                      onCompositionEnd={handleCompositionEnd}
                      placeholder="粘贴网页/订阅源地址、@handle、https://x.com/<handle>、x://... 或 rsshub:// 路由"
                      className="h-12 text-base"
                    />
                  </FormControl>
                  <FormMessage />
                  <div className="mt-2 flex flex-wrap gap-2 text-xs text-text-tertiary">
                    <span>
                      💡 支持 RSS/Atom、网页地址、X 博主（@handle / https://x.com/&lt;handle&gt; /
                      x://...）与 rsshub:// 路由
                    </span>
                    {detectedType === "x" && (
                      <>
                        <span>•</span>
                        <span className="inline-flex items-center gap-1 rounded-full border border-accent px-2 py-px text-accent">
                          <i className="i-mgc-social-x-cute-re" />
                          <span>X 内容源（将归入社交媒体视图）</span>
                        </span>
                      </>
                    )}
                    {detectedType === "rsshub" && (
                      <>
                        <span>•</span>
                        <a
                          href="https://docs.rsshub.app/"
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-full border border-accent px-2 py-px text-accent hover:bg-accent/10"
                        >
                          <i className="i-mgc-book-6-cute-re" />
                          <span>RSSHub Docs</span>
                        </a>
                      </>
                    )}
                  </div>
                </FormItem>
              )}
            />
            <div className="center flex flex-col gap-3" data-testid="discover-form-actions">
              <Button
                disabled={!form.formState.isValid}
                type="submit"
                isLoading={mutation.isPending}
              >
                {detectedType === "search" ? t("words.search") : t("discover.preview")}
              </Button>

              {/* Compact Tools */}
              <div className="mt-5 flex items-center justify-center gap-3 text-xs">
                <ToolLink
                  icon="i-mgc-file-upload-cute-re"
                  label={t("discover.tools.import")}
                  onClick={() => {
                    present({
                      title: t("discover.tools.import"),
                      content: () => <DiscoverImport />,
                      modalClassName: "max-w-2xl w-full",
                    })
                  }}
                />
                <ToolLink
                  icon="i-mgc-web-cute-re"
                  label={t("discover.tools.transform")}
                  onClick={() => {
                    present({
                      title: t("discover.tools.transform"),
                      content: () => <DiscoverTransform />,
                      modalClassName: "max-w-2xl w-full",
                    })
                  }}
                />
              </div>
            </div>
          </div>
        </form>
      </Form>

      <div className="mt-8 w-full max-w-2xl">
        {(mutation.isSuccess || !!discoverSearchData?.length) && (
          <div className="mb-4 flex items-center gap-2 text-sm text-text-secondary">
            {t("discover.search.results", { count: discoverSearchData?.length || 0 })}

            {discoverSearchData && discoverSearchData.length > 0 && (
              <MotionButtonBase
                className="flex cursor-button items-center justify-between gap-2 hover:text-accent"
                type="button"
                onClick={() => {
                  setDiscoverSearchData({})
                  mutation.reset()
                }}
              >
                <i className="i-mgc-close-cute-re" />
              </MotionButtonBase>
            )}
          </div>
        )}
        <div className="space-y-4 text-sm">
          {discoverSearchData?.map((item) => (
            <DiscoverFeedCard
              key={item.feed?.id || item.list?.id}
              item={item}
              onSuccess={handleSuccess}
              onUnSubscribed={handleUnSubscribed}
              className="last:border-b-0"
            />
          ))}
        </div>
      </div>
    </>
  )
}
