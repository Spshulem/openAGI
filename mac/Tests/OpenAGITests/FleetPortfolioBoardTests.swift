import XCTest
@testable import OpenAGI

final class FleetPortfolioBoardTests: XCTestCase {
  func testDecodesCurrentAndEnrichedThreeStagePortfolioPayload() throws {
    let json = """
    {
      "at": "2026-12-09T22:50:00.000Z",
      "snapshotAt": "2026-12-09T22:49:45.000Z",
      "totals": {
        "projects": 2,
        "threads": 4,
        "running": 2,
        "waitingCi": 1,
        "needsYou": 1,
        "orphanedNeedsHuman": 0,
        "stalled": 337,
        "blocked": 1,
        "activeWorkItems": 2,
        "activeWorkUnowned": 0,
        "pinned": 1,
        "openPrs": 2,
        "waitingOnYou": 1,
        "movingForward": 1,
        "done": 0
      },
      "projects": [
        {
          "id": "openagi",
          "name": "openAGI",
          "pinned": true,
          "priority": "ASAP",
          "repo": "Spshulem/openAGI",
          "status": "needs_you",
          "stage": "waiting_on_you",
          "stageReason": "Merge PR #610 waiting on your approval",
          "approvedDone": false,
          "headline": "Mac Projects Status Board ready for review",
          "latestActivityAt": "2026-12-09T22:49:00.000Z",
          "counts": {
            "running": 1,
            "waitingCi": 1,
            "needsYou": 1,
            "orphanedNeedsHuman": 0,
            "stalled": 120,
            "blocked": 1,
            "done": 0,
            "total": 3,
            "activeWork": 1,
            "openPrs": 1
          },
          "openQuestions": [
            {
              "id": "q_merge_610",
              "kind": "pr-merge",
              "title": "Merge PR #610?",
              "threadKey": "paseo:bb3.agent-1",
              "prRef": "Spshulem/openAGI#610",
              "createdAt": "2026-12-09T22:30:00.000Z"
            }
          ],
          "blockedItems": [
            {
              "id": "blk_1",
              "threadKey": "paseo:bb3.agent-2",
              "title": "macOS CI signing check",
              "reason": "Missing notarization secret on runner",
              "recommendedAction": "Ask Supervisor to switch to unsigned test scheme",
              "prRef": "Spshulem/openAGI#610",
              "prUrl": "https://github.com/Spshulem/openAGI/pull/610",
              "state": "infra-blocked"
            }
          ],
          "waitingCiItems": [
            {
              "id": "ci_610",
              "threadKey": "paseo:bb3.agent-1",
              "title": "Mac tests / fleet-tests",
              "prRef": "Spshulem/openAGI#610",
              "prUrl": "https://github.com/Spshulem/openAGI/pull/610",
              "ciState": "PENDING"
            }
          ],
          "activeWork": [
            {
              "id": "aw_board",
              "goal": "Ship live Projects Status Board on Mac",
              "nextAction": "Wait for macos-26 CI green then merge",
              "permittedNudges": "resume_owner",
              "ownerThreadKey": "paseo:bb3.agent-1",
              "prRef": "Spshulem/openAGI#610"
            }
          ],
          "openPrs": [
            {
              "ref": "Spshulem/openAGI#610",
              "url": "https://github.com/Spshulem/openAGI/pull/610",
              "title": "feat(mac): Projects Status Board",
              "state": "OPEN",
              "ciState": "PENDING"
            }
          ],
          "threads": [
            {
              "key": "paseo:bb3.agent-1",
              "title": "Projects Board Mac UI",
              "state": "running",
              "prRef": "Spshulem/openAGI#610",
              "hasOpenQuestion": true,
              "muted": false,
              "lastActivityAt": "2026-12-09T22:49:00.000Z"
            }
          ]
        },
        {
          "id": "bb-recorder",
          "name": "bb-recorder",
          "counts": {
            "running": 1,
            "waitingCi": 0,
            "needsYou": 0,
            "orphanedNeedsHuman": 0,
            "stalled": 217,
            "done": 0,
            "total": 1,
            "activeWork": 1
          },
          "openQuestions": [],
          "activeWork": [
            {
              "id": "aw_rec",
              "goal": "Submit iOS build to App Review"
            }
          ],
          "threads": []
        }
      ]
    }
    """

    let snapshot = try JSONDecoder().decode(FleetPortfolioSnapshot.self, from: Data(json.utf8))
    XCTAssertEqual(snapshot.totals.projects, 2)
    XCTAssertEqual(snapshot.totals.running, 2)
    XCTAssertEqual(snapshot.totals.waitingCi, 1)
    XCTAssertEqual(snapshot.totals.needsYou, 1)
    XCTAssertEqual(snapshot.totals.pinned, 1)
    XCTAssertEqual(snapshot.totals.blocked, 1)
    XCTAssertEqual(snapshot.totals.openPrs, 2)
    XCTAssertEqual(snapshot.projects.count, 2)

    let openAGI = snapshot.projects[0]
    XCTAssertEqual(openAGI.id, "openagi")
    XCTAssertEqual(openAGI.pinned, true)
    XCTAssertEqual(openAGI.stage, "waiting_on_you")
    XCTAssertEqual(openAGI.stageReason, "Merge PR #610 waiting on your approval")
    XCTAssertEqual(openAGI.approvedDone, false)
    XCTAssertEqual(openAGI.blockedItems?.count, 1)
    XCTAssertEqual(openAGI.blockedItems?.first?.reason, "Missing notarization secret on runner")
    XCTAssertEqual(openAGI.blockedItems?.first?.recommendedAction, "Ask Supervisor to switch to unsigned test scheme")
    XCTAssertEqual(openAGI.waitingCiItems?.count, 1)
    XCTAssertEqual(openAGI.waitingCiItems?.first?.shortPrRef, "openAGI#610")
    XCTAssertEqual(openAGI.waitingCiItems?.first?.githubURL?.absoluteString, "https://github.com/Spshulem/openAGI/pull/610")

    // Older-shape project without enriched 3-stage fields decodes cleanly.
    let recorder = snapshot.projects[1]
    XCTAssertNil(recorder.pinned)
    XCTAssertNil(recorder.stage)
    XCTAssertNil(recorder.approvedDone)
    XCTAssertNil(recorder.blockedItems)
    XCTAssertNil(recorder.waitingCiItems)
    XCTAssertEqual(recorder.activeWork.first?.goal, "Submit iOS build to App Review")

    // Round-trip Encodable check.
    let encoded = try JSONEncoder().encode(snapshot)
    let roundTripped = try JSONDecoder().decode(FleetPortfolioSnapshot.self, from: encoded)
    XCTAssertEqual(roundTripped, snapshot)
  }

