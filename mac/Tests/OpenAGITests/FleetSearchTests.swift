import Foundation
import XCTest
@testable import OpenAGI

/// Command-K's pure parts: the hub's hits, query handling, ranking and the
/// keyboard state machine. Synthetic data only.
final class FleetSearchTests: XCTestCase {
  // MARK: - Query

  func testNormalizeFoldsCaseAccentsAndSpaces() {
    XCTAssertEqual(FleetSearchQuery.normalize("  Café   Harbor\tDeploy "), "cafe harbor deploy")
    XCTAssertEqual(FleetSearchQuery.terms("harbor deploy harbor"), ["harbor", "deploy"])
    XCTAssertEqual(FleetSearchQuery.terms(""), [])
  }

  func testServerQueryNeedsTwoCharactersAndCapsLength() {
    XCTAssertNil(FleetSearchQuery.serverQuery(" a "))
    XCTAssertEqual(FleetSearchQuery.serverQuery("  csv   export "), "csv export")
    XCTAssertEqual(FleetSearchQuery.serverQuery(String(repeating: "x", count: 400))?.count, 300)
  }

  func testSearchPathEncodesReservedCharacters() {
    XCTAssertEqual(FleetSearchQuery.searchPath(query: "c++ & a=b #9?", limit: 25),
                   "/fleet/api/search?q=c%2B%2B%20%26%20a%3Db%20%239%3F&limit=25")
    XCTAssertTrue(FleetSearchQuery.searchPath(query: "x", limit: 500).hasSuffix("&limit=50"))
  }

  func testScoreRequiresEveryTermAndPrefersTitleWordStarts() {
    XCTAssertNil(FleetSearchQuery.score(title: "Harbor deploy", other: [], terms: ["harbor", "missing"]))
    let prefix = FleetSearchQuery.score(title: "Harbor deploy", other: [], terms: ["harbor"]) ?? 0
    let word = FleetSearchQuery.score(title: "Fix harbor deploy", other: [], terms: ["harbor"]) ?? 0
    let inner = FleetSearchQuery.score(title: "Subharbor", other: [], terms: ["harbor"]) ?? 0
    let elsewhere = FleetSearchQuery.score(title: "Deploy", other: ["#harbor"], terms: ["harbor"]) ?? 0
    XCTAssertGreaterThan(prefix, word)
    XCTAssertGreaterThan(word, inner)
    XCTAssertGreaterThan(inner, elsewhere)
    XCTAssertGreaterThan(elsewhere, 0)
  }

  // MARK: - Hub response

  func testSearchResponseDecodesHitsLossily() throws {
    let json = """
    {"results":[
      {"key":"paseo:srv-a.agent-1","kind":"paseo","title":"Lantern copy","workspace":"lantern-web","host":"studio-mini","live":true,"state":"running","snippet":"tightened copy"},
      {"title":"no key, skipped"},
      {"key":"codex:sleepy-01","live":"not a bool","state":"idle"}
    ],"partial":true}
    """
    let decoded = try JSONDecoder().decode(FleetSearchResponse.self, from: Data(json.utf8))
    XCTAssertTrue(decoded.partial)
    XCTAssertEqual(decoded.results.map(\.key), ["paseo:srv-a.agent-1", "codex:sleepy-01"])
    XCTAssertEqual(decoded.results[0].host, "studio-mini")
    XCTAssertTrue(decoded.results[0].live)
    XCTAssertFalse(decoded.results[1].live)
  }

