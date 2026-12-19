import SuhuiCore
import SwiftUI

struct TranslationGlossaryView: View {
    @Environment(AppState.self) private var state
    let mode: TranslationExecutionMode

    @State private var serverEntries: [TranslationGlossaryEntry] = []
    @State private var loadedServer = false
    @State private var busy = false
    @State private var notice: String?
    @State private var error: String?
    @State private var editorDraft: GlossaryEditorDraft?
    @State private var confirmingReset = false

    private struct GlossaryEditorDraft: Identifiable {
        let id = UUID()
        let entry: TranslationGlossaryEntry?
    }

    private var entries: [TranslationGlossaryEntry] {
        mode == .local ? state.translationGlossaryEntries : serverEntries
    }

    var body: some View {
        let p = state.preferences.palette
        List {
            if mode == .server && busy && !loadedServer {
                Section {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("正在加载服务端术语表…")
                            .foregroundStyle(.secondary)
                    }
                }
                .listRowBackground(p.card)
            }

            Section {
                if entries.isEmpty {
                    Text("当前没有术语或纠偏规则。点击右上角「+」添加自定义规则，或点击下方「恢复默认预设」重新导入 10 条内置技术术语。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(entries) { entry in
                        glossaryRow(entry, palette: p)
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button("删除", role: .destructive) {
                                    deleteEntry(entry)
                                }
                            }
                    }
                }
            } header: {
                Text(mode == .local ? "本机术语与纠偏表" : "服务端术语与纠偏表")
            } footer: {
                Text("优先级：订阅源 > 分类 > 全局。配置「适用语境」后，AI 只在对应语境下套用指定译法，避免把日常语境一刀切。")
            }
            .listRowBackground(p.card)

            Section {
                Button {
                    confirmingReset = true
                } label: {
                    Label("恢复默认预设", systemImage: "arrow.counterclockwise")
                }
                .disabled(busy)
            } footer: {
                Text("重新恢复 10 条内置技术术语预设，不会删除你手动添加的自定义术语。")
            }
            .listRowBackground(p.card)

