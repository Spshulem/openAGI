import XCTest
@testable import SupervisorChannelsKit

final class InboxPresentationTests: XCTestCase {
    func testSingleHostOfflineStaysQuietInHeaderAndPopulatesPopover() {
        let source = InboxHealthSource(
            id: "paseo-host:srv_1",
            label: "BuildBot3",
            status: "offline",
            reason: "host-offline",
            line: "BuildBot3 offline: last good check 14:00 UTC."
        )
        let presentation = InboxHealthPresentation.evaluate(
            stoppedScanning: false,
            stoppedHeadline: nil,
            hubUnreachable: false,
            hubUnreachableLine: nil,
            degradedSources: [source]
        )
        XCTAssertNil(presentation.inboxHeaderWarning)
        XCTAssertNil(presentation.composerHeaderWarning)
        XCTAssertEqual(presentation.dotTone, .caution)
        XCTAssertEqual(presentation.popoverItems, [source])
    }

    func testStoppedScansAndUnreachableHubShowExplicitHeaderWarnings() {
        let stopped = InboxHealthPresentation.evaluate(
            stoppedScanning: true,
            stoppedHeadline: "List may be out of date · last checked 14:10 UTC",
            hubUnreachable: false,
            hubUnreachableLine: nil,
            degradedSources: []
        )
        XCTAssertEqual(stopped.dotTone, .alert)
        XCTAssertEqual(stopped.inboxHeaderWarning, "List may be out of date · last checked 14:10 UTC")
        XCTAssertNil(stopped.composerHeaderWarning)

        let offline = InboxHealthPresentation.evaluate(
            stoppedScanning: false,
            stoppedHeadline: nil,
            hubUnreachable: true,
            hubUnreachableLine: nil,
            degradedSources: []
        )
        XCTAssertEqual(offline.dotTone, .alert)
        XCTAssertNil(offline.inboxHeaderWarning)
        XCTAssertNotNil(offline.composerHeaderWarning)
    }

    func testAllHealthyProducesOkDotAndNoWarnings() {
        let ok = InboxHealthPresentation.evaluate(
            stoppedScanning: false,
            stoppedHeadline: nil,
            hubUnreachable: false,
            hubUnreachableLine: nil,
            degradedSources: []
        )
        XCTAssertEqual(ok.dotTone, .ok)
        XCTAssertNil(ok.inboxHeaderWarning)
        XCTAssertNil(ok.composerHeaderWarning)
        XCTAssertTrue(ok.popoverItems.isEmpty)
    }

    func testGroupedThreadsAndPartialDeliveryFormatting() {
        XCTAssertNil(InboxGroupedThreadsLabel.format(count: 1, titles: ["api"]))
        XCTAssertEqual(InboxGroupedThreadsLabel.format(count: 2, titles: ["api", "worker"]), "2 threads · api, worker")
        XCTAssertEqual(
            InboxGroupedThreadsLabel.format(count: 4, titles: ["api", "worker", "web", "mobile"]),
            "4 threads · api, worker, web +1"
        )
        XCTAssertNil(InboxPartialDeliveryCopy.format(deliveredCount: 2, failedTitles: []))
        XCTAssertEqual(
            InboxPartialDeliveryCopy.format(deliveredCount: 1, failedTitles: ["worker"]),
            "Delivered to 1 thread; failed on: worker."
        )
    }
}
