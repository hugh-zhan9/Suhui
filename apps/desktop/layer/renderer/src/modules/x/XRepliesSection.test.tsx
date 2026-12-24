// @vitest-environment happy-dom

import type { XReplyItem } from "@suhui/store/runtime"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { XRepliesSection } from "./XRepliesSection"

const getCachedRepliesSpy = vi.fn()
const fetchEntryRepliesSpy = vi.fn()
const translateTextSpy = vi.fn()
const copyToClipboardSpy = vi.fn()
const toastErrorSpy = vi.fn()
const htmlRenderSpy = vi.fn()
const mediaRenderSpy = vi.fn()

vi.mock("@suhui/shared/constants", () => ({ IN_ELECTRON: true }))

vi.mock("~/atoms/settings/general", () => ({
  useActionLanguage: () => "zh-CN",
}))

vi.mock("@suhui/store/runtime", () => ({
  runtimeClient: {
    x: {
      getCachedReplies: (...args: unknown[]) => getCachedRepliesSpy(...args),
      fetchEntryReplies: (...args: unknown[]) => fetchEntryRepliesSpy(...args),
    },
  },
}))

vi.mock("@suhui/store/translation/store", () => ({
  translationSyncService: {
    translateText: (...args: unknown[]) => translateTextSpy(...args),
  },
}))

vi.mock("~/components/ui/markdown/HTML", () => ({
  HTML: ({ children, className }: { children: string; className?: string }) => {
    htmlRenderSpy(children)
    return (
      <div data-testid="sanitized-html" className={className}>
        {children}
      </div>
    )
  },
}))

vi.mock("~/components/ui/media/Media", () => ({
  Media: (props: any) => {
    mediaRenderSpy(props)
    return <div data-testid="reply-media" data-src={props.src} />
  },
}))

vi.mock("~/components/ui/datetime", () => ({
  RelativeTime: ({ date }: { date: number }) => <time data-testid="relative-time">{date}</time>,
}))

vi.mock("~/lib/clipboard", () => ({
  copyToClipboard: (...args: unknown[]) => copyToClipboardSpy(...args),
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorSpy(...args),
  },
}))

const sampleReply: XReplyItem = {
  id: "1900000001",
  entryId: "entry-x-1",
  parentId: "1800000001",
  authorName: "Alice Dev",
  authorHandle: "alicedev",
  authorAvatar: "https://pbs.twimg.com/avatar.jpg",
  contentHtml: "<p>Great breakdown of <b>transformer</b> attention!</p>",
  media: [
    {
      url: "https://pbs.twimg.com/media/reply1.jpg",
      type: "photo",
      preview_image_url: "https://pbs.twimg.com/media/reply1-thumb.jpg",
    },
  ],
  publishedAt: 1_730_000_000_000,
  likeCount: 128,
  replyCount: 7,
  fetchedAt: 1_730_000_100_000,
}

