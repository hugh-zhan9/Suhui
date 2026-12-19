import SuhuiCore
import SwiftUI
import UIKit

@MainActor
struct VocabLibraryView: View {
    @Environment(AppState.self) private var state

    @State private var selectedLang: String? = nil
    @State private var selectedStatus: VocabStatus? = nil
    @State private var selectedSource: VocabSourceFilter = .all
    @State private var searchQuery = ""
    @State private var items: [VocabItemWithContexts] = []
    @State private var total = 0
    @State private var availableLangs: [String] = ["en"]
    @State private var loading = false
    @State private var showingExport = false
    @State private var deletingItem: VocabItemWithContexts?

    private let pageSize = 50
    private let speech = VocabSpeechPlayer.shared

    private var queryKey: String {
        "\(selectedLang ?? "")|\(selectedStatus?.rawValue ?? "")|\(selectedSource.rawValue)|\(searchQuery)|\(state.vocabRevision)|\(state.dataRevision)"
    }

    var body: some View {
        let p = state.preferences.palette
        List {
            reviewBannerSection(palette: p)
            filterSection(palette: p)

            if items.isEmpty && !loading {
                ContentUnavailableView(
                    searchQuery.isEmpty ? "词句本还是空的" : "没有匹配的词条",
                    systemImage: "character.book.closed",
                    description: Text(searchQuery.isEmpty
                        ? "在阅读文章或 X 推文时选中单词或短语，点击「查词 / 入本」即可收藏原句。"
                        : "尝试更换关键词或清除筛选条件。")
                )
                .listRowBackground(Color.clear)
            }

            ForEach(items) { item in
                NavigationLink {
                    VocabDetailView(vocabID: item.id, initialItem: item)
                } label: {
                    vocabRow(item, palette: p)
                }
                .listRowBackground(p.card)
                .swipeActions(edge: .leading) {
                    let nextStatus: VocabStatus = item.status == .mastered ? .learning : .mastered
                    Button(
                        nextStatus == .mastered ? "标为已掌握" : "恢复学习",
                        systemImage: nextStatus == .mastered ? "checkmark.circle" : "arrow.uturn.backward"
                    ) {
                        Task {
                            do {
                                _ = try await state.updateVocabItem(id: item.id, patch: VocabUpdateInput(status: nextStatus))
                            } catch { state.report(error) }
                        }
                    }
                    .tint(nextStatus == .mastered ? .green : p.accent)
                }
                .swipeActions(edge: .trailing) {
                    Button("删除", systemImage: "trash", role: .destructive) {
                        deletingItem = item
                    }
                }
            }

            if loading {
                ProgressView()
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
            } else if items.count < total {
                Button("加载更多（已显示 \(items.count) / \(total)）") {
                    Task { await load(reset: false) }
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(p.card)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle("词句本")
        .searchable(text: $searchQuery, prompt: "搜索词条、释义、原句或 AI 笔记")
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                NavigationLink {
                    VocabReviewView(lang: selectedLang)
                } label: {
                    Label("开始复习", systemImage: "rectangle.stack")
                }
                Button("导出", systemImage: "square.and.arrow.up") {
                    showingExport = true
                }
                .disabled(total == 0 && items.isEmpty)
            }
        }
        .sheet(isPresented: $showingExport) {
            VocabExportSheet(
                filteredItems: items,
                filteredTotal: total,
                activeFilterSummary: filterSummaryText
            )
        }
        .confirmationDialog("删除词条", isPresented: Binding(
            get: { deletingItem != nil },
            set: { if !$0 { deletingItem = nil } }
        ), presenting: deletingItem) { item in
            Button("删除「\(item.term)」及所有原句", role: .destructive) {
                Task {
                    do { try await state.deleteVocabItem(id: item.id) }
                    catch { state.report(error) }
                }
            }
        }
        .task(id: queryKey) {
            await load(reset: true)
        }
        .refreshable {
            if state.canUseServer {
                _ = await state.syncNow()
            }
            await load(reset: true)
        }
        .onDisappear { speech.stop() }
    }

    private var filterSummaryText: String {
        var parts: [String] = []
        if let selectedLang { parts.append(VocabFormatting.languageLabel(for: selectedLang)) }
        if let selectedStatus { parts.append(selectedStatus.displayLabel) }
        if selectedSource != .all { parts.append(selectedSource.displayLabel) }
        if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            parts.append("「\(searchQuery.trimmingCharacters(in: .whitespacesAndNewlines))」")
        }
        return parts.isEmpty ? "当前列表" : parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func reviewBannerSection(palette p: AppPalette) -> some View {
        Section {
            NavigationLink {
                VocabReviewView(lang: selectedLang)
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "rectangle.stack.fill")
                        .font(.title3)
                        .foregroundStyle(p.accent)
                        .frame(width: 38, height: 38)
                        .background(p.accent.opacity(0.14), in: .rect(cornerRadius: 11))
                    VStack(alignment: .leading, spacing: 3) {
                        Text("上下文卡片复习")
                            .font(.headline)
                            .foregroundStyle(.primary)
                        Text(state.vocabDueCount > 0
                             ? "当前有 \(state.vocabDueCount) 个词条待巩固 · 结合原句轻松回忆"
                             : "暂无到期卡片 · 仍可随时自由回顾")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if state.vocabDueCount > 0 {
                        Text("\(state.vocabDueCount)")
                            .font(.subheadline.monospacedDigit().weight(.semibold))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .foregroundStyle(p.accent)
                            .background(p.accent.opacity(0.14), in: .capsule)
                    }
                }
                .padding(.vertical, 4)
            }
            .listRowBackground(p.card)
        }
    }

