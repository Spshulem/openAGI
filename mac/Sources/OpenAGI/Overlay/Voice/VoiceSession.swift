import AVFoundation
import Foundation

struct VoiceFocus: Codable, Equatable {
  var view = "supervisor"
  var threadKey: String? = nil
  var questionId: String? = nil
  var prRef: String? = nil

  static func question(_ question: FleetQuestion) -> VoiceFocus {
    VoiceFocus(threadKey: question.threadKey ?? question.chats.first?.threadKey, questionId: question.id)
  }

  static func thread(_ thread: FleetThread) -> VoiceFocus {
    VoiceFocus(threadKey: thread.key, prRef: thread.prRef)
  }
}

struct VoiceControl: Encodable {
  let type: String
  var gesture: String? = nil
  var mode: String? = nil
  var focus: VoiceFocus? = nil
  var resumeThread: Bool? = nil
  var handsFree: Bool? = nil
  var itemId: String? = nil
  var playedMs: Double? = nil

  func message() throws -> URLSessionWebSocketTask.Message {
    .string(String(decoding: try JSONEncoder().encode(self), as: UTF8.self))
  }
}

struct VoiceConnection {
  let url: URL
  let toggleURL: URL
  let token: String

  init(base: String, token: String, mode: String = "ptt") throws {
    guard var parts = URLComponents(string: base), let host = parts.host,
          parts.user == nil, parts.password == nil,
          token.range(of: "^[A-Za-z0-9._~+-]{16,512}$", options: .regularExpression) != nil else {
      throw VoiceFailure("Configure the paired hub URL and daemon token in the Mac app first.")
    }
    let httpScheme: String
    switch parts.scheme?.lowercased() {
    case "https", "wss":
      parts.scheme = "wss"
      httpScheme = "https"
    case "http", "ws":
      // Loopback, or the hub's Tailscale address: WireGuard already encrypts
      // that link, and the app reaches the same hub over it for everything else.
      guard ["localhost", "127.0.0.1", "::1"].contains(host) || Self.isTailscale(host) else {
        throw VoiceFailure("Voice needs a secure connection to the paired hub: HTTPS, or its Tailscale address.")
      }
      parts.scheme = "ws"
      httpScheme = "http"
    default: throw VoiceFailure("Voice needs a secure HTTPS connection to the paired hub.")
    }
    let normalizedMode = mode == "handsfree" ? "handsfree" : "ptt"
    parts.path = "/nodes/voice"
    parts.query = "rate=24000&mode=\(normalizedMode)"
    parts.fragment = nil
    guard let url = parts.url else { throw VoiceFailure("The paired hub URL is invalid.") }
    var toggleParts = parts
    toggleParts.scheme = httpScheme
    toggleParts.path = "/voice/toggle"
    toggleParts.query = nil
    toggleParts.fragment = nil
    guard let toggleURL = toggleParts.url else { throw VoiceFailure("The paired hub URL is invalid.") }
    self.url = url
    self.toggleURL = toggleURL
    self.token = token
  }

