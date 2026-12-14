import Foundation

// What dictation has heard this session, kept apart from the draft it began
// with. iOS finalizes a segment after a short pause (isFinal) and the next
// utterance starts a fresh transcript, so the draft is always: the original
// draft, every finalized segment, then the one still being spoken. A later
// segment can never replace text heard before it.
public struct DictationTranscript: Equatable {
    let base: String
    private(set) var finished: [String] = []
    public private(set) var live = ""
    // Utterances iOS ended (speech metadata) inside the current recognition
    // request. Only these can come back repeated in a cumulative result; a
    // fresh request (after a final result) starts from nothing.
    private(set) var requestCommitted: [String] = []

    public init(base: String) { self.base = base }

    public var draft: String {
        let heard = (finished + [live]).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: " ")
        return Self.merging(draft: base, transcript: heard)
    }

    // Whether a result begins a new utterance the recognizer did not mark
    // final. Only real, advancing timing counts: on-device partial results
    // often carry zero timestamps and durations, and an ordinary revision
    // ("Before" -> "Before the") must never be taken for a new utterance.
    // Segments are (start, end) in seconds; previousEnd is where the last
    // result's speech ended.
    static let utteranceGap: TimeInterval = 0.3
    // Without word timing, a restart also needs a real silence: no result for
    // at least this long. A correction ("some thing" -> "something") arrives
    // while the person is still speaking, well inside it.
    static let pauseGap: TimeInterval = 0.6
    public static func startsNewUtterance(previousEnd: TimeInterval?, segments: [(TimeInterval, TimeInterval)],
                                               live: String, text: String, sinceLastResult: TimeInterval? = nil) -> Bool {
        guard let previousEnd, previousEnd > 0, let first = segments.first,
              first.0 > 0, first.1 > first.0 else {
            guard let sinceLastResult, sinceLastResult >= pauseGap else { return false }
            return restartsWithoutTiming(live: live, text: text)
        }
        guard isLaterSpeech(previousEnd: previousEnd, segments: segments) else { return false }
        // Only text that extends everything already live is a continuation;
        // two utterances may share a first word ("I need milk", "I also need
        // bread"), and the timing above is what separates them.
        let normalize = { (value: String) in value.lowercased().filter { $0.isLetter || $0.isNumber || $0 == " " }
            .split(separator: " ").joined(separator: " ") }
        let liveText = normalize(live)
        let next = normalize(text)
        return liveText.isEmpty || next == liveText || !next.hasPrefix(liveText + " ")
    }

    static func isLaterSpeech(previousEnd: TimeInterval?, segments: [(TimeInterval, TimeInterval)]) -> Bool {
        guard let previousEnd, previousEnd > 0, let first = segments.first,
              first.0 > 0, first.1 > first.0 else { return false }
        return first.0 >= previousEnd + utteranceGap
    }

    // On device, a pause often ends an utterance with neither isFinal nor
    // timing: the next partial simply restarts from empty ("Before the
    // pause" -> "After"). Read that from the words. A revision rewrites the
    // live words in place, so it keeps the same first word or extends them;
    // a restart is shorter and begins differently.
    nonisolated static func restartsWithoutTiming(live: String, text: String) -> Bool {
        let liveWords = words(live), textWords = words(text)
        guard liveWords.count >= 2, !textWords.isEmpty, textWords.count < liveWords.count,
              textWords.first != liveWords.first else { return false }
        return !liveWords.starts(with: textWords)
    }

    nonisolated static func words(_ value: String) -> [String] {
        value.lowercased().split(separator: " ").map { $0.filter { $0.isLetter || $0.isNumber } }.filter { !$0.isEmpty }
    }

    // The end of the speech in a result, if its timing is set.
    nonisolated static func speechEnd(of segments: [(TimeInterval, TimeInterval)]) -> TimeInterval? {
        guard let end = segments.last?.1, end > 0 else { return nil }
        return end
    }

    // The request failed (after a long silence iOS reports "no speech"): keep
    // what it heard; the next request starts a fresh segment. Its results are
    // not cumulative with the failed request's, so the utterances that
    // request ended are no longer repeats to strip (as after a final result).
    public mutating func endSegment() -> String {
        if !live.isEmpty { finished.append(live); live = "" }
        requestCommitted = []
        return draft
    }

    // endsUtterance: iOS marked this result as the end of an utterance
    // (speech metadata) without finishing the request; the next result
    // starts the next utterance.
    public mutating func receive(_ text: String, isFinal: Bool, startsNewUtterance: Bool = false,
                                 endsUtterance: Bool = false, followsPreviousSpeech: Bool = false) -> String {
        // An inferred boundary can also be followed by a cumulative result.
        // Strip only text from this recognition request, never from a prior
        // audio chunk (the speaker may deliberately repeat it).
        if startsNewUtterance, !live.isEmpty {
            finished.append(live)
            requestCommitted.append(live)
            live = ""
        }
        let fresh = followsPreviousSpeech ? text : droppingCommittedPrefix(from: text)
        if !fresh.isEmpty || !isFinal { live = fresh }
        if isFinal {
            finished.append(live); live = ""
            requestCommitted = []
        } else if endsUtterance {
            finished.append(live); requestCommitted.append(live); live = ""
        }
        return draft
    }

    private func droppingCommittedPrefix(from text: String) -> String {
        // A cumulative result may restart at a later committed utterance.
        for index in requestCommitted.indices {
            let kept = requestCommitted[index...].joined(separator: " ")
            let tail = Self.droppingRepeat(of: kept, from: text)
            if tail != text { return tail }
        }
        return text
    }

    // A result that repeats the utterance already kept ("Before the pause.
    // After") keeps only what is new, so nothing appears twice.
    nonisolated static func droppingRepeat(of kept: String, from text: String) -> String {
        let keptWords = words(kept)
        guard !keptWords.isEmpty else { return text }
        let tokens = text.split(separator: " ", omittingEmptySubsequences: true)
        let normalized = tokens.map { $0.lowercased().filter { $0.isLetter || $0.isNumber } }
        guard normalized.count >= keptWords.count, Array(normalized.prefix(keptWords.count)) == keptWords else { return text }
        return tokens.dropFirst(keptWords.count).joined(separator: " ")
    }
    public static func merging(draft: String, transcript: String) -> String {
        guard !draft.isEmpty, !transcript.isEmpty else { return draft + transcript }
        return draft + (draft.last?.isWhitespace == true ? "" : " ") + transcript
    }
}

/// An accepted audio chunk is appended once. Replayed text remains a preview
/// of the same chunk until its audio is acknowledged.
struct DictationSessionDraft {
    let base: String
    private(set) var accepted: [String] = []

    mutating func accept(_ chunk: String) {
        if !chunk.isEmpty { accepted.append(chunk) }
    }

    func showing(_ preview: String) -> String {
        let spoken = (accepted + [preview]).filter { !$0.isEmpty }.joined(separator: " ")
        return DictationTranscript.merging(draft: base, transcript: spoken)
    }
}
