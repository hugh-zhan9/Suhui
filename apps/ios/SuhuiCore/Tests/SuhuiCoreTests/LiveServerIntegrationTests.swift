import Foundation
import XCTest
@testable import SuhuiCore

final class LiveServerIntegrationTests: XCTestCase {
    func testReaderSyncAndAuthenticatedWrites() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let address = env["SUHUI_LIVE_SERVER_URL"],
              let password = env["SUHUI_LIVE_SERVER_PASSWORD"],
              let staticToken = env["SUHUI_LIVE_SERVER_STATIC_TOKEN"] else {
            throw XCTSkip("Set SUHUI_LIVE_SERVER_URL to run live server integration test")
        }
        let url = try XCTUnwrap(URL(string: address))
        let guest = SuhuiAPIClient(baseURL: url, tokenProvider: { nil })
        let healthy = try await guest.health()
        XCTAssertTrue(healthy)
        let auth = try await guest.authStatus()
        XCTAssertTrue(auth.required && auth.passwordLogin && auth.staticToken)
        XCTAssertFalse(auth.authenticated)

        let login = try await guest.login(password: password, deviceName: "SuhuiCore live test")
        XCTAssertFalse(login.token.isEmpty)
        XCTAssertFalse(login.sessionId.isEmpty)
        let api = SuhuiAPIClient(baseURL: url, tokenProvider: { login.token })
        let capabilities = try await api.capabilities()
        XCTAssertFalse(capabilities.serverId?.isEmpty ?? true)
        XCTAssertTrue(capabilities.search && capabilities.annotationsLibrary && capabilities.offlineSync)
        XCTAssertFalse(capabilities.desktopHosted)
        let boot = try await api.bootstrap()
        XCTAssertTrue(boot.feeds.contains { $0.id == "live-feed" })
        XCTAssertTrue(boot.subscriptions.contains { $0.feedId == "live-feed" })

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try SQLiteStore(url: directory.appendingPathComponent("reader.sqlite"))
        let cache = try ImageDiskCache(directory: directory.appendingPathComponent("images"))
        let engine = SyncEngine(api: api, store: store, imageCache: cache)
        try await engine.syncNow()
        let entryID = "live-entry"
        let cached = try await store.loadEntryDetail(id: entryID)
        XCTAssertEqual(cached?.title, "Suhui live fixture")
        XCTAssertEqual(cached?.read, false)

        try await assertSSEReady(url: url, token: login.token)

        try await api.updateReadStatus(entryIds: [entryID], read: true)
        let readStates = try await api.syncReadStates(entryIds: [entryID])
        XCTAssertEqual(readStates[entryID]?.read, true)
        try await api.updateEntryStar(entryId: entryID, starred: true, view: 0)
        let starred = try await api.bootstrap()
        XCTAssertTrue(starred.collections.contains { $0.entryId == entryID })
        let queued = try await api.addToReadingQueue(entryId: entryID)
        XCTAssertEqual(queued.status, .pending)
        let completed = try await api.completeReadingQueue(entryId: entryID)
        XCTAssertEqual(completed.status, .completed)
        XCTAssertNotNil(completed.completedAt)
        let queueStats = try await api.readingQueueStats()
        XCTAssertEqual(queueStats.completedLast7Days, 1)

        let note = try await api.createNote(entryId: entryID, content: "Initial live note")
        try await Task.sleep(for: .milliseconds(5))
        let updated = try await api.updateNote(id: note.id, content: "Updated live note", expectedUpdatedAt: note.updatedAt)
        XCTAssertEqual(updated.content, "Updated live note")
        XCTAssertGreaterThan(updated.updatedAt, note.updatedAt)
        do {
            try await api.updateNote(id: note.id, content: "Stale edit", expectedUpdatedAt: note.updatedAt)
            XCTFail("Expected HTTP 409 NOTE_CONFLICT")
        } catch let SuhuiAPIError.httpError(status, code, _) {
            XCTAssertEqual(status, 409)
            XCTAssertEqual(code, "NOTE_CONFLICT")
        }

        let conflict = PendingOutboxOp(action: .updateNote(id: note.id, content: "Outbox stale edit",
                                                            expectedUpdatedAt: note.updatedAt))
        try await store.enqueuePendingOp(conflict)
        let legal = PendingOutboxOp(action: .star(entryId: entryID, starred: false, view: 0),
                                    createdAt: conflict.createdAt + 1)
        try await store.enqueuePendingOp(legal)
        try await engine.syncNow()
        let pending = try await store.loadPendingOps()
        XCTAssertEqual(pending.map(\.id), [conflict.id])
        XCTAssertEqual(pending.first?.retryCount, 1)
        XCTAssertEqual(pending.first?.hasConflict, true)
        XCTAssertTrue(pending.first?.lastError?.hasPrefix("HTTP 409 NOTE_CONFLICT") == true)
        let unstarred = try await api.bootstrap()
        XCTAssertFalse(unstarred.collections.contains { $0.entryId == entryID })

