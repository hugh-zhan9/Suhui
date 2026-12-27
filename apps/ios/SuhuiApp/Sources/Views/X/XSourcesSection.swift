import SuhuiCore
import SwiftUI

extension XAccountConnectionState {
    var displayLabel: String {
        switch self {
        case .connected: "已连接"
        case .disconnected: "未登录"
        case .expired: "登录态已失效"
        case .verificationRequired: "需要人机验证"
        case .rateLimited: "请求限流中"
        }
    }

    var badgeColor: Color {
        switch self {
        case .connected: .green
        case .disconnected: .secondary
        case .expired, .verificationRequired: .red
        case .rateLimited: .orange
        }
    }

    var needsReauth: Bool {
        self == .expired || self == .verificationRequired
    }
}

/// Full X account + quick-subscribe management screen (pushed from Settings).
@MainActor
struct XSourcesManagementView: View {
    private enum LoginPresentation: Identifiable {
        case addAccount
        case reauthenticate(XAccountItem)

        var id: String {
            switch self {
            case .addAccount: "__add__"
            case let .reauthenticate(account): "reauth:\(account.accountId)"
            }
        }

        var targetAccountId: String? {
            if case let .reauthenticate(account) = self { return account.accountId }
            return nil
        }

        var targetAccountHandle: String? {
            if case let .reauthenticate(account) = self { return account.userHandle }
            return nil
        }
    }

    @Environment(AppState.self) private var state
    @State private var loginPresentation: LoginPresentation?
    @State private var removalAccount: XAccountItem?
    @State private var confirmingRemoval = false
    @State private var updatingAccount = false
    @State private var selectedAccountId: String?
    @State private var handleInput = ""
    @State private var subscribingURL: String?
    @State private var error: String?
    @State private var successBanner: String?

    private var selectedAccount: XAccountItem? {
        state.xAccounts.first { $0.accountId == selectedAccountId }
    }

