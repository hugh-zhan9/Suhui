import SuhuiCore
import SwiftUI

struct AddSubscriptionSheet: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    private let initialView: Int
    @State private var url = ""
    @State private var title = ""
    @State private var category = ""
    @State private var view: Int
    @State private var preview: FeedPreviewResult?
    @State private var busy = false
    @State private var error: String?
    @State private var showingXLogin = false
    @State private var quickSubscribingURL: String?
    @State private var quickSuccessMessage: String?

    init(initialView: Int = 0) {
        self.initialView = initialView
        _view = State(initialValue: initialView)
    }

    private var recognizedXSource: ParsedXSource? {
        XSourcesManagementView.normalizeXUserInput(url)
    }

    var body: some View {
        let p = state.preferences.palette
        NavigationStack {
            Form {
                Section("订阅地址") {
                    TextField("RSS、RSSHub、网页地址或 @handle / x.com", text: $url)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .onChange(of: url) { preview = nil; error = nil; quickSuccessMessage = nil }
                    if let parsedX = recognizedXSource {
                        HStack(spacing: 6) {
                            Image(systemName: "at.badge.plus").foregroundStyle(p.accent)
                            Text("识别为 X 内容源：\(parsedX.url)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    HStack(spacing: 12) {
                        Button("预览订阅") {
                            let target = recognizedXSource?.url ?? url.trimmingCharacters(in: .whitespacesAndNewlines)
                            Task { await loadPreview(target) }
                        }
                        .disabled(url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        if let parsedX = recognizedXSource {
                            Spacer()
                            Button("直接订阅到社交") {
                                Task { await quickSubscribe(sourceURL: parsedX.url, title: defaultTitle(for: parsedX)) }
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(quickSubscribingURL != nil || !state.canUseServer)
                        }
                    }
                }
                .listRowBackground(p.card)
                if let preview {
                    Section("预览") {
                        LabeledContent("名称", value: displayTitle(preview.feed.title, fallback: preview.feed.url))
                        LabeledContent("文章数", value: (preview.entries?.count ?? preview.sourceOptions?.active?.itemCount ?? 0).formatted())
                        if let options = preview.sourceOptions, let alternatives = options.alternatives, !alternatives.isEmpty {
                            Menu("切换抓取源") {
                                ForEach(alternatives, id: \.url) { option in
                                    Button(option.url) { Task { await loadPreview(option.url) } }
                                }
                            }
                            if let days = options.staleLagDays {
                                Text("原订阅源较网页落后 \(Int(days)) 天").font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .listRowBackground(p.card)
                    Section("订阅设置") {
                        TextField("自定义标题", text: $title)
                        TextField("分类（可留空）", text: $category)
                        SubscriptionViewPicker(selection: $view)
                    }
                    .listRowBackground(p.card)
                }
                xQuickSubscribeSection(palette: p)
                if let quickSuccessMessage {
                    Section {
                        Label(quickSuccessMessage, systemImage: "checkmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(.green)
                    }
                    .listRowBackground(p.card)
                }
                if busy { ProgressView() }
                if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
            }
            .scrollContentBackground(.hidden)
            .background(p.canvas)
            .disabled(busy)
            .navigationTitle("添加订阅")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("订阅") { Task { await subscribe() } }.disabled(preview == nil || busy)
                }
            }
            .sheet(isPresented: $showingXLogin) {
                XLoginSheet { _ in
                    Task { _ = try? await state.loadXLists() }
                }
            }
            .task {
                await state.refreshXStatus(silent: true)
            }
        }
        .interactiveDismissDisabled(busy)
    }

    @ViewBuilder
    private func xQuickSubscribeSection(palette p: AppPalette) -> some View {
        let connected = state.xAccountStatus?.connected == true
        Section {
            if !connected {
                VStack(alignment: .leading, spacing: 8) {
                    Text("绑定 X 账号后，可一键订阅 Following、For You、书签与我的 X Lists（只读安全模式）。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button("登录 X 账号", systemImage: "person.badge.key") {
                        showingXLogin = true
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(!state.canUseServer)
                }
                .padding(.vertical, 2)
            } else {
                if let handle = state.xAccountStatus?.userHandle, !handle.isEmpty {
                    LabeledContent("已连接 X", value: "@\(handle)")
                        .font(.footnote)
                }
                xSourceRow("Following（正在关注）", subtitle: "关注时间线", sourceURL: XSourceURL.timelineFollowing, defaultTitle: "X · Following")
                xSourceRow("For You（为你推荐）", subtitle: "仅手动刷新，不后台轮询", sourceURL: XSourceURL.timelineForYou, defaultTitle: "X · For You")
                xSourceRow("Bookmarks（书签）", subtitle: "永久本地归档", sourceURL: XSourceURL.bookmarks, defaultTitle: "X · Bookmarks")
                Button {
                    error = nil
                    Task {
                        do { _ = try await state.loadXLists() }
                        catch { self.error = AppState.message(for: error) }
                    }
                } label: {
                    HStack {
                        Label(state.xLists.isEmpty ? "加载我的 X Lists" : "刷新 X Lists", systemImage: "list.bullet.rectangle")
                        Spacer()
                        if state.isLoadingXLists { ProgressView().controlSize(.small) }
                    }
                }
                .disabled(state.isLoadingXLists || !state.canUseServer)

                ForEach(state.xLists) { list in
                    xSourceRow(
                        list.name,
                        subtitle: list.memberCount > 0 ? "\(list.memberCount) 成员" : list.sourceUrl,
                        sourceURL: list.sourceUrl,
                        defaultTitle: "X List · \(list.name)"
                    )
                }
            }
        } header: {
            Text("X（Twitter）快捷订阅")
        }
        .listRowBackground(p.card)
    }

    @ViewBuilder
    private func xSourceRow(_ label: String, subtitle: String, sourceURL: String, defaultTitle: String) -> some View {
        let subscribed = state.isSubscribedToXSource(sourceURL)
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(label).font(.subheadline)
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if subscribed {
                Label("已订阅", systemImage: "checkmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(.green)
            } else {
                Button {
                    Task { await quickSubscribe(sourceURL: sourceURL, title: defaultTitle) }
                } label: {
                    if quickSubscribingURL == sourceURL {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("订阅")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(quickSubscribingURL != nil || !state.canUseServer)
            }
        }
    }

    private func defaultTitle(for parsed: ParsedXSource) -> String {
        switch parsed {
        case .following: "X · Following"
        case .forYou: "X · For You"
        case .bookmarks: "X · Bookmarks"
        case let .list(listId): "X List \(listId)"
        case let .user(handle): "@\(handle)"
        }
    }

    private func quickSubscribe(sourceURL: String, title: String?) async {
        guard quickSubscribingURL == nil else { return }
        quickSubscribingURL = sourceURL
        error = nil
        quickSuccessMessage = nil
        defer { quickSubscribingURL = nil }
        do {
            try await state.quickSubscribeX(sourceURL: sourceURL, title: title)
            quickSuccessMessage = "已订阅 \(title ?? sourceURL)"
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func loadPreview(_ address: String) async {
        busy = true
        error = nil
        defer { busy = false }
        do {
            let result = try await state.requireClient().previewFeed(url: address)
            preview = result
            title = result.subscription?.title ?? ""
            category = result.subscription?.category ?? ""
            view = result.subscription?.view
                ?? (XSourceURL.isXSourceURL(address) ? 1 : (initialView != 0 ? initialView : (result.analytics?.view ?? 0)))
        } catch { self.error = AppState.message(for: error) }
    }

    private func subscribe() async {
        guard let preview else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            try await state.addSubscription(url: preview.feed.url, view: view,
                                            category: category.subscriptionField, title: title.subscriptionField)
            dismiss()
        } catch { self.error = AppState.message(for: error) }
    }
}
