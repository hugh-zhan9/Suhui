import Foundation

public struct TokenSpan: Sendable, Equatable {
    public let text: String
    public let normalized: String
    public let range: Range<String.Index>
    public let utf16Start: Int
    public let utf16End: Int

    public init(
        text: String,
        normalized: String,
        range: Range<String.Index>,
        utf16Start: Int,
        utf16End: Int
    ) {
        self.text = text
        self.normalized = normalized
        self.range = range
        self.utf16Start = utf16Start
        self.utf16End = utf16End
    }
}

public struct VocabEchoTarget: Sendable, Equatable {
    public let vocabId: String
    public let lang: String
    public let term: String
    public let lemma: String

    public init(vocabId: String, lang: String = "en", term: String, lemma: String) {
        self.vocabId = vocabId
        self.lang = lang
        self.term = term
        self.lemma = lemma
    }
}

public struct VocabEchoMatch: Sendable, Equatable {
    public let vocabId: String
    public let lemma: String
    public let matchedText: String
    public let range: Range<String.Index>
    public let utf16Start: Int
    public let utf16End: Int

    public init(
        vocabId: String,
        lemma: String,
        matchedText: String,
        range: Range<String.Index>,
        utf16Start: Int,
        utf16End: Int
    ) {
        self.vocabId = vocabId
        self.lemma = lemma
        self.matchedText = matchedText
        self.range = range
        self.utf16Start = utf16Start
        self.utf16End = utf16End
    }
}

public struct ParsedEcdictExchange: Sendable, Equatable {
    public struct InflectedForm: Sendable, Equatable {
        public let type: String
        public let word: String

        public init(type: String, word: String) {
            self.type = type
            self.word = word
        }
    }

    public let lemma: String?
    public let formCodes: String?
    public let forms: [InflectedForm]

    public init(lemma: String? = nil, formCodes: String? = nil, forms: [InflectedForm] = []) {
        self.lemma = lemma
        self.formCodes = formCodes
        self.forms = forms
    }
}

public protocol LanguageTokenizer: Sendable {
    var lang: String { get }
    func normalize(_ input: String) -> String
    func tokenize(_ text: String) -> [TokenSpan]
    func expandContractions(_ input: String) -> [String]
    func lemmatizeCandidates(_ word: String, lookupLemma: ((String) -> String?)?) -> [String]
    func lemmatize(_ word: String, lookupLemma: ((String) -> String?)?) -> String
}

public struct EnglishTokenizer: LanguageTokenizer, Sendable {
    public static let shared = EnglishTokenizer()
    public let lang = "en"

    public init() {}

    /// Normalize an ISO language code or BCP-47 tag into its primary lowercase subtag
    /// (e.g. `"en-US"` -> `"en"`, `"JA"` -> `"ja"`).
    public static func normalizeLanguageCode(_ lang: String) -> String {
        let cleaned = lang
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
        guard !cleaned.isEmpty else { return "en" }
        return cleaned.split(separator: "-", maxSplits: 1).first.map(String.init) ?? cleaned
    }

    /// ECDICT `sw` (strip-word) key: lowercase ASCII alphanumeric characters only.
    public static func stripWord(_ word: String) -> String {
        var result = String()
        result.reserveCapacity(word.count)
        for scalar in word.unicodeScalars {
            let v = scalar.value
            if v >= 0x41 && v <= 0x5A {
                result.unicodeScalars.append(UnicodeScalar(v + 32)!)
            } else if (v >= 0x61 && v <= 0x7A) || (v >= 0x30 && v <= 0x39) {
                result.unicodeScalars.append(scalar)
            }
        }
        return result
    }

