import SuhuiCore
import SwiftUI

struct EntryNotesSheet: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    let entryID: String
    let initialNote: String
    let onLocate: (EntryHighlight) -> Void

    @State private var draft = ""
    @State private var annotations = EntryAnnotations(notes: [], highlights: [])
    @State private var editing: EntryNote?
    @State private var pendingLocation: EntryHighlight?
    @State private var confirmingDiscard = false
    @State private var busy = false
    @State private var error: String?

    private var hasUnsavedChanges: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        NavigationStack {
            List {
                Section("新建笔记") {
                    TextField("笔记内容", text: $draft, axis: .vertical)
                        .lineLimit(2...6)
                        .disabled(busy)
                    Button("添加笔记", systemImage: "plus") {
                        let text = draft
                        perform {
                            try await state.createNote(entryId: entryID, content: text)
                            draft = ""
                        }
                    }
                    .disabled(busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                Section("笔记") {
                    if annotations.notes.isEmpty { Text("暂无笔记").foregroundStyle(.secondary) }
                    ForEach(annotations.notes, id: \.id) { note in
                        Button {
                            editing = note
                        } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(note.content).foregroundStyle(.primary)
                                Text(conciseRelativeTime(note.updatedAt))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .swipeActions {
                            Button("删除", systemImage: "trash", role: .destructive) {
                                perform { try await state.deleteNote(id: note.id) }
                            }
                            .disabled(busy)
                        }
                    }
                }
                Section("高亮") {
                    if annotations.highlights.isEmpty { Text("暂无高亮").foregroundStyle(.secondary) }
                    ForEach(annotations.highlights, id: \.id) { highlight in
                        Button {
                            requestClose(locating: highlight)
                        } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(highlight.quote).foregroundStyle(.primary)
                                HStack {
                                    Text(highlight.source == "readability" ? "提取全文" : "订阅原文")
                                    if highlight.status == "orphaned" {
                                        Text("原文变动").padding(.horizontal, 7).padding(.vertical, 2)
                                            .background(.quaternary, in: .capsule)
                                    }
                                }
                                .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .disabled(busy || highlight.status == "orphaned")
                        .swipeActions {
                            Button("删除", systemImage: "trash", role: .destructive) {
                                perform { try await state.deleteHighlight(id: highlight.id) }
                            }
                            .disabled(busy)
                        }
                    }
                }
                if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
            }
            .navigationTitle("笔记与高亮")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { requestClose() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("重定位高亮") { perform { try await state.relocateHighlights(entryId: entryID) } }
                        .disabled(busy || annotations.highlights.isEmpty)
                }
            }
            .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
                if let editing { NoteEditor(original: editing) }
            }
            .task { draft = initialNote }
            .task(id: state.dataRevision) {
                do {
                    if let values = try await state.sqliteStore?.loadAnnotations(entryId: entryID), !Task.isCancelled {
                        annotations = values
                    }
                } catch { self.error = AppState.message(for: error) }
            }
        }
        .interactiveDismissDisabled(busy || hasUnsavedChanges)
        .alert("放弃未保存的修改？", isPresented: $confirmingDiscard) {
            Button("继续编辑", role: .cancel) { pendingLocation = nil }
            Button("放弃修改", role: .destructive) {
                if let pendingLocation { onLocate(pendingLocation) }
                dismiss()
            }
        }
    }

    private func requestClose(locating highlight: EntryHighlight? = nil) {
        if hasUnsavedChanges {
            pendingLocation = highlight
            confirmingDiscard = true
        } else {
            if let highlight { onLocate(highlight) }
            dismiss()
        }
    }

    private func perform(_ action: @escaping () async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await action() }
            catch { self.error = AppState.message(for: error) }
        }
    }
}

private struct NoteEditor: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    @State private var note: EntryNote
    @State private var draft: String
    @State private var latestContent: String?
    @State private var error: String?
    @State private var conflict = false
    @State private var resolveConflict = false
    @State private var deleted = false
    @State private var busy = false
    @State private var confirmingDiscard = false

    private var hasUnsavedChanges: Bool { draft != note.content }

    init(original: EntryNote) {
        _note = State(initialValue: original)
        _draft = State(initialValue: original.content)
    }

    var body: some View {
        NavigationStack {
            Form {
                TextField("笔记内容", text: $draft, axis: .vertical)
                    .lineLimit(4...12)
                    .disabled(busy)
                if let latestContent {
                    Section("服务器最新内容") { Text(latestContent).textSelection(.enabled) }
                }
                if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                if conflict {
                    Button("刷新笔记", systemImage: "arrow.clockwise") { refresh() }
                        .disabled(busy || !state.canUseServer)
                }
            }
            .navigationTitle("编辑笔记")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        if hasUnsavedChanges { confirmingDiscard = true }
                        else { dismiss() }
                    }
                    .disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { save() }
                        .disabled(busy || conflict || deleted || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .interactiveDismissDisabled(busy || hasUnsavedChanges)
        .alert("放弃未保存的修改？", isPresented: $confirmingDiscard) {
            Button("继续编辑", role: .cancel) {}
            Button("放弃修改", role: .destructive) { dismiss() }
        }
    }

    private func save() {
        busy = true
        let content = draft
        Task {
            defer { busy = false }
            do {
                try await state.updateNote(note: note, content: content, resolveConflict: resolveConflict)
                dismiss()
            } catch let failure {
                if case SuhuiAPIError.httpError(409, _, _) = failure { conflict = true }
                error = AppState.message(for: failure)
            }
        }
    }

    private func refresh() {
        busy = true
        Task {
            defer { busy = false }
            do {
                conflict = false
                if let current = try await state.refreshNote(note) {
                    note = current
                    resolveConflict = true
                    latestContent = current.content
                    error = nil
                } else {
                    deleted = true
                    error = "笔记已被删除。"
                }
            } catch let failure {
                conflict = true
                error = AppState.message(for: failure)
            }
        }
    }
}
