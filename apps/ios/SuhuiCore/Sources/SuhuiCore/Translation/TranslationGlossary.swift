import Foundation

public enum TranslationGlossaryScope: String, Codable, Sendable, CaseIterable {
    case global
    case category
    case feed
}

public struct TranslationGlossaryEntry: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let source: String
    public let target: String
    public let contextHint: String?
    public let scope: TranslationGlossaryScope
    public let scopeValue: String?
    public let scopeLabel: String?
    public let language: String
    public let enabled: Bool
    public let builtIn: Bool?
    public let updatedAt: String

    public init(
        id: String,
        source: String,
        target: String,
        contextHint: String? = nil,
        scope: TranslationGlossaryScope = .global,
        scopeValue: String? = nil,
        scopeLabel: String? = nil,
        language: String = TranslationLanguage.zhCN.rawValue,
        enabled: Bool = true,
        builtIn: Bool? = nil,
        updatedAt: String
    ) {
        self.id = id
        self.source = source
        self.target = target
        self.contextHint = contextHint
        self.scope = scope
        self.scopeValue = scopeValue
        self.scopeLabel = scopeLabel
        self.language = language
        self.enabled = enabled
        self.builtIn = builtIn
        self.updatedAt = updatedAt
    }
}

public struct TranslationGlossaryInput: Codable, Sendable, Equatable {
    public let id: String?
    public let source: String
    public let target: String
    public let contextHint: String?
    public let scope: TranslationGlossaryScope
    public let scopeValue: String?
    public let scopeLabel: String?
    public let language: String?
    public let enabled: Bool?

    public init(
        id: String? = nil,
        source: String,
        target: String,
        contextHint: String? = nil,
        scope: TranslationGlossaryScope = .global,
        scopeValue: String? = nil,
        scopeLabel: String? = nil,
        language: String? = nil,
        enabled: Bool? = nil
    ) {
        self.id = id
        self.source = source
        self.target = target
        self.contextHint = contextHint
        self.scope = scope
        self.scopeValue = scopeValue
        self.scopeLabel = scopeLabel
        self.language = language
        self.enabled = enabled
    }
}

public struct TranslationGlossaryState: Codable, Sendable, Equatable {
    public let entries: [TranslationGlossaryEntry]

    public init(entries: [TranslationGlossaryEntry] = []) {
        self.entries = entries
    }
}

public struct RetranslateEntryMatchesInput: Codable, Sendable, Equatable {
    public let requestId: String?
    public let entryId: String
    public let language: TranslationLanguage
    public let target: TranslationTarget
    public let matchTerm: String?
    public let selectedParagraphText: String?

    public init(
        requestId: String? = nil,
        entryId: String,
        language: TranslationLanguage,
        target: TranslationTarget,
        matchTerm: String? = nil,
        selectedParagraphText: String? = nil
    ) {
        self.requestId = requestId
        self.entryId = entryId
        self.language = language
        self.target = target
        self.matchTerm = matchTerm
        self.selectedParagraphText = selectedParagraphText
    }
}

public enum RetranslateEntryMatchesMode: String, Codable, Sendable, Equatable {
    case batches
    case blocks
    case full
    case none
}

public struct RetranslateEntryMatchesResult: Codable, Sendable, Equatable {
    public let translation: GeneratedEntryTranslation
    public let matchedBatches: Int
    public let mode: RetranslateEntryMatchesMode

    public init(
        translation: GeneratedEntryTranslation,
        matchedBatches: Int,
        mode: RetranslateEntryMatchesMode
    ) {
        self.translation = translation
        self.matchedBatches = matchedBatches
        self.mode = mode
    }
}

public struct TranslationGlossaryPromptItem: Codable, Sendable, Equatable {
    public let source: String
    public let target: String
    public let when: String?

    public init(source: String, target: String, when: String? = nil) {
        self.source = source
        self.target = target
        self.when = when
    }
}

public struct TranslationRequestContext: Sendable, Equatable {
    public let articleTitle: String?
    public let previousParagraph: String?
    public let glossary: [TranslationGlossaryPromptItem]
    public let hasInlineCode: Bool
    public let hasInlineMarkup: Bool
    public let segmentBatch: Bool

