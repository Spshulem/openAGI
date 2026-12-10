import AppKit
import Foundation
import XCTest
@testable import OpenAGI

/// Command-K end to end without a window: the palette model fed by a stub
/// hub, the keys driven through its state machine, and the route each
/// result takes (the workspace's own project channel and Thread Inspector).
/// Synthetic data only.
@MainActor
final class FleetSearchPaletteTests: XCTestCase {
  private let projects = [FleetSearchProjectCandidate(name: "harbor", waiting: 1, running: 1, total: 4)]
  private let threads = [
    FleetSearchThreadCandidate(key: "paseo:studio.agent-live", title: "Harbor staging cluster move", project: "harbor",
                               host: "studio-mini", state: "running", lastActivityAt: "2026-12-01T10:00:00Z", inScan: true)
  ]
  private let liveHit = FleetSearchHit(key: "paseo:studio.agent-live", kind: "paseo", title: "Harbor staging cluster move",
                                       host: "studio-mini", live: true, state: "running",
                                       snippet: "Moved the harbor staging cluster to us-east-2.")
  private let sleepingHit = FleetSearchHit(key: "codex:harbor-sleepy", kind: "codex", title: "Harbor DNS cutover notes",
                                           workspace: "harbor", host: "old-laptop", live: false, state: "idle",
                                           snippet: "Paused before the harbor DNS cutover.")

  override func tearDown() async throws {
    // Leave the shared consumer as other tests expect it: no supervisor.
    FleetConsumer.shared.apply(try JSONDecoder().decode(FleetState.self, from: Data("{}".utf8)))
  }

  private func model(hits: [FleetSearchHit], calls: @escaping (String) -> Void = { _ in }) -> FleetSearchPaletteModel {
    FleetSearchPaletteModel(searcher: { query in
      calls(query)
      return .hits(hits, partial: false)
    }, debounceNanoseconds: 0)
  }

  /// Lets the palette's debounced search land.
  private func settle(_ model: FleetSearchPaletteModel) async {
    for _ in 0..<50 where model.searching {
      try? await Task.sleep(nanoseconds: 10_000_000)
    }
  }

  func testTypingFiltersLocallyThenMergesTheHubsSleepingThread() async {
    var asked: [String] = []
    let palette = model(hits: [liveHit, sleepingHit]) { asked.append($0) }
    palette.setCandidates(projects: projects, threads: threads, projectOf: { $0.project ?? $0.workspace })
    XCTAssertEqual(palette.handle(.commandK(fieldFocused: false)), .open)
    palette.query = "harbor"
    // Local matches show before the hub answers.
    XCTAssertEqual(palette.results.map(\.destination), [.project("harbor"), .thread(key: "paseo:studio.agent-live")])
    await settle(palette)
    XCTAssertEqual(asked, ["harbor"])
    XCTAssertEqual(palette.results.map(\.destination), [
      .project("harbor"),
      .thread(key: "paseo:studio.agent-live"),
      .thread(key: "codex:harbor-sleepy")
    ])
    XCTAssertEqual(palette.results.last?.activity, .sleeping)
    XCTAssertEqual(palette.selectedID, "project:harbor", "the late hit doesn't move the selection")
  }

  func testOneLetterStaysLocalAndAStaleAnswerIsDropped() async {
    var asked: [String] = []
    let palette = model(hits: [sleepingHit]) { asked.append($0) }
    palette.setCandidates(projects: projects, threads: threads, projectOf: { $0.workspace })
    palette.handle(.commandK(fieldFocused: false))
    palette.query = "h"
    await settle(palette)
    XCTAssertEqual(asked, [], "one letter never reaches the hub")
    palette.query = "ledger"
    palette.receive(.hits([sleepingHit], partial: false), for: "harbor")
    XCTAssertFalse(palette.results.contains { $0.threadKey == "codex:harbor-sleepy" }, "an answer to an older query is ignored")
    palette.receive(.unavailable("Chat search isn't available on this computer."), for: "ledger")
    XCTAssertEqual(palette.note, "Chat search isn't available on this computer.")
  }

