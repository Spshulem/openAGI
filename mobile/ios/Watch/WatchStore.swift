import AVFoundation
import Foundation
import WidgetKit
import Observation
import SupervisorChannelsKit
import WatchConnectivity
import os

/// What the WatchConnectivity link does, for diagnosing the paired
/// simulators and devices (Console: subsystem sh.openagi.link).
let watchLinkLog = Logger(subsystem: "sh.openagi.link", category: "watch")

/// Carries a value the compiler cannot prove Sendable (a WatchConnectivity
/// payload of plist types) into a closure that only reads it.
struct WatchSendableBox<Value>: @unchecked Sendable {
    let value: Value
}

/// The Watch's state: the phone's latest picture (cards, catch-up), the
/// actions the owner confirmed here and where each one is, and hold-to-talk
/// recordings waiting for their transcript.
///
/// The Watch has no hub credential. Every confirmed action goes to the
/// iPhone (immediately when it is in reach, otherwise queued by the system
/// until it is), keeps its idempotency key, and shows "queued" until the
/// phone reports what the hub said.
@MainActor
@Observable
final class WatchStore: NSObject {
    static let shared = WatchStore()

    enum Transcript: Equatable, Codable {
        case recording
        case waiting
        case ready(String)
        case failed(String)
    }

    private(set) var snapshot: SupervisorWatchSnapshot?
    private(set) var outbox = SupervisorActionOutbox()
    private(set) var transcripts: [String: Transcript] = [:]
    /// The latest recording not discarded: the Talk screen shows its
    /// transcript whenever it opens, even after leaving it mid-transcription.
    private(set) var lastRecording: String?
    /// The Supervisor's latest answer to a message from this Watch.
    private(set) var lastReply: WatchReply?
    /// Read answers aloud (Talk with Supervisor). On unless turned off.
    var speakReplies: Bool = UserDefaults.standard.object(forKey: "watch.speakReplies") as? Bool ?? true {
        didSet { UserDefaults.standard.set(speakReplies, forKey: "watch.speakReplies") }
    }
    @ObservationIgnored private let speech = AVSpeechSynthesizer()

    func speak(_ text: String) {
        if speech.isSpeaking { speech.stopSpeaking(at: .immediate) }
        let utterance = AVSpeechUtterance(string: text)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        speech.speak(utterance)
    }

    func stopSpeaking() { speech.stopSpeaking(at: .immediate) }
    private(set) var phoneReachable = false
    /// A notification button tapped on the Watch, waiting for confirmation.
    var pendingNotificationAction: SupervisorAnswerAction?

    @ObservationIgnored private let defaults = UserDefaults.standard
    @ObservationIgnored private var handedOff: Set<String> = []
    @ObservationIgnored private var currentHold: UUID?
    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var recordingId: String?
    @ObservationIgnored let isFixture = WatchFixture.isAnyFixture

    override init() {
        super.init()
        snapshot = SupervisorWatchLink.decode(SupervisorWatchSnapshot.self, from: defaults.dictionary(forKey: "watch.snapshot") ?? [:])
        outbox = SupervisorActionOutbox.decode(defaults.data(forKey: "watch.outbox"))
        handedOff = Set(defaults.stringArray(forKey: "watch.handedOff") ?? [])
        restoreRecording()
        if isFixture { WatchFixture.load(into: self) }
    }

