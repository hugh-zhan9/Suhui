import Foundation
import XCTest
@testable import SuhuiCore

final class APIClientTests: XCTestCase {
    func testTranslationNetworkErrorPreservesURLCodeAndCaseMatching() async throws {
        for code: URLError.Code in [.networkConnectionLost, .notConnectedToInternet, .timedOut, .cannotFindHost] {
            let http = mockHTTP { _ in throw URLError(code) }
            do {
                _ = try await http.client().generateTranslation(entryId: "e", language: .zhCN)
                XCTFail("Expected network error")
            } catch SuhuiAPIError.networkError(let message, let actual) {
                XCTAssertEqual(actual, code)
                XCTAssertEqual(message, URLError(code).localizedDescription)
                let error: Error = SuhuiAPIError.networkError(message, code: actual)
                guard case SuhuiAPIError.networkError = error else { return XCTFail("Case mismatch") }
            }
            do {
                _ = try await http.client().getPersistedTranslation(entryId: "e", language: .zhCN)
                XCTFail("Expected network error")
            } catch SuhuiAPIError.networkError {}
        }
    }

    func testNodeAndReadTimestampsDecodeWithLegacyPayloads() throws {
        let decoder = JSONDecoder()
        let caps = try decoder.decode(ServerCapabilities.self, from: Data("""
            {"auth":"bearer","passwordLogin":false,"search":true,"translation":true,
             "annotationsLibrary":true,"offlineSync":true,"feedHistory":true,"desktopHosted":false,
             "pdfExport":false,"serverId":"cluster","nodeId":"replica-b","replicaLagMs":1250}
            """.utf8))
        XCTAssertEqual(caps.nodeId, "replica-b")
        XCTAssertEqual(caps.replicaLagMs, 1250)

        for timestamp in [nil, Int64(1_790_000_000_000)] {
            let field = timestamp.map { ",\"readUpdatedAt\":\($0)" } ?? ""
            let state = try decoder.decode(RemoteReadState.self, from: Data("""
                {"read":true,"deleted":false,"readabilityUpdatedAt":42\(field)}
                """.utf8))
            let entry = try decoder.decode(EntrySummary.self, from: Data("""
                {"id":"e","publishedAt":1,"insertedAt":2,"read":true\(field)}
                """.utf8))
            XCTAssertEqual(state.readUpdatedAt, timestamp)
            XCTAssertEqual(state.readabilityUpdatedAt, 42)
            XCTAssertEqual(entry.readUpdatedAt, timestamp)
        }
    }

    func testLegacyServerCredentialsDecode() throws {
        let json = #"{"baseURL":"HTTP://Reader.LOCAL/","token":"token","sessionId":"session"}"#
        let credentials = try JSONDecoder().decode(ServerCredentials.self, from: Data(json.utf8))
        XCTAssertEqual(credentials.baseURL.absoluteString, "http://reader.local")
        XCTAssertEqual(credentials.token, "token")
        XCTAssertEqual(credentials.sessionId, "session")
        XCTAssertEqual(credentials.alternateURLs, [])
        XCTAssertNil(credentials.serverId)
    }

