import Foundation
import SQLite3

public enum OfflineDictionaryError: Error, Sendable, Equatable, LocalizedError {
    case invalidLanguageCode(String)
    case packNotConfigured(String)
    case downloadAlreadyInProgress(String)
    case fileNotFound(String)
    case unsupportedFormat(String)
    case invalidCSV(String)
    case emptyDictionary
    case httpError(statusCode: Int)
    case networkError(String)
    case sqliteError(code: Int32, message: String)
    case ioError(String)

    public var errorDescription: String? {
        switch self {
        case let .invalidLanguageCode(lang): "Invalid dictionary language code: \(lang)"
        case let .packNotConfigured(lang): "No downloadable dictionary pack is registered for language: \(lang)"
        case let .downloadAlreadyInProgress(lang): "Dictionary pack '\(lang)' is already downloading"
        case let .fileNotFound(path): "Dictionary file not found: \(path)"
        case let .unsupportedFormat(detail): "Unsupported dictionary format: \(detail)"
        case let .invalidCSV(detail): "Invalid ECDICT CSV: \(detail)"
        case .emptyDictionary: "Dictionary import produced 0 valid entries"
        case let .httpError(statusCode): "Dictionary download failed with HTTP \(statusCode)"
        case let .networkError(message): "Dictionary download network error: \(message)"
        case let .sqliteError(code, message): "SQLite error (\(code)): \(message)"
        case let .ioError(message): "Dictionary I/O error: \(message)"
        }
    }
}

