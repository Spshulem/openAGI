import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

// Spencer: talk to the Supervisor from the Watch and have it "talk back
// almost like a normal assistant". The Watch's message goes into the shared
// Supervisor chat; its answer comes back to the Watch, matched by turn id.
final class WatchReplyFinderTests: XCTestCase {
    private let at = Date(timeIntervalSince1970: 1_800_000_000)
    private func message(_ id: String, _ role: ConversationMessage.Role, _ text: String, request: String? = nil, status: String? = nil) -> ConversationMessage {
        ConversationMessage(id: id, role: role, text: text, at: at, requestId: request, status: status)
    }

    @MainActor
    func testTheAnswerIsMatchedByTheWatchMessagesTurnIdNeverByText() {
        let action = "watch-act-1234abcd"
        let turn = SupervisorActionCenter.turnID(action)
        let messages = [
            message("1", .user, "What needs me?", request: turn),
            message("2", .assistant, "An answer to someone else's question", request: "other-turn-99"),
            message("3", .assistant, "**Two decisions** need you:\n- Merge PR #482\n- Pick an accent", request: turn)
        ]
        XCTAssertEqual(WatchReplyFinder.reply(toActionID: action, in: messages), "Two decisions need you:\nMerge PR #482\nPick an accent",
                       "plain words to show and read aloud")
        XCTAssertNil(WatchReplyFinder.reply(toActionID: action, in: Array(messages.prefix(2))), "no answer yet")
    }

    @MainActor
    func testARetriedRoundMatchesAndAFailedTurnSaysSoAndLongAnswersAreCut() {
        let action = "watch-act-5678efgh"
        let retried = [message("1", .assistant, "Done.", request: SupervisorActionCenter.turnID(action, round: 1))]
        XCTAssertEqual(WatchReplyFinder.reply(toActionID: action, in: retried), "Done.")
        let failed = [message("1", .assistant, "Stopped", request: SupervisorActionCenter.turnID(action), status: "failed")]
        XCTAssertEqual(WatchReplyFinder.reply(toActionID: action, in: failed),
                       "The Supervisor couldn't answer that. Check the Supervisor chat on your iPhone.")
        let long = [message("1", .assistant, String(repeating: "a", count: 2000), request: SupervisorActionCenter.turnID(action))]
        XCTAssertEqual(WatchReplyFinder.reply(toActionID: action, in: long)?.count, 1200)
    }

    @MainActor
    func testOnlyAMessageThatReachedTheSupervisorWaitsForAnAnswer() {
        XCTAssertTrue(WatchBridge.reachedTheSupervisor(.accepted("Queued")))
        XCTAssertTrue(WatchBridge.reachedTheSupervisor(.delivered("Sent")))
        XCTAssertFalse(WatchBridge.reachedTheSupervisor(.queued))
        XCTAssertFalse(WatchBridge.reachedTheSupervisor(.unconfirmed("maybe")))
        XCTAssertFalse(WatchBridge.reachedTheSupervisor(.failed("no", retryable: false)))
    }
}
