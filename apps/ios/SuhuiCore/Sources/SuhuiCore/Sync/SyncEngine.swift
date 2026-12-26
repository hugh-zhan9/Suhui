import Foundation

public actor SyncEngine {
    public enum SyncError: Error, Sendable, Equatable {
        case operationInProgress
        case invalidEntryCursor
        case pageLimitExceeded
    }

    private let api: SuhuiAPIClient
    private let store: SQLiteStore
    private let imageCache: ImageDiskCache
    private var running = false
    private var prefetchRunning = false

    public init(api: SuhuiAPIClient, store: SQLiteStore, imageCache: ImageDiskCache) {
        self.api = api
        self.store = store
        self.imageCache = imageCache
    }

    @discardableResult
    public func flushPendingOps() async throws -> Bool {
        guard !running else { throw SyncError.operationInProgress }
        running = true
        defer { running = false }
        return try await replayPendingOps()
    }

    private func replayPendingOps() async throws -> Bool {
        var didRequest = false
        var processedIDs = Set<String>()
        while true {
            let pending = try await store.loadPendingOps()
            guard let op = pending.first(where: { !$0.hasConflict && !processedIDs.contains($0.id) }) else {
                break
            }
            processedIDs.insert(op.id)
            try Task.checkCancellation()
            do {
                try await replay(op)
                didRequest = true
            } catch let SuhuiAPIError.httpError(status, code, message) where [400, 404, 409, 413].contains(status) {
                let details = [code, message].compactMap { $0 }.joined(separator: ": ")
                try await store.recordPendingOpFailure(id: op.id, error: "HTTP \(status) \(details)")
                continue
            } catch {
                try Task.checkCancellation()
                try await store.recordPendingOpFailure(id: op.id, error: String(describing: error))
                throw error
            }
        }
        return didRequest
    }

    @discardableResult
    public func syncNow(translationLanguage _: TranslationLanguage? = nil, nodeId: String? = nil) async throws -> Bool {
        guard !running else { throw SyncError.operationInProgress }
        running = true
        defer { running = false }

        _ = try await replayPendingOps()
        let since = try await store.lastSyncTime(nodeId: nodeId) ?? 0
        var cursor: String?
        var checkpoint = since
        for _ in 0..<1_000 {
            let delta = try await api.syncDelta(since: since, entryLimit: 500, entryCursor: cursor)
            try Task.checkCancellation()
            if cursor == nil { checkpoint = delta.serverTime }
            try await store.applySyncDelta(delta, checkpoint: checkpoint, nodeId: nodeId)
            if !delta.hasMoreEntries {
                try await reconcileReadStates(entryIds: store.entryIDsForReconciliation())
                return true
            }
            guard let next = delta.nextEntryCursor, !next.isEmpty, next != cursor else {
                throw SyncError.invalidEntryCursor
            }
            cursor = next
        }
        throw SyncError.pageLimitExceeded
    }

    public func reconcileReadStates(entryIds: [String]) async throws {
        for start in stride(from: 0, to: entryIds.count, by: 500) {
            try Task.checkCancellation()
            let batch = Array(entryIds[start..<min(start + 500, entryIds.count)])
            let states = try await api.syncReadStates(entryIds: batch)
            try Task.checkCancellation()
            try await store.applyReadStates(states)
        }
    }

    @discardableResult
    public func prefetchOfflineContent(
        maxUnread: Int, translationLanguage: TranslationLanguage? = nil, prefetchImages: Bool = false
    ) async throws -> Bool {
        guard !prefetchRunning else { throw SyncError.operationInProgress }
        prefetchRunning = true
        defer { prefetchRunning = false }
        let ids = try await store.uncachedEntryIDs(maxUnread: maxUnread)
        for start in stride(from: 0, to: ids.count, by: 50) {
            try Task.checkCancellation()
            let batch = Array(ids[start..<min(start + 50, ids.count)])
            let items = try await api.syncBatchContent(entryIds: batch, translationLanguage: translationLanguage)
            try Task.checkCancellation()
            try await store.saveBatchContent(items, language: translationLanguage)
        }
        if prefetchImages {
            for item in try await store.cachedEntriesForImagePrefetch(maxUnread: maxUnread) {
                try await imageCache.prefetchImages(fromHTML: item.html, baseURL: item.url.flatMap { URL(string: $0) })
            }
        }
        return !ids.isEmpty
    }

    private func replay(_ op: PendingOutboxOp) async throws {
        switch op.action {
        case let .markRead(entryIds, read):
            try await api.updateReadStatus(entryIds: entryIds, read: read)
        case let .star(entryId, starred, view):
            try await api.updateEntryStar(entryId: entryId, starred: starred, view: view)
        case let .queueAdd(entryId):
            try await api.addToReadingQueue(entryId: entryId)
        case let .queueComplete(entryId):
            try await api.completeReadingQueue(entryId: entryId)
        case let .queueRemove(entryId):
            try await api.removeFromReadingQueue(entryId: entryId)
        case let .createNote(entryId, content):
            let note = try await api.createNote(entryId: entryId, content: content, id: op.annotationID)
            return try await store.finishNoteOp(op, note: note)
        case let .updateNote(id, content, expectedUpdatedAt):
            let note = try await api.updateNote(id: id, content: content, expectedUpdatedAt: expectedUpdatedAt)
            return try await store.finishNoteOp(op, note: note)
        case let .deleteNote(id):
            try await api.deleteNote(id: id)
        case let .createHighlight(entryId, source, quote, prefix, suffix, startOffset, endOffset):
            let highlight = try await api.createHighlight(
                entryId: entryId, source: source, quote: quote, prefix: prefix, suffix: suffix,
                startOffset: startOffset, endOffset: endOffset, id: op.annotationID
            )
            return try await store.finishHighlightOp(op, highlight: highlight)
        case let .deleteHighlight(id):
            try await api.deleteHighlight(id: id)
        case let .relocateHighlights(entryId):
            let highlights = try await api.relocateHighlights(entryId: entryId)
            try await store.applyRelocatedHighlights(highlights)
        case let .upsertVocab(input):
            let item = try await api.upsertVocab(input)
            return try await store.finishVocabOp(op, item: item)
        case let .updateVocab(id, patch):
            let item = try await api.updateVocab(id: id, patch: patch)
            return try await store.finishVocabOp(op, item: item)
        case let .reviewVocab(id, rating, reviewedAt):
            let item = try await api.reviewVocab(id: id, rating: rating, reviewedAt: reviewedAt)
            return try await store.finishVocabOp(op, item: item)
        case let .deleteVocab(id):
            try await api.deleteVocab(id: id)
        case let .attachVocabContext(input):
            let context = try await api.attachVocabContext(vocabId: input.vocabId, input: input)
            return try await store.finishVocabContextOp(op, context: context)
        }
        try await store.removePendingOp(id: op.id)
    }
}