public actor OfflineDictionaryStore {
    public static let schemaVersion = "1"
    public static let defaultMaxCoreEntries = 100_000
    public static let defaultCoreRankLimit = 65_000
    public static let autoCoreFilterThresholdBytes: Int64 = 5 * 1024 * 1024

    /// Official MIT-licensed skywind3000/ECDICT CSV source (same upstream as Desktop/Server).
    public static let officialEcdictEnglishCSVURL = URL(
        string: "https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv"
    )!

    public static let builtInPacks: [String: DictionaryPackMeta] = [
        "en": DictionaryPackMeta(
            lang: "en",
            name: "English Core (ECDICT)",
            source: officialEcdictEnglishCSVURL.absoluteString,
            license: "MIT",
            version: "ecdict-1.0.28-core",
            estimatedSizeBytes: 18_000_000
        ),
    ]

    public let dictionariesDirectory: URL
    private let session: URLSession
    private let tokenizer: EnglishTokenizer
    private var handles: [String: ReadOnlyPackHandle] = [:]
    private var activeDownloads: [String: Double] = [:]
    private var lastErrors: [String: String] = [:]

    public init(
        dictionariesDirectory: URL? = nil,
        session: URLSession = .shared,
        tokenizer: EnglishTokenizer = .shared
    ) {
        if let dictionariesDirectory {
            self.dictionariesDirectory = dictionariesDirectory
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.dictionariesDirectory = appSupport.appending(path: "dictionaries", directoryHint: .isDirectory)
        }
        self.session = session
        self.tokenizer = tokenizer
    }

    public func packFileURL(lang: String) throws -> URL {
        let normalized = try validateLang(lang)
        return dictionariesDirectory.appending(path: "\(normalized).sqlite", directoryHint: .notDirectory)
    }

    public func close() {
        handles.removeAll()
    }

    public func packStatus(lang: String) throws -> DictionaryPackStatus {
        let normalized = try validateLang(lang)
        let meta = Self.builtInPacks[normalized]
        let displayName = meta?.name ?? "Custom Dictionary (\(normalized))"
        let url = dictionariesDirectory.appending(path: "\(normalized).sqlite", directoryHint: .notDirectory)
        let downloadProgress = activeDownloads[normalized]
        let lastError = lastErrors[normalized]

        guard FileManager.default.fileExists(atPath: url.path) else {
            let state: DictionaryPackState = if downloadProgress != nil {
                .downloading
            } else if lastError != nil {
                .error
            } else {
                .notInstalled
            }
            return DictionaryPackStatus(
                lang: normalized,
                name: displayName,
                state: state,
                installed: false,
                filePath: url.path,
                fileSizeBytes: nil,
                entryCount: nil,
                version: nil,
                updatedAt: nil,
                downloadProgress: downloadProgress,
                error: lastError
            )
        }

        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        let fileSize = (attrs?[.size] as? NSNumber)?.int64Value
        let mtimeMs = (attrs?[.modificationDate] as? Date).map { Int64(($0.timeIntervalSince1970 * 1_000).rounded()) }

        do {
            let handle = try openReadOnlyHandle(lang: normalized)
            let metadata = handle?.readMetadata(fallbackMtimeMs: mtimeMs)
            let state: DictionaryPackState = downloadProgress != nil ? .downloading : .installed
            return DictionaryPackStatus(
                lang: normalized,
                name: displayName,
                state: state,
                installed: handle != nil,
                filePath: url.path,
                fileSizeBytes: fileSize,
                entryCount: metadata?.entryCount,
                version: metadata?.version,
                updatedAt: metadata?.installedAt ?? mtimeMs,
                downloadProgress: downloadProgress,
                error: lastError
            )
        } catch {
            return DictionaryPackStatus(
                lang: normalized,
                name: displayName,
                state: downloadProgress != nil ? .downloading : .error,
                installed: false,
                filePath: url.path,
                fileSizeBytes: fileSize,
                entryCount: nil,
                version: nil,
                updatedAt: mtimeMs,
                downloadProgress: downloadProgress,
                error: error.localizedDescription
            )
        }
    }

    public func listPacks() throws -> [DictionaryPackStatus] {
        var langs = Set(Self.builtInPacks.keys)
        if let items = try? FileManager.default.contentsOfDirectory(
            at: dictionariesDirectory,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) {
            for item in items where item.pathExtension.lowercased() == "sqlite" {
                let candidate = item.deletingPathExtension().lastPathComponent.lowercased()
                if Self.isValidLangCode(candidate) {
                    langs.insert(candidate)
                }
            }
        }
        return try langs.sorted().map { try packStatus(lang: $0) }
    }

    @discardableResult
    public func removePack(lang: String) throws -> Bool {
        let normalized = try validateLang(lang)
        guard activeDownloads[normalized] == nil else {
            throw OfflineDictionaryError.downloadAlreadyInProgress(normalized)
        }
        handles.removeValue(forKey: normalized)
        lastErrors.removeValue(forKey: normalized)

        let targetURL = dictionariesDirectory.appending(path: "\(normalized).sqlite", directoryHint: .notDirectory)
        let existed = FileManager.default.fileExists(atPath: targetURL.path)
        Self.cleanupSQLiteFiles(at: targetURL.path)
        return existed
    }

    /// Resolve a word's canonical lemma using the installed pack's `lemmas` table
    /// with `EnglishTokenizer` rule-based fallback.
    public func lookupLemma(_ word: String, lang: String = "en") throws -> String {
        let normalizedLang = try validateLang(lang)
        let normalizedWord = tokenizer.normalize(word)
        guard !normalizedWord.isEmpty else { return "" }

        let handle = try openReadOnlyHandle(lang: normalizedLang)
        let dbLookup: ((String) -> String?)? = handle.map { h in
            { form in h.lookupLemma(form) }
        }
        return tokenizer.lemmatize(normalizedWord, lookupLemma: dbLookup)
    }

    /// Sub-millisecond read-only SQLite lookup:
    /// exact -> lowercase/nocase -> `lemmas` table -> rule lemmatizer -> `sw` fallback.
    public func lookup(_ word: String, lang: String = "en") throws -> DictionaryEntry? {
        let trimmed = word.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let normalizedLang = try validateLang(lang)
        guard let handle = try openReadOnlyHandle(lang: normalizedLang) else { return nil }

        // 1. Exact match on raw trimmed input
        if let row = handle.lookupExact(trimmed) {
            return row.toDictionaryEntry(lang: normalizedLang, matchedBy: .exact)
        }

        let normalizedWord = tokenizer.normalize(trimmed)
        guard !normalizedWord.isEmpty else { return nil }

        // 2. Lowercase / case-insensitive match
        if normalizedWord != trimmed, let row = handle.lookupExact(normalizedWord) {
            return row.toDictionaryEntry(lang: normalizedLang, matchedBy: .lowercase)
        }
        if let row = handle.lookupNocase(normalizedWord) {
            return row.toDictionaryEntry(lang: normalizedLang, matchedBy: .lowercase)
        }

        // 3. Authoritative `lemmas` table lookup (including possessive-stripped forms)
        var lemmaFormsToCheck = [normalizedWord]
        if normalizedWord.hasSuffix("'s") {
            lemmaFormsToCheck.append(String(normalizedWord.dropLast(2)))
        } else if normalizedWord.hasSuffix("s'") {
            lemmaFormsToCheck.append(String(normalizedWord.dropLast(1)))
        }

        for form in lemmaFormsToCheck where !form.isEmpty {
            if let mappedLemma = handle.lookupLemma(form),
               let row = handle.lookupExact(mappedLemma) ?? handle.lookupNocase(mappedLemma) {
                return row.toDictionaryEntry(lang: normalizedLang, matchedBy: .lemmaTable, resolvedLemma: mappedLemma)
            }
        }

        // 4. Rule-based lemmatizer fallback
        let candidates = tokenizer.lemmatizeCandidates(normalizedWord) { form in
            handle.lookupLemma(form)
        }
        for candidate in candidates where candidate != normalizedWord {
            if let row = handle.lookupExact(candidate) ?? handle.lookupNocase(candidate) {
                return row.toDictionaryEntry(lang: normalizedLang, matchedBy: .ruleLemmatizer, resolvedLemma: row.word)
            }
        }

        // 5. Strip-word (`sw`) fuzzy fallback for hyphen/space variants
        let sw = EnglishTokenizer.stripWord(normalizedWord)
        if sw.count >= 2, let row = handle.lookupSW(sw) {
            return row.toDictionaryEntry(lang: normalizedLang, matchedBy: .sw)
        }

        return nil
    }

    /// Download and atomically install a dictionary pack (ECDICT CSV or prebuilt SQLite).
    @discardableResult
    public func downloadPack(
        lang: String = "en",
        from urlOverride: URL? = nil,
        filterCore: Bool? = nil,
        timeoutInterval: TimeInterval = 300,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> DictionaryPackStatus {
        let normalized = try validateLang(lang)
        let meta = Self.builtInPacks[normalized]
        guard let sourceURL = urlOverride ?? meta.flatMap({ URL(string: $0.source) }) else {
            throw OfflineDictionaryError.packNotConfigured(normalized)
        }
        guard activeDownloads[normalized] == nil else {
            throw OfflineDictionaryError.downloadAlreadyInProgress(normalized)
        }

        try FileManager.default.createDirectory(at: dictionariesDirectory, withIntermediateDirectories: true)
        let tempDownloadURL = dictionariesDirectory.appending(
            path: ".\(normalized).download.\(UUID().uuidString).tmp",
            directoryHint: .notDirectory
        )

        activeDownloads[normalized] = 0.0
        lastErrors.removeValue(forKey: normalized)
        onProgress?(0.0)

        defer {
            activeDownloads.removeValue(forKey: normalized)
            try? FileManager.default.removeItem(at: tempDownloadURL)
        }

        do {
            var request = URLRequest(url: sourceURL)
            request.httpMethod = "GET"
            request.timeoutInterval = timeoutInterval

            let (bytes, response): (URLSession.AsyncBytes, URLResponse)
            do {
                (bytes, response) = try await session.bytes(for: request)
            } catch {
                try Task.checkCancellation()
                throw OfflineDictionaryError.networkError(error.localizedDescription)
            }

            guard let http = response as? HTTPURLResponse else {
                throw OfflineDictionaryError.networkError("Expected an HTTP response")
            }
            guard (200..<300).contains(http.statusCode) else {
                throw OfflineDictionaryError.httpError(statusCode: http.statusCode)
            }

            FileManager.default.createFile(atPath: tempDownloadURL.path, contents: nil)
            let fileHandle = try FileHandle(forWritingTo: tempDownloadURL)
            defer { try? fileHandle.close() }

            let expectedBytes = http.expectedContentLength > 0
                ? http.expectedContentLength
                : (meta?.estimatedSizeBytes ?? -1)
            var downloadedBytes: Int64 = 0
            var buffer: [UInt8] = []
            buffer.reserveCapacity(65_536)

            for try await byte in bytes {
                try Task.checkCancellation()
                buffer.append(byte)
                if buffer.count >= 65_536 {
                    try fileHandle.write(contentsOf: buffer)
                    downloadedBytes += Int64(buffer.count)
                    buffer.removeAll(keepingCapacity: true)
                    if expectedBytes > 0 {
                        let progress = min(0.8, (Double(downloadedBytes) / Double(expectedBytes)) * 0.8)
                        activeDownloads[normalized] = progress
                        onProgress?(progress)
                    }
                }
            }
            if !buffer.isEmpty {
                try fileHandle.write(contentsOf: buffer)
                downloadedBytes += Int64(buffer.count)
                buffer.removeAll()
            }
            try fileHandle.synchronize()
            try fileHandle.close()

            activeDownloads[normalized] = 0.85
            onProgress?(0.85)

            let version = meta?.version ?? "ecdict-core"
            let status = try installLocalFile(
                from: tempDownloadURL,
                lang: normalized,
                filterCore: filterCore,
                version: version,
                sourceOrigin: sourceURL.absoluteString
            )

            activeDownloads[normalized] = 1.0
            onProgress?(1.0)
            return status
        } catch {
            lastErrors[normalized] = error.localizedDescription
            throw error
        }
    }

    /// Import a local `.csv` or `.sqlite` dictionary file atomically (auto-detecting SQLite magic vs CSV).
    @discardableResult
    public func importLocalPack(
        from fileURL: URL,
        lang: String = "en",
        filterCore: Bool? = nil,
        maxEntries: Int = defaultMaxCoreEntries,
        coreRankLimit: Int = defaultCoreRankLimit,
        version: String? = nil
    ) throws -> DictionaryPackStatus {
        let normalized = try validateLang(lang)
        guard activeDownloads[normalized] == nil else {
            throw OfflineDictionaryError.downloadAlreadyInProgress(normalized)
        }
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            throw OfflineDictionaryError.fileNotFound(fileURL.path)
        }
        lastErrors.removeValue(forKey: normalized)
        do {
            return try installLocalFile(
                from: fileURL,
                lang: normalized,
                filterCore: filterCore,
                maxEntries: maxEntries,
                coreRankLimit: coreRankLimit,
                version: version,
                sourceOrigin: nil
            )
        } catch {
            lastErrors[normalized] = error.localizedDescription
            throw error
        }
    }

    /// Import an ECDICT CSV file atomically into `<dictionariesDirectory>/<lang>.sqlite`.
    @discardableResult
    public func importCSV(
        from csvURL: URL,
        lang: String = "en",
        filterCore: Bool? = nil,
        maxEntries: Int = defaultMaxCoreEntries,
        coreRankLimit: Int = defaultCoreRankLimit,
        version: String? = nil,
        sourceOrigin: String? = nil
    ) throws -> DictionaryPackStatus {
        let normalized = try validateLang(lang)
        guard FileManager.default.fileExists(atPath: csvURL.path) else {
            throw OfflineDictionaryError.fileNotFound(csvURL.path)
        }
        let attrs = try FileManager.default.attributesOfItem(atPath: csvURL.path)
        let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        let shouldFilterCore = filterCore ?? (size >= Self.autoCoreFilterThresholdBytes)
        let resolvedVersion = version ?? Self.builtInPacks[normalized].map { "\($0.version)-local" } ?? "ecdict-core"

        try FileManager.default.createDirectory(at: dictionariesDirectory, withIntermediateDirectories: true)
        let targetURL = dictionariesDirectory.appending(path: "\(normalized).sqlite", directoryHint: .notDirectory)
        let tmpURL = dictionariesDirectory.appending(
            path: "\(normalized).sqlite.\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString).tmp",
            directoryHint: .notDirectory
        )

        var committed = false
        defer {
            if !committed { Self.cleanupSQLiteFiles(at: tmpURL.path) }
        }

        let builder = try SQLitePackBuilder(path: tmpURL.path)
        do {
            let fileHandle = try FileHandle(forReadingFrom: csvURL)
            defer { try? fileHandle.close() }

            var parser = StreamingCSVParser()
            var columns: CSVColumnMap?
            var importedEntries = 0

            func handleRow(_ row: [String]) throws {
                if columns == nil {
                    columns = try CSVColumnMap(header: row)
                    return
                }
                guard let cols = columns, let record = cols.makeRecord(from: row) else { return }
                let keep = importedEntries < maxEntries && (
                    shouldFilterCore
                        ? record.isCore(rankLimit: coreRankLimit)
                        : record.isValid && (record.translation != nil || record.definition != nil)
                )
                if keep {
                    try builder.addEntry(record)
                    importedEntries += 1
                } else {
                    try builder.addDirectLemmaFromSkippedRow(word: record.word, exchange: record.exchange)
                }
            }

            while true {
                let chunk = try fileHandle.read(upToCount: 65_536) ?? Data()
                if chunk.isEmpty { break }
                for row in parser.feed(chunk) {
                    try handleRow(row)
                }
            }
            for row in parser.finish() {
                try handleRow(row)
            }

            guard columns != nil else {
                throw OfflineDictionaryError.invalidCSV("file is empty")
            }

            try builder.finalize(
                lang: normalized,
                version: resolvedVersion,
                sourceURL: sourceOrigin,
                installedAt: Int64(Date().timeIntervalSince1970 * 1_000)
            )
            builder.close()
        } catch {
            builder.close()
            throw error
        }

        try replacePackAtomically(tmpURL: tmpURL, targetURL: targetURL, lang: normalized)
        committed = true
        return try packStatus(lang: normalized)
    }

    /// Convenience helper to import in-memory ECDICT CSV bytes atomically.
    @discardableResult
    public func importCSVData(
        _ data: Data,
        lang: String = "en",
        filterCore: Bool = false,
        maxEntries: Int = defaultMaxCoreEntries,
        coreRankLimit: Int = defaultCoreRankLimit,
        version: String? = nil,
        sourceOrigin: String? = nil
    ) throws -> DictionaryPackStatus {
        try FileManager.default.createDirectory(at: dictionariesDirectory, withIntermediateDirectories: true)
        let tempCSV = dictionariesDirectory.appending(
            path: ".\(UUID().uuidString).csv.tmp",
            directoryHint: .notDirectory
        )
        try data.write(to: tempCSV, options: .atomic)
        defer { try? FileManager.default.removeItem(at: tempCSV) }
        return try importCSV(
            from: tempCSV,
            lang: lang,
            filterCore: filterCore,
            maxEntries: maxEntries,
            coreRankLimit: coreRankLimit,
            version: version,
            sourceOrigin: sourceOrigin
        )
    }

    /// Import a prebuilt Suhui SQLite (`entries` + `lemmas`) or official ECDICT SQLite (`stardict`)
    /// atomically into `<dictionariesDirectory>/<lang>.sqlite`.
    @discardableResult
    public func importSQLite(
        from sourceURL: URL,
        lang: String = "en",
        filterCore: Bool? = nil,
        maxEntries: Int = defaultMaxCoreEntries,
        coreRankLimit: Int = defaultCoreRankLimit,
        version: String? = nil,
        sourceOrigin: String? = nil
    ) throws -> DictionaryPackStatus {
        let normalized = try validateLang(lang)
        guard FileManager.default.fileExists(atPath: sourceURL.path) else {
            throw OfflineDictionaryError.fileNotFound(sourceURL.path)
        }
        guard Self.detectSQLiteMagic(at: sourceURL) else {
            throw OfflineDictionaryError.unsupportedFormat("File is not a valid SQLite 3 database")
        }

        let attrs = try FileManager.default.attributesOfItem(atPath: sourceURL.path)
        let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        let shouldFilterCore = filterCore ?? (size >= Self.autoCoreFilterThresholdBytes)
        let resolvedVersion = version ?? Self.builtInPacks[normalized].map { "\($0.version)-sqlite" } ?? "ecdict-sqlite-core"

        try FileManager.default.createDirectory(at: dictionariesDirectory, withIntermediateDirectories: true)
        let targetURL = dictionariesDirectory.appending(path: "\(normalized).sqlite", directoryHint: .notDirectory)
        let tmpURL = dictionariesDirectory.appending(
            path: "\(normalized).sqlite.\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString).tmp",
            directoryHint: .notDirectory
        )

        var committed = false
        defer {
            if !committed { Self.cleanupSQLiteFiles(at: tmpURL.path) }
        }

        var sourceHandle: OpaquePointer?
        let openCode = sqlite3_open_v2(sourceURL.path, &sourceHandle, SQLITE_OPEN_READONLY, nil)
        guard openCode == SQLITE_OK, let sourceDB = sourceHandle else {
            let message = sourceHandle.map { String(cString: sqlite3_errmsg($0)) } ?? "Unable to open source SQLite"
            sqlite3_close(sourceHandle)
            throw OfflineDictionaryError.sqliteError(code: openCode, message: message)
        }
        defer { sqlite3_close(sourceDB) }

        let tables = try Self.listTables(in: sourceDB)
        let sourceTable: String
        if tables.contains("stardict") {
            sourceTable = "stardict"
        } else if tables.contains("entries") {
            sourceTable = "entries"
        } else {
            throw OfflineDictionaryError.unsupportedFormat("Expected 'stardict' or 'entries' table")
        }

        let columns = try Self.listColumns(in: sourceDB, table: sourceTable)
        guard columns.contains("word") else {
            throw OfflineDictionaryError.unsupportedFormat("Table '\(sourceTable)' is missing required 'word' column")
        }

        func selectCol(_ name: String) -> String {
            columns.contains(name) ? name : "NULL AS \(name)"
        }
        let selectSQL = """
            SELECT
                word,
                \(selectCol("phonetic")),
                \(selectCol("definition")),
                \(selectCol("translation")),
                \(selectCol("pos")),
                \(selectCol("collins")),
                \(selectCol("oxford")),
                \(selectCol("tag")),
                \(selectCol("bnc")),
                \(selectCol("frq")),
                \(selectCol("exchange"))
            FROM \(sourceTable)
            """

        let builder = try SQLitePackBuilder(path: tmpURL.path)
        do {
            var stmt: OpaquePointer?
            let prepCode = sqlite3_prepare_v2(sourceDB, selectSQL, -1, &stmt, nil)
            guard prepCode == SQLITE_OK, let prepared = stmt else {
                throw OfflineDictionaryError.sqliteError(code: prepCode, message: String(cString: sqlite3_errmsg(sourceDB)))
            }
            defer { sqlite3_finalize(prepared) }

            var importedEntries = 0
            while true {
                let stepCode = sqlite3_step(prepared)
                if stepCode == SQLITE_DONE { break }
                guard stepCode == SQLITE_ROW else {
                    throw OfflineDictionaryError.sqliteError(code: stepCode, message: String(cString: sqlite3_errmsg(sourceDB)))
                }
                let word = (Self.columnText(prepared, 0) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !word.isEmpty else { continue }
                let record = EcdictRawRecord(
                    word: word,
                    phonetic: Self.cleanNullable(Self.columnText(prepared, 1)),
                    definition: Self.decodeEcdictText(Self.columnText(prepared, 2)),
                    translation: Self.decodeEcdictText(Self.columnText(prepared, 3)),
                    pos: Self.cleanNullable(Self.columnText(prepared, 4)),
                    collins: Self.columnIntSafe(prepared, 5),
                    oxford: Self.columnIntSafe(prepared, 6) > 0 ? 1 : 0,
                    tag: Self.cleanNullable(Self.columnText(prepared, 7)),
                    bnc: Self.columnIntSafe(prepared, 8),
                    frq: Self.columnIntSafe(prepared, 9),
                    exchange: Self.cleanNullable(Self.columnText(prepared, 10))
                )
                let keep = importedEntries < maxEntries && (
                    shouldFilterCore
                        ? record.isCore(rankLimit: coreRankLimit)
                        : record.isValid && (record.translation != nil || record.definition != nil)
                )
                if keep {
                    try builder.addEntry(record)
                    importedEntries += 1
                } else {
                    try builder.addDirectLemmaFromSkippedRow(word: record.word, exchange: record.exchange)
                }
            }

            if tables.contains("lemmas") {
                var lemmaStmt: OpaquePointer?
                if sqlite3_prepare_v2(sourceDB, "SELECT form, lemma FROM lemmas", -1, &lemmaStmt, nil) == SQLITE_OK,
                   let lemmaPrepared = lemmaStmt {
                    defer { sqlite3_finalize(lemmaPrepared) }
                    while sqlite3_step(lemmaPrepared) == SQLITE_ROW {
                        if let form = Self.columnText(lemmaPrepared, 0),
                           let lemma = Self.columnText(lemmaPrepared, 1) {
                            try builder.addExplicitLemma(form: form, lemma: lemma)
                        }
                    }
                }
            }

            try builder.finalize(
                lang: normalized,
                version: resolvedVersion,
                sourceURL: sourceOrigin,
                installedAt: Int64(Date().timeIntervalSince1970 * 1_000)
            )
            builder.close()
        } catch {
            builder.close()
            throw error
        }

        try replacePackAtomically(tmpURL: tmpURL, targetURL: targetURL, lang: normalized)
        committed = true
        return try packStatus(lang: normalized)
    }

    // MARK: - Private Helpers

    private func installLocalFile(
        from fileURL: URL,
        lang: String,
        filterCore: Bool?,
        maxEntries: Int = defaultMaxCoreEntries,
        coreRankLimit: Int = defaultCoreRankLimit,
        version: String?,
        sourceOrigin: String?
    ) throws -> DictionaryPackStatus {
        let ext = fileURL.pathExtension.lowercased()
        let isSQLite = Self.detectSQLiteMagic(at: fileURL) || ["sqlite", "sqlite3", "db"].contains(ext)
        if isSQLite {
            return try importSQLite(
                from: fileURL,
                lang: lang,
                filterCore: filterCore,
                maxEntries: maxEntries,
                coreRankLimit: coreRankLimit,
                version: version,
                sourceOrigin: sourceOrigin
            )
        }
        return try importCSV(
            from: fileURL,
            lang: lang,
            filterCore: filterCore,
            maxEntries: maxEntries,
            coreRankLimit: coreRankLimit,
            version: version,
            sourceOrigin: sourceOrigin
        )
    }

    private func replacePackAtomically(tmpURL: URL, targetURL: URL, lang: String) throws {
        handles.removeValue(forKey: lang)
        let status = Darwin.rename(tmpURL.path, targetURL.path)
        guard status == 0 else {
            let err = String(cString: strerror(errno))
            throw OfflineDictionaryError.ioError("Failed to atomically install dictionary pack: \(err)")
        }
    }

    private func openReadOnlyHandle(lang: String) throws -> ReadOnlyPackHandle? {
        let url = dictionariesDirectory.appending(path: "\(lang).sqlite", directoryHint: .notDirectory)
        guard FileManager.default.fileExists(atPath: url.path) else {
            handles.removeValue(forKey: lang)
            return nil
        }

        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        let mtime = (attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0

        if let cached = handles[lang], cached.filePath == url.path, cached.size == size, cached.mtime == mtime {
            return cached
        }
        handles.removeValue(forKey: lang)
        let opened = try ReadOnlyPackHandle(path: url.path, size: size, mtime: mtime)
        handles[lang] = opened
        return opened
    }

    private func validateLang(_ lang: String) throws -> String {
        let normalized = EnglishTokenizer.normalizeLanguageCode(lang)
        guard Self.isValidLangCode(normalized) else {
            throw OfflineDictionaryError.invalidLanguageCode(lang)
        }
        return normalized
    }

    private static func isValidLangCode(_ code: String) -> Bool {
        code.range(of: #"^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$"#, options: .regularExpression) != nil
    }

    static func detectSQLiteMagic(at url: URL) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? handle.close() }
        guard let header = try? handle.read(upToCount: 16), header.count == 16 else { return false }
        return header == Data("SQLite format 3\0".utf8)
    }

    private static func cleanupSQLiteFiles(at path: String) {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            try? FileManager.default.removeItem(atPath: path + suffix)
        }
    }

    private static func listTables(in db: OpaquePointer) throws -> Set<String> {
        var stmt: OpaquePointer?
        let code = sqlite3_prepare_v2(db, "SELECT name FROM sqlite_master WHERE type = 'table'", -1, &stmt, nil)
        guard code == SQLITE_OK, let prepared = stmt else {
            throw OfflineDictionaryError.sqliteError(code: code, message: String(cString: sqlite3_errmsg(db)))
        }
        defer { sqlite3_finalize(prepared) }
        var result = Set<String>()
        while sqlite3_step(prepared) == SQLITE_ROW {
            if let name = columnText(prepared, 0) { result.insert(name) }
        }
        return result
    }

    private static func listColumns(in db: OpaquePointer, table: String) throws -> Set<String> {
        var stmt: OpaquePointer?
        let code = sqlite3_prepare_v2(db, "PRAGMA table_info(\(table))", -1, &stmt, nil)
        guard code == SQLITE_OK, let prepared = stmt else {
            throw OfflineDictionaryError.sqliteError(code: code, message: String(cString: sqlite3_errmsg(db)))
        }
        defer { sqlite3_finalize(prepared) }
        var result = Set<String>()
        while sqlite3_step(prepared) == SQLITE_ROW {
            if let name = columnText(prepared, 1) { result.insert(name) }
        }
        return result
    }

    fileprivate static func columnText(_ stmt: OpaquePointer, _ col: Int32) -> String? {
        guard let ptr = sqlite3_column_text(stmt, col) else { return nil }
        return String(decoding: UnsafeBufferPointer(start: ptr, count: Int(sqlite3_column_bytes(stmt, col))), as: UTF8.self)
    }

    fileprivate static func columnIntSafe(_ stmt: OpaquePointer, _ col: Int32) -> Int {
        switch sqlite3_column_type(stmt, col) {
        case SQLITE_INTEGER:
            let v = Int(sqlite3_column_int64(stmt, col))
            return v > 0 ? v : 0
        case SQLITE_FLOAT:
            let v = Int(sqlite3_column_double(stmt, col))
            return v > 0 ? v : 0
        case SQLITE_TEXT:
            if let s = columnText(stmt, col)?.trimmingCharacters(in: .whitespacesAndNewlines),
               let v = Int(s), v > 0 {
                return v
            }
            return 0
        default:
            return 0
        }
    }

    fileprivate static func cleanNullable(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    fileprivate static func decodeEcdictText(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        guard value.contains("\\") else {
            return cleanNullable(value)
        }
        var out = ""
        out.reserveCapacity(value.count)
        var i = value.startIndex
        while i < value.endIndex {
            let ch = value[i]
            if ch == "\\" {
                let nextIndex = value.index(after: i)
                if nextIndex < value.endIndex {
                    let next = value[nextIndex]
                    if next == "n" {
                        out.append("\n")
                        i = value.index(after: nextIndex)
                        continue
                    } else if next == "r" {
                        out.append("\r")
                        i = value.index(after: nextIndex)
                        continue
                    } else if next == "\\" {
                        out.append("\\")
                        i = value.index(after: nextIndex)
                        continue
                    }
                }
            }
            out.append(ch)
            i = value.index(after: i)
        }
        return cleanNullable(out)
    }
}

// MARK: - Internal SQLite Helpers

private let dictSqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

private struct RawDictionaryRow {
    let word: String
    let sw: String
    let phonetic: String?
    let definition: String?
    let translation: String?
    let pos: String?
    let collins: Int?
    let oxford: Bool
    let tag: String?
    let frq: Int?
    let exchange: String?

    func toDictionaryEntry(
        lang: String,
        matchedBy: DictionaryLookupMatchSource,
        resolvedLemma: String? = nil
    ) -> DictionaryEntry {
        let exchangeLemma = EnglishTokenizer.parseEcdictExchange(exchange).lemma
        let lemma = (resolvedLemma ?? exchangeLemma ?? word).lowercased()
        return DictionaryEntry(
            word: word,
            lemma: lemma,
            lang: lang,
            phonetic: phonetic?.isEmpty == false ? phonetic : nil,
            pos: pos?.isEmpty == false ? pos : nil,
            translation: translation?.isEmpty == false ? translation : nil,
            definition: definition?.isEmpty == false ? definition : nil,
            collins: collins.flatMap { $0 > 0 ? $0 : nil },
            oxford: oxford,
            tag: tag?.isEmpty == false ? tag : nil,
            frq: frq.flatMap { $0 > 0 ? $0 : nil },
            exchange: exchange?.isEmpty == false ? exchange : nil,
            matchedBy: matchedBy
        )
    }
}

private final class ReadOnlyPackHandle: @unchecked Sendable {
    let filePath: String
    let size: Int64
    let mtime: TimeInterval

    private let db: OpaquePointer
    private let exactStmt: OpaquePointer
    private let nocaseStmt: OpaquePointer
    private let swStmt: OpaquePointer
    private let lemmaStmt: OpaquePointer?
    private let metaStmt: OpaquePointer?

    init(path: String, size: Int64, mtime: TimeInterval) throws {
        var handle: OpaquePointer?
        let openCode = sqlite3_open_v2(path, &handle, SQLITE_OPEN_READONLY, nil)
        guard openCode == SQLITE_OK, let db = handle else {
            let message = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "Unable to open dictionary SQLite"
            sqlite3_close(handle)
            throw OfflineDictionaryError.sqliteError(code: openCode, message: message)
        }

        do {
            var tables = Set<String>()
            var tableStmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "SELECT name FROM sqlite_master WHERE type = 'table'", -1, &tableStmt, nil) == SQLITE_OK,
               let prepared = tableStmt {
                defer { sqlite3_finalize(prepared) }
                while sqlite3_step(prepared) == SQLITE_ROW {
                    if let name = OfflineDictionaryStore.columnText(prepared, 0) { tables.insert(name) }
                }
            }
            guard tables.contains("entries") else {
                throw OfflineDictionaryError.unsupportedFormat("Dictionary SQLite is missing 'entries' table")
            }

            let columns = "word, sw, phonetic, definition, translation, pos, collins, oxford, tag, frq, exchange"
            let exact = try Self.prepare(db, "SELECT \(columns) FROM entries WHERE word = ? LIMIT 1")
            let nocase: OpaquePointer
            do {
                nocase = try Self.prepare(db, "SELECT \(columns) FROM entries WHERE word = ? COLLATE NOCASE LIMIT 1")
            } catch {
                sqlite3_finalize(exact)
                throw error
            }
            let sw: OpaquePointer
            do {
                sw = try Self.prepare(db, "SELECT \(columns) FROM entries WHERE sw = ? LIMIT 1")
            } catch {
                sqlite3_finalize(exact)
                sqlite3_finalize(nocase)
                throw error
            }
            let lemma: OpaquePointer? = tables.contains("lemmas")
                ? (try? Self.prepare(db, "SELECT lemma FROM lemmas WHERE form = ? LIMIT 1"))
                : nil
            let meta: OpaquePointer? = tables.contains("meta")
                ? (try? Self.prepare(db, "SELECT key, value FROM meta"))
                : nil

            self.filePath = path
            self.size = size
            self.mtime = mtime
            self.db = db
            self.exactStmt = exact
            self.nocaseStmt = nocase
            self.swStmt = sw
            self.lemmaStmt = lemma
            self.metaStmt = meta
        } catch {
            sqlite3_close(db)
            throw error
        }
    }

    deinit {
        sqlite3_finalize(exactStmt)
        sqlite3_finalize(nocaseStmt)
        sqlite3_finalize(swStmt)
        if let lemmaStmt { sqlite3_finalize(lemmaStmt) }
        if let metaStmt { sqlite3_finalize(metaStmt) }
        sqlite3_close(db)
    }

    func lookupExact(_ word: String) -> RawDictionaryRow? {
        queryEntry(exactStmt, binding: word)
    }

    func lookupNocase(_ word: String) -> RawDictionaryRow? {
        queryEntry(nocaseStmt, binding: word)
    }

    func lookupSW(_ sw: String) -> RawDictionaryRow? {
        queryEntry(swStmt, binding: sw)
    }

    func lookupLemma(_ form: String) -> String? {
        guard let lemmaStmt else { return nil }
        defer {
            sqlite3_reset(lemmaStmt)
            sqlite3_clear_bindings(lemmaStmt)
        }
        Self.bindText(lemmaStmt, index: 1, value: form)
        guard sqlite3_step(lemmaStmt) == SQLITE_ROW else { return nil }
        return OfflineDictionaryStore.columnText(lemmaStmt, 0)
    }

    func readMetadata(fallbackMtimeMs: Int64?) -> (entryCount: Int?, version: String?, installedAt: Int64?) {
        var meta: [String: String] = [:]
        if let metaStmt {
            defer { sqlite3_reset(metaStmt) }
            while sqlite3_step(metaStmt) == SQLITE_ROW {
                if let key = OfflineDictionaryStore.columnText(metaStmt, 0),
                   let value = OfflineDictionaryStore.columnText(metaStmt, 1) {
                    meta[key] = value
                }
            }
        }
        var entryCount = meta["entry_count"].flatMap(Int.init)
        if entryCount == nil {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM entries", -1, &stmt, nil) == SQLITE_OK, let stmt {
                defer { sqlite3_finalize(stmt) }
                if sqlite3_step(stmt) == SQLITE_ROW {
                    entryCount = Int(sqlite3_column_int64(stmt, 0))
                }
            }
        }
        let installedAt = meta["installed_at"].flatMap(Int64.init) ?? fallbackMtimeMs
        return (entryCount, meta["version"], installedAt)
    }

    private func queryEntry(_ stmt: OpaquePointer, binding value: String) -> RawDictionaryRow? {
        defer {
            sqlite3_reset(stmt)
            sqlite3_clear_bindings(stmt)
        }
        Self.bindText(stmt, index: 1, value: value)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        guard let word = OfflineDictionaryStore.columnText(stmt, 0) else { return nil }
        return RawDictionaryRow(
            word: word,
            sw: OfflineDictionaryStore.columnText(stmt, 1) ?? "",
            phonetic: OfflineDictionaryStore.columnText(stmt, 2),
            definition: OfflineDictionaryStore.columnText(stmt, 3),
            translation: OfflineDictionaryStore.columnText(stmt, 4),
            pos: OfflineDictionaryStore.columnText(stmt, 5),
            collins: sqlite3_column_type(stmt, 6) == SQLITE_NULL ? nil : Int(sqlite3_column_int64(stmt, 6)),
            oxford: sqlite3_column_int(stmt, 7) != 0,
            tag: OfflineDictionaryStore.columnText(stmt, 8),
            frq: sqlite3_column_type(stmt, 9) == SQLITE_NULL ? nil : Int(sqlite3_column_int64(stmt, 9)),
            exchange: OfflineDictionaryStore.columnText(stmt, 10)
        )
    }

    private static func prepare(_ db: OpaquePointer, _ sql: String) throws -> OpaquePointer {
        var stmt: OpaquePointer?
        let code = sqlite3_prepare_v2(db, sql, -1, &stmt, nil)
        guard code == SQLITE_OK, let prepared = stmt else {
            throw OfflineDictionaryError.sqliteError(code: code, message: String(cString: sqlite3_errmsg(db)))
        }
        return prepared
    }

    private static func bindText(_ stmt: OpaquePointer, index: Int32, value: String) {
        value.withCString { cstr in
            _ = sqlite3_bind_text64(stmt, index, cstr, UInt64(value.utf8.count), dictSqliteTransient, UInt8(SQLITE_UTF8))
        }
    }
}

