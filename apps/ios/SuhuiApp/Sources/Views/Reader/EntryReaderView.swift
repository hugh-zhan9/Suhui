import SuhuiCore
import SwiftUI
import UIKit

@MainActor
struct EntryReaderView: View {
    @Environment(AppState.self) private var state
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss
    @State private var entryID: String
    let navigationIDs: [String]
    @State private var excludedNavIDs: Set<String> = []
    @State private var initialHighlightID: String?
    @State private var initialVocabContext: VocabContext?
    @State private var detail: EntryDetail?
    @State private var isRead = false
    @State private var manuallyKeptUnread = false
    @State private var updatingReadState = false
    @State private var annotations = EntryAnnotations(notes: [], highlights: [])
    @State private var showingNotes = false
    @State private var initialNote = ""
    @State private var scrollRequest: ReaderWebView.HighlightRequest?
    @State private var vocabTracebackRequest: ReaderWebView.VocabTracebackRequest?
    @State private var pendingVocabTraceback: VocabContext?
    @State private var scrollToXRepliesRequest: UUID?
    @State private var selectionClearRequest: UUID?
    @State private var vocabEchoTargets: [ReaderWebView.VocabEchoTargetJS] = []
    @State private var vocabLookupContext: VocabSelectionContext?
    @State private var vocabEchoTap: VocabEchoTapPayload?
    @State private var xReplies: [XReplyItem] = []
    @State private var xRepliesFetched = false
    @State private var xRepliesLoading = false
    @State private var xRepliesCacheTask: Task<Void, Never>?
    @State private var xRepliesError: String?
    @State private var xLoginAccount: XAccountItem?
    @State private var showingXBlockDialog = false
    @State private var isBlockingXUser = false
    @State private var blockedXKeys: Set<String> = []
    @State private var copiedToast: String?
    @State private var copiedToastTask: Task<Void, Never>?
    @State private var language: TranslationLanguage?
    @State private var mode: ReaderPreferences.TranslationDisplayMode?
    @State private var translation: PersistedEntryTranslation?
    @State private var showTranslation = true
    private struct TranslationContext: Equatable {
        let entry: String
        let language: TranslationLanguage
        let target: TranslationTarget
        let session: UUID
        let mode: TranslationExecutionMode
    }

    private var translationContext: TranslationContext {
        .init(entry: entryID, language: selectedLanguage, target: target, session: state.sessionID,
              mode: state.localTranslationConfig.executionMode)
    }

    private struct SelectionRetry {
        let term: String
        let paragraph: String?
    }

    @MainActor
    private final class TranslationRun {
        let id = UUID().uuidString
        let context: TranslationContext
        let userInitiated: Bool
        let previous: PersistedEntryTranslation?
        let requireChange: Bool
        var enteredBackground = false
        var paused = false
        var failures: [Error] = []
        var writeError: String?
        var serverProgress: PersistedEntryTranslation?

        init(context: TranslationContext, userInitiated: Bool, previous: PersistedEntryTranslation?, requireChange: Bool) {
            self.context = context
            self.userInitiated = userInitiated
            self.previous = previous
            self.requireChange = requireChange
        }
    }

    @State private var activeRun: TranslationRun?
    @State private var pendingResume: TranslationRun?
    @State private var serverWait: TranslationRun?
    @State private var retrySelection: SelectionRetry?
    @State private var pausedTranslation = false
    @State private var serverLookup: Task<Void, Never>?
    @State private var translationTask: Task<Void, Never>?
    @State private var translateNewLanguage = false
    @State private var translationError: String?
    @State private var translationNotice: String?
    @State private var showingTranslationConfig = false
    @State private var correctionDraft: CorrectionDraft?
    @State private var selectedQuote: String?
    @State private var selectedParagraphText: String?
    @State private var selectedTranslation: String?
    @State private var selectionRequest: UUID?

    private struct CorrectionDraft: Identifiable {
        let id = UUID()
        let quote: String
        let paragraphText: String?
    }

    private enum Choice {
        case automatic, rss, full
    }

    private var target: TranslationTarget { showingFullText ? .readabilityContent : .content }
    private var selectedLanguage: TranslationLanguage { language ?? state.preferences.defaultTranslationLanguage }
    private var translationMode: ReaderPreferences.TranslationDisplayMode { mode ?? state.preferences.translationDisplayMode }
    private var translatedHTML: String? {
        guard translation?.entryId == entryID, translation?.language == selectedLanguage else { return nil }
        return showingFullText ? translation?.readabilityContent : translation?.content
    }
    @State private var fullText: String?
    @State private var showingFullText = false
    @State private var hasScrolledCurrentEntry = false
    @State private var fullTextReadyBanner = false
    @State private var loading = true
    @State private var choice: Choice = .automatic
    @State private var extractionID: UUID?
    @State private var pendingHighlight: EntryHighlight?
    @State private var showingAppearance = false
    @State private var presentedURL: PresentedURL?
    @State private var downloadingVideo = false
    @State private var videoDownloadTask: Task<Void, Never>?
    @State private var downloadedVideoFile: DownloadedVideoFile?
    @State private var error: String?

    private struct DownloadedVideoFile: Identifiable {
        let id = UUID()
        let fileURL: URL
    }

    private var wantsFull: Bool {
        showingFullText || choice == .full
    }

    private var hasReadableBody: Bool {
        fullText != nil || detail?.content?.allSatisfy(\.isWhitespace) == false ||
            detail?.description?.allSatisfy(\.isWhitespace) == false
    }

    private var shouldAutoMarkRead: Bool {
        state.preferences.autoMarkReadOnOpen && hasReadableBody && !isRead && !manuallyKeptUnread
    }

    private enum PresentedURL: Identifiable {
        case image(URL), link(URL)
        var id: URL {
            switch self { case let .image(url), let .link(url): url }
        }
    }

    init(
        entryID: String,
        navigationIDs: [String] = [],
        initialHighlightID: String? = nil,
        initialVocabContext: VocabContext? = nil
    ) {
        _entryID = State(initialValue: entryID)
        self.navigationIDs = navigationIDs
        _initialHighlightID = State(initialValue: initialHighlightID)
        _initialVocabContext = State(initialValue: initialVocabContext)
    }

    private static let xWebHosts: Set<String> = [
        "x.com", "www.x.com", "mobile.x.com",
        "twitter.com", "www.twitter.com", "mobile.twitter.com",
    ]

    private static func isXWebURL(_ raw: String?) -> Bool {
        guard let address = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              let host = URL(string: address)?.host?.lowercased() else {
            return false
        }
        return xWebHosts.contains(host)
    }

    private static func extractXHandle(from raw: String?) -> String? {
        guard let address = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              let url = URL(string: address),
              let host = url.host?.lowercased(),
              xWebHosts.contains(host) else {
            return nil
        }
        let segments = url.pathComponents.filter { $0 != "/" && !$0.isEmpty }
        guard let first = segments.first,
              XSourceURL.normalizeHandle(first) != nil else {
            return nil
        }
        return first
    }

    private var entryXAccount: XAccountItem? {
        let feed = detail?.feedId.flatMap { state.feedsById[$0] }
        if let parsed = XSourceURL.parse(feed?.url), parsed.kind != .user {
            let targetToken = XSourceURL.normalizeAccountId(parsed.accountId) ?? state.legacyDefaultXAccountToken
            return state.visibleXAccounts.first { XSourceURL.normalizeAccountId($0.accountId) == targetToken }
        }
        return state.visibleConnectedXAccounts.isEmpty ? state.visibleXAccountsNeedingReauth.first : nil
    }

    private var xBlockTargetHandle: String? {
        guard isXEntry, let detail else { return nil }
        let feed = detail.feedId.flatMap { state.feedsById[$0] }
        let handleFromFeed: String? = {
            guard let feed else { return nil }
            if case let .user(handle) = XSourceURL.parse(feed.url) { return handle }
            return nil
        }()
        let raw = Self.extractXHandle(from: detail.authorUrl)
            ?? Self.extractXHandle(from: detail.url)
            ?? handleFromFeed
        return raw.flatMap(XSourceURL.normalizeHandle)
    }

    private var boundXFeedAccountId: String? {
        let feed = detail?.feedId.flatMap { state.feedsById[$0] }
        guard let parsed = XSourceURL.parse(feed?.url), parsed.kind != .user else { return nil }
        return XSourceURL.normalizeAccountId(parsed.accountId) ?? state.legacyDefaultXAccountToken
    }

    private var eligibleXBlockAccounts: [XAccountItem] {
        guard let handle = xBlockTargetHandle else { return [] }
        let isNotSelf: (XAccountItem) -> Bool = { acct in
            guard let own = acct.userHandle.flatMap(XSourceURL.normalizeHandle) else { return true }
            return own != handle
        }
        if let boundId = boundXFeedAccountId {
            return state.visibleXAccounts.filter {
                XSourceURL.normalizeAccountId($0.accountId) == boundId && !$0.state.needsReauth && isNotSelf($0)
            }
        }
        return state.visibleConnectedXAccounts.filter(isNotSelf)
    }

    private func isBlockedInSession(handle: String, accountId: String?) -> Bool {
        blockedXKeys.contains("\(accountId?.lowercased() ?? "__default__"):\(handle.lowercased())")
    }

    private var isXEntry: Bool {
        guard let detail else { return false }
        if detail.id.lowercased().hasPrefix("x:") { return true }
        if Self.isXWebURL(detail.url) || Self.isXWebURL(detail.authorUrl) {
            return true
        }
        if let feedId = detail.feedId {
            if let feed = state.feedsById[feedId], XSourceURL.isXSourceURL(feed.url) {
                return true
            }
            if state.subscriptions.contains(where: { $0.feedId == feedId && $0.view == 1 }) {
                return true
            }
        }
        return false
    }

