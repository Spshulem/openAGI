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
}
