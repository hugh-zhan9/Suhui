import SuhuiCore
import SwiftUI

struct EditSubscriptionSheet: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    let subscription: SubscriptionItem
    @State private var title: String
    @State private var category: String
    @State private var view: Int
    @State private var busy = false
    @State private var error: String?

    init(subscription: SubscriptionItem) {
        self.subscription = subscription
        _title = State(initialValue: subscription.title ?? "")
        _category = State(initialValue: subscription.category ?? "")
        _view = State(initialValue: subscription.view)
    }

    var body: some View {
        let p = state.preferences.palette
        NavigationStack {
            Form {
                Section {
                    TextField("自定义标题", text: $title)
                    TextField("分类（可留空）", text: $category)
                    SubscriptionViewPicker(selection: $view)
                    if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                }
                .listRowBackground(p.card)
            }
            .scrollContentBackground(.hidden)
            .background(p.canvas)
            .disabled(busy)
            .navigationTitle("编辑订阅")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.disabled(busy)
                }
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func save() async {
        busy = true
        defer { busy = false }
        do {
            try await state.updateSubscription(id: subscription.id, title: title.subscriptionField,
                                               category: category.subscriptionField, view: view)
            dismiss()
        } catch { self.error = AppState.message(for: error) }
    }
}

struct SubscriptionViewPicker: View {
    @Environment(AppState.self) private var state
    @Binding var selection: Int
    private let labels = ["文章", "社交", "图片", "视频", "音频", "通知"]

    private var visibleIndices: [Int] {
        labels.indices.filter {
            !state.isNotificationsViewHidden || $0 != ReaderPreferences.notificationsViewID || $0 == selection
        }
    }

    var body: some View {
        Picker("视图", selection: $selection) {
            ForEach(visibleIndices, id: \.self) { Text(labels[$0]).tag($0) }
            if !labels.indices.contains(selection) { Text("视图 \(selection)").tag(selection) }
        }
    }
}

extension String {
    var subscriptionField: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
