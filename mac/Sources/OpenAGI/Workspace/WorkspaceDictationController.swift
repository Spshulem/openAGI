@preconcurrency import AVFoundation
import Combine
import Foundation
@preconcurrency import Speech
import SupervisorChannelsKit

@MainActor
final class WorkspaceDictationController: ObservableObject {
  @Published private(set) var isListening = false
  @Published private(set) var isFinishing = false
  @Published private(set) var activeSlotKey: String?
  @Published private(set) var statusError: String?

  private var session: ChunkedDictation?
  private var generation = UUID()

  func toggle(slotKey: String, currentText: @escaping () -> String, onUpdate: @escaping (String) -> Void) {
    if activeSlotKey == slotKey {
      guard !isFinishing else { return }
      if let session {
        isFinishing = true
        session.finish()
      } else {
        stop()
      }
      return
    }
    stop()
    statusError = nil
    activeSlotKey = slotKey
    let attempt = generation
    let draft = currentText()
    Task { @MainActor in
      await start(attempt: attempt, draft: draft, currentText: currentText, onUpdate: onUpdate)
    }
  }

  func stop() {
    generation = UUID()
    session?.stop()
    session = nil
    isListening = false
    isFinishing = false
    activeSlotKey = nil
  }

  func clearError() { statusError = nil }

  private func fail(_ message: String) {
    stop()
    statusError = message
  }

  private func start(attempt: UUID, draft: String, currentText: @escaping () -> String,
                     onUpdate: @escaping (String) -> Void) async {
    guard attempt == generation else { return }
    let micOK = await Self.requestMicrophone()
    guard attempt == generation else { return }
    guard micOK else {
      fail("Allow Microphone access in System Settings → Privacy & Security → Microphone to dictate.")
      return
    }

    let speechOK = await Self.requestSpeechRecognition()
    guard attempt == generation else { return }
    guard speechOK else {
      fail("Allow Speech Recognition in System Settings → Privacy & Security → Speech Recognition to dictate.")
      return
    }
    guard currentText() == draft else { stop(); return }

    guard let recognizer = SFSpeechRecognizer(locale: .current), recognizer.isAvailable || recognizer.supportsOnDeviceRecognition else {
      fail("Dictation isn't available right now on this Mac.")
      return
    }

    var lastDraft = draft
    let session = ChunkedDictation(recognizer: recognizer, draft: draft, update: { text in
      guard currentText() == lastDraft else { return false }
      if lastDraft != text {
        lastDraft = text
        onUpdate(text)
      }
      return true
    }, ended: { [weak self] error in
      self?.stop()
      self?.statusError = error
    })
    self.session = session
    do {
      try session.start()
      isListening = true
    } catch {
      fail("Couldn't start dictation audio: \(error.localizedDescription)")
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
        SFSpeechRecognizer.requestAuthorization { @Sendable status in
          continuation.resume(returning: status == .authorized)
        }
      }
    default:
      return false
    }
  }
}
