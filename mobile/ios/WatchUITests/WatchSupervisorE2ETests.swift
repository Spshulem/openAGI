import XCTest

// Watch -> iPhone -> hub, end to end (qa/supervisor-continuity, --acts
// record): a paired Watch simulator drives the real Watch app; the iPhone
// simulator runs the real app against the QA hub. Synthetic fixture
// decisions; the hub records acts and acts on nothing.
//
// Skipped unless the workflow sets TEST_RUNNER_OPENAGI_WATCH_E2E_HUB (and the
// phone's test-only credential, used here only to play "another device").
@MainActor
final class WatchSupervisorE2ETests: XCTestCase {
    private struct Hub { let url: URL; let node: String; let token: String }

    private func hub() throws -> Hub {
        let env = ProcessInfo.processInfo.environment
        guard let raw = env["OPENAGI_WATCH_E2E_HUB"], let url = URL(string: raw),
              let node = env["OPENAGI_WATCH_E2E_NODE"], let token = env["OPENAGI_WATCH_E2E_TOKEN"] else {
            throw XCTSkip("Runs only in the paired iPhone + Watch smoke against a QA hub")
        }
        return Hub(url: url, node: node, token: token)
    }

    private func capture(_ name: String, _ app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    /// The settled status still reads the same a few seconds later, after
    /// any late report from the phone has landed.
    private func staysSettled(_ app: XCUIApplication, beginsWith prefix: String? = nil, containing text: String? = nil) -> Bool {
        Thread.sleep(forTimeInterval: 6)
        let label = element(app, "watch-confirm-status").label
        if let prefix { return label.hasPrefix(prefix) }
        if let text { return label.range(of: text, options: .caseInsensitive) != nil }
        return true
    }

    private func waitForLabel(_ app: XCUIApplication, _ id: String, containing text: String, timeout: TimeInterval) -> Bool {
        waitForLabel(app, id, matching: NSPredicate(format: "label CONTAINS[c] %@", text), timeout: timeout)
    }

    private func waitForLabel(_ app: XCUIApplication, _ id: String, matching predicate: NSPredicate, timeout: TimeInterval) -> Bool {
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element(app, id))
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    /// Plays another device answering a decision first (straight to the hub).
    private func answerElsewhere(_ hub: Hub, cardId: String) async throws -> Int {
        var request = URLRequest(url: hub.url.appending(path: "/fleet/api/cards/\(cardId)/act"))
        request.httpMethod = "POST"
        request.setValue("Bearer \(hub.token)", forHTTPHeaderField: "Authorization")
        request.setValue(hub.node, forHTTPHeaderField: "X-OpenAGI-Node-ID")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["op": "primary", "idempotencyKey": "other-device-\(UUID().uuidString)"])
        let (_, response) = try await URLSession.shared.data(for: request)
        return (response as? HTTPURLResponse)?.statusCode ?? 0
    }

    private func openCard(_ app: XCUIApplication, _ id: String) {
        let row = element(app, "watch-card-\(id)")
        XCTAssertTrue(row.waitForExistence(timeout: 120), "the phone's snapshot reaches the Watch")
        row.tap()
    }

    /// The Watch screen is small: rows below the fold are not in the
    /// accessibility tree until scrolled into view.
    private func scrollTo(_ element: XCUIElement, in app: XCUIApplication, swipes: Int = 8) -> Bool {
        if element.waitForExistence(timeout: 5) && element.isHittable { return true }
        for _ in 0..<swipes {
            app.swipeUp()
            if element.exists && element.isHittable { return true }
        }
        return element.exists
    }

    private func tapFirstChoice(_ app: XCUIApplication) -> String {
        let choice = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'watch-choice-'")).firstMatch
        XCTAssertTrue(scrollTo(choice, in: app), "the card offers its exact choices")
        let label = choice.label
        choice.tap()
        return label
    }

    func testDecideFromTheWatchOnceTruthfullyAndNeverOnAStaleDecision() async throws {
        let hub = try hub()
        let app = XCUIApplication()
        app.launch()

        // 1. Decide on the first fixture decision. With the QA hub's
        //    --rate-limit-first-acts 1, its first answer is a 429 (refused
        //    before acting): the Watch says not sent yet, then sent after the
        //    automatic retry. (Its --fail-first-acts 503 would instead leave
        //    it unconfirmed and never resent: a 503 may come after acting.)
        do {
            capture("watch-e2e-1-home", app)
            openCard(app, "fq-qa-bucket")
            _ = tapFirstChoice(app)
            XCTAssertTrue(element(app, "watch-confirm").waitForExistence(timeout: 10), "confirm before sending")
            capture("watch-e2e-2-confirm", app)
            let send = element(app, "watch-confirm-send")
            XCTAssertTrue(scrollTo(send, in: app))
            send.tap()
            // "Sent." exactly as the hub's acceptance reads, never the
            // "Not sent yet" of a queued or failed attempt.
            XCTAssertTrue(waitForLabel(app, "watch-confirm-status", matching: NSPredicate(format: "label BEGINSWITH %@", "Sent"), timeout: 180),
                          "sent once the hub accepted it (after the retry)")
            XCTAssertTrue(staysSettled(app, beginsWith: "Sent"), "a late report never undoes it")
            capture("watch-e2e-3-sent", app)
        }

        // 2. Another device answers the second decision while this Watch still
        //    shows it; confirming here must send nothing.
        do {
            app.buttons["Done"].firstMatch.tap()
            app.terminate()
            app.launch()
            openCard(app, "fq-qa-docs")
            _ = tapFirstChoice(app)
            XCTAssertTrue(element(app, "watch-confirm").waitForExistence(timeout: 10))
        }
        let status = try await answerElsewhere(hub, cardId: "fq-qa-docs")
        XCTAssertEqual(status, 200, "the other device's answer went through")
        do {
            // Either the iPhone's next snapshot already closed it on the
            // Watch (the confirm screen says so), or the Watch still offers
            // Send and the hub refuses the stale decision at send time.
            // Both must end in "Nothing was sent".
            let send = element(app, "watch-confirm-send")
            if send.waitForExistence(timeout: 2), send.isHittable {
                send.tap()
            }
            XCTAssertTrue(waitForLabel(app, "watch-confirm-status", containing: "Nothing was sent", timeout: 120),
                          "a decision answered elsewhere sends nothing")
            XCTAssertTrue(staysSettled(app, containing: "Nothing was sent"), "a late report never undoes it")
            capture("watch-e2e-4-stale-not-sent", app)
        }
    }

    func testAMessageFromTheWatchGoesToTheSupervisorConversation() async throws {
        _ = try hub()
        let app = XCUIApplication()
        do {
            app.launchArguments = ["--ui-watch-chat=What does that unblock? (from the Watch)"]
            app.launch()
            XCTAssertTrue(element(app, "watch-confirm").waitForExistence(timeout: 20))
            capture("watch-e2e-5-chat-confirm", app)
            let send = element(app, "watch-confirm-send")
            XCTAssertTrue(scrollTo(send, in: app))
            send.tap()
            XCTAssertTrue(waitForLabel(app, "watch-confirm-status", containing: "Sent to Supervisor", timeout: 120))
            capture("watch-e2e-6-chat-sent", app)
        }
    }
}