  func withMode(_ mode: String) -> VoiceConnection {
    guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return self }
    parts.query = "rate=24000&mode=\(mode == "handsfree" ? "handsfree" : "ptt")"
    guard let nextURL = parts.url else { return self }
    return VoiceConnection(validatedURL: nextURL, toggleURL: toggleURL, token: token)
  }

  private init(validatedURL: URL, toggleURL: URL, token: String) {
    self.url = validatedURL
    self.toggleURL = toggleURL
    self.token = token
  }

  /// A tailnet host: MagicDNS (`*.ts.net`) or Tailscale's 100.64.0.0/10 range.
  static func isTailscale(_ host: String) -> Bool {
    let name = host.lowercased()
    if name.hasSuffix(".ts.net") { return true }
    let octets = name.split(separator: ".").compactMap { UInt8($0) }
    return octets.count == 4 && name.split(separator: ".").count == 4 && octets[0] == 100 && (64...127).contains(octets[1])
  }

  enum Source: Equatable {
    case remote(base: String, token: String)
    /// This Mac's own daemon. On a Mac paired to a main it proxies voice
    /// upstream with the pairing's owner credential, so the app needs none.
    case localDaemon
  }

  /// Where Mac voice connects. An explicit capture target wins. A Mac paired
  /// to a main goes through its local daemon (which proxies to the main with
  /// the pairing), never a separately saved outreach token that goes stale
  /// when the main rotates or the Mac re-pairs. Otherwise the outreach main,
  /// then the local daemon.
  static func source(captureURL: String, captureToken: String, nodePairing: Data?,
                     outreachURL: String, outreachToken: String) -> Source {
    let capture = captureURL.trimmingCharacters(in: .whitespacesAndNewlines)
    if !capture.isEmpty { return .remote(base: capture, token: captureToken) }
    struct Pairing: Decodable { let remote: String?; let nodeEnrollmentConfirmed: Bool? }
    if let data = nodePairing, let pairing = try? JSONDecoder().decode(Pairing.self, from: data),
       let remote = pairing.remote, !remote.isEmpty, pairing.nodeEnrollmentConfirmed == true {
      return .localDaemon
    }
    let outreach = outreachURL.trimmingCharacters(in: .whitespacesAndNewlines)
    if !outreach.isEmpty && !outreachToken.isEmpty { return .remote(base: outreach, token: outreachToken) }
    return .localDaemon
  }

  static func failureMessage(status: Int?) -> String {
    switch status {
    case 404: return "Voice is off on the hub. Click Enable Voice on Hub (or set OPENAGI_VOICE=1 on the hub) to enable it for all paired devices."
    case 401, 403: return "Voice sign-in failed. Check the paired hub daemon token."
    case 429: return "The hub has too many voice connections. Try again shortly."
    default: return "Couldn't connect to hub voice. Check the connection and hub configuration."
    }
  }
}

struct VoiceFailure: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { message }
}

struct VoicePTT {
  enum Source: Hashable { case hotkey, mic }
  enum Phase: Equatable { case idle, connecting, ready, recording, waiting, replying }
  enum Effect: Equatable { case connect, capture, barge, commit }
  private(set) var phase: Phase = .idle
  private(set) var held: Set<Source> = []
  private var bytes = 0

  mutating func press(_ source: Source) -> [Effect] {
    guard held.insert(source).inserted, held.count == 1 else { return [] }
    if phase == .idle { phase = .connecting; return [.connect] }
    guard phase != .connecting else { return [] }
    let interrupt = phase == .replying || phase == .waiting
    phase = .recording
    bytes = 0
    return interrupt ? [.barge, .capture] : [.capture]
  }

  mutating func ready() -> [Effect] {
    guard phase == .connecting else { return [] }
    phase = held.isEmpty ? .ready : .recording
    bytes = 0
    return held.isEmpty ? [] : [.capture]
  }

  mutating func append(_ count: Int) {
    if phase == .recording { bytes += count }
  }

  mutating func release(_ source: Source) -> [Effect] {
    guard held.remove(source) != nil, held.isEmpty, phase == .recording else { return [] }
    phase = bytes >= 4800 ? .waiting : .ready
    return bytes > 0 ? [.commit] : []
  }

  mutating func reply() {
    if phase != .recording { phase = .replying }
  }

  mutating func replyDone() {
    if phase != .recording { phase = .ready }
  }

  mutating func reset() { self = VoicePTT() }
}

@MainActor
protocol VoiceSocket: AnyObject {
  var response: URLResponse? { get }
  func resume()
  func send(_ message: URLSessionWebSocketTask.Message) async throws
  func receive() async throws -> URLSessionWebSocketTask.Message
  func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?)
}

extension URLSessionWebSocketTask: VoiceSocket {}

