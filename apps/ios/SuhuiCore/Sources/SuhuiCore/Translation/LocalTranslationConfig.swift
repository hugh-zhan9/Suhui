import Foundation
import Security

public enum TranslationExecutionMode: String, Codable, Sendable, CaseIterable {
    case local
    case server
}

public enum LocalTranslationProviderKind: String, Codable, Sendable, CaseIterable {
    case openAICompatible = "openai-compatible"
    case deepl = "deepl"
}

public enum LocalTranslationAPIProtocol: String, Codable, Sendable, CaseIterable {
    case chatCompletions = "chat-completions"
    case responses = "responses"
}

public struct LocalTranslationProfile: Codable, Sendable, Equatable, Identifiable {
    public static let defaultOpenAIBaseURL = "https://api.openai.com/v1"
    public static let defaultOpenAIModel = "gpt-4.1-mini"
    public static let defaultDeepLBaseURL = "https://api-free.deepl.com"

    public var id: String
    public var name: String
    public var enabled: Bool
    public var provider: LocalTranslationProviderKind
    public var baseUrl: String
    public var apiKey: String
    public var model: String
    public var apiProtocol: LocalTranslationAPIProtocol

    public init(
        id: String = UUID().uuidString,
        name: String = "",
        enabled: Bool = true,
        provider: LocalTranslationProviderKind = .openAICompatible,
        baseUrl: String? = nil,
        apiKey: String = "",
        model: String? = nil,
        apiProtocol: LocalTranslationAPIProtocol = .chatCompletions
    ) {
        self.id = id
        self.name = name
        self.enabled = enabled
        self.provider = provider
        self.baseUrl = baseUrl ?? (provider == .deepl ? Self.defaultDeepLBaseURL : Self.defaultOpenAIBaseURL)
        self.apiKey = apiKey
        self.model = model ?? (provider == .deepl ? "" : Self.defaultOpenAIModel)
        self.apiProtocol = apiProtocol
    }

    public static func defaultOpenAI(
        id: String = UUID().uuidString,
        name: String = "",
        baseUrl: String = defaultOpenAIBaseURL,
        apiKey: String = "",
        model: String = defaultOpenAIModel,
        apiProtocol: LocalTranslationAPIProtocol = .chatCompletions,
        enabled: Bool = true
    ) -> LocalTranslationProfile {
        LocalTranslationProfile(
            id: id,
            name: name,
            enabled: enabled,
            provider: .openAICompatible,
            baseUrl: baseUrl,
            apiKey: apiKey,
            model: model,
            apiProtocol: apiProtocol
        )
    }

    public static func defaultDeepL(
        id: String = UUID().uuidString,
        name: String = "",
        baseUrl: String = defaultDeepLBaseURL,
        apiKey: String = "",
        enabled: Bool = true
    ) -> LocalTranslationProfile {
        LocalTranslationProfile(
            id: id,
            name: name,
            enabled: enabled,
            provider: .deepl,
            baseUrl: baseUrl,
            apiKey: apiKey,
            model: "",
            apiProtocol: .chatCompletions
        )
    }

