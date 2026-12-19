import Foundation
import SuhuiCore
import SwiftUI
import UIKit

extension VocabStatus {
    var displayLabel: String {
        switch self {
        case .new: "新词"
        case .learning: "巩固中"
        case .mastered: "已掌握"
        }
    }

    func badgeColor(palette: AppPalette) -> Color {
        switch self {
        case .new: palette.ornament
        case .learning: palette.accent
        case .mastered: .green
        }
    }
}

extension VocabContextSource {
    var displayLabel: String {
        switch self {
        case .rss: "订阅原文"
        case .readability: "提取全文"
        case .xReply: "X 回复"
        }
    }
}

extension VocabSourceFilter {
    var displayLabel: String {
        switch self {
        case .all: "全部"
        case .rss: "RSS"
        case .x: "X"
        }
    }
}

enum VocabFormatting {
    static func formatPhonetic(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if trimmed.hasPrefix("/") && trimmed.hasSuffix("/") { return trimmed }
        return "/\(trimmed)/"
    }

    static func formatDictionarySummary(_ entry: DictionaryEntry) -> String? {
        let primary = entry.translation?.trimmingCharacters(in: .whitespacesAndNewlines)
        let secondary = entry.definition?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let primary, !primary.isEmpty {
            return primary
        }
        if let secondary, !secondary.isEmpty {
            return secondary
        }
        return nil
    }

    static func formatAiNoteMarkdown(_ explanation: AiContextExplanation) -> String {
        let raw = explanation.rawMarkdown.trimmingCharacters(in: .whitespacesAndNewlines)
        if !raw.isEmpty { return raw }
        var sections: [String] = []
        let meaning = explanation.contextMeaning.trimmingCharacters(in: .whitespacesAndNewlines)
        if !meaning.isEmpty {
            sections.append("**当前语境含义**\n\(meaning)")
        }
        if let slang = explanation.slangOrNuance?.trimmingCharacters(in: .whitespacesAndNewlines), !slang.isEmpty {
            sections.append("**俚语 / 语气拆解**\n\(slang)")
        }
        if let grammar = explanation.grammarNotes?.trimmingCharacters(in: .whitespacesAndNewlines), !grammar.isEmpty {
            sections.append("**搭配与句法**\n\(grammar)")
        }
        let examples = explanation.examples
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !examples.isEmpty {
            sections.append("**迁移例句**\n" + examples.map { "- \($0)" }.joined(separator: "\n"))
        }
        return sections.joined(separator: "\n\n")
    }

    static func detectLanguage(for text: String) -> String {
        for scalar in text.unicodeScalars {
            let v = scalar.value
            if (0x3040...0x30FF).contains(v) || (0x31F0...0x31FF).contains(v) {
                return "ja"
            }
            if (0xAC00...0xD7AF).contains(v) || (0x1100...0x11FF).contains(v) {
                return "ko"
            }
        }
        return "en"
    }

    static func languageLabel(for code: String) -> String {
        switch EnglishTokenizer.normalizeLanguageCode(code) {
        case "en": "英语"
        case "ja": "日语"
        case "fr": "法语"
        case "es": "西班牙语"
        case "de": "德语"
        case "ko": "韩语"
        case "zh": "中文"
        case let other: other.uppercased()
        }
    }

    static func isXContext(_ context: VocabContextWithEntry) -> Bool {
        if context.source == .xReply { return true }
        if XSourceURL.isXSourceURL(context.feedUrl) { return true }
        if let urlStr = context.articleUrl?.lowercased(),
           let host = URL(string: urlStr)?.host,
           ["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"].contains(host) {
            return true
        }
        return false
    }

    static func formatIntervalDays(_ days: Double) -> String {
        guard days.isFinite, days > 0 else { return "稍后" }
        if days < 0.04 {
            let mins = max(1, Int((days * 24 * 60).rounded()))
            return "\(mins) 分钟"
        }
        if days < 1.0 {
            let hours = max(1, Int((days * 24).rounded()))
            return "\(hours) 小时"
        }
        if days < 30 {
            return "\(max(1, Int(days.rounded()))) 天"
        }
        if days < 365 {
            let months = days / 30.0
            if months < 10 {
                return String(format: "%.1f 个月", months)
            }
            return "\(Int(months.rounded())) 个月"
        }
        return String(format: "%.1f 年", days / 365.0)
    }

    static func styledSentence(
        _ sentence: String,
        highlighting target: String,
        cloze: Bool = false,
        accent: Color
    ) -> AttributedString {
        let trimmedTarget = target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sentence.isEmpty, !trimmedTarget.isEmpty else {
            return AttributedString(sentence)
        }

        let isAsciiWord = trimmedTarget.range(
            of: #"^[A-Za-z0-9](?:[A-Za-z0-9'’ -]*[A-Za-z0-9])?$"#,
            options: .regularExpression
        ) != nil
        let escaped = NSRegularExpression.escapedPattern(for: trimmedTarget)
        let pattern = isAsciiWord ? "\\b\(escaped)\\b" : escaped
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else {
            return AttributedString(sentence)
        }
        let nsSentence = sentence as NSString
        let matches = regex.matches(in: sentence, range: NSRange(location: 0, length: nsSentence.length))
        guard !matches.isEmpty else {
            return AttributedString(sentence)
        }

        let uiAccent = UIColor(accent)
        let boldFont = UIFont.preferredFont(forTextStyle: .body).withWeight(.semibold)
        var highlightAttrs: [NSAttributedString.Key: Any] = [
            .foregroundColor: uiAccent,
            .font: boldFont,
        ]
        if cloze {
            highlightAttrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
        } else {
            highlightAttrs[.backgroundColor] = uiAccent.withAlphaComponent(0.16)
        }

        let mutable = NSMutableAttributedString()
        var cursor = 0
        for match in matches {
            if match.range.location > cursor {
                let prefixText = nsSentence.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
                mutable.append(NSAttributedString(string: prefixText))
            }
            let matchedText = nsSentence.substring(with: match.range)
            mutable.append(NSAttributedString(string: cloze ? " ______ " : matchedText, attributes: highlightAttrs))
            cursor = NSMaxRange(match.range)
        }
        if cursor < nsSentence.length {
            mutable.append(NSAttributedString(string: nsSentence.substring(from: cursor)))
        }
        return AttributedString(mutable)
    }
}

private extension UIFont {
    func withWeight(_ weight: UIFont.Weight) -> UIFont {
        let descriptor = fontDescriptor.addingAttributes([
            .traits: [UIFontDescriptor.TraitKey.weight: weight],
        ])
        return UIFont(descriptor: descriptor, size: pointSize)
    }
}
