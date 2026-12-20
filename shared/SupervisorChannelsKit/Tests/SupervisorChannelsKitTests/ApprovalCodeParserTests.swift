import XCTest
@testable import SupervisorChannelsKit

final class ApprovalCodeParserTests: XCTestCase {
    func testExtractsMultipleApprovalCodesWithCleanLabelsAndBatchCommands() {
        let reply = """
        Neither app was submitted in this turn. The read-only checks with the existing release chats are awaiting confirmation:

        Say 'yes 12' to Send to Defense Chronicles App Setup, queued behind its active turn.
        Say 'yes 22' to Send to TileNews — App Store submission, queued behind its active turn.
        """
        let items = ApprovalCodeParser.extractAll(from: reply)
        XCTAssertEqual(items.count, 2)
        XCTAssertEqual(items[0].code, "12")
        XCTAssertEqual(items[0].label, "Defense Chronicles App Setup")
        XCTAssertEqual(items[1].code, "22")
        XCTAssertEqual(items[1].label, "TileNews — App Store submission")
        XCTAssertEqual(ApprovalCodeParser.approveAllCommand(for: items), "yes 12, yes 22")
        XCTAssertEqual(ApprovalCodeParser.cancelAllCommand(for: items), "no 12, no 22")
    }

    func testDeduplicatesRepeatedCodesAndSupportsCurlyQuotes() {
        let reply = "Say \u{2018}yes 42\u{2019} to merge PR #500. To confirm again, say \"yes 42\"."
        let items = ApprovalCodeParser.extractAll(from: reply)
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items[0].code, "42")
        XCTAssertEqual(items[0].label, "merge PR #500")
        XCTAssertEqual(ApprovalCodeParser.extractFirstCode(from: reply), "42")
    }

    func testReturnsEmptyWhenNoApprovalCodePresent() {
        XCTAssertTrue(ApprovalCodeParser.extractAll(from: "All checks passed.").isEmpty)
        XCTAssertNil(ApprovalCodeParser.extractFirstCode(from: "Say yes to proceed."))
        XCTAssertTrue(ApprovalCodeParser.extractAll(from: "Reply 'no 97' to cancel.").isEmpty)
    }

    func testExtractsWaitingOnAndInlineBacktickApprovalCodes() {
        let reply = """
        SEO content: held at the approval gate for `yes 85`.
        Say `yes 85` to unblock AI-SEO #12.
        Sales recut: the earlier recut message is still waiting on `yes 97`.
        """
        let items = ApprovalCodeParser.extractAll(from: reply)
        XCTAssertEqual(items.map(\.code), ["85", "97"])
        XCTAssertEqual(items[0].label, "unblock AI-SEO #12")
    }
}