    public init(
        articleTitle: String? = nil,
        previousParagraph: String? = nil,
        glossary: [TranslationGlossaryPromptItem] = [],
        hasInlineCode: Bool = false,
        hasInlineMarkup: Bool = false,
        segmentBatch: Bool = false
    ) {
        self.articleTitle = articleTitle
        self.previousParagraph = previousParagraph
        self.glossary = glossary
        self.hasInlineCode = hasInlineCode
        self.hasInlineMarkup = hasInlineMarkup
        self.segmentBatch = segmentBatch
    }

    public var hasBackgroundContext: Bool {
        let hasTitle = articleTitle?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasPrev = previousParagraph?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        return hasTitle || hasPrev
    }
}

public struct TranslationGlossaryPreset: Sendable, Equatable, Identifiable {
    public let id: String
    public let source: String
    public let target: String
    public let contextHint: String
    public let language: String

    public init(id: String, source: String, target: String, contextHint: String, language: String) {
        self.id = id
        self.source = source
        self.target = target
        self.contextHint = contextHint
        self.language = language
    }
}

public enum TranslationGlossaryDefaults {
    public static let presets: [TranslationGlossaryPreset] = [
        TranslationGlossaryPreset(
            id: "builtin:cookie",
            source: "cookie",
            target: "Cookie",
            contextHint: "浏览器、HTTP、登录认证、网络爬虫或软件技术语境；食物或烘焙语境仍按正常语义翻译（如饼干、曲奇）",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:token",
            source: "token",
            target: "Token",
            contextHint: "AI 大模型计数、接口认证令牌或编程语言词法分析语境；实体代币或纪念品语境仍按正常语义翻译",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:prompt",
            source: "prompt",
            target: "提示词",
            contextHint: "AI 大模型输入或提示工程语境；表示迅速的、促使或命令行提示符时按正常语义翻译",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:hook",
            source: "hook",
            target: "Hook",
            contextHint: "软件开发、React、Git 或系统钩子机制语境；表示日常挂钩或吸引人的钩子时按正常语义翻译",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:agent",
            source: "agent",
            target: "Agent",
            contextHint: "AI 智能体或软件代理程序语境；表示经纪人、特工或化学试剂时按正常语义翻译",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:thread",
            source: "thread",
            target: "线程",
            contextHint: "并发编程或操作系统语境；社交平台帖文语境可译为讨论串，缝纫或螺纹语境按正常语义翻译",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:pipeline",
            source: "pipeline",
            target: "流水线",
            contextHint: "CI/CD、数据处理、编译器或机器学习流程语境；输油或输水管道语境仍译为管道",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:endpoint",
            source: "endpoint",
            target: "接口端点",
            contextHint: "Web、REST API 或网络服务地址语境；几何终点语境按正常语义翻译",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:rate-limit",
            source: "rate limit",
            target: "限流",
            contextHint: "API、网络请求或服务频率限制语境",
            language: "zh-CN"
        ),
        TranslationGlossaryPreset(
            id: "builtin:payload",
            source: "payload",
            target: "负载数据",
            contextHint: "HTTP 请求/响应、网络协议或消息队列数据体语境；航天器有效载荷语境仍译为有效载荷",
            language: "zh-CN"
        ),
    ]

    public static func makePresetEntries(updatedAt: String? = nil) -> [TranslationGlossaryEntry] {
        let timestamp = updatedAt ?? GlossaryTimestamp.now()
        return presets.map { preset in
            TranslationGlossaryEntry(
                id: preset.id,
                source: preset.source,
                target: preset.target,
                contextHint: preset.contextHint,
                scope: .global,
                scopeValue: nil,
                scopeLabel: nil,
                language: preset.language,
                enabled: true,
                builtIn: true,
                updatedAt: timestamp
            )
        }
    }
}

public enum TranslationGlossaryError: Error, LocalizedError, Sendable, Equatable {
    case emptySource
    case missingScopeValue(TranslationGlossaryScope)

