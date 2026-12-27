import XCTest
@testable import OpenAGI

final class FleetConversationLiveTests: XCTestCase {
    func testCleanTextStripsProjectCharterHeader() {
        let raw = """
        [Project Charter: bb-website (autonomous)]
        Goal: Verify the public OpenAGI site
        Mode: ship

        Who did these mock ups and designs?
        """
        XCTAssertEqual(FleetConversationView.cleanText(raw), "Who did these mock ups and designs?")
    }

    func testMergeRefreshDropsOptimisticEchoWhenRealUserMessageArrives() {
        let existing = FleetConversation(
            messages: [
                FleetConversationMessage(id: "m1", role: "assistant", text: "Ready."),
                FleetConversationMessage(id: "optimistic:123", role: "user", text: "Who did these mock ups?")
            ],
            truncated: false
        )
        let latest = FleetConversation(
            messages: [
                FleetConversationMessage(
                    id: "real-1",
                    role: "user",
                    text: "[Project Charter: bb-website (ship)]\nGoal: Test\n\nWho did these mock ups?"
                )
            ],
            truncated: false
        )
        let merged = FleetConversationMerge.mergeRefresh(existing: existing, latest: latest)
        XCTAssertEqual(merged.messages.filter { $0.role == "user" }.count, 1)
        XCTAssertEqual(merged.messages.first(where: { $0.role == "user" })?.id, "real-1")
    }

    func testUpsertToolStepUpdatesInPlaceByCallId() {
        let running = FleetThreadToolStep(toolName: "shell", target: "npm test", status: "running", callId: "c1")
        let done = FleetThreadToolStep(toolName: "shell", target: "npm test", status: "completed", callId: "c1")
        let afterRun = FleetConversationMerge.upsertToolStep([], incoming: running)
        let afterDone = FleetConversationMerge.upsertToolStep(afterRun, incoming: done)
        XCTAssertEqual(afterDone.count, 1)
        XCTAssertEqual(afterDone[0].status, "completed")
    }

    func testDecodesThinkingLiveEvent() {
        let event = FleetThreadLiveEvent.decode(
            name: "thinking",
            data: #"{"text":"Checking CSS tokens","ts":"2026-12-27T01:00:00Z"}"#
        )
        guard case let .thinking(text, _)? = event else {
            return XCTFail("Expected .thinking event")
        }
        XCTAssertEqual(text, "Checking CSS tokens")
    }
}
