#if canImport(WebKit)
#if canImport(AppKit)
import AppKit
#endif
import Darwin
import Foundation
import WebKit
import XCTest

@MainActor
final class ReaderTemplateVideoTests: XCTestCase {
    private final class NavigationWaiter: NSObject, WKNavigationDelegate {
        var continuation: CheckedContinuation<Void, Never>?

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            continuation?.resume()
            continuation = nil
        }
    }

    func testSetDocumentCreatesVideoInLiveDocumentAndStartsResourceSelection() async throws {
        let templateURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // SuhuiCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // SuhuiCore
            .deletingLastPathComponent() // ios
            .appendingPathComponent("SuhuiApp/Resources/reader-template.html")
        XCTAssertTrue(FileManager.default.fileExists(atPath: templateURL.path))

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844), configuration: config)
        #if canImport(AppKit)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 390, height: 844),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.contentView = webView
        #endif

        let waiter = NavigationWaiter()
        webView.navigationDelegate = waiter

        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            waiter.continuation = cont
            webView.loadFileURL(templateURL, allowingReadAccessTo: templateURL)
        }

        let mp4URL = "https://127.0.0.1:9/clip.mp4"
        let html = """
        <article class="x-tweet" data-x-tweet-id="1">
          <div class="x-tweet-body"><p>Inline video regression</p></div>
          <figure class="x-tweet-media">
            <video controls playsinline poster="https://pbs.twimg.com/poster.jpg">
              <source src="\(mp4URL)" type="video/mp4" />
            </video>
          </figure>
        </article>
        """
        let article: [String: Any] = [
            "title": "Inline video regression",
            "translatedTitle": "",
            "translationMode": "bilingual",
            "translationLang": "zh-CN",
            "rawTitle": "Inline video regression",
            "byline": "",
            "isSocialMedia": true,
            "html": html,
            "baseURL": "https://x.com/demo/status/1",
            "highlights": [] as [[String: Any]],
            "media": [] as [[String: Any]],
        ]

        let info = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<[String: Any], Error>) in
            webView.callAsyncJavaScript("""
                let sawLoadStart = false;
                let sourceCandidate = "";
                document.addEventListener("loadstart", (event) => {
                    if (event.target && event.target.tagName === "VIDEO") {
                        sawLoadStart = true;
                        sourceCandidate = event.target.querySelector("source")?.src ?? "";
                    }
                }, true);
                setDocument(article);
                await new Promise((resolve) => setTimeout(resolve, 60));
                const v = document.querySelector('#original video');
                const dlBtn = document.querySelector('#original button[data-suhui-video-download]');
                return {
                    exists: Boolean(v),
                    sameDoc: v ? v.ownerDocument === document : false,
                    networkState: v ? v.networkState : -1,
                    sawLoadStart,
                    sourceCandidate,
                    poster: v ? (v.getAttribute("poster") || "") : "",
                    playsinline: v ? v.hasAttribute("playsinline") : false,
                    downloadURL: dlBtn ? (dlBtn.dataset.suhuiVideoDownload || "") : "",
                    bodyText: document.querySelector('#original')?.textContent?.trim() || ""
                };
            """, arguments: ["article": article], in: nil, in: .page) { result in
                switch result {
                case let .success(val):
                    cont.resume(returning: (val as? [String: Any]) ?? [:])
                case let .failure(err):
                    cont.resume(throwing: err)
                }
            }
        }

        XCTAssertEqual(info["exists"] as? Bool, true)
        XCTAssertEqual(info["sameDoc"] as? Bool, true)
        // Without activateInlineVideos re-creating <video> in the connected live document,
        // template-adopted <video><source> never runs resource selection (networkState stays 0,
        // loadstart never fires, and iOS fails to allocate inline WKVideoView / WebAVPlayerLayer).
        XCTAssertNotEqual(info["networkState"] as? Int, 0)
        XCTAssertEqual(info["sawLoadStart"] as? Bool, true)
        XCTAssertEqual(info["sourceCandidate"] as? String, mp4URL)
        XCTAssertEqual(info["downloadURL"] as? String, mp4URL)
        XCTAssertEqual(info["bodyText"] as? String, "Inline video regression")
        XCTAssertEqual(
            info["poster"] as? String,
            "suhui-image://asset/?url=https%3A%2F%2Fpbs.twimg.com%2Fposter.jpg"
        )
        XCTAssertEqual(info["playsinline"] as? Bool, true)
    }
}
#endif