@MainActor
final class VoiceSession: ObservableObject {
  static let shared = VoiceSession()
  /// Shown with any voice error: the conversation itself is unaffected.
  static let textFallbackNote = "You can keep typing in the Supervisor chat; it's the same conversation."
  @Published private(set) var phase: VoicePTT.Phase = .idle
  @Published private(set) var transcript = ""
  @Published private(set) var reply = ""
  @Published private(set) var notice: String? = nil
  @Published private(set) var error: String? = nil
  @Published private(set) var micHeld = false
  @Published private(set) var handsFree = false
  @Published private(set) var hubVoiceDisabled = false
  @Published private(set) var enablingHubVoice = false

  private var ptt = VoicePTT()
  private let audio: any VoiceAudioDevice
  private let connection: @MainActor () throws -> VoiceConnection
  private let microphoneAccess: () async -> Bool
  private let makeSocket: ((VoiceConnection) -> any VoiceSocket)?
  private let toggleHubVoice: ((VoiceConnection, Bool) async throws -> String?)?
  private let connectionTimeout: Duration
  private let resumeThread: Bool
  private var socket: (any VoiceSocket)?
  private var transport: URLSession?
  private var connectionTask: Task<Void, Never>?
  private var receiver: Task<Void, Never>?
  private var sender: Task<Void, Never>?
  private var deadline: Task<Void, Never>?
  private var silenceTimer: Task<Void, Never>?
  private var handsFreeSilenceTimeout: Duration = .seconds(30)
  private var outbox: [URLSessionWebSocketTask.Message] = []
  private var queuedBytes = 0
  private var generation: UInt = 0
  private var focus = VoiceFocus()
  private var ignoreReply = false
  private var awaitingBarge = false
  private var replyStarted = false
  private var replyFinished = false
  private var waitingForReplyAudio = false
  private var handsFreeAwaitingSpeech = false
  private var handsFreePendingTools = false
  private var lastServerError: String? = nil
  var onTurnSaved: () -> Void = {}
  var onDeviceFailure: () -> Void = {}

  init(audio: any VoiceAudioDevice = VoiceAudio(),
       connection: @escaping @MainActor () throws -> VoiceConnection = { try AppState.shared.voiceConnection() },
       microphoneAccess: @escaping () async -> Bool = {
         switch AVCaptureDevice.authorizationStatus(for: .audio) {
         case .authorized: return true
         case .notDetermined: return await AVCaptureDevice.requestAccess(for: .audio)
         default: return false
         }
       },
       makeSocket: ((VoiceConnection) -> any VoiceSocket)? = nil,
       toggleHubVoice: ((VoiceConnection, Bool) async throws -> String?)? = nil,
       connectionTimeout: Duration = .seconds(20),
       resumeThread: Bool = false) {
    self.audio = audio
    self.connection = connection
    self.microphoneAccess = microphoneAccess
    self.makeSocket = makeSocket
    self.toggleHubVoice = toggleHubVoice
    self.connectionTimeout = connectionTimeout
    self.resumeThread = resumeThread
    audio.onDrained = { [weak self] in
      Task { @MainActor in self?.finishReplyIfDrained() }
    }
    audio.onFailure = { [weak self] in
      Task { @MainActor in
        guard let self, self.active else { return }
        self.fail("Voice audio stopped. Check the selected audio device and try again.")
        self.onDeviceFailure()
      }
    }
  }

  var active: Bool { phase != .idle }
  var isHeld: Bool { !ptt.held.isEmpty }
  var recording: Bool { phase == .recording }
  /// True whenever OpenAGI itself is actively capturing microphone audio
  /// (including hands-free server-VAD waiting and reply playback).
  var capturingAudio: Bool { recording || (handsFree && (phase == .waiting || phase == .replying)) }

  func press(_ source: VoicePTT.Source, focus: VoiceFocus) {
    if handsFree { stop(sendControl: false) }
    let effects = ptt.press(source)
    let interrupts = effects.first == .barge
    if interrupts { perform([.barge]) }
    // Context belongs to a new turn. Never retarget an overlapping hold,
    // and cancel an outstanding reply before applying a different target.
    if !effects.isEmpty { updateFocus(focus) }
    perform(interrupts ? Array(effects.dropFirst()) : effects, gesture: source == .hotkey ? "hotkey" : "mic")
    phase = ptt.phase
    micHeld = ptt.held.contains(.mic)
  }

