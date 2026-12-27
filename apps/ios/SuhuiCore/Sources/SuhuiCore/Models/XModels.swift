import Foundation

public enum XSourceKind: String, Codable, Sendable, Equatable, CaseIterable {
    case following
    case forYou = "for-you"
    case bookmarks
    case list
    case user
}

public enum ParsedXSource: Sendable, Equatable {
    case following(accountId: String? = nil)
    case forYou(accountId: String? = nil)
    case bookmarks(accountId: String? = nil)
    case list(listId: String, accountId: String? = nil)
    case user(handle: String)

    public var kind: XSourceKind {
        switch self {
        case .following: .following
        case .forYou: .forYou
        case .bookmarks: .bookmarks
        case .list: .list
        case .user: .user
        }
    }

    public var accountId: String? {
        switch self {
        case let .following(id), let .forYou(id), let .bookmarks(id), let .list(_, id): id
        case .user: nil
        }
    }

    public var url: String {
        unscopedURL + (accountId.map { "?account=\($0)" } ?? "")
    }

    public var unscopedURL: String {
        switch self {
        case .following: XSourceURL.timelineFollowing
        case .forYou: XSourceURL.timelineForYou
        case .bookmarks: XSourceURL.bookmarks
        case let .list(listId, _): "x://list/\(listId)"
        case let .user(handle): "x://user/\(handle)"
        }
    }

    public var isManualOnly: Bool {
        kind == .forYou
    }
}

public enum XSourceURLError: Error, Sendable, Equatable, LocalizedError {
    case invalidHandle(String)
    case invalidListId(String)
    case invalidAccountId(String)

    public var errorDescription: String? {
        switch self {
        case let .invalidHandle(raw): "Invalid X handle: \(raw)"
        case let .invalidAccountId(raw): "Invalid X account ID: \(raw)"
        case let .invalidListId(raw): "Invalid X list ID: \(raw)"
        }
    }
}

public enum XSourceURL {
    public static let scheme = "x://"
    public static let timelineFollowing = "x://timeline/following"
    public static let timelineForYou = "x://timeline/for-you"
    public static let bookmarks = "x://bookmarks"

    private static let webHosts: Set<String> = [
        "x.com",
        "www.x.com",
        "mobile.x.com",
        "twitter.com",
        "www.twitter.com",
        "mobile.twitter.com",
    ]

    private static let reservedPaths: Set<String> = [
        "home",
        "explore",
        "notifications",
        "messages",
        "settings",
        "search",
        "compose",
        "i",
        "intent",
        "hashtag",
        "login",
        "logout",
        "signup",
        "tos",
        "privacy",
        "about",
        "help",
        "download",
        "share",
    ]

    public static func normalizeHandle(_ raw: String) -> String? {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasPrefix("@") { cleaned.removeFirst() }
        cleaned = cleaned.lowercased()
        guard (1...15).contains(cleaned.count),
              cleaned.unicodeScalars.allSatisfy({ scalar in
                  let v = scalar.value
                  return (v >= 0x61 && v <= 0x7A) || (v >= 0x30 && v <= 0x39) || v == 0x5F
              }),
              !reservedPaths.contains(cleaned) else {
            return nil
        }
        return cleaned
    }

