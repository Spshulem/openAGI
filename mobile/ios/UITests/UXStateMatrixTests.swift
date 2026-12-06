import XCTest

// QA matrix (dispatch-only): every main screen and state at one text size,
// as a screenshot plus a frame report (is the composer on screen and
// tappable, does anything run past the window). The text size comes from
// OPENAGI_QA_SIZE (xcodebuild: TEST_RUNNER_OPENAGI_QA_SIZE), the device from
// the destination. Synthetic fixtures only; nothing asserts, it records.
@MainActor
final class UXStateMatrixTests: XCTestCase {
    private var size: String { ProcessInfo.processInfo.environment["OPENAGI_QA_SIZE"] ?? "UICTContentSizeCategoryL" }
    private var sizeTag: String {
        size.replacingOccurrences(of: "UICTContentSizeCategory", with: "")
            + (ProcessInfo.processInfo.environment["OPENAGI_QA_LANDSCAPE"] == "1" ? "-landscape" : "")
    }

    private func launch(_ arguments: [String] = []) -> XCUIApplication {
        continueAfterFailure = true
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "-UIPreferredContentSizeCategoryName", size] + arguments
        if ProcessInfo.processInfo.environment["OPENAGI_QA_LANDSCAPE"] == "1" { XCUIDevice.shared.orientation = .landscapeLeft }
        app.launch()
        _ = app.navigationBars["Today"].waitForExistence(timeout: 20)
        return app
    }

    private func tab(_ app: XCUIApplication, _ title: String) {
        let bar = app.tabBars.buttons[title]
        let target = bar.exists ? bar : app.buttons[title].firstMatch
        if target.waitForExistence(timeout: 10), target.isHittable { target.tap() }
        Thread.sleep(forTimeInterval: 2.5)
    }

    private func any(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    // Screenshot plus the frames that matter for "can I read and reach it".
    private func record(_ name: String, _ app: XCUIApplication) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "qa-\(sizeTag)-\(name)"
        shot.lifetime = .keepAlways
        add(shot)
        let window = app.windows.firstMatch.frame
        var lines = ["state=\(name) size=\(sizeTag) window=\(window)"]
        for id in ["chat-composer", "chat-send", "chat-queue", "chat-turn-status", "supervisor-collapse-deck", "chat-working"] {
            let element = id == "chat-composer" ? app.textFields[id].firstMatch : any(app, id)
            guard element.exists else { lines.append("\(id): absent"); continue }
            let frame = element.frame
            let inside = window.contains(frame)
            lines.append("\(id): frame=\(frame) hittable=\(element.isHittable) insideWindow=\(inside)")
        }
        // Anything wider than the window, or cut by its edges.
        let texts = app.staticTexts.allElementsBoundByIndex.prefix(150)
        let clipped = texts.filter { $0.exists && !$0.frame.isEmpty && ($0.frame.maxX > window.maxX + 1 || $0.frame.minX < window.minX - 1) }
        lines.append("texts=\(texts.count) clippedHorizontally=\(clipped.count)")
        for text in clipped.prefix(8) { lines.append("  clipped: \(text.label.prefix(80)) \(text.frame)") }
        let report = XCTAttachment(string: lines.joined(separator: "\n"))
        report.name = "qa-\(sizeTag)-\(name)-frames"
        report.lifetime = .keepAlways
        add(report)
    }

    func testQA01HomeTabs() {
        let app = launch()
        record("today", app)
        tab(app, "Tasks"); record("tasks", app)
        tab(app, "Inbox"); record("inbox", app)
        tab(app, "Chat"); record("chat", app)
    }

    func testQA02SupervisorDeck() {
        let app = launch(["--ui-needs-you-fixture"])
        tab(app, "Chat"); record("supervisor-deck", app)
    }

    func testQA03QueueOpen() {
        let app = launch(["--ui-queue-chat"])
        tab(app, "Chat"); record("queue", app)
    }

    func testQA04Offline() {
        let app = launch(["--ui-offline"])
        Thread.sleep(forTimeInterval: 4)
        record("offline-today", app)
        tab(app, "Chat"); Thread.sleep(forTimeInterval: 4); record("offline-chat", app)
        tab(app, "Inbox"); record("offline-inbox", app)
    }

    func testQA05LongChat() {
        let app = launch(["--ui-long-chat"])
        tab(app, "Chat"); record("long-chat", app)
    }

    func testQA06KeyboardUp() {
        let app = launch()
        tab(app, "Chat")
        let composer = app.textFields["chat-composer"].firstMatch
        if composer.waitForExistence(timeout: 5), composer.isHittable {
            composer.tap()
            Thread.sleep(forTimeInterval: 1.5)
        }
        record("keyboard", app)
    }

    func testQA07WorkingAndApproval() {
        let app = launch(["--ui-chat-redesign"])
        tab(app, "Chat")
        let composer = app.textFields["chat-composer"].firstMatch
        if composer.waitForExistence(timeout: 5), composer.isHittable {
            composer.tap()
            composer.typeText("Synthetic question for the QA pass")
            let send = app.buttons["chat-send"]
            if send.exists, send.isHittable { send.tap() }
            Thread.sleep(forTimeInterval: 3)
        }
        record("after-send", app)
    }

    // The Supervisor conversation (channel bar, banners, decision deck).
    private func openSupervisor(_ app: XCUIApplication) {
        tab(app, "Chat")
        let conversations = app.buttons["chat-conversations"].firstMatch
        if conversations.waitForExistence(timeout: 5), conversations.isHittable { conversations.tap() }
        let row = any(app, "conversation-supervisor")
        for _ in 0..<6 where row.exists && !row.isHittable { app.swipeUp() }
        if row.waitForExistence(timeout: 8), row.isHittable { row.tap() }
        Thread.sleep(forTimeInterval: 3)
    }

    func testQA09SupervisorDeckForReal() {
        let app = launch(["--ui-needs-you-fixture"])
        openSupervisor(app)
        record("supervisor-screen", app)
        let needsYou = any(app, "supervisor-channel-needs-you")
        if needsYou.exists, needsYou.isHittable { needsYou.tap(); Thread.sleep(forTimeInterval: 2); record("supervisor-needs-you", app) }
    }

    func testQA10SupervisorOffline() {
        let app = launch(["--ui-offline"])
        Thread.sleep(forTimeInterval: 3)
        openSupervisor(app)
        Thread.sleep(forTimeInterval: 3)
        record("supervisor-offline", app)
    }

    func testQA11SupervisorQueue() {
        let app = launch(["--ui-queue-chat", "--ui-needs-you-fixture"])
        openSupervisor(app)
        record("supervisor-queue", app)
        let toggle = app.buttons["chat-queue-toggle"]
        if toggle.exists, toggle.isHittable { toggle.tap(); Thread.sleep(forTimeInterval: 1); record("supervisor-queue-open", app) }
    }

    func testQA12OneDecision() {
        let app = launch(["--ui-needs-you-fixture"])
        openSupervisor(app)
        let needsYou = any(app, "supervisor-channel-needs-you")
        if needsYou.waitForExistence(timeout: 5), needsYou.isHittable { needsYou.tap(); Thread.sleep(forTimeInterval: 2) }
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "needs-you-row-")).firstMatch
        if row.waitForExistence(timeout: 5), row.isHittable { row.tap(); Thread.sleep(forTimeInterval: 2) }
        record("decision", app)
        let detail = any(app, "needs-you-detail")
        for _ in 0..<6 where !app.buttons["needs-you-more"].isHittable { (detail.exists ? detail : app.windows.firstMatch).swipeUp() }
        record("decision-actions", app)
        let more = app.buttons["needs-you-more"]
        if more.exists, more.isHittable { more.tap(); Thread.sleep(forTimeInterval: 1); record("decision-more-menu", app) }
    }

    func testQA13ErrorRecovery() {
        let app = launch(["--ui-offline-briefly"])
        openSupervisor(app)
        record("recovery-1-offline", app)
        Thread.sleep(forTimeInterval: 8)
        let retry = any(app, "supervisor-unreachable-banner").buttons.firstMatch
        if retry.exists, retry.isHittable { retry.tap() }
        Thread.sleep(forTimeInterval: 5)
        record("recovery-2-after-retry", app)
    }

    func testQA08Settings() {
        let app = launch()
        let gear = app.buttons["open-settings"]
        if gear.waitForExistence(timeout: 5), gear.isHittable { gear.tap() }
        Thread.sleep(forTimeInterval: 2)
        record("settings", app)
    }
}
