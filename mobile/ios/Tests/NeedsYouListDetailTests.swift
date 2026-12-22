import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

/// Needs You on iPhone: which cards are listed and counted, what each row
/// says, and what the decision screen offers. Uses the synthetic review
/// fixture (long and noisy titles, FYIs mixed in).
final class NeedsYouListDetailTests: XCTestCase {
    private func fixture() throws -> FleetState {
        try JSONDecoder().decode(FleetState.self, from: Data(UITestNeedsYouFixture.stateJSON.utf8))
    }

    func testOnlyActionableCardsAreListedAndCounted() throws {
        let state = try fixture()
        XCTAssertEqual(state.cards.count, 15)
        let listed = SupervisorFormat.resolvedCards(state)
        XCTAssertEqual(listed.count, 12, "FYIs and completions are not Needs You")
        XCTAssertFalse(listed.contains { $0.id.hasPrefix("fyi-") })
        XCTAssertEqual(SupervisorAttentionCounting.needsYouTotal(needsYouFlags: state.cards.map(\.needsYou), pendingApprovals: 0), listed.count)
    }

    func testDigestKeepsContextOrderAndDropsRepeats() throws {
        let card = try XCTUnwrap(try fixture().cards.first { $0.id == "ny-deploy" })
        let digest = card.needsYouDigest
        XCTAssertEqual(Array(digest.sections.map(\.kind).prefix(5)), [.goal, .state, .blocker, .decision, .recommendation])
        // brief.whatChanged and summary carry the same text: shown once.
        XCTAssertEqual(digest.sections(.state).count, 1)
        XCTAssertEqual(digest.reason, "Merging deploys to production. Only you can approve a production deploy.")
        XCTAssertEqual(card.needsYouBadge, SupervisorNeedsYouBadge(text: "Risky", tone: .caution))
        XCTAssertEqual(card.needsYouProject, "atlas")
    }

    func testFailingChecksOutrankRiskInTheBadge() throws {
        let card = try XCTUnwrap(try fixture().cards.first { $0.id == "ny-ci" })
        XCTAssertEqual(card.needsYouBadge, SupervisorNeedsYouBadge(text: "Checks failing", tone: .alert))
    }

    func testAgentOptionsBecomeTheDecisionAndReplyUsesTheChat() {
        let card = SupervisorCard(id: "c", kind: "agent-ask", headline: "Which region?", threadKey: "codex:a",
                                  options: ["us-east-2", "eu-west-1", "open thread", "dismiss"])
        let actions = NeedsYouActions(card: card)
        XCTAssertEqual(actions.decisions.map(\.label), ["Us-east-2", "Eu-west-1"])
        XCTAssertEqual(actions.decisions.map(\.value), ["us-east-2", "eu-west-1"])
        XCTAssertEqual(actions.decisions.first?.op, "answer")
        XCTAssertTrue(actions.canReply, "a thread can be answered from the one Supervisor composer")
        XCTAssertEqual(actions.dismiss.op, "dismiss")
    }

    // Later must stay a snooze: relabelling it "Dismiss" hid that it comes
    // back, and sending it with value "dismiss" made the hub close it.
    func testMergeReadyKeepsItsPrimaryAndOffersLaterApartFromDismiss() {
        let card = SupervisorCard(id: "m", kind: "merge_ready", headline: "PR #77 ready",
                                  primaryAction: SupervisorCardAction(op: "merge", label: "Merge"),
                                  secondaryAction: SupervisorCardAction(op: "defer", label: "Later", value: "later"),
                                  extraActions: [SupervisorCardAction(op: "dismiss", label: "Dismiss"),
                                                 SupervisorCardAction(op: "merge_deploy", label: "Merge & deploy")])
        let actions = NeedsYouActions(card: card)
        XCTAssertEqual(actions.decisions.map(\.label), ["Merge", "Merge & deploy"])
        XCTAssertEqual(actions.later?.label, "Later")
        XCTAssertEqual(actions.later?.op, "defer")
        XCTAssertNil(actions.later?.value, "Later is never sent with value dismiss")
        XCTAssertEqual(actions.dismiss.label, "Dismiss…")
        XCTAssertEqual(actions.dismiss.op, "dismiss")
        XCTAssertTrue(actions.dismiss.destructive)
    }

