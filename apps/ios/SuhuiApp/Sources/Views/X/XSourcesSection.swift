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
    @Environment(AppState.self) private var state
    @State private var showingLogin = false
    @State private var confirmingDisconnect = false
    @State private var handleInput = ""
    @State private var subscribingURL: String?
    @State private var error: String?
    @State private var successBanner: String?

    var body: some View {
        let p = state.preferences.palette
        Form {
            accountSection(palette: p)
            builtInSourcesSection(palette: p)
            userHandleSection(palette: p)
            listsSection(palette: p)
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
        .sheet(isPresented: $showingLogin) {
            XLoginSheet { _ in
                Task { _ = try? await state.loadXLists() }
            }
        }
        .confirmationDialog("断开 X 账号", isPresented: $confirmingDisconnect, titleVisibility: .visible) {
            Button("断开连接", role: .destructive) {
                Task {
                    do {
                        try await state.disconnectXSession()
                        successBanner = "已断开 X 账号登录态。"
                        error = nil
                    } catch {
                        self.error = AppState.message(for: error)
                    }
                }
            }
        } message: {
            Text("断开后服务器将停止拉取新的 X 推文，已归档到本地的推文与词句本记录会保留。")
        }
        .task {
            await state.refreshXStatus(silent: true)
            if state.xAccountStatus?.connected == true && state.xLists.isEmpty {
                _ = try? await state.loadXLists()
            }
        }
    }

    @ViewBuilder
    private func accountSection(palette p: AppPalette) -> some View {
        let status = state.xAccountStatus
        Section {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    if let handle = status?.userHandle, !handle.isEmpty {
                        Text(status?.userName?.subscriptionField ?? "@\(handle)")
                            .font(.headline)
                        Text("@\(handle)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Text(status?.connected == true ? "X 账号已绑定" : "未连接 X 账号")
                            .font(.headline)
                    }
                }
                Spacer()
                if state.isLoadingXStatus {
                    ProgressView()
                } else {
                    let connectionState = status?.state ?? .disconnected
                    Text(connectionState.displayLabel)
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .foregroundStyle(connectionState.badgeColor)
                        .background(connectionState.badgeColor.opacity(0.14), in: .capsule)
                }
            }
            if let lastError = status?.lastError, !lastError.isEmpty {
                Text(lastError)
                    .font(.caption)
                    .foregroundStyle(status?.state.needsReauth == true ? .red : .secondary)
                    .textSelection(.enabled)
            }
            if status?.state.needsReauth == true {
                Text("X 登录态已失效或需验证，请重新登录以恢复刷新。")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            Button(status?.connected == true ? "重新登录 / 更新 Cookie" : "登录 X 账号", systemImage: "person.badge.key") {
                showingLogin = true
            }
            .disabled(!state.canUseServer)
            if status?.connected == true {
                Button("断开 X 账号", role: .destructive) {
                    confirmingDisconnect = true
                }
                .disabled(!state.canUseServer)
            }
        } header: {
            Text("账号状态")
        } footer: {
            Text("只读模式：仅拉取时间线、书签、列表和按需查看热门回复，不执行点赞、转发或发推。")
        }
        .listRowBackground(p.card)
    }

    @ViewBuilder
    private func builtInSourcesSection(palette p: AppPalette) -> some View {
        Section {
            quickSourceRow(
                title: "Following（正在关注）",
                subtitle: "按时间线拉取关注对象的推文",
                icon: "person.2",
                sourceURL: XSourceURL.timelineFollowing,
                defaultTitle: "X · Following"
            )
            quickSourceRow(
                title: "For You（为你推荐）",
                subtitle: "仅手动刷新或进入时拉取，不后台轮询",
                icon: "sparkles",
                sourceURL: XSourceURL.timelineForYou,
                defaultTitle: "X · For You"
            )
            quickSourceRow(
                title: "Bookmarks（书签）",
                subtitle: "自动归档你在 X 收藏的推文以便全文检索",
                icon: "bookmark",
                sourceURL: XSourceURL.bookmarks,
                defaultTitle: "X · Bookmarks"
            )
        } header: {
            Text("一键订阅 X 时间线")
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

    @ViewBuilder
    private func listsSection(palette p: AppPalette) -> some View {
        Section {
            if state.xAccountStatus?.connected != true {
                Text("登录 X 账号后即可读取你创建或关注的 X Lists。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                Button {
                    error = nil
                    Task {
                        do { _ = try await state.loadXLists() }
                        catch { self.error = AppState.message(for: error) }
                    }
                } label: {
                    HStack {
                        Label(state.xLists.isEmpty ? "加载我的 X Lists" : "刷新 X Lists", systemImage: "list.bullet.rectangle")
                        Spacer()
                        if state.isLoadingXLists { ProgressView().controlSize(.small) }
                    }
                }
                .disabled(state.isLoadingXLists || !state.canUseServer)

                ForEach(state.xLists) { list in
                    let subtitleParts = [
                        list.ownerHandle.map { "@\($0)" },
                        list.memberCount > 0 ? "\(list.memberCount) 成员" : nil,
                        list.isPrivate ? "私密" : nil,
                    ].compactMap { $0 }.joined(separator: " · ")

                    quickSourceRow(
                        title: list.name,
                        subtitle: subtitleParts.isEmpty ? list.sourceUrl : subtitleParts,
                        icon: list.isPrivate ? "lock.rectangle.on.rectangle" : "list.bullet",
                        sourceURL: list.sourceUrl,
                        defaultTitle: "X List · \(list.name)"
                    )
                }
            }
        } header: {
            Text("我的 X Lists")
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
        let defaultTitle: String? = switch parsed {
        case let .user(handle): "@\(handle)"
        case let .list(listId): "X List \(listId)"
        case .following: "X · Following"
        case .forYou: "X · For You"
        case .bookmarks: "X · Bookmarks"
        }
        subscribe(sourceURL: parsed.url, title: defaultTitle) {
            handleInput = ""
        }
    }

    @ViewBuilder
    private func quickSourceRow(
        title: String,
        subtitle: String,
        icon: String,
        sourceURL: String,
        defaultTitle: String
    ) -> some View {
        let subscribed = state.isSubscribedToXSource(sourceURL)
        let busy = subscribingURL == sourceURL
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
                    .labelStyle(.titleAndIcon)
            } else {
                Button {
                    subscribe(sourceURL: sourceURL, title: defaultTitle)
                } label: {
                    if busy {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("订阅")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(subscribingURL != nil || !state.canUseServer || state.xAccountStatus?.connected != true)
            }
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
