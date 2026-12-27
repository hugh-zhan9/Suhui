import SuhuiCore
import SwiftUI

struct ReadingQueueView: View {
    @Environment(AppState.self) private var state
    @State private var status: ReadingQueueStatus = .pending
    @State private var remoteStats: ReadingQueueStats?

    private var stats: ReadingQueueStats {
        let pendingQueue = state.pendingOps.contains { op in
            switch op.action {
            case .queueAdd, .queueComplete, .queueRemove: true
            default: false
            }
        }
        if state.canUseServer, !pendingQueue, !state.hasAnyStealthFilterActive, let remoteStats { return remoteStats }
        let visibleQueue = state.visibleReadingQueue
        let now = Int64(Date().timeIntervalSince1970 * 1_000)
        let completionTimes = visibleQueue.compactMap(\.completedAt)
        let day: Int64 = 86_400_000
        return .init(pending: visibleQueue.count { $0.status == .pending },
                     completedLast7Days: completionTimes.count { $0 >= now - 7 * day },
                     completedLast30Days: completionTimes.count { $0 >= now - 30 * day })
    }

    var body: some View {
        let p = state.preferences.palette
        let stats = self.stats
        let items = state.visibleReadingQueue.filter { $0.status == status }
        let itemIDs = items.map(\.entryId)
        List {
            Section {
                Picker("状态", selection: $status) {
                    Text("待读").tag(ReadingQueueStatus.pending)
                    Text("已完成").tag(ReadingQueueStatus.completed)
                }
                .pickerStyle(.segmented)
                HStack {
                    Text("待读 \(stats.pending)")
                    Spacer()
                    Text("近 7 天完成 \(stats.completedLast7Days)")
                    Spacer()
                    Text("近 30 天完成 \(stats.completedLast30Days)")
                }
                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            .listRowBackground(p.card)
            if items.isEmpty {
                ContentUnavailableView(status == .pending ? "没有待读文章" : "没有已完成文章", systemImage: "clock")
                    .listRowBackground(Color.clear)
            }
            ForEach(items, id: \.entryId) { item in
                NavigationLink {
                    EntryReaderView(entryID: item.entryId, navigationIDs: itemIDs)
                } label: {
                    QueueRow(item: item)
                }
                .listRowBackground(p.card)
                .swipeActions {
                    Button("移出", systemImage: "trash", role: .destructive) {
                        Task { await state.removeReadingQueue(entryId: item.entryId) }
                    }
                    if item.status == .pending {
                        Button("完成", systemImage: "checkmark") {
                            Task { await state.completeReadingQueue(entryId: item.entryId) }
                        }
                        .tint(p.accent)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle("稍后读")
        .task(id: [String(state.dataRevision), String(state.canUseServer), state.stealthFilterRevisionKey]) { await loadStats() }
        .refreshable {
            await state.syncNow()
            await loadStats()
        }
    }

    private func loadStats() async {
        remoteStats = nil
        guard state.canUseServer, !state.hasAnyStealthFilterActive else { return }
        do {
            let stats = try await state.requireClient().readingQueueStats()
            try Task.checkCancellation()
            remoteStats = stats
        } catch SuhuiAPIError.networkError {
            // The queue snapshot supplies offline statistics.
        } catch { state.report(error) }
    }
}

private struct QueueRow: View {
    @Environment(AppState.self) private var state
    let item: ReadingQueueItem
    @State private var title: String?
    @State private var feedID: String?
    @State private var cached = false

    var body: some View {
        let p = state.preferences.palette
        let feed = feedID.flatMap { state.feedsById[$0] }
        let source = state.displayFeedName(feedId: feedID, fallback: "")
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if !source.isEmpty {
                    FeedAvatarView(feed: feed, title: source, size: 18)
                    Text(source).lineLimit(1)
                }
                Spacer(minLength: 2)
                Text("\(item.status == .pending ? "加入" : "完成") · \(conciseRelativeTime(item.completedAt ?? item.addedAt))")
                    .lineLimit(1).layoutPriority(1)
                if cached {
                    Image(systemName: "arrow.down.circle.fill")
                        .foregroundStyle(p.accent)
                        .accessibilityLabel("已离线缓存")
                }
            }
            .font(.caption).foregroundStyle(.secondary)
            Text(displayTitle(title))
                .font(.body.weight(.medium))
                .lineLimit(2)
        }
        .padding(.vertical, 3)
        .task(id: state.dataRevision) {
            do {
                guard let store = state.sqliteStore else { return }
                let entry = try await store.loadEntryDetail(id: item.entryId)
                let hasContent = try await store.hasCachedContent(entryID: item.entryId)
                try Task.checkCancellation()
                title = entry?.title
                feedID = entry?.feedId
                cached = hasContent
            } catch { state.report(error) }
        }
    }
}
