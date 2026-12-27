import { afterEach, describe, expect, it, vi } from "vitest"

import { parseHTML } from "linkedom/worker"
import { readability, readabilityFromHtml } from "./index"
import { discoverArticlePagination, MAX_ARTICLE_PAGES } from "./pagination"

const SVG_PLACEHOLDER =
  "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%201%201'%3E%3C/svg%3E"
const GIF_PLACEHOLDER =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
const PNG_PLACEHOLDER =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="

const longProse =
  "This is a regular prose article paragraph with plenty of readable content for Mozilla Readability to score cleanly. ".repeat(
    10,
  )

describe("readability lazy image promotion", () => {
  it("promotes data-src, data-lazy-src, data-original, data-actualsrc, and data-url in priority order", () => {
    const html = `<!doctype html>
<html>
  <head><title>Lazy Image Priority</title></head>
  <body>
    <article>
      <p>${longProse}</p>
      <img id="p1" decoding="async" class="aligncenter lazy" src="${SVG_PLACEHOLDER}" data-src="https://kul.misskon.com/uploads/from-data-src.webp" data-lazy-src="https://kul.misskon.com/uploads/ignored.webp" alt="one">
      <img id="p2" src="${GIF_PLACEHOLDER}" data-lazy-src="//cdn.example.com/uploads/from-lazy-src.webp" data-original="/ignored.webp" alt="two">
      <img id="p3" src="https://example.com/wp-content/themes/x/blank.gif" data-original="/uploads/from-original.jpg" data-actualsrc="/ignored2.jpg" alt="three">
      <img id="p4" src="" data-actualsrc="images/from-actualsrc.png" data-url="/ignored3.png" alt="four">
      <img id="p5" src="about:blank" data-url="https://cdn.example.com/from-data-url.webp" alt="five">
      <img id="p6" src="${PNG_PLACEHOLDER}" data-src="https://example.com/1x1.trans.gif" data-original="https://cdn.example.com/skip-spacer-to-original.webp" alt="six">
      <img id="real" src="https://cdn.example.com/already-real.webp" data-src="https://cdn.example.com/should-not-override.webp" alt="real">
    </article>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://example.com/posts/gallery/", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""

    expect(content).toContain('src="https://kul.misskon.com/uploads/from-data-src.webp"')
    expect(content).toContain('src="https://cdn.example.com/uploads/from-lazy-src.webp"')
    expect(content).toContain('src="https://example.com/uploads/from-original.jpg"')
    expect(content).toContain('src="https://example.com/posts/gallery/images/from-actualsrc.png"')
    expect(content).toContain('src="https://cdn.example.com/from-data-url.webp"')
    expect(content).toContain('src="https://cdn.example.com/skip-spacer-to-original.webp"')
    expect(content).toContain('src="https://cdn.example.com/already-real.webp"')
    expect(content).not.toContain("should-not-override.webp")
    expect(content).not.toContain(SVG_PLACEHOLDER)
    expect(content).not.toContain(GIF_PLACEHOLDER)
  })

  it("promotes data-srcset and data-lazy-srcset when srcset is absent and resolves relative URLs", () => {
    const html = `<!doctype html>
<html>
  <head><title>Lazy Srcset</title></head>
  <body>
    <article>
      <p>${longProse}</p>
      <img src="${SVG_PLACEHOLDER}" data-src="/uploads/main.webp" data-srcset="/uploads/main-400.webp 400w, //cdn.example.com/cdn-cgi/image/w=800,q=85/main.webp 800w" alt="srcset-1">
      <img src="${GIF_PLACEHOLDER}" data-lazy-srcset="photos/p-1x.jpg 1x, photos/p-2x.jpg 2x" alt="srcset-2">
      <img src="${SVG_PLACEHOLDER}" data-srcset="//cdn.example.com/cdn-cgi/image/w=800,q=85/comma.webp 800w, //cdn.example.com/cdn-cgi/image/w=1200,q=85/comma.webp 1200w" alt="srcset-comma">
      <picture>
        <source srcset="${SVG_PLACEHOLDER} 1x" type="image/webp">
        <source srcset="javascript:alert(1) 1x" type="image/avif">
        <img src="${SVG_PLACEHOLDER}" srcset="${SVG_PLACEHOLDER} 1x" data-src="/uploads/fallback-img.webp" alt="picture-placeholder-source">
      </picture>
    </article>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://example.com/blog/entry/", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""

    expect(content).toContain(
      'srcset="https://example.com/uploads/main-400.webp 400w, https://cdn.example.com/cdn-cgi/image/w=800,q=85/main.webp 800w"',
    )
    expect(content).toContain(
      'srcset="https://example.com/blog/entry/photos/p-1x.jpg 1x, https://example.com/blog/entry/photos/p-2x.jpg 2x"',
    )
    // When only data-lazy-srcset exists and src is a placeholder, src also promotes to the first safe URL.
    expect(content).toContain('src="https://example.com/blog/entry/photos/p-1x.jpg"')
    // Comma-containing CDN URLs in data-srcset must not be truncated when promoted to src.
    expect(content).toContain('src="https://cdn.example.com/cdn-cgi/image/w=800,q=85/comma.webp"')
    // Placeholder or unsafe srcset on <picture><source> and <img> must be cleared when unreplaceable.
    expect(content).toContain('src="https://example.com/uploads/fallback-img.webp"')
    expect(content).not.toContain(SVG_PLACEHOLDER)
    expect(content).not.toMatch(/javascript:/i)
  })

  it("blocks javascript:, vbscript:, obfuscated schemes, and data:text/html in lazy attributes and HTML", () => {
    const html = `<!doctype html>
<html>
  <head><title>XSS Guard</title></head>
  <body>
    <article>
      <p>${longProse}</p>
      <img src="${SVG_PLACEHOLDER}" data-src="javascript:alert(1)" onerror="alert(2)" alt="xss1">
      <img src="${SVG_PLACEHOLDER}" data-src="  JaVa\tScRiPt:alert(3)" alt="xss2">
      <img src="${SVG_PLACEHOLDER}" data-lazy-src="vbscript:msgbox(1)" alt="xss3">
      <img src="${SVG_PLACEHOLDER}" data-original="data:text/html,&lt;script&gt;alert(4)&lt;/script&gt;" alt="xss4">
      <img src="${SVG_PLACEHOLDER}" data-srcset="javascript:alert(5) 1x, https://cdn.example.com/safe.webp 2x" alt="xss5">
      <a href="javascript:alert(6)">click</a>
      <script>window.__pwned = true</script>
    </article>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://example.com/security/", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""

    expect(content).not.toMatch(/javascript:/i)
    expect(content).not.toMatch(/vbscript:/i)
    expect(content).not.toMatch(/data:text\/html/i)
    expect(content).not.toMatch(/onerror/i)
    expect(content).not.toMatch(/<script/i)
    expect(content).toContain("https://cdn.example.com/safe.webp")
  })
})

describe("readability image-heavy article recovery and footer guard", () => {
  it("recovers all lazy images from a MissKON-style photo gallery instead of falling back to footer-widgets-box", () => {
    const galleryImages = Array.from({ length: 12 }, (_, index) => {
      const n = String(index + 1).padStart(2, "0")
      return `<p><a href="https://kul.misskon.com/uploads/2026/05/${n}.webp"><img decoding="async" class="aligncenter lazy" src="${SVG_PLACEHOLDER}" data-src="https://kul.misskon.com/uploads/2026/05/${n}.webp" alt="Photo ${n}" width="1200" height="1800" onerror="alert(${index})"></a></p>`
    }).join("\n")

    const html = `<!doctype html>
<html lang="en" dir="ltr">
  <head>
    <title>[Vol.123] Spring Gallery - MissKON</title>
    <meta property="og:site_name" content="MissKON">
    <meta property="article:published_time" content="2026-05-10T08:00:00Z">
    <meta property="article:modified_time" content="2026-05-11T09:30:00Z">
  </head>
  <body class="post-template-default single single-post right-sidebar">
    <header>
      <nav id="main-nav"><a href="/">Home</a><a href="/tags">Tags</a></nav>
    </header>
    <div id="main-content" class="container has-sidebar">
      <div class="content">
        <article id="the-post" class="post-listing post-12345">
          <div class="post-inner">
            <h1 class="name post-title entry-title"><span>[Vol.123] Spring Gallery</span></h1>
            <div class="entry">
              <div class="e3lan e3lan-post"><a href="https://ads.example/banner">Sponsored Banner</a></div>
              <div class="ad-slot"><span>Sponsored ad text</span></div>
              <script>alert("xss-inside-gallery")</script>
              <style>.entry { display: none; }</style>
              ${galleryImages}
              <div class="share-post"><a href="https://share.example/x">Share on X</a></div>
            </div>
          </div>
        </article>
        <section id="related_posts" class="related-posts">
          <article><img src="https://kul.misskon.com/uploads/related-1.webp"><img src="https://kul.misskon.com/uploads/related-2.webp"></article>
        </section>
        <div id="comments" class="comments-area"><p>User comment here</p></div>
      </div>
      <aside id="sidebar" class="sidebar-primary">
        <div class="widget">
          <img src="https://kul.misskon.com/uploads/sidebar-1.webp">
          <img src="https://kul.misskon.com/uploads/sidebar-2.webp">
        </div>
      </aside>
    </div>
    <footer id="theme-footer">
      <div id="footer-second" class="footer-widgets-box">
        <p>We only use one domain name, MissKON.com. Please bookmark our official site and beware of fake clones. All images are collected from the internet for sharing and appreciation only. Contact us if any content infringes your copyright and we will remove it promptly.</p>
      </div>
    </footer>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://misskon.com", html)
    expect(parsed).not.toBeNull()

    const content = parsed?.content ?? ""
    for (let i = 1; i <= 12; i++) {
      const n = String(i).padStart(2, "0")
      expect(content).toContain(`https://kul.misskon.com/uploads/2026/05/${n}.webp`)
    }

    // Footer, ads, share box, sidebar, related posts, comments, scripts, styles, and handlers must be absent.
    expect(content).not.toContain("We only use one domain name")
    expect(parsed?.excerpt).not.toContain("We only use one domain name")
    expect(content).not.toContain("ads.example")
    expect(content).not.toContain("Sponsored ad text")
    expect(content).not.toContain("Share on X")
    expect(content).not.toContain("related-1.webp")
    expect(content).not.toContain("sidebar-1.webp")
    expect(content).not.toContain("User comment here")
    expect(content).not.toMatch(/<script|<style|onerror/i)
    expect(content).not.toContain(SVG_PLACEHOLDER)

    // Metadata and article dates are preserved.
    expect(parsed?.title).toContain("[Vol.123] Spring Gallery")
    expect(parsed?.siteName).toBe("MissKON")
    expect(parsed?.lang).toBe("en")
    expect(parsed?.dir).toBe("ltr")
    expect(parsed?.pagePublishedAt).toBe(Date.parse("2026-05-10T08:00:00Z"))
    expect(parsed?.pageModifiedAt).toBe(Date.parse("2026-05-11T09:30:00Z"))
    expect(parsed?.publishedTime).toBe("2026-05-10T08:00:00Z")
  })

  it("recovers pure-image article containers even when Mozilla Readability returns null", () => {
    const html = `<!doctype html>
<html>
  <head><title>Pure Photo Set</title></head>
  <body>
    <article>
      <div class="entry-content">
        <figure><img src="${SVG_PLACEHOLDER}" data-src="/img/01.webp" alt="01"></figure>
        <figure><img src="${SVG_PLACEHOLDER}" data-src="/img/02.webp" alt="02"></figure>
        <figure><img src="${SVG_PLACEHOLDER}" data-src="/img/03.webp" alt="03"></figure>
      </div>
    </article>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://photos.example.com", html)
    expect(parsed).not.toBeNull()
    expect(parsed?.title).toBe("Pure Photo Set")
    expect(parsed?.content).toContain("https://photos.example.com/img/01.webp")
    expect(parsed?.content).toContain("https://photos.example.com/img/02.webp")
    expect(parsed?.content).toContain("https://photos.example.com/img/03.webp")
  })

  it("recovers image-rich .post-content when Readability drops images and only returns a short snippet", () => {
    const html = `<!doctype html>
<html>
  <head><title>Photo Essay</title></head>
  <body>
    <div class="intro-note"><p>Filed under photography archive. Click any thumbnail to view the full album online.</p></div>
    <main>
      <div class="post-content">
        <div class="upload-gallery">
          <img src="${SVG_PLACEHOLDER}" data-original="https://cdn.example.com/essay-1.jpg" alt="1">
          <img src="${SVG_PLACEHOLDER}" data-original="https://cdn.example.com/essay-2.jpg" alt="2">
          <img src="${SVG_PLACEHOLDER}" data-original="https://cdn.example.com/essay-3.jpg" alt="3">
        </div>
      </div>
    </main>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://blog.example.com", html)
    expect(parsed).not.toBeNull()
    // Ensure `upload-gallery` was not falsely stripped by `ad-` matching!
    expect(parsed?.content).toContain("https://cdn.example.com/essay-1.jpg")
    expect(parsed?.content).toContain("https://cdn.example.com/essay-2.jpg")
    expect(parsed?.content).toContain("https://cdn.example.com/essay-3.jpg")
  })

  it("refuses to return footer-only boilerplate when no article exists (with or without id/footer tag)", () => {
    const withFooterTag = `<!doctype html>
<html>
  <head><title>Empty Page</title></head>
  <body>
    <footer id="theme-footer">
      <div id="footer-second" class="footer-widgets-box">
        <p>We only use one domain name, Example.com. All rights reserved. Contact us for DMCA takedowns or inquiries.</p>
      </div>
    </footer>
  </body>
</html>`
    expect(readabilityFromHtml("https://example.com", withFooterTag)).toBeNull()

    const unwrappedFooterBox = `<!doctype html>
<html>
  <head><title>Footer Box Only</title></head>
  <body>
    <div class="footer-widgets-box">
      <p>We only use one domain name, Example.com. All rights reserved. Contact us for DMCA takedowns or inquiries.</p>
    </div>
  </body>
</html>`
    expect(readabilityFromHtml("https://example.com", unwrappedFooterBox)).toBeNull()
  })

  it("recovers a short prose article when Readability falls back to a longer footer widget", () => {
    const html = `<!doctype html>
<html>
  <head><title>Short Announcement</title></head>
  <body>
    <article>
      <p>Release 2.0 is live today with faster indexing and offline search support.</p>
    </article>
    <div class="footer-widgets-box">
      <p>We only use one domain name, Example.com. Please bookmark our official domain and beware of fake mirrors. All posts and media are archived for reading only. Contact our compliance team if you have any copyright notice or legal question.</p>
    </div>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://example.com", html)
    expect(parsed).not.toBeNull()
    expect(parsed?.content).toContain("Release 2.0 is live today")
    expect(parsed?.content).not.toContain("We only use one domain name")
  })

  it("preserves allowed video embeds and strips XSS inside recovered photo-gallery containers", () => {
    const html = `<!doctype html>
<html>
  <head><title>Mixed Gallery & Video</title></head>
  <body>
    <div id="main-content">
      <article class="post-listing">
        <div class="entry">
          <picture>
            <source data-srcset="/uploads/01.avif 1x, /uploads/01@2x.avif 2x" type="image/avif">
            <img src="${SVG_PLACEHOLDER}" data-src="/uploads/01.webp" alt="01">
          </picture>
          <p><img src="${SVG_PLACEHOLDER}" data-src="/uploads/02.webp" alt="02"></p>
          <a href="javascript:alert(99)">bad link</a>
          <iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" allowfullscreen></iframe>
          <iframe src="https://evil.example/?x=//player.bilibili.com/player.html"></iframe>
        </div>
      </article>
    </div>
    <div id="site-footer">
      <div id="footer-second" class="footer-widgets-box">
        <p>We only use one domain name, MissKON.com. Please bookmark our official site and beware of fake clones. Contact us if any content infringes your copyright and we will remove it promptly.</p>
      </div>
    </div>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://misskon.com", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""
    expect(content).toContain(
      "https://misskon.com/uploads/01.avif 1x, https://misskon.com/uploads/01@2x.avif 2x",
    )
    expect(content).toContain("https://misskon.com/uploads/01.webp")
    expect(content).toContain("https://misskon.com/uploads/02.webp")
    expect(content).toContain("https://www.youtube.com/embed/dQw4w9WgXcQ")
    expect(content).not.toContain("evil.example")
    expect(content).not.toMatch(/javascript:/i)
    expect(content).not.toContain("We only use one domain name")
  })

  it("does not strip layout wrapper ancestors with ad-* classes such as ad-free", () => {
    const html = `<!doctype html>
<html>
  <head><title>Ad-Free Gallery</title></head>
  <body>
    <div class="ad-free">
      <article>
        <div class="ad-slot"><span>Remove this inline ad</span></div>
        <figure><img src="${SVG_PLACEHOLDER}" data-src="/photos/01.webp" alt="1"></figure>
        <figure><img src="${SVG_PLACEHOLDER}" data-src="/photos/02.webp" alt="2"></figure>
      </article>
    </div>
    <footer id="theme-footer">
      <div id="footer-second" class="footer-widgets-box">
        <p>We only use one domain name, Example.com. Please bookmark our official site and beware of fake clones. Contact us if any content infringes your copyright.</p>
      </div>
    </footer>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://gallery.example.com", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""
    expect(content).toContain("https://gallery.example.com/photos/01.webp")
    expect(content).toContain("https://gallery.example.com/photos/02.webp")
    expect(content).not.toContain("Remove this inline ad")
    expect(content).not.toContain("We only use one domain name")
  })

  it("does not treat tracking pixels or unpromoted placeholders as real gallery images", () => {
    const html = `<!doctype html>
<html>
  <head><title>Short Note</title></head>
  <body>
    <article>
      <p>A concise 120-character developer note with no real gallery photos, just a tiny tracker pixel below.</p>
      <img src="https://tracker.example.com/hit.png" width="1" height="1">
      <img src="${SVG_PLACEHOLDER}">
    </article>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://dev.example.com", html)
    expect(parsed).not.toBeNull()
    expect(parsed?.content).toContain("concise 120-character developer note")
  })
})

