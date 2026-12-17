import Foundation
import SuhuiCore
import SwiftUI
import UIKit

extension AppPalette {
    var colors: (
        name: String, light: UInt32, dark: UInt32, gold: UInt32,
        bg: UInt32, night: UInt32, card: UInt32, dim: UInt32
    ) {
        switch self {
        case .suhuiTeal:
            ("溯洄青绿", 0x0D7377, 0x2DD4BF, 0xE59A1A, 0xF3F6F6, 0x0C1112, 0xFFFFFF, 0x161D1F)
        case .warmPaper:
            ("暖纸墨韵", 0x2B5F5E, 0x64C5B1, 0xD97736, 0xF7F3EB, 0x141210, 0xFFFDF9, 0x1E1B18)
        case .sunsetOrange:
            ("暖橙活力", 0xD9531E, 0xFB923C, 0xE59A1A, 0xF6F5F3, 0x121110, 0xFFFFFF, 0x1C1A18)
        case .classicBlue:
            ("经典海蓝", 0x2563EB, 0x60A5FA, 0xF59E0B, 0xF5F6F8, 0x0F1115, 0xFFFFFF, 0x191C22)
        }
    }

    private func pair(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let x = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat(x >> 16) / 255,
                green: CGFloat((x >> 8) & 255) / 255,
                blue: CGFloat(x & 255) / 255,
                alpha: 1
            )
        })
    }

    var accent: Color { pair(colors.light, colors.dark) }
    var ornament: Color { pair(colors.gold, colors.gold) }
    var canvas: Color { pair(colors.bg, colors.night) }
    var card: Color { pair(colors.card, colors.dim) }
}

func displayTitle(_ value: String?, fallback: String = "无标题") -> String {
    decodeHTMLEntities(value ?? "").subscriptionField ?? fallback
}

func resolvedWebURL(_ raw: String?, relativeTo bases: String?...) -> URL? {
    guard let trimmed = decodeHTMLEntities(raw ?? "").subscriptionField else { return nil }
    let normalized = trimmed.hasPrefix("//") ? "https:\(trimmed)" : trimmed
    let baseURL = bases.lazy.compactMap { candidate -> URL? in
        guard let text = candidate?.subscriptionField, let url = URL(string: text),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              url.host?.isEmpty == false else { return nil }
        return url
    }.first
    guard let url = URL(string: normalized, relativeTo: baseURL)?.absoluteURL,
          let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
          url.host?.isEmpty == false else { return nil }
    return url
}

func conciseRelativeTime(_ ms: Int64) -> String {
    guard ms > 0 else { return "" }
    let date = Date(timeIntervalSince1970: Double(ms) / 1_000)
    let now = Date()
    let cal = Calendar.current
    let delta = Int(now.timeIntervalSince(date))
    let days = cal.dateComponents([.day], from: cal.startOfDay(for: date), to: cal.startOfDay(for: now)).day ?? 0

    if days == 0 && delta >= 0 {
        if delta < 60 { return "刚刚" }
        if delta < 3_600 { return "\(delta / 60)分钟前" }
        return "\(delta / 3_600)小时前"
    }
    if days == 1 { return "昨天" }
    if (2...6).contains(days) { return "\(days)天前" }
    return "\(cal.component(.month, from: date))月\(cal.component(.day, from: date))日"
}

struct FeedAvatarView: View {
    @Environment(AppState.self) private var state
    let feed: FeedItem?
    let title: String
    var size: CGFloat = 30

    var body: some View {
        let color = state.preferences.palette.accent
        let imageURL = resolvedWebURL(feed?.image, relativeTo: feed?.siteUrl, feed?.url)

        AsyncImage(url: imageURL) { phase in
            if let image = phase.image {
                image.resizable().scaledToFill()
            } else {
                Text(String(title.prefix(1)))
                    .font(.system(size: size * 0.52, weight: .semibold))
                    .foregroundStyle(color)
            }
        }
        .frame(width: size, height: size)
        .background(color.opacity(0.13))
        .clipShape(.rect(cornerRadius: size * 0.3))
        .accessibilityHidden(true)
    }
}
