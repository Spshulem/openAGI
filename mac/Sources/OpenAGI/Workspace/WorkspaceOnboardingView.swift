import AVFoundation
import AppKit
import SupervisorChannelsKit
import SwiftUI

/// Model provider options supported natively in the Mac onboarding sheet
/// (maps 1:1 to `POST /setup/test` & `POST /setup/save`).
enum OnboardingModelProvider: String, CaseIterable, Identifiable, Hashable, Sendable {
  case claudeCli = "claude-cli"
  case codexCli = "codex-cli"
  case chatgpt = "chatgpt"
  case anthropic = "anthropic"
  case openai = "openai"
  case local = "local"
  case onDevice = "on-device"

  var id: String { rawValue }

  var title: String {
    switch self {
    case .claudeCli: return "Claude Code CLI"
    case .codexCli: return "Codex CLI"
    case .chatgpt: return "ChatGPT"
    case .anthropic: return "Anthropic"
    case .openai: return "OpenAI"
    case .local: return "Ollama / Local"
    case .onDevice: return "Apple Intelligence"
    }
  }

  var subtitle: String {
    switch self {
    case .claudeCli: return "Uses your signed-in Claude account"
    case .codexCli: return "Uses your signed-in Codex CLI session"
    case .chatgpt: return "Uses your ChatGPT subscription"
    case .anthropic: return "Direct Anthropic API key"
    case .openai: return "Direct OpenAI API key"
    case .local: return "OpenAI-compatible Ollama / LM Studio server"
    case .onDevice: return "Private on-device macOS Foundation Models"
    }
  }

  var icon: String {
    switch self {
    case .claudeCli: return "sparkles"
    case .codexCli: return "terminal"
    case .chatgpt: return "bubble.left.and.bubble.right"
    case .anthropic: return "key"
    case .openai: return "cpu"
    case .local: return "desktopcomputer"
    case .onDevice: return "apple.intelligence"
    }
  }

  var requiresAPIKey: Bool {
    self == .anthropic || self == .openai
  }

  var apiKeyFieldName: String? {
    switch self {
    case .anthropic: return "ANTHROPIC_API_KEY"
    case .openai: return "OPENAI_API_KEY"
    default: return nil
    }
  }

  var cliLoginCommand: String? {
    switch self {
    case .claudeCli: return "claude auth login"
    case .codexCli: return "codex login"
    default: return nil
    }
  }

  static let existingPlanProviders: [OnboardingModelProvider] = [.claudeCli, .codexCli, .chatgpt]
  static let apiKeyAndLocalProviders: [OnboardingModelProvider] = [.anthropic, .openai, .local, .onDevice]
}

/// Zero-to-one onboarding playbooks backed by the `supervisor-onboarding` skill.
/// Displayed on Onboarding Step 4 and in the fresh empty Supervisor chat canvas.
struct ZeroToOneOnboardingStarter: Identifiable, Hashable, Sendable {
  let id: String
  let title: String
  let subtitle: String
  let icon: String
  let prompt: String

  static let all: [ZeroToOneOnboardingStarter] = [
    ZeroToOneOnboardingStarter(
      id: "audit-projects",
      title: "Audit & map all my projects",
      subtitle: "See active work, blockers, and which projects to pin.",
      icon: "folder.badge.gearshape",
      prompt: "Review the coding work you can see. Tell me what is active, blocked, or needs a decision and suggest what to pin. Ask before importing history, changing settings, or sending anything to an agent."
    ),
    ZeroToOneOnboardingStarter(
      id: "learn-style",
      title: "Learn how I work",
      subtitle: "3 quick questions to save your priorities, check-in cadence, autonomy comfort, and Hard Red Lines.",
      icon: "person.crop.circle.badge.questionmark",
      prompt: "Run the Learn How I Work onboarding interview from supervisor-onboarding: ask me 3 short questions one at a time about my top priorities, check-in cadence, and autonomy rules, then save them to memory and preferences."
    ),
    ZeroToOneOnboardingStarter(
      id: "workspace-briefs",
      title: "Set up workspace & daily briefs",
      subtitle: "Configure pinned projects, 3×/day Chief-of-Staff briefs (Morning/Midday/Evening), and quiet hours.",
      icon: "calendar.badge.clock",
      prompt: "Help me set up my OpenAGI workspace and daily briefs using supervisor-onboarding: confirm my pinned projects, enable my 3x/day Chief-of-Staff brief schedule (Morning, Midday, Evening), and ask for my preferred timezone and quiet hours."
    ),
    ZeroToOneOnboardingStarter(
      id: "first-check-in",
      title: "Get a first Supervisor check-in",
      subtitle: "See what’s active, blocked, or waiting on you.",
      icon: "eye",
      prompt: "Give me a first Supervisor check-in: which coding conversations are active, which need my decision, and what should I look at next? Read only. Ask before making changes or contacting an agent."
    )
  ]
}

/// Decoded response from `GET /setup/status`.
struct SetupStatusSnapshot: Decodable, Equatable {
  let onDevice: Bool
  let availability: String?

  enum CodingKeys: String, CodingKey { case onDevice, availability }

  init(onDevice: Bool = false, availability: String? = nil) {
    self.onDevice = onDevice
    self.availability = availability
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    onDevice = (try? c.decodeIfPresent(Bool.self, forKey: .onDevice)) ?? false
    availability = try? c.decodeIfPresent(String.self, forKey: .availability)
  }
}

/// The two primary ways to run OpenAGI, highlighted clearly on onboarding Step 1.
enum OnboardingUseMode: String, CaseIterable, Identifiable, Equatable {
  case personalChat
  case fleetSupervisor

  var id: String { rawValue }

  var title: String {
    switch self {
    case .personalChat: return "Personal Chat Agent"
    case .fleetSupervisor: return "Coding Fleet Supervisor"
    }
  }

  var badge: String {
    switch self {
    case .personalChat: return "Hermes-style"
    case .fleetSupervisor: return "Full Fleet"
    }
  }

  var subtitle: String {
    switch self {
    case .personalChat:
      return "Standalone AI assistant with local/cloud models, tasks, memory, and skills — no coding fleet required."
    case .fleetSupervisor:
      return "Supervises all coding agents across Paseo, Claude Code, Codex, Conductor, Antigravity, and OpenCode, synced to your iPhone & Even G2."
    }
  }

  var icon: String {
    switch self {
    case .personalChat: return "bubble.left.and.text.bubble.right"
    case .fleetSupervisor: return "square.stack.3d.up"
    }
  }
}

@MainActor
final class WorkspaceOnboardingViewModel: ObservableObject {
  enum Step: Int, CaseIterable, Identifiable {
    case lookAndFeel = 0
    case harnessesAndModel = 1
    case importSessions = 2
    case companionAndPermissions = 3

    var id: Int { rawValue }

    var title: String {
      switch self {
      case .lookAndFeel: return "Mode & Look"
      case .harnessesAndModel: return "Harnesses & Model"
      case .importSessions: return "Existing Work"
      case .companionAndPermissions: return "Companion"
      }
    }
  }

  nonisolated static let completedDefaultsKey = "openagi.mac.onboardingCompleted"

  @Published var step: Step = .lookAndFeel
  @Published var selectedMode: OnboardingUseMode = .fleetSupervisor
  @Published var ownerNameDraft: String
  @Published var selectedProvider: OnboardingModelProvider = .claudeCli {
    didSet { if oldValue != selectedProvider { modelSaved = false; modelFeedback = nil; apiKeyDraft = "" } }
  }
  /// Runtime used when the Supervisor starts a new coding session. Paseo is
  /// available for installs that already run the linked daemon; OpenAGI stays
  /// the safe default for a fresh host.
  @Published private var runtimeOverride: String? {
    didSet {
      if oldValue != runtimeOverride { modelSaved = false; modelFeedback = nil }
    }
  }

  // Lack of a choice means "leave the hub setting alone", even if setup
  // status hasn't loaded yet. Native is already the default on a fresh hub.
  var selectedAgentLocation: String? {
    get { runtimeOverride ?? (isNewSetup ? "openagi" : nil) }
    set { runtimeOverride = newValue }
  }
  @Published var cliModelDrafts: [OnboardingModelProvider: String] = [:] {
    didSet { if oldValue != cliModelDrafts { modelSaved = false } }
  }
  @Published var isNewSetup = true
  @Published var apiKeyDraft: String = "" { didSet { if oldValue != apiKeyDraft { modelSaved = false } } }
  @Published var localBaseURLDraft: String = "http://127.0.0.1:11434/v1" { didSet { if oldValue != localBaseURLDraft { modelSaved = false } } }
  @Published var localModelDraft: String = "llama3.2" { didSet { if oldValue != localModelDraft { modelSaved = false } } }
  @Published var wordOfModelEnabled: Bool = false {
    didSet { if oldValue != wordOfModelEnabled { modelSaved = false; changedWordOfModel = true } }
  }
  private var changedWordOfModel = false
  @Published var setupStatus: SetupStatusSnapshot? = nil
  @Published var isCheckingProviderStatus = false
  @Published var isStartingChatGPTAuth = false
  @Published var copiedCLICommand: String? = nil
  @Published var isTestingModel = false
  @Published var isSavingModel = false
  @Published var modelFeedback: (text: String, isError: Bool)? = nil
  @Published var modelSaved = false