  /// Opens a continuous server-VAD hands-free conversation that listens for
  /// back-and-forth turns and automatically returns to silent standby after
  /// `silenceTimeout` (default 30s) of quiet.
  func startHandsFree(focus: VoiceFocus, gesture: String = "mic", silenceTimeout: Duration = .seconds(30)) {
    stop(sendControl: false)
    handsFree = true
    handsFreeSilenceTimeout = silenceTimeout
    self.focus = focus
    error = nil
    hubVoiceDisabled = false
    notice = nil
    transcript = ""
    reply = ""
    phase = .connecting
    generation &+= 1
    let mine = generation
    connectionTask = Task { await connect(gesture: gesture, mode: "handsfree", generation: mine) }
  }

  func release(_ source: VoicePTT.Source) {
    guard !handsFree else { return }
    if recording, ptt.held == [source] {
      // Drain the audio queue while this turn still accepts PCM.
      capturePendingPCM(stopping: true)
    }
    perform(ptt.release(source))
    phase = ptt.phase
    micHeld = ptt.held.contains(.mic)
    if phase == .ready { notice = "Hold to talk a little longer." }
  }

  func updateFocus(_ next: VoiceFocus) {
    guard focus != next else { return }
    focus = next
    if socket != nil { enqueue(VoiceControl(type: "context", focus: next)) }
  }

  private func perform(_ effects: [VoicePTT.Effect], gesture: String = "mic") {
    for effect in effects {
      switch effect {
      case .connect:
        error = nil; notice = nil; hubVoiceDisabled = false; transcript = ""; reply = ""
        generation &+= 1
        let mine = generation
        connectionTask = Task { await connect(gesture: gesture, generation: mine) }
      case .capture:
        // A failed context or barge send may have torn down the session
        // immediately before this effect.
        guard socket != nil, ptt.phase == .recording else { return }
        transcript = ""; reply = ""; notice = nil
        replyStarted = false; replyFinished = false
        do {
          let mine = generation
          try audio.startCapture { [weak self] in
            Task { @MainActor in
              guard let self, mine == self.generation, self.recording else { return }
              self.capturePendingPCM()
            }
          }
        } catch {
          fail(error.localizedDescription)
          onDeviceFailure()
          return
        }
      case .barge:
        ignoreReply = true
        awaitingBarge = true
        waitingForReplyAudio = true
        // Audio's serial queue stops playback before new mic frames reach us.
        let played = audio.interrupt()
        enqueue(VoiceControl(type: "barge", playedMs: Double(played)))
      case .commit:
        ignoreReply = awaitingBarge
        enqueue(VoiceControl(type: "commit"))
      }
    }
  }

  private func connect(gesture: String, mode: String = "ptt", generation mine: UInt) async {
    do {
      let config = try connection().withMode(mode)
      let allowed = await microphoneAccess()
      guard mine == generation, !Task.isCancelled else { return }
      guard allowed else { throw VoiceFailure("Allow microphone access for OpenAGI in System Settings → Privacy & Security → Microphone.") }
      deadline = Task {
        try? await Task.sleep(for: connectionTimeout)
        guard !Task.isCancelled, mine == generation, phase == .connecting else { return }
        fail("The hub didn't start voice in time. Check hub voice configuration and try again.")
      }
      let ws: any VoiceSocket
      if let makeSocket { ws = makeSocket(config) }
      else {
        let session = URLSession(configuration: .ephemeral)
        transport = session
        ws = session.webSocketTask(with: config.url, protocols: ["openagi-voice", config.token])
      }
      socket = ws
      ws.resume()
      // Start shares the sender with context, PCM, and commit frames.
      enqueue(VoiceControl(type: "start", gesture: gesture, mode: mode, focus: focus,
                           resumeThread: resumeThread ? true : nil))
      receiver = Task { await receive(ws, generation: mine) }
    } catch {
      guard mine == generation else { return }
      let status = (socket?.response as? HTTPURLResponse)?.statusCode
      fail((error as? VoiceFailure)?.message ?? VoiceConnection.failureMessage(status: status),
           hubVoiceDisabled: (error as? VoiceFailure) == nil && status == 404)
    }
  }