    public static func normalizeListId(_ raw: String) -> String? {
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...30).contains(cleaned.count),
              cleaned.unicodeScalars.allSatisfy({ $0.value >= 0x30 && $0.value <= 0x39 }) else {
            return nil
        }
        return cleaned
    }

    public static func normalizeAccountId(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              (1...64).contains(trimmed.utf8.count),
              trimmed.utf8.allSatisfy({ byte in
                  switch byte {
                  case 65...90, 97...122, 48...57, 95, 46, 45: true // A-Z, a-z, 0-9, _, ., -
                  default: false
                  }
              }) else { return nil }
        return trimmed.lowercased()
    }

    private static func validatedAccountId(_ raw: String?) throws -> String? {
        guard let raw else { return nil }
        guard let id = normalizeAccountId(raw) else { throw XSourceURLError.invalidAccountId(raw) }
        return id
    }

    public static func buildTimelineURL(forYou: Bool) -> String {
        forYou ? timelineForYou : timelineFollowing
    }

    public static func buildTimelineURL(forYou: Bool, accountId: String?) throws -> String {
        let id = try validatedAccountId(accountId)
        return (forYou ? ParsedXSource.forYou(accountId: id) : .following(accountId: id)).url
    }

    public static func buildBookmarksURL() -> String {
        bookmarks
    }

    public static func buildBookmarksURL(accountId: String?) throws -> String {
        try ParsedXSource.bookmarks(accountId: validatedAccountId(accountId)).url
    }

    public static func buildListURL(_ listId: String, accountId: String? = nil) throws -> String {
        guard let normalized = normalizeListId(listId) else {
            throw XSourceURLError.invalidListId(listId)
        }
        return try ParsedXSource.list(listId: normalized, accountId: validatedAccountId(accountId)).url
    }

    public static func buildUserURL(_ handle: String) throws -> String {
        guard let normalized = normalizeHandle(handle) else {
            throw XSourceURLError.invalidHandle(handle)
        }
        return "x://user/\(normalized)"
    }

    public static func parse(_ url: String?) -> ParsedXSource? {
        guard let raw = url?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.count > scheme.count,
              raw.prefix(scheme.count).lowercased() == scheme else {
            return nil
        }
        let rest = raw.dropFirst(scheme.count)
        let parts = rest.split(separator: "?", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count <= 2 else { return nil }
        var path = parts[0]
        while path.hasSuffix("/") { path.removeLast() }
        let segments = path.split(separator: "/").map(String.init)
        guard let head = segments.first?.lowercased() else { return nil }

        var accountId: String?
        if parts.count == 2 {
            let parameters = parts[1].split(separator: "&", omittingEmptySubsequences: false)
            guard head != "user", parameters.count == 1, parameters[0].hasPrefix("account="),
                  let id = normalizeAccountId(String(parameters[0].dropFirst("account=".count))) else {
                return nil
            }
            accountId = id
        }

        switch (head, segments.count) {
        case ("timeline", 2):
            switch segments[1].lowercased() {
            case "following": return .following(accountId: accountId)
            case "for-you": return .forYou(accountId: accountId)
            default: return nil
            }
        case ("bookmarks", 1):
            return .bookmarks(accountId: accountId)
        case ("list", 2):
            guard let listId = normalizeListId(segments[1]) else { return nil }
            return .list(listId: listId, accountId: accountId)
        case ("user", 2):
            guard let handle = normalizeHandle(segments[1]) else { return nil }
            return .user(handle: handle)
        default:
            return nil
        }
    }

    public static func isXSourceURL(_ url: String?) -> Bool {
        parse(url) != nil
    }

    public static func normalizeInput(_ input: String) -> ParsedXSource? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if let direct = parse(trimmed) {
            return direct
        }

        if trimmed.hasPrefix("@") {
            guard let handle = normalizeHandle(trimmed) else { return nil }
            return .user(handle: handle)
        }

        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host?.lowercased(),
              webHosts.contains(host) else {
            return nil
        }

        let segments = components.path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard let first = segments.first else { return nil }

        if first.lowercased() == "i" {
            let sub = segments.count >= 2 ? segments[1].lowercased() : nil
            if sub == "lists", segments.count == 3, let listId = normalizeListId(segments[2]) {
                return .list(listId: listId)
            }
            if sub == "bookmarks", segments.count == 2 {
                return .bookmarks()
            }
            return nil
        }

        if segments.count == 1, let handle = normalizeHandle(first) {
            return .user(handle: handle)
        }

        return nil
    }

    public static func isManualOnly(_ url: String?) -> Bool {
        parse(url)?.isManualOnly ?? false
    }

    public static func isManualOnly(_ source: ParsedXSource?) -> Bool {
        source?.isManualOnly ?? false
    }
}

