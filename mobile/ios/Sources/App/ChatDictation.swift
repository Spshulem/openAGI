import Foundation
import Observation
import SupervisorChannelsKit
@preconcurrency import AVFoundation
@preconcurrency import Speech

// Dictation edits the composer only. Its audio is sent solely to the
// on-device recognizer, and neither audio nor a message is submitted here.
@MainActor @Observable
final class ChatDictation {
    private(set) var isListening = false
    private(set) var isStarting = false
    private(set) var isFinishing = false
    private(set) var error: String?
    @ObservationIgnored private var session: ChunkedDictation?
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var ownsAudioSession = false
    #if DEBUG
    @ObservationIgnored private var transcript = DictationTranscript(base: "")
    @ObservationIgnored private var updateDraft: ((String) -> Void)?
    #endif

    func start(draft: String, currentDraft: (() -> String)? = nil, checkpoint: @escaping () -> Void = {},
               update: @escaping (String) -> Void) async {
        guard !isListening, !isStarting else { return }
        let generation = UUID()
        self.generation = generation
        isStarting = true
        error = nil
        defer { if self.generation == generation { isStarting = false } }
        #if DEBUG
        transcript = DictationTranscript(base: draft)
        // The owner's report: dictate, pause about a second (iOS marks that
        // segment final), then keep talking. Replayed through the same
        // result handling the real recognizer uses.
        if UITestProtocol.isEnabled && ProcessInfo.processInfo.arguments.contains("--ui-dictation-pause-fixture") {
            self.updateDraft = update
            isListening = true
            // With --ui-dictation-silence, a long silence follows: the waiting
            // request fails with no text ("no speech"), then speech resumes.
            let silence = ProcessInfo.processInfo.arguments.contains("--ui-dictation-silence")
            Task {
                var script: [(String?, Bool, Bool, Int)] = [
                    ("Before the pause", false, false, 200), ("Before the pause.", true, false, 200),
                    ("After", false, false, 1200), ("After the pause it continues.", false, false, 200)
                ]
                if silence { script += [(nil, false, true, 2500), ("Still here.", false, false, 300)] }
                for (text, isFinal, failed, delay) in script {
                    try? await Task.sleep(for: .milliseconds(delay))
                    handle(text: text, isFinal: isFinal, failed: failed, generation: generation)
                }
            }
            return
        }
        // The same report on device: the pause ends the utterance without
        // isFinal or timing, and the next partial restarts from empty.
        if UITestProtocol.isEnabled && ProcessInfo.processInfo.arguments.contains("--ui-dictation-restart-fixture") {
            self.updateDraft = update
            isListening = true
            Task {
                let script: [(String, Int)] = [
                    ("Before", 200), ("Before the pause", 200), ("After", 1200), ("After the pause it continues.", 200)
                ]
                for (text, delay) in script {
                    try? await Task.sleep(for: .milliseconds(delay))
                    let fresh = DictationTranscript.startsNewUtterance(previousEnd: nil, segments: [], live: transcript.live, text: text,
                                                                       sinceLastResult: Double(delay) / 1000)
                    handle(text: text, isFinal: false, failed: false, startsNewUtterance: fresh, generation: generation)
                }
            }
            return
        }
        if UITestProtocol.isEnabled && ProcessInfo.processInfo.arguments.contains("--ui-dictation-fixture") {
            self.updateDraft = update
            isListening = true
            Task {
                for text in ["A partial synthetic sentence.", UITestProtocol.dictationTranscript] {
                    try? await Task.sleep(for: .milliseconds(200))
                    receive(transcript: text, draft: draft, generation: generation)
                }
            }
            return
        }
        #endif
        guard let recognizer = SFSpeechRecognizer(locale: .current), recognizer.supportsOnDeviceRecognition else {
            error = "On-device dictation isn't available for this language. Try the microphone on the iOS keyboard."
            return
        }
        let authorization = await Self.speechAuthorization()
        guard self.generation == generation else { return }
        guard authorization == .authorized else {
            error = "Allow Speech Recognition for OpenAGI in iPhone Settings to dictate."
            return
        }
        let permitted = await AVAudioApplication.requestRecordPermission()
        guard self.generation == generation else { return }
        guard permitted else {
            error = "Allow microphone access for OpenAGI in iPhone Settings to dictate."
            return
        }
        guard (currentDraft?() ?? draft) == draft else { return }
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .measurement)
            try audio.setActive(true)
            ownsAudioSession = true
            var lastDraft = draft
            let session = ChunkedDictation(recognizer: recognizer, draft: draft, update: { text in
                guard (currentDraft?() ?? lastDraft) == lastDraft else { return false }
                if lastDraft != text {
                    lastDraft = text
                    update(text)
                }
                return true
            }, checkpoint: checkpoint, ended: { [weak self] error in
                self?.stop()
                self?.error = error
                checkpoint()
            })
            self.session = session
            try session.start()
            isListening = true
        } catch {
            stop()
            self.error = "Couldn't start dictation. Check microphone access and try again."
        }
    }

    #if DEBUG
    private func handle(text: String?, isFinal: Bool, failed: Bool, startsNewUtterance: Bool = false, generation: UUID) {
        guard self.generation == generation else { return }
        if let text { updateDraft?(transcript.receive(text, isFinal: isFinal, startsNewUtterance: startsNewUtterance)) }
        if failed { updateDraft?(transcript.endSegment()) }
    }

    private func receive(transcript: String, draft: String, generation: UUID) {
        guard self.generation == generation else { return }
        updateDraft?(Self.merging(draft: draft, transcript: transcript))
    }
    #endif

    func finish() {
        guard !isFinishing else { return }
        guard let session, isListening else { stop(); return }
        isFinishing = true
        session.finish()
    }

    func stop() {
        generation = UUID()
        isStarting = false
        isFinishing = false
        #if DEBUG
        updateDraft = nil
        #endif
        session?.stop()
        session = nil
        if ownsAudioSession { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
        ownsAudioSession = false
        isListening = false
    }

    nonisolated static func merging(draft: String, transcript: String) -> String {
        DictationTranscript.merging(draft: draft, transcript: transcript)
    }

    // TCC calls back on a background queue. An implicitly MainActor-isolated
    // callback traps under Swift 6 before it can resume the continuation.
    static func speechAuthorization(
        request: (@escaping @Sendable (SFSpeechRecognizerAuthorizationStatus) -> Void) -> Void = {
            SFSpeechRecognizer.requestAuthorization($0)
        }
    ) async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            request { @Sendable status in continuation.resume(returning: status) }
        }
    }
}
