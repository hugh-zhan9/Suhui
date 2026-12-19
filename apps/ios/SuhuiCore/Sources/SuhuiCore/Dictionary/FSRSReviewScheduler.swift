import Foundation

public struct VocabReviewScheduleResult: Sendable, Equatable {
    public let status: VocabStatus
    public let reviewCount: Int
    public let reviewState: VocabReviewState
    public let dueAt: Int64
    public let lastReviewedAt: Int64
    public let intervalDays: Double
    public let retrievability: Double

    public init(
        status: VocabStatus,
        reviewCount: Int,
        reviewState: VocabReviewState,
        dueAt: Int64,
        lastReviewedAt: Int64,
        intervalDays: Double,
        retrievability: Double
    ) {
        self.status = status
        self.reviewCount = reviewCount
        self.reviewState = reviewState
        self.dueAt = dueAt
        self.lastReviewedAt = lastReviewedAt
        self.intervalDays = intervalDays
        self.retrievability = retrievability
    }
}

public enum FSRSSchedulerError: Error, Sendable, Equatable, LocalizedError {
    case invalidRetention(Double)

    public var errorDescription: String? {
        switch self {
        case let .invalidRetention(value):
            "requestRetention must be strictly between 0 and 1 (got \(value))"
        }
    }
}

/// Deterministic Swift mirror of Suhui's lightweight FSRS-4.5 4-rating spaced-repetition scheduler.
public enum FSRSReviewScheduler {
    public static let dayMilliseconds: Int64 = 86_400_000
    public static let relearnStepMilliseconds: Int64 = 10 * 60 * 1_000
    public static let defaultRetention: Double = 0.9

    private static let relearnIntervalDays: Double = Double(relearnStepMilliseconds) / Double(dayMilliseconds)
    private static let minStabilityDays: Double = 0.4
    private static let maxStabilityDays: Double = 3_650
    private static let minDifficulty: Double = 1.0
    private static let maxDifficulty: Double = 10.0
    private static let defaultDifficulty: Double = 5.0
    private static let masteredStabilityDays: Double = 21.0
    private static let easyMasteredStabilityDays: Double = 14.0

    // FSRS-4.5 power-law forgetting curve: R(S, S) = (1 + 19/81)^(-0.5) = 0.9
    private static let fsrsFactor: Double = 19.0 / 81.0
    private static let fsrsDecay: Double = -0.5

    /// FSRS power-law retrievability in `[0, 1]`. At `elapsedDays == stabilityDays`, returns `0.9`.
    public static func computeRetrievability(elapsedDays: Double, stabilityDays: Double) -> Double {
        guard stabilityDays.isFinite, stabilityDays > 0 else { return 0 }
        let elapsed = elapsedDays.isFinite ? max(0, elapsedDays) : 0
        return pow(1.0 + (fsrsFactor * elapsed) / stabilityDays, fsrsDecay)
    }

    /// Inverse of `computeRetrievability`: days until retrievability drops to `requestRetention`.
    public static func computeIntervalDays(
        stabilityDays: Double,
        requestRetention: Double = defaultRetention
    ) throws -> Double {
        guard requestRetention.isFinite, requestRetention > 0, requestRetention < 1 else {
            throw FSRSSchedulerError.invalidRetention(requestRetention)
        }
        let factor = (pow(requestRetention, 1.0 / fsrsDecay) - 1.0) / fsrsFactor
        return clamp(stabilityDays * factor, min: minStabilityDays, max: maxStabilityDays)
    }

    public static func schedule(
        item: VocabItem,
        rating: VocabReviewRating,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        requestRetention: Double = defaultRetention
    ) throws -> VocabReviewScheduleResult {
        try schedule(
            status: item.status,
            reviewCount: item.reviewCount,
            reviewState: item.reviewState,
            lastReviewedAt: item.lastReviewedAt,
            rating: rating,
            now: now,
            requestRetention: requestRetention
        )
    }