    @ViewBuilder
    private func filterSection(palette p: AppPalette) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                Picker("掌握度", selection: $selectedStatus) {
                    Text("全部").tag(nil as VocabStatus?)
                    Text("新词").tag(VocabStatus.new as VocabStatus?)
                    Text("巩固中").tag(VocabStatus.learning as VocabStatus?)
                    Text("已掌握").tag(VocabStatus.mastered as VocabStatus?)
                }
                .pickerStyle(.segmented)

                HStack(spacing: 8) {
                    Picker("来源", selection: $selectedSource) {
                        ForEach(VocabSourceFilter.allCases, id: \.self) { src in
                            Text(src.displayLabel).tag(src)
                        }
                    }
                    .pickerStyle(.segmented)

                    Menu {
                        Button {
                            selectedLang = nil
                        } label: {
                            Label("全部语种", systemImage: selectedLang == nil ? "checkmark" : "globe")
                        }
                        ForEach(availableLangs, id: \.self) { code in
                            Button {
                                selectedLang = code
                            } label: {
                                Label(
                                    VocabFormatting.languageLabel(for: code),
                                    systemImage: selectedLang == code ? "checkmark" : "character"
                                )
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "globe")
                            Text(selectedLang.map(VocabFormatting.languageLabel) ?? "语种")
                                .lineLimit(1)
                        }
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(p.accent.opacity(selectedLang == nil ? 0.1 : 0.2), in: .capsule)
                        .foregroundStyle(p.accent)
                    }
                }
            }
            .padding(.vertical, 2)
        }
        .listRowBackground(p.card)
    }

    private func vocabRow(_ item: VocabItemWithContexts, palette p: AppPalette) -> some View {
        let statusColor = item.status.badgeColor(palette: p)
        let hasX = item.contexts.contains(where: VocabFormatting.isXContext)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(item.term)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.primary)
                if let ph = VocabFormatting.formatPhonetic(item.phonetic) {
                    Text(ph)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Text(item.status.displayLabel)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .foregroundStyle(statusColor)
                    .background(statusColor.opacity(0.14), in: .capsule)
            }

            if let summary = item.dictSummary?.subscriptionField {
                Text(summary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }

            if let firstCtx = item.contexts.first {
                Text(firstCtx.sentence)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }

            HStack(spacing: 8) {
                Text(VocabFormatting.languageLabel(for: item.lang))
                if !item.contexts.isEmpty {
                    Text("· \(item.contexts.count) 条原句")
                }
                if hasX {
                    Text("· X")
                        .foregroundStyle(p.accent)
                }
                if item.aiNote?.subscriptionField != nil {
                    Label("AI 笔记", systemImage: "sparkles")
                        .foregroundStyle(p.accent)
                }
                Spacer()
                Text(conciseRelativeTime(item.updatedAt))
            }
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
        .padding(.vertical, 3)
    }

    private func load(reset: Bool) async {
        guard let store = state.sqliteStore else { return }
        if !reset && loading { return }
        loading = true
        defer { loading = false }
        let offset = reset ? 0 : items.count
        do {
            let result = try await store.loadVocabList(
                lang: selectedLang,
                status: selectedStatus,
                sourceType: selectedSource,
                query: searchQuery.subscriptionField,
                limit: pageSize,
                offset: offset
            )
            try Task.checkCancellation()
            if reset {
                items = result.items
            } else {
                let existingIDs = Set(items.map(\.id))
                items += result.items.filter { !existingIDs.contains($0.id) }
            }
            total = result.total

            // Refresh language choices from loaded items without extra cost
            var langs = Set(availableLangs)
            for item in items where !item.lang.isEmpty {
                langs.insert(item.lang.lowercased())
            }
            availableLangs = langs.sorted()
        } catch {
            if !(error is CancellationError) {
                state.report(error)
            }
        }
    }
}

