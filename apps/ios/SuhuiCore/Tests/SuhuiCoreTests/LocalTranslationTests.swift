import Foundation
import XCTest
@testable import SuhuiCore

final class LocalTranslationTests: XCTestCase {

    // MARK: - ChineseScriptConverter

    func testChineseScriptConverterConvertsTraditionalAndHKTWTerms() {
        XCTAssertEqual(
            ChineseScriptConverter.toSimplified("2026 年初香港小記：人工智慧與伺服器的部落格"),
            "2026 年初香港小记：人工智能与服务器的博客"
        )
        XCTAssertEqual(
            ChineseScriptConverter.toSimplified("使用瀏覽器查看作業系統與資料庫，一目瞭然地瞭解乾淨的介面。"),
            "使用浏览器查看操作系统与数据库，一目了然地了解干净的界面。"
        )
        XCTAssertEqual(
            ChineseScriptConverter.toSimplified("不要找藉口，看著回覆並反覆確認連結與音訊視訊。"),
            "不要找借口，看着回复并反复确认链接与音频视频。"
        )
        XCTAssertEqual(
            ChineseScriptConverter.toSimplified("Plain ASCII text 123 !@#"),
            "Plain ASCII text 123 !@#"
        )
    }

    func testChineseScriptConverterProtectsSimplifiedHomographs() {
        let protectedSamples = [
            "著名作家与著作",
            "足球俱乐部",
            "日本大阪旅行",
            "哪吒闹海",
            "乾隆皇帝",
            "自由式摔跤",
            "心灵的慰藉",
            "姊妹篇",
            "苎麻纤维",
            "传统酒麴",
            "思想箝制",
        ]
        for sample in protectedSamples {
            XCTAssertEqual(ChineseScriptConverter.toSimplified(sample), sample, "Corrupted homograph in: \(sample)")
        }
    }

    // MARK: - HTMLTranslationPlan

