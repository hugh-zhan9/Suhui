import Foundation
import XCTest
@testable import SuhuiCore

final class SyncEngineTests: XCTestCase {
    func testSwitchingLANsColdStartsEachNodeThenResumesItsOwnCursor() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "switch.sqlite"))
        let images = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        let requests = Locked([String]())
        func engine(_ node: String, time: Int64) -> SyncEngine {
            let http = mockHTTP { request in
                switch request.url?.path {
                case "/api/sync/delta":
                    let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems!
                    let since = try XCTUnwrap(query.first { $0.name == "since" }?.value)
                    XCTAssertEqual(query.first { $0.name == "entryLimit" }?.value, "500")
                    requests.withValue { $0.append("\(node):\(since)") }
                    let entries = since == "0" ? [summary(node + "-entry")] : []
                    return (200, try envelope(makeDelta(time: time, entries: entries, unreadCount: 1)))
                case "/api/sync/read-states":
                    return (200, #"{"data":{"states":{}}}"#)
                default: throw UnexpectedRequest(request)
                }
            }
            return SyncEngine(api: http.client(token: "shared"), store: store, imageCache: images)
        }
        let a = engine("hub-a", time: 100)
        let b = engine("replica-b", time: 120)
        try await a.syncNow(nodeId: "hub-a")
        let unseen = try await store.lastSyncTime(nodeId: "replica-b")
        XCTAssertNil(unseen)
        try await b.syncNow(nodeId: "replica-b")
        let snapshot = try await store.loadSnapshot()
        let entries = try await store.loadEntries()
        XCTAssertEqual(snapshot.lastSyncTime, 120)
        XCTAssertEqual(Set(entries.map(\.id)), ["hub-a-entry", "replica-b-entry"])
        try await b.syncNow(nodeId: "replica-b")
        try await a.syncNow(nodeId: "hub-a")
        let global = try await store.lastSyncTime(nodeId: "")
        let replica = try await store.lastSyncTime(nodeId: "replica-b")
        XCTAssertEqual(global, 100)
        XCTAssertEqual(replica, 120)
        XCTAssertEqual(requests.withValue { $0 }, ["hub-a:0", "replica-b:0", "replica-b:120", "hub-a:100"])
    }

    func testReplicaCatchingUpKeepsOutboxRetryable() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "retry.sqlite"))
        let images = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        try await store.applySyncDelta(makeDelta(entries: [summary("e", read: true)], unreadCount: 0))
        try await store.markEntriesRead(entryIds: ["e"], read: false)
        let attempts = Locked(0)
        let http = mockHTTP { request in
            XCTAssertEqual(request.url?.path, "/api/entries/read")
            let body = try requestBody(request)
            XCTAssertEqual(body["entryIds"] as? [String], ["e"])
            XCTAssertEqual(body["read"] as? Bool, false)
            let attempt = attempts.withValue { $0 += 1; return $0 }
            if attempt == 1 { return (503, #"{"error":{"code":"REPLICA_CATCHING_UP"}}"#) }
            return (200, #"{"ok":true}"#)
        }
        let engine = SyncEngine(api: http.client(), store: store, imageCache: images)
        do {
            try await engine.flushPendingOps()
            XCTFail("Expected replica lag")
        } catch {
            XCTAssertEqual(error as? SuhuiAPIError, .httpError(statusCode: 503, code: "REPLICA_CATCHING_UP", message: nil))
        }
        let pending = try await store.loadPendingOps()
        XCTAssertEqual(pending.map(\.retryCount), [1])
        XCTAssertEqual(pending.first?.hasConflict, false)
        try await engine.flushPendingOps()
        let remaining = try await store.loadPendingOps()
        XCTAssertTrue(remaining.isEmpty)
        XCTAssertEqual(attempts.withValue { $0 }, 2)
        try await store.applyReadStates(["e": .init(read: true, deleted: false)])
        let entries = try await store.loadEntries()
        XCTAssertEqual(entries.first?.read, false)
        XCTAssertNotNil(entries.first?.readUpdatedAt)
    }

    func testPrefetchBatchesAllQueuedAndStarredEvenWithNoUnreadAllowance() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "sync.sqlite"))
        let images = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        let ids = (0..<53).map { "entry-\($0)" }
        let batches = Locked([[String]]())
        let http = mockHTTP { request in
            XCTAssertEqual(request.url?.path, "/api/sync/batch-content")
            let batch = try XCTUnwrap(requestBody(request)["entryIds"] as? [String])
            batches.withValue { $0.append(batch) }
            return (200, try envelope(["items": batch.map {
                RemoteBatchContentItem(id: $0, feedId: "f", publishedAt: 1, content: "Cached")
            }]))
        }
        let engine = SyncEngine(api: http.client(), store: store, imageCache: images)
        try await store.applySyncDelta(makeDelta(
            entries: [summary("unread")],
            collections: ids.prefix(51).map { .init(entryId: $0, feedId: "f", view: 0) },
            queue: ids.suffix(3).map { .init(entryId: $0, status: .pending, addedAt: 1, updatedAt: 1) }
        ))
        try await engine.prefetchOfflineContent(maxUnread: 0)
        let actual = batches.withValue { $0 }
        let stats = try await store.cachedContentStats()
        XCTAssertEqual(actual.map(\.count), [50, 3])
        XCTAssertEqual(Set(actual.flatMap { $0 }), Set(ids))
        XCTAssertEqual(stats.cachedEntries, 53)
    }

    func testOfflineWriteReconnectPaginationReadStatesAndBatchContent() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "sync.sqlite"))
        let images = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        let online = Locked(false)
        let requests = Locked([String]())
        let http = mockHTTP { request in
            let url = request.url!
            requests.withValue { $0.append(url.path) }
            if !online.withValue({ $0 }) { throw URLError(.notConnectedToInternet) }

            switch url.path {
            case "/api/notes/n":
                XCTAssertEqual(request.httpMethod, "PATCH")
                let body = try requestBody(request)
                XCTAssertEqual(body["expectedUpdatedAt"] as? Int64, 1)
                return (409, #"{"error":{"code":"NOTE_CONFLICT","message":"Note was changed by another edit"}}"#)
            case "/api/entries/read":
                let body = try requestBody(request)
                XCTAssertEqual(body["entryIds"] as? [String], ["ready"])
                XCTAssertEqual(body["read"] as? Bool, true)
                return (200, #"{"ok":true}"#)
            case "/api/sync/delta":
                let query = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!
                XCTAssertEqual(query.first(where: { $0.name == "since" })?.value, "10")
                let cursor = query.first(where: { $0.name == "entryCursor" })?.value
                let collection = CollectionItem(entryId: "favorite", feedId: "f", view: 0)
                let queued = ReadingQueueItem(entryId: "queued", status: .pending, addedAt: 11, updatedAt: 11)
                if cursor == nil {
                    return (200, try envelope(makeDelta(
                        time: 20, entries: [summary("unread", published: 6)], collections: [collection],
                        queue: [queued], next: "next-page"
                    )))
                }
                XCTAssertEqual(cursor, "next-page")
                return (200, try envelope(makeDelta(
                    time: 30, entries: [summary("favorite", published: 4, read: true), summary("queued", published: 5, read: true)],
                    collections: [collection], queue: [queued]
                )))
            case "/api/sync/read-states":
                let body = try requestBody(request)
                XCTAssertEqual(body["entryIds"] as? [String], ["unread", "deleted", "queued", "favorite", "ready"])
                return (200, """
                    {"data":{"states":{"ready":{"read":false,"deleted":false,"readabilityUpdatedAt":18},
                    "deleted":{"read":false,"deleted":true,"readabilityUpdatedAt":null}}}}
                    """)
            case "/api/sync/batch-content":
                let body = try requestBody(request)
                let ids = try XCTUnwrap(body["entryIds"] as? [String])
                XCTAssertEqual(Set(ids), ["unread", "queued", "favorite"])
                XCTAssertEqual(body["translationLanguage"] as? String, "ja")
                let items = ids.map {
                    RemoteBatchContentItem(
                        id: $0, feedId: "f", title: $0, publishedAt: 5,
                        content: "<p>Original</p>", readabilityContent: "<p>Readable</p>",
                        translation: .init(content: "<p>翻訳</p>", sourceHash: "hash", createdAt: "2026-01-01")
                    )
                }
                return (200, try envelope(["items": items]))
            default:
                throw UnexpectedRequest(request)
            }
        }
        let engine = SyncEngine(api: http.client(), store: store, imageCache: images)
        try await store.applySyncDelta(makeDelta(entries: [summary("ready"), summary("deleted", published: 2)]))
        try await store.saveEntryDetail(.init(id: "ready", feedId: "f", content: "Already cached", publishedAt: 1, insertedAt: 2))
        try await store.enqueuePendingOp(.init(id: "first", action: .updateNote(id: "n", content: "Edit", expectedUpdatedAt: 1), createdAt: 1))
        try await store.markEntriesRead(entryIds: ["ready"], read: true)

        do {
            try await engine.syncNow()
            XCTFail("Expected the offline request to fail")
        } catch let error as SuhuiAPIError {
            guard case .networkError = error else { return XCTFail("Unexpected error \(error)") }
        }
        let offlineQueue = try await store.loadPendingOps()
        let optimistic = try await store.loadEntryDetail(id: "ready")
        XCTAssertEqual(offlineQueue.count, 2)
        XCTAssertEqual(offlineQueue[0].id, "first")
        XCTAssertEqual(offlineQueue[0].retryCount, 1)
        XCTAssertEqual(optimistic?.read, true)
        XCTAssertEqual(requests.withValue { $0 }, ["/api/notes/n"])

        online.withValue { $0 = true }
        try await engine.syncNow(translationLanguage: .ja)
        try await engine.flushPendingOps()
        let remaining = try await store.loadPendingOps()
        let ready = try await store.loadEntryDetail(id: "ready")
        let deleted = try await store.loadEntryDetail(id: "deleted")
        let checkpoint = try await store.lastSyncTime()
        XCTAssertEqual(remaining.map(\.id), ["first"])
        XCTAssertEqual(remaining.first?.retryCount, 2)
        XCTAssertTrue(remaining.first?.lastError?.contains("Note was changed by another edit") == true)
        XCTAssertEqual(ready?.read, true)
        XCTAssertEqual(ready?.readabilityUpdatedAt, 18)
        XCTAssertNil(deleted)
        XCTAssertEqual(checkpoint, 20)

        let firstPrefetch = try await engine.prefetchOfflineContent(maxUnread: 1, translationLanguage: .ja)
        let secondPrefetch = try await engine.prefetchOfflineContent(maxUnread: 1, translationLanguage: .ja)
        XCTAssertTrue(firstPrefetch)
        XCTAssertFalse(secondPrefetch)
        let cached = try await store.loadEntryDetail(id: "queued")
        let translation = try await store.loadTranslation(entryId: "favorite", language: .ja)
        let stats = try await store.cachedContentStats()
        XCTAssertEqual(cached?.readabilityContent, "<p>Readable</p>")
        XCTAssertEqual(cached?.read, true)
        XCTAssertEqual(translation?.content, "<p>翻訳</p>")
        XCTAssertEqual(translation?.createdAt, "2026-01-01")
        XCTAssertEqual(stats.cachedEntries, 4)
        XCTAssertEqual(stats.pendingOps, 1)
        XCTAssertEqual(requests.withValue { $0 }, [
            "/api/notes/n", "/api/notes/n", "/api/entries/read", "/api/sync/delta",
            "/api/sync/delta", "/api/sync/read-states", "/api/sync/batch-content",
        ])
    }

    func testOutboxSkips404And413AndReplaysCreatesWithClientIDs() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "sync.sqlite"))
        let images = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        let note = EntryNote(id: UUID().uuidString, entryId: "entry", content: "Note", createdAt: 3, updatedAt: 3)
        let highlight = EntryHighlight(
            id: UUID().uuidString, entryId: "entry", source: "rss", quote: "Quote", prefix: "", suffix: "",
            startOffset: 0, endOffset: 5, status: "active", createdAt: 4, updatedAt: 4
        )
        let noteAttempts = Locked(0)
        let http = mockHTTP { request in
            switch request.url?.path {
            case "/api/notes/missing": return (404, #"{"error":"NOT_FOUND"}"#)
            case "/api/notes/oversized": return (413, #"{"error":"PAYLOAD_TOO_LARGE"}"#)
            case "/api/notes":
                XCTAssertEqual(try requestBody(request)["id"] as? String, note.id)
                let attempt = noteAttempts.withValue { count in
                    count += 1
                    return count
                }
                if attempt == 1 { throw URLError(.networkConnectionLost) }
                return (200, try envelope(note))
            case "/api/highlights":
                XCTAssertEqual(try requestBody(request)["id"] as? String, highlight.id)
                return (200, try envelope(highlight))
            default: throw UnexpectedRequest(request)
            }
        }
        let engine = SyncEngine(api: http.client(), store: store, imageCache: images)
        try await store.enqueuePendingOp(.init(id: "missing", action: .deleteNote(id: "missing"), createdAt: 1))
        try await store.enqueuePendingOp(.init(id: "oversized", action: .updateNote(
            id: "oversized", content: "Oversized", expectedUpdatedAt: 1
        ), createdAt: 2))
        try await store.stageNote(note)
        try await store.stageHighlight(highlight)

        do {
            try await engine.flushPendingOps()
            XCTFail("Expected the connection to drop during note creation")
        } catch let error as SuhuiAPIError {
            guard case .networkError = error else { return XCTFail("Unexpected error \(error)") }
        }
        let replayed = try await engine.flushPendingOps()
        let nothingToReplay = try await engine.flushPendingOps()
        let pending = try await store.loadPendingOps()
        let annotations = try await store.loadAnnotations(entryId: "entry")
        XCTAssertTrue(replayed)
        XCTAssertFalse(nothingToReplay)
        XCTAssertEqual(noteAttempts.withValue { $0 }, 2)
        XCTAssertEqual(pending.map(\.id), ["missing", "oversized"])
        XCTAssertEqual(pending.map(\.retryCount), [1, 1])
        XCTAssertTrue(pending.allSatisfy(\.hasConflict))
        XCTAssertEqual(annotations.notes, [note])
        XCTAssertEqual(annotations.highlights, [highlight])
    }

    func testSyncReconcilesAllUnreadInBatchesOf500() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "sync.sqlite"))
        let images = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        let ids = (0..<501).map { "entry-\($0)" }
        let delta = makeDelta(entries: ids.map { summary($0) })
        let batches = Locked([[String]]())
        let http = mockHTTP { request in
            switch request.url?.path {
            case "/api/sync/delta": return (200, try envelope(delta))
            case "/api/sync/read-states":
                let batch = try XCTUnwrap(requestBody(request)["entryIds"] as? [String])
                batches.withValue { $0.append(batch) }
                return (200, #"{"data":{"states":{}}}"#)
            default: throw UnexpectedRequest(request)
            }
        }
        let engine = SyncEngine(api: http.client(), store: store, imageCache: images)
        let synced = try await engine.syncNow()
        let actual = batches.withValue { $0 }
        let priorityIDs = try await store.entryIDsForReconciliation(limit: 1)
        XCTAssertTrue(synced)
        XCTAssertEqual(actual.map(\.count), [500, 1])
        XCTAssertEqual(Set(actual.flatMap { $0 }), Set(ids))
        XCTAssertEqual(Set(priorityIDs), Set(ids))
    }

    func testFailedSecondDeltaPageDoesNotAdvanceCheckpoint() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "sync.sqlite"))
        let images = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        let http = mockHTTP { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems!
            XCTAssertEqual(query.first(where: { $0.name == "since" })?.value, "10")
            if query.contains(where: { $0.name == "entryCursor" }) {
                return (503, #"{"error":"UNAVAILABLE"}"#)
            }
            return (200, try envelope(makeDelta(time: 20, entries: [summary("first")], next: "page-2")))
        }
        let engine = SyncEngine(api: http.client(), store: store, imageCache: images)
        try await store.applySyncDelta(makeDelta())
        do {
            try await engine.syncNow()
            XCTFail("Expected the second page to fail")
        } catch {
            XCTAssertEqual(error as? SuhuiAPIError, .httpError(statusCode: 503, code: "UNAVAILABLE", message: nil))
        }
        let saved = try await store.loadEntryDetail(id: "first")
        let checkpoint = try await store.lastSyncTime()
        XCTAssertNotNil(saved)
        XCTAssertEqual(checkpoint, 10)
    }

    func testFlushPendingOpsRunsWhilePrefetchOfflineContentIsInFlight() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "concurrent-flush.sqlite"))
        let cache = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        try await store.applySyncDelta(makeDelta(entries: [summary("e1"), summary("e2")]))
        try await store.markEntriesRead(entryIds: ["e1"], read: true, enqueue: true)

        let prefetchStarted = DispatchSemaphore(value: 0)
        let releasePrefetch = DispatchSemaphore(value: 0)
        let prefetchReleasedCleanly = Locked(false)
        let readFlushed = Locked(false)
        let http = mockHTTP { request in
            switch request.url?.path {
            case "/api/sync/batch-content":
                prefetchStarted.signal()
                let released = releasePrefetch.wait(timeout: .now() + 5) == .success
                prefetchReleasedCleanly.withValue { $0 = released }
                return (200, try envelope(["items": [
                    RemoteBatchContentItem(id: "e2", feedId: "f", publishedAt: 1, content: "<p>cached</p>")
                ]]))
            case "/api/entries/read":
                readFlushed.withValue { $0 = true }
                return (200, #"{"ok":true}"#)
            default:
                throw UnexpectedRequest(request)
            }
        }
        let engine = SyncEngine(api: http.client(), store: store, imageCache: cache)
        let prefetch = Task { try await engine.prefetchOfflineContent(maxUnread: 10) }
        XCTAssertEqual(prefetchStarted.wait(timeout: .now() + 2), .success)
        let flushed = try await engine.flushPendingOps()
        releasePrefetch.signal()
        let prefetched = try await prefetch.value
        XCTAssertTrue(flushed)
        XCTAssertTrue(prefetched)
        XCTAssertTrue(readFlushed.withValue { $0 })
        XCTAssertTrue(prefetchReleasedCleanly.withValue { $0 })
        let remaining = try await store.loadPendingOps()
        XCTAssertTrue(remaining.isEmpty)
    }
}
