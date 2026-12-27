import SuhuiCore
import SwiftUI
import UIKit

struct SettingsView: View {
    private static let secretUnlockTapThreshold = 5
    private static let secretTapMaxInterval: TimeInterval = 1.8

    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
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
    @State private var showingXLogin = false
    @State private var confirmingDictionaryRemove = false
    @State private var secretTapCount = 0
    @State private var lastSecretTapAt: Date = .distantPast
    @State private var hiddenControlsUnlocked = false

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
                xAccountSection(palette: p)
                vocabAndDictionarySection(preferences: $preferences, palette: p)
                if let capabilities = state.capabilities {
                    Section("服务器能力") {
                        LabeledContent("托管", value: capabilities.desktopHosted ? "桌面端" : "独立服务器")
                        LabeledContent("搜索", value: capabilities.search ? "可用" : "不可用")
                        LabeledContent("翻译", value: capabilities.translation ? "可用" : "不可用")
                        LabeledContent("历史补抓", value: capabilities.feedHistory ? "可用" : "不可用")
                    }
                    .listRowBackground(p.card)
                }
                aboutSection(preferences: preferences, palette: p)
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
            .sheet(isPresented: $showingXLogin) { XLoginSheet() }
            .task {
                do { try await state.refreshCacheStats() }
                catch { self.error = AppState.message(for: error) }
                await state.refreshDictionaryPacks()
            }
            .task(id: "\(state.isConnected)|\(state.credentials?.baseURL.absoluteString ?? "")") {
                await state.refreshXStatus(silent: true)
            }
            .onDisappear {
                resetSecretUnlockState()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active {
                    resetSecretUnlockState()
                }
            }
            .confirmationDialog("移除离线词库", isPresented: $confirmingDictionaryRemove, titleVisibility: .visible) {
                Button("移除英语离线词库", role: .destructive) {
                    Task {
                        do { try await state.removeDictionaryPack(lang: "en") }
                        catch { self.error = AppState.message(for: error) }
                    }
                }
            } message: {
                Text("移除本地 SQLite 词典文件以释放存储空间，词句本中已保存的词条不受影响。")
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

    private var appVersionText: String {
        let info = Bundle.main.infoDictionary
        let version = (info?["CFBundleShortVersionString"] as? String) ?? "1.0.0"
        let build = (info?["CFBundleVersion"] as? String) ?? "1"
        return "\(version) (\(build))"
    }

    private func resetSecretUnlockState() {
        hiddenControlsUnlocked = false
        secretTapCount = 0
        lastSecretTapAt = .distantPast
    }

    private func registerSecretVersionTap() {
        guard !hiddenControlsUnlocked else { return }
        let now = Date()
        if now.timeIntervalSince(lastSecretTapAt) > Self.secretTapMaxInterval {
            secretTapCount = 1
        } else {
            secretTapCount += 1
        }
        lastSecretTapAt = now
        if secretTapCount >= Self.secretUnlockTapThreshold {
            secretTapCount = 0
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            withAnimation(.snappy(duration: 0.22)) {
                hiddenControlsUnlocked = true
            }
        }
    }

    @ViewBuilder
    private func aboutSection(preferences: ReaderPreferences, palette p: AppPalette) -> some View {
        Section {
            HStack(spacing: 10) {
                Image("BrandIcon")
                    .resizable()
                    .scaledToFit()
                    .frame(width: 24, height: 24)
                    .clipShape(.rect(cornerRadius: 6))
                    .accessibilityHidden(true)
                Text("溯洄版本")
                Spacer()
                Text(appVersionText)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            .contentShape(.rect)
            .onTapGesture {
                registerSecretVersionTap()
            }
        } header: {
            Text("关于")
        }
        .listRowBackground(p.card)

        if hiddenControlsUnlocked {
            Section("隐藏内容类型") {
                ForEach(ReaderPreferences.timelineViewOptions) { option in
                    Toggle(isOn: Binding(
                        get: { preferences.isTimelineViewHidden(option.id) },
                        set: { preferences.setTimelineViewHidden(option.id, hidden: $0) }
                    )) {
                        Label(option.label, systemImage: option.icon)
                    }
                }
            }
            .listRowBackground(p.card)

            let accounts = state.stealthSelectableXAccounts
            Section {
                if accounts.isEmpty {
                    Text("当前暂无已绑定的 X 账号").foregroundStyle(.secondary)
                }
                ForEach(accounts) { account in
                    Toggle("隐藏 \(account.displayHandle)", isOn: Binding(
                        get: { preferences.isXAccountHidden(account) },
                        set: { preferences.setXAccountHidden(account, hidden: $0) }
                    ))
                }
                if state.hasAnyStealthFilterActive {
                    Button("恢复显示全部已隐藏内容") { preferences.resetAllStealthHiding() }
                }
            } header: {
                Text("隐藏 X 账号")
            } footer: {
                Text("关闭设置页后，此面板会自动重新隐藏。")
            }
            .listRowBackground(p.card)
        }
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

    @ViewBuilder
    private func xAccountSection(palette p: AppPalette) -> some View {
        let accounts = state.visibleXAccounts
        let needsReauth = state.visibleXAccountsNeedingReauth
        let multiple = accounts.count > 1
        let connection = accounts.first?.state ?? .disconnected
        let connectedCount = accounts.count(where: \.connected)
        let badge = multiple
            ? (needsReauth.isEmpty ? "已连接 \(connectedCount)/\(accounts.count)" : "需重新登录")
            : connection.displayLabel
        let color: Color = multiple ? (needsReauth.isEmpty ? .green : .red) : connection.badgeColor
        Section {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text(accounts.isEmpty ? "未登录 X 账号" : accounts.map(\.displayHandle).joined(separator: " · "))
                    if multiple {
                        Text("已绑定 \(accounts.count) 个账号")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if state.isLoadingXStatus && accounts.isEmpty {
                    ProgressView().controlSize(.small)
                } else {
                    Text(badge)
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .foregroundStyle(color)
                        .background(color.opacity(0.14), in: .capsule)
                }
            }
            ForEach(needsReauth) { account in
                Text("\(account.displayHandle) \(account.state.displayLabel)，请重新登录。")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            NavigationLink("管理 X 账号、订阅源与 Lists") {
                XSourcesManagementView()
            }
            Button("添加 X 账号", systemImage: "person.badge.plus") {
                showingXLogin = true
            }
            .disabled(!state.canAddXAccount)
        } header: {
            Text("X（Twitter）只读客户端")
        } footer: {
            Text("支持订阅 Following、For You、Bookmarks、X Lists 与 @博主，阅读推文时可按需展开热门回复。")
        }
        .listRowBackground(p.card)
    }

    @ViewBuilder
    private func vocabAndDictionarySection(preferences: Bindable<ReaderPreferences>, palette p: AppPalette) -> some View {
        let enPack = state.dictionaryPacks.first(where: { $0.lang == "en" })
        let isDownloading = state.dictionaryDownloadingLangs.contains("en")
        let progress = state.dictionaryDownloadProgress["en"] ?? enPack?.downloadProgress ?? 0
        Section {
            Toggle("精读与词句本", isOn: preferences.vocabEnabled)
                .onChange(of: state.preferences.vocabEnabled) { _, enabled in
                    if enabled {
                        Task { await state.reloadVocabState() }
                    }
                }
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("英语离线词库（ECDICT）")
                            .font(.subheadline.weight(.medium))
                        if enPack?.installed == true {
                            let countText = enPack?.entryCount.map { "\($0.formatted()) 词条" } ?? "已就绪"
                            let sizeText = enPack?.fileSizeBytes.map {
                                ByteCountFormatter.string(fromByteCount: $0, countStyle: .file)
                            } ?? ""
                            Text([countText, sizeText].filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else if isDownloading {
                            Text(progress < 0.8 ? "正在下载词库（\(Int((progress * 100).rounded()))%）…" : "正在构建离线 SQLite 索引…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            Text("MIT 开源词库 · 约 18 MB · 支持 0ms 离线查词与词形还原")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    if enPack?.installed == true && !isDownloading {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(.green)
                    }
                }
                if isDownloading {
                    ProgressView(value: min(1.0, max(0.0, progress)))
                        .tint(p.accent)
                    Button("取消下载", role: .cancel) {
                        state.cancelDictionaryDownload(lang: "en")
                    }
                    .font(.caption)
                } else if enPack?.installed == true {
                    HStack(spacing: 12) {
                        Button("更新词库", systemImage: "arrow.clockwise") {
                            state.downloadDictionaryPack(lang: "en")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(!state.isOnline)
                        Button("移除词库", role: .destructive) {
                            confirmingDictionaryRemove = true
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                } else {
                    Button {
                        state.downloadDictionaryPack(lang: "en")
                    } label: {
                        Label("下载英语离线词库", systemImage: "arrow.down.circle")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(!state.isOnline)
                }
                if let dictError = state.dictionaryError ?? enPack?.error, !dictError.isEmpty {
                    Text(dictError)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }
            }
            .padding(.vertical, 4)
        } header: {
            Text("语言学习（精读与词句本）")
        } footer: {
            Text("开启后将在导航栏显示「词句本」与间隔复习卡片，并在阅读器中启用划词秒查、AI 语境解析与跨文生词虚线复现标线。关闭时完全隐藏、零侵入。")
        }
        .listRowBackground(p.card)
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
                            case let .upsertVocab(input):
                                Text("\(input.term) (\(input.lang))").textSelection(.enabled)
                            case let .attachVocabContext(input):
                                Text(input.sentence).textSelection(.enabled)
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
        case .upsertVocab: "保存词条"
        case .updateVocab: "更新词条"
        case .reviewVocab: "提交复习记录"
        case .deleteVocab: "删除词条"
        case .attachVocabContext: "保存原句例句"
        }
    }
}
