import XCTest
@testable import OpenAGI

final class ApprovalDedupeAndStatusCardTests: XCTestCase {
  func testCoveredApprovalCodesExtractsCodesFromCardOptions() {
    let cards = [
      SyncedDecisionCard(
        id: "card-1",
        title: "Send to Android",
        summary: "Code 36",
        kind: "approval",
        options: [
          .init(label: "Approve (yes 36)", reply: "yes 36", style: "primary"),
          .init(label: "Cancel (no 36)", reply: "no 36", style: "secondary")
        ]
      ),
      SyncedDecisionCard(
        id: "card-2",
        title: "Send to Unify iOS/Android",
        summary: "Code 81",
        kind: "approval",
        options: [
          .init(label: "Approve (yes 81)", reply: "yes 81", style: "primary"),
          .init(label: "Cancel (no 81)", reply: "no 81", style: "secondary")
        ]
      ),
      SyncedDecisionCard(
        id: "card-3",
        title: "Send to Defense Chronicles",
        summary: "Code 16",
        kind: "approval",
        options: [
          .init(label: "Approve (yes 16)", reply: "yes 16", style: "primary"),
          .init(label: "Cancel (no 16)", reply: "no 16", style: "secondary")
        ]
      )
    ]
    let covered = WorkspaceMarkdownSectionGrouper.coveredApprovalCodes(from: cards)
    XCTAssertEqual(covered, Set(["36", "81", "16"]))
  }

  func testOpenOwnerCallsOverrideProgressAndStopAtNextSection() {
    let items = WorkspaceMarkdownSectionGrouper.group([
      .heading(level: 2, text: "Needs your call"),
      .heading(level: 3, text: "Demo recording"),
      .bulletList(["**Status:** preparing", "**Next:** choose a format"]),
      .heading(level: 2, text: "In progress"),
      .paragraph("**Launch film**"),
      .bulletList(["**Done:** edit", "**Owner question:** Publish now?"]),
      .paragraph("**Export**"),
      .bulletList(["**Status:** encoding", "**Next:** upload"])
    ])
    XCTAssertEqual(items.compactMap { item -> String? in
      if case let .statusCard(card) = item { return card.badgeLabel }
      return nil
    }, ["Needs you", "Needs you", "Active"])
  }

  func testSectionGrouperBuildsStatusCardsForMultiProjectReply() {
    let blocks: [WorkspaceMarkdownBlock] = [
      .paragraph("Four store-submission messages landed. None of the submissions is finished."),
      .paragraph("**BoB W3/W4 (share a copy + pinned channels)**"),
      .bulletList([
        "**Status:** back at work on PR #12469.",
        "**Not done:** needs a reviewer's approval first."
      ]),
      .paragraph("**Defense Chronicles (Android)**"),
      .bulletList([
        "**Done:** signed AAB and trailer staged.",
        "**Blocker:** AI QA Video Benchmarks isn't available in its session."
      ])
    ]
    let grouped = WorkspaceMarkdownSectionGrouper.group(blocks)
    XCTAssertEqual(grouped.count, 3)

    guard case .block(.paragraph) = grouped[0] else {
      return XCTFail("Expected intro paragraph block")
    }
    guard case let .statusCard(bob) = grouped[1] else {
      return XCTFail("Expected BoB status card")
    }
    XCTAssertEqual(bob.title, "BoB W3/W4 (share a copy + pinned channels)")
    XCTAssertEqual(bob.tone, .needsReview)
    XCTAssertEqual(bob.badgeLabel, "Needs review")
    XCTAssertEqual(bob.rows.count, 2)
    XCTAssertEqual(bob.rows[0].label, "Status")

    guard case let .statusCard(dc) = grouped[2] else {
      return XCTFail("Expected Defense Chronicles status card")
    }
    XCTAssertEqual(dc.title, "Defense Chronicles (Android)")
    XCTAssertEqual(dc.tone, .blocked)
    XCTAssertEqual(dc.badgeLabel, "Blocked")
  }

