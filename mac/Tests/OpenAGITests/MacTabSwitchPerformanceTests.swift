import AppKit
import SupervisorChannelsKit
import SwiftUI
import XCTest
@testable import OpenAGI

private final class TabSwitchHistoryProtocol: URLProtocol {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var data = Data()
  nonisolated(unsafe) private static var fleetData = Data()

  static func setFleetState(_ stateData: Data) {
    lock.withLock { fleetData = stateData }
  }

  static func setRawHistory(_ payload: Data) {
    lock.withLock { data = payload }
  }

  static func setPage(count: Int = 60) throws {
    var messages: [[String: Any]] = []
    for i in 0..<count {
      let answer = i % 2 == 1
      let points = (0..<(2 + (i * 7) % 20)).map {
        "- Point \($0) about session \(i), with enough words to wrap on a narrow pane and exercise Markdown layout."
      }
      var text = answer ? "Answer \(i)\n\n" + points.joined(separator: "\n") : "Question \(i)"
      if answer && i % 3 == 0 {
        text += "\n\n```swift\n" + (0..<(4 + i % 8)).map { "let value\($0) = compute(\($0), \(i))" }.joined(separator: "\n") + "\n```"
      }
      if answer && i % 5 == 0 {
        text += "\n\nSay 'yes \(10 + i)' to merge the fix for session \(i)."
      }
      messages.append([
        "id": "tab-\(i)",
        "role": answer ? "assistant" : "user",
        "text": text
      ])
    }
    let payload = try JSONSerialization.data(withJSONObject: ["messages": messages])
    lock.withLock { data = payload }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    let isHistory = url.host == "tabswitch.test" && url.path == "/conversations/supervisor/messages"
    let isFleetState = url.path == "/fleet/api/state"
    let statusCode: Int
    let body: Data
    if isHistory {
      statusCode = 200
      body = Self.lock.withLock { Self.data }
    } else if isFleetState {
      statusCode = 200
      body = Self.lock.withLock { Self.fleetData }
    } else {
      // Return 502 (not 404/503) so FleetConsumer preserves its applied fixture state.
      statusCode = 502
      body = Data()
    }
    let response = HTTPURLResponse(
      url: url,
      statusCode: statusCode,
      httpVersion: nil,
      headerFields: nil
    )!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: body)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
final class MacTabSwitchPerformanceTests: XCTestCase {
  private final class TestWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
  }

  func testChatInboxTabSwitchPerformanceAndState() async throws {
    URLProtocol.registerClass(TabSwitchHistoryProtocol.self)
    defer { URLProtocol.unregisterClass(TabSwitchHistoryProtocol.self) }

    try TabSwitchHistoryProtocol.setPage(count: 60)

    let (state, stateData) = try makeSyntheticFleetState(questionCount: 25, threadCount: 15)
    TabSwitchHistoryProtocol.setFleetState(stateData)
    FleetConsumer.shared.apply(state)
    XCTAssertEqual(FleetConsumer.shared.questions.count, 25, "Synthetic fixture must populate 25 questions")
    defer {
      if let empty = try? JSONDecoder().decode(FleetState.self, from: Data("{}".utf8)) {
        FleetConsumer.shared.apply(empty)
      }
    }

    _ = NSApplication.shared
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [TabSwitchHistoryProtocol.self]
    let supervisor = SharedSupervisorClient(
      testSession: URLSession(configuration: config),
      baseURL: URL(string: "https://tabswitch.test")!,
      token: "test"
    )
    await supervisor.refreshMessages()
    XCTAssertEqual(supervisor.messages.count, 60)

    let nav = SupervisorWorkspaceNavigation()
    nav.selectedChannel = .general
    let host = NSHostingController(rootView: SupervisorWorkspaceView(nav: nav, supervisor: supervisor))
    let window = TestWindow(contentViewController: host)
    window.styleMask = [.titled, .closable, .resizable, .fullSizeContentView]
    window.setContentSize(NSSize(width: 1350, height: 830))
    window.makeKeyAndOrderFront(nil)
    defer { window.orderOut(nil) }

    // Settle initial render on Chat (.general).
    try await Task.sleep(for: .milliseconds(150))
    window.displayIfNeeded()
    XCTAssertEqual(nav.selectedChannel, .general)

    let clock = ContinuousClock()

    func ms(since start: ContinuousClock.Instant) -> Double {
      let d = start.duration(to: clock.now)
      return Double(d.components.seconds) * 1000.0 + Double(d.components.attoseconds) / 1e15
    }

    // Cold switch: .general -> .needsYou
    let coldStart = clock.now
    nav.selectedChannel = .needsYou
    await Task.yield()
    window.displayIfNeeded()
    let coldInboxMs = ms(since: coldStart)
    XCTAssertEqual(nav.selectedChannel, .needsYou)

    // Allow initial warm layer layout to finish
    try await Task.sleep(for: .milliseconds(50))
    window.displayIfNeeded()

    // 5 warm round-trips: .needsYou -> .general -> .needsYou
    var toGeneralSamples: [Double] = []
    var toInboxSamples: [Double] = []

    for _ in 0..<5 {
      let s1 = clock.now
      nav.selectedChannel = .general
      await Task.yield()
      window.displayIfNeeded()
      toGeneralSamples.append(ms(since: s1))
      XCTAssertEqual(nav.selectedChannel, .general)

      let s2 = clock.now
      nav.selectedChannel = .needsYou
      await Task.yield()
      window.displayIfNeeded()
      toInboxSamples.append(ms(since: s2))
      XCTAssertEqual(nav.selectedChannel, .needsYou)
    }

    let avgToGeneral = toGeneralSamples.reduce(0, +) / Double(toGeneralSamples.count)
    let avgToInbox = toInboxSamples.reduce(0, +) / Double(toInboxSamples.count)
    let maxWarm = max(toGeneralSamples.max() ?? 0, toInboxSamples.max() ?? 0)
    print(String(
      format: "TabSwitchPerf: coldInboxMs=%.2f avgWarmToGeneralMs=%.2f avgWarmToInboxMs=%.2f maxWarmSwitchMs=%.2f",
      coldInboxMs, avgToGeneral, avgToInbox, maxWarm
    ))

    // Generous ceiling accounts for unoptimized Debug SwiftUI/AttributeGraph overhead
    // and busy CI/local runners (measured ~58–67ms Debug when idle; Release is verified separately).
    XCTAssertEqual(FleetConsumer.shared.questions.count, 25, "Switching tabs must preserve FleetConsumer state")
    XCTAssertEqual(supervisor.messages.count, 60, "Switching tabs must preserve Supervisor message state")
    XCTAssertLessThan(avgToGeneral, 1500, "Warm switch to Chat exceeded ceiling")
    XCTAssertLessThan(avgToInbox, 1500, "Warm switch to Inbox exceeded ceiling")
  }

