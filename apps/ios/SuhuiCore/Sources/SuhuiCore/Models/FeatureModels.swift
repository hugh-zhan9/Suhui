import Foundation

public enum SearchScope: String, Codable, Sendable { case all, title }
public enum AnnotationKind: String, Codable, Sendable { case note, highlight }
public enum ReadingQueueStatus: String, Codable, Sendable { case pending, completed }
public enum TranslationTarget: String, Codable, Sendable { case content, readabilityContent }
public enum TranslationLanguage: String, Codable, Sendable {
    case en, ja
    case zhCN = "zh-CN"
    case zhTW = "zh-TW"
    case frFR = "fr-FR"
}

public struct SearchEntryResult: Codable, Sendable, Equatable {
    public let id: String
    public let feedId: String?
    public let feedTitle: String?
    public let title: String?
    public let url: String?
    public let author: String?
    public let publishedAt: Int64
    public let insertedAt: Int64
    public let read: Bool
    public let starred: Bool
    public let snippet: String?
    public let matchFields: [String]

    public init(
        id: String,
        feedId: String? = nil,
        feedTitle: String? = nil,
        title: String? = nil,
        url: String? = nil,
        author: String? = nil,
        publishedAt: Int64,
        insertedAt: Int64,
        read: Bool,
        starred: Bool,
        snippet: String? = nil,
        matchFields: [String]
    ) {
        self.id = id
        self.feedId = feedId
        self.feedTitle = feedTitle
        self.title = title
        self.url = url
        self.author = author
        self.publishedAt = publishedAt
        self.insertedAt = insertedAt
        self.read = read
        self.starred = starred
        self.snippet = snippet
        self.matchFields = matchFields
    }
}

public struct SearchEntriesPage: Codable, Sendable, Equatable {
    public let items: [SearchEntryResult]
    public let nextCursor: String?

    public init(items: [SearchEntryResult], nextCursor: String? = nil) {
        self.items = items
        self.nextCursor = nextCursor
    }
}

public struct EntryNote: Codable, Sendable, Equatable {
    public let id: String
    public let entryId: String
    public let content: String
    public let createdAt: Int64
    public let updatedAt: Int64
    public let deletedAt: Int64?

    public init(
        id: String,
        entryId: String,
        content: String,
        createdAt: Int64,
        updatedAt: Int64,
        deletedAt: Int64? = nil
    ) {
        self.id = id
        self.entryId = entryId
        self.content = content
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.deletedAt = deletedAt
    }
}

public struct EntryHighlight: Codable, Sendable, Equatable {
    public let id: String
    public let entryId: String
    public let source: String
    public let quote: String
    public let prefix: String
    public let suffix: String
    public let startOffset: Int?
    public let endOffset: Int?
    public let status: String
    public let createdAt: Int64
    public let updatedAt: Int64
    public let deletedAt: Int64?

    public init(
        id: String,
        entryId: String,
        source: String,
        quote: String,
        prefix: String,
        suffix: String,
        startOffset: Int? = nil,
        endOffset: Int? = nil,
        status: String,
        createdAt: Int64,
        updatedAt: Int64,
        deletedAt: Int64? = nil
    ) {
        self.id = id
        self.entryId = entryId
        self.source = source
        self.quote = quote
        self.prefix = prefix
        self.suffix = suffix
        self.startOffset = startOffset
        self.endOffset = endOffset
        self.status = status
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.deletedAt = deletedAt
    }
}

public struct EntryAnnotations: Codable, Sendable, Equatable {
    public let notes: [EntryNote]
    public let highlights: [EntryHighlight]

    public init(notes: [EntryNote], highlights: [EntryHighlight]) {
        self.notes = notes
        self.highlights = highlights
    }
}

public struct AnnotationLibraryCursor: Codable, Sendable, Equatable {
    public let updatedAt: Int64
    public let id: String
    public let kind: AnnotationKind

    public init(updatedAt: Int64, id: String, kind: AnnotationKind) {
        self.updatedAt = updatedAt
        self.id = id
        self.kind = kind
    }
}

public struct AnnotationLibraryItem: Codable, Sendable, Equatable {
    public let id: String
    public let entryId: String
    public let kind: AnnotationKind
    public let content: String
    public let updatedAt: Int64
    public let source: String?
    public let status: String?
    public let articleId: String?
    public let articleTitle: String?
    public let feedId: String?
    public let feedTitle: String?

