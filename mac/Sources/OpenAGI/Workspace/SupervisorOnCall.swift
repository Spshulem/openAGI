import AppKit
import AVFoundation
import Combine
import Intents
import UserNotifications

enum OnCallAlertMode: String, CaseIterable {
  case off = "Off"
  case ping = "Ping"
  case speak = "Speak"
}

struct OnCallInbox {
  let startedAt: Date
  private(set) var cursor = 0
  private var considered = Set<String>()
  private var pending: [(id: String, created: Date)] = []

  init(startedAt: Date) { self.startedAt = startedAt }

  mutating func ingest(_ feed: OutreachFeedResponse, now: Date) {
    // A hub reset may restart the sequence. Never replay past decisions.
    cursor = feed.cursor
    pending.removeAll { now.timeIntervalSince($0.created) >= 120 }
    for item in feed.items {
      guard item.type == "fleet-question", item.sourceKind == "fleet", let id = item.sourceId else { continue }
      guard item.needsDecision, item.status == "unseen" || item.status == "seen" else {
        pending.removeAll { $0.id == id }
        continue
      }
      guard let created = item.createdAt, created >= startedAt,
            abs(now.timeIntervalSince(created)) < 120, considered.insert(id).inserted else { continue }
      pending.append((id, created))
    }
  }

  var pendingIDs: [String] { pending.map(\.id) }

  func createdDate(for id: String) -> Date? {
    pending.first(where: { $0.id == id })?.created
  }

  mutating func requeue(_ id: String, createdAt: Date) {
    guard !pending.contains(where: { $0.id == id }) else { return }
    pending.insert((id, createdAt), at: 0)
  }

  mutating func remove(_ ids: Set<String>) { pending.removeAll { ids.contains($0.id) } }

  mutating func discardPending() { pending.removeAll() }
}

@MainActor
final class SupervisorOnCall: ObservableObject {
  static let shared: SupervisorOnCall = {
    let state = AppState.shared
    let voice = VoiceSession(connection: {
      // Use precisely the hub and bearer the Workspace uses for /message and
      // /conversations/supervisor/messages. Capture and Quick Ask can point elsewhere.
      try VoiceConnection(base: state.baseURL.absoluteString, token: state.authToken() ?? "")
    }, resumeThread: true)
    let defaults = UserDefaults.standard
    let stayOnAllDay = defaults.object(forKey: PrefKey.stayOnAllDay) as? Bool ?? true
    let autoListen = defaults.object(forKey: PrefKey.autoListenAfterAlert) as? Bool ?? true
    let wakeEnabled = defaults.object(forKey: PrefKey.wakeWordEnabled) as? Bool ?? false
    let wakeWords = defaults.string(forKey: PrefKey.wakeKeywords) ?? LocalKeywordMatcher.defaultKeywords
    return SupervisorOnCall(voice: voice,
      readFeed: { try await state.get("/outreach/feed?since=\($0)", timeout: 6) },
      readQuestions: {
        let state: FleetState = try await state.get("/fleet/api/state", timeout: 6)
        return state.questions
      },
      inQuietHours: {
        let config: QuietState = try await state.get("/outreach/config", timeout: 6)
        return config.quietNow ?? true
      },
      focusAllowsSpeech: {
        let center = INFocusStatusCenter.default
        return SupervisorOnCall.focusStatusAllowsSpeech(
          authorizationStatus: center.authorizationStatus,
          isFocused: center.focusStatus.isFocused
        )
      },
      isOtherAppUsingMic: { selfCapturing in
        CallAudioActivity.isAnotherAppUsingMicrophone(selfCapturing: selfCapturing)
      },
      keywordDetector: AppleLocalKeywordListener(),
      stayOnAllDay: stayOnAllDay,
      autoListenAfterAlert: autoListen,
      wakeWordEnabled: wakeEnabled,
      wakeKeywords: wakeWords,
      persistPreferences: true,
      onTurnSaved: { Task { await SharedSupervisorClient.shared.refreshMessages() } })
  }()