  func testActivityClassification() {
    XCTAssertEqual(FleetSearchActivity.classify(state: "running", live: true, inScan: true), .running)
    XCTAssertEqual(FleetSearchActivity.classify(state: "idle", live: true, inScan: false), .idle)
    XCTAssertEqual(FleetSearchActivity.classify(state: "needs-human", live: true, inScan: true), .needsYou)
    XCTAssertEqual(FleetSearchActivity.classify(state: "ready-needs-human", live: true, inScan: true), .needsYou)
    XCTAssertEqual(FleetSearchActivity.classify(state: "waiting", live: true, inScan: true), .needsYou)
    XCTAssertEqual(FleetSearchActivity.classify(state: "needs-human", live: false, inScan: true), .needsYou)
    XCTAssertEqual(FleetSearchActivity.classify(state: "archived", live: true, inScan: false), .archived)
    XCTAssertEqual(FleetSearchActivity.classify(state: "archived", live: false, inScan: false), .archived)
    XCTAssertEqual(FleetSearchActivity.classify(state: "idle", live: false, inScan: true), .idle)
    XCTAssertEqual(FleetSearchActivity.classify(state: "idle", live: false, inScan: false), .sleeping)
    XCTAssertEqual(FleetSearchActivity.classify(state: "sleeping", live: true, inScan: true), .sleeping)
    XCTAssertEqual(FleetSearchActivity.classify(state: "sleeping", live: false, inScan: true), .sleeping)
  }

  // MARK: - Ranking

  private let projects = [
    FleetSearchProjectCandidate(name: "harbor", waiting: 2, running: 1, total: 6),
    FleetSearchProjectCandidate(name: "ledger", waiting: 0, running: 0, total: 3)
  ]

  private let localThreads = [
    FleetSearchThreadCandidate(key: "codex:harbor-live", title: "Harbor staging cluster move", project: "harbor",
                               host: "studio-mini", state: "running", lastActivityAt: "2026-12-01T10:00:00Z", inScan: true),
    FleetSearchThreadCandidate(key: "paseo:srv-b.agent-9", title: "Ledger invoice footer", project: "ledger",
                               host: "build-box", state: "sleeping", lastActivityAt: "2026-11-20T10:00:00Z", inScan: false)
  ]

  func testMixedResultsListProjectsThenLiveAndSleepingThreads() {
    let hits = [
      FleetSearchHit(key: "codex:harbor-live", kind: "codex", title: "Harbor staging cluster move", live: true,
                     state: "running", snippet: "Moved the harbor staging cluster to us-east-2."),
      FleetSearchHit(key: "claude:harbor-old", kind: "claude", title: "Harbor DNS cutover notes", workspace: "harbor-infra",
                     host: "old-laptop", live: false, state: "idle", snippet: "Paused before the harbor DNS cutover.")
    ]
    let results = FleetSearchRanking.results(query: "harbor", projects: projects, threads: localThreads, hits: hits)
    XCTAssertEqual(results.map(\.destination), [
      .project("harbor"),
      .thread(key: "codex:harbor-live"),
      .thread(key: "claude:harbor-old")
    ])
    XCTAssertEqual(results.map(\.section), [.projects, .threads, .threads])
    XCTAssertEqual(results[0].context, "2 waiting on you · 1 running · 6 sessions")
    // The live thread keeps the sidebar's project and host, and gains the
    // hub's matching line.
    XCTAssertEqual(results[1].activity, .running)
    XCTAssertEqual(results[1].context, "#harbor · studio-mini · Codex")
    XCTAssertEqual(results[1].snippet, "Moved the harbor staging cluster to us-east-2.")
    // A chat only the hub knows (not in the workspace's view) is asleep.
    XCTAssertEqual(results[2].activity, .sleeping)
    XCTAssertEqual(results[2].context, "#harbor-infra · old-laptop · Claude Code")
  }

  func testLocalSleepingThreadMatchesByProjectAndHost() {
    let results = FleetSearchRanking.results(query: "build-box", projects: projects, threads: localThreads, hits: [])
    XCTAssertEqual(results.map(\.destination), [.thread(key: "paseo:srv-b.agent-9")])
    XCTAssertEqual(results[0].activity, .sleeping)
    XCTAssertEqual(results[0].context, "#ledger · build-box · Paseo")
  }

