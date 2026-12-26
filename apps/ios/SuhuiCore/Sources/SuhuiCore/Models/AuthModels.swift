import Foundation
import Network

public enum ServerEndpointURL {
    public static func normalize(_ raw: String) -> URL? {
        guard var components = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              host.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              components.user == nil, components.password == nil else { return nil }
        if components.rangeOfPort != nil {
            guard let port = components.port, (1...65535).contains(port) else { return nil }
        }
        components.scheme = scheme
        components.host = host.lowercased()
        components.query = nil
        components.fragment = nil
        while components.percentEncodedPath.hasSuffix("/") { components.percentEncodedPath.removeLast() }
        return components.url
    }

    public static func normalize(_ url: URL) -> URL? {
        normalize(url.absoluteString)
    }

    public static func parseUserInput(_ raw: String) -> URL? {
        let address = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !address.isEmpty else { return nil }
        if address.contains("://") { return normalize(address) }

        let authority = address.prefix { !"/?#".contains($0) }
        if IPv6Address(String(authority)) != nil {
            return normalize("http://[\(authority)]\(address.dropFirst(authority.count))")
        }
        if authority.hasPrefix("["), let end = authority.firstIndex(of: "]"),
           IPv6Address(String(authority[authority.index(after: authority.startIndex)..<end])) != nil {
            return normalize("http://\(address)")
        }

        let host = authority.prefix { $0 != ":" }.lowercased()
        let scheme = IPv4Address(host) != nil || host == "localhost" || host.hasSuffix(".local") ? "http" : "https"
        return normalize("\(scheme)://\(address)")
    }

    public static func deduplicate(_ urls: [URL]) -> [URL] {
        var seen = Set<URL>()
        return urls.compactMap { normalize($0) }.filter { seen.insert($0).inserted }
    }

    public static func isTailscaleAddress(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        if host.hasSuffix(".ts.net") { return true }
        guard let octets = IPv4Address(host)?.rawValue else { return false }
        return octets[0] == 100 && (64...127).contains(octets[1])
    }

    public static func isPrivateLANAddress(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        if host == "localhost" || host.hasSuffix(".local") { return true }
        guard let octets = IPv4Address(host)?.rawValue else { return false }
        return octets[0] == 10 || (octets[0] == 192 && octets[1] == 168)
            || (octets[0] == 172 && (16...31).contains(octets[1]))
    }
}

public struct AuthStatus: Codable, Sendable, Equatable {
    public let required: Bool
    public let passwordLogin: Bool
    public let staticToken: Bool
    public let authenticated: Bool

    public init(required: Bool, passwordLogin: Bool, staticToken: Bool, authenticated: Bool) {
        self.required = required
        self.passwordLogin = passwordLogin
        self.staticToken = staticToken
        self.authenticated = authenticated
    }
}

public struct LoginResponse: Codable, Sendable, Equatable {
    public let token: String
    public let sessionId: String
    public let expiresAt: Int64

    public init(token: String, sessionId: String, expiresAt: Int64) {
        self.token = token
        self.sessionId = sessionId
        self.expiresAt = expiresAt
    }
}

public struct PairingClaimResponse: Codable, Sendable, Equatable {
    public let token: String?
    public let sessionId: String?
    public let expiresAt: Int64?
}

public struct PairingPayload: Sendable, Equatable {
    public let baseURL: URL
    public let code: String?
    public let token: String?

    public static func parse(_ raw: String) -> PairingPayload? {
        guard let link = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              link.scheme?.lowercased() == "suhui", link.host?.lowercased() == "pair",
              link.path.isEmpty, link.user == nil, link.password == nil, link.port == nil,
              let items = link.queryItems,
              let address = items.first(where: { $0.name == "url" })?.value,
              var server = URLComponents(string: address, encodingInvalidCharacters: false),
              let scheme = server.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = server.host, !host.isEmpty, host.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              server.user == nil, server.password == nil,
              server.port.map({ (1...65535).contains($0) }) ?? true else { return nil }

        server.scheme = scheme
        server.host = host.lowercased()
        server.query = nil
        server.fragment = nil
        while server.percentEncodedPath.hasSuffix("/") { server.percentEncodedPath.removeLast() }
        guard let baseURL = server.url else { return nil }

        func credential(_ name: String) -> String? {
            guard let value = items.first(where: { $0.name == name })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
            return value
        }

        return PairingPayload(baseURL: baseURL, code: credential("code"), token: credential("token"))
    }
}

