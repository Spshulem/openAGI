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

  func testLocalKeywordMatcherNormalizesWordBoundariesAndDeduplicates() {
    var matcher = LocalKeywordMatcher(rawKeywords: "Open AGI, supervisor", cooldown: 5.0)
    let t0 = Date(timeIntervalSince1970: 1_000)
    XCTAssertNil(matcher.match(transcript: "listening to a podcast about agility", now: t0))
    XCTAssertEqual(matcher.match(transcript: "hey Open AGI! what is waiting?", now: t0), "open agi")
    // Partial transcript continuation within cooldown must not re-fire.
    XCTAssertNil(matcher.match(transcript: "hey Open AGI what is waiting supervisor", now: t0.addingTimeInterval(1)))
    // Stale words from during cooldown must not re-fire later when unrelated words appear.
    XCTAssertNil(matcher.match(transcript: "hey Open AGI what is waiting supervisor check PR", now: t0.addingTimeInterval(6)))
    // Fresh wake keyword spoken after cooldown triggers cleanly.
    XCTAssertEqual(matcher.match(transcript: "hey Open AGI what is waiting supervisor check PR supervisor", now: t0.addingTimeInterval(6)), "supervisor")
  }

  func testHandsFreeTimeoutReturnsToStandbyAndAutoListensAfterSpokenAlert() async throws {
    let fixture = OnCallFixture(
      handsFreeSilenceTimeout: .milliseconds(60),
      autoListenAfterAlert: true
    )
    fixture.focusAllowsSpeech = true
    let q = try question("pr-452")
    fixture.questions = [q]
    fixture.items = [try item("pr-452", seq: 1)]
    let call = fixture.call
    defer { call.end() }

    call.start()
    call.setAlertMode(.speak)
    call.outreachChanged()
    try await waitUntil { fixture.speech.prompts.count == 1 }
    XCTAssertEqual(call.status, "Speaking")

    // Finishing the spoken alert automatically opens hands-free listening focused on that decision.
    fixture.speech.onDone(true)
    try await waitUntil { fixture.sockets.count == 1 && fixture.sockets[0].types == ["start"] }
    XCTAssertTrue(call.voice.handsFree)
    XCTAssertEqual(fixture.lastConnectionMode, "handsfree")
    let socket = try XCTUnwrap(fixture.sockets.first)
    socket.push(.string(#"{"type":"ready"}"#))
    try await waitUntil { call.status == "Hands-Free" }
    XCTAssertTrue(fixture.audio.capturing)

    // Back-and-forth turn: reply plays, drains, then silence window closes socket back to zero-token Standby.
    socket.push(.data(Data(repeating: 1, count: 2400)))
    try await waitUntil { call.status == "Speaking" }
    socket.push(.string(#"{"type":"reply.done","text":"Shipped it.","itemId":"hf_1","audioMs":80}"#))
    fixture.audio.drained = true
    fixture.audio.onDrained()
    try await waitUntil { call.status == "Hands-Free" }

    // After silence timeout elapses with no new speech, socket closes and returns to Standby.
    try await waitUntil { call.status == "Standby" && socket.closed }
    XCTAssertFalse(call.voice.handsFree)
    XCTAssertFalse(fixture.audio.capturing)
  }

  func testCallAwareAllDayModeDefersDuringAnotherCallResumesAfterUnlockAndRearmsLocalWakeWord() async throws {
    let detector = TestLocalKeywordDetector()
    var onExternalCall = false
    let fixture = OnCallFixture(
      isOtherAppUsingMic: { _ in onExternalCall },
      keywordDetector: detector,
      handsFreeSilenceTimeout: .milliseconds(50),
      stayOnAllDay: true,
      wakeWordEnabled: true,
      wakeKeywords: "open agi, supervisor"
    )
    let call = fixture.call
    defer { call.end() }
    let lock = NotificationCenter()
    let workspace = NotificationCenter()
    call.observeSession(workspace: workspace, lockCenter: lock)

    call.start()
    try await waitUntil { detector.isRunning && call.status == "Wake Word" }

    // Joining a Zoom/Meet call pauses local wake word and shows Busy (on a call).
    onExternalCall = true
    call.refreshCallState()
    XCTAssertTrue(call.busyOnCall)
    XCTAssertEqual(call.status, "Busy (on a call)")
    XCTAssertFalse(detector.isRunning)

    // Ending the call restores local wake word automatically.
    onExternalCall = false
    call.refreshCallState()
    try await waitUntil { !call.busyOnCall && detector.isRunning && call.status == "Wake Word" }

    // Hearing the local wake keyword starts hands-free with gesture "wake", then re-arms after silence.
    detector.trigger("open agi")
    try await waitUntil { fixture.sockets.count == 1 && fixture.sockets[0].types == ["start"] }
    XCTAssertFalse(detector.isRunning)
    let startFrame = try XCTUnwrap(fixture.sockets[0].messages.first)
    if case .string(let text) = startFrame {
      XCTAssertTrue(text.contains(#""gesture":"wake""#))
      XCTAssertTrue(text.contains(#""mode":"handsfree""#))
    } else {
      XCTFail("Expected JSON start frame")
    }
    fixture.sockets[0].push(.string(#"{"type":"ready"}"#))
    try await waitUntil { call.status == "Hands-Free" }
    try await waitUntil { call.status == "Wake Word" && detector.isRunning }

    // Screen lock pauses; unlock auto-resumes in All-Day mode.
    lock.post(name: .init("com.apple.screenIsLocked"), object: nil)
    XCTAssertTrue(call.muted)
    XCTAssertFalse(detector.isRunning)
    lock.post(name: .init("com.apple.screenIsUnlocked"), object: nil)
    try await waitUntil { !call.muted && detector.isRunning && call.status == "Wake Word" }

    // Explicit manual mute must NOT be overridden by unlock.
    call.toggleMute()
    XCTAssertTrue(call.muted)
    lock.post(name: .init("com.apple.screenIsLocked"), object: nil)
    lock.post(name: .init("com.apple.screenIsUnlocked"), object: nil)
    XCTAssertTrue(call.muted, "Manual mute must remain muted after unlock")
  }

  func testHandsFreeBargeReportsPlayedMsKeepsSelfCapturingAndIgnoresStalePTTRelease() async throws {
    var observedSelfCapturing: [Bool] = []
    let detector = TestLocalKeywordDetector()
    let fixture = OnCallFixture(
      isOtherAppUsingMic: { selfCap in
        observedSelfCapturing.append(selfCap)
        return false
      },
      keywordDetector: detector,
      handsFreeSilenceTimeout: .milliseconds(250),
      stayOnAllDay: true,
      wakeWordEnabled: true
    )
    fixture.focusAllowsSpeech = true
    let q = try question("pr-456")
    fixture.questions = [q]
    fixture.items = [try item("pr-456", seq: 1)]
    let call = fixture.call
    defer { call.end() }

    call.start()
    try await waitUntil { detector.isRunning && call.status == "Wake Word" }

    // Canceling a spoken alert via setAlertMode must immediately re-arm local wake word.
    call.setAlertMode(.speak)
    call.outreachChanged()
    try await waitUntil { fixture.speech.prompts.count == 1 && call.status == "Speaking" }
    XCTAssertFalse(detector.isRunning)
    call.setAlertMode(.ping)
    try await waitUntil { detector.isRunning && call.status == "Wake Word" }

    // Start hands-free and verify stale PTT release cannot overwrite live hands-free state.
    call.toggleHandsFree()
    try await waitUntil { fixture.sockets.count == 1 && fixture.sockets[0].types == ["start"] }
    let socket = try XCTUnwrap(fixture.sockets.first)
    socket.push(.string(#"{"type":"ready"}"#))
    try await waitUntil { call.status == "Hands-Free" }
    call.release(.hotkey)
    XCTAssertEqual(call.status, "Hands-Free")
    XCTAssertTrue(call.voice.handsFree)

    // During waiting & replying, selfCapturing must remain true so fallback mic detection never trips Busy.
    socket.push(.string(#"{"type":"transcript","text":"Check status"}"#))
    try await waitUntil { call.status == "Thinking" }
    observedSelfCapturing.removeAll()
    call.refreshCallState()
    XCTAssertEqual(observedSelfCapturing.last, true)

    socket.push(.data(Data(repeating: 2, count: 2400)))
    try await waitUntil { call.status == "Speaking" }
    observedSelfCapturing.removeAll()
    call.refreshCallState()
    XCTAssertEqual(observedSelfCapturing.last, true)

    // Speaking over a hands-free reply must report playedMs via a barge control frame.
    socket.push(.string(#"{"type":"speech_started"}"#))
    try await waitUntil { socket.types.contains("barge") }
    let bargeFrame = socket.messages.compactMap { msg -> String? in
      if case .string(let text) = msg, text.contains(#""type":"barge""#) { return text }
      return nil
    }.first
    XCTAssertNotNil(bargeFrame)
    XCTAssertTrue(bargeFrame?.contains("playedMs") == true)
    socket.push(.string(#"{"type":"barged"}"#))
    try await waitUntil { call.status == "Hands-Free" }
  }

  func testRound2RegressionsLateTranscriptStandbyPTTToHandsFreeWakeGuardAndInterruptedAlertReplay() async throws {
    var onExternalCall = false
    let detector = TestLocalKeywordDetector()
    let fixture = OnCallFixture(
      isOtherAppUsingMic: { _ in onExternalCall },
      keywordDetector: detector,
      handsFreeSilenceTimeout: .milliseconds(350),
      stayOnAllDay: true,
      wakeWordEnabled: true
    )
    fixture.focusAllowsSpeech = true
    let q = try question("pr-456-replay")
    fixture.questions = [q]
    fixture.items = [try item("pr-456-replay", seq: 1)]
    let call = fixture.call
    defer { call.end() }

    call.start()
    try await waitUntil { detector.isRunning && call.status == "Wake Word" }

    // 1. Spoken alert interrupted by an incoming Zoom/Meet call must replay once the call ends.
    call.setAlertMode(.speak)
    call.outreachChanged()
    try await waitUntil { fixture.speech.prompts.count == 1 && call.status == "Speaking" }
    onExternalCall = true
    call.refreshCallState()
    XCTAssertTrue(call.busyOnCall)
    XCTAssertEqual(call.status, "Busy (on a call)")
    XCTAssertFalse(call.speakingAlert)

    onExternalCall = false
    call.refreshCallState()
    try await waitUntil { fixture.speech.prompts.count == 2 && call.status == "Speaking" }
    call.setAlertMode(.off)
    try await waitUntil { detector.isRunning && call.status == "Wake Word" }

    // 2. Switching from active PTT to Hands-Free must never leave local wake word running alongside live voice.
    call.press(.mic)
    try await waitUntil { fixture.sockets.count == 1 }
    call.toggleHandsFree()
    try await waitUntil { fixture.sockets.count == 2 && fixture.sockets[1].types == ["start"] }
    let hfSocket = fixture.sockets[1]
    hfSocket.push(.string(#"{"type":"ready"}"#))
    try await waitUntil { call.status == "Hands-Free" }
    XCTAssertFalse(detector.isRunning, "Wake word must never run alongside an active hands-free session")

    // 3. A late transcript arriving AFTER reply audio finishes draining must NOT cancel standby or reopen .waiting.
    hfSocket.push(.data(Data(repeating: 3, count: 2400)))
    try await waitUntil { call.status == "Speaking" }
    hfSocket.push(.string(#"{"type":"reply.done","text":"Done.","itemId":"hf_late","audioMs":80}"#))
    fixture.audio.drained = true
    fixture.audio.onDrained()
    try await waitUntil { call.status == "Hands-Free" }
    hfSocket.push(.string(#"{"type":"transcript","text":"Late transcript after playback"}"#))
    try await waitUntil { call.voice.transcript == "Late transcript after playback" }
    XCTAssertNotEqual(call.status, "Thinking", "Late transcript must not switch phase back to Thinking/.waiting")
    // Standby timer must still fire cleanly and re-arm local wake word.
    try await waitUntil { call.status == "Wake Word" && hfSocket.closed && detector.isRunning }
  }

  func testRound3RegressionsEchoCancelledHandsFreeFallbackGateAndWaitingTurnBarge() async throws {
    let fixture = OnCallFixture(handsFreeSilenceTimeout: .seconds(5))
    let call = fixture.call
    defer { call.end() }

    call.start()
    call.toggleHandsFree()
    try await waitUntil { fixture.sockets.count == 1 && fixture.sockets[0].types == ["start"] }
    let socket = try XCTUnwrap(fixture.sockets.first)
    socket.push(.string(#"{"type":"ready"}"#))
    try await waitUntil { call.status == "Hands-Free" }
    XCTAssertTrue(fixture.audio.lastRequestedEchoCancellation, "Hands-free capture must request duplex echo cancellation")

    // 1. Speaking while a previous turn is still .waiting (before playback starts) must send barge.
    socket.push(.string(#"{"type":"transcript","text":"Run a slow tool"}"#))
    try await waitUntil { call.status == "Thinking" }
    socket.push(.string(#"{"type":"speech_started"}"#))
    try await waitUntil { socket.types.contains("barge") }
    socket.push(.string(#"{"type":"barged"}"#))
    try await waitUntil { call.status == "Hands-Free" }

    // 2. When AEC is unavailable (fallback), mic PCM captured during reply playback must be dropped instead of uploaded.
    fixture.audio.echoCancellationEnabled = false
    socket.push(.data(Data(repeating: 4, count: 2400)))
    try await waitUntil { call.status == "Speaking" }
    let pcmBefore = socket.types.filter { $0 == "pcm" }.count
    fixture.audio.pendingPCM = [Data(repeating: 9, count: 480)]
    fixture.audio.onPCM?()
    try await Task.sleep(for: .milliseconds(25))
    XCTAssertEqual(socket.types.filter { $0 == "pcm" }.count, pcmBefore, "Un-cancelled playback must not upload mic echo")
    XCTAssertTrue(fixture.audio.pendingPCM.isEmpty)
  }

  func testRound4RegressionSlowToolAfterSpokenLeadInHoldsStandbyUntilFinalReplyDrains() async throws {
    let fixture = OnCallFixture(handsFreeSilenceTimeout: .milliseconds(120))
    let call = fixture.call
    defer { call.end() }

    call.start()
    call.toggleHandsFree()
    try await waitUntil { fixture.sockets.count == 1 && fixture.sockets[0].types == ["start"] }
    let socket = try XCTUnwrap(fixture.sockets.first)
    socket.push(.string(#"{"type":"ready"}"#))
    try await waitUntil { call.status == "Hands-Free" }

    // Lead-in audio + reply.done flagged with hasToolCalls: true + slow tool (> standby timeout).
    socket.push(.data(Data(repeating: 5, count: 2400)))
    try await waitUntil { call.status == "Speaking" }
    socket.push(.string(#"{"type":"reply.done","text":"Checking that now.","itemId":"lead_1","audioMs":80,"hasToolCalls":true}"#))
    fixture.audio.drained = true
    fixture.audio.onDrained()
    try await waitUntil { call.status == "Thinking" }
    socket.push(.string(#"{"type":"tool","name":"fleet_search","status":"running"}"#))

    // Wait past the 120ms silence timeout — must stay connected in Thinking instead of disconnecting to Standby!
    try await Task.sleep(for: .milliseconds(250))
    XCTAssertEqual(call.status, "Thinking")
    XCTAssertFalse(socket.closed)

    // Tool finishes and final spoken answer drains -> now standby timer arms and disconnects cleanly.
    socket.push(.string(#"{"type":"tool","name":"fleet_search","status":"done"}"#))
    socket.push(.data(Data(repeating: 6, count: 2400)))
    try await waitUntil { call.status == "Speaking" }
    socket.push(.string(#"{"type":"reply.done","text":"All checks are green.","itemId":"final_1","audioMs":80}"#))
    fixture.audio.drained = true
    fixture.audio.onDrained()
    try await waitUntil { call.status == "Hands-Free" }
    try await waitUntil { call.status == "Standby" && socket.closed }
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
  var lastConnectionMode: String?
  var items: [OutreachItem] = []
  var questions: [FleetQuestion] = []
  var pings: [String] = []
  var lastCursor = 0
  var permissionGranted = true
  var focusAllowsSpeech = false
  var quiet = false
  private let isOtherAppUsingMic: (Bool) -> Bool
  private let keywordDetector: (any LocalKeywordDetector)?
  private let handsFreeSilenceTimeout: Duration
  private let stayOnAllDay: Bool
  private let autoListenAfterAlert: Bool
  private let wakeWordEnabled: Bool
  private let wakeKeywords: String

  init(
    isOtherAppUsingMic: @escaping (Bool) -> Bool = { _ in false },
    keywordDetector: (any LocalKeywordDetector)? = nil,
    handsFreeSilenceTimeout: Duration = .seconds(30),
    stayOnAllDay: Bool = false,
    autoListenAfterAlert: Bool = false,
    wakeWordEnabled: Bool = false,
    wakeKeywords: String = LocalKeywordMatcher.defaultKeywords
  ) {
    self.isOtherAppUsingMic = isOtherAppUsingMic
    self.keywordDetector = keywordDetector
    self.handsFreeSilenceTimeout = handsFreeSilenceTimeout
    self.stayOnAllDay = stayOnAllDay
    self.autoListenAfterAlert = autoListenAfterAlert
    self.wakeWordEnabled = wakeWordEnabled
    self.wakeKeywords = wakeKeywords
  }

  lazy var call = SupervisorOnCall(
    voice: VoiceSession(audio: audio,
      connection: { try VoiceConnection(base: "https://fixture.invalid", token: "test-daemon-token-1234") },
      microphoneAccess: { [weak self] in self?.permissionGranted ?? false },
      makeSocket: { [unowned self] config in
        lastConnectionMode = URLComponents(url: config.url, resolvingAgainstBaseURL: false)?
          .queryItems?.first(where: { $0.name == "mode" })?.value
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
    speech: speech,
    isOtherAppUsingMic: isOtherAppUsingMic,
    keywordDetector: keywordDetector,
    idleDelay: .milliseconds(25),
    pollDelay: .milliseconds(10),
    callPollDelay: .seconds(60),
    handsFreeSilenceTimeout: handsFreeSilenceTimeout,
    stayOnAllDay: stayOnAllDay,
    autoListenAfterAlert: autoListenAfterAlert,
    wakeWordEnabled: wakeWordEnabled,
    wakeKeywords: wakeKeywords)
}

@MainActor
private final class TestLocalKeywordDetector: LocalKeywordDetector {
  private(set) var isRunning = false
  private(set) var lastKeywords: [String] = []
  var onKeyword: ((String) -> Void)?
  var onError: ((String) -> Void)?

  func start(keywords: [String]) async -> Bool {
    lastKeywords = keywords
    isRunning = true
    return true
  }

  func stop() {
    isRunning = false
  }

  func trigger(_ keyword: String) {
    isRunning = false
    onKeyword?(keyword)
  }
}

@MainActor
private final class TestOnCallSpeech: OnCallSpeech {
  var prompts: [String] = []
  override func say(_ text: String) { prompts.append(text) }
  override func stop() {}
}