  private func beginHandsFreeCapture(generation mine: UInt) {
    guard socket != nil, handsFree, mine == generation else { return }
    transcript = ""; reply = ""; notice = nil
    replyStarted = false; replyFinished = false
    ignoreReply = false; awaitingBarge = false; waitingForReplyAudio = false
    handsFreeAwaitingSpeech = false; handsFreePendingTools = false
    phase = .recording
    do {
      try audio.startCapture(echoCancelled: true) { [weak self] in
        Task { @MainActor in
          guard let self, mine == self.generation, self.handsFree, self.active else { return }
          self.captureHandsFreePCM()
        }
      }
      armHandsFreeSilenceTimer(generation: mine)
    } catch {
      fail(error.localizedDescription)
      onDeviceFailure()
    }
  }

  private func captureHandsFreePCM() {
    let chunks = audio.drainCapturedPCM(stopping: false)
    // If hardware/OS echo cancellation could not be enabled, avoid uploading
    // microphone audio while reply audio is playing through speakers.
    if !audio.echoCancellationEnabled && (replyStarted || phase == .replying) {
      return
    }
    for pcm in chunks {
      enqueue(.data(pcm))
    }
  }

  private func armHandsFreeSilenceTimer(generation mine: UInt) {
    silenceTimer?.cancel()
    guard handsFree, active else { return }
    let timeout = handsFreeSilenceTimeout
    silenceTimer = Task { [weak self] in
      try? await Task.sleep(for: timeout)
      guard let self, !Task.isCancelled, mine == self.generation, self.handsFree, self.active else { return }
      self.stop(sendControl: true)
      self.notice = "Silent — returned to standby."
    }
  }

  static let errorEndCodes: Set<String> = [
    "budget", "voice_cap", "no_key", "upstream", "unavailable", "gesture", "revoked"
  ]

  static func isErrorEndCode(_ code: String?) -> Bool {
    guard let normalized = code?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
          !normalized.isEmpty else { return false }
    return errorEndCodes.contains(normalized)
  }

