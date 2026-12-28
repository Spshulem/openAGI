import AppKit
import XCTest
@testable import OpenAGI

@MainActor
final class WorkspaceScrollActivityTests: XCTestCase {
  private func waitUntil(timeoutSeconds: TimeInterval = 1.5, _ condition: () -> Bool) async throws -> Bool {
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while !condition() {
      if Date() >= deadline { return false }
      try await Task.sleep(nanoseconds: 15_000_000)
    }
    return true
  }

  func testTracksNestedLiveScrollGesturesAndSettlesAfterEnd() async throws {
    let center = NotificationCenter()
    let activity = WorkspaceScrollActivity(notificationCenter: center, settleNanoseconds: 60_000_000)
    let scrollA = NSScrollView()
    let scrollB = NSScrollView()

    XCTAssertFalse(activity.isLiveScrolling)

    center.post(name: NSScrollView.willStartLiveScrollNotification, object: scrollA)
    XCTAssertTrue(activity.isLiveScrolling)

    center.post(name: NSScrollView.willStartLiveScrollNotification, object: scrollB)
    center.post(name: NSScrollView.didEndLiveScrollNotification, object: scrollA)
    try await Task.sleep(nanoseconds: 90_000_000)
    XCTAssertTrue(activity.isLiveScrolling, "must remain live while another scroll view is active")

    center.post(name: NSScrollView.didEndLiveScrollNotification, object: scrollB)
    XCTAssertTrue(activity.isLiveScrolling, "must wait for settle window after last scroll ends")

    let settled = try await waitUntil { !activity.isLiveScrolling }
    XCTAssertTrue(settled, "expected live scrolling to settle after last scroll ended")
  }

  func testRestartingScrollCancelsPendingSettle() async throws {
    let center = NotificationCenter()
    let activity = WorkspaceScrollActivity(notificationCenter: center, settleNanoseconds: 80_000_000)
    let scroll = NSScrollView()

    center.post(name: NSScrollView.willStartLiveScrollNotification, object: scroll)
    center.post(name: NSScrollView.didEndLiveScrollNotification, object: scroll)
    try await Task.sleep(nanoseconds: 30_000_000)
    center.post(name: NSScrollView.willStartLiveScrollNotification, object: scroll)
    try await Task.sleep(nanoseconds: 90_000_000)
    XCTAssertTrue(activity.isLiveScrolling, "pending settle must be cancelled on new scroll")

    center.post(name: NSScrollView.didEndLiveScrollNotification, object: scroll)
    let settled = try await waitUntil { !activity.isLiveScrolling }
    XCTAssertTrue(settled, "expected live scrolling to settle after restart ended")
  }

  func testDeferHoverRunsOnlyLatestRestingTargetOnSettleAndSupportsCancel() async throws {
    let center = NotificationCenter()
    let activity = WorkspaceScrollActivity(notificationCenter: center, settleNanoseconds: 50_000_000)
    let scroll = NSScrollView()
    var fired: [String] = []

    center.post(name: NSScrollView.willStartLiveScrollNotification, object: scroll)
    activity.deferHover(id: "row-1") { fired.append("row-1") }
    activity.deferHover(id: "row-2") { fired.append("row-2") }
    activity.cancelDeferredHover(id: "row-1") // must not cancel row-2
    XCTAssertTrue(fired.isEmpty)

    center.post(name: NSScrollView.didEndLiveScrollNotification, object: scroll)
    let hoverFired = try await waitUntil { fired == ["row-2"] }
    XCTAssertTrue(hoverFired, "expected only latest deferred hover target to fire, got \(fired)")

    // Cancelling the active resting target clears it completely.
    fired.removeAll()
    center.post(name: NSScrollView.willStartLiveScrollNotification, object: scroll)
    activity.deferHover(id: "row-3") { fired.append("row-3") }
    activity.cancelDeferredHover(id: "row-3")
    center.post(name: NSScrollView.didEndLiveScrollNotification, object: scroll)
    try await Task.sleep(nanoseconds: 90_000_000)
    XCTAssertTrue(fired.isEmpty)
  }
}