  @Published var selectedImportSources: Set<String> = Set(CodingHarnessCatalog.allSourceIDs)
  @Published var includeArchived: Bool = false
  @Published var importPreviewReady = false
  @Published var importCompletedBanner: String? = nil
  @Published var showPairRemoteInstructions = false

  @Published var microphoneGranted: Bool = false

  private let session: URLSession
  private let baseURL: URL
  private let tokenProvider: @MainActor () -> String?
  private let openURL: @MainActor (URL) -> Void

  init(
    session: URLSession = .shared,
    baseURL: URL? = nil,
    tokenProvider: (@MainActor () -> String?)? = nil,
    defaultOwnerName: String = NSFullUserName(),
    openURL: (@MainActor (URL) -> Void)? = nil
  ) {
    self.session = session
    self.baseURL = baseURL ?? AppState.shared.baseURL
    self.tokenProvider = tokenProvider ?? { AppState.shared.authToken() }
    self.ownerNameDraft = defaultOwnerName.trimmingCharacters(in: .whitespacesAndNewlines)
    self.openURL = openURL ?? { NSWorkspace.shared.open($0) }
    refreshMicrophoneStatus()
  }

  func refreshSetupStatus(supervisor: SharedSupervisorClient, preserveSelection: Bool = false) async {
    isCheckingProviderStatus = true
    defer { isCheckingProviderStatus = false }
    await supervisor.refreshModelSettings()
    if !preserveSelection {
      isNewSetup = supervisor.modelOnboardingPending ?? !(supervisor.activeModelConfigured ?? false)
      selectedProvider = Self.recommendedProvider(
        active: isNewSetup ? nil : supervisor.activeProvider,
        claudeReady: supervisor.claudeCliAvailable,
        codexReady: supervisor.codexCliAvailable,
        chatgptReady: supervisor.chatgptSignedIn
      )
      if supervisor.localConfigured, let model = supervisor.localModel {
        localModelDraft = model
        if let url = supervisor.localModelBaseURL { localBaseURLDraft = url }
      }
    }
    if cliModelDrafts[.claudeCli] == nil, let model = supervisor.claudeCliModel {
      cliModelDrafts[.claudeCli] = model
    }
    if cliModelDrafts[.codexCli] == nil, let model = supervisor.codexCliModel {
      cliModelDrafts[.codexCli] = model
    }

    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/setup/status"))
    req.httpMethod = "GET"
    req.timeoutInterval = 8
    applyAuth(&req)
    if let (data, resp) = try? await session.data(for: req),
       (200..<300).contains((resp as? HTTPURLResponse)?.statusCode ?? 0),
       let decoded = try? JSONDecoder().decode(SetupStatusSnapshot.self, from: data) {
      setupStatus = decoded
    }
  }

  nonisolated static func recommendedProvider(
    active: String?, claudeReady: Bool, codexReady: Bool, chatgptReady: Bool
  ) -> OnboardingModelProvider {
    if let active, let configured = OnboardingModelProvider(rawValue: active) { return configured }
    if claudeReady { return .claudeCli }
    if codexReady { return .codexCli }
    if chatgptReady { return .chatgpt }
    return .claudeCli
  }

  func buildSetupPayload() -> [String: Any] {
    var body: [String: Any] = [
      "setupModel": true,
      "OPENAGI_PROVIDER": selectedProvider.rawValue
    ]
    if let runtimeOverride { body["OPENAGI_DEFAULT_AGENT_LOCATION"] = runtimeOverride }
    if isNewSetup || changedWordOfModel {
      body["OPENAGI_WORD_OF_MODEL"] = wordOfModelEnabled ? "1" : "0"
    }
    if selectedMode == .fleetSupervisor {
      body["OPENAGI_FLEET_SUPERVISOR"] = "1"
      body["OPENAGI_FLEET_PASEO"] = "1"
      if isNewSetup {
        body["OPENAGI_FLEET_MODE"] = "propose"
        body["OPENAGI_SUPERVISOR_AUTO_APPROVE"] = "false"
        body["OPENAGI_SUPERVISOR_AUTO_SLICES"] = "none"
        body["OPENAGI_SUPERVISOR_NUDGES"] = "propose_only"
      }
    }
    if isNewSetup && OnboardingModelProvider.existingPlanProviders.contains(selectedProvider) {
      body["OPENAGI_FALLBACK_PROVIDERS"] = "none"
    }
    if selectedProvider == .claudeCli {
      body["CLAUDE_CLI_MODEL"] = cliModelDrafts[.claudeCli] ?? "default"
    } else if selectedProvider == .codexCli {
      body["CODEX_CLI_MODEL"] = cliModelDrafts[.codexCli] ?? "auto"
    }
    let trimmedOwner = ownerNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedOwner.isEmpty {
      body["OPENAGI_OWNER_NAME"] = trimmedOwner
    }
    let trimmedKey = apiKeyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    if let keyField = selectedProvider.apiKeyFieldName, !trimmedKey.isEmpty {
      body[keyField] = trimmedKey
    }
    if selectedProvider == .local {
      let url = localBaseURLDraft.trimmingCharacters(in: .whitespacesAndNewlines)
      let model = localModelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
      if !url.isEmpty { body["OPENAGI_LOCAL_BASE_URL"] = url }
      if !model.isEmpty { body["OPENAGI_LOCAL_MODEL"] = model }
    }
    return body
  }

  nonisolated static func terminalCommandScript(
    for provider: OnboardingModelProvider,
    installed: Bool
  ) -> String? {
    switch provider {
    case .claudeCli:
      return installed
        ? "claude auth login"
        : "npm install --prefix ~/.local -g @anthropic-ai/claude-code && ~/.local/bin/claude auth login"
    case .codexCli:
      return installed
        ? "codex login"
        : "npm install --prefix ~/.local -g @openai/codex && ~/.local/bin/codex login"
    default:
      return nil
    }
  }

  func copyCLILoginCommand(_ command: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(command, forType: .string)
    copiedCLICommand = command
  }

