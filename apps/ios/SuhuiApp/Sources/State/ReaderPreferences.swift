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
    var hideNotificationsView: Bool { didSet { save(hideNotificationsView, "hideNotificationsView") } }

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
        hideNotificationsView = defaults.object(forKey: "reader.hideNotificationsView") as? Bool ?? false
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
