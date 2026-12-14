import Foundation
import Intents
import XCTest
@testable import OpenAGI

final class TrackCPerfDecisionsRetryVoiceTests: XCTestCase {

  // MARK: - 1. SyncedSupervisorMessage.isFailedTurn & triggeringPrompt

  func testIsFailedTurnMatchesStatusAndKnownErrorPrefixes() throws {
    let statusFailed = try JSONDecoder().decode(SyncedSupervisorMessage.self, from: Data("""
      {"id":"a1","role":"assistant","text":"Upstream timeout.","status":"failed"}
      """.utf8))
    XCTAssertTrue(statusFailed.isFailedTurn)

    let prefix1 = SyncedSupervisorMessage(
      id: "a2", role: "assistant",
      text: "I couldn't complete that request because the provider timed out.",
      at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil
    )
    XCTAssertTrue(prefix1.isFailedTurn)

    let prefix2 = SyncedSupervisorMessage(
      id: "a3", role: "assistant",
      text: "OpenAGI couldn’t complete that request right now.",
      at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil
    )
    XCTAssertTrue(prefix2.isFailedTurn)

    let prefix3 = SyncedSupervisorMessage(
      id: "a4", role: "assistant",
      text: "Supervisor could not complete that request: rate limit exceeded.",
      at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil
    )
    XCTAssertTrue(prefix3.isFailedTurn)

    let okAssistant = SyncedSupervisorMessage(
      id: "a5", role: "assistant",
      text: "All tests passed and the PR is ready.",
      at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil,
      status: "ok"
    )
    XCTAssertFalse(okAssistant.isFailedTurn)

    let userMirroringPrefix = SyncedSupervisorMessage(
      id: "u1", role: "user",
      text: "I couldn't complete that request myself, can you help?",
      at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil,
      status: "failed"
    )
    XCTAssertFalse(userMirroringPrefix.isFailedTurn)
  }

  func testTriggeringPromptResolvesByRequestIdThenPrecedingUserMessage() {
    let u1 = SyncedSupervisorMessage(
      id: "u1", role: "user", text: "Deploy staging build", at: nil,
      sourceName: nil, sourceNodeId: nil, attachments: nil, requestId: "req-1"
    )
    let u2 = SyncedSupervisorMessage(
      id: "u2", role: "user", text: "Check open PRs", at: nil,
      sourceName: nil, sourceNodeId: nil, attachments: nil, requestId: "req-2"
    )
    let failedParallel = SyncedSupervisorMessage(
      id: "a1", role: "assistant", text: "I couldn't complete that request.", at: nil,
      sourceName: nil, sourceNodeId: nil, attachments: nil, requestId: "req-1", status: "failed"
    )
    let failedSequential = SyncedSupervisorMessage(
      id: "a2", role: "assistant", text: "Supervisor could not complete that request.", at: nil,
      sourceName: nil, sourceNodeId: nil, attachments: nil
    )
    let transcript = [u1, u2, failedParallel, failedSequential]

    XCTAssertEqual(SyncedSupervisorMessage.triggeringPrompt(for: failedParallel, in: transcript), "Deploy staging build")
    XCTAssertEqual(SyncedSupervisorMessage.triggeringPrompt(for: failedSequential, in: transcript), "Check open PRs")
  }

  // MARK: - 2. Deterministic FleetConversation fallback IDs

