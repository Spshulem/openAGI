import XCTest
@testable import SupervisorChannelsKit

final class ChatParityTests: XCTestCase {
    func testRecentsUseVisitOrderThenMigrationOrderAndSkipMissingAndDuplicateKeys() {
        let keys = ["opened", "missing", "older-visit", "older-visit", "imported", "extra"]
        let available = ["extra", "imported", "opened", "older-visit", "not-opened"]
        XCTAssertEqual(CodingSessionRecents.resolve(keys: keys, rows: available, key: { $0 }, limit: 3),
                       ["opened", "older-visit", "imported"])
    }

    func testAParallelTurnIsNeverThePrimaryInterruptTarget() {
        let parallel = HubQueueItem(requestId: "parallel", text: "Parallel", state: "running", lane: "parallel", revision: 1)
        let primary = HubQueueItem(requestId: "primary", text: "Primary", state: "running", lane: "primary", revision: 1)
        let running = HubQueueSnapshot(revision: 1, items: [parallel, primary])
        XCTAssertEqual(running.primaryRunning?.requestId, "primary")
        XCTAssertEqual(running.parallelRunning.map(\.requestId), ["parallel"])
        let afterPrimary = HubQueueSnapshot(revision: 2, items: [parallel])
        XCTAssertNil(afterPrimary.primaryRunning)
        XCTAssertEqual(afterPrimary.parallelRunning.map(\.requestId), ["parallel"])
    }
}
