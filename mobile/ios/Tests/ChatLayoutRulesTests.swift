import XCTest
@testable import OpenAGI

// The chat's layout rules: a column that meets the pane's edges, and a
// queue tray that folds and never takes the composer's room.
final class ChatLayoutRulesTests: XCTestCase {
    func testTheQueueFoldsWhenLongAndOpensWhenEditing() {
        XCTAssertTrue(ChatQueueTray.isOpen(choice: nil, count: 1, editing: false))
        XCTAssertTrue(ChatQueueTray.isOpen(choice: nil, count: 2, editing: false))
        XCTAssertFalse(ChatQueueTray.isOpen(choice: nil, count: 3, editing: false), "a long queue starts folded")
        XCTAssertTrue(ChatQueueTray.isOpen(choice: true, count: 5, editing: false), "the owner's choice wins")
        XCTAssertFalse(ChatQueueTray.isOpen(choice: false, count: 1, editing: false))
        XCTAssertTrue(ChatQueueTray.isOpen(choice: false, count: 5, editing: true), "an edit is always shown")
        XCTAssertEqual(ChatQueueTray.title(count: 4, editing: false), "Queued (4)")
    }

    func testTheColumnSpansPhonesAndTheDuo() {
        // The Duo's inner display in landscape is about 950pt wide.
        XCTAssertGreaterThanOrEqual(ChatColumn.maxWidth, 950)
    }
}
