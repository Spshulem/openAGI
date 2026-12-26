import XCTest
@testable import OpenAGI

final class PR3bProjectsAndFourTabsTests: XCTestCase {
    func testMergeRefreshPreservesEarlierHistoryWhenNonOverlappingAndOrdersBySeq() {
        let existing = FleetConversation(
            messages: [
                FleetConversationMessage(id: "seq:1", role: "user", text: "Start audit", seq: 1),
                FleetConversationMessage(id: "seq:2", role: "assistant", text: "Checking acme/app", seq: 2)
            ],
            truncated: true,
            hasOlder: true,
            oldestMessageId: "seq:1",
            totalCount: 10
        )
        let latest = FleetConversation(
            messages: [
                FleetConversationMessage(id: "seq:6", role: "assistant", text: "Found 2 issues", seq: 6),
                FleetConversationMessage(id: "seq:5", role: "user", text: "Any blockers?", seq: 5)
            ],
            truncated: false,
            hasOlder: false,
            oldestMessageId: "seq:5",
            totalCount: 10
        )

        let merged = FleetConversationMerge.mergeRefresh(existing: existing, latest: latest)
        XCTAssertEqual(merged.messages.map(\.seq), [1, 2, 5, 6])
        XCTAssertEqual(merged.oldestMessageId, "seq:1")
        XCTAssertEqual(merged.hasOlder, true)
    }

    func testMergeRefreshDeduplicatesOverlappingSeqMessages() {
        let existing = FleetConversation(
            messages: [
                FleetConversationMessage(id: "seq:1", role: "user", text: "Hi", seq: 1),
                FleetConversationMessage(id: "seq:2", role: "assistant", text: "Old text", seq: 2)
            ],
            truncated: false,
            hasOlder: false,
            oldestMessageId: "seq:1"
        )
        let latest = FleetConversation(
            messages: [
                FleetConversationMessage(id: "seq:2", role: "assistant", text: "Updated text", seq: 2),
                FleetConversationMessage(id: "seq:3", role: "assistant", text: "Done", seq: 3)
            ],
            truncated: false,
            hasOlder: false,
            oldestMessageId: "seq:2"
        )

        let merged = FleetConversationMerge.mergeRefresh(existing: existing, latest: latest)
        XCTAssertEqual(merged.messages.map(\.seq), [1, 2, 3])
        XCTAssertEqual(merged.messages[1].text, "Updated text")
    }

    func testFleetThreadLiveEventDecodesAllEventKinds() {
        let snap = FleetThreadLiveEvent.decode(
            name: "snapshot",
            data: #"{"status":"running","hasOlder":true,"oldestMessageId":"seq:10","messages":[{"id":"seq:10","seq":10,"role":"user","text":"Run tests"}]}"#
        )
        guard case let .snapshot(status, msgs, hasOlder, oldest) = snap else {
            return XCTFail("expected snapshot event")
        }
        XCTAssertEqual(status, "running")
        XCTAssertEqual(hasOlder, true)
        XCTAssertEqual(oldest, "seq:10")
        XCTAssertEqual(msgs.first?.seq, 10)

        let delta = FleetThreadLiveEvent.decode(name: "delta", data: #"{"text":"Checking..."}"#)
        guard case let .delta(text, _) = delta else { return XCTFail("expected delta event") }
        XCTAssertEqual(text, "Checking...")

        let step = FleetThreadLiveEvent.decode(
            name: "tool_step",
            data: #"{"toolName":"read_file","target":"src/app.js","status":"running","callId":"c1"}"#
        )
        guard case let .toolStep(tool) = step else { return XCTFail("expected toolStep event") }
        XCTAssertEqual(tool.toolName, "read_file")
        XCTAssertEqual(tool.target, "src/app.js")
        XCTAssertEqual(tool.callId, "c1")

        let msg = FleetThreadLiveEvent.decode(
            name: "message",
            data: #"{"message":{"id":"seq:11","seq":11,"role":"assistant","text":"All green"}}"#
        )
        guard case let .message(decodedMsg) = msg else { return XCTFail("expected message event") }
        XCTAssertEqual(decodedMsg.seq, 11)
        XCTAssertEqual(decodedMsg.text, "All green")

        let state = FleetThreadLiveEvent.decode(name: "state", data: #"{"status":"idle"}"#)
        guard case let .state(st, _) = state else { return XCTFail("expected state event") }
        XCTAssertEqual(st, "idle")

        XCTAssertEqual(FleetThreadLiveEvent.decode(name: "heartbeat", data: "{}"), .heartbeat)
    }

    func testTaskRecordDecodesOptionalTriageCategoryAndDefaultsNilForOldHubs() throws {
        let modern = #"""
        {
          "id": "task_1", "queue": "user", "title": "Decide whether to reply", "description": "",
          "bucket": "today", "priority": 50, "tags": [], "source": "manual", "status": "pending",
          "dependsOn": [], "createdAt": "2026-12-26T00:00:00Z", "updatedAt": "2026-12-26T00:00:00Z",
          "triageCategory": "today_decide", "triageReason": "Undated decision"
        }
        """#
        let decoded = try ProtocolDecoder.json.decode(TaskRecord.self, from: Data(modern.utf8))
        XCTAssertEqual(decoded.triageCategory, "today_decide")
        XCTAssertEqual(decoded.triageReason, "Undated decision")

        let legacy = #"""
        {
          "id": "task_2", "queue": "user", "title": "Pick up groceries", "description": "",
          "bucket": "today", "priority": 50, "tags": [], "source": "manual", "status": "pending",
          "dependsOn": [], "createdAt": "2026-12-26T00:00:00Z", "updatedAt": "2026-12-26T00:00:00Z"
        }
        """#
        let legacyDecoded = try ProtocolDecoder.json.decode(TaskRecord.self, from: Data(legacy.utf8))
        XCTAssertNil(legacyDecoded.triageCategory)
        XCTAssertNil(legacyDecoded.triageReason)
    }

    func testStaleAgentTasksCleanupPreviewDecodes() throws {
        let json = #"""
        {
          "count": 1,
          "maxAgeDays": 7,
          "tasks": [
            {
              "id": "task_old", "queue": "agent", "title": "Stale background check", "description": "",
              "bucket": "someday", "priority": 10, "tags": [], "source": "agent", "status": "pending",
              "dependsOn": [], "createdAt": "2026-12-01T00:00:00Z", "updatedAt": "2026-12-05T00:00:00Z"
            }
          ]
        }
        """#
        let preview = try ProtocolDecoder.json.decode(StaleAgentTasksCleanupPreview.self, from: Data(json.utf8))
        XCTAssertEqual(preview.count, 1)
        XCTAssertEqual(preview.maxAgeDays, 7)
        XCTAssertEqual(preview.tasks.first?.id, "task_old")
    }
}
