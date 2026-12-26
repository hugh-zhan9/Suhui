import Foundation

public struct ServerSettings: Codable, Sendable, Equatable {
    public let appearance: String?
    public let rsshubCustomUrl: String?
    public let feedReadability: [String: Bool]?
}

public struct SubscriptionItem: Codable, Sendable, Equatable {
    public let id: String
    public let feedId: String?
    public let listId: String?
    public let inboxId: String?
    public let userId: String?
    public let view: Int
    public let isPrivate: Bool?
    public let hideFromTimeline: Bool?
    public let title: String?
    public let category: String?
    public let createdAt: String?
    public let type: String

    public init(
        id: String,
        feedId: String? = nil,
        listId: String? = nil,
        inboxId: String? = nil,
        userId: String? = nil,
        view: Int,
        isPrivate: Bool? = nil,
        hideFromTimeline: Bool? = nil,
        title: String? = nil,
        category: String? = nil,
        createdAt: String? = nil,
        type: String
    ) {
        self.id = id
        self.feedId = feedId
        self.listId = listId
        self.inboxId = inboxId
        self.userId = userId
        self.view = view
        self.isPrivate = isPrivate
        self.hideFromTimeline = hideFromTimeline
        self.title = title
        self.category = category
        self.createdAt = createdAt
        self.type = type
    }
}

public struct FeedItem: Codable, Sendable, Equatable {
    public let id: String
    public let title: String?
    public let url: String
    public let siteUrl: String?
    public let image: String?
    public let description: String?
    public let errorAt: String?
    public let errorMessage: String?

    public init(
        id: String,
        title: String? = nil,
        url: String,
        siteUrl: String? = nil,
        image: String? = nil,
        description: String? = nil,
        errorAt: String? = nil,
        errorMessage: String? = nil
    ) {
        self.id = id
        self.title = title
        self.url = url
        self.siteUrl = siteUrl
        self.image = image
        self.description = description
        self.errorAt = errorAt
        self.errorMessage = errorMessage
    }
}

public struct UnreadCountItem: Codable, Sendable, Equatable {
    public let id: String
    public let count: Int

    public init(id: String, count: Int) {
        self.id = id
        self.count = count
    }
}

public struct CollectionItem: Codable, Sendable, Equatable {
    public let entryId: String
    public let feedId: String?
    public let view: Int
    public let createdAt: String?

    public init(entryId: String, feedId: String? = nil, view: Int, createdAt: String? = nil) {
        self.entryId = entryId
        self.feedId = feedId
        self.view = view
        self.createdAt = createdAt
    }
}

public struct EntryMedia: Codable, Sendable, Equatable {
    public let url: String
    public let type: String
    public let width: Int?
    public let height: Int?
    public let previewImageUrl: String?

    public init(
        url: String,
        type: String,
        width: Int? = nil,
        height: Int? = nil,
        previewImageUrl: String? = nil
    ) {
        self.url = url
        self.type = type
        self.width = width
        self.height = height
        self.previewImageUrl = previewImageUrl
    }

    private enum CodingKeys: String, CodingKey {
        case url, type, width, height, previewImageUrl
    }

    private enum ServerKeys: String, CodingKey {
        case previewImageURL = "preview_image_url"
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let server = try decoder.container(keyedBy: ServerKeys.self)
        url = try values.decode(String.self, forKey: .url)
        type = try values.decode(String.self, forKey: .type)
        width = try values.decodeIfPresent(Int.self, forKey: .width)
        height = try values.decodeIfPresent(Int.self, forKey: .height)
        previewImageUrl = try server.decodeIfPresent(String.self, forKey: .previewImageURL)
            ?? values.decodeIfPresent(String.self, forKey: .previewImageUrl)
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        var server = encoder.container(keyedBy: ServerKeys.self)
        try values.encode(url, forKey: .url)
        try values.encode(type, forKey: .type)
        try values.encodeIfPresent(width, forKey: .width)
        try values.encodeIfPresent(height, forKey: .height)
        try server.encodeIfPresent(previewImageUrl, forKey: .previewImageURL)
    }
}

public struct EntrySummary: Codable, Sendable, Equatable {
    public let id: String
    public let feedId: String?
    public let title: String?
    public let url: String?
    public let description: String?
    public let author: String?
    public let publishedAt: Int64
    public let insertedAt: Int64
    public let read: Bool
    public let readUpdatedAt: Int64?
    public let hasReadability: Bool
    public let readabilityUpdatedAt: Int64?
    public let media: [EntryMedia]?
    public let starred: Bool
    public let hasCachedContent: Bool

