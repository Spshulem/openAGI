import os
import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

// Spencer: a widget "just up to date" with how many agents are active, how
// many things need him and how many are in CI.
final class SupervisorGlanceBuilderTests: XCTestCase {
    private let at = Date(timeIntervalSince1970: 1_800_000_000)

    @MainActor
    func testTheGlanceCountsTheAppsDecisionsAndCarriesTheHubsActivityCounts() {
        let decision = SupervisorCard(id: "card-1", headline: "Retry declined payments", decisionHeadline: "Merge PR #482?")
        let state = FleetState(
            snapshot: FleetSnapshot(at: at, threads: [
                FleetThread(key: "a", state: "running", health: "green"),
                FleetThread(key: "b", state: "needs-human", health: "red"),
                FleetThread(key: "c", state: "waiting-ci", health: "green")
            ]),
            cards: [decision],
            activeSummary: SupervisorActiveSummary(running: 4, waitingCi: 1, needsYou: 2, total: 8))
        let glance = SupervisorGlanceBuilder.glance(from: state, decisions: [decision], now: at.addingTimeInterval(60))
        XCTAssertEqual(glance.needsYou, 1, "the app's Needs You list, not the hub's raw summary")
        XCTAssertEqual(glance.running, 4)
        XCTAssertEqual(glance.waitingCi, 1)
        XCTAssertEqual(glance.blocked, 1, "red threads are blocked")
        XCTAssertEqual(glance.total, 8)
        XCTAssertEqual(glance.topDecision, "Merge PR #482?")
        XCTAssertEqual(glance.observedAt, at, "observed when the hub scanned, not when the app looked")
    }

    @MainActor
    func testWithoutTheHubsSummaryTheGlanceCountsThreadsLikeTheToolbarPill() {
        let state = FleetState(snapshot: FleetSnapshot(at: at, threads: [
            FleetThread(key: "a", state: "running"), FleetThread(key: "b", state: "local-verify"),
            FleetThread(key: "c", state: "waiting-ci"), FleetThread(key: "d", state: "done")
        ]))
        let glance = SupervisorGlanceBuilder.glance(from: state, decisions: [])
        XCTAssertEqual([glance.running, glance.waitingCi, glance.total, glance.needsYou], [2, 1, 3, 0])
        XCTAssertEqual(SupervisorFormat.activePill(state), "2 running · 1 CI")
    }