  func testSectionGrouperClassifiesPausedAndOnHoldTitlesInsteadOfActive() {
    let items = WorkspaceMarkdownSectionGrouper.group([
      .heading(level: 3, text: "Keeping"),
      .bulletList(["**Sales, Meta:** Workflows short control.", "**Spend:** $270"]),
      .heading(level: 3, text: "Not promoting yet"),
      .bulletList(["**Success, Meta:** tracking broken.", "**Verdict:** hold expansion"]),
      .heading(level: 3, text: "Already ended or paused"),
      .bulletList(["**LinkedIn, Reddit:** zero delivery.", "**TikTok:** needs login"])
    ])
    let cards = items.compactMap { item -> WorkspaceStatusCardSection? in
      if case let .statusCard(card) = item { return card }
      return nil
    }
    XCTAssertEqual(cards.count, 3)
    XCTAssertEqual(cards[0].badgeLabel, "Active")
    XCTAssertEqual(cards[0].tone, .active)
    XCTAssertEqual(cards[1].badgeLabel, "On hold")
    XCTAssertEqual(cards[1].tone, .needsReview)
    XCTAssertEqual(cards[2].badgeLabel, "Paused")
    XCTAssertEqual(cards[2].tone, .muted)
  }

  func testSectionGrouperLeavesSingleSectionAsPlainMarkdown() {
    let blocks: [WorkspaceMarkdownBlock] = [
      .heading(level: 3, text: "Only one project"),
      .bulletList([
        "**Status:** working.",
        "**Next:** finish tests."
      ])
    ]
    let grouped = WorkspaceMarkdownSectionGrouper.group(blocks)
    XCTAssertEqual(grouped.count, 2)
    if case .statusCard = grouped[0] {
      XCTFail("Single section should stay plain Markdown")
    }
  }

