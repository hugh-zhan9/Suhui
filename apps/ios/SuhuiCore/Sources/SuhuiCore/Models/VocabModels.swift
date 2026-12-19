import Foundation

public enum VocabStatus: String, Codable, Sendable, Equatable, CaseIterable {
    case new
    case learning
    case mastered
}

public enum VocabReviewRating: String, Codable, Sendable, Equatable, CaseIterable {
    case again
    case hard
    case good
    case easy
}

public enum VocabContextSource: String, Codable, Sendable, Equatable, CaseIterable {
    case rss
    case readability
    case xReply = "x_reply"
}

public enum VocabSourceFilter: String, Codable, Sendable, Equatable, CaseIterable {
    case all
    case rss
    case x
}

public struct VocabReviewState: Codable, Sendable, Equatable {
    public let stability: Double
    public let difficulty: Double
    public let intervalDays: Double
    public let lapses: Int
    public let lastRating: VocabReviewRating?

    public init(
        stability: Double,
        difficulty: Double,
        intervalDays: Double,
        lapses: Int,
        lastRating: VocabReviewRating? = nil
    ) {
        self.stability = stability
        self.difficulty = difficulty
        self.intervalDays = intervalDays
        self.lapses = lapses
        self.lastRating = lastRating
    }
}

public struct VocabItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let lang: String
    public let term: String
    public let lemma: String
    public let phonetic: String?
    public let dictSummary: String?
    public let aiNote: String?
    public let status: VocabStatus
    public let reviewCount: Int
    public let reviewState: VocabReviewState?
    public let dueAt: Int64?
    public let lastReviewedAt: Int64?
    public let createdAt: Int64
    public let updatedAt: Int64
    public let deletedAt: Int64?

    public init(
        id: String,
        lang: String,
        term: String,
        lemma: String,
        phonetic: String? = nil,
        dictSummary: String? = nil,
        aiNote: String? = nil,
        status: VocabStatus = .new,
        reviewCount: Int = 0,
        reviewState: VocabReviewState? = nil,
        dueAt: Int64? = nil,
        lastReviewedAt: Int64? = nil,
        createdAt: Int64,
        updatedAt: Int64,
        deletedAt: Int64? = nil
    ) {
        self.id = id
        self.lang = lang
        self.term = term
        self.lemma = lemma
        self.phonetic = phonetic
        self.dictSummary = dictSummary
        self.aiNote = aiNote
        self.status = status
        self.reviewCount = reviewCount
        self.reviewState = reviewState
        self.dueAt = dueAt
        self.lastReviewedAt = lastReviewedAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.deletedAt = deletedAt
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        lang = try values.decode(String.self, forKey: .lang)
        term = try values.decode(String.self, forKey: .term)
        lemma = try values.decode(String.self, forKey: .lemma)
        phonetic = try values.decodeIfPresent(String.self, forKey: .phonetic)
        dictSummary = try values.decodeIfPresent(String.self, forKey: .dictSummary)
        aiNote = try values.decodeIfPresent(String.self, forKey: .aiNote)
        status = try values.decode(VocabStatus.self, forKey: .status)
        reviewCount = try values.decodeIfPresent(Int.self, forKey: .reviewCount) ?? 0
        reviewState = try values.decodeIfPresent(VocabReviewState.self, forKey: .reviewState)
        dueAt = try values.decodeIfPresent(Int64.self, forKey: .dueAt)
        lastReviewedAt = try values.decodeIfPresent(Int64.self, forKey: .lastReviewedAt)
        createdAt = try values.decode(Int64.self, forKey: .createdAt)
        updatedAt = try values.decode(Int64.self, forKey: .updatedAt)
        deletedAt = try values.decodeIfPresent(Int64.self, forKey: .deletedAt)
    }
}