describe("readability existing behavior preservation", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("keeps normal prose articles and code language classes unchanged", () => {
    const html = `<!doctype html>
<html>
  <head><title>Engineering Deep Dive</title></head>
  <body>
    <article>
      <h1>Engineering Deep Dive</h1>
      <p>${longProse}</p>
      <pre><code class="language-ts">export const answer = 42</code></pre>
    </article>
    <footer><p>Copyright 2026 Example Corp.</p></footer>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://eng.example.com", html)
    expect(parsed).not.toBeNull()
    expect(parsed?.title).toBe("Engineering Deep Dive")
    expect(parsed?.content).toContain('class="language-ts"')
    expect(parsed?.content).toContain("export const answer = 42")
    expect(parsed?.content).not.toContain("Copyright 2026")
  })

  it("preserves YouTube, Vimeo, and Bilibili video embeds while stripping unauthorized iframes", () => {
    const html = `<!doctype html>
<html>
  <head><title>Video Walkthrough</title></head>
  <body>
    <article>
      <p>${longProse}</p>
      <iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" allowfullscreen loading="lazy"></iframe>
      <iframe src="https://player.vimeo.com/video/123456789"></iframe>
      <iframe src="//player.bilibili.com/player.html?bvid=BV1xx411c7mD"></iframe>
      <iframe src="https://evil.example/?x=//player.bilibili.com/player.html"></iframe>
    </article>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://videos.example.com", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""

    expect(content).toContain("https://www.youtube.com/embed/dQw4w9WgXcQ")
    expect(content).toContain("https://player.vimeo.com/video/123456789")
    expect(content).toContain("//player.bilibili.com/player.html?bvid=BV1xx411c7mD")
    expect(content).not.toContain("evil.example")
  })

  it("resolves path-relative lazy images via readability(url) without leaking credentials", async () => {
    const html = `<!doctype html>
<html>
  <head><title>Gallery</title></head>
  <body>
    <article>
      <div class="entry">
        <img src="${SVG_PLACEHOLDER}" data-src="img/01.webp" alt="1">
        <img src="${SVG_PLACEHOLDER}" data-src="img/02.webp" alt="2">
      </div>
    </article>
  </body>
</html>`
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(html)))

    const parsed = await readability(
      "https://user:secret@gallery.example.com/albums/2026/?token=private",
    )
    expect(parsed).not.toBeNull()
    expect(parsed?.content).toContain("https://gallery.example.com/albums/2026/img/01.webp")
    expect(parsed?.content).toContain("https://gallery.example.com/albums/2026/img/02.webp")
    expect(parsed?.content).not.toContain("secret")
    expect(parsed?.content).not.toContain("private")
  })
})

