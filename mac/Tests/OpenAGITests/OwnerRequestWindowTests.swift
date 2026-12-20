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

    let todayReq = try makeRequest(id: "today", iso: "2026-12-20T12:00:00Z")
    let threeDaysReq = try makeRequest(id: "3d", iso: "2026-12-17T12:00:00Z")
    let oldReq = try makeRequest(id: "old", iso: "2026-12-01T12:00:00Z")
    let oldWaitingCard = try makeRequest(id: "old_q", iso: "2026-12-01T12:00:00Z", stage: "waiting_on_you", questionId: "fq_123")

    XCTAssertTrue(OwnerRequestWindow.today.matches(todayReq, now: now))
    XCTAssertFalse(OwnerRequestWindow.today.matches(threeDaysReq, now: now))
    XCTAssertFalse(OwnerRequestWindow.today.matches(oldReq, now: now))
    XCTAssertTrue(OwnerRequestWindow.today.matches(oldWaitingCard, now: now))

    XCTAssertTrue(OwnerRequestWindow.week.matches(todayReq, now: now))
    XCTAssertTrue(OwnerRequestWindow.week.matches(threeDaysReq, now: now))
    XCTAssertFalse(OwnerRequestWindow.week.matches(oldReq, now: now))
    XCTAssertTrue(OwnerRequestWindow.week.matches(oldWaitingCard, now: now))

    XCTAssertTrue(OwnerRequestWindow.all.matches(oldReq, now: now))
  }
}
