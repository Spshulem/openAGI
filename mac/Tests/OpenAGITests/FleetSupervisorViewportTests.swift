import AppKit
import SwiftUI
import XCTest
@testable import OpenAGI

/// Serve synthetic history to the injected client. Reject the rest of the
/// workspace's refreshes so the test never needs a running daemon.
private final class ViewportHistory: URLProtocol {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var data = Data()

  static func setPage(start: Int, count: Int = 60, chips: Bool = false) throws {
    var messages: [[String: Any]] = []
    for i in start..<(start + count) {
      let answer = i % 2 == 1
      let points = (0..<(2 + (i * 7) % 24)).map {
        "- Point \($0) about session \(i), with enough words to wrap on a narrow pane."
      }
      var text = answer ? "Answer \(i)\n\n" + points.joined(separator: "\n") : "Question \(i)"
      if answer && i % 3 == 0 {
        text += "\n\n```swift\n" + (0..<(4 + i % 9)).map { "let value\($0) = compute(\($0), \(i))" }.joined(separator: "\n") + "\n```"
      }
      var row: [String: Any] = ["id": "pane-\(i)", "role": answer ? "assistant" : "user"]
      if chips && i == start + 1 {
        text += "\n" + (11...14).map { "Say 'yes \($0)' to review this." }.joined(separator: "\n")
        row["dispatchedAgents"] = (1...3).map { ["threadKey": "paseo:\($0)", "state": "running"] }
        row["decisionCards"] = [["id": "decision", "title": "Review the recording"]]
      }
      row["text"] = text
      messages.append(row)
    }
    let page = try JSONSerialization.data(withJSONObject: ["messages": messages])
    lock.withLock { data = page }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    let history = url.host == "history.test" && url.path == "/conversations/supervisor/messages"
    let response = HTTPURLResponse(url: url, statusCode: history ? 200 : 503, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: history ? Self.lock.withLock { Self.data } : Data())
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
final class FleetSupervisorViewportTests: XCTestCase {
  private final class TestWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
  }

  func testLatestVisibleAcrossHistoryChangesAndReflow() async throws {
    guard let dir = ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"], !dir.isEmpty else {
      throw XCTSkip("Set OPENAGI_UI_SNAPSHOT_DIR to exercise the workspace in a Mac window.")
    }
    URLProtocol.registerClass(ViewportHistory.self)
    defer { URLProtocol.unregisterClass(ViewportHistory.self) }
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    _ = NSApplication.shared
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ViewportHistory.self]
    let supervisor = SharedSupervisorClient(testSession: URLSession(configuration: config),
      baseURL: URL(string: "https://history.test")!, token: "test")
    try ViewportHistory.setPage(start: 0)
    let nav = SupervisorWorkspaceNavigation()
    let host = NSHostingController(rootView: SupervisorWorkspaceView(nav: nav, supervisor: supervisor))
    let window = TestWindow(contentViewController: host)
    window.styleMask = [.titled, .closable, .resizable, .fullSizeContentView]
    window.setContentSize(NSSize(width: 1350, height: 830))
    window.makeKeyAndOrderFront(nil)
    defer { window.orderOut(nil) }

    let initial = try await check(window, "initial", dir)
    XCTAssertLessThan(initial.width, 800, "The Requests rail should be open")
    XCTAssertEqual(supervisor.messages.count, 60)
    try await scrollUp(in: host.view)
    // A sliding history window must not pull someone out of earlier messages.
    try ViewportHistory.setPage(start: 2)
    await supervisor.refreshMessages()
    try await Task.sleep(for: .milliseconds(350))
    let reading = try XCTUnwrap(scrollView(host.view))
    XCTAssertLessThan(reading.contentView.bounds.minY, 1000)
    nav.openSupervisor()
    try await check(window, "reselect", dir)
    try await scrollUp(in: host.view)
    nav.selectedChannel = .sessions
    try await Task.sleep(for: .milliseconds(250))
    nav.selectedChannel = .general
    try await check(window, "return", dir)

