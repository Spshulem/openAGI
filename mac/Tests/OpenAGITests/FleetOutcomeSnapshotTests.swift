import AppKit
import SwiftUI
import XCTest
@testable import OpenAGI

@MainActor
final class FleetOutcomeSnapshotTests: XCTestCase {
  func testOutcomeInspectors() throws {
    guard let dir = ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"], !dir.isEmpty else {
      throw XCTSkip("Set OPENAGI_UI_SNAPSHOT_DIR to render the outcome cards.")
    }
    let directory = URL(fileURLWithPath: dir, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let root = (0..<4).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
    let data = try Data(contentsOf: root.appendingPathComponent("qa/supervisor-outcomes.json"))
    let state = try JSONDecoder().decode(FleetState.self, from: data)
    let offline: (URLRequest) async throws -> (Data, URLResponse) = { _ in throw URLError(.notConnectedToInternet) }
    let fleet = FleetConsumer(fetchDetail: offline, send: offline, fetchState: offline)
    fleet.apply(state)
    for (name, index) in [("device", 0), ("sweep", 1), ("result", 4)] {
      let q = try XCTUnwrap(state.questions.first { $0.threadKey == "paseo:srv.fixture\(index)" || (name == "sweep" && $0.title.hasPrefix("Sweep results")) })
      let inspector = SupervisorThreadInspectorView(
        selection: .question(q.id), fleet: fleet, supervisor: .shared,
        activeLabelFilters: .constant([]), canStepBackward: false, canStepForward: false,
        onStep: { _ in }, onClose: {}, onOpenQuestionInChat: { _ in },
        onClaimTask: { _ in }, onPromoteSessionToTask: { _ in })
      try WorkspaceSnapshotRenderer.render(inspector, appearance: .aqua,
        size: NSSize(width: 490, height: 780), directory: directory, name: "outcome-\(name)")
    }
  }
}
