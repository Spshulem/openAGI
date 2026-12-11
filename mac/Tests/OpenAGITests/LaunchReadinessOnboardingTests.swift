import Foundation
import XCTest
@testable import OpenAGI

@MainActor
final class LaunchReadinessOnboardingTests: XCTestCase {

  // MARK: - 1. buildSetupPayload enables Fleet for Supervisor mode & includes owner name

  func testBuildSetupPayloadEnablesFleetForSupervisorModeAndIncludesOwnerName() {
    let vm = WorkspaceOnboardingViewModel(
      baseURL: URL(string: "http://127.0.0.1:43210")!,
      tokenProvider: { "test-token" },
      defaultOwnerName: "  Spencer Shulem  "
    )
    vm.selectedMode = .fleetSupervisor
    vm.selectedProvider = .claudeCli
    vm.wordOfModelEnabled = true

    let payload = vm.buildSetupPayload()
    XCTAssertEqual(payload["setupModel"] as? Bool, true)
    XCTAssertEqual(payload["OPENAGI_PROVIDER"] as? String, "claude-cli")
    XCTAssertEqual(payload["OPENAGI_WORD_OF_MODEL"] as? String, "1")
    XCTAssertEqual(payload["OPENAGI_FLEET_SUPERVISOR"] as? String, "1")
    XCTAssertEqual(payload["OPENAGI_FLEET_PASEO"] as? String, "1")
    XCTAssertEqual(payload["OPENAGI_OWNER_NAME"] as? String, "Spencer Shulem")
    XCTAssertNil(payload["ANTHROPIC_API_KEY"])
    XCTAssertNil(payload["OPENAI_API_KEY"])

    // Personal Chat mode should not force Fleet Supervisor flags on.
    vm.selectedMode = .personalChat
    vm.ownerNameDraft = "   "
    let personalPayload = vm.buildSetupPayload()
    XCTAssertNil(personalPayload["OPENAGI_FLEET_SUPERVISOR"])
    XCTAssertNil(personalPayload["OPENAGI_FLEET_PASEO"])
    XCTAssertNil(personalPayload["OPENAGI_OWNER_NAME"])
  }

  // MARK: - 2. Zero-API-key CLI / Subscription / Local provider payloads & CLI login commands

  func testBuildSetupPayloadForCLISubscriptionAndLocalProviders() {
    let vm = WorkspaceOnboardingViewModel(
      baseURL: URL(string: "http://127.0.0.1:43210")!,
      tokenProvider: { nil },
      defaultOwnerName: "Alex Rivera"
    )
    vm.selectedMode = .fleetSupervisor

    // Claude Code CLI ($0 API key)
    vm.selectedProvider = .claudeCli
    XCTAssertFalse(vm.selectedProvider.requiresAPIKey)
    XCTAssertEqual(vm.selectedProvider.cliLoginCommand, "claude auth login")
    let claudeCliPayload = vm.buildSetupPayload()
    XCTAssertEqual(claudeCliPayload["OPENAGI_PROVIDER"] as? String, "claude-cli")
    XCTAssertEqual(claudeCliPayload["OPENAGI_FLEET_SUPERVISOR"] as? String, "1")
    XCTAssertEqual(claudeCliPayload["OPENAGI_FLEET_PASEO"] as? String, "1")

    // Codex CLI ($0 API key)
    vm.selectedProvider = .codexCli
    XCTAssertFalse(vm.selectedProvider.requiresAPIKey)
    XCTAssertEqual(vm.selectedProvider.cliLoginCommand, "codex login")
    let codexPayload = vm.buildSetupPayload()
    XCTAssertEqual(codexPayload["OPENAGI_PROVIDER"] as? String, "codex-cli")

    // ChatGPT subscription ($0 API key)
    vm.selectedProvider = .chatgpt
    XCTAssertFalse(vm.selectedProvider.requiresAPIKey)
    XCTAssertNil(vm.selectedProvider.cliLoginCommand)
    let chatgptPayload = vm.buildSetupPayload()
    XCTAssertEqual(chatgptPayload["OPENAGI_PROVIDER"] as? String, "chatgpt")

    // Ollama / Local
    vm.selectedProvider = .local
    vm.localBaseURLDraft = "http://127.0.0.1:11434/v1"
    vm.localModelDraft = "qwen2.5-coder:14b"
    let localPayload = vm.buildSetupPayload()
    XCTAssertEqual(localPayload["OPENAGI_PROVIDER"] as? String, "local")
    XCTAssertEqual(localPayload["OPENAGI_LOCAL_BASE_URL"] as? String, "http://127.0.0.1:11434/v1")
    XCTAssertEqual(localPayload["OPENAGI_LOCAL_MODEL"] as? String, "qwen2.5-coder:14b")

    // Apple Intelligence on-device
    vm.selectedProvider = .onDevice
    XCTAssertFalse(vm.selectedProvider.requiresAPIKey)
    let onDevicePayload = vm.buildSetupPayload()
    XCTAssertEqual(onDevicePayload["OPENAGI_PROVIDER"] as? String, "on-device")
  }

  // MARK: - 3. Onboarding completion defaults key prevents re-pop on next launch