private struct EcdictRawRecord {
    let word: String
    let phonetic: String?
    let definition: String?
    let translation: String?
    let pos: String?
    let collins: Int
    let oxford: Int
    let tag: String?
    let bnc: Int
    let frq: Int
    let exchange: String?

    var isValid: Bool {
        !word.isEmpty && word.count <= 80 && !word.hasPrefix("-")
    }

    func isCore(rankLimit: Int) -> Bool {
        guard isValid, translation != nil || definition != nil else { return false }
        if oxford > 0 { return true }
        if collins > 0 { return true }
        if let tag, !tag.isEmpty { return true }
        if frq > 0 && frq <= rankLimit { return true }
        if bnc > 0 && bnc <= rankLimit { return true }
        return false
    }
}

private struct CSVColumnMap {
    let word: Int
    let phonetic: Int
    let definition: Int
    let translation: Int
    let pos: Int
    let collins: Int
    let oxford: Int
    let tag: Int
    let bnc: Int
    let frq: Int
    let exchange: Int

    init(header: [String]) throws {
        var map: [String: Int] = [:]
        for (idx, name) in header.enumerated() {
            map[name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] = idx
        }
        guard let wordIndex = map["word"] else {
            throw OfflineDictionaryError.invalidCSV("missing required 'word' header column")
        }
        word = wordIndex
        phonetic = map["phonetic"] ?? -1
        definition = map["definition"] ?? -1
        translation = map["translation"] ?? -1
        pos = map["pos"] ?? -1
        collins = map["collins"] ?? -1
        oxford = map["oxford"] ?? -1
        tag = map["tag"] ?? -1
        bnc = map["bnc"] ?? -1
        frq = map["frq"] ?? -1
        exchange = map["exchange"] ?? -1
    }

