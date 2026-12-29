import Foundation

public enum SuhuiAPIError: Error, Sendable, Equatable {
    case invalidURL
    case unauthorized
    case forbidden(String)
    case httpError(statusCode: Int, code: String?, message: String?)
    case decodingError(String)
    case networkError(String, code: URLError.Code? = nil)
}

public struct EndpointProbeResult: Sendable, Equatable {
    public let url: URL
    public let capabilities: ServerCapabilities
}

public struct SuhuiAPIClient: Sendable {
    private let baseURL: URL
    private let tokenProvider: @Sendable () -> String?
    private let session: URLSession
    private let onUnauthorized: (@Sendable () -> Void)?

    public init(
        baseURL: URL,
        tokenProvider: @escaping @Sendable () -> String?,
        session: URLSession = .shared,
        onUnauthorized: (@Sendable () -> Void)? = nil
    ) {
        self.baseURL = baseURL
        self.tokenProvider = tokenProvider
        self.session = session
        self.onUnauthorized = onUnauthorized
    }

    public func health() async throws -> Bool {
        let response: Acknowledgment = try await request("GET", "/health", timeoutInterval: 8)
        return response.ok
    }

    public func authStatus() async throws -> AuthStatus {
        try await data("GET", "/api/auth/status", timeoutInterval: 8)
    }

    public func login(password: String, deviceName: String? = nil) async throws -> LoginResponse {
        try await data("POST", "/api/auth/login", body: ["password": password, "deviceName": deviceName])
    }

    public func claimPairingCode(code: String, deviceName: String? = nil) async throws -> PairingClaimResponse {
        let client = SuhuiAPIClient(baseURL: baseURL, tokenProvider: { nil }, session: session)
        return try await client.data("POST", "/api/auth/pair/claim", body: ["code": code, "deviceName": deviceName])
    }

    @discardableResult
    public func logout() async throws -> Bool {
        let response: LogoutResponse = try await request("POST", "/api/auth/logout")
        return response.revoked
    }

    public func sseTicket() async throws -> SseTicket {
        try await data("POST", "/api/auth/sse-ticket")
    }

    public func capabilities(timeout: TimeInterval = 8) async throws -> ServerCapabilities {
        try await data("GET", "/api/capabilities", timeoutInterval: timeout)
    }

    public static func resolveReachableEndpoint(
        candidates: [URL], token: String?, expectedServerId: String?,
        timeout: TimeInterval = 6.0, session: URLSession? = nil,
        bonjourDelay: Duration = .milliseconds(350),
        discoverLocalURLs: (@Sendable () -> AsyncStream<[URL]>)? = nil
    ) async -> EndpointProbeResult? {
        let urls = ServerEndpointURL.deduplicate(candidates)
        guard !urls.isEmpty || discoverLocalURLs != nil else { return nil }

        let probeSession: URLSession
        if let session {
            probeSession = session
        } else {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = timeout
            configuration.timeoutIntervalForResource = timeout + 1
            configuration.waitsForConnectivity = false
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            probeSession = URLSession(configuration: configuration)
        }
        defer { if session == nil { probeSession.finishTasksAndInvalidate() } }

        return await withTaskGroup(of: EndpointProbeResult?.self) { group in
            for url in urls {
                group.addTask {
                    let client = SuhuiAPIClient(baseURL: url, tokenProvider: { token }, session: probeSession)
                    guard let capabilities = try? await client.capabilities(timeout: timeout),
                          expectedServerId == nil || capabilities.serverId == expectedServerId else { return nil }
                    return EndpointProbeResult(url: url, capabilities: capabilities)
                }
            }
            if let discoverLocalURLs {
                group.addTask {
                    if !urls.isEmpty {
                        do { try await Task.sleep(for: bonjourDelay) } catch { return nil }
                    }
                    guard !Task.isCancelled else { return nil }
                    return await Self.probeDiscoveredEndpoints(
                        excluding: Set(urls), token: token, expectedServerId: expectedServerId,
                        timeout: timeout, session: probeSession, discoverLocalURLs: discoverLocalURLs
                    )
                }
            }
            for await result in group {
                if let result {
                    group.cancelAll()
                    return result
                }
            }
            return nil
        }
    }

