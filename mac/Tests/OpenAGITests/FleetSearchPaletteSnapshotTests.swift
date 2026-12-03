import AppKit
import SwiftUI
import XCTest
@testable import OpenAGI

/// Command-K over the Needs You screen, rendered for review: the palette
/// with mixed results (a project, a live thread, a sleeping thread found by
/// the hub's content search), the selection moved by the arrow keys, and
/// the Thread Inspector that Return opens. Writes PNGs only when
/// OPENAGI_UI_SNAPSHOT_DIR is set (CI uploads them); otherwise skipped.
///
/// Synthetic data only: the Needs You fixture plus two made-up hub hits.
/// The hub search is a stub; the workspace's own refreshes go to the
/// default daemon port, where nothing listens on CI.
@MainActor
final class FleetSearchPaletteSnapshotTests: XCTestCase {
  private var outputDirectory: URL?

  /// A live chat the scan also lists (the fixture's harbor region thread)
  /// and a sleeping one only the hub's archive search knows.
  static let hubHits = [
    FleetSearchHit(key: "codex:ny-region", kind: "codex", title: "Which region should the staging cluster move to",
                   workspace: "harbor", live: true, state: "running",
                   snippet: "Comparing us-east-2 and eu-west-1 latency for the harbor staging cluster."),
    FleetSearchHit(key: "paseo:build-box.agent-7f2c", kind: "paseo", title: "Harbor DNS cutover runbook",
                   workspace: "harbor", host: "build-box", live: false, state: "idle",
                   snippet: "Paused before the harbor DNS cutover; waiting on the TTL drop.")
  ]

  override func setUp() async throws {
    guard let dir = ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"], !dir.isEmpty else {
      throw XCTSkip("Set OPENAGI_UI_SNAPSHOT_DIR to write Command-K review screenshots.")
    }
    let url = URL(fileURLWithPath: dir, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    outputDirectory = url
    _ = NSApplication.shared
    let state = try JSONDecoder().decode(FleetState.self, from: Data(NeedsYouFixture.stateJSON.utf8))
    FleetConsumer.shared.apply(state)
  }

  override func tearDown() async throws {
    // Leave the shared consumer as other tests expect it: no supervisor.
    FleetConsumer.shared.apply(try JSONDecoder().decode(FleetState.self, from: Data("{}".utf8)))
  }

  /// Needs You with the palette open on "harbor" and the hub's hits in.
  private func openPalette() async throws -> SupervisorWorkspaceNavigation {
    let palette = FleetSearchPaletteModel(searcher: { _ in .hits(Self.hubHits, partial: false) }, debounceNanoseconds: 0)
    let nav = SupervisorWorkspaceNavigation(search: palette)
    nav.selectedChannel = .needsYou
    XCTAssertEqual(palette.handle(.commandK(fieldFocused: false)), .open)
    palette.query = "harbor"
    for _ in 0..<50 where palette.searching {
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    return nav
  }

  func testRenderPaletteWithMixedResultsOverNeedsYou() async throws {
    for (name, appearance) in [("dark", NSAppearance.Name.darkAqua), ("light", .aqua)] {
      let nav = try await openPalette()
      try render(SupervisorWorkspaceView(nav: nav), appearance: appearance, file: "mac-cmdk-palette-\(name)")
      // The view loaded the workspace's own projects and threads on open.
      let results = nav.search.results
      XCTAssertEqual(results.first?.destination, .project("harbor"))
      XCTAssertTrue(results.contains { $0.threadKey == "codex:ny-region" && $0.activity == .running })
      XCTAssertTrue(results.contains { $0.threadKey == "paseo:build-box.agent-7f2c" && $0.activity == .sleeping })
      XCTAssertEqual(nav.search.selectedID, "project:harbor")
    }
  }

  func testRenderArrowSelectionThenReturnOpensTheSleepingThread() async throws {
    let nav = try await openPalette()
    let sleepingID = "thread:paseo:build-box.agent-7f2c"
    // The project row the workspace lists (the view reloads its own on open).
    nav.search.setCandidates(projects: [FleetSearchProjectCandidate(name: "harbor")], threads: [], projectOf: { $0.workspace })
    // Down until the sleeping thread is selected, as the arrow keys do.
    for _ in 0..<nav.search.results.count where nav.search.selectedID != sleepingID {
      nav.search.handle(.down)
    }
    XCTAssertEqual(nav.search.selectedID, sleepingID)
    try render(SupervisorWorkspaceView(nav: nav), appearance: .darkAqua, file: "mac-cmdk-palette-selection-dark")

    guard case let .activate(id) = nav.search.handle(.enter), let destination = nav.search.destination(for: id) else {
      return XCTFail("Return should open the selected thread")
    }
    nav.open(destination)
    XCTAssertEqual(nav.requestedSessionKey, "paseo:build-box.agent-7f2c")
    XCTAssertTrue(FleetConsumer.shared.keptThreadKeys.contains("paseo:build-box.agent-7f2c"))
    XCTAssertFalse(nav.search.isOpen)
  }

  func testRenderReturnOnALiveThreadOpensItsInspector() async throws {
    let nav = try await openPalette()
    nav.search.setCandidates(projects: [FleetSearchProjectCandidate(name: "harbor")], threads: [], projectOf: { $0.workspace })
    while nav.search.selectedID != "thread:codex:ny-region", nav.search.keys.selectedIndex.map({ $0 + 1 < nav.search.results.count }) ?? false {
      nav.search.handle(.down)
    }
    guard case let .activate(id) = nav.search.handle(.enter), let destination = nav.search.destination(for: id) else {
      return XCTFail("Return should open the selected thread")
    }
    XCTAssertEqual(destination, .thread(key: "codex:ny-region"))
    nav.open(destination)
    // The workspace takes the request and opens the inspector on it.
    try render(SupervisorWorkspaceView(nav: nav), appearance: .darkAqua, file: "mac-cmdk-thread-opened-dark")
    XCTAssertNil(nav.requestedSessionKey, "the workspace consumed the request")
    XCTAssertEqual(nav.selectedChannel, .needsYou)
  }

  private func render<V: View>(_ view: V, appearance: NSAppearance.Name, file: String) throws {
    guard let dir = outputDirectory else { return }
    try WorkspaceSnapshotRenderer.render(view, appearance: appearance, directory: dir, name: file)
  }
}
