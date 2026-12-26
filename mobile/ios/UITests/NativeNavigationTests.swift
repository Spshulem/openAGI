import XCTest

@MainActor
final class NativeNavigationTests: XCTestCase {
    private func launch(_ arguments: [String] = []) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing"] + arguments
        app.launch()
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 15))
        return app
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        if id == "chat-composer" {
            return app.textFields[id].firstMatch
        }
        return app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func tap(_ app: XCUIApplication, _ id: String, in listID: String? = nil) {
        // Walking every accessibility type can stall while resolving system
        // toolbar snapshots, even for a fully visible native navigation row.
        let isNativeButton = id == "approval-approve" || id == "open-settings" || id == "chat-jump-latest" || id == "chat-send" || id == "today-open-inbox" || id.hasPrefix("inbox-approval-")
        let target = isNativeButton ? app.buttons[id] : element(app, id)
        if let listID {
            let list = element(app, listID)
            XCTAssertTrue(list.waitForExistence(timeout: 5), "Missing list \(listID)")
            // Native lists create offscreen accessibility elements lazily.
            // Scroll the active form, rather than the presenting screen.
            let needsFullyVisibleTarget = listID == "settings-form" || listID == "approval-form"
            for _ in 0..<8 {
                // Duo can report a button as hittable with less than one pixel
                // visible at the form edge. Settings and approval forms need
                // the entire target visible before tapping. Other forms keep
                // native swipes: a coordinate drag can land in an API-key field.
                let viewport = list.frame.insetBy(dx: 16, dy: 88)
                if target.exists && target.isHittable && (!needsFullyVisibleTarget || viewport.contains(target.frame)) {
                    target.tap()
                    return
                }
                if !needsFullyVisibleTarget {
                    list.swipeUp()
                    continue
                }
                let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.65))
                let end = list.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.35))
                if target.exists && target.frame.midY < viewport.minY {
                    end.press(forDuration: 0.1, thenDragTo: start)
                } else {
                    start.press(forDuration: 0.1, thenDragTo: end)
                }
            }
        }
        XCTAssertTrue(target.waitForExistence(timeout: 10), "Missing \(id)")
        XCTAssertTrue(target.isHittable, "Not hittable: \(id)")
        target.tap()
    }

    private func back(_ app: XCUIApplication, from title: String, to parent: String) {
        // Duo places its native Back button in the vertical toolbar, outside
        // UINavigationBar. Ordinary iPhones can expose the parent title.
        let native = app.buttons["BackButton"].firstMatch
        let target = native.exists ? native : app.navigationBars[title].buttons[parent]
        XCTAssertTrue(target.waitForExistence(timeout: 5), "Missing Back from \(title)")
        target.tap()
        XCTAssertTrue(app.navigationBars[parent].waitForExistence(timeout: 5),
                      "One Back from \(title) must return directly to \(parent)")
        XCTAssertFalse(app.navigationBars[title].exists)
    }

    // A tab's own button: in the tab bar where there is one, else (iPad's
    // top tabs) the button with the tab's title.
    private func tabButton(_ app: XCUIApplication, _ title: String) -> XCUIElement {
        let tab = app.tabBars.buttons[title]
        return tab.exists ? tab : app.buttons[title].firstMatch
    }

    private func tab(_ app: XCUIApplication, _ title: String) {
        let target = tabButton(app, title)
        XCTAssertTrue(target.waitForExistence(timeout: 10), "Missing \(title) tab")
        XCTAssertTrue(target.isHittable, "Not hittable: \(title) tab")
        target.tap()
    }

    private func capture(_ name: String, app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testEverySettingsRowPushesOneDestinationAndBackReturnsToSettings() {
        let app = launch()
        tap(app, "open-settings")
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        capture("native-settings", app: app)
        for (id, title) in [("model", "Model"), ("budget", "Budget"), ("instructions", "Instructions"), ("integrations", "Integrations"), ("skills", "Skills"), ("scheduled", "Scheduled")] {
            tap(app, "settings-\(id)", in: "settings-form")
            XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 5))
            back(app, from: title, to: "Settings")
        }
        tap(app, "settings-done")
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 5))
    }

    func testNewAgentAndSupervisorChatsHaveSeparateHistoryAndAGroupedBrowser() {
        let app = launch()
        tab(app, "Chat")
        for kind in ["agent", "supervisor"] {
            tap(app, "chat-conversations")
            XCTAssertTrue(app.navigationBars["Conversations"].waitForExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts["A synthetic web conversation"].waitForExistence(timeout: 5))
            capture("native-conversation-library-\(kind)", app: app)
            tap(app, "new-\(kind)-chat")
            let composer = element(app, "chat-composer")
            XCTAssertTrue(composer.waitForExistence(timeout: 10))
            XCTAssertFalse(app.staticTexts["Earlier synthetic answer"].exists)
            composer.tap()
            composer.typeText("A new \(kind) conversation")
            tap(app, "chat-send")
            XCTAssertTrue(app.staticTexts["Synthetic reply"].waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["chat-dictation"].exists)
            XCTAssertFalse(app.buttons["chat-send"].isEnabled)
            capture("native-new-conversation-\(kind)", app: app)
        }
        tap(app, "chat-conversations")
        XCTAssertTrue(app.staticTexts["A new agent conversation"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["A new supervisor conversation"].exists)
        tap(app, "conversation-agent")
        XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["A new supervisor conversation"].exists)
    }

    func testGuidedSetupExplainsPairingAndSupportsTheStepByStepAlternative() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "--ui-guided-setup"]
        app.launch()
        XCTAssertTrue(app.navigationBars["Meet OpenAGI"].waitForExistence(timeout: 15))
        capture("native-guided-setup-introduction", app: app)
        let input = element(app, "setup-chat-input")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.tap()
        input.typeText("Where do I get a pairing code?")
        tap(app, "setup-chat-send")
        let explanation = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Nodes → Connect a phone")).firstMatch
        XCTAssertTrue(explanation.waitForExistence(timeout: 10))
        capture("native-guided-setup", app: app)
        tap(app, "setup-use-steps")
        XCTAssertTrue(app.navigationBars["OpenAGI"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["setup-on-phone"].exists)
        XCTAssertTrue(app.buttons["setup-server"].exists)
    }

    func testNativeAdaptiveTabsAndOptionalChatPane() {
        let app = launch()
        XCTAssertFalse(element(app, "right-navigation").exists, "Use the system tab container in every pose")
        let toggle = app.buttons["toggle-chat-pane"]
        if toggle.exists && toggle.isHittable {
            toggle.tap()
            let close = app.buttons["close-chat-pane"]
            XCTAssertTrue(close.waitForExistence(timeout: 5))
            XCTAssertTrue(close.isHittable, "Supporting chat must keep its Close button visible")
            tab(app, "Projects")
            XCTAssertTrue(close.waitForExistence(timeout: 5), "Pinned chat stays open while navigating")
            XCTAssertTrue(close.isHittable, "Close must stay accessible after switching tabs")
            capture("native-supporting-chat", app: app)
            // The tabs must not move when a tab with the supporting chat gives
            // way to one without it (the rail jumped to the hinge on a Duo).
            let withPane = tabButton(app, "Inbox").frame
            tab(app, "Chat")
            XCTAssertTrue(app.navigationBars["Chat"].waitForExistence(timeout: 5))
            let withoutPane = tabButton(app, "Inbox").frame
            XCTAssertEqual(withPane.midX, withoutPane.midX, accuracy: 1, "The tabs stay put across tabs")
            XCTAssertEqual(withPane.midY, withoutPane.midY, accuracy: 1, "The tabs stay put across tabs")
            tab(app, "Projects")
            XCTAssertTrue(close.waitForExistence(timeout: 5))
            close.tap()
            XCTAssertFalse(close.exists)
            capture("native-supporting-chat-closed", app: app)
        }
        tab(app, "Chat")
        XCTAssertTrue(app.navigationBars["Chat"].waitForExistence(timeout: 5))
        XCTAssertFalse(element(app, "supporting-chat-pane").exists, "Chat must not open a second conversation")
        capture("native-adaptive-tabs-chat", app: app)
    }

    func testTabNavigationHistorySurvivesSwitchingTabs() {
        let app = launch()
        // Lifelog is a push on Today's own stack, rather than a sheet.
        app.buttons["Lifelog"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Lifelog"].waitForExistence(timeout: 5))
        tab(app, "Projects")
        XCTAssertTrue(app.navigationBars["Projects"].waitForExistence(timeout: 5))
        tab(app, "Today")
        XCTAssertTrue(app.navigationBars["Lifelog"].waitForExistence(timeout: 5))
        back(app, from: "Lifelog", to: "Today")
    }

    func testModelProviderSelectionSavesAndLeavesTheModelScreenUsable() {
        let app = launch()
        tap(app, "open-settings")
        tap(app, "settings-model", in: "settings-form")
        tap(app, "model-provider")
        let option = app.buttons["OpenAI API"]
        let openAI = option.exists ? option : app.staticTexts["OpenAI API"].firstMatch
        XCTAssertTrue(openAI.waitForExistence(timeout: 5))
        openAI.tap()
        let active = element(app, "model-active")
        let selected = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label CONTAINS %@", "OpenAI API · demo-model"), object: active)
        XCTAssertEqual(XCTWaiter.wait(for: [selected], timeout: 10), .completed)
        capture("native-model-selection", app: app)
        tap(app, "model-test", in: "model-form")
        XCTAssertTrue(app.staticTexts["OpenAI API · demo-model answered."].waitForExistence(timeout: 10))
        back(app, from: "Model", to: "Settings")
    }

    func testNativeIntegrationCanSaveAKeyAndSyncThenReturnToSettings() {
        let app = launch()
        tap(app, "open-settings")
        tap(app, "settings-integrations", in: "settings-form")
        tap(app, "integration-linear")
        let key = app.secureTextFields["API key"]
        XCTAssertTrue(key.waitForExistence(timeout: 5))
        key.tap()
        key.typeText("synthetic-integration-key")
        app.buttons["Save API key"].tap()
        XCTAssertTrue(app.staticTexts["Saved. Sync tasks now to check access."].waitForExistence(timeout: 10))
        app.buttons["Sync tasks now"].tap()
        XCTAssertTrue(app.staticTexts["Synced. 1 new tasks."].waitForExistence(timeout: 10))
        capture("native-integration", app: app)
        back(app, from: "Linear", to: "Integrations")
        back(app, from: "Integrations", to: "Settings")
    }

    func testTodayAndTasksRenderDataAndEachTaskHasItsOwnNavigationRow() {
        let app = launch()
        XCTAssertTrue(app.staticTexts["Plan a synthetic demo"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Review a synthetic demo"].exists)
        capture("native-today", app: app)
        tab(app, "Tasks")
        tap(app, "tasks-task-demo-one", in: "tasks-list")
        XCTAssertTrue(app.navigationBars["Edit task"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.textFields["Title"].value as? String, "Plan a synthetic demo")
        back(app, from: "Edit task", to: "Tasks")
        capture("native-tasks", app: app)
        app.segmentedControls.buttons["Agent's"].tap()
        XCTAssertTrue(app.staticTexts["Prepare a synthetic report"].waitForExistence(timeout: 10))
    }

    func testInboxRowsNavigateIndependentlyAndShowApprovalsAndQuestions() {
        let app = launch()
        tab(app, "Inbox")
        XCTAssertTrue(app.staticTexts["Approve the first synthetic action"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Is the synthetic demo ready?"].exists)
        capture("native-inbox", app: app)
        tap(app, "inbox-approval-approval-one")
        XCTAssertTrue(app.navigationBars["Approval"].waitForExistence(timeout: 5))
        back(app, from: "Approval", to: "Inbox")
        tap(app, "inbox-question-question-one")
        XCTAssertTrue(app.navigationBars["Clarification"].waitForExistence(timeout: 5))
        back(app, from: "Clarification", to: "Inbox")
    }

    func testQuestionOpensReadOnlyThreadActivityWithoutSubmittingAnAnswer() {
        let app = launch()
        tab(app, "Chat")
        tap(app, "chat-conversations")
        tap(app, "conversation-supervisor")
        XCTAssertTrue(element(app, "supervisor-question-context-context-fixture").waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["yes"].exists, "Read the full context before a thread decision")
        XCTAssertFalse(app.buttons["no"].exists)
        XCTAssertFalse(app.buttons["open thread"].exists, "Opening a thread must be navigation")
        tap(app, "supervisor-card-review-question:context-fixture")
        XCTAssertTrue(app.navigationBars["Thread"].waitForExistence(timeout: 10))
        // Duo can stall resolving descendants of an Any-typed List query.
        // Query the native labels directly after verifying the sheet title.
        let question = app.staticTexts["Read the recent activity before choosing a response."].firstMatch
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        XCTAssertTrue(question.isHittable, "The sheet must receive its full question on first presentation")
        let message = app.staticTexts["The synthetic change is ready for your review. Nothing has been sent."].firstMatch
        for _ in 0..<4 {
            if message.exists && message.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Explain the synthetic change before I decide."].firstMatch.exists)
        XCTAssertFalse(app.staticTexts["Not sent. Couldn't reach the agent"].exists)
        capture("native-thread-context", app: app)
        let readConversation = app.buttons["supervisor-read-conversation"].firstMatch
        for _ in 0..<4 {
            if readConversation.exists && readConversation.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(readConversation.exists && readConversation.isHittable)
        readConversation.tap()
        // One title: the workspace (it was "Conversation" over a repeated name).
        XCTAssertTrue(app.navigationBars["Demo workspace"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["To agent"].waitForExistence(timeout: 5), "The reply field says it goes to the agent")
        XCTAssertTrue(app.staticTexts["Show the earlier synthetic request."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Here is the earlier synthetic explanation."].exists)
        capture("native-thread-conversation", app: app)
        back(app, from: "Demo workspace", to: "Thread")
        XCTAssertTrue(question.exists, "Reading conversation history must retain the decision")
        let yes = app.buttons["yes"].firstMatch
        for _ in 0..<6 {
            if yes.exists && yes.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(yes.exists && yes.isHittable, "A thread decision must remain answerable after reading its activity")
        XCTAssertTrue(app.buttons["no"].firstMatch.isHittable)
        XCTAssertFalse(app.buttons["open thread"].exists)
        capture("native-thread-decision", app: app)
        // Duo scrolls the sheet's native navigation controls with the list.
        // Return to its toolbar after reading the activity and responses.
        let done = app.buttons["Done"]
        for _ in 0..<6 {
            if done.exists && done.isHittable { break }
            app.swipeDown()
        }
        XCTAssertTrue(done.exists && done.isHittable)
        done.tap()
        XCTAssertTrue(element(app, "supervisor-question-context-context-fixture").waitForExistence(timeout: 5))
    }

    func testTerminalOpensEmbeddedSessionsWithBannerDetails() {
        let app = launch(["--ui-deck-collapsed", "--ui-compact-supervisor"])
        tab(app, "Chat")
        tap(app, "chat-conversations")
        tap(app, "conversation-supervisor")
        let terminal = app.buttons["supervisor-active-sessions-pill"].firstMatch
        let details = app.buttons["supervisor-banner-details"].firstMatch
        XCTAssertTrue(details.waitForExistence(timeout: 10))
        for _ in 0..<2 {
            terminal.tap()
            XCTAssertTrue(app.buttons["Scan now"].firstMatch.waitForExistence(timeout: 6))
            XCTAssertFalse(element(app, "chat-composer").exists)
            details.tap()
            let summary = app.staticTexts["Two other checks finished overnight."].firstMatch
            XCTAssertTrue(summary.waitForExistence(timeout: 4))
            details.tap()
            XCTAssertTrue(summary.waitForNonExistence(timeout: 4))
            terminal.tap()
            XCTAssertTrue(element(app, "chat-composer").waitForExistence(timeout: 6))
        }
    }

    func testSupervisorCompactChatControls() {
        let app = launch(["--ui-deck-collapsed", "--ui-compact-supervisor"])
        tab(app, "Chat")
        tap(app, "chat-conversations")
        tap(app, "conversation-supervisor")
        XCTAssertTrue(element(app, "supervisor-collapsed-deck-bar").waitForExistence(timeout: 10))
        XCTAssertTrue(element(app, "supervisor-pulse-agents").waitForExistence(timeout: 10))
        let history = element(app, "chat-history")
        let modelMenu = app.buttons["supervisor-quick-model-pill"].firstMatch
        let effortMenu = app.buttons["supervisor-quick-effort-menu"].firstMatch
        let queue = app.buttons["supervisor-dispatch-queue"].firstMatch
        let sendNow = app.buttons["supervisor-dispatch-sendNow"].firstMatch
        for id in ["supervisor-composer-model-pill", "supervisor-composer-effort-pill", "supervisor-composer-settings"] {
            XCTAssertFalse(element(app, id).exists)
        }
        XCTAssertFalse(queue.exists || effortMenu.exists || modelMenu.exists)
        let sheet = app.navigationBars["Select model"]
        let selector = app.buttons["supervisor-chat-model"].firstMatch
        func openSettings() {
            XCTAssertTrue(selector.waitForExistence(timeout: 5))
            XCTAssertTrue(selector.isHittable)
            selector.tap()
            XCTAssertTrue(sheet.waitForExistence(timeout: 5))
        }
        openSettings()
        XCTAssertTrue(modelMenu.isHittable)
        XCTAssertTrue(effortMenu.isHittable)
        effortMenu.tap()
        let high = app.buttons["High"].firstMatch
        XCTAssertTrue(high.waitForExistence(timeout: 5))
        high.tap()
        XCTAssertTrue(high.waitForNonExistence(timeout: 5))
        let updated = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@ OR label CONTAINS %@", "High", "High"), object: effortMenu
        )
        wait(for: [updated], timeout: 5)
        sendNow.tap()
        XCTAssertTrue(sendNow.wait(for: \.isSelected, toEqual: true, timeout: 5))
        queue.tap()
        XCTAssertTrue(queue.wait(for: \.isSelected, toEqual: true, timeout: 5))
        capture("chat-settings", app: app)
        sheet.buttons["Done"].tap()
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 5))
        defer { XCUIDevice.shared.orientation = .portrait }
        for (name, pose) in [("portrait", UIDeviceOrientation.portrait), ("landscape", .landscapeLeft)] {
            let previousHeight = app.frame.height
            XCUIDevice.shared.orientation = pose
            // Some devices keep a fixed cover orientation. Don't count it as a second size.
            if pose.isLandscape && !app.wait(for: \.frame.width, toEqual: previousHeight, timeout: 3)
                && app.frame.width < app.frame.height { continue }
            XCTAssertTrue(history.waitForExistence(timeout: 5))
            let attach = element(app, "chat-attach")
            let review = element(app, "supervisor-expand-deck")
            let agents = element(app, "supervisor-pulse-agents")
            XCTAssertFalse(effortMenu.exists || modelMenu.exists || queue.exists)
            XCTAssertGreaterThanOrEqual(selector.frame.height, 44)
            XCTAssertFalse(selector.frame.intersects(element(app, "chat-dictation").frame))
            XCTAssertTrue(selector.isHittable)
            if app.frame.width >= 370 {
                XCTAssertLessThanOrEqual(element(app, "chat-composer").frame.maxY, attach.frame.minY + 4,
                                       "The editor spans full width above the toolbar row")
            }
            XCTAssertEqual(review.frame.midY, agents.frame.midY, accuracy: 2, "Review and counts share a row")
            XCTAssertGreaterThan(history.frame.height, min(90, app.frame.height * 0.23), "The transcript remains readable")
            let snapshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            snapshot.name = "composer-\(name)"
            snapshot.lifetime = .keepAlways
            add(snapshot)
            print("Layout \(name): \(app.frame), history \(history.frame), composer \(element(app, "chat-composer").frame)")
        }
        for id in ["supervisor-options-menu",
                   "chat-attach", "chat-dictation", "supervisor-voice-start", "supervisor-pulse-approvals",
                   "supervisor-pulse-agents", "supervisor-expand-deck", "supervisor-all-decisions"] {
            let button = element(app, id)
            XCTAssertTrue(button.exists && button.isHittable, "Missing \(id)")
        }
        tap(app, "supervisor-expand-deck")
        XCTAssertTrue(element(app, "supervisor-card-deck").waitForExistence(timeout: 5))
        let composer = element(app, "chat-composer")
        let today = tabButton(app, "Today")
        if today.exists {
            XCTAssertFalse(composer.frame.intersects(today.frame), "Review must not push the editor behind a tab")
        }
        composer.tap()
        composer.typeText("Keep the current checkout")
        openSettings()
        XCTAssertTrue(queue.isSelected)
        sheet.buttons["Done"].tap()
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 5))
        XCTAssertEqual(composer.value as? String, "Keep the current checkout")
        XCTAssertTrue(element(app, "chat-send").isHittable)
    }

    // The decision deck starts collapsed for a person. "Review" must expand
    // it, a horizontal swipe on the card must move one card in each
    // direction, the arrow buttons must do the same, and "Hide" collapses it.
    func testSupervisorDeckExpandsAndMovesLeftAndRight() {
        let app = launch(["--ui-deck-collapsed", "--ui-needs-you-fixture"])
        tab(app, "Chat")
        tap(app, "chat-conversations")
        tap(app, "conversation-supervisor")
        XCTAssertTrue(app.navigationBars["Supervisor chat"].waitForExistence(timeout: 10))

        XCTAssertTrue(element(app, "supervisor-collapsed-deck-bar").waitForExistence(timeout: 10),
                      "The deck must start collapsed")
        capture("deck-collapsed", app: app)
        tap(app, "supervisor-expand-deck")
        let deck = element(app, "supervisor-card-deck")
        XCTAssertTrue(deck.waitForExistence(timeout: 5), "Review must expand the deck")
        capture("deck-expanded", app: app)

        func position(_ n: Int) -> XCUIElement {
            app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "· \(n)/")).firstMatch
        }
        XCTAssertTrue(position(1).waitForExistence(timeout: 5), "The deck must open on the first card")

        deck.swipeLeft()
        XCTAssertTrue(position(2).waitForExistence(timeout: 5), "Swiping left must show the next card")
        XCTAssertFalse(app.navigationBars["Thread"].exists, "A swipe must not also open the thread")
        capture("deck-swiped-left", app: app)
        deck.swipeRight()
        XCTAssertTrue(position(1).waitForExistence(timeout: 5), "Swiping right must show the previous card")

        // A swipe that starts inside the card's scrolling body (it holds more
        // than three lines) must move the card too, not just scroll the text.
        let body = deck.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.55))
        body.press(forDuration: 0.05, thenDragTo: deck.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.55)))
        XCTAssertTrue(position(2).waitForExistence(timeout: 5), "A swipe on the card body must show the next card")
        XCTAssertFalse(app.navigationBars["Thread"].exists, "A swipe on the body must not also open the thread")
        deck.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.55))
            .press(forDuration: 0.05, thenDragTo: deck.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.55)))
        XCTAssertTrue(position(1).waitForExistence(timeout: 5), "A swipe right on the card body must show the previous card")

        let next = app.buttons["Next decision"].firstMatch
        let previous = app.buttons["Previous decision"].firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 5) && next.isHittable, "Missing Next decision")
        next.tap()
        XCTAssertTrue(position(2).waitForExistence(timeout: 5), "Next must show the next card")
        XCTAssertTrue(previous.isHittable, "Missing Previous decision")
        previous.tap()
        XCTAssertTrue(position(1).waitForExistence(timeout: 5), "Previous must show the previous card")

        // Hide, Later and Dismiss live in one More menu (44 pt); Dismiss asks first.
        tap(app, "supervisor-card-more")
        XCTAssertTrue(app.buttons["Later"].waitForExistence(timeout: 5), "More offers Later")
        let dismiss = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Dismiss")).firstMatch
        XCTAssertTrue(dismiss.exists, "More offers Dismiss")
        dismiss.tap()
        XCTAssertTrue(app.staticTexts["Dismiss this decision?"].waitForExistence(timeout: 5), "Dismiss is confirmed first")
        capture("deck-dismiss-confirmation", app: app)
        // A popover can omit Cancel even on an iPhone. Tap the backdrop
        // below the status bar, away from the card's More menu.
        let cancel = app.buttons["Cancel"].firstMatch
        if cancel.exists && cancel.isHittable {
            cancel.tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.22)).tap()
        }
        XCTAssertTrue(app.staticTexts["Dismiss this decision?"].waitForNonExistence(timeout: 5), "Cancelling closes the confirmation")
        XCTAssertTrue(position(1).waitForExistence(timeout: 5), "Cancel keeps the card")

        tap(app, "supervisor-card-more")
        let hide = app.buttons["supervisor-collapse-deck"].firstMatch
        XCTAssertTrue(hide.waitForExistence(timeout: 5), "More offers Hide cards")
        hide.tap()
        XCTAssertTrue(element(app, "supervisor-collapsed-deck-bar").waitForExistence(timeout: 5),
                      "Hide must collapse the deck")
    }

    func testSupervisorBoardSheetIsReachableFromToolbar() {
        let app = launch()
        tab(app, "Chat")
        tap(app, "chat-conversations")
        tap(app, "conversation-supervisor")
        XCTAssertTrue(app.navigationBars["Supervisor chat"].waitForExistence(timeout: 10))

        // Board lives in the Supervisor's More menu.
        tap(app, "supervisor-options-menu")
        let board = app.buttons["supervisor-board-button"].firstMatch
        XCTAssertTrue(board.waitForExistence(timeout: 5))
        board.tap()
        XCTAssertTrue(app.navigationBars["Supervisor Board"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5))

        app.buttons["Done"].tap()
        XCTAssertTrue(app.navigationBars["Supervisor chat"].waitForExistence(timeout: 5))
    }

    func testChatRedesignEmptyStateRepliesWorkingLineAndApprovalCard() {
        let app = launch(["--ui-chat-redesign", "--ui-dark"])
        tab(app, "Chat")
        XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].waitForExistence(timeout: 10))
        let composer = element(app, "chat-composer")
        composer.tap()
        composer.typeText("What is waiting on me?")
        capture("redesign-chat-composer", app: app)
        tap(app, "chat-send")
        XCTAssertTrue(app.staticTexts["Synthetic reply"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["chat-reply-copy"].waitForExistence(timeout: 10), "The newest reply offers Copy")
        XCTAssertTrue(element(app, "chat-approval-raised-approval").waitForExistence(timeout: 10),
                      "An approval raised by the turn shows under its reply")
        capture("redesign-chat-approval", app: app)
        tap(app, "chat-approval-review-raised-approval")
        XCTAssertTrue(app.buttons["Close"].waitForExistence(timeout: 5))
        capture("redesign-chat-approval-review", app: app)
    }

    func testChatRedesignEmptyStateOffersStartingPoints() {
        let app = launch(["--ui-empty-chat", "--ui-dark"])
        tab(app, "Chat")
        XCTAssertTrue(element(app, "chat-home").waitForExistence(timeout: 10))
        let heading = app.staticTexts["What can I take off your plate?"]
        XCTAssertTrue(heading.exists)
        // Measure against the empty state's own column, not the window or
        // the scroll view: those run under the safe area, which is lopsided
        // when the tab rail and status bar sit on one side (iPhone Duo).
        let home = element(app, "chat-home").frame
        let history = element(app, "chat-history").frame
        let plan = element(app, "chat-suggestion-plan").frame
        XCTAssertEqual(plan.minX, home.minX, accuracy: 2, "Starting points span the chat column")
        XCTAssertEqual(plan.maxX, home.maxX, accuracy: 2, "Starting points span the chat column")
        XCTAssertEqual(heading.frame.midX, home.midX, accuracy: 2, "The question is centred in the column")
        XCTAssertGreaterThanOrEqual(home.minX - history.minX, 18,
                                    "The empty chat keeps its leading gutter; an edge scroll must not offset it")
        capture("redesign-chat-empty", app: app)
        tap(app, "chat-suggestion-plan")
        XCTAssertEqual(element(app, "chat-composer").value as? String, "Help me plan my day")
    }

    func testChatRedesignWorkingLineNamesTheTool() {
        let app = launch(["--ui-chat-working", "--ui-dark"])
        tab(app, "Chat")
        let composer = element(app, "chat-composer")
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.tap()
        composer.typeText("Check my agents")
        tap(app, "chat-send")
        let working = element(app, "chat-working")
        XCTAssertTrue(working.waitForExistence(timeout: 10))
        XCTAssertTrue(working.label.contains("Using fleet status"), working.label)
        capture("redesign-chat-working", app: app)
    }

    func testEveryUserMessageMeetsTheRightEdgeEvenWhenItWraps() {
        let app = launch()
        tab(app, "Chat")
        XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].waitForExistence(timeout: 10))
        let composer = app.textFields["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap()
        composer.typeText("A synthetic question long enough to wrap onto a second line in its bubble")
        app.buttons["chat-send"].tap()
        XCTAssertTrue(app.staticTexts["Synthetic reply"].waitForExistence(timeout: 10))
        let bubbles = app.descendants(matching: .any).matching(identifier: "chat-bubble-user").allElementsBoundByIndex.filter(\.exists)
        XCTAssertGreaterThanOrEqual(bubbles.count, 2)
        let edges = bubbles.map(\.frame.maxX)
        XCTAssertLessThan((edges.max() ?? 0) - (edges.min() ?? 0), 2,
                          "a wrapped message ends at the same right edge as a one-line one: \(edges)")
        XCTAssertGreaterThan(bubbles.last?.frame.height ?? 0, bubbles.first?.frame.height ?? 0, "the new one wrapped")
        capture("user-bubbles-right-edge", app: app)
    }

    func testOneOutageIsSaidOnceOnTheSupervisorScreen() {
        let app = launch(["--ui-offline"])
        tab(app, "Chat")
        let conversations = app.buttons["chat-conversations"].firstMatch
        XCTAssertTrue(conversations.waitForExistence(timeout: 10))
        conversations.tap()
        let row = element(app, "conversation-supervisor")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        for _ in 0..<6 where !row.isHittable { app.swipeUp() }
        row.tap()
        let banner = element(app, "supervisor-unreachable-banner")
        XCTAssertTrue(banner.waitForExistence(timeout: 15), "the Supervisor says it can't reach OpenAGI")
        Thread.sleep(forTimeInterval: 3)
        XCTAssertFalse(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "Couldn't load chat history")).firstMatch.exists,
                       "not a second time in the chat")
        XCTAssertFalse(app.staticTexts["Reconnecting…"].exists, "and not a third time above the composer")
        XCTAssertTrue(app.textFields["chat-composer"].firstMatch.exists, "the composer stays")
        capture("supervisor-offline-once", app: app)
    }

    func testQueuePagesInOneRowWithoutHidingHistoryOrComposer() {
        let app = launch(["--ui-queue-chat"])
        tab(app, "Chat")
        let previews = app.buttons.matching(identifier: "chat-queued-text")
        let preview = previews.firstMatch
        XCTAssertTrue(preview.waitForExistence(timeout: 15))
        XCTAssertEqual(previews.count, 1)
        XCTAssertTrue(preview.label.contains("1 of 4: Synthetic queued"), preview.label)
        XCTAssertFalse(app.buttons["chat-queue-previous"].isEnabled)
        let bar = element(app, "chat-queue")
        let history = element(app, "chat-history")
        let composer = element(app, "chat-composer")
        let height = bar.frame.height
        XCTAssertGreaterThanOrEqual(height, 44)
        XCTAssertLessThanOrEqual(height, 56)
        XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].isHittable)
        XCTAssertTrue(composer.isHittable)
        capture("queue-first", app: app)

        preview.swipeLeft()
        XCTAssertTrue(preview.label.contains("2 of 4: Second synthetic"), preview.label)
        XCTAssertEqual(bar.frame.height, height, accuracy: 1)
        XCTAssertTrue(composer.isHittable)
        preview.swipeRight()
        XCTAssertTrue(preview.label.contains("1 of 4: Synthetic queued"), preview.label)
        for _ in 1...3 { app.buttons["chat-queue-next"].tap() }
        XCTAssertTrue(preview.label.contains("4 of 4: Fourth synthetic"), preview.label)
        XCTAssertFalse(app.buttons["chat-queue-next"].isEnabled)
        preview.swipeLeft()
        XCTAssertTrue(preview.label.contains("4 of 4: Fourth synthetic"), preview.label)
        app.buttons["chat-queue-previous"].tap()
        XCTAssertTrue(preview.label.contains("3 of 4: Synthetic queued"), preview.label)
        preview.tap()
        let full = app.staticTexts["chat-queued-full-text"]
        XCTAssertTrue(full.waitForExistence(timeout: 5))
        XCTAssertTrue(full.label.hasSuffix("every text size."), full.label)
        XCTAssertTrue(app.staticTexts["chat-queued-origin"].label.contains("G2"))
        capture("queue-details", app: app)
        app.navigationBars["Queued message"].buttons["Done"].tap()
        XCTAssertTrue(full.waitForNonExistence(timeout: 5))
        defer { XCUIDevice.shared.orientation = .portrait }
        XCUIDevice.shared.orientation = .landscapeLeft
        _ = app.wait(for: \.frame.width, toEqual: app.frame.height, timeout: 3)
        XCTAssertTrue(preview.label.contains("3 of 4: Synthetic queued"), preview.label)
        XCTAssertEqual(previews.count, 1)
        XCTAssertLessThanOrEqual(bar.frame.height, 56)
        XCTAssertGreaterThan(history.frame.height, min(90, app.frame.height * 0.23))
        XCTAssertTrue(composer.isHittable)
        print("Layout queue: \(app.frame), bar \(bar.frame), history \(history.frame), composer \(composer.frame)")
        capture("queue-rotated", app: app)
    }

    func testQueuedMessagesEditInPlaceAndSendNowSaysWhatMainConfirmed() {
        let app = launch(["--ui-chat-working"])
        tab(app, "Chat")
        // The running reply keeps its working indicator animating, so the app
        // is never idle and every UI query waits on it. Keep queries few and
        // narrow: one direct tap on Send per message (no separate existence
        // and hit-test queries), and let the first queued row (which only
        // exists while a reply runs) stand for "a reply is running".
        let composer = app.textFields["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 15))
        let send = app.buttons["chat-send"]
        for text in ["Check my agents", "Draft the update for Tuesday", "Also invite Sam"] {
            composer.tap()
            composer.typeText(text)
            send.tap()
        }
        let firstQueued = app.buttons["chat-queued-text"]
        XCTAssertTrue(firstQueued.waitForExistence(timeout: 15))
        XCTAssertTrue(firstQueued.label.contains("Draft the update for Tuesday"), firstQueued.label)
        capture("queue-tray", app: app)

        // Edit in place: Save changes the text and keeps its position.
        firstQueued.tap()
        app.buttons["chat-queued-edit"].tap()
        let field = app.textFields["chat-queued-edit-field"].exists ? app.textFields["chat-queued-edit-field"] : app.textViews["chat-queued-edit-field"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText(", make it Wednesday")
        capture("queue-editing", app: app)
        app.buttons["chat-queued-save"].tap()
        XCTAssertTrue(firstQueued.waitForExistence(timeout: 5))
        XCTAssertTrue(firstQueued.label.contains("make it Wednesday"), firstQueued.label)
        XCTAssertTrue(firstQueued.label.contains("1 of 2"), firstQueued.label)

        // Send now on the second message: it moves first, and the row says
        // main is stopping after the running tool, which won't be undone.
        firstQueued.swipeLeft()
        XCTAssertTrue(firstQueued.label.contains("2 of 2: Also invite Sam"), firstQueued.label)
        firstQueued.tap()
        app.buttons["chat-queued-send-now"].tap()
        let status = app.staticTexts.matching(identifier: "chat-queued-status").firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        XCTAssertTrue(status.label.contains("won't be undone"), status.label)
        capture("queue-send-now-stopping", app: app)
        app.navigationBars["Queued message"].buttons["Done"].tap()
        XCTAssertTrue(status.waitForNonExistence(timeout: 5))
        XCTAssertTrue(firstQueued.label.contains("1 of 2: Also invite Sam"), firstQueued.label)
        app.buttons["chat-queue-next"].tap()
        XCTAssertTrue(firstQueued.label.contains("make it Wednesday"), firstQueued.label)
        firstQueued.tap()
        app.buttons["chat-queued-remove"].tap()
        XCTAssertTrue(app.navigationBars["Queued message"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(firstQueued.label.contains("1 of 1: Also invite Sam"), firstQueued.label)
        XCTAssertFalse(app.buttons["chat-queue-next"].exists)
    }

    func testShortBubblesStayCompactAndLongMarkdownWrapsWithoutClipping() {
        let app = launch(["--ui-long-chat"])
        tab(app, "Chat")
        let yes = app.staticTexts["yes"]
        XCTAssertTrue(yes.waitForExistence(timeout: 10))
        let bubble = element(app, "chat-bubble-user")
        XCTAssertTrue(bubble.exists)
        XCTAssertGreaterThan(bubble.frame.width, 200, "User messages now span the full reading column width")
        let text = "This synthetic list item explains the context of a decision in enough detail to wrap naturally across several lines on a phone, including a cover display or one page of a book layout. The entire explanation must remain readable before anyone makes a decision."
        // XCTest's identifier subscript rejects strings over 128 characters.
        // Match the full label without shortening the content under test.
        let bullet = app.staticTexts.matching(NSPredicate(format: "label == %@", text)).firstMatch
        XCTAssertTrue(bullet.waitForExistence(timeout: 10))
        XCTAssertGreaterThan(bullet.frame.height, 50, "The long list item must wrap into multiple lines")
        XCTAssertTrue(app.staticTexts["The final synthetic paragraph remains readable."].exists)
        capture("native-long-chat", app: app)
    }

    func testARichReplyIsCompactWithAQuietToolsRowAndATableThatFits() {
        let app = launch(["--ui-rich-chat"])
        tab(app, "Chat")
        XCTAssertTrue(app.staticTexts["How is the fleet?"].waitForExistence(timeout: 10))
        let tools = app.buttons["chat-tools-row"]
        XCTAssertTrue(tools.waitForExistence(timeout: 10), "the tools a reply used are one row")
        XCTAssertEqual(tools.label, "Used fleet status, github pr checks (2) and web search · 1 didn't work")
        XCTAssertGreaterThanOrEqual(tools.frame.height, 44, "a native touch target")
        let table = element(app, "chat-markdown-table")
        XCTAssertTrue(table.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(table.frame.width, app.windows.firstMatch.frame.width,
                                 "a three-column table fits the phone: its cells wrap instead of running off screen")
        capture("native-rich-chat-collapsed", app: app)
        tools.tap()
        XCTAssertTrue(element(app, "chat-tools-steps").waitForExistence(timeout: 5), "tapping opens each step")
        XCTAssertEqual(tools.value as? String, "Shown")
        capture("native-rich-chat-tools-open", app: app)
    }

    func testNativeComposerHistoryKeyboardDraftContinuityAndSending() {
        let app = launch()
        tab(app, "Chat")
        XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].waitForExistence(timeout: 10))
        let composer = element(app, "chat-composer")
        XCTAssertTrue(composer.exists)
        XCTAssertGreaterThan(composer.frame.minY, app.frame.midY,
                             "The composer belongs below history, not over its first message")
        let controls = [app.buttons["chat-attach"], app.buttons["chat-dictation"], app.buttons["chat-send"]]
        for control in controls {
            XCTAssertTrue(control.exists)
            XCTAssertGreaterThanOrEqual(control.frame.height, 44, "Composer controls need native touch targets")
            XCTAssertEqual(control.frame.height, controls[0].frame.height, accuracy: 2,
                           "Attachment, microphone and Send should have matching visual size")
            XCTAssertEqual(control.frame.width, control.frame.height, accuracy: 2)
        }
        XCTAssertGreaterThanOrEqual(composer.frame.width, 120, "Controls must leave room to write")
        capture("native-composer-controls", app: app)
        composer.tap()
        composer.typeText("A synthetic message")
        // Keep keyboard assertions scoped to the native control rather
        // than enumerating every accessibility element in the workspace.
        let send = app.buttons["chat-send"]
        XCTAssertTrue(send.isEnabled && send.isHittable)
        if app.keyboards.firstMatch.waitForExistence(timeout: 3) {
            XCTAssertLessThanOrEqual(send.frame.maxY, app.keyboards.firstMatch.frame.minY)
        }
        capture("native-chat-keyboard", app: app)
        // A short history may not scroll. Tapping a message must dismiss the
        // keyboard without sending or changing the preserved draft.
        let keyboard = app.keyboards.firstMatch
        if keyboard.exists {
            app.staticTexts["Earlier synthetic answer"].tap()
            let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: keyboard)
            XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 5), .completed)
        }
        tab(app, "Projects")
        tab(app, "Chat")
        XCTAssertEqual(element(app, "chat-composer").value as? String, "A synthetic message")
        send.tap()
        XCTAssertTrue(app.staticTexts["Synthetic reply"].waitForExistence(timeout: 10))
        XCTAssertNotEqual(element(app, "chat-composer").value as? String, "A synthetic message")
        XCTAssertFalse(app.buttons["chat-send"].isEnabled, "Sending clears and resets the native editor")
        capture("native-chat", app: app)
    }

    func testModelLoadFailureExplainsMainUpdateAndRetryRestoresThePicker() {
        let app = launch(["--ui-model-first-fails"])
        tap(app, "open-settings")
        tap(app, "settings-model", in: "settings-form")
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Update the main server")).firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["model-direct-chat"].exists, "Phone model choices remain available")
        tap(app, "model-retry")
        XCTAssertTrue(element(app, "model-provider").waitForExistence(timeout: 10))
        capture("native-model-retry", app: app)
    }

    func testHistoryOpensAtBottomAndJumpToLatestDisappearsAfterUseAndSend() {
        let app = launch(["--ui-scroll-chat"])
        tab(app, "Chat")
        let latest = app.staticTexts["Latest synthetic message"]
        XCTAssertTrue(latest.waitForExistence(timeout: 10))
        let atBottom = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: latest)
        XCTAssertEqual(XCTWaiter.wait(for: [atBottom], timeout: 10), .completed)
        XCTAssertFalse(app.buttons["chat-jump-latest"].exists)
        // The history is a scroll view. Querying it by type reads one
        // attribute per element; matching identifiers across every type reads
        // five, which is slow against 16 pages of history and the keyboard.
        let history = app.scrollViews["chat-history"].firstMatch
        history.swipeDown()
        history.swipeDown()
        XCTAssertTrue(app.buttons["chat-jump-latest"].waitForExistence(timeout: 5))
        // A partially visible message can already be hittable. Keep swiping
        // through the end rather than mistaking that for the bottom.
        for _ in 0..<6 {
            history.swipeUp()
        }
        XCTAssertTrue(latest.isHittable, "Manually scrolling to the end must reveal the latest message")
        XCTAssertLessThanOrEqual(latest.frame.maxY, history.frame.maxY + 1,
                                 "The whole latest message must be inside the chat viewport")
        capture("native-chat-manual-bottom", app: app)
        let manuallyAtBottom = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.buttons["chat-jump-latest"])
        XCTAssertEqual(XCTWaiter.wait(for: [manuallyAtBottom], timeout: 10), .completed,
                       "The arrow must disappear after scrolling to the bottom without tapping it")
        history.swipeDown()
        history.swipeDown()
        XCTAssertTrue(app.buttons["chat-jump-latest"].waitForExistence(timeout: 5))
        tap(app, "chat-jump-latest")
        let jumpGone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.buttons["chat-jump-latest"])
        XCTAssertEqual(XCTWaiter.wait(for: [jumpGone], timeout: 10), .completed)
        tap(app, "chat-composer")
        element(app, "chat-composer").typeText("Read the newest message")
        tap(app, "chat-send")
        // Expanded layouts also show this text in the sidebar preview.
        // Verify the actual message in history, not that second label.
        let reply = history.staticTexts["Synthetic reply"]
        // The synthetic reply is immediate. The longer waits only absorb a
        // slow CI simulator; the reply must still appear, and become visible,
        // without any scrolling.
        let replyExists = reply.waitForExistence(timeout: 30)
        if !replyExists {
            capture("native-chat-reply-missing", app: app)
            let hierarchy = XCTAttachment(string: app.debugDescription)
            hierarchy.name = "native-chat-reply-missing-hierarchy"
            hierarchy.lifetime = .keepAlways
            add(hierarchy)
        }
        XCTAssertTrue(replyExists)
        let replyVisible = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: reply)
        let visibilityResult = XCTWaiter.wait(for: [replyVisible], timeout: 30)
        if visibilityResult != .completed {
            capture("native-chat-reply-visibility-failure", app: app)
            let hierarchy = XCTAttachment(string: app.debugDescription)
            hierarchy.name = "native-chat-reply-visibility-hierarchy"
            hierarchy.lifetime = .keepAlways
            add(hierarchy)
            print("Reply frame: \(reply.frame); history frame: \(history.frame)")
        }
        XCTAssertEqual(visibilityResult, .completed)
        XCTAssertFalse(app.buttons["chat-jump-latest"].exists)
        XCTAssertFalse(app.buttons["chat-send"].isEnabled)
        capture("native-chat-follow-latest", app: app)
    }

    func testSelectingVisibleHistoryDoesNotOfferJumpToLatest() {
        let app = launch()
        tab(app, "Chat")
        for kind in ["agent", "supervisor"] {
            tap(app, "chat-conversations")
            tap(app, "conversation-\(kind)")
            XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].waitForExistence(timeout: 10))
            XCTAssertFalse(app.buttons["chat-jump-latest"].exists)

            tap(app, "chat-conversations")
            let search = app.searchFields.firstMatch
            if !search.exists || !search.isHittable {
                let searchButton = app.buttons.matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Search")).firstMatch
                if searchButton.exists { searchButton.tap() }
            }
            XCTAssertTrue(search.waitForExistence(timeout: 5))
            search.tap()
            search.typeText("Earlier synthetic answer")
            let result = app.buttons["Earlier synthetic answer"].firstMatch
            XCTAssertTrue(result.waitForExistence(timeout: 5))
            result.tap()
            let title = kind == "agent" ? "Chat" : "Supervisor chat"
            XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 5))
            let question = app.staticTexts["Earlier synthetic question"]
            let questionHittable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: question)
            XCTAssertEqual(XCTWaiter.wait(for: [questionHittable], timeout: 5), .completed)
            XCTAssertTrue(question.isHittable)
            XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].isHittable)
            XCTAssertFalse(app.buttons["chat-jump-latest"].exists,
                           "Selecting an already-visible result must not create a redundant jump button")
            capture("native-short-history-no-jump-\(kind)", app: app)
        }
    }

    // Idle voice is one composer button, so it costs the Supervisor chat no
    // height on a small screen; the status row appears only while voice runs.
    func testTalkWithSupervisorStartsFromTheComposerWithoutTakingChatSpace() {
        let app = launch()
        tab(app, "Chat")
        tap(app, "chat-conversations")
        tap(app, "conversation-supervisor")
        XCTAssertTrue(app.navigationBars["Supervisor chat"].waitForExistence(timeout: 5))
        let start = app.buttons["supervisor-voice-start"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        XCTAssertEqual(start.label, "Talk with Supervisor")
        for id in ["chat-attach", "chat-composer", "chat-dictation", "supervisor-voice-start", "chat-send"] {
            XCTAssertTrue(element(app, id).isHittable, "The Supervisor composer lays out every control: \(id)")
        }
        XCTAssertFalse(element(app, "supervisor-voice-state").exists, "No voice status row until voice starts")
        XCTAssertFalse(element(app, "supervisor-voice-stop").exists)
        tap(app, "chat-conversations")
        tap(app, "conversation-agent")
        XCTAssertFalse(app.buttons["supervisor-voice-start"].exists, "Voice is offered only in the Supervisor chat")
    }

    func testImagesCanBeRemovedAndSentWithTheirPixelsInChatAndSupervisor() {
        let app = launch(["--ui-attachment-fixture"])
        tab(app, "Chat")
        for thread in ["agent", "supervisor"] {
            if thread == "supervisor" {
                tap(app, "chat-conversations")
                tap(app, "conversation-supervisor")
                XCTAssertTrue(app.navigationBars["Supervisor chat"].waitForExistence(timeout: 5))
            }
            tap(app, "chat-attach")
            XCTAssertTrue(app.buttons["Photo Library"].exists)
            XCTAssertTrue(app.buttons["Choose Image File"].exists)
            app.buttons["Attach synthetic image"].tap()
            XCTAssertTrue(element(app, "chat-draft-image").waitForExistence(timeout: 10))
            tap(app, "chat-remove-image")
            XCTAssertFalse(element(app, "chat-draft-image").exists)
            tap(app, "chat-attach")
            app.buttons["Attach synthetic image"].tap()
            XCTAssertTrue(element(app, "chat-draft-image").waitForExistence(timeout: 10))
            tap(app, "chat-send")
            XCTAssertTrue(app.staticTexts["Synthetic image received in \(thread)"].waitForExistence(timeout: 10))
            XCTAssertFalse(element(app, "chat-draft-image").exists)
            XCTAssertTrue(element(app, "chat-message-image").exists)
            XCTAssertFalse(app.buttons["chat-send"].isEnabled)
            capture("native-image-\(thread)", app: app)
        }
    }

    func testSystemPhotoPickerSendsSelectedPixelsInChatAndSupervisor() {
        let app = launch()
        tab(app, "Chat")
        for thread in ["agent", "supervisor"] {
            if thread == "supervisor" {
                tap(app, "chat-conversations")
                tap(app, "conversation-supervisor")
                XCTAssertTrue(app.navigationBars["Supervisor chat"].waitForExistence(timeout: 5))
            }
            tap(app, "chat-attach")
            app.buttons["Photo Library"].tap()
            // The newly imported red/blue image precedes the simulator's stock
            // photos. Photos exposes assets as Images, not collection cells.
            let photo = app.images.matching(NSPredicate(format: "label BEGINSWITH %@", "Photo,")).firstMatch
            let loaded = photo.waitForExistence(timeout: 45)
            capture("native-system-photo-picker-\(thread)", app: app)
            XCTAssertTrue(loaded, "The system photo grid must load")
            photo.tap()
            capture("native-system-photo-selection-\(thread)", app: app)
            // Duo uses a native Done control; ordinary iPhones can use Add.
            let confirmations = app.buttons.matching(NSPredicate(format:
                "label == 'Done' OR label == 'Add' OR label BEGINSWITH 'Add ('"))
            XCTAssertTrue(confirmations.firstMatch.waitForExistence(timeout: 10))
            let confirm = confirmations.allElementsBoundByIndex.first { $0.isEnabled && $0.isHittable }
            XCTAssertNotNil(confirm, "The selected photo needs a usable native confirmation control")
            confirm?.tap()
            XCTAssertTrue(element(app, "chat-draft-image").waitForExistence(timeout: 15))
            capture("native-selected-photo-\(thread)", app: app)
            tap(app, "chat-send")
            // The transport fixture only acknowledges images with real JPEG
            // bytes. Provider-level tests independently verify image perception.
            XCTAssertTrue(app.staticTexts["Synthetic image received in \(thread)"].waitForExistence(timeout: 10))
            XCTAssertFalse(element(app, "chat-draft-image").exists)
            XCTAssertTrue(element(app, "chat-message-image").exists)
            XCTAssertFalse(app.buttons["chat-send"].isEnabled)
            capture("native-system-photo-sent-\(thread)", app: app)
        }
    }

    func testChatModelSheetDismissesBackToTheSameConversation() {
        let app = launch()
        tab(app, "Chat")
        XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].waitForExistence(timeout: 10))
        // Model lives in the conversation's More menu.
        tap(app, "chat-options")
        let modelItem = app.buttons["chat-model"].firstMatch
        XCTAssertTrue(modelItem.waitForExistence(timeout: 5))
        modelItem.tap()
        XCTAssertTrue(app.navigationBars["Model"].waitForExistence(timeout: 5))
        app.buttons["Done"].tap()
        XCTAssertTrue(app.navigationBars["Chat"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Earlier synthetic answer"].exists)
    }

    func testAnEmptyTodayDoesNotHideTheInboxLink() {
        let app = launch(["--ui-empty-today"])
        XCTAssertTrue(element(app, "today-empty").waitForExistence(timeout: 10))
        tap(app, "today-open-inbox")
        XCTAssertTrue(app.navigationBars["Inbox"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Approve the first synthetic action"].waitForExistence(timeout: 10))
    }

    func testUnauthorizedDataIsNotPresentedAsConnectedAndEmpty() {
        let app = launch(["--ui-unauthorized"])
        XCTAssertTrue(app.staticTexts["Pairing needs attention"].waitForExistence(timeout: 10))
        tap(app, "open-settings")
        XCTAssertTrue(app.staticTexts["Needs re-pairing"].waitForExistence(timeout: 5))
        capture("native-connection-error", app: app)
    }

    func testComputerApprovalWrapsAndFailedExecutionRemovesConsumedControls() {
        let app = launch(["--ui-computer-approval", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        tab(app, "Inbox")
        tap(app, "inbox-approval-computer-access")
        XCTAssertTrue(app.navigationBars["Approval"].waitForExistence(timeout: 5))
        let request = app.staticTexts["approval-request"]
        XCTAssertTrue(request.waitForExistence(timeout: 5))
        XCTAssertTrue(request.label.hasSuffix("The final synthetic instruction must remain readable."))
        XCTAssertGreaterThan(request.frame.minX, app.frame.minX + 8, "Approval text needs a native leading gutter")
        XCTAssertLessThan(request.frame.maxX, app.frame.maxX - 8, "Long requests must wrap inside the page")
        capture("native-approval-accessibility", app: app)
        tap(app, "approval-approve")
        let result = app.staticTexts["approval-result"]
        XCTAssertTrue(result.waitForExistence(timeout: 10))
        XCTAssertTrue(result.isHittable, "A decision must bring its status into view without another scroll")
        XCTAssertTrue(result.label.contains("selected computer is unavailable"))
        XCTAssertFalse(app.buttons["approval-approve"].exists, "A consumed approval cannot be replayed after its tool fails")
        XCTAssertFalse(app.buttons["approval-deny"].exists)
        capture("native-approval-computer-unavailable", app: app)
        if !app.navigationBars.matching(NSPredicate(format: "identifier BEGINSWITH %@", "Inbox")).firstMatch.exists {
            back(app, from: "Approval", to: "Inbox")
        }
        XCTAssertFalse(element(app, "inbox-approval-computer-access").exists)
        XCTAssertTrue(app.staticTexts["Approve the first synthetic action"].waitForExistence(timeout: 5))
    }

    // Owner's repro: start dictating, pause about a second (iOS finalizes
    // that segment), then keep talking. The mic must stay on and every word
    // must stay in the same unsent draft.
    func testDictationPauseKeepsListeningAndKeepsEverythingInOneUnsentDraft() {
        let app = launch(["--ui-dictation-pause-fixture"])
        tab(app, "Chat")
        let field = element(app, "chat-composer")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        let mic = app.buttons["chat-dictation"]
        mic.tap()
        let both = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value ENDSWITH %@", "After the pause it continues."), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [both], timeout: 6), .completed, "Speech after the pause must reach the draft")
        let draft = field.value as? String ?? ""
        XCTAssertTrue(draft.hasPrefix("Before the pause."), "Text from before the pause must not be replaced or lost: \(draft)")
        XCTAssertEqual(mic.label, "Stop dictation", "The microphone must still be listening after a pause")
        XCTAssertFalse(app.staticTexts["After the pause it continues."].exists, "Dictation must never send by itself")
        capture("native-dictation-pause", app: app)
        mic.tap()
        XCTAssertEqual(mic.label, "Dictate message")
        XCTAssertEqual(field.value as? String, "Before the pause. After the pause it continues.")
    }

    // Review on #341: after a long silence iOS fails the waiting request with
    // "no speech". The mic must stay on, nothing heard is lost, and later
    // speech joins the same unsent draft.
    func testLongSilenceKeepsListeningAndKeepsTheDraft() {
        let app = launch(["--ui-dictation-pause-fixture", "--ui-dictation-silence"])
        tab(app, "Chat")
        let field = element(app, "chat-composer")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        let mic = app.buttons["chat-dictation"]
        mic.tap()
        let resumed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value ENDSWITH %@", "Still here."), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [resumed], timeout: 10), .completed, "Speech after a long silence must reach the draft")
        XCTAssertEqual(mic.label, "Stop dictation", "The microphone must still be listening after a long silence")
        XCTAssertFalse(app.staticTexts["Dictation stopped. Your draft is saved; tap the microphone to try again."].exists)
        XCTAssertFalse(app.staticTexts["Still here."].exists, "Dictation must never send by itself")
        mic.tap()
        XCTAssertEqual(mic.label, "Dictate message")
        XCTAssertEqual(field.value as? String, "Before the pause. After the pause it continues. Still here.")
    }

    // The same pause on device: no final marker and no timing; the next
    // partial restarts from empty. Earlier words stay, nothing repeats.
    func testDictationRestartAfterPauseWithoutFinalKeepsAndAppends() {
        let app = launch(["--ui-dictation-restart-fixture"])
        tab(app, "Chat")
        let field = element(app, "chat-composer")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        let mic = app.buttons["chat-dictation"]
        mic.tap()
        let both = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value ENDSWITH %@", "After the pause it continues."), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [both], timeout: 6), .completed, "Speech after the pause must reach the draft")
        XCTAssertEqual(mic.label, "Stop dictation", "The microphone must still be listening after a pause")
        mic.tap()
        XCTAssertEqual(field.value as? String, "Before the pause After the pause it continues.",
                       "Earlier words kept, new words appended once")
    }

    func testLongLiveDictationStaysInBoundedEditorWithAccessibleControls() {
        let app = launch(["--ui-dictation-fixture", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        tab(app, "Chat")
        let field = element(app, "chat-composer")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        let mic = app.buttons["chat-dictation"]
        mic.tap()
        let transcript = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value ENDSWITH %@", "End of synthetic dictation."), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [transcript], timeout: 5), .completed)
        XCTAssertEqual(mic.label, "Stop dictation")
        XCTAssertGreaterThanOrEqual(field.frame.width, 200, "Large text gets a full-width editing row")
        XCTAssertGreaterThanOrEqual(field.frame.minX, app.frame.minX)
        XCTAssertLessThanOrEqual(field.frame.maxX, app.frame.maxX)
        XCTAssertLessThan(field.frame.height, app.frame.height * 0.45, "Long dictation must scroll within the editor")
        let controls = [app.buttons["chat-attach"], mic, app.buttons["chat-send"]]
        for control in controls {
            XCTAssertEqual(control.frame.height, 44, accuracy: 2)
            XCTAssertGreaterThanOrEqual(control.frame.minY, field.frame.maxY, "Controls belong below the large-text editor")
            XCTAssertLessThanOrEqual(control.frame.maxY, app.frame.maxY)
        }
        XCTAssertFalse(app.staticTexts["Listening… Tap Stop to finish, then Send."].exists)
        capture("native-dictation-accessibility", app: app)
        mic.tap()
        XCTAssertEqual(mic.label, "Dictate message")
        XCTAssertTrue((field.value as? String)?.hasSuffix("End of synthetic dictation.") == true)
        tap(app, "chat-send")
        XCTAssertTrue(app.staticTexts["Synthetic reply"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["chat-send"].isEnabled)
    }

    func testDiscoveredServerOpensPrefilledPairingAndSelectionFocusesCode() {
        let app = launch()
        tap(app, "open-settings")
        tap(app, "settings-find-servers", in: "settings-form")
        XCTAssertTrue(app.navigationBars["Find servers"].waitForExistence(timeout: 5))
        tap(app, "discovery-search")
        tap(app, "discovered-server-https://daemon.example.com")
        let address = element(app, "pairing-server")
        XCTAssertTrue(address.waitForExistence(timeout: 10), "Selecting a result must open connection setup")
        XCTAssertEqual(address.value as? String, "https://daemon.example.com")
        // Selecting a result inside setup must visibly advance to the code,
        // rather than silently changing an address below the viewport.
        tap(app, "pairing-find-servers")
        tap(app, "pairing-discovered-server-https://daemon.example.com")
        let code = element(app, "pairing-code")
        XCTAssertTrue(code.waitForExistence(timeout: 5))
        // The form scrolls to the code and raises the keyboard; both animate.
        // Wait for the field to settle hittable instead of reading it once
        // mid-animation (CI failed here on unrelated PRs while it moved).
        let hittable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isHittable == true"), object: code)
        XCTAssertEqual(XCTWaiter().wait(for: [hittable], timeout: 5), .completed, "Selecting a server must bring the code into view")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        code.typeText("123456")
        XCTAssertEqual(code.value as? String, "123456")
        capture("native-discovery-selection", app: app)
        // Duo scrolls native navigation controls with the form, and selecting
        // a server scrolled to the code. Return to the toolbar before Back.
        let cancel = app.buttons.matching(NSPredicate(format:
            "identifier == 'pairing-cancel' OR identifier == 'BackButton' OR label == 'Back'")).firstMatch
        for _ in 0..<6 {
            if cancel.exists && cancel.isHittable { break }
            // Drag in the upper half: the number pad covers the lower half.
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.2))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.5))
            start.press(forDuration: 0.1, thenDragTo: end)
        }
        XCTAssertTrue(cancel.exists && cancel.isHittable, "Connection setup needs a reachable Back control")
        cancel.tap()
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 10))
    }

    func testSettingsAndComposerRemainUsableInDarkModeWithAccessibilityText() {
        let app = launch(["--ui-dark", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        tap(app, "open-settings")
        tap(app, "settings-model", in: "settings-form")
        XCTAssertTrue(app.navigationBars["Model"].waitForExistence(timeout: 5))
        back(app, from: "Model", to: "Settings")
        capture("native-settings-accessibility-dark", app: app)
        tap(app, "settings-done")
        tab(app, "Chat")
        tap(app, "chat-composer")
        element(app, "chat-composer").typeText("Large text")
        XCTAssertTrue(app.buttons["chat-send"].isHittable)
        capture("native-chat-accessibility-dark", app: app)
    }
}