  func testCompletedDefaultsKeyPreventsOnboardingRePop() throws {
    let suiteName = "openagi.tests.onboarding.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
    defer { defaults.removePersistentDomain(forName: suiteName) }

    // Fresh install with firstRun == true should show onboarding once.
    XCTAssertTrue(
      AppState.shouldAutoShowOnboarding(
        firstRun: true,
        alreadyOfferedThisLaunch: false,
        defaults: defaults
      )
    )
    XCTAssertFalse(
      AppState.shouldAutoShowOnboarding(
        firstRun: true,
        alreadyOfferedThisLaunch: true,
        defaults: defaults
      )
    )
    XCTAssertFalse(
      AppState.shouldAutoShowOnboarding(
        firstRun: false,
        alreadyOfferedThisLaunch: false,
        defaults: defaults
      )
    )

    // Once completed with any subscription/local provider, never auto re-pop.
    defaults.set(true, forKey: WorkspaceOnboardingViewModel.completedDefaultsKey)
    XCTAssertFalse(
      AppState.shouldAutoShowOnboarding(
        firstRun: true,
        alreadyOfferedThisLaunch: false,
        defaults: defaults
      )
    )
  }

  // MARK: - 4. Day-1 Bootstrap decoding & live summary

  func testDayOneBootstrapResultDecodesAndFormatsSummary() throws {
    let json = Data("""
    {
      "ok": true,
      "discoveredRepos": 6,
      "addedProjects": 5,
      "pinnedCount": 3,
      "goalsSeeded": 3,
      "briefScheduleEnabled": true,
      "directRunnerEnabled": true
    }
    """.utf8)

    let decoded = try JSONDecoder().decode(DayOneBootstrapResult.self, from: json)
    XCTAssertTrue(decoded.ok)
    XCTAssertEqual(decoded.discoveredRepos, 6)
    XCTAssertEqual(decoded.addedProjects, 5)
    XCTAssertEqual(decoded.pinnedCount, 3)
    XCTAssertEqual(decoded.goalsSeeded, 3)
    XCTAssertTrue(decoded.briefScheduleEnabled)
    XCTAssertTrue(decoded.directRunnerEnabled)
    XCTAssertEqual(
      decoded.summaryLine,
      "Mapped 6 repos · Pinned 3 projects · Seeded 3 goals · 3×/day Briefs scheduled"
    )
  }

  // MARK: - 5. Header Codex model label & no hardcoded GPT-5.4 regression

  func testCodexAccountMenuLabelDisplaysAccurateModelWithoutGPT54Regression() {
    let defaultLabel = MacLaunchModelCatalog.codexAccountMenuLabel(
      activeProvider: nil,
      activeModelId: nil,
      configuredCodexModel: nil
    )
    XCTAssertEqual(defaultLabel, "Codex Account · GPT-6.2 Sol")
    XCTAssertFalse(defaultLabel.contains("GPT-5.4"))

    let activeOverrideLabel = MacLaunchModelCatalog.codexAccountMenuLabel(
      activeProvider: "codex-cli",
      activeModelId: "gpt-6.1-sol",
      configuredCodexModel: "gpt-6.2-sol"
    )
    XCTAssertEqual(activeOverrideLabel, "Codex Account · GPT-6.1 Sol")
    XCTAssertFalse(activeOverrideLabel.contains("GPT-5.4"))

    let configuredFallbackLabel = MacLaunchModelCatalog.codexAccountMenuLabel(
      activeProvider: "claude-cli",
      activeModelId: "claude-opus-5-5",
      configuredCodexModel: "gpt-6.2-sol"
    )
    XCTAssertEqual(configuredFallbackLabel, "Codex Account · GPT-6.2 Sol")
  }

  // MARK: - 6. Dynamic quick-launch model picker with fallback defaults

  func testQuickLaunchModelOptionsUseLiveDiscoveredModelsWithFallback() {
    // Empty live discovery falls back cleanly to curated defaults.
    let fallback = MacLaunchModelCatalog.resolveLaunchModels(
      sessionSettings: [],
      hierarchyProjects: [],
      loadBalancerPools: [],
      activeModelId: nil,
      currentSelection: "gpt-6.2-sol"
    )
    XCTAssertEqual(fallback.map(\.id), ["gpt-6.2-sol", "gpt-6.1-sol", "claude-sonnet-5-5", "claude-opus-5-5"])

    // Live discovered models from session settings & load balancer populate dynamically.
    let liveSettings = FleetSessionSettings(
      availableModels: [
        FleetSessionSettingOption(id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", selectable: true),
        FleetSessionSettingOption(id: "hidden-disabled", label: "Disabled", selectable: false)
      ]
    )
    let livePool = LoadBalancerProviderPool(
      id: "openai",
      models: ["gpt-6.3-pro", "claude-sonnet-5-6"]
    )
    let resolved = MacLaunchModelCatalog.resolveLaunchModels(
      sessionSettings: [liveSettings],
      hierarchyProjects: [],
      loadBalancerPools: [livePool],
      activeModelId: nil,
      currentSelection: "gpt-6.2-sol"
    )
    XCTAssertEqual(resolved.map(\.id), ["gpt-6.2-sol", "claude-sonnet-5-6", "gpt-6.3-pro"])
    XCTAssertFalse(resolved.contains(where: { $0.id == "hidden-disabled" }))
  }
}
