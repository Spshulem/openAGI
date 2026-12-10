import XCTest

// Captures the shipping OpenAGI 1.2 Apple Watch companion screens on Apple Watch
// Series 10 using polished fictional `--store-watch` data. No paired iPhone or
// live daemon is required.
@MainActor
final class WatchStoreScreenshotTests: XCTestCase {
    private func capture(_ name: String, app: XCUIApplication) {
        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func element(_ id: String, app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    func testCaptureAppStore12WatchScreens() {
        continueAfterFailure = false

        // 01: Watch Home (Catch-Up summary + Needs You decisions)
        let homeApp = XCUIApplication()
        homeApp.launchArguments = ["--store-watch"]
        homeApp.launch()
        XCTAssertTrue(
            element("watch-catch-up-row", app: homeApp).waitForExistence(timeout: 15),
            "Watch home catch-up row did not appear"
        )
        XCTAssertTrue(
            element("watch-card-fq_store_merge", app: homeApp).waitForExistence(timeout: 8),
            "Watch home PR #412 decision card did not appear"
        )
        capture("watch-01-home", app: homeApp)
        homeApp.terminate()

        // 02: Watch Decision Card (PR #412 detail, recommendation & choices)
        let cardApp = XCUIApplication()
        cardApp.launchArguments = ["--store-watch", "--ui-watch-screen=card"]
        cardApp.launch()
        XCTAssertTrue(
            cardApp.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "PR #412")).firstMatch.waitForExistence(timeout: 15),
            "Watch decision card did not appear"
        )
        capture("watch-02-decision", app: cardApp)
        cardApp.terminate()

        // 03: Watch Confirm-Before-Send sheet
        let confirmApp = XCUIApplication()
        confirmApp.launchArguments = ["--store-watch", "--ui-watch-screen=confirm"]
        confirmApp.launch()
        XCTAssertTrue(
            element("watch-confirm", app: confirmApp).waitForExistence(timeout: 15),
            "Watch confirm screen did not appear"
        )
        capture("watch-03-confirm", app: confirmApp)
        confirmApp.terminate()

        // 04: Watch Hold-to-Talk to Supervisor
        let talkApp = XCUIApplication()
        talkApp.launchArguments = ["--store-watch", "--ui-watch-screen=talk"]
        talkApp.launch()
        XCTAssertTrue(
            element("watch-hold-to-talk", app: talkApp).waitForExistence(timeout: 15),
            "Watch talk screen did not appear"
        )
        capture("watch-04-talk", app: talkApp)
        talkApp.terminate()

        // 05: Watch Catch-Up ("Since you last looked")
        let catchUpApp = XCUIApplication()
        catchUpApp.launchArguments = ["--store-watch", "--ui-watch-screen=catchup"]
        catchUpApp.launch()
        XCTAssertTrue(
            element("watch-catch-up", app: catchUpApp).waitForExistence(timeout: 15),
            "Watch catch-up screen did not appear"
        )
        capture("watch-05-catchup", app: catchUpApp)
        catchUpApp.terminate()
    }
}
