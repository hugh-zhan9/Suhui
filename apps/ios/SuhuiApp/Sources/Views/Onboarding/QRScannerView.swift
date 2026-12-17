import AVFoundation
import SuhuiCore
import SwiftUI

struct QRScannerView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var camera: QRCapture?
    @State private var cameraMessage: String?
    @State private var needsSettings = false
    @State private var torchOn = false
    @State private var link = ""
    @State private var linkError = false
    @State private var accepted = false

    let onPair: (PairingPayload) -> Void

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                if let camera {
                    QRPreview(camera: camera, onPair: accept) {
                        self.camera = nil
                        cameraMessage = "无法启动相机，可粘贴配对链接。"
                    }
                    .overlay {
                        RoundedRectangle(cornerRadius: 22)
                            .strokeBorder(.white.opacity(0.85), lineWidth: 2)
                            .frame(width: 220, height: 220)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                    .clipShape(.rect(cornerRadius: 18))
                    Text(cameraMessage ?? "将服务器的配对二维码放入框内")
                        .font(.subheadline)
                } else if let cameraMessage {
                    ContentUnavailableView {
                        Label("相机扫描", systemImage: "qrcode.viewfinder")
                    } description: {
                        Text(cameraMessage)
                    } actions: {
                        if needsSettings {
                            Button("前往系统设置") {
                                if let settings = URL(string: UIApplication.openSettingsURLString) {
                                    openURL(settings)
                                }
                            }
                            .buttonStyle(.borderedProminent)
                        }
                    }
                } else {
                    ProgressView().frame(maxHeight: .infinity)
                }

                HStack {
                    TextField("粘贴配对链接", text: $link)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .textFieldStyle(.roundedBorder)
                        .onSubmit(submitLink)
                        .onChange(of: link) { linkError = false }
                    Button("连接", action: submitLink)
                        .buttonStyle(.borderedProminent)
                        .disabled(link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                if linkError {
                    Text("请输入有效的溯洄配对链接。")
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }
            .padding()
            .navigationTitle("扫描配对二维码")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        accepted = true
                        camera?.stop()
                        dismiss()
                    }
                }
                if let camera, camera.hasTorch {
                    ToolbarItem(placement: .primaryAction) {
                        Button(torchOn ? "关闭手电筒" : "打开手电筒",
                               systemImage: torchOn ? "flashlight.on.fill" : "flashlight.off.fill") {
                            let enabled = !torchOn
                            camera.setTorch(enabled) { success in
                                if success { torchOn = enabled }
                                cameraMessage = success ? nil : "无法切换手电筒。"
                            }
                        }
                        .labelStyle(.iconOnly)
                    }
                }
            }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await checkCamera() }
        }
    }

    private func checkCamera() async {
        guard let device = AVCaptureDevice.default(for: .video) else {
            cameraMessage = "当前设备不支持相机扫描，可粘贴配对链接"
            return
        }
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        let allowed = status == .notDetermined
            ? await AVCaptureDevice.requestAccess(for: .video)
            : status == .authorized
        guard !accepted, !Task.isCancelled else { return }
        needsSettings = !allowed
        if allowed {
            cameraMessage = nil
            if camera == nil { camera = QRCapture(device: device) }
        } else {
            camera = nil
            torchOn = false
            cameraMessage = "请允许溯洄使用相机，或粘贴配对链接。"
        }
    }

    private func submitLink() {
        guard let payload = PairingPayload.parse(link) else {
            linkError = true
            return
        }
        accept(payload)
    }

    private func accept(_ payload: PairingPayload) {
        guard !accepted else { return }
        accepted = true
        camera?.stop()
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        dismiss()
        onPair(payload)
    }
}