    public init(
        id: String,
        entryId: String,
        kind: AnnotationKind,
        content: String,
        updatedAt: Int64,
        source: String? = nil,
        status: String? = nil,
        articleId: String? = nil,
        articleTitle: String? = nil,
        feedId: String? = nil,
        feedTitle: String? = nil
    ) {
        self.id = id
        self.entryId = entryId
        self.kind = kind
        self.content = content
        self.updatedAt = updatedAt
        self.source = source
        self.status = status
        self.articleId = articleId
        self.articleTitle = articleTitle
        self.feedId = feedId
        self.feedTitle = feedTitle
    }
}

public struct AnnotationLibraryPage: Codable, Sendable, Equatable {
    public let items: [AnnotationLibraryItem]
    public let nextCursor: AnnotationLibraryCursor?

    public init(items: [AnnotationLibraryItem], nextCursor: AnnotationLibraryCursor? = nil) {
        self.items = items
        self.nextCursor = nextCursor
    }
}

public struct ReadingQueueItem: Codable, Sendable, Equatable {
    public let entryId: String
    public let status: ReadingQueueStatus
    public let addedAt: Int64
    public let completedAt: Int64?
    public let updatedAt: Int64

    public init(
        entryId: String,
        status: ReadingQueueStatus,
        addedAt: Int64,
        completedAt: Int64? = nil,
        updatedAt: Int64
    ) {
        self.entryId = entryId
        self.status = status
        self.addedAt = addedAt
        self.completedAt = completedAt
        self.updatedAt = updatedAt
    }
}

public struct ReadingQueueStats: Codable, Sendable, Equatable {
    public let pending: Int
    public let completed: Int
    public let completedLast7Days: Int
    public let completedLast30Days: Int

    public init(
        pending: Int = 0,
        completed: Int = 0,
        completedLast7Days: Int = 0,
        completedLast30Days: Int = 0
    ) {
        self.pending = pending
        self.completed = completed
        self.completedLast7Days = completedLast7Days
        self.completedLast30Days = completedLast30Days
    }

    private enum CodingKeys: String, CodingKey {
        case pending, completed, completedLast7Days, completedLast30Days
    }

    private enum ServerKeys: String, CodingKey {
        case completed7Days, completed30Days
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let server = try decoder.container(keyedBy: ServerKeys.self)
        pending = (try? values.decode(Int.self, forKey: .pending)) ?? 0
        completedLast7Days = (try? server.decode(Int.self, forKey: .completed7Days))
            ?? (try? values.decode(Int.self, forKey: .completedLast7Days)) ?? 0
        completedLast30Days = (try? server.decode(Int.self, forKey: .completed30Days))
            ?? (try? values.decode(Int.self, forKey: .completedLast30Days)) ?? 0
        completed = (try? values.decode(Int.self, forKey: .completed)) ?? 0
    }
}

public struct TranslationProviderConfigView: Codable, Sendable, Equatable {
    public let provider: String
    public let deepl: DeepL
    public let openAICompatible: OpenAICompatible

    public init(provider: String, deepl: DeepL, openAICompatible: OpenAICompatible) {
        self.provider = provider
        self.deepl = deepl
        self.openAICompatible = openAICompatible
    }

    public struct DeepL: Codable, Sendable, Equatable {
        public let baseUrl: String
        public let hasApiKey: Bool

        public init(baseUrl: String, hasApiKey: Bool) {
            self.baseUrl = baseUrl
            self.hasApiKey = hasApiKey
        }
    }

    public struct OpenAICompatible: Codable, Sendable, Equatable {
        public let baseUrl: String
        public let hasApiKey: Bool
        public let model: String
        public let apiProtocol: String

        public init(baseUrl: String, hasApiKey: Bool, model: String, apiProtocol: String) {
            self.baseUrl = baseUrl
            self.hasApiKey = hasApiKey
            self.model = model
            self.apiProtocol = apiProtocol
        }
    }
}

public struct TranslationProviderConfigInput: Codable, Sendable, Equatable {
    public let provider: String
    public let deepl: DeepL
    public let openAICompatible: OpenAICompatible

    public init(provider: String, deepl: DeepL, openAICompatible: OpenAICompatible) {
        self.provider = provider
        self.deepl = deepl
        self.openAICompatible = openAICompatible
    }

    public struct DeepL: Codable, Sendable, Equatable {
        public let baseUrl: String
        public let apiKey: String?

        public init(baseUrl: String, apiKey: String? = nil) {
            self.baseUrl = baseUrl
            self.apiKey = apiKey
        }
    }

    public struct OpenAICompatible: Codable, Sendable, Equatable {
        public let baseUrl: String
        public let apiKey: String?
        public let model: String
        public let apiProtocol: String?