    // A generic dismiss is a no-op for a preference prompt on the hub, so the
    // card came back on the next scan; it keeps its own "Keep current".
    func testPreferencePromptKeepsItsOwnKeepAction() {
        let card = SupervisorCard(id: "pref:cadence", kind: "preference", headline: "Ping less often?",
                                  primaryAction: SupervisorCardAction(op: "preference", label: "Quiet until ready", value: "cadence:quiet_until_ready"),
                                  secondaryAction: SupervisorCardAction(op: "preference", label: "Keep current", value: "keep:cadence"))
        let actions = NeedsYouActions(card: card)
        XCTAssertNil(actions.later, "A preference prompt has no snooze")
        XCTAssertEqual(actions.dismiss.op, "preference")
        XCTAssertEqual(actions.dismiss.value, "keep:cadence")
        XCTAssertEqual(actions.dismiss.label, "Keep current")
        XCTAssertFalse(CardFollowUp.isDismiss(actions.dismiss), "Not confirmed as a dismiss")

        let bare = SupervisorCard(id: "pref:x", kind: "preference", headline: "?")
        XCTAssertEqual(CardFollowUp.keep(for: bare).op, "defer")
        XCTAssertNil(CardFollowUp.keep(for: bare).value, "The hub derives keep:<id> from a defer with no value")
    }

    func testCompletionOffersNoDecision() {
        let card = SupervisorCard(id: "d", kind: "completed", headline: "Finished", canReply: true,
                                  primaryAction: SupervisorCardAction(op: "open_chat", label: "View Chat"))
        let actions = NeedsYouActions(card: card)
        XCTAssertTrue(actions.decisions.isEmpty)
        XCTAssertTrue(actions.canReply)
        XCTAssertNil(actions.later, "A notice has nothing to come back to")
        XCTAssertEqual(actions.dismiss.label, "Dismiss update")
        XCTAssertFalse(actions.dismiss.destructive, "Clearing a notice is not confirmed")
    }

