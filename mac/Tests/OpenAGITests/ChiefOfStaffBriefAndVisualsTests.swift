import XCTest
@testable import OpenAGI

final class ChiefOfStaffBriefAndVisualsTests: XCTestCase {
  func testMarkdownParserPairsConsecutiveBeforeAfterHubImagesIntoMediaGallery() {
    let markdown = """
    ### Visual Check
    ![Before: Hero](/api/media/med_1234567890abcdef)
    ![After: Hero](/api/media/med_fedcba0987654321)
    """

    let blocks = WorkspaceMarkdownParser.parse(markdown)
    XCTAssertEqual(blocks.count, 2)
    XCTAssertEqual(blocks[0], .heading(level: 3, text: "Visual Check"))

    guard case let .mediaGallery(items) = blocks[1] else {
      return XCTFail("Expected .mediaGallery block, got \(blocks[1])")
    }
    XCTAssertEqual(items.count, 2)
    XCTAssertEqual(items[0].kind, "before")
    XCTAssertEqual(items[0].url, "/api/media/med_1234567890abcdef")
    XCTAssertEqual(items[0].label, "Before: Hero")
    XCTAssertEqual(items[1].kind, "after")
    XCTAssertEqual(items[1].url, "/api/media/med_fedcba0987654321")
    XCTAssertEqual(items[1].label, "After: Hero")
    XCTAssertNotNil(items[0].pairGroupId)
    XCTAssertEqual(items[0].pairGroupId, items[1].pairGroupId)
  }

  func testMarkdownParserSingleImageAndExtractURLs() {
    let markdown = "Summary line\n\n![After: Dashboard](https://cdn.example.com/after.png)\n"
    let blocks = WorkspaceMarkdownParser.parse(markdown)
    XCTAssertEqual(blocks.count, 2)
    guard case let .image(item) = blocks[1] else {
      return XCTFail("Expected .image block")
    }
    XCTAssertEqual(item.kind, "after")
    XCTAssertEqual(item.url, "https://cdn.example.com/after.png")
    XCTAssertEqual(WorkspaceMarkdownParser.extractImageURLs(from: markdown), Set(["https://cdn.example.com/after.png"]))
  }

  func testHubMediaAuthContextAttachesBearerTokenOnlyForHubHost() {
    let hubBase = URL(string: "https://hub.spencer.ts.net:4141")!
    let auth = HubMediaAuthContext(baseURL: hubBase, bearerToken: "secret-hub-token")

    let relReq = auth.authorizedRequest(for: "/api/media/med_1234567890abcdef")
    XCTAssertEqual(relReq?.url?.absoluteString, "https://hub.spencer.ts.net:4141/api/media/med_1234567890abcdef")
    XCTAssertEqual(relReq?.value(forHTTPHeaderField: "Authorization"), "Bearer secret-hub-token")

    let sameHostReq = auth.authorizedRequest(for: "https://hub.spencer.ts.net:4141/api/media/med_aaaa")
    XCTAssertEqual(sameHostReq?.value(forHTTPHeaderField: "Authorization"), "Bearer secret-hub-token")

    let externalReq = auth.authorizedRequest(for: "https://images.example.com/screenshot.png")
    XCTAssertEqual(externalReq?.url?.absoluteString, "https://images.example.com/screenshot.png")
    XCTAssertNil(externalReq?.value(forHTTPHeaderField: "Authorization"))
    XCTAssertTrue(auth.isExternalURL("https://images.example.com/screenshot.png"))
    XCTAssertFalse(auth.isExternalURL("/api/media/med_1234567890abcdef"))
  }

  func testBriefScheduleConfigDecodesSlotsAndMetadata() throws {
    let json = """
    {
      "ok": true,
      "enabled": true,
      "timezone": "America/Los_Angeles",
      "slots": [
        {
          "id": "morning",
          "label": "Morning",
          "dailyAt": "08:30",
          "enabled": true,
          "lastRunAt": "2026-12-10T16:30:00.000Z",
          "lastRunStatus": "ok",
          "nextRunAt": "2026-12-11T16:30:00.000Z"
        },
        {
          "id": "midday",
          "label": "Midday",
          "dailyAt": "13:00",
          "enabled": true,
          "lastRunAt": null,
          "lastRunStatus": null,
          "nextRunAt": "2026-12-10T21:00:00.000Z"
        },
        {
          "id": "evening",
          "label": "Evening",
          "dailyAt": "18:30",
          "enabled": false,
          "lastRunAt": null,
          "lastRunStatus": null,
          "nextRunAt": null
        }
      ]
    }
    """

    let config = try JSONDecoder().decode(BriefScheduleConfig.self, from: Data(json.utf8))
    XCTAssertEqual(config.ok, true)
    XCTAssertTrue(config.enabled)
    XCTAssertEqual(config.timezone, "America/Los_Angeles")
    XCTAssertEqual(config.slots.count, 3)
    XCTAssertEqual(config.slots[0].id, "morning")
    XCTAssertEqual(config.slots[0].dailyAt, "08:30")
    XCTAssertEqual(config.slots[0].lastRunStatus, "ok")
    XCTAssertEqual(config.slots[2].id, "evening")
    XCTAssertFalse(config.slots[2].enabled)
  }

