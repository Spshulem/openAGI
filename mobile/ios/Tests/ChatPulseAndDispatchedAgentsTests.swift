import Foundation
import XCTest
@testable import OpenAGI

final class ChatPulseAndDispatchedAgentsTests: XCTestCase {
    private let base = Date(timeIntervalSince1970: 1_790_000_000)

    private func at(_ seconds: TimeInterval) -> Date {
        base.addingTimeInterval(seconds)
    }

    // MARK: - 1. DispatchedAgentRef Lenient Decoding & Persistence

    func testDispatchedAgentRefDecodesLenientlyOnSupervisorMessages() throws {
        let json = """
        {
          "thread": "supervisor",
          "messages": [
            {
              "id": "m1",
              "role": "assistant",
              "text": "Started two agents to fix CI and update iOS.",
              "at": "2026-12-08T05:30:00.000Z",
              "dispatchedAgents": [
                {
                  "threadKey": "paseo:srv_mac.agt_1",
                  "title": "Fix iOS Pulse Bar",
                  "project": "openAGI",
                  "host": "spencer-mac",
                  "action": "spawn",
                  "state": "running",
                  "at": "2026-12-08T05:30:00Z"
                },
                {
                  "thread_key": "codex:session_2",
                  "title": 42,
                  "project": "  ",
                  "host": null,
                  "action": "nudge",
                  "state": "needs-human",
                  "at": "not-a-date"
                },
                {
                  "title": "Missing thread key should be dropped"
                },
                "malformed-entry"
              ]
            },
            {
              "id": "m2",
              "role": "assistant",
              "text": "Older daemon message without dispatchedAgents.",
              "at": "2026-12-08T05:31:00Z",
              "dispatchedAgents": "not-an-array"
            }
          ]
        }
        """

        let page = try ProtocolDecoder.json.decode(ConversationPage.self, from: Data(json.utf8))
        XCTAssertEqual(page.messages.count, 2)

        let agents = try XCTUnwrap(page.messages[0].dispatchedAgents)
        XCTAssertEqual(agents.count, 2, "Malformed entries are dropped without failing the message")

        XCTAssertEqual(agents[0].threadKey, "paseo:srv_mac.agt_1")
        XCTAssertEqual(agents[0].title, "Fix iOS Pulse Bar")
        XCTAssertEqual(agents[0].project, "openAGI")
        XCTAssertEqual(agents[0].host, "spencer-mac")
        XCTAssertEqual(agents[0].action, "spawn")
        XCTAssertEqual(agents[0].state, "running")
        XCTAssertNotNil(agents[0].at)

        XCTAssertEqual(agents[1].threadKey, "codex:session_2")
        XCTAssertNil(agents[1].title, "Wrong-typed optional fields decode as nil")
        XCTAssertNil(agents[1].project, "Blank strings decode as nil")
        XCTAssertNil(agents[1].host)
        XCTAssertEqual(agents[1].action, "nudge")
        XCTAssertEqual(agents[1].state, "needs-human")
        XCTAssertNil(agents[1].at, "Invalid date strings decode as nil")

        XCTAssertNil(page.messages[1].dispatchedAgents, "Non-array dispatchedAgents degrades cleanly to nil")
    }

    func testChatFinalFrameAndHistoryMergePreserveDispatchedAgents() throws {
        let sse = SSEEvent(
            name: "final",
            data: #"{"reply":"Dispatched.","dispatchedAgents":[{"threadKey":"paseo:mac.a1","title":"Build iOS","project":"openAGI","state":"running"},{"bad":true}]}"#
        )
        guard case let .final(frame) = ChatEvent.decode(sse) else {
            return XCTFail("Expected .final event")
        }
        XCTAssertEqual(frame.dispatchedAgents?.map(\.threadKey), ["paseo:mac.a1"])
        XCTAssertEqual(frame.dispatchedAgents?.first?.title, "Build iOS")

        let ref = DispatchedAgentRef(
            threadKey: "paseo:mac.a1",
            title: "Build iOS",
            project: "openAGI",
            host: "spencer-mac",
            action: "dispatch",
            state: "running",
            at: at(10)
        )
        let serverMsg = ConversationMessage(
            id: "m1",
            role: .assistant,
            text: "Dispatched.",
            at: at(10),
            dispatchedAgents: [ref]
        )
        let merged = ChatHistoryMerge.merge(local: [], server: [serverMsg])
        XCTAssertEqual(merged.first?.dispatchedAgents, [ref])

        let saved = ChatHistoryCodec.saved(merged[0])
        let restored = ChatHistoryCodec.message(saved)
        XCTAssertEqual(restored.dispatchedAgents, [ref])
    }