  private func receive(_ ws: any VoiceSocket, generation mine: UInt) async {
    do {
      while !Task.isCancelled {
        let message = try await ws.receive()
        guard mine == generation else { return }
        switch message {
        case .data(let pcm):
          guard !ignoreReply, (handsFree || !recording) else { continue }
          if handsFree { silenceTimer?.cancel() }
          waitingForReplyAudio = false
          if !replyStarted { audio.beginReply(); replyStarted = true; replyFinished = false }
          if handsFree { phase = .replying } else { ptt.reply(); phase = ptt.phase }
          try audio.play(pcm)
        case .string(let text):
          guard let data = text.data(using: .utf8), let event = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
          switch event["type"] as? String {
          case "ready":
            guard phase == .connecting else { continue }
            hubVoiceDisabled = false
            deadline?.cancel(); deadline = nil
            if handsFree {
              beginHandsFreeCapture(generation: mine)
            } else {
              perform(ptt.ready()); phase = ptt.phase
            }
          case "speech_started":
            guard handsFree else { continue }
            silenceTimer?.cancel()
            handsFreeAwaitingSpeech = false
            let shouldBarge = replyStarted || phase == .replying || phase == .waiting || handsFreePendingTools
            handsFreePendingTools = false
            if shouldBarge {
              let played = audio.interrupt()
              replyStarted = false
              replyFinished = false
              ignoreReply = true
              awaitingBarge = true
              waitingForReplyAudio = true
              enqueue(VoiceControl(type: "barge", playedMs: Double(played)))
            } else {
              ignoreReply = false
              waitingForReplyAudio = false
            }
            phase = .recording
          case "transcript":
            if handsFree, !handsFreeAwaitingSpeech, phase == .recording {
              silenceTimer?.cancel()
              phase = .waiting
            }
            transcript = String((event["text"] as? String ?? "").prefix(4000))
            onTurnSaved()
          case "reply.delta":
            if handsFree { silenceTimer?.cancel() }
            if !ignoreReply { reply = String((reply + (event["text"] as? String ?? "")).prefix(4000)) }
          case "tool":
            if handsFree {
              handsFreePendingTools = true
              silenceTimer?.cancel()
              if phase == .recording { phase = .waiting }
            }
          case "reply.done":
            // The hub truncates old audio on barge, but its done can arrive later.
            if !ignoreReply, !waitingForReplyAudio {
              handsFreePendingTools = (event["hasToolCalls"] as? Bool) == true
              reply = String((event["text"] as? String ?? "").prefix(4000))
              audio.finishReply(itemId: event["itemId"] as? String, audioMs: event["audioMs"] as? Double)
              replyStarted = false
              replyFinished = true
              finishReplyIfDrained()
              onTurnSaved()
            }
          case "confirmation.readback": notice = event["text"] as? String
          case "barged":
            awaitingBarge = false
            handsFreePendingTools = false
            ignoreReply = !handsFree && recording
            if handsFree {
              _ = audio.interrupt()
              replyStarted = false
              replyFinished = false
              phase = .recording
            }
          case "notice": notice = event["message"] as? String
          case "error":
            let message = event["message"] as? String ?? "The hub reported a voice error."
            lastServerError = message
            notice = nil
            error = message
          case "end":
            let reason = event["reason"] as? String ?? "Voice ended."
            let code = event["code"] as? String
            if Self.isErrorEndCode(code) {
              fail(reason)
            } else {
              stop(sendControl: false)
              notice = reason
            }
            return
          default: break
          }
        @unknown default: break
        }
      }
    } catch {
      guard mine == generation else { return }
      let serverMessage = lastServerError
      let status = (ws.response as? HTTPURLResponse)?.statusCode
      fail(serverMessage ?? (error as? VoiceFailure)?.message ?? VoiceConnection.failureMessage(status: status),
           hubVoiceDisabled: serverMessage == nil && (error as? VoiceFailure) == nil && status == 404)
    }
  }

  private func capturePendingPCM(stopping: Bool = false) {
    for pcm in audio.drainCapturedPCM(stopping: stopping) {
      ptt.append(pcm.count)
      enqueue(.data(pcm))
    }
  }

  private func enqueue(_ control: VoiceControl) {
    if let message = try? control.message() { enqueue(message) }
  }

  private func enqueue(_ message: URLSessionWebSocketTask.Message) {
    guard let ws = socket else { return }
    queuedBytes += Self.size(message)
    guard queuedBytes <= 192_000, outbox.count < 300 else {
      fail("Voice upload fell behind. Check the hub connection and start again.")
      return
    }
    outbox.append(message)
    guard sender == nil else { return }
    let mine = generation
    sender = Task {
      do {
        while !outbox.isEmpty, mine == generation {
          let next = outbox.removeFirst()
          queuedBytes -= Self.size(next)
          try await ws.send(next)
        }
        if mine == generation { sender = nil }
      } catch {
        if mine == generation {
          let status = (ws.response as? HTTPURLResponse)?.statusCode
          fail(VoiceConnection.failureMessage(status: status), hubVoiceDisabled: status == 404)
        }
      }
    }
  }

  private static func size(_ message: URLSessionWebSocketTask.Message) -> Int {
    switch message {
    case .data(let data): return data.count
    case .string(let text): return text.utf8.count
    @unknown default: return 0
    }
  }

