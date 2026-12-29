import Foundation
import SQLite3
import XCTest
@testable import SuhuiCore

final class SQLiteStoreTests: XCTestCase {
    func testCheckpointArchiveIsAtomicAndTargetScoped() async throws {
        let temp = try TempDirectory()
        let url = temp.url.appending(path: "checkpoints.sqlite")
        let title = LocalTranslationBatch(target: "title", sourceHash: "h", values: ["标题"])
        let body = LocalTranslationBatch(target: "content", sourceHash: "h", values: ["正文"])
        let full = LocalTranslationBatch(target: "readabilityContent", sourceHash: "h", values: ["全文"])
        do {
            let store = try SQLiteStore(url: url)
            try await store.applySyncDelta(makeDelta(entries: [summary("e")]))
            try await store.saveTranslation(.init(entryId: "e", language: .zhCN, title: "old", description: "摘要",
                                                  content: "rss", readabilityContent: "full", complete: false))
            try await store.saveLocalTranslationBatches(entryId: "e", language: .zhCN, batches: [title, body, full])
        }
        let store = try SQLiteStore(url: url)
        let reopened = try await store.localTranslationBatches(entryId: "e", language: .zhCN, target: .content)
        XCTAssertEqual(reopened.map(\.target).sorted(), ["content", "title"])
        let result = PersistedEntryTranslation(entryId: "e", language: .zhCN, title: "新标题", description: "ignored",
                                               content: "新正文", readabilityContent: "ignored", complete: true)
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &db), SQLITE_OK)
        defer { sqlite3_close(db) }
        XCTAssertEqual(sqlite3_exec(db, """
            CREATE TRIGGER deny_delete BEFORE DELETE ON local_translation_batches
            BEGIN SELECT RAISE(ABORT, 'test rollback'); END;
            """, nil, nil, nil), SQLITE_OK)
        do {
            try await store.archiveLocalTranslation(result, target: .content)
            XCTFail("Expected rollback")
        } catch is SQLiteStore.StoreError {}
        let old = try await store.loadTranslation(entryId: "e", language: .zhCN)
        XCTAssertEqual(old?.title, "old")
        XCTAssertEqual(sqlite3_exec(db, "DROP TRIGGER deny_delete", nil, nil, nil), SQLITE_OK)
        try await store.archiveLocalTranslation(result, target: .content)
        let archived = try await store.loadTranslation(entryId: "e", language: .zhCN)
        XCTAssertEqual(archived?.title, "新标题")
        XCTAssertEqual(archived?.content, "新正文")
        XCTAssertEqual(archived?.readabilityContent, "full")
        XCTAssertEqual(archived?.description, "摘要")
        XCTAssertEqual(archived?.complete, true)
        let remaining = try await store.localTranslationBatches(entryId: "e", language: .zhCN, target: .readabilityContent)
        XCTAssertEqual(remaining, [full])
        let cleared = try await store.localTranslationBatches(entryId: "e", language: .zhCN, target: .content)
        XCTAssertTrue(cleared.isEmpty)
        try await store.archiveLocalTranslation(result, target: .readabilityContent)
        let other = try await store.loadTranslation(entryId: "e", language: .zhCN)
        XCTAssertEqual(other?.content, "新正文")
        XCTAssertEqual(other?.readabilityContent, "ignored")
    }

    func testOnlyCompleteServerResultClearsLocalCheckpoints() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "server.sqlite"))
        try await store.applySyncDelta(makeDelta(entries: [summary("e")]))
        let batches = ["title", "content", "readabilityContent"].map {
            LocalTranslationBatch(target: $0, sourceHash: "hash", values: ["译文"])
        }
        try await store.saveLocalTranslationBatches(entryId: "e", language: .zhCN, batches: batches)
        for complete in [false, true] {
            let result = PersistedEntryTranslation(entryId: "e", language: .zhCN, content: "server", complete: complete)
            try await store.saveServerTranslation(result, target: .content)
            let saved = try await store.localTranslationBatches(entryId: "e", language: .zhCN, target: .content)
            XCTAssertEqual(saved.count, complete ? 0 : 2)
        }
        let full = try await store.localTranslationBatches(entryId: "e", language: .zhCN, target: .readabilityContent)
        XCTAssertEqual(full.map(\.target), ["readabilityContent"])
    }

    func testCheckpointDeletionClearAndCascade() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "delete.sqlite"))
        let batches = ["title", "content", "readabilityContent"].map {
            LocalTranslationBatch(target: $0, sourceHash: "shared", values: ["译文"])
        }
        try await store.applySyncDelta(makeDelta(entries: [summary("e")]))
        func seed() async throws {
            try await store.saveLocalTranslationBatches(entryId: "e", language: .zhCN, batches: batches)
        }
        func check(_ target: TranslationTarget, _ expected: [String]) async throws {
            let saved = try await store.localTranslationBatches(entryId: "e", language: .zhCN, target: target)
            XCTAssertEqual(saved.map(\.target).sorted(), expected)
        }
        try await seed()
        try await store.deleteLocalTranslationBatches(entryId: "e", language: .zhCN, target: "content", hashes: ["shared"])
        try await check(.content, ["title"])
        try await seed()
        try await store.deleteLocalTranslationBatches(entryId: "e", language: .zhCN, target: .content)
        try await check(.content, [])
        try await check(.readabilityContent, ["readabilityContent"])
        try await seed()
        try await store.clearCachedContent()
        try await check(.content, [])
        try await check(.readabilityContent, [])
        try await seed()
        try await store.applyReadStates(["e": .init(read: false, deleted: true)])
        try await check(.content, [])
        try await store.applySyncDelta(makeDelta(entries: [summary("e")]))
        try await seed()
        try await store.resetAll()
        try await check(.readabilityContent, [])
        try await check(.content, [])
    }

    func testMigratesExistingEntriesAndAcceptsLegacyReadsUntilTimestamped() async throws {
        let temp = try TempDirectory()
        let url = temp.url.appending(path: "legacy.sqlite")
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &db), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(db, """
            CREATE TABLE entries (
                id TEXT PRIMARY KEY, feed_id TEXT, title TEXT, url TEXT, description TEXT, author TEXT,
                author_url TEXT, published_at INTEGER NOT NULL, inserted_at INTEGER NOT NULL,
                read INTEGER NOT NULL, has_readability INTEGER NOT NULL, readability_updated_at INTEGER,
                media_json TEXT, content TEXT, readability_content TEXT, content_cached_at INTEGER
            );
            INSERT INTO entries (id, feed_id, published_at, inserted_at, read, has_readability, content)
            VALUES ('e', 'f', 1, 2, 0, 0, 'cached');
            """, nil, nil, nil), SQLITE_OK)
        XCTAssertEqual(sqlite3_close(db), SQLITE_OK)

        let store = try SQLiteStore(url: url)
        let migrated = try await store.localTranslationBatches(entryId: "e", language: .zhCN, target: .content)
        XCTAssertTrue(migrated.isEmpty)
        let legacy = try await store.loadEntries(feedId: "f")
        XCTAssertEqual(legacy.map(\.read), [false])
        XCTAssertNil(legacy.first?.readUpdatedAt)
        try await store.applyReadStates(["e": .init(read: true, deleted: false)])
        let marked = try await store.loadEntryDetail(id: "e")
        XCTAssertEqual(marked?.read, true)
        try await store.applySyncDelta(makeDelta(entries: [summary("e")]))
        let reset = try await store.loadEntryDetail(id: "e")
        XCTAssertEqual(reset?.read, false)
        try await store.applyReadStates(["e": .init(read: true, deleted: false, readUpdatedAt: 20)])
        let reopened = try SQLiteStore(url: url)
        let entries = try await reopened.loadEntries()
        let detail = try await reopened.loadEntryDetail(id: "e")
        XCTAssertEqual(entries.first?.readUpdatedAt, 20)
        XCTAssertEqual(detail?.content, "cached")
        XCTAssertEqual(detail?.read, true)
    }

    func testMetadataOnlyReconciliationKeepsServerCountForPartiallyCachedFeed() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "partial.sqlite"))
        try await store.applySyncDelta(makeDelta(entries: [summary("e")], unreadCount: 100))
        try await store.applyReadStates(["e": .init(read: false, deleted: false, readabilityUpdatedAt: 15, readUpdatedAt: 12)])
        let entry = try await store.loadEntries().first
        let counts = try await store.loadUnreadCounts()
        XCTAssertEqual(entry?.readUpdatedAt, 12)
        XCTAssertEqual(entry?.readabilityUpdatedAt, 15)
        XCTAssertEqual(counts.first?.count, 100)
    }

    func testLaggingReplicaCannotRollBackReadOrUnread() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "replica.sqlite"))
        func apply(_ node: String, _ read: Bool, _ timestamp: Int64?, at time: Int64) async throws {
            let entry = EntrySummary(id: "e", feedId: "f", publishedAt: 1, insertedAt: 2,
                                     read: read, readUpdatedAt: timestamp)
            let delta = makeDelta(time: time, entries: [entry], unreadCount: read ? 0 : 1)
            try await store.applySyncDelta(delta, checkpoint: time, nodeId: node)
        }
        func check(_ read: Bool, _ timestamp: Int64, line: UInt = #line) async throws {
            let entries = try await store.loadEntries()
            let unread = try await store.loadUnreadCounts()
            XCTAssertEqual(entries.first?.read, read, line: line)
            XCTAssertEqual(entries.first?.readUpdatedAt, timestamp, line: line)
            XCTAssertEqual(unread.first?.count, read ? 0 : 1, line: line)
        }
        try await apply("hub-a", true, 20, at: 21)
        for stale in [Int64(10), nil] {
            try await apply("replica-b", false, stale, at: 22)
            try await check(true, 20)
            try await store.applyReadStates(["e": .init(read: false, deleted: false, readUpdatedAt: stale)])
            try await check(true, 20)
        }
        try await apply("replica-b", false, 30, at: 31)
        try await check(false, 30)
        try await store.applyReadStates(["e": .init(read: true, deleted: false, readUpdatedAt: 20)])
        try await check(false, 30)
        try await store.applyReadStates(["e": .init(read: true, deleted: false, readUpdatedAt: 40)])
        try await check(true, 40)
        try await apply("replica-b", false, 40, at: 41)
        try await check(false, 40)
        try await store.applyReadStates(["e": .init(read: true, deleted: false, readUpdatedAt: 40)])
        try await check(true, 40)
    }

    func testColdAndIncrementalSyncPreserveContentAndApplyTombstones() async throws {
        let temp = try TempDirectory()
        let url = temp.url.appending(path: "core.sqlite")
        let store = try SQLiteStore(url: url)
        let note = EntryNote(id: "n", entryId: "e", content: "A note", createdAt: 10, updatedAt: 10)
        let highlight = EntryHighlight(
            id: "h", entryId: "e", source: "rss", quote: "hello", prefix: "", suffix: "",
            startOffset: 0, endOffset: 5, status: "active", createdAt: 10, updatedAt: 10
        )
        try await store.applySyncDelta(makeDelta(
            entries: [summary("e", title: "first"), summary("later", published: 2)],
            collections: [.init(entryId: "later", feedId: "f", view: 0)],
            queue: [.init(entryId: "later", status: .pending, addedAt: 1, updatedAt: 1)],
            annotations: .init(notes: [note], highlights: [highlight])
        ))
        try await store.saveEntryDetail(.init(
            id: "e", feedId: "f", content: "<p>RSS</p>", readabilityContent: "<p>正文</p>",
            readabilityUpdatedAt: 12, authorUrl: "author", publishedAt: 1, insertedAt: 2
        ))
        let subscriptions = try await store.loadSubscriptions()
        let feeds = try await store.loadFeeds()
        let unread = try await store.loadUnreadCounts()
        let starred = try await store.loadEntries(starredOnly: true)
        let queue = try await store.loadReadingQueue(status: .pending)
        let library = try await store.loadAnnotationLibrary()
        XCTAssertEqual(subscriptions.map(\.id), ["s"])
        XCTAssertEqual(feeds.map(\.id), ["f"])
        XCTAssertEqual(unread.first?.count, 2)
        XCTAssertEqual(starred.map(\.id), ["later"])
        XCTAssertEqual(queue.map(\.entryId), ["later"])
        XCTAssertEqual(Set(library.map(\.kind)), [.note, .highlight])

        let tombstone = EntryNote(id: "n", entryId: "e", content: note.content, createdAt: 10, updatedAt: 20, deletedAt: 20)
        let removed = EntryHighlight(
            id: "h", entryId: "e", source: "rss", quote: "hello", prefix: "", suffix: "",
            startOffset: 0, endOffset: 5, status: "active", createdAt: 10, updatedAt: 20, deletedAt: 20
        )
        try await store.applySyncDelta(makeDelta(
            time: 21, entries: [summary("e", title: "updated")],
            annotations: .init(notes: [tombstone], highlights: [removed])
        ))
        try await store.applySyncDelta(makeDelta(
            time: 22, annotations: .init(notes: [note], highlights: [highlight])
        ))
        let reopened = try SQLiteStore(url: url)
        let detail = try await reopened.loadEntryDetail(id: "e")
        let annotations = try await reopened.loadAnnotations(entryId: "e")
        let remaining = try await reopened.loadAnnotationLibrary()
        let syncTime = try await reopened.lastSyncTime()
        let stats = try await reopened.cachedContentStats()
        XCTAssertEqual(detail?.title, "updated")
        XCTAssertEqual(detail?.content, "<p>RSS</p>")
        XCTAssertEqual(detail?.readabilityContent, "<p>正文</p>")
        XCTAssertEqual(detail?.authorUrl, "author")
        XCTAssertEqual(annotations, .init(notes: [], highlights: []))
        XCTAssertTrue(remaining.isEmpty)
        XCTAssertEqual(syncTime, 22)
        XCTAssertEqual(stats.cachedEntries, 1)
    }

    func testOfflineSearchScopesOrderingAndLiteralMatching() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "search.sqlite"))
        try await store.applySyncDelta(makeDelta(annotations: .init(notes: [
            .init(id: "n", entryId: "article", content: "NÉWS and 100%", createdAt: 1, updatedAt: 1),
            .init(id: "deleted", entryId: "other", content: "NÉWS", createdAt: 1, updatedAt: 2, deletedAt: 2),
        ], highlights: [])))
        try await store.saveEntryDetail(.init(
            id: "article", feedId: "f", title: "Néws", content: "<p>A <em>néws</em> story 100%</p>",
            publishedAt: 2, insertedAt: 3
        ))
        try await store.saveEntryDetail(.init(
            id: "other", feedId: "f", title: "Other", content: "<script>NÉWS</script><p>Ordinary</p>",
            publishedAt: 3, insertedAt: 4
        ))
        try await store.saveEntryDetail(.init(
            id: "unsubscribed", feedId: "inactive", title: "Néws", publishedAt: 4, insertedAt: 5
        ))

        let results = try await store.searchOffline(query: "  NÉWS ", limit: 1)
        let title = try await store.searchOffline(query: "NÉWS", scope: .title, feedId: "f")
        let percent = try await store.searchOffline(query: "%")
        let noResults = try await store.searchOffline(query: "ordinary", scope: .title)
        XCTAssertEqual(results.map(\.id), ["article"])
        XCTAssertEqual(results.first?.matchFields, ["title", "content", "note"])
        XCTAssertEqual(results.first?.snippet, "A néws story 100%")
        XCTAssertEqual(title.first?.matchFields, ["title"])
        XCTAssertNil(title.first?.snippet)
        XCTAssertEqual(percent.map(\.id), ["article"])
        XCTAssertTrue(noResults.isEmpty)
    }

    func testOptimisticReadStarOutboxAndCacheDeletion() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "outbox.sqlite"))
        try await store.applySyncDelta(makeDelta(entries: [summary("e")]))
        try await store.markEntriesRead(entryIds: ["e", "e"], read: true)
        try await store.setEntryStar(entryId: "e", feedId: "f", view: 0, starred: true)
        let entries = try await store.loadEntries(view: 0)
        let unread = try await store.loadUnreadCounts()
        let pending = try await store.loadPendingOps()
        XCTAssertTrue(try XCTUnwrap(entries.first).read)
        let localTimestamp = try XCTUnwrap(entries.first?.readUpdatedAt)
        XCTAssertGreaterThan(localTimestamp, 0)
        XCTAssertTrue(try XCTUnwrap(entries.first).starred)
        XCTAssertEqual(unread.first?.count, 1)
        XCTAssertEqual(pending.map(\.kind), ["markRead", "star"])
        let newer = EntrySummary(id: "e", feedId: "f", publishedAt: 1, insertedAt: 2,
                                 read: false, readUpdatedAt: localTimestamp + 1)
        try await store.applySyncDelta(makeDelta(time: localTimestamp + 2, entries: [newer]))
        try await store.applyReadStates(["e": .init(read: false, deleted: false, readUpdatedAt: localTimestamp + 1)])
        let merged = try await store.loadEntries(view: 0)
        XCTAssertEqual(merged.first?.readUpdatedAt, localTimestamp)
        XCTAssertTrue(try XCTUnwrap(merged.first).read)
        XCTAssertTrue(try XCTUnwrap(merged.first).starred)
        try await store.recordPendingOpFailure(id: pending[0].id, error: "offline")
        try await store.removePendingOp(id: pending[1].id)
        let after = try await store.loadPendingOps()
        XCTAssertEqual(after.first?.retryCount, 1)
        XCTAssertEqual(after.first?.lastError, "offline")
        try await store.removePendingOp(id: pending[0].id)

        try await store.saveReadability(entryId: "e", content: "cached")
        try await store.saveTranslation(.init(entryId: "e", language: .frFR, content: "traduit", complete: true))
        try await store.applyReadStates(["e": .init(read: false, deleted: false, readabilityUpdatedAt: 50)])
        let detail = try await store.loadEntryDetail(id: "e")
        XCTAssertEqual(detail?.read, true)
        XCTAssertEqual(detail?.readabilityUpdatedAt, 50)
        try await store.applyReadStates(["e": .init(read: false, deleted: true)])
        let deleted = try await store.loadEntryDetail(id: "e")
        let translation = try await store.loadTranslation(entryId: "e", language: .frFR)
        XCTAssertNil(deleted)
        XCTAssertNil(translation)

        try await store.resetAll()
        let reset = try await store.cachedContentStats()
        let last = try await store.lastSyncTime()
        XCTAssertEqual(reset.cachedEntries, 0)
        XCTAssertEqual(reset.pendingOps, 0)
        XCTAssertNil(last)
    }

    func testPagedSummariesPreserveCachedBodyAndReadState() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "pages.sqlite"))
        try await store.applySyncDelta(makeDelta(entries: [summary("read", published: 3, read: true)]))
        try await store.saveEntryDetail(.init(
            id: "read", feedId: "f", content: "<p>cached</p>", publishedAt: 3, insertedAt: 4, read: true
        ))
        try await store.saveEntrySummaries([summary("read", published: 3), summary("old"), summary("middle", published: 2)])
        try await store.saveEntryDetail(.init(
            id: "read", feedId: "f", content: "<p>updated</p>", publishedAt: 3, insertedAt: 4
        ), preserveReadState: true)
        let detail = try await store.loadEntryDetail(id: "read")
        let oldest = try await store.loadEntries(limit: 2, feedIDs: ["f"], order: .oldest)
        let unreadFirst = try await store.loadEntries(feedIDs: ["f"], order: .unreadFirst)
        let empty = try await store.loadEntries(feedIDs: [])
        let cached = try await store.hasCachedContent(entryID: "read")
        XCTAssertEqual(detail?.read, true)
        XCTAssertEqual(detail?.content, "<p>updated</p>")
        XCTAssertTrue(cached)
        XCTAssertEqual(oldest.map(\.id), ["old", "middle"])
        XCTAssertEqual(unreadFirst.map(\.id), ["middle", "old", "read"])
        XCTAssertEqual(unreadFirst.map(\.hasCachedContent), [false, false, true])
        XCTAssertTrue(empty.isEmpty)
    }

    func testEntrySummaryDecodesWithoutCacheFlag() throws {
        let data = Data(#"{"id":"e","publishedAt":1,"insertedAt":2,"read":false}"#.utf8)
        XCTAssertFalse(try JSONDecoder().decode(EntrySummary.self, from: data).hasCachedContent)
    }

    func testPendingReadKeepsUnreadCountsConsistentWithLocalEntries() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "unread.sqlite"))
        let entries = [summary("pending"), summary("other")]
        try await store.applySyncDelta(makeDelta(entries: entries))
        try await store.markEntriesRead(entryIds: ["pending"], read: true)

        try await store.applySyncDelta(makeDelta(time: 11, entries: entries))
        let deltaCounts = try await store.loadUnreadCounts()
        let deltaUnread = try await store.loadEntries(feedId: "f", onlyUnread: true)
        XCTAssertEqual(deltaUnread.map(\.id), ["other"])
        XCTAssertEqual(deltaCounts.first?.count, deltaUnread.count)

        try await store.applyReadStates([
            "pending": .init(read: false, deleted: true),
            "other": .init(read: true, deleted: false),
        ])
        let counts = try await store.loadUnreadCounts()
        let unread = try await store.loadEntries(feedId: "f", onlyUnread: true)
        XCTAssertTrue(unread.isEmpty)
        XCTAssertEqual(counts.first?.count, unread.count)
    }

    func testPendingQueueChangesSurviveAnOlderServerSnapshot() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "queue.sqlite"))
        let remote = [
            ReadingQueueItem(entryId: "complete", status: .pending, addedAt: 1, updatedAt: 1),
            ReadingQueueItem(entryId: "remove", status: .pending, addedAt: 2, updatedAt: 2),
        ]
        try await store.applySyncDelta(makeDelta(queue: remote))
        try await store.changeReadingQueue(entryId: "complete", status: .completed)
        try await store.changeReadingQueue(entryId: "remove", status: nil)
        try await store.changeReadingQueue(entryId: "add", status: .pending)
        let local = try await store.loadReadingQueue()
        try await store.applySyncDelta(makeDelta(time: 20, queue: remote))
        let synced = try await store.loadReadingQueue()
        let outbox = try await store.loadPendingOps()
        XCTAssertEqual(synced, local)
        XCTAssertEqual(Set(synced.map(\.entryId)), ["complete", "add"])
        XCTAssertEqual(synced.first(where: { $0.entryId == "complete" })?.status, .completed)
        XCTAssertEqual(outbox.map(\.action), [.queueComplete(entryId: "complete"), .queueRemove(entryId: "remove"), .queueAdd(entryId: "add")])
    }

    func testUnreadPrefetchLimitIncludesAlreadyCachedEntries() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "cache.sqlite"))
        try await store.applySyncDelta(makeDelta(entries: [
            summary("newest", published: 3), summary("next", published: 2), summary("oldest")
        ]))
        let newest = try await store.uncachedEntryIDs(maxUnread: 1)
        XCTAssertEqual(newest, ["newest"])
        try await store.saveBatchContent([
            .init(id: "newest", feedId: "f", url: "https://example.com/newest", publishedAt: 3, content: "<img src='photo.jpg'>")
        ])
        let remaining = try await store.uncachedEntryIDs(maxUnread: 1)
        let cached = try await store.cachedEntriesForImagePrefetch(maxUnread: 1)
        XCTAssertTrue(remaining.isEmpty)
        XCTAssertEqual(cached.map(\.html), ["<img src='photo.jpg'>"])
        XCTAssertEqual(cached.map(\.url), ["https://example.com/newest"])
    }

    func testOfflineHighlightRelocationPreservesUpdatedAtAndAcceptsTombstone() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "relocation.sqlite"))
        try await store.saveEntryDetail(.init(id: "entry", content: "<p>New quote</p>", publishedAt: 1, insertedAt: 2))
        let highlight = EntryHighlight(
            id: "h", entryId: "entry", source: "rss", quote: "quote", prefix: "", suffix: "",
            startOffset: 0, endOffset: 5, status: "active", createdAt: 1, updatedAt: 2
        )
        try await store.upsertHighlight(highlight)
        try await store.stageHighlightRelocation(entryId: "entry")
        let relocated = try await store.loadAnnotations(entryId: "entry").highlights
        XCTAssertEqual(relocated.first?.startOffset, 4)
        XCTAssertEqual(relocated.first?.updatedAt, 2)
        try await store.applySyncDelta(makeDelta(annotations: .init(notes: [], highlights: [
            .init(id: "h", entryId: "entry", source: "rss", quote: "quote", prefix: "", suffix: "",
                  startOffset: 0, endOffset: 5, status: "active", createdAt: 1, updatedAt: 3, deletedAt: 3)
        ])))
        let afterDeletion = try await store.loadAnnotations(entryId: "entry")
        XCTAssertTrue(afterDeletion.highlights.isEmpty)
    }

    func testHiddenSubscriptionIsExcludedOnlyFromTimeline() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "timeline.sqlite"))
        try await store.applySyncDelta(.init(
            serverTime: 10,
            subscriptions: [
                .init(id: "s", feedId: "f", userId: "u", view: 0, hideFromTimeline: true, type: "feed"),
                .init(id: "visible", feedId: "visible", userId: "u", view: 0, type: "feed")
            ],
            feeds: [
                .init(id: "f", title: "Hidden", url: "https://hidden.invalid"),
                .init(id: "visible", title: "Visible", url: "https://visible.invalid")
            ],
            unread: [], collections: [.init(entryId: "hidden", feedId: "f", view: 0)], readingQueue: [],
            entries: [summary("hidden"), .init(id: "visible", feedId: "visible", publishedAt: 1, insertedAt: 2, read: false)],
            hasMoreEntries: false, annotations: .init(notes: [], highlights: [])
        ))
        let timeline = try await store.loadEntries()
        let feed = try await store.loadEntries(feedId: "f")
        let category = try await store.loadEntries(feedIDs: ["f"])
        let starred = try await store.loadEntries(starredOnly: true)
        XCTAssertEqual(timeline.map(\.id), ["visible"])
        XCTAssertEqual(feed.map(\.id), ["hidden"])
        XCTAssertEqual(category.map(\.id), ["hidden"])
        XCTAssertEqual(starred.map(\.id), ["hidden"])
        let counts = try await store.timelineCounts()
        XCTAssertEqual(counts.all, 1)
        XCTAssertEqual(counts.unread, 1)
    }

    func testViewScopedTimelineCountsStarredAndHideFromTimeline() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "views.sqlite"))
        try await store.applySyncDelta(.init(
            serverTime: 10,
            subscriptions: [
                .init(id: "s0", feedId: "f0", userId: "u", view: 0, type: "feed"),
                .init(id: "s0h", feedId: "f0h", userId: "u", view: 0, hideFromTimeline: true, type: "feed"),
                .init(id: "s5", feedId: "f5", userId: "u", view: 5, type: "feed"),
            ],
            feeds: [
                .init(id: "f0", title: "Article", url: "https://article.invalid"),
                .init(id: "f0h", title: "Hidden Article", url: "https://hidden.invalid"),
                .init(id: "f5", title: "Notify", url: "https://notify.invalid"),
            ],
            unread: [],
            collections: [
                .init(entryId: "e0", feedId: "f0", view: 0),
                .init(entryId: "e5", feedId: "f5", view: 5),
            ],
            readingQueue: [],
            entries: [
                .init(id: "e0", feedId: "f0", publishedAt: 1, insertedAt: 2, read: false),
                .init(id: "e0r", feedId: "f0", publishedAt: 2, insertedAt: 3, read: true),
                .init(id: "e0h", feedId: "f0h", publishedAt: 3, insertedAt: 4, read: false),
                .init(id: "e5", feedId: "f5", publishedAt: 4, insertedAt: 5, read: false),
            ],
            hasMoreEntries: false,
            annotations: .init(notes: [], highlights: [])
        ))

        let allCounts = try await store.timelineCounts()
        let articleCounts = try await store.timelineCounts(view: 0)
        let notifyCounts = try await store.timelineCounts(view: 5)
        XCTAssertEqual(allCounts.all, 3)
        XCTAssertEqual(allCounts.unread, 2)
        XCTAssertEqual(articleCounts.all, 2)
        XCTAssertEqual(articleCounts.unread, 1)
        XCTAssertEqual(notifyCounts.all, 1)
        XCTAssertEqual(notifyCounts.unread, 1)

        let articleEntries = try await store.loadEntries(view: 0)
        let hiddenCategoryEntries = try await store.loadEntries(view: 0, feedIDs: ["f0h"])
        let notifyEntries = try await store.loadEntries(view: 5)
        let starredNotify = try await store.loadEntries(view: 5, starredOnly: true)
        XCTAssertEqual(Set(articleEntries.map(\.id)), ["e0", "e0r"])
        XCTAssertEqual(hiddenCategoryEntries.map(\.id), ["e0h"])
        XCTAssertEqual(notifyEntries.map(\.id), ["e5"])
        XCTAssertEqual(starredNotify.map(\.id), ["e5"])

        let totalStarred = try await store.starredCount()
        let notifyStarred = try await store.starredCount(view: 5)
        XCTAssertEqual(totalStarred, 2)
        XCTAssertEqual(notifyStarred, 1)
    }

    func testEmptyReadabilityDoesNotOverwriteCachedFullTextAndPublishedRangeFilters() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "readability.sqlite"))
        try await store.applySyncDelta(makeDelta(entries: [
            summary("early", published: 100),
            summary("today", published: 200),
            summary("boundary", published: 300),
        ]))
        try await store.saveReadability(entryId: "today", content: "<p>Full text</p>")
        try await store.saveEntryDetail(.init(id: "today", feedId: "f", content: "<p>RSS</p>", readabilityContent: "   ", publishedAt: 200, insertedAt: 201))
        try await store.saveBatchContent([.init(id: "today", feedId: "f", publishedAt: 200, content: "<p>RSS2</p>", readabilityContent: nil)])
        let loaded = try await store.loadEntryDetail(id: "today")
        XCTAssertEqual(loaded?.readabilityContent, "<p>Full text</p>")
        XCTAssertEqual(loaded?.content, "<p>RSS2</p>")

        let ranged = try await store.loadEntries(published: 150..<300)
        XCTAssertEqual(ranged.map(\.id), ["today"])
    }

    func testImageCacheResolvesRelativeSourcesAndLoadsMIMEType() async throws {
        let temp = try TempDirectory()
        let cache = try ImageDiskCache(directory: temp.url)
        let base = try XCTUnwrap(URL(string: "https://example.com/articles/entry"))
        let urls = ImageDiskCache.imageURLs(fromHTML: """
            <img src="../photo.gif"><img src="//cdn.example.com/cover.jpg"><img src=""><img src="/photo.gif">
            <img src="data:image/png;base64,test" data-src="../lazy.gif">
            <IMG title="ignore src='https://example.com/fake.gif'" DATA-SRC='//cdn.example.com/other.gif'>
            <img src="" data-src="/empty.gif"><img src="/photo.gif" data-src="/ignore.gif">
            """, baseURL: base)
        XCTAssertEqual(urls.map(\.absoluteString), [
            "https://example.com/photo.gif", "https://cdn.example.com/cover.jpg", "https://example.com/lazy.gif",
            "https://cdn.example.com/other.gif", "https://example.com/empty.gif",
        ])

        let url = try XCTUnwrap(urls.first)
        let gif = try XCTUnwrap(Data(base64Encoded: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"))
        let missing = try await cache.loadCachedImage(for: url)
        XCTAssertNil(missing)
        try await cache.cacheImage(for: url, data: gif)
        let cached = try await cache.loadCachedImage(for: url)
        XCTAssertEqual(cached?.data, gif)
        XCTAssertEqual(cached?.mimeType, "image/gif")

        let svgURL = try XCTUnwrap(URL(string: "https://example.com/diagram.svg"))
        let svgData = Data("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".utf8)
        try await cache.cacheImage(for: svgURL, data: svgData)
        let cachedSVG = try await cache.loadCachedImage(for: svgURL)
        XCTAssertEqual(cachedSVG?.mimeType, "image/svg+xml")

        let corruptURL = try XCTUnwrap(URL(string: "https://example.com/blocked.jpg"))
        try await cache.cacheImage(for: corruptURL, data: Data("<!DOCTYPE html><html>403</html>".utf8))
        let rejected = try await cache.loadCachedImage(for: corruptURL)
        XCTAssertNil(rejected)
        let purged = await cache.cachedFileURL(for: corruptURL)
        XCTAssertNil(purged)

        let http = mockHTTP { request in
            if request.url?.path == "/blocked.jpg" {
                return (403, "<!DOCTYPE html><html>Cloudflare</html>")
            }
            return (200, "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")
        }
        let blocked = await cache.fetchAndCacheImage(
            for: http.url.appending(path: "blocked.jpg"), session: http.session
        )
        XCTAssertNil(blocked)
        let blockedFile = await cache.cachedFileURL(for: http.url.appending(path: "blocked.jpg"))
        XCTAssertNil(blockedFile)

        let okURL = http.url.appending(path: "diagram.svg")
        let fetched = await cache.fetchAndCacheImage(for: okURL, session: http.session)
        XCTAssertEqual(fetched?.mimeType, "image/svg+xml")
        let cachedOK = await cache.cachedFileURL(for: okURL)
        XCTAssertNotNil(cachedOK)
    }

    func testImageCacheExtractsSourcesAndEvictsOldestFile() async throws {
        let temp = try TempDirectory()
        let cache = try ImageDiskCache(directory: temp.url, maxBytes: 6)
        let urls = ImageDiskCache.imageURLs(fromHTML: """
            <img data-src="https://img.invalid/lazy" SRC="https://img.invalid/one?a=1&amp;b=2">
            <img src='https://img.invalid/two'><img src="https://img.invalid/two">
            <img src="/relative.jpg"><img src="data:image/png;base64,test">
            <!-- <img src="https://img.invalid/hidden"> -->
            <img-widget src="https://img.invalid/custom">
            """)
        XCTAssertEqual(urls.map(\.absoluteString), ["https://img.invalid/one?a=1&b=2", "https://img.invalid/two"])
        try await cache.cacheImage(for: urls[0], data: Data([1, 2, 3, 4]))
        let file = await cache.cachedFileURL(for: urls[0])
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1_000)], ofItemAtPath: try XCTUnwrap(file).path)
        try await cache.cacheImage(for: urls[1], data: Data([5, 6, 7, 8]))
        let old = await cache.cachedFileURL(for: urls[0])
        let latest = await cache.cachedFileURL(for: urls[1])
        let size = try await cache.totalBytes()
        XCTAssertNil(old)
        XCTAssertEqual(try Data(contentsOf: XCTUnwrap(latest)), Data([5, 6, 7, 8]))
        XCTAssertEqual(size, 4)
        let unrelated = temp.url.appending(path: "keep.txt")
        try Data([9]).write(to: unrelated)
        try await cache.clearAll()
        let cleared = try await cache.totalBytes()
        XCTAssertEqual(cleared, 0)
        XCTAssertEqual(try Data(contentsOf: unrelated), Data([9]))
    }

    func testExcludedViewsFiltersNotificationsFromTimelineStarredSearchAnnotationsAndQueue() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "hidden-view.sqlite"))

        let delta = RemoteSyncDelta(
            serverTime: 100,
            subscriptions: [
                .init(id: "sub-article", feedId: "feed-article", userId: "u", view: 0, type: "feed"),
                .init(id: "sub-notif", feedId: "feed-notif", userId: "u", view: 5, type: "feed"),
            ],
            feeds: [
                .init(id: "feed-article", title: "Articles", url: "https://articles.invalid"),
                .init(id: "feed-notif", title: "Notifications", url: "https://notif.invalid"),
            ],
            unread: [
                .init(id: "feed-article", count: 1),
                .init(id: "feed-notif", count: 1),
            ],
            collections: [
                .init(entryId: "e-article", feedId: "feed-article", view: 0),
                .init(entryId: "e-notif", feedId: "feed-notif", view: 5),
            ],
            readingQueue: [
                .init(entryId: "e-article", status: .pending, addedAt: 10, updatedAt: 10),
                .init(entryId: "e-notif", status: .pending, addedAt: 20, updatedAt: 20),
            ],
            entries: [
                .init(id: "e-article", feedId: "feed-article", title: "Shared Keyword Article", publishedAt: 10, insertedAt: 11, read: false),
                .init(id: "e-notif", feedId: "feed-notif", title: "Shared Keyword Secret Alert", publishedAt: 20, insertedAt: 21, read: false),
            ],
            hasMoreEntries: false,
            nextEntryCursor: nil,
            annotations: .init(
                notes: [
                    .init(id: "n-article", entryId: "e-article", content: "Public note", createdAt: 10, updatedAt: 10),
                    .init(id: "n-notif", entryId: "e-notif", content: "Secret note", createdAt: 20, updatedAt: 20),
                ],
                highlights: []
            )
        )
        try await store.applySyncDelta(delta)

        // Unfiltered baseline
        let baselineCounts = try await store.timelineCounts()
        let baselineStarredCount = try await store.starredCount()
        let baselineEntries = try await store.loadEntries()
        let baselineSearch = try await store.searchOffline(query: "Shared Keyword")
        let baselineNotes = try await store.loadAnnotationLibrary()
        let queueFeeds = try await store.loadReadingQueueFeedIDs()

        XCTAssertEqual(baselineCounts.all, 2)
        XCTAssertEqual(baselineCounts.unread, 2)
        XCTAssertEqual(baselineStarredCount, 2)
        XCTAssertEqual(baselineEntries.map(\.id), ["e-notif", "e-article"])
        XCTAssertEqual(baselineSearch.map(\.id), ["e-notif", "e-article"])
        XCTAssertEqual(baselineNotes.map(\.id), ["n-notif", "n-article"])
        XCTAssertEqual(queueFeeds, ["e-article": "feed-article", "e-notif": "feed-notif"])

        // Filtered with view 5 (Notifications) excluded
        let hidden: Set<Int> = [5]
        let filteredAllCounts = try await store.timelineCounts(view: nil, excludedViews: hidden)
        let filteredNotifCounts = try await store.timelineCounts(view: 5, excludedViews: hidden)
        let filteredStarredCount = try await store.starredCount(view: nil, excludedViews: hidden)
        let filteredNotifStarredCount = try await store.starredCount(view: 5, excludedViews: hidden)
        let filteredEntries = try await store.loadEntries(excludedViews: hidden)
        let filteredNotifEntries = try await store.loadEntries(view: 5, excludedViews: hidden)
        let filteredFeedEntries = try await store.loadEntries(feedId: "feed-notif", excludedViews: hidden)
        let filteredStarredEntries = try await store.loadEntries(starredOnly: true, excludedViews: hidden)
        let filteredSearch = try await store.searchOffline(query: "Shared Keyword", excludedViews: hidden)
        let filteredNotes = try await store.loadAnnotationLibrary(excludedViews: hidden)

        XCTAssertEqual(filteredAllCounts.all, 1)
        XCTAssertEqual(filteredAllCounts.unread, 1)
        XCTAssertEqual(filteredNotifCounts.all, 0)
        XCTAssertEqual(filteredNotifCounts.unread, 0)
        XCTAssertEqual(filteredStarredCount, 1)
        XCTAssertEqual(filteredNotifStarredCount, 0)
        XCTAssertEqual(filteredEntries.map(\.id), ["e-article"])
        XCTAssertTrue(filteredNotifEntries.isEmpty)
        XCTAssertTrue(filteredFeedEntries.isEmpty)
        XCTAssertEqual(filteredStarredEntries.map(\.id), ["e-article"])
        XCTAssertEqual(filteredSearch.map(\.id), ["e-article"])
        XCTAssertEqual(filteredNotes.map(\.id), ["n-article"])
    }

    func testExcludedFeedsAndViewsKeepOtherSocialSourcesVisible() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "hidden-accounts.sqlite"))
        let sources: [(id: String, view: Int, url: String)] = [
            ("feed-article", 0, "https://article.invalid"),
            ("feed-notif", 5, "https://notify.invalid"),
            ("feed-x-alice", 1, "x://timeline/following?account=alice"),
            ("feed-x-bob", 1, "x://timeline/following?account=bob"),
            ("feed-x-public", 1, "x://user/publicauthor"),
        ]
        try await store.applySyncDelta(.init(
            serverTime: 100,
            subscriptions: sources.map {
                .init(id: "sub-\($0.id)", feedId: $0.id, userId: "u", view: $0.view, type: "feed")
            },
            feeds: sources.map { .init(id: $0.id, title: $0.id, url: $0.url) },
            unread: sources.map { .init(id: $0.id, count: 1) },
            collections: sources.map {
                .init(entryId: "entry-\($0.id)", feedId: $0.id == "feed-x-bob" ? nil : $0.id, view: $0.view)
            },
            readingQueue: [],
            entries: sources.map {
                .init(id: "entry-\($0.id)", feedId: $0.id, title: "Shared \($0.id)", publishedAt: 10, insertedAt: 11, read: false)
            },
            hasMoreEntries: false,
            annotations: .init(notes: sources.map {
                .init(id: "note-\($0.id)", entryId: "entry-\($0.id)", content: "Note", createdAt: 20, updatedAt: 20)
            }, highlights: [])
        ))

        let views: Set<Int> = [5]
        let feeds: Set<String> = ["feed-x-bob"]
        let social = ["feed-x-alice", "feed-x-public"]
        let all = ["feed-article"] + social
        for view in [nil, 1] as [Int?] {
            let expected = view == nil ? all : social
            let counts = try await store.timelineCounts(view: view, excludedViews: views, excludedFeedIDs: feeds)
            let stars = try await store.starredCount(view: view, excludedViews: views, excludedFeedIDs: feeds)
            let entries = try await store.loadEntries(view: view, excludedViews: views, excludedFeedIDs: feeds)
            let starred = try await store.loadEntries(view: view, starredOnly: true, excludedViews: views, excludedFeedIDs: feeds)
            XCTAssertEqual(counts.all, expected.count)
            XCTAssertEqual(counts.unread, expected.count)
            XCTAssertEqual(stars, expected.count)
            XCTAssertEqual(entries.map(\.id).sorted(), expected.map { "entry-\($0)" })
            XCTAssertEqual(starred.map(\.id).sorted(), expected.map { "entry-\($0)" })
        }
        let direct = try await store.loadEntries(feedId: "feed-x-bob", excludedViews: views, excludedFeedIDs: feeds)
        let scoped = try await store.searchOffline(query: "Shared", feedId: "feed-x-bob", excludedViews: views, excludedFeedIDs: feeds)
        let results = try await store.searchOffline(query: "Shared", excludedViews: views, excludedFeedIDs: feeds)
        let onlyAccount = try await store.searchOffline(query: "Shared", excludedFeedIDs: feeds)
        let notes = try await store.loadAnnotationLibrary(excludedViews: views, excludedFeedIDs: feeds)
        XCTAssertTrue(direct.isEmpty)
        XCTAssertTrue(scoped.isEmpty)
        XCTAssertEqual(results.map(\.id).sorted(), all.map { "entry-\($0)" })
        XCTAssertEqual(onlyAccount.map(\.id).sorted(), (all + ["feed-notif"]).sorted().map { "entry-\($0)" })
        XCTAssertEqual(notes.map(\.id).sorted(), all.map { "note-\($0)" })
    }

    func testHiddenViewsKeepSharedFeedAndExcludeCollectionWithOnlyCollectionFeedID() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "shared-feed.sqlite"))
        try await store.applySyncDelta(.init(
            serverTime: 100,
            subscriptions: [
                .init(id: "article", feedId: "f", userId: "u", view: 0, type: "feed"),
                .init(id: "notification", feedId: "f", userId: "u", view: 5, type: "feed"),
            ],
            feeds: [.init(id: "f", title: "Feed", url: "https://feed.invalid")],
            unread: [], collections: [
                .init(entryId: "visible", feedId: "f", view: 0),
                .init(entryId: "hidden", feedId: "feed-x-bob", view: 1),
            ],
            readingQueue: [], entries: [
                summary("visible"),
                .init(id: "hidden", feedId: nil, title: "Archived", publishedAt: 10, insertedAt: 11, read: false),
            ], hasMoreEntries: false, annotations: .init(notes: [], highlights: [])
        ))
        let count = try await store.starredCount(excludedViews: [5], excludedFeedIDs: ["feed-x-bob"])
        let entries = try await store.loadEntries(starredOnly: true, excludedViews: [5], excludedFeedIDs: ["feed-x-bob"])
        XCTAssertEqual(count, 1)
        XCTAssertEqual(entries.map(\.id), ["visible"])
    }

    func testDeleteEntriesRemovesEntriesAndQueueAndRecalculatesUnread() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "delete-entries.sqlite"))
        try await store.applySyncDelta(makeDelta(
            entries: [
                summary("drop-unread", published: 30, read: false),
                summary("drop-read", published: 20, read: true),
                summary("keep-starred", published: 10, read: false),
            ],
            collections: [.init(entryId: "keep-starred", feedId: "f", view: 0)],
            queue: [
                .init(entryId: "drop-unread", status: .pending, addedAt: 5, updatedAt: 5),
                .init(entryId: "keep-starred", status: .pending, addedAt: 6, updatedAt: 6),
            ],
            unreadCount: 2
        ))

        try await store.deleteEntries(ids: ["drop-unread", "drop-read"])

        let remaining = try await store.loadEntries()
        XCTAssertEqual(remaining.map(\.id), ["keep-starred"])
        let queue = try await store.loadReadingQueue()
        XCTAssertEqual(queue.map(\.entryId), ["keep-starred"])
        let snapshot = try await store.loadSnapshot()
        XCTAssertEqual(snapshot.unread, [.init(id: "f", count: 1)])
    }

    func testSummaryViewsFoldDuplicateXTweetsAndPropagateReadAcrossSiblingFeeds() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "x-dedup.sqlite"))
        try await store.applySyncDelta(.init(
            serverTime: 200,
            subscriptions: [
                .init(id: "sub-follow", feedId: "fx-follow", userId: "u", view: 1, type: "feed"),
                .init(id: "sub-foryou", feedId: "fx-foryou", userId: "u", view: 1, type: "feed"),
            ],
            feeds: [
                .init(id: "fx-follow", title: "X · Following", url: "x://timeline/following?account=111"),
                .init(id: "fx-foryou", title: "X · For You", url: "x://timeline/for-you?account=111"),
            ],
            unread: [
                .init(id: "fx-follow", count: 1),
                .init(id: "fx-foryou", count: 2),
            ],
            collections: [],
            readingQueue: [],
            entries: [
                .init(
                    id: "e-foryou-dup", feedId: "fx-foryou", title: "Shared Tweet",
                    url: "https://twitter.com/Karpathy/status/1899000111",
                    publishedAt: 100, insertedAt: 105, read: false
                ),
                .init(
                    id: "e-follow-dup", feedId: "fx-follow", title: "Shared Tweet",
                    url: "https://x.com/karpathy/status/1899000111",
                    publishedAt: 100, insertedAt: 102, read: false
                ),
                .init(
                    id: "e-foryou-only", feedId: "fx-foryou", title: "Recommended Only",
                    url: "https://x.com/someone/status/1899000222",
                    publishedAt: 90, insertedAt: 95, read: false
                ),
            ],
            hasMoreEntries: false,
            annotations: .init(notes: [], highlights: [])
        ))

        // Summary views fold duplicate X tweet status URLs and prefer Following over For You.
        let socialAll = try await store.loadEntries(view: 1)
        XCTAssertEqual(socialAll.map(\.id), ["e-follow-dup", "e-foryou-only"])
        let countsBefore = try await store.timelineCounts(view: 1)
        XCTAssertEqual(countsBefore.all, 2)
        XCTAssertEqual(countsBefore.unread, 2)

        // When fx-follow is hidden (e.g. stealth account filter), fx-foryou copy surfaces cleanly.
        let stealthFiltered = try await store.loadEntries(view: 1, excludedFeedIDs: ["fx-follow"])
        XCTAssertEqual(stealthFiltered.map(\.id), ["e-foryou-dup", "e-foryou-only"])

        // Marking the Following copy read locally immediately marks the For You sibling read too.
        try await store.markEntriesRead(entryIds: ["e-follow-dup"], read: true)

        let socialUnread = try await store.loadEntries(view: 1, onlyUnread: true)
        XCTAssertEqual(socialUnread.map(\.id), ["e-foryou-only"])
        let countsAfter = try await store.timelineCounts(view: 1)
        XCTAssertEqual(countsAfter.all, 2)
        XCTAssertEqual(countsAfter.unread, 1)

        // Even single-feed view on For You sees e-foryou-dup already marked read locally.
        let forYouUnread = try await store.loadEntries(feedId: "fx-foryou", onlyUnread: true)
        XCTAssertEqual(forYouUnread.map(\.id), ["e-foryou-only"])
        let snapshot = try await store.loadSnapshot()
        let unreadMap = Dictionary(uniqueKeysWithValues: snapshot.unread.map { ($0.id, $0.count) })
        XCTAssertEqual(unreadMap["fx-follow"], 0)
        XCTAssertEqual(unreadMap["fx-foryou"], 1)
    }
}

final class TempDirectory {
    let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)

    init() throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
    }

    deinit { try? FileManager.default.removeItem(at: url) }
}

func summary(_ id: String, title: String? = nil, published: Int64 = 1, read: Bool = false) -> EntrySummary {
    .init(id: id, feedId: "f", title: title, publishedAt: published, insertedAt: published + 1, read: read)
}

func makeDelta(
    time: Int64 = 10, entries: [EntrySummary] = [], collections: [CollectionItem] = [],
    queue: [ReadingQueueItem] = [], next: String? = nil, unreadCount: Int = 2,
    annotations: EntryAnnotations = .init(notes: [], highlights: [])
) -> RemoteSyncDelta {
    .init(
        serverTime: time, subscriptions: [.init(id: "s", feedId: "f", userId: "u", view: 0, type: "feed")],
        feeds: [.init(id: "f", title: "Feed", url: "https://feed.invalid")],
        unread: [.init(id: "f", count: unreadCount)], collections: collections, readingQueue: queue,
        entries: entries, hasMoreEntries: next != nil, nextEntryCursor: next, annotations: annotations
    )
}