    func start() {
        guard !isFixture, WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    // MARK: Actions

    /// The owner confirmed this action on the Watch.
    /// An action about to be confirmed, bound to the OpenAGI the Watch is
    /// showing now. It keeps that pairing through the confirmation, even if a
    /// snapshot from another OpenAGI arrives before Send.
    func prepared(_ action: SupervisorDeviceAction) -> SupervisorDeviceAction {
        var action = action
        if action.pairing == nil { action.pairing = snapshot?.pairing }
        return action
    }

    func submit(_ action: SupervisorDeviceAction) {
        // The pairing was stamped when the confirmation was prepared (see
        // `prepared`), never read from a later snapshot here; none known: the
        // phone parks it.
        guard outbox.enqueue(action) else { return }
        save()
        deliver()
    }

    /// The owner's "Try again": the phone resets its own copy (same key) and
    /// sends it again; a phone that never got it gets it now.
    func retry(_ id: String) {
        outbox.retry(id)
        handedOff.remove(id)
        save()
        send(.retry(actionId: id))
        deliver()
    }

    func state(of id: String) -> SupervisorActionState? { outbox.entry(id)?.state }

    func pending(forCard id: String) -> [SupervisorActionOutbox.Entry] { outbox.pending(forCard: id) }

    /// True when the latest snapshot from the iPhone no longer offers this
    /// action's decision (its card, or for per-question answers each of
    /// its questions): another device answered or it was resolved. Without a
    /// snapshot nothing is known, so it is not treated as closed.
    func closedElsewhere(_ action: SupervisorDeviceAction) -> Bool {
        guard let snapshot, let cardId = action.target.cardId else { return false }
        // Cards kept from before the hub became unreachable say nothing
        // about what was answered since.
        guard snapshot.hubReachable else { return false }
        // Past the 20 cards shown is not closed: only a card missing from the
        // full list of open decisions is.
        if let open = snapshot.openCardIds, !open.contains(cardId) { return true }
        guard let card = snapshot.cards.first(where: { $0.id == cardId }) else { return snapshot.openCardIds == nil }
        let itemIds = action.target.itemIds
        guard !itemIds.isEmpty else { return false }
        let open = Set(card.items.filter(\.isOpen).map(\.itemId))
        return !itemIds.contains(where: open.contains)
    }

    /// Hands queued actions to the phone. Each goes once through the
    /// system's queue (delivered when the phone is in reach, also after a
    /// relaunch); when the phone is reachable it is also sent at once.
    func deliver() {
        guard !isFixture, WCSession.isSupported(), WCSession.default.activationState == .activated else { return }
        let session = WCSession.default
        for entry in outbox.entries where !entry.state.isFinal {
            switch entry.state {
            case .queued, .failed(_, true): break
            default: continue
            }
            let payload = SupervisorWatchLink.encode(SupervisorWatchCommand.act(entry.action))
            if !handedOff.contains(entry.id) {
                session.transferUserInfo(payload)
                handedOff.insert(entry.id)
            }
            if session.isReachable {
                let id = entry.id
                // @Sendable: WatchConnectivity calls these on its own queue,
                // never the main actor.
                session.sendMessage(payload, replyHandler: { @Sendable reply in
                    let report = SupervisorWatchLink.decode(SupervisorPhoneReport.self, from: reply)
                    Task { @MainActor in if report != nil { WatchStore.shared.apply(.received(actionId: id)) } }
                }, errorHandler: { @Sendable error in
                    watchLinkLog.error("act \(id, privacy: .public) not delivered now: \(error.localizedDescription, privacy: .public); queued with the system")
                })
            }
        }
        save()
    }

    func apply(_ report: SupervisorPhoneReport) {
        switch report {
        case let .received(id):
            outbox.markWithPhone(id)
        case let .action(id, state):
            outbox.apply(id, state: state)
        case let .transcript(id, text):
            // Only for a recording still kept (not discarded or replaced).
            if transcripts[id] != nil { transcripts[id] = .ready(text) }
            saveRecording()
        case let .transcriptFailed(id, reason):
            if transcripts[id] != nil { transcripts[id] = .failed(reason) }
            saveRecording()
        case let .reply(id, text):
            // Only for a message sent from this Watch, and once.
            guard outbox.entry(id) != nil, lastReply?.actionID != id else { break }
            lastReply = WatchReply(actionID: id, text: text)
            if speakReplies { speak(text) }
        }
        save()
    }

    /// Marks exactly the catch-up that was on screen as seen. A newer one
    /// that arrived meanwhile (not shown) stays.
    func markCatchUpSeen(_ shown: SupervisorCatchUp, pairing: String?) {
        send(.catchUpSeen(shown.seenToken, pairing: pairing))
        // Locally too, so it does not show again before the next snapshot.
        if snapshot?.catchUp?.seenToken == shown.seenToken {
            snapshot?.catchUp = nil
            saveSnapshot()
        }
    }

    func openOnPhone(cardId: String) { send(.openOnPhone(cardId: cardId)) }

    func refresh() { send(.refresh) }

    private func send(_ command: SupervisorWatchCommand) {
        guard !isFixture, WCSession.isSupported(), WCSession.default.activationState == .activated else { return }
        let payload = SupervisorWatchLink.encode(command)
        if WCSession.default.isReachable {
            let box = WatchSendableBox(value: payload)
            WCSession.default.sendMessage(payload, replyHandler: nil) { @Sendable _ in WCSession.default.transferUserInfo(box.value) }
        } else {
            WCSession.default.transferUserInfo(payload)
        }
    }

    // MARK: Hold to talk

    /// Starts recording while the owner holds the button. Returns the
    /// recording's id, or nil when the microphone is not allowed.
    /// Called the moment the press begins (synchronously, before any await),
    /// so a release that comes first always wins.
    func beginHold() -> UUID {
        let hold = UUID()
        currentHold = hold
        return hold
    }

    /// Starts recording for `hold` unless it has already been released (for
    /// example while the microphone permission was being asked): no
    /// recording is ever left running with no release to stop it.
    func startRecording(for hold: UUID) async -> String? {
        guard currentHold == hold else { return nil }
        guard await AVAudioApplication.requestRecordPermission(), currentHold == hold else { return nil }
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .default)
            try audio.setActive(true)
            let id = "rec-\(UUID().uuidString.lowercased())"
            let url = FileManager.default.temporaryDirectory.appending(path: "\(id).m4a")
            let recorder = try AVAudioRecorder(url: url, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue
            ])
            guard recorder.record(forDuration: 60) else { return nil }
            self.recorder = recorder
            recordingId = id
            // Only the latest recording is shown: an older one's text is
            // no longer reachable, so it is not kept.
            transcripts = [id: .recording]
            lastRecording = id
            saveRecording()
            return id
        } catch {
            return nil
        }
    }

    /// Released: send the recording to the phone to be turned into text.
    /// Nothing is sent to the Supervisor until the owner confirms the text.
    func stopRecording() {
        currentHold = nil
        guard let recorder, let id = recordingId else { return }
        recorder.stop()
        self.recorder = nil
        recordingId = nil
        try? AVAudioSession.sharedInstance().setActive(false)
        guard WCSession.isSupported(), WCSession.default.activationState == .activated else {
            transcripts[id] = .failed("Your iPhone isn't connected. Nothing was sent.")
            saveRecording()
            return
        }
        WCSession.default.transferFile(recorder.url, metadata: ["recordingId": id])
        transcripts[id] = .waiting
        saveRecording()
    }

    func discardTranscript(_ id: String) {
        transcripts[id] = nil
        if lastRecording == id { lastRecording = nil }
        saveRecording()
    }

    // The latest recording and its text survive the Watch app being ended
    // while the phone turns it into text (the file transfer still completes).
    private struct SavedRecording: Codable { var id: String; var transcript: Transcript }

    private func saveRecording() {
        guard !isFixture else { return }
        let saved = lastRecording.flatMap { id in transcripts[id].map { SavedRecording(id: id, transcript: $0) } }
        defaults.set(saved.flatMap { try? JSONEncoder().encode($0) }, forKey: "watch.lastRecording")
    }

    private func restoreRecording() {
        guard !isFixture, let data = defaults.data(forKey: "watch.lastRecording"),
              var saved = try? JSONDecoder().decode(SavedRecording.self, from: data) else { return }
        // Recording when the app ended: it never reached the phone.
        if saved.transcript == .recording { saved.transcript = .failed("The recording stopped when the app closed. Nothing was sent.") }
        transcripts = [saved.id: saved.transcript]
        lastRecording = saved.id
    }

    // MARK: Persistence

    private func save() {
        if let data = outbox.encoded() { defaults.set(data, forKey: "watch.outbox") }
        defaults.set(Array(handedOff.filter { outbox.entry($0) != nil }), forKey: "watch.handedOff")
    }

    private func saveSnapshot() {
        if let snapshot { defaults.set(SupervisorWatchLink.encode(snapshot), forKey: "watch.snapshot") }
    }

    fileprivate func accept(_ fresh: SupervisorWatchSnapshot) {
        snapshot = fresh
        if let glance = fresh.glance, WatchGlanceFile.save(glance) {
            WidgetCenter.shared.reloadTimelines(ofKind: WatchGlanceFile.kind)
        }
        // The phone's last word on each Watch action, in case a report was
        // missed while out of reach.
        for (id, state) in fresh.actionStates where outbox.entry(id) != nil { outbox.apply(id, state: state) }
        saveSnapshot()
        save()
    }

    fileprivate func setReachable(_ reachable: Bool) {
        let regained = reachable && !phoneReachable
        phoneReachable = reachable
        guard reachable else { return }
        deliver()
        // Back in reach (wrist raised, Bluetooth back): a refresh asked for
        // while out of reach may never arrive, so ask for the phone's view now.
        if regained { refresh() }
    }

    /// UI-test and screenshot fixtures only.
    func loadFixture(snapshot: SupervisorWatchSnapshot, outbox: SupervisorActionOutbox, transcripts: [String: Transcript], phoneReachable: Bool = false) {
        self.snapshot = snapshot
        if let glance = snapshot.glance, WatchGlanceFile.save(glance) {
            WidgetCenter.shared.reloadTimelines(ofKind: WatchGlanceFile.kind)
        }
        self.outbox = outbox
        self.transcripts = transcripts
        self.phoneReachable = phoneReachable
        lastRecording = transcripts.keys.sorted().last
    }
}