describe("readability short-post chrome stripping and reactions compacting", () => {
  it("strips skip-link, back-button, duplicate date, tag footer, and compacts reactions on short AstroPaper posts", () => {
    const html = `<!doctype html>
<html lang="en">
  <head>
    <title>Be a human, not a claw. | Demo Blog</title>
    <meta property="og:title" content="Be a human, not a claw.">
  </head>
  <body>
    <a id="skip-to-content" href="#main-content" class="absolute -top-full">Skip to content</a>
    <header class="app-layout">
      <a href="/">Demo Blog</a>
      <nav id="nav-menu"><a href="/posts/">Posts</a><span class="sr-only">Search</span></nav>
    </header>
    <div class="app-layout">
      <a id="back-button" href="/"><svg viewBox="0 0 24 24"><path d="m15 6-6 6 6 6" /></svg><span>Go back</span></a>
    </div>
    <main id="main-content" class="app-layout">
      <h1>Be a human, not a claw.</h1>
      <div class="my-2"><time datetime="2026-03-07T10:09:47.000Z">7 Mar, 2026</time></div>
      <div class="post-body">
        <article id="article" class="app-prose">
          <ul>
            <li>Don’t panic.</li>
            <li>Don’t FOMO.</li>
            <li>Spend more time with family and friends, less time with LLMs.</li>
            <li>A bot is just a bot, even a claw bot.</li>
            <li>Enjoy real life; if not, enjoy the moment.</li>
          </ul>
          <h2 id="reactions" class="group">Reactions<a class="heading-link" href="#reactions"><span aria-hidden="true">#</span></a></h2>
          <p>👍 27 · ❤️ 3 · 👀 1</p>
          <div class="not-prose mt-8">
            <a href="https://github.com/example/blog/issues/339#new_comment_field" class="add-comment-btn">Add comment</a>
          </div>
        </article>
      </div>
      <hr class="my-8 border-dashed">
      <div id="post-fab" class="post-fab"><button type="button">Back to top</button></div>
      <div><ul><li><a href="/tags/生活/">生活</a></li></ul></div>
      <hr class="my-8 border-dashed">
      <div><a href="/posts/issue-338/">Previous Post</a><a href="/posts/issue-341/">Next Post</a></div>
    </main>
    <footer><p>Copyright 2026</p></footer>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://blog.example.me/posts/issue-339/", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""

    expect(content).toContain("Don’t panic.")
    expect(content).toContain("Enjoy real life; if not, enjoy the moment.")
    expect(content).toContain(
      '<p data-suhui-article-meta="reactions"><strong>Reactions</strong> 👍 27 · ❤️ 3 · 👀 1</p>',
    )

    expect(content).not.toContain("Skip to content")
    expect(content).not.toContain("Go back")
    expect(content).not.toContain("7 Mar, 2026")
    expect(content).not.toContain("Add comment")
    expect(content).not.toContain("Previous Post")
    expect(content).not.toContain("生活")
    expect(content).not.toContain("<h2")
    expect(content).not.toContain("heading-link")
    expect(content).not.toContain("<hr")
  })

  it("compacts trailing reactions and strips heading anchor links on long posts while preserving regular headings", () => {
    const html = `<!doctype html>
<html>
  <head><title>Long Essay</title></head>
  <body>
    <main>
      <article id="article">
        <h2 id="section-one">Notes<a class="heading-link" href="#section-one"><span aria-hidden="true">#</span></a></h2>
        <p>${longProse}</p>
        <h2 id="reactions" class="group">Reactions<a class="heading-link" href="#reactions">#</a></h2>
        <p>🎉 3 · ❤️ 16</p>
        <div class="post-comment"><p>Reader comment text</p></div>
        <div class="not-prose"><a href="https://github.com/example/issues/1" class="add-comment-btn">Add comment</a></div>
      </article>
    </main>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://blog.example.me/posts/issue-353/", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""

    expect(content).toContain("<h2")
    expect(content).toContain("Notes")
    expect(content).not.toContain('href="https://blog.example.me/posts/issue-353/#section-one"')
    expect(content).toContain(
      '<p data-suhui-article-meta="reactions"><strong>Reactions</strong> 🎉 3 · ❤️ 16</p>',
    )
    expect(content).not.toContain("Add comment")
    expect(content).not.toContain("Reader comment text")
  })

  it("does not compact a regular prose section titled Reactions", () => {
    const html = `<!doctype html>
<html>
  <head><title>Chemistry Basics</title></head>
  <body>
    <article>
      <p>${longProse}</p>
      <h2 id="reactions">Reactions</h2>
      <p>Chemical reactions combine 2 hydrogen atoms with 1 oxygen atom to form water.</p>
    </article>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://science.example.com/water/", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""

    expect(content).toContain("<h2")
    expect(content).toContain("Reactions")
    expect(content).toContain("Chemical reactions combine 2 hydrogen atoms")
    expect(content).not.toContain('data-suhui-article-meta="reactions"')
  })

  it("strips standalone comment CTA links without special classes while keeping inline prose links intact", () => {
    const html = `<!doctype html>
<html>
  <head><title>Comment CTA Guard</title></head>
  <body>
    <article>
      <p>${longProse}</p>
      <p>If you disagree, feel free to <a href="https://example.com/post#comments">leave a comment</a> explaining why.</p>
      <div><a href="https://github.com/example/blog/issues/1#new_comment_field">Add comment</a></div>
      <p><a href="https://example.com/post#respond">Leave a comment</a></p>
      <div><button type="button">发表评论</button></div>
    </article>
  </body>
</html>`

    const parsed = readabilityFromHtml("https://example.com/post/", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""

    // Inline sentence link is preserved
    expect(content).toContain("If you disagree, feel free to")
    expect(content).toContain("leave a comment")
    // Standalone CTA controls are removed
    expect(content).not.toContain("Add comment")
    expect(content).not.toContain("Leave a comment")
    expect(content).not.toContain("发表评论")
  })

  it("handles HTML comments and custom unwrapped tags without throwing linkedom DOMPurify TypeErrors", () => {
    const html = `<!doctype html>
<html>
  <head>
    <!-- meta -->
    <title>Museum Guide</title>
  </head>
  <body>
    <!-- header comment -->
    <article>
      <!-- inline comment -->
      <p>${longProse}</p>
      <custom-callout>Preserved text inside a custom tag that DOMPurify unwraps.</custom-callout>
      <script>window.__bad = 1</script>
    </article>
    <!-- footer comment -->
  </body>
</html>`

    const parsed = readabilityFromHtml("https://blog.example.com/museum/", html)
    expect(parsed).not.toBeNull()
    const content = parsed?.content ?? ""
    expect(content).toContain("Preserved text inside a custom tag")
    expect(content).not.toContain("<!--")
    expect(content).not.toContain("<script")
    expect(content).not.toContain("custom-callout")
  })
})

describe("readability multi-page article pagination", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("merges a 5-page MissKON-style lazy-image photo gallery in exact order and strips all Pages bars", async () => {
    const buildPage = (pageNum: number) => {
      const imgNum = String(pageNum).padStart(2, "0")
      const pageLinks = [1, 2, 3, 4, 5]
        .map((n) =>
          n === pageNum
            ? String(n)
            : `<a href="https://misskon.com/vol-123/${n === 1 ? "" : `${n}/`}"><span class="num">${n}</span></a>`,
        )
        .join(" ")
      return `<!doctype html>
<html>
  <head><title>[Vol.123] Spring Gallery - MissKON</title></head>
  <body>
    <article>
      <div class="entry">
        <p><img class="lazy" src="${SVG_PLACEHOLDER}" data-src="https://kul.misskon.com/2026/${imgNum}a.webp" alt="${imgNum}a"></p>
        <p><img class="lazy" src="${SVG_PLACEHOLDER}" data-src="https://kul.misskon.com/2026/${imgNum}b.webp" alt="${imgNum}b"></p>
        <div class="page-link">Pages: ${pageLinks}</div>
      </div>
    </article>
  </body>
</html>`
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const match = url.match(/\/vol-123\/(?:(\d+)\/)?$/)
      const page = match?.[1] ? Number(match[1]) : 1
      return new Response(buildPage(page), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const result = await readability("https://misskon.com/vol-123/")
    expect(result).not.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(5)

    const content = result?.content ?? ""
    expect(content).not.toContain("Pages:")
    expect(content).not.toContain(SVG_PLACEHOLDER)

    let lastPos = -1
    for (let p = 1; p <= 5; p++) {
      const imgNum = String(p).padStart(2, "0")
      const urlA = `https://kul.misskon.com/2026/${imgNum}a.webp`
      const urlB = `https://kul.misskon.com/2026/${imgNum}b.webp`
      const posA = content.indexOf(urlA)
      const posB = content.indexOf(urlB)
      expect(posA).toBeGreaterThan(lastPos)
      expect(posB).toBeGreaterThan(posA)
      lastPos = posB
    }
  })

  it("merges transitive ellipsis prose pagination in order without duplicate wrapper id or article h1", async () => {
    const pages: Record<number, { links: string; body: string }> = {
      1: {
        links: `Pages: <span>1</span> <a href="https://site.test/deep-dive/2/">2</a> <a href="https://site.test/deep-dive/3/">3</a> … <a href="https://site.test/deep-dive/6/">6</a>`,
        body: `<h2>Introduction</h2><p>Page 1 prose. ${longProse}</p>`,
      },
      2: {
        links: `Pages: <a href="https://site.test/deep-dive/">1</a> <span>2</span> <a href="https://site.test/deep-dive/3/">3</a> … <a href="https://site.test/deep-dive/6/">6</a>`,
        body: `<h1>Deep Dive - Page 2</h1><h2>Architecture</h2><p>Page 2 prose. ${longProse}</p>`,
      },
      3: {
        links: `Pages: <a href="https://site.test/deep-dive/">1</a> <a href="https://site.test/deep-dive/2/">2</a> <span>3</span> <a href="https://site.test/deep-dive/4/">4</a> <a href="https://site.test/deep-dive/5/">5</a> <a href="https://site.test/deep-dive/6/">6</a>`,
        body: `<h2>Deep Dive (3)</h2><h2>Benchmarks</h2><p>Page 3 prose. ${longProse}</p>`,
      },
      4: {
        links: `Pages: <a href="https://site.test/deep-dive/">1</a> … <a href="https://site.test/deep-dive/4/">4</a>`,
        body: `<h1>Deep Dive</h1><p>Page 4 prose. ${longProse}</p>`,
      },
      5: {
        links: `Pages: <a href="https://site.test/deep-dive/">1</a> … <a href="https://site.test/deep-dive/5/">5</a> <a href="https://site.test/deep-dive/6/">6</a>`,
        body: `<p>Page 5 prose. ${longProse}</p>`,
      },
      6: {
        links: `Pages: <a href="https://site.test/deep-dive/">1</a> … <a href="https://site.test/deep-dive/5/">5</a> <span>6</span>`,
        body: `<h2>Conclusion</h2><p>Page 6 prose. ${longProse}</p>`,
      },
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const match = url.match(/\/deep-dive\/(?:(\d+)\/)?$/)
      const pageNum = match?.[1] ? Number(match[1]) : 1
      const entry = pages[pageNum]!
      const html = `<!doctype html>
<html>
  <head><title>Deep Dive</title></head>
  <body>
    <article>
      <h1>Deep Dive</h1>
      ${entry.body}
      <p class="post-nav-links">${entry.links}</p>
    </article>
  </body>
</html>`
      return new Response(html, { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const result = await readability("https://site.test/deep-dive/")
    expect(result).not.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(6)

    const content = result?.content ?? ""
    expect(content.match(/id="readability-page-1"/g)?.length ?? 0).toBeLessThanOrEqual(1)
    expect(content).not.toContain("Pages:")
    expect(content).not.toContain("Deep Dive - Page 2")
    expect(content).not.toContain("Deep Dive (3)")
    expect(content).toContain("<h2>Introduction</h2>")
    expect(content).toContain("<h2>Architecture</h2>")
    expect(content).toContain("<h2>Benchmarks</h2>")
    expect(content).toContain("<h2>Conclusion</h2>")

    let lastPos = -1
    for (let p = 1; p <= 6; p++) {
      const pos = content.indexOf(`Page ${p} prose.`)
      expect(pos).toBeGreaterThan(lastPos)
      lastPos = pos
    }
  })

  it("supports query pagination (?p=123&page=2) and static .html pagination (article_2.html)", async () => {
    const queryPages: Record<string, string> = {
      "https://q.example.com/?p=123": `<!doctype html><html><head><title>Query Post</title></head><body><article><p>Query page 1. ${longProse}</p><div class="page-links">Pages: 1 <a href="/?p=123&page=2">2</a> <a href="/?p=123&page=3">3</a></div></article></body></html>`,
      "https://q.example.com/?p=123&page=2": `<!doctype html><html><head><title>Query Post</title></head><body><article><p>Query page 2. ${longProse}</p><div class="page-links">Pages: <a href="/?p=123">1</a> 2 <a href="/?p=123&page=3">3</a></div></article></body></html>`,
      "https://q.example.com/?p=123&page=3": `<!doctype html><html><head><title>Query Post</title></head><body><article><p>Query page 3. ${longProse}</p></article></body></html>`,
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (input: RequestInfo | URL) =>
          new Response(queryPages[String(input)] ?? "", { status: 200 }),
      ),
    )

    const qResult = await readability("https://q.example.com/?p=123")
    expect(qResult?.content).toContain("Query page 1.")
    expect(qResult?.content).toContain("Query page 2.")
    expect(qResult?.content).toContain("Query page 3.")
    expect(qResult?.content).not.toContain("Pages:")

    const staticPages: Record<string, string> = {
      "https://news.example.com/2026/article.html": `<!doctype html><html><head><title>Static Story</title></head><body><article><p>Static page 1. ${longProse}</p><div class="fenye">分页：1 <a href="article_2.html">2</a></div></article></body></html>`,
      "https://news.example.com/2026/article_2.html": `<!doctype html><html><head><title>Static Story</title></head><body><article><p>Static page 2. ${longProse}</p><div class="fenye">分页：<a href="article.html">1</a> 2</div></article></body></html>`,
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (input: RequestInfo | URL) =>
          new Response(staticPages[String(input)] ?? "", { status: 200 }),
      ),
    )

    const sResult = await readability("https://news.example.com/2026/article.html")
    expect(sResult?.content).toContain("Static page 1.")
    expect(sResult?.content).toContain("Static page 2.")
    expect(sResult?.content).not.toContain("分页")
  })

  it("deduplicates sub-page echo returning identical content to Page 1", async () => {
    const page1Html = `<!doctype html>
<html>
  <head><title>Echo Test</title></head>
  <body>
    <article>
      <h1>Echo Test</h1>
      <p>Unique body paragraph one. ${longProse}</p>
      <div class="page-links">Pages: 1 <a href="https://echo.example.com/post/2/">2</a></div>
    </article>
  </body>
</html>`

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(page1Html, { status: 200 })),
    )

    const result = await readability("https://echo.example.com/post/")
    expect(result).not.toBeNull()
    const matches = result?.content?.match(/Unique body paragraph one\./g) ?? []
    expect(matches).toHaveLength(1)
    expect(result?.content).not.toContain("Pages:")
  })

  it("survives partial HTTP 500 and timeout failures while retaining the pagination bar", async () => {
    const page1 = `<!doctype html><html><head><title>Partial</title></head><body><article><p>Part 1 body. ${longProse}</p><div class="page-links">Pages: 1 <a href="https://partial.example.com/post/2/">2</a> <a href="https://partial.example.com/post/3/">3</a></div></article></body></html>`
    const page2 = `<!doctype html><html><head><title>Partial</title></head><body><article><p>Part 2 body. ${longProse}</p></article></body></html>`

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith("/2/")) return new Response(page2, { status: 200 })
        if (url.endsWith("/3/")) return new Response("Server error", { status: 500 })
        return new Response(page1, { status: 200 })
      }),
    )

    const partial500 = await readability("https://partial.example.com/post/")
    expect(partial500?.content).toContain("Part 1 body.")
    expect(partial500?.content).toContain("Part 2 body.")
    const { document: retainedDoc } = parseHTML(
      `<!doctype html><html><body>${partial500?.content ?? ""}</body></html>`,
    )
    expect(
      discoverArticlePagination(retainedDoc, "https://partial.example.com/post/", {
        scopeToArticleContainers: false,
      }).size,
    ).toBeGreaterThan(0)

    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith("/2/")) return Promise.resolve(new Response(page2, { status: 200 }))
        if (url.endsWith("/3/")) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"))
            })
          })
        }
        return Promise.resolve(new Response(page1, { status: 200 }))
      }),
    )

    const pending = readability("https://partial.example.com/post/")
    await vi.advanceTimersByTimeAsync(7_000)
    const partialTimeout = await pending
    expect(partialTimeout?.content).toContain("Part 1 body.")
    expect(partialTimeout?.content).toContain("Part 2 body.")
    expect(partialTimeout?.content).toContain("Pages: 1")
  })

  it("handles http->https + apex->www redirects, 'Page 1 of N' / heading bars, dead 404 sub-pages, and rejects soft /login redirects", async () => {
    const p1 = `<!doctype html><html><head><title>Redirect Story</title></head><body><article><p>Canonical page 1. ${longProse}</p><h4>Page 1 of 4 <span>1</span> <a href="https://www.canon.test/story/2/">2</a> <a href="https://www.canon.test/story/3/">3</a> <a href="https://www.canon.test/story/4/">4</a></h4></article></body></html>`
    const p2 = `<!doctype html><html><head><title>Redirect Story</title></head><body><article><p>Canonical page 2. ${longProse}</p><h4>Page 2 of 4 <a href="https://www.canon.test/story/">1</a> <span>2</span></h4></article></body></html>`
    const loginHtml = `<!doctype html><html><head><title>Sign In</title></head><body><article><p>Please sign in to your account to continue. ${longProse}</p></article></body></html>`

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith("/2/")) {
          const res = new Response(p2, { status: 200 })
          Object.defineProperty(res, "url", { value: "https://www.canon.test/story/2/" })
          return res
        }
        if (url.endsWith("/3/")) {
          const res = new Response(loginHtml, { status: 200 })
          Object.defineProperty(res, "url", { value: "https://www.canon.test/login" })
          return res
        }
        if (url.endsWith("/4/")) {
          return new Response("Not Found", { status: 404 })
        }
        const res = new Response(p1, { status: 200 })
        Object.defineProperty(res, "url", { value: "https://www.canon.test/story/" })
        return res
      }),
    )

    const result = await readability("http://canon.test/story/")
    expect(result).not.toBeNull()
    const content = result?.content ?? ""
    expect(content).toContain("Canonical page 1.")
    expect(content).toContain("Canonical page 2.")
    expect(content).not.toContain("Please sign in")
    expect(content).not.toContain("Page 1 of 4")
  })

  it("caps multi-page merges at MAX_ARTICLE_PAGES (20) without looping and strips the pagination bar", async () => {
    const totalPages = 25
    const allLinks = Array.from({ length: totalPages }, (_, i) => {
      const n = i + 1
      return n === 1 ? "1" : `<a href="https://cap.example.com/long-post/${n}/">${n}</a>`
    }).join(" ")

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const match = url.match(/\/long-post\/(?:(\d+)\/)?$/)
      const n = match?.[1] ? Number(match[1]) : 1
      return new Response(
        `<!doctype html><html><head><title>25 Page Post</title></head><body><article><p>Chapter ${n} content. ${longProse}</p><div class="page-links">Pages: ${allLinks}</div></article></body></html>`,
        { status: 200 },
      )
    })
    vi.stubGlobal("fetch", fetchMock)

    const result = await readability("https://cap.example.com/long-post/")
    expect(result).not.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ARTICLE_PAGES)

    const content = result?.content ?? ""
    expect(content).toContain("Chapter 1 content.")
    expect(content).toContain(`Chapter ${MAX_ARTICLE_PAGES} content.`)
    expect(content).not.toContain(`Chapter ${MAX_ARTICLE_PAGES + 1} content.`)
    expect(content).not.toContain("Pages:")
  })

  it("enforces security: rejects cross-origin sub-page redirects, hides credentials/tokens, and ignores sibling posts/footnotes", async () => {
    const page1 = `<!doctype html>
<html>
  <head><title>Secure Gallery</title></head>
  <body>
    <article>
      <div class="entry">
        <img src="${SVG_PLACEHOLDER}" data-src="img/01.webp" alt="1">
        <img src="${SVG_PLACEHOLDER}" data-src="img/02.webp" alt="2">
        <p><a href="#fn-2">2</a> <a href="https://gallery.example.com/posts/issue-341/">Next Post</a></p>
        <div class="page-link">Pages: 1 <a href="https://gallery.example.com/albums/2026/?token=private&page=2">2</a> <a href="https://gallery.example.com/albums/2026/?token=private&page=3">3</a></div>
      </div>
    </article>
  </body>
</html>`

    const page2 = `<!doctype html>
<html>
  <head><title>Secure Gallery</title></head>
  <body>
    <article>
      <div class="entry">
        <img src="${SVG_PLACEHOLDER}" data-src="img/03.webp" alt="3">
        <img src="${SVG_PLACEHOLDER}" data-src="img/04.webp" alt="4">
      </div>
    </article>
  </body>
</html>`

    const evilPage = `<!doctype html><html><body><article><p>Injected cross-origin payload</p></article></body></html>`

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("page=2")) {
        return new Response(page2, { status: 200 })
      }
      if (url.includes("page=3")) {
        const redirected = new Response(evilPage, { status: 200 })
        Object.defineProperty(redirected, "url", { value: "https://evil.example/hijack" })
        return redirected
      }
      return new Response(page1, { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const result = await readability(
      "https://user:secret@gallery.example.com/albums/2026/?token=private",
    )
    expect(result).not.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    for (const [calledUrl] of fetchMock.mock.calls) {
      expect(String(calledUrl)).not.toContain("issue-341")
      expect(String(calledUrl)).not.toContain("#fn-2")
    }

    const content = result?.content ?? ""
    expect(content).toContain("https://gallery.example.com/albums/2026/img/01.webp")
    expect(content).toContain("https://gallery.example.com/albums/2026/img/03.webp")
    expect(content).not.toContain("Injected cross-origin payload")
    expect(content).not.toContain("secret")
    expect(content).not.toContain("img/03.webp?token=private")
    expect(content).not.toContain('token=private">')
  })

  it("keeps readabilityFromHtml synchronous with zero network calls even on paginated HTML", () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    const html = `<!doctype html><html><head><title>Sync Only</title></head><body><article><p>Page 1. ${longProse}</p><div class="page-links">Pages: 1 <a href="https://site.test/post/2/">2</a></div></article></body></html>`
    const result = readabilityFromHtml("https://site.test/post/", html)
    expect(result).not.toBeNull()
    expect(result?.content).toContain("Page 1.")
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