  func testContentOnlyHitUsesTheHubOrderAndTheProjectMapping() {
    let hits = [
      FleetSearchHit(key: "codex:a", title: "First", repo: "acme/alpha", snippet: "csv export broke"),
      FleetSearchHit(key: "codex:b", title: "Second", snippet: "csv export again")
    ]
    let results = FleetSearchRanking.results(query: "csv export", projects: projects, threads: localThreads, hits: hits,
                                             projectOf: { $0.repo.map { String($0.split(separator: "/").last ?? "") } })
    XCTAssertEqual(results.compactMap(\.threadKey), ["codex:a", "codex:b"])
    XCTAssertEqual(results[0].context, "#alpha · Codex")
    XCTAssertEqual(results[1].context, "Codex")
  }

  func testSnippetIsOneLineAndNeverRepeatsTheTitle() {
    XCTAssertEqual(FleetSearchRanking.cleanSnippet("\n  first   line \nsecond", title: "T"), "first line")
    XCTAssertNil(FleetSearchRanking.cleanSnippet("Same Title", title: "same title"))
    XCTAssertEqual(FleetSearchRanking.cleanSnippet(String(repeating: "y", count: 300), title: "T")?.count, 160)
  }

  func testEmptyQueryListsBusyProjectsThenRecentListedThreads() {
    let results = FleetSearchRanking.results(query: "   ", projects: projects, threads: localThreads, hits: [])
    XCTAssertEqual(results.map(\.destination), [.project("harbor"), .project("ledger"), .thread(key: "codex:harbor-live")])
    XCTAssertEqual(results.last?.lastActivityAt, "2026-12-01T10:00:00Z")
  }

  func testRecencySortingWithinMatchingRelevanceTierAndIdleActiveFirst() {
    let threads = [
      FleetSearchThreadCandidate(key: "codex:old-idle", title: "Harbor worker cleanup", project: "harbor",
                                 state: "idle", lastActivityAt: "2026-12-01T08:00:00Z", inScan: true),
      FleetSearchThreadCandidate(key: "codex:newest-idle", title: "Harbor worker metrics", project: "harbor",
                                 state: "idle", lastActivityAt: "2026-12-08T08:00:00Z", inScan: true),
      FleetSearchThreadCandidate(key: "codex:active-older", title: "Harbor worker alerts", project: "harbor",
                                 state: "running", lastActivityAt: "2026-12-05T08:00:00Z", inScan: true),
      FleetSearchThreadCandidate(key: "codex:waiting-newest", title: "Harbor worker deploy", project: "harbor",
                                 state: "needs-human", lastActivityAt: "2026-12-07T08:00:00Z", inScan: true)
    ]

    // Query matching all 4 at the exact same relevance tier (title prefix "Harbor") sorts by recency descending.
    let queried = FleetSearchRanking.results(query: "harbor", projects: [], threads: threads, hits: [])
    XCTAssertEqual(queried.compactMap(\.threadKey), [
      "codex:newest-idle",
      "codex:waiting-newest",
      "codex:active-older",
      "codex:old-idle"
    ])
    XCTAssertEqual(queried.first?.lastActivityAt, "2026-12-08T08:00:00Z")

    // Empty/idle query puts active/waiting threads first (sorted by recency), then idle threads by recency.
    let idle = FleetSearchRanking.results(query: "", projects: [], threads: threads, hits: [])
    XCTAssertEqual(idle.compactMap(\.threadKey), [
      "codex:waiting-newest",
      "codex:active-older",
      "codex:newest-idle",
      "codex:old-idle"
    ])

    // Higher relevance tier (exact/prefix title match) still beats a newer content-only match.
    let hits = [
      FleetSearchHit(key: "codex:content-newer", title: "Unrelated title",
                     lastActivityAt: "2026-12-08T12:00:00Z", snippet: "mentions harbor deployment"),
      FleetSearchHit(key: "codex:title-older", title: "Harbor release",
                     lastActivityAt: "2026-11-01T12:00:00Z", snippet: "notes")
    ]
    let tiered = FleetSearchRanking.results(query: "harbor", projects: [], threads: [], hits: hits)
    XCTAssertEqual(tiered.compactMap(\.threadKey), ["codex:title-older", "codex:content-newer"])

    // Compact relative time formatting ("now", "2m", "1h", "3d").
    let now = FleetSearchRanking.parseDate("2026-12-08T10:00:00Z")!
    XCTAssertEqual(FleetSearchRanking.compactRelativeTime("2026-12-08T09:59:30Z", now: now), "now")
    XCTAssertEqual(FleetSearchRanking.compactRelativeTime("2026-12-08T09:58:00Z", now: now), "2m")
    XCTAssertEqual(FleetSearchRanking.compactRelativeTime("2026-12-08T09:00:00Z", now: now), "1h")
    XCTAssertEqual(FleetSearchRanking.compactRelativeTime("2026-12-05T10:00:00Z", now: now), "3d")
  }

