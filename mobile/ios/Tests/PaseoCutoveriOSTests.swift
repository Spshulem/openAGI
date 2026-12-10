import Foundation
import os
import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

final class PaseoCutoveriOSTests: XCTestCase {
    override func setUp() {
        super.setUp()
        StubProtocol.failure = nil
        StubProtocol.handler = nil
    }

    override func tearDown() {
        StubProtocol.failure = nil
        StubProtocol.handler = nil
        super.tearDown()
    }

    // MARK: - 1. PaseoTakeoverResponse & PaseoMigrationAudit Decoding

    func testDecodesFullAndPartialPaseoTakeoverResponse() throws {
        let fullJSON = """
        {
          "ok": true,
          "hostNodeId": "node_mac_spencer",
          "directRunnerEnabled": true,
          "promoted": 14,
          "alreadyDirect": 3,
          "skipped": 2,
          "skippedReasons": { "archived": 2 },
          "queuesMigrated": 4,
          "schedules": { "found": 5, "imported": 4, "skipped": 1 },
          "suppressedPaseoRefs": 14,
          "promotedChatIds": ["chat_1", "chat_2"]
        }
        """
        let decoded = try JSONDecoder().decode(PaseoTakeoverResponse.self, from: Data(fullJSON.utf8))
        XCTAssertTrue(decoded.ok)
        XCTAssertEqual(decoded.hostNodeId, "node_mac_spencer")
        XCTAssertEqual(decoded.directRunnerEnabled, true)
        XCTAssertEqual(decoded.promoted, 14)
        XCTAssertEqual(decoded.alreadyDirect, 3)
        XCTAssertEqual(decoded.skipped, 2)
        XCTAssertEqual(decoded.skippedReasons?["archived"], 2)
        XCTAssertEqual(decoded.queuesMigrated, 4)
        XCTAssertEqual(decoded.schedules?.found, 5)
        XCTAssertEqual(decoded.schedules?.imported, 4)
        XCTAssertEqual(decoded.schedules?.skipped, 1)
        XCTAssertEqual(decoded.suppressedPaseoRefs, 14)
        XCTAssertEqual(decoded.promotedChatIds, ["chat_1", "chat_2"])
        XCTAssertEqual(
            decoded.summaryLine,
            "14 promoted · 3 already direct · 2 skipped · 4 schedules imported · 14 duplicates suppressed"
        )

        // Lenient decoding with minimal JSON
        let minimal = try JSONDecoder().decode(PaseoTakeoverResponse.self, from: Data("{}".utf8))
        XCTAssertFalse(minimal.ok)
        XCTAssertEqual(minimal.promoted, 0)
        XCTAssertEqual(minimal.alreadyDirect, 0)
        XCTAssertEqual(minimal.skipped, 0)
        XCTAssertNil(minimal.schedules)
    }

    func testDecodesFullAndPartialPaseoMigrationAudit() throws {
        let auditJSON = """
        {
          "ok": true,
          "generatedAt": "2026-12-08T09:00:00Z",
          "paseo": {
            "available": true,
            "totalAgents": 42,
            "activeAgents": 18,
            "runningAgents": 4,
            "archivedAgents": 24,
            "byProvider": { "codex": 20, "claude": 22 },
            "schedulesCount": 6
          },
          "openagi": {
            "totalChats": 60,
            "importedFromPaseo": 41,
            "chatsWithMessages": 58,
            "totalEvents": 12450,
            "directOwned": 18,
            "linkedLive": 0,
            "historyOnly": 42,
            "byProvider": { "codex": 30, "claude": 30 },
            "schedulesImported": 6,
            "directRunnerAllowedNodes": ["node_mac_spencer"]
          },
          "deduplication": {
            "suppressedPaseoRefs": 18,
            "activeNativeFleetThreads": 18
          },
          "untransferredSample": [
            {
              "externalId": "ag_empty",
              "title": "Blank scratch",
              "provider": "codex",
              "reason": "no_messages"
            }
          ]
        }
        """
        let audit = try JSONDecoder().decode(PaseoMigrationAudit.self, from: Data(auditJSON.utf8))
        XCTAssertTrue(audit.ok)
        XCTAssertEqual(audit.generatedAt, "2026-12-08T09:00:00Z")
        XCTAssertEqual(audit.paseo?.available, true)
        XCTAssertEqual(audit.paseo?.totalAgents, 42)
        XCTAssertEqual(audit.paseo?.activeAgents, 18)
        XCTAssertEqual(audit.paseo?.runningAgents, 4)
        XCTAssertEqual(audit.paseo?.archivedAgents, 24)
        XCTAssertEqual(audit.paseo?.byProvider?["claude"], 22)
        XCTAssertEqual(audit.paseo?.schedulesCount, 6)

        XCTAssertEqual(audit.openagi?.totalChats, 60)
        XCTAssertEqual(audit.openagi?.importedFromPaseo, 41)
        XCTAssertEqual(audit.openagi?.chatsWithMessages, 58)
        XCTAssertEqual(audit.openagi?.totalEvents, 12450)
        XCTAssertEqual(audit.openagi?.directOwned, 18)
        XCTAssertEqual(audit.openagi?.linkedLive, 0)
        XCTAssertEqual(audit.openagi?.historyOnly, 42)
        XCTAssertEqual(audit.openagi?.schedulesImported, 6)
        XCTAssertEqual(audit.openagi?.directRunnerAllowedNodes, ["node_mac_spencer"])

        XCTAssertEqual(audit.deduplication?.suppressedPaseoRefs, 18)
        XCTAssertEqual(audit.deduplication?.activeNativeFleetThreads, 18)
        XCTAssertEqual(audit.untransferredSample?.count, 1)
        XCTAssertEqual(audit.untransferredSample?.first?.reason, "no_messages")

        // Lenient empty audit
        let empty = try JSONDecoder().decode(PaseoMigrationAudit.self, from: Data("{\"ok\":true,\"paseo\":{},\"openagi\":{},\"deduplication\":{}}".utf8))
        XCTAssertTrue(empty.ok)
        XCTAssertEqual(empty.paseo?.available, false)
        XCTAssertEqual(empty.paseo?.totalAgents, 0)
        XCTAssertEqual(empty.openagi?.directOwned, 0)
        XCTAssertEqual(empty.deduplication?.suppressedPaseoRefs, 0)
    }

