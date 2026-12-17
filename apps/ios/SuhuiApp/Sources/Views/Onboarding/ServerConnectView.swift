import SuhuiCore
import SwiftUI

struct ServerConnectView: View {
    @Environment(AppState.self) private var state
    @State private var address = ""
    @State private var server: URL?
    @State private var auth: AuthStatus?
    @State private var secret = ""
    @State private var useToken = false
    @State private var busy = false
    @State private var error: String?
    @State private var showsScanner = false
    @State private var scannedPairing: PairingPayload?
    @State private var showsSwitchConfirmation = false
    @State private var connectionToConfirm: (() async throws -> Void)?
    @State private var discoveredServers: [DiscoveredServer] = []
    @State private var isBrowsing = true

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                VStack(spacing: 10) {
                    Image("BrandIcon")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 76, height: 76)
                        .shadow(color: .black.opacity(0.12), radius: 8, y: 4)
                        .accessibilityHidden(true)
                    Text("溯洄").font(.largeTitle.weight(.semibold))
                    Text("跨设备自托管阅读").foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)

                Button {
                    showsScanner = true
                } label: {
                    Label("扫码一键连接", systemImage: "qrcode.viewfinder")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)

                nearbyServers

                VStack(alignment: .leading, spacing: 8) {
                    Text("手动输入服务器地址").font(.subheadline.weight(.semibold))
                    TextField("https://reader.example.com", text: Binding(get: { address }, set: {
                        address = $0
                        auth = nil
                        server = nil
                        secret = ""
                        error = nil
                    }))
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .textFieldStyle(.roundedBorder)
                        .onSubmit { Task { await probe() } }
                    Text("支持局域网、Tailscale 或公网 HTTPS 地址")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Button { Task { await probe() } } label: {
                    Text("检测服务器").frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(busy || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                if let auth, let server {
                    Label("服务器可用", systemImage: "checkmark.circle.fill")
                        .font(.subheadline).foregroundStyle(.green)
                    if auth.required {
                        SecureField(useToken ? "API Token" : "主密码", text: $secret)
                            .textFieldStyle(.roundedBorder)
                            .textContentType(.password)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        if auth.passwordLogin {
                            Button(useToken ? "使用主密码" : "使用 API Token") {
                                secret = ""
                                useToken.toggle()
                            }
                            .font(.subheadline)
                        }
                    }
                    if let lastURL = state.lastServerURL, lastURL != server {
                        Text("若属于不同服务器，切换会清除旧服务器的离线缓存和待同步操作。")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    Button {
                        Task {
                            busy = true
                            error = nil
                            defer { busy = false }
                            do {
                                if !auth.required { try await state.connectWithoutAuth(url: server) }
                                else if useToken { try await state.connectWithToken(url: server, token: secret) }
                                else {
                                    try await state.connectWithPassword(url: server, password: secret,
                                                                        deviceName: UIDevice.current.name)
                                }
                            } catch { self.error = AppState.message(for: error) }
                        }
                    } label: {
                        Text(auth.required ? "登录" : "连接").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(busy || (auth.required && secret.isEmpty))
                }
                if busy { ProgressView().frame(maxWidth: .infinity) }
                if let message = error ?? state.errorBanner {
                    Text(message).font(.footnote).foregroundStyle(.red).textSelection(.enabled)
                }
            }
            .disabled(busy)
            .padding(28)
            .background(state.preferences.palette.card, in: .rect(cornerRadius: 28))
            .frame(maxWidth: 480)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
        .background(state.preferences.palette.canvas.ignoresSafeArea())
        .scrollDismissesKeyboard(.interactively)
        .onAppear { address = state.lastServerURL?.absoluteString ?? "" }
        .fullScreenCover(isPresented: $showsScanner, onDismiss: {
            if let payload = scannedPairing {
                scannedPairing = nil
                pair(payload)
            } else {
                processPendingPairing()
            }
        }) {
            QRScannerView { scannedPairing = $0 }
        }
        .alert("切换服务器？", isPresented: $showsSwitchConfirmation, presenting: connectionToConfirm) { action in
            Button("取消", role: .cancel) { connectionToConfirm = nil }
            Button("切换") {
                connectionToConfirm = nil
                connect(action)
            }
        } message: { _ in
            Text("若属于不同服务器，切换会清除旧服务器的离线缓存和待同步操作。")
        }
        .task {
            isBrowsing = true
            for await servers in LocalServerBrowser().discover() {
                discoveredServers = servers
            }
            isBrowsing = false
        }
        .onChange(of: state.pendingPairingURL, initial: true) { processPendingPairing() }
        .onChange(of: busy) { processPendingPairing() }
        .onChange(of: showsSwitchConfirmation) { processPendingPairing() }
    }

    private var nearbyServers: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("附近的服务器（局域网）").font(.subheadline.weight(.semibold))
            if discoveredServers.isEmpty {
                HStack {
                    if isBrowsing { ProgressView().controlSize(.small) }
                    Text(isBrowsing ? "正在搜索局域网内的溯洄服务…" : "未找到附近的服务器。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            ForEach(discoveredServers) { server in
                Button {
                    Task { await probe(discoveredURL: server.url) }
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(server.name).font(.subheadline.weight(.medium))
                            Text(server.url.absoluteString)
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        Spacer()
                        switch server.authRequired {
                        case true?:
                            Image(systemName: "lock.fill").accessibilityLabel("需要登录")
                        case false?:
                            Image(systemName: "lock.open").accessibilityLabel("无需登录")
                        case nil:
                            Image(systemName: "questionmark.circle").accessibilityLabel("登录要求未知")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(state.preferences.palette.accent.opacity(0.08), in: .rect(cornerRadius: 12))
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func processPendingPairing() {
        guard !busy, !showsSwitchConfirmation, state.credentials == nil, let url = state.pendingPairingURL,
              let payload = PairingPayload.parse(url.absoluteString) else { return }
        if showsScanner {
            showsScanner = false
            return
        }
        state.pendingPairingURL = nil
        pair(payload)
    }

    private func pair(_ payload: PairingPayload) {
        error = nil
        auth = nil
        server = nil
        secret = ""
        address = payload.baseURL.absoluteString
        let action = { try await state.connectWithPairing(payload, deviceName: UIDevice.current.name) }
        if !requestSwitchConfirmation(to: payload.baseURL, action: action) { connect(action) }
    }

    private func requestSwitchConfirmation(to url: URL, action: @escaping () async throws -> Void) -> Bool {
        guard state.lastServerURL != nil, !state.isKnownSameServer(url: url) else { return false }
        connectionToConfirm = action
        showsSwitchConfirmation = true
        return true
    }

    private func connect(_ action: @escaping () async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await action() }
            catch { self.error = AppState.message(for: error) }
        }
    }

    private func probe(discoveredURL: URL? = nil) async {
        guard !busy else { return }
        busy = true
        error = nil
        auth = nil
        defer { busy = false }
        do {
            let url: URL
            let status: AuthStatus
            if let discoveredURL {
                url = discoveredURL
                address = url.absoluteString
                secret = ""
                status = try await state.probeServer(url: url)
                if !status.required {
                    let action = { try await state.connectWithoutAuth(url: url) }
                    if !requestSwitchConfirmation(to: url, action: action) { try await action() }
                    return
                }
            } else {
                (url, status) = try await state.probeServer(urlString: address)
            }
            server = url
            auth = status
            useToken = !status.passwordLogin
        } catch { self.error = AppState.message(for: error) }
    }
}
