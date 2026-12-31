#if (os(macOS) || os(iOS) || os(visionOS)) && canImport(Speech)
@preconcurrency import AVFoundation
@preconcurrency import Speech
import Foundation

// AVAudioEngine owns the tap's PCM storage. Copy it before returning so a
// failed recognition request can replay the exact audio it was given.
private final class DictationCapture: @unchecked Sendable {
    private let lock = NSLock()
    private var audio: DictationAudioBacklog<AVAudioPCMBuffer>
    private var overflowed = false
    private var receivedFrames = 0

    init(capacity: Int) { audio = DictationAudioBacklog(capacity: capacity) }

    func append(_ input: AVAudioPCMBuffer) {
        guard input.frameLength > 0 else { return }
        guard let copy = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: input.frameLength) else {
            lock.withLock { overflowed = true }
            return
        }
        copy.frameLength = input.frameLength
        let source = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
        let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        for (from, to) in zip(source, destination) {
            if let bytes = from.mData, let target = to.mData {
                memcpy(target, bytes, Int(from.mDataByteSize))
            }
        }
        let quiet = Self.isQuiet(input)
        lock.withLock {
            let frames = Int(copy.frameLength)
            receivedFrames += frames
            if !audio.append(copy, frames: frames, quiet: quiet) { overflowed = true }
        }
    }

    private static func isQuiet(_ buffer: AVAudioPCMBuffer) -> Bool {
        guard !buffer.format.isInterleaved, let channels = buffer.floatChannelData else { return false }
        for channel in 0..<Int(buffer.format.channelCount) {
            for frame in stride(from: 0, to: Int(buffer.frameLength), by: 16) {
                if abs(channels[channel][frame]) > 0.008 { return false }
            }
        }
        return true
    }

    func read(from cursor: Int, upTo limit: Int) -> (buffers: [DictationAudioBacklog<AVAudioPCMBuffer>.Slice], overflow: Bool, receivedFrames: Int) {
        lock.withLock { (Array(audio.unread(from: cursor, upTo: limit)), overflowed, receivedFrames) }
    }

    func acknowledge(_ count: Int) { lock.withLock { audio.acknowledge(count) } }
}

/// Continuous microphone capture with short recognition requests. Only one
/// request contributes text at a time. On failure its audio is replayed and
/// its preview is replaced, while acknowledged chunks and the typed draft
/// stay fixed. PCM is held in bounded memory and discarded on teardown.
@MainActor
public final class ChunkedDictation {
    private let recognizer: SFSpeechRecognizer
    private var draft: DictationSessionDraft
    private let update: (String) -> Bool
    private let ended: (String?) -> Void
    private let checkpoint: () -> Void
    private let engine = AVAudioEngine()
    private var capture: DictationCapture?
    private var hasTap = false
    private var worker: Task<Void, Never>?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var speechTask: SFSpeechRecognitionTask?
    private var requestID = UUID()
    private var transcript = DictationTranscript(base: "")
    private var fallback = ""
    private var sampleRate: Double = 0
    private var fedFrames: [Int] = []
    private var boundary = DictationChunkBoundary()
    private var retryLimit: Int?
    private var retryCount = 0
    private var sawOnlySilence = true
    private var resumeAt: ContinuousClock.Instant?
    private var drainDeadline: ContinuousClock.Instant?
    private var finishing = false
    private var running = false
    private var lastReceivedFrames = 0
    private var lastCaptureAt: ContinuousClock.Instant?
    private var lastResultAt: ContinuousClock.Instant?
    private var lastSpeechEnd: TimeInterval?
    private var latestSpeechEnd: TimeInterval?
    private let clock = ContinuousClock()
    private let maximumRetries = 2

    public init(recognizer: SFSpeechRecognizer, draft: String,
                update: @escaping (String) -> Bool, checkpoint: @escaping () -> Void = {},
                ended: @escaping (String?) -> Void) {
        self.recognizer = recognizer
        self.draft = DictationSessionDraft(base: draft)
        self.update = update
        self.checkpoint = checkpoint
        self.ended = ended
    }