    public static func schedule(
        status prevStatus: VocabStatus = .new,
        reviewCount prevReviewCount: Int = 0,
        reviewState prevState: VocabReviewState? = nil,
        lastReviewedAt prevLastReviewedAt: Int64? = nil,
        rating: VocabReviewRating,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        requestRetention: Double = defaultRetention
    ) throws -> VocabReviewScheduleResult {
        guard requestRetention.isFinite, requestRetention > 0, requestRetention < 1 else {
            throw FSRSSchedulerError.invalidRetention(requestRetention)
        }

        let reviewCount = max(0, prevReviewCount)
        let prevLapses = max(0, prevState?.lapses ?? 0)
        let prevStability: Double = {
            guard let s = prevState?.stability, s.isFinite, s > 0 else { return 0 }
            return clamp(s, min: minStabilityDays, max: maxStabilityDays)
        }()
        let prevDifficulty: Double = {
            guard let d = prevState?.difficulty, d.isFinite else { return defaultDifficulty }
            return clamp(d, min: minDifficulty, max: maxDifficulty)
        }()

        let isFirstReview = reviewCount == 0 || prevStability <= 0
        if isFirstReview {
            let nextStability = round4(initialStability(for: rating))
            let nextDifficulty = round4(initialDifficulty(for: rating))
            let nextLapses = prevLapses + (rating == .again ? 1 : 0)
            let intervalDays: Double
            let dueAt: Int64
            if rating == .again {
                intervalDays = round4(relearnIntervalDays)
                dueAt = now + relearnStepMilliseconds
            } else {
                intervalDays = round4(try computeIntervalDays(stabilityDays: nextStability, requestRetention: requestRetention))
                dueAt = now + Int64((intervalDays * Double(dayMilliseconds)).rounded())
            }
            let nextState = VocabReviewState(
                stability: nextStability,
                difficulty: nextDifficulty,
                intervalDays: intervalDays,
                lapses: nextLapses,
                lastRating: rating
            )
            return VocabReviewScheduleResult(
                status: resolveNextStatus(prevStatus: .new, rating: rating, nextStability: nextStability),
                reviewCount: reviewCount + 1,
                reviewState: nextState,
                dueAt: dueAt,
                lastReviewedAt: now,
                intervalDays: intervalDays,
                retrievability: 1.0
            )
        }

        let elapsedDays = prevLastReviewedAt.map { max(0.0, Double(now - $0) / Double(dayMilliseconds)) } ?? 0.0
        let retrievability = round4(computeRetrievability(elapsedDays: elapsedDays, stabilityDays: prevStability))

        let rawDifficulty = prevDifficulty + difficultyDelta(for: rating)
        let nextDifficulty = round4(
            clamp(
                rawDifficulty - 0.1 * (rawDifficulty - defaultDifficulty),
                min: minDifficulty,
                max: maxDifficulty
            )
        )

        let nextStability: Double
        var nextLapses = prevLapses
        let intervalDays: Double
        let dueAt: Int64

        if rating == .again {
            nextLapses += 1
            let lapseStability =
                1.2
                * pow(prevStability, 0.25)
                * ((11.0 - nextDifficulty) / 10.0)
                * exp(0.3 * (1.0 - retrievability))
            nextStability = round4(
                clamp(min(prevStability * 0.5, lapseStability), min: minStabilityDays, max: maxStabilityDays)
            )
            intervalDays = round4(relearnIntervalDays)
            dueAt = now + relearnStepMilliseconds
        } else {
            let ratingMultiplier: Double = switch rating {
            case .hard: 0.35
            case .good: 1.0
            case .easy: 1.6
            case .again: 0.0
            }
            let baseGrowth =
                0.28
                * (11.0 - nextDifficulty)
                * pow(max(prevStability, 0.5), -0.15)
                * (exp(0.9 * (1.0 - retrievability)) - 0.15)
            let growthFactor = 1.0 + max(0.05, baseGrowth) * ratingMultiplier
            nextStability = round4(clamp(prevStability * growthFactor, min: minStabilityDays, max: maxStabilityDays))
            intervalDays = round4(try computeIntervalDays(stabilityDays: nextStability, requestRetention: requestRetention))
            dueAt = now + Int64((intervalDays * Double(dayMilliseconds)).rounded())
        }

        let nextState = VocabReviewState(
            stability: nextStability,
            difficulty: nextDifficulty,
            intervalDays: intervalDays,
            lapses: nextLapses,
            lastRating: rating
        )
        return VocabReviewScheduleResult(
            status: resolveNextStatus(prevStatus: prevStatus, rating: rating, nextStability: nextStability),
            reviewCount: reviewCount + 1,
            reviewState: nextState,
            dueAt: dueAt,
            lastReviewedAt: now,
            intervalDays: intervalDays,
            retrievability: retrievability
        )
    }

