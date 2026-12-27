import { describe, expect, it } from "vitest"

import {
  hasUnmergedArticlePagination,
  isArticleFirstPageUrl,
  isPaginationTokenSequence,
  matchArticleSubpageUrl,
} from "./article-pagination"

describe("matchArticleSubpageUrl", () => {
  it("matches WordPress pretty permalink numeric sub-pages, /page/N paths, http->https, and www/apex", () => {
    const base = "http://misskon.com/vol-123-spring-gallery/?utm_source=rss&utm_medium=feed"
    expect(matchArticleSubpageUrl(base, "https://misskon.com/vol-123-spring-gallery/2/")).toBe(2)
    expect(matchArticleSubpageUrl(base, "https://www.misskon.com/vol-123-spring-gallery/5")).toBe(5)
    expect(matchArticleSubpageUrl(base, "https://misskon.com/vol-123-spring-gallery/page/3/")).toBe(
      3,
    )
  })

  it("matches query-parameter pagination while preserving required article query params", () => {
    expect(
      matchArticleSubpageUrl("https://example.com/?p=456", "https://example.com/?p=456&page=2"),
    ).toBe(2)
    expect(
      matchArticleSubpageUrl("https://example.com/post", "https://example.com/post?paged=4"),
    ).toBe(4)
    expect(
      matchArticleSubpageUrl("https://example.com/?p=456", "https://example.com/?p=999&page=2"),
    ).toBeNull()
  })

  it("matches static .html multi-page suffixes (_2.html, -2.html, /2.html) without merging sibling chapter-2.html", () => {
    const base = "https://news.example.com/2026/12345.html"
    expect(matchArticleSubpageUrl(base, "https://news.example.com/2026/12345_2.html")).toBe(2)
    expect(matchArticleSubpageUrl(base, "https://news.example.com/2026/12345-3.html")).toBe(3)
    expect(
      matchArticleSubpageUrl(
        "https://news.example.com/2026/12345_1.shtml",
        "https://news.example.com/2026/12345_2.shtml",
      ),
    ).toBe(2)
    expect(
      matchArticleSubpageUrl(
        "https://news.example.com/book/chapter-1.html",
        "https://news.example.com/book/chapter-2.html",
      ),
    ).toBeNull()
  })

  it("rejects self-links, hash fragments, sibling posts, root archive /page/2, and comment pages", () => {
    const base = "https://blog.example.me/posts/issue-339/"
    expect(matchArticleSubpageUrl(base, "#fn-2")).toBeNull()
    expect(
      matchArticleSubpageUrl(base, "https://blog.example.me/posts/issue-339/#section-2"),
    ).toBeNull()
    expect(matchArticleSubpageUrl(base, "https://blog.example.me/posts/issue-339/")).toBeNull()
    expect(matchArticleSubpageUrl(base, "https://blog.example.me/posts/issue-340/")).toBeNull()
    expect(matchArticleSubpageUrl(base, "https://blog.example.me/page/2/")).toBeNull()
    expect(
      matchArticleSubpageUrl(
        base,
        "https://blog.example.me/posts/issue-339/comment-page-2/#comments",
      ),
    ).toBeNull()
    expect(
      matchArticleSubpageUrl(base, "https://blog.example.me/posts/issue-339/?cpage=2"),
    ).toBeNull()
    expect(matchArticleSubpageUrl(base, "https://other.example.me/posts/issue-339/2/")).toBeNull()
  })

  it("recognizes explicit Page 1 links via isArticleFirstPageUrl", () => {
    const base = "http://misskon.com/vol-123/"
    expect(isArticleFirstPageUrl(base, "https://www.misskon.com/vol-123/")).toBe(true)
    expect(isArticleFirstPageUrl(base, "https://misskon.com/vol-123/?page=1")).toBe(true)
    expect(isArticleFirstPageUrl(base, "https://misskon.com/vol-123/#fn-1")).toBe(false)
    expect(isArticleFirstPageUrl(base, "https://misskon.com/vol-123/2/")).toBe(false)
  })
})