            if let notice {
                Text(notice)
                    .font(.footnote)
                    .textSelection(.enabled)
                    .listRowBackground(p.card)
            }
            if let error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                    .listRowBackground(p.card)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle("术语与纠偏表")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("添加术语", systemImage: "plus") {
                    editorDraft = GlossaryEditorDraft(entry: nil)
                }
                .disabled(busy)
            }
        }
        .refreshable {
            if mode == .server {
                await loadServerEntries()
            }
        }
        .task(id: mode) {
            if mode == .server && !loadedServer {
                await loadServerEntries()
            }
        }
        .sheet(item: $editorDraft) { draft in
            NavigationStack {
                TranslationGlossaryEditorSheet(
                    existingEntry: draft.entry,
                    defaultLanguage: state.preferences.defaultTranslationLanguage.rawValue,
                    onSave: { input in
                        try await saveEntry(input)
                    }
                )
            }
        }
        .confirmationDialog("恢复默认预设", isPresented: $confirmingReset, titleVisibility: .visible) {
            Button("恢复默认预设") {
                resetPresets()
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("将恢复 10 条内置技术术语预设（Cookie、Token、提示词、Hook、Agent、线程、流水线、接口端点、限流、负载数据），自定义条目会保留。")
        }
    }

    private func glossaryRow(_ entry: TranslationGlossaryEntry, palette p: AppPalette) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Button {
                editorDraft = GlossaryEditorDraft(entry: entry)
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(entry.source)
                            .font(.body.weight(.semibold))
                            .foregroundStyle(entry.enabled ? .primary : .secondary)
                        Image(systemName: "arrow.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(entry.target.isEmpty ? "保持原文" : entry.target)
                            .font(.body.weight(.medium))
                            .foregroundStyle(entry.enabled ? p.accent : .secondary)
                    }
                    .lineLimit(2)

                    if let hint = entry.contextHint, !hint.isEmpty {
                        Text(hint)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                    }

                    HStack(spacing: 6) {
                        badge(scopeBadgeText(entry), tint: p.accent, highlighted: entry.scope != .global)
                        badge(GlossaryLanguageOption.label(for: entry.language), tint: .secondary, highlighted: false)
                        if entry.builtIn == true {
                            badge("预设", tint: .secondary, highlighted: false)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            Toggle(
                "启用术语 \(entry.source)",
                isOn: Binding(
                    get: { entry.enabled },
                    set: { newValue in toggleEnabled(entry, enabled: newValue) }
                )
            )
            .labelsHidden()
            .disabled(busy)
        }
        .padding(.vertical, 2)
    }

    private func badge(_ text: String, tint: Color, highlighted: Bool) -> some View {
        Text(text)
            .font(.caption2.weight(.medium))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .foregroundStyle(highlighted ? tint : .secondary)
            .background((highlighted ? tint : Color.secondary).opacity(0.14), in: .capsule)
            .lineLimit(1)
    }

    private func scopeBadgeText(_ entry: TranslationGlossaryEntry) -> String {
        switch entry.scope {
        case .global:
            return "全局"
        case .category:
            return "分类 · \(entry.scopeValue ?? "")"
        case .feed:
            if let label = entry.scopeLabel, !label.isEmpty {
                return "订阅 · \(label)"
            }
            if let feedId = entry.scopeValue {
                return "订阅 · \(state.displayFeedName(feedId: feedId, fallback: feedId))"
            }
            return "订阅源"
        }
    }

    private func loadServerEntries() async {
        busy = true
        error = nil
        defer {
            busy = false
            loadedServer = true
        }
        do {
            let result = try await state.requireClient().getTranslationGlossary()
            serverEntries = result.entries
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func saveEntry(_ input: TranslationGlossaryInput) async throws {
        error = nil
        notice = nil
        if mode == .local {
            try state.upsertLocalTranslationGlossary(input)
            notice = "已保存术语「\(input.source)」"
        } else {
            let result = try await state.requireClient().upsertTranslationGlossary(input)
            serverEntries = result.entries
            loadedServer = true
            notice = "已同步术语「\(input.source)」到服务端"
        }
    }

    private func toggleEnabled(_ entry: TranslationGlossaryEntry, enabled: Bool) {
        let input = TranslationGlossaryInput(
            id: entry.id,
            source: entry.source,
            target: entry.target,
            contextHint: entry.contextHint,
            scope: entry.scope,
            scopeValue: entry.scopeValue,
            scopeLabel: entry.scopeLabel,
            language: entry.language,
            enabled: enabled
        )
        if mode == .local {
            do {
                try state.upsertLocalTranslationGlossary(input)
                error = nil
            } catch {
                self.error = AppState.message(for: error)
            }
            return
        }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let result = try await state.requireClient().upsertTranslationGlossary(input)
                serverEntries = result.entries
            } catch {
                self.error = AppState.message(for: error)
            }
        }
    }

    private func deleteEntry(_ entry: TranslationGlossaryEntry) {
        error = nil
        notice = nil
        if mode == .local {
            state.deleteLocalTranslationGlossary(id: entry.id)
            notice = "已删除「\(entry.source)」"
            return
        }
        busy = true
        Task {
            defer { busy = false }
            do {
                let result = try await state.requireClient().deleteTranslationGlossary(id: entry.id)
                serverEntries = result.entries
                notice = "已删除「\(entry.source)」"
            } catch {
                self.error = AppState.message(for: error)
            }
        }
    }

    private func resetPresets() {
        error = nil
        notice = nil
        if mode == .local {
            state.resetLocalTranslationGlossary()
            notice = "已恢复默认预设"
            return
        }
        busy = true
        Task {
            defer { busy = false }
            do {
                let result = try await state.requireClient().resetBuiltInTranslationGlossary()
                serverEntries = result.entries
                loadedServer = true
                notice = "已恢复服务端默认预设"
            } catch {
                self.error = AppState.message(for: error)
            }
        }
    }
}

// MARK: - Language Options Helper

enum GlossaryLanguageOption: String, CaseIterable, Identifiable {
    case zhCN = "zh-CN"
    case zhTW = "zh-TW"
    case en = "en"
    case ja = "ja"
    case frFR = "fr-FR"
    case all = "all"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .zhCN: "简体中文"
        case .zhTW: "繁體中文"
        case .en: "English"
        case .ja: "日本語"
        case .frFR: "Français"
        case .all: "全部语言"
        }
    }

    static func label(for code: String) -> String {
        Self(rawValue: code)?.label ?? code
    }
}

// MARK: - Add / Edit Glossary Sheet

