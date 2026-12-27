import Foundation
import XCTest
@testable import SuhuiCore

final class VocabStorageAndSyncTests: XCTestCase {
    func testVocabCRUDUpsertSoftDeleteRevivalAndContexts() async throws {
        let temp = try TempDirectory()
        let url = temp.url.appending(path: "vocab.sqlite")
        let store = try SQLiteStore(url: url)

        // Seed feeds and entries (one RSS, one X) for context hydration & source filtering
        try await store.applySyncDelta(RemoteSyncDelta(
            serverTime: 100,
            subscriptions: [
                .init(id: "s-rss", feedId: "f-rss", view: 0, type: "feed"),
                .init(id: "s-x", feedId: "f-x", view: 1, type: "feed"),
            ],
            feeds: [
                .init(id: "f-rss", title: "Tech Blog", url: "https://tech.example/feed.xml"),
                .init(id: "f-x", title: "@builder", url: "x://user/builder"),
            ],
            unread: [],
            collections: [],
            readingQueue: [],
            entries: [
                .init(id: "e-rss", feedId: "f-rss", title: "Scaling Systems", url: "https://tech.example/post-1", publishedAt: 10, insertedAt: 11, read: false),
                .init(id: "e-x", feedId: "f-x", title: "Shipping thread", url: "https://x.com/builder/status/99", publishedAt: 20, insertedAt: 21, read: false),
            ],
            hasMoreEntries: false,
            annotations: .init(notes: [], highlights: [])
        ))

        // Create & merge by (lang, lemma)
        let created = try await store.upsertVocabItem(VocabUpsertInput(
            id: "v-flywheel",
            lang: "EN",
            term: "Flywheel",
            lemma: " Flywheel ",
            phonetic: "ˈflaɪwiːl",
            dictSummary: "n. 飞轮",
            now: 1_000
        ))
        XCTAssertEqual(created.id, "v-flywheel")
        XCTAssertEqual(created.lang, "en")
        XCTAssertEqual(created.lemma, "flywheel")
        XCTAssertEqual(created.status, .new)

        let merged = try await store.upsertVocabItem(VocabUpsertInput(
            lang: "en",
            term: "flywheels",
            lemma: "flywheel",
            aiNote: "Compounding loop",
            now: 1_100
        ))
        XCTAssertEqual(merged.id, "v-flywheel")
        XCTAssertEqual(merged.term, "flywheels")
        XCTAssertEqual(merged.phonetic, "ˈflaɪwiːl") // preserved
        XCTAssertEqual(merged.dictSummary, "n. 飞轮") // preserved
        XCTAssertEqual(merged.aiNote, "Compounding loop")
        XCTAssertEqual(merged.createdAt, 1_000)
        XCTAssertEqual(merged.updatedAt, 1_100)

        // Tri-state update: leave phonetic untouched, clear dictSummary, update aiNote
        let patchedOpt = try await store.updateVocabItem(
            id: "v-flywheel",
            patch: VocabUpdateInput(
                phonetic: nil,
                dictSummary: .some(nil),
                aiNote: "Revised AI note",
                updatedAt: 1_200
            )
        )
        let patched = try XCTUnwrap(patchedOpt)
        XCTAssertEqual(patched.phonetic, "ˈflaɪwiːl")
        XCTAssertNil(patched.dictSummary)
        XCTAssertEqual(patched.aiNote, "Revised AI note")

        // Attach contexts across RSS and X, testing dedup and metadata enrichment
        let ctx1 = try await store.attachVocabContext(VocabContextAttachInput(
            id: "ctx-1", vocabId: "v-flywheel", entryId: "e-rss", source: .rss,
            sentence: "The flywheel spins faster.", quote: "flywheel", now: 1_300
        ))
        let ctx1Dup = try await store.attachVocabContext(VocabContextAttachInput(
            vocabId: "v-flywheel", entryId: "e-rss", source: .rss,
            sentence: "  The   flywheel  spins faster. ", translation: "飞轮转得更快。",
            quote: "FLYWHEEL", startOffset: 4, endOffset: 12, now: 1_350
        ))
        XCTAssertEqual(ctx1Dup.id, ctx1.id)
        XCTAssertEqual(ctx1Dup.translation, "飞轮转得更快。")
        XCTAssertEqual(ctx1Dup.startOffset, 4)

        let ctx2 = try await store.attachVocabContext(VocabContextAttachInput(
            id: "ctx-2", vocabId: "v-flywheel", entryId: "e-x", source: .xReply,
            sentence: "Pure product flywheel!", quote: "flywheel", now: 1_400
        ))
        XCTAssertNotEqual(ctx2.id, ctx1.id)

        let xOnlyWord = try await store.upsertVocabItem(VocabUpsertInput(
            id: "v-ship", lang: "en", term: "ship it", lemma: "ship it", dictSummary: "发布上线", now: 1_500
        ))
        _ = try await store.attachVocabContext(VocabContextAttachInput(
            vocabId: xOnlyWord.id, entryId: "e-x", source: .rss,
            sentence: "Let's ship it today.", quote: "ship it", now: 1_500
        ))

        // Filtering & search
        let allList = try await store.loadVocabList()
        XCTAssertEqual(allList.total, 2)
        XCTAssertEqual(allList.items.first(where: { $0.id == "v-flywheel" })?.contexts.count, 2)
        XCTAssertEqual(allList.items.first(where: { $0.id == "v-flywheel" })?.contexts.first(where: { $0.id == "ctx-1" })?.articleTitle, "Scaling Systems")

        let rssOnly = try await store.loadVocabList(sourceType: .rss)
        XCTAssertEqual(rssOnly.items.map(\.id), ["v-flywheel"])
        let xOnly = try await store.loadVocabList(sourceType: .x)
        XCTAssertEqual(Set(xOnly.items.map(\.id)), ["v-flywheel", "v-ship"])

        let searchByNote = try await store.loadVocabList(query: "REVISED AI")
        XCTAssertEqual(searchByNote.items.map(\.id), ["v-flywheel"])
        let searchBySentence = try await store.loadVocabList(query: "今天")
        XCTAssertTrue(searchBySentence.items.isEmpty)
        let searchByTranslation = try await store.loadVocabList(query: "飞轮转得更快")
        XCTAssertEqual(searchByTranslation.items.map(\.id), ["v-flywheel"])

        // Soft-delete cascades to contexts
        let deleted = try await store.deleteVocabItem(id: "v-flywheel", deletedAt: 2_000)
        XCTAssertTrue(deleted)
        let afterDelete = try await store.loadVocabItem(id: "v-flywheel")
        let remainingEntryContexts = try await store.loadVocabContexts(entryId: "e-rss")
        XCTAssertNil(afterDelete)
        XCTAssertTrue(remainingEntryContexts.isEmpty)

        // Soft-delete revival on (lang, lemma) upsert clears deletedAt and resets stale metadata/review state
        let revived = try await store.upsertVocabItem(VocabUpsertInput(
            lang: "en", term: "flywheel", lemma: "flywheel", dictSummary: "n. 飞轮 (revived)", now: 3_000
        ))
        XCTAssertEqual(revived.id, "v-flywheel")
        XCTAssertNil(revived.deletedAt)
        XCTAssertEqual(revived.status, .new)
        XCTAssertEqual(revived.reviewCount, 0)
        XCTAssertEqual(revived.dictSummary, "n. 飞轮 (revived)")
        XCTAssertNil(revived.aiNote) // old note does not leak after soft-delete revival
        XCTAssertEqual(revived.createdAt, 1_000)
        XCTAssertEqual(revived.updatedAt, 3_000)

        // Persistence across reopen
        let reopened = try SQLiteStore(url: url)
        let persisted = try await reopened.loadVocabItem(lang: "en", lemma: "flywheel")
        XCTAssertEqual(persisted, revived)
    }

