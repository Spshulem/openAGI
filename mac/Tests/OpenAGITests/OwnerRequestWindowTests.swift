import Foundation
import XCTest
@testable import OpenAGI

final class OwnerRequestWindowTests: XCTestCase {
  func testWindowFiltersByRecencyAndKeepsOpenNeedsYouCardsVisible() throws {
    let now = ISO8601DateFormatter().date(from: "2026-12-20T18:00:00Z")!

    func makeRequest(id: String, iso: String, stage: String = "moving_forward", questionId: String? = nil) throws -> FleetOwnerRequest {
      var obj: [String: Any] = [
        "id": id,
        "summary": "Req \(id)",
        "stage": stage,
        "status": stage == "done" ? "done" : stage,
        "createdAt": iso,
        "updatedAt": iso
      ]
      if let questionId { obj["questionId"] = questionId }
      let data = try JSONSerialization.data(withJSONObject: obj)
      return try JSONDecoder().decode(FleetOwnerRequest.self, from: data)
    }

    let todayDone = try makeRequest(id: "today_done", iso: "2026-12-20T12:00:00Z", stage: "done")
    let threeDaysDone = try makeRequest(id: "3d_done", iso: "2026-12-17T12:00:00Z", stage: "done")
    let oldDone = try makeRequest(id: "old_done", iso: "2026-12-01T12:00:00Z", stage: "done")
    let oldClosedWithoutProof = try makeRequest(id: "old_cwp", iso: "2026-12-01T12:00:00Z", stage: "closed_without_proof")
    let oldOpen = try makeRequest(id: "old_open", iso: "2026-12-01T12:00:00Z", stage: "moving_forward")
    let oldStalled = try makeRequest(id: "old_stalled", iso: "2026-12-01T12:00:00Z", stage: "stalled")
    let oldWaitingCard = try makeRequest(id: "old_q", iso: "2026-12-01T12:00:00Z", stage: "waiting_on_you", questionId: "fq_123")
    let futureUnknown = try makeRequest(id: "future", iso: "2026-12-01T12:00:00Z", stage: "some_future_stage")

    // Done-only window: open, stalled, and waiting rows stay visible regardless of age.
    XCTAssertTrue(OwnerRequestWindow.today.matches(todayDone, now: now))
    XCTAssertFalse(OwnerRequestWindow.today.matches(threeDaysDone, now: now))
    XCTAssertFalse(OwnerRequestWindow.today.matches(oldDone, now: now))
    XCTAssertFalse(OwnerRequestWindow.today.matches(oldClosedWithoutProof, now: now))
    XCTAssertTrue(OwnerRequestWindow.today.matches(oldOpen, now: now))
    XCTAssertTrue(OwnerRequestWindow.today.matches(oldStalled, now: now))
    XCTAssertTrue(OwnerRequestWindow.today.matches(oldWaitingCard, now: now))

    XCTAssertTrue(OwnerRequestWindow.week.matches(todayDone, now: now))
    XCTAssertTrue(OwnerRequestWindow.week.matches(threeDaysDone, now: now))
    XCTAssertFalse(OwnerRequestWindow.week.matches(oldDone, now: now))
    XCTAssertTrue(OwnerRequestWindow.week.matches(oldOpen, now: now))
    XCTAssertTrue(OwnerRequestWindow.week.matches(oldStalled, now: now))

    XCTAssertTrue(OwnerRequestWindow.all.matches(oldDone, now: now))
    XCTAssertEqual(futureUnknown.normalizedStage, "open")
    XCTAssertFalse(futureUnknown.isDone)
    XCTAssertTrue(OwnerRequestFilter.stalled.matches(oldStalled))
    XCTAssertTrue(OwnerRequestFilter.done.matches(oldClosedWithoutProof))
    XCTAssertFalse(OwnerRequestFilter.open.matches(oldClosedWithoutProof))
  }
}
