import Foundation
import ImageIO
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

    private struct ResolvedColors {
        let accent: Color
        let ornament: Color
        let canvas: Color
        let card: Color
    }

    private static let resolvedTable: [AppPalette: ResolvedColors] = {
        func pair(_ light: UInt32, _ dark: UInt32) -> Color {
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
        var table: [AppPalette: ResolvedColors] = [:]
        for palette in AppPalette.allCases {
            let c = palette.colors
            table[palette] = ResolvedColors(
                accent: pair(c.light, c.dark),
                ornament: pair(c.gold, c.gold),
                canvas: pair(c.bg, c.night),
                card: pair(c.card, c.dim)
            )
        }
        return table
    }()

    var accent: Color { Self.resolvedTable[self]!.accent }
    var ornament: Color { Self.resolvedTable[self]!.ornament }
    var canvas: Color { Self.resolvedTable[self]!.canvas }
    var card: Color { Self.resolvedTable[self]!.card }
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

func conciseRelativeTime(_ ms: Int64, now: Date = Date(), calendar: Calendar = .current) -> String {
    guard ms > 0 else { return "" }
    let date = Date(timeIntervalSince1970: Double(ms) / 1_000)
    let delta = Int(now.timeIntervalSince(date))
    let days = calendar.dateComponents(
        [.day],
        from: calendar.startOfDay(for: date),
        to: calendar.startOfDay(for: now)
    ).day ?? 0

    if days == 0 && delta >= 0 {
        if delta < 60 { return "刚刚" }
        if delta < 3_600 { return "\(delta / 60)分钟前" }
        return "\(delta / 3_600)小时前"
    }
    if days == 1 { return "昨天" }
    if (2...6).contains(days) { return "\(days)天前" }
    return "\(calendar.component(.month, from: date))月\(calendar.component(.day, from: date))日"
}

// MARK: - In-Memory Downsampled Image Cache (Zero Main-Thread Decoding)

final class ImageMemoryCache: @unchecked Sendable {
    static let shared = ImageMemoryCache()

    private let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 360
        c.totalCostLimit = 48 * 1024 * 1024
        return c
    }()

    private func cacheKey(url: URL, maxPixelSize: Int) -> NSString {
        "\(url.absoluteString)|\(maxPixelSize)" as NSString
    }

    func cachedImage(for url: URL, maxPixelSize: Int) -> UIImage? {
        cache.object(forKey: cacheKey(url: url, maxPixelSize: maxPixelSize))
    }

    func store(_ image: UIImage, for url: URL, maxPixelSize: Int) {
        let cost = image.cgImage.map { $0.bytesPerRow * $0.height }
            ?? Int(image.size.width * image.size.height * image.scale * image.scale * 4)
        cache.setObject(image, forKey: cacheKey(url: url, maxPixelSize: maxPixelSize), cost: max(1, cost))
    }

    func clearAll() {
        cache.removeAllObjects()
    }

    func loadImage(
        for url: URL,
        maxPixelSize: Int,
        diskCache: ImageDiskCache?,
        allowNetwork: Bool
    ) async -> UIImage? {
        if let hit = cachedImage(for: url, maxPixelSize: maxPixelSize) {
            return hit
        }
        let data: Data?
        if let cached = try? await diskCache?.loadCachedImage(for: url) {
            data = cached.data
        } else if allowNetwork {
            if let fetched = await diskCache?.fetchAndCacheImage(for: url) {
                data = fetched.data
            } else if diskCache == nil {
                data = try? await URLSession.shared.data(from: url).0
            } else {
                data = nil
            }
        } else {
            data = nil
        }
        guard !Task.isCancelled, let data else { return nil }

        let decoded: UIImage? = await Task.detached(priority: .userInitiated) {
            Self.downsample(data: data, maxPixelSize: maxPixelSize)
        }.value

        guard !Task.isCancelled, let decoded else { return nil }
        store(decoded, for: url, maxPixelSize: maxPixelSize)
        return decoded
    }

    private static func downsample(data: Data, maxPixelSize: Int) -> UIImage? {
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
            return UIImage(data: data)
        }
        let thumbnailOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(32, maxPixelSize),
        ]
        if let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary) {
            return UIImage(cgImage: cgImage)
        }
        return UIImage(data: data)
    }
}

struct FeedAvatarView: View {
    @Environment(AppState.self) private var state
    let avatarURL: URL?
    let title: String
    var size: CGFloat = 30
    private var explicitAccent: Color?
    private var explicitDiskCache: ImageDiskCache?
    private var explicitIsOnline: Bool?

    @State private var loadedImage: UIImage?
    @State private var loadedURL: URL?

    init(feed: FeedItem?, title: String, size: CGFloat = 30) {
        self.avatarURL = resolvedWebURL(feed?.image, relativeTo: feed?.siteUrl, feed?.url)
        self.title = title
        self.size = size
        self.explicitAccent = nil
        self.explicitDiskCache = nil
        self.explicitIsOnline = nil
    }

    init(
        avatarURL: URL?,
        title: String,
        size: CGFloat = 30,
        accent: Color,
        diskCache: ImageDiskCache?,
        isOnline: Bool
    ) {
        self.avatarURL = avatarURL
        self.title = title
        self.size = size
        self.explicitAccent = accent
        self.explicitDiskCache = diskCache
        self.explicitIsOnline = isOnline
    }

    private var pixelSize: Int { Int(ceil(size * 3)) }

    var body: some View {
        let color = explicitAccent ?? state.preferences.palette.accent
        let image: UIImage? = {
            guard let url = avatarURL else { return nil }
            if loadedURL == url, let loadedImage { return loadedImage }
            return ImageMemoryCache.shared.cachedImage(for: url, maxPixelSize: pixelSize)
        }()

        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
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
        .task(id: avatarURL) {
            guard let url = avatarURL else {
                loadedImage = nil
                loadedURL = nil
                return
            }
            if let hit = ImageMemoryCache.shared.cachedImage(for: url, maxPixelSize: pixelSize) {
                loadedImage = hit
                loadedURL = url
                return
            }
            let diskCache = explicitDiskCache ?? state.imageCache
            let allowNetwork = explicitIsOnline ?? state.isOnline
            if let decoded = await ImageMemoryCache.shared.loadImage(
                for: url,
                maxPixelSize: pixelSize,
                diskCache: diskCache,
                allowNetwork: allowNetwork
            ), !Task.isCancelled {
                loadedImage = decoded
                loadedURL = url
            }
        }
    }
}
