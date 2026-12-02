import XCTest
@testable import SupervisorChannelsKit

/// Spencer (2026-12-02): a queued follow-up ran with nothing near the
/// conversation saying whether the turn was working, waiting, stalled or
/// disconnected. Live state at the time: main running `mac-c4a52bbc` (stage
/// tool, then model), `mac-a4fe168f` queued behind it.
final class SupervisorTurnStatusTests: XCTestCase {
  let t0 = Date(timeIntervalSince1970: 1_796_000_000)
  let reachable = HubLink.reachable(lastSync: Date(timeIntervalSince1970: 1_796_000_000))

  func turn(_ id: String, _ stage: String, queuedAt: TimeInterval = 0, running: TimeInterval? = nil, updated: TimeInterval? = nil, tool: String? = nil) -> HubTurnProgress {
    HubTurnProgress(requestId: id, stage: stage, queuedAt: t0.addingTimeInterval(queuedAt),
                    runningSince: running.map { t0.addingTimeInterval($0) }, updatedAt: updated.map { t0.addingTimeInterval($0) }, tool: tool)
  }

  func testSendIsAcknowledgedAtOnceThenShowsWhereItWaits() {
    let sending = SupervisorTurnStatus.make(local: .submitting, hubTurns: [], link: reachable, now: t0)
    XCTAssertEqual(sending.kind, .sending)
    XCTAssertEqual(sending.headline, "Sending…")
    // Main took it but another turn runs first (queued follow-up).
    let hub = [turn("other", "model", running: 0, updated: 5), turn("mine", "queued", queuedAt: 10)]
    let waiting = SupervisorTurnStatus.make(local: .streaming(requestId: "mine", stage: "queued"), hubTurns: hub, link: reachable, now: t0.addingTimeInterval(12))
    XCTAssertEqual(waiting.requestId, "other", "what is running is what the line describes")
    XCTAssertEqual(waiting.kind, .working)
  }

  func testAQueuedFollowUpSaysWhatItWaitsBehind() {
    let running = turn("mac-c4a52bbc", "tool", queuedAt: 0, running: 716, updated: 740, tool: "fleet_send_message")
    let line = SupervisorTurnStatus.waitingBehind(running, runningText: "when i sent a message to bob it stays in the chat message field:", now: t0.addingTimeInterval(806))
    XCTAssertEqual(line, "Waits for “when i sent a message to bob it stays in the ch…” (using fleet send message · 1m 30s)")
    XCTAssertNil(SupervisorTurnStatus.waitingBehind(turn("x", "queued"), runningText: "x", now: t0))
  }

  func testElapsedCountsFromWhenTheTurnBeganRunningNotWhenItWasQueued() {
    // Queued at 02:11:57, ran from 02:23:53: 90 seconds in, not 13 minutes.
    let hub = [turn("mac-c4a52bbc", "model", queuedAt: 0, running: 716, updated: 800)]
    let status = SupervisorTurnStatus.make(local: .idle, hubTurns: hub, link: reachable, now: t0.addingTimeInterval(806))
    XCTAssertEqual(status.kind, .working)
    XCTAssertEqual(status.headline, "Thinking · 1m 30s")
  }

  func testASlowToolIsSlowNotStuck() {
    let hub = [turn("t", "tool", running: 0, updated: 10, tool: "mcp__paseo__list_agents")]
    let early = SupervisorTurnStatus.make(local: .idle, hubTurns: hub, link: reachable, now: t0.addingTimeInterval(40))
    XCTAssertEqual(early.kind, .working)
    XCTAssertEqual(early.headline, "Using paseo list agents · 40s")
    let slow = SupervisorTurnStatus.make(local: .idle, hubTurns: hub, link: reachable, now: t0.addingTimeInterval(130))
    XCTAssertEqual(slow.kind, .slow)
    XCTAssertEqual(slow.headline, "Using paseo list agents · 2m 00s so far")
    XCTAssertTrue(slow.showsSpinner)
  }

