import XCTest
@testable import OpenAGI

final class SessionActivityTests: XCTestCase {
    func testOldPayloadsDefaultBlockedToZero() throws {
        let activity = try JSONDecoder().decode(SupervisorActivityPlaintext.self,
            from: Data(#"{"counts":{"you":1,"working":2,"waiting":1}}"#.utf8))
        XCTAssertEqual(activity.counts.blocked, 0)
        XCTAssertFalse(activity.partial)
        XCTAssertEqual(activity.countsLine, "1 needs you · 2 working · 1 waiting")
    }

    // Spencer: the Live Activity should say how many things are in CI.
    func testSessionsWaitingOnCIAreNamedApartFromOtherWaitingSessions() throws {
        let activity = try JSONDecoder().decode(SupervisorActivityPlaintext.self,
            from: Data(#"{"counts":{"you":1,"working":2,"waiting":3,"blocked":0,"ci":2}}"#.utf8))
        XCTAssertEqual(activity.counts.ci, 2)
        XCTAssertEqual(activity.countsLine, "1 needs you · 2 working · 2 in CI · 1 waiting")
        let allCI = try JSONDecoder().decode(SupervisorActivityPlaintext.self,
            from: Data(#"{"counts":{"waiting":1,"ci":5}}"#.utf8))
        XCTAssertEqual(allCI.counts.ci, 1, "never more in CI than waiting")
        XCTAssertEqual(allCI.countsLine, "1 in CI")
    }

    func testBlockedCountsAndFreshnessUseScanInsteadOfDelivery() throws {
        let activity = try JSONDecoder().decode(SupervisorActivityPlaintext.self, from: Data(#"""
            {"at":"2026-10-28T12:00:00Z","observedAt":"2026-10-28T10:00:00Z",
             "partial":true,"counts":{"you":2,"working":3,"blocked":1}}
            """#.utf8))
        XCTAssertEqual(activity.countsLine, "2 needs you · 1 blocked · 3 working")
        XCTAssertTrue(activity.partial)
        XCTAssertTrue(activity.isOutdated(now: activity.atDate!))
        XCTAssertFalse(activity.isOutdated(now: activity.observedDate!.addingTimeInterval(29 * 60)))
        XCTAssertTrue(activity.isOutdated(now: activity.observedDate!.addingTimeInterval(30 * 60)))
        XCTAssertTrue(SupervisorActivityPlaintext().isOutdated())
        let unknownScan = try JSONDecoder().decode(SupervisorActivityPlaintext.self,
            from: Data(#"{"at":"2026-10-28T12:00:00Z","observedAt":null}"#.utf8))
        XCTAssertTrue(unknownScan.isOutdated(now: activity.atDate!))
    }

    func testExactSessionLinksRoundTripReservedCharacters() {
        let key = "codex:abc/a?b=c&d=space + 🔧"
        XCTAssertEqual(SupervisorLink.threadKey(in: SupervisorLink.url(threadKey: key)), key)
        XCTAssertNil(SupervisorLink.threadKey(in: SupervisorLink.url()))
        XCTAssertNil(SupervisorLink.threadKey(in: URL(string: "https://example.com/?thread=secret")!))
        XCTAssertNil(SupervisorLink.threadKey(in: URL(string: "openagi://pair?thread=wrong")!))
    }

    @MainActor
    func testShortcutHandoffDoesNotLoseSessionOnColdLaunch() {
        let router = PushRouter()
        router.openSupervisor(threadKey: SupervisorLink.threadKey(in: SupervisorLink.url(threadKey: "codex:exact")))
        XCTAssertTrue(router.wantsSupervisor)
        XCTAssertEqual(router.pendingThreadKey, "codex:exact", "the exact session waits for RootTabView to consume it")
        XCTAssertTrue(router.dismissesSheets)
        // RootTabView hands the key to Supervisor and Supervisor closes the sheet.
        router.wantsSupervisor = false
        router.pendingThreadKey = nil
        router.dismissesSheets = false
        router.openSupervisor()
        XCTAssertTrue(router.wantsSupervisor)
        XCTAssertNil(router.pendingThreadKey)
        XCTAssertTrue(router.dismissesSheets, "overview requests must also dismiss an existing session")
    }

    func testMeaningfulDetailFiltersPlaceholdersAndCleanHeadlineAvoidsDuplicates() {
        let row = SupervisorActivityPlaintext.Row(
            key: "paseo:srv.1",
            title: "Bob unified chat experience",
            group: "you",
            waitingOn: "your answer",
            step: "your answer",
            cardId: "syn-1",
            primaryLabel: "Dismiss",
            primaryOp: "dismiss",
            primaryValue: "dismiss",
            canQuickAct: true
        )
        XCTAssertNil(row.detailLine, "placeholder 'your answer' should not render in Live Activity")
        let activity = SupervisorActivityPlaintext(
            counts: .init(you: 38),
            rows: [row]
        )
        XCTAssertEqual(activity.displayHeadline, "Needs you")
    }
}
