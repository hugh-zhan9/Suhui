import SuhuiCore
import SwiftUI

struct SubscriptionCategory: Hashable, Identifiable {
    let value: String?
    var id: Self { self }
    var title: String { value ?? "未分类" }

    init(_ value: String?) {
        self.value = value?.isEmpty == false ? value : nil
    }
}

enum SubscriptionViewKind {
    static func label(for view: Int?) -> String {
        switch view {
        case nil: "全部"
        case 0: "文章"
        case 1: "社交"
        case 2: "图片"
        case 3: "视频"
        case 4: "音频"
        case 5: "通知"
        case let other?: "视图 \(other)"
        }
    }

    static func icon(for view: Int?) -> String {
        switch view {
        case nil: "square.grid.2x2"
        case 0: "doc.text"
        case 1: "bubble.left.and.bubble.right"
        case 2: "photo"
        case 3: "play.rectangle"
        case 4: "headphones"
        case 5: "bell"
        case .some: "folder"
        }
    }
}

enum SubscriptionsOverviewTarget: Hashable {
    case all(Int? = nil)
    case unread(Int? = nil)
    case starred(Int? = nil)
    case queue

    var title: String {
        switch self {
        case let .all(view):
            guard let view else { return "全部文章" }
            return "全部\(SubscriptionViewKind.label(for: view))"
        case let .unread(view):
            guard let view else { return "未读" }
            return "\(SubscriptionViewKind.label(for: view))未读"
        case let .starred(view):
            guard let view else { return "收藏" }
            return "\(SubscriptionViewKind.label(for: view))收藏"
        case .queue:
            return "稍后读"
        }
    }
}

struct SubscriptionsView: View {
    @Environment(AppState.self) private var state
    @Binding var path: NavigationPath
    @State private var selectedView: Int?
    @State private var collapsed: Set<SubscriptionCategory> = []
    @State private var countsRevision: String?
    @State private var counts: (all: Int, unread: Int)?
    @State private var starredCount: Int?
    @State private var showingAdd = false
    @State private var showingSettings = false
    @State private var xLoginAccount: XAccountItem?
    @State private var editing: SubscriptionItem?
    @State private var deleting: SubscriptionItem?
    @State private var feedError: String?

    private var feedSubscriptions: [SubscriptionItem] {
        state.visibleSubscriptions.filter { $0.feedId != nil }
    }

    private var availableViews: [Int?] {
        let present = Set(feedSubscriptions.map(\.view)).sorted()
        guard !present.isEmpty else { return [] }
        return [nil] + present.map(Optional.some)
    }

    private var filteredSubscriptions: [SubscriptionItem] {
        guard let selectedView else { return feedSubscriptions }
        return feedSubscriptions.filter { $0.view == selectedView }
    }

    private var groups: [SubscriptionCategory: [SubscriptionItem]] {
        Dictionary(grouping: filteredSubscriptions) {
            SubscriptionCategory($0.category)
        }
    }

    private var countTaskKey: String {
        "\(state.dataRevision)|\(selectedView.map(String.init) ?? "all")|\(state.stealthFilterRevisionKey)"
    }