        let draft = EntryNote(id: UUID().uuidString, entryId: entryID, content: "Offline draft", createdAt: 10, updatedAt: 10)
        try await store.stageNote(draft)
        try await store.stageNote(.init(id: draft.id, entryId: entryID, content: "Edited offline",
                                        createdAt: draft.createdAt, updatedAt: 11), expectedUpdatedAt: draft.updatedAt)
        let optimistic = try await store.loadAnnotations(entryId: entryID)
        XCTAssertTrue(optimistic.notes.contains { $0.id == draft.id && $0.content == "Edited offline" })
        try await engine.flushPendingOps()
        let reconciled = try await store.loadAnnotations(entryId: entryID)
        XCTAssertTrue(reconciled.notes.contains { $0.id == draft.id && $0.content == "Edited offline" })

        let highlight = try await api.createHighlight(entryId: entryID, source: "rss", quote: "Article body")
        XCTAssertEqual(highlight.status, "active")
        let library = try await api.listAnnotationLibrary(limit: 50)
        XCTAssertTrue(library.items.contains { $0.id == highlight.id && $0.kind == .highlight })
        XCTAssertTrue(library.items.contains { $0.id == note.id && $0.content == updated.content })
        let search = try await api.search(query: "Suhui live fixture")
        XCTAssertTrue(search.items.contains { $0.id == entryID && $0.matchFields.contains("title") })
        let batch = try await api.syncBatchContent(entryIds: [entryID])
        XCTAssertEqual(batch.first?.id, entryID)
        XCTAssertEqual(batch.first?.content, "<p>Article body for the live test.</p>")
        try await store.saveBatchContent(batch)
        try await store.upsertHighlight(highlight)
        try await store.stageHighlightRelocation(entryId: entryID)
        try await engine.flushPendingOps()
        let relocated = try await store.loadAnnotations(entryId: entryID)
        XCTAssertEqual(relocated.highlights.first { $0.id == highlight.id }?.startOffset, 0)

        let loggedOut = try await api.logout()
        XCTAssertTrue(loggedOut)
        do {
            _ = try await api.bootstrap()
            XCTFail("Expected HTTP 401 for the revoked session")
        } catch SuhuiAPIError.unauthorized {}
        let staticAPI = SuhuiAPIClient(baseURL: url, tokenProvider: { staticToken })
        let staticBootstrap = try await staticAPI.bootstrap()
        XCTAssertTrue(staticBootstrap.feeds.contains { $0.id == "live-feed" })

        // Real cross-process one-time QR pairing flow: create -> parse suhui://pair -> claim -> use -> replay 401
        var createPairReq = URLRequest(url: url.appendingPathComponent("api/auth/pair/create"))
        createPairReq.httpMethod = "POST"
        createPairReq.setValue("Bearer \(staticToken)", forHTTPHeaderField: "Authorization")
        createPairReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        createPairReq.httpBody = try JSONSerialization.data(withJSONObject: ["publicUrl": address])
        let (pairBytes, pairResp) = try await URLSession.shared.data(for: createPairReq)
        XCTAssertEqual((pairResp as? HTTPURLResponse)?.statusCode, 200)
        struct PairCreateEnvelope: Decodable {
            struct Payload: Decodable { let code: String; let pairUri: String }
            let data: Payload
        }
        let createdPair = try JSONDecoder().decode(PairCreateEnvelope.self, from: pairBytes).data
        let parsed = try XCTUnwrap(PairingPayload.parse(createdPair.pairUri))
        XCTAssertEqual(parsed.baseURL, url)
        XCTAssertEqual(parsed.code, createdPair.code)

        let claimed = try await guest.claimPairingCode(code: createdPair.code, deviceName: "iPhone QR test")
        let pairedToken = try XCTUnwrap(claimed.token)
        XCTAssertTrue(pairedToken.hasPrefix("shs_"))
        let pairedAPI = SuhuiAPIClient(baseURL: parsed.baseURL, tokenProvider: { pairedToken })
        let pairedBoot = try await pairedAPI.bootstrap()
        XCTAssertTrue(pairedBoot.feeds.contains { $0.id == "live-feed" })
        do {
            _ = try await guest.claimPairingCode(code: createdPair.code)
            XCTFail("Expected replayed pairing code to fail with HTTP 401")
        } catch SuhuiAPIError.unauthorized {}
        let pairedLoggedOut = try await pairedAPI.logout()
        XCTAssertTrue(pairedLoggedOut)
    }

    private func assertSSEReady(url: URL, token: String) async throws {
        let client = SSEClient(baseURL: url, tokenProvider: { token })
        let ready = try await withThrowingTaskGroup(of: Bool.self) { group in
            group.addTask {
                for await event in client.events() where event == .ready { return true }
                return false
            }
            group.addTask {
                try await Task.sleep(for: .seconds(5))
                return false
            }
            defer { group.cancelAll() }
            return try await group.next() ?? false
        }
        XCTAssertTrue(ready, "Expected a ready event on the real SSE connection")
    }
}
