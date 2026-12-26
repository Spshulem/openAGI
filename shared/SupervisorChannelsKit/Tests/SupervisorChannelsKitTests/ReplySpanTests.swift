import XCTest
@testable import SupervisorChannelsKit

final class ReplySpanTests: XCTestCase {
    func testPlainTextFallbackPreservesNumberedQuotesAndAnswers() {
        let spans = [
            ReplySpan(messageId: "m1", blockPath: "list:0/item:0", itemNumber: 1, text: "Merge the docs PR", answer: "yes"),
            ReplySpan(messageId: "m1", blockPath: "list:0/item:1", itemNumber: 2, text: "Delete the old branch", answer: "no")
        ]
        let formatted = ReplySpan.formatPlainTextFallback(spans: spans, trailingText: "Send summary after.")
        XCTAssertEqual(
            formatted,
            "> 1. Merge the docs PR\nyes\n\n> 2. Delete the old branch\nno\n\nSend summary after."
        )
    }

    func testQueuePreviewLabelHandlesSingleAndMultipleSpans() {
        let single = ReplySpan(messageId: "m1", blockPath: "list:0/item:1", itemNumber: 2, text: "Delete the old branch", answer: "no, keep it")
        XCTAssertEqual(ReplySpan.queuePreviewLabel(spans: [single], fallbackText: ""), "↩ item 2 · \"no, keep it\"")

        let second = ReplySpan(messageId: "m1", blockPath: "list:0/item:2", itemNumber: 3, text: "Update docs", answer: "yes")
        XCTAssertEqual(ReplySpan.queuePreviewLabel(spans: [single, second], fallbackText: ""), "↩ item 2 +1 · \"no, keep it\"")

        XCTAssertEqual(ReplySpan.queuePreviewLabel(spans: [], fallbackText: "Follow up later"), "Follow up later")
    }

    func testCodableRoundTripAndBounds() throws {
        let longText = String(repeating: "a", count: 800)
        let span = ReplySpan(messageId: "m9", blockPath: "para:2", text: longText, answer: "ok", questionId: "q_1", itemId: "i_2")
        XCTAssertEqual(span.text.count, ReplySpan.maxTextLength)

        let data = try JSONEncoder().encode(span)
        let decoded = try JSONDecoder().decode(ReplySpan.self, from: data)
        XCTAssertEqual(decoded, span)
        XCTAssertEqual(decoded.questionId, "q_1")
        XCTAssertEqual(decoded.itemId, "i_2")
    }
}