private struct TranslationGlossaryEditorSheet: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    let existingEntry: TranslationGlossaryEntry?
    let onSave: (TranslationGlossaryInput) async throws -> Void

    @State private var source: String
    @State private var target: String
    @State private var contextHint: String
    @State private var scope: TranslationGlossaryScope
    @State private var categoryValue: String
    @State private var selectedFeedID: String
    @State private var language: String
    @State private var enabled: Bool
    @State private var saving = false
    @State private var error: String?

    init(
        existingEntry: TranslationGlossaryEntry?,
        defaultLanguage: String,
        onSave: @escaping (TranslationGlossaryInput) async throws -> Void
    ) {
        self.existingEntry = existingEntry
        self.onSave = onSave
        _source = State(initialValue: existingEntry?.source ?? "")
        _target = State(initialValue: existingEntry?.target ?? "")
        _contextHint = State(initialValue: existingEntry?.contextHint ?? "")
        _scope = State(initialValue: existingEntry?.scope ?? .global)
        _categoryValue = State(initialValue: existingEntry?.scope == .category ? (existingEntry?.scopeValue ?? "") : "")
        _selectedFeedID = State(initialValue: existingEntry?.scope == .feed ? (existingEntry?.scopeValue ?? "") : "")
        _language = State(initialValue: existingEntry?.language ?? defaultLanguage)
        _enabled = State(initialValue: existingEntry?.enabled ?? true)
    }

    private var availableCategories: [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for sub in state.subscriptions {
            if let cat = sub.category?.subscriptionField, seen.insert(cat).inserted {
                result.append(cat)
            }
        }
        return result.sorted()
    }

    private var availableFeeds: [(id: String, name: String)] {
        var seen: Set<String> = []
        var result: [(id: String, name: String)] = []
        for sub in state.subscriptions {
            guard let fid = sub.feedId, seen.insert(fid).inserted else { continue }
            result.append((fid, state.displayFeedName(feedId: fid)))
        }
        return result.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    var body: some View {
        let p = state.preferences.palette
        Form {
            Section("术语映射") {
                TextField("原文术语（如 cookie / rate limit）", text: $source)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("期望译法（留空表示保持原文）", text: $target)
                TextField("适用语境说明（可选，例如：HTTP/技术语境生效）", text: $contextHint, axis: .vertical)
                    .lineLimit(2...4)
            }
            .listRowBackground(p.card)

            Section("生效范围") {
                Picker("作用域", selection: $scope) {
                    Text("全局").tag(TranslationGlossaryScope.global)
                    Text("按分类").tag(TranslationGlossaryScope.category)
                    Text("按订阅源").tag(TranslationGlossaryScope.feed)
                }
                .pickerStyle(.segmented)

                if scope == .category {
                    TextField("分类名称", text: $categoryValue)
                    if !availableCategories.isEmpty {
                        Picker("选择已有分类", selection: $categoryValue) {
                            Text("请选择分类").tag("")
                            ForEach(availableCategories, id: \.self) { cat in
                                Text(cat).tag(cat)
                            }
                        }
                    }
                } else if scope == .feed {
                    if availableFeeds.isEmpty {
                        TextField("订阅源 ID", text: $selectedFeedID)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } else {
                        Picker("订阅源", selection: $selectedFeedID) {
                            Text("请选择订阅源").tag("")
                            ForEach(availableFeeds, id: \.id) { feed in
                                Text(feed.name).tag(feed.id)
                            }
                        }
                    }
                }

                Picker("目标语言", selection: $language) {
                    ForEach(GlossaryLanguageOption.allCases) { option in
                        Text(option.label).tag(option.rawValue)
                    }
                }
                Toggle("启用此规则", isOn: $enabled)
            }
            .listRowBackground(p.card)

            if let error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                    .listRowBackground(p.card)
            }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle(existingEntry == nil ? "新增术语规则" : "编辑术语规则")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("取消") { dismiss() }
                    .disabled(saving)
            }
            ToolbarItem(placement: .confirmationAction) {
                Button(saving ? "保存中…" : "保存") { save() }
                    .disabled(saving || source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .onAppear {
            if scope == .feed && selectedFeedID.isEmpty, let first = availableFeeds.first {
                selectedFeedID = first.id
            }
        }
    }

    private func save() {
        let trimmedSource = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSource.isEmpty else {
            error = "术语原文不能为空。"
            return
        }

        let scopeValue: String?
        let scopeLabel: String?
        switch scope {
        case .global:
            scopeValue = nil
            scopeLabel = nil
        case .category:
            let cat = categoryValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cat.isEmpty else {
                error = "请填写或选择分类名称。"
                return
            }
            scopeValue = cat
            scopeLabel = cat
        case .feed:
            let fid = selectedFeedID.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !fid.isEmpty else {
                error = "请选择对应的订阅源。"
                return
            }
            scopeValue = fid
            scopeLabel = state.displayFeedName(feedId: fid, fallback: fid)
        }

        let trimmedHint = contextHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let input = TranslationGlossaryInput(
            id: existingEntry?.id,
            source: trimmedSource,
            target: target.trimmingCharacters(in: .whitespacesAndNewlines),
            contextHint: trimmedHint.isEmpty ? nil : trimmedHint,
            scope: scope,
            scopeValue: scopeValue,
            scopeLabel: scopeLabel,
            language: language,
            enabled: enabled
        )

        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                try await onSave(input)
                dismiss()
            } catch {
                self.error = AppState.message(for: error)
            }
        }
    }
}