  func testFleetConversationFallbackIDsAreDeterministicAndUniqueForDuplicates() throws {
    let payload = Data("""
      {"thread":{"key":"codex:t1","conversation":{"messages":[
        {"role":"user","text":"Run tests","at":"2026-10-14T10:00:00Z"},
        {"role":"assistant","text":"Running tests","at":"2026-10-14T10:00:05Z"},
        {"role":"assistant","text":"Running tests","at":"2026-10-14T10:00:05Z"}
      ]}}}
      """.utf8)

    let first = try XCTUnwrap(FleetThreadDetail.decodeResponse(payload)?.conversation)
    let second = try XCTUnwrap(FleetThreadDetail.decodeResponse(payload)?.conversation)

    XCTAssertEqual(first.messages.map(\.id), second.messages.map(\.id))
    XCTAssertEqual(Set(first.messages.map(\.id)).count, 3)
    XCTAssertFalse(first.messages[0].id.hasPrefix("#"), "deterministic fallback ID must not start with #")
    XCTAssertTrue(first.messages[0].id.hasPrefix("user|2026-10-14T10:00:00Z|"))
    XCTAssertTrue(first.messages[2].id.hasSuffix("#1"))

    // Verify mergingRefresh preserves older messages even when IDs came from fallback hashing.
    let older = try XCTUnwrap(FleetThreadDetail.decodeResponse(Data("""
      {"thread":{"key":"codex:t1","conversation":{"messages":[
        {"role":"user","text":"Earlier message","at":"2026-10-14T09:50:00Z"},
        {"role":"user","text":"Run tests","at":"2026-10-14T10:00:00Z"}
      ]}}}
      """.utf8))?.conversation)
    let combined = first.prepending(older)
    let merged = combined.mergingRefresh(second)
    XCTAssertEqual(merged.messages.count, 4)
    XCTAssertEqual(merged.messages.first?.text, "Earlier message")
  }

  // MARK: - 3. dedupedMessages preserving >40 messages on cap: nil

  func testDedupedMessagesPreservesMoreThan40MessagesWhenCapIsNil() {
    let raw = (1...55).map { idx in
      FleetConversationMessage(
        id: "m-\(idx)",
        role: idx.isMultiple(of: 2) ? "assistant" : "user",
        text: "Turn message \(idx)"
      )
    }

    let uncapped = SupervisorThreadInspectorView.dedupedMessages(raw, cap: nil)
    XCTAssertEqual(uncapped.count, 55)
    XCTAssertEqual(uncapped.first?.id, "m-1")
    XCTAssertEqual(uncapped.last?.id, "m-55")

    let capped = SupervisorThreadInspectorView.dedupedMessages(raw, cap: 40)
    XCTAssertEqual(capped.count, 40)
    XCTAssertEqual(capped.first?.id, "m-16")
    XCTAssertEqual(capped.last?.id, "m-55")
  }

  // MARK: - 4. FleetConsumer silent poll & decide percent-encoding + inFlightOption

