import Foundation
import XCTest
@testable import SuhuiCore

final class VocabAndXModelsTests: XCTestCase {
    func testVocabWireJSONParityWithSharedContracts() throws {
        let vocabItemJSON = """
        {
          "id": "v-1",
          "lang": "en",
          "term": "flywheel",
          "lemma": "flywheel",
          "phonetic": "ˈflaɪwiːl",
          "dictSummary": "n. 飞轮",
          "aiNote": "Often used metaphorically for compounding momentum.",
          "status": "learning",
          "reviewCount": 3,
          "reviewState": {
            "stability": 6.5,
            "difficulty": 4.8,
            "intervalDays": 6.5,
            "lapses": 1,
            "lastRating": "good"
          },
          "dueAt": 1800000864000,
          "lastReviewedAt": 1800000000000,
          "createdAt": 1799000000000,
          "updatedAt": 1800000000000,
          "deletedAt": null
        }
        """
        let item = try JSONDecoder().decode(VocabItem.self, from: Data(vocabItemJSON.utf8))
        XCTAssertEqual(item.id, "v-1")
        XCTAssertEqual(item.status, .learning)
        XCTAssertEqual(item.reviewState?.lastRating, .good)
        XCTAssertEqual(item.reviewState?.stability, 6.5)
        XCTAssertNil(item.deletedAt)
        XCTAssertEqual(try JSONDecoder().decode(VocabItem.self, from: JSONEncoder().encode(item)), item)

        let listResultJSON = """
        {
          "items": [
            {
              "id": "v-1",
              "lang": "en",
              "term": "flywheel",
              "lemma": "flywheel",
              "phonetic": null,
              "dictSummary": "n. 飞轮",
              "aiNote": null,
              "status": "new",
              "reviewCount": 0,
              "reviewState": null,
              "dueAt": null,
              "lastReviewedAt": null,
              "createdAt": 100,
              "updatedAt": 200,
              "deletedAt": null,
              "contexts": [
                {
                  "id": "c-1",
                  "vocabId": "v-1",
                  "entryId": "e-1",
                  "source": "x_reply",
                  "sentence": "This product flywheel compounds fast.",
                  "translation": "这个产品飞轮复利很快。",
                  "quote": "flywheel",
                  "prefix": "This product ",
                  "suffix": " compounds fast.",
                  "startOffset": 13,
                  "endOffset": 21,
                  "createdAt": 100,
                  "updatedAt": 200,
                  "deletedAt": null,
                  "articleId": "e-1",
                  "articleTitle": "Growth Thread",
                  "articleUrl": "https://x.com/user/status/123",
                  "feedId": "f-x",
                  "feedTitle": "@user",
                  "feedUrl": "x://user/user"
                }
              ]
            }
          ],
          "total": 1
        }
        """
        let list = try JSONDecoder().decode(VocabListResult.self, from: Data(listResultJSON.utf8))
        XCTAssertEqual(list.total, 1)
        XCTAssertEqual(list.items.first?.contexts.first?.source, .xReply)
        XCTAssertEqual(list.items.first?.contexts.first?.feedUrl, "x://user/user")
        XCTAssertEqual(list.items.first?.contexts.first?.articleTitle, "Growth Thread")
        let roundTrippedList = try JSONDecoder().decode(VocabListResult.self, from: JSONEncoder().encode(list))
        XCTAssertEqual(roundTrippedList, list)

        let dictEntryJSON = """
        {
          "word": "perceive",
          "lemma": "perceive",
          "lang": "en",
          "phonetic": "pə'si:v",
          "pos": "v",
          "translation": "vt. 察觉, 理解",
          "definition": "become aware of",
          "collins": 3,
          "oxford": true,
          "tag": "cet4 cet6",
          "frq": 2400,
          "exchange": "d:perceived/p:perceived/3:perceives/i:perceiving"
        }
        """
        let dictEntry = try JSONDecoder().decode(DictionaryEntry.self, from: Data(dictEntryJSON.utf8))
        XCTAssertEqual(dictEntry.word, "perceive")
        XCTAssertTrue(dictEntry.oxford)
        XCTAssertEqual(dictEntry.collins, 3)

        let packStatusJSON = """
        {
          "lang": "en",
          "name": "English Core (ECDICT)",
          "state": "installed",
          "installed": true,
          "filePath": "/tmp/en.sqlite",
          "fileSizeBytes": 18000000,
          "entryCount": 75000,
          "version": "ecdict-1.0.28-core",
          "updatedAt": 1800000000000,
          "downloadProgress": 1.0,
          "error": null
        }
        """
        let packStatus = try JSONDecoder().decode(DictionaryPackStatus.self, from: Data(packStatusJSON.utf8))
        XCTAssertEqual(packStatus.state, .installed)
        XCTAssertEqual(packStatus.entryCount, 75_000)

        let explainJSON = """
        {
          "term": "ship it",
          "lang": "en",
          "contextMeaning": "Release the feature to users now.",
          "slangOrNuance": "Common tech startup idiom.",
          "grammarNotes": "Imperative verb + object pronoun.",
          "examples": ["Looks solid — let's ship it!"],
          "rawMarkdown": "**Meaning**: Release it."
        }
        """
        let explain = try JSONDecoder().decode(AiContextExplanation.self, from: Data(explainJSON.utf8))
        XCTAssertEqual(explain.term, "ship it")
        XCTAssertEqual(explain.examples, ["Looks solid — let's ship it!"])
    }