  func testKeyboardOpensTheSelectedLiveAndSleepingThreadsDirectlyInAgentChat() async {
    var loadedPaths: [String] = []
    let firstLoaded = expectation(description: "first detail load triggered")
    let secondLoaded = expectation(description: "second detail load triggered")
    let consumer = FleetConsumer(fetchDetail: { request in
      if let path = request.url?.path {
        loadedPaths.append(path)
        if path.contains("agent-live") { firstLoaded.fulfill() }
        if path.contains("harbor-sleepy") { secondLoaded.fulfill() }
      }
      return (Data(), HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
    })
    let palette = model(hits: [liveHit, sleepingHit])
    let nav = SupervisorWorkspaceNavigation(search: palette)
    nav.selectedChannel = .needsYou
    palette.setCandidates(projects: projects, threads: threads, projectOf: { $0.workspace })

    // Live thread: ⌘K, type, ↓ once (past the project), Return -> opens full .agentChat directly.
    palette.handle(.commandK(fieldFocused: false))
    palette.query = "harbor"
    await settle(palette)
    XCTAssertEqual(palette.handle(.down), .nothing)
    guard case let .activate(liveID) = palette.handle(.enter), let live = palette.destination(for: liveID) else {
      return XCTFail("Return should open the selected row")
    }
    XCTAssertFalse(palette.isOpen)
    nav.open(live, fleet: consumer)
    XCTAssertEqual(nav.selectedChannel, .agentChat("paseo:studio.agent-live"), "a thread opens directly in the full agent chat canvas")
    XCTAssertNil(nav.requestedSessionKey)

    // Sleeping thread: ⌘K, type, ↓↓, Return -> opens full .agentChat directly and keeps the thread.
    palette.handle(.commandK(fieldFocused: false))
    XCTAssertEqual(palette.query, "", "the palette opens empty")
    palette.query = "harbor"
    await settle(palette)
    palette.handle(.down)
    palette.handle(.down)
    guard case let .activate(sleepingID) = palette.handle(.enter), let sleeping = palette.destination(for: sleepingID) else {
      return XCTFail("Return should open the selected row")
    }
    nav.open(sleeping, fleet: consumer)
    XCTAssertEqual(sleeping, .thread(key: "codex:harbor-sleepy"))
    XCTAssertEqual(nav.selectedChannel, .agentChat("codex:harbor-sleepy"))
    XCTAssertEqual(consumer.keptThreadKeys, ["paseo:studio.agent-live", "codex:harbor-sleepy"])
    await fulfillment(of: [firstLoaded, secondLoaded], timeout: 2)
    XCTAssertTrue(loadedPaths.contains { $0.contains("agent-live") })
    XCTAssertTrue(loadedPaths.contains { $0.contains("harbor-sleepy") })
  }

  func testProjectResultOpensItsSidebarChannelAndEscapeCloses() async {
    let palette = model(hits: [])
    let nav = SupervisorWorkspaceNavigation(search: palette)
    nav.selectedChannel = .needsYou
    palette.setCandidates(projects: projects, threads: threads, projectOf: { $0.workspace })
    palette.handle(.commandK(fieldFocused: false))
    palette.query = "harb"
    await settle(palette)
    guard case let .activate(id) = palette.handle(.enter), let destination = palette.destination(for: id) else {
      return XCTFail("Return should open the project")
    }
    nav.open(destination)
    XCTAssertEqual(nav.selectedChannel, .project("harbor"))
    XCTAssertNil(nav.requestedSessionKey)

    palette.handle(.commandK(fieldFocused: false))
    XCTAssertEqual(palette.handle(.commandK(fieldFocused: false)), .focusField, "⌘K again puts the cursor back")
    XCTAssertEqual(palette.handle(.escape), .close)
    XCTAssertFalse(palette.isOpen)
  }

  func testArrowReturnEscapeAndEmacsKeysMapToPaletteKeys() {
    XCTAssertEqual(FleetSearchKeyMonitor.key(keyCode: 125, modifiers: [], characters: nil), .down)
    XCTAssertEqual(FleetSearchKeyMonitor.key(keyCode: 126, modifiers: [.numericPad, .function], characters: nil), .up)
    XCTAssertEqual(FleetSearchKeyMonitor.key(keyCode: 36, modifiers: [], characters: "\r"), .enter)
    XCTAssertEqual(FleetSearchKeyMonitor.key(keyCode: 76, modifiers: [], characters: "\u{3}"), .enter)
    XCTAssertEqual(FleetSearchKeyMonitor.key(keyCode: 53, modifiers: [], characters: nil), .escape)
    XCTAssertEqual(FleetSearchKeyMonitor.key(keyCode: 45, modifiers: [.control], characters: "n"), .down)
    XCTAssertEqual(FleetSearchKeyMonitor.key(keyCode: 35, modifiers: [.control], characters: "p"), .up)
    XCTAssertNil(FleetSearchKeyMonitor.key(keyCode: 36, modifiers: [.command], characters: "\r"), "⌘Return is left alone")
    XCTAssertNil(FleetSearchKeyMonitor.key(keyCode: 0, modifiers: [], characters: "a"), "typing goes to the field")
  }

  // MARK: - FleetConsumer

  func testSearchCallsTheHubsSearchRouteAndReadsItsHits() async {
    var seen: URL?
    let consumer = FleetConsumer(fetchDetail: { request in
      seen = request.url
      let body = #"{"query":"c++ export","results":[{"key":"codex:x","kind":"codex","title":"Export","live":false,"state":"idle"}],"total":1}"#
      return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    })
    let outcome = await consumer.search(query: "  c++   export ", limit: 25)
    XCTAssertEqual(outcome, .hits([FleetSearchHit(key: "codex:x", kind: "codex", title: "Export", live: false, state: "idle")], partial: false))
    let parts = seen.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
    XCTAssertEqual(parts?.path, "/fleet/api/search")
    XCTAssertEqual(parts?.percentEncodedQuery, "q=c%2B%2B%20export&limit=25")
    XCTAssertEqual(parts?.queryItems?.first?.value, "c++ export")
  }

  func testSearchSaysWhyWhenTheHubCantSearch() async {
    let consumer = FleetConsumer(fetchDetail: { request in
      (Data(#"{"error":"Update OpenAGI on the fleet computer to search conversations."}"#.utf8),
       HTTPURLResponse(url: request.url!, statusCode: 503, httpVersion: nil, headerFields: nil)!)
    })
    let outcome = await consumer.search(query: "export")
    XCTAssertEqual(outcome, .unavailable("Update OpenAGI on the fleet computer to search conversations."))
    let short = await consumer.search(query: "e")
    XCTAssertEqual(short, .hits([], partial: false))
  }

  func testAKeptSleepingThreadKeepsItsTranscriptAcrossRefreshes() async throws {
    let consumer = FleetConsumer(fetchDetail: { request in
      let key = request.url!.path.hasSuffix("sleepy") ? "codex:harbor-sleepy" : "codex:other"
      let data = Data("{\"thread\":{\"key\":\"\(key)\",\"conversation\":{\"messages\":[{\"role\":\"assistant\",\"text\":\"Paused before the cutover.\"}]}}}".utf8)
      return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    })
    consumer.keepThread("codex:harbor-sleepy")
    await consumer.loadDetail("codex:harbor-sleepy")
    await consumer.loadDetail("codex:other")
    XCTAssertNotNil(consumer.details["codex:harbor-sleepy"])
    XCTAssertNotNil(consumer.details["codex:other"])
    // A scan that lists neither thread.
    consumer.apply(try JSONDecoder().decode(FleetState.self, from: Data(#"{"enabled":true,"snapshot":{"threads":[]}}"#.utf8)))
    XCTAssertNotNil(consumer.details["codex:harbor-sleepy"], "the thread opened from search keeps its transcript")
    XCTAssertNil(consumer.details["codex:other"], "other unlisted threads still drop theirs")
  }

  func testKeptThreadsAreBoundedNewestLast() {
    let consumer = FleetConsumer(fetchDetail: { request in
      (Data(), HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
    })
    for i in 0..<(FleetConsumer.keptThreadLimit + 3) { consumer.keepThread("codex:t\(i)") }
    consumer.keepThread("codex:t5")
    XCTAssertEqual(consumer.keptThreadKeys.count, FleetConsumer.keptThreadLimit)
    XCTAssertEqual(consumer.keptThreadKeys.last, "codex:t5")
    XCTAssertFalse(consumer.keptThreadKeys.contains("codex:t0"))
    consumer.keepThread("   ")
    XCTAssertEqual(consumer.keptThreadKeys.last, "codex:t5")
  }
}
