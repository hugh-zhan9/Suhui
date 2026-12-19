import SuhuiCore
import SwiftUI
import UIKit

@MainActor
struct VocabReviewView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    let lang: String?

    @State private var queue: [VocabItemWithContexts] = []
    @State private var currentIndex = 0
    @State private var revealed = false
    @State private var clozeMode = false
    @State private var selectedContextIndex = 0
    @State private var loading = true
    @State private var submitting = false
    @State private var reviewedCount = 0
    @State private var freePracticeMode = false
    @State private var error: String?

    private let speech = VocabSpeechPlayer.shared

    private var currentCard: VocabItemWithContexts? {
        guard queue.indices.contains(currentIndex) else { return nil }
        return queue[currentIndex]
    }

    private var activeContext: VocabContextWithEntry? {
        guard let card = currentCard, !card.contexts.isEmpty else { return nil }
        let idx = min(selectedContextIndex, card.contexts.count - 1)
        return card.contexts[idx]
    }

    var body: some View {
        let p = state.preferences.palette
        VStack(spacing: 0) {
            if loading {
                Spacer()
                ProgressView("正在准备复习卡片…")
                Spacer()
            } else if let card = currentCard {
                reviewProgressHeader(palette: p)
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        flashcardFront(card: card, palette: p)
                        if revealed {
                            flashcardBack(card: card, palette: p)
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
                ratingFooter(card: card, palette: p)
            } else {
                emptyOrCompletedView(palette: p)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(p.canvas)
        .navigationTitle("卡片复习")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    clozeMode.toggle()
                } label: {
                    Label(clozeMode ? "挖空" : "高亮", systemImage: clozeMode ? "eye.slash" : "highlighter")
                        .labelStyle(.titleAndIcon)
                        .font(.subheadline)
                }
            }
        }
        .task { await loadSession(includeAllActive: false) }
        .onDisappear { speech.stop() }
    }

    private func reviewProgressHeader(palette p: AppPalette) -> some View {
        VStack(spacing: 6) {
            HStack {
                Text(freePracticeMode ? "自由回顾模式" : "待巩固队列")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Text("\(min(currentIndex + 1, queue.count)) / \(queue.count)")
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(p.accent)
            }
            ProgressView(value: Double(currentIndex), total: Double(max(1, queue.count)))
                .tint(p.accent)
        }
        .padding(.horizontal)
        .padding(.top, 8)
        .padding(.bottom, 4)
    }

    private func flashcardFront(card: VocabItemWithContexts, palette p: AppPalette) -> some View {
        let context = activeContext
        let sentence = context?.sentence ?? card.term
        let highlightTarget = context?.quote.subscriptionField ?? card.term

        return VStack(alignment: .leading, spacing: 14) {
            HStack {
                if !clozeMode || revealed {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(card.term)
                            .font(.title2.bold())
                        if let ph = VocabFormatting.formatPhonetic(card.phonetic) {
                            Text(ph)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    }
                } else {
                    Text("根据原句回忆词义与拼写")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Text(card.status.displayLabel)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .foregroundStyle(card.status.badgeColor(palette: p))
                    .background(card.status.badgeColor(palette: p).opacity(0.14), in: .capsule)
            }

            if context != nil {
                Text(VocabFormatting.styledSentence(
                    sentence,
                    highlighting: highlightTarget,
                    cloze: clozeMode && !revealed,
                    accent: p.accent
                ))
                .font(.title3)
                .lineSpacing(5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .background(p.canvas.opacity(0.7), in: .rect(cornerRadius: 12))
            }

            HStack(spacing: 10) {
                Button {
                    speech.toggleSpeak(card.term, lang: card.lang)
                } label: {
                    Label(
                        speech.isSpeaking(card.term) ? "停止" : "读词",
                        systemImage: speech.isSpeaking(card.term) ? "stop.fill" : "speaker.wave.2.fill"
                    )
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                if let ctx = context {
                    Button {
                        speech.toggleSpeak(ctx.sentence, lang: card.lang)
                    } label: {
                        Label(
                            speech.isSpeaking(ctx.sentence) ? "停止" : "读句",
                            systemImage: speech.isSpeaking(ctx.sentence) ? "stop.fill" : "waveform"
                        )
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                Spacer()

                if card.contexts.count > 1 {
                    Button {
                        selectedContextIndex = (selectedContextIndex + 1) % card.contexts.count
                    } label: {
                        Text("换例句 \(selectedContextIndex + 1)/\(card.contexts.count)")
                            .font(.caption)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            if let ctx = context {
                let sourceLabel = displayTitle(ctx.articleTitle ?? ctx.feedTitle, fallback: "已归档来源")
                Text("出自：\(sourceLabel)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.card, in: .rect(cornerRadius: 18))
        .onTapGesture {
            if !revealed {
                withAnimation(.snappy(duration: 0.22)) {
                    revealed = true
                }
            }
        }
    }

    private func flashcardBack(card: VocabItemWithContexts, palette p: AppPalette) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if let summary = card.dictSummary?.subscriptionField {
                VStack(alignment: .leading, spacing: 6) {
                    Label("词典释义", systemImage: "book.closed")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(summary)
                        .font(.body)
                        .textSelection(.enabled)
                }
            }

            if let trans = activeContext?.translation?.subscriptionField {
                VStack(alignment: .leading, spacing: 4) {
                    Label("原句译文", systemImage: "globe")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(trans)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            }

            if let note = card.aiNote?.subscriptionField {
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    Label("AI 语境笔记", systemImage: "sparkles")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(p.accent)
                    Text(note)
                        .font(.footnote)
                        .textSelection(.enabled)
                }
            }

            if !card.contexts.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    Text("回溯原文章 / 原推文")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    ForEach(card.contexts.prefix(3)) { ctx in
                        NavigationLink {
                            EntryReaderView(entryID: ctx.entryId, initialVocabContext: ctx.context)
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "arrow.uturn.left.circle.fill")
                                    .foregroundStyle(p.accent)
                                Text(displayTitle(ctx.articleTitle ?? ctx.feedTitle, fallback: "查看原句位置"))
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(p.accent)
                                    .lineLimit(1)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }

            if card.status != .mastered {
                Divider()
                Button {
                    Task { await markMasteredDirectly(card) }
                } label: {
                    Label("直接标为已掌握（不再复现标线）", systemImage: "checkmark.seal")
                        .font(.caption.weight(.medium))
                }
                .disabled(submitting)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.card, in: .rect(cornerRadius: 18))
    }

    @ViewBuilder
    private func ratingFooter(card: VocabItemWithContexts, palette p: AppPalette) -> some View {
        let previews = (try? FSRSReviewScheduler.preview(item: card.item)) ?? [:]
        VStack(spacing: 8) {
            if !revealed {
                Button {
                    withAnimation(.snappy(duration: 0.22)) {
                        revealed = true
                    }
                } label: {
                    Text("显示释义与笔记")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                }
                .buttonStyle(.borderedProminent)
            } else {
                HStack(spacing: 8) {
                    ratingButton(
                        title: "忘了",
                        subtitle: previews[.again].map { VocabFormatting.formatIntervalDays($0.intervalDays) } ?? "10 分钟",
                        color: .red,
                        rating: .again,
                        card: card
                    )
                    ratingButton(
                        title: "模糊",
                        subtitle: previews[.hard].map { VocabFormatting.formatIntervalDays($0.intervalDays) } ?? "1 天",
                        color: .orange,
                        rating: .hard,
                        card: card
                    )
                    ratingButton(
                        title: "认识",
                        subtitle: previews[.good].map { VocabFormatting.formatIntervalDays($0.intervalDays) } ?? "3 天",
                        color: p.accent,
                        rating: .good,
                        card: card
                    )
                    ratingButton(
                        title: "已掌握",
                        subtitle: previews[.easy].map {
                            $0.status == .mastered ? "不再标线" : VocabFormatting.formatIntervalDays($0.intervalDays)
                        } ?? "7 天",
                        color: .green,
                        rating: .easy,
                        card: card
                    )
                }
            }
        }
        .padding(.horizontal)
        .padding(.vertical, 10)
        .background(.regularMaterial)
    }

    private func ratingButton(
        title: String,
        subtitle: String,
        color: Color,
        rating: VocabReviewRating,
        card: VocabItemWithContexts
    ) -> some View {
        Button {
            Task { await submitRating(rating, for: card) }
        } label: {
            VStack(spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                Text(subtitle)
                    .font(.caption2)
                    .opacity(0.82)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .foregroundStyle(color)
            .background(color.opacity(0.14), in: .rect(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .disabled(submitting)
    }

    @ViewBuilder
    private func emptyOrCompletedView(palette p: AppPalette) -> some View {
        Spacer()
        VStack(spacing: 14) {
            Image(systemName: reviewedCount > 0 ? "checkmark.seal.fill" : "sparkles")
                .font(.system(size: 46))
                .foregroundStyle(p.accent)
            Text(reviewedCount > 0 ? "本次复习已完成" : "当前没有到期卡片")
                .font(.title3.bold())
            Text(reviewedCount > 0
                 ? "本轮共巩固了 \(reviewedCount) 张上下文卡片，轻松保持阅读节奏即可。"
                 : "你收集的词条都还在记忆曲线安全区内，可自由回顾或在阅读中继续积累。")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 28)

            HStack(spacing: 12) {
                Button("返回词句本") { dismiss() }
                    .buttonStyle(.bordered)
                Button("自由回顾全部学习中词条") {
                    Task { await loadSession(includeAllActive: true) }
                }
                .buttonStyle(.borderedProminent)
            }
            .padding(.top, 4)
        }
        Spacer()
    }

    private func loadSession(includeAllActive: Bool) async {
        guard let store = state.sqliteStore else {
            loading = false
            return
        }
        loading = true
        error = nil
        revealed = false
        selectedContextIndex = 0
        currentIndex = 0
        freePracticeMode = includeAllActive
        defer { loading = false }

        do {
            if includeAllActive {
                let learning = try await store.loadVocabList(lang: lang, status: .learning, limit: 30)
                let fresh = try await store.loadVocabList(lang: lang, status: .new, limit: 30)
                queue = learning.items + fresh.items
            } else {
                queue = try await store.loadDueVocabItems(lang: lang, limit: 40, includeNew: true)
            }
        } catch {
            self.error = AppState.message(for: error)
            queue = []
        }
    }

    private func submitRating(_ rating: VocabReviewRating, for card: VocabItemWithContexts) async {
        guard !submitting else { return }
        submitting = true
        error = nil
        speech.stop()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        defer { submitting = false }

        do {
            let updated = try await state.reviewVocabItem(id: card.id, rating: rating)
            reviewedCount += 1
            if rating == .again, let updated {
                queue.append(VocabItemWithContexts(item: updated, contexts: card.contexts))
            }
            advanceCard()
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func markMasteredDirectly(_ card: VocabItemWithContexts) async {
        guard !submitting else { return }
        submitting = true
        error = nil
        speech.stop()
        defer { submitting = false }
        do {
            _ = try await state.updateVocabItem(id: card.id, patch: VocabUpdateInput(status: .mastered))
            reviewedCount += 1
            advanceCard()
        } catch {
            self.error = AppState.message(for: error)
        }
    }

    private func advanceCard() {
        withAnimation(.snappy(duration: 0.2)) {
            revealed = false
            selectedContextIndex = 0
            currentIndex += 1
        }
    }
}
