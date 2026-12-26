import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

final class PR4ReplySpansAndQueueTests: XCTestCase {
    func testMarkdownReplyBlocksPreserveSourceNumbersAndStablePaths() {
        let text = """
        Summary for acme/app:

        1. First item

        2. Second item

        3. Third item
        """
        let blocks = MarkdownParser.replyBlocks(from: text)
        XCTAssertEqual(blocks.first?.blockPath, "para:0")
        XCTAssertEqual(blocks.dropFirst().map(\.itemNumber), [1, 2, 3])
        XCTAssertEqual(blocks.dropFirst().map(\.blockPath), ["list:0/item:0", "list:0/item:1", "list:0/item:2"])
    }

    func testStackedQueueTrayCapsVisibleRowsAtThreeUntilExpanded() {
        let items = [1, 2, 3, 4, 5]
        XCTAssertEqual(ChatQueueBar.visibleItems(items, expanded: false), [1, 2, 3])
        XCTAssertEqual(ChatQueueBar.visibleItems(items, expanded: true), [1, 2, 3, 4, 5])
        XCTAssertEqual(ChatQueueBar.visibleItems([1, 2], expanded: false), [1, 2])
    }

    func testConversationMessageDecodesOptionalReplySpans() throws {
        let modern = #"""
        {
          "id": "msg_1", "role": "user", "text": "no", "at": "2026-12-26T00:00:00Z",
          "replySpans": [
            { "messageId": "msg_0", "blockPath": "list:0/item:1", "itemNumber": 2, "text": "Delete old branch", "answer": "no" }
          ]
        }
        """#
        let decoded = try ProtocolDecoder.json.decode(ConversationMessage.self, from: Data(modern.utf8))
        XCTAssertEqual(decoded.replySpans?.count, 1)
        XCTAssertEqual(decoded.replySpans?.first?.itemNumber, 2)
        XCTAssertEqual(decoded.replySpans?.first?.answer, "no")

        let legacy = #"{"id":"msg_2","role":"user","text":"hi","at":"2026-12-26T00:00:00Z"}"#
        let legacyDecoded = try ProtocolDecoder.json.decode(ConversationMessage.self, from: Data(legacy.utf8))
        XCTAssertNil(legacyDecoded.replySpans)
    }
}