extension WatchStore {
    /// For the log: the report's kind, id and state name, never its text.
    nonisolated static func logLabel(_ report: SupervisorPhoneReport) -> String {
        switch report {
        case let .received(id): return "received \(id)"
        case let .action(id, state): return "action \(id) \(stateName(state))"
        case let .transcript(id, _): return "transcript \(id)"
        case let .transcriptFailed(id, _): return "transcript failed \(id)"
        case let .reply(id, _): return "reply \(id)"
        }
    }

    nonisolated static func stateName(_ state: SupervisorActionState) -> String {
        switch state {
        case .queued: return "queued"
        case .withPhone: return "withPhone"
        case .sending: return "sending"
        case .delivered: return "delivered"
        case .accepted: return "accepted"
        case .held: return "held"
        case .notSent: return "notSent"
        case let .failed(_, retryable): return retryable ? "failed(retryable)" : "failed"
        case .unconfirmed: return "unconfirmed"
        }
    }
}

extension WatchStore: WCSessionDelegate {
    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        let snapshot = SupervisorWatchLink.decode(SupervisorWatchSnapshot.self, from: session.receivedApplicationContext)
        let reachable = session.isReachable
        watchLinkLog.notice("activated state=\(activationState.rawValue) reachable=\(reachable) companionInstalled=\(session.isCompanionAppInstalled) snapshot=\(snapshot != nil) error=\(error?.localizedDescription ?? "none", privacy: .public)")
        Task { @MainActor in
            if let snapshot { self.accept(snapshot) }
            self.setReachable(reachable)
            self.deliver()
            self.refresh()
        }
    }

    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        let reachable = session.isReachable
        watchLinkLog.notice("reachable=\(reachable)")
        Task { @MainActor in self.setReachable(reachable) }
    }

    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        guard let snapshot = SupervisorWatchLink.decode(SupervisorWatchSnapshot.self, from: applicationContext) else { return }
        watchLinkLog.notice("snapshot cards=\(snapshot.cards.count) hub=\(snapshot.hubReachable)")
        Task { @MainActor in self.accept(snapshot) }
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        guard let report = SupervisorWatchLink.decode(SupervisorPhoneReport.self, from: message) else { return }
        // The kind and id only: never transcript or message text.
        watchLinkLog.notice("report \(Self.logLabel(report), privacy: .public)")
        Task { @MainActor in self.apply(report) }
    }

    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        guard let report = SupervisorWatchLink.decode(SupervisorPhoneReport.self, from: userInfo) else { return }
        Task { @MainActor in self.apply(report) }
    }
}

struct WatchReply: Equatable, Sendable {
    let actionID: String
    let text: String
}
