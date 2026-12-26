import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

final class PR2bInboxHealthAndGroupingTests: XCTestCase {
    func testSupervisorFreshnessHealthDecodesAndSuppressesOfflineHostWarning() throws {
        let json = """
        {
          "status": "degraded",
          "banner": {
            "tone": "warning",
            "headline": "BuildBot3 is offline. Other sources are live.",
            "lines": ["BuildBot3 offline: its chats show their last good check 10:15 AM."],
            "reasons": ["host_offline"]
          },
          "health": {
            "state": "degraded",
            "stoppedScanning": false,
            "stoppedHeadline": null,
            "degradedSources": [
              {
                "id": "paseo:host-1",
                "label": "BuildBot3",
                "status": "offline",
                "reason": "host_offline",
                "line": "BuildBot3 offline: its chats show their last good check 10:15 AM."
              }
            ]
          }
        }
        """.data(using: .utf8)!

        let freshness = try JSONDecoder().decode(SupervisorFreshness.self, from: json)
        let state = FleetState(freshness: freshness)
        XCTAssertNil(SupervisorFormat.warning(state))

        let presentation = QuietHealthEvaluator.presentation(fleetState: state)
        XCTAssertEqual(presentation.dotTone, .caution)
        XCTAssertNil(presentation.inboxHeaderWarning)
        XCTAssertEqual(presentation.popoverItems.first?.label, "BuildBot3")
    }

    func testSupervisorFreshnessStoppedScanningShowsHeaderWarning() throws {
        let json = """
        {
          "status": "stale",
          "health": {
            "state": "stopped",
            "stoppedScanning": true,
            "stoppedHeadline": "List may be out of date · last checked 2:10 PM",
            "degradedSources": []
          }
        }
        """.data(using: .utf8)!

        let freshness = try JSONDecoder().decode(SupervisorFreshness.self, from: json)
        let state = FleetState(freshness: freshness)
        XCTAssertEqual(SupervisorFormat.warning(state), "List may be out of date · last checked 2:10 PM")

        let presentation = QuietHealthEvaluator.presentation(fleetState: state)
        XCTAssertEqual(presentation.dotTone, .alert)
        XCTAssertEqual(presentation.inboxHeaderWarning, "List may be out of date · last checked 2:10 PM")
    }

    func testSupervisorCardDecodesGroupedFields() throws {
        let json = """
        {
          "id": "card_1",
          "questionId": "q_1",
          "headline": "Use staging API?",
          "groupedQuestionIds": ["q_1", "q_2"],
          "groupedThreadKeys": ["codex:t1", "codex:t2"],
          "groupedThreads": [
            { "questionId": "q_1", "threadKey": "codex:t1", "title": "sales-svc" },
            { "questionId": "q_2", "threadKey": "codex:t2", "title": "worker-svc" }
          ],
          "groupedCount": 2
        }
        """.data(using: .utf8)!

        let card = try JSONDecoder().decode(SupervisorCard.self, from: json)
        XCTAssertEqual(card.groupedCount, 2)
        XCTAssertEqual(card.groupedQuestionIds, ["q_1", "q_2"])
        XCTAssertEqual(card.groupedThreads.count, 2)
    }

    func testFleetCardActResultPartialFailureNoteIsAlertWithFailedThread() throws {
        let json = """
        {
          "ok": false,
          "kind": "answer",
          "status": "partial",
          "partialFailure": true,
          "groupedResults": [
            { "questionId": "q_1", "threadKey": "codex:t1", "title": "sales-svc", "ok": true },
            { "questionId": "q_2", "threadKey": "codex:t2", "title": "worker-svc", "ok": false }
          ],
          "failedTargets": [
            { "questionId": "q_2", "threadKey": "codex:t2", "title": "worker-svc", "ok": false, "detail": "host offline" }
          ],
          "detail": "Partial failure"
        }
        """.data(using: .utf8)!

        let result = try JSONDecoder().decode(FleetCardActResult.self, from: json)
        let note = SupervisorFormat.cardActNote(result)
        XCTAssertTrue(note.isAlert)
        XCTAssertEqual(note.text, "Delivered to 1 thread; failed on: worker-svc.")
    }

    func testDecisionCardItemDecodesQuestionIdAndResolvedStatus() throws {
        let json = """
        {
          "id": "dc_1",
          "title": "Pick release branch",
          "question_id": "q_42",
          "resolved_status": "answered"
        }
        """.data(using: .utf8)!

        let card = try JSONDecoder().decode(DecisionCardItem.self, from: json)
        XCTAssertEqual(card.questionId, "q_42")
        XCTAssertEqual(card.resolvedStatus, "answered")
    }
}