  private func finishReplyIfDrained() {
    guard !ignoreReply, (handsFree || !recording) else { return }
    for control in audio.playbackAcknowledgements() { enqueue(control) }
    guard replyFinished, audio.drained else { return }
    replyStarted = false; replyFinished = false
    if handsFree {
      if handsFreePendingTools {
        silenceTimer?.cancel()
        phase = .waiting
      } else {
        handsFreeAwaitingSpeech = true
        phase = .recording
        armHandsFreeSilenceTimer(generation: generation)
      }
    } else {
      ptt.replyDone(); phase = ptt.phase
    }
  }

  func stop(sendControl: Bool = true) {
    generation &+= 1
    connectionTask?.cancel(); receiver?.cancel(); sender?.cancel()
    deadline?.cancel(); deadline = nil
    silenceTimer?.cancel(); silenceTimer = nil
    connectionTask = nil; receiver = nil; sender = nil
    let ws = socket
    let session = transport
    if sendControl, let ws, let message = try? VoiceControl(type: "stop").message() {
      // A normal idle disconnect may send stop. It must not keep a socket
      // alive indefinitely if the network stalls.
      Task { try? await ws.send(message) }
      Task {
        try? await Task.sleep(for: .milliseconds(250))
        ws.cancel(with: .normalClosure, reason: nil)
        session?.invalidateAndCancel()
      }
    } else {
      ws?.cancel(with: .normalClosure, reason: nil)
      session?.invalidateAndCancel()
    }
    socket = nil
    transport = nil
    outbox = []; queuedBytes = 0
    audio.stop()
    ptt.reset(); handsFree = false; ignoreReply = false; awaitingBarge = false; micHeld = false
    replyStarted = false; replyFinished = false; waitingForReplyAudio = false
    handsFreeAwaitingSpeech = false; handsFreePendingTools = false; lastServerError = nil
    phase = .idle
  }

  @discardableResult
  func enableVoiceOnHub() async -> Bool {
    guard !enablingHubVoice else { return false }
    enablingHubVoice = true
    error = nil
    notice = "Enabling voice on the hub…"
    defer { enablingHubVoice = false }
    do {
      let config = try connection()
      let warning: String?
      if let toggleHubVoice {
        warning = try await toggleHubVoice(config, true)
      } else {
        warning = try await Self.postVoiceToggle(config: config, enable: true)
      }
      hubVoiceDisabled = false
      error = nil
      notice = warning ?? "Voice enabled on the hub for all paired devices. Press Talk to start."
      return true
    } catch {
      notice = nil
      self.error = (error as? VoiceFailure)?.message ?? error.localizedDescription
      return false
    }
  }

  static func postVoiceToggle(config: VoiceConnection, enable: Bool, session: URLSession? = nil) async throws -> String? {
    let ownedSession = session == nil ? URLSession(configuration: .ephemeral) : nil
    defer { ownedSession?.invalidateAndCancel() }
    let client = session ?? ownedSession!
    var request = URLRequest(url: config.toggleURL)
    request.httpMethod = "POST"
    request.timeoutInterval = 10
    request.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
    request.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(["enable": enable])
    let (data, response) = try await client.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode
    let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    guard let status, (200..<300).contains(status) else {
      switch status {
      case 401, 403:
        throw VoiceFailure("Voice sign-in failed. Check the paired hub daemon token.")
      case 404:
        throw VoiceFailure("This hub doesn't support remote voice toggle yet. Update the hub or set OPENAGI_VOICE=1 on it.")
      default:
        let detail = (json?["message"] as? String) ?? (json?["error"] as? String)
        if let detail, !detail.isEmpty { throw VoiceFailure(detail) }
        throw VoiceFailure("Couldn't enable voice on the hub\(status.map { " (HTTP \($0))" } ?? "").")
      }
    }
    if let warning = json?["warning"] as? String, !warning.isEmpty { return warning }
    return nil
  }

  private func fail(_ message: String, hubVoiceDisabled: Bool = false) {
    stop(sendControl: false)
    notice = nil
    error = message
    self.hubVoiceDisabled = hubVoiceDisabled
  }
}
