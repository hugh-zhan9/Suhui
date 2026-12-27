import XCTest
import SuhuiCore

final class ArticlePaginationDetectorTests: XCTestCase {
    private let article = "https://example.com/post/"
    private let bar = """
        <div class="page-link">Pages: 1 <a href="https://example.com/post/2/"><span>2</span></a>
        <a href="/post/3/">3</a></div>
        """

    func testNestedInlineHeadingAndPageOfBars() {
        let html = "<div><p>📷<img src='/1.jpg'></p>\(bar)</div>"
        XCTAssertTrue(hasUnmergedArticlePagination(html: html, articleURL: "http://www.example.com/post/?utm_source=rss"))
        XCTAssertTrue(hasUnmergedArticlePagination(html: html))
        XCTAssertTrue(hasUnmergedArticlePagination(
            html: "<p>Body</p><br>Pages: <a href='./'>1</a> <a href='page/2/'>2</a>", articleURL: article
        ))
        XCTAssertTrue(hasUnmergedArticlePagination(
            html: "<nav aria-label='Pagination'><a href='2/'>Next page &raquo;</a></nav>", articleURL: article
        ))
        XCTAssertTrue(hasUnmergedArticlePagination(
            html: "<h4>Page 1 of 3 <span>1</span> <a href='2/'>2</a> <a href='3/'>3</a></h4>", articleURL: article
        ))
        XCTAssertTrue(hasUnmergedArticlePagination(
            html: "<ul><li>1</li><li><a href='2/'>2</a></li></ul>", articleURL: article
        ))
    }

    func testSameArticleURLForms() {
        for (base, href) in [
            (article, "/post/2/"), (article, "/post/page/2/"), (article, "?page=2"),
            ("http://example.com/post/", "https://www.example.com/post/2/"),
            ("https://example.com/?p=456", "?p=456&amp;paged=2"),
            ("https://example.com/stem.html", "stem_2.html"),
            ("https://example.com/stem_1.shtml", "stem-2.shtml"),
            ("https://example.com/stem.htm", "stem/2.htm"),
        ] {
            let html = "<div class='fenye'>分页：1 <a href='\(href)'>2</a> 下一页</div>"
            XCTAssertTrue(hasUnmergedArticlePagination(html: html, articleURL: base), href)
        }
    }

    func testRejectsUnrelatedOrInvalidLinksEvenWithPageLabel() {
        for href in [
            "#fn-2", "/post/#section", "/post/", "/post/1/", "comment-page-2/#comments", "?cpage=2",
            "?page=2&amp;replytocom=3", "/other/2/", "/page/2/", "https://other.example.com/post/2/",
            "?page=2&amp;paged=3", "?page=02", "0/", "1000/",
        ] {
            XCTAssertFalse(hasUnmergedArticlePagination(
                html: "<p>Pages: 1 <a href='\(href)'>2</a></p>", articleURL: article
            ), href)
        }
        XCTAssertFalse(hasUnmergedArticlePagination(
            html: "<p>Pages: 1 <a href='chapter-2.html'>2</a></p>", articleURL: "https://example.com/chapter-1.html"
        ))
        XCTAssertFalse(hasUnmergedArticlePagination(
            html: "<p>Pages: 1 <a href='?p=999&amp;page=2'>2</a></p>", articleURL: "https://example.com/?p=456"
        ))
        XCTAssertFalse(hasUnmergedArticlePagination(
            html: "<p>Pages: 1 <a href='2/'>2</a> <a href='/other/3/'>3</a></p>", articleURL: article
        ))
    }

    func testRejectsProseFootnotesAndHiddenBars() {
        XCTAssertFalse(hasUnmergedArticlePagination(html: nil))
        for html in [
            "<p>Read <a href='2/'>part 2</a> of this guide.</p>",
            "<p><a href='#fn-1'>1</a> <a href='#fn-2'>2</a></p>",
            "<p><a href='2/'>2</a></p>",
            "<!--\(bar)--><script>\(bar)</script><style>\(bar)</style><noscript>\(bar)</noscript>",
        ] {
            XCTAssertFalse(hasUnmergedArticlePagination(html: html, articleURL: article), html)
        }
    }
}