describe("hasUnmergedArticlePagination", () => {
  it("detects TieLabs / MissKON style 'Pages: 1 2 3 4 5' and 40-page gallery bars", () => {
    const html = `
      <div id="readability-page-1" class="page">
        <div class="entry">
          <p><img src="https://kul.misskon.com/01.webp" alt="01"></p>
          <div class="page-link">
            Pages: 1
            <a href="https://misskon.com/vol-123/2/"><span>2</span></a>
            <a href="https://misskon.com/vol-123/3/"><span>3</span></a>
            <a href="https://misskon.com/vol-123/4/"><span>4</span></a>
            <a href="https://misskon.com/vol-123/5/"><span>5</span></a>
          </div>
        </div>
      </div>
    `
    expect(hasUnmergedArticlePagination(html, "http://misskon.com/vol-123/")).toBe(true)
    expect(hasUnmergedArticlePagination(html)).toBe(true)

    const links40 = Array.from(
      { length: 39 },
      (_, i) => `<a href="https://misskon.com/vol-123/${i + 2}/">${i + 2}</a>`,
    ).join(" ")
    expect(
      hasUnmergedArticlePagination(
        `<div class="page-link">Pages: 1 ${links40}</div>`,
        "https://misskon.com/vol-123/",
      ),
    ).toBe(true)
  })

  it("detects 'Page 1 of N', heading-wrapped bars, Chinese pagination, Next-page bars, and unwrapped inline bars", () => {
    const page1Of3 = `<div class="pagination">Page 1 of 3 <span>1</span> <a href="https://site.test/post/2/">2</a> <a href="https://site.test/post/3/">3</a></div>`
    expect(hasUnmergedArticlePagination(page1Of3, "https://site.test/post/")).toBe(true)

    const headingWrapped = `<h4>Pages: 1 <a href="https://site.test/post/2/">2</a></h4>`
    expect(hasUnmergedArticlePagination(headingWrapped, "https://site.test/post/")).toBe(true)

    const zhBar = `<div class="fenye">分页：<span>1</span> <a href="https://site.test/a_2.html">2</a> <a href="https://site.test/a_2.html">下一页</a></div>`
    expect(hasUnmergedArticlePagination(zhBar, "https://site.test/a.html")).toBe(true)

    const nextOnly = `<div class="page-links"><a href="https://site.test/post/2/">Next page &raquo;</a></div>`
    expect(hasUnmergedArticlePagination(nextOnly, "https://site.test/post/")).toBe(true)

    const unwrappedInline = `<div class="entry"><p><img src="https://site.test/1.jpg"></p><br>Pages: 1 <a href="https://site.test/post/2/">2</a> <a href="https://site.test/post/3/">3</a></div>`
    expect(
      hasUnmergedArticlePagination(unwrappedInline, "https://site.test/post/?utm_source=rss"),
    ).toBe(true)
  })

  it("does not falsely match prose sentences, footnotes, TOC anchors, or sibling posts", () => {
    const prose = `<p>Read <a href="https://site.test/post/2/">part 2</a> of this guide for benchmarks.</p>`
    expect(hasUnmergedArticlePagination(prose, "https://site.test/post/")).toBe(false)

    const footnotes = `<p><a href="#fn-1">1</a> <a href="https://site.test/post/#fn-2">2</a> <a href="#fn-3">3</a></p>`
    expect(hasUnmergedArticlePagination(footnotes, "https://site.test/post/")).toBe(false)

    const siblingPosts = `<div><a href="https://site.test/posts/338/">Previous Post</a> <a href="https://site.test/posts/340/">Next Post</a></div>`
    expect(hasUnmergedArticlePagination(siblingPosts, "https://site.test/posts/339/")).toBe(false)

    expect(isPaginationTokenSequence("Page 1 of 3 1 2 3").valid).toBe(true)
    expect(isPaginationTokenSequence("Read part 2 now").valid).toBe(false)
  })
})