    public var isValid: Bool {
        let trimmedBase = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedBase.isEmpty, !trimmedKey.isEmpty else { return false }
        switch provider {
        case .deepl:
            return true
        case .openAICompatible:
            return !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    public var isActive: Bool { enabled && isValid }

    public var displayName: String {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedName.isEmpty { return trimmedName }
        switch provider {
        case .deepl:
            return "DeepL"
        case .openAICompatible:
            let trimmedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmedModel.isEmpty ? "OpenAI 兼容" : trimmedModel
        }
    }

    public var hostSummary: String {
        let trimmed = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        if let url = URL(string: trimmed), let host = url.host, !host.isEmpty {
            if let port = url.port { return "\(host):\(port)" }
            return host
        }
        return trimmed
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, enabled, provider, baseUrl, apiKey, model, apiProtocol
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedProvider = try container.decodeIfPresent(LocalTranslationProviderKind.self, forKey: .provider)
            ?? .openAICompatible
        id = try container.decodeIfPresent(String.self, forKey: .id) ?? UUID().uuidString
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        provider = decodedProvider
        baseUrl = try container.decodeIfPresent(String.self, forKey: .baseUrl)
            ?? (decodedProvider == .deepl ? Self.defaultDeepLBaseURL : Self.defaultOpenAIBaseURL)
        apiKey = try container.decodeIfPresent(String.self, forKey: .apiKey) ?? ""
        model = try container.decodeIfPresent(String.self, forKey: .model)
            ?? (decodedProvider == .deepl ? "" : Self.defaultOpenAIModel)
        apiProtocol = try container.decodeIfPresent(LocalTranslationAPIProtocol.self, forKey: .apiProtocol)
            ?? .chatCompletions
    }
}

public struct LocalTranslationConfig: Codable, Sendable, Equatable {
    public var executionMode: TranslationExecutionMode
    public var profiles: [LocalTranslationProfile]

    public init(
        executionMode: TranslationExecutionMode = .local,
        profiles: [LocalTranslationProfile] = []
    ) {
        self.executionMode = executionMode
        self.profiles = profiles
    }

    public var activeProfiles: [LocalTranslationProfile] {
        profiles.filter(\.isActive)
    }

    public var isLocallyConfigured: Bool {
        !activeProfiles.isEmpty
    }

    public var activeSummary: String {
        let active = activeProfiles
        guard let first = active.first else { return "未配置" }
        if active.count == 1 { return first.displayName }
        return "\(first.displayName) (+\(active.count - 1) 备用)"
    }

    private enum CodingKeys: String, CodingKey {
        case executionMode, profiles
    }

    private enum LegacyCodingKeys: String, CodingKey {
        case provider, deepl, openAICompatible
    }

    private struct LegacyDeepL: Decodable {
        let baseUrl: String?
        let apiKey: String?
    }

    private struct LegacyOpenAI: Decodable {
        let baseUrl: String?
        let apiKey: String?
        let model: String?
        let apiProtocol: LocalTranslationAPIProtocol?
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        executionMode = try container.decodeIfPresent(TranslationExecutionMode.self, forKey: .executionMode) ?? .local
        if let decodedProfiles = try container.decodeIfPresent([LocalTranslationProfile].self, forKey: .profiles) {
            profiles = decodedProfiles
            return
        }

        // Migrate single-slot legacy config JSON cleanly into ordered profiles.
        let legacy = try decoder.container(keyedBy: LegacyCodingKeys.self)
        let preferredProvider = try legacy.decodeIfPresent(LocalTranslationProviderKind.self, forKey: .provider)
            ?? .openAICompatible
        let legacyOpenAI = try legacy.decodeIfPresent(LegacyOpenAI.self, forKey: .openAICompatible)
        let legacyDeepL = try legacy.decodeIfPresent(LegacyDeepL.self, forKey: .deepl)

        var migrated: [LocalTranslationProfile] = []
        if let openAI = legacyOpenAI,
           let key = openAI.apiKey?.trimmingCharacters(in: .whitespacesAndNewlines),
           !key.isEmpty {
            migrated.append(.defaultOpenAI(
                baseUrl: openAI.baseUrl ?? LocalTranslationProfile.defaultOpenAIBaseURL,
                apiKey: key,
                model: openAI.model ?? LocalTranslationProfile.defaultOpenAIModel,
                apiProtocol: openAI.apiProtocol ?? .chatCompletions
            ))
        }
        if let deepl = legacyDeepL,
           let key = deepl.apiKey?.trimmingCharacters(in: .whitespacesAndNewlines),
           !key.isEmpty {
            let profile = LocalTranslationProfile.defaultDeepL(
                baseUrl: deepl.baseUrl ?? LocalTranslationProfile.defaultDeepLBaseURL,
                apiKey: key
            )
            if preferredProvider == .deepl {
                migrated.insert(profile, at: 0)
            } else {
                migrated.append(profile)
            }
        }
        profiles = migrated
    }
}

public protocol LocalTranslationConfigStoring: Sendable {
    func load() throws -> LocalTranslationConfig?
    func save(_ config: LocalTranslationConfig) throws
    func clear() throws
}

public struct KeychainTranslationConfigStore: LocalTranslationConfigStoring {
    public struct KeychainError: Error, Sendable, Equatable, LocalizedError {
        public let status: OSStatus

        public var errorDescription: String? {
            "钥匙串读写失败（状态码 \(status)）。"
        }
    }

    private let service: String
    private let account: String

    public init(service: String = "io.suhui.ios", account: String = "local-translation-config") {
        self.service = service
        self.account = account
    }

    public func load() throws -> LocalTranslationConfig? {
        var query = identity
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        try check(status)
        guard let data = result as? Data else { throw KeychainError(status: errSecDecode) }
        return try JSONDecoder().decode(LocalTranslationConfig.self, from: data)
    }

    public func save(_ config: LocalTranslationConfig) throws {
        let data = try JSONEncoder().encode(config)
        var item = identity
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        if status == errSecDuplicateItem {
            try check(SecItemUpdate(identity as CFDictionary, [kSecValueData: data] as CFDictionary))
        } else {
            try check(status)
        }
    }

    public func clear() throws {
        let status = SecItemDelete(identity as CFDictionary)
        if status != errSecItemNotFound { try check(status) }
    }

    private var identity: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private func check(_ status: OSStatus) throws {
        if status != errSecSuccess { throw KeychainError(status: status) }
    }
}

public final class InMemoryTranslationConfigStore: LocalTranslationConfigStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var config: LocalTranslationConfig?

    public init(_ config: LocalTranslationConfig? = nil) {
        self.config = config
    }

    public func load() -> LocalTranslationConfig? {
        lock.withLock { config }
    }

    public func save(_ config: LocalTranslationConfig) {
        lock.withLock { self.config = config }
    }

    public func clear() {
        lock.withLock { config = nil }
    }
}