public enum XAccountConnectionState: String, Codable, Sendable, Equatable {
    case disconnected
    case connected
    case expired
    case verificationRequired = "verification_required"
    case rateLimited = "rate_limited"
}

public struct XAccountStatus: Codable, Sendable, Equatable {
    public let accountId: String?
    public let isPrimary: Bool
    public let userId: String?
    public let connected: Bool
    public let state: XAccountConnectionState
    public let userHandle: String?
    public let userName: String?
    public let userAvatar: String?
    public let updatedAt: Int64?
    public let lastError: String?
    public let retryAfter: Int64?

    public init(
        connected: Bool,
        state: XAccountConnectionState,
        accountId: String? = nil,
        isPrimary: Bool = false,
        userId: String? = nil,
        userHandle: String? = nil,
        userName: String? = nil,
        userAvatar: String? = nil,
        updatedAt: Int64? = nil,
        lastError: String? = nil,
        retryAfter: Int64? = nil
    ) {
        self.accountId = accountId
        self.isPrimary = isPrimary
        self.userId = userId
        self.connected = connected
        self.state = state
        self.userHandle = userHandle
        self.userName = userName
        self.userAvatar = userAvatar
        self.updatedAt = updatedAt
        self.lastError = lastError
        self.retryAfter = retryAfter
    }

    private enum CodingKeys: String, CodingKey {
        case accountId, isPrimary, userId
        case connected, state, userHandle, userName, userAvatar, updatedAt, lastError, retryAfter
    }

    private enum FallbackKeys: String, CodingKey {
        case status, rateLimitResetAt
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let fallback = try decoder.container(keyedBy: FallbackKeys.self)
        accountId = try values.decodeIfPresent(String.self, forKey: .accountId)
        isPrimary = try values.decodeIfPresent(Bool.self, forKey: .isPrimary) ?? false
        userId = try values.decodeIfPresent(String.self, forKey: .userId)
        connected = try values.decode(Bool.self, forKey: .connected)
        if let decodedState = try values.decodeIfPresent(XAccountConnectionState.self, forKey: .state) {
            state = decodedState
        } else {
            state = try fallback.decode(XAccountConnectionState.self, forKey: .status)
        }
        userHandle = try values.decodeIfPresent(String.self, forKey: .userHandle)
        userName = try values.decodeIfPresent(String.self, forKey: .userName)
        userAvatar = try values.decodeIfPresent(String.self, forKey: .userAvatar)
        updatedAt = try values.decodeIfPresent(Int64.self, forKey: .updatedAt)
        lastError = try values.decodeIfPresent(String.self, forKey: .lastError)
        retryAfter = try values.decodeIfPresent(Int64.self, forKey: .retryAfter)
            ?? fallback.decodeIfPresent(Int64.self, forKey: .rateLimitResetAt)
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encodeIfPresent(accountId, forKey: .accountId)
        try values.encode(isPrimary, forKey: .isPrimary)
        try values.encodeIfPresent(userId, forKey: .userId)
        try values.encode(connected, forKey: .connected)
        try values.encode(state, forKey: .state)
        try values.encode(userHandle, forKey: .userHandle)
        try values.encode(userName, forKey: .userName)
        try values.encode(userAvatar, forKey: .userAvatar)
        try values.encode(updatedAt, forKey: .updatedAt)
        try values.encode(lastError, forKey: .lastError)
        try values.encode(retryAfter, forKey: .retryAfter)
    }
}