  func testResilientDecodingDropsMalformedElementsWithoutFailingSnapshot() throws {
    let json = """
    {
      "totals": { "projects": "wrong-type", "running": 3 },
      "projects": [
        { "invalid": true },
        {
          "id": "atlas",
          "name": "Atlas",
          "counts": { "running": 2 },
          "openQuestions": [{ "missingId": true }, { "id": "q1", "title": "Approve release?" }],
          "openPrs": [{ "bad": 1 }, { "repo": "acme/atlas", "number": 42, "ci": { "state": "PENDING" } }]
        }
      ]
    }
    """

    let snapshot = try JSONDecoder().decode(FleetPortfolioSnapshot.self, from: Data(json.utf8))
    XCTAssertEqual(snapshot.totals.projects, 0)
    XCTAssertEqual(snapshot.totals.running, 3)
    XCTAssertEqual(snapshot.projects.count, 1)
    XCTAssertEqual(snapshot.projects[0].openQuestions.map(\.id), ["q1"])
    XCTAssertEqual(snapshot.projects[0].openPrs?.first?.ref, "acme/atlas#42")
    XCTAssertEqual(snapshot.projects[0].openPrs?.first?.ciState, "PENDING")
    XCTAssertEqual(snapshot.projects[0].openPrs?.first?.githubURL?.absoluteString, "https://github.com/acme/atlas/pull/42")
  }