    func testHTMLTranslationPlanPreservesMarkupCodeAndAttributesWithAngleBrackets() throws {
        let html = #"""
        <!-- <p>Ignored comment</p> -->
        <script>if (a < b && c > d) { const x = "<p>nope</p>"; }</script>
        <p>Visit <a href="https://example.com?a=1&amp;b=2" title="1 > 0">our &rsquo;guide&rsquo;</a> and run <code>let x = 1</code>!</p>
        <pre><code>func keepRaw() {}</code></pre>
        <p>Literal entity: &amp;lt;tag&amp;gt;</p>
        """#

        let plan = HTMLTranslationPlan(html: html)
        XCTAssertEqual(plan.batches.count, 2)
        XCTAssertEqual(plan.batches[0].texts, ["Visit", "our \u{2019}guide\u{2019}", "and run"])
        XCTAssertEqual(plan.batches[1].texts, ["Literal entity: &lt;tag&gt;"])

        // Partial rebuild: only translate batch 0; batch 1 stays verbatim.
        let partial = plan.rebuildPartial([
            0: "访问",
            1: "我们的指南",
            2: "并运行",
        ])
        XCTAssertTrue(partial.contains(#"<a href="https://example.com?a=1&amp;b=2" title="1 > 0">我们的指南</a>"#))
        XCTAssertTrue(partial.contains("<code>let x = 1</code>!"))
        XCTAssertTrue(partial.contains("<pre><code>func keepRaw() {}</code></pre>"))
        XCTAssertTrue(partial.contains("<!-- <p>Ignored comment</p> -->"))
        XCTAssertTrue(partial.contains("Literal entity: &amp;lt;tag&amp;gt;"))

        // Full rebuild escapes translated HTML-special characters safely.
        let full = try plan.rebuild(["访问", "我们的指南", "并运行", "字面量：<tag> & 符号"])
        XCTAssertTrue(full.contains("字面量：&lt;tag&gt; &amp; 符号"))
    }

    func testHTMLTranslationPlanSplitsLargeParagraphAtSentenceBoundary() {
        let sentence = String(repeating: "a", count: 600) + ". "
        let longText = sentence + sentence + sentence + sentence // > 2400 chars
        let parts = HTMLTranslationPlan.splitTranslationParagraph(longText)
        XCTAssertEqual(parts.count, 2)
        XCTAssertEqual(parts.joined(), longText)
        XCTAssertTrue(parts[0].hasSuffix(". "))
    }

    // MARK: - LocalTranslationConfig & Store

    func testLocalTranslationConfigMultiProfileAndLegacyDecode() throws {
        let store = InMemoryTranslationConfigStore()
        XCTAssertNil(store.load())

        let p1 = LocalTranslationProfile.defaultOpenAI(
            id: "p1", name: "主用 Grok", baseUrl: "https://api.x.ai/v1", apiKey: "sk-1", model: "grok-4.7"
        )
        let p2 = LocalTranslationProfile.defaultDeepL(
            id: "p2", name: "备用 DeepL", apiKey: "dl-2", enabled: true
        )
        let p3 = LocalTranslationProfile.defaultOpenAI(
            id: "p3", name: "停用线路", apiKey: "sk-3", model: "gpt-4.1-mini", enabled: false
        )
        let config = LocalTranslationConfig(executionMode: .local, profiles: [p1, p2, p3])
        XCTAssertTrue(config.isLocallyConfigured)
        XCTAssertEqual(config.activeProfiles.map(\.id), ["p1", "p2"])
        XCTAssertEqual(config.activeSummary, "主用 Grok (+1 备用)")

        store.save(config)
        let loaded = try XCTUnwrap(store.load())
        XCTAssertEqual(loaded, config)

        // Legacy single-slot JSON migration
        let legacyJSON = #"""
        {
          "executionMode": "local",
          "provider": "openai-compatible",
          "openAICompatible": {
            "baseUrl": "https://api.example.com/v1",
            "apiKey": "sk-legacy-12345678",
            "model": "gpt-4.1-mini",
            "apiProtocol": "responses"
          },
          "deepl": {
            "baseUrl": "https://api-free.deepl.com",
            "apiKey": "dl-legacy-key"
          }
        }
        """#
        let migrated = try JSONDecoder().decode(LocalTranslationConfig.self, from: Data(legacyJSON.utf8))
        XCTAssertEqual(migrated.profiles.count, 2)
        XCTAssertEqual(migrated.profiles[0].provider, .openAICompatible)
        XCTAssertEqual(migrated.profiles[0].apiProtocol, .responses)
        XCTAssertEqual(migrated.profiles[1].provider, .deepl)
    }

    // MARK: - OpenAI Streaming (Responses & Chat Completions)

    func testOpenAIResponsesSSEStreamingIgnoresReasoningAndConvertsToZhCN() async throws {
        let captured = Locked<[String: Any]>([:])
        let mock = mockTranslationHTTP { request in
            XCTAssertEqual(request.url?.path, "/v1/responses")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer sk-resp-12345678")
            let body = try requestBody(request)
            captured.withValue { $0 = body }
            let sse = [
                #"data: {"type":"response.reasoning_summary_text.delta","delta":"thinking secretly..."}"#,
                "",
                #"data: {"type":"response.output_text.delta","delta":"香港小記："}"#,
                "",
                #"data: {"type":"response.output_text.delta","delta":"人工智慧與伺服器"}"#,
                "",
                #"data: {"type":"response.completed","response":{"status":"completed"}}"#,
                "",
            ].joined(separator: "\n")
            return .init(status: 200, contentType: "text/event-stream; charset=utf-8", body: sse)
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-resp-12345678",
            model: "grok-4.7",
            apiProtocol: .responses
        )
        let config = LocalTranslationConfig(profiles: [profile])
        let client = LocalTranslationClient(session: mock.session)

        let translated = try await client.translateSelection(text: "HK note", language: .zhCN, config: config)
        XCTAssertEqual(translated, "香港小记：人工智能与服务器")

        let sent = captured.withValue { $0 }
        XCTAssertEqual(sent["stream"] as? Bool, true)
        XCTAssertEqual((sent["reasoning"] as? [String: Any])?["effort"] as? String, "none")
    }

    func testOpenAIChatCompletionsSSEMultiItemJSONAndIgnoresReasoningContent() async throws {
        let mock = mockTranslationHTTP { request in
            XCTAssertEqual(request.url?.path, "/v1/chat/completions")
            let sse = [
                #"data: {"choices":[{"delta":{"reasoning_content":"internal thought"}}]}"#,
                "",
                #"data: {"choices":[{"delta":{"content":"{\"translations\":[\"第一段\","}}]}"#,
                "",
                #"data: {"choices":[{"delta":{"content":"\"部落格\"]}"}}]}"#,
                "",
                #"data: {"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
                "",
                "data: [DONE]",
                "",
            ].joined(separator: "\n")
            return .init(status: 200, contentType: "text/event-stream", body: sse)
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-chat-12345678",
            model: "deepseek-chat",
            apiProtocol: .chatCompletions
        )
        let client = LocalTranslationClient(session: mock.session)
        let result = try await client.translateArticle(
            entryId: "e1",
            title: nil,
            html: "<p>First <strong>Blog</strong></p>",
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile])
        )
        XCTAssertEqual(result.content, "<p>第一段 <strong>博客</strong></p>")
    }

    func testReasoningEffortFallbackAndCacheReuse() async throws {
        let recordedEfforts = Locked<[String]>([])
        let mock = mockTranslationHTTP { request in
            let body = try requestBody(request)
            let effort = (body["reasoning_effort"] as? String) ?? "omit"
            recordedEfforts.withValue { $0.append(effort) }
            if effort == "none" || effort == "minimal" {
                return .init(
                    status: 400,
                    contentType: "application/json",
                    body: #"{"error":{"message":"Unsupported value for reasoning_effort"}}"#
                )
            }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"你好"}}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-fallback-12345678",
            model: "reason-model",
            apiProtocol: .chatCompletions
        )
        let config = LocalTranslationConfig(profiles: [profile])
        let client = LocalTranslationClient(session: mock.session)

        let first = try await client.translateSelection(text: "Hello", language: .zhCN, config: config)
        XCTAssertEqual(first, "你好")
        XCTAssertEqual(recordedEfforts.withValue { $0 }, ["none", "minimal", "low"])

        // Second request uses cached "low" directly without repeating 400s.
        let second = try await client.translateSelection(text: "Hello again", language: .zhCN, config: config)
        XCTAssertEqual(second, "你好")
        XCTAssertEqual(recordedEfforts.withValue { $0 }, ["none", "minimal", "low", "low"])
    }

    // MARK: - DeepL Direct

    func testDeepLDirectTranslationAndZhCNNormalization() async throws {
        let mock = mockTranslationHTTP { request in
            XCTAssertEqual(request.url?.path, "/v2/translate")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "DeepL-Auth-Key dl-secret-key")
            let body = try requestBody(request)
            XCTAssertEqual(body["target_lang"] as? String, "ZH-HANS")
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"translations":[{"text":"伺服器和著名項目"}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultDeepL(
            baseUrl: mock.url.absoluteString,
            apiKey: "dl-secret-key"
        )
        let client = LocalTranslationClient(session: mock.session)
        let translated = try await client.translateSelection(
            text: "Server and famous project",
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile])
        )
        XCTAssertEqual(translated, "服务器和著名项目")
    }

    // MARK: - Multi-Profile Failover, Cooldown & Test Isolation

    func testFailoverFromRateLimitedPrimaryToBackupAndCooldownAvoidsRetryingPrimary() async throws {
        let primaryHits = Locked(0)
        let backupHits = Locked(0)
        let backupShouldFail = Locked(false)
        let primaryShouldRecover = Locked(false)

        let mock = mockTranslationHTTP { request in
            let path = request.url?.path ?? ""
            if path.hasPrefix("/primary/") {
                primaryHits.withValue { $0 += 1 }
                if primaryShouldRecover.withValue({ $0 }) {
                    return .init(
                        status: 200,
                        contentType: "application/json",
                        body: #"{"choices":[{"finish_reason":"stop","message":{"content":"主线路恢复"}}]}"#
                    )
                }
                return .init(
                    status: 429,
                    contentType: "application/json",
                    body: #"{"error":{"code":"rate_limit_exceeded","message":"Too many requests"}}"#
                )
            }
            if path.hasPrefix("/backup/") {
                backupHits.withValue { $0 += 1 }
                if backupShouldFail.withValue({ $0 }) {
                    return .init(
                        status: 502,
                        contentType: "application/json",
                        body: #"{"error":{"message":"Bad Gateway"}}"#
                    )
                }
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"translations":[{"text":"备用译文"}]}"#
                )
            }
            throw UnexpectedRequest(request)
        }

        let primary = LocalTranslationProfile.defaultOpenAI(
            id: "primary",
            name: "主线路",
            baseUrl: mock.url.appendingPathComponent("primary").absoluteString,
            apiKey: "sk-primary-12345678",
            model: "grok-4.7"
        )
        let backup = LocalTranslationProfile.defaultDeepL(
            id: "backup",
            name: "DeepL 备用",
            baseUrl: mock.url.appendingPathComponent("backup").absoluteString,
            apiKey: "dl-backup-12345678"
        )
        let config = LocalTranslationConfig(profiles: [primary, backup])
        let client = LocalTranslationClient(session: mock.session, cooldownSeconds: 60)

        // Article with 3 paragraphs (sequential concurrency = 1 to make cooldown deterministic).
        let progressSnapshots = Locked<[GeneratedEntryTranslation]>([])
        let article = try await client.translateArticle(
            entryId: "entry-1",
            title: nil,
            html: "<p>Paragraph 1</p><p>Paragraph 2</p><p>Paragraph 3</p>",
            target: .content,
            language: .zhCN,
            config: config,
            maxConcurrency: 1,
            onProgress: { snapshot in
                progressSnapshots.withValue { $0.append(snapshot) }
            }
        )

        XCTAssertEqual(article.content, "<p>备用译文</p><p>备用译文</p><p>备用译文</p>")
        XCTAssertEqual(article.batchState?.completedBatches, 3)
        XCTAssertEqual(article.batchState?.totalBatches, 3)
        XCTAssertTrue(article.batchState?.failedBatches.isEmpty == true)
        XCTAssertEqual(progressSnapshots.withValue(\.count), 3)

        // Primary failed once on paragraph 1 and entered cooldown -> paragraphs 2 & 3 went straight to backup!
        XCTAssertEqual(primaryHits.withValue { $0 }, 1)
        XCTAssertEqual(backupHits.withValue { $0 }, 3)

        // If backup now fails, client still retries cooled-down primary as last resort and recovers!
        backupShouldFail.withValue { $0 = true }
        primaryShouldRecover.withValue { $0 = true }
        let recovered = try await client.translateSelection(text: "Check recovery", language: .zhCN, config: config)
        XCTAssertEqual(recovered, "主线路恢复")
        XCTAssertEqual(primaryHits.withValue { $0 }, 2)
    }

    func testAllProfilesFailRedactsKeysAndListsProfileNames() async throws {
        let mock = mockTranslationHTTP { request in
            let path = request.url?.path ?? ""
            if path.hasPrefix("/p1/") {
                return .init(
                    status: 401,
                    contentType: "application/json",
                    body: #"{"error":{"message":"Invalid key sk-secret-primary-9999"}}"#
                )
            }
            return .init(
                status: 500,
                contentType: "application/json",
                body: #"{"error":{"message":"Upstream failure for key-backup-88888888"}}"#
            )
        }

        let p1 = LocalTranslationProfile.defaultOpenAI(
            id: "p1", name: "线路 A",
            baseUrl: mock.url.appendingPathComponent("p1").absoluteString,
            apiKey: "sk-secret-primary-9999", model: "m1"
        )
        let p2 = LocalTranslationProfile.defaultOpenAI(
            id: "p2", name: "线路 B",
            baseUrl: mock.url.appendingPathComponent("p2").absoluteString,
            apiKey: "key-backup-88888888", model: "m2"
        )
        let client = LocalTranslationClient(session: mock.session)

        do {
            _ = try await client.translateSelection(
                text: "Hello",
                language: .zhCN,
                config: LocalTranslationConfig(profiles: [p1, p2])
            )
            XCTFail("Expected combined failover error")
        } catch {
            let msg = error.localizedDescription
            XCTAssertTrue(msg.contains("[线路 A]"), msg)
            XCTAssertTrue(msg.contains("[线路 B]"), msg)
            XCTAssertFalse(msg.contains("sk-secret-primary-9999"), msg)
            XCTAssertFalse(msg.contains("key-backup-88888888"), msg)
            XCTAssertTrue(msg.contains("[REDACTED]"), msg)
        }
    }

    func testTestProfileDoesNotFailoverToOtherProfiles() async throws {
        let mock = mockTranslationHTTP { _ in
            .init(status: 401, contentType: "application/json", body: #"{"error":{"message":"Bad key"}}"#)
        }
        let broken = LocalTranslationProfile.defaultOpenAI(
            name: "坏线路",
            baseUrl: mock.url.absoluteString,
            apiKey: "sk-bad-12345678",
            model: "gpt-4.1-mini"
        )
        let client = LocalTranslationClient(session: mock.session)
        do {
            _ = try await client.testProfile(broken)
            XCTFail("Expected 401 error from testProfile")
        } catch let error as LocalTranslationError {
            guard case let .httpError(status, _) = error else {
                return XCTFail("Unexpected error: \(error)")
            }
            XCTAssertEqual(status, 401)
        }
    }

    func testPartialFailurePreservesCompletedParagraphs() async throws {
        let callCount = Locked(0)
        let mock = mockTranslationHTTP { _ in
            let n = callCount.withValue { val -> Int in
                val += 1
                return val
            }
            if n == 2 {
                return .init(status: 500, contentType: "application/json", body: #"{"error":{"message":"Boom"}}"#)
            }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"已翻译段落"}}]}"#
            )
        }

        let p1 = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.absoluteString,
            apiKey: "sk-partial-12345678",
            model: "gpt-4.1-mini"
        )
        let client = LocalTranslationClient(session: mock.session)
        let result = try await client.translateArticle(
            entryId: "e-partial",
            title: nil,
            html: "<p>One</p><p>Two</p><p>Three</p>",
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [p1]),
            maxConcurrency: 1
        )
        XCTAssertEqual(result.content, "<p>已翻译段落</p><p>Two</p><p>已翻译段落</p>")
        XCTAssertEqual(result.batchState?.completedBatches, 2)
        XCTAssertEqual(result.batchState?.totalBatches, 3)
        XCTAssertEqual(result.batchState?.failedBatches.count, 1)
    }

    func testRootBaseURLAutoFallsBackToV1WhenGatewayReturnsHTMLAndCachesV1() async throws {
        let requestedPaths = Locked<[String]>([])
        let mock = mockTranslationHTTP { request in
            let path = request.url?.path ?? ""
            requestedPaths.withValue { $0.append(path) }
            if path == "/chat/completions" {
                return .init(
                    status: 200,
                    contentType: "text/html; charset=utf-8",
                    body: "<!doctype html><html><head><title>New API</title></head></html>"
                )
            }
            if path == "/v1/chat/completions" {
                let sse = [
                    #"data: {"choices":[{"delta":{"content":"自动"}}]}"#,
                    #"data: {"choices":[{"delta":{"content":"补全 v1"},"finish_reason":"stop"}]}"#,
                    "data: [DONE]",
                ].joined(separator: "\n")
                return .init(status: 200, contentType: "text/plain; charset=utf-8", body: sse)
            }
            return .init(status: 404, contentType: "application/json", body: #"{"error":{"message":"not found"}}"#)
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.absoluteString,
            apiKey: "sk-v1-fallback-12345678",
            model: "grok-chat-fast"
        )
        let config = LocalTranslationConfig(profiles: [profile])
        let client = LocalTranslationClient(session: mock.session)

        let first = try await client.translateSelection(text: "Hello", language: .zhCN, config: config)
        let second = try await client.translateSelection(text: "Hello", language: .zhCN, config: config)
        XCTAssertEqual(first, "自动补全 v1")
        XCTAssertEqual(second, "自动补全 v1")
        XCTAssertEqual(requestedPaths.withValue { $0 }, [
            "/chat/completions",
            "/v1/chat/completions",
            "/v1/chat/completions",
        ])
    }
}

// MARK: - Translation Mock URLProtocol

private struct MockTranslationResponse: Sendable {
    let status: Int
    let contentType: String
    let body: String
}

private final class TranslationMockHTTP: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> MockTranslationResponse
    static let handlers = Locked<[String: Handler]>([:])

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let req = request
        let url = req.url!
        let protoClient = client
        DispatchQueue.global().async {
            do {
                let handler = try XCTUnwrap(Self.handlers.withValue { $0[url.host!] }, "Missing translation mock handler")
                let reply = try handler(req)
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: reply.status,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": reply.contentType]
                )!
                protoClient?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                let bytes = Data(reply.body.utf8)
                // Stream in small chunks so SSE line parsing is genuinely exercised across chunk boundaries.
                let chunkSize = 19
                var offset = 0
                while offset < bytes.count {
                    let end = min(offset + chunkSize, bytes.count)
                    protoClient?.urlProtocol(self, didLoad: bytes.subdata(in: offset..<end))
                    offset = end
                }
                protoClient?.urlProtocolDidFinishLoading(self)
            } catch {
                protoClient?.urlProtocol(self, didFailWithError: error)
            }
        }
    }

    override func stopLoading() {}
}

private func mockTranslationHTTP(_ handler: @escaping TranslationMockHTTP.Handler) -> (url: URL, session: URLSession) {
    let host = UUID().uuidString.lowercased() + ".translation.invalid"
    TranslationMockHTTP.handlers.withValue { $0[host] = handler }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [TranslationMockHTTP.self]
    return (URL(string: "https://\(host)")!, URLSession(configuration: configuration))
}
