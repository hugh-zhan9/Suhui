import SuhuiCore
import SwiftUI

struct VocabEchoTapPayload: Identifiable, Sendable, Equatable {
    let id = UUID()
    let vocabId: String
    let surface: String
    let entryId: String
    let source: VocabContextSource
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
struct VocabEchoPopoverSheet: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    let payload: VocabEchoTapPayload

    @State private var item: VocabItemWithContexts?
    @State private var loading = true
    @State private var appending = false
    @State private var appendedBanner: String?
    @State private var updatingStatus = false
    @State private var error: String?

    private let speech = VocabSpeechPlayer.shared

    var body: some View {
        let p = state.preferences.palette
        NavigationStack {
            Group {
                if let item {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 14) {
                            headerCard(item: item, palette: p)
                            if let summary = item.dictSummary?.subscriptionField {
                                sectionCard(title: "已保存释义", icon: "book.closed", palette: p) {
                                    Text(summary).font(.body).textSelection(.enabled)
                                }
                            }
                            if let note = item.aiNote?.subscriptionField {
                                sectionCard(title: "AI 语境笔记", icon: "sparkles", palette: p) {
                                    Text(note).font(.footnote).textSelection(.enabled)
                                }
                            }
                            currentSentenceCard(item: item, palette: p)
                            if !item.contexts.isEmpty {
                                previousContextsCard(item: item, palette: p)
                            }
                            if let appendedBanner {
                                Label(appendedBanner, systemImage: "checkmark.circle.fill")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(.green)
                            }
                            if let error {
                                Text(error)
                                    .font(.footnote)
                                    .foregroundStyle(.red)
                                    .textSelection(.enabled)
                            }
                        }
                        .padding()
                    }
                    .background(p.canvas)
                } else if loading {
                    ProgressView("正在读取词条…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(p.canvas)
                } else {
                    ContentUnavailableView("找不到该词条", systemImage: "character.book.closed")
                        .background(p.canvas)
                }
            }
            .navigationTitle("生词复现")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        speech.stop()
                        dismiss()
                    }
                }
                if let item {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(item.status == .mastered ? "恢复学习" : "标为已掌握") {
                            Task { await toggleMastered(item) }
                        }
                        .disabled(updatingStatus)
                    }
                }
            }
            .task(id: payload.id) { await loadItem() }
            .onDisappear { speech.stop() }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func headerCard(item: VocabItemWithContexts, palette p: AppPalette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(item.term).font(.title2.bold())
                if payload.surface.lowercased() != item.term.lowercased() {
                    Text("本文中：\(payload.surface)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Text(item.status.displayLabel)
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .foregroundStyle(item.status.badgeColor(palette: p))
                    .background(item.status.badgeColor(palette: p).opacity(0.14), in: .capsule)
            }
            HStack(spacing: 10) {
                if let ph = VocabFormatting.formatPhonetic(item.phonetic) {
                    Text(ph).font(.subheadline).foregroundStyle(.secondary)
                }
                Button {
                    speech.toggleSpeak(item.term, lang: item.lang)
                } label: {
                    Label(speech.isSpeaking(item.term) ? "停止" : "读词", systemImage: speech.isSpeaking(item.term) ? "stop.fill" : "speaker.wave.2.fill")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                if !payload.sentence.isEmpty {
                    Button {
                        speech.toggleSpeak(payload.sentence, lang: item.lang)
                    } label: {
                        Label(speech.isSpeaking(payload.sentence) ? "停止" : "读本句", systemImage: speech.isSpeaking(payload.sentence) ? "stop.fill" : "waveform")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.card, in: .rect(cornerRadius: 16))
    }

    private func currentSentenceCard(item: VocabItemWithContexts, palette p: AppPalette) -> some View {
        sectionCard(title: "当前文章例句", icon: "plus.bubble", palette: p) {
            Text(VocabFormatting.styledSentence(payload.sentence, highlighting: payload.surface, accent: p.accent))
                .font(.body)
                .textSelection(.enabled)
            if let translation = payload.translation?.subscriptionField {
                Text(translation)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Button {
                Task { await appendCurrentSentence(to: item) }
            } label: {
                if appending {
                    ProgressView().controlSize(.small)
                } else {
                    Label("追加当前例句到词条", systemImage: "plus.circle.fill")
                }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .disabled(appending || payload.sentence.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .padding(.top, 4)
        }
    }

    private func previousContextsCard(item: VocabItemWithContexts, palette p: AppPalette) -> some View {
        sectionCard(title: "历史遇见过的原句（\(item.contexts.count)）", icon: "clock.arrow.circlepath", palette: p) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(item.contexts.prefix(4)) { ctx in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(VocabFormatting.styledSentence(ctx.sentence, highlighting: ctx.quote, accent: p.accent))
                            .font(.footnote)
                            .textSelection(.enabled)
                        if let trans = ctx.translation?.subscriptionField {
                            Text(trans).font(.caption).foregroundStyle(.secondary)
                        }
                        let sourceTitle = displayTitle(ctx.articleTitle ?? ctx.feedTitle, fallback: "已归档来源")
                        Text("— \(sourceTitle)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    if ctx.id != item.contexts.prefix(4).last?.id {
                        Divider()
                    }
                }
            }
        }
    }

    private func sectionCard<Content: View>(
        title: String,
        icon: String,
        palette p: AppPalette,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: icon)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.secondary)
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.card, in: .rect(cornerRadius: 16))
    }

    private func loadItem() async {
        loading = true
        defer { loading = false }
        item = try? await state.sqliteStore?.loadVocabItemWithContexts(id: payload.vocabId)
    }

    private func appendCurrentSentence(to item: VocabItemWithContexts) async {
        guard !appending else { return }
        appending = true
        error = nil
        appendedBanner = nil
        defer { appending = false }
        do {
            _ = try await state.attachVocabContext(
                vocabId: item.id,
                entryId: payload.entryId,
                source: payload.source,
                sentence: payload.sentence,
                translation: payload.translation,
                quote: payload.quote,
                prefix: payload.prefix,
                suffix: payload.suffix,
                startOffset: payload.startOffset,
                endOffset: payload.endOffset
            )
            self.item = try? await state.sqliteStore?.loadVocabItemWithContexts(id: item.id)
            appendedBanner = "已将当前原句追加进「\(item.term)」的例句库。"
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func toggleMastered(_ item: VocabItemWithContexts) async {
        guard !updatingStatus else { return }
        updatingStatus = true
        error = nil
        defer { updatingStatus = false }
        let next: VocabStatus = item.status == .mastered ? .learning : .mastered
        do {
            _ = try await state.updateVocabItem(id: item.id, patch: VocabUpdateInput(status: next))
            self.item = try? await state.sqliteStore?.loadVocabItemWithContexts(id: item.id)
            if next == .mastered {
                appendedBanner = "已标记为「已掌握」，正文中将不再显示复现虚线。"
            }
        } catch {
            self.error = AppState.message(for: error)
        }
    }
}