    func makeRecord(from row: [String]) -> EcdictRawRecord? {
        func get(_ idx: Int) -> String? {
            guard idx >= 0, idx < row.count else { return nil }
            return row[idx]
        }
        func parseInt(_ value: String?) -> Int {
            guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let parsed = Int(trimmed), parsed > 0 else { return 0 }
            return parsed
        }
        let w = (get(word) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !w.isEmpty else { return nil }
        return EcdictRawRecord(
            word: w,
            phonetic: OfflineDictionaryStore.cleanNullable(get(phonetic)),
            definition: OfflineDictionaryStore.decodeEcdictText(get(definition)),
            translation: OfflineDictionaryStore.decodeEcdictText(get(translation)),
            pos: OfflineDictionaryStore.cleanNullable(get(pos)),
            collins: parseInt(get(collins)),
            oxford: parseInt(get(oxford)) > 0 ? 1 : 0,
            tag: OfflineDictionaryStore.cleanNullable(get(tag)),
            bnc: parseInt(get(bnc)),
            frq: parseInt(get(frq)),
            exchange: OfflineDictionaryStore.cleanNullable(get(exchange))
        )
    }
}

/// Byte-level streaming RFC-4180 CSV parser (safe across UTF-8 chunk boundaries & CRLF).
private struct StreamingCSVParser {
    private var row: [String] = []
    private var fieldBytes: [UInt8] = []
    private var inQuotes = false
    private var pendingQuote = false
    private var pendingCR = false
    private var checkedBOM = false