  func launchCLISignInInTerminal(
    for provider: OnboardingModelProvider,
    installed: Bool,
    supervisor: SharedSupervisorClient
  ) {
    _ = supervisor
    guard let command = Self.terminalCommandScript(for: provider, installed: installed) else {
      return
    }
    let bundledNodeDir = Bundle.main.resourceURL?.appendingPathComponent("node/bin").path
    let bundledPathSuffix: String
    if let bundledNodeDir, FileManager.default.fileExists(atPath: bundledNodeDir) {
      let escaped = bundledNodeDir.replacingOccurrences(of: "\"", with: "\\\"")
      bundledPathSuffix = ":\(escaped)"
    } else {
      bundledPathSuffix = ""
    }
    let scriptBody = """
    #!/bin/bash
    export PATH="$HOME/.local/bin:$HOME/.claude/local:$HOME/.ccodex/bin:$HOME/.bun/bin:$HOME/.volta/bin:$HOME/.npm-global/bin:$HOME/Library/pnpm:$HOME/.fnm/aliases/default/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin\(bundledPathSuffix):$PATH"
    echo ""
    echo "OpenAGI — Connecting \(provider.title) (\\$0 API key)"
    echo "Running: \(command)"
    echo ""
    \(command)
    STATUS=$?
    echo ""
    if [ "$STATUS" -eq 0 ]; then
      echo "Done! Return to OpenAGI and click Re-check."
    else
      echo "Command exited with status $STATUS. Once finished, return to OpenAGI and click Re-check."
    fi
    echo ""
    read -r -p "Press Return to close this Terminal window…"
    """
    let scriptURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("openagi-\(provider.rawValue)-signin.command")
    do {
      try scriptBody.write(to: scriptURL, atomically: true, encoding: .utf8)
      try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: scriptURL.path)
      openURL(scriptURL)
      modelFeedback = (
        installed
          ? "Terminal opened for \(provider.title) sign-in — waiting to detect sign-in automatically…"
          : "Terminal opened to install & sign in to \(provider.title) — waiting to detect sign-in automatically…",
        false
      )
    } catch {
      modelFeedback = ("Couldn't launch Terminal script: \(error.localizedDescription)", true)
    }
  }

  @discardableResult
  func startChatGPTSignIn(supervisor: SharedSupervisorClient) async -> Bool {
    guard !isStartingChatGPTAuth else { return false }
    isStartingChatGPTAuth = true
    modelFeedback = nil
    defer { isStartingChatGPTAuth = false }

    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/auth/chatgpt/start"))
    req.httpMethod = "POST"
    req.timeoutInterval = 15
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    applyAuth(&req)
    req.httpBody = Data("{}".utf8)

    do {
      let (data, resp) = try await session.data(for: req)
      let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      if (200..<300).contains(code),
         let rawURL = obj?["authorizeUrl"] as? String,
         let url = URL(string: rawURL) {
        openURL(url)
        modelFeedback = ("Browser opened — finish signing in with ChatGPT. OpenAGI will detect it automatically…", false)
        return true
      } else {
        let msg = (obj?["message"] as? String) ?? (obj?["error"] as? String) ?? AppState.extractErrorMessage(data)
        modelFeedback = (msg.isEmpty ? "Couldn't start ChatGPT sign-in (HTTP \(code))." : msg, true)
        return false
      }
    } catch {
      modelFeedback = ("Couldn't reach local OpenAGI daemon: \(error.localizedDescription)", true)
      return false
    }
  }

  /// Calm, non-error pre-flight guidance shown before calling `/setup/test` when
  /// the user has not yet signed in to a CLI/subscription provider or entered an API key.
  nonisolated static func friendlyPreTestGuidance(
    for provider: OnboardingModelProvider,
    claudeAvailable: Bool,
    codexAvailable: Bool,
    chatgptSignedIn: Bool,
    apiKeyDraft: String,
    localModelDraft: String
  ) -> String? {
    switch provider {
    case .claudeCli:
      guard !claudeAvailable else { return nil }
      return "Click Sign in in Terminal (or Install & Sign in) above to connect Claude Code — OpenAGI will detect it automatically ($0 API key)."
    case .codexCli:
      guard !codexAvailable else { return nil }
      return "Click Sign in in Terminal (or Install & Sign in) above to connect Codex CLI — OpenAGI will detect it automatically ($0 API key)."
    case .chatgpt:
      guard !chatgptSignedIn else { return nil }
      return "Click Continue with ChatGPT above to sign in with your ChatGPT plan — OpenAGI will detect it automatically ($0 API key)."
    case .anthropic:
      guard apiKeyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
      return "Paste your Anthropic API key above before testing, or pick a $0 existing plan above."
    case .openai:
      guard apiKeyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
      return "Paste your OpenAI API key above before testing, or pick a $0 existing plan above."
    case .local:
      guard localModelDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
      return "Enter a local model name (such as llama3.2) above before testing."
    case .onDevice:
      return nil
    }
  }

  @discardableResult
  func testSelectedModel(supervisor: SharedSupervisorClient? = nil) async -> Bool {
    guard !isTestingModel else { return false }
    if let supervisor {
      let alreadySavedKey = (selectedProvider == .anthropic && supervisor.anthropicConfigured)
        || (selectedProvider == .openai && supervisor.activeProvider == "openai" && supervisor.activeModelConfigured == true)
      if !alreadySavedKey,
         let guidance = Self.friendlyPreTestGuidance(
           for: selectedProvider,
           claudeAvailable: supervisor.claudeCliAvailable,
           codexAvailable: supervisor.codexCliAvailable,
           chatgptSignedIn: supervisor.chatgptSignedIn,
           apiKeyDraft: apiKeyDraft,
           localModelDraft: localModelDraft
         ) {
        modelFeedback = (guidance, false)
        return false
      }
    }
    isTestingModel = true
    modelFeedback = nil
    defer { isTestingModel = false }

    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/setup/test"))
    req.httpMethod = "POST"
    req.timeoutInterval = 55
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    applyAuth(&req)
    req.httpBody = try? JSONSerialization.data(withJSONObject: buildSetupPayload())

    do {
      let (data, resp) = try await session.data(for: req)
      let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      if (200..<300).contains(code), (obj?["ok"] as? Bool) == true {
        let model = (obj?["model"] as? String) ?? selectedProvider.title
        modelFeedback = ("Connected to \(model).", false)
        return true
      } else {
        let msg = (obj?["message"] as? String) ?? (obj?["error"] as? String) ?? "Connection test failed (HTTP \(code))."
        modelFeedback = (msg, true)
      }
    } catch {
      modelFeedback = ("Couldn't reach local OpenAGI daemon: \(error.localizedDescription)", true)
    }
    return false
  }

  @discardableResult
  func saveSelectedModel(supervisor: SharedSupervisorClient) async -> Bool {
    guard !isSavingModel else { return false }
    isSavingModel = true
    modelFeedback = nil
    defer { isSavingModel = false }

    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/setup/save"))
    req.httpMethod = "POST"
    req.timeoutInterval = 15
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    applyAuth(&req)
    req.httpBody = try? JSONSerialization.data(withJSONObject: buildSetupPayload())

    do {
      let (data, resp) = try await session.data(for: req)
      let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
      if (200..<300).contains(code) {
        modelSaved = true
        modelFeedback = ("Saved \(selectedProvider.title) as active model provider.", false)
        if wordOfModelEnabled {
          await connectWordOfModelIfEnabled()
        }
        await supervisor.refreshModelSettings()
        return true
      }
      let msg = AppState.extractErrorMessage(data)
      modelFeedback = (msg.isEmpty ? "Save failed (HTTP \(code))." : msg, true)
      return false
    } catch {
      modelFeedback = ("Couldn't save provider: \(error.localizedDescription)", true)
      return false
    }
  }

  private func connectWordOfModelIfEnabled() async {
    guard wordOfModelEnabled else { return }
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/integrations/connect-mcp"))
    req.httpMethod = "POST"
    req.timeoutInterval = 10
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    applyAuth(&req)
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["catalogId": "word-of-model"])
    _ = try? await session.data(for: req)
  }

  func refreshMicrophoneStatus() {
    microphoneGranted = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
  }

  func requestMicrophoneAccess() {
    let status = AVCaptureDevice.authorizationStatus(for: .audio)
    if status == .notDetermined {
      AVCaptureDevice.requestAccess(for: .audio) { granted in
        Task { @MainActor in
          self.microphoneGranted = granted
        }
      }
    } else if status != .authorized {
      if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") {
        NSWorkspace.shared.open(url)
      }
    } else {
      microphoneGranted = true
    }
  }

  private func applyAuth(_ req: inout URLRequest) {
    if let token = tokenProvider(), !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
  }
}

/// Native 4-step Mac Onboarding & Auto-Import Wizard styled in Pure OLED Focus + Pure White.
struct OnboardingRuntimePicker: View {
  @ObservedObject var vm: WorkspaceOnboardingViewModel
  @ObservedObject var appearance: WorkspaceAppearanceStore

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("Default Runtime for New Coding Sessions")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(appearance.muted)
      Picker("Default runtime", selection: $vm.selectedAgentLocation) {
        if !vm.isNewSetup { Text("Keep current runtime").tag(nil as String?) }
        Text("OpenAGI native (recommended)").tag("openagi" as String?)
        Text("Paseo (linked coding daemon)").tag("paseo" as String?)
      }
      .pickerStyle(.segmented)
      Text("Paseo must be installed and running on the coding host. Existing chats and imported history are unchanged.")
        .font(.system(size: 10.5))
        .foregroundStyle(appearance.muted)
    }
  }
}

struct WorkspaceOnboardingView: View {
  @ObservedObject var appearance: WorkspaceAppearanceStore = .shared
  @ObservedObject var codingClient: CodingWorkspaceClient = .shared
  @ObservedObject var supervisor: SharedSupervisorClient = .shared
  @ObservedObject var infraStore: WorkspaceInfraStore = .shared
  @ObservedObject var permissions: CapturePermissions = .shared
  @ObservedObject var app: AppState = .shared
  let onComplete: () -> Void
  var onLaunchStarter: (@MainActor (ZeroToOneOnboardingStarter) -> Void)? = nil
  var onWatchInPlace: (@MainActor () -> Void)? = nil

  @StateObject private var vm = WorkspaceOnboardingViewModel()
  @State private var showCutoverWizardSheet = false
  @State private var awaitingSignInForProvider: OnboardingModelProvider? = nil
  @State private var selectedStarter: ZeroToOneOnboardingStarter? = ZeroToOneOnboardingStarter.all.last
  @State private var showImportOptions = false

  var body: some View {
    VStack(spacing: 0) {
      topBar
      Rectangle().fill(appearance.edge).frame(height: 0.5)

      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          switch vm.step {
          case .lookAndFeel:
            lookAndFeelStep
          case .harnessesAndModel:
            harnessesAndModelStep
          case .importSessions:
            importSessionsStep
          case .companionAndPermissions:
            companionAndPermissionsStep
          }
        }
        .padding(24)
        .disabled(vm.isTestingModel || vm.isSavingModel)
        .frame(maxWidth: .infinity, alignment: .leading)
      }

