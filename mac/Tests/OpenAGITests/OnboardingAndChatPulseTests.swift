import Foundation
import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

@MainActor
final class OnboardingAndChatPulseTests: XCTestCase {

  // MARK: - 1. SyncedSupervisorMessage decoding dispatchedAgents & live resolution

  func testSyncedSupervisorMessageDecodesDispatchedAgentsLeniently() throws {
    let json = """
    {
      "id": "msg_asst_1",
      "role": "assistant",
      "text": "Dispatched both agents to handle the UI and tests.",
      "at": "2026-12-08T05:00:00Z",
      "tools": [
        { "name": "fleet_send_message", "ok": true, "approval": false }
      ],
      "dispatchedAgents": [
        {
          "threadKey": "paseo:srv_1.ses_ui",
          "title": "Pure OLED UI polish",
          "project": "openAGI",
          "host": "spencer-mac",
          "action": "send_message",
          "state": "running",
          "at": "2026-12-08T05:00:00Z"
        },
        {
          "key": "codex:tests_02",
          "name": "Chat Pulse tests",
          "workspace": "openAGI",
          "status": "needs-human"
        },
        {
          "title": "missing threadKey should be skipped leniently"
        }
      ]
    }
    """

    let msg = try JSONDecoder().decode(SyncedSupervisorMessage.self, from: Data(json.utf8))
    XCTAssertEqual(msg.id, "msg_asst_1")
    XCTAssertEqual(msg.dispatchedAgents?.count, 2)
    XCTAssertEqual(msg.dispatchedAgents?[0].threadKey, "paseo:srv_1.ses_ui")
    XCTAssertEqual(msg.dispatchedAgents?[0].title, "Pure OLED UI polish")
    XCTAssertEqual(msg.dispatchedAgents?[0].project, "openAGI")
    XCTAssertEqual(msg.dispatchedAgents?[0].host, "spencer-mac")
    XCTAssertEqual(msg.dispatchedAgents?[0].action, "send_message")
    XCTAssertEqual(msg.dispatchedAgents?[0].state, "running")
    XCTAssertEqual(msg.dispatchedAgents?[0].at, "2026-12-08T05:00:00Z")
    XCTAssertEqual(msg.dispatchedAgents?[1].threadKey, "codex:tests_02")
    XCTAssertEqual(msg.dispatchedAgents?[1].title, "Chat Pulse tests")
    XCTAssertEqual(msg.dispatchedAgents?[1].state, "needs-human")

    // Live join against FleetThread overrides stale state & title cleanly.
    let now = ISO8601DateFormatter().date(from: "2026-12-08T05:04:00Z")!
    let liveThreadsJSON = """
    [
      {
        "key": "paseo:srv_1.ses_ui",
        "title": "Pure OLED UI polish",
        "project": "openAGI",
        "host": "spencer-mac",
        "state": "running",
        "lastActivityAt": "2026-12-08T05:00:00Z"
      },
      {
        "key": "codex:tests_02",
        "title": "Chat Pulse tests",
        "project": "openAGI",
        "state": "idle",
        "lastActivityAt": "2026-12-08T05:02:00Z"
      }
    ]
    """
    let liveThreads = try JSONDecoder().decode([FleetThread].self, from: Data(liveThreadsJSON.utf8))
    let resolved = SupervisorDispatchedAgentResolver.resolve(for: msg, threads: liveThreads, now: now)
    XCTAssertEqual(resolved.count, 2)
    XCTAssertEqual(resolved[0].status, .running)
    XCTAssertEqual(resolved[0].statusLine, "Running · 4m")
    XCTAssertEqual(resolved[1].status, .done)
    XCTAssertEqual(resolved[1].statusLine, "Done")
  }

