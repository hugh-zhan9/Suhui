import Foundation

public struct HTMLTranslationPlan: Sendable {
    public struct InlineCode: Sendable, Equatable {
        public let id: Int
        public let rawHTML: String
        public let text: String

        public init(id: Int, rawHTML: String, text: String) {
            self.id = id
            self.rawHTML = rawHTML
            self.text = text
        }
    }

    public struct Batch: Sendable, Equatable {
        public let unitIndices: [Int]
        public let texts: [String]
        public let hasInlineCode: Bool
        public let plainText: String
        public let previousParagraph: String?

        public init(
            unitIndices: [Int],
            texts: [String],
            hasInlineCode: Bool = false,
            plainText: String = "",
            previousParagraph: String? = nil
        ) {
            self.unitIndices = unitIndices
            self.texts = texts
            self.hasInlineCode = hasInlineCode
            self.plainText = plainText
            self.previousParagraph = previousParagraph
        }
    }

    public static let inlineCodeErrorMessage = "译文缺少或损坏了原文中的行内代码标记"

    private static let largeParagraphCharacters = 2_000
    private static let maxInlineCodeUTF16Length = 160
    private static let maxPreviousParagraphCharacters = 400

    private static let excludedTags: Set<String> = [
        "pre", "script", "style", "noscript", "svg", "math",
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
    private static let codePlaceholderWithIDRegex = try! NSRegularExpression(
        pattern: #"<code\b[^>]*\bid=["']?(\d+)["']?[^>]*>[\s\S]*?<\/code>"#,
        options: [.caseInsensitive]
    )
    private static let anyCodeTagRegex = try! NSRegularExpression(
        pattern: #"<code\b[^>]*>([\s\S]*?)<\/code>"#,
        options: [.caseInsensitive]
    )
    private static let strayCodeTagRegex = try! NSRegularExpression(
        pattern: #"<\/?code\b"#,
        options: [.caseInsensitive]
    )
    private static let backtickSpanRegex = try! NSRegularExpression(
        pattern: #"`([^`\r\n]+)`"#
    )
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

    private enum RunAtom: Sendable {
        case text(raw: String, decoded: String)
        case inlineCode(rawHTML: String, decodedText: String)
    }

    private struct Fragment: Sendable {
        let startOffset: Int
        let rawFallback: String
        let unitIndex: Int?
        let leadingWhitespace: String
        let trailingWhitespace: String
        let inlineCodes: [InlineCode]
    }

    private enum Segment: Sendable {
        case markup(String)
        case runSlot(rawHTML: String, fragments: [Fragment])
    }

    private struct ParagraphSlice {
        let segmentIndex: Int
        let atoms: [RunAtom]
    }

    private struct SerializedSlice {
        let segmentIndex: Int
        let serialized: String
        let codeSpans: [(range: NSRange, globalID: Int)]
    }

    private let segments: [Segment]
    private let unitInlineCodes: [[InlineCode]]
    public let units: [String]
    public let batches: [Batch]

    public init(html: String) {
        let tokens = Self.tokenize(html)

        var rawSegments: [Segment] = []
        var fragmentsBySegment: [Int: [Fragment]] = [:]
        var paragraphs: [[ParagraphSlice]] = []
        var currentParagraph: [ParagraphSlice] = []
        var currentRunAtoms: [RunAtom] = []

        func flushRun() {
            guard !currentRunAtoms.isEmpty else { return }
            let hasInlineCode = currentRunAtoms.contains {
                if case .inlineCode = $0 { return true }
                return false
            }
            let hasLiteralCodeTag = hasInlineCode && currentRunAtoms.contains { atom in
                guard case let .text(_, decoded) = atom else { return false }
                let ns = decoded as NSString
                return Self.strayCodeTagRegex.firstMatch(in: decoded, range: NSRange(location: 0, length: ns.length)) != nil
            }

            if hasLiteralCodeTag {
                for atom in currentRunAtoms {
                    switch atom {
                    case let .text(raw, _):
                        let segIndex = rawSegments.count
                        rawSegments.append(.runSlot(rawHTML: raw, fragments: []))
                        currentParagraph.append(ParagraphSlice(segmentIndex: segIndex, atoms: [atom]))
                    case let .inlineCode(rawHTML, _):
                        rawSegments.append(.markup(rawHTML))
                    }
                }
            } else {
                var rawHTML = String()
                for atom in currentRunAtoms {
                    switch atom {
                    case let .text(raw, _): rawHTML.append(raw)
                    case let .inlineCode(raw, _): rawHTML.append(raw)
                    }
                }
                let segIndex = rawSegments.count
                rawSegments.append(.runSlot(rawHTML: rawHTML, fragments: []))
                currentParagraph.append(ParagraphSlice(segmentIndex: segIndex, atoms: currentRunAtoms))
            }
            currentRunAtoms.removeAll(keepingCapacity: true)
        }

        func finishParagraph() {
            flushRun()
            if !currentParagraph.isEmpty {
                paragraphs.append(currentParagraph)
                currentParagraph.removeAll(keepingCapacity: true)
            }
        }

        var excludedStack: [String] = []
        var tokenIndex = 0

        while tokenIndex < tokens.count {
            let token = tokens[tokenIndex]
            switch token {
            case let .markup(raw, tagName, isClosing, isSelfClosing):
                if excludedStack.isEmpty,
                   tagName == "code",
                   !isClosing,
                   !isSelfClosing {
                    if tokenIndex + 2 < tokens.count,
                       case let .rawText(codeRaw) = tokens[tokenIndex + 1],
                       case let .markup(closeRaw, closeTag, closeIsClosing, _) = tokens[tokenIndex + 2],
                       closeTag == "code",
                       closeIsClosing {
                        let decoded = Self.decodeSinglePassEntities(codeRaw)
                        let utf16Length = (decoded as NSString).length
                        if !decoded.isEmpty,
                           !decoded.contains("\n"),
                           !decoded.contains("\r"),
                           utf16Length <= Self.maxInlineCodeUTF16Length {
                            currentRunAtoms.append(.inlineCode(
                                rawHTML: raw + codeRaw + closeRaw,
                                decodedText: decoded
                            ))
                            tokenIndex += 3
                            continue
                        }
                    }
                    // Non-foldable <code> (nested tags, empty, multi-line, or > 160 UTF-16 code units)
                    flushRun()
                    excludedStack.append("code")
                    rawSegments.append(.markup(raw))
                    tokenIndex += 1
                    continue
                }

                flushRun()
                if let tagName {
                    if Self.paragraphTags.contains(tagName) {
                        finishParagraph()
                    }
                    if Self.excludedTags.contains(tagName) || (tagName == "code" && excludedStack.contains("code")) {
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
                tokenIndex += 1

            case let .rawText(raw):
                guard excludedStack.isEmpty else {
                    flushRun()
                    rawSegments.append(.markup(raw))
                    tokenIndex += 1
                    continue
                }
                let decoded = Self.decodeSinglePassEntities(raw)
                let ns = decoded as NSString
                let matches = Self.blankLineRegex.matches(
                    in: decoded,
                    range: NSRange(location: 0, length: ns.length)
                )
                if matches.isEmpty {
                    if !decoded.isEmpty {
                        currentRunAtoms.append(.text(raw: raw, decoded: decoded))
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
                                currentRunAtoms.append(.text(raw: Self.escapeHTMLText(part), decoded: part))
                            }
                        }
                        finishParagraph()
                        let separator = ns.substring(with: match.range)
                        rawSegments.append(.markup(separator))
                        cursor = match.range.location + match.range.length
                    }
                    if cursor < ns.length {
                        let tail = ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
                        if !tail.isEmpty {
                            currentRunAtoms.append(.text(raw: Self.escapeHTMLText(tail), decoded: tail))
                        }
                    }
                }
                tokenIndex += 1
            }
        }
        finishParagraph()

        var builtUnits: [String] = []
        var builtUnitInlineCodes: [[InlineCode]] = []
        var builtBatches: [Batch] = []
        var lastParagraphPlainText: String?

        for paragraph in paragraphs {
            var codeTable: [Int: InlineCode] = [:]
            var nextGlobalCodeID = 0
            var serializedSlices: [SerializedSlice] = []
            serializedSlices.reserveCapacity(paragraph.count)
            var plainParts: [String] = []
            plainParts.reserveCapacity(paragraph.count)

            for slice in paragraph {
                var serialized = String()
                var spans: [(range: NSRange, globalID: Int)] = []
                var utf16Cursor = 0
                var plainSlice = String()

                for atom in slice.atoms {
                    switch atom {
                    case let .text(_, decoded):
                        serialized.append(decoded)
                        utf16Cursor += (decoded as NSString).length
                        plainSlice.append(decoded)
                    case let .inlineCode(rawHTML, decodedText):
                        let gid = nextGlobalCodeID
                        nextGlobalCodeID += 1
                        codeTable[gid] = InlineCode(id: gid, rawHTML: rawHTML, text: decodedText)
                        let marker = "<code id=\"\(gid)\">\(Self.escapeHTMLText(decodedText))</code>"
                        let markerLen = (marker as NSString).length
                        spans.append((NSRange(location: utf16Cursor, length: markerLen), gid))
                        serialized.append(marker)
                        utf16Cursor += markerLen
                        plainSlice.append(decodedText)
                    }
                }

                serializedSlices.append(SerializedSlice(
                    segmentIndex: slice.segmentIndex,
                    serialized: serialized,
                    codeSpans: spans
                ))
                plainParts.append(plainSlice)
            }

            let paragraphPlainText = Self.collapseWhitespace(plainParts.joined())
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let combined = serializedSlices.map(\.serialized).joined()
            let parts = Self.splitTranslationParagraph(combined)

            var sliceIndex = 0
            var sliceOffset = 0 // UTF-16 offset into serializedSlices[sliceIndex].serialized
            var paragraphEmittedAnyBatch = false
            let previousParagraphForBatch = lastParagraphPlainText

            for part in parts {
                var batchIndices: [Int] = []
                var batchTexts: [String] = []
                var batchHasInlineCode = false
                var batchPlainParts: [String] = []
                var remaining = (part as NSString).length

                while remaining > 0, sliceIndex < serializedSlices.count {
                    let sSlice = serializedSlices[sliceIndex]
                    let sliceNS = sSlice.serialized as NSString
                    let available = sliceNS.length - sliceOffset
                    let take = min(remaining, available)
                    let chunkRange = NSRange(location: sliceOffset, length: take)
                    let chunk = sliceNS.substring(with: chunkRange)

                    let chunkCodeSpans: [(range: NSRange, globalID: Int)] = sSlice.codeSpans.compactMap { span in
                        let spanEnd = span.range.location + span.range.length
                        let chunkEnd = sliceOffset + take
                        guard span.range.location >= sliceOffset, spanEnd <= chunkEnd else { return nil }
                        return (NSRange(location: span.range.location - sliceOffset, length: span.range.length), span.globalID)
                    }

                    batchPlainParts.append(Self.plainTextFromChunk(chunk, codeSpans: chunkCodeSpans, table: codeTable))
                    let rawFallback = Self.restoreOriginalHTML(chunk, codeSpans: chunkCodeSpans, table: codeTable)

                    let (leading, trimmed, trailing) = Self.splitWhitespace(chunk)
                    let leadingUTF16Len = (leading as NSString).length
                    let trimmedUTF16Len = (trimmed as NSString).length

                    let trimmedCodeSpans: [(range: NSRange, globalID: Int)] = chunkCodeSpans.compactMap { span in
                        let localStart = span.range.location - leadingUTF16Len
                        guard localStart >= 0, localStart + span.range.length <= trimmedUTF16Len else { return nil }
                        return (NSRange(location: localStart, length: span.range.length), span.globalID)
                    }

                    let proseOnly = Self.removeSpans(from: trimmed, spans: trimmedCodeSpans.map(\.range))
                    if Self.containsTranslatableCharacter(proseOnly) {
                        let (unitText, localInlineCodes) = Self.reindexInlineCodes(
                            in: trimmed,
                            codeSpans: trimmedCodeSpans,
                            table: codeTable
                        )
                        let unitIdx = builtUnits.count
                        builtUnits.append(unitText)
                        builtUnitInlineCodes.append(localInlineCodes)
                        batchIndices.append(unitIdx)
                        batchTexts.append(unitText)
                        if !localInlineCodes.isEmpty {
                            batchHasInlineCode = true
                        }
                        fragmentsBySegment[sSlice.segmentIndex, default: []].append(Fragment(
                            startOffset: sliceOffset,
                            rawFallback: rawFallback,
                            unitIndex: unitIdx,
                            leadingWhitespace: leading,
                            trailingWhitespace: trailing,
                            inlineCodes: localInlineCodes
                        ))
                    } else {
                        fragmentsBySegment[sSlice.segmentIndex, default: []].append(Fragment(
                            startOffset: sliceOffset,
                            rawFallback: rawFallback,
                            unitIndex: nil,
                            leadingWhitespace: "",
                            trailingWhitespace: "",
                            inlineCodes: []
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
                    paragraphEmittedAnyBatch = true
                    let batchPlain = Self.collapseWhitespace(batchPlainParts.joined())
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    builtBatches.append(Batch(
                        unitIndices: batchIndices,
                        texts: batchTexts,
                        hasInlineCode: batchHasInlineCode,
                        plainText: batchPlain.isEmpty ? paragraphPlainText : batchPlain,
                        previousParagraph: previousParagraphForBatch
                    ))
                }
            }

            if paragraphEmittedAnyBatch, !paragraphPlainText.isEmpty {
                lastParagraphPlainText = Self.capPreviousParagraph(paragraphPlainText)
            }
        }

        var finalSegments: [Segment] = []
        finalSegments.reserveCapacity(rawSegments.count)
        for (idx, seg) in rawSegments.enumerated() {
            switch seg {
            case .markup:
                finalSegments.append(seg)
            case let .runSlot(rawHTML, _):
                let sorted = (fragmentsBySegment[idx] ?? []).sorted { $0.startOffset < $1.startOffset }
                finalSegments.append(.runSlot(rawHTML: rawHTML, fragments: sorted))
            }
        }

        self.segments = finalSegments
        self.unitInlineCodes = builtUnitInlineCodes
        self.units = builtUnits
        self.batches = builtBatches
    }

    public func inlineCodes(forUnitAt unitIndex: Int) -> [InlineCode] {
        guard unitInlineCodes.indices.contains(unitIndex) else { return [] }
        return unitInlineCodes[unitIndex]
    }

    @discardableResult
    public func validateTranslatedUnit(_ translated: String, at unitIndex: Int) throws -> String {
        guard unitInlineCodes.indices.contains(unitIndex) else {
            return Self.escapeHTMLText(translated)
        }
        return try Self.rebuildTranslatedUnit(translated, inlineCodes: unitInlineCodes[unitIndex])
    }

    public func tryRebuildPartial(_ translations: [Int: String]) throws -> String {
        var out = String()
        for segment in segments {
            switch segment {
            case let .markup(raw):
                out.append(raw)
            case let .runSlot(rawHTML, fragments):
                let hasAnyTranslation = fragments.contains { fragment in
                    guard let idx = fragment.unitIndex else { return false }
                    return translations[idx] != nil
                }
                if !hasAnyTranslation {
                    out.append(rawHTML)
                    continue
                }
                for fragment in fragments {
                    if let idx = fragment.unitIndex, let translated = translations[idx] {
                        let rendered = try Self.rebuildTranslatedUnit(translated, inlineCodes: fragment.inlineCodes)
                        out.append(Self.escapeHTMLText(fragment.leadingWhitespace))
                        out.append(rendered)
                        out.append(Self.escapeHTMLText(fragment.trailingWhitespace))
                    } else {
                        out.append(fragment.rawFallback)
                    }
                }
            }
        }
        return out
    }

    public func rebuildPartial(_ translations: [Int: String]) -> String {
        var out = String()
        for segment in segments {
            switch segment {
            case let .markup(raw):
                out.append(raw)
            case let .runSlot(rawHTML, fragments):
                let hasAnyTranslation = fragments.contains { fragment in
                    guard let idx = fragment.unitIndex else { return false }
                    return translations[idx] != nil
                }
                if !hasAnyTranslation {
                    out.append(rawHTML)
                    continue
                }
                for fragment in fragments {
                    if let idx = fragment.unitIndex,
                       let translated = translations[idx],
                       let rendered = try? Self.rebuildTranslatedUnit(translated, inlineCodes: fragment.inlineCodes) {
                        out.append(Self.escapeHTMLText(fragment.leadingWhitespace))
                        out.append(rendered)
                        out.append(Self.escapeHTMLText(fragment.trailingWhitespace))
                    } else {
                        out.append(fragment.rawFallback)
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
        return try tryRebuildPartial(mapped)
    }

    // MARK: - Inline Code Restoration & Validation

    static func rebuildTranslatedUnit(_ translated: String, inlineCodes: [InlineCode]) throws -> String {
        guard !inlineCodes.isEmpty else {
            return escapeHTMLText(translated)
        }

        let ns = translated as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        let idMatches = codePlaceholderWithIDRegex.matches(in: translated, range: fullRange)

        if !idMatches.isEmpty {
            guard idMatches.count == inlineCodes.count else {
                throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
            }
            var seen: Set<Int> = []
            seen.reserveCapacity(inlineCodes.count)
            var resolved: [(range: NSRange, rawHTML: String)] = []
            resolved.reserveCapacity(inlineCodes.count)

            for match in idMatches {
                let idRange = match.range(at: 1)
                guard idRange.location != NSNotFound,
                      let id = Int(ns.substring(with: idRange)),
                      id >= 0, id < inlineCodes.count,
                      seen.insert(id).inserted else {
                    throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
                }
                resolved.append((match.range, inlineCodes[id].rawHTML))
            }

            guard seen.count == inlineCodes.count else {
                throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
            }

            let outside = removeSpans(from: translated, spans: resolved.map(\.range))
            let outsideNS = outside as NSString
            if strayCodeTagRegex.firstMatch(in: outside, range: NSRange(location: 0, length: outsideNS.length)) != nil {
                throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
            }

            return spliceResolvedInlineCodes(in: translated, replacements: resolved)
        }

        // Strict unambiguous recovery 1: bare <code>exactOriginal</code>
        let bareCodeMatches = anyCodeTagRegex.matches(in: translated, range: fullRange)
        if !bareCodeMatches.isEmpty {
            guard bareCodeMatches.count == inlineCodes.count else {
                throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
            }
            let outside = removeSpans(from: translated, spans: bareCodeMatches.map(\.range))
            let outsideNS = outside as NSString
            if strayCodeTagRegex.firstMatch(in: outside, range: NSRange(location: 0, length: outsideNS.length)) != nil {
                throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
            }
            let extracted: [(range: NSRange, innerText: String)] = bareCodeMatches.map { match in
                let rawInner = ns.substring(with: match.range(at: 1))
                return (match.range, decodeSinglePassEntities(rawInner))
            }
            guard let matched = matchUnambiguously(extracted: extracted, inlineCodes: inlineCodes) else {
                throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
            }
            return spliceResolvedInlineCodes(in: translated, replacements: matched)
        }

        // Reject if stray <code or </code> tags exist without valid pairs.
        if strayCodeTagRegex.firstMatch(in: translated, range: fullRange) != nil {
            throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
        }

        // Strict unambiguous recovery 2: Markdown `exactOriginal`
        if !translated.contains("``") {
            let backtickCount = translated.reduce(into: 0) { count, ch in
                if ch == "`" { count += 1 }
            }
            if backtickCount == inlineCodes.count * 2 {
                let backtickMatches = backtickSpanRegex.matches(in: translated, range: fullRange)
                if backtickMatches.count == inlineCodes.count {
                    let extracted: [(range: NSRange, innerText: String)] = backtickMatches.map { match in
                        (match.range, ns.substring(with: match.range(at: 1)))
                    }
                    if let matched = matchUnambiguously(extracted: extracted, inlineCodes: inlineCodes) {
                        return spliceResolvedInlineCodes(in: translated, replacements: matched)
                    }
                }
            }
        }

        throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
    }

    private static func matchUnambiguously(
        extracted: [(range: NSRange, innerText: String)],
        inlineCodes: [InlineCode]
    ) -> [(range: NSRange, rawHTML: String)]? {
        guard extracted.count == inlineCodes.count else { return nil }

        // Group original codes by exact text. If two codes share the same text but have
        // different rawHTML (e.g. different attributes), recovery without IDs is ambiguous.
        var buckets: [String: [InlineCode]] = [:]
        for code in inlineCodes {
            if let existing = buckets[code.text], existing.first?.rawHTML != code.rawHTML {
                return nil
            }
            buckets[code.text, default: []].append(code)
        }

        var result: [(range: NSRange, rawHTML: String)] = []
        result.reserveCapacity(extracted.count)
        for item in extracted {
            guard var bucket = buckets[item.innerText], !bucket.isEmpty else {
                return nil
            }
            let code = bucket.removeFirst()
            buckets[item.innerText] = bucket
            result.append((item.range, code.rawHTML))
        }

        guard buckets.values.allSatisfy(\.isEmpty) else { return nil }
        return result
    }

    private static func spliceResolvedInlineCodes(
        in translated: String,
        replacements: [(range: NSRange, rawHTML: String)]
    ) -> String {
        let ns = translated as NSString
        var out = String()
        var cursor = 0
        for item in replacements {
            if item.range.location > cursor {
                let prose = ns.substring(with: NSRange(location: cursor, length: item.range.location - cursor))
                out.append(escapeHTMLText(prose))
            }
            out.append(item.rawHTML)
            cursor = item.range.location + item.range.length
        }
        if cursor < ns.length {
            let tail = ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
            out.append(escapeHTMLText(tail))
        }
        return out
    }

    // MARK: - Large Paragraph Splitting

    public static func splitTranslationParagraph(_ text: String) -> [String] {
        let ns = text as NSString
        let total = ns.length
        guard total > largeParagraphCharacters else {
            return total > 0 ? [text] : []
        }

        let protectedRanges = anyCodeTagRegex.matches(
            in: text,
            range: NSRange(location: 0, length: total)
        ).map(\.range)

        func enclosingProtectedRange(for position: Int) -> NSRange? {
            for range in protectedRanges {
                if range.location < position && position < range.location + range.length {
                    return range
                }
            }
            return nil
        }

        var parts: [String] = []
        var start = 0
        while total - start > largeParagraphCharacters {
            let windowRange = NSRange(location: start, length: largeParagraphCharacters)
            var endOffset = 0

            let sentenceMatches = sentenceBoundaryRegex.matches(in: text, range: windowRange)
            for match in sentenceMatches.reversed() {
                let absEnd = match.range.location + match.range.length
                if absEnd > start && enclosingProtectedRange(for: absEnd) == nil {
                    endOffset = absEnd - start
                    break
                }
            }

            if endOffset == 0 {
                let wsMatches = whitespaceRegex.matches(in: text, range: windowRange)
                for match in wsMatches.reversed() {
                    let absEnd = match.range.location + match.range.length
                    if absEnd > start && enclosingProtectedRange(for: absEnd) == nil {
                        endOffset = absEnd - start
                        break
                    }
                }
            }

            if endOffset == 0 {
                let candidateAbsEnd = start + largeParagraphCharacters
                if let blocking = enclosingProtectedRange(for: candidateAbsEnd) {
                    if blocking.location > start {
                        endOffset = blocking.location - start
                    } else {
                        endOffset = (blocking.location + blocking.length) - start
                    }
                } else {
                    endOffset = largeParagraphCharacters
                }
                // Avoid splitting inside a UTF-16 surrogate pair.
                if endOffset > 1 && start + endOffset < total {
                    let lastCodeUnit = ns.character(at: start + endOffset - 1)
                    if (0xD800...0xDBFF).contains(lastCodeUnit) {
                        endOffset -= 1
                    }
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

    // MARK: - Internal Helpers

    static func collapseWhitespace(_ text: String) -> String {
        let range = NSRange(location: 0, length: (text as NSString).length)
        return whitespaceRegex.stringByReplacingMatches(in: text, range: range, withTemplate: " ")
    }

    static func capPreviousParagraph(_ text: String, maxLength: Int = maxPreviousParagraphCharacters) -> String? {
        let normalized = collapseWhitespace(text).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return nil }
        if normalized.count <= maxLength { return normalized }
        return String(normalized.prefix(maxLength))
    }

    private static func plainTextFromChunk(
        _ chunk: String,
        codeSpans: [(range: NSRange, globalID: Int)],
        table: [Int: InlineCode]
    ) -> String {
        guard !codeSpans.isEmpty else { return chunk }
        let ns = chunk as NSString
        var out = String()
        var cursor = 0
        for span in codeSpans {
            if span.range.location > cursor {
                out.append(ns.substring(with: NSRange(location: cursor, length: span.range.location - cursor)))
            }
            if let code = table[span.globalID] {
                out.append(code.text)
            }
            cursor = span.range.location + span.range.length
        }
        if cursor < ns.length {
            out.append(ns.substring(with: NSRange(location: cursor, length: ns.length - cursor)))
        }
        return out
    }

    private static func restoreOriginalHTML(
        _ chunk: String,
        codeSpans: [(range: NSRange, globalID: Int)],
        table: [Int: InlineCode]
    ) -> String {
        guard !codeSpans.isEmpty else { return escapeHTMLText(chunk) }
        let ns = chunk as NSString
        var out = String()
        var cursor = 0
        for span in codeSpans {
            if span.range.location > cursor {
                let text = ns.substring(with: NSRange(location: cursor, length: span.range.location - cursor))
                out.append(escapeHTMLText(text))
            }
            if let code = table[span.globalID] {
                out.append(code.rawHTML)
            }
            cursor = span.range.location + span.range.length
        }
        if cursor < ns.length {
            let tail = ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
            out.append(escapeHTMLText(tail))
        }
        return out
    }

    private static func removeSpans(from text: String, spans: [NSRange]) -> String {
        guard !spans.isEmpty else { return text }
        let ns = text as NSString
        var out = String()
        var cursor = 0
        for span in spans {
            if span.location > cursor {
                out.append(ns.substring(with: NSRange(location: cursor, length: span.location - cursor)))
            }
            cursor = span.location + span.length
        }
        if cursor < ns.length {
            out.append(ns.substring(with: NSRange(location: cursor, length: ns.length - cursor)))
        }
        return out
    }

    private static func reindexInlineCodes(
        in trimmed: String,
        codeSpans: [(range: NSRange, globalID: Int)],
        table: [Int: InlineCode]
    ) -> (unitText: String, inlineCodes: [InlineCode]) {
        guard !codeSpans.isEmpty else { return (trimmed, []) }
        let ns = trimmed as NSString
        var out = String()
        var localCodes: [InlineCode] = []
        localCodes.reserveCapacity(codeSpans.count)
        var cursor = 0

        for (localID, span) in codeSpans.enumerated() {
            if span.range.location > cursor {
                out.append(ns.substring(with: NSRange(location: cursor, length: span.range.location - cursor)))
            }
            if let orig = table[span.globalID] {
                localCodes.append(InlineCode(id: localID, rawHTML: orig.rawHTML, text: orig.text))
                out.append("<code id=\"\(localID)\">\(escapeHTMLText(orig.text))</code>")
            }
            cursor = span.range.location + span.range.length
        }
        if cursor < ns.length {
            out.append(ns.substring(with: NSRange(location: cursor, length: ns.length - cursor)))
        }
        return (out, localCodes)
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

    enum Token {
        case markup(raw: String, tagName: String?, isClosing: Bool, isSelfClosing: Bool)
        case rawText(String)

        var raw: String {
            switch self {
            case let .markup(raw, _, _, _): return raw
            case let .rawText(raw): return raw
            }
        }
    }

    static func tokenize(_ html: String) -> [Token] {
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

// MARK: - Selective Leaf-Block Retranslation Plan

public struct HTMLBlockRetranslationPlan: Sendable {
    public struct Block: Sendable, Equatable {
        public let index: Int
        public let tagName: String
        public let sourceHTML: String
        public let sourcePlainText: String
        public let translatedPlainText: String
        public let previousParagraph: String?

        public init(
            index: Int,
            tagName: String,
            sourceHTML: String,
            sourcePlainText: String,
            translatedPlainText: String,
            previousParagraph: String?
        ) {
            self.index = index
            self.tagName = tagName
            self.sourceHTML = sourceHTML
            self.sourcePlainText = sourcePlainText
            self.translatedPlainText = translatedPlainText
            self.previousParagraph = previousParagraph
        }
    }

    private struct ExtractedLeafBlock {
        let tagName: String
        let range: NSRange
        let rawHTML: String
        let plainText: String
    }

    private static let blockTags: Set<String> = [
        "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "figcaption", "dt", "dd", "td", "th", "div",
    ]
    private static let excludedTags: Set<String> = [
        "pre", "script", "style", "noscript", "svg", "math",
    ]
    private static let voidTags: Set<String> = [
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr",
    ]

    public let blocks: [Block]
    private let existingTranslatedHTML: String
    private let translatedRanges: [NSRange]

    public init?(sourceHTML: String, existingTranslatedHTML: String) {
        let sourceBlocks = Self.extractLeafBlocks(from: sourceHTML)
        let translatedBlocks = Self.extractLeafBlocks(from: existingTranslatedHTML)

        guard !sourceBlocks.isEmpty,
              sourceBlocks.count == translatedBlocks.count,
              zip(sourceBlocks, translatedBlocks).allSatisfy({ $0.tagName == $1.tagName }) else {
            return nil
        }

        var builtBlocks: [Block] = []
        builtBlocks.reserveCapacity(sourceBlocks.count)
        var lastPlainText: String?

        for idx in sourceBlocks.indices {
            let src = sourceBlocks[idx]
            let dst = translatedBlocks[idx]
            builtBlocks.append(Block(
                index: idx,
                tagName: src.tagName,
                sourceHTML: src.rawHTML,
                sourcePlainText: src.plainText,
                translatedPlainText: dst.plainText,
                previousParagraph: lastPlainText
            ))
            if !src.plainText.isEmpty, HTMLTranslationPlan.containsTranslatableCharacter(src.plainText) {
                lastPlainText = HTMLTranslationPlan.capPreviousParagraph(src.plainText)
            }
        }

        self.blocks = builtBlocks
        self.existingTranslatedHTML = existingTranslatedHTML
        self.translatedRanges = translatedBlocks.map(\.range)
    }

    public func matchingBlockIndices(
        matchTerm: String?,
        selectedParagraphText: String?
    ) -> [Int] {
        var matched: Set<Int> = []

        if let term = matchTerm?.trimmingCharacters(in: .whitespacesAndNewlines), !term.isEmpty {
            for block in blocks where !block.sourcePlainText.isEmpty {
                if TranslationGlossaryMatcher.matchesTerm(in: block.sourcePlainText, source: term) {
                    matched.insert(block.index)
                }
            }
        }

        if let rawSelected = selectedParagraphText, !rawSelected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let normalizedSelected = HTMLTranslationPlan.collapseWhitespace(rawSelected)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !normalizedSelected.isEmpty {
                var exactMatched: [Int] = []
                for block in blocks {
                    if block.sourcePlainText.caseInsensitiveCompare(normalizedSelected) == .orderedSame ||
                        block.translatedPlainText.caseInsensitiveCompare(normalizedSelected) == .orderedSame {
                        exactMatched.append(block.index)
                    }
                }
                if !exactMatched.isEmpty {
                    matched.formUnion(exactMatched)
                } else {
                    for block in blocks {
                        let sourceContains = !block.sourcePlainText.isEmpty &&
                            block.sourcePlainText.localizedCaseInsensitiveContains(normalizedSelected)
                        let translatedContains = !block.translatedPlainText.isEmpty &&
                            block.translatedPlainText.localizedCaseInsensitiveContains(normalizedSelected)
                        let reverseSource = block.sourcePlainText.count >= 12 &&
                            normalizedSelected.localizedCaseInsensitiveContains(block.sourcePlainText)
                        let reverseTranslated = block.translatedPlainText.count >= 12 &&
                            normalizedSelected.localizedCaseInsensitiveContains(block.translatedPlainText)
                        if sourceContains || translatedContains || reverseSource || reverseTranslated {
                            matched.insert(block.index)
                        }
                    }
                }
            }
        }

        return matched.sorted()
    }

    public func splice(_ updatedBlockHTMLByIndex: [Int: String]) -> String {
        guard !updatedBlockHTMLByIndex.isEmpty else { return existingTranslatedHTML }
        let ns = existingTranslatedHTML as NSString
        var out = String()
        var cursor = 0

        for idx in translatedRanges.indices {
            guard let replacement = updatedBlockHTMLByIndex[idx] else { continue }
            let range = translatedRanges[idx]
            if range.location > cursor {
                out.append(ns.substring(with: NSRange(location: cursor, length: range.location - cursor)))
            }
            out.append(replacement)
            cursor = range.location + range.length
        }

        if cursor < ns.length {
            out.append(ns.substring(with: NSRange(location: cursor, length: ns.length - cursor)))
        }
        return out
    }

    private static func extractLeafBlocks(from html: String) -> [ExtractedLeafBlock] {
        let tokens = HTMLTranslationPlan.tokenize(html)
        let ns = html as NSString

        struct OpenElement {
            let tagName: String
            let startUTF16: Int
            let isBlock: Bool
            var hasNonEmptyChildBlock: Bool
        }

        var openStack: [OpenElement] = []
        var excludedStack: [String] = []
        var recorded: [ExtractedLeafBlock] = []
        var utf16Offset = 0

        func closeTop(endUTF16: Int) {
            guard let popped = openStack.popLast() else { return }
            guard popped.isBlock, endUTF16 > popped.startUTF16 else { return }
            let range = NSRange(location: popped.startUTF16, length: endUTF16 - popped.startUTF16)
            let rawHTML = ns.substring(with: range)
            let plainText = extractPlainText(from: rawHTML)
            guard !plainText.isEmpty else { return }
            for idx in openStack.indices where openStack[idx].isBlock {
                openStack[idx].hasNonEmptyChildBlock = true
            }
            if !popped.hasNonEmptyChildBlock {
                recorded.append(ExtractedLeafBlock(
                    tagName: popped.tagName,
                    range: range,
                    rawHTML: rawHTML,
                    plainText: plainText
                ))
            }
        }

        for token in tokens {
            let tokenLen = (token.raw as NSString).length
            defer { utf16Offset += tokenLen }

            guard case let .markup(_, tagName?, isClosing, isSelfClosing) = token else {
                continue
            }

            if !excludedStack.isEmpty {
                if isClosing {
                    if let idx = excludedStack.lastIndex(of: tagName) {
                        excludedStack.remove(at: idx)
                    }
                } else if !isSelfClosing && !voidTags.contains(tagName) && excludedTags.contains(tagName) {
                    excludedStack.append(tagName)
                }
                continue
            }

            if !isClosing && !isSelfClosing && excludedTags.contains(tagName) {
                excludedStack.append(tagName)
                continue
            }

            if isSelfClosing || voidTags.contains(tagName) {
                continue
            }

            if !isClosing {
                // Handle HTML implicit closing for consecutive unclosed <p> or <li> elements.
                if (tagName == "p" || tagName == "li"), openStack.last?.tagName == tagName {
                    closeTop(endUTF16: utf16Offset)
                }
                let isBlock = blockTags.contains(tagName)
                openStack.append(OpenElement(
                    tagName: tagName,
                    startUTF16: utf16Offset,
                    isBlock: isBlock,
                    hasNonEmptyChildBlock: false
                ))
            } else if let matchIdx = openStack.lastIndex(where: { $0.tagName == tagName }) {
                while openStack.count - 1 > matchIdx {
                    closeTop(endUTF16: utf16Offset)
                }
                closeTop(endUTF16: utf16Offset + tokenLen)
            }
        }

        while !openStack.isEmpty {
            closeTop(endUTF16: utf16Offset)
        }

        recorded.sort { $0.range.location < $1.range.location }
        return recorded
    }

    private static func extractPlainText(from blockHTML: String) -> String {
        let tokens = HTMLTranslationPlan.tokenize(blockHTML)
        var out = String()
        var skippedStack: [String] = []
        let skipTags: Set<String> = ["script", "style", "noscript"]

        for token in tokens {
            switch token {
            case let .markup(_, tagName, isClosing, isSelfClosing):
                if let tagName {
                    if skipTags.contains(tagName) {
                        if isClosing {
                            if let idx = skippedStack.lastIndex(of: tagName) {
                                skippedStack.remove(at: idx)
                            }
                        } else if !isSelfClosing {
                            skippedStack.append(tagName)
                        }
                    } else if tagName == "br" && skippedStack.isEmpty {
                        out.append(" ")
                    }
                }
            case let .rawText(raw):
                guard skippedStack.isEmpty else { continue }
                out.append(HTMLTranslationPlan.decodeSinglePassEntities(raw))
            }
        }

        return HTMLTranslationPlan.collapseWhitespace(out).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