    func testDueReviewOrderingAndXEntryRepliesPersistence() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "due-replies.sqlite"))
        let now: Int64 = 10_000_000

        _ = try await store.upsertVocabItem(.init(id: "v-new", lang: "en", term: "new", lemma: "new", status: .new, now: 1))
        _ = try await store.upsertVocabItem(.init(id: "v-overdue-2", lang: "en", term: "two", lemma: "two", status: .learning, dueAt: now - 100, now: 2))
        _ = try await store.upsertVocabItem(.init(id: "v-overdue-1", lang: "en", term: "one", lemma: "one", status: .learning, dueAt: now - 500, now: 3))
        _ = try await store.upsertVocabItem(.init(id: "v-future", lang: "en", term: "future", lemma: "future", status: .learning, dueAt: now + 500, now: 4))
        _ = try await store.upsertVocabItem(.init(id: "v-mastered", lang: "en", term: "done", lemma: "done", status: .mastered, dueAt: now - 1000, now: 5))
        _ = try await store.upsertVocabItem(.init(id: "v-ja", lang: "ja", term: "猫", lemma: "猫", status: .new, now: 6))

        let dueEn = try await store.loadDueVocabItems(now: now, lang: "en", includeNew: true)
        XCTAssertEqual(dueEn.map(\.id), ["v-overdue-1", "v-overdue-2", "v-new"])
        let dueOnlyOverdue = try await store.loadDueVocabItems(now: now, lang: "en", includeNew: false)
        XCTAssertEqual(dueOnlyOverdue.map(\.id), ["v-overdue-1", "v-overdue-2"])

        // Review advances dueAt out of overdue window
        let reviewedOpt = try await store.recordVocabReview(id: "v-new", rating: .good, now: now)
        let reviewed = try XCTUnwrap(reviewedOpt)
        XCTAssertEqual(reviewed.status, .learning)
        XCTAssertEqual(reviewed.reviewCount, 1)
        XCTAssertEqual(reviewed.reviewState?.lastRating, .good)
        XCTAssertGreaterThan(try XCTUnwrap(reviewed.dueAt), now)

        // X entry replies cache
        let r1 = XReplyItem(
            id: "r1", entryId: "e-tweet", parentId: nil, authorName: "Alice", authorHandle: "alice",
            authorAvatar: "https://pbs.twimg.com/a.jpg", contentHtml: "<p>First</p>",
            media: [.init(url: "https://pbs.twimg.com/p.jpg", type: "photo", previewImageUrl: "https://pbs.twimg.com/t.jpg")],
            publishedAt: 100, likeCount: 5, replyCount: 1, fetchedAt: 500
        )
        let r2 = XReplyItem(
            id: "r2", entryId: "e-tweet", parentId: "r1", authorName: "Bob", authorHandle: "bob",
            contentHtml: "<p>Top reply</p>", publishedAt: 200, likeCount: 42, replyCount: 3, fetchedAt: 550
        )
        _ = try await store.replaceXReplies(entryId: "e-tweet", replies: [r2, r1, r1])
        let byTime = try await store.loadXReplies(entryId: "e-tweet")
        XCTAssertEqual(byTime.map(\.id), ["r1", "r2"])
        XCTAssertEqual(byTime.first?.media.first?.previewImageUrl, "https://pbs.twimg.com/t.jpg")
        let byLikes = try await store.loadXReplies(entryId: "e-tweet", orderByLikes: true)
        XCTAssertEqual(byLikes.map(\.id), ["r2", "r1"])
        let latestFetched = try await store.latestXRepliesFetchedAt(entryId: "e-tweet")
        XCTAssertEqual(latestFetched, 550)

        // Replace removes stale replies
        _ = try await store.replaceXReplies(entryId: "e-tweet", replies: [r2])
        let afterReplace = try await store.loadXReplies(entryId: "e-tweet")
        XCTAssertEqual(afterReplace.map(\.id), ["r2"])

        try await store.resetAll()
        let repliesAfterReset = try await store.loadXReplies(entryId: "e-tweet")
        let vocabAfterReset = try await store.loadVocabList()
        XCTAssertTrue(repliesAfterReset.isEmpty)
        XCTAssertEqual(vocabAfterReset.total, 0)
    }

    func testAPIClientVocabAndXEndpoints() async throws {
        let http = mockHTTP { request in
            let path = request.url!.path
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            switch (request.httpMethod, path) {
            case ("GET", "/api/vocab"):
                XCTAssertEqual(query.first(where: { $0.name == "lang" })?.value, "en")
                XCTAssertEqual(query.first(where: { $0.name == "status" })?.value, "learning")
                XCTAssertEqual(query.first(where: { $0.name == "sourceType" })?.value, "x")
                XCTAssertEqual(query.first(where: { $0.name == "query" })?.value, "fly")
                return (200, #"{"data":{"items":[],"total":0}}"#)
            case ("POST", "/api/vocab"):
                let body = try requestBody(request)
                XCTAssertEqual(body["lemma"] as? String, "flywheel")
                return (200, #"{"data":{"id":"v1","lang":"en","term":"flywheel","lemma":"flywheel","status":"new","reviewCount":0,"createdAt":1,"updatedAt":1}}"#)
            case ("PATCH", "/api/vocab/v1"):
                let body = try requestBody(request)
                XCTAssertTrue(body["dictSummary"] is NSNull)
                XCTAssertEqual(body["status"] as? String, "mastered")
                return (200, #"{"data":{"id":"v1","lang":"en","term":"flywheel","lemma":"flywheel","dictSummary":null,"status":"mastered","reviewCount":0,"createdAt":1,"updatedAt":2}}"#)
            case ("DELETE", "/api/vocab/v1"):
                return (200, #"{"ok":true}"#)
            case ("POST", "/api/vocab/v1/contexts"):
                let body = try requestBody(request)
                XCTAssertEqual(body["entryId"] as? String, "e1")
                return (200, #"{"data":{"id":"c1","vocabId":"v1","entryId":"e1","source":"rss","sentence":"Spin the flywheel.","quote":"flywheel","prefix":"","suffix":"","createdAt":1,"updatedAt":1}}"#)
            case ("POST", "/api/vocab/v1/review"):
                let body = try requestBody(request)
                XCTAssertEqual(body["rating"] as? String, "good")
                XCTAssertEqual(body["now"] as? Int64, 5000)
                // Also verify wrapped `{ item, schedule }` response format returned by VocabApplicationService.review
                return (200, #"{"data":{"item":{"id":"v1","lang":"en","term":"flywheel","lemma":"flywheel","status":"learning","reviewCount":1,"dueAt":264200000,"lastReviewedAt":5000,"createdAt":1,"updatedAt":5000}}}"#)
            case ("POST", "/api/vocab/ai-explain"):
                let body = try requestBody(request)
                XCTAssertEqual(body["term"] as? String, "ship it")
                XCTAssertEqual(body["targetLanguage"] as? String, "zh-CN")
                return (200, #"{"data":{"term":"ship it","lang":"en","contextMeaning":"立即发布","slangOrNuance":"硅谷常用语","grammarNotes":null,"examples":["Let's ship it."],"rawMarkdown":"**Meaning**: 立即发布"}}"#)
            case ("GET", "/api/x/status"):
                XCTAssertTrue(query.isEmpty)
                return (200, #"{"data":{"connected":true,"state":"connected","userHandle":"suhui","userName":"Suhui","userAvatar":null,"updatedAt":10,"lastError":null,"retryAfter":null}}"#)
            case ("PUT", "/api/x/session"):
                let body = try requestBody(request)
                XCTAssertEqual(body["authToken"] as? String, "tok")
                XCTAssertEqual(body["ct0"] as? String, "csrf")
                XCTAssertEqual(Set(body.keys), ["authToken", "ct0"])
                return (200, #"{"data":{"connected":true,"state":"connected","userHandle":"suhui","updatedAt":20}}"#)
            case ("DELETE", "/api/x/session"):
                XCTAssertTrue(query.isEmpty)
                return (200, #"{"ok":true}"#)
            case ("GET", "/api/x/lists"):
                XCTAssertTrue(query.isEmpty)
                return (200, #"{"data":[{"id":"99","name":"Tech","description":null,"memberCount":10,"subscriberCount":5,"isPrivate":false,"ownerHandle":"suhui","ownerName":"Suhui","sourceUrl":"x://list/99"}]}"#)
            case ("POST", "/api/x/entries/e-1/replies"):
                let body = try requestBody(request)
                XCTAssertEqual(body["force"] as? Bool, true)
                return (200, #"{"data":[{"id":"r1","entryId":"e-1","parentId":null,"authorName":"A","authorHandle":"a","contentHtml":"<p>hi</p>","media":[],"publishedAt":1,"likeCount":2,"replyCount":0,"fetchedAt":3}]}"#)
            case ("GET", "/api/x/entries/e-1/replies"):
                XCTAssertEqual(query.first?.value, "likes")
                return (200, #"{"data":[{"id":"r1","entryId":"e-1","parentId":null,"authorName":"A","authorHandle":"a","contentHtml":"<p>hi</p>","media":[],"publishedAt":1,"likeCount":2,"replyCount":0,"fetchedAt":3}]}"#)
            default:
                throw UnexpectedRequest(request)
            }
        }

        let api = http.client(token: "bearer-token")
        let list = try await api.listVocab(lang: "en", status: .learning, sourceType: .x, query: "fly", limit: 20, offset: 0)
        XCTAssertEqual(list.total, 0)
        let upserted = try await api.upsertVocab(.init(lang: "en", term: "flywheel", lemma: "flywheel"))
        XCTAssertEqual(upserted.id, "v1")
        let updated = try await api.updateVocab(id: "v1", patch: .init(dictSummary: .some(nil), status: .mastered))
        XCTAssertEqual(updated.status, .mastered)
        let ctx = try await api.attachVocabContext(vocabId: "v1", input: .init(vocabId: "v1", entryId: "e1", source: .rss, sentence: "Spin the flywheel.", quote: "flywheel"))
        XCTAssertEqual(ctx.id, "c1")
        let reviewed = try await api.reviewVocab(id: "v1", rating: .good, reviewedAt: 5000)
        XCTAssertEqual(reviewed.reviewCount, 1)
        let explained = try await api.explainVocabInContext(.init(term: "ship it", sentence: "Let's ship it.", lang: "en", targetLanguage: "zh-CN"))
        XCTAssertEqual(explained.contextMeaning, "立即发布")
        try await api.deleteVocab(id: "v1")

        let xStatus = try await api.getXStatus()
        XCTAssertTrue(xStatus.connected)
        let updatedStatus = try await api.setXSession(authToken: "tok", ct0: "csrf")
        XCTAssertEqual(updatedStatus.updatedAt, 20)
        let lists = try await api.listXLists()
        XCTAssertEqual(lists.first?.sourceUrl, "x://list/99")
        let fetchedReplies = try await api.fetchXEntryReplies(entryId: "e-1", force: true)
        XCTAssertEqual(fetchedReplies.map(\.id), ["r1"])
        let cachedReplies = try await api.getXEntryReplies(entryId: "e-1", orderBy: "likes")
        XCTAssertEqual(cachedReplies.map(\.id), ["r1"])
        try await api.deleteXSession()
    }

    func testMultiAccountXRequestsAndResponses() async throws {
        let http = mockHTTP { request in
            let url = try XCTUnwrap(request.url)
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let scopedQuery = [URLQueryItem(name: "accountId", value: "work_2.x")]
            switch (request.httpMethod, url.path) {
            case ("GET", "/api/x/accounts"):
                XCTAssertTrue(query.isEmpty)
                return (200, """
                {"data":{"primaryAccountId":"home","accounts":[
                    {"accountId":"home","isPrimary":true,"connected":true,"state":"connected"},
                    {"accountId":"work_2.x","isPrimary":false,"connected":false,"status":"expired","userHandle":"work"}
                ]}}
                """)
            case ("GET", "/api/x/status"):
                XCTAssertEqual(query, scopedQuery)
                return (200, #"{"data":{"accountId":"work_2.x","isPrimary":false,"connected":false,"state":"expired"}}"#)
            case ("PUT", "/api/x/session"):
                XCTAssertTrue(query.isEmpty)
                let body = try requestBody(request)
                XCTAssertEqual(body["authToken"] as? String, "token")
                XCTAssertEqual(body["ct0"] as? String, "csrf")
                XCTAssertEqual(body["accountId"] as? String, "work_2.x")
                XCTAssertEqual(body["userId"] as? String, "123456789")
                XCTAssertEqual(body["setPrimary"] as? Bool, false)
                return (200, #"{"data":{"accountId":"work_2.x","userId":"123456789","isPrimary":false,"connected":true,"state":"connected"}}"#)
            case ("POST", "/api/x/accounts/primary"):
                XCTAssertTrue(query.isEmpty)
                XCTAssertEqual(try requestBody(request) as? [String: String], ["accountId": "work_2.x"])
                return (200, """
                {"data":{"primaryAccountId":"work_2.x","accounts":[
                    {"accountId":"home","isPrimary":false,"connected":true,"state":"connected"},
                    {"accountId":"work_2.x","isPrimary":true,"connected":true,"state":"connected"}
                ]}}
                """)
            case ("GET", "/api/x/lists"):
                XCTAssertEqual(query, scopedQuery)
                return (200, """
                {"data":[{"id":"99","name":"Tech","memberCount":10,"subscriberCount":5,
                          "isPrivate":false,"sourceUrl":"x://list/99?account=work_2.x"}]}
                """)
            case ("DELETE", "/api/x/accounts/home"):
                XCTAssertTrue(query.isEmpty)
                return (200, #"{"data":{"primaryAccountId":"work_2.x","accounts":[{"accountId":"work_2.x","isPrimary":true,"connected":true,"state":"connected"}]}}"#)
            case ("DELETE", "/api/x/session"):
                XCTAssertEqual(query, scopedQuery)
                return (200, #"{"ok":true}"#)
            default:
                throw UnexpectedRequest(request)
            }
        }
        let api = http.client(token: "bearer-token")
        let initial = try await api.listXAccounts()
        XCTAssertEqual(initial.primaryAccountId, "home")
        XCTAssertEqual(initial.accounts.map(\.accountId), ["home", "work_2.x"])
        XCTAssertEqual(initial.accounts.last?.state, .expired)
        let status = try await api.getXStatus(accountId: "work_2.x")
        XCTAssertEqual(status.accountId, "work_2.x")
        XCTAssertEqual(status.state, .expired)
        let updated = try await api.setXSession(
            authToken: "token", ct0: "csrf", accountId: "work_2.x", userId: "123456789", setPrimary: false
        )
        XCTAssertTrue(updated.connected)
        XCTAssertFalse(updated.isPrimary)
        XCTAssertEqual(updated.accountId, "work_2.x")
        XCTAssertEqual(updated.userId, "123456789")
        let switched = try await api.setPrimaryXAccount(accountId: "work_2.x")
        XCTAssertEqual(switched.primaryAccountId, "work_2.x")
        XCTAssertEqual(switched.accounts.filter(\.isPrimary).map(\.id), ["work_2.x"])
        let lists = try await api.listXLists(accountId: "work_2.x")
        XCTAssertEqual(lists.map(\.sourceUrl), ["x://list/99?account=work_2.x"])
        let remaining = try await api.removeXAccount(accountId: "home")
        XCTAssertEqual(remaining.accounts.map(\.id), ["work_2.x"])
        try await api.deleteXSession(accountId: "work_2.x")
    }

    func testOfflineVocabOutboxDrainWithServerIDRemappingAndDeltaApply() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "vocab-sync.sqlite"))
        let images = try ImageDiskCache(directory: temp.url.appending(path: "images"))
        let routes = Locked([String]())

        // Seed a synced item that we'll delete offline, plus create a local-only item that gets deleted before sync
        try await store.applySyncDelta(RemoteSyncDelta(
            serverTime: 10,
            subscriptions: [], feeds: [], unread: [], collections: [], readingQueue: [],
            entries: [], hasMoreEntries: false, annotations: .init(notes: [], highlights: []),
            vocabItems: [
                .init(id: "v-synced-del", lang: "en", term: "obsolete", lemma: "obsolete", status: .new, createdAt: 1, updatedAt: 5),
                .init(id: "v-remote", lang: "en", term: "keep", lemma: "keep", dictSummary: "v. 保留", status: .learning, createdAt: 1, updatedAt: 10),
            ],
            vocabContexts: []
        ))

        // Offline actions:
        // 1. Create "run" locally with ID "local-run" -> server will return merged ID "srv-run"!
        let localRun = try await store.stageVocabUpsert(.init(
            id: "local-run", lang: "en", term: "run", lemma: "run", dictSummary: "v. 跑", now: 100
        ))
        // 2. Attach context referencing "local-run" (should be remapped to "srv-run" when step 1 finishes!)
        _ = try await store.stageVocabContextAttach(.init(
            id: "local-ctx", vocabId: localRun.id, entryId: "e1", source: .rss,
            sentence: "Run fast.", quote: "Run", now: 101
        ))
        // 3. Review "local-run" (should ALSO be remapped to "srv-run"!)
        _ = try await store.stageVocabReview(id: localRun.id, rating: .good, now: 102)
        // 4. Delete a brand-new local-only item before syncing -> should NOT enqueue DELETE /api/vocab
        let ephemeral = try await store.stageVocabUpsert(.init(id: "local-ephemeral", lang: "en", term: "temp", lemma: "temp", now: 103))
        _ = try await store.stageVocabDelete(id: ephemeral.id, deletedAt: 104)
        // 5. Delete previously synced item -> SHOULD enqueue DELETE /api/vocab/v-synced-del
        _ = try await store.stageVocabDelete(id: "v-synced-del", deletedAt: 105)

        let queuedBeforeSync = try await store.loadPendingOps()
        XCTAssertEqual(queuedBeforeSync.map(\.kind), ["upsertVocab", "attachVocabContext", "reviewVocab", "deleteVocab"])

        let http = mockHTTP { request in
            let route = "\(request.httpMethod ?? "") \(request.url!.path)"
            routes.withValue { $0.append(route) }
            switch (request.httpMethod, request.url!.path) {
            case ("POST", "/api/vocab"):
                // Server already had (en, run) under canonical ID "srv-run"
                return (200, #"{"data":{"id":"srv-run","lang":"en","term":"run","lemma":"run","dictSummary":"v. 跑","status":"new","reviewCount":0,"createdAt":50,"updatedAt":100}}"#)
            case ("POST", "/api/vocab/srv-run/contexts"):
                let body = try requestBody(request)
                XCTAssertEqual(body["vocabId"] as? String, "srv-run")
                return (200, #"{"data":{"id":"srv-ctx","vocabId":"srv-run","entryId":"e1","source":"rss","sentence":"Run fast.","quote":"Run","prefix":"","suffix":"","createdAt":101,"updatedAt":101}}"#)
            case ("POST", "/api/vocab/srv-run/review"):
                let body = try requestBody(request)
                XCTAssertEqual(body["rating"] as? String, "good")
                return (200, #"{"data":{"id":"srv-run","lang":"en","term":"run","lemma":"run","dictSummary":"v. 跑","status":"learning","reviewCount":1,"dueAt":259200102,"lastReviewedAt":102,"createdAt":50,"updatedAt":102}}"#)
            case ("DELETE", "/api/vocab/v-synced-del"):
                return (200, #"{"ok":true}"#)
            case ("GET", "/api/sync/delta"):
                // Return: (a) a stale version of v-remote (updatedAt: 5 < 10) that must be ignored by LWW,
                // (b) a newer word v-delta + context, and (c) a tombstone for v-remote if newer (tested next)
                let delta = RemoteSyncDelta(
                    serverTime: 200,
                    subscriptions: [], feeds: [], unread: [], collections: [], readingQueue: [],
                    entries: [], hasMoreEntries: false, annotations: .init(notes: [], highlights: []),
                    vocabItems: [
                        .init(id: "v-remote", lang: "en", term: "stale", lemma: "keep", dictSummary: "old", status: .new, createdAt: 1, updatedAt: 5),
                        .init(id: "v-delta", lang: "en", term: "delta", lemma: "delta", dictSummary: "n. 增量", status: .learning, createdAt: 150, updatedAt: 160),
                    ],
                    vocabContexts: [
                        .init(id: "ctx-delta", vocabId: "v-delta", entryId: "e2", source: .readability, sentence: "Apply delta cleanly.", quote: "delta", createdAt: 150, updatedAt: 160),
                    ]
                )
                return (200, try envelope(delta))
            case ("POST", "/api/sync/read-states"):
                return (200, #"{"data":{"states":{}}}"#)
            default:
                throw UnexpectedRequest(request)
            }
        }

        let engine = SyncEngine(api: http.client(), store: store, imageCache: images)
        let synced = try await engine.syncNow()
        XCTAssertTrue(synced)

        // Verify outbox drained completely & server ID remapping worked
        let remainingOps = try await store.loadPendingOps()
        XCTAssertTrue(remainingOps.isEmpty)
        XCTAssertEqual(routes.withValue { $0 }, [
            "POST /api/vocab",
            "POST /api/vocab/srv-run/contexts",
            "POST /api/vocab/srv-run/review",
            "DELETE /api/vocab/v-synced-del",
            "GET /api/sync/delta",
        ])

        let oldLocal = try await store.loadVocabItem(id: "local-run", includeDeleted: true)
        XCTAssertNil(oldLocal)
        let remappedOpt = try await store.loadVocabItemWithContexts(id: "srv-run")
        let remapped = try XCTUnwrap(remappedOpt)
        XCTAssertEqual(remapped.status, .learning)
        XCTAssertEqual(remapped.reviewCount, 1)
        XCTAssertEqual(remapped.contexts.map(\.id), ["srv-ctx"])

        // LWW ignored stale delta for v-remote, applied v-delta + ctx-delta
        let keptOpt = try await store.loadVocabItem(id: "v-remote")
        let kept = try XCTUnwrap(keptOpt)
        XCTAssertEqual(kept.term, "keep")
        let syncedDeltaItemOpt = try await store.loadVocabItemWithContexts(id: "v-delta")
        let syncedDeltaItem = try XCTUnwrap(syncedDeltaItemOpt)
        XCTAssertEqual(syncedDeltaItem.contexts.map(\.id), ["ctx-delta"])

        // Enriching the same context twice offline updates the pending op instead of colliding on PK
        _ = try await store.stageVocabContextAttach(.init(
            id: "ctx-enrich", vocabId: "v-delta", entryId: "e3", source: .rss,
            sentence: "Delta sync works offline.", quote: "Delta", now: 210
        ))
        let enriched = try await store.stageVocabContextAttach(.init(
            vocabId: "v-delta", entryId: "e3", source: .rss,
            sentence: "Delta sync works offline.", translation: "增量同步支持离线。", quote: "Delta", now: 211
        ))
        XCTAssertEqual(enriched.id, "ctx-enrich")
        XCTAssertEqual(enriched.translation, "增量同步支持离线。")

        // Pending local update is protected from incoming delta overwrite, while newer tombstone & (lang, lemma) ID merge apply cleanly
        _ = try await store.stageVocabUpdate(id: "v-delta", patch: .init(aiNote: "Local pending edit", updatedAt: 212))
        try await store.applySyncDelta(RemoteSyncDelta(
            serverTime: 300,
            subscriptions: [], feeds: [], unread: [], collections: [], readingQueue: [],
            entries: [], hasMoreEntries: false, annotations: .init(notes: [], highlights: []),
            vocabItems: [
                .init(id: "v-delta", lang: "en", term: "overwritten", lemma: "delta", status: .mastered, createdAt: 150, updatedAt: 299),
                .init(id: "v-remote-canonical", lang: "en", term: "keep", lemma: "keep", dictSummary: "v. 保留(合并)", status: .mastered, createdAt: 1, updatedAt: 250),
                .init(id: "srv-run", lang: "en", term: "run", lemma: "run", status: .learning, createdAt: 50, updatedAt: 260, deletedAt: 260),
            ],
            vocabContexts: [
                .init(id: "srv-ctx", vocabId: "srv-run", entryId: "e1", source: .rss, sentence: "Run fast.", quote: "Run", createdAt: 101, updatedAt: 260, deletedAt: 260),
            ]
        ))

        let protectedDelta = try await store.loadVocabItem(id: "v-delta")
        XCTAssertEqual(protectedDelta?.aiNote, "Local pending edit")
        let tombstoned = try await store.loadVocabItem(id: "srv-run")
        XCTAssertNil(tombstoned)
        let mergedByLemma = try await store.loadVocabItem(id: "v-remote-canonical")
        XCTAssertEqual(mergedByLemma?.dictSummary, "v. 保留(合并)")
        let replacedOldId = try await store.loadVocabItem(id: "v-remote", includeDeleted: true)
        XCTAssertNil(replacedOldId)
    }
}
