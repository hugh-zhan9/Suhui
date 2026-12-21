import Foundation

public struct SSELineParser: Sendable {
    private var line: [UInt8] = []
    private var eventName = ""
    private var dataLines: [String] = []
    private var firstLine = true

    public init() {}

    public mutating func feed(_ bytes: Data) -> [SSEEvent] {
        bytes.compactMap { feed($0) }
    }

    public mutating func feed(_ byte: UInt8) -> SSEEvent? {
        guard byte == 0x0A else {
            line.append(byte)
            return nil
        }

        if line.last == 0x0D { line.removeLast() }
        var text = String(decoding: line, as: UTF8.self)
        line.removeAll(keepingCapacity: true)
        if firstLine {
            firstLine = false
            if text.hasPrefix("\u{FEFF}") { text.removeFirst() }
        }
        if text.isEmpty {
            defer {
                eventName = ""
                dataLines.removeAll(keepingCapacity: true)
            }
            guard !dataLines.isEmpty else { return nil }
            let name = eventName.isEmpty ? "message" : eventName
            let data = Data(dataLines.joined(separator: "\n").utf8)
            return Self.event(name: name, data: data)
        }
        guard !text.hasPrefix(":") else { return nil }
        let colon = text.firstIndex(of: ":") ?? text.endIndex
        let field = text[..<colon]
        var value = colon == text.endIndex ? "" : text[text.index(after: colon)...]
        if value.hasPrefix(" ") { value.removeFirst() }
        switch field {
        case "event": eventName = String(value)
        case "data": dataLines.append(String(value))
        default: break
        }
        return nil
    }

    private static func event(name: String, data: Data) -> SSEEvent {
        switch name {
        case "ready": return .ready
        case "ping": return .ping
        case "entries.updated": return .entriesUpdated(data)
        case "subscriptions.updated": return .subscriptionsUpdated(data)
        case "translation.progress":
            if let value = try? JSONDecoder().decode(TranslationProgressEvent.self, from: data) {
                return .translationProgress(value)
            }
        case "vocab.updated":
            if let value = try? JSONDecoder().decode(VocabUpdate.self, from: data) {
                return .vocabUpdated(vocabId: value.vocabId == "" ? nil : value.vocabId)
            }
        case "annotations.updated", "reading-queue.updated":
            if let value = try? JSONDecoder().decode(EntryUpdate.self, from: data) {
                return name == "annotations.updated"
                    ? .annotationsUpdated(entryId: value.entryId)
                    : .readingQueueUpdated(entryId: value.entryId)
            }
        default: break
        }
        return .unknown(event: name, data: data)
    }

    private struct EntryUpdate: Decodable { let entryId: String? }
    private struct VocabUpdate: Decodable { let vocabId: String? }
}

public struct SSEClient: Sendable {
    private let client: SuhuiAPIClient
    private let session: URLSession
    private let onUnauthorized: (@Sendable () -> Void)?
    private let onDisconnect: (@Sendable () -> Void)?

    public init(
        baseURL: URL, tokenProvider: @escaping @Sendable () -> String?,
        session: URLSession = .shared, onUnauthorized: (@Sendable () -> Void)? = nil,
        onDisconnect: (@Sendable () -> Void)? = nil
    ) {
        client = SuhuiAPIClient(baseURL: baseURL, tokenProvider: tokenProvider, session: session)
        self.session = session
        self.onUnauthorized = onUnauthorized
        self.onDisconnect = onDisconnect
    }

    public func events() -> AsyncStream<SSEEvent> {
        AsyncStream { continuation in
            let task = Task {
                defer { continuation.finish() }
                var delay = 1
                while !Task.isCancelled {
                    do {
                        var request = try client.makeRequest(path: "/events", accept: "text/event-stream")
                        request.timeoutInterval = 45
                        let (bytes, response) = try await session.bytes(for: request)
                        defer { bytes.task.cancel() }
                        try Task.checkCancellation()
                        if let http = response as? HTTPURLResponse {
                            if http.statusCode == 401 {
                                onUnauthorized?()
                                return
                            }
                            if (200..<300).contains(http.statusCode) {
                                var parser = SSELineParser()
                                for try await byte in bytes {
                                    try Task.checkCancellation()
                                    if let event = parser.feed(byte) {
                                        if case .terminated = continuation.yield(event) { return }
                                        switch event {
                                        case .ready, .ping: delay = 1
                                        default: break
                                        }
                                    }
                                }
                            }
                        }
                    } catch is CancellationError {
                        return
                    } catch SuhuiAPIError.invalidURL {
                        return
                    } catch URLError.cancelled {
                        return
                    } catch {
                        // Retry dropped connections using the same backoff as EOF.
                    }

                    guard !Task.isCancelled else { return }
                    onDisconnect?()
                    do {
                        try await Task.sleep(for: .seconds(delay))
                    } catch {
                        return
                    }
                    delay = min(delay * 2, 30)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
