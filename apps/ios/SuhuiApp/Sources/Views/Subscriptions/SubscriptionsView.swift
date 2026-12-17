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

enum SubscriptionsOverviewTarget: String, Hashable, Identifiable {
    case all = "全部文章"
    case unread = "未读"
    case starred = "收藏"
    case queue = "稍后读"
    var id: Self { self }
}

struct SubscriptionsView: View {
    @Environment(AppState.self) private var state
    @Binding var path: NavigationPath
    @State private var collapsed: Set<SubscriptionCategory> = []
    @State private var counts: (all: Int, unread: Int)?
    @State private var showingAdd = false
    @State private var showingSettings = false
    @State private var editing: SubscriptionItem?
    @State private var deleting: SubscriptionItem?
    @State private var feedError: String?

    private var groups: [SubscriptionCategory: [SubscriptionItem]] {
        Dictionary(grouping: state.subscriptions.filter { $0.feedId != nil }) {
            SubscriptionCategory($0.category)
        }
    }

    var body: some View {
        let p = state.preferences.palette
        List {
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
                            EntryListView(title: displayTitle(category.title), filter: .category(category))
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
        .navigationTitle("订阅")
        .navigationDestination(for: SubscriptionsOverviewTarget.self) { target in
            switch target {
            case .all: EntryListView(title: target.rawValue, filter: .all)
            case .unread: EntryListView(title: target.rawValue, filter: .unread)
            case .starred: EntryListView(title: target.rawValue, filter: .starred)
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
        .sheet(isPresented: $showingAdd) { AddSubscriptionSheet() }
        .sheet(isPresented: $showingSettings) { SettingsView() }
        .sheet(item: Binding(
            get: { editing.map { EditingSubscription(item: $0) } },
            set: { editing = $0?.item }
        )) { EditSubscriptionSheet(subscription: $0.item) }
        .task(id: state.dataRevision) {
            do {
                let value = try await state.sqliteStore?.timelineCounts()
                try Task.checkCancellation()
                counts = value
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

    private var overview: some View {
        let p = state.preferences.palette
        return LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
            tile(.all, "tray.full.fill", counts?.all, p.accent)
            tile(.unread, "circle.fill", counts?.unread, p.accent)
            tile(.starred, "star.fill", state.collections.count, p.ornament)
            tile(.queue, "clock.fill", state.readingQueue.count { $0.status == .pending }, p.ornament)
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
                Text(target.rawValue)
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
