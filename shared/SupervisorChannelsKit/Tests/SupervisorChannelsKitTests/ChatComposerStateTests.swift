import XCTest
@testable import SupervisorChannelsKit

final class ChatComposerStateTests: XCTestCase {
    func testRoundTripsDraftAndTarget() {
        let state = ChatComposerState(draft: "half a reply about th", focusedCardID: "fq_a", selectedCardID: "fq_a")
        XCTAssertEqual(ChatComposerState.decode(state.encoded()), state)
        let thread = ChatComposerState(draft: "", focusedThreadKey: "paseo:srv.t")
        XCTAssertEqual(ChatComposerState.decode(thread.encoded()), thread)
    }

    func testNothingToKeepWritesNothingAndLongDraftsAreBounded() {
        XCTAssertNil(ChatComposerState().encoded(), "an empty composer removes the file")
        let long = ChatComposerState(draft: String(repeating: "x", count: 20_000))
        XCTAssertEqual(ChatComposerState.decode(long.encoded())?.draft.count, ChatComposerState.maxDraftCharacters)
    }

    func testTurnFocusIsKeptPerTurnAndBounded() {
        var turns: [ChatComposerState.TurnFocus] = []
        for n in 0..<40 {
            turns = ChatComposerState.recording(.init(requestID: "ios-\(n)", cardID: "card-\(n)", threadKey: nil), in: turns)
        }
        XCTAssertEqual(turns.count, ChatComposerState.maxTurns)
        XCTAssertEqual(turns.first?.requestID, "ios-10")
        turns = ChatComposerState.recording(.init(requestID: "ios-20", cardID: nil, threadKey: "paseo:srv.t"), in: turns)
        XCTAssertEqual(turns.filter { $0.requestID == "ios-20" }.count, 1, "a retry replaces its turn's entry")
        XCTAssertEqual(turns.last?.threadKey, "paseo:srv.t")
        let state = ChatComposerState(turns: turns)
        XCTAssertEqual(ChatComposerState.decode(state.encoded())?.turns, turns)
        XCTAssertNotNil(state.encoded(), "turns alone are worth keeping")
    }

    func testARetryableTurnKeepsItsFocusHoweverManyTurnsFollow() {
        var turns: [ChatComposerState.TurnFocus] = []
        turns = ChatComposerState.recording(.init(requestID: "ios-failed", cardID: "fq_a", threadKey: nil), in: turns)
        for n in 0..<50 {
            turns = ChatComposerState.recording(.init(requestID: "ios-\(n)", cardID: nil, threadKey: nil), in: turns,
                                                retryable: ["ios-failed"])
        }
        XCTAssertEqual(turns.first(where: { $0.requestID == "ios-failed" })?.cardID, "fq_a",
                       "a failed turn still offered Try again keeps its decision")
        XCTAssertEqual(turns.count, ChatComposerState.maxTurns + 1)
        // Once it is no longer retryable, it ages out with the rest.
        turns = ChatComposerState.pruned(turns, retryable: [])
        XCTAssertNil(turns.first(where: { $0.requestID == "ios-failed" }))
        XCTAssertEqual(turns.count, ChatComposerState.maxTurns)
    }

    func testAFileFromBeforeTurnsDecodes() {
        let old = Data(#"{"draft":"hi","focusedCardID":"fq_a"}"#.utf8)
        XCTAssertEqual(ChatComposerState.decode(old), ChatComposerState(draft: "hi", focusedCardID: "fq_a"))
    }

    func testUnreadableDataIsNothingSaved() {
        XCTAssertNil(ChatComposerState.decode(Data("not json".utf8)))
        XCTAssertNil(ChatComposerState.decode(nil))
    }
}
