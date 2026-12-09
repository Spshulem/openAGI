import XCTest
@testable import OpenAGI

final class FleetPortfolioBoardTests: XCTestCase {
  func testDecodesCurrentAndEnrichedPortfolioPayload() throws {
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
        "stalled": 1,
        "activeWorkItems": 2,
        "activeWorkUnowned": 0,
        "pinned": 1,
        "openPrs": 2
      },
      "projects": [
        {
          "id": "openagi",
          "name": "openAGI",
          "pinned": true,
          "priority": "ASAP",
          "repo": "Spshulem/openAGI",
          "status": "needs_you",
          "headline": "Mac Projects Status Board ready for review",
          "latestActivityAt": "2026-12-09T22:49:00.000Z",
          "counts": {
            "running": 1,
            "waitingCi": 1,
            "needsYou": 1,
            "orphanedNeedsHuman": 0,
            "stalled": 0,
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
              "ciState": "SUCCESS"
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
            "stalled": 1,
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
    XCTAssertEqual(snapshot.totals.openPrs, 2)
    XCTAssertEqual(snapshot.projects.count, 2)

    let openAGI = snapshot.projects[0]
    XCTAssertEqual(openAGI.id, "openagi")
    XCTAssertEqual(openAGI.pinned, true)
    XCTAssertEqual(openAGI.priority, "ASAP")
    XCTAssertEqual(openAGI.repo, "Spshulem/openAGI")
    XCTAssertEqual(openAGI.status, "needs_you")
    XCTAssertEqual(openAGI.headline, "Mac Projects Status Board ready for review")
    XCTAssertEqual(openAGI.openPrs?.count, 1)
    XCTAssertEqual(openAGI.openPrs?.first?.shortRef, "openAGI#610")
    XCTAssertEqual(openAGI.openPrs?.first?.githubURL?.absoluteString, "https://github.com/Spshulem/openAGI/pull/610")

    // Older-shape project without enriched optional fields decodes cleanly.
    let recorder = snapshot.projects[1]
    XCTAssertNil(recorder.pinned)
    XCTAssertNil(recorder.priority)
    XCTAssertNil(recorder.openPrs)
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

  func testBoardBuilderMergesPinnedZeroThreadProjectsAtTopAndSupportsFallback() {
    let hierarchy = [
      FleetHierarchyProject(id: "paid-ads", name: "Paid Ads", pinned: true, priority: "HIGH", goal: "Q4 creative refresh"),
      FleetHierarchyProject(id: "openagi", name: "openAGI", repo: "Spshulem/openAGI", pinned: true, priority: "ASAP")
    ]
    let portfolio = FleetPortfolioSnapshot(
      at: "2026-12-09T22:50:00Z",
      totals: FleetPortfolioTotals(projects: 2, threads: 2, running: 1, waitingCi: 0, needsYou: 1, stalled: 0),
      projects: [
        FleetPortfolioProject(
          id: "openagi",
          name: "openAGI",
          counts: FleetPortfolioCounts(running: 1, needsYou: 1, total: 1),
          openQuestions: [FleetPortfolioQuestion(id: "q1", title: "Ship build?")],
          threads: [FleetPortfolioThread(key: "paseo:s1.a1", title: "Mac Board", state: "running", prRef: "Spshulem/openAGI#77")]
        ),
        FleetPortfolioProject(
          id: "side-project",
          name: "Side Project",
          counts: FleetPortfolioCounts(stalled: 1, total: 1),
          threads: [FleetPortfolioThread(key: "paseo:s1.a2", title: "Blocked task", state: "infra-blocked")]
        )
      ]
    )

    let merged = ProjectsBoardBuilder.build(
      portfolio: portfolio,
      hierarchyProjects: hierarchy,
      threads: [],
      questions: []
    )

    // Pinned projects appear first (ASAP openAGI, then HIGH Paid Ads with 0 live threads), followed by unpinned Side Project.
    XCTAssertEqual(merged.items.map(\.name), ["openAGI", "Paid Ads", "Side Project"])
    XCTAssertEqual(merged.items[0].status, .needsYou)
    XCTAssertEqual(merged.items[0].openPRs.first?.shortRef, "openAGI#77")
    XCTAssertEqual(merged.items[1].isPinned, true)
    XCTAssertEqual(merged.items[1].status, .quiet)
    XCTAssertEqual(merged.items[1].headline, "Q4 creative refresh")
    XCTAssertEqual(merged.items[2].status, .blocked)
    XCTAssertEqual(merged.summary.pinnedProjects, 2)
    XCTAssertEqual(merged.summary.needsYouProjects, 1)

    // Filter & search checks
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .pinned) }.map(\.name), ["openAGI", "Paid Ads"])
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .needsYou) }.map(\.name), ["openAGI"])
    XCTAssertEqual(merged.items.filter { $0.matches(filter: .blocked) }.map(\.name), ["Side Project"])
    XCTAssertEqual(merged.items.filter { $0.matches(searchQuery: "#77") }.map(\.name), ["openAGI"])
    XCTAssertEqual(merged.items.filter { $0.matches(searchQuery: "creative") }.map(\.name), ["Paid Ads"])

    // Fallback when portfolio == nil (older Hub) still surfaces pinned hierarchy projects.
    let fallback = ProjectsBoardBuilder.build(
      portfolio: nil,
      hierarchyProjects: hierarchy,
      threads: [],
      questions: []
    )
    XCTAssertFalse(fallback.summary.isUsingPortfolioAPI)
    XCTAssertEqual(fallback.items.map(\.name), ["openAGI", "Paid Ads"])
  }

  @MainActor
  func testFleetConsumerFetchPortfolioPopulatesSnapshotAndDegradesOn404() async {
    let payload = Data(#"{"totals":{"projects":1,"running":1},"projects":[{"id":"openagi","name":"openAGI","counts":{"running":1,"total":1}}]}"#.utf8)
    let okConsumer = FleetConsumer(fetchDetail: { req in
      XCTAssertTrue(req.url?.absoluteString.contains("/fleet/api/portfolio") == true)
      let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
      return (payload, resp)
    })

    await okConsumer.fetchPortfolio()
    XCTAssertEqual(okConsumer.portfolio?.projects.map(\.name), ["openAGI"])
    XCTAssertNil(okConsumer.portfolioError)

    let olderHubConsumer = FleetConsumer(fetchDetail: { req in
      let resp = HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!
      return (Data(), resp)
    })
    await olderHubConsumer.fetchPortfolio()
    XCTAssertNil(olderHubConsumer.portfolio)
    XCTAssertNil(olderHubConsumer.portfolioError)
  }
}
