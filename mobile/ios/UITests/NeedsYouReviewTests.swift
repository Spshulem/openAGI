import XCTest

/// Needs You with long, noisy synthetic data (`--ui-needs-you-fixture`):
/// the list is scannable, and the screens are attached for review.
@MainActor
final class NeedsYouReviewTests: XCTestCase {
    private func launch(_ arguments: [String] = []) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "--ui-needs-you-fixture"] + arguments
        app.launch()
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 15))
        return app
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func button(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func tapButton(_ app: XCUIApplication, _ id: String) {
        let target = button(app, id)
        XCTAssertTrue(target.waitForExistence(timeout: 10), "Missing \(id)")
        target.tap()
    }

    private func tab(_ app: XCUIApplication, _ title: String) {
        let tabBarButton = app.tabBars.buttons[title]
        let target = tabBarButton.exists ? tabBarButton : app.buttons[title].firstMatch
        XCTAssertTrue(target.waitForExistence(timeout: 10), "Missing \(title) tab")
        target.tap()
    }

    private func capture(_ name: String, app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func labelled(_ app: XCUIApplication, _ fragment: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", fragment)).firstMatch
    }

    /// The row sits inside the browser and clear of a search field floating
    /// over the list's bottom edge. A row's frame can reach past either.
    private func isClear(_ row: XCUIElement, in browser: XCUIElement, app: XCUIApplication) -> Bool {
        guard row.exists && row.isHittable else { return false }
        var bottom = browser.frame.maxY
        let search = app.searchFields.firstMatch
        if search.exists && search.frame.minY > row.frame.minY {
            bottom = min(bottom, search.frame.minY)
        }
        return row.frame.minY >= browser.frame.minY && row.frame.maxY <= bottom
    }

    private func openSupervisorConversation(_ app: XCUIApplication) {
        tapButton(app, "chat-conversations")
        let browser = element(app, "conversation-browser")
        XCTAssertTrue(browser.waitForExistence(timeout: 10), "Missing conversation-browser")
        let row = element(app, "conversation-supervisor")
        let lower = browser.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.65))
        let upper = browser.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        for _ in 0..<8 where !row.exists {
            lower.press(forDuration: 0.1, thenDragTo: upper)
        }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "Missing conversation-supervisor")
        // At the largest text sizes on a 6.9" iPhone the Supervisor row
        // starts below the fold, under the floating search field, with a
        // 33 pt sliver showing. XCTest tapped that sliver and the browser
        // stayed open. Scroll the row into the clear first, as a person
        // would. Short drags without a fling, so the row cannot overshoot
        // past the top.
        for _ in 0..<8 where !isClear(row, in: browser, app: app) {
            if row.exists && row.frame.minY < browser.frame.minY {
                upper.press(forDuration: 0.1, thenDragTo: lower)
            } else {
                lower.press(forDuration: 0.1, thenDragTo: upper)
            }
        }
        XCTAssertTrue(isClear(row, in: browser, app: app), "The Supervisor conversation can be scrolled fully into view")
        row.tap()
    }

    private func openNeedsYou(_ app: XCUIApplication) {
        tab(app, "Chat")
        openSupervisorConversation(app)
        // The #needs-you chip, not the navigation title: at the largest
        // accessibility sizes the bar's title is not exposed by name.
        tapButton(app, "supervisor-channel-needs-you")
    }

    func testInboxPrimaryHasItsOwnRowAndDeckOpensDecision() {
        let app = launch()
        tab(app, "Inbox")
        XCTAssertTrue(app.navigationBars.matching(NSPredicate(format: "identifier == %@ OR identifier BEGINSWITH %@", "Inbox", "Inbox (")).firstMatch.waitForExistence(timeout: 10))
        capture("owner-inbox-long-action", app: app)

        // The inline chat deck was removed in favor of #needs-you.
        openNeedsYou(app)
        let row = element(app, "needs-you-row-ny-deploy")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertGreaterThanOrEqual(row.frame.height, 44)
        capture("owner-deck", app: app)
        row.tap()
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 5))
        capture("owner-decision", app: app)
        let openChat = element(app, "needs-you-open-agent-chat")
        scrollUntilHittable(openChat, in: app, attempts: 10)
        XCTAssertTrue(openChat.isHittable)
    }

    func testNeedsYouListWithLongNoisyData() {
        for (suffix, arguments) in [("dark", ["--ui-dark"]), ("light", [])] {
            let app = launch(arguments)
            openNeedsYou(app)
            XCTAssertTrue(labelled(app, "checkout redesign").waitForExistence(timeout: 10), "The fixture's first decision is listed")
            capture("needs-you-list-\(suffix)", app: app)
            app.swipeUp()
            capture("needs-you-list-scrolled-\(suffix)", app: app)
            app.terminate()
        }
    }

    /// Scan, select, read, return: one row opens one decision screen, and
    /// Back lands on the same list with nothing reset.
    func testRowOpensOneDecisionScreenAndBackReturnsToTheList() {
        let app = launch(["--ui-dark"])
        openNeedsYou(app)
        let row = element(app, "needs-you-row-ny-deploy")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        // The row is one control: title and why-line read together, and it
        // is at least a 44 pt touch target.
        XCTAssertTrue(row.label.contains("checkout redesign"), row.label)
        XCTAssertTrue(row.label.contains("Only you can approve"), row.label)
        XCTAssertGreaterThanOrEqual(row.frame.height, 44)
        // FYIs are not rows of their own until asked for.
        XCTAssertFalse(element(app, "needs-you-row-fyi-docs").exists)

        row.tap()
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        XCTAssertTrue(app.navigationBars["Decision"].waitForExistence(timeout: 5))
        // Context first, in this order, then the decision.
        let headings = ["Goal", "Where it stands", "Why it needs you"].map { labelled(app, $0) }
        XCTAssertTrue(headings.allSatisfy(\.exists), "Goal, state, and why come first")
        XCTAssertLessThan(headings[0].frame.minY, headings[1].frame.minY)
        XCTAssertLessThan(headings[1].frame.minY, headings[2].frame.minY)
        // No message bar of its own: replies go through the Supervisor composer.
        XCTAssertFalse(app.textFields["chat-composer"].exists)
        capture("needs-you-detail-dark", app: app)
        var sawReply = element(app, "needs-you-reply").exists
        for _ in 0..<5 where !element(app, "needs-you-conversation").isHittable {
            app.swipeUp()
            sawReply = sawReply || element(app, "needs-you-reply").exists
        }
        XCTAssertTrue(sawReply, "Reply in Supervisor chat is offered")
        XCTAssertTrue(element(app, "needs-you-conversation").isHittable, "Conversation and sources come last")
        capture("needs-you-detail-scrolled-dark", app: app)

        // Duo puts its native Back button in the vertical toolbar, outside
        // the navigation bar; ordinary iPhones keep it in the bar.
        let duoBack = app.buttons["BackButton"].firstMatch
        let back = duoBack.exists ? duoBack : app.navigationBars["Decision"].buttons.element(boundBy: 0)
        XCTAssertTrue(back.waitForExistence(timeout: 5), "Missing Back from Decision")
        back.tap()
        XCTAssertTrue(element(app, "needs-you-row-ny-deploy").waitForExistence(timeout: 5), "Back returns to the list")
        XCTAssertFalse(element(app, "needs-you-detail").exists)

        // Updates sit apart, collapsed, and open on request.
        let updates = element(app, "needs-you-updates")
        for _ in 0..<8 where !(updates.exists && updates.isHittable) { app.swipeUp() }
        XCTAssertTrue(updates.isHittable, "Updates toggle reachable")
        XCTAssertEqual(updates.value as? String, "Collapsed")
        updates.tap()
        let fyi = element(app, "needs-you-row-fyi-docs")
        for _ in 0..<4 where !fyi.exists { app.swipeUp() }
        XCTAssertTrue(fyi.waitForExistence(timeout: 5), "Updates open on request")
        capture("needs-you-updates-expanded-dark", app: app)
    }

    /// The largest accessibility text size: rows wrap instead of clipping,
    /// and the decision screen stays usable.
    func testAccessibilityTextSizeKeepsRowsAndDecisionReadable() {
        let app = launch(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        openNeedsYou(app)
        let row = element(app, "needs-you-row-ny-deploy")
        scrollUntilHittable(row, in: app, attempts: 10)
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(row.isHittable)
        capture("needs-you-list-ax-xxxl", app: app)
        row.tap()
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        capture("needs-you-detail-ax-xxxl", app: app)
    }

    // MARK: - Decision contract (`--ui-decision-view-fixture`)

    private func pipeTexts(in root: XCUIElement) -> XCUIElementQuery {
        root.descendants(matching: .staticText).matching(NSPredicate(format: "label CONTAINS %@", "|"))
    }

    private func scrollUntilHittable(_ target: XCUIElement, in app: XCUIApplication, attempts: Int = 12) {
        let collection = app.collectionViews.firstMatch
        for _ in 0..<attempts where !(target.exists && target.isHittable) {
            let scroller = collection.exists ? collection : app
            let start = scroller.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.70))
            let end = scroller.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.40))
            start.press(forDuration: 0.05, thenDragTo: end)
        }
    }

    private func backFromDecision(_ app: XCUIApplication) {
        let duoBack = app.buttons["BackButton"].firstMatch
        let back = duoBack.exists ? duoBack : app.navigationBars["Decision"].buttons.element(boundBy: 0)
        XCTAssertTrue(back.waitForExistence(timeout: 5), "Missing Back from Decision")
        back.tap()
    }

    /// The regression: a merge-or-wait decision once printed a raw PR table,
    /// internal routing, a recommendation that contradicted the primary
    /// button, duplicate option rows and a prefilled bypass reply. The card,
    /// the Thread sheet and the decision screen now show Goal, Status,
    /// Decision and Recommendation first, each option once, the recommended
    /// one tagged, the bypass captioned, and an empty reply composer.
    func testDecisionContractRegressionCardSparseAndOlderCards() {
        let app = launch(["--ui-decision-view-fixture"])
        openNeedsYou(app)

        // The decision screens (inline chat deck was removed in favor of #needs-you).
        // Under v2 decision cards, Question/Today/Blocker lead and Goal/Status/Recommendation
        // sit inside the collapsed "Background & full message" disclosure.
        tapButton(app, "needs-you-row-fq_regression")
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        XCTAssertEqual(pipeTexts(in: app).count, 0, "No raw Markdown table on the decision screen")
        XCTAssertFalse(labelled(app, "paseo:").exists, "No internal routing on the decision screen")
        capture("decision-regression-detail", app: app)
        let detailRecommended = app.buttons["needs-you-action-0"].firstMatch
        scrollUntilHittable(detailRecommended, in: app, attempts: 10)
        XCTAssertTrue(detailRecommended.waitForExistence(timeout: 5), "Recommended action button is shown")
        XCTAssertTrue(detailRecommended.label.contains("Wait for teammate review"), detailRecommended.label)
        XCTAssertTrue((detailRecommended.value as? String ?? "").contains("Recommended"))
        let detailBypass = app.buttons["needs-you-action-1"].firstMatch
        scrollUntilHittable(detailBypass, in: app, attempts: 8)
        XCTAssertTrue(detailBypass.label.contains("Merge both"), detailBypass.label)
        XCTAssertTrue((detailBypass.value as? String ?? "").contains("Admin bypass"))
        XCTAssertEqual(element(app, "needs-you-detail").buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "Merge both")).count, 1, "Merge both is offered once on the decision screen")
        XCTAssertFalse(app.textFields["chat-composer"].exists, "Replies go through the Supervisor composer")
        let background = element(app, "decision-background-disclosure")
        scrollUntilHittable(background, in: app, attempts: 8)
        XCTAssertTrue(background.exists, "Background & full message disclosure is available")
        background.tap()
        XCTAssertTrue(labelled(app, "Goal").waitForExistence(timeout: 5), "Goal is shown inside Background")
        XCTAssertTrue(labelled(app, "Status & checks").waitForExistence(timeout: 5), "Status & checks is shown inside Background")
        capture("decision-regression-detail-scrolled", app: app)
        backFromDecision(app)

        // Sparse: no invented content; actions and sections stay clean.
        tapButton(app, "needs-you-row-fq_sparse")
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        capture("decision-sparse-detail", app: app)
        app.swipeUp()
        capture("decision-sparse-detail-scrolled", app: app)
        backFromDecision(app)

        // Unknown recommendation: no option is promoted, the bypass is labelled.
        tapButton(app, "needs-you-row-fq_old")
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        capture("decision-older-detail", app: app)
        let oldFirst = element(app, "needs-you-action-0")
        scrollUntilHittable(oldFirst, in: app)
        XCTAssertFalse((oldFirst.value as? String ?? "").contains("Recommended"))
        XCTAssertFalse((element(app, "needs-you-action-1").value as? String ?? "").contains("Recommended"))
        capture("decision-older-detail-scrolled", app: app)
        backFromDecision(app)

        // An older hub (no decisionView): the previous rendering.
        tapButton(app, "needs-you-row-fq_legacy")
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        XCTAssertFalse(element(app, "decision-section-goal").exists, "Older cards keep their previous rendering")
        capture("decision-legacy-detail", app: app)
    }

    // MARK: - Asks with several questions (`--ui-question-items-fixture`)

    /// Group answers that once hid ten separate decisions: never a button
    /// or a label anywhere on these screens.
    private func assertNoGroupAnswer(_ app: XCUIApplication, _ screen: String) {
        for phrase in ["Approve recommended", "Answer all", "Accept recommendations", "Approve all"] {
            XCTAssertFalse(labelled(app, phrase).exists, "\(screen): no \"\(phrase)\"")
        }
    }

    private func value(_ element: XCUIElement) -> String { element.value as? String ?? "" }

    /// The release ask with ten questions: the card lists each question with
    /// its state and offers "Review 10 questions"; the walkthrough shows one
    /// question at a time, keeps picks as drafts, and sends only what was
    /// answered or skipped. The partially answered ask shows Delivered,
    /// Failed (answer kept, Retry) and Skipped; a single question keeps its
    /// options; nothing anywhere approves the recommendations in bulk.
    func testQuestionWalkthroughAnswersTwoSkipsOneAndShowsItemStates() {
        let app = launch(["--ui-question-items-fixture"])
        openNeedsYou(app)

        // The ten-question ask opens from #needs-you (the inline chat deck was removed).
        tapButton(app, "needs-you-row-fq_release")
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        let review = element(app, "needs-you-review-items")
        scrollUntilHittable(review, in: app, attempts: 14)
        XCTAssertTrue(review.waitForExistence(timeout: 5), "The ten-question ask offers a walkthrough")
        XCTAssertEqual(review.label, "Review 10 questions")
        assertNoGroupAnswer(app, "decision screen")
        capture("question-items-card", app: app)

        // The walkthrough: one question per page.
        review.tap()
        XCTAssertTrue(element(app, "question-walkthrough").waitForExistence(timeout: 10), "Review opens the walkthrough")
        let progress = element(app, "question-walkthrough-progress")
        XCTAssertTrue(progress.waitForExistence(timeout: 5))
        XCTAssertEqual(progress.label, "1 of 10")
        let send = element(app, "question-walkthrough-send")
        XCTAssertFalse(send.isEnabled, "Nothing to send before an answer")

        // 1: typed answer.
        let field = element(app, "question-free-text")
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("Alex and Sam")
        tapButton(app, "question-walkthrough-next")
        XCTAssertEqual(progress.label, "2 of 10")

        // 2: skipped (stays open).
        tapButton(app, "question-walkthrough-skip")
        XCTAssertEqual(progress.label, "3 of 10")

        // 3: a choice; the recommendation is text and nothing is preselected.
        XCTAssertTrue(element(app, "question-walkthrough-recommendation").exists, "The agent's recommendation is shown")
        let choice = element(app, "question-choice-1")
        XCTAssertTrue(choice.waitForExistence(timeout: 5))
        XCTAssertEqual(choice.label, "Separate documents")
        XCTAssertFalse(value(choice).contains("Selected"), "A recommendation never preselects a choice")
        XCTAssertFalse(value(element(app, "question-choice-0")).contains("Selected"))
        choice.tap()
        XCTAssertTrue(value(choice).contains("Selected"), "A tapped choice is the draft")
        assertNoGroupAnswer(app, "walkthrough")
        capture("question-walkthrough-page", app: app)

        XCTAssertEqual(send.label, "Send 2 answers, skip 1")
        send.tap()
        let state = element(app, "question-walkthrough-state")
        let delivered = NSPredicate(format: "label == %@", "Delivered")
        expectation(for: delivered, evaluatedWith: state)
        waitForExpectations(timeout: 10)
        XCTAssertTrue(element(app, "question-walkthrough-sent").exists, "A delivered answer is read-only")
        XCTAssertFalse(element(app, "question-choice-1").exists, "No choices on a delivered question")
        capture("question-walkthrough-sent", app: app)
        tapButton(app, "question-walkthrough-back")
        tapButton(app, "question-walkthrough-back")
        XCTAssertEqual(state.label, "Sent, waiting to be delivered", "A typed answer waits for the Mac")
        tapButton(app, "question-walkthrough-done")

        // Back on the decision screen: remaining open count updates.
        XCTAssertTrue(review.waitForExistence(timeout: 10))
        let reviewEight = NSPredicate(format: "label == %@", "Review 8 questions")
        expectation(for: reviewEight, evaluatedWith: review)
        waitForExpectations(timeout: 10)
        assertNoGroupAnswer(app, "decision screen after sending")
        capture("question-items-card-after-send", app: app)
        backFromDecision(app)

        // The partially answered ask on the decision screen.
        tapButton(app, "needs-you-row-fq_release_partial")
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        let detailReview = element(app, "needs-you-review-items")
        scrollUntilHittable(detailReview, in: app, attempts: 8)
        XCTAssertEqual(detailReview.label, "Review 9 questions")
        XCTAssertFalse(element(app, "needs-you-action-0").exists, "No group answer buttons")
        // The list is lazy: rows are checked top to bottom as they scroll in.
        let skippedRow = element(app, "needs-you-question-item-full-1")
        scrollUntilHittable(skippedRow, in: app, attempts: 10)
        XCTAssertEqual(value(skippedRow), "Skipped")
        let deliveredRow = element(app, "needs-you-question-item-full-3")
        scrollUntilHittable(deliveredRow, in: app, attempts: 10)
        XCTAssertEqual(value(deliveredRow), "Delivered")
        let failed = element(app, "needs-you-question-item-full-4")
        scrollUntilHittable(failed, in: app, attempts: 10)
        XCTAssertEqual(value(failed), "Failed")
        XCTAssertTrue(failed.label.contains("Yes"), "The failed answer is kept")
        assertNoGroupAnswer(app, "decision screen")
        capture("question-items-partial-detail", app: app)
        let retry = element(app, "needs-you-question-item-retry-4")
        XCTAssertTrue(retry.exists, "A failed answer offers Retry")
        retry.tap()
        // Retry opens the walkthrough at that question with its kept answer.
        XCTAssertTrue(element(app, "question-walkthrough").waitForExistence(timeout: 5), "Retry opens the question")
        let resend = element(app, "question-walkthrough-retry")
        XCTAssertTrue(resend.waitForExistence(timeout: 5))
        resend.tap()
        tapButton(app, "question-walkthrough-done")
        scrollUntilHittable(failed, in: app, attempts: 10)
        let nowDelivered = NSPredicate(format: "value == %@", "Delivered")
        expectation(for: nowDelivered, evaluatedWith: failed)
        waitForExpectations(timeout: 10)
        capture("question-items-partial-detail-retried", app: app)
        backFromDecision(app)

        // A single question keeps the decision contract and its options.
        tapButton(app, "needs-you-row-fq_single")
        XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
        let deploy = element(app, "needs-you-action-0")
        scrollUntilHittable(deploy, in: app, attempts: 8)
        XCTAssertEqual(deploy.label, "Deploy")
        XCTAssertFalse(element(app, "needs-you-review-items").exists, "No walkthrough for a single question")
        backFromDecision(app)

        // A completed FYI carrying items is an update, never a walkthrough.
        let updates = element(app, "needs-you-updates")
        for _ in 0..<8 where !(updates.exists && updates.isHittable) { app.swipeUp() }
        if updates.exists && updates.isHittable {
            updates.tap()
            let fyi = element(app, "needs-you-row-fq_fyi_done")
            for _ in 0..<4 where !fyi.exists { app.swipeUp() }
            XCTAssertTrue(fyi.waitForExistence(timeout: 5), "The completion sits under Updates")
            fyi.tap()
            XCTAssertTrue(element(app, "needs-you-detail").waitForExistence(timeout: 10))
            XCTAssertFalse(element(app, "needs-you-review-items").exists, "A completion never offers the walkthrough")
            XCTAssertFalse(element(app, "question-items-compact").exists)
        } else {
            XCTFail("Updates toggle reachable")
        }
    }
}