    func testDispatchedAgentPresentationJoinsAgainstLiveFleetThreads() {
        let runningRef = DispatchedAgentRef(threadKey: "paseo:m.1", title: "Initial Title", project: "openAGI", state: "running")
        let waitingRef = DispatchedAgentRef(threadKey: "paseo:m.2", title: "Deploy Check", state: "running")
        let doneRef = DispatchedAgentRef(threadKey: "paseo:m.3", title: "Lint Pass", state: "running")
        let failedRef = DispatchedAgentRef(threadKey: "paseo:m.4", title: "Xcode Build", state: "running")

        let liveThreads: [FleetThread] = [
            FleetThread(key: "paseo:m.1", title: "Live Running Agent", project: "openAGI", state: "running", live: true),
            FleetThread(key: "paseo:m.2", title: "Deploy Check", state: "needs-human", reason: "Needs deploy approval", live: false),
            FleetThread(key: "paseo:m.3", title: "Lint Pass", state: "done", live: false),
            FleetThread(key: "paseo:m.4", title: "Xcode Build", state: "blocked", blockers: ["Signing failed"], live: false)
        ]

        let p1 = DispatchedAgentPresentation.resolve(ref: runningRef, threads: liveThreads)
        XCTAssertEqual(p1.title, "Live Running Agent")
        XCTAssertEqual(p1.status, .running)
        XCTAssertTrue(p1.isWorking)

        let p2 = DispatchedAgentPresentation.resolve(ref: waitingRef, threads: liveThreads)
        XCTAssertEqual(p2.status, .waitingOnYou)
        XCTAssertEqual(p2.statusLabel, "Waiting on you")
        XCTAssertFalse(p2.isWorking)

        let p3 = DispatchedAgentPresentation.resolve(ref: doneRef, threads: liveThreads)
        XCTAssertEqual(p3.status, .done)
        XCTAssertEqual(p3.statusLabel, "Done")

        let p4 = DispatchedAgentPresentation.resolve(ref: failedRef, threads: liveThreads)
        XCTAssertEqual(p4.status, .failed)
        XCTAssertEqual(p4.statusLabel, "Blocked")
    }

    // MARK: - 2. SupervisorChatPulseParser

    func testPulseParserTracksUnrespondedApprovalsAndClearsAnsweredCodes() {
        let msg1 = ChatMessage(
            role: .assistant,
            text: """
            Two actions need your OK:
            - Say 'yes 12' to Send to iOS Build Agent.
            - Say 'yes 34' to Merge PR #534.
            """,
            timestamp: at(0)
        )
        let msg2 = ChatMessage(
            role: .user,
            text: "yes 12",
            timestamp: at(10)
        )
        let msg3 = ChatMessage(
            role: .assistant,
            text: "Approved 12. Also say 'yes 56' to Restart staging daemon.",
            timestamp: at(20)
        )

        let open = SupervisorChatPulseParser.unrespondedApprovals(in: [msg1, msg2, msg3])
        XCTAssertEqual(open.map(\.code), ["34", "56"])
        XCTAssertEqual(open[0].messageID, msg1.id)
        XCTAssertEqual(open[1].messageID, msg3.id)

        // Cancel one code specifically
        let msg4 = ChatMessage(role: .user, text: "cancel 34", timestamp: at(30))
        let afterCancel = SupervisorChatPulseParser.unrespondedApprovals(in: [msg1, msg2, msg3, msg4])
        XCTAssertEqual(afterCancel.map(\.code), ["56"])

        // Queued user response immediately clears the remaining code
        let afterQueued = SupervisorChatPulseParser.unrespondedApprovals(
            in: [msg1, msg2, msg3, msg4],
            queuedTexts: ["yes 56"]
        )
        XCTAssertTrue(afterQueued.isEmpty)
    }

