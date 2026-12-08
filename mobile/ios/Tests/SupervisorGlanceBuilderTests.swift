import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

// Spencer: a widget "just up to date" with how many agents are active, how
// many things need him and how many are in CI.
final class SupervisorGlanceBuilderTests: XCTestCase {
    private let at = Date(timeIntervalSince1970: 1_800_000_000)

    @MainActor
    func testTheGlanceCarriesTheHubsCountsBlockedThreadsAndTheFirstDecision() {
        let state = FleetState(
            snapshot: FleetSnapshot(at: at, threads: [
                FleetThread(key: "a", state: "running", health: "green"),
                FleetThread(key: "b", state: "needs-human", health: "red"),
                FleetThread(key: "c", state: "waiting-ci", health: "green")
            ]),
            cards: [SupervisorCard(id: "card-1", headline: "Retry declined payments", decisionHeadline: "Merge PR #482?")],
            activeSummary: SupervisorActiveSummary(running: 4, waitingCi: 1, needsYou: 2, total: 8))
        let glance = SupervisorGlanceBuilder.glance(from: state, now: at.addingTimeInterval(60))
        XCTAssertEqual(glance.needsYou, 2)
        XCTAssertEqual(glance.running, 4)
        XCTAssertEqual(glance.waitingCi, 1)
        XCTAssertEqual(glance.blocked, 1, "red threads are blocked")
        XCTAssertEqual(glance.total, 8)
        XCTAssertEqual(glance.topDecision, "Merge PR #482?")
        XCTAssertEqual(glance.observedAt, at, "observed when the hub scanned, not when the app looked")
    }

    @MainActor
    func testWithoutTheHubsSummaryTheGlanceCountsThreadsByState() {
        let state = FleetState(snapshot: FleetSnapshot(at: at, threads: [
            FleetThread(key: "a", state: "running"), FleetThread(key: "b", state: "running"), FleetThread(key: "c", state: "waiting-ci")
        ]))
        let glance = SupervisorGlanceBuilder.glance(from: state)
        XCTAssertEqual([glance.running, glance.waitingCi, glance.total, glance.needsYou], [2, 1, 3, 0])
    }

    func testTheSharedFileIsRewrittenOnlyWhenTheCountsChange() throws {
        let url = FileManager.default.temporaryDirectory.appending(path: "glance-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: url) }
        let first = SupervisorGlance(needsYou: 2, running: 4, observedAt: at)
        XCTAssertTrue(SupervisorGlanceFile.save(first, to: url, now: at))
        var rescan = first; rescan.observedAt = at.addingTimeInterval(300)
        XCTAssertFalse(SupervisorGlanceFile.save(rescan, to: url, now: at.addingTimeInterval(300)), "same numbers: no widget reload")
        XCTAssertTrue(SupervisorGlanceFile.save(rescan, to: url, now: at.addingTimeInterval(40 * 60)), "refreshed before it reads as stale")
        var changed = rescan; changed.needsYou = 3
        XCTAssertTrue(SupervisorGlanceFile.save(changed, to: url, now: at.addingTimeInterval(41 * 60)))
        XCTAssertEqual(SupervisorGlanceFile.load(from: url)?.needsYou, 3)
    }
}