  func testDecisionResolverClearsApprovedCardsImmediatelyAndKeepsRemainingOpen() {
    let card10 = SyncedDecisionCard(
      id: "approval-10",
      title: "Send to Defense Chronicles Android",
      summary: "Say 'yes 10' to send.",
      kind: "approval",
      badges: [.init(label: "Code 10", tone: "warn"), .init(label: "Not yet run", tone: "neutral")],
      options: [
        .init(label: "Approve (yes 10)", reply: "yes 10", style: "primary"),
        .init(label: "Cancel (no 10)", reply: "no 10", style: "secondary")
      ]
    )
    let card39 = SyncedDecisionCard(
      id: "approval-39",
      title: "Send to OpenAGI Android",
      summary: "Say 'yes 39' to send.",
      kind: "approval",
      badges: [.init(label: "Code 39", tone: "warn"), .init(label: "Not yet run", tone: "neutral")],
      options: [
        .init(label: "Approve (yes 39)", reply: "yes 39", style: "primary"),
        .init(label: "Cancel (no 39)", reply: "no 39", style: "secondary")
      ]
    )

    let msgApprovals = SyncedSupervisorMessage(
      id: "m1",
      role: "assistant",
      text: "Reply yes 10 and yes 39 to send them.",
      at: "2026-12-20T23:26:10Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: [],
      decisionCards: [card10, card39]
    )
    let msgBrief = SyncedSupervisorMessage(
      id: "m2",
      role: "assistant",
      text: "Portfolio brief — Defense Chronicles is waiting on code 10.",
      at: "2026-12-20T23:29:21Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: []
    )

    // 1. Both pending -> 2 active cards
    let initial = [msgApprovals, msgBrief]
    let initialPulse = SupervisorChatPulseCalculator.compute(messages: initial, threads: [])
    let activeBefore = SupervisorChatDecisionResolver.activeDecisionCards(
      in: initial,
      pendingApprovals: initialPulse.pendingApprovals
    )
    XCTAssertEqual(activeBefore.map(\.id), ["approval-10", "approval-39"])

    // 2. User sends "yes 10" -> approval-10 immediately resolves; ONLY approval-39 stays in right rail
    let withYes10 = initial + [
      SyncedSupervisorMessage(id: "u1", role: "user", text: "yes 10", at: "2026-12-20T23:29:23Z", sourceName: nil, sourceNodeId: nil, attachments: [])
    ]
    let pulseAfter10 = SupervisorChatPulseCalculator.compute(messages: withYes10, threads: [])
    let activeAfter10 = SupervisorChatDecisionResolver.activeDecisionCards(
      in: withYes10,
      pendingApprovals: pulseAfter10.pendingApprovals
    )
    XCTAssertEqual(activeAfter10.map(\.id), ["approval-39"])

    let inline10 = SupervisorChatDecisionResolver.resolvedCard(
      card10,
      afterMessageIndex: 0,
      in: withYes10,
      pendingCodes: Set(pulseAfter10.pendingApprovals.map(\.code))
    )
    XCTAssertEqual(inline10.resolvedStatus, "approved")
    XCTAssertTrue(inline10.options.isEmpty)
    XCTAssertEqual(inline10.badges.map(\.label), ["Code 10", "Approved"])
    XCTAssertEqual(inline10.badges[1].tone, "good")

    // 3. User sends "no 39" -> canceled and right rail clears completely
    let withNo39 = withYes10 + [
      SyncedSupervisorMessage(id: "u2", role: "user", text: "no 39", at: "2026-12-20T23:29:41Z", sourceName: nil, sourceNodeId: nil, attachments: [])
    ]
    let pulseAfter39 = SupervisorChatPulseCalculator.compute(messages: withNo39, threads: [])
    XCTAssertTrue(
      SupervisorChatDecisionResolver.activeDecisionCards(
        in: withNo39,
        pendingApprovals: pulseAfter39.pendingApprovals
      ).isEmpty
    )
    let inline39 = SupervisorChatDecisionResolver.resolvedCard(
      card39,
      afterMessageIndex: 0,
      in: withNo39,
      pendingCodes: Set(pulseAfter39.pendingApprovals.map(\.code))
    )
    XCTAssertEqual(inline39.resolvedStatus, "canceled")
    XCTAssertTrue(inline39.options.isEmpty)
    XCTAssertEqual(inline39.badges.map(\.label), ["Code 39", "Canceled"])
  }

  func testDecisionResolverHonorsServerResolvedStatusAndChoiceReplies() {
    let serverResolved = SyncedDecisionCard(
      id: "approval-77",
      title: "Already approved on server",
      kind: "approval",
      badges: [.init(label: "Code 77", tone: "neutral"), .init(label: "Approved", tone: "good")],
      options: [],
      resolvedStatus: "approved"
    )
    let choiceCard = SyncedDecisionCard(
      id: "choice-1",
      title: "Pick launch copy",
      kind: "choice",
      options: [
        .init(label: "Option A", reply: "Use option A", style: "primary"),
        .init(label: "Option B", reply: "Use option B", style: "secondary")
      ]
    )
    let msgs = [
      SyncedSupervisorMessage(id: "a1", role: "assistant", text: "Choose:", at: "2026-12-20T23:00:00Z", sourceName: nil, sourceNodeId: nil, attachments: [], decisionCards: [serverResolved, choiceCard]),
      SyncedSupervisorMessage(id: "u1", role: "user", text: "use option a", at: "2026-12-20T23:01:00Z", sourceName: nil, sourceNodeId: nil, attachments: [])
    ]
    XCTAssertTrue(
      SupervisorChatDecisionResolver.activeDecisionCards(in: msgs, pendingApprovals: []).isEmpty
    )
  }