        public init(baseUrl: String, apiKey: String? = nil, model: String, apiProtocol: String? = nil) {
            self.baseUrl = baseUrl
            self.apiKey = apiKey
            self.model = model
            self.apiProtocol = apiProtocol
        }
    }
}

public struct PersistedEntryTranslation: Codable, Sendable, Equatable {
    public let entryId: String
    public let language: TranslationLanguage
    public let title: String?
    public let description: String?
    public let content: String?
    public let readabilityContent: String?
    public let sourceHash: String?
    public let createdAt: String?
    public let complete: Bool
    public let completedBatches: Int?
    public let totalBatches: Int?

    public init(
        entryId: String,
        language: TranslationLanguage,
        title: String? = nil,
        description: String? = nil,
        content: String? = nil,
        readabilityContent: String? = nil,
        sourceHash: String? = nil,
        createdAt: String? = nil,
        complete: Bool,
        completedBatches: Int? = nil,
        totalBatches: Int? = nil
    ) {
        self.entryId = entryId
        self.language = language
        self.title = title
        self.description = description
        self.content = content
        self.readabilityContent = readabilityContent
        self.sourceHash = sourceHash
        self.createdAt = createdAt
        self.complete = complete
        self.completedBatches = completedBatches
        self.totalBatches = totalBatches
    }
}

public struct TranslationBatchState: Codable, Sendable, Equatable {
    public let revision: Int?
    public let sessionId: String
    public let target: TranslationTarget
    public let completedBatches: Int
    public let totalBatches: Int
    public let failedBatches: [Failure]

    public init(
        revision: Int? = nil,
        sessionId: String,
        target: TranslationTarget,
        completedBatches: Int,
        totalBatches: Int,
        failedBatches: [Failure]
    ) {
        self.revision = revision
        self.sessionId = sessionId
        self.target = target
        self.completedBatches = completedBatches
        self.totalBatches = totalBatches
        self.failedBatches = failedBatches
    }

    public struct Failure: Codable, Sendable, Equatable {
        public let id: String
        public let target: String
        public let batchIndex: Int
        public let error: String

        public init(id: String, target: String, batchIndex: Int, error: String) {
            self.id = id
            self.target = target
            self.batchIndex = batchIndex
            self.error = error
        }
    }
}

public struct TranslationProgressEvent: Codable, Sendable, Equatable {
    public let requestId: String
    public let entryId: String
    public let language: TranslationLanguage
    public let completedBatches: Int
    public let totalBatches: Int
    public let translation: GeneratedEntryTranslation

    public init(
        requestId: String,
        entryId: String,
        language: TranslationLanguage,
        completedBatches: Int,
        totalBatches: Int,
        translation: GeneratedEntryTranslation
    ) {
        self.requestId = requestId
        self.entryId = entryId
        self.language = language
        self.completedBatches = completedBatches
        self.totalBatches = totalBatches
        self.translation = translation
    }
}

public struct GeneratedEntryTranslation: Codable, Sendable, Equatable {
    public let batchState: TranslationBatchState?
    public let entryId: String
    public let language: TranslationLanguage
    public let title: String?
    public let description: String?
    public let content: String?
    public let readabilityContent: String?

    public init(
        batchState: TranslationBatchState? = nil,
        entryId: String,
        language: TranslationLanguage,
        title: String? = nil,
        description: String? = nil,
        content: String? = nil,
        readabilityContent: String? = nil
    ) {
        self.batchState = batchState
        self.entryId = entryId
        self.language = language
        self.title = title
        self.description = description
        self.content = content
        self.readabilityContent = readabilityContent
    }
}

public typealias SyncDeltaResponse = RemoteSyncDelta

public struct RemoteSyncDelta: Codable, Sendable, Equatable {
    public let serverTime: Int64
    public let subscriptions: [SubscriptionItem]
    public let feeds: [FeedItem]
    public let unread: [UnreadCountItem]
    public let collections: [CollectionItem]
    public let readingQueue: [ReadingQueueItem]
    public let entries: [EntrySummary]
    public let hasMoreEntries: Bool
    public let nextEntryCursor: String?
    public let annotations: EntryAnnotations
    public let vocabItems: [VocabItem]?
    public let vocabContexts: [VocabContext]?

