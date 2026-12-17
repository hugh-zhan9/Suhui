import XCTest
@testable import SuhuiCore

final class HighlightAnchorTests: XCTestCase {
    func testChineseInlineTagsAndUTF16Offsets() throws {
        let text = articleText(html: "<p>😀中文<code>代码</code>与<strong>强调</strong>，再<a href='a'>链接</a>。</p>")
        XCTAssertEqual(text, "😀中文代码与强调，再链接。")
        let anchor = try createHighlightAnchor(text: text, quote: "文代码与强调", startOffset: 3, endOffset: 9)
        XCTAssertEqual(anchor.startOffset, 3)
        XCTAssertEqual(anchor.endOffset, 9)
        XCTAssertEqual(anchor.prefix, "😀中")
        XCTAssertEqual(anchor.suffix, "，再链接。")
    }

    func testBlockWhitespaceAndEntities() throws {
        let text = articleText(html: "<div>第一段&nbsp;</div><p>第二段<br/>末尾&#x1f600; &amp; &#65; &quot;x&quot;</p>")
        XCTAssertEqual(text, "第一段 第二段 末尾😀 & A \"x\"")
        let anchor = try createHighlightAnchor(text: text, quote: "  第一段\n\n第二段\r\n末尾 ")
        XCTAssertEqual(anchor.quote, "第一段 第二段 末尾")
        XCTAssertEqual(anchor.startOffset, 0)
        XCTAssertEqual(anchor.status, "active")
    }

    func testRepeatedQuoteUsesContextAndRejectsTies() throws {
        let text = articleText(html: "<p>甲 重复 春</p><p>乙 重复 秋</p>")
        let anchor = try createHighlightAnchor(text: text, quote: "重复", prefix: "乙\n", suffix: "\t秋")
        XCTAssertEqual(anchor.startOffset, 9)
        XCTAssertEqual(anchor.prefix, "甲 重复 春 乙 ")
        XCTAssertEqual(anchor.suffix, " 秋")
        let exact = try createHighlightAnchor(text: text, quote: "重复", startOffset: 2, endOffset: 4)
        XCTAssertEqual(exact.startOffset, 2)
        XCTAssertThrowsError(try createHighlightAnchor(text: text, quote: "重复")) {
            XCTAssertEqual($0 as? HighlightAnchorError, .ambiguous)
        }
        XCTAssertThrowsError(try createHighlightAnchor(text: text, quote: "不存在")) {
            XCTAssertEqual($0 as? HighlightAnchorError, .notFound)
        }
    }

    func testDecodeHTMLEntitiesHandlesNumericHexAndDoubleEscaped() {
        XCTAssertEqual(
            decodeHTMLEntities("&#x4ece; 0 &#x5230; 1 &amp;#x642d;&#24314; &hellip; &rsquo;ok&rsquo;"),
            "从 0 到 1 搭建 \u{2026} \u{2019}ok\u{2019}"
        )
    }
}
