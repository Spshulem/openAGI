import XCTest

// App-to-hub smoke for the Supervisor chat (qa/supervisor-continuity): the
// real app, transport and hub, with synthetic fixture decisions and a model
// that only reports what reached it ("About “…” [id] … Earlier turns I can
// see: N"). Ask about a decision, follow up with "that", leave and relaunch,
// continue, then switch decisions. No card is acted on: the hub refuses
// every card action. Skipped unless OPENAGI_UI_HUB_URL is set (xcodebuild:
// TEST_RUNNER_OPENAGI_UI_HUB_URL=...).
@MainActor
final class SupervisorContinuityHubTests: XCTestCase {
    private struct Hub { let url: String, node: String, token: String }

    private func hub() throws -> Hub {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["OPENAGI_UI_HUB_URL"], let node = env["OPENAGI_UI_HUB_NODE"], let token = env["OPENAGI_UI_HUB_TOKEN"] else {
            throw XCTSkip("The continuity smoke runs only against a QA hub (qa/supervisor-continuity)")
        }
        return Hub(url: url, node: node, token: token)
    }

    private func launch(_ hub: Hub, reset: Bool) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "--ui-hub"] + (reset ? ["--ui-hub-reset"] : [])
        app.launchEnvironment["OPENAGI_UI_HUB_URL"] = hub.url
        app.launchEnvironment["OPENAGI_UI_HUB_NODE"] = hub.node
        app.launchEnvironment["OPENAGI_UI_HUB_TOKEN"] = hub.token
        app.launch()
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 20))
        return app
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        if id == "chat-composer" { return app.textFields[id].firstMatch }
        return app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func capture(_ name: String, _ app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func openSupervisorChat(_ app: XCUIApplication) {
        app.tabBars.buttons["Chat"].firstMatch.tap()
        let conversations = app.buttons["chat-conversations"].firstMatch
        XCTAssertTrue(conversations.waitForExistence(timeout: 10))
        conversations.tap()
        let row = element(app, "conversation-supervisor")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(app.navigationBars["Supervisor chat"].waitForExistence(timeout: 10))
    }

    private func recipient(_ app: XCUIApplication) -> String {
        let label = element(app, "supervisor-recipient-label")
        XCTAssertTrue(label.waitForExistence(timeout: 20), "the composer says who gets the message")
        return label.label
    }

    private func waitForRecipient(_ app: XCUIApplication, containing text: String, _ message: String) {
        _ = recipient(app)
        let updated = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", text),
                                                object: element(app, "supervisor-recipient-label"))
        XCTAssertEqual(XCTWaiter.wait(for: [updated], timeout: 10), .completed, "\(message): \(recipient(app))")
    }

    // UI tests start with the deck expanded; the decision card then covers
    // the conversation. Fold it so replies are on screen.
    // While typing, the deck is hidden: put the keyboard away first by
    // tapping a message already on screen (as NativeNavigationTests does).
    private func collapseDeck(_ app: XCUIApplication, after sent: String? = nil) {
        if let sent, app.keyboards.firstMatch.exists {
            let line = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", sent)).firstMatch
            if line.waitForExistence(timeout: 5) { dismissKeyboard(tapping: line, app) }
        }
        let hide = element(app, "supervisor-collapse-deck")
        if hide.waitForExistence(timeout: 3), hide.isHittable { hide.tap() }
        if !app.keyboards.firstMatch.exists {
            XCTAssertTrue(element(app, "supervisor-collapsed-deck-bar").waitForExistence(timeout: 5), "the deck folds to one line")
        }
    }

    private func dismissKeyboard(tapping message: XCUIElement, _ app: XCUIApplication) {
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else { return }
        message.tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: keyboard)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 5), .completed)
    }

    private func send(_ text: String, _ app: XCUIApplication) {
        let field = element(app, "chat-composer")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText(text)
        app.buttons["chat-send"].firstMatch.tap()
    }

    // Waits for the reply that contains every fragment.
    @discardableResult
    private func reply(_ app: XCUIApplication, containing fragments: [String], timeout: TimeInterval = 30) -> XCUIElement {
        let predicate = fragments.map { NSPredicate(format: "label CONTAINS %@", $0) }
        let match = app.staticTexts.matching(NSCompoundPredicate(andPredicateWithSubpredicates: predicate)).firstMatch
        XCTAssertTrue(match.waitForExistence(timeout: timeout), "No reply containing \(fragments)")
        return match
    }

    private struct Fixture { let title: String, id: String, unblocks: String }
    private let bucket = Fixture(title: "Rename the QA staging bucket", id: "(fq-qa-bucket)", unblocks: "Unblocks the QA asset upload")
    private let docs = Fixture(title: "Pin the QA docs build", id: "(fq-qa-docs)", unblocks: "Unblocks the QA docs deploy")

    func testAskFollowUpReopenAndSwitchDecisionsKeepOneConversationAndTheRightContext() throws {
        let hub = try hub()
        var app = launch(hub, reset: true)
        openSupervisorChat(app)

        // 1. Nothing is attached until the owner picks a decision; Reply on
        // the deck's card (the hub ranks the two; either may lead) attaches it.
        waitForRecipient(app, containing: "no decision attached", "a fresh chat attaches nothing")
        let bucketReply = app.buttons["supervisor-card-reply-fq-qa-bucket"].firstMatch
        let docsReply = app.buttons["supervisor-card-reply-fq-qa-docs"].firstMatch
        XCTAssertTrue(bucketReply.waitForExistence(timeout: 10) || docsReply.exists, "the deck offers Reply")
        let first = bucketReply.exists && bucketReply.isHittable ? bucket : docs
        let second = first.id == bucket.id ? docs : bucket
        (first.id == bucket.id ? bucketReply : docsReply).tap()
        waitForRecipient(app, containing: first.title, "the composer names the selected decision")
        capture("continuity-1-recipient-before-ask", app)
        send("What is this decision about?", app)
        collapseDeck(app, after: "What is this decision about?")
        reply(app, containing: [first.id, "Earlier turns I can see: 0"])

        // 2. Follow up without restating the subject.
        send("What does that unblock?", app)
        reply(app, containing: [first.id, first.unblocks, "Earlier turns I can see: 2"])
        capture("continuity-2-follow-up-that", app)

        // 3. Leave the chat, then quit and reopen the app.
        app.tabBars.buttons["Today"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 10))
        app.terminate()
        app = launch(hub, reset: false)
        openSupervisorChat(app)
        collapseDeck(app)
        reply(app, containing: [first.id, "Earlier turns I can see: 2"])
        waitForRecipient(app, containing: first.title, "reopening keeps the decision being discussed")
        capture("continuity-3-reopened", app)
        send("Is that still blocked?", app)
        let afterReopen = reply(app, containing: [first.id, "Earlier turns I can see: 4"])

        // 4. Switch decisions: the next message is about the new one only.
        // The deck folds away while typing; tapping a message puts the
        // keyboard away (as in NativeNavigationTests), then open the deck.
        dismissKeyboard(tapping: afterReopen, app)
        let expand = element(app, "supervisor-expand-deck")
        if expand.waitForExistence(timeout: 5) { expand.tap() }
        let next = app.buttons["Next decision"].firstMatch
        let previous = app.buttons["Previous decision"].firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 10) || previous.exists, "the deck pages between the two decisions")
        if next.exists && next.isEnabled { next.tap() } else { previous.tap() }
        waitForRecipient(app, containing: second.title, "while replying, the target follows the card shown")
        send("And what does this one unblock?", app)
        collapseDeck(app, after: "And what does this one unblock?")
        reply(app, containing: [second.id, second.unblocks, "Earlier turns I can see: 6"])
        capture("continuity-4-switched-decision", app)
    }
}