    var body: some View {
        let p = state.preferences.palette
        Form {
            accountSection(palette: p)
            builtInSourcesSection(palette: p)
            userHandleSection(palette: p)
            Section("我的 X Lists") {
                if let account = selectedAccount, account.connected {
                    XListRows(account: account, subscribingURL: subscribingURL, error: $error) { url, title in
                        subscribe(sourceURL: url, title: title)
                    }
                    .task(id: account.accountId) {
                        guard state.canUseServer, state.xListsByAccount[account.accountId] == nil else { return }
                        do { try await state.loadXLists(accountId: account.accountId) }
                        catch { if !Task.isCancelled { self.error = AppState.message(for: error) } }
                    }
                } else {
                    Text("登录所选 X 账号后即可读取该账号创建或关注的 Lists。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            .listRowBackground(p.card)
            if let successBanner {
                Section {
                    Label(successBanner, systemImage: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                        .font(.footnote)
                }
                .listRowBackground(p.card)
            }
            if let error {
                Section {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }
                .listRowBackground(p.card)
            }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .navigationTitle("X（Twitter）阅读源")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $loginPresentation) { item in
            XLoginSheet(targetAccountId: item.targetAccountId, targetAccountHandle: item.targetAccountHandle) { status in
                selectedAccountId = status.accountId ?? state.primaryXAccountId
            }
        }
        .confirmationDialog("移除 X 账号", isPresented: $confirmingRemoval, titleVisibility: .visible,
                            presenting: removalAccount) { account in
            Button("移除此账号", role: .destructive) {
                Task {
                    updatingAccount = true
                    defer { updatingAccount = false }
                    do {
                        try await state.removeXAccount(accountId: account.accountId)
                        successBanner = "已移除 \(account.displayHandle)。"
                        error = nil
                    } catch {
                        self.error = AppState.message(for: error)
                    }
                }
            }
        } message: { account in
            Text("移除 \(account.displayHandle) 后将停止拉取该账号的新内容。本地已归档的推文、书签和笔记会保留。")
        }
        .task { await state.refreshXStatus() }
        .onChange(of: state.xAccounts, initial: true) { _, accounts in
            if !accounts.contains(where: { $0.accountId == selectedAccountId }) {
                selectedAccountId = state.primaryXAccountId ?? accounts.first?.accountId
            }
        }
    }

    private func accountSection(palette p: AppPalette) -> some View {
        Section {
            ForEach(state.xAccounts) { account in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(account.displayHandle).font(.headline)
                        if account.isPrimary {
                            Text("主账号")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 7).padding(.vertical, 3)
                                .foregroundStyle(p.accent)
                                .background(p.accent.opacity(0.12), in: .capsule)
                        }
                        Spacer()
                        Text(account.state.displayLabel)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 8).padding(.vertical, 4)
                            .foregroundStyle(account.state.badgeColor)
                            .background(account.state.badgeColor.opacity(0.14), in: .capsule)
                        accountMenu(account)
                    }
                    if let name = account.userName?.subscriptionField, name != account.displayHandle {
                        Text(name).font(.caption).foregroundStyle(.secondary)
                    }
                    if let lastError = account.lastError?.subscriptionField {
                        Text(lastError).font(.caption).foregroundStyle(.red).textSelection(.enabled)
                    }
                }
            }
            Button("添加 X 账号", systemImage: "person.badge.plus") {
                loginPresentation = .addAccount
            }
            .disabled(!state.canAddXAccount || updatingAccount)
            if state.usesLegacyXSession && !state.xAccounts.isEmpty {
                Text("当前服务器仅支持一个 X 账号，更新服务器后可添加更多账号。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        } header: {
            HStack {
                Text("已绑定 X 账号")
                if state.isLoadingXStatus || updatingAccount { ProgressView().controlSize(.small) }
            }
        } footer: {
            Text("只读模式。未指定账号的旧订阅使用主账号。")
        }
        .listRowBackground(p.card)
    }

    private func accountMenu(_ account: XAccountItem) -> some View {
        Menu {
            if !account.isPrimary {
                Button("设为主账号", systemImage: "star") {
                    Task {
                        updatingAccount = true
                        defer { updatingAccount = false }
                        do {
                            try await state.setPrimaryXAccount(accountId: account.accountId)
                            selectedAccountId = account.accountId
                            error = nil
                            successBanner = "\(account.displayHandle) 已设为主账号。"
                        } catch {
                            self.error = AppState.message(for: error)
                        }
                    }
                }
            }
            Button("重新登录 / 更新 Cookie", systemImage: "person.badge.key") {
                loginPresentation = .reauthenticate(account)
            }
            Button("移除此账号", systemImage: "trash", role: .destructive) {
                removalAccount = account
                confirmingRemoval = true
            }
        } label: {
            Image(systemName: "ellipsis.circle").frame(width: 32, height: 36)
        }
        .accessibilityLabel("管理 \(account.displayHandle)")
        .disabled(!state.canUseServer || updatingAccount)
    }

    private func builtInSourcesSection(palette p: AppPalette) -> some View {
        Section("一键订阅 X 时间线") {
            if state.xAccounts.count > 1, selectedAccount != nil {
                Picker("订阅所属账号", selection: $selectedAccountId) {
                    ForEach(state.xAccounts) { account in
                        Text(account.displayHandle).tag(Optional(account.accountId))
                    }
                }
            }
            if let account = selectedAccount {
                if !account.connected {
                    Text("请重新登录 \(account.displayHandle) 后再订阅。")
                        .font(.footnote).foregroundStyle(.red)
                }
                XTimelineRows(account: account, subscribingURL: subscribingURL) { url, title in
                    subscribe(sourceURL: url, title: title)
                }
            } else {
                Text("请先添加 X 账号。").foregroundStyle(.secondary)
            }
        }
        .listRowBackground(p.card)
    }

    @ViewBuilder
    private func userHandleSection(palette p: AppPalette) -> some View {
        Section {
            HStack(spacing: 8) {
                TextField("@handle 或 https://x.com/...", text: $handleInput)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onSubmit { subscribeHandle() }
                Button("订阅") { subscribeHandle() }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(subscribingURL != nil || parsedHandleSource == nil || !state.canUseServer)
            }
            if let parsed = parsedHandleSource {
                Text("识别为：\(parsed.url)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        } header: {
            Text("订阅指定 @博主 或链接")
        }
        .listRowBackground(p.card)
    }

    private var parsedHandleSource: ParsedXSource? {
        Self.normalizeXUserInput(handleInput)
    }

    static func normalizeXUserInput(_ raw: String) -> ParsedXSource? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let direct = XSourceURL.normalizeInput(trimmed) { return direct }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("x.com/") || lower.hasPrefix("www.x.com/")
            || lower.hasPrefix("twitter.com/") || lower.hasPrefix("www.twitter.com/") {
            return XSourceURL.normalizeInput("https://" + trimmed)
        }
        return nil
    }

    private func subscribeHandle() {
        guard let parsed = parsedHandleSource else { return }
        let account = state.xAccounts.first { $0.accountId == parsed.accountId }
        subscribe(sourceURL: parsed.url, title: parsed.subscriptionTitle(handle: account?.userHandle)) {
            handleInput = ""
        }
    }

    private func subscribe(sourceURL: String, title: String?, onSuccess: (() -> Void)? = nil) {
        guard subscribingURL == nil else { return }
        subscribingURL = sourceURL
        error = nil
        successBanner = nil
        Task {
            defer { subscribingURL = nil }
            do {
                try await state.quickSubscribeX(sourceURL: sourceURL, title: title)
                successBanner = "已订阅 \(title ?? sourceURL)，归入「社交」视图。"
                onSuccess?()
            } catch {
                self.error = AppState.message(for: error)
            }
        }
    }
}

extension ParsedXSource {
    func subscriptionTitle(handle: String?, listName: String? = nil) -> String {
        let title: String
        switch self {
        case .following: title = "X · Following"
        case .forYou: title = "X · For You"
        case .bookmarks: title = "X · Bookmarks"
        case let .list(id, _): title = listName.map { "X List · \($0)" } ?? "X List \(id)"
        case let .user(author): return "@\(author)"
        }
        guard let handle = handle?.subscriptionField else { return title }
        return "\(title) (@\(handle))"
    }
}

struct XTimelineRows: View {
    @Environment(AppState.self) private var state
    let account: XAccountItem
    let subscribingURL: String?
    let subscribe: (String, String) -> Void

    var body: some View {
        let id = state.usesLegacyXSession ? nil : account.accountId
        row(.following(accountId: id), "Following（正在关注）", "按时间线拉取关注对象的推文", "person.2")
        row(.forYou(accountId: id), "For You（为你推荐）", "仅手动刷新或进入时拉取，不后台轮询", "sparkles")
        row(.bookmarks(accountId: id), "Bookmarks（书签）", "自动归档你在 X 收藏的推文以便全文检索", "bookmark")
    }

    private func row(_ source: ParsedXSource, _ title: String, _ subtitle: String, _ icon: String) -> some View {
        XQuickSourceRow(
            account: account, sourceURL: source.url, defaultTitle: source.subscriptionTitle(handle: account.userHandle),
            title: title, subtitle: subtitle, icon: icon, subscribingURL: subscribingURL, subscribe: subscribe
        )
    }
}

struct XListRows: View {
    @Environment(AppState.self) private var state
    let account: XAccountItem
    let subscribingURL: String?
    @Binding var error: String?
    let subscribe: (String, String) -> Void

    var body: some View {
        let lists = state.xListsByAccount[account.accountId] ?? []
        let loading = state.loadingXListAccounts.contains(account.accountId)
        Button {
            error = nil
            Task {
                do { try await state.loadXLists(accountId: account.accountId) }
                catch { self.error = AppState.message(for: error) }
            }
        } label: {
            HStack {
                Label(lists.isEmpty ? "加载我的 X Lists" : "刷新 X Lists", systemImage: "list.bullet.rectangle")
                Spacer()
                if loading { ProgressView().controlSize(.small) }
            }
        }
        .disabled(loading || !state.canUseServer)
        ForEach(lists) { list in
            let details = [
                list.ownerHandle.map { "@\($0)" },
                list.memberCount > 0 ? "\(list.memberCount) 成员" : nil,
                list.isPrivate ? "私密" : nil,
            ].compactMap { $0 }.joined(separator: " · ")
            let title = ParsedXSource.list(listId: list.id).subscriptionTitle(handle: account.userHandle, listName: list.name)
            XQuickSourceRow(
                account: account, sourceURL: list.sourceUrl, defaultTitle: title, title: list.name,
                subtitle: details.isEmpty ? list.sourceUrl : details,
                icon: list.isPrivate ? "lock.rectangle.on.rectangle" : "list.bullet",
                subscribingURL: subscribingURL, subscribe: subscribe
            )
        }
    }
}

private struct XQuickSourceRow: View {
    @Environment(AppState.self) private var state
    let account: XAccountItem
    let sourceURL: String
    let defaultTitle: String
    let title: String
    let subtitle: String
    let icon: String
    let subscribingURL: String?
    let subscribe: (String, String) -> Void

    var body: some View {
        let subscribed = state.isSubscribedToXSource(
            sourceURL, isPrimaryAccount: account.isPrimary, unscopedFallbackURL: XSourceURL.parse(sourceURL)?.unscopedURL
        )
        HStack(spacing: 10) {
            Image(systemName: icon)
                .foregroundStyle(state.preferences.palette.accent)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.medium))
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if subscribed {
                Label("已订阅", systemImage: "checkmark.circle.fill")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.green)
            } else {
                Button {
                    subscribe(sourceURL, defaultTitle)
                } label: {
                    if subscribingURL == sourceURL {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("订阅")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(subscribingURL != nil || !state.canUseServer || !account.connected)
            }
        }
    }
}
