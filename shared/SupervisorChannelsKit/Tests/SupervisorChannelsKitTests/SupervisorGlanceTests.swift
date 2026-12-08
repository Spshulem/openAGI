import XCTest
@testable import SupervisorChannelsKit

final class SupervisorGlanceTests: XCTestCase {
    private let at = Date(timeIntervalSince1970: 1_800_000_000)

    func testTheCountsLineNamesOnlyWhatIsHappeningAndSaysAllClearOtherwise() {
        XCTAssertEqual(SupervisorGlance(needsYou: 2, running: 4, waitingCi: 1, blocked: 1, total: 8, observedAt: at).countsLine,
                       "2 need you · 4 running · 1 in CI · 1 blocked")
        XCTAssertEqual(SupervisorGlance(needsYou: 1, observedAt: at).countsLine, "1 needs you")
        XCTAssertEqual(SupervisorGlance(running: 3, observedAt: at).countsLine, "3 running")
        XCTAssertEqual(SupervisorGlance(observedAt: at).countsLine, "All clear")
    }

    func testTheShortLineLeadsWithWhatNeedsTheOwner() {
        XCTAssertEqual(SupervisorGlance(needsYou: 3, running: 5, observedAt: at).shortLine, "3 need you")
        XCTAssertEqual(SupervisorGlance(running: 5, blocked: 2, observedAt: at).shortLine, "2 blocked")
        XCTAssertEqual(SupervisorGlance(running: 5, observedAt: at).shortLine, "5 running")
        XCTAssertFalse(SupervisorGlance(running: 5, observedAt: at).needsAttention)
        XCTAssertTrue(SupervisorGlance(needsYou: 1, observedAt: at).needsAttention)
    }

    func testAGlanceOlderThanAnHourIsStaleAndNegativeCountsAreClamped() {
        let glance = SupervisorGlance(needsYou: -2, running: 1, observedAt: at)
        XCTAssertEqual(glance.needsYou, 0)
        XCTAssertFalse(glance.isStale(now: at.addingTimeInterval(59 * 60)))
        XCTAssertTrue(glance.isStale(now: at.addingTimeInterval(61 * 60)))
    }

    func testOnlyAChangeInCountsOrDecisionCountsAsAChange() throws {
        let a = SupervisorGlance(needsYou: 2, running: 4, topDecision: "Merge PR #482?", observedAt: at)
        var b = a; b.observedAt = at.addingTimeInterval(120)
        XCTAssertTrue(a.sameCounts(as: b), "a newer scan with the same numbers is not a change")
        b.waitingCi = 1
        XCTAssertFalse(a.sameCounts(as: b))
        let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .iso8601
        XCTAssertEqual(try decoder.decode(SupervisorGlance.self, from: encoder.encode(a)), a)
    }
}

final class SupervisorWatchSnapshotGlanceTests: XCTestCase {
    func testTheWatchSnapshotCarriesTheGlanceAndAnOlderPhonesSnapshotStillDecodes() throws {
        var snapshot = SupervisorWatchSnapshot(hubReachable: true, cards: [])
        snapshot.glance = SupervisorGlance(needsYou: 2, running: 4, waitingCi: 1, observedAt: Date(timeIntervalSince1970: 1_800_000_000))
        let decoded = SupervisorWatchLink.decode(SupervisorWatchSnapshot.self, from: SupervisorWatchLink.encode(snapshot))
        XCTAssertEqual(decoded?.glance?.countsLine, "2 need you · 4 running · 1 in CI")

        var older = SupervisorWatchSnapshot(hubReachable: true, cards: [])
        older.glance = nil
        let decodedOlder = SupervisorWatchLink.decode(SupervisorWatchSnapshot.self, from: SupervisorWatchLink.encode(older))
        XCTAssertNotNil(decodedOlder)
        XCTAssertNil(decodedOlder?.glance, "no glance from an older iPhone: the complication says it has no counts")
    }
}
