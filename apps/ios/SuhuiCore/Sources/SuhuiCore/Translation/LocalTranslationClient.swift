import CryptoKit
import Foundation

public enum LocalTranslationError: Error, LocalizedError, Sendable, Equatable {
    case missingConfiguration(String)
    case invalidBaseURL(String)
    case missingModel
    case httpError(status: Int, message: String)
    case invalidResponse(String)
    case emptySelection
    case selectionTooLong(maxCharacters: Int)
    case networkError(String)
    case connectionInterrupted(String)
    case requestTimedOut(String)

    public var errorDescription: String? {
        switch self {
        case let .missingConfiguration(message): message
        case let .invalidBaseURL(message): message
        case .missingModel: "在线 AI 模型不能为空。"
        case let .httpError(_, message): message
        case let .invalidResponse(message): message
        case .emptySelection: "请先选择需要翻译的文本。"
        case let .selectionTooLong(max): "选区文本超过 \(max) 字符上限。"
        case let .networkError(message), let .connectionInterrupted(message), let .requestTimedOut(message): message
        }
    }

    var isFatalAuthFailure: Bool {
        if case let .httpError(status, _) = self {
            return status == 401 || status == 403
        }
        return false
    }
}

public struct LocalTranslationBatch: Sendable, Equatable {
    public let target: String
    public let sourceHash: String
    public let values: [String]

