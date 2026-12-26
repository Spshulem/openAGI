import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

final class FleetPR2bInboxHealthAndGroupingTests: XCTestCase {
  func testFleetStateDecodesHealthDegradedHostWithoutHeaderBanner() throws {
    let json = """
    {
      "mode": "observe",
      "enabled": true,
      "running": false,
      "questions": [],
      "snapshot": { "threads": [] },
      "freshness": {
        "status": "degraded",
        "banner": {
          "headline": "BuildBot3 is offline. Other sources are live.",
          "lines": ["BuildBot3 offline: its chats show their last good check 10:15 AM."]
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
    }
    """.data(using: .utf8)!

    let state = try JSONDecoder().decode(FleetState.self, from: json)
    let health = MacQuietHealthEvaluator.presentation(status: state.status)
    XCTAssertEqual(health.dotTone, .caution)
    XCTAssertNil(health.inboxHeaderWarning)
    XCTAssertNil(health.composerHeaderWarning)
    XCTAssertEqual(health.popoverItems.count, 1)
    XCTAssertEqual(health.popoverItems.first?.label, "BuildBot3")
    XCTAssertFalse(health.popoverItems.first?.line.contains("srv_") ?? true)
  }

  func testFleetStateDecodesStoppedScanningAlertAndHeaderWarning() throws {
    let json = """
    {
      "mode": "observe",
      "enabled": true,
      "running": false,
      "questions": [],
      "snapshot": { "threads": [] },
      "freshness": {
        "status": "stale",
        "health": {
          "state": "stopped",
          "stoppedScanning": true,
          "stoppedHeadline": "List may be out of date · last checked 2:10 PM",
          "degradedSources": []
        }
      }
    }
    """.data(using: .utf8)!

    let state = try JSONDecoder().decode(FleetState.self, from: json)
    let health = MacQuietHealthEvaluator.presentation(status: state.status)
    XCTAssertEqual(health.dotTone, .alert)
    XCTAssertEqual(health.inboxHeaderWarning, "List may be out of date · last checked 2:10 PM")
  }

  func testFleetStateDecodesHealthOk() throws {
    let json = """
    {
      "mode": "observe",
      "enabled": true,
      "running": false,
      "questions": [],
      "snapshot": { "threads": [] },
      "freshness": {
        "status": "live",
        "health": {
          "state": "ok",
          "stoppedScanning": false,
          "stoppedHeadline": null,
          "degradedSources": []
        }
      }
    }
    """.data(using: .utf8)!

    let state = try JSONDecoder().decode(FleetState.self, from: json)
    let health = MacQuietHealthEvaluator.presentation(status: state.status)
    XCTAssertEqual(health.dotTone, .ok)
    XCTAssertNil(health.inboxHeaderWarning)
    XCTAssertTrue(health.popoverItems.isEmpty)
  }

  func testFleetCardBriefDecodesGroupedThreads() throws {
    let json = """
    {
      "id": "card_1",
      "questionId": "q_1",
      "needsYou": true,
      "headline": "Use staging API key?",
      "groupedQuestionIds": ["q_1", "q_2"],
      "groupedThreadKeys": ["codex:t1", "codex:t2"],
      "groupedThreads": [
        { "questionId": "q_1", "threadKey": "codex:t1", "title": "sales-svc" },
        { "questionId": "q_2", "threadKey": "codex:t2", "title": "worker-svc" }
      ],
      "groupedCount": 2
    }
    """.data(using: .utf8)!

    let brief = try JSONDecoder().decode(FleetCardBrief.self, from: json)
    XCTAssertEqual(brief.groupedCount, 2)
    XCTAssertEqual(brief.groupedQuestionIds, ["q_1", "q_2"])
    XCTAssertEqual(brief.groupedThreadKeys, ["codex:t1", "codex:t2"])
    XCTAssertEqual(brief.groupedThreads.count, 2)
    let label = InboxGroupedThreadsLabel.format(
      count: brief.groupedCount,
      titles: brief.groupedThreads.compactMap(\.title)
    )
    XCTAssertEqual(label, "2 threads · sales-svc, worker-svc")
  }

  func testFleetCardActResultDecodesPartialFailureAndFormatsNote() throws {
    let json = """
    {
      "result": {
        "ok": false,
        "kind": "answer",
        "status": "partial",
        "partialFailure": true,
        "groupedResults": [
          { "questionId": "q_1", "threadKey": "codex:t1", "title": "sales-svc", "ok": true, "status": "sent" },
          { "questionId": "q_2", "threadKey": "codex:t2", "title": "worker-svc", "ok": false, "status": "failed", "detail": "host offline" }
        ],
        "failedTargets": [
          { "questionId": "q_2", "threadKey": "codex:t2", "title": "worker-svc", "ok": false, "status": "failed", "detail": "host offline" }
        ],
        "detail": "Delivered to 1 of 2 threads; failed on: worker-svc."
      }
    }
    """.data(using: .utf8)!

    let response = try JSONDecoder().decode(FleetCardActResponse.self, from: json)
    let result = try XCTUnwrap(response.result)
    XCTAssertTrue(result.partialFailure)
    XCTAssertEqual(result.failedTargets.map(\.title), ["worker-svc"])
    XCTAssertEqual(result.groupedResults.count, 2)
    XCTAssertEqual(result.formattedNote, "Delivered to 1 thread; failed on: worker-svc.")
  }

  func testSyncedDecisionCardDecodesCamelAndSnakeQuestionId() throws {
    let camel = """
    { "id": "dc_1", "title": "Confirm deploy", "questionId": "q_abc", "resolvedStatus": "answered" }
    """.data(using: .utf8)!
    let snake = """
    { "id": "dc_2", "title": "Confirm docs", "question_id": "q_xyz" }
    """.data(using: .utf8)!

    let c1 = try JSONDecoder().decode(SyncedDecisionCard.self, from: camel)
    XCTAssertEqual(c1.questionId, "q_abc")
    XCTAssertEqual(c1.resolvedStatus, "answered")

    let c2 = try JSONDecoder().decode(SyncedDecisionCard.self, from: snake)
    XCTAssertEqual(c2.questionId, "q_xyz")
    XCTAssertNil(c2.resolvedStatus)
  }
}
