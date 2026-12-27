import { parseHTML } from "linkedom/worker"
import { describe, expect, it } from "vitest"

import {
  computePageContentSignature,
  discoverArticlePagination,
  isArticleFirstPageUrl,
  isPaginationTokenSequence,
  matchArticleSubpageUrl,
  stripArticlePaginationFromHtml,
  stripDuplicateSubpageTitleHeading,
} from "./pagination"

describe("pagination URL matching", () => {
  it("matches query, path, and static HTML sub-pages while preserving real query params", () => {
    expect(
      matchArticleSubpageUrl(
        "https://misskon.com/vol-123/?utm_source=rss&fbclid=abc",
        "https://misskon.com/vol-123/2/#top",
      ),
    ).toBe(2)
    expect(matchArticleSubpageUrl("https://misskon.com/vol-123/", "/vol-123/page/4/")).toBe(4)

    expect(
      matchArticleSubpageUrl(
        "https://example.com/?p=456&utm_medium=feed",
        "https://example.com/?p=456&page=2",
      ),
    ).toBe(2)
    expect(
      matchArticleSubpageUrl("https://example.com/?p=456", "https://example.com/?p=999&page=2"),
    ).toBeNull()
    expect(
      matchArticleSubpageUrl("https://example.com/post", "https://example.com/post?pagenum=7"),
    ).toBe(7)

    expect(
      matchArticleSubpageUrl(
        "https://news.example.com/2026/article_1.html",
        "https://news.example.com/2026/article_3.html",
      ),
    ).toBe(3)
    expect(
      matchArticleSubpageUrl(
        "https://news.example.com/2026/article.shtml",
        "https://news.example.com/2026/article-2.shtml",
      ),
    ).toBe(2)
    expect(
      matchArticleSubpageUrl(
        "https://news.example.com/2026/article.htm",
        "https://news.example.com/2026/article/2.htm",
      ),
    ).toBe(2)
  })

  it("rejects self-links, hashes, cross-origin, root /page/N, and comment pagination", () => {
    const base = "https://blog.example.me/posts/issue-339/"
    expect(matchArticleSubpageUrl(base, "#fn-2")).toBeNull()
    expect(matchArticleSubpageUrl(base, "https://blog.example.me/posts/issue-339/")).toBeNull()
    expect(
      matchArticleSubpageUrl(base, "https://blog.example.me/posts/issue-339/comment-page-2/"),
    ).toBeNull()
    expect(
      matchArticleSubpageUrl(base, "https://blog.example.me/posts/issue-339/comments/"),
    ).toBeNull()
    expect(
      matchArticleSubpageUrl(base, "https://blog.example.me/posts/issue-339/?cpage=2"),
    ).toBeNull()
    expect(matchArticleSubpageUrl(base, "https://blog.example.me/page/2/")).toBeNull()
    expect(matchArticleSubpageUrl(base, "https://other.example.me/posts/issue-339/2/")).toBeNull()

    expect(isArticleFirstPageUrl(base, "https://blog.example.me/posts/issue-339/")).toBe(true)
    expect(isArticleFirstPageUrl(base, "https://blog.example.me/posts/issue-339/?page=1")).toBe(
      true,
    )
    expect(isArticleFirstPageUrl(base, "https://blog.example.me/posts/issue-339/#fn-1")).toBe(false)
    expect(isArticleFirstPageUrl(base, "https://blog.example.me/posts/issue-339/2/")).toBe(false)
  })

  it("validates pagination token sequences including 'Page 1 of N'", () => {
    expect(isPaginationTokenSequence("Pages: 1 2 3 4 5").valid).toBe(true)
    expect(isPaginationTokenSequence("Page 1 of 3 1 2 3").valid).toBe(true)
    expect(isPaginationTokenSequence("第 1 / 5 页 1 2 … 5 下一页").valid).toBe(true)
    expect(isPaginationTokenSequence("Read part 2 now").valid).toBe(false)
    expect(
      matchArticleSubpageUrl(
        "https://news.example.com/book/chapter-1.html",
        "https://news.example.com/book/chapter-2.html",
      ),
    ).toBeNull()
  })
})