    mutating func feed(_ data: Data) -> [[String]] {
        var completed: [[String]] = []
        var bytes = [UInt8](data)
        var startIndex = 0
        if !checkedBOM {
            checkedBOM = true
            if bytes.count >= 3, bytes[0] == 0xEF, bytes[1] == 0xBB, bytes[2] == 0xBF {
                startIndex = 3
            }
        }

        for i in startIndex..<bytes.count {
            let byte = bytes[i]
            if pendingCR {
                pendingCR = false
                if byte == 0x0A { continue }
            }

            if inQuotes {
                if pendingQuote {
                    pendingQuote = false
                    if byte == 0x22 { // escaped ""
                        fieldBytes.append(0x22)
                        continue
                    }
                    inQuotes = false
                    // Fall through to handle separator/newline
                } else {
                    if byte == 0x22 {
                        pendingQuote = true
                    } else {
                        fieldBytes.append(byte)
                    }
                    continue
                }
            }

            switch byte {
            case 0x22: // "
                if fieldBytes.isEmpty {
                    inQuotes = true
                } else {
                    fieldBytes.append(byte)
                }
            case 0x2C: // ,
                row.append(String(decoding: fieldBytes, as: UTF8.self))
                fieldBytes.removeAll(keepingCapacity: true)
            case 0x0D, 0x0A: // \r or \n
                row.append(String(decoding: fieldBytes, as: UTF8.self))
                fieldBytes.removeAll(keepingCapacity: true)
                if row.count > 1 || (row.count == 1 && !row[0].isEmpty) {
                    completed.append(row)
                }
                row.removeAll(keepingCapacity: true)
                if byte == 0x0D { pendingCR = true }
            default:
                fieldBytes.append(byte)
            }
        }
        bytes.removeAll()
        return completed
    }

