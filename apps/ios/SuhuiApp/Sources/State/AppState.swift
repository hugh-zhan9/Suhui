import Foundation
import Network
import Observation
import SuhuiCore

enum AppError: LocalizedError {
    case invalidServer, unhealthyServer, disconnected, missingEntry, missingReadability, offline, emptyNote, emptyVocabTerm
    case pairingCredentialsRequired, invalidPairingCode, mismatchedServer

    var errorDescription: String? {
        switch self {
        case .invalidServer: "请输入有效的 HTTP 或 HTTPS 服务器地址。"
        case .unhealthyServer: "服务器未通过健康检查。"
        case .disconnected: "请先连接服务器。"
        case .missingEntry: "服务器上找不到这篇文章。"
        case .missingReadability: "服务器未能提取全文。"
        case .offline: "请连接服务器后重试。"
        case .emptyNote: "请输入笔记内容。"
        case .emptyVocabTerm: "词条不能为空。"
        case .pairingCredentialsRequired: "服务器需要登录。请扫描含配对码或 Token 的二维码，或手动登录。"
        case .invalidPairingCode: "配对码无效或已过期，请刷新二维码后重试。"
        case .mismatchedServer: "该地址对应的不是同一台溯洄服务器。"
        }
    }
}

@MainActor @Observable
final class AppState {
    let preferences = ReaderPreferences()
    let dictionaryStore = OfflineDictionaryStore()
    private let keychain = KeychainCredentialsStore(service: "io.suhui.ios")
    private let translationConfigStore = KeychainTranslationConfigStore(service: "io.suhui.ios", account: "local-translation-config")
    private let translationGlossaryStore = UserDefaultsTranslationGlossaryStore()
    let translationBackground = TranslationBackgroundExecution()
    let localTranslationClient = LocalTranslationClient()
    private(set) var localTranslationConfig = LocalTranslationConfig()
    private(set) var translationGlossaryEntries: [TranslationGlossaryEntry] = []
    private var dictionaryDownloadTasks: [String: Task<Void, Never>] = [:]

    init() {
        translationGlossaryEntries = translationGlossaryStore.loadEntries()
        serverXAccounts = preferences.knownXAccounts.map(\.asCachedAccountItem)
        primaryXAccountId = preferences.legacyDefaultXAccountId ?? serverXAccounts.first?.accountId
    }
    private let monitor = NWPathMonitor()
    private let defaults = UserDefaults.standard
    private(set) var lastServerURL: URL?
    private(set) var lastServerId: String?
    private(set) var credentials: ServerCredentials?
    private(set) var apiClient: SuhuiAPIClient?
    private(set) var sqliteStore: SQLiteStore?
    private(set) var imageCache: ImageDiskCache?
    private var syncEngine: SyncEngine?
    private var sseTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var eventSyncTask: Task<Void, Never>?
    private var lastNetworkFingerprint: String?
    private var networkChangedWhileInactive = false
    private var backgroundedAt: Date?
    private var networkChangeTask: Task<Void, Never>?
    private var endpointProbeTask: Task<Bool, Never>?
    private var lastCapabilitiesAt: Date?
    private var lastAutoProbeFailedAt: Date?
    private var bootstrapTask: Task<Void, Never>?
    private var syncTask: Task<Bool, Never>?
    private var prefetchTask: Task<Void, Error>?
    private var feedReadabilityWrite: Task<Void, Never>?
    private var pendingReadStateIDs: Set<String> = []
    private var localMutationVersion = 0
    private var needsSync = false
    private var needsFlush = false
    private var needsPrefetch = false
    private var isActive = false
    private var isChangingConnection = false
    private(set) var sessionID = UUID()

    private(set) var isBootstrapping = true
    private(set) var isConnected = false
    private(set) var isOnline = true
    private(set) var isSyncing = false
    private(set) var isSwitchingEndpoint = false
    private(set) var sseConnected = false
    private(set) var lastSyncAt: Date?
    private(set) var pendingOpsCount = 0
    private(set) var cachedEntriesCount = 0
    private(set) var imageCacheBytes = 0
    private(set) var pendingOps: [PendingOutboxOp] = []

    var canUseServer: Bool { isOnline && isConnected && !authenticationExpired }
    private(set) var dataRevision = 0
    private(set) var authenticationExpired = false
    var errorBanner: String?
    var pendingPairingURL: URL?

    private var allSubscriptions: [SubscriptionItem] = []
    var subscriptions: [SubscriptionItem] { visibleSubscriptions }
    private(set) var feedsById: [String: FeedItem] = [:]
    private(set) var feedNamesById: [String: String] = [:]
    private(set) var feedAvatarURLsById: [String: URL] = [:]
    private(set) var unreadById: [String: Int] = [:]
    private(set) var collections: Set<String> = []
    private(set) var readingQueue: [ReadingQueueItem] = []
    private(set) var readingQueueFeedIDs: [String: String] = [:]
    private(set) var pendingQueueIDs: Set<String> = []
    private(set) var capabilities: ServerCapabilities?
    private(set) var latestTranslationProgress: TranslationProgressEvent?

    var excludedTimelineViews: Set<Int> { preferences.hiddenTimelineViews }
    var hiddenXAccountIDs: Set<String> { preferences.hiddenXAccountIDs }
    var hasAnyStealthFilterActive: Bool { !excludedTimelineViews.isEmpty || !hiddenXAccountIDs.isEmpty }

    var stealthFilterRevisionKey: String {
        // Account aliases and the owner of legacy sources can change after a status refresh.
        "\(excludedTimelineViews.sorted())|\(hiddenXAccountIDs.sorted())|\(hiddenFeedIDs.sorted())"
    }

    private var effectiveHiddenXAccountTokens: Set<String> {
        var tokens = hiddenXAccountIDs
        guard !tokens.isEmpty else { return [] }
        for account in serverXAccounts.map(\.knownAccount) + preferences.knownXAccounts {
            let aliases = account.tokens
            if !aliases.isDisjoint(with: tokens) { tokens.formUnion(aliases) }
        }
        return tokens
    }

    private func isFeedHiddenByXAccount(_ feedId: String?, tokens: Set<String>) -> Bool {
        guard !tokens.isEmpty, let feedId, let source = XSourceURL.parse(feedsById[feedId]?.url),
              source.kind != .user else { return false }
        let id = source.accountId ?? primaryXAccountId ?? serverXAccounts.first?.accountId ?? preferences.legacyDefaultXAccountId
        guard let token = XSourceURL.normalizeAccountId(id) else { return false }
        return tokens.contains(token)
    }

    var hiddenFeedIDs: Set<String> {
        guard hasAnyStealthFilterActive else { return [] }
        let excluded = excludedTimelineViews
        var hidden: Set<String> = []
        if !excluded.isEmpty {
            hidden = Set(allSubscriptions.lazy.filter { excluded.contains($0.view) }.compactMap(\.feedId))
            hidden.subtract(allSubscriptions.lazy.filter { !excluded.contains($0.view) }.compactMap(\.feedId))
        }
        let tokens = effectiveHiddenXAccountTokens
        if !tokens.isEmpty {
            let feedIDs = Set(feedsById.keys).union(allSubscriptions.compactMap(\.feedId))
            for id in feedIDs where isFeedHiddenByXAccount(id, tokens: tokens) {
                hidden.insert(id)
            }
        }
        return hidden
    }

    func isFeedHidden(_ feedId: String?) -> Bool {
        guard let feedId else { return false }
        return hiddenFeedIDs.contains(feedId)
    }

    var visibleSubscriptions: [SubscriptionItem] {
        guard hasAnyStealthFilterActive else { return allSubscriptions }
        let excluded = excludedTimelineViews
        let tokens = effectiveHiddenXAccountTokens
        return allSubscriptions.filter {
            !excluded.contains($0.view) && !isFeedHiddenByXAccount($0.feedId, tokens: tokens)
        }
    }

    var visibleReadingQueue: [ReadingQueueItem] {
        let hiddenFeeds = hiddenFeedIDs
        guard !hiddenFeeds.isEmpty else { return readingQueue }
        return readingQueue.filter { item in
            guard let fid = readingQueueFeedIDs[item.entryId] else { return true }
            return !hiddenFeeds.contains(fid)
        }
    }

    // MARK: - X Account & Lists State
    private var serverXAccounts: [XAccountItem] = []
    var xAccounts: [XAccountItem] { visibleXAccounts }
    private(set) var primaryXAccountId: String?
    private(set) var xListsByAccount: [String: [XListSummary]] = [:]
    private(set) var usesLegacyXSession = false
    private var xStatusRequestID: UUID?
    private(set) var loadingXListAccounts: Set<String> = []

    var isLoadingXStatus: Bool { xStatusRequestID != nil }
    var visibleXAccounts: [XAccountItem] {
        let tokens = effectiveHiddenXAccountTokens
        guard !tokens.isEmpty else { return serverXAccounts }
        return serverXAccounts.filter { $0.knownAccount.tokens.isDisjoint(with: tokens) }
    }

    var visibleConnectedXAccounts: [XAccountItem] { visibleXAccounts.filter(\.connected) }
    var visibleXAccountsNeedingReauth: [XAccountItem] { visibleXAccounts.filter { $0.state.needsReauth } }

    var stealthSelectableXAccounts: [ReaderPreferences.KnownXAccount] {
        var accounts: [ReaderPreferences.KnownXAccount] = []
        var seen: Set<String> = []
        for account in serverXAccounts.map(\.knownAccount) + preferences.knownXAccounts {
            let tokens = account.tokens
            if seen.isDisjoint(with: tokens) { accounts.append(account) }
            seen.formUnion(tokens)
        }
        let sourceIDs = feedsById.values.compactMap { XSourceURL.parse($0.url)?.accountId }
        for id in Set(sourceIDs).union(hiddenXAccountIDs).sorted() where !seen.contains(id) {
            accounts.append(.init(accountId: id, displayHandle: id, userHandle: nil, userId: nil))
        }
        return accounts
    }