    public init(
        id: String,
        feedId: String? = nil,
        title: String? = nil,
        url: String? = nil,
        description: String? = nil,
        author: String? = nil,
        publishedAt: Int64,
        insertedAt: Int64,
        read: Bool,
        readUpdatedAt: Int64? = nil,
        hasReadability: Bool = false,
        readabilityUpdatedAt: Int64? = nil,
        media: [EntryMedia]? = nil,
        starred: Bool = false,
        hasCachedContent: Bool = false
    ) {
        self.id = id
        self.feedId = feedId
        self.title = title
        self.url = url
        self.description = description
        self.author = author
        self.publishedAt = publishedAt
        self.insertedAt = insertedAt
        self.read = read
        self.readUpdatedAt = readUpdatedAt
        self.hasReadability = hasReadability
        self.readabilityUpdatedAt = readabilityUpdatedAt
        self.media = media
        self.starred = starred
        self.hasCachedContent = hasCachedContent
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        feedId = try values.decodeIfPresent(String.self, forKey: .feedId)
        title = try values.decodeIfPresent(String.self, forKey: .title)
        url = try values.decodeIfPresent(String.self, forKey: .url)
        description = try values.decodeIfPresent(String.self, forKey: .description)
        author = try values.decodeIfPresent(String.self, forKey: .author)
        publishedAt = try values.decode(Int64.self, forKey: .publishedAt)
        insertedAt = try values.decode(Int64.self, forKey: .insertedAt)
        read = try values.decode(Bool.self, forKey: .read)
        readUpdatedAt = try values.decodeIfPresent(Int64.self, forKey: .readUpdatedAt)
        hasReadability = try values.decodeIfPresent(Bool.self, forKey: .hasReadability) ?? false
        readabilityUpdatedAt = try values.decodeIfPresent(Int64.self, forKey: .readabilityUpdatedAt)
        media = try values.decodeIfPresent([EntryMedia].self, forKey: .media)
        starred = try values.decodeIfPresent(Bool.self, forKey: .starred) ?? false
        hasCachedContent = try values.decodeIfPresent(Bool.self, forKey: .hasCachedContent) ?? false
    }
}

public struct EntryDetail: Codable, Sendable, Equatable {
    public let id: String
    public let feedId: String?
    public let title: String?
    public let url: String?
    public let content: String?
    public let readabilityContent: String?
    public let readabilityUpdatedAt: Int64?
    public let description: String?
    public let author: String?
    public let authorUrl: String?
    public let publishedAt: Int64
    public let insertedAt: Int64
    public let read: Bool
    public let media: [EntryMedia]?

    public init(
        id: String,
        feedId: String? = nil,
        title: String? = nil,
        url: String? = nil,
        content: String? = nil,
        readabilityContent: String? = nil,
        readabilityUpdatedAt: Int64? = nil,
        description: String? = nil,
        author: String? = nil,
        authorUrl: String? = nil,
        publishedAt: Int64,
        insertedAt: Int64,
        read: Bool = false,
        media: [EntryMedia]? = nil
    ) {
        self.id = id
        self.feedId = feedId
        self.title = title
        self.url = url
        self.content = content
        self.readabilityContent = readabilityContent
        self.readabilityUpdatedAt = readabilityUpdatedAt
        self.description = description
        self.author = author
        self.authorUrl = authorUrl
        self.publishedAt = publishedAt
        self.insertedAt = insertedAt
        self.read = read
        self.media = media
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        feedId = try values.decodeIfPresent(String.self, forKey: .feedId)
        title = try values.decodeIfPresent(String.self, forKey: .title)
        url = try values.decodeIfPresent(String.self, forKey: .url)
        content = try values.decodeIfPresent(String.self, forKey: .content)
        readabilityContent = try values.decodeIfPresent(String.self, forKey: .readabilityContent)
        readabilityUpdatedAt = try values.decodeIfPresent(Int64.self, forKey: .readabilityUpdatedAt)
        description = try values.decodeIfPresent(String.self, forKey: .description)
        author = try values.decodeIfPresent(String.self, forKey: .author)
        authorUrl = try values.decodeIfPresent(String.self, forKey: .authorUrl)
        publishedAt = try values.decode(Int64.self, forKey: .publishedAt)
        insertedAt = try values.decode(Int64.self, forKey: .insertedAt)
        read = try values.decodeIfPresent(Bool.self, forKey: .read) ?? false
        media = try values.decodeIfPresent([EntryMedia].self, forKey: .media)
    }
}

public struct EntryListPage: Codable, Sendable, Equatable {
    public let limit: Int
    public let hasMore: Bool
    public let nextCursor: String?

    public init(limit: Int, hasMore: Bool, nextCursor: String? = nil) {
        self.limit = limit
        self.hasMore = hasMore
        self.nextCursor = nextCursor
    }
}

public struct BootstrapPayload: Codable, Sendable, Equatable {
    public let subscriptions: [SubscriptionItem]
    public let feeds: [FeedItem]
    public let unread: [UnreadCountItem]
    public let collections: [CollectionItem]
    public let capabilities: ServerCapabilities

