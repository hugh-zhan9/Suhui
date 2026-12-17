import SuhuiCore
import SwiftUI

struct TranslationConfigView: View {
    @Environment(AppState.self) private var state
    @State private var config: TranslationProviderConfigView?
    @State private var provider = "deepl"
    @State private var deeplURL = ""
    @State private var deeplKey = ""
    @State private var openAIURL = ""
    @State private var openAIKey = ""
    @State private var model = ""
    @State private var apiProtocol = "chat-completions"
    @State private var busy = false
    @State private var notice: String?
    @State private var error: String?

    var body: some View {
        let p = state.preferences.palette
        Form {
            if let config {
                Section {
                    Picker("服务", selection: $provider) {
                        Text("DeepL").tag("deepl")
                        Text("OpenAI-compatible").tag("openai-compatible")
                    }
                }
                .listRowBackground(p.card)
                Section(provider == "deepl" ? "DeepL" : "OpenAI-compatible") {
                    if provider == "deepl" {
                        TextField("Base URL", text: $deeplURL).keyboardType(.URL)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        LabeledContent("API Key", value: config.deepl.hasApiKey ? "已配置" : "未配置")
                        SecureField("新 API Key（可选）", text: $deeplKey)
                    } else {
                        TextField("Base URL", text: $openAIURL).keyboardType(.URL)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        TextField("Model", text: $model).textInputAutocapitalization(.never).autocorrectionDisabled()
                        Picker("API Protocol", selection: $apiProtocol) {
                            Text("Chat Completions").tag("chat-completions")
                            Text("Responses").tag("responses")
                        }
                        LabeledContent("API Key", value: config.openAICompatible.hasApiKey ? "已配置" : "未配置")
                        SecureField("新 API Key（可选）", text: $openAIKey)
                    }
                }
                .listRowBackground(p.card)
                Section {
                    Button("保存配置") { perform { try await save() } }
                    Button("测试翻译连接") {
                        perform {
                            let text = try await state.requireClient().testTranslationConfig()
                            notice = "连接成功 · \(text)"
                        }
                    }
                    .disabled(hasEdits(config))
                } footer: {
                    Text("连接测试使用已保存的配置。")
                }
                .listRowBackground(p.card)
            } else if !busy {
                Button("重新加载") { perform { apply(try await state.requireClient().getTranslationConfig()) } }
                    .listRowBackground(p.card)
            }
            if busy { ProgressView() }
            if let notice { Text(notice).textSelection(.enabled).listRowBackground(p.card) }
            if let error { Text(error).foregroundStyle(.red).textSelection(.enabled).listRowBackground(p.card) }
        }
        .scrollContentBackground(.hidden)
        .background(p.canvas)
        .disabled(busy)
        .navigationTitle("翻译服务配置")
        .task { perform { apply(try await state.requireClient().getTranslationConfig()) } }
    }

    private func hasEdits(_ config: TranslationProviderConfigView) -> Bool {
        provider != config.provider || deeplURL != config.deepl.baseUrl || openAIURL != config.openAICompatible.baseUrl ||
            model != config.openAICompatible.model || apiProtocol != config.openAICompatible.apiProtocol ||
            !deeplKey.isEmpty || !openAIKey.isEmpty
    }

    private func save() async throws {
        let payload = TranslationProviderConfigInput(
            provider: provider,
            deepl: .init(baseUrl: deeplURL, apiKey: deeplKey.isEmpty ? nil : deeplKey),
            openAICompatible: .init(baseUrl: openAIURL, apiKey: openAIKey.isEmpty ? nil : openAIKey,
                                   model: model, apiProtocol: apiProtocol)
        )
        apply(try await state.requireClient().setTranslationConfig(payload))
        notice = "已保存"
    }

    private func apply(_ config: TranslationProviderConfigView) {
        self.config = config
        provider = config.provider
        deeplURL = config.deepl.baseUrl
        openAIURL = config.openAICompatible.baseUrl
        model = config.openAICompatible.model
        apiProtocol = config.openAICompatible.apiProtocol
        deeplKey = ""
        openAIKey = ""
    }

    private func perform(_ action: @escaping () async throws -> Void) {
        busy = true
        error = nil
        notice = nil
        Task {
            defer { busy = false }
            do { try await action() }
            catch { self.error = AppState.message(for: error) }
        }
    }
}
