import SuhuiCore
import SwiftUI
import UIKit
import WebKit

final class SuhuiWKWebView: WKWebView {
    enum SelectionAction: String {
        case lookup = "查词 / 入本"
        case highlight = "高亮"
        case translate = "划词翻译"
        case correctTranslation = "纠正译法"
        case note = "记笔记"
    }

    struct SelectionAnchor: Sendable {
        let quote: String
        let prefix: String
        let suffix: String
        let startOffset: Int
        let endOffset: Int
        let paragraphText: String?
        let sentence: String
        let paragraph: String?
        let translation: String?
        let source: String
    }

    var vocabEnabled = false
    var onSelection: ((SelectionAction, SelectionAnchor) -> Void)?
    var onSelectionError: ((String) -> Void)?

    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        var pairs: [(SelectionAction, String)] = []
        if vocabEnabled {
            pairs.append((.lookup, "book.closed"))
        }
        pairs.append(contentsOf: [
            (.highlight, "highlighter"),
            (.translate, "translate"),
            (.correctTranslation, "character.book.closed"),
            (.note, "note.text"),
        ])
        let actions: [UIAction] = pairs.map { (action, icon) in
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
                  let prefix = data["prefix"] as? String,
                  let suffix = data["suffix"] as? String,
                  let start = data["startOffset"] as? Int,
                  let end = data["endOffset"] as? Int else {
                self?.onSelectionError?("无法定位选区，请在原文中重新选择。")
                return
            }
            let rawParagraph = (data["paragraphText"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let paragraphText = (rawParagraph?.isEmpty == false) ? rawParagraph : nil
            let sentence = (data["sentence"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let paragraph = (data["paragraph"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let translation = (data["translation"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let source = (data["source"] as? String) ?? "article"
            self?.onSelection?(
                action,
                .init(
                    quote: quote,
                    prefix: prefix,
                    suffix: suffix,
                    startOffset: start,
                    endOffset: end,
                    paragraphText: paragraphText,
                    sentence: (sentence?.isEmpty == false ? sentence! : quote),
                    paragraph: paragraph?.isEmpty == false ? paragraph : nil,
                    translation: translation?.isEmpty == false ? translation : nil,
                    source: source
                )
            )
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

    struct HighlightRequest: Equatable {
        let id = UUID()
        let highlight: EntryHighlight
    }

    struct VocabEchoTargetJS: Equatable, Sendable {
        let vocabId: String
        let surface: String
        let wordBounded: Bool
    }

    struct VocabTracebackRequest: Equatable, Sendable {
        let id = UUID()
        let context: VocabContext
    }

    struct XRepliesRenderState: Equatable, Sendable {
        let visible: Bool
        let loading: Bool
        let fetched: Bool
        let error: String?
        let replies: [XReplyItem]
    }

    struct SocialHeader: Equatable, Sendable {
        let authorName: String
        let authorHandle: String?
        let authorProfileURL: String?
        let avatarURL: String?
        let dateText: String
    }

    struct RawVocabEchoTap: Sendable {
        let vocabId: String
        let surface: String
        let quote: String
        let prefix: String
        let suffix: String
        let startOffset: Int?
        let endOffset: Int?
        let sentence: String
        let paragraph: String?
        let translation: String?
        let source: String
    }

    let title: String
    let translatedTitle: String?
    let rawTitle: String
    let byline: String
    let html: String
    let baseURL: URL?
    let media: [EntryMedia]
    let isSocialMedia: Bool
    let socialHeader: SocialHeader?
    let highlights: [EntryHighlight]
    let translatedHTML: String?
    let translationMode: ReaderPreferences.TranslationDisplayMode
    let translationLanguage: String
    let vocabEnabled: Bool
    let vocabEchoTargets: [VocabEchoTargetJS]
    let xRepliesState: XRepliesRenderState?
    let scrollToHighlightRequest: HighlightRequest?
    let scrollToVocabContextRequest: VocabTracebackRequest?
    let scrollToXRepliesRequest: UUID?
    let selectionClearRequest: UUID?
    let onSelection: (SuhuiWKWebView.SelectionAction, SuhuiWKWebView.SelectionAnchor) -> Void
    let appearance: Appearance
    let cache: ImageDiskCache?
    let openImage: (URL) -> Void
    let openLink: (URL) -> Void
    let onError: (String) -> Void
    var onUserScrolled: (() -> Void)? = nil
    var onVocabEchoTap: ((RawVocabEchoTap) -> Void)? = nil
    var onLoadXReplies: ((Bool) -> Void)? = nil
    var onCopyText: ((String) -> Void)? = nil
    var onDownloadVideo: ((URL) -> Void)? = nil

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> SuhuiWKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.userContentController.add(context.coordinator, name: "suhuiReader")
        config.setURLSchemeHandler(ReaderImageHandler(cache: cache), forURLScheme: "suhui-image")
        let webView = SuhuiWKWebView(frame: .zero, configuration: config)
        webView.vocabEnabled = vocabEnabled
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
        webView.vocabEnabled = vocabEnabled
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
            guard message.frameInfo.isMainFrame,
                  let body = message.body as? [String: Any],
                  let type = body["type"] as? String else { return }
            switch type {
            case "userScrolled":
                parent.onUserScrolled?()
            case "loadXReplies":
                let force = (body["force"] as? Bool) ?? false
                parent.onLoadXReplies?(force)
            case "copyText":
                if let text = body["text"] as? String, !text.isEmpty {
                    parent.onCopyText?(text)
                }
            case "vocabEchoTap":
                guard let vocabId = body["vocabId"] as? String,
                      let surface = body["surface"] as? String else { return }
                let quote = (body["quote"] as? String) ?? surface
                let prefix = (body["prefix"] as? String) ?? ""
                let suffix = (body["suffix"] as? String) ?? ""
                let rawStart = (body["startOffset"] as? NSNumber)?.intValue
                let rawEnd = (body["endOffset"] as? NSNumber)?.intValue
                let startOffset = rawStart.flatMap { $0 >= 0 ? $0 : nil }
                let endOffset = rawEnd.flatMap { $0 >= 0 ? $0 : nil }
                let sentence = ((body["sentence"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines))
                    .flatMap { $0.isEmpty ? nil : $0 } ?? surface
                let paragraph = ((body["paragraph"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines))
                    .flatMap { $0.isEmpty ? nil : $0 }
                let translation = ((body["translation"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines))
                    .flatMap { $0.isEmpty ? nil : $0 }
                let source = (body["source"] as? String) ?? "article"
                parent.onVocabEchoTap?(RawVocabEchoTap(
                    vocabId: vocabId,
                    surface: surface,
                    quote: quote,
                    prefix: prefix,
                    suffix: suffix,
                    startOffset: startOffset,
                    endOffset: endOffset,
                    sentence: sentence,
                    paragraph: paragraph,
                    translation: translation,
                    source: source
                ))
            case "imageTap":
                if let address = body["url"] as? String, let url = URL(string: address), Self.isWebURL(url) {
                    parent.openImage(url)
                }
            case "videoDownloadTap":
                if let address = body["url"] as? String, let url = URL(string: address), Self.isWebURL(url) {
                    parent.onDownloadVideo?(url)
                }
            case "linkTap":
                if let address = body["url"] as? String, let url = URL(string: address), Self.isWebURL(url) {
                    parent.openLink(url)
                }
            default:
                break
            }
        }

        func render(_ webView: WKWebView) {
            guard ready else { return }
            let old = rendered
            let current = parent
            let appearanceChanged = old?.appearance != current.appearance
            let bodyChanged = old?.html != current.html || old?.baseURL != current.baseURL
            let mediaChanged = bodyChanged || old?.media != current.media
            let headerChanged = old?.title != current.title || old?.translatedTitle != current.translatedTitle ||
                old?.rawTitle != current.rawTitle ||
                old?.byline != current.byline || old?.isSocialMedia != current.isSocialMedia ||
                old?.socialHeader != current.socialHeader
            let highlightsChanged = old?.highlights != current.highlights
            let translationChanged = bodyChanged || old?.translatedHTML != current.translatedHTML ||
                old?.translationMode != current.translationMode ||
                old?.translationLanguage != current.translationLanguage
            let vocabEchoesChanged = bodyChanged || old?.vocabEchoTargets != current.vocabEchoTargets
            let xRepliesChanged = bodyChanged || old?.xRepliesState != current.xRepliesState
            let highlightRequest = old?.scrollToHighlightRequest == current.scrollToHighlightRequest
                ? nil : current.scrollToHighlightRequest
            let tracebackRequest = old?.scrollToVocabContextRequest == current.scrollToVocabContextRequest
                ? nil : current.scrollToVocabContextRequest
            let scrollToReplies = old?.scrollToXRepliesRequest != current.scrollToXRepliesRequest
                && current.scrollToXRepliesRequest != nil
            let clearSelection = old?.selectionClearRequest != current.selectionClearRequest

            guard appearanceChanged || bodyChanged || mediaChanged || headerChanged || highlightsChanged ||
                    translationChanged || vocabEchoesChanged || xRepliesChanged || highlightRequest != nil ||
                    tracebackRequest != nil || scrollToReplies || clearSelection else { return }

            rendered = current
            var script = ""
            var arguments: [String: Any] = [:]

            if appearanceChanged {
                script += "setAppearance(appearance);"
                arguments["appearance"] = current.appearance.arguments
            }
            if bodyChanged || headerChanged || mediaChanged {
                script += "setDocument(article);"
                var article: [String: Any] = [
                    "title": current.title,
                    "translatedTitle": current.translatedTitle ?? "",
                    "translationMode": current.translationMode.rawValue,
                    "translationLang": current.translationLanguage,
                    "rawTitle": current.rawTitle,
                    "byline": current.byline,
                    "isSocialMedia": current.isSocialMedia,
                ]
                if let socialHeader = current.socialHeader {
                    article["socialHeader"] = socialHeaderArguments(socialHeader)
                } else {
                    article["socialHeader"] = NSNull()
                }
                if mediaChanged {
                    article["media"] = current.media.map(mediaArguments)
                }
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
                script += "applyTranslation(translation, mode, lang);"
                arguments["translation"] = current.translatedHTML ?? ""
                arguments["mode"] = current.translationMode.rawValue
                arguments["lang"] = current.translationLanguage
            }
            if xRepliesChanged {
                script += "setXReplies(xReplies);"
                arguments["xReplies"] = current.xRepliesState.map(xRepliesArguments) ?? NSNull()
            }
            if vocabEchoesChanged {
                script += "applyVocabEchoes(vocabEchoes);"
                arguments["vocabEchoes"] = current.vocabEchoTargets.map { target -> [String: Any] in
                    [
                        "vocabId": target.vocabId,
                        "surface": target.surface,
                        "wordBounded": target.wordBounded,
                    ]
                }
            }
            if clearSelection { script += "clearSelection();" }
            if scrollToReplies { script += "scrollToXReplies();" }
            if let highlightRequest {
                script += "return scrollToHighlight(target);"
                arguments["target"] = highlightArguments(highlightRequest.highlight)
            } else if let tracebackRequest {
                script += "return scrollToVocabContext(tracebackTarget);"
                arguments["tracebackTarget"] = vocabContextArguments(tracebackRequest.context)
            }

            webView.callAsyncJavaScript(script, arguments: arguments, in: nil, in: .page) { result in
                switch result {
                case let .failure(error): current.onError(error.localizedDescription)
                case let .success(value) where highlightRequest != nil && value as? Bool == false:
                    current.onError("在当前原文中找不到该高亮。")
                case let .success(value) where tracebackRequest != nil && value as? Bool == false:
                    current.onError("在当前原文中未能精确定位该例句。")
                default: break
                }
            }
        }

        private func highlightArguments(_ highlight: EntryHighlight) -> [String: Any] {
            ["id": highlight.id, "quote": highlight.quote, "prefix": highlight.prefix, "suffix": highlight.suffix,
             "startOffset": highlight.startOffset.map { $0 as Any } ?? NSNull(),
             "endOffset": highlight.endOffset.map { $0 as Any } ?? NSNull()]
        }

        private func mediaArguments(_ item: EntryMedia) -> [String: Any] {
            var dict: [String: Any] = [
                "url": item.url,
                "type": item.type,
            ]
            if let preview = item.previewImageUrl {
                dict["preview_image_url"] = preview
            }
            if let width = item.width {
                dict["width"] = width
            }
            if let height = item.height {
                dict["height"] = height
            }
            return dict
        }

        private func socialHeaderArguments(_ header: SocialHeader) -> [String: Any] {
            var dict: [String: Any] = [
                "authorName": header.authorName,
                "dateText": header.dateText,
            ]
            if let handle = header.authorHandle {
                dict["authorHandle"] = handle
            }
            if let profileURL = header.authorProfileURL {
                dict["authorProfileURL"] = profileURL
            }
            if let avatarURL = header.avatarURL {
                dict["avatarURL"] = avatarURL
            }
            return dict
        }

        private func vocabContextArguments(_ context: VocabContext) -> [String: Any] {
            [
                "source": context.source.rawValue,
                "sentence": context.sentence,
                "quote": context.quote,
                "prefix": context.prefix,
                "suffix": context.suffix,
                "startOffset": context.startOffset.map { $0 as Any } ?? NSNull(),
                "endOffset": context.endOffset.map { $0 as Any } ?? NSNull(),
            ]
        }

        private func xRepliesArguments(_ state: XRepliesRenderState) -> [String: Any] {
            let now = Date()
            let calendar = Calendar.current
            let mappedReplies: [[String: Any]] = state.replies.map { reply in
                let mappedMedia: [[String: Any]] = reply.media.map { item in
                    var dict: [String: Any] = ["url": item.url, "type": item.type]
                    if let preview = item.previewImageUrl {
                        dict["previewImageUrl"] = preview
                    }
                    return dict
                }
                var dict: [String: Any] = [
                    "id": reply.id,
                    "authorName": reply.authorName,
                    "authorHandle": reply.authorHandle,
                    "contentHtml": reply.contentHtml,
                    "likeCount": reply.likeCount,
                    "replyCount": reply.replyCount,
                    "relativeTime": reply.publishedAt > 0
                        ? conciseRelativeTime(reply.publishedAt, now: now, calendar: calendar)
                        : "",
                    "media": mappedMedia,
                ]
                if let parentId = reply.parentId { dict["parentId"] = parentId }
                if let avatar = reply.authorAvatar { dict["authorAvatar"] = avatar }
                return dict
            }
            var result: [String: Any] = [
                "visible": state.visible,
                "loading": state.loading,
                "fetched": state.fetched,
                "replies": mappedReplies,
            ]
            if let error = state.error { result["error"] = error }
            return result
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