public struct VocabContext: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let vocabId: String
    public let entryId: String
    public let source: VocabContextSource
    public let sentence: String
    public let translation: String?
    public let quote: String
    public let prefix: String
    public let suffix: String
    public let startOffset: Int?
    public let endOffset: Int?
    public let createdAt: Int64
    public let updatedAt: Int64
    public let deletedAt: Int64?

    public init(
        id: String,
        vocabId: String,
        entryId: String,
        source: VocabContextSource,
        sentence: String,
        translation: String? = nil,
        quote: String,
        prefix: String = "",
        suffix: String = "",
        startOffset: Int? = nil,
        endOffset: Int? = nil,
        createdAt: Int64,
        updatedAt: Int64,
        deletedAt: Int64? = nil
    ) {
        self.id = id
        self.vocabId = vocabId
        self.entryId = entryId
        self.source = source
        self.sentence = sentence
        self.translation = translation
        self.quote = quote
        self.prefix = prefix
        self.suffix = suffix
        self.startOffset = startOffset
        self.endOffset = endOffset
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.deletedAt = deletedAt
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        vocabId = try values.decode(String.self, forKey: .vocabId)
        entryId = try values.decode(String.self, forKey: .entryId)
        source = try values.decode(VocabContextSource.self, forKey: .source)
        sentence = try values.decode(String.self, forKey: .sentence)
        translation = try values.decodeIfPresent(String.self, forKey: .translation)
        quote = try values.decode(String.self, forKey: .quote)
        prefix = try values.decodeIfPresent(String.self, forKey: .prefix) ?? ""
        suffix = try values.decodeIfPresent(String.self, forKey: .suffix) ?? ""
        startOffset = try values.decodeIfPresent(Int.self, forKey: .startOffset)
        endOffset = try values.decodeIfPresent(Int.self, forKey: .endOffset)
        createdAt = try values.decode(Int64.self, forKey: .createdAt)
        updatedAt = try values.decode(Int64.self, forKey: .updatedAt)
        deletedAt = try values.decodeIfPresent(Int64.self, forKey: .deletedAt)
    }
}