  func testProjectsBoardGenericBlockerReasonAndStageSynthesis() {
    XCTAssertTrue(ProjectsBoardBuilder.isGenericBlockerReason("agent asks: decision"))
    XCTAssertTrue(ProjectsBoardBuilder.isGenericBlockerReason("Blocked: agent asks: approval"))
    XCTAssertTrue(ProjectsBoardBuilder.isGenericBlockerReason("agent asks: permission"))
    XCTAssertTrue(ProjectsBoardBuilder.isGenericBlockerReason("  "))
    XCTAssertFalse(ProjectsBoardBuilder.isGenericBlockerReason("Approve pricing tier rollout"))
    XCTAssertFalse(ProjectsBoardBuilder.isGenericBlockerReason("Confirm DNS cutover for docs.buildbetter.ai"))

    let blocker = FleetPortfolioBlockedItem(
      id: "blk-1",
      threadKey: "paseo:srv_1.abc",
      title: "Docs redesign awaiting hero copy choice",
      reason: "agent asks: decision",
      blockerDetail: "agent asks: decision"
    )
    let synthesized = ProjectsBoardBuilder.synthesizeStageReason(
      explicitReason: "Blocked: agent asks: decision",
      stage: .waitingOnYou,
      isPinned: true,
      approvedDone: false,
      openQuestions: [],
      blockedItems: [blocker],
      waitingCiItems: [],
      openPRs: [],
      activeWork: [],
      threads: [],
      runningCount: 0,
      waitingCICount: 0,
      blockedCount: 1,
      headline: nil
    )
    XCTAssertEqual(synthesized, "Blocked: Docs redesign awaiting hero copy choice")
  }

  func testProjectsBoardIdleAndStalledReasonsDoNotShowMovingForward() {
    XCTAssertTrue(ProjectsBoardBuilder.isIdleOrStalledReason("Idle (23h) — 1 open PR, 0 running"))
    XCTAssertTrue(ProjectsBoardBuilder.isIdleOrStalledReason("Stalled 9.2h: PULL framework status check"))
    XCTAssertFalse(ProjectsBoardBuilder.isIdleOrStalledReason("Running CI checks on PR #409"))

    let idleStage = ProjectsBoardBuilder.deriveStage(
      hubStage: "moving_forward",
      approvedDone: false,
      approvedDoneExplicit: nil,
      isPinned: true,
      needsYou: 0,
      orphanedNeedsHuman: 0,
      openQuestionsCount: 0,
      blockedCount: 0,
      autoRecoveringCount: 0,
      agentWorkCount: 1,
      running: 0,
      waitingCI: 0,
      hasOpenPRs: true,
      activeWorkCount: 1,
      explicitReason: "Idle (23h) — 1 open PR, 0 running"
    )
    XCTAssertEqual(idleStage, .idle)

    let stalledStage = ProjectsBoardBuilder.deriveStage(
      hubStage: "moving_forward",
      approvedDone: false,
      approvedDoneExplicit: nil,
      isPinned: true,
      needsYou: 0,
      orphanedNeedsHuman: 0,
      openQuestionsCount: 0,
      blockedCount: 0,
      autoRecoveringCount: 0,
      agentWorkCount: 1,
      running: 0,
      waitingCI: 0,
      hasOpenPRs: false,
      activeWorkCount: 1,
      explicitReason: "Stalled 9.2h: PULL framework status check (read-only)"
    )
    XCTAssertEqual(stalledStage, .idle)
  }

  func testFleetQuestionAndCardDecodeApprovalAndSignInFields() throws {
    let qJSON = Data("""
    {
      "id": "native-codex:apr_123",
      "kind": "native-command-handoff",
      "title": "Codex command approval",
      "body": "Run check",
      "options": [],
      "meta": { "approvalId": "apr_123", "revision": 3 }
    }
    """.utf8)
    let q = try JSONDecoder().decode(FleetQuestion.self, from: qJSON)
    XCTAssertEqual(q.approvalId, "apr_123")
    XCTAssertEqual(q.approvalRevision, 3)

    let cardJSON = Data("""
    {
      "id": "fq_yt",
      "needsYou": true,
      "resources": [
        { "kind": "link", "label": "Open YouTube Studio", "url": "https://studio.youtube.com" }
      ],
      "signIn": {
        "url": "https://studio.youtube.com",
        "ssoCode": "ABCD-EFGH",
        "email": "spencer@buildbetter.ai",
        "host": "Chrome on your Mac",
        "label": "Open YouTube Studio"
      }
    }
    """.utf8)
    let card = try JSONDecoder().decode(FleetCardBrief.self, from: cardJSON)
    XCTAssertEqual(card.resources.count, 1)
    XCTAssertEqual(card.signIn?.url, "https://studio.youtube.com")
    XCTAssertEqual(card.signIn?.ssoCode, "ABCD-EFGH")
    XCTAssertEqual(card.signIn?.label, "Open YouTube Studio")
  }

