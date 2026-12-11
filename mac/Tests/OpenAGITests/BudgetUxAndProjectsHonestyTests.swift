import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

final class BudgetUxAndProjectsHonestyTests: XCTestCase {
  func testDeriveStageNeverMarksIdleProjectWithOpenPRsOrActiveWorkAsMovingForward() {
    let stageWithOpenPRs = ProjectsBoardBuilder.deriveStage(
      hubStage: nil,
      approvedDone: false,
      isPinned: true,
      needsYou: 0,
      orphanedNeedsHuman: 0,
      openQuestionsCount: 0,
      blockedCount: 0,
      autoRecoveringCount: 0,
      agentWorkCount: 0,
      running: 0,
      waitingCI: 0,
      hasOpenPRs: true,
      activeWorkCount: 3
    )
    XCTAssertEqual(stageWithOpenPRs, .idle)

    let stageWithRunning = ProjectsBoardBuilder.deriveStage(
      hubStage: nil,
      approvedDone: false,
      isPinned: true,
      needsYou: 0,
      orphanedNeedsHuman: 0,
      openQuestionsCount: 0,
      blockedCount: 0,
      autoRecoveringCount: 0,
      agentWorkCount: 0,
      running: 1,
      waitingCI: 0,
      hasOpenPRs: false,
      activeWorkCount: 0
    )
    XCTAssertEqual(stageWithRunning, .movingForward)

    let stageWithCI = ProjectsBoardBuilder.deriveStage(
      hubStage: nil,
      approvedDone: false,
      isPinned: false,
      needsYou: 0,
      orphanedNeedsHuman: 0,
      openQuestionsCount: 0,
      blockedCount: 0,
      autoRecoveringCount: 0,
      agentWorkCount: 0,
      running: 0,
      waitingCI: 1,
      hasOpenPRs: true,
      activeWorkCount: 0
    )
    XCTAssertEqual(stageWithCI, .movingForward)
  }

  func testSynthesizeStageReasonNeverShowsQuietOnMovingForwardAndExplainsIdleOpenPRs() {
    let openPR = FleetPortfolioPR(
      ref: "spencer/openAGI#777",
      url: "https://github.com/spencer/openAGI/pull/777",
      title: "Cleanup pass",
      state: "OPEN",
      ciState: nil,
      mergeState: nil,
      threadKey: nil
    )

    let idleReasonWithPRs = ProjectsBoardBuilder.synthesizeStageReason(
      explicitReason: nil,
      stage: .idle,
      isPinned: true,
      approvedDone: false,
      openQuestions: [],
      blockedItems: [],
      waitingCiItems: [],
      openPRs: [openPR],
      activeWork: [],
      threads: [],
      runningCount: 0,
      waitingCICount: 0,
      blockedCount: 0,
      headline: nil
    )
    XCTAssertEqual(idleReasonWithPRs, "Idle — 1 open PR, no active agent")

    let movingReason = ProjectsBoardBuilder.synthesizeStageReason(
      explicitReason: "Quiet — stale hub label",
      stage: .movingForward,
      isPinned: true,
      approvedDone: false,
      openQuestions: [],
      blockedItems: [],
      waitingCiItems: [],
      openPRs: [],
      activeWork: [],
      threads: [],
      runningCount: 0,
      waitingCICount: 0,
      blockedCount: 0,
      headline: "Quiet — nothing yet"
    )
    XCTAssertFalse(movingReason.lowercased().hasPrefix("quiet"))
  }