public struct VocabContextWithEntry: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let vocabId: String
    public let entryId: String
    public let source: VocabContextSource
    public let sentence: String
    public let translation: String?
    public let quote: String
    public let prefix: String
    public let suffix: String
    public let startOffset: Int?
    public let endOffset: Int?
    public let createdAt: Int64
    public let updatedAt: Int64
    public let deletedAt: Int64?
    public let articleId: String?
    public let articleTitle: String?
    public let articleUrl: String?
    public let feedId: String?
    public let feedTitle: String?
    public let feedUrl: String?

    public init(
        id: String,
        vocabId: String,
        entryId: String,
        source: VocabContextSource,
        sentence: String,
        translation: String? = nil,
        quote: String,
        prefix: String = "",
        suffix: String = "",
        startOffset: Int? = nil,
        endOffset: Int? = nil,
        createdAt: Int64,
        updatedAt: Int64,
        deletedAt: Int64? = nil,
        articleId: String? = nil,
        articleTitle: String? = nil,
        articleUrl: String? = nil,
        feedId: String? = nil,
        feedTitle: String? = nil,
        feedUrl: String? = nil
    ) {
        self.id = id
        self.vocabId = vocabId
        self.entryId = entryId
        self.source = source
        self.sentence = sentence
        self.translation = translation
        self.quote = quote
        self.prefix = prefix
        self.suffix = suffix
        self.startOffset = startOffset
        self.endOffset = endOffset
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.deletedAt = deletedAt
        self.articleId = articleId
        self.articleTitle = articleTitle
        self.articleUrl = articleUrl
        self.feedId = feedId
        self.feedTitle = feedTitle
        self.feedUrl = feedUrl
    }

    public init(
        context: VocabContext,
        articleId: String? = nil,
        articleTitle: String? = nil,
        articleUrl: String? = nil,
        feedId: String? = nil,
        feedTitle: String? = nil,
        feedUrl: String? = nil
    ) {
        self.init(
            id: context.id,
            vocabId: context.vocabId,
            entryId: context.entryId,
            source: context.source,
            sentence: context.sentence,
            translation: context.translation,
            quote: context.quote,
            prefix: context.prefix,
            suffix: context.suffix,
            startOffset: context.startOffset,
            endOffset: context.endOffset,
            createdAt: context.createdAt,
            updatedAt: context.updatedAt,
            deletedAt: context.deletedAt,
            articleId: articleId,
            articleTitle: articleTitle,
            articleUrl: articleUrl,
            feedId: feedId,
            feedTitle: feedTitle,
            feedUrl: feedUrl
        )
    }

    public var context: VocabContext {
        VocabContext(
            id: id,
            vocabId: vocabId,
            entryId: entryId,
            source: source,
            sentence: sentence,
            translation: translation,
            quote: quote,
            prefix: prefix,
            suffix: suffix,
            startOffset: startOffset,
            endOffset: endOffset,
            createdAt: createdAt,
            updatedAt: updatedAt,
            deletedAt: deletedAt
        )
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        vocabId = try values.decode(String.self, forKey: .vocabId)
        entryId = try values.decode(String.self, forKey: .entryId)
        source = try values.decode(VocabContextSource.self, forKey: .source)
        sentence = try values.decode(String.self, forKey: .sentence)
        translation = try values.decodeIfPresent(String.self, forKey: .translation)
        quote = try values.decode(String.self, forKey: .quote)
        prefix = try values.decodeIfPresent(String.self, forKey: .prefix) ?? ""
        suffix = try values.decodeIfPresent(String.self, forKey: .suffix) ?? ""
        startOffset = try values.decodeIfPresent(Int.self, forKey: .startOffset)
        endOffset = try values.decodeIfPresent(Int.self, forKey: .endOffset)
        createdAt = try values.decode(Int64.self, forKey: .createdAt)
        updatedAt = try values.decode(Int64.self, forKey: .updatedAt)
        deletedAt = try values.decodeIfPresent(Int64.self, forKey: .deletedAt)
        articleId = try values.decodeIfPresent(String.self, forKey: .articleId)
        articleTitle = try values.decodeIfPresent(String.self, forKey: .articleTitle)
        articleUrl = try values.decodeIfPresent(String.self, forKey: .articleUrl)
        feedId = try values.decodeIfPresent(String.self, forKey: .feedId)
        feedTitle = try values.decodeIfPresent(String.self, forKey: .feedTitle)
        feedUrl = try values.decodeIfPresent(String.self, forKey: .feedUrl)
    }
}