    static func hash(_ texts: [String]) -> String {
        // An array of strings always encodes as JSON, in input order.
        let data = try! JSONEncoder().encode(texts)
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

public enum TranslationRecovery {
    public static func shouldWaitForServer(code: URLError.Code?, enteredBackground: Bool) -> Bool {
        code == .timedOut || (enteredBackground && (code == .networkConnectionLost || code == .notConnectedToInternet))
    }

    public enum ServerResult { case complete, partial, unchanged, ignore }

    public static func serverResult(
        _ saved: PersistedEntryTranslation, target: TranslationTarget, previous: PersistedEntryTranslation?,
        requireChange: Bool, completed: Int, runCompleted: Int? = nil
    ) -> ServerResult {
        guard saved.complete else {
            let minimum = runCompleted ?? (requireChange ? 0 : completed)
            return (saved.completedBatches ?? 0) >= minimum ? .partial : .ignore
        }
        if requireChange, saved.title == previous?.title,
           (target == .content ? saved.content == previous?.content : saved.readabilityContent == previous?.readabilityContent) {
            return .unchanged
        }
        return .complete
    }

    public static func canResume(
        failures: [Error], enteredBackground: Bool, userInitiated: Bool, active: Bool, online: Bool, sameContext: Bool
    ) -> Bool {
        enteredBackground && userInitiated && active && online && sameContext && !failures.isEmpty && failures.allSatisfy {
            switch $0 as? LocalTranslationError {
            case .connectionInterrupted, .requestTimedOut: true
            default: false
            }
        }
    }
}

public struct LocalTranslationTestResult: Sendable, Equatable {
    public let translatedText: String
    public let elapsedMilliseconds: Int
    public let profileName: String

    public init(translatedText: String, elapsedMilliseconds: Int, profileName: String) {
        self.translatedText = translatedText
        self.elapsedMilliseconds = elapsedMilliseconds
        self.profileName = profileName
    }
}

public actor LocalTranslationClient {
    private enum ReasoningEffort: String, Sendable {
        case none, minimal, low, omit
    }

    private enum CompletionState: Sendable {
        case complete, incomplete, unknown
    }

    private static let reasoningFallbackOrder: [ReasoningEffort] = [.none, .minimal, .low, .omit]
    private static let maxReasoningCacheEntries = 64
    private static let maxSelectionCharacters = 20_000
    private static let maxErrorBodyBytes = 64 * 1024
    private static let openAITimeout: TimeInterval = 120
    private static let deepLTimeout: TimeInterval = 60
    private static let maxCoalescedGroupCount = 8
    private static let maxCoalescedGroupUTF16Length = 1_800
    private static let maxCoalescedSegmentUTF16Length = 1_200

    private static let reasoningParamRegex = try! NSRegularExpression(
        pattern: #"\b(?:reasoning|reasoning_effort|effort)\b"#,
        options: .caseInsensitive
    )
    private static let secretTokenRegex = try! NSRegularExpression(
        pattern: #"\b(?:sk|key)-[A-Za-z0-9._~+/-]{8,}\b"#,
        options: .caseInsensitive
    )
    private static let codeSpanRegex = try! NSRegularExpression(
        pattern: #"<code\b[^>]*>[\s\S]*?<\/code>"#,
        options: [.caseInsensitive]
    )
    private static let translationTagRegex = try! NSRegularExpression(
        pattern: #"<code\b[^>]*>[\s\S]*?<\/code>|<m\b[^>]*>|<\/m\s*>"#,
        options: [.caseInsensitive]
    )
    private static let leadingThinkBlockRegex = try! NSRegularExpression(
        pattern: #"^(?:\s*<think(?:\s[^>]*)?>[\s\S]*?<\/think>\s*)+"#,
        options: [.caseInsensitive]
    )
    private static let literalThinkTagRegex = try! NSRegularExpression(
        pattern: #"<think\b"#,
        options: [.caseInsensitive]
    )
    private static let segTagRegex = try! NSRegularExpression(
        pattern: #"<seg\b[^>]*?\bid=["']?(\d+)["']?(?=\s|>)[^>]*>((?:(?!<seg\b)[\s\S])*?)<\/seg>"#,
        options: [.caseInsensitive]
    )
    private static let straySegTagRegex = try! NSRegularExpression(
        pattern: #"<\/?seg\b"#,
        options: [.caseInsensitive]
    )
    private static let xmlEntityRegex = try! NSRegularExpression(
        pattern: #"&(amp|lt|gt|quot|apos);"#,
        options: [.caseInsensitive]
    )

    private let session: URLSession
    private let cooldownSeconds: TimeInterval
    private var reasoningModeCache: [String: ReasoningEffort] = [:]
    private var reasoningCacheOrder: [String] = []
    private var resolvedEndpointCache: [String: URL] = [:]
    private var resolvedEndpointOrder: [String] = []
    private var profileCooldownUntil: [String: Date] = [:]

    private static let htmlResponseErrorMessage =
        "在线 AI 返回了网页内容（text/html），请检查 Base URL 是否缺少 /v1（例如 https://example.com/v1）或路径配置有误。"

    public init(session: URLSession = .shared, cooldownSeconds: TimeInterval = 60) {
        self.session = session
        self.cooldownSeconds = max(0, cooldownSeconds)
    }

    public func resetRuntimeCaches() {
        reasoningModeCache.removeAll()
        reasoningCacheOrder.removeAll()
        resolvedEndpointCache.removeAll()
        resolvedEndpointOrder.removeAll()
        profileCooldownUntil.removeAll()
    }

    // MARK: - Public APIs

    /// Tests a single translation profile directly without failing over to any other profile.
    public func testProfile(_ profile: LocalTranslationProfile) async throws -> LocalTranslationTestResult {
        try validateProfile(profile)
        let started = ContinuousClock.now
        let translated = try await translateTextsWithSingleProfile(
            profile,
            texts: ["Hello, Suhui local translation."],
            language: .zhCN
        )
        let elapsed = started.duration(to: .now)
        let ms = Int(elapsed.components.seconds * 1_000 + elapsed.components.attoseconds / 1_000_000_000_000_000)
        clearCooldown(for: profile.id)
        return LocalTranslationTestResult(
            translatedText: translated.first ?? "",
            elapsedMilliseconds: max(0, ms),
            profileName: profile.displayName
        )
    }

    /// Tests the full config using its configured priority and automatic failover.
    public func testConfig(_ config: LocalTranslationConfig) async throws -> LocalTranslationTestResult {
        let profiles = config.activeProfiles
        guard !profiles.isEmpty else {
            throw LocalTranslationError.missingConfiguration("请先在「设置 → 翻译 → 翻译服务配置」中添加并启用本机翻译模型与 API Key。")
        }
        let started = ContinuousClock.now
        let outcome = try await translateTextsWithFailover(
            profiles: profiles,
            texts: ["Hello, Suhui local translation."],
            language: .zhCN
        )
        let elapsed = started.duration(to: .now)
        let ms = Int(elapsed.components.seconds * 1_000 + elapsed.components.attoseconds / 1_000_000_000_000_000)
        return LocalTranslationTestResult(
            translatedText: outcome.translations.first ?? "",
            elapsedMilliseconds: max(0, ms),
            profileName: outcome.profileName
        )
    }

    public func translateSelection(
        text: String,
        language: TranslationLanguage,
        config: LocalTranslationConfig,
        feedId: String? = nil,
        category: String? = nil,
        articleTitle: String? = nil,
        glossaryEntries: [TranslationGlossaryEntry] = []
    ) async throws -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw LocalTranslationError.emptySelection }
        guard trimmed.count <= Self.maxSelectionCharacters else {
            throw LocalTranslationError.selectionTooLong(maxCharacters: Self.maxSelectionCharacters)
        }
        let profiles = config.activeProfiles
        guard !profiles.isEmpty else {
            throw LocalTranslationError.missingConfiguration("请先在「设置 → 翻译 → 翻译服务配置」中添加并启用本机翻译模型与 API Key。")
        }
        let normalizedTitle = articleTitle
            .map { decodeHTMLEntities($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
        let selectedGlossary = TranslationGlossaryMatcher.selectForTexts(
            entries: glossaryEntries,
            texts: [trimmed],
            language: language,
            feedId: feedId,
            category: category
        )
        let context = TranslationRequestContext(
            articleTitle: normalizedTitle,
            previousParagraph: nil,
            glossary: selectedGlossary,
            hasInlineCode: false
        )
        let outcome = try await translateTextsWithFailover(
            profiles: profiles,
            texts: [trimmed],
            language: language,
            context: context
        )
        return outcome.translations.first ?? ""
    }

    private struct ArticleRecovery {
        let plan: HTMLTranslationPlan
        let decodedTitle: String?
        let titleHash: String?
        let title: String?
        let hashes: [String]
        var units: [Int: String] = [:]
        var missing: [Int] = []
        var total: Int { plan.batches.count + (titleHash == nil ? 0 : 1) }
        var completed: Int { total - missing.count - (titleHash != nil && title == nil ? 1 : 0) }

        // Rendering tolerates missing <m> tags. A checkpoint must still contain every marker.
        private static let markupTag = try! NSRegularExpression(
            pattern: #"</m\s*>|<m\b[^>]*?\bid=["']?(\d+)["']?[^>]*>"#, options: .caseInsensitive
        )

        private static func valid(_ value: String, unit: Int, plan: HTMLTranslationPlan) -> Bool {
            guard (try? plan.validateTranslatedUnit(value, at: unit)) != nil else { return false }
            var ids = Set(plan.inlineMarkups(forUnitAt: unit).map(\.id))
            guard !ids.isEmpty else { return true }
            let string = value as NSString
            var depth = 0
            for tag in markupTag.matches(in: value, range: NSRange(location: 0, length: string.length)) {
                let range = tag.range(at: 1)
                if range.location == NSNotFound {
                    depth -= 1
                    if depth < 0 { return false }
                } else {
                    guard let id = Int(string.substring(with: range)), ids.remove(id) != nil else { return false }
                    depth += 1
                }
            }
            return depth == 0 && ids.isEmpty
        }

        init(title source: String?, html: String, target: TranslationTarget, existingTitle: String?,
             saved: [LocalTranslationBatch]) {
            plan = HTMLTranslationPlan(html: html)
            decodedTitle = source.map { decodeHTMLEntities($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            let titles = saved.filter { $0.target == "title" }
            if let decodedTitle, HTMLTranslationPlan.containsTranslatableCharacter(decodedTitle),
               existingTitle == nil || !titles.isEmpty {
                let hash = LocalTranslationBatch.hash([decodedTitle])
                titleHash = hash
                title = titles.first { $0.sourceHash == hash && $0.values.count == 1 }?.values.first
            } else {
                titleHash = nil
                title = existingTitle
            }

            hashes = plan.batches.map { LocalTranslationBatch.hash($0.texts) }
            var byHash: [String: [String]] = [:]
            for batch in saved where batch.target == target.rawValue { byHash[batch.sourceHash] = batch.values }
            for (index, batch) in plan.batches.enumerated() {
                guard let values = byHash[hashes[index]], values.count == batch.texts.count,
                      zip(batch.unitIndices, values).allSatisfy({ Self.valid($1, unit: $0, plan: plan) })
                else {
                    missing.append(index)
                    continue
                }
                for (unit, text) in zip(batch.unitIndices, values) { units[unit] = text }
            }
        }
    }

    public func restoredArticle(
        entryId: String, title: String?, html: String, target: TranslationTarget, language: TranslationLanguage,
        existing: PersistedEntryTranslation?, saved: [LocalTranslationBatch]
    ) -> PersistedEntryTranslation {
        let restored = ArticleRecovery(title: title, html: html, target: target, existingTitle: existing?.title, saved: saved)
        let body = restored.units.isEmpty ? nil : restored.plan.rebuildPartial(restored.units)
        return .init(entryId: entryId, language: language, title: restored.title ?? existing?.title,
                     description: existing?.description, content: target == .content ? body : existing?.content,
                     readabilityContent: target == .readabilityContent ? body : existing?.readabilityContent,
                     complete: false, completedBatches: restored.completed, totalBatches: restored.total)
    }

    private static func matchesTitle(_ decodedTitle: String?, term: String?) -> Bool {
        guard let decodedTitle, HTMLTranslationPlan.containsTranslatableCharacter(decodedTitle),
              let term = term?.trimmingCharacters(in: .whitespacesAndNewlines), !term.isEmpty else { return false }
        return TranslationGlossaryMatcher.matchesTerm(in: decodedTitle, source: term)
    }

    public func matchingBatchHashes(
        title: String?, html: String, existingHTML: String?, matchTerm: String, selectedParagraphText: String?
    ) -> (title: Set<String>, body: Set<String>) {
        let decoded = title.map { decodeHTMLEntities($0).trimmingCharacters(in: .whitespacesAndNewlines) }
        var titles = Set<String>()
        if let decoded, Self.matchesTitle(decoded, term: matchTerm) {
            titles.insert(LocalTranslationBatch.hash([decoded]))
        }
        var body = Set<String>()
        if let blocks = HTMLBlockRetranslationPlan(sourceHTML: html, existingTranslatedHTML: existingHTML ?? html) {
            for index in blocks.matchingBlockIndices(matchTerm: matchTerm, selectedParagraphText: selectedParagraphText) {
                let plan = HTMLTranslationPlan(html: blocks.blocks[index].sourceHTML)
                for batch in plan.batches { body.insert(LocalTranslationBatch.hash(batch.texts)) }
            }
        }
        return (titles, body)
    }

    public func translateArticle(
        entryId: String,
        title: String?,
        html: String,
        target: TranslationTarget,
        language: TranslationLanguage,
        config: LocalTranslationConfig,
        existing: PersistedEntryTranslation? = nil,
        force: Bool = false,
        maxConcurrency: Int = 4,
        feedId: String? = nil,
        category: String? = nil,
        articleTitle: String? = nil,
        glossaryEntries: [TranslationGlossaryEntry] = [],
        saved: [LocalTranslationBatch] = [],
        onBatchesCompleted: (@Sendable ([LocalTranslationBatch]) async -> Void)? = nil,
        onBatchFailed: (@Sendable (Error) async -> Void)? = nil,
        onProgress: (@Sendable (GeneratedEntryTranslation) async -> Void)? = nil
    ) async throws -> GeneratedEntryTranslation {
        let profiles = config.activeProfiles
        guard !profiles.isEmpty else {
            throw LocalTranslationError.missingConfiguration("请先在「设置 → 翻译 → 翻译服务配置」中添加并启用本机翻译模型与 API Key。")
        }
        for profile in profiles {
            try validateProfile(profile)
        }

        let restored = ArticleRecovery(title: title, html: html, target: target,
                                       existingTitle: force ? nil : existing?.title, saved: force ? [] : saved)
        let plan = restored.plan
        let decodedTitle = restored.decodedTitle
        let contextArticleTitle = articleTitle
            .map { decodeHTMLEntities($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
            ?? ((decodedTitle?.isEmpty == false) ? decodedTitle : nil)
        let sessionId = UUID().uuidString
        let preservedDescription = existing?.description
        let preservedOtherContent = target == .readabilityContent ? existing?.content : nil
        let preservedOtherReadability = target == .content ? existing?.readabilityContent : nil

        struct IndexedBatch: Sendable {
            let batchIndex: Int
            let batch: HTMLTranslationPlan.Batch
        }

        enum WorkItem: Sendable {
            case title(String)
            case singleBody(IndexedBatch)
            case coalescedBody([IndexedBatch])
        }

        var items: [WorkItem] = []
        if restored.titleHash != nil, restored.title == nil, let decodedTitle {
            items.append(.title(decodedTitle))
        }

        if restored.missing.count <= 3 {
            for idx in restored.missing {
                let batch = plan.batches[idx]
                items.append(.singleBody(IndexedBatch(batchIndex: idx, batch: batch)))
            }
        } else {
            var currentGroup: [IndexedBatch] = []
            var currentGroupUTF16 = 0

            func flushCoalescedGroup() {
                guard !currentGroup.isEmpty else { return }
                if currentGroup.count == 1 {
                    items.append(.singleBody(currentGroup[0]))
                } else {
                    items.append(.coalescedBody(currentGroup))
                }
                currentGroup.removeAll(keepingCapacity: true)
                currentGroupUTF16 = 0
            }

            for (offset, idx) in restored.missing.enumerated() {
                let batch = plan.batches[idx]
                let entry = IndexedBatch(batchIndex: idx, batch: batch)
                if offset < 2 {
                    items.append(.singleBody(entry))
                    continue
                }
                let isEligible: Bool = {
                    guard batch.texts.count == 1 else { return false }
                    let text = batch.texts[0]
                    let len = (text as NSString).length
                    guard len < Self.maxCoalescedSegmentUTF16Length else { return false }
                    return Self.straySegTagRegex.firstMatch(in: text, range: NSRange(location: 0, length: len)) == nil
                }()
                guard isEligible else {
                    flushCoalescedGroup()
                    items.append(.singleBody(entry))
                    continue
                }
                let textLen = (batch.texts[0] as NSString).length
                if currentGroup.count >= Self.maxCoalescedGroupCount ||
                    (!currentGroup.isEmpty && currentGroupUTF16 + textLen > Self.maxCoalescedGroupUTF16Length) {
                    flushCoalescedGroup()
                }
                currentGroup.append(entry)
                currentGroupUTF16 += textLen
            }
            flushCoalescedGroup()
        }

        let totalBatches = restored.total
        if totalBatches == 0 {
            let result = GeneratedEntryTranslation(
                batchState: TranslationBatchState(
                    revision: 1,
                    sessionId: sessionId,
                    target: target,
                    completedBatches: 0,
                    totalBatches: 0,
                    failedBatches: []
                ),
                entryId: entryId,
                language: language,
                title: restored.title ?? decodedTitle,
                description: preservedDescription,
                content: target == .content ? html : preservedOtherContent,
                readabilityContent: target == .readabilityContent ? html : preservedOtherReadability
            )
            await onProgress?(result)
            return result
        }

        struct SucceededBodyBatch: Sendable {
            let batchIndex: Int
            let translations: [String]
        }

        struct FailedLogicalBatch: Sendable {
            let target: String
            let batchIndex: Int
            let error: Error
        }

        struct WorkOutcome: Sendable {
            let wasCancelled: Bool
            let sawFatalAuth: Bool
            let translatedTitle: String?
            let succeededBodyBatches: [SucceededBodyBatch]
            let failures: [FailedLogicalBatch]
        }

        struct GroupResult: Sendable {
            let wasCancelled: Bool
            let completedBatches: Int
            let firstError: (any Error)?
            let finalSnapshot: GeneratedEntryTranslation
        }

        @Sendable
        func translateSingleBody(_ entry: IndexedBatch) async throws -> SucceededBodyBatch {
            let batch = entry.batch
            let matchTexts = batch.plainText.isEmpty ? batch.texts : [batch.plainText] + batch.texts
            let glossary = TranslationGlossaryMatcher.selectForTexts(
                entries: glossaryEntries,
                texts: matchTexts,
                language: language,
                feedId: feedId,
                category: category
            )
            let context = TranslationRequestContext(
                articleTitle: contextArticleTitle,
                previousParagraph: batch.previousParagraph,
                glossary: glossary,
                hasInlineCode: batch.hasInlineCode,
                hasInlineMarkup: batch.hasInlineMarkup,
                segmentBatch: false
            )
            let validator: (@Sendable (Int, String) throws -> Void)?
            if batch.hasInlineCode {
                validator = { @Sendable offset, translated in
                    guard offset < batch.unitIndices.count else { return }
                    _ = try plan.validateTranslatedUnit(translated, at: batch.unitIndices[offset])
                }
            } else {
                validator = nil
            }
            let outcome = try await self.translateTextsWithFailover(
                profiles: profiles,
                texts: batch.texts,
                language: language,
                context: context,
                validateItem: validator
            )
            return SucceededBodyBatch(batchIndex: entry.batchIndex, translations: outcome.translations)
        }

        let concurrencyLimit = max(1, min(maxConcurrency, items.count))
        let groupResult: GroupResult = await withTaskGroup(of: WorkOutcome.self) { group in
            var translatedTitle = restored.title
            var translatedUnits = restored.units
            var completedBatches = restored.completed
            var failures: [TranslationBatchState.Failure] = []
            var firstError: (any Error)?
            var revision = 0
            var fatalAuthStopped = false
            var nextIndex = 0
            var wasCancelled = false

            func makeSnapshot() -> GeneratedEntryTranslation {
                revision += 1
                let rebuiltHTML = translatedUnits.isEmpty ? nil : plan.rebuildPartial(translatedUnits)
                return GeneratedEntryTranslation(
                    batchState: TranslationBatchState(
                        revision: revision,
                        sessionId: sessionId,
                        target: target,
                        completedBatches: completedBatches,
                        totalBatches: totalBatches,
                        failedBatches: failures
                    ),
                    entryId: entryId,
                    language: language,
                    title: translatedTitle,
                    description: preservedDescription,
                    content: target == .content ? rebuiltHTML : preservedOtherContent,
                    readabilityContent: target == .readabilityContent ? rebuiltHTML : preservedOtherReadability
                )
            }

            func scheduleNext() {
                guard !fatalAuthStopped, !wasCancelled, !Task.isCancelled, nextIndex < items.count else { return }
                let item = items[nextIndex]
                nextIndex += 1
                group.addTask {
                    switch item {
                    case let .title(t):
                        do {
                            let glossary = TranslationGlossaryMatcher.selectForTexts(
                                entries: glossaryEntries,
                                texts: [t],
                                language: language,
                                feedId: feedId,
                                category: category
                            )
                            let context = TranslationRequestContext(
                                articleTitle: nil,
                                previousParagraph: nil,
                                glossary: glossary,
                                hasInlineCode: false
                            )
                            let outcome = try await self.translateTextsWithFailover(
                                profiles: profiles,
                                texts: [t],
                                language: language,
                                context: context
                            )
                            return WorkOutcome(
                                wasCancelled: false,
                                sawFatalAuth: false,
                                translatedTitle: outcome.translations.first,
                                succeededBodyBatches: [],
                                failures: []
                            )
                        } catch is CancellationError {
                            return WorkOutcome(wasCancelled: true, sawFatalAuth: false, translatedTitle: nil, succeededBodyBatches: [], failures: [])
                        } catch {
                            let isFatal = (error as? LocalTranslationError)?.isFatalAuthFailure == true
                            return WorkOutcome(
                                wasCancelled: false,
                                sawFatalAuth: isFatal,
                                translatedTitle: nil,
                                succeededBodyBatches: [],
                                failures: [FailedLogicalBatch(target: "title", batchIndex: 0, error: error)]
                            )
                        }

                    case let .singleBody(entry):
                        do {
                            let bodyResult = try await translateSingleBody(entry)
                            return WorkOutcome(
                                wasCancelled: false,
                                sawFatalAuth: false,
                                translatedTitle: nil,
                                succeededBodyBatches: [bodyResult],
                                failures: []
                            )
                        } catch is CancellationError {
                            return WorkOutcome(wasCancelled: true, sawFatalAuth: false, translatedTitle: nil, succeededBodyBatches: [], failures: [])
                        } catch {
                            let isFatal = (error as? LocalTranslationError)?.isFatalAuthFailure == true
                            return WorkOutcome(
                                wasCancelled: false,
                                sawFatalAuth: isFatal,
                                translatedTitle: nil,
                                succeededBodyBatches: [],
                                failures: [FailedLogicalBatch(target: target.rawValue, batchIndex: entry.batchIndex, error: error)]
                            )
                        }

                    case let .coalescedBody(entries):
                        let groupTexts = entries.map { $0.batch.texts[0] }
                        var unionGlossary: [TranslationGlossaryPromptItem] = []
                        var seenGlossaryKeys: Set<String> = []
                        for entry in entries {
                            let batch = entry.batch
                            let matchTexts = batch.plainText.isEmpty ? batch.texts : [batch.plainText] + batch.texts
                            let selected = TranslationGlossaryMatcher.selectForTexts(
                                entries: glossaryEntries,
                                texts: matchTexts,
                                language: language,
                                feedId: feedId,
                                category: category
                            )
                            for g in selected {
                                let key = "\(g.source)\u{0}\(g.target)\u{0}\(g.when ?? "")"
                                if seenGlossaryKeys.insert(key).inserted {
                                    unionGlossary.append(g)
                                }
                            }
                        }

                        let context = TranslationRequestContext(
                            articleTitle: contextArticleTitle,
                            previousParagraph: entries.first?.batch.previousParagraph,
                            glossary: unionGlossary,
                            hasInlineCode: entries.contains { $0.batch.hasInlineCode },
                            hasInlineMarkup: entries.contains { $0.batch.hasInlineMarkup },
                            segmentBatch: true
                        )

                        do {
                            let outcome = try await self.translateTextsWithFailover(
                                profiles: profiles,
                                texts: groupTexts,
                                language: language,
                                context: context,
                                validateItem: { @Sendable offset, translated in
                                    let batch = entries[offset].batch
                                    if batch.hasInlineCode, let unitIndex = batch.unitIndices.first {
                                        _ = try plan.validateTranslatedUnit(translated, at: unitIndex)
                                    }
                                }
                            )
                            let succeeded = entries.enumerated().map { offset, entry in
                                SucceededBodyBatch(
                                    batchIndex: entry.batchIndex,
                                    translations: offset < outcome.translations.count ? [outcome.translations[offset]] : []
                                )
                            }
                            return WorkOutcome(
                                wasCancelled: false,
                                sawFatalAuth: false,
                                translatedTitle: nil,
                                succeededBodyBatches: succeeded,
                                failures: []
                            )
                        } catch is CancellationError {
                            return WorkOutcome(wasCancelled: true, sawFatalAuth: false, translatedTitle: nil, succeededBodyBatches: [], failures: [])
                        } catch {
                            guard let partial = error as? SegmentBatchPartialError else {
                                let isFatal = (error as? LocalTranslationError)?.isFatalAuthFailure == true
                                let failed = entries.map {
                                    FailedLogicalBatch(target: target.rawValue, batchIndex: $0.batchIndex, error: error)
                                }
                                return WorkOutcome(
                                    wasCancelled: false,
                                    sawFatalAuth: isFatal,
                                    translatedTitle: nil,
                                    succeededBodyBatches: [],
                                    failures: failed
                                )
                            }

                            let salvaged = partial.salvagedByIndex
                            var succeeded: [SucceededBodyBatch] = []
                            var failed: [FailedLogicalBatch] = []
                            var sawFatal = false
                            var lastFatalError: Error?
                            // Collect all salvaged segments before the first cancellable single request.
                            for (offset, entry) in entries.enumerated() {
                                if let text = salvaged[offset] {
                                    succeeded.append(.init(batchIndex: entry.batchIndex, translations: [text]))
                                }
                            }
                            for (offset, entry) in entries.enumerated() where salvaged[offset] == nil {
                                if !partial.allowSingleFallback {
                                    sawFatal = partial.underlying.isFatalAuthFailure
                                    failed.append(.init(target: target.rawValue, batchIndex: entry.batchIndex, error: partial.underlying))
                                    continue
                                }
                                if let fatalErr = lastFatalError {
                                    failed.append(FailedLogicalBatch(target: target.rawValue, batchIndex: entry.batchIndex, error: fatalErr))
                                    continue
                                }
                                do {
                                    let singleResult = try await translateSingleBody(entry)
                                    succeeded.append(singleResult)
                                } catch is CancellationError {
                                    return WorkOutcome(wasCancelled: true, sawFatalAuth: sawFatal, translatedTitle: nil, succeededBodyBatches: succeeded, failures: failed)
                                } catch {
                                    if (error as? LocalTranslationError)?.isFatalAuthFailure == true {
                                        sawFatal = true
                                        lastFatalError = error
                                    }
                                    failed.append(FailedLogicalBatch(target: target.rawValue, batchIndex: entry.batchIndex, error: error))
                                }
                            }

                            return WorkOutcome(
                                wasCancelled: false,
                                sawFatalAuth: sawFatal,
                                translatedTitle: nil,
                                succeededBodyBatches: succeeded,
                                failures: failed
                            )
                        }
                    }
                }
            }

            if restored.completed > 0 { await onProgress?(makeSnapshot()) }
            for _ in 0..<concurrencyLimit {
                scheduleNext()
            }

            while let outcome = await group.next() {
                if Task.isCancelled || outcome.wasCancelled {
                    wasCancelled = true
                    group.cancelAll()
                }
                var completed: [LocalTranslationBatch] = []
                if let titleText = outcome.translatedTitle, let hash = restored.titleHash {
                    translatedTitle = titleText
                    completed.append(.init(target: "title", sourceHash: hash, values: [titleText]))
                }
                for body in outcome.succeededBodyBatches {
                    let index = body.batchIndex
                    completed.append(.init(target: target.rawValue, sourceHash: restored.hashes[index], values: body.translations))
                    for (unit, text) in zip(plan.batches[index].unitIndices, body.translations) {
                        translatedUnits[unit] = text
                    }
                }
                completedBatches += completed.count
                if !completed.isEmpty { await onBatchesCompleted?(completed) }
                if outcome.sawFatalAuth {
                    fatalAuthStopped = true
                }
                for failure in outcome.failures {
                    await onBatchFailed?(failure.error)
                    if firstError == nil { firstError = failure.error }
                    failures.append(TranslationBatchState.Failure(
                        id: "\(failure.target)-\(failure.batchIndex)",
                        target: failure.target,
                        batchIndex: failure.batchIndex,
                        error: failure.error.localizedDescription
                    ))
                }

                await onProgress?(makeSnapshot())
                scheduleNext()
            }

            return GroupResult(
                wasCancelled: wasCancelled,
                completedBatches: completedBatches,
                firstError: firstError,
                finalSnapshot: makeSnapshot()
            )
        }

        if groupResult.wasCancelled { throw CancellationError() }
        try Task.checkCancellation()

        if groupResult.completedBatches == 0, let firstError = groupResult.firstError {
            throw firstError
        }

        return groupResult.finalSnapshot
    }

    public func retranslateArticleMatches(
        entryId: String,
        title: String?,
        html: String,
        existingHTML: String?,
        target: TranslationTarget,
        language: TranslationLanguage,
        config: LocalTranslationConfig,
        existing: PersistedEntryTranslation? = nil,
        matchTerm: String? = nil,
        selectedParagraphText: String? = nil,
        feedId: String? = nil,
        category: String? = nil,
        articleTitle: String? = nil,
        glossaryEntries: [TranslationGlossaryEntry] = [],
        maxConcurrency: Int = 4,
        onBatchesCompleted: (@Sendable ([LocalTranslationBatch]) async -> Void)? = nil,
        onBatchFailed: (@Sendable (Error) async -> Void)? = nil,
        onProgress: (@Sendable (GeneratedEntryTranslation) async -> Void)? = nil
    ) async throws -> RetranslateEntryMatchesResult {
        let profiles = config.activeProfiles
        guard !profiles.isEmpty else {
            throw LocalTranslationError.missingConfiguration("请先在「设置 → 翻译 → 翻译服务配置」中添加并启用本机翻译模型与 API Key。")
        }
        for profile in profiles {
            try validateProfile(profile)
        }

        guard let existingHTML,
              !existingHTML.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let blockPlan = HTMLBlockRetranslationPlan(sourceHTML: html, existingTranslatedHTML: existingHTML) else {
            let full = try await translateArticle(
                entryId: entryId,
                title: title,
                html: html,
                target: target,
                language: language,
                config: config,
                existing: existing,
                force: true,
                maxConcurrency: maxConcurrency,
                feedId: feedId,
                category: category,
                articleTitle: articleTitle,
                glossaryEntries: glossaryEntries,
                onBatchesCompleted: onBatchesCompleted,
                onBatchFailed: onBatchFailed,
                onProgress: onProgress
            )
            return RetranslateEntryMatchesResult(
                translation: full,
                matchedBatches: full.batchState?.completedBatches ?? 0,
                mode: .full
            )
        }

        let decodedTitle = title.map { decodeHTMLEntities($0) }?.trimmingCharacters(in: .whitespacesAndNewlines)
        let contextArticleTitle = articleTitle
            .map { decodeHTMLEntities($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
            ?? ((decodedTitle?.isEmpty == false) ? decodedTitle : nil)

        let matchedBlockIndices = blockPlan.matchingBlockIndices(
            matchTerm: matchTerm,
            selectedParagraphText: selectedParagraphText
        )

        let shouldRetranslateTitle = Self.matchesTitle(decodedTitle, term: matchTerm)

        let sessionId = UUID().uuidString
        let preservedDescription = existing?.description
        let preservedOtherContent = target == .readabilityContent ? existing?.content : nil
        let preservedOtherReadability = target == .content ? existing?.readabilityContent : nil

        enum MatchWorkItem: Sendable {
            case title(String)
            case block(blockIndex: Int, block: HTMLBlockRetranslationPlan.Block, plan: HTMLTranslationPlan)
        }

        var items: [MatchWorkItem] = []
        if shouldRetranslateTitle, let decodedTitle {
            items.append(.title(decodedTitle))
        }
        for blockIndex in matchedBlockIndices {
            let block = blockPlan.blocks[blockIndex]
            let subPlan = HTMLTranslationPlan(html: block.sourceHTML)
            if !subPlan.batches.isEmpty {
                items.append(.block(blockIndex: blockIndex, block: block, plan: subPlan))
            }
        }

        if items.isEmpty {
            let unchanged = GeneratedEntryTranslation(
                batchState: TranslationBatchState(
                    revision: 1,
                    sessionId: sessionId,
                    target: target,
                    completedBatches: 0,
                    totalBatches: 0,
                    failedBatches: []
                ),
                entryId: entryId,
                language: language,
                title: existing?.title,
                description: preservedDescription,
                content: target == .content ? existingHTML : preservedOtherContent,
                readabilityContent: target == .readabilityContent ? existingHTML : preservedOtherReadability
            )
            return RetranslateEntryMatchesResult(translation: unchanged, matchedBatches: 0, mode: .none)
        }

        struct MatchWorkOutcome: Sendable {
            let item: MatchWorkItem
            let result: Result<String, Error>
        }

        struct MatchGroupResult: Sendable {
            let wasCancelled: Bool
            let completedCount: Int
            let firstError: (any Error)?
            let finalSnapshot: GeneratedEntryTranslation
        }

        let totalItems = items.count
        let concurrencyLimit = max(1, min(maxConcurrency, totalItems))
        let groupResult: MatchGroupResult = await withTaskGroup(of: MatchWorkOutcome.self) { group in
            var translatedTitle = existing?.title
            var updatedBlockHTML: [Int: String] = [:]
            var completedCount = 0
            var failures: [TranslationBatchState.Failure] = []
            var firstError: (any Error)?
            var revision = 0
            var fatalAuthStopped = false
            var nextIndex = 0
            var wasCancelled = false

            func makeSnapshot() -> GeneratedEntryTranslation {
                revision += 1
                let spliced = blockPlan.splice(updatedBlockHTML)
                return GeneratedEntryTranslation(
                    batchState: TranslationBatchState(
                        revision: revision,
                        sessionId: sessionId,
                        target: target,
                        completedBatches: completedCount,
                        totalBatches: totalItems,
                        failedBatches: failures
                    ),
                    entryId: entryId,
                    language: language,
                    title: translatedTitle,
                    description: preservedDescription,
                    content: target == .content ? spliced : preservedOtherContent,
                    readabilityContent: target == .readabilityContent ? spliced : preservedOtherReadability
                )
            }

            func scheduleNext() {
                guard !fatalAuthStopped, !wasCancelled, !Task.isCancelled, nextIndex < items.count else { return }
                let item = items[nextIndex]
                nextIndex += 1
                group.addTask {
                    do {
                        switch item {
                        case let .title(t):
                            let glossary = TranslationGlossaryMatcher.selectForTexts(
                                entries: glossaryEntries,
                                texts: [t],
                                language: language,
                                feedId: feedId,
                                category: category
                            )
                            let context = TranslationRequestContext(
                                articleTitle: nil,
                                previousParagraph: nil,
                                glossary: glossary,
                                hasInlineCode: false
                            )
                            let outcome = try await self.translateTextsWithFailover(
                                profiles: profiles,
                                texts: [t],
                                language: language,
                                context: context
                            )
                            return MatchWorkOutcome(item: item, result: .success(outcome.translations.first ?? t))

                        case let .block(_, block, subPlan):
                            var translatedUnits: [Int: String] = [:]
                            var previousForSubBatch = block.previousParagraph
                            for batch in subPlan.batches {
                                let matchTexts = [block.sourcePlainText] + batch.texts
                                let glossary = TranslationGlossaryMatcher.selectForTexts(
                                    entries: glossaryEntries,
                                    texts: matchTexts,
                                    language: language,
                                    feedId: feedId,
                                    category: category
                                )
                                let context = TranslationRequestContext(
                                    articleTitle: contextArticleTitle,
                                    previousParagraph: previousForSubBatch,
                                    glossary: glossary,
                                    hasInlineCode: batch.hasInlineCode,
                                    hasInlineMarkup: batch.hasInlineMarkup
                                )
                                let validator: (@Sendable (Int, String) throws -> Void)?
                                if batch.hasInlineCode {
                                    validator = { @Sendable offset, translated in
                                        guard offset < batch.unitIndices.count else { return }
                                        _ = try subPlan.validateTranslatedUnit(translated, at: batch.unitIndices[offset])
                                    }
                                } else {
                                    validator = nil
                                }
                                let outcome = try await self.translateTextsWithFailover(
                                    profiles: profiles,
                                    texts: batch.texts,
                                    language: language,
                                    context: context,
                                    validateItem: validator
                                )
                                for (offset, unitIndex) in batch.unitIndices.enumerated() where offset < outcome.translations.count {
                                    translatedUnits[unitIndex] = outcome.translations[offset]
                                }
                                if !batch.plainText.isEmpty {
                                    previousForSubBatch = HTMLTranslationPlan.capPreviousParagraph(batch.plainText)
                                }
                            }
                            let rebuiltBlock = try subPlan.tryRebuildPartial(translatedUnits)
                            return MatchWorkOutcome(item: item, result: .success(rebuiltBlock))
                        }
                    } catch {
                        return MatchWorkOutcome(item: item, result: .failure(error))
                    }
                }
            }

            for _ in 0..<concurrencyLimit {
                scheduleNext()
            }

            while let outcome = await group.next() {
                if Task.isCancelled {
                    wasCancelled = true
                    group.cancelAll()
                    break
                }
                switch outcome.result {
                case let .success(value):
                    completedCount += 1
                    switch outcome.item {
                    case .title:
                        translatedTitle = value
                    case let .block(blockIndex, _, _):
                        updatedBlockHTML[blockIndex] = value
                    }
                case let .failure(error):
                    if error is CancellationError {
                        wasCancelled = true
                        group.cancelAll()
                        break
                    }
                    if firstError == nil { firstError = error }
                    if let localErr = error as? LocalTranslationError, localErr.isFatalAuthFailure {
                        fatalAuthStopped = true
                    }
                    let failureTarget: String
                    let idx: Int
                    switch outcome.item {
                    case .title:
                        failureTarget = "title"
                        idx = 0
                    case let .block(blockIndex, _, _):
                        failureTarget = target.rawValue
                        idx = blockIndex
                    }
                    failures.append(TranslationBatchState.Failure(
                        id: "\(failureTarget)-\(idx)",
                        target: failureTarget,
                        batchIndex: idx,
                        error: error.localizedDescription
                    ))
                }

                if wasCancelled { break }
                await onProgress?(makeSnapshot())
                scheduleNext()
            }

            return MatchGroupResult(
                wasCancelled: wasCancelled,
                completedCount: completedCount,
                firstError: firstError,
                finalSnapshot: makeSnapshot()
            )
        }

        if groupResult.wasCancelled { throw CancellationError() }
        try Task.checkCancellation()

        if groupResult.completedCount == 0, let firstError = groupResult.firstError {
            throw firstError
        }

        return RetranslateEntryMatchesResult(
            translation: groupResult.finalSnapshot,
            matchedBatches: groupResult.completedCount,
            mode: .blocks
        )
    }

    // MARK: - Failover & Cooldown

    private struct FailoverOutcome: Sendable {
        let translations: [String]
        let profileName: String
    }

    private struct SegmentBatchPartialError: Error, Sendable {
        let salvagedByIndex: [Int: String]
        let underlying: LocalTranslationError
        let allowSingleFallback: Bool
    }

    private func orderedProfilesForAttempt(_ profiles: [LocalTranslationProfile]) -> [LocalTranslationProfile] {
        let now = Date()
        var available: [LocalTranslationProfile] = []
        var coolingDown: [LocalTranslationProfile] = []
        for profile in profiles {
            if let until = profileCooldownUntil[profile.id], until > now {
                coolingDown.append(profile)
            } else {
                profileCooldownUntil.removeValue(forKey: profile.id)
                available.append(profile)
            }
        }
        return available + coolingDown
    }

    private func markCooldown(for profileId: String) {
        guard cooldownSeconds > 0 else { return }
        profileCooldownUntil[profileId] = Date().addingTimeInterval(cooldownSeconds)
    }

    private func clearCooldown(for profileId: String) {
        profileCooldownUntil.removeValue(forKey: profileId)
    }

    private func translateTextsWithFailover(
        profiles: [LocalTranslationProfile],
        texts: [String],
        language: TranslationLanguage,
        context: TranslationRequestContext = TranslationRequestContext(),
        validateItem: (@Sendable (Int, String) throws -> Void)? = nil
    ) async throws -> FailoverOutcome {
        guard !texts.isEmpty else {
            return FailoverOutcome(translations: [], profileName: profiles.first?.displayName ?? "")
        }

        let ordered = orderedProfilesForAttempt(profiles)
        var attempts: [(profile: LocalTranslationProfile, error: Error)] = []

        for profile in ordered {
            try Task.checkCancellation()
            do {
                let translations = try await translateTextsWithSingleProfile(
                    profile,
                    texts: texts,
                    language: language,
                    context: context
                )
                if let validateItem {
                    if context.segmentBatch && texts.count > 1 {
                        var salvaged: [Int: String] = [:]
                        var firstErr: Error?
                        for (offset, text) in translations.enumerated() {
                            do {
                                try validateItem(offset, text)
                                salvaged[offset] = text
                            } catch {
                                if firstErr == nil { firstErr = error }
                            }
                        }
                        if let firstErr {
                            let underlying = (firstErr as? LocalTranslationError)
                                ?? .invalidResponse(firstErr.localizedDescription)
                            throw SegmentBatchPartialError(
                                salvagedByIndex: salvaged,
                                underlying: underlying,
                                allowSingleFallback: true
                            )
                        }
                    } else {
                        for (offset, text) in translations.enumerated() {
                            try validateItem(offset, text)
                        }
                    }
                }
                clearCooldown(for: profile.id)
                return FailoverOutcome(translations: translations, profileName: profile.displayName)
            } catch is CancellationError {
                throw CancellationError()
            } catch let partial as SegmentBatchPartialError {
                var validSalvaged: [Int: String] = [:]
                for (offset, text) in partial.salvagedByIndex {
                    if let validateItem {
                        if (try? validateItem(offset, text)) != nil {
                            validSalvaged[offset] = text
                        }
                    } else {
                        validSalvaged[offset] = text
                    }
                }
                if ordered.count > 1 {
                    markCooldown(for: profile.id)
                }
                attempts.append((profile, SegmentBatchPartialError(
                    salvagedByIndex: validSalvaged,
                    underlying: partial.underlying,
                    allowSingleFallback: partial.allowSingleFallback
                )))
            } catch {
                if ordered.count > 1 {
                    markCooldown(for: profile.id)
                }
                attempts.append((profile, error))
            }
        }

        if attempts.count == 1, let single = attempts.first {
            throw single.error
        }

        let allFatalAuth = !attempts.isEmpty && attempts.allSatisfy {
            ($0.error as? LocalTranslationError)?.isFatalAuthFailure == true
        }
        let allSegmentFormatErrors = !attempts.isEmpty && attempts.allSatisfy {
            ($0.error as? SegmentBatchPartialError)?.allowSingleFallback == true
        }
        let allInvalidResponse = !attempts.isEmpty && attempts.allSatisfy { attempt in
            if attempt.error is SegmentBatchPartialError { return true }
            if case .invalidResponse = (attempt.error as? LocalTranslationError) { return true }
            return false
        }

        let summary = attempts.map { attempt in
            let rawDesc = (attempt.error as? SegmentBatchPartialError)?.underlying.localizedDescription
                ?? attempt.error.localizedDescription
            let safeMessage = Self.redact(rawDesc, apiKey: attempt.profile.apiKey)
            return "[\(attempt.profile.displayName)] \(safeMessage)"
        }.joined(separator: "\n")

        let bestSalvaged = attempts
            .compactMap { ($0.error as? SegmentBatchPartialError)?.salvagedByIndex }
            .max(by: { $0.count < $1.count }) ?? [:]

        let combinedError: LocalTranslationError
        if allFatalAuth {
            combinedError = .httpError(status: 401, message: "全部翻译线路鉴权失败：\n\(summary)")
        } else if allInvalidResponse {
            combinedError = .invalidResponse("全部翻译线路均返回无效响应：\n\(summary)")
        } else {
            let message = "全部翻译线路均失败：\n\(summary)"
            let errors = attempts.map { $0.error as? LocalTranslationError }
            if errors.allSatisfy({ error in
                switch error {
                case .connectionInterrupted, .requestTimedOut: true
                default: false
                }
            }) {
                let timedOut = errors.contains {
                    if case .requestTimedOut = $0 { return true }
                    return false
                }
                combinedError = timedOut ? .requestTimedOut(message) : .connectionInterrupted(message)
            } else {
                combinedError = .networkError(message)
            }
        }

        if context.segmentBatch && (allSegmentFormatErrors || !bestSalvaged.isEmpty) {
            throw SegmentBatchPartialError(
                salvagedByIndex: bestSalvaged,
                underlying: combinedError,
                allowSingleFallback: allSegmentFormatErrors
            )
        }
        throw combinedError
    }

    private func translateTextsWithSingleProfile(
        _ profile: LocalTranslationProfile,
        texts: [String],
        language: TranslationLanguage,
        context: TranslationRequestContext = TranslationRequestContext()
    ) async throws -> [String] {
        try validateProfile(profile)
        guard !texts.isEmpty else { return [] }
        let convertForZhCN: (String) -> String = { text in
            if context.hasInlineCode || context.hasInlineMarkup {
                return Self.convertProseOutsideCodeTagsToSimplified(text)
            }
            return ChineseScriptConverter.toSimplified(text)
        }

        do {
            let raw: [String]
            switch profile.provider {
            case .deepl:
                raw = try await translateWithDeepL(profile: profile, texts: texts, language: language, context: context)
            case .openAICompatible:
                raw = try await translateWithOpenAICompatible(profile: profile, texts: texts, language: language, context: context)
            }
            if language == .zhCN {
                return raw.map(convertForZhCN)
            }
            return raw
        } catch let partial as SegmentBatchPartialError where language == .zhCN {
            let converted = partial.salvagedByIndex.mapValues(convertForZhCN)
            throw SegmentBatchPartialError(
                salvagedByIndex: converted,
                underlying: partial.underlying,
                allowSingleFallback: partial.allowSingleFallback
            )
        }
    }

    // MARK: - Validation & URL Helpers

    private func validateProfile(_ profile: LocalTranslationProfile) throws {
        let base = profile.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !base.isEmpty else {
            throw LocalTranslationError.invalidBaseURL("翻译服务 Base URL 不能为空。")
        }
        guard let parsed = URL(string: base),
              let scheme = parsed.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = parsed.host, !host.isEmpty else {
            throw LocalTranslationError.invalidBaseURL("翻译服务 Base URL 无效，需以 http:// 或 https:// 开头。")
        }
        guard !profile.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw LocalTranslationError.missingConfiguration("[\(profile.displayName)] API Key 尚未配置。")
        }
        if profile.provider == .openAICompatible,
           profile.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw LocalTranslationError.missingModel
        }
    }

    private func endpointURL(baseUrl: String, suffix: String) throws -> URL {
        let normalized = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
        guard !normalized.isEmpty else {
            throw LocalTranslationError.invalidBaseURL("翻译服务 Base URL 不能为空。")
        }
        let combined = normalized.hasSuffix(suffix) ? normalized : normalized + suffix
        guard let url = URL(string: combined),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty else {
            throw LocalTranslationError.invalidBaseURL("翻译服务地址无效：\(normalized)")
        }
        return url
    }

    private func v1FallbackURL(baseUrl: String, suffix: String) -> URL? {
        let normalized = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
        guard !normalized.isEmpty,
              let parsed = URL(string: normalized),
              parsed.path.isEmpty || parsed.path == "/" else {
            return nil
        }
        return URL(string: normalized + "/v1" + suffix)
    }

    private func endpointCacheKey(profile: LocalTranslationProfile) -> String {
        let normalizedBase = profile.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
        return "\(normalizedBase)|\(profile.apiProtocol.rawValue)"
    }

    private func setCachedResolvedEndpoint(key: String, url: URL) {
        resolvedEndpointCache[key] = url
        if let idx = resolvedEndpointOrder.firstIndex(of: key) {
            resolvedEndpointOrder.remove(at: idx)
        }
        resolvedEndpointOrder.append(key)
        if resolvedEndpointOrder.count > Self.maxReasoningCacheEntries {
            let evicted = resolvedEndpointOrder.removeFirst()
            resolvedEndpointCache.removeValue(forKey: evicted)
        }
    }

    private static func isHTMLContentType(_ contentType: String) -> Bool {
        contentType.contains("text/html") || contentType.contains("application/xhtml+xml")
    }

    private static func looksLikeHTML(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return trimmed.hasPrefix("<!doctype html") || trimmed.hasPrefix("<html")
    }

    private static func looksLikeSSE(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.hasPrefix("data:") || trimmed.contains("\ndata:") || trimmed.hasPrefix("event:")
    }

    // MARK: - DeepL

    private func translateWithDeepL(
        profile: LocalTranslationProfile,
        texts: [String],
        language: TranslationLanguage,
        context: TranslationRequestContext
    ) async throws -> [String] {
        let url = try endpointURL(baseUrl: profile.baseUrl, suffix: "/v2/translate")
        let apiKey = profile.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)

        let hasXMLTags = context.hasInlineCode || context.hasInlineMarkup
        let requestTexts = hasXMLTags
            ? texts.map(Self.escapeDeepLProseOutsideTags)
            : texts

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = Self.deepLTimeout
        request.setValue("DeepL-Auth-Key \(apiKey)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        var payload: [String: Any] = [
            "text": requestTexts,
            "target_lang": Self.deepLLanguageCode(language),
            "preserve_formatting": true,
        ]
        let contextParts = [context.articleTitle, context.previousParagraph]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !contextParts.isEmpty {
            payload["context"] = contextParts.joined(separator: "\n")
        }
        if hasXMLTags {
            payload["tag_handling"] = "xml"
            if context.hasInlineCode {
                payload["ignore_tags"] = ["code"]
            }
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, response) = try await performDataRequest(request, apiKey: apiKey)
        guard let http = response as? HTTPURLResponse else {
            throw LocalTranslationError.invalidResponse("DeepL 返回了非 HTTP 响应。")
        }
        guard (200..<300).contains(http.statusCode) else {
            throw Self.makeHTTPError(provider: "DeepL", status: http.statusCode, body: data, apiKey: apiKey)
        }

        struct DeepLResponse: Decodable {
            struct Item: Decodable { let text: String? }
            let translations: [Item]?
        }

        let decoded: DeepLResponse
        do {
            decoded = try JSONDecoder().decode(DeepLResponse.self, from: data)
        } catch {
            throw LocalTranslationError.invalidResponse("DeepL 返回的响应不是有效 JSON。")
        }
        guard let items = decoded.translations,
              items.count == texts.count else {
            throw LocalTranslationError.invalidResponse("DeepL 返回了无效的翻译结果。")
        }
        var results: [String] = []
        results.reserveCapacity(items.count)
        for item in items {
            guard let text = item.text else {
                throw LocalTranslationError.invalidResponse("DeepL 返回了无效的翻译结果。")
            }
            results.append(hasXMLTags ? Self.unescapeDeepLProseOutsideTags(text) : text)
        }
        return results
    }

    // MARK: - OpenAI-compatible (Streaming + Reasoning Fallback)

    private func translateWithOpenAICompatible(
        profile: LocalTranslationProfile,
        texts: [String],
        language: TranslationLanguage,
        context: TranslationRequestContext
    ) async throws -> [String] {
        let model = profile.model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !model.isEmpty else { throw LocalTranslationError.missingModel }

        let apiKey = profile.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let useResponses = profile.apiProtocol == .responses
        let suffix = useResponses ? "/responses" : "/chat/completions"
        let directURL = try endpointURL(baseUrl: profile.baseUrl, suffix: suffix)
        let v1URL = v1FallbackURL(baseUrl: profile.baseUrl, suffix: suffix)
        let epKey = endpointCacheKey(profile: profile)
        var targetURL = resolvedEndpointCache[epKey] ?? directURL
        var triedV1Fallback = v1URL == nil || targetURL == v1URL

        let singleText = texts.count == 1
        let isSegmentBatch = texts.count > 1 && context.segmentBatch
        let targetLanguage = Self.openAITargetLanguage(language)

        var userPayload: [String: Any]
        if isSegmentBatch {
            let joinedSegments = (0..<texts.count)
                .map { "<seg id=\"\($0)\">\(texts[$0])</seg>" }
                .joined(separator: "\n")
            userPayload = ["targetLanguage": targetLanguage, "segments": joinedSegments]
        } else {
            userPayload = singleText
                ? ["targetLanguage": targetLanguage, "text": texts[0]]
                : ["targetLanguage": targetLanguage, "texts": texts]
        }

        var contextPayload: [String: String] = [:]
        if let title = context.articleTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            contextPayload["articleTitle"] = title
        }
        if let previous = context.previousParagraph?.trimmingCharacters(in: .whitespacesAndNewlines), !previous.isEmpty {
            contextPayload["previousParagraph"] = previous
        }
        if !contextPayload.isEmpty {
            userPayload["context"] = contextPayload
        }

        if !context.glossary.isEmpty {
            userPayload["glossary"] = context.glossary.map { item -> [String: String] in
                var entry: [String: String] = [
                    "source": item.source,
                    "target": item.target,
                ]
                if let when = item.when?.trimmingCharacters(in: .whitespacesAndNewlines), !when.isEmpty {
                    entry["when"] = when
                }
                return entry
            }
        }

        let systemPrompt = Self.buildSystemPrompt(
            targetLanguage: targetLanguage,
            count: texts.count,
            hasContext: !contextPayload.isEmpty,
            hasGlossary: !context.glossary.isEmpty,
            hasInlineCode: context.hasInlineCode,
            hasInlineMarkup: context.hasInlineMarkup,
            segmentBatch: isSegmentBatch
        )
        let userPromptData = try JSONSerialization.data(withJSONObject: userPayload)
        let userPrompt = String(decoding: userPromptData, as: UTF8.self)

        let cacheKey = reasoningCacheKey(profile: profile, model: model)
        let preferredMode = reasoningModeCache[cacheKey] ?? .none
        let startIdx = Self.reasoningFallbackOrder.firstIndex(of: preferredMode) ?? 0
        let modes = Array(Self.reasoningFallbackOrder[startIdx...])

        var index = 0
        while index < modes.count {
            let mode = modes[index]
            try Task.checkCancellation()
            var request = URLRequest(url: targetURL)
            request.httpMethod = "POST"
            request.timeoutInterval = Self.openAITimeout
            request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("text/event-stream, application/json", forHTTPHeaderField: "Accept")

            var bodyObject: [String: Any]
            if useResponses {
                bodyObject = [
                    "model": model,
                    "instructions": systemPrompt,
                    "input": userPrompt,
                    "stream": true,
                ]
                if mode != .omit {
                    bodyObject["reasoning"] = ["effort": mode.rawValue]
                }
            } else {
                bodyObject = [
                    "model": model,
                    "temperature": 0,
                    "stream": true,
                    "messages": [
                        ["role": "system", "content": systemPrompt],
                        ["role": "user", "content": userPrompt],
                    ],
                ]
                if mode != .omit {
                    bodyObject["reasoning_effort"] = mode.rawValue
                }
            }
            request.httpBody = try JSONSerialization.data(withJSONObject: bodyObject)

            let (bytes, response) = try await performBytesRequest(request, apiKey: apiKey)
            defer { bytes.task.cancel() }

            guard let http = response as? HTTPURLResponse else {
                throw LocalTranslationError.invalidResponse("在线 AI 返回了非 HTTP 响应。")
            }

            let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
            let isHTML = Self.isHTMLContentType(contentType)
            let isSuccess = (200..<300).contains(http.statusCode)

            if !triedV1Fallback, let fallback = v1URL,
               (isSuccess && isHTML) || http.statusCode == 404 || http.statusCode == 405 {
                targetURL = fallback
                triedV1Fallback = true
                continue
            }

            if !isSuccess {
                if targetURL == v1URL, let fallback = v1URL,
                   !isHTML, http.statusCode != 404, http.statusCode != 405 {
                    setCachedResolvedEndpoint(key: epKey, url: fallback)
                }
                let errorData = try await collectData(from: bytes, apiKey: apiKey, limit: Self.maxErrorBodyBytes)
                let error = Self.makeHTTPError(
                    provider: "在线 AI",
                    status: http.statusCode,
                    body: errorData,
                    apiKey: apiKey
                )
                let hasNext = index + 1 < modes.count
                if hasNext && Self.isReasoningParameterError(status: http.statusCode, message: error.localizedDescription) {
                    index += 1
                    continue
                }
                throw error
            }

            if isHTML {
                throw LocalTranslationError.invalidResponse(Self.htmlResponseErrorMessage)
            }

            if targetURL == v1URL, let fallback = v1URL {
                setCachedResolvedEndpoint(key: epKey, url: fallback)
            }
            setCachedReasoningMode(key: cacheKey, mode: mode)

            let parsedOutput: (content: String, completionState: CompletionState)
            if contentType.contains("text/event-stream") {
                parsedOutput = try await parseOpenAIStreamResponse(
                    bytes: bytes,
                    useResponses: useResponses,
                    expectedCount: texts.count,
                    apiKey: apiKey
                )
            } else {
                let data = try await collectData(from: bytes, apiKey: apiKey, limit: 8 * 1024 * 1024)
                parsedOutput = try Self.parseOpenAIJSONResponse(
                    data: data,
                    useResponses: useResponses,
                    expectedCount: texts.count,
                    apiKey: apiKey
                )
            }

            let cleanedContent = Self.stripThinkBlocks(from: parsedOutput.content, texts: texts)
            if isSegmentBatch {
                return try Self.extractSegmentTranslations(from: cleanedContent, texts: texts)
            }
            return try Self.extractTranslations(
                from: cleanedContent,
                texts: texts
            )
        }

        throw LocalTranslationError.networkError("在线 AI 翻译请求失败。")
    }

    private func reasoningCacheKey(profile: LocalTranslationProfile, model: String) -> String {
        let normalizedBase = profile.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
        return "\(normalizedBase)|\(model)|\(profile.apiProtocol.rawValue)"
    }

    private func setCachedReasoningMode(key: String, mode: ReasoningEffort) {
        reasoningModeCache[key] = mode
        if let existingIdx = reasoningCacheOrder.firstIndex(of: key) {
            reasoningCacheOrder.remove(at: existingIdx)
        }
        reasoningCacheOrder.append(key)
        if reasoningCacheOrder.count > Self.maxReasoningCacheEntries {
            let evicted = reasoningCacheOrder.removeFirst()
            reasoningModeCache.removeValue(forKey: evicted)
        }
    }

    // MARK: - SSE & JSON Parsing

    private struct RawSSEParser {
        private var lineBytes: [UInt8] = []
        private var dataLines: [String] = []
        private var firstLine = true

        mutating func feed(_ byte: UInt8) -> String? {
            guard byte == 0x0A else {
                lineBytes.append(byte)
                return nil
            }
            return flushLine()
        }

        mutating func finish() -> [String] {
            var events: [String] = []
            if !lineBytes.isEmpty, let event = flushLine() {
                events.append(event)
            }
            if !dataLines.isEmpty {
                events.append(dataLines.joined(separator: "\n"))
                dataLines.removeAll(keepingCapacity: false)
            }
            return events
        }

        private mutating func flushLine() -> String? {
            if lineBytes.last == 0x0D { lineBytes.removeLast() }
            var line = String(decoding: lineBytes, as: UTF8.self)
            lineBytes.removeAll(keepingCapacity: true)
            if firstLine {
                firstLine = false
                if line.hasPrefix("\u{FEFF}") { line.removeFirst() }
            }
            if line.isEmpty {
                guard !dataLines.isEmpty else { return nil }
                let joined = dataLines.joined(separator: "\n")
                dataLines.removeAll(keepingCapacity: true)
                return joined
            }
            if line.hasPrefix("data:") {
                var value = String(line.dropFirst(5))
                if value.hasPrefix(" ") { value.removeFirst() }
                dataLines.append(value)
            }
            return nil
        }
    }

    private struct OpenAISSEAccumulator {
        let useResponses: Bool
        let apiKey: String
        private var deltaText = ""
        private var sawDelta = false
        private var doneText: String?
        private var finalResponse: [String: Any]?
        private var terminalType: String?
        private var finishReason: String?
        private var refused = false
        private(set) var doneSeen = false

        mutating func processEvent(_ rawData: String) throws -> Bool {
            let trimmed = rawData.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { return false }
            do {
                return try processSingleItem(trimmed)
            } catch let error as LocalTranslationError where trimmed.contains("\n") {
                if case .invalidResponse = error {
                    for line in trimmed.split(whereSeparator: \.isNewline) {
                        if try processSingleItem(String(line).trimmingCharacters(in: .whitespacesAndNewlines)) {
                            return true
                        }
                    }
                    return false
                }
                throw error
            }
        }

        private mutating func processSingleItem(_ trimmed: String) throws -> Bool {
            if trimmed.isEmpty { return false }
            if trimmed == "[DONE]" {
                doneSeen = true
                return true
            }
            guard let jsonObject = try? JSONSerialization.jsonObject(with: Data(trimmed.utf8)) else {
                throw LocalTranslationError.invalidResponse("在线 AI 的 HTTP 响应不是完整有效的 JSON。")
            }
            guard let payload = jsonObject as? [String: Any] else { return false }

            if useResponses {
                let eventType = payload["type"] as? String ?? ""
                if eventType == "error" {
                    throw LocalTranslationClient.formatStreamProviderError(payload: payload, apiKey: apiKey)
                }
                if eventType == "response.output_text.delta", let delta = payload["delta"] as? String {
                    deltaText.append(delta)
                    sawDelta = true
                } else if eventType == "response.output_text.done", let text = payload["text"] as? String {
                    doneText = text
                } else if eventType == "response.refusal.delta" || eventType == "response.refusal.done" {
                    refused = true
                } else if eventType == "response.completed" ||
                            eventType == "response.incomplete" ||
                            eventType == "response.failed" ||
                            eventType == "response.cancelled" {
                    terminalType = eventType
                    if let resp = payload["response"] as? [String: Any] {
                        finalResponse = resp
                    }
                }
                return false
            }

            if payload["error"] != nil {
                throw LocalTranslationClient.formatStreamProviderError(payload: payload, apiKey: apiKey)
            }
            if let choices = payload["choices"] as? [[String: Any]], let first = choices.first {
                if let delta = first["delta"] as? [String: Any] {
                    if let content = delta["content"] as? String {
                        deltaText.append(content)
                        sawDelta = true
                    }
                    if let refusal = delta["refusal"] as? String,
                       !refusal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        refused = true
                    }
                }
                if let reason = first["finish_reason"] as? String, !reason.isEmpty {
                    finishReason = reason
                }
            }
            return false
        }

        func finalize() throws -> (content: String, completionState: CompletionState) {
            if useResponses {
                if refused || LocalTranslationClient.hasResponsesRefusal(finalResponse) {
                    throw LocalTranslationError.invalidResponse("在线 AI 拒绝生成译文。")
                }
                let status = finalResponse?["status"] as? String
                if terminalType == "response.failed" ||
                    terminalType == "response.cancelled" ||
                    status == "failed" ||
                    status == "cancelled" {
                    throw LocalTranslationError.invalidResponse("在线 AI 报告译文生成失败。")
                }
                let completionState: CompletionState
                if terminalType == "response.incomplete" ||
                    status == "incomplete" || status == "in_progress" || status == "queued" {
                    completionState = .incomplete
                } else if terminalType == "response.completed" || status == "completed" || doneSeen {
                    completionState = .complete
                } else {
                    completionState = .unknown
                }
                if completionState == .incomplete {
                    throw LocalTranslationError.invalidResponse("在线 AI 报告译文生成未完成。")
                }
                let fallbackText = LocalTranslationClient.extractResponsesOutputText(finalResponse)
                if !sawDelta && doneText == nil && fallbackText == nil {
                    throw LocalTranslationError.invalidResponse("在线 AI 返回了空译文。")
                }
                let content = sawDelta ? deltaText : (doneText ?? fallbackText ?? "")
                return (content, completionState)
            }

            if refused || finishReason == "content_filter" {
                throw LocalTranslationError.invalidResponse("在线 AI 拒绝生成译文。")
            }
            let completionState: CompletionState
            if finishReason == "length" {
                completionState = .incomplete
            } else if finishReason == "stop" || doneSeen {
                completionState = .complete
            } else {
                completionState = .unknown
            }
            if completionState == .incomplete {
                throw LocalTranslationError.invalidResponse("在线 AI 报告译文生成未完成。")
            }
            guard sawDelta else {
                throw LocalTranslationError.invalidResponse("在线 AI 返回了空译文。")
            }
            return (deltaText, completionState)
        }
    }

    private func parseOpenAIStreamResponse(
        bytes: URLSession.AsyncBytes,
        useResponses: Bool,
        expectedCount: Int,
        apiKey: String
    ) async throws -> (content: String, completionState: CompletionState) {
        var parser = RawSSEParser()
        var accumulator = OpenAISSEAccumulator(useResponses: useResponses, apiKey: apiKey)

        do {
            for try await byte in bytes {
                try Task.checkCancellation()
                if let rawEvent = parser.feed(byte) {
                    if try accumulator.processEvent(rawEvent) { break }
                }
            }
        } catch let error as LocalTranslationError {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw Self.networkFailure(error, apiKey: apiKey)
        }

        if !accumulator.doneSeen {
            for rawEvent in parser.finish() {
                if try accumulator.processEvent(rawEvent) { break }
            }
        }
        return try accumulator.finalize()
    }

    private static func parseOpenAISSEData(
        data: Data,
        useResponses: Bool,
        expectedCount: Int,
        apiKey: String
    ) throws -> (content: String, completionState: CompletionState) {
        var parser = RawSSEParser()
        var accumulator = OpenAISSEAccumulator(useResponses: useResponses, apiKey: apiKey)
        for byte in data {
            if let rawEvent = parser.feed(byte) {
                if try accumulator.processEvent(rawEvent) { break }
            }
        }
        if !accumulator.doneSeen {
            for rawEvent in parser.finish() {
                if try accumulator.processEvent(rawEvent) { break }
            }
        }
        return try accumulator.finalize()
    }

    private static func parseOpenAIJSONResponse(
        data: Data,
        useResponses: Bool,
        expectedCount: Int,
        apiKey: String
    ) throws -> (content: String, completionState: CompletionState) {
        let rawText = String(decoding: data, as: UTF8.self)
        if looksLikeHTML(rawText) {
            throw LocalTranslationError.invalidResponse(htmlResponseErrorMessage)
        }
        guard let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            if looksLikeSSE(rawText) {
                return try parseOpenAISSEData(data: data, useResponses: useResponses, expectedCount: expectedCount, apiKey: apiKey)
            }
            throw LocalTranslationError.invalidResponse("在线 AI 的 HTTP 响应不是完整有效的 JSON。")
        }

        if useResponses {
            if hasResponsesRefusal(body) {
                throw LocalTranslationError.invalidResponse("在线 AI 拒绝生成译文。")
            }
            guard let content = extractResponsesOutputText(body) else {
                throw LocalTranslationError.invalidResponse("在线 AI 返回了无效的翻译结果。")
            }
            let status = body["status"] as? String
            if status == "failed" || status == "cancelled" {
                throw LocalTranslationError.invalidResponse("在线 AI 报告译文生成失败。")
            }
            let completionState: CompletionState
            if status == "incomplete" || status == "in_progress" || status == "queued" {
                completionState = .incomplete
            } else if status == "completed" {
                completionState = .complete
            } else {
                completionState = .unknown
            }
            if completionState == .incomplete {
                throw LocalTranslationError.invalidResponse("在线 AI 报告译文生成未完成。")
            }
            return (content, completionState)
        }

        let choices = body["choices"] as? [[String: Any]]
        let first = choices?.first
        let finishReason = first?["finish_reason"] as? String
        let message = first?["message"] as? [String: Any]
        let refusal = message?["refusal"] as? String
        if finishReason == "content_filter" ||
            (refusal?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) {
            throw LocalTranslationError.invalidResponse("在线 AI 拒绝生成译文。")
        }
        guard let content = message?["content"] as? String else {
            throw LocalTranslationError.invalidResponse("在线 AI 返回了无效的翻译结果。")
        }
        let completionState: CompletionState
        if finishReason == "length" {
            completionState = .incomplete
        } else if finishReason == "stop" {
            completionState = .complete
        } else {
            completionState = .unknown
        }
        if completionState == .incomplete {
            throw LocalTranslationError.invalidResponse("在线 AI 报告译文生成未完成。")
        }
        return (content, completionState)
    }

    private static func extractResponsesOutputText(_ body: [String: Any]?) -> String? {
        guard let body else { return nil }
        if let outputText = body["output_text"] as? String { return outputText }
        guard let output = body["output"] as? [[String: Any]] else { return nil }
        var parts: [String] = []
        for item in output {
            guard let contents = item["content"] as? [[String: Any]] else { continue }
            for part in contents {
                if part["type"] as? String == "output_text", let text = part["text"] as? String {
                    parts.append(text)
                }
            }
        }
        return parts.isEmpty ? nil : parts.joined()
    }

    private static func hasResponsesRefusal(_ body: [String: Any]?) -> Bool {
        guard let output = body?["output"] as? [[String: Any]] else { return false }
        for item in output {
            guard let contents = item["content"] as? [[String: Any]] else { continue }
            if contents.contains(where: { $0["type"] as? String == "refusal" }) {
                return true
            }
        }
        return false
    }

    private static func stripThinkBlocks(from content: String, texts: [String]) -> String {
        let sourceHasLiteralThink = texts.contains { text in
            let ns = text as NSString
            return literalThinkTagRegex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
        }
        if sourceHasLiteralThink {
            return content
        }
        let ns = content as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        guard leadingThinkBlockRegex.firstMatch(in: content, range: fullRange) != nil else {
            return content
        }
        return leadingThinkBlockRegex.stringByReplacingMatches(in: content, range: fullRange, withTemplate: "")
    }

    private static func stripOuterCodeFence(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("```"), trimmed.hasSuffix("```"),
              let firstNewline = trimmed.firstIndex(of: "\n") else {
            return text
        }
        let innerStart = trimmed.index(after: firstNewline)
        let innerEnd = trimmed.index(trimmed.endIndex, offsetBy: -3)
        guard innerStart <= innerEnd else { return text }
        return String(trimmed[innerStart..<innerEnd]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func extractSegmentTranslations(from content: String, texts: [String]) throws -> [String] {
        let unfenced = stripOuterCodeFence(content)
        if unfenced.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           texts.contains(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
            throw LocalTranslationError.invalidResponse("在线 AI 返回了空译文。")
        }
        let ns = unfenced as NSString
        let matches = segTagRegex.matches(in: unfenced, range: NSRange(location: 0, length: ns.length))

        if matches.isEmpty {
            do {
                let parsed = try extractTranslations(from: unfenced, texts: texts)
                var valid: [Int: String] = [:]
                for (idx, item) in parsed.enumerated() {
                    if !item.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                        texts[idx].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        valid[idx] = item
                    }
                }
                if valid.count != texts.count {
                    throw SegmentBatchPartialError(
                        salvagedByIndex: valid,
                        underlying: .invalidResponse("在线 AI 返回的段落译文包含空白项。"),
                        allowSingleFallback: true
                    )
                }
                return parsed
            } catch let partial as SegmentBatchPartialError {
                throw partial
            } catch let error as LocalTranslationError {
                throw SegmentBatchPartialError(salvagedByIndex: [:], underlying: error, allowSingleFallback: true)
            }
        }

        var byIndex: [Int: String] = [:]
        var duplicateOrInvalidIDs: Set<Int> = []
        var sawOutOfRange = false

        for match in matches {
            let idRange = match.range(at: 1)
            let bodyRange = match.range(at: 2)
            guard idRange.location != NSNotFound,
                  bodyRange.location != NSNotFound,
                  let id = Int(ns.substring(with: idRange)),
                  id >= 0,
                  id < texts.count else {
                sawOutOfRange = true
                continue
            }

            if duplicateOrInvalidIDs.contains(id) { continue }
            if byIndex[id] != nil {
                byIndex.removeValue(forKey: id)
                duplicateOrInvalidIDs.insert(id)
                continue
            }

            let source = texts[id]
            var body = ns.substring(with: bodyRange)
            if !source.hasPrefix("\n") && !source.hasPrefix("\r\n") {
                if body.hasPrefix("\r\n") || body.hasPrefix("\n") {
                    body.removeFirst()
                }
            }
            if !source.hasSuffix("\n") && !source.hasSuffix("\r\n") {
                if body.hasSuffix("\r\n") || body.hasSuffix("\n") {
                    body.removeLast()
                }
            }

            if !source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                duplicateOrInvalidIDs.insert(id)
                continue
            }

            byIndex[id] = body
        }

        if !sawOutOfRange && duplicateOrInvalidIDs.isEmpty && byIndex.count == texts.count {
            return (0..<texts.count).compactMap { byIndex[$0] }
        }

        let err = LocalTranslationError.invalidResponse(
            "在线 AI 返回的段落标记数量或编号不完整（预期 \(texts.count) 段，有效 \(byIndex.count) 段）。"
        )
        throw SegmentBatchPartialError(salvagedByIndex: byIndex, underlying: err, allowSingleFallback: true)
    }

    private static func extractTranslations(from content: String, texts: [String]) throws -> [String] {
        if texts.count == 1 {
            if !texts[0].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                throw LocalTranslationError.invalidResponse("在线 AI 返回了空译文。")
            }
            return [content]
        }

        guard let parsed = extractJSONObject(from: content) as? [String: Any] else {
            throw LocalTranslationError.invalidResponse("在线 AI 生成的译文不是完整有效的 JSON。")
        }
        guard let rawArray = parsed["translations"] as? [Any] else {
            throw LocalTranslationError.invalidResponse("在线 AI 返回的翻译结果格式无效（需要 translations 数组）。")
        }
        guard rawArray.count == texts.count else {
            throw LocalTranslationError.invalidResponse(
                "在线 AI 返回的翻译条目数量不匹配（预期 \(texts.count) 条，实际 \(rawArray.count) 条）。"
            )
        }
        var results: [String] = []
        results.reserveCapacity(rawArray.count)
        for item in rawArray {
            guard let str = item as? String else {
                throw LocalTranslationError.invalidResponse("在线 AI 返回的翻译条目类型无效（每条必须是字符串）。")
            }
            results.append(str)
        }
        return results
    }

    private static func extractJSONObject(from value: String) -> Any? {
        let candidate = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if let parsed = try? JSONSerialization.jsonObject(with: Data(candidate.utf8)) {
            return parsed
        }
        var depth = 0
        var inString = false
        var escaped = false
        var startIndex: String.Index?

        for idx in candidate.indices {
            let ch = candidate[idx]
            if inString {
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    inString = false
                }
                continue
            }

            if ch == "\"" {
                if depth > 0 {
                    inString = true
                }
            } else if ch == "{" {
                if depth == 0 {
                    startIndex = idx
                }
                depth += 1
            } else if ch == "}" {
                if depth > 0 {
                    depth -= 1
                    if depth == 0, let start = startIndex {
                        let slice = String(candidate[start...idx])
                        if let parsed = try? JSONSerialization.jsonObject(with: Data(slice.utf8)),
                           parsed is [String: Any] {
                            return parsed
                        }
                        startIndex = nil
                    }
                }
            }
        }
        return nil
    }

