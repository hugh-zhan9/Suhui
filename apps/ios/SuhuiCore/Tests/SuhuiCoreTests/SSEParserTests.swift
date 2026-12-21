import Foundation
import XCTest
@testable import SuhuiCore

final class SSEParserTests: XCTestCase {
    func testClientSendsBearerAndStopsOnUnauthorized() async {
        let called = expectation(description: "Unauthorized callback")
        let ended = expectation(description: "Stream closed")
        let http = mockHTTP { request in
            XCTAssertEqual(request.url?.path, "/events")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "text/event-stream")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer token")
            return (401, #"{"error":"REMOTE_AUTH_REQUIRED"}"#)
        }
        let client = SSEClient(
            baseURL: http.url, tokenProvider: { "token" }, session: http.session,
            onUnauthorized: { called.fulfill() }
        )
        let consumer = Task {
            for await event in client.events() { XCTFail("Unexpected event \(event)") }
            ended.fulfill()
        }
        await fulfillment(of: [called, ended], timeout: 5)
        consumer.cancel()
    }

    func testMultilineDataWithSplitUTF8AndCRLF() {
        var parser = SSELineParser()
        let bytes = Data("\u{FEFF}: comment\r\nevent: entries.updated\r\ndata: 第一行\r\ndata:  第二行\r\n\r\n".utf8)
        let events = bytes.flatMap { parser.feed(Data([$0])) }
        XCTAssertEqual(events, [.entriesUpdated(Data("第一行\n 第二行".utf8))])
    }

    func testDispatchAndResetEventName() {
        var parser = SSELineParser()
        XCTAssertEqual(parser.feed(Data("event: ping\n".utf8)), [])
        let events = parser.feed(Data("""
            data: {}

            event: annotations.updated
            data: {"entryId":"中"}

            event: reading-queue.updated
            data: {}

            event: subscriptions.updated
            data: {"new":1}

            event: ready
            data: {"connected":true}

            data: unknown


            """.utf8))
        XCTAssertEqual(events, [
            .ping, .annotationsUpdated(entryId: "中"), .readingQueueUpdated(entryId: nil),
            .subscriptionsUpdated(Data(#"{"new":1}"#.utf8)), .ready,
            .unknown(event: "message", data: Data("unknown".utf8)),
        ])
    }

    func testVocabUpdated() {
        var parser = SSELineParser()
        let events = parser.feed(Data("""
            event: vocab.updated
            data: {"vocabId":"v-1"}

            event: vocab.updated
            data: {}

            event: vocab.updated
            data: {"vocabId":""}

            event: vocab.updated
            data: {"vocabId":1}


            """.utf8))
        XCTAssertEqual(events, [
            .vocabUpdated(vocabId: "v-1"), .vocabUpdated(vocabId: nil), .vocabUpdated(vocabId: nil),
            .unknown(event: "vocab.updated", data: Data(#"{"vocabId":1}"#.utf8)),
        ])
    }

    func testTranslationProgressAndTruncatedEvent() throws {
        var parser = SSELineParser()
        let payload = """
            {"requestId":"r","entryId":"e","language":"zh-CN","completedBatches":1,"totalBatches":2,
             "translation":{"entryId":"e","language":"zh-CN","title":"译文",
              "batchState":{"sessionId":"s","target":"content","completedBatches":1,"totalBatches":2,"failedBatches":[]}}}
            """
        let lines = payload.split(separator: "\n").map { "data: \($0)" }.joined(separator: "\n")
        XCTAssertTrue(parser.feed(Data("event: translation.progress\n\(lines)\n".utf8)).isEmpty)
        let events = parser.feed(Data("\nevent: incomplete\ndata: pending".utf8))
        guard case let .translationProgress(value) = try XCTUnwrap(events.first) else {
            return XCTFail("Expected translation progress")
        }
        XCTAssertEqual(events.count, 1)
        XCTAssertEqual(value.requestId, "r")
        XCTAssertEqual(value.translation.title, "译文")
        XCTAssertEqual(value.translation.batchState?.completedBatches, 1)
    }
}
