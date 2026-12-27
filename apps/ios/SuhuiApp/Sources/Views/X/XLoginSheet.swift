import SuhuiCore
import SwiftUI
import WebKit

private func xUserID(fromTwid value: String) -> String? {
    let decoded = value.removingPercentEncoding ?? value
    let cookie = decoded.trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
    guard let range = cookie.range(of: "u=") else { return nil }
    let digits = cookie[range.upperBound...].prefix { $0.asciiValue.map { (48...57).contains($0) } == true }
    guard !digits.isEmpty else { return nil }
    return String(digits)
}

@MainActor
struct XLoginSheet: View {
    enum Mode: String, CaseIterable, Identifiable {
        case web = "网页登录"
        case manual = "手动 Cookie"
        var id: Self { self }
    }

    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss

    @State private var mode: Mode = .web
    @State private var webViewID = UUID()
    @State private var checkTrigger = UUID()
    @State private var isWebLoading = true
    @State private var currentURLString = "https://x.com/i/flow/login"
    @State private var submitting = false
    @State private var error: String?

    @State private var rawCookieHeader = ""
    @State private var authToken = ""
    @State private var ct0 = ""
    @State private var userId: String?

    var targetAccountId: String? = nil
    var targetAccountHandle: String? = nil
    var onConnected: ((XAccountStatus) -> Void)?

    private var title: String {
        if let handle = targetAccountHandle?.subscriptionField { return "重新登录 @\(handle)" }
        if targetAccountId != nil { return "重新登录 X 账号" }
        return state.xAccounts.isEmpty ? "登录 X 账号" : "添加 X 账号"
    }

