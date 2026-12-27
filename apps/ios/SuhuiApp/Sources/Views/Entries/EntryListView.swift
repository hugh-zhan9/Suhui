import SuhuiCore
import SwiftUI

enum EntryFilter: Hashable {
    case all(view: Int? = nil)
    case unread(view: Int? = nil)
    case todayUnread
    case starred(view: Int? = nil)
    case feed(String)
    case category(SubscriptionCategory, view: Int? = nil)

    var feedID: String? {
        if case let .feed(id) = self { return id }
        return nil
    }

    var view: Int? {
        switch self {
        case let .all(view), let .unread(view), let .starred(view), let .category(_, view):
            view
        case .todayUnread, .feed:
            nil
        }
    }

    var isUnreadOnly: Bool {
        switch self {
        case .unread, .todayUnread: true
        case .all, .starred, .feed, .category: false
        }
    }

    var isStarred: Bool {
        if case .starred = self { return true }
        return false
    }
}

struct EntryListView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    @Environment(\.isPresented) private var isPresented
    let title: String
    let filter: EntryFilter

    @State private var filterRevision: String?
    @State private var entries: [EntrySummary] = []
    @State private var rowModels: [EntryRowModel] = []
    @State private var entryIDs: [String] = []
    @State private var query = Query()
    @State private var limit = 50
    @State private var hasLocalMore = false
    @State private var remoteCursor: String?
    @State private var remoteFeedIndex = 0
    @State private var hasRemoteMore = true
    @State private var loading = false
    @State private var initialized = false
    @State private var historyStatus: String?
    @State private var hasHistory = true

    private struct Query: Equatable {
        var unread = false
        var ordering = SQLiteStore.EntryOrder.newest
    }

    private var onlyUnread: Bool { filter.isUnreadOnly || query.unread }

    private var showsUnreadFilter: Bool {
        switch filter {
        case .all, .feed, .category: true
        case .unread, .todayUnread, .starred: false
        }
    }

    private var today: Range<Int64>? {
        guard case .todayUnread = filter,
              let day = Calendar.current.dateInterval(of: .day, for: Date()) else { return nil }
        return Int64(day.start.timeIntervalSince1970 * 1_000)..<Int64(day.end.timeIntervalSince1970 * 1_000)
    }

    private var isFilterHidden: Bool {
        if let v = filter.view, state.excludedTimelineViews.contains(v) { return true }
        if let fid = filter.feedID, state.isFeedHidden(fid) { return true }
        return false
    }

    private var categoryFeedIDs: [String]? {
        guard case let .category(category, view) = filter else { return nil }
        return Set(
            state.visibleSubscriptions
                .filter { SubscriptionCategory($0.category) == category && (view == nil || $0.view == view) }
                .compactMap(\.feedId)
        ).sorted()
    }

    var body: some View {
        let p = state.preferences.palette
        List {
            if entries.isEmpty && (initialized || state.isSyncing || state.visibleSubscriptions.isEmpty) {
                emptyState.listRowBackground(Color.clear)
            }
            ForEach(filterRevision == state.stealthFilterRevisionKey ? rowModels : []) { model in
                let entry = model.entry
                let starred = state.collections.contains(entry.id)
                let queued = state.isQueued(entry.id)
                NavigationLink {
                    EntryReaderView(entryID: entry.id, navigationIDs: entryIDs)
                } label: {
                    EntryRowView(
                        model: model,
                        starred: starred,
                        queued: queued,
                        showUnreadDot: !filter.isUnreadOnly,
                        palette: p,
                        imageCache: state.imageCache,
                        isOnline: state.isOnline
                    )
                    .equatable()
                }
                .listRowBackground(p.card)
                .listRowSeparator(.hidden)
                .swipeActions(edge: .leading) {
                    Button(entry.read ? "标为未读" : "标为已读", systemImage: entry.read ? "circle" : "checkmark") {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { await state.markEntriesRead(entryIds: [entry.id], read: !entry.read) }
                    }
                    .tint(p.accent)
                }
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button(starred ? "取消收藏" : "收藏", systemImage: starred ? "star.slash" : "star") {
                        let view = state.subscriptions.first { $0.feedId == entry.feedId }?.view ?? 0
                        Task { await state.toggleStar(entryId: entry.id, feedId: entry.feedId, view: view) }
                    }
                    .tint(p.ornament)
                    Button(queued ? "移出稍后读" : "稍后读", systemImage: "clock") {
                        Task { await state.toggleReadingQueue(entryId: entry.id) }
                    }
                    .tint(p.accent)
                }
            }
            if initialized && !entries.isEmpty && (hasLocalMore || (state.isOnline && hasRemoteMore)) {
                Group {
                    if loading { ProgressView() }
                    else { Button("加载更多") { Task { await loadMore() } } }
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
                .task(id: entries.last?.id) {
                    if !entries.isEmpty { await loadMore() }
                }
            } else if loading && !entries.isEmpty {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
            if let feedID = filter.feedID, !isFilterHidden, state.capabilities?.feedHistory == true {
                Section {
                    Button("补抓网站历史文章", systemImage: "clock.arrow.circlepath") {
                        Task { await loadHistory(feedID) }
                    }
                    .disabled(loading || !state.isOnline || !hasHistory)
                    if let historyStatus { Text(historyStatus).font(.footnote).foregroundStyle(.secondary) }
                }
                .listRowBackground(p.card)
            }
        }
        .listStyle(.insetGrouped)
        .listRowSpacing(8)
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle(isFilterHidden ? "" : title)
        .navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .top, spacing: 0) {
            if showsUnreadFilter { filters }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker("排序", selection: $query.ordering) {
                        Text("最新优先").tag(SQLiteStore.EntryOrder.newest)
                        Text("最早优先").tag(SQLiteStore.EntryOrder.oldest)
                        Text("未读优先").tag(SQLiteStore.EntryOrder.unreadFirst)
                    }
                    Button("刷新", systemImage: "arrow.clockwise") {
                        Task { await refresh() }
                    }
                    .disabled(!state.isOnline)
                } label: {
                    Label("排序与刷新", systemImage: "arrow.up.arrow.down.circle")
                        .labelStyle(.iconOnly)
                }
            }
        }
        .task(id: "\(query)|\(state.stealthFilterRevisionKey)") { await reset() }
        .task(id: state.dataRevision) {
            if initialized {
                do { try await reloadLocal() } catch { state.report(error) }
            }
        }
        .refreshable { await refresh() }
    }

    @ViewBuilder
    private var emptyState: some View {
        if state.visibleSubscriptions.isEmpty {
            ContentUnavailableView {
                Label("还没有订阅", systemImage: "dot.radiowaves.left.and.right")
            } actions: {
                if case .unread = filter, isPresented {
                    Button("前往订阅") { dismiss() }
                }
            }
        } else if state.isSyncing || loading {
            ProgressView("正在加载文章…").frame(maxWidth: .infinity)
        } else if !state.isOnline {
            ContentUnavailableView("离线且暂无缓存文章", systemImage: "wifi.slash")
        } else if onlyUnread {
            ContentUnavailableView("未读已清空", systemImage: "checkmark.circle")
        } else {
            ContentUnavailableView("没有文章", systemImage: "doc.text")
        }
    }

    private var filters: some View {
        let p = state.preferences.palette
        return HStack(spacing: 8) {
            ForEach([false, true], id: \.self) { flag in
                Button(flag ? "仅未读" : "全部") {
                    query.unread = flag
                }
                .foregroundStyle(query.unread == flag ? p.accent : Color.primary)
                .background(query.unread == flag ? p.accent.opacity(0.15) : p.card, in: .capsule)
                .accessibilityAddTraits(query.unread == flag ? .isSelected : [])
            }
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .font(.subheadline)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.canvas)
    }

    private func localEntries(limit: Int, unread: Bool) async throws -> [EntrySummary] {
        if isFilterHidden { return [] }
        guard let store = state.sqliteStore else { return [] }
        return try await store.loadEntries(
            feedId: filter.feedID, view: filter.view, onlyUnread: unread, starredOnly: filter.isStarred,
            limit: limit, feedIDs: categoryFeedIDs, order: query.ordering, published: today,
            excludedViews: state.excludedTimelineViews, excludedFeedIDs: state.hiddenFeedIDs
        )
    }

    private func reloadLocal() async throws {
        let currentQuery = query
        let revision = state.stealthFilterRevisionKey
        let rows = try await localEntries(limit: limit + 1, unread: onlyUnread)
        try Task.checkCancellation()
        let sliced = Array(rows.prefix(limit))
        let feedsById = state.feedsById
        let feedNamesById = state.feedNamesById
        let feedAvatarURLsById = state.feedAvatarURLsById
        let built = await Task.detached(priority: .userInitiated) {
            EntryRowModel.buildBatch(
                entries: sliced,
                feedsById: feedsById,
                feedNamesById: feedNamesById,
                feedAvatarURLsById: feedAvatarURLsById
            )
        }.value
        try Task.checkCancellation()
        guard currentQuery == query, revision == state.stealthFilterRevisionKey else { return }
        filterRevision = revision
        hasLocalMore = rows.count > limit
        entries = sliced
        rowModels = built
        entryIDs = sliced.map(\.id)
    }

    private func reset() async {
        initialized = false
        limit = 50
        remoteCursor = nil
        remoteFeedIndex = 0
        hasRemoteMore = !isFilterHidden && filter != .todayUnread && categoryFeedIDs?.isEmpty != true
        do {
            try await reloadLocal()
            initialized = true
            if entries.isEmpty && state.isOnline && hasRemoteMore { await loadMore() }
        } catch { state.report(error) }
    }

    private func loadMore() async {
        guard !loading else { return }
        if isFilterHidden {
            hasRemoteMore = false
            return
        }
        let currentQuery = query
        let session = state.sessionID
        loading = true
        defer { loading = false }
        do {
            if !hasLocalMore && state.isOnline && hasRemoteMore {
                var remainingSkips = state.hasAnyStealthFilterActive ? 4 : 0
                while hasRemoteMore {
                    let feedIDs = categoryFeedIDs
                    let feedID = feedIDs.flatMap { $0.indices.contains(remoteFeedIndex) ? $0[remoteFeedIndex] : nil }
                        ?? filter.feedID
                    if let feedIDs, !feedIDs.indices.contains(remoteFeedIndex) {
                        hasRemoteMore = false
                        return
                    }
                    let (rows, page) = try await state.requireClient().listEntries(
                        feedId: feedID, view: feedID == nil ? filter.view : nil,
                        isCollection: filter.isStarred ? true : nil,
                        read: onlyUnread ? false : nil, limit: 50, cursor: remoteCursor
                    )
                    try Task.checkCancellation()
                    guard session == state.sessionID, currentQuery == query else { return }
                    try await state.sqliteStore?.saveEntrySummaries(rows)
                    guard currentQuery == query else { return }
                    if page.hasMore, let next = page.nextCursor, next != remoteCursor {
                        remoteCursor = next
                    } else {
                        remoteCursor = nil
                        remoteFeedIndex += 1
                        hasRemoteMore = feedIDs.map { remoteFeedIndex < $0.count } ?? false
                    }
                    let hidden = state.hiddenFeedIDs
                    let hasVisibleRow = hidden.isEmpty || rows.contains { row in
                        guard let id = row.feedId else { return true }
                        return !hidden.contains(id)
                    }
                    if hasVisibleRow || remainingSkips <= 0 { break }
                    remainingSkips -= 1
                }
            }
            limit = max(50, entries.count + 50)
            try await reloadLocal()
        } catch { state.report(error) }
    }

    private func refresh() async {
        guard state.isOnline else { return }
        do {
            if let feedID = filter.feedID { try await state.refreshFeed(feedId: feedID) }
            else { try await state.refreshAllFeeds() }
            await reset()
        } catch { state.report(error) }
    }

    private func loadHistory(_ id: String) async {
        loading = true
        defer { loading = false }
        do {
            let result = try await state.requireClient().loadFeedHistory(feedId: id)
            hasHistory = result.hasMore
            historyStatus = result.hasMore ? "已补抓 \(result.added) 篇" : "本次补抓 \(result.added) 篇，已到末尾"
            await state.syncNow()
            try await reloadLocal()
        } catch { state.report(error) }
    }
}
