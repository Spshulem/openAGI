import AppKit
import SwiftUI
import XCTest
@testable import OpenAGI

/// Serves the Supervisor conversation to SharedSupervisorClient.shared from a
/// synthetic hub: a long history, an empty one, a failing read, or a slow
/// one. Every other daemon request fails (503), so the workspace keeps the
/// fleet fixture the test applies.
final class SupervisorPaneHubProtocol: URLProtocol {
  enum Mode { case full, empty, fail, slow(TimeInterval) }
  private static let lock = NSLock()
  nonisolated(unsafe) private static var _mode: Mode = .full
  nonisolated(unsafe) private static var _history = Data()
  nonisolated(unsafe) private static var _historyReads = 0

  static var mode: Mode {
    get { lock.withLock { _mode } }
    set { lock.withLock { _mode = newValue } }
  }
  static var history: Data {
    get { lock.withLock { _history } }
    set { lock.withLock { _history = newValue } }
  }
  static var historyReads: Int { lock.withLock { _historyReads } }

  override class func canInit(with request: URLRequest) -> Bool {
    request.url?.host == "127.0.0.1"
  }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url else { return }
    guard url.path == "/conversations/supervisor/messages" else {
      deliver(status: 503, data: Data("{}".utf8))
      return
    }
    Self.lock.withLock { Self._historyReads += 1 }
    switch Self.mode {
    case .full:
      deliver(status: 200, data: Self.history)
    case .empty:
      deliver(status: 200, data: Data(#"{"messages":[]}"#.utf8))
    case .fail:
      deliver(status: 503, data: Data("{}".utf8))
    case let .slow(seconds):
      let data = Self.history
      DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { [weak self] in
        self?.deliver(status: 200, data: data)
      }
    }
  }

  private func deliver(status: Int, data: Data) {
    guard let url = request.url,
          let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                         headerFields: ["Content-Type": "application/json"]) else { return }
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

/// The Supervisor conversation pane must never be blank when there is a
/// conversation to show. This drives the real workspace window: a long
/// history, a typed draft, and repeated leave/return through every kind of
/// channel (the shared scroll stage, and the agent chat that replaces it),
/// fast and settled, plus failing, empty and slow history reads. After each
/// step it records where the scroll view is, how tall its content is, and how
/// much of the pane is drawn.
///
/// Runs only with OPENAGI_UI_SNAPSHOT_DIR set (CI), where it also writes a
/// window capture per step and pane-samples.json. Synthetic data only.
@MainActor
final class FleetSupervisorPaneTests: XCTestCase {
  private var outputDirectory: URL?
  private var window: NSWindow?

  /// Not limited to the runner's small display.
  private final class UnconstrainedWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
  }

  struct PaneSample: Codable {
    let step: String
    let channel: String
    let messages: Int
    let scrollViewFound: Bool
    let visibleMinY: Double
    let visibleHeight: Double
    let documentHeight: Double
    /// Share of the pane's pixels that differ clearly from its background.
    let ink: Double
    let draft: String?

    /// Below this the pane is drawn as empty canvas. On CI a transcript
    /// measured 0.055-0.066 and the blank pane (the owner's screenshot,
    /// reproduced: scroll bar and Latest only) 0.0057.
    static let blankInk = 0.012
    var isBlank: Bool { ink < Self.blankInk }
    /// The viewport sits past the end of the content.
    var isPastContent: Bool { scrollViewFound && visibleMinY > documentHeight - 1 && documentHeight > 0 }
  }

  override func setUp() async throws {
    guard let dir = ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"], !dir.isEmpty else {
      throw XCTSkip("Set OPENAGI_UI_SNAPSHOT_DIR to drive the Supervisor pane in a real window.")
    }
    let url = URL(fileURLWithPath: dir, isDirectory: true).appendingPathComponent("supervisor-pane", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    outputDirectory = url
    _ = NSApplication.shared
    SupervisorPaneHubProtocol.history = Self.historyJSON(count: 60)
    SupervisorPaneHubProtocol.mode = .full
    URLProtocol.registerClass(SupervisorPaneHubProtocol.self)
    FleetConsumer.shared.apply(try JSONDecoder().decode(FleetState.self, from: Self.fleetJSON(threads: 140)))
  }

  override func tearDown() async throws {
    window?.orderOut(nil)
    window = nil
    URLProtocol.unregisterClass(SupervisorPaneHubProtocol.self)
    FleetConsumer.shared.apply(try JSONDecoder().decode(FleetState.self, from: Data("{}".utf8)))
  }

  func testSupervisorPaneIsNeverBlankAcrossNavigationAndReloads() throws {
    let nav = SupervisorWorkspaceNavigation()
    nav.selectedChannel = .general
    let host = NSHostingController(rootView: SupervisorWorkspaceView(nav: nav))
    let window = UnconstrainedWindow(contentViewController: host)
    window.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
    window.setContentSize(NSSize(width: 1280, height: 860))
    window.setFrameOrigin(.zero)
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    self.window = window

    var samples: [PaneSample] = []
    let supervisor = SharedSupervisorClient.shared

    // Cold: the first history read lands.
    pump(until: 8) { supervisor.messages.count == 60 }
    XCTAssertEqual(supervisor.messages.count, 60, "the synthetic history loaded")
    pump(0.8)
    typeDraft("draft kept across navigation", in: window)
    samples.append(sample("cold", nav))

    // Leave and come back, through each kind of channel, fast and settled.
    let away: [(String, WorkspaceChannel)] = [
      ("sessions", .sessions), ("needs-you", .needsYou), ("tasks", .tasks),
      ("activity", .activity), ("agent-chat", .agentChat("codex:pane-3")),
    ]
    for round in 0..<12 {
      let (name, channel) = away[round % away.count]
      let fast = round % 2 == 0
      nav.selectedChannel = channel
      pump(0.5)
      if channel == .sessions { scrollTranscript(toBottom: true, in: window) }
      pump(0.2)
      nav.selectedChannel = .general
      pump(fast ? 0.12 : 1.0)
      samples.append(sample("r\(round)-via-\(name)-\(fast ? "fast" : "settled")", nav))
      if fast {
        pump(1.0)
        samples.append(sample("r\(round)-via-\(name)-fast+1s", nav))
      }
    }

    // Read the older history, leave, and come back.
    scrollTranscript(toBottom: false, in: window)
    pump(0.5)
    samples.append(sample("scrolled-to-top", nav))
    nav.selectedChannel = .sessions
    pump(0.5)
    nav.selectedChannel = .general
    pump(1.0)
    samples.append(sample("back-after-reading-old", nav))

    // Reconnecting: a failed read keeps the transcript.
    SupervisorPaneHubProtocol.mode = .fail
    awaitRefresh()
    samples.append(sample("read-failed", nav))

    // A slow read while the owner leaves and returns.
    SupervisorPaneHubProtocol.mode = .slow(2.0)
    Task { await supervisor.refreshMessages() }
    nav.selectedChannel = .needsYou
    pump(0.4)
    nav.selectedChannel = .general
    pump(0.3)
    samples.append(sample("slow-read-in-flight", nav))
    pump(2.5)
    samples.append(sample("slow-read-landed", nav))

    // A genuinely empty conversation shows its empty state, not a blank pane.
    SupervisorPaneHubProtocol.mode = .empty
    awaitRefresh()
    pump(0.6)
    samples.append(sample("empty-history", nav))
    SupervisorPaneHubProtocol.mode = .full
    awaitRefresh()
    pump(1.0)
    samples.append(sample("history-back", nav))

    // New messages arrive: the 50-message window slides (the oldest drop
    // off, ids in common). Stays at the latest message.
    SupervisorPaneHubProtocol.history = Self.historyJSON(count: 60, firstID: 6)
    awaitRefresh()
    pump(1.0)
    samples.append(sample("window-slid", nav))

    // A different conversation (a restarted or failed-over main): no ids
    // in common with what was shown.
    SupervisorPaneHubProtocol.history = Self.historyJSON(count: 60, firstID: 500)
    awaitRefresh()
    pump(1.0)
    samples.append(sample("conversation-replaced", nav))

    try writeReport(samples)

    for s in samples {
      XCTAssertFalse(s.isBlank, "\(s.step): the Supervisor pane is blank (ink \(s.ink), visible \(s.visibleMinY)+\(s.visibleHeight) of \(s.documentHeight))")
      XCTAssertFalse(s.isPastContent, "\(s.step): scrolled past the end of the content")
    }
    for s in samples where s.step != "cold" && s.draft != nil {
      XCTAssertEqual(s.draft, "draft kept across navigation", "\(s.step): the draft survives navigation")
    }
  }

  // MARK: - Driving the window

  private func pump(_ seconds: TimeInterval) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
  }

