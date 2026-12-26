import XCTest
@testable import OpenAGI

final class QuickAskAndOptimisticQueueTests: XCTestCase {
  func testReconcileRetiresSendingOnceMatchingUserTextLandsInTranscript() {
    let now = Date(timeIntervalSince1970: 1_796_742_000)
    let matchedSending = OptimisticAgentMessage(
      id: "opt-matched",
      text: "  Ship the quick ask fix  ",
      sentAt: now.addingTimeInterval(-4),
      status: .sending
    )
    let unmatchedSending = OptimisticAgentMessage(
      id: "opt-inflight",
      text: "still waiting for hub",
      sentAt: now.addingTimeInterval(-2),
      status: .sending
    )
    let emptySending = OptimisticAgentMessage(
      id: "opt-empty",
      text: "   ",
      sentAt: now.addingTimeInterval(-2),
      status: .sending
    )

    let hubMessages: [FleetConversationMessage] = [
      FleetConversationMessage(
        id: "m1",
        role: "user",
        text: "[OpenAGI supervisor] ship   the quick ask fix",
        at: "2026-12-08T14:56:17Z",
        actor: "You"
      ),
      FleetConversationMessage(
        id: "m2",
        role: "user",
        text: "   ",
        at: "2026-12-08T14:56:18Z",
        actor: "You"
      )
    ]

    let remaining = AgentChatOptimisticReconciler.reconcile(
      [matchedSending, unmatchedSending, emptySending],
      against: hubMessages,
      now: now
    )

    XCTAssertEqual(remaining.map(\.id), ["opt-inflight", "opt-empty"])
  }

  func testExpireStaleSendingFailsStuckItemsAfterMaxAge() {
    let now = Date(timeIntervalSince1970: 1_796_742_000)
    let staleSending = OptimisticAgentMessage(
      id: "opt-stale",
      text: "stuck message",
      sentAt: now.addingTimeInterval(-61),
      status: .sending
    )
    let freshSending = OptimisticAgentMessage(
      id: "opt-fresh",
      text: "recent message",
      sentAt: now.addingTimeInterval(-59),
      status: .sending
    )
    let oldQueued = OptimisticAgentMessage(
      id: "opt-queued",
      text: "queued message",
      sentAt: now.addingTimeInterval(-180),
      status: .queued("Queued behind active turn")
    )
    let oldSent = OptimisticAgentMessage(
      id: "opt-sent",
      text: "sent message",
      sentAt: now.addingTimeInterval(-180),
      status: .sent("Sent")
    )

    let result = AgentChatOptimisticReconciler.expireStaleSending(
      [staleSending, freshSending, oldQueued, oldSent],
      now: now,
      maxAge: 60,
      threadIsIdle: false
    )

    XCTAssertEqual(result.expiredIDs, ["opt-stale"])
    XCTAssertEqual(result.items.count, 4)
    XCTAssertEqual(result.items[0].status, .failed("Timed out while sending — tap Retry or Cancel."))
    XCTAssertEqual(result.items[1].status, .sending)
    XCTAssertEqual(result.items[2].status, .queued("Queued behind active turn"))
    XCTAssertEqual(result.items[3].status, .sent("Sent"))
  }

  func testExpireStaleSendingUsesShorter30sWindowWhenThreadIsIdle() {
    let now = Date(timeIntervalSince1970: 1_796_742_000)
    let staleWhenIdle = OptimisticAgentMessage(
      id: "opt-idle-stale",
      text: "stuck on idle thread",
      sentAt: now.addingTimeInterval(-31),
      status: .sending
    )
    let freshWhenIdle = OptimisticAgentMessage(
      id: "opt-idle-fresh",
      text: "still within 30s",
      sentAt: now.addingTimeInterval(-29),
      status: .sending
    )

    let result = AgentChatOptimisticReconciler.expireStaleSending(
      [staleWhenIdle, freshWhenIdle],
      now: now,
      maxAge: 60,
      threadIsIdle: true
    )

    XCTAssertEqual(result.expiredIDs, ["opt-idle-stale"])
    XCTAssertEqual(result.items[0].status, .failed("Timed out while sending — tap Retry or Cancel."))
    XCTAssertEqual(result.items[1].status, .sending)
  }