    public var errorDescription: String? {
        switch self {
        case .emptySource:
            return "术语原文不能为空。"
        case .missingScopeValue(.category):
            return "按分类生效时请填写或选择分类名称。"
        case .missingScopeValue(.feed):
            return "按订阅源生效时请选择对应订阅源。"
        case .missingScopeValue(.global):
            return "作用域参数无效。"
        }
    }
}

public protocol TranslationGlossaryStoring: Sendable {
    func loadEntries() -> [TranslationGlossaryEntry]
    @discardableResult
    func upsert(_ input: TranslationGlossaryInput) throws -> [TranslationGlossaryEntry]
    @discardableResult
    func delete(id: String) -> [TranslationGlossaryEntry]
    @discardableResult
    func resetBuiltInPresets() -> [TranslationGlossaryEntry]
}

private enum GlossaryTimestamp {
    static func now() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: Date())
    }
}

private struct PersistedGlossaryPayload: Codable, Sendable {
    var initialized: Bool
    var entries: [TranslationGlossaryEntry]
}

private enum GlossaryStorageCore {
    static func ensureInitialized(_ payload: PersistedGlossaryPayload?) -> (payload: PersistedGlossaryPayload, didChange: Bool) {
        if let payload, payload.initialized {
            return (payload, false)
        }
        let seeded = PersistedGlossaryPayload(
            initialized: true,
            entries: TranslationGlossaryDefaults.makePresetEntries()
        )
        return (seeded, true)
    }

    static func upsert(
        _ input: TranslationGlossaryInput,
        into current: PersistedGlossaryPayload
    ) throws -> PersistedGlossaryPayload {
        let source = input.source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !source.isEmpty else { throw TranslationGlossaryError.emptySource }

        let target = input.target.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawHint = input.contextHint?.trimmingCharacters(in: .whitespacesAndNewlines)
        let contextHint = (rawHint?.isEmpty == false) ? rawHint : nil

        let scope = input.scope
        let scopeValue: String?
        let scopeLabel: String?
        switch scope {
        case .global:
            scopeValue = nil
            scopeLabel = nil
        case .category, .feed:
            let trimmedValue = input.scopeValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !trimmedValue.isEmpty else {
                throw TranslationGlossaryError.missingScopeValue(scope)
            }
            scopeValue = trimmedValue
            let trimmedLabel = input.scopeLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
            scopeLabel = (trimmedLabel?.isEmpty == false) ? trimmedLabel : nil
        }

        let rawLanguage = input.language?.trimmingCharacters(in: .whitespacesAndNewlines)
        let language = (rawLanguage?.isEmpty == false) ? rawLanguage! : TranslationLanguage.zhCN.rawValue
        let normalizedKey = dedupeKey(source: source, scope: scope, scopeValue: scopeValue, language: language)
        let now = GlossaryTimestamp.now()

        var entries = current.entries
        let existingIndex: Int?
        if let requestedID = input.id?.trimmingCharacters(in: .whitespacesAndNewlines), !requestedID.isEmpty,
           let byID = entries.firstIndex(where: { $0.id == requestedID }) {
            existingIndex = byID
        } else {
            existingIndex = entries.firstIndex {
                dedupeKey(source: $0.source, scope: $0.scope, scopeValue: $0.scopeValue, language: $0.language) == normalizedKey
            }
        }

        if let index = existingIndex {
            let existing = entries[index]
            let updated = TranslationGlossaryEntry(
                id: existing.id,
                source: source,
                target: target,
                contextHint: contextHint,
                scope: scope,
                scopeValue: scopeValue,
                scopeLabel: scopeLabel ?? existing.scopeLabel,
                language: language,
                enabled: input.enabled ?? existing.enabled,
                builtIn: existing.builtIn,
                updatedAt: now
            )
            entries[index] = updated
        } else {
            let requestedID = input.id?.trimmingCharacters(in: .whitespacesAndNewlines)
            let id = (requestedID?.isEmpty == false) ? requestedID! : UUID().uuidString
            let entry = TranslationGlossaryEntry(
                id: id,
                source: source,
                target: target,
                contextHint: contextHint,
                scope: scope,
                scopeValue: scopeValue,
                scopeLabel: scopeLabel,
                language: language,
                enabled: input.enabled ?? true,
                builtIn: false,
                updatedAt: now
            )
            entries.insert(entry, at: 0)
        }

        return PersistedGlossaryPayload(initialized: true, entries: entries)
    }

