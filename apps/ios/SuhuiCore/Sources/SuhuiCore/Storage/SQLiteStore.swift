import Foundation
import SQLite3

public actor SQLiteStore {
    public struct StoreError: Error, Sendable, Equatable {
        public let code: Int32
        public let message: String
    }

    private let db: SQLiteConnection
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(url: URL) throws {
        let db = try SQLiteConnection(path: url.path)
        try db.execute("""
            PRAGMA foreign_keys = ON;
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS feeds (id TEXT PRIMARY KEY, title TEXT, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS subscriptions (
                id TEXT PRIMARY KEY, feed_id TEXT, view INTEGER NOT NULL, json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS unread (id TEXT PRIMARY KEY, count INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS collections (
                entry_id TEXT PRIMARY KEY, feed_id TEXT, view INTEGER NOT NULL, created_at TEXT
            );
            CREATE TABLE IF NOT EXISTS reading_queue (
                entry_id TEXT PRIMARY KEY, status TEXT NOT NULL, added_at INTEGER NOT NULL,
                completed_at INTEGER, updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS entries (
                id TEXT PRIMARY KEY, feed_id TEXT, title TEXT, url TEXT, description TEXT, author TEXT,
                author_url TEXT, published_at INTEGER NOT NULL, inserted_at INTEGER NOT NULL,
                read INTEGER NOT NULL, read_updated_at INTEGER, has_readability INTEGER NOT NULL, readability_updated_at INTEGER,
                media_json TEXT, content TEXT, readability_content TEXT, content_cached_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS entries_recency ON entries (published_at DESC, inserted_at DESC, id DESC);
            CREATE INDEX IF NOT EXISTS entries_feed ON entries (feed_id);
            CREATE TABLE IF NOT EXISTS notes (
                id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL, deleted_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS notes_entry ON notes (entry_id);
            CREATE TABLE IF NOT EXISTS highlights (
                id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, source TEXT NOT NULL, quote TEXT NOT NULL,
                prefix TEXT NOT NULL, suffix TEXT NOT NULL, start_offset INTEGER, end_offset INTEGER,
                status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS highlights_entry ON highlights (entry_id);
            CREATE TABLE IF NOT EXISTS translations (
                entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE, language TEXT NOT NULL,
                title TEXT, description TEXT, content TEXT, readability_content TEXT, source_hash TEXT,
                complete INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_at TEXT,
                completed_batches INTEGER, total_batches INTEGER, PRIMARY KEY(entry_id, language)
            );
            CREATE TABLE IF NOT EXISTS local_translation_batches (
                entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE, language TEXT NOT NULL,
                target TEXT NOT NULL, source_hash TEXT NOT NULL, values_json TEXT NOT NULL,
                PRIMARY KEY(entry_id, language, target, source_hash)
            );
            CREATE TABLE IF NOT EXISTS pending_ops (
                id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL,
                retry_count INTEGER NOT NULL, last_error TEXT
            );
            CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS vocab_items (
                id TEXT PRIMARY KEY, lang TEXT NOT NULL, term TEXT NOT NULL, lemma TEXT NOT NULL,
                phonetic TEXT, dict_summary TEXT, ai_note TEXT, status TEXT NOT NULL DEFAULT 'new',
                review_count INTEGER NOT NULL DEFAULT 0, review_state_json TEXT, due_at INTEGER,
                last_reviewed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
            );
            CREATE UNIQUE INDEX IF NOT EXISTS unq_vocab_items_lang_lemma ON vocab_items (lang, lemma);
            CREATE INDEX IF NOT EXISTS idx_vocab_items_lang_status_updated ON vocab_items (lang, status, updated_at);
            CREATE INDEX IF NOT EXISTS idx_vocab_items_due_at ON vocab_items (due_at);
            CREATE INDEX IF NOT EXISTS idx_vocab_items_updated_at ON vocab_items (updated_at);
            CREATE TABLE IF NOT EXISTS vocab_contexts (
                id TEXT PRIMARY KEY, vocab_id TEXT NOT NULL, entry_id TEXT NOT NULL, source TEXT NOT NULL,
                sentence TEXT NOT NULL, translation TEXT, quote TEXT NOT NULL,
                prefix TEXT NOT NULL DEFAULT '', suffix TEXT NOT NULL DEFAULT '',
                start_offset INTEGER, end_offset INTEGER,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_vocab_contexts_vocab_created ON vocab_contexts (vocab_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_vocab_contexts_entry ON vocab_contexts (entry_id);
            CREATE INDEX IF NOT EXISTS idx_vocab_contexts_updated_at ON vocab_contexts (updated_at);
            CREATE TABLE IF NOT EXISTS x_entry_replies (
                id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, parent_id TEXT,
                author_name TEXT NOT NULL, author_handle TEXT NOT NULL, author_avatar TEXT,
                content_html TEXT NOT NULL, media_json TEXT, published_at INTEGER NOT NULL,
                like_count INTEGER NOT NULL DEFAULT 0, reply_count INTEGER NOT NULL DEFAULT 0,
                fetched_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_x_entry_replies_entry_published ON x_entry_replies (entry_id, published_at);
            """)
        let columns = try db.rows("PRAGMA table_info(entries)") { $0.text(1) }
        if !columns.contains("read_updated_at") {
            try db.execute("ALTER TABLE entries ADD COLUMN read_updated_at INTEGER")
        }
        try db.registerSearchFunctions()
        self.db = db
    }

    public func lastSyncTime(nodeId: String? = nil) throws -> Int64? {
        let key = nodeId.flatMap { $0.isEmpty ? nil : "last_sync_time:\($0)" } ?? "last_sync_time"
        return try db.rows("SELECT CAST(value AS INTEGER) FROM sync_meta WHERE key = ?", [.text(key)]) {
            $0.integer(0)!
        }.first
    }

    public func applySyncDelta(_ delta: RemoteSyncDelta) throws {
        try applySyncDelta(delta, checkpoint: delta.serverTime)
    }

    func applySyncDelta(_ delta: RemoteSyncDelta, checkpoint: Int64, nodeId: String? = nil) throws {
        try db.transaction {
            let allPending = try loadPendingOps()
            let pending = allPending.filter { !$0.hasConflict }
            let pendingReads = readOverrides(pending)
            var pendingStars: [String: Bool] = [:]
            for op in pending {
                if case let .star(entryId, starred, _) = op.action { pendingStars[entryId] = starred }
            }
            let pendingQueueIDs = Set(pending.compactMap { op -> String? in
                switch op.action {
                case let .queueAdd(id), let .queueComplete(id), let .queueRemove(id): id
                default: nil
                }
            })
            let localQueue = pendingQueueIDs.isEmpty
                ? [] : try loadReadingQueue().filter { pendingQueueIDs.contains($0.entryId) }
            let localStars = pendingStars.values.contains(true)
                ? try loadCollections().filter { pendingStars[$0.entryId] == true } : []
            try db.execute("""
                DELETE FROM subscriptions;
                DELETE FROM feeds;
                DELETE FROM unread;
                DELETE FROM collections;
                DELETE FROM reading_queue;
                """)
            for subscription in delta.subscriptions {
                try db.run("INSERT INTO subscriptions VALUES (?, ?, ?, ?)", [
                    .text(subscription.id), .text(subscription.feedId), .integer(Int64(subscription.view)), .text(try json(subscription)),
                ])
            }
            for feed in delta.feeds {
                try db.run("INSERT INTO feeds VALUES (?, ?, ?)", [.text(feed.id), .text(feed.title), .text(try json(feed))])
            }
            for count in delta.unread {
                try db.run("INSERT INTO unread VALUES (?, ?)", [.text(count.id), .integer(Int64(count.count))])
            }
            let localStarIDs = Set(localStars.map(\.entryId))
            let collections = delta.collections.filter {
                pendingStars[$0.entryId] != false && !localStarIDs.contains($0.entryId)
            } + localStars
            for collection in collections {
                try db.run("INSERT INTO collections VALUES (?, ?, ?, ?)", [
                    .text(collection.entryId), .text(collection.feedId), .integer(Int64(collection.view)), .text(collection.createdAt),
                ])
            }
            for item in delta.readingQueue.filter({ !pendingQueueIDs.contains($0.entryId) }) + localQueue {
                try upsertReadingQueueItem(item)
            }
            var affectedFeedIDs = Set(try feedIDs(for: pendingReads))
            for entry in delta.entries {
                let pending = pendingReads[entry.id]
                let read = try saveEntrySummary(entry, read: pending ?? entry.read, preserveReadState: pending != nil)
                if read != entry.read, let feedId = entry.feedId { affectedFeedIDs.insert(feedId) }
            }
            try recalculateUnreadCounts(feedIDs: affectedFeedIDs)
            let queuedAnnotations = Set(allPending.compactMap(\.annotationID))
            for note in delta.annotations.notes where !queuedAnnotations.contains(note.id) {
                try db.run("""
                    INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET content = excluded.content,
                        updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
                    WHERE excluded.updated_at >= notes.updated_at
                    """, [
                        .text(note.id), .text(note.entryId), .text(note.content),
                        .integer(note.createdAt), .integer(note.updatedAt), .integer(note.deletedAt),
                    ])
            }
            let queuedRelocations = Set(allPending.compactMap { op -> String? in
                if case let .relocateHighlights(entryId) = op.action { return entryId }
                return nil
            })
            for highlight in delta.annotations.highlights
            where !queuedAnnotations.contains(highlight.id) && (highlight.deletedAt != nil || !queuedRelocations.contains(highlight.entryId)) {
                try db.run("""
                    INSERT INTO highlights VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET quote = excluded.quote, prefix = excluded.prefix, suffix = excluded.suffix,
                        start_offset = excluded.start_offset, end_offset = excluded.end_offset, status = excluded.status,
                        updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
                    WHERE excluded.updated_at >= highlights.updated_at
                    """, [
                        .text(highlight.id), .text(highlight.entryId), .text(highlight.source), .text(highlight.quote),
                        .text(highlight.prefix), .text(highlight.suffix), .integer(highlight.startOffset.map(Int64.init)),
                        .integer(highlight.endOffset.map(Int64.init)), .text(highlight.status), .integer(highlight.createdAt),
                        .integer(highlight.updatedAt), .integer(highlight.deletedAt),
                    ])
            }
            let queuedVocabIDs = Set(allPending.compactMap { op -> String? in
                switch op.action {
                case .upsertVocab, .updateVocab, .reviewVocab, .deleteVocab: op.vocabID
                default: nil
                }
            })
            let queuedDeletedVocabIDs = Set(allPending.compactMap { op -> String? in
                if case let .deleteVocab(id) = op.action { return id }
                return nil
            })
            let queuedVocabContextIDs = Set(allPending.compactMap(\.vocabContextID))
            if let vocabItems = delta.vocabItems {
                for item in vocabItems where !queuedVocabIDs.contains(item.id) {
                    try upsertVocabItemFromSync(item, protectedVocabIDs: queuedVocabIDs)
                }
            }
            if let vocabContexts = delta.vocabContexts {
                for ctx in vocabContexts
                where !queuedVocabContextIDs.contains(ctx.id) && !queuedDeletedVocabIDs.contains(ctx.vocabId) {
                    try upsertVocabContextFromSync(ctx)
                }
            }
            // Partial pages are safe to reapply if the next request fails.
            if !delta.hasMoreEntries {
                try db.run("INSERT OR REPLACE INTO sync_meta VALUES ('last_sync_time', ?)", [.text(String(checkpoint))])
                if let nodeId, !nodeId.isEmpty {
                    try db.run("INSERT OR REPLACE INTO sync_meta VALUES (?, ?)", [
                        .text("last_sync_time:\(nodeId)"), .text(String(checkpoint)),
                    ])
                }
            }
        }
    }

    public func applyReadStates(_ states: [String: RemoteReadState]) throws {
        try db.transaction {
            let pendingReads = try readOverrides(loadPendingOps().filter { !$0.hasConflict })
            var affectedFeedIDs = Set<String>()
            for (id, state) in states {
                if state.deleted {
                    let deleted = try db.rows("DELETE FROM entries WHERE id = ? RETURNING feed_id", [.text(id)]) {
                        $0.text(0)
                    }
                    affectedFeedIDs.formUnion(deleted.compactMap { $0 })
                    continue
                }
                // A feed may only be partially cached. Metadata alone must not replace its server count.
                let local = try db.rows("""
                    UPDATE entries SET readability_updated_at = ?1, has_readability = has_readability OR ?1 IS NOT NULL
                    WHERE id = ?2 AND (read <> ?3 OR read_updated_at IS NOT ?4 OR readability_updated_at IS NOT ?1)
                    RETURNING feed_id, read, read_updated_at
                    """, [
                        .integer(state.readabilityUpdatedAt), .text(id), .bool(state.read), .integer(state.readUpdatedAt),
                    ]) { (feedId: $0.text(0), read: $0.bool(1), timestamp: $0.integer(2)) }.first
                guard let local else { continue }
                if local.read != state.read, let feedId = local.feedId { affectedFeedIDs.insert(feedId) }
                guard pendingReads[id] == nil,
                      local.read != state.read || local.timestamp != state.readUpdatedAt else { continue }
                if let timestamp = local.timestamp {
                    guard let incoming = state.readUpdatedAt, incoming >= timestamp else { continue }
                }
                try db.run("UPDATE entries SET read = ?, read_updated_at = ? WHERE id = ?", [
                    .bool(state.read), .integer(state.readUpdatedAt), .text(id),
                ])
            }
            try recalculateUnreadCounts(feedIDs: affectedFeedIDs)
        }
    }

    public func deleteEntries(ids: [String]) throws {
        guard !ids.isEmpty else { return }
        try db.transaction {
            var affectedFeedIDs = Set<String>()
            for id in ids {
                let deleted = try db.rows("DELETE FROM entries WHERE id = ? RETURNING feed_id", [.text(id)]) {
                    $0.text(0)
                }
                affectedFeedIDs.formUnion(deleted.compactMap { $0 })
                try db.run("DELETE FROM reading_queue WHERE entry_id = ?", [.text(id)])
            }
            try recalculateUnreadCounts(feedIDs: affectedFeedIDs)
        }
    }

    private static let contentUpdate = """
        media_json = excluded.media_json,
        content = excluded.content,
        readability_content = COALESCE(excluded.readability_content, entries.readability_content),
        has_readability = excluded.has_readability OR NULLIF(entries.readability_content, '') IS NOT NULL,
        readability_updated_at = COALESCE(excluded.readability_updated_at, entries.readability_updated_at),
        content_cached_at = COALESCE(
            excluded.content_cached_at,
            CASE WHEN NULLIF(entries.readability_content, '') IS NOT NULL THEN entries.content_cached_at END
        )
        """

    public func saveBatchContent(_ items: [RemoteBatchContentItem], language: TranslationLanguage? = nil) throws {
        try db.transaction {
            for item in items {
                let full = item.readabilityContent.flatMap { $0.allSatisfy(\.isWhitespace) ? nil : $0 }
                try db.run("""
                    INSERT INTO entries (
                        id, feed_id, title, url, description, author, published_at, inserted_at, read,
                        has_readability, readability_updated_at, media_json, content, readability_content, content_cached_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET feed_id = excluded.feed_id, title = excluded.title, url = excluded.url,
                        description = excluded.description, author = excluded.author, published_at = excluded.published_at,
                        \(Self.contentUpdate)
                    """, [
                        .text(item.id), .text(item.feedId), .text(item.title), .text(item.url), .text(item.description),
                        .text(item.author), .integer(item.publishedAt),
                        .bool(full?.isEmpty == false || item.readabilityUpdatedAt != nil),
                        .integer(item.readabilityUpdatedAt), .text(try item.media.map(json)), .text(item.content),
                        .text(full), .integer(cacheTime(content: item.content, readability: full)),
                    ])
                if let translation = item.translation, let language {
                    let complete = translation.content?.isEmpty == false
                        || (item.content?.isEmpty != false && translation.title?.isEmpty == false)
                    try saveTranslation(PersistedEntryTranslation(
                        entryId: item.id, language: language, title: translation.title, description: translation.description,
                        content: translation.content, readabilityContent: translation.readabilityContent,
                        sourceHash: translation.sourceHash, createdAt: translation.createdAt, complete: complete
                    ))
                }
            }
        }
    }

    public func saveEntrySummaries(_ entries: [EntrySummary]) throws {
        try db.transaction {
            for entry in entries {
                _ = try saveEntrySummary(entry, read: entry.read, preserveReadState: true)
            }
        }
    }

    private func saveEntrySummary(_ entry: EntrySummary, read: Bool, preserveReadState: Bool) throws -> Bool {
        let acceptRead = "NOT :preserve AND (entries.read_updated_at IS NULL OR excluded.read_updated_at >= entries.read_updated_at)"
        return try db.rows("""
            INSERT INTO entries (
                id, feed_id, title, url, description, author, published_at, inserted_at,
                read, read_updated_at, has_readability, readability_updated_at, media_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET feed_id = excluded.feed_id, title = excluded.title, url = excluded.url,
                description = excluded.description, author = excluded.author, published_at = excluded.published_at,
                inserted_at = excluded.inserted_at,
                read = CASE WHEN \(acceptRead) THEN excluded.read ELSE entries.read END,
                read_updated_at = CASE WHEN \(acceptRead) THEN excluded.read_updated_at ELSE entries.read_updated_at END,
                has_readability = excluded.has_readability OR NULLIF(entries.readability_content, '') IS NOT NULL,
                readability_updated_at = excluded.readability_updated_at, media_json = excluded.media_json
            RETURNING read
            """, [
                .text(entry.id), .text(entry.feedId), .text(entry.title), .text(entry.url), .text(entry.description),
                .text(entry.author), .integer(entry.publishedAt), .integer(entry.insertedAt),
                .bool(read), .integer(entry.readUpdatedAt),
                .bool(entry.hasReadability), .integer(entry.readabilityUpdatedAt), .text(try entry.media.map(json)), .bool(preserveReadState),
            ]) { $0.bool(0) }[0]
    }

    public func saveEntryDetail(_ detail: EntryDetail, preserveReadState: Bool = false) throws {
        let full = detail.readabilityContent.flatMap { $0.allSatisfy(\.isWhitespace) ? nil : $0 }
        try db.run("""
            INSERT INTO entries (
                id, feed_id, title, url, description, author, author_url, published_at, inserted_at, read,
                has_readability, readability_updated_at, media_json, content, readability_content, content_cached_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET feed_id = excluded.feed_id, title = excluded.title, url = excluded.url,
                description = excluded.description, author = excluded.author, author_url = excluded.author_url,
                published_at = excluded.published_at, inserted_at = excluded.inserted_at,
                read = CASE WHEN ? OR entries.read_updated_at IS NOT NULL THEN entries.read ELSE excluded.read END,
                \(Self.contentUpdate)
            """, [
                .text(detail.id), .text(detail.feedId), .text(detail.title), .text(detail.url), .text(detail.description),
                .text(detail.author), .text(detail.authorUrl), .integer(detail.publishedAt), .integer(detail.insertedAt), .bool(detail.read),
                .bool(full?.isEmpty == false || detail.readabilityUpdatedAt != nil),
                .integer(detail.readabilityUpdatedAt), .text(try detail.media.map(json)), .text(detail.content),
                .text(full), .integer(cacheTime(content: detail.content, readability: full)), .bool(preserveReadState),
            ])
    }

    public func saveReadability(entryId: String, content: String) throws {
        try db.run("""
            UPDATE entries SET readability_content = ?,
                has_readability = ? OR readability_updated_at IS NOT NULL,
                content_cached_at = CASE WHEN NULLIF(content, '') IS NULL AND ? = '' THEN NULL ELSE ? END
            WHERE id = ?
            """, [.text(content), .bool(!content.isEmpty), .text(content), .integer(Self.now), .text(entryId)])
    }

    public func localTranslationBatches(
        entryId: String, language: TranslationLanguage, target: TranslationTarget
    ) throws -> [LocalTranslationBatch] {
        try db.rows("""
            SELECT target, source_hash, values_json FROM local_translation_batches
            WHERE entry_id = ? AND language = ? AND target IN ('title', ?)
            """, [.text(entryId), .text(language.rawValue), .text(target.rawValue)]) {
                LocalTranslationBatch(target: $0.text(0)!, sourceHash: $0.text(1)!,
                                      values: try decode([String].self, $0.text(2)!))
            }
    }

    public func saveLocalTranslationBatches(
        entryId: String, language: TranslationLanguage, batches: [LocalTranslationBatch]
    ) throws {
        try db.transaction {
            for batch in batches {
                try db.run("""
                    INSERT INTO local_translation_batches VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(entry_id, language, target, source_hash) DO UPDATE SET values_json = excluded.values_json
                    """, [.text(entryId), .text(language.rawValue), .text(batch.target),
                          .text(batch.sourceHash), .text(try json(batch.values))])
            }
        }
    }

    public func deleteLocalTranslationBatches(
        entryId: String, language: TranslationLanguage, target: TranslationTarget
    ) throws {
        try db.run("""
            DELETE FROM local_translation_batches WHERE entry_id = ? AND language = ? AND target IN ('title', ?)
            """, [.text(entryId), .text(language.rawValue), .text(target.rawValue)])
    }

    public func deleteLocalTranslationBatches(
        entryId: String, language: TranslationLanguage, target: String, hashes: Set<String>
    ) throws {
        guard !hashes.isEmpty else { return }
        let slots = Array(repeating: "?", count: hashes.count).joined(separator: ",")
        try db.run("""
            DELETE FROM local_translation_batches WHERE entry_id = ? AND language = ? AND target = ?
            AND source_hash IN (\(slots))
            """, [.text(entryId), .text(language.rawValue), .text(target)] + hashes.map { .text($0) })
    }

    public func archiveLocalTranslation(_ result: PersistedEntryTranslation, target: TranslationTarget) throws {
        let column = target == .content ? "content" : "readability_content"
        let html = target == .content ? result.content : result.readabilityContent
        try db.transaction {
            try db.run("""
                INSERT INTO translations (entry_id, language, title, \(column), complete, updated_at,
                                          completed_batches, total_batches)
                VALUES (?, ?, ?, ?, 1, ?, ?, ?)
                ON CONFLICT(entry_id, language) DO UPDATE SET title = excluded.title, \(column) = excluded.\(column),
                    complete = 1, updated_at = excluded.updated_at, completed_batches = excluded.completed_batches,
                    total_batches = excluded.total_batches
                """, [.text(result.entryId), .text(result.language.rawValue), .text(result.title), .text(html),
                      .integer(Self.now), .integer(result.completedBatches.map(Int64.init)),
                      .integer(result.totalBatches.map(Int64.init))])
            try deleteLocalTranslationBatches(entryId: result.entryId, language: result.language, target: target)
        }
    }

    public func saveServerTranslation(_ result: PersistedEntryTranslation, target: TranslationTarget) throws {
        try db.transaction {
            try saveTranslation(result)
            if result.complete {
                try deleteLocalTranslationBatches(entryId: result.entryId, language: result.language, target: target)
            }
        }
    }

    public func saveTranslation(_ translation: PersistedEntryTranslation) throws {
        try db.run("""
            INSERT INTO translations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(entry_id, language) DO UPDATE SET title = excluded.title, description = excluded.description,
                content = excluded.content, readability_content = excluded.readability_content, source_hash = excluded.source_hash,
                complete = excluded.complete, updated_at = excluded.updated_at, created_at = excluded.created_at,
                completed_batches = excluded.completed_batches, total_batches = excluded.total_batches
            """, [
                .text(translation.entryId), .text(translation.language.rawValue), .text(translation.title), .text(translation.description),
                .text(translation.content), .text(translation.readabilityContent), .text(translation.sourceHash), .bool(translation.complete),
                .integer(Self.now), .text(translation.createdAt), .integer(translation.completedBatches.map(Int64.init)),
                .integer(translation.totalBatches.map(Int64.init)),
            ])
    }

    public func loadSubscriptions() throws -> [SubscriptionItem] {
        try db.rows("SELECT json FROM subscriptions ORDER BY id") { try decode(SubscriptionItem.self, $0.text(0)!) }
    }

    public func loadFeeds() throws -> [FeedItem] {
        try db.rows("SELECT json FROM feeds ORDER BY id") { try decode(FeedItem.self, $0.text(0)!) }
    }

    public func loadUnreadCounts() throws -> [UnreadCountItem] {
        try db.rows("SELECT id, count FROM unread ORDER BY id") {
            UnreadCountItem(id: $0.text(0)!, count: Int($0.integer(1)!))
        }
    }

    public func loadCollections() throws -> [CollectionItem] {
        try db.rows("SELECT entry_id, feed_id, view, created_at FROM collections ORDER BY created_at DESC, entry_id DESC") {
            CollectionItem(entryId: $0.text(0)!, feedId: $0.text(1), view: Int($0.integer(2)!), createdAt: $0.text(3))
        }
    }

    public func loadReadingQueue(status: ReadingQueueStatus? = nil) throws -> [ReadingQueueItem] {
        try db.rows("""
            SELECT entry_id, status, added_at, completed_at, updated_at FROM reading_queue
            WHERE (? IS NULL OR status = ?)
            ORDER BY updated_at DESC, entry_id DESC
            """, [.text(status?.rawValue), .text(status?.rawValue)]) {
                ReadingQueueItem(
                    entryId: $0.text(0)!, status: ReadingQueueStatus(rawValue: $0.text(1)!)!, addedAt: $0.integer(2)!,
                    completedAt: $0.integer(3), updatedAt: $0.integer(4)!
                )
            }
    }

    public func loadReadingQueueFeedIDs() throws -> [String: String] {
        var result: [String: String] = [:]
        _ = try db.rows("""
            SELECT rq.entry_id, e.feed_id
            FROM reading_queue rq
            JOIN entries e ON e.id = rq.entry_id
            WHERE e.feed_id IS NOT NULL
            """) {
                result[$0.text(0)!] = $0.text(1)!
            }
        return result
    }

    public func loadSnapshot() throws -> (
        subscriptions: [SubscriptionItem], feeds: [FeedItem], unread: [UnreadCountItem],
        collections: [CollectionItem], readingQueue: [ReadingQueueItem], cachedEntriesCount: Int,
        pendingOps: [PendingOutboxOp], lastSyncTime: Int64?
    ) {
        try (loadSubscriptions(), loadFeeds(), loadUnreadCounts(), loadCollections(), loadReadingQueue(),
             cachedContentStats().cachedEntries, loadPendingOps(), lastSyncTime())
    }

    public enum EntryOrder: Sendable {
        case newest, oldest, unreadFirst
    }

    private static let timeline = """
        (e.feed_id IS NULL OR (
            e.feed_id IN (SELECT id FROM feeds)
            AND e.feed_id NOT IN (
                SELECT feed_id FROM subscriptions
                WHERE feed_id IS NOT NULL AND json_extract(json, '$.hideFromTimeline') = 1
            )
        ))
        """

    private static func outsideHiddenViews(_ feed: String, parameter: String = "?") -> String {
        // A feed shared with a visible subscription must remain available.
        """
        (\(feed) IS NULL OR \(feed) NOT IN (
            SELECT feed_id FROM subscriptions WHERE feed_id IS NOT NULL
            GROUP BY feed_id HAVING MIN(view IN (SELECT value FROM json_each(\(parameter)))) = 1
        ))
        """
    }

    private static func outsideHiddenFeeds(_ feed: String, parameter: String = "?") -> String {
        "(\(feed) IS NULL OR \(feed) NOT IN (SELECT value FROM json_each(\(parameter))))"
    }

    public func timelineCounts(
        view: Int? = nil, excludedViews: Set<Int> = [], excludedFeedIDs: Set<String> = []
    ) throws -> (all: Int, unread: Int) {
        var filters: [String] = []
        var arguments: [SQLValue] = []
        if let view {
            if excludedViews.contains(view) { return (0, 0) }
            filters.append("""
                e.feed_id IN (SELECT id FROM feeds)
                AND EXISTS (
                    SELECT 1 FROM subscriptions s
                    WHERE s.feed_id = e.feed_id
                      AND s.view = ?
                      AND COALESCE(json_extract(s.json, '$.hideFromTimeline'), 0) != 1
                )
                """)
            arguments.append(.integer(Int64(view)))
        } else {
            filters.append(Self.timeline)
            if !excludedViews.isEmpty {
                filters.append(Self.outsideHiddenViews("e.feed_id"))
                arguments.append(.text(try json(excludedViews.sorted())))
            }
        }
        if !excludedFeedIDs.isEmpty {
            filters.append(Self.outsideHiddenFeeds("e.feed_id"))
            arguments.append(.text(try json(excludedFeedIDs.sorted())))
        }
        return try db.rows("""
            WITH deduped AS (
                SELECT MAX(e.read) AS is_read
                FROM entries e
                WHERE \(filters.joined(separator: " AND "))
                GROUP BY suhui_entry_dedup_key(e.id, e.url)
            )
            SELECT count(*), count(CASE WHEN is_read = 0 THEN 1 END) FROM deduped
            """, arguments) { (Int($0.integer(0)!), Int($0.integer(1)!)) }[0]
    }

    public func starredCount(
        view: Int? = nil, excludedViews: Set<Int> = [], excludedFeedIDs: Set<String> = []
    ) throws -> Int {
        if let view, excludedViews.contains(view) { return 0 }
        if view == nil && excludedViews.isEmpty && excludedFeedIDs.isEmpty {
            return try db.rows("SELECT count(*) FROM collections") { Int($0.integer(0)!) }[0]
        }
        var filters: [String] = []
        var arguments: [SQLValue] = []
        if let view {
            filters.append("c.view = ?")
            arguments.append(.integer(Int64(view)))
        } else if !excludedViews.isEmpty {
            let excludedJSON = try json(excludedViews.sorted())
            filters.append("c.view NOT IN (SELECT value FROM json_each(?))")
            filters.append(Self.outsideHiddenViews("COALESCE(c.feed_id, e.feed_id)"))
            arguments += [.text(excludedJSON), .text(excludedJSON)]
        }
        if !excludedFeedIDs.isEmpty {
            filters.append(Self.outsideHiddenFeeds("COALESCE(c.feed_id, e.feed_id)"))
            arguments.append(.text(try json(excludedFeedIDs.sorted())))
        }
        return try db.rows("""
            SELECT count(*) FROM collections c
            LEFT JOIN entries e ON e.id = c.entry_id
            WHERE \(filters.joined(separator: " AND "))
            """, arguments) { Int($0.integer(0)!) }[0]
    }

    public func loadEntries(
        feedId: String? = nil, view: Int? = nil, onlyUnread: Bool = false, starredOnly: Bool = false,
        limit: Int = 50, offset: Int = 0, feedIDs: [String]? = nil, order: EntryOrder = .newest,
        published: Range<Int64>? = nil, excludedViews: Set<Int> = [], excludedFeedIDs: Set<String> = []
    ) throws -> [EntrySummary] {
        if let view, excludedViews.contains(view) { return [] }
        if let feedId, excludedFeedIDs.contains(feedId) { return [] }
        var filters = ["1 = 1"]
        var arguments: [SQLValue] = []
        if !excludedViews.isEmpty {
            let excludedJSON = try json(excludedViews.sorted())
            filters.append(Self.outsideHiddenViews("e.feed_id"))
            arguments.append(.text(excludedJSON))
            if starredOnly {
                filters.append("c.view NOT IN (SELECT value FROM json_each(?))")
                arguments.append(.text(excludedJSON))
            }
        }
        if !excludedFeedIDs.isEmpty {
            let excludedJSON = try json(excludedFeedIDs.sorted())
            filters.append(Self.outsideHiddenFeeds("e.feed_id"))
            arguments.append(.text(excludedJSON))
            if starredOnly {
                filters.append(Self.outsideHiddenFeeds("COALESCE(c.feed_id, e.feed_id)"))
                arguments.append(.text(excludedJSON))
            }
        }
        if let feedId {
            filters.append("e.feed_id = ?")
            arguments.append(.text(feedId))
        }
        if starredOnly {
            filters.append("c.entry_id IS NOT NULL")
            if let view {
                filters.append("c.view = ?")
                arguments.append(.integer(Int64(view)))
            }
        } else if feedId == nil {
            if let view {
                if feedIDs == nil {
                    filters.append("""
                        e.feed_id IN (SELECT id FROM feeds)
                        AND EXISTS (
                            SELECT 1 FROM subscriptions s
                            WHERE s.feed_id = e.feed_id
                              AND s.view = ?
                              AND COALESCE(json_extract(s.json, '$.hideFromTimeline'), 0) != 1
                        )
                        """)
                } else {
                    filters.append("""
                        e.feed_id IN (SELECT id FROM feeds)
                        AND EXISTS (
                            SELECT 1 FROM subscriptions s
                            WHERE s.feed_id = e.feed_id
                              AND s.view = ?
                        )
                        """)
                }
                arguments.append(.integer(Int64(view)))
            } else {
                filters.append(
                    feedIDs == nil
                        ? Self.timeline
                        : "(e.feed_id IS NULL OR EXISTS (SELECT 1 FROM feeds f WHERE f.id = e.feed_id))"
                )
            }
        }
        if let feedIDs {
            if feedIDs.isEmpty { return [] }
            filters.append("e.feed_id IN (SELECT value FROM json_each(?))")
            arguments.append(.text(try json(feedIDs)))
        }
        if let published {
            filters.append("e.published_at >= ? AND e.published_at < ?")
            arguments += [.integer(published.lowerBound), .integer(published.upperBound)]
        }
        let foldXDuplicates = feedId == nil && !starredOnly
        if onlyUnread && !foldXDuplicates { filters.append("e.read = 0") }
        arguments.append(contentsOf: [.integer(Int64(max(0, limit))), .integer(Int64(max(0, offset)))])
        if foldXDuplicates {
            let rankedSorting: String
            switch order {
            case .newest: rankedSorting = "published_at DESC, inserted_at DESC, id DESC"
            case .oldest: rankedSorting = "published_at ASC, inserted_at ASC, id ASC"
            case .unreadFirst: rankedSorting = "effective_read ASC, published_at DESC, inserted_at DESC, id DESC"
            }
            let unreadWhere = onlyUnread ? " AND effective_read = 0" : ""
            return try db.rows("""
                WITH ranked AS (
                    SELECT e.id, e.feed_id, e.title, e.url, e.description, e.author, e.published_at, e.inserted_at,
                        MAX(e.read) OVER (PARTITION BY suhui_entry_dedup_key(e.id, e.url)) AS effective_read,
                        e.has_readability, e.readability_updated_at, e.media_json,
                        c.entry_id IS NOT NULL AS is_starred,
                        e.content_cached_at IS NOT NULL AS is_cached,
                        e.read_updated_at,
                        ROW_NUMBER() OVER (
                            PARTITION BY suhui_entry_dedup_key(e.id, e.url)
                            ORDER BY
                                (c.entry_id IS NOT NULL) DESC,
                                (EXISTS (
                                    SELECT 1 FROM feeds f
                                    WHERE f.id = e.feed_id
                                      AND lower(COALESCE(json_extract(f.json, '$.url'), '')) NOT LIKE 'x://timeline/for-you%'
                                )) DESC,
                                (e.content_cached_at IS NOT NULL) DESC,
                                e.published_at DESC,
                                e.inserted_at ASC,
                                e.id ASC
                        ) AS rn
                    FROM entries e
                    LEFT JOIN collections c ON c.entry_id = e.id
                    WHERE \(filters.joined(separator: " AND "))
                )
                SELECT id, feed_id, title, url, description, author, published_at, inserted_at,
                    effective_read, has_readability, readability_updated_at, media_json, is_starred,
                    is_cached, read_updated_at
                FROM ranked
                WHERE rn = 1\(unreadWhere)
                ORDER BY \(rankedSorting) LIMIT ? OFFSET ?
                """, arguments) {
                    EntrySummary(
                        id: $0.text(0)!, feedId: $0.text(1), title: $0.text(2), url: $0.text(3), description: $0.text(4),
                        author: $0.text(5), publishedAt: $0.integer(6)!, insertedAt: $0.integer(7)!, read: $0.bool(8),
                        readUpdatedAt: $0.integer(14), hasReadability: $0.bool(9), readabilityUpdatedAt: $0.integer(10),
                        media: try $0.text(11).map { try decode([EntryMedia].self, $0) }, starred: $0.bool(12),
                        hasCachedContent: $0.bool(13)
                    )
                }
        }
        let sorting: String
        switch order {
        case .newest: sorting = "e.published_at DESC, e.inserted_at DESC, e.id DESC"
        case .oldest: sorting = "e.published_at ASC, e.inserted_at ASC, e.id ASC"
        case .unreadFirst: sorting = "e.read ASC, e.published_at DESC, e.inserted_at DESC, e.id DESC"
        }
        return try db.rows("""
            SELECT e.id, e.feed_id, e.title, e.url, e.description, e.author, e.published_at, e.inserted_at,
                e.read, e.has_readability, e.readability_updated_at, e.media_json, c.entry_id IS NOT NULL,
                e.content_cached_at IS NOT NULL, e.read_updated_at
            FROM entries e LEFT JOIN collections c ON c.entry_id = e.id
            WHERE \(filters.joined(separator: " AND "))
            ORDER BY \(sorting) LIMIT ? OFFSET ?
            """, arguments) {
                EntrySummary(
                    id: $0.text(0)!, feedId: $0.text(1), title: $0.text(2), url: $0.text(3), description: $0.text(4),
                    author: $0.text(5), publishedAt: $0.integer(6)!, insertedAt: $0.integer(7)!, read: $0.bool(8),
                    readUpdatedAt: $0.integer(14), hasReadability: $0.bool(9), readabilityUpdatedAt: $0.integer(10),
                    media: try $0.text(11).map { try decode([EntryMedia].self, $0) }, starred: $0.bool(12),
                    hasCachedContent: $0.bool(13)
                )
            }
    }

    public func hasCachedContent(entryID: String) throws -> Bool {
        try db.rows("SELECT content_cached_at IS NOT NULL FROM entries WHERE id = ?", [.text(entryID)]) {
            $0.bool(0)
        }.first ?? false
    }

    public func loadEntryDetail(id: String) throws -> EntryDetail? {
        try db.rows("""
            SELECT id, feed_id, title, url, content, readability_content, readability_updated_at, description,
                author, author_url, published_at, inserted_at, read, media_json
            FROM entries WHERE id = ?
            """, [.text(id)]) {
                EntryDetail(
                    id: $0.text(0)!, feedId: $0.text(1), title: $0.text(2), url: $0.text(3), content: $0.text(4),
                    readabilityContent: $0.text(5), readabilityUpdatedAt: $0.integer(6), description: $0.text(7),
                    author: $0.text(8), authorUrl: $0.text(9), publishedAt: $0.integer(10)!, insertedAt: $0.integer(11)!,
                    read: $0.bool(12), media: try $0.text(13).map { try decode([EntryMedia].self, $0) }
                )
            }.first
    }

    public func loadAnnotations(entryId: String) throws -> EntryAnnotations {
        let notes = try db.rows("""
            SELECT id, content, created_at, updated_at FROM notes
            WHERE entry_id = ? AND deleted_at IS NULL ORDER BY created_at, id
            """, [.text(entryId)]) {
                EntryNote(id: $0.text(0)!, entryId: entryId, content: $0.text(1)!, createdAt: $0.integer(2)!, updatedAt: $0.integer(3)!)
            }
        let highlights = try db.rows("""
            SELECT id, source, quote, prefix, suffix, start_offset, end_offset, status, created_at, updated_at FROM highlights
            WHERE entry_id = ? AND deleted_at IS NULL ORDER BY created_at, id
            """, [.text(entryId)]) {
                EntryHighlight(
                    id: $0.text(0)!, entryId: entryId, source: $0.text(1)!, quote: $0.text(2)!, prefix: $0.text(3)!,
                    suffix: $0.text(4)!, startOffset: $0.integer(5).map(Int.init), endOffset: $0.integer(6).map(Int.init),
                    status: $0.text(7)!, createdAt: $0.integer(8)!, updatedAt: $0.integer(9)!
                )
            }
        return EntryAnnotations(notes: notes, highlights: highlights)
    }

    public func loadAnnotationLibrary(
        kind: AnnotationKind? = nil, limit: Int = 50, offset: Int = 0,
        excludedViews: Set<Int> = [], excludedFeedIDs: Set<String> = []
    ) throws -> [AnnotationLibraryItem] {
        var whereClauses = ["(? IS NULL OR a.kind = ?)"]
        var arguments: [SQLValue] = [.text(kind?.rawValue), .text(kind?.rawValue)]
        if !excludedViews.isEmpty {
            whereClauses.append(Self.outsideHiddenViews("e.feed_id"))
            arguments.append(.text(try json(excludedViews.sorted())))
        }
        if !excludedFeedIDs.isEmpty {
            whereClauses.append(Self.outsideHiddenFeeds("e.feed_id"))
            arguments.append(.text(try json(excludedFeedIDs.sorted())))
        }
        arguments.append(contentsOf: [.integer(Int64(max(0, limit))), .integer(Int64(max(0, offset)))])
        return try db.rows("""
            WITH annotations AS (
                SELECT id, entry_id, 'note' AS kind, content, updated_at, NULL AS source, NULL AS status
                FROM notes WHERE deleted_at IS NULL
                UNION ALL
                SELECT id, entry_id, 'highlight', quote, updated_at, source, status FROM highlights WHERE deleted_at IS NULL
            )
            SELECT a.id, a.entry_id, a.kind, a.content, a.updated_at, a.source, a.status, e.id, e.title, e.feed_id, f.title
            FROM annotations a LEFT JOIN entries e ON e.id = a.entry_id LEFT JOIN feeds f ON f.id = e.feed_id
            WHERE \(whereClauses.joined(separator: " AND "))
            ORDER BY a.updated_at DESC, a.id DESC, a.kind DESC LIMIT ? OFFSET ?
            """, arguments) {
                AnnotationLibraryItem(
                    id: $0.text(0)!, entryId: $0.text(1)!, kind: AnnotationKind(rawValue: $0.text(2)!)!, content: $0.text(3)!,
                    updatedAt: $0.integer(4)!, source: $0.text(5), status: $0.text(6), articleId: $0.text(7),
                    articleTitle: $0.text(8), feedId: $0.text(9), feedTitle: $0.text(10)
                )
            }
    }

    public func loadTranslation(entryId: String, language: TranslationLanguage) throws -> PersistedEntryTranslation? {
        try db.rows("""
            SELECT title, description, content, readability_content, source_hash, complete, created_at, completed_batches, total_batches
            FROM translations WHERE entry_id = ? AND language = ?
            """, [.text(entryId), .text(language.rawValue)]) {
                PersistedEntryTranslation(
                    entryId: entryId, language: language, title: $0.text(0), description: $0.text(1), content: $0.text(2),
                    readabilityContent: $0.text(3), sourceHash: $0.text(4), createdAt: $0.text(6), complete: $0.bool(5),
                    completedBatches: $0.integer(7).map(Int.init), totalBatches: $0.integer(8).map(Int.init)
                )
            }.first
    }

    public func cachedContentStats() throws -> (cachedEntries: Int, pendingOps: Int) {
        try db.rows("""
            SELECT (SELECT count(*) FROM entries WHERE content_cached_at IS NOT NULL), (SELECT count(*) FROM pending_ops)
            """) { (Int($0.integer(0)!), Int($0.integer(1)!)) }[0]
    }

    public func markEntriesRead(entryIds: [String], read: Bool, enqueue: Bool = true) throws {
        if entryIds.isEmpty { return }
        try db.transaction {
            let now = Self.now
            var orderedIDs: [String] = []
            var seenIDs = Set<String>()
            var seenTweetIDs = Set<String>()
            for id in entryIds where seenIDs.insert(id).inserted {
                orderedIDs.append(id)
                let tweetIDs = try db.rows(
                    "SELECT suhui_x_tweet_id(url) FROM entries WHERE id = ? AND suhui_x_tweet_id(url) IS NOT NULL",
                    [.text(id)]
                ) { $0.text(0) }.compactMap { $0 }
                for tweetID in tweetIDs where seenTweetIDs.insert(tweetID).inserted {
                    let siblings = try db.rows(
                        "SELECT id FROM entries WHERE suhui_x_tweet_id(url) = ? ORDER BY id",
                        [.text(tweetID)]
                    ) { $0.text(0)! }
                    for sibling in siblings where seenIDs.insert(sibling).inserted {
                        orderedIDs.append(sibling)
                    }
                }
            }
            for id in orderedIDs {
                try db.run("""
                    UPDATE unread SET count = max(0, count + ?)
                    WHERE id = (SELECT feed_id FROM entries WHERE id = ? AND read <> ?)
                    """, [.integer(read ? -1 : 1), .text(id), .bool(read)])
                try db.run("UPDATE entries SET read = ?, read_updated_at = ? WHERE id = ?", [
                    .bool(read), .integer(now), .text(id),
                ])
            }
            if enqueue { try enqueuePendingOp(.init(action: .markRead(entryIds: orderedIDs, read: read))) }
        }
    }

    public func setEntryStar(
        entryId: String, feedId: String?, view: Int, starred: Bool, enqueue: Bool = true
    ) throws {
        try db.transaction {
            if starred {
                try db.run("""
                    INSERT INTO collections VALUES (?, ?, ?, ?)
                    ON CONFLICT(entry_id) DO UPDATE SET feed_id = excluded.feed_id, view = excluded.view
                    """, [
                        .text(entryId), .text(feedId), .integer(Int64(view)), .text(Date().ISO8601Format()),
                    ])
            } else {
                try db.run("DELETE FROM collections WHERE entry_id = ?", [.text(entryId)])
            }
            if enqueue { try enqueuePendingOp(.init(action: .star(entryId: entryId, starred: starred, view: view))) }
        }
    }

    public func enqueuePendingOp(_ op: PendingOutboxOp) throws {
        try db.run("INSERT INTO pending_ops VALUES (?, ?, ?, ?, ?, ?)", [
            .text(op.id), .text(op.kind), .text(try json(op.action)), .integer(op.createdAt),
            .integer(Int64(op.retryCount)), .text(op.lastError),
        ])
    }

    public func loadPendingOps() throws -> [PendingOutboxOp] {
        try db.rows("SELECT id, payload_json, created_at, retry_count, last_error FROM pending_ops ORDER BY created_at, rowid") {
            PendingOutboxOp(
                id: $0.text(0)!, action: try decode(PendingOutboxOp.Action.self, $0.text(1)!),
                createdAt: $0.integer(2)!, retryCount: Int($0.integer(3)!), lastError: $0.text(4)
            )
        }
    }

    public func removePendingOp(id: String) throws {
        try db.run("DELETE FROM pending_ops WHERE id = ?", [.text(id)])
    }

    public func recordPendingOpFailure(id: String, error: String) throws {
        try db.run("UPDATE pending_ops SET retry_count = retry_count + 1, last_error = ? WHERE id = ?", [.text(error), .text(id)])
    }

    public func changeReadingQueue(entryId: String, status: ReadingQueueStatus?) throws {
        try db.transaction {
            let action: PendingOutboxOp.Action
            switch status {
            case .pending:
                try upsertReadingQueueItem(.init(entryId: entryId, status: .pending, addedAt: Self.now, updatedAt: Self.now))
                action = .queueAdd(entryId: entryId)
            case .completed:
                try db.run(
                    "UPDATE reading_queue SET status = 'completed', completed_at = ?, updated_at = ? WHERE entry_id = ?",
                    [.integer(Self.now), .integer(Self.now), .text(entryId)]
                )
                action = .queueComplete(entryId: entryId)
            case nil:
                try removeReadingQueueItem(entryId: entryId)
                action = .queueRemove(entryId: entryId)
            }
            try enqueuePendingOp(.init(action: action))
        }
    }

    public func upsertReadingQueueItem(_ item: ReadingQueueItem) throws {
        try db.run("""
            INSERT INTO reading_queue VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(entry_id) DO UPDATE SET status = excluded.status, added_at = excluded.added_at,
                completed_at = excluded.completed_at, updated_at = excluded.updated_at
            """, [
                .text(item.entryId), .text(item.status.rawValue), .integer(item.addedAt),
                .integer(item.completedAt), .integer(item.updatedAt),
            ])
    }

    public func removeReadingQueueItem(entryId: String) throws {
        try db.run("DELETE FROM reading_queue WHERE entry_id = ?", [.text(entryId)])
    }

    public func upsertNote(_ note: EntryNote) throws {
        try db.run("""
            INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET content = excluded.content,
                updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
            """, [
                .text(note.id), .text(note.entryId), .text(note.content),
                .integer(note.createdAt), .integer(note.updatedAt), .integer(note.deletedAt),
            ])
    }

    public func markNoteDeleted(id: String, deletedAt: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)) throws {
        try db.run("UPDATE notes SET deleted_at = ?, updated_at = ? WHERE id = ?", [.integer(deletedAt), .integer(deletedAt), .text(id)])
    }

    public func upsertHighlight(_ highlight: EntryHighlight) throws {
        try db.run("""
            INSERT INTO highlights VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET quote = excluded.quote, prefix = excluded.prefix, suffix = excluded.suffix,
                start_offset = excluded.start_offset, end_offset = excluded.end_offset, status = excluded.status,
                updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
            """, [
                .text(highlight.id), .text(highlight.entryId), .text(highlight.source), .text(highlight.quote),
                .text(highlight.prefix), .text(highlight.suffix), .integer(highlight.startOffset.map(Int64.init)),
                .integer(highlight.endOffset.map(Int64.init)), .text(highlight.status), .integer(highlight.createdAt),
                .integer(highlight.updatedAt), .integer(highlight.deletedAt),
            ])
    }

    public func markHighlightDeleted(id: String, deletedAt: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)) throws {
        try db.run("UPDATE highlights SET deleted_at = ?, updated_at = ? WHERE id = ?", [.integer(deletedAt), .integer(deletedAt), .text(id)])
    }

    public func stageNote(_ note: EntryNote, expectedUpdatedAt: Int64? = nil) throws {
        try db.transaction {
            let existing = try loadPendingOps().first { $0.annotationID == note.id }
            let action: PendingOutboxOp.Action
            if let expectedUpdatedAt {
                let current = try db.rows("SELECT updated_at FROM notes WHERE id = ? AND deleted_at IS NULL",
                                          [.text(note.id)]) { $0.integer(0) }.first ?? nil
                guard current == expectedUpdatedAt, existing?.hasConflict != true else {
                    throw SuhuiAPIError.httpError(statusCode: 409, code: "NOTE_CONFLICT", message: nil)
                }
                switch existing?.action {
                case .createNote:
                    action = .createNote(entryId: note.entryId, content: note.content)
                case let .updateNote(_, _, originalTimestamp):
                    action = .updateNote(id: note.id, content: note.content, expectedUpdatedAt: originalTimestamp)
                default:
                    action = .updateNote(id: note.id, content: note.content, expectedUpdatedAt: expectedUpdatedAt)
                }
            } else {
                action = .createNote(entryId: note.entryId, content: note.content)
            }
            try upsertNote(note)
            if let existing {
                try db.run("UPDATE pending_ops SET payload_json = ? WHERE id = ?",
                           [.text(try json(action)), .text(existing.id)])
            } else {
                try enqueuePendingOp(.init(id: expectedUpdatedAt == nil ? note.id : UUID().uuidString, action: action))
            }
        }
    }

    public func stageHighlight(_ highlight: EntryHighlight) throws {
        try db.transaction {
            try upsertHighlight(highlight)
            try enqueuePendingOp(.init(id: highlight.id, action: .createHighlight(
                entryId: highlight.entryId, source: highlight.source, quote: highlight.quote,
                prefix: highlight.prefix, suffix: highlight.suffix,
                startOffset: highlight.startOffset, endOffset: highlight.endOffset
            )))
        }
    }

    public func stageAnnotationDeletion(id: String, kind: AnnotationKind) throws {
        try db.transaction {
            let table = kind == .note ? "notes" : "highlights"
            let exists = try db.rows("SELECT 1 FROM \(table) WHERE id = ? AND deleted_at IS NULL",
                                     [.text(id)]) { $0.bool(0) }.first ?? false
            guard exists else {
                throw SuhuiAPIError.httpError(statusCode: 409, code: nil, message: "标注已变更，请刷新后重试。")
            }
            let pending = try loadPendingOps().filter { $0.annotationID == id }
            for op in pending { try removePendingOp(id: op.id) }
            switch kind {
            case .note: try markNoteDeleted(id: id)
            case .highlight: try markHighlightDeleted(id: id)
            }
            if !pending.contains(where: { $0.id == id }) {
                try enqueuePendingOp(.init(action: kind == .note ? .deleteNote(id: id) : .deleteHighlight(id: id)))
            }
        }
    }

    public func stageHighlightRelocation(entryId: String) throws {
        guard let entry = try loadEntryDetail(id: entryId),
              entry.content != nil || entry.readabilityContent != nil else {
            throw HighlightAnchorError.notFound
        }
        let rss = entry.content.map(articleText)
        let readability = entry.readabilityContent.map(articleText)
        try db.transaction {
            for highlight in try loadAnnotations(entryId: entryId).highlights {
                guard let source = highlight.source == "rss" ? rss : readability else { continue }
                // An anchor that cannot be relocated still belongs in the library.
                let anchor = try? createHighlightAnchor(text: source, quote: highlight.quote, prefix: highlight.prefix,
                                                        suffix: highlight.suffix, startOffset: highlight.startOffset,
                                                        endOffset: highlight.endOffset)
                try upsertHighlight(.init(id: highlight.id, entryId: entryId, source: highlight.source,
                                          quote: highlight.quote, prefix: anchor?.prefix ?? highlight.prefix,
                                          suffix: anchor?.suffix ?? highlight.suffix, startOffset: anchor?.startOffset,
                                          endOffset: anchor?.endOffset, status: anchor?.status ?? "orphaned",
                                          createdAt: highlight.createdAt, updatedAt: highlight.updatedAt))
            }
            if try !loadPendingOps().contains(where: { $0.action == .relocateHighlights(entryId: entryId) }) {
                try enqueuePendingOp(.init(action: .relocateHighlights(entryId: entryId)))
            }
        }
    }

    public func resetPendingOpFailures() throws {
        try db.execute("UPDATE pending_ops SET last_error = NULL")
    }

    public func annotationEntryID(for op: PendingOutboxOp) throws -> String? {
        switch op.action {
        case let .updateNote(id, _, _), let .deleteNote(id):
            try db.rows("SELECT entry_id FROM notes WHERE id = ?", [.text(id)]) { $0.text(0) }.first ?? nil
        case let .deleteHighlight(id):
            try db.rows("SELECT entry_id FROM highlights WHERE id = ?", [.text(id)]) { $0.text(0) }.first ?? nil
        case let .relocateHighlights(entryId): entryId
        default: nil
        }
    }

    public func discardPendingOp(_ op: PendingOutboxOp, remote: EntryAnnotations?) throws {
        try db.transaction {
            switch op.action {
            case .createNote: try db.run("DELETE FROM notes WHERE id = ?", [.text(op.id)])
            case .createHighlight: try db.run("DELETE FROM highlights WHERE id = ?", [.text(op.id)])
            case let .updateNote(id, _, _), let .deleteNote(id):
                if let note = remote?.notes.first(where: { $0.id == id }) { try upsertNote(note) }
                else { try db.run("DELETE FROM notes WHERE id = ?", [.text(id)]) }
            case let .deleteHighlight(id):
                if let highlight = remote?.highlights.first(where: { $0.id == id }) { try upsertHighlight(highlight) }
                else { try db.run("DELETE FROM highlights WHERE id = ?", [.text(id)]) }
            case .relocateHighlights:
                try applyRelocatedHighlights(remote?.highlights ?? [])
            default: break
            }
            try removePendingOp(id: op.id)
        }
    }

    public func applyRelocatedHighlights(_ highlights: [EntryHighlight]) throws {
        let pending = Set(try loadPendingOps().compactMap(\.annotationID))
        for highlight in highlights where !pending.contains(highlight.id) { try upsertHighlight(highlight) }
    }

    public func resolveNoteConflict(with note: EntryNote) throws {
        try db.transaction {
            for op in try loadPendingOps() where op.annotationID == note.id && op.hasConflict {
                try removePendingOp(id: op.id)
            }
            try upsertNote(note)
        }
    }

    func finishNoteOp(_ op: PendingOutboxOp, note: EntryNote) throws {
        try db.transaction {
            try upsertNote(note)
            if case .createNote = op.action, op.annotationID != note.id {
                try db.run("DELETE FROM notes WHERE id = ?", [.text(op.id)])
            }
            try removePendingOp(id: op.id)
        }
    }

    func finishHighlightOp(_ op: PendingOutboxOp, highlight: EntryHighlight) throws {
        try db.transaction {
            try upsertHighlight(highlight)
            if op.annotationID != highlight.id {
                try db.run("DELETE FROM highlights WHERE id = ?", [.text(op.id)])
            }
            try removePendingOp(id: op.id)
        }
    }

    public func clearCachedContent() throws {
        try db.transaction {
            try db.execute("""
                UPDATE entries SET content = NULL, readability_content = NULL, content_cached_at = NULL;
                DELETE FROM translations;
                DELETE FROM local_translation_batches;
                """)
        }
    }

    public func resetAll() throws {
        try db.transaction {
            try db.execute("""
                DELETE FROM feeds;
                DELETE FROM subscriptions;
                DELETE FROM unread;
                DELETE FROM collections;
                DELETE FROM reading_queue;
                DELETE FROM entries;
                DELETE FROM notes;
                DELETE FROM highlights;
                DELETE FROM translations;
                DELETE FROM pending_ops;
                DELETE FROM sync_meta;
                DELETE FROM vocab_items;
                DELETE FROM vocab_contexts;
                DELETE FROM x_entry_replies;
                """)
        }
    }

    // MARK: - Vocabulary Storage & Outbox

    public func loadVocabItem(id: String, includeDeleted: Bool = false) throws -> VocabItem? {
        try db.rows("""
            SELECT id, lang, term, lemma, phonetic, dict_summary, ai_note, status, review_count,
                review_state_json, due_at, last_reviewed_at, created_at, updated_at, deleted_at
            FROM vocab_items
            WHERE id = ? AND (? OR deleted_at IS NULL)
            LIMIT 1
            """, [.text(id), .bool(includeDeleted)]) { try decodeVocabItem($0) }.first
    }

    public func loadVocabItem(lang: String, lemma: String, includeDeleted: Bool = false) throws -> VocabItem? {
        let normalizedLang = try requireNonEmpty(lang, field: "lang").lowercased()
        let normalizedLemma = try requireNonEmpty(lemma, field: "lemma").lowercased()
        return try db.rows("""
            SELECT id, lang, term, lemma, phonetic, dict_summary, ai_note, status, review_count,
                review_state_json, due_at, last_reviewed_at, created_at, updated_at, deleted_at
            FROM vocab_items
            WHERE lang = ? AND lemma = ? AND (? OR deleted_at IS NULL)
            LIMIT 1
            """, [.text(normalizedLang), .text(normalizedLemma), .bool(includeDeleted)]) { try decodeVocabItem($0) }.first
    }

    public func loadVocabItemWithContexts(id: String) throws -> VocabItemWithContexts? {
        guard let item = try loadVocabItem(id: id) else { return nil }
        let contexts = try loadVocabContextsWithEntry(vocabIDs: [item.id])
        return VocabItemWithContexts(item: item, contexts: contexts)
    }

    public func loadActiveVocabItems(lang: String, statuses: [VocabStatus]? = nil) throws -> [VocabItem] {
        let normalizedLang = try requireNonEmpty(lang, field: "lang").lowercased()
        if let statuses, !statuses.isEmpty {
            return try db.rows("""
                SELECT id, lang, term, lemma, phonetic, dict_summary, ai_note, status, review_count,
                    review_state_json, due_at, last_reviewed_at, created_at, updated_at, deleted_at
                FROM vocab_items
                WHERE lang = ? AND deleted_at IS NULL
                  AND status IN (SELECT value FROM json_each(?))
                ORDER BY updated_at DESC, id DESC
                """, [.text(normalizedLang), .text(try json(statuses.map(\.rawValue)))]) { try decodeVocabItem($0) }
        }
        return try db.rows("""
            SELECT id, lang, term, lemma, phonetic, dict_summary, ai_note, status, review_count,
                review_state_json, due_at, last_reviewed_at, created_at, updated_at, deleted_at
            FROM vocab_items
            WHERE lang = ? AND deleted_at IS NULL
            ORDER BY updated_at DESC, id DESC
            """, [.text(normalizedLang)]) { try decodeVocabItem($0) }
    }

    /// Upsert a vocab item keyed by `(lang, lemma)` with clean soft-delete revival.
    @discardableResult
    public func upsertVocabItem(_ input: VocabUpsertInput, enqueue: Bool = false) throws -> VocabItem {
        let lang = try requireNonEmpty(input.lang, field: "lang").lowercased()
        let lemma = try requireNonEmpty(input.lemma, field: "lemma").lowercased()
        let term = try requireNonEmpty(input.term, field: "term")
        let now = input.now ?? Self.now

        var saved: VocabItem!
        try db.transaction {
            let existing = try loadVocabItem(lang: lang, lemma: lemma, includeDeleted: true)
            let isRevive = existing != nil && existing?.deletedAt != nil
            let isBrandNew = existing == nil

            let item: VocabItem
            if let existing, !isRevive {
                item = VocabItem(
                    id: existing.id,
                    lang: lang,
                    term: term,
                    lemma: lemma,
                    phonetic: input.phonetic ?? existing.phonetic,
                    dictSummary: input.dictSummary ?? existing.dictSummary,
                    aiNote: input.aiNote ?? existing.aiNote,
                    status: input.status ?? existing.status,
                    reviewCount: input.reviewCount ?? existing.reviewCount,
                    reviewState: input.reviewState ?? existing.reviewState,
                    dueAt: input.dueAt ?? existing.dueAt,
                    lastReviewedAt: input.lastReviewedAt ?? existing.lastReviewedAt,
                    createdAt: existing.createdAt,
                    updatedAt: now,
                    deletedAt: nil
                )
            } else {
                let requestedID = input.id?.trimmingCharacters(in: .whitespacesAndNewlines)
                let resolvedID = existing?.id ?? ((requestedID?.isEmpty == false ? requestedID : nil) ?? UUID().uuidString)
                item = VocabItem(
                    id: resolvedID,
                    lang: lang,
                    term: term,
                    lemma: lemma,
                    phonetic: input.phonetic,
                    dictSummary: input.dictSummary,
                    aiNote: input.aiNote,
                    status: input.status ?? .new,
                    reviewCount: input.reviewCount ?? 0,
                    reviewState: input.reviewState,
                    dueAt: input.dueAt,
                    lastReviewedAt: input.lastReviewedAt,
                    createdAt: existing?.createdAt ?? now,
                    updatedAt: now,
                    deletedAt: nil
                )
            }

            try writeVocabItem(item)
            saved = item

            if enqueue {
                let queuedInput = VocabUpsertInput(
                    id: item.id,
                    lang: item.lang,
                    term: item.term,
                    lemma: item.lemma,
                    phonetic: input.phonetic,
                    dictSummary: input.dictSummary,
                    aiNote: input.aiNote,
                    status: input.status ?? (isBrandNew || isRevive ? item.status : nil),
                    reviewCount: input.reviewCount,
                    reviewState: input.reviewState,
                    dueAt: input.dueAt,
                    lastReviewedAt: input.lastReviewedAt,
                    now: now
                )
                try enqueuePendingOp(.init(
                    id: isBrandNew ? item.id : UUID().uuidString,
                    action: .upsertVocab(queuedInput),
                    createdAt: now
                ))
            }
        }
        return saved
    }

    @discardableResult
    public func stageVocabUpsert(_ input: VocabUpsertInput) throws -> VocabItem {
        try upsertVocabItem(input, enqueue: true)
    }

    @discardableResult
    public func updateVocabItem(
        id: String,
        patch: VocabUpdateInput,
        enqueue: Bool = false
    ) throws -> VocabItem? {
        var updated: VocabItem?
        try db.transaction {
            guard let existing = try loadVocabItem(id: id) else { return }
            let now = patch.updatedAt ?? Self.now
            let nextTerm = try patch.term.map { try requireNonEmpty($0, field: "term") } ?? existing.term
            let next = VocabItem(
                id: existing.id,
                lang: existing.lang,
                term: nextTerm,
                lemma: existing.lemma,
                phonetic: patch.phonetic ?? existing.phonetic,
                dictSummary: patch.dictSummary ?? existing.dictSummary,
                aiNote: patch.aiNote ?? existing.aiNote,
                status: patch.status ?? existing.status,
                reviewCount: patch.reviewCount ?? existing.reviewCount,
                reviewState: patch.reviewState ?? existing.reviewState,
                dueAt: patch.dueAt ?? existing.dueAt,
                lastReviewedAt: patch.lastReviewedAt ?? existing.lastReviewedAt,
                createdAt: existing.createdAt,
                updatedAt: now,
                deletedAt: nil
            )
            try writeVocabItem(next)
            updated = next
            if enqueue {
                try enqueuePendingOp(.init(action: .updateVocab(id: id, patch: patch), createdAt: now))
            }
        }
        return updated
    }

    @discardableResult
    public func stageVocabUpdate(id: String, patch: VocabUpdateInput) throws -> VocabItem? {
        try updateVocabItem(id: id, patch: patch, enqueue: true)
    }

    @discardableResult
    public func recordVocabReview(
        id: String,
        rating: VocabReviewRating,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        enqueue: Bool = false
    ) throws -> VocabItem? {
        var updated: VocabItem?
        try db.transaction {
            guard let existing = try loadVocabItem(id: id) else { return }
            let schedule = try FSRSReviewScheduler.schedule(item: existing, rating: rating, now: now)
            let next = FSRSReviewScheduler.applying(schedule, to: existing)
            try writeVocabItem(next)
            updated = next
            if enqueue {
                try enqueuePendingOp(.init(
                    action: .reviewVocab(id: id, rating: rating, reviewedAt: now),
                    createdAt: now
                ))
            }
        }
        return updated
    }

    @discardableResult
    public func stageVocabReview(
        id: String,
        rating: VocabReviewRating,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)
    ) throws -> VocabItem? {
        try recordVocabReview(id: id, rating: rating, now: now, enqueue: true)
    }

    @discardableResult
    public func deleteVocabItem(
        id: String,
        deletedAt: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        enqueue: Bool = false
    ) throws -> Bool {
        var didDelete = false
        try db.transaction {
            guard try loadVocabItem(id: id) != nil else { return }
            try db.run(
                "UPDATE vocab_items SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
                [.integer(deletedAt), .integer(deletedAt), .text(id)]
            )
            try db.run(
                "UPDATE vocab_contexts SET deleted_at = ?, updated_at = ? WHERE vocab_id = ? AND deleted_at IS NULL",
                [.integer(deletedAt), .integer(deletedAt), .text(id)]
            )
            didDelete = true
            if enqueue {
                let pendingForVocab = try loadPendingOps().filter { $0.vocabID == id }
                let createdLocallyOnly = pendingForVocab.contains { $0.id == id }
                for op in pendingForVocab {
                    try removePendingOp(id: op.id)
                }
                if !createdLocallyOnly {
                    try enqueuePendingOp(.init(action: .deleteVocab(id: id), createdAt: deletedAt))
                }
            }
        }
        return didDelete
    }

    @discardableResult
    public func stageVocabDelete(
        id: String,
        deletedAt: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)
    ) throws -> Bool {
        try deleteVocabItem(id: id, deletedAt: deletedAt, enqueue: true)
    }

    /// Attach a sentence context to a vocab item, deduplicating identical occurrences within `(vocabId, entryId, source)`.
    @discardableResult
    public func attachVocabContext(_ input: VocabContextAttachInput, enqueue: Bool = false) throws -> VocabContext {
        let vocabId = try requireNonEmpty(input.vocabId, field: "vocabId")
        let entryId = try requireNonEmpty(input.entryId, field: "entryId")
        let sentence = try requireNonEmpty(input.sentence, field: "sentence")
        let quote = try requireNonEmpty(input.quote, field: "quote")
        let now = input.now ?? Self.now

        var saved: VocabContext!
        try db.transaction {
            let existingRows = try db.rows("""
                SELECT id, vocab_id, entry_id, source, sentence, translation, quote, prefix, suffix,
                    start_offset, end_offset, created_at, updated_at, deleted_at
                FROM vocab_contexts
                WHERE vocab_id = ? AND entry_id = ? AND source = ? AND deleted_at IS NULL
                """, [.text(vocabId), .text(entryId), .text(input.source.rawValue)]) { try decodeVocabContext($0) }

            let normalizedSentence = collapseArticleWhitespace(sentence).lowercased()
            let normalizedQuote = collapseArticleWhitespace(quote).lowercased()

            let duplicate = existingRows.first { row in
                if let start = input.startOffset, let end = input.endOffset,
                   row.startOffset == start, row.endOffset == end,
                   collapseArticleWhitespace(row.quote).lowercased() == normalizedQuote {
                    return true
                }
                return collapseArticleWhitespace(row.sentence).lowercased() == normalizedSentence
                    && collapseArticleWhitespace(row.quote).lowercased() == normalizedQuote
            }

            if let duplicate {
                let needsUpdate =
                    (input.translation != nil && input.translation != duplicate.translation)
                    || (input.startOffset != nil && duplicate.startOffset == nil)
                    || (input.endOffset != nil && duplicate.endOffset == nil)
                    || (!input.prefix.isEmpty && duplicate.prefix.isEmpty)
                    || (!input.suffix.isEmpty && duplicate.suffix.isEmpty)

                if !needsUpdate {
                    saved = duplicate
                    return
                }

                let merged = VocabContext(
                    id: duplicate.id,
                    vocabId: duplicate.vocabId,
                    entryId: duplicate.entryId,
                    source: duplicate.source,
                    sentence: duplicate.sentence,
                    translation: input.translation ?? duplicate.translation,
                    quote: duplicate.quote,
                    prefix: input.prefix.isEmpty ? duplicate.prefix : input.prefix,
                    suffix: input.suffix.isEmpty ? duplicate.suffix : input.suffix,
                    startOffset: input.startOffset ?? duplicate.startOffset,
                    endOffset: input.endOffset ?? duplicate.endOffset,
                    createdAt: duplicate.createdAt,
                    updatedAt: now,
                    deletedAt: nil
                )
                try writeVocabContext(merged)
                saved = merged
            } else {
                let requestedID = input.id?.trimmingCharacters(in: .whitespacesAndNewlines)
                let resolvedID = (requestedID?.isEmpty == false ? requestedID : nil) ?? UUID().uuidString
                let created = VocabContext(
                    id: resolvedID,
                    vocabId: vocabId,
                    entryId: entryId,
                    source: input.source,
                    sentence: sentence,
                    translation: input.translation,
                    quote: quote,
                    prefix: input.prefix,
                    suffix: input.suffix,
                    startOffset: input.startOffset,
                    endOffset: input.endOffset,
                    createdAt: now,
                    updatedAt: now,
                    deletedAt: nil
                )
                try writeVocabContext(created)
                saved = created
            }

            if enqueue {
                let queuedInput = VocabContextAttachInput(
                    id: saved.id,
                    vocabId: saved.vocabId,
                    entryId: saved.entryId,
                    source: saved.source,
                    sentence: saved.sentence,
                    translation: saved.translation,
                    quote: saved.quote,
                    prefix: saved.prefix,
                    suffix: saved.suffix,
                    startOffset: saved.startOffset,
                    endOffset: saved.endOffset,
                    now: now
                )
                let action = PendingOutboxOp.Action.attachVocabContext(queuedInput)
                if try loadPendingOps().contains(where: { $0.id == saved.id }) {
                    try db.run("UPDATE pending_ops SET payload_json = ? WHERE id = ?", [
                        .text(try json(action)), .text(saved.id),
                    ])
                } else {
                    try enqueuePendingOp(.init(id: saved.id, action: action, createdAt: now))
                }
            }
        }
        return saved
    }

    @discardableResult
    public func stageVocabContextAttach(_ input: VocabContextAttachInput) throws -> VocabContext {
        try attachVocabContext(input, enqueue: true)
    }

    public func loadVocabContexts(entryId: String) throws -> [VocabContext] {
        try db.rows("""
            SELECT id, vocab_id, entry_id, source, sentence, translation, quote, prefix, suffix,
                start_offset, end_offset, created_at, updated_at, deleted_at
            FROM vocab_contexts
            WHERE entry_id = ? AND deleted_at IS NULL
            ORDER BY CASE WHEN start_offset IS NULL THEN 1 ELSE 0 END ASC, start_offset ASC, created_at ASC
            """, [.text(entryId)]) { try decodeVocabContext($0) }
    }

    public func loadVocabList(
        lang: String? = nil,
        status: VocabStatus? = nil,
        sourceType: VocabSourceFilter = .all,
        query: String? = nil,
        limit: Int = 50,
        offset: Int = 0,
        includeDeleted: Bool = false
    ) throws -> VocabListResult {
        let clampedLimit = max(1, min(limit, 500))
        let clampedOffset = max(0, offset)
        var filters = ["1 = 1"]
        var args: [SQLValue] = []

        if !includeDeleted {
            filters.append("v.deleted_at IS NULL")
        }
        if let lang = lang?.trimmingCharacters(in: .whitespacesAndNewlines), !lang.isEmpty {
            filters.append("v.lang = ?")
            args.append(.text(lang.lowercased()))
        }
        if let status {
            filters.append("v.status = ?")
            args.append(.text(status.rawValue))
        }
        if sourceType == .x {
            filters.append("""
                EXISTS (
                    SELECT 1 FROM vocab_contexts c
                    LEFT JOIN entries e ON e.id = c.entry_id
                    LEFT JOIN feeds f ON f.id = e.feed_id
                    WHERE c.vocab_id = v.id AND c.deleted_at IS NULL
                      AND (c.source = 'x_reply' OR lower(coalesce(json_extract(f.json, '$.url'), '')) LIKE 'x://%')
                )
                """)
        } else if sourceType == .rss {
            filters.append("""
                EXISTS (
                    SELECT 1 FROM vocab_contexts c
                    LEFT JOIN entries e ON e.id = c.entry_id
                    LEFT JOIN feeds f ON f.id = e.feed_id
                    WHERE c.vocab_id = v.id AND c.deleted_at IS NULL
                      AND c.source <> 'x_reply'
                      AND lower(coalesce(json_extract(f.json, '$.url'), '')) NOT LIKE 'x://%'
                )
                """)
        }
        if let keyword = query?.trimmingCharacters(in: .whitespacesAndNewlines), !keyword.isEmpty {
            filters.append("""
                (
                    suhui_contains(v.term, ?)
                    OR suhui_contains(v.lemma, ?)
                    OR suhui_contains(v.dict_summary, ?)
                    OR suhui_contains(v.ai_note, ?)
                    OR EXISTS (
                        SELECT 1 FROM vocab_contexts c
                        WHERE c.vocab_id = v.id AND c.deleted_at IS NULL
                          AND (
                              suhui_contains(c.sentence, ?)
                              OR suhui_contains(c.translation, ?)
                              OR suhui_contains(c.quote, ?)
                          )
                    )
                )
                """)
            for _ in 0..<7 { args.append(.text(keyword)) }
        }

        let whereClause = filters.joined(separator: " AND ")
        let total = try db.rows("SELECT count(*) FROM vocab_items v WHERE \(whereClause)", args) {
            Int($0.integer(0)!)
        }[0]

        var pageArgs = args
        pageArgs.append(.integer(Int64(clampedLimit)))
        pageArgs.append(.integer(Int64(clampedOffset)))
        let items = try db.rows("""
            SELECT v.id, v.lang, v.term, v.lemma, v.phonetic, v.dict_summary, v.ai_note, v.status,
                v.review_count, v.review_state_json, v.due_at, v.last_reviewed_at, v.created_at,
                v.updated_at, v.deleted_at
            FROM vocab_items v
            WHERE \(whereClause)
            ORDER BY v.updated_at DESC, v.id DESC
            LIMIT ? OFFSET ?
            """, pageArgs) { try decodeVocabItem($0) }

        return VocabListResult(items: try hydrateVocabContexts(items), total: total)
    }

    public func loadDueVocabItems(
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        lang: String? = nil,
        limit: Int = 20,
        includeNew: Bool = true
    ) throws -> [VocabItemWithContexts] {
        let clampedLimit = max(1, min(limit, 200))
        var filters = ["deleted_at IS NULL", "status <> 'mastered'"]
        var args: [SQLValue] = []

        if let lang = lang?.trimmingCharacters(in: .whitespacesAndNewlines), !lang.isEmpty {
            filters.append("lang = ?")
            args.append(.text(lang.lowercased()))
        }
        if includeNew {
            filters.append("(due_at IS NULL OR due_at <= ?)")
            args.append(.integer(now))
        } else {
            filters.append("due_at IS NOT NULL AND due_at <= ?")
            args.append(.integer(now))
        }
        args.append(.integer(Int64(clampedLimit)))

        let items = try db.rows("""
            SELECT id, lang, term, lemma, phonetic, dict_summary, ai_note, status, review_count,
                review_state_json, due_at, last_reviewed_at, created_at, updated_at, deleted_at
            FROM vocab_items
            WHERE \(filters.joined(separator: " AND "))
            ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC, due_at ASC, created_at ASC, id ASC
            LIMIT ?
            """, args) { try decodeVocabItem($0) }

        return try hydrateVocabContexts(items)
    }

    func finishVocabOp(_ op: PendingOutboxOp, item: VocabItem) throws {
        try db.transaction {
            if let localID = op.vocabID, localID != item.id {
                try db.run("UPDATE vocab_contexts SET vocab_id = ? WHERE vocab_id = ?", [.text(item.id), .text(localID)])
                try remapPendingVocabID(from: localID, to: item.id, excludingOpID: op.id)
                try db.run("DELETE FROM vocab_items WHERE id = ?", [.text(localID)])
            }
            if let conflicting = try loadVocabItem(lang: item.lang, lemma: item.lemma, includeDeleted: true),
               conflicting.id != item.id {
                try db.run("UPDATE vocab_contexts SET vocab_id = ? WHERE vocab_id = ?", [.text(item.id), .text(conflicting.id)])
                try remapPendingVocabID(from: conflicting.id, to: item.id, excludingOpID: op.id)
                try db.run("DELETE FROM vocab_items WHERE id = ?", [.text(conflicting.id)])
            }
            try writeVocabItem(item)
            try removePendingOp(id: op.id)
        }
    }

    func finishVocabContextOp(_ op: PendingOutboxOp, context: VocabContext) throws {
        try db.transaction {
            if let localID = op.vocabContextID, localID != context.id {
                try db.run("DELETE FROM vocab_contexts WHERE id = ?", [.text(localID)])
            }
            try writeVocabContext(context)
            try removePendingOp(id: op.id)
        }
    }

    private func remapPendingVocabID(from oldID: String, to newID: String, excludingOpID: String) throws {
        for pending in try loadPendingOps() where pending.id != excludingOpID && pending.vocabID == oldID {
            let remapped: PendingOutboxOp.Action?
            switch pending.action {
            case let .upsertVocab(input):
                remapped = .upsertVocab(VocabUpsertInput(
                    id: newID, lang: input.lang, term: input.term, lemma: input.lemma,
                    phonetic: input.phonetic, dictSummary: input.dictSummary, aiNote: input.aiNote,
                    status: input.status, reviewCount: input.reviewCount, reviewState: input.reviewState,
                    dueAt: input.dueAt, lastReviewedAt: input.lastReviewedAt, now: input.now
                ))
            case let .updateVocab(_, patch):
                remapped = .updateVocab(id: newID, patch: patch)
            case let .reviewVocab(_, rating, reviewedAt):
                remapped = .reviewVocab(id: newID, rating: rating, reviewedAt: reviewedAt)
            case .deleteVocab:
                remapped = .deleteVocab(id: newID)
            case let .attachVocabContext(input):
                remapped = .attachVocabContext(VocabContextAttachInput(
                    id: input.id, vocabId: newID, entryId: input.entryId, source: input.source,
                    sentence: input.sentence, translation: input.translation, quote: input.quote,
                    prefix: input.prefix, suffix: input.suffix,
                    startOffset: input.startOffset, endOffset: input.endOffset, now: input.now
                ))
            default:
                remapped = nil
            }
            if let remapped {
                try db.run("UPDATE pending_ops SET payload_json = ? WHERE id = ?", [.text(try json(remapped)), .text(pending.id)])
            }
        }
    }

    private func upsertVocabItemFromSync(_ item: VocabItem, protectedVocabIDs: Set<String>) throws {
        let normalizedLang = item.lang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalizedLemma = item.lemma.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalizedTerm = item.term.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !item.id.isEmpty, !normalizedLang.isEmpty, !normalizedLemma.isEmpty, !normalizedTerm.isEmpty else {
            return
        }
        let normalized = VocabItem(
            id: item.id, lang: normalizedLang, term: normalizedTerm, lemma: normalizedLemma,
            phonetic: item.phonetic, dictSummary: item.dictSummary, aiNote: item.aiNote,
            status: item.status, reviewCount: item.reviewCount, reviewState: item.reviewState,
            dueAt: item.dueAt, lastReviewedAt: item.lastReviewedAt,
            createdAt: item.createdAt, updatedAt: item.updatedAt, deletedAt: item.deletedAt
        )

        if let existingById = try loadVocabItem(id: normalized.id, includeDeleted: true) {
            if existingById.updatedAt > normalized.updatedAt { return }
            if let byLemma = try loadVocabItem(lang: normalized.lang, lemma: normalized.lemma, includeDeleted: true),
               byLemma.id != normalized.id {
                if protectedVocabIDs.contains(byLemma.id) || byLemma.updatedAt > normalized.updatedAt { return }
                try db.run("UPDATE vocab_contexts SET vocab_id = ? WHERE vocab_id = ?", [.text(normalized.id), .text(byLemma.id)])
                try db.run("DELETE FROM vocab_items WHERE id = ?", [.text(byLemma.id)])
            }
            try writeVocabItem(normalized)
            return
        }

        if let existingByLemma = try loadVocabItem(lang: normalized.lang, lemma: normalized.lemma, includeDeleted: true) {
            if protectedVocabIDs.contains(existingByLemma.id) || existingByLemma.updatedAt > normalized.updatedAt {
                return
            }
            try db.run("UPDATE vocab_contexts SET vocab_id = ? WHERE vocab_id = ?", [.text(normalized.id), .text(existingByLemma.id)])
            try db.run("DELETE FROM vocab_items WHERE id = ?", [.text(existingByLemma.id)])
            try writeVocabItem(normalized)
            return
        }

        try writeVocabItem(normalized)
    }

    private func upsertVocabContextFromSync(_ ctx: VocabContext) throws {
        guard !ctx.id.isEmpty, !ctx.vocabId.isEmpty, !ctx.entryId.isEmpty else { return }
        try db.run("""
            INSERT INTO vocab_contexts (
                id, vocab_id, entry_id, source, sentence, translation, quote, prefix, suffix,
                start_offset, end_offset, created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                vocab_id = excluded.vocab_id,
                entry_id = excluded.entry_id,
                source = excluded.source,
                sentence = excluded.sentence,
                translation = excluded.translation,
                quote = excluded.quote,
                prefix = excluded.prefix,
                suffix = excluded.suffix,
                start_offset = excluded.start_offset,
                end_offset = excluded.end_offset,
                updated_at = excluded.updated_at,
                deleted_at = excluded.deleted_at
            WHERE excluded.updated_at >= vocab_contexts.updated_at
            """, [
                .text(ctx.id), .text(ctx.vocabId), .text(ctx.entryId), .text(ctx.source.rawValue),
                .text(ctx.sentence), .text(ctx.translation), .text(ctx.quote), .text(ctx.prefix),
                .text(ctx.suffix), .integer(ctx.startOffset.map(Int64.init)), .integer(ctx.endOffset.map(Int64.init)),
                .integer(ctx.createdAt), .integer(ctx.updatedAt), .integer(ctx.deletedAt),
            ])
    }

    private func writeVocabItem(_ item: VocabItem) throws {
        let stateJson = try item.reviewState.map(json)
        try db.run("""
            INSERT INTO vocab_items (
                id, lang, term, lemma, phonetic, dict_summary, ai_note, status, review_count,
                review_state_json, due_at, last_reviewed_at, created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                lang = excluded.lang,
                term = excluded.term,
                lemma = excluded.lemma,
                phonetic = excluded.phonetic,
                dict_summary = excluded.dict_summary,
                ai_note = excluded.ai_note,
                status = excluded.status,
                review_count = excluded.review_count,
                review_state_json = excluded.review_state_json,
                due_at = excluded.due_at,
                last_reviewed_at = excluded.last_reviewed_at,
                updated_at = excluded.updated_at,
                deleted_at = excluded.deleted_at
            """, [
                .text(item.id), .text(item.lang), .text(item.term), .text(item.lemma),
                .text(item.phonetic), .text(item.dictSummary), .text(item.aiNote), .text(item.status.rawValue),
                .integer(Int64(item.reviewCount)), .text(stateJson), .integer(item.dueAt),
                .integer(item.lastReviewedAt), .integer(item.createdAt), .integer(item.updatedAt),
                .integer(item.deletedAt),
            ])
    }

    private func writeVocabContext(_ ctx: VocabContext) throws {
        try db.run("""
            INSERT INTO vocab_contexts (
                id, vocab_id, entry_id, source, sentence, translation, quote, prefix, suffix,
                start_offset, end_offset, created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                vocab_id = excluded.vocab_id,
                entry_id = excluded.entry_id,
                source = excluded.source,
                sentence = excluded.sentence,
                translation = excluded.translation,
                quote = excluded.quote,
                prefix = excluded.prefix,
                suffix = excluded.suffix,
                start_offset = excluded.start_offset,
                end_offset = excluded.end_offset,
                updated_at = excluded.updated_at,
                deleted_at = excluded.deleted_at
            """, [
                .text(ctx.id), .text(ctx.vocabId), .text(ctx.entryId), .text(ctx.source.rawValue),
                .text(ctx.sentence), .text(ctx.translation), .text(ctx.quote), .text(ctx.prefix),
                .text(ctx.suffix), .integer(ctx.startOffset.map(Int64.init)), .integer(ctx.endOffset.map(Int64.init)),
                .integer(ctx.createdAt), .integer(ctx.updatedAt), .integer(ctx.deletedAt),
            ])
    }

    private func loadVocabContextsWithEntry(vocabIDs: [String]) throws -> [VocabContextWithEntry] {
        guard !vocabIDs.isEmpty else { return [] }
        return try db.rows("""
            SELECT c.id, c.vocab_id, c.entry_id, c.source, c.sentence, c.translation, c.quote,
                c.prefix, c.suffix, c.start_offset, c.end_offset, c.created_at, c.updated_at, c.deleted_at,
                e.id, e.title, e.url, e.feed_id, f.title, json_extract(f.json, '$.url')
            FROM vocab_contexts c
            LEFT JOIN entries e ON e.id = c.entry_id
            LEFT JOIN feeds f ON f.id = e.feed_id
            WHERE c.vocab_id IN (SELECT value FROM json_each(?)) AND c.deleted_at IS NULL
            ORDER BY c.created_at DESC, c.id DESC
            """, [.text(try json(vocabIDs))]) { row in
                let ctx = try decodeVocabContext(row)
                return VocabContextWithEntry(
                    context: ctx,
                    articleId: row.text(14),
                    articleTitle: row.text(15),
                    articleUrl: row.text(16),
                    feedId: row.text(17),
                    feedTitle: row.text(18),
                    feedUrl: row.text(19)
                )
            }
    }

    private func hydrateVocabContexts(_ items: [VocabItem]) throws -> [VocabItemWithContexts] {
        guard !items.isEmpty else { return [] }
        let contexts = try loadVocabContextsWithEntry(vocabIDs: items.map(\.id))
        var byVocabID: [String: [VocabContextWithEntry]] = [:]
        for ctx in contexts {
            byVocabID[ctx.vocabId, default: []].append(ctx)
        }
        return items.map { VocabItemWithContexts(item: $0, contexts: byVocabID[$0.id] ?? []) }
    }

    private func decodeVocabItem(_ row: SQLRow) throws -> VocabItem {
        let status = VocabStatus(rawValue: row.text(7) ?? "new") ?? .new
        let reviewState = try row.text(9).map { try decode(VocabReviewState.self, $0) }
        return VocabItem(
            id: row.text(0)!,
            lang: row.text(1)!,
            term: row.text(2)!,
            lemma: row.text(3)!,
            phonetic: row.text(4),
            dictSummary: row.text(5),
            aiNote: row.text(6),
            status: status,
            reviewCount: Int(row.integer(8) ?? 0),
            reviewState: reviewState,
            dueAt: row.integer(10),
            lastReviewedAt: row.integer(11),
            createdAt: row.integer(12)!,
            updatedAt: row.integer(13)!,
            deletedAt: row.integer(14)
        )
    }

    private func decodeVocabContext(_ row: SQLRow) throws -> VocabContext {
        let source = VocabContextSource(rawValue: row.text(3) ?? "rss") ?? .rss
        return VocabContext(
            id: row.text(0)!,
            vocabId: row.text(1)!,
            entryId: row.text(2)!,
            source: source,
            sentence: row.text(4)!,
            translation: row.text(5),
            quote: row.text(6)!,
            prefix: row.text(7) ?? "",
            suffix: row.text(8) ?? "",
            startOffset: row.integer(9).map(Int.init),
            endOffset: row.integer(10).map(Int.init),
            createdAt: row.integer(11)!,
            updatedAt: row.integer(12)!,
            deletedAt: row.integer(13)
        )
    }

    private func requireNonEmpty(_ raw: String, field: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw StoreError(code: SQLITE_CONSTRAINT, message: "Vocab \(field) must not be empty")
        }
        return trimmed
    }

    // MARK: - X Entry Replies Cache

    @discardableResult
    public func replaceXReplies(entryId: String, replies: [XReplyItem]) throws -> [XReplyItem] {
        let normalizedEntryID = entryId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedEntryID.isEmpty else {
            throw StoreError(code: SQLITE_CONSTRAINT, message: "XReply entryId must not be empty")
        }

        var dedupedOrder: [String] = []
        var deduped: [String: XReplyItem] = [:]
        for reply in replies {
            let replyID = reply.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !replyID.isEmpty else {
                throw StoreError(code: SQLITE_CONSTRAINT, message: "XReply id must not be empty")
            }
            if deduped[replyID] == nil { dedupedOrder.append(replyID) }
            deduped[replyID] = XReplyItem(
                id: replyID,
                entryId: normalizedEntryID,
                parentId: reply.parentId,
                authorName: reply.authorName,
                authorHandle: reply.authorHandle,
                authorAvatar: reply.authorAvatar,
                contentHtml: reply.contentHtml,
                media: reply.media,
                publishedAt: reply.publishedAt,
                likeCount: reply.likeCount,
                replyCount: reply.replyCount,
                fetchedAt: reply.fetchedAt
            )
        }

        try db.transaction {
            try db.run("DELETE FROM x_entry_replies WHERE entry_id = ?", [.text(normalizedEntryID)])
            for id in dedupedOrder {
                guard let reply = deduped[id] else { continue }
                let mediaJSON = reply.media.isEmpty ? nil : try json(reply.media)
                try db.run("""
                    INSERT INTO x_entry_replies (
                        id, entry_id, parent_id, author_name, author_handle, author_avatar,
                        content_html, media_json, published_at, like_count, reply_count, fetched_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        entry_id = excluded.entry_id,
                        parent_id = excluded.parent_id,
                        author_name = excluded.author_name,
                        author_handle = excluded.author_handle,
                        author_avatar = excluded.author_avatar,
                        content_html = excluded.content_html,
                        media_json = excluded.media_json,
                        published_at = excluded.published_at,
                        like_count = excluded.like_count,
                        reply_count = excluded.reply_count,
                        fetched_at = excluded.fetched_at
                    """, [
                        .text(reply.id), .text(reply.entryId), .text(reply.parentId),
                        .text(reply.authorName), .text(reply.authorHandle), .text(reply.authorAvatar),
                        .text(reply.contentHtml), .text(mediaJSON), .integer(reply.publishedAt),
                        .integer(Int64(reply.likeCount)), .integer(Int64(reply.replyCount)),
                        .integer(reply.fetchedAt),
                    ])
            }
        }
        return try loadXReplies(entryId: normalizedEntryID)
    }

    public func loadXReplies(entryId: String, orderByLikes: Bool = false) throws -> [XReplyItem] {
        let orderClause = orderByLikes
            ? "like_count DESC, published_at ASC, id ASC"
            : "published_at ASC, id ASC"
        return try db.rows("""
            SELECT id, entry_id, parent_id, author_name, author_handle, author_avatar,
                content_html, media_json, published_at, like_count, reply_count, fetched_at
            FROM x_entry_replies
            WHERE entry_id = ?
            ORDER BY \(orderClause)
            """, [.text(entryId)]) { row in
                let media: [XReplyMediaItem]
                if let rawMedia = row.text(7), !rawMedia.isEmpty {
                    media = (try? decode([XReplyMediaItem].self, rawMedia)) ?? []
                } else {
                    media = []
                }
                return XReplyItem(
                    id: row.text(0)!,
                    entryId: row.text(1)!,
                    parentId: row.text(2),
                    authorName: row.text(3)!,
                    authorHandle: row.text(4)!,
                    authorAvatar: row.text(5),
                    contentHtml: row.text(6)!,
                    media: media,
                    publishedAt: row.integer(8)!,
                    likeCount: Int(row.integer(9) ?? 0),
                    replyCount: Int(row.integer(10) ?? 0),
                    fetchedAt: row.integer(11)!
                )
            }
    }

    public func latestXRepliesFetchedAt(entryId: String) throws -> Int64? {
        try db.rows("SELECT max(fetched_at) FROM x_entry_replies WHERE entry_id = ?", [.text(entryId)]) {
            $0.integer(0)
        }.first ?? nil
    }

    public func deleteXReplies(entryId: String) throws {
        try db.run("DELETE FROM x_entry_replies WHERE entry_id = ?", [.text(entryId)])
    }

    public func entryIDsForReconciliation(limit: Int = 5000) throws -> [String] {
        try db.rows("""
            SELECT id FROM entries WHERE id <> ''
            ORDER BY read ASC, published_at DESC, inserted_at DESC, id DESC
            LIMIT max(?, (SELECT count(*) FROM entries WHERE read = 0 AND id <> ''))
            """, [.integer(Int64(limit))]) { $0.text(0)! }
    }

    private let offlineEntryIDs = """
        SELECT entry_id FROM reading_queue WHERE status = 'pending'
        UNION
        SELECT entry_id FROM collections
        UNION
        SELECT id FROM (
            SELECT e.id FROM entries e WHERE e.read = 0
                AND (e.feed_id IS NULL OR EXISTS (SELECT 1 FROM feeds WHERE id = e.feed_id))
            ORDER BY e.published_at DESC, e.inserted_at DESC, e.id DESC LIMIT ?
        )
        """

    func uncachedEntryIDs(maxUnread: Int) throws -> [String] {
        try db.rows("""
            SELECT wanted.entry_id FROM (\(offlineEntryIDs)) wanted
            LEFT JOIN entries e ON e.id = wanted.entry_id
            WHERE e.content_cached_at IS NULL
            """, [.integer(Int64(max(0, maxUnread)))]) { $0.text(0)! }
    }

    func cachedEntriesForImagePrefetch(maxUnread: Int) throws -> [(html: String, url: String?)] {
        try db.rows("""
            SELECT e.content, e.readability_content, e.url
            FROM entries e JOIN (\(offlineEntryIDs)) wanted ON wanted.entry_id = e.id
            WHERE e.content_cached_at IS NOT NULL
            """, [.integer(Int64(max(0, maxUnread)))]) {
                ([$0.text(0), $0.text(1)].compactMap { $0 }.joined(separator: "\n"), $0.text(2))
            }
    }

    private static var now: Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }

    private func readOverrides(_ pending: [PendingOutboxOp]) -> [String: Bool] {
        var reads: [String: Bool] = [:]
        for op in pending {
            if case let .markRead(entryIds, read) = op.action {
                for id in entryIds { reads[id] = read }
            }
        }
        return reads
    }

    private func feedIDs(for pendingReads: [String: Bool]) throws -> [String] {
        guard !pendingReads.isEmpty else { return [] }
        return try db.rows("""
            SELECT DISTINCT e.feed_id FROM entries e JOIN feeds f ON f.id = e.feed_id
            WHERE e.id IN (SELECT value FROM json_each(?))
            """, [.text(try json(Array(pendingReads.keys)))]) { $0.text(0)! }
    }

    private func recalculateUnreadCounts(feedIDs: Set<String>) throws {
        for id in feedIDs {
            try db.run("""
                INSERT INTO unread (id, count)
                SELECT id, (SELECT count(*) FROM entries WHERE feed_id = ?1 AND read = 0) FROM feeds WHERE id = ?1
                ON CONFLICT(id) DO UPDATE SET count = excluded.count
                """, [.text(id)])
        }
    }

    private func cacheTime(content: String?, readability: String?) -> Int64? {
        content?.isEmpty == false || readability?.isEmpty == false ? Self.now : nil
    }

    private func json<T: Encodable>(_ value: T) throws -> String {
        String(decoding: try encoder.encode(value), as: UTF8.self)
    }

    private func decode<T: Decodable>(_ type: T.Type, _ string: String) throws -> T {
        try decoder.decode(type, from: Data(string.utf8))
    }

    public func searchOffline(
        query: String, scope: SearchScope = .all, feedId: String? = nil, limit: Int = 20,
        excludedViews: Set<Int> = [], excludedFeedIDs: Set<String> = []
    ) throws -> [SearchEntryResult] {
        if let feedId, excludedFeedIDs.contains(feedId) { return [] }
        let keyword = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !keyword.isEmpty, limit > 0 else { return [] }

        var arguments: [SQLValue] = [.text(keyword), .bool(scope == .all), .text(feedId), .integer(Int64(limit))]
        var excludedFilter = ""
        if !excludedViews.isEmpty {
            excludedFilter += " AND " + Self.outsideHiddenViews("e.feed_id", parameter: "?\(arguments.count + 1)")
            arguments.append(.text(try json(excludedViews.sorted())))
        }
        if !excludedFeedIDs.isEmpty {
            excludedFilter += " AND " + Self.outsideHiddenFeeds("e.feed_id", parameter: "?\(arguments.count + 1)")
            arguments.append(.text(try json(excludedFeedIDs.sorted())))
        }

        return try db.rows("""
            WITH fields AS (
                SELECT e.id, e.feed_id, f.title AS feed_title, e.title, e.url, e.author, e.published_at, e.inserted_at,
                    e.read, c.entry_id IS NOT NULL AS starred,
                    suhui_contains(suhui_plain_text(replace(e.title, '<', '&lt;')), ?1) AS title_hit,
                    CASE WHEN ?2 THEN suhui_plain_text(e.readability_content) END AS readable,
                    CASE WHEN ?2 THEN suhui_plain_text(e.content) END AS body,
                    CASE WHEN ?2 THEN suhui_plain_text(e.description) END AS summary,
                    CASE WHEN ?2 THEN (
                        SELECT n.content FROM notes n WHERE n.entry_id = e.id AND n.deleted_at IS NULL
                            AND suhui_contains(n.content, ?1) ORDER BY n.updated_at DESC, n.id DESC LIMIT 1
                    ) END AS note,
                    CASE WHEN ?2 THEN (
                        SELECT h.quote FROM highlights h WHERE h.entry_id = e.id AND h.deleted_at IS NULL
                            AND suhui_contains(h.quote, ?1) ORDER BY h.updated_at DESC, h.id DESC LIMIT 1
                    ) END AS highlight
                FROM entries e LEFT JOIN feeds f ON f.id = e.feed_id
                LEFT JOIN collections c ON c.entry_id = e.id
                WHERE (?3 IS NULL OR e.feed_id = ?3) AND (e.feed_id IS NULL OR f.id IS NOT NULL)
                \(excludedFilter)
            )
            SELECT *, suhui_contains(readable, ?1) AS readable_hit, suhui_contains(body, ?1) AS body_hit,
                suhui_contains(summary, ?1) AS summary_hit
            FROM fields
            WHERE title_hit OR readable_hit OR body_hit OR summary_hit OR note IS NOT NULL OR highlight IS NOT NULL
            ORDER BY published_at DESC, inserted_at DESC, id DESC LIMIT ?4
            """, arguments) { row in
                var fields: [String] = row.bool(10) ? ["title"] : []
                let contentHit = row.bool(16) ? row.text(11) : row.bool(17) ? row.text(12) : nil
                let matches: [(String, String?)] = [
                    ("content", contentHit), ("description", row.bool(18) ? row.text(13) : nil),
                    ("note", row.text(14)), ("highlight", row.text(15)),
                ]
                var snippet: String?
                for (name, match) in matches {
                    if let match {
                        fields.append(name)
                        if snippet == nil, let range = searchRange(in: match, keyword: keyword) {
                            let units = Array(match.utf16)
                            let position = NSRange(range, in: match)
                            let start = max(0, position.location - 60)
                            let end = min(units.count, NSMaxRange(position) + 100)
                            snippet = (start > 0 ? "…" : "") + String(decoding: units[start..<end], as: UTF16.self)
                                + (end < units.count ? "…" : "")
                        }
                    }
                }
                if snippet == nil, let body = [row.text(11), row.text(12), row.text(13)].compactMap({ $0 }).first(where: { !$0.isEmpty }) {
                    snippet = String(decoding: body.utf16.prefix(160), as: UTF16.self)
                }
                return SearchEntryResult(
                    id: row.text(0)!, feedId: row.text(1), feedTitle: row.text(2), title: row.text(3), url: row.text(4),
                    author: row.text(5), publishedAt: row.integer(6)!, insertedAt: row.integer(7)!,
                    read: row.bool(8), starred: row.bool(9), snippet: snippet, matchFields: fields
                )
            }
    }
}

