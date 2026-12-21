import AppKit
import SwiftUI
import XCTest
@testable import OpenAGI

/// The owner's Merge / Admin Merge on a Needs You card (2026-12-03: five
/// Admin Merge clicks on one card with nothing to show for them). Every
/// outcome lands on the card: the hub's refusal (throttled until when, a
/// moved head), a closed card and what replaced it, a merge still running,
/// and a "merge" option is the card's Merge, never an answer.
private func stubReply(_ status: Int, _ body: String, _ request: URLRequest) -> (Data, URLResponse) {
  (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
}

@MainActor
final class FleetMergeClickTests: XCTestCase {
  private static let pr = "acme/webapp#42"

  private static func stateJSON(attempt: String? = nil) -> String {
    let attemptField = attempt.map { #","mergeAttempt":\#($0)"# } ?? ""
    return #"""
    {"enabled":true,
     "questions":[{"id":"fq_m","kind":"ready","title":"Staging QA: only a human approval left","options":["merge","open thread","dismiss"],"prRef":"acme/webapp#42"}],
     "cards":[{"id":"fq_m","questionId":"fq_m","kind":"merge_ready","prRef":"acme/webapp#42","adminMergeEligible":true,"mergeCandidate":true,
               "primaryAction":{"op":"merge","label":"Merge PR","value":"acme/webapp#42"}\#(attemptField)}]}
    """#
  }

  private func state(attempt: String? = nil) throws -> FleetState {
    try JSONDecoder().decode(FleetState.self, from: Data(Self.stateJSON(attempt: attempt).utf8))
  }

  private func consumer(send: @escaping (URLRequest) async throws -> (Data, URLResponse)) throws -> FleetConsumer {
    let name = "FleetMergeClickTests.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
    addTeardownBlock { UserDefaults().removePersistentDomain(forName: name) }
    return FleetConsumer(
      fetchDetail: { request in (Data(), HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!) },
      send: send,
      fetchState: { _ in throw URLError(.cannotConnectToHost) },
      itemDraftDefaults: defaults)
  }

  // Same synthetic stale card, with all reads and writes intercepted.
  func testRenderMergeInspector() throws {
    guard let dir = ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"], !dir.isEmpty else {
      throw XCTSkip("Set OPENAGI_UI_SNAPSHOT_DIR for inspector screenshots.")
    }
    let directory = URL(fileURLWithPath: dir, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    for (name, result) in [
      ("clean", #"{"ok":false,"status":"ordinary_ready","prRef":"acme/webapp#42","ordinary":{"prRef":"acme/webapp#42","baseRef":"main","headSha":"0123456789abcdef0123456789abcdef01234567"}}"#),
      ("review", #"{"ok":true,"status":"review_required","prRef":"acme/webapp#42","adminMergeEligible":true}"#)
    ] {
      let fleet = try consumer { request in
        let body = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["inspect"] as? Bool, true)
        return stubReply(200, #"{"result":\#(result)}"#, request)
      }
      fleet.apply(try state())
      let inspector = SupervisorThreadInspectorView(
        selection: .question("fq_m"), fleet: fleet, supervisor: .shared,
        activeLabelFilters: .constant([]), canStepBackward: false, canStepForward: false,
        onStep: { _ in }, onClose: {}, onOpenQuestionInChat: { _ in },
        onClaimTask: { _ in }, onPromoteSessionToTask: { _ in })
      try WorkspaceSnapshotRenderer.render(inspector, appearance: .aqua,
        size: NSSize(width: 450, height: 640), directory: directory, name: "mac-merge-\(name)")
    }
  }

  // MARK: Decoding and notes

  func testCardCarriesTheHubsMergeAttempt() throws {
    let s = try state(attempt: #"{"status":"halted","kind":"admin_merge_preview","detail":"Not merged: acme/webapp#42. GitHub's GraphQL rate limit for this account is used up until 15:08 UTC.","retryAt":"2026-12-03T15:08:20.000Z","clicks":5}"#)
    let attempt = try XCTUnwrap(s.cards.first?.mergeAttempt)
    XCTAssertEqual(attempt.status, "halted")
    XCTAssertEqual(attempt.clicks, 5)
    let note = try XCTUnwrap(FleetConsumer.mergeAttemptNote(attempt))
    XCTAssertTrue(note.isError)
    XCTAssertTrue(note.text.contains("until 15:08 UTC"))
    let pending = try XCTUnwrap(FleetConsumer.mergeAttemptNote(FleetMergeAttempt(status: "pending", kind: "merge", detail: "Merge of acme/webapp#42 is running.")))
    XCTAssertFalse(pending.isError)
    XCTAssertNil(FleetConsumer.mergeAttemptNote(nil))
  }

  func testMergeReplyNotesSayWhatHappened() {
    let closed = FleetConsumer.mergeActNote(statusCode: 404, data: Data(#"{"error":"This card was closed (answered \"approved\") at 15:20 UTC, so nothing ran. The open card for acme/webapp#42 is \"webapp #42 ready\".","code":"closed"}"#.utf8))
    XCTAssertTrue(closed.isError)
    XCTAssertTrue(closed.text.contains("The open card for acme/webapp#42"))
    let halted = FleetConsumer.mergeActNote(statusCode: 200, data: Data(#"{"result":{"ok":false,"kind":"merge","status":"halted","detail":"New commit landed after review."}}"#.utf8))
    XCTAssertEqual(halted, FleetNote(text: "New commit landed after review.", isError: true))
    let merged = FleetConsumer.mergeActNote(statusCode: 200, data: Data(#"{"result":{"ok":true,"kind":"merge","status":"merged","detail":"Merged acme/webapp#42 via squash."}}"#.utf8))
    XCTAssertEqual(merged, FleetNote(text: "Merged acme/webapp#42 via squash.", isError: false))
    XCTAssertTrue(FleetConsumer.mergeActNote(statusCode: 200, data: Data("{}".utf8)).isError, "no result is never shown as success")
  }

  func testAMergeOptionIsTheCardsMergeNeverAnAnswer() throws {
    let card = try XCTUnwrap(try state().cards.first)
    XCTAssertEqual(SupervisorThreadInspectorView.mergeOp(option: "merge", card: card), "merge")
    XCTAssertNil(SupervisorThreadInspectorView.mergeOp(option: "later", card: card))
    let plain = FleetCardBrief(id: "fq_a", prRef: Self.pr, primaryAction: FleetCardAction(op: "answer", label: "Yes", value: "yes"))
    XCTAssertNil(SupervisorThreadInspectorView.mergeOp(option: "merge", card: plain), "only a merge card's Merge")
  }

  // MARK: Requests

  func testInspectionIsReadOnlyAndCleanMergePinsTheDisplayedHead() async throws {
    let sha = String(repeating: "a", count: 40)
    var requests: [URLRequest] = []
    let fleet = try consumer { request in
      requests.append(request)
      if request.url?.path.hasSuffix("/act") == true {
        return stubReply(200, #"{"result":{"ok":false,"status":"halted","detail":"Head changed."}}"#, request)
      }
      return stubReply(200, #"{"result":{"ok":false,"status":"ordinary_ready","prRef":"acme/webapp#42","ordinary":{"prRef":"acme/webapp#42","headSha":"\#(sha)","baseRef":"main"}}}"#, request)
    }
    fleet.apply(try state())
    let q = try XCTUnwrap(fleet.question("fq_m"))
    let inspection = await fleet.inspectMerge(q)
    let target = try XCTUnwrap(inspection?.ordinary)
    XCTAssertEqual(requests.count, 1)
    XCTAssertEqual(inspection?.matchesInspection(pr: Self.pr, head: "aaaaaaa"), true)
    XCTAssertEqual(inspection?.matchesInspection(pr: Self.pr, head: "bbbbbbb"), false)
    XCTAssertEqual(inspection?.matchesInspection(pr: "acme/webapp#43", head: sha), false)
    let first = try XCTUnwrap(requests.first?.httpBody)
    XCTAssertEqual(try JSONSerialization.jsonObject(with: first) as? [String: Bool], ["preview": true, "inspect": true])
    XCTAssertNil(fleet.notes[q.id])
    XCTAssertNil(inspection?.consent)
    await fleet.mergeCard(q, ordinary: target)
    let body = try XCTUnwrap(requests.last?.httpBody)
    let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
    XCTAssertEqual(sent["op"] as? String, "merge")
    let expected = try XCTUnwrap(sent["expected"] as? [String: Any])
    XCTAssertEqual(expected["ordinaryOnly"] as? Bool, true)
    XCTAssertEqual(expected["headSha"] as? String, sha)
    XCTAssertEqual(expected["baseRef"] as? String, "main")
    XCTAssertEqual(expected["prRef"] as? String, Self.pr)
  }

  func testCleanPreviewDoesNotLeaveAnErrorOrApproveTheMerge() async throws {
    var requests = 0
    let fleet = try consumer { request in
      requests += 1
      return stubReply(200, #"{"result":{"ok":false,"status":"ordinary_ready","prRef":"acme/webapp#42","ordinary":{"prRef":"acme/webapp#42","headSha":"0123456789abcdef0123456789abcdef01234567","baseRef":"main"}},"state":\#(Self.stateJSON())}"#, request)
    }
    fleet.apply(try state())
    let q = try XCTUnwrap(fleet.question("fq_m"))
    let result = await fleet.previewAdminMerge(q)
    XCTAssertNotNil(result?.ordinary)
    XCTAssertNil(result?.consent)
    XCTAssertNil(fleet.notes[q.id])
    XCTAssertEqual(requests, 1)
  }

  func testMergePostsTheCardsMergeAndShowsTheHubsRefusal() async throws {
    var requests: [URLRequest] = []
    let body = #"{"result":{"ok":false,"kind":"merge","status":"halted","reason":"github_rate_limited","detail":"Not merged: acme/webapp#42. GitHub's GraphQL rate limit for this account is used up until 15:08 UTC."},"state":\#(Self.stateJSON())}"#
    let consumer = try consumer(send: { request in
      requests.append(request)
      return stubReply(200, body, request)
    })
    consumer.apply(try state())
    let q = try XCTUnwrap(consumer.question("fq_m"))
    await consumer.mergeCard(q)
    XCTAssertEqual(requests.count, 1)
    XCTAssertEqual(requests.first?.url?.path, "/fleet/api/cards/fq_m/act")
    let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(requests.first?.httpBody)) as? [String: Any])
    XCTAssertEqual(sent["op"] as? String, "merge")
    XCTAssertNil(sent["answer"], "never sent as an answer")
    let note = try XCTUnwrap(consumer.notes[q.id])
    XCTAssertTrue(note.isError)
    XCTAssertTrue(note.text.contains("until 15:08 UTC"))
    XCTAssertFalse(consumer.inFlight.contains(q.id))
  }

  func testAMergeRunningFromAnyCardHoldsTheNextClick() async throws {
    var requests = 0
    let consumer = try consumer(send: { request in
      requests += 1
      return stubReply(200, "{}", request)
    })
    consumer.apply(try state(attempt: #"{"status":"pending","kind":"merge","detail":"Merge of acme/webapp#42 is running (started 15:30 UTC). Its result will show here."}"#))
    let q = try XCTUnwrap(consumer.question("fq_m"))
    await consumer.mergeCard(q)
    let preview = await consumer.previewAdminMerge(q)
    XCTAssertNil(preview)
    XCTAssertEqual(requests, 0, "no second merge is started")
    let note = try XCTUnwrap(consumer.notes[q.id])
    XCTAssertFalse(note.isError)
    XCTAssertTrue(note.text.contains("is running"))
  }

  func testAThrottledAdminMergePreviewIsShownOnTheCard() async throws {
    let body = #"{"result":{"ok":false,"kind":"admin_merge","status":"halted","reason":"github_rate_limited","detail":"Not merged: acme/webapp#42. GitHub's GraphQL rate limit for this account is used up until 15:08 UTC. Nothing was sent to GitHub."},"state":\#(Self.stateJSON())}"#
    let consumer = try consumer(send: { stubReply(200, body, $0) })
    consumer.apply(try state())
    let q = try XCTUnwrap(consumer.question("fq_m"))
    let outcome = await consumer.previewAdminMerge(q)
    XCTAssertEqual(outcome?.ok, false)
    XCTAssertEqual(outcome?.reason, "github_rate_limited")
    XCTAssertEqual(consumer.notes[q.id]?.isError, true)
    XCTAssertTrue(consumer.notes[q.id]?.text.contains("until 15:08 UTC") == true)
  }

  func testAClosedCardsAdminMergeSaysWhatReplacedIt() async throws {
    let body = #"{"error":"This card was closed (answered \"approved\") at 15:20 UTC, so nothing ran. The open card for acme/webapp#42 is \"webapp #42 ready\".","code":"closed","state":\#(Self.stateJSON())}"#
    let consumer = try consumer(send: { stubReply(404, body, $0) })
    consumer.apply(try state())
    let q = try XCTUnwrap(consumer.question("fq_m"))
    let preview = await consumer.previewAdminMerge(q)
    XCTAssertNil(preview)
    let note = try XCTUnwrap(consumer.notes[q.id])
    XCTAssertTrue(note.isError)
    XCTAssertTrue(note.text.contains("The open card for acme/webapp#42"))
  }

  func testAnAdminMergeThatOutlastsTheWaitIsPendingNotAFailure() async throws {
    let consumer = try consumer(send: { _ in throw URLError(.timedOut) })
    consumer.apply(try state())
    let q = try XCTUnwrap(consumer.question("fq_m"))
    let consent = FleetAdminMergeConsent(token: "t", action: "admin_merge", repo: "acme/webapp", number: 42, headSha: String(repeating: "a", count: 40), baseRef: "main", expiresAt: nil)
    await consumer.confirmAdminMerge(q, consent: consent)
    XCTAssertTrue(consumer.stillSending.contains(q.id), "the buttons wait for its result")
    let note = try XCTUnwrap(consumer.notes[q.id])
    XCTAssertFalse(note.isError)
    XCTAssertTrue(note.text.contains("still running"))
  }

  /// Codex (#466): a Merge that timed out here and then halted on the hub
  /// (its question stays open) must not stay "still running" with the card's
  /// buttons disabled until the five-minute wait ends.
  func testATimedOutMergeShowsTheHubsHaltAndReenablesTheCard() async throws {
    let consumer = try consumer(send: { _ in throw URLError(.timedOut) })
    consumer.apply(try state())
    let q = try XCTUnwrap(consumer.question("fq_m"))
    await consumer.mergeCard(q)
    XCTAssertTrue(consumer.stillSending.contains(q.id))
    consumer.apply(try state(attempt: #"{"status":"halted","kind":"merge","detail":"acme/webapp#42 still needs the approving review its branch rules require."}"#))
    XCTAssertFalse(consumer.stillSending.contains(q.id), "the card's buttons work again")
    let note = try XCTUnwrap(consumer.notes[q.id])
    XCTAssertTrue(note.isError)
    XCTAssertTrue(note.text.contains("approving review"), "the hub's outcome replaces \"still running\"")
  }

  func testATimedOutMergeStillWaitsWhileTheHubIsRunningIt() async throws {
    let consumer = try consumer(send: { _ in throw URLError(.timedOut) })
    consumer.apply(try state())
    let q = try XCTUnwrap(consumer.question("fq_m"))
    await consumer.mergeCard(q)
    consumer.apply(try state(attempt: #"{"status":"pending","kind":"merge","detail":"Merge of acme/webapp#42 is running."}"#))
    XCTAssertTrue(consumer.stillSending.contains(q.id), "still running on the hub: keep waiting")
  }

  // MARK: Outreach

  func testAnOutreachRefusalCarriesTheMainsReason() {
    XCTAssertEqual(OutreachConsumer.reason(from: Data(#"{"error":"Not merged: acme/webapp#42. Throttled until 15:08 UTC."}"#.utf8)), "Not merged: acme/webapp#42. Throttled until 15:08 UTC.")
    XCTAssertNil(OutreachConsumer.reason(from: Data("not json".utf8)))
  }
}
