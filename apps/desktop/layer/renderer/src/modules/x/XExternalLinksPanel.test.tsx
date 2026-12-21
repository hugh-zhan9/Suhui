// @vitest-environment happy-dom

import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { __resetExternalLinkCacheForTest, XExternalLinksPanel } from "./XExternalLinksPanel"

const readabilitySpy = vi.fn()

vi.mock("@suhui/shared/constants", () => ({
  IN_ELECTRON: true,
}))

vi.mock("~/lib/client", () => ({
  ipcServices: {
    reader: {
      readability: (...args: unknown[]) => readabilitySpy(...args),
    },
  },
}))

vi.mock("~/components/common/ShadowDOM", () => ({
  ShadowDOM: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="shadow-dom-mock">{children}</div>
  ),
}))

vi.mock("~/components/ui/markdown/HTML", () => ({
  HTML: ({ children }: { children: string }) => (
    <div data-testid="html-mock" dangerouslySetInnerHTML={{ __html: children }} />
  ),
}))

describe("XExternalLinksPanel", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    __resetExternalLinkCacheForTest()
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    vi.clearAllMocks()
  })

  it("renders nothing when tweet only contains X links, media files, or private URLs", async () => {
    const html = `<article class="x-tweet"><div class="x-tweet-body"><p>
      <a href="https://x.com/i/article/2134">x.com/i/article/2134</a>
      <a href="https://t.co/abc123">t.co/abc123</a>
      <a href="https://pbs.twimg.com/media/photo.jpg">photo</a>
      <a href="https://example.com/archive.zip">zip</a>
      <a href="http://127.0.0.1:8080/internal">local</a>
      <a href="http://192.168.1.10/admin">lan</a>
    </p></div></article>`

    await act(async () => root.render(<XExternalLinksPanel entryId="e-none" content={html} />))
    expect(container.querySelector('[data-testid="x-external-links-panel"]')).toBeNull()
    expect(readabilitySpy).not.toHaveBeenCalled()
  })

  it("fetches readability only on demand (without entryId), caches on toggle, and supports error retry", async () => {
    const html = `<article class="x-tweet"><div class="x-tweet-body"><p>
      Great paper: <a href="https://arxiv.org/abs/2612.28623">arxiv.org/abs/2612…</a>
      and repo <a href="https://github.com/org/repo">org/repo</a>
    </p></div></article>`

    await act(async () => root.render(<XExternalLinksPanel entryId="e-links" content={html} />))

    const cards = container.querySelectorAll('[data-testid="x-external-link-card"]')
    expect(cards).toHaveLength(2)
    expect(readabilitySpy).not.toHaveBeenCalled()

    readabilitySpy.mockResolvedValueOnce({
      title: "Geometry of Forgetting",
      siteName: "arXiv",
      byline: "Jane Doe",
      content: "<p>Full extracted paper summary.</p>",
    })

    const firstToggle = cards[0]!.querySelector(
      '[data-testid="x-external-link-toggle"]',
    ) as HTMLButtonElement
    await act(async () => {
      firstToggle.click()
    })

    expect(readabilitySpy).toHaveBeenCalledTimes(1)
    expect(readabilitySpy).toHaveBeenCalledWith({ url: "https://arxiv.org/abs/2612.28623" })
    expect(container.textContent).toContain("Geometry of Forgetting")
    expect(container.textContent).toContain("Full extracted paper summary.")

    // Collapse then re-expand should reuse cache without re-fetching
    await act(async () => {
      firstToggle.click()
    })
    expect(cards[0]!.querySelector('[data-testid="x-external-link-reader"]')).toBeNull()

    await act(async () => {
      firstToggle.click()
    })
    expect(readabilitySpy).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain("Full extracted paper summary.")

    // Error state on second link + retry recovery
    readabilitySpy.mockRejectedValueOnce(new Error("READABILITY_FAILED phase=request reason=503"))
    const secondToggle = cards[1]!.querySelector(
      '[data-testid="x-external-link-toggle"]',
    ) as HTMLButtonElement
    await act(async () => {
      secondToggle.click()
    })
    expect(cards[1]!.querySelector('[data-testid="x-external-link-error"]')).not.toBeNull()

    readabilitySpy.mockResolvedValueOnce({
      title: "Repo README",
      content: "<p>Recovered README body.</p>",
    })
    const retryBtn = cards[1]!.querySelector(
      '[data-testid="x-external-link-retry"]',
    ) as HTMLButtonElement
    await act(async () => {
      retryBtn.click()
    })
    expect(readabilitySpy).toHaveBeenCalledTimes(3)
    expect(cards[1]!.textContent).toContain("Recovered README body.")
  })
})