    static func delete(id: String, from current: PersistedGlossaryPayload) -> PersistedGlossaryPayload {
        var next = current
        next.initialized = true
        next.entries.removeAll { $0.id == id }
        return next
    }

    static func resetBuiltInPresets(in current: PersistedGlossaryPayload) -> PersistedGlossaryPayload {
        let presetIDs = Set(TranslationGlossaryDefaults.presets.map(\.id))
        let customEntries = current.entries.filter { !presetIDs.contains($0.id) }
        let freshPresets = TranslationGlossaryDefaults.makePresetEntries()
        return PersistedGlossaryPayload(
            initialized: true,
            entries: customEntries + freshPresets
        )
    }

    private static func dedupeKey(
        source: String,
        scope: TranslationGlossaryScope,
        scopeValue: String?,
        language: String
    ) -> String {
        let normalizedSource = TranslationGlossaryMatcher.normalizeSourceKey(source)
        let normalizedScopeValue = (scopeValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalizedLanguage = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return "\(normalizedSource)|\(scope.rawValue)|\(normalizedScopeValue)|\(normalizedLanguage)"
    }
}

public final class UserDefaultsTranslationGlossaryStore: TranslationGlossaryStoring, @unchecked Sendable {
    private let lock = NSLock()
    private let defaults: UserDefaults
    private let storageKey: String

    public init(
        defaults: UserDefaults = .standard,
        storageKey: String = "io.suhui.ios.translation.glossary.v1"
    ) {
        self.defaults = defaults
        self.storageKey = storageKey
    }

    public func loadEntries() -> [TranslationGlossaryEntry] {
        lock.withLock {
            let current = readPayloadLocked()
            let (ensured, didChange) = GlossaryStorageCore.ensureInitialized(current)
            if didChange {
                writePayloadLocked(ensured)
            }
            return ensured.entries
        }
    }

    @discardableResult
    public func upsert(_ input: TranslationGlossaryInput) throws -> [TranslationGlossaryEntry] {
        try lock.withLock {
            let (ensured, _) = GlossaryStorageCore.ensureInitialized(readPayloadLocked())
            let updated = try GlossaryStorageCore.upsert(input, into: ensured)
            writePayloadLocked(updated)
            return updated.entries
        }
    }

    @discardableResult
    public func delete(id: String) -> [TranslationGlossaryEntry] {
        lock.withLock {
            let (ensured, _) = GlossaryStorageCore.ensureInitialized(readPayloadLocked())
            let updated = GlossaryStorageCore.delete(id: id, from: ensured)
            writePayloadLocked(updated)
            return updated.entries
        }
    }

    @discardableResult
    public func resetBuiltInPresets() -> [TranslationGlossaryEntry] {
        lock.withLock {
            let (ensured, _) = GlossaryStorageCore.ensureInitialized(readPayloadLocked())
            let updated = GlossaryStorageCore.resetBuiltInPresets(in: ensured)
            writePayloadLocked(updated)
            return updated.entries
        }
    }

    private func readPayloadLocked() -> PersistedGlossaryPayload? {
        guard let data = defaults.data(forKey: storageKey) else { return nil }
        return try? JSONDecoder().decode(PersistedGlossaryPayload.self, from: data)
    }

    private func writePayloadLocked(_ payload: PersistedGlossaryPayload) {
        if let data = try? JSONEncoder().encode(payload) {
            defaults.set(data, forKey: storageKey)
        }
    }
}

public final class InMemoryTranslationGlossaryStore: TranslationGlossaryStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var payload: PersistedGlossaryPayload?

    public init(entries: [TranslationGlossaryEntry]? = nil, initialized: Bool? = nil) {
        if let entries {
            self.payload = PersistedGlossaryPayload(initialized: initialized ?? true, entries: entries)
        } else if let initialized {
            self.payload = PersistedGlossaryPayload(initialized: initialized, entries: [])
        } else {
            self.payload = nil
        }
    }