  @MainActor
  func testRecentTranscriptSurvivesRelaunchAndHub503() async throws {
    let suite = "recent-test-" + UUID().uuidString
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    defaults.set("paseo:s1", forKey: "workspace.recentSessionKeys")
    let body = Data(#"{"thread":{"key":"paseo:s1","conversation":{"messages":[{"id":"m","role":"user","text":"Cached"}]}}}"#.utf8)
    let first = FleetConsumer(fetchDetail: { req in
      (body, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }, recentDefaults: defaults)
    await first.loadDetail("paseo:s1")
    let offline = FleetConsumer(fetchState: { req in
      (Data(), HTTPURLResponse(url: req.url!, statusCode: 503, httpVersion: nil, headerFields: nil)!)
    }, recentDefaults: defaults)
    offline.restoreRecentDetails(["paseo:s1"])
    XCTAssertEqual(offline.details["paseo:s1"]?.conversation?.messages.first?.text, "Cached")
    await offline.refresh()
    XCTAssertEqual(offline.details["paseo:s1"]?.conversation?.messages.first?.text, "Cached")
  }

  @MainActor
  func testOpeningCachedDetailDoesNotToggleLoading() async {
    let body = Data("""
      {"thread":{"key":"paseo:s1","conversation":{"messages":[
        {"id":"m1","role":"user","text":"Hi"},
        {"id":"m2","role":"assistant","text":"Hello"}
      ]}}}
      """.utf8)
    var sawLoadingDuringSilentPoll = false
    var callCount = 0
    var consumerRef: FleetConsumer?

    let consumer = FleetConsumer(fetchDetail: { req in
      callCount += 1
      if callCount == 2 {
        sawLoadingDuringSilentPoll = await MainActor.run {
          consumerRef?.detailLoading.contains("paseo:s1") ?? false
        }
      }
      return (body, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    })
    consumerRef = consumer

    await consumer.loadDetail("paseo:s1")
    XCTAssertEqual(consumer.details["paseo:s1"]?.conversation?.messages.count, 2)

    await consumer.loadDetail("paseo:s1", silent: false)
    XCTAssertFalse(sawLoadingDuringSilentPoll, "opening a cached conversation must not hide it behind a loading indicator")
    XCTAssertFalse(consumer.detailLoading.contains("paseo:s1"))
  }

  @MainActor
  func testDecidePercentEncodesQuestionIdAndTracksInFlightOption() async throws {
    let q = try JSONDecoder().decode(FleetQuestion.self, from: Data("""
      {"id":"q:special/id","title":"Ship?","options":["Approve","Reject"]}
      """.utf8))
    var capturedPath: String?
    var observedInFlightOption: String?
    var consumerRef: FleetConsumer?

    let consumer = FleetConsumer(
      send: { req in
        capturedPath = req.url?.path(percentEncoded: true)
        observedInFlightOption = await MainActor.run {
          consumerRef?.inFlightOption[q.id]
        }
        let resp = Data(#"{"delivery":{"status":"sent"},"state":{"enabled":true,"questions":[],"threads":[]}}"#.utf8)
        return (resp, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
      },
      fetchState: { req in
        (Data(#"{"enabled":true,"questions":[],"threads":[]}"#.utf8),
         HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
      }
    )
    consumerRef = consumer

    await consumer.answer(q, option: "Approve")
    XCTAssertEqual(observedInFlightOption, "Approve")
    XCTAssertNil(consumer.inFlightOption[q.id], "inFlightOption clears after request completes")
    XCTAssertEqual(capturedPath, "/fleet/api/questions/q%3Aspecial%2Fid")
  }

  // MARK: - 5. VoiceSession error classification & On-Call Focus/Tray checks

  @MainActor
  func testVoiceSessionClassifiesErrorFramesAndNonNormalEndCodesAsErrors() async throws {
    for code in ["budget", "voice_cap", "no_key", "upstream", "unavailable", "gesture", "revoked"] {
      XCTAssertTrue(VoiceSession.isErrorEndCode(code), "expected \(code) to be classified as error")
    }
    XCTAssertFalse(VoiceSession.isErrorEndCode(nil))
    XCTAssertFalse(VoiceSession.isErrorEndCode("idle"))
    XCTAssertFalse(VoiceSession.isErrorEndCode("client_stop"))

    // Verify server "error" frame sets voice.error (not voice.notice).
    let socket1 = TrackCStubVoiceSocket()
    let voice1 = VoiceSession(
      audio: TrackCStubVoiceAudio(),
      connection: { try VoiceConnection(base: "https://hub.example.test", token: "tok_1234567890123456") },
      microphoneAccess: { true },
      makeSocket: { _ in socket1 }
    )
    voice1.startHandsFree(focus: VoiceFocus())
    socket1.push(.string(#"{"type":"ready"}"#))
    socket1.push(.string(#"{"type":"error","message":"OpenAI realtime key missing"}"#))
    try await waitUntil { voice1.error == "OpenAI realtime key missing" }
    XCTAssertNil(voice1.notice)
    voice1.stop(sendControl: false)

    // Verify non-normal "end" frame sets voice.error (not voice.notice).
    let socket2 = TrackCStubVoiceSocket()
    let voice2 = VoiceSession(
      audio: TrackCStubVoiceAudio(),
      connection: { try VoiceConnection(base: "https://hub.example.test", token: "tok_1234567890123456") },
      microphoneAccess: { true },
      makeSocket: { _ in socket2 }
    )
    voice2.startHandsFree(focus: VoiceFocus())
    socket2.push(.string(#"{"type":"ready"}"#))
    socket2.push(.string(#"{"type":"end","code":"no_key","reason":"Voice requires an OpenAI API key."}"#))
    try await waitUntil { voice2.error == "Voice requires an OpenAI API key." && voice2.phase == .idle }
    XCTAssertNil(voice2.notice)

    // Verify normal "end" frame sets voice.notice (not voice.error).
    let socket3 = TrackCStubVoiceSocket()
    let voice3 = VoiceSession(
      audio: TrackCStubVoiceAudio(),
      connection: { try VoiceConnection(base: "https://hub.example.test", token: "tok_1234567890123456") },
      microphoneAccess: { true },
      makeSocket: { _ in socket3 }
    )
    voice3.startHandsFree(focus: VoiceFocus())
    socket3.push(.string(#"{"type":"ready"}"#))
    socket3.push(.string(#"{"type":"end","code":"idle","reason":"Ended due to inactivity."}"#))
    try await waitUntil { voice3.notice == "Ended due to inactivity." && voice3.phase == .idle }
    XCTAssertNil(voice3.error)
  }

  func testOnCallTrayStaysVisibleOnVoiceErrorAndFocusAllowsNotDetermined() {
    XCTAssertTrue(SupervisorActiveOnCallTray.shouldShowTray(enabled: false, voiceActive: false, hasError: true))
    XCTAssertFalse(SupervisorActiveOnCallTray.shouldShowTray(enabled: false, voiceActive: false, hasError: false))

    XCTAssertTrue(SupervisorOnCall.focusStatusAllowsSpeech(authorizationStatus: .notDetermined, isFocused: nil))
    XCTAssertTrue(SupervisorOnCall.focusStatusAllowsSpeech(authorizationStatus: .authorized, isFocused: false))
    XCTAssertFalse(SupervisorOnCall.focusStatusAllowsSpeech(authorizationStatus: .authorized, isFocused: true))
    XCTAssertFalse(SupervisorOnCall.focusStatusAllowsSpeech(authorizationStatus: .denied, isFocused: false))
  }

  @MainActor
  private func waitUntil(timeout: TimeInterval = 2, _ condition: @escaping @MainActor () -> Bool) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
      if Date() >= deadline {
        XCTFail("Timed out waiting for condition")
        return
      }
      try await Task.sleep(nanoseconds: 20_000_000)
    }
  }
}

@MainActor
private final class TrackCStubVoiceSocket: VoiceSocket {
  var response: URLResponse? = nil
  private var queued: [Result<URLSessionWebSocketTask.Message, Error>] = []
  private var waiter: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?

  func resume() {}
  func send(_ message: URLSessionWebSocketTask.Message) async throws {}

  func receive() async throws -> URLSessionWebSocketTask.Message {
    if !queued.isEmpty {
      return try queued.removeFirst().get()
    }
    return try await withCheckedThrowingContinuation { cont in
      waiter = cont
    }
  }

  func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    if let waiter {
      self.waiter = nil
      waiter.resume(throwing: CancellationError())
    }
  }

  func push(_ message: URLSessionWebSocketTask.Message) {
    if let waiter {
      self.waiter = nil
      waiter.resume(returning: message)
    } else {
      queued.append(.success(message))
    }
  }
}

private final class TrackCStubVoiceAudio: VoiceAudioDevice {
  var onDrained: () -> Void = {}
  var onFailure: () -> Void = {}
  var drained: Bool { true }
  var echoCancellationEnabled: Bool { true }
  func startCapture(onPCM: @escaping () -> Void) throws {}
  func startCapture(echoCancelled: Bool, onPCM: @escaping () -> Void) throws {}
  func drainCapturedPCM(stopping: Bool) -> [Data] { [] }
  func beginReply() {}
  func play(_ pcm: Data) throws {}
  func finishReply(itemId: String?, audioMs: Double?) {}
  func playbackAcknowledgements() -> [VoiceControl] { [] }
  func interrupt() -> Int { 0 }
  func stop() {}
}
