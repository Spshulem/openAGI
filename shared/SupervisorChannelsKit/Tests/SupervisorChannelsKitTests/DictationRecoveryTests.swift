import XCTest
@testable import SupervisorChannelsKit

final class DictationRecoveryTests: XCTestCase {
    func testMoreThanFiveMinutesWithARetryKeepsAudioInOrderAndOneCopyOfEachChunk() {
        // Simulate 18 seconds per request, including new capture while the
        // failed request is being replayed. Numbers stand for PCM buffers.
        var audio = DictationAudioBacklog<Int>(capacity: 60)
        var draft = DictationSessionDraft(base: "Original draft\n")
        for chunk in 0..<19 {
            let range = (chunk * 18)..<((chunk + 1) * 18)
            for second in range where !(chunk == 8 && second == range.lowerBound) {
                XCTAssertTrue(audio.append(second, frames: 1))
            }
            let submitted = audio.unread(from: 0, upTo: 18).map(\.buffer)
            XCTAssertEqual(submitted, Array(range))
            if chunk == 7 {
                let preview = draft.showing("partial")
                XCTAssertTrue(preview.hasSuffix("partial"))
                XCTAssertTrue(audio.append(range.upperBound, frames: 1), "the mic keeps capturing during recovery")
                XCTAssertEqual(audio.unread(from: 0, upTo: submitted.count).map(\.buffer), submitted)
                XCTAssertEqual(audio.unread(from: submitted.count, upTo: .max).map(\.buffer), [range.upperBound])
            }
            draft.accept("segment \(chunk)")
            audio.acknowledge(submitted.count)
            XCTAssertEqual(audio.frames, chunk == 7 ? 1 : 0)
        }
        XCTAssertEqual(draft.showing(""), "Original draft\n" + (0..<19).map { "segment \($0)" }.joined(separator: " "))
    }

    func testAcknowledgeOnlyTheRecognizedPrefixAndPreserveTheTail() {
        var audio = DictationAudioBacklog<String>(capacity: 10)
        XCTAssertTrue(audio.append("heard", frames: 4))
        XCTAssertTrue(audio.append("tail", frames: 3))
        XCTAssertFalse(audio.append("over capacity", frames: 4))
        audio.acknowledge(1)
        XCTAssertTrue(audio.append("new", frames: 4))
        XCTAssertEqual(audio.unread(from: 0, upTo: .max).map(\.buffer), ["tail", "new"])
        XCTAssertEqual(audio.frames, 7)
    }

    func testRevisionAndCumulativeResultPreserveDraftAndIntentionalRepeats() {
        var attempt = DictationTranscript(base: "  Pasted draft\n")
        _ = attempt.receive("First thought", isFinal: false)
        XCTAssertEqual(attempt.receive("Second", isFinal: false, startsNewUtterance: true), "  Pasted draft\nFirst thought Second")
        XCTAssertEqual(attempt.receive("First thought. Second thought.", isFinal: true),
                       "  Pasted draft\nFirst thought Second thought.")
        XCTAssertEqual(attempt.receive("Second thought.", isFinal: true),
                       "  Pasted draft\nFirst thought Second thought. Second thought.")
    }

    func testChunkEndsAtAPauseOrAtTheHardLimit() {
        var window = DictationChunkBoundary()
        XCTAssertFalse(window.append(frames: 16_000, quiet: false, sampleRate: 1_000))
        XCTAssertFalse(window.append(frames: 100, quiet: true, sampleRate: 1_000))
        XCTAssertFalse(window.append(frames: 100, quiet: false, sampleRate: 1_000))
        XCTAssertFalse(window.append(frames: 200, quiet: true, sampleRate: 1_000))
        XCTAssertTrue(window.append(frames: 50, quiet: true, sampleRate: 1_000))

        var continuousSpeech = DictationChunkBoundary()
        XCTAssertFalse(continuousSpeech.append(frames: 23_999, quiet: false, sampleRate: 1_000))
        XCTAssertTrue(continuousSpeech.append(frames: 1, quiet: false, sampleRate: 1_000))
    }

    func testTimedRepetitionIsKeptButCumulativeSuffixIsNotDuplicated() {
        var transcript = DictationTranscript(base: "")
        _ = transcript.receive("First thought.", isFinal: false, endsUtterance: true)
        _ = transcript.receive("No.", isFinal: false, endsUtterance: true)
        XCTAssertEqual(transcript.receive("No. Next", isFinal: false), "First thought. No. Next")
        let timeAdvanced = DictationTranscript.isLaterSpeech(previousEnd: 2.0, segments: [(2.6, 2.8)])
        XCTAssertEqual(transcript.receive("No.", isFinal: true, startsNewUtterance: true, followsPreviousSpeech: timeAdvanced),
                       "First thought. No. Next No.")
    }

    func testEmptyFinalDoesNotDiscardPartial() {
        var attempt = DictationTranscript(base: "Draft")
        _ = attempt.receive("last words", isFinal: false)
        XCTAssertEqual(attempt.receive("", isFinal: true), "Draft last words")
    }
}