    var canAddXAccount: Bool { canUseServer && (!usesLegacyXSession || serverXAccounts.isEmpty) }

    // MARK: - Offline Dictionary & Vocabulary State
    private(set) var dictionaryPacks: [DictionaryPackStatus] = []
    private(set) var dictionaryDownloadProgress: [String: Double] = [:]
    private(set) var dictionaryDownloadingLangs: Set<String> = []
    private(set) var dictionaryError: String?
    private(set) var activeVocabItems: [VocabItem] = []
    private(set) var vocabDueCount = 0
    private(set) var vocabRevision = 0

    func displayFeedName(feedId: String?, fallback: String = "未知来源") -> String {
        guard let feedId else { return fallback }
        if let cached = feedNamesById[feedId] { return cached }
        let feed = feedsById[feedId]
        let title = subscriptions.first { $0.feedId == feedId }?.title
        return displayTitle(title, fallback: displayTitle(feed?.title, fallback: feed?.url ?? fallback))
    }

    func bootstrapFromLocal() async {
        if let bootstrapTask {
            await bootstrapTask.value
            return
        }
        guard isBootstrapping else { return }
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            let interfaces = path.availableInterfaces.map { "\($0.type):\($0.name)" }.sorted().joined(separator: ",")
            let fingerprint = "\(online):\(path.isExpensive):\(path.isConstrained):\(interfaces)"
            Task { @MainActor in await self?.networkPathChanged(online: online, fingerprint: fingerprint) }
        }
        let task = Task {
            defer { isBootstrapping = false }
            do {
                lastServerURL = defaults.url(forKey: "server.lastURL")
                lastServerId = defaults.string(forKey: "server.lastID")
                try prepareStorage()
                if let credentials = try keychain.load() {
                    configure(credentials)
                    try await reloadSnapshot()
                }
            } catch {
                report(error)
            }
            do {
                if let savedTranslation = try translationConfigStore.load() {
                    localTranslationConfig = savedTranslation
                }
            } catch {
                report(error)
            }
            await refreshDictionaryPacks()
            monitor.start(queue: DispatchQueue(label: "io.suhui.ios.network"))
            if isActive {
                Task { await becomeActive() }
            }
        }
        bootstrapTask = task
        await task.value
        bootstrapTask = nil
    }

    func probeServer(urlString: String) async throws -> (URL, AuthStatus) {
        guard let url = ServerEndpointURL.parseUserInput(urlString) else { throw AppError.invalidServer }
        return (url, try await probeServer(url: url))
    }

    func probeServer(url: URL) async throws -> AuthStatus {
        let client = SuhuiAPIClient(baseURL: url, tokenProvider: { nil })
        guard try await client.health() else { throw AppError.unhealthyServer }
        return try await client.authStatus()
    }

    func connectWithPairing(_ payload: PairingPayload, deviceName: String) async throws {
        if let code = payload.code {
            let client = SuhuiAPIClient(baseURL: payload.baseURL, tokenProvider: { nil })
            let claim: PairingClaimResponse
            do {
                claim = try await client.claimPairingCode(code: code, deviceName: deviceName)
            } catch SuhuiAPIError.unauthorized {
                throw AppError.invalidPairingCode
            }
            if let token = claim.token {
                try await connect(.init(baseURL: payload.baseURL, token: token, sessionId: claim.sessionId))
            } else {
                try await connectWithoutAuth(url: payload.baseURL)
            }
        } else if let token = payload.token {
            try await connectWithToken(url: payload.baseURL, token: token)
        } else {
            let status = try await probeServer(url: payload.baseURL)
            guard !status.required else { throw AppError.pairingCredentialsRequired }
            try await connectWithoutAuth(url: payload.baseURL)
        }
    }

    func connectWithPassword(url: URL, password: String, deviceName: String) async throws {
        let client = SuhuiAPIClient(baseURL: url, tokenProvider: { nil })
        let login = try await client.login(password: password, deviceName: deviceName)
        try await connect(.init(baseURL: url, token: login.token, sessionId: login.sessionId))
    }

    func connectWithToken(url: URL, token: String) async throws {
        try await connect(.init(baseURL: url, token: token))
    }

    func connectWithoutAuth(url: URL) async throws {
        try await connect(.init(baseURL: url))
    }

    private func connect(_ credentials: ServerCredentials) async throws {
        let client = SuhuiAPIClient(baseURL: credentials.baseURL, tokenProvider: { credentials.token })
        let capabilities = try await client.capabilities()
        guard !isChangingConnection else { throw AppError.disconnected }
        try prepareStorage()
        isChangingConnection = true
        sessionID = UUID()
        networkChangeTask?.cancel()
        endpointProbeTask?.cancel()
        networkChangedWhileInactive = false
        backgroundedAt = nil
        stopSSE()
        do {
            defer { isChangingConnection = false }
            let running = syncTask
            running?.cancel()
            _ = await running?.value
            let prefetching = prefetchTask
            prefetching?.cancel()
            _ = await prefetching?.result
            _ = await endpointProbeTask?.value
            let isSameServer: Bool
            if let existingId = lastServerId, let remoteId = capabilities.serverId {
                isSameServer = existingId == remoteId
            } else {
                isSameServer = lastServerURL == nil || lastServerURL == credentials.baseURL
            }
            let enriched: ServerCredentials
            if isSameServer {
                let knownURLs = (self.credentials?.allURLs ?? []) + (lastServerURL.map { [$0] } ?? [])
                enriched = ServerCredentials(
                    baseURL: credentials.baseURL, token: credentials.token, sessionId: credentials.sessionId,
                    alternateURLs: credentials.alternateURLs + knownURLs, serverId: credentials.serverId ?? lastServerId
                ).switchingBaseURL(to: credentials.baseURL, capabilities: capabilities)
            } else {
                try await sqliteStore?.resetAll()
                try await imageCache?.clearAll()
                imageCacheBytes = 0
                preferences.recentSearches = []
                preferences.feedReadability = [:]
                preferences.clearServerXAccountCache()
                enriched = credentials.mergingServerCapabilities(capabilities)
            }
            try keychain.save(enriched)
            defaults.set(enriched.baseURL, forKey: "server.lastURL")
            lastServerURL = enriched.baseURL
            if let sid = enriched.serverId {
                defaults.set(sid, forKey: "server.lastID")
                lastServerId = sid
            } else if !isSameServer {
                defaults.removeObject(forKey: "server.lastID")
                lastServerId = nil
            }
            isConnected = false
            authenticationExpired = false
            latestTranslationProgress = nil
            errorBanner = nil
            clearXAccountState()
            configure(enriched)
            self.capabilities = capabilities
            lastCapabilitiesAt = Date()
            try await reloadSnapshot()
        } catch {
            startSSE()
            throw error
        }
        _ = await syncNow(prefetchOffline: true)
        startSSE()
        Task { await refreshXStatus(silent: true) }
    }

    private func prepareStorage() throws {
        if sqliteStore == nil {
            let directory = try FileManager.default.url(for: .applicationSupportDirectory,
                                                       in: .userDomainMask, appropriateFor: nil, create: true)
            sqliteStore = try SQLiteStore(url: directory.appendingPathComponent("suhui-ios.sqlite"))
        }
        if imageCache == nil {
            let directory = try FileManager.default.url(for: .cachesDirectory,
                                                       in: .userDomainMask, appropriateFor: nil, create: true)
            imageCache = try ImageDiskCache(directory: directory.appendingPathComponent("suhui-images"))
        }
    }

    private func configure(_ credentials: ServerCredentials) {
        self.credentials = credentials
        let client = SuhuiAPIClient(baseURL: credentials.baseURL, tokenProvider: { credentials.token },
                                    onUnauthorized: unauthorizedHandler())
        apiClient = client
        if let sqliteStore, let imageCache {
            syncEngine = SyncEngine(api: client, store: sqliteStore, imageCache: imageCache)
        }
    }

    private func adoptCapabilities(_ caps: ServerCapabilities) throws {
        capabilities = caps
        lastCapabilitiesAt = Date()
        if let creds = credentials {
            let updated = creds.mergingServerCapabilities(caps)
            if updated != creds {
                try keychain.save(updated)
                credentials = updated
                if let sid = updated.serverId {
                    defaults.set(sid, forKey: "server.lastID")
                    lastServerId = sid
                }
            }
        }
    }

    private func applyEndpointSwitch(to newURL: URL, capabilities caps: ServerCapabilities) throws {
        guard let creds = credentials, !isChangingConnection else { throw AppError.disconnected }
        let updated = creds.switchingBaseURL(to: newURL, capabilities: caps)
        try keychain.save(updated)
        defaults.set(updated.baseURL, forKey: "server.lastURL")
        lastServerURL = updated.baseURL
        if let sid = updated.serverId {
            defaults.set(sid, forKey: "server.lastID")
            lastServerId = sid
        }
        let switched = updated.baseURL != creds.baseURL || caps.nodeId != capabilities?.nodeId
        capabilities = caps
        lastCapabilitiesAt = Date()
        if isOnline && !authenticationExpired { isConnected = true }
        if switched {
            prefetchTask?.cancel()
            configure(updated)
            needsSync = true
            errorBanner = nil
            stopSSE()
            startSSE()
            Task { await refreshXStatus(silent: true) }
        } else if updated != creds {
            credentials = updated
        }
    }

    private func probeAndSwitchEndpointIfNeeded(force: Bool) async -> Bool {
        if let existing = endpointProbeTask { return await existing.value }
        guard !isChangingConnection, isOnline, !authenticationExpired, let creds = credentials else { return false }
        let canDiscoverLocal = creds.serverId != nil
            || creds.token != nil
            || ServerEndpointURL.isPrivateLANAddress(creds.baseURL)
        if !force && isConnected && creds.alternateURLs.isEmpty && !canDiscoverLocal { return false }
        if !force, let lastFailed = lastAutoProbeFailedAt, Date().timeIntervalSince(lastFailed) < 5 { return false }

        let session = sessionID
        let discover: (@Sendable () -> AsyncStream<[URL]>)?
        if canDiscoverLocal {
            discover = { Self.discoverLocalServerURLs() }
        } else {
            discover = nil
        }
        let task = Task {
            isSwitchingEndpoint = true
            defer {
                isSwitchingEndpoint = false
                endpointProbeTask = nil
            }
            let result = await SuhuiAPIClient.resolveReachableEndpoint(
                candidates: creds.allURLs, token: creds.token, expectedServerId: creds.serverId,
                timeout: 6.0, discoverLocalURLs: discover
            )
            guard !Task.isCancelled, session == sessionID, !isChangingConnection,
                  let current = credentials else { return false }
            let isAccepted: Bool
            if let result {
                if let expectedId = current.serverId {
                    isAccepted = result.capabilities.serverId == expectedId
                } else {
                    isAccepted = current.allURLs.contains(result.url)
                        || current.token != nil
                        || ServerEndpointURL.isPrivateLANAddress(current.baseURL)
                }
            } else {
                isAccepted = false
            }
            if let result, isAccepted {
                lastAutoProbeFailedAt = nil
                do {
                    try applyEndpointSwitch(to: result.url, capabilities: result.capabilities)
                    return true
                } catch {
                    report(error)
                    return false
                }
            }
            lastAutoProbeFailedAt = Date()
            return false
        }
        endpointProbeTask = task
        return await task.value
    }

    private nonisolated static func discoverLocalServerURLs() -> AsyncStream<[URL]> {
        AsyncStream { continuation in
            let browserTask = Task {
                for await servers in LocalServerBrowser().discover() {
                    continuation.yield(servers.map(\.url))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in browserTask.cancel() }
        }
    }

    func isKnownSameServer(url: URL) -> Bool {
        credentials?.allURLs.contains(url) == true || lastServerURL == url
    }

    func reconnectNow() async {
        errorBanner = nil
        lastAutoProbeFailedAt = nil
        let running = syncTask
        running?.cancel()
        stopSSE()
        _ = await running?.value
        _ = await probeAndSwitchEndpointIfNeeded(force: true)
        startSSE()
        _ = await syncNow()
        await refreshXStatus(silent: true)
    }

    func addAlternateServer(urlString: String) async throws -> URL {
        guard let url = ServerEndpointURL.parseUserInput(urlString) else { throw AppError.invalidServer }
        guard let creds = credentials, !isChangingConnection else { throw AppError.disconnected }
        let session = sessionID
        let client = SuhuiAPIClient(baseURL: url, tokenProvider: { creds.token })
        let caps: ServerCapabilities?
        do {
            caps = try await client.capabilities(timeout: 6)
        } catch SuhuiAPIError.networkError {
            caps = nil
        }
        guard session == sessionID, let current = credentials, !isChangingConnection else { throw AppError.disconnected }

        var updated = current.addingAlternateURL(url)
        if let caps {
            if let expectedId = current.serverId, caps.serverId != expectedId { throw AppError.mismatchedServer }
            if !isConnected {
                endpointProbeTask?.cancel()
                try applyEndpointSwitch(to: url, capabilities: caps)
                _ = await syncNow()
                return url
            }
            updated = updated.mergingServerCapabilities(caps)
        }
        try keychain.save(updated)
        credentials = updated
        if let sid = updated.serverId {
            defaults.set(sid, forKey: "server.lastID")
            lastServerId = sid
        }
        return url
    }

    func removeAlternateServer(_ url: URL) {
        guard let creds = credentials else { return }
        let updated = creds.removingAlternateURL(url)
        do {
            try keychain.save(updated)
            credentials = updated
        } catch {
            report(error)
        }
    }

    func selectServerEndpoint(_ url: URL) async throws {
        guard let creds = credentials, !isChangingConnection else { throw AppError.disconnected }
        let session = sessionID
        let client = SuhuiAPIClient(baseURL: url, tokenProvider: { creds.token })
        let caps = try await client.capabilities(timeout: 8)
        guard session == sessionID, let current = credentials, !isChangingConnection else { throw AppError.disconnected }
        if let expectedId = current.serverId, caps.serverId != expectedId { throw AppError.mismatchedServer }
        endpointProbeTask?.cancel()
        try applyEndpointSwitch(to: url, capabilities: caps)
        _ = await syncNow()
    }

    func disconnect(clearLocalData: Bool) async throws {
        guard !isChangingConnection else { throw AppError.disconnected }
        isChangingConnection = true
        defer { isChangingConnection = false }
        sessionID = UUID()
        networkChangeTask?.cancel()
        endpointProbeTask?.cancel()
        networkChangedWhileInactive = false
        backgroundedAt = nil
        stopSSE()
        let running = syncTask
        running?.cancel()
        _ = await running?.value
        let prefetching = prefetchTask
        prefetching?.cancel()
        _ = await prefetching?.result
        _ = await endpointProbeTask?.value
        if let apiClient { _ = try? await apiClient.logout() }
        try keychain.clear()
        credentials = nil
        apiClient = nil
        syncEngine = nil
        isConnected = false
        authenticationExpired = false
        capabilities = nil
        latestTranslationProgress = nil
        errorBanner = nil
        if clearLocalData {
            try await sqliteStore?.resetAll()
            try await imageCache?.clearAll()
            defaults.removeObject(forKey: "server.lastID")
            lastServerId = nil
            preferences.recentSearches = []
            preferences.feedReadability = [:]
            preferences.clearServerXAccountCache()
        }
        allSubscriptions = []
        feedsById = [:]
        feedNamesById = [:]
        feedAvatarURLsById = [:]
        unreadById = [:]
        collections = []
        readingQueue = []
        readingQueueFeedIDs = [:]
        pendingQueueIDs = []
        lastSyncAt = nil
        cachedEntriesCount = 0
        pendingOpsCount = 0
        imageCacheBytes = 0
        pendingOps = []
        clearXAccountState()
        activeVocabItems = []
        vocabDueCount = 0
        vocabRevision += 1
    }

    func requireClient() throws -> SuhuiAPIClient {
        guard let apiClient else { throw AppError.disconnected }
        return apiClient
    }

    func saveLocalTranslationConfig(_ config: LocalTranslationConfig) throws {
        try translationConfigStore.save(config)
        localTranslationConfig = config
        let client = localTranslationClient
        Task { await client.resetRuntimeCaches() }
    }

    @discardableResult
    func upsertLocalTranslationGlossary(_ input: TranslationGlossaryInput) throws -> [TranslationGlossaryEntry] {
        let updated = try translationGlossaryStore.upsert(input)
        translationGlossaryEntries = updated
        return updated
    }

    @discardableResult
    func deleteLocalTranslationGlossary(id: String) -> [TranslationGlossaryEntry] {
        let updated = translationGlossaryStore.delete(id: id)
        translationGlossaryEntries = updated
        return updated
    }

    @discardableResult
    func resetLocalTranslationGlossary() -> [TranslationGlossaryEntry] {
        let updated = translationGlossaryStore.resetBuiltInPresets()
        translationGlossaryEntries = updated
        return updated
    }

    func subscriptionCategory(feedId: String?) -> String? {
        guard let feedId else { return nil }
        return subscriptions.first { $0.feedId == feedId }?.category?.subscriptionField
    }

    func setFeedReadability(feedId: String?, enabled: Bool) {
        guard let feedId else { return }
        preferences.feedReadability[feedId] = enabled
        guard canUseServer, !isChangingConnection, let apiClient else { return }
        feedReadabilityWrite = Task { [previous = feedReadabilityWrite, session = sessionID] in
            await previous?.value
            guard session == sessionID else { return }
            _ = try? await apiClient.updateFeedReadability(feedId: feedId, enabled: enabled)
        }
    }

    func resetFeedReadability() {
        preferences.feedReadability = [:]
        guard canUseServer, !isChangingConnection, let apiClient else { return }
        feedReadabilityWrite = Task { [previous = feedReadabilityWrite, session = sessionID] in
            await previous?.value
            guard session == sessionID else { return }
            _ = try? await apiClient.resetFeedReadability()
        }
    }

    @discardableResult
    func syncNow(prefetchOffline: Bool = false) async -> Bool {
        guard !isChangingConnection, isOnline, !authenticationExpired, syncEngine != nil else { return false }
        needsSync = true
        if prefetchOffline { needsPrefetch = true }
        return await runSync().value
    }

    private func runSync() -> Task<Bool, Never> {
        if let syncTask { return syncTask }
        let session = sessionID
        let task = Task {
            isSyncing = true
            defer {
                isSyncing = false
                syncTask = nil
                pendingReadStateIDs.removeAll()
                needsSync = false
                needsFlush = false
                needsPrefetch = false
            }
            var hasAttemptedFailover = false
            while (needsSync || needsFlush || !pendingReadStateIDs.isEmpty) && isOnline && !authenticationExpired {
                guard let engine = self.syncEngine else { return false }
                let failedReadIDs = pendingReadStateIDs
                let wasSync = failedReadIDs.isEmpty && needsSync
                let wasFlush = failedReadIDs.isEmpty && needsFlush
                do {
                    try Task.checkCancellation()
                    let didRequest: Bool
                    if !failedReadIDs.isEmpty {
                        pendingReadStateIDs.removeAll()
                        try await engine.reconcileReadStates(entryIds: Array(failedReadIDs))
                        didRequest = true
                    } else if wasSync {
                        needsSync = false
                        needsFlush = false
                        if capabilities == nil || Date().timeIntervalSince(lastCapabilitiesAt ?? .distantPast) > 60 {
                            let caps = try await requireClient().capabilities()
                            guard session == sessionID else { return false }
                            guard engine === syncEngine else { continue }
                            try adoptCapabilities(caps)
                        }
                        didRequest = try await engine.syncNow(nodeId: capabilities?.nodeId)
                        let write = feedReadabilityWrite
                        await write?.value
                        let localReadability = preferences.feedReadability
                        if !Task.isCancelled, write == feedReadabilityWrite,
                           let remote = try? await requireClient().getSettings().feedReadability,
                           !Task.isCancelled, session == sessionID, write == feedReadabilityWrite,
                           localReadability == preferences.feedReadability {
                            preferences.feedReadability.merge(remote) { _, server in server }
                        }
                    } else {
                        needsFlush = false
                        didRequest = try await engine.flushPendingOps()
                    }
                    try Task.checkCancellation()
                    try await reloadSnapshot()
                    if didRequest && isOnline && !authenticationExpired {
                        isConnected = true
                        errorBanner = nil
                    }
                } catch {
                    guard session == sessionID, !Task.isCancelled else { return false }
                    guard engine === syncEngine else { continue }
                    if case SuhuiAPIError.networkError = error,
                       !hasAttemptedFailover, isOnline, !authenticationExpired, credentials != nil {
                        hasAttemptedFailover = true
                        let reachable = await probeAndSwitchEndpointIfNeeded(force: true)
                        guard session == sessionID, !Task.isCancelled else { return false }
                        if reachable {
                            needsSync = needsSync || wasSync
                            needsFlush = needsFlush || wasFlush
                            pendingReadStateIDs.formUnion(failedReadIDs)
                            continue
                        }
                    }
                    isConnected = false
                    report(error)
                    return false
                }
            }
            if needsPrefetch && !Task.isCancelled && isOnline && !authenticationExpired, let syncEngine {
                needsPrefetch = false
                startPrefetch(using: syncEngine)
            }
            return !Task.isCancelled && isOnline && !authenticationExpired
        }
        syncTask = task
        return task
    }

    func backgroundRefresh() async -> Bool {
        guard !Task.isCancelled else { return false }
        let ok = await syncNow()
        if ok, !Task.isCancelled, let syncEngine {
            _ = await startPrefetch(using: syncEngine).result
        }
        return ok && !Task.isCancelled
    }

    func cancelSync() {
        syncTask?.cancel()
        prefetchTask?.cancel()
    }

    @discardableResult
    private func startPrefetch(using engine: SyncEngine) -> Task<Void, Error> {
        if let prefetchTask { return prefetchTask }
        let session = sessionID
        let maxUnread = preferences.offlineUnreadLimit
        let translationLanguage = capabilities?.translation == true ? preferences.defaultTranslationLanguage : nil
        let prefetchImages = preferences.offlinePrefetchImages
        let task = Task {
            defer { prefetchTask = nil }
            try Task.checkCancellation()
            guard session == sessionID, !isChangingConnection else { throw AppError.disconnected }
            guard isOnline else { throw AppError.offline }
            guard !authenticationExpired else { throw SuhuiAPIError.unauthorized }
            let didFetch: Bool
            do {
                didFetch = try await engine.prefetchOfflineContent(
                    maxUnread: maxUnread,
                    translationLanguage: translationLanguage,
                    prefetchImages: prefetchImages
                )
            } catch {
                if !(error is CancellationError), session == sessionID {
                    let previousCount = cachedEntriesCount
                    try? await refreshCacheStats()
                    if cachedEntriesCount != previousCount { dataRevision += 1 }
                }
                throw error
            }
            try Task.checkCancellation()
            if didFetch { dataRevision += 1 }
            try await refreshCacheStats()
        }
        prefetchTask = task
        return task
    }

    private func reloadSnapshot() async throws {
        guard let sqliteStore else { return }
        let session = sessionID
        while true {
            let version = localMutationVersion
            let snapshot = try await sqliteStore.loadSnapshot()
            let queueFeeds = try await sqliteStore.loadReadingQueueFeedIDs()
            try Task.checkCancellation()
            guard session == sessionID else { return }
            guard version == localMutationVersion else { continue }
            allSubscriptions = snapshot.subscriptions
            readingQueueFeedIDs = queueFeeds
            let feedsMap = Dictionary(uniqueKeysWithValues: snapshot.feeds.map { ($0.id, $0) })
            feedsById = feedsMap
            var subTitleByFeed: [String: String] = [:]
            for sub in snapshot.subscriptions {
                if let fid = sub.feedId, let title = sub.title, !title.isEmpty {
                    subTitleByFeed[fid] = title
                }
            }
            var names: [String: String] = [:]
            var avatars: [String: URL] = [:]
            names.reserveCapacity(feedsMap.count)
            avatars.reserveCapacity(feedsMap.count)
            for (fid, feed) in feedsMap {
                names[fid] = displayTitle(subTitleByFeed[fid], fallback: displayTitle(feed.title, fallback: feed.url))
                if let avatarURL = resolvedWebURL(feed.image, relativeTo: feed.siteUrl, feed.url) {
                    avatars[fid] = avatarURL
                }
            }
            for (fid, subTitle) in subTitleByFeed where names[fid] == nil {
                names[fid] = displayTitle(subTitle, fallback: "未知来源")
            }
            feedNamesById = names
            feedAvatarURLsById = avatars
            unreadById = Dictionary(uniqueKeysWithValues: snapshot.unread.map { ($0.id, $0.count) })
            collections = Set(snapshot.collections.map(\.entryId))
            readingQueue = snapshot.readingQueue
            pendingQueueIDs = Set(snapshot.readingQueue.compactMap { $0.status == .pending ? $0.entryId : nil })
            cachedEntriesCount = snapshot.cachedEntriesCount
            pendingOps = snapshot.pendingOps
            pendingOpsCount = snapshot.pendingOps.count
            lastSyncAt = snapshot.lastSyncTime.map { Date(timeIntervalSince1970: Double($0) / 1_000) }
            try await reloadVocabCache(using: sqliteStore)
            dataRevision += 1
            return
        }
    }

    func refreshAllFeeds() async throws {
        let result = try await requireClient().refreshAllFeeds()
        if result.failCount > 0 {
            errorBanner = "已刷新 \(result.successCount) 个订阅源，\(result.failCount) 个失败"
        }
        await syncNow()
    }

    func refreshFeed(feedId: String) async throws {
        _ = try await requireClient().refreshFeed(feedId: feedId)
        await syncNow()
    }

    @discardableResult
    func markEntriesRead(entryIds: [String], read: Bool) async -> Bool {
        guard !isChangingConnection, let sqliteStore, !entryIds.isEmpty else { return false }
        let session = sessionID
        do {
            for start in stride(from: 0, to: entryIds.count, by: 500) {
                guard session == sessionID else { return false }
                let batch = Array(entryIds[start..<min(start + 500, entryIds.count)])
                try await sqliteStore.markEntriesRead(entryIds: batch, read: read, enqueue: true)
            }
            guard session == sessionID else { return false }
            try await didChangeLocally()
            return session == sessionID
        } catch {
            report(error)
            return false
        }
    }

    func toggleStar(entryId: String, feedId: String?, view: Int) async {
        guard !isChangingConnection, let sqliteStore else { return }
        let session = sessionID
        do {
            let starred = !collections.contains(entryId)
            try await sqliteStore.setEntryStar(entryId: entryId, feedId: feedId, view: view, starred: starred)
            guard session == sessionID else { return }
            if starred { collections.insert(entryId) } else { collections.remove(entryId) }
            try await didChangeLocally()
        } catch { report(error) }
    }

    func toggleReadingQueue(entryId: String) async {
        await updateReadingQueue(entryId: entryId, status: isQueued(entryId) ? nil : .pending)
    }

    func completeReadingQueue(entryId: String) async {
        await updateReadingQueue(entryId: entryId, status: .completed)
    }

    func removeReadingQueue(entryId: String) async {
        await updateReadingQueue(entryId: entryId, status: nil)
    }

    private func updateReadingQueue(entryId: String, status: ReadingQueueStatus?) async {
        guard !isChangingConnection, let sqliteStore else { return }
        let session = sessionID
        do {
            try await sqliteStore.changeReadingQueue(entryId: entryId, status: status)
            guard session == sessionID else { return }
            try await didChangeLocally()
        } catch { report(error) }
    }

    func isQueued(_ entryId: String) -> Bool {
        pendingQueueIDs.contains(entryId)
    }

    private func didChangeLocally() async throws {
        localMutationVersion += 1
        let session = sessionID
        try await reloadSnapshot()
        if session == sessionID, !isChangingConnection, isOnline, !authenticationExpired, syncEngine != nil {
            needsFlush = true
            _ = runSync()
        }
    }

    func createNote(entryId: String, content: String) async throws {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        let content = content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty else { throw AppError.emptyNote }
        if canUseServer {
            let note = try await requireClient().createNote(entryId: entryId, content: content)
            guard session == sessionID else { return }
            try await sqliteStore.upsertNote(note)
            guard session == sessionID else { return }
            dataRevision += 1
        } else {
            let now = Int64(Date().timeIntervalSince1970 * 1_000)
            try await sqliteStore.stageNote(.init(id: UUID().uuidString, entryId: entryId, content: content,
                                                 createdAt: now, updatedAt: now))
            guard session == sessionID else { return }
            try await didChangeLocally()
        }
    }

    func updateNote(note: EntryNote, content: String, resolveConflict: Bool = false) async throws {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        let content = content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty else { throw AppError.emptyNote }
        if !resolveConflict && (pendingOps.contains(where: { $0.annotationID == note.id }) || !canUseServer) {
            _ = await syncTask?.value
            guard session == sessionID else { return }
            let now = max(note.updatedAt + 1, Int64(Date().timeIntervalSince1970 * 1_000))
            try await sqliteStore.stageNote(.init(id: note.id, entryId: note.entryId, content: content,
                                                 createdAt: note.createdAt, updatedAt: now),
                                            expectedUpdatedAt: note.updatedAt)
            guard session == sessionID else { return }
            try await didChangeLocally()
            return
        }

        guard canUseServer else { throw AppError.offline }
        let updated = try await requireClient().updateNote(id: note.id, content: content,
                                                          expectedUpdatedAt: note.updatedAt)
        guard session == sessionID else { return }
        if resolveConflict {
            try await sqliteStore.resolveNoteConflict(with: updated)
            guard session == sessionID else { return }
            localMutationVersion += 1
            try await reloadSnapshot()
        } else {
            try await sqliteStore.upsertNote(updated)
            guard session == sessionID else { return }
            dataRevision += 1
        }
    }

    func deleteNote(id: String) async throws {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        if pendingOps.contains(where: { $0.annotationID == id }) || !canUseServer {
            _ = await syncTask?.value
            guard session == sessionID else { return }
            try await sqliteStore.stageAnnotationDeletion(id: id, kind: .note)
            guard session == sessionID else { return }
            try await didChangeLocally()
        } else {
            try await requireClient().deleteNote(id: id)
            guard session == sessionID else { return }
            try await sqliteStore.markNoteDeleted(id: id)
            guard session == sessionID else { return }
            dataRevision += 1
        }
    }

    func createHighlight(entryId: String, source: String, quote: String, prefix: String, suffix: String,
                         startOffset: Int, endOffset: Int) async throws {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        if canUseServer {
            let highlight = try await requireClient().createHighlight(
                entryId: entryId, source: source, quote: quote, prefix: prefix, suffix: suffix,
                startOffset: startOffset, endOffset: endOffset
            )
            guard session == sessionID else { return }
            try await sqliteStore.upsertHighlight(highlight)
            guard session == sessionID else { return }
            dataRevision += 1
        } else {
            let entry = try await sqliteStore.loadEntryDetail(id: entryId)
            let html = source == "readability" ? entry?.readabilityContent : entry?.content
            guard let html else { throw AppError.missingEntry }
            let anchor = try SuhuiCore.createHighlightAnchor(text: articleText(html: html), quote: quote,
                                                             prefix: prefix, suffix: suffix,
                                                             startOffset: startOffset, endOffset: endOffset)
            let now = Int64(Date().timeIntervalSince1970 * 1_000)
            guard session == sessionID else { return }
            try await sqliteStore.stageHighlight(.init(
                id: UUID().uuidString, entryId: entryId, source: source, quote: anchor.quote,
                prefix: anchor.prefix, suffix: anchor.suffix, startOffset: anchor.startOffset,
                endOffset: anchor.endOffset, status: anchor.status, createdAt: now, updatedAt: now
            ))
            guard session == sessionID else { return }
            try await didChangeLocally()
        }
    }

    func deleteHighlight(id: String) async throws {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        if pendingOps.contains(where: { $0.annotationID == id }) || !canUseServer {
            _ = await syncTask?.value
            guard session == sessionID else { return }
            try await sqliteStore.stageAnnotationDeletion(id: id, kind: .highlight)
            guard session == sessionID else { return }
            try await didChangeLocally()
        } else {
            try await requireClient().deleteHighlight(id: id)
            guard session == sessionID else { return }
            try await sqliteStore.markHighlightDeleted(id: id)
            guard session == sessionID else { return }
            dataRevision += 1
        }
    }

    func relocateHighlights(entryId: String) async throws {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        if canUseServer {
            let highlights = try await requireClient().relocateHighlights(entryId: entryId)
            guard session == sessionID else { return }
            try await sqliteStore.applyRelocatedHighlights(highlights)
            guard session == sessionID else { return }
            dataRevision += 1
        } else {
            _ = await syncTask?.value
            guard session == sessionID else { return }
            try await sqliteStore.stageHighlightRelocation(entryId: entryId)
            guard session == sessionID else { return }
            try await didChangeLocally()
        }
    }

    func refreshNote(_ note: EntryNote) async throws -> EntryNote? {
        guard !isChangingConnection, canUseServer else { throw AppError.offline }
        let session = sessionID
        let annotations = try await requireClient().listAnnotations(entryId: note.entryId)
        guard session == sessionID else { return nil }
        return annotations.notes.first { $0.id == note.id }
    }

    func prefetchOfflineNow() async throws {
        guard let syncEngine else { throw AppError.disconnected }
        do {
            try await startPrefetch(using: syncEngine).value
        } catch is CancellationError where !isOnline {
            throw AppError.offline
        }
    }

    func refreshCacheStats() async throws {
        guard let sqliteStore else { return }
        let stats = try await sqliteStore.cachedContentStats()
        let ops = try await sqliteStore.loadPendingOps()
        imageCacheBytes = try await imageCache?.totalBytes() ?? 0
        cachedEntriesCount = stats.cachedEntries
        pendingOpsCount = ops.count
        pendingOps = ops
    }

    func clearOfflineCache() async throws {
        _ = await syncTask?.value
        let prefetching = prefetchTask
        prefetching?.cancel()
        _ = await prefetching?.result
        try await sqliteStore?.clearCachedContent()
        try await imageCache?.clearAll()
        ImageMemoryCache.shared.clearAll()
        try await refreshCacheStats()
        dataRevision += 1
    }

    func retryPendingOps() async throws {
        guard isOnline, !authenticationExpired else { throw AppError.offline }
        _ = await syncTask?.value
        try await sqliteStore?.resetPendingOpFailures()
        await syncNow()
    }

    func discardPendingOp(id: String) async throws {
        _ = await syncTask?.value
        guard let sqliteStore, let op = try await sqliteStore.loadPendingOps().first(where: { $0.id == id }) else { return }
        let remote: EntryAnnotations?
        if let entryID = try await sqliteStore.annotationEntryID(for: op) {
            guard canUseServer else { throw AppError.offline }
            remote = try await requireClient().listAnnotations(entryId: entryID)
        } else {
            remote = nil
        }
        try await sqliteStore.discardPendingOp(op, remote: remote)
        try await refreshCacheStats()
        dataRevision += 1
        await syncNow()
    }

    func addSubscription(url: String, view: Int, category: String?, title: String?) async throws {
        try await requireClient().createSubscription(url: url, view: view, category: category, title: title)
        await syncNow()
    }

    func updateSubscription(id: String, title: String?, category: String?, view: Int) async throws {
        try await requireClient().updateSubscription(id: id, title: .some(title), category: .some(category), view: view)
        await syncNow()
    }

    func deleteSubscription(id: String) async throws {
        try await requireClient().deleteSubscription(id: id)
        await syncNow()
    }

    func becomeActive() async {
        isActive = true
        let wasAway = backgroundedAt.map { Date().timeIntervalSince($0) >= 2 } ?? false
        backgroundedAt = nil
        let hadBackgroundNetworkChange = networkChangedWhileInactive
        networkChangedWhileInactive = false
        guard !isBootstrapping else { return }
        if isOnline && !authenticationExpired, let creds = credentials {
            let canRoam = !creds.alternateURLs.isEmpty || ServerEndpointURL.isPrivateLANAddress(creds.baseURL)
            if !isConnected || hadBackgroundNetworkChange || (wasAway && canRoam) {
                _ = await probeAndSwitchEndpointIfNeeded(force: hadBackgroundNetworkChange || !isConnected)
            }
        }
        startSSE()
        _ = await syncNow(prefetchOffline: true)
        if canUseServer {
            Task { await refreshXStatus(silent: true) }
        }
    }

    func enterBackground() {
        isActive = false
        backgroundedAt = Date()
        networkChangeTask?.cancel()
        stopSSE()
    }

    private func networkPathChanged(online: Bool, fingerprint: String) async {
        guard fingerprint != lastNetworkFingerprint else { return }
        let isFirst = lastNetworkFingerprint == nil
        lastNetworkFingerprint = fingerprint
        isOnline = online
        if !online {
            networkChangeTask?.cancel()
            if !isFirst && !isActive { networkChangedWhileInactive = true }
            isConnected = false
            prefetchTask?.cancel()
            stopSSE()
            return
        }
        guard !isFirst else { return }
        guard isActive else {
            networkChangedWhileInactive = true
            return
        }
        networkChangeTask?.cancel()
        networkChangeTask = Task {
            do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
            guard !Task.isCancelled, isOnline, isActive, !isChangingConnection,
                  !authenticationExpired, credentials != nil else { return }
            lastAutoProbeFailedAt = nil
            let running = syncTask
            running?.cancel()
            prefetchTask?.cancel()
            stopSSE()
            _ = await running?.value
            guard !Task.isCancelled else { return }
            _ = await probeAndSwitchEndpointIfNeeded(force: true)
            guard !Task.isCancelled else { return }
            startSSE()
            _ = await syncNow()
        }
    }

    func startSSE() {
        guard !isChangingConnection, isActive, isOnline, !authenticationExpired,
              sseTask == nil, let credentials else { return }
        let session = sessionID
        let client = SSEClient(
            baseURL: credentials.baseURL, tokenProvider: { credentials.token },
            onUnauthorized: unauthorizedHandler(),
            onDisconnect: { [weak self] in
                Task { @MainActor in
                    guard let self, session == self.sessionID, self.credentials?.baseURL == credentials.baseURL,
                          self.sseTask != nil else { return }
                    self.sseConnected = false
                    if self.isActive && self.isOnline && !self.authenticationExpired {
                        if await self.probeAndSwitchEndpointIfNeeded(force: false), self.needsSync {
                            _ = self.runSync()
                        }
                    }
                }
            }
        )
        sseTask = Task {
            for await event in client.events() {
                guard !Task.isCancelled else { break }
                handleSSEEvent(event)
            }
            if !Task.isCancelled {
                sseConnected = false
                sseTask = nil
            }
        }
    }

    private func stopSSE() {
        sseTask?.cancel()
        sseTask = nil
        heartbeatTask?.cancel()
        eventSyncTask?.cancel()
        sseConnected = false
    }

    func handleSSEEvent(_ event: SSEEvent) {
        switch event {
        case .ready, .ping:
            sseConnected = true
            heartbeatTask?.cancel()
            heartbeatTask = Task {
                do { try await Task.sleep(for: .seconds(35)) } catch { return }
                sseConnected = false
                if await probeAndSwitchEndpointIfNeeded(force: false), needsSync {
                    _ = runSync()
                }
            }
            if event == .ready { scheduleEventSync() }
        case let .entriesUpdated(data):
            struct Update: Decodable { let entryIds: [String] }
            if !isChangingConnection, isOnline, !authenticationExpired, syncEngine != nil,
               let update = try? JSONDecoder().decode(Update.self, from: data), !update.entryIds.isEmpty {
                pendingReadStateIDs.formUnion(update.entryIds)
                _ = runSync()
            }
            scheduleEventSync()
        case .subscriptionsUpdated, .annotationsUpdated, .readingQueueUpdated, .vocabUpdated:
            scheduleEventSync()
        case let .translationProgress(progress):
            latestTranslationProgress = progress
        case .unknown:
            break
        }
    }

    private func scheduleEventSync() {
        eventSyncTask?.cancel()
        eventSyncTask = Task {
            do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
            await syncNow()
        }
    }

    private func unauthorizedHandler() -> @Sendable () -> Void {
        let id = sessionID
        let baseURL = credentials?.baseURL
        return { [weak self] in
            Task { @MainActor in
                guard let self, self.sessionID == id,
                      let current = self.credentials, current.baseURL == baseURL else { return }
                self.authenticationExpired = true
                self.isConnected = false
                self.stopSSE()
            }
        }
    }

    func articleCacheChanged() async throws {
        if let sqliteStore { cachedEntriesCount = try await sqliteStore.cachedContentStats().cachedEntries }
        dataRevision += 1
    }

    func report(_ error: Error) {
        guard !(error is CancellationError) else { return }
        errorBanner = Self.message(for: error)
    }

    static func message(for error: Error) -> String {
        switch error {
        case SuhuiAPIError.unauthorized: "密码或 Token 无效，或者登录已过期。"
        case SuhuiAPIError.invalidURL: "服务器地址无效。"
        case SuhuiAPIError.httpError(409, "NOTE_CONFLICT", _): "笔记已被修改。请刷新后重试。"
        case let SuhuiAPIError.forbidden(message): forbiddenMessage(message) ?? message
        case let SuhuiAPIError.httpError(403, code, message):
            forbiddenMessage(code) ?? forbiddenMessage(message) ?? message ?? "服务器返回 HTTP 403。"
        case let SuhuiAPIError.httpError(status, _, message): message ?? "服务器返回 HTTP \(status)。"
        case let SuhuiAPIError.networkError(message, _), let SuhuiAPIError.decodingError(message): message
        case let error as LocalTranslationError: error.localizedDescription
        case let error as OfflineDictionaryError: error.localizedDescription
        case let error as XSourceURLError: error.localizedDescription
        case let error as FSRSSchedulerError: error.localizedDescription
        case let error as SQLiteStore.StoreError: error.message
        default: error.localizedDescription
        }
    }

    private static func forbiddenMessage(_ value: String?) -> String? {
        switch value {
        case "REMOTE_AUTH_REQUIRED_FOR_TRANSLATION":
            "服务端未开启鉴权时禁止远程调用服务端翻译，建议在翻译配置中切换为「本机直连」。"
        case "REMOTE_AUTH_REQUIRED_FOR_X", "Authentication or direct local access is required for X routes":
            "当前服务端拒绝了该 X 接口请求。查看 X 评论请确保手机与 Mac 处于同一局域网直连（非反向代理），或先更新 Mac 桌面端；修改 X 登录凭据请在 Mac 桌面端操作或开启远程密码鉴权。"
        case "REMOTE_AUTH_REQUIRED_FOR_AI_EXPLAIN", "Authentication or direct local access is required for AI explain":
            "当前服务端拒绝了 AI 语境解析请求。请确保手机与 Mac 处于同一局域网直连（非反向代理），或开启服务端远程鉴权。"
        default: nil
        }
    }

    // MARK: - X Account, Lists & Replies

    var hasVisibleXSubscriptions: Bool {
        visibleSubscriptions.contains { sub in
            guard let fid = sub.feedId else { return false }
            if sub.view == 1 { return true }
            if let feed = feedsById[fid], XSourceURL.isXSourceURL(feed.url) { return true }
            return false
        }
    }

    var legacyDefaultXAccountToken: String? {
        XSourceURL.normalizeAccountId(primaryXAccountId ?? serverXAccounts.first?.accountId ?? preferences.legacyDefaultXAccountId)
    }

    func isSubscribedToXSource(_ sourceURL: String, accountId: String? = nil) -> Bool {
        guard let target = XSourceURL.parse(sourceURL) else { return false }
        let isLegacyOwner = accountId.flatMap(XSourceURL.normalizeAccountId) != nil
            && XSourceURL.normalizeAccountId(accountId) == legacyDefaultXAccountToken
        let legacy = isLegacyOwner ? XSourceURL.parse(target.unscopedURL) : nil
        return allSubscriptions.contains { subscription in
            guard let id = subscription.feedId, let source = XSourceURL.parse(feedsById[id]?.url) else {
                return false
            }
            if source.kind != .user && source.accountId == nil { return source == legacy }
            return source == target
        }
    }

    private func clearXAccountState() {
        serverXAccounts = []
        primaryXAccountId = nil
        xListsByAccount = [:]
        usesLegacyXSession = false
        xStatusRequestID = nil
        loadingXListAccounts = []
    }

    private func applyLegacyXStatus(_ status: XAccountStatus, allowEmptyOverwrite: Bool = false) {
        xStatusRequestID = nil
        usesLegacyXSession = true
        if status.state == .disconnected {
            serverXAccounts = allowEmptyOverwrite ? [] : preferences.knownXAccounts.map(\.asCachedAccountItem)
            primaryXAccountId = allowEmptyOverwrite ? nil : (preferences.legacyDefaultXAccountId ?? serverXAccounts.first?.accountId)
            if allowEmptyOverwrite { xListsByAccount = [:] }
        } else {
            // Old servers have no account ID. Keep the synthetic ID local to selection and caching.
            let id = status.accountId ?? status.userId ?? "__primary__"
            primaryXAccountId = id
            serverXAccounts = [XAccountItem(accountId: id, isPrimary: true, status: status)]
        }
        preferences.rememberXAccounts(
            status.state == .disconnected ? [] : serverXAccounts,
            legacyDefaultId: primaryXAccountId ?? serverXAccounts.first?.accountId,
            allowEmptyOverwrite: allowEmptyOverwrite
        )
    }

    private func applyXAccounts(_ response: XAccountsListResponse, allowEmptyOverwrite: Bool = false) {
        // A status read started before an account update must not undo it.
        xStatusRequestID = nil
        usesLegacyXSession = false
        if response.accounts.isEmpty && !allowEmptyOverwrite && !preferences.knownXAccounts.isEmpty {
            // Replica node without local X cookies: preserve cached cluster X accounts rather than wiping UI.
            serverXAccounts = preferences.knownXAccounts.map(\.asCachedAccountItem)
            primaryXAccountId = preferences.legacyDefaultXAccountId ?? serverXAccounts.first?.accountId
            return
        }
        serverXAccounts = response.accounts
        let primary = serverXAccounts.first { $0.accountId == response.primaryAccountId }
            ?? serverXAccounts.first(where: \.isPrimary) ?? serverXAccounts.first
        primaryXAccountId = primary?.accountId
        preferences.rememberXAccounts(
            serverXAccounts,
            legacyDefaultId: primaryXAccountId ?? serverXAccounts.first?.accountId,
            allowEmptyOverwrite: allowEmptyOverwrite
        )
        let ids = Set(serverXAccounts.map(\.accountId))
        xListsByAccount = xListsByAccount.filter { ids.contains($0.key) }
    }

    func refreshXStatus(silent: Bool = false) async {
        guard isOnline, !authenticationExpired, !isChangingConnection, credentials != nil else { return }
        let session = sessionID
        let requestID = UUID()
        xStatusRequestID = requestID
        defer { if xStatusRequestID == requestID { xStatusRequestID = nil } }
        do {
            let client = try requireClient()
            do {
                let response = try await client.listXAccounts()
                guard session == sessionID, xStatusRequestID == requestID else { return }
                applyXAccounts(response)
            } catch SuhuiAPIError.httpError(404, _, _) {
                guard session == sessionID, xStatusRequestID == requestID else { return }
                let status = try await client.getXStatus()
                guard session == sessionID, xStatusRequestID == requestID else { return }
                applyLegacyXStatus(status)
            }
        } catch {
            guard session == sessionID, xStatusRequestID == requestID else { return }
            if !silent { report(error) }
        }
    }

    @discardableResult
    func connectXSession(
        authToken: String,
        ct0: String,
        accountId: String? = nil,
        userId: String? = nil,
        userHandle: String? = nil,
        userName: String? = nil,
        userAvatar: String? = nil,
        setPrimary: Bool? = nil
    ) async throws -> XAccountStatus {
        guard canUseServer else { throw AppError.offline }
        let session = sessionID
        let status = try await requireClient().setXSession(
            authToken: authToken.trimmingCharacters(in: .whitespacesAndNewlines),
            ct0: ct0.trimmingCharacters(in: .whitespacesAndNewlines),
            accountId: usesLegacyXSession ? nil : accountId,
            userId: userId,
            userHandle: userHandle,
            userName: userName,
            userAvatar: userAvatar,
            setPrimary: setPrimary
        )
        guard session == sessionID else { return status }
        if let id = status.accountId ?? accountId { xListsByAccount[id] = nil }
        await refreshXStatus(silent: true)
        return status
    }

    func removeXAccount(accountId: String) async throws {
        guard canUseServer else { throw AppError.offline }
        let session = sessionID
        let client = try requireClient()
        if usesLegacyXSession {
            try await client.deleteXSession()
            guard session == sessionID else { return }
            applyLegacyXStatus(XAccountStatus(connected: false, state: .disconnected), allowEmptyOverwrite: true)
        } else {
            let response = try await client.removeXAccount(accountId: accountId)
            guard session == sessionID else { return }
            applyXAccounts(response, allowEmptyOverwrite: true)
        }
    }

    @discardableResult
    func loadXLists(accountId: String? = nil) async throws -> [XListSummary] {
        guard canUseServer else { throw AppError.offline }
        let session = sessionID
        let id = accountId ?? primaryXAccountId
        let key = id ?? "__primary__"
        loadingXListAccounts.insert(key)
        defer { if session == sessionID { loadingXListAccounts.remove(key) } }
        let lists = try await requireClient().listXLists(accountId: usesLegacyXSession ? nil : accountId)
        guard session == sessionID else { return lists }
        if let id, !serverXAccounts.contains(where: { $0.accountId == id }) { return lists }
        xListsByAccount[key] = lists
        return lists
    }

    func quickSubscribeX(sourceURL: String, title: String? = nil) async throws {
        guard canUseServer else { throw AppError.offline }
        try await addSubscription(url: sourceURL, view: 1, category: "X", title: title)
    }

    func loadCachedXReplies(entryId: String) async -> [XReplyItem] {
        guard let sqliteStore else { return [] }
        return (try? await sqliteStore.loadXReplies(entryId: entryId, orderByLikes: true)) ?? []
    }

    func loadServerCachedXReplies(entryId: String) async -> [XReplyItem] {
        guard !isChangingConnection, canUseServer else { return [] }
        let session = sessionID
        do {
            let remote = try await requireClient().getXEntryReplies(entryId: entryId, orderBy: "likes")
            guard session == sessionID, !Task.isCancelled, !remote.isEmpty else { return [] }
            guard let sqliteStore else { return remote }
            try await sqliteStore.replaceXReplies(entryId: entryId, replies: remote)
            let stored = try await sqliteStore.loadXReplies(entryId: entryId, orderByLikes: true)
            guard session == sessionID, !Task.isCancelled else { return [] }
            return stored.isEmpty ? remote : stored
        } catch {
            return []
        }
    }

    func fetchXReplies(entryId: String, force: Bool = false) async throws -> [XReplyItem] {
        guard !isChangingConnection else { throw AppError.disconnected }
        guard canUseServer else { throw AppError.offline }
        let session = sessionID
        let fetched = try await requireClient().fetchXEntryReplies(entryId: entryId, force: force)
        guard session == sessionID else { return fetched }
        if let sqliteStore {
            let stored = try await sqliteStore.replaceXReplies(entryId: entryId, replies: fetched)
            return try await sqliteStore.loadXReplies(entryId: entryId, orderByLikes: true).isEmpty
                ? stored
                : (try await sqliteStore.loadXReplies(entryId: entryId, orderByLikes: true))
        }
        return fetched
    }

    @discardableResult
    func blockXUser(screenName: String, accountId: String? = nil) async throws -> XBlockResult {
        guard !isChangingConnection else { throw AppError.disconnected }
        guard canUseServer else { throw AppError.offline }
        let session = sessionID
        let effectiveAccountId = usesLegacyXSession ? nil : accountId
        let result = try await requireClient().blockXUser(
            accountId: effectiveAccountId,
            screenName: screenName
        )
        guard session == sessionID else { return result }
        if !result.removedEntryIds.isEmpty, let sqliteStore {
            try await sqliteStore.deleteEntries(ids: result.removedEntryIds)
            guard session == sessionID else { return result }
            localMutationVersion += 1
            try await reloadSnapshot()
        }
        if session == sessionID, !isChangingConnection, isOnline, !authenticationExpired, syncEngine != nil {
            _ = runSync()
        }
        return result
    }

    // MARK: - Offline Dictionary Packs

    var isEnglishDictionaryInstalled: Bool {
        dictionaryPacks.first(where: { $0.lang == "en" })?.installed == true
    }

    func refreshDictionaryPacks() async {
        do {
            dictionaryPacks = try await dictionaryStore.listPacks()
        } catch {
            dictionaryError = Self.message(for: error)
        }
    }

    func downloadDictionaryPack(lang: String = "en") {
        let normalized = EnglishTokenizer.normalizeLanguageCode(lang)
        guard !dictionaryDownloadingLangs.contains(normalized) else { return }
        dictionaryError = nil
        dictionaryDownloadingLangs.insert(normalized)
        dictionaryDownloadProgress[normalized] = 0.0
        let store = dictionaryStore
        let onProgress: @Sendable (Double) -> Void = { [weak self] progress in
            Task { @MainActor in
                self?.dictionaryDownloadProgress[normalized] = progress
            }
        }
        dictionaryDownloadTasks[normalized] = Task {
            defer {
                dictionaryDownloadingLangs.remove(normalized)
                dictionaryDownloadProgress.removeValue(forKey: normalized)
                dictionaryDownloadTasks.removeValue(forKey: normalized)
            }
            do {
                _ = try await store.downloadPack(lang: normalized, onProgress: onProgress)
                await refreshDictionaryPacks()
            } catch is CancellationError {
                await refreshDictionaryPacks()
            } catch {
                dictionaryError = Self.message(for: error)
                await refreshDictionaryPacks()
            }
        }
    }

    func cancelDictionaryDownload(lang: String = "en") {
        let normalized = EnglishTokenizer.normalizeLanguageCode(lang)
        dictionaryDownloadTasks[normalized]?.cancel()
    }

    func removeDictionaryPack(lang: String = "en") async throws {
        let normalized = EnglishTokenizer.normalizeLanguageCode(lang)
        dictionaryError = nil
        _ = try await dictionaryStore.removePack(lang: normalized)
        await refreshDictionaryPacks()
    }

    func lookupOfflineWord(_ word: String, lang: String = "en") async -> DictionaryEntry? {
        try? await dictionaryStore.lookup(word, lang: lang)
    }

    func lookupOfflineLemma(_ word: String, lang: String = "en") async -> String {
        if let resolved = try? await dictionaryStore.lookupLemma(word, lang: lang), !resolved.isEmpty {
            return resolved
        }
        let normalized = EnglishTokenizer.shared.normalize(word)
        let fallback = EnglishTokenizer.shared.lemmatize(normalized)
        return fallback.isEmpty ? word.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : fallback
    }

    // MARK: - Vocabulary Notebook CRUD & Sync

    func reloadVocabState() async {
        guard let sqliteStore else { return }
        try? await reloadVocabCache(using: sqliteStore)
    }

    private func reloadVocabCache(using store: SQLiteStore) async throws {
        let list = try await store.loadVocabList(limit: 500, offset: 0)
        let due = try await store.loadDueVocabItems(limit: 200, includeNew: true)
        activeVocabItems = list.items.filter { $0.status != .mastered }.map(\.item)
        vocabDueCount = due.count
        vocabRevision += 1
    }

    @discardableResult
    func saveVocabWithContext(
        term: String,
        lemma: String? = nil,
        lang: String = "en",
        phonetic: String? = nil,
        dictSummary: String? = nil,
        aiNote: String? = nil,
        entryId: String? = nil,
        source: VocabContextSource = .rss,
        sentence: String? = nil,
        translation: String? = nil,
        quote: String? = nil,
        prefix: String = "",
        suffix: String = "",
        startOffset: Int? = nil,
        endOffset: Int? = nil
    ) async throws -> VocabItem {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        let cleanedTerm = term.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanedTerm.isEmpty else {
            throw AppError.emptyVocabTerm
        }
        let normalizedLang = EnglishTokenizer.normalizeLanguageCode(lang)
        let resolvedLemma: String
        if let lemma, !lemma.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            resolvedLemma = lemma.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        } else if normalizedLang == "en" {
            resolvedLemma = await lookupOfflineLemma(cleanedTerm, lang: normalizedLang)
        } else {
            resolvedLemma = cleanedTerm.lowercased()
        }
        let now = Int64(Date().timeIntervalSince1970 * 1_000)
        let upsertInput = VocabUpsertInput(
            lang: normalizedLang,
            term: cleanedTerm,
            lemma: resolvedLemma,
            phonetic: phonetic?.subscriptionField,
            dictSummary: dictSummary?.subscriptionField,
            aiNote: aiNote?.subscriptionField,
            now: now
        )

        let existingLocal = try await sqliteStore.loadVocabItem(lang: normalizedLang, lemma: resolvedLemma)
        let hasPendingForLemma = existingLocal.map { existing in
            pendingOps.contains { $0.vocabID == existing.id }
        } ?? false

        let savedItem: VocabItem
        var usedOffline = false
        if canUseServer && !hasPendingForLemma {
            do {
                let remote = try await requireClient().upsertVocab(upsertInput)
                guard session == sessionID else { return remote }
                savedItem = try await sqliteStore.upsertVocabItem(
                    VocabUpsertInput(
                        id: remote.id,
                        lang: remote.lang,
                        term: remote.term,
                        lemma: remote.lemma,
                        phonetic: remote.phonetic,
                        dictSummary: remote.dictSummary,
                        aiNote: remote.aiNote,
                        status: remote.status,
                        reviewCount: remote.reviewCount,
                        reviewState: remote.reviewState,
                        dueAt: remote.dueAt,
                        lastReviewedAt: remote.lastReviewedAt,
                        now: remote.updatedAt
                    ),
                    enqueue: false
                )
            } catch SuhuiAPIError.networkError {
                usedOffline = true
                savedItem = try await sqliteStore.stageVocabUpsert(upsertInput)
            }
        } else {
            usedOffline = true
            savedItem = try await sqliteStore.stageVocabUpsert(upsertInput)
        }

        if let entryId,
           let cleanedSentence = sentence?.trimmingCharacters(in: .whitespacesAndNewlines),
           !cleanedSentence.isEmpty {
            let cleanedQuote = (quote?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? cleanedTerm
            let contextInput = VocabContextAttachInput(
                vocabId: savedItem.id,
                entryId: entryId,
                source: source,
                sentence: cleanedSentence,
                translation: translation?.subscriptionField,
                quote: cleanedQuote,
                prefix: prefix,
                suffix: suffix,
                startOffset: startOffset,
                endOffset: endOffset,
                now: now
            )
            if !usedOffline && canUseServer {
                do {
                    let remoteCtx = try await requireClient().attachVocabContext(vocabId: savedItem.id, input: contextInput)
                    guard session == sessionID else { return savedItem }
                    try await sqliteStore.attachVocabContext(
                        VocabContextAttachInput(
                            id: remoteCtx.id,
                            vocabId: remoteCtx.vocabId,
                            entryId: remoteCtx.entryId,
                            source: remoteCtx.source,
                            sentence: remoteCtx.sentence,
                            translation: remoteCtx.translation,
                            quote: remoteCtx.quote,
                            prefix: remoteCtx.prefix,
                            suffix: remoteCtx.suffix,
                            startOffset: remoteCtx.startOffset,
                            endOffset: remoteCtx.endOffset,
                            now: remoteCtx.updatedAt
                        ),
                        enqueue: false
                    )
                } catch SuhuiAPIError.networkError {
                    usedOffline = true
                    _ = try await sqliteStore.stageVocabContextAttach(contextInput)
                }
            } else {
                _ = try await sqliteStore.stageVocabContextAttach(contextInput)
            }
        }

        guard session == sessionID else { return savedItem }
        if usedOffline {
            try await didChangeLocally()
        } else {
            try await reloadVocabCache(using: sqliteStore)
            dataRevision += 1
        }
        return savedItem
    }

    @discardableResult
    func attachVocabContext(
        vocabId: String,
        entryId: String,
        source: VocabContextSource,
        sentence: String,
        translation: String? = nil,
        quote: String,
        prefix: String = "",
        suffix: String = "",
        startOffset: Int? = nil,
        endOffset: Int? = nil
    ) async throws -> VocabContext {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        let now = Int64(Date().timeIntervalSince1970 * 1_000)
        let input = VocabContextAttachInput(
            vocabId: vocabId,
            entryId: entryId,
            source: source,
            sentence: sentence,
            translation: translation?.subscriptionField,
            quote: quote,
            prefix: prefix,
            suffix: suffix,
            startOffset: startOffset,
            endOffset: endOffset,
            now: now
        )
        let hasPendingForItem = pendingOps.contains { $0.vocabID == vocabId }
        if canUseServer && !hasPendingForItem {
            do {
                let remote = try await requireClient().attachVocabContext(vocabId: vocabId, input: input)
                guard session == sessionID else { return remote }
                let stored = try await sqliteStore.attachVocabContext(
                    VocabContextAttachInput(
                        id: remote.id,
                        vocabId: remote.vocabId,
                        entryId: remote.entryId,
                        source: remote.source,
                        sentence: remote.sentence,
                        translation: remote.translation,
                        quote: remote.quote,
                        prefix: remote.prefix,
                        suffix: remote.suffix,
                        startOffset: remote.startOffset,
                        endOffset: remote.endOffset,
                        now: remote.updatedAt
                    ),
                    enqueue: false
                )
                try await reloadVocabCache(using: sqliteStore)
                dataRevision += 1
                return stored
            } catch SuhuiAPIError.networkError {
                // Fall through to offline queue
            }
        }
        let staged = try await sqliteStore.stageVocabContextAttach(input)
        guard session == sessionID else { return staged }
        try await didChangeLocally()
        return staged
    }

    @discardableResult
    func updateVocabItem(id: String, patch: VocabUpdateInput) async throws -> VocabItem? {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        let hasPending = pendingOps.contains { $0.vocabID == id }
        if canUseServer && !hasPending {
            do {
                let remote = try await requireClient().updateVocab(id: id, patch: patch)
                guard session == sessionID else { return remote }
                let stored = try await sqliteStore.updateVocabItem(
                    id: remote.id,
                    patch: VocabUpdateInput(
                        term: remote.term,
                        phonetic: .some(remote.phonetic),
                        dictSummary: .some(remote.dictSummary),
                        aiNote: .some(remote.aiNote),
                        status: remote.status,
                        reviewCount: remote.reviewCount,
                        reviewState: .some(remote.reviewState),
                        dueAt: .some(remote.dueAt),
                        lastReviewedAt: .some(remote.lastReviewedAt),
                        updatedAt: remote.updatedAt
                    ),
                    enqueue: false
                )
                try await reloadVocabCache(using: sqliteStore)
                dataRevision += 1
                return stored ?? remote
            } catch SuhuiAPIError.networkError {
                // Fall through to offline queue
            }
        }
        let staged = try await sqliteStore.stageVocabUpdate(id: id, patch: patch)
        guard session == sessionID else { return staged }
        try await didChangeLocally()
        return staged
    }

    @discardableResult
    func reviewVocabItem(id: String, rating: VocabReviewRating) async throws -> VocabItem? {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        let now = Int64(Date().timeIntervalSince1970 * 1_000)
        let hasPending = pendingOps.contains { $0.vocabID == id }
        if canUseServer && !hasPending {
            do {
                let remote = try await requireClient().reviewVocab(id: id, rating: rating, reviewedAt: now)
                guard session == sessionID else { return remote }
                let stored = try await sqliteStore.updateVocabItem(
                    id: remote.id,
                    patch: VocabUpdateInput(
                        status: remote.status,
                        reviewCount: remote.reviewCount,
                        reviewState: .some(remote.reviewState),
                        dueAt: .some(remote.dueAt),
                        lastReviewedAt: .some(remote.lastReviewedAt),
                        updatedAt: remote.updatedAt
                    ),
                    enqueue: false
                )
                try await reloadVocabCache(using: sqliteStore)
                dataRevision += 1
                return stored ?? remote
            } catch SuhuiAPIError.networkError {
                // Fall through to offline queue
            }
        }
        let staged = try await sqliteStore.stageVocabReview(id: id, rating: rating, now: now)
        guard session == sessionID else { return staged }
        try await didChangeLocally()
        return staged
    }

    func deleteVocabItem(id: String) async throws {
        guard !isChangingConnection, let sqliteStore else { throw AppError.disconnected }
        let session = sessionID
        let hasPending = pendingOps.contains { $0.vocabID == id }
        if canUseServer && !hasPending {
            do {
                try await requireClient().deleteVocab(id: id)
                guard session == sessionID else { return }
                _ = try await sqliteStore.deleteVocabItem(id: id, enqueue: false)
                try await reloadVocabCache(using: sqliteStore)
                dataRevision += 1
                return
            } catch SuhuiAPIError.networkError {
                // Fall through to offline queue
            }
        }
        _ = try await sqliteStore.stageVocabDelete(id: id)
        guard session == sessionID else { return }
        try await didChangeLocally()
    }

    func explainVocabInContext(
        term: String,
        sentence: String,
        paragraph: String? = nil,
        lang: String = "en"
    ) async throws -> AiContextExplanation {
        guard canUseServer else { throw AppError.offline }
        let input = AiContextExplanationInput(
            term: term,
            sentence: sentence,
            paragraph: paragraph,
            lang: EnglishTokenizer.normalizeLanguageCode(lang),
            targetLanguage: preferences.defaultTranslationLanguage.rawValue
        )
        return try await requireClient().explainVocabInContext(input)
    }
}
