import XCTest
@testable import OpenAGI

// The Supervisor and Lifelog screens' words and order, pinned to Android's
// SupervisorFormat so both phones describe a thread the same way.
final class SupervisorFormatTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_790_000_000)

    func testOwnerQuestionOverridesRunningSessionAndCountsOnce() {
        let thread = FleetThread(key: "session", state: "running")
        let decision = SupervisorCard(id: "card", questionId: "question", headline: "Choose a recording method")
        var duplicate = decision
        duplicate.id = "alternate"
        let state = FleetState(questions: [FleetQuestion(id: "question"), FleetQuestion(id: "other")],
                               cards: [decision, duplicate, SupervisorCard(id: "update", headline: "Done", needsYou: false)])
        XCTAssertEqual(SupervisorFormat.statusBadge(thread: thread, card: decision).label, "Needs you")
        XCTAssertEqual(Set(SupervisorFormat.allActionableCards(state).map(\.id)), ["card", "question:other"])
    }

    func testRequiredCheckDetailsKeepOriginalOutcomeAndLink() {
        let note = SupervisorFormat.Note(text: "A check Supervisor requires for team/project has not passed on team/project#12446. Nothing was merged.", isAlert: true)
        XCTAssertEqual(note.headline, "A required check hasn’t passed")
        XCTAssertEqual(note.pullRequestURL?.absoluteString, "https://github.com/team/project/pull/12446")
        XCTAssertTrue(note.text.contains("Nothing was merged."))
        XCTAssertNil(SupervisorFormat.Note(text: "Result unconfirmed", isAlert: true).pullRequestURL)
    }

    func testVerificationLinksPreserveRoutingAndOptions() throws {
        let raw = "**Post-send verification — paseo:srv_demo finished**\n- **Session:** `paseo:srv_demo` · **Goal:** Finish\n- **Action card:** `fq_1` (options: Wait / Proceed)"
        let rendered = SupervisorLink.verificationMarkdown(raw)
        XCTAssertFalse(rendered.contains("paseo:srv_demo"))
        XCTAssertTrue(rendered.contains("[Open session](openagi://supervisor?thread=paseo%3Asrv_demo)"))
        XCTAssertTrue(rendered.contains("[Review decision](openagi://supervisor?question=fq_1) (options: Wait / Proceed)"))
        XCTAssertEqual(SupervisorLink.questionID(in: try XCTUnwrap(URL(string: "openagi://supervisor?question=fq_1"))), "fq_1")
        XCTAssertNil(SupervisorLink.questionID(in: try XCTUnwrap(URL(string: "https://example.org?question=fq_1"))))
        XCTAssertEqual(SupervisorLink.verificationMarkdown("Example: " + raw), "Example: " + raw)
    }

    func testOpeningAThreadIsNavigationAndNeverAnAnswer() {
        let question = FleetQuestion(id: "q", options: ["yes", "open thread", "opened", "dismiss", "  "],
                                     threadKey: "codex:a", threadKeys: ["codex:a", "codex:b"])
        XCTAssertEqual(SupervisorFormat.answerOptions(question), ["yes"])
        XCTAssertEqual(SupervisorFormat.threadKeys(question), ["codex:a", "codex:b"])
        XCTAssertTrue(SupervisorFormat.answerOptions(FleetQuestion(id: "q", options: ["open thread"])).isEmpty)
    }

    func testThreadsSortWorstFirstThenMostRecent() {
        let threads = [
            FleetThread(key: "g-old", state: "running", lastActivityAt: now.addingTimeInterval(-600)),
            FleetThread(key: "r", state: "needs-human"),
            FleetThread(key: "g-new", state: "running", lastActivityAt: now),
            FleetThread(key: "gray", state: "excluded"),
            FleetThread(key: "y", state: "idle-no-pr"),
        ]
        XCTAssertEqual(SupervisorFormat.sorted(threads).map(\.key), ["r", "y", "g-new", "g-old", "gray"])
        XCTAssertEqual(SupervisorFormat.summary(threads), "1 red · 1 yellow · 2 green · 1 gray")
    }

    func testNamesAndStatesInPlainWords() {
        XCTAssertEqual(SupervisorFormat.name(FleetThread(key: "k", title: "Title", workspace: " ")), "Title")
        XCTAssertEqual(SupervisorFormat.name(FleetThread(key: "")), "Untitled thread")
        XCTAssertEqual(SupervisorFormat.stateLabel("waiting-ci"), "Waiting on CI")
        XCTAssertEqual(SupervisorFormat.stateLabel("brand-new-state"), "Brand new state")
        XCTAssertEqual(SupervisorFormat.stateLabel(nil), "Unknown")
    }

    func testScanLineAndWarning() {
        XCTAssertEqual(SupervisorFormat.scanLine(lastTickAt: nil, autoScan: false, now: now), "Not scanned yet · Auto-scan off")
        XCTAssertEqual(SupervisorFormat.scanLine(lastTickAt: now.addingTimeInterval(-180), autoScan: true, now: now),
                       "Scanned 3m ago · Auto-scan on")
        XCTAssertEqual(SupervisorFormat.warning(FleetState(lastError: .string("boom"))), "Last scan failed: boom")
        XCTAssertEqual(SupervisorFormat.warning(FleetState(snapshot: FleetSnapshot(sourceErrors: ["codex": .string("x"), "claude": .string("y")]))),
                       "Couldn't read claude, codex on the last scan.")
        XCTAssertNil(SupervisorFormat.warning(FleetState()))
    }

    // The hub's freshness banner (src/fleet/freshness.js): each paused or
    // failing source keeps its own reason line; a failed scan still wins.
    func testFreshnessBannerNamesEachSourceAndItsReason() throws {
        let json = """
        {"mode":"auto","enabled":true,"questions":[],"actions":[],
         "freshness":{"status":"degraded","banner":{"tone":"notice",
           "headline":"2 sources are not live. Others keep updating.",
           "lines":["GitHub PRs paused: GitHub API quota (GraphQL budget used up). PR states are from the last good check 15:49 UTC; next try 16:28 UTC.",
                    "Supervisor models paused: OpenAGI model budget is spent for today."],
           "reasons":["github-quota","model-budget"]}}}
        """
        let state = try JSONDecoder().decode(FleetState.self, from: Data(json.utf8))
        XCTAssertEqual(state.freshness?.banner?.reasons, ["github-quota", "model-budget"])
        let warning = try XCTUnwrap(SupervisorFormat.warning(state))
        XCTAssertTrue(warning.hasPrefix("2 sources are not live."))
        XCTAssertTrue(warning.contains("GitHub API quota"))
        XCTAssertTrue(warning.contains("model budget"))
        let duplicateHost = try JSONDecoder().decode(FleetState.self, from: Data(#"{"freshness":{"banner":{"headline":"2 sources are not live.","lines":["Paseo host srv_1 offline: last good check 12:00 UTC.","Paseo host srv_1 offline: last good check 12:01 UTC."],"reasons":["host-offline"]}}}"#.utf8))
        let duplicateWarning = try XCTUnwrap(SupervisorFormat.warning(duplicateHost))
        XCTAssertEqual(duplicateWarning.components(separatedBy: "Paseo host srv_1").count - 1, 1,
                       "one stale source identity should render one line")
        var failed = state
        failed.lastError = .string("boom")
        XCTAssertEqual(SupervisorFormat.warning(failed), "Last scan failed: boom")
        // An older hub, or an all-live one: no banner.
        let live = try JSONDecoder().decode(FleetState.self, from: Data(#"{"freshness":{"status":"live","banner":null}}"#.utf8))
        XCTAssertNil(live.freshness?.banner)
        XCTAssertNil(SupervisorFormat.warning(live))
    }

    func testPullRequestChipAndLink() {
        let pr = FleetPR(ref: "Spshulem/openAGI#112", ci: FleetCI(state: "FAILURE"))
        XCTAssertEqual(SupervisorFormat.prChip(pr), "#112 · CI failing")
        XCTAssertTrue(SupervisorFormat.ciFailing(pr.ci))
        XCTAssertEqual(SupervisorFormat.prURL(pr)?.absoluteString, "https://github.com/Spshulem/openAGI/pull/112")
        XCTAssertNil(SupervisorFormat.prURL(FleetPR(ref: "not a ref", url: "https://evil.example/pull/1")))
        XCTAssertEqual(SupervisorFormat.prNumber("local-branch"), "local-branch")
    }

    // The hub's outcome decides an answer's line: four outcomes, four lines.
    func testCardAnswerOutcomes() throws {
        func note(_ json: String) throws -> SupervisorFormat.Note {
            SupervisorFormat.cardActNote(try JSONDecoder().decode(FleetCardActResult.self, from: Data(json.utf8)))
        }
        XCTAssertEqual(try note(#"{"result":{"ok":true,"kind":"answer","status":"sent","outcome":"delivered","delivery":{"status":"sent","outcome":"delivered"}}}"#),
                       .init(text: "Sent to the agent.", isAlert: false))
        XCTAssertEqual(try note(#"{"result":{"ok":true,"kind":"answer","status":"queued","outcome":"queued","delivery":{"status":"queued","outcome":"queued"}}}"#),
                       .init(text: "Queued. It goes to the agent as soon as it can take it.", isAlert: false))
        XCTAssertEqual(try note(#"{"result":{"ok":true,"kind":"answer","status":"queued","outcome":"queued","delivery":{"status":"queued","outcome":"queued","detail":"Saved. It goes to the agent once the Mac can type (secure input is on)."}}}"#),
                       .init(text: "Saved. It goes to the agent once the Mac can type (secure input is on).", isAlert: false))
        XCTAssertEqual(try note(#"{"result":{"ok":false,"kind":"answer","status":"blocked","outcome":"ambiguous","delivery":{"status":"blocked","outcome":"ambiguous","detail":"turn confirmation timed out"}}}"#),
                       .init(text: "May have reached the agent; not confirmed yet. Not sent again: check the chat before answering again.", isAlert: true))
        XCTAssertEqual(try note(#"{"result":{"ok":false,"kind":"answer","status":"blocked","outcome":"refused","delivery":{"status":"blocked","outcome":"refused","detail":"the chat is archived; nothing was sent"}}}"#),
                       .init(text: "Not sent: the chat is archived; nothing was sent", isAlert: true))
        // An older hub: no outcome, status decides as before.
        XCTAssertEqual(SupervisorFormat.deliveryNote(FleetDelivery(status: "queued", detail: "Saved."), fallback: "x").isAlert, false)
    }

    func testDeliveryNotesAndFailures() {
        XCTAssertEqual(SupervisorFormat.deliveryNote(FleetDelivery(status: "sent"), fallback: "Answered."),
                       .init(text: "Sent to the agent.", isAlert: false))
        XCTAssertEqual(SupervisorFormat.deliveryNote(FleetDelivery(status: "blocked", detail: " offline "), fallback: "x"),
                       .init(text: "Not sent. Couldn't reach the agent: offline", isAlert: true))
        XCTAssertEqual(SupervisorFormat.deliveryNote(nil, fallback: "Answered."), .init(text: "Answered.", isAlert: false))
        // Held behind a permission prompt only when the hub queued it; one it
        // could not queue is a failure (and the reply text is kept).
        XCTAssertFalse(SupervisorFormat.deliveryNote(FleetDelivery(status: "queued", permissionRequired: true), fallback: "x").isAlert)
        let notQueued = SupervisorFormat.deliveryNote(FleetDelivery(status: "blocked", detail: "the queue is full", permissionRequired: true), fallback: "x")
        XCTAssertTrue(notQueued.isAlert)
        XCTAssertFalse(notQueued.text.hasPrefix("Held"), notQueued.text)
        XCTAssertFalse(SupervisorFormat.failureNote(.transport(URLError(.timedOut))).isAlert)
        XCTAssertEqual(SupervisorFormat.failureNote(.conflict).text, "Already answered or changed. Nothing was sent.")
        XCTAssertEqual(SupervisorFormat.errorCopy(.unauthorized).headline, "Supervisor isn't open to this phone.")
    }

    func testProposedNudgesForAThread() {
        let thread = FleetThread(key: "t1")
        let actions = [
            FleetAction(id: "a", status: "proposed", threadKey: "t1"),
            FleetAction(id: "b", status: "sent", threadKey: "t1"),
            FleetAction(id: "c", status: "proposed", targetKey: "t1"),
            FleetAction(id: "d", status: "proposed", threadKey: "t2"),
        ]
        XCTAssertEqual(SupervisorFormat.proposed(for: thread, in: actions).map(\.id), ["a", "c"])
    }

    func testLifelogDayAndMeta() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        let start = ISO8601DateFormatter().date(from: "2026-09-28T22:40:00Z")!
        XCTAssertEqual(LifelogFormat.dayString(start, calendar: calendar), "2026-09-28")
        XCTAssertEqual(LifelogFormat.dayString(ISO8601DateFormatter().date(from: "2026-09-29T02:00:00Z")!, calendar: calendar), "2026-09-28")
        let moment = LifelogMoment(id: "1", deviceName: "Spencer's G2", at: start, endAt: start.addingTimeInterval(720))
        XCTAssertEqual(LifelogFormat.meta(moment, calendar: calendar), "3:40 PM – 3:52 PM · Spencer's G2")
        XCTAssertEqual(LifelogFormat.errorCopy(.notFound).headline, "Update OpenAGI on your main.")
    }

    func testResolvedCardsSynthesizesFallbackFromLegacyQuestionsAndPrefersEnrichedCards() {
        let legacy = FleetState(
            snapshot: FleetSnapshot(threads: [
                FleetThread(key: "codex:fixture", title: "Synthetic review thread", workspace: "Demo workspace", state: "needs-human"),
                FleetThread(key: "claude:run", state: "running"),
                FleetThread(key: "paseo:ci", state: "waiting-ci"),
            ]),
            questions: [
                FleetQuestion(id: "context-fixture", title: "Review the synthetic request",
                              body: "Read the recent activity before choosing a response.",
                              options: ["yes", "no", "open thread"], kind: "agent-ask", threadKey: "codex:fixture")
            ]
        )
        let synthesized = SupervisorFormat.resolvedCards(legacy)
        XCTAssertEqual(synthesized.count, 1)
        XCTAssertEqual(synthesized[0].id, "question:context-fixture")
        XCTAssertEqual(synthesized[0].questionId, "context-fixture")
        XCTAssertEqual(synthesized[0].workspace, "Demo workspace")
        XCTAssertEqual(synthesized[0].options, ["yes", "no"])
        XCTAssertEqual(SupervisorFormat.activePill(legacy), "1 running · 1 CI")

        let enrichedCard = SupervisorCard(
            id: "pr:Spshulem/openAGI#283",
            kind: "pr_ready",
            kindLabel: "PR ready",
            headline: "Merge PR #283",
            primaryAction: SupervisorCardAction(op: "merge", label: "Merge PR")
        )
        let enriched = FleetState(
            cards: [enrichedCard],
            autonomy: SupervisorAutonomy(handledCount: 4, totalDecisions: 5, autonomousPercent: 80),
            activeSummary: SupervisorActiveSummary(running: 2, waitingCi: 0, needsYou: 1, total: 3)
        )
        XCTAssertEqual(SupervisorFormat.resolvedCards(enriched), [enrichedCard])
        XCTAssertEqual(SupervisorFormat.activePill(enriched), "2 running")
        XCTAssertEqual(SupervisorFormat.autonomyLine(enriched.autonomy), "Handled 4 routine decisions · 80% autonomous")
        XCTAssertEqual(
            SupervisorFormat.cardActNote(FleetCardActResult(ok: true, status: "ci_pending_watch", message: "CI still running — watching.")),
            .init(text: "CI still running — watching.", isAlert: false)
        )
        XCTAssertTrue(
            SupervisorFormat.cardActNote(FleetCardActResult(ok: false, status: "ci_failed", message: "Checks failed.")).isAlert
        )
    }

    func testDecodesLiveDaemonWirePayloadsAndFallbackSearch() throws {
        let decoder = JSONDecoder()

        let haltedJSON = Data("""
        {"result":{"ok":false,"status":"halted","reason":"ci_failed","detail":"Checks failing on lint"},"state":{"mode":"auto"}}
        """.utf8)
        let halted = try decoder.decode(FleetCardActResult.self, from: haltedJSON)
        XCTAssertFalse(halted.ok)
        XCTAssertEqual(halted.status, "halted")
        XCTAssertEqual(halted.reason, "ci_failed")
        XCTAssertEqual(halted.message, "Checks failing on lint")
        XCTAssertEqual(halted.state?.mode, "auto")
        XCTAssertEqual(SupervisorFormat.cardActNote(halted), .init(text: "Checks failing on lint", isAlert: true))

        for (status, detail) in [
            ("watching_ci", "Watching CI until green."),
            ("queued_when_green", "Queued squash auto-merge."),
            ("merged", "Merged #285 via squash."),
            ("updated", "Preference saved.")
        ] {
            let payload = Data("""
            {"result":{"status":"\(status)","detail":"\(detail)"},"state":{"mode":"propose"}}
            """.utf8)
            let decoded = try decoder.decode(FleetCardActResult.self, from: payload)
            XCTAssertTrue(decoded.ok, "Expected ok=true for \(status)")
            XCTAssertEqual(SupervisorFormat.cardActNote(decoded), .init(text: detail, isAlert: false))
        }

        let stateJSON = Data("""
        {
          "mode": "auto",
          "preferences": {
            "mergePolicy": "manual_confirm",
            "cadence": "quiet_until_ready",
            "autoSlices": {
              "in_scope_test_fix": "auto",
              "rebase_onto_main": "ask",
              "safe_ci_rerun": "auto"
            }
          },
          "autonomy": {
            "handledToday": 3,
            "autonomyPercent": 75,
            "recentActions": [
              {"id": "fa_1", "slice": "safe_ci_rerun", "summary": "Reran flaky CI", "reverted": true}
            ]
          }
        }
        """.utf8)
        let state = try decoder.decode(FleetState.self, from: stateJSON)
        XCTAssertEqual(state.preferences?.cadence, "quiet_until_ready")
        XCTAssertEqual(state.preferences?.autoSlices, ["in_scope_test_fix", "safe_ci_rerun"])
        XCTAssertEqual(state.autonomy?.handledCount, 3)
        XCTAssertEqual(state.autonomy?.autonomousPercent, 75)
        XCTAssertEqual(state.autonomy?.recentActions.first?.vetoed, true)
        XCTAssertEqual(SupervisorFormat.autonomyLine(state.autonomy), "Handled 3 routine decisions · 75% autonomous")

        let threads = [
            FleetThread(key: "codex:auth", title: "OAuth refresh bug", workspace: "api", repo: "acme/api",
                        branch: "fix/oauth", state: "running", pr: FleetPR(ref: "acme/api#88"), lastAgentText: "Added refresh retry"),
            FleetThread(key: "claude:billing", title: "Invoice export", workspace: "web", state: "idle-no-pr")
        ]
        let hits = SupervisorFormat.fallbackSearchHits(threads, query: "acme/api#88")
        XCTAssertEqual(hits.map(\.key), ["codex:auth"])
        XCTAssertEqual(hits.first?.snippet, "Added refresh retry")
        XCTAssertTrue(hits.first?.live == true)
    }

    func testFormatsOpaqueKeysFiltersWorkspaceIdsAndDecodesRichCardContext() throws {
        XCTAssertEqual(
            SupervisorFormat.name(FleetThread(key: "paseo:srv_4x2crHynU7yi.2ba43988-ba6b-4f7d-b8df-a8feb2378572")),
            "Paseo session · 2ba43988"
        )
        XCTAssertEqual(
            SupervisorFormat.name(FleetThread(key: "paseo:srv_4x2crHynU7yi.2ba43988", title: "Mobile Auth Fix", workspace: "wks_9f8e7d6c")),
            "Mobile Auth Fix"
        )

        let readyCard = SupervisorCard(
            id: "fq_9869",
            kind: "merge_ready",
            kindLabel: "PR Ready",
            headline: "#9869 · fix(auth): retry expired mobile session tokens",
            ciState: "SUCCESS"
        )
        let badge = SupervisorFormat.statusBadge(
            thread: FleetThread(key: "paseo:srv_4x2crHynU7yi.2ba43988", state: "ready-needs-human"),
            card: readyCard
        )
        XCTAssertEqual(badge.health, .green)
        XCTAssertEqual(badge.label, "PR Ready · CI passing")

        let failedBadge = SupervisorFormat.statusBadge(
            thread: FleetThread(key: "paseo:srv_4x2crHynU7yi.red1", state: "waiting-ci"),
            card: SupervisorCard(id: "fq_red", kind: "ci_failed", kindLabel: "CI Failed", headline: "#9899", ciState: "FAILURE")
        )
        XCTAssertEqual(failedBadge.health, .red)
        XCTAssertEqual(failedBadge.label, "CI Failed · CI failing")

        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let richCardJSON = Data("""
        {
          "id": "fq_207632e8558d4641",
          "questionId": "fq_207632e8558d4641",
          "kind": "merge_ready",
          "kindLabel": "PR Ready",
          "headline": "#9869 · fix(auth): retry expired mobile session tokens",
          "sessionTitle": "Fix mobile auth token refresh & drawer",
          "summary": "+142 / -38 · 4 files — Fixes silent token expiry on resume.",
          "agentSummary": "Implemented token refresh retry and verified drawer state.",
          "threadKey": "paseo:srv_4x2crHynU7yi.2ba43988-ba6b-4f7d-b8df-a8feb2378572",
          "prRef": "buildbetter-app/buildbetter#9869",
          "prUrl": "https://github.com/buildbetter-app/buildbetter/pull/9869",
          "ciState": "SUCCESS",
          "options": ["approved", "later"],
          "primaryAction": {"op": "merge", "label": "Merge PR"},
          "extraActions": [{"op": "merge_and_deploy", "label": "Merge & Deploy"}],
          "prContext": {
            "ref": "buildbetter-app/buildbetter#9869",
            "url": "https://github.com/buildbetter-app/buildbetter/pull/9869",
            "title": "fix(auth): retry expired mobile session tokens",
            "bodySummary": "Fixes silent token expiry on resume.",
            "additions": 142,
            "deletions": 38,
            "changedFiles": 4,
            "files": ["src/auth/refresh.ts", "src/ui/Drawer.tsx"],
            "gates": [{"label": "UI QA", "state": "missing"}],
            "ciState": "SUCCESS"
          },
          "recentMessages": [
            {"role": "user", "text": "Ship the mobile auth token refresh fix", "at": "2026-11-15T08:00:00Z"},
            {"role": "assistant", "text": "Implemented token refresh retry.", "at": "2026-11-15T08:15:00Z"}
          ],
          "openChat": {
            "app": "paseo",
            "serverId": "srv_4x2crHynU7yi",
            "agentId": "2ba43988-ba6b-4f7d-b8df-a8feb2378572"
          }
        }
        """.utf8)
        let card = try decoder.decode(SupervisorCard.self, from: richCardJSON)
        XCTAssertEqual(card.sessionTitle, "Fix mobile auth token refresh & drawer")
        XCTAssertEqual(card.agentSummary, "Implemented token refresh retry and verified drawer state.")
        XCTAssertEqual(card.extraActions.map(\.label), ["Merge & Deploy"])
        XCTAssertEqual(SupervisorFormat.diffStatLine(card.prContext), "+142 / -38 · 4 files")
        XCTAssertEqual(card.prContext?.files.count, 2)
        XCTAssertEqual(card.prContext?.gates.first?.label, "UI QA")
        XCTAssertEqual(card.recentMessages.count, 2)
        XCTAssertEqual(card.openChat?.serverId, "srv_4x2crHynU7yi")
    }

    func test503ErrorCopyDistinguishesSupervisorDisabledFromRealServerReasons() {
        // Explicit supervisor disabled -> "Supervisor isn't running on this daemon."
        let disabled = DaemonError.server(503, "Fleet supervisor is not available.")
        XCTAssertTrue(SupervisorFormat.isUnavailable(disabled))
        XCTAssertEqual(SupervisorFormat.errorCopy(disabled).headline, "Supervisor isn't running on this daemon.")

        let agentDisabled = DaemonError.server(503, "agent-host-disabled")
        XCTAssertTrue(SupervisorFormat.isUnavailable(agentDisabled))
        XCTAssertEqual(SupervisorFormat.errorCopy(agentDisabled).headline, "Supervisor isn't running on this daemon.")

        // Remote node offline -> clear host offline copy, NOT "Supervisor isn't running"!
        let offline = DaemonError.server(503, "remote_node_offline: Mac Studio unreachable")
        XCTAssertFalse(SupervisorFormat.isUnavailable(offline))
        XCTAssertNotEqual(SupervisorFormat.errorCopy(offline).headline, "Supervisor isn't running on this daemon.")
        XCTAssertTrue(SupervisorFormat.errorCopy(offline).headline.lowercased().contains("offline"))

        // Overloaded / 503 -> clear overload copy
        let overloaded = DaemonError.server(503, "Upstream model overloaded (503)")
        XCTAssertFalse(SupervisorFormat.isUnavailable(overloaded))
        XCTAssertTrue(SupervisorFormat.errorCopy(overloaded).headline.lowercased().contains("overloaded"))

        // Specific server error -> surfaces exact message and LocalizedError never prints raw enum debug
        let specific = DaemonError.server(503, "Transcript reading is not available.")
        XCTAssertFalse(SupervisorFormat.isUnavailable(specific))
        XCTAssertEqual(SupervisorFormat.errorCopy(specific).headline, "Transcript reading is not available.")
        XCTAssertEqual(specific.localizedDescription, "Transcript reading is not available.")
        XCTAssertFalse(specific.localizedDescription.contains("DaemonError"))
    }

    func testInvalidThreadKeyErrorCopyNeverBlamesReachability() {
        let copy = SupervisorFormat.errorCopy(.invalidThreadKey)
        XCTAssertEqual(copy.headline, "Can't open this thread.")
        XCTAssertFalse(copy.headline.lowercased().contains("reach openagi"))
        XCTAssertEqual(SupervisorFormat.failureNote(.invalidThreadKey).text, "Can't open this thread.")
    }
}
