import SuhuiCore
import SwiftUI
import UIKit
import WebKit

final class SuhuiWKWebView: WKWebView {
    enum SelectionAction: String {
        case highlight = "高亮", translate = "划词翻译", correctTranslation = "纠正译法", note = "记笔记"
    }

    struct SelectionAnchor {
        let quote: String
        let prefix: String
        let suffix: String
        let startOffset: Int
        let endOffset: Int
        let paragraphText: String?
    }

    var onSelection: ((SelectionAction, SelectionAnchor) -> Void)?
    var onSelectionError: ((String) -> Void)?

    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        let actions: [UIAction] = [
            (.highlight, "highlighter"),
            (.translate, "translate"),
            (.correctTranslation, "character.book.closed"),
            (.note, "note.text"),
        ]
            .map { (action: SelectionAction, icon: String) in
                UIAction(title: action.rawValue, image: UIImage(systemName: icon)) { [weak self] _ in
                    self?.readSelection(action)
                }
            }
        builder.insertSibling(UIMenu(title: "", options: .displayInline, children: actions), afterMenu: .standardEdit)
    }

    private func readSelection(_ action: SelectionAction) {
        evaluateJavaScript("getSelectionAnchor(\(action != .highlight))") { [weak self] result, error in
            if let error {
                self?.onSelectionError?(error.localizedDescription)
                return
            }
            guard let data = result as? [String: Any],
                  let quote = data["quote"] as? String,
                  let prefix = data["prefix"] as? String, let suffix = data["suffix"] as? String,
                  let start = data["startOffset"] as? Int, let end = data["endOffset"] as? Int else {
                self?.onSelectionError?("无法定位选区，请在原文中重新选择。")
                return
            }
            let rawParagraph = (data["paragraphText"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let paragraphText = (rawParagraph?.isEmpty == false) ? rawParagraph : nil
            self?.onSelection?(action, .init(
                quote: quote,
                prefix: prefix,
                suffix: suffix,
                startOffset: start,
                endOffset: end,
                paragraphText: paragraphText
            ))
        }
    }
}

struct ReaderWebView: UIViewRepresentable {
    struct Appearance: Equatable {
        let font: ReaderPreferences.FontFamily
        let size: Double
        let lineHeight: Double
        let theme: ReaderPreferences.Theme
        let palette: AppPalette

        var arguments: [String: Any] {
            let c = palette.colors
            return [
                "font": font.rawValue,
                "size": size,
                "lineHeight": lineHeight,
                "theme": theme.rawValue,
                "link": String(format: "#%06X", theme == .dark ? c.dark : c.light),
                "mark": String(format: "#%06X", c.gold),
            ]
        }
    }

    let title: String
    let byline: String
    let html: String
    let baseURL: URL?
    struct HighlightRequest: Equatable {
        let id = UUID()
        let highlight: EntryHighlight
    }

    let highlights: [EntryHighlight]
    let translatedHTML: String?
    let translationMode: ReaderPreferences.TranslationDisplayMode
    let scrollToHighlightRequest: HighlightRequest?
    let selectionClearRequest: UUID?
    let onSelection: (SuhuiWKWebView.SelectionAction, SuhuiWKWebView.SelectionAnchor) -> Void
    let appearance: Appearance
    let cache: ImageDiskCache?
    let openImage: (URL) -> Void
    let openLink: (URL) -> Void
    let onError: (String) -> Void
    var onUserScrolled: (() -> Void)? = nil

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> SuhuiWKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(context.coordinator, name: "suhuiReader")
        config.setURLSchemeHandler(ReaderImageHandler(cache: cache), forURLScheme: "suhui-image")
        let webView = SuhuiWKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        if let file = Bundle.main.url(forResource: "reader-template", withExtension: "html") {
            webView.loadFileURL(file, allowingReadAccessTo: file)
        } else {
            let onError = onError
            Task { onError("找不到阅读器模板。") }
        }
        return webView
    }

    func updateUIView(_ webView: SuhuiWKWebView, context: Context) {
        webView.onSelection = onSelection
        webView.onSelectionError = onError
        context.coordinator.parent = self
        context.coordinator.render(webView)
    }

    static func dismantleUIView(_ webView: SuhuiWKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "suhuiReader")
        webView.stopLoading()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        var parent: ReaderWebView
        private var ready = false
        private var rendered: ReaderWebView?

        init(parent: ReaderWebView) { self.parent = parent }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            render(webView)
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if action.navigationType == .linkActivated {
                if let url = action.request.url, Self.isWebURL(url) { parent.openLink(url) }
                return .cancel
            }
            if action.targetFrame?.isMainFrame == true, action.request.url?.isFileURL != true {
                return .cancel
            }
            return .allow
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let body = message.body as? [String: String] else { return }
            if body["type"] == "userScrolled" {
                parent.onUserScrolled?()
                return
            }
            guard let address = body["url"], let url = URL(string: address), Self.isWebURL(url) else { return }
            switch body["type"] {
            case "imageTap": parent.openImage(url)
            case "linkTap": parent.openLink(url)
            default: break
            }
        }

        func render(_ webView: WKWebView) {
            guard ready else { return }
            let old = rendered
            let current = parent
            let appearanceChanged = old?.appearance != current.appearance
            let bodyChanged = old?.html != current.html || old?.baseURL != current.baseURL
            let headerChanged = old?.title != current.title || old?.byline != current.byline
            let highlightsChanged = old?.highlights != current.highlights
            let translationChanged = bodyChanged || old?.translatedHTML != current.translatedHTML ||
                old?.translationMode != current.translationMode
            let highlightRequest = old?.scrollToHighlightRequest == current.scrollToHighlightRequest
                ? nil : current.scrollToHighlightRequest
            let clearSelection = old?.selectionClearRequest != current.selectionClearRequest
            guard appearanceChanged || bodyChanged || headerChanged || highlightsChanged || translationChanged ||
                    highlightRequest != nil || clearSelection else { return }
            rendered = current
            var script = ""
            var arguments: [String: Any] = [:]
            if appearanceChanged {
                script += "setAppearance(appearance);"
                arguments["appearance"] = current.appearance.arguments
            }
            if bodyChanged || headerChanged {
                script += "setDocument(article);"
                var article: [String: Any] = ["title": current.title, "byline": current.byline]
                if bodyChanged {
                    article["html"] = current.html
                    article["baseURL"] = current.baseURL?.absoluteString ?? ""
                    article["highlights"] = current.highlights.map(highlightArguments)
                }
                arguments["article"] = article
            }
            if !bodyChanged && highlightsChanged {
                script += "applyHighlights(highlights);"
                arguments["highlights"] = current.highlights.map(highlightArguments)
            }
            if translationChanged {
                script += "applyTranslation(translation, mode);"
                arguments["translation"] = current.translatedHTML ?? ""
                arguments["mode"] = current.translationMode.rawValue
            }
            if clearSelection { script += "clearSelection();" }
            if let highlightRequest {
                script += "return scrollToHighlight(target);"
                arguments["target"] = highlightArguments(highlightRequest.highlight)
            }
            webView.callAsyncJavaScript(script, arguments: arguments, in: nil, in: .page) { result in
                switch result {
                case let .failure(error): current.onError(error.localizedDescription)
                case let .success(value) where highlightRequest != nil && value as? Bool == false:
                    current.onError("在当前原文中找不到该高亮。")
                default: break
                }
            }
        }

        private func highlightArguments(_ highlight: EntryHighlight) -> [String: Any] {
            ["id": highlight.id, "quote": highlight.quote, "prefix": highlight.prefix, "suffix": highlight.suffix,
             "startOffset": highlight.startOffset.map { $0 as Any } ?? NSNull(),
             "endOffset": highlight.endOffset.map { $0 as Any } ?? NSNull()]
        }

        fileprivate static func isWebURL(_ url: URL) -> Bool {
            guard let scheme = url.scheme?.lowercased(), url.host != nil else { return false }
            return scheme == "http" || scheme == "https"
        }
    }
}