    var body: some View {
        let p = state.preferences.palette
        NavigationStack {
            VStack(spacing: 0) {
                Picker("登录方式", selection: $mode) {
                    ForEach(Mode.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)
                .padding(.vertical, 8)
                .background(p.canvas)

                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "lock.shield")
                        .foregroundStyle(p.accent)
                    Text("只读模式：请在下方 X 官方页面自行完成登录与验证。溯洄读取 auth_token 与 ct0 用于低频拉取时间线，并通过 twid 识别账号，绝不代发推文、点赞或回复。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(p.card)

                if let error {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .textSelection(.enabled)
                        Spacer(minLength: 4)
                        Button("关闭", systemImage: "xmark") { self.error = nil }
                            .labelStyle(.iconOnly)
                            .font(.caption)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(Color.red.opacity(0.08))
                }

                Divider()

                switch mode {
                case .web:
                    ZStack {
                        XLoginWebView(
                            checkTrigger: checkTrigger,
                            onLoadingChange: { isWebLoading = $0 },
                            onURLChange: { currentURLString = $0 },
                            onCookiesDetected: { token, csrf, userId in
                                submitCredentials(authToken: token, ct0: csrf, userId: userId)
                            },
                            onManualCheckMissing: {
                                error = "暂未检测到完整登录 Cookie，请先在页面中完成登录与验证，进入首页后再点击「完成检测」。"
                            }
                        )
                        .id(webViewID)

                        if submitting {
                            ProgressView("正在同步 X 登录态至服务器…")
                                .padding(18)
                                .background(.regularMaterial, in: .rect(cornerRadius: 14))
                        }
                    }
                case .manual:
                    manualForm(palette: p)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                        .disabled(submitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if mode == .web {
                        Button("完成检测") {
                            error = nil
                            checkTrigger = UUID()
                        }
                        .disabled(submitting)
                    } else {
                        Button("保存") {
                            submitCredentials(authToken: authToken, ct0: ct0, userId: userId)
                        }
                        .disabled(submitting || authToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                  || ct0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                if mode == .web {
                    ToolbarItem(placement: .bottomBar) {
                        HStack {
                            if isWebLoading {
                                ProgressView().controlSize(.small)
                            }
                            Text(currentURLString)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            Button("重置页面", systemImage: "arrow.clockwise") {
                                error = nil
                                webViewID = UUID()
                            }
                            .font(.caption)
                            .disabled(submitting)
                        }
                    }
                }
            }
        }
        .interactiveDismissDisabled(submitting)
    }

    private func manualForm(palette p: AppPalette) -> some View {
        Form {
            Section {
                TextField("粘贴 Cookie 字符串（自动解析 auth_token 与 ct0）", text: $rawCookieHeader, axis: .vertical)
                    .lineLimit(2...4)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onChange(of: rawCookieHeader) { _, newValue in
                        parseCookieHeader(newValue)
                    }
            } header: {
                Text("快捷粘贴")
            } footer: {
                Text("可从浏览器开发者工具复制 x.com 请求头中的 Cookie 字段粘贴到上方，系统会自动提取 auth_token、ct0 和可选的 twid 账号标识。")
            }
            .listRowBackground(p.card)

            Section("手动填写凭据") {
                SecureField("auth_token", text: $authToken)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("ct0", text: $ct0)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }
            .listRowBackground(p.card)

            if submitting {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("正在验证并保存 X 登录态…")
                    }
                }
                .listRowBackground(p.card)
            }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
    }

    private func parseCookieHeader(_ raw: String) {
        authToken = ""
        ct0 = ""
        userId = nil
        let pairs = raw.split(separator: ";")
        for pair in pairs {
            let parts = pair.split(separator: "=", maxSplits: 1).map {
                $0.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            guard parts.count == 2 else { continue }
            let key = parts[0].lowercased()
            let value = parts[1].trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
            if key == "auth_token", !value.isEmpty {
                authToken = value
            } else if key == "ct0", !value.isEmpty {
                ct0 = value
            } else if key == "twid" {
                userId = xUserID(fromTwid: value)
            }
        }
    }

    private func submitCredentials(authToken rawToken: String, ct0 rawCt0: String, userId: String?) {
        guard !submitting else { return }
        let cleanToken = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanCt0 = rawCt0.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanToken.isEmpty, !cleanCt0.isEmpty else {
            error = "请填写完整的 auth_token 和 ct0。"
            return
        }
        submitting = true
        error = nil
        Task {
            defer { submitting = false }
            do {
                let status = try await state.connectXSession(
                    authToken: cleanToken, ct0: cleanCt0, accountId: targetAccountId, userId: userId
                )
                onConnected?(status)
                dismiss()
            } catch {
                self.error = AppState.message(for: error)
            }
        }
    }
}

private struct XLoginWebView: UIViewRepresentable {
    static let loginURL = URL(string: "https://x.com/i/flow/login")!

    let checkTrigger: UUID
    let onLoadingChange: (Bool) -> Void
    let onURLChange: (String) -> Void
    let onCookiesDetected: (String, String, String?) -> Void
    let onManualCheckMissing: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        config.websiteDataStore.httpCookieStore.add(context.coordinator)
        webView.load(URLRequest(url: Self.loginURL))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let previousTrigger = context.coordinator.lastCheckTrigger
        context.coordinator.parent = self
        if previousTrigger != checkTrigger {
            context.coordinator.lastCheckTrigger = checkTrigger
            context.coordinator.inspectCookies(in: webView, explicitUserCheck: true)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        let store = webView.configuration.websiteDataStore
        store.httpCookieStore.remove(coordinator)
        store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {}
        webView.stopLoading()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKHTTPCookieStoreObserver {
        var parent: XLoginWebView
        var lastCheckTrigger: UUID
        private weak var webView: WKWebView?
        private var didDeliverCookies = false

        init(parent: XLoginWebView) {
            self.parent = parent
            self.lastCheckTrigger = parent.checkTrigger
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            self.webView = webView
            parent.onLoadingChange(true)
            if let url = webView.url?.absoluteString {
                parent.onURLChange(url)
            }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            self.webView = webView
            if let url = webView.url?.absoluteString {
                parent.onURLChange(url)
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            self.webView = webView
            parent.onLoadingChange(false)
            if let url = webView.url?.absoluteString {
                parent.onURLChange(url)
            }
            inspectCookies(in: webView, explicitUserCheck: false)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            parent.onLoadingChange(false)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            parent.onLoadingChange(false)
        }

        func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
            guard let webView else { return }
            inspectCookies(in: webView, explicitUserCheck: false)
        }

        func inspectCookies(in webView: WKWebView, explicitUserCheck: Bool) {
            guard !didDeliverCookies else { return }
            let currentURL = webView.url
            let cookieStore = webView.configuration.websiteDataStore.httpCookieStore
            cookieStore.getAllCookies { [weak self] cookies in
                let extracted = Self.extractXCookies(from: cookies)
                Task { @MainActor in
                    guard let self, !self.didDeliverCookies else { return }
                    guard let (token, ct0, userId) = extracted else {
                        if explicitUserCheck {
                            self.parent.onManualCheckMissing()
                        }
                        return
                    }
                    // Auto-capture only after leaving the login flow (or whenever user taps "完成检测").
                    if explicitUserCheck || Self.hasCompletedLoginFlow(url: currentURL) {
                        self.didDeliverCookies = true
                        self.parent.onCookiesDetected(token, ct0, userId)
                    }
                }
            }
        }

        private nonisolated static func extractXCookies(from cookies: [HTTPCookie]) -> (String, String, String?)? {
            var authToken: String?
            var ct0: String?
            var userId: String?
            for cookie in cookies {
                let domain = cookie.domain.lowercased()
                let isXDomain = domain == "x.com" || domain.hasSuffix(".x.com")
                    || domain == "twitter.com" || domain.hasSuffix(".twitter.com")
                guard isXDomain else { continue }
                let value = cookie.value.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !value.isEmpty else { continue }
                if cookie.name == "auth_token" {
                    authToken = value
                } else if cookie.name == "ct0" {
                    ct0 = value
                } else if cookie.name == "twid" {
                    userId = xUserID(fromTwid: value)
                }
            }
            guard let authToken, let ct0 else { return nil }
            return (authToken, ct0, userId)
        }

        private nonisolated static func hasCompletedLoginFlow(url: URL?) -> Bool {
            guard let url, let host = url.host?.lowercased() else { return false }
            let isXHost = host == "x.com" || host.hasSuffix(".x.com")
                || host == "twitter.com" || host.hasSuffix(".twitter.com")
            guard isXHost else { return false }
            let path = url.path.lowercased()
            if path.contains("/i/flow/login") || path.contains("/login") || path.contains("/account/access") {
                return false
            }
            return true
        }
    }
}