    public func start() throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            throw NSError(domain: "Dictation", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "No microphone input is available."])
        }
        sampleRate = format.sampleRate
        let capture = DictationCapture(capacity: Int(sampleRate * 60))
        self.capture = capture
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { @Sendable buffer, _ in
            capture.append(buffer)
        }
        hasTap = true
        engine.prepare()
        do { try engine.start() } catch {
            stop()
            throw error
        }
        lastCaptureAt = clock.now
        running = true
        worker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(75))
                guard let self, self.running, !Task.isCancelled else { return }
                self.pump()
            }
        }
    }

    // The explicit Stop button drains the last buffered words. Navigation,
    // editing, and Send call stop() to invalidate callbacks immediately.
    public func finish() {
        guard running, !finishing else { return }
        finishing = true
        stopMicrophone()
        pump()
    }

    public func stop() {
        running = false
        worker?.cancel()
        worker = nil
        retireRequest()
        stopMicrophone()
        capture = nil
    }

    private func stopMicrophone() {
        engine.stop()
        if hasTap { engine.inputNode.removeTap(onBus: 0); hasTap = false }
    }

    private func pump() {
        guard running, let capture else { return }
        guard finishing || engine.isRunning else {
            complete("The microphone was interrupted. Your draft is saved; tap the microphone to resume.")
            return
        }
        let now = clock.now
        let ready = drainDeadline == nil && (resumeAt.map { now >= $0 } ?? true)
        let pending = capture.read(from: fedFrames.count, upTo: ready ? (retryLimit ?? .max) : 0)
        guard !pending.overflow else {
            complete("Dictation fell behind. Your draft is saved; tap the microphone to resume.")
            return
        }
        if !finishing {
            if pending.receivedFrames != lastReceivedFrames {
                lastReceivedFrames = pending.receivedFrames
                lastCaptureAt = now
            } else if let lastCaptureAt, lastCaptureAt.duration(to: now) > .seconds(3) {
                complete("The microphone stopped sending audio. Your draft is saved; tap the microphone to resume.")
                return
            }
        }
        if let deadline = drainDeadline {
            if now >= deadline { recover() }
            return
        }
        guard ready else { return }
        if !pending.buffers.isEmpty, request == nil { beginRequest() }
        if let request {
            var atBoundary = false
            for slice in pending.buffers {
                request.append(slice.buffer)
                fedFrames.append(slice.frames)
                atBoundary = boundary.append(frames: slice.frames, quiet: slice.quiet, sampleRate: sampleRate)
                if atBoundary { break }
            }
            if finishing || atBoundary || fedFrames.count == retryLimit {
                drainDeadline = clock.now.advanced(by: .seconds(4))
                request.endAudio()
            }
        } else if finishing {
            complete(nil)
        }
    }

    private func beginRequest() {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        request.addsPunctuation = true
        self.request = request
        let id = requestID
        speechTask = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let segments = result?.bestTranscription.segments.map { ($0.timestamp, $0.timestamp + $0.duration) } ?? []
            let final = result?.isFinal == true
            let utteranceEnded = result?.speechRecognitionMetadata != nil
            let failure = error as NSError?
            let noSpeech = failure?.domain == "kAFAssistantErrorDomain" && failure?.code == 1110
            let failed = failure != nil
            Task { @MainActor [weak self] in
                self?.receive(id: id, text: text, segments: segments, final: final,
                              utteranceEnded: utteranceEnded, failed: failed, noSpeech: noSpeech)
            }
        }
    }

    private func receive(id: UUID, text: String?, segments: [(TimeInterval, TimeInterval)], final: Bool,
                         utteranceEnded: Bool, failed: Bool, noSpeech: Bool) {
        guard running, id == requestID else { return }
        if let text, !text.isEmpty {
            let now = clock.now
            let gap = lastResultAt.map { start -> Double in
                let parts = start.duration(to: now).components
                return Double(parts.seconds) + Double(parts.attoseconds) / 1e18
            }
            let fresh = DictationTranscript.startsNewUtterance(previousEnd: lastSpeechEnd, segments: segments,
                                                               live: transcript.live, text: text, sinceLastResult: gap)
            let laterSpeech = DictationTranscript.isLaterSpeech(previousEnd: lastSpeechEnd, segments: segments)
            lastResultAt = now
            if let end = DictationTranscript.speechEnd(of: segments) {
                lastSpeechEnd = end
                latestSpeechEnd = max(latestSpeechEnd ?? 0, end)
            }
            _ = transcript.receive(text, isFinal: final, startsNewUtterance: fresh, endsUtterance: utteranceEnded,
                                   followsPreviousSpeech: laterSpeech)
            let visible = transcript.draft
            if !publish(retryCount > 0 && !final && visible.count < fallback.count ? fallback : visible) { return }
        }
        if final {
            // A spontaneous final can precede the end of the audio fed to
            // Speech. Leave the unrecognized tail in the spool for the
            // next request, starting at a PCM buffer boundary.
            var acknowledged = fedFrames.count
            if drainDeadline == nil, let latestSpeechEnd,
               Double(boundary.frames) / sampleRate - latestSpeechEnd > 0.3 {
                let recognizedFrames = Int(latestSpeechEnd * sampleRate)
                var frames = 0
                acknowledged = 0
                for count in fedFrames {
                    frames += count
                    acknowledged += 1
                    if frames >= recognizedFrames { break }
                }
            }
            accept(acknowledged)
        } else if failed {
            if noSpeech && sawOnlySilence && retryCount > 0 {
                // Speech reported silence on the original audio and replay.
                // Keep any earlier partial, then advance so a pause cannot stop the mic.
                accept(fedFrames.count, preferBestPartial: true)
            } else {
                recover(noSpeech: noSpeech)
            }
        }
    }

    private func accept(_ acknowledged: Int, preferBestPartial: Bool = false) {
        let current = transcript.draft
        let heard = current.isEmpty || (preferBestPartial && fallback.count > current.count) ? fallback : current
        draft.accept(heard)
        capture?.acknowledge(acknowledged)
        retireRequest()
        transcript = DictationTranscript(base: "")
        fallback = ""
        retryCount = 0
        sawOnlySilence = true
        retryLimit = nil
        resumeAt = nil
        if publish("") {
            if !heard.isEmpty { checkpoint() }
            pump()
        }
    }

    private func recover(noSpeech: Bool = false) {
        sawOnlySilence = sawOnlySilence && noSpeech
        let heard = transcript.draft
        if heard.count > fallback.count { fallback = heard }
        let attempted = fedFrames.count
        retireRequest()
        if retryCount < maximumRetries, attempted > 0 {
            retryCount += 1
            retryLimit = attempted
            resumeAt = clock.now.advanced(by: .milliseconds(200 * retryCount))
            transcript = DictationTranscript(base: "")
            return
        }
        guard publish(fallback) else { return }
        complete("Dictation couldn’t recover the last audio. The words it heard are saved in your draft.")
    }

    private func retireRequest() {
        requestID = UUID()
        speechTask?.cancel()
        speechTask = nil
        request = nil
        fedFrames.removeAll(keepingCapacity: true)
        boundary = DictationChunkBoundary()
        drainDeadline = nil
        lastResultAt = nil
        lastSpeechEnd = nil
        latestSpeechEnd = nil
    }

    @discardableResult private func publish(_ live: String) -> Bool {
        if update(draft.showing(live)) { return true }
        complete(nil)
        return false
    }

    private func complete(_ error: String?) {
        stop()
        ended(error)
    }
}
#endif