    private func rawReaderTitle(_ detail: EntryDetail) -> String {
        decodeHTMLEntities(detail.title ?? "").subscriptionField ?? ""
    }

    private func socialAuthorHeader(_ detail: EntryDetail) -> ReaderWebView.SocialHeader? {
        guard isXEntry else { return nil }
        let feed = detail.feedId.flatMap { state.feedsById[$0] }
        let feedName = state.displayFeedName(feedId: detail.feedId)
        let handleFromFeed: String? = {
            guard let feed else { return nil }
            if case let .user(handle) = XSourceURL.parse(feed.url) { return handle }
            return nil
        }()
        let handle = Self.extractXHandle(from: detail.authorUrl)
            ?? Self.extractXHandle(from: detail.url)
            ?? handleFromFeed
        let authorName = decodeHTMLEntities(detail.author ?? "").subscriptionField
            ?? handle.map { "@\($0)" }
            ?? feedName
        let dateText = detail.publishedAt > 0
            ? Date(timeIntervalSince1970: Double(detail.publishedAt) / 1_000)
                .formatted(date: .abbreviated, time: .shortened)
            : ""
        let avatarURL: String? = {
            guard let feed else { return nil }
            if XSourceURL.isXSourceURL(feed.url) {
                guard case let .user(feedHandle) = XSourceURL.parse(feed.url) else { return nil }
                if let handle, handle.lowercased() != feedHandle.lowercased() { return nil }
                return resolvedWebURL(feed.image, relativeTo: feed.siteUrl, feed.url)?.absoluteString
            }
            return resolvedWebURL(feed.image, relativeTo: feed.siteUrl, feed.url)?.absoluteString
        }()
        let profileURL: String? = {
            if let raw = detail.authorUrl, let url = resolvedWebURL(raw) {
                return url.absoluteString
            }
            if let handle {
                return "https://x.com/\(handle)"
            }
            return nil
        }()
        return .init(
            authorName: authorName,
            authorHandle: handle,
            authorProfileURL: profileURL,
            avatarURL: avatarURL,
            dateText: dateText
        )
    }

    private var activeHTML: String {
        guard let detail else { return "" }
        if showingFullText { return fullText ?? "" }
        return (detail.content?.allSatisfy(\.isWhitespace) == false ? detail.content : detail.description) ?? ""
    }