// MARK: - Vocab Item Detail View

@MainActor
struct VocabDetailView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    let vocabID: String
    @State private var item: VocabItemWithContexts?
    @State private var editingNote = false
    @State private var noteDraft = ""
    @State private var savingNote = false
    @State private var generatingAI = false
    @State private var confirmingDelete = false
    @State private var error: String?

    private let speech = VocabSpeechPlayer.shared

    init(vocabID: String, initialItem: VocabItemWithContexts? = nil) {
        self.vocabID = vocabID
        _item = State(initialValue: initialItem)
    }

    var body: some View {
        let p = state.preferences.palette
        Group {
            if let item {
                List {
                    headerSection(item: item, palette: p)
                    if let summary = item.dictSummary?.subscriptionField {
                        Section("词典释义") {
                            Text(summary)
                                .font(.body)
                                .textSelection(.enabled)
                        }
                        .listRowBackground(p.card)
                    }
                    aiNoteSection(item: item, palette: p)
                    contextsSection(item: item, palette: p)
                    if let error {
                        Section {
                            Text(error)
                                .font(.footnote)
                                .foregroundStyle(.red)
                                .textSelection(.enabled)
                        }
                        .listRowBackground(p.card)
                    }
                    Section {
                        Button("删除此词条", role: .destructive) {
                            confirmingDelete = true
                        }
                    }
                    .listRowBackground(p.card)
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .background(p.canvas)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(p.canvas)
            }
        }
        .navigationTitle(item?.term ?? "词条详情")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $editingNote) {
            NavigationStack {
                Form {
                    Section("AI 语境笔记") {
                        TextField("输入或补充语境笔记、用法与搭配…", text: $noteDraft, axis: .vertical)
                            .lineLimit(5...16)
                    }
                }
                .navigationTitle("编辑笔记")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { editingNote = false }.disabled(savingNote)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") { Task { await saveNoteDraft() } }
                            .disabled(savingNote)
                    }
                }
            }
        }
        .confirmationDialog("删除词条", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("删除词条及全部原句", role: .destructive) {
                Task {
                    do {
                        try await state.deleteVocabItem(id: vocabID)
                        dismiss()
                    } catch {
                        self.error = AppState.message(for: error)
                    }
                }
            }
        }
        .task(id: "\(vocabID)|\(state.vocabRevision)|\(state.dataRevision)") {
            await reload()
        }
        .onDisappear { speech.stop() }
    }

    @ViewBuilder
    private func headerSection(item: VocabItemWithContexts, palette p: AppPalette) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    Text(item.term)
                        .font(.title2.bold())
                        .textSelection(.enabled)
                    if item.lemma.lowercased() != item.term.lowercased() {
                        Text("原型 \(item.lemma)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button {
                        speech.toggleSpeak(item.term, lang: item.lang)
                    } label: {
                        Label(
                            speech.isSpeaking(item.term) ? "停止" : "读词",
                            systemImage: speech.isSpeaking(item.term) ? "stop.fill" : "speaker.wave.2.fill"
                        )
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                HStack(spacing: 10) {
                    if let ph = VocabFormatting.formatPhonetic(item.phonetic) {
                        Text(ph)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    Text(VocabFormatting.languageLabel(for: item.lang))
                        .font(.caption)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(.secondary.opacity(0.12), in: .capsule)
                    Text("已复习 \(item.reviewCount) 次")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Picker("掌握度", selection: Binding(
                    get: { item.status },
                    set: { next in
                        Task { await updateStatus(next) }
                    }
                )) {
                    ForEach(VocabStatus.allCases, id: \.self) { status in
                        Text(status.displayLabel).tag(status)
                    }
                }
                .pickerStyle(.segmented)
            }
            .padding(.vertical, 4)
        }
        .listRowBackground(p.card)
    }

    @ViewBuilder
    private func aiNoteSection(item: VocabItemWithContexts, palette p: AppPalette) -> some View {
        Section {
            if let note = item.aiNote?.subscriptionField {
                Text(note)
                    .font(.body)
                    .textSelection(.enabled)
            } else {
                Text("暂无 AI 语境笔记")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 12) {
                Button("编辑笔记", systemImage: "pencil") {
                    noteDraft = item.aiNote ?? ""
                    editingNote = true
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                if let ctx = item.contexts.first {
                    Button {
                        Task { await generateAndSaveAINote(item: item, context: ctx) }
                    } label: {
                        if generatingAI {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("AI 语境解析", systemImage: "sparkles")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(generatingAI || !state.canUseServer)
                }
            }
        } header: {
            Text("AI 语境笔记")
        }
        .listRowBackground(p.card)
    }

    @ViewBuilder
    private func contextsSection(item: VocabItemWithContexts, palette p: AppPalette) -> some View {
        Section("收集的原句（\(item.contexts.count)）") {
            if item.contexts.isEmpty {
                Text("尚未绑定文章或推文原句")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            ForEach(item.contexts) { ctx in
                VStack(alignment: .leading, spacing: 8) {
                    Text(VocabFormatting.styledSentence(ctx.sentence, highlighting: ctx.quote, accent: p.accent))
                        .font(.body)
                        .textSelection(.enabled)

                    if let trans = ctx.translation?.subscriptionField {
                        Text(trans)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }

                    HStack(spacing: 8) {
                        Button {
                            speech.toggleSpeak(ctx.sentence, lang: item.lang)
                        } label: {
                            Label(
                                speech.isSpeaking(ctx.sentence) ? "停止" : "读句",
                                systemImage: speech.isSpeaking(ctx.sentence) ? "stop.fill" : "waveform"
                            )
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)

                        Text(ctx.source.displayLabel)
                            .font(.caption2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.secondary.opacity(0.12), in: .capsule)

                        Spacer()
                        Text(conciseRelativeTime(ctx.createdAt))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }

                    NavigationLink {
                        EntryReaderView(entryID: ctx.entryId, initialVocabContext: ctx.context)
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.uturn.left.circle.fill")
                                .foregroundStyle(p.accent)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("回溯原文：\(displayTitle(ctx.articleTitle ?? ctx.feedTitle, fallback: "查看原条目"))")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(p.accent)
                                    .lineLimit(1)
                                if let feedTitle = ctx.feedTitle?.subscriptionField,
                                   feedTitle != ctx.articleTitle?.subscriptionField {
                                    Text(displayTitle(feedTitle, fallback: ""))
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                }
                .padding(.vertical, 4)
            }
        }
        .listRowBackground(p.card)
    }

    private func reload() async {
        if let loaded = try? await state.sqliteStore?.loadVocabItemWithContexts(id: vocabID) {
            item = loaded
        }
    }

    private func updateStatus(_ status: VocabStatus) async {
        error = nil
        do {
            _ = try await state.updateVocabItem(id: vocabID, patch: VocabUpdateInput(status: status))
            await reload()
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func saveNoteDraft() async {
        savingNote = true
        error = nil
        defer { savingNote = false }
        let trimmed = noteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            _ = try await state.updateVocabItem(
                id: vocabID,
                patch: VocabUpdateInput(aiNote: .some(trimmed.isEmpty ? nil : trimmed))
            )
            await reload()
            editingNote = false
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func generateAndSaveAINote(item: VocabItemWithContexts, context: VocabContextWithEntry) async {
        generatingAI = true
        error = nil
        defer { generatingAI = false }
        do {
            let result = try await state.explainVocabInContext(
                term: item.term,
                sentence: context.sentence,
                paragraph: nil,
                lang: item.lang
            )
            let formatted = VocabFormatting.formatAiNoteMarkdown(result)
            let merged: String
            if let existing = item.aiNote?.subscriptionField {
                merged = existing + "\n\n---\n\n" + formatted
            } else {
                merged = formatted
            }
            _ = try await state.updateVocabItem(id: vocabID, patch: VocabUpdateInput(aiNote: .some(merged)))
            await reload()
        } catch {
            self.error = AppState.message(for: error)
        }
    }
}

// MARK: - Export Sheet (Anki TSV & Markdown)

@MainActor
private struct VocabExportSheet: View {
    enum ExportFormat: String, CaseIterable, Identifiable {
        case ankiTSV = "Anki TSV"
        case markdown = "Markdown"
        var id: Self { self }
        var fileExtension: String { self == .ankiTSV ? "tsv" : "md" }
        var filename: String { self == .ankiTSV ? "suhui-vocab-anki.tsv" : "suhui-vocab.md" }
    }

    enum ExportScope: String, CaseIterable, Identifiable {
        case filtered = "当前筛选"
        case all = "全部词条"
        var id: Self { self }
    }

    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    let filteredItems: [VocabItemWithContexts]
    let filteredTotal: Int
    let activeFilterSummary: String

    @State private var format: ExportFormat = .ankiTSV
    @State private var scope: ExportScope = .all
    @State private var groupBy: VocabExporter.MarkdownGroupBy = .lang
    @State private var allItems: [VocabItemWithContexts] = []
    @State private var exportedContent = ""
    @State private var exportFileURL: URL?
    @State private var copiedBanner = false
    @State private var loading = true

    private var targetItems: [VocabItemWithContexts] {
        scope == .all ? allItems : filteredItems
    }

    var body: some View {
        let p = state.preferences.palette
        NavigationStack {
            Form {
                Section("导出格式") {
                    Picker("格式", selection: $format) {
                        ForEach(ExportFormat.allCases) { item in
                            Text(item.rawValue).tag(item)
                        }
                    }
                    .pickerStyle(.segmented)

                    Picker("范围", selection: $scope) {
                        Text("全部词条（\(allItems.count)）").tag(ExportScope.all)
                        Text("\(activeFilterSummary)（\(filteredItems.count)）").tag(ExportScope.filtered)
                    }

                    if format == .markdown {
                        Picker("分组方式", selection: $groupBy) {
                            Text("按语种").tag(VocabExporter.MarkdownGroupBy.lang)
                            Text("按掌握度").tag(VocabExporter.MarkdownGroupBy.status)
                            Text("不分组").tag(VocabExporter.MarkdownGroupBy.none)
                        }
                    }
                }
                .listRowBackground(p.card)

                Section {
                    if loading {
                        ProgressView("正在准备导出内容…")
                    } else if targetItems.isEmpty {
                        Text("没有可导出的词条").foregroundStyle(.secondary)
                    } else {
                        if let exportFileURL {
                            ShareLink(
                                item: exportFileURL,
                                preview: SharePreview(format.filename)
                            ) {
                                Label("分享 / 保存 \(format.filename)", systemImage: "square.and.arrow.up")
                            }
                        }
                        Button {
                            UIPasteboard.general.string = exportedContent
                            copiedBanner = true
                        } label: {
                            Label(copiedBanner ? "已复制到剪贴板" : "复制全部文本", systemImage: copiedBanner ? "checkmark" : "doc.on.doc")
                        }
                    }
                } header: {
                    Text("操作（共 \(targetItems.count) 条）")
                } footer: {
                    if format == .ankiTSV {
                        Text("包含 #separator:tab 与 #html:true 元信息，可直接导入 Anki / AnkiMobile（7 列：词条、音标、释义、原句上下文、AI 笔记、来源、标签）。")
                    }
                }
                .listRowBackground(p.card)

                if !exportedContent.isEmpty {
                    Section("内容预览") {
                        Text(String(exportedContent.prefix(1200)))
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    .listRowBackground(p.card)
                }
            }
            .scrollContentBackground(.hidden)
            .background(p.canvas)
            .navigationTitle("导出词句本")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .task {
                loading = true
                if let store = state.sqliteStore {
                    var loaded: [VocabItemWithContexts] = []
                    var offset = 0
                    while true {
                        let page = (try? await store.loadVocabList(limit: 500, offset: offset))
                            ?? VocabListResult(items: [], total: 0)
                        loaded += page.items
                        if page.items.count < 500 || loaded.count >= page.total { break }
                        offset += page.items.count
                    }
                    allItems = loaded
                } else {
                    allItems = filteredItems
                }
                loading = false
                rebuildExport()
            }
            .onChange(of: format) { _, _ in copiedBanner = false; rebuildExport() }
            .onChange(of: scope) { _, _ in copiedBanner = false; rebuildExport() }
            .onChange(of: groupBy) { _, _ in copiedBanner = false; rebuildExport() }
        }
    }

    private func rebuildExport() {
        guard !targetItems.isEmpty else {
            exportedContent = ""
            exportFileURL = nil
            return
        }
        let content: String
        switch format {
        case .ankiTSV:
            content = VocabExporter.exportToAnkiTSV(targetItems)
        case .markdown:
            content = VocabExporter.exportToMarkdown(targetItems, groupBy: groupBy, exportedAt: Date())
        }
        exportedContent = content
        let tempDir = FileManager.default.temporaryDirectory
        let url = tempDir.appendingPathComponent(format.filename)
        do {
            try Data(content.utf8).write(to: url, options: .atomic)
            exportFileURL = url
        } catch {
            exportFileURL = nil
        }
    }
}