    mutating func finish() -> [[String]] {
        var completed: [[String]] = []
        if pendingQuote {
            inQuotes = false
            pendingQuote = false
        }
        if !fieldBytes.isEmpty || !row.isEmpty {
            row.append(String(decoding: fieldBytes, as: UTF8.self))
            fieldBytes.removeAll()
            if row.count > 1 || (row.count == 1 && !row[0].isEmpty) {
                completed.append(row)
            }
            row.removeAll()
        }
        return completed
    }
}

private final class SQLitePackBuilder {
    private var db: OpaquePointer?
    private var insertEntryStmt: OpaquePointer?
    private var insertLemmaDirectStmt: OpaquePointer?
    private var insertLemmaReverseStmt: OpaquePointer?

    private var pendingEntries: [EcdictRawRecord] = []
    private var pendingDirectLemmas: [(String, String)] = []
    private var pendingReverseLemmas: [(String, String)] = []

    init(path: String) throws {
        var handle: OpaquePointer?
        let code = sqlite3_open_v2(path, &handle, SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE, nil)
        guard code == SQLITE_OK, let opened = handle else {
            let message = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "Unable to create dictionary SQLite"
            sqlite3_close(handle)
            throw OfflineDictionaryError.sqliteError(code: code, message: message)
        }
        self.db = opened

        do {
            try exec("""
                PRAGMA journal_mode = OFF;
                PRAGMA synchronous = OFF;
                PRAGMA temp_store = MEMORY;
                CREATE TABLE meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE entries (
                    word TEXT PRIMARY KEY,
                    sw TEXT NOT NULL,
                    phonetic TEXT,
                    definition TEXT,
                    translation TEXT,
                    pos TEXT,
                    collins INTEGER NOT NULL DEFAULT 0,
                    oxford INTEGER NOT NULL DEFAULT 0,
                    tag TEXT,
                    frq INTEGER NOT NULL DEFAULT 0,
                    exchange TEXT
                );
                CREATE TABLE lemmas (
                    form TEXT PRIMARY KEY,
                    lemma TEXT NOT NULL
                );
                """)
            insertEntryStmt = try prepare("""
                INSERT OR IGNORE INTO entries (
                    word, sw, phonetic, definition, translation, pos, collins, oxford, tag, frq, exchange
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """)
            insertLemmaDirectStmt = try prepare("INSERT OR REPLACE INTO lemmas (form, lemma) VALUES (?, ?)")
            insertLemmaReverseStmt = try prepare("INSERT OR IGNORE INTO lemmas (form, lemma) VALUES (?, ?)")
        } catch {
            close()
            throw error
        }
    }

