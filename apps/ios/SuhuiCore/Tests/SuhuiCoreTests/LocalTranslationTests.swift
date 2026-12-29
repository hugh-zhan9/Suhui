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
        XCTAssertEqual(plan.batches[0].texts, [
            #"Visit <m id="0">our ’guide’</m> and run <code id="0">let x = 1</code>!"#,
        ])
        XCTAssertTrue(plan.batches[0].hasInlineCode)
        XCTAssertTrue(plan.batches[0].hasInlineMarkup)
        XCTAssertEqual(plan.batches[0].plainText, "Visit our \u{2019}guide\u{2019} and run let x = 1!")
        XCTAssertNil(plan.batches[0].previousParagraph)

        XCTAssertEqual(plan.batches[1].texts, ["Literal entity: &lt;tag&gt;"])
        XCTAssertFalse(plan.batches[1].hasInlineCode)
        XCTAssertFalse(plan.batches[1].hasInlineMarkup)
        XCTAssertEqual(plan.batches[1].previousParagraph, "Visit our \u{2019}guide\u{2019} and run let x = 1!")

        // Partial rebuild: only translate batch 0; batch 1 stays verbatim.
        let partial = plan.rebuildPartial([
            0: #"访问<m id="0">我们的指南</m>并运行 <code id="0">let x = 1</code>！"#,
        ])
        XCTAssertTrue(partial.contains(#"访问<a href="https://example.com?a=1&amp;b=2" title="1 > 0">我们的指南</a>并运行 <code>let x = 1</code>！"#))
        XCTAssertTrue(partial.contains("<pre><code>func keepRaw() {}</code></pre>"))
        XCTAssertTrue(partial.contains("<!-- <p>Ignored comment</p> -->"))
        XCTAssertTrue(partial.contains("Literal entity: &amp;lt;tag&amp;gt;"))

        // Full rebuild escapes translated HTML-special characters safely while preserving inline <code> and <m>.
        let full = try plan.rebuild([
            #"访问<m id="0">我们的指南</m>并运行 <code id="0">let x = 1</code>！"#,
            "字面量：<tag> & 符号",
        ])
        XCTAssertTrue(full.contains(#"访问<a href="https://example.com?a=1&amp;b=2" title="1 > 0">我们的指南</a>并运行 <code>let x = 1</code>！"#))
        XCTAssertTrue(full.contains("字面量：&lt;tag&gt; &amp; 符号"))
    }

    func testHTMLTranslationPlanInlineCodeFoldingCodeOnlyAndNonFoldableCases() throws {
        let longCode = String(repeating: "x", count: 161)
        let html = #"""
        <p><code>only-code</code></p>
        <p><code>foo</code>, <code>bar</code>.</p>
        <p>Use <code class="lang-ts">a &lt; b</code> with <code>count</code> in React.</p>
        <p>Multi-line <code>line1
        line2</code> stays separate.</p>
        <p>Long <code>\#(longCode)</code> stays separate.</p>
        <p>Nested <code><span>inner</span></code> stays separate.</p>
        """#

        let plan = HTMLTranslationPlan(html: html)
        // Code-only paragraphs produce ZERO units!
        XCTAssertEqual(plan.batches.count, 4)

        // Paragraph 3 folds both sibling inline <code> into a SINGLE unit.
        XCTAssertEqual(plan.batches[0].texts, [
            #"Use <code id="0">a &lt; b</code> with <code id="1">count</code> in React."#,
        ])
        XCTAssertTrue(plan.batches[0].hasInlineCode)
        XCTAssertEqual(plan.batches[0].plainText, "Use a < b with count in React.")
        // Code-only paragraphs above did NOT become previousParagraph.
        XCTAssertNil(plan.batches[0].previousParagraph)

        // Multi-line, >160 chars, and nested-tag <code> are NOT folded.
        XCTAssertEqual(plan.batches[1].texts, ["Multi-line", "stays separate."])
        XCTAssertFalse(plan.batches[1].hasInlineCode)
        XCTAssertEqual(plan.batches[2].texts, ["Long", "stays separate."])
        XCTAssertFalse(plan.batches[2].hasInlineCode)
        XCTAssertEqual(plan.batches[3].texts, ["Nested", "stays separate."])
        XCTAssertFalse(plan.batches[3].hasInlineCode)

        // Reordering <code id="1"> before <code id="0"> preserves exact original raw HTML attributes & entities!
        let rebuilt = try plan.tryRebuildPartial([
            0: #"在 React 中搭配 <code id="1">count</code> 使用 <code id="0">a &lt; b</code>。"#,
        ])
        XCTAssertTrue(rebuilt.contains("<p><code>only-code</code></p>"))
        XCTAssertTrue(rebuilt.contains(#"<p>在 React 中搭配 <code>count</code> 使用 <code class="lang-ts">a &lt; b</code>。</p>"#))
    }

    func testHTMLTranslationPlanInlineCodeRecoveryAndStrictRejection() throws {
        let html = #"<p>Call <code class="fn">fetch()</code> and check <code>status</code>.</p>"#
        let plan = HTMLTranslationPlan(html: html)
        XCTAssertEqual(plan.units.count, 1)

        // Unambiguous recovery from bare <code>exactOriginal</code>
        let recoveredBare = try plan.rebuild([
            "调用 <code>fetch()</code> 并检查 <code>status</code>。",
        ])
        XCTAssertEqual(recoveredBare, #"<p>调用 <code class="fn">fetch()</code> 并检查 <code>status</code>。</p>"#)

        // Unambiguous recovery from Markdown `exactOriginal`
        let recoveredBackticks = try plan.rebuild([
            "调用 `fetch()` 并检查 `status`。",
        ])
        XCTAssertEqual(recoveredBackticks, #"<p>调用 <code class="fn">fetch()</code> 并检查 <code>status</code>。</p>"#)

        // Dropping an inline code must throw (never silently drop!)
        XCTAssertThrowsError(try plan.rebuild(["调用 fetch() 并检查 status。"])) { error in
            XCTAssertEqual(
                error as? LocalTranslationError,
                .invalidResponse("译文缺少或损坏了原文中的行内代码标记")
            )
        }

        // Duplicate id must throw
        XCTAssertThrowsError(try plan.rebuild([#"调用 <code id="0">fetch()</code> 并检查 <code id="0">status</code>。"#])) { error in
            XCTAssertEqual(
                error as? LocalTranslationError,
                .invalidResponse("译文缺少或损坏了原文中的行内代码标记")
            )
        }

        // Translated inner text without id must throw
        XCTAssertThrowsError(try plan.rebuild(["调用 <code>获取()</code> 并检查 <code>状态</code>。"])) { error in
            XCTAssertEqual(
                error as? LocalTranslationError,
                .invalidResponse("译文缺少或损坏了原文中的行内代码标记")
            )
        }

        // Ambiguous duplicate text with differing HTML attributes must throw when ids are missing
        let ambiguousPlan = HTMLTranslationPlan(html: #"<p>Compare <code class="a">x</code> and <code class="b">x</code>.</p>"#)
        XCTAssertThrowsError(try ambiguousPlan.rebuild(["比较 <code>x</code> 和 <code>x</code>。"])) { error in
            XCTAssertEqual(
                error as? LocalTranslationError,
                .invalidResponse("译文缺少或损坏了原文中的行内代码标记")
            )
        }
    }

    func testHTMLTranslationPlanLargeParagraphNeverSplitsInsideInlineCode() {
        let prefix = String(repeating: "a", count: 1_990)
        let html = "<p>\(prefix)<code>important_token_value</code> tail sentence.</p>"
        let plan = HTMLTranslationPlan(html: html)

        XCTAssertEqual(plan.batches.count, 2)
        XCTAssertFalse(plan.batches[0].texts[0].contains("<code"))
        XCTAssertTrue(plan.batches[1].texts[0].contains(#"<code id="0">important_token_value</code>"#))
        XCTAssertTrue(plan.batches[1].hasInlineCode)
    }

    func testHTMLTranslationPlanCapsPreviousParagraphAt400Chars() {
        let longFirst = String(repeating: "w", count: 550)
        let plan = HTMLTranslationPlan(html: "<p>\(longFirst)</p><p>Second paragraph.</p>")
        XCTAssertEqual(plan.batches.count, 2)
        XCTAssertEqual(plan.batches[1].previousParagraph?.count, 400)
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
                #"data: {"choices":[{"delta":{"content":"\"<m id=\\\"0\\\">部落格</m>\"]}"}}]}"#,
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
            html: #"<p>First <img src="https://example.com/a.png" /> <strong>Blog</strong></p>"#,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile])
        )
        XCTAssertEqual(result.content, #"<p>第一段 <img src="https://example.com/a.png" /> <strong>博客</strong></p>"#)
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

    // MARK: - Context, Glossary, DeepL Inline Code & Selective Retranslation

    func testOpenAIPayloadIncludesContextGlossaryAndInlineCodePromptClauses() async throws {
        let capturedPayloads = Locked<[[String: Any]]>([])
        let mock = mockTranslationHTTP { request in
            let body = try requestBody(request)
            capturedPayloads.withValue { $0.append(body) }
            let messages = body["messages"] as? [[String: Any]] ?? []
            let userContent = messages.last?["content"] as? String ?? ""
            if userContent.contains("cookie") {
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":"浏览器发送 <code id=\"0\">Set-Cookie</code> Cookie 头。"}}]}"#
                )
            }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"HTTP 简介"}}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-ctx-12345678",
            model: "gpt-4.1-mini"
        )
        let glossary = TranslationGlossaryDefaults.makePresetEntries()
        let client = LocalTranslationClient(session: mock.session)

        let result = try await client.translateArticle(
            entryId: "e-ctx",
            title: "HTTP Auth Guide",
            html: "<p>Intro to HTTP.</p><p>Browser sends <code>Set-Cookie</code> cookie header.</p>",
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile]),
            maxConcurrency: 1,
            feedId: "f-1",
            category: "Tech",
            glossaryEntries: glossary
        )

        XCTAssertEqual(
            result.content,
            "<p>HTTP 简介</p><p>浏览器发送 <code>Set-Cookie</code> Cookie 头。</p>"
        )

        let requests = capturedPayloads.withValue { $0 }
        // Request 0: title, Request 1: paragraph 1, Request 2: paragraph 2 (with inline code & cookie glossary!)
        XCTAssertEqual(requests.count, 3)

        let p2Messages = requests[2]["messages"] as? [[String: Any]] ?? []
        let p2System = try XCTUnwrap(p2Messages.first?["content"] as? String)
        let p2UserRaw = try XCTUnwrap(p2Messages.last?["content"] as? String)
        let p2User = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(p2UserRaw.utf8)) as? [String: Any])

        XCTAssertTrue(p2System.contains("read-only background"))
        XCTAssertTrue(p2System.contains("glossary"))
        XCTAssertTrue(p2System.contains(#"<code id="N">"#))

        let ctx = try XCTUnwrap(p2User["context"] as? [String: String])
        XCTAssertEqual(ctx["articleTitle"], "HTTP Auth Guide")
        XCTAssertEqual(ctx["previousParagraph"], "Intro to HTTP.")

        let sentGlossary = try XCTUnwrap(p2User["glossary"] as? [[String: String]])
        XCTAssertEqual(sentGlossary.count, 1)
        XCTAssertEqual(sentGlossary[0]["source"], "cookie")
        XCTAssertEqual(sentGlossary[0]["target"], "Cookie")
        XCTAssertNotNil(sentGlossary[0]["when"])
    }

    func testDeepLContextAndInlineCodeXMLEscapingRoundTrip() async throws {
        let captured = Locked<[String: Any]>([:])
        let mock = mockTranslationHTTP { request in
            let body = try requestBody(request)
            captured.withValue { $0 = body }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"translations":[{"text":"如果 1 &lt; 2 &amp; <code id=\"0\">a &lt; b</code> 则继续。"}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultDeepL(
            baseUrl: mock.url.absoluteString,
            apiKey: "dl-inline-key"
        )
        let client = LocalTranslationClient(session: mock.session)

        let result = try await client.translateArticle(
            entryId: "e-dl",
            title: nil,
            html: "<p>Check if 1 &lt; 2 &amp; <code>a &lt; b</code> holds.</p>",
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile]),
            articleTitle: "Math Guide"
        )

        XCTAssertEqual(result.content, "<p>如果 1 &lt; 2 &amp; <code>a &lt; b</code> 则继续。</p>")
        let sent = captured.withValue { $0 }
        XCTAssertEqual(sent["context"] as? String, "Math Guide")
        XCTAssertEqual(sent["tag_handling"] as? String, "xml")
        XCTAssertEqual(sent["ignore_tags"] as? [String], ["code"])
        XCTAssertEqual(
            sent["text"] as? [String],
            [#"Check if 1 &lt; 2 &amp; <code id="0">a &lt; b</code> holds."#]
        )
    }

    func testSelectiveBlockRetranslationUpdatesOnlyMatchingParagraphsAndFallsBackOnMismatch() async throws {
        let sourceHTML = """
        <h2>Overview</h2>
        <p>First paragraph without target.</p>
        <p>The browser stores a <code>session</code> cookie here.</p>
        <p>Final paragraph stays untouched.</p>
        """
        let existingTranslatedHTML = """
        <h2>概述</h2>
        <p>第一段无关内容。</p>
        <p>浏览器在这里存储了一个 <code>session</code> 饼干。</p>
        <p>最后一段保持不变。</p>
        """

        // Direct plan alignment test
        let blockPlan = try XCTUnwrap(HTMLBlockRetranslationPlan(
            sourceHTML: sourceHTML,
            existingTranslatedHTML: existingTranslatedHTML
        ))
        XCTAssertEqual(blockPlan.blocks.count, 4)
        XCTAssertEqual(blockPlan.matchingBlockIndices(matchTerm: "cookie", selectedParagraphText: nil), [2])
        XCTAssertEqual(blockPlan.blocks[2].previousParagraph, "First paragraph without target.")
        // Matching by translated paragraph text also resolves block 2
        XCTAssertEqual(
            blockPlan.matchingBlockIndices(matchTerm: nil, selectedParagraphText: "浏览器在这里存储了一个 session 饼干。"),
            [2]
        )
        // Mismatched block count returns nil
        XCTAssertNil(HTMLBlockRetranslationPlan(sourceHTML: sourceHTML, existingTranslatedHTML: "<p>Only one</p>"))

        // End-to-end retranslateArticleMatches calls HTTP ONLY once (for block 2)!
        let requestCount = Locked(0)
        let mock = mockTranslationHTTP { request in
            requestCount.withValue { $0 += 1 }
            let body = try requestBody(request)
            let messages = body["messages"] as? [[String: Any]] ?? []
            let userRaw = messages.last?["content"] as? String ?? ""
            if userRaw.contains("cookie") {
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":"浏览器在这里存储了一个 <code id=\"0\">session</code> Cookie。"}}]}"#
                )
            }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"全量重译"}}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-retrans-12345678",
            model: "gpt-4.1-mini"
        )
        let client = LocalTranslationClient(session: mock.session)

        let selective = try await client.retranslateArticleMatches(
            entryId: "e-sel",
            title: "Guide",
            html: sourceHTML,
            existingHTML: existingTranslatedHTML,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile]),
            existing: PersistedEntryTranslation(
                entryId: "e-sel", language: .zhCN, title: "指南", content: existingTranslatedHTML, complete: true
            ),
            matchTerm: "cookie",
            glossaryEntries: TranslationGlossaryDefaults.makePresetEntries()
        )
        XCTAssertEqual(selective.mode, .blocks)
        XCTAssertEqual(selective.matchedBatches, 1)
        XCTAssertEqual(requestCount.withValue { $0 }, 1)
        XCTAssertEqual(selective.translation.title, "指南")
        XCTAssertTrue(selective.translation.content?.contains("<p>第一段无关内容。</p>") == true)
        XCTAssertTrue(selective.translation.content?.contains("<p>浏览器在这里存储了一个 <code>session</code> Cookie。</p>") == true)
        XCTAssertTrue(selective.translation.content?.contains("<p>最后一段保持不变。</p>") == true)

        // When no paragraphs match, mode is .none and 0 extra requests are sent.
        let noneResult = try await client.retranslateArticleMatches(
            entryId: "e-sel",
            title: "Guide",
            html: sourceHTML,
            existingHTML: existingTranslatedHTML,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile]),
            matchTerm: "nonexistent-term"
        )
        XCTAssertEqual(noneResult.mode, .none)
        XCTAssertEqual(noneResult.matchedBatches, 0)
        XCTAssertEqual(requestCount.withValue { $0 }, 1)

        // When existingHTML block counts mismatch, falls back cleanly to .full mode.
        let fallback = try await client.retranslateArticleMatches(
            entryId: "e-sel",
            title: nil,
            html: "<p>A</p><p>B</p>",
            existingHTML: "<p>Only one</p>",
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile]),
            matchTerm: "A"
        )
        XCTAssertEqual(fallback.mode, .full)
        XCTAssertEqual(fallback.matchedBatches, 2)
        XCTAssertEqual(fallback.translation.content, "<p>全量重译</p><p>全量重译</p>")
    }

    func testBlockRetranslationPlanSupportsDivLeafBlocksEmptySpacersAndCodeBlocks() throws {
        let sourceHTML = """
        <div class="article-root">
          <div class="spacer"></div>
          <p><img src="https://example.com/banner.jpg" alt="banner" /></p>
          <div class="x-retweet-banner">Alice Retweeted</div>
          <div class="x-tweet-body"><div>Store session cookie safely.</div></div>
          <pre><code>const cookie = "raw";</code></pre>
          <div>Keep TLS enabled.</div>
        </div>
        """
        let existingTranslatedHTML = """
        <div class="article-root">
          <div class="spacer"></div>
          <p><img src="https://example.com/banner.jpg" alt="banner" /></p>
          <div class="x-retweet-banner">Alice 转推了</div>
          <div class="x-tweet-body"><div>安全存储会话饼干。</div></div>
          <pre><code>const cookie = "raw";</code></pre>
          <div>保持 TLS 开启。</div>
        </div>
        """

        let plan = try XCTUnwrap(HTMLBlockRetranslationPlan(
            sourceHTML: sourceHTML,
            existingTranslatedHTML: existingTranslatedHTML
        ))
        XCTAssertEqual(plan.blocks.count, 3)
        XCTAssertEqual(plan.blocks.map(\.tagName), ["div", "div", "div"])
        XCTAssertEqual(plan.blocks.map(\.sourcePlainText), [
            "Alice Retweeted",
            "Store session cookie safely.",
            "Keep TLS enabled.",
        ])
        XCTAssertEqual(plan.matchingBlockIndices(matchTerm: "cookie", selectedParagraphText: nil), [1])
        let spliced = plan.splice([1: "<div>安全存储会话 Cookie。</div>"])
        XCTAssertTrue(spliced.contains("<div>安全存储会话 Cookie。</div>"))
        XCTAssertTrue(spliced.contains(#"<pre><code>const cookie = "raw";</code></pre>"#))
        XCTAssertTrue(spliced.contains("<div>保持 TLS 开启。</div>"))
    }

    func testBrokenInlineCodeTriggersFailoverToBackupProfile() async throws {
        let mock = mockTranslationHTTP { request in
            let path = request.url?.path ?? ""
            if path.hasPrefix("/p1/") {
                // Primary drops the inline <code> marker!
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":"调用 setState 更新状态。"}}]}"#
                )
            }
            // Backup preserves <code id="0"> properly!
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"调用 <code id=\"0\">setState</code> 更新状态。"}}]}"#
            )
        }

        let p1 = LocalTranslationProfile.defaultOpenAI(
            id: "p1", name: "Primary",
            baseUrl: mock.url.appendingPathComponent("p1").absoluteString,
            apiKey: "sk-p1-12345678", model: "m1"
        )
        let p2 = LocalTranslationProfile.defaultOpenAI(
            id: "p2", name: "Backup",
            baseUrl: mock.url.appendingPathComponent("p2").absoluteString,
            apiKey: "sk-p2-12345678", model: "m2"
        )
        let client = LocalTranslationClient(session: mock.session)

        let result = try await client.translateArticle(
            entryId: "e-failover-code",
            title: nil,
            html: "<p>Call <code>setState</code> to update state.</p>",
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [p1, p2])
        )
        XCTAssertEqual(result.content, "<p>调用 <code>setState</code> 更新状态。</p>")
        XCTAssertTrue(result.batchState?.failedBatches.isEmpty == true)

        // When only the broken primary is configured, it must throw invalidResponse rather than dropping <code>.
        do {
            _ = try await client.translateArticle(
                entryId: "e-broken-code",
                title: nil,
                html: "<p>Call <code>setState</code> to update state.</p>",
                target: .content,
                language: .zhCN,
                config: LocalTranslationConfig(profiles: [p1])
            )
            XCTFail("Expected invalidResponse error for dropped inline code")
        } catch let error as LocalTranslationError {
            XCTAssertEqual(error, .invalidResponse("译文缺少或损坏了原文中的行内代码标记"))
        }
    }

    // MARK: - Inline Markup <m id="N">...</m>

    func testHTMLTranslationPlanNestedInlineMarkupReorderingXSSAndForgivingRecovery() throws {
        // 1. Nested <m> + <code> inside <m>
        let nestedHTML = #"<p>Read <a href="https://example.com" data-x="1">the <strong>very <em>important</em> <code>swift test</code></strong> guide</a> now.</p>"#
        let nestedPlan = HTMLTranslationPlan(html: nestedHTML)
        XCTAssertEqual(nestedPlan.batches.count, 1)
        XCTAssertTrue(nestedPlan.batches[0].hasInlineCode)
        XCTAssertTrue(nestedPlan.batches[0].hasInlineMarkup)
        XCTAssertEqual(nestedPlan.batches[0].texts, [
            #"Read <m id="0">the <m id="1">very <m id="2">important</m> <code id="0">swift test</code></m> guide</m> now."#,
        ])
        XCTAssertEqual(nestedPlan.batches[0].plainText, "Read the very important swift test guide now.")

        let rebuiltNested = try nestedPlan.rebuild([
            #"现在阅读<m id="0"><m id="1">非常<m id="2">重要的</m> <code id="0">swift test</code></m>指南</m>。"#,
        ])
        XCTAssertEqual(
            rebuiltNested,
            #"<p>现在阅读<a href="https://example.com" data-x="1"><strong>非常<em>重要的</em> <code>swift test</code></strong>指南</a>。</p>"#
        )

        // Dropping <code> inside <m> still strictly throws!
        XCTAssertThrowsError(try nestedPlan.rebuild([
            #"现在阅读<m id="0"><m id="1">非常<m id="2">重要的</m> swift test</m>指南</m>。"#,
        ])) { error in
            XCTAssertEqual(error as? LocalTranslationError, .invalidResponse("译文缺少或损坏了原文中的行内代码标记"))
        }

        // 2. Clause reordering (<m id="1"> before <m id="0">)
        let reorderPlan = HTMLTranslationPlan(html: #"<p><a href="/first">First</a> before <em>second</em>.</p>"#)
        let reordered = try reorderPlan.rebuild([
            #"<m id="1">第二</m>在<m id="0">第一</m>之前。"#,
        ])
        XCTAssertEqual(reordered, #"<p><em>第二</em>在<a href="/first">第一</a>之前。</p>"#)

        // 3. XSS defense: model attributes & injected raw tags are ignored/escaped!
        let xssPlan = HTMLTranslationPlan(html: #"<p>Click <a href="https://safe.example">here</a>.</p>"#)
        let xssSafe = try xssPlan.rebuild([
            #"<script>alert(1)</script><m id="0" onclick="evil()">这里<img src=x onerror=alert(1)></m>"#,
        ])
        XCTAssertEqual(
            xssSafe,
            #"<p>&lt;script&gt;alert(1)&lt;/script&gt;<a href="https://safe.example">这里&lt;img src=x onerror=alert(1)&gt;</a></p>"#
        )

        // 4. Forgiving recovery: dropped, duplicated-on-stack, nested unknown id, stray <m> on plain unit, stray </m>, and unclosed <m>
        XCTAssertEqual(try xssPlan.rebuild(["点击这里。"]), "<p>点击这里。</p>")
        XCTAssertEqual(
            try xssPlan.rebuild([#"<m id="0">a <m id="0">b</m> c</m>"#]),
            #"<p><a href="https://safe.example">a b c</a></p>"#
        )
        XCTAssertEqual(
            try xssPlan.rebuild([#"<m id="0">x <m id="9">bad</m> rest</m>"#]),
            #"<p><a href="https://safe.example">x bad rest</a></p>"#
        )
        XCTAssertEqual(
            try xssPlan.rebuild([#"<m id="9">out</m> <m>bad</m></m> <m id="0">unclosed"#]),
            #"<p>out bad <a href="https://safe.example">unclosed</a></p>"#
        )
        XCTAssertEqual(
            try reorderPlan.rebuild([#"<m id="0">outer <m id="1">inner</m>"#]),
            #"<p><a href="/first">outer <em>inner</em></a></p>"#
        )
        let plainPlan = HTMLTranslationPlan(html: "<p>Plain text.</p>")
        XCTAssertEqual(try plainPlan.rebuild([#"纯文本 <m id="0">加粗</m>。"#]), "<p>纯文本 加粗。</p>")
    }

    func testHTMLTranslationPlanInlineMarkupLimitsCollisionsChunkReindexingAndRawFallback() throws {
        // Huge <em> (> 1,500 UTF-16) is NOT folded and splits normally across <= 2,000-char chunks.
        let hugeText = String(repeating: "a", count: 2_200)
        let hugePlan = HTMLTranslationPlan(html: "<p><em>\(hugeText)</em></p>")
        XCTAssertEqual(hugePlan.batches.count, 2)
        XCTAssertFalse(hugePlan.batches[0].hasInlineMarkup)
        XCTAssertFalse(hugePlan.batches[0].texts[0].contains("<m"))

        // Collision guard: prose containing literal <m> prevents folding in that run.
        let collisionPlan = HTMLTranslationPlan(html: "<p>Literal &lt;m&gt; and <em>emph</em>.</p>")
        XCTAssertFalse(collisionPlan.batches[0].hasInlineMarkup)
        XCTAssertEqual(collisionPlan.batches[0].texts, ["Literal <m> and", "emph"])

        // Code-only inside inline markup produces ZERO units.
        let codeOnlyMarkupPlan = HTMLTranslationPlan(html: #"<p><a href="/x"><code>only-code</code></a></p>"#)
        XCTAssertTrue(codeOnlyMarkupPlan.batches.isEmpty)

        // Large paragraph splitting protects <m> and re-indexes both <m> and <code> per chunk,
        // while rawFallback preserves exact original openHTML / entities / code / closeHTML.
        let prefix = String(repeating: "w", count: 1_900) + " " + String(repeating: "x", count: 60)
        let splitHTML = #"<p><a href="/head">our &rsquo;head&rsquo; <code>a &lt; b</code></a> \#(prefix) <a href="/tail">tail <code>c</code></a></p>"#
        let splitPlan = HTMLTranslationPlan(html: splitHTML)
        XCTAssertEqual(splitPlan.batches.count, 2)
        XCTAssertTrue(splitPlan.batches[1].texts[0].contains(#"<m id="0">tail <code id="0">c</code></m>"#))
        XCTAssertTrue(splitPlan.batches[1].hasInlineMarkup)
        XCTAssertTrue(splitPlan.batches[1].hasInlineCode)

        // Partial rebuild translating only chunk 1 preserves chunk 0 rawFallback verbatim (including &rsquo; and &lt;).
        let partialRebuilt = try splitPlan.tryRebuildPartial([
            1: #"尾部 <m id="0">链接 <code id="0">c</code></m>"#,
        ])
        XCTAssertTrue(partialRebuilt.contains(#"<a href="/head">our &rsquo;head&rsquo; <code>a &lt; b</code></a>"#))
        XCTAssertTrue(partialRebuilt.contains(#"尾部 <a href="/tail">链接 <code>c</code></a>"#))
    }

    func testDeepLInlineMarkupAndCodeXMLEscapingAndZhCNConversion() async throws {
        let capturedPayloads = Locked<[[String: Any]]>([])
        let mock = mockTranslationHTTP { request in
            let body = try requestBody(request)
            capturedPayloads.withValue { $0.append(body) }
            let texts = body["text"] as? [String] ?? []
            if texts.first?.contains("<code") == true {
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"translations":[{"text":"使用 <m id=\"0\">&quot;部落格&quot; &amp; <code id=\"0\">a &lt; b</code></m>！"}]}"#
                )
            }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"translations":[{"text":"請看 <m id=\"0\">指南</m>"}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultDeepL(
            baseUrl: mock.url.absoluteString,
            apiKey: "dl-markup-key"
        )
        let client = LocalTranslationClient(session: mock.session)

        let result = try await client.translateArticle(
            entryId: "e-dl-markup",
            title: nil,
            html: #"<p>Use <em>"Blog" &amp; <code>a &lt; b</code></em>!</p><p>See <a href="/g">Guide</a></p>"#,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile]),
            maxConcurrency: 1
        )

        XCTAssertEqual(
            result.content,
            #"<p>使用 <em>"博客" &amp; <code>a &lt; b</code></em>！</p><p>请看 <a href="/g">指南</a></p>"#
        )

        let payloads = capturedPayloads.withValue { $0 }
        XCTAssertEqual(payloads.count, 2)
        XCTAssertEqual(payloads[0]["tag_handling"] as? String, "xml")
        XCTAssertEqual(payloads[0]["ignore_tags"] as? [String], ["code"])
        XCTAssertEqual(
            payloads[0]["text"] as? [String],
            [#"Use <m id="0">&quot;Blog&quot; &amp; <code id="0">a &lt; b</code></m>!"#]
        )

        // Paragraph 2 has only <m> without <code>: tag_handling=xml, NO ignore_tags.
        XCTAssertEqual(payloads[1]["tag_handling"] as? String, "xml")
        XCTAssertNil(payloads[1]["ignore_tags"])
    }

    func testMultiParagraphSegmentCoalescingAndPartialSalvage() async throws {
        let recordedPayloads = Locked<[[String: Any]]>([])
        let mock = mockTranslationHTTP { request in
            let body = try requestBody(request)
            recordedPayloads.withValue { $0.append(body) }
            let messages = body["messages"] as? [[String: Any]] ?? []
            let userRaw = messages.last?["content"] as? String ?? ""
            let userObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(userRaw.utf8)) as? [String: Any])

            if userObj["segments"] is String {
                var outLines: [String] = []
                for idx in 0..<8 {
                    let marker = idx == 0 ? #" <m id="0">部落格</m>"# : ""
                    outLines.append("<seg id=\"\(idx)\">\n已译第 \(idx + 3) 段\(marker)\n</seg>")
                }
                let reply = "<think>planning {segments}</think>\n```xml\n" + outLines.joined(separator: "\n") + "\n```"
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":\#(try jsonStringLiteral(reply))}}]}"#
                )
            }

            let singleText = userObj["text"] as? String ?? ""
            if singleText == "Article Title" {
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":"文章标题"}}]}"#
                )
            }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"首屏：\#(singleText)"}}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-seg-12345678",
            model: "gpt-4.1-mini"
        )
        let client = LocalTranslationClient(session: mock.session)

        // 10 paragraphs (> 3) + title: title + first 2 body paragraphs go individually; paragraphs 3..10 coalesce into 1 group!
        let html = (1...10).map { idx in
            idx == 3 ? #"<p>Paragraph 3 <a href="/b">Blog</a></p>"# : "<p>Paragraph \(idx)</p>"
        }.joined()

        let result = try await client.translateArticle(
            entryId: "e-coalesce",
            title: "Article Title",
            html: html,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile]),
            maxConcurrency: 1
        )

        XCTAssertEqual(result.title, "文章标题")
        XCTAssertEqual(result.batchState?.totalBatches, 11)
        XCTAssertEqual(result.batchState?.completedBatches, 11)
        XCTAssertTrue(result.batchState?.failedBatches.isEmpty == true)
        XCTAssertTrue(result.content?.contains(#"<p>已译第 3 段 <a href="/b">博客</a></p>"#) == true)
        XCTAssertTrue(result.content?.contains("<p>已译第 10 段</p>") == true)

        // 1 (title) + 2 (first-screen) + 1 (coalesced 8-segment group) = 4 HTTP calls!
        let sent = recordedPayloads.withValue { $0 }
        XCTAssertEqual(sent.count, 4)
        let coalescedMsg = (sent[3]["messages"] as? [[String: Any]])?.last?["content"] as? String ?? ""
        XCTAssertTrue(coalescedMsg.contains(#""segments""#))

        // Partial segment salvage test: 6 paragraphs -> paragraphs 3..6 coalesce (4 segs);
        // model omits seg id=2 -> client salvages segs 0,1,3 and sends ONLY 1 fallback request for paragraph 5!
        let salvageRequests = Locked<[String]>([])
        let salvageMock = mockTranslationHTTP { request in
            let body = try requestBody(request)
            let messages = body["messages"] as? [[String: Any]] ?? []
            let userRaw = messages.last?["content"] as? String ?? ""
            let userObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(userRaw.utf8)) as? [String: Any])
            if let segments = userObj["segments"] as? String {
                salvageRequests.withValue { $0.append("segments:\(segments.count)") }
                let partialReply = "<seg id=\"0\">段三</seg>\n<seg id=\"1\">段四</seg>\n<seg id=\"3\">段六</seg>"
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":\#(try jsonStringLiteral(partialReply))}}]}"#
                )
            }
            let text = userObj["text"] as? String ?? ""
            salvageRequests.withValue { $0.append("single:\(text)") }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"单段：\#(text)"}}]}"#
            )
        }

        let salvageProfile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: salvageMock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-salvage-12345678",
            model: "gpt-4.1-mini"
        )
        let salvageClient = LocalTranslationClient(session: salvageMock.session)
        let sixParaHTML = (1...6).map { "<p>P\($0)</p>" }.joined()
        let salvaged = try await salvageClient.translateArticle(
            entryId: "e-salvage",
            title: nil,
            html: sixParaHTML,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [salvageProfile]),
            maxConcurrency: 1
        )

        XCTAssertEqual(salvaged.batchState?.totalBatches, 6)
        XCTAssertEqual(salvaged.batchState?.completedBatches, 6)
        XCTAssertTrue(salvaged.batchState?.failedBatches.isEmpty == true)
        XCTAssertEqual(
            salvaged.content,
            "<p>单段：P1</p><p>单段：P2</p><p>段三</p><p>段四</p><p>单段：P5</p><p>段六</p>"
        )
        XCTAssertEqual(salvageRequests.withValue { $0.count }, 4)
        XCTAssertEqual(salvageRequests.withValue { $0.last }, "single:P5")

        // HTTP 500 on coalesced group must NOT multiply into per-paragraph requests.
        let errorHits = Locked(0)
        let errorMock = mockTranslationHTTP { _ in
            let n = errorHits.withValue { val -> Int in
                val += 1
                return val
            }
            if n == 3 {
                return .init(status: 500, contentType: "application/json", body: #"{"error":{"message":"Server down"}}"#)
            }
            return .init(status: 200, contentType: "application/json", body: #"{"choices":[{"finish_reason":"stop","message":{"content":"好"}}]}"#)
        }
        let errorProfile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: errorMock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-err-12345678",
            model: "gpt-4.1-mini"
        )
        let errorResult = try await LocalTranslationClient(session: errorMock.session).translateArticle(
            entryId: "e-err-coalesce",
            title: nil,
            html: sixParaHTML,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [errorProfile]),
            maxConcurrency: 1
        )
        XCTAssertEqual(errorHits.withValue { $0 }, 3)
        XCTAssertEqual(errorResult.batchState?.completedBatches, 2)
        XCTAssertEqual(errorResult.batchState?.failedBatches.count, 4)

        // CRLF inside <seg>, unclosed <seg id="0"> before <seg id="1">, refusal/incomplete non-fanout, and multi-profile salvage retention:
        // 1) CRLF wrapping + unclosed <seg id="0"> must NOT corrupt characters or merge seg 1 into seg 0!
        let crlfRequests = Locked<[String]>([])
        let crlfMock = mockTranslationHTTP { request in
            let body = try requestBody(request)
            let messages = body["messages"] as? [[String: Any]] ?? []
            let userRaw = messages.last?["content"] as? String ?? ""
            let userObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(userRaw.utf8)) as? [String: Any])
            if userObj["segments"] is String {
                crlfRequests.withValue { $0.append("segments") }
                // seg 0 is missing </seg>, seg 1..3 have \r\n wrapping (including 1-char "译")
                let brokenSeg0 = "<seg id=\"0\">漏了闭合\r\n<seg id=\"1\">\r\n译\r\n</seg>\r\n<seg id=\"2\">\r\n段五完整\r\n</seg>\r\n<seg id=\"3\">\r\n\r\n</seg>"
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":\#(try jsonStringLiteral(brokenSeg0))}}]}"#
                )
            }
            let text = userObj["text"] as? String ?? ""
            crlfRequests.withValue { $0.append("single:\(text)") }
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"补：\#(text)"}}]}"#
            )
        }
        let crlfProfile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: crlfMock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-crlf-12345678",
            model: "gpt-4.1-mini"
        )
        let crlfRes = try await LocalTranslationClient(session: crlfMock.session).translateArticle(
            entryId: "e-crlf",
            title: nil,
            html: sixParaHTML,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [crlfProfile]),
            maxConcurrency: 1
        )
        XCTAssertEqual(
            crlfRes.content,
            "<p>补：P1</p><p>补：P2</p><p>补：P3</p><p>译</p><p>段五完整</p><p>补：P6</p>"
        )
        XCTAssertEqual(crlfRequests.withValue { $0 }, ["single:P1", "single:P2", "segments", "single:P3", "single:P6"])

        // 2) HTTP 200 refusal / finish_reason:"length" on coalesced group must NOT fan out into per-paragraph retries!
        for nonRetryBody in [
            #"{"choices":[{"finish_reason":"content_filter","message":{"content":"partial"}}]}"#,
            #"{"choices":[{"finish_reason":"length","message":{"content":"<seg id=\"0\">半截"}}]}"#,
        ] {
            let hits = Locked(0)
            let refusalMock = mockTranslationHTTP { _ in
                let n = hits.withValue { val -> Int in
                    val += 1
                    return val
                }
                if n == 3 {
                    return .init(status: 200, contentType: "application/json", body: nonRetryBody)
                }
                return .init(status: 200, contentType: "application/json", body: #"{"choices":[{"finish_reason":"stop","message":{"content":"首"}}]}"#)
            }
            let refusalProfile = LocalTranslationProfile.defaultOpenAI(
                baseUrl: refusalMock.url.appendingPathComponent("v1").absoluteString,
                apiKey: "sk-noretry-12345678",
                model: "gpt-4.1-mini"
            )
            let refusalRes = try await LocalTranslationClient(session: refusalMock.session).translateArticle(
                entryId: "e-noretry",
                title: nil,
                html: sixParaHTML,
                target: .content,
                language: .zhCN,
                config: LocalTranslationConfig(profiles: [refusalProfile]),
                maxConcurrency: 1
            )
            XCTAssertEqual(hits.withValue { $0 }, 3)
            XCTAssertEqual(refusalRes.batchState?.completedBatches, 2)
            XCTAssertEqual(refusalRes.batchState?.failedBatches.count, 4)
        }

        // 3) Profile A returns 3/4 valid segments, then backup Profile B fails with HTTP 500 -> keeps A's 3 valid segments without fanning out!
        let dualHits = Locked<[String]>([])
        let dualMock = mockTranslationHTTP { request in
            let path = request.url?.path ?? ""
            dualHits.withValue { $0.append(path) }
            if path.hasPrefix("/pA/") {
                let body = try requestBody(request)
                let messages = body["messages"] as? [[String: Any]] ?? []
                let userRaw = messages.last?["content"] as? String ?? ""
                if userRaw.contains(#""segments""#) {
                    let partial = "<seg id=\"0\">A三</seg>\n<seg id=\"1\">A四</seg>\n<seg id=\"2\">A五</seg>"
                    return .init(
                        status: 200,
                        contentType: "application/json",
                        body: #"{"choices":[{"finish_reason":"stop","message":{"content":\#(try jsonStringLiteral(partial))}}]}"#
                    )
                }
                return .init(status: 200, contentType: "application/json", body: #"{"choices":[{"finish_reason":"stop","message":{"content":"A首"}}]}"#)
            }
            return .init(status: 500, contentType: "application/json", body: #"{"error":{"message":"Backup 500"}}"#)
        }
        let profA = LocalTranslationProfile.defaultOpenAI(
            id: "a", name: "A", baseUrl: dualMock.url.appendingPathComponent("pA").absoluteString,
            apiKey: "sk-a-12345678", model: "m1"
        )
        let profB = LocalTranslationProfile.defaultOpenAI(
            id: "b", name: "B", baseUrl: dualMock.url.appendingPathComponent("pB").absoluteString,
            apiKey: "sk-b-12345678", model: "m2"
        )
        let dualRes = try await LocalTranslationClient(session: dualMock.session).translateArticle(
            entryId: "e-dual-salvage",
            title: nil,
            html: sixParaHTML,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profA, profB]),
            maxConcurrency: 1
        )
        XCTAssertEqual(dualRes.content, "<p>A首</p><p>A首</p><p>A三</p><p>A四</p><p>A五</p><p>P6</p>")
        XCTAssertEqual(dualRes.batchState?.completedBatches, 5)
        XCTAssertEqual(dualRes.batchState?.failedBatches.count, 1)
        XCTAssertEqual(dualHits.withValue { $0 }.count, 4)
    }

    func testThinkBlockStrippingAndStringAwareJSONExtraction() async throws {
        let mock = mockTranslationHTTP { request in
            let body = try requestBody(request)
            let messages = body["messages"] as? [[String: Any]] ?? []
            let userRaw = messages.last?["content"] as? String ?? ""
            if userRaw.contains("only-cot") {
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":"<think>internal reasoning only</think>"}}]}"#
                )
            }
            if userRaw.contains("mid-prose") {
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":"DeepSeek 使用 <think>推理过程</think> 标签。"}}]}"#
                )
            }
            if userRaw.contains(#""texts""#) {
                let rawContent = #"<think>Considering {"draft": "a } b"}</think> Here's the result: {"translations": ["甲 } 乙", "丙"]} (note {ignored})"#
                return .init(
                    status: 200,
                    contentType: "application/json",
                    body: #"{"choices":[{"finish_reason":"stop","message":{"content":\#(try jsonStringLiteral(rawContent))}}]}"#
                )
            }
            let singleReply = "<think>{\"thought\": 1}\nInternal reasoning</think>\n\n最终译文"
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":\#(try jsonStringLiteral(singleReply))}}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-think-12345678",
            model: "reasoner"
        )
        let client = LocalTranslationClient(session: mock.session)

        let selection = try await client.translateSelection(
            text: "Final translation",
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile])
        )
        XCTAssertEqual(selection, "最终译文")

        let midProse = try await client.translateSelection(
            text: "mid-prose explanation",
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile])
        )
        XCTAssertEqual(midProse, "DeepSeek 使用 <think>推理过程</think> 标签。")

        do {
            _ = try await client.translateSelection(
                text: "only-cot",
                language: .zhCN,
                config: LocalTranslationConfig(profiles: [profile])
            )
            XCTFail("Expected empty output error when model only emitted <think>")
        } catch let error as LocalTranslationError {
            XCTAssertEqual(error, .invalidResponse("在线 AI 返回了空译文。"))
        }

        let multi = try await client.translateArticle(
            entryId: "e-think-json",
            title: nil,
            html: #"<p>A <img src="x" /> B</p>"#,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile])
        )
        XCTAssertEqual(multi.content, #"<p>甲 } 乙 <img src="x" /> 丙</p>"#)
    }

    func testTraditionalToSimplifiedConvertsInsideMarkupWhileProtectingCode() async throws {
        let mock = mockTranslationHTTP { _ in
            return .init(
                status: 200,
                contentType: "application/json",
                body: #"{"choices":[{"finish_reason":"stop","message":{"content":"閱讀 <m id=\"0\">繁體部落格</m> 與 <code id=\"0\">部落格</code>。"}}]}"#
            )
        }

        let profile = LocalTranslationProfile.defaultOpenAI(
            baseUrl: mock.url.appendingPathComponent("v1").absoluteString,
            apiKey: "sk-tc-12345678",
            model: "gpt-4.1-mini"
        )
        let result = try await LocalTranslationClient(session: mock.session).translateArticle(
            entryId: "e-tc",
            title: nil,
            html: #"<p>Read <a href="/blog">Traditional Blog</a> and <code>部落格</code>.</p>"#,
            target: .content,
            language: .zhCN,
            config: LocalTranslationConfig(profiles: [profile])
        )
        XCTAssertEqual(result.content, #"<p>阅读 <a href="/blog">繁体博客</a> 与 <code>部落格</code>。</p>"#)
    }
}

private func jsonStringLiteral(_ value: String) throws -> String {
    let data = try JSONEncoder().encode(value)
    return String(decoding: data, as: UTF8.self)
}

// MARK: - Translation Mock URLProtocol

private struct MockTranslationResponse: Sendable {
    let status: Int
    let contentType: String
    let body: String
    var streamError: URLError.Code? = nil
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
                if let error = reply.streamError {
                    protoClient?.urlProtocol(self, didFailWithError: URLError(error))
                } else {
                    protoClient?.urlProtocolDidFinishLoading(self)
                }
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

private func modelInput(_ request: URLRequest) throws -> String {
    let messages = try XCTUnwrap(requestBody(request)["messages"] as? [[String: Any]])
    let raw = try XCTUnwrap(messages.last?["content"] as? String)
    let input = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
    return try XCTUnwrap((input["text"] ?? input["segments"]) as? String)
}

private func modelReply(_ text: String) throws -> MockTranslationResponse {
    .init(status: 200, contentType: "application/json",
          body: #"{"choices":[{"finish_reason":"stop","message":{"content":\#(try jsonStringLiteral(text))}}]}"#)
}

private func modelProfile(_ url: URL, _ model: String = "model-one") -> LocalTranslationProfile {
    .defaultOpenAI(baseUrl: url.appendingPathComponent("v1").absoluteString, apiKey: "sk-test-12345678", model: model)
}

extension LocalTranslationTests {
    func testResumeOutOfOrderWithDifferentModelAndChangedSource() async throws {
        let calls = Locked<[String]>([])
        let saved = Locked<[LocalTranslationBatch]>([])
        let failures = Locked<[LocalTranslationError]>([])
        let gate = DispatchSemaphore(value: 0)
        let mock = mockTranslationHTTP { request in
            let input = try modelInput(request)
            let first = calls.withValue { list in
                let first = !list.contains(input)
                list.append(input)
                return first
            }
            if first && input == "One" {
                XCTAssertEqual(gate.wait(timeout: .now() + 5), .success)
                throw URLError(.networkConnectionLost)
            }
            return try modelReply("译" + input)
        }
        let client = LocalTranslationClient(session: mock.session)
        let html = "<p>One</p><p>Two</p><p>Three</p>"
        let save: @Sendable ([LocalTranslationBatch]) async -> Void = { batches in
            saved.withValue { $0 += batches }
            if batches.first?.values == ["译Three"] { gate.signal() }
        }
        let partial = try await client.translateArticle(
            entryId: "e", title: "A &amp; B", html: html, target: .content, language: .zhCN,
            config: .init(profiles: [modelProfile(mock.url)]), maxConcurrency: 4,
            onBatchesCompleted: save, onBatchFailed: { error in
                if let failure = error as? LocalTranslationError { failures.withValue { $0.append(failure) } }
            }, onProgress: { progress in
                XCTAssertEqual(progress.batchState?.completedBatches, saved.withValue { $0.count })
            })
        XCTAssertEqual(partial.batchState?.completedBatches, 3)
        XCTAssertEqual(calls.withValue { $0.sorted() }, ["A & B", "One", "Three", "Two"])
        guard case .connectionInterrupted = failures.withValue({ $0.first }) else { return XCTFail("Missing loss") }
        let snapshot = await client.restoredArticle(entryId: "e", title: "A &amp; B", html: html, target: .content,
            language: .zhCN, existing: nil, saved: saved.withValue { $0 })
        XCTAssertEqual(snapshot.title, "译A & B")
        XCTAssertEqual(snapshot.content, "<p>One</p><p>译Two</p><p>译Three</p>")
        XCTAssertEqual(snapshot.completedBatches, 3)
        XCTAssertEqual(snapshot.totalBatches, 4)
        XCTAssertFalse(snapshot.complete)
        XCTAssertEqual(calls.withValue { $0.count }, 4)
        let config = LocalTranslationConfig(profiles: [modelProfile(mock.url, "model-two")])
        let counts = Locked<[Int]>([])
        let resumed = try await client.translateArticle(
            entryId: "e", title: "A &amp; B", html: html, target: .content, language: .zhCN, config: config,
            existing: snapshot, saved: saved.withValue { $0 }, onBatchesCompleted: save,
            onProgress: { progress in counts.withValue { $0.append(progress.batchState!.completedBatches) } })
        XCTAssertEqual(counts.withValue { $0 }, [3, 4])
        XCTAssertEqual(resumed.content, "<p>译One</p><p>译Two</p><p>译Three</p>")
        _ = try await client.translateArticle(
            entryId: "e", title: "A &amp; B", html: html.replacingOccurrences(of: "Two", with: "Changed"),
            target: .content, language: .zhCN, config: config, saved: saved.withValue { $0 })
        XCTAssertEqual(calls.withValue { Array($0.dropFirst(4)) }, ["One", "Changed"])
        let hashes = await client.matchingBatchHashes(title: "A &amp; B", html: html, existingHTML: resumed.content,
                                                       matchTerm: "Two", selectedParagraphText: "译Three")
        XCTAssertEqual(hashes.body, Set(saved.withValue { $0.filter { ["译Two","译Three"].contains($0.values[0]) }.map(\.sourceHash) }))
        _ = try await client.translateArticle(entryId: "e", title: "A &amp; B", html: html, target: .content,
            language: .zhCN, config: config, force: true, saved: saved.withValue { $0 })
        XCTAssertEqual(calls.withValue { $0.dropFirst(6).sorted() }, ["A & B", "One", "Three", "Two"])
    }

    func testRejectDamagedInlineAndWrongCountCheckpoints() async throws {
        let calls = Locked<[String]>([])
        let mock = mockTranslationHTTP { request in
            let text = try modelInput(request)
            calls.withValue { $0.append(text) }
            return try modelReply("译" + text)
        }
        let text = #"Run <code id="0">git</code>"#
        let markup = #"A <m id="0">link</m>"#
        let saved = [
            LocalTranslationBatch(target: "content", sourceHash: LocalTranslationBatch.hash([markup]), values: ["缺少链接"]),
            LocalTranslationBatch(target: "content", sourceHash: LocalTranslationBatch.hash([text]), values: ["丢失代码"]),
            LocalTranslationBatch(target: "content", sourceHash: LocalTranslationBatch.hash(["Next"]), values: ["a", "b"])
        ]
        _ = try await LocalTranslationClient(session: mock.session).translateArticle(
            entryId: "e", title: nil, html: "<p>Run <code>git</code></p><p>Next</p><p>A <em>link</em></p>", target: .content,
            language: .zhCN, config: .init(profiles: [modelProfile(mock.url)]), saved: saved)
        XCTAssertEqual(calls.withValue { $0.sorted() }, [markup, "Next", text])
    }

    func testCancelledSegmentRepairPreservesEarlierAndLaterSalvage() async throws {
        let calls = Locked<[String]>([])
        let saved = Locked<[LocalTranslationBatch]>([])
        let repairing = expectation(description: "Second single repair started")
        let release = DispatchSemaphore(value: 0)
        let mock = mockTranslationHTTP { request in
            let input = try modelInput(request)
            let first = calls.withValue { list in
                let first = !list.contains(input)
                list.append(input)
                return first
            }
            if input.hasPrefix("<seg") { return try modelReply(#"<seg id="0">三</seg><seg id="3">六</seg>"#) }
            if input == "P5" && first {
                repairing.fulfill()
                _ = release.wait(timeout: .now() + 5)
                throw URLError(.cancelled)
            }
            return try modelReply("译" + input)
        }
        let client = LocalTranslationClient(session: mock.session)
        let html = (1...6).map { "<p>P\($0)</p>" }.joined()
        let config = LocalTranslationConfig(profiles: [modelProfile(mock.url)])
        let task = Task {
            try await client.translateArticle(entryId: "e", title: nil, html: html, target: .content,
                language: .zhCN, config: config, maxConcurrency: 1,
                onBatchesCompleted: { batches in saved.withValue { $0 += batches } })
        }
        await fulfillment(of: [repairing], timeout: 5)
        task.cancel()
        release.signal()
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {}
        XCTAssertEqual(saved.withValue { $0.count }, 5)
        let result = try await client.translateArticle(entryId: "e", title: nil, html: html, target: .content,
            language: .zhCN, config: config, saved: saved.withValue { $0 })
        XCTAssertEqual(calls.withValue { $0 }, ["P1", "P2", (3...6).map { "<seg id=\"\($0-3)\">P\($0)</seg>" }.joined(separator: "\n"), "P4", "P5", "P5"])
        XCTAssertEqual(result.content, "<p>译P1</p><p>译P2</p><p>三</p><p>译P4</p><p>译P5</p><p>六</p>")
    }

    func testTransportFailuresAndZeroSuccessCallback() async throws {
        for code: URLError.Code in [.networkConnectionLost, .notConnectedToInternet, .timedOut, .cannotFindHost, .cancelled] {
            let mock = mockTranslationHTTP { _ in throw URLError(code) }
            for profile in [modelProfile(mock.url), .defaultDeepL(baseUrl: mock.url.absoluteString, apiKey: "key")] {
                let errors = Locked<[LocalTranslationError]>([])
                do {
                    _ = try await LocalTranslationClient(session: mock.session).translateArticle(
                        entryId: "e", title: nil, html: "<p>Test</p>", target: .content, language: .zhCN,
                        config: .init(profiles: [profile]), onBatchFailed: { error in
                            if let failure = error as? LocalTranslationError { errors.withValue { $0.append(failure) } }
                        })
                    XCTFail("Expected failure")
                } catch is CancellationError {
                    XCTAssertEqual(code, .cancelled)
                } catch let error as LocalTranslationError {
                    XCTAssertEqual(errors.withValue { $0 }, [error])
                    switch (code, error) {
                    case (.networkConnectionLost, .connectionInterrupted), (.notConnectedToInternet, .connectionInterrupted),
                         (.timedOut, .requestTimedOut), (.cannotFindHost, .networkError): break
                    default: XCTFail("Unexpected \(error) for \(code)")
                    }
                }
            }
        }
        for type in ["text/event-stream", "application/json"] {
            let mock = mockTranslationHTTP { _ in
                .init(status: 200, contentType: type, body: "data: {\"choices\":[", streamError: .networkConnectionLost)
            }
            do {
                _ = try await LocalTranslationClient(session: mock.session).translateSelection(
                    text: "Test", language: .zhCN, config: .init(profiles: [modelProfile(mock.url)]))
                XCTFail("Expected interrupted stream")
            } catch LocalTranslationError.connectionInterrupted {}
        }
    }

    func testMixedRoutesAndHTTPFailures() async throws {
        let lost = mockTranslationHTTP { _ in throw URLError(.networkConnectionLost) }
        let timeout = mockTranslationHTTP { _ in throw URLError(.timedOut) }
        let unauthorized = mockTranslationHTTP { _ in .init(status: 401, contentType: "application/json", body: "{}") }
        let offline = mockTranslationHTTP { _ in throw URLError(.notConnectedToInternet) }
        for (index, urls) in [[unauthorized.url], [lost.url, timeout.url], [lost.url, unauthorized.url], [lost.url, offline.url]].enumerated() {
            do {
                _ = try await LocalTranslationClient(session: lost.session).translateSelection(
                    text: "Test", language: .zhCN, config: .init(profiles: urls.map { modelProfile($0) }))
                XCTFail("Expected failure")
            } catch let error as LocalTranslationError {
                switch (index, error) {
                case (0, .httpError(401, _)), (1, .requestTimedOut), (2, .networkError), (3, .connectionInterrupted): break
                default: XCTFail("Unexpected \(error) for \(index)")
                }
            }
        }
    }

    func testOnlyMissingParagraphsCoalesceAndSelectiveFullCheckpoints() async throws {
        let calls = Locked<[String]>([])
        let checkpoints = Locked<[LocalTranslationBatch]>([])
        let mock = mockTranslationHTTP { request in
            let input = try modelInput(request)
            calls.withValue { $0.append(input) }
            return try modelReply(input)
        }
        let client = LocalTranslationClient(session: mock.session)
        let config = LocalTranslationConfig(profiles: [modelProfile(mock.url)])
        let html = (1...7).map { "<p>P\($0)</p>" }.joined()
        let result = try await client.retranslateArticleMatches(
            entryId: "e", title: nil, html: html, existingHTML: nil, target: .content,
            language: .zhCN, config: config, matchTerm: "P2", maxConcurrency: 1,
            onBatchesCompleted: { batches in checkpoints.withValue { $0 += batches } })
        XCTAssertEqual(result.mode, .full)
        XCTAssertEqual(checkpoints.withValue { $0.count }, 7)
        let saved = checkpoints.withValue { $0.filter { ["P1", "P4", "P6"].contains($0.values[0]) } }
        calls.withValue { $0.removeAll() }
        let existing = PersistedEntryTranslation(entryId: "e", language: .zhCN, title: "旧标题", complete: true)
        let snapshot = await client.restoredArticle(entryId: "e", title: "Original", html: html, target: .content,
                                                     language: .zhCN, existing: existing, saved: saved)
        XCTAssertEqual(snapshot.title, "旧标题")
        XCTAssertEqual(snapshot.completedBatches, 3)
        let resumed = try await client.translateArticle(entryId: "e", title: "Original", html: html, target: .content,
            language: .zhCN, config: config, existing: existing, maxConcurrency: 1, saved: saved)
        XCTAssertEqual(resumed.batchState?.completedBatches, 7)
        XCTAssertEqual(calls.withValue { $0 }, ["P2", "P3", "<seg id=\"0\">P5</seg>\n<seg id=\"1\">P7</seg>"])
        calls.withValue { $0.removeAll() }
        let blocks = try await client.retranslateArticleMatches(
            entryId: "e", title: nil, html: html, existingHTML: html, target: .content, language: .zhCN,
            config: config, matchTerm: "P2", onBatchesCompleted: { _ in XCTFail("Blocks must not checkpoint") })
        XCTAssertEqual(blocks.mode, .blocks)
        XCTAssertEqual(calls.withValue { $0 }, ["P2"])
    }

    func testResumeAfterSelectiveInvalidationReusesNewlyTranslatedBatch() async throws {
        let temp = try TempDirectory()
        let store = try SQLiteStore(url: temp.url.appending(path: "resume.sqlite"))
        try await store.applySyncDelta(makeDelta(entries: [summary("e")]))
        let html = "<p>Update</p><p>Keep</p><p>Missing</p>"
        let existing = "<p>旧译</p><p>保留</p><p>Missing</p>"
        try await store.saveLocalTranslationBatches(entryId: "e", language: .zhCN, batches: [
            .init(target: "content", sourceHash: LocalTranslationBatch.hash(["Update"]), values: ["旧译"]),
            .init(target: "content", sourceHash: LocalTranslationBatch.hash(["Keep"]), values: ["保留"])
        ])
        let calls = Locked<[String]>([])
        let mock = mockTranslationHTTP { request in
            let input = try modelInput(request)
            let first = calls.withValue { list in
                let first = !list.contains(input)
                list.append(input)
                return first
            }
            if input == "Missing" && first { throw URLError(.timedOut) }
            return try modelReply(input == "Update" ? "新译" : "补译")
        }
        let client = LocalTranslationClient(session: mock.session)
        let config = LocalTranslationConfig(profiles: [modelProfile(mock.url)])
        let matched = await client.matchingBatchHashes(title: nil, html: html, existingHTML: existing,
                                                       matchTerm: "Update", selectedParagraphText: nil)
        try await store.deleteLocalTranslationBatches(entryId: "e", language: .zhCN, target: "content", hashes: matched.body)
        func resume() async throws -> GeneratedEntryTranslation {
            let saved = try await store.localTranslationBatches(entryId: "e", language: .zhCN, target: .content)
            return try await client.translateArticle(
                entryId: "e", title: nil, html: html, target: .content, language: .zhCN, config: config,
                force: false, maxConcurrency: 1, saved: saved, onBatchesCompleted: { batches in
                    do {
                        try await store.saveLocalTranslationBatches(entryId: "e", language: .zhCN, batches: batches)
                    } catch {
                        XCTFail(error.localizedDescription)
                    }
                })
        }
        let partial = try await resume()
        XCTAssertEqual(partial.content, "<p>新译</p><p>保留</p><p>Missing</p>")
        let finished = try await resume()
        XCTAssertEqual(finished.content, "<p>新译</p><p>保留</p><p>补译</p>")
        XCTAssertEqual(calls.withValue { $0 }, ["Update", "Missing", "Missing"])
    }

    func testPartialBlockRetranslationArchivesSuccessfulEditsAndKeepsOldBlocks() async throws {
        let temp = try TempDirectory()
        let url = temp.url.appending(path: "blocks.sqlite")
        let store = try SQLiteStore(url: url)
        try await store.applySyncDelta(makeDelta(entries: [summary("e")]))
        let existing = PersistedEntryTranslation(entryId: "e", language: .zhCN, title: "标题",
            content: "<p>旧一</p><p>旧二</p><p>未命中</p>", complete: true)
        try await store.saveTranslation(existing)
        let mock = mockTranslationHTTP { request in
            let input = try modelInput(request)
            if input == "Term two" { throw URLError(.timedOut) }
            XCTAssertEqual(input, "Term one")
            return try modelReply("新一")
        }
        let result = try await LocalTranslationClient(session: mock.session).retranslateArticleMatches(
            entryId: "e", title: nil, html: "<p>Term one</p><p>Term two</p><p>Other</p>",
            existingHTML: existing.content, target: .content, language: .zhCN,
            config: .init(profiles: [modelProfile(mock.url)]), existing: existing, matchTerm: "Term")
        XCTAssertEqual(result.mode, .blocks)
        let batch = try XCTUnwrap(result.translation.batchState)
        XCTAssertEqual(batch.completedBatches, 1)
        XCTAssertEqual(batch.failedBatches.count, 1)
        try await store.archiveLocalTranslation(.init(
            entryId: "e", language: .zhCN, title: result.translation.title, content: result.translation.content,
            complete: false, completedBatches: batch.completedBatches, totalBatches: batch.totalBatches), target: .content)
        let reopened = try SQLiteStore(url: url)
        let archived = try await reopened.loadTranslation(entryId: "e", language: .zhCN)
        XCTAssertEqual(archived?.complete, true)
        XCTAssertEqual(archived?.content, "<p>新一</p><p>旧二</p><p>未命中</p>")
    }

    func testServerWaitOnlyAcceptsCurrentTargetChangesOrNonregressingPartial() {
        func result(_ title: String = "old", _ content: String = "rss", _ full: String = "full",
                    complete: Bool = true, count: Int = 4) -> PersistedEntryTranslation {
            .init(entryId: "e", language: .zhCN, title: title, content: content, readabilityContent: full,
                  complete: complete, completedBatches: count, totalBatches: 4)
        }
        func evaluate(_ saved: PersistedEntryTranslation, _ target: TranslationTarget = .content,
                      change: Bool = true, runCompleted: Int? = nil) -> TranslationRecovery.ServerResult {
            TranslationRecovery.serverResult(saved, target: target, previous: result(), requireChange: change,
                                             completed: 2, runCompleted: runCompleted)
        }
        XCTAssertEqual(evaluate(result(), change: false), .complete)
        XCTAssertEqual(evaluate(result()), .unchanged)
        XCTAssertEqual(evaluate(result("new")), .complete)
        XCTAssertEqual(evaluate(result("old", "new"), .readabilityContent), .unchanged)
        XCTAssertEqual(evaluate(result("old", "rss", "new"), .readabilityContent), .complete)
        XCTAssertEqual(evaluate(result(complete: false, count: 0)), .partial)
        XCTAssertEqual(evaluate(result(complete: false, count: 1)), .partial)
        XCTAssertEqual(evaluate(result(complete: false, count: 3)), .partial)
        for change in [false, true] {
            XCTAssertEqual(evaluate(result(complete: false, count: 1), change: change, runCompleted: 1), .partial)
            XCTAssertEqual(evaluate(result(complete: false, count: 2), change: change, runCompleted: 3), .ignore)
            XCTAssertEqual(evaluate(result(complete: false, count: 3), change: change, runCompleted: 2), .partial)
        }
        XCTAssertEqual(evaluate(result(complete: false, count: 1), change: false), .ignore)
        XCTAssertEqual(evaluate(result(complete: false, count: 2), change: false), .partial)
        XCTAssertEqual(evaluate(result(complete: false, count: 3), change: false), .partial)
    }

    func testResumeAndServerWaitConditions() {
        func resume(_ failures: [LocalTranslationError], background: Bool = false, user: Bool = true,
                    active: Bool = true, online: Bool = true, same: Bool = true) -> Bool {
            TranslationRecovery.canResume(failures: failures, enteredBackground: background, userInitiated: user,
                                          active: active, online: online, sameContext: same)
        }
        let loss = LocalTranslationError.connectionInterrupted("lost")
        let timeout = LocalTranslationError.requestTimedOut("timeout")
        for failures in [[timeout], [loss], [loss, timeout]] {
            XCTAssertFalse(resume(failures, background: false))
            XCTAssertTrue(resume(failures, background: true))
        }
        XCTAssertFalse(resume([], background: true))
        XCTAssertFalse(resume([timeout], background: true, user: false))
        XCTAssertFalse(resume([timeout], background: true, active: false))
        XCTAssertFalse(resume([timeout], background: true, online: false))
        XCTAssertFalse(resume([timeout], background: true, same: false))
        for other: LocalTranslationError in [.httpError(status: 401, message: ""), .networkError(""), .invalidResponse("")] {
            XCTAssertFalse(resume([timeout, other], background: true))
        }
        for background in [true, false] {
            XCTAssertTrue(TranslationRecovery.shouldWaitForServer(code: .timedOut, enteredBackground: background))
            for code: URLError.Code in [.networkConnectionLost, .notConnectedToInternet] {
                XCTAssertEqual(TranslationRecovery.shouldWaitForServer(code: code, enteredBackground: background), background)
            }
            XCTAssertFalse(TranslationRecovery.shouldWaitForServer(code: .cannotConnectToHost, enteredBackground: background))
            XCTAssertFalse(TranslationRecovery.shouldWaitForServer(code: nil, enteredBackground: background))
        }
    }
}
