import XCTest
@testable import OpenAGI

final class OptimisticNeedsYouThreadingTests: XCTestCase {
  // MARK: - 90s TTL Tombstones (PendingApprovalConsumer & FleetConsumer)

  func testPendingApprovalTombstonesFilterWithin90sAndExpireAfter90s() throws {
    let json = """
    [
      { "id": "pa_1", "toolName": "fleet_send_message", "summary": "Send message", "status": "pending" },
      { "id": "pa_2", "toolName": "start_computer_use_session", "summary": "Control Mac", "status": "pending" }
    ]
    """
    let approvals = try JSONDecoder().decode([PendingApproval].self, from: Data(json.utf8))
    let t0 = Date(timeIntervalSince1970: 1_796_800_000)
    let tombstones: [String: Date] = ["pa_1": t0]

    // At +45s (within 90s TTL), pa_1 remains suppressed.
    let filteredActive = PendingApprovalConsumer.filterUnacted(
      approvals,
      tombstones: tombstones,
      now: t0.addingTimeInterval(45)
    )
    XCTAssertEqual(filteredActive.map(\.id), ["pa_2"])

    // At +91s (past 90s TTL), tombstone expires.
    let filteredExpired = PendingApprovalConsumer.filterUnacted(
      approvals,
      tombstones: tombstones,
      now: t0.addingTimeInterval(91)
    )
    XCTAssertEqual(filteredExpired.map(\.id), ["pa_1", "pa_2"])
  }

