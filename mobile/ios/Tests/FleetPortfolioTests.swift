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

    func testPortfolioDecodesFullEnrichedAndResilientPayloads() throws {
        let enrichedJSON = Data(#"""
        {
          "at": "2026-12-09T22:00:00Z",
          "snapshotAt": "2026-12-09T21:59:50Z",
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
            "blocked": 0,
            "working": 1
          },
          "projects": [
            {
              "id": "openagi",
              "name": "openAGI",
              "pinned": true,
              "priority": "ASAP",
              "repo": "spencer/openAGI",
              "status": "needs_you",
              "headline": "Approve iOS release PR",
              "counts": {
                "running": 2,
                "waitingCi": 1,
                "needsYou": 1,
                "orphanedNeedsHuman": 0,
                "stalled": 0,
                "done": 1,
                "total": 4,
                "activeWork": 1,
                "openPrs": 2
              },
              "latestActivityAt": "2026-12-09T21:58:00Z",
              "openQuestions": [
                {
                  "id": "q_approve_1",
                  "kind": "approval",
                  "title": "Ship build 2185?",
                  "threadKey": "codex:ios-board",
                  "prRef": "spencer/openAGI#420"
                }
              ],
              "activeWork": [
                {
                  "id": "aw_1",
                  "goal": "Ship Projects Status Board",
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
                  "lastActivityAt": "2026-12-09T21:58:00Z"
                }
              ],
              "openPrs": [
                {
                  "ref": "spencer/openAGI#420",
                  "number": 420,
                  "title": "Add Projects Status Board",
                  "url": "https://github.com/spencer/openAGI/pull/420",
                  "state": "OPEN",
                  "ciStatus": "passing"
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
        XCTAssertEqual(decoded.projects.count, 2)

        let first = try XCTUnwrap(decoded.projects.first)
        XCTAssertEqual(first.name, "openAGI")
        XCTAssertEqual(first.pinned, true)
        XCTAssertEqual(first.priority, "ASAP")
        XCTAssertEqual(first.repo, "spencer/openAGI")
        XCTAssertEqual(first.status, "needs_you")
        XCTAssertEqual(first.headline, "Approve iOS release PR")
        XCTAssertEqual(first.openPrs?.count, 2)
        XCTAssertEqual(first.openPrs?.first?.number, 420)
        XCTAssertEqual(first.openPrs?.last?.ref, "spencer/openAGI#421")

        // Round-trip Codable for WorkspaceCache persistence
        let encoded = try JSONEncoder().encode(decoded)
        let roundTripped = try JSONDecoder().decode(FleetPortfolio.self, from: encoded)
        XCTAssertEqual(roundTripped, decoded)

        // Minimal / empty payload decodes leniently without failing
        let empty = try ProtocolDecoder.json.decode(FleetPortfolio.self, from: Data("{}".utf8))
        XCTAssertTrue(empty.projects.isEmpty)
        XCTAssertEqual(empty.totals.projects, 0)
    }

    func testDaemonClientFleetPortfolioBuildsQueryAndDecodes() async throws {
        let client = makeClient()
        let payload = Data(#"""
        {
          "at": "2026-12-09T22:00:00Z",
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
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, payload)
        }

        let portfolio = try await client.fleetPortfolio(project: "Paseo", limit: 200)
        let req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.url?.path, "/fleet/api/portfolio")
        XCTAssertEqual(req.httpMethod, "GET")
        let query = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(query.first(where: { $0.name == "limit" })?.value, "100")
        XCTAssertEqual(query.first(where: { $0.name == "project" })?.value, "Paseo")
        XCTAssertEqual(portfolio.projects.first?.name, "Paseo")
        XCTAssertEqual(portfolio.projects.first?.pinned, true)
    }

    @MainActor
    func testAppModelRefreshPortfolioPersistsAndHydratesFromCache() async throws {
        let payload = Data(#"""
        {
          "at": "2026-12-09T22:00:00Z",
          "totals": { "projects": 1, "running": 2 },
          "projects": [
            {
              "id": "openagi",
              "name": "openAGI",
              "pinned": true,
              "priority": "HIGH",
              "headline": "2 agents working",
              "counts": { "running": 2, "total": 2 }
            }
          ]
        }
        """#.utf8)
        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, payload)
        }

        let app = AppModel(
            credentials: credentials,
            client: makeClient(),
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )
        await app.refreshPortfolio(force: true)
        XCTAssertEqual(app.latestFleetPortfolio?.projects.first?.name, "openAGI")

        let relaunched = AppModel(
            credentials: credentials,
            client: makeClient(),
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )
        XCTAssertEqual(relaunched.latestFleetPortfolio?.projects.first?.name, "openAGI")
        XCTAssertEqual(relaunched.latestFleetPortfolio?.projects.first?.priority, "HIGH")
    }

    func testBoardSnapshotMergesPinnedZeroSessionProjectsAndResolvesPRLinks() throws {
        let portfolio = FleetPortfolio(
            totals: FleetPortfolioTotals(projects: 2, threads: 3, running: 1, needsYou: 1),
            projects: [
                FleetPortfolioProject(
                    id: "openagi",
                    name: "openagi",
                    repo: "spencer/openAGI",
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
                FleetPortfolioProject(
                    id: "infra",
                    name: "Infra",
                    status: "blocked",
                    headline: "Runner disk full",
                    counts: FleetPortfolioCounts(running: 0, stalled: 1, total: 1)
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
              "id": "pinned-quiet",
              "name": "PinnedQuiet",
              "pinned": true,
              "priority": "HIGH",
              "monitoringHeadline": "All green",
              "counts": { "running": 0, "idle": 0, "sleeping": 0, "total": 0 },
              "needsYouCount": 0,
              "themes": []
            }
          ]
        }
        """#.utf8)
        let hierarchy = try ProtocolDecoder.json.decode(FleetHierarchyResponse.self, from: hierarchyJSON)

        let board = ProjectStatusBoardSnapshot.build(portfolio: portfolio, hierarchy: hierarchy, fleetState: nil)

        // All 3 projects appear (including PinnedQuiet with 0 sessions), deduplicated by key
        XCTAssertEqual(board.projects.count, 3)
        XCTAssertEqual(board.pinnedCount, 2)
        XCTAssertEqual(board.needsYouCount, 1)
        XCTAssertEqual(board.workingCount, 1)
        XCTAssertEqual(board.blockedCount, 1)

        // Order: pinned + needsYou (openAGI), then pinned quiet (PinnedQuiet), then blocked non-pinned (Infra)
        XCTAssertEqual(board.projects.map(\.name), ["openAGI", "PinnedQuiet", "Infra"])
        XCTAssertEqual(board.projects[0].status, .needsYou)
        XCTAssertEqual(board.projects[0].openPrs.first?.url?.absoluteString, "https://github.com/spencer/openAGI/pull/77")
        XCTAssertEqual(board.projects[1].status, .quiet)
        XCTAssertEqual(board.projects[1].isPinned, true)
        XCTAssertEqual(board.projects[2].status, .blocked)

        // Filters & search
        XCTAssertEqual(board.filtered(by: .pinned, query: "").map(\.name), ["openAGI", "PinnedQuiet"])
        XCTAssertEqual(board.filtered(by: .needsYou, query: "").map(\.name), ["openAGI"])
        XCTAssertEqual(board.filtered(by: .blocked, query: "").map(\.name), ["Infra"])
        XCTAssertEqual(board.filtered(by: .all, query: "disk").map(\.name), ["Infra"])
        XCTAssertEqual(board.filtered(by: .all, query: "#77").map(\.name), ["openAGI"])
    }
}