    var body: some View {
        let p = state.preferences.palette
        let groups = self.groups
        List {
            if state.hasVisibleXSubscriptions && !state.visibleXAccountsNeedingReauth.isEmpty {
                Section {
                    ForEach(state.visibleXAccountsNeedingReauth) { account in
                        HStack(spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.red)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(account.displayHandle) \(account.state.displayLabel)")
                                    .font(.subheadline.weight(.semibold))
                                Text("请重新登录以恢复该账号的时间线同步。")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 6)
                            Button("重新登录") { xLoginAccount = account }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(!state.canUseServer)
                        }
                        .padding(.vertical, 2)
                    }
                }
                .listRowBackground(p.card)
            }
            Section {
                overview
            }
            if groups.isEmpty {
                ContentUnavailableView("还没有订阅", systemImage: "dot.radiowaves.left.and.right",
                                       description: Text("使用右上角的加号添加订阅。"))
                    .listRowBackground(Color.clear)
            }
            ForEach(groups.keys.sorted { ($0.title, $0.value ?? "") < ($1.title, $1.value ?? "") }) { category in
                let items = groups[category, default: []]
                let categoryUnread = Set(items.compactMap(\.feedId)).reduce(0) { $0 + state.unreadById[$1, default: 0] }
                Section {
                    DisclosureGroup(isExpanded: Binding(
                        get: { !collapsed.contains(category) },
                        set: { if $0 { collapsed.remove(category) } else { collapsed.insert(category) } }
                    )) {
                        ForEach(items.sorted { title($0).localizedStandardCompare(title($1)) == .orderedAscending }, id: \.id) {
                            subscriptionRow($0)
                        }
                    } label: {
                        NavigationLink {
                            EntryListView(title: displayTitle(category.title), filter: .category(category, view: selectedView))
                        } label: {
                            HStack {
                                Label(displayTitle(category.title), systemImage: "folder")
                                Spacer(minLength: 4)
                                badge(categoryUnread)
                            }
                        }
                    }
                }
                .listRowBackground(p.card)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .safeAreaInset(edge: .top, spacing: 0) {
            if availableViews.count > 1 {
                viewTabBar
            }
        }
        .navigationTitle("订阅")
        .navigationDestination(for: SubscriptionsOverviewTarget.self) { target in
            switch target {
            case let .all(view): EntryListView(title: target.title, filter: .all(view: view))
            case let .unread(view): EntryListView(title: target.title, filter: .unread(view: view))
            case let .starred(view): EntryListView(title: target.title, filter: .starred(view: view))
            case .queue: ReadingQueueView()
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button("设置", systemImage: "gearshape") { showingSettings = true }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("添加订阅", systemImage: "plus") { showingAdd = true }
            }
        }
        .sheet(isPresented: $showingAdd) {
            let initialView = selectedView ?? availableViews.compactMap { $0 }.first
                ?? ReaderPreferences.timelineViewOptions.first { !state.excludedTimelineViews.contains($0.id) }?.id ?? 0
            AddSubscriptionSheet(initialView: initialView)
        }
        .sheet(isPresented: $showingSettings) { SettingsView() }
        .sheet(item: $xLoginAccount) { account in
            XLoginSheet(targetAccountId: account.accountId, targetAccountHandle: account.userHandle)
        }
        .sheet(item: Binding(
            get: { editing.map { EditingSubscription(item: $0) } },
            set: { editing = $0?.item }
        )) { EditSubscriptionSheet(subscription: $0.item) }
        .onChange(of: availableViews) { _, views in
            if let selectedView, !views.contains(selectedView) {
                self.selectedView = nil
            }
        }
        .onChange(of: state.stealthFilterRevisionKey) {
            if let selectedView, state.excludedTimelineViews.contains(selectedView) || !availableViews.contains(selectedView) {
                self.selectedView = nil
            }
        }
        .task(id: countTaskKey) {
            do {
                let revision = countTaskKey
                let targetView = selectedView
                let excluded = state.excludedTimelineViews
                let hiddenFeeds = state.hiddenFeedIDs
                let value = try await state.sqliteStore?.timelineCounts(
                    view: targetView, excludedViews: excluded, excludedFeedIDs: hiddenFeeds
                )
                let starred = try await state.sqliteStore?.starredCount(
                    view: targetView, excludedViews: excluded, excludedFeedIDs: hiddenFeeds
                )
                try Task.checkCancellation()
                countsRevision = revision
                counts = value
                starredCount = starred
            } catch {
                if !(error is CancellationError) { state.report(error) }
            }
        }
        .refreshable {
            guard state.isOnline else { return }
            do { try await state.refreshAllFeeds() } catch { state.report(error) }
        }
        .confirmationDialog("删除订阅", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }
        ), presenting: deleting) { item in
            Button("删除「\(title(item))」", role: .destructive) {
                Task {
                    do { try await state.deleteSubscription(id: item.id) } catch { state.report(error) }
                }
            }
        }
        .alert("订阅源错误", isPresented: Binding(
            get: { feedError != nil }, set: { if !$0 { feedError = nil } }
        )) {
            Button("好", role: .cancel) {}
        } message: {
            Text(feedError ?? "")
        }
    }

    private struct EditingSubscription: Identifiable {
        let item: SubscriptionItem
        var id: String { item.id }
    }

    private var viewTabBar: some View {
        let p = state.preferences.palette
        return VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(availableViews, id: \.self) { view in
                        let isSelected = selectedView == view
                        let unread = unreadCount(for: view)
                        Button {
                            guard selectedView != view else { return }
                            UISelectionFeedbackGenerator().selectionChanged()
                            withAnimation(.snappy(duration: 0.2)) {
                                selectedView = view
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: SubscriptionViewKind.icon(for: view))
                                    .font(.caption.weight(.semibold))
                                Text(SubscriptionViewKind.label(for: view))
                                    .font(.subheadline.weight(isSelected ? .semibold : .medium))
                                if unread > 0 {
                                    Text(unread > 999 ? "999+" : unread.formatted())
                                        .font(.caption2.monospacedDigit().weight(.semibold))
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1.5)
                                        .foregroundStyle(isSelected ? p.accent : Color.secondary)
                                        .background(
                                            isSelected ? p.accent.opacity(0.16) : Color.primary.opacity(0.07),
                                            in: .capsule
                                        )
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .foregroundStyle(isSelected ? p.accent : Color.primary)
                            .background(isSelected ? p.accent.opacity(0.14) : p.card, in: .capsule)
                            .overlay(
                                Capsule()
                                    .strokeBorder(isSelected ? p.accent.opacity(0.32) : Color.primary.opacity(0.06), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
            Divider().opacity(0.35)
        }
        .background(p.canvas)
    }

    private func unreadCount(for view: Int?) -> Int {
        let feedIDs = Set(
            feedSubscriptions
                .filter { view == nil || $0.view == view }
                .compactMap(\.feedId)
        )
        return feedIDs.reduce(0) { $0 + state.unreadById[$1, default: 0] }
    }

    private var overview: some View {
        let p = state.preferences.palette
        let current = countsRevision == countTaskKey
        let displayedStarred = (selectedView == nil && !state.hasAnyStealthFilterActive)
            ? state.collections.count
            : (current ? starredCount : nil)
        return LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
            tile(.all(selectedView), "tray.full.fill", current ? counts?.all : nil, p.accent)
            tile(.unread(selectedView), "circle.fill", current ? counts?.unread : nil, p.accent)
            tile(.starred(selectedView), "star.fill", displayedStarred, p.ornament)
            tile(.queue, "clock.fill", state.visibleReadingQueue.count { $0.status == .pending }, p.ornament)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
    }

    private func tile(_ target: SubscriptionsOverviewTarget, _ icon: String, _ count: Int?, _ color: Color) -> some View {
        Button {
            path.append(target)
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Image(systemName: icon)
                        .foregroundStyle(color)
                        .frame(width: 30, height: 30)
                        .background(color.opacity(0.14), in: .rect(cornerRadius: 9))
                    Spacer()
                    Text(count?.formatted() ?? "—")
                        .font(.headline.monospacedDigit())
                        .foregroundStyle(.primary)
                }
                Text(target.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
            }
            .padding(12)
            .background(state.preferences.palette.card, in: .rect(cornerRadius: 16))
        }
    }

    @ViewBuilder
    private func subscriptionRow(_ item: SubscriptionItem) -> some View {
        if let id = item.feedId {
            let feed = state.feedsById[id]
            HStack(spacing: 10) {
                NavigationLink {
                    EntryListView(title: title(item), filter: .feed(id))
                } label: {
                    HStack(spacing: 10) {
                        FeedAvatarView(feed: feed, title: title(item))
                        Text(title(item)).lineLimit(1)
                        Spacer(minLength: 2)
                        badge(state.unreadById[id, default: 0])
                    }
                }
                if feed?.errorAt != nil || feed?.errorMessage?.isEmpty == false {
                    Button("查看错误", systemImage: "exclamationmark.triangle.fill") {
                        feedError = feed?.errorMessage ?? "最近一次抓取失败。"
                    }
                    .labelStyle(.iconOnly).buttonStyle(.borderless).foregroundStyle(state.preferences.palette.ornament)
                }
            }
            .contextMenu {
                Button("编辑订阅", systemImage: "pencil") { editing = item }
                Button("刷新此订阅", systemImage: "arrow.clockwise") {
                    Task {
                        do { try await state.refreshFeed(feedId: id) } catch { state.report(error) }
                    }
                }
            }
            .swipeActions {
                Button("删除", systemImage: "trash", role: .destructive) { deleting = item }
            }
        }
    }

    private func title(_ item: SubscriptionItem) -> String {
        state.displayFeedName(feedId: item.feedId, fallback: "无标题订阅")
    }

    @ViewBuilder
    private func badge(_ count: Int) -> some View {
        if count > 0 {
            let p = state.preferences.palette
            Text(count.formatted())
                .font(.caption.monospacedDigit().weight(.semibold))
                .padding(.horizontal, 8).padding(.vertical, 4)
                .foregroundStyle(p.accent).background(p.accent.opacity(0.12), in: .capsule)
                .accessibilityLabel("\(count) 篇未读")
        }
    }
}