    public func loadEntries() -> [TranslationGlossaryEntry] {
        lock.withLock {
            let (ensured, didChange) = GlossaryStorageCore.ensureInitialized(payload)
            if didChange {
                payload = ensured
            }
            return ensured.entries
        }
    }

    @discardableResult
    public func upsert(_ input: TranslationGlossaryInput) throws -> [TranslationGlossaryEntry] {
        try lock.withLock {
            let (ensured, _) = GlossaryStorageCore.ensureInitialized(payload)
            let updated = try GlossaryStorageCore.upsert(input, into: ensured)
            payload = updated
            return updated.entries
        }
    }

    @discardableResult
    public func delete(id: String) -> [TranslationGlossaryEntry] {
        lock.withLock {
            let (ensured, _) = GlossaryStorageCore.ensureInitialized(payload)
            let updated = GlossaryStorageCore.delete(id: id, from: ensured)
            payload = updated
            return updated.entries
        }
    }

    @discardableResult
    public func resetBuiltInPresets() -> [TranslationGlossaryEntry] {
        lock.withLock {
            let (ensured, _) = GlossaryStorageCore.ensureInitialized(payload)
            let updated = GlossaryStorageCore.resetBuiltInPresets(in: ensured)
            payload = updated
            return updated.entries
        }
    }
}

public enum TranslationGlossaryMatcher {
    private final class RegexCache: @unchecked Sendable {
        private let lock = NSLock()
        private var cache: [String: NSRegularExpression] = [:]
        private var order: [String] = []
        private let limit = 256

        func regex(for key: String, build: () -> NSRegularExpression?) -> NSRegularExpression? {
            lock.withLock {
                if let existing = cache[key] { return existing }
                guard let built = build() else { return nil }
                cache[key] = built
                order.append(key)
                if order.count > limit {
                    let evicted = order.removeFirst()
                    cache.removeValue(forKey: evicted)
                }
                return built
            }
        }
    }