    public init(
        subscriptions: [SubscriptionItem],
        feeds: [FeedItem],
        unread: [UnreadCountItem],
        collections: [CollectionItem],
        capabilities: ServerCapabilities
    ) {
        self.subscriptions = subscriptions
        self.feeds = feeds
        self.unread = unread
        self.collections = collections
        self.capabilities = capabilities
    }
}

public struct FeedPreviewResult: Codable, Sendable, Equatable {
    public let feed: FeedItem
    public let sourceOptions: SourceOptions?
    public let entries: [PreviewEntry]?
    public let subscription: SubscriptionItem?
    public let analytics: Analytics?

    public init(
        feed: FeedItem,
        sourceOptions: SourceOptions? = nil,
        entries: [PreviewEntry]? = nil,
        subscription: SubscriptionItem? = nil,
        analytics: Analytics? = nil
    ) {
        self.feed = feed
        self.sourceOptions = sourceOptions
        self.entries = entries
        self.subscription = subscription
        self.analytics = analytics
    }

    public struct SourceOptions: Codable, Sendable, Equatable {
        public let active: SourceOption?
        public let alternatives: [SourceOption]?
        public let staleLagDays: Double?

        public init(
            active: SourceOption? = nil,
            alternatives: [SourceOption]? = nil,
            staleLagDays: Double? = nil
        ) {
            self.active = active
            self.alternatives = alternatives
            self.staleLagDays = staleLagDays
        }
    }

    public struct SourceOption: Codable, Sendable, Equatable {
        public let url: String
        public let kind: String?
        public let itemCount: Int?
        public let newestPublishedAt: Int64?

        public init(url: String, kind: String? = nil, itemCount: Int? = nil, newestPublishedAt: Int64? = nil) {
            self.url = url
            self.kind = kind
            self.itemCount = itemCount
            self.newestPublishedAt = newestPublishedAt
        }
    }

    public struct PreviewEntry: Codable, Sendable, Equatable {
        public let id: String
        public let feedId: String?
        public let title: String?
        public let url: String?
        public let description: String?
        public let content: String?
        public let author: String?
        public let publishedAt: Int64?
        public let insertedAt: Int64?
        public let read: Bool?
        public let media: [EntryMedia]?

        public init(
            id: String,
            feedId: String? = nil,
            title: String? = nil,
            url: String? = nil,
            description: String? = nil,
            content: String? = nil,
            author: String? = nil,
            publishedAt: Int64? = nil,
            insertedAt: Int64? = nil,
            read: Bool? = nil,
            media: [EntryMedia]? = nil
        ) {
            self.id = id
            self.feedId = feedId
            self.title = title
            self.url = url
            self.description = description
            self.content = content
            self.author = author
            self.publishedAt = publishedAt
            self.insertedAt = insertedAt
            self.read = read
            self.media = media
        }
    }

    public struct Analytics: Codable, Sendable, Equatable {
        public let updatesPerWeek: Double?
        public let subscriptionCount: Int?
        public let latestEntryPublishedAt: Int64?
        public let view: Int?

        public init(
            updatesPerWeek: Double? = nil,
            subscriptionCount: Int? = nil,
            latestEntryPublishedAt: Int64? = nil,
            view: Int? = nil
        ) {
            self.updatesPerWeek = updatesPerWeek
            self.subscriptionCount = subscriptionCount
            self.latestEntryPublishedAt = latestEntryPublishedAt
            self.view = view
        }
    }
}

public struct CreateSubscriptionResult: Codable, Sendable, Equatable {
    public let feed: FeedItem
    public let subscription: SubscriptionItem
    public let entries: [FeedPreviewResult.PreviewEntry]

    public init(feed: FeedItem, subscription: SubscriptionItem, entries: [FeedPreviewResult.PreviewEntry]) {
        self.feed = feed
        self.subscription = subscription
        self.entries = entries
    }
}

public struct FeedRefreshResult: Codable, Sendable, Equatable {
    public let feed: FeedItem
    public let entriesCount: Int

    public init(feed: FeedItem, entriesCount: Int) {
        self.feed = feed
        self.entriesCount = entriesCount
    }
}

public struct FeedRefreshAllResult: Codable, Sendable, Equatable {
    public let total: Int
    public let successCount: Int
    public let failCount: Int
    public let results: [FeedResult]

    public init(total: Int, successCount: Int, failCount: Int, results: [FeedResult]) {
        self.total = total
        self.successCount = successCount
        self.failCount = failCount
        self.results = results
    }

    public struct FeedResult: Codable, Sendable, Equatable {
        public let feedId: String
        public let ok: Bool

        public init(feedId: String, ok: Bool) {
            self.feedId = feedId
            self.ok = ok
        }
    }
}

public struct FeedHistoryResult: Codable, Sendable, Equatable {
    public let added: Int
    public let hasMore: Bool
    public let status: String
    public let scannedPages: Int

    public init(added: Int, hasMore: Bool, status: String, scannedPages: Int) {
        self.added = added
        self.hasMore = hasMore
        self.status = status
        self.scannedPages = scannedPages
    }
}