    deinit { close() }

    func close() {
        if let insertEntryStmt { sqlite3_finalize(insertEntryStmt); self.insertEntryStmt = nil }
        if let insertLemmaDirectStmt { sqlite3_finalize(insertLemmaDirectStmt); self.insertLemmaDirectStmt = nil }
        if let insertLemmaReverseStmt { sqlite3_finalize(insertLemmaReverseStmt); self.insertLemmaReverseStmt = nil }
        if let db { sqlite3_close(db); self.db = nil }
    }

    func addEntry(_ record: EcdictRawRecord) throws {
        pendingEntries.append(record)
        if let exchange = record.exchange {
            let parsed = EnglishTokenizer.parseEcdictExchange(exchange)
            let baseLower = record.word.lowercased()
            if let lemma = parsed.lemma, lemma != baseLower {
                pendingDirectLemmas.append((baseLower, lemma))
            }
            for form in parsed.forms where !form.word.isEmpty && form.word != baseLower {
                pendingReverseLemmas.append((form.word, baseLower))
            }
        }
        if pendingEntries.count >= 2_000 {
            try flush()
        }
    }

    func addDirectLemmaFromSkippedRow(word: String, exchange: String?) throws {
        guard let exchange else { return }
        let parsed = EnglishTokenizer.parseEcdictExchange(exchange)
        let form = word.lowercased()
        if let lemma = parsed.lemma, lemma != form {
            pendingDirectLemmas.append((form, lemma))
            if pendingDirectLemmas.count >= 4_000 {
                try flush()
            }
        }
    }

