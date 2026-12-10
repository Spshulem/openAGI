import Foundation
import XCTest
@testable import SupervisorChannelsKit

final class CodingWorkspaceModelsTests: XCTestCase {
    func testDecodesCanonicalProjectsChatsAndImportPreview() throws {
        let chatJSON = """
        {
          "chats": [
            {
              "chatId": "chat_019ad500-1111-7000-8000-000000000001",
              "projectId": "prj_019ad500-0000-7000-8000-000000000001",
              "hostNodeId": "node_mac_01",
              "title": "Fix idempotency key",
              "executionState": "linked_live",
              "executionBinding": {
                "mode": "linked_live",
                "runner": "paseo",
                "hostNodeId": "node_mac_01",
                "externalRef": "local.ag_codex"
              },
              "provenance": [
                { "sourceKind": "paseo", "hostNodeId": "node_mac_01", "externalId": "local.ag_codex", "role": "primary_writer" },
                { "sourceKind": "codex", "hostNodeId": "node_mac_01", "externalId": "019a0000", "role": "transcript_backfill" }
              ],
              "prRefs": ["acme/payments-api#42"],
              "branch": "fix/idem",
              "provider": "codex",
              "status": "idle",
              "eventCount": 4,
              "lastSeq": 4,
              "lastMessagePreview": "Opened PR #42"
            },
            {
              "chatId": "chat_019ad500-2222-7000-8000-000000000002",
              "projectId": "prj_019ad500-0000-7000-8000-000000000001",
              "hostNodeId": "node_mac_01",
              "title": "Archived Claude session",
              "executionState": "history_only",
              "historyOnlyReason": "cwd_missing_on_host",
              "archivedAt": "2026-11-20T00:00:00Z",
              "provider": "claude",
              "status": "archived",
              "eventCount": 2,
              "lastSeq": 2,
              "lastMessagePreview": "Done"
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(CodingChatsResponse.self, from: Data(chatJSON.utf8))
        XCTAssertEqual(decoded.chats.count, 2)
        XCTAssertTrue(decoded.chats[0].executionState.canAcceptDirectReply)
        XCTAssertEqual(decoded.chats[0].runnerDisplayLabel, "Paseo")
        XCTAssertEqual(decoded.chats[0].provenance.count, 2)

        XCTAssertFalse(decoded.chats[1].executionState.canAcceptDirectReply)
        XCTAssertTrue(decoded.chats[1].isArchived)
        XCTAssertNotNil(decoded.chats[1].historyOnlyBannerMessage)

        let activeOnly = CodingWorkspaceProjection.filterChats(decoded.chats, includeArchived: false)
        XCTAssertEqual(activeOnly.count, 1)
        let withArchived = CodingWorkspaceProjection.filterChats(decoded.chats, includeArchived: true)
        XCTAssertEqual(withArchived.count, 2)
    }

    func testPreviewSummaryFormatting() {
        let preview = CodingImportPreview(
            jobId: "imp_1",
            hostNodeId: "local",
            counts: CodingImportCounts(newChats: 5, updatedChats: 1, dedupedAliases: 2),
            privacy: CodingImportPrivacy(skippedSecretFiles: ["auth.json"], droppedFields: ["launchEnv"], redactedTokens: 3),
            estimatedBytes: 4096
        )
        XCTAssertEqual(
            CodingWorkspaceProjection.previewSummaryLine(preview),
            "5 new · 1 updated · 2 deduped · 3 secrets redacted"
        )
    }

    func testDecodesSlice3LiveControlEnvelopes() throws {
        let queueJSON = """
        {
          "chatId": "chat_019ad500-1111-7000-8000-000000000001",
          "items": [
            {
              "requestId": "req_1",
              "chatId": "chat_019ad500-1111-7000-8000-000000000001",
              "text": "Run tests",
              "senderDevice": "iphone",
              "status": "queued",
              "revision": 2,
              "queuePosition": 1,
              "heldBy": null,
              "error": null
            }
          ]
        }
        """
        let queue = try JSONDecoder().decode(CodingQueueResponse.self, from: Data(queueJSON.utf8))
        XCTAssertEqual(queue.items.count, 1)
        XCTAssertEqual(queue.items[0].status, "queued")
        XCTAssertEqual(queue.items[0].revision, 2)

        let approvalsJSON = """
        {
          "approvals": [
            {
              "approvalId": "apr_01",
              "chatId": "chat_019ad500-1111-7000-8000-000000000001",
              "sourceKind": "paseo",
              "kind": "tool",
              "title": "Run npm test",
              "command": "npm test",
              "filePath": null,
              "options": ["approve", "deny"],
              "readOnlyExternal": false,
              "externalGuidance": null,
              "status": "pending",
              "revision": 1
            }
          ]
        }
        """
        let approvals = try JSONDecoder().decode(CodingApprovalsResponse.self, from: Data(approvalsJSON.utf8))
        XCTAssertEqual(approvals.approvals.count, 1)
        XCTAssertFalse(approvals.approvals[0].readOnlyExternal)

        let diffJSON = """
        {
          "ok": true,
          "branch": "fix/idem",
          "files": [
            { "path": "src/app.js", "status": "M", "additions": 4, "deletions": 1, "binary": false }
          ],
          "fileCount": 1,
          "diff": "+const x = 1;",
          "truncated": false
        }
        """
        let diff = try JSONDecoder().decode(CodingWorktreeDiff.self, from: Data(diffJSON.utf8))
        XCTAssertTrue(diff.ok)
        XCTAssertEqual(diff.fileCount, 1)
        XCTAssertEqual(diff.files.first?.path, "src/app.js")

        let replyJSON = """
        {
          "receipt": {
            "requestId": "req_2",
            "chatId": "chat_019ad500-1111-7000-8000-000000000001",
            "text": "Ship it",
            "senderDevice": "iphone",
            "status": "queued",
            "revision": 1,
            "queuePosition": 1,
            "heldBy": null,
            "error": null
          },
          "deduped": false
        }
        """
        let reply = try JSONDecoder().decode(CodingReplyResponse.self, from: Data(replyJSON.utf8))
        XCTAssertEqual(reply.receipt?.requestId, "req_2")
        XCTAssertEqual(reply.deduped, false)
        XCTAssertEqual(reply.statusSummary, "Queued for coding session.")
    }

    func testPaseoSidebarProjectionOrdersPinnedRunningAndWaitingSessions() {
        let sessions = [
            SupervisorSessionBrief(id: "idle-old", project: "openAGI", title: "Old idle", state: "idle", lastActivityISO: "2026-12-06T01:00:00Z"),
            SupervisorSessionBrief(id: "idle-pinned", project: "openAGI", title: "Pinned thread", state: "idle", lastActivityISO: "2026-12-06T02:00:00Z"),
            SupervisorSessionBrief(id: "running-a", project: "openAGI", title: "Active build", state: "running", lastActivityISO: "2026-12-07T08:00:00Z"),
            SupervisorSessionBrief(id: "waiting-b", project: "buildbetter", title: "Needs decision", state: "idle", lastActivityISO: "2026-12-07T09:00:00Z"),
            SupervisorSessionBrief(id: "idle-recent", project: "openAGI", title: "Recent idle", state: "idle", lastActivityISO: "2026-12-07T07:00:00Z")
        ]
        let serialized = SupervisorChannelGrouping.serializePinnedKeys(["idle-pinned", "  ", "idle-pinned"])
        let pinned = SupervisorChannelGrouping.parsePinnedKeys(serialized)
        XCTAssertEqual(pinned, ["idle-pinned"])

        let active = SupervisorChannelGrouping.pinnedAndActiveSessions(
            from: sessions,
            pinnedKeys: pinned,
            openQuestionThreadKeys: ["waiting-b"],
            limit: 8
        )
        XCTAssertEqual(active.map(\.id), ["idle-pinned", "running-a", "waiting-b"])

        let openAGIChats = SupervisorChannelGrouping.projectAgentSessions(
            forProject: "openAGI",
            from: sessions,
            pinnedKeys: pinned,
            openQuestionThreadKeys: ["waiting-b"],
            limit: 3
        )
        XCTAssertEqual(openAGIChats.map(\.id), ["idle-pinned", "running-a", "idle-recent"])
    }

    func testCanonicalProjectDisplayNamesAndPinnedProjectSorting() {
        let sessions = [
            SupervisorSessionBrief(id: "s1", project: "buildbetter", title: "ZeroShot", state: "running"),
            SupervisorSessionBrief(id: "s2", project: "BuildBetter", title: "Staging MCP", state: "running"),
            SupervisorSessionBrief(id: "s3", project: "openagi", title: "Supervisor", state: "idle"),
            SupervisorSessionBrief(id: "s4", project: "seo", title: "Daily Audit", state: "idle")
        ]
        let items = [
            SupervisorDecisionItem(id: "d1", project: "buildbetter", headline: "Review PR")
        ]

        // Canonical display names collapse #buildbetter and #BuildBetter into one label
        // and honor hub-preferred casing like "openAGI".
        let displayMap = SupervisorChannelGrouping.canonicalProjectDisplayNames(
            preferred: ["openAGI"],
            items: items,
            sessions: sessions
        )
        XCTAssertEqual(displayMap["buildbetter"], "BuildBetter")
        XCTAssertEqual(displayMap["openagi"], "openAGI")
        XCTAssertEqual(
            SupervisorChannelGrouping.canonicalProjectDisplayName("buildbetter", displayMap: displayMap),
            "BuildBetter"
        )
        XCTAssertEqual(
            SupervisorChannelGrouping.canonicalProjectDisplayName("BuildBetter", displayMap: displayMap),
            "BuildBetter"
        )

        // Hub-pinned project ("seo") sorts ahead of unpinned projects even when
        // unpinned projects have waiting decisions and running chats.
        let channels = SupervisorChannelGrouping.projectChannels(
            from: items,
            sessions: sessions,
            pinnedProjects: ["SEO"],
            preferredDisplayNames: ["openAGI", "SEO"]
        )
        XCTAssertEqual(channels.map(\.displayName), ["# SEO", "# BuildBetter", "# openAGI"])
        XCTAssertEqual(channels.map(\.isPinned), [true, false, false])
    }

    func testPinnedAndActiveSessionsNeverCapsPinnedSessions() {
        var sessions: [SupervisorSessionBrief] = []
        var pinnedKeys: Set<String> = []
        for i in 1...12 {
            let id = String(format: "pinned-%02d", i)
            pinnedKeys.insert(id)
            sessions.append(
                SupervisorSessionBrief(
                    id: id,
                    project: "openAGI",
                    title: "Pinned \(i)",
                    state: "idle",
                    lastActivityISO: String(format: "2026-12-07T01:%02d:00Z", i)
                )
            )
        }
        for i in 1...10 {
            sessions.append(
                SupervisorSessionBrief(
                    id: String(format: "running-%02d", i),
                    project: "openAGI",
                    title: "Running \(i)",
                    state: "running",
                    lastActivityISO: String(format: "2026-12-07T02:%02d:00Z", i)
                )
            )
        }

        // Default limit (8) caps ONLY unpinned active sessions; all 12 pinned sessions remain visible.
        let result = SupervisorChannelGrouping.pinnedAndActiveSessions(
            from: sessions,
            pinnedKeys: pinnedKeys
        )
        let returnedPinned = result.filter { pinnedKeys.contains($0.id) }
        let returnedUnpinned = result.filter { !pinnedKeys.contains($0.id) }
        XCTAssertEqual(returnedPinned.count, 12, "all 12 pinned sessions must be returned with zero cap")
        XCTAssertEqual(returnedUnpinned.count, 8, "limit applies only to remaining unpinned running/waiting sessions")
        XCTAssertEqual(result.count, 20)
        XCTAssertTrue(result.prefix(12).allSatisfy { pinnedKeys.contains($0.id) }, "pinned sessions sort first")
    }

    func testProjectAgentSessionsAlwaysIncludesAllPinnedAndRunningAndDefaultsLimitTo20() {
        // 1. Default limit for remaining recent idle sessions is 20 (raised from 6).
        let manyIdle = (1...25).map { i in
            SupervisorSessionBrief(
                id: String(format: "idle-%02d", i),
                project: "openAGI",
                title: "Idle \(i)",
                state: "idle",
                lastActivityISO: String(format: "2026-12-07T03:%02d:00Z", i)
            )
        }
        let defaultSlice = SupervisorChannelGrouping.projectAgentSessions(
            forProject: "openAGI",
            from: manyIdle
        )
        XCTAssertEqual(defaultSlice.count, 20, "default limit should be 20, not 6")

        // 2. All pinned and actively running sessions are ALWAYS included even when exceeding limit.
        var mixed: [SupervisorSessionBrief] = []
        var pinnedKeys: Set<String> = []
        for i in 1...14 {
            let id = String(format: "p-%02d", i)
            pinnedKeys.insert(id)
            mixed.append(
                SupervisorSessionBrief(
                    id: id,
                    project: "openAGI",
                    title: "Pinned \(i)",
                    state: "idle",
                    lastActivityISO: String(format: "2026-12-07T01:%02d:00Z", i)
                )
            )
        }
        for i in 1...10 {
            mixed.append(
                SupervisorSessionBrief(
                    id: String(format: "r-%02d", i),
                    project: "openAGI",
                    title: "Running \(i)",
                    state: "running",
                    lastActivityISO: String(format: "2026-12-07T02:%02d:00Z", i)
                )
            )
        }
        for i in 1...5 {
            mixed.append(
                SupervisorSessionBrief(
                    id: String(format: "i-%02d", i),
                    project: "openAGI",
                    title: "Idle \(i)",
                    state: "idle",
                    lastActivityISO: String(format: "2026-12-07T00:%02d:00Z", i)
                )
            )
        }

        let uncapped = SupervisorChannelGrouping.projectAgentSessions(
            forProject: "openAGI",
            from: mixed,
            pinnedKeys: pinnedKeys
        )
        XCTAssertEqual(uncapped.count, 24, "all 14 pinned + 10 running sessions must be returned even above limit 20")
        XCTAssertTrue(uncapped.allSatisfy { pinnedKeys.contains($0.id) || $0.state == "running" })
    }
}
