import Foundation
import XCTest
@testable import OpenAGI

final class FleetSessionSettingsTests: XCTestCase {
    private func client() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return DaemonClient(
            server: URL(string: "http://mac.tail1234.ts.net:43210")!,
            nodeID: "mobile:abc",
            token: String(repeating: "s", count: 43),
            session: URLSession(configuration: config)
        )
    }

    func testDecodesPaseoSessionSettingsResponseLeniently() throws {
        let json = #"""
        {
          "settings": {
            "status": "ready",
            "provider": "openai/codex",
            "serverId": "srv_main",
            "agentId": "agt_123",
            "targetFingerprint": "fp-abc-123",
            "authoritative": true,
            "current": {
              "model": "openai/gpt-5.4",
              "reasoningEffort": "high",
              "permissions": "full-access",
              "serviceTier": "fast"
            },
            "supported": {
              "model": [
                {
                  "id": "openai/gpt-5.4",
                  "label": "GPT-5.4",
                  "selectable": true,
                  "thinkingOptions": [
                    { "id": "low", "label": "Low" },
                    { "id": "medium", "label": "Medium" },
                    { "id": "high", "label": "High" }
                  ]
                },
                {
                  "id": "anthropic/claude-opus-4-6",
                  "label": "Claude Opus 4.6"
                }
              ],
              "reasoningEffort": [
                { "id": "low", "label": "Low" },
                { "id": "medium", "label": "Medium" },
                { "id": "high", "label": "High" }
              ],
              "permissions": [
                { "id": "full-access", "label": "Full Access" },
                { "id": "auto", "label": "Auto" },
                { "id": "ask", "label": "Ask" },
                { "id": "plan", "label": "Plan" }
              ],
              "serviceTier": []
            },
            "unavailable": {
              "serviceTier": "Not exposed by host."
            },
            "pendingPermissionCount": 0,
            "takesEffect": "The next turn uses the confirmed settings."
          }
        }
        """#

        let decoded = try ProtocolDecoder.json.decode(FleetSessionSettingsResponse.self, from: Data(json.utf8))
        let settings = try XCTUnwrap(decoded.settings)
        XCTAssertEqual(settings.status, "ready")
        XCTAssertTrue(settings.canMutate)
        XCTAssertEqual(settings.targetFingerprint, "fp-abc-123")
        XCTAssertEqual(settings.current.model, "openai/gpt-5.4")
        XCTAssertEqual(settings.current.reasoningEffort, "high")
        XCTAssertEqual(settings.current.permissions, "full-access")
        XCTAssertEqual(settings.supported.model.count, 2)
        XCTAssertEqual(settings.supported.model[0].thinkingOptions.count, 3)
        XCTAssertEqual(settings.supported.reasoningEffort.map(\.id), ["low", "medium", "high"])
        XCTAssertEqual(settings.supported.permissions.map(\.id), ["full-access", "auto", "ask", "plan"])
        XCTAssertEqual(settings.unavailable["serviceTier"], "Not exposed by host.")
    }

    func testBusyAndPendingStatesDisableMutation() throws {
        let busyJSON = #"{"settings":{"status":"busy","pendingPermissionCount":0}}"#
        let busy = try XCTUnwrap(try ProtocolDecoder.json.decode(FleetSessionSettingsResponse.self, from: Data(busyJSON.utf8)).settings)
        XCTAssertTrue(busy.isBusy)
        XCTAssertFalse(busy.canMutate)

        let pendingJSON = #"{"settings":{"status":"ready","pendingPermissionCount":2}}"#
        let pending = try XCTUnwrap(try ProtocolDecoder.json.decode(FleetSessionSettingsResponse.self, from: Data(pendingJSON.utf8)).settings)
        XCTAssertTrue(pending.hasPendingPermissions)
        XCTAssertFalse(pending.canMutate)
    }

    func testFormatsModelEffortAndPermissionLabels() {
        let modelChoices = [
            FleetSessionSettingChoice(id: "openai/gpt-5.4", label: "GPT-5.4")
        ]
        XCTAssertEqual(FleetSessionSettingsFormat.shortModelLabel("openai/gpt-5.4", choices: modelChoices), "GPT-5.4")
        XCTAssertEqual(FleetSessionSettingsFormat.shortModelLabel("anthropic/claude-sonnet-4-6"), "sonnet-4-6")
        XCTAssertEqual(FleetSessionSettingsFormat.shortModelLabel(nil), "Model")

        XCTAssertEqual(FleetSessionSettingsFormat.effortLabel("low"), "Low")
        XCTAssertEqual(FleetSessionSettingsFormat.effortLabel("medium"), "Medium")
        XCTAssertEqual(FleetSessionSettingsFormat.effortLabel("high"), "High")
        XCTAssertEqual(FleetSessionSettingsFormat.effortLabel("xhigh"), "High+")
        XCTAssertEqual(FleetSessionSettingsFormat.effortLabel(nil), "Effort")

        XCTAssertEqual(FleetSessionSettingsFormat.permissionLabel("full-access"), "Full access")
        XCTAssertEqual(FleetSessionSettingsFormat.permissionLabel("bypassPermissions"), "Full access")
        XCTAssertEqual(FleetSessionSettingsFormat.permissionLabel("acceptEdits"), "Auto")
        XCTAssertEqual(FleetSessionSettingsFormat.permissionLabel("auto"), "Auto")
        XCTAssertEqual(FleetSessionSettingsFormat.permissionLabel("default"), "Ask")
        XCTAssertEqual(FleetSessionSettingsFormat.permissionLabel("ask"), "Ask")
        XCTAssertEqual(FleetSessionSettingsFormat.permissionLabel("plan"), "Plan")
        XCTAssertEqual(FleetSessionSettingsFormat.permissionSymbol("full-access"), "lock.open")
        XCTAssertEqual(FleetSessionSettingsFormat.permissionSymbol("plan"), "map")
    }

    func testDaemonClientFetchesAndUpdatesThreadSettings() async throws {
        StubProtocol.handler = { request in
            (
                HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                Data(#"{"settings":{"status":"ready","targetFingerprint":"fp-1","current":{"model":"gpt-5.4","reasoningEffort":"medium","permissions":"auto"},"supported":{"model":[{"id":"gpt-5.4","label":"GPT-5.4"}],"reasoningEffort":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High"}],"permissions":[{"id":"full-access","label":"Full Access"},{"id":"auto","label":"Auto"}]}},"detail":"The next turn uses the confirmed settings."}"#.utf8)
            )
        }

        let fetched = try await client().fleetThreadSettings(key: "paseo:host.agent1")
        XCTAssertEqual(fetched.current.model, "gpt-5.4")
        let getReq = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(getReq.httpMethod, "GET")
        XCTAssertEqual(getReq.url?.path, "/fleet/api/threads/paseo:host.agent1/settings")

        var capturedBody = Data()
        StubProtocol.handler = { request in
            if let body = request.httpBody {
                capturedBody = body
            } else if let stream = request.httpBodyStream {
                stream.open()
                defer { stream.close() }
                var buffer = [UInt8](repeating: 0, count: 1024)
                while stream.hasBytesAvailable {
                    let count = stream.read(&buffer, maxLength: buffer.count)
                    if count > 0 { capturedBody.append(buffer, count: count) } else { break }
                }
            }
            return (
                HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                Data(#"{"settings":{"status":"ready","targetFingerprint":"fp-2","current":{"model":"gpt-5.4","reasoningEffort":"high","permissions":"full-access"}},"detail":"Updated"}"#.utf8)
            )
        }

        let updated = try await client().fleetUpdateThreadSettings(
            key: "paseo:host.agent1",
            update: FleetSessionSettingsUpdate(
                reasoningEffort: "high",
                permissions: "full-access",
                targetFingerprint: "fp-1"
            )
        )
        XCTAssertEqual(updated.settings?.current.reasoningEffort, "high")
        XCTAssertEqual(updated.detail, "Updated")
        let postReq = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(postReq.httpMethod, "POST")
        XCTAssertEqual(postReq.url?.path, "/fleet/api/threads/paseo:host.agent1/settings")
        let bodyObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: capturedBody) as? [String: Any])
        XCTAssertEqual(bodyObj["confirmed"] as? Bool, true)
        XCTAssertEqual(bodyObj["targetFingerprint"] as? String, "fp-1")
        XCTAssertEqual(bodyObj["reasoningEffort"] as? String, "high")
        XCTAssertEqual(bodyObj["permissions"] as? String, "full-access")
    }

    func testRejectsInvalidThreadKeysForSettings() async {
        for badKey in ["paseo:../escape", "unknown:abc", "codex:foo?bar=1"] {
            do {
                _ = try await client().fleetThreadSettings(key: badKey)
                XCTFail("Expected invalidThreadKey for \(badKey)")
            } catch let err as DaemonError {
                XCTAssertEqual(err, .invalidThreadKey)
            } catch {
                XCTFail("Unexpected error: \(error)")
            }
        }
    }

    func testIsValidFleetThreadKeyMatchesServerContractIncludingCodingAndWorkbench() {
        for valid in [
            "coding:chat_01a276cf-b2a7-7000-a8c1-d507c6876d8a",
            "workbench:wb_123",
            "paseo:srv_abc.agent-1",
            "codex:abc",
            "claude:abc",
            "conductor:abc",
            "antigravity:abc"
        ] {
            XCTAssertTrue(DaemonClient.isValidFleetThreadKey(valid), "Expected valid: \(valid)")
        }
        for invalid in ["unknown:abc", "coding:bad/path", "paseo:../escape", "codex:foo?bar=1", ""] {
            XCTAssertFalse(DaemonClient.isValidFleetThreadKey(invalid), "Expected invalid: \(invalid)")
        }
    }

    func testDecodesRetryableCatalogErrorOnSessionSettings() throws {
        let json = #"{"settings":{"status":"ready","catalogError":"Provider snapshot timed out.","retryable":true,"unavailable":{"model":"Couldn't load selectable models. Retry to try again."}}}"#
        let decoded = try ProtocolDecoder.json.decode(FleetSessionSettingsResponse.self, from: Data(json.utf8))
        let settings = try XCTUnwrap(decoded.settings)
        XCTAssertEqual(settings.retryable, true)
        XCTAssertEqual(settings.catalogError, "Provider snapshot timed out.")
    }

    func testCompactThreadRowPresentationProducesCrispTwoLineOutput() {
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let blockedThread = FleetThread(
            key: "paseo:srv.a1",
            kind: "paseo",
            title: "Fix Duo two-pane scroll",
            project: "openAGI",
            workspace: "openAGI-duo",
            state: "needs-human",
            health: "red",
            reason: "Waiting for approval on iOS build",
            lastActivityAt: now.addingTimeInterval(-9 * 60),
            live: true,
            actorLabel: "paseo",
            labels: ["state=blocked", "agent=paseo"]
        )

        let blockedRow = CompactThreadRowPresentation.make(thread: blockedThread, now: now)
        XCTAssertEqual(blockedRow.title, "openAGI-duo")
        XCTAssertEqual(blockedRow.relativeTime, "9m")
        XCTAssertEqual(blockedRow.subtitle, "openAGI · Waiting for approval on iOS build")
        XCTAssertEqual(blockedRow.attentionPill, .init(label: "Needs you", tone: .alert))
        XCTAssertFalse(blockedRow.subtitle.contains("state ="))
        XCTAssertFalse(blockedRow.subtitle.contains("agent ="))
        XCTAssertFalse(blockedRow.subtitle.contains("Quiet check"))

        let runningThread = FleetThread(
            key: "paseo:srv.a2",
            kind: "paseo",
            title: "Run simulator build",
            project: "openAGI",
            workspace: "openAGI",
            state: "running",
            health: "green",
            lastActivityAt: now.addingTimeInterval(-2 * 60),
            live: true
        )
        let runningRow = CompactThreadRowPresentation.make(thread: runningThread, now: now)
        XCTAssertEqual(runningRow.relativeTime, "2m")
        XCTAssertNil(runningRow.attentionPill)
    }

    func testWorkspaceSiblingThreadsGroupsSameProjectAndOrdersRunningFirst() {
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let active = FleetThread(
            key: "paseo:srv.1",
            title: "Agent A",
            project: "openAGI",
            workspace: "openAGI",
            state: "idle-no-pr",
            lastActivityAt: now.addingTimeInterval(-300),
            live: false
        )
        let siblingRunning = FleetThread(
            key: "paseo:srv.2",
            title: "Agent B",
            project: "openAGI",
            workspace: "openAGI",
            state: "running",
            lastActivityAt: now.addingTimeInterval(-60),
            live: true
        )
        let otherProject = FleetThread(
            key: "paseo:srv.3",
            title: "Other",
            project: "marketing",
            workspace: "marketing",
            state: "running",
            lastActivityAt: now,
            live: true
        )

        let resolved = WorkspaceSiblingThreads.resolve(
            for: active,
            allThreads: [active, siblingRunning, otherProject]
        )
        XCTAssertEqual(resolved.workspaceLabel, "openAGI")
        XCTAssertEqual(resolved.siblings.map(\.key), ["paseo:srv.2", "paseo:srv.1"])
    }

    func testCodingImportSourcesIncludesConductorAlongsidePaseoCodexClaude() {
        XCTAssertEqual(
            CodingImportSources.selected(paseo: true, conductor: true, codex: true, claude: true),
            ["paseo", "conductor", "codex", "claude"]
        )
        XCTAssertEqual(
            CodingImportSources.selected(paseo: true, conductor: false, codex: false, claude: true),
            ["paseo", "claude"]
        )
    }
}
