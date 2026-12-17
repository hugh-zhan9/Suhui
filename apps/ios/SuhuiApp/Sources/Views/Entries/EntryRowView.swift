import SuhuiCore
import SwiftUI
import UIKit

struct EntryRowModel: Equatable, Identifiable, Sendable {
    let id: String
    let entry: EntrySummary
    let sourceName: String
    let avatarURL: URL?
    let title: String
    let summary: String?
    let relativeTime: String
    let thumbnailURL: URL?

    private static let scriptStyleRegex = try! NSRegularExpression(
        pattern: #"<(script|style)\b[^>]*>[\s\S]*?</\1\s*>"#,
        options: .caseInsensitive
    )
    private static let tagRegex = try! NSRegularExpression(pattern: #"<[^>]+>|<[^>]*$"#)
    private static let whitespaceRegex = try! NSRegularExpression(pattern: #"\s+"#)

    static func buildBatch(
        entries: [EntrySummary],
        feedsById: [String: FeedItem],
        feedNamesById: [String: String],
        feedAvatarURLsById: [String: URL]
    ) -> [EntryRowModel] {
        let now = Date()
        let calendar = Calendar.current
        return entries.map { entry in
            let feed = entry.feedId.flatMap { feedsById[$0] }
            let sourceName = entry.feedId.flatMap { feedNamesById[$0] } ?? "未知来源"
            let avatarURL = entry.feedId.flatMap { feedAvatarURLsById[$0] }
            let title = displayTitle(entry.title)
            let summary: String?
            if let raw = entry.description,
               let plain = extractPreviewText(raw).subscriptionField,
               plain != title {
                summary = plain
            } else {
                summary = nil
            }
            let thumbnailURL = entry.media?.lazy.compactMap { media -> URL? in
                let candidate = media.previewImageUrl ?? ((media.type == "photo" || media.type == "image") ? media.url : nil)
                return resolvedWebURL(candidate, relativeTo: entry.url, feed?.siteUrl, feed?.url)
            }.first
            let relativeTime = entry.publishedAt > 0
                ? conciseRelativeTime(entry.publishedAt, now: now, calendar: calendar)
                : ""

            return EntryRowModel(
                id: entry.id,
                entry: entry,
                sourceName: sourceName,
                avatarURL: avatarURL,
                title: title,
                summary: summary,
                relativeTime: relativeTime,
                thumbnailURL: thumbnailURL
            )
        }
    }

    private static func extractPreviewText(_ html: String) -> String {
        guard !html.isEmpty else { return "" }
        // A 2-line preview never needs to regex-strip tens of KB of full-article HTML.
        let sample = html.count > 2_400 ? String(html.prefix(2_400)) : html
        let mutable = NSMutableString(string: sample)
        let fullRange = NSRange(location: 0, length: mutable.length)
        scriptStyleRegex.replaceMatches(in: mutable, range: fullRange, withTemplate: " ")
        tagRegex.replaceMatches(in: mutable, range: NSRange(location: 0, length: mutable.length), withTemplate: " ")
        let decoded = decodeHTMLEntities(mutable as String)
        let collapsed = NSMutableString(string: decoded)
        whitespaceRegex.replaceMatches(
            in: collapsed,
            range: NSRange(location: 0, length: collapsed.length),
            withTemplate: " "
        )
        let trimmed = (collapsed as String).trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count > 240 ? String(trimmed.prefix(240)) : trimmed
    }
}

struct EntryRowView: View, Equatable {
    let model: EntryRowModel
    let starred: Bool
    let queued: Bool
    var showUnreadDot: Bool = true
    let palette: AppPalette
    let imageCache: ImageDiskCache?
    let isOnline: Bool

    nonisolated static func == (lhs: EntryRowView, rhs: EntryRowView) -> Bool {
        lhs.model == rhs.model &&
            lhs.starred == rhs.starred &&
            lhs.queued == rhs.queued &&
            lhs.showUnreadDot == rhs.showUnreadDot &&
            lhs.palette == rhs.palette &&
            lhs.isOnline == rhs.isOnline
    }

    var body: some View {
        let entry = model.entry

        HStack(alignment: .top, spacing: 10) {
            if showUnreadDot {
                Circle()
                    .fill(entry.read ? Color.clear : palette.accent)
                    .frame(width: 7, height: 7)
                    .padding(.top, 6)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 6) {
                    FeedAvatarView(
                        avatarURL: model.avatarURL,
                        title: model.sourceName,
                        size: 18,
                        accent: palette.accent,
                        diskCache: imageCache,
                        isOnline: isOnline
                    )
                    Text(model.sourceName).lineLimit(1)
                    Spacer(minLength: 2)
                    if !model.relativeTime.isEmpty {
                        Text(model.relativeTime)
                            .lineLimit(1).layoutPriority(1)
                    }
                    if starred {
                        Image(systemName: "star.fill")
                            .foregroundStyle(palette.ornament)
                            .accessibilityLabel("已收藏")
                    }
                    if queued {
                        Image(systemName: "clock").accessibilityLabel("稍后读")
                    }
                    if entry.hasCachedContent {
                        Image(systemName: "arrow.down.circle.fill")
                            .foregroundStyle(palette.accent)
                            .accessibilityLabel("已离线缓存")
                    }
                }
                .font(.caption).foregroundStyle(.secondary)

                Text(model.title)
                    .font(.body.weight(entry.read ? .regular : .semibold))
                    .foregroundStyle(entry.read ? .secondary : .primary)
                    .lineLimit(3)

                if let summary = model.summary {
                    Text(summary)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let thumbnail = model.thumbnailURL {
                CachedThumbnailView(
                    url: thumbnail,
                    accent: palette.accent,
                    diskCache: imageCache,
                    isOnline: isOnline
                )
            }
        }
        .padding(.vertical, 5)
    }
}

private struct CachedThumbnailView: View {
    private static let maxPixelSize = 204 // 68pt * 3x Retina

    let url: URL
    let accent: Color
    let diskCache: ImageDiskCache?
    let isOnline: Bool

    @State private var loadedImage: UIImage?
    @State private var loadedURL: URL?
    @State private var failed = false

    var body: some View {
        let image: UIImage? = {
            if loadedURL == url, let loadedImage { return loadedImage }
            return ImageMemoryCache.shared.cachedImage(for: url, maxPixelSize: Self.maxPixelSize)
        }()

        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 68, height: 68)
                    .clipShape(.rect(cornerRadius: 10))
                    .accessibilityHidden(true)
            } else if !failed {
                accent.opacity(0.06)
                    .frame(width: 68, height: 68)
                    .clipShape(.rect(cornerRadius: 10))
                    .accessibilityHidden(true)
            }
        }
        .task(id: url) {
            if let hit = ImageMemoryCache.shared.cachedImage(for: url, maxPixelSize: Self.maxPixelSize) {
                loadedImage = hit
                loadedURL = url
                failed = false
                return
            }
            failed = false
            if let decoded = await ImageMemoryCache.shared.loadImage(
                for: url,
                maxPixelSize: Self.maxPixelSize,
                diskCache: diskCache,
                allowNetwork: isOnline
            ), !Task.isCancelled {
                loadedImage = decoded
                loadedURL = url
            } else if !Task.isCancelled {
                failed = true
            }
        }
    }
}