    private var downloadableVideoURLs: [URL] {
        guard let detail else { return [] }
        var seen = Set<String>()
        var urls: [URL] = []
        let base = originalURL
        func appendCandidate(_ raw: String?) {
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty,
                  let resolved = URL(string: trimmed, relativeTo: base)?.absoluteURL,
                  let scheme = resolved.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  let host = resolved.host?.lowercased() else {
                return
            }
            let embedHosts = ["youtu.be", "youtube.com", "youtube-nocookie.com", "bilibili.com"]
            let isEmbedPage = embedHosts.contains(where: { host == $0 || host.hasSuffix(".\($0)") })
                && !["mp4", "m4v", "webm", "mov", "ogv"].contains(resolved.pathExtension.lowercased())
            guard !isEmbedPage, resolved.pathExtension.lowercased() != "m3u8" else { return }
            let key = resolved.absoluteString
            if seen.insert(key).inserted {
                urls.append(resolved)
            }
        }

        let html = activeHTML
        if !html.isEmpty {
            let pattern = #"<(?:video|source)\b[^>]*\bsrc\s*=\s*["']([^"']+)["']"#
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                let nsHTML = html as NSString
                for match in regex.matches(in: html, range: NSRange(location: 0, length: nsHTML.length))
                where match.numberOfRanges > 1 {
                    let raw = decodeHTMLEntities(nsHTML.substring(with: match.range(at: 1)))
                    appendCandidate(raw)
                }
            }
        }
        for item in detail.media ?? [] {
            let kind = item.type.lowercased()
            if kind == "video" || kind == "animated_gif" {
                appendCandidate(item.url)
            }
        }
        return urls
    }

    private var vocabEchoTaskKey: String {
        "\(state.preferences.vocabEnabled)|\(entryID)|\(showingFullText)|\(activeHTML.count)|\(xReplies.count)|\(state.vocabRevision)|\(state.isEnglishDictionaryInstalled)"
    }

    private var originalURL: URL? {
        guard let address = detail?.url, let url = URL(string: address),
              let scheme = url.scheme, ["http", "https"].contains(scheme.lowercased()),
              url.host?.isEmpty == false else {
            return nil
        }
        return url
    }

    private var theme: ReaderPreferences.Theme {
        let preferred = state.preferences.theme
        return preferred == .system ? (colorScheme == .dark ? .dark : .light) : preferred
    }

    private func readerTranslatedTitle(_ detail: EntryDetail) -> String? {
        guard showTranslation,
              translation?.entryId == detail.id,
              translation?.language == selectedLanguage,
              let raw = translation?.title,
              let translated = decodeHTMLEntities(raw).subscriptionField else {
            return nil
        }
        let original = displayTitle(detail.title)
        guard translated != original else { return nil }
        return translated
    }

    var body: some View {
        if state.isFeedHidden(detail?.feedId) {
            ContentUnavailableView("无法打开文章", systemImage: "doc.text")
        } else {
            readerContent
        }
    }

    private var readerContent: some View {
        Group {
            if let detail {
                ReaderWebView(
                    title: displayTitle(detail.title),
                    translatedTitle: readerTranslatedTitle(detail),
                    rawTitle: rawReaderTitle(detail),
                    byline: byline(detail),
                    html: activeHTML,
                    baseURL: originalURL,
                    media: detail.media ?? [],
                    isSocialMedia: isXEntry,
                    socialHeader: socialAuthorHeader(detail),
                    highlights: annotations.highlights.filter {
                        $0.source == (showingFullText ? "readability" : "rss") && $0.status == "active"
                    },
                    translatedHTML: showTranslation ? translatedHTML : nil,
                    translationMode: translationMode,
                    translationLanguage: selectedLanguage.rawValue,
                    vocabEnabled: state.preferences.vocabEnabled,
                    vocabEchoTargets: state.preferences.vocabEnabled ? vocabEchoTargets : [],
                    xRepliesState: isXEntry ? .init(
                        visible: true,
                        loading: xRepliesLoading,
                        fetched: xRepliesFetched,
                        error: xRepliesError,
                        replies: xReplies
                    ) : nil,
                    scrollToHighlightRequest: scrollRequest,
                    scrollToVocabContextRequest: vocabTracebackRequest,
                    scrollToXRepliesRequest: scrollToXRepliesRequest,
                    selectionClearRequest: selectionClearRequest,
                    onSelection: handleSelection,
                    appearance: .init(
                        font: state.preferences.fontFamily,
                        size: state.preferences.fontSize,
                        lineHeight: state.preferences.lineHeight,
                        theme: theme,
                        palette: state.preferences.palette
                    ),
                    cache: state.imageCache,
                    openImage: { presentedURL = .image($0) },
                    openLink: { presentedURL = .link($0) },
                    onError: { error = $0 },
                    onUserScrolled: { hasScrolledCurrentEntry = true },
                    onVocabEchoTap: { raw in
                        let ctxSource: VocabContextSource = raw.source == "x_reply"
                            ? .xReply
                            : (showingFullText ? .readability : .rss)
                        vocabEchoTap = VocabEchoTapPayload(
                            vocabId: raw.vocabId,
                            surface: raw.surface,
                            entryId: entryID,
                            source: ctxSource,
                            sentence: raw.sentence,
                            paragraph: raw.paragraph,
                            translation: raw.translation,
                            quote: raw.quote,
                            prefix: raw.prefix,
                            suffix: raw.suffix,
                            startOffset: raw.startOffset,
                            endOffset: raw.endOffset
                        )
                    },
                    onLoadXReplies: { force in
                        Task { await loadXReplies(force: force) }
                    },
                    onCopyText: { text in
                        UIPasteboard.general.string = text
                        showCopiedToast("已复制回复内容")
                    },
                    onDownloadVideo: { url in
                        startVideoDownload(url)
                    }
                )
                .id(entryID)
                .safeAreaInset(edge: .top, spacing: 0) {
                    if !state.canUseServer, detail.content?.isEmpty != false, fullText == nil {
                        Text("正文尚未离线缓存，当前仅显示摘要")
                            .font(.footnote)
                            .frame(maxWidth: .infinity)
                            .padding(8)
                            .background(.regularMaterial)
                    }
                }
            } else if loading {
                ProgressView("正在载入文章")
            } else {
                ContentUnavailableView("无法打开文章", systemImage: "doc.text",
                                       description: Text(error ?? "此文章尚未缓存。"))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme == .dark ? Color(white: 0.09) : theme == .sepia ?
                    Color(red: 0.98, green: 0.94, blue: 0.87) : Color(white: 0.99))
        .navigationTitle("阅读")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                if let detail {
                    let title = state.displayFeedName(feedId: detail.feedId)
                    let feed = detail.feedId.flatMap { state.feedsById[$0] }
                    HStack(spacing: 5) {
                        FeedAvatarView(feed: feed, title: title, size: 18)
                        Text(title).font(.subheadline).lineLimit(1)
                    }
                }
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button("上一篇", systemImage: "chevron.up") { move(-1) }.disabled(neighbor(-1) == nil)
                Button("下一篇", systemImage: "chevron.down") { move(1) }.disabled(neighbor(1) == nil)
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                if extractionID != nil || (loading && choice == .full && fullText == nil) {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text(choice == .rss ? "正在缓存全文" : "正在提取全文")
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 5)
                    .background(.regularMaterial)
                }
                if fullTextReadyBanner {
                    HStack(spacing: 8) {
                        Button("全文已就绪，点击切换") { selectSource(full: true, remember: true) }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button("关闭全文提示", systemImage: "xmark") { fullTextReadyBanner = false }
                            .labelStyle(.iconOnly)
                    }
                    .font(.footnote)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(.regularMaterial)
                }
                if detail != nil { translationStatus }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                if downloadingVideo {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("正在下载视频…")
                            .font(.footnote.weight(.medium))
                        Button("取消") {
                            cancelVideoDownload()
                        }
                        .font(.footnote.weight(.semibold))
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.regularMaterial, in: .capsule)
                    .padding(.bottom, 6)
                }
                if let copiedToast {
                    Label(copiedToast, systemImage: "checkmark.circle.fill")
                        .font(.footnote.weight(.medium))
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(.regularMaterial, in: .capsule)
                        .padding(.bottom, 6)
                }
                if let selectedQuote { selectionCard(quote: selectedQuote) }
                if detail != nil {
                    readerToolbar
                        .padding(.horizontal, 4)
                        .padding(.vertical, 5)
                        .background(.regularMaterial)
                }
            }
        }
        .sheet(isPresented: $showingNotes) {
            EntryNotesSheet(entryID: entryID, initialNote: initialNote) { highlight in
                if highlight.source == "readability" && fullText == nil && state.preferences.autoReadabilityMode == .manual {
                    error = "请先点击「提取全文」，再定位高亮。"
                    return
                }
                locate(highlight)
            }
        }
        .sheet(isPresented: $showingAppearance) { ReaderAppearanceSheet(preferences: state.preferences) }
        .sheet(isPresented: $showingTranslationConfig) {
            NavigationStack {
                TranslationConfigView(isPresentedInSheet: true)
            }
        }
        .sheet(item: $correctionDraft) { draft in
            NavigationStack {
                TranslationCorrectionSheet(
                    initialSource: draft.quote,
                    selectedParagraphText: draft.paragraphText,
                    language: selectedLanguage,
                    feedId: detail?.feedId,
                    feedName: detail.map { state.displayFeedName(feedId: $0.feedId) },
                    category: state.subscriptionCategory(feedId: detail?.feedId),
                    hasExistingTranslation: translatedHTML != nil,
                    onApply: { input, shouldRetranslate in
                        try await saveCorrectionAndRetranslate(
                            input: input,
                            paragraphText: draft.paragraphText,
                            retranslate: shouldRetranslate
                        )
                    }
                )
            }
        }
        .sheet(item: $xLoginAccount) { account in
            XLoginSheet(targetAccountId: account.accountId, targetAccountHandle: account.userHandle)
        }
        .sheet(item: $vocabLookupContext) { ctx in
            VocabLookupSheet(context: ctx)
        }
        .sheet(item: $vocabEchoTap) { payload in
            VocabEchoPopoverSheet(payload: payload)
        }
        .sheet(item: $presentedURL) { item in
            switch item {
            case let .image(url): ImageLightboxView(url: url, cache: state.imageCache)
            case let .link(url): SafariView(url: url).ignoresSafeArea()
            }
        }
        .sheet(item: $downloadedVideoFile, onDismiss: cleanupDownloadedVideoFile) { item in
            VideoActivitySheet(fileURL: item.fileURL)
                .ignoresSafeArea()
        }
        .alert("阅读提示", isPresented: Binding(
            get: { detail != nil && error != nil }, set: { if !$0 { error = nil } }
        )) {
            Button("好", role: .cancel) {}
        } message: { Text(error ?? "") }
        .confirmationDialog(
            xBlockTargetHandle.map { "确认拉黑 @\($0)？" } ?? "确认拉黑？",
            isPresented: $showingXBlockDialog,
            titleVisibility: .visible
        ) {
            if let handle = xBlockTargetHandle {
                let unblocked = eligibleXBlockAccounts.filter { !isBlockedInSession(handle: handle, accountId: $0.accountId) }
                if unblocked.count > 1 && boundXFeedAccountId == nil {
                    ForEach(unblocked) { acct in
                        Button("使用 \(acct.displayHandle) 拉黑 @\(handle)", role: .destructive) {
                            Task { await performXBlock(handle: handle, account: acct) }
                        }
                    }
                } else if let acct = unblocked.first {
                    Button("确认拉黑 @\(handle)", role: .destructive) {
                        Task { await performXBlock(handle: handle, account: acct) }
                    }
                } else if boundXFeedAccountId == nil && state.visibleXAccounts.isEmpty {
                    Button("确认拉黑 @\(handle)", role: .destructive) {
                        Task { await performXBlock(handle: handle, account: nil) }
                    }
                }
            }
            Button("取消", role: .cancel) {}
        } message: {
            if let handle = xBlockTargetHandle {
                let acctTag: String = {
                    if eligibleXBlockAccounts.count == 1, let only = eligibleXBlockAccounts.first {
                        return "（账号 \(only.displayHandle)）"
                    }
                    return ""
                }()
                Text("将在 X\(acctTag) 中彻底拉黑 @\(handle) 并断开关注关系，后续不再推荐 TA 的内容；同时立即清理本地未收藏且无笔记高亮的该博主推文。")
            }
        }
        .task(id: entryID) { [entryID] in await load(entryID) }
        .task(id: shouldAutoMarkRead ? entryID : nil) { [entryID, session = state.sessionID] in
            guard shouldAutoMarkRead else { return }
            do { try await Task.sleep(for: .milliseconds(450)) } catch { return }
            guard !Task.isCancelled, session == state.sessionID, entryID == self.entryID,
                  shouldAutoMarkRead else { return }
            await setRead(true, id: entryID)
        }
        .task(id: extractionID) { [extractionID, entryID, session = state.sessionID] in
            if let extractionID {
                await extract(extractionID, id: entryID, session: session)
            }
        }
        .task(id: state.dataRevision) {
            do { try await loadAnnotations(entryID) } catch { state.report(error) }
        }
        .task(id: vocabEchoTaskKey) {
            await computeVocabEchoTargets()
        }
        .onChange(of: state.sessionID) { _, _ in resetTranslation() }
        .onChange(of: state.localTranslationConfig.executionMode) { _, _ in resetTranslation() }
        .onChange(of: selectedLanguage) { _, _ in resetTranslation() }
        .task(id: [detail?.id ?? "", selectedLanguage.rawValue, target.rawValue, state.sessionID.uuidString,
                   state.localTranslationConfig.executionMode.rawValue, String(state.canUseServer)]) {
            if detail != nil {
                let startIfMissing = translateNewLanguage
                translateNewLanguage = false
                await restoreTranslation(startIfMissing: startIfMissing)
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { activeRun?.enteredBackground = true }
            if phase == .active {
                resumeIfReady()
                checkServerResult()
            }
        }
        .onChange(of: state.isOnline) { _, online in
            if online { resumeIfReady() }
        }
        .onChange(of: state.sseConnected) { _, connected in
            if connected { checkServerResult() }
        }
        .onChange(of: state.latestTranslationProgress) { _, progress in
            if let progress { receiveServerProgress(progress) }
        }
        .onChange(of: showingTranslationConfig) { wasPresented, isPresented in
            if wasPresented && !isPresented &&
                state.localTranslationConfig.executionMode == .local &&
                state.localTranslationConfig.isLocallyConfigured &&
                translationError != nil {
                translationError = nil
            }
        }
        .onDisappear {
            xRepliesCacheTask?.cancel()
            xRepliesCacheTask = nil
            cancelTranslation()
            copiedToastTask?.cancel()
            copiedToastTask = nil
            cancelVideoDownload()
            cleanupDownloadedVideoFile()
        }
    }

    private var readerToolbar: some View {
        let p = state.preferences.palette
        return HStack(spacing: 0) {
            if isXEntry {
                tool(xReplies.isEmpty ? "展开热门回复" : "热门回复", icon: "bubble.left.and.bubble.right") {
                    if !xRepliesFetched && xReplies.isEmpty && !xRepliesLoading {
                        Task {
                            await loadXReplies(force: false)
                            scrollToXRepliesRequest = UUID()
                        }
                    } else {
                        scrollToXRepliesRequest = UUID()
                    }
                }
                .overlay(alignment: .topTrailing) {
                    if !xReplies.isEmpty {
                        Text(xReplies.count.formatted()).font(.system(size: 10, weight: .semibold))
                            .padding(.horizontal, 5).padding(.vertical, 2)
                            .foregroundStyle(.primary).background(p.accent.opacity(0.22), in: .capsule)
                            .allowsHitTesting(false).accessibilityLabel("\(xReplies.count) 条热门回复")
                    }
                }
            } else {
                tool(wantsFull ? "订阅原文" : "提取全文", icon: showingFullText ? "doc.plaintext.fill" : "doc.plaintext") {
                    selectSource(full: !wantsFull, remember: true)
                }
            }
            if translatedHTML != nil {
                Menu { translationMenu } label: { toolbarIcon("globe") }
                    .accessibilityLabel("翻译")
            } else {
                tool("翻译", icon: "globe") { startTranslation() }
                    .disabled(activeRun != nil)
                    .contextMenu { translationMenu }
            }
            tool("笔记与高亮", icon: "note.text") {
                initialNote = ""
                showingNotes = true
            }
            .overlay(alignment: .topTrailing) {
                let count = annotations.notes.count + annotations.highlights.count
                if count > 0 {
                    Text(count.formatted()).font(.system(size: 10, weight: .semibold))
                        .padding(.horizontal, 5).padding(.vertical, 2)
                        .foregroundStyle(.primary).background(p.accent.opacity(0.22), in: .capsule)
                        .allowsHitTesting(false).accessibilityLabel("\(count) 项标注")
                }
            }
            tool(state.collections.contains(entryID) ? "取消收藏" : "收藏",
                 icon: state.collections.contains(entryID) ? "star.fill" : "star") {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                let id = entryID
                let feedID = detail?.feedId
                let view = state.subscriptions.first { $0.feedId == feedID }?.view ?? 0
                Task { await state.toggleStar(entryId: id, feedId: feedID, view: view) }
            }
            .tint(state.collections.contains(entryID) ? p.ornament : p.accent)
            tool("外观排版", icon: "textformat.size") { showingAppearance = true }
            Menu {
                Button(isRead ? "标为未读" : "标为已读", systemImage: isRead ? "envelope" : "envelope.open") {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    let id = entryID
                    let read = !isRead
                    if !read { manuallyKeptUnread = true }
                    Task { await setRead(read, id: id) }
                }
                .disabled(updatingReadState)
                if state.isQueued(entryID) {
                    Button("完成稍后读", systemImage: "checkmark.circle") {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        let id = entryID
                        Task { await state.completeReadingQueue(entryId: id) }
                    }
                }
                Button(state.isQueued(entryID) ? "移出稍后读" : "稍后读", systemImage: "clock") {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    let id = entryID
                    Task { await state.toggleReadingQueue(entryId: id) }
                }
                Divider()
                if isXEntry {
                    Button(wantsFull ? "切换订阅原文" : "尝试提取网页全文", systemImage: "doc.plaintext") {
                        selectSource(full: !wantsFull, remember: true)
                    }
                    Button("展开 / 刷新热门回复", systemImage: "bubble.left.and.bubble.right") {
                        Task {
                            await loadXReplies(force: xRepliesFetched)
                            scrollToXRepliesRequest = UUID()
                        }
                    }
                    if let account = entryXAccount, account.state.needsReauth {
                        Button("重新登录 \(account.displayHandle)", systemImage: "person.badge.key") {
                            xLoginAccount = account
                        }
                    }
                    if let blockHandle = xBlockTargetHandle {
                        let accounts = eligibleXBlockAccounts
                        let canBlockWithLegacy = boundXFeedAccountId == nil && state.visibleXAccounts.isEmpty
                        if !accounts.isEmpty || canBlockWithLegacy {
                            let allBlocked = accounts.isEmpty
                                ? isBlockedInSession(handle: blockHandle, accountId: nil)
                                : accounts.allSatisfy { isBlockedInSession(handle: blockHandle, accountId: $0.accountId) }
                            Button(
                                allBlocked ? "已拉黑 @\(blockHandle)" : "拉黑 @\(blockHandle)…",
                                systemImage: allBlocked ? "checkmark.circle" : "hand.raised.slash",
                                role: allBlocked ? nil : .destructive
                            ) {
                                showingXBlockDialog = true
                            }
                            .disabled(allBlocked || isBlockingXUser || !state.canUseServer)
                        }
                    }
                    Divider()
                }
                let videos = downloadableVideoURLs
                if videos.count == 1, let videoURL = videos.first {
                    Button("保存视频", systemImage: "arrow.down.to.line") {
                        startVideoDownload(videoURL)
                    }
                    .disabled(downloadingVideo)
                    Divider()
                } else if videos.count > 1 {
                    Menu("保存视频（\(videos.count) 个）", systemImage: "arrow.down.to.line") {
                        ForEach(Array(videos.enumerated()), id: \.offset) { idx, videoURL in
                            Button("保存视频 \(idx + 1)", systemImage: "arrow.down.to.line") {
                                startVideoDownload(videoURL)
                            }
                        }
                    }
                    .disabled(downloadingVideo)
                    Divider()
                }
                if let originalURL {
                    Button(isXEntry ? "在 X 中打开" : "在 Safari 查看原文", systemImage: isXEntry ? "arrow.up.right.square" : "safari") {
                        presentedURL = .link(originalURL)
                    }
                    ShareLink(item: originalURL)
                } else if let title = detail?.title {
                    ShareLink(item: displayTitle(title))
                }
            } label: { toolbarIcon("ellipsis.circle") }
                .accessibilityLabel("更多")
        }
        .frame(maxWidth: .infinity)
        .font(.title3)
    }

    private func toolbarIcon(_ name: String) -> some View {
        Image(systemName: name).frame(minWidth: 44, maxWidth: .infinity, minHeight: 44).contentShape(.rect)
    }

    @ViewBuilder private var translationMenu: some View {
        ForEach(ReaderPreferences.TranslationDisplayMode.allCases, id: \.self) { display in
            Button(display.label, systemImage: display == translationMode && showTranslation ? "checkmark" : "globe") {
                mode = display
                showTranslation = true
                if translatedHTML == nil { startTranslation() }
            }
        }
        Menu("切换语言", systemImage: "globe") {
            ForEach(TranslationLanguage.readerLanguages, id: \.self) { value in
                Button(value.label, systemImage: value == selectedLanguage ? "checkmark" : "globe") {
                    if selectedLanguage != value {
                        language = value
                        resetTranslation()
                        translateNewLanguage = true
                    }
                }
            }
        }
        Button("纠正译法…", systemImage: "character.book.closed") {
            correctionDraft = CorrectionDraft(quote: "", paragraphText: nil)
        }
        .disabled(activeRun != nil)
        Button("重新翻译全文", systemImage: "arrow.clockwise") { startTranslation(force: true) }
            .disabled(activeRun != nil)
        Button("隐藏译文", systemImage: "eye.slash") {
            showTranslation = false
            translationError = nil
            translationNotice = nil
        }
        .disabled(!showTranslation)
        Divider()
        Button("翻译线路配置…", systemImage: "slider.horizontal.3") {
            showingTranslationConfig = true
        }
    }

    @ViewBuilder private var translationStatus: some View {
        if showTranslation && (activeRun != nil || translationError != nil || translationNotice != nil || translation?.complete == false) {
            let p = state.preferences.palette
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    if activeRun != nil { ProgressView().controlSize(.small) }
                    if let total = translation?.totalBatches, total > 0, activeRun != nil || translation?.complete == false {
                        Text("\(translation?.completedBatches ?? 0) / \(total)").monospacedDigit()
                    } else if activeRun != nil {
                        Text("正在翻译")
                    }
                    if let translationNotice { Text(translationNotice).foregroundStyle(.secondary) }
                    Spacer(minLength: 0)
                    ForEach(ReaderPreferences.TranslationDisplayMode.allCases, id: \.self) { display in
                        Button(display.label) { mode = display }
                            .buttonStyle(.plain)
                            .padding(.horizontal, 8).padding(.vertical, 4)
                            .background(translationMode == display ? p.accent.opacity(0.16) : .clear, in: .capsule)
                    }
                    Button("关闭提示", systemImage: "xmark") {
                        if activeRun == nil && translationError == nil && translation?.complete != false {
                            translationNotice = nil
                        } else {
                            showTranslation = false
                            translationNotice = nil
                        }
                    }.labelStyle(.iconOnly)
                }
                if let translationError {
                    Text(translationError).foregroundStyle(.red).textSelection(.enabled)
                    HStack(spacing: 12) {
                        Button("复制错误", systemImage: "doc.on.doc") { UIPasteboard.general.string = translationError }
                        Button("重试", systemImage: "arrow.clockwise") {
                            retryTranslation()
                        }
                        .disabled(activeRun != nil)
                        Button("配置线路", systemImage: "slider.horizontal.3") {
                            showingTranslationConfig = true
                        }
                    }
                } else if activeRun == nil && (translation?.complete == false || pausedTranslation ||
                                                       serverWait?.requireChange == false) {
                    Button("继续翻译", systemImage: "play") {
                        if pausedTranslation { retryTranslation() } else { startTranslation() }
                    }
                }
            }
            .font(.footnote).padding(.horizontal, 12).padding(.vertical, 8)
            .background(.regularMaterial)
        }
    }

    private func selectionCard(quote: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("划词翻译").font(.subheadline.bold())
                Spacer()
                Button("纠正译法", systemImage: "character.book.closed") {
                    let paragraph = selectedParagraphText
                    selectedQuote = nil
                    selectedParagraphText = nil
                    selectionRequest = nil
                    correctionDraft = CorrectionDraft(quote: quote, paragraphText: paragraph)
                }
                .labelStyle(.iconOnly)
                if let selectedTranslation {
                    Button("复制译文", systemImage: "doc.on.doc") { UIPasteboard.general.string = selectedTranslation }
                        .labelStyle(.iconOnly)
                }
                Button("关闭", systemImage: "xmark") {
                    selectedQuote = nil
                    selectedParagraphText = nil
                    selectionRequest = nil
                }
                .labelStyle(.iconOnly)
            }
            Text(quote).font(.footnote).foregroundStyle(.secondary).lineLimit(4)
            if let selectedTranslation {
                ScrollView { Text(selectedTranslation).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled) }
                    .frame(maxHeight: 150)
            } else { ProgressView() }
        }
        .padding(12).background(.regularMaterial, in: .rect(cornerRadius: 14))
        .padding(.horizontal, 10).padding(.bottom, 4)
    }

    private func handleSelection(_ action: SuhuiWKWebView.SelectionAction, _ anchor: SuhuiWKWebView.SelectionAnchor) {
        let id = entryID
        let source = showingFullText ? "readability" : "rss"
        switch action {
        case .lookup:
            let ctxSource: VocabContextSource = anchor.source == "x_reply"
                ? .xReply
                : (showingFullText ? .readability : .rss)
            vocabLookupContext = VocabSelectionContext(
                entryId: id,
                source: ctxSource,
                term: anchor.quote,
                sentence: anchor.sentence,
                paragraph: anchor.paragraph,
                translation: anchor.translation,
                quote: anchor.quote,
                prefix: anchor.prefix,
                suffix: anchor.suffix,
                startOffset: anchor.source == "translation" ? nil : anchor.startOffset,
                endOffset: anchor.source == "translation" ? nil : anchor.endOffset
            )
            selectionClearRequest = UUID()
        case .highlight:
            if anchor.source == "x_reply" {
                error = "推文回复暂不支持文章高亮，请使用「查词 / 入本」或「记笔记」。"
                return
            }
            Task {
                do {
                    try await state.createHighlight(entryId: id, source: source, quote: anchor.quote,
                                                    prefix: anchor.prefix, suffix: anchor.suffix,
                                                    startOffset: anchor.startOffset, endOffset: anchor.endOffset)
                    if id == entryID { selectionClearRequest = UUID() }
                } catch { if id == entryID { self.error = AppState.message(for: error) } }
            }
        case .note:
            initialNote = anchor.quote
            showingNotes = true
            selectionClearRequest = UUID()
        case .correctTranslation:
            selectionClearRequest = UUID()
            correctionDraft = CorrectionDraft(quote: anchor.quote, paragraphText: anchor.paragraphText)
        case .translate:
            let request = UUID()
            let language = selectedLanguage
            selectionRequest = request
            selectedQuote = anchor.quote
            selectedParagraphText = anchor.paragraphText
            selectedTranslation = nil
            selectionClearRequest = UUID()
            let localConfig = state.localTranslationConfig
            let feedId = detail?.feedId
            let category = state.subscriptionCategory(feedId: feedId)
            let articleTitle = detail?.title
            let glossaryEntries = state.translationGlossaryEntries
            Task {
                do {
                    let result: String
                    if localConfig.executionMode == .local {
                        result = try await state.localTranslationClient.translateSelection(
                            text: anchor.quote,
                            language: language,
                            config: localConfig,
                            feedId: feedId,
                            category: category,
                            articleTitle: articleTitle,
                            glossaryEntries: glossaryEntries
                        )
                    } else {
                        guard state.canUseServer else { throw AppError.offline }
                        result = try await state.requireClient().translateSelection(
                            text: anchor.quote,
                            language: language,
                            entryId: id,
                            articleTitle: articleTitle,
                            feedId: feedId,
                            category: category
                        )
                    }
                    if selectionRequest == request { selectedTranslation = result }
                } catch {
                    if selectionRequest == request {
                        selectedQuote = nil
                        selectedParagraphText = nil
                        self.error = AppState.message(for: error)
                    }
                }
            }
        }
    }

    private func locate(_ highlight: EntryHighlight) {
        guard highlight.entryId == entryID else { return }
        if highlight.status == "orphaned" {
            error = "原文已变动，无法定位此高亮。"
            return
        }
        selectSource(full: highlight.source == "readability", highlight: highlight)
    }

    private func cancelTranslation() {
        translationTask?.cancel()
        serverLookup?.cancel()
        serverLookup = nil
        if let run = activeRun { state.translationBackground.end(run.id, success: false) }
        activeRun = nil
        pendingResume = nil
        if serverWait != nil, translationNotice == "等待服务端结果" || translationNotice == "服务端可能仍在处理" {
            translationNotice = nil
        }
        serverWait = nil
    }

    private func resetTranslation() {
        cancelTranslation()
        retrySelection = nil
        pausedTranslation = false
        translation = nil
        translationError = nil
        translationNotice = nil
        showTranslation = true
    }

    private func sourceHTML(_ detail: EntryDetail) -> String {
        showingFullText ? (fullText ?? "")
            : ((detail.content?.allSatisfy(\.isWhitespace) == false ? detail.content : detail.description) ?? "")
    }

    private func restoreTranslation(startIfMissing: Bool) async {
        let context = translationContext
        let previous = translation
        func current() -> Bool {
            !Task.isCancelled && context == translationContext && activeRun == nil && serverWait == nil &&
                pendingResume == nil && !pausedTranslation
        }
        guard let store = state.sqliteStore, let detail, current() else { return }
        await translationTask?.value
        guard current(), translation == previous else { return }
        let client = context.mode == .server && state.canUseServer && state.capabilities?.translation == true
            ? state.apiClient : nil
        async let remote = client?.getPersistedTranslation(entryId: context.entry, language: context.language, target: context.target)
        do {
            let cached = try await store.loadTranslation(entryId: context.entry, language: context.language)
            guard current(), translation == previous else { return }
            if context.mode == .local {
                let saved = try await store.localTranslationBatches(entryId: context.entry, language: context.language,
                                                                    target: context.target)
                guard current(), translation == previous else { return }
                if saved.contains(where: { $0.target == context.target.rawValue }) {
                    let restored = await state.localTranslationClient.restoredArticle(
                        entryId: context.entry, title: detail.title, html: sourceHTML(detail), target: context.target,
                        language: context.language, existing: cached, saved: saved)
                    guard current(), translation == previous else { return }
                    translation = restored
                    if startIfMissing { startTranslation(force: false) }
                    return
                }
            }
            translation = cached
            if client != nil {
                let saved = try await remote
                guard current(), translation == cached else { return }
                translation = saved
                if let saved { try await store.saveServerTranslation(saved, target: context.target) }
            }
            if current(), startIfMissing, translatedHTML == nil { startTranslation() }
        } catch SuhuiAPIError.networkError {
            // Keep the SQLite translation visible when the server is unreachable.
        } catch {
            if current() { translationError = AppState.message(for: error) }
        }
    }

    private func retryTranslation() {
        if let selection = retrySelection {
            startSelectiveRetranslation(matchTerm: selection.term, paragraphText: selection.paragraph)
        } else {
            startTranslation()
        }
    }

    private func startSelectiveRetranslation(matchTerm: String, paragraphText: String?) {
        startTranslation(selection: SelectionRetry(term: matchTerm, paragraph: paragraphText))
    }

    private func startTranslation(force: Bool = false, selection: SelectionRetry? = nil, userInitiated: Bool = true) {
        showTranslation = true
        guard activeRun == nil, let detail else { return }
        let config = state.localTranslationConfig
        let local = config.executionMode == .local
        retrySelection = selection
        pendingResume = nil
        pausedTranslation = false
        translationError = nil
        translationNotice = nil
        if local && !config.isLocallyConfigured {
            translationError = (selection == nil ? "" : "已保存术语，但") + "本机翻译尚未配置，请先添加并启用模型与 API Key。"
            return
        }
        guard local || state.canUseServer else {
            translationError = AppError.offline.localizedDescription
            return
        }
        guard let store = state.sqliteStore else {
            translationError = AppError.disconnected.localizedDescription
            return
        }

        serverLookup?.cancel()
        serverLookup = nil
        serverWait = nil
        let run = TranslationRun(context: translationContext, userInitiated: userInitiated, previous: translation,
                                 requireChange: force || selection != nil)
        activeRun = run
        state.translationBackground.begin(run.id, local: local, userInitiated: userInitiated) {
            guard activeRun === run else { return }
            run.paused = true
            translationTask?.cancel()
            pausedTranslation = true
            translationError = nil
            translationNotice = "翻译已暂停，可继续翻译"
        }
        let previousTask = translationTask
        translationTask = Task {
            // A cancelled predecessor may still be draining successful batches.
            await previousTask?.value
            var succeeded = false
            defer {
                state.translationBackground.end(run.id, success: succeeded)
                if activeRun === run {
                    activeRun = nil
                    translationTask = nil
                    if serverWait === run {
                        checkServerResult()
                        if let progress = run.serverProgress, progress.complete { finishServerWait(run, result: progress) }
                    }
                    if let writeError = run.writeError {
                        translationError = [translationError, writeError].compactMap { $0 }.joined(separator: "\n")
                    }
                    if local, !Task.isCancelled, !run.paused, run.userInitiated, !run.failures.isEmpty {
                        pendingResume = run
                        resumeIfReady()
                    }
                }
            }
            guard !Task.isCancelled, activeRun === run, run.context == translationContext else { return }
            do {
                let result: RetranslateEntryMatchesResult
                if local {
                    result = try await translateLocally(run, detail: detail, config: config, store: store,
                                                        force: force, selection: selection)
                } else {
                    do {
                        result = try await translateOnServer(run, force: force, selection: selection)
                    } catch SuhuiAPIError.networkError(_, let code) where TranslationRecovery.shouldWaitForServer(
                        code: code, enteredBackground: run.enteredBackground
                    ) {
                        guard !Task.isCancelled, activeRun === run, run.context == translationContext else { return }
                        serverWait = run
                        translationNotice = "等待服务端结果"
                        return
                    }
                }
                guard !Task.isCancelled, activeRun === run, run.context == translationContext else { return }
                let persisted = snapshot(result.translation)
                translation = persisted
                if let failures = result.translation.batchState?.failedBatches, !failures.isEmpty {
                    translationError = formatBatchFailures(failures)
                }
                if local {
                    // Failed blocks still contain the previous translation.
                    if result.mode == .blocks || (persisted.complete && result.mode != .none) {
                        try await store.archiveLocalTranslation(persisted, target: run.context.target)
                    }
                } else {
                    run.serverProgress = persisted
                    try await store.saveServerTranslation(persisted, target: run.context.target)
                }
                guard !Task.isCancelled, activeRun === run, run.context == translationContext else { return }
                succeeded = persisted.complete
                if let selection, succeeded {
                    switch result.mode {
                    case .none: translationNotice = "已保存术语「\(selection.term)」（当前文章未匹配到需重译的段落）"
                    case .full: translationNotice = "已保存术语并重译全文"
                    case .blocks, .batches: translationNotice = "已保存术语并重译 \(result.matchedBatches) 处匹配段落"
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                if !Task.isCancelled, activeRun === run, run.context == translationContext {
                    translationError = AppState.message(for: error)
                }
            }
        }
    }

    private func translateLocally(
        _ run: TranslationRun, detail: EntryDetail, config: LocalTranslationConfig, store: SQLiteStore,
        force: Bool, selection: SelectionRetry?
    ) async throws -> RetranslateEntryMatchesResult {
        let context = run.context
        let id = context.entry
        let language = context.language
        let target = context.target
        let html = sourceHTML(detail)
        let client = state.localTranslationClient
        let category = state.subscriptionCategory(feedId: detail.feedId)
        let glossary = state.translationGlossaryEntries
        let saved: [LocalTranslationBatch]
        if force {
            try await store.deleteLocalTranslationBatches(entryId: id, language: language, target: target)
            saved = []
        } else {
            saved = try await store.localTranslationBatches(entryId: id, language: language, target: target)
        }
        try Task.checkCancellation()
        let save: @Sendable ([LocalTranslationBatch]) async -> Void = { batches in
            guard await state.sessionID == context.session else { return }
            do {
                try await store.saveLocalTranslationBatches(entryId: id, language: language, batches: batches)
            } catch {
                await MainActor.run {
                    if run.writeError == nil { run.writeError = AppState.message(for: error) }
                }
            }
        }
        let failed: @Sendable (Error) async -> Void = { error in
            await MainActor.run { run.failures.append(error) }
        }
        let progress: @Sendable (GeneratedEntryTranslation) async -> Void = { generated in
            await MainActor.run {
                guard activeRun === run, context == translationContext else { return }
                translation = snapshot(generated)
                if let batch = generated.batchState {
                    state.translationBackground.updateProgress(run.id, completed: batch.completedBatches, total: batch.totalBatches)
                }
            }
        }
        var remaining = saved
        var existing = run.previous
        if let selection {
            if !saved.contains(where: { $0.target == target.rawValue }) {
                return try await client.retranslateArticleMatches(
                    entryId: id, title: detail.title, html: html, existingHTML: translatedHTML, target: target,
                    language: language, config: config, existing: existing, matchTerm: selection.term,
                    selectedParagraphText: selection.paragraph, feedId: detail.feedId, category: category,
                    articleTitle: detail.title, glossaryEntries: glossary, onBatchesCompleted: save,
                    onBatchFailed: failed, onProgress: progress)
            }
            let matched = await client.matchingBatchHashes(title: detail.title, html: html, existingHTML: translatedHTML,
                matchTerm: selection.term, selectedParagraphText: selection.paragraph)
            try Task.checkCancellation()
            try await store.deleteLocalTranslationBatches(entryId: id, language: language, target: "title", hashes: matched.title)
            try await store.deleteLocalTranslationBatches(entryId: id, language: language, target: target.rawValue, hashes: matched.body)
            if activeRun === run { retrySelection = nil }
            remaining.removeAll { ($0.target == "title" ? matched.title : matched.body).contains($0.sourceHash) }
            if !matched.title.isEmpty { existing = nil }
        }
        try Task.checkCancellation()
        let generated = try await client.translateArticle(
            entryId: id, title: detail.title, html: html, target: target, language: language, config: config,
            existing: existing, force: force, feedId: detail.feedId, category: category, articleTitle: detail.title,
            glossaryEntries: glossary, saved: remaining, onBatchesCompleted: save, onBatchFailed: failed, onProgress: progress)
        return .init(translation: generated, matchedBatches: generated.batchState?.completedBatches ?? 0, mode: .full)
    }

    private func resumeIfReady() {
        guard let run = pendingResume, activeRun == nil else { return }
        let active = UIApplication.shared.applicationState == .active
        if TranslationRecovery.canResume(failures: run.failures, enteredBackground: run.enteredBackground,
            userInitiated: run.userInitiated, active: active, online: state.isOnline, sameContext: run.context == translationContext) {
            pendingResume = nil
            startTranslation(userInitiated: false)
            activeRun?.writeError = run.writeError
        } else if active && state.isOnline {
            pendingResume = nil
        }
    }

    private func translateOnServer(
        _ run: TranslationRun, force: Bool, selection: SelectionRetry?
    ) async throws -> RetranslateEntryMatchesResult {
        let context = run.context
        let client = try state.requireClient()
        if let selection {
            let input = RetranslateEntryMatchesInput(requestId: run.id, entryId: context.entry, language: context.language,
                target: context.target, matchTerm: selection.term, selectedParagraphText: selection.paragraph)
            return try await client.retranslateEntryMatches(entryId: context.entry, input: input)
        }
        let generated = try await client.generateTranslation(entryId: context.entry, language: context.language,
            withContent: true, target: context.target, force: force, requestId: run.id)
        return .init(translation: generated, matchedBatches: 0, mode: .full)
    }

    private func receiveServerProgress(_ progress: TranslationProgressEvent) {
        guard let run = serverWait ?? activeRun, run.context == translationContext, run.context.mode == .server,
              progress.entryId == entryID, progress.language == selectedLanguage, progress.requestId == run.id else { return }
        guard let batch = progress.translation.batchState else {
            if serverWait === run { checkServerResult() }
            return
        }
        guard batch.target == target else { return }
        let result = snapshot(progress.translation)
        guard (result.completedBatches ?? 0) >= (run.serverProgress?.completedBatches ?? 0) else { return }
        run.serverProgress = result
        translation = result
        if serverWait === run && result.complete { finishServerWait(run, result: result) }
    }

    private func checkServerResult() {
        guard let run = serverWait, run.context == translationContext, let client = state.apiClient else { return }
        let context = run.context
        serverLookup?.cancel()
        serverLookup = Task {
            do {
                let saved = try await client.getPersistedTranslation(entryId: context.entry, language: context.language,
                                                                     target: context.target)
                guard !Task.isCancelled, serverWait === run, context == translationContext, let saved else { return }
                switch TranslationRecovery.serverResult(saved, target: context.target, previous: run.previous,
                    requireChange: run.requireChange, completed: translation?.completedBatches ?? 0,
                    runCompleted: run.serverProgress?.completedBatches) {
                case .complete:
                    finishServerWait(run, result: saved)
                case .unchanged:
                    translationNotice = "服务端可能仍在处理"
                case .partial:
                    run.serverProgress = saved
                    translation = saved
                case .ignore:
                    break
                }
            } catch is CancellationError {
                return
            } catch SuhuiAPIError.networkError {
                // Keep waiting for SSE or the next foreground/reconnect event.
            } catch {
                if serverWait === run, context == translationContext { translationError = AppState.message(for: error) }
            }
        }
    }

    private func finishServerWait(_ run: TranslationRun, result: PersistedEntryTranslation) {
        guard serverWait === run, let store = state.sqliteStore else { return }
        serverWait = nil
        serverLookup?.cancel()
        serverLookup = nil
        translationNotice = nil
        translationError = nil
        translation = result
        translationTask = Task {
            guard !Task.isCancelled, run.context == translationContext else { return }
            do {
                try await store.saveServerTranslation(result, target: run.context.target)
            } catch {
                if !Task.isCancelled, run.context == translationContext, activeRun == nil {
                    translationError = AppState.message(for: error)
                }
            }
        }
    }

    private func saveCorrectionAndRetranslate(
        input: TranslationGlossaryInput,
        paragraphText: String?,
        retranslate: Bool
    ) async throws {
        let localConfig = state.localTranslationConfig
        if localConfig.executionMode == .local {
            try state.upsertLocalTranslationGlossary(input)
        } else {
            guard state.canUseServer else { throw AppError.offline }
            _ = try await state.requireClient().upsertTranslationGlossary(input)
        }

        guard retranslate else {
            showTranslation = true
            translationNotice = "已保存术语「\(input.source)」"
            return
        }

        startSelectiveRetranslation(matchTerm: input.source, paragraphText: paragraphText)
    }

    private func formatBatchFailures(_ failures: [TranslationBatchState.Failure]) -> String {
        var unique: [String] = []
        var seen: Set<String> = []
        for failure in failures where seen.insert(failure.error).inserted {
            unique.append(failure.error)
        }
        if failures.count > unique.count {
            return "共 \(failures.count) 个批次失败：\n" + unique.joined(separator: "\n")
        }
        return unique.joined(separator: "\n")
    }

    private func snapshot(_ generated: GeneratedEntryTranslation) -> PersistedEntryTranslation {
        let batch = generated.batchState
        let complete = batch.map { $0.failedBatches.isEmpty && $0.completedBatches == $0.totalBatches } ?? true
        return .init(entryId: generated.entryId, language: generated.language, title: generated.title,
                     description: generated.description ?? translation?.description,
                     content: generated.content ?? (target == .readabilityContent ? translation?.content : nil),
                     readabilityContent: generated.readabilityContent ?? (target == .content ? translation?.readabilityContent : nil),
                     complete: complete, completedBatches: batch?.completedBatches, totalBatches: batch?.totalBatches)
    }

    private func tool(_ title: String, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).frame(minWidth: 44, maxWidth: .infinity, minHeight: 44).contentShape(.rect)
        }
        .accessibilityLabel(title)
    }

    private func byline(_ detail: EntryDetail) -> String {
        let feed = state.displayFeedName(feedId: detail.feedId)
        let date = detail.publishedAt > 0
            ? Date(timeIntervalSince1970: Double(detail.publishedAt) / 1_000).formatted(date: .abbreviated, time: .omitted)
            : nil
        let metadata = [detail.author, date]
            .compactMap { $0?.subscriptionField }
            .map { decodeHTMLEntities($0) }
        return ([feed] + metadata).joined(separator: " · ")
    }

    private func setRead(_ read: Bool, id: String) async {
        guard id == entryID, !updatingReadState else { return }
        let session = state.sessionID
        updatingReadState = true
        let changed = await state.markEntriesRead(entryIds: [id], read: read)
        guard id == entryID, session == state.sessionID else { return }
        if changed { isRead = read }
        updatingReadState = false
    }

    private func neighbor(_ offset: Int) -> String? {
        guard offset != 0, let position = navigationIDs.firstIndex(of: entryID) else { return nil }
        let step = offset > 0 ? 1 : -1
        var index = position + step
        while navigationIDs.indices.contains(index) {
            let candidate = navigationIDs[index]
            if !excludedNavIDs.contains(candidate) { return candidate }
            index += step
        }
        return nil
    }

    private func move(_ offset: Int) {
        guard let next = neighbor(offset) else { return }
        moveTo(next)
    }

    private func moveTo(_ next: String) {
        initialHighlightID = nil
        initialVocabContext = nil
        pendingVocabTraceback = nil
        vocabTracebackRequest = nil
        scrollToXRepliesRequest = nil
        vocabEchoTargets = []
        vocabLookupContext = nil
        vocabEchoTap = nil
        xRepliesCacheTask?.cancel()
        xRepliesCacheTask = nil
        xReplies = []
        xRepliesFetched = false
        xRepliesLoading = false
        xRepliesError = nil
        detail = nil
        isRead = false
        manuallyKeptUnread = false
        updatingReadState = false
        annotations = .init(notes: [], highlights: [])
        fullText = nil
        showingFullText = false
        hasScrolledCurrentEntry = false
        fullTextReadyBanner = false
        resetTranslation()
        language = nil
        mode = nil
        scrollRequest = nil
        selectionRequest = nil
        selectedQuote = nil
        selectedParagraphText = nil
        correctionDraft = nil
        loading = true
        choice = .automatic
        extractionID = nil
        pendingHighlight = nil
        error = nil
        cancelVideoDownload()
        cleanupDownloadedVideoFile()
        entryID = next
    }

    private func cancelVideoDownload() {
        videoDownloadTask?.cancel()
        videoDownloadTask = nil
        downloadingVideo = false
    }

    private func cleanupDownloadedVideoFile() {
        if let fileURL = downloadedVideoFile?.fileURL {
            try? FileManager.default.removeItem(at: fileURL)
        }
        downloadedVideoFile = nil
    }

    private static func inferVideoExtension(url: URL, mimeType: String?) -> String {
        if let mime = mimeType?.split(separator: ";").first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            switch mime {
            case "video/mp4": return "mp4"
            case "video/quicktime": return "mov"
            case "video/x-m4v": return "m4v"
            case "video/webm": return "webm"
            default: break
            }
        }
        let pathExt = url.pathExtension.lowercased()
        if ["mp4", "mov", "m4v", "webm"].contains(pathExt) {
            return pathExt
        }
        return "mp4"
    }

    private func startVideoDownload(_ url: URL) {
        cancelVideoDownload()
        cleanupDownloadedVideoFile()
        downloadingVideo = true
        let currentEntry = entryID
        let referer = originalURL
        videoDownloadTask = Task {
            defer {
                if currentEntry == entryID {
                    downloadingVideo = false
                    videoDownloadTask = nil
                }
            }
            do {
                var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 120)
                if let referer, let scheme = referer.scheme, let host = referer.host {
                    request.setValue("\(scheme)://\(host)/", forHTTPHeaderField: "Referer")
                }
                let maxBytes: Int64 = 250 * 1024 * 1024
                let (tempURL, response) = try await URLSession.shared.download(for: request)
                defer { try? FileManager.default.removeItem(at: tempURL) }
                try Task.checkCancellation()
                guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    throw URLError(.badServerResponse)
                }
                let lowerMime = response.mimeType?.lowercased() ?? ""
                if lowerMime.hasPrefix("text/html") || lowerMime.contains("mpegurl") {
                    throw URLError(.cannotDecodeContentData)
                }
                if response.expectedContentLength > maxBytes {
                    throw URLError(.dataLengthExceedsMaximum)
                }
                let attrs = try FileManager.default.attributesOfItem(atPath: tempURL.path)
                let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
                guard size > 0, size <= maxBytes else {
                    throw size <= 0 ? URLError(.zeroByteResource) : URLError(.dataLengthExceedsMaximum)
                }
                let ext = Self.inferVideoExtension(url: url, mimeType: response.mimeType)
                let fileName = "suhui-video-\(UUID().uuidString.prefix(8)).\(ext)"
                let destination = FileManager.default.temporaryDirectory.appendingPathComponent(fileName)
                try? FileManager.default.removeItem(at: destination)
                try FileManager.default.moveItem(at: tempURL, to: destination)
                guard !Task.isCancelled, currentEntry == entryID else {
                    try? FileManager.default.removeItem(at: destination)
                    return
                }
                downloadedVideoFile = DownloadedVideoFile(fileURL: destination)
            } catch is CancellationError {
                return
            } catch {
                if currentEntry == entryID {
                    self.error = "视频下载失败：\(error.localizedDescription)"
                }
            }
        }
    }

    private func performXBlock(handle: String, account: XAccountItem?) async {
        guard !isBlockingXUser else { return }
        isBlockingXUser = true
        defer { isBlockingXUser = false }
        let targetAccountId = account?.accountId ?? boundXFeedAccountId
        do {
            let result = try await state.blockXUser(screenName: handle, accountId: targetAccountId)
            let resolvedHandle = XSourceURL.normalizeHandle(result.screenName) ?? handle
            blockedXKeys.insert("\(targetAccountId?.lowercased() ?? "__default__"):\(handle.lowercased())")
            blockedXKeys.insert("\(targetAccountId?.lowercased() ?? "__default__"):\(resolvedHandle.lowercased())")
            let removedSet = Set(result.removedEntryIds)
            excludedNavIDs.formUnion(removedSet)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            if removedSet.contains(entryID) {
                if let next = neighbor(1) ?? neighbor(-1) {
                    moveTo(next)
                    showCopiedToast("已拉黑 @\(resolvedHandle)，清理 \(result.removedEntryIds.count) 条推文")
                } else {
                    dismiss()
                }
            } else if !result.removedEntryIds.isEmpty {
                showCopiedToast("已拉黑 @\(resolvedHandle)，清理 \(result.removedEntryIds.count) 条推文")
            } else if result.preservedEntryCount > 0 {
                showCopiedToast("已拉黑 @\(resolvedHandle)（收藏或标注推文已保留）")
            } else {
                showCopiedToast("已拉黑 @\(resolvedHandle)")
            }
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func applyDetail(_ value: EntryDetail) {
        detail = value
        if let html = value.readabilityContent, !html.allSatisfy(\.isWhitespace) {
            fullText = html
        }
        showSource(full: fullText != nil && shouldUseFullText(value))
    }

    private func shouldUseFullText(_ value: EntryDetail) -> Bool {
        let feedPref = value.feedId.flatMap { state.preferences.feedReadability[$0] }
        let automatic = feedPref ?? (state.preferences.autoReadabilityMode != .manual)
        let onlyFull = value.content?.allSatisfy(\.isWhitespace) != false &&
            value.description?.allSatisfy(\.isWhitespace) != false
        return choice == .full || (choice == .automatic && (automatic || onlyFull))
    }

    private func refreshPaginatedFullText() {
        guard state.isOnline, !state.authenticationExpired, extractionID == nil,
              let detail, hasUnmergedArticlePagination(html: fullText, articleURL: detail.url) else { return }
        extractionID = UUID()
    }

    private func showSource(full: Bool) {
        if full && !showingFullText && choice == .automatic && (hasScrolledCurrentEntry || selectedQuote != nil) {
            fullTextReadyBanner = true
            return
        }
        if showingFullText != full {
            resetTranslation()
            selectionRequest = nil
            selectedQuote = nil
            selectedParagraphText = nil
            correctionDraft = nil
            scrollRequest = nil
            showingFullText = full
        }
        if let h = pendingHighlight, (h.source == "readability") == full {
            pendingHighlight = nil
            if translationMode == .translatedOnly { showTranslation = false }
            scrollRequest = .init(highlight: h)
        }
        if let ctx = pendingVocabTraceback, ctx.source != .xReply, (ctx.source == .readability) == full {
            pendingVocabTraceback = nil
            if translationMode == .translatedOnly { showTranslation = false }
            vocabTracebackRequest = .init(context: ctx)
        }
    }

    private func selectSource(full: Bool, highlight: EntryHighlight? = nil, remember: Bool = false) {
        if remember { state.setFeedReadability(feedId: detail?.feedId, enabled: full) }
        choice = full ? .full : .rss
        fullTextReadyBanner = false
        pendingHighlight = highlight
        if !full || fullText != nil {
            showSource(full: full)
            if full && !loading { refreshPaginatedFullText() }
        } else if !loading && extractionID == nil {
            extractionID = UUID()
        }
    }

    private func extract(_ token: UUID, id: String, session: UUID) async {
        func current() -> Bool {
            !Task.isCancelled && token == extractionID && session == state.sessionID && id == entryID
        }
        defer { if extractionID == token { extractionID = nil } }
        guard current(), let store = state.sqliteStore else { return }
        do {
            guard state.isOnline, !state.authenticationExpired else { throw AppError.offline }
            guard originalURL != nil else { throw AppError.missingReadability }
            let html = try await state.requireClient().ensureReadability(entryId: id)
            guard current() else { return }
            guard let html, !html.allSatisfy(\.isWhitespace) else { throw AppError.missingReadability }
            try await store.saveReadability(entryId: id, content: html)
            guard current() else { return }
            try await state.articleCacheChanged()
            guard current() else { return }
            fullText = html
            if choice != .rss { showSource(full: true) }
        } catch {
            guard current(), choice == .full, fullText == nil else { return }
            choice = .rss
            pendingHighlight = nil
            pendingVocabTraceback = nil
            self.error = AppState.message(for: error)
        }
    }

    private func load(_ id: String) async {
        guard let store = state.sqliteStore else { return }
        let session = state.sessionID
        func current() -> Bool {
            !Task.isCancelled && id == entryID && session == state.sessionID
        }
        loading = true
        do {
            let cached = try await store.loadEntryDetail(id: id)
            guard current() else { return }
            if let cached {
                guard !state.isFeedHidden(cached.feedId) else { throw AppError.missingEntry }
                isRead = cached.read
                applyDetail(cached)
            }
            let cachedReplies = await state.loadCachedXReplies(entryId: id)
            guard current() else { return }
            if !xRepliesLoading {
                xReplies = cachedReplies
                xRepliesFetched = !cachedReplies.isEmpty
                xRepliesError = nil
            }
            if state.isOnline {
                do {
                    guard let remote = try await state.requireClient().getEntry(id: id), remote.id == id else {
                        throw AppError.missingEntry
                    }
                    guard current() else { return }
                    guard !state.isFeedHidden(remote.feedId) else { throw AppError.missingEntry }
                    try await store.saveEntryDetail(remote, preserveReadState: cached != nil)
                    guard current() else { return }
                    if cached == nil { isRead = remote.read }
                    applyDetail(remote)
                    try await state.articleCacheChanged()
                } catch SuhuiAPIError.networkError where hasReadableBody {
                    // Keep reading the cached article when the refresh is unavailable.
                }
            }
            guard current() else { return }
            loading = false
            try await loadAnnotations(id)
            guard current() else { return }
            applyInitialVocabTracebackIfNeeded()
            if (isXEntry || pendingVocabTraceback?.source == .xReply), state.canUseServer, !xRepliesLoading {
                xRepliesCacheTask?.cancel()
                xRepliesCacheTask = Task {
                    let serverCached = await state.loadServerCachedXReplies(entryId: id)
                    guard current(), !Task.isCancelled, !xRepliesLoading else { return }
                    xRepliesCacheTask = nil
                    if !serverCached.isEmpty {
                        applyXReplies(serverCached)
                    } else if pendingVocabTraceback?.source == .xReply {
                        Task { await loadXReplies(force: false) }
                    }
                }
            }
        } catch {
            guard current() else { return }
            self.error = AppState.message(for: error)
            loading = false
            if choice == .full, fullText == nil {
                choice = .rss
                pendingHighlight = nil
                pendingVocabTraceback = nil
            }
            return
        }
        guard current() else { return }
        guard let detail, extractionID == nil else { return }
        if fullText != nil {
            if showingFullText || shouldUseFullText(detail) { refreshPaginatedFullText() }
            return
        }
        if choice == .full {
            extractionID = UUID()
            return
        }
        guard choice == .automatic,
              state.isOnline,
              !state.authenticationExpired,
              originalURL != nil else { return }
        let feedPref = detail.feedId.flatMap { state.preferences.feedReadability[$0] }
        switch feedPref {
        case true?:
            break
        case false?:
            guard detail.content?.allSatisfy(\.isWhitespace) != false,
                  detail.description?.allSatisfy(\.isWhitespace) != false else { return }
        case nil:
            if isXEntry { return }
            guard await state.preferences.autoReadabilityMode.shouldExtract(detail.content, articleURL: detail.url) else { return }
        }
        guard current(), choice == .automatic else { return }
        extractionID = UUID()
    }

    private func loadXReplies(force: Bool) async {
        let id = entryID
        let session = state.sessionID
        guard !xRepliesLoading else { return }
        xRepliesCacheTask?.cancel()
        xRepliesCacheTask = nil
        xRepliesLoading = true
        xRepliesError = nil
        defer { if id == entryID && session == state.sessionID { xRepliesLoading = false } }
        do {
            let fetched = try await state.fetchXReplies(entryId: id, force: force)
            guard id == entryID, session == state.sessionID, !Task.isCancelled else { return }
            applyXReplies(fetched)
        } catch {
            guard id == entryID, session == state.sessionID, !(error is CancellationError) else { return }
            xRepliesError = AppState.message(for: error)
        }
    }

    private func applyXReplies(_ replies: [XReplyItem]) {
        xReplies = replies
        xRepliesFetched = true
        xRepliesError = nil
        if let ctx = pendingVocabTraceback, ctx.source == .xReply {
            pendingVocabTraceback = nil
            vocabTracebackRequest = .init(context: ctx)
        }
    }

    private func applyInitialVocabTracebackIfNeeded() {
        guard !loading, detail != nil, let ctx = initialVocabContext, ctx.entryId == entryID else { return }
        initialVocabContext = nil
        switch ctx.source {
        case .readability:
            pendingVocabTraceback = ctx
            selectSource(full: true)
        case .rss:
            pendingVocabTraceback = ctx
            selectSource(full: false)
        case .xReply:
            if !xReplies.isEmpty {
                vocabTracebackRequest = .init(context: ctx)
            } else if state.canUseServer {
                pendingVocabTraceback = ctx
            } else {
                error = "该例句位于 X 热门回复中，当前离线且未缓存回复。"
            }
        }
    }

    private func computeVocabEchoTargets() async {
        guard state.preferences.vocabEnabled else {
            vocabEchoTargets = []
            return
        }
        let activeItems = state.activeVocabItems
        guard !activeItems.isEmpty else {
            vocabEchoTargets = []
            return
        }
        let currentEntryID = entryID
        let htmlParts = [activeHTML] + xReplies.map(\.contentHtml)
        let combinedHTML = htmlParts.joined(separator: "\n")
        guard !combinedHTML.isEmpty else {
            vocabEchoTargets = []
            return
        }

        let plainText = await Task.detached(priority: .utility) {
            decodeHTMLEntities(articleText(html: combinedHTML))
        }.value
        guard !Task.isCancelled, currentEntryID == entryID, !plainText.isEmpty else { return }

        var lemmaCache: [String: String] = [:]
        if state.isEnglishDictionaryInstalled {
            let uniqueTokens = await Task.detached(priority: .utility) {
                var seen = Set<String>()
                var result: [String] = []
                for span in EnglishTokenizer.shared.tokenize(plainText) {
                    if seen.insert(span.normalized).inserted {
                        result.append(span.normalized)
                        if result.count >= 1_500 { break }
                    }
                }
                return result
            }.value
            for token in uniqueTokens {
                if Task.isCancelled { return }
                if let resolved = try? await state.dictionaryStore.lookupLemma(token, lang: "en"),
                   !resolved.isEmpty, resolved != token {
                    lemmaCache[token] = resolved
                }
            }
        }
        guard !Task.isCancelled, currentEntryID == entryID else { return }

        let resolvedCache = lemmaCache
        let targets: [ReaderWebView.VocabEchoTargetJS] = await Task.detached(priority: .utility) {
            var seen = Set<String>()
            var result: [ReaderWebView.VocabEchoTargetJS] = []
            let englishMatches = EnglishTokenizer.shared.findVocabEchoSpans(
                in: plainText,
                vocabItems: activeItems,
                lookupLemma: resolvedCache.isEmpty ? nil : { resolvedCache[$0] }
            )
            for match in englishMatches {
                let surface = match.matchedText
                    .replacingOccurrences(of: "’", with: "'")
                    .replacingOccurrences(of: "‘", with: "'")
                    .lowercased()
                guard !surface.isEmpty, seen.insert("\(match.vocabId)|\(surface)").inserted else { continue }
                result.append(.init(vocabId: match.vocabId, surface: surface, wordBounded: true))
            }

            let lowerPlain = plainText.lowercased()
            for item in activeItems where EnglishTokenizer.normalizeLanguageCode(item.lang) != "en" {
                let term = item.term.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !term.isEmpty else { continue }
                let lowerTerm = term.lowercased()
                if lowerPlain.contains(lowerTerm),
                   seen.insert("\(item.id)|\(lowerTerm)").inserted {
                    let isAscii = term.unicodeScalars.allSatisfy { $0.value < 128 }
                    result.append(.init(vocabId: item.id, surface: lowerTerm, wordBounded: isAscii))
                }
            }
            return result
        }.value

        guard !Task.isCancelled, currentEntryID == entryID else { return }
        vocabEchoTargets = targets
    }

    private func showCopiedToast(_ message: String) {
        copiedToast = message
        copiedToastTask?.cancel()
        copiedToastTask = Task {
            do { try await Task.sleep(for: .milliseconds(1600)) } catch { return }
            if !Task.isCancelled { copiedToast = nil }
        }
    }

    private func loadAnnotations(_ id: String) async throws {
        let session = state.sessionID
        let values = try await state.sqliteStore?.loadAnnotations(entryId: id)
        guard session == state.sessionID else { return }
        try Task.checkCancellation()
        guard id == entryID, let values else { return }
        annotations = values
        if !loading, detail != nil, let initialHighlightID,
           let highlight = annotations.highlights.first(where: { $0.id == initialHighlightID }) {
            self.initialHighlightID = nil
            locate(highlight)
        }
    }
}

private struct VideoActivitySheet: UIViewControllerRepresentable {
    let fileURL: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
