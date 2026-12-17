import SuhuiCore
import SwiftUI
import UIKit

struct EntryRowView: View {
    @Environment(AppState.self) private var state
    let entry: EntrySummary
    let starred: Bool
    let queued: Bool
    var showUnreadDot: Bool = true

    private var thumbnail: URL? {
        let feed = entry.feedId.flatMap { state.feedsById[$0] }
        return entry.media?.lazy.compactMap { media -> URL? in
            let candidate = media.previewImageUrl ?? ((media.type == "photo" || media.type == "image") ? media.url : nil)
            return resolvedWebURL(candidate, relativeTo: entry.url, feed?.siteUrl, feed?.url)
        }.first
    }

    var body: some View {
        let p = state.preferences.palette
        let feed = entry.feedId.flatMap { state.feedsById[$0] }
        let source = state.displayFeedName(feedId: entry.feedId)
        let title = displayTitle(entry.title)

        HStack(alignment: .top, spacing: 10) {
            if showUnreadDot {
                Circle()
                    .fill(entry.read ? Color.clear : p.accent)
                    .frame(width: 7, height: 7)
                    .padding(.top, 6)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 6) {
                    FeedAvatarView(feed: feed, title: source, size: 18)
                    Text(source).lineLimit(1)
                    Spacer(minLength: 2)
                    if entry.publishedAt > 0 {
                        Text(conciseRelativeTime(entry.publishedAt))
                            .lineLimit(1).layoutPriority(1)
                    }
                    if starred {
                        Image(systemName: "star.fill")
                            .foregroundStyle(p.ornament)
                            .accessibilityLabel("已收藏")
                    }
                    if queued {
                        Image(systemName: "clock").accessibilityLabel("稍后读")
                    }
                    if entry.hasCachedContent {
                        Image(systemName: "arrow.down.circle.fill")
                            .foregroundStyle(p.accent)
                            .accessibilityLabel("已离线缓存")
                    }
                }
                .font(.caption).foregroundStyle(.secondary)

                Text(title)
                    .font(.body.weight(entry.read ? .regular : .semibold))
                    .foregroundStyle(entry.read ? .secondary : .primary)
                    .lineLimit(3)

                if let raw = entry.description, let summary = plainText(raw).subscriptionField, summary != title {
                    Text(summary)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let thumbnail {
                CachedThumbnailView(url: thumbnail)
            }
        }
        .padding(.vertical, 5)
    }

    private func plainText(_ html: String) -> String {
        let stripped = html
            .replacingOccurrences(of: #"(?is)<(script|style)\b[^>]*>.*?</\1\s*>"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: "<[^>]+>", with: " ", options: .regularExpression)
        return decodeHTMLEntities(stripped)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

private struct CachedThumbnailView: View {
    @Environment(AppState.self) private var state
    let url: URL
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 68, height: 68)
                    .clipShape(.rect(cornerRadius: 10))
                    .accessibilityHidden(true)
            } else if !failed {
                state.preferences.palette.accent.opacity(0.06)
                    .frame(width: 68, height: 68)
                    .clipShape(.rect(cornerRadius: 10))
                    .accessibilityHidden(true)
            }
        }
        .task(id: url) {
            image = nil
            failed = false
            if let cached = try? await state.imageCache?.loadCachedImage(for: url),
               let decoded = UIImage(data: cached.data) {
                image = decoded
                return
            }
            guard state.isOnline else {
                failed = true
                return
            }
            if let fetched = await state.imageCache?.fetchAndCacheImage(for: url),
               !Task.isCancelled,
               let decoded = UIImage(data: fetched.data) {
                image = decoded
            } else if !Task.isCancelled {
                failed = true
            }
        }
    }
}