public struct XAccountItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String { accountId }
    public let accountId: String
    public let isPrimary: Bool
    public let connected: Bool
    public let state: XAccountConnectionState
    public let userId: String?
    public let userHandle: String?
    public let userName: String?
    public let userAvatar: String?
    public let updatedAt: Int64?
    public let lastError: String?
    public let retryAfter: Int64?

    public var displayHandle: String {
        if let userHandle, !userHandle.isEmpty { return "@\(userHandle)" }
        return userName ?? accountId
    }

    public var asAccountStatus: XAccountStatus {
        XAccountStatus(
            connected: connected, state: state, accountId: accountId, isPrimary: isPrimary,
            userId: userId, userHandle: userHandle, userName: userName, userAvatar: userAvatar,
            updatedAt: updatedAt, lastError: lastError, retryAfter: retryAfter
        )
    }

    public init(accountId: String, isPrimary: Bool, status: XAccountStatus) {
        self.accountId = accountId
        self.isPrimary = isPrimary
        connected = status.connected
        state = status.state
        userId = status.userId
        userHandle = status.userHandle
        userName = status.userName
        userAvatar = status.userAvatar
        updatedAt = status.updatedAt
        lastError = status.lastError
        retryAfter = status.retryAfter
    }

    public init(from decoder: Decoder) throws {
        let status = try XAccountStatus(from: decoder)
        guard let accountId = status.accountId else {
            throw DecodingError.keyNotFound(CodingKeys.accountId, .init(
                codingPath: decoder.codingPath, debugDescription: "Missing X accountId"
            ))
        }
        self.init(accountId: accountId, isPrimary: status.isPrimary, status: status)
    }
}

public struct XAccountsListResponse: Codable, Sendable, Equatable {
    public let accounts: [XAccountItem]
    public let primaryAccountId: String?
}

public struct XSessionInput: Codable, Sendable, Equatable {
    public let authToken: String
    public let ct0: String
    public let accountId: String?
    public let userId: String?
    public let setPrimary: Bool?
    public let userHandle: String?
    public let userName: String?
    public let userAvatar: String?

    public init(
        authToken: String,
        ct0: String,
        accountId: String? = nil,
        userId: String? = nil,
        userHandle: String? = nil,
        userName: String? = nil,
        userAvatar: String? = nil,
        setPrimary: Bool? = nil
    ) {
        self.authToken = authToken
        self.ct0 = ct0
        self.accountId = accountId
        self.userId = userId
        self.setPrimary = setPrimary
        self.userHandle = userHandle
        self.userName = userName
        self.userAvatar = userAvatar
    }
}

public struct XListSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let description: String?
    public let memberCount: Int
    public let subscriberCount: Int
    public let isPrivate: Bool
    public let ownerHandle: String?
    public let ownerName: String?
    public let sourceUrl: String

    public init(
        id: String,
        name: String,
        description: String? = nil,
        memberCount: Int = 0,
        subscriberCount: Int = 0,
        isPrivate: Bool = false,
        ownerHandle: String? = nil,
        ownerName: String? = nil,
        sourceUrl: String
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.memberCount = memberCount
        self.subscriberCount = subscriberCount
        self.isPrivate = isPrivate
        self.ownerHandle = ownerHandle
        self.ownerName = ownerName
        self.sourceUrl = sourceUrl
    }
}

public struct XReplyMediaItem: Codable, Sendable, Equatable {
    public let url: String
    public let type: String
    public let previewImageUrl: String?
    public let width: Int?
    public let height: Int?

    public init(
        url: String,
        type: String,
        previewImageUrl: String? = nil,
        width: Int? = nil,
        height: Int? = nil
    ) {
        self.url = url
        self.type = type
        self.previewImageUrl = previewImageUrl
        self.width = width
        self.height = height
    }

    private enum CodingKeys: String, CodingKey {
        case url, type, previewImageUrl, width, height
    }

