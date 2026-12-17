import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

public actor ImageDiskCache {
    public enum CacheError: Error, Sendable {
        case downloadFailed(URL, statusCode: Int?)
    }

    private let directory: URL
    private let maxBytes: Int
    private var writesSincePrune = 0
    private var bytesSincePrune = 0
    public nonisolated var maxImageBytes: Int { min(maxBytes, 25 * 1024 * 1024) }

    private static let imgTagRegex = try! NSRegularExpression(
        pattern: #"<!--[\s\S]*?-->|<img(?=\s)((?:[^"'<>]|"[^"]*"|'[^']*')*)>"#, options: .caseInsensitive
    )
    private static let imgAttrRegex = try! NSRegularExpression(
        pattern: #"\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?"#
    )

    public init(directory: URL, maxBytes: Int = 200 * 1024 * 1024) throws {
        self.directory = directory
        self.maxBytes = maxBytes
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    public nonisolated static func imageURLs(fromHTML html: String, baseURL: URL? = nil) -> [URL] {
        let source = html as NSString
        var seen = Set<URL>()
        return imgTagRegex.matches(in: html, range: NSRange(location: 0, length: source.length)).compactMap { tag in
            let attributeRange = tag.range(at: 1)
            guard attributeRange.location != NSNotFound else { return nil }
            var lazyURL: URL?
            for attribute in imgAttrRegex.matches(in: html, range: attributeRange) {
                let name = source.substring(with: attribute.range(at: 1)).lowercased()
                guard name == "src" || name == "data-src",
                      let capture = (2...4).map({ attribute.range(at: $0) }).first(where: { $0.location != NSNotFound }) else {
                    continue
                }
                let address = decodeArticleEntities(source.substring(with: capture))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                guard !address.isEmpty, let url = URL(string: address, relativeTo: baseURL)?.absoluteURL,
                      let scheme = url.scheme?.lowercased(),
                      ["http", "https"].contains(scheme), url.host != nil else { continue }
                if name == "src" { return seen.insert(url).inserted ? url : nil }
                if lazyURL == nil { lazyURL = url }
            }
            guard let url = lazyURL, seen.insert(url).inserted else { return nil }
            return url
        }
    }

    public func cacheImage(for url: URL, data: Data) throws {
        guard data.count <= maxBytes else { return }
        try data.write(to: fileURL(for: url), options: .atomic)
        writesSincePrune += 1
        bytesSincePrune += data.count
        guard writesSincePrune >= 16 || bytesSincePrune >= max(1, maxBytes / 10) else { return }
        writesSincePrune = 0
        bytesSincePrune = 0
        let files = try cachedFiles()
        var bytes = files.reduce(0) { $0 + $1.size }
        for file in files.sorted(by: { ($0.modified, $0.url.lastPathComponent) < ($1.modified, $1.url.lastPathComponent) }) {
            if bytes <= maxBytes { break }
            try FileManager.default.removeItem(at: file.url)
            bytes -= file.size
        }
    }

    public func cachedFileURL(for url: URL) -> URL? {
        let file = fileURL(for: url)
        return FileManager.default.fileExists(atPath: file.path) ? file : nil
    }

    public func loadCachedImage(for url: URL) throws -> (data: Data, mimeType: String?)? {
        guard let file = cachedFileURL(for: url) else { return nil }
        let data = try Data(contentsOf: file)
        guard let mimeType = Self.detectImageMIMEType(in: data) else {
            try? FileManager.default.removeItem(at: file)
            return nil
        }
        return (data, mimeType)
    }

    public nonisolated func fetchAndCacheImage(
        for url: URL, session: URLSession = .shared
    ) async -> (data: Data, mimeType: String?)? {
        if let cached = try? await loadCachedImage(for: url) { return cached }
        do {
            var request = URLRequest(url: url)
            request.timeoutInterval = 20
            let (data, response) = try await session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode
            let mime = response.mimeType?.lowercased()
            guard let status, (200..<300).contains(status),
                  mime?.hasPrefix("text/") != true,
                  !data.isEmpty, data.count <= maxImageBytes else { return nil }
            guard !Task.isCancelled, let detectedMime = Self.detectImageMIMEType(in: data) else {
                return nil
            }
            try? await cacheImage(for: url, data: data)
            return (data, detectedMime)
        } catch {
            return nil
        }
    }

    public func prefetchImages(
        fromHTML html: String, baseURL: URL? = nil, session: URLSession = .shared, maxCount: Int = 30
    ) async throws {
        for url in Self.imageURLs(fromHTML: html, baseURL: baseURL).prefix(max(0, maxCount)) {
            try Task.checkCancellation()
            if cachedFileURL(for: url) != nil { continue }
            _ = await fetchAndCacheImage(for: url, session: session)
            try Task.checkCancellation()
        }
    }

    private nonisolated static func detectImageMIMEType(in data: Data) -> String? {
        if let mime = CGImageSourceCreateWithData(data as CFData, nil)
            .flatMap({ CGImageSourceGetType($0) })
            .flatMap({ UTType($0 as String)?.preferredMIMEType }) {
            return mime
        }
        if let head = String(data: data.prefix(512), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
           head.hasPrefix("<svg") || (head.hasPrefix("<?xml") && head.contains("<svg")) {
            return "image/svg+xml"
        }
        return nil
    }

    public func totalBytes() throws -> Int {
        try cachedFiles().reduce(0) { $0 + $1.size }
    }

    public func clearAll() throws {
        for file in try cachedFiles() {
            try FileManager.default.removeItem(at: file.url)
        }
    }

    private func fileURL(for url: URL) -> URL {
        let digest = SHA256.hash(data: Data(url.absoluteString.utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return directory.appending(path: name)
    }

    private func cachedFiles() throws -> [(url: URL, size: Int, modified: Date)] {
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
        return try FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: Array(keys), options: .skipsHiddenFiles
        ).compactMap { url in
            let name = url.lastPathComponent.utf8
            guard name.count == 64, name.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
                return nil
            }
            let values = try url.resourceValues(forKeys: keys)
            guard values.isRegularFile == true, let size = values.fileSize, let modified = values.contentModificationDate else {
                return nil
            }
            return (url, size, modified)
        }
    }
}