    public static func preview(
        item: VocabItem,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        requestRetention: Double = defaultRetention
    ) throws -> [VocabReviewRating: VocabReviewScheduleResult] {
        var result: [VocabReviewRating: VocabReviewScheduleResult] = [:]
        for rating in VocabReviewRating.allCases {
            result[rating] = try schedule(item: item, rating: rating, now: now, requestRetention: requestRetention)
        }
        return result
    }

    public static func isDue(
        status: VocabStatus,
        dueAt: Int64?,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)
    ) -> Bool {
        if status == .mastered { return false }
        guard let dueAt else { return true }
        return status == .new || dueAt <= now
    }

    public static func isDue(
        _ item: VocabItem,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)
    ) -> Bool {
        guard item.deletedAt == nil else { return false }
        return isDue(status: item.status, dueAt: item.dueAt, now: now)
    }

    public static func applying(_ result: VocabReviewScheduleResult, to item: VocabItem) -> VocabItem {
        VocabItem(
            id: item.id,
            lang: item.lang,
            term: item.term,
            lemma: item.lemma,
            phonetic: item.phonetic,
            dictSummary: item.dictSummary,
            aiNote: item.aiNote,
            status: result.status,
            reviewCount: result.reviewCount,
            reviewState: result.reviewState,
            dueAt: result.dueAt,
            lastReviewedAt: result.lastReviewedAt,
            createdAt: item.createdAt,
            updatedAt: result.lastReviewedAt,
            deletedAt: item.deletedAt
        )
    }

    private static func initialStability(for rating: VocabReviewRating) -> Double {
        switch rating {
        case .again: 0.4
        case .hard: 1.0
        case .good: 3.0
        case .easy: 7.0
        }
    }

    private static func initialDifficulty(for rating: VocabReviewRating) -> Double {
        switch rating {
        case .again: 7.2
        case .hard: 6.0
        case .good: 5.0
        case .easy: 3.2
        }
    }

    private static func difficultyDelta(for rating: VocabReviewRating) -> Double {
        switch rating {
        case .again: 1.5
        case .hard: 0.6
        case .good: -0.15
        case .easy: -0.9
        }
    }

    private static func resolveNextStatus(
        prevStatus: VocabStatus,
        rating: VocabReviewRating,
        nextStability: Double
    ) -> VocabStatus {
        if rating == .again { return .learning }
        if nextStability >= masteredStabilityDays { return .mastered }
        if rating == .easy, prevStatus != .new, nextStability >= easyMasteredStabilityDays {
            return .mastered
        }
        return .learning
    }

    private static func clamp(_ value: Double, min lower: Double, max upper: Double) -> Double {
        Swift.min(upper, Swift.max(lower, value))
    }

    private static func round4(_ value: Double) -> Double {
        (value * 10_000.0).rounded() / 10_000.0
    }
}

// MARK: - Anki TSV & Markdown Exporter

public enum VocabExporter {
    public enum MarkdownGroupBy: String, Sendable, Equatable {
        case lang
        case status
        case none
    }