public struct VocabItemWithContexts: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let lang: String
    public let term: String
    public let lemma: String
    public let phonetic: String?
    public let dictSummary: String?
    public let aiNote: String?
    public let status: VocabStatus
    public let reviewCount: Int
    public let reviewState: VocabReviewState?
    public let dueAt: Int64?
    public let lastReviewedAt: Int64?
    public let createdAt: Int64
    public let updatedAt: Int64
    public let deletedAt: Int64?
    public let contexts: [VocabContextWithEntry]

    public init(
        id: String,
        lang: String,
        term: String,
        lemma: String,
        phonetic: String? = nil,
        dictSummary: String? = nil,
        aiNote: String? = nil,
        status: VocabStatus = .new,
        reviewCount: Int = 0,
        reviewState: VocabReviewState? = nil,
        dueAt: Int64? = nil,
        lastReviewedAt: Int64? = nil,
        createdAt: Int64,
        updatedAt: Int64,
        deletedAt: Int64? = nil,
        contexts: [VocabContextWithEntry] = []
    ) {
        self.id = id
        self.lang = lang
        self.term = term
        self.lemma = lemma
        self.phonetic = phonetic
        self.dictSummary = dictSummary
        self.aiNote = aiNote
        self.status = status
        self.reviewCount = reviewCount
        self.reviewState = reviewState
        self.dueAt = dueAt
        self.lastReviewedAt = lastReviewedAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.deletedAt = deletedAt
        self.contexts = contexts
    }

    public init(item: VocabItem, contexts: [VocabContextWithEntry] = []) {
        self.init(
            id: item.id,
            lang: item.lang,
            term: item.term,
            lemma: item.lemma,
            phonetic: item.phonetic,
            dictSummary: item.dictSummary,
            aiNote: item.aiNote,
            status: item.status,
            reviewCount: item.reviewCount,
            reviewState: item.reviewState,
            dueAt: item.dueAt,
            lastReviewedAt: item.lastReviewedAt,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            deletedAt: item.deletedAt,
            contexts: contexts
        )
    }

    public var item: VocabItem {
        VocabItem(
            id: id,
            lang: lang,
            term: term,
            lemma: lemma,
            phonetic: phonetic,
            dictSummary: dictSummary,
            aiNote: aiNote,
            status: status,
            reviewCount: reviewCount,
            reviewState: reviewState,
            dueAt: dueAt,
            lastReviewedAt: lastReviewedAt,
            createdAt: createdAt,
            updatedAt: updatedAt,
            deletedAt: deletedAt
        )
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        lang = try values.decode(String.self, forKey: .lang)
        term = try values.decode(String.self, forKey: .term)
        lemma = try values.decode(String.self, forKey: .lemma)
        phonetic = try values.decodeIfPresent(String.self, forKey: .phonetic)
        dictSummary = try values.decodeIfPresent(String.self, forKey: .dictSummary)
        aiNote = try values.decodeIfPresent(String.self, forKey: .aiNote)
        status = try values.decode(VocabStatus.self, forKey: .status)
        reviewCount = try values.decodeIfPresent(Int.self, forKey: .reviewCount) ?? 0
        reviewState = try values.decodeIfPresent(VocabReviewState.self, forKey: .reviewState)
        dueAt = try values.decodeIfPresent(Int64.self, forKey: .dueAt)
        lastReviewedAt = try values.decodeIfPresent(Int64.self, forKey: .lastReviewedAt)
        createdAt = try values.decode(Int64.self, forKey: .createdAt)
        updatedAt = try values.decode(Int64.self, forKey: .updatedAt)
        deletedAt = try values.decodeIfPresent(Int64.self, forKey: .deletedAt)
        contexts = try values.decodeIfPresent([VocabContextWithEntry].self, forKey: .contexts) ?? []
    }
}

public struct VocabUpsertInput: Codable, Sendable, Equatable {
    public let id: String?
    public let lang: String
    public let term: String
    public let lemma: String
    public let phonetic: String?
    public let dictSummary: String?
    public let aiNote: String?
    public let status: VocabStatus?
    public let reviewCount: Int?
    public let reviewState: VocabReviewState?
    public let dueAt: Int64?
    public let lastReviewedAt: Int64?
    public let now: Int64?

    public init(
        id: String? = nil,
        lang: String,
        term: String,
        lemma: String,
        phonetic: String? = nil,
        dictSummary: String? = nil,
        aiNote: String? = nil,
        status: VocabStatus? = nil,
        reviewCount: Int? = nil,
        reviewState: VocabReviewState? = nil,
        dueAt: Int64? = nil,
        lastReviewedAt: Int64? = nil,
        now: Int64? = nil
    ) {
        self.id = id
        self.lang = lang
        self.term = term
        self.lemma = lemma
        self.phonetic = phonetic
        self.dictSummary = dictSummary
        self.aiNote = aiNote
        self.status = status
        self.reviewCount = reviewCount
        self.reviewState = reviewState
        self.dueAt = dueAt
        self.lastReviewedAt = lastReviewedAt
        self.now = now
    }
}

/// Patch payload for `PATCH /api/vocab/:id` and offline updates.
/// Pass `.some(nil)` to explicitly clear a nullable field (`null` in JSON).
/// Omit a parameter (`.none`) to leave that field unchanged.
public struct VocabUpdateInput: Codable, Sendable, Equatable {
    public let term: String?
    public let phonetic: String??
    public let dictSummary: String??
    public let aiNote: String??
    public let status: VocabStatus?
    public let reviewCount: Int?
    public let reviewState: VocabReviewState??
    public let dueAt: Int64??
    public let lastReviewedAt: Int64??
    public let updatedAt: Int64?

