import Foundation
import XCTest
@testable import SuhuiCore

final class TranslationGlossaryTests: XCTestCase {

    // MARK: - Built-in Presets & Storage

    func testBuiltInPresetsMatchSharedContractExactly() {
        let presets = TranslationGlossaryDefaults.presets
        XCTAssertEqual(presets.count, 10)
        XCTAssertEqual(presets.map(\.id), [
            "builtin:cookie",
            "builtin:token",
            "builtin:prompt",
            "builtin:hook",
            "builtin:agent",
            "builtin:thread",
            "builtin:pipeline",
            "builtin:endpoint",
            "builtin:rate-limit",
            "builtin:payload",
        ])
        XCTAssertEqual(presets.map(\.source), [
            "cookie",
            "token",
            "prompt",
            "hook",
            "agent",
            "thread",
            "pipeline",
            "endpoint",
            "rate limit",
            "payload",
        ])
        XCTAssertEqual(presets.map(\.target), [
            "Cookie",
            "Token",
            "提示词",
            "Hook",
            "Agent",
            "线程",
            "流水线",
            "接口端点",
            "限流",
            "负载数据",
        ])
        XCTAssertTrue(presets.allSatisfy { $0.language == "zh-CN" && !$0.contextHint.isEmpty })
    }

    func testStoreSeedsPresetsOnlyOnceAndNeverResurrectsDeletedPresets() throws {
        let suiteName = "io.suhui.ios.tests.glossary.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store1 = UserDefaultsTranslationGlossaryStore(defaults: defaults, storageKey: "glossary")
        let initial = store1.loadEntries()
        XCTAssertEqual(initial.count, 10)
        XCTAssertTrue(initial.allSatisfy { $0.builtIn == true && $0.enabled && $0.scope == .global })

        // Delete EVERY preset entry so entries becomes empty.
        for entry in initial {
            store1.delete(id: entry.id)
        }
        XCTAssertTrue(store1.loadEntries().isEmpty)

        // Fresh store reading same UserDefaults must NOT resurrect deleted presets.
        let store2 = UserDefaultsTranslationGlossaryStore(defaults: defaults, storageKey: "glossary")
        XCTAssertTrue(store2.loadEntries().isEmpty)

        // Adding a custom entry works and resetting presets restores all 10 while keeping custom entry.
        let withCustom = try store2.upsert(TranslationGlossaryInput(
            source: "hydration",
            target: "注水",
            contextHint: "前端 SSR 框架语境",
            scope: .category,
            scopeValue: "Frontend",
            language: "zh-CN"
        ))
        XCTAssertEqual(withCustom.count, 1)
        XCTAssertEqual(withCustom[0].builtIn, false)

        let afterReset = store2.resetBuiltInPresets()
        XCTAssertEqual(afterReset.count, 11)
        XCTAssertTrue(afterReset.contains(where: { $0.source == "hydration" && $0.scope == .category }))
        XCTAssertTrue(afterReset.contains(where: { $0.id == "builtin:cookie" && $0.target == "Cookie" }))
    }

    func testInMemoryStoreValidationAndUpsertDeduplication() throws {
        let store = InMemoryTranslationGlossaryStore(entries: [], initialized: true)
        XCTAssertTrue(store.loadEntries().isEmpty)

        XCTAssertThrowsError(try store.upsert(TranslationGlossaryInput(source: "  ", target: "X", scope: .global))) { error in
            XCTAssertEqual(error as? TranslationGlossaryError, .emptySource)
        }
        XCTAssertThrowsError(try store.upsert(TranslationGlossaryInput(source: "agent", target: "Agent", scope: .category, scopeValue: " "))) { error in
            XCTAssertEqual(error as? TranslationGlossaryError, .missingScopeValue(.category))
        }
        XCTAssertThrowsError(try store.upsert(TranslationGlossaryInput(source: "agent", target: "Agent", scope: .feed, scopeValue: nil))) { error in
            XCTAssertEqual(error as? TranslationGlossaryError, .missingScopeValue(.feed))
        }

        let created = try store.upsert(TranslationGlossaryInput(
            source: "rate limit",
            target: "限流",
            scope: .global,
            language: "zh-CN"
        ))
        XCTAssertEqual(created.count, 1)
        let originalID = created[0].id

        // Upserting same normalized source + scope + language updates in place rather than duplicating.
        let updated = try store.upsert(TranslationGlossaryInput(
            source: "rate-limit",
            target: "频率限制",
            contextHint: "API 语境",
            scope: .global,
            language: "zh-CN"
        ))
        XCTAssertEqual(updated.count, 1)
        XCTAssertEqual(updated[0].id, originalID)
        XCTAssertEqual(updated[0].target, "频率限制")
        XCTAssertEqual(updated[0].contextHint, "API 语境")
    }