private struct QRPreview: UIViewRepresentable {
    let camera: QRCapture
    let onPair: (PairingPayload) -> Void
    let onFailure: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(camera: camera, onPair: onPair) }

    func makeUIView(context: Context) -> Preview {
        let view = Preview()
        view.backgroundColor = .black
        view.previewLayer.session = camera.session
        view.previewLayer.videoGravity = .resizeAspectFill
        let coordinator = context.coordinator
        coordinator.orientPreview(view.previewLayer)
        camera.start(delegate: coordinator) { success in
            if success { coordinator.updateRotation() }
            else { onFailure() }
        }
        return view
    }

    func updateUIView(_ view: Preview, context: Context) {}

    static func dismantleUIView(_ view: Preview, coordinator: Coordinator) {
        coordinator.camera.stop()
    }

    final class Preview: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    @MainActor final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        let camera: QRCapture
        let onPair: (PairingPayload) -> Void
        private var rotation: AVCaptureDevice.RotationCoordinator?
        private var observation: NSKeyValueObservation?

        init(camera: QRCapture, onPair: @escaping (PairingPayload) -> Void) {
            self.camera = camera
            self.onPair = onPair
        }

        func orientPreview(_ layer: AVCaptureVideoPreviewLayer) {
            let rotation = AVCaptureDevice.RotationCoordinator(device: camera.device, previewLayer: layer)
            self.rotation = rotation
            observation = rotation.observe(\.videoRotationAngleForHorizonLevelPreview) { [weak self] _, _ in
                Task { @MainActor [weak self] in self?.updateRotation() }
            }
        }

        func updateRotation() {
            guard let rotation, let layer = rotation.previewLayer as? AVCaptureVideoPreviewLayer,
                  let connection = layer.connection else { return }
            let angle = rotation.videoRotationAngleForHorizonLevelPreview
            if connection.isVideoRotationAngleSupported(angle) { connection.videoRotationAngle = angle }
        }

        nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject],
                                        from connection: AVCaptureConnection) {
            for case let qr as AVMetadataMachineReadableCodeObject in objects {
                if let string = qr.stringValue, let payload = PairingPayload.parse(string) {
                    MainActor.assumeIsolated { onPair(payload) }
                    return
                }
            }
        }
    }
}

// Capture configuration, start/stop and torch changes run on the serial capture queue.
private final class QRCapture: @unchecked Sendable {
    let device: AVCaptureDevice
    let session = AVCaptureSession()
    let hasTorch: Bool
    private let queue = DispatchQueue(label: "io.suhui.ios.qr-capture")

    init(device: AVCaptureDevice) {
        self.device = device
        hasTorch = device.hasTorch
    }

    func start(delegate: QRPreview.Coordinator, completion: @escaping @MainActor @Sendable (Bool) -> Void) {
        queue.async {
            self.session.beginConfiguration()
            let output = AVCaptureMetadataOutput()
            guard let input = try? AVCaptureDeviceInput(device: self.device),
                  self.session.canAddInput(input) else {
                self.session.commitConfiguration()
                Task { @MainActor in completion(false) }
                return
            }
            self.session.addInput(input)
            guard self.session.canAddOutput(output) else {
                self.session.commitConfiguration()
                Task { @MainActor in completion(false) }
                return
            }
            self.session.addOutput(output)
            let canScan = output.availableMetadataObjectTypes.contains(.qr)
            if canScan {
                output.setMetadataObjectsDelegate(delegate, queue: .main)
                output.metadataObjectTypes = [.qr]
            }
            self.session.commitConfiguration()
            if canScan { self.session.startRunning() }
            let running = self.session.isRunning
            Task { @MainActor in completion(running) }
        }
    }

    func stop() {
        queue.async { self.session.stopRunning() }
    }

    func setTorch(_ enabled: Bool, completion: @escaping @MainActor @Sendable (Bool) -> Void) {
        queue.async {
            let mode: AVCaptureDevice.TorchMode = enabled ? .on : .off
            do {
                try self.device.lockForConfiguration()
                defer { self.device.unlockForConfiguration() }
                let supported = self.device.isTorchModeSupported(mode)
                if supported { self.device.torchMode = mode }
                Task { @MainActor in completion(supported) }
            } catch {
                Task { @MainActor in completion(false) }
            }
        }
    }
}
