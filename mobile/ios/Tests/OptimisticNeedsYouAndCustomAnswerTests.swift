import XCTest
@testable import OpenAGI

final class OptimisticNeedsYouAndCustomAnswerTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    // MARK: - 90s TTL Tombstones & Optimistic Removal

    @MainActor
    func testAppModelCardTombstonesSuppressStalePollsAndExpireAfter90s() throws {
        let credentials = Credentials(
            server: URL(string: "https://daemon.example.com")!,
            nodeID: "mobile:tombstone-test",
            token: "synthetic-test-token"
        )
        let model = AppModel(
            credentials: credentials,
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )

        let stateJSON = Data(#"""
        {
          "enabled": true,
          "running": false,
          "cards": [
            {
              "id": "card_1",
              "questionId": "q_1",
              "headline": "Deploy TestFlight build?",
              "project": "openAGI",
              "needsYou": true
            },
            {
              "id": "card_2",
              "questionId": "q_2",
              "headline": "Merge PR #702?",
              "project": "openAGI",
              "needsYou": true
            }
          ],
          "questions": [
            { "id": "q_1", "title": "Deploy TestFlight build?", "needsYou": true },
            { "id": "q_2", "title": "Merge PR #702?", "needsYou": true }
          ]
        }
        """#.utf8)
        let state = try ProtocolDecoder.json.decode(FleetState.self, from: stateJSON)
        _ = model.acceptFleetState(state)
        XCTAssertEqual(model.fleetNeedsYouCount, 2)
        XCTAssertEqual(model.inboxBadgeCount, 2)

        let t0 = Date()
        let rollback = model.markCardActedOptimistically(cardID: "card_1", questionID: "q_1", now: t0)
        XCTAssertEqual(model.fleetNeedsYouCount, 1)
        XCTAssertEqual(model.inboxBadgeCount, 1)

        // Stale poll within 90s TTL must NOT resurrect card_1 or q_1.
        let filtered = model.acceptFleetState(state, now: t0.addingTimeInterval(45))
        XCTAssertEqual(filtered.cards.map(\.id), ["card_2"])
        XCTAssertEqual(filtered.questions.map(\.id), ["q_2"])
        XCTAssertEqual(model.fleetNeedsYouCount, 1)

        // After 90s TTL expiry, pure helper expires tombstone.
        let activeAt95 = AppModel.activeTombstoneIDs(from: ["card_1": t0], now: t0.addingTimeInterval(95))
        XCTAssertFalse(activeAt95.contains("card_1"))

        // Rollback on genuine recoverable error restores card_1 immediately.
        model.rollbackCardActed(rollback)
        XCTAssertEqual(model.fleetNeedsYouCount, 2)
    }

    func testPendingActionTombstoneFilteringAndExpiry() throws {
        let json = Data(#"""
        [
          {
            "id": "pa_1",
            "toolName": "fleet_send_message",
            "summary": "Send follow-up",
            "status": "pending",
            "createdAt": "2026-12-11T01:00:00Z"
          },
          {
            "id": "pa_2",
            "toolName": "start_computer_use_session",
            "summary": "Control Mac",
            "status": "pending",
            "createdAt": "2026-12-11T01:01:00Z"
          }
        ]
        """#.utf8)
        let actions = try ProtocolDecoder.json.decode([PendingAction].self, from: json)
        let t0 = Date(timeIntervalSince1970: 1_796_800_000)

        let active = AppModel.activeTombstoneIDs(from: ["pa_1": t0], now: t0.addingTimeInterval(30))
        XCTAssertEqual(AppModel.filterPendingActions(actions, tombstones: active).map(\.id), ["pa_2"])

        let expired = AppModel.activeTombstoneIDs(from: ["pa_1": t0], now: t0.addingTimeInterval(95))
        XCTAssertEqual(AppModel.filterPendingActions(actions, tombstones: expired).map(\.id), ["pa_1", "pa_2"])
    }

    @MainActor
    func testRetainedConsumedApprovalIsTombstonedOutOfPendingList() throws {
        let credentials = Credentials(
            server: URL(string: "https://daemon.example.com")!,
            nodeID: "mobile:approval-consumed-test",
            token: "synthetic-test-token"
        )
        let model = AppModel(
            credentials: credentials,
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )
        let json = Data(#"""
        [
          {
            "id": "pa_failed",
            "toolName": "start_computer_use_session",
            "summary": "Control Mac",
            "status": "pending",
            "createdAt": "2026-12-11T01:00:00Z"
          },
          {
            "id": "pa_live",
            "toolName": "fleet_send_message",
            "summary": "Send follow-up",
            "status": "pending",
            "createdAt": "2026-12-11T01:01:00Z"
          }
        ]
        """#.utf8)
        let actions = try ProtocolDecoder.json.decode([PendingAction].self, from: json)
        let t0 = Date()
        _ = model.acceptPendingActions(actions, now: t0)
        XCTAssertEqual(model.pendingActionsCount, 2)

        model.retainConsumedApproval(actions[0], now: t0)

        XCTAssertEqual(model.retainedApproval?.id, "pa_failed")
        XCTAssertEqual(model.workspace.pendingActions?.map(\.id), ["pa_live"])
        XCTAssertEqual(model.pendingActionsCount, 1)

        // A stale poll within the 90s TTL must keep the consumed approval hidden.
        let filtered = model.acceptPendingActions(actions, now: t0.addingTimeInterval(30))
        XCTAssertEqual(filtered.map(\.id), ["pa_live"])
        XCTAssertEqual(model.pendingActionsCount, 1)
    }

    // MARK: - Custom Answer Routing via `op: "reply"`

    func testCustomAnswerActionUsesReplyOp() {
        let answer = "Use staging.openagi.example"
        let action = SupervisorCardAction(op: "reply", label: answer, value: answer)
        XCTAssertEqual(action.op, "reply")
        XCTAssertEqual(action.value, answer)
        XCTAssertNotEqual(action.op, "answer")
    }

    // MARK: - Authoritative Needs You <-> Projects Reconciliation

    func testProjectsBoardDerivesOpenDecisionsAuthoritativelyFromLiveStateMinusActedIDs() throws {
        let stalePortfolio = FleetPortfolio(
            projects: [
                FleetPortfolioProject(
                    id: "openagi",
                    name: "openAGI",
                    stage: "waiting_on_you",
                    stageReason: "Approve build 2189?",
                    counts: FleetPortfolioCounts(running: 1, waitingCi: 0, needsYou: 2, total: 2),
                    openQuestions: [
                        FleetPortfolioQuestion(
                            id: "q_answered",
                            title: "Approve build 2189?",
                            threadKey: "coding:c1",
                            recommendation: "Approve",
                            options: ["Approve", "Hold"]
                        ),
                        FleetPortfolioQuestion(
                            id: "q_open",
                            title: "Pick launch copy?",
                            threadKey: "coding:c2",
                            recommendation: "Option A",
                            options: ["Option A", "Option B"]
                        )
                    ]
                )
            ]
        )

        let liveStateJSON = Data(#"""
        {
          "enabled": true,
          "running": false,
          "cards": [
            {
              "id": "card_open",
              "questionId": "q_open",
              "headline": "Pick launch copy?",
              "project": "openAGI",
              "needsYou": true
            }
          ],
          "questions": [
            { "id": "q_open", "title": "Pick launch copy?", "project": "openAGI", "needsYou": true }
          ]
        }
        """#.utf8)
        let liveState = try ProtocolDecoder.json.decode(FleetState.self, from: liveStateJSON)

        // 1. With liveStateAuthoritative: true, only q_open survives (NOT stale portfolio needsYou: 2).
        let boardWithOneOpen = ProjectStatusBoardSnapshot.build(
            portfolio: stalePortfolio,
            hierarchy: nil,
            fleetState: liveState,
            actedCardIDs: ["q_answered"],
            liveStateAuthoritative: true
        )
        let projWithOne = try XCTUnwrap(boardWithOneOpen.projects.first)
        XCTAssertEqual(projWithOne.needsYouCount, 1)
        XCTAssertEqual(projWithOne.decisions.map(\.id), ["q_open"])
        XCTAssertEqual(projWithOne.decisions.first?.recommendation, "Option A")

        // 2. Once q_open is also optimistically acted, project immediately transitions out of waitingOnYou!
        let boardAllClear = ProjectStatusBoardSnapshot.build(
            portfolio: stalePortfolio,
            hierarchy: nil,
            fleetState: liveState,
            actedCardIDs: ["q_answered", "card_open", "q_open"],
            liveStateAuthoritative: true
        )
        let projCleared = try XCTUnwrap(boardAllClear.projects.first)
        XCTAssertEqual(projCleared.needsYouCount, 0)
        XCTAssertTrue(projCleared.decisions.isEmpty)
        XCTAssertEqual(projCleared.stage, .movingForward)
    }
}
