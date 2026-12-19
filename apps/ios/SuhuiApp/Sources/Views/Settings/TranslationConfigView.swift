import SuhuiCore
import SwiftUI

struct TranslationConfigView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    var isPresentedInSheet: Bool = false

    @State private var editMode: EditMode = .inactive
    @State private var showingAddProfile = false
    @State private var testingLocal = false
    @State private var localNotice: String?
    @State private var localError: String?

    // Server-hosted translation config state
    @State private var serverConfig: TranslationProviderConfigView?
    @State private var serverProvider = "deepl"
    @State private var serverDeeplURL = ""
    @State private var serverDeeplKey = ""
    @State private var serverOpenAIURL = ""
    @State private var serverOpenAIKey = ""
    @State private var serverModel = ""
    @State private var serverApiProtocol = "chat-completions"
    @State private var serverBusy = false
    @State private var serverNotice: String?
    @State private var serverError: String?

    private var executionMode: TranslationExecutionMode {
        state.localTranslationConfig.executionMode
    }

    private var executionModeBinding: Binding<TranslationExecutionMode> {
        Binding(
            get: { state.localTranslationConfig.executionMode },
            set: { newMode in
                var updated = state.localTranslationConfig
                guard updated.executionMode != newMode else { return }
                updated.executionMode = newMode
                do {
                    try state.saveLocalTranslationConfig(updated)
                    editMode = .inactive
                    localError = nil
                    localNotice = nil
                } catch {
                    localError = AppState.message(for: error)
                }
            }
        )
    }

    var body: some View {
        let p = state.preferences.palette
        List {
            Section {
                Picker("翻译方式", selection: executionModeBinding) {
                    Text("本机直连").tag(TranslationExecutionMode.local)
                    Text("服务端").tag(TranslationExecutionMode.server)
                }
                .pickerStyle(.segmented)
            } header: {
                Text("执行方式")
            } footer: {
                Text(
                    executionMode == .local
                        ? "本机直连直接从手机发起流式翻译，不经过溯洄服务器，延迟更低且支持离线缓存文章翻译。"
                        : "服务端模式由溯洄服务器发起翻译，需要服务器开启鉴权。"
                )
            }
            .listRowBackground(p.card)

            if executionMode == .local {
                localSections(palette: p)
            } else {
                serverSections(palette: p)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .environment(\.editMode, $editMode)
        .navigationTitle("翻译服务配置")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if executionMode == .local && state.localTranslationConfig.profiles.count > 1 {
                ToolbarItem(placement: isPresentedInSheet ? .topBarLeading : .topBarTrailing) {
                    Button(editMode == .active ? "完成排序" : "排序") {
                        withAnimation {
                            editMode = editMode == .active ? .inactive : .active
                        }
                    }
                }
            }
            if isPresentedInSheet {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .sheet(isPresented: $showingAddProfile) {
            NavigationStack {
                TranslationProfileEditorView(
                    initialProfile: .defaultOpenAI(),
                    isNew: true,
                    currentIndex: state.localTranslationConfig.profiles.count,
                    totalCount: state.localTranslationConfig.profiles.count + 1,
                    onSave: { newProfile in
                        var updated = state.localTranslationConfig
                        updated.profiles.append(newProfile)
                        try state.saveLocalTranslationConfig(updated)
                        localNotice = "已添加线路「\(newProfile.displayName)」"
                        localError = nil
                    }
                )
            }
        }
        .task(id: executionMode) {
            if executionMode == .server && serverConfig == nil {
                loadServerConfig()
            }
        }
        .onChange(of: state.localTranslationConfig.profiles.count) { _, newCount in
            if newCount <= 1 && editMode == .active {
                editMode = .inactive
            }
        }
    }

    // MARK: - Local Multi-Profile Sections

    @ViewBuilder
    private func localSections(palette p: AppPalette) -> some View {
        let profiles = state.localTranslationConfig.profiles
        let activeOrder = activePriorityMap(profiles)

        Section {
            if profiles.isEmpty {
                Text("尚未配置任何线路。可添加多个模型、API 地址或 Key，主线路异常时自动回退到下一条可用线路。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(profiles) { profile in
                    let index = profiles.firstIndex(where: { $0.id == profile.id }) ?? 0
                    NavigationLink {
                        TranslationProfileEditorView(
                            initialProfile: profile,
                            isNew: false,
                            currentIndex: index,
                            totalCount: profiles.count,
                            onSave: { edited in
                                var updated = state.localTranslationConfig
                                if let idx = updated.profiles.firstIndex(where: { $0.id == edited.id }) {
                                    updated.profiles[idx] = edited
                                }
                                try state.saveLocalTranslationConfig(updated)
                                localNotice = "已保存线路「\(edited.displayName)」"
                                localError = nil
                            },
                            onPromoteToPrimary: {
                                promoteProfile(id: profile.id)
                            },
                            onMoveBy: { delta in
                                moveProfile(id: profile.id, by: delta)
                            },
                            onDelete: {
                                removeProfile(id: profile.id)
                            }
                        )
                    } label: {
                        profileRow(profile, priorityIndex: activeOrder[profile.id], palette: p)
                    }
                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                        if index > 0 {
                            Button {
                                promoteProfile(id: profile.id)
                            } label: {
                                Label("设为主用", systemImage: "arrow.up.to.line")
                            }
                            .tint(p.accent)
                        }
                    }
                    .contextMenu {
                        if index > 0 {
                            Button("设为主用（移至顶部）", systemImage: "arrow.up.to.line") {
                                promoteProfile(id: profile.id)
                            }
                        }
                        Button(profile.enabled ? "停用线路" : "启用线路",
                               systemImage: profile.enabled ? "pause.circle" : "play.circle") {
                            toggleProfileEnabled(id: profile.id)
                        }
                        Button("删除线路", systemImage: "trash", role: .destructive) {
                            removeProfile(id: profile.id)
                        }
                    }
                }
                .onMove(perform: moveProfiles)
                .onDelete(perform: deleteProfiles)
            }

            Button {
                showingAddProfile = true
            } label: {
                Label("添加模型 / API 线路", systemImage: "plus.circle.fill")
            }
        } header: {
            Text("模型与 API 线路（按优先级自动回退）")
        } footer: {
            Text("点右上角「排序」拖拽、右滑备用线路点「设为主用」，或点进线路即可切换主备优先级。主线路超时、限流、鉴权失败或异常时自动回退到下一条可用线路并短时冷却故障线路。所有 API Key 仅加密保存在本机钥匙串中。")
        }
        .listRowBackground(p.card)

        if state.localTranslationConfig.isLocallyConfigured {
            Section {
                Button {
                    testLocalChain()
                } label: {
                    if testingLocal {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("正在测试可用线路…")
                        }
                    } else {
                        Label("测试当前翻译链路", systemImage: "bolt.horizontal.circle")
                    }
                }
                .disabled(testingLocal)
            } footer: {
                Text("按优先级实际发起一次翻译请求，验证主备切换是否正常工作。也可点进单条线路独立测试。")
            }
            .listRowBackground(p.card)
        }

        Section {
            NavigationLink {
                TranslationGlossaryView(mode: .local)
            } label: {
                LabeledContent("术语与纠偏表") {
                    let enabledCount = state.translationGlossaryEntries.count(where: \.enabled)
                    Text("\(enabledCount) 条启用")
                        .foregroundStyle(.secondary)
                }
            }
        } header: {
            Text("术语与语境纠偏")
        } footer: {
            Text("为常见技术词或容易直译跑偏的词配置按语境生效的译法，本机翻译时按需自动匹配。")
        }
        .listRowBackground(p.card)

        if let localNotice {
            Text(localNotice)
                .font(.footnote)
                .textSelection(.enabled)
                .listRowBackground(p.card)
        }
        if let localError {
            Text(localError)
                .font(.footnote)
                .foregroundStyle(.red)
                .textSelection(.enabled)
                .listRowBackground(p.card)
        }
    }

    private func profileRow(_ profile: LocalTranslationProfile, priorityIndex: Int?, palette p: AppPalette) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(profile.displayName)
                    .font(.body.weight(.medium))
                    .foregroundStyle(profile.enabled ? .primary : .secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                statusBadge(profile: profile, priorityIndex: priorityIndex, palette: p)
            }
            HStack(spacing: 6) {
                Text(providerBadgeText(profile))
                Text("·")
                Text(profile.hostSummary)
                    .lineLimit(1)
                if profile.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text("· 缺 Key")
                        .foregroundStyle(.orange)
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private func statusBadge(profile: LocalTranslationProfile, priorityIndex: Int?, palette p: AppPalette) -> some View {
        if !profile.enabled {
            Text("已停用")
                .font(.caption2.weight(.medium))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .foregroundStyle(.secondary)
                .background(.secondary.opacity(0.14), in: .capsule)
        } else if !profile.isValid {
            Text("未完成")
                .font(.caption2.weight(.medium))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .foregroundStyle(.orange)
                .background(Color.orange.opacity(0.15), in: .capsule)
        } else if priorityIndex == 0 {
            Text("主用")
                .font(.caption2.weight(.semibold))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .foregroundStyle(p.accent)
                .background(p.accent.opacity(0.15), in: .capsule)
        } else if let idx = priorityIndex {
            Text("备用 \(idx)")
                .font(.caption2.weight(.medium))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .foregroundStyle(.secondary)
                .background(.secondary.opacity(0.14), in: .capsule)
        }
    }

    private func providerBadgeText(_ profile: LocalTranslationProfile) -> String {
        switch profile.provider {
        case .deepl:
            return "DeepL"
        case .openAICompatible:
            let proto = profile.apiProtocol == .responses ? "Responses" : "Chat"
            let model = profile.model.trimmingCharacters(in: .whitespacesAndNewlines)
            if !profile.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !model.isEmpty {
                return "\(model) (\(proto))"
            }
            return "OpenAI (\(proto))"
        }
    }

    private func activePriorityMap(_ profiles: [LocalTranslationProfile]) -> [String: Int] {
        var map: [String: Int] = [:]
        var rank = 0
        for profile in profiles where profile.isActive {
            map[profile.id] = rank
            rank += 1
        }
        return map
    }

    private func moveProfiles(from source: IndexSet, to destination: Int) {
        var updated = state.localTranslationConfig
        updated.profiles.move(fromOffsets: source, toOffset: destination)
        persistLocal(updated)
    }

    private func deleteProfiles(at offsets: IndexSet) {
        var updated = state.localTranslationConfig
        updated.profiles.remove(atOffsets: offsets)
        persistLocal(updated)
    }

    private func removeProfile(id: String) {
        var updated = state.localTranslationConfig
        updated.profiles.removeAll { $0.id == id }
        persistLocal(updated)
    }

    private func promoteProfile(id: String) {
        var updated = state.localTranslationConfig
        guard let idx = updated.profiles.firstIndex(where: { $0.id == id }), idx > 0 else { return }
        let item = updated.profiles.remove(at: idx)
        updated.profiles.insert(item, at: 0)
        persistLocal(updated)
        localNotice = "已将「\(item.displayName)」设为主用线路"
    }

    private func moveProfile(id: String, by delta: Int) {
        var updated = state.localTranslationConfig
        guard let idx = updated.profiles.firstIndex(where: { $0.id == id }) else { return }
        let target = idx + delta
        guard updated.profiles.indices.contains(target) else { return }
        let item = updated.profiles.remove(at: idx)
        updated.profiles.insert(item, at: target)
        persistLocal(updated)
    }

    private func toggleProfileEnabled(id: String) {
        var updated = state.localTranslationConfig
        guard let idx = updated.profiles.firstIndex(where: { $0.id == id }) else { return }
        updated.profiles[idx].enabled.toggle()
        persistLocal(updated)
    }

    private func persistLocal(_ config: LocalTranslationConfig) {
        do {
            try state.saveLocalTranslationConfig(config)
            localError = nil
        } catch {
            localError = AppState.message(for: error)
        }
    }

    private func testLocalChain() {
        testingLocal = true
        localError = nil
        localNotice = nil
        let config = state.localTranslationConfig
        let client = state.localTranslationClient
        Task {
            defer { testingLocal = false }
            do {
                let result = try await client.testConfig(config)
                localNotice = "连接成功 · 命中「\(result.profileName)」· \(result.elapsedMilliseconds) ms\n\(result.translatedText)"
            } catch {
                localError = AppState.message(for: error)
            }
        }
    }

    // MARK: - Server-Hosted Sections

    @ViewBuilder
    private func serverSections(palette p: AppPalette) -> some View {
        if let serverConfig {
            Section {
                Picker("服务", selection: $serverProvider) {
                    Text("DeepL").tag("deepl")
                    Text("OpenAI-compatible").tag("openai-compatible")
                }
            }
            .listRowBackground(p.card)
            .disabled(serverBusy)

            Section(serverProvider == "deepl" ? "DeepL（服务端）" : "OpenAI-compatible（服务端）") {
                if serverProvider == "deepl" {
                    TextField("Base URL", text: $serverDeeplURL).keyboardType(.URL)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    LabeledContent("API Key", value: serverConfig.deepl.hasApiKey ? "已配置" : "未配置")
                    SecureField("新 API Key（可选）", text: $serverDeeplKey)
                } else {
                    TextField("Base URL", text: $serverOpenAIURL).keyboardType(.URL)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("Model", text: $serverModel)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    Picker("API Protocol", selection: $serverApiProtocol) {
                        Text("Chat Completions").tag("chat-completions")
                        Text("Responses").tag("responses")
                    }
                    LabeledContent("API Key", value: serverConfig.openAICompatible.hasApiKey ? "已配置" : "未配置")
                    SecureField("新 API Key（可选）", text: $serverOpenAIKey)
                }
            }
            .listRowBackground(p.card)
            .disabled(serverBusy)

            Section {
                Button("保存服务端配置") { performServer { try await saveServerConfig() } }
                Button("测试服务端连接") {
                    performServer {
                        let text = try await state.requireClient().testTranslationConfig()
                        serverNotice = "连接成功 · \(text)"
                    }
                }
                .disabled(hasServerEdits(serverConfig))
            } footer: {
                Text("连接测试使用服务端已保存的配置。")
            }
            .listRowBackground(p.card)
            .disabled(serverBusy)
        } else if !serverBusy {
            Section {
                Button("重新加载服务端配置") { loadServerConfig() }
            }
            .listRowBackground(p.card)
        }

        Section {
            NavigationLink {
                TranslationGlossaryView(mode: .server)
            } label: {
                LabeledContent("术语与纠偏表") {
                    Text("服务端管理")
                        .foregroundStyle(.secondary)
                }
            }
        } header: {
            Text("术语与语境纠偏")
        } footer: {
            Text("管理服务端翻译使用的术语与语境纠偏表。")
        }
        .listRowBackground(p.card)

        if serverBusy {
            ProgressView()
                .listRowBackground(p.card)
        }
        if let serverNotice {
            Text(serverNotice).font(.footnote).textSelection(.enabled).listRowBackground(p.card)
        }
        if let serverError {
            Section {
                Text(serverError).font(.footnote).foregroundStyle(.red).textSelection(.enabled)
                Button("切换为本机直连") {
                    executionModeBinding.wrappedValue = .local
                }
            }
            .listRowBackground(p.card)
        }
    }

    private func loadServerConfig() {
        performServer {
            applyServer(try await state.requireClient().getTranslationConfig())
        }
    }

    private func hasServerEdits(_ config: TranslationProviderConfigView) -> Bool {
        serverProvider != config.provider || serverDeeplURL != config.deepl.baseUrl ||
            serverOpenAIURL != config.openAICompatible.baseUrl ||
            serverModel != config.openAICompatible.model ||
            serverApiProtocol != config.openAICompatible.apiProtocol ||
            !serverDeeplKey.isEmpty || !serverOpenAIKey.isEmpty
    }

    private func saveServerConfig() async throws {
        let payload = TranslationProviderConfigInput(
            provider: serverProvider,
            deepl: .init(baseUrl: serverDeeplURL, apiKey: serverDeeplKey.isEmpty ? nil : serverDeeplKey),
            openAICompatible: .init(
                baseUrl: serverOpenAIURL,
                apiKey: serverOpenAIKey.isEmpty ? nil : serverOpenAIKey,
                model: serverModel,
                apiProtocol: serverApiProtocol
            )
        )
        applyServer(try await state.requireClient().setTranslationConfig(payload))
        serverNotice = "已保存"
    }

    private func applyServer(_ config: TranslationProviderConfigView) {
        serverConfig = config
        serverProvider = config.provider
        serverDeeplURL = config.deepl.baseUrl
        serverOpenAIURL = config.openAICompatible.baseUrl
        serverModel = config.openAICompatible.model
        serverApiProtocol = config.openAICompatible.apiProtocol
        serverDeeplKey = ""
        serverOpenAIKey = ""
    }

    private func performServer(_ action: @escaping () async throws -> Void) {
        serverBusy = true
        serverError = nil
        serverNotice = nil
        Task {
            defer { serverBusy = false }
            do { try await action() }
            catch { serverError = AppState.message(for: error) }
        }
    }
}

// MARK: - Single Profile Editor

private struct TranslationProfileEditorView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    let isNew: Bool
    let totalCount: Int
    let onSave: (LocalTranslationProfile) throws -> Void
    var onPromoteToPrimary: (() -> Void)?
    var onMoveBy: ((Int) -> Void)?
    var onDelete: (() -> Void)?

    private let profileID: String
    @State private var currentIndex: Int
    @State private var name: String
    @State private var enabled: Bool
    @State private var provider: LocalTranslationProviderKind
    @State private var baseUrl: String
    @State private var model: String
    @State private var apiProtocol: LocalTranslationAPIProtocol
    @State private var storedKey: String
    @State private var keyInput = ""

    @State private var testing = false
    @State private var notice: String?
    @State private var error: String?

    init(
        initialProfile: LocalTranslationProfile,
        isNew: Bool,
        currentIndex: Int,
        totalCount: Int,
        onSave: @escaping (LocalTranslationProfile) throws -> Void,
        onPromoteToPrimary: (() -> Void)? = nil,
        onMoveBy: ((Int) -> Void)? = nil,
        onDelete: (() -> Void)? = nil
    ) {
        self.isNew = isNew
        self.totalCount = totalCount
        self.onSave = onSave
        self.onPromoteToPrimary = onPromoteToPrimary
        self.onMoveBy = onMoveBy
        self.onDelete = onDelete
        profileID = initialProfile.id
        _currentIndex = State(initialValue: currentIndex)
        _name = State(initialValue: initialProfile.name)
        _enabled = State(initialValue: initialProfile.enabled)
        _provider = State(initialValue: initialProfile.provider)
        _baseUrl = State(initialValue: initialProfile.baseUrl)
        _model = State(initialValue: initialProfile.model)
        _apiProtocol = State(initialValue: initialProfile.apiProtocol)
        _storedKey = State(initialValue: initialProfile.apiKey)
    }

    private var effectiveKey: String {
        let entered = keyInput.trimmingCharacters(in: .whitespacesAndNewlines)
        return entered.isEmpty ? storedKey.trimmingCharacters(in: .whitespacesAndNewlines) : entered
    }

    private var draftProfile: LocalTranslationProfile {
        LocalTranslationProfile(
            id: profileID,
            name: name.trimmingCharacters(in: .whitespacesAndNewlines),
            enabled: enabled,
            provider: provider,
            baseUrl: baseUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            apiKey: effectiveKey,
            model: provider == .deepl ? "" : model.trimmingCharacters(in: .whitespacesAndNewlines),
            apiProtocol: apiProtocol
        )
    }

    var body: some View {
        let p = state.preferences.palette
        Form {
            Section("基本信息") {
                TextField("线路名称（可选，如 Grok 主力）", text: $name)
                Toggle("启用此线路", isOn: $enabled)
                Picker("服务类型", selection: $provider) {
                    Text("OpenAI 兼容").tag(LocalTranslationProviderKind.openAICompatible)
                    Text("DeepL").tag(LocalTranslationProviderKind.deepl)
                }
            }
            .listRowBackground(p.card)
            .onChange(of: provider) { oldValue, newValue in
                guard oldValue != newValue else { return }
                let trimmedBase = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                if newValue == .deepl {
                    if trimmedBase.isEmpty || trimmedBase == LocalTranslationProfile.defaultOpenAIBaseURL {
                        baseUrl = LocalTranslationProfile.defaultDeepLBaseURL
                    }
                } else {
                    if trimmedBase.isEmpty || trimmedBase == LocalTranslationProfile.defaultDeepLBaseURL {
                        baseUrl = LocalTranslationProfile.defaultOpenAIBaseURL
                    }
                    if model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        model = LocalTranslationProfile.defaultOpenAIModel
                    }
                }
            }

            if !isNew && totalCount > 1 {
                Section("主备优先级") {
                    LabeledContent("当前顺位", value: currentIndex == 0 ? "第 1 位（主用）" : "第 \(currentIndex + 1) / \(totalCount) 位")
                    if currentIndex > 0, let onPromoteToPrimary {
                        Button {
                            do {
                                let draft = draftProfile
                                try onSave(draft)
                                storedKey = draft.apiKey
                                keyInput = ""
                                onPromoteToPrimary()
                                currentIndex = 0
                                notice = "已设为优先主用线路"
                            } catch {
                                self.error = AppState.message(for: error)
                            }
                        } label: {
                            Label("设为主用（移至首位）", systemImage: "arrow.up.to.line")
                        }
                    }
                    if currentIndex > 0, let onMoveBy {
                        Button {
                            do {
                                let draft = draftProfile
                                try onSave(draft)
                                storedKey = draft.apiKey
                                keyInput = ""
                                onMoveBy(-1)
                                currentIndex -= 1
                            } catch {
                                self.error = AppState.message(for: error)
                            }
                        } label: {
                            Label("上移一位", systemImage: "arrow.up")
                        }
                    }
                    if currentIndex + 1 < totalCount, let onMoveBy {
                        Button {
                            do {
                                let draft = draftProfile
                                try onSave(draft)
                                storedKey = draft.apiKey
                                keyInput = ""
                                onMoveBy(1)
                                currentIndex += 1
                            } catch {
                                self.error = AppState.message(for: error)
                            }
                        } label: {
                            Label("下移一位", systemImage: "arrow.down")
                        }
                    }
                }
                .listRowBackground(p.card)
            }

            Section {
                TextField(
                    provider == .deepl ? "https://api-free.deepl.com" : "https://api.openai.com/v1",
                    text: $baseUrl
                )
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()

                if provider == .openAICompatible {
                    TextField("Model（如 grok-chat-fast / gpt-4.1-mini）", text: $model)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Picker("API 协议", selection: $apiProtocol) {
                        Text("Chat Completions").tag(LocalTranslationAPIProtocol.chatCompletions)
                        Text("Responses").tag(LocalTranslationAPIProtocol.responses)
                    }
                }

                LabeledContent("API Key", value: effectiveKey.isEmpty ? "未配置" : "已配置")
                SecureField(storedKey.isEmpty ? "输入 API Key" : "更新 API Key（留空保留原值）", text: $keyInput)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()

                if !storedKey.isEmpty {
                    Button("清除已保存的 Key", role: .destructive) {
                        storedKey = ""
                        keyInput = ""
                    }
                }
            } header: {
                Text(provider == .deepl ? "DeepL 参数" : "OpenAI 兼容参数")
            } footer: {
                if provider == .openAICompatible {
                    Text("Base URL 建议填写带 /v1 的地址（如 https://host/v1）；若只填根域名，客户端也会在检测到网页或 404 时自动补全 /v1。")
                }
            }
            .listRowBackground(p.card)

            Section {
                Button {
                    testCurrentProfile()
                } label: {
                    if testing {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("正在测试此线路…")
                        }
                    } else {
                        Label("测试此线路", systemImage: "checkmark.shield")
                    }
                }
                .disabled(testing || !draftProfile.isValid)

                Button("保存线路") {
                    saveProfile()
                }
                .disabled(testing)
            } footer: {
                Text("单条线路测试只请求当前填写的地址与 Key，不会自动回退到其他线路。")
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

            if !isNew, let onDelete {
                Section {
                    Button("删除此线路", role: .destructive) {
                        onDelete()
                        dismiss()
                    }
                }
                .listRowBackground(p.card)
            }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle(isNew ? "添加翻译线路" : "编辑翻译线路")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if isNew {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") { saveProfile() }
                    .disabled(testing)
            }
        }
    }

    private func testCurrentProfile() {
        let draft = draftProfile
        testing = true
        notice = nil
        error = nil
        let client = state.localTranslationClient
        Task {
            defer { testing = false }
            do {
                let result = try await client.testProfile(draft)
                notice = "连接成功（\(result.elapsedMilliseconds) ms）· \(result.translatedText)"
            } catch {
                self.error = AppState.message(for: error)
            }
        }
    }

    private func saveProfile() {
        let draft = draftProfile
        do {
            try onSave(draft)
            dismiss()
        } catch {
            self.error = AppState.message(for: error)
        }
    }
}