    func testCredentialsMergeAndSwitchEndpoints() throws {
        let lan = URL(string: "http://reader.local:41595")!
        let tailscale = URL(string: "http://100.64.10.20:41595")!
        let publicURL = URL(string: "https://reader.example.com")!
        let credentials = ServerCredentials(baseURL: lan, token: "token", sessionId: "session",
                                            alternateURLs: [lan, tailscale, tailscale])
        let merged = credentials.mergingServerCapabilities(probeCapabilities(
            serverId: "same-server", endpoints: [
                "HTTP://Reader.LOCAL:41595/", "http://100.64.10.20:41595//", "https://reader.example.com/?discard=1",
                "file:///invalid",
            ]
        ))
        XCTAssertEqual(merged.serverId, "same-server")
        XCTAssertEqual(merged.allURLs, [lan, tailscale, publicURL])

        let another = URL(string: "https://reader.example.net")!
        let switched = merged.switchingBaseURL(to: URL(string: "HTTP://100.64.10.20:41595/")!,
            capabilities: probeCapabilities(serverId: nil, endpoints: [publicURL.absoluteString, another.absoluteString]))
        XCTAssertEqual(switched.baseURL, tailscale)
        XCTAssertEqual(switched.alternateURLs, [lan, publicURL, another])
        XCTAssertEqual(switched.token, "token")
        XCTAssertEqual(switched.sessionId, "session")
        XCTAssertEqual(switched.serverId, "same-server")
        XCTAssertEqual(switched.addingAlternateURL(tailscale), switched)
        XCTAssertEqual(switched.removingAlternateURL(URL(string: "HTTP://reader.local:41595/")!).allURLs,
                       [tailscale, publicURL, another])
        XCTAssertEqual(try JSONDecoder().decode(ServerCredentials.self, from: JSONEncoder().encode(switched)), switched)
    }

    func testParseServerEndpointUserInput() {
        for (input, output) in [
            (" 100.64.10.20:41595\n", "http://100.64.10.20:41595"),
            ("Reader.LOCAL:41595/", "http://reader.local:41595"),
            ("localhost:41595/", "http://localhost:41595"),
            ("[FD7A::1]:41595/", "http://[fd7a::1]:41595"),
            ("FD7A::1/root/", "http://[fd7a::1]/root"),
            ("Reader.TS.NET", "https://reader.ts.net"),
            ("reader.example.com/root/", "https://reader.example.com/root"),
            ("HTTPS://Reader.Example.com/a%2Fb///?x=y#z", "https://reader.example.com/a%2Fb"),
        ] {
            XCTAssertEqual(ServerEndpointURL.parseUserInput(input)?.absoluteString, output, input)
        }
        for invalid in [" ", "ftp://reader.local", "http://", "http://my%20host", "http://user@localhost",
                        "http://localhost:0", "http://localhost:65536", "http://localhost:999999999999999999999"] {
            XCTAssertNil(ServerEndpointURL.parseUserInput(invalid), invalid)
        }
    }

    func testServerEndpointAddressClassification() {
        for (host, tailscale, lan) in [
            ("reader.TS.NET", true, false), ("100.64.0.0", true, false), ("100.127.255.255", true, false),
            ("100.63.255.255", false, false), ("100.128.0.0", false, false), ("100.64.256.0", false, false),
            ("reader.LOCAL", false, true), ("localhost", false, true), ("10.255.255.255", false, true),
            ("192.168.0.0", false, true), ("172.16.0.0", false, true), ("172.31.255.255", false, true),
            ("172.32.0.0", false, false), ("192.168.0.256", false, false), ("example.com", false, false),
        ] {
            let url = URL(string: "http://\(host)")!
            XCTAssertEqual(ServerEndpointURL.isTailscaleAddress(url), tailscale, host)
            XCTAssertEqual(ServerEndpointURL.isPrivateLANAddress(url), lan, host)
        }
    }

    func testEndpointProbeReturnsReachableTailscaleAlternate() async throws {
        let primary = mockHTTP { _ in throw URLError(.cannotConnectToHost) }
        let caps = probeCapabilities()
        let alternate = mockHTTP(hostSuffix: "ts.net") { request in
            XCTAssertEqual(request.url?.path, "/api/capabilities")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer token")
            return (200, try envelope(caps))
        }
        let result = await SuhuiAPIClient.resolveReachableEndpoint(
            candidates: [primary.url, alternate.url], token: "token", expectedServerId: nil, session: primary.session
        )
        XCTAssertEqual(result, EndpointProbeResult(url: alternate.url, capabilities: caps))
        XCTAssertTrue(ServerEndpointURL.isTailscaleAddress(try XCTUnwrap(result).url))
    }

