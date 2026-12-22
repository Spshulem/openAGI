import XCTest
@testable import OpenAGI

final class ChatThreadIndexTests: XCTestCase {
    func testConversationMessageDecodesLegacyAndNewThreadingFields() throws {
        let legacyJSON = """
        {"id":"m0","role":"user","text":"Hello","at":"2026-12-22T10:00:00Z"}
        """
        let legacy = try ProtocolDecoder.json.decode(ConversationMessage.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacy.inThreadOnly)
        XCTAssertNil(legacy.threadDetail)
        XCTAssertNil(legacy.threadReplyCount)

        let richJSON = """
        {
          "id":"m1",
          "role":"assistant",
          "text":"Concise update.",
          "at":"2026-12-22T10:01:00Z",
          "replyToMessageId":"m0",
          "threadRootId":"m0",
          "autoLinkedThread":true,
          "threadTitle":"BB Recorder",
          "threadRequestId":"req_bb",
          "threadReplyCount":2,
          "threadLastReplyAt":"2026-12-22T10:05:00Z",
          "threadLastReplyPreview":"Full logs attached",
          "threadHasDetail":true
        }
        """
        let rich = try ProtocolDecoder.json.decode(ConversationMessage.self, from: Data(richJSON.utf8))
        XCTAssertEqual(rich.autoLinkedThread, true)
        XCTAssertEqual(rich.threadTitle, "BB Recorder")
        XCTAssertEqual(rich.threadRequestId, "req_bb")
        XCTAssertEqual(rich.threadReplyCount, 2)
        XCTAssertEqual(rich.threadLastReplyPreview, "Full logs attached")
        XCTAssertEqual(rich.threadHasDetail, true)
    }

    func testChatThreadIndexFiltersMainFeedAndMergesRemoteArchivedTurns() {
        let t0 = Date(timeIntervalSince1970: 1_000)
        let root = ChatMessage(role: .user, text: "Publish BB Recorder", timestamp: t0, serverID: "m_root")
        var mainReply = ChatMessage(role: .assistant, text: "Started.", timestamp: t0.addingTimeInterval(10), serverID: "m_a1")
        mainReply.replyToMessageId = "m_root"
        mainReply.threadRootId = "m_root"
        var detail = ChatMessage(role: .assistant, text: "Long log", timestamp: t0.addingTimeInterval(11), serverID: "m_dtl")
        detail.replyToMessageId = "m_a1"
        detail.threadRootId = "m_root"
        detail.inThreadOnly = true
        detail.threadDetail = true

        var localOptimistic = ChatMessage(role: .user, text: "Check signing too", timestamp: t0.addingTimeInterval(30))
        localOptimistic.requestID = "ios-123"
        localOptimistic.threadRootId = "m_root"
        localOptimistic.inThreadOnly = true

        let index = ChatThreadIndex(messages: [root, mainReply, detail, localOptimistic])
        XCTAssertEqual(index.mainFeedMessages.map(\.serverID), ["m_root", "m_a1"])
        XCTAssertEqual(index.effectiveReplyCount(for: root), 3)

        let remoteArchived = ChatMessage(role: .assistant, text: "Earlier check", timestamp: t0.addingTimeInterval(5), serverID: "m_old")
        let merged = index.threadMessages(for: "m_root", remote: [root, remoteArchived])
        XCTAssertEqual(merged.first?.serverID, "m_root")
        XCTAssertTrue(merged.contains(where: { $0.serverID == "m_old" }))
        XCTAssertTrue(merged.contains(where: { $0.requestID == "ios-123" }))
    }

    func testSavedChatEntryAndQueuedMessageRoundTripWithThreading() throws {
        let entry = SavedChatEntry(
            id: UUID(),
            threadRootId: "m_root",
            replyToMessageId: "m_parent",
            replyToText: "Quoted preview",
            inThreadOnly: true,
            threadDetail: true,
            autoLinkedThread: true,
            threadTitle: "BB Recorder",
            threadRequestId: "req_bb",
            threadReplyCount: 4,
            threadLastReplyAt: "2026-12-22T12:00:00Z",
            threadLastReplyPreview: "Ready to ship",
            threadHasDetail: true,
            serverID: "m_1",
            role: "assistant",
            at: Date(timeIntervalSince1970: 2_000),
            text: "Details"
        )
        let decoded = try JSONDecoder().decode(SavedChatEntry.self, from: JSONEncoder().encode(entry))
        XCTAssertEqual(decoded.inThreadOnly, true)
        XCTAssertEqual(decoded.threadDetail, true)
        XCTAssertEqual(decoded.threadReplyCount, 4)

        let queued = SavedQueuedMessage(
            requestID: "req-q-1",
            text: "Reply in thread",
            attachments: [],
            focusedCardID: nil,
            pendingUpload: true,
            uploadAttempted: false,
            replyToMessageId: "m_1",
            threadRootId: "m_root",
            inThreadOnly: true
        )
        let decodedQ = try JSONDecoder().decode(SavedQueuedMessage.self, from: JSONEncoder().encode(queued))
        XCTAssertEqual(decodedQ.replyToMessageId, "m_1")
        XCTAssertEqual(decodedQ.threadRootId, "m_root")
        XCTAssertEqual(decodedQ.inThreadOnly, true)
    }
}