  private func pump(until timeout: TimeInterval, _ done: () -> Bool) {
    let end = Date().addingTimeInterval(timeout)
    while !done() && Date() < end { pump(0.05) }
  }

  private func awaitRefresh() {
    var finished = false
    Task { await SharedSupervisorClient.shared.refreshMessages(); finished = true }
    pump(until: 6) { finished }
    pump(0.3)
  }

  private func allViews(_ root: NSView) -> [NSView] {
    [root] + root.subviews.flatMap(allViews)
  }

  /// The detail stage's scroll view: right of the sidebar, the tallest.
  private func transcriptScrollView(in window: NSWindow) -> NSScrollView? {
    guard let root = window.contentView else { return nil }
    return allViews(root)
      .compactMap { $0 as? NSScrollView }
      .filter { view in
        let frame = view.convert(view.bounds, to: nil)
        return frame.minX > 220 && frame.height > 300
      }
      .max { $0.frame.height < $1.frame.height }
  }

  private func scrollTranscript(toBottom: Bool, in window: NSWindow) {
    guard let scrollView = transcriptScrollView(in: window), let document = scrollView.documentView else { return }
    let clip = scrollView.contentView.bounds.height
    let bottom = max(0, document.frame.height - clip)
    let y = document.isFlipped == toBottom ? bottom : 0
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: y))
    scrollView.reflectScrolledClipView(scrollView.contentView)
  }

  private func typeDraft(_ text: String, in window: NSWindow) {
    guard let root = window.contentView else { return }
    let editable = allViews(root).filter { view in
      let frame = view.convert(view.bounds, to: nil)
      guard frame.minX > 220, frame.minY < 220 else { return false }
      if let field = view as? NSTextField { return field.isEditable }
      if let textView = view as? NSTextView { return textView.isEditable && !(textView.enclosingScrollView?.frame.height ?? 0 > 300) }
      return false
    }
    guard let target = editable.first else { return }
    window.makeFirstResponder(target)
    (window.firstResponder as? NSTextView)?.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
    pump(0.3)
  }

  private func composerText(in window: NSWindow) -> String? {
    guard let root = window.contentView else { return nil }
    for view in allViews(root) {
      let frame = view.convert(view.bounds, to: nil)
      guard frame.minX > 220, frame.minY < 220 else { continue }
      if let field = view as? NSTextField, field.isEditable { return field.stringValue }
      if let textView = view as? NSTextView, textView.isEditable,
         !(textView.enclosingScrollView?.frame.height ?? 0 > 300) { return textView.string }
    }
    return nil
  }

  // MARK: - Measuring

  private func sample(_ step: String, _ nav: SupervisorWorkspaceNavigation) -> PaneSample {
    guard let window else { fatalError("no window") }
    window.displayIfNeeded()
    let scrollView = transcriptScrollView(in: window)
    let visible = scrollView?.contentView.bounds ?? .zero
    let documentHeight = scrollView?.documentView?.frame.height ?? 0
    // Offset from the top of the content, whichever way the document flips.
    let fromTop: Double = {
      guard let scrollView, let document = scrollView.documentView else { return 0 }
      return document.isFlipped ? visible.minY : max(0, documentHeight - visible.maxY)
    }()
    let paneRect: NSRect = {
      if let scrollView { return scrollView.convert(scrollView.bounds, to: nil) }
      let bounds = window.contentView?.bounds ?? .zero
      return NSRect(x: 250, y: 170, width: bounds.width - 270, height: bounds.height - 230)
    }()
    let ink = Self.inkShare(of: window, in: paneRect)
    let s = PaneSample(step: step, channel: "\(nav.selectedChannel.map { "\($0)" } ?? "nil")",
                       messages: SharedSupervisorClient.shared.messages.count,
                       scrollViewFound: scrollView != nil, visibleMinY: fromTop, visibleHeight: visible.height,
                       documentHeight: documentHeight, ink: ink, draft: composerText(in: window))
    capture(window, name: step)
    return s
  }

  private static func inkShare(of window: NSWindow, in rect: NSRect) -> Double {
    guard let root = window.contentView, rect.width > 4, rect.height > 4,
          let rep = root.bitmapImageRepForCachingDisplay(in: rect) else { return 0 }
    root.cacheDisplay(in: rect, to: rep)
    let w = rep.pixelsWide, h = rep.pixelsHigh
    guard w > 8, h > 8 else { return 0 }
    func lum(_ x: Int, _ y: Int) -> CGFloat {
      guard let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB) else { return 0 }
      return 0.2126 * c.redComponent + 0.7152 * c.greenComponent + 0.0722 * c.blueComponent
    }
    // Background: the most common luminance along the pane's left edge.
    var counts: [Int: Int] = [:]
    for y in stride(from: 0, to: h, by: 4) { counts[Int(lum(2, y) * 50), default: 0] += 1 }
    let background = CGFloat(counts.max { $0.value < $1.value }?.key ?? 0) / 50
    var ink = 0, total = 0
    for y in stride(from: 0, to: h, by: 2) {
      for x in stride(from: 0, to: w, by: 2) {
        total += 1
        if abs(lum(x, y) - background) > 0.12 { ink += 1 }
      }
    }
    return total == 0 ? 0 : Double(ink) / Double(total)
  }

  private func capture(_ window: NSWindow, name: String) {
    guard let dir = outputDirectory else { return }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    process.arguments = ["-x", "-o", "-l\(window.windowNumber)", dir.appendingPathComponent("\(name).png").path]
    try? process.run()
    process.waitUntilExit()
  }

  private func writeReport(_ samples: [PaneSample]) throws {
    guard let dir = outputDirectory else { return }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(samples).write(to: dir.appendingPathComponent("pane-samples.json"))
  }

  // MARK: - Fixtures

  /// A long, mixed conversation: short and long turns, lists, code blocks.
  static func historyJSON(count: Int, firstID: Int = 0) -> Data {
    var messages: [[String: Any]] = []
    for i in firstID..<(firstID + count) {
      let user = i % 2 == 0
      var text: String
      if user {
        text = "Synthetic question \(i): check the agents on project \(i % 5) and tell me what is blocked."
      } else {
        let lines = 2 + (i * 7) % 24
        text = "Synthetic answer \(i).\n\n" + (0..<lines).map { "- Point \($0) about session \(i), with enough words to wrap on a narrow pane." }.joined(separator: "\n")
        if i % 3 == 0 {
          text += "\n\n```swift\n" + (0..<(4 + i % 9)).map { "let value\($0) = compute(\($0), \(i))" }.joined(separator: "\n") + "\n```"
        }
      }
      messages.append(["id": "pane-\(i)", "role": user ? "user" : "assistant", "text": text,
                       "at": String(format: "2026-12-08T10:%02d:00.000Z", i % 60), "sourceName": "Mac"])
    }
    return try! JSONSerialization.data(withJSONObject: ["messages": messages])
  }

  /// Enough watched sessions that the Sessions stage scrolls a long way.
  static func fleetJSON(threads: Int) -> Data {
    let rows: [[String: Any]] = (0..<threads).map { i in
      ["key": "codex:pane-\(i)", "title": "Synthetic session \(i) working on feature \(i % 9)",
       "workspace": "project-\(i % 5)", "repo": "acme/project-\(i % 5)", "state": i % 4 == 0 ? "running" : "idle",
       "lastActivityAt": "2026-12-08T10:00:00.000Z"]
    }
    let state: [String: Any] = ["mode": "propose", "enabled": true, "running": false,
                                "snapshot": ["threads": rows], "questions": [], "cards": []]
    return try! JSONSerialization.data(withJSONObject: state)
  }
}

