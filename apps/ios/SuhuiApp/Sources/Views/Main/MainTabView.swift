import SuhuiCore
import SwiftUI

struct MainTabView: View {
    @Environment(AppState.self) private var state
    @State private var subscriptionPath = NavigationPath([SubscriptionsOverviewTarget.unread(nil)])
    @State private var signingOut = false

    var body: some View {
        let serverDisconnected = state.isOnline && !state.isConnected && !state.isSyncing
            && !state.authenticationExpired && state.lastSyncAt != nil
        let conflicts = state.pendingOps.count(where: \.hasConflict)
        let pending = state.pendingOpsCount - conflicts
        TabView {
            NavigationStack(path: $subscriptionPath) {
                SubscriptionsView(path: $subscriptionPath)
            }
                .tabItem { Label("订阅", systemImage: "tray.full") }
            NavigationStack { ReadingQueueView() }
                .tabItem { Label("稍后读", systemImage: "clock") }
            NavigationStack { AnnotationsLibraryView() }
                .tabItem { Label("笔记与高亮", systemImage: "note.text") }
            if state.preferences.vocabEnabled {
                NavigationStack { VocabLibraryView() }
                    .tabItem { Label("词句本", systemImage: "character.book.closed") }
            }
            NavigationStack { SearchView() }
                .tabItem { Label("搜索", systemImage: "magnifyingglass") }
        }
        .tint(state.preferences.palette.accent)
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 6) {
                if state.authenticationExpired {
                    HStack {
                        Label("登录已过期", systemImage: "person.crop.circle.badge.exclamationmark")
                        Spacer()
                        Button("重新登录") {
                            signingOut = true
                            Task {
                                defer { signingOut = false }
                                do { try await state.disconnect(clearLocalData: false) }
                                catch { state.report(error) }
                            }
                        }
                        .disabled(signingOut)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(.regularMaterial, in: .rect(cornerRadius: 12))
                    .padding(.horizontal)
                }
                if state.isSwitchingEndpoint || !state.isOnline || serverDisconnected || pending > 0 || conflicts > 0 {
                    HStack(spacing: 10) {
                        if state.isSwitchingEndpoint {
                            Label("正在切换服务器地址…", systemImage: "arrow.triangle.2.circlepath")
                        } else if !state.isOnline {
                            Label("离线", systemImage: "wifi.slash")
                        } else if serverDisconnected {
                            Button {
                                Task { await state.reconnectNow() }
                            } label: {
                                Label("服务器未连接 · 点按重连", systemImage: "server.rack")
                            }
                        }
                        if pending > 0 {
                            Label("待同步 \(pending) 项", systemImage: "arrow.triangle.2.circlepath")
                        }
                        if conflicts > 0 {
                            Label("\(conflicts) 项冲突", systemImage: "exclamationmark.triangle")
                        }
                    }
                    .padding(.horizontal, 12).padding(.vertical, 5)
                    .background(.regularMaterial, in: .capsule)
                }
                if let error = state.errorBanner {
                    HStack {
                        Text(error).textSelection(.enabled)
                        Spacer()
                        Button("关闭", systemImage: "xmark") { state.errorBanner = nil }
                            .labelStyle(.iconOnly)
                    }
                    .padding(8).background(.regularMaterial, in: .rect(cornerRadius: 10))
                    .padding(.horizontal)
                }
            }
            .font(.footnote)
        }
    }
}