    // MARK: - 2. CodingEventsMerge.prependOlder Deduplication & Sequence Ordering

    func testCodingEventsMergePrependOlderDeduplicatesAndOrdersBySeq() {
        let existing = [
            CodingEvent(eventId: "evt_4", chatId: "chat_1", seq: 4, role: "assistant", text: "Existing 4"),
            CodingEvent(eventId: "evt_3", chatId: "chat_1", seq: 3, role: "user", text: "Existing 3 (canonical)")
        ]
        let older = [
            CodingEvent(eventId: "evt_2", chatId: "chat_1", seq: 2, role: "assistant", text: "Older 2"),
            CodingEvent(eventId: "evt_1", chatId: "chat_1", seq: 1, role: "user", text: "Older 1"),
            CodingEvent(eventId: "evt_2", chatId: "chat_1", seq: 2, role: "assistant", text: "Duplicate within older"),
            CodingEvent(eventId: "evt_3", chatId: "chat_1", seq: 3, role: "user", text: "Overlapping duplicate from older page")
        ]

        let merged = CodingEventsMerge.prependOlder(older, into: existing)
        XCTAssertEqual(merged.map(\.eventId), ["evt_1", "evt_2", "evt_3", "evt_4"])
        XCTAssertEqual(merged.map(\.seq), [1, 2, 3, 4])
        XCTAssertEqual(merged[1].text, "Older 2")
        XCTAssertEqual(merged[2].text, "Existing 3 (canonical)")
    }

    // MARK: - 3. DaemonClient Coding Cutover & Tail-First Events Requests

    func testDaemonClientCodingCutoverAndEventsPaginationRequests() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        let client = DaemonClient(
            server: URL(string: "http://mac.tail1234.ts.net:43210")!,
            nodeID: "mobile:cutover",
            token: String(repeating: "b", count: 43),
            session: URLSession(configuration: config)
        )

