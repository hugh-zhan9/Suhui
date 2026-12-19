import { ScrollElementContext } from "@suhui/components/ui/scroll-area/ctx.js"
import * as scrollerUtils from "@suhui/utils/scroller"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { parseHtml } from "~/lib/parse-html"

import { MarkdownRenderContainerRefContext } from "../context"

describe("MarkdownLink in-page anchors", () => {
  let root: Root | null = null
  let host: HTMLElement | null = null

  beforeAll(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(async () => {
    await act(async () => {
      root?.unmount()
    })
    host?.remove()
    root = null
    host = null
    vi.restoreAllMocks()
  })

  it("scrolls to footnotes and back-links rendered inside a shadow root", async () => {
    const scrollSpy = vi.spyOn(scrollerUtils, "springScrollToElement").mockReturnValue({} as any)

    const scroller = document.createElement("div")
    host = document.createElement("div")
    document.body.append(host)
    const shadow = host.attachShadow({ mode: "open" })
    const article = document.createElement("article")
    shadow.append(article)

    const html =
      '<p>Body<a id="fnref1" href="#fn1">1</a></p><ol><li id="fn1">Note <a href="#fnref1">back</a></li></ol>'

    root = createRoot(article)
    await act(async () => {
      root?.render(
        <ScrollElementContext value={scroller}>
          <MarkdownRenderContainerRefContext value={article}>
            {parseHtml(html).toContent()}
          </MarkdownRenderContainerRefContext>
        </ScrollElementContext>,
      )
    })

    const refLink = article.querySelector<HTMLAnchorElement>('a[href="#fn1"]')
    const noteItem = article.querySelector<HTMLLIElement>("li")
    const backLink = article.querySelector<HTMLAnchorElement>('a[href="#fnref1"]')

    expect(refLink).not.toBeNull()
    expect(refLink?.getAttribute("target")).toBeNull()
    expect(refLink?.id).toBe("user-content-fnref1")
    expect(noteItem?.id).toBe("user-content-fn1")
    expect(backLink).not.toBeNull()

    const forwardClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    await act(async () => {
      refLink!.dispatchEvent(forwardClick)
    })
    expect(forwardClick.defaultPrevented).toBe(true)
    expect(scrollSpy).toHaveBeenCalledWith(noteItem, -100, scroller)

    scrollSpy.mockClear()
    const backClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    await act(async () => {
      backLink!.dispatchEvent(backClick)
    })
    expect(backClick.defaultPrevented).toBe(true)
    expect(scrollSpy).toHaveBeenCalledWith(refLink, -100, scroller)
  })
})
