import SwiftUI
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
    vm.selectedAgentLocation = "paseo"
    vm.wordOfModelEnabled = true

    let payload = vm.buildSetupPayload()
    XCTAssertEqual(payload["setupModel"] as? Bool, true)
    XCTAssertEqual(payload["OPENAGI_PROVIDER"] as? String, "claude-cli")
    XCTAssertEqual(payload["OPENAGI_DEFAULT_AGENT_LOCATION"] as? String, "paseo")
    XCTAssertEqual(payload["OPENAGI_WORD_OF_MODEL"] as? String, "1")
    XCTAssertEqual(payload["OPENAGI_FLEET_SUPERVISOR"] as? String, "1")
    XCTAssertEqual(payload["OPENAGI_FLEET_PASEO"] as? String, "1")
    XCTAssertEqual(payload["OPENAGI_FLEET_MODE"] as? String, "propose")
    XCTAssertEqual(payload["OPENAGI_SUPERVISOR_AUTO_APPROVE"] as? String, "false")
    XCTAssertEqual(payload["OPENAGI_FALLBACK_PROVIDERS"] as? String, "none")
    vm.isNewSetup = false
    XCTAssertNil(vm.buildSetupPayload()["OPENAGI_FLEET_MODE"])
    XCTAssertNil(vm.buildSetupPayload()["OPENAGI_FALLBACK_PROVIDERS"])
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

  func testFleetRuntimeEditsRequireAnotherSaveAndUntouchedSettingsArePreserved() {
    let vm = WorkspaceOnboardingViewModel(baseURL: URL(string: "http://127.0.0.1")!, tokenProvider: { nil })
    let field = "OPENAGI_DEFAULT_AGENT_LOCATION"
    XCTAssertEqual(vm.selectedAgentLocation, "openagi")
    vm.isNewSetup = false
    vm.selectedProvider = .codexCli
    XCTAssertNil(vm.selectedAgentLocation)
    XCTAssertNil(vm.buildSetupPayload()[field])

    for choice in ["paseo", "openagi"] {
      vm.modelSaved = true
      vm.selectedAgentLocation = choice
      XCTAssertFalse(vm.modelSaved)
      XCTAssertEqual(vm.buildSetupPayload()[field] as? String, choice)
    }
    vm.selectedAgentLocation = nil
    XCTAssertNil(vm.buildSetupPayload()[field])
  }

  func testFleetRuntimePickerOnExistingInstallSnapshot() throws {
    guard let dir = ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"] else {
      throw XCTSkip("Set OPENAGI_UI_SNAPSHOT_DIR to capture the runtime picker.")
    }
    let output = URL(fileURLWithPath: dir, isDirectory: true)
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
    let vm = WorkspaceOnboardingViewModel(baseURL: URL(string: "http://127.0.0.1")!, tokenProvider: { nil })
    vm.isNewSetup = false
    let name = "mac-onboarding-runtime"
    try WorkspaceSnapshotRenderer.render(
      OnboardingRuntimePicker(vm: vm, appearance: .shared).padding(24),
      appearance: .aqua, size: NSSize(width: 660, height: 180), directory: output, name: name
    )
    XCTAssertTrue(FileManager.default.fileExists(atPath: output.appendingPathComponent(name + ".png").path))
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
    vm.cliModelDrafts[.codexCli] = "model-from-hub"
    let codexPayload = vm.buildSetupPayload()
    XCTAssertEqual(codexPayload["CODEX_CLI_MODEL"] as? String, "model-from-hub")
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

  func testRecommendSignedInPlanAndKeepAnExplicitProvider() {
    XCTAssertEqual(WorkspaceOnboardingViewModel.recommendedProvider(
      active: nil, claudeReady: false, codexReady: true, chatgptReady: true
    ), .codexCli)
    XCTAssertEqual(WorkspaceOnboardingViewModel.recommendedProvider(
      active: "local", claudeReady: true, codexReady: true, chatgptReady: true
    ), .local)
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
    XCTAssertEqual(fallback.map(\.id), ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "claude-opus-5-6", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-opus-5-5"])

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

  // MARK: - 7. Enriched daemon PATH prioritizes bundled Node, NVM (descending), Homebrew & deduplicates

  nonisolated func testEnrichedDaemonPATHOrderingNvmSortingHomebrewAndDeduplication() throws {
    let fm = FileManager.default
    let tempHome = fm.temporaryDirectory.appendingPathComponent("openagi-path-test-\(UUID().uuidString)")
    defer { try? fm.removeItem(at: tempHome) }

    let nvmRoot = tempHome.appendingPathComponent(".nvm/versions/node", isDirectory: true)
    let v18Bin = nvmRoot.appendingPathComponent("v18.20.4/bin", isDirectory: true)
    let v22MinorBin = nvmRoot.appendingPathComponent("v22.9.0/bin", isDirectory: true)
    let v22NewerBin = nvmRoot.appendingPathComponent("v22.10.0/bin", isDirectory: true)
    let emptyVersionDir = nvmRoot.appendingPathComponent("v20.0.0", isDirectory: true)

    try fm.createDirectory(at: v18Bin, withIntermediateDirectories: true)
    try fm.createDirectory(at: v22MinorBin, withIntermediateDirectories: true)
    try fm.createDirectory(at: v22NewerBin, withIntermediateDirectories: true)
    try fm.createDirectory(at: emptyVersionDir, withIntermediateDirectories: true)

    let nodeBinaryDir = "/Applications/OpenAGI.app/Contents/Resources/node/bin"
    let basePATH = "/opt/homebrew/bin:/custom/tools:/usr/bin:/custom/tools"

    let enriched = DaemonController.enrichedDaemonPATH(
      basePATH: basePATH,
      homeDir: tempHome.path,
      nodeBinaryDir: nodeBinaryDir,
      fileManager: fm
    )
    let parts = enriched.split(separator: ":").map(String.init)

    // Bundled node binary directory must be first so #!/usr/bin/env node always resolves.
    XCTAssertEqual(parts.first, nodeBinaryDir)

    // User CLI bin directories must appear before NVM, Homebrew, and system paths.
    let localBinIdx = try XCTUnwrap(parts.firstIndex(of: "\(tempHome.path)/.local/bin"))
    let claudeLocalIdx = try XCTUnwrap(parts.firstIndex(of: "\(tempHome.path)/.claude/local"))
    let ccodexBinIdx = try XCTUnwrap(parts.firstIndex(of: "\(tempHome.path)/.ccodex/bin"))
    let bunBinIdx = try XCTUnwrap(parts.firstIndex(of: "\(tempHome.path)/.bun/bin"))
    let voltaBinIdx = try XCTUnwrap(parts.firstIndex(of: "\(tempHome.path)/.volta/bin"))
    let npmGlobalIdx = try XCTUnwrap(parts.firstIndex(of: "\(tempHome.path)/.npm-global/bin"))
    let pnpmIdx = try XCTUnwrap(parts.firstIndex(of: "\(tempHome.path)/Library/pnpm"))
    let fnmIdx = try XCTUnwrap(parts.firstIndex(of: "\(tempHome.path)/.fnm/aliases/default/bin"))
    XCTAssertTrue(localBinIdx < claudeLocalIdx)
    XCTAssertTrue(claudeLocalIdx < ccodexBinIdx)
    XCTAssertTrue(ccodexBinIdx < bunBinIdx)
    XCTAssertTrue(bunBinIdx < voltaBinIdx)
    XCTAssertTrue(voltaBinIdx < npmGlobalIdx)
    XCTAssertTrue(npmGlobalIdx < pnpmIdx)
    XCTAssertTrue(pnpmIdx < fnmIdx)

    // Existing NVM bin directories must be sorted descending (newest version first),
    // and NVM versions without a bin directory must be omitted.
    let v22NewerIdx = try XCTUnwrap(parts.firstIndex(of: v22NewerBin.path))
    let v22MinorIdx = try XCTUnwrap(parts.firstIndex(of: v22MinorBin.path))
    let v18Idx = try XCTUnwrap(parts.firstIndex(of: v18Bin.path))
    XCTAssertTrue(fnmIdx < v22NewerIdx)
    XCTAssertTrue(v22NewerIdx < v22MinorIdx)
    XCTAssertTrue(v22MinorIdx < v18Idx)
    XCTAssertFalse(parts.contains("\(emptyVersionDir.path)/bin"))

    // Homebrew and /usr/local/bin must follow NVM, before basePATH custom entries and system fallbacks.
    let brewBinIdx = try XCTUnwrap(parts.firstIndex(of: "/opt/homebrew/bin"))
    let brewSbinIdx = try XCTUnwrap(parts.firstIndex(of: "/opt/homebrew/sbin"))
    let usrLocalIdx = try XCTUnwrap(parts.firstIndex(of: "/usr/local/bin"))
    let customIdx = try XCTUnwrap(parts.firstIndex(of: "/custom/tools"))
    let usrBinIdx = try XCTUnwrap(parts.firstIndex(of: "/usr/bin"))
    let sbinIdx = try XCTUnwrap(parts.firstIndex(of: "/sbin"))
    XCTAssertTrue(v18Idx < brewBinIdx)
    XCTAssertTrue(brewBinIdx < brewSbinIdx)
    XCTAssertTrue(brewSbinIdx < usrLocalIdx)
    XCTAssertTrue(usrLocalIdx < customIdx)
    XCTAssertTrue(customIdx < usrBinIdx)
    XCTAssertTrue(usrBinIdx < sbinIdx)

    // All entries must be deduplicated (no duplicate /opt/homebrew/bin, /custom/tools, or /usr/bin).
    XCTAssertEqual(parts.count, Set(parts).count)
  }

  // MARK: - 8. Zero-key CLI terminal command scripts (installed vs install+login)

  nonisolated func testTerminalCommandScriptForCLIProviders() {
    XCTAssertEqual(
      WorkspaceOnboardingViewModel.terminalCommandScript(for: .claudeCli, installed: true),
      "claude auth login"
    )
    XCTAssertEqual(
      WorkspaceOnboardingViewModel.terminalCommandScript(for: .claudeCli, installed: false),
      "npm install --prefix ~/.local -g @anthropic-ai/claude-code && ~/.local/bin/claude auth login"
    )
    XCTAssertEqual(
      WorkspaceOnboardingViewModel.terminalCommandScript(for: .codexCli, installed: true),
      "codex login"
    )
    XCTAssertEqual(
      WorkspaceOnboardingViewModel.terminalCommandScript(for: .codexCli, installed: false),
      "npm install --prefix ~/.local -g @openai/codex && ~/.local/bin/codex login"
    )
    XCTAssertNil(WorkspaceOnboardingViewModel.terminalCommandScript(for: .chatgpt, installed: true))
    XCTAssertNil(WorkspaceOnboardingViewModel.terminalCommandScript(for: .anthropic, installed: false))
    XCTAssertNil(WorkspaceOnboardingViewModel.terminalCommandScript(for: .openai, installed: false))
    XCTAssertNil(WorkspaceOnboardingViewModel.terminalCommandScript(for: .local, installed: true))
    XCTAssertNil(WorkspaceOnboardingViewModel.terminalCommandScript(for: .onDevice, installed: true))
  }

  func testLaunchCLISignInInTerminalWritesExecutableCommandScriptAndOpensURL() throws {
    var openedURLs: [URL] = []
    let vm = WorkspaceOnboardingViewModel(
      baseURL: URL(string: "http://127.0.0.1:43210")!,
      tokenProvider: { nil },
      openURL: { url in openedURLs.append(url) }
    )

    vm.launchCLISignInInTerminal(for: .codexCli, installed: false, supervisor: .shared)

    let scriptURL = try XCTUnwrap(openedURLs.first)
    XCTAssertEqual(scriptURL.pathExtension, "command")
    let contents = try String(contentsOf: scriptURL, encoding: .utf8)
    XCTAssertTrue(contents.contains("#!/bin/bash"))
    XCTAssertTrue(contents.contains("$HOME/.local/bin"))
    XCTAssertTrue(contents.contains("/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin"))
    XCTAssertTrue(contents.contains("npm install --prefix ~/.local -g @openai/codex && ~/.local/bin/codex login"))
    XCTAssertTrue(contents.contains("(\\$0 API key)"))
    XCTAssertTrue(contents.contains("Return to OpenAGI and click Re-check"))
    let attrs = try FileManager.default.attributesOfItem(atPath: scriptURL.path)
    let perms = (attrs[.posixPermissions] as? NSNumber)?.uint16Value ?? 0
    XCTAssertEqual(perms & 0o100, 0o100)
    try? FileManager.default.removeItem(at: scriptURL)
  }

  // MARK: - 9. Zero-to-One Onboarding Playbooks catalog

  nonisolated func testZeroToOneOnboardingStartersContainAllFourPlaybooks() {
    let starters = ZeroToOneOnboardingStarter.all
    XCTAssertEqual(starters.count, 4)
    XCTAssertEqual(
      starters.map(\.id),
      ["audit-projects", "learn-style", "workspace-briefs", "first-check-in"]
    )
    for starter in starters {
      XCTAssertFalse(starter.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      XCTAssertFalse(starter.subtitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      XCTAssertFalse(starter.icon.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      XCTAssertFalse(starter.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    let byId = Dictionary(uniqueKeysWithValues: starters.map { ($0.id, $0) })
    XCTAssertTrue(byId["audit-projects"]?.prompt.contains("Ask before importing history") == true)
    XCTAssertTrue(byId["learn-style"]?.prompt.contains("supervisor-onboarding") == true)
    XCTAssertTrue(byId["workspace-briefs"]?.prompt.contains("supervisor-onboarding") == true)
    XCTAssertTrue(byId["first-check-in"]?.prompt.localizedCaseInsensitiveContains("read only") == true)
  }

  // MARK: - 10. Calm pre-test guidance prevents harsh errors before sign-in or API key entry

  nonisolated func testFriendlyPreTestGuidanceReturnsCalmGuidanceUntilProviderIsReady() throws {
    // Unsigned Claude Code CLI -> calm guidance, never raw HTTP errors; once ready -> nil.
    let claudeUnsigned = try XCTUnwrap(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .claudeCli,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: "llama3.2"
      )
    )
    XCTAssertTrue(claudeUnsigned.contains("Sign in in Terminal"))
    XCTAssertFalse(claudeUnsigned.contains("HTTP"))
    XCTAssertNil(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .claudeCli,
        claudeAvailable: true,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: "llama3.2"
      )
    )

    // Unsigned Codex CLI -> calm guidance; once ready -> nil.
    let codexUnsigned = try XCTUnwrap(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .codexCli,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: "llama3.2"
      )
    )
    XCTAssertTrue(codexUnsigned.contains("Sign in in Terminal"))
    XCTAssertFalse(codexUnsigned.contains("HTTP"))
    XCTAssertNil(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .codexCli,
        claudeAvailable: false,
        codexAvailable: true,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: "llama3.2"
      )
    )

    // Unsigned ChatGPT -> calm guidance; once signed in -> nil.
    let chatgptUnsigned = try XCTUnwrap(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .chatgpt,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: "llama3.2"
      )
    )
    XCTAssertTrue(chatgptUnsigned.contains("Continue with ChatGPT"))
    XCTAssertFalse(chatgptUnsigned.contains("HTTP"))
    XCTAssertNil(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .chatgpt,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: true,
        apiKeyDraft: "",
        localModelDraft: "llama3.2"
      )
    )

    // Empty Anthropic / OpenAI API key -> calm guidance; once entered -> nil.
    let anthropicEmpty = try XCTUnwrap(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .anthropic,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "   ",
        localModelDraft: "llama3.2"
      )
    )
    XCTAssertTrue(anthropicEmpty.contains("Anthropic API key"))
    XCTAssertFalse(anthropicEmpty.contains("HTTP"))
    XCTAssertNil(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .anthropic,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "sk-ant-test-key",
        localModelDraft: "llama3.2"
      )
    )

    let openaiEmpty = try XCTUnwrap(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .openai,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: "llama3.2"
      )
    )
    XCTAssertTrue(openaiEmpty.contains("OpenAI API key"))
    XCTAssertFalse(openaiEmpty.contains("HTTP"))
    XCTAssertNil(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .openai,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "sk-test-key",
        localModelDraft: "llama3.2"
      )
    )

    // Empty local model -> calm guidance; non-empty -> nil.
    let localEmpty = try XCTUnwrap(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .local,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: "  "
      )
    )
    XCTAssertTrue(localEmpty.contains("local model"))
    XCTAssertNil(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .local,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: "llama3.2"
      )
    )

    // On-device requires no credentials.
    XCTAssertNil(
      WorkspaceOnboardingViewModel.friendlyPreTestGuidance(
        for: .onDevice,
        claudeAvailable: false,
        codexAvailable: false,
        chatgptSignedIn: false,
        apiKeyDraft: "",
        localModelDraft: ""
      )
    )
  }
}