    private static let regexCache = RegexCache()
    private static let whitespaceCollapseRegex = try! NSRegularExpression(pattern: #"\s+"#)
    private static let spaceOrHyphenSplitRegex = try! NSRegularExpression(pattern: #"[\s\-]+"#)

    public static func matchesTerm(in text: String, source: String) -> Bool {
        let normalized = normalizeWhitespace(source)
        guard !normalized.isEmpty, !text.isEmpty else { return false }

        let key = normalized.lowercased()
        guard let regex = regexCache.regex(for: key, build: {
            let pattern = buildTermPattern(for: normalized)
            return try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
        }) else {
            return text.range(of: normalized, options: .caseInsensitive) != nil
        }

        let ns = text as NSString
        return regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
    }

    public static func selectForTexts(
        entries: [TranslationGlossaryEntry],
        texts: [String],
        language: TranslationLanguage,
        feedId: String? = nil,
        category: String? = nil,
        maxEntries: Int = 20
    ) -> [TranslationGlossaryPromptItem] {
        guard !entries.isEmpty, !texts.isEmpty, maxEntries > 0 else { return [] }

        let nonEmptyTexts = texts.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !nonEmptyTexts.isEmpty else { return [] }

        let normalizedFeedId = feedId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedCategory = category?.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetLang = language.rawValue.lowercased()

        struct Candidate {
            let entry: TranslationGlossaryEntry
            let index: Int
            let scopeRank: Int
            let exactLanguage: Bool
            let isCustom: Bool
        }

        var winnersByKey: [String: Candidate] = [:]

        for (idx, entry) in entries.enumerated() {
            guard entry.enabled else { continue }

            let trimmedSource = entry.source.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedSource.isEmpty else { continue }

            let entryLang = entry.language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let exactLang = entryLang == targetLang
            guard entryLang == "all" || exactLang else { continue }

            let scopeRank: Int
            switch entry.scope {
            case .global:
                scopeRank = 1
            case .category:
                guard let normalizedCategory, !normalizedCategory.isEmpty,
                      let entryScopeValue = entry.scopeValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !entryScopeValue.isEmpty,
                      entryScopeValue.caseInsensitiveCompare(normalizedCategory) == .orderedSame else {
                    continue
                }
                scopeRank = 2
            case .feed:
                guard let normalizedFeedId, !normalizedFeedId.isEmpty,
                      let entryScopeValue = entry.scopeValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !entryScopeValue.isEmpty,
                      entryScopeValue == normalizedFeedId else {
                    continue
                }
                scopeRank = 3
            }

            let matched = nonEmptyTexts.contains { matchesTerm(in: $0, source: trimmedSource) }
            guard matched else { continue }

            let key = normalizeSourceKey(trimmedSource)
            let candidate = Candidate(
                entry: entry,
                index: idx,
                scopeRank: scopeRank,
                exactLanguage: exactLang,
                isCustom: entry.builtIn != true
            )

            if let existing = winnersByKey[key] {
                if isHigherPriority(
                    (candidate.scopeRank, candidate.exactLanguage, candidate.isCustom, candidate.entry.updatedAt),
                    than: (existing.scopeRank, existing.exactLanguage, existing.isCustom, existing.entry.updatedAt)
                ) {
                    winnersByKey[key] = candidate
                }
            } else {
                winnersByKey[key] = candidate
            }
        }

        let sorted = winnersByKey.values.sorted { lhs, rhs in
            if lhs.scopeRank != rhs.scopeRank { return lhs.scopeRank > rhs.scopeRank }
            if lhs.isCustom != rhs.isCustom { return lhs.isCustom && !rhs.isCustom }
            return lhs.index < rhs.index
        }

        return sorted.prefix(maxEntries).map { candidate in
            let source = candidate.entry.source.trimmingCharacters(in: .whitespacesAndNewlines)
            let rawTarget = candidate.entry.target.trimmingCharacters(in: .whitespacesAndNewlines)
            let target = rawTarget.isEmpty ? source : rawTarget
            let rawHint = candidate.entry.contextHint?.trimmingCharacters(in: .whitespacesAndNewlines)
            let when = (rawHint?.isEmpty == false) ? rawHint : nil
            return TranslationGlossaryPromptItem(source: source, target: target, when: when)
        }
    }

    static func normalizeSourceKey(_ source: String) -> String {
        normalizeWhitespace(source)
            .lowercased()
            .replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func isHigherPriority(
        _ lhs: (scopeRank: Int, exactLanguage: Bool, isCustom: Bool, updatedAt: String),
        than rhs: (scopeRank: Int, exactLanguage: Bool, isCustom: Bool, updatedAt: String)
    ) -> Bool {
        if lhs.scopeRank != rhs.scopeRank { return lhs.scopeRank > rhs.scopeRank }
        if lhs.exactLanguage != rhs.exactLanguage { return lhs.exactLanguage && !rhs.exactLanguage }
        if lhs.isCustom != rhs.isCustom { return lhs.isCustom && !rhs.isCustom }
        return lhs.updatedAt > rhs.updatedAt
    }

    private static func normalizeWhitespace(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let range = NSRange(location: 0, length: (trimmed as NSString).length)
        return whitespaceCollapseRegex.stringByReplacingMatches(in: trimmed, range: range, withTemplate: " ")
    }

    private static func isASCIIWordScalar(_ scalar: UnicodeScalar) -> Bool {
        (scalar.value >= 0x41 && scalar.value <= 0x5A)
            || (scalar.value >= 0x61 && scalar.value <= 0x7A)
            || (scalar.value >= 0x30 && scalar.value <= 0x39)
            || scalar.value == 0x5F
    }

    private static func isPureASCIILetters(_ text: String) -> Bool {
        guard !text.isEmpty else { return false }
        for scalar in text.unicodeScalars {
            let isUpper = scalar.value >= 0x41 && scalar.value <= 0x5A
            let isLower = scalar.value >= 0x61 && scalar.value <= 0x7A
            if !isUpper && !isLower { return false }
        }
        return true
    }

    private static func isASCIIVowel(_ char: Character) -> Bool {
        char == "a" || char == "e" || char == "i" || char == "o" || char == "u"
    }

    private static func buildTermPattern(for normalized: String) -> String {
        let scalars = normalized.unicodeScalars
        let leftBoundary = scalars.first.map(isASCIIWordScalar) == true ? #"(?<![A-Za-z0-9_])"# : ""
        let rightBoundary = scalars.last.map(isASCIIWordScalar) == true ? #"(?![A-Za-z0-9_])"# : ""

        let ns = normalized as NSString
        let matches = spaceOrHyphenSplitRegex.matches(in: normalized, range: NSRange(location: 0, length: ns.length))

        var parts: [String] = []
        var cursor = 0
        for match in matches {
            if match.range.location > cursor {
                let part = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
                if !part.isEmpty { parts.append(part) }
            }
            cursor = match.range.location + match.range.length
        }
        if cursor < ns.length {
            let tail = ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
            if !tail.isEmpty { parts.append(tail) }
        }

        if parts.isEmpty {
            return leftBoundary + NSRegularExpression.escapedPattern(for: normalized) + rightBoundary
        }

        var tokenPatterns: [String] = []
        tokenPatterns.reserveCapacity(parts.count)
        for (idx, part) in parts.enumerated() {
            let isLast = idx == parts.count - 1
            if isLast && isPureASCIILetters(part) {
                tokenPatterns.append(inflectedWordPattern(for: part.lowercased()))
            } else {
                tokenPatterns.append(NSRegularExpression.escapedPattern(for: part))
            }
        }

        let body = tokenPatterns.joined(separator: #"[\s\-]+"#)
        return leftBoundary + body + rightBoundary
    }

    private static func inflectedWordPattern(for word: String) -> String {
        let count = word.count
        if count < 2 {
            return NSRegularExpression.escapedPattern(for: word)
        }
        if count == 2 {
            return "(?:\(word)s?)"
        }
        if count >= 4 && word.hasSuffix("ies") {
            let stem = String(word.dropLast(3))
            return "(?:\(stem)(?:y|ie|ies|ied|ying))"
        }
        if count >= 3 && word.hasSuffix("y") {
            let beforeY = word[word.index(word.endIndex, offsetBy: -2)]
            if !isASCIIVowel(beforeY) {
                let stem = String(word.dropLast(1))
                return "(?:\(stem)(?:y|ies|ied|ying))"
            }
        }
        if count >= 5 && (
            word.hasSuffix("sses") ||
            word.hasSuffix("shes") ||
            word.hasSuffix("ches") ||
            word.hasSuffix("xes") ||
            word.hasSuffix("zes")
        ) {
            let stem = String(word.dropLast(2))
            return "(?:\(stem)(?:e?s|e|ed|ing)?)"
        }
        if word.hasSuffix("ss") || word.hasSuffix("sh") || word.hasSuffix("ch") || word.hasSuffix("x") || word.hasSuffix("z") {
            return "(?:\(word)(?:es|ed|ing)?)"
        }
        if count >= 4 && word.hasSuffix("s") && !(
            word.hasSuffix("ss") || word.hasSuffix("us") || word.hasSuffix("is") || word.hasSuffix("as")
        ) {
            let singular = String(word.dropLast(1))
            if singular.count >= 4 && singular.hasSuffix("e") && !(
                singular.hasSuffix("ee") || singular.hasSuffix("oe") || singular.hasSuffix("ye") || singular.hasSuffix("ie")
            ) {
                let stem = String(singular.dropLast(1))
                return "(?:\(stem)(?:e|es|ed|ing))"
            }
            return "(?:\(singular)(?:s|es|ed|ing)?)"
        }
        if word.hasSuffix("us") || word.hasSuffix("is") || word.hasSuffix("as") {
            return "(?:\(word)(?:es)?)"
        }
        if count >= 4 && word.hasSuffix("e") && !(
            word.hasSuffix("ee") || word.hasSuffix("oe") || word.hasSuffix("ye") || word.hasSuffix("ie")
        ) {
            let stem = String(word.dropLast(1))
            return "(?:\(stem)(?:e|es|ed|ing))"
        }
        if word.hasSuffix("ie") {
            return "(?:\(word)s?)"
        }
        return "(?:\(word)(?:s|es|ed|ing)?)"
    }
}
