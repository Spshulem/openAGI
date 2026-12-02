import AppKit
import SupervisorChannelsKit
import SwiftUI
import XCTest
@testable import OpenAGI

/// The Supervisor chat's per-turn status line in each state, rendered
/// offscreen for review ("after" evidence for the missing-progress fix).
/// Writes PNGs only when OPENAGI_UI_SNAPSHOT_DIR is set (CI uploads them).
/// Synthetic data only.
@MainActor
final class FleetTurnStatusSnapshotTests: XCTestCase {
  private var outputDirectory: URL?
  private let t0 = Date(timeIntervalSince1970: 1_796_000_000)

  override func setUp() async throws {
    guard let dir = ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"], !dir.isEmpty else {
      throw XCTSkip("Set OPENAGI_UI_SNAPSHOT_DIR to write turn-status review screenshots.")
    }
    let url = URL(fileURLWithPath: dir, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    outputDirectory = url
    _ = NSApplication.shared
  }

  private func turn(_ stage: String, running: TimeInterval = 0, updated: TimeInterval, tool: String? = nil) -> HubTurnProgress {
    HubTurnProgress(requestId: "mac-fixture", stage: stage, queuedAt: t0, runningSince: t0.addingTimeInterval(running),
                    updatedAt: t0.addingTimeInterval(updated), tool: tool)
  }

  private var states: [(String, SupervisorTurnStatus)] {
    let ok = HubLink.reachable(lastSync: t0)
    return [
      ("sending", .make(local: .submitting, hubTurns: [], link: ok, now: t0)),
      ("working", .make(local: .idle, hubTurns: [turn("model", updated: 20)], link: ok, now: t0.addingTimeInterval(42))),
      ("tool", .make(local: .idle, hubTurns: [turn("tool", updated: 30, tool: "fleet_send_message")], link: ok, now: t0.addingTimeInterval(45))),
      ("slow-tool", .make(local: .idle, hubTurns: [turn("tool", updated: 10, tool: "mcp__paseo__list_agents")], link: ok, now: t0.addingTimeInterval(140))),
      ("stalled", .make(local: .idle, hubTurns: [turn("model", updated: 0)], link: ok, now: t0.addingTimeInterval(330))),
      ("stream-timed-out", .make(local: .streamLost(requestId: "mac-fixture", at: t0.addingTimeInterval(180)), hubTurns: [turn("tool", updated: 170, tool: "fleet_thread")], link: ok, now: t0.addingTimeInterval(200))),
      ("reconnecting", .make(local: .idle, hubTurns: [turn("model", updated: 0)], link: .unreachable(since: t0.addingTimeInterval(10), lastSync: t0.addingTimeInterval(5)), now: t0.addingTimeInterval(20))),
      ("offline", .make(local: .idle, hubTurns: [], link: .unreachable(since: t0, lastSync: nil), now: t0.addingTimeInterval(60)))
    ]
  }

  func testRenderEachTurnStatus() throws {
    guard let dir = outputDirectory else { return }
    let waiting = SupervisorTurnStatus.waitingBehind(turn("tool", running: 0, updated: 30, tool: "fleet_send_message"),
                                                     runningText: "when i sent a message to bob it stays in the chat message field", now: t0.addingTimeInterval(90))
    let sheet = VStack(alignment: .leading, spacing: 14) {
      ForEach(Array(states.enumerated()), id: \.offset) { _, entry in
        VStack(alignment: .leading, spacing: 4) {
          Text(entry.0).font(.caption2.monospaced()).foregroundStyle(.secondary)
          SupervisorTurnStatusRow(status: entry.1)
        }
      }
      Divider()
      VStack(alignment: .leading, spacing: 4) {
        Text("Queued (1)").font(.caption2.weight(.semibold))
        if let waiting { Text(waiting).font(.caption) }
      }
    }
    .padding(16)
    .frame(width: 460, alignment: .leading)
    for (name, appearance) in [("dark", NSAppearance.Name.darkAqua), ("light", .aqua)] {
      try WorkspaceSnapshotRenderer.render(sheet, appearance: appearance, size: NSSize(width: 500, height: 640), directory: dir, name: "mac-turn-status-\(name)")
    }
  }
}