  func testDispatchedAgentResolverExtractsLegacyThreadKeyFromMessageText() throws {
    let legacy = SyncedSupervisorMessage(
      id: "msg_old",
      role: "assistant",
      text: "Sent your follow-up to `paseo:srv_9.ses_alpha` so it finishes the PR.",
      at: "2026-12-08T05:00:00Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: nil,
      tools: [SyncedSupervisorToolCall(name: "fleet_send_message", ok: true, approval: false)]
    )
    let liveThreads = try JSONDecoder().decode(
      [FleetThread].self,
      from: Data(#"[{"key":"paseo:srv_9.ses_alpha","title":"PR Cleanup","project":"openAGI","state":"needs-human"}]"#.utf8)
    )
    let resolved = SupervisorDispatchedAgentResolver.resolve(for: legacy, threads: liveThreads)
    XCTAssertEqual(resolved.count, 1)
    XCTAssertEqual(resolved[0].threadKey, "paseo:srv_9.ses_alpha")
    XCTAssertEqual(resolved[0].title, "PR Cleanup")
    XCTAssertEqual(resolved[0].status, .needsYou)
  }

  // MARK: - 2. Unresponded "yes NN" Chat Pulse Calculation

  func testChatPulseDetectsOpenApprovalCodesAndClearsAnsweredOnes() {
    let messages: [SyncedSupervisorMessage] = [
      SyncedSupervisorMessage(
        id: "a1",
        role: "assistant",
        text: "Say 'yes 12' to Send to Defense Chronicles.\nSay 'yes 14' to Merge PR #534.",
        at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil
      ),
      SyncedSupervisorMessage(
        id: "u1",
        role: "user",
        text: "yes 12",
        at: nil, sourceName: "Mac", sourceNodeId: nil, attachments: nil
      ),
      SyncedSupervisorMessage(
        id: "a2",
        role: "assistant",
        text: "Sent! Also say 'yes 19' to Restart staging worker.",
        at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil
      )
    ]

    let open = SupervisorChatPulseCalculator.unrespondedApprovals(in: messages)
    XCTAssertEqual(open.map(\.code), ["14", "19"])
    XCTAssertEqual(open.map(\.messageId), ["a1", "a2"])

    // Replying "approve all" clears every currently open prompt.
    let afterApproveAll = messages + [
      SyncedSupervisorMessage(
        id: "u2",
        role: "user",
        text: "approve all",
        at: nil, sourceName: "Mac", sourceNodeId: nil, attachments: nil
      )
    ]
    XCTAssertTrue(SupervisorChatPulseCalculator.unrespondedApprovals(in: afterApproveAll).isEmpty)

    // A brand-new approval prompt after "approve all" is tracked freshly.
    let afterNewPrompt = afterApproveAll + [
      SyncedSupervisorMessage(
        id: "a3",
        role: "assistant",
        text: "Say 'yes 27' to Deploy build 42.",
        at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil
      )
    ]
    let finalOpen = SupervisorChatPulseCalculator.unrespondedApprovals(in: afterNewPrompt)
    XCTAssertEqual(finalOpen.map(\.code), ["27"])
    XCTAssertEqual(finalOpen.first?.messageId, "a3")
  }

  func testChatPulseCountsOnlyRunningAndWaitingDispatchedAgents() throws {
    let messages = [
      SyncedSupervisorMessage(
        id: "m1",
        role: "assistant",
        text: "Started 3 agents.",
        at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil,
        dispatchedAgents: [
          SyncedDispatchedAgent(threadKey: "paseo:a", title: "Alpha", state: "running"),
          SyncedDispatchedAgent(threadKey: "codex:b", title: "Beta", state: "needs-human"),
          SyncedDispatchedAgent(threadKey: "claude:c", title: "Gamma", state: "done")
        ]
      )
    ]
    let threads = try JSONDecoder().decode(
      [FleetThread].self,
      from: Data("""
      [
        {"key":"paseo:a","title":"Alpha","state":"running"},
        {"key":"codex:b","title":"Beta","state":"needs-human"},
        {"key":"claude:c","title":"Gamma","state":"idle"}
      ]
      """.utf8)
    )
    let pulse = SupervisorChatPulseCalculator.compute(messages: messages, threads: threads)
    XCTAssertEqual(pulse.workingAgents.map(\.agent.threadKey), ["paseo:a", "codex:b"])
    XCTAssertEqual(pulse.dispatchedAgents.map(\.agent.threadKey), ["paseo:a", "codex:b", "claude:c"])
  }

  // MARK: - 3. Scalable Queue Auto-Collapse Threshold

  func testScalableQueueAutoCollapseThresholdIsThreeOrMore() {
    XCTAssertEqual(SupervisorQueueTray.autoCollapseThreshold, 3)
    XCTAssertFalse(SupervisorQueueTray.shouldDefaultCollapsed(queuedCount: 0))
    XCTAssertFalse(SupervisorQueueTray.shouldDefaultCollapsed(queuedCount: 1))
    XCTAssertFalse(SupervisorQueueTray.shouldDefaultCollapsed(queuedCount: 2))
    XCTAssertTrue(SupervisorQueueTray.shouldDefaultCollapsed(queuedCount: 3))
    XCTAssertTrue(SupervisorQueueTray.shouldDefaultCollapsed(queuedCount: 10))
  }

  // MARK: - 4. All 6 Harness Sources in Import/Onboarding & Deep Search Merge

  func testAllSixHarnessSourcesRegisteredInImportAndOnboarding() {
    let expected = ["paseo", "codex", "claude", "conductor", "antigravity", "opencode"]
    XCTAssertEqual(CodingHarnessCatalog.allSourceIDs, expected)
    XCTAssertEqual(WorkspaceImportMigrationSheet.allSources.map(\.id), expected)

    // Verify lenient discovery parsing across all 6 sources + remote daemons.
    let discoverJSON = """
    {
      "harnesses": [
        {"id": "paseo", "detected": true, "sessionCount": 14},
        {"id": "codex", "detected": true, "sessionCount": 9},
        {"id": "claude-code", "detected": true, "sessionCount": 6},
        {"id": "conductor", "detected": false},
        {"id": "antigravity", "detected": true, "sessionCount": 3},
        {"id": "opencode", "detected": true, "sessionCount": 2}
      ],
      "remoteDaemons": [
        {"id": "node-linux", "name": "dev-box", "url": "http://100.64.0.2:43210", "status": "online"}
      ]
    }
    """
    let parsed = CodingHarnessCatalog.parseDiscoverResponse(Data(discoverJSON.utf8))
    XCTAssertEqual(parsed.harnesses["paseo"]?.detected, true)
    XCTAssertEqual(parsed.harnesses["paseo"]?.sessionCount, 14)
    XCTAssertEqual(parsed.harnesses["claude"]?.detected, true)
    XCTAssertEqual(parsed.harnesses["antigravity"]?.detected, true)
    XCTAssertEqual(parsed.harnesses["opencode"]?.detected, true)
    XCTAssertEqual(parsed.harnesses["conductor"]?.detected, false)
    XCTAssertEqual(parsed.remoteDaemons.count, 1)
    XCTAssertEqual(parsed.remoteDaemons[0].name, "dev-box")

    // Verify both onboarding modes (Personal Chat Agent & Coding Fleet Supervisor).
    XCTAssertEqual(OnboardingUseMode.allCases, [.personalChat, .fleetSupervisor])
    XCTAssertTrue(OnboardingUseMode.personalChat.title.contains("Personal Chat Agent"))
    XCTAssertTrue(OnboardingUseMode.personalChat.badge.contains("Hermes"))
    XCTAssertTrue(OnboardingUseMode.fleetSupervisor.title.contains("Coding Fleet Supervisor"))

    // Verify all 7 native model providers exist in onboarding.
    XCTAssertEqual(
      OnboardingModelProvider.allCases.map(\.rawValue),
      ["claude-cli", "codex-cli", "chatgpt", "anthropic", "openai", "local", "on-device"]
    )
  }

  func testDeepSearchMergesCanonicalCodingHitsWithFleetHits() throws {
    let fleetHits = [
      FleetSearchHit(key: "paseo:srv.live1", kind: "paseo", title: "Live Agent", live: true, state: "running")
    ]
    let codingJSON = """
    {
      "query": "oled",
      "hits": [
        {
          "eventId": "evt_1",
          "chatId": "chat_ag_1",
          "projectId": "prj_1",
          "hostNodeId": "local",
          "sourceKind": "antigravity",
          "archived": false,
          "role": "assistant",
          "snippet": "Shipped <mark>Pure OLED</mark> design tokens"
        },
        {
          "eventId": "evt_2",
          "chatId": "chat_oc_1",
          "projectId": "prj_1",
          "hostNodeId": "local",
          "sourceKind": "opencode",
          "archived": true,
          "role": "user",
          "snippet": "Check <mark>OLED</mark> contrast"
        }
      ]
    }
    """
    let codingResp = try JSONDecoder().decode(CodingSearchResponse.self, from: Data(codingJSON.utf8))
    let merged = FleetSearchRanking.mergeCodingHits(codingResp.hits, into: fleetHits)
    XCTAssertEqual(merged.count, 3)
    XCTAssertEqual(merged[1].key, "coding:chat_ag_1")
    XCTAssertEqual(merged[1].kind, "antigravity")
    XCTAssertEqual(merged[1].snippet, "Shipped Pure OLED design tokens")
    XCTAssertEqual(merged[2].key, "coding:chat_oc_1")
    XCTAssertEqual(merged[2].kind, "opencode")
    XCTAssertEqual(merged[2].state, "archived")
    XCTAssertEqual(FleetSearchRanking.sourceLabel(kind: "opencode", key: "coding:chat_oc_1"), "OpenCode")
    XCTAssertTrue(FleetSearchQuickAction.allCases.contains(.runOnboarding))
  }

  // MARK: - 5. Chat Pulse Jump-to-Message & Composer On Call Controls

  func testChatPulseJumpAnchorAndSearchFilterClearing() {
    XCTAssertEqual(
      SupervisorChatPulseCalculator.messageScrollAnchorID(for: "msg_42"),
      "supervisor-msg-msg_42"
    )
    let msg = SyncedSupervisorMessage(
      id: "msg_42",
      role: "assistant",
      text: "Say 'yes 20' to Start new Paseo session in BuildBetter.",
      at: "2026-12-08T01:00:00Z",
      sourceName: "Supervisor",
      sourceNodeId: nil,
      attachments: []
    )
    XCTAssertFalse(SupervisorChatPulseCalculator.shouldClearSearchForJump(searchQuery: "", message: msg))
    XCTAssertFalse(SupervisorChatPulseCalculator.shouldClearSearchForJump(searchQuery: "   ", message: msg))
    XCTAssertFalse(SupervisorChatPulseCalculator.shouldClearSearchForJump(searchQuery: "BuildBetter", message: msg))
    XCTAssertTrue(SupervisorChatPulseCalculator.shouldClearSearchForJump(searchQuery: "unrelated-query", message: msg))
    XCTAssertTrue(SupervisorChatPulseCalculator.shouldClearSearchForJump(searchQuery: "anything", message: nil))
  }

  func testOnCallTrayStaysHiddenWhenIdleAndComposerButtonHelpReflectsState() {
    XCTAssertFalse(SupervisorActiveOnCallTray.shouldShowTray(enabled: false, voiceActive: false))
    XCTAssertTrue(SupervisorActiveOnCallTray.shouldShowTray(enabled: true, voiceActive: false))
    XCTAssertTrue(SupervisorActiveOnCallTray.shouldShowTray(enabled: false, voiceActive: true))

    XCTAssertTrue(
      SupervisorOnCallComposerButton.helpText(enabled: false, status: "Off")
        .contains("Start On Call")
    )
    XCTAssertTrue(
      SupervisorOnCallComposerButton.helpText(enabled: true, status: "Standby")
        .contains("Standby")
    )
  }
}
