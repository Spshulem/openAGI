import AppKit
import Foundation
import SwiftUI
import XCTest
@testable import OpenAGI

@MainActor
final class SupervisorOnCallTests: XCTestCase {
  private func waitUntil(_ condition: () -> Bool) async throws {
    for _ in 0..<300 {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("On Call fixture did not reach the expected state")
  }

  func testStandbyOpensNoSocketOrMicAndReleaseDropsMicBeforeReply() async throws {
    let fixture = OnCallFixture()
    let call = fixture.call
    defer { call.end() }
    call.press(.hotkey)
    XCTAssertTrue(fixture.sockets.isEmpty, "On Call must be enabled explicitly")
    call.start()
    XCTAssertEqual(call.status, "Standby")
    XCTAssertTrue(fixture.sockets.isEmpty)
    XCTAssertFalse(fixture.audio.capturing)

    call.press(.hotkey)
    XCTAssertEqual(call.status, "Reconnecting")
    try await waitUntil { fixture.sockets.first?.types == ["start"] }
    let socket = try XCTUnwrap(fixture.sockets.first)
    XCTAssertFalse(fixture.audio.capturing, "Waiting for the hub must not claim the mic")
    socket.push(.string(#"{"type":"ready"}"#))
    try await waitUntil { call.status == "Listening" }
    XCTAssertTrue(fixture.audio.capturing)

    fixture.audio.pendingPCM = [Data(repeating: 1, count: 9600)]
    call.release(.hotkey)
    XCTAssertEqual(call.status, "Thinking")
    XCTAssertFalse(fixture.audio.capturing)
    try await waitUntil { socket.types == ["start", "pcm", "commit"] }
    socket.push(.data(Data(repeating: 0, count: 4800)))
    try await waitUntil { call.status == "Speaking" }
    XCTAssertFalse(fixture.audio.capturing)
    socket.push(.string(#"{"type":"reply.done","text":"Try the QA build.","itemId":"item_1","audioMs":100}"#))
    try await waitUntil { fixture.audio.finishedItems == ["item_1"] }
    fixture.audio.drained = true
    fixture.audio.onDrained()
    try await waitUntil { socket.closed }
    XCTAssertEqual(call.status, "Standby")
    XCTAssertEqual(fixture.sockets.count, 1)

    call.press(.hotkey)
    try await waitUntil { fixture.sockets.count == 2 }
    call.release(.hotkey)
    fixture.sockets[1].push(.string(#"{"type":"ready"}"#))
    XCTAssertTrue(fixture.sockets[1].closed)
    XCTAssertFalse(fixture.audio.capturing, "A key released during reconnect must not arm later")
  }

  func testMuteAndSystemPauseDropUncommittedAudioAndRequireNewHold() async throws {
    let fixture = OnCallFixture()
    let call = fixture.call
    defer { call.end() }
    let lock = NotificationCenter()
    let workspace = NotificationCenter()
    call.observeSession(workspace: workspace, lockCenter: lock)
    call.start()
    let lockName = Notification.Name("com.apple.screenIsLocked")
    let unlockName = Notification.Name("com.apple.screenIsUnlocked")
    for event in ["mute", "lock", "sleep"] {
      call.press(.hotkey)
      try await waitUntil { fixture.sockets.last?.types == ["start"] && fixture.sockets.last?.closed == false }
      let socket = try XCTUnwrap(fixture.sockets.last)
      socket.push(.string(#"{"type":"ready"}"#))
      try await waitUntil { fixture.audio.capturing }
      fixture.audio.pendingPCM = [Data(repeating: 1, count: 9600)]
      if event == "lock" { lock.post(name: lockName, object: nil) }
      else if event == "sleep" { workspace.post(name: NSWorkspace.willSleepNotification, object: nil) }
      else { call.toggleMute() }
      if event != "mute" {
        call.toggleMute()
        XCTAssertTrue(call.muted, "Cannot unmute while the system is unavailable")
      }
      fixture.audio.onPCM?()
      call.release(.hotkey)
      call.press(.hotkey)
      XCTAssertFalse(fixture.audio.capturing)
      XCTAssertTrue(fixture.audio.pendingPCM.isEmpty)
      XCTAssertTrue(socket.closed)
      XCTAssertEqual(socket.types, ["start"], "Do not send or commit a cancelled hold")
      XCTAssertEqual(call.status, "Muted")
      if event == "lock" { lock.post(name: unlockName, object: nil) }
      if event == "sleep" { workspace.post(name: NSWorkspace.didWakeNotification, object: nil) }
      XCTAssertTrue(call.muted, "Unlocking or waking must not rearm")
      call.toggleMute()
      XCTAssertEqual(call.status, "Standby")
      XCTAssertFalse(fixture.audio.capturing, "Unmute is not a new hold")
    }
  }

  func testDenialAndDeviceChangeDoNotRearm() async throws {
    let fixture = OnCallFixture()
    defer { fixture.call.end() }
    fixture.call.start()
    fixture.permissionGranted = false
    fixture.call.press(.hotkey)
    try await waitUntil { fixture.call.voice.error != nil }
    XCTAssertTrue(fixture.call.voice.error?.contains("System Settings") == true)
    XCTAssertTrue(fixture.sockets.isEmpty)
    XCTAssertFalse(fixture.audio.capturing)

    fixture.permissionGranted = true
    fixture.call.press(.hotkey)
    try await waitUntil { fixture.sockets.first?.types == ["start"] }
    let socket = try XCTUnwrap(fixture.sockets.first)
    socket.push(.string(#"{"type":"ready"}"#))
    try await waitUntil { fixture.audio.capturing }
    fixture.audio.onFailure()
    try await waitUntil { fixture.call.muted }
    XCTAssertTrue(socket.closed)
    XCTAssertFalse(fixture.audio.capturing)
    fixture.call.toggleMute()
    XCTAssertFalse(fixture.audio.capturing)
  }

  func testSpeechUsesLiveDecisionOnceAndRoutesTheNextHoldAfterPlayback() async throws {
    let fixture = OnCallFixture()
    defer { fixture.call.end() }
    fixture.call.start()
    fixture.call.setAlertMode(.speak)
    fixture.focusAllowsSpeech = true
    fixture.questions = [try question("closed", needsYou: false), try question("open"), try question("next")]
    fixture.items = [
      try item("closed", seq: 1), try item("update", seq: 2, decision: false),
      try item("open", seq: 3), try item("next", seq: 4)
    ]
    try await waitUntil { fixture.speech.prompts.count == 1 }
    XCTAssertEqual(fixture.call.status, "Speaking")
    XCTAssertEqual(fixture.speech.prompts.first, "Supervisor needs a decision. Review open?")
    XCTAssertNil(fixture.call.target)
    XCTAssertTrue(fixture.sockets.isEmpty, "A spoken alert must not open voice or listen")
    XCTAssertFalse(fixture.audio.capturing)
    XCTAssertTrue(fixture.pings.isEmpty, "Do not ping over the spoken prompt")
    fixture.speech.onDone(true)
    try await waitUntil { fixture.pings == ["next"] }
    XCTAssertEqual(fixture.call.target?.id, "open")

    fixture.items += [try item("open", seq: 5), try item("next", seq: 6)]
    try await waitUntil { fixture.lastCursor == 6 }
    XCTAssertEqual(fixture.pings, ["next"])
    XCTAssertEqual(fixture.speech.prompts.count, 1)
    fixture.call.press(.hotkey)
    try await waitUntil { fixture.sockets.first?.types == ["start"] }
    let frame = try XCTUnwrap(fixture.sockets.first?.messages.first)
    guard case .string(let json) = frame else { return XCTFail("Expected the voice start control") }
    let start = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    let focus = try XCTUnwrap(start["focus"] as? [String: String])
    XCTAssertEqual(focus["questionId"], "open")
    XCTAssertEqual(focus["threadKey"], "codex:open")
  }

  func testPingDeliversEveryGenuineDecisionInBatchOnce() async throws {
    let fixture = OnCallFixture()
    defer { fixture.call.end() }
    fixture.call.start()
    fixture.call.setAlertMode(.ping)
    fixture.questions = [try question("first"), try question("second"), try question("closed", needsYou: false)]
    fixture.items = [
      try item("first", seq: 1), try item("closed", seq: 2),
      try item("second", seq: 3), try item("first", seq: 4)
    ]
    try await waitUntil { fixture.lastCursor == 4 }
    XCTAssertEqual(fixture.pings, ["first", "second"])
    XCTAssertTrue(fixture.speech.prompts.isEmpty)
    XCTAssertTrue(fixture.sockets.isEmpty)
  }

  func testQuietHoursAndMissingFocusNeverCauseLateOrUncontrolledSpeech() async throws {
    let fixture = OnCallFixture()
    defer { fixture.call.end() }
    fixture.call.start()
    fixture.call.setAlertMode(.speak)
    fixture.quiet = true
    fixture.focusAllowsSpeech = true
    fixture.questions = [try question("quiet"), try question("dnd")]
    fixture.items = [try item("quiet", seq: 1)]
    try await waitUntil { fixture.lastCursor == 1 }
    XCTAssertTrue(fixture.speech.prompts.isEmpty)
    XCTAssertTrue(fixture.pings.isEmpty)

    fixture.quiet = false
    fixture.focusAllowsSpeech = false
    fixture.items += [try item("quiet", seq: 2), try item("dnd", seq: 3)]
    try await waitUntil { fixture.pings == ["dnd"] }
    XCTAssertTrue(fixture.speech.prompts.isEmpty)
    XCTAssertNil(fixture.call.target, "A system-suppressed ping must not invisibly attach a reply target")
    XCTAssertTrue(fixture.sockets.isEmpty)
  }

  func testLoopbackMacClientAndHubPreserveDecisionAndHistoryAcrossIdle() async throws {
    guard let raw = ProcessInfo.processInfo.environment["OPENAGI_ON_CALL_FIXTURE_URL"] else {
      throw XCTSkip("Start the loopback fixture to verify the real relay")
    }
    let origin = try XCTUnwrap(URL(string: raw))
    guard origin.host == "127.0.0.1" else { return XCTFail("Fixture must use loopback") }
    let audio = VoiceTestAudio()
    let voice = VoiceSession(audio: audio,
      connection: { try VoiceConnection(base: origin.absoluteString, token: "mac-on-call-fixture-token") },
      microphoneAccess: { true }, resumeThread: true)
    let call = SupervisorOnCall(voice: voice,
      readFeed: { _ in OutreachFeedResponse(items: [], cursor: 0) },
      readQuestions: { [] }, inQuietHours: { false }, focusAllowsSpeech: { false },
      idleDelay: .milliseconds(30))
    defer { call.end() }
    call.start()
    call.selectTarget(try question("fq_qa"))
    for (index, reply) in ["It unblocks the QA build.", "Yes, test the QA build first."].enumerated() {
      call.press(.hotkey)
      try await waitUntil { audio.capturing }
      audio.pendingPCM = [Data(repeating: 0, count: 9600)]
      call.release(.hotkey)
      XCTAssertFalse(audio.capturing)
      try await waitUntil { voice.reply == reply && audio.finishedItems.count == index + 1 }
      audio.drained = true
      audio.onDrained()
      try await waitUntil { voice.phase == .idle }
    }
    let (data, _) = try await URLSession.shared.data(from: origin.appendingPathComponent("evidence"))
    let evidence = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let starts = try XCTUnwrap(evidence["starts"] as? [String])
    XCTAssertEqual(starts.count, 2)
    for start in starts {
      XCTAssertTrue(start.contains(#""questionId":"fq_qa""#))
      XCTAssertTrue(start.contains(#""threadKey":"codex:fq_qa""#))
    }
    XCTAssertEqual(evidence["commits"] as? [Int], [1, 2])
    XCTAssertTrue((evidence["context"] as? [String])?.contains(where: { $0.contains("It unblocks the QA build.") }) == true)
    let history = try XCTUnwrap(evidence["history"] as? [[String: String]])
    XCTAssertEqual(history.compactMap { $0["content"] }, [
      "What does the QA decision unblock?", "It unblocks the QA build.",
      "Can we test that first?", "Yes, test the QA build first."
    ])
  }

  func testWriteDesktopControlSnapshots() async throws {
    guard let path = ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"] else {
      throw XCTSkip("Set OPENAGI_UI_SNAPSHOT_DIR to render On Call controls")
    }
    _ = NSApplication.shared
    let directory = URL(fileURLWithPath: path).appendingPathComponent("supervisor-on-call", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let call = SupervisorOnCall.shared
    call.end()
    defer { call.end() }
    for state in ["off", "standby", "muted"] {
      if state == "standby" { call.start(); call.selectTarget(try question("QA decision")) }
      if state == "muted" { call.toggleMute() }
      let view = VStack(alignment: .leading, spacing: 18) {
        TrayLabel(state: AppState.shared)
        SupervisorOnCallControls()
      }
      .padding(16)
      .frame(width: 570, alignment: .leading)
      .background(Color(nsColor: .windowBackgroundColor))
      .environment(\.colorScheme, .light)
      let renderer = ImageRenderer(content: view)
      renderer.scale = 2
      let image = try XCTUnwrap(renderer.cgImage)
      let rep = NSBitmapImageRep(cgImage: image)
      let png = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
      try png.write(to: directory.appendingPathComponent("on-call-\(state).png"))
    }
  }

  private func question(_ id: String, needsYou: Bool = true) throws -> FleetQuestion {
    try JSONDecoder().decode(FleetQuestion.self,
      from: JSONSerialization.data(withJSONObject: [
        "id": id, "title": "Review \(id)?", "threadKey": "codex:\(id)", "needsYou": needsYou
      ]))
  }

  private func item(_ id: String, seq: Int, decision: Bool = true) throws -> OutreachItem {
    try JSONDecoder().decode(OutreachItem.self,
      from: JSONSerialization.data(withJSONObject: [
        "id": "out-\(seq)", "seq": seq, "type": "fleet-question", "status": "unseen",
        "needsDecision": decision, "sourceRef": ["kind": "fleet", "id": id],
        "createdAt": Date().addingTimeInterval(1).formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
      ]))
  }
}

@MainActor
private final class OnCallFixture {
  let audio = VoiceTestAudio()
  let speech = TestOnCallSpeech()
  var sockets: [VoiceTestSocket] = []
  var items: [OutreachItem] = []
  var questions: [FleetQuestion] = []
  var pings: [String] = []
  var lastCursor = 0
  var permissionGranted = true
  var focusAllowsSpeech = false
  var quiet = false

  lazy var call = SupervisorOnCall(
    voice: VoiceSession(audio: audio,
      connection: { try VoiceConnection(base: "https://fixture.invalid", token: "test-daemon-token-1234") },
      microphoneAccess: { [weak self] in self?.permissionGranted ?? false },
      makeSocket: { [unowned self] _ in
        let socket = VoiceTestSocket()
        sockets.append(socket)
        return socket
      }),
    readFeed: { [unowned self] cursor in
      lastCursor = cursor
      return OutreachFeedResponse(items: items.filter { $0.seq > cursor }, cursor: items.last?.seq ?? 0)
    },
    readQuestions: { [unowned self] in questions },
    inQuietHours: { [unowned self] in quiet },
    focusAllowsSpeech: { [unowned self] in focusAllowsSpeech },
    deliver: { [unowned self] question in pings.append(question.id) },
    speech: speech, idleDelay: .milliseconds(25), pollDelay: .milliseconds(10))
}

@MainActor
private final class TestOnCallSpeech: OnCallSpeech {
  var prompts: [String] = []
  override func say(_ text: String) { prompts.append(text) }
  override func stop() {}
}
