import XCTest
@testable import SupervisorChannelsKit

// The Supervisor composer's reply target. It must follow the owner's choice
// and never a card's position: before this, every fleet refresh re-pointed
// the target at whatever card sat at the deck's index, so a new card arriving
// ahead of the one being discussed silently became the reply's subject, and
// a general question went out attached to the top card.
final class SupervisorComposerFocusTests: XCTestCase {
    func testNothingIsTargetedUntilTheOwnerChooses() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: ["a", "b"])
        XCTAssertEqual(focus.selectedCardID, "a", "the deck shows its first card")
        XCTAssertNil(focus.focusedCardID, "a message is not about it until the owner says so")
        focus.select("b")
        XCTAssertNil(focus.focusedCardID, "browsing the deck does not target a card")
        focus.focus(cardID: "b")
        XCTAssertEqual(focus.focusedCardID, "b")
    }

    func testARefreshThatReordersCardsKeepsTheSameTarget() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: ["a", "b"])
        focus.focus(cardID: "b")
        // A new card arrives ahead of "b": the index moves, the target doesn't.
        focus.reconcile(liveIDs: ["new", "a", "b"], previousIDs: ["a", "b"])
        XCTAssertEqual(focus.focusedCardID, "b")
        XCTAssertEqual(focus.selectedCardID, "b")
        XCTAssertEqual(focus.index(in: ["new", "a", "b"]), 2)
    }

    func testAFocusedCardThatLeavesIsDroppedNotReplaced() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: ["a", "b", "c"])
        focus.focus(cardID: "b")
        focus.reconcile(liveIDs: ["a", "c"], previousIDs: ["a", "b", "c"])
        XCTAssertNil(focus.focusedCardID, "the next message must not silently become about another card")
        XCTAssertEqual(focus.droppedCardID, "b")
        XCTAssertEqual(focus.selectedCardID, "c", "the deck shows the card that took its place")
        focus.reconcile(liveIDs: ["a", "c"], previousIDs: ["a", "c"])
        XCTAssertNil(focus.focusedCardID, "later refreshes never re-target on their own")
        focus.acknowledgeDropped()
        XCTAssertNil(focus.droppedCardID)
        focus.select("a")
        XCTAssertNil(focus.focusedCardID, "after a drop, browsing stays general")
    }

    func testSwitchingCardsWhileReplyingSwitchesTheTarget() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: ["a", "b"])
        focus.focus(cardID: "a")
        focus.select("b")
        XCTAssertEqual(focus.focusedCardID, "b", "replies are never about a card the owner moved off")
        focus.select("a")
        XCTAssertEqual(focus.focusedCardID, "a")
    }

    func testClearingStaysClearedAcrossRefreshesAndBrowsing() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: ["a", "b"])
        focus.focus(cardID: "a")
        focus.clearFocus()
        focus.reconcile(liveIDs: ["b", "a"], previousIDs: ["a", "b"])
        XCTAssertNil(focus.focusedCardID)
        XCTAssertNil(focus.focusedThreadKey)
        XCTAssertEqual(focus.selectedCardID, "a", "the deck still shows the same card")
        focus.select("b")
        XCTAssertNil(focus.focusedCardID)
    }

    func testNeedsYouReplyInChatFocusesThatCardEvenOffTheDecksPosition() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: ["a", "b", "c"])
        focus.focus(cardID: "c")
        focus.reconcile(liveIDs: ["a", "b", "c"], previousIDs: ["a", "b", "c"])
        XCTAssertEqual(focus.focusedCardID, "c", "a refresh after Reply in chat keeps the chosen card")
        XCTAssertEqual(focus.index(in: ["a", "b", "c"]), 2)
    }

    func testAFilterThatHidesTheFocusedCardKeepsItAsTheTarget() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: ["a", "b"])
        focus.focus(cardID: "b")
        focus.reconcile(liveIDs: ["a"], previousIDs: ["a", "b"], openIDs: ["a", "b"])
        XCTAssertEqual(focus.focusedCardID, "b")
        XCTAssertNil(focus.droppedCardID)
        XCTAssertEqual(focus.selectedCardID, "a", "the deck shows what the filter leaves")
    }

    func testAThreadFocusReplacesACardAndClearsWhenTheThreadLeavesTheScan() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: ["a"])
        focus.focus(cardID: "a")
        focus.focus(threadKey: "paseo:srv.thread-1")
        XCTAssertNil(focus.focusedCardID)
        XCTAssertEqual(focus.focusedThreadKey, "paseo:srv.thread-1")
        focus.reconcile(liveIDs: ["a"], previousIDs: ["a"], liveThreadKeys: ["paseo:srv.thread-1"])
        XCTAssertEqual(focus.focusedThreadKey, "paseo:srv.thread-1", "a refresh keeps a thread still in the scan")
        XCTAssertNil(focus.focusedCardID, "and never turns it back into the deck's card")
        focus.reconcile(liveIDs: ["a"], previousIDs: ["a"], liveThreadKeys: [])
        XCTAssertNil(focus.focusedThreadKey)
        // Moving the deck while asking about a thread targets the card shown.
        focus.focus(threadKey: "paseo:srv.thread-2")
        focus.select("a")
        XCTAssertEqual(focus.focusedCardID, "a")
        XCTAssertNil(focus.focusedThreadKey)
    }

    func testARestoredFocusSurvivesReopeningAndIsDroppedIfResolvedMeanwhile() {
        var reopened = SupervisorComposerFocus(selectedCardID: "b", focusedCardID: "b")
        reopened.reconcile(liveIDs: ["a", "b"])
        XCTAssertEqual(reopened.focusedCardID, "b", "reopening the app keeps the decision being discussed")
        XCTAssertEqual(reopened.index(in: ["a", "b"]), 1)

        var resolved = SupervisorComposerFocus(selectedCardID: "b", focusedCardID: "b")
        resolved.reconcile(liveIDs: ["a"])
        XCTAssertNil(resolved.focusedCardID)
        XCTAssertEqual(resolved.droppedCardID, "b")

        var cleared = SupervisorComposerFocus(selectedCardID: "b", focusedCardID: nil)
        cleared.reconcile(liveIDs: ["a", "b"])
        XCTAssertNil(cleared.focusedCardID, "a cleared target stays cleared after reopening")
        XCTAssertEqual(cleared.selectedCardID, "b")
    }

    func testAnEmptyDeckHasNoTarget() {
        var focus = SupervisorComposerFocus()
        focus.reconcile(liveIDs: [])
        XCTAssertNil(focus.selectedCardID)
        XCTAssertNil(focus.focusedCardID)
        focus.reconcile(liveIDs: ["a"])
        XCTAssertEqual(focus.selectedCardID, "a")
        XCTAssertNil(focus.focusedCardID)
    }

    func testRecipientNamesWhoGetsTheMessageAndWhatAbout() {
        var focus = SupervisorComposerFocus()
        XCTAssertEqual(focus.recipient(cardTitle: { _ in nil }, threadTitle: { _ in nil }).label, "To Supervisor")
        focus.reconcile(liveIDs: ["a"])
        focus.focus(cardID: "a")
        let card = focus.recipient(cardTitle: { $0 == "a" ? "Fix CI on #12" : nil }, threadTitle: { _ in nil })
        XCTAssertEqual(card.label, "To Supervisor · about Fix CI on #12")
        XCTAssertEqual(card.kind, .card)
        XCTAssertTrue(card.accessibilityLabel.contains("Supervisor"))
        focus.focus(threadKey: "paseo:srv.t")
        let thread = focus.recipient(cardTitle: { _ in nil }, threadTitle: { _ in "Docs rebuild" })
        XCTAssertEqual(thread.kind, .thread)
        XCTAssertEqual(thread.label, "To Supervisor · about Docs rebuild")
    }
}
