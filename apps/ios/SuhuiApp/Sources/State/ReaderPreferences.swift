import Observation
import Foundation
import SuhuiCore

enum AppPalette: String, CaseIterable, Sendable {
    case suhuiTeal, warmPaper, sunsetOrange, classicBlue
}

enum AutoReadabilityMode: String, CaseIterable, Sendable {
    case smart, always, manual

    var label: String {
        switch self {
        case .smart: "智能自动"
        case .always: "始终自动"
        case .manual: "仅手动"
        }
    }

    func shouldExtract(_ html: String?, articleURL: String? = nil) async -> Bool {
        switch self {
        case .manual:
            return false
        case .always:
            return true
        case .smart:
            let body = (html ?? "").replacingOccurrences(
                of: #"(?is)<(script|style|noscript)\b[^>]*>.*?</\1\s*>"#,
                with: " ",
                options: .regularExpression
            )
            let text = decodeHTMLEntities(articleText(html: body))
                .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)

            return text.count < 500 || text.range(
                of: #"(?i)(?:阅读全文|查看原文|continue reading|read more|\[\s*(?:\.{3}|…)\s*\]|…|\.{3})[\s»›→>。.!！:：…]*$"#,
                options: .regularExpression
            ) != nil || hasUnmergedArticlePagination(html: html, articleURL: articleURL)
        }
    }
}

@MainActor @Observable
final class ReaderPreferences {
    static let notificationsViewID = 5

    struct TimelineViewOption: Identifiable, Equatable, Sendable {
        let id: Int
        let label: String
        let icon: String
    }

    static let timelineViewOptions: [TimelineViewOption] = (0...5).map {
        .init(id: $0, label: SubscriptionViewKind.label(for: $0), icon: SubscriptionViewKind.icon(for: $0))
    }

    struct KnownXAccount: Codable, Equatable, Identifiable, Sendable {
        var id: String { accountId }
        let accountId: String
        let displayHandle: String
        let userHandle: String?
        let userId: String?
        let userName: String?
        let userAvatar: String?

        init(
            accountId: String,
            displayHandle: String,
            userHandle: String?,
            userId: String?,
            userName: String? = nil,
            userAvatar: String? = nil
        ) {
            self.accountId = accountId
            self.displayHandle = displayHandle
            self.userHandle = userHandle
            self.userId = userId
            self.userName = userName
            self.userAvatar = userAvatar
        }

        var tokens: Set<String> {
            Set([accountId, userId, userHandle?.trimmingCharacters(in: CharacterSet(charactersIn: "@"))]
                .compactMap(XSourceURL.normalizeAccountId))
        }

        var asCachedAccountItem: XAccountItem {
            let status = XAccountStatus(
                connected: true,
                state: .connected,
                accountId: accountId,
                isPrimary: false,
                userId: userId,
                userHandle: userHandle,
                userName: userName,
                userAvatar: userAvatar
            )
            return XAccountItem(accountId: accountId, isPrimary: false, status: status)
        }
    }

    enum FontFamily: String, CaseIterable, Identifiable {
        case system, serif, rounded
        var id: Self { self }
        var label: String {
            switch self {
            case .system: "系统"
            case .serif: "衬线"
            case .rounded: "圆体"
            }
        }
    }

    enum Theme: String, CaseIterable, Identifiable {
        case system, light, dark, sepia
        var id: Self { self }
        var label: String {
            switch self {
            case .system: "跟随系统"
            case .light: "浅色"
            case .dark: "深色"
            case .sepia: "暖纸"
            }
        }
    }

    enum TranslationDisplayMode: String, CaseIterable {
        case bilingual, translatedOnly

        var label: String { self == .bilingual ? "双语对照" : "仅译文" }
    }

