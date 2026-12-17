import Foundation
import Security

public protocol CredentialsStoring: Sendable {
    func load() throws -> ServerCredentials?
    func save(_ credentials: ServerCredentials) throws
    func clear() throws
}

public struct KeychainCredentialsStore: CredentialsStoring {
    public struct KeychainError: Error, Sendable, Equatable {
        public let status: OSStatus
    }

    private let service: String
    private let account: String

    public init(service: String = "io.suhui.core", account: String = "server") {
        self.service = service
        self.account = account
    }

    public func load() throws -> ServerCredentials? {
        var query = identity
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        try check(status)
        guard let data = result as? Data else { throw KeychainError(status: errSecDecode) }
        return try JSONDecoder().decode(ServerCredentials.self, from: data)
    }

    public func save(_ credentials: ServerCredentials) throws {
        let data = try JSONEncoder().encode(credentials)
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

public final class InMemoryCredentialsStore: CredentialsStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var credentials: ServerCredentials?

    public init(_ credentials: ServerCredentials? = nil) {
        self.credentials = credentials
    }

    public func load() -> ServerCredentials? {
        lock.withLock { credentials }
    }

    public func save(_ credentials: ServerCredentials) {
        lock.withLock { self.credentials = credentials }
    }

    public func clear() {
        lock.withLock { credentials = nil }
    }
}
