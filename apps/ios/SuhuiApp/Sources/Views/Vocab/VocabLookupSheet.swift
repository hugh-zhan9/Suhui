import SuhuiCore
import SwiftUI

struct VocabSelectionContext: Identifiable, Sendable, Equatable {
    let id = UUID()
    let entryId: String
    let source: VocabContextSource
    let term: String
    let sentence: String
    let paragraph: String?
    let translation: String?
    let quote: String
    let prefix: String
    let suffix: String
    let startOffset: Int?
    let endOffset: Int?
}

@MainActor
struct VocabLookupSheet: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    let context: VocabSelectionContext

    @State private var lang: String
    @State private var dictEntry: DictionaryEntry?
    @State private var resolvedLemma: String
    @State private var existingItem: VocabItemWithContexts?
    @State private var lookupDone = false

    @State private var savingVocab = false
    @State private var savedBanner: String?

    @State private var aiExplanation: AiContextExplanation?
    @State private var loadingAI = false
    @State private var aiError: String?
    @State private var savingAINote = false

    @State private var error: String?

    private let speech = VocabSpeechPlayer.shared

    init(context: VocabSelectionContext) {
        self.context = context
        let detected = VocabFormatting.detectLanguage(for: context.term)
        _lang = State(initialValue: detected)
        _resolvedLemma = State(initialValue: context.term.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    private var cleanTerm: String {
        context.term.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var dictSummary: String? {
        dictEntry.flatMap(VocabFormatting.formatDictionarySummary)
    }

    var body: some View {
        let p = state.preferences.palette
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    headerCard(palette: p)
                    dictionaryCard(palette: p)
                    contextSentenceCard(palette: p)
                    aiExplainCard(palette: p)
                    if let savedBanner {
                        Label(savedBanner, systemImage: "checkmark.circle.fill")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.green)
                            .padding(.horizontal, 4)
                    }
                    if let error {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .textSelection(.enabled)
                            .padding(.horizontal, 4)
                    }
                }
                .padding()
            }
            .background(p.canvas)
            .navigationTitle("查词与入本")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        speech.stop()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(existingItem != nil ? "追加例句" : "加入词句本") {
                        Task { await saveToVocab(includeAINote: false) }
                    }
                    .disabled(savingVocab || cleanTerm.isEmpty)
                }
            }
            .task(id: "\(context.id)|\(lang)|\(state.isEnglishDictionaryInstalled)") {
                await performInstantLookup()
            }
            .onDisappear { speech.stop() }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder
    private func headerCard(palette p: AppPalette) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(cleanTerm)
                    .font(.title2.bold())
                    .textSelection(.enabled)
                if !resolvedLemma.isEmpty && resolvedLemma != cleanTerm.lowercased() {
                    Text("→ \(resolvedLemma)")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(p.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(p.accent.opacity(0.12), in: .capsule)
                }
                Spacer()
                if let existing = existingItem {
                    Text(existing.status.displayLabel)
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .foregroundStyle(existing.status.badgeColor(palette: p))
                        .background(existing.status.badgeColor(palette: p).opacity(0.14), in: .capsule)
                }
            }

            HStack(spacing: 10) {
                if let phonetic = VocabFormatting.formatPhonetic(dictEntry?.phonetic ?? existingItem?.phonetic) {
                    Text(phonetic)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
                if let pos = dictEntry?.pos?.subscriptionField {
                    Text(pos)
                        .font(.caption)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(.secondary.opacity(0.12), in: .capsule)
                }
                if let collins = dictEntry?.collins, collins > 0 {
                    Text(String(repeating: "★", count: min(5, collins)))
                        .font(.caption2)
                        .foregroundStyle(p.ornament)
                }
                if dictEntry?.oxford == true {
                    Text("Oxford 3000")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(p.accent)
                }
            }

            HStack(spacing: 10) {
                Button {
                    speech.toggleSpeak(cleanTerm, lang: lang)
                } label: {
                    Label(
                        speech.isSpeaking(cleanTerm) ? "停止" : "读词",
                        systemImage: speech.isSpeaking(cleanTerm) ? "stop.fill" : "speaker.wave.2.fill"
                    )
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                if !context.sentence.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Button {
                        speech.toggleSpeak(context.sentence, lang: lang)
                    } label: {
                        Label(
                            speech.isSpeaking(context.sentence) ? "停止" : "读句",
                            systemImage: speech.isSpeaking(context.sentence) ? "stop.fill" : "waveform"
                        )
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                Spacer()

                Button {
                    Task { await saveToVocab(includeAINote: false) }
                } label: {
                    if savingVocab {
                        ProgressView().controlSize(.small)
                    } else {
                        Label(existingItem != nil ? "追加例句" : "加入词句本", systemImage: existingItem != nil ? "plus.circle.fill" : "bookmark.fill")
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(savingVocab || cleanTerm.isEmpty)
            }
        }
        .padding(14)
        .background(p.card, in: .rect(cornerRadius: 16))
    }

    @ViewBuilder
    private func dictionaryCard(palette p: AppPalette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label("离线词典释义", systemImage: "book.closed")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Text(VocabFormatting.languageLabel(for: lang))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            if let entry = dictEntry {
                if let translation = entry.translation?.subscriptionField {
                    Text(translation)
                        .font(.body)
                        .textSelection(.enabled)
                }
                if let definition = entry.definition?.subscriptionField {
                    Text(definition)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            } else if lookupDone {
                if lang == "en" && !state.isEnglishDictionaryInstalled {
                    let isDownloading = state.dictionaryDownloadingLangs.contains("en")
                    let progress = state.dictionaryDownloadProgress["en"] ?? 0
                    VStack(alignment: .leading, spacing: 8) {
                        Text("尚未下载英语离线词库，下载后即可 0ms 离线查词与词形还原。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        if isDownloading {
                            ProgressView(value: min(1.0, max(0.0, progress)))
                                .tint(p.accent)
                            Text(progress < 0.8 ? "正在下载（\(Int((progress * 100).rounded()))%）…" : "正在构建索引…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            Button("下载英语离线词库（约 18 MB）", systemImage: "arrow.down.circle") {
                                state.downloadDictionaryPack(lang: "en")
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(!state.isOnline)
                        }
                    }
                } else {
                    Text("离线词典暂未收录该词或短语，可直接加入词句本或使用下方「AI 语境解析」。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.card, in: .rect(cornerRadius: 16))
    }

    @ViewBuilder
    private func contextSentenceCard(palette p: AppPalette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label("所在原句上下文", systemImage: "text.quote")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Text(context.source.displayLabel)
                    .font(.caption2)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(.secondary.opacity(0.12), in: .capsule)
            }
            Text(VocabFormatting.styledSentence(context.sentence, highlighting: cleanTerm, accent: p.accent))
                .font(.body)
                .textSelection(.enabled)
            if let translation = context.translation?.subscriptionField {
                Text(translation)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.leading, 10)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(p.accent.opacity(0.4)).frame(width: 2)
                    }
                    .textSelection(.enabled)
            }
            if let existing = existingItem, !existing.contexts.isEmpty {
                Divider().padding(.vertical, 2)
                Text("词句本已收录 \(existing.contexts.count) 条原句")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.card, in: .rect(cornerRadius: 16))
    }

    @ViewBuilder
    private func aiExplainCard(palette p: AppPalette) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("AI 语境解析", systemImage: "sparkles")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(p.accent)
                Spacer()
                Button {
                    Task { await runAIExplain() }
                } label: {
                    if loadingAI {
                        ProgressView().controlSize(.small)
                    } else {
                        Text(aiExplanation == nil ? "解析当前语境" : "重新解析")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(loadingAI || !state.canUseServer)
            }

            if !state.canUseServer && aiExplanation == nil {
                Text("当前离线或未连接服务器，连接后可使用 AI 拆解熟词僻义、俚语和句法。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let aiError {
                Text(aiError)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }

            if let ai = aiExplanation {
                VStack(alignment: .leading, spacing: 8) {
                    aiField(title: "当前语境含义", content: ai.contextMeaning)
                    if let slang = ai.slangOrNuance?.subscriptionField {
                        aiField(title: "俚语 / 语气 / 网梗", content: slang)
                    }
                    if let grammar = ai.grammarNotes?.subscriptionField {
                        aiField(title: "搭配与句法", content: grammar)
                    }
                    let examples = ai.examples.compactMap(\.subscriptionField)
                    if !examples.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("迁移例句")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            ForEach(Array(examples.enumerated()), id: \.offset) { _, line in
                                Text("• \(line)")
                                    .font(.footnote)
                                    .textSelection(.enabled)
                            }
                        }
                    }

                    HStack(spacing: 10) {
                        Button {
                            Task { await saveAINoteToVocab(append: false) }
                        } label: {
                            if savingAINote {
                                ProgressView().controlSize(.small)
                            } else {
                                Label(existingItem?.aiNote?.isEmpty == false ? "覆盖 AI 笔记" : "保存到词条 AI 笔记", systemImage: "square.and.arrow.down")
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(savingAINote)

                        if existingItem?.aiNote?.subscriptionField != nil {
                            Button("追加到笔记") {
                                Task { await saveAINoteToVocab(append: true) }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(savingAINote)
                        }
                    }
                    .padding(.top, 4)
                }
            } else if let existingNote = existingItem?.aiNote?.subscriptionField {
                VStack(alignment: .leading, spacing: 4) {
                    Text("已保存的 AI 笔记")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(existingNote)
                        .font(.footnote)
                        .textSelection(.enabled)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.card, in: .rect(cornerRadius: 16))
    }

    private func aiField(title: String, content: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            Text(content)
                .font(.footnote)
                .textSelection(.enabled)
        }
    }

    private func performInstantLookup() async {
        lookupDone = false
        let term = cleanTerm
        guard !term.isEmpty else {
            lookupDone = true
            return
        }
        let found = await state.lookupOfflineWord(term, lang: lang)
        let lemma: String
        if let foundLemma = found?.lemma.subscriptionField {
            lemma = foundLemma.lowercased()
        } else {
            lemma = await state.lookupOfflineLemma(term, lang: lang)
        }
        dictEntry = found
        resolvedLemma = lemma
        if let store = state.sqliteStore,
           let item = try? await store.loadVocabItem(lang: lang, lemma: lemma),
           let hydrated = try? await store.loadVocabItemWithContexts(id: item.id) {
            existingItem = hydrated
        } else {
            existingItem = nil
        }
        lookupDone = true
    }

    private func saveToVocab(includeAINote: Bool, appendNote: Bool = false) async {
        guard !savingVocab else { return }
        savingVocab = true
        error = nil
        savedBanner = nil
        defer { savingVocab = false }
        do {
            var noteToSave: String?
            if includeAINote, let ai = aiExplanation {
                let formatted = VocabFormatting.formatAiNoteMarkdown(ai)
                if appendNote, let prev = existingItem?.aiNote?.subscriptionField {
                    noteToSave = prev + "\n\n---\n\n" + formatted
                } else {
                    noteToSave = formatted
                }
            }

            let saved = try await state.saveVocabWithContext(
                term: cleanTerm,
                lemma: resolvedLemma,
                lang: lang,
                phonetic: dictEntry?.phonetic ?? existingItem?.phonetic,
                dictSummary: dictSummary ?? existingItem?.dictSummary,
                aiNote: noteToSave,
                entryId: context.entryId,
                source: context.source,
                sentence: context.sentence,
                translation: context.translation,
                quote: context.quote,
                prefix: context.prefix,
                suffix: context.suffix,
                startOffset: context.startOffset,
                endOffset: context.endOffset
            )
            if let hydrated = try? await state.sqliteStore?.loadVocabItemWithContexts(id: saved.id) {
                existingItem = hydrated
            }
            savedBanner = includeAINote ? "已保存词条、原句与 AI 语境笔记。" : "已加入词句本并保存当前原句。"
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func runAIExplain() async {
        guard !loadingAI else { return }
        loadingAI = true
        aiError = nil
        defer { loadingAI = false }
        do {
            aiExplanation = try await state.explainVocabInContext(
                term: cleanTerm,
                sentence: context.sentence,
                paragraph: context.paragraph,
                lang: lang
            )
        } catch {
            aiError = AppState.message(for: error)
        }
    }

    private func saveAINoteToVocab(append: Bool) async {
        guard !savingAINote, let ai = aiExplanation else { return }
        savingAINote = true
        error = nil
        savedBanner = nil
        defer { savingAINote = false }
        do {
            let formatted = VocabFormatting.formatAiNoteMarkdown(ai)
            if let existing = existingItem {
                let finalNote: String
                if append, let prev = existing.aiNote?.subscriptionField {
                    finalNote = prev + "\n\n---\n\n" + formatted
                } else {
                    finalNote = formatted
                }
                _ = try await state.updateVocabItem(id: existing.id, patch: VocabUpdateInput(aiNote: .some(finalNote)))
                if let hydrated = try? await state.sqliteStore?.loadVocabItemWithContexts(id: existing.id) {
                    existingItem = hydrated
                }
                savedBanner = append ? "已追加到词条 AI 笔记。" : "已保存到词条 AI 笔记。"
            } else {
                await saveToVocab(includeAINote: true, appendNote: append)
            }
        } catch {
            self.error = AppState.message(for: error)
        }
    }
}