private enum SQLValue {
    case text(String?)
    case integer(Int64?)

    static func bool(_ value: Bool) -> Self { .integer(value ? 1 : 0) }
}

private let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

// The connection and its statements are only used synchronously by the owning actor.
private final class SQLiteConnection: @unchecked Sendable {
    private let handle: OpaquePointer

    init(path: String) throws {
        var handle: OpaquePointer?
        let code = sqlite3_open_v2(path, &handle, SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE, nil)
        guard code == SQLITE_OK, let handle else {
            let message = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "Unable to open database"
            sqlite3_close(handle)
            throw SQLiteStore.StoreError(code: code, message: message)
        }
        self.handle = handle
    }

    deinit { sqlite3_close(handle) }

    func execute(_ sql: String) throws {
        let code = sqlite3_exec(handle, sql, nil, nil, nil)
        if code != SQLITE_OK { throw error(code) }
    }

    func transaction(_ body: () throws -> Void) throws {
        try execute("BEGIN IMMEDIATE")
        do {
            try body()
            try execute("COMMIT")
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    func run(_ sql: String, _ bindings: [SQLValue]) throws {
        let statement = try prepare(sql, bindings)
        defer { sqlite3_finalize(statement) }
        let code = sqlite3_step(statement)
        if code != SQLITE_DONE { throw error(code) }
    }

    func rows<T>(_ sql: String, _ bindings: [SQLValue] = [], map: (SQLRow) throws -> T) throws -> [T] {
        let statement = try prepare(sql, bindings)
        defer { sqlite3_finalize(statement) }
        var result: [T] = []
        var code = sqlite3_step(statement)
        while code == SQLITE_ROW {
            result.append(try map(SQLRow(statement: statement)))
            code = sqlite3_step(statement)
        }
        if code != SQLITE_DONE { throw error(code) }
        return result
    }

    private func prepare(_ sql: String, _ bindings: [SQLValue]) throws -> OpaquePointer {
        var statement: OpaquePointer?
        let code = sqlite3_prepare_v2(handle, sql, -1, &statement, nil)
        guard code == SQLITE_OK else { throw error(code) }
        let prepared = statement!
        for (offset, value) in bindings.enumerated() {
            let position = Int32(offset + 1)
            let status: Int32
            switch value {
            case .text(let text?):
                status = text.withCString {
                    sqlite3_bind_text64(prepared, position, $0, UInt64(text.utf8.count), sqliteTransient, UInt8(SQLITE_UTF8))
                }
            case .integer(let integer?):
                status = sqlite3_bind_int64(prepared, position, integer)
            case .text(nil), .integer(nil):
                status = sqlite3_bind_null(prepared, position)
            }
            if status != SQLITE_OK {
                let failure = error(status)
                sqlite3_finalize(prepared)
                throw failure
            }
        }
        return prepared
    }

    private func error(_ code: Int32) -> SQLiteStore.StoreError {
        SQLiteStore.StoreError(code: code, message: String(cString: sqlite3_errmsg(handle)))
    }

    func registerSearchFunctions() throws {
        let flags = SQLITE_UTF8 | SQLITE_DETERMINISTIC
        let plainText = sqlite3_create_function_v2(handle, "suhui_plain_text", 1, flags, nil, { context, _, args in
            let value = args![0]
            guard let bytes = sqlite3_value_text(value) else {
                sqlite3_result_null(context)
                return
            }
            let html = String(decoding: UnsafeBufferPointer(start: bytes, count: Int(sqlite3_value_bytes(value))), as: UTF8.self)
            let source = html.replacingOccurrences(
                of: #"<(script|style)\b[^>]*>[\s\S]*?</\1\s*>"#, with: " ", options: [.regularExpression, .caseInsensitive]
            )
            let blocks = source.replacingOccurrences(
                of: #"</?(?:p|div|br|li|h[1-6]|tr|section|article|blockquote)\b[^>]*>"#,
                with: " ", options: [.regularExpression, .caseInsensitive]
            )
            let untagged = blocks.replacingOccurrences(of: #"<[^>]*>"#, with: "", options: .regularExpression)
            let text = collapseArticleWhitespace(decodeArticleEntities(untagged))
            text.withCString { sqlite3_result_text64(context, $0, UInt64(text.utf8.count), sqliteTransient, UInt8(SQLITE_UTF8)) }
        }, nil, nil, nil)
        if plainText != SQLITE_OK { throw error(plainText) }

        let contains = sqlite3_create_function_v2(handle, "suhui_contains", 2, flags, nil, { context, _, args in
            let values = args!
            guard let bytes = sqlite3_value_text(values[0]), let query = sqlite3_value_text(values[1]) else {
                sqlite3_result_int(context, 0)
                return
            }
            let text = String(decoding: UnsafeBufferPointer(start: bytes, count: Int(sqlite3_value_bytes(values[0]))), as: UTF8.self)
            let keyword = String(decoding: UnsafeBufferPointer(start: query, count: Int(sqlite3_value_bytes(values[1]))), as: UTF8.self)
            sqlite3_result_int(context, searchRange(in: text, keyword: keyword) == nil ? 0 : 1)
        }, nil, nil, nil)
        if contains != SQLITE_OK { throw error(contains) }

        let xTweetID = sqlite3_create_function_v2(handle, "suhui_x_tweet_id", 1, flags, nil, { context, _, args in
            let value = args![0]
            guard let bytes = sqlite3_value_text(value) else {
                sqlite3_result_null(context)
                return
            }
            let rawURL = String(decoding: UnsafeBufferPointer(start: bytes, count: Int(sqlite3_value_bytes(value))), as: UTF8.self)
            guard let tweetID = extractCanonicalXTweetID(from: rawURL) else {
                sqlite3_result_null(context)
                return
            }
            tweetID.withCString {
                sqlite3_result_text64(context, $0, UInt64(tweetID.utf8.count), sqliteTransient, UInt8(SQLITE_UTF8))
            }
        }, nil, nil, nil)
        if xTweetID != SQLITE_OK { throw error(xTweetID) }

        let dedupKey = sqlite3_create_function_v2(handle, "suhui_entry_dedup_key", 2, flags, nil, { context, _, args in
            let values = args!
            guard let idBytes = sqlite3_value_text(values[0]) else {
                sqlite3_result_null(context)
                return
            }
            let id = String(decoding: UnsafeBufferPointer(start: idBytes, count: Int(sqlite3_value_bytes(values[0]))), as: UTF8.self)
            if let urlBytes = sqlite3_value_text(values[1]) {
                let rawURL = String(decoding: UnsafeBufferPointer(start: urlBytes, count: Int(sqlite3_value_bytes(values[1]))), as: UTF8.self)
                if let tweetID = extractCanonicalXTweetID(from: rawURL) {
                    let key = "x:tweet:\(tweetID)"
                    key.withCString {
                        sqlite3_result_text64(context, $0, UInt64(key.utf8.count), sqliteTransient, UInt8(SQLITE_UTF8))
                    }
                    return
                }
            }
            id.withCString {
                sqlite3_result_text64(context, $0, UInt64(id.utf8.count), sqliteTransient, UInt8(SQLITE_UTF8))
            }
        }, nil, nil, nil)
        if dedupKey != SQLITE_OK { throw error(dedupKey) }
    }
}

private let suhuiXStatusHosts: Set<String> = [
    "x.com", "www.x.com", "mobile.x.com", "m.x.com",
    "twitter.com", "www.twitter.com", "mobile.twitter.com", "m.twitter.com",
]

private func extractCanonicalXTweetID(from rawURL: String) -> String? {
    guard rawURL.range(of: "/status/", options: [.caseInsensitive, .literal]) != nil else {
        return nil
    }
    let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let url = URL(string: trimmed),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          let host = url.host?.lowercased(),
          suhuiXStatusHosts.contains(host) else {
        return nil
    }
    let segments = url.pathComponents.filter { $0 != "/" && !$0.isEmpty }
    let statusIndex: Int?
    if segments.count >= 3 && segments[1].caseInsensitiveCompare("status") == .orderedSame {
        statusIndex = 1
    } else if segments.count >= 4
        && segments[0].caseInsensitiveCompare("i") == .orderedSame
        && segments[1].caseInsensitiveCompare("web") == .orderedSame
        && segments[2].caseInsensitiveCompare("status") == .orderedSame {
        statusIndex = 2
    } else if segments.count >= 3
        && segments[0].caseInsensitiveCompare("i") == .orderedSame
        && segments[1].caseInsensitiveCompare("status") == .orderedSame {
        statusIndex = 1
    } else {
        statusIndex = nil
    }
    guard let idx = statusIndex, segments.indices.contains(idx + 1) else { return nil }
    let candidate = segments[idx + 1]
    guard (1...32).contains(candidate.count),
          candidate.unicodeScalars.allSatisfy({ $0.value >= 0x30 && $0.value <= 0x39 }) else {
        return nil
    }
    return candidate
}

private struct SQLRow {
    let statement: OpaquePointer

    func text(_ column: Int32) -> String? {
        guard let bytes = sqlite3_column_text(statement, column) else { return nil }
        return String(decoding: UnsafeBufferPointer(start: bytes, count: Int(sqlite3_column_bytes(statement, column))), as: UTF8.self)
    }

    func integer(_ column: Int32) -> Int64? {
        sqlite3_column_type(statement, column) == SQLITE_NULL ? nil : sqlite3_column_int64(statement, column)
    }

    func bool(_ column: Int32) -> Bool { sqlite3_column_int(statement, column) != 0 }
}

private func searchRange(in text: String, keyword: String) -> Range<String.Index>? {
    text.range(of: keyword, options: [.caseInsensitive, .literal])
}