  func testClassifyNoteMarksTimeoutsAsFailedInsteadOfSent() {
    XCTAssertEqual(
      AgentChatOptimisticReconciler.classifyNote(FleetNote(text: "Request timed out waiting for hub.", isError: false)),
      .failed("Request timed out waiting for hub.")
    )
    XCTAssertEqual(
      AgentChatOptimisticReconciler.classifyNote(FleetNote(text: "Gateway timeout while forwarding reply", isError: false)),
      .failed("Gateway timeout while forwarding reply")
    )
    XCTAssertEqual(
      AgentChatOptimisticReconciler.classifyNote(FleetNote(text: "Queued behind active turn.", isError: false)),
      .queued("Queued behind active turn.")
    )
    XCTAssertEqual(
      AgentChatOptimisticReconciler.classifyNote(FleetNote(text: "Sent to the agent.", isError: false)),
      .sent("Sent to the agent.")
    )
  }

  @MainActor
  func testOverlayControllerIsEnabledDefaultsTrueAndRespectsSetEnabledFalse() {
    let defaults = UserDefaults.standard
    let key = OverlayController.enabledKey
    let previousValue = defaults.object(forKey: key)
    let previousExpanded = OverlayState.shared.expanded
    defer {
      if let previousValue {
        defaults.set(previousValue, forKey: key)
      } else {
        defaults.removeObject(forKey: key)
      }
      OverlayState.shared.expanded = previousExpanded
    }

    defaults.removeObject(forKey: key)
    XCTAssertTrue(OverlayController.isEnabled, "Quick Ask should default to enabled when unset")

    OverlayState.shared.expanded = true
    OverlayController.setEnabled(false)
    XCTAssertFalse(OverlayController.isEnabled)
    XCTAssertFalse(OverlayState.shared.expanded, "Disabling Quick Ask should collapse expanded state")

    OverlayController.shared.show()
    XCTAssertNotEqual(OverlayController.shared.panel?.isVisible, true, "show() must remain a no-op when Quick Ask is disabled")
  }

  func testChatSessionPathPreservesSessionAndRequestIds() {
    XCTAssertEqual(
      AppState.chatSessionPath(AppState.overlayTasksSessionId, requestId: "ask_123"),
      "/?tab=chat&session=overlay:user:main&request=ask_123"
    )
    XCTAssertEqual(
      AppState.chatSessionPath(AppState.overlaySupervisorSessionId, requestId: "ask_456"),
      "/?tab=chat&session=overlay:supervisor:main&request=ask_456"
    )
    XCTAssertEqual(
      AppState.chatSessionPath(AppState.overlayTasksSessionId, requestId: nil),
      "/?tab=chat&session=overlay:user:main"
    )
    XCTAssertEqual(
      AppState.chatSessionPath(AppState.overlayTasksSessionId, requestId: "   "),
      "/?tab=chat&session=overlay:user:main"
    )
    XCTAssertEqual(AppState.chatSessionPath(nil, requestId: "ask_123"), "/?tab=chat")
    XCTAssertEqual(AppState.chatSessionPath("   ", requestId: "ask_123"), "/?tab=chat")

    let trickySession = "overlay:a&b=c+d#e?f;g:main"
    let trickyRequest = "ask&1=2+3#4?5;6"
    let path = AppState.chatSessionPath(trickySession, requestId: trickyRequest)
    XCTAssertFalse(path.contains("+"), "literal '+' must be percent-encoded so URLSearchParams does not decode it as a space")
    XCTAssertFalse(path.contains("#"), "literal '#' must be percent-encoded so it does not truncate the query into a fragment")
    let comps = URLComponents(string: "http://127.0.0.1:43210" + path)
    let items = Dictionary(uniqueKeysWithValues: (comps?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
    XCTAssertEqual(items["tab"], "chat")
    XCTAssertEqual(items["session"], trickySession)
    XCTAssertEqual(items["request"], trickyRequest)
    XCTAssertEqual(comps?.queryItems?.count, 3)
  }
}
