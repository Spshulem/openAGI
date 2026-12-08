import XCTest
@testable import SupervisorChannelsKit

final class SupervisorChatPulseTests: XCTestCase {
    func testTracksUnrespondedApprovalCodesAcrossMultiTurnConversationAndClearsAnsweredOnes() {
        let messages: [ChatPulseMessageInput] = [
            ChatPulseMessageInput(
                role: "assistant",
                text: """
                Two actions are awaiting confirmation:
                Say 'yes 12' to Send to Defense Chronicles App Setup, queued behind its active turn.
                Say 'yes 22' to Send to TileNews — App Store submission, queued behind its active turn.
                """
            ),
            ChatPulseMessageInput(
                role: "user",
                text: "yes 12"
            ),
            ChatPulseMessageInput(
                role: "assistant",
                text: "Approved 12. Also ready: Say 'yes 35' to merge PR #540."
            )
        ]

        let pulse = SupervisorChatPulse.summarize(messages: messages)
        XCTAssertEqual(pulse.waitingCount, 2)
        XCTAssertTrue(pulse.hasWaiting)
        XCTAssertEqual(pulse.waitingBannerText, "2 waiting for you")
        XCTAssertEqual(pulse.pendingApprovals.map(\.code), ["22", "35"])
        XCTAssertEqual(pulse.approveAllCommand, "yes 22, yes 35")
        XCTAssertEqual(pulse.cancelAllCommand, "no 22, no 35")
    }

    func testClearsIndividualCodesOnCancelDenyOrCommaSeparatedList() {
        let messages: [ChatPulseMessageInput] = [
            ChatPulseMessageInput(
                role: "assistant",
                text: """
                Say 'yes 12' to deploy staging.
                Say 'yes 24' to restart worker.
                Say 'yes 36' to merge docs PR.
                """
            ),
            ChatPulseMessageInput(
                role: "user",
                text: "cancel 12, 24"
            )
        ]

        let remaining = SupervisorChatPulse.unrespondedApprovals(in: messages)
        XCTAssertEqual(remaining.map(\.code), ["36"])
    }

    func testApproveAllAndCancelAllClearOnlyPriorPromptsAndKeepSubsequentOnes() {
        let clearedByApproveAll = SupervisorChatPulse.summarize(messages: [
            ChatPulseMessageInput(
                role: "assistant",
                text: "Say 'yes 11' to run migration.\nSay 'yes 19' to publish build."
            ),
            ChatPulseMessageInput(role: "user", text: "approve all")
        ])
        XCTAssertEqual(clearedByApproveAll.waitingCount, 0)
        XCTAssertFalse(clearedByApproveAll.hasWaiting)
        XCTAssertNil(clearedByApproveAll.waitingBannerText)
        XCTAssertNil(clearedByApproveAll.approveAllCommand)

        let clearedThenNewPrompt = SupervisorChatPulse.summarize(messages: [
            ChatPulseMessageInput(
                role: "assistant",
                text: "Say 'yes 11' to run migration.\nSay 'yes 19' to publish build."
            ),
            ChatPulseMessageInput(role: "user", text: "cancel all"),
            ChatPulseMessageInput(
                role: "assistant",
                text: "Cancelled both. Next up: Say 'yes 48' to notify QA."
            )
        ])
        XCTAssertEqual(clearedThenNewPrompt.waitingCount, 1)
        XCTAssertEqual(clearedThenNewPrompt.waitingBannerText, "1 waiting for you")
        XCTAssertEqual(clearedThenNewPrompt.pendingApprovals.map(\.code), ["48"])
    }

    func testAggregatesRecentDispatchedAgentsNewestFirstAndDecodesJsonPayload() throws {
        let json = """
        [
          {
            "threadKey": "paseo:mac-studio.pay-1",
            "title": "Payments Retry Fix",
            "project": "payments",
            "host": "mac-studio",
            "action": "sent",
            "state": "running",
            "at": "2026-12-08T03:00:00Z"
          }
        ]
        """
        let decoded = try JSONDecoder().decode([DispatchedAgentBrief].self, from: Data(json.utf8))
        XCTAssertEqual(decoded.count, 1)
        XCTAssertEqual(decoded[0].id, "paseo:mac-studio.pay-1")
        XCTAssertEqual(decoded[0].project, "payments")

        let pulse = SupervisorChatPulse.summarize(messages: [
            ChatPulseMessageInput(
                role: "assistant",
                text: "Started initial pass.",
                dispatchedAgents: [
                    DispatchedAgentBrief(threadKey: "paseo:mac.a1", title: "Agent 1", project: "openAGI", action: "started", state: "started"),
                    DispatchedAgentBrief(threadKey: "paseo:mac.a2", title: "Agent 2", project: "openAGI", action: "sent", state: "sent")
                ]
            ),
            ChatPulseMessageInput(
                role: "assistant",
                text: "Nudged Agent 1.",
                dispatchedAgents: [
                    DispatchedAgentBrief(threadKey: "paseo:mac.a1", title: "Agent 1", project: "openAGI", action: "nudged", state: "running")
                ]
            )
        ])

        XCTAssertEqual(pulse.recentDispatchedAgents.map(\.threadKey), ["paseo:mac.a1", "paseo:mac.a2"])
        XCTAssertEqual(pulse.recentDispatchedAgents.first?.action, "nudged")
        XCTAssertEqual(pulse.recentDispatchedAgents.first?.state, "running")
    }
}