  @MainActor
  func testInspectorLabelDedupeDismissFilterAndSignInTarget() {
    XCTAssertEqual(
      SupervisorThreadInspectorView.deduplicatedLabels(["state=blocked", "agent=codex", "state=waiting"]),
      ["state=blocked", "agent=codex"]
    )
    XCTAssertEqual(
      SupervisorThreadInspectorView.deduplicatedLabels(["state=waiting", "agent=codex"]),
      ["state=waiting", "agent=codex"]
    )
    XCTAssertTrue(SupervisorThreadInspectorView.isDismissOption("Dismiss"))
    XCTAssertTrue(SupervisorThreadInspectorView.isDismissOption(" dismiss "))
    XCTAssertFalse(SupervisorThreadInspectorView.isDismissOption("Later"))

    let qJSON = Data("""
    { "id": "fq_1", "kind": "agent-ask", "title": "Sign in", "options": ["Sign in now"] }
    """.utf8)
    let q = try! JSONDecoder().decode(FleetQuestion.self, from: qJSON)
    let target = SupervisorThreadInspectorView.signInTarget(for: q, card: nil)
    XCTAssertNotNil(target)
    XCTAssertNil(target?.url)

    let serverErrorData = Data(#"{"error":"Custom answers are not available."}"#.utf8)
    XCTAssertEqual(FleetConsumer.serverError(serverErrorData), "Custom answers are not available.")
  }

  func testStructuredQuestionStepperLogicAndCardDecoding() throws {
    let itemJSON = Data("""
    {
      "itemId": "perm_1:0",
      "index": 1,
      "label": "Sequencing",
      "question": "How would you like to sequence this?",
      "choices": ["(Recommended) Build Pillar 1 + 2 first", "Build all 3 pillars now"],
      "freeText": true,
      "multiSelect": true
    }
    """.utf8)
    let item = try JSONDecoder().decode(FleetQuestionItem.self, from: itemJSON)
    XCTAssertTrue(item.multiSelect)
    XCTAssertTrue(SupervisorQuestionStepperLogic.isRecommendedOption("(Recommended) Build Pillar 1 + 2 first", item: item))
    XCTAssertFalse(SupervisorQuestionStepperLogic.isRecommendedOption("Build all 3 pillars now", item: item))
    XCTAssertEqual(
      SupervisorQuestionStepperLogic.displayOptionText("(Recommended) Build Pillar 1 + 2 first"),
      "Build Pillar 1 + 2 first"
    )

    let singleAgentCard = FleetCardBrief(id: "c1", kind: "agent-card", questionItems: [item])
    XCTAssertTrue(singleAgentCard.hasStructuredQuestionItems)
    XCTAssertFalse(singleAgentCard.hasQuestionItems)

    let singleAgentAsk = FleetCardBrief(id: "c2", kind: "agent-ask", questionItems: [item])
    XCTAssertFalse(singleAgentAsk.hasStructuredQuestionItems)

    let item2 = FleetQuestionItem(itemId: "perm_1:1", index: 2, question: "Auto-route alerts?", choices: ["Yes", "No"])
    let nextIdx = SupervisorQuestionStepperLogic.nextIndex(
      after: 0,
      items: [item, item2],
      answers: [item.itemId: "Build all 3 pillars now"],
      skipped: []
    )
    XCTAssertEqual(nextIdx, 1)

    let pairs = SupervisorQuestionStepperLogic.buildSummaryPairs(
      items: [item, item2],
      answers: [item.itemId: "Build all 3 pillars now", item2.itemId: "Yes"]
    )
    XCTAssertEqual(pairs.count, 2)
    XCTAssertEqual(pairs[0].answer, "Build all 3 pillars now")
  }

  func testStructuredQuestionStepperEffectiveChoicesAndContext() throws {
    let deploy = FleetQuestionItem(
      itemId: "q1",
      index: 1,
      question: "Deploy #5, removing the 24 copies from the live guide?"
    )
    let merge = FleetQuestionItem(
      itemId: "q2",
      index: 2,
      question: "Merge PR #4?"
    )
    let who = FleetQuestionItem(
      itemId: "q3",
      index: 3,
      question: "Who should review #4?"
    )
    let explicit = FleetQuestionItem(
      itemId: "q4",
      index: 4,
      question: "Deploy #5?",
      choices: ["Staging only", "Production"]
    )

    XCTAssertEqual(SupervisorQuestionStepperLogic.effectiveChoices(for: deploy), ["Yes", "No"])
    XCTAssertEqual(SupervisorQuestionStepperLogic.effectiveChoices(for: merge), ["Yes", "No"])
    XCTAssertEqual(SupervisorQuestionStepperLogic.effectiveChoices(for: who), [])
    XCTAssertEqual(SupervisorQuestionStepperLogic.effectiveChoices(for: explicit), ["Staging only", "Production"])

    let question = try JSONDecoder().decode(FleetQuestion.self, from: Data("""
    {
      "id": "fq_sv",
      "title": "Strictly Vacations updates",
      "body": "Fallback body text for the PR.",
      "project": "Strictly Vacations"
    }
    """.utf8))
    let cardWithItemCtx = FleetCardBrief(
      id: "c_sv",
      kind: "agent-ask",
      headline: "Strictly Vacations updates",
      summary: "Summary text",
      whatChanged: "Removed 24 duplicate entries and CI passed.",
      questionItems: [FleetQuestionItem(itemId: "q1", index: 1, question: "Deploy #5?", context: "Item-level context here.")]
    )
    XCTAssertEqual(
      SupervisorQuestionStepperLogic.contextSummary(item: cardWithItemCtx.questionItems[0], card: cardWithItemCtx, question: question),
      "Item-level context here."
    )

    let cardWithFallback = FleetCardBrief(
      id: "c_sv2",
      kind: "agent-ask",
      headline: "Strictly Vacations updates",
      summary: "Summary text",
      whatChanged: "Removed 24 duplicate entries and CI passed.",
      questionItems: [deploy, merge]
    )
    XCTAssertEqual(
      SupervisorQuestionStepperLogic.contextSummary(item: merge, card: cardWithFallback, question: question),
      "Removed 24 duplicate entries and CI passed."
    )

    let dupCard = FleetCardBrief(
      id: "c_dup",
      kind: "agent-ask",
      headline: "Merge PR #4?",
      summary: "Merge PR #4?",
      whatChanged: "Merge PR #4?",
      questionItems: [merge]
    )
    let dupQuestion = try JSONDecoder().decode(FleetQuestion.self, from: Data("""
    {
      "id": "fq_dup",
      "title": "Merge PR #4?",
      "body": "Merge PR #4?"
    }
    """.utf8))
    XCTAssertNil(SupervisorQuestionStepperLogic.contextSummary(item: merge, card: dupCard, question: dupQuestion))
    XCTAssertNil(SupervisorQuestionStepperLogic.cardTitle(card: dupCard, question: dupQuestion, item: merge))

    let completedCard = FleetCardBrief(id: "c_done", kind: "completed", questionItems: [deploy, merge])
    let fyiCard = FleetCardBrief(id: "c_fyi", kind: "fyi", questionItems: [deploy, merge])
    XCTAssertFalse(completedCard.hasStructuredQuestionItems)
    XCTAssertFalse(fyiCard.hasStructuredQuestionItems)

    // openItems filters out queued, delivered, and recentlyAnswered items
    let queued = FleetQuestionItem(itemId: "q_queued", index: 1, question: "Queued?", state: .init(status: .queued))
    let delivered = FleetQuestionItem(itemId: "q_del", index: 2, question: "Delivered?", state: .init(status: .delivered))
    let openFailed = FleetQuestionItem(itemId: "q_fail", index: 3, question: "Failed?", state: .init(status: .failed))
    let openSkipped = FleetQuestionItem(itemId: "q_skip", index: 4, question: "Skipped?", state: .init(status: .skipped))
    let openUnanswered = FleetQuestionItem(itemId: "q_open", index: 5, question: "Open?", state: .init(status: .unanswered))
    let filtered = SupervisorQuestionStepperLogic.openItems(
      from: [queued, delivered, openFailed, openSkipped, openUnanswered],
      recentlyAnswered: ["q_open"]
    )
    XCTAssertEqual(filtered.map(\.itemId), ["q_fail", "q_skip"])

    // expandedContext deduplicates repeated identical paragraphs
    let dupParagraph = "Until you decide, it stays as is. If anyone restores the original, they should first confirm the installed file still matches the fingerprint the session recorded, so a later edit isn't overwritten."
    let expanded = SupervisorQuestionStepperLogic.expandedContext(
      context: dupParagraph,
      details: "\(dupParagraph)\n\nI'm still waiting for staging to deploy a4d0a4b so deep dives can be tested."
    )
    let occurrences = expanded.components(separatedBy: "Until you decide, it stays as is.").count - 1
    XCTAssertEqual(occurrences, 1)
    XCTAssertTrue(expanded.contains("staging to deploy a4d0a4b"))

    // Boilerplate "The other five questions are unchanged:" is suppressed
    let bpItem = FleetQuestionItem(itemId: "q_bp", index: 1, question: "Merge #12651?", context: "The other five questions are unchanged:")
    let bpCard = FleetCardBrief(id: "c_bp", kind: "agent-ask", headline: "Approve merges?", summary: "The other five questions are unchanged:", questionItems: [bpItem])
    let bpQuestion = try JSONDecoder().decode(FleetQuestion.self, from: Data("""
    {
      "id": "fq_bp",
      "title": "Approve merges?",
      "body": "The other five questions are unchanged:"
    }
    """.utf8))
    XCTAssertNil(SupervisorQuestionStepperLogic.contextSummary(item: bpItem, card: bpCard, question: bpQuestion))

    // Multi-line PR context stays readable past 240 chars and preserves line breaks
    let prBullets = [
      "#12651 [DRAFT]: A clipped inbox line never ends on half an emoji — Prevents Postgres jsonb save failures on BoB notices.",
      "#12640 [DRAFT]: Cap the BoB digest at five lines, grouped by person — Fixes the 42-draft flood from Dec 22.",
      "#12641 [DRAFT]: Record when a mailbox caught up — Holds silence-based drafts until mail sync finishes catching up."
    ].joined(separator: "\n")
    let prItem = FleetQuestionItem(itemId: "q_prs", index: 1, question: "Merge #12651, #12640 and #12641?", context: prBullets)
    let prCard = FleetCardBrief(id: "c_prs", kind: "agent-ask", headline: "Approve merges?", questionItems: [prItem])
    let rendered = SupervisorQuestionStepperLogic.contextSummary(item: prItem, card: prCard, question: bpQuestion)
    XCTAssertNotNil(rendered)
    XCTAssertTrue(rendered?.contains("#12651 [DRAFT]") == true)
    XCTAssertTrue(rendered?.contains("#12641 [DRAFT]") == true)
    XCTAssertTrue(rendered?.contains("\n") == true)
  }
}
