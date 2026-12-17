import Foundation
import Network

public struct DiscoveredServer: Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let url: URL
    public let authRequired: Bool?
}

public struct LocalServerBrowser: Sendable {
    public init() {}

    public func discover() -> AsyncStream<[DiscoveredServer]> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let discovery = Discovery(continuation)
            continuation.onTermination = { _ in discovery.cancel() }
            discovery.start()
        }
    }

    // Browser callbacks, resolution callbacks and all mutable discovery state use this serial queue.
    private final class Discovery: @unchecked Sendable {
        private let queue = DispatchQueue(label: "io.suhui.ios.discovery")
        private let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_suhui._tcp", domain: "local."),
                                        using: .tcp)
        private let continuation: AsyncStream<[DiscoveredServer]>.Continuation
        private var results: Set<NWBrowser.Result> = []
        private var connections: [NWEndpoint: NWConnection] = [:]
        private var urls: [NWEndpoint: URL] = [:]
        private var lastServers: [DiscoveredServer] = []

        init(_ continuation: AsyncStream<[DiscoveredServer]>.Continuation) {
            self.continuation = continuation
        }

        func start() {
            browser.browseResultsChangedHandler = { [weak self] results, _ in self?.update(results) }
            browser.stateUpdateHandler = { [weak self] state in
                if case .failed = state { self?.continuation.finish() }
            }
            browser.start(queue: queue)
        }

        func cancel() {
            queue.async {
                self.browser.cancel()
                for connection in self.connections.values {
                    connection.cancel()
                }
                self.connections.removeAll()
            }
        }

        private func update(_ results: Set<NWBrowser.Result>) {
            let previous = Set(self.results.map(\.endpoint))
            let current = Set(results.map(\.endpoint))
            self.results = results
            for endpoint in previous.subtracting(current) {
                connections.removeValue(forKey: endpoint)?.cancel()
                urls.removeValue(forKey: endpoint)
            }
            for endpoint in current where urls[endpoint] == nil && connections[endpoint] == nil {
                if case .service = endpoint { resolve(endpoint) }
            }
            publish()
        }

        private func resolve(_ endpoint: NWEndpoint) {
            let connection = NWConnection(to: endpoint, using: .tcp)
            connections[endpoint] = connection
            connection.stateUpdateHandler = { [weak self, weak connection] state in
                guard let self, let connection, self.connections[endpoint] === connection else { return }
                switch state {
                case .ready:
                    let remote = connection.currentPath?.remoteEndpoint
                    self.connections.removeValue(forKey: endpoint)?.cancel()
                    guard case let .hostPort(host, port) = remote else { return }
                    let address: String
                    switch host {
                    case let .ipv4(ip):
                        // A scoped IPv4 endpoint can include a "%interface" suffix that isn't part of its URL.
                        address = ip.rawValue.map(String.init).joined(separator: ".")
                    case .ipv6:
                        address = "[\(String(describing: host).replacingOccurrences(of: "%", with: "%25"))]"
                    default:
                        address = String(describing: host)
                    }
                    self.urls[endpoint] = URL(string: "http://\(address):\(port.rawValue)")
                    self.publish()
                case .failed, .cancelled:
                    self.connections.removeValue(forKey: endpoint)?.cancel()
                default:
                    break
                }
            }
            connection.start(queue: queue)
            queue.asyncAfter(deadline: .now() + 3) { [weak self, weak connection] in
                guard let self, let connection, self.connections[endpoint] === connection else { return }
                self.connections.removeValue(forKey: endpoint)?.cancel()
            }
        }

        private func publish() {
            var seen = Set<String>()
            let servers = results.compactMap { result -> DiscoveredServer? in
                guard case let .service(name, type, domain, _) = result.endpoint,
                      let url = urls[result.endpoint] else { return nil }
                var authRequired: Bool?
                if case let .bonjour(txt) = result.metadata {
                    switch txt["auth"] {
                    case "1": authRequired = true
                    case "0": authRequired = false
                    default: break
                    }
                }
                return DiscoveredServer(id: "\(name).\(type).\(domain)", name: name, url: url,
                                        authRequired: authRequired)
            }
            .sorted { ($0.name, $0.id, $0.url.absoluteString) < ($1.name, $1.id, $1.url.absoluteString) }
            .filter { seen.insert($0.id).inserted }
            if servers != lastServers {
                lastServers = servers
                continuation.yield(servers)
            }
        }
    }
}