    // MARK: - Networking & Error Formatting

    private func performDataRequest(_ request: URLRequest, apiKey: String) async throws -> (Data, URLResponse) {
        do {
            return try await session.data(for: request)
        } catch {
            throw Self.networkFailure(error, apiKey: apiKey)
        }
    }

    private func performBytesRequest(
        _ request: URLRequest,
        apiKey: String
    ) async throws -> (URLSession.AsyncBytes, URLResponse) {
        do {
            return try await session.bytes(for: request)
        } catch {
            throw Self.networkFailure(error, apiKey: apiKey)
        }
    }

    private static func networkFailure(_ error: Error, apiKey: String) -> Error {
        if error is CancellationError { return error }
        let message = redact(error.localizedDescription, apiKey: apiKey)
        switch (error as? URLError)?.code {
        case .cancelled: return CancellationError()
        case .networkConnectionLost, .notConnectedToInternet: return LocalTranslationError.connectionInterrupted(message)
        case .timedOut: return LocalTranslationError.requestTimedOut(message)
        default: return LocalTranslationError.networkError(message)
        }
    }

    private func collectData(from bytes: URLSession.AsyncBytes, apiKey: String, limit: Int) async throws -> Data {
        var data = Data()
        do {
            for try await byte in bytes {
                try Task.checkCancellation()
                if data.count < limit { data.append(byte) }
            }
        } catch {
            throw Self.networkFailure(error, apiKey: apiKey)
        }
        return data
    }

