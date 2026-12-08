import XCTest
@testable import OpenAGI

final class AgentChatOptimisticQueueTests: XCTestCase {
  func testClassifyNoteMapsErrorQueuedAndSent() {
    XCTAssertEqual(
      AgentChatOptimisticReconciler.classifyNote(FleetNote(text: "Couldn't reach hub", isError: true)),
      .failed("Couldn't reach hub")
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

  func testReconcileRetiresMatchingOwnerBubbleAndPreservesSendingOrFailed() {
    let now = Date(timeIntervalSince1970: 1_796_742_000)
    let optMatched = OptimisticAgentMessage(
      id: "o1",
      text: "what is the owner wording?",
      sentAt: now.addingTimeInterval(-10),
      status: .sent("Sent")
    )
    let optStillSending = OptimisticAgentMessage(
      id: "o2",
      text: "still in flight",
      sentAt: now.addingTimeInterval(-2),
      status: .sending
    )
    let optFailed = OptimisticAgentMessage(
      id: "o3",
      text: "failed send",
      sentAt: now.addingTimeInterval(-5),
      status: .failed("Timeout")
    )
    let optUnmatchedQueued = OptimisticAgentMessage(
      id: "o4",
      text: "do we have an answer here?",
      sentAt: now.addingTimeInterval(-4),
      status: .queued("Queued behind active turn")
    )

    let hubMessages: [FleetConversationMessage] = [
      FleetConversationMessage(
        id: "m1",
        role: "user",
        text: "[OpenAGI supervisor] what is the owner wording?",
        at: "2026-12-08T14:56:17Z",
        actor: "You"
      ),
      FleetConversationMessage(
        id: "m2",
        role: "assistant",
        text: "Before switching: their dictionary still applies.",
        at: "2026-12-08T14:57:00Z",
        actor: "claude · Paseo"
      )
    ]

    let remaining = AgentChatOptimisticReconciler.reconcile(
      [optMatched, optStillSending, optFailed, optUnmatchedQueued],
      against: hubMessages,
      now: now
    )
    XCTAssertEqual(remaining.map(\.id), ["o2", "o3", "o4"])
  }

  func testPollIntervalIsFastWhenActiveOrRecentlySentAndRelaxedWhenIdle() {
    let now = Date(timeIntervalSince1970: 1_796_742_000)
    XCTAssertEqual(
      AgentChatOptimisticReconciler.pollIntervalSeconds(
        isRunning: true,
        hasPendingOptimistic: false,
        isSendBusy: false,
        lastSendAt: nil,
        now: now
      ),
      3.0
    )
    XCTAssertEqual(
      AgentChatOptimisticReconciler.pollIntervalSeconds(
        isRunning: false,
        hasPendingOptimistic: true,
        isSendBusy: false,
        lastSendAt: nil,
        now: now
      ),
      3.0
    )
    XCTAssertEqual(
      AgentChatOptimisticReconciler.pollIntervalSeconds(
        isRunning: false,
        hasPendingOptimistic: false,
        isSendBusy: false,
        lastSendAt: now.addingTimeInterval(-30),
        now: now
      ),
      3.0
    )
    XCTAssertEqual(
      AgentChatOptimisticReconciler.pollIntervalSeconds(
        isRunning: false,
        hasPendingOptimistic: false,
        isSendBusy: false,
        lastSendAt: now.addingTimeInterval(-180),
        now: now
      ),
      15.0
    )
  }
}