    // MARK: - Matcher

    func testMatchesTermASCIIBoundariesPluralsHyphensAndCJK() {
        // Basic ASCII word boundary + plural
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Browser sends a cookie header", source: "cookie"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "HTTP cookies expire daily", source: "cookie"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Set cookie-based auth", source: "cookie"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Single cookie value", source: "cookies"))
        XCTAssertFalse(TranslationGlossaryMatcher.matchesTerm(in: "My favorite cookbook recipe", source: "cookie"))
        XCTAssertFalse(TranslationGlossaryMatcher.matchesTerm(in: "precookie phase", source: "cookie"))
        XCTAssertFalse(TranslationGlossaryMatcher.matchesTerm(in: "user_cookie_id", source: "cookie"))

        // proxy/proxies, class/classes
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Configure reverse proxies", source: "proxy"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "A single proxy node", source: "proxies"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "CSS classes are reusable", source: "class"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Define a base class", source: "classes"))
        XCTAssertFalse(TranslationGlossaryMatcher.matchesTerm(in: "A classic movie", source: "class"))

        // Multi-word space/hyphen equivalence + inflections
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "API rate limit exceeded", source: "rate limit"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Strict rate-limit header", source: "rate limit"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Per-user rate limits apply", source: "rate-limit"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Enable rate-limiting middleware", source: "rate limit"))
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "Request was rate limited", source: "rate-limit"))

        // CJK substring match
        XCTAssertTrue(TranslationGlossaryMatcher.matchesTerm(in: "大模型提示词工程实践", source: "提示词"))
        XCTAssertFalse(TranslationGlossaryMatcher.matchesTerm(in: "普通文章内容", source: "提示词"))
    }

    func testSelectForTextsFiltersScopeLanguageAndAppliesPrecedence() {
        let now = "2026-12-19T00:00:00Z"
        let entries: [TranslationGlossaryEntry] = [
            TranslationGlossaryEntry(
                id: "g-cookie", source: "cookie", target: "Cookie", contextHint: "HTTP",
                scope: .global, language: "zh-CN", enabled: true, builtIn: true, updatedAt: now
            ),
            TranslationGlossaryEntry(
                id: "c-cookie", source: "cookie", target: "小甜饼", contextHint: "烘焙专栏",
                scope: .category, scopeValue: "Cooking", language: "zh-CN", enabled: true, builtIn: false, updatedAt: now
            ),
            TranslationGlossaryEntry(
                id: "f-cookie", source: "cookie", target: "曲奇饼干", contextHint: "博主习惯",
                scope: .feed, scopeValue: "feed-1", language: "zh-CN", enabled: true, builtIn: false, updatedAt: now
            ),
            TranslationGlossaryEntry(
                id: "disabled-token", source: "token", target: "Token",
                scope: .global, language: "zh-CN", enabled: false, builtIn: true, updatedAt: now
            ),
            TranslationGlossaryEntry(
                id: "ja-only", source: "prompt", target: "プロンプト",
                scope: .global, language: "ja", enabled: true, builtIn: false, updatedAt: now
            ),
            TranslationGlossaryEntry(
                id: "all-lang-keep-source", source: "GraphQL", target: "",
                scope: .global, language: "all", enabled: true, builtIn: false, updatedAt: now
            ),
        ]

        // Feed beats category beats global
        let forFeed = TranslationGlossaryMatcher.selectForTexts(
            entries: entries,
            texts: ["Bake a cookie with GraphQL token prompt"],
            language: .zhCN,
            feedId: "feed-1",
            category: "Cooking"
        )
        XCTAssertEqual(forFeed, [
            TranslationGlossaryPromptItem(source: "cookie", target: "曲奇饼干", when: "博主习惯"),
            TranslationGlossaryPromptItem(source: "GraphQL", target: "GraphQL", when: nil),
        ])

        // Category beats global when feed doesn't match
        let forCategory = TranslationGlossaryMatcher.selectForTexts(
            entries: entries,
            texts: ["Bake a cookie"],
            language: .zhCN,
            feedId: "feed-2",
            category: "cooking"
        )
        XCTAssertEqual(forCategory, [
            TranslationGlossaryPromptItem(source: "cookie", target: "小甜饼", when: "烘焙专栏"),
        ])

        // Global applies when neither feed nor category matches
        let forGlobal = TranslationGlossaryMatcher.selectForTexts(
            entries: entries,
            texts: ["HTTP cookie"],
            language: .zhCN,
            feedId: "feed-2",
            category: "Tech"
        )
        XCTAssertEqual(forGlobal, [
            TranslationGlossaryPromptItem(source: "cookie", target: "Cookie", when: "HTTP"),
        ])
    }

    // MARK: - Remote API Client Glossary & Retranslate Endpoints

    func testAPIClientGlossaryAndRetranslateMatchesEndpoints() async throws {
        let sampleEntryJSON = """
        {"id":"builtin:cookie","source":"cookie","target":"Cookie","contextHint":"HTTP","scope":"global","language":"zh-CN","enabled":true,"builtIn":true,"updatedAt":"2026-12-19T00:00:00Z"}
        """
        let http = mockHTTP { request in
            let path = request.url!.path
            switch (request.httpMethod, path) {
            case ("GET", "/api/translation/glossary"):
                return (200, #"{"data":{"entries":[\#(sampleEntryJSON)]}}"#)
            case ("PUT", "/api/translation/glossary"):
                let body = try requestBody(request)
                XCTAssertEqual(body["source"] as? String, "cookie")
                XCTAssertEqual(body["target"] as? String, "Cookie")
                XCTAssertEqual(body["scope"] as? String, "feed")
                XCTAssertEqual(body["scopeValue"] as? String, "feed-42")
                return (200, #"{"data":{"entries":[\#(sampleEntryJSON)]}}"#)
            case ("DELETE", "/api/translation/glossary/builtin:cookie"):
                XCTAssertTrue(request.url!.absoluteString.hasSuffix("/builtin%3Acookie"))
                return (200, #"{"data":{"entries":[]}}"#)
            case ("POST", "/api/translation/glossary/reset-presets"):
                return (200, #"{"data":{"entries":[\#(sampleEntryJSON)]}}"#)
            case ("POST", "/api/entries/entry-9/translation/retranslate-matches"):
                let body = try requestBody(request)
                XCTAssertEqual(body["entryId"] as? String, "entry-9")
                XCTAssertEqual(body["language"] as? String, "zh-CN")
                XCTAssertEqual(body["target"] as? String, "content")
                XCTAssertEqual(body["matchTerm"] as? String, "cookie")
                XCTAssertEqual(body["selectedParagraphText"] as? String, "Browser sends cookie")
                return (200, """
                    {"data":{
                      "translation":{"entryId":"entry-9","language":"zh-CN","title":"标题","content":"<p>浏览器发送 Cookie</p>"},
                      "matchedBatches":1,
                      "mode":"blocks"
                    }}
                    """)
            case ("POST", "/api/translation/selection"):
                let body = try requestBody(request)
                XCTAssertEqual(body["text"] as? String, "cookie")
                XCTAssertEqual(body["language"] as? String, "zh-CN")
                XCTAssertEqual(body["entryId"] as? String, "entry-9")
                XCTAssertEqual(body["articleTitle"] as? String, "HTTP Guide")
                XCTAssertEqual(body["feedId"] as? String, "feed-42")
                XCTAssertEqual(body["category"] as? String, "Tech")
                return (200, #"{"data":{"translatedText":"Cookie"}}"#)
            default:
                throw UnexpectedRequest(request)
            }
        }

        let api = http.client(token: "tok")
        let loaded = try await api.getTranslationGlossary()
        XCTAssertEqual(loaded.entries.count, 1)
        XCTAssertEqual(loaded.entries[0].id, "builtin:cookie")

        let upserted = try await api.upsertTranslationGlossary(TranslationGlossaryInput(
            source: "cookie",
            target: "Cookie",
            scope: .feed,
            scopeValue: "feed-42",
            language: "zh-CN"
        ))
        XCTAssertEqual(upserted.entries.count, 1)

        let deleted = try await api.deleteTranslationGlossary(id: "builtin:cookie")
        XCTAssertTrue(deleted.entries.isEmpty)

        let reset = try await api.resetBuiltInTranslationGlossary()
        XCTAssertEqual(reset.entries.count, 1)

        let retranslated = try await api.retranslateEntryMatches(
            entryId: "entry-9",
            input: RetranslateEntryMatchesInput(
                entryId: "entry-9",
                language: .zhCN,
                target: .content,
                matchTerm: "cookie",
                selectedParagraphText: "Browser sends cookie"
            )
        )
        XCTAssertEqual(retranslated.matchedBatches, 1)
        XCTAssertEqual(retranslated.mode, .blocks)
        XCTAssertEqual(retranslated.translation.content, "<p>浏览器发送 Cookie</p>")

        let selected = try await api.translateSelection(
            text: "cookie",
            language: .zhCN,
            entryId: "entry-9",
            articleTitle: "HTTP Guide",
            feedId: "feed-42",
            category: "Tech"
        )
        XCTAssertEqual(selected, "Cookie")
    }
}