        // 1) Tail-first events default limit=40 + oldestSeq/newestSeq decoding
        let eventsPayload = Data("""
        {
          "chatId": "chat_99",
          "events": [
            {"eventId": "e41", "chatId": "chat_99", "seq": 41, "type": "message", "role": "user", "text": "Hi"},
            {"eventId": "e42", "chatId": "chat_99", "seq": 42, "type": "message", "role": "assistant", "text": "Hello"}
          ],
          "hasMore": true,
          "oldestSeq": 41,
          "newestSeq": 42
        }
        """.utf8)
        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, eventsPayload)
        }

        let initialEvents = try await client.codingChatEvents(chatId: "chat_99")
        let initialReq = try XCTUnwrap(StubProtocol.lastRequest)
        let initialQuery = URLComponents(url: initialReq.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(initialQuery.first(where: { $0.name == "limit" })?.value, "40")
        XCTAssertNil(initialQuery.first(where: { $0.name == "beforeSeq" }))
        XCTAssertTrue(initialEvents.hasMore)
        XCTAssertEqual(initialEvents.oldestSeq, 41)
        XCTAssertEqual(initialEvents.newestSeq, 42)

        // 2) Older page with beforeSeq & limit=50
        _ = try await client.codingChatEvents(chatId: "chat_99", beforeSeq: 41, limit: 50)
        let olderReq = try XCTUnwrap(StubProtocol.lastRequest)
        let olderQuery = URLComponents(url: olderReq.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(olderQuery.first(where: { $0.name == "beforeSeq" })?.value, "41")
        XCTAssertEqual(olderQuery.first(where: { $0.name == "limit" })?.value, "50")

        // 3) POST /coding/api/paseo/takeover
        let takeoverPayload = Data("""
        {
          "ok": true,
          "promoted": 7,
          "alreadyDirect": 1,
          "skipped": 0,
          "schedules": { "found": 2, "imported": 2, "skipped": 0 },
          "suppressedPaseoRefs": 7
        }
        """.utf8)
        let capturedBody = OSAllocatedUnfairLock<Data?>(initialState: nil)
        StubProtocol.handler = { req in
            let bodyData: Data? = req.httpBody ?? req.httpBodyStream.map { stream in
                stream.open()
                defer { stream.close() }
                var data = Data()
                var buffer = [UInt8](repeating: 0, count: 4096)
                while stream.hasBytesAvailable {
                    let count = stream.read(&buffer, maxLength: buffer.count)
                    if count > 0 { data.append(buffer, count: count) } else { break }
                }
                return data
            }
            capturedBody.withLock { $0 = bodyData }
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, takeoverPayload)
        }
        let takeover = try await client.codingPaseoTakeover(hostNodeId: "node_mac", includeSchedules: true, includeArchived: false)
        let takeoverReq = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(takeoverReq.url?.path, "/coding/api/paseo/takeover")
        XCTAssertEqual(takeoverReq.httpMethod, "POST")
        let bodySnapshot = try XCTUnwrap(capturedBody.withLock { $0 })
        let takeoverJSON = try XCTUnwrap(try JSONSerialization.jsonObject(with: bodySnapshot) as? [String: Any])
        XCTAssertEqual(takeoverJSON["hostNodeId"] as? String, "node_mac")
        XCTAssertEqual(takeoverJSON["includeSchedules"] as? Bool, true)
        XCTAssertEqual(takeoverJSON["includeArchived"] as? Bool, false)
        XCTAssertEqual(takeoverJSON["enableDirectRunner"] as? Bool, true)
        XCTAssertEqual(takeover.promoted, 7)

        // 4) POST /coding/api/chats/:chatId/takeover
        let chatTakeoverPayload = Data("""
        {
          "ok": true,
          "chat": {
            "chatId": "chat_99",
            "projectId": "prj_1",
            "hostNodeId": "node_mac",
            "title": "Native Chat",
            "executionState": "direct_owned",
            "provider": "codex",
            "status": "idle",
            "eventCount": 42,
            "lastSeq": 42,
            "lastMessagePreview": "Ready"
          },
          "nativeSessionId": "sess_123"
        }
        """.utf8)
        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, chatTakeoverPayload)
        }
        let updatedChat = try await client.codingChatTakeover(chatId: "chat_99")
        let chatTakeoverReq = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(chatTakeoverReq.url?.path, "/coding/api/chats/chat_99/takeover")
        XCTAssertEqual(chatTakeoverReq.httpMethod, "POST")
        XCTAssertEqual(updatedChat?.executionState, .directOwned)

        // 5) GET /coding/api/migration-audit
        let auditPayload = Data("""
        {
          "ok": true,
          "paseo": { "available": true, "totalAgents": 10, "activeAgents": 5, "runningAgents": 1, "archivedAgents": 5 },
          "openagi": { "totalChats": 12, "importedFromPaseo": 10, "chatsWithMessages": 10, "totalEvents": 250, "directOwned": 5, "linkedLive": 0, "historyOnly": 7, "schedulesImported": 2 },
          "deduplication": { "suppressedPaseoRefs": 5, "activeNativeFleetThreads": 5 }
        }
        """.utf8)
        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, auditPayload)
        }
        let audit = try await client.codingMigrationAudit()
        let auditReq = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(auditReq.url?.path, "/coding/api/migration-audit")
        XCTAssertEqual(auditReq.httpMethod, "GET")
        XCTAssertEqual(audit.openagi?.directOwned, 5)
        XCTAssertEqual(audit.deduplication?.suppressedPaseoRefs, 5)
    }
}