    private enum DiscoveryOutcome: Sendable {
        case found(EndpointProbeResult)
        case timedOut
    }

    private static func probeDiscoveredEndpoints(
        excluding existingURLs: Set<URL>, token: String?, expectedServerId: String?,
        timeout: TimeInterval, session: URLSession,
        discoverLocalURLs: @escaping @Sendable () -> AsyncStream<[URL]>
    ) async -> EndpointProbeResult? {
        let discoveredResults = AsyncStream<EndpointProbeResult> { continuation in
            let feeder = Task {
                var seen = existingURLs
                var tasks: [Task<Void, Never>] = []
                defer {
                    tasks.forEach { $0.cancel() }
                    continuation.finish()
                }
                for await batch in discoverLocalURLs() {
                    guard !Task.isCancelled else { break }
                    for candidate in ServerEndpointURL.deduplicate(batch) where seen.insert(candidate).inserted {
                        tasks.append(Task {
                            let client = SuhuiAPIClient(baseURL: candidate, tokenProvider: { token }, session: session)
                            guard let caps = try? await client.capabilities(timeout: timeout),
                                  expectedServerId == nil || caps.serverId == expectedServerId else { return }
                            continuation.yield(EndpointProbeResult(url: candidate, capabilities: caps))
                        })
                    }
                }
                if !Task.isCancelled {
                    for task in tasks { await task.value }
                }
            }
            continuation.onTermination = { _ in feeder.cancel() }
        }

        let discoveryTimeout = min(timeout, 4.0)
        return await withTaskGroup(of: DiscoveryOutcome?.self) { group in
            group.addTask {
                for await hit in discoveredResults { return .found(hit) }
                return nil
            }
            group.addTask {
                do { try await Task.sleep(for: .seconds(discoveryTimeout)) } catch { return nil }
                return .timedOut
            }
            for await outcome in group {
                switch outcome {
                case let .found(hit)?:
                    group.cancelAll()
                    return hit
                case .timedOut?:
                    group.cancelAll()
                    return nil
                case nil:
                    continue
                }
            }
            return nil
        }
    }

    public func getSettings() async throws -> ServerSettings {
        try await data("GET", "/api/settings")
    }

    public func updateFeedReadability(feedId: String, enabled: Bool) async throws -> ServerSettings {
        try await data("PATCH", "/api/settings", body: ["feedReadability": [feedId: enabled]])
    }

    public func resetFeedReadability() async throws -> ServerSettings {
        try await data("PATCH", "/api/settings", body: ["feedReadability": NSNull()])
    }

    public func bootstrap() async throws -> BootstrapPayload {
        try await data("GET", "/api/bootstrap")
    }

    public func listEntries(
        feedId: String? = nil, view: Int? = nil, isCollection: Bool? = nil,
        read: Bool? = nil, limit: Int? = nil, cursor: String? = nil
    ) async throws -> (items: [EntrySummary], page: EntryListPage) {
        let response: EntriesResponse = try await request("GET", "/api/entries", query: [
            ("feedId", feedId), ("view", view.map(String.init)), ("isCollection", isCollection.map(String.init)),
            ("read", read.map(String.init)), ("limit", limit.map(String.init)), ("cursor", cursor),
        ])
        return (response.data, response.page)
    }

    public func getEntry(id: String) async throws -> EntryDetail? {
        try await data("GET", "/api/entries/\(pathSegment(id))")
    }

    public func ensureReadability(entryId: String) async throws -> String? {
        let response: ReadabilityResponse = try await data(
            "POST", "/api/entries/\(pathSegment(entryId))/readability", timeoutInterval: 60
        )
        return response.content
    }

    public func updateReadStatus(entryIds: [String], read: Bool) async throws {
        let _: Acknowledgment = try await request("POST", "/api/entries/read", body: ["entryIds": entryIds, "read": read])
    }

