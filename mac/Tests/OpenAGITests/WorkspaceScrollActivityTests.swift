import AppKit
import XCTest
@testable import OpenAGI

@MainActor
final class WorkspaceScrollActivityTests: XCTestCase {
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

    try await Task.sleep(nanoseconds: 100_000_000)
    XCTAssertFalse(activity.isLiveScrolling)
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
    try await Task.sleep(nanoseconds: 120_000_000)
    XCTAssertFalse(activity.isLiveScrolling)
  }
}
