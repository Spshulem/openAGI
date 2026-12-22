import XCTest
@testable import OpenAGI

final class SupervisorUnifiedThreadTests: XCTestCase {
  func testMainFeedHidesInThreadOnlyAndDetailReplies() {
    let msgs = [
      SyncedSupervisorMessage(
        id: "m1",
        role: "user",
        text: "Ship BB Recorder",
        at: "2026-12-22T10:00:00Z",
        sourceName: "Mac",
        sourceNodeId: nil,
        attachments: nil,
        threadReplyCount: 3,
        threadLastReplyPreview: "Signed and uploaded",
        threadHasDetail: true
      ),
      SyncedSupervisorMessage(
        id: "m2",
        role: "assistant",
        text: "Started BB Recorder build.",
        at: "2026-12-22T10:01:00Z",
        sourceName: nil,
        sourceNodeId: nil,
        attachments: nil,
        replyToMessageId: "m1",
        threadRootId: "m1"
      ),
      SyncedSupervisorMessage(
        id: "m3",
        role: "assistant",
        text: "Detailed notarization log",
        at: "2026-12-22T10:01:01Z",
        sourceName: nil,
        sourceNodeId: nil,
        attachments: nil,
        replyToMessageId: "m2",
        threadRootId: "m1",
        inThreadOnly: true,
        threadDetail: true
      ),
      SyncedSupervisorMessage(
        id: "m4",
        role: "user",
        text: "Check icon too",
        at: "2026-12-22T10:05:00Z",
        sourceName: "iPhone",
        sourceNodeId: nil,
        attachments: nil,
        replyToMessageId: "m2",
        threadRootId: "m1",
        inThreadOnly: true
      )
    ]

    let index = SupervisorThreadIndex(messages: msgs)
    XCTAssertEqual(index.mainFeedMessages.map(\.id), ["m1", "m2"])
    XCTAssertEqual(index.effectiveReplyCount(for: msgs[0]), 3)
    XCTAssertEqual(index.latestReplyPreview(for: msgs[0]), "Check icon too")
    XCTAssertFalse(index.hasDetailOnlyReply(for: msgs[0]))

    let archivedRoot = SyncedSupervisorMessage(
      id: "old_root",
      role: "user",
      text: "Original archived ask",
      at: "2026-12-10T08:00:00Z",
      sourceName: "iPhone",
      sourceNodeId: nil,
      attachments: nil
    )
    let merged = index.threadMessages(for: "old_root", supplemental: [archivedRoot])
    XCTAssertEqual(merged.map(\.id), ["old_root"])
  }

  func testDetailOnlyRollupAndBuildMessagePayloadIncludesInThreadOnly() {
    let root = SyncedSupervisorMessage(
      id: "r1",
      role: "assistant",
      text: "Short headline.",
      at: "2026-12-22T11:00:00Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: nil,
      threadReplyCount: 1,
      threadHasDetail: true
    )
    let index = SupervisorThreadIndex(messages: [root])
    XCTAssertTrue(index.hasDetailOnlyReply(for: root))

    let payload = SharedSupervisorClient.buildMessagePayload(
      text: "In-thread follow-up",
      replyToMessageId: "r1",
      threadRootId: "r1",
      inThreadOnly: true
    )
    XCTAssertEqual(payload["replyToMessageId"] as? String, "r1")
    XCTAssertEqual(payload["threadRootId"] as? String, "r1")
    XCTAssertEqual(payload["inThreadOnly"] as? Bool, true)
  }

  func testFleetOwnerRequestEffectiveThreadRootIdFallback() throws {
    let json = """
    {"id":"req_1","messageId":"m_msg","rootMessageId":"m_root","summary":"BB Recorder","stage":"moving_forward"}
    """
    let req = try JSONDecoder().decode(FleetOwnerRequest.self, from: Data(json.utf8))
    XCTAssertEqual(req.effectiveThreadRootId, "m_root")
  }
}