@MainActor
private final class ReaderImageHandler: NSObject, WKURLSchemeHandler {
    private let cache: ImageDiskCache?
    private var requests: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(cache: ImageDiskCache?) { self.cache = cache }

    func webView(_ webView: WKWebView, start request: WKURLSchemeTask) {
        guard let target = request.request.url,
              let address = URLComponents(url: target, resolvingAgainstBaseURL: false)?.queryItems?.first?.value,
              let url = URL(string: address), ReaderWebView.Coordinator.isWebURL(url) else {
            request.didFailWithError(URLError(.badURL))
            return
        }
        let id = ObjectIdentifier(request)
        requests[id] = Task {
            defer { requests[id] = nil }
            do {
                let data: Data
                let mime: String?
                if let cache {
                    guard let fetched = await cache.fetchAndCacheImage(for: url) else {
                        try Task.checkCancellation()
                        throw URLError(.cannotDecodeRawData)
                    }
                    data = fetched.data
                    mime = fetched.mimeType
                } else {
                    let limit = 25 * 1024 * 1024
                    let (bytes, result) = try await URLSession.shared.bytes(from: url)
                    defer { bytes.task.cancel() }
                    guard let http = result as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                          result.mimeType?.lowercased().hasPrefix("text/") != true else {
                        throw URLError(.badServerResponse)
                    }
                    guard result.expectedContentLength <= Int64(limit) else {
                        throw URLError(.dataLengthExceedsMaximum)
                    }
                    var downloaded = Data()
                    for try await byte in bytes {
                        downloaded.append(byte)
                        if downloaded.count > limit { break }
                    }
                    guard downloaded.count <= limit else { throw URLError(.dataLengthExceedsMaximum) }
                    data = downloaded
                    mime = result.mimeType
                }
                try Task.checkCancellation()
                request.didReceive(URLResponse(url: target, mimeType: mime, expectedContentLength: data.count,
                                               textEncodingName: nil))
                request.didReceive(data)
                request.didFinish()
            } catch {
                if !Task.isCancelled { request.didFailWithError(error) }
            }
        }
    }

    func webView(_ webView: WKWebView, stop request: WKURLSchemeTask) {
        requests.removeValue(forKey: ObjectIdentifier(request))?.cancel()
    }
}
