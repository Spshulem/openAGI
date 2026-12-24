import Foundation
import Speech
import SupervisorChannelsKit
import WatchConnectivity
import os

private let phoneLinkLog = Logger(subsystem: "sh.openagi.link", category: "phone")

/// The iPhone side of the Apple Watch link. The Watch holds no hub credential:
/// this bridge sends its confirmed actions through `SupervisorActionCenter`
/// (the same card route, same keys) and reports every state back. It keeps
/// the Watch's picture of the Needs You cards and catch-up current, and turns
/// hold-to-talk recordings into text on this phone for the owner to confirm
/// on the Watch before anything is sent.
@MainActor
final class WatchBridge: NSObject, WCSessionDelegate {
    static let shared = WatchBridge()

    private var session: WCSession? { WCSession.isSupported() ? WCSession.default : nil }
    private var lastStates: [String: SupervisorActionState] = [:]
    private var refreshTask: Task<Void, Never>?
    /// Actions that came over the Watch link, whatever their origin (a Watch
    /// notification's action is `.notification`): their results go back.
    private var bridgedIDs: Set<String> = Set(UserDefaults.standard.stringArray(forKey: "watch.bridgedActions") ?? [])
    /// The last cards read from the hub, kept when it can't be read so the
    /// Watch keeps them (marked unreachable) instead of losing them.
    private var lastCards: [SupervisorWatchCard] = []
    private var lastCardsAt: Date?
    // The pairing those cards came from: kept only for that same pairing.
    private var lastCardsPairing: String?

    private func fromWatch(_ action: SupervisorDeviceAction) -> Bool {
        action.origin == .watch || bridgedIDs.contains(action.id)
    }

    private func noteBridged(_ id: String) {
        guard bridgedIDs.insert(id).inserted else { return }
        let kept = Set(SupervisorActionCenter.shared.outbox.entries.map(\.id))
        bridgedIDs = bridgedIDs.filter { kept.contains($0) || $0 == id }
        UserDefaults.standard.set(Array(bridgedIDs), forKey: "watch.bridgedActions")
    }

    private var started = false
    private var replyWatches: [String: Task<Void, Never>] = [:]

    /// Once per process (app launch, and the root view for UI tests).
    func start() {
        guard !started, let session else { return }
        started = true
        session.delegate = self
        session.activate()
        let previous = SupervisorActionCenter.shared.onChange
        SupervisorActionCenter.shared.onChange = { [weak self] action, state in
            previous?(action, state)
            guard let self, self.fromWatch(action) else { return }
            self.report(.action(actionId: action.id, state: state))
            if state.isFinal { self.scheduleSnapshot() }
            if case .chat = action.kind, Self.reachedTheSupervisor(state) { self.awaitReply(to: action.id) }
        }
    }

    static func reachedTheSupervisor(_ state: SupervisorActionState) -> Bool {
        switch state {
        case .accepted, .delivered: return true
        default: return false
        }
    }

    /// Talk with Supervisor from the Watch: once its message reached the
    /// Supervisor, bring back the answer (matched by turn id) for the Watch
    /// to show and speak. Polls briefly; the Supervisor chat keeps it anyway.
    private func awaitReply(to actionID: String) {
        guard replyWatches[actionID] == nil else { return }
        replyWatches[actionID] = Task { @MainActor [weak self] in
            defer { self?.replyWatches[actionID] = nil }
            for _ in 0..<36 {
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled, let client = SupervisorActionCenter.shared.clientFactory() else { return }
                guard let page = try? await client.conversationMessages(thread: .supervisor, limit: 30) else { continue }
                if let text = WatchReplyFinder.reply(toActionID: actionID, in: page.messages) {
                    self?.report(.reply(actionId: actionID, text: text))
                    return
                }
            }
        }
    }