    func testEndpointProbeRejectsMismatchedServerID() async throws {
        let wrong = probeCapabilities(serverId: "wrong-server")
        let correct = probeCapabilities(serverId: "same-server")
        let primary = mockHTTP { _ in (200, try envelope(wrong)) }
        let alternate = mockHTTP { _ in (200, try envelope(correct)) }
        let mismatch = await SuhuiAPIClient.resolveReachableEndpoint(
            candidates: [primary.url], token: nil, expectedServerId: "same-server", session: primary.session
        )
        XCTAssertNil(mismatch)
        let result = await SuhuiAPIClient.resolveReachableEndpoint(
            candidates: [primary.url, alternate.url], token: nil, expectedServerId: "same-server", session: primary.session
        )
        XCTAssertEqual(result, EndpointProbeResult(url: alternate.url, capabilities: correct))
    }

    func testEndpointProbeContinuesAfterUnauthorized() async throws {
        let primary = mockHTTP { _ in (401, #"{"error":"UNAUTHORIZED"}"#) }
        let caps = probeCapabilities()
        let alternate = mockHTTP { _ in (200, try envelope(caps)) }
        let result = await SuhuiAPIClient.resolveReachableEndpoint(
            candidates: [primary.url, alternate.url], token: "token", expectedServerId: nil, session: primary.session
        )
        XCTAssertEqual(result, EndpointProbeResult(url: alternate.url, capabilities: caps))
    }

    func testEndpointProbeReturnsNilWhenAllAreUnreachable() async {
        let primary = mockHTTP { _ in throw URLError(.cannotConnectToHost) }
        let alternate = mockHTTP { _ in throw URLError(.timedOut) }
        let result = await SuhuiAPIClient.resolveReachableEndpoint(
            candidates: [primary.url, alternate.url], token: nil, expectedServerId: nil, session: primary.session
        )
        XCTAssertNil(result)
    }

    func testEndpointProbeFallsBackToLocalDiscoveryWhenSavedEndpointIsDead() async throws {
        let stale = mockHTTP { _ in throw URLError(.cannotConnectToHost) }
        let caps = probeCapabilities(serverId: "same-server", endpoints: ["http://192.168.1.22:41595", "http://100.64.10.20:41595"])
        let discovered = mockHTTP { request in
            XCTAssertEqual(request.url?.path, "/api/capabilities")
            return (200, try envelope(caps))
        }
        let result = await SuhuiAPIClient.resolveReachableEndpoint(
            candidates: [stale.url], token: nil, expectedServerId: "same-server",
            timeout: 2.0, session: stale.session, bonjourDelay: .milliseconds(10),
            discoverLocalURLs: {
                AsyncStream { continuation in
                    continuation.yield([discovered.url])
                    continuation.finish()
                }
            }
        )
        XCTAssertEqual(result, EndpointProbeResult(url: discovered.url, capabilities: caps))
    }

    func testEndpointProbeSkipsLocalDiscoveryWhenSavedEndpointSucceedsFast() async throws {
        let caps = probeCapabilities(serverId: "same-server")
        let healthy = mockHTTP { _ in (200, try envelope(caps)) }
        let discoveryStarted = Locked(false)
        let result = await SuhuiAPIClient.resolveReachableEndpoint(
            candidates: [healthy.url], token: nil, expectedServerId: "same-server",
            timeout: 2.0, session: healthy.session, bonjourDelay: .milliseconds(300),
            discoverLocalURLs: {
                discoveryStarted.withValue { $0 = true }
                return AsyncStream { _ in }
            }
        )
        XCTAssertEqual(result, EndpointProbeResult(url: healthy.url, capabilities: caps))
        XCTAssertFalse(discoveryStarted.withValue { $0 })
    }

    private func probeCapabilities(serverId: String? = "same-server", endpoints: [String]? = nil) -> ServerCapabilities {
        .init(auth: "bearer", passwordLogin: true, search: true, translation: true, annotationsLibrary: true,
              offlineSync: true, feedHistory: true, desktopHosted: false, pdfExport: false,
              serverId: serverId, endpoints: endpoints)
    }

    func testPairingPayload() throws {
        let withCode = try XCTUnwrap(PairingPayload.parse(
            "suhui://pair?url=https%3A%2F%2Freader.example.com%2Froot%2F%2F&code=%20abc123%0A"
        ))
        XCTAssertEqual(withCode.baseURL.absoluteString, "https://reader.example.com/root")
        XCTAssertEqual(withCode.code, "abc123")
        XCTAssertNil(withCode.token)

        let withToken = try XCTUnwrap(PairingPayload.parse(
            "suhui://pair?url=http://192.168.1.2:3000/&token=%20a%2Bb%20"
        ))
        XCTAssertEqual(withToken.baseURL.absoluteString, "http://192.168.1.2:3000")
        XCTAssertEqual(withToken.token, "a+b")
        XCTAssertNil(withToken.code)

        for credentials in ["", "&code=%20&token=%0A"] {
            let open = try XCTUnwrap(PairingPayload.parse("suhui://pair?url=http://reader.local/" + credentials))
            XCTAssertNil(open.code)
            XCTAssertNil(open.token)
        }
        for invalid in [
            "https://pair?url=https://reader.example.com",
            "suhui://pair?url=ftp://reader.example.com",
            "suhui://pair?url=https:///reader",
            "suhui://pair?url=https://user:secret@reader.example.com",
            "suhui://pair?url=https://user@reader.example.com",
        ] {
            XCTAssertNil(PairingPayload.parse(invalid), invalid)
        }
    }

    func testClaimPairingCode() async throws {
        let http = mockHTTP { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/api/auth/pair/claim")
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            let payload = try requestBody(request)
            if payload["code"] as? String == "one-time-code" {
                XCTAssertEqual(payload["deviceName"] as? String, "iPhone")
                return (200, #"{"data":{"token":"paired","sessionId":"session","expiresAt":1800000000000}}"#)
            }
            XCTAssertEqual(payload["code"] as? String, "open-code")
            XCTAssertNil(payload["deviceName"])
            return (200, #"{"data":{"token":null}}"#)
        }
        let api = http.client(token: "old-token")
        let claimed = try await api.claimPairingCode(code: "one-time-code", deviceName: "iPhone")
        XCTAssertEqual(claimed, .init(token: "paired", sessionId: "session", expiresAt: 1_800_000_000_000))
        let open = try await api.claimPairingCode(code: "open-code")
        XCTAssertEqual(open, .init(token: nil, sessionId: nil, expiresAt: nil))
    }

    func testAuthLoginAndBootstrap() async throws {
        let http = mockHTTP { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer native-token")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
            switch request.url!.path {
            case "/health":
                return (200, #"{"ok":true}"#)
            case "/api/auth/status":
                return (200, #"{"data":{"required":true,"passwordLogin":true,"staticToken":false,"authenticated":true}}"#)
            case "/api/auth/login":
                XCTAssertEqual(request.httpMethod, "POST")
                let payload = try requestBody(request)
                XCTAssertEqual(payload["password"] as? String, "example")
                XCTAssertEqual(payload["deviceName"] as? String, "iPhone")
                return (200, #"{"data":{"token":"new","sessionId":"session","expiresAt":1800000000000}}"#)
            case "/api/auth/sse-ticket":
                return (200, #"{"data":{"ticket":"ticket","expiresAt":1800000000000}}"#)
            case "/api/auth/logout":
                return (200, #"{"ok":true,"revoked":true}"#)
            case "/api/bootstrap":
                return (200, """
                    {"data":{
                    "subscriptions":[{"id":"s","feedId":"f","type":"feed","view":0,"createdAt":"2026-01-01"}],
                    "feeds":[{"id":"f","url":""}],"unread":[{"id":"f","count":2}],"collections":[],
                    "capabilities":{"auth":"bearer","passwordLogin":true,"search":true,"translation":true,
                    "annotationsLibrary":true,"offlineSync":true,"feedHistory":true,"desktopHosted":false,
                    "pdfExport":false,"unknown":true}}}
                    """)
            default:
                throw UnexpectedRequest(request)
            }
        }
        let client = http.client(token: "native-token")
        let healthy = try await client.health()
        let auth = try await client.authStatus()
        let login = try await client.login(password: "example", deviceName: "iPhone")
        let ticket = try await client.sseTicket()
        let bootstrap = try await client.bootstrap()
        let revoked = try await client.logout()
        XCTAssertTrue(healthy)
        XCTAssertTrue(auth.authenticated)
        XCTAssertEqual(login, .init(token: "new", sessionId: "session", expiresAt: 1_800_000_000_000))
        XCTAssertEqual(ticket.ticket, "ticket")
        XCTAssertEqual(bootstrap.subscriptions.first?.createdAt, "2026-01-01")
        XCTAssertEqual(bootstrap.unread.first?.count, 2)
        XCTAssertEqual(bootstrap.capabilities.auth, "bearer")
        XCTAssertNil(bootstrap.capabilities.nodeId)
        XCTAssertNil(bootstrap.capabilities.replicaLagMs)
        XCTAssertTrue(revoked)
    }

    func testEntryPaginationSearchAndFeedPreview() async throws {
        let http = mockHTTP { request in
            let url = request.url!
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems ?? []
            switch url.path {
            case "/api/entries":
                XCTAssertEqual(query, [
                    .init(name: "feedId", value: "a+b"), .init(name: "view", value: "2"),
                    .init(name: "read", value: "false"), .init(name: "limit", value: "10"),
                    .init(name: "cursor", value: "previous"),
                ])
                XCTAssertTrue(url.absoluteString.contains("feedId=a%2Bb"))
                return (200, """
                    {"data":[{"id":"e","feedId":"a+b","publishedAt":1800000000000,"insertedAt":1800000000001,
                    "read":false,"media":[{"url":"image","type":"photo","preview_image_url":"snake","extra":42},
                    {"url":"video","type":"video","previewImageUrl":"camel"}]}],
                    "page":{"limit":10,"hasMore":true,"nextCursor":"next"}}
                    """)
            case "/api/entries/e/part":
                XCTAssertTrue(url.absoluteString.hasSuffix("/e%2Fpart"))
                return (200, #"{"data":{"id":"e/part","publishedAt":1,"insertedAt":2,"read":null,"content":"<p>正文</p>"}}"#)
            case "/api/entries/e/readability":
                return (200, #"{"data":{"content":"正文"}}"#)
            case "/api/search":
                XCTAssertEqual(query.first, .init(name: "q", value: "搜+索"))
                XCTAssertEqual(query.dropFirst().first, .init(name: "scope", value: "title"))
                return (200, """
                    {"data":{"items":[{"id":"e","publishedAt":1,"insertedAt":2,
                    "read":false,"starred":true,"matchFields":["title"]}],"nextCursor":null}}
                    """)
            case "/api/feeds/preview":
                let payload = try requestBody(request)
                XCTAssertEqual(payload["allowPublicRsshub"] as? Bool, true)
                return (200, """
                    {"data":{"feed":{"id":"f","url":"https://example.test/feed"},
                    "sourceOptions":{"active":{"url":"https://example.test/feed","kind":"feed","newestPublishedAt":1}},
                    "entries":[{"id":"e","title":"Preview"}]}}
                    """)
            default:
                throw UnexpectedRequest(request)
            }
        }
        let api = http.client()
        let entries = try await api.listEntries(feedId: "a+b", view: 2, read: false, limit: 10, cursor: "previous")
        let detail = try await api.getEntry(id: "e/part")
        let readability = try await api.ensureReadability(entryId: "e")
        let search = try await api.search(query: "搜+索", scope: .title)
        let preview = try await api.previewFeed(url: "https://example.test/feed", allowPublicRsshub: true)
        XCTAssertEqual(entries.page.nextCursor, "next")
        XCTAssertFalse(try XCTUnwrap(entries.items.first).hasReadability)
        XCTAssertEqual(entries.items.first?.media?.compactMap(\.previewImageUrl), ["snake", "camel"])
        XCTAssertEqual(detail?.content, "<p>正文</p>")
        XCTAssertEqual(readability, "正文")
        XCTAssertEqual(search.items.first?.matchFields, ["title"])
        XCTAssertEqual(preview.sourceOptions?.active?.newestPublishedAt, 1)
        XCTAssertEqual(preview.entries?.first?.title, "Preview")
    }

    func testGetSettings() async throws {
        let http = mockHTTP { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/settings")
            return (200, #"{"data":{"appearance":"dark","rsshubCustomUrl":"https://rsshub.example","feedReadability":{"a":true,"b":false}}}"#)
        }
        let settings = try await http.client().getSettings()
        XCTAssertEqual(settings.appearance, "dark")
        XCTAssertEqual(settings.rsshubCustomUrl, "https://rsshub.example")
        XCTAssertEqual(settings.feedReadability, ["a": true, "b": false])
    }

    func testGetSettingsWithoutFeedReadability() async throws {
        let http = mockHTTP { _ in (200, #"{"data":{"appearance":"dark"}}"#) }
        let settings = try await http.client().getSettings()
        XCTAssertNil(settings.feedReadability)
    }

    func testUpdateFeedReadability() async throws {
        let http = mockHTTP { request in
            XCTAssertEqual(request.httpMethod, "PATCH")
            XCTAssertEqual(request.url?.path, "/api/settings")
            let body = try requestBody(request)
            XCTAssertEqual(Set(body.keys), ["feedReadability"])
            XCTAssertEqual(body["feedReadability"] as? [String: Bool], ["a+b": false])
            return (200, #"{"data":{"feedReadability":{"a+b":false,"another":true}}}"#)
        }
        let settings = try await http.client().updateFeedReadability(feedId: "a+b", enabled: false)
        XCTAssertEqual(settings.feedReadability, ["a+b": false, "another": true])
    }

    func testResetFeedReadability() async throws {
        let http = mockHTTP { request in
            XCTAssertEqual(request.httpMethod, "PATCH")
            XCTAssertEqual(request.url?.path, "/api/settings")
            let body = try requestBody(request)
            XCTAssertEqual(Set(body.keys), ["feedReadability"])
            XCTAssertTrue(body["feedReadability"] is NSNull)
            return (200, #"{"data":{"feedReadability":{}}}"#)
        }
        let settings = try await http.client().resetFeedReadability()
        XCTAssertEqual(settings.feedReadability, [:])
    }

    func testAnnotationsReadingQueueTranslationAndDelta() async throws {
        let cursor = AnnotationLibraryCursor(updatedAt: 1_800_000_000_000, id: "n", kind: .note)
        let http = mockHTTP { request in
            let url = request.url!
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems ?? []
            switch (request.httpMethod, url.path) {
            case ("GET", "/api/entries/e/annotations"):
                return (200, #"{"data":{"notes":[{"id":"n","entryId":"e","content":"笔记","createdAt":1,"updatedAt":2}],"highlights":[]}}"#)
            case ("GET", "/api/annotations"):
                let encoded = try XCTUnwrap(query.first(where: { $0.name == "cursor" })?.value)
                XCTAssertFalse(encoded.contains("="))
                let base64 = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
                let bytes = try XCTUnwrap(Data(base64Encoded: base64 + String(repeating: "=", count: (4 - base64.count % 4) % 4)))
                XCTAssertEqual(try JSONDecoder().decode(AnnotationLibraryCursor.self, from: bytes), cursor)
                return (200, #"{"data":{"items":[],"nextCursor":null}}"#)
            case ("GET", "/api/reading-queue"):
                XCTAssertEqual(query.first?.value, "completed")
                return (200, #"{"data":[{"entryId":"e","status":"completed","addedAt":1,"completedAt":2,"updatedAt":3,"entry":null}]}"#)
            case ("GET", "/api/reading-queue/stats"):
                return (200, #"{"data":{"pending":4,"completed7Days":2,"completed30Days":3,"completed":"bad"}}"#)
            case ("GET", "/api/entries/e/translation"):
                XCTAssertEqual(query, [.init(name: "lang", value: "zh-TW"), .init(name: "target", value: "readabilityContent")])
                return (200, #"{"data":null}"#)
            case ("POST", "/api/entries/e/translation"):
                let payload = try requestBody(request)
                XCTAssertEqual(payload["language"] as? String, "zh-CN")
                XCTAssertEqual(payload["withContent"] as? Bool, true)
                XCTAssertEqual(payload["target"] as? String, "content")
                XCTAssertEqual(payload["requestId"] as? String, "request-id")
                XCTAssertNil(payload["force"])
                return (200, #"{"data":{"entryId":"e","language":"zh-CN","title":"译文","content":"<p>甲</p>"}}"#)
            case ("GET", "/api/sync/delta"):
                XCTAssertEqual(query, [
                    .init(name: "since", value: "1800000000000"), .init(name: "entryLimit", value: "500"),
                    .init(name: "entryCursor", value: "key"),
                ])
                return (200, try envelope(makeDelta(time: 1_800_000_000_100)))
            default:
                throw UnexpectedRequest(request)
            }
        }
        let api = http.client()
        let annotations = try await api.listAnnotations(entryId: "e")
        let library = try await api.listAnnotationLibrary(kind: .note, cursor: cursor)
        let queue = try await api.listReadingQueue(status: .completed)
        let stats = try await api.readingQueueStats()
        let persisted = try await api.getPersistedTranslation(entryId: "e", language: .zhTW, target: .readabilityContent)
        let translation = try await api.generateTranslation(entryId: "e", language: .zhCN, withContent: true, requestId: "request-id")
        let delta = try await api.syncDelta(since: 1_800_000_000_000, entryLimit: 500, entryCursor: "key")
        XCTAssertEqual(annotations.notes.first?.content, "笔记")
        XCTAssertNil(library.nextCursor)
        XCTAssertEqual(queue.first?.completedAt, 2)
        XCTAssertEqual(stats, .init(pending: 4, completed: 0, completedLast7Days: 2, completedLast30Days: 3))
        XCTAssertNil(persisted)
        XCTAssertEqual(translation.title, "译文")
        XCTAssertEqual(delta.serverTime, 1_800_000_000_100)
    }

    func testUnauthorizedCallbackAndBothErrorEnvelopes() async throws {
        let callbackCount = Locked(0)
        let http = mockHTTP { request in
            switch request.url!.path {
            case "/api/bootstrap": return (401, #"{"error":"REMOTE_AUTH_REQUIRED"}"#)
            case "/api/search": return (400, #"{"error":{"code":"INVALID_SEARCH_QUERY","message":"Invalid search"}}"#)
            case "/api/entries/e": return (500, #"{"error":"REMOTE_REQUEST_FAILED"}"#)
            case "/api/translation/config": return (403, #"{"error":"REMOTE_AUTH_REQUIRED_FOR_TRANSLATION"}"#)
            default: throw UnexpectedRequest(request)
            }
        }
        let api = http.client(onUnauthorized: { callbackCount.withValue { $0 += 1 } })
        await assertAPIError(.unauthorized) { try await api.bootstrap() }
        await assertAPIError(.httpError(statusCode: 400, code: "INVALID_SEARCH_QUERY", message: "Invalid search")) {
            try await api.search(query: "-")
        }
        await assertAPIError(.httpError(statusCode: 500, code: "REMOTE_REQUEST_FAILED", message: nil)) {
            try await api.getEntry(id: "e")
        }
        await assertAPIError(.forbidden("REMOTE_AUTH_REQUIRED_FOR_TRANSLATION")) { try await api.getTranslationConfig() }
        XCTAssertEqual(callbackCount.withValue { $0 }, 1)
    }

    func testBlockXUserEncodesAccountAndDecodesRemovedEntryIds() async throws {
        let http = mockHTTP { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/api/x/block")
            let body = try requestBody(request)
            XCTAssertEqual(body["accountId"] as? String, "1221299634158460929")
            XCTAssertEqual(body["screenName"] as? String, "hayattanfsltlr")
            return (200, try envelope(XBlockResult(
                userId: "998877",
                screenName: "hayattanfsltlr",
                name: "丸子",
                removedEntryIds: ["e1", "e2"],
                preservedEntryCount: 1
            )))
        }
        let result = try await http.client(token: "secret").blockXUser(
            accountId: "1221299634158460929",
            screenName: "hayattanfsltlr"
        )
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.userId, "998877")
        XCTAssertEqual(result.screenName, "hayattanfsltlr")
        XCTAssertEqual(result.removedEntryIds, ["e1", "e2"])
        XCTAssertEqual(result.preservedEntryCount, 1)
    }

    private func assertAPIError<T>(_ expected: SuhuiAPIError, _ body: () async throws -> T) async {
        do {
            _ = try await body()
            XCTFail("Expected \(expected)")
        } catch {
            XCTAssertEqual(error as? SuhuiAPIError, expected)
        }
    }
}

final class Locked<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value

    init(_ value: Value) { self.value = value }

    func withValue<T>(_ body: (inout Value) -> T) -> T {
        lock.withLock { body(&value) }
    }
}

final class MockHTTP: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (Int, String)
    static let handlers = Locked<[String: Handler]>([:])

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let req = request
        let url = req.url!
        let protoClient = client
        DispatchQueue.global().async {
            do {
                let handler = try XCTUnwrap(Self.handlers.withValue { $0[url.host!] }, "Missing mock handler")
                let (code, body) = try handler(req)
                let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: [
                    "Content-Type": "application/json",
                ])!
                protoClient?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                protoClient?.urlProtocol(self, didLoad: Data(body.utf8))
                protoClient?.urlProtocolDidFinishLoading(self)
            } catch {
                protoClient?.urlProtocol(self, didFailWithError: error)
            }
        }
    }

    override func stopLoading() {}
}

extension MockHTTP {
    // Each session gets its own host so tests can run in parallel without sharing a handler.
    struct Session {
        let url: URL
        let session: URLSession

        func client(token: String? = nil, onUnauthorized: (@Sendable () -> Void)? = nil) -> SuhuiAPIClient {
            SuhuiAPIClient(baseURL: url, tokenProvider: { token }, session: session, onUnauthorized: onUnauthorized)
        }
    }
}

func mockHTTP(hostSuffix: String = "invalid", _ handler: @escaping MockHTTP.Handler) -> MockHTTP.Session {
    let host = UUID().uuidString.lowercased() + "." + hostSuffix
    MockHTTP.handlers.withValue { $0[host] = handler }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [MockHTTP.self]
    return .init(url: URL(string: "https://\(host)")!, session: URLSession(configuration: configuration))
}

struct UnexpectedRequest: Error {
    let route: String

    init(_ request: URLRequest) { route = "\(request.httpMethod ?? "") \(request.url!.path)" }
}

func requestBody(_ request: URLRequest) throws -> [String: Any] {
    let data: Data
    if let body = request.httpBody {
        data = body
    } else {
        let stream = try XCTUnwrap(request.httpBodyStream)
        stream.open()
        defer { stream.close() }
        var buffer = [UInt8](repeating: 0, count: 4096)
        var bytes = Data()
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count < 0 { throw try XCTUnwrap(stream.streamError) }
            if count == 0 { break }
            bytes.append(contentsOf: buffer.prefix(count))
        }
        data = bytes
    }
    return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
}

func envelope<T: Encodable>(_ value: T) throws -> String {
    String(decoding: try JSONEncoder().encode(["data": value]), as: UTF8.self)
}