  func testSourceLabels() {
    XCTAssertEqual(FleetSearchRanking.sourceLabel(kind: nil, key: "paseo:srv.agent"), "Paseo")
    XCTAssertEqual(FleetSearchRanking.sourceLabel(kind: "claude", key: "x"), "Claude Code")
    XCTAssertEqual(FleetSearchRanking.sourceLabel(kind: nil, key: "gemini:abc"), "Gemini")
  }

  // MARK: - Keyboard

  func testCommandKOpensFocusesThenCloses() {
    var state = FleetSearchPaletteState()
    state.setResults(["a", "b"])
    XCTAssertEqual(state.handle(.commandK(fieldFocused: false)), .open)
    XCTAssertTrue(state.isOpen)
    XCTAssertEqual(state.selectedID, "a")
    XCTAssertEqual(state.handle(.commandK(fieldFocused: false)), .focusField)
    XCTAssertTrue(state.isOpen)
    XCTAssertEqual(state.handle(.commandK(fieldFocused: true)), .close)
    XCTAssertFalse(state.isOpen)
  }

  func testArrowsMoveAndClampReturnOpensEscapeCloses() {
    var state = FleetSearchPaletteState()
    state.setResults(["p", "t1", "t2"])
    XCTAssertEqual(state.handle(.down), .nothing, "keys do nothing while closed")
    XCTAssertEqual(state.selectedID, "p")
    _ = state.handle(.commandK(fieldFocused: false))
    _ = state.handle(.down)
    _ = state.handle(.down)
    _ = state.handle(.down)
    XCTAssertEqual(state.selectedID, "t2", "the last row stays selected")
    _ = state.handle(.up)
    XCTAssertEqual(state.selectedIndex, 1)
    XCTAssertEqual(state.handle(.enter), .activate("t1"))
    XCTAssertFalse(state.isOpen)
    _ = state.handle(.commandK(fieldFocused: false))
    XCTAssertEqual(state.handle(.escape), .close)
    XCTAssertEqual(state.handle(.escape), .nothing)
    XCTAssertEqual(state.handle(.enter), .nothing)
  }

  func testSelectionFollowsTheTopRowUntilTheOwnerMovesIt() {
    var state = FleetSearchPaletteState()
    state.setResults(["local"])
    _ = state.handle(.commandK(fieldFocused: false))
    state.setResults(["better", "local"])
    XCTAssertEqual(state.selectedID, "better", "a better late match takes the top and the selection")
    state.select("local")
    state.setResults(["best", "better", "local"])
    XCTAssertEqual(state.selectedID, "local", "once the owner picks a row it stays")
  }

  func testNewResultsKeepTheSelectionUnlessTheQueryChanged() {
    var state = FleetSearchPaletteState()
    state.setResults(["a", "b", "c"])
    _ = state.handle(.commandK(fieldFocused: false))
    _ = state.handle(.down)
    state.setResults(["x", "b", "c"])
    XCTAssertEqual(state.selectedID, "b", "late content hits don't move the selection")
    state.setResults(["x", "c"])
    XCTAssertEqual(state.selectedID, "x", "a row that left falls back to the top")
    _ = state.handle(.down)
    state.setResults(["x", "c"], resetSelection: true)
    XCTAssertEqual(state.selectedID, "x")
    state.setResults([])
    XCTAssertNil(state.selectedID)
    XCTAssertEqual(state.handle(.enter), .nothing)
  }
}