    func addExplicitLemma(form: String, lemma: String) throws {
        let f = form.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let l = lemma.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !f.isEmpty, !l.isEmpty, f != l {
            pendingDirectLemmas.append((f, l))
            if pendingDirectLemmas.count >= 4_000 {
                try flush()
            }
        }
    }

    func flush() throws {
        guard !pendingEntries.isEmpty || !pendingDirectLemmas.isEmpty || !pendingReverseLemmas.isEmpty else { return }
        guard let insertEntryStmt, let insertLemmaDirectStmt, let insertLemmaReverseStmt else { return }
        try exec("BEGIN IMMEDIATE")
        do {
            for row in pendingEntries {
                sqlite3_reset(insertEntryStmt)
                sqlite3_clear_bindings(insertEntryStmt)
                bindText(insertEntryStmt, 1, row.word)
                bindText(insertEntryStmt, 2, EnglishTokenizer.stripWord(row.word))
                bindText(insertEntryStmt, 3, row.phonetic)
                bindText(insertEntryStmt, 4, row.definition)
                bindText(insertEntryStmt, 5, row.translation)
                bindText(insertEntryStmt, 6, row.pos)
                sqlite3_bind_int64(insertEntryStmt, 7, Int64(row.collins))
                sqlite3_bind_int64(insertEntryStmt, 8, row.oxford != 0 ? 1 : 0)
                bindText(insertEntryStmt, 9, row.tag)
                sqlite3_bind_int64(insertEntryStmt, 10, Int64(row.frq))
                bindText(insertEntryStmt, 11, row.exchange)
                let step = sqlite3_step(insertEntryStmt)
                if step != SQLITE_DONE { throw lastError(step) }
            }
            for (form, lemma) in pendingReverseLemmas {
                sqlite3_reset(insertLemmaReverseStmt)
                sqlite3_clear_bindings(insertLemmaReverseStmt)
                bindText(insertLemmaReverseStmt, 1, form)
                bindText(insertLemmaReverseStmt, 2, lemma)
                let step = sqlite3_step(insertLemmaReverseStmt)
                if step != SQLITE_DONE { throw lastError(step) }
            }
            for (form, lemma) in pendingDirectLemmas {
                sqlite3_reset(insertLemmaDirectStmt)
                sqlite3_clear_bindings(insertLemmaDirectStmt)
                bindText(insertLemmaDirectStmt, 1, form)
                bindText(insertLemmaDirectStmt, 2, lemma)
                let step = sqlite3_step(insertLemmaDirectStmt)
                if step != SQLITE_DONE { throw lastError(step) }
            }
            try exec("COMMIT")
            pendingEntries.removeAll(keepingCapacity: true)
            pendingDirectLemmas.removeAll(keepingCapacity: true)
            pendingReverseLemmas.removeAll(keepingCapacity: true)
        } catch {
            try? exec("ROLLBACK")
            throw error
        }
    }

    func finalize(lang: String, version: String, sourceURL: String?, installedAt: Int64) throws {
        try flush()
        try exec("""
            CREATE INDEX idx_entries_word_nocase ON entries (word COLLATE NOCASE);
            CREATE INDEX idx_entries_sw ON entries (sw);
            CREATE INDEX idx_lemmas_lemma ON lemmas (lemma);
            DELETE FROM lemmas
            WHERE NOT EXISTS (
                SELECT 1 FROM entries WHERE entries.word = lemmas.lemma COLLATE NOCASE
            );
            """)

        let entryCount = try scalarCount("SELECT COUNT(*) FROM entries")
        let lemmaCount = try scalarCount("SELECT COUNT(*) FROM lemmas")
        guard entryCount > 0 else {
            throw OfflineDictionaryError.emptyDictionary
        }

        let metaStmt = try prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
        defer { sqlite3_finalize(metaStmt) }
        var pairs: [(String, String)] = [
            ("schema_version", OfflineDictionaryStore.schemaVersion),
            ("lang", lang),
            ("version", version),
            ("entry_count", String(entryCount)),
            ("lemma_count", String(lemmaCount)),
            ("installed_at", String(installedAt)),
        ]
        if let sourceURL { pairs.append(("source_url", sourceURL)) }
        for (k, v) in pairs {
            sqlite3_reset(metaStmt)
            sqlite3_clear_bindings(metaStmt)
            bindText(metaStmt, 1, k)
            bindText(metaStmt, 2, v)
            let step = sqlite3_step(metaStmt)
            if step != SQLITE_DONE { throw lastError(step) }
        }

        try exec("""
            ANALYZE;
            PRAGMA journal_mode = DELETE;
            PRAGMA synchronous = NORMAL;
            """)
    }

    private func exec(_ sql: String) throws {
        guard let db else { throw OfflineDictionaryError.sqliteError(code: SQLITE_MISUSE, message: "Database closed") }
        let code = sqlite3_exec(db, sql, nil, nil, nil)
        if code != SQLITE_OK { throw lastError(code) }
    }

    private func prepare(_ sql: String) throws -> OpaquePointer {
        guard let db else { throw OfflineDictionaryError.sqliteError(code: SQLITE_MISUSE, message: "Database closed") }
        var stmt: OpaquePointer?
        let code = sqlite3_prepare_v2(db, sql, -1, &stmt, nil)
        guard code == SQLITE_OK, let prepared = stmt else { throw lastError(code) }
        return prepared
    }

    private func scalarCount(_ sql: String) throws -> Int {
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        let code = sqlite3_step(stmt)
        guard code == SQLITE_ROW else { throw lastError(code) }
        return Int(sqlite3_column_int64(stmt, 0))
    }

    private func bindText(_ stmt: OpaquePointer, _ index: Int32, _ value: String?) {
        if let value {
            value.withCString { cstr in
                _ = sqlite3_bind_text64(stmt, index, cstr, UInt64(value.utf8.count), dictSqliteTransient, UInt8(SQLITE_UTF8))
            }
        } else {
            sqlite3_bind_null(stmt, index)
        }
    }

    private func lastError(_ code: Int32) -> OfflineDictionaryError {
        let message = db.map { String(cString: sqlite3_errmsg($0)) } ?? "SQLite error"
        return .sqliteError(code: code, message: message)
    }
}