  nonisolated static func focusStatusAllowsSpeech(
    authorizationStatus: INFocusStatusAuthorizationStatus,
    isFocused: Bool?
  ) -> Bool {
    switch authorizationStatus {
    case .notDetermined:
      return true
    case .authorized:
      return isFocused != true
    default:
      return false
    }
  }

  private enum PrefKey {
    static let stayOnAllDay = "openagi.oncall.stayOnAllDay"
    static let autoListenAfterAlert = "openagi.oncall.autoListenAfterAlert"
    static let wakeWordEnabled = "openagi.oncall.wakeWordEnabled"
    static let wakeKeywords = "openagi.oncall.wakeKeywords"
  }

  @Published private(set) var enabled = false
  @Published private(set) var muted = false
  @Published private(set) var alertMode: OnCallAlertMode = .off
  @Published private(set) var target: FleetQuestion?
  @Published private(set) var status = "Off"
  @Published private(set) var speakingAlert = false
  @Published private(set) var manuallyHolding = false
  @Published private(set) var interruption: String?
  @Published private(set) var busyOnCall = false
  @Published private(set) var wakeWordListening = false
  @Published private(set) var stayOnAllDay: Bool
  @Published private(set) var autoListenAfterAlert: Bool
  @Published private(set) var wakeWordEnabled: Bool
  @Published private(set) var wakeKeywords: String

  let voice: VoiceSession
  private let readFeed: (Int) async throws -> OutreachFeedResponse
  private let readQuestions: () async throws -> [FleetQuestion]
  private let inQuietHours: () async throws -> Bool
  private let focusAllowsSpeech: () -> Bool
  private let deliver: (FleetQuestion) -> Void
  private let speech: OnCallSpeech
  private let isOtherAppUsingMic: (Bool) -> Bool
  private let keywordDetector: (any LocalKeywordDetector)?
  private let persistPreferences: Bool
  private let idleDelay: Duration
  private let pollDelay: Duration
  private let callPollDelay: Duration
  private let handsFreeSilenceTimeout: Duration
  private var inbox: OnCallInbox?
  private var subscription: AnyCancellable?
  private var idleTimer: Task<Void, Never>?
  private var holdTimer: Task<Void, Never>?
  private var monitor: Task<Void, Never>?
  private var polling: Task<Void, Never>?
  private var callMonitor: Task<Void, Never>?
  private var wakeSyncTask: Task<Void, Never>?
  private var refreshFeed: AsyncStream<Void>.Continuation?
  private var observerTokens: [(NotificationCenter, NSObjectProtocol)] = []
  private var lockObserverTokens: [NSObjectProtocol] = []
  private var spokenCandidate: FleetQuestion?
  private var spokenCandidateCreatedAt: Date?
  private var pausedBySystem = false
  private var sessionInactive = false
  private var screenLocked = false
  private var displayAsleep = false
  private var systemAsleep = false

  private var sessionUnavailable: Bool { sessionInactive || screenLocked || displayAsleep || systemAsleep }