describe("discoverArticlePagination & stripArticlePaginationFromHtml", () => {
  it("discovers pagination only inside article containers and cleans credentials/hashes", () => {
    const html = `<!doctype html>
<html>
  <body>
    <header>
      <div class="page-links">Pages: 1 <a href="https://user:pass@site.test/post/99/">99</a></div>
    </header>
    <article>
      <div class="entry">
        <p>Body paragraph</p>
        <div class="page-link">
          Pages: <span>1</span><a href="https://user:pass@site.test/post/2/#img"><span>2</span></a><a href="https://site.test/post/3/"><span>3</span></a>
        </div>
      </div>
    </article>
    <footer>
      <div class="page-links">Pages: 1 <a href="https://site.test/post/88/">88</a></div>
    </footer>
  </body>
</html>`
    const { document } = parseHTML(html)
    const found = discoverArticlePagination(document, "https://site.test/post/")
    expect(Array.from(found.entries())).toEqual([
      [2, "https://site.test/post/2/"],
      [3, "https://site.test/post/3/"],
    ])
  })

  it("discovers and strips unwrapped inline <br> pagination runs and preceding orphan <br>", () => {
    const fragment = `<div class="entry"><p><img src="https://site.test/1.jpg"></p><br>Pages: 1 <a href="https://site.test/post/2/">2</a> <a href="https://site.test/post/3/">3</a></div>`
    const { document } = parseHTML(`<!doctype html><html><body>${fragment}</body></html>`)
    const found = discoverArticlePagination(document, "https://site.test/post/")
    expect(Array.from(found.entries())).toEqual([
      [2, "https://site.test/post/2/"],
      [3, "https://site.test/post/3/"],
    ])

    const stripped = stripArticlePaginationFromHtml(fragment, "https://site.test/post/")
    expect(stripped.strippedBarHtml).toContain("Pages: 1")
    expect(stripped.html).toBe(
      '<div class="entry"><p><img src="https://site.test/1.jpg"></p></div>',
    )
  })

  it("strips compact pagination bars and cleans empty wrappers while leaving non-paginated HTML intact", () => {
    const plain = `<div id="readability-page-1" class="page"><p>Just <a href="https://site.test/post/2/">part 2</a> inline.</p></div>`
    expect(stripArticlePaginationFromHtml(plain, "https://site.test/post/")).toEqual({
      html: plain,
      strippedBarHtml: null,
    })

    const withWrapper = `<div id="readability-page-1" class="page"><p>Body</p><div><p class="post-nav-links">Pages: 1 <a href="https://site.test/post/2/">2</a></p></div></div>`
    const stripped = stripArticlePaginationFromHtml(withWrapper, "https://site.test/post/")
    expect(stripped.strippedBarHtml).toContain("post-nav-links")
    expect(stripped.html).toBe('<div id="readability-page-1" class="page"><p>Body</p></div>')
  })
})

describe("stripDuplicateSubpageTitleHeading & computePageContentSignature", () => {
  it("strips matching duplicate h1/h2 title headings with optional page suffixes while keeping section headings", () => {
    const h1Exact = `<div id="readability-page-1" class="page"><h1>Deep Dive</h1><p>Page 2 text.</p></div>`
    expect(stripDuplicateSubpageTitleHeading(h1Exact, "Deep Dive")).toBe(
      '<div id="readability-page-1" class="page"><p>Page 2 text.</p></div>',
    )

    const h2Suffix = `<div class="entry"><h2>Deep Dive - Page 2</h2><p>Body</p></div>`
    expect(stripDuplicateSubpageTitleHeading(h2Suffix, "Deep Dive")).toBe(
      '<div class="entry"><p>Body</p></div>',
    )

    const h2Parens = `<h2>Deep Dive (3)</h2><p>Body</p>`
    expect(stripDuplicateSubpageTitleHeading(h2Parens, "Deep Dive")).toBe("<p>Body</p>")

    const h2Zh = `<h2>深度解析 第 2 页</h2><p>正文</p>`
    expect(stripDuplicateSubpageTitleHeading(h2Zh, "深度解析")).toBe("<p>正文</p>")

    const sectionHeading = `<div id="readability-page-1" class="page"><h2>Benchmarks</h2><p>Numbers</p></div>`
    expect(stripDuplicateSubpageTitleHeading(sectionHeading, "Deep Dive")).toBe(sectionHeading)
  })

  it("computes deterministic signatures for prose and pure-image gallery fragments", () => {
    const galleryA = `<p><img src="https://cdn.test/1.webp"></p><picture><source srcset="https://cdn.test/1@2x.webp 2x"></picture>`
    const galleryB = `<figure>  <img src="https://cdn.test/1.webp" alt="a">  </figure><source srcset="https://cdn.test/1@2x.webp 2x">`
    const galleryC = `<p><img src="https://cdn.test/2.webp"></p>`

    expect(computePageContentSignature(galleryA)).toBe(computePageContentSignature(galleryB))
    expect(computePageContentSignature(galleryA)).not.toBe(computePageContentSignature(galleryC))
  })
})
