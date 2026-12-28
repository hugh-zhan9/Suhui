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

    public struct InlineMarkup: Sendable, Equatable {
        public let id: Int
        public let openHTML: String
        public let closeHTML: String

        public init(id: Int, openHTML: String, closeHTML: String) {
            self.id = id
            self.openHTML = openHTML
            self.closeHTML = closeHTML
        }
    }

    public struct Batch: Sendable, Equatable {
        public let unitIndices: [Int]
        public let texts: [String]
        public let hasInlineCode: Bool
        public let hasInlineMarkup: Bool
        public let plainText: String
        public let previousParagraph: String?

        public init(
            unitIndices: [Int],
            texts: [String],
            hasInlineCode: Bool = false,
            hasInlineMarkup: Bool = false,
            plainText: String = "",
            previousParagraph: String? = nil
        ) {
            self.unitIndices = unitIndices
            self.texts = texts
            self.hasInlineCode = hasInlineCode
            self.hasInlineMarkup = hasInlineMarkup
            self.plainText = plainText
            self.previousParagraph = previousParagraph
        }
    }

    public static let inlineCodeErrorMessage = "译文缺少或损坏了原文中的行内代码标记"

    private static let largeParagraphCharacters = 2_000
    private static let maxInlineCodeUTF16Length = 160
    private static let maxFoldableInlineElementUTF16Length = 1_500
    private static let maxPreviousParagraphCharacters = 400

    private static let foldableInlineTags: Set<String> = [
        "a", "abbr", "b", "bdi", "bdo", "cite", "data", "del", "dfn", "em",
        "i", "ins", "kbd", "mark", "q", "s", "samp", "small", "span", "strong",
        "sub", "sup", "time", "u", "var",
    ]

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
    private static let strayMarkupTagRegex = try! NSRegularExpression(
        pattern: #"<\/?m\b"#,
        options: [.caseInsensitive]
    )
    private static let markupOpenTagRegex = try! NSRegularExpression(
        pattern: #"<m\b[^>]*\bid=["']?(\d+)["']?[^>]*>"#,
        options: [.caseInsensitive]
    )
    private static let markupCloseTagRegex = try! NSRegularExpression(
        pattern: #"<\/m\s*>"#,
        options: [.caseInsensitive]
    )
    private static let markupAnyTagRegex = try! NSRegularExpression(
        pattern: #"<(?:m\b[^>]*|\/m\s*)>"#,
        options: [.caseInsensitive]
    )
    private static let markupIDAttrRegex = try! NSRegularExpression(
        pattern: #"\bid=["']?(\d+)["']?"#,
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
        case inlineMarkup(
            openHTML: String,
            closeHTML: String,
            children: [RunAtom],
            rawHTML: String,
            decodedText: String
        )

        var rawHTML: String {
            switch self {
            case let .text(raw, _): return raw
            case let .inlineCode(rawHTML, _): return rawHTML
            case let .inlineMarkup(_, _, _, rawHTML, _): return rawHTML
            }
        }
    }

    private struct MarkupTagSpan: Sendable {
        let range: NSRange
        let globalID: Int
        let isClosing: Bool
    }

    private struct Fragment: Sendable {
        let startOffset: Int
        let rawFallback: String
        let unitIndex: Int?
        let leadingWhitespace: String
        let trailingWhitespace: String
        let inlineCodes: [InlineCode]
        let inlineMarkups: [InlineMarkup]
        let hasLiteralMarkupTag: Bool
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
        let markupTags: [MarkupTagSpan]
        let topLevelRawSpans: [(range: NSRange, rawHTML: String)]
    }

    private let segments: [Segment]
    private let unitInlineCodes: [[InlineCode]]
    private let unitInlineMarkups: [[InlineMarkup]]
    private let unitHasLiteralMarkupTag: [Bool]
    public let units: [String]
    public let batches: [Batch]

    public init(html: String) {
        let tokens = Self.tokenize(html)

        var rawSegments: [Segment] = []
        var fragmentsBySegment: [Int: [Fragment]] = [:]
        var paragraphs: [[ParagraphSlice]] = []
        var currentParagraph: [ParagraphSlice] = []
        var currentRunAtoms: [RunAtom] = []

        func containsInlineCode(_ atoms: [RunAtom]) -> Bool {
            for atom in atoms {
                switch atom {
                case .inlineCode:
                    return true
                case let .inlineMarkup(_, _, children, _, _):
                    if containsInlineCode(children) { return true }
                case .text:
                    break
                }
            }
            return false
        }

        func containsInlineMarkup(_ atoms: [RunAtom]) -> Bool {
            atoms.contains {
                if case .inlineMarkup = $0 { return true }
                return false
            }
        }

        func proseMatches(_ atoms: [RunAtom], regex: NSRegularExpression) -> Bool {
            for atom in atoms {
                switch atom {
                case let .text(_, decoded):
                    let ns = decoded as NSString
                    if regex.firstMatch(in: decoded, range: NSRange(location: 0, length: ns.length)) != nil {
                        return true
                    }
                case let .inlineMarkup(_, _, children, _, _):
                    if proseMatches(children, regex: regex) { return true }
                case .inlineCode:
                    break
                }
            }
            return false
        }

        func flushRun() {
            guard !currentRunAtoms.isEmpty else { return }
            let hasInlineCode = containsInlineCode(currentRunAtoms)
            let hasInlineMarkup = containsInlineMarkup(currentRunAtoms)
            let hasLiteralCodeTag = proseMatches(currentRunAtoms, regex: Self.strayCodeTagRegex)
            let hasLiteralMarkupTag = proseMatches(currentRunAtoms, regex: Self.strayMarkupTagRegex)

            let unfoldCode = hasInlineCode && hasLiteralCodeTag
            let unfoldMarkup = hasInlineMarkup && (hasLiteralMarkupTag || hasLiteralCodeTag)

            if unfoldCode || unfoldMarkup {
                var bufferedAtoms: [RunAtom] = []

                func flushBuffered() {
                    guard !bufferedAtoms.isEmpty else { return }
                    var rawHTML = String()
                    for atom in bufferedAtoms { rawHTML.append(atom.rawHTML) }
                    let segIndex = rawSegments.count
                    rawSegments.append(.runSlot(rawHTML: rawHTML, fragments: []))
                    currentParagraph.append(ParagraphSlice(segmentIndex: segIndex, atoms: bufferedAtoms))
                    bufferedAtoms.removeAll(keepingCapacity: true)
                }

                func emitAtoms(_ atoms: [RunAtom]) {
                    for atom in atoms {
                        switch atom {
                        case .text:
                            bufferedAtoms.append(atom)
                        case let .inlineCode(rawHTML, _):
                            if unfoldCode {
                                flushBuffered()
                                rawSegments.append(.markup(rawHTML))
                            } else {
                                bufferedAtoms.append(atom)
                            }
                        case let .inlineMarkup(openHTML, closeHTML, children, _, _):
                            if unfoldMarkup {
                                flushBuffered()
                                rawSegments.append(.markup(openHTML))
                                emitAtoms(children)
                                flushBuffered()
                                rawSegments.append(.markup(closeHTML))
                            } else {
                                bufferedAtoms.append(atom)
                            }
                        }
                    }
                }

                emitAtoms(currentRunAtoms)
                flushBuffered()
            } else {
                var rawHTML = String()
                for atom in currentRunAtoms {
                    rawHTML.append(atom.rawHTML)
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
                    if let (codeAtom, nextIdx) = Self.tryParseFoldableInlineCode(tokens: tokens, startIndex: tokenIndex) {
                        currentRunAtoms.append(codeAtom)
                        tokenIndex = nextIdx
                        continue
                    }
                    // Non-foldable <code> (nested tags, empty, multi-line, or > 160 UTF-16 code units)
                    flushRun()
                    excludedStack.append("code")
                    rawSegments.append(.markup(raw))
                    tokenIndex += 1
                    continue
                }

                if excludedStack.isEmpty,
                   let tagName,
                   !isClosing,
                   !isSelfClosing,
                   !Self.voidTags.contains(tagName),
                   Self.foldableInlineTags.contains(tagName),
                   let (markupAtom, nextIdx) = Self.tryParseFoldableInlineElement(tokens: tokens, startIndex: tokenIndex) {
                    currentRunAtoms.append(markupAtom)
                    tokenIndex = nextIdx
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
        var builtUnitInlineMarkups: [[InlineMarkup]] = []
        var builtUnitHasLiteralMarkupTag: [Bool] = []
        var builtBatches: [Batch] = []
        var lastParagraphPlainText: String?

        for paragraph in paragraphs {
            var codeTable: [Int: InlineCode] = [:]
            var markupTable: [Int: InlineMarkup] = [:]
            var nextGlobalCodeID = 0
            var nextGlobalMarkupID = 0
            var serializedSlices: [SerializedSlice] = []
            serializedSlices.reserveCapacity(paragraph.count)
            var plainParts: [String] = []
            plainParts.reserveCapacity(paragraph.count)

            for slice in paragraph {
                var serialized = String()
                var spans: [(range: NSRange, globalID: Int)] = []
                var markupTags: [MarkupTagSpan] = []
                var topLevelRawSpans: [(range: NSRange, rawHTML: String)] = []
                var utf16Cursor = 0
                var plainSlice = String()

                func serializeAtoms(_ atoms: [RunAtom], isTopLevel: Bool) {
                    for atom in atoms {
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
                            let spanRange = NSRange(location: utf16Cursor, length: markerLen)
                            spans.append((spanRange, gid))
                            if isTopLevel {
                                topLevelRawSpans.append((spanRange, rawHTML))
                            }
                            serialized.append(marker)
                            utf16Cursor += markerLen
                            plainSlice.append(decodedText)
                        case let .inlineMarkup(openHTML, closeHTML, children, rawHTML, _):
                            let mid = nextGlobalMarkupID
                            nextGlobalMarkupID += 1
                            markupTable[mid] = InlineMarkup(id: mid, openHTML: openHTML, closeHTML: closeHTML)
                            let startCursor = utf16Cursor
                            let openMarker = "<m id=\"\(mid)\">"
                            let openLen = (openMarker as NSString).length
                            markupTags.append(MarkupTagSpan(
                                range: NSRange(location: utf16Cursor, length: openLen),
                                globalID: mid,
                                isClosing: false
                            ))
                            serialized.append(openMarker)
                            utf16Cursor += openLen

                            serializeAtoms(children, isTopLevel: false)

                            let closeMarker = "</m>"
                            let closeLen = (closeMarker as NSString).length
                            markupTags.append(MarkupTagSpan(
                                range: NSRange(location: utf16Cursor, length: closeLen),
                                globalID: mid,
                                isClosing: true
                            ))
                            serialized.append(closeMarker)
                            utf16Cursor += closeLen

                            if isTopLevel {
                                topLevelRawSpans.append((
                                    NSRange(location: startCursor, length: utf16Cursor - startCursor),
                                    rawHTML
                                ))
                            }
                        }
                    }
                }

                serializeAtoms(slice.atoms, isTopLevel: true)

                serializedSlices.append(SerializedSlice(
                    segmentIndex: slice.segmentIndex,
                    serialized: serialized,
                    codeSpans: spans,
                    markupTags: markupTags,
                    topLevelRawSpans: topLevelRawSpans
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
                var batchHasInlineMarkup = false
                var batchPlainParts: [String] = []
                var remaining = (part as NSString).length

                while remaining > 0, sliceIndex < serializedSlices.count {
                    let sSlice = serializedSlices[sliceIndex]
                    let sliceNS = sSlice.serialized as NSString
                    let available = sliceNS.length - sliceOffset
                    let take = min(remaining, available)
                    let chunkRange = NSRange(location: sliceOffset, length: take)
                    let chunk = sliceNS.substring(with: chunkRange)
                    let chunkEnd = sliceOffset + take

                    let chunkCodeSpans: [(range: NSRange, globalID: Int)] = sSlice.codeSpans.compactMap { span in
                        let spanEnd = span.range.location + span.range.length
                        guard span.range.location >= sliceOffset, spanEnd <= chunkEnd else { return nil }
                        return (NSRange(location: span.range.location - sliceOffset, length: span.range.length), span.globalID)
                    }
                    let chunkMarkupTags: [MarkupTagSpan] = sSlice.markupTags.compactMap { tag in
                        let tagEnd = tag.range.location + tag.range.length
                        guard tag.range.location >= sliceOffset, tagEnd <= chunkEnd else { return nil }
                        return MarkupTagSpan(
                            range: NSRange(location: tag.range.location - sliceOffset, length: tag.range.length),
                            globalID: tag.globalID,
                            isClosing: tag.isClosing
                        )
                    }
                    let chunkTopLevelRawSpans: [(range: NSRange, rawHTML: String)] = sSlice.topLevelRawSpans.compactMap { span in
                        let spanEnd = span.range.location + span.range.length
                        guard span.range.location >= sliceOffset, spanEnd <= chunkEnd else { return nil }
                        return (NSRange(location: span.range.location - sliceOffset, length: span.range.length), span.rawHTML)
                    }

                    batchPlainParts.append(Self.plainTextFromChunk(
                        chunk,
                        codeSpans: chunkCodeSpans,
                        markupTags: chunkMarkupTags,
                        table: codeTable
                    ))
                    let rawFallback = Self.restoreOriginalHTML(chunk, topLevelRawSpans: chunkTopLevelRawSpans)

                    let (leading, trimmed, trailing) = Self.splitWhitespace(chunk)
                    let leadingUTF16Len = (leading as NSString).length
                    let trimmedUTF16Len = (trimmed as NSString).length

                    let trimmedCodeSpans: [(range: NSRange, globalID: Int)] = chunkCodeSpans.compactMap { span in
                        let localStart = span.range.location - leadingUTF16Len
                        guard localStart >= 0, localStart + span.range.length <= trimmedUTF16Len else { return nil }
                        return (NSRange(location: localStart, length: span.range.length), span.globalID)
                    }
                    let trimmedMarkupTags: [MarkupTagSpan] = chunkMarkupTags.compactMap { tag in
                        let localStart = tag.range.location - leadingUTF16Len
                        guard localStart >= 0, localStart + tag.range.length <= trimmedUTF16Len else { return nil }
                        return MarkupTagSpan(
                            range: NSRange(location: localStart, length: tag.range.length),
                            globalID: tag.globalID,
                            isClosing: tag.isClosing
                        )
                    }

                    let markerRanges = (trimmedCodeSpans.map(\.range) + trimmedMarkupTags.map(\.range))
                        .sorted { $0.location < $1.location }
                    let proseOnly = Self.removeSpans(from: trimmed, spans: markerRanges)
                    if Self.containsTranslatableCharacter(proseOnly) {
                        let proseNS = proseOnly as NSString
                        let literalMarkup = Self.strayMarkupTagRegex.firstMatch(
                            in: proseOnly,
                            range: NSRange(location: 0, length: proseNS.length)
                        ) != nil
                        let (unitText, localInlineCodes, localInlineMarkups) = Self.reindexPlaceholders(
                            in: trimmed,
                            codeSpans: trimmedCodeSpans,
                            markupTags: trimmedMarkupTags,
                            codeTable: codeTable,
                            markupTable: markupTable
                        )
                        let unitIdx = builtUnits.count
                        builtUnits.append(unitText)
                        builtUnitInlineCodes.append(localInlineCodes)
                        builtUnitInlineMarkups.append(localInlineMarkups)
                        builtUnitHasLiteralMarkupTag.append(literalMarkup)
                        batchIndices.append(unitIdx)
                        batchTexts.append(unitText)
                        if !localInlineCodes.isEmpty {
                            batchHasInlineCode = true
                        }
                        if !localInlineMarkups.isEmpty {
                            batchHasInlineMarkup = true
                        }
                        fragmentsBySegment[sSlice.segmentIndex, default: []].append(Fragment(
                            startOffset: sliceOffset,
                            rawFallback: rawFallback,
                            unitIndex: unitIdx,
                            leadingWhitespace: leading,
                            trailingWhitespace: trailing,
                            inlineCodes: localInlineCodes,
                            inlineMarkups: localInlineMarkups,
                            hasLiteralMarkupTag: literalMarkup
                        ))
                    } else {
                        fragmentsBySegment[sSlice.segmentIndex, default: []].append(Fragment(
                            startOffset: sliceOffset,
                            rawFallback: rawFallback,
                            unitIndex: nil,
                            leadingWhitespace: "",
                            trailingWhitespace: "",
                            inlineCodes: [],
                            inlineMarkups: [],
                            hasLiteralMarkupTag: false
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
                        hasInlineMarkup: batchHasInlineMarkup,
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
        self.unitInlineMarkups = builtUnitInlineMarkups
        self.unitHasLiteralMarkupTag = builtUnitHasLiteralMarkupTag
        self.units = builtUnits
        self.batches = builtBatches
    }

    public func inlineCodes(forUnitAt unitIndex: Int) -> [InlineCode] {
        guard unitInlineCodes.indices.contains(unitIndex) else { return [] }
        return unitInlineCodes[unitIndex]
    }

    public func inlineMarkups(forUnitAt unitIndex: Int) -> [InlineMarkup] {
        guard unitInlineMarkups.indices.contains(unitIndex) else { return [] }
        return unitInlineMarkups[unitIndex]
    }

    @discardableResult
    public func validateTranslatedUnit(_ translated: String, at unitIndex: Int) throws -> String {
        let codes = unitInlineCodes.indices.contains(unitIndex) ? unitInlineCodes[unitIndex] : []
        let markups = unitInlineMarkups.indices.contains(unitIndex) ? unitInlineMarkups[unitIndex] : []
        let preserveLiteral = unitHasLiteralMarkupTag.indices.contains(unitIndex) ? unitHasLiteralMarkupTag[unitIndex] : false
        return try Self.rebuildTranslatedUnit(
            translated,
            inlineCodes: codes,
            inlineMarkups: markups,
            preserveLiteralMarkupTags: preserveLiteral
        )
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
                        let rendered = try Self.rebuildTranslatedUnit(
                            translated,
                            inlineCodes: fragment.inlineCodes,
                            inlineMarkups: fragment.inlineMarkups,
                            preserveLiteralMarkupTags: fragment.hasLiteralMarkupTag
                        )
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
                       let rendered = try? Self.rebuildTranslatedUnit(
                           translated,
                           inlineCodes: fragment.inlineCodes,
                           inlineMarkups: fragment.inlineMarkups,
                           preserveLiteralMarkupTags: fragment.hasLiteralMarkupTag
                       ) {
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

    // MARK: - Inline Code & Markup Parsing, Restoration & Validation

    private static func tryParseFoldableInlineCode(
        tokens: [Token],
        startIndex: Int
    ) -> (atom: RunAtom, nextIndex: Int)? {
        guard startIndex + 2 < tokens.count,
              case let .markup(openRaw, "code", false, false) = tokens[startIndex],
              case let .rawText(codeRaw) = tokens[startIndex + 1],
              case let .markup(closeRaw, "code", true, _) = tokens[startIndex + 2] else {
            return nil
        }
        let decoded = decodeSinglePassEntities(codeRaw)
        let utf16Length = (decoded as NSString).length
        guard !decoded.isEmpty,
              !decoded.contains("\n"),
              !decoded.contains("\r"),
              utf16Length <= maxInlineCodeUTF16Length else {
            return nil
        }
        return (.inlineCode(rawHTML: openRaw + codeRaw + closeRaw, decodedText: decoded), startIndex + 3)
    }

    private static func tryParseFoldableInlineElement(
        tokens: [Token],
        startIndex: Int
    ) -> (atom: RunAtom, nextIndex: Int)? {
        guard startIndex < tokens.count,
              case let .markup(openHTML, tag?, false, false) = tokens[startIndex],
              foldableInlineTags.contains(tag),
              !voidTags.contains(tag) else {
            return nil
        }

        var children: [RunAtom] = []
        var rawBody = String()
        var decodedInnerText = String()
        var idx = startIndex + 1

        while idx < tokens.count {
            switch tokens[idx] {
            case let .rawText(raw):
                let decoded = decodeSinglePassEntities(raw)
                let ns = decoded as NSString
                if blankLineRegex.firstMatch(in: decoded, range: NSRange(location: 0, length: ns.length)) != nil {
                    return nil
                }
                if !decoded.isEmpty {
                    children.append(.text(raw: raw, decoded: decoded))
                    rawBody.append(raw)
                    decodedInnerText.append(decoded)
                    if (decodedInnerText as NSString).length > maxFoldableInlineElementUTF16Length {
                        return nil
                    }
                }
                idx += 1

            case let .markup(raw, childTag, isClosing, isSelfClosing):
                if isClosing, childTag == tag {
                    let trimmed = decodedInnerText.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty,
                          (decodedInnerText as NSString).length <= maxFoldableInlineElementUTF16Length else {
                        return nil
                    }
                    let atom = RunAtom.inlineMarkup(
                        openHTML: openHTML,
                        closeHTML: raw,
                        children: children,
                        rawHTML: openHTML + rawBody + raw,
                        decodedText: decodedInnerText
                    )
                    return (atom, idx + 1)
                }

                guard !isClosing, !isSelfClosing, let childTag else {
                    return nil
                }

                if childTag == "code" {
                    guard let (codeAtom, nextIdx) = tryParseFoldableInlineCode(tokens: tokens, startIndex: idx),
                          case let .inlineCode(codeRawHTML, codeDecoded) = codeAtom else {
                        return nil
                    }
                    children.append(codeAtom)
                    rawBody.append(codeRawHTML)
                    decodedInnerText.append(codeDecoded)
                    if (decodedInnerText as NSString).length > maxFoldableInlineElementUTF16Length {
                        return nil
                    }
                    idx = nextIdx
                    continue
                }

                if foldableInlineTags.contains(childTag), !voidTags.contains(childTag),
                   let (nestedAtom, nextIdx) = tryParseFoldableInlineElement(tokens: tokens, startIndex: idx),
                   case let .inlineMarkup(_, _, _, nestedRaw, nestedDecoded) = nestedAtom {
                    children.append(nestedAtom)
                    rawBody.append(nestedRaw)
                    decodedInnerText.append(nestedDecoded)
                    if (decodedInnerText as NSString).length > maxFoldableInlineElementUTF16Length {
                        return nil
                    }
                    idx = nextIdx
                    continue
                }

                return nil
            }
        }

        return nil
    }

    static func rebuildTranslatedUnit(
        _ translated: String,
        inlineCodes: [InlineCode],
        inlineMarkups: [InlineMarkup] = [],
        preserveLiteralMarkupTags: Bool = false
    ) throws -> String {
        let codeReplacements = try resolveInlineCodeReplacements(in: translated, inlineCodes: inlineCodes)
        if inlineMarkups.isEmpty && preserveLiteralMarkupTags {
            return spliceResolvedInlineCodes(in: translated, replacements: codeReplacements)
        }
        return reconstructInlineMarkups(
            in: translated,
            codeReplacements: codeReplacements,
            inlineMarkups: inlineMarkups
        )
    }

    private static func resolveInlineCodeReplacements(
        in translated: String,
        inlineCodes: [InlineCode]
    ) throws -> [(range: NSRange, rawHTML: String)] {
        guard !inlineCodes.isEmpty else {
            return []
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

            let outside = removeSpans(from: translated, spans: resolved.map(\.range))
            let outsideNS = outside as NSString
            if strayCodeTagRegex.firstMatch(in: outside, range: NSRange(location: 0, length: outsideNS.length)) != nil {
                throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
            }

            return resolved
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
            return matched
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
                        return matched
                    }
                }
            }
        }

        throw LocalTranslationError.invalidResponse(inlineCodeErrorMessage)
    }

    private static func reconstructInlineMarkups(
        in translated: String,
        codeReplacements: [(range: NSRange, rawHTML: String)],
        inlineMarkups: [InlineMarkup]
    ) -> String {
        enum EventKind {
            case code(String)
            case openMarkup(Int?)
            case closeMarkup
        }
        struct Event {
            let range: NSRange
            let kind: EventKind
        }

        let ns = translated as NSString
        let fullRange = NSRange(location: 0, length: ns.length)

        var events: [Event] = codeReplacements.map { Event(range: $0.range, kind: .code($0.rawHTML)) }
        let tagMatches = markupAnyTagRegex.matches(in: translated, range: fullRange)
        for match in tagMatches {
            let r = match.range
            let overlapsCode = codeReplacements.contains { NSIntersectionRange($0.range, r).length > 0 }
            if overlapsCode { continue }

            let rawTag = ns.substring(with: r)
            if markupCloseTagRegex.firstMatch(in: rawTag, range: NSRange(location: 0, length: (rawTag as NSString).length)) != nil {
                events.append(Event(range: r, kind: .closeMarkup))
            } else {
                let tagNS = rawTag as NSString
                let idMatch = markupIDAttrRegex.firstMatch(in: rawTag, range: NSRange(location: 0, length: tagNS.length))
                let parsedID = idMatch.flatMap { Int(tagNS.substring(with: $0.range(at: 1))) }
                events.append(Event(range: r, kind: .openMarkup(parsedID)))
            }
        }

        events.sort { $0.range.location < $1.range.location }

        var out = String()
        var cursor = 0
        var openStack: [Int?] = []

        for event in events {
            if event.range.location > cursor {
                let prose = ns.substring(with: NSRange(location: cursor, length: event.range.location - cursor))
                out.append(escapeHTMLText(prose))
            }
            switch event.kind {
            case let .code(rawHTML):
                out.append(rawHTML)
            case let .openMarkup(maybeID):
                if let id = maybeID,
                   id >= 0,
                   id < inlineMarkups.count,
                   !openStack.contains(id) {
                    out.append(inlineMarkups[id].openHTML)
                    openStack.append(id)
                } else {
                    // Push nil placeholder so its closing </m> does not close an enclosing valid tag.
                    openStack.append(nil)
                }
            case .closeMarkup:
                if let poppedEntry = openStack.popLast(), let poppedID = poppedEntry {
                    out.append(inlineMarkups[poppedID].closeHTML)
                }
            }
            cursor = event.range.location + event.range.length
        }

        if cursor < ns.length {
            let tail = ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
            out.append(escapeHTMLText(tail))
        }

        while let poppedEntry = openStack.popLast() {
            if let poppedID = poppedEntry {
                out.append(inlineMarkups[poppedID].closeHTML)
            }
        }

        return out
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

        let protectedRanges = findProtectedPlaceholderRanges(in: text)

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

    private static func findProtectedPlaceholderRanges(in text: String) -> [NSRange] {
        let total = (text as NSString).length
        let fullRange = NSRange(location: 0, length: total)
        let codeMatches = anyCodeTagRegex.matches(in: text, range: fullRange).map(\.range)
        let openMatches = markupOpenTagRegex.matches(in: text, range: fullRange).map(\.range)
        let closeMatches = markupCloseTagRegex.matches(in: text, range: fullRange).map(\.range)

        if openMatches.isEmpty && closeMatches.isEmpty {
            return codeMatches
        }

        enum TagEvent {
            case code(NSRange)
            case openM(NSRange)
            case closeM(NSRange)
            var range: NSRange {
                switch self {
                case let .code(r), let .openM(r), let .closeM(r): return r
                }
            }
        }

        var events: [TagEvent] = codeMatches.map { .code($0) }
        for r in openMatches where !codeMatches.contains(where: { NSIntersectionRange($0, r).length > 0 }) {
            events.append(.openM(r))
        }
        for r in closeMatches where !codeMatches.contains(where: { NSIntersectionRange($0, r).length > 0 }) {
            events.append(.closeM(r))
        }
        events.sort { $0.range.location < $1.range.location }

        var protected: [NSRange] = []
        var markupStartStack: [Int] = []
        for event in events {
            switch event {
            case let .code(r):
                if markupStartStack.isEmpty {
                    protected.append(r)
                }
            case let .openM(r):
                markupStartStack.append(r.location)
            case let .closeM(r):
                if let start = markupStartStack.popLast(), markupStartStack.isEmpty {
                    protected.append(NSRange(location: start, length: (r.location + r.length) - start))
                }
            }
        }
        return protected
    }

    private static func plainTextFromChunk(
        _ chunk: String,
        codeSpans: [(range: NSRange, globalID: Int)],
        markupTags: [MarkupTagSpan],
        table: [Int: InlineCode]
    ) -> String {
        guard !codeSpans.isEmpty || !markupTags.isEmpty else { return chunk }
        enum SpanKind {
            case code(Int)
            case markupTag
        }
        var items: [(range: NSRange, kind: SpanKind)] = codeSpans.map { ($0.range, .code($0.globalID)) }
        items.append(contentsOf: markupTags.map { ($0.range, .markupTag) })
        items.sort { $0.range.location < $1.range.location }

        let ns = chunk as NSString
        var out = String()
        var cursor = 0
        for item in items {
            if item.range.location > cursor {
                out.append(ns.substring(with: NSRange(location: cursor, length: item.range.location - cursor)))
            }
            if case let .code(gid) = item.kind, let code = table[gid] {
                out.append(code.text)
            }
            cursor = item.range.location + item.range.length
        }
        if cursor < ns.length {
            out.append(ns.substring(with: NSRange(location: cursor, length: ns.length - cursor)))
        }
        return out
    }

    private static func restoreOriginalHTML(
        _ chunk: String,
        topLevelRawSpans: [(range: NSRange, rawHTML: String)]
    ) -> String {
        guard !topLevelRawSpans.isEmpty else { return escapeHTMLText(chunk) }
        let ns = chunk as NSString
        var out = String()
        var cursor = 0
        for span in topLevelRawSpans {
            if span.range.location > cursor {
                let text = ns.substring(with: NSRange(location: cursor, length: span.range.location - cursor))
                out.append(escapeHTMLText(text))
            }
            out.append(span.rawHTML)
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

    private static func reindexPlaceholders(
        in trimmed: String,
        codeSpans: [(range: NSRange, globalID: Int)],
        markupTags: [MarkupTagSpan],
        codeTable: [Int: InlineCode],
        markupTable: [Int: InlineMarkup]
    ) -> (unitText: String, inlineCodes: [InlineCode], inlineMarkups: [InlineMarkup]) {
        guard !codeSpans.isEmpty || !markupTags.isEmpty else { return (trimmed, [], []) }

        enum PlaceholderEvent {
            case code(range: NSRange, globalID: Int)
            case markup(MarkupTagSpan)
            var range: NSRange {
                switch self {
                case let .code(range, _): return range
                case let .markup(tag): return tag.range
                }
            }
        }

        var events: [PlaceholderEvent] = codeSpans.map { .code(range: $0.range, globalID: $0.globalID) }
        events.append(contentsOf: markupTags.map { .markup($0) })
        events.sort { $0.range.location < $1.range.location }

        let ns = trimmed as NSString
        var out = String()
        var localCodes: [InlineCode] = []
        var localMarkups: [InlineMarkup] = []
        localCodes.reserveCapacity(codeSpans.count)
        var cursor = 0

        for event in events {
            if event.range.location > cursor {
                out.append(ns.substring(with: NSRange(location: cursor, length: event.range.location - cursor)))
            }
            switch event {
            case let .code(_, globalID):
                if let orig = codeTable[globalID] {
                    let localID = localCodes.count
                    localCodes.append(InlineCode(id: localID, rawHTML: orig.rawHTML, text: orig.text))
                    out.append("<code id=\"\(localID)\">\(escapeHTMLText(orig.text))</code>")
                }
            case let .markup(tag):
                if tag.isClosing {
                    out.append("</m>")
                } else if let orig = markupTable[tag.globalID] {
                    let localID = localMarkups.count
                    localMarkups.append(InlineMarkup(id: localID, openHTML: orig.openHTML, closeHTML: orig.closeHTML))
                    out.append("<m id=\"\(localID)\">")
                }
            }
            cursor = event.range.location + event.range.length
        }

        if cursor < ns.length {
            out.append(ns.substring(with: NSRange(location: cursor, length: ns.length - cursor)))
        }
        return (out, localCodes, localMarkups)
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
