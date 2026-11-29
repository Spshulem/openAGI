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

    private func waitForLabel(_ app: XCUIApplication, _ id: String, containing text: String, timeout: TimeInterval) -> Bool {
        let predicate = NSPredicate(format: "label CONTAINS[c] %@", text)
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

    private func tapFirstChoice(_ app: XCUIApplication) -> String {
        let choice = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'watch-choice-'")).firstMatch
        XCTAssertTrue(choice.waitForExistence(timeout: 20), "the card offers its exact choices")
        let label = choice.label
        choice.tap()
        return label
    }

    func testDecideFromTheWatchOnceTruthfullyAndNeverOnAStaleDecision() async throws {
        let hub = try hub()
        let app = XCUIApplication()
        app.launch()

        // 1. Decide on the first fixture decision; the hub's first answer is a
        //    (simulated) failure: the Watch says not sent yet, then sent.
        do {
            capture("watch-e2e-1-home", app)
            openCard(app, "fq-qa-bucket")
            _ = tapFirstChoice(app)
            XCTAssertTrue(element(app, "watch-confirm").waitForExistence(timeout: 10), "confirm before sending")
            capture("watch-e2e-2-confirm", app)
            element(app, "watch-confirm-send").tap()
            XCTAssertTrue(waitForLabel(app, "watch-confirm-status", containing: "Sent", timeout: 180),
                          "sent once the hub accepted it (after the retry)")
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
            element(app, "watch-confirm-send").tap()
            XCTAssertTrue(waitForLabel(app, "watch-confirm-status", containing: "Nothing was sent", timeout: 120),
                          "a decision answered elsewhere is refused at send time")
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
            element(app, "watch-confirm-send").tap()
            XCTAssertTrue(waitForLabel(app, "watch-confirm-status", containing: "Sent to Supervisor", timeout: 120))
            capture("watch-e2e-6-chat-sent", app)
        }
    }
}