    @MainActor
    func testTheGlanceUsesTheSameDecisionsAsTheInAppBadge() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let model = AppModel(
            credentials: Credentials(server: URL(string: "https://daemon.example.com")!,
                                     nodeID: "mobile:glance-test", token: "synthetic-test-token"),
            store: SnapshotStore(directory: directory), queue: OutboundQueue(directory: directory),
            chatDirectory: directory)
        // The hub's summary says 3, the questions repeat the cards and one was
        // just answered: the app shows 1, so the widget must too.
        let state = try ProtocolDecoder.json.decode(FleetState.self, from: Data(#"""
        {
          "enabled": true,
          "running": false,
          "cards": [
            { "id": "card_1", "questionId": "q_1", "headline": "Deploy TestFlight build?", "needsYou": true },
            { "id": "card_2", "questionId": "q_2", "headline": "Merge PR #702?", "needsYou": true }
          ],
          "questions": [
            { "id": "q_1", "title": "Deploy TestFlight build?", "needsYou": true },
            { "id": "q_2", "title": "Merge PR #702?", "needsYou": true }
          ],
          "activeSummary": { "running": 0, "waitingCi": 0, "needsYou": 3, "total": 2 }
        }
        """#.utf8))
        _ = model.acceptFleetState(state)
        _ = model.markCardActedOptimistically(cardID: "card_1", questionID: "q_1")
        let decisions = model.actionableFleetCards(from: try XCTUnwrap(model.latestFleetState))
        let glance = SupervisorGlanceBuilder.glance(from: try XCTUnwrap(model.latestFleetState), decisions: decisions)
        XCTAssertEqual(glance.needsYou, model.fleetNeedsYouCount)
        XCTAssertEqual(glance.needsYou, 1)
        XCTAssertEqual(glance.topDecision, "Merge PR #702?")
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

    func testOutOfOrderConcurrentSavesKeepNewestPublicationOnDisk() async throws {
        let url = FileManager.default.temporaryDirectory.appending(path: "glance-race-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: url) }

        let total = 25
        let baseSeq = SupervisorGlanceFile.nextSequence()
        let newestSeq = baseSeq + UInt64(total)
        let newest = SupervisorGlance(needsYou: total, running: total, observedAt: at.addingTimeInterval(Double(total)))
        // Commit the newest publication first.
        XCTAssertTrue(SupervisorGlanceFile.save(newest, to: url, now: at.addingTimeInterval(Double(total)), sequence: newestSeq))

        // Race older superseded snapshots concurrently; none may overwrite disk.
        let baseAt = at
        let overwritten = OSAllocatedUnfairLock(initialState: 0)
        await withTaskGroup(of: Void.self) { group in
            for idx in 1..<total {
                let staleSeq = baseSeq + UInt64(idx)
                let stale = SupervisorGlance(needsYou: idx, running: idx, observedAt: baseAt.addingTimeInterval(Double(idx)))
                group.addTask {
                    if SupervisorGlanceFile.save(stale, to: url, now: baseAt.addingTimeInterval(Double(idx)), sequence: staleSeq) {
                        overwritten.withLock { $0 += 1 }
                    }
                }
            }
        }
        XCTAssertEqual(overwritten.withLock { $0 }, 0)
        XCTAssertEqual(SupervisorGlanceFile.load(from: url)?.needsYou, total)
        XCTAssertEqual(SupervisorGlanceFile.load(from: url)?.running, total)
    }

    @MainActor
    func testRapidPublishCallsSerializeInPublicationOrder() async throws {
        let url = FileManager.default.temporaryDirectory.appending(path: "glance-publish-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: url) }

        let count = 10
        let allSaved = expectation(description: "all queued glance publications finish")
        allSaved.expectedFulfillmentCount = count
        let allReloaded = expectation(description: "all queued glance reloads finish")
        allReloaded.expectedFulfillmentCount = count
        let seenSequences = OSAllocatedUnfairLock(initialState: [UInt64]())
        let reloadCount = OSAllocatedUnfairLock(initialState: 0)

        for i in 1...count {
            let state = FleetState(snapshot: FleetSnapshot(at: at.addingTimeInterval(Double(i)), threads: [
                FleetThread(key: "t-\(i)", state: "running")
            ]))
            let decisions = (0..<i).map { SupervisorCard(id: "c-\(i)-\($0)", headline: "Decision \($0)") }
            SupervisorGlanceBuilder.publish(
                state,
                decisions: decisions,
                to: url,
                now: at.addingTimeInterval(Double(i)),
                save: { glance, target, now, seq in
                    // Slow down earlier writes to prove newer writes wait in order.
                    if i == 1 { Thread.sleep(forTimeInterval: 0.05) }
                    let saved = SupervisorGlanceFile.save(glance, to: target, now: now, sequence: seq)
                    seenSequences.withLock { $0.append(seq) }
                    allSaved.fulfill()
                    return saved
                },
                onReload: {
                    reloadCount.withLock { $0 += 1 }
                    allReloaded.fulfill()
                }
            )
        }

        let waiter = await XCTWaiter.fulfillment(of: [allSaved, allReloaded], timeout: 5)
        XCTAssertEqual(waiter, .completed)
        let seqs = seenSequences.withLock { $0 }
        XCTAssertEqual(seqs, seqs.sorted(), "publications must commit in strict monotonic order")
        XCTAssertEqual(SupervisorGlanceFile.load(from: url)?.needsYou, count)
        XCTAssertEqual(reloadCount.withLock { $0 }, count)
    }
}