    try await scrollUp(in: host.view)
    try ViewportHistory.setPage(start: 0, count: 0)
    await supervisor.refreshMessages()
    XCTAssertTrue(supervisor.messages.isEmpty)
    try await Task.sleep(for: .milliseconds(300))
    try ViewportHistory.setPage(start: 0, chips: true)
    await supervisor.refreshMessages()
    let pulse = SupervisorChatPulseCalculator.compute(messages: supervisor.messages, threads: [])
    XCTAssertEqual(pulse.pendingApprovals.count, 4)
    XCTAssertEqual(pulse.workingAgents.count, 3)
    let withChips = try await check(window, "refill", dir)
    XCTAssertLessThan(withChips.height, initial.height, "The pulse bar takes space above the composer")
    XCTAssertEqual(withChips.width, initial.width, "The decision stays in the Requests rail")

    window.setContentSize(NSSize(width: 1100, height: 680))
    let narrow = try await check(window, "narrow", dir)
    XCTAssertLessThan(narrow.width, withChips.width)
    window.setContentSize(NSSize(width: 1350, height: 830))
    try await check(window, "wide", dir)
    try ViewportHistory.setPage(start: 6, chips: true)
    await supervisor.refreshMessages()
    try await check(window, "slide", dir)
    try ViewportHistory.setPage(start: 500, chips: true)
    await supervisor.refreshMessages()
    try await check(window, "replace", dir)
  }

  private func scrollUp(in root: NSView) async throws {
    let scroll = try XCTUnwrap(scrollView(root))
    scroll.contentView.scroll(to: .zero)
    scroll.reflectScrolledClipView(scroll.contentView)
    try await Task.sleep(for: .milliseconds(250))
    XCTAssertEqual(scroll.contentView.bounds.minY, 0, accuracy: 1,
                   "The transcript must stay scrolled up before the next action")
  }

  private func scrollView(_ root: NSView) -> NSScrollView? {
    // The sidebar and Requests rail are at most 244 and 372 points wide.
    if let scroll = root as? NSScrollView, scroll.bounds.width > 400, scroll.bounds.height > 300 {
      return scroll
    }
    for view in root.subviews {
      if let found = scrollView(view) { return found }
    }
    return nil
  }

  @discardableResult
  private func check(_ window: NSWindow, _ step: String, _ dir: String) async throws -> CGSize {
    let root = try XCTUnwrap(window.contentView)
    // History, chips and the initial scroll can commit on separate frames.
    // Observe the end over multiple display passes without moving the scroll
    // view ourselves. On timeout the assertions below report the actual gap.
    let clock = ContinuousClock()
    let deadline = clock.now.advanced(by: .seconds(6))
    var lastVisible: NSRect?
    var stablePasses = 0
    repeat {
      try await Task.sleep(for: .milliseconds(100))
      window.displayIfNeeded()
      guard let scroll = scrollView(root), let document = scroll.documentView else {
        lastVisible = nil
        stablePasses = 0
        continue
      }
      let visible = scroll.contentView.bounds
      let gap = document.isFlipped ? document.frame.height - visible.maxY : visible.minY
      if document.frame.height > visible.height * 2, abs(gap) < 3, lastVisible == visible {
        stablePasses += 1
        if stablePasses == 2 { break }
      } else {
        stablePasses = 0
      }
      lastVisible = visible
    } while clock.now < deadline
    let scroll = try XCTUnwrap(scrollView(root))
    let document = try XCTUnwrap(scroll.documentView)
    let visible = scroll.contentView.bounds
    let gap = document.isFlipped ? document.frame.height - visible.maxY : visible.minY

    // Capture only the transcript. Sample its interior so a scrollbar or
    // the Latest button cannot make an otherwise blank pane pass.
    let rect = scroll.convert(scroll.bounds, to: root)
    let image = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: rect))
    root.cacheDisplay(in: rect, to: image)
    var light = 0, dark = 0
    let w = image.pixelsWide, h = image.pixelsHigh
    for y in stride(from: h / 8, to: h - h / 8, by: 4) {
      for x in stride(from: w / 16, to: w - w / 16, by: 4) {
        let level = image.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB)?.greenComponent ?? 0
        if level > 0.6 { light += 1 }
        if level < 0.4 { dark += 1 }
      }
    }
    print("Supervisor \(step): viewport \(visible), document \(document.frame.height), gap \(gap)")
    try image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir + "/pane-\(step).png"))
    XCTAssertLessThan(abs(gap), 3, "\(step): latest not in view")
    XCTAssertEqual(stablePasses, 2, "\(step): transcript did not settle at the end")
    XCTAssertGreaterThan(min(light, dark), 30, "\(step): empty viewport")
    return visible.size
  }
}
