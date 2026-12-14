import XCTest
@testable import OpenAGI

final class ChatLayoutRulesTests: XCTestCase {
    func testPreviewFollowsMessageThroughAppendDrainAndSendNowReordering() {
        let a = UUID(), b = UUID(), c = UUID(), d = UUID()
        XCTAssertEqual(ChatQueuePaging.selection(nil, from: [], to: [a, b]), a)
        XCTAssertEqual(ChatQueuePaging.selection(b, from: [a, b], to: [a, b, c]), b)
        XCTAssertEqual(ChatQueuePaging.selection(b, from: [a, b, c], to: [b, c]), b)
        XCTAssertEqual(ChatQueuePaging.selection(b, from: [b, c], to: [c, b, d]), b)
        XCTAssertEqual(ChatQueuePaging.selection(b, from: [c, b, d], to: [c, b, d], editing: d), d)
    }

    func testDrainedSelectionFindsASurvivingNeighborOrResetsForANewQueue() {
        let a = UUID(), b = UUID(), c = UUID(), d = UUID(), e = UUID()
        let ids = [a, b, c, d]
        XCTAssertEqual(ChatQueuePaging.selection(b, from: ids, to: [a, d, e]), d)
        XCTAssertEqual(ChatQueuePaging.selection(d, from: ids, to: [a, b, e]), b)
        XCTAssertEqual(ChatQueuePaging.selection(c, from: ids, to: [e]), e)
        XCTAssertNil(ChatQueuePaging.selection(c, from: ids, to: []))
    }

    func testTheColumnSpansPhonesAndTheDuo() {
        // The Duo's inner display in landscape is about 950pt wide.
        XCTAssertGreaterThanOrEqual(ChatColumn.maxWidth, 950)
    }
}