      Rectangle().fill(appearance.edge).frame(height: 0.5)
      footerBar
    }
    .frame(width: 660, height: 620)
    .background(appearance.canvas)
    .preferredColorScheme(appearance.resolvedColorScheme)
    .sheet(isPresented: $showCutoverWizardSheet) {
      WorkspaceImportMigrationSheet(client: codingClient, onClose: { showCutoverWizardSheet = false })
    }
    .task {
      async let discover: Void = codingClient.discoverHarnesses()
      async let status: Void = vm.refreshSetupStatus(supervisor: supervisor)
      async let nodes: Void = infraStore.refreshNodes()
      _ = await (discover, status, nodes)
      permissions.refresh()
      vm.refreshMicrophoneStatus()
    }
    .task(id: awaitingSignInForProvider) {
      guard let target = awaitingSignInForProvider else { return }
      for _ in 0..<60 {
        if Task.isCancelled { return }
        try? await Task.sleep(nanoseconds: 2_500_000_000)
        if Task.isCancelled { return }
        await vm.refreshSetupStatus(supervisor: supervisor, preserveSelection: true)
        let isReady: Bool = {
          switch target {
          case .claudeCli: return supervisor.claudeCliAvailable
          case .codexCli: return supervisor.codexCliAvailable
          case .chatgpt: return supervisor.chatgptSignedIn
          default: return false
          }
        }()
        if isReady {
          vm.selectedProvider = target
          vm.modelFeedback = ("Connected — ready ($0 API key)!", false)
          awaitingSignInForProvider = nil
          return
        }
      }
      if awaitingSignInForProvider == target {
        awaitingSignInForProvider = nil
      }
    }
    .onChange(of: vm.step) { _, next in
      if next != .harnessesAndModel {
        awaitingSignInForProvider = nil
      }
      if next == .companionAndPermissions {
        permissions.refresh()
        vm.refreshMicrophoneStatus()
      }
    }
  }

  // MARK: - Top Bar

  private var topBar: some View {
    HStack(spacing: 10) {
      HStack(spacing: 6) {
        ForEach(WorkspaceOnboardingViewModel.Step.allCases) { step in
          let active = vm.step == step
          let completed = step.rawValue < vm.step.rawValue
          Button {
            withAnimation(.easeInOut(duration: 0.15)) { vm.step = step }
          } label: {
            HStack(spacing: 5) {
              ZStack {
                Circle()
                  .fill(active ? appearance.accent : (completed ? appearance.accent.opacity(0.22) : appearance.surfaceActive))
                  .frame(width: 18, height: 18)
                if completed {
                  Image(systemName: "checkmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(appearance.accent)
                } else {
                  Text("\(step.rawValue + 1)")
                    .font(.system(size: 10, weight: .bold).monospacedDigit())
                    .foregroundStyle(active ? appearance.accentForeground : appearance.muted)
                }
              }
              Text(step.title)
                .font(.system(size: 11.5, weight: active ? .semibold : .medium))
                .foregroundStyle(active ? appearance.ink : appearance.muted)
                .lineLimit(1)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(active ? appearance.surface : Color.clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(active ? appearance.edgeStrong : Color.clear, lineWidth: 0.5)
            )
          }
          .buttonStyle(.plain)
        }
      }
      Spacer(minLength: 8)
      Button {
        finishOnboarding()
      } label: {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(appearance.muted)
          .frame(width: 24, height: 24)
          .background(appearance.surface, in: Circle())
      }
      .buttonStyle(.plain)
      .help("Close onboarding")
    }
    .padding(.horizontal, 18)
    .padding(.vertical, 12)
    .background(appearance.sidebarBg)
  }

  // MARK: - Step 1: Mode & Look

  private var lookAndFeelStep: some View {
    VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: 6) {
        Text("Welcome to OpenAGI")
          .font(.system(size: 22, weight: .bold))
          .foregroundStyle(appearance.ink)
        Text("Use OpenAGI as a standalone personal AI assistant or to supervise your entire coding fleet — both work out of the box.")
          .font(.system(size: 13))
          .foregroundStyle(appearance.inkSecondary)
      }

      VStack(alignment: .leading, spacing: 8) {
        Text("Choose How You Use OpenAGI")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(appearance.muted)
        HStack(alignment: .top, spacing: 12) {
          ForEach(OnboardingUseMode.allCases) { mode in
            modeCard(mode)
          }
        }
        if vm.selectedMode == .personalChat {
          Text("Personal Chat mode works immediately with just a model provider — you can skip harness import and add coding agents anytime later.")
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
        }
      }

      HStack(spacing: 10) {
        Text("Your Name")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(appearance.muted)
          .frame(width: 72, alignment: .leading)
        TextField("Optional — used in Chief-of-Staff briefs", text: $vm.ownerNameDraft)
          .textFieldStyle(.roundedBorder)
          .font(.system(size: 12))
      }

      VStack(alignment: .leading, spacing: 8) {
        Text("Surface & Theme")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(appearance.muted)
        HStack(spacing: 12) {
          heroSurfaceCard(
            scheme: .oled,
            title: "Pure OLED",
            subtitle: "True #000000 canvas · zero glare · crisp hairlines",
            previewBg: Color(nsColor: NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 1)),
            previewCard: Color(nsColor: NSColor(srgbRed: 0.05, green: 0.05, blue: 0.06, alpha: 1)),
            previewText: Color(nsColor: NSColor(srgbRed: 0.93, green: 0.93, blue: 0.94, alpha: 1))
          )
          heroSurfaceCard(
            scheme: .pureWhite,
            title: "Pure White",
            subtitle: "True #FFFFFF daylight canvas · razor-sharp ink",
            previewBg: Color(nsColor: NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)),
            previewCard: Color(nsColor: NSColor(srgbRed: 0.95, green: 0.96, blue: 0.97, alpha: 1)),
            previewText: Color(nsColor: NSColor(srgbRed: 0.05, green: 0.05, blue: 0.06, alpha: 1))
          )
        }
      }

      VStack(alignment: .leading, spacing: 8) {
        Text("All Surfaces")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(appearance.muted)
        HStack(spacing: 8) {
          ForEach(WorkspaceSurfaceScheme.allCases) { scheme in
            let selected = appearance.surfaceScheme == scheme
            Button {
              appearance.surfaceScheme = scheme
            } label: {
              HStack(spacing: 6) {
                Circle()
                  .fill(scheme.swatchColor)
                  .frame(width: 11, height: 11)
                  .overlay(Circle().strokeBorder(scheme.isLightSurface ? Color.black.opacity(0.24) : Color.white.opacity(0.28), lineWidth: 0.75))
                Text(scheme.displayName)
                  .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
                  .foregroundStyle(selected ? appearance.ink : appearance.inkSecondary)
                  .lineLimit(1)
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 7)
              .frame(maxWidth: .infinity)
              .background(selected ? appearance.surfaceActive : appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                  .strokeBorder(selected ? appearance.accent : appearance.edge, lineWidth: selected ? 1.2 : 0.5)
              )
            }
            .buttonStyle(.plain)
          }
        }
      }

      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Text("Signal Accent")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(appearance.muted)
          Spacer()
          Text(appearance.accentTheme.displayName)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(appearance.inkSecondary)
        }
        HStack(spacing: 10) {
          ForEach(WorkspaceAccentTheme.allCases) { theme in
            let selected = appearance.accentTheme == theme
            Button {
              appearance.accentTheme = theme
            } label: {
              HStack(spacing: 7) {
                Circle()
                  .fill(WorkspaceTheme.accent(for: theme))
                  .frame(width: 12, height: 12)
                Text(theme.displayName)
                  .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
                  .foregroundStyle(selected ? appearance.ink : appearance.inkSecondary)
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 7)
              .frame(maxWidth: .infinity)
              .background(selected ? appearance.surfaceActive : appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                  .strokeBorder(selected ? appearance.accent : appearance.edge, lineWidth: selected ? 1.2 : 0.5)
              )
            }
            .buttonStyle(.plain)
          }
        }
      }
    }
  }

  private func modeCard(_ mode: OnboardingUseMode) -> some View {
    let selected = vm.selectedMode == mode
    return Button {
      withAnimation(.easeInOut(duration: 0.14)) {
        vm.selectedMode = mode
      }
    } label: {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          Image(systemName: mode.icon)
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(selected ? appearance.accent : appearance.inkSecondary)
            .frame(width: 26, height: 26)
            .background(selected ? appearance.accentSoft : appearance.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(selected ? appearance.accentBorder : appearance.edge, lineWidth: 0.5)
            )
          Text(mode.badge)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(selected ? appearance.accent : appearance.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(selected ? appearance.accentSoft : appearance.canvas, in: Capsule())
            .overlay(Capsule().strokeBorder(selected ? appearance.accentBorder : appearance.edge, lineWidth: 0.5))
          Spacer(minLength: 4)
          Image(systemName: selected ? "checkmark.circle.fill" : "circle")
            .font(.system(size: 15))
            .foregroundStyle(selected ? appearance.accent : appearance.dim)
        }

        Text(mode.title)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(appearance.ink)

        Text(mode.subtitle)
          .font(.system(size: 11.5))
          .foregroundStyle(appearance.inkSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(12)
      .frame(maxWidth: .infinity, minHeight: 116, alignment: .topLeading)
      .background(selected ? appearance.surfaceActive : appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(selected ? appearance.accent : appearance.edge, lineWidth: selected ? 1.4 : 0.5)
      )
    }
    .buttonStyle(.plain)
  }

  private func heroSurfaceCard(
    scheme: WorkspaceSurfaceScheme,
    title: String,
    subtitle: String,
    previewBg: Color,
    previewCard: Color,
    previewText: Color
  ) -> some View {
    let selected = appearance.surfaceScheme == scheme
    return Button {
      appearance.surfaceScheme = scheme
    } label: {
      VStack(alignment: .leading, spacing: 10) {
        ZStack(alignment: .topLeading) {
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(previewBg)
            .frame(height: 82)
            .overlay(
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(scheme.isLightSurface ? Color.black.opacity(0.1) : Color.white.opacity(0.12), lineWidth: 0.5)
            )
          HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 5) {
              RoundedRectangle(cornerRadius: 2).fill(previewText.opacity(0.25)).frame(width: 34, height: 5)
              RoundedRectangle(cornerRadius: 2).fill(appearance.accent).frame(width: 44, height: 6)
              RoundedRectangle(cornerRadius: 2).fill(previewText.opacity(0.18)).frame(width: 38, height: 5)
            }
            .frame(width: 56, alignment: .leading)
            VStack(alignment: .leading, spacing: 6) {
              RoundedRectangle(cornerRadius: 5).fill(previewCard).frame(height: 22)
              HStack(spacing: 5) {
                Circle().fill(appearance.accent).frame(width: 7, height: 7)
                RoundedRectangle(cornerRadius: 2).fill(previewText.opacity(0.55)).frame(width: 84, height: 5)
              }
              RoundedRectangle(cornerRadius: 5).fill(previewCard).frame(height: 18)
            }
          }
          .padding(10)
        }

        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text(title)
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(appearance.ink)
            Text(subtitle)
              .font(.system(size: 11))
              .foregroundStyle(appearance.muted)
              .lineLimit(2)
          }
          Spacer(minLength: 6)
          Image(systemName: selected ? "checkmark.circle.fill" : "circle")
            .font(.system(size: 16))
            .foregroundStyle(selected ? appearance.accent : appearance.dim)
        }
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(selected ? appearance.surfaceActive : appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(selected ? appearance.accent : appearance.edge, lineWidth: selected ? 1.5 : 0.5)
      )
    }
    .buttonStyle(.plain)
  }

  // MARK: - Step 2: Harnesses & Model

  private var harnessesAndModelStep: some View {
    VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: 4) {
        HStack {
          Text("Auto-Detected Harnesses & Model")
            .font(.system(size: 18, weight: .bold))
            .foregroundStyle(appearance.ink)
          Spacer()
          Button {
            Task {
              await codingClient.discoverHarnesses()
              await vm.refreshSetupStatus(supervisor: supervisor)
            }
          } label: {
            if codingClient.isDiscovering {
              ProgressView().controlSize(.mini)
            } else {
              Label("Re-scan", systemImage: "arrow.clockwise")
                .font(.system(size: 11.5, weight: .medium))
            }
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
        }
        Text("OpenAGI detects installed local coding agents automatically and configures your Supervisor model right here.")
          .font(.system(size: 12.5))
          .foregroundStyle(appearance.inkSecondary)
      }

      LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
        ForEach(CodingHarnessCatalog.allSources) { source in
          let info = codingClient.discoveredHarnesses[source.id]
          let detected = info?.detected == true
          HStack(spacing: 8) {
            Image(systemName: detected ? "checkmark.circle.fill" : source.icon)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(detected ? appearance.accent : appearance.muted)
              .frame(width: 18)
            VStack(alignment: .leading, spacing: 1) {
              Text(source.label)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(appearance.ink)
                .lineLimit(1)
              Text(detected
                   ? (info?.sessionCount.map { "\($0) sessions" } ?? "Detected")
                   : "Not found")
                .font(.system(size: 10.5))
                .foregroundStyle(detected ? appearance.accent : appearance.muted)
                .lineLimit(1)
            }
            Spacer(minLength: 0)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 8)
          .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
              .strokeBorder(detected ? appearance.accent.opacity(0.4) : appearance.edge, lineWidth: detected ? 0.8 : 0.5)
          )
        }
      }

      OnboardingRuntimePicker(vm: vm, appearance: appearance)

      VStack(alignment: .leading, spacing: 10) {
        HStack {
          Text("Supervisor Model Provider")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(appearance.muted)
          Spacer()
          if let active = supervisor.activeProvider, !active.isEmpty {
            Text("Active: \(supervisor.activeModelLabel)")
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(appearance.accent)
          }
        }

        VStack(alignment: .leading, spacing: 6) {
          Text("Use Your Existing Plan ($0 API key)")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(appearance.accent)
          LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 6) {
            ForEach(OnboardingModelProvider.existingPlanProviders) { provider in
              providerSelectionCard(provider)
            }
          }
        }

        VStack(alignment: .leading, spacing: 6) {
          Text("Or Use an API Key / Local Model")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(appearance.muted)
          LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 6) {
            ForEach(OnboardingModelProvider.apiKeyAndLocalProviders) { provider in
              providerSelectionCard(provider)
            }
          }
        }

        if vm.selectedProvider.requiresAPIKey {
          SecureField(
            vm.selectedProvider == .anthropic ? "sk-ant-… (Anthropic API Key)" : "sk-… (OpenAI API Key)",
            text: $vm.apiKeyDraft
          )
          .textFieldStyle(.roundedBorder)
          .font(.system(size: 12.5))
        } else if vm.selectedProvider == .local {
          HStack(spacing: 8) {
            TextField("Base URL (e.g. http://127.0.0.1:11434/v1)", text: $vm.localBaseURLDraft)
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 12))
            TextField("Model (e.g. llama3.2)", text: $vm.localModelDraft)
              .textFieldStyle(.roundedBorder)
              .font(.system(size: 12))
              .frame(width: 170)
          }
        } else if let cliCommand = vm.selectedProvider.cliLoginCommand,
                  (vm.selectedProvider == .claudeCli && !supervisor.claudeCliAvailable)
                    || (vm.selectedProvider == .codexCli && !supervisor.codexCliAvailable) {
          let isInstalled = vm.selectedProvider == .claudeCli
            ? supervisor.claudeCliInstalled
            : supervisor.codexCliInstalled
          let resolvedCommand = WorkspaceOnboardingViewModel.terminalCommandScript(
            for: vm.selectedProvider,
            installed: isInstalled
          ) ?? cliCommand
          cliLoginGuidanceCard(provider: vm.selectedProvider, command: resolvedCommand, installed: isInstalled)
        } else if vm.selectedProvider == .chatgpt {
          chatGPTSignInGuidanceCard
        }

        HStack(alignment: .center, spacing: 10) {
          Image(systemName: "chart.bar.doc.horizontal")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(vm.wordOfModelEnabled ? appearance.accent : appearance.muted)
            .frame(width: 24, height: 24)
            .background(vm.wordOfModelEnabled ? appearance.accentSoft : appearance.canvas, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
          VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
              Text("Word of Model (Model Intelligence)")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(appearance.ink)
              Text("Read-only · Default")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(appearance.accent)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(appearance.accentSoft, in: Capsule())
            }
            Text("Read-only benchmarks & peer reviews from word-of-model.com to pick better models per task (no account needed).")
              .font(.system(size: 10.5))
              .foregroundStyle(appearance.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 8)
          Toggle("", isOn: $vm.wordOfModelEnabled)
            .labelsHidden()
            .toggleStyle(.switch)
            .controlSize(.small)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .strokeBorder(vm.wordOfModelEnabled ? appearance.accent.opacity(0.4) : appearance.edge, lineWidth: vm.wordOfModelEnabled ? 0.8 : 0.5)
        )

        if vm.selectedProvider == .claudeCli && supervisor.claudeCliAvailable {
          cliModelPicker(.claudeCli, choices: supervisor.claudeCliModels, defaultId: "default")
        } else if vm.selectedProvider == .codexCli && supervisor.codexCliAvailable {
          cliModelPicker(.codexCli, choices: supervisor.codexCliModels, defaultId: "auto")
        }
        if vm.isNewSetup && vm.selectedMode == .fleetSupervisor {
          Text("Supervisor starts in plan only mode and asks before following up.")
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
        }

        HStack(spacing: 8) {
          WorkspaceActionButton(prominent: true, small: true) {
            connectSelectedModel(advance: false)
          } label: {
            if vm.isTestingModel || vm.isSavingModel {
              ProgressView().controlSize(.mini)
            } else {
              Label(vm.modelSaved ? "Connected" : "Connect & Verify", systemImage: vm.modelSaved ? "checkmark.circle.fill" : "bolt.horizontal")
            }
          }
          .disabled(vm.isTestingModel || vm.isSavingModel || vm.modelSaved)

          if let fb = vm.modelFeedback {
            Text(fb.text)
              .font(.system(size: 11.5))
              .foregroundStyle(fb.isError ? appearance.alert : appearance.accent)
              .lineLimit(2)
          }
        }
      }
    }
  }

  private func cliModelPicker(
    _ provider: OnboardingModelProvider, choices: [CLIModelChoice], defaultId: String
  ) -> some View {
    let selected = vm.cliModelDrafts[provider] ?? defaultId
    let options = choices.contains { $0.id == selected }
      ? choices : [CLIModelChoice(id: selected, label: selected == defaultId ? "\(provider.title) default" : selected)] + choices
    return Picker("Model", selection: Binding(
      get: { vm.cliModelDrafts[provider] ?? defaultId },
      set: { vm.cliModelDrafts[provider] = $0; vm.modelFeedback = nil }
    )) {
      ForEach(options) { option in
        Text(option.label).tag(option.id)
      }
    }
  }

  private func providerSelectionCard(_ provider: OnboardingModelProvider) -> some View {
    let selected = vm.selectedProvider == provider
    let badge = providerAvailabilityBadge(provider)
    let highlightBadge = isProviderReadyBadge(provider)
    return Button {
      vm.selectedProvider = provider
      vm.modelFeedback = nil
      if awaitingSignInForProvider != provider {
        awaitingSignInForProvider = nil
      }
    } label: {
      HStack(spacing: 8) {
        Image(systemName: provider.icon)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(selected ? appearance.accent : appearance.muted)
          .frame(width: 16)
        VStack(alignment: .leading, spacing: 1) {
          HStack(spacing: 5) {
            Text(provider.title)
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(appearance.ink)
              .lineLimit(1)
            if let badge {
              Text(badge)
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(highlightBadge ? appearance.accent : appearance.muted)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(highlightBadge ? appearance.accentSoft : appearance.canvas, in: Capsule())
            }
          }
          Text(provider.subtitle)
            .font(.system(size: 10.5))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .background(selected ? appearance.surfaceActive : appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 8, style: .continuous)
          .strokeBorder(selected ? appearance.accent : appearance.edge, lineWidth: selected ? 1.2 : 0.5)
      )
    }
    .buttonStyle(.plain)
  }

  private func cliLoginGuidanceCard(provider: OnboardingModelProvider, command: String, installed: Bool) -> some View {
    let isPolling = awaitingSignInForProvider == provider
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 7) {
        Image(systemName: "terminal")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(appearance.accent)
        Text(
          installed
            ? "No API key needed — sign in with your \(provider.title) subscription"
            : "No API key needed — install & sign in with \(provider.title)"
        )
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(appearance.ink)
        Spacer(minLength: 4)
        if isPolling {
          HStack(spacing: 5) {
            ProgressView().controlSize(.mini)
            Text("Checking automatically…")
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(appearance.accent)
          }
        }
      }
      Text(
        installed
          ? "Click Sign in in Terminal (or run '\(command)') — OpenAGI will detect sign-in automatically."
          : "Click Install & Sign in to install and authorize \(provider.title) in Terminal — OpenAGI will detect it automatically."
      )
      .font(.system(size: 11.5))
      .foregroundStyle(appearance.inkSecondary)
      Text(command)
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(appearance.ink)
        .textSelection(.enabled)
        .lineLimit(2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(appearance.canvas, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
      HStack(spacing: 8) {
        WorkspaceActionButton(prominent: true, small: true) {
          vm.launchCLISignInInTerminal(for: provider, installed: installed, supervisor: supervisor)
          awaitingSignInForProvider = provider
        } label: {
          Label(installed ? "Sign in in Terminal" : "Install & Sign in", systemImage: "terminal")
        }

        Button {
          vm.copyCLILoginCommand(command)
        } label: {
          Label(vm.copiedCLICommand == command ? "Copied" : "Copy command", systemImage: vm.copiedCLICommand == command ? "checkmark" : "doc.on.doc")
            .font(.system(size: 11.5, weight: .medium))
        }
        .buttonStyle(.bordered)
        .controlSize(.small)

        Button {
          Task {
            await vm.refreshSetupStatus(supervisor: supervisor, preserveSelection: true)
            let ready = (provider == .claudeCli && supervisor.claudeCliAvailable)
              || (provider == .codexCli && supervisor.codexCliAvailable)
            if ready {
              awaitingSignInForProvider = nil
              vm.modelFeedback = ("Connected — ready ($0 API key)!", false)
            }
          }
        } label: {
          if vm.isCheckingProviderStatus {
            ProgressView().controlSize(.mini)
          } else {
            Label("Re-check", systemImage: "arrow.clockwise")
              .font(.system(size: 11.5, weight: .medium))
          }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(vm.isCheckingProviderStatus)
      }
    }
    .padding(11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.accentBorder, lineWidth: 0.75))
  }

  private var chatGPTSignInGuidanceCard: some View {
    let isPolling = awaitingSignInForProvider == .chatgpt && !supervisor.chatgptSignedIn
    return HStack(spacing: 10) {
      Image(systemName: supervisor.chatgptSignedIn ? "checkmark.circle.fill" : "person.crop.circle.badge.checkmark")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(appearance.accent)
      VStack(alignment: .leading, spacing: 2) {
        Text(supervisor.chatgptSignedIn ? "Signed in with ChatGPT" : "Use your ChatGPT subscription ($0 API key)")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(appearance.ink)
        if isPolling {
          HStack(spacing: 5) {
            ProgressView().controlSize(.mini)
            Text("Waiting for ChatGPT sign-in in your browser…")
              .font(.system(size: 11))
              .foregroundStyle(appearance.accent)
          }
        } else {
          Text(supervisor.chatgptSignedIn
               ? "Ready to use — click Save Provider or Continue."
               : "Authorize in your browser — OpenAGI will detect your sign-in automatically.")
            .font(.system(size: 11))
            .foregroundStyle(appearance.muted)
        }
      }
      Spacer(minLength: 6)
      if !supervisor.chatgptSignedIn {
        WorkspaceActionButton(prominent: true, small: true) {
          Task {
            let started = await vm.startChatGPTSignIn(supervisor: supervisor)
            if started {
              awaitingSignInForProvider = .chatgpt
            }
          }
        } label: {
          if vm.isStartingChatGPTAuth {
            HStack(spacing: 4) {
              ProgressView().controlSize(.mini)
              Text("Opening…")
            }
          } else {
            Label("Continue with ChatGPT", systemImage: "arrow.up.right.square")
          }
        }
        .disabled(vm.isStartingChatGPTAuth)
      }
      Button {
        Task {
          await vm.refreshSetupStatus(supervisor: supervisor, preserveSelection: true)
          if supervisor.chatgptSignedIn {
            awaitingSignInForProvider = nil
            vm.modelFeedback = ("Connected — ready ($0 API key)!", false)
          }
        }
      } label: {
        if vm.isCheckingProviderStatus {
          ProgressView().controlSize(.mini)
        } else {
          Label("Re-check", systemImage: "arrow.clockwise")
            .font(.system(size: 11.5, weight: .medium))
        }
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      .disabled(vm.isCheckingProviderStatus)
    }
    .padding(11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.accentBorder, lineWidth: 0.75))
  }

  private func providerAvailabilityBadge(_ provider: OnboardingModelProvider) -> String? {
    switch provider {
    case .claudeCli:
      if supervisor.claudeCliAvailable { return "Ready · $0" }
      return supervisor.claudeCliInstalled ? "Sign in" : "Install"
    case .codexCli:
      if supervisor.codexCliAvailable { return "Ready · $0" }
      return supervisor.codexCliInstalled ? "Sign in" : "Install"
    case .chatgpt:
      return supervisor.chatgptSignedIn ? "Signed in · $0" : "$0 API"
    case .anthropic:
      return supervisor.anthropicConfigured ? "Saved" : "API key"
    case .openai:
      return "API key"
    case .onDevice:
      if vm.setupStatus?.onDevice == true { return "Ready" }
      return nil
    case .local:
      return nil
    }
  }

  private func isProviderReadyBadge(_ provider: OnboardingModelProvider) -> Bool {
    switch provider {
    case .claudeCli: return supervisor.claudeCliAvailable
    case .codexCli: return supervisor.codexCliAvailable
    case .chatgpt: return supervisor.chatgptSignedIn
    case .anthropic: return supervisor.anthropicConfigured
    case .onDevice: return vm.setupStatus?.onDevice == true
    case .openai, .local: return false
    }
  }

  // MARK: - Step 3: Existing Work

  private var importSessionsStep: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("Choose how to follow existing work")
        .font(.system(size: 18, weight: .bold))
        .foregroundStyle(appearance.ink)

      VStack(alignment: .leading, spacing: 8) {
        Label("Watch in place", systemImage: "eye")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(appearance.ink)
        Text("Follow recent conversations in Supervisor → Sessions. Use the scan button to refresh and check Needs You for decisions. The originals stay in their coding apps without a history import.")
          .font(.system(size: 12.5))
          .foregroundStyle(appearance.inkSecondary)
        if let onWatchInPlace {
          Button("Open watched sessions") {
            finishOnboarding()
            onWatchInPlace()
          }
          .buttonStyle(.bordered)
          .disabled(codingClient.isImporting)
        }
      }

      DisclosureGroup("Import a copy of history instead", isExpanded: $showImportOptions) {
        importHistoryOptions
          .padding(.top, 10)
      }
      remoteDaemonsSection
    }
  }

  private var importHistoryOptions: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Choose sources, preview the changes, then confirm. Imports strip known secrets and leave the source histories intact.")
        .font(.system(size: 12.5))
        .foregroundStyle(appearance.inkSecondary)

      LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
        ForEach(CodingHarnessCatalog.allSources) { src in
          let active = vm.selectedImportSources.contains(src.id)
          let detected = codingClient.discoveredHarnesses[src.id]?.detected == true
          Button {
            vm.importPreviewReady = false
            vm.importCompletedBanner = nil
            if active {
              vm.selectedImportSources.remove(src.id)
            } else {
              vm.selectedImportSources.insert(src.id)
            }
          } label: {
            HStack(spacing: 6) {
              Image(systemName: src.icon)
                .font(.system(size: 11.5, weight: .semibold))
              Text(src.label)
                .font(.system(size: 12, weight: .semibold))
                .lineLimit(1)
              Spacer(minLength: 0)
              if detected {
                Circle()
                  .fill(appearance.accent)
                  .frame(width: 6, height: 6)
              }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(active ? appearance.surfaceActive : appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(active ? appearance.accent.opacity(0.6) : appearance.edge, lineWidth: active ? 1 : 0.5)
            )
            .foregroundStyle(active ? appearance.ink : appearance.muted)
          }
          .buttonStyle(.plain)
          .disabled(codingClient.isImporting)
        }
      }

      HStack {
        Toggle("Include archived sessions", isOn: $vm.includeArchived)
          .disabled(codingClient.isImporting)
          .onChange(of: vm.includeArchived) { _, _ in
            vm.importPreviewReady = false
            vm.importCompletedBanner = nil
          }
          .font(.system(size: 12))
          .foregroundStyle(appearance.inkSecondary)
        Spacer()
        Button("Preview import") {
          vm.importPreviewReady = false
          vm.importCompletedBanner = nil
          Task {
            vm.importPreviewReady = await codingClient.previewImport(
              sources: Array(vm.selectedImportSources).sorted(),
              includeArchived: vm.includeArchived
            )
          }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(codingClient.isImporting || vm.selectedImportSources.isEmpty)
      }

      VStack(alignment: .leading, spacing: 8) {
        if codingClient.isImporting && !vm.importPreviewReady {
          ProgressView("Scanning selected sources…").controlSize(.small)
        } else if vm.importPreviewReady, let preview = codingClient.importPreview {
          HStack(spacing: 12) {
            previewStat(title: "New Sessions", value: "\(preview.counts.newChats)")
            previewStat(title: "Updates", value: "\(preview.counts.updatedChats)")
            previewStat(title: "Deduped", value: "\(preview.counts.dedupedAliases)")
            previewStat(title: "Secrets Stripped", value: "\(preview.privacy.skippedSecretFiles.count + preview.privacy.redactedTokens)")
          }
          Text(CodingWorkspaceProjection.previewSummaryLine(preview))
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
        } else if let banner = vm.importCompletedBanner {
          HStack(spacing: 8) {
            Image(systemName: "checkmark.circle.fill")
              .foregroundStyle(appearance.accent)
            Text(banner)
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(appearance.ink)
          }
        }

        if let err = codingClient.errorMessage, !err.isEmpty {
          Text(err)
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.alert)
        }

        HStack(spacing: 10) {
          WorkspaceActionButton(prominent: true, small: false) {
            let jobID = codingClient.importPreview?.jobId
            vm.importPreviewReady = false
            Task {
              let ok = await codingClient.runImport(
                sources: Array(vm.selectedImportSources).sorted(),
                includeArchived: vm.includeArchived,
                previewJobId: jobID
              )
              if ok {
                let count = (codingClient.lastImportJob?.counts?.newChats ?? 0) + (codingClient.lastImportJob?.counts?.updatedChats ?? 0)
                vm.importCompletedBanner = count == 0 ? "Selected histories are up to date." : "Imported \(count) conversation\(count == 1 ? "" : "s")."
              }
            }
          } label: {
            Label("Import previewed history", systemImage: "tray.and.arrow.down")
          }
          .disabled(codingClient.isImporting || !vm.importPreviewReady || vm.selectedImportSources.isEmpty)

          Button {
            Task { _ = await codingClient.loadMigrationAudit() }
          } label: {
            if codingClient.isAuditingMigration {
              HStack(spacing: 5) {
                ProgressView().controlSize(.mini)
                Text("Auditing…")
              }
            } else {
              Label("Verify Audit", systemImage: "checkmark.shield")
            }
          }
          .buttonStyle(.bordered)
          .disabled(codingClient.isAuditingMigration || codingClient.isImporting)

          Spacer(minLength: 0)

          Button("Manual Cutover…") {
            showCutoverWizardSheet = true
          }
          .buttonStyle(.plain)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(appearance.muted)
        }

        if let audit = codingClient.migrationAudit {
          HStack(spacing: 10) {
            Image(systemName: "checkmark.shield.fill")
              .font(.system(size: 11.5))
              .foregroundStyle(appearance.accent)
            Text(
              "Audit: Paseo \(audit.paseo?.activeAgents ?? 0)/\(audit.paseo?.totalAgents ?? 0) active → OpenAGI \(audit.openagi?.importedFromPaseo ?? 0) imported · \(audit.openagi?.directOwned ?? 0) native · \(audit.deduplication?.suppressedPaseoRefs ?? 0) dupes hidden"
            )
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(appearance.inkSecondary)
            .lineLimit(2)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(appearance.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
        }
      }
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))

    }
  }

  private func previewStat(title: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(value)
        .font(.system(size: 16, weight: .bold).monospacedDigit())
        .foregroundStyle(appearance.ink)
      Text(title)
        .font(.system(size: 10.5))
        .foregroundStyle(appearance.muted)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var remoteDaemonsSection: some View {
    let remoteNodes = infraStore.nodes.filter { !$0.isSelf }
    let discovered = codingClient.discoveredRemoteDaemons
    return VStack(alignment: .leading, spacing: 8) {
      HStack {
        Label("Remote Daemons & Hosts", systemImage: "server.rack")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(appearance.ink)
        Spacer()
        Button(vm.showPairRemoteInstructions ? "Hide Pair Instructions" : "Pair Remote Host") {
          withAnimation(.easeInOut(duration: 0.15)) {
            vm.showPairRemoteInstructions.toggle()
          }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
      }

      if remoteNodes.isEmpty && discovered.isEmpty {
        Text("No paired remote daemons yet. Pair another Mac or Linux box to supervise agents across machines.")
          .font(.system(size: 11.5))
          .foregroundStyle(appearance.muted)
      } else {
        VStack(alignment: .leading, spacing: 5) {
          ForEach(remoteNodes) { node in
            HStack(spacing: 8) {
              Circle()
                .fill(node.isOnline ? appearance.accent : appearance.alert)
                .frame(width: 7, height: 7)
              Text(node.displayName)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(appearance.ink)
              if let platform = node.platform {
                Text(platform)
                  .font(.system(size: 10.5))
                  .foregroundStyle(appearance.muted)
              }
              Spacer()
              Text(node.isOnline ? "Online" : "Offline")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(node.isOnline ? appearance.accent : appearance.muted)
            }
          }
          ForEach(discovered) { daemon in
            HStack(spacing: 8) {
              Circle()
                .fill(daemon.isOnline ? appearance.accent : appearance.muted)
                .frame(width: 7, height: 7)
              Text(daemon.name)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(appearance.ink)
              if let url = daemon.url {
                Text(url)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(appearance.muted)
                  .lineLimit(1)
              }
              Spacer()
            }
          }
        }
      }

      if vm.showPairRemoteInstructions {
        VStack(alignment: .leading, spacing: 6) {
          Text("On your remote Mac or Linux machine, run:")
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.inkSecondary)
          HStack {
            Text("openagi join http://<this-mac-tailscale-ip>:43210")
              .font(.system(size: 11.5, design: .monospaced))
              .foregroundStyle(appearance.ink)
              .textSelection(.enabled)
            Spacer()
            Button("Copy") {
              NSPasteboard.general.clearContents()
              NSPasteboard.general.setString("openagi join http://<this-mac-tailscale-ip>:43210", forType: .string)
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(appearance.accent)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(appearance.canvas, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
        }
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
  }

  // MARK: - Step 4: Companion & Permissions

  private var companionAndPermissionsStep: some View {
    VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: 4) {
        Text("Companion & macOS Permissions")
          .font(.system(size: 18, weight: .bold))
          .foregroundStyle(appearance.ink)
        Text("Pick a Day-1 playbook to run first, optionally pair your iPhone, and verify voice & accessibility permissions.")
          .font(.system(size: 12.5))
          .foregroundStyle(appearance.inkSecondary)
      }

      zeroToOneLaunchpadSection

      HStack(spacing: 12) {
        Image(systemName: "iphone.and.arrow.forward")
          .font(.system(size: 20, weight: .medium))
          .foregroundStyle(appearance.accent)
          .frame(width: 38, height: 38)
          .background(appearance.accentSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        VStack(alignment: .leading, spacing: 2) {
          Text("Connect iPhone / Duo")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
          Text("Approve agent actions, reply by voice, and sync Supervisor chat on iOS.")
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
        }
        Spacer(minLength: 8)
        WorkspaceActionButton(prominent: false, small: true) {
          PhonePairingWindowController.shared.show(state: app)
        } label: {
          Label("Pair iPhone…", systemImage: "qrcode")
        }
      }
      .padding(14)
      .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))

      mobileNetworkingGuideCard

      VStack(spacing: 0) {
        permissionRow(
          title: "Microphone",
          subtitle: "Used for Push-to-Talk dictation and Supervisor voice calls.",
          icon: "mic",
          granted: vm.microphoneGranted,
          actionTitle: "Allow Mic"
        ) {
          vm.requestMicrophoneAccess()
        }
        Rectangle().fill(appearance.edge).frame(height: 0.5)
        permissionRow(
          title: "Accessibility",
          subtitle: "Lets OpenAGI read focused window context and route replies cleanly.",
          icon: "accessibility",
          granted: permissions.accessibilityGranted,
          actionTitle: "Allow Access"
        ) {
          permissions.requestAccessibilityFromPermissionButton()
          if !permissions.accessibilityGranted {
            permissions.openAccessibilitySettings()
          }
        }
      }
      .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
    }
  }

  private var zeroToOneLaunchpadSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .firstTextBaseline) {
        Text("Your first Supervisor conversation")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(appearance.ink)
        Spacer()
        Text(selectedStarter != nil ? "Opens as a draft you can review" : "Choose a starter or write your own")
          .font(.system(size: 10.5))
          .foregroundStyle(appearance.muted)
      }

      LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
        ForEach(ZeroToOneOnboardingStarter.all) { starter in
          let isSelected = selectedStarter?.id == starter.id
          Button {
            withAnimation(.easeInOut(duration: 0.14)) {
              selectedStarter = isSelected ? nil : starter
            }
          } label: {
            VStack(alignment: .leading, spacing: 6) {
              HStack(spacing: 7) {
                Image(systemName: starter.icon)
                  .font(.system(size: 12.5, weight: .semibold))
                  .foregroundStyle(isSelected ? appearance.accent : appearance.inkSecondary)
                  .frame(width: 24, height: 24)
                  .background(isSelected ? appearance.accentSoft : appearance.canvas, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                  .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                      .strokeBorder(isSelected ? appearance.accentBorder : appearance.edge, lineWidth: 0.5)
                  )
                Spacer(minLength: 4)
                Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                  .font(.system(size: 14))
                  .foregroundStyle(isSelected ? appearance.accent : appearance.dim)
              }
              Text(starter.title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(appearance.ink)
                .lineLimit(1)
              Text(starter.subtitle)
                .font(.system(size: 10.5))
                .foregroundStyle(appearance.inkSecondary)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(10)
            .frame(maxWidth: .infinity, minHeight: 96, alignment: .topLeading)
            .background(isSelected ? appearance.surfaceActive : appearance.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(isSelected ? appearance.accent : appearance.edge, lineWidth: isSelected ? 1.3 : 0.5)
            )
          }
          .buttonStyle(.plain)
        }
      }
    }
  }

  private var mobileNetworkingGuideCard: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 7) {
        Image(systemName: "network")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(appearance.inkSecondary)
        Text("Mobile Pairing & Networking Guide")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(appearance.ink)
        Spacer()
        Text("3 ways to connect")
          .font(.system(size: 10.5))
          .foregroundStyle(appearance.muted)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      networkingGuideRow(
        icon: "wifi",
        title: "Same Wi-Fi",
        badge: "Automatic",
        detail: "Automatic local discovery — open the OpenAGI iPhone app and tap Find servers on the same network.",
        highlightBadge: false
      )
      Rectangle().fill(appearance.edge).frame(height: 0.5)
      networkingGuideRow(
        icon: "shield.lefthalf.filled",
        title: "Tailscale",
        badge: "Recommended",
        detail: "Connect from anywhere — enter your Mac/hub's Tailscale MagicDNS name or 100.x.y.z IP + one-time pairing code.",
        highlightBadge: true
      )
      Rectangle().fill(appearance.edge).frame(height: 0.5)
      networkingGuideRow(
        icon: "globe",
        title: "No Tailscale / Remote HTTPS",
        badge: "Reverse Proxy",
        detail: "Pair with any HTTPS reverse-proxy URL (Caddy, Cloudflare Tunnel, or nginx) + one-time pairing code.",
        highlightBadge: false
      )
    }
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
  }

  private func networkingGuideRow(
    icon: String,
    title: String,
    badge: String,
    detail: String,
    highlightBadge: Bool
  ) -> some View {
    HStack(alignment: .top, spacing: 11) {
      Image(systemName: icon)
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(highlightBadge ? appearance.accent : appearance.muted)
        .frame(width: 20, height: 20)
        .padding(.top, 1)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Text(title)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
          Text(badge)
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(highlightBadge ? appearance.accent : appearance.muted)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(highlightBadge ? appearance.accentSoft : appearance.canvas, in: Capsule())
            .overlay(
              Capsule().strokeBorder(highlightBadge ? appearance.accentBorder : appearance.edge, lineWidth: 0.5)
            )
        }
        Text(detail)
          .font(.system(size: 11.5))
          .foregroundStyle(appearance.inkSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
  }

  private func permissionRow(
    title: String,
    subtitle: String,
    icon: String,
    granted: Bool,
    actionTitle: String,
    action: @escaping () -> Void
  ) -> some View {
    HStack(spacing: 12) {
      Image(systemName: granted ? "checkmark.circle.fill" : icon)
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(granted ? appearance.accent : appearance.muted)
        .frame(width: 24)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(appearance.ink)
        Text(subtitle)
          .font(.system(size: 11.5))
          .foregroundStyle(appearance.muted)
      }
      Spacer(minLength: 8)
      if granted {
        Text("Granted")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(appearance.accent)
          .padding(.horizontal, 9)
          .padding(.vertical, 4)
          .background(appearance.accentSoft, in: Capsule())
      } else {
        WorkspaceActionButton(prominent: false, small: true, action: action) {
          Text(actionTitle)
        }
      }
    }
    .padding(14)
  }

  // MARK: - Footer

  private var footerBar: some View {
    HStack {
      if vm.step != .lookAndFeel {
        Button("Back") {
          if let prev = WorkspaceOnboardingViewModel.Step(rawValue: vm.step.rawValue - 1) {
            withAnimation(.easeInOut(duration: 0.15)) { vm.step = prev }
          }
        }
        .buttonStyle(.bordered)
        .disabled(vm.isTestingModel || vm.isSavingModel || codingClient.isImporting)
      } else {
        Button("Skip for now") {
          finishOnboarding()
        }
        .buttonStyle(.plain)
        .font(.system(size: 12))
        .foregroundStyle(appearance.muted)
      }

      Spacer()

      if vm.step == .harnessesAndModel && !vm.modelSaved {
        Button("Set up model later") { advanceOnboarding() }
          .buttonStyle(.plain)
          .disabled(vm.isTestingModel || vm.isSavingModel)
      }

      WorkspaceActionButton(prominent: true, small: false) {
        if vm.step == .companionAndPermissions {
          finishOnboarding(launchSelectedStarter: true)
        } else if vm.step == .harnessesAndModel && !vm.modelSaved {
          connectSelectedModel(advance: true)
        } else {
          advanceOnboarding()
        }
      } label: {
        let title = vm.step == .companionAndPermissions ? "Enter OpenAGI"
          : vm.step == .harnessesAndModel && !vm.modelSaved ? "Connect & Continue" : "Continue"
        Label(title, systemImage: "arrow.right")
      }
      .disabled(vm.isTestingModel || vm.isSavingModel || codingClient.isImporting)
    }
    .padding(.horizontal, 20)
    .padding(.vertical, 12)
    .background(appearance.sidebarBg)
  }

  private func advanceOnboarding() {
    if let next = WorkspaceOnboardingViewModel.Step(rawValue: vm.step.rawValue + 1) {
      withAnimation(.easeInOut(duration: 0.15)) { vm.step = next }
    }
  }

  private func connectSelectedModel(advance: Bool) {
    Task {
      guard await vm.testSelectedModel(supervisor: supervisor),
            await vm.saveSelectedModel(supervisor: supervisor) else { return }
      if advance { advanceOnboarding() }
    }
  }

  private func finishOnboarding(launchSelectedStarter: Bool = false) {
    awaitingSignInForProvider = nil
    UserDefaults.standard.set(true, forKey: WorkspaceOnboardingViewModel.completedDefaultsKey)
    onComplete()
    if launchSelectedStarter, let selectedStarter { onLaunchStarter?(selectedStarter) }
  }
}