/// Loading, out of reach, and genuinely empty each have their own state, so
/// an empty pane never stands in for any of them.
final class FleetSupervisorTranscriptStateTests: XCTestCase {
  func testEachEmptyConversationSaysWhy() {
    let synced = Date(timeIntervalSince1970: 1_800_000_000)
    XCTAssertEqual(SupervisorTranscriptState.make(messageCount: 0, link: .reachable(lastSync: nil)), .loading)
    XCTAssertEqual(SupervisorTranscriptState.make(messageCount: 0, link: .unreachable(since: synced, lastSync: nil)), .unreachable)
    XCTAssertEqual(SupervisorTranscriptState.make(messageCount: 0, link: .reachable(lastSync: synced)), .empty)
    // Read once, now out of reach, and it was empty: still empty, not an error.
    XCTAssertEqual(SupervisorTranscriptState.make(messageCount: 0, link: .unreachable(since: synced, lastSync: synced)), .empty)
    // Any messages are drawn, reachable or not.
    XCTAssertEqual(SupervisorTranscriptState.make(messageCount: 3, link: .unreachable(since: synced, lastSync: nil)), .messages)
  }

  func testAReplacedConversationIsToldApartFromNewMessages() {
    let shown = (0..<50).map { "m\($0)" }
    // New messages: the window slides, ids in common.
    XCTAssertFalse(SupervisorTranscriptState.replacesConversation(old: shown, new: (3..<53).map { "m\($0)" }))
    // This Mac's optimistic message swapped for main's copy.
    XCTAssertFalse(SupervisorTranscriptState.replacesConversation(old: shown + ["local_1"], new: shown + ["m50"]))
    // Empty to messages and back.
    XCTAssertTrue(SupervisorTranscriptState.replacesConversation(old: [], new: shown))
    XCTAssertTrue(SupervisorTranscriptState.replacesConversation(old: shown, new: []))
    XCTAssertFalse(SupervisorTranscriptState.replacesConversation(old: [], new: []))
    // Nothing in common: another conversation.
    XCTAssertTrue(SupervisorTranscriptState.replacesConversation(old: shown, new: (500..<550).map { "m\($0)" }))
  }

  func testBlankMeansMessagesButNoneOnScreen() {
    let ids = ["m1", "m2", "m3"]
    XCTAssertTrue(SupervisorTranscriptState.isBlank(messageIDs: ids, visibleMessageIDs: [], bottomVisible: false))
    // Ids from a conversation no longer shown do not count.
    XCTAssertTrue(SupervisorTranscriptState.isBlank(messageIDs: ids, visibleMessageIDs: ["old9"], bottomVisible: false))
    // Scrolled up reading: a message is on screen.
    XCTAssertFalse(SupervisorTranscriptState.isBlank(messageIDs: ids, visibleMessageIDs: ["m2"], bottomVisible: false))
    // The end of the conversation is on screen.
    XCTAssertFalse(SupervisorTranscriptState.isBlank(messageIDs: ids, visibleMessageIDs: [], bottomVisible: true))
    // No messages: the empty, loading or unreachable state shows instead.
    XCTAssertFalse(SupervisorTranscriptState.isBlank(messageIDs: [], visibleMessageIDs: [], bottomVisible: false))
  }
}