    public init(
        term: String? = nil,
        phonetic: String?? = nil,
        dictSummary: String?? = nil,
        aiNote: String?? = nil,
        status: VocabStatus? = nil,
        reviewCount: Int? = nil,
        reviewState: VocabReviewState?? = nil,
        dueAt: Int64?? = nil,
        lastReviewedAt: Int64?? = nil,
        updatedAt: Int64? = nil
    ) {
        self.term = term
        self.phonetic = phonetic
        self.dictSummary = dictSummary
        self.aiNote = aiNote
        self.status = status
        self.reviewCount = reviewCount
        self.reviewState = reviewState
        self.dueAt = dueAt
        self.lastReviewedAt = lastReviewedAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case term, phonetic, dictSummary, aiNote, status, reviewCount
        case reviewState, dueAt, lastReviewedAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        term = try values.decodeIfPresent(String.self, forKey: .term)
        phonetic = try Self.decodeTriState(String.self, from: values, forKey: .phonetic)
        dictSummary = try Self.decodeTriState(String.self, from: values, forKey: .dictSummary)
        aiNote = try Self.decodeTriState(String.self, from: values, forKey: .aiNote)
        status = try values.decodeIfPresent(VocabStatus.self, forKey: .status)
        reviewCount = try values.decodeIfPresent(Int.self, forKey: .reviewCount)
        reviewState = try Self.decodeTriState(VocabReviewState.self, from: values, forKey: .reviewState)
        dueAt = try Self.decodeTriState(Int64.self, from: values, forKey: .dueAt)
        lastReviewedAt = try Self.decodeTriState(Int64.self, from: values, forKey: .lastReviewedAt)
        updatedAt = try values.decodeIfPresent(Int64.self, forKey: .updatedAt)
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encodeIfPresent(term, forKey: .term)
        try Self.encodeTriState(phonetic, to: &values, forKey: .phonetic)
        try Self.encodeTriState(dictSummary, to: &values, forKey: .dictSummary)
        try Self.encodeTriState(aiNote, to: &values, forKey: .aiNote)
        try values.encodeIfPresent(status, forKey: .status)
        try values.encodeIfPresent(reviewCount, forKey: .reviewCount)
        try Self.encodeTriState(reviewState, to: &values, forKey: .reviewState)
        try Self.encodeTriState(dueAt, to: &values, forKey: .dueAt)
        try Self.encodeTriState(lastReviewedAt, to: &values, forKey: .lastReviewedAt)
        try values.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }

    private static func decodeTriState<T: Decodable>(
        _ type: T.Type,
        from container: KeyedDecodingContainer<CodingKeys>,
        forKey key: CodingKeys
    ) throws -> T?? {
        guard container.contains(key) else { return nil }
        if try container.decodeNil(forKey: key) { return .some(nil) }
        return .some(try container.decode(type, forKey: key))
    }

    private static func encodeTriState<T: Encodable>(
        _ value: T??,
        to container: inout KeyedEncodingContainer<CodingKeys>,
        forKey key: CodingKeys
    ) throws {
        guard let outer = value else { return }
        if let inner = outer {
            try container.encode(inner, forKey: key)
        } else {
            try container.encodeNil(forKey: key)
        }
    }
}

public struct VocabContextAttachInput: Codable, Sendable, Equatable {
    public let id: String?
    public let vocabId: String
    public let entryId: String
    public let source: VocabContextSource
    public let sentence: String
    public let translation: String?
    public let quote: String
    public let prefix: String
    public let suffix: String
    public let startOffset: Int?
    public let endOffset: Int?
    public let now: Int64?

