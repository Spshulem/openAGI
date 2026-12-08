import Foundation
import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

private final class PaseoCutoverMockURLProtocol: URLProtocol {
  static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    guard let handler = Self.handler else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    do {
      let (resp, data) = try handler(request)
      client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: data)
      client?.urlProtocolDidFinishLoading(self)
    } catch {
      client?.urlProtocol(self, didFailWithError: error)
    }
  }

  override func stopLoading() {}
}

@MainActor
final class PaseoCutoverMacTests: XCTestCase {

  private func makeMockSession() -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [PaseoCutoverMockURLProtocol.self]
    return URLSession(configuration: config)
  }

  private nonisolated static func requestBodyJSON(_ req: URLRequest) -> [String: Any]? {
    if let body = req.httpBody {
      return (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    }
    if let stream = req.httpBodyStream {
      stream.open()
      defer { stream.close() }
      var data = Data()
      var buffer = [UInt8](repeating: 0, count: 4096)
      while stream.hasBytesAvailable {
        let count = stream.read(&buffer, maxLength: buffer.count)
        if count > 0 { data.append(buffer, count: count) } else { break }
      }
      return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
    return nil
  }

  // MARK: - 1. Lenient Decoding of Takeover & Migration Audit Models

  func testPaseoTakeoverResponseDecodesFullAndPartialPayloadsLeniently() throws {
    let fullJSON = """
    {
      "ok": true,
      "hostNodeId": "spencer-mac",
      "directRunnerEnabled": true,
      "promoted": 12,
      "alreadyDirect": 4,
      "skipped": 2,
      "skippedReasons": { "archived": 1, "missing_cwd": 1 },
      "queuesMigrated": 3,
      "schedules": { "found": 5, "imported": 4, "skipped": 1 },
      "suppressedPaseoRefs": 16,
      "promotedChatIds": ["chat_a", "chat_b"]
    }
    """
    let decoded = try JSONDecoder().decode(PaseoTakeoverResponse.self, from: Data(fullJSON.utf8))
    XCTAssertTrue(decoded.ok)
    XCTAssertEqual(decoded.hostNodeId, "spencer-mac")
    XCTAssertEqual(decoded.directRunnerEnabled, true)
    XCTAssertEqual(decoded.promoted, 12)
    XCTAssertEqual(decoded.alreadyDirect, 4)
    XCTAssertEqual(decoded.skipped, 2)
    XCTAssertEqual(decoded.skippedReasons?["archived"], 1)
    XCTAssertEqual(decoded.queuesMigrated, 3)
    XCTAssertEqual(decoded.schedules, PaseoScheduleTransferSummary(found: 5, imported: 4, skipped: 1))
    XCTAssertEqual(decoded.suppressedPaseoRefs, 16)
    XCTAssertEqual(decoded.promotedChatIds, ["chat_a", "chat_b"])

    // Older hub returning empty JSON still decodes safely with zero defaults.
    let partial = try JSONDecoder().decode(PaseoTakeoverResponse.self, from: Data("{}".utf8))
    XCTAssertFalse(partial.ok)
    XCTAssertEqual(partial.promoted, 0)
    XCTAssertEqual(partial.alreadyDirect, 0)
    XCTAssertEqual(partial.skipped, 0)
    XCTAssertNil(partial.schedules)
  }

  func testPaseoMigrationAuditDecodesFullAndPartialPayloadsLeniently() throws {
    let auditJSON = """
    {
      "ok": true,
      "generatedAt": "2026-12-08T09:15:00Z",
      "paseo": {
        "available": true,
        "totalAgents": 28,
        "activeAgents": 19,
        "runningAgents": 4,
        "archivedAgents": 9,
        "byProvider": { "claude": 14, "codex": 10, "antigravity": 4 },
        "schedulesCount": 6
      },
      "openagi": {
        "totalChats": 45,
        "importedFromPaseo": 26,
        "chatsWithMessages": 42,
        "totalEvents": 3180,
        "directOwned": 18,
        "linkedLive": 1,
        "historyOnly": 7,
        "byProvider": { "claude": 20, "codex": 18, "antigravity": 7 },
        "schedulesImported": 6,
        "directRunnerAllowedNodes": ["spencer-mac"]
      },
      "deduplication": {
        "suppressedPaseoRefs": 18,
        "activeNativeFleetThreads": 19
      },
      "untransferredSample": [
        { "externalId": "ses_old1", "title": "Scratchpad", "provider": "codex", "reason": "cwd_missing_on_host" },
        { "externalId": "ses_old2", "reason": "archived" }
      ]
    }
    """
    let audit = try JSONDecoder().decode(PaseoMigrationAudit.self, from: Data(auditJSON.utf8))
    XCTAssertTrue(audit.ok)
    XCTAssertEqual(audit.generatedAt, "2026-12-08T09:15:00Z")
    XCTAssertEqual(audit.paseo?.available, true)
    XCTAssertEqual(audit.paseo?.totalAgents, 28)
    XCTAssertEqual(audit.paseo?.activeAgents, 19)
    XCTAssertEqual(audit.paseo?.runningAgents, 4)
    XCTAssertEqual(audit.paseo?.schedulesCount, 6)
    XCTAssertEqual(audit.openagi?.importedFromPaseo, 26)
    XCTAssertEqual(audit.openagi?.chatsWithMessages, 42)
    XCTAssertEqual(audit.openagi?.directOwned, 18)
    XCTAssertEqual(audit.openagi?.schedulesImported, 6)
    XCTAssertEqual(audit.deduplication?.suppressedPaseoRefs, 18)
    XCTAssertEqual(audit.deduplication?.activeNativeFleetThreads, 19)
    XCTAssertEqual(audit.untransferredSample?.count, 2)
    XCTAssertEqual(audit.untransferredSample?.first?.title, "Scratchpad")
    XCTAssertEqual(audit.untransferredSample?.last?.reason, "archived")

    // Empty payload never fails decoding.
    let empty = try JSONDecoder().decode(PaseoMigrationAudit.self, from: Data("{}".utf8))
    XCTAssertFalse(empty.ok)
    XCTAssertNil(empty.paseo)
    XCTAssertNil(empty.openagi)
    XCTAssertNil(empty.deduplication)
  }

  // MARK: - 2. Event Prepend Deduplication Helper & Tail-First Lazy Loading

  func testMergePrependedEventsDeduplicatesAndOrdersBySequence() {
    let existing = [
      CodingEvent(eventId: "evt_3", chatId: "c1", seq: 3, role: "user", text: "Existing 3"),
      CodingEvent(eventId: "evt_4", chatId: "c1", seq: 4, role: "assistant", text: "Existing 4")
    ]
    let older = [
      CodingEvent(eventId: "evt_2", chatId: "c1", seq: 2, role: "assistant", text: "Older 2"),
      CodingEvent(eventId: "evt_1", chatId: "c1", seq: 1, role: "user", text: "Older 1"),
      CodingEvent(eventId: "evt_2", chatId: "c1", seq: 2, role: "assistant", text: "Duplicate 2"),
      CodingEvent(eventId: "evt_3", chatId: "c1", seq: 3, role: "user", text: "Duplicate 3")
    ]

    let merged = CodingWorkspaceClient.mergePrependedEvents(older, into: existing)
    XCTAssertEqual(merged.map(\.eventId), ["evt_1", "evt_2", "evt_3", "evt_4"])
    XCTAssertEqual(merged.map(\.seq), [1, 2, 3, 4])
    XCTAssertEqual(merged[2].text, "Existing 3", "existing event is preserved on duplicate ID")
  }

  func testTailFirstLazyLoadUsesLimit40AndLoadOlderUsesLimit50WithBeforeSeq() async {
    let session = makeMockSession()
    var capturedQueries: [String] = []

    PaseoCutoverMockURLProtocol.handler = { req in
      let url = req.url!
      capturedQueries.append(url.query ?? "")
      let status = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
      if (url.query ?? "").contains("beforeSeq=41") {
        let body = """
        {
          "chatId": "chat_1",
          "hasMore": false,
          "oldestSeq": 39,
          "newestSeq": 41,
          "events": [
            {"eventId":"evt_39","chatId":"chat_1","seq":39,"type":"message","role":"user","text":"Earlier 39"},
            {"eventId":"evt_40","chatId":"chat_1","seq":40,"type":"message","role":"assistant","text":"Earlier 40"},
            {"eventId":"evt_41","chatId":"chat_1","seq":41,"type":"message","role":"user","text":"Overlap 41"}
          ]
        }
        """
        return (status, Data(body.utf8))
      } else {
        let body = """
        {
          "chatId": "chat_1",
          "hasMore": true,
          "oldestSeq": 41,
          "newestSeq": 42,
          "events": [
            {"eventId":"evt_41","chatId":"chat_1","seq":41,"type":"message","role":"user","text":"Tail 41"},
            {"eventId":"evt_42","chatId":"chat_1","seq":42,"type":"message","role":"assistant","text":"Tail 42"}
          ]
        }
        """
        return (status, Data(body.utf8))
      }
    }

    let client = CodingWorkspaceClient(testSession: session, baseURL: URL(string: "http://127.0.0.1:43210")!, token: "tok")
    await client.loadEvents(chatId: "chat_1")

    XCTAssertEqual(capturedQueries.count, 1)
    XCTAssertTrue(capturedQueries[0].contains("limit=40"))
    XCTAssertFalse(capturedQueries[0].contains("beforeSeq="))
    XCTAssertEqual(client.hasMoreEventsByChat["chat_1"], true)
    XCTAssertEqual(client.eventsByChat["chat_1"]?.map(\.seq), [41, 42])

    await client.loadOlderEvents(chatId: "chat_1")

    XCTAssertEqual(capturedQueries.count, 2)
    XCTAssertTrue(capturedQueries[1].contains("limit=50"))
    XCTAssertTrue(capturedQueries[1].contains("beforeSeq=41"))
    XCTAssertEqual(client.hasMoreEventsByChat["chat_1"], false)
    XCTAssertFalse(client.loadingOlderEvents.contains("chat_1"))
    XCTAssertEqual(client.eventsByChat["chat_1"]?.map(\.seq), [39, 40, 41, 42])
    XCTAssertEqual(client.eventsByChat["chat_1"]?[2].text, "Tail 41")
  }

  // MARK: - 3. Takeover & Migration Audit Endpoints

  func testTakeoverAndAuditClientMethodsHitExactHubRoutes() async {
    let session = makeMockSession()
    var takeoverBody: [String: Any]?
    var singleChatBody: [String: Any]?
    var audited = false

    PaseoCutoverMockURLProtocol.handler = { req in
      let url = req.url!
      let status = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
      switch url.path {
      case "/coding/api/paseo/takeover":
        takeoverBody = Self.requestBodyJSON(req)
        let body = #"{"ok":true,"hostNodeId":"mac-1","directRunnerEnabled":true,"promoted":5,"alreadyDirect":2,"skipped":0,"schedules":{"found":3,"imported":3,"skipped":0},"suppressedPaseoRefs":7}"#
        return (status, Data(body.utf8))
      case "/coding/api/chats/chat_linked/takeover":
        singleChatBody = Self.requestBodyJSON(req)
        let body = #"{"ok":true,"nativeSessionId":"ses_native_1","chat":{"chatId":"chat_linked","projectId":"prj_1","hostNodeId":"local","title":"Linked Session","executionState":"direct_owned","provider":"claude","status":"idle","eventCount":12,"lastSeq":12,"lastMessagePreview":"Done"}}"#
        return (status, Data(body.utf8))
      case "/coding/api/migration-audit":
        audited = true
        let body = #"{"ok":true,"paseo":{"available":true,"totalAgents":10,"activeAgents":8,"runningAgents":2,"archivedAgents":2},"openagi":{"totalChats":12,"importedFromPaseo":10,"chatsWithMessages":11,"totalEvents":420,"directOwned":8,"linkedLive":0,"historyOnly":2,"schedulesImported":3},"deduplication":{"suppressedPaseoRefs":8,"activeNativeFleetThreads":8}}"#
        return (status, Data(body.utf8))
      case "/coding/api/projects":
        return (status, Data(#"{"projects":[]}"#.utf8))
      case "/coding/api/chats":
        return (status, Data(#"{"chats":[{"chatId":"chat_linked","projectId":"prj_1","hostNodeId":"local","title":"Linked Session","executionState":"linked_live","provider":"claude","status":"idle","eventCount":12,"lastSeq":12,"lastMessagePreview":"Done"}]}"#.utf8))
      default:
        return (status, Data("{}".utf8))
      }
    }

    let client = CodingWorkspaceClient(testSession: session, baseURL: URL(string: "http://127.0.0.1:43210")!, token: "tok")

    let takeoverRes = await client.takeoverFromPaseo(hostNodeId: "mac-1", includeSchedules: true, includeArchived: false)
    XCTAssertEqual(takeoverRes?.ok, true)
    XCTAssertEqual(takeoverRes?.promoted, 5)
    XCTAssertEqual(client.lastTakeoverResult?.schedules?.imported, 3)
    XCTAssertEqual(takeoverBody?["hostNodeId"] as? String, "mac-1")
    XCTAssertEqual(takeoverBody?["includeSchedules"] as? Bool, true)
    XCTAssertEqual(takeoverBody?["includeArchived"] as? Bool, false)
    XCTAssertEqual(takeoverBody?["enableDirectRunner"] as? Bool, true)
    XCTAssertFalse(client.isTakingOver)

    let promotedSingle = await client.takeoverChat("chat_linked")
    XCTAssertTrue(promotedSingle)
    XCTAssertEqual(singleChatBody?["enableDirectRunner"] as? Bool, true)
    XCTAssertEqual(client.chat(for: "chat_linked")?.executionState, .directOwned)

    let audit = await client.loadMigrationAudit()
    XCTAssertTrue(audited)
    XCTAssertEqual(audit?.openagi?.directOwned, 8)
    XCTAssertEqual(client.migrationAudit?.deduplication?.suppressedPaseoRefs, 8)
    XCTAssertFalse(client.isAuditingMigration)
  }

  // MARK: - 4. Native Coding Thread Badges, Cursor Display & Command-K Routing

  func testNativeThreadBadgesAndCursorDisplayCompatibility() {
    XCTAssertNil(NativeThreadBadge.label(threadKey: "paseo:srv.agent", provider: "claude"))
    XCTAssertEqual(NativeThreadBadge.label(threadKey: "coding:chat_1", provider: "claude"), "OpenAGI Native · Claude")
    XCTAssertEqual(NativeThreadBadge.label(threadKey: "coding:chat_2", provider: "codex-cli"), "OpenAGI Native · Codex")
    XCTAssertEqual(NativeThreadBadge.label(threadKey: "coding:chat_3", provider: nil), "OpenAGI Native")
    XCTAssertEqual(NativeThreadBadge.compactSidebarTag(threadKey: "coding:chat_4", provider: "antigravity"), "Native · Antigravity")

    XCTAssertEqual(FleetSearchRanking.sourceLabel(kind: nil, key: "coding:chat_1"), "OpenAGI Native")
    XCTAssertEqual(FleetSearchRanking.sourceLabel(kind: "direct", key: "coding:chat_1"), "OpenAGI Native")
    XCTAssertEqual(FleetSearchRanking.sourceLabel(kind: "opencode", key: "coding:chat_1"), "OpenCode")

    // Cursor appears in wizard displaySources when discovered, while allSourceIDs stays 6-source compatible.
    let discovered: [String: CodingDiscoveredHarness] = [
      "cursor": CodingDiscoveredHarness(id: "cursor", name: "Cursor", detected: true, sessionCount: 5, workspaceCount: 2, path: nil, note: nil)
    ]
    let displayed = CodingHarnessCatalog.displaySources(discovered: discovered)
    XCTAssertTrue(displayed.contains(where: { $0.id == "cursor" && $0.label == "Cursor" }))
    XCTAssertEqual(
      CodingHarnessCatalog.allSourceIDs,
      ["paseo", "codex", "claude", "conductor", "antigravity", "opencode"]
    )
  }

  func testCommandKOpensFleetSurfacedCodingThreadInUnifiedAgentChat() {
    let consumer = FleetConsumer(fetchDetail: { request in
      (Data("{}".utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    })
    let nav = SupervisorWorkspaceNavigation()
    nav.open(.thread(key: "coding:chat_native_42"), fleet: consumer)
    XCTAssertEqual(nav.selectedChannel, .agentChat("coding:chat_native_42"))
    XCTAssertTrue(consumer.keptThreadKeys.contains("coding:chat_native_42"))
  }
}