  func testDecodesOwnerRequestsSnapshotAndNormalizesStages() throws {
    let json = """
    {
      "at": "2026-12-10T01:20:00.000Z",
      "counts": { "total": 3, "open": 2, "waitingOnYou": 1, "movingForward": 1, "done": 1 },
      "requests": [
        { "missingId": true },
        {
          "id": "req_1",
          "messageId": "msg_101",
          "requestId": "mac-1",
          "summary": "Fix Mac Projects filter chips",
          "project": "openAGI",
          "stage": "waiting_on_you",
          "status": "open",
          "statusReason": "Handoff not confirmed",
          "createdAt": "2026-12-10T01:00:00.000Z"
        },
        {
          "id": "req_2",
          "messageId": "msg_102",
          "summary": "Merge CI fix PR",
          "project": "openAGI",
          "stage": "moving_forward",
          "status": "open",
          "statusReason": "PR #610 CI running",
          "threadKey": "paseo:bb3.agent-1",
          "prRef": "Spshulem/openAGI#610",
          "prUrl": "https://github.com/Spshulem/openAGI/pull/610"
        },
        {
          "id": "req_3",
          "summary": "Shipped v0.0.137",
          "stage": "done",
          "status": "done"
        }
      ]
    }
    """

    let snapshot = try JSONDecoder().decode(FleetOwnerRequestsSnapshot.self, from: Data(json.utf8))
    XCTAssertEqual(snapshot.counts?.open, 2)
    XCTAssertEqual(snapshot.requests.count, 3)

    let r1 = snapshot.requests[0]
    XCTAssertEqual(r1.id, "req_1")
    XCTAssertEqual(r1.messageId, "msg_101")
    XCTAssertEqual(r1.normalizedStage, "waiting_on_you")
    XCTAssertFalse(r1.isDone)
    XCTAssertTrue(OwnerRequestFilter.open.matches(r1))
    XCTAssertTrue(OwnerRequestFilter.waitingOnYou.matches(r1))
    XCTAssertFalse(OwnerRequestFilter.done.matches(r1))

    let r2 = snapshot.requests[1]
    XCTAssertEqual(r2.normalizedStage, "moving_forward")
    XCTAssertEqual(r2.shortPrRef, "openAGI#610")
    XCTAssertEqual(r2.githubURL?.absoluteString, "https://github.com/Spshulem/openAGI/pull/610")
    XCTAssertTrue(OwnerRequestFilter.movingForward.matches(r2))

    let r3 = snapshot.requests[2]
    XCTAssertTrue(r3.isDone)
    XCTAssertTrue(OwnerRequestFilter.done.matches(r3))
    XCTAssertFalse(OwnerRequestFilter.open.matches(r3))
  }

