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

    init(initialView: Int = 0) {
        self.initialView = initialView
        _view = State(initialValue: initialView)
    }

    var body: some View {
        let p = state.preferences.palette
        NavigationStack {
            Form {
                Section("订阅地址") {
                    TextField("RSS、RSSHub 或网页地址", text: $url)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .onChange(of: url) { preview = nil; error = nil }
                    Button("预览订阅") { Task { await loadPreview(url.trimmingCharacters(in: .whitespacesAndNewlines)) } }
                        .disabled(url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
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
        }
        .interactiveDismissDisabled(busy)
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
            view = result.subscription?.view ?? (initialView != 0 ? initialView : (result.analytics?.view ?? 0))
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