  func testNoProgressForFiveMinutesReadsAsStalledAndPointsAtSendNow() {
    let hub = [turn("t", "model", running: 0, updated: 0)]
    let stalled = SupervisorTurnStatus.make(local: .idle, hubTurns: hub, link: reachable, now: t0.addingTimeInterval(301))
    XCTAssertEqual(stalled.kind, .stalled)
    XCTAssertTrue(stalled.headline.hasPrefix("No progress for 5m 01s"))
    XCTAssertEqual(stalled.detail, "It may be stuck. Send now stops it and sends your next message.")
    XCTAssertFalse(stalled.showsSpinner)
  }

  /// Codex (#430): an older Supervisor reports only requestId, stage and
  /// startedAt (when the turn entered its queue). That is no progress time,
  /// so a turn queued long ago must read as working, never as stalled.
  func testWithoutAProgressTimeATurnIsWorkingNeverStalled() {
    let old = [HubTurnProgress(requestId: "t", stage: "tool", queuedAt: t0)]
    let later = t0.addingTimeInterval(3600)
    let status = SupervisorTurnStatus.make(local: .idle, hubTurns: old, link: reachable, now: later)
    XCTAssertEqual(status.kind, .working)
    XCTAssertFalse(status.headline.hasPrefix("No progress"))
    // With a real progress time, the same quiet hour is stalled.
    let current = [turn("t", "tool", running: 0, updated: 0)]
    XCTAssertEqual(SupervisorTurnStatus.make(local: .idle, hubTurns: current, link: reachable, now: later).kind, .stalled)
  }

  func testAStreamThatTimedOutKeepsFollowingTheTurnOnMain() {
    // The Mac's 180 s request timed out on a slow tool; main still runs it.
    let lost = LocalTurnPhase.streamLost(requestId: "mine", at: t0.addingTimeInterval(180))
    let hub = [turn("mine", "tool", running: 0, updated: 170, tool: "fleet_thread")]
    let following = SupervisorTurnStatus.make(local: lost, hubTurns: hub, link: reachable, now: t0.addingTimeInterval(200))
    XCTAssertEqual(following.kind, .working)
    XCTAssertEqual(following.detail, "Live updates dropped; following it on the Supervisor.")
    // Main no longer lists it: the reply is being stored; say so, don't vanish.
    let checking = SupervisorTurnStatus.make(local: lost, hubTurns: [], link: reachable, now: t0.addingTimeInterval(200))
    XCTAssertEqual(checking.kind, .reconnecting)
    XCTAssertEqual(checking.headline, "Checking on the reply…")
  }

  func testLosingMainSaysReconnectingThenOffline() {
    let hub = [turn("t", "model", running: 0, updated: 0)]
    let blip = SupervisorTurnStatus.make(local: .idle, hubTurns: hub, link: .unreachable(since: t0.addingTimeInterval(10), lastSync: t0.addingTimeInterval(5)), now: t0.addingTimeInterval(20))
    XCTAssertEqual(blip.kind, .reconnecting)
    XCTAssertEqual(blip.detail, "A reply may still be running there. Last update 15s ago.")
    let down = SupervisorTurnStatus.make(local: .idle, hubTurns: hub, link: .unreachable(since: t0, lastSync: nil), now: t0.addingTimeInterval(45))
    XCTAssertEqual(down.kind, .offline)
    XCTAssertEqual(down.headline, "Can't reach the Supervisor · retrying")
  }

  func testIdleWhenNothingRuns() {
    XCTAssertEqual(SupervisorTurnStatus.make(local: .idle, hubTurns: [], link: reachable, now: t0), .idle)
  }

  func testMainTimesParseWithAndWithoutFractions() {
    XCTAssertNotNil(HubTurnProgress.date("2026-12-02T02:11:57.280Z"))
    XCTAssertNotNil(HubTurnProgress.date("2026-12-02T02:11:57Z"))
    XCTAssertNil(HubTurnProgress.date("yesterday"))
  }
}
