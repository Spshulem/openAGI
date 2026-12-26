import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

final class FleetPR4ReplySpansTests: XCTestCase {
  func testWorkspaceMarkdownReplyBlocksPreservesNumbersAndPaths() {
    let md = """
    Overview:

    1. Ship docs

    2. Keep old branch
    """
    let blocks = WorkspaceMarkdownReplyBlocks.parse(md)
    XCTAssertEqual(blocks.map(\.blockPath), ["para:0", "list:0/item:0", "list:0/item:1"])
    XCTAssertEqual(blocks.map(\.itemNumber), [nil, 1, 2])
    XCTAssertEqual(blocks[2].text, "Keep old branch")
  }

  func testHubQueueItemDecodesOptionalReplySpansAndFormatsPreview() throws {
    let json = #"""
    {
      "requestId": "req_1",
      "text": "no",
      "state": "queued",
      "revision": 1,
      "replySpans": [
        { "messageId": "m1", "itemNumber": 2, "text": "Delete the old branch", "answer": "no, keep it" }
      ]
    }
    """#
    let item = try JSONDecoder().decode(HubQueueItem.self, from: Data(json.utf8))
    XCTAssertEqual(item.replySpans?.count, 1)
    XCTAssertEqual(
      ReplySpan.queuePreviewLabel(spans: item.replySpans ?? [], fallbackText: item.text),
      "↩ item 2 · \"no, keep it\""
    )
  }
}