    public init(
        id: String? = nil,
        vocabId: String,
        entryId: String,
        source: VocabContextSource,
        sentence: String,
        translation: String? = nil,
        quote: String,
        prefix: String = "",
        suffix: String = "",
        startOffset: Int? = nil,
        endOffset: Int? = nil,
        now: Int64? = nil
    ) {
        self.id = id
        self.vocabId = vocabId
        self.entryId = entryId
        self.source = source
        self.sentence = sentence
        self.translation = translation
        self.quote = quote
        self.prefix = prefix
        self.suffix = suffix
        self.startOffset = startOffset
        self.endOffset = endOffset
        self.now = now
    }
}

public struct VocabListQuery: Codable, Sendable, Equatable {
    public let lang: String?
    public let status: VocabStatus?
    public let sourceType: VocabSourceFilter?
    public let query: String?
    public let limit: Int?
    public let offset: Int?
    public let includeDeleted: Bool?

    public init(
        lang: String? = nil,
        status: VocabStatus? = nil,
        sourceType: VocabSourceFilter? = nil,
        query: String? = nil,
        limit: Int? = nil,
        offset: Int? = nil,
        includeDeleted: Bool? = nil
    ) {
        self.lang = lang
        self.status = status
        self.sourceType = sourceType
        self.query = query
        self.limit = limit
        self.offset = offset
        self.includeDeleted = includeDeleted
    }
}

public struct VocabListResult: Codable, Sendable, Equatable {
    public let items: [VocabItemWithContexts]
    public let total: Int

    public init(items: [VocabItemWithContexts], total: Int) {
        self.items = items
        self.total = total
    }
}

public struct VocabDueQuery: Codable, Sendable, Equatable {
    public let now: Int64?
    public let lang: String?
    public let limit: Int?
    public let includeNew: Bool?

    public init(now: Int64? = nil, lang: String? = nil, limit: Int? = nil, includeNew: Bool? = nil) {
        self.now = now
        self.lang = lang
        self.limit = limit
        self.includeNew = includeNew
    }
}

public enum DictionaryLookupMatchSource: String, Codable, Sendable, Equatable {
    case exact
    case lowercase
    case lemmaTable = "lemma_table"
    case ruleLemmatizer = "rule_lemmatizer"
    case sw
}

public struct DictionaryEntry: Codable, Sendable, Equatable {
    public let word: String
    public let lemma: String
    public let lang: String
    public let phonetic: String?
    public let pos: String?
    public let translation: String?
    public let definition: String?
    public let collins: Int?
    public let oxford: Bool
    public let tag: String?
    public let frq: Int?
    public let exchange: String?
    public let matchedBy: DictionaryLookupMatchSource?

    public init(
        word: String,
        lemma: String,
        lang: String = "en",
        phonetic: String? = nil,
        pos: String? = nil,
        translation: String? = nil,
        definition: String? = nil,
        collins: Int? = nil,
        oxford: Bool = false,
        tag: String? = nil,
        frq: Int? = nil,
        exchange: String? = nil,
        matchedBy: DictionaryLookupMatchSource? = nil
    ) {
        self.word = word
        self.lemma = lemma
        self.lang = lang
        self.phonetic = phonetic
        self.pos = pos
        self.translation = translation
        self.definition = definition
        self.collins = collins
        self.oxford = oxford
        self.tag = tag
        self.frq = frq
        self.exchange = exchange
        self.matchedBy = matchedBy
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        word = try values.decode(String.self, forKey: .word)
        lemma = try values.decode(String.self, forKey: .lemma)
        lang = try values.decodeIfPresent(String.self, forKey: .lang) ?? "en"
        phonetic = try values.decodeIfPresent(String.self, forKey: .phonetic)
        pos = try values.decodeIfPresent(String.self, forKey: .pos)
        translation = try values.decodeIfPresent(String.self, forKey: .translation)
        definition = try values.decodeIfPresent(String.self, forKey: .definition)
        collins = try values.decodeIfPresent(Int.self, forKey: .collins)
        oxford = try values.decodeIfPresent(Bool.self, forKey: .oxford) ?? false
        tag = try values.decodeIfPresent(String.self, forKey: .tag)
        frq = try values.decodeIfPresent(Int.self, forKey: .frq)
        exchange = try values.decodeIfPresent(String.self, forKey: .exchange)
        matchedBy = try values.decodeIfPresent(DictionaryLookupMatchSource.self, forKey: .matchedBy)
    }
}

