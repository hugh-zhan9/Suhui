import SuhuiCore
import SwiftUI

struct AnnotationsLibraryView: View {
    @Environment(AppState.self) private var state
    @State private var kind: AnnotationKind?
    @State private var filterRevision: String?
    @State private var items: [AnnotationLibraryItem] = []
    @State private var cursor: AnnotationLibraryCursor?
    @State private var hasMore = false
    @State private var loading = false
    @State private var local = true
    @State private var request = UUID()
    private let pageSize = 50

    var body: some View {
        let p = state.preferences.palette
        let items = filterRevision == state.stealthFilterRevisionKey ? self.items : []
        List {
            Section {
                Picker("类型", selection: $kind) {
                    Text("全部").tag(nil as AnnotationKind?)
                    Text("笔记").tag(AnnotationKind.note as AnnotationKind?)
                    Text("高亮").tag(AnnotationKind.highlight as AnnotationKind?)
                }
                .pickerStyle(.segmented)
            }
            .listRowBackground(p.card)
            if items.isEmpty && !loading {
                ContentUnavailableView("没有笔记或高亮", systemImage: "note.text")
                    .listRowBackground(Color.clear)
            }
            ForEach(items, id: \.id) { item in
                let badgeColor = item.kind == .note ? p.accent : p.ornament
                NavigationLink {
                    EntryReaderView(entryID: item.entryId, initialHighlightID: item.kind == .highlight ? item.id : nil)
                } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(item.kind == .note ? "笔记" : "高亮")
                                .foregroundStyle(badgeColor)
                                .padding(.horizontal, 8).padding(.vertical, 3)
                                .background(badgeColor.opacity(0.13), in: .capsule)
                            if item.status == "orphaned" {
                                Text("原文变动").padding(.horizontal, 8).padding(.vertical, 3)
                                    .background(.quaternary, in: .capsule)
                            }
                            Spacer(minLength: 2)
                            Text(conciseRelativeTime(item.updatedAt))
                                .foregroundStyle(.secondary)
                        }
                        .font(.caption)
                        Text(item.content).lineLimit(4)
                        Text(displayTitle(item.articleTitle))
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        if let feed = item.feedTitle {
                            Text(displayTitle(feed, fallback: ""))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 3)
                }
                .listRowBackground(p.card)
            }
            if loading {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            } else if hasMore {
                Button("加载更多") { Task { await load(reset: false) } }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(p.card)
            }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle("笔记与高亮")
        .task(id: [kind?.rawValue ?? "", String(state.dataRevision), String(state.canUseServer), state.stealthFilterRevisionKey]) {
            await load(reset: true)
        }
        .refreshable { await load(reset: true) }
    }

    private func load(reset: Bool) async {
        if !reset && loading { return }
        if reset {
            request = UUID()
            filterRevision = state.stealthFilterRevisionKey
            items = []
            cursor = nil
            hasMore = false
            local = !state.canUseServer || state.capabilities?.annotationsLibrary != true
        }
        let current = request
        let filter = kind
        loading = true
        defer { if request == current { loading = false } }
        do {
            if !local {
                do {
                    var nextCursor = cursor
                    var remainingSkips = state.hasAnyStealthFilterActive ? 3 : 0
                    var collected: [AnnotationLibraryItem] = []
                    while true {
                        let page = try await state.requireClient().listAnnotationLibrary(kind: filter, limit: pageSize, cursor: nextCursor)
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
                    items += collected
                    cursor = nextCursor
                    hasMore = nextCursor != nil
                    return
                } catch SuhuiAPIError.networkError {
                    guard request == current, !Task.isCancelled else { return }
                    local = true
                    items = []
                }
            }
            let page = try await state.sqliteStore?.loadAnnotationLibrary(
                kind: filter, limit: pageSize, offset: items.count,
                excludedViews: state.excludedTimelineViews, excludedFeedIDs: state.hiddenFeedIDs
            ) ?? []
            guard request == current, !Task.isCancelled else { return }
            items += page
            hasMore = page.count == pageSize
        } catch { if request == current { state.report(error) } }
    }
}