    public init(
        serverTime: Int64,
        subscriptions: [SubscriptionItem],
        feeds: [FeedItem],
        unread: [UnreadCountItem],
        collections: [CollectionItem],
        readingQueue: [ReadingQueueItem],
        entries: [EntrySummary],
        hasMoreEntries: Bool,
        nextEntryCursor: String? = nil,
        annotations: EntryAnnotations,
        vocabItems: [VocabItem]? = nil,
        vocabContexts: [VocabContext]? = nil
    ) {
        self.serverTime = serverTime
        self.subscriptions = subscriptions
        self.feeds = feeds
        self.unread = unread
        self.collections = collections
        self.readingQueue = readingQueue
        self.entries = entries
        self.hasMoreEntries = hasMoreEntries
        self.nextEntryCursor = nextEntryCursor
        self.annotations = annotations
        self.vocabItems = vocabItems
        self.vocabContexts = vocabContexts
    }

    private enum CodingKeys: String, CodingKey {
        case serverTime, subscriptions, feeds, unread, collections, readingQueue
        case entries, hasMoreEntries, nextEntryCursor, annotations
        case vocabItems, vocabContexts
    }

    private enum NestedVocabKeys: String, CodingKey {
        case vocab
    }

    private struct NestedVocabPayload: Decodable {
        let items: [VocabItem]?
        let contexts: [VocabContext]?
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let nested = try decoder.container(keyedBy: NestedVocabKeys.self)
        serverTime = try values.decode(Int64.self, forKey: .serverTime)
        subscriptions = try values.decode([SubscriptionItem].self, forKey: .subscriptions)
        feeds = try values.decode([FeedItem].self, forKey: .feeds)
        unread = try values.decode([UnreadCountItem].self, forKey: .unread)
        collections = try values.decode([CollectionItem].self, forKey: .collections)
        readingQueue = try values.decode([ReadingQueueItem].self, forKey: .readingQueue)
        entries = try values.decode([EntrySummary].self, forKey: .entries)
        hasMoreEntries = try values.decode(Bool.self, forKey: .hasMoreEntries)
        nextEntryCursor = try values.decodeIfPresent(String.self, forKey: .nextEntryCursor)
        annotations = try values.decode(EntryAnnotations.self, forKey: .annotations)
        let nestedVocab = try nested.decodeIfPresent(NestedVocabPayload.self, forKey: .vocab)
        vocabItems = try values.decodeIfPresent([VocabItem].self, forKey: .vocabItems) ?? nestedVocab?.items
        vocabContexts = try values.decodeIfPresent([VocabContext].self, forKey: .vocabContexts) ?? nestedVocab?.contexts
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(serverTime, forKey: .serverTime)
        try values.encode(subscriptions, forKey: .subscriptions)
        try values.encode(feeds, forKey: .feeds)
        try values.encode(unread, forKey: .unread)
        try values.encode(collections, forKey: .collections)
        try values.encode(readingQueue, forKey: .readingQueue)
        try values.encode(entries, forKey: .entries)
        try values.encode(hasMoreEntries, forKey: .hasMoreEntries)
        try values.encodeIfPresent(nextEntryCursor, forKey: .nextEntryCursor)
        try values.encode(annotations, forKey: .annotations)
        try values.encodeIfPresent(vocabItems, forKey: .vocabItems)
        try values.encodeIfPresent(vocabContexts, forKey: .vocabContexts)
    }
}

public struct RemoteReadState: Codable, Sendable, Equatable {
    public let read: Bool
    public let deleted: Bool
    public let readabilityUpdatedAt: Int64?
    public let readUpdatedAt: Int64?

    public init(read: Bool, deleted: Bool, readabilityUpdatedAt: Int64? = nil, readUpdatedAt: Int64? = nil) {
        self.read = read
        self.deleted = deleted
        self.readabilityUpdatedAt = readabilityUpdatedAt
        self.readUpdatedAt = readUpdatedAt
    }
}

public struct RemoteBatchContentItem: Codable, Sendable, Equatable {
    public let id: String
    public let feedId: String?
    public let title: String?
    public let url: String?
    public let readabilityUpdatedAt: Int64?
    public let description: String?
    public let author: String?
    public let publishedAt: Int64
    public let media: [EntryMedia]?
    public let content: String?
    public let readabilityContent: String?
    public let translation: Translation?

    public init(
        id: String,
        feedId: String? = nil,
        title: String? = nil,
        url: String? = nil,
        readabilityUpdatedAt: Int64? = nil,
        description: String? = nil,
        author: String? = nil,
        publishedAt: Int64,
        media: [EntryMedia]? = nil,
        content: String? = nil,
        readabilityContent: String? = nil,
        translation: Translation? = nil
    ) {
        self.id = id
        self.feedId = feedId
        self.title = title
        self.url = url
        self.readabilityUpdatedAt = readabilityUpdatedAt
        self.description = description
        self.author = author
        self.publishedAt = publishedAt
        self.media = media
        self.content = content
        self.readabilityContent = readabilityContent
        self.translation = translation
    }

