import XCTest
@testable import OpenAGI

final class ChiefOfStaffBriefAndVisualsTests: XCTestCase {
    func testMarkdownParserPairsConsecutiveBeforeAfterHubImagesIntoMediaGallery() {
        let markdown = """
        ### Visual Diff
        ![Before: Hero](/api/media/med_1234567890abcdef)
        ![After: Hero](/api/media/med_fedcba0987654321)
        """

        let blocks = MarkdownParser.parse(markdown)
        XCTAssertEqual(blocks.count, 2)
        XCTAssertEqual(blocks[0], .heading(level: 3, text: "Visual Diff"))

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

    func testHubMediaAuthContextAttachesBearerTokenOnlyForActiveHubHost() {
        let hubBase = URL(string: "https://hub.example.ts.net:4141")!
        let auth = HubMediaAuthContext(baseURL: hubBase, bearerToken: "ios-hub-secret")

        let relReq = auth.authorizedRequest(for: "/api/media/med_abcdef0123456789")
        XCTAssertEqual(relReq?.url?.absoluteString, "https://hub.example.ts.net:4141/api/media/med_abcdef0123456789")
        XCTAssertEqual(relReq?.value(forHTTPHeaderField: "Authorization"), "Bearer ios-hub-secret")

        let externalReq = auth.authorizedRequest(for: "https://cdn.other-domain.com/shot.png")
        XCTAssertEqual(externalReq?.url?.absoluteString, "https://cdn.other-domain.com/shot.png")
        XCTAssertNil(externalReq?.value(forHTTPHeaderField: "Authorization"))
        XCTAssertTrue(auth.isExternalURL("https://cdn.other-domain.com/shot.png"))
        XCTAssertFalse(auth.isExternalURL("/api/media/med_abcdef0123456789"))
    }

    func testConversationMessageAndHistoryPreserveVisualMedia() throws {
        let json = """
        {
          "id": "m_vis_1",
          "role": "assistant",
          "text": "Updated the pricing card.",
          "at": "2026-12-10T17:10:00Z",
          "media": [
            {
              "id": "med_a",
              "url": "/api/media/med_aaaa",
              "label": "Before: Pricing",
              "kind": "before",
              "pairGroupId": "pricing_pair",
              "mimeType": "image/png"
            },
            {
              "id": "med_b",
              "url": "/api/media/med_bbbb",
              "label": "After: Pricing",
              "kind": "after",
              "pairGroupId": "pricing_pair",
              "mimeType": "image/png"
            }
          ]
        }
        """
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let decoded = try decoder.decode(ConversationMessage.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.media?.count, 2)
        XCTAssertEqual(decoded.media?[0].pairGroupId, "pricing_pair")

        let merged = ChatHistoryMerge.merge(local: [], server: [decoded])
        XCTAssertEqual(merged.count, 1)
        XCTAssertEqual(merged[0].media?.count, 2)

        let saved = ChatHistoryCodec.saved(merged[0])
        let restored = ChatHistoryCodec.message(saved)
        XCTAssertEqual(restored.media?.count, 2)
        XCTAssertEqual(restored.media?[1].url, "/api/media/med_bbbb")
    }

    func testBriefScheduleConfigAndPortfolioBriefPromptDecode() throws {
        let scheduleJSON = """
        {
          "ok": true,
          "enabled": true,
          "timezone": "America/New_York",
          "slots": [
            { "id": "morning", "label": "Morning", "dailyAt": "08:00", "enabled": true, "lastRunStatus": "ok" },
            { "id": "midday", "label": "Midday", "dailyAt": "12:30", "enabled": true },
            { "id": "evening", "label": "Evening", "dailyAt": "18:00", "enabled": false }
          ]
        }
        """
        let schedule = try JSONDecoder().decode(BriefScheduleConfig.self, from: Data(scheduleJSON.utf8))
        XCTAssertTrue(schedule.enabled)
        XCTAssertEqual(schedule.timezone, "America/New_York")
        XCTAssertEqual(schedule.slots.count, 3)
        XCTAssertEqual(schedule.slots[1].dailyAt, "12:30")

        let portfolioJSON = """
        {
          "at": "2026-12-10T17:15:00Z",
          "totals": { "projects": 8, "running": 3 },
          "summary": { "shippedLast24hCount": 5, "autoUnblockingCount": 2 },
          "briefPrompt": "Canonical Hub brief prompt for all 8 projects.",
          "projects": []
        }
        """
        let portfolio = try JSONDecoder().decode(FleetPortfolio.self, from: Data(portfolioJSON.utf8))
        XCTAssertEqual(portfolio.briefPrompt, "Canonical Hub brief prompt for all 8 projects.")
        XCTAssertEqual(portfolio.summary?.shippedLast24hCount, 5)
        XCTAssertEqual(portfolio.summary?.autoUnblockingCount, 2)

        let snapshot = ProjectStatusBoardSnapshot.build(portfolio: portfolio, hierarchy: nil, fleetState: nil)
        XCTAssertEqual(
            ProjectsStatusBoardView.buildSupervisorBriefPrompt(for: snapshot),
            "Canonical Hub brief prompt for all 8 projects."
        )
    }

    func testFallbackBriefPromptIncludesAllPinnedProjectsBeyondSix() {
        let projects = (1...8).map { idx in
            FleetPortfolioProject(
                id: "p_\(idx)",
                name: "PinnedApp-\(idx)",
                pinned: true,
                counts: FleetPortfolioCounts(running: 1)
            )
        }
        let portfolio = FleetPortfolio(
            totals: FleetPortfolioTotals(projects: 8, running: 8, pinned: 8),
            projects: projects,
            briefPrompt: nil
        )
        let snapshot = ProjectStatusBoardSnapshot.build(portfolio: portfolio, hierarchy: nil, fleetState: nil)
        let prompt = ProjectsStatusBoardView.buildSupervisorBriefPrompt(for: snapshot)
        for idx in 1...8 {
            XCTAssertTrue(prompt.contains("PinnedApp-\(idx)"), "Expected PinnedApp-\(idx) in fallback prompt")
        }
    }
}