    public func updateEntryStar(entryId: String, starred: Bool, view: Int) async throws {
        let _: Acknowledgment = try await request("POST", "/api/entries/star", body: [
            "entryId": entryId, "starred": starred, "view": view,
        ])
    }

    public func previewFeed(url: String, allowPublicRsshub: Bool? = nil) async throws -> FeedPreviewResult {
        try await data(
            "POST", "/api/feeds/preview", body: ["url": url, "allowPublicRsshub": allowPublicRsshub], timeoutInterval: 60
        )
    }

    @discardableResult
    public func createSubscription(
        url: String, view: Int, category: String? = nil, title: String? = nil
    ) async throws -> CreateSubscriptionResult {
        try await data("POST", "/api/subscriptions", body: [
            "url": url, "view": view, "category": category, "title": title,
        ], timeoutInterval: 60)
    }

    /// Pass .some(nil) to clear a field. An omitted argument leaves it as-is.
    @discardableResult
    public func updateSubscription(
        id: String, title: String?? = nil, category: String?? = nil, view: Int? = nil
    ) async throws -> SubscriptionItem? {
        try await data("PATCH", "/api/subscriptions/\(pathSegment(id))", body: [
            "title": title.map { ($0 as Any?) ?? NSNull() },
            "category": category.map { ($0 as Any?) ?? NSNull() },
            "view": view,
        ])
    }

    public func deleteSubscription(id: String) async throws {
        let _: Acknowledgment = try await request("DELETE", "/api/subscriptions/\(pathSegment(id))")
    }

    @discardableResult
    public func refreshFeed(feedId: String) async throws -> FeedRefreshResult {
        try await data("POST", "/api/feeds/\(pathSegment(feedId))/refresh", timeoutInterval: 60)
    }

    @discardableResult
    public func refreshAllFeeds() async throws -> FeedRefreshAllResult {
        try await data("POST", "/api/feeds/refresh-all", timeoutInterval: 120)
    }

    @discardableResult
    public func loadFeedHistory(feedId: String) async throws -> FeedHistoryResult {
        try await data("POST", "/api/feeds/\(pathSegment(feedId))/history", timeoutInterval: 60)
    }

    public func search(
        query: String, scope: SearchScope = .all, feedId: String? = nil, limit: Int? = nil, cursor: String? = nil
    ) async throws -> SearchEntriesPage {
        try await data("GET", "/api/search", query: [
            ("q", query), ("scope", scope.rawValue), ("feedId", feedId), ("limit", limit.map(String.init)), ("cursor", cursor),
        ])
    }

    public func listAnnotations(entryId: String) async throws -> EntryAnnotations {
        try await data("GET", "/api/entries/\(pathSegment(entryId))/annotations")
    }

