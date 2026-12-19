import AVFoundation
import Foundation
import Observation

@MainActor @Observable
final class VocabSpeechPlayer: NSObject {
    static let shared = VocabSpeechPlayer()

    private let synthesizer = AVSpeechSynthesizer()
    private(set) var speakingText: String?

    private override init() {
        super.init()
        synthesizer.delegate = self
    }

    func toggleSpeak(_ text: String, lang: String = "en") {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        if speakingText == cleaned && synthesizer.isSpeaking {
            stop()
            return
        }
        speak(cleaned, lang: lang)
    }

    func speak(_ text: String, lang: String = "en") {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        configureAudioSession()
        let utterance = AVSpeechUtterance(string: cleaned)
        let bcp47 = Self.voiceLanguageCode(for: lang)
        utterance.voice = AVSpeechSynthesisVoice(language: bcp47)
            ?? AVSpeechSynthesisVoice(language: "en-US")
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 0.94
        speakingText = cleaned
        synthesizer.speak(utterance)
    }

    func stop() {
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        speakingText = nil
    }

    func isSpeaking(_ text: String) -> Bool {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !cleaned.isEmpty && speakingText == cleaned
    }

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers, .mixWithOthers])
        try? session.setActive(true, options: [])
    }

    static func voiceLanguageCode(for lang: String) -> String {
        let normalized = lang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized.contains("-") { return normalized }
        switch normalized {
        case "en": return "en-US"
        case "ja": return "ja-JP"
        case "fr": return "fr-FR"
        case "es": return "es-ES"
        case "de": return "de-DE"
        case "ko": return "ko-KR"
        case "zh": return "zh-CN"
        default: return normalized.isEmpty ? "en-US" : normalized
        }
    }
}

extension VocabSpeechPlayer: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let text = utterance.speechString
        Task { @MainActor in
            if self.speakingText == text {
                self.speakingText = nil
            }
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let text = utterance.speechString
        Task { @MainActor in
            if self.speakingText == text {
                self.speakingText = nil
            }
        }
    }
}
