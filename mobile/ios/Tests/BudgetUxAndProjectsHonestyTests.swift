import XCTest
@testable import OpenAGI

final class BudgetUxAndProjectsHonestyTests: XCTestCase {
    func testDeriveStageNeverMarksIdleProjectWithOpenPRsOrActiveWorkAsMovingForward() {
        let stageWithOpenPRs = ProjectStatusBoardSnapshot.deriveStage(
            hubStage: nil,
            approvedDone: false,
            isPinned: true,
            needsYou: 0,
            decisionsCount: 0,
            blockedCount: 0,
            autoRecoveringCount: 0,
            agentWorkCount: 0,
            running: 0,
            waitingCI: 0,
            hasOpenPRs: true,
            activeWorkCount: 2
        )
        XCTAssertEqual(stageWithOpenPRs, .idle)

        let stageWithRunning = ProjectStatusBoardSnapshot.deriveStage(
            hubStage: nil,
            approvedDone: false,
            isPinned: false,
            needsYou: 0,
            decisionsCount: 0,
            blockedCount: 0,
            autoRecoveringCount: 0,
            agentWorkCount: 0,
            running: 1,
            waitingCI: 0,
            hasOpenPRs: false,
            activeWorkCount: 0
        )
        XCTAssertEqual(stageWithRunning, .movingForward)

        let stageWithWaitingCI = ProjectStatusBoardSnapshot.deriveStage(
            hubStage: nil,
            approvedDone: false,
            isPinned: false,
            needsYou: 0,
            decisionsCount: 0,
            blockedCount: 0,
            autoRecoveringCount: 0,
            agentWorkCount: 0,
            running: 0,
            waitingCI: 1,
            hasOpenPRs: true,
            activeWorkCount: 0
        )
        XCTAssertEqual(stageWithWaitingCI, .movingForward)
    }

    func testSynthesizeStageReasonNeverShowsQuietOnMovingForwardAndExplainsIdleOpenPRs() {
        let pr = ProjectBoardPR(
            id: "spencer/openagi#777",
            ref: "spencer/openAGI#777",
            label: "PR #777",
            title: "Cleanup pass",
            url: URL(string: "https://github.com/spencer/openAGI/pull/777"),
            ciStatus: nil,
            threadKey: nil
        )
        let idleReason = ProjectStatusBoardSnapshot.synthesizeStageReason(
            explicitReason: nil,
            stage: .idle,
            isPinned: true,
            approvedDone: false,
            decisions: [],
            blockedItems: [],
            waitingCiItems: [],
            openPrs: [pr],
            activeGoal: nil,
            runningCount: 0,
            waitingCiCount: 0,
            blockedCount: 0,
            headline: nil
        )
        XCTAssertEqual(idleReason, "Idle — 1 open PR, no active agent")

        let movingReason = ProjectStatusBoardSnapshot.synthesizeStageReason(
            explicitReason: "Quiet — stale hub reason",
            stage: .movingForward,
            isPinned: true,
            approvedDone: false,
            decisions: [],
            blockedItems: [],
            waitingCiItems: [],
            openPrs: [],
            activeGoal: nil,
            runningCount: 0,
            waitingCiCount: 0,
            blockedCount: 0,
            headline: "Quiet — placeholder"
        )
        XCTAssertFalse(movingReason.lowercased().hasPrefix("quiet"))
    }