  init(voice: VoiceSession,
       readFeed: @escaping (Int) async throws -> OutreachFeedResponse,
       readQuestions: @escaping () async throws -> [FleetQuestion],
       inQuietHours: @escaping () async throws -> Bool,
       focusAllowsSpeech: @escaping () -> Bool,
       deliver: ((FleetQuestion) -> Void)? = nil,
       speech: OnCallSpeech? = nil,
       isOtherAppUsingMic: @escaping (Bool) -> Bool = { _ in false },
       keywordDetector: (any LocalKeywordDetector)? = nil,
       idleDelay: Duration = .seconds(20), pollDelay: Duration = .seconds(12),
       callPollDelay: Duration = .seconds(3),
       handsFreeSilenceTimeout: Duration = .seconds(30),
       stayOnAllDay: Bool = false,
       autoListenAfterAlert: Bool = false,
       wakeWordEnabled: Bool = false,
       wakeKeywords: String = LocalKeywordMatcher.defaultKeywords,
       persistPreferences: Bool = false,
       onTurnSaved: @escaping () -> Void = {}) {
    self.voice = voice
    self.readFeed = readFeed
    self.readQuestions = readQuestions
    self.inQuietHours = inQuietHours
    self.focusAllowsSpeech = focusAllowsSpeech
    self.deliver = deliver ?? Self.ping
    self.speech = speech ?? OnCallSpeech()
    self.isOtherAppUsingMic = isOtherAppUsingMic
    self.keywordDetector = keywordDetector
    self.idleDelay = idleDelay
    self.pollDelay = pollDelay
    self.callPollDelay = callPollDelay
    self.handsFreeSilenceTimeout = handsFreeSilenceTimeout
    self.stayOnAllDay = stayOnAllDay
    self.autoListenAfterAlert = autoListenAfterAlert
    self.wakeWordEnabled = wakeWordEnabled
    self.wakeKeywords = wakeKeywords
    self.persistPreferences = persistPreferences
    self.speech.onDone = { [weak self] heard in
      guard let self else { return }
      let finishedCandidate = self.spokenCandidate
      if heard, self.target == nil { self.target = finishedCandidate }
      self.spokenCandidate = nil
      self.spokenCandidateCreatedAt = nil
      self.speakingAlert = false
      self.updateStatus()
      if heard, self.autoListenAfterAlert, self.enabled, !self.muted, !self.busyOnCall, !self.sessionUnavailable, !self.voice.active {
        self.startHandsFreeReply(for: finishedCandidate ?? self.target, gesture: "mic")
      } else {
        self.syncWakeWordState()
        self.outreachChanged()
      }
    }
    self.keywordDetector?.onKeyword = { [weak self] matched in
      guard let self else { return }
      self.wakeWordListening = false
      guard self.enabled, !self.muted, !self.busyOnCall, !self.sessionUnavailable, !self.voice.active, !self.speakingAlert else {
        return
      }
      self.interruption = "Heard \"\(matched)\" — listening (30s hands-free)."
      self.startHandsFreeReply(for: self.target, gesture: "wake")
    }
    self.keywordDetector?.onError = { [weak self] message in
      guard let self else { return }
      self.wakeWordListening = false
      if self.enabled && self.wakeWordEnabled {
        self.interruption = message
      }
      self.updateStatus()
    }
    voice.onTurnSaved = onTurnSaved
    voice.onDeviceFailure = { [weak self] in self?.pause("Audio device changed or stopped. Unmute to try again.") }
    subscription = voice.$phase.removeDuplicates().sink { [weak self] phase in
      self?.phaseChanged(phase)
    }
  }

  func start() {
    guard !enabled, !sessionUnavailable else { return }
    enabled = true
    muted = false
    pausedBySystem = false
    interruption = nil
    startCallMonitor()
    refreshCallState()
    updateStatus()
    syncWakeWordState()
  }

  func end() {
    enabled = false
    muted = false
    pausedBySystem = false
    busyOnCall = false
    interruption = nil
    stopCallMonitor()
    stopWakeWord()
    setAlertMode(.off)
    clearTarget()
    cutAudio()
    updateStatus()
  }

  func toggleMute() {
    guard enabled, !sessionUnavailable else { return }
    if muted {
      muted = false
      pausedBySystem = false
      interruption = nil
      refreshCallState()
      updateStatus()
      syncWakeWordState()
    } else {
      pause(nil, systemInitiated: false)
    }
  }

  func pause(_ reason: String?, systemInitiated: Bool = false) {
    guard enabled else { return }
    let wasManuallyMuted = muted && !pausedBySystem
    muted = true
    pausedBySystem = systemInitiated && !wasManuallyMuted
    if !wasManuallyMuted { interruption = reason }
    stopWakeWord()
    cutAudio()
    updateStatus()
  }

  func setStayOnAllDay(_ on: Bool) {
    stayOnAllDay = on
    if persistPreferences { UserDefaults.standard.set(on, forKey: PrefKey.stayOnAllDay) }
  }