    public func listAnnotationLibrary(
        kind: AnnotationKind? = nil, limit: Int? = nil, cursor: AnnotationLibraryCursor? = nil
    ) async throws -> AnnotationLibraryPage {
        let encoded = try cursor.map {
            try JSONEncoder().encode($0).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
        return try await data("GET", "/api/annotations", query: [
            ("kind", kind?.rawValue), ("limit", limit.map(String.init)), ("cursor", encoded),
        ])
    }

    @discardableResult
    public func createNote(entryId: String, content: String, id: String? = nil) async throws -> EntryNote {
        try await data("POST", "/api/notes", body: ["entryId": entryId, "content": content, "id": id])
    }

    @discardableResult
    public func updateNote(id: String, content: String, expectedUpdatedAt: Int64) async throws -> EntryNote {
        try await data("PATCH", "/api/notes/\(pathSegment(id))", body: [
            "content": content, "expectedUpdatedAt": expectedUpdatedAt,
        ])
    }

    public func deleteNote(id: String) async throws {
        let _: Acknowledgment = try await request("DELETE", "/api/notes/\(pathSegment(id))")
    }

    @discardableResult
    public func createHighlight(
        entryId: String, source: String, quote: String, prefix: String? = nil, suffix: String? = nil,
        startOffset: Int? = nil, endOffset: Int? = nil, id: String? = nil
    ) async throws -> EntryHighlight {
        try await data("POST", "/api/highlights", body: [
            "entryId": entryId, "source": source, "quote": quote, "prefix": prefix,
            "suffix": suffix, "startOffset": startOffset, "endOffset": endOffset, "id": id,
        ])
    }

    public func deleteHighlight(id: String) async throws {
        let _: Acknowledgment = try await request("DELETE", "/api/highlights/\(pathSegment(id))")
    }

    @discardableResult
    public func relocateHighlights(entryId: String) async throws -> [EntryHighlight] {
        try await data("POST", "/api/entries/\(pathSegment(entryId))/highlights/relocate")
    }

    public func listReadingQueue(status: ReadingQueueStatus = .pending, limit: Int? = nil) async throws -> [ReadingQueueItem] {
        try await data("GET", "/api/reading-queue", query: [("status", status.rawValue), ("limit", limit.map(String.init))])
    }

    public func readingQueueStats() async throws -> ReadingQueueStats {
        try await data("GET", "/api/reading-queue/stats")
    }

    @discardableResult
    public func addToReadingQueue(entryId: String) async throws -> ReadingQueueItem {
        try await data("PUT", "/api/reading-queue/\(pathSegment(entryId))")
    }

    @discardableResult
    public func completeReadingQueue(entryId: String) async throws -> ReadingQueueItem {
        try await data("POST", "/api/reading-queue/\(pathSegment(entryId))/complete")
    }

    public func removeFromReadingQueue(entryId: String) async throws {
        let _: Acknowledgment = try await request("DELETE", "/api/reading-queue/\(pathSegment(entryId))")
    }

    public func getTranslationConfig() async throws -> TranslationProviderConfigView {
        try await data("GET", "/api/translation/config")
    }

    @discardableResult
    public func setTranslationConfig(_ config: TranslationProviderConfigInput) async throws -> TranslationProviderConfigView {
        let encoded = try JSONEncoder().encode(config)
        let response: Envelope<TranslationProviderConfigView> = try await request(
            "PUT", "/api/translation/config", encodedBody: encoded
        )
        return response.data
    }

    public func testTranslationConfig() async throws -> String {
        let response: TranslationResponse = try await data("POST", "/api/translation/test", timeoutInterval: 60)
        return response.translatedText
    }

    public func translateSelection(
        text: String,
        language: TranslationLanguage,
        entryId: String? = nil,
        articleTitle: String? = nil,
        feedId: String? = nil,
        category: String? = nil
    ) async throws -> String {
        let response: TranslationResponse = try await data(
            "POST", "/api/translation/selection", body: [
                "text": text,
                "language": language.rawValue,
                "entryId": entryId,
                "articleTitle": articleTitle,
                "feedId": feedId,
                "category": category,
            ],
            timeoutInterval: 60
        )
        return response.translatedText
    }

    public func getTranslationGlossary() async throws -> TranslationGlossaryState {
        try await data("GET", "/api/translation/glossary")
    }

    @discardableResult
    public func upsertTranslationGlossary(_ input: TranslationGlossaryInput) async throws -> TranslationGlossaryState {
        let encoded = try JSONEncoder().encode(input)
        let response: Envelope<TranslationGlossaryState> = try await request(
            "PUT", "/api/translation/glossary", encodedBody: encoded
        )
        return response.data
    }

    @discardableResult
    public func deleteTranslationGlossary(id: String) async throws -> TranslationGlossaryState {
        try await data("DELETE", "/api/translation/glossary/\(pathSegment(id))")
    }

    @discardableResult
    public func resetBuiltInTranslationGlossary() async throws -> TranslationGlossaryState {
        try await data("POST", "/api/translation/glossary/reset-presets")
    }

    public func getPersistedTranslation(
        entryId: String, language: TranslationLanguage, target: TranslationTarget = .content
    ) async throws -> PersistedEntryTranslation? {
        try await data("GET", "/api/entries/\(pathSegment(entryId))/translation", query: [
            ("lang", language.rawValue), ("target", target.rawValue),
        ])
    }

    @discardableResult
    public func generateTranslation(
        entryId: String, language: TranslationLanguage, withContent: Bool? = nil,
        target: TranslationTarget = .content, force: Bool? = nil, requestId: String? = nil
    ) async throws -> GeneratedEntryTranslation {
        try await data("POST", "/api/entries/\(pathSegment(entryId))/translation", body: [
            "language": language.rawValue, "withContent": withContent, "target": target.rawValue,
            "force": force, "requestId": requestId,
        ], timeoutInterval: 120)
    }

    @discardableResult
    public func retranslateEntryMatches(
        entryId: String,
        input: RetranslateEntryMatchesInput
    ) async throws -> RetranslateEntryMatchesResult {
        let encoded = try JSONEncoder().encode(input)
        let response: Envelope<RetranslateEntryMatchesResult> = try await request(
            "POST", "/api/entries/\(pathSegment(entryId))/translation/retranslate-matches",
            encodedBody: encoded, timeoutInterval: 120
        )
        return response.data
    }

    public func syncDelta(
        since: Int64? = nil, entryLimit: Int? = nil, entryCursor: String? = nil
    ) async throws -> RemoteSyncDelta {
        try await data("GET", "/api/sync/delta", query: [
            ("since", since.map(String.init)), ("entryLimit", entryLimit.map(String.init)), ("entryCursor", entryCursor),
        ])
    }

    public func syncReadStates(entryIds: [String]) async throws -> [String: RemoteReadState] {
        let response: ReadStatesResponse = try await data("POST", "/api/sync/read-states", body: ["entryIds": entryIds])
        return response.states
    }

    public func syncBatchContent(
        entryIds: [String], translationLanguage: TranslationLanguage? = nil
    ) async throws -> [RemoteBatchContentItem] {
        let response: BatchContentResponse = try await data("POST", "/api/sync/batch-content", body: [
            "entryIds": entryIds, "translationLanguage": translationLanguage?.rawValue,
        ], timeoutInterval: 60)
        return response.items
    }

    // MARK: - Vocabulary API

    public func listVocab(
        lang: String? = nil,
        status: VocabStatus? = nil,
        sourceType: VocabSourceFilter? = nil,
        query: String? = nil,
        limit: Int? = nil,
        offset: Int? = nil,
        includeDeleted: Bool? = nil
    ) async throws -> VocabListResult {
        try await data("GET", "/api/vocab", query: [
            ("lang", lang),
            ("status", status?.rawValue),
            ("sourceType", sourceType?.rawValue),
            ("query", query),
            ("limit", limit.map(String.init)),
            ("offset", offset.map(String.init)),
            ("includeDeleted", includeDeleted.map(String.init)),
        ])
    }

    @discardableResult
    public func upsertVocab(_ input: VocabUpsertInput) async throws -> VocabItem {
        let encoded = try JSONEncoder().encode(input)
        let response: Envelope<VocabItemOrWrapped> = try await request("POST", "/api/vocab", encodedBody: encoded)
        return response.data.item
    }

    @discardableResult
    public func updateVocab(id: String, patch: VocabUpdateInput) async throws -> VocabItem {
        let encoded = try JSONEncoder().encode(patch)
        let response: Envelope<VocabItem> = try await request(
            "PATCH", "/api/vocab/\(pathSegment(id))", encodedBody: encoded
        )
        return response.data
    }

    public func deleteVocab(id: String) async throws {
        let _: Acknowledgment = try await request("DELETE", "/api/vocab/\(pathSegment(id))")
    }

    @discardableResult
    public func attachVocabContext(
        vocabId: String,
        input: VocabContextAttachInput
    ) async throws -> VocabContext {
        let encoded = try JSONEncoder().encode(input)
        let response: Envelope<VocabContext> = try await request(
            "POST", "/api/vocab/\(pathSegment(vocabId))/contexts", encodedBody: encoded
        )
        return response.data
    }

    @discardableResult
    public func reviewVocab(
        id: String,
        rating: VocabReviewRating,
        reviewedAt: Int64? = nil
    ) async throws -> VocabItem {
        let wrapped: VocabItemOrWrapped = try await data("POST", "/api/vocab/\(pathSegment(id))/review", body: [
            "rating": rating.rawValue,
            "now": reviewedAt,
        ])
        return wrapped.item
    }

    public func explainVocabInContext(_ input: AiContextExplanationInput) async throws -> AiContextExplanation {
        let encoded = try JSONEncoder().encode(input)
        let response: Envelope<AiContextExplanation> = try await request(
            "POST", "/api/vocab/ai-explain", encodedBody: encoded, timeoutInterval: 120
        )
        return response.data
    }

    // MARK: - X Client API

    public func getXStatus(accountId: String? = nil) async throws -> XAccountStatus {
        try await data("GET", "/api/x/status", query: [("accountId", accountId)])
    }

    public func listXAccounts() async throws -> XAccountsListResponse {
        try await data("GET", "/api/x/accounts")
    }

    public func setPrimaryXAccount(accountId: String) async throws -> XAccountsListResponse {
        try await data("POST", "/api/x/accounts/primary", body: ["accountId": accountId])
    }

    public func removeXAccount(accountId: String) async throws -> XAccountsListResponse {
        try await data("DELETE", "/api/x/accounts/\(pathSegment(accountId))")
    }

    @discardableResult
    public func setXSession(_ input: XSessionInput) async throws -> XAccountStatus {
        let encoded = try JSONEncoder().encode(input)
        let response: Envelope<XAccountStatus> = try await request("PUT", "/api/x/session", encodedBody: encoded)
        return response.data
    }

    @discardableResult
    public func setXSession(
        authToken: String,
        ct0: String,
        accountId: String? = nil,
        userId: String? = nil,
        userHandle: String? = nil,
        userName: String? = nil,
        userAvatar: String? = nil,
        setPrimary: Bool? = nil
    ) async throws -> XAccountStatus {
        try await setXSession(XSessionInput(
            authToken: authToken,
            ct0: ct0,
            accountId: accountId,
            userId: userId,
            userHandle: userHandle,
            userName: userName,
            userAvatar: userAvatar,
            setPrimary: setPrimary
        ))
    }

    public func deleteXSession(accountId: String? = nil) async throws {
        let _: Acknowledgment = try await request("DELETE", "/api/x/session", query: [("accountId", accountId)])
    }

    public func listXLists(accountId: String? = nil) async throws -> [XListSummary] {
        try await data("GET", "/api/x/lists", query: [("accountId", accountId)], timeoutInterval: 30)
    }

    @discardableResult
    public func blockXUser(_ input: XBlockUserInput) async throws -> XBlockResult {
        let encoded = try JSONEncoder().encode(input)
        let response: Envelope<XBlockResult> = try await request(
            "POST", "/api/x/block", encodedBody: encoded, timeoutInterval: 30
        )
        return response.data
    }

    @discardableResult
    public func blockXUser(
        accountId: String? = nil,
        userId: String? = nil,
        screenName: String? = nil
    ) async throws -> XBlockResult {
        try await blockXUser(XBlockUserInput(
            accountId: accountId,
            userId: userId,
            screenName: screenName
        ))
    }

    @discardableResult
    public func fetchXEntryReplies(entryId: String, force: Bool? = nil) async throws -> [XReplyItem] {
        let body: [String: Any?]? = force.map { ["force": $0, "forceRefresh": $0] }
        return try await data(
            "POST", "/api/x/entries/\(pathSegment(entryId))/replies", body: body, timeoutInterval: 60
        )
    }

    public func getXEntryReplies(entryId: String, orderBy: String? = nil) async throws -> [XReplyItem] {
        try await data(
            "GET", "/api/x/entries/\(pathSegment(entryId))/replies", query: [("orderBy", orderBy)]
        )
    }

    private func data<Value: Decodable>(
        _ method: String, _ path: String, query: [(String, String?)] = [], body: [String: Any?]? = nil,
        timeoutInterval: TimeInterval = 15
    ) async throws -> Value {
        let response: Envelope<Value> = try await request(method, path, query: query, body: body,
                                                          timeoutInterval: timeoutInterval)
        return response.data
    }

    private func request<Value: Decodable>(
        _ method: String, _ path: String, query: [(String, String?)] = [],
        body: [String: Any?]? = nil, encodedBody: Data? = nil, timeoutInterval: TimeInterval = 15
    ) async throws -> Value {
        var request = try makeRequest(path: path, query: query, accept: "application/json", timeoutInterval: timeoutInterval)
        request.httpMethod = method
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body.compactMapValues { $0 })
        } else {
            request.httpBody = encodedBody
        }
        if request.httpBody != nil {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        let bytes: Data
        let response: URLResponse
        do {
            (bytes, response) = try await session.data(for: request)
        } catch {
            try Task.checkCancellation()
            throw SuhuiAPIError.networkError(error.localizedDescription, code: (error as? URLError)?.code)
        }
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse else {
            throw SuhuiAPIError.networkError("Expected an HTTP response")
        }
        if http.statusCode == 401 {
            onUnauthorized?()
            throw SuhuiAPIError.unauthorized
        }
        guard (200..<300).contains(http.statusCode) else {
            let error = try? JSONDecoder().decode(ErrorEnvelope.self, from: bytes)
            if http.statusCode == 403 {
                throw SuhuiAPIError.forbidden(error?.error.message ?? error?.error.code ?? "Forbidden")
            }
            throw SuhuiAPIError.httpError(statusCode: http.statusCode, code: error?.error.code, message: error?.error.message)
        }
        do {
            return try JSONDecoder().decode(Value.self, from: bytes)
        } catch {
            throw SuhuiAPIError.decodingError(String(describing: error))
        }
    }