  func testNeedsYouRowEquatableAndApprovalCodeParserCache() {
    let badge = SupervisorNeedsYouBadge(text: "Risky", tone: .caution)
    let a = NeedsYouRow(title: "Deploy", reason: "CI green", badge: badge, meta: "2m ago", isSelected: false, isUpdate: false, action: {})
    let b = NeedsYouRow(title: "Deploy", reason: "CI green", badge: badge, meta: "2m ago", isSelected: false, isUpdate: false, action: { _ = 1 + 1 })
    let c = NeedsYouRow(title: "Deploy", reason: "CI green", badge: badge, meta: "2m ago", isSelected: true, isUpdate: false, action: {})
    let d = NeedsYouRow(title: "Deploy!", reason: "CI green", badge: badge, meta: "2m ago", isSelected: false, isUpdate: false, action: {})
    let e = NeedsYouRow(title: "Deploy", reason: "Other", badge: badge, meta: "2m ago", isSelected: false, isUpdate: false, action: {})
    let f = NeedsYouRow(title: "Deploy", reason: "CI green", badge: nil, meta: "2m ago", isSelected: false, isUpdate: false, action: {})
    let g = NeedsYouRow(title: "Deploy", reason: "CI green", badge: badge, meta: "5m ago", isSelected: false, isUpdate: false, action: {})
    let h = NeedsYouRow(title: "Deploy", reason: "CI green", badge: badge, meta: "2m ago", isSelected: false, isUpdate: true, action: {})

    XCTAssertEqual(a, b, "Action closure identity must not affect NeedsYouRow equality")
    XCTAssertNotEqual(a, c)
    XCTAssertNotEqual(a, d)
    XCTAssertNotEqual(a, e)
    XCTAssertNotEqual(a, f)
    XCTAssertNotEqual(a, g)
    XCTAssertNotEqual(a, h)

    let sample = "Say 'yes 42' to Send to Release Pipeline, queued behind its active turn.\nAlso say `yes 99` to merge PR #852."
    let first = ApprovalCodeParser.extractAll(from: sample)
    let second = ApprovalCodeParser.extractAll(from: sample)
    XCTAssertEqual(first, second)
    XCTAssertEqual(first.map(\.code), ["42", "99"])
  }

