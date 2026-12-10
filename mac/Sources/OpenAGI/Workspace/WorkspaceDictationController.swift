import AVFoundation
import Foundation
import Speech

/// Lightweight, crash-proof inline macOS dictation controller for agent chat
/// composers. Safely verifies microphone & Speech Recognition authorization
/// before touching `AVAudioEngine` so missing permissions never crash.
@MainActor
final class WorkspaceDictationController: ObservableObject {
  @Published private(set) var isListening = false
  @Published private(set) var activeSlotKey: String? = nil
  @Published private(set) var statusError: String? = nil

  private var audioEngine: AVAudioEngine?
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var generation: UInt = 0
  private var basePrefix: String = ""
  private var onTranscriptUpdate: ((String) -> Void)?

  func toggle(slotKey: String, currentText: String, onUpdate: @escaping (String) -> Void) {
    if isListening && activeSlotKey == slotKey {
      stop()
      return
    }
    stop()
    statusError = nil
    Task { @MainActor in
      await start(slotKey: slotKey, currentText: currentText, onUpdate: onUpdate)
    }
  }

  func stop() {
    generation &+= 1
    task?.cancel()
    task = nil
    request?.endAudio()
    request = nil
    if let engine = audioEngine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    audioEngine = nil
    isListening = false
    activeSlotKey = nil
    onTranscriptUpdate = nil
  }

  func clearError() {
    statusError = nil
  }

  private func start(slotKey: String, currentText: String, onUpdate: @escaping (String) -> Void) async {
    generation &+= 1
    let mine = generation

    let micOK = await Self.requestMicrophone()
    guard mine == generation else { return }
    guard micOK else {
      statusError = "Allow Microphone access in System Settings → Privacy & Security → Microphone to dictate."
      return
    }

    let speechOK = await Self.requestSpeechRecognition()
    guard mine == generation else { return }
    guard speechOK else {
      statusError = "Allow Speech Recognition in System Settings → Privacy & Security → Speech Recognition to dictate."
      return
    }

    guard let speechRecognizer = SFSpeechRecognizer(locale: .current), speechRecognizer.isAvailable else {
      statusError = "Dictation isn't available right now on this Mac."
      return
    }

    let engine = AVAudioEngine()
    let inputNode = engine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0 else {
      statusError = "No microphone input detected."
      return
    }

    let recRequest = SFSpeechAudioBufferRecognitionRequest()
    recRequest.shouldReportPartialResults = true
    if speechRecognizer.supportsOnDeviceRecognition {
      recRequest.requiresOnDeviceRecognition = true
    }
    if #available(macOS 13.0, *) {
      recRequest.addsPunctuation = true
    }

    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
      recRequest.append(buffer)
    }

    do {
      engine.prepare()
      try engine.start()
    } catch {
      inputNode.removeTap(onBus: 0)
      statusError = "Couldn't start dictation audio: \(error.localizedDescription)"
      return
    }

    let trimmed = currentText.trimmingCharacters(in: .whitespacesAndNewlines)
    basePrefix = trimmed.isEmpty ? "" : (currentText.hasSuffix(" ") || currentText.hasSuffix("\n") ? currentText : currentText + " ")
    recognizer = speechRecognizer
    audioEngine = engine
    request = recRequest
    activeSlotKey = slotKey
    onTranscriptUpdate = onUpdate
    isListening = true
    statusError = nil

    task = speechRecognizer.recognitionTask(with: recRequest) { [weak self] result, error in
      let spoken = result?.bestTranscription.formattedString
      let isFinal = result?.isFinal ?? false
      let errText = error?.localizedDescription
      Task { @MainActor [weak self] in
        guard let self, mine == self.generation, self.isListening else { return }
        if let spoken, !spoken.isEmpty {
          self.onTranscriptUpdate?(self.basePrefix + spoken)
        }
        if isFinal || errText != nil {
          if let errText, !isFinal, (spoken ?? "").isEmpty {
            self.statusError = "Dictation stopped: \(errText)"
          }
          self.stop()
        }
      }
    }
  }

  private static func requestMicrophone() async -> Bool {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      return true
    case .notDetermined:
      return await AVCaptureDevice.requestAccess(for: .audio)
    default:
      return false
    }
  }

  private static func requestSpeechRecognition() async -> Bool {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized:
      return true
    case .notDetermined:
      return await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { status in
          continuation.resume(returning: status == .authorized)
        }
      }
    default:
      return false
    }
  }
}
