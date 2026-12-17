import BackgroundTasks
import SuhuiCore
import SwiftUI

@main @MainActor
struct SuhuiApp: App {
    private static let refreshID = "io.suhui.ios.refresh"
    @Environment(\.scenePhase) private var scenePhase
    @State private var state: AppState
    @State private var pairingToConfirm: PairingPayload?
    @State private var showsSwitchConfirmation = false
    @State private var isSwitchingServer = false

    init() {
        let state = AppState()
        _state = State(initialValue: state)
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.refreshID, using: .main) { task in
            MainActor.assumeIsolated {
                let work = Task {
                    await state.bootstrapFromLocal()
                    Self.scheduleRefresh(state)
                    let success = await state.backgroundRefresh()
                    task.setTaskCompleted(success: success && !Task.isCancelled)
                }
                task.expirationHandler = {
                    work.cancel()
                    Task { @MainActor in state.cancelSync() }
                }
            }
        }
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if state.isBootstrapping {
                    ProgressView()
                } else if state.credentials == nil {
                    ServerConnectView()
                } else {
                    MainTabView().id(state.sessionID)
                }
            }
            .environment(state)
            .tint(state.preferences.palette.accent)
            .disabled(isSwitchingServer)
            .overlay {
                if isSwitchingServer {
                    ProgressView("正在连接服务器…")
                        .padding()
                        .background(.regularMaterial, in: .rect(cornerRadius: 12))
                }
            }
            .task { await state.bootstrapFromLocal() }
            .onOpenURL { url in
                guard PairingPayload.parse(url.absoluteString) != nil else { return }
                state.pendingPairingURL = url
            }
            .onChange(of: state.pendingPairingURL) { confirmPendingSwitch() }
            .onChange(of: state.isBootstrapping) { confirmPendingSwitch() }
            .onChange(of: state.credentials) { confirmPendingSwitch() }
            .alert("切换服务器？", isPresented: $showsSwitchConfirmation, presenting: pairingToConfirm) { payload in
                Button("取消", role: .cancel) { pairingToConfirm = nil }
                Button("切换") {
                    pairingToConfirm = nil
                    isSwitchingServer = true
                    Task {
                        do { try await state.connectWithPairing(payload, deviceName: UIDevice.current.name) }
                        catch { state.report(error) }
                        isSwitchingServer = false
                        confirmPendingSwitch()
                    }
                }
            } message: { payload in
                if state.isKnownSameServer(url: payload.baseURL) {
                    Text("重新连接到 \(payload.baseURL.absoluteString)？")
                } else {
                    Text("连接到 \(payload.baseURL.absoluteString)？若属于不同服务器，切换会清除旧服务器的离线缓存和待同步操作。")
                }
            }
            .onChange(of: scenePhase, initial: true) { _, phase in
                switch phase {
                case .active: Task { await state.becomeActive() }
                case .background:
                    state.enterBackground()
                    Self.scheduleRefresh(state)
                default: break
                }
            }
        }
    }

    private func confirmPendingSwitch() {
        guard !state.isBootstrapping, !isSwitchingServer, state.credentials != nil,
              let url = state.pendingPairingURL, let payload = PairingPayload.parse(url.absoluteString) else { return }
        state.pendingPairingURL = nil
        pairingToConfirm = payload
        showsSwitchConfirmation = true
    }

    private static func scheduleRefresh(_ state: AppState) {
        guard state.credentials != nil else { return }
        let request = BGAppRefreshTaskRequest(identifier: refreshID)
        request.earliestBeginDate = Date.now.addingTimeInterval(30 * 60)
        do { try BGTaskScheduler.shared.submit(request) } catch { state.report(error) }
    }
}