  func setAutoListenAfterAlert(_ on: Bool) {
    autoListenAfterAlert = on
    if persistPreferences { UserDefaults.standard.set(on, forKey: PrefKey.autoListenAfterAlert) }
  }

  func setWakeWordEnabled(_ on: Bool) {
    wakeWordEnabled = on
    if persistPreferences { UserDefaults.standard.set(on, forKey: PrefKey.wakeWordEnabled) }
    if on { interruption = nil }
    syncWakeWordState()
    updateStatus()
  }

  func setWakeKeywords(_ raw: String) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    wakeKeywords = trimmed.isEmpty ? LocalKeywordMatcher.defaultKeywords : trimmed
    if persistPreferences { UserDefaults.standard.set(wakeKeywords, forKey: PrefKey.wakeKeywords) }
    if wakeWordEnabled && enabled {
      stopWakeWord()
      syncWakeWordState()
    }
  }

  func startHandsFreeReply(for question: FleetQuestion? = nil, gesture: String = "mic") {
    guard enabled, !muted, !sessionUnavailable, !speakingAlert else { return }
    if let question { target = question }
    stopWakeWord()
    idleTimer?.cancel()
    holdTimer?.cancel()
    manuallyHolding = false
    let focus = (question ?? target).map(VoiceFocus.question) ?? VoiceFocus()
    voice.startHandsFree(focus: focus, gesture: gesture, silenceTimeout: handsFreeSilenceTimeout)
    updateStatus()
  }

  func toggleHandsFree() {
    if voice.handsFree && voice.active {
      voice.stop(sendControl: true)
      interruption = nil
      updateStatus()
      syncWakeWordState()
    } else {
      interruption = nil
      startHandsFreeReply(for: target, gesture: "mic")
    }
  }

  private func startCallMonitor() {
    callMonitor?.cancel()
    let delay = callPollDelay
    callMonitor = Task { [weak self] in
      while !Task.isCancelled {
        self?.refreshCallState()
        try? await Task.sleep(for: delay)
      }
    }
  }

  private func stopCallMonitor() {
    callMonitor?.cancel()
    callMonitor = nil
  }

  func refreshCallState() {
    guard enabled, !muted, !sessionUnavailable else {
      if busyOnCall { busyOnCall = false; updateStatus() }
      return
    }
    let selfCapturing = voice.capturingAudio || (keywordDetector?.isRunning == true)
    let otherMic = isOtherAppUsingMic(selfCapturing)
    guard otherMic != busyOnCall else { return }
    busyOnCall = otherMic
    if otherMic {
      stopWakeWord()
      if speakingAlert {
        if let interrupted = spokenCandidate {
          inbox?.requeue(interrupted.id, createdAt: spokenCandidateCreatedAt ?? Date())
        }
        cancelSpeech()
      }
      if voice.handsFree && voice.active { voice.stop(sendControl: true) }
      interruption = "Paused alerts while you're on another call."
    } else {
      if interruption == "Paused alerts while you're on another call." { interruption = nil }
      syncWakeWordState()
      outreachChanged()
    }
    updateStatus()
  }

  private func syncWakeWordState(phase: VoicePTT.Phase? = nil) {
    wakeSyncTask?.cancel()
    let voiceActive = (phase ?? voice.phase) != .idle
    guard enabled, wakeWordEnabled, !muted, !busyOnCall, !sessionUnavailable, !voiceActive, !speakingAlert,
          let detector = keywordDetector else {
      stopWakeWord()
      return
    }
    guard !detector.isRunning else {
      wakeWordListening = true
      updateStatus(phase)
      return
    }
    let keywords = LocalKeywordMatcher.parseKeywords(wakeKeywords)
    wakeSyncTask = Task { [weak self] in
      guard let self, !Task.isCancelled,
            self.enabled, self.wakeWordEnabled, !self.muted, !self.busyOnCall,
            !self.sessionUnavailable, !self.voice.active, !self.speakingAlert else {
        return
      }
      let started = await detector.start(keywords: keywords)
      guard !Task.isCancelled,
            self.enabled, self.wakeWordEnabled, !self.muted, !self.busyOnCall,
            !self.sessionUnavailable, !self.voice.active, !self.speakingAlert else {
        detector.stop()
        self.wakeWordListening = false
        return
      }
      self.wakeWordListening = started
      self.updateStatus()
    }
  }

  private func stopWakeWord() {
    wakeSyncTask?.cancel()
    wakeSyncTask = nil
    keywordDetector?.stop()
    wakeWordListening = false
  }

  private func cutAudio() {
    idleTimer?.cancel()
    holdTimer?.cancel()
    cancelSpeech()
    manuallyHolding = false
    voice.stop(sendControl: false)
  }

  func press(_ source: VoicePTT.Source) {
    guard enabled, !muted, !sessionUnavailable, !speakingAlert else { return }
    stopWakeWord()
    if source == .mic { manuallyHolding = true }
    if !voice.active { interruption = nil }
    voice.press(source, focus: target.map(VoiceFocus.question) ?? VoiceFocus())
  }

  func release(_ source: VoicePTT.Source) {
    guard enabled, !muted else { return }
    if source == .mic { manuallyHolding = false }
    voice.release(source)
    if !voice.isHeld && voice.phase == .connecting {
      // If the key went up during permission or handshake, its completion
      // cannot start capture. A fresh hold starts a fresh attempt.
      voice.stop(sendControl: false)
      interruption = "Hold until Listening appears, then speak."
    }
  }

  func cancelManualHold() {
    guard manuallyHolding else { return }
    cutAudio()
  }

  func clearTarget() {
    target = nil
    // Keep the current turn's target stable until the next explicit hold.
  }

  func clearInterruption() {
    interruption = nil
  }

  func selectTarget(_ question: FleetQuestion) {
    guard enabled else { return }
    target = question
  }

  private func phaseChanged(_ phase: VoicePTT.Phase) {
    idleTimer?.cancel()
    holdTimer?.cancel()
    updateStatus(phase)
    guard enabled, !muted else { return }
    if phase == .idle {
      manuallyHolding = false
      if interruption?.hasPrefix("Heard \"") == true { interruption = nil }
      syncWakeWordState(phase: .idle)
      return
    }
    // Cancel any pending wake-word startup whenever a voice session becomes active.
    stopWakeWord()
    // Hands-free sessions manage their own 30-second silence auto-standby timer.
    if voice.handsFree {
      if phase == .waiting || phase == .replying {
        idleTimer = Task { [weak self] in
          try? await Task.sleep(for: .seconds(110))
          guard let self, !Task.isCancelled else { return }
          self.interruption = "Voice reply timed out. Returned to standby."
          self.voice.stop(sendControl: false)
        }
      }
      return
    }
    if phase == .recording {
      holdTimer = Task { [weak self] in
        try? await Task.sleep(for: .seconds(45))
        guard !Task.isCancelled else { return }
        self?.pause("The talk button was held too long. Unmute to try again.")
      }
    } else if phase == .ready || phase == .waiting || phase == .replying {
      // Leave a short window for a follow-up, including the hub's spoken
      // confirmation readback. A stuck reply still gets a bounded lifetime.
      let delay = phase == .ready ? idleDelay : .seconds(110)
      idleTimer = Task { [weak self] in
        try? await Task.sleep(for: delay)
        guard let self, !Task.isCancelled else { return }
        if phase != .ready { self.interruption = "Voice reply timed out. Hold to reconnect." }
        self.voice.stop(sendControl: false)
      }
    }
  }

  private func updateStatus(_ phase: VoicePTT.Phase? = nil) {
    if !enabled { status = "Off"; return }
    if muted { status = "Muted"; return }
    if speakingAlert { status = "Speaking"; return }
    switch phase ?? voice.phase {
    case .idle, .ready:
      if busyOnCall { status = "Busy (on a call)" }
      else { status = wakeWordListening ? "Wake Word" : "Standby" }
    case .connecting: status = "Reconnecting"
    case .recording: status = voice.handsFree ? "Hands-Free" : "Listening"
    case .waiting: status = "Thinking"
    case .replying: status = "Speaking"
    }
  }

  func setAlertMode(_ mode: OnCallAlertMode) {
    guard alertMode != mode else { return }
    alertMode = mode
    cancelSpeech()
    syncWakeWordState()
    monitor?.cancel()
    polling?.cancel()
    refreshFeed?.finish()
    monitor = nil
    polling = nil
    refreshFeed = nil
    inbox = nil
    guard enabled, mode != .off else { return }
    inbox = OnCallInbox(startedAt: Date())
    let (updates, refresh) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
    refreshFeed = refresh
    monitor = Task { [weak self] in
      for await _ in updates {
        guard !Task.isCancelled else { return }
        await self?.checkOutreach()
      }
    }
    // The existing app SSE nudges the feed. Also catch a missed event after
    // reconnecting; neither path opens a voice connection.
    let delay = pollDelay
    polling = Task {
      while !Task.isCancelled {
        refresh.yield(())
        try? await Task.sleep(for: delay)
      }
    }
  }

  func outreachChanged() { refreshFeed?.yield(()) }

  func requestFocusSharing() {
    guard enabled, alertMode == .speak else { return }
    INFocusStatusCenter.default.requestAuthorization { _ in }
  }

  private func checkOutreach() async {
    guard var inbox, enabled, alertMode != .off else { return }
    do {
      let feed = try await readFeed(inbox.cursor)
      guard !Task.isCancelled else { return }
      inbox.ingest(feed, now: Date())
      let candidates = inbox.pendingIDs
      guard !candidates.isEmpty else { self.inbox = inbox; return }
      guard !muted, !sessionUnavailable else {
        inbox.discardPending()
        self.inbox = inbox
        return
      }
      // Suppress alerts during quiet hours even if a turn is still in progress.
      let quiet = try await inQuietHours()
      guard !Task.isCancelled else { return }
      if quiet || muted || sessionUnavailable {
        inbox.discardPending()
        self.inbox = inbox
        return
      }
      guard status == "Standby" || status == "Wake Word" else { self.inbox = inbox; return }
      let questions = try await readQuestions()
      guard !Task.isCancelled else { return }
      if muted || sessionUnavailable {
        inbox.discardPending()
        self.inbox = inbox
        return
      }
      if busyOnCall {
        self.inbox = inbox
        return
      }
      let open = Dictionary(questions.filter(\.needsYou).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      let waiting = candidates.compactMap { open[$0] }
      inbox.remove(Set(candidates.filter { open[$0] == nil }))
      self.inbox = inbox
      guard enabled, alertMode != .off, (status == "Standby" || status == "Wake Word"), !busyOnCall, let first = waiting.first else { return }
      // Speak one decision, then reconsider the other still-open items once
      // the prompt finishes. A pinned follow-up is never replaced by a ping.
      if target == nil, alertMode == .speak, focusAllowsSpeech() {
        let created = self.inbox?.createdDate(for: first.id) ?? Date()
        self.inbox?.remove([first.id])
        stopWakeWord()
        spokenCandidate = first
        spokenCandidateCreatedAt = created
        speakingAlert = true
        updateStatus()
        speech.say("Supervisor needs a decision. \(String(first.title.prefix(120)))")
      } else {
        self.inbox?.remove(Set(waiting.map(\.id)))
        // Ordinary Notification Center delivery honors the system's Focus rules.
        // For privacy these notifications have no decision text on the lock screen.
        for question in waiting { deliver(question) }
      }
    } catch {
      // The Needs You list stays authoritative. Don't interrupt when we cannot
      // establish both quiet-hours policy and that the question is still open.
    }
  }

  private func cancelSpeech() {
    speech.stop()
    spokenCandidate = nil
    spokenCandidateCreatedAt = nil
    speakingAlert = false
    updateStatus()
  }

  private struct QuietState: Decodable { let quietNow: Bool? }
  nonisolated static let notificationKey = "supervisorOnCallQuestion"

  private static func ping(_ question: FleetQuestion) {
    let content = UNMutableNotificationContent()
    content.title = "Supervisor · Needs You"
    content.body = "A decision is ready for review."
    content.sound = .default
    content.userInfo = [notificationKey: question.id]
    UNUserNotificationCenter.current().add(
      UNNotificationRequest(identifier: "supervisor-on-call-\(question.id)", content: content, trigger: nil))
  }

  func openDecision(_ id: String) async {
    SupervisorWindowController.shared.show(channel: .general)
    if let question = try? await readQuestions().first(where: { $0.id == id && $0.needsYou }) {
      selectTarget(question)
      SupervisorWindowController.shared.showQuestion(question.id)
    }
  }

  private func maybeAutoResumeAfterSystemEvent() {
    guard stayOnAllDay, enabled, muted, pausedBySystem, !sessionUnavailable else { return }
    muted = false
    pausedBySystem = false
    interruption = nil
    refreshCallState()
    updateStatus()
    syncWakeWordState()
    outreachChanged()
  }

  func observeSession(workspace: NotificationCenter = NSWorkspace.shared.notificationCenter,
                      lockCenter: NotificationCenter = DistributedNotificationCenter.default()) {
    guard observerTokens.isEmpty else { return }
    func observe(_ name: Notification.Name, _ change: @escaping @MainActor (SupervisorOnCall) -> Void) {
      let observer = workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { if let self { change(self) } }
      }
      observerTokens.append((workspace, observer))
    }
    observe(NSWorkspace.sessionDidResignActiveNotification) { $0.sessionInactive = true; $0.pause("Session changed. Unmute to go back on call.", systemInitiated: true) }
    observe(NSWorkspace.sessionDidBecomeActiveNotification) { $0.sessionInactive = false; $0.maybeAutoResumeAfterSystemEvent() }
    observe(NSWorkspace.willSleepNotification) { $0.systemAsleep = true; $0.pause("Mac went to sleep. Unmute to go back on call.", systemInitiated: true) }
    observe(NSWorkspace.didWakeNotification) { $0.systemAsleep = false; $0.maybeAutoResumeAfterSystemEvent() }
    observe(NSWorkspace.screensDidSleepNotification) { $0.displayAsleep = true; $0.pause("Display went to sleep. Unmute to go back on call.", systemInitiated: true) }
    observe(NSWorkspace.screensDidWakeNotification) { $0.displayAsleep = false; $0.maybeAutoResumeAfterSystemEvent() }

    // Locking need not put the display to sleep or switch users.
    for (name, locked) in [("com.apple.screenIsLocked", true), ("com.apple.screenIsUnlocked", false)] {
      lockObserverTokens.append(lockCenter.addObserver(forName: .init(name), object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.screenLocked = locked
          if locked { self?.pause("Screen locked. Unmute to go back on call.", systemInitiated: true) }
          else { self?.maybeAutoResumeAfterSystemEvent() }
        }
      })
    }
  }
}

@MainActor
class OnCallSpeech: NSObject, AVSpeechSynthesizerDelegate {
  private let synthesizer = AVSpeechSynthesizer()
  private var current: AVSpeechUtterance?
  var onDone: (Bool) -> Void = { _ in }

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  func say(_ text: String) {
    stop()
    let utterance = AVSpeechUtterance(string: text)
    utterance.voice = AVSpeechSynthesisVoice(language: Locale.current.identifier)
    current = utterance
    synthesizer.speak(utterance)
  }

  func stop() {
    current = nil
    synthesizer.stopSpeaking(at: .immediate)
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    finished(ObjectIdentifier(utterance), heard: true)
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    finished(ObjectIdentifier(utterance), heard: false)
  }

  private nonisolated func finished(_ id: ObjectIdentifier, heard: Bool) {
    Task { @MainActor [weak self] in
      guard let self, self.current.map(ObjectIdentifier.init) == id else { return }
      self.current = nil
      self.onDone(heard)
    }
  }
}