    /// The phone's view changed (fleet refresh, app foreground): refresh the
    /// Watch's copy soon, coalescing bursts.
    func scheduleSnapshot() {
        refreshTask?.cancel()
        refreshTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            await self?.sendSnapshot()
        }
    }

    func sendSnapshot() async {
        guard let session, session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else {
            phoneLinkLog.notice("no snapshot: activated=\(self.session?.activationState == .activated) paired=\(self.session?.isPaired ?? false) installed=\(self.session?.isWatchAppInstalled ?? false)")
            return
        }
        // Unreachable hub: the last cards read, with their time, so the Watch
        // still shows them (as of then) and nothing reads as answered.
        var snapshot = SupervisorWatchSnapshot(hubReachable: false, cards: [])
        if let client = SupervisorActionCenter.shared.clientFactory() {
            snapshot.pairing = client.pairingID
            // Another OpenAGI's cached cards never show under this pairing.
            if lastCardsPairing == client.pairingID {
                snapshot.cards = lastCards
                snapshot.cardsAt = lastCardsAt
            }
            // Complications keep the last counts (with their time, so they
            // read as out of date) while the hub is out of reach.
            snapshot.glance = SupervisorGlanceFile.load()
            if let state = try? await client.fleetState() {
                snapshot.hubReachable = true
                // Same Needs You decisions the phone counts (cards plus any
                // remaining questions, deduplicated), not the hub's summary.
                snapshot.glance = SupervisorGlanceBuilder.glance(from: state, decisions: SupervisorFormat.allActionableCards(state))
                snapshot.cards = SupervisorWatchCards.cards(from: state)
                snapshot.openCardIds = SupervisorFormat.resolvedCards(state).prefix(500).map(\.id)
                lastCards = snapshot.cards
                lastCardsAt = Date()
                lastCardsPairing = client.pairingID
                snapshot.cardsAt = lastCardsAt
            }
            snapshot.catchUp = try? await client.fleetCatchUp()
        }
        for entry in SupervisorActionCenter.shared.outbox.entries where fromWatch(entry.action) {
            snapshot.actionStates[entry.id] = entry.state
        }
        do {
            try session.updateApplicationContext(SupervisorWatchLink.encode(snapshot))
            phoneLinkLog.notice("snapshot sent cards=\(snapshot.cards.count) hub=\(snapshot.hubReachable)")
        } catch {
            phoneLinkLog.error("snapshot not sent: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func report(_ report: SupervisorPhoneReport) {
        guard let session, session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        if case let .action(id, state) = report {
            if lastStates[id] == state { return }
            lastStates[id] = state
        }
        let payload = SupervisorWatchLink.encode(report)
        if session.isReachable {
            let box = UncheckedSendableBox(value: payload)
            session.sendMessage(payload, replyHandler: nil) { @Sendable _ in WCSession.default.transferUserInfo(box.value) }
        } else {
            // Queued by the system and delivered when the Watch is in reach.
            session.transferUserInfo(payload)
        }
    }

    private func handle(_ command: SupervisorWatchCommand) {
        // The kind and id only: never message, answer or transcript text.
        phoneLinkLog.notice("command \(Self.logLabel(command), privacy: .public)")
        // Any contact from the Watch may have woken this app in the
        // background, where a scheduled retry never fires: send what is
        // still queued now (under the same keys, so the hub acts once).
        defer { SupervisorActionCenter.shared.drain() }
        switch command {
        case let .act(action):
            noteBridged(action.id)
            report(.received(actionId: action.id))
            if let state = SupervisorActionCenter.shared.state(of: action.id) {
                // Already have it (a resend from the Watch): say where it is.
                report(.action(actionId: action.id, state: state))
            } else {
                SupervisorActionCenter.shared.submit(action, fromWatch: true)
            }
        case let .catchUpSeen(token, pairing):
            Task {
                // Only through the OpenAGI whose catch-up the Watch showed:
                // never advance another server's shared cursors.
                if let client = SupervisorActionCenter.shared.clientFactory(), let pairing, pairing == client.pairingID {
                    try? await client.fleetCatchUpSeen(token)
                } else {
                    phoneLinkLog.notice("catch-up seen dropped: shown for another pairing")
                }
                await sendSnapshot()
            }
        case let .openOnPhone(cardId):
            PushRouter.shared.pendingQuestionID = cardId
            PushRouter.shared.wantsSupervisor = true
        case .refresh:
            Task { await sendSnapshot() }
        case .transcribe:
            break // The recording arrives as a file transfer.
        case let .retry(id):
            // The owner's "Try again" on the Watch: same action, same key.
            noteBridged(id)
            SupervisorActionCenter.shared.retry(id)
        }
    }

    static func logLabel(_ command: SupervisorWatchCommand) -> String {
        switch command {
        case let .act(action):
            switch action.kind {
            case .card: return "act card \(action.id)"
            case .items: return "act items \(action.id)"
            case .chat: return "act chat \(action.id)"
            }
        case let .transcribe(id): return "transcribe \(id)"
        case .catchUpSeen: return "catch-up seen"
        case let .openOnPhone(cardId): return "open on phone \(cardId)"
        case .refresh: return "refresh"
        case let .retry(id): return "retry \(id)"
        }
    }

    // MARK: Hold-to-talk transcription

    private func transcribe(_ file: URL, recordingId: String) {
        Task { @MainActor in
            let result = await Self.transcript(of: file)
            switch result {
            case let .success(text): report(.transcript(recordingId: recordingId, text: text))
            case let .failure(reason): report(.transcriptFailed(recordingId: recordingId, reason: reason.message))
            }
            try? FileManager.default.removeItem(at: file)
        }
    }

    struct TranscriptError: Error { let message: String }

    /// The recognizer can call back more than once; only the first answer
    /// resumes the continuation.
    final class TranscriptOnce: @unchecked Sendable {
        private let lock = NSLock()
        private var done = false
        func claim() -> Bool {
            lock.lock(); defer { lock.unlock() }
            if done { return false }
            done = true
            return true
        }
    }

    /// On-device speech recognition of a short recording.
    nonisolated static func transcript(of file: URL) async -> Result<String, TranscriptError> {
        let status = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { @Sendable in continuation.resume(returning: $0) }
        }
        guard status == .authorized else {
            return .failure(TranscriptError(message: "Allow Speech Recognition for OpenAGI on your iPhone."))
        }
        // On this iPhone only, as for dictation: the recording is never sent
        // to a cloud transcription service.
        guard let recognizer = SFSpeechRecognizer(locale: .current), recognizer.supportsOnDeviceRecognition else {
            return .failure(TranscriptError(message: "On-device speech recognition isn't available on your iPhone for this language."))
        }
        guard recognizer.isAvailable else {
            return .failure(TranscriptError(message: "Speech recognition is not available on your iPhone right now."))
        }
        let request = SFSpeechURLRecognitionRequest(url: file)
        request.shouldReportPartialResults = false
        request.requiresOnDeviceRecognition = true
        let once = TranscriptOnce()
        return await withCheckedContinuation { continuation in
            // @Sendable: Speech calls back on its own queue.
            recognizer.recognitionTask(with: request) { @Sendable result, error in
                if let result, result.isFinal {
                    guard once.claim() else { return }
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    continuation.resume(returning: text.isEmpty
                        ? .failure(TranscriptError(message: "Nothing was heard. Try again."))
                        : .success(text))
                } else if error != nil {
                    guard once.claim() else { return }
                    continuation.resume(returning: .failure(TranscriptError(message: "Could not understand that recording. Try again.")))
                }
            }
        }
    }

    // MARK: WCSessionDelegate

    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        phoneLinkLog.notice("activated state=\(activationState.rawValue) paired=\(session.isPaired) installed=\(session.isWatchAppInstalled) reachable=\(session.isReachable) error=\(error?.localizedDescription ?? "none", privacy: .public)")
        Task { @MainActor in
            SupervisorActionCenter.shared.drain()
            await self.sendSnapshot()
        }
    }

    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

    nonisolated func sessionDidDeactivate(_ session: WCSession) {
        // A newly paired Watch: activate again for it.
        session.activate()
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        guard let command = SupervisorWatchLink.decode(SupervisorWatchCommand.self, from: message) else { return }
        Task { @MainActor in self.handle(command) }
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        guard let command = SupervisorWatchLink.decode(SupervisorWatchCommand.self, from: message) else {
            replyHandler([:])
            return
        }
        if case let .act(action) = command {
            replyHandler(SupervisorWatchLink.encode(SupervisorPhoneReport.received(actionId: action.id)))
        } else {
            replyHandler([:])
        }
        Task { @MainActor in self.handle(command) }
    }

    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        guard let command = SupervisorWatchLink.decode(SupervisorWatchCommand.self, from: userInfo) else { return }
        Task { @MainActor in self.handle(command) }
    }

    nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
        guard let recordingId = file.metadata?["recordingId"] as? String else { return }
        // The system deletes the file when this returns: keep a copy.
        let copy = FileManager.default.temporaryDirectory.appending(path: "watch-\(UUID().uuidString).\(file.fileURL.pathExtension)")
        do { try FileManager.default.copyItem(at: file.fileURL, to: copy) } catch { return }
        Task { @MainActor in self.transcribe(copy, recordingId: recordingId) }
    }
}