    private enum WireKeys: String, CodingKey {
        case previewImageURL = "preview_image_url"
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let wire = try decoder.container(keyedBy: WireKeys.self)
        url = try values.decode(String.self, forKey: .url)
        type = try values.decode(String.self, forKey: .type)
        previewImageUrl = try wire.decodeIfPresent(String.self, forKey: .previewImageURL)
            ?? values.decodeIfPresent(String.self, forKey: .previewImageUrl)
        width = try values.decodeIfPresent(Int.self, forKey: .width)
        height = try values.decodeIfPresent(Int.self, forKey: .height)
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        var wire = encoder.container(keyedBy: WireKeys.self)
        try values.encode(url, forKey: .url)
        try values.encode(type, forKey: .type)
        try wire.encodeIfPresent(previewImageUrl, forKey: .previewImageURL)
        try values.encodeIfPresent(width, forKey: .width)
        try values.encodeIfPresent(height, forKey: .height)
    }
}

public struct XReplyItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let entryId: String
    public let parentId: String?
    public let authorName: String
    public let authorHandle: String
    public let authorAvatar: String?
    public let contentHtml: String
    public let media: [XReplyMediaItem]
    public let publishedAt: Int64
    public let likeCount: Int
    public let replyCount: Int
    public let fetchedAt: Int64

    public init(
        id: String,
        entryId: String,
        parentId: String? = nil,
        authorName: String,
        authorHandle: String,
        authorAvatar: String? = nil,
        contentHtml: String,
        media: [XReplyMediaItem] = [],
        publishedAt: Int64,
        likeCount: Int = 0,
        replyCount: Int = 0,
        fetchedAt: Int64
    ) {
        self.id = id
        self.entryId = entryId
        self.parentId = parentId
        self.authorName = authorName
        self.authorHandle = authorHandle
        self.authorAvatar = authorAvatar
        self.contentHtml = contentHtml
        self.media = media
        self.publishedAt = publishedAt
        self.likeCount = likeCount
        self.replyCount = replyCount
        self.fetchedAt = fetchedAt
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        entryId = try values.decode(String.self, forKey: .entryId)
        parentId = try values.decodeIfPresent(String.self, forKey: .parentId)
        authorName = try values.decode(String.self, forKey: .authorName)
        authorHandle = try values.decode(String.self, forKey: .authorHandle)
        authorAvatar = try values.decodeIfPresent(String.self, forKey: .authorAvatar)
        contentHtml = try values.decode(String.self, forKey: .contentHtml)
        media = try values.decodeIfPresent([XReplyMediaItem].self, forKey: .media) ?? []
        publishedAt = try values.decode(Int64.self, forKey: .publishedAt)
        likeCount = try values.decodeIfPresent(Int.self, forKey: .likeCount) ?? 0
        replyCount = try values.decodeIfPresent(Int.self, forKey: .replyCount) ?? 0
        fetchedAt = try values.decode(Int64.self, forKey: .fetchedAt)
    }
}

public struct XBlockUserInput: Codable, Sendable, Equatable {
    public let accountId: String?
    public let userId: String?
    public let screenName: String?

    public init(
        accountId: String? = nil,
        userId: String? = nil,
        screenName: String? = nil
    ) {
        self.accountId = accountId
        self.userId = userId
        self.screenName = screenName
    }
}

public struct XBlockResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let userId: String
    public let screenName: String
    public let name: String
    public let removedEntryIds: [String]
    public let preservedEntryCount: Int

    public init(
        ok: Bool = true,
        userId: String,
        screenName: String,
        name: String,
        removedEntryIds: [String] = [],
        preservedEntryCount: Int = 0
    ) {
        self.ok = ok
        self.userId = userId
        self.screenName = screenName
        self.name = name
        self.removedEntryIds = removedEntryIds
        self.preservedEntryCount = preservedEntryCount
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        ok = try values.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        userId = try values.decodeIfPresent(String.self, forKey: .userId) ?? ""
        screenName = try values.decode(String.self, forKey: .screenName)
        name = try values.decodeIfPresent(String.self, forKey: .name) ?? screenName
        removedEntryIds = try values.decodeIfPresent([String].self, forKey: .removedEntryIds) ?? []
        preservedEntryCount = try values.decodeIfPresent(Int.self, forKey: .preservedEntryCount) ?? 0
    }
}