public enum DictionaryPackState: String, Codable, Sendable, Equatable {
    case notInstalled = "not_installed"
    case downloading
    case installed
    case error
}

public struct DictionaryPackMeta: Codable, Sendable, Equatable {
    public let lang: String
    public let name: String
    public let source: String
    public let license: String
    public let version: String
    public let estimatedSizeBytes: Int64

    public init(
        lang: String,
        name: String,
        source: String,
        license: String,
        version: String,
        estimatedSizeBytes: Int64
    ) {
        self.lang = lang
        self.name = name
        self.source = source
        self.license = license
        self.version = version
        self.estimatedSizeBytes = estimatedSizeBytes
    }
}

public struct DictionaryPackStatus: Codable, Sendable, Equatable {
    public let lang: String
    public let name: String
    public let state: DictionaryPackState
    public let installed: Bool
    public let filePath: String?
    public let fileSizeBytes: Int64?
    public let entryCount: Int?
    public let version: String?
    public let updatedAt: Int64?
    public let downloadProgress: Double?
    public let error: String?

    public init(
        lang: String,
        name: String,
        state: DictionaryPackState,
        installed: Bool,
        filePath: String? = nil,
        fileSizeBytes: Int64? = nil,
        entryCount: Int? = nil,
        version: String? = nil,
        updatedAt: Int64? = nil,
        downloadProgress: Double? = nil,
        error: String? = nil
    ) {
        self.lang = lang
        self.name = name
        self.state = state
        self.installed = installed
        self.filePath = filePath
        self.fileSizeBytes = fileSizeBytes
        self.entryCount = entryCount
        self.version = version
        self.updatedAt = updatedAt
        self.downloadProgress = downloadProgress
        self.error = error
    }
}

public struct AiContextExplanationInput: Codable, Sendable, Equatable {
    public let term: String
    public let sentence: String
    public let paragraph: String?
    public let lang: String
    public let targetLanguage: String

    public init(
        term: String,
        sentence: String,
        paragraph: String? = nil,
        lang: String,
        targetLanguage: String
    ) {
        self.term = term
        self.sentence = sentence
        self.paragraph = paragraph
        self.lang = lang
        self.targetLanguage = targetLanguage
    }
}

public struct AiContextExplanation: Codable, Sendable, Equatable {
    public let term: String
    public let lang: String
    public let contextMeaning: String
    public let slangOrNuance: String?
    public let grammarNotes: String?
    public let examples: [String]
    public let rawMarkdown: String

    public init(
        term: String,
        lang: String,
        contextMeaning: String,
        slangOrNuance: String? = nil,
        grammarNotes: String? = nil,
        examples: [String],
        rawMarkdown: String
    ) {
        self.term = term
        self.lang = lang
        self.contextMeaning = contextMeaning
        self.slangOrNuance = slangOrNuance
        self.grammarNotes = grammarNotes
        self.examples = examples
        self.rawMarkdown = rawMarkdown
    }
}

public struct VocabSyncDelta: Codable, Sendable, Equatable {
    public let serverTime: Int64
    public let since: Int64
    public let items: [VocabItem]
    public let contexts: [VocabContext]

    public init(serverTime: Int64, since: Int64, items: [VocabItem], contexts: [VocabContext]) {
        self.serverTime = serverTime
        self.since = since
        self.items = items
        self.contexts = contexts
    }
}

public struct VocabSyncMutation: Codable, Sendable, Equatable {
    public let items: [VocabItem]?
    public let contexts: [VocabContext]?

    public init(items: [VocabItem]? = nil, contexts: [VocabContext]? = nil) {
        self.items = items
        self.contexts = contexts
    }
}