  func testSyncedSupervisorMessageDecodesVisualMedia() throws {
    let json = """
    {
      "id": "msg_vis_1",
      "role": "assistant",
      "text": "Here is the updated landing page.",
      "at": "2026-12-10T17:00:00Z",
      "media": [
        {
          "id": "med_1",
          "url": "/api/media/med_1111",
          "label": "Before: Landing",
          "kind": "before",
          "pairGroupId": "hero_1",
          "mimeType": "image/png"
        },
        {
          "id": "med_2",
          "url": "/api/media/med_2222",
          "label": "After: Landing",
          "kind": "after",
          "pairGroupId": "hero_1",
          "mimeType": "image/png"
        }
      ]
    }
    """

    let msg = try JSONDecoder().decode(SyncedSupervisorMessage.self, from: Data(json.utf8))
    XCTAssertEqual(msg.media?.count, 2)
    XCTAssertEqual(msg.media?[0].pairGroupId, "hero_1")
    XCTAssertEqual(msg.media?[1].kind, "after")
    XCTAssertEqual(msg.media?[1].mimeType, "image/png")
  }

  @MainActor
  func testPortfolioBriefPromptIncludesAllPinnedProjectsBeyondSixAndPrefersHubPrompt() throws {
    let pinnedProjects = (1...9).map { idx in
      FleetPortfolioProject(
        id: "proj-\(idx)",
        name: "PinnedProject-\(idx)",
        counts: FleetPortfolioCounts(running: 1),
        pinned: true
      )
    }

    let fallbackPortfolio = FleetPortfolioSnapshot(
      totals: FleetPortfolioTotals(projects: 9, running: 9, pinned: 9),
      projects: pinnedProjects,
      briefPrompt: nil,
      summary: FleetPortfolioSummary(shippedLast24hCount: 4, autoUnblockingCount: 2)
    )
    let fallbackBoard = ProjectsBoardBuilder.build(
      portfolio: fallbackPortfolio,
      hierarchyProjects: [],
      threads: [],
      questions: []
    )
    let fallbackPrompt = ProjectsStatusBoardView.buildSupervisorBriefPrompt(for: fallbackBoard)
    for idx in 1...9 {
      XCTAssertTrue(
        fallbackPrompt.contains("PinnedProject-\(idx)"),
        "Expected prompt to include PinnedProject-\(idx) without a 6-project cap"
      )
    }
    XCTAssertTrue(fallbackPrompt.contains("Chief-of-Staff"))
    XCTAssertTrue(fallbackPrompt.contains("4 shipped in last 24h"))

    let hubPromptJSON = """
    {
      "at": "2026-12-10T17:00:00Z",
      "totals": { "projects": 1, "running": 1 },
      "summary": { "shippedLast24hCount": 3, "autoUnblockingCount": 1 },
      "briefPrompt": "Hub canonical Chief-of-Staff brief prompt covering all 9 pinned projects.",
      "projects": []
    }
    """
    let decodedPortfolio = try JSONDecoder().decode(FleetPortfolioSnapshot.self, from: Data(hubPromptJSON.utf8))
    XCTAssertEqual(decodedPortfolio.briefPrompt, "Hub canonical Chief-of-Staff brief prompt covering all 9 pinned projects.")
    XCTAssertEqual(decodedPortfolio.summary?.shippedLast24hCount, 3)
    XCTAssertEqual(decodedPortfolio.summary?.autoUnblockingCount, 1)

    let hubBoard = ProjectsBoardBuilder.build(
      portfolio: decodedPortfolio,
      hierarchyProjects: [],
      threads: [],
      questions: []
    )
    XCTAssertEqual(
      ProjectsStatusBoardView.buildSupervisorBriefPrompt(for: hubBoard),
      "Hub canonical Chief-of-Staff brief prompt covering all 9 pinned projects."
    )
    XCTAssertLessThan(fallbackPrompt.count, 420)
  }

  @MainActor
  func testFleetPreferencesDecodesAutoApproveCategoriesAndCollapsesLegacyBriefUserBubble() throws {
    let json = """
    {
      "autoApprove": true,
      "autoApproveCategories": {
        "session_messaging": "auto",
        "session_launch": "auto",
        "active_work": "default",
        "card_triage": "auto"
      }
    }
    """
    let prefs = try JSONDecoder().decode(FleetPreferences.self, from: Data(json.utf8))
    XCTAssertEqual(prefs.autoApproveCategories["session_messaging"], "auto")
    XCTAssertEqual(prefs.autoApproveCategories["active_work"], "default")

    let stateJSON = """
    {
      "mode": "auto",
      "enabled": true,
      "running": true,
      "preferences": \(json)
    }
    """
    let state = try JSONDecoder().decode(FleetState.self, from: Data(stateJSON.utf8))
    XCTAssertEqual(state.status.autoApproveCategories["card_triage"], "auto")

    let legacyBrief = "Live Chief-of-Staff Portfolio Brief — " + String(repeating: "rubric details ", count: 60)
    XCTAssertTrue(SupervisorWorkspaceView.isLegacyBriefRubricPrompt(legacyBrief))
    XCTAssertEqual(
      SupervisorWorkspaceView.collapsedUserPreview(legacyBrief),
      "Portfolio brief (click Show more for full prompt)"
    )
    XCTAssertFalse(SupervisorWorkspaceView.isLegacyBriefRubricPrompt("Portfolio brief — what needs my call?"))
  }
}