public struct SseTicket: Codable, Sendable, Equatable {
    public let ticket: String
    public let expiresAt: Int64

    public init(ticket: String, expiresAt: Int64) {
        self.ticket = ticket
        self.expiresAt = expiresAt
    }
}

public struct ServerCredentials: Codable, Sendable, Equatable {
    public let baseURL: URL
    public let token: String?
    public let sessionId: String?
    public let alternateURLs: [URL]
    public let serverId: String?

    public init(
        baseURL: URL, token: String? = nil, sessionId: String? = nil,
        alternateURLs: [URL] = [], serverId: String? = nil
    ) {
        let normalizedBaseURL = ServerEndpointURL.normalize(baseURL) ?? baseURL
        self.baseURL = normalizedBaseURL
        self.token = token
        self.sessionId = sessionId
        self.alternateURLs = ServerEndpointURL.deduplicate(alternateURLs).filter { $0 != normalizedBaseURL }
        self.serverId = serverId
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            baseURL: try values.decode(URL.self, forKey: .baseURL),
            token: try values.decodeIfPresent(String.self, forKey: .token),
            sessionId: try values.decodeIfPresent(String.self, forKey: .sessionId),
            alternateURLs: try values.decodeIfPresent([URL].self, forKey: .alternateURLs) ?? [],
            serverId: try values.decodeIfPresent(String.self, forKey: .serverId)
        )
    }

    public var allURLs: [URL] {
        ServerEndpointURL.deduplicate([baseURL] + alternateURLs)
    }

    public func mergingServerCapabilities(_ capabilities: ServerCapabilities) -> ServerCredentials {
        switchingBaseURL(to: baseURL, capabilities: capabilities)
    }

    public func switchingBaseURL(to newBaseURL: URL, capabilities: ServerCapabilities? = nil) -> ServerCredentials {
        let discovered = capabilities?.endpoints?.compactMap { ServerEndpointURL.normalize($0) } ?? []
        return .init(
            baseURL: newBaseURL, token: token, sessionId: sessionId,
            alternateURLs: [baseURL] + alternateURLs + discovered, serverId: capabilities?.serverId ?? serverId
        )
    }

    public func addingAlternateURL(_ url: URL) -> ServerCredentials {
        guard let normalized = ServerEndpointURL.normalize(url), normalized != baseURL else { return self }
        return .init(baseURL: baseURL, token: token, sessionId: sessionId,
                     alternateURLs: alternateURLs + [normalized], serverId: serverId)
    }

    public func removingAlternateURL(_ url: URL) -> ServerCredentials {
        let normalized = ServerEndpointURL.normalize(url)
        return .init(baseURL: baseURL, token: token, sessionId: sessionId,
                     alternateURLs: alternateURLs.filter { $0 != normalized }, serverId: serverId)
    }
}

public struct ServerCapabilities: Codable, Sendable, Equatable {
    public let auth: String
    public let passwordLogin: Bool
    public let search: Bool
    public let translation: Bool
    public let annotationsLibrary: Bool
    public let offlineSync: Bool
    public let feedHistory: Bool
    public let desktopHosted: Bool
    public let pdfExport: Bool
    public let serverId: String?
    public let endpoints: [String]?
    public let nodeId: String?
    public let replicaLagMs: Int64?

    public init(
        auth: String,
        passwordLogin: Bool,
        search: Bool,
        translation: Bool,
        annotationsLibrary: Bool,
        offlineSync: Bool,
        feedHistory: Bool,
        desktopHosted: Bool,
        pdfExport: Bool,
        serverId: String? = nil,
        endpoints: [String]? = nil,
        nodeId: String? = nil,
        replicaLagMs: Int64? = nil
    ) {
        self.auth = auth
        self.passwordLogin = passwordLogin
        self.search = search
        self.translation = translation
        self.annotationsLibrary = annotationsLibrary
        self.offlineSync = offlineSync
        self.feedHistory = feedHistory
        self.desktopHosted = desktopHosted
        self.pdfExport = pdfExport
        self.serverId = serverId
        self.endpoints = endpoints
        self.nodeId = nodeId
        self.replicaLagMs = replicaLagMs
    }
}