    func makeRequest(
        path: String, query: [(String, String?)] = [], accept: String, timeoutInterval: TimeInterval = 15
    ) throws -> URLRequest {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: true),
              let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
              components.host != nil else {
            throw SuhuiAPIError.invalidURL
        }
        if components.percentEncodedPath.hasSuffix("/") {
            components.percentEncodedPath.removeLast()
        }
        components.percentEncodedPath += path
        let items = query.compactMap { name, value in
            value.map { URLQueryItem(name: name, value: $0) }
        }
        components.queryItems = items.isEmpty ? nil : items
        // URLSearchParams decodes bare plus signs as spaces.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        components.fragment = nil
        guard let url = components.url else { throw SuhuiAPIError.invalidURL }
        var request = URLRequest(url: url)
        request.timeoutInterval = min(timeoutInterval, session.configuration.timeoutIntervalForRequest)
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let token = tokenProvider() {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func pathSegment(_ value: String) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

private struct Envelope<Value: Decodable>: Decodable { let data: Value }
private struct Acknowledgment: Decodable { let ok: Bool }
private struct LogoutResponse: Decodable { let revoked: Bool }
private struct EntriesResponse: Decodable { let data: [EntrySummary]; let page: EntryListPage }
private struct ReadabilityResponse: Decodable { let content: String? }
private struct TranslationResponse: Decodable { let translatedText: String }
private struct ReadStatesResponse: Decodable { let states: [String: RemoteReadState] }
private struct BatchContentResponse: Decodable { let items: [RemoteBatchContentItem] }
private struct VocabItemOrWrapped: Decodable {
    let item: VocabItem

    private enum CodingKeys: String, CodingKey { case item }

    init(from decoder: Decoder) throws {
        if let container = try? decoder.container(keyedBy: CodingKeys.self),
           let wrapped = try container.decodeIfPresent(VocabItem.self, forKey: .item) {
            item = wrapped
        } else {
            item = try VocabItem(from: decoder)
        }
    }
}

private struct ErrorEnvelope: Decodable {
    let error: Payload

    struct Payload: Decodable {
        let code: String?
        let message: String?

        private enum CodingKeys: String, CodingKey { case code, message }

        init(from decoder: Decoder) throws {
            if let string = try? decoder.singleValueContainer().decode(String.self) {
                code = string
                message = nil
            } else {
                let values = try decoder.container(keyedBy: CodingKeys.self)
                code = try values.decodeIfPresent(String.self, forKey: .code)
                message = try values.decodeIfPresent(String.self, forKey: .message)
            }
        }
    }
}