    func testVocabUpdateInputTriStatePatchSerialization() throws {
        let patch = VocabUpdateInput(
            term: "Flywheel",
            phonetic: nil,          // omitted
            dictSummary: .some(nil), // explicitly cleared to null
            aiNote: "Updated note",
            status: .mastered
        )
        let data = try JSONEncoder().encode(patch)
        let jsonObject = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(jsonObject["term"] as? String, "Flywheel")
        XCTAssertNil(jsonObject["phonetic"])
        XCTAssertFalse(jsonObject.keys.contains("phonetic"))
        XCTAssertTrue(jsonObject["dictSummary"] is NSNull)
        XCTAssertEqual(jsonObject["aiNote"] as? String, "Updated note")
        XCTAssertEqual(jsonObject["status"] as? String, "mastered")

        let decoded = try JSONDecoder().decode(VocabUpdateInput.self, from: data)
        XCTAssertEqual(decoded, patch)
        XCTAssertEqual(decoded.phonetic, nil)
        XCTAssertEqual(decoded.dictSummary, .some(nil))
        XCTAssertEqual(decoded.aiNote, .some("Updated note"))
    }

    func testXModelsWireJSONParityAndBackwardCompatibleDelta() throws {
        let canonicalStatusJSON = """
        {
          "connected": true,
          "state": "rate_limited",
          "userHandle": "suhui_reader",
          "userName": "Suhui",
          "userAvatar": "https://pbs.twimg.com/avatar.jpg",
          "updatedAt": 1800000000000,
          "lastError": "429 Too Many Requests",
          "retryAfter": 1800000900000
        }
        """
        let status = try JSONDecoder().decode(XAccountStatus.self, from: Data(canonicalStatusJSON.utf8))
        XCTAssertTrue(status.connected)
        XCTAssertEqual(status.state, .rateLimited)
        XCTAssertEqual(status.retryAfter, 1_800_000_900_000)

        // Fallback keys from backend XAccountStatus (`status` + `rateLimitResetAt`)
        let fallbackStatusJSON = """
        {
          "connected": false,
          "status": "verification_required",
          "userHandle": "tester",
          "updatedAt": 1000,
          "lastError": "Challenge required",
          "rateLimitResetAt": 2000
        }
        """
        let fallbackStatus = try JSONDecoder().decode(XAccountStatus.self, from: Data(fallbackStatusJSON.utf8))
        XCTAssertEqual(fallbackStatus.state, .verificationRequired)
        XCTAssertEqual(fallbackStatus.retryAfter, 2000)

        let listJSON = """
        {
          "id": "123456789",
          "name": "AI Builders",
          "description": "Engineers shipping LLMs",
          "memberCount": 42,
          "subscriberCount": 1200,
          "isPrivate": false,
          "ownerHandle": "alice",
          "ownerName": "Alice",
          "sourceUrl": "x://list/123456789"
        }
        """
        let xList = try JSONDecoder().decode(XListSummary.self, from: Data(listJSON.utf8))
        XCTAssertEqual(xList.sourceUrl, "x://list/123456789")
        XCTAssertEqual(xList.memberCount, 42)

        let replyJSON = """
        {
          "id": "r-1",
          "entryId": "e-1",
          "parentId": null,
          "authorName": "Bob",
          "authorHandle": "bob_dev",
          "authorAvatar": "https://pbs.twimg.com/bob.jpg",
          "contentHtml": "<p>Great thread!</p>",
          "media": [
            {"url": "https://pbs.twimg.com/img.jpg", "type": "photo", "preview_image_url": "https://pbs.twimg.com/thumb.jpg", "width": 800, "height": 600}
          ],
          "publishedAt": 1800000000000,
          "likeCount": 12,
          "replyCount": 3,
          "fetchedAt": 1800000005000
        }
        """
        let reply = try JSONDecoder().decode(XReplyItem.self, from: Data(replyJSON.utf8))
        XCTAssertEqual(reply.media.first?.previewImageUrl, "https://pbs.twimg.com/thumb.jpg")
        XCTAssertEqual(reply.likeCount, 12)
        let encodedReply = try JSONEncoder().encode(reply)
        XCTAssertTrue(String(decoding: encodedReply, as: UTF8.self).contains("preview_image_url"))

        // Backward compatibility: older server delta without vocabItems / vocabContexts
        let legacyDeltaJSON = """
        {
          "serverTime": 500,
          "subscriptions": [],
          "feeds": [],
          "unread": [],
          "collections": [],
          "readingQueue": [],
          "entries": [],
          "hasMoreEntries": false,
          "nextEntryCursor": null,
          "annotations": {"notes": [], "highlights": []}
        }
        """
        let legacyDelta = try JSONDecoder().decode(SyncDeltaResponse.self, from: Data(legacyDeltaJSON.utf8))
        XCTAssertEqual(legacyDelta.serverTime, 500)
        XCTAssertNil(legacyDelta.vocabItems)
        XCTAssertNil(legacyDelta.vocabContexts)

        // New server delta with vocabItems & vocabContexts
        let newDeltaJSON = """
        {
          "serverTime": 600,
          "subscriptions": [],
          "feeds": [],
          "unread": [],
          "collections": [],
          "readingQueue": [],
          "entries": [],
          "hasMoreEntries": false,
          "annotations": {"notes": [], "highlights": []},
          "vocabItems": [
            {"id":"v1","lang":"en","term":"run","lemma":"run","status":"new","reviewCount":0,"createdAt":1,"updatedAt":2}
          ],
          "vocabContexts": [
            {"id":"c1","vocabId":"v1","entryId":"e1","source":"rss","sentence":"I run daily.","quote":"run","createdAt":1,"updatedAt":2}
          ]
        }
        """
        let newDelta = try JSONDecoder().decode(RemoteSyncDelta.self, from: Data(newDeltaJSON.utf8))
        XCTAssertEqual(newDelta.vocabItems?.map(\.id), ["v1"])
        XCTAssertEqual(newDelta.vocabContexts?.map(\.id), ["c1"])
    }