    func testMetaNamesTheThemeAndAge() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let card = SupervisorCard(id: "x", headline: "H", noticedAt: now.addingTimeInterval(-3 * 3600), subchannel: "atlas/Checkout")
        let meta = card.needsYouMeta(now: now)
        XCTAssertTrue(meta?.hasPrefix("/Checkout · ") == true, meta ?? "nil")
    }

    func testCurrentStateLeadsAndWhatChangedBecomesEvidence() {
        let card = SupervisorCard(id: "c", headline: "Ship it?", decisionFact: "Production needs you.",
                                  brief: SupervisorCardBrief(context: "Ship checkout", currentState: "Green and staged.",
                                                             whatChanged: "Rebased on main; 3 visual changes.",
                                                             decision: "Ship now or Monday?"))
        let digest = card.needsYouDigest
        XCTAssertEqual(digest.sections(.state).first?.text, "Green and staged.")
        XCTAssertEqual(digest.sections(.evidence).first?.text, "Rebased on main; 3 visual changes.")
        let older = SupervisorCard(id: "o", headline: "Ship it?", brief: SupervisorCardBrief(whatChanged: "Rebased on main."))
        XCTAssertEqual(older.needsYouDigest.sections(.state).first?.text, "Rebased on main.")
    }

    func testReviewPlanRevealsThePlanAndIsNeverSentAsAnAnswer() {
        let plan = SupervisorSuggestionPlan(label: "Fix plan", nextAction: "Patch the parser", acceptance: "Tests pass")
        let card = SupervisorCard(id: "s", kind: "suggestion", headline: "Parser keeps failing",
                                  options: ["Fix it", "Review plan", "Not now", "Never"], plan: plan)
        let actions = NeedsYouActions(card: card)
        XCTAssertTrue(actions.reviewsPlan)
        XCTAssertEqual(actions.decisions.map(\.label), ["Fix it", "Not now", "Never"])
        XCTAssertFalse(actions.decisions.contains { $0.value == "Review plan" })
        // Without a plan to show, the option is the agent's own answer.
        let planless = SupervisorCard(id: "p", kind: "suggestion", headline: "H", options: ["Review plan"])
        XCTAssertFalse(NeedsYouActions(card: planless).reviewsPlan)
        XCTAssertEqual(NeedsYouActions(card: planless).decisions.map(\.value), ["Review plan"])
    }

    func testAnswerQuestionIsTypedInTheSupervisorChat() {
        let card = SupervisorCard(id: "q", kind: "suggestion", headline: "Clarify net 30", canReply: false,
                                  options: ["Answer question"],
                                  primaryAction: SupervisorCardAction(op: "answer", label: "Answer question", value: "Answer question"))
        let actions = NeedsYouActions(card: card)
        XCTAssertTrue(actions.answersInChat)
        XCTAssertTrue(actions.canReply)
        XCTAssertTrue(actions.decisions.isEmpty, "never sent as an answer without the typed reply")
    }

    func testCardActionDecodesOptionalInputHintsAndDetectsInputSeekingPlaceholders() throws {
        let withHints = try JSONDecoder().decode(SupervisorCardAction.self, from: Data("""
            {
                "op": "answer",
                "label": "Choose a domain",
                "value": "choose_domain",
                "requiresInput": true,
                "inputPrompt": "Which domain should we configure?",
                "inputPlaceholder": "share.buildbetter.app"
            }
            """.utf8))
        XCTAssertEqual(withHints.requiresInput, true)
        XCTAssertEqual(withHints.inputPrompt, "Which domain should we configure?")
        XCTAssertEqual(withHints.inputPlaceholder, "share.buildbetter.app")
        XCTAssertTrue(withHints.needsCustomInput)

        let legacyApprove = try JSONDecoder().decode(SupervisorCardAction.self, from: Data("""
            { "op": "answer", "label": "Approve", "value": "approve" }
            """.utf8))
        XCTAssertNil(legacyApprove.requiresInput)
        XCTAssertFalse(legacyApprove.needsCustomInput)

        let heuristicOwner = SupervisorCardAction(op: "answer", label: "Identify TikTok owner", value: "Identify TikTok owner")
        XCTAssertTrue(heuristicOwner.needsCustomInput)

        let card = SupervisorCard(id: "domain-card", headline: "Configure share domain", summary: "Pick a custom domain before deploy.")
        let request = NeedsYouAnswerComposerRequest(card: card, action: withHints)
        XCTAssertEqual(request.prompt, "Which domain should we configure?")
        XCTAssertEqual(request.placeholder, "share.buildbetter.app")
        XCTAssertEqual(request.contextSummary, "Pick a custom domain before deploy.")

        let domainDefaultRequest = NeedsYouAnswerComposerRequest(card: card, action: nil)
        XCTAssertEqual(domainDefaultRequest.prompt, "Provide your custom answer")
        XCTAssertEqual(domainDefaultRequest.placeholder, "Type domain (e.g. share.buildbetter.app)…")

        let genericCard = SupervisorCard(id: "generic-card", headline: "Approve rollout timing")
        let genericRequest = NeedsYouAnswerComposerRequest(card: genericCard, action: nil)
        XCTAssertEqual(genericRequest.prompt, "Provide your custom answer")
        XCTAssertEqual(genericRequest.placeholder, "Type your answer…")
    }

    func testMergeCodingSearchHitsAddsImportedChatsAndDeduplicatesByThreadKey() {
        let fleetHits = [
            FleetSearchHit(key: "paseo:live-1", title: "Live Paseo thread", workspace: "openAGI", live: true),
            FleetSearchHit(key: "coding:chat-already-present", title: "Already listed", workspace: "Codex", live: false),
        ]
        let codingHits = [
            CodingSearchHit(
                eventId: "ev-1",
                chatId: "live-1",
                projectId: "proj-1",
                hostNodeId: "mac",
                sourceKind: "paseo",
                archived: false,
                ts: "2026-12-08T12:00:00Z",
                role: "assistant",
                snippet: "Duplicate of live paseo thread"
            ),
            CodingSearchHit(
                eventId: "ev-2",
                chatId: "chat-already-present",
                projectId: "proj-1",
                hostNodeId: "mac",
                sourceKind: "codex",
                archived: false,
                ts: "2026-12-08T11:00:00Z",
                role: "assistant",
                snippet: "Duplicate coding key"
            ),
            CodingSearchHit(
                eventId: "ev-3",
                chatId: "ag-99",
                projectId: "proj-2",
                hostNodeId: "mac",
                sourceKind: "antigravity",
                archived: true,
                ts: "2026-12-08T10:00:00Z",
                role: "assistant",
                snippet: "Fixed <mark>OAuth</mark> callback in Antigravity session"
            ),
            CodingSearchHit(
                eventId: "ev-4",
                chatId: "ag-99",
                projectId: "proj-2",
                hostNodeId: "mac",
                sourceKind: "antigravity",
                archived: true,
                ts: "2026-12-08T09:00:00Z",
                role: "user",
                snippet: "Second hit in same chat should dedupe"
            ),
        ]

        let merged = SupervisorFormat.mergeCodingSearchHits(codingHits, into: fleetHits)
        XCTAssertEqual(merged.map(\.key), ["paseo:live-1", "coding:chat-already-present", "coding:ag-99"])
        XCTAssertEqual(merged.last?.workspace, "Antigravity")
        XCTAssertEqual(merged.last?.state, "archived")
        XCTAssertEqual(merged.last?.snippet, "Fixed OAuth callback in Antigravity session")
    }
}
