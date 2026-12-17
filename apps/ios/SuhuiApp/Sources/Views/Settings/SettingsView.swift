import SuhuiCore
import SwiftUI

struct SettingsView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    @State private var showingAppearance = false
    @State private var confirmingDisconnect = false
    @State private var disconnecting = false
    @State private var confirmingCacheClear = false
    @State private var prefetching = false
    @State private var clearing = false
    @State private var error: String?
    @State private var newAlternateAddress = ""
    @State private var addingAlternate = false
    @State private var selectingEndpoint: URL?
    @State private var endpointError: String?

    var body: some View {
        @Bindable var preferences = state.preferences
        let p = preferences.palette
        NavigationStack {
            Form {
                Section {
                    if let creds = state.credentials {
                        LabeledContent {
                            Text("当前")
                        } label: {
                            endpointLabel(creds.baseURL)
                                .textSelection(.enabled)
                        }
                        ForEach(creds.alternateURLs, id: \.self) { url in
                            Button {
                                selectingEndpoint = url
                                endpointError = nil
                                Task {
                                    defer { selectingEndpoint = nil }
                                    do { try await state.selectServerEndpoint(url) }
                                    catch { endpointError = AppState.message(for: error) }
                                }
                            } label: {
                                HStack {
                                    endpointLabel(url)
                                    Spacer()
                                    if selectingEndpoint == url { ProgressView() }
                                    else { Text("点击切换").font(.footnote).foregroundStyle(.secondary) }
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .disabled(selectingEndpoint != nil || addingAlternate || !state.isOnline
                                      || state.authenticationExpired || state.isSwitchingEndpoint)
                            .swipeActions {
                                Button("删除", role: .destructive) { state.removeAlternateServer(url) }
                            }
                        }
                        VStack(alignment: .leading, spacing: 8) {
                            Text("添加备用地址").font(.footnote).foregroundStyle(.secondary)
                            HStack(spacing: 8) {
                                TextField("http://100.x.x.x:41595 或 https://…", text: $newAlternateAddress)
                                    .textContentType(.URL)
                                    .keyboardType(.URL)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .onSubmit { addAlternate() }
                                Button {
                                    addAlternate()
                                } label: {
                                    if addingAlternate { ProgressView() }
                                    else { Text("添加") }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(addingAlternate || selectingEndpoint != nil
                                          || newAlternateAddress.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                        if let endpointError {
                            Text(endpointError).font(.footnote).foregroundStyle(.red).textSelection(.enabled)
                        }
                        Button("自动探测切换可用地址") { Task { await state.reconnectNow() } }
                            .disabled(!state.isOnline || state.authenticationExpired || state.isSwitchingEndpoint)
                    }
                    LabeledContent("连接", value: connectionStatus)
                    LabeledContent("实时同步", value: state.sseConnected ? "已连接" : "未连接")
                    if let date = state.lastSyncAt {
                        LabeledContent("最近同步", value: conciseRelativeTime(Int64(date.timeIntervalSince1970 * 1_000)))
                    }
                    Button { Task { await state.syncNow(prefetchOffline: true) } } label: {
                        if state.isSyncing { ProgressView() }
                        else { Label("立即同步", systemImage: "arrow.clockwise") }
                    }
                    .disabled(state.isSyncing || !state.isOnline || state.authenticationExpired)
                } header: {
                    Text("服务器")
                } footer: {
                    Text("局域网与 Tailscale 之间切换网络时会自动探测并无缝切换至可用地址，不清除离线缓存。")
                }
                .listRowBackground(p.card)
                Section("外观与主题") {
                    ForEach(AppPalette.allCases, id: \.self) { palette in
                        Button {
                            preferences.palette = palette
                        } label: {
                            HStack(spacing: 10) {
                                Circle().fill(palette.accent).frame(width: 22, height: 22)
                                Circle().fill(palette.ornament).frame(width: 12, height: 12)
                                Text(palette.colors.name).foregroundStyle(.primary)
                                Spacer()
                                if preferences.palette == palette {
                                    Image(systemName: "checkmark").foregroundStyle(palette.accent)
                                }
                            }
                            .contentShape(.rect)
                        }
                        .accessibilityAddTraits(preferences.palette == palette ? .isSelected : [])
                    }
                }
                .listRowBackground(p.card)
                Section {
                    Picker("自动提取全文", selection: $preferences.autoReadabilityMode) {
                        ForEach(AutoReadabilityMode.allCases, id: \.self) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    Toggle("打开文章时自动标为已读", isOn: $preferences.autoMarkReadOnOpen)
                    Button("外观排版", systemImage: "textformat.size") { showingAppearance = true }
                    if !preferences.feedReadability.isEmpty {
                        Button("重置订阅阅读模式记忆（\(preferences.feedReadability.count) 个）") {
                            state.resetFeedReadability()
                        }
                    }
                } header: {
                    Text("阅读")
                } footer: {
                    Text("智能自动优先补全正文较短或疑似截断的文章，并记住你对每个订阅源上次手动切换的阅读模式。")
                }
                .listRowBackground(p.card)
                Section("离线数据") {
                    LabeledContent("已缓存正文", value: state.cachedEntriesCount.formatted())
                    LabeledContent("图片缓存", value: ByteCountFormatter.string(fromByteCount: Int64(state.imageCacheBytes), countStyle: .file))
                    LabeledContent("待同步操作", value: state.pendingOpsCount.formatted())
                    LabeledContent("冲突数", value: state.pendingOps.count(where: \.hasConflict).formatted())
                    Picker("自动预缓存未读上限", selection: $preferences.offlineUnreadLimit) {
                        ForEach([50, 100, 200, 500], id: \.self) { Text($0.formatted()).tag($0) }
                    }
                    Toggle("预取图片", isOn: $preferences.offlinePrefetchImages)
                    Button {
                        prefetching = true
                        Task {
                            defer { prefetching = false }
                            do {
                                try await state.prefetchOfflineNow()
                                error = nil
                            } catch {
                                self.error = "离线预缓存失败。\(AppState.message(for: error))"
                            }
                        }
                    } label: {
                        if prefetching { ProgressView("正在离线预缓存") }
                        else { Label("立即离线预缓存", systemImage: "arrow.down.circle") }
                    }
                    .disabled(prefetching || clearing || !state.isOnline || state.authenticationExpired)
                    Button("清理离线缓存", role: .destructive) { confirmingCacheClear = true }
                        .disabled(prefetching || clearing || state.isSyncing)
                    NavigationLink("待同步操作与冲突") { OutboxView() }
                    if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                }
                .listRowBackground(p.card)
                Section("翻译") {
                    Picker("默认目标语言", selection: $preferences.defaultTranslationLanguage) {
                        ForEach(TranslationLanguage.readerLanguages, id: \.self) { Text($0.label).tag($0) }
                    }
                    Picker("默认展示模式", selection: $preferences.translationDisplayMode) {
                        ForEach(ReaderPreferences.TranslationDisplayMode.allCases, id: \.self) { Text($0.label).tag($0) }
                    }
                    NavigationLink {
                        TranslationConfigView()
                    } label: {
                        LabeledContent("翻译服务配置") {
                            Text(translationConfigSummary)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
                .listRowBackground(p.card)
                if let capabilities = state.capabilities {
                    Section("服务器能力") {
                        LabeledContent("托管", value: capabilities.desktopHosted ? "桌面端" : "独立服务器")
                        LabeledContent("搜索", value: capabilities.search ? "可用" : "不可用")
                        LabeledContent("翻译", value: capabilities.translation ? "可用" : "不可用")
                        LabeledContent("历史补抓", value: capabilities.feedHistory ? "可用" : "不可用")
                    }
                    .listRowBackground(p.card)
                }
                Section {
                    Button("断开连接", role: .destructive) { confirmingDisconnect = true }
                }
                .listRowBackground(p.card)
            }
            .scrollContentBackground(.hidden)
            .background(p.canvas)
            .disabled(disconnecting)
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .sheet(isPresented: $showingAppearance) { ReaderAppearanceSheet(preferences: preferences) }
            .task {
                do { try await state.refreshCacheStats() }
                catch { self.error = AppState.message(for: error) }
            }
            .confirmationDialog("清理离线缓存", isPresented: $confirmingCacheClear, titleVisibility: .visible) {
                Button("清理缓存", role: .destructive) {
                    clearing = true
                    Task {
                        defer { clearing = false }
                        do {
                            try await state.clearOfflineCache()
                            error = nil
                        } catch { self.error = AppState.message(for: error) }
                    }
                }
            } message: {
                Text("删除缓存的正文、译文与图片。订阅和待同步操作会保留。")
            }
            .confirmationDialog("断开连接", isPresented: $confirmingDisconnect, titleVisibility: .visible) {
                Button("登出并保留本地数据") { disconnect(clear: false) }
                Button("登出并清除本地数据", role: .destructive) { disconnect(clear: true) }
            } message: {
                Text("清除本地数据会删除离线文章和待同步操作。")
            }
        }
        .tint(p.accent)
    }

    private var connectionStatus: String {
        if state.isSwitchingEndpoint { return "正在探测切换…" }
        if state.isConnected { return "已连接" }
        return state.isOnline ? "未连接" : "离线"
    }

    private var translationConfigSummary: String {
        let config = state.localTranslationConfig
        switch config.executionMode {
        case .local:
            return config.isLocallyConfigured ? "本机 · \(config.activeSummary)" : "本机 · 未配置"
        case .server:
            return "服务端"
        }
    }

    private func endpointLabel(_ url: URL) -> some View {
        let badge = ServerEndpointURL.isTailscaleAddress(url) ? "Tailscale"
            : ServerEndpointURL.isPrivateLANAddress(url) ? "局域网" : "公网"
        return VStack(alignment: .leading, spacing: 4) {
            Text(url.absoluteString).font(.footnote)
            Text(badge).font(.caption2)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .background(.secondary.opacity(0.12), in: .capsule)
        }
    }

    private func addAlternate() {
        let trimmed = newAlternateAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !addingAlternate, selectingEndpoint == nil else { return }
        addingAlternate = true
        endpointError = nil
        Task {
            defer { addingAlternate = false }
            do {
                _ = try await state.addAlternateServer(urlString: trimmed)
                newAlternateAddress = ""
            } catch {
                endpointError = AppState.message(for: error)
            }
        }
    }

    private func disconnect(clear: Bool) {
        disconnecting = true
        Task {
            defer { disconnecting = false }
            do {
                try await state.disconnect(clearLocalData: clear)
                dismiss()
            } catch { state.report(error) }
        }
    }
}

private struct OutboxView: View {
    @Environment(AppState.self) private var state
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        let p = state.preferences.palette
        List {
            if state.pendingOps.isEmpty {
                ContentUnavailableView("没有待同步操作", systemImage: "checkmark.circle")
                    .listRowBackground(Color.clear)
            }
            ForEach(state.pendingOps, id: \.id) { op in
                if op.hasConflict {
                    NavigationLink {
                        Form {
                            LabeledContent("操作", value: title(op))
                            Text(op.lastError ?? "").textSelection(.enabled)
                            switch op.action {
                            case let .createNote(_, content), let .updateNote(_, content, _):
                                Text(content).textSelection(.enabled)
                            case let .createHighlight(_, _, quote, _, _, _, _):
                                Text(quote).textSelection(.enabled)
                            default: EmptyView()
                            }
                            Button("丢弃此操作", role: .destructive) {
                                perform { try await state.discardPendingOp(id: op.id) }
                            }
                            .disabled(busy)
                            if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                        }
                        .scrollContentBackground(.hidden)
                        .background(p.canvas)
                        .navigationTitle("冲突详情")
                    } label: {
                        LabeledContent(title(op), value: "冲突")
                    }
                    .listRowBackground(p.card)
                } else {
                    LabeledContent(title(op), value: "待同步")
                        .listRowBackground(p.card)
                }
            }
            if let error { Text(error).foregroundStyle(.red).textSelection(.enabled).listRowBackground(p.card) }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle("待同步操作")
        .toolbar {
            Button("重试全部") { perform { try await state.retryPendingOps() } }
                .disabled(busy || state.isSyncing || state.pendingOps.isEmpty || !state.isOnline || state.authenticationExpired)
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

    private func title(_ op: PendingOutboxOp) -> String {
        switch op.action {
        case .markRead: "更新已读状态"
        case .star: "更新收藏"
        case .queueAdd: "加入稍后读"
        case .queueComplete: "完成稍后读"
        case .queueRemove: "移出稍后读"
        case .createNote: "创建笔记"
        case .updateNote: "编辑笔记"
        case .deleteNote: "删除笔记"
        case .createHighlight: "创建高亮"
        case .deleteHighlight: "删除高亮"
        case .relocateHighlights: "重定位高亮"
        }
    }
}