    func testXSourceURLParsingNormalizationAndManualOnlyFlags() throws {
        XCTAssertEqual(XSourceURL.buildTimelineURL(forYou: false), "x://timeline/following")
        XCTAssertEqual(XSourceURL.buildTimelineURL(forYou: true), "x://timeline/for-you")
        XCTAssertEqual(XSourceURL.buildBookmarksURL(), "x://bookmarks")
        XCTAssertEqual(try XSourceURL.buildListURL(" 987654321 "), "x://list/987654321")
        XCTAssertEqual(try XSourceURL.buildUserURL(" @@Karpathy "), "x://user/karpathy")

        XCTAssertThrowsError(try XSourceURL.buildListURL("not-a-number")) { error in
            XCTAssertEqual(error as? XSourceURLError, .invalidListId("not-a-number"))
        }
        XCTAssertThrowsError(try XSourceURL.buildUserURL("settings")) { error in
            XCTAssertEqual(error as? XSourceURLError, .invalidHandle("settings"))
        }
        XCTAssertThrowsError(try XSourceURL.buildUserURL("too_long_handle_16")) { error in
            XCTAssertEqual(error as? XSourceURLError, .invalidHandle("too_long_handle_16"))
        }

        XCTAssertEqual(XSourceURL.parse("X://Timeline/Following/"), .following)
        XCTAssertEqual(XSourceURL.parse("x://timeline/for-you"), .forYou)
        XCTAssertEqual(XSourceURL.parse("x://bookmarks/"), .bookmarks)
        XCTAssertEqual(XSourceURL.parse("x://list/42"), .list(listId: "42"))
        XCTAssertEqual(XSourceURL.parse("x://user/OpenAI"), .user(handle: "openai"))
        XCTAssertTrue(XSourceURL.isXSourceURL("x://user/openai"))
        XCTAssertFalse(XSourceURL.isXSourceURL("https://x.com/openai"))
        XCTAssertFalse(XSourceURL.isXSourceURL("x://timeline/unknown"))
        XCTAssertFalse(XSourceURL.isXSourceURL("x://user/home"))
        XCTAssertFalse(XSourceURL.isXSourceURL("x://list/abc"))

        // User input normalization
        XCTAssertEqual(XSourceURL.normalizeInput("@karpathy"), .user(handle: "karpathy"))
        XCTAssertEqual(XSourceURL.normalizeInput("https://x.com/karpathy"), .user(handle: "karpathy"))
        XCTAssertEqual(XSourceURL.normalizeInput("https://twitter.com/OpenAI/"), .user(handle: "openai"))
        XCTAssertEqual(XSourceURL.normalizeInput("https://mobile.x.com/i/lists/123456"), .list(listId: "123456"))
        XCTAssertEqual(XSourceURL.normalizeInput("https://www.twitter.com/i/bookmarks"), .bookmarks)
        XCTAssertEqual(XSourceURL.normalizeInput("x://timeline/for-you"), .forYou)

        for invalid in [
            "", "   ", "@home", "@settings", "https://x.com/home", "https://x.com/i/flow/login",
            "https://x.com/karpathy/status/123", "ftp://x.com/karpathy", "https://example.com/karpathy",
            "https://x.com/i/lists/notanid",
        ] {
            XCTAssertNil(XSourceURL.normalizeInput(invalid), "Expected nil for \(invalid)")
        }

        XCTAssertTrue(XSourceURL.isManualOnly("x://timeline/for-you"))
        XCTAssertTrue(XSourceURL.isManualOnly(ParsedXSource.forYou))
        XCTAssertFalse(XSourceURL.isManualOnly("x://timeline/following"))
        XCTAssertFalse(XSourceURL.isManualOnly("x://bookmarks"))
        XCTAssertFalse(XSourceURL.isManualOnly("x://list/123"))
        XCTAssertFalse(XSourceURL.isManualOnly("x://user/karpathy"))
        XCTAssertFalse(XSourceURL.isManualOnly(nil as String?))
    }
}