    public struct Translation: Codable, Sendable, Equatable {
        public let title: String?
        public let description: String?
        public let content: String?
        public let readabilityContent: String?
        public let sourceHash: String?
        public let createdAt: String?

        public init(
            title: String? = nil,
            description: String? = nil,
            content: String? = nil,
            readabilityContent: String? = nil,
            sourceHash: String? = nil,
            createdAt: String? = nil
        ) {
            self.title = title
            self.description = description
            self.content = content
            self.readabilityContent = readabilityContent
            self.sourceHash = sourceHash
            self.createdAt = createdAt
        }
    }
}

public struct PendingOutboxOp: Codable, Sendable, Equatable {
    public enum Action: Codable, Sendable, Equatable {
        case markRead(entryIds: [String], read: Bool)
        case star(entryId: String, starred: Bool, view: Int)
        case queueAdd(entryId: String)
        case queueComplete(entryId: String)
        case queueRemove(entryId: String)
        case createNote(entryId: String, content: String)
        case updateNote(id: String, content: String, expectedUpdatedAt: Int64)
        case deleteNote(id: String)
        case createHighlight(
            entryId: String, source: String, quote: String,
            prefix: String? = nil, suffix: String? = nil,
            startOffset: Int? = nil, endOffset: Int? = nil
        )
        case deleteHighlight(id: String)
        case relocateHighlights(entryId: String)
        case upsertVocab(VocabUpsertInput)
        case updateVocab(id: String, patch: VocabUpdateInput)
        case reviewVocab(id: String, rating: VocabReviewRating, reviewedAt: Int64)
        case deleteVocab(id: String)
        case attachVocabContext(VocabContextAttachInput)

        public var kind: String {
            switch self {
            case .markRead: "markRead"
            case .star: "star"
            case .queueAdd: "queueAdd"
            case .queueComplete: "queueComplete"
            case .queueRemove: "queueRemove"
            case .createNote: "createNote"
            case .updateNote: "updateNote"
            case .deleteNote: "deleteNote"
            case .createHighlight: "createHighlight"
            case .deleteHighlight: "deleteHighlight"
            case .relocateHighlights: "relocateHighlights"
            case .upsertVocab: "upsertVocab"
            case .updateVocab: "updateVocab"
            case .reviewVocab: "reviewVocab"
            case .deleteVocab: "deleteVocab"
            case .attachVocabContext: "attachVocabContext"
            }
        }
    }

    public let id: String
    public let action: Action
    public let createdAt: Int64
    public let retryCount: Int
    public let lastError: String?

    public var kind: String { action.kind }

    public init(
        id: String = UUID().uuidString,
        action: Action,
        createdAt: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        retryCount: Int = 0,
        lastError: String? = nil
    ) {
        self.id = id
        self.action = action
        self.createdAt = createdAt
        self.retryCount = retryCount
        self.lastError = lastError
    }

    public var annotationID: String? {
        switch action {
        case .createNote, .createHighlight: id
        case let .updateNote(id, _, _), let .deleteNote(id), let .deleteHighlight(id): id
        default: nil
        }
    }

    public var vocabID: String? {
        switch action {
        case let .upsertVocab(input): input.id ?? id
        case let .updateVocab(id, _), let .reviewVocab(id, _, _), let .deleteVocab(id): id
        case let .attachVocabContext(input): input.vocabId
        default: nil
        }
    }

    public var vocabContextID: String? {
        switch action {
        case let .attachVocabContext(input): input.id ?? id
        default: nil
        }
    }

    public var hasConflict: Bool {
        guard let lastError else { return false }
        return lastError.hasPrefix("HTTP 400 ") || lastError.hasPrefix("HTTP 404 ") ||
            lastError.hasPrefix("HTTP 409 ") || lastError.hasPrefix("HTTP 413 ")
    }
}

public enum SSEEvent: Sendable, Equatable {
    case ready
    case ping
    case entriesUpdated(Data)
    case subscriptionsUpdated(Data)
    case translationProgress(TranslationProgressEvent)
    case annotationsUpdated(entryId: String?)
    case readingQueueUpdated(entryId: String?)
    case vocabUpdated(vocabId: String?)
    case unknown(event: String, data: Data)
}