    /// Export vocabulary items to Anki-importable TSV (`#separator:tab`, `#html:true`).
    /// Columns (7): Term | Phonetic | Meaning | Contexts | AI Note | Sources | Tags
    public static func exportToAnkiTSV(
        _ items: [VocabItemWithContexts],
        includeHeader: Bool = true
    ) -> String {
        var lines: [String] = []
        if includeHeader {
            lines.append("#separator:tab")
            lines.append("#html:true")
            lines.append("#columns:Term\tPhonetic\tMeaning\tContexts\tAI Note\tSources\tTags")
            lines.append("#tags column:7")
        }

        for item in items {
            let trimmedPhonetic = item.phonetic?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let phoneticText: String
            if trimmedPhonetic.isEmpty {
                phoneticText = ""
            } else if trimmedPhonetic.hasPrefix("/") {
                phoneticText = trimmedPhonetic
            } else {
                phoneticText = "/\(trimmedPhonetic)/"
            }

            let cells = [
                formatAnkiHtmlCell(item.term),
                formatAnkiHtmlCell(phoneticText),
                formatAnkiHtmlCell(item.dictSummary),
                formatAnkiContexts(item),
                formatAnkiHtmlCell(item.aiNote),
                formatAnkiSources(item),
                formatAnkiTags(item),
            ].map { cell in
                cell.replacingOccurrences(of: #"[\t\r\n]+"#, with: " ", options: .regularExpression)
            }
            lines.append(cells.joined(separator: "\t"))
        }

        return lines.joined(separator: "\n") + "\n"
    }

    /// Export vocabulary items to clean, grouped Markdown with sourced context sentences and AI notes.
    public static func exportToMarkdown(
        _ items: [VocabItemWithContexts],
        title: String = "Suhui Vocabulary Notebook",
        groupBy: MarkdownGroupBy = .lang,
        exportedAt: Date? = nil
    ) -> String {
        let headingTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        var lines: [String] = ["# \(headingTitle.isEmpty ? "Suhui Vocabulary Notebook" : headingTitle)", ""]

        var summaryParts = ["Total entries: \(items.count)"]
        if let exportedAt {
            summaryParts.append("Exported: \(exportedAt.ISO8601Format())")
        }
        lines.append(summaryParts.joined(separator: " · "))

        if items.isEmpty {
            lines.append("")
            lines.append("_No vocabulary entries._")
            return lines.joined(separator: "\n") + "\n"
        }

        if groupBy == .none {
            for item in items {
                lines.append("")
                lines.append(renderMarkdownItem(item))
            }
            return lines.joined(separator: "\n") + "\n"
        }

        var groupOrder: [String] = []
        var groups: [String: [VocabItemWithContexts]] = [:]
        for item in items {
            let key: String = switch groupBy {
            case .status: item.status.rawValue
            case .lang:
                item.lang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().isEmpty
                    ? "unknown"
                    : item.lang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            case .none: ""
            }
            if groups[key] == nil {
                groupOrder.append(key)
                groups[key] = []
            }
            groups[key]?.append(item)
        }

        for key in groupOrder {
            let heading = groupBy == .status ? "## Status: \(key)" : "## Language: \(key)"
            lines.append("")
            lines.append(heading)
            for item in groups[key] ?? [] {
                lines.append("")
                lines.append(renderMarkdownItem(item))
            }
        }

        return lines.joined(separator: "\n") + "\n"
    }

    private static func escapeHtml(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }

    private static func formatAnkiHtmlCell(_ value: String?) -> String {
        guard let value, !value.isEmpty else { return "" }
        return escapeHtml(value)
            .replacingOccurrences(of: #"\t+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\r\n|\r|\n"#, with: "<br>", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func highlightTermInHtmlSentence(_ sentence: String, term: String) -> String {
        let escapedSentence = formatAnkiHtmlCell(sentence)
        let trimmedTerm = term.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTerm.isEmpty else { return escapedSentence }
        let escapedTerm = escapeHtml(trimmedTerm)
            .replacingOccurrences(of: #"\t+"#, with: " ", options: .regularExpression)
        guard !escapedTerm.isEmpty else { return escapedSentence }

        let isAsciiWord = trimmedTerm.range(
            of: #"^[A-Za-z0-9](?:[A-Za-z0-9' -]*[A-Za-z0-9])?$"#,
            options: .regularExpression
        ) != nil
        let quoted = NSRegularExpression.escapedPattern(for: escapedTerm)
        let pattern = isAsciiWord ? "\\b(\(quoted))\\b" : "(\(quoted))"
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else {
            return escapedSentence
        }
        return regex.stringByReplacingMatches(
            in: escapedSentence,
            range: NSRange(location: 0, length: (escapedSentence as NSString).length),
            withTemplate: "<b>$1</b>"
        )
    }

    private static func formatAnkiContexts(_ item: VocabItemWithContexts) -> String {
        guard !item.contexts.isEmpty else { return "" }
        return item.contexts.compactMap { ctx -> String? in
            var parts: [String] = []
            let highlighted = highlightTermInHtmlSentence(ctx.sentence, term: item.term)
            if !highlighted.isEmpty { parts.append(highlighted) }
            let translated = formatAnkiHtmlCell(ctx.translation)
            if !translated.isEmpty { parts.append("<i>\(translated)</i>") }
            let sourceLabel = formatAnkiHtmlCell(ctx.articleTitle ?? ctx.articleUrl ?? ctx.feedTitle)
            if !sourceLabel.isEmpty { parts.append("— \(sourceLabel)") }
            return parts.isEmpty ? nil : parts.joined(separator: "<br>")
        }.joined(separator: "<br><br>")
    }

    private static func formatAnkiSources(_ item: VocabItemWithContexts) -> String {
        var seen = Set<String>()
        var lines: [String] = []
        for ctx in item.contexts {
            let title = formatAnkiHtmlCell(ctx.articleTitle ?? ctx.feedTitle)
            let url = formatAnkiHtmlCell(ctx.articleUrl)
            let label: String
            if !title.isEmpty, !url.isEmpty {
                label = "\(title) (\(url))"
            } else {
                label = !title.isEmpty ? title : url
            }
            guard !label.isEmpty, seen.insert(label).inserted else { continue }
            lines.append(label)
        }
        return lines.joined(separator: "<br>")
    }

    private static func sanitizeAnkiTag(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"\s+"#, with: "_", options: .regularExpression)
            .replacingOccurrences(of: #"[^\p{L}\p{N}_:-]"#, with: "", options: .regularExpression)
    }

    private static func formatAnkiTags(_ item: VocabItemWithContexts) -> String {
        var tags = ["suhui"]
        let langTag = sanitizeAnkiTag(item.lang.lowercased())
        if !langTag.isEmpty { tags.append("lang::\(langTag)") }
        let statusTag = sanitizeAnkiTag(item.status.rawValue.lowercased())
        if !statusTag.isEmpty { tags.append("status::\(statusTag)") }
        return tags.joined(separator: " ")
    }

    private static func escapeMarkdownInline(_ text: String) -> String {
        text
            .replacingOccurrences(of: #"([\\\[\]`])"#, with: #"\\$1"#, options: .regularExpression)
            .replacingOccurrences(of: #"\r\n|\r|\n"#, with: " ", options: .regularExpression)
    }

    private static func safeHttpURL(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return nil
        }
        return trimmed
    }

    private static func formatBlockquote(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: .newlines)
            .map { "> \($0)" }
            .joined(separator: "\n")
    }

    private static func renderMarkdownItem(_ item: VocabItemWithContexts) -> String {
        var lines: [String] = []
        var heading = ["### \(escapeMarkdownInline(item.term.trimmingCharacters(in: .whitespacesAndNewlines)))"]
        if let ph = item.phonetic?.trimmingCharacters(in: .whitespacesAndNewlines), !ph.isEmpty {
            heading.append(ph.hasPrefix("/") ? "`\(ph)`" : "`/\(ph)/`")
        }
        lines.append(heading.joined(separator: " "))

        var metaParts: [String] = []
        if item.lemma.lowercased() != item.term.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            metaParts.append("Lemma: `\(escapeMarkdownInline(item.lemma))`")
        }
        if !item.lang.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            metaParts.append("Lang: `\(escapeMarkdownInline(item.lang.trimmingCharacters(in: .whitespacesAndNewlines)))`")
        }
        metaParts.append("Status: `\(item.status.rawValue)`")
        if !metaParts.isEmpty {
            lines.append("")
            lines.append(metaParts.joined(separator: " · "))
        }

        if let summary = item.dictSummary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty {
            lines.append("")
            lines.append("**Dictionary**")
            lines.append("")
            lines.append(summary)
        }

        if !item.contexts.isEmpty {
            lines.append("")
            lines.append("**Contexts**")

            var groupOrder: [String] = []
            var grouped: [String: (label: String, url: String?, items: [VocabContextWithEntry])] = [:]
            for ctx in item.contexts {
                let title = (ctx.articleTitle ?? ctx.feedTitle)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let url = safeHttpURL(ctx.articleUrl)
                let key = "\(title)|\(url ?? "")"
                if var existing = grouped[key] {
                    existing.items.append(ctx)
                    grouped[key] = existing
                } else {
                    groupOrder.append(key)
                    grouped[key] = (label: !title.isEmpty ? title : (url ?? "Saved Context"), url: url, items: [ctx])
                }
            }

            for key in groupOrder {
                guard let group = grouped[key] else { continue }
                let sourceHeading = group.url.map {
                    "- Source: [\(escapeMarkdownInline(group.label))](<\($0)>)"
                } ?? "- Source: \(escapeMarkdownInline(group.label))"
                lines.append("")
                lines.append(sourceHeading)
                for ctx in group.items {
                    if !ctx.sentence.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        lines.append("")
                        lines.append(formatBlockquote(ctx.sentence))
                    }
                    if let translation = ctx.translation?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !translation.isEmpty {
                        let singleLine = translation.replacingOccurrences(
                            of: #"\r\n|\r|\n"#, with: " ", options: .regularExpression
                        )
                        lines.append("> *\(singleLine)*")
                    }
                }
            }
        }

        if let aiNote = item.aiNote?.trimmingCharacters(in: .whitespacesAndNewlines), !aiNote.isEmpty {
            lines.append("")
            lines.append("**AI Note**")
            lines.append("")
            lines.append(aiNote)
        }

        return lines.joined(separator: "\n")
    }
}
