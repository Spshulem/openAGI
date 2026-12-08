import XCTest
import os
import SupervisorChannelsKit
@testable import OpenAGI

final class HomeInboxSearchProgressiveTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        StubProtocol.failure = nil
        StubProtocol.handler = nil
    }

    override func tearDownWithError() throws {
        StubProtocol.failure = nil
        StubProtocol.handler = nil
        try FileManager.default.removeItem(at: directory)
    }

    // MARK: - 1. MobileSearchRanking Recency & Deduplication

    func testMobileSearchRankingSortsByRecencyWithinTierAndDeduplicates() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let older = now.addingTimeInterval(-3600)
        let newest = now.addingTimeInterval(-120)
        let middle = now.addingTimeInterval(-900)

        let localOlder = MobileSearchResultItem(
            id: "session:paseo:srv.old",
            kind: .session,
            title: "Auth refresh session",
            subtitle: "#openagi",
            snippet: nil,
            sourceBadge: "Paseo",
            projectName: "openagi",
            threadKey: "paseo:srv.old",
            codingChatId: nil,
            codingEventId: nil,
            cardId: nil,
            taskId: nil,
            isLive: false,
            isWaiting: false,
            lastActivityAt: older,
            relevanceTier: 1,
            isDeepHit: false
        )
        let localNewest = MobileSearchResultItem(
            id: "session:codex:abc123",
            kind: .session,
            title: "Auth token rotation",
            subtitle: "#openagi",
            snippet: nil,
            sourceBadge: "Codex",
            projectName: "openagi",
            threadKey: "codex:abc123",
            codingChatId: nil,
            codingEventId: nil,
            cardId: nil,
            taskId: nil,
            isLive: true,
            isWaiting: false,
            lastActivityAt: newest,
            relevanceTier: 1,
            isDeepHit: false
        )
        let remoteDuplicateWithDeepSnippet = MobileSearchResultItem(
            id: "session:codex:abc123",
            kind: .session,
            title: "Auth token rotation",
            subtitle: "#openagi",
            snippet: "Matched deep transcript line about refresh token rotation",
            sourceBadge: "Codex",
            projectName: "openagi",
            threadKey: "codex:abc123",
            codingChatId: nil,
            codingEventId: nil,
            cardId: nil,
            taskId: nil,
            isLive: false,
            isWaiting: false,
            lastActivityAt: older,
            relevanceTier: 2,
            isDeepHit: true
        )
        let middleItem = MobileSearchResultItem(
            id: "session:claude:mid99",
            kind: .session,
            title: "Auth middleware cleanup",
            subtitle: "#api",
            snippet: "Cleaned middleware",
            sourceBadge: "Claude",
            projectName: "api",
            threadKey: "claude:mid99",
            codingChatId: nil,
            codingEventId: nil,
            cardId: nil,
            taskId: nil,
            isLive: false,
            isWaiting: false,
            lastActivityAt: middle,
            relevanceTier: 1,
            isDeepHit: true
        )
        let projectItem = MobileSearchResultItem(
            id: "project:auth",
            kind: .project,
            title: "# auth",
            subtitle: "2 sessions",
            snippet: nil,
            sourceBadge: "Project",
            projectName: "auth",
            threadKey: nil,
            codingChatId: nil,
            codingEventId: nil,
            cardId: nil,
            taskId: nil,
            isLive: false,
            isWaiting: false,
            lastActivityAt: older,
            relevanceTier: 0,
            isDeepHit: false
        )

        let rankedAll = MobileSearchRanking.rankAndDeduplicate(
            [localOlder, remoteDuplicateWithDeepSnippet, middleItem, localNewest, projectItem],
            scope: .all
        )

        // Exact/prefix tier 0 first, then tier 1 strictly newest -> middle -> older, with codex:abc123 deduplicated!
        XCTAssertEqual(rankedAll.map(\.id), [
            "project:auth",
            "session:codex:abc123",
            "session:claude:mid99",
            "session:paseo:srv.old"
        ])
        let mergedCodex = rankedAll[1]
        XCTAssertEqual(mergedCodex.snippet, "Matched deep transcript line about refresh token rotation")
        XCTAssertTrue(mergedCodex.isLive, "Deduplication must keep live status from local thread")
        XCTAssertEqual(mergedCodex.lastActivityAt, newest, "Deduplication must keep the newest timestamp")
        XCTAssertEqual(mergedCodex.relevanceTier, 1, "Deduplication must keep the strongest relevance tier")

        // Deep transcripts scope excludes non-session kinds (projects/tasks/decisions).
        let rankedDeep = MobileSearchRanking.rankAndDeduplicate(
            [localOlder, remoteDuplicateWithDeepSnippet, middleItem, localNewest, projectItem],
            scope: .deepTranscripts
        )
        XCTAssertEqual(rankedDeep.map(\.id), [
            "session:codex:abc123",
            "session:claude:mid99",
            "session:paseo:srv.old"
        ])

        // Source badges & relative ages
        XCTAssertEqual(MobileSearchRanking.sourceBadge(forKey: "paseo:srv.1"), "Paseo")
        XCTAssertEqual(MobileSearchRanking.sourceBadge(forKey: "antigravity:conv1"), "Antigravity")
        XCTAssertEqual(MobileSearchRanking.sourceBadge(forKey: nil, sourceKind: "opencode"), "OpenCode")
        XCTAssertEqual(MobileSearchRanking.sourceBadge(forKey: nil, sourceKind: "claude_code"), "Claude")
        XCTAssertEqual(MobileSearchRanking.relativeAge(now.addingTimeInterval(-120), now: now), "2m")
        XCTAssertEqual(MobileSearchRanking.relativeAge(now.addingTimeInterval(-3600), now: now), "1h")
        XCTAssertEqual(MobileSearchRanking.relativeAge(now.addingTimeInterval(-3 * 86400), now: now), "3d")
    }

    // MARK: - 2. Unified Inbox (allActionableCards) & Workbench Noise Suppression

    func testAllActionableCardsUnifiesCardsAndRemainingQuestionsWithoutTruncation() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let card1 = SupervisorCard(
            id: "card-1",
            questionId: "q1",
            kind: "agent_decision",
            headline: "Card 1 for q1",
            needsYou: true,
            noticedAt: now.addingTimeInterval(-600)
        )
        let nonActionableCard = SupervisorCard(
            id: "card-fyi",
            questionId: "q_fyi",
            kind: "completed",
            headline: "Completed FYI",
            needsYou: false,
            noticedAt: now
        )
        let q1Duplicate = FleetQuestion(
            id: "q1",
            title: "Duplicate of card 1",
            createdAt: now.addingTimeInterval(-600),
            needsYou: true
        )
        let q2Newer = FleetQuestion(
            id: "q2",
            title: "Question 2 not in cards",
            options: ["approve", "defer"],
            kind: "agent-ask",
            threadKey: "paseo:srv.q2",
            createdAt: now.addingTimeInterval(-60),
            needsYou: true
        )
        let q3Ready = FleetQuestion(
            id: "q3",
            title: "PR #500 ready to merge",
            kind: "ready",
            threadKey: "codex:q3",
            createdAt: now.addingTimeInterval(-300),
            needsYou: true
        )
        let q4NotNeedsYou = FleetQuestion(
            id: "q4",
            title: "Informational only",
            createdAt: now,
            needsYou: false
        )

        let state = FleetState(
            snapshot: FleetSnapshot(threads: [
                FleetThread(key: "paseo:srv.q2", project: "openagi"),
                FleetThread(key: "codex:q3", project: "web")
            ]),
            questions: [q1Duplicate, q2Newer, q3Ready, q4NotNeedsYou],
            cards: [card1, nonActionableCard]
        )

        // Old resolvedCards truncated to just [card1]; allActionableCards must include ALL 3 actionable items!
        XCTAssertEqual(SupervisorFormat.resolvedCards(state).count, 1)
        let unified = SupervisorFormat.allActionableCards(state)
        XCTAssertEqual(unified.count, 3)
        // Priority: merge_ready (q3) before normal decisions, then newest normal decision (q2) before older (card1).
        XCTAssertEqual(unified.map(\.id), ["question:q3", "question:q2", "card-1"])
        XCTAssertEqual(unified[1].project, "openagi")
        XCTAssertEqual(unified[1].primaryAction?.label, "Approve")
    }

    func testWarningSuppressesOptionalWorkbenchNoise() {
        let workbenchOnly = FleetState(
            snapshot: FleetSnapshot(sourceErrors: ["workbench": .string("connection refused")])
        )
        XCTAssertNil(SupervisorFormat.warning(workbenchOnly))

        let workbenchAndCodex = FleetState(
            snapshot: FleetSnapshot(sourceErrors: [
                "workbench": .string("not paired"),
                "codex": .string("timeout")
            ])
        )
        XCTAssertEqual(
            SupervisorFormat.warning(workbenchAndCodex),
            "Couldn't read codex on the last scan."
        )

        let workbenchOnlyBanner = FleetState(
            freshness: SupervisorFreshness(
                status: "degraded",
                banner: SupervisorFreshness.Banner(
                    headline: "1 source is not live.",
                    lines: ["Workbench offline: not paired on this Mac."]
                )
            )
        )
        XCTAssertNil(SupervisorFormat.warning(workbenchOnlyBanner))
    }

    // MARK: - 3. Progressive FleetThreadConversation Decoding, Pagination & Merge

    func testFleetThreadConversationDecodesProgressiveFieldsAndSendsQueryParams() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        let client = DaemonClient(
            server: URL(string: "http://mac.tail1234.ts.net:43210")!,
            nodeID: "mobile:abc",
            token: String(repeating: "a", count: 43),
            session: URLSession(configuration: config)
        )

        let payload = Data(#"""
        {
          "thread": {
            "key": "paseo:srv.progressive",
            "conversation": {
              "messages": [
                {"id": "msg_31", "role": "user", "text": "Check build"},
                {"id": "msg_32", "role": "assistant", "text": "Build green"}
              ],
              "truncated": true,
              "hasOlder": true,
              "oldestMessageId": "msg_31",
              "totalCount": 95,
              "unavailableReason": null
            }
          }
        }
        """#.utf8)

        StubProtocol.handler = { request in
            (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, payload)
        }

        let initial = try await client.fleetThreadDetail(key: "paseo:srv.progressive")
        let initialReq = try XCTUnwrap(StubProtocol.lastRequest)
        let initialQuery = URLComponents(url: initialReq.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(initialQuery.first(where: { $0.name == "limit" })?.value, "30")
        XCTAssertNil(initialQuery.first(where: { $0.name == "before" }))

        let conv: FleetThreadConversation = try XCTUnwrap(initial.conversation)
        XCTAssertEqual(conv.hasOlder, true)
        XCTAssertEqual(conv.oldestMessageId, "msg_31")
        XCTAssertEqual(conv.totalCount, 95)

        // Paginated older fetch
        let olderPayload = Data(#"""
        {
          "thread": {
            "key": "paseo:srv.progressive",
            "conversation": {
              "messages": [
                {"id": "msg_29", "role": "user", "text": "Earlier prompt"},
                {"id": "msg_30", "role": "assistant", "text": "Earlier reply"},
                {"id": "msg_31", "role": "user", "text": "Check build"}
              ],
              "truncated": false,
              "hasOlder": false,
              "oldestMessageId": "msg_29",
              "totalCount": 95
            }
          }
        }
        """#.utf8)
        StubProtocol.handler = { request in
            (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, olderPayload)
        }

        let olderDetail = try await client.fleetThreadDetail(key: "paseo:srv.progressive", limit: 40, before: "msg_31")
        let olderReq = try XCTUnwrap(StubProtocol.lastRequest)
        let olderQuery = URLComponents(url: olderReq.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(olderQuery.first(where: { $0.name == "limit" })?.value, "40")
        XCTAssertEqual(olderQuery.first(where: { $0.name == "before" })?.value, "msg_31")

        let merged = FleetConversationMerge.prependOlder(
            existing: conv,
            olderPage: try XCTUnwrap(olderDetail.conversation)
        )
        XCTAssertEqual(merged.addedCount, 2)
        XCTAssertEqual(merged.conversation.messages.map(\.id), ["msg_29", "msg_30", "msg_31", "msg_32"])
        XCTAssertEqual(merged.conversation.hasOlder, false)
        XCTAssertEqual(merged.conversation.oldestMessageId, "msg_29")
    }

    // MARK: - 4. Multi-Task Sequential Completion Never Locks Other Tasks

    @MainActor
    func testRapidMultiTaskCompletionDoesNotLockUnrelatedTaskIDsOrWipeSnapshot() async throws {
        let credentials = Credentials(
            server: URL(string: "https://daemon.example.com")!,
            nodeID: "mobile:fixture",
            token: "synthetic-test-token"
        )
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        let client = DaemonClient(
            server: credentials.server,
            nodeID: credentials.nodeID,
            token: credentials.token,
            session: URLSession(configuration: configuration)
        )
        let store = SnapshotStore(directory: directory)
        let queue = OutboundQueue(directory: directory)

        let summaryData = try Data(contentsOf: URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "fixtures/summary-populated.json"))
        let summary = try ProtocolDecoder.json.decode(MobileSummary.self, from: summaryData)
        _ = try store.storeFresh(summary: summary, etag: "etag-1")

        let model = AppModel(
            credentials: credentials,
            client: client,
            store: store,
            queue: queue,
            chatDirectory: directory
        )
        let initialTasks = try XCTUnwrap(model.snapshot?.visibleToday)
        XCTAssertEqual(initialTasks.count, 3)

        let firstTask = initialTasks[0]
        let secondTask = initialTasks[1]
        let thirdTask = initialTasks[2]

        let firstRequestStarted = expectation(description: "first task network request started")
        let releaseNetwork = DispatchSemaphore(value: 0)
        defer { releaseNetwork.signal() }
        let completedPaths = OSAllocatedUnfairLock(initialState: [String]())

        StubProtocol.handler = { request in
            let path = request.url?.path ?? ""
            if path == "/tasks/\(firstTask.id)/complete" {
                firstRequestStarted.fulfill()
                _ = releaseNetwork.wait(timeout: .now() + 5)
            }
            if path.hasSuffix("/complete") {
                completedPaths.withLock { $0.append(path) }
            }
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data("{}".utf8))
        }

        // Start completing task 1 (its network call will block on releaseNetwork).
        let t1 = Task { await model.completeToday(taskID: firstTask.id) }
        let waited = await XCTWaiter.fulfillment(of: [firstRequestStarted], timeout: 2)
        XCTAssertEqual(waited, .completed)

        // While task 1 is still blocked on the network:
        // 1) Task 1 is already removed optimistically from visibleToday and snapshot is NEVER nil.
        XCTAssertNotNil(model.snapshot)
        XCTAssertEqual(model.snapshot?.visibleToday.map(\.id), [secondTask.id, thirdTask.id])
        // 2) Neither task 2 nor task 3 is locked in completingTaskIDs!
        XCTAssertFalse(model.completingTaskIDs.contains(secondTask.id))
        XCTAssertFalse(model.completingTaskIDs.contains(thirdTask.id))

        // 3) Rapidly check off task 2 and task 3 while task 1's HTTP request is STILL blocked!
        let t2 = Task { await model.completeToday(taskID: secondTask.id) }
        let t3 = Task { await model.completeToday(taskID: thirdTask.id) }
        await Task.yield()
        await Task.yield()

        XCTAssertNotNil(model.snapshot)
        XCTAssertEqual(model.snapshot?.visibleToday.map(\.id), [])

        // Release network and confirm all 3 tasks drain cleanly.
        releaseNetwork.signal()
        await t1.value
        await t2.value
        await t3.value

        let sent = Set(completedPaths.withLock { $0 })
        XCTAssertEqual(sent, Set([
            "/tasks/\(firstTask.id)/complete",
            "/tasks/\(secondTask.id)/complete",
            "/tasks/\(thirdTask.id)/complete"
        ]))
        XCTAssertTrue(model.queue.all().isEmpty)
        XCTAssertTrue(model.completingTaskIDs.isEmpty)
    }
}
