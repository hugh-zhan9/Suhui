import Foundation

public struct HighlightAnchor: Sendable, Equatable {
    public let quote: String
    public let prefix: String
    public let suffix: String
    public let startOffset: Int
    public let endOffset: Int
    public let status = "active"
}

public enum HighlightAnchorError: String, Error, Sendable, LocalizedError {
    case emptyQuote = "Highlight quote is empty"
    case notFound = "Highlight quote cannot be located"
    case ambiguous = "Highlight quote cannot be located uniquely"

    public var errorDescription: String? { rawValue }
}

private let blockTags = #"</?(?:address|article|aside|blockquote|br|caption|center|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|legend|li|main|menu|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[^a-zA-Z0-9_]|$)[^>]*>"#
private let whitespace = #"\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF"#
private let htmlEntityRegex = try! NSRegularExpression(
    pattern: #"&(?:#([0-9]+)|#x([0-9a-f]+)|nbsp|amp|quot|apos|lt|gt|ldquo|rdquo|lsquo|rsquo|mdash|ndash|hellip);"#,
    options: .caseInsensitive
)
private let htmlEntityMap: [String: String] = [
    "&nbsp;": " ", "&amp;": "&", "&quot;": "\"", "&apos;": "'", "&lt;": "<", "&gt;": ">",
    "&ldquo;": "\u{201C}", "&rdquo;": "\u{201D}", "&lsquo;": "\u{2018}", "&rsquo;": "\u{2019}",
    "&mdash;": "\u{2014}", "&ndash;": "\u{2013}", "&hellip;": "\u{2026}",
]
private let articleEntityRegex = try! NSRegularExpression(
    pattern: #"&(?:#([0-9]+)|#x([0-9a-f]+)|nbsp|amp|quot|apos|lt|gt);"#,
    options: .caseInsensitive
)
private let articleEntityMap: [String: String] = [
    "&nbsp;": " ", "&amp;": "&", "&quot;": "\"", "&apos;": "'", "&lt;": "<", "&gt;": ">",
]

public func articleText(html: String) -> String {
    let untagged = html
        .replacingOccurrences(of: blockTags, with: " ", options: [.regularExpression, .caseInsensitive])
        .replacingOccurrences(of: #"<[^>]*>"#, with: "", options: .regularExpression)
    return collapseArticleWhitespace(decodeArticleEntities(untagged))
}

func collapseArticleWhitespace(_ text: String) -> String {
    text.replacingOccurrences(of: "[\(whitespace)]+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: CharacterSet(charactersIn: " "))
}

public func decodeHTMLEntities(_ text: String, maxDepth: Int = 4) -> String {
    guard text.contains("&") else { return text }
    var current = text
    for _ in 0..<max(1, maxDepth) {
        guard current.contains("&") else { break }
        let result = NSMutableString(string: current)
        for match in htmlEntityRegex.matches(in: current, range: NSRange(location: 0, length: result.length)).reversed() {
            let decimal = match.range(at: 1)
            let hex = match.range(at: 2)
            let replacement: String?
            if decimal.location != NSNotFound || hex.location != NSNotFound {
                let isDecimal = decimal.location != NSNotFound
                replacement = UInt32(result.substring(with: isDecimal ? decimal : hex), radix: isDecimal ? 10 : 16)
                    .flatMap(UnicodeScalar.init)
                    .map(String.init)
            } else {
                replacement = htmlEntityMap[result.substring(with: match.range).lowercased()]
            }
            if let replacement { result.replaceCharacters(in: match.range, with: replacement) }
        }
        let next = result as String
        if next == current { break }
        current = next
    }
    return current
}

func decodeArticleEntities(_ text: String) -> String {
    guard text.contains("&") else { return text }
    let result = NSMutableString(string: text)
    for match in articleEntityRegex.matches(in: text, range: NSRange(location: 0, length: result.length)).reversed() {
        let decimal = match.range(at: 1)
        let hex = match.range(at: 2)
        let replacement: String?
        if decimal.location != NSNotFound || hex.location != NSNotFound {
            let isDecimal = decimal.location != NSNotFound
            replacement = UInt32(result.substring(with: isDecimal ? decimal : hex), radix: isDecimal ? 10 : 16)
                .flatMap(UnicodeScalar.init)
                .map(String.init)
        } else {
            replacement = articleEntityMap[result.substring(with: match.range).lowercased()]
        }
        if let replacement { result.replaceCharacters(in: match.range, with: replacement) }
    }
    return result as String
}

public func createHighlightAnchor(
    text: String, quote: String, prefix: String? = nil, suffix: String? = nil,
    startOffset: Int? = nil, endOffset: Int? = nil
) throws -> HighlightAnchor {
    let quote = collapseArticleWhitespace(quote)
    guard !quote.isEmpty else { throw HighlightAnchorError.emptyQuote }
    let units = Array(text.utf16)
    let length = quote.utf16.count

    func index(_ offset: Int) -> Int {
        offset < 0 ? max(0, units.count + offset) : min(units.count, offset)
    }

    func slice(_ start: Int, _ end: Int) -> String {
        let lower = index(start)
        return String(decoding: units[lower..<max(lower, index(end))], as: UTF16.self)
    }

    func anchor(at start: Int) -> HighlightAnchor {
        let end = start + length
        return HighlightAnchor(
            quote: quote, prefix: slice(max(0, max(0, start) - 64), start),
            suffix: slice(end, end + 64), startOffset: start, endOffset: end
        )
    }

    if let startOffset, let endOffset, slice(startOffset, endOffset).utf16.elementsEqual(quote.utf16) {
        return anchor(at: startOffset)
    }

    let source = text as NSString
    var matches: [Int] = []
    var start = 0
    while start < units.count {
        let range = source.range(of: quote, options: .literal, range: NSRange(location: start, length: units.count - start))
        if range.location == NSNotFound { break }
        matches.append(range.location)
        start = range.location + 1
    }
    guard let first = matches.first else { throw HighlightAnchorError.notFound }
    if matches.count == 1 { return anchor(at: first) }

    let before = Array((prefix ?? "").utf16)
    let after = Array((suffix ?? "").utf16)
    let ranked = matches.map { start in
        let score = matchingRun(units, from: start - 1, step: -1, context: before)
            + matchingRun(units, from: start + length, step: 1, context: after)
        return (start: start, score: score)
    }.sorted { ($0.score, -$0.start) > ($1.score, -$1.start) }
    guard ranked[0].score > ranked[1].score else { throw HighlightAnchorError.ambiguous }
    return anchor(at: ranked[0].start)
}

private func matchingRun(_ text: [UInt16], from: Int, step: Int, context: [UInt16]) -> Int {
    var index = from
    var position = step < 0 ? context.count - 1 : 0
    var count = 0
    while context.indices.contains(position), text.indices.contains(index) {
        if isArticleWhitespace(context[position]) {
            position += step
        } else if isArticleWhitespace(text[index]) {
            index += step
        } else {
            if context[position] != text[index] { break }
            count += 1
            position += step
            index += step
        }
    }
    return count
}

private func isArticleWhitespace(_ unit: UInt16) -> Bool {
    switch unit {
    case 0x0009...0x000D, 0x0020, 0x00A0, 0x1680, 0x2000...0x200A,
         0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
    default: false
    }
}