  func testIsFailedTurnFastPathMatchesLongAndShortMessages() throws {
    func decodeMessage(id: String, role: String = "assistant", text: String, status: String? = nil, errorCode: String? = nil) throws -> SyncedSupervisorMessage {
      var obj: [String: Any] = ["id": id, "role": role, "text": text]
      if let status { obj["status"] = status }
      if let errorCode { obj["errorCode"] = errorCode }
      return try JSONDecoder().decode(SyncedSupervisorMessage.self, from: JSONSerialization.data(withJSONObject: obj))
    }

    XCTAssertTrue(try decodeMessage(id: "f1", text: "   I couldn\u{2019}t complete that request due to timeout.").isFailedTurn)
    XCTAssertTrue(try decodeMessage(id: "f2", text: "\nOpenAGI couldn't complete that request.").isFailedTurn)
    XCTAssertTrue(try decodeMessage(id: "f3", text: "Supervisor could not complete that request right now.").isFailedTurn)
    XCTAssertTrue(try decodeMessage(id: "f4", text: "Ok", status: "failed").isFailedTurn)
    XCTAssertTrue(try decodeMessage(id: "f5", text: "Ok", errorCode: "timeout").isFailedTurn)
    XCTAssertFalse(try decodeMessage(id: "u1", role: "user", text: "I couldn't complete that request", status: "failed").isFailedTurn)

    let longOk = String(repeating: "All checks passed cleanly and staging is green. ", count: 250)
    XCTAssertGreaterThan(longOk.count, 10_000)
    XCTAssertFalse(try decodeMessage(id: "ok1", text: longOk).isFailedTurn)
  }

  func testSupervisorMessagesRevisionIncrementsAndCachesFeed() async throws {
    URLProtocol.registerClass(TabSwitchHistoryProtocol.self)
    defer { URLProtocol.unregisterClass(TabSwitchHistoryProtocol.self) }

    let payload = try JSONSerialization.data(withJSONObject: [
      "messages": [
        ["id": "m1", "role": "user", "text": "Hello"],
        ["id": "m2", "role": "assistant", "text": "Hi there"],
        ["id": "m3", "role": "assistant", "text": "Thread detail", "threadDetail": true],
        ["id": "m4", "role": "assistant", "text": "Thread only", "inThreadOnly": true]
      ]
    ])
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [TabSwitchHistoryProtocol.self]
    let client = SharedSupervisorClient(
      testSession: URLSession(configuration: config),
      baseURL: URL(string: "https://tabswitch.test")!,
      token: "test"
    )
    let beforeRev = client.messagesRevision
    TabSwitchHistoryProtocol.setRawHistory(payload)
    await client.refreshMessages()
    XCTAssertGreaterThan(client.messagesRevision, beforeRev)
    XCTAssertEqual(client.messages.count, 4)
    XCTAssertEqual(client.cachedFeedMessages.map(\.id), ["m1", "m2"])
    XCTAssertEqual(client.cachedMessageIndexById["m4"], 3)
  }

  private func makeSyntheticFleetState(questionCount: Int, threadCount: Int) throws -> (FleetState, Data) {
    let projects = ["atlas", "harbor", "beacon", "general"]
    let threads: [[String: Any]] = (0..<threadCount).map { i in
      let proj = projects[i % projects.count]
      return [
        "key": "codex:perf-\(i)",
        "title": "Agent session \(i) working on \(proj)",
        "workspace": proj,
        "repo": "acme/\(proj)",
        "project": proj,
        "state": i % 3 == 0 ? "needs-human" : "running",
        "lastActivityAt": "2026-12-27T18:00:00.000Z",
        "lastAgentText": "Progress update for thread \(i) in \(proj).",
        "subchannel": "\(proj)/Track\(i % 3)"
      ]
    }
    let questions: [[String: Any]] = (0..<questionCount).map { i in
      let proj = projects[i % projects.count]
      return [
        "id": "perf-q-\(i)",
        "threadKey": "codex:perf-\(i % threadCount)",
        "project": proj,
        "subchannel": "\(proj)/Track\(i % 3)",
        "title": "Approve change \(i) in \(proj) pipeline",
        "body": "Detailed context for decision \(i) affecting \(proj). CI passed and staging is green.",
        "options": ["Approve", "Hold", "Ask follow-up"],
        "kind": i % 5 == 0 ? "fyi" : "agent-ask",
        "needsYou": i % 5 != 0,
        "risky": i % 4 == 0,
        "labels": ["area=\(proj)", "prio=\(i % 2 == 0 ? "high" : "normal")"],
        "createdAt": "2026-12-27T18:00:00.000Z",
        "askedAt": "2026-12-27T18:00:00.000Z"
      ]
    }
    let json: [String: Any] = [
      "mode": "propose",
      "enabled": true,
      "running": false,
      "lastTickAt": "2026-12-27T18:05:00.000Z",
      "snapshot": [
        "at": "2026-12-27T18:05:00.000Z",
        "threads": threads
      ],
      "questions": questions
    ]
    let data = try JSONSerialization.data(withJSONObject: json)
    return (try JSONDecoder().decode(FleetState.self, from: data), data)
  }
}
