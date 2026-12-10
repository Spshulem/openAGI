import AVFoundation
import Foundation
import Speech

/// Pure, unit-testable keyword matcher for free on-device wake-word detection.
/// Normalizes punctuation/casing, matches whole word boundaries, and enforces a
/// short cooldown + rolling transcript cursor so a partial utterance fires once.
struct LocalKeywordMatcher {
  static let defaultKeywords = "open agi, openagi, hey supervisor, supervisor"

  private(set) var keywords: [String]
  private let cooldown: TimeInterval
  private var lastFiredAt: Date?
  private var consumedChars = 0

  init(keywords: [String], cooldown: TimeInterval = 5.0) {
    self.keywords = Self.normalizeKeywords(keywords)
    self.cooldown = cooldown
  }

  init(rawKeywords: String, cooldown: TimeInterval = 5.0) {
    self.init(keywords: Self.parseKeywords(rawKeywords), cooldown: cooldown)
  }

  static func parseKeywords(_ raw: String) -> [String] {
    let parts = raw
      .split { $0 == "," || $0 == "\n" || $0 == ";" }
      .map { String($0) }
    return normalizeKeywords(parts)
  }

  static func normalizeKeywords(_ raw: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for item in raw {
      let clean = normalizeText(item)
      guard clean.count >= 3, seen.insert(clean).inserted else { continue }
      out.append(clean)
    }
    return out
  }

  static func normalizeText(_ text: String) -> String {
    let lowered = text.lowercased()
    var scalars: [Character] = []
    var prevSpace = true
    for ch in lowered {
      if ch.isLetter || ch.isNumber {
        scalars.append(ch)
        prevSpace = false
      } else if !prevSpace {
        scalars.append(" ")
        prevSpace = true
      }
    }
    return String(scalars).trimmingCharacters(in: .whitespaces)
  }

  mutating func resetSession() {
    consumedChars = 0
  }

  mutating func match(transcript: String, now: Date = Date()) -> String? {
    guard !keywords.isEmpty else { return nil }
    let normalized = Self.normalizeText(transcript)
    if normalized.count < consumedChars {
      consumedChars = 0
    }
    let startIdx = normalized.index(normalized.startIndex, offsetBy: min(consumedChars, normalized.count))
    let slice = String(normalized[startIdx...])
    guard !slice.isEmpty else { return nil }

    let padded = " \(slice) "
    for keyword in keywords {
      if padded.contains(" \(keyword) ") {
        if let lastFiredAt, now.timeIntervalSince(lastFiredAt) < cooldown {
          consumedChars = normalized.count
          return nil
        }
        lastFiredAt = now
        consumedChars = normalized.count
        return keyword
      }
    }
    return nil
  }
}

@MainActor
protocol LocalKeywordDetector: AnyObject {
  var isRunning: Bool { get }
  var onKeyword: ((String) -> Void)? { get set }
  var onError: ((String) -> Void)? { get set }
  func start(keywords: [String]) async -> Bool
  func stop()
}

/// Free, 100% local on-device keyword listener backed by Apple's Speech framework
/// (`requiresOnDeviceRecognition = true`). Sends zero audio off-device and incurs
/// zero model/token cost while waiting in Standby.
@MainActor
final class AppleLocalKeywordListener: LocalKeywordDetector {
  private(set) var isRunning = false
  var onKeyword: ((String) -> Void)?
  var onError: ((String) -> Void)?

  private var audioEngine: AVAudioEngine?
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var rotateTimer: Task<Void, Never>?
  private var matcher = LocalKeywordMatcher(keywords: [])
  private var activeKeywords: [String] = []
  private var generation: UInt = 0
  private var cycleID: UInt = 0
  private var consecutiveErrors = 0

  func start(keywords: [String]) async -> Bool {
    stop()
    let parsed = LocalKeywordMatcher.normalizeKeywords(keywords)
    guard !parsed.isEmpty else {
      onError?("Add at least one wake keyword (for example: open agi, supervisor).")
      return false
    }
    let micOK = await Self.requestMicrophone()
    guard micOK else {
      onError?("Allow Microphone access in System Settings → Privacy & Security → Microphone for Local Wake Word.")
      return false
    }
    let speechOK = await Self.requestSpeechRecognition()
    guard speechOK else {
      onError?("Allow Speech Recognition in System Settings → Privacy & Security → Speech Recognition for Local Wake Word.")
      return false
    }
    guard let speechRecognizer = SFSpeechRecognizer(locale: .current),
          speechRecognizer.isAvailable,
          speechRecognizer.supportsOnDeviceRecognition else {
      onError?("On-device speech recognition isn't ready on this Mac. Enable Dictation in System Settings → Keyboard, or use Hands-Free / Talk.")
      return false
    }

    recognizer = speechRecognizer
    activeKeywords = parsed
    matcher = LocalKeywordMatcher(keywords: parsed)
    consecutiveErrors = 0
    generation &+= 1
    let mine = generation
    return beginRecognitionCycle(generation: mine)
  }