  func testPortfolioDecodingAndSearchMatchesSignInWithChatGPTToSIWCViaMatchersAndGoal() throws {
    let json = """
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
        "shippedLast24hCount": 3,
        "autoUnblockingCount": 1,
        "missingGoalCount": 1
      },
      "projects": [
        {
          "id": "siwc",
          "name": "SIWC",
          "pinned": true,
          "repo": "spencer/siwc",
          "goal": "Ship OAuth login flow for ChatGPT accounts",
          "hasExplicitGoal": true,
          "matchers": ["sign in with ChatGPT", "chatgpt oauth", "siwc"],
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
              "id": "aw_siwc",
              "goal": "Polish consent screen"
            }
          ],
          "threads": [],
          "openPrs": [
            {
              "ref": "spencer/siwc#12",
              "state": "OPEN",
              "title": "Add PKCE support"
            }
          ]
        },
        {
          "id": "nogoal",
          "name": "NoGoalProj",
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
    """

    let portfolio = try JSONDecoder().decode(FleetPortfolioSnapshot.self, from: Data(json.utf8))
    XCTAssertEqual(portfolio.summary?.missingGoalCount, 1)
    XCTAssertEqual(portfolio.projects.first?.matchers, ["sign in with ChatGPT", "chatgpt oauth", "siwc"])
    XCTAssertEqual(portfolio.projects.first?.hasExplicitGoal, true)
    XCTAssertEqual(portfolio.projects.last?.hasExplicitGoal, false)

    let board = ProjectsBoardBuilder.build(
      portfolio: portfolio,
      hierarchyProjects: [],
      threads: [],
      questions: []
    )
    XCTAssertEqual(board.summary.missingGoalCount, 1)

    let siwc = try XCTUnwrap(board.items.first(where: { $0.name == "SIWC" }))
    // Even with 1 open PR + 1 activeWork, 0 running and 0 CI MUST be `.idle`, never `.movingForward`.
    XCTAssertEqual(siwc.stage, .idle)
    XCTAssertTrue(siwc.matches(searchQuery: "sign in with ChatGPT"))
    XCTAssertTrue(siwc.matches(searchQuery: "OAuth login flow"))
    XCTAssertEqual(siwc.goal, "Ship OAuth login flow for ChatGPT accounts")
    XCTAssertTrue(siwc.hasExplicitGoal)

    let auditPrompt = ProjectsStatusBoardView.buildAuditGoalsPrompt(for: board)
    XCTAssertTrue(auditPrompt.contains("#NoGoalProj"))
    XCTAssertFalse(auditPrompt.contains("#SIWC"))
  }

  func testSyncedSupervisorMessageDecodesBudgetErrorCodeAndFlagsIsBudgetError() throws {
    let jsonWithErrorCode = """
    {
      "id": "msg_budget_1",
      "role": "assistant",
      "text": "I couldn't complete that request right now.",
      "at": "2026-12-11T00:05:00Z",
      "status": "failed",
      "errorCode": "budget"
    }
    """
    let msg1 = try JSONDecoder().decode(SyncedSupervisorMessage.self, from: Data(jsonWithErrorCode.utf8))
    XCTAssertEqual(msg1.errorCode, "budget")
    XCTAssertTrue(msg1.isBudgetError)
    XCTAssertTrue(msg1.isFailedTurn)

    let jsonWithTextOnly = """
    {
      "id": "msg_budget_2",
      "role": "assistant",
      "text": "Daily budget reached ($40.50 / $40.00).",
      "at": "2026-12-11T00:06:00Z"
    }
    """
    let msg2 = try JSONDecoder().decode(SyncedSupervisorMessage.self, from: Data(jsonWithTextOnly.utf8))
    XCTAssertNil(msg2.errorCode)
    XCTAssertTrue(msg2.isBudgetError)

    let normalJson = """
    {
      "id": "msg_ok_1",
      "role": "assistant",
      "text": "All PRs look green.",
      "at": "2026-12-11T00:07:00Z"
    }
    """
    let msg3 = try JSONDecoder().decode(SyncedSupervisorMessage.self, from: Data(normalJson.utf8))
    XCTAssertFalse(msg3.isBudgetError)
    XCTAssertFalse(msg3.isFailedTurn)
  }

  func testSidebarRecentSessionsHelperTracksMRUAndFallsBackToActiveBriefs() {
    var raw = ""
    raw = SidebarRecentSessionsHelper.recordVisit("t1", into: raw, limit: 8)
    raw = SidebarRecentSessionsHelper.recordVisit("t2", into: raw, limit: 8)
    raw = SidebarRecentSessionsHelper.recordVisit("t1", into: raw, limit: 8)
    XCTAssertEqual(SidebarRecentSessionsHelper.parseKeys(raw), ["t1", "t2"])

    let briefs = [
      SupervisorSessionBrief(id: "t1", project: "openAGI", title: "Session 1", lastActivityISO: "2026-12-10T10:00:00Z"),
      SupervisorSessionBrief(id: "t2", project: "openAGI", title: "Session 2", lastActivityISO: "2026-12-10T11:00:00Z"),
      SupervisorSessionBrief(id: "t3", project: "SIWC", title: "Session 3", lastActivityISO: "2026-12-11T00:00:00Z")
    ]
    let resolved = SidebarRecentSessionsHelper.resolveRecents(
      mruKeys: SidebarRecentSessionsHelper.parseKeys(raw),
      briefs: briefs,
      limit: 6
    )
    XCTAssertEqual(resolved.map(\.id), ["t1", "t2", "t3"])

    let fallbackOnly = SidebarRecentSessionsHelper.resolveRecents(mruKeys: [], briefs: briefs, limit: 2)
    XCTAssertEqual(fallbackOnly.map(\.id), ["t3", "t2"])
  }
}