    private let defaults: UserDefaults
    var palette: AppPalette { didSet { save(palette.rawValue, "palette") } }
    var recentSearches: [String] { didSet { save(recentSearches, "recentSearches") } }
    var fontFamily: FontFamily { didSet { save(fontFamily.rawValue, "fontFamily") } }
    var fontSize: Double { didSet { save(fontSize, "fontSize") } }
    var lineHeight: Double { didSet { save(lineHeight, "lineHeight") } }
    var theme: Theme { didSet { save(theme.rawValue, "theme") } }
    var autoReadabilityMode: AutoReadabilityMode { didSet { save(autoReadabilityMode.rawValue, "autoReadabilityMode") } }
    var feedReadability: [String: Bool] { didSet { save(feedReadability, "feedReadability") } }
    var autoMarkReadOnOpen: Bool { didSet { save(autoMarkReadOnOpen, "autoMarkReadOnOpen") } }
    var defaultTranslationLanguage: TranslationLanguage {
        didSet { save(defaultTranslationLanguage.rawValue, "defaultTranslationLanguage") }
    }
    var translationDisplayMode: TranslationDisplayMode {
        didSet { save(translationDisplayMode.rawValue, "translationDisplayMode") }
    }
    var searchScope: SearchScope { didSet { save(searchScope.rawValue, "searchScope") } }
    var offlineUnreadLimit: Int { didSet { save(offlineUnreadLimit, "offlineUnreadLimit") } }
    var offlinePrefetchImages: Bool { didSet { save(offlinePrefetchImages, "offlinePrefetchImages") } }
    var vocabEnabled: Bool { didSet { save(vocabEnabled, "vocabEnabled") } }
    private(set) var hiddenTimelineViews: Set<Int> {
        didSet {
            save(hiddenTimelineViews.sorted(), "hiddenTimelineViews")
            save(hideNotificationsView, "hideNotificationsView")
        }
    }
    var hideNotificationsView: Bool {
        get { isTimelineViewHidden(Self.notificationsViewID) }
        set { setTimelineViewHidden(Self.notificationsViewID, hidden: newValue) }
    }
    private(set) var hiddenXAccountIDs: Set<String> {
        didSet { save(hiddenXAccountIDs.sorted(), "hiddenXAccountIDs") }
    }
    private(set) var knownXAccounts: [KnownXAccount]
    private(set) var legacyDefaultXAccountId: String?

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        palette = defaults.string(forKey: "reader.palette").flatMap(AppPalette.init(rawValue:)) ?? .suhuiTeal
        recentSearches = Array((defaults.stringArray(forKey: "reader.recentSearches") ?? []).prefix(8))
        fontFamily = defaults.string(forKey: "reader.fontFamily").flatMap(FontFamily.init) ?? .system
        fontSize = min(24, max(15, defaults.object(forKey: "reader.fontSize") as? Double ?? 17))
        lineHeight = min(2, max(1.4, defaults.object(forKey: "reader.lineHeight") as? Double ?? 1.7))
        theme = defaults.string(forKey: "reader.theme").flatMap(Theme.init) ?? .system
        autoReadabilityMode = defaults.string(forKey: "reader.autoReadabilityMode")
            .flatMap(AutoReadabilityMode.init(rawValue:)) ?? .smart
        feedReadability = defaults.dictionary(forKey: "reader.feedReadability") as? [String: Bool] ?? [:]
        autoMarkReadOnOpen = defaults.object(forKey: "reader.autoMarkReadOnOpen") as? Bool ?? true
        defaultTranslationLanguage = defaults.string(forKey: "reader.defaultTranslationLanguage")
            .flatMap(TranslationLanguage.init) ?? .zhCN
        translationDisplayMode = defaults.string(forKey: "reader.translationDisplayMode")
            .flatMap(TranslationDisplayMode.init) ?? .bilingual
        searchScope = defaults.string(forKey: "reader.searchScope").flatMap(SearchScope.init) ?? .all
        offlineUnreadLimit = defaults.object(forKey: "reader.offlineUnreadLimit") as? Int ?? 100
        offlinePrefetchImages = defaults.object(forKey: "reader.offlinePrefetchImages") as? Bool ?? true
        vocabEnabled = defaults.object(forKey: "reader.vocabEnabled") as? Bool ?? false
        if let views = defaults.array(forKey: "reader.hiddenTimelineViews") as? [Int] {
            hiddenTimelineViews = Set(views)
        } else {
            let views = defaults.bool(forKey: "reader.hideNotificationsView") ? [Self.notificationsViewID] : []
            hiddenTimelineViews = Set(views)
            defaults.set(views, forKey: "reader.hiddenTimelineViews")
        }
        let ids = defaults.stringArray(forKey: "reader.hiddenXAccountIDs") ?? []
        hiddenXAccountIDs = Set(ids.compactMap(XSourceURL.normalizeAccountId))
        legacyDefaultXAccountId = defaults.string(forKey: "reader.legacyDefaultXAccountId")
        knownXAccounts = defaults.data(forKey: "reader.knownXAccounts").flatMap {
            try? JSONDecoder().decode([KnownXAccount].self, from: $0)
        } ?? []
    }

    func isTimelineViewHidden(_ view: Int) -> Bool {
        hiddenTimelineViews.contains(view)
    }

    func setTimelineViewHidden(_ view: Int, hidden: Bool) {
        if hidden { hiddenTimelineViews.insert(view) }
        else { hiddenTimelineViews.remove(view) }
    }

    func isXAccountHidden(_ accountId: String) -> Bool {
        guard let id = XSourceURL.normalizeAccountId(accountId) else { return false }
        return hiddenXAccountIDs.contains(id)
    }

    func isXAccountHidden(_ account: KnownXAccount) -> Bool {
        !account.tokens.isDisjoint(with: hiddenXAccountIDs)
    }

    func setXAccountHidden(_ accountId: String, hidden: Bool) {
        guard let id = XSourceURL.normalizeAccountId(accountId) else { return }
        if hidden { hiddenXAccountIDs.insert(id) }
        else { hiddenXAccountIDs.remove(id) }
    }

    func setXAccountHidden(_ account: KnownXAccount, hidden: Bool) {
        var next = hiddenXAccountIDs
        next.subtract(account.tokens)
        if hidden, let id = XSourceURL.normalizeAccountId(account.accountId) {
            next.insert(id)
        }
        if next != hiddenXAccountIDs {
            hiddenXAccountIDs = next
        }
    }

    func rememberXAccounts(
        _ accounts: [XAccountItem],
        legacyDefaultId: String?,
        allowEmptyOverwrite: Bool = false
    ) {
        let incoming = accounts.map(\.knownAccount)
        if incoming.isEmpty && !allowEmptyOverwrite && !knownXAccounts.isEmpty {
            // Do not erase known cluster X accounts when failing over to a replica node without local X cookies.
            return
        }
        let snapshots: [KnownXAccount]
        if allowEmptyOverwrite {
            snapshots = incoming
        } else {
            var merged = incoming
            var seenTokens = Set(incoming.flatMap(\.tokens))
            for previous in knownXAccounts where seenTokens.isDisjoint(with: previous.tokens) {
                merged.append(previous)
                seenTokens.formUnion(previous.tokens)
            }
            snapshots = merged
        }
        // An offline selection can be a handle or user ID from the source URL.
        var hidden = hiddenXAccountIDs
        for account in snapshots where !account.tokens.isDisjoint(with: hidden) {
            hidden.subtract(account.tokens)
            hidden.insert(account.accountId)
        }
        if hidden != hiddenXAccountIDs { hiddenXAccountIDs = hidden }
        knownXAccounts = snapshots
        if let normalizedDefault = XSourceURL.normalizeAccountId(legacyDefaultId) {
            legacyDefaultXAccountId = normalizedDefault
        } else if allowEmptyOverwrite || snapshots.isEmpty {
            legacyDefaultXAccountId = nil
        }
        defaults.set(try? JSONEncoder().encode(snapshots), forKey: "reader.knownXAccounts")
        defaults.set(legacyDefaultXAccountId, forKey: "reader.legacyDefaultXAccountId")
    }

    func resetAllStealthHiding() {
        hiddenTimelineViews = []
        hiddenXAccountIDs = []
    }

    func clearServerXAccountCache() {
        hiddenXAccountIDs = []
        knownXAccounts = []
        legacyDefaultXAccountId = nil
        defaults.removeObject(forKey: "reader.knownXAccounts")
        defaults.removeObject(forKey: "reader.legacyDefaultXAccountId")
    }

    func remember(_ term: String) {
        guard let q = term.subscriptionField else { return }
        recentSearches = [q] + recentSearches.filter {
            $0.caseInsensitiveCompare(q) != .orderedSame
        }.prefix(7)
    }

    private func save(_ value: Any, _ key: String) {
        defaults.set(value, forKey: "reader.\(key)")
    }
}

extension XAccountItem {
    var knownAccount: ReaderPreferences.KnownXAccount {
        .init(
            accountId: accountId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
            displayHandle: displayHandle,
            userHandle: userHandle,
            userId: userId,
            userName: userName,
            userAvatar: userAvatar
        )
    }
}

extension TranslationLanguage {
    static let readerLanguages: [Self] = [.zhCN, .zhTW, .en, .ja, .frFR]

    var label: String {
        switch self {
        case .zhCN: "简体中文"
        case .zhTW: "繁體中文"
        case .en: "English"
        case .ja: "日本語"
        case .frFR: "Français"
        }
    }
}
