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

    func start() {
        guard let session else { return }
        session.delegate = self
        session.activate()
        let previous = SupervisorActionCenter.shared.onChange
        SupervisorActionCenter.shared.onChange = { [weak self] action, state in
            previous?(action, state)
            guard action.origin == .watch else { return }
            self?.report(.action(actionId: action.id, state: state))
            if state.isFinal { self?.scheduleSnapshot() }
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
        var snapshot = SupervisorWatchSnapshot(hubReachable: false, cards: [])
        if let client = SupervisorActionCenter.shared.clientFactory() {
            if let state = try? await client.fleetState() {
                snapshot.hubReachable = true
                snapshot.cards = SupervisorWatchCards.cards(from: state)
            }
            snapshot.catchUp = try? await client.fleetCatchUp()
        }
        for entry in SupervisorActionCenter.shared.outbox.entries where entry.action.origin == .watch {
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
        phoneLinkLog.notice("command \(String(describing: command), privacy: .public)")
        // Any contact from the Watch may have woken this app in the
        // background, where a scheduled retry never fires: send what is
        // still queued now (under the same keys, so the hub acts once).
        defer { SupervisorActionCenter.shared.drain() }
        switch command {
        case let .act(action):
            report(.received(actionId: action.id))
            if let state = SupervisorActionCenter.shared.state(of: action.id) {
                // Already have it (a resend from the Watch): say where it is.
                report(.action(actionId: action.id, state: state))
            } else {
                SupervisorActionCenter.shared.submit(action)
            }
        case let .catchUpSeen(token):
            Task {
                try? await SupervisorActionCenter.shared.clientFactory()?.fleetCatchUpSeen(token)
                await sendSnapshot()
            }
        case let .openOnPhone(cardId):
            PushRouter.shared.pendingQuestionID = cardId
            PushRouter.shared.wantsSupervisor = true
        case .refresh:
            Task { await sendSnapshot() }
        case .transcribe:
            break // The recording arrives as a file transfer.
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