    /// Parse an ECDICT `exchange` string such as:
    /// - `"d:perceived/p:perceived/3:perceives/i:perceiving"`
    /// - `"0:run/1:p"`
    public static func parseEcdictExchange(_ exchange: String?) -> ParsedEcdictExchange {
        guard let exchange, !exchange.isEmpty else { return ParsedEcdictExchange() }
        var lemma: String?
        var formCodes: String?
        var forms: [ParsedEcdictExchange.InflectedForm] = []

        for part in exchange.split(separator: "/") {
            guard let colonIndex = part.firstIndex(of: ":"), colonIndex > part.startIndex else { continue }
            let code = part[..<colonIndex].trimmingCharacters(in: .whitespacesAndNewlines)
            let value = part[part.index(after: colonIndex)...].trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty else { continue }
            if code == "0" {
                lemma = value.lowercased()
            } else if code == "1" {
                formCodes = value
            } else if Self.exchangeFormCodes.contains(code) {
                forms.append(.init(type: code, word: value.lowercased()))
            }
        }
        return ParsedEcdictExchange(lemma: lemma, formCodes: formCodes, forms: forms)
    }

    public func normalize(_ input: String) -> String {
        var cleaned = input
            .replacingOccurrences(of: #"[\u200B-\u200D\uFEFF\u00AD]"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"[\u2018\u2019\u2032`]"#, with: "'", options: .regularExpression)
            .replacingOccurrences(of: #"[\u201C\u201D\u2033]"#, with: "\"", options: .regularExpression)
            .replacingOccurrences(of: #"[\u2013\u2014]"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"^[^A-Za-z0-9]+|[^A-Za-z0-9']+$"#, with: "", options: .regularExpression)

        if cleaned.hasSuffix("'") {
            while cleaned.hasSuffix("'") { cleaned.removeLast() }
            if cleaned.last == "s" || cleaned.last == "S" {
                cleaned.append("'")
            }
        }

        return cleaned
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .lowercased()
    }

    public func tokenize(_ text: String) -> [TokenSpan] {
        guard !text.isEmpty else { return [] }
        let nsText = text as NSString
        let matches = Self.englishTokenRegex.matches(
            in: text,
            range: NSRange(location: 0, length: nsText.length)
        )
        var tokens: [TokenSpan] = []
        tokens.reserveCapacity(matches.count)
        for match in matches {
            guard let swiftRange = Range(match.range, in: text) else { continue }
            let raw = String(text[swiftRange])
            let normalized = normalize(raw)
            guard !normalized.isEmpty else { continue }
            tokens.append(TokenSpan(
                text: raw,
                normalized: normalized,
                range: swiftRange,
                utf16Start: match.range.location,
                utf16End: NSMaxRange(match.range)
            ))
        }
        return tokens
    }

    public func expandContractions(_ input: String) -> [String] {
        let normalized = normalize(input)
        guard !normalized.isEmpty else { return [] }

        if let direct = Self.englishContractions[normalized] {
            return direct
        }
        if normalized.hasSuffix("n't"), normalized.count > 3 {
            return [String(normalized.dropLast(3)), "not"]
        }
        if normalized.hasSuffix("'re"), normalized.count > 3 {
            return [String(normalized.dropLast(3)), "be"]
        }
        if normalized.hasSuffix("'ve"), normalized.count > 3 {
            return [String(normalized.dropLast(3)), "have"]
        }
        if normalized.hasSuffix("'ll"), normalized.count > 3 {
            return [String(normalized.dropLast(3)), "will"]
        }
        if normalized.hasSuffix("'m"), normalized.count > 2 {
            return [String(normalized.dropLast(2)), "be"]
        }
        if normalized.hasSuffix("'d"), normalized.count > 2 {
            return [String(normalized.dropLast(2)), "would"]
        }
        if normalized.hasSuffix("'s"), normalized.count > 2 {
            return [String(normalized.dropLast(2))]
        }
        if normalized.hasSuffix("s'"), normalized.count > 2 {
            return [String(normalized.dropLast(1))]
        }
        return [normalized]
    }

    public func lemmatizeCandidates(
        _ word: String,
        lookupLemma: ((String) -> String?)? = nil
    ) -> [String] {
        let normalized = normalize(word)
        guard !normalized.isEmpty else { return [] }

        var candidates: [String] = []
        func pushUnique(_ value: String?) {
            guard let value else { return }
            let cleaned = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !cleaned.isEmpty, !candidates.contains(cleaned) else { return }
            candidates.append(cleaned)
        }

        // 1. Authoritative lookup table (e.g. ECDICT lemmas table)
        if let fromTable = lookupLemma?(normalized) {
            pushUnique(fromTable)
        }

        // 2. Multi-word phrasal verb / noun phrases (e.g. "ran out" -> "run out")
        if normalized.contains(" ") {
            let parts = normalized.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
            if let first = parts.first, parts.count >= 2 {
                let tail = parts.dropFirst().joined(separator: " ")
                if let firstFromTable = lookupLemma?(first), firstFromTable != first {
                    pushUnique("\(firstFromTable) \(tail)")
                }
                for headCandidate in generateSingleWordRuleCandidates(first) {
                    pushUnique("\(headCandidate) \(tail)")
                }
                if let last = parts.last {
                    let prefix = parts.dropLast().joined(separator: " ")
                    if let lastFromTable = lookupLemma?(last), lastFromTable != last {
                        pushUnique("\(prefix) \(lastFromTable)")
                    }
                    for tailCandidate in generateSingleWordRuleCandidates(last) {
                        pushUnique("\(prefix) \(tailCandidate)")
                    }
                }
            }
            pushUnique(normalized)
            return candidates
        }

        // 3. Possessive-stripped table lookup ("flywheel's" -> "flywheel", "teachers'" -> "teacher")
        if normalized.hasSuffix("'s") {
            let stripped = String(normalized.dropLast(2))
            if !stripped.isEmpty {
                if let fromTable = lookupLemma?(stripped) {
                    pushUnique(fromTable)
                }
                pushUnique(stripped)
            }
        } else if normalized.hasSuffix("s'") {
            let stripped = String(normalized.dropLast(1))
            if !stripped.isEmpty {
                if let fromTable = lookupLemma?(stripped) {
                    pushUnique(fromTable)
                }
                for nested in generateSingleWordRuleCandidates(stripped) {
                    if let chained = lookupLemma?(nested) {
                        pushUnique(chained)
                    }
                    pushUnique(nested)
                }
                pushUnique(stripped)
            }
        }

        // 4. Irregular + morphological suffix fallback
        for candidate in generateSingleWordRuleCandidates(normalized) {
            if let chained = lookupLemma?(candidate) {
                pushUnique(chained)
            }
            pushUnique(candidate)
        }

        // 5. Base normalized token as final fallback
        pushUnique(normalized)
        return candidates
    }

    public func lemmatize(_ word: String, lookupLemma: ((String) -> String?)? = nil) -> String {
        lemmatizeCandidates(word, lookupLemma: lookupLemma).first ?? normalize(word)
    }

    /// Find non-overlapping vocabulary echo spans for active, non-mastered English `VocabItem`s in `text`.
    public func findVocabEchoSpans(
        in text: String,
        vocabItems: [VocabItem],
        lookupLemma: ((String) -> String?)? = nil
    ) -> [VocabEchoMatch] {
        let targets = vocabItems.compactMap { item -> VocabEchoTarget? in
            guard item.deletedAt == nil,
                  item.status != .mastered,
                  Self.normalizeLanguageCode(item.lang) == "en" else { return nil }
            return VocabEchoTarget(vocabId: item.id, lang: item.lang, term: item.term, lemma: item.lemma)
        }
        return findVocabEchoSpans(in: text, targets: targets, lookupLemma: lookupLemma)
    }

    /// Find non-overlapping word and multi-word phrase echo spans in `text` (longest phrase first).
    public func findVocabEchoSpans(
        in text: String,
        targets: [VocabEchoTarget],
        lookupLemma: ((String) -> String?)? = nil
    ) -> [VocabEchoMatch] {
        guard !text.isEmpty, !targets.isEmpty else { return [] }

        var singleWordMap: [String: VocabEchoTarget] = [:]
        var phrasesByLength: [Int: [String: VocabEchoTarget]] = [:]
        var maxPhraseLength = 1

        func registerPhrase(_ raw: String, target: VocabEchoTarget) {
            let normalized = normalize(raw).replacingOccurrences(of: "-", with: " ")
                .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            guard !normalized.isEmpty else { return }
            let words = normalized.split(separator: " ", omittingEmptySubsequences: true)
            if words.count == 1 {
                let key = String(words[0])
                if singleWordMap[key] == nil {
                    singleWordMap[key] = target
                }
            } else if words.count > 1, words.count <= 8 {
                let key = words.joined(separator: " ")
                var bucket = phrasesByLength[words.count] ?? [:]
                if bucket[key] == nil {
                    bucket[key] = target
                    phrasesByLength[words.count] = bucket
                }
                if words.count > maxPhraseLength {
                    maxPhraseLength = words.count
                }
            }
        }

        for target in targets where Self.normalizeLanguageCode(target.lang) == "en" {
            registerPhrase(target.lemma, target: target)
            if normalize(target.term) != normalize(target.lemma) {
                registerPhrase(target.term, target: target)
            }
        }

        guard !singleWordMap.isEmpty || !phrasesByLength.isEmpty else { return [] }
        let tokens = tokenize(text)
        guard !tokens.isEmpty else { return [] }

        var matches: [VocabEchoMatch] = []
        var index = 0
        while index < tokens.count {
            var matchedPhraseLength = 0

            if maxPhraseLength >= 2 {
                let upper = min(maxPhraseLength, tokens.count - index)
                if upper >= 2 {
                    for length in stride(from: upper, through: 2, by: -1) {
                        guard let bucket = phrasesByLength[length] else { continue }
                        if !areTokensPhraseAdjacent(tokens, start: index, count: length, in: text) {
                            continue
                        }
                        if let hit = matchPhrase(
                            tokens: Array(tokens[index..<(index + length)]),
                            bucket: bucket,
                            lookupLemma: lookupLemma
                        ) {
                            let first = tokens[index]
                            let last = tokens[index + length - 1]
                            let spanRange = first.range.lowerBound..<last.range.upperBound
                            matches.append(VocabEchoMatch(
                                vocabId: hit.vocabId,
                                lemma: hit.lemma,
                                matchedText: String(text[spanRange]),
                                range: spanRange,
                                utf16Start: first.utf16Start,
                                utf16End: last.utf16End
                            ))
                            matchedPhraseLength = length
                            break
                        }
                    }
                }
            }

            if matchedPhraseLength > 0 {
                index += matchedPhraseLength
                continue
            }

            let token = tokens[index]
            if let hit = matchSingleToken(token, singleWordMap: singleWordMap, phrasesByLength: phrasesByLength, lookupLemma: lookupLemma) {
                matches.append(VocabEchoMatch(
                    vocabId: hit.vocabId,
                    lemma: hit.lemma,
                    matchedText: token.text,
                    range: token.range,
                    utf16Start: token.utf16Start,
                    utf16End: token.utf16End
                ))
            }
            index += 1
        }

        return matches
    }

    private func areTokensPhraseAdjacent(
        _ tokens: [TokenSpan],
        start: Int,
        count: Int,
        in text: String
    ) -> Bool {
        for offset in 0..<(count - 1) {
            let gap = text[tokens[start + offset].range.upperBound..<tokens[start + offset + 1].range.lowerBound]
            guard !gap.isEmpty else { continue }
            for scalar in gap.unicodeScalars {
                if !CharacterSet.whitespacesAndNewlines.contains(scalar) && scalar != "-" {
                    return false
                }
            }
        }
        return true
    }

    private func matchPhrase(
        tokens: [TokenSpan],
        bucket: [String: VocabEchoTarget],
        lookupLemma: ((String) -> String?)?
    ) -> VocabEchoTarget? {
        let normalizedParts = tokens.map(\.normalized)
        let rawPhrase = normalizedParts.joined(separator: " ")
        if let direct = bucket[rawPhrase] { return direct }

        // Inflected head verb / word (e.g., "ran out" -> "run out", "taking off" -> "take off")
        let tail = normalizedParts.dropFirst().joined(separator: " ")
        for headCandidate in lemmatizeCandidates(normalizedParts[0], lookupLemma: lookupLemma) {
            if let hit = bucket["\(headCandidate) \(tail)"] { return hit }
        }

        // Inflected tail noun (e.g., "business models" -> "business model")
        if normalizedParts.count >= 2 {
            let prefix = normalizedParts.dropLast().joined(separator: " ")
            for tailCandidate in lemmatizeCandidates(normalizedParts[normalizedParts.count - 1], lookupLemma: lookupLemma) {
                if let hit = bucket["\(prefix) \(tailCandidate)"] { return hit }
            }
        }

        return nil
    }

    private func matchSingleToken(
        _ token: TokenSpan,
        singleWordMap: [String: VocabEchoTarget],
        phrasesByLength: [Int: [String: VocabEchoTarget]],
        lookupLemma: ((String) -> String?)?
    ) -> VocabEchoTarget? {
        if let direct = singleWordMap[token.normalized] { return direct }
        for candidate in lemmatizeCandidates(token.normalized, lookupLemma: lookupLemma) {
            if let hit = singleWordMap[candidate] { return hit }
        }
        // Hyphenated token matching a space-separated phrase (e.g., "long-term" vs "long term")
        if token.normalized.contains("-") {
            let spaced = token.normalized.replacingOccurrences(of: "-", with: " ")
            let parts = spaced.split(separator: " ", omittingEmptySubsequences: true)
            if let bucket = phrasesByLength[parts.count], let hit = bucket[spaced] {
                return hit
            }
        }
        return nil
    }

    private func generateSingleWordRuleCandidates(_ word: String) -> [String] {
        var candidates: [String] = []
        func pushUnique(_ value: String?) {
            guard let value else { return }
            let cleaned = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !cleaned.isEmpty, !candidates.contains(cleaned) else { return }
            candidates.append(cleaned)
        }

        pushUnique(Self.irregularVerbs[word])
        pushUnique(Self.irregularNouns[word])
        pushUnique(Self.irregularAdjectives[word])

        if word.contains("'") {
            let expanded = expandContractions(word)
            if let head = expanded.first, head != word {
                pushUnique(head)
                for nested in generateSingleWordRuleCandidates(head) {
                    pushUnique(nested)
                }
            }
        }

        // Noun / 3rd-person singular plural/present rules
        if word.count > 4, word.hasSuffix("ies") {
            pushUnique(String(word.dropLast(3)) + "y")
        }
        if word.count > 4, word.hasSuffix("ves") {
            pushUnique(String(word.dropLast(3)) + "fe")
            pushUnique(String(word.dropLast(3)) + "f")
        }
        if word.count > 4,
           word.hasSuffix("ches") || word.hasSuffix("shes") || word.hasSuffix("xes")
           || word.hasSuffix("zes") || word.hasSuffix("sses") || word.hasSuffix("oes") {
            pushUnique(String(word.dropLast(2)))
        }
        if word.count > 3, word.hasSuffix("es") {
            pushUnique(String(word.dropLast(1)))
            pushUnique(String(word.dropLast(2)))
        }
        if word.count > 2, word.hasSuffix("s"), !Self.matches(Self.nonPluralSEndingsRegex, word) {
            pushUnique(String(word.dropLast(1)))
        }

        // Past tense / past participle (-ied, -ed)
        if word.count > 4, word.hasSuffix("ied") {
            pushUnique(String(word.dropLast(3)) + "y")
        }
        if word.count > 3, word.hasSuffix("ed") {
            let stem = String(word.dropLast(2))
            if stem.count >= 3, Self.matches(Self.doubleConsonantRegex, stem) {
                pushUnique(String(stem.dropLast(1)))
            }
            if Self.prefersSilentE(stem) {
                pushUnique(String(word.dropLast(1)))
                pushUnique(stem)
            } else {
                pushUnique(stem)
                pushUnique(String(word.dropLast(1)))
            }
        }

        // Present participle / gerund (-ying, -ing)
        if word.count > 4, word.hasSuffix("ying") {
            pushUnique(String(word.dropLast(4)) + "ie")
            pushUnique(String(word.dropLast(3)))
        }
        if word.count > 4, word.hasSuffix("ing") {
            let stem = String(word.dropLast(3))
            if stem.count >= 3, Self.matches(Self.doubleConsonantRegex, stem) {
                pushUnique(String(stem.dropLast(1)))
            }
            if Self.prefersSilentE(stem) {
                pushUnique(stem + "e")
                pushUnique(stem)
            } else {
                pushUnique(stem)
                pushUnique(stem + "e")
            }
        }

        // Comparative / superlative (-ier, -iest, -er, -est)
        if word.count > 4, word.hasSuffix("ier") {
            pushUnique(String(word.dropLast(3)) + "y")
        }
        if word.count > 5, word.hasSuffix("iest") {
            pushUnique(String(word.dropLast(4)) + "y")
        }
        if word.count > 3, word.hasSuffix("er") {
            let stem = String(word.dropLast(2))
            if stem.count >= 3, Self.matches(Self.doubleConsonantRegex, stem) {
                pushUnique(String(stem.dropLast(1)))
            }
            if Self.prefersSilentE(stem) {
                pushUnique(String(word.dropLast(1)))
                pushUnique(stem)
            } else {
                pushUnique(stem)
                pushUnique(String(word.dropLast(1)))
            }
        }
        if word.count > 4, word.hasSuffix("est") {
            let stem = String(word.dropLast(3))
            if stem.count >= 3, Self.matches(Self.doubleConsonantRegex, stem) {
                pushUnique(String(stem.dropLast(1)))
            }
            if Self.prefersSilentE(stem) {
                pushUnique(String(word.dropLast(2)))
                pushUnique(stem)
            } else {
                pushUnique(stem)
                pushUnique(String(word.dropLast(2)))
            }
        }

        return candidates
    }

    private static func prefersSilentE(_ stem: String) -> Bool {
        guard stem.count >= 2 else { return false }
        if matches(silentEStemRegex1, stem) { return true }
        if matches(silentEStemRegex2, stem) { return true }
        if matches(silentEStemRegex3, stem) {
            return !matches(nonSilentEStemRegex, stem)
        }
        return false
    }

    private static func matches(_ regex: NSRegularExpression, _ value: String) -> Bool {
        let range = NSRange(location: 0, length: (value as NSString).length)
        return regex.firstMatch(in: value, range: range) != nil
    }

    private static let exchangeFormCodes: Set<String> = ["p", "d", "i", "3", "r", "t", "s"]
    private static let englishTokenRegex = try! NSRegularExpression(
        pattern: #"[A-Z0-9]+(?:['’][A-Z]+|-[A-Z0-9]+)*"#,
        options: .caseInsensitive
    )
    private static let nonPluralSEndingsRegex = try! NSRegularExpression(
        pattern: #"(?:ss|us|is|os|sis|ics|ness|less|ous)$"#,
        options: .caseInsensitive
    )
    private static let doubleConsonantRegex = try! NSRegularExpression(
        pattern: #"([bcdfghj-np-tv-z])\1$"#,
        options: .caseInsensitive
    )
    private static let silentEStemRegex1 = try! NSRegularExpression(
        pattern: #"(?:[vczu]|[bcdfghjkmnp-tvwxz]l)$"#,
        options: .caseInsensitive
    )
    private static let silentEStemRegex2 = try! NSRegularExpression(
        pattern: #"(?:at|id|ud|dg|rg|nc|rc|ng|rs|ns|ls|pr|tr|dr|br|cr|gr|fr)$"#,
        options: .caseInsensitive
    )
    private static let silentEStemRegex3 = try! NSRegularExpression(
        pattern: #"(?:^|[^aeiou])[aeiou][bdfgj-nprstz]$"#,
        options: .caseInsensitive
    )
    private static let nonSilentEStemRegex = try! NSRegularExpression(
        pattern: #"(?:open|listen|happen|enter|offer|suffer|differ|visit|limit|edit|credit|develop|gallop)$"#,
        options: .caseInsensitive
    )

    private static let irregularVerbs: [String: String] = [
        "am": "be", "is": "be", "are": "be", "was": "be", "were": "be", "been": "be", "being": "be",
        "has": "have", "had": "have", "having": "have",
        "does": "do", "did": "do", "done": "do", "doing": "do",
        "goes": "go", "went": "go", "gone": "go", "going": "go",
        "ran": "run", "running": "run",
        "ate": "eat", "eaten": "eat",
        "took": "take", "taken": "take",
        "gave": "give", "given": "give",
        "saw": "see", "seen": "see",
        "made": "make", "said": "say",
        "got": "get", "gotten": "get",
        "knew": "know", "known": "know",
        "thought": "think", "came": "come", "found": "find", "told": "tell",
        "became": "become", "shown": "show", "left": "leave", "felt": "feel",
        "brought": "bring", "began": "begin", "begun": "begin",
        "kept": "keep", "held": "hold",
        "wrote": "write", "written": "write",
        "stood": "stand", "heard": "hear", "meant": "mean", "met": "meet",
        "paid": "pay", "sat": "sit",
        "spoke": "speak", "spoken": "speak",
        "lay": "lie", "lain": "lie", "led": "lead",
        "grew": "grow", "grown": "grow",
        "lost": "lose", "fell": "fall", "fallen": "fall",
        "sent": "send", "built": "build", "understood": "understand",
        "drew": "draw", "drawn": "draw",
        "broke": "break", "broken": "break",
        "spent": "spend", "rose": "rise", "risen": "rise",
        "drove": "drive", "driven": "drive",
        "bought": "buy", "wore": "wear", "worn": "wear",
        "chose": "choose", "chosen": "choose",
        "flew": "fly", "flown": "fly",
        "forgot": "forget", "forgotten": "forget",
        "swam": "swim", "swum": "swim",
        "sang": "sing", "sung": "sing",
        "drank": "drink", "drunk": "drink",
        "threw": "throw", "thrown": "throw",
        "caught": "catch", "taught": "teach", "fought": "fight", "sought": "seek",
        "woke": "wake", "woken": "wake",
        "stole": "steal", "stolen": "steal",
        "shook": "shake", "shaken": "shake",
        "rode": "ride", "ridden": "ride",
        "froze": "freeze", "frozen": "freeze",
        "hid": "hide", "hidden": "hide",
        "bit": "bite", "bitten": "bite",
        "blew": "blow", "blown": "blow",
        "tore": "tear", "torn": "tear",
        "swore": "swear", "sworn": "swear",
        "forgave": "forgive", "forgiven": "forgive",
        "forbade": "forbid", "forbidden": "forbid",
        "sank": "sink", "sunk": "sink",
        "shrank": "shrink", "shrunk": "shrink",
        "sprang": "spring", "sprung": "spring",
        "struck": "strike", "stricken": "strike",
        "hung": "hang", "dug": "dig", "stuck": "stick", "spun": "spin",
        "won": "win", "lit": "light", "slid": "slide", "fed": "feed",
        "bled": "bleed", "bred": "breed", "fled": "flee", "sped": "speed",
        "wept": "weep", "slept": "sleep", "swept": "sweep", "crept": "creep",
        "dealt": "deal", "dreamt": "dream", "learnt": "learn", "burnt": "burn",
        "bent": "bend", "lent": "lend", "bound": "bind", "shone": "shine",
        "shot": "shoot", "sold": "sell", "laid": "lay",
        "clung": "cling", "flung": "fling", "slung": "sling", "stung": "sting",
        "swung": "swing", "wrung": "wring",
        "arose": "arise", "arisen": "arise",
        "awoke": "awake", "awoken": "awake",
        "bore": "bear", "borne": "bear", "beaten": "beat",
        "mistook": "mistake", "mistaken": "mistake",
        "underwent": "undergo", "undergone": "undergo",
        "withdrew": "withdraw", "withdrawn": "withdraw",
        "overcame": "overcome", "overtook": "overtake", "overtaken": "overtake",
        "outgrew": "outgrow", "outgrown": "outgrow",
        "forsook": "forsake", "forsaken": "forsake",
        "proved": "prove", "proven": "prove", "sown": "sow",
        "wove": "weave", "woven": "weave",
        "trod": "tread", "trodden": "tread",
        "stridden": "stride", "strode": "stride",
        "strove": "strive", "striven": "strive",
        "swollen": "swell",
        "thrived": "thrive", "throve": "thrive", "thriven": "thrive",
        "undid": "undo", "undone": "undo",
        "upheld": "uphold", "withstood": "withstand",
    ]

    private static let irregularNouns: [String: String] = [
        "children": "child", "men": "man", "women": "woman", "people": "person",
        "mice": "mouse", "geese": "goose", "feet": "foot", "teeth": "tooth",
        "oxen": "ox", "lice": "louse",
        "cacti": "cactus", "fungi": "fungus", "nuclei": "nucleus", "syllabi": "syllabus",
        "alumni": "alumnus", "alumnae": "alumna",
        "analyses": "analysis", "axes": "axis", "bases": "basis", "crises": "crisis",
        "diagnoses": "diagnosis", "ellipses": "ellipsis", "hypotheses": "hypothesis",
        "oases": "oasis", "parentheses": "parenthesis", "synopses": "synopsis",
        "syntheses": "synthesis", "theses": "thesis",
        "phenomena": "phenomenon", "criteria": "criterion", "automata": "automaton",
        "data": "datum", "media": "medium", "curricula": "curriculum",
        "memoranda": "memorandum", "bacteria": "bacterium", "strata": "stratum",
        "indices": "index", "appendices": "appendix", "matrices": "matrix",
        "vertices": "vertex", "vortices": "vortex",
        "knives": "knife", "wives": "wife", "lives": "life", "wolves": "wolf",
        "halves": "half", "calves": "calf", "leaves": "leaf", "loaves": "loaf",
        "shelves": "shelf", "thieves": "thief", "elves": "elf", "sheaves": "sheaf",
        "selves": "self", "scarves": "scarf", "wharves": "wharf", "hooves": "hoof",
        "heroes": "hero", "potatoes": "potato", "tomatoes": "tomato", "echoes": "echo",
        "vetoes": "veto", "embargoes": "embargo", "torpedoes": "torpedo",
        "mosquitoes": "mosquito", "volcanoes": "volcano",
    ]

    private static let irregularAdjectives: [String: String] = [
        "better": "good", "best": "good",
        "worse": "bad", "worst": "bad",
        "farther": "far", "farthest": "far", "further": "far", "furthest": "far",
        "elder": "old", "eldest": "old",
        "less": "little", "least": "little",
        "more": "much", "most": "much",
    ]

    private static let englishContractions: [String: [String]] = [
        "ain't": ["be", "not"], "aren't": ["are", "not"], "can't": ["can", "not"],
        "cannot": ["can", "not"], "couldn't": ["could", "not"], "didn't": ["do", "not"],
        "doesn't": ["do", "not"], "don't": ["do", "not"], "hadn't": ["have", "not"],
        "hasn't": ["have", "not"], "haven't": ["have", "not"],
        "he'd": ["he", "would"], "he'll": ["he", "will"], "he's": ["he", "be"],
        "i'd": ["i", "would"], "i'll": ["i", "will"], "i'm": ["i", "be"], "i've": ["i", "have"],
        "isn't": ["be", "not"], "it'd": ["it", "would"], "it'll": ["it", "will"], "it's": ["it", "be"],
        "let's": ["let", "us"], "mightn't": ["might", "not"], "mustn't": ["must", "not"],
        "needn't": ["need", "not"], "shan't": ["shall", "not"],
        "she'd": ["she", "would"], "she'll": ["she", "will"], "she's": ["she", "be"],
        "shouldn't": ["should", "not"], "that's": ["that", "be"], "there's": ["there", "be"],
        "they'd": ["they", "would"], "they'll": ["they", "will"], "they're": ["they", "be"],
        "they've": ["they", "have"], "wasn't": ["be", "not"],
        "we'd": ["we", "would"], "we'll": ["we", "will"], "we're": ["we", "be"], "we've": ["we", "have"],
        "weren't": ["be", "not"], "what's": ["what", "be"], "where's": ["where", "be"],
        "who's": ["who", "be"], "won't": ["will", "not"], "wouldn't": ["would", "not"],
        "y'all": ["you", "all"], "you'd": ["you", "would"], "you'll": ["you", "will"],
        "you're": ["you", "be"], "you've": ["you", "have"],
    ]
}