    func testPulseParserClearsAllOnApproveAllAndCancelAllAndTracksReissuedCodes() {
        let prompt1 = ChatMessage(
            role: .assistant,
            text: "Say 'yes 12' to Deploy web.\nSay 'yes 19' to Notify team.",
            timestamp: at(0)
        )
        let approveAll = ChatMessage(role: .user, text: "approve all", timestamp: at(15))
        XCTAssertTrue(SupervisorChatPulseParser.unrespondedApprovals(in: [prompt1, approveAll]).isEmpty)

        // A later prompt re-issuing code 12 should appear as open again
        let prompt2 = ChatMessage(
            role: .assistant,
            text: "Say 'yes 12' to Run migration.\nSay 'yes 77' to Publish release.",
            timestamp: at(30)
        )
        let openAfterReissue = SupervisorChatPulseParser.unrespondedApprovals(in: [prompt1, approveAll, prompt2])
        XCTAssertEqual(openAfterReissue.map(\.code), ["12", "77"])
        XCTAssertEqual(openAfterReissue[0].messageID, prompt2.id)

        // Cancel all clears everything
        let cancelAll = ChatMessage(role: .user, text: "cancel all", timestamp: at(45))
        XCTAssertTrue(SupervisorChatPulseParser.unrespondedApprovals(in: [prompt1, approveAll, prompt2, cancelAll]).isEmpty)

        // Comma-separated multi-code approval clears listed codes only
        let multiAnswer = ChatMessage(role: .user, text: "yes 12, yes 77", timestamp: at(50))
        XCTAssertTrue(SupervisorChatPulseParser.unrespondedApprovals(in: [prompt2, multiAnswer]).isEmpty)

        // Streaming or failed messages do not produce pending approvals
        let streaming = ChatMessage(role: .assistant, text: "Say 'yes 88' to Push.", isStreaming: true, timestamp: at(60))
        let failed = ChatMessage(role: .assistant, text: "Say 'yes 89' to Push.", isFailed: true, timestamp: at(65))
        XCTAssertTrue(SupervisorChatPulseParser.unrespondedApprovals(in: [streaming, failed]).isEmpty)
    }

    func testPulseParserDeduplicatesDispatchedAgentsMostRecentFirst() {
        let m1 = ChatMessage(
            role: .assistant,
            text: "Started A and B",
            timestamp: at(0),
            dispatchedAgents: [
                DispatchedAgentRef(threadKey: "paseo:a", title: "Agent A", state: "running"),
                DispatchedAgentRef(threadKey: "paseo:b", title: "Agent B", state: "running")
            ]
        )
        let m2 = ChatMessage(
            role: .assistant,
            text: "Nudged A",
            timestamp: at(60),
            dispatchedAgents: [
                DispatchedAgentRef(threadKey: "paseo:a", title: "Agent A (updated)", state: "needs-human")
            ]
        )

        let entries = SupervisorChatPulseParser.dispatchedAgents(in: [m1, m2])
        XCTAssertEqual(entries.map(\.ref.threadKey), ["paseo:a", "paseo:b"])
        XCTAssertEqual(entries[0].ref.title, "Agent A (updated)")
        XCTAssertEqual(entries[0].messageID, m2.id)
    }

    // MARK: - 3. All 6 Harness Sources in CodingImportSources

    func testCodingImportSourcesIncludesAllSixHarnesses() {
        XCTAssertEqual(
            CodingImportSources.all,
            ["paseo", "conductor", "codex", "claude", "antigravity", "opencode"]
        )

        XCTAssertEqual(
            CodingImportSources.selected(
                paseo: true,
                conductor: true,
                codex: true,
                claude: true,
                antigravity: true,
                opencode: true
            ),
            ["paseo", "conductor", "codex", "claude", "antigravity", "opencode"]
        )

        XCTAssertEqual(
            CodingImportSources.selected(
                paseo: false,
                conductor: false,
                codex: false,
                claude: false,
                antigravity: true,
                opencode: true
            ),
            ["antigravity", "opencode"]
        )

        XCTAssertEqual(
            CodingImportSources.selected(
                paseo: false,
                conductor: false,
                codex: false,
                claude: false,
                antigravity: false,
                opencode: false
            ),
            []
        )
    }

    // MARK: - 4. Scalable Collapsible Queue Tray

    func testScalableQueueTrayAutoCollapsesAtThreeOrMoreWithTapToExpandHint() {
        XCTAssertTrue(ChatQueueTray.isOpen(choice: nil, count: 2, editing: false))
        XCTAssertFalse(ChatQueueTray.isOpen(choice: nil, count: 3, editing: false))
        XCTAssertFalse(ChatQueueTray.isOpen(choice: nil, count: 10, editing: false))

        XCTAssertEqual(ChatQueueTray.collapsedHint(count: 10, open: false, editing: false), "Tap to expand")
        XCTAssertEqual(ChatQueueTray.collapsedHint(count: 3, open: false, editing: false), "Tap to expand")
        XCTAssertNil(ChatQueueTray.collapsedHint(count: 2, open: false, editing: false))
        XCTAssertNil(ChatQueueTray.collapsedHint(count: 10, open: true, editing: false))
        XCTAssertNil(ChatQueueTray.collapsedHint(count: 10, open: false, editing: true))
    }
}