  func stop() {
    generation &+= 1
    cycleID &+= 1
    rotateTimer?.cancel()
    rotateTimer = nil
    task?.cancel()
    task = nil
    request?.endAudio()
    request = nil
    if let engine = audioEngine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    audioEngine = nil
    isRunning = false
  }

  private func beginRecognitionCycle(generation mine: UInt) -> Bool {
    guard mine == generation, let speechRecognizer = recognizer else { return false }
    cycleID &+= 1
    let cycle = cycleID
    rotateTimer?.cancel()
    task?.cancel()
    request?.endAudio()
    if let oldEngine = audioEngine {
      oldEngine.inputNode.removeTap(onBus: 0)
      oldEngine.stop()
    }
    matcher.resetSession()

    let engine = AVAudioEngine()
    let recRequest = SFSpeechAudioBufferRecognitionRequest()
    recRequest.shouldReportPartialResults = true
    recRequest.requiresOnDeviceRecognition = true
    if #available(macOS 13.0, *) {
      recRequest.addsPunctuation = false
    }
    recRequest.contextualStrings = activeKeywords

    let inputNode = engine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0 else {
      onError?("No audio input available for Local Wake Word.")
      return false
    }
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
      recRequest.append(buffer)
    }

    do {
      engine.prepare()
      try engine.start()
    } catch {
      inputNode.removeTap(onBus: 0)
      onError?("Couldn't start local wake-word audio: \(error.localizedDescription)")
      return false
    }

    audioEngine = engine
    request = recRequest
    isRunning = true

    task = speechRecognizer.recognitionTask(with: recRequest) { [weak self] result, error in
      let transcript = result?.bestTranscription.formattedString
      let isFinal = result?.isFinal ?? false
      let errorDescription = error?.localizedDescription
      Task { @MainActor [weak self] in
        guard let self, mine == self.generation, cycle == self.cycleID, self.isRunning else { return }
        if let transcript {
          self.consecutiveErrors = 0
          if let matched = self.matcher.match(transcript: transcript) {
            self.stop()
            self.onKeyword?(matched)
            return
          }
        }
        if isFinal || errorDescription != nil {
          if errorDescription != nil && !isFinal {
            self.consecutiveErrors += 1
            if self.consecutiveErrors >= 3 {
              self.stop()
              self.onError?("Local wake word paused after repeated speech errors: \(errorDescription ?? "unknown error")")
              return
            }
          } else {
            self.consecutiveErrors = 0
          }
          // Apple speech recognition tasks end periodically (~60s) or on silence;
          // rotate with bounded backoff while Local Wake Word remains armed.
          let backoffMs = self.consecutiveErrors == 0 ? 250 : (self.consecutiveErrors == 1 ? 1000 : 3000)
          try? await Task.sleep(for: .milliseconds(backoffMs))
          guard mine == self.generation, cycle == self.cycleID, self.isRunning else { return }
          if !self.beginRecognitionCycle(generation: mine) {
            self.stop()
          }
        }
      }
    }

    // Rotate proactively before Apple's 60-second recognition task limit.
    rotateTimer = Task { [weak self] in
      try? await Task.sleep(for: .seconds(50))
      guard let self, !Task.isCancelled, mine == self.generation, cycle == self.cycleID, self.isRunning else { return }
      self.consecutiveErrors = 0
      if !self.beginRecognitionCycle(generation: mine) {
        self.stop()
      }
    }
    return true
  }

  private static func requestMicrophone() async -> Bool {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return true
    case .notDetermined: return await AVCaptureDevice.requestAccess(for: .audio)
    default: return false
    }
  }

  private static func requestSpeechRecognition() async -> Bool {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: return true
    case .notDetermined:
      return await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { status in
          continuation.resume(returning: status == .authorized)
        }
      }
    default: return false
    }
  }
}