    func testPortfolioDecodingAndSearchMatchesSignInWithChatGPTToSIWCViaMatchersGoalActiveWorkAndThreads() throws {
        let json = Data(#"""
        {
          "at": "2026-12-11T00:00:00Z",
          "totals": {
            "projects": 2,
            "threads": 2,
            "running": 0,
            "waitingCi": 0,
            "needsYou": 0,
            "orphanedNeedsHuman": 0,
            "stalled": 0,
            "activeWorkItems": 1,
            "activeWorkUnowned": 0
          },
          "summary": {
            "shippedLast24hCount": 2,
            "autoUnblockingCount": 0,
            "missingGoalCount": 1
          },
          "projects": [
            {
              "id": "siwc",
              "name": "SIWC",
              "pinned": true,
              "repo": "spencer/siwc",
              "goal": "Ship ChatGPT OAuth login end-to-end",
              "hasExplicitGoal": true,
              "matchers": ["sign in with ChatGPT", "chatgpt oauth"],
              "counts": {
                "running": 0,
                "waitingCi": 0,
                "needsYou": 0,
                "orphanedNeedsHuman": 0,
                "stalled": 0,
                "done": 0,
                "total": 1,
                "activeWork": 1,
                "openPrs": 1
              },
              "openQuestions": [],
              "activeWork": [
                {
                  "id": "aw_1",
                  "goal": "Consent screen polish",
                  "nextAction": "Wire callback verification"
                }
              ],
              "threads": [
                {
                  "key": "codex:siwc-pkce",
                  "title": "PKCE token exchange thread",
                  "state": "idle",
                  "hasOpenQuestion": false,
                  "muted": false
                }
              ],
              "openPrs": [
                {
                  "ref": "spencer/siwc#12",
                  "state": "OPEN",
                  "title": "Add PKCE support"
                }
              ]
            },
            {
              "id": "missing-goal",
              "name": "MissingGoalProj",
              "pinned": true,
              "hasExplicitGoal": false,
              "counts": {
                "running": 0,
                "waitingCi": 0,
                "needsYou": 0,
                "orphanedNeedsHuman": 0,
                "stalled": 0,
                "done": 0,
                "total": 0,
                "activeWork": 0
              },
              "openQuestions": [],
              "activeWork": [],
              "threads": []
            }
          ]
        }
        """#.utf8)

        let portfolio = try ProtocolDecoder.json.decode(FleetPortfolio.self, from: json)
        XCTAssertEqual(portfolio.summary?.missingGoalCount, 1)
        XCTAssertEqual(portfolio.projects.first?.matchers, ["sign in with ChatGPT", "chatgpt oauth"])
        XCTAssertEqual(portfolio.projects.first?.hasExplicitGoal, true)

        let snapshot = ProjectStatusBoardSnapshot.build(
            portfolio: portfolio,
            hierarchy: nil,
            fleetState: nil
        )
        XCTAssertEqual(snapshot.missingGoalCount, 1)

        let siwc = try XCTUnwrap(snapshot.projects.first(where: { $0.name == "SIWC" }))
        // Idle with open PR + activeWork (0 running, 0 CI) MUST be `.idle`, never `.movingForward`.
        XCTAssertEqual(siwc.stage, .idle)
        XCTAssertEqual(snapshot.filtered(by: .all, query: "sign in with ChatGPT").map(\.name), ["SIWC"])
        XCTAssertEqual(snapshot.filtered(by: .all, query: "OAuth login end-to-end").map(\.name), ["SIWC"])
        XCTAssertEqual(snapshot.filtered(by: .all, query: "Wire callback verification").map(\.name), ["SIWC"])
        XCTAssertEqual(snapshot.filtered(by: .all, query: "PKCE token exchange").map(\.name), ["SIWC"])

        let auditPrompt = ProjectsStatusBoardView.buildAuditGoalsPrompt(for: snapshot)
        XCTAssertTrue(auditPrompt.contains("#MissingGoalProj"))
        XCTAssertFalse(auditPrompt.contains("#SIWC"))
    }

    func testConversationMessageDecodesErrorCodeAndPersistsThroughChatHistoryAndTriggersBudgetBar() throws {
        let json = Data(#"""
        {
          "id": "srv_budget_1",
          "role": "assistant",
          "text": "I couldn't complete that request right now.",
          "at": "2026-12-11T00:05:00Z",
          "status": "failed",
          "errorCode": "budget"
        }
        """#.utf8)

        let decoded = try ProtocolDecoder.json.decode(ConversationMessage.self, from: json)
        XCTAssertEqual(decoded.errorCode, "budget")
        XCTAssertTrue(decoded.isBudgetError)

        let merged = ChatHistoryMerge.merge(local: [], server: [decoded])
        let chatMsg = try XCTUnwrap(merged.first)
        XCTAssertEqual(chatMsg.errorCode, "budget")
        XCTAssertTrue(BudgetLimitPrompt.isBudgetExceeded(chatMsg))

        let saved = ChatHistoryCodec.saved(chatMsg)
        XCTAssertEqual(saved.errorCode, "budget")
        let restored = ChatHistoryCodec.message(saved)
        XCTAssertEqual(restored.errorCode, "budget")
        XCTAssertTrue(BudgetLimitPrompt.isBudgetExceeded(restored))
    }
}