  @MainActor
  func testFleetConsumerOptimisticActTombstonesStateAndPortfolio() throws {
    let stateJSON = """
    {
      "enabled": true,
      "running": false,
      "questions": [
        { "id": "q_1", "title": "Deploy v1.4?", "body": "Ready to ship", "options": ["Approve", "Hold"], "needsYou": true, "project": "openAGI" },
        { "id": "q_2", "title": "Merge PR #700?", "body": "CI green", "options": ["Merge"], "needsYou": true, "project": "openAGI" }
      ],
      "cards": [
        { "id": "card_1", "questionId": "q_1", "headline": "Deploy v1.4?" },
        { "id": "card_2", "questionId": "q_2", "headline": "Merge PR #700?" }
      ],
      "threads": []
    }
    """
    let state = try JSONDecoder().decode(FleetState.self, from: Data(stateJSON.utf8))
    let consumer = FleetConsumer(
      fetchDetail: { req in (Data(), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) },
      send: { req in (Data(), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) },
      fetchState: { req in (Data(stateJSON.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) }
    )
    consumer.apply(state)
    XCTAssertEqual(consumer.questions.map(\.id), ["q_1", "q_2"])

    // Optimistically mark q_1 acted -> vanishes immediately.
    let t0 = Date()
    consumer.markOptimisticallyActed(questionId: "q_1", now: t0)
    XCTAssertEqual(consumer.questions.map(\.id), ["q_2"])
    XCTAssertFalse(consumer.openQuestionIDs.contains("q_1"))
    XCTAssertNil(consumer.cardBriefs["q_1"])

    // Re-applying stale state containing q_1 must NOT resurrect it within 90s TTL.
    consumer.apply(state)
    XCTAssertEqual(consumer.questions.map(\.id), ["q_2"])

    // Pure TTL helper verifies expiry past 90s.
    let activeAt60 = FleetConsumer.activeTombstoneIDs(from: ["q_1": t0], now: t0.addingTimeInterval(60))
    XCTAssertTrue(activeAt60.contains("q_1"))
    let activeAt95 = FleetConsumer.activeTombstoneIDs(from: ["q_1": t0], now: t0.addingTimeInterval(95))
    XCTAssertFalse(activeAt95.contains("q_1"))
  }

  // MARK: - Custom Answer Routing & Timeout Error Semantics

  @MainActor
  func testSubmitCustomAnswerSendsReplyAndCustomAnswerPayload() async throws {
    let stateJSON = """
    {
      "enabled": true,
      "running": false,
      "questions": [
        { "id": "q_custom", "title": "Choose a domain", "body": "Pick domain", "options": ["Choose a domain"], "needsYou": true, "project": "web" }
      ],
      "cards": [],
      "threads": []
    }
    """
    let emptyStateJSON = """
    { "enabled": true, "running": false, "questions": [], "cards": [], "threads": [] }
    """
    let state = try JSONDecoder().decode(FleetState.self, from: Data(stateJSON.utf8))
    var capturedBody: [String: Any]?
    var capturedPath: String?

    let consumer = FleetConsumer(
      fetchDetail: { req in (Data(), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) },
      send: { req in
        capturedPath = req.url?.path
        if let body = req.httpBody {
          capturedBody = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        }
        let respJSON = #"{"delivery":{"status":"sent"},"state":\#(emptyStateJSON)}"#
        return (Data(respJSON.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
      },
      fetchState: { req in (Data(emptyStateJSON.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) }
    )
    consumer.apply(state)
    let question = try XCTUnwrap(consumer.questions.first)

    await consumer.submitCustomAnswer(question, text: "openagi.example.com")

    XCTAssertEqual(capturedPath, "/fleet/api/questions/q_custom")
    XCTAssertEqual(capturedBody?["reply"] as? String, "openagi.example.com")
    XCTAssertEqual(capturedBody?["customAnswer"] as? String, "openagi.example.com")
    XCTAssertNil(capturedBody?["answer"])
    XCTAssertTrue(consumer.questions.isEmpty)
  }

  @MainActor
  func testSendReplyMarksTimeoutAsErrorNeverSuccess() async {
    let consumer = FleetConsumer(
      fetchDetail: { req in (Data(), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) },
      send: { _ in throw URLError(.timedOut) },
      fetchState: { req in (Data(#"{"enabled":true,"running":false,"questions":[],"cards":[],"threads":[]}"#.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) }
    )

    let note = await consumer.sendWorkspaceThreadReply(threadKey: "coding:c1", message: "Are tests passing?")
    XCTAssertTrue(note.isError, "Timed-out direct replies must return isError: true so Retry is shown")
    XCTAssertTrue(note.text.localizedCaseInsensitiveContains("timed out"))
  }

  // MARK: - SupervisorThreadIndex & Reply Threading

  func testSupervisorThreadIndexGroupingReplyCountAndChaining() {
    let root = SyncedSupervisorMessage(
      id: "m_root",
      role: "assistant",
      text: "Here are 3 open PRs to review.",
      at: "2026-12-11T01:00:00Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: nil
    )
    let unrelated = SyncedSupervisorMessage(
      id: "m_other",
      role: "user",
      text: "Check CI status",
      at: "2026-12-11T01:01:00Z",
      sourceName: "Mac",
      sourceNodeId: nil,
      attachments: nil
    )
    let reply1 = SyncedSupervisorMessage(
      id: "m_r1",
      role: "user",
      text: "Merge the first one",
      at: "2026-12-11T01:02:00Z",
      sourceName: "Mac",
      sourceNodeId: nil,
      attachments: nil,
      requestId: "req-1",
      replyToMessageId: "m_root",
      threadRootId: "m_root"
    )
    let assistantReply1 = SyncedSupervisorMessage(
      id: "m_a1",
      role: "assistant",
      text: "Merged PR #1.",
      at: "2026-12-11T01:02:10Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: nil,
      requestId: "req-1"
    )
    // Reply-to-reply without explicit threadRootId must still chain to `m_root`.
    let reply2 = SyncedSupervisorMessage(
      id: "m_r2",
      role: "user",
      text: "Great, now check PR #2",
      at: "2026-12-11T01:03:00Z",
      sourceName: "Mac",
      sourceNodeId: nil,
      attachments: nil,
      replyToMessageId: "m_a1"
    )

    let index = SupervisorThreadIndex(messages: [root, unrelated, reply1, assistantReply1, reply2])

    XCTAssertEqual(index.resolvedThreadRootId(replyingTo: "m_root"), "m_root")
    XCTAssertEqual(index.resolvedThreadRootId(replyingTo: "m_r1"), "m_root")
    XCTAssertEqual(index.resolvedThreadRootId(replyingTo: "m_a1"), "m_root")
    XCTAssertEqual(index.resolvedThreadRootId(replyingTo: "m_r2"), "m_root")
    XCTAssertEqual(index.replyCount(for: "m_root"), 3)
    XCTAssertEqual(index.replyCount(for: "m_other"), 0)
    XCTAssertEqual(index.threadMessages(for: "m_root").map(\.id), ["m_root", "m_r1", "m_a1", "m_r2"])

    // Payload builder includes replyToMessageId & threadRootId and strips them when includeReplyMeta == false.
    let withMeta = SharedSupervisorClient.buildMessagePayload(
      text: "Ship it",
      replyToMessageId: "m_a1",
      threadRootId: "m_root",
      includeReplyMeta: true
    )
    XCTAssertEqual(withMeta["replyToMessageId"] as? String, "m_a1")
    XCTAssertEqual(withMeta["threadRootId"] as? String, "m_root")

    let withoutMeta = SharedSupervisorClient.buildMessagePayload(
      text: "Ship it",
      replyToMessageId: "m_a1",
      threadRootId: "m_root",
      includeReplyMeta: false
    )
    XCTAssertNil(withoutMeta["replyToMessageId"])
    XCTAssertNil(withoutMeta["threadRootId"])

    // Coding native thread key extraction in SupervisorDispatchedAgentResolver.
    let codingMsg = SyncedSupervisorMessage(
      id: "m_coding",
      role: "assistant",
      text: "Started native session coding:chat_abc123 to fix tests.",
      at: "2026-12-11T01:05:00Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: nil
    )
    let resolved = SupervisorDispatchedAgentResolver.resolve(for: codingMsg, threads: [])
    XCTAssertEqual(resolved.map(\.threadKey), ["coding:chat_abc123"])
  }

  // MARK: - Live Needs You <-> Projects Reconciliation

  func testProjectsBoardReconcilesAnsweredQuestionsOnSameFrame() {
    let stalePortfolio = FleetPortfolioSnapshot(
      projects: [
        FleetPortfolioProject(
          id: "openagi",
          name: "openAGI",
          counts: FleetPortfolioCounts(running: 1, waitingCi: 0, needsYou: 1, total: 1),
          openQuestions: [
            FleetPortfolioQuestion(id: "q_done", title: "Approve build?", threadKey: "coding:c1")
          ],
          stage: "waiting_on_you",
          stageReason: "Approve build?"
        )
      ]
    )

    // Live fleet.questions is now empty because q_done was answered/dismissed.
    let board = ProjectsBoardBuilder.build(
      portfolio: stalePortfolio,
      hierarchyProjects: [],
      threads: [],
      questions: [],
      liveQuestionsAuthoritative: true,
      actedQuestionIDs: ["q_done"]
    )

    let proj = board.items.first
    XCTAssertEqual(proj?.name, "openAGI")
    XCTAssertEqual(proj?.openQuestions.count, 0)
    XCTAssertEqual(proj?.needsYouCount, 0)
    XCTAssertEqual(proj?.stage, .movingForward)
  }
}
