import Foundation

public struct HTMLTranslationPlan: Sendable {
    public struct Batch: Sendable, Equatable {
        public let unitIndices: [Int]
        public let texts: [String]

        public init(unitIndices: [Int], texts: [String]) {
            self.unitIndices = unitIndices
            self.texts = texts
        }
    }

    private static let largeParagraphCharacters = 2_000

    private static let excludedTags: Set<String> = [
        "pre", "code", "script", "style", "noscript", "svg", "math",
    ]

    private static let rawTextTags: Set<String> = ["script", "style"]

    private static let paragraphTags: Set<String> = [
        "address", "article", "aside", "blockquote", "dd", "div", "dl", "dt",
        "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
        "header", "hr", "li", "main", "nav", "ol", "p", "section", "table",
        "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "br", "pre",
    ]

    private static let voidTags: Set<String> = [
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr",
    ]

    private static let blankLineRegex = try! NSRegularExpression(pattern: #"\r?\n[\t \r]*\n[\t \r\n]*"#)
    private static let sentenceBoundaryRegex = try! NSRegularExpression(
        pattern: #"[.!?。！？；;]["'”’」』）)]*\s*"#
    )
    private static let whitespaceRegex = try! NSRegularExpression(pattern: #"\s+"#)
    private static let entityRegex = try! NSRegularExpression(
        pattern: #"&(?:#([0-9]+)|#x([0-9a-f]+)|nbsp|amp|quot|apos|lt|gt|ldquo|rdquo|lsquo|rsquo|mdash|ndash|hellip|copy|reg|trade|middot|bull|laquo|raquo|times|divide|deg|plusmn);"#,
        options: .caseInsensitive
    )

    private static let namedEntities: [String: String] = [
        "&nbsp;": "\u{00A0}",
        "&amp;": "&",
        "&quot;": "\"",
        "&apos;": "'",
        "&lt;": "<",
        "&gt;": ">",
        "&ldquo;": "\u{201C}",
        "&rdquo;": "\u{201D}",
        "&lsquo;": "\u{2018}",
        "&rsquo;": "\u{2019}",
        "&mdash;": "\u{2014}",
        "&ndash;": "\u{2013}",
        "&hellip;": "\u{2026}",
        "&copy;": "\u{00A9}",
        "&reg;": "\u{00AE}",
        "&trade;": "\u{2122}",
        "&middot;": "\u{00B7}",
        "&bull;": "\u{2022}",
        "&laquo;": "\u{00AB}",
        "&raquo;": "\u{00BB}",
        "&times;": "\u{00D7}",
        "&divide;": "\u{00F7}",
        "&deg;": "\u{00B0}",
        "&plusmn;": "\u{00B1}",
    ]

    private struct Fragment: Sendable {
        let startOffset: Int
        let source: String
        let unitIndex: Int?
        let leadingWhitespace: String
        let trailingWhitespace: String
    }

    private enum Segment: Sendable {
        case markup(String)
        case textSlot(raw: String, fragments: [Fragment])
    }

    private struct ParagraphSlice {
        let segmentIndex: Int
        let startOffset: Int
        let source: String
    }

    private let segments: [Segment]
    public let units: [String]
    public let batches: [Batch]

    public init(html: String) {
        let tokens = Self.tokenize(html)

        var rawSegments: [Segment] = []
        var fragmentsBySegment: [Int: [Fragment]] = [:]
        var paragraphs: [[ParagraphSlice]] = []
        var currentParagraph: [ParagraphSlice] = []

        func finishParagraph() {
            if !currentParagraph.isEmpty {
                paragraphs.append(currentParagraph)
                currentParagraph.removeAll(keepingCapacity: true)
            }
        }

        var excludedStack: [String] = []

        for token in tokens {
            switch token {
            case let .markup(raw, tagName, isClosing, isSelfClosing):
                if let tagName {
                    if Self.paragraphTags.contains(tagName) {
                        finishParagraph()
                    }
                    if Self.excludedTags.contains(tagName) {
                        if isClosing {
                            if let lastIdx = excludedStack.lastIndex(of: tagName) {
                                excludedStack.remove(at: lastIdx)
                            }
                        } else if !isSelfClosing && !Self.voidTags.contains(tagName) {
                            excludedStack.append(tagName)
                        }
                    }
                }
                rawSegments.append(.markup(raw))

            case let .rawText(raw):
                guard excludedStack.isEmpty else {
                    rawSegments.append(.markup(raw))
                    continue
                }
                let decoded = Self.decodeSinglePassEntities(raw)
                let segIndex = rawSegments.count
                rawSegments.append(.textSlot(raw: raw, fragments: []))

                let ns = decoded as NSString
                let matches = Self.blankLineRegex.matches(
                    in: decoded,
                    range: NSRange(location: 0, length: ns.length)
                )
                if matches.isEmpty {
                    if !decoded.isEmpty {
                        currentParagraph.append(ParagraphSlice(
                            segmentIndex: segIndex,
                            startOffset: 0,
                            source: decoded
                        ))
                    }
                } else {
                    var cursor = 0
                    for match in matches {
                        if match.range.location > cursor {
                            let part = ns.substring(with: NSRange(
                                location: cursor,
                                length: match.range.location - cursor
                            ))
                            if !part.isEmpty {
                                currentParagraph.append(ParagraphSlice(
                                    segmentIndex: segIndex,
                                    startOffset: cursor,
                                    source: part
                                ))
                            }
                        }
                        finishParagraph()
                        let separator = ns.substring(with: match.range)
                        fragmentsBySegment[segIndex, default: []].append(Fragment(
                            startOffset: match.range.location,
                            source: separator,
                            unitIndex: nil,
                            leadingWhitespace: "",
                            trailingWhitespace: ""
                        ))
                        cursor = match.range.location + match.range.length
                    }
                    if cursor < ns.length {
                        let tail = ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
                        if !tail.isEmpty {
                            currentParagraph.append(ParagraphSlice(
                                segmentIndex: segIndex,
                                startOffset: cursor,
                                source: tail
                            ))
                        }
                    }
                }
            }
        }
        finishParagraph()

        var builtUnits: [String] = []
        var builtBatches: [Batch] = []

        for paragraph in paragraphs {
            let combined = paragraph.map(\.source).joined()
            let parts = Self.splitTranslationParagraph(combined)
            var sliceIndex = 0
            var sliceOffset = 0 // UTF-16 offset into paragraph[sliceIndex].source

            for part in parts {
                var batchIndices: [Int] = []
                var batchTexts: [String] = []
                var remaining = part.utf16.count

                while remaining > 0, sliceIndex < paragraph.count {
                    let slice = paragraph[sliceIndex]
                    let sliceNS = slice.source as NSString
                    let available = sliceNS.length - sliceOffset
                    let take = min(remaining, available)
                    let chunk = sliceNS.substring(with: NSRange(location: sliceOffset, length: take))

                    let (leading, trimmed, trailing) = Self.splitWhitespace(chunk)
                    if Self.containsTranslatableCharacter(trimmed) {
                        let unitIdx = builtUnits.count
                        builtUnits.append(trimmed)
                        batchIndices.append(unitIdx)
                        batchTexts.append(trimmed)
                        fragmentsBySegment[slice.segmentIndex, default: []].append(Fragment(
                            startOffset: slice.startOffset + sliceOffset,
                            source: chunk,
                            unitIndex: unitIdx,
                            leadingWhitespace: leading,
                            trailingWhitespace: trailing
                        ))
                    } else {
                        fragmentsBySegment[slice.segmentIndex, default: []].append(Fragment(
                            startOffset: slice.startOffset + sliceOffset,
                            source: chunk,
                            unitIndex: nil,
                            leadingWhitespace: "",
                            trailingWhitespace: ""
                        ))
                    }

                    sliceOffset += take
                    remaining -= take
                    if sliceOffset >= sliceNS.length {
                        sliceIndex += 1
                        sliceOffset = 0
                    }
                }

                if !batchTexts.isEmpty {
                    builtBatches.append(Batch(unitIndices: batchIndices, texts: batchTexts))
                }
            }
        }

        var finalSegments: [Segment] = []
        finalSegments.reserveCapacity(rawSegments.count)
        for (idx, seg) in rawSegments.enumerated() {
            switch seg {
            case .markup:
                finalSegments.append(seg)
            case let .textSlot(raw, _):
                let sorted = (fragmentsBySegment[idx] ?? []).sorted { $0.startOffset < $1.startOffset }
                finalSegments.append(.textSlot(raw: raw, fragments: sorted))
            }
        }

        self.segments = finalSegments
        self.units = builtUnits
        self.batches = builtBatches
    }

    public func rebuildPartial(_ translations: [Int: String]) -> String {
        var out = String()
        for segment in segments {
            switch segment {
            case let .markup(raw):
                out.append(raw)
            case let .textSlot(raw, fragments):
                let hasAnyTranslation = fragments.contains { fragment in
                    guard let idx = fragment.unitIndex else { return false }
                    return translations[idx] != nil
                }
                if !hasAnyTranslation {
                    out.append(raw)
                    continue
                }
                for fragment in fragments {
                    if let idx = fragment.unitIndex, let translated = translations[idx] {
                        out.append(Self.escapeHTMLText(fragment.leadingWhitespace))
                        out.append(Self.escapeHTMLText(translated))
                        out.append(Self.escapeHTMLText(fragment.trailingWhitespace))
                    } else {
                        out.append(Self.escapeHTMLText(fragment.source))
                    }
                }
            }
        }
        return out
    }

    public func rebuild(_ translations: [String]) throws -> String {
        guard translations.count == units.count else {
            throw LocalTranslationError.invalidResponse("翻译结果与原文文本节点数量不匹配")
        }
        var mapped: [Int: String] = [:]
        mapped.reserveCapacity(translations.count)
        for (idx, value) in translations.enumerated() {
            mapped[idx] = value
        }
        return rebuildPartial(mapped)
    }

    public static func splitTranslationParagraph(_ text: String) -> [String] {
        let ns = text as NSString
        let total = ns.length
        guard total > largeParagraphCharacters else {
            return total > 0 ? [text] : []
        }

        var parts: [String] = []
        var start = 0
        while total - start > largeParagraphCharacters {
            let windowRange = NSRange(location: start, length: largeParagraphCharacters)
            var endOffset = 0

            let sentenceMatches = sentenceBoundaryRegex.matches(in: text, range: windowRange)
            if let last = sentenceMatches.last {
                endOffset = (last.range.location + last.range.length) - start
            }

            if endOffset == 0 {
                let wsMatches = whitespaceRegex.matches(in: text, range: windowRange)
                if let last = wsMatches.last {
                    endOffset = (last.range.location + last.range.length) - start
                }
            }

            if endOffset == 0 {
                endOffset = largeParagraphCharacters
                // Avoid splitting inside a UTF-16 surrogate pair.
                let lastCodeUnit = ns.character(at: start + endOffset - 1)
                if (0xD800...0xDBFF).contains(lastCodeUnit), endOffset > 1 {
                    endOffset -= 1
                }
            }

            parts.append(ns.substring(with: NSRange(location: start, length: endOffset)))
            start += endOffset
        }

        if start < total {
            parts.append(ns.substring(with: NSRange(location: start, length: total - start)))
        }
        return parts
    }

    public static func containsTranslatableCharacter(_ text: String) -> Bool {
        for scalar in text.unicodeScalars {
            if scalar.properties.isAlphabetic || scalar.properties.numericType != nil {
                return true
            }
        }
        return false
    }

    private static func splitWhitespace(_ text: String) -> (leading: String, trimmed: String, trailing: String) {
        guard !text.isEmpty else { return ("", "", "") }
        let scalars = text.unicodeScalars
        var start = scalars.startIndex
        while start < scalars.endIndex, CharacterSet.whitespacesAndNewlines.contains(scalars[start]) {
            start = scalars.index(after: start)
        }
        if start == scalars.endIndex {
            return (text, "", "")
        }
        var end = scalars.endIndex
        while end > start {
            let prev = scalars.index(before: end)
            if CharacterSet.whitespacesAndNewlines.contains(scalars[prev]) {
                end = prev
            } else {
                break
            }
        }
        let leading = String(scalars[scalars.startIndex..<start])
        let trimmed = String(scalars[start..<end])
        let trailing = String(scalars[end..<scalars.endIndex])
        return (leading, trimmed, trailing)
    }

    private enum Token {
        case markup(raw: String, tagName: String?, isClosing: Bool, isSelfClosing: Bool)
        case rawText(String)
    }

    private static func tokenize(_ html: String) -> [Token] {
        guard !html.isEmpty else { return [] }
        let bytes = Array(html.utf8)
        let count = bytes.count
        var tokens: [Token] = []
        var index = 0

        func substring(_ start: Int, _ end: Int) -> String {
            String(decoding: bytes[start..<end], as: UTF8.self)
        }

        func matchesASCII(_ pos: Int, _ target: [UInt8]) -> Bool {
            guard pos + target.count <= count else { return false }
            for i in 0..<target.count where bytes[pos + i] != target[i] { return false }
            return true
        }

        func findASCII(_ from: Int, _ target: [UInt8]) -> Int? {
            guard target.count <= count else { return nil }
            var p = from
            let limit = count - target.count
            while p <= limit {
                if matchesASCII(p, target) { return p }
                p += 1
            }
            return nil
        }

        func findClosingRawTag(_ from: Int, tagName: String) -> Int? {
            let tagBytes = Array(tagName.utf8)
            var p = from
            while p + 2 + tagBytes.count <= count {
                if bytes[p] == 0x3C && bytes[p + 1] == 0x2F { // "</"
                    var matched = true
                    for i in 0..<tagBytes.count {
                        let b = bytes[p + 2 + i]
                        let lower = (b >= 0x41 && b <= 0x5A) ? b + 32 : b
                        if lower != tagBytes[i] {
                            matched = false
                            break
                        }
                    }
                    if matched {
                        var q = p + 2 + tagBytes.count
                        // Next char must be '>' or ASCII whitespace or '/'
                        if q < count, bytes[q] == 0x3E || bytes[q] == 0x20 || bytes[q] == 0x09 || bytes[q] == 0x0A || bytes[q] == 0x0D || bytes[q] == 0x2F {
                            while q < count && bytes[q] != 0x3E { q += 1 }
                            return q < count ? q + 1 : count
                        }
                    }
                }
                p += 1
            }
            return nil
        }

        while index < count {
            if bytes[index] != 0x3C { // '<'
                let start = index
                while index < count && bytes[index] != 0x3C { index += 1 }
                tokens.append(.rawText(substring(start, index)))
                continue
            }

            // HTML Comment: <!-- ... -->
            if matchesASCII(index, [0x3C, 0x21, 0x2D, 0x2D]) {
                let end = findASCII(index + 4, [0x2D, 0x2D, 0x3E]).map { $0 + 3 } ?? count
                tokens.append(.markup(raw: substring(index, end), tagName: nil, isClosing: false, isSelfClosing: true))
                index = end
                continue
            }

            // CDATA: <![CDATA[ ... ]]>
            if matchesASCII(index, Array("<![CDATA[".utf8)) {
                let end = findASCII(index + 9, Array("]]>".utf8)).map { $0 + 3 } ?? count
                tokens.append(.markup(raw: substring(index, end), tagName: nil, isClosing: false, isSelfClosing: true))
                index = end
                continue
            }

            // Declaration <!...> or Processing Instruction <?...>
            if index + 1 < count, bytes[index + 1] == 0x21 || bytes[index + 1] == 0x3F {
                var p = index + 2
                while p < count && bytes[p] != 0x3E { p += 1 }
                let end = p < count ? p + 1 : count
                tokens.append(.markup(raw: substring(index, end), tagName: nil, isClosing: false, isSelfClosing: true))
                index = end
                continue
            }

            // Normal opening/closing tag: <tag ...> or </tag>
            var p = index + 1
            let isClosing = p < count && bytes[p] == 0x2F
            if isClosing { p += 1 }

            let nameStart = p
            while p < count {
                let b = bytes[p]
                let isAlpha = (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
                let isDigit = b >= 0x30 && b <= 0x39
                let isNameChar = isAlpha || isDigit || b == 0x2D || b == 0x5F || b == 0x3A
                if p == nameStart {
                    if !isAlpha { break }
                } else if !isNameChar {
                    break
                }
                p += 1
            }

            // Not a valid tag start (e.g. "a < b" literal in HTML text)
            guard p > nameStart else {
                let start = index
                index += 1
                while index < count && bytes[index] != 0x3C { index += 1 }
                tokens.append(.rawText(substring(start, index)))
                continue
            }

            let tagName = substring(nameStart, p).lowercased()

            // Scan to closing '>', respecting single and double quoted attribute values.
            var quote: UInt8 = 0
            while p < count {
                let b = bytes[p]
                if quote != 0 {
                    if b == quote { quote = 0 }
                } else {
                    if b == 0x22 || b == 0x27 { // '"' or '\''
                        quote = b
                    } else if b == 0x3E { // '>'
                        break
                    }
                }
                p += 1
            }

            guard p < count else {
                // Unterminated tag at EOF: treat as raw text
                tokens.append(.rawText(substring(index, count)))
                index = count
                break
            }

            // Check self-closing `/>`
            var beforeClose = p - 1
            while beforeClose > index && (bytes[beforeClose] == 0x20 || bytes[beforeClose] == 0x09 || bytes[beforeClose] == 0x0A || bytes[beforeClose] == 0x0D) {
                beforeClose -= 1
            }
            let isSelfClosing = !isClosing && beforeClose > index && bytes[beforeClose] == 0x2F
            let tagEnd = p + 1

            // Raw text elements (<script>, <style>) consume until matching closing tag.
            if !isClosing && !isSelfClosing && rawTextTags.contains(tagName) {
                let blockEnd = findClosingRawTag(tagEnd, tagName: tagName) ?? count
                tokens.append(.markup(
                    raw: substring(index, blockEnd),
                    tagName: nil,
                    isClosing: false,
                    isSelfClosing: true
                ))
                index = blockEnd
                continue
            }

            tokens.append(.markup(
                raw: substring(index, tagEnd),
                tagName: tagName,
                isClosing: isClosing,
                isSelfClosing: isSelfClosing
            ))
            index = tagEnd
        }

        // Merge adjacent rawText tokens (e.g. when a stray '<' fell back to rawText)
        var merged: [Token] = []
        merged.reserveCapacity(tokens.count)
        for token in tokens {
            if case let .rawText(next) = token,
               case let .rawText(prev) = merged.last {
                merged[merged.count - 1] = .rawText(prev + next)
            } else {
                merged.append(token)
            }
        }
        return merged
    }

    static func decodeSinglePassEntities(_ text: String) -> String {
        guard text.contains("&") else { return text }
        let result = NSMutableString(string: text)
        let matches = entityRegex.matches(in: text, range: NSRange(location: 0, length: result.length))
        for match in matches.reversed() {
            let decimal = match.range(at: 1)
            let hex = match.range(at: 2)
            let replacement: String?
            if decimal.location != NSNotFound || hex.location != NSNotFound {
                let isDecimal = decimal.location != NSNotFound
                replacement = UInt32(
                    result.substring(with: isDecimal ? decimal : hex),
                    radix: isDecimal ? 10 : 16
                )
                .flatMap(UnicodeScalar.init)
                .map(String.init)
            } else {
                replacement = namedEntities[result.substring(with: match.range).lowercased()]
            }
            if let replacement {
                result.replaceCharacters(in: match.range, with: replacement)
            }
        }
        return result as String
    }

    static func escapeHTMLText(_ text: String) -> String {
        var escaped = String()
        escaped.reserveCapacity(text.utf8.count)
        for ch in text {
            switch ch {
            case "&": escaped.append("&amp;")
            case "<": escaped.append("&lt;")
            case ">": escaped.append("&gt;")
            default: escaped.append(ch)
            }
        }
        return escaped
    }
}
