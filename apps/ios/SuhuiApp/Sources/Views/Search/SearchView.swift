import SuhuiCore
import SwiftUI

struct SearchView: View {
    @Environment(AppState.self) private var state
    @FocusState private var focused: Bool
    @State private var query = ""
    @State private var feedID: String?
    @State private var filterRevision: String?
    @State private var results: [SearchEntryResult] = []
    @State private var cursor: String?
    @State private var loading = false
    @State private var local = true
    @State private var request = UUID()

    private let fieldLabels = [
        "title": "标题", "content": "正文", "description": "摘要",
        "note": "笔记", "highlight": "高亮", "tag": "标签",
    ]

    private var keyword: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var sources: [String] {
        Set(state.visibleSubscriptions.compactMap(\.feedId)).sorted {
            name($0).localizedStandardCompare(name($1)) == .orderedAscending
        }
    }

    private func name(_ id: String) -> String {
        state.displayFeedName(feedId: id, fallback: "无标题订阅")
    }

    private func submit(_ term: String) {
        query = term.trimmingCharacters(in: .whitespacesAndNewlines)
        state.preferences.remember(query)
        focused = false
    }

    var body: some View {
        @Bindable var preferences = state.preferences
        let p = preferences.palette
        let online = state.canUseServer && state.capabilities?.search == true

        let results = filterRevision == state.stealthFilterRevisionKey ? self.results : []
        List {
            Section {
                Picker("范围", selection: $preferences.searchScope) {
                    Text("标题与内容").tag(SearchScope.all)
                    Text("仅标题").tag(SearchScope.title)
                }
                .pickerStyle(.segmented)
                Label(local ? "离线本地搜索" : "服务端搜索",
                      systemImage: local ? "internaldrive" : "server.rack")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .listRowBackground(p.card)

            if keyword.isEmpty {
                suggestions
            } else {
                if results.isEmpty && !loading {
                    ContentUnavailableView.search(text: query)
                        .listRowBackground(Color.clear)
                }
                let resultIDs = results.map(\.id)
                ForEach(results, id: \.id) { item in
                    NavigationLink {
                        EntryReaderView(entryID: item.id, navigationIDs: resultIDs)
                    } label: {
                        let feed = item.feedId.flatMap { state.feedsById[$0] }
                        let source = state.displayFeedName(feedId: item.feedId, fallback: displayTitle(item.feedTitle, fallback: ""))
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                if !source.isEmpty {
                                    FeedAvatarView(feed: feed, title: source, size: 18)
                                    Text(source).lineLimit(1)
                                }
                                Spacer(minLength: 2)
                                let time = item.publishedAt > 0 ? item.publishedAt : item.insertedAt
                                if time > 0 {
                                    Text(conciseRelativeTime(time)).lineLimit(1).layoutPriority(1)
                                }
                            }
                            .font(.caption).foregroundStyle(.secondary)

                            Text(displayTitle(item.title))
                                .font(.body.weight(.medium))
                                .lineLimit(2)

                            if !item.matchFields.isEmpty {
                                Text(item.matchFields.compactMap { fieldLabels[$0] }.joined(separator: " · "))
                                    .font(.caption).foregroundStyle(p.accent)
                            }
                            if let snippet = item.snippet {
                                Text(decodeHTMLEntities(snippet))
                                    .font(.footnote).foregroundStyle(.secondary).lineLimit(3)
                            }
                        }
                        .padding(.vertical, 3)
                    }
                    .listRowBackground(p.card)
                }
                if loading {
                    ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
                } else if cursor != nil {
                    Button("加载更多") { Task { await search(reset: false, online: online) } }
                        .frame(maxWidth: .infinity)
                        .listRowBackground(p.card)
                }
            }
        }
        .navigationTitle("搜索")
        .navigationBarTitleDisplayMode(.inline)
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .safeAreaInset(edge: .top, spacing: 0) { bar }
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: sources) { _, ids in
            if let id = feedID, !ids.contains(id) { feedID = nil }
        }
        .task(id: [keyword, preferences.searchScope.rawValue, String(online), feedID ?? "", state.stealthFilterRevisionKey]) {
            await search(reset: true, online: online)
        }
    }

    private var bar: some View {
        let p = state.preferences.palette
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(p.accent)
                    .onTapGesture { focused = true }

                TextField("输入关键词搜索文章、笔记、高亮", text: $query)
                    .focused($focused)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit { submit(query) }

                if !query.isEmpty {
                    Button("清除", systemImage: "xmark.circle.fill") {
                        query = ""
                        focused = true
                    }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
                    .frame(width: 44, height: 44)
                }

                if focused {
                    Button("收起") { focused = false }
                        .font(.subheadline)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 46)
            .background(p.card, in: .rect(cornerRadius: 14))

            if let id = feedID, !state.isFeedHidden(id) {
                Button {
                    feedID = nil
                } label: {
                    HStack(spacing: 5) {
                        Text(name(id)).lineLimit(1)
                        Image(systemName: "xmark").font(.caption2)
                    }
                    .font(.caption)
                }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .accessibilityLabel("移除来源筛选，\(name(id))")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(p.canvas)
    }

    @ViewBuilder
    private var suggestions: some View {
        let prefs = state.preferences
        let p = prefs.palette

        if !prefs.recentSearches.isEmpty {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(prefs.recentSearches, id: \.self) { term in
                            Button(term) { submit(term) }
                                .buttonStyle(.bordered)
                                .buttonBorderShape(.capsule)
                                .font(.subheadline)
                        }
                    }
                }
            } header: {
                HStack {
                    Text("最近搜索")
                    Spacer()
                    Button("清空") { prefs.recentSearches = [] }
                        .font(.caption)
                }
            }
            .listRowBackground(p.card)
        }

        Section("快捷入口") {
            NavigationLink {
                EntryListView(title: "已收藏文章", filter: .starred())
            } label: {
                Label {
                    Text("已收藏文章")
                } icon: {
                    Image(systemName: "star.fill").foregroundStyle(p.ornament)
                }
            }
            NavigationLink {
                EntryListView(title: "今日未读", filter: .todayUnread)
            } label: {
                Label {
                    Text("今日未读")
                } icon: {
                    Image(systemName: "sun.max.fill").foregroundStyle(p.accent)
                }
            }
        }
        .listRowBackground(p.card)

        if !sources.isEmpty {
            Section("按订阅源搜索") {
                ForEach(sources, id: \.self) { id in
                    let title = name(id)
                    Button {
                        feedID = id
                        focused = true
                    } label: {
                        HStack(spacing: 10) {
                            FeedAvatarView(feed: state.feedsById[id], title: title, size: 28)
                            Text(title).foregroundStyle(.primary).lineLimit(1)
                            Spacer()
                            if feedID == id {
                                Image(systemName: "checkmark").foregroundStyle(p.accent)
                            }
                        }
                        .contentShape(.rect)
                    }
                }
            }
            .listRowBackground(p.card)
        }
    }

    private func search(reset: Bool, online: Bool) async {
        if !reset && loading { return }
        if reset {
            request = UUID()
            filterRevision = state.stealthFilterRevisionKey
            results = []
            cursor = nil
            local = !online
        }
        let keyword = self.keyword
        let scope = state.preferences.searchScope
        let source = feedID
        if let source, state.isFeedHidden(source) { loading = false; return }
        guard !keyword.isEmpty else { loading = false; return }
        let current = request
        loading = true
        defer { if request == current { loading = false } }
        do {
            if reset { try await Task.sleep(for: .milliseconds(250)) }
            if !local {
                do {
                    var nextCursor = cursor
                    var remainingSkips = state.hasAnyStealthFilterActive ? 3 : 0
                    var collected: [SearchEntryResult] = []
                    while true {
                        let page = try await state.requireClient().search(
                            query: keyword, scope: scope, feedId: source, limit: 50, cursor: nextCursor
                        )
                        guard request == current, !Task.isCancelled else { return }
                        let hidden = state.hiddenFeedIDs
                        collected += hidden.isEmpty ? page.items : page.items.filter { item in
                            guard let id = item.feedId else { return true }
                            return !hidden.contains(id)
                        }
                        nextCursor = page.nextCursor
                        if !collected.isEmpty || nextCursor == nil || remainingSkips <= 0 { break }
                        remainingSkips -= 1
                    }
                    results += collected
                    cursor = nextCursor
                    return
                } catch SuhuiAPIError.networkError {
                    guard request == current, !Task.isCancelled else { return }
                    local = true
                    cursor = nil
                }
            }
            let page = try await state.sqliteStore?.searchOffline(
                query: keyword, scope: scope, feedId: source, limit: 50,
                excludedViews: state.excludedTimelineViews, excludedFeedIDs: state.hiddenFeedIDs
            ) ?? []
            guard request == current, !Task.isCancelled else { return }
            results = page
        } catch {
            if request == current && !Task.isCancelled { state.report(error) }
        }
    }
}