describe("XRepliesSection", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    copyToClipboardSpy.mockImplementation(async () => {})
    translateTextSpy.mockResolvedValue({ translatedText: "对 Transformer 注意力的精彩拆解！" })
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    vi.clearAllMocks()
  })

  const findButton = (label: string) =>
    Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes(label),
    ) as HTMLButtonElement | undefined

  it("loads cached replies on mount and fetches on-demand replies when clicking expand/refresh", async () => {
    getCachedRepliesSpy.mockResolvedValueOnce([])
    fetchEntryRepliesSpy.mockResolvedValueOnce([sampleReply])

    await act(async () => root.render(<XRepliesSection entryId="entry-x-1" />))

    expect(getCachedRepliesSpy).toHaveBeenCalledWith("entry-x-1")
    expect(findButton("展开热门回复")).toBeDefined()

    await act(async () => {
      findButton("展开热门回复")!.click()
    })

    expect(fetchEntryRepliesSpy).toHaveBeenCalledWith("entry-x-1", { forceRefresh: false })
    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(1)
    expect(container.textContent).toContain("Alice Dev")
    expect(container.textContent).toContain("@alicedev")
    expect(container.textContent).toContain("128")
    expect(container.textContent).toContain("7")
    expect(htmlRenderSpy).toHaveBeenCalledWith(sampleReply.contentHtml)
    expect(mediaRenderSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        src: "https://pbs.twimg.com/media/reply1.jpg",
        type: "photo",
      }),
    )

    // After loading, button switches to "刷新回复" with forceRefresh: true
    fetchEntryRepliesSpy.mockResolvedValueOnce([sampleReply])
    await act(async () => {
      findButton("刷新回复")!.click()
    })
    expect(fetchEntryRepliesSpy).toHaveBeenLastCalledWith("entry-x-1", { forceRefresh: true })
  })

  it("renders cached replies immediately, copies plain text, and supports inline translation toggle", async () => {
    getCachedRepliesSpy.mockResolvedValueOnce([sampleReply])

    await act(async () => root.render(<XRepliesSection entryId="entry-x-1" />))

    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(1)
    expect(findButton("刷新回复")).toBeDefined()

    // Copy plain text
    await act(async () => {
      findButton("复制")!.click()
    })
    expect(copyToClipboardSpy).toHaveBeenCalledWith("Great breakdown of transformer attention!")

    // Inline translation
    await act(async () => {
      findButton("翻译")!.click()
    })
    expect(translateTextSpy).toHaveBeenCalledWith({
      text: "Great breakdown of transformer attention!",
      language: "zh-CN",
    })
    expect(container.querySelector('[data-testid="x-reply-translation"]')?.textContent).toBe(
      "对 Transformer 注意力的精彩拆解！",
    )

    // Toggle hide & show without re-requesting translation
    await act(async () => {
      findButton("隐藏译文")!.click()
    })
    expect(container.querySelector('[data-testid="x-reply-translation"]')).toBeNull()

    await act(async () => {
      findButton("翻译")!.click()
    })
    expect(translateTextSpy).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-testid="x-reply-translation"]')?.textContent).toBe(
      "对 Transformer 注意力的精彩拆解！",
    )
  })

  it("collapses and re-expands loaded replies without refetching, and expands on refresh or entry switch", async () => {
    getCachedRepliesSpy.mockResolvedValueOnce([sampleReply]).mockResolvedValueOnce([sampleReply])

    await act(async () => root.render(<XRepliesSection entryId="entry-x-1" />))

    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(1)
    expect(findButton("收起")).toBeDefined()

    // Collapse hides reply cards while keeping the header and count visible
    await act(async () => {
      findButton("收起")!.click()
    })
    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(0)
    expect(container.textContent).toContain("1 条")
    expect(findButton("展开")).toBeDefined()

    // Re-expand shows cached replies immediately without a network call
    await act(async () => {
      findButton("展开")!.click()
    })
    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(1)
    expect(fetchEntryRepliesSpy).not.toHaveBeenCalled()

    // Collapse again, then click 刷新回复 -> expands and forces refresh
    await act(async () => {
      findButton("收起")!.click()
    })
    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(0)

    fetchEntryRepliesSpy.mockResolvedValueOnce([sampleReply])
    await act(async () => {
      findButton("刷新回复")!.click()
    })
    expect(fetchEntryRepliesSpy).toHaveBeenCalledWith("entry-x-1", { forceRefresh: true })
    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(1)

    // Collapse then switch entry -> resets collapsed state
    await act(async () => {
      findButton("收起")!.click()
    })
    await act(async () => root.render(<XRepliesSection entryId="entry-x-2" />))
    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(1)
  })

  it("shows copyable error toast on failure and ignores stale responses after switching entries", async () => {
    let resolveStale!: (items: XReplyItem[]) => void
    getCachedRepliesSpy.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    fetchEntryRepliesSpy
      .mockReturnValueOnce(
        new Promise<XReplyItem[]>((resolve) => {
          resolveStale = resolve
        }),
      )
      .mockRejectedValueOnce(new Error("X_AUTH_EXPIRED: 登录态已失效"))

    await act(async () => root.render(<XRepliesSection entryId="entry-old" />))
    await act(async () => {
      findButton("展开热门回复")!.click()
    })

    // Switch entry before old request resolves
    await act(async () => root.render(<XRepliesSection entryId="entry-new" />))
    await act(async () => {
      resolveStale([sampleReply])
    })
    expect(container.querySelectorAll('[data-testid="x-reply-card"]')).toHaveLength(0)

    // Fail on new entry
    await act(async () => {
      findButton("展开热门回复")!.click()
    })
    expect(toastErrorSpy).toHaveBeenCalledWith("加载热门回复失败", {
      description: "X_AUTH_EXPIRED: 登录态已失效",
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("X_AUTH_EXPIRED")
  })

  it("shows floating 查词 button when text is selected inside a reply and forwards extracted sentence + inline translation", async () => {
    getCachedRepliesSpy.mockResolvedValueOnce([sampleReply])
    const onLookupVocab = vi.fn()

    await act(async () =>
      root.render(<XRepliesSection entryId="entry-x-1" onLookupVocab={onLookupVocab} />),
    )

    // Enable inline translation first so lookup captures translated text too
    await act(async () => {
      findButton("翻译")!.click()
    })

    const replyBody = container.querySelector('[data-testid="x-reply-body"]') as HTMLDivElement
    const htmlDiv = replyBody.querySelector('[data-testid="sanitized-html"]') as HTMLDivElement
    const textNode = htmlDiv.firstChild as Text
    expect(textNode).not.toBeNull()

    const start = textNode.data.indexOf("transformer")
    const range = document.createRange()
    range.setStart(textNode, start)
    range.setEnd(textNode, start + "transformer".length)
    range.getBoundingClientRect = () =>
      ({
        top: 120,
        right: 220,
        bottom: 140,
        left: 120,
        width: 100,
        height: 20,
        x: 120,
        y: 120,
        toJSON: () => ({}),
      }) as DOMRect

    const originalGetSelection = window.getSelection
    window.getSelection = () =>
      ({
        isCollapsed: false,
        rangeCount: 1,
        getRangeAt: () => range,
        toString: () => "transformer",
      }) as unknown as Selection

    try {
      await act(async () => {
        replyBody.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
      })

      const lookupBtn = container.querySelector(
        '[data-testid="x-reply-vocab-lookup-btn"]',
      ) as HTMLButtonElement | null
      expect(lookupBtn).not.toBeNull()
      expect(lookupBtn?.textContent).toContain("查词")

      await act(async () => {
        lookupBtn!.click()
      })

      expect(onLookupVocab).toHaveBeenCalledWith(
        expect.objectContaining({
          selection: expect.objectContaining({
            selectedText: "transformer",
          }),
          sentence: expect.stringContaining("transformer"),
          translation: "对 Transformer 注意力的精彩拆解！",
        }),
      )
      expect(container.querySelector('[data-testid="x-reply-vocab-lookup-btn"]')).toBeNull()
    } finally {
      window.getSelection = originalGetSelection
    }
  })
})
