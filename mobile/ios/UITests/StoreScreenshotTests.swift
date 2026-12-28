import XCTest

// Captures the shipping OpenAGI 1.2 native views in Pure Black OLED dark mode
// with fictional content, across iPhone 6.9", iPhone Duo, and iPad Pro 13".
// Every request is intercepted by StoreScreenshotProtocol; no live daemon or
// real user data is ever touched.
@MainActor
final class StoreScreenshotTests: XCTestCase {
    private static let darkOLEDArgs = [
        "--store-screenshots",
        "--ui-dark",
        "-AppleInterfaceStyle", "Dark",
        "-appearance.theme", "pureBlack",
        "-appearance.surfaceSchema", "pure_oled",
        "-appearance.accentPalette", "emerald"
    ]

    private static let lightArgs = [
        "--store-screenshots",
        "-AppleInterfaceStyle", "Light",
        "-appearance.theme", "light",
        "-appearance.surfaceSchema", "pure_white",
        "-appearance.accentPalette", "emerald"
    ]

    private func capture(_ name: String, app: XCUIApplication) {
        // Let iOS 27 Liquid Glass toolbar/sheet transitions settle before capture.
        RunLoop.current.run(until: Date().addingTimeInterval(0.75))
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "store-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func element(_ id: String, app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func tab(_ title: String, verifyNavBar: Bool = true, app: XCUIApplication) {
        let regular = app.tabBars.buttons[title]
        let target = regular.exists ? regular : app.buttons[title].firstMatch
        XCTAssertTrue(target.waitForExistence(timeout: 10), "Missing tab \(title)")
        target.tap()
        if verifyNavBar {
            XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 8), "Navigation bar \(title) did not appear")
        }
    }

    private func dismissKeyboardTipIfPresent(app: XCUIApplication, timeout: TimeInterval = 0) {
        let continueButton = app.buttons["Continue"].firstMatch
        let appeared = timeout > 0 ? continueButton.waitForExistence(timeout: timeout) : continueButton.exists
        if appeared && continueButton.isHittable {
            continueButton.tap()
        }
    }

    private func tapRow(_ id: String, in containerID: String, app: XCUIApplication) {
        let row = element(id, app: app)
        let container = element(containerID, app: app)
        XCTAssertTrue(container.waitForExistence(timeout: 5), "Missing container \(containerID)")
        for _ in 0..<16 {
            let viewport = container.frame.insetBy(dx: 16, dy: 88)
            if row.exists && row.isHittable && viewport.contains(row.frame) {
                row.tap()
                return
            }
            let start = container.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.65))
            let end = container.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.35))
            if row.exists && row.frame.midY < viewport.minY {
                end.press(forDuration: 0.1, thenDragTo: start)
            } else {
                start.press(forDuration: 0.1, thenDragTo: end)
            }
        }
        XCTAssertTrue(row.waitForExistence(timeout: 5), "Missing row \(id)")
        XCTAssertTrue(row.isHittable, "Row not hittable: \(id)")
        row.tap()
    }

    func testCaptureAppStore12FleetScreens() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = Self.darkOLEDArgs + ["--store-fleet"]
        app.launch()

        // 01: Supervisor chat + Needs You decision card + Effort pill
        let deck = element("supervisor-card-deck", app: app)
        if !deck.waitForExistence(timeout: 12) {
            let expand = element("supervisor-expand-deck", app: app)
            if expand.waitForExistence(timeout: 5) && expand.isHittable {
                expand.tap()
            }
        }
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "PR #412")).firstMatch.waitForExistence(timeout: 15),
            "Supervisor Needs You card did not appear"
        )
        capture("01-supervisor", app: app)

        // 02: Projects Status Board with pinned projects, Strategic Charter, open PRs & CI badges
        let projectsToolbarButton = app.buttons["supervisor-projects-toolbar-button"].firstMatch
        let projectsChannelButton = app.buttons["workspace-channel-Projects"].firstMatch
        let projectsTabButton = app.tabBars.buttons["Projects"].exists
            ? app.tabBars.buttons["Projects"]
            : app.buttons["Projects"].firstMatch
        var usedProjectsTab = false
        if projectsToolbarButton.waitForExistence(timeout: 3) && projectsToolbarButton.isHittable {
            projectsToolbarButton.tap()
        } else if projectsChannelButton.waitForExistence(timeout: 3) && projectsChannelButton.isHittable {
            projectsChannelButton.tap()
        } else {
            XCTAssertTrue(projectsTabButton.waitForExistence(timeout: 10), "Missing Projects button")
            projectsTabButton.tap()
            usedProjectsTab = true
        }
        let projectsBoard = element("projects-status-board", app: app)
        if !usedProjectsTab {
            XCTAssertTrue(projectsBoard.waitForExistence(timeout: 12), "Projects Status Board did not appear")
        } else if !projectsBoard.waitForExistence(timeout: 4) {
            XCTAssertTrue(element("projects-tab-list", app: app).waitForExistence(timeout: 8), "Projects tab did not appear")
        }
        XCTAssertTrue(app.staticTexts["OpenAGI"].waitForExistence(timeout: 10), "Pinned OpenAGI project did not load")
        capture("02-projects", app: app)
        // Return to Supervisor before opening sheets so toolbar controls stay consistent across iPhone, Duo & iPad.
        if usedProjectsTab {
            tab("Chat", verifyNavBar: false, app: app)
        } else if projectsToolbarButton.exists && projectsToolbarButton.isHittable {
            projectsToolbarButton.tap()
        } else {
            let supervisorButton = app.buttons["Supervisor"].firstMatch
            if supervisorButton.waitForExistence(timeout: 5) && supervisorButton.isHittable {
                supervisorButton.tap()
            }
        }

        // 03: Requests Ledger grouped by Today / This Week with Needs You / In Progress / Confirm chip
        let requestsButton = app.buttons["supervisor-requests-toolbar-button"].firstMatch
        XCTAssertTrue(requestsButton.waitForExistence(timeout: 10), "Missing Requests toolbar button")
        requestsButton.tap()
        XCTAssertTrue(element("owner-requests-sheet", app: app).waitForExistence(timeout: 10), "Requests sheet did not appear")
        let confirmChip = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "Confirm Done", "Looks done? Confirm")).firstMatch
        let requestsSheet = element("owner-requests-sheet", app: app)
        for _ in 0..<6 where !(confirmChip.exists && confirmChip.isHittable) {
            if requestsSheet.exists { requestsSheet.swipeUp() } else { app.swipeUp() }
        }
        XCTAssertTrue(
            confirmChip.waitForExistence(timeout: 10),
            "Requests Confirm chip did not appear"
        )
        capture("03-requests", app: app)
        let requestsDone = app.navigationBars["Requests"].buttons["Done"].firstMatch
        for _ in 0..<4 where !(requestsDone.exists && requestsDone.isHittable) && !app.buttons["Done"].firstMatch.isHittable {
            if requestsSheet.exists { requestsSheet.swipeDown() } else { app.swipeDown() }
        }
        if requestsDone.exists && requestsDone.isHittable {
            requestsDone.tap()
        } else if app.buttons["Done"].firstMatch.isHittable {
            app.buttons["Done"].firstMatch.tap()
        } else if requestsSheet.exists {
            requestsSheet.swipeDown()
        }

        // 04: Unified Coding Workspace / Search across Claude Code, Codex, Paseo, Antigravity
        // Search is in More on compact widths and on the toolbar on iPad.
        // Wait for the Requests dismissal before testing toolbar visibility.
        XCTAssertTrue(element("owner-requests-sheet", app: app).waitForNonExistence(timeout: 10),
                      "Requests did not close")
        var searchButton = element("open-mobile-search", app: app)
        if !searchButton.waitForExistence(timeout: 2) || !searchButton.isHittable {
            let sidebarSearch = element("sidebar-command-k-search", app: app)
            if sidebarSearch.waitForExistence(timeout: 2) && sidebarSearch.isHittable {
                searchButton = sidebarSearch
            }
        }
        if !searchButton.exists || !searchButton.isHittable {
            // On Duo the system may collapse the entire primary toolbar,
            // including the app's own Supervisor options menu, into More.
            let overflow = app.buttons["BottomOverflowBarButtonItem"].firstMatch
            var options = element("supervisor-options-menu", app: app)
            if !(options.exists && options.isHittable) && overflow.waitForExistence(timeout: 3) {
                overflow.tap()
                if !options.waitForExistence(timeout: 2) {
                    options = app.buttons["Supervisor options"].firstMatch
                }
            }
            if !searchButton.exists && options.exists && options.isHittable {
                options.tap()
            }
            if !searchButton.waitForExistence(timeout: 3) {
                searchButton = app.buttons["Search"].firstMatch
            }
        }
        XCTAssertTrue(searchButton.waitForExistence(timeout: 10), "Missing Supervisor Search action")
        XCTAssertTrue(searchButton.isHittable, "Supervisor Search action is not reachable")
        searchButton.tap()
        let searchSheet = element("mobile-search-sheet", app: app)
        XCTAssertTrue(searchSheet.waitForExistence(timeout: 10), "Mobile Search sheet did not appear")
        let scopeAll = app.buttons["mobile-search-scope-all"].firstMatch
        if scopeAll.waitForExistence(timeout: 5) && scopeAll.isHittable {
            scopeAll.tap()
        }
        let searchInput = app.textFields["mobile-search-input"].firstMatch
        if searchInput.waitForExistence(timeout: 8) {
            searchInput.tap()
            dismissKeyboardTipIfPresent(app: app, timeout: 1.5)
            searchInput.typeText("cache")
        }
        let searchHit = app.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS[c] %@", "Streaming Edge Cache")
        ).firstMatch
        XCTAssertTrue(
            searchHit.waitForExistence(timeout: 12),
            "Unified search results did not load"
        )
        dismissKeyboardTipIfPresent(app: app)
        capture("04-coding-search", app: app)
        let cancelSearch = app.buttons["mobile-search-cancel"].firstMatch
        if cancelSearch.exists && cancelSearch.isHittable {
            cancelSearch.tap()
        }

        // 05: Local Models / Apple Intelligence + Load Balancer pools + Word of Model
        tab("Today", app: app)
        let openSettings = app.buttons["open-settings"].firstMatch
        XCTAssertTrue(openSettings.waitForExistence(timeout: 10), "Missing Settings button on Today")
        openSettings.tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 8), "Settings did not open")
        tapRow("settings-loadBalancer", in: "settings-form", app: app)
        XCTAssertTrue(app.navigationBars["Load Balancer & Quotas"].waitForExistence(timeout: 10), "Load Balancer screen did not open")
        let smartRouting = app.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS[c] %@", "Smart Model Routing")
        ).firstMatch
        let wordOfModel = app.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS[c] %@", "Word of Model")
        ).firstMatch
        XCTAssertTrue(smartRouting.waitForExistence(timeout: 10), "Smart Model Routing did not load")
        XCTAssertTrue(wordOfModel.waitForExistence(timeout: 5), "Word of Model row did not appear")
        capture("05-models-lb", app: app)
    }

    func testCaptureAppStore12LocalAgentAndOnboardingScreens() {
        continueAfterFailure = false

        // 06: Personal On-Device Agent with Apple Intelligence — zero server
        let localApp = XCUIApplication()
        localApp.launchArguments = Self.darkOLEDArgs + ["--store-local-agent"]
        localApp.launch()
        XCTAssertTrue(
            localApp.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Apple Intelligence")).firstMatch.waitForExistence(timeout: 15),
            "On-device Apple Intelligence chat did not appear"
        )
        XCTAssertTrue(element("chat-composer", app: localApp).waitForExistence(timeout: 5), "Chat composer missing")
        capture("06-local-agent", app: localApp)

        // Verify local-agent Settings & Apple Intelligence model status remain intact.
        tab("Today", app: localApp)
        let localSettings = localApp.buttons["open-settings"].firstMatch
        XCTAssertTrue(localSettings.waitForExistence(timeout: 10))
        localSettings.tap()
        XCTAssertTrue(localApp.navigationBars["Settings"].waitForExistence(timeout: 8))
        let runsOn = localApp.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", "This iPhone", "This iPhone")
        ).firstMatch
        XCTAssertTrue(runsOn.waitForExistence(timeout: 5), "Settings says the agent runs on this iPhone")
        tapRow("settings-model", in: "settings-form", app: localApp)
        let active = element("model-active", app: localApp)
        let localModel = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label CONTAINS %@", "This iPhone's model"),
            object: active
        )
        XCTAssertEqual(XCTWaiter.wait(for: [localModel], timeout: 10), .completed)
        let wordOfModelToggle = element("model-word-of-model-toggle", app: localApp)
        let modelForm = element("model-form", app: localApp)
        for _ in 0..<8 where !wordOfModelToggle.exists {
            let start = modelForm.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
            let end = modelForm.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            start.press(forDuration: 0.1, thenDragTo: end)
        }
        XCTAssertTrue(wordOfModelToggle.waitForExistence(timeout: 5))
        localApp.terminate()

        // 07: Updated OpenAGI 1.2 Welcome / Setup / Look & Feel / Word of Model showcase
        let onboardingApp = XCUIApplication()
        onboardingApp.launchArguments = Self.darkOLEDArgs + ["--store-onboarding"]
        onboardingApp.launch()
        XCTAssertTrue(element("setup-welcome", app: onboardingApp).waitForExistence(timeout: 15), "Welcome screen did not appear")
        XCTAssertTrue(onboardingApp.buttons["setup-on-phone"].waitForExistence(timeout: 5))
        XCTAssertTrue(onboardingApp.buttons["setup-server"].exists)
        capture("07-onboarding", app: onboardingApp)
        onboardingApp.terminate()
    }

    func testCaptureAppStore12LightThemeScreens() {
        continueAfterFailure = false

        // 08: Today Brief in Light mode (OpenAGI Pulse + Live Projects)
        let app = XCUIApplication()
        app.launchArguments = Self.lightArgs + ["--store-fleet"]
        app.launch()

        tab("Today", app: app)
        XCTAssertTrue(
            app.staticTexts["OpenAGI Pulse"].waitForExistence(timeout: 12),
            "OpenAGI Pulse card did not load on Today"
        )
        let allProjectsButton = element("today-all-projects-button", app: app)
        let todayCollection = app.collectionViews.firstMatch
        for _ in 0..<10 where !(allProjectsButton.exists && allProjectsButton.isHittable) {
            let scroller = todayCollection.exists ? todayCollection : app
            let start = scroller.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.70))
            let end = scroller.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.40))
            start.press(forDuration: 0.05, thenDragTo: end)
        }
        XCTAssertTrue(
            allProjectsButton.waitForExistence(timeout: 10),
            "Live Projects card did not load on Today"
        )
        capture("08-today-light", app: app)

        // 09: Supervisor + Needs You decision card + Voice composer button in Light mode
        // Note: Do not tap `supervisor-voice-start` on Simulator because ChatView.startVoice()
        // invokes AVAudioApplication.requestRecordPermission() (blocking TCC mic alert) and
        // opens a live AVAudioEngine + WebSocket to the fictional hub URL.
        tab("Chat", verifyNavBar: false, app: app)
        let deck = element("supervisor-card-deck", app: app)
        if !deck.waitForExistence(timeout: 12) {
            let expand = element("supervisor-expand-deck", app: app)
            if expand.waitForExistence(timeout: 5) && expand.isHittable {
                expand.tap()
            }
        }
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "PR #412")).firstMatch.waitForExistence(timeout: 15),
            "Supervisor Needs You card did not appear in Light mode"
        )
        XCTAssertTrue(
            app.buttons["supervisor-voice-start"].firstMatch.waitForExistence(timeout: 5),
            "Supervisor Voice Mode button did not appear in composer"
        )
        capture("09-supervisor-light", app: app)
        app.terminate()

        // 10: Personal On-Device Agent with Apple Intelligence in Light mode
        let localApp = XCUIApplication()
        localApp.launchArguments = Self.lightArgs + ["--store-local-agent"]
        localApp.launch()
        XCTAssertTrue(
            localApp.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Apple Intelligence")).firstMatch.waitForExistence(timeout: 15),
            "On-device Apple Intelligence chat did not appear in Light mode"
        )
        XCTAssertTrue(element("chat-composer", app: localApp).waitForExistence(timeout: 5), "Chat composer missing")
        capture("10-local-light", app: localApp)
        localApp.terminate()
    }
}