// MARK: - Reader Quick Correction Sheet

struct TranslationCorrectionSheet: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    let language: TranslationLanguage
    let feedId: String?
    let feedName: String?
    let category: String?
    let selectedParagraphText: String?
    let hasExistingTranslation: Bool
    let onApply: (TranslationGlossaryInput, Bool) async throws -> Void

    @State private var source: String
    @State private var target = ""
    @State private var contextHint = ""
    @State private var scope: TranslationGlossaryScope = .global
    @State private var applyToAllLanguages = false
    @State private var retranslateMatches: Bool
    @State private var saving = false
    @State private var error: String?

    init(
        initialSource: String,
        selectedParagraphText: String?,
        language: TranslationLanguage,
        feedId: String?,
        feedName: String?,
        category: String?,
        hasExistingTranslation: Bool,
        onApply: @escaping (TranslationGlossaryInput, Bool) async throws -> Void
    ) {
        self.language = language
        self.feedId = feedId
        self.feedName = feedName
        self.category = category
        self.selectedParagraphText = selectedParagraphText
        self.hasExistingTranslation = hasExistingTranslation
        self.onApply = onApply
        _source = State(initialValue: initialSource.trimmingCharacters(in: .whitespacesAndNewlines))
        _retranslateMatches = State(initialValue: hasExistingTranslation)
    }

    private var availableScopes: [TranslationGlossaryScope] {
        var scopes: [TranslationGlossaryScope] = [.global]
        if let category, !category.isEmpty {
            scopes.append(.category)
        }
        if let feedId, !feedId.isEmpty {
            scopes.append(.feed)
        }
        return scopes
    }

    var body: some View {
        let p = state.preferences.palette
        Form {
            Section {
                TextField("原文术语或短语", text: $source)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("期望译法（留空表示保留原文）", text: $target)
                TextField("适用语境（可选，如：技术语境生效）", text: $contextHint, axis: .vertical)
                    .lineLimit(2...4)
            } header: {
                Text("纠正译法")
            } footer: {
                Text("规则保存后，后续翻译以及当前文章的局部重译都会参考此译法。")
            }
            .listRowBackground(p.card)

            Section("生效范围") {
                Picker("范围", selection: $scope) {
                    ForEach(availableScopes, id: \.self) { option in
                        Text(scopeLabel(option)).tag(option)
                    }
                }
                Toggle("对所有目标语言生效", isOn: $applyToAllLanguages)
                if !applyToAllLanguages {
                    LabeledContent("仅对目标语言生效", value: language.label)
                }
                Toggle(
                    hasExistingTranslation ? "保存后仅重译本文匹配段落" : "保存后翻译当前文章",
                    isOn: $retranslateMatches
                )
            }
            .listRowBackground(p.card)

            if let selectedParagraphText, !selectedParagraphText.isEmpty {
                Section("当前选中段落") {
                    Text(selectedParagraphText)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(4)
                }
                .listRowBackground(p.card)
            }

            if let error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                    .listRowBackground(p.card)
            }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle("纠正译法")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("取消") { dismiss() }
                    .disabled(saving)
            }
            ToolbarItem(placement: .confirmationAction) {
                Button(saving ? "处理中…" : (retranslateMatches ? "保存并重译" : "保存")) {
                    submit()
                }
                .disabled(saving || source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

    private func scopeLabel(_ option: TranslationGlossaryScope) -> String {
        switch option {
        case .global:
            return "全局"
        case .category:
            return "当前分类（\(category ?? "")）"
        case .feed:
            return "当前订阅源（\(feedName ?? feedId ?? "")）"
        }
    }

    private func submit() {
        let trimmedSource = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSource.isEmpty else {
            error = "请输入需要纠正的原文术语。"
            return
        }
        let scopeValue: String?
        let scopeLabel: String?
        switch scope {
        case .global:
            scopeValue = nil
            scopeLabel = nil
        case .category:
            scopeValue = category
            scopeLabel = category
        case .feed:
            scopeValue = feedId
            scopeLabel = feedName
        }
        let trimmedHint = contextHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let input = TranslationGlossaryInput(
            source: trimmedSource,
            target: target.trimmingCharacters(in: .whitespacesAndNewlines),
            contextHint: trimmedHint.isEmpty ? nil : trimmedHint,
            scope: scope,
            scopeValue: scopeValue,
            scopeLabel: scopeLabel,
            language: applyToAllLanguages ? "all" : language.rawValue,
            enabled: true
        )
        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                try await onApply(input, retranslateMatches)
                dismiss()
            } catch {
                self.error = AppState.message(for: error)
            }
        }
    }
}