  func testBoardBuilderThreeStageDerivationAndWaitingCIFilterAndRealBlockedCount() {
    let hierarchy = [
      FleetHierarchyProject(id: "paid-ads", name: "Paid Ads", pinned: true, goal: "Q4 creative refresh", approvedDone: false),
      FleetHierarchyProject(id: "openagi", name: "openAGI", repo: "Spshulem/openAGI", pinned: true, approvedDone: false),
      FleetHierarchyProject(id: "shipped-app", name: "Shipped App", pinned: false, approvedDone: true)
    ]
    let portfolio = FleetPortfolioSnapshot(
      at: "2026-12-09T22:50:00Z",
      totals: FleetPortfolioTotals(projects: 4, threads: 4, running: 1, waitingCi: 1, needsYou: 1, stalled: 337, blocked: 1),
      projects: [
        // 1. Pinned with pending decision -> Waiting on You
        FleetPortfolioProject(
          id: "openagi",
          name: "openAGI",
          counts: FleetPortfolioCounts(running: 1, waitingCi: 0, needsYou: 1, stalled: 200, total: 2, blocked: 0),
          openQuestions: [FleetPortfolioQuestion(id: "q1", title: "Ship build?")],
          threads: [FleetPortfolioThread(key: "paseo:s1.a1", title: "Mac Board", state: "running", prRef: "Spshulem/openAGI#77")]
        ),
        // 2. Actively waiting on CI (with bogus stalled: 137 that must NOT count as blocked!) -> Moving Forward + matches .waitingCI
        FleetPortfolioProject(
          id: "ci-runner",
          name: "CI Runner",
          counts: FleetPortfolioCounts(running: 0, waitingCi: 1, needsYou: 0, stalled: 137, total: 5, blocked: 0),
          threads: [FleetPortfolioThread(key: "paseo:s1.ci", title: "Run macOS CI", state: "waiting-ci", prRef: "acme/ci#99")],
          waitingCiItems: [
            FleetPortfolioWaitingCIItem(id: "ci99", threadKey: "paseo:s1.ci", title: "macOS build", prRef: "acme/ci#99", ciState: "PENDING")
          ]
        ),
        // 3. Explicitly approved done with nothing pending/running -> 100% Done
        FleetPortfolioProject(
          id: "shipped-app",
          name: "Shipped App",
          counts: FleetPortfolioCounts(running: 0, waitingCi: 0, needsYou: 0, stalled: 0, total: 0, blocked: 0),
          stage: "done",
          approvedDone: true
        ),
        // 4. Hub says stage="done" but approvedDone == false -> MUST NOT be marked .done!
        FleetPortfolioProject(
          id: "unapproved-idle",
          name: "Unapproved Idle",
          counts: FleetPortfolioCounts(running: 0, waitingCi: 0, needsYou: 0, stalled: 0, total: 0, blocked: 0),
          pinned: true,
          stage: "done",
          approvedDone: false
        )
      ]
    )

    let merged = ProjectsBoardBuilder.build(
      portfolio: portfolio,
      hierarchyProjects: hierarchy,
      threads: [],
      questions: []
    )

    let byName = Dictionary(merged.items.map { ($0.name, $0) }, uniquingKeysWith: { a, _ in a })

    // Pinned / unapproved idle projects with 0 open questions and 0 owner blockers -> Honest `.idle` ("Quiet")!
    XCTAssertEqual(byName["Paid Ads"]?.stage, .idle)
    XCTAssertEqual(byName["Unapproved Idle"]?.stage, .idle)
    XCTAssertEqual(byName["openAGI"]?.stage, .waitingOnYou)
    XCTAssertEqual(byName["CI Runner"]?.stage, .movingForward)
    XCTAssertEqual(byName["Shipped App"]?.stage, .done)

    // Bogus stalled: 337 historical idle chats MUST NOT inflate blockedCount!
    XCTAssertEqual(byName["openAGI"]?.blockedCount, 0)
    XCTAssertEqual(byName["CI Runner"]?.blockedCount, 0)
    XCTAssertEqual(merged.summary.blockedCount, 0)
    XCTAssertEqual(merged.summary.idleProjects, 2)
    XCTAssertEqual(merged.summary.waitingOnYouProjects, 1)

    // Waiting CI & Quiet filters work cleanly!
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .waitingCI) }.map(\.name), ["CI Runner"])
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .idle) }.count, 2)
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .waitingOnYou) }.map(\.name), ["openAGI"])
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .done) }.map(\.name), ["Shipped App"])
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .movingForward) }.map(\.name), ["CI Runner"])
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .pinned) }.count, 3)

    // Unified live counts match live threads when provided
    let liveThreads = [
      FleetThread(key: "paseo:s1.a1", title: "Mac Board", state: "running", watch: nil),
      FleetThread(key: "paseo:s1.a2", title: "Init agent", state: "initializing", watch: nil),
      FleetThread(key: "paseo:s1.ci", title: "CI", state: "waiting-ci", watch: nil),
      FleetThread(key: "paseo:s1.idle", title: "Old chat", state: "idle-no-pr", watch: nil)
    ]
    let counts = FleetLiveCount.compute(threads: liveThreads, portfolio: portfolio)
    XCTAssertEqual(counts.running, 2)
    XCTAssertEqual(counts.waitingCI, 1)
    let withThreads = ProjectsBoardBuilder.build(portfolio: portfolio, hierarchyProjects: hierarchy, threads: liveThreads, questions: [])
    XCTAssertEqual(withThreads.summary.runningAgents, counts.running)
  }

  func testBlockedItemRemediationStatusAndAutoRecoveryStageDerivation() throws {
    let json = """
    {
      "id": "blk_503",
      "threadKey": "paseo:bb3.m1",
      "title": "Build iOS archive",
      "reason": "Provider returned 503 overloaded",
      "state": "error",
      "remediationStatus": "switching_model",
      "failureKind": "model_capacity_or_503"
    }
    """
    let item = try JSONDecoder().decode(FleetPortfolioBlockedItem.self, from: Data(json.utf8))
    XCTAssertEqual(item.remediationStatus, "switching_model")
    XCTAssertEqual(item.failureKind, "model_capacity_or_503")
    XCTAssertTrue(item.isAutoRecovering)
    XCTAssertEqual(item.autoRecoveryBadgeLabel, "Switching model")
    XCTAssertTrue(item.isModelOrCapacityError)
    XCTAssertFalse(item.needsOwnerUnblock)

    // Auto-recovering blocker should place project in `.movingForward`, NOT `.waitingOnYou`.
    let portfolio = FleetPortfolioSnapshot(
      projects: [
        FleetPortfolioProject(
          id: "auto-rec",
          name: "AutoRec",
          counts: FleetPortfolioCounts(running: 0, waitingCi: 0, needsYou: 0, total: 1, blocked: 1),
          blockedItems: [item]
        )
      ]
    )
    let board = ProjectsBoardBuilder.build(portfolio: portfolio, hierarchyProjects: [], threads: [], questions: [])
    XCTAssertEqual(board.items.first?.stage, .movingForward)
    XCTAssertEqual(board.items.first?.blockedCount, 0)
    XCTAssertEqual(ProjectBoardStage.fromHubStage("idle"), .idle)
    XCTAssertEqual(ProjectBoardStage.fromHubStage("quiet"), .idle)
  }

  func testMergeLatestHistoryPageDeduplicatesOptimisticLocalAndParallelUserBubbles() {
    // 1. Optimistic local_parallel_* matched by requestId -> stripped, zero duplicates
    let existingWithParallel = [
      SyncedSupervisorMessage(id: "m1", role: "user", text: "Older question", at: "2026-12-10T00:00:00Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil),
      SyncedSupervisorMessage(id: "m2", role: "assistant", text: "Older answer", at: "2026-12-10T00:01:00Z", sourceName: nil, sourceNodeId: nil, attachments: nil),
      SyncedSupervisorMessage(id: "local_parallel_abc", role: "user", text: "Check PR #610", at: "2026-12-10T01:00:00Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil, requestId: "mac-req-1", parallelLane: true)
    ]
    let latestParallel = [
      SyncedSupervisorMessage(id: "srv_u1", role: "user", text: "Check PR #610", at: "2026-12-10T01:00:02Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil, requestId: "mac-req-1", parallelLane: true),
      SyncedSupervisorMessage(id: "srv_a1", role: "assistant", text: "PR #610 is green.", at: "2026-12-10T01:00:10Z", sourceName: nil, sourceNodeId: nil, attachments: nil, requestId: "mac-req-1", parallelLane: true)
    ]
    let mergedParallel = SharedSupervisorClient.mergeLatestHistoryPage(
      existing: existingWithParallel,
      latestPage: latestParallel,
      preserveOlder: true
    )
    XCTAssertEqual(mergedParallel.map(\.id), ["m1", "m2", "srv_u1", "srv_a1"])

    // 2. Optimistic local_* without matching requestId (older Hub doesn't echo requestId) -> stripped by matching trimmed user text!
    let existingWithLocal = [
      SyncedSupervisorMessage(id: "m1", role: "user", text: "Earlier turn", at: "2026-12-10T00:00:00Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil),
      SyncedSupervisorMessage(id: "local_xyz", role: "user", text: "  Ship release now  ", at: "2026-12-10T01:05:00Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil, requestId: "mac-req-2")
    ]
    let latestNoReqId = [
      SyncedSupervisorMessage(id: "srv_u2", role: "user", text: "Ship release now", at: "2026-12-10T01:05:03Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil, requestId: nil),
      SyncedSupervisorMessage(id: "srv_a2", role: "assistant", text: "On it.", at: "2026-12-10T01:05:08Z", sourceName: nil, sourceNodeId: nil, attachments: nil, requestId: nil)
    ]
    let mergedLocal = SharedSupervisorClient.mergeLatestHistoryPage(
      existing: existingWithLocal,
      latestPage: latestNoReqId,
      preserveOlder: true
    )
    XCTAssertEqual(mergedLocal.map(\.id), ["m1", "srv_u2", "srv_a2"])

    // 3. Deduplicates duplicate (role, requestId) while keeping both user & assistant sharing the same requestId
    let dupedLatest = [
      SyncedSupervisorMessage(id: "local_dup", role: "user", text: "Ping", at: "2026-12-10T01:10:00Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil, requestId: "mac-req-3"),
      SyncedSupervisorMessage(id: "srv_u3", role: "user", text: "Ping", at: "2026-12-10T01:10:01Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil, requestId: "mac-req-3"),
      SyncedSupervisorMessage(id: "srv_a3", role: "assistant", text: "Pong", at: "2026-12-10T01:10:02Z", sourceName: nil, sourceNodeId: nil, attachments: nil, requestId: "mac-req-3")
    ]
    let deduped = SharedSupervisorClient.mergeLatestHistoryPage(
      existing: [],
      latestPage: dupedLatest,
      preserveOlder: false
    )
    XCTAssertEqual(deduped.map(\.id), ["srv_u3", "srv_a3"])
  }

  @MainActor
  func testFleetConsumerFetchPortfolioAndOwnerRequestsAndUpdateProjectMeta() async {
    let portfolioPayload = Data(#"{"totals":{"projects":1,"running":1},"projects":[{"id":"openagi","name":"openAGI","stage":"moving_forward","approvedDone":false,"counts":{"running":1,"total":1}}]}"#.utf8)
    let requestsPayload = Data(#"{"counts":{"total":1,"open":1,"waitingOnYou":1,"movingForward":0,"done":0},"requests":[{"id":"req_1","messageId":"m1","summary":"Check CI","stage":"waiting_on_you","status":"open"}]}"#.utf8)

    var postedPaths: [String] = []
    let consumer = FleetConsumer(
      fetchDetail: { req in
        let url = req.url!
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
        if url.absoluteString.contains("/fleet/api/requests") {
          return (requestsPayload, resp)
        }
        return (portfolioPayload, resp)
      },
      send: { req in
        postedPaths.append(req.url?.path ?? "")
        let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (Data(#"{"ok":true}"#.utf8), resp)
      }
    )

    await consumer.fetchPortfolio()
    XCTAssertEqual(consumer.portfolio?.projects.map(\.name), ["openAGI"])
    XCTAssertNil(consumer.portfolioError)

    await consumer.fetchOwnerRequests()
    XCTAssertEqual(consumer.ownerRequests?.requests.map(\.id), ["req_1"])
    XCTAssertNil(consumer.ownerRequestsError)

    let okStatus = await consumer.updateOwnerRequestStatus(id: "req_1", status: "done")
    XCTAssertTrue(okStatus)
    let okMeta = await consumer.updateProjectMeta(name: "openAGI", pinned: true, approvedDone: true)
    XCTAssertTrue(okMeta)
    XCTAssertTrue(postedPaths.contains("/fleet/api/requests/req_1/status"))
    XCTAssertTrue(postedPaths.contains("/fleet/api/projects"))

    let olderHubConsumer = FleetConsumer(fetchDetail: { req in
      let resp = HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!
      return (Data(), resp)
    })
    await olderHubConsumer.fetchPortfolio()
    await olderHubConsumer.fetchOwnerRequests()
    XCTAssertNil(olderHubConsumer.portfolio)
    XCTAssertNil(olderHubConsumer.portfolioError)
    XCTAssertNil(olderHubConsumer.ownerRequests)
    XCTAssertNil(olderHubConsumer.ownerRequestsError)
  }

  func testDecodesLivingRequestThreadsSnakeAndCamelBlockedAndQuestionRichContext() throws {
    let requestsJSON = """
    {
      "at": "2026-12-10T16:00:00Z",
      "counts": {
        "total": 2,
        "open": 1,
        "waitingOnYou": 1,
        "movingForward": 0,
        "done": 1,
        "auto_closed": 1,
        "turns_consolidated": 4
      },
      "requests": [
        {
          "id": "req_thread_1",
          "messageId": "msg_latest",
          "root_message_id": "msg_root",
          "summary": "Fix BB Recorder upload retries",
          "latest_summary": "Also log retry jitter in telemetry",
          "project": "BB Recorder",
          "theme": "Uploads & Sync",
          "stage": "waiting_on_you",
          "status": "open",
          "turn_count": 3,
          "merged_ids": ["req_old_1", "req_old_2"],
          "turns": [
            {
              "id": "t1",
              "message_id": "msg_root",
              "summary": "Fix BB Recorder upload retries",
              "created_at": "2026-12-10T14:00:00Z",
              "reply_summary": "Started investigating retry backoff."
            },
            {
              "id": "t2",
              "messageId": "msg_latest",
              "summary": "Also log retry jitter in telemetry",
              "createdAt": "2026-12-10T15:30:00Z",
              "replySummary": "Added jitter metrics to PR #44."
            }
          ]
        },
        {
          "id": "req_auto_done",
          "summary": "Bump iOS build number",
          "project": "openAGI",
          "stage": "done",
          "status": "done",
          "closed_by": "auto_pr_merged"
        }
      ]
    }
    """

    let reqSnap = try JSONDecoder().decode(FleetOwnerRequestsSnapshot.self, from: Data(requestsJSON.utf8))
    XCTAssertEqual(reqSnap.counts?.autoClosed, 1)
    XCTAssertEqual(reqSnap.counts?.turnsConsolidated, 4)

    let living = try XCTUnwrap(reqSnap.requests.first)
    XCTAssertEqual(living.theme, "Uploads & Sync")
    XCTAssertEqual(living.turnCount, 3)
    XCTAssertEqual(living.resolvedTurnCount, 3)
    XCTAssertEqual(living.latestSummary, "Also log retry jitter in telemetry")
    XCTAssertEqual(living.rootMessageId, "msg_root")
    XCTAssertEqual(living.mergedIds, ["req_old_1", "req_old_2"])
    XCTAssertEqual(living.turns?.count, 2)
    XCTAssertEqual(living.turns?.first?.replySummary, "Started investigating retry backoff.")
    XCTAssertFalse(living.isAutoClosed)

    let autoDone = reqSnap.requests[1]
    XCTAssertEqual(autoDone.closedBy, "auto_pr_merged")
    XCTAssertTrue(autoDone.isAutoClosed)
    XCTAssertEqual(autoDone.resolvedTurnCount, 1)

    // Blocked item snake_case + camelCase rich context & transient fallback auto-recovery
    let blockedSnakeJSON = """
    {
      "id": "blk_rich",
      "threadKey": "paseo:bb3.a9",
      "title": "Deploy Loopit API",
      "state": "infra-blocked",
      "goal": "Roll out v2 billing webhook",
      "blocker_detail": "Missing STRIPE_WEBHOOK_SECRET in staging vault",
      "supervisor_tried": "Checked 1Password CLI and re-ran staging dry-run",
      "next_retry_at": "2026-12-10T17:00:00Z",
      "retry_attempts": 2,
      "remediation_status": "needs_owner"
    }
    """
    let richBlocker = try JSONDecoder().decode(FleetPortfolioBlockedItem.self, from: Data(blockedSnakeJSON.utf8))
    XCTAssertEqual(richBlocker.goal, "Roll out v2 billing webhook")
    XCTAssertEqual(richBlocker.blockerDetail, "Missing STRIPE_WEBHOOK_SECRET in staging vault")
    XCTAssertEqual(richBlocker.supervisorTried, "Checked 1Password CLI and re-ran staging dry-run")
    XCTAssertEqual(richBlocker.nextRetryAt, "2026-12-10T17:00:00Z")
    XCTAssertEqual(richBlocker.attempts, 2)
    XCTAssertTrue(richBlocker.needsOwnerUnblock)
    XCTAssertFalse(richBlocker.isAutoRecovering)

    // Transient 503 with remediationStatus == nil infers auto-recovery
    let transientFallback = FleetPortfolioBlockedItem(
      id: "blk_503_nil",
      title: "Agent worker",
      reason: "HTTP 503 service unavailable",
      state: "error",
      remediationStatus: nil
    )
    XCTAssertTrue(transientFallback.isAutoRecovering)
    XCTAssertEqual(transientFallback.autoRecoveryBadgeLabel, "Auto-recovering")
    XCTAssertFalse(transientFallback.needsOwnerUnblock)

    // Rich FleetPortfolioQuestion fields
    let questionJSON = """
    {
      "id": "q_rich",
      "kind": "approval",
      "title": "Enable Stripe live webhooks?",
      "body": "Staging tests passed 100%. Ready to cut over production webhook secret.",
      "goal": "Complete Loopit billing cutover",
      "recommendation": "Approve cutover now while traffic is low",
      "options": ["Approve cutover", "Hold until Monday"]
    }
    """
    let q = try JSONDecoder().decode(FleetPortfolioQuestion.self, from: Data(questionJSON.utf8))
    XCTAssertEqual(q.body, "Staging tests passed 100%. Ready to cut over production webhook secret.")
    XCTAssertEqual(q.goal, "Complete Loopit billing cutover")
    XCTAssertEqual(q.recommendation, "Approve cutover now while traffic is low")
    XCTAssertEqual(q.options, ["Approve cutover", "Hold until Monday"])
  }

  func testOwnerRequestGroupingByProjectSortingAndGeneralAlwaysLast() {
    let requests = [
      FleetOwnerRequest(id: "g1", summary: "General urgent", project: nil, stage: "waiting_on_you", updatedAt: "2026-12-10T16:30:00Z"),
      FleetOwnerRequest(id: "b1", summary: "Brex moving", project: "Brex", stage: "moving_forward", updatedAt: "2026-12-10T16:20:00Z"),
      FleetOwnerRequest(id: "l1", summary: "Loopit pinned moving", project: "Loopit", stage: "moving_forward", updatedAt: "2026-12-10T15:00:00Z"),
      FleetOwnerRequest(id: "r1", summary: "BB Recorder needs you 1", project: "BB Recorder", stage: "waiting_on_you", updatedAt: "2026-12-10T14:00:00Z"),
      FleetOwnerRequest(id: "r2", summary: "BB Recorder needs you 2", project: "bb recorder", stage: "waiting_on_you", updatedAt: "2026-12-10T14:10:00Z"),
      FleetOwnerRequest(id: "o1", summary: "openAGI needs you", project: "openAGI", stage: "waiting_on_you", updatedAt: "2026-12-10T16:00:00Z")
    ]

    let sections = OwnerRequestGrouping.group(
      requests,
      mode: .byProject,
      pinnedProjectKeys: ["loopit"]
    )

    // Order: BB Recorder (2 waiting) -> openAGI (1 waiting) -> Loopit (pinned) -> Brex (recent open) -> General (ALWAYS last)
    XCTAssertEqual(sections.map(\.title), ["BB Recorder", "openAGI", "Loopit", "Brex", "General"])
    XCTAssertEqual(sections[0].waitingOnYouCount, 2)
    XCTAssertEqual(sections[0].items.count, 2)
    XCTAssertEqual(sections[1].waitingOnYouCount, 1)
    XCTAssertTrue(sections.last?.isGeneral == true)
  }

  func testSynthesizeStageReasonReplacesGenericHubCountsWithConcreteContext() {
    XCTAssertTrue(ProjectsBoardBuilder.isGenericHubCountReason("2 decisions waiting on you"))
    XCTAssertTrue(ProjectsBoardBuilder.isGenericHubCountReason("1 blocked session needs unblocking"))
    XCTAssertTrue(ProjectsBoardBuilder.isGenericHubCountReason("1 running · 1 waiting on CI"))
    XCTAssertFalse(ProjectsBoardBuilder.isGenericHubCountReason("Merge PR #610 waiting on your approval"))

    let portfolio = FleetPortfolioSnapshot(
      projects: [
        FleetPortfolioProject(
          id: "proj-dec",
          name: "DecisionProj",
          counts: FleetPortfolioCounts(running: 0, waitingCi: 0, needsYou: 2, total: 2),
          openQuestions: [
            FleetPortfolioQuestion(id: "q1", title: "Approve App Store release v1.3?")
          ],
          stage: "waiting_on_you",
          stageReason: "2 decisions waiting on you"
        ),
        FleetPortfolioProject(
          id: "proj-blk",
          name: "BlockerProj",
          counts: FleetPortfolioCounts(running: 0, waitingCi: 0, needsYou: 0, total: 1, blocked: 1),
          stage: "waiting_on_you",
          stageReason: "1 blocked session needs unblocking",
          blockedItems: [
            FleetPortfolioBlockedItem(
              id: "b1",
              title: "Signing job",
              reason: "Generic failure",
              state: "infra-blocked",
              remediationStatus: "needs_owner",
              blockerDetail: "Provisioning certificate expired on Mac mini"
            )
          ]
        ),
        FleetPortfolioProject(
          id: "proj-run",
          name: "RunningProj",
          counts: FleetPortfolioCounts(running: 1, waitingCi: 1, needsYou: 0, total: 2),
          activeWork: [
            FleetPortfolioActiveWork(id: "aw1", goal: "Ship Living Request Threads on Mac & iOS")
          ],
          stage: "moving_forward",
          stageReason: "1 running · 1 waiting on CI"
        )
      ]
    )

    let board = ProjectsBoardBuilder.build(portfolio: portfolio, hierarchyProjects: [], threads: [], questions: [])
    let byName = Dictionary(uniqueKeysWithValues: board.items.map { ($0.name, $0) })

    XCTAssertEqual(byName["DecisionProj"]?.stageReason, "Approve App Store release v1.3?")
    XCTAssertEqual(byName["BlockerProj"]?.stageReason, "Blocked: Provisioning certificate expired on Mac mini")
    XCTAssertEqual(byName["RunningProj"]?.stageReason, "Ship Living Request Threads on Mac & iOS")
  }
}