    private static func makeHTTPError(
        provider: String,
        status: Int,
        body: Data,
        apiKey: String
    ) -> LocalTranslationError {
        var detail = ""
        if let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] {
            let errObj = json["error"] as? [String: Any]
            let code = (errObj?["code"] as? String) ?? (json["code"] as? String)
            let message = (errObj?["message"] as? String) ?? (json["message"] as? String)
            detail = [code, message]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .joined(separator: ": ")
        }
        let safeDetail = redact(detail, apiKey: apiKey)
        let message = "\(provider) 翻译请求失败（HTTP \(status)）\(safeDetail.isEmpty ? "" : "：\(safeDetail)")"
        return .httpError(status: status, message: message)
    }

    private static func formatStreamProviderError(payload: [String: Any], apiKey: String) -> LocalTranslationError {
        let errObj = payload["error"] as? [String: Any]
        let code = (errObj?["code"] as? String) ?? (payload["code"] as? String)
        let message = (errObj?["message"] as? String) ?? (payload["message"] as? String)
        let detail = [code, message]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: ": ")
        let safeDetail = redact(detail, apiKey: apiKey)
        return .invalidResponse("在线 AI 流式翻译失败\(safeDetail.isEmpty ? "" : "：\(safeDetail)")")
    }

    private static func isReasoningParameterError(status: Int, message: String) -> Bool {
        guard status == 400 || status == 422 else { return false }
        let ns = message as NSString
        return reasoningParamRegex.firstMatch(in: message, range: NSRange(location: 0, length: ns.length)) != nil
    }

    static func redact(_ value: String, apiKey: String) -> String {
        var sanitized = value
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedKey.isEmpty {
            sanitized = sanitized.replacingOccurrences(of: trimmedKey, with: "[REDACTED]")
        }
        let range = NSRange(location: 0, length: (sanitized as NSString).length)
        sanitized = secretTokenRegex.stringByReplacingMatches(in: sanitized, range: range, withTemplate: "[REDACTED]")
        if sanitized.count > 500 {
            return String(sanitized.prefix(500))
        }
        return sanitized
    }

    // MARK: - Language & Prompts

    private static func deepLLanguageCode(_ language: TranslationLanguage) -> String {
        switch language {
        case .en: "EN-US"
        case .ja: "JA"
        case .zhCN: "ZH-HANS"
        case .zhTW: "ZH-HANT"
        case .frFR: "FR"
        }
    }

    private static func openAITargetLanguage(_ language: TranslationLanguage) -> String {
        switch language {
        case .en: "English (en-US)"
        case .ja: "Japanese (ja)"
        case .zhCN: "Simplified Chinese (zh-CN)"
        case .zhTW: "Traditional Chinese (zh-TW)"
        case .frFR: "French (fr-FR)"
        }
    }

    private static func buildSystemPrompt(
        targetLanguage: String,
        count: Int,
        hasContext: Bool,
        hasGlossary: Bool,
        hasInlineCode: Bool,
        hasInlineMarkup: Bool = false,
        segmentBatch: Bool = false
    ) -> String {
        var parts: [String]
        if segmentBatch && count > 1 {
            parts = [
                "Translate all \(count) input segments (<seg id=\"0\">...</seg> through <seg id=\"\(count - 1)\">...</seg>) from any source language or script into natural, idiomatic, and accurate \(targetLanguage).",
                "Always output in \(targetLanguage), including converting between different scripts or regional forms so every translated segment strictly uses \(targetLanguage).",
                "Understand domain-specific terminology and technical idioms in context; avoid stiff literal mistranslations of technical terms.",
                "Translate all \(count) segments coherently and maintain consistent terminology across segments.",
                "Preserve punctuation, URLs, identifiers, proper acronyms, and any <code id=\"K\">...</code> or <m id=\"K\">...</m> markers inside each segment.",
                "Return ONLY <seg id=\"0\">...</seg> through <seg id=\"\(count - 1)\">...</seg> in order without extra commentary, markdown code fences, or JSON escaping.",
            ]
        } else if count == 1 {
            parts = [
                "Translate the input text from any source language or script into natural, idiomatic, and accurate \(targetLanguage).",
                "Always output in \(targetLanguage), including converting between different scripts or regional forms so the result strictly uses \(targetLanguage).",
                "Understand domain-specific terminology and technical idioms in context; avoid stiff literal mistranslations of technical terms.",
                "The input contains one text. Return only the translated text itself, without a JSON wrapper, labels, commentary, or surrounding code fences.",
                "Preserve punctuation, paragraph breaks, literal code, URLs, identifiers, and proper acronyms from the source.",
            ]
        } else {
            parts = [
                "Translate every item in the input texts array from any source language or script into natural, idiomatic, and accurate \(targetLanguage). Do not add commentary or markup.",
                "Always output in \(targetLanguage), including converting between different scripts or regional forms so every translated item strictly uses \(targetLanguage).",
                "Understand domain-specific terminology and technical idioms in context; avoid stiff literal mistranslations of technical terms.",
                "The input texts array contains exactly \(count) items. Return a translations array containing exactly \(count) strings in the same order.",
                "Each output at index i must translate only texts[i]. Neighboring items may be fragments of the same paragraph separated by inline formatting; use them as context but never merge, split, reorder, or omit array items.",
                "Keep punctuation-only items, empty strings, literal code, URLs, identifiers, and proper acronyms in their original positions.",
                #"Return only one JSON object with the key "translations". Check the array length and that every item is a string before responding."#,
            ]
        }

        if hasContext {
            parts.append(
                #"The "context" object ("articleTitle" and/or "previousParagraph") is read-only background to disambiguate meaning and tone. NEVER translate, repeat, or output the context."#
            )
        }
        if hasGlossary {
            parts.append(
                #"The "glossary" array lists preferred translations with "source", "target", and optional "when". Apply "target" ONLY when "when" (if provided) matches the actual passage context; otherwise translate naturally according to context."#
            )
        }
        if hasInlineCode {
            parts.append(
                #"Preserve every inline code marker <code id="N">...</code> verbatim with its exact id attribute and exact inner code text; never alter, translate, merge, split, or drop them, while reordering surrounding prose naturally for \#(targetLanguage)."#
            )
        }
        if hasInlineMarkup {
            parts.append(
                #"Preserve inline formatting markers <m id="N">...</m> by translating the text inside each <m id="N">...</m> tag and keeping its exact id around the translated phrase; reorder <m id="N">...</m> phrases naturally for \#(targetLanguage) grammar."#
            )
        }
        return parts.joined(separator: " ")
    }

    private static func mapProseOutsideMatches(
        _ text: String,
        regex: NSRegularExpression,
        transform: (String) -> String
    ) -> String {
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return transform(text) }

        var out = String()
        var cursor = 0
        for match in matches {
            if match.range.location > cursor {
                let prose = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
                out.append(transform(prose))
            }
            out.append(ns.substring(with: match.range))
            cursor = match.range.location + match.range.length
        }
        if cursor < ns.length {
            let tail = ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
            out.append(transform(tail))
        }
        return out
    }

    private static func escapeXMLText(_ text: String) -> String {
        var escaped = String()
        escaped.reserveCapacity(text.utf8.count)
        for ch in text {
            switch ch {
            case "&": escaped.append("&amp;")
            case "<": escaped.append("&lt;")
            case ">": escaped.append("&gt;")
            case "\"": escaped.append("&quot;")
            case "'": escaped.append("&apos;")
            default: escaped.append(ch)
            }
        }
        return escaped
    }

    static func escapeDeepLProseOutsideTags(_ text: String) -> String {
        mapProseOutsideMatches(text, regex: translationTagRegex, transform: escapeXMLText)
    }

    static func unescapeDeepLProseOutsideTags(_ text: String) -> String {
        mapProseOutsideMatches(text, regex: translationTagRegex) { prose in
            guard prose.contains("&") else { return prose }
            let mutable = NSMutableString(string: prose)
            let matches = xmlEntityRegex.matches(in: prose, range: NSRange(location: 0, length: mutable.length))
            for match in matches.reversed() {
                let name = mutable.substring(with: match.range(at: 1)).lowercased()
                let replacement: String
                switch name {
                case "amp": replacement = "&"
                case "lt": replacement = "<"
                case "gt": replacement = ">"
                case "quot": replacement = "\""
                case "apos": replacement = "'"
                default: continue
                }
                mutable.replaceCharacters(in: match.range, with: replacement)
            }
            return mutable as String
        }
    }

    private static func convertProseOutsideCodeTagsToSimplified(_ text: String) -> String {
        mapProseOutsideMatches(text, regex: codeSpanRegex) { prose in
            ChineseScriptConverter.toSimplified(prose)
        }
    }
}
