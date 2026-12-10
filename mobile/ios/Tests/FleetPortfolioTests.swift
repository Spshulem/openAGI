import XCTest
@testable import OpenAGI

final class FleetPortfolioTests: XCTestCase {
    private var directory: URL!
    private let credentials = Credentials(
        server: URL(string: "https://daemon.example.com")!,
        nodeID: "mobile:portfolio-test",
        token: "synthetic-portfolio-token"
    )

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        StubProtocol.failure = nil
        StubProtocol.handler = nil
        StubProtocol.lastRequest = nil
    }

    override func tearDownWithError() throws {
        StubProtocol.failure = nil
        StubProtocol.handler = nil
        StubProtocol.lastRequest = nil
        try FileManager.default.removeItem(at: directory)
    }

    private func makeClient() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return DaemonClient(
            server: credentials.server,
            nodeID: credentials.nodeID,
            token: credentials.token,
            session: URLSession(configuration: config)
        )
    }

    func testPortfolioDecodesThreeStageBlockedAndWaitingCIAndRoundTrips() throws {
        let enrichedJSON = Data(#"""
        {
          "at": "2026-12-10T01:00:00Z",
          "snapshotAt": "2026-12-10T00:59:50Z",
          "totals": {
            "projects": 2,
            "threads": 5,
            "running": 2,
            "waitingCi": 1,
            "needsYou": 1,
            "orphanedNeedsHuman": 0,
            "stalled": 0,
            "activeWorkItems": 2,
            "activeWorkUnowned": 0,
            "pinned": 1,
            "blocked": 1,
            "working": 1,
            "waitingOnYou": 1,
            "movingForward": 1,
            "done": 0
          },
          "projects": [
            {
              "id": "openagi",
              "name": "openAGI",
              "pinned": true,
              "approvedDone": false,
              "priority": "ASAP",
              "repo": "spencer/openAGI",
              "status": "needs-you",
              "stage": "waiting_on_you",
              "stageReason": "1 decision waiting on you",
              "headline": "Approve iOS release PR",
              "counts": {
                "running": 2,
                "waitingCi": 1,
                "needsYou": 1,
                "orphanedNeedsHuman": 0,
                "blocked": 1,
                "stalled": 0,
                "done": 1,
                "total": 4,
                "activeWork": 1,
                "openPrs": 2
              },
              "latestActivityAt": "2026-12-10T00:58:00Z",
              "openQuestions": [
                {
                  "id": "q_approve_1",
                  "kind": "approval",
                  "title": "Ship build 2186?",
                  "threadKey": "codex:ios-board",
                  "prRef": "spencer/openAGI#420"
                }
              ],
              "blockedItems": [
                {
                  "threadKey": "paseo:runner-1",
                  "title": "Xcode archive runner",
                  "prRef": "spencer/openAGI#421",
                  "prUrl": "https://github.com/spencer/openAGI/pull/421",
                  "state": "infra-blocked",
                  "reason": "Provisioning profile expired",
                  "recommendedAction": "Renew profile and retry archive",
                  "lastActivityAt": "2026-12-10T00:55:00Z"
                }
              ],
              "waitingCiItems": [
                {
                  "threadKey": "codex:ios-board",
                  "title": "iOS Projects v2",
                  "prRef": "spencer/openAGI#420",
                  "prUrl": "https://github.com/spencer/openAGI/pull/420",
                  "ciState": "PENDING",
                  "lastActivityAt": "2026-12-10T00:58:00Z"
                }
              ],
              "activeWork": [
                {
                  "id": "aw_1",
                  "goal": "Ship Projects Status Board v2",
                  "nextAction": "Merge iOS PR",
                  "ownerThreadKey": "codex:ios-board",
                  "prRef": "#420"
                }
              ],
              "threads": [
                {
                  "key": "codex:ios-board",
                  "title": "iOS Projects Board",
                  "state": "running",
                  "prRef": "spencer/openAGI#420",
                  "hasOpenQuestion": true,
                  "muted": false,
                  "lastActivityAt": "2026-12-10T00:58:00Z"
                }
              ],
              "openPrs": [
                {
                  "ref": "spencer/openAGI#420",
                  "number": 420,
                  "title": "Add Projects Status Board v2",
                  "url": "https://github.com/spencer/openAGI/pull/420",
                  "state": "OPEN",
                  "ciStatus": "pending"
                },
                "spencer/openAGI#421"
              ]
            },
            {
              "id": "legacy",
              "name": "Legacy",
              "counts": { "total": 1 }
            }
          ]
        }
        """#.utf8)

        let decoded = try ProtocolDecoder.json.decode(FleetPortfolio.self, from: enrichedJSON)
        XCTAssertEqual(decoded.totals.projects, 2)
        XCTAssertEqual(decoded.totals.pinned, 1)
        XCTAssertEqual(decoded.totals.blocked, 1)
        XCTAssertEqual(decoded.totals.waitingOnYou, 1)
        XCTAssertEqual(decoded.totals.movingForward, 1)
        XCTAssertEqual(decoded.totals.done, 0)
        XCTAssertEqual(decoded.projects.count, 2)

        let first = try XCTUnwrap(decoded.projects.first)
        XCTAssertEqual(first.name, "openAGI")
        XCTAssertEqual(first.pinned, true)
        XCTAssertEqual(first.approvedDone, false)
        XCTAssertEqual(first.stage, "waiting_on_you")
        XCTAssertEqual(first.stageReason, "1 decision waiting on you")
        XCTAssertEqual(first.blockedItems?.count, 1)
        XCTAssertEqual(first.blockedItems?.first?.reason, "Provisioning profile expired")
        XCTAssertEqual(first.blockedItems?.first?.recommendedAction, "Renew profile and retry archive")
        XCTAssertEqual(first.blockedItems?.first?.githubURL?.absoluteString, "https://github.com/spencer/openAGI/pull/421")
        XCTAssertEqual(first.waitingCiItems?.count, 1)
        XCTAssertEqual(first.waitingCiItems?.first?.ciState, "PENDING")
        XCTAssertEqual(first.waitingCiItems?.first?.shortPrRef, "PR #420")
        XCTAssertEqual(first.waitingCiItems?.first?.githubURL?.absoluteString, "https://github.com/spencer/openAGI/pull/420")
        XCTAssertEqual(first.openPrs?.count, 2)

        // Round-trip Codable for WorkspaceCache persistence
        let encoded = try JSONEncoder().encode(decoded)
        let roundTripped = try JSONDecoder().decode(FleetPortfolio.self, from: encoded)
        XCTAssertEqual(roundTripped, decoded)

        // Minimal / empty payload decodes leniently without failing
        let empty = try ProtocolDecoder.json.decode(FleetPortfolio.self, from: Data("{}".utf8))
        XCTAssertTrue(empty.projects.isEmpty)
        XCTAssertEqual(empty.totals.projects, 0)
    }

    func testOwnerRequestsSnapshotDecodesBothItemsAndRequestsArraysAndRoundTrips() throws {
        // Hub shape uses `items` + `counts`
        let hubJSON = Data(#"""
        {
          "at": "2026-12-10T01:15:00Z",
          "windowDays": 14,
          "counts": {
            "total": 2,
            "waitingOnYou": 1,
            "movingForward": 0,
            "done": 1,
            "dismissed": 0,
            "blocked": 1
          },
          "items": [
            {
              "id": "req_abc123",
              "messageId": "msg_99",
              "summary": "Ship iOS Projects v2 and Requests ledger",
              "project": "openAGI",
              "stage": "waiting_on_you",
              "status": "blocked",
              "statusReason": "Handoff failed or unconfirmed — retry",
              "threadKey": "paseo:ios-1",
              "prRef": "spencer/openAGI#606",
              "prUrl": "https://github.com/spencer/openAGI/pull/606",
              "handoffConfirmed": false,
              "createdAt": "2026-12-10T00:30:00Z",
              "updatedAt": "2026-12-10T01:10:00Z"
            },
            {
              "id": "req_done1",
              "summary": "Merge Mac v0.0.138",
              "project": "openAGI",
              "stage": "done",
              "status": "done",
              "statusReason": "Marked done by owner"
            }
          ]
        }
        """#.utf8)

        let decodedHub = try ProtocolDecoder.json.decode(FleetOwnerRequestsSnapshot.self, from: hubJSON)
        XCTAssertEqual(decodedHub.requests.count, 2)
        XCTAssertEqual(decodedHub.openCount, 1)
        XCTAssertEqual(decodedHub.totals?.waitingOnYou, 1)
        XCTAssertEqual(decodedHub.totals?.done, 1)
        XCTAssertEqual(decodedHub.requests[0].id, "req_abc123")
        XCTAssertEqual(decodedHub.requests[0].messageId, "msg_99")
        XCTAssertEqual(decodedHub.requests[0].normalizedStage, "waiting_on_you")
        XCTAssertFalse(decodedHub.requests[0].isDone)
        XCTAssertEqual(decodedHub.requests[0].shortPrRef, "PR #606")
        XCTAssertEqual(decodedHub.requests[0].githubURL?.absoluteString, "https://github.com/spencer/openAGI/pull/606")
        XCTAssertTrue(decodedHub.requests[1].isDone)

        let encoded = try JSONEncoder().encode(decodedHub)
        let roundTripped = try JSONDecoder().decode(FleetOwnerRequestsSnapshot.self, from: encoded)
        XCTAssertEqual(roundTripped, decodedHub)

        // Alternate shape using `requests` + `totals`
        let altJSON = Data(#"""
        {
          "totals": { "total": 1, "open": 1, "movingForward": 1 },
          "requests": [
            {
              "id": "req_alt",
              "title": "Run nightly build",
              "stage": "moving_forward",
              "reason": "Linked session is actively running"
            }
          ]
        }
        """#.utf8)
        let decodedAlt = try ProtocolDecoder.json.decode(FleetOwnerRequestsSnapshot.self, from: altJSON)
        XCTAssertEqual(decodedAlt.requests.count, 1)
        XCTAssertEqual(decodedAlt.requests[0].summary, "Run nightly build")
        XCTAssertEqual(decodedAlt.requests[0].normalizedStage, "moving_forward")
        XCTAssertEqual(decodedAlt.requests[0].statusReason, "Linked session is actively running")
    }

    func testSupervisorReasoningEffortStateDecodesAndRoundTrips() throws {
        let hubJSON = Data(#"""
        {
          "sessionId": "devices:supervisor:main",
          "provider": "openai",
          "model": "gpt-6.2-sol",
          "supported": true,
          "options": ["low", "medium", "high", "xhigh"],
          "sessionOverride": "xhigh",
          "effective": "xhigh"
        }
        """#.utf8)

        let decoded = try ProtocolDecoder.json.decode(SupervisorReasoningEffortState.self, from: hubJSON)
        XCTAssertTrue(decoded.supported)
        XCTAssertEqual(decoded.provider, "openai")
        XCTAssertEqual(decoded.model, "gpt-6.2-sol")
        XCTAssertEqual(decoded.effort, "xhigh")
        XCTAssertEqual(decoded.displayLabel, "Extra High")
        XCTAssertEqual(decoded.options, ["low", "medium", "high", "xhigh"])

        let encoded = try JSONEncoder().encode(decoded)
        let roundTripped = try JSONDecoder().decode(SupervisorReasoningEffortState.self, from: encoded)
        XCTAssertEqual(roundTripped, decoded)

        // Default / unsupported shape
        let defaultJSON = Data(#"""
        {
          "supported": false,
          "provider": "local",
          "model": "llama",
          "sessionOverride": null,
          "effective": "provider default",
          "options": [],
          "unavailableReason": "Model does not support reasoning effort."
        }
        """#.utf8)
        let decodedDefault = try ProtocolDecoder.json.decode(SupervisorReasoningEffortState.self, from: defaultJSON)
        XCTAssertFalse(decodedDefault.supported)
        XCTAssertNil(decodedDefault.effort)
        XCTAssertEqual(decodedDefault.displayLabel, "Default")
        XCTAssertEqual(decodedDefault.reason, "Model does not support reasoning effort.")
    }

    func testDaemonClientFleetPortfolioRequestsMetaAndEffortEndpoints() async throws {
        let client = makeClient()

        // 1. GET /fleet/api/portfolio
        let portfolioPayload = Data(#"""
        {
          "at": "2026-12-10T01:00:00Z",
          "totals": { "projects": 1, "running": 1 },
          "projects": [
            {
              "id": "paseo",
              "name": "Paseo",
              "pinned": true,
              "counts": { "running": 1, "total": 1 }
            }
          ]
        }
        """#.utf8)
        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, portfolioPayload)
        }
        let portfolio = try await client.fleetPortfolio(project: "Paseo", limit: 200)
        var req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.url?.path, "/fleet/api/portfolio")
        XCTAssertEqual(req.httpMethod, "GET")
        let query = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(query.first(where: { $0.name == "limit" })?.value, "100")
        XCTAssertEqual(query.first(where: { $0.name == "project" })?.value, "Paseo")
        XCTAssertEqual(portfolio.projects.first?.name, "Paseo")

        // 2. GET /fleet/api/requests
        let requestsPayload = Data(#"""
        {
          "counts": { "total": 1, "waitingOnYou": 1 },
          "items": [ { "id": "req_1", "summary": "Verify build", "stage": "waiting_on_you" } ]
        }
        """#.utf8)
        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, requestsPayload)
        }
        let requests = try await client.fleetRequests(limit: 50, status: "open")
        req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.url?.path, "/fleet/api/requests")
        XCTAssertEqual(req.httpMethod, "GET")
        let reqQuery = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(reqQuery.first(where: { $0.name == "limit" })?.value, "50")
        XCTAssertEqual(reqQuery.first(where: { $0.name == "status" })?.value, "open")
        XCTAssertEqual(requests.requests.first?.id, "req_1")

        // 3. POST /fleet/api/requests/:id/status
        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data("{}".utf8))
        }
        try await client.updateFleetRequestStatus(id: "req_1", status: "done")
        req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.url?.path, "/fleet/api/requests/req_1/status")
        XCTAssertEqual(req.httpMethod, "POST")

        // 4. POST /fleet/api/projects
        try await client.updateProjectMeta(name: "openAGI", pinned: true, approvedDone: false)
        req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.url?.path, "/fleet/api/projects")
        XCTAssertEqual(req.httpMethod, "POST")

        // 5. GET & POST /conversations/supervisor/reasoning-effort
        let effortPayload = Data(#"""
        {
          "supported": true,
          "provider": "openai",
          "model": "gpt-6.2-sol",
          "sessionOverride": "high",
          "options": ["low", "medium", "high", "xhigh"]
        }
        """#.utf8)
        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, effortPayload)
        }
        let effort = try await client.supervisorReasoningEffort()
        req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.url?.path, "/conversations/supervisor/reasoning-effort")
        XCTAssertEqual(req.httpMethod, "GET")
        XCTAssertEqual(effort.effort, "high")

        let updatedEffort = try await client.setSupervisorReasoningEffort("high")
        req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.url?.path, "/conversations/supervisor/reasoning-effort")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(updatedEffort.effort, "high")
    }

    @MainActor
    func testAppModelRefreshPortfolioAndRequestsPersistAndHydrateFromCache() async throws {
        StubProtocol.handler = { req in
            if req.url?.path == "/fleet/api/requests" {
                let payload = Data(#"""
                {
                  "counts": { "total": 1, "waitingOnYou": 1 },
                  "items": [ { "id": "req_cached", "summary": "Check iOS release", "stage": "waiting_on_you" } ]
                }
                """#.utf8)
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, payload)
            }
            let payload = Data(#"""
            {
              "at": "2026-12-10T01:00:00Z",
              "totals": { "projects": 1, "running": 2 },
              "projects": [
                {
                  "id": "openagi",
                  "name": "openAGI",
                  "pinned": true,
                  "priority": "HIGH",
                  "stage": "moving_forward",
                  "stageReason": "2 running",
                  "headline": "2 agents working",
                  "counts": { "running": 2, "total": 2 }
                }
              ]
            }
            """#.utf8)
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, payload)
        }

        let app = AppModel(
            credentials: credentials,
            client: makeClient(),
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )
        await app.refreshPortfolio(force: true)
        await app.refreshRequests(force: true)
        XCTAssertEqual(app.latestFleetPortfolio?.projects.first?.name, "openAGI")
        XCTAssertEqual(app.latestFleetRequests?.requests.first?.id, "req_cached")

        let relaunched = AppModel(
            credentials: credentials,
            client: makeClient(),
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )
        XCTAssertEqual(relaunched.latestFleetPortfolio?.projects.first?.name, "openAGI")
        XCTAssertEqual(relaunched.latestFleetPortfolio?.projects.first?.priority, "HIGH")
        XCTAssertEqual(relaunched.latestFleetRequests?.requests.first?.id, "req_cached")
    }

    func testBoardSnapshotThreeStageDerivationIgnoresBogusStalledAndFiltersWaitingCI() throws {
        let portfolio = FleetPortfolio(
            totals: FleetPortfolioTotals(projects: 4, threads: 6, running: 1, waitingCi: 1, needsYou: 1),
            projects: [
                // 1. Pinned project with open decision + open PR -> Waiting on You
                FleetPortfolioProject(
                    id: "openagi",
                    name: "openagi",
                    repo: "spencer/openAGI",
                    stage: "waiting_on_you",
                    stageReason: "1 decision waiting on you",
                    approvedDone: false,
                    headline: "Waiting on release approval",
                    counts: FleetPortfolioCounts(running: 1, waitingCi: 0, needsYou: 1, total: 2),
                    openQuestions: [
                        FleetPortfolioQuestion(id: "q1", kind: "approval", title: "Merge iOS board?", threadKey: "codex:1", prRef: "#77")
                    ],
                    activeWork: [
                        FleetPortfolioActiveWork(id: "aw1", goal: "Ship status board", nextAction: "Approve PR #77", prRef: "#77")
                    ],
                    openPrs: [
                        FleetPortfolioPR(ref: "#77", number: 77, title: "iOS board", state: "OPEN", ciStatus: "passing")
                    ]
                ),
                // 2. Waiting on CI + bogus historical stalled=4 (NO real blocked!) -> Moving Forward, blockedCount == 0
                FleetPortfolioProject(
                    id: "ci-runner",
                    name: "CIRunner",
                    repo: "spencer/ci-runner",
                    stage: "moving_forward",
                    approvedDone: false,
                    counts: FleetPortfolioCounts(running: 0, waitingCi: 1, stalled: 4, total: 5),
                    waitingCiItems: [
                        FleetPortfolioWaitingCIItem(
                            threadKey: "paseo:ci-1",
                            title: "Build pipeline PR",
                            prRef: "spencer/ci-runner#88",
                            prUrl: "https://github.com/spencer/ci-runner/pull/88",
                            ciState: "PENDING"
                        )
                    ]
                ),
                // 3. Real blocker item -> Waiting on You with blockedCount == 1
                FleetPortfolioProject(
                    id: "infra",
                    name: "Infra",
                    approvedDone: false,
                    counts: FleetPortfolioCounts(running: 0, stalled: 1, total: 1, blocked: 1),
                    blockedItems: [
                        FleetPortfolioBlockedItem(
                            threadKey: "paseo:infra-1",
                            title: "Runner host",
                            state: "infra-blocked",
                            reason: "Runner disk full",
                            recommendedAction: "Free disk space on Mac runner"
                        )
                    ]
                ),
                // 4. Approved 100% Done with no active work -> 100% Done
                FleetPortfolioProject(
                    id: "shipped-app",
                    name: "ShippedApp",
                    stage: "done",
                    approvedDone: true,
                    counts: FleetPortfolioCounts(running: 0, done: 3, total: 3)
                ),
                // 5. Claims hub stage="done" WITHOUT approvedDone=true -> MUST NOT be .done!
                FleetPortfolioProject(
                    id: "unapproved-done",
                    name: "UnapprovedDone",
                    stage: "done",
                    approvedDone: false,
                    counts: FleetPortfolioCounts(running: 0, done: 1, total: 1)
                )
            ]
        )

        let hierarchyJSON = Data(#"""
        {
          "totalProjects": 2,
          "totalThemes": 0,
          "totalSessions": 2,
          "projects": [
            {
              "id": "openagi",
              "name": "openAGI",
              "repo": "spencer/openAGI",
              "pinned": true,
              "priority": "ASAP",
              "counts": { "running": 1, "idle": 1, "sleeping": 0, "total": 2 },
              "needsYouCount": 1,
              "themes": []
            },
            {
              "id": "pinned-idle",
              "name": "PinnedIdle",
              "pinned": true,
              "priority": "HIGH",
              "counts": { "running": 0, "idle": 0, "sleeping": 0, "total": 0 },
              "needsYouCount": 0,
              "themes": []
            }
          ]
        }
        """#.utf8)
        let hierarchy = try ProtocolDecoder.json.decode(FleetHierarchyResponse.self, from: hierarchyJSON)

        let board = ProjectStatusBoardSnapshot.build(portfolio: portfolio, hierarchy: hierarchy, fleetState: nil)

        XCTAssertEqual(board.projects.count, 6)
        XCTAssertEqual(board.pinnedCount, 2)
        XCTAssertEqual(board.movingForwardCount, 1)
        XCTAssertEqual(board.idleCount, 2)
        XCTAssertEqual(board.doneCount, 1)
        XCTAssertEqual(board.waitingOnYouCount, 2)
        // Bogus stalled=4 on CIRunner is NOT counted; only real blocker on Infra counts!
        XCTAssertEqual(board.blockedCount, 1)

        let byName = Dictionary(uniqueKeysWithValues: board.projects.map { ($0.name, $0) })

        // openAGI: pinned + Waiting on You + GitHub PR URL resolved
        let openagi = try XCTUnwrap(byName["openAGI"])
        XCTAssertEqual(openagi.stage, .waitingOnYou)
        XCTAssertTrue(openagi.isPinned)
        XCTAssertEqual(openagi.openPrs.first?.url?.absoluteString, "https://github.com/spencer/openAGI/pull/77")

        // PinnedIdle: pinned with 0 sessions and 0 open questions -> Honest `.idle` ("Quiet")!
        let pinnedIdle = try XCTUnwrap(byName["PinnedIdle"])
        XCTAssertEqual(pinnedIdle.stage, .idle)
        XCTAssertTrue(pinnedIdle.isPinned)
        XCTAssertTrue(pinnedIdle.stageReason.lowercased().hasPrefix("quiet"))

        // CIRunner: Moving Forward, blockedCount == 0 despite stalled == 4, hasWaitingCI == true
        let ciRunner = try XCTUnwrap(byName["CIRunner"])
        XCTAssertEqual(ciRunner.stage, .movingForward)
        XCTAssertEqual(ciRunner.blockedCount, 0)
        XCTAssertTrue(ciRunner.hasWaitingCI)
        XCTAssertEqual(ciRunner.waitingCiItems.first?.githubURL?.absoluteString, "https://github.com/spencer/ci-runner/pull/88")

        // Infra: real blocker
        let infra = try XCTUnwrap(byName["Infra"])
        XCTAssertEqual(infra.stage, .waitingOnYou)
        XCTAssertEqual(infra.blockedCount, 1)
        XCTAssertEqual(infra.blockedItems.first?.reason, "Runner disk full")

        // ShippedApp: approvedDone == true -> .done
        let shipped = try XCTUnwrap(byName["ShippedApp"])
        XCTAssertEqual(shipped.stage, .done)
        XCTAssertTrue(shipped.approvedDone)

        // UnapprovedDone: hubStage == "done" but approvedDone == false -> .idle ("Quiet", never falsely Done or Waiting on You!)
        let unapproved = try XCTUnwrap(byName["UnapprovedDone"])
        XCTAssertEqual(unapproved.stage, .idle)

        // Filters & search
        XCTAssertEqual(board.filtered(by: .pinned, query: "").map(\.name), ["openAGI", "PinnedIdle"])
        XCTAssertEqual(board.filtered(by: .waitingOnYou, query: "").map(\.name), ["openAGI", "Infra"])
        XCTAssertEqual(board.filtered(by: .movingForward, query: "").map(\.name), ["CIRunner"])
        XCTAssertEqual(board.filtered(by: .waitingCI, query: "").map(\.name), ["CIRunner"])
        XCTAssertEqual(board.filtered(by: .idle, query: "").count, 2)
        XCTAssertEqual(board.filtered(by: .done, query: "").map(\.name), ["ShippedApp"])
        XCTAssertEqual(board.filtered(by: .all, query: "disk").map(\.name), ["Infra"])
        XCTAssertEqual(board.filtered(by: .all, query: "#77").map(\.name), ["openAGI"])
    }

    func testBlockedItemRemediationStatusAndNoPRSummaryCIFailingInflation() throws {
        let json = Data(#"""
        {
          "threadKey": "paseo:srv.a1",
          "title": "Fix iOS build",
          "reason": "HTTP 503 model overloaded",
          "state": "error",
          "remediationStatus": "auto_retrying",
          "failureKind": "model_capacity_or_503"
        }
        """#.utf8)
        let blocker = try ProtocolDecoder.json.decode(FleetPortfolioBlockedItem.self, from: json)
        XCTAssertEqual(blocker.remediationStatus, "auto_retrying")
        XCTAssertEqual(blocker.failureKind, "model_capacity_or_503")
        XCTAssertTrue(blocker.isAutoRecovering)
        XCTAssertEqual(blocker.autoRecoveryBadgeLabel, "Auto-recovering")
        XCTAssertTrue(blocker.isModelOrCapacityError)
        XCTAssertFalse(blocker.needsOwnerUnblock)

        let portfolio = FleetPortfolio(
            projects: [
                FleetPortfolioProject(
                    id: "auto-rec",
                    name: "AutoRec",
                    counts: FleetPortfolioCounts(running: 0, total: 1, blocked: 1),
                    blockedItems: [blocker]
                ),
                FleetPortfolioProject(
                    id: "routine-ci",
                    name: "RoutineCI",
                    counts: FleetPortfolioCounts(running: 1, total: 1, blocked: 0)
                )
            ]
        )
        let hierarchyJSON = Data(#"""
        {
          "totalProjects": 1,
          "totalThemes": 0,
          "totalSessions": 1,
          "projects": [
            {
              "id": "routine-ci",
              "name": "RoutineCI",
              "pinned": false,
              "counts": { "running": 1, "idle": 0, "sleeping": 0, "total": 1 },
              "needsYouCount": 0,
              "prSummary": { "open": 1, "blocked": 0, "ciFailing": 2 },
              "themes": []
            }
          ]
        }
        """#.utf8)
        let hierarchy = try ProtocolDecoder.json.decode(FleetHierarchyResponse.self, from: hierarchyJSON)
        let board = ProjectStatusBoardSnapshot.build(portfolio: portfolio, hierarchy: hierarchy, fleetState: nil)
        let byName = Dictionary(uniqueKeysWithValues: board.projects.map { ($0.name, $0) })

        // Auto-recovering blocker moves project to `.movingForward` with 0 escalated owner blockers.
        XCTAssertEqual(byName["AutoRec"]?.stage, .movingForward)
        XCTAssertEqual(byName["AutoRec"]?.blockedCount, 0)

        // Routine prSummary.ciFailing must NOT double-inflate blockedCount when Hub classified counts.blocked == 0!
        XCTAssertEqual(byName["RoutineCI"]?.stage, .movingForward)
        XCTAssertEqual(byName["RoutineCI"]?.blockedCount, 0)
    }

    func testDecodesLivingRequestThreadsRichBlockersAndQuestionsAndRoundTrips() throws {
        let requestsJSON = Data(#"""
        {
          "at": "2026-12-10T16:15:00Z",
          "totals": {
            "total": 2,
            "open": 1,
            "waitingOnYou": 1,
            "movingForward": 0,
            "done": 1,
            "auto_closed": 1,
            "turns_consolidated": 5
          },
          "requests": [
            {
              "id": "req_living",
              "messageId": "msg_5",
              "root_message_id": "msg_1",
              "summary": "Ship BB Recorder offline queue",
              "latest_summary": "Add exponential retry backoff",
              "project": "BB Recorder",
              "theme": "Offline Sync",
              "stage": "waiting_on_you",
              "status": "open",
              "turn_count": 5,
              "merged_ids": ["req_2", "req_3"],
              "turns": [
                {
                  "id": "turn_1",
                  "message_id": "msg_1",
                  "summary": "Ship BB Recorder offline queue",
                  "created_at": "2026-12-10T13:00:00Z",
                  "reply_summary": "Created queue store and unit tests."
                },
                {
                  "id": "turn_2",
                  "messageId": "msg_5",
                  "summary": "Add exponential retry backoff",
                  "createdAt": "2026-12-10T16:00:00Z",
                  "replySummary": "Added backoff + jitter."
                }
              ]
            },
            {
              "id": "req_closed",
              "summary": "Bump build 2188",
              "project": "openAGI",
              "stage": "done",
              "status": "done",
              "closed_by": "auto_verified"
            }
          ]
        }
        """#.utf8)

        let decoded = try ProtocolDecoder.json.decode(FleetOwnerRequestsSnapshot.self, from: requestsJSON)
        XCTAssertEqual(decoded.totals?.autoClosed, 1)
        XCTAssertEqual(decoded.totals?.turnsConsolidated, 5)
        let living = try XCTUnwrap(decoded.requests.first)
        XCTAssertEqual(living.theme, "Offline Sync")
        XCTAssertEqual(living.resolvedTurnCount, 5)
        XCTAssertEqual(living.latestSummary, "Add exponential retry backoff")
        XCTAssertEqual(living.rootMessageId, "msg_1")
        XCTAssertEqual(living.mergedIds, ["req_2", "req_3"])
        XCTAssertEqual(living.turns?.count, 2)
        XCTAssertFalse(living.isAutoClosed)
        XCTAssertTrue(decoded.requests[1].isAutoClosed)

        let encodedReq = try JSONEncoder().encode(decoded)
        let roundTrippedReq = try JSONDecoder().decode(FleetOwnerRequestsSnapshot.self, from: encodedReq)
        XCTAssertEqual(roundTrippedReq, decoded)

        let blockerJSON = Data(#"""
        {
          "threadKey": "paseo:bb3.b2",
          "title": "Provision TestFlight",
          "state": "infra-blocked",
          "goal": "Upload build 2188 to TestFlight",
          "blocker_detail": "App Store Connect API key expired",
          "supervisor_tried": "Retried upload twice with cached token",
          "next_retry_at": "2026-12-10T17:15:00Z",
          "retry_attempts": 2,
          "remediation_status": "needs_owner"
        }
        """#.utf8)
        let blocker = try ProtocolDecoder.json.decode(FleetPortfolioBlockedItem.self, from: blockerJSON)
        XCTAssertEqual(blocker.goal, "Upload build 2188 to TestFlight")
        XCTAssertEqual(blocker.blockerDetail, "App Store Connect API key expired")
        XCTAssertEqual(blocker.supervisorTried, "Retried upload twice with cached token")
        XCTAssertEqual(blocker.nextRetryAt, "2026-12-10T17:15:00Z")
        XCTAssertEqual(blocker.attempts, 2)
        XCTAssertTrue(blocker.needsOwnerUnblock)
        XCTAssertFalse(blocker.isAutoRecovering)

        let transient = FleetPortfolioBlockedItem(
            threadKey: "paseo:bb3.t1",
            title: "CI worker",
            state: "ci-failed",
            reason: "Flaky UI test",
            remediationStatus: nil
        )
        XCTAssertTrue(transient.isAutoRecovering)
        XCTAssertEqual(transient.autoRecoveryBadgeLabel, "Auto-recovering")

        let questionJSON = Data(#"""
        {
          "id": "q_ios_rich",
          "kind": "decision",
          "title": "Roll out new onboarding?",
          "body": "A/B test hit +18% activation across 500 signups.",
          "goal": "Improve Day-1 activation",
          "recommendation": "Ship to 100% of users",
          "options": ["Ship to 100%", "Keep at 50%"]
        }
        """#.utf8)
        let question = try ProtocolDecoder.json.decode(FleetPortfolioQuestion.self, from: questionJSON)
        XCTAssertEqual(question.body, "A/B test hit +18% activation across 500 signups.")
        XCTAssertEqual(question.goal, "Improve Day-1 activation")
        XCTAssertEqual(question.recommendation, "Ship to 100% of users")
        XCTAssertEqual(question.options, ["Ship to 100%", "Keep at 50%"])
    }

    func testOwnerRequestGroupingByProjectSortingAndConcreteStageReason() throws {
        let requests = [
            FleetOwnerRequest(id: "g1", summary: "General follow-up", project: nil, stage: "waiting_on_you", updatedAt: "2026-12-10T16:40:00Z"),
            FleetOwnerRequest(id: "b1", summary: "Brex sync", project: "Brex", stage: "moving_forward", updatedAt: "2026-12-10T16:30:00Z"),
            FleetOwnerRequest(id: "l1", summary: "Loopit pinned", project: "Loopit", stage: "moving_forward", updatedAt: "2026-12-10T14:00:00Z"),
            FleetOwnerRequest(id: "r1", summary: "BB Recorder 1", project: "BB Recorder", stage: "waiting_on_you", updatedAt: "2026-12-10T15:00:00Z"),
            FleetOwnerRequest(id: "r2", summary: "BB Recorder 2", project: "BB Recorder", stage: "waiting_on_you", updatedAt: "2026-12-10T15:10:00Z")
        ]

        let sections = OwnerRequestGrouping.group(
            requests,
            mode: .byProject,
            pinnedProjectKeys: ["loopit"]
        )
        XCTAssertEqual(sections.map(\.title), ["BB Recorder", "Loopit", "Brex", "General"])
        XCTAssertEqual(sections[0].waitingOnYouCount, 2)
        XCTAssertTrue(sections.last?.isGeneral == true)

        XCTAssertTrue(ProjectStatusBoardSnapshot.isGenericHubCountReason("2 decisions waiting on you"))
        XCTAssertTrue(ProjectStatusBoardSnapshot.isGenericHubCountReason("1 blocked session needs unblocking"))
        XCTAssertTrue(ProjectStatusBoardSnapshot.isGenericHubCountReason("1 running · 1 waiting on CI"))
        XCTAssertFalse(ProjectStatusBoardSnapshot.isGenericHubCountReason("Waiting on App Store Connect key"))

        // Concrete stageReason overrides generic Hub counts, and Hub blockedItems prevents fallback thread injection
        let portfolio = FleetPortfolio(
            projects: [
                FleetPortfolioProject(
                    id: "openagi",
                    name: "openAGI",
                    stage: "waiting_on_you",
                    stageReason: "2 decisions waiting on you",
                    counts: FleetPortfolioCounts(running: 1, needsYou: 2, total: 2),
                    openQuestions: [
                        FleetPortfolioQuestion(
                            id: "q1",
                            title: "Approve build 2188 for TestFlight?",
                            body: "All tests green.",
                            goal: "Ship iOS parity",
                            recommendation: "Ship now",
                            options: ["Ship now", "Wait"]
                        )
                    ],
                    blockedItems: [
                        FleetPortfolioBlockedItem(
                            threadKey: "paseo:bb3.auto",
                            title: "Model worker",
                            state: "error",
                            reason: "503 overloaded",
                            remediationStatus: "auto_retrying"
                        )
                    ]
                ),
                FleetPortfolioProject(
                    id: "loopit",
                    name: "Loopit",
                    stage: "waiting_on_you",
                    stageReason: "1 blocked session needs unblocking",
                    counts: FleetPortfolioCounts(total: 1, blocked: 1),
                    blockedItems: [
                        FleetPortfolioBlockedItem(
                            threadKey: "paseo:bb3.blk",
                            title: "Billing deploy",
                            state: "infra-blocked",
                            reason: "Generic",
                            remediationStatus: "needs_owner",
                            blockerDetail: "Missing STRIPE_SECRET in production"
                        )
                    ]
                )
            ]
        )

        let stateJSON = Data(#"""
        {
          "snapshot": {
            "threads": [
              {
                "key": "paseo:bb3.stale",
                "title": "Stale error thread",
                "project": "openAGI",
                "state": "error",
                "reason": "Old unhandled error"
              }
            ]
          }
        }
        """#.utf8)
        let fleetState = try ProtocolDecoder.json.decode(FleetState.self, from: stateJSON)
        let board = ProjectStatusBoardSnapshot.build(portfolio: portfolio, hierarchy: nil, fleetState: fleetState)
        let byName = Dictionary(uniqueKeysWithValues: board.projects.map { ($0.name, $0) })

        let openagi = try XCTUnwrap(byName["openAGI"])
        XCTAssertEqual(openagi.stageReason, "Approve build 2188 for TestFlight?")
        // Hub supplied blockedItems (1 auto_retrying item); fallback fleetState thread must NOT be injected on top!
        XCTAssertEqual(openagi.blockedItems.count, 1)
        XCTAssertEqual(openagi.blockedItems.first?.threadKey, "paseo:bb3.auto")
        XCTAssertEqual(openagi.decisions.first?.recommendation, "Ship now")
        XCTAssertEqual(openagi.decisions.first?.options, ["Ship now", "Wait"])

        let loopit = try XCTUnwrap(byName["Loopit"])
        XCTAssertEqual(loopit.stageReason, "Blocked: Missing STRIPE_SECRET in production")
    }
}
