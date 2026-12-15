import XCTest
@testable import OpenAGI

final class WorkspaceProtocolTests: XCTestCase {
    func testHubChoicesAreBoundToTheChatTransport() throws {
        let body = #"""
        {"preference":"openai","active":{"provider":"openai","model":"gpt-next"},
         "providers":{"openai":{"configured":true,"source":"proxy","models":["gpt-next","gpt-next"]},
                      "anthropic":{"configured":true,"source":"proxy","models":[],"issue":"authorization"}}}
        """#
        let settings = try JSONDecoder().decode(ModelSettings.self, from: Data(body.utf8))
        let lb = #"{"providers":[{"id":"claude","models":["wrong-host"]}]}"#
        let fleet = try JSONDecoder().decode(LoadBalancerStatus.self, from: Data(lb.utf8))
        XCTAssertEqual(LiveModelCatalog.choices(settings.providers.openai, in: fleet, pool: "codex"), ["gpt-next"])
        XCTAssertEqual(LiveModelCatalog.choices(settings.providers.anthropic, in: fleet, pool: "claude"), [])
        XCTAssertEqual(LiveModelCatalog.choices(nil, in: fleet, pool: "claude"), ["wrong-host"])
        let update = LiveModelCatalog.settingsUpdate(for: "gpt-next", pool: "codex", source: settings.providers.openai.source)
        XCTAssertEqual(update?.modelSource, "proxy")
        XCTAssertEqual(update?.openaiModel, "gpt-next")
    }

    func testOnlyScheduledEnvelopesGetOneLine() {
        let event = "Schedule \"Watch\" fired (id=abc123, run=xyz-87).\nDetails"
        XCTAssertEqual(ScheduledMessageDisplay.label(event), "Scheduled run · Watch")
        XCTAssertEqual(ScheduledMessageDisplay.label("<paseo-system>\n" + event + "\n</paseo-system>"), "Scheduled run · Watch")
        XCTAssertNil(ScheduledMessageDisplay.label("Please fix this:\n" + event))
        XCTAssertNil(ScheduledMessageDisplay.label("Schedule \"Watch\" for tomorrow."))
    }

    func testFallbackUpdatesDistinguishNoChangeFromExplicitOff() throws {
        let choices: [String?] = [nil, "none", "openai", "anthropic"]
        for choice in choices {
            let data = try JSONEncoder().encode(ModelSettingsUpdate(preference: "codex-cli", apiFallback: choice))
            let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
            XCTAssertEqual(fields["apiFallback"], choice)
            XCTAssertEqual(fields["preference"], "codex-cli")
        }
    }

    func testModelSettingsDecodesWhatTheDaemonSends() throws {
        let json = """
        {"preference":"auto","active":{"provider":"anthropic","model":"claude-sonnet-4-6","offlineFallback":true,"fallbacks":["openai"]},
         "providers":{"anthropic":{"configured":true,"model":null},"openai":{"configured":false,"model":"gpt-5"},
                      "onDevice":{"available":true,"connected":false},
                      "claudeCli":{"available":true,"model":"claude-sonnet-4-6"},
                      "codexCli":{"available":true,"model":"gpt-5.4"}}}
        """
        let settings = try ProtocolDecoder.json.decode(ModelSettings.self, from: Data(json.utf8))
        XCTAssertEqual(settings.active.provider, "anthropic")
        XCTAssertEqual(settings.active.fallbacks, ["openai"])
        XCTAssertEqual(settings.active.offlineFallback, true)
        XCTAssertTrue(settings.providers.anthropic.configured)
        XCTAssertEqual(settings.providers.claudeCli?.available, true)
        XCTAssertEqual(settings.providers.codexCli?.model, "gpt-5.4")
        XCTAssertNil(settings.providers.chatgpt)
        XCTAssertTrue(settings.hasUsableCloudModel)
    }

    func testSubscriptionCatalogAndSavedModelReadback() throws {
        let json = """
        {"preference":"codex-cli","active":{"provider":"codex-cli","model":"gpt-future"},
         "providers":{"anthropic":{"configured":false},"openai":{"configured":false},
          "claudeCli":{"available":true,"model":"opus"},
          "codexCli":{"available":true,"model":"pinned","models":[
            {"id":"auto"},{"id":"gpt-future","label":"Future"},null,{"id":1},{"id":"gpt-future"}]}}}
        """
        let saved = try ProtocolDecoder.json.decode(ModelSettings.self, from: Data(json.utf8))
        let codex = try XCTUnwrap(saved.providers.codexCli)
        let choices = codex.choices(defaultID: "auto", defaultLabel: "Default")
        XCTAssertEqual(choices.map(\.id), ["auto", "gpt-future", "pinned"])
        XCTAssertEqual(choices[1].label, "Future")
        let claude = try XCTUnwrap(saved.providers.claudeCli)
        XCTAssertEqual(claude.choices(defaultID: "default", defaultLabel: "Default").map(\.id), ["default", "opus"])
        let request = ModelSettingsUpdate(preference: "codex-cli", codexCliModel: "gpt-future")
        XCTAssertEqual(request.unconfirmedSelection(in: saved), "gpt-future")
        XCTAssertNil(ModelSettingsUpdate(preference: "codex-cli", codexCliModel: "pinned").unconfirmedSelection(in: saved))
        let refused = #"{"catalogIssue":"authorization","providers":[]}"#
        let status = try ProtocolDecoder.json.decode(LoadBalancerStatus.self, from: Data(refused.utf8))
        XCTAssertEqual(status.catalogIssue, "authorization")
        XCTAssertTrue(LiveModelCatalog.models(in: status, for: "codex").isEmpty)
    }

    func testLiveLoadBalancerModelsAreAvailableToTheModelPicker() throws {
        let json = """
        {"ok":true,"providers":[
          {"id":"codex","label":"Codex","activeAccounts":4,"totalAccounts":4,"availableModels":2,"models":["gpt-6.3-astra","gpt-6.3-astra"]},
          {"id":"antigravity","label":"Antigravity","activeAccounts":0,"totalAccounts":1,"availableModels":1,"models":["gemini-4-neon"],"status":"exhausted"}
        ]}
        """
        let status = try ProtocolDecoder.json.decode(LoadBalancerStatus.self, from: Data(json.utf8))
        XCTAssertEqual(LiveModelCatalog.models(in: status, for: "codex-cli"), ["gpt-6.3-astra"])
        XCTAssertEqual(LiveModelCatalog.label(for: "gpt-6.3-astra"), "GPT-6.3 Astra")
        XCTAssertEqual(LiveModelCatalog.pool(in: status, for: "antigravity")?.normalizedStatus, "exhausted")

        let claudeUpdate = try XCTUnwrap(LiveModelCatalog.settingsUpdate(for: "claude-opus-5-5", pool: "claude"))
        XCTAssertEqual(claudeUpdate.preference, "anthropic")
        XCTAssertEqual(claudeUpdate.anthropicModel, "claude-opus-5-5")
        let codexUpdate = try XCTUnwrap(LiveModelCatalog.settingsUpdate(for: "gpt-6.3-astra", pool: "codex"))
        XCTAssertEqual(codexUpdate.preference, "openai")
        XCTAssertEqual(codexUpdate.openaiModel, "gpt-6.3-astra")
        XCTAssertNil(LiveModelCatalog.settingsUpdate(for: "gemini-4-neon", pool: "antigravity"))

        let update = try ProtocolDecoder.jsonEncoder.encode(ModelSettingsUpdate(
            preference: "codex-cli", codexCliModel: "gpt-6.3-astra"))
        let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: update) as? [String: String])
        XCTAssertEqual(fields["codexCliModel"], "gpt-6.3-astra")
    }

    func testOnboardingRequiresTheActiveCloudProviderToBeConfigured() {
        let configured = ModelSettings.KeyProvider(configured: true, model: nil)
        let missing = ModelSettings.KeyProvider(configured: false, model: nil)
        func settings(_ provider: String?, anthropic: ModelSettings.KeyProvider = .init(configured: false, model: nil),
                      openai: ModelSettings.KeyProvider = .init(configured: false, model: nil),
                      signedIn: Bool? = nil,
                      claudeCli: ModelSettings.CliProvider? = nil,
                      codexCli: ModelSettings.CliProvider? = nil) -> ModelSettings {
            ModelSettings(preference: "auto", active: .init(provider: provider, model: nil, offlineFallback: false),
                          providers: .init(anthropic: anthropic, openai: openai, onDevice: nil,
                                           chatgpt: signedIn.map { .init(signedIn: $0, email: nil) },
                                           claudeCli: claudeCli, codexCli: codexCli))
        }
        XCTAssertTrue(settings("openai", openai: configured).hasUsableCloudModel)
        XCTAssertTrue(settings("chatgpt", signedIn: true).hasUsableCloudModel)
        XCTAssertTrue(settings("claude-cli", claudeCli: .init(available: true)).hasUsableCloudModel)
        XCTAssertTrue(settings("codex-cli", codexCli: .init(available: true)).hasUsableCloudModel)
        XCTAssertTrue(settings("codex-cli").active.usesCodexPlan)
        XCTAssertTrue(settings("chatgpt").active.usesCodexPlan)
        XCTAssertFalse(settings("openai", codexCli: .init(available: true)).active.usesCodexPlan)
        XCTAssertFalse(settings("claude-cli", claudeCli: .init(available: false)).hasUsableCloudModel)
        XCTAssertFalse(settings("anthropic", anthropic: missing, openai: configured).hasUsableCloudModel)
        XCTAssertFalse(settings("openai", anthropic: configured).hasUsableCloudModel)
        XCTAssertFalse(settings("chatgpt", signedIn: false).hasUsableCloudModel)
        XCTAssertFalse(settings("chatgpt").hasUsableCloudModel)
        XCTAssertFalse(settings("on-device", openai: configured).hasUsableCloudModel)
        XCTAssertFalse(settings("none").hasUsableCloudModel)
        XCTAssertFalse(settings(nil).hasUsableCloudModel)
    }

    func testUpdateOmitsUnsetFields() throws {
        let data = try ProtocolDecoder.jsonEncoder.encode(ModelSettingsUpdate(preference: "openai", openaiKey: "sk-1"))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["preference", "openaiKey"])
    }

    func testScheduleLabels() throws {
        func job(_ extra: String) throws -> ScheduledJob {
            try ProtocolDecoder.json.decode(ScheduledJob.self, from: Data(#"{"id":"j","name":"J","enabled":true\#(extra)}"#.utf8))
        }
        XCTAssertEqual(try job(#","dailyAt":"08:00""#).scheduleLabel, "Daily at 08:00")
        XCTAssertEqual(try job(#","intervalMs":900000"#).scheduleLabel, "Every 15 min")
        XCTAssertEqual(try job(#","intervalMs":3600000"#).scheduleLabel, "Every hour")
        XCTAssertEqual(try job(#","intervalMs":21600000"#).scheduleLabel, "Every 6 hours")
        XCTAssertEqual(try job("").scheduleLabel, "On demand")
    }

    func testSkillNameSlug() {
        XCTAssertEqual(SkillName.slug("Plan My Week!"), "plan-my-week")
        XCTAssertEqual(SkillName.slug("  --grocery__list-- "), "grocery-list")
        XCTAssertEqual(SkillName.slug("!!!"), "")
    }

    func testSupervisorCardDecodesSuggestionPlan() throws {
        let json = """
        {
          "id": "card:fq_1",
          "questionId": "fq_1",
          "kind": "suggestion",
          "headline": "Needs owner answer before acting",
          "options": ["Answer question", "Review plan", "Not now", "Never"],
          "plan": {
            "remedy": "clarification",
            "label": "Clarify retry backoff",
            "nextAction": "Should automated retries cap backoff at 60s?",
            "acceptance": "Cap retry delay at 60s."
          }
        }
        """
        let card = try ProtocolDecoder.json.decode(SupervisorCard.self, from: Data(json.utf8))
        XCTAssertEqual(card.plan?.remedy, "clarification")
        XCTAssertEqual(card.plan?.label, "Clarify retry backoff")
        XCTAssertEqual(card.plan?.nextAction, "Should automated retries cap backoff at 60s?")
        XCTAssertEqual(card.plan?.acceptance, "Cap retry delay at 60s.")
    }

    func testBudgetProtocolAndExceededDetection() throws {
        let json = """
        {"today":"2026-11-21","timeZone":"America/Los_Angeles","dailyUsdLimit":10,"bonusUsdToday":10,"effectiveLimitUsd":20,
         "spentUsd":10.42,"remainingUsd":9.58,"exceeded":false,"calls":38}
        """
        let status = try ProtocolDecoder.json.decode(BudgetStatus.self, from: Data(json.utf8))
        XCTAssertEqual(status.effectiveLimit, 20)
        XCTAssertEqual(status.timeZone, "America/Los_Angeles")
        XCTAssertFalse(status.isExceeded)

        let encoded = try ProtocolDecoder.jsonEncoder.encode(BudgetUpdate(addUsdToday: 10))
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(Set(body.keys), ["addUsdToday"])
        XCTAssertEqual(body["addUsdToday"] as? Double, 10)

        let hit = ChatMessage(role: .assistant, text: "I couldn't complete that request: Daily budget exceeded")
        let normal = ChatMessage(role: .assistant, text: "All tests passed.")
        let userLine = ChatMessage(role: .user, text: "Daily budget exceeded?")
        XCTAssertTrue(BudgetLimitPrompt.isBudgetExceeded(hit))
        XCTAssertFalse(ChatRetry.showsGenericRetry(hit))
        let request = ChatMessage(role: .user, text: "Check the build")
        XCTAssertEqual(ChatRetry.budgetResend(failedID: hit.id, in: [request, hit]),
                       .send(text: request.text, attachments: []))
        XCTAssertFalse(BudgetLimitPrompt.isBudgetExceeded(normal))
        XCTAssertFalse(BudgetLimitPrompt.isBudgetExceeded(userLine))
    }

    func testBudgetClientSendsTimeZoneAndDetectsOlderMainViaHeartbeat() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        let client = DaemonClient(
            server: URL(string: "http://mac.tail1234.ts.net:43210")!,
            nodeID: "mobile:peri",
            token: String(repeating: "m", count: 43),
            session: URLSession(configuration: config)
        )

        var seenTimeZoneHeader: String?
        StubProtocol.handler = { request in
            if request.url?.path == "/budget" {
                seenTimeZoneHeader = request.value(forHTTPHeaderField: "X-OpenAGI-Timezone")
                return (
                    HTTPURLResponse(url: request.url!, statusCode: 502, httpVersion: nil, headerFields: nil)!,
                    Data(#"{"error":"main-pairing-required","message":"Older main rejected route."}"#.utf8)
                )
            }
            if request.url?.path == "/nodes/heartbeat" {
                return (
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                    Data(#"{"ok":true}"#.utf8)
                )
            }
            return (HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!, Data())
        }

        do {
            _ = try await client.budget()
            XCTFail("Expected .notFound when older main rejects /budget while heartbeat is healthy")
        } catch let error as DaemonError {
            XCTAssertEqual(error, .notFound)
            XCTAssertEqual(BudgetSettingsErrorCopy.title(for: error), "Server update needed")
            XCTAssertTrue(BudgetSettingsErrorCopy.loadMessage(for: error).contains("Update OpenAGI"))
            XCTAssertTrue(BudgetSettingsErrorCopy.saveMessage(for: error).contains("Update OpenAGI"))
        }
        XCTAssertEqual(seenTimeZoneHeader, TimeZone.current.identifier)
    }

    func testFleetWatchdogDecodingAndBadges() throws {
        let json = """
        {
          "key": "paseo:srv_1.504212e5",
          "title": "Staging QA Report Analysis",
          "agentStatus": "stalled",
          "state": "stopped",
          "watchdog": {
            "phase": "stalled",
            "expectedMinutes": 15,
            "silentMinutes": 930,
            "checkInDueAt": "2026-11-20T17:15:00.000Z",
            "overdue": true,
            "overdueMinutes": 915,
            "severelyStuck": true,
            "status": "stuck",
            "diagnosis": {
              "kind": "silent-turn",
              "label": "silent 15h with no progress",
              "resolution": "auto-nudge"
            }
          }
        }
        """
        let thread = try ProtocolDecoder.json.decode(FleetThread.self, from: Data(json.utf8))
        XCTAssertEqual(thread.watchdog?.severelyStuck, true)
        XCTAssertEqual(thread.watchdog?.isAlert, true)
        XCTAssertEqual(thread.watchdog?.badgeText, "Stuck 15h · silent 15h with no progress")

        let overdue = FleetWatchdog(expectedMinutes: 25, silentMinutes: 35, overdue: true, overdueMinutes: 10, severelyStuck: false, status: "overdue")
        XCTAssertEqual(overdue.badgeText, "Check-in overdue +10m")
        XCTAssertTrue(overdue.isAlert)
    }
}
