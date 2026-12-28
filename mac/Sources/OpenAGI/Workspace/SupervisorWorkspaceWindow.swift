import AppKit
import SupervisorChannelsKit
import SwiftUI
import UniformTypeIdentifiers

/// Formats the crisp monochrome badge label for `coding:<chatId>` threads surfaced
/// by `FleetSupervisor` (e.g. `"OpenAGI Native · Claude"` or `"OpenAGI Native"`).
enum NativeThreadBadge {
  static func providerDisplayName(_ raw: String?) -> String? {
    guard let cleaned = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !cleaned.isEmpty else {
      return nil
    }
    switch cleaned {
    case "claude", "claude-code", "claude_code", "claudecode":
      return "Claude"
    case "codex", "codex-cli", "codex_cli":
      return "Codex"
    case "antigravity", "anti-gravity", "agy":
      return "Antigravity"
    case "opencode", "open-code", "open_code":
      return "OpenCode"
    case "cursor", "cursor-ide", "cursor_ide":
      return "Cursor"
    case "conductor":
      return "Conductor"
    case "direct", "openagi", "coding", "unknown":
      return nil
    default:
      if cleaned.contains("claude") { return "Claude" }
      if cleaned.contains("codex") { return "Codex" }
      if cleaned.contains("antigravity") { return "Antigravity" }
      if cleaned.contains("opencode") { return "OpenCode" }
      if cleaned.contains("cursor") { return "Cursor" }
      return nil
    }
  }

  static func label(
    threadKey: String,
    provider: String? = nil,
    actorLabel: String? = nil,
    codingChat: CodingChat? = nil
  ) -> String? {
    guard threadKey.hasPrefix("coding:") else { return nil }
    let resolvedProvider = providerDisplayName(provider)
      ?? providerDisplayName(codingChat?.provider)
      ?? providerDisplayName(codingChat?.executionBinding?.runner)
      ?? providerDisplayName(actorLabel)
    if let resolvedProvider {
      return "OpenAGI Native · \(resolvedProvider)"
    }
    return "OpenAGI Native"
  }

  static func compactSidebarTag(
    threadKey: String,
    provider: String? = nil,
    actorLabel: String? = nil,
    codingChat: CodingChat? = nil
  ) -> String? {
    guard threadKey.hasPrefix("coding:") else { return nil }
    if let resolvedProvider = providerDisplayName(provider)
      ?? providerDisplayName(codingChat?.provider)
      ?? providerDisplayName(codingChat?.executionBinding?.runner)
      ?? providerDisplayName(actorLabel) {
      return "Native · \(resolvedProvider)"
    }
    return "Native"
  }
}

enum WorkspaceChannel: Hashable {
  case general
  case needsYou
  case projects
  case tasks
  case sessions
  case codingWorkspace
  case activity
  case hosts
  case schedules
  case project(String)
  case subchannel(project: String, subchannel: String)
  case agentChat(String)

  /// Only Supervisor-scoped channels host the floating Supervisor bottom dock;
  /// dedicated views (Needs You, Projects, Tasks, Sessions, Coding, Activity, Hosts,
  /// Schedules, and direct agent chats) keep a clean, single-purpose stage.
  var showsSupervisorBottomDock: Bool {
    switch self {
    case .general, .project, .subchannel:
      return true
    case .needsYou, .projects, .tasks, .sessions, .codingWorkspace, .activity, .hosts, .schedules, .agentChat:
      return false
    }
  }

  /// Crisp destination label shown on the top breadcrumb Back button (e.g. `← Projects`, `← Supervisor`, `← Back`).
  var backDestinationLabel: String {
    switch self {
    case .general: return "Chat"
    case .needsYou: return "Inbox"
    case .projects: return "Projects"
    case .tasks: return "Today"
    case .sessions: return "Sessions"
    case .codingWorkspace: return "Coding"
    case .activity: return "Activity"
    case .hosts: return "Hosts"
    case .schedules: return "Schedules"
    case let .project(name): return "#\(name)"
    case let .subchannel(project, _): return "#\(project)"
    case .agentChat: return "Back"
    }
  }
}

/// Pure MRU persistence & fallback resolution for the collapsible `Recents` sidebar section.
enum SidebarRecentSessionsHelper {
  static func parseKeys(_ raw: String, limit: Int = 8) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for part in raw.split(separator: "|") {
      let key = String(part).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !key.isEmpty, seen.insert(key).inserted else { continue }
      out.append(key)
      if out.count >= limit { break }
    }
    return out
  }

  static func serializeKeys(_ keys: [String], limit: Int = 8) -> String {
    var seen = Set<String>()
    var deduped: [String] = []
    for raw in keys {
      let key = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !key.isEmpty, seen.insert(key).inserted else { continue }
      deduped.append(key)
      if deduped.count >= limit { break }
    }
    return deduped.joined(separator: "|")
  }

  static func recordVisit(_ threadKey: String, into raw: String, limit: Int = 8) -> String {
    let clean = threadKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty else { return raw }
    let existing = parseKeys(raw, limit: limit).filter { $0 != clean }
    return serializeKeys([clean] + existing, limit: limit)
  }

  static func resolveRecents(
    mruKeys: [String],
    briefs: [SupervisorSessionBrief],
    limit: Int = CodingSessionRecents.visibleLimit
  ) -> [SupervisorSessionBrief] {
    CodingSessionRecents.resolve(keys: mruKeys, rows: briefs, key: \.id, limit: limit)
  }
}

enum WorkspaceComposerMode: String, CaseIterable, Identifiable {
  case chat
  case startTask
  var id: String { rawValue }
  var label: String { self == .chat ? "Chat" : "Start Task" }
}

@MainActor
final class SupervisorWorkspaceNavigation: ObservableObject {
  @Published var selectedChannel: WorkspaceChannel? = .general
  /// Reopening a retained window or selecting Supervisor again doesn't remount the transcript.
  @Published private(set) var supervisorPresentation = 0

  func openSupervisor() {
    selectedChannel = .general
    supervisorPresentation &+= 1
  }

  /// A Needs You question to select and open in the inspector (a deep link
  /// or the review snapshot); the workspace clears it once opened.
  @Published var requestedQuestionID: String? = nil
  /// A thread to open in the inspector by its fleet key (a Command-K
  /// result); the workspace clears it once opened.
  @Published var requestedSessionKey: String? = nil
  /// A quick action chosen from Command-K (e.g. 1-click Import wizard or Onboarding).
  @Published var requestedQuickAction: FleetSearchQuickAction? = nil
  /// Triggers the native 4-step In-App Mac Onboarding sheet (first run or replay).
  @Published var requestedOnboarding: Bool = false
  /// The Command-K palette over this window.
  let search: FleetSearchPaletteModel

  init(search: FleetSearchPaletteModel? = nil) {
    self.search = search ?? FleetSearchPaletteModel()
  }
}

@MainActor
final class SupervisorWindowController {
  static let shared = SupervisorWindowController()
  private var window: NSWindow?
  private let navigation = SupervisorWorkspaceNavigation()

  func showQuestion(_ id: String) {
    navigation.requestedQuestionID = id
  }

  func showSession(_ key: String) {
    navigation.requestedSessionKey = key
  }

  func showOnboarding() {
    navigation.requestedOnboarding = true
    show(channel: .general)
  }

  func show(channel: WorkspaceChannel? = nil) {
    if channel == .general || (channel == nil && window?.isVisible == false && navigation.selectedChannel == .general) {
      navigation.openSupervisor()
    } else if let channel {
      navigation.selectedChannel = channel
    }
    if AppState.shared.showsInDock {
      AppDelegate.applyActivationPolicy(showsInDock: true)
    }
    if let win = window {
      win.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
      Task {
        await SharedSupervisorClient.shared.refreshAll()
        await FleetConsumer.shared.refresh()
        await PendingApprovalConsumer.shared.refresh()
        await WorkspaceInfraStore.shared.refreshLoadBalancer(force: true)
      }
      return
    }
    let root = SupervisorWorkspaceView(nav: navigation)
      .frame(minWidth: 860, minHeight: 580)
    let host = NSHostingController(rootView: root)
    let win = NSWindow(contentViewController: host)
    win.title = "OpenAGI"
    win.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
    win.titlebarAppearsTransparent = true
    win.titleVisibility = .hidden
    win.isMovableByWindowBackground = false
    win.backgroundColor = WorkspaceAppearanceStore.shared.canvasNSColor
    win.appearance = WorkspaceAppearanceStore.shared.nsAppearance
    win.setContentSize(NSSize(width: 1220, height: 760))
    win.center()
    win.setFrameAutosaveName("OpenAGISupervisorWorkspace")
    win.isReleasedWhenClosed = false
    win.collectionBehavior = [.managed, .participatesInCycle]
    self.window = win
    win.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  /// Command-K, from any OpenAGI window (View > Search, the app's main
  /// menu): brings the workspace forward with the palette open. In the
  /// workspace itself it opens the palette, puts the cursor back in it, or
  /// closes it when the cursor is already there.
  func toggleSearch() {
    let search = navigation.search
    if let win = window, win.isVisible, win.isKeyWindow {
      search.handle(.commandK(fieldFocused: search.fieldFocused))
      return
    }
    show()
    if search.isOpen {
      search.focusField()
    } else {
      search.handle(.commandK(fieldFocused: false))
    }
  }
}

private struct StarterPrompt: Identifiable {
  let id: String
  let symbol: String
  let title: String
  let detail: String
  let prompt: String
}

private let supervisorStarters: [StarterPrompt] = [
  StarterPrompt(
    id: "needs",
    symbol: "bell.badge",
    title: "Summarize what needs me",
    detail: "Prioritized decisions, blockers, and tool approvals across projects",
    prompt: "Summarize everything currently waiting on my decision across all active sessions."
  ),
  StarterPrompt(
    id: "sessions",
    symbol: "terminal",
    title: "Check active coding sessions",
    detail: "Status, current branch or PR state, and next suggested step",
    prompt: "Give me a quick status brief on all running and idle coding sessions."
  ),
  StarterPrompt(
    id: "task",
    symbol: "checklist",
    title: "Track a new follow-up task",
    detail: "Capture a task in my synced queue for later review",
    prompt: "Add a task to my queue: "
  )
]

enum MacLaunchModelCatalog {
  static let defaultModels: [MacModelOption] = [
    MacModelOption(id: "gpt-6.3-astra", label: "GPT-6.3 Astra"),
    MacModelOption(id: "gpt-6.2-sol", label: "GPT-6.2 Sol"),
    MacModelOption(id: "gpt-6.1-sol", label: "GPT-6.1 Sol"),
    MacModelOption(id: "claude-opus-5-6", label: "Claude Opus 5.6"),
    MacModelOption(id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6"),
    MacModelOption(id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5"),
    MacModelOption(id: "claude-opus-5-5", label: "Claude Opus 5.5")
  ]

  static func resolveLaunchModels(
    sessionSettings: [FleetSessionSettings],
    hierarchyProjects: [FleetHierarchyProject],
    loadBalancerPools: [LoadBalancerProviderPool],
    activeModelId: String? = nil,
    currentSelection: String? = nil
  ) -> [MacModelOption] {
    var discovered: [MacModelOption] = []
    var seen = Set<String>()

    func appendUnique(id rawId: String?, label rawLabel: String? = nil) {
      guard let id = rawId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else { return }
      let key = id.lowercased()
      guard !seen.contains(key) else { return }
      seen.insert(key)
      let trimmedLabel = rawLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let label = trimmedLabel.isEmpty ? MacModelOption.displayName(for: id) : trimmedLabel
      discovered.append(MacModelOption(id: id, label: label))
    }

    for settings in sessionSettings {
      for option in settings.availableModels where option.selectable {
        appendUnique(id: option.id, label: option.label)
      }
    }

    for pool in loadBalancerPools {
      for modelId in pool.models {
        appendUnique(id: modelId, label: MacModelOption.displayName(for: modelId))
      }
    }

    for project in hierarchyProjects {
      for theme in project.themes {
        for session in theme.sessions {
          appendUnique(id: session.model, label: MacModelOption.displayName(for: session.model))
        }
      }
    }

    var result = discovered.isEmpty ? defaultModels : discovered
    var resultKeys = Set(result.map { $0.id.lowercased() })

    if let active = activeModelId?.trimmingCharacters(in: .whitespacesAndNewlines),
       !active.isEmpty,
       !resultKeys.contains(active.lowercased()) {
      result.insert(MacModelOption(id: active, label: MacModelOption.displayName(for: active)), at: 0)
      resultKeys.insert(active.lowercased())
    }

    if let selected = currentSelection?.trimmingCharacters(in: .whitespacesAndNewlines),
       !selected.isEmpty,
       !resultKeys.contains(selected.lowercased()) {
      result.insert(MacModelOption(id: selected, label: MacModelOption.displayName(for: selected)), at: 0)
    }

    return result
  }

  static func preferredModel(from options: [MacModelOption]) -> MacModelOption? {
    options.max { lhs, rhs in
      let left = modelSortKey(lhs.id)
      let right = modelSortKey(rhs.id)
      if left.version != right.version {
        for (l, r) in zip(left.version, right.version) where l != r { return l < r }
        return left.version.count < right.version.count
      }
      if left.variantRank != right.variantRank { return left.variantRank < right.variantRank }
      return lhs.id.localizedCaseInsensitiveCompare(rhs.id) == .orderedDescending
    }
  }

  private static func modelSortKey(_ id: String) -> (version: [Int], variantRank: Int) {
    let parts = id.replacingOccurrences(of: "_", with: "-").split(separator: "-").map(String.init)
    let numericParts = parts.dropFirst().prefix(while: { token in
      !token.isEmpty && token.split(separator: ".").allSatisfy { $0.allSatisfy({ $0.isNumber }) }
    })
    let numeric = numericParts.flatMap { $0.split(separator: ".").compactMap { Int($0) } }
    let variant = parts.dropFirst(1 + numericParts.count).joined(separator: " ").lowercased()
    let rank = variant.contains("astra") ? 4 : variant.contains("opus") ? 3 : variant.contains("sol") ? 2 : variant.contains("terra") ? 1 : 0
    return (numeric, rank)
  }
}

struct SupervisorWorkspaceView: View {
  @ObservedObject var nav: SupervisorWorkspaceNavigation
  @ObservedObject private var app = AppState.shared
  @ObservedObject var supervisor = SharedSupervisorClient.shared
  /// Observed so the composer's busy line follows the tray menu at once.
  @AppStorage(BusySendBehavior.defaultsKey) private var busySendPreference = BusySendBehavior.default.rawValue
  @AppStorage("workspace.pinnedAgentKeys") private var pinnedAgentKeysRaw = ""
  @AppStorage("workspace.sidebarPinnedCollapsed") private var sidebarPinnedCollapsed = false
  @AppStorage("workspace.sidebarRecentsCollapsed") private var sidebarRecentsCollapsed = false
  @AppStorage("workspace.sidebarSystemExpanded") private var sidebarSystemExpanded = false
  @AppStorage("workspace.recentSessionKeys") private var recentSessionKeysRaw = ""
  @AppStorage("workspace.sidebarGroupMode") private var sidebarGroupModeRaw = "status"
  @AppStorage("workspace.showEmptyProjects") private var showEmptyProjects = false
  @AppStorage(ChatLinkOpenMode.storageKey) private var chatLinkOpenModeRaw = ChatLinkOpenMode.defaultBrowser.rawValue
  @ObservedObject private var chatLinkOpener = ChatLinkOpener.shared
  @ObservedObject private var fleet = FleetConsumer.shared
  @ObservedObject private var approvals = PendingApprovalConsumer.shared
  @ObservedObject private var codingClient = CodingWorkspaceClient.shared
  @ObservedObject private var infraStore = WorkspaceInfraStore.shared
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared
  @StateObject private var dictation = WorkspaceDictationController()

  @State private var sidebarVisible: Bool = true
  @State private var showAppearancePopover: Bool = false
  @State private var showSettingsPopover: Bool = false
  @State private var searchQuery = ""
  @State private var composerText = ""
  @State private var composerImages: [WorkspaceImageAttachment] = []
  @State private var composerStatusNote: String? = nil
  @State private var isDropTargeted = false
  @State private var inlineChatOpen = false
  @State private var showAttachPopover = false
  @State private var newTaskTitle = ""
  @State private var staleCleanupPreview: MacStaleAgentTasksCleanupPreview? = nil
  @State private var showStaleCleanupSheet = false
  @AppStorage("workspace.dismissedAgentCleanupBanner") private var dismissedAgentCleanupBanner = false
  @FocusState private var composerFocused: Bool
  @State private var hostWindow: NSWindow?
  @State private var pasteKeyMonitor: Any?

  @State private var showNeedsYouUpdates = false
  /// Sidebar projects the owner opened or closed by hand; the rest follow
  /// the default (open when something waits on you or it is selected).
  @State private var expandedProjects: Set<String> = []
  @State private var collapsedProjects: Set<String> = []
  @State private var showWorkspacesFilterPopover: Bool = false
  @State private var expandedStatusBuckets: Set<SupervisorWorkspaceStatusBucket> = []
  @State private var collapsedStatusProjects: Set<String> = []
  @State private var expandedStatusProjectCaps: Set<String> = []
  @FocusState private var needsYouListFocused: Bool
  @State private var expandedThreadKeys: Set<String> = []
  @State private var threadReplyText: [String: String] = [:]
  @State private var threadReplyImages: [String: [WorkspaceImageAttachment]] = [:]
  @State private var threadReplyQueues: [String: [QueuedSupervisorMessage]] = [:]
  @State private var threadReplyBusy: Set<String> = []
  @State private var threadReplyTasks: [String: Task<Void, Never>] = [:]
  @State private var threadReplyTaskTokens: [String: UUID] = [:]
  @State private var threadReplyFeedback: [String: FleetNote] = [:]
  @State private var optimisticAgentMessages: [String: [OptimisticAgentMessage]] = [:]
  @State private var lastAgentSendAt: [String: Date] = [:]
  @State private var threadAttachPopoverSlot: String? = nil
  @FocusState private var focusedThreadSlot: String?
  @State private var focusedThreadRootID: String? = nil
  @State private var threadOverlayComposerText: String = ""
  @State private var threadOverlayAlsoSendToMain: Bool = false
  @State private var focusedThreadDrafts: [String: String] = [:]
  @FocusState private var threadOverlayComposerFocused: Bool

  @State private var showNewSessionCreator = false
  @State private var newSessionWorkspace = ""
  @State private var newSessionModel = ""
  @State private var newSessionEffort = "medium"
  @State private var newSessionLocation = "openagi"
  @State private var newSessionTitle = ""
  @State private var newSessionPrompt = ""
  @State private var newSessionImages: [WorkspaceImageAttachment] = []
  @State private var isStartingSession = false
  @State private var newSessionNote: FleetNote? = nil

  private var defaultAgentLocation: String {
    FleetPreferences.normalizedAgentLocation(fleet.status?.preferences?.defaultAgentLocation)
  }

  private var defaultAgentLocationName: String {
    defaultAgentLocation == "paseo" ? "Paseo" : "OpenAGI"
  }

  private var quickLaunchModelOptions: [MacModelOption] {
    MacLaunchModelCatalog.resolveLaunchModels(
      sessionSettings: Array(fleet.sessionSettings.values),
      hierarchyProjects: fleet.hierarchyProjects,
      loadBalancerPools: infraStore.loadBalancer?.providers ?? [],
      activeModelId: supervisor.activeModelId,
      currentSelection: newSessionModel
    )
  }

  /// The load balancer is the source of truth for models that can actually run
  /// on this installation. Curated values remain an offline fallback; a newly
  /// advertised model must appear without a Mac app update.
  private func liveLoadBalancerOptions(for ids: Set<String>) -> [MacModelOption] {
    var seen = Set<String>()
    var result: [MacModelOption] = []
    for pool in infraStore.loadBalancer?.providers ?? [] where ids.contains(pool.id.lowercased()) {
      for raw in pool.models {
        let id = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty, seen.insert(id.lowercased()).inserted else { continue }
        result.append(MacModelOption(id: id, label: MacModelOption.displayName(for: id)))
      }
    }
    return result
  }

  private var liveCodexModelOptions: [MacModelOption] {
    if let ids = supervisor.catalogModels["openai"] {
      return ids.map { MacModelOption(id: $0, label: MacModelOption.displayName(for: $0)) }
    }
    let live = liveLoadBalancerOptions(for: ["codex", "openai", "codex-cli"])
    return live
  }

  private var liveClaudeModelOptions: [MacModelOption] {
    if let ids = supervisor.catalogModels["anthropic"] {
      return ids.map { MacModelOption(id: $0, label: MacModelOption.displayName(for: $0)) }
    }
    let live = liveLoadBalancerOptions(for: ["claude", "anthropic", "claude-cli"])
    return live
  }

  @State private var inspectorSelection: WorkspaceInspectorSelection? = nil
  @State private var inboxSelection: WorkspaceInspectorSelection? = nil
  @State private var highlightedInboxOptionIndex: Int? = nil
  @State private var isInspectorOpen: Bool = true
  @State private var rightRailTab: SupervisorRightRailTab = .requests
  @State private var rightRailInspectedProjectId: String? = nil
  @State private var selectedBoardProjectId: String? = nil
  @State private var previousChannelWasProjects: Bool = false
  @State private var channelHistory: [WorkspaceChannel] = []
  @State private var isNavigatingBack: Bool = false
  @State private var selectedTaskStateFilter: SupervisorBoardTaskState = .all
  @State private var activeLabelFilters: Set<String> = []
  @State private var composerMode: WorkspaceComposerMode = .chat
  @State private var composerClaimInPaseo: Bool = true
  @State private var claimingTaskIDs: Set<String> = []
  @State private var showNewProjectPopover: Bool = false
  @State private var showBackgroundWatchesPopover: Bool = false
  @State private var expandedLiveTrace: Bool = false
  @State private var expandedMessageTraces: Set<String> = []
  @State private var expandedUserMessageIDs: Set<String> = []
  @State private var newProjectName: String = ""
  @State private var isAgentScrollAtBottom: Bool = true
  @State private var newProjectTheme: String = ""
  @State private var newProjectAlias: String = ""
  @State private var organizingSessionKey: String? = nil
  @State private var organizeProjectDraft: String = ""
  @State private var organizeThemeDraft: String = ""
  private enum SupervisorReplyTarget: Equatable {
    case agent(threadKey: String, title: String, project: String?)
    case message(id: String, preview: String)
  }

  @State private var showImportMigrationSheet: Bool = false
  @State private var showOnboardingSheet: Bool = false
  @State private var showQuickNewAgentSheet: Bool = false
  @State private var showSecretHandoffSheet: Bool = false
  @State private var secretHandoffTargetKey: String? = nil
  @State private var secretHandoffEnvName: String? = nil
  @State private var composerReplyTarget: SupervisorReplyTarget? = nil
  @State private var showPulseApprovalsPopover: Bool = false
  @State private var showPulseAgentsPopover: Bool = false
  @State private var requestedScrollMessageID: String? = nil
  @State private var highlightedMessageID: String? = nil
  /// Reference-type store for derived workspace snapshots so cache updates never
  /// duplicate large Swift dictionaries/arrays across `@State` copies or trigger
  /// redundant second SwiftUI render passes (zero `@Published` properties).
  @StateObject private var derivedCache = SupervisorWorkspaceDerivedCache()
  @State private var hasVisitedGeneral = false
  @State private var hasVisitedNeedsYou = false

  private var cachedChatPulse: SupervisorChatPulseSnapshot { derivedCache.chatPulse }
  private var cachedPendingApprovalCodes: Set<String> { derivedCache.pendingApprovalCodes }
  private var cachedBackgroundWatches: [SupervisorBackgroundWatch] { derivedCache.backgroundWatches }
  private var cachedSessionBriefs: [SupervisorSessionBrief] { derivedCache.sessionBriefs }
  private var cachedDecisionItems: [SupervisorDecisionItem] { derivedCache.decisionItems }
  private var cachedOpenQuestionThreadKeys: Set<String> { derivedCache.openQuestionThreadKeys }
  private var cachedProjectDisplayNameMap: [String: String] { derivedCache.projectDisplayNameMap }
  private var cachedProjectChannels: [SupervisorChannelSummary] { derivedCache.projectChannels }
  private var cachedPinnedSidebarProjects: [SupervisorChannelSummary] { derivedCache.pinnedSidebarProjects }
  private var cachedPinnedSessions: [SupervisorSessionBrief] { derivedCache.pinnedSessions }
  private var cachedRecentSessions: [SupervisorSessionBrief] { derivedCache.recentSessions }
  private var cachedStatusBuckets: [SupervisorStatusBucketGroup] { derivedCache.statusBuckets }
  private var cachedThreadsByKey: [String: FleetThread] { derivedCache.threadsByKey }
  private var cachedProjectsSummary: ProjectsBoardSummary { derivedCache.projectsSummary }
  private var cachedNeedsYouLayout: NeedsYouLayout { derivedCache.needsYouLayout }
  private var cachedAvailableBoardLabels: [SupervisorBoardLabel] { derivedCache.availableBoardLabels }
  private var cachedWaitingProjectsWithoutQuestions: [ProjectBoardItem] { derivedCache.waitingProjectsWithoutQuestions }

  struct SidebarDerivedCacheKey: Equatable {
    let stateRevision: UInt64
    let hierarchyRevision: UInt64
    let detailsCount: Int
    let migratedRecents: [String]
    let pinnedAgentKeysRaw: String
    let recentSessionKeysRaw: String
    let showEmptyProjects: Bool
  }

  private var sidebarDerivedCacheKey: SidebarDerivedCacheKey {
    SidebarDerivedCacheKey(
      stateRevision: fleet.stateRevision,
      hierarchyRevision: fleet.hierarchyRevision,
      detailsCount: fleet.details.count,
      migratedRecents: fleet.migratedRecents,
      pinnedAgentKeysRaw: pinnedAgentKeysRaw,
      recentSessionKeysRaw: recentSessionKeysRaw,
      showEmptyProjects: showEmptyProjects
    )
  }

  struct NeedsYouCacheKey: Equatable {
    let stateRevision: UInt64
    let hierarchyRevision: UInt64
    let portfolioRevision: UInt64
    let liveAuthoritative: Bool
    let actedIDs: Set<String>
    let cardBriefCount: Int
    let taskCount: Int
    let taskTagsHash: Int
    let query: String
    let labelFilters: Set<String>
  }

  private var needsYouCacheKey: NeedsYouCacheKey {
    var hasher = Hasher()
    for task in supervisor.allTasks {
      hasher.combine(task.id)
      if let tags = task.tags {
        for tag in tags { hasher.combine(tag) }
      }
    }
    return NeedsYouCacheKey(
      stateRevision: fleet.stateRevision,
      hierarchyRevision: fleet.hierarchyRevision,
      portfolioRevision: fleet.portfolioRevision,
      liveAuthoritative: fleet.lastFetchedAt != nil,
      actedIDs: fleet.activeActedQuestionIDs,
      cardBriefCount: fleet.cardBriefs.count,
      taskCount: supervisor.allTasks.count,
      taskTagsHash: hasher.finalize(),
      query: trimmedQuery,
      labelFilters: activeLabelFilters
    )
  }

  private var pulseCacheKey: String {
    SupervisorChatPulseCalculator.cacheKey(
      messages: supervisor.messages,
      threads: fleet.threads,
      fleetRevision: fleet.stateRevision,
      lastFetchedAt: nil
    )
  }

  private var fleetWatchesCacheKey: String {
    "\(fleet.stateRevision):\(fleet.threads.count):\(fleet.questions.count)"
  }

  private var sessionBriefsCacheKey: String {
    "\(fleet.stateRevision):\(fleet.hierarchyRevision):\(fleet.threads.count):\(fleet.hierarchyProjects.count)"
  }

  private var projectsSummaryCacheKey: String {
    "\(fleet.stateRevision):\(fleet.hierarchyRevision):\(fleet.portfolioRevision):\(fleet.threads.count):\(fleet.questions.count):\(fleet.hierarchyProjects.count)"
  }

  private var statusBucketsCacheKey: String {
    "\(sessionBriefsCacheKey):\(fleet.questions.count):\(pinnedProjectKeys.sorted().joined(separator: ","))"
  }

  private var activeChannel: WorkspaceChannel {
    nav.selectedChannel ?? .general
  }

  private var pinnedAgentKeys: Set<String> {
    SupervisorChannelGrouping.parsePinnedKeys(pinnedAgentKeysRaw)
  }

  private func togglePinAgent(_ key: String) {
    var next = pinnedAgentKeys
    if next.contains(key) {
      next.remove(key)
    } else {
      next.insert(key)
    }
    pinnedAgentKeysRaw = SupervisorChannelGrouping.serializePinnedKeys(next)
  }

  private var openQuestionThreadKeys: Set<String> {
    cachedOpenQuestionThreadKeys
  }

  private func computeOpenQuestionThreadKeys() -> Set<String> {
    var keys = Set<String>()
    for q in fleet.questions where fleet.isActionableInInbox(q)
      && (q.kind ?? "").lowercased() != "open" {
      if let k = q.threadKey, !k.isEmpty { keys.insert(k) }
      for k in q.threadKeys where !k.isEmpty { keys.insert(k) }
    }
    return keys
  }

  private var failedThreadKeys: Set<String> {
    let now = Date()
    let maxAge: TimeInterval = 48 * 3600
    let nonFailedStates: Set<String> = ["needs-human", "waiting", "waiting-human", "done", "idle-no-pr", "ready-needs-human"]
    var keys = Set<String>()
    for t in fleet.threads {
      guard t.health?.lowercased() == "red",
            t.muted == nil,
            !nonFailedStates.contains((t.state ?? "").lowercased()),
            let iso = t.lastActivityAt,
            let date = SupervisorChannelGrouping.parseFlexibleISO8601(iso),
            now.timeIntervalSince(date) <= maxAge else {
        continue
      }
      keys.insert(t.key)
    }
    for q in fleet.questions where (q.kind ?? "").lowercased() == "session-error" {
      if let k = q.threadKey, !k.isEmpty { keys.insert(k) }
      for k in q.threadKeys where !k.isEmpty { keys.insert(k) }
    }
    return keys
  }

  private var readyReviewThreadKeys: Set<String> {
    var keys = Set<String>()
    for t in fleet.threads {
      if let pr = t.pr, (pr.state ?? "OPEN").uppercased() == "OPEN" {
        keys.insert(t.key)
      }
    }
    for q in fleet.questions where ["completed", "ready"].contains((q.kind ?? "").lowercased()) {
      if let k = q.threadKey, !k.isEmpty { keys.insert(k) }
      for k in q.threadKeys where !k.isEmpty { keys.insert(k) }
    }
    return keys
  }

  private var pinnedAndActiveSidebarSessions: [SupervisorSessionBrief] {
    SupervisorChannelGrouping.pinnedAndActiveSessions(
      from: sessionBriefs,
      pinnedKeys: pinnedAgentKeys,
      openQuestionThreadKeys: openQuestionThreadKeys,
      limit: 8
    )
  }

  private func sessionBrief(for threadKey: String) -> SupervisorSessionBrief? {
    sessionBriefs.first(where: { $0.id == threadKey })
  }

  private func isActiveAgentState(_ state: String) -> Bool {
    let lower = state.lowercased()
    return lower == "running" || lower == "initializing"
  }

  private func agentDisplayName(for threadKey: String) -> String {
    if let brief = sessionBrief(for: threadKey), !brief.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return brief.title
    }
    if let thread = fleet.thread(threadKey), !thread.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return thread.name
    }
    if let detailTitle = fleet.details[threadKey]?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !detailTitle.isEmpty {
      return detailTitle
    }
    if threadKey.hasPrefix("coding:") {
      let chatId = String(threadKey.dropFirst("coding:".count))
      if let chatTitle = codingClient.chat(for: chatId)?.title.trimmingCharacters(in: .whitespacesAndNewlines), !chatTitle.isEmpty {
        return chatTitle
      }
    }
    return threadKey
  }

  private func nativeBadgeLabel(for threadKey: String) -> String? {
    guard threadKey.hasPrefix("coding:") else { return nil }
    let chatId = String(threadKey.dropFirst("coding:".count))
    let thread = fleet.thread(threadKey)
    return NativeThreadBadge.label(
      threadKey: threadKey,
      provider: thread?.provider ?? hierarchyProvider(for: threadKey),
      actorLabel: thread?.actorLabel ?? hierarchyActorLabel(for: threadKey),
      codingChat: codingClient.chat(for: chatId)
    )
  }

  private func nativeSidebarTag(for threadKey: String) -> String? {
    guard threadKey.hasPrefix("coding:") else { return nil }
    let chatId = String(threadKey.dropFirst("coding:".count))
    let thread = fleet.thread(threadKey)
    return NativeThreadBadge.compactSidebarTag(
      threadKey: threadKey,
      provider: thread?.provider ?? hierarchyProvider(for: threadKey),
      actorLabel: thread?.actorLabel ?? hierarchyActorLabel(for: threadKey),
      codingChat: codingClient.chat(for: chatId)
    )
  }

  /// What Needs You shows: actionable decisions plus tool approvals. FYIs,
  /// completions (needsYou false), and hidden compiled lifecycles (`enriching`,
  /// `auto_handled`) are excluded from the count.
  private var waitingTotal: Int {
    let visibleFlags = fleet.questions.map { q -> Bool? in
      let card = fleet.cardBriefs[q.id]
      if q.isHiddenCompiledLifecycle || card?.isHiddenCompiledLifecycle == true {
        return false
      }
      let status = card?.compiledDecision?.status ?? q.compiledDecision?.status
      let needsYou = card?.needsYou ?? q.needsYou
      return SupervisorAttentionCounting.isVisibleCompiledCard(status: status, needsYou: needsYou)
    }
    return SupervisorAttentionCounting.needsYouTotal(
      needsYouFlags: visibleFlags,
      pendingApprovals: approvals.items.count
    )
  }

  /// Single canonical live running/waiting-CI count shared across the top bar pill,
  /// sidebar Supervisor badge, and Projects Status Board.
  private var liveCounts: FleetLiveCount.Snapshot {
    FleetLiveCount.compute(threads: fleet.threads, portfolio: fleet.portfolio)
  }

  private var runningCount: Int {
    liveCounts.running
  }

  private var decisionItems: [SupervisorDecisionItem] {
    cachedDecisionItems
  }

  private func computeDecisionItems() -> [SupervisorDecisionItem] {
    let byKey = Dictionary(fleet.threads.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
    return fleet.questions.filter { fleet.isActionableInInbox($0) }.map { q in
      let card = fleet.cardBriefs[q.id]
      let compiled = card?.compiledDecision ?? q.compiledDecision
      let linked = q.threadKey.flatMap { byKey[$0] }
      let proj = SupervisorChannelGrouping.normalizeProject(
        explicit: compiled?.project.isEmpty == false ? compiled?.project : q.project,
        repo: linked?.repo,
        workspace: linked?.workspace,
        cwd: linked?.cwd
      )
      let headline = compiled?.title.trimmingCharacters(in: .whitespacesAndNewlines)
      return SupervisorDecisionItem(
        id: q.id,
        project: proj,
        subchannel: compiled?.subchannel ?? q.subchannel ?? linked?.subchannel,
        headline: (headline?.isEmpty == false ? headline : nil) ?? q.decisionHeadline ?? q.title,
        fact: compiled?.blocker ?? q.decisionFact,
        kindLabel: q.kind ?? "Needs you",
        risky: q.risky,
        noticedAtISO: q.askedTime
      )
    }
  }

  private var sessionBriefs: [SupervisorSessionBrief] {
    cachedSessionBriefs
  }

  private func computeSessionBriefs() -> [SupervisorSessionBrief] {
    var hierarchyMetaByKey: [String: (project: String, theme: String?)] = [:]
    for proj in fleet.hierarchyProjects {
      for th in proj.themes {
        let cleanTheme = th.name.caseInsensitiveCompare("General & Standalone") == .orderedSame ? nil : th.name
        for s in th.sessions {
          hierarchyMetaByKey[s.key] = (proj.name, cleanTheme)
        }
      }
    }

    var seen = Set<String>()
    var out: [SupervisorSessionBrief] = fleet.threads.map { t in
      seen.insert(t.key)
      let hMeta = hierarchyMetaByKey[t.key]
      let proj = SupervisorChannelGrouping.normalizeProject(
        explicit: t.project ?? hMeta?.project,
        repo: t.repo,
        workspace: t.workspace,
        cwd: t.cwd
      )
      let sub = t.subchannel ?? hMeta?.theme.map { "\(proj)/\($0)" }
      return SupervisorSessionBrief(
        id: t.key,
        project: proj,
        subchannel: sub,
        theme: hMeta?.theme ?? "General",
        title: t.name,
        host: t.host,
        cwd: t.cwd,
        state: t.state ?? "idle",
        lastActivityISO: t.lastActivityAt
      )
    }

    for proj in fleet.hierarchyProjects {
      let normProj = SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo)
      for th in proj.themes {
        let cleanTheme = th.name.caseInsensitiveCompare("General & Standalone") == .orderedSame ? nil : th.name
        let sub = cleanTheme.map { "\(normProj)/\($0)" }
        for s in th.sessions where seen.insert(s.key).inserted {
          out.append(SupervisorSessionBrief(
            id: s.key,
            project: normProj,
            subchannel: sub,
            theme: cleanTheme ?? "General",
            title: s.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? s.title! : s.key,
            host: s.host,
            cwd: s.cwd,
            state: s.state ?? "idle",
            lastActivityISO: s.lastActivityAt
          ))
        }
      }
    }
    return out
  }

  private var pinnedProjectKeys: Set<String> {
    Set(
      fleet.hierarchyProjects
        .filter(\.pinned)
        .map { SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo).lowercased() }
        .filter { !$0.isEmpty && $0 != "general" }
    )
  }

  private var preferredProjectDisplayNames: [String] {
    fleet.hierarchyProjects.map {
      SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo)
    }
  }

  private var projectDisplayNameMap: [String: String] {
    cachedProjectDisplayNameMap
  }

  private var projectChannels: [SupervisorChannelSummary] {
    cachedProjectChannels
  }

  private var pinnedSidebarProjects: [SupervisorChannelSummary] {
    cachedPinnedSidebarProjects
  }

  private func recomputeSessionAndSidebarCaches() {
    let briefs = computeSessionBriefs()
    let decisions = computeDecisionItems()
    let openKeys = computeOpenQuestionThreadKeys()
    let pinnedKeys = pinnedProjectKeys
    let preferredNames = preferredProjectDisplayNames
    let displayMap = SupervisorChannelGrouping.canonicalProjectDisplayNames(
      preferred: preferredNames,
      items: decisions,
      sessions: briefs
    )
    var base = SupervisorChannelGrouping.projectChannels(
      from: decisions,
      sessions: briefs,
      pinnedProjects: pinnedKeys,
      preferredDisplayNames: preferredNames
    )
    var seen = Set(base.map { (displayMap[$0.id.replacingOccurrences(of: "project:", with: "")] ?? $0.displayName.replacingOccurrences(of: "# ", with: "")).lowercased() })
    for proj in fleet.hierarchyProjects {
      let norm = SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo)
      let key = norm.lowercased()
      let total = proj.counts?.total ?? 0
      let running = proj.counts?.running ?? 0
      let hasSessions = total > 0 || running > 0 || proj.themes.contains(where: { !$0.sessions.isEmpty })
      let isPinnedProject = proj.pinned || pinnedKeys.contains(key)
      guard key != "general", (showEmptyProjects || hasSessions || isPinnedProject), seen.insert(key).inserted else { continue }
      let canonical = displayMap[key] ?? norm
      base.append(SupervisorChannelSummary(
        id: "project:\(key)",
        kind: .project(canonical),
        displayName: "# \(canonical)",
        waitingCount: 0,
        runningCount: running,
        totalCount: total,
        isPinned: isPinnedProject
      ))
    }
    let filtered = showEmptyProjects
      ? base
      : base.filter { $0.isPinned || $0.waitingCount > 0 || $0.runningCount > 0 || $0.totalCount > 0 }
    let sortedProjects = filtered.sorted { lhs, rhs in
      if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
      if lhs.waitingCount != rhs.waitingCount { return lhs.waitingCount > rhs.waitingCount }
      if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
      let lName = displayMap[lhs.id.replacingOccurrences(of: "project:", with: "")] ?? lhs.displayName
      let rName = displayMap[rhs.id.replacingOccurrences(of: "project:", with: "")] ?? rhs.displayName
      return lName.localizedCaseInsensitiveCompare(rName) == .orderedAscending
    }
    let pinnedSessions = SupervisorChannelGrouping.pinnedAndActiveSessions(
      from: briefs,
      pinnedKeys: pinnedAgentKeys,
      openQuestionThreadKeys: openKeys,
      limit: 8
    )
    let recentKeys = SidebarRecentSessionsHelper.parseKeys(recentSessionKeysRaw) + fleet.migratedRecents
    let offlineBriefs = recentKeys.compactMap { key -> SupervisorSessionBrief? in
      guard let detail = fleet.details[key] else { return nil }
      return SupervisorSessionBrief(id: key, project: detail.workspace ?? "General", title: detail.title ?? key)
    }
    let recentSessions = SidebarRecentSessionsHelper.resolveRecents(
      mruKeys: recentKeys,
      briefs: briefs + offlineBriefs
    )
    let statusBuckets = SupervisorChannelGrouping.statusBucketGroups(
      from: briefs,
      openQuestionThreadKeys: openKeys,
      readyReviewThreadKeys: readyReviewThreadKeys,
      failedThreadKeys: failedThreadKeys,
      displayMap: displayMap,
      pinnedProjects: pinnedKeys,
      authoritativeNeedsYou: true,
      now: Date()
    )
    derivedCache.sessionBriefs = briefs
    derivedCache.decisionItems = decisions
    derivedCache.openQuestionThreadKeys = openKeys
    derivedCache.projectDisplayNameMap = displayMap
    derivedCache.projectChannels = sortedProjects
    derivedCache.pinnedSidebarProjects = sortedProjects.filter(\.isPinned)
    derivedCache.pinnedSessions = pinnedSessions
    derivedCache.recentSessions = recentSessions
    derivedCache.statusBuckets = statusBuckets
  }

  private static func canonicalSubchannelKey(_ raw: String) -> String {
    SupervisorChannelGrouping.canonicalSubchannelKey(raw)
  }

  private static func prefersDisplayLabel(_ candidate: String, over existing: String) -> Bool {
    let c = candidate.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
    let e = existing.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
    let cIsSlug = c == c.lowercased() && !c.contains(" ")
    let eIsSlug = e == e.lowercased() && !e.contains(" ")
    if eIsSlug && !cIsSlug { return true }
    if !eIsSlug && cIsSlug { return false }
    return c.count > e.count
  }

  private func mergedSubchannels(forProject projName: String) -> [SupervisorSubchannelSummary] {
    var byKey: [String: SupervisorSubchannelSummary] = [:]
    var order: [String] = []

    func upsert(_ item: SupervisorSubchannelSummary) {
      let leaf = item.displayName.split(separator: "/").last.map(String.init) ?? item.displayName
      let key = Self.canonicalSubchannelKey(leaf)
      guard !key.isEmpty else { return }
      if let prev = byKey[key] {
        let keepNewLabel = Self.prefersDisplayLabel(item.displayName, over: prev.displayName)
        byKey[key] = SupervisorSubchannelSummary(
          id: keepNewLabel ? item.id : prev.id,
          project: prev.project,
          subchannel: keepNewLabel ? item.subchannel : prev.subchannel,
          displayName: keepNewLabel ? item.displayName : prev.displayName,
          waitingCount: prev.waitingCount + item.waitingCount,
          runningCount: max(prev.runningCount, item.runningCount),
          totalCount: max(prev.totalCount, item.totalCount)
        )
      } else {
        byKey[key] = item
        order.append(key)
      }
    }

    for item in SupervisorChannelGrouping.subchannels(forProject: projName, from: decisionItems, sessions: sessionBriefs) {
      upsert(item)
    }
    if let hProj = fleet.hierarchyProjects.first(where: {
      $0.name.caseInsensitiveCompare(projName) == .orderedSame
        || SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo).caseInsensitiveCompare(projName) == .orderedSame
    }) {
      for th in hProj.themes {
        guard th.name.caseInsensitiveCompare("General & Standalone") != .orderedSame,
              th.name.caseInsensitiveCompare(projName) != .orderedSame else { continue }
        upsert(SupervisorSubchannelSummary(
          id: "subchannel:\(projName.lowercased())/\(th.id.lowercased())",
          project: projName,
          subchannel: "\(projName)/\(th.name)",
          displayName: "/\(th.name)",
          waitingCount: 0,
          runningCount: th.counts?.running ?? 0,
          totalCount: th.counts?.total ?? 0
        ))
      }
    }
    return order.compactMap { byKey[$0] }
  }

  private var navigationTitleText: String {
    switch activeChannel {
    case .general: return "Chat"
    case .needsYou: return "Inbox"
    case .projects: return "Projects"
    case .tasks: return "Today"
    case .sessions: return "Sessions"
    case .codingWorkspace: return "Coding Projects"
    case .activity: return "Activity"
    case .hosts: return "Hosts & Load Balancer"
    case .schedules: return "Schedules"
    case let .project(name): return "#\(name)"
    case let .subchannel(project, sub):
      let leaf = sub.split(separator: "/").dropFirst().joined(separator: "/")
      return "#\(project)/\(leaf.isEmpty ? sub : leaf)"
    case let .agentChat(threadKey):
      return agentDisplayName(for: threadKey)
    }
  }

  private var navigationSubtitleText: String {
    switch activeChannel {
    case .general:
      return "Synced across Mac, Paseo, iPhone, and Even G2 · \(runningCount) running · \(waitingTotal) waiting"
    case .needsYou:
      return waitingTotal == 0 ? "Queue clear" : "\(waitingTotal) awaiting decision or approval"
    case .projects:
      let s = cachedProjectsSummary
      var parts: [String] = []
      if s.waitingOnYouProjects > 0 { parts.append("\(s.waitingOnYouProjects) waiting on you") }
      if s.movingForwardProjects > 0 { parts.append("\(s.movingForwardProjects) moving forward") }
      if s.runningAgents > 0 { parts.append("\(s.runningAgents) running") }
      if s.doneProjects > 0 { parts.append("\(s.doneProjects) done") }
      if parts.isEmpty { parts.append("\(s.totalProjects) project\(s.totalProjects == 1 ? "" : "s")") }
      return parts.joined(separator: " · ")
    case .tasks:
      return "\(supervisor.tasks.count) open task\(supervisor.tasks.count == 1 ? "" : "s") · \(supervisor.allTasks.count) total"
    case .sessions:
      let checkSuffix = SupervisorQuietCheckFormatter.badge(nextCheckISO: fleet.nextTickAt).map { " · \($0)" } ?? ""
      return "\(runningCount) running · \(sessionBriefs.count) watched\(checkSuffix)"
    case .codingWorkspace:
      return "Canonical Projects → Chats across Paseo, Codex, Claude, Conductor, and Direct"
    case .activity:
      return "\(fleet.activityEvents.count) recent event\(fleet.activityEvents.count == 1 ? "" : "s")"
    case .hosts:
      let online = infraStore.nodes.filter(\.isOnline).count
      return "\(online) online · \(runningCount) active agent\(runningCount == 1 ? "" : "s")"
    case .schedules:
      let enabledCount = infraStore.cronJobs.filter(\.enabled).count
      return "\(enabledCount) enabled · \(infraStore.cronJobs.count) total schedule\(infraStore.cronJobs.count == 1 ? "" : "s")"
    case let .project(name):
      let count = SupervisorChannelGrouping.filterSessions(sessionBriefs, project: name).count
      return "\(count) session\(count == 1 ? "" : "s") in #\(name)"
    case let .subchannel(project, sub):
      let count = SupervisorChannelGrouping.filterSessions(sessionBriefs, project: project, subchannel: sub).count
      return "\(count) session\(count == 1 ? "" : "s") in /\(sub.split(separator: "/").last ?? Substring(sub))"
    case let .agentChat(threadKey):
      let brief = sessionBrief(for: threadKey)
      let thread = fleet.thread(threadKey)
      let state = thread?.state ?? brief?.state ?? "idle"
      let projectTag: String? = brief.flatMap { $0.project.lowercased() == "general" ? nil : "#\($0.project)" }
      let parts = [
        nativeBadgeLabel(for: threadKey),
        state,
        projectTag,
        displayHostLabel(thread?.host ?? brief?.host),
        thread?.prShortRef
      ].compactMap { $0 }
      return parts.isEmpty ? threadKey : parts.joined(separator: " · ")
    }
  }

  private var activeTargetLabel: String {
    if composerMode == .startTask {
      let target = activeProjectAndSubchannel.project.map { "#\($0)" } ?? "Agent Queue"
      return composerClaimInPaseo
        ? "Create Task & Claim in Paseo (\(target))"
        : "Create Synced Task (\(target))"
    }
    switch activeChannel {
    case .general, .needsYou, .projects, .tasks, .sessions, .codingWorkspace, .activity, .hosts, .schedules, .agentChat:
      return "Synced Supervisor (Mac · Paseo · Phone · G2)"
    case let .project(name):
      return "Scoped to #\(name) · Synced Supervisor"
    case let .subchannel(project, sub):
      let leaf = sub.split(separator: "/").dropFirst().joined(separator: "/")
      return "Scoped to #\(project)/\(leaf.isEmpty ? sub : leaf) · Synced Supervisor"
    }
  }

  private var activeProjectAndSubchannel: (project: String?, subchannel: String?) {
    switch activeChannel {
    case let .project(name):
      return (name, nil)
    case let .subchannel(project, sub):
      return (project, sub)
    default:
      return (nil, nil)
    }
  }

  private var availableBoardLabels: [SupervisorBoardLabel] {
    var tags: [String] = []
    for q in fleet.questions { tags.append(contentsOf: q.labels) }
    for t in fleet.threads { tags.append(contentsOf: t.labels) }
    for tk in supervisor.allTasks { tags.append(contentsOf: tk.tags ?? []) }
    return Array(SupervisorBoardLabel.extract(from: tags).prefix(14))
  }

  private var orderedInspectorSelections: [WorkspaceInspectorSelection] {
    switch activeChannel {
    case .needsYou:
      let layout = cachedNeedsYouLayout
      let updates = showNeedsYouUpdates ? layout.updates : []
      return (layout.groups.flatMap(\.questions) + updates).map { .question($0.id) }
    case .tasks:
      return filteredBoardTasks.map { .task($0.id) }
    case .sessions, .general, .projects, .codingWorkspace, .hosts, .schedules:
      return sessionBriefs.map { .session($0.id) }
    case .activity:
      return filteredActivityEvents.map { .activity($0.id) }
    case let .project(name):
      return projectDecisionQuestions(name, subchannel: nil).map { .question($0.id) }
        + SupervisorChannelGrouping.filterSessions(sessionBriefs, project: name).map { .session($0.id) }
    case let .subchannel(project, sub):
      return projectDecisionQuestions(project, subchannel: sub).map { .question($0.id) }
        + SupervisorChannelGrouping.filterSessions(sessionBriefs, project: project, subchannel: sub).map { .session($0.id) }
    case let .agentChat(threadKey):
      let relatedQuestions = fleet.questions
        .filter { $0.threadKey == threadKey || $0.threadKeys.contains(threadKey) }
        .map { WorkspaceInspectorSelection.question($0.id) }
      return [.session(threadKey)] + relatedQuestions
    }
  }

  /// Needs You in display order: actionable questions grouped by project,
  /// FYIs and completions apart, and one why-line per row.
  struct NeedsYouLayout {
    struct ProjectGroup: Identifiable {
      let project: String
      let questions: [FleetQuestion]
      var id: String { project.lowercased() }
    }
    var groups: [ProjectGroup] = []
    var updates: [FleetQuestion] = []
    var reasons: [String: String] = [:]
    var metaByID: [String: String] = [:]
    var groupedPillByID: [String: String] = [:]
  }

  private func recomputeNeedsYouCaches() {
    let now = Date()
    let byID = Dictionary(fleet.questions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let visible = computeDecisionItems().filter { item in
      let q = byID[item.id]
      guard matchesQuery([item.project, item.headline, q?.body]) else { return false }
      return SupervisorBoardLabel.matches(tags: q?.labels ?? [], activeFilters: activeLabelFilters)
    }
    var layout = NeedsYouLayout()
    layout.groups = SupervisorChannelGrouping.groupByProject(visible).map { group in
      NeedsYouLayout.ProjectGroup(project: group.project, questions: group.items.compactMap { byID[$0.id] })
    }
    layout.updates = fleet.questions.filter { q in
      let card = fleet.cardBriefs[q.id]
      if q.isHiddenCompiledLifecycle || card?.isHiddenCompiledLifecycle == true {
        return false
      }
      return !fleet.isActionableInInbox(q)
        && matchesQuery([q.title, q.decisionHeadline, q.body, q.project])
        && SupervisorBoardLabel.matches(tags: q.labels, activeFilters: activeLabelFilters)
    }
    let rows = layout.groups.flatMap(\.questions)
    let reasons = SupervisorNeedsYouDigest.rowReasons(for: rows.map { $0.needsYouDigest(card: fleet.cardBriefs[$0.id]) })
    for (q, reason) in zip(rows, reasons) {
      if let reason { layout.reasons[q.id] = reason }
    }
    for q in rows + layout.updates {
      if let meta = q.needsYouMeta(now: now) {
        layout.metaByID[q.id] = meta
      }
      if let card = fleet.cardBriefs[q.id],
         let pill = InboxGroupedThreadsLabel.format(
           count: card.groupedCount,
           titles: card.groupedThreads.compactMap(\.title)
         ) {
        layout.groupedPillByID[q.id] = pill
      }
    }
    derivedCache.needsYouLayout = layout
    derivedCache.availableBoardLabels = availableBoardLabels
    let projectsWithOpenQuestionCards = Set(layout.groups.map { $0.project.lowercased() })
    derivedCache.waitingProjectsWithoutQuestions = fleet.cachedProjectsBoard().items.filter { proj in
      guard proj.stage == .waitingOnYou,
            proj.openQuestions.isEmpty,
            !projectsWithOpenQuestionCards.contains(proj.name.lowercased()),
            !projectsWithOpenQuestionCards.contains(proj.id.lowercased()) else {
        return false
      }
      return matchesQuery([proj.name, proj.stageReason, proj.headline])
    }
  }

  /// Actionable questions in one project (and theme), as the project
  /// channel lists them.
  private func projectDecisionQuestions(_ projName: String, subchannel: String?) -> [FleetQuestion] {
    let byID = Dictionary(fleet.questions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return decisionItems.compactMap { item -> FleetQuestion? in
      guard item.project.caseInsensitiveCompare(projName) == .orderedSame else { return nil }
      if let subchannel, !subchannel.isEmpty {
        if !SupervisorChannelGrouping.subchannelsMatch(item.subchannel, subchannel) { return nil }
      }
      guard let q = byID[item.id] else { return nil }
      guard matchesQuery([item.headline, item.project, q.body]) else { return nil }
      return SupervisorBoardLabel.matches(tags: q.labels, activeFilters: activeLabelFilters) ? q : nil
    }
  }

  private func isSelectedQuestion(_ id: String) -> Bool {
    activeChannel == .needsYou ? (inboxSelection == .question(id)) : (inspectorSelection == .question(id))
  }

  /// Arrow keys move the selection through the list; the inspector, when
  /// open, follows it.
  private func moveSelection(_ delta: Int) {
    let list = orderedInspectorSelections
    guard !list.isEmpty else { return }
    if activeChannel == .needsYou {
      guard let current = inboxSelection, let idx = list.firstIndex(of: current) else {
        inboxSelection = delta < 0 ? list.last : list.first
        return
      }
      let next = min(max(0, idx + delta), list.count - 1)
      inboxSelection = list[next]
      return
    }
    guard let current = inspectorSelection, let idx = list.firstIndex(of: current) else {
      inspectorSelection = delta < 0 ? list.last : list.first
      return
    }
    let next = min(max(0, idx + delta), list.count - 1)
    inspectorSelection = list[next]
  }

  private func openInspector(_ selection: WorkspaceInspectorSelection) {
    if activeChannel == .needsYou {
      inboxSelection = selection
    } else {
      inspectorSelection = selection
      isInspectorOpen = true
    }
  }

  private func stepInspector(_ delta: Int) {
    let list = orderedInspectorSelections
    guard !list.isEmpty else { return }
    if activeChannel == .needsYou {
      guard let current = inboxSelection, let idx = list.firstIndex(of: current) else {
        inboxSelection = list.first
        return
      }
      let nextIdx = idx + delta
      guard list.indices.contains(nextIdx) else { return }
      inboxSelection = list[nextIdx]
      return
    }
    guard let current = inspectorSelection, let idx = list.firstIndex(of: current) else {
      inspectorSelection = list.first
      return
    }
    let nextIdx = idx + delta
    guard list.indices.contains(nextIdx) else { return }
    inspectorSelection = list[nextIdx]
  }

  private var showsRightPanel: Bool {
    guard isInspectorOpen else { return false }
    if activeChannel == .needsYou {
      return false
    }
    if activeChannel == .projects {
      return selectedBoardProjectId != nil || inspectorSelection != nil
    }
    if activeChannel == .codingWorkspace {
      return inspectorSelection != nil
    }
    return true
  }

  private func syncDerivedCachesIfNeeded() {
    let pulseKey = pulseCacheKey
    if derivedCache.pulseKey != pulseKey {
      let pulse = SupervisorChatPulseCalculator.compute(
        messages: supervisor.messages,
        threads: fleet.threads
      )
      derivedCache.chatPulse = pulse
      derivedCache.pendingApprovalCodes = Set(pulse.pendingApprovals.map(\.code))
      derivedCache.pulseKey = pulseKey
    }
    let watchesKey = fleetWatchesCacheKey
    if derivedCache.fleetWatchesKey != watchesKey {
      derivedCache.threadsByKey = SupervisorDispatchedAgentResolver.indexThreads(fleet.threads)
      derivedCache.backgroundWatches = computeBackgroundWatches()
      derivedCache.fleetWatchesKey = watchesKey
    }
    let sidebarKey = sidebarDerivedCacheKey
    if derivedCache.sidebarKey != sidebarKey {
      recomputeSessionAndSidebarCaches()
      derivedCache.sidebarKey = sidebarKey
    }
    let projectsKey = projectsSummaryCacheKey
    if derivedCache.projectsSummaryKey != projectsKey {
      derivedCache.projectsSummary = ProjectsBoardBuilder.build(
        portfolio: fleet.portfolio,
        hierarchyProjects: fleet.hierarchyProjects,
        threads: fleet.threads,
        questions: fleet.questions,
        liveQuestionsAuthoritative: fleet.lastFetchedAt != nil,
        actedQuestionIDs: fleet.activeActedQuestionIDs
      ).summary
      derivedCache.projectsSummaryKey = projectsKey
    }
    let needsKey = needsYouCacheKey
    if derivedCache.needsYouKey != needsKey {
      recomputeNeedsYouCaches()
      derivedCache.needsYouKey = needsKey
    }
  }

  var body: some View {
    let _ = syncDerivedCachesIfNeeded()
    HStack(spacing: 0) {
      if sidebarVisible {
        sidebar
          .frame(minWidth: 224, idealWidth: 244, maxWidth: 244)
          .layoutPriority(1)
          .clipped()
        Rectangle()
          .fill(appearance.edge)
          .frame(width: 0.5)
      }

      ZStack {
        if hasVisitedGeneral || activeChannel == .general {
          generalWorkspaceLayer
            .opacity(activeChannel == .general ? 1 : 0)
            .allowsHitTesting(activeChannel == .general)
            .accessibilityHidden(activeChannel != .general)
            .zIndex(activeChannel == .general ? 1 : 0)
        }

        if hasVisitedNeedsYou || activeChannel == .needsYou {
          needsYouWorkspaceLayer
            .opacity(activeChannel == .needsYou ? 1 : 0)
            .allowsHitTesting(activeChannel == .needsYou)
            .accessibilityHidden(activeChannel != .needsYou)
            .zIndex(activeChannel == .needsYou ? 1 : 0)
        }

        if activeChannel != .general && activeChannel != .needsYou {
          HStack(spacing: 0) {
            otherChannelDetailStage
              .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
              .clipped()

            if showsRightPanel {
              Rectangle()
                .fill(appearance.edge)
                .frame(width: 0.5)
              inspectorPane
                .frame(width: 372)
                .clipped()
            }
          }
          .background(appearance.canvas)
          .zIndex(2)
        }
      }
      .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
    }
    .background(appearance.canvas)
    .environment(\.hubMediaAuth, supervisor.mediaAuthContext)
    .ignoresSafeArea(.container, edges: .top)
    .task {
      fleet.restoreRecentDetails(SidebarRecentSessionsHelper.parseKeys(recentSessionKeysRaw))
      syncPinnedDetailKeys()
      fleet.startEventStreamIfNeeded()
      await withTaskGroup(of: Void.self) { group in
        group.addTask { await supervisor.refreshAll() }
        group.addTask { await fleet.refresh() }
        group.addTask { await fleet.loadHierarchy() }
        group.addTask { await fleet.fetchPortfolio() }
        group.addTask { await fleet.fetchOwnerRequests() }
        group.addTask { await approvals.refresh() }
      }
      AppDelegate.updateDockBadge(count: waitingTotal)
      // Defer non-critical infrastructure refreshes until after initial workspace paint.
      Task.detached(priority: .utility) { @MainActor in
        await withTaskGroup(of: Void.self) { group in
          group.addTask { await infraStore.refreshNodes() }
          group.addTask { await infraStore.refreshCron() }
          group.addTask { await infraStore.refreshLoadBalancer(force: false) }
        }
      }
    }
    // Chat links: bare paths and remote reports open (or explain why not)
    // instead of macOS's "can't be opened. -50" alert.
    .chatLinkHandling(.none)
    .overlay(alignment: .bottom) { ChatLinkNoticeView() }
    .animation(.easeOut(duration: 0.18), value: chatLinkOpener.notice)
    .preferredColorScheme(appearance.resolvedColorScheme)
    .onChange(of: appearance.surfaceScheme) { _, _ in
      hostWindow?.backgroundColor = appearance.canvasNSColor
      hostWindow?.appearance = appearance.nsAppearance
    }
    .onChange(of: appearance.colorMode) { _, _ in
      hostWindow?.backgroundColor = appearance.canvasNSColor
      hostWindow?.appearance = appearance.nsAppearance
    }
    .onChange(of: hostWindow) { _, win in
      win?.backgroundColor = appearance.canvasNSColor
      win?.appearance = appearance.nsAppearance
    }
    .onChange(of: waitingTotal) { _, count in
      AppDelegate.updateDockBadge(count: count)
    }
    .onChange(of: pinnedAgentKeysRaw) { _, _ in
      syncPinnedDetailKeys()
    }
    .onChange(of: activeChannel) { oldChannel, nextChannel in
      dictation.stop()
      syncPinnedDetailKeys()
      if oldChannel == .general && nextChannel != .general {
        composerFocused = false
      }
      if oldChannel == .needsYou && nextChannel != .needsYou {
        needsYouListFocused = false
        highlightedInboxOptionIndex = nil
      }
      if nextChannel == .general {
        hasVisitedGeneral = true
      } else if nextChannel == .needsYou {
        hasVisitedNeedsYou = true
        if inboxSelection == nil, let first = orderedInspectorSelections.first {
          inboxSelection = first
        }
      }
      if isNavigatingBack {
        isNavigatingBack = false
      } else if oldChannel != nextChannel {
        if channelHistory.last != oldChannel {
          channelHistory.append(oldChannel)
          if channelHistory.count > 20 {
            channelHistory.removeFirst(channelHistory.count - 20)
          }
        }
      }
      if case let .agentChat(key) = nextChannel {
        recentSessionKeysRaw = SidebarRecentSessionsHelper.recordVisit(key, into: recentSessionKeysRaw, limit: 8)
        syncPinnedDetailKeys()
      }
      if oldChannel == .projects {
        switch nextChannel {
        case .project, .subchannel, .agentChat:
          previousChannelWasProjects = true
        default:
          previousChannelWasProjects = false
        }
      } else {
        switch nextChannel {
        case .projects, .general, .needsYou, .tasks, .sessions, .codingWorkspace, .activity, .hosts, .schedules:
          previousChannelWasProjects = false
        case .project, .subchannel, .agentChat:
          break
        }
      }
    }
    .onChange(of: supervisor.messages.last?.id) { _, _ in
      if let last = supervisor.messages.last, last.isFailedTurn || last.isBudgetError {
        Task { await supervisor.fetchBudgetStatus() }
      }
    }
    .onChange(of: nav.requestedQuestionID, initial: true) { _, id in
      guard let id else { return }
      if activeChannel == .needsYou {
        inboxSelection = .question(id)
      } else {
        openInspector(.question(id))
      }
      nav.requestedQuestionID = nil
    }
    // A Command-K thread: the same inspector the Sessions rows open.
    .onChange(of: nav.requestedSessionKey, initial: true) { _, key in
      guard let key else { return }
      openInspector(.session(key))
      nav.requestedSessionKey = nil
    }
    .onChange(of: nav.requestedOnboarding, initial: true) { _, shouldShow in
      guard shouldShow else { return }
      showOnboardingSheet = true
      nav.requestedOnboarding = false
    }
    .onChange(of: nav.requestedQuickAction, initial: true) { _, action in
      guard let action else { return }
      switch action {
      case .runOnboarding:
        showOnboardingSheet = true
      case .importHistory:
        showImportMigrationSheet = true
      case .openHosts:
        nav.selectedChannel = .hosts
      case .openSchedules:
        nav.selectedChannel = .schedules
      }
      nav.requestedQuickAction = nil
    }
    .sheet(isPresented: $showOnboardingSheet) {
      WorkspaceOnboardingView(
        appearance: appearance,
        codingClient: codingClient,
        supervisor: supervisor,
        infraStore: infraStore,
        app: app,
        onComplete: {
          showOnboardingSheet = false
          Task {
            await supervisor.refreshAll()
            await fleet.refresh()
            await fleet.loadHierarchy()
            await fleet.fetchPortfolio()
            await codingClient.refresh()
          }
        },
        onLaunchStarter: { starter in
          launchZeroToOneStarter(starter)
        },
        onWatchInPlace: { nav.selectedChannel = .sessions }
      )
    }
    .sheet(isPresented: $showImportMigrationSheet) {
      WorkspaceImportMigrationSheet(client: codingClient, onClose: { showImportMigrationSheet = false })
    }
    .sheet(isPresented: $showQuickNewAgentSheet) {
      quickNewAgentSheet
    }
    .sheet(isPresented: $showSecretHandoffSheet) {
      SecretHandoffSheet(
        fleet: fleet,
        supervisor: supervisor,
        initialThreadKey: secretHandoffTargetKey,
        initialEnvName: secretHandoffEnvName,
        onClose: { showSecretHandoffSheet = false }
      )
    }
    .overlay {
      FleetSearchPaletteHost(
        model: nav.search,
        fleet: fleet,
        window: hostWindow,
        candidates: { searchCandidates },
        onOpen: { nav.open($0, fleet: fleet) }
      )
    }
    .background(WorkspaceWindowAccessor(window: $hostWindow))
    .onAppear {
      if activeChannel == .general {
        hasVisitedGeneral = true
      } else if activeChannel == .needsYou {
        hasVisitedNeedsYou = true
      }
      installPasteMonitor()
    }
    .onDisappear {
      dictation.stop()
      removePasteMonitor()
    }
  }

  private func openCommandPalette() {
    if nav.search.isOpen {
      nav.search.focusField()
    } else {
      let c = searchCandidates
      nav.search.setCandidates(projects: c.projects, threads: c.threads, quickActions: c.quickActions, projectOf: c.projectOf)
      nav.search.handle(.commandK(fieldFocused: false))
    }
  }

  /// Guarantees that at most ONE single row across the entire sidebar renders
  /// the active highlight fill (`#161619` in Pure OLED), even when a project
  /// or session appears in both Pinned and Projects.
  private var activeSidebarRowID: String {
    switch activeChannel {
    case .general: return "nav:general"
    case .needsYou: return "nav:needsYou"
    case .projects: return "nav:projects"
    case .tasks: return "nav:tasks"
    case .sessions: return "nav:sessions"
    case .codingWorkspace: return "nav:coding"
    case .activity: return "nav:activity"
    case .hosts: return "nav:hosts"
    case .schedules: return "nav:schedules"
    case let .project(name):
      if !sidebarPinnedCollapsed,
         pinnedSidebarProjects.contains(where: { projectName(for: $0).caseInsensitiveCompare(name) == .orderedSame }) {
        return "pinned-project:\(name.lowercased())"
      }
      return "project:\(name.lowercased())"
    case let .subchannel(project, subchannel):
      return "subchannel:\(project.lowercased()):\(subchannel.lowercased())"
    case let .agentChat(threadKey):
      if !sidebarPinnedCollapsed,
         pinnedAndActiveSidebarSessions.contains(where: { $0.id == threadKey }) {
        return "pinned-session:\(threadKey)"
      }
      if !sidebarRecentsCollapsed,
         SidebarRecentSessionsHelper.resolveRecents(
           mruKeys: SidebarRecentSessionsHelper.parseKeys(recentSessionKeysRaw) + fleet.migratedRecents,
           briefs: sessionBriefs,
           limit: 6
         ).contains(where: { $0.id == threadKey }) {
        return "recent-session:\(threadKey)"
      }
      return "session:\(threadKey)"
    }
  }

  private func syncPinnedDetailKeys() {
    var protected = pinnedAgentKeys
    protected.formUnion(SidebarRecentSessionsHelper.parseKeys(recentSessionKeysRaw))
    if case let .agentChat(key) = activeChannel {
      protected.insert(key)
    }
    fleet.pinnedDetailKeys = protected
  }

  /// What Command-K searches locally: the sidebar's projects, every
  /// thread the workspace lists, and built-in quick actions.
  private var searchCandidates: (projects: [FleetSearchProjectCandidate], threads: [FleetSearchThreadCandidate], quickActions: [FleetSearchQuickAction], projectOf: (FleetSearchHit) -> String?) {
    let projects = projectChannels.map { summary in
      FleetSearchProjectCandidate(
        name: projectName(for: summary),
        waiting: summary.waitingCount,
        running: summary.runningCount,
        total: summary.totalCount
      )
    }
    let scanned = Set(fleet.threads.map(\.key))
    let threads = sessionBriefs.map { brief in
      FleetSearchThreadCandidate(
        key: brief.id,
        title: brief.title,
        project: brief.project,
        host: brief.host,
        cwd: brief.cwd,
        state: brief.state,
        lastActivityAt: brief.lastActivityISO,
        inScan: scanned.contains(brief.id)
      )
    }
    let projectOf: (FleetSearchHit) -> String? = { hit in
      SupervisorChannelGrouping.normalizeProject(explicit: hit.project, repo: hit.repo, workspace: hit.workspace)
    }
    return (projects, threads, FleetSearchQuickAction.allCases, projectOf)
  }

  // MARK: - Sidebar (Pure OLED Focus Custom Split)

  private var sidebar: some View {
    VStack(spacing: 0) {
      // Top 40pt traffic-light & drag band flush with the right header
      HStack(spacing: 6) {
        Color.clear.frame(width: 72, height: 1)
        Spacer(minLength: 4)
        WorkspaceHeaderIconButton(
          systemImage: "plus",
          help: "Launch new agent session"
        ) {
          newSessionWorkspace = activeProjectAndSubchannel.project ?? ""
          newSessionLocation = defaultAgentLocation
          newSessionNote = nil
          showQuickNewAgentSheet = true
          Task { await fleet.loadWorkspaces() }
        }
      }
      .padding(.horizontal, 10)
      .frame(height: 40)
      .background(WorkspaceWindowDragArea())

      let cachedProjects = cachedProjectChannels
      let cachedPinnedProjects = cachedPinnedSidebarProjects
      let cachedPinnedSessions = self.cachedPinnedSessions
      let cachedRecentSessions = self.cachedRecentSessions

      ScrollView(.vertical, showsIndicators: false) {
        LazyVStack(alignment: .leading, spacing: 0) {
          // Primary Navigation — 4 unified destinations: Inbox · Projects · Chat · Today
          VStack(alignment: .leading, spacing: 3) {
            Group {
              sidebarNavRow(
                title: "Inbox",
                systemImage: "tray",
                trailingText: waitingTotal > 0 ? "\(waitingTotal)" : nil,
                trailingTone: .warnPill,
                isActive: activeSidebarRowID == "nav:needsYou"
              ) {
                nav.selectedChannel = .needsYou
              }

              let projSummary = cachedProjectsSummary
              let projBadgeText: String? = projSummary.waitingOnYouProjects > 0
                ? (projSummary.totalProjects > projSummary.waitingOnYouProjects
                  ? "\(projSummary.waitingOnYouProjects)/\(projSummary.totalProjects)"
                  : "\(projSummary.waitingOnYouProjects)")
                : (projSummary.totalProjects > 0 ? "\(projSummary.totalProjects)" : nil)
              sidebarNavRow(
                title: "Projects",
                systemImage: "folder",
                trailingText: projBadgeText,
                trailingTone: projSummary.waitingOnYouProjects > 0 ? .warnPill : .muted,
                isActive: activeSidebarRowID == "nav:projects"
              ) {
                nav.selectedChannel = .projects
              }

              sidebarNavRow(
                title: "Chat",
                systemImage: "bubble.left.and.bubble.right",
                trailingText: runningCount > 0 ? "\(runningCount) live" : nil,
                trailingTone: .accent,
                isActive: activeSidebarRowID == "nav:general"
              ) {
                nav.openSupervisor()
              }

              let userTaskCount = supervisor.allTasks.filter { ($0.queue ?? "user") == "user" && $0.status != "completed" && $0.status != "cancelled" }.count
              sidebarNavRow(
                title: "Today",
                systemImage: "sun.max",
                trailingText: userTaskCount > 0 ? "\(userTaskCount)" : nil,
                isActive: activeSidebarRowID == "nav:tasks"
              ) {
                nav.selectedChannel = .tasks
              }

              sidebarNavRow(
                title: "Search",
                systemImage: "magnifyingglass",
                trailingText: "\u{2318}K",
                trailingTone: .mono,
                isActive: false
              ) {
                openCommandPalette()
              }
            }
          }

          // Pinned & Active Section (spacing: 3 guarantees rows never touch;
          // activeSidebarRowID guarantees only the single active row is filled)
          if !cachedPinnedProjects.isEmpty || !cachedPinnedSessions.isEmpty {
            Rectangle()
              .fill(appearance.edge)
              .frame(height: 0.5)
              .padding(.horizontal, 6)
              .padding(.top, 10)
              .padding(.bottom, 6)

            let pinnedTotal = cachedPinnedProjects.count + cachedPinnedSessions.count
            Button {
              withAnimation(.easeOut(duration: 0.14)) {
                sidebarPinnedCollapsed.toggle()
              }
            } label: {
              HStack(spacing: 5) {
                Image(systemName: sidebarPinnedCollapsed ? "chevron.right" : "chevron.down")
                  .font(.system(size: 8.5, weight: .semibold))
                  .foregroundStyle(appearance.muted)
                  .frame(width: 10, alignment: .center)
                Text("Pinned")
                  .font(.system(size: 11, weight: .medium))
                  .foregroundStyle(appearance.muted)
                Spacer()
                Text("\(pinnedTotal)")
                  .font(.system(size: 11).monospacedDigit())
                  .foregroundStyle(appearance.muted)
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.bottom, sidebarPinnedCollapsed ? 2 : 5)
            .help(sidebarPinnedCollapsed ? "Expand Pinned section" : "Collapse Pinned section")

            if !sidebarPinnedCollapsed {
              ForEach(cachedPinnedProjects) { summary in
                let projName = projectName(for: summary)
                let isSelected = activeSidebarRowID == "pinned-project:\(projName.lowercased())"
                WorkspaceSidebarHoverRow(isActive: isSelected, verticalPadding: 6) {
                  nav.selectedChannel = .project(projName)
                } content: {
                  sidebarPinnedProjectRow(summary, projectName: projName, isActive: isSelected)
                }
                .padding(.bottom, 3)
                .contextMenu {
                  Button("Unpin Project", systemImage: "pin.slash") {
                    Task { _ = await fleet.upsertProject(name: projName, pinned: false) }
                  }
                }
              }

              ForEach(cachedPinnedSessions) { session in
                let isSelected = activeSidebarRowID == "pinned-session:\(session.id)"
                WorkspaceSidebarHoverRow(isActive: isSelected, verticalPadding: 6) {
                  nav.selectedChannel = .agentChat(session.id)
                } content: {
                  sidebarAgentRow(session, showProjectTag: true, isActive: isSelected)
                }
                .padding(.bottom, 3)
                .contextMenu {
                  agentRowContextMenu(session)
                }
              }
            }
          }

          // Collapsible Recents Section (up to 6 recently opened coding sessions)
          if !cachedRecentSessions.isEmpty {
            Rectangle()
              .fill(appearance.edge)
              .frame(height: 0.5)
              .padding(.horizontal, 6)
              .padding(.top, 10)
              .padding(.bottom, 6)

            Button {
              withAnimation(.easeOut(duration: 0.14)) {
                sidebarRecentsCollapsed.toggle()
              }
            } label: {
              HStack(spacing: 5) {
                Image(systemName: sidebarRecentsCollapsed ? "chevron.right" : "chevron.down")
                  .font(.system(size: 8.5, weight: .semibold))
                  .foregroundStyle(appearance.muted)
                  .frame(width: 10, alignment: .center)
                Text("Recents")
                  .font(.system(size: 11, weight: .medium))
                  .foregroundStyle(appearance.muted)
                Spacer()
                Text("\(cachedRecentSessions.count)")
                  .font(.system(size: 11).monospacedDigit())
                  .foregroundStyle(appearance.muted)
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.bottom, sidebarRecentsCollapsed ? 2 : 5)
            .help(sidebarRecentsCollapsed ? "Expand Recents section" : "Collapse Recents section")

            if !sidebarRecentsCollapsed {
              ForEach(cachedRecentSessions) { session in
                let isSelected = activeSidebarRowID == "recent-session:\(session.id)"
                WorkspaceSidebarHoverRow(isActive: isSelected, verticalPadding: 6) {
                  nav.selectedChannel = .agentChat(session.id)
                } content: {
                  sidebarAgentRow(session, showProjectTag: true, isActive: isSelected)
                }
                .padding(.bottom, 3)
                .contextMenu {
                  agentRowContextMenu(session)
                }
              }
            }
          }

          // Workspaces Section (Paseo-style Status -> Project grouping by default,
          // with instant toggle to Project-first tree and Show Empty Projects)
          Rectangle()
            .fill(appearance.edge)
            .frame(height: 0.5)
            .padding(.horizontal, 6)
            .padding(.top, 10)
            .padding(.bottom, 6)

          HStack(spacing: 4) {
            Text(sidebarGroupModeRaw == "status" ? "Workspaces" : "Projects")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(appearance.muted)
            Spacer()
            Button {
              showWorkspacesFilterPopover.toggle()
            } label: {
              Image(systemName: "slider.horizontal.3")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(showWorkspacesFilterPopover ? appearance.ink : appearance.muted)
                .frame(width: 20, height: 20)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Workspace grouping & filters")
            .popover(isPresented: $showWorkspacesFilterPopover) {
              VStack(alignment: .leading, spacing: 10) {
                Text("Organize Workspaces")
                  .font(.system(size: 12, weight: .semibold))
                  .foregroundStyle(appearance.ink)
                Picker("Group by", selection: $sidebarGroupModeRaw) {
                  Text("By status (Paseo)").tag("status")
                  Text("By project").tag("project")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                Toggle("Show empty projects", isOn: $showEmptyProjects)
                  .font(.system(size: 12))
              }
              .padding(12)
              .frame(width: 230)
            }

            Button {
              showNewProjectPopover.toggle()
            } label: {
              Image(systemName: "plus")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(appearance.muted)
                .frame(width: 20, height: 20)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Create OpenAGI Project & Theme")
            .popover(isPresented: $showNewProjectPopover) {
              VStack(alignment: .leading, spacing: 10) {
                Text("New Project / Theme")
                  .font(.headline)
                TextField("Project name (e.g. Marketing, openAGI)", text: $newProjectName)
                  .textFieldStyle(.roundedBorder)
                TextField("Optional theme (e.g. SEO, Mobile)", text: $newProjectTheme)
                  .textFieldStyle(.roundedBorder)
                TextField("Merge folder alias (optional, e.g. web-client)", text: $newProjectAlias)
                  .textFieldStyle(.roundedBorder)
                HStack {
                  Spacer()
                  Button("Cancel") { showNewProjectPopover = false }
                  Button("Save") {
                    let name = newProjectName.trimmingCharacters(in: .whitespacesAndNewlines)
                    let theme = newProjectTheme.trimmingCharacters(in: .whitespacesAndNewlines)
                    let alias = newProjectAlias.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !name.isEmpty else { return }
                    Task {
                      let ok = await fleet.upsertProject(
                        name: name,
                        theme: theme.isEmpty ? nil : theme,
                        alias: alias.isEmpty ? nil : alias
                      )
                      if ok {
                        newProjectName = ""
                        newProjectTheme = ""
                        newProjectAlias = ""
                        showNewProjectPopover = false
                        nav.selectedChannel = .project(name)
                      }
                    }
                  }
                  .buttonStyle(.borderedProminent)
                  .disabled(newProjectName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
              }
              .padding(14)
              .frame(width: 280)
            }
          }
          .padding(.horizontal, 8)
          .padding(.bottom, 5)

          if sidebarGroupModeRaw == "status" {
            ForEach(cachedStatusBuckets) { group in
              statusBucketSidebarSection(group)
                .padding(.bottom, 4)
            }
          } else {
            ForEach(cachedProjects) { summary in
              projectSidebarRows(summary, briefs: cachedSessionBriefs, openKeys: cachedOpenQuestionThreadKeys)
                .padding(.bottom, 3)
            }
            if cachedProjects.isEmpty {
              Text("No active projects yet — click + to organize.")
                .font(.system(size: 11.5))
                .foregroundStyle(appearance.muted)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
            }
          }
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.top, 4)
        .padding(.bottom, 12)
      }

      sidebarBottomUtilityBar
    }
    .frame(minWidth: 200)
    .background(appearance.sidebarBg)
    .sheet(isPresented: Binding(
      get: { organizingSessionKey != nil },
      set: { if !$0 { organizingSessionKey = nil } }
    )) {
      VStack(alignment: .leading, spacing: 12) {
        Text("Organize Session in OpenAGI")
          .font(.headline)
        Text("Assign this coding session to an OpenAGI project & theme (works across Paseo, Codex, Claude Code, Conductor, and Antigravity).")
          .font(.caption)
          .foregroundStyle(.secondary)
        TextField("Project (e.g. openAGI, Marketing)", text: $organizeProjectDraft)
          .textFieldStyle(.roundedBorder)
        TextField("Theme / Subchannel (e.g. Mobile, SEO)", text: $organizeThemeDraft)
          .textFieldStyle(.roundedBorder)
        HStack {
          Button("Reset to Auto") {
            guard let key = organizingSessionKey else { return }
            Task {
              _ = await fleet.organizeThread(key: key, project: nil, theme: nil)
              organizingSessionKey = nil
            }
          }
          Spacer()
          Button("Cancel") { organizingSessionKey = nil }
          Button("Move") {
            guard let key = organizingSessionKey else { return }
            let proj = organizeProjectDraft.trimmingCharacters(in: .whitespacesAndNewlines)
            let theme = organizeThemeDraft.trimmingCharacters(in: .whitespacesAndNewlines)
            Task {
              _ = await fleet.organizeThread(key: key, project: proj.isEmpty ? nil : proj, theme: theme.isEmpty ? nil : theme)
              organizingSessionKey = nil
            }
          }
          .buttonStyle(.borderedProminent)
        }
      }
      .padding(18)
      .frame(width: 340)
    }
  }

  private func statusBucketColor(_ bucket: SupervisorWorkspaceStatusBucket) -> Color {
    switch bucket {
    case .needsInput: return appearance.caution
    case .failed: return appearance.alert
    case .readyToReview: return appearance.accent
    case .working: return Color(red: 0.34, green: 0.65, blue: 1.0)
    case .done: return appearance.muted
    }
  }

  private func statusBucketSymbol(_ bucket: SupervisorWorkspaceStatusBucket) -> String {
    switch bucket {
    case .needsInput: return "exclamationmark.circle"
    case .failed: return "xmark.circle"
    case .readyToReview: return "checkmark.circle"
    case .working: return "record.circle"
    case .done: return "checkmark.circle"
    }
  }

  private func statusAvatarTint(for seed: String) -> Color {
    let palette: [Color] = [
      Color(red: 0.68, green: 0.42, blue: 0.25),
      Color(red: 0.34, green: 0.46, blue: 0.78),
      Color(red: 0.26, green: 0.58, blue: 0.46),
      Color(red: 0.56, green: 0.36, blue: 0.68),
      Color(red: 0.64, green: 0.50, blue: 0.24),
      Color(red: 0.28, green: 0.54, blue: 0.66)
    ]
    let hash = seed.unicodeScalars.reduce(0) { ($0 &* 31) &+ Int($1.value) }
    return palette[abs(hash) % palette.count]
  }

  @ViewBuilder
  private func statusBucketSidebarSection(_ group: SupervisorStatusBucketGroup) -> some View {
    let isExpanded = expandedStatusBuckets.contains(group.bucket)
    let color = statusBucketColor(group.bucket)
    let symbol = statusBucketSymbol(group.bucket)

    VStack(alignment: .leading, spacing: 4) {
      Button {
        withAnimation(.easeOut(duration: 0.14)) {
          if isExpanded {
            expandedStatusBuckets.remove(group.bucket)
          } else {
            expandedStatusBuckets.insert(group.bucket)
          }
        }
      } label: {
        HStack(spacing: 9) {
          if isExpanded {
            Image(systemName: "chevron.down")
              .font(.system(size: 9.5, weight: .semibold))
              .foregroundStyle(appearance.muted)
              .frame(width: 16, alignment: .center)
          } else {
            Image(systemName: symbol)
              .font(.system(size: 13.5, weight: .regular))
              .foregroundStyle(color)
              .frame(width: 16, alignment: .center)
          }
          Text(group.bucket.title)
            .font(.system(size: 13, weight: isExpanded ? .medium : .regular))
            .foregroundStyle(isExpanded || group.sessionCount > 0 ? appearance.ink : appearance.inkSecondary)
            .lineLimit(1)
          Spacer(minLength: 4)
          if group.sessionCount > 0 {
            Text("\(group.sessionCount)")
              .font(.system(size: 10.5, weight: group.bucket == .needsInput || group.bucket == .failed ? .semibold : .regular).monospacedDigit())
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(
                (group.bucket == .needsInput || group.bucket == .failed ? color.opacity(0.14) : appearance.surface),
                in: Capsule()
              )
              .foregroundStyle(group.bucket == .needsInput || group.bucket == .failed ? color : appearance.muted)
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
          isExpanded ? appearance.surface : Color.clear,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .strokeBorder(isExpanded ? appearance.edge : Color.clear, lineWidth: 0.5)
        )
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if isExpanded {
        if group.projects.isEmpty {
          Text("None right now")
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
            .padding(.leading, 28)
            .padding(.vertical, 3)
        } else {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(group.projects) { projGroup in
              statusProjectGroupRows(projGroup, bucket: group.bucket)
            }
          }
          .padding(.top, 2)
        }
      }
    }
  }

  @ViewBuilder
  private func statusProjectGroupRows(
    _ projGroup: SupervisorStatusProjectGroup,
    bucket: SupervisorWorkspaceStatusBucket
  ) -> some View {
    let projCollapsed = collapsedStatusProjects.contains(projGroup.id)
    let perProjectCap = bucket == .done ? 6 : 12
    let showAllForProject = expandedStatusProjectCaps.contains(projGroup.id)
    let dotColor = statusBucketColor(bucket)

    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 6) {
        Button {
          withAnimation(.easeOut(duration: 0.12)) {
            if projCollapsed {
              collapsedStatusProjects.remove(projGroup.id)
            } else {
              collapsedStatusProjects.insert(projGroup.id)
            }
          }
        } label: {
          HStack(spacing: 6) {
            Image(systemName: "tag")
              .font(.system(size: 10.5))
              .foregroundStyle(appearance.muted)
              .frame(width: 13, alignment: .center)
            Text(projGroup.project)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(appearance.inkSecondary)
              .lineLimit(1)
            Text("\(projGroup.sessionCount)")
              .font(.system(size: 10).monospacedDigit())
              .foregroundStyle(appearance.muted.opacity(0.8))
            Spacer(minLength: 4)
            Image(systemName: projCollapsed ? "chevron.right" : "chevron.down")
              .font(.system(size: 8.5, weight: .medium))
              .foregroundStyle(appearance.muted.opacity(0.75))
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
      .padding(.leading, 14)
      .padding(.trailing, 8)
      .padding(.vertical, 3)
      .contextMenu {
        if projGroup.project.caseInsensitiveCompare("General") != .orderedSame {
          Button("Open #\(projGroup.project) channel", systemImage: "number") {
            nav.selectedChannel = .project(projGroup.project)
          }
        }
      }

      if !projCollapsed {
        let visibleThemes: [SupervisorStatusThemeGroup] = {
          if showAllForProject { return projGroup.themes }
          var remaining = perProjectCap
          var out: [SupervisorStatusThemeGroup] = []
          for themeGroup in projGroup.themes {
            guard remaining > 0 else { break }
            let slice = Array(themeGroup.sessions.prefix(remaining))
            remaining -= slice.count
            if !slice.isEmpty {
              out.append(SupervisorStatusThemeGroup(id: themeGroup.id, name: themeGroup.name, sessions: slice))
            }
          }
          return out
        }()
        VStack(alignment: .leading, spacing: 3) {
          ForEach(visibleThemes) { themeGroup in
            if let themeName = themeGroup.name {
              HStack(spacing: 5) {
                Image(systemName: "tag")
                  .font(.system(size: 9.5))
                  .foregroundStyle(appearance.muted.opacity(0.8))
                Text(themeName)
                  .font(.system(size: 11, weight: .regular))
                  .foregroundStyle(appearance.muted)
                  .lineLimit(1)
              }
              .padding(.leading, 26)
              .padding(.trailing, 8)
              .padding(.top, 2)
            }
            ForEach(themeGroup.sessions) { session in
              let isSelected = activeSidebarRowID == "session:\(session.id)" || nav.selectedChannel == .agentChat(session.id)
              WorkspaceSidebarHoverRow(isActive: isSelected, verticalPadding: 5) {
                nav.selectedChannel = .agentChat(session.id)
              } content: {
                paseoStatusSessionRow(
                  session,
                  projectName: projGroup.project,
                  themeName: themeGroup.name,
                  statusColor: dotColor,
                  isActive: isSelected
                )
              }
              .padding(.leading, themeGroup.name != nil ? 18 : 10)
              .contextMenu {
                agentRowContextMenu(session)
              }
            }
          }
          if !showAllForProject && projGroup.sessionCount > perProjectCap {
            Button {
              expandedStatusProjectCaps.insert(projGroup.id)
            } label: {
              Text("Show all \(projGroup.sessionCount) in \(projGroup.project)")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(appearance.muted)
                .padding(.leading, 26)
                .padding(.vertical, 3)
            }
            .buttonStyle(.plain)
          }
        }
      }
    }
  }

  private func paseoStatusSessionRow(
    _ session: SupervisorSessionBrief,
    projectName: String,
    themeName: String?,
    statusColor: Color,
    isActive: Bool
  ) -> some View {
    let initial = String(projectName.prefix(1)).uppercased()
    let avatarColor = statusAvatarTint(for: projectName)
    let hostLabel = displayHostLabel(session.host) ?? nativeSidebarTag(for: session.id)
    let tagText = themeName.map { "\(projectName)/\($0)" } ?? projectName

    return HStack(alignment: .top, spacing: 8) {
      ZStack(alignment: .bottomTrailing) {
        RoundedRectangle(cornerRadius: 4.5, style: .continuous)
          .fill(avatarColor.opacity(0.82))
          .frame(width: 19, height: 19)
          .overlay(
            Text(initial.isEmpty ? "•" : initial)
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(Color.white.opacity(0.92))
          )
        Circle()
          .fill(statusColor)
          .frame(width: 7, height: 7)
          .overlay(
            Circle().strokeBorder(appearance.sidebarBg, lineWidth: 1.2)
          )
          .offset(x: 2.5, y: 2.5)
      }
      .padding(.top, 1.5)

      VStack(alignment: .leading, spacing: 2.5) {
        HStack(spacing: 4) {
          Text(session.title)
            .font(.system(size: 12.5, weight: isActive ? .medium : .regular))
            .foregroundStyle(isActive ? appearance.ink : appearance.ink.opacity(0.92))
            .lineLimit(1)
          Spacer(minLength: 4)
          if let age = FleetConsumer.age(session.lastActivityISO) {
            Text(age)
              .font(.system(size: 10.5).monospacedDigit())
              .foregroundStyle(appearance.muted)
          }
        }
        HStack(spacing: 5) {
          if let hostLabel, !hostLabel.isEmpty {
            Image(systemName: "server.rack")
              .font(.system(size: 8.5))
              .foregroundStyle(appearance.muted.opacity(0.85))
            Text(hostLabel)
              .font(.system(size: 10.5))
              .foregroundStyle(appearance.muted)
              .lineLimit(1)
          }
          if !tagText.isEmpty && tagText.caseInsensitiveCompare("General") != .orderedSame {
            Text(tagText)
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(avatarColor.opacity(0.95))
              .lineLimit(1)
              .padding(.horizontal, 5)
              .padding(.vertical, 1)
              .background(avatarColor.opacity(0.14), in: Capsule())
          }
        }
      }
    }
    .help("\(session.title) · \(projectName)")
  }

  @ViewBuilder
  private func projectSidebarRows(
    _ summary: SupervisorChannelSummary,
    briefs: [SupervisorSessionBrief],
    openKeys: Set<String>
  ) -> some View {
    let projName = projectName(for: summary)
    let expandedBinding = projectExpansion(projName, waiting: summary.waitingCount)
    let isExpanded = expandedBinding.wrappedValue
    let subs = isExpanded ? mergedSubchannels(forProject: projName) : []
    let agentChats = isExpanded
      ? SupervisorChannelGrouping.projectAgentSessions(
          forProject: projName,
          from: briefs,
          pinnedKeys: pinnedAgentKeys,
          openQuestionThreadKeys: openKeys,
          limit: 5
        )
      : []
    let hasChildren = summary.totalCount > 0 || !subs.isEmpty || !agentChats.isEmpty
    let isSelected = activeSidebarRowID == "project:\(projName.lowercased())"

    VStack(alignment: .leading, spacing: 3) {
      WorkspaceSidebarHoverRow(isActive: isSelected, verticalPadding: 5) {
        nav.selectedChannel = .project(projName)
      } content: {
        HStack(spacing: 8) {
          Text("#")
            .font(.system(size: 12, weight: .regular, design: .monospaced))
            .foregroundStyle(isSelected ? appearance.ink : appearance.muted)
            .frame(width: 13, alignment: .center)
          Text(projName)
            .font(.system(size: 13, weight: isSelected ? .medium : .regular))
            .foregroundStyle(isSelected ? appearance.ink : appearance.inkSecondary)
            .lineLimit(1)
          Spacer(minLength: 4)
          if summary.isPinned {
            Image(systemName: "pin.fill")
              .font(.system(size: 8.5))
              .foregroundStyle(appearance.muted.opacity(0.75))
              .accessibilityLabel("Pinned project")
          }
          if summary.waitingCount > 0 {
            Text("\(summary.waitingCount)")
              .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
              .padding(.horizontal, 5)
              .padding(.vertical, 1)
              .background(appearance.caution.opacity(0.14), in: Capsule())
              .foregroundStyle(appearance.caution)
              .accessibilityLabel("\(summary.waitingCount) waiting on you")
          } else if summary.totalCount > 0 {
            Text("\(summary.totalCount)")
              .font(.system(size: 11).monospacedDigit())
              .foregroundStyle(appearance.muted)
          }
          if hasChildren {
            Button {
              expandedBinding.wrappedValue.toggle()
            } label: {
              Image(systemName: expandedBinding.wrappedValue ? "chevron.down" : "chevron.right")
                .font(.system(size: 9, weight: .medium))
                .foregroundStyle(appearance.muted)
                .frame(width: 16, height: 16)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(expandedBinding.wrappedValue ? "Collapse \(projName)" : "Expand \(projName)")
          }
        }
        .help(projName)
      }
      .contextMenu {
        Button(summary.isPinned ? "Unpin Project" : "Pin Project", systemImage: summary.isPinned ? "pin.slash" : "pin") {
          Task { _ = await fleet.upsertProject(name: projName, pinned: !summary.isPinned) }
        }
      }

      if hasChildren && expandedBinding.wrappedValue {
        VStack(alignment: .leading, spacing: 3) {
          ForEach(agentChats) { session in
            let isChildSelected = activeSidebarRowID == "session:\(session.id)"
            WorkspaceSidebarHoverRow(isActive: isChildSelected, verticalPadding: 5) {
              nav.selectedChannel = .agentChat(session.id)
            } content: {
              sidebarAgentRow(session, showProjectTag: false, isActive: isChildSelected)
            }
            .contextMenu {
              agentRowContextMenu(session)
            }
          }
          ForEach(subs) { sub in
            let subTitle = sub.displayName.hasPrefix("/") ? String(sub.displayName.dropFirst()) : sub.displayName
            let isSubSelected = activeSidebarRowID == "subchannel:\(projName.lowercased()):\(sub.subchannel.lowercased())"
            WorkspaceSidebarHoverRow(isActive: isSubSelected, verticalPadding: 5) {
              nav.selectedChannel = .subchannel(project: projName, subchannel: sub.subchannel)
            } content: {
              HStack(spacing: 8) {
                Text("/")
                  .font(.system(size: 11.5, design: .monospaced))
                  .foregroundStyle(appearance.muted)
                  .frame(width: 13, alignment: .center)
                Text(subTitle)
                  .font(.system(size: 12.5, weight: isSubSelected ? .medium : .regular))
                  .foregroundStyle(isSubSelected ? appearance.ink : appearance.inkSecondary)
                  .lineLimit(1)
                Spacer(minLength: 4)
                if sub.waitingCount > 0 {
                  Text("\(sub.waitingCount)")
                    .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(appearance.caution.opacity(0.14), in: Capsule())
                    .foregroundStyle(appearance.caution)
                }
              }
            }
          }
        }
        .padding(.leading, 14)
      }
    }
  }

  /// Collapsible System section + Paseo-style icon-only bottom utility dock.
  private var sidebarBottomUtilityBar: some View {
    VStack(spacing: 0) {
      Rectangle()
        .fill(appearance.edge)
        .frame(height: 0.5)
      VStack(alignment: .leading, spacing: 2) {
        Button {
          withAnimation(.easeOut(duration: 0.14)) {
            sidebarSystemExpanded.toggle()
          }
        } label: {
          HStack(spacing: 5) {
            Image(systemName: sidebarSystemExpanded ? "chevron.down" : "chevron.right")
              .font(.system(size: 8.5, weight: .semibold))
              .foregroundStyle(appearance.muted)
              .frame(width: 10, alignment: .center)
            Text("System")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(appearance.muted)
            Spacer()
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 5)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if sidebarSystemExpanded {
          VStack(alignment: .leading, spacing: 2) {
            sidebarNavRow(
              title: "Schedules",
              systemImage: "clock",
              trailingText: infraStore.cronJobs.filter(\.enabled).count > 0 ? "\(infraStore.cronJobs.filter(\.enabled).count)" : nil,
              isActive: activeSidebarRowID == "nav:schedules"
            ) {
              nav.selectedChannel = .schedules
            }
            sidebarNavRow(
              title: "Hosts & Load Balancer",
              systemImage: "server.rack",
              trailingText: infraStore.nodes.filter(\.isOnline).count > 0 ? "\(infraStore.nodes.filter(\.isOnline).count)" : nil,
              isActive: activeSidebarRowID == "nav:hosts"
            ) {
              nav.selectedChannel = .hosts
            }
            sidebarNavRow(
              title: "Activity",
              systemImage: "bolt.horizontal",
              trailingText: fleet.activityEvents.count > 0 ? "\(fleet.activityEvents.count)" : nil,
              isActive: activeSidebarRowID == "nav:activity"
            ) {
              nav.selectedChannel = .activity
            }
          }
          .padding(.horizontal, 6)
          .padding(.bottom, 4)
        }
      }
      Rectangle()
        .fill(appearance.edge)
        .frame(height: 0.5)
      HStack(spacing: 4) {
        WorkspaceHeaderIconButton(
          systemImage: "square.and.arrow.down",
          help: "Import / Migrate (Paseo, Codex, Claude Code, Conductor)"
        ) {
          showImportMigrationSheet = true
        }

        WorkspaceHeaderIconButton(
          systemImage: "server.rack",
          isActive: activeChannel == .hosts,
          help: "Hosts & Load Balancer"
        ) {
          nav.selectedChannel = .hosts
        }

        WorkspaceHeaderIconButton(
          systemImage: "clock",
          isActive: activeChannel == .schedules,
          help: "Schedules"
        ) {
          nav.selectedChannel = .schedules
        }

        Spacer(minLength: 4)

        WorkspaceHeaderIconButton(
          systemImage: "circle.lefthalf.filled",
          isActive: showAppearancePopover,
          help: "Appearance & Theme"
        ) {
          showAppearancePopover.toggle()
        }
        .popover(isPresented: $showAppearancePopover, arrowEdge: .top) {
          VStack(alignment: .leading, spacing: 10) {
            Text("Appearance")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(appearance.ink)
            WorkspaceAppearanceSwitcherView(store: appearance)
          }
          .padding(14)
          .frame(width: 244)
          .background(appearance.elevated)
        }

        WorkspaceHeaderIconButton(
          systemImage: "gearshape",
          isActive: showSettingsPopover,
          help: "Settings & Appearance"
        ) {
          showSettingsPopover.toggle()
        }
        .popover(isPresented: $showSettingsPopover, arrowEdge: .top) {
          VStack(alignment: .leading, spacing: 12) {
            Text("Appearance")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(appearance.ink)

            WorkspaceAppearanceSwitcherView(store: appearance)

            Rectangle()
              .fill(appearance.edge)
              .frame(height: 0.5)

            VStack(alignment: .leading, spacing: 6) {
              Text("Default location for new agents")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(appearance.ink)

              Picker("Default location for new agents", selection: Binding(
                get: { defaultAgentLocation },
                set: { next in
                  Task { _ = await fleet.updatePreferences(defaultAgentLocation: next) }
                }
              )) {
                Text("OpenAGI (Native)").tag("openagi")
                Text("Paseo").tag("paseo")
              }
              .labelsHidden()
              .pickerStyle(.segmented)
            }

            Rectangle()
              .fill(appearance.edge)
              .frame(height: 0.5)

            VStack(alignment: .leading, spacing: 3) {
              settingsPopoverAction(title: "Run Onboarding & Import…", systemImage: "wand.and.stars") {
                showSettingsPopover = false
                showOnboardingSheet = true
              }
              settingsPopoverAction(title: "Permissions & Privacy…", systemImage: "lock.shield") {
                showSettingsPopover = false
                PrivacyWindowController.shared.show()
              }
              settingsPopoverAction(title: "Connect Phone…", systemImage: "iphone") {
                showSettingsPopover = false
                PhonePairingWindowController.shared.show(state: app)
              }
              settingsPopoverAction(title: "Quick Ask  ⌥Space", systemImage: "sparkles") {
                showSettingsPopover = false
                OverlayController.shared.toggle()
              }
              settingsPopoverAction(title: "Settings…", systemImage: "gearshape") {
                showSettingsPopover = false
                SettingsWindowController.shared.show(tab: .general)
              }
              settingsPopoverAction(title: "Server Admin (Web) ↗", systemImage: "safari") {
                showSettingsPopover = false
                SettingsWindowController.shared.show(tab: .advanced)
              }
            }
          }
          .padding(14)
          .frame(width: 256)
          .background(appearance.elevated)
        }
      }
      .padding(.horizontal, 8)
      .frame(height: 38)
      .background(appearance.sidebarBg)
    }
  }

  private func settingsPopoverAction(title: String, systemImage: String, action: @escaping () -> Void) -> some View {
    WorkspaceSidebarHoverRow(isActive: false, verticalPadding: 5, action: action) {
      HStack(spacing: 8) {
        Image(systemName: systemImage)
          .font(.system(size: 12.5, weight: .regular))
          .foregroundStyle(appearance.muted)
          .frame(width: 15, height: 15)
        Text(title)
          .font(.system(size: 12.5))
          .foregroundStyle(appearance.inkSecondary)
        Spacer(minLength: 0)
      }
    }
  }

  private var quickNewAgentSheet: some View {
    VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x3) {
      HStack {
        Text("Launch New Agent")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(WorkspaceTheme.ink)
        Spacer()
        Button {
          showQuickNewAgentSheet = false
        } label: {
          Image(systemName: "xmark")
            .font(.caption.weight(.semibold))
            .foregroundStyle(WorkspaceTheme.muted)
        }
        .buttonStyle(.plain)
      }

      if let note = newSessionNote {
        FleetNoteRow(note: note) { newSessionNote = nil }
      }

      HStack(spacing: 8) {
        TextField("Workspace / project (blank = auto)", text: $newSessionWorkspace)
          .textFieldStyle(.roundedBorder)
          .font(WorkspaceTheme.Typography.secondary)
        if !fleet.workspaces.isEmpty {
          Menu("Pick") {
            Button("Auto-select") { newSessionWorkspace = "" }
            Divider()
            ForEach(fleet.workspaces) { ws in
              Button(ws.name) { newSessionWorkspace = ws.name }
            }
          }
          .font(WorkspaceTheme.Typography.caption)
        }
      }

      HStack(spacing: 10) {
        Picker("Model", selection: $newSessionModel) {
          Text("Automatic by task").tag("")
          ForEach(quickLaunchModelOptions) { option in
            Text(option.label).tag(option.id)
          }
        }
        .pickerStyle(.menu)

        Picker("Effort", selection: $newSessionEffort) {
          Text("Low").tag("low")
          Text("Medium").tag("medium")
          Text("High").tag("high")
          Text("Max").tag("max")
        }
        .pickerStyle(.segmented)
        .frame(maxWidth: 210)
      }

      Picker("Location", selection: $newSessionLocation) {
        Text(defaultAgentLocation == "openagi" ? "Default (OpenAGI)" : "OpenAGI (Native)").tag("openagi")
        Text(defaultAgentLocation == "paseo" ? "Default (Paseo)" : "Paseo").tag("paseo")
      }
      .pickerStyle(.menu)

      TextField("Optional session title", text: $newSessionTitle)
        .textFieldStyle(.roundedBorder)
        .font(WorkspaceTheme.Typography.secondary)

      TextField("What should this agent work on?", text: $newSessionPrompt, axis: .vertical)
        .shiftReturnInsertsNewline()
        .textFieldStyle(.roundedBorder)
        .font(WorkspaceTheme.Typography.secondary)
        .lineLimit(3...6)

      HStack {
        Button("Cancel") { showQuickNewAgentSheet = false }
        Spacer()
        let canLaunch = !isStartingSession && !newSessionPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        WorkspaceActionButton(prominent: true, small: false) {
          Task {
            isStartingSession = true
            defer { isStartingSession = false }
            let rawWs = newSessionWorkspace.trimmingCharacters(in: .whitespacesAndNewlines)
            let chosenWs = rawWs.isEmpty ? nil : rawWs
            let matched = chosenWs.flatMap { name in
              fleet.workspaces.first {
                $0.name.caseInsensitiveCompare(name) == .orderedSame
                  || $0.id.caseInsensitiveCompare(name) == .orderedSame
              }
            }
            let res = await fleet.startWorkspaceSession(
              workspace: chosenWs,
              cwd: matched?.defaultTarget?.cwd,
              serverId: matched?.defaultTarget?.serverId,
              title: newSessionTitle,
              model: newSessionModel,
              effort: newSessionEffort,
              prompt: newSessionPrompt,
              location: newSessionLocation
            )
            newSessionNote = FleetNote(text: res.message, isError: !res.ok)
            if res.ok {
              newSessionTitle = ""
              newSessionModel = ""
              newSessionPrompt = ""
              showQuickNewAgentSheet = false
              if let tk = res.threadKey {
                nav.selectedChannel = .agentChat(tk)
              }
            }
          }
        } label: {
          if isStartingSession {
            HStack(spacing: 6) {
              ProgressView().controlSize(.small)
              Text("Starting…")
            }
          } else {
            Label("Launch Agent", systemImage: "play.fill")
          }
        }
        .disabled(!canLaunch)
      }
    }
    .padding(18)
    .frame(width: 460)
    .background(WorkspaceTheme.surface)
    .task {
      await infraStore.refreshLoadBalancer(force: true)
    }
  }

  private enum SidebarTrailingTone {
    case muted
    case accent
    case warnPill
    case mono
  }

  private func sidebarNavRow(
    title: String,
    systemImage: String,
    trailingText: String? = nil,
    trailingTone: SidebarTrailingTone = .muted,
    isActive: Bool,
    action: @escaping () -> Void
  ) -> some View {
    WorkspaceSidebarHoverRow(isActive: isActive, verticalPadding: 6, action: action) {
      HStack(spacing: 9) {
        Image(systemName: systemImage)
          .font(.system(size: 13.5, weight: .regular))
          .foregroundStyle(isActive ? appearance.ink : appearance.muted)
          .frame(width: 14, height: 14, alignment: .center)
        Text(title)
          .font(.system(size: 13, weight: isActive ? .medium : .regular))
          .foregroundStyle(isActive ? appearance.ink : appearance.inkSecondary)
          .lineLimit(1)
        Spacer(minLength: 4)
        if let trailingText {
          switch trailingTone {
          case .muted:
            Text(trailingText)
              .font(.system(size: 11).monospacedDigit())
              .foregroundStyle(appearance.muted)
          case .accent:
            Text(trailingText)
              .font(.system(size: 11, weight: .medium).monospacedDigit())
              .foregroundStyle(appearance.accent)
          case .warnPill:
            Text(trailingText)
              .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
              .padding(.horizontal, 6)
              .padding(.vertical, 1)
              .background(appearance.caution.opacity(0.14), in: Capsule())
              .foregroundStyle(appearance.caution)
          case .mono:
            Text(trailingText)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(appearance.muted)
          }
        }
      }
    }
  }

  /// Compact 2-line pinned-project row inside Pinned so hub-pinned
  /// projects are always 1 click away with crisp live status metadata.
  private func sidebarPinnedProjectRow(_ summary: SupervisorChannelSummary, projectName: String, isActive: Bool) -> some View {
    HStack(alignment: .center, spacing: 8) {
      Text("#")
        .font(.system(size: 12, weight: .regular, design: .monospaced))
        .foregroundStyle(isActive ? appearance.ink : appearance.muted)
        .frame(width: 13, alignment: .center)
      VStack(alignment: .leading, spacing: 1.5) {
        Text(projectName)
          .font(.system(size: 12.7, weight: isActive ? .medium : .regular))
          .foregroundStyle(appearance.ink)
          .lineLimit(1)
        Text("\(summary.runningCount) active · \(summary.totalCount) session\(summary.totalCount == 1 ? "" : "s")")
          .font(.system(size: 11))
          .foregroundStyle(appearance.muted)
          .lineLimit(1)
      }
      Spacer(minLength: 4)
      if summary.runningCount > 0 {
        Circle()
          .fill(appearance.accent)
          .frame(width: 6, height: 6)
          .accessibilityLabel("\(summary.runningCount) running")
      }
      if summary.waitingCount > 0 {
        Text("\(summary.waitingCount)")
          .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
          .padding(.horizontal, 5)
          .padding(.vertical, 1)
          .background(appearance.caution.opacity(0.14), in: Capsule())
          .foregroundStyle(appearance.caution)
      }
    }
    .help("Pinned project #\(projectName)")
  }

  /// Compact 2-line Paseo-style sidebar row that jumps straight into a live agent chat.
  private func sidebarAgentRow(_ session: SupervisorSessionBrief, showProjectTag: Bool, isActive: Bool) -> some View {
    let isRunning = isActiveAgentState(session.state)
    let hasQuestion = openQuestionThreadKeys.contains(session.id)
    let isPinned = pinnedAgentKeys.contains(session.id)
    let canonicalProject = session.project.lowercased() == "general"
      ? nil
      : SupervisorChannelGrouping.canonicalProjectDisplayName(session.project, displayMap: projectDisplayNameMap)
    let subParts: [String] = [
      showProjectTag ? canonicalProject : nil,
      nativeSidebarTag(for: session.id),
      isRunning ? "Running" : (hasQuestion ? "Needs decision" : session.state.capitalized),
      displayHostLabel(session.host)
    ].compactMap { $0 }

    return HStack(alignment: .top, spacing: 8) {
      Circle()
        .fill(
          isRunning
            ? appearance.accent
            : (hasQuestion ? appearance.caution : appearance.dim)
        )
        .frame(width: 6, height: 6)
        .frame(width: 13, height: 13, alignment: .center)
        .padding(.top, 2)
      VStack(alignment: .leading, spacing: 1.5) {
        Text(session.title)
          .font(.system(size: 12.7, weight: isActive || isRunning ? .medium : .regular))
          .foregroundStyle(isActive ? appearance.ink : appearance.ink.opacity(0.92))
          .lineLimit(1)
        if !subParts.isEmpty {
          Text(subParts.joined(separator: " · "))
            .font(.system(size: 11))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 4)
      VStack(alignment: .trailing, spacing: 2) {
        if let age = FleetConsumer.age(session.lastActivityISO) {
          Text(age)
            .font(.system(size: 10.5).monospacedDigit())
            .foregroundStyle(appearance.muted)
        }
        if isPinned {
          Image(systemName: "pin.fill")
            .font(.system(size: 8.5))
            .foregroundStyle(appearance.muted.opacity(0.75))
        }
      }
    }
    .help("\(session.title) · \(session.state)")
  }

  @ViewBuilder
  private func agentRowContextMenu(_ session: SupervisorSessionBrief) -> some View {
    let isPinned = pinnedAgentKeys.contains(session.id)
    let thread = fleet.thread(session.id)
    let openChat = thread?.openChat ?? fleet.details[session.id]?.openChat
    Button(isPinned ? "Unpin from Sidebar" : "Pin to Sidebar", systemImage: isPinned ? "pin.slash" : "pin") {
      togglePinAgent(session.id)
    }
    Button("Open in Thread Inspector", systemImage: "sidebar.trailing") {
      openInspector(.session(session.id))
    }
    Button("Move to Project / Theme…", systemImage: "folder.badge.gearshape") {
      organizeProjectDraft = session.project == "general" ? "" : session.project
      organizeThemeDraft = session.theme == "General" ? "" : session.theme
      organizingSessionKey = session.id
    }
    if let chat = openChat, let btnTitle = FleetChatOpener.buttonTitle(chat) {
      Button("\(btnTitle) ↗", systemImage: "arrow.up.right.square") {
        fleet.openChat(chat)
      }
    }
  }

  /// Open when the owner opened it, else when something in it waits on
  /// them or it (or one of its themes or live agent chats) is selected.
  private func projectExpansion(_ projName: String, waiting: Int) -> Binding<Bool> {
    let key = projName.lowercased()
    return Binding(
      get: {
        if collapsedProjects.contains(key) { return false }
        if expandedProjects.contains(key) { return true }
        switch activeChannel {
        case let .project(name), let .subchannel(name, _):
          if name.lowercased() == key { return true }
        case let .agentChat(threadKey):
          if let brief = sessionBrief(for: threadKey),
             SupervisorChannelGrouping.normalizeProject(explicit: brief.project, cwd: brief.cwd).lowercased() == key {
            return true
          }
        default:
          break
        }
        return waiting > 0
      },
      set: { open in
        if open {
          expandedProjects.insert(key)
          collapsedProjects.remove(key)
        } else {
          collapsedProjects.insert(key)
          expandedProjects.remove(key)
        }
      }
    )
  }

  private func projectName(for summary: SupervisorChannelSummary) -> String {
    if case let .project(name) = summary.kind { return name }
    return summary.displayName
  }

  // MARK: - Detail Stage + Single Unified 40pt Header

  private var generalWorkspaceLayer: some View {
    HStack(spacing: 0) {
      VStack(spacing: 0) {
        unifiedTopHeader(channel: .general, isActive: activeChannel == .general)
        Rectangle()
          .fill(appearance.edge)
          .frame(height: 0.5)
        supervisorTranscript
        floatingBottomDock
      }
      .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
      .clipped()

      if isInspectorOpen {
        Rectangle()
          .fill(appearance.edge)
          .frame(width: 0.5)
        generalInspectorPane
          .frame(width: 372)
          .clipped()
      }
    }
    .background(appearance.canvas)
  }

  private var needsYouWorkspaceLayer: some View {
    VStack(spacing: 0) {
      unifiedTopHeader(channel: .needsYou, isActive: activeChannel == .needsYou)
      Rectangle()
        .fill(appearance.edge)
        .frame(height: 0.5)
      needsYouMasterDetailStage
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .background(appearance.canvas)
  }

  private var otherChannelDetailStage: some View {
    VStack(spacing: 0) {
      unifiedTopHeader(channel: activeChannel, isActive: true)
      Rectangle()
        .fill(appearance.edge)
        .frame(height: 0.5)

      Group {
        if activeChannel == .codingWorkspace {
          CodingWorkspaceView(client: codingClient)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if case let .agentChat(threadKey) = activeChannel {
          agentChatStage(threadKey)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if activeChannel == .projects {
          ProjectsStatusBoardView(
            fleet: fleet,
            selectedProjectId: selectedBoardProjectId,
            onSelectProject: { projectId in
              selectedBoardProjectId = projectId
              inspectorSelection = nil
              isInspectorOpen = true
            },
            onOpenProject: { projectName in
              previousChannelWasProjects = true
              nav.selectedChannel = .project(projectName)
            },
            onOpenNeedsYou: { questionId in
              nav.selectedChannel = .needsYou
              if let questionId, !questionId.isEmpty {
                inboxSelection = .question(questionId)
              }
            },
            onOpenThread: { threadKey in
              previousChannelWasProjects = true
              nav.selectedChannel = .agentChat(threadKey)
            },
            onAskSupervisorForBrief: { prompt in
              nav.selectedChannel = .general
              Task {
                _ = await supervisor.sendMessage(
                  prompt,
                  attachments: [],
                  override: nil,
                  parallel: false
                )
              }
            }
          )
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          ScrollViewReader { proxy in
            ScrollView {
              LazyVStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x4) {
                switch activeChannel {
                case .needsYou, .projects, .general, .codingWorkspace, .agentChat:
                  EmptyView()
                case .tasks:
                  tasksStage
                case .sessions:
                  sessionsStage
                case .activity:
                  activityStage
                case .hosts:
                  WorkspaceHostsView(store: infraStore, fleet: fleet)
                case .schedules:
                  WorkspaceSchedulesView(store: infraStore, fleet: fleet)
                case let .project(projName):
                  projectStage(projName)
                case let .subchannel(projName, subName):
                  projectStage(projName, subchannel: subName)
                }
              }
              .padding(.horizontal, WorkspaceTheme.Spacing.x6)
              .padding(.top, WorkspaceTheme.Spacing.x4)
              .padding(.bottom, WorkspaceTheme.Spacing.x5)
              .frame(maxWidth: 880, alignment: .leading)
              .frame(maxWidth: .infinity)
            }
            .onChange(of: inspectorSelection) { _, selection in
              if case let .question(id)? = selection {
                withAnimation(.easeOut(duration: 0.15)) {
                  proxy.scrollTo("needs-you-\(id)")
                }
              }
            }
          }
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if activeChannel.showsSupervisorBottomDock {
          floatingBottomDock
        }
      }
    }
    .background(appearance.canvas)
  }

  private var supervisorTranscript: some View {
    SupervisorTranscriptScrollView(
      isActive: activeChannel == .general,
      presentation: nav.supervisorPresentation,
      messageIDs: supervisor.messages.map(\.id),
      requestedScrollMessageID: $requestedScrollMessageID,
      highlightedMessageID: $highlightedMessageID,
      focusedThreadRootID: activeChannel == .general ? focusedThreadRootID : nil,
      appearance: appearance,
      content: { generalStage },
      threadOverlay: { rootId in focusedThreadOverlay(rootId: rootId) }
    )
  }

  /// Single unified `40pt` top header across the right canvas (replaces macOS
  /// toolbar + titlebar + redundant agent header stack).
  private func unifiedTopHeader(channel: WorkspaceChannel, isActive: Bool) -> some View {
    HStack(spacing: 10) {
      WorkspaceHeaderIconButton(
        systemImage: "sidebar.left",
        isActive: !sidebarVisible,
        help: sidebarVisible ? "Hide sidebar" : "Show sidebar"
      ) {
        withAnimation(.easeOut(duration: 0.16)) {
          sidebarVisible.toggle()
        }
      }

      headerBreadcrumb(for: channel)

      Spacer(minLength: 8)

      // Active & waiting status pill (unified count — excludes historical idle sessions)
      Button {
        showBackgroundWatchesPopover.toggle()
      } label: {
        HStack(spacing: 6) {
          Circle()
            .fill(activeWatchCount > 0 ? appearance.accent : (waitingTotal > 0 ? appearance.caution : appearance.muted))
            .frame(width: 6, height: 6)
          let parallelCount = supervisor.hubParallelRunning.count
          Text(
            parallelCount > 0
              ? (waitingTotal > 0
                ? "Fleet: \(activeWatchCount) running · \(waitingTotal) need you · \(parallelCount) parallel"
                : "Fleet: \(activeWatchCount) running · \(parallelCount) parallel")
              : (waitingTotal > 0
                ? "Fleet: \(activeWatchCount) running · \(waitingTotal) need you"
                : "Fleet: \(activeWatchCount) running")
          )
          .font(.system(size: 11.5, weight: .medium))
          .lineLimit(1)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(
          (activeWatchCount > 0 ? appearance.accentSoft : appearance.surface),
          in: Capsule()
        )
        .overlay(
          Capsule().strokeBorder(
            activeWatchCount > 0 ? appearance.accentBorder : appearance.edge,
            lineWidth: 0.5
          )
        )
        .foregroundStyle(activeWatchCount > 0 ? appearance.accent : appearance.inkSecondary)
      }
      .buttonStyle(.plain)
      .help("\(liveCounts.running) running · \(liveCounts.waitingCI) waiting CI · \(waitingTotal) waiting · \(sessionBriefs.count) total tracked sessions")
      .popover(isPresented: isActive ? $showBackgroundWatchesPopover : .constant(false), arrowEdge: .bottom) {
        backgroundWatchesPopoverView
      }

      // Search… ⌘K trigger
      Button {
        openCommandPalette()
      } label: {
        HStack(spacing: 8) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 12, weight: .regular))
            .foregroundStyle(appearance.muted)
          Text("Search…")
            .font(.system(size: 12))
            .foregroundStyle(appearance.muted)
          Spacer(minLength: 4)
          Text("\u{2318}K")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(appearance.muted)
            .padding(.horizontal, 4)
            .padding(.vertical, 1)
            .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
        }
        .padding(.horizontal, 9)
        .frame(minWidth: 158, maxWidth: 184, minHeight: 26, maxHeight: 26)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .strokeBorder(appearance.edge, lineWidth: 0.5)
        )
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
      }
      .buttonStyle(.plain)
      .help("Search projects, chats and agent threads (\u{2318}K)")

      WorkspaceHeaderIconButton(
        systemImage: "arrow.clockwise",
        help: fleet.scanning ? "Scanning…" : "Scan coding agents now (\u{2318}R)"
      ) {
        Task {
          await fleet.scan()
          await fleet.loadHierarchy()
          await fleet.fetchPortfolio()
          await fleet.fetchOwnerRequests()
        }
      }
      .disabled(fleet.scanning)

      WorkspaceHeaderIconButton(
        systemImage: "sidebar.trailing",
        isActive: showsRightPanel,
        help: activeChannel == .general ? "Toggle Requests & Projects Rail" : "Toggle Inspector"
      ) {
        if activeChannel == .general {
          isInspectorOpen.toggle()
        } else if activeChannel == .projects {
          if showsRightPanel {
            selectedBoardProjectId = nil
            inspectorSelection = nil
            isInspectorOpen = false
          } else {
            let firstProj = fleet.cachedProjectsBoard().items.first?.id
            selectedBoardProjectId = selectedBoardProjectId ?? firstProj
            isInspectorOpen = true
          }
        } else {
          if inspectorSelection == nil, let first = orderedInspectorSelections.first {
            inspectorSelection = first
          }
          isInspectorOpen.toggle()
        }
      }

      MacQuietHealthDotButton(
        presentation: MacQuietHealthEvaluator.presentation(
          status: fleet.status,
          hubUnreachable: supervisor.lastError != nil && supervisor.messages.isEmpty,
          hubUnreachableLine: supervisor.lastError
        )
      )

      headerMoreMenu
    }
    .padding(.leading, sidebarVisible ? 12 : 76)
    .padding(.trailing, 12)
    .frame(height: 40)
    .background(WorkspaceWindowDragArea())
  }

  @ViewBuilder
  private func headerBreadcrumb(for channel: WorkspaceChannel) -> some View {
    switch channel {
    case let .agentChat(threadKey):
      let brief = sessionBrief(for: threadKey)
      let thread = fleet.thread(threadKey)
      let detail = fleet.details[threadKey]
      let projectLabel = brief.flatMap { $0.project.lowercased() == "general" ? nil : $0.project }
      let sessionTitle = agentDisplayName(for: threadKey)
      let branchOrHost = detail?.branch ?? displayHostLabel(thread?.host ?? brief?.host)
      HStack(spacing: 6) {
        if !channelHistory.isEmpty || previousChannelWasProjects {
          backBreadcrumbButton
        }
        if let projectLabel {
          Button {
            nav.selectedChannel = .project(projectLabel)
          } label: {
            Text(projectLabel)
              .font(.system(size: 13, weight: .medium))
              .foregroundStyle(appearance.ink)
              .lineLimit(1)
          }
          .buttonStyle(.plain)
          Text("/")
            .font(.system(size: 12.5))
            .foregroundStyle(appearance.dim)
        }
        Text(sessionTitle)
          .font(.system(size: 13, weight: projectLabel == nil ? .medium : .regular))
          .foregroundStyle(projectLabel == nil ? appearance.ink : appearance.inkSecondary)
          .lineLimit(1)
          .truncationMode(.tail)
        if let nativeBadge = nativeBadgeLabel(for: threadKey) {
          HStack(spacing: 4) {
            Image(systemName: "cpu")
              .font(.system(size: 9.5, weight: .semibold))
            Text(nativeBadge)
              .font(.system(size: 10.5, weight: .medium))
              .lineLimit(1)
          }
          .foregroundStyle(appearance.inkSecondary)
          .padding(.horizontal, 7)
          .padding(.vertical, 2)
          .background(appearance.surface, in: Capsule())
          .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
          .fixedSize()
        }
        if let branchOrHost, !branchOrHost.isEmpty {
          Text("· \(branchOrHost)")
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      .layoutPriority(1)
    case let .project(name):
      let count = SupervisorChannelGrouping.filterSessions(sessionBriefs, project: name).count
      HStack(spacing: 6) {
        if !channelHistory.isEmpty || previousChannelWasProjects {
          backBreadcrumbButton
        }
        Text("#")
          .font(.system(size: 12.5, design: .monospaced))
          .foregroundStyle(appearance.muted)
        Text(name)
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(appearance.ink)
          .lineLimit(1)
        Text("· \(count) session\(count == 1 ? "" : "s")")
          .font(.system(size: 12))
          .foregroundStyle(appearance.muted)
          .lineLimit(1)
      }
    case let .subchannel(project, sub):
      let leaf = sub.split(separator: "/").dropFirst().joined(separator: "/")
      HStack(spacing: 6) {
        if !channelHistory.isEmpty || previousChannelWasProjects {
          backBreadcrumbButton
        }
        Button {
          nav.selectedChannel = .project(project)
        } label: {
          Text(project)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(appearance.ink)
            .lineLimit(1)
        }
        .buttonStyle(.plain)
        Text("/")
          .font(.system(size: 12.5))
          .foregroundStyle(appearance.dim)
        Text(leaf.isEmpty ? sub : leaf)
          .font(.system(size: 13))
          .foregroundStyle(appearance.inkSecondary)
          .lineLimit(1)
      }
    default:
      HStack(spacing: 7) {
        Text(channel == .general ? "Chat" : (channel == .needsYou ? "Inbox" : navigationTitleText))
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(appearance.ink)
          .lineLimit(1)
        Text("·")
          .font(.system(size: 12))
          .foregroundStyle(appearance.dim)
        Text(
          channel == .general
            ? "Synced across Mac, Paseo, iPhone, and Even G2 · \(runningCount) running · \(waitingTotal) waiting"
            : (channel == .needsYou
              ? (waitingTotal == 0 ? "Queue clear" : "\(waitingTotal) awaiting decision or approval")
              : navigationSubtitleText)
        )
          .font(.system(size: 12))
          .foregroundStyle(appearance.muted)
          .lineLimit(1)
          .truncationMode(.tail)
      }
    }
  }

  private var backBreadcrumbButton: some View {
    let targetChannel: WorkspaceChannel? = channelHistory.last ?? (previousChannelWasProjects ? .projects : nil)
    let labelText = targetChannel?.backDestinationLabel ?? "Back"
    return Button {
      navigateBack()
    } label: {
      HStack(spacing: 4) {
        Image(systemName: "chevron.left")
          .font(.system(size: 9.5, weight: .semibold))
        Text(labelText)
          .font(.system(size: 11.5, weight: .medium))
          .lineLimit(1)
      }
      .foregroundStyle(appearance.inkSecondary)
      .padding(.horizontal, 8)
      .padding(.vertical, 3)
      .background(appearance.surface, in: Capsule())
      .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .fixedSize(horizontal: true, vertical: false)
    .help("Back to \(labelText)")
  }

  private func navigateBack() {
    if let prev = channelHistory.popLast() {
      isNavigatingBack = true
      if prev == .projects {
        previousChannelWasProjects = false
      }
      nav.selectedChannel = prev
    } else if previousChannelWasProjects {
      previousChannelWasProjects = false
      nav.selectedChannel = .projects
    }
  }

  private func sendSupervisorMessageAboutProject(projectName: String, text: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let scoped = trimmed.localizedCaseInsensitiveContains(projectName)
      ? trimmed
      : "[Project: #\(projectName)] \(trimmed)"
    sendDirectMessageToSupervisor(scoped)
  }

  private func launchZeroToOneStarter(_ starter: ZeroToOneOnboardingStarter) {
    nav.selectedChannel = .general
    composerText = starter.prompt
    composerFocused = true
  }

  private func sendDirectMessageToSupervisor(_ text: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    Task {
      _ = await supervisor.sendMessage(
        trimmed,
        attachments: [],
        override: nil,
        parallel: false
      )
      await fleet.fetchOwnerRequests()
    }
  }

  private var selectedBoardProjectItem: ProjectBoardItem? {
    guard let projId = selectedBoardProjectId else { return nil }
    return fleet.cachedProjectsBoard().items.first { $0.id == projId }
  }

  private var generalInspectorPane: some View {
    Group {
      if let selection = inspectorSelection {
        let list = orderedInspectorSelections
        let idx = list.firstIndex(of: selection)
        VStack(spacing: 0) {
          HStack(spacing: 6) {
            Button {
              inspectorSelection = nil
            } label: {
              HStack(spacing: 4) {
                Image(systemName: "chevron.left")
                  .font(.system(size: 10, weight: .semibold))
                Text("Back to \(rightRailTab.title)")
                  .font(.system(size: 11.5, weight: .medium))
              }
              .foregroundStyle(appearance.inkSecondary)
            }
            .buttonStyle(.plain)
            Spacer()
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          Rectangle().fill(appearance.edge).frame(height: 0.5)
          SupervisorThreadInspectorView(
            selection: selection,
            fleet: fleet,
            supervisor: supervisor,
            activeLabelFilters: $activeLabelFilters,
            canStepBackward: (idx ?? 0) > 0,
            canStepForward: idx.map { $0 + 1 < list.count } ?? (!list.isEmpty),
            onStep: { delta in stepInspector(delta) },
            onClose: { inspectorSelection = nil },
            onOpenQuestionInChat: { q in
              SupervisorOnCall.shared.selectTarget(q)
              composerMode = .chat
              composerText = "About \"\(q.title)\": "
              composerFocused = true
            },
            onClaimTask: { task in
              Task {
                claimingTaskIDs.insert(task.id)
                defer { claimingTaskIDs.remove(task.id) }
                if let tk = await supervisor.claimTaskInPaseo(task) {
                  openInspector(.session(tk))
                }
              }
            },
            onPromoteSessionToTask: { thread in
              let proj = SupervisorChannelGrouping.normalizeProject(repo: thread.repo, workspace: thread.workspace, cwd: thread.cwd)
              Task {
                await supervisor.createBoardTask(
                  title: "Follow up: \(thread.name)",
                  description: thread.lastAgentText ?? "",
                  project: proj,
                  subchannel: thread.subchannel,
                  labels: thread.labels,
                  startSession: false
                )
              }
            },
            onOpenFullChat: { key in
              nav.selectedChannel = .agentChat(key)
              isInspectorOpen = false
            }
          )
        }
      } else {
        SupervisorRightRailView(
          fleet: fleet,
          selectedTab: $rightRailTab,
          inspectedProjectId: $rightRailInspectedProjectId,
          onClose: { isInspectorOpen = false },
          onJumpToMessage: { msgId in
            jumpToSupervisorMessage(msgId)
          },
          onOpenThread: { tk in
            nav.selectedChannel = .agentChat(tk)
          },
          onOpenRequestThread: { req in
            if let rootId = req.effectiveThreadRootId {
              openFocusedThread(rootId: rootId)
            } else if let msgId = req.messageId, !msgId.isEmpty {
              jumpToSupervisorMessage(msgId)
            }
          },
          onReplyToRequest: { req, text in
            let rootId = req.effectiveThreadRootId
            Task {
              let ok = await supervisor.sendMessage(
                text,
                replyToMessageId: req.messageId ?? rootId,
                threadRootId: rootId,
                inThreadOnly: false
              )
              if ok {
                await fleet.fetchOwnerRequests()
              }
            }
          },
          onOpenProjectChannel: { name in
            nav.selectedChannel = .project(name)
          },
          onOpenProjectsBoard: { projId in
            selectedBoardProjectId = projId
            nav.selectedChannel = .projects
          },
          onMessageSupervisorAboutProject: { projName, text in
            sendSupervisorMessageAboutProject(projectName: projName, text: text)
          },
          onSendToSupervisor: { text in
            sendDirectMessageToSupervisor(text)
          },
          onOpenQuestion: { questionId in
            nav.selectedChannel = .needsYou
            if !questionId.isEmpty {
              inboxSelection = .question(questionId)
            }
          },
          chatDecisionCards: activeChatDecisionCards,
          onSendChatReply: { reply in
            Task { _ = await supervisor.sendMessage(reply) }
          },
          onSendSecret: { tk, env in
            secretHandoffTargetKey = tk
            secretHandoffEnvName = env
            showSecretHandoffSheet = true
          }
        )
      }
    }
    .background(appearance.sidebarBg)
  }

  private var inspectorPane: some View {
    Group {
      if activeChannel == .projects, let projectItem = selectedBoardProjectItem {
        ProjectDetailInspectorView(
          item: projectItem,
          fleet: fleet,
          onClose: { selectedBoardProjectId = nil },
          onOpenProject: { name in
            previousChannelWasProjects = true
            nav.selectedChannel = .project(name)
          },
          onOpenThread: { tk in
            previousChannelWasProjects = true
            nav.selectedChannel = .agentChat(tk)
          },
          onMessageSupervisor: { projName, text in
            sendSupervisorMessageAboutProject(projectName: projName, text: text)
          }
        )
      } else if let selection = inspectorSelection {
        let list = orderedInspectorSelections
        let idx = list.firstIndex(of: selection)
        VStack(spacing: 0) {
          if activeChannel == .general {
            HStack(spacing: 6) {
              Button {
                inspectorSelection = nil
              } label: {
                HStack(spacing: 4) {
                  Image(systemName: "chevron.left")
                    .font(.system(size: 10, weight: .semibold))
                  Text("Back to \(rightRailTab.title)")
                    .font(.system(size: 11.5, weight: .medium))
                }
                .foregroundStyle(appearance.inkSecondary)
              }
              .buttonStyle(.plain)
              Spacer()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            Rectangle().fill(appearance.edge).frame(height: 0.5)
          }
          SupervisorThreadInspectorView(
            selection: selection,
            fleet: fleet,
            supervisor: supervisor,
            activeLabelFilters: $activeLabelFilters,
            canStepBackward: (idx ?? 0) > 0,
            canStepForward: idx.map { $0 + 1 < list.count } ?? (!list.isEmpty),
            onStep: { delta in stepInspector(delta) },
            onClose: {
              if activeChannel == .general {
                inspectorSelection = nil
              } else {
                isInspectorOpen = false
              }
            },
            onOpenQuestionInChat: { q in
              SupervisorOnCall.shared.selectTarget(q)
              composerMode = .chat
              composerText = "About \"\(q.title)\": "
              if activeChannel.showsSupervisorBottomDock {
                inlineChatOpen = true
                composerFocused = true
              } else {
                nav.selectedChannel = .general
                Task { @MainActor in
                  composerFocused = true
                }
              }
            },
            onClaimTask: { task in
              Task {
                claimingTaskIDs.insert(task.id)
                defer { claimingTaskIDs.remove(task.id) }
                if let tk = await supervisor.claimTaskInPaseo(task) {
                  openInspector(.session(tk))
                }
              }
            },
            onPromoteSessionToTask: { thread in
              let proj = SupervisorChannelGrouping.normalizeProject(repo: thread.repo, workspace: thread.workspace, cwd: thread.cwd)
              Task {
                await supervisor.createBoardTask(
                  title: "Follow up: \(thread.name)",
                  description: thread.lastAgentText ?? "",
                  project: proj,
                  subchannel: thread.subchannel,
                  labels: thread.labels,
                  startSession: false
                )
              }
            },
            onOpenFullChat: { key in
              nav.selectedChannel = .agentChat(key)
              isInspectorOpen = false
            }
          )
        }
      } else if activeChannel == .general {
        SupervisorRightRailView(
          fleet: fleet,
          selectedTab: $rightRailTab,
          inspectedProjectId: $rightRailInspectedProjectId,
          onClose: { isInspectorOpen = false },
          onJumpToMessage: { msgId in
            jumpToSupervisorMessage(msgId)
          },
          onOpenThread: { tk in
            nav.selectedChannel = .agentChat(tk)
          },
          onOpenRequestThread: { req in
            if let rootId = req.effectiveThreadRootId {
              openFocusedThread(rootId: rootId)
            } else if let msgId = req.messageId, !msgId.isEmpty {
              jumpToSupervisorMessage(msgId)
            }
          },
          onReplyToRequest: { req, text in
            let rootId = req.effectiveThreadRootId
            Task {
              let ok = await supervisor.sendMessage(
                text,
                replyToMessageId: req.messageId ?? rootId,
                threadRootId: rootId,
                inThreadOnly: false
              )
              if ok {
                await fleet.fetchOwnerRequests()
              }
            }
          },
          onOpenProjectChannel: { name in
            nav.selectedChannel = .project(name)
          },
          onOpenProjectsBoard: { projId in
            selectedBoardProjectId = projId
            nav.selectedChannel = .projects
          },
          onMessageSupervisorAboutProject: { projName, text in
            sendSupervisorMessageAboutProject(projectName: projName, text: text)
          },
          onSendToSupervisor: { text in
            sendDirectMessageToSupervisor(text)
          },
          onOpenQuestion: { questionId in
            nav.selectedChannel = .needsYou
            if !questionId.isEmpty {
              inboxSelection = .question(questionId)
            }
          },
          chatDecisionCards: activeChatDecisionCards,
          onSendChatReply: { reply in
            Task { _ = await supervisor.sendMessage(reply) }
          },
          onSendSecret: { tk, env in
            secretHandoffTargetKey = tk
            secretHandoffEnvName = env
            showSecretHandoffSheet = true
          }
        )
      } else {
        watchingForYouInspectorView
      }
    }
    .background(appearance.sidebarBg)
  }

  @ViewBuilder
  private func cliModelChoices(
    _ provider: String, title: String, field: String, choices: [CLIModelChoice], fallbackModel: String
  ) -> some View {
    let preferred = fallbackModel
    let options = choices.contains { $0.id == preferred } ? choices
      : [CLIModelChoice(id: preferred, label: ["default", "auto"].contains(preferred) ? "CLI default" : preferred)] + choices
    ForEach(options) { option in
      Button {
        Task { await supervisor.selectModelPreference(preference: provider, modelField: field, modelId: option.id) }
      } label: {
        let label = "\(title) · \(option.label)"
        if supervisor.activeProvider == provider && preferred == option.id {
          Label(label, systemImage: "checkmark")
        } else {
          Text(label)
        }
      }
    }
  }

  @ViewBuilder
  private var supervisorModelMenuContent: some View {
    if let issue = infraStore.loadBalancer?.catalogIssue {
      Text(issue == "authorization" ? "Model list rejected · Check proxy sign-in" : "Load balancer model list unavailable")
    } else if infraStore.loadBalancerError != nil {
      Text("Load balancer unavailable · Check the fleet computer")
    }
    Section("Subscriptions & CLI ($0 API)") {
      if supervisor.claudeCliAvailable {
        cliModelChoices("claude-cli", title: "Claude Code", field: "claudeCliModel",
                        choices: supervisor.claudeCliModels, fallbackModel: supervisor.claudeCliModel ?? "default")
      } else {
        Text(supervisor.claudeCliInstalled ? "Claude Code · Sign in on the hub" : "Claude Code · Install on the hub")
      }
      if supervisor.codexCliAvailable {
        cliModelChoices("codex-cli", title: "Codex", field: "codexCliModel",
                        choices: supervisor.codexCliModels, fallbackModel: supervisor.codexCliModel ?? "auto")
      } else {
        Text(supervisor.codexCliInstalled ? "Codex · Sign in on the hub" : "Codex · Install on the hub")
      }
      if supervisor.usesCodexPlan, let fallbacks = supervisor.modelFallbacks {
        Text(fallbacks.isEmpty ? "Fallback: Off" : "Fallback: \(fallbacks.joined(separator: ", "))")
      }

      if supervisor.chatgptSignedIn {
        Button {
          Task { await supervisor.selectModelPreference(preference: "chatgpt") }
        } label: {
          if supervisor.activeProvider == "chatgpt" {
            Label("ChatGPT Plan ($0 API)", systemImage: "checkmark")
          } else {
            Text("ChatGPT Plan ($0 API)")
          }
        }
      }
    }

    Section("Local / On-device") {
      Button {
        Task { await supervisor.selectModelPreference(preference: "on-device") }
      } label: {
        if supervisor.activeProvider == "on-device" {
          Label("Apple Intelligence (On-device)", systemImage: "checkmark")
        } else {
          Text("Apple Intelligence (On-device)")
        }
      }

      let localDisplay = supervisor.localModel.map { "Ollama / Local · \($0)" } ?? "Ollama / Local"
      Button {
        Task { await supervisor.selectModelPreference(preference: "local") }
      } label: {
        if supervisor.activeProvider == "local" {
          Label(localDisplay, systemImage: "checkmark")
        } else {
          Text(localDisplay)
        }
      }
    }

    Button("Refresh models") {
      Task { await supervisor.refreshModelSettings(forceCatalog: true) }
    }
    ForEach(supervisor.catalogIssues.keys.sorted(), id: \.self) { key in
      Text(supervisor.catalogIssues[key] == "authorization" ? "\(key) · Check hub credentials" : "\(key) · Couldn’t load models")
    }
    if !supervisor.antigravityModels.isEmpty {
      Section("Antigravity · local agents") {
        ForEach(supervisor.antigravityModels) { choice in Text(choice.label) }
      }
    }
    Section(supervisor.catalogSources["openai"] == "proxy" ? "Codex · load balancer" : "OpenAI API") {
      ForEach(liveCodexModelOptions) { option in
        Button {
          Task { await supervisor.selectOpenAIModel(option.id) }
        } label: {
          if supervisor.activeProvider == "openai" && supervisor.activeModelId == option.id {
            Label(option.label, systemImage: "checkmark")
          } else {
            Text(option.label)
          }
        }
      }
    }
    if supervisor.anthropicConfigured || !liveClaudeModelOptions.isEmpty {
      Section(supervisor.catalogSources["anthropic"] == "proxy" ? "Claude · load balancer" : "Claude API") {
        ForEach(liveClaudeModelOptions) { option in
          Button {
            Task {
              await supervisor.selectModelPreference(
                preference: "anthropic",
                modelField: "anthropicModel",
                modelId: option.id
              )
            }
          } label: {
            if supervisor.activeProvider == "anthropic" && supervisor.activeModelId == option.id {
              Label(option.label, systemImage: "checkmark")
            } else {
              Text(option.label)
            }
          }
        }
      }
    }
  }

  private var supervisorChatSettings: some View {
    let effortOptions = supervisor.reasoningEffortOptions.isEmpty
      ? ["low", "medium", "high", "xhigh"]
      : supervisor.reasoningEffortOptions
    let effortLabel = supervisor.reasoningEffort.map { friendlyEffortLabel($0) } ?? "Default"

    let behavior = BusySendBehavior(rawValue: busySendPreference) ?? .default
    return Menu {
      Menu {
        supervisorModelMenuContent
      } label: {
        Label("Model · \(supervisor.isSwitchingModel ? "Switching…" : supervisor.activeModelLabel)", systemImage: "cpu")
      }
      .disabled(supervisor.isSwitchingModel)

      Menu {
        ForEach(effortOptions, id: \.self) { opt in
          Button {
            Task { _ = await supervisor.setReasoningEffort(opt) }
          } label: {
            let label = friendlyEffortLabel(opt)
            if supervisor.reasoningEffort?.lowercased() == opt.lowercased() {
              Label(label, systemImage: "checkmark")
            } else {
              Text(label)
            }
          }
        }
      } label: {
        Label("Reasoning · \(supervisor.isUpdatingReasoningEffort ? "Updating…" : effortLabel)", systemImage: "brain")
      }
      .disabled(supervisor.isUpdatingReasoningEffort || !supervisor.reasoningEffortSupported)
      .help(
        supervisor.reasoningEffortSupported
          ? "Supervisor reasoning effort (\(effortOptions.map { friendlyEffortLabel($0) }.joined(separator: " / ")))"
          : (supervisor.reasoningEffortUnavailableReason ?? "Current Supervisor model does not expose reasoning effort")
      )

      Menu {
        ForEach(BusySendBehavior.allCases) { option in
          Button {
            busySendPreference = option.rawValue
          } label: {
            if option == behavior {
              Label(option.title, systemImage: "checkmark")
            } else {
              Text(option.title)
            }
          }
          .help(option.detail)
        }
      } label: {
        Label("While busy · \(behavior == .queue ? "Queue" : "Send now")", systemImage: "text.bubble")
      }
    } label: {
      Label("Chat settings", systemImage: "gearshape")
    }
  }

  private var headerMoreMenu: some View {
    Menu {
      supervisorChatSettings

      Divider()

      Menu("Open Web Links In") {
        ForEach(ChatLinkOpenMode.allCases) { mode in
          Button {
            chatLinkOpenModeRaw = mode.rawValue
          } label: {
            if (ChatLinkOpenMode(rawValue: chatLinkOpenModeRaw) ?? .defaultBrowser) == mode {
              Label(mode.title, systemImage: "checkmark")
            } else {
              Text(mode.title)
            }
          }
        }
      }


      if let currentMode = fleet.status?.mode, !currentMode.isEmpty {
        let chatAutoApprove = fleet.status?.autoApprove ?? true
        let isSplitAuto = currentMode == "auto" && !chatAutoApprove
        Menu(isSplitAuto ? "Background Scans (Auto · Chat: Ask)" : "Background Scans (\(currentMode.capitalized))") {
          ForEach(["observe", "propose", "auto"], id: \.self) { mode in
            Button {
              Task { await supervisor.setFleetMode(mode) }
            } label: {
              if currentMode == mode {
                Label(mode.capitalized, systemImage: "checkmark")
              } else {
                Text(mode.capitalized)
              }
            }
          }
        }
        Menu("Direct Chat Actions (\(chatAutoApprove ? "Auto" : "Ask"))") {
          Button {
            Task { await supervisor.setFleetAutoApprove(true) }
          } label: {
            if chatAutoApprove {
              Label("Auto (run direct commands)", systemImage: "checkmark")
            } else {
              Text("Auto (run direct commands)")
            }
          }
          Button {
            Task { await supervisor.setFleetAutoApprove(false) }
          } label: {
            if !chatAutoApprove {
              Label("Ask ('yes NN' confirm)", systemImage: "checkmark")
            } else {
              Text("Ask ('yes NN' confirm)")
            }
          }
        }
        let approveCats = fleet.status?.autoApproveCategories ?? [:]
        let catEntries: [(id: String, label: String)] = [
          ("session_messaging", "Message Coding Sessions"),
          ("session_launch", "Start New Sessions"),
          ("active_work", "Active Work & Nudges"),
          ("card_triage", "Routine Card Triage (Non-Merge)")
        ]
        let activeCats = catEntries.filter { approveCats[$0.id] == "auto" }.count
        Menu("Auto-Approve Categories (\(activeCats)/\(catEntries.count) Auto)") {
          ForEach(catEntries, id: \.id) { cat in
            let isAuto = approveCats[cat.id] == "auto"
            Button {
              Task { await supervisor.setFleetAutoApproveCategories([cat.id: isAuto ? "default" : "auto"]) }
            } label: {
              if isAuto {
                Label(cat.label, systemImage: "checkmark")
              } else {
                Text(cat.label)
              }
            }
          }
          Divider()
          Button("Auto-Approve All Routine Actions (Keep Red Lines Gated)") {
            Task {
              await supervisor.setFleetAutoApproveCategories([
                "session_messaging": "auto",
                "session_launch": "auto",
                "active_work": "auto",
                "card_triage": "auto"
              ])
            }
          }
          Button("Reset Categories to Default") {
            Task {
              await supervisor.setFleetAutoApproveCategories([
                "session_messaging": "default",
                "session_launch": "default",
                "active_work": "default",
                "card_triage": "default"
              ])
            }
          }
        }
        let slices = fleet.status?.autoSlices ?? [:]
        let sliceEntries: [(id: String, label: String)] = [
          ("in_scope_test_fix", "In-Scope Test & Lint Fixes"),
          ("pr_review_followup", "PR Review Follow-Ups"),
          ("lockfile_rebase", "Branch Rebases & Lockfile Sync")
        ]
        let activeSlices = sliceEntries.filter { slices[$0.id] == "auto" }.count
        Menu("Routine Auto-Fixes (\(activeSlices)/\(sliceEntries.count) Auto)") {
          ForEach(sliceEntries, id: \.id) { slice in
            let isAuto = slices[slice.id] == "auto"
            Button {
              Task { await supervisor.setFleetAutoSlices([slice.id: isAuto ? "ask" : "auto"]) }
            } label: {
              if isAuto {
                Label(slice.label, systemImage: "checkmark")
              } else {
                Text(slice.label)
              }
            }
          }
          Divider()
          Button("Enable All Routine Auto-Fixes (Recommended)") {
            Task {
              await supervisor.setFleetAutoSlices([
                "in_scope_test_fix": "auto",
                "pr_review_followup": "auto",
                "lockfile_rebase": "auto"
              ])
            }
          }
          Button("Ask for All Routine Fixes") {
            Task {
              await supervisor.setFleetAutoSlices([
                "in_scope_test_fix": "ask",
                "pr_review_followup": "ask",
                "lockfile_rebase": "ask"
              ])
            }
          }
        }
        let currentCadence = fleet.status?.cadence ?? "balanced"
        Menu("Check-In Cadence (\(currentCadence.replacingOccurrences(of: "_", with: " ").capitalized))") {
          ForEach([
            ("quiet_until_ready", "Quiet Until Ready (Recommended)"),
            ("balanced", "Balanced"),
            ("detailed", "Detailed"),
            ("off", "Off")
          ], id: \.0) { id, label in
            Button {
              Task { await supervisor.setFleetPreferences(["cadence": id]) }
            } label: {
              if currentCadence == id {
                Label(label, systemImage: "checkmark")
              } else {
                Text(label)
              }
            }
          }
        }
        let currentNudges = fleet.status?.defaultPermittedNudges ?? "propose_only"
        Menu("New Goal Nudges (\(currentNudges == "resume_owner" ? "Auto-Resume" : currentNudges == "none" ? "Off" : "Propose"))") {
          ForEach([
            ("resume_owner", "Auto-Resume New Goals (Recommended)"),
            ("propose_only", "Propose Only for New Goals"),
            ("none", "Off for New Goals")
          ], id: \.0) { id, label in
            Button {
              Task { await supervisor.setFleetPreferences(["defaultPermittedNudges": id]) }
            } label: {
              if currentNudges == id {
                Label(label, systemImage: "checkmark")
              } else {
                Text(label)
              }
            }
          }
        }
        Menu("Default Location for New Agents (\(defaultAgentLocationName))") {
          ForEach([
            ("openagi", "OpenAGI (Native)"),
            ("paseo", "Paseo")
          ], id: \.0) { id, label in
            Button {
              Task { _ = await fleet.updatePreferences(defaultAgentLocation: id) }
            } label: {
              if defaultAgentLocation == id {
                Label(label, systemImage: "checkmark")
              } else {
                Text(label)
              }
            }
          }
        }
      }
      Menu {
        if let b = supervisor.budgetStatus {
          Text(String(format: "Today: $%.2f / $%.2f", b.spentUsd, b.effectiveLimit))
          Divider()
        }
        Button("Add $10 for Today") {
          Task { _ = await supervisor.updateBudget(addUsdToday: 10) }
        }
        Button("Add $25 for Today") {
          Task { _ = await supervisor.updateBudget(addUsdToday: 25) }
        }
        if let bonus = supervisor.budgetStatus?.bonusUsdToday, bonus > 0 {
          Button("Reset Today's Extra") {
            Task { _ = await supervisor.updateBudget(resetTodayBonus: true) }
          }
        }
        Divider()
        ForEach([10.0, 25.0, 50.0, 100.0], id: \.self) { limit in
          Button {
            Task { _ = await supervisor.updateBudget(dailyUsdLimit: limit) }
          } label: {
            if let b = supervisor.budgetStatus, abs(b.dailyUsdLimit - limit) < 0.01 {
              Label(String(format: "Daily Limit: $%.0f/day", limit), systemImage: "checkmark")
            } else {
              Text(String(format: "Daily Limit: $%.0f/day", limit))
            }
          }
        }
      } label: {
        Label("Daily Budget", systemImage: "dollarsign.circle")
      }
      Button("Refresh Everything") {
        Task {
          await supervisor.refreshAll()
          await fleet.refresh()
          await fleet.loadHierarchy()
          await fleet.fetchPortfolio()
          await fleet.fetchOwnerRequests()
          await approvals.refresh()
          await infraStore.refreshLoadBalancer(force: true)
          for key in expandedThreadKeys {
            await fleet.loadDetail(key)
          }
        }
      }
      Button("Quick Ask  ⌥Space") { OverlayController.shared.toggle() }
      Divider()
      Button("Run Onboarding & Import…") { showOnboardingSheet = true }
      Button("Connect Phone…") { PhonePairingWindowController.shared.show(state: app) }
      Button("Permissions & Privacy…") { PrivacyWindowController.shared.show() }
      Button("Settings…") { SettingsWindowController.shared.show(tab: .general) }
      Button("Server Admin (Web) ↗") { SettingsWindowController.shared.show(tab: .advanced) }
    } label: {
      Image(systemName: "ellipsis")
        .font(.system(size: 13.5, weight: .regular))
        .foregroundStyle(appearance.muted)
        .frame(width: 26, height: 26)
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
    .menuStyle(.borderlessButton)
    .menuIndicator(.hidden)
    .fixedSize()
    .accessibilityLabel("Supervisor options")
    .help("Model, reasoning, sending & Supervisor preferences")
  }

  // MARK: - Search Filtering Helpers

  private var trimmedQuery: String {
    searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func matchesQuery(_ parts: [String?]) -> Bool {
    guard !trimmedQuery.isEmpty else { return true }
    let joined = parts.compactMap { $0 }.joined(separator: " ")
    return joined.localizedCaseInsensitiveContains(trimmedQuery)
  }

  // MARK: - Stages

  @ViewBuilder
  private var generalStage: some View {
    if waitingTotal > 0 {
      HStack(spacing: WorkspaceTheme.Spacing.x3) {
        Image(systemName: "bell.badge.fill")
          .foregroundStyle(WorkspaceTheme.caution)
        VStack(alignment: .leading, spacing: 2) {
          Text("\(waitingTotal) item\(waitingTotal == 1 ? "" : "s") need your input")
            .font(WorkspaceTheme.Typography.secondary.weight(.semibold))
            .foregroundStyle(WorkspaceTheme.ink)
          Text("\(decisionItems.count) decisions · \(approvals.items.count) tool approvals · \(supervisor.tasks.count) tasks")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }
        Spacer()
        WorkspaceActionButton(prominent: true, small: true) {
          nav.selectedChannel = .needsYou
        } label: {
          Text("Review")
        }
      }
      .padding(WorkspaceTheme.Spacing.x3)
      .workspaceCardSurface(cornerRadius: WorkspaceTheme.cardRadius)
    }

    let visibleMessages = trimmedQuery.isEmpty
      ? supervisor.cachedFeedMessages
      : supervisor.messages.filter { matchesQuery([$0.text, $0.sourceName]) }

    if supervisor.messages.isEmpty {
      generalEmptyHero
    } else if visibleMessages.isEmpty {
      Text("No messages matching \"\(trimmedQuery)\".")
        .font(WorkspaceTheme.Typography.secondary)
        .foregroundStyle(WorkspaceTheme.muted)
        .frame(maxWidth: .infinity, alignment: .center)
        .padding(.vertical, WorkspaceTheme.Spacing.x8)
    } else {
      if supervisor.hasMoreMessages {
        HStack {
          Spacer(minLength: 0)
          Button {
            Task { await supervisor.loadEarlierMessages() }
          } label: {
            HStack(spacing: 6) {
              if supervisor.loadingEarlierMessages {
                ProgressView().controlSize(.mini)
                Text("Loading earlier messages…")
              } else {
                Image(systemName: "clock.arrow.circlepath")
                  .font(.system(size: 11, weight: .medium))
                Text("Load earlier messages")
              }
            }
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(appearance.inkSecondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(appearance.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
          }
          .buttonStyle(.plain)
          .disabled(supervisor.loadingEarlierMessages)
          Spacer(minLength: 0)
        }
      }
      supervisorMessagesView(visibleMessages)
    }
  }

  private var generalEmptyHero: some View {
    VStack(spacing: WorkspaceTheme.Spacing.x6) {
      VStack(spacing: WorkspaceTheme.Spacing.x2) {
        Image(systemName: "binoculars")
          .font(.title)
          .foregroundStyle(WorkspaceTheme.live)
          .frame(width: 56, height: 56)
          .background(WorkspaceTheme.live.opacity(0.12), in: Circle())

        Text("Your coding agents, one thread")
          .font(.title2.bold())
          .foregroundStyle(WorkspaceTheme.ink)
          .multilineTextAlignment(.center)

        Text("Ask about any session, drop screenshots to debug, or manage your synced tasks across Mac, Paseo, iPhone, and Even G2.")
          .font(WorkspaceTheme.Typography.secondary)
          .foregroundStyle(WorkspaceTheme.muted)
          .multilineTextAlignment(.center)
          .frame(maxWidth: 460)
      }
      .frame(maxWidth: .infinity)

      VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
        HStack {
          Text("Zero-to-One Onboarding Playbooks")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(WorkspaceTheme.muted)
          Spacer()
          Text("1-click setup")
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(WorkspaceTheme.live)
        }

        LazyVGrid(
          columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)],
          spacing: 10
        ) {
          ForEach(ZeroToOneOnboardingStarter.all) { starter in
            Button {
              launchZeroToOneStarter(starter)
            } label: {
              VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                  Image(systemName: starter.icon)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(WorkspaceTheme.live)
                    .frame(width: 26, height: 26)
                    .background(WorkspaceTheme.live.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                  Spacer(minLength: 4)
                  Image(systemName: "arrow.up.right")
                    .font(.caption)
                    .foregroundStyle(WorkspaceTheme.muted)
                }
                Text(starter.title)
                  .font(WorkspaceTheme.Typography.body.weight(.semibold))
                  .foregroundStyle(WorkspaceTheme.ink)
                  .lineLimit(1)
                Text(starter.subtitle)
                  .font(WorkspaceTheme.Typography.secondary)
                  .foregroundStyle(WorkspaceTheme.muted)
                  .lineLimit(3)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .padding(WorkspaceTheme.Spacing.x4)
              .frame(maxWidth: .infinity, minHeight: 108, alignment: .topLeading)
              .workspaceCardSurface(cornerRadius: WorkspaceTheme.cardRadius)
            }
            .buttonStyle(.plain)
          }
        }
      }
      .frame(maxWidth: 580)
      .frame(maxWidth: .infinity)

      VStack(spacing: WorkspaceTheme.Spacing.x2) {
        ForEach(supervisorStarters) { starter in
          Button {
            composerText = starter.prompt
            composerFocused = true
          } label: {
            HStack(spacing: WorkspaceTheme.Spacing.x3) {
              Image(systemName: starter.symbol)
                .font(.body)
                .foregroundStyle(WorkspaceTheme.live)
                .frame(width: 28)
              VStack(alignment: .leading, spacing: 2) {
                Text(starter.title)
                  .font(WorkspaceTheme.Typography.body.weight(.semibold))
                  .foregroundStyle(WorkspaceTheme.ink)
                Text(starter.detail)
                  .font(WorkspaceTheme.Typography.secondary)
                  .foregroundStyle(WorkspaceTheme.muted)
              }
              Spacer(minLength: 0)
              Image(systemName: "arrow.up.left")
                .font(.caption)
                .foregroundStyle(WorkspaceTheme.muted)
            }
            .padding(WorkspaceTheme.Spacing.x4)
            .frame(maxWidth: 580, alignment: .leading)
            .workspaceCardSurface(cornerRadius: WorkspaceTheme.cardRadius)
          }
          .buttonStyle(.plain)
        }
      }
      .frame(maxWidth: .infinity)
    }
    .padding(.vertical, WorkspaceTheme.Spacing.x8)
  }

  private var needsYouMasterDetailStage: some View {
    let health = MacQuietHealthEvaluator.presentation(status: fleet.status)
    let list = orderedInspectorSelections
    let activeQuestionSelection: WorkspaceInspectorSelection? = {
      if case .question = inboxSelection { return inboxSelection }
      return list.first
    }()
    return HStack(spacing: 0) {
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x3) {
            if let stopped = health.inboxHeaderWarning {
              HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                  .foregroundStyle(WorkspaceTheme.alert)
                Text(stopped)
                  .font(.system(size: 11.5, weight: .medium))
                  .foregroundStyle(WorkspaceTheme.alert)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .padding(8)
              .frame(maxWidth: .infinity, alignment: .leading)
              .background(WorkspaceTheme.alert.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .accessibilityIdentifier("inbox-stopped-scanning-warning")
            }
            needsYouStage
          }
          .padding(WorkspaceTheme.Spacing.x4)
        }
        .onChange(of: inboxSelection) { _, selection in
          if case let .question(id)? = selection {
            withAnimation(.easeOut(duration: 0.15)) {
              proxy.scrollTo("needs-you-\(id)")
            }
          }
        }
      }
      .frame(width: 360)
      .frame(maxHeight: .infinity)

      Rectangle()
        .fill(appearance.edge)
        .frame(width: 0.5)

      VStack(spacing: 0) {
        if let selection = activeQuestionSelection {
          let idx = list.firstIndex(of: selection)
          SupervisorThreadInspectorView(
            selection: selection,
            fleet: fleet,
            supervisor: supervisor,
            activeLabelFilters: $activeLabelFilters,
            canStepBackward: (idx ?? 0) > 0,
            canStepForward: idx.map { $0 + 1 < list.count } ?? (!list.isEmpty),
            onStep: { delta in stepInspector(delta) },
            onClose: { inboxSelection = nil },
            onOpenQuestionInChat: { q in
              SupervisorOnCall.shared.selectTarget(q)
              composerMode = .chat
              composerText = "About \"\(q.title)\": "
              nav.selectedChannel = .general
              Task { @MainActor in composerFocused = true }
            },
            onClaimTask: { _ in },
            onPromoteSessionToTask: { _ in },
            onOpenFullChat: { tk in
              nav.selectedChannel = .agentChat(tk)
            }
          )
          .id(selection)
          if case let .question(qid) = selection,
             let q = fleet.question(qid),
             fleet.cardBriefs[qid]?.hasQuestionItems != true,
             let optIdx = highlightedInboxOptionIndex,
             q.options.indices.contains(optIdx) {
            Rectangle().fill(appearance.edge).frame(height: 0.5)
            HStack(spacing: 8) {
              Text("Option \(optIdx + 1): \(q.options[optIdx])")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(appearance.ink)
                .lineLimit(1)
              Spacer(minLength: 8)
              Text("Press ⌘Return to confirm · Esc to clear")
                .font(.system(size: 11))
                .foregroundStyle(appearance.muted)
              Button("Confirm") {
                let chosen = q.options[optIdx]
                highlightedInboxOptionIndex = nil
                Task { await fleet.answerQuestion(q, option: chosen) }
              }
              .buttonStyle(.borderedProminent)
              .controlSize(.small)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(appearance.surface)
            .accessibilityIdentifier("inbox-highlighted-option-bar")
          }
        } else {
          VStack(spacing: WorkspaceTheme.Spacing.x2) {
            Image(systemName: "checkmark.circle")
              .font(.system(size: 28, weight: .light))
              .foregroundStyle(WorkspaceTheme.muted)
            Text(waitingTotal == 0 ? "Inbox clear" : "Select an item")
              .font(WorkspaceTheme.Typography.section)
              .foregroundStyle(WorkspaceTheme.ink)
            Text("Use ↑ ↓ to move, Return to open, ⌘Return to confirm.")
              .font(WorkspaceTheme.Typography.secondary)
              .foregroundStyle(WorkspaceTheme.muted)
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .onAppear {
      if inboxSelection == nil, let first = list.first {
        inboxSelection = first
      }
    }
    .onChange(of: inboxSelection) { _, _ in
      highlightedInboxOptionIndex = nil
    }
    .onChange(of: list) { _, updated in
      guard activeChannel == .needsYou else { return }
      if let sel = inboxSelection {
        if !updated.contains(sel) {
          inboxSelection = updated.first
        }
      } else if let first = updated.first {
        inboxSelection = first
      }
    }
    .onKeyPress(characters: CharacterSet(charactersIn: "123456789"), phases: .down) { press in
      guard activeChannel == .needsYou,
            needsYouListFocused,
            press.modifiers.isEmpty,
            case let .question(qid)? = activeQuestionSelection,
            let q = fleet.question(qid),
            fleet.cardBriefs[qid]?.hasQuestionItems != true,
            let digit = Int(press.characters),
            digit >= 1, digit <= q.options.count else {
        return .ignored
      }
      highlightedInboxOptionIndex = digit - 1
      return .handled
    }
    .onExitCommand {
      guard activeChannel == .needsYou else { return }
      if highlightedInboxOptionIndex != nil {
        highlightedInboxOptionIndex = nil
      }
    }
    .onKeyPress(.return, phases: .down) { press in
      guard activeChannel == .needsYou else { return .ignored }
      if press.modifiers.contains(.command),
         let optIdx = highlightedInboxOptionIndex,
         case let .question(qid)? = activeQuestionSelection,
         let q = fleet.question(qid),
         fleet.cardBriefs[qid]?.hasQuestionItems != true,
         q.options.indices.contains(optIdx) {
        let chosen = q.options[optIdx]
        highlightedInboxOptionIndex = nil
        Task { await fleet.answerQuestion(q, option: chosen) }
        return .handled
      }
      return .ignored
    }
  }

  @ViewBuilder
  private var needsYouStage: some View {
    let filteredApprovals = approvals.items.filter { matchesQuery([$0.summary, $0.toolName]) }
    if !filteredApprovals.isEmpty {
      HStack {
        Text("Pending Tool Approvals (\(filteredApprovals.count))")
          .font(WorkspaceTheme.Typography.section)
          .foregroundStyle(WorkspaceTheme.ink)
        Spacer()
        WorkspaceActionButton(small: true) {
          Task { await approvals.dismissAll() }
        } label: {
          if approvals.isDismissingAll {
            HStack(spacing: 5) {
              ProgressView().controlSize(.mini)
              Text("Dismissing…")
            }
          } else {
            Text("Dismiss all")
          }
        }
        .disabled(approvals.isDismissingAll || filteredApprovals.isEmpty)
      }

      WorkspaceRowGroup {
        ForEach(Array(filteredApprovals.enumerated()), id: \.element.id) { idx, item in
          if idx > 0 { WorkspaceHairline() }
          let isRowBusy = approvals.inFlight.contains(item.id) || approvals.isDismissingAll
          HStack(alignment: .center, spacing: WorkspaceTheme.Spacing.x3) {
            VStack(alignment: .leading, spacing: 2) {
              Text(item.summary)
                .font(WorkspaceTheme.Typography.body.weight(.medium))
                .foregroundStyle(WorkspaceTheme.ink)
              Text(item.toolName)
                .font(WorkspaceTheme.Typography.dataMono)
                .foregroundStyle(WorkspaceTheme.muted)
            }
            Spacer()
            if isRowBusy {
              ProgressView()
                .controlSize(.mini)
            }
            WorkspaceActionButton(small: true) {
              Task { await approvals.deny(item.id) }
            } label: {
              Text("Deny")
            }
            .disabled(isRowBusy)
            WorkspaceActionButton(prominent: true, small: true) {
              Task { await approvals.approve(item.id) }
            } label: {
              Text("Approve")
            }
            .disabled(isRowBusy)
          }
          .padding(WorkspaceTheme.Spacing.x3)
        }
      }
    }

    let layout = cachedNeedsYouLayout
    let waitingProjectsWithoutQuestions = cachedWaitingProjectsWithoutQuestions

    if !cachedAvailableBoardLabels.isEmpty {
      WorkspaceLabelChipsRow(labels: cachedAvailableBoardLabels, activeFilters: $activeLabelFilters)
    }

    if !waitingProjectsWithoutQuestions.isEmpty {
      VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
        HStack {
          Text("Projects Waiting on You (\(waitingProjectsWithoutQuestions.count))")
            .font(WorkspaceTheme.Typography.section)
            .foregroundStyle(WorkspaceTheme.ink)
          Spacer()
        }
        WorkspaceRowGroup {
          ForEach(Array(waitingProjectsWithoutQuestions.enumerated()), id: \.element.id) { idx, proj in
            if idx > 0 { WorkspaceHairline() }
            let primaryBlocker = proj.blockedItems.first(where: { !$0.isAutoRecovering }) ?? proj.blockedItems.first
            let humanReason: String = {
              let cleanedReason = proj.stageReason.trimmingCharacters(in: .whitespacesAndNewlines)
              let isGeneric = ProjectsBoardBuilder.isGenericBlockerReason(cleanedReason)
                || ProjectsBoardBuilder.isGenericBlockerReason(cleanedReason.replacingOccurrences(of: "Blocked: ", with: ""))
              if !isGeneric && !cleanedReason.isEmpty {
                return cleanedReason
              }
              if let blockerTitle = primaryBlocker?.title.trimmingCharacters(in: .whitespacesAndNewlines), !blockerTitle.isEmpty {
                return "Blocked: \(blockerTitle)"
              }
              return proj.headline ?? cleanedReason
            }()
            let targetThreadKey = primaryBlocker?.threadKey
            HStack(alignment: .center, spacing: WorkspaceTheme.Spacing.x3) {
              Button {
                if let tk = targetThreadKey, !tk.isEmpty {
                  nav.selectedChannel = .agentChat(tk)
                } else {
                  nav.selectedChannel = .project(proj.name)
                }
              } label: {
                HStack(alignment: .center, spacing: WorkspaceTheme.Spacing.x3) {
                  Circle()
                    .fill(WorkspaceTheme.caution)
                    .frame(width: 7, height: 7)
                  VStack(alignment: .leading, spacing: 2) {
                    Text("#\(proj.name)")
                      .font(WorkspaceTheme.Typography.body.weight(.semibold))
                      .foregroundStyle(WorkspaceTheme.ink)
                    Text(humanReason)
                      .font(WorkspaceTheme.Typography.secondary)
                      .foregroundStyle(WorkspaceTheme.muted)
                      .lineLimit(2)
                      .multilineTextAlignment(.leading)
                  }
                  Spacer(minLength: 8)
                }
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              WorkspaceActionButton(small: true) {
                nav.selectedChannel = .project(proj.name)
              } label: {
                Text("Open Project")
              }
              WorkspaceActionButton(prominent: true, small: true) {
                composerText = "Check on #\(proj.name) (\(humanReason)): "
                nav.selectedChannel = .general
                Task { @MainActor in
                  composerFocused = true
                }
              } label: {
                Text("Message Supervisor")
              }
            }
            .padding(WorkspaceTheme.Spacing.x3)
          }
        }
      }
    }

    if layout.groups.isEmpty && filteredApprovals.isEmpty && waitingProjectsWithoutQuestions.isEmpty {
      VStack(spacing: WorkspaceTheme.Spacing.x2) {
        Text(trimmedQuery.isEmpty ? "Queue clear" : "Nothing matching \"\(trimmedQuery)\"")
          .font(WorkspaceTheme.Typography.body.weight(.medium))
          .foregroundStyle(WorkspaceTheme.ink)
        Text("Decisions and approvals from your coding agents appear here.")
          .font(WorkspaceTheme.Typography.secondary)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, WorkspaceTheme.Spacing.x8)
    }

    if !layout.groups.isEmpty || !layout.updates.isEmpty {
      LazyVStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x3) {
        ForEach(layout.groups) { group in
          LazyVStack(alignment: .leading, spacing: 2) {
            NeedsYouGroupHeader(
              title: group.project.lowercased() == "general" ? "#general" : "#\(group.project)",
              count: group.questions.count,
              onOpen: group.project.lowercased() == "general" ? nil : { nav.selectedChannel = .project(group.project) }
            )
            ForEach(group.questions) { q in
              needsYouRow(
                q,
                reason: layout.reasons[q.id],
                meta: layout.metaByID[q.id],
                groupedPill: layout.groupedPillByID[q.id]
              )
            }
          }
        }

        if !layout.updates.isEmpty {
          DisclosureGroup(isExpanded: $showNeedsYouUpdates) {
            LazyVStack(alignment: .leading, spacing: 2) {
              ForEach(layout.updates) { q in
                needsYouRow(
                  q,
                  reason: nil,
                  meta: layout.metaByID[q.id],
                  groupedPill: layout.groupedPillByID[q.id],
                  isUpdate: true
                )
              }
            }
            .padding(.top, 2)
          } label: {
            HStack(spacing: 6) {
              Text("Updates · no decision needed")
                .font(.caption.weight(.semibold))
                .foregroundStyle(WorkspaceTheme.muted)
              Text("\(layout.updates.count)")
                .font(.caption.monospacedDigit())
                .foregroundStyle(WorkspaceTheme.muted.opacity(0.8))
            }
          }
          .padding(.horizontal, WorkspaceTheme.Spacing.x3)
          .padding(.top, WorkspaceTheme.Spacing.x2)
        }
      }
      .focusable()
      .focused($needsYouListFocused)
      .focusEffectDisabled()
      .onMoveCommand { direction in
        guard activeChannel == .needsYou else { return }
        switch direction {
        case .up: moveSelection(-1)
        case .down: moveSelection(1)
        default: break
        }
      }
      .onKeyPress(.return) {
        guard activeChannel == .needsYou else { return .ignored }
        if inboxSelection == nil { moveSelection(1) }
        guard inboxSelection != nil else { return .ignored }
        isInspectorOpen = true
        return .handled
      }
      .onExitCommand {
        guard activeChannel == .needsYou else { return }
        isInspectorOpen = false
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel("Needs You")
    }
  }

  /// One compact Needs You row; clicking selects it and opens the inspector.
  private func needsYouRow(
    _ q: FleetQuestion,
    reason: String?,
    meta: String? = nil,
    groupedPill: String? = nil,
    isUpdate: Bool = false
  ) -> some View {
    let resolvedMeta = meta ?? q.needsYouMeta()
    let resolvedGroupedPill = groupedPill ?? fleet.cardBriefs[q.id].flatMap { c in
      InboxGroupedThreadsLabel.format(
        count: c.groupedCount,
        titles: c.groupedThreads.compactMap(\.title)
      )
    }
    return VStack(alignment: .leading, spacing: 2) {
      NeedsYouRow(
        title: (q.decisionHeadline ?? q.title).trimmingCharacters(in: .whitespacesAndNewlines),
        reason: reason,
        badge: isUpdate ? nil : q.needsYouBadge(card: fleet.cardBriefs[q.id]),
        meta: resolvedMeta,
        isSelected: isSelectedQuestion(q.id),
        isUpdate: isUpdate
      ) {
        needsYouListFocused = true
        openInspector(.question(q.id))
      }
      .equatable()
      if let resolvedGroupedPill {
        Label(resolvedGroupedPill, systemImage: "arrow.triangle.branch")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(WorkspaceTheme.live)
          .padding(.horizontal, 10)
          .padding(.bottom, 2)
          .lineLimit(1)
      }
    }
    .id("needs-you-\(q.id)")
  }

  private var taskOpenQuestionKeys: Set<String> {
    Set(fleet.questions.compactMap(\.threadKey))
  }

  private func boardState(for task: MacTaskItem, openQuestionKeys: Set<String>) -> SupervisorBoardTaskState {
    let linkedKey = task.sourceMeta?.threadKey
    let hasOpenQ = linkedKey.map { openQuestionKeys.contains($0) } ?? false
    return SupervisorBoardTaskClassifier.classify(
      status: task.status,
      queue: task.queue,
      hasUnmetDeps: !(task.dependsOn ?? []).isEmpty && task.status.lowercased() == "blocked",
      hasOpenQuestion: hasOpenQ,
      leaseExpiresAtISO: task.sourceMeta?.agentLease?.expiresAt
    )
  }

  private func boardState(for task: MacTaskItem) -> SupervisorBoardTaskState {
    boardState(for: task, openQuestionKeys: taskOpenQuestionKeys)
  }

  private var filteredBoardTasks: [MacTaskItem] {
    let openKeys = taskOpenQuestionKeys
    return supervisor.allTasks.filter { task in
      guard matchesQuery([task.title, task.notes, task.description, task.sourceMeta?.project, task.sourceMeta?.actor]) else {
        return false
      }
      if selectedTaskStateFilter != .all && boardState(for: task, openQuestionKeys: openKeys) != selectedTaskStateFilter {
        return false
      }
      return SupervisorBoardLabel.matches(tags: task.tags ?? [], activeFilters: activeLabelFilters)
    }
  }

  private var filteredActivityEvents: [FleetActivityEvent] {
    fleet.activityEvents.filter { ev in
      guard matchesQuery([ev.title, ev.detail, ev.actor, ev.project, ev.subchannel, ev.prRef]) else { return false }
      return SupervisorBoardLabel.matches(tags: ev.labels, activeFilters: activeLabelFilters)
    }
  }

  @ViewBuilder
  private var tasksStage: some View {
    HStack(spacing: WorkspaceTheme.Spacing.x2) {
      Image(systemName: "plus.circle.fill")
        .foregroundStyle(WorkspaceTheme.live)
        .font(.title3)
      TextField("Add a synced task…", text: $newTaskTitle)
        .textFieldStyle(.plain)
        .font(WorkspaceTheme.Typography.body)
        .onSubmit {
          let t = newTaskTitle
          newTaskTitle = ""
          Task { await supervisor.createBoardTask(title: t, startSession: false) }
        }
      WorkspaceActionButton(small: true) {
        let t = newTaskTitle
        newTaskTitle = ""
        Task { await supervisor.createBoardTask(title: t, startSession: true) }
      } label: {
        Label("Claim in Paseo", systemImage: "bolt.fill")
      }
      .disabled(newTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      .help("Create this task and start a Paseo coding session immediately")

      WorkspaceActionButton(prominent: true, small: true) {
        let t = newTaskTitle
        newTaskTitle = ""
        Task { await supervisor.createTask(title: t) }
      } label: {
        Text("Add")
      }
      .disabled(newTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    .padding(.horizontal, WorkspaceTheme.Spacing.x4)
    .padding(.vertical, 10)
    .workspaceGlassCapsule(cornerRadius: 16, focused: false)

    let openQuestionKeys = taskOpenQuestionKeys
    let (taskStatesById, taskStateCounts): ([String: SupervisorBoardTaskState], [SupervisorBoardTaskState: Int]) = {
      var byId: [String: SupervisorBoardTaskState] = [:]
      byId.reserveCapacity(supervisor.allTasks.count)
      var counts: [SupervisorBoardTaskState: Int] = [.all: supervisor.allTasks.count]
      for task in supervisor.allTasks {
        let st = boardState(for: task, openQuestionKeys: openQuestionKeys)
        byId[task.id] = st
        counts[st, default: 0] += 1
      }
      return (byId, counts)
    }()

    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(SupervisorBoardTaskState.allCases) { state in
          let count = taskStateCounts[state] ?? 0
          let active = selectedTaskStateFilter == state
          Button {
            selectedTaskStateFilter = state
          } label: {
            HStack(spacing: 5) {
              Image(systemName: state.systemImage)
                .font(.caption2.weight(.semibold))
              Text(state.label)
                .font(.caption.weight(.semibold))
              Text("\(count)")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(active ? appearance.accentForeground.opacity(0.85) : WorkspaceTheme.muted)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(active ? appearance.accent : appearance.surface, in: Capsule())
            .foregroundStyle(active ? appearance.accentForeground : appearance.ink)
            .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: active ? 0 : 0.5))
          }
          .buttonStyle(.plain)
        }
      }
    }

    let taskLabels = SupervisorBoardLabel.extract(from: supervisor.allTasks.flatMap { $0.tags ?? [] })
    WorkspaceLabelChipsRow(labels: taskLabels, activeFilters: $activeLabelFilters)

    let toDecideTasks = MacTaskTriageSplit.toDecideTasks(from: supervisor.allTasks)
    if !toDecideTasks.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        Text("To decide (\(toDecideTasks.count))")
          .font(WorkspaceTheme.Typography.caption.weight(.semibold))
          .foregroundStyle(appearance.muted)
        ForEach(toDecideTasks) { task in
          HStack(spacing: 8) {
            Image(systemName: "questionmark.circle")
              .font(.system(size: 12))
              .foregroundStyle(appearance.caution)
            Text(task.title)
              .font(WorkspaceTheme.Typography.body)
              .foregroundStyle(appearance.ink)
              .lineLimit(1)
            Spacer(minLength: 4)
            if let reason = task.triageReason, !reason.isEmpty {
              Text(reason)
                .font(WorkspaceTheme.Typography.caption)
                .foregroundStyle(appearance.muted)
                .lineLimit(1)
            }
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
      }
      .padding(.bottom, 6)
    }

    if let cleanup = staleCleanupPreview, cleanup.count > 0, !dismissedAgentCleanupBanner {
      HStack(spacing: 10) {
        Image(systemName: "archivebox")
          .font(.system(size: 12))
          .foregroundStyle(appearance.muted)
        Text("Clear \(cleanup.count) old agent tasks (older than \(cleanup.maxAgeDays) days)")
          .font(WorkspaceTheme.Typography.caption.weight(.medium))
          .foregroundStyle(appearance.ink)
        Spacer(minLength: 8)
        Button("Review") { showStaleCleanupSheet = true }
          .buttonStyle(.borderedProminent)
          .controlSize(.small)
        Button("Hide") { dismissedAgentCleanupBanner = true }
          .buttonStyle(.borderless)
          .controlSize(.small)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
      .padding(.bottom, 6)
    }

    Color.clear.frame(height: 0)
      .task {
        if !dismissedAgentCleanupBanner && staleCleanupPreview == nil {
          staleCleanupPreview = await supervisor.fetchStaleAgentTasksCleanup(maxAgeDays: 7)
        }
      }
      .sheet(isPresented: $showStaleCleanupSheet) {
        if let preview = staleCleanupPreview {
          MacAgentTaskCleanupSheet(
            preview: preview,
            onConfirm: { ids in
              guard let res = await supervisor.clearAgentTasks(ids: ids) else { return nil }
              showStaleCleanupSheet = false
              if res.clearedCount > 0 {
                dismissedAgentCleanupBanner = true
                staleCleanupPreview = nil
              }
              return res.clearedCount
            },
            onCancel: { showStaleCleanupSheet = false }
          )
        }
      }

    let visibleTasks = supervisor.allTasks.filter { task in
      guard matchesQuery([task.title, task.notes, task.description, task.sourceMeta?.project, task.sourceMeta?.actor]) else {
        return false
      }
      if selectedTaskStateFilter != .all && (taskStatesById[task.id] ?? .ready) != selectedTaskStateFilter {
        return false
      }
      return SupervisorBoardLabel.matches(tags: task.tags ?? [], activeFilters: activeLabelFilters)
    }
    if visibleTasks.isEmpty {
      VStack(spacing: WorkspaceTheme.Spacing.x2) {
        Text(trimmedQuery.isEmpty ? "No tasks in \(selectedTaskStateFilter.label)." : "No tasks matching \"\(trimmedQuery)\".")
          .font(WorkspaceTheme.Typography.body.weight(.medium))
          .foregroundStyle(WorkspaceTheme.ink)
        Text("New tasks added here or from your phone sync automatically across queues and Paseo sessions.")
          .font(WorkspaceTheme.Typography.secondary)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, WorkspaceTheme.Spacing.x8)
    } else {
      LazyVStack(spacing: 0) {
        ForEach(Array(visibleTasks.enumerated()), id: \.element.id) { idx, task in
          if idx > 0 { WorkspaceHairline() }
          let st = taskStatesById[task.id] ?? .ready
          let leaseText = SupervisorBoardTaskClassifier.leaseBadgeText(expiresAtISO: task.sourceMeta?.agentLease?.expiresAt)
          let isDone = st == .done
          let isSelected = inspectorSelection == .task(task.id) || (task.sourceMeta?.threadKey != nil && inspectorSelection == .session(task.sourceMeta!.threadKey!))
            HStack(alignment: .top, spacing: WorkspaceTheme.Spacing.x3) {
              Button {
                if !isDone {
                  Task { await supervisor.completeTask(task.id) }
                }
              } label: {
                Image(systemName: isDone ? "checkmark.circle.fill" : "circle")
                  .font(.system(size: 14, weight: .medium))
                  .foregroundStyle(isDone ? WorkspaceTheme.muted : WorkspaceTheme.live)
                  .frame(width: 20, height: 20)
              }
              .buttonStyle(.plain)
              .disabled(isDone)
              .help(isDone ? "Completed" : "Complete task")

              Button {
                openInspector(.task(task.id))
              } label: {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(task.title)
                      .font(WorkspaceTheme.Typography.body.weight(isDone ? .regular : .medium))
                      .strikethrough(isDone)
                      .foregroundStyle(isDone ? WorkspaceTheme.muted : WorkspaceTheme.ink)
                      .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(leaseText ?? st.label)
                      .font(.system(size: 10.5, weight: .semibold))
                      .padding(.horizontal, 6)
                      .padding(.vertical, 1)
                      .background(boardStateColor(st).opacity(0.14), in: Capsule())
                      .foregroundStyle(boardStateColor(st))
                  }

                  HStack(spacing: 6) {
                    if let proj = task.sourceMeta?.project, !proj.isEmpty {
                      Text("#\(proj)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(WorkspaceTheme.muted)
                    }
                    if let sub = task.sourceMeta?.subchannel, !sub.isEmpty {
                      Text("/\(sub.split(separator: "/").last ?? Substring(sub))")
                        .font(.caption2)
                        .foregroundStyle(WorkspaceTheme.muted)
                    }
                    if let actor = task.sourceMeta?.actor, !actor.isEmpty {
                      WorkspaceActorPill(actor: actor)
                    }
                    if let desc = task.description ?? task.notes, !desc.isEmpty {
                      Text("· \(desc)")
                        .font(WorkspaceTheme.Typography.caption)
                        .foregroundStyle(WorkspaceTheme.muted)
                        .lineLimit(1)
                    }
                  }

                  let tLabels = SupervisorBoardLabel.extract(from: task.tags ?? [])
                  WorkspaceLabelChipsRow(labels: tLabels, activeFilters: $activeLabelFilters)
                }
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)

              if task.sourceMeta?.threadKey == nil && !isDone {
                WorkspaceActionButton(small: true) {
                  claimingTaskIDs.insert(task.id)
                  Task {
                    defer { claimingTaskIDs.remove(task.id) }
                    if let tk = await supervisor.claimTaskInPaseo(task) {
                      openInspector(.session(tk))
                    }
                  }
                } label: {
                  if claimingTaskIDs.contains(task.id) {
                    ProgressView().controlSize(.mini)
                  } else {
                    Label("Claim", systemImage: "bolt.fill")
                  }
                }
                .disabled(claimingTaskIDs.contains(task.id))
              } else if let tk = task.sourceMeta?.threadKey {
                WorkspaceActionButton(small: true) {
                  openInspector(.session(tk))
                } label: {
                  Label("Thread", systemImage: "sidebar.trailing")
                }
              }
            }
            .padding(.horizontal, WorkspaceTheme.Spacing.x3)
            .padding(.vertical, 8)
            .background(isSelected ? WorkspaceTheme.live.opacity(0.08) : Color.clear)
        }
      }
      .workspaceCardSurface(cornerRadius: WorkspaceTheme.groupRadius)
    }
  }

  private func boardStateColor(_ st: SupervisorBoardTaskState) -> Color {
    switch st {
    case .blocked: return WorkspaceTheme.alert
    case .claimed: return WorkspaceTheme.live
    case .waiting: return WorkspaceTheme.caution
    case .ready: return .blue
    case .done, .all: return WorkspaceTheme.muted
    }
  }

  @ViewBuilder
  private var sessionsStage: some View {
    newSessionBar(defaultWorkspace: nil)
    if let nextLabel = SupervisorQuietCheckFormatter.badge(nextCheckISO: fleet.nextTickAt) {
      HStack(spacing: 8) {
        WorkspaceQuietCheckPill(label: nextLabel)
        Spacer()
      }
    }
    WorkspaceLabelChipsRow(labels: cachedAvailableBoardLabels, activeFilters: $activeLabelFilters)

    let threadByKey = Dictionary(fleet.threads.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
    let filtered = sessionBriefs.filter { s in
      guard matchesQuery([s.title, s.project, s.host, s.cwd]) else { return false }
      return SupervisorBoardLabel.matches(tags: threadByKey[s.id]?.labels ?? [], activeFilters: activeLabelFilters)
    }
    if filtered.isEmpty {
      VStack(spacing: WorkspaceTheme.Spacing.x2) {
        Text(trimmedQuery.isEmpty ? "No coding sessions loaded." : "No sessions matching \"\(trimmedQuery)\".")
          .font(WorkspaceTheme.Typography.body.weight(.medium))
          .foregroundStyle(WorkspaceTheme.ink)
        Text("Press Scan in the toolbar to discover active Paseo, Conductor, or Codex threads, or start a new one above.")
          .font(WorkspaceTheme.Typography.secondary)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, WorkspaceTheme.Spacing.x8)
    } else {
      let runningFirst = filtered.sorted { a, b in
        let ar = a.state == "running" ? 1 : 0
        let br = b.state == "running" ? 1 : 0
        if ar != br { return ar > br }
        return a.title.localizedCaseInsensitiveCompare(b.title) == .orderedAscending
      }
      ForEach(runningFirst) { session in
        sessionCardView(session, showProjectTag: true)
      }
    }
  }

  @ViewBuilder
  private var activityStage: some View {
    WorkspaceLabelChipsRow(labels: cachedAvailableBoardLabels, activeFilters: $activeLabelFilters)
    let events = filteredActivityEvents
    if events.isEmpty {
      VStack(spacing: WorkspaceTheme.Spacing.x2) {
        Text(trimmedQuery.isEmpty ? "No recent activity yet." : "No activity matching \"\(trimmedQuery)\".")
          .font(WorkspaceTheme.Typography.body.weight(.medium))
          .foregroundStyle(WorkspaceTheme.ink)
        Text("Quiet self-checks, task claims, unblocks, and owner replies stream here.")
          .font(WorkspaceTheme.Typography.secondary)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, WorkspaceTheme.Spacing.x8)
    } else {
      WorkspaceRowGroup {
        ForEach(Array(events.enumerated()), id: \.element.id) { idx, ev in
          if idx > 0 { WorkspaceHairline() }
          Button {
            if let tk = ev.threadKey, !tk.isEmpty {
              openInspector(.session(tk))
            } else {
              openInspector(.activity(ev.id))
            }
          } label: {
              HStack(alignment: .top, spacing: WorkspaceTheme.Spacing.x2) {
                Image(systemName: activityIcon(for: ev.kind))
                  .font(.system(size: 13))
                  .foregroundStyle(activityTint(for: ev.kind))
                  .frame(width: 20, height: 20)
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(ev.title)
                      .font(WorkspaceTheme.Typography.body.weight(.medium))
                      .foregroundStyle(WorkspaceTheme.ink)
                      .lineLimit(1)
                    Spacer(minLength: 4)
                    if let at = ev.at.flatMap(FleetWatching.parseDate) {
                      Text(FleetThreadSummary.ago(at, now: Date()))
                        .font(WorkspaceTheme.Typography.dataMono)
                        .foregroundStyle(WorkspaceTheme.muted)
                    }
                  }
                  HStack(spacing: 6) {
                    if let actor = ev.actor, !actor.isEmpty {
                      WorkspaceActorPill(actor: actor)
                    }
                    if let proj = ev.project, !proj.isEmpty {
                      Text("#\(proj)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(WorkspaceTheme.muted)
                    }
                    if let sub = ev.subchannel, !sub.isEmpty {
                      Text("/\(sub.split(separator: "/").last ?? Substring(sub))")
                        .font(.caption2)
                        .foregroundStyle(WorkspaceTheme.muted)
                    }
                    if let pr = ev.prRef, !pr.isEmpty {
                      Text(pr)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.blue)
                    }
                    if let detail = ev.detail, !detail.isEmpty {
                      Text("· \(detail)")
                        .font(WorkspaceTheme.Typography.caption)
                        .foregroundStyle(WorkspaceTheme.muted)
                        .lineLimit(1)
                    }
                  }
                }
              }
              .padding(.horizontal, WorkspaceTheme.Spacing.x3)
              .padding(.vertical, 7)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
        }
      }
    }
  }

  private func activityIcon(for kind: String) -> String {
    switch kind {
    case "held_question": return "questionmark.circle.fill"
    case "task_unblocked": return "lock.open.fill"
    case "task_claimed", "task-claim": return "bolt.fill"
    case "task_completed": return "checkmark.seal.fill"
    case "session-start": return "play.circle.fill"
    default: return "clock.arrow.circlepath"
    }
  }

  private func activityTint(for kind: String) -> Color {
    switch kind {
    case "held_question": return WorkspaceTheme.caution
    case "task_unblocked", "task_claimed", "task-claim", "task_completed": return WorkspaceTheme.live
    default: return WorkspaceTheme.muted
    }
  }

  @ViewBuilder
  private func newSessionBar(defaultWorkspace: String?) -> some View {
    VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
      HStack {
        Text(defaultWorkspace.map { "New Session in #\($0)" } ?? "New Agent Session")
          .font(WorkspaceTheme.Typography.section)
          .foregroundStyle(WorkspaceTheme.ink)
        Spacer()
        WorkspaceActionButton(prominent: !showNewSessionCreator, small: true) {
          withAnimation(.easeOut(duration: 0.16)) {
            showNewSessionCreator.toggle()
          }
          if showNewSessionCreator {
            if let defaultWorkspace, newSessionWorkspace.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              newSessionWorkspace = defaultWorkspace
            }
            newSessionLocation = defaultAgentLocation
            newSessionNote = nil
            Task { await fleet.loadWorkspaces() }
          }
        } label: {
          Label(showNewSessionCreator ? "Close" : "+ New Session", systemImage: showNewSessionCreator ? "xmark" : "plus.circle.fill")
        }
      }

      if let note = newSessionNote {
        FleetNoteRow(note: note) { newSessionNote = nil }
      }

      if showNewSessionCreator {
        VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x3) {
          HStack(spacing: WorkspaceTheme.Spacing.x2) {
            TextField("Workspace (blank = auto-pick active)", text: $newSessionWorkspace)
              .textFieldStyle(.roundedBorder)
              .font(WorkspaceTheme.Typography.secondary)

            if !fleet.workspaces.isEmpty {
              Menu("Pick Workspace") {
                Button("Auto-select active workspace") { newSessionWorkspace = defaultWorkspace ?? "" }
                Divider()
                ForEach(fleet.workspaces) { ws in
                  Button(ws.name) { newSessionWorkspace = ws.name }
                }
              }
              .font(WorkspaceTheme.Typography.caption)
            }
          }

          HStack(spacing: WorkspaceTheme.Spacing.x3) {
            Picker("Model", selection: $newSessionModel) {
              Text("Automatic by task").tag("")
              ForEach(quickLaunchModelOptions) { option in
                Text(option.label).tag(option.id)
              }
            }
            .pickerStyle(.menu)
            .frame(maxWidth: 220)

            Picker("Effort", selection: $newSessionEffort) {
              Text("Low").tag("low")
              Text("Medium").tag("medium")
              Text("High").tag("high")
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: 220)

            Picker("Location", selection: $newSessionLocation) {
              Text(defaultAgentLocation == "openagi" ? "Default (OpenAGI)" : "OpenAGI (Native)").tag("openagi")
              Text(defaultAgentLocation == "paseo" ? "Default (Paseo)" : "Paseo").tag("paseo")
            }
            .pickerStyle(.menu)
            .frame(maxWidth: 200)
          }

          TextField("Optional session title", text: $newSessionTitle)
            .textFieldStyle(.roundedBorder)
            .font(WorkspaceTheme.Typography.secondary)

          TextField("What should the coding session work on?", text: $newSessionPrompt, axis: .vertical)
            .shiftReturnInsertsNewline()
            .textFieldStyle(.roundedBorder)
            .font(WorkspaceTheme.Typography.secondary)
            .lineLimit(2...6)

          if !newSessionImages.isEmpty {
            attachmentStrip(newSessionImages) { removeId in
              newSessionImages.removeAll { $0.id == removeId }
            }
          }

          HStack(spacing: WorkspaceTheme.Spacing.x2) {
            Button {
              let picked = WorkspaceImageAttachment.pickImages(limit: max(1, WorkspaceImageAttachment.maxAttachments - newSessionImages.count))
              appendAttachments(picked, to: &newSessionImages)
            } label: {
              Label("Attach Photo", systemImage: "photo.on.rectangle")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(isStartingSession || newSessionImages.count >= WorkspaceImageAttachment.maxAttachments)

            Button {
              let pasted = WorkspaceImageAttachment.fromPasteboard(limit: max(1, WorkspaceImageAttachment.maxAttachments - newSessionImages.count))
              if pasted.isEmpty {
                newSessionNote = FleetNote(text: "Clipboard doesn't have an image.", isError: true)
              } else {
                appendAttachments(pasted, to: &newSessionImages)
              }
            } label: {
              Label("Paste Image", systemImage: "doc.on.clipboard")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(isStartingSession || newSessionImages.count >= WorkspaceImageAttachment.maxAttachments)

            Spacer()

            let canLaunch = !isStartingSession
              && (!newSessionPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !newSessionImages.isEmpty)
            WorkspaceActionButton(prominent: true, small: false) {
              Task {
                isStartingSession = true
                defer { isStartingSession = false }
                let rawWs = newSessionWorkspace.trimmingCharacters(in: .whitespacesAndNewlines)
                let chosenWs = rawWs.isEmpty ? defaultWorkspace : rawWs
                let matched = chosenWs.flatMap { name in
                  fleet.workspaces.first {
                    $0.name.caseInsensitiveCompare(name) == .orderedSame
                      || $0.id.caseInsensitiveCompare(name) == .orderedSame
                  }
                }
                let res = await fleet.startWorkspaceSession(
                  workspace: chosenWs,
                  cwd: matched?.defaultTarget?.cwd,
                  serverId: matched?.defaultTarget?.serverId,
                  title: newSessionTitle,
                  model: newSessionModel,
                  effort: newSessionEffort,
                  prompt: newSessionPrompt,
                  images: newSessionImages.map(\.fleetPayload),
                  location: newSessionLocation
                )
                newSessionNote = FleetNote(text: res.message, isError: !res.ok)
                if res.ok {
                  newSessionTitle = ""
                  newSessionModel = ""
                  newSessionPrompt = ""
                  newSessionImages = []
                  showNewSessionCreator = false
                  if let tk = res.threadKey {
                    expandedThreadKeys.insert(tk)
                  }
                }
              }
            } label: {
              if isStartingSession {
                HStack(spacing: 6) {
                  ProgressView().controlSize(.small)
                  Text("Starting…")
                }
              } else {
                Text(newSessionLocation == "paseo" ? "Start in Paseo" : "Start in OpenAGI")
              }
            }
            .disabled(!canLaunch)
          }
        }
        .padding(WorkspaceTheme.Spacing.x4)
        .workspaceCardSurface(cornerRadius: WorkspaceTheme.cardRadius)
      }
    }
  }

  @ViewBuilder
  private func projectStage(_ projName: String, subchannel: String? = nil) -> some View {
    let projectSessionsAll = SupervisorChannelGrouping.filterSessions(sessionBriefs, project: projName, subchannel: subchannel)
    let overlaps = SupervisorChannelGrouping.calmOverlaps(for: projectSessionsAll)
    ForEach(overlaps) { ov in
      HStack(spacing: WorkspaceTheme.Spacing.x2) {
        Image(systemName: "info.circle.fill")
          .foregroundStyle(WorkspaceTheme.caution)
        Text(ov.detail)
          .font(WorkspaceTheme.Typography.caption.weight(.medium))
          .foregroundStyle(WorkspaceTheme.ink)
      }
      .padding(WorkspaceTheme.Spacing.x3)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(WorkspaceTheme.caution.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(WorkspaceTheme.caution.opacity(0.28), lineWidth: 0.5)
      )
    }

    WorkspaceLabelChipsRow(labels: cachedAvailableBoardLabels, activeFilters: $activeLabelFilters)

    let waiting = projectDecisionQuestions(projName, subchannel: subchannel)
    if !waiting.isEmpty {
      let reasons = SupervisorNeedsYouDigest.rowReasons(for: waiting.map { $0.needsYouDigest(card: fleet.cardBriefs[$0.id]) })
      let reasonByID = Dictionary(zip(waiting.map(\.id), reasons), uniquingKeysWith: { first, _ in first })
      VStack(alignment: .leading, spacing: 2) {
        NeedsYouGroupHeader(title: "Waiting on you", count: waiting.count)
        ForEach(waiting) { q in
          needsYouRow(q, reason: reasonByID[q.id] ?? nil)
        }
      }
    }

    newSessionBar(defaultWorkspace: projName)

    let threadByKey = Dictionary(fleet.threads.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
    let projSessions = projectSessionsAll.filter { s in
      guard matchesQuery([s.title, s.host, s.cwd]) else { return false }
      return SupervisorBoardLabel.matches(tags: threadByKey[s.id]?.labels ?? [], activeFilters: activeLabelFilters)
    }
    if projSessions.isEmpty {
      Text("No loaded sessions in #\(projName). Ask Supervisor below to inspect or dispatch work.")
        .font(WorkspaceTheme.Typography.secondary)
        .foregroundStyle(WorkspaceTheme.muted)
        .padding(.vertical, WorkspaceTheme.Spacing.x4)
    } else {
      Text("Sessions (\(projSessions.count))")
        .font(WorkspaceTheme.Typography.section)
        .foregroundStyle(WorkspaceTheme.ink)
      ForEach(projSessions) { session in
        sessionCardView(session, showProjectTag: false)
      }
    }
  }

  // MARK: - Question & Session Cards

  private func toggleThreadExpand(_ key: String) {
    if expandedThreadKeys.contains(key) {
      expandedThreadKeys.remove(key)
    } else {
      expandedThreadKeys.insert(key)
      Task { await fleet.loadDetail(key) }
    }
  }

  private var hostLabelByServerId: [String: String] {
    var map: [String: String] = [:]
    for ws in fleet.workspaces {
      if let sid = ws.defaultTarget?.serverId, !sid.isEmpty,
         let label = ws.defaultTarget?.hostLabel, !label.isEmpty, !label.hasPrefix("srv_") {
        map[sid] = label
      }
    }
    return map
  }

  private func displayHostLabel(_ rawHost: String?) -> String? {
    guard let raw = rawHost?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
    if raw.hasPrefix("srv_") {
      return hostLabelByServerId[raw]
    }
    return raw
  }

  private func hierarchyProvider(for sessionKey: String) -> String? {
    for proj in fleet.hierarchyProjects {
      for th in proj.themes {
        if let s = th.sessions.first(where: { $0.key == sessionKey }),
           let provider = s.provider?.trimmingCharacters(in: .whitespacesAndNewlines),
           !provider.isEmpty {
          return provider
        }
      }
    }
    return nil
  }

  private func hierarchyActorLabel(for sessionKey: String) -> String? {
    for proj in fleet.hierarchyProjects {
      for th in proj.themes {
        if let s = th.sessions.first(where: { $0.key == sessionKey }) {
          if let explicit = s.actorLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            return explicit
          }
          let parts = [s.provider, s.model].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
          if !parts.isEmpty { return parts.joined(separator: " · ") }
        }
      }
    }
    return nil
  }

  private func agentProviderGlyph(for threadKey: String) -> String {
    let prefix = threadKey.split(separator: ":").first.map { String($0).lowercased() } ?? ""
    switch prefix {
    case "claude": return "sparkles"
    case "codex": return "cpu"
    case "conductor": return "bolt.fill"
    case "antigravity": return "atom"
    default: return "terminal"
    }
  }

  private func siblingWorkspaceSessions(for threadKey: String) -> [SupervisorSessionBrief] {
    let current = sessionBrief(for: threadKey)
    let targetProject = current?.project.lowercased()
    let targetCwd = current?.cwd?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    var siblings = sessionBriefs.filter { s in
      if s.id == threadKey { return true }
      if let targetCwd, !targetCwd.isEmpty,
         let scwd = s.cwd?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
         scwd == targetCwd {
        return true
      }
      if let targetProject, !targetProject.isEmpty, targetProject != "general",
         s.project.lowercased() == targetProject {
        return true
      }
      return false
    }

    if !siblings.contains(where: { $0.id == threadKey }) {
      let thread = fleet.thread(threadKey)
      siblings.insert(SupervisorSessionBrief(
        id: threadKey,
        project: current?.project ?? "general",
        subchannel: current?.subchannel,
        theme: current?.theme ?? "General",
        title: agentDisplayName(for: threadKey),
        host: thread?.host ?? current?.host,
        cwd: thread?.cwd ?? current?.cwd,
        state: thread?.state ?? "idle",
        lastActivityISO: thread?.lastActivityAt
      ), at: 0)
    }

    return siblings.sorted { a, b in
      let ar = isActiveAgentState(a.state) ? 1 : 0
      let br = isActiveAgentState(b.state) ? 1 : 0
      if ar != br { return ar > br }
      let ap = pinnedAgentKeys.contains(a.id) ? 1 : 0
      let bp = pinnedAgentKeys.contains(b.id) ? 1 : 0
      if ap != bp { return ap > bp }
      return (a.lastActivityISO ?? "") > (b.lastActivityISO ?? "")
    }
  }

  private func friendlyEffortLabel(_ raw: String?) -> String {
    guard let id = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty else {
      return "Effort"
    }
    switch id {
    case "low", "minimal": return "Low"
    case "medium", "med", "default", "normal": return "Medium"
    case "high": return "High"
    case "xhigh", "extra_high", "extra-high": return "Max"
    case "max", "ultra": return "Ultra"
    default: return id.prefix(1).uppercased() + id.dropFirst()
    }
  }

  private func friendlyPermissionLabel(_ raw: String?) -> String {
    guard let id = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty else {
      return "Access"
    }
    switch id {
    case "full_access", "full-access", "full", "yolo", "bypass", "danger-full-access", "bypasspermissions":
      return "Full access"
    case "auto", "workspace-write", "workspace_write", "acceptedits", "accept_edits":
      return "Auto"
    case "ask", "default", "on-request", "on_request":
      return "Ask"
    case "plan":
      return "Plan"
    case "read_only", "read-only", "readonly":
      return "Read-only"
    default:
      return id.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ").capitalized
    }
  }

  private func friendlyServiceTierLabel(_ raw: String?) -> String {
    guard let id = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty else {
      return "Speed"
    }
    switch id {
    case "default", "normal": return "Normal"
    case "flex": return "Flex"
    case "priority", "fast": return "Fast"
    case "ultrafast", "ultra-fast", "ultra": return "Ultrafast"
    default: return id.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ").capitalized
    }
  }

  private func agentChatStage(_ threadKey: String) -> some View {
    let brief = sessionBrief(for: threadKey)
    let thread = fleet.thread(threadKey)
    let detail = fleet.details[threadKey]
    let summary = FleetThreadSummary(thread: thread, detail: detail)
    let displayName = agentDisplayName(for: threadKey)
    let settings = fleet.sessionSettings[threadKey]
    let state = detail?.agentStatus ?? thread?.state ?? brief?.state ?? "idle"
    let isRunning = isActiveAgentState(state)
    let isPinned = pinnedAgentKeys.contains(threadKey)
    let openChat = thread?.openChat ?? detail?.openChat
    let busy = fleet.threadInFlight.contains(threadKey)
    let actor = thread?.actorLabel ?? hierarchyActorLabel(for: threadKey)
    let openQuestion = fleet.questions.first(where: {
      fleet.isActionableInInbox($0)
        && ($0.threadKey == threadKey || $0.threadKeys.contains(threadKey))
    })
    let slotKey = "agent:\(threadKey)"
    let siblings = siblingWorkspaceSessions(for: threadKey)
    let messages = SupervisorThreadInspectorView.dedupedMessages(detail?.conversation?.messages ?? [], cap: nil)
    let renderedMessages = Self.prepareAgentTranscriptMessages(messages)
    let visibleOptimistic = AgentChatOptimisticReconciler.reconcile(
      optimisticAgentMessages[slotKey] ?? [],
      against: messages
    )
    let fallbackExcerpt = detail?.lastAgentText ?? thread?.lastAgentText
    let hasFullMessages = !renderedMessages.isEmpty
    let canLoadOlder = hasFullMessages && (detail?.conversation?.hasOlder == true || detail?.conversation?.truncated == true)
    let isLoadingOlder = fleet.loadingOlderDetail.contains(threadKey)
    let isRefreshing = fleet.detailLoading.contains(threadKey)
    let detailError = fleet.detailErrors[threadKey]

    return VStack(spacing: 0) {
      // Compact 34pt Workspace Agent Tab Strip + inline session actions
      // (single strip below the 40pt unified header — NO 3-stacked-header bloat)
      HStack(spacing: 4) {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 3) {
            ForEach(siblings) { tab in
              let isCurrent = tab.id == threadKey
              let tabRunning = isActiveAgentState(tab.state)
              let tabNeedsYou = openQuestionThreadKeys.contains(tab.id)
              WorkspaceAgentTabButton(
                title: tab.title,
                isCurrent: isCurrent,
                dotColor: tabRunning ? appearance.accent : (tabNeedsYou ? appearance.caution : appearance.dim),
                help: "\(tab.title) · \(tab.state)"
              ) {
                nav.selectedChannel = .agentChat(tab.id)
              }
            }
          }
          .padding(.leading, 10)
          .padding(.trailing, 4)
        }

        WorkspaceHeaderIconButton(
          systemImage: "plus",
          iconSize: 12,
          help: "Launch new agent in this workspace"
        ) {
          newSessionWorkspace = (brief?.project.lowercased() == "general" ? nil : brief?.project) ?? ""
          newSessionLocation = defaultAgentLocation
          newSessionNote = nil
          showQuickNewAgentSheet = true
          Task { await fleet.loadWorkspaces() }
        }

        Rectangle()
          .fill(appearance.edge)
          .frame(width: 0.5, height: 16)
          .padding(.horizontal, 2)

        HStack(spacing: 3) {
          if isRefreshing && hasFullMessages {
            HStack(spacing: 5) {
              ProgressView().controlSize(.mini)
              Text("Updating messages")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(appearance.muted)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(appearance.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
          }

          if thread?.watch?.group == "push", !summary.muted, summary.pushMessage != nil {
            Button {
              Task { await fleet.pushNow(threadKey) }
            } label: {
              Text("Push now")
                .font(.system(size: 11, weight: .semibold))
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(appearance.accentSoft, in: Capsule())
                .overlay(Capsule().strokeBorder(appearance.accentBorder, lineWidth: 0.5))
                .foregroundStyle(appearance.accent)
            }
            .buttonStyle(.plain)
            .disabled(busy || thread?.pushing == true)
          }

          WorkspaceHeaderIconButton(
            systemImage: isPinned ? "pin.fill" : "pin",
            iconSize: 12,
            isActive: isPinned,
            help: isPinned ? "Unpin from Sidebar" : "Pin to Sidebar"
          ) {
            togglePinAgent(threadKey)
          }

          WorkspaceHeaderIconButton(
            systemImage: summary.muted ? "speaker.wave.2" : "speaker.slash",
            iconSize: 12,
            isActive: summary.muted,
            help: summary.muted ? "Unmute session" : "Mute session for 24h"
          ) {
            Task { summary.muted ? await fleet.unmute(threadKey) : await fleet.mute(threadKey) }
          }
          .disabled(busy)

          if let chat = openChat, let btnTitle = FleetChatOpener.buttonTitle(chat) {
            Button {
              fleet.openChat(chat)
            } label: {
              Text("\(btnTitle) ↗")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(appearance.inkSecondary)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(appearance.surface, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
          }

          WorkspaceHeaderIconButton(
            systemImage: "arrow.clockwise",
            iconSize: 12,
            help: "Reload full conversation & settings"
          ) {
            Task {
              await fleet.retryLoadDetail(threadKey)
              _ = await fleet.loadSessionSettings(threadKey)
            }
          }
        }
        .padding(.trailing, 10)
      }
      .frame(height: 34)
      .background(appearance.canvas)

      Rectangle()
        .fill(appearance.edge)
        .frame(height: 0.5)

      if let q = openQuestion {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.circle.fill")
            .font(.system(size: 12))
            .foregroundStyle(appearance.caution)
          Text(q.decisionHeadline ?? q.title)
            .font(WorkspaceTheme.Typography.caption.weight(.semibold))
            .foregroundStyle(appearance.ink)
            .lineLimit(1)
          Spacer()
          WorkspaceActionButton(prominent: true, small: true) {
            openInspector(.question(q.id))
          } label: {
            Text("Review decision")
          }
        }
        .padding(.horizontal, WorkspaceTheme.Spacing.x4)
        .padding(.vertical, 6)
        .background(appearance.caution.opacity(0.10))
        Rectangle()
          .fill(appearance.edge)
          .frame(height: 0.5)
      }

      // Full-Bleed Readable Document Transcript
      ScrollViewReader { proxy in
        ZStack(alignment: .bottomTrailing) {
          ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
              if hasFullMessages {
                if canLoadOlder {
                  HStack {
                    Spacer(minLength: 0)
                    Button {
                      let anchorId = renderedMessages.first?.id ?? messages.first?.id
                      Task {
                        await fleet.loadOlderMessages(threadKey)
                        if let anchorId,
                           fleet.details[threadKey]?.conversation?.messages.first?.id != anchorId {
                          proxy.scrollTo(anchorId, anchor: .top)
                        }
                      }
                    } label: {
                      HStack(spacing: 6) {
                        if isLoadingOlder {
                          ProgressView().controlSize(.mini)
                          Text("Loading earlier messages…")
                        } else {
                          Image(systemName: "clock.arrow.circlepath")
                            .font(.system(size: 11, weight: .medium))
                          Text("Load earlier messages")
                          if let total = detail?.conversation?.totalCount, total > messages.count {
                            Text("(\(messages.count) of \(total))")
                              .foregroundStyle(appearance.muted)
                          }
                        }
                      }
                      .font(.system(size: 11.5, weight: .medium))
                      .foregroundStyle(appearance.inkSecondary)
                      .padding(.horizontal, 12)
                      .padding(.vertical, 6)
                      .background(appearance.surface, in: Capsule())
                      .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .disabled(isLoadingOlder)
                    Spacer(minLength: 0)
                  }
                  .padding(.bottom, 4)
                }
                ForEach(Array(renderedMessages.enumerated()), id: \.element.id) { index, msg in
                  agentChatMessageRow(
                    id: msg.id,
                    speaker: msg.speaker,
                    senderNote: msg.senderNote,
                    isOwner: msg.isOwner,
                    atISO: msg.atISO,
                    text: msg.body,
                    showSpeakerHeader: msg.showSpeakerHeader
                  )
                  .padding(.top, msg.showSpeakerHeader && index > 0 ? 10 : 0)
                  .id(msg.id)
                }
              } else if let excerpt = fallbackExcerpt, !excerpt.isEmpty {
                let cleanedExcerpt = Self.cleanChatMessageText(excerpt)
                if !cleanedExcerpt.body.isEmpty {
                  VStack(alignment: .leading, spacing: 6) {
                    Text("Preview from last scan")
                      .font(.system(size: 11, weight: .medium))
                      .foregroundStyle(appearance.muted)
                    agentChatMessageRow(
                      id: "excerpt:\(threadKey)",
                      speaker: actor ?? "Agent",
                      senderNote: cleanedExcerpt.senderNote,
                      isOwner: false,
                      atISO: detail?.lastAgentAt ?? thread?.lastAgentAt,
                      text: cleanedExcerpt.body,
                      showSpeakerHeader: true
                    )
                  }
                }
              }

              if !visibleOptimistic.isEmpty {
                if renderedMessages.isEmpty {
                  let queueBannerText: String = {
                    if let reason = detail?.conversation?.unavailableReason?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !reason.isEmpty {
                      return reason
                    }
                    return "Queued — waiting for the coding host to start this turn. No prior transcript events recorded yet."
                  }()
                  HStack(spacing: 10) {
                    Image(systemName: "clock.arrow.circlepath")
                      .font(.system(size: 12.5, weight: .medium))
                      .foregroundStyle(appearance.accent)
                    Text(queueBannerText)
                      .font(WorkspaceTheme.Typography.secondary)
                      .foregroundStyle(appearance.inkSecondary)
                      .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    Button {
                      Task { await fleet.retryLoadDetail(threadKey) }
                    } label: {
                      Text("Refresh")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(appearance.ink)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(
                          RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(isRefreshing)
                  }
                  .padding(.horizontal, 12)
                  .padding(.vertical, 9)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                  .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                      .strokeBorder(appearance.accentBorder, lineWidth: 0.6)
                  )
                }
                ForEach(visibleOptimistic) { opt in
                  optimisticAgentMessageRow(
                    opt,
                    slotKey: slotKey,
                    onRetry: {
                      retryOptimisticAgentMessage(opt, slotKey: slotKey, threadKey: threadKey)
                    },
                    onCancel: {
                      cancelOptimisticAgentMessage(opt, slotKey: slotKey)
                    }
                  )
                  .padding(.top, renderedMessages.isEmpty ? 4 : 10)
                }
                MacThreadLiveTailView(
                  threadKey: threadKey,
                  afterSeq: messages.compactMap(\.seq).max(),
                  onMessageCommitted: {
                    Task { await fleet.retryLoadDetail(threadKey) }
                  }
                )
                .padding(.top, 8)
              }

              if isRefreshing && !hasFullMessages {
                HStack(spacing: 8) {
                  ProgressView().controlSize(.small)
                  Text("Loading full conversation…")
                    .font(WorkspaceTheme.Typography.secondary)
                    .foregroundStyle(appearance.muted)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(appearance.edge, lineWidth: 0.5)
                )
              } else if let detailError {
                HStack(spacing: 10) {
                  Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 13))
                    .foregroundStyle(appearance.caution)
                  Text(detailError)
                    .font(WorkspaceTheme.Typography.secondary)
                    .foregroundStyle(appearance.inkSecondary)
                    .lineLimit(2)
                  Spacer(minLength: 8)
                  Button {
                    Task { await fleet.retryLoadDetail(threadKey) }
                  } label: {
                    Text("Retry")
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(appearance.ink)
                      .padding(.horizontal, 10)
                      .padding(.vertical, 4)
                      .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                      .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                          .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
                      )
                  }
                  .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(appearance.caution.opacity(0.32), lineWidth: 0.75)
                )
              } else if !hasFullMessages && visibleOptimistic.isEmpty,
                        let unavailable = detail?.conversation?.unavailableReason?.trimmingCharacters(in: .whitespacesAndNewlines),
                        !unavailable.isEmpty {
                HStack(spacing: 10) {
                  Image(systemName: "info.circle")
                    .font(.system(size: 12.5))
                    .foregroundStyle(appearance.muted)
                  Text(unavailable)
                    .font(WorkspaceTheme.Typography.secondary)
                    .foregroundStyle(appearance.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                  Spacer(minLength: 8)
                  Button {
                    Task { await fleet.retryLoadDetail(threadKey) }
                  } label: {
                    Text("Refresh")
                      .font(.system(size: 11.5, weight: .medium))
                      .foregroundStyle(appearance.ink)
                      .padding(.horizontal, 9)
                      .padding(.vertical, 4)
                      .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                      .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                          .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
                      )
                  }
                  .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(appearance.edge, lineWidth: 0.5)
                )
              } else if !hasFullMessages && visibleOptimistic.isEmpty && (fallbackExcerpt ?? "").isEmpty {
                Text("No transcript turns loaded yet. Send a message below to wake or reply to \(displayName).")
                  .font(WorkspaceTheme.Typography.secondary)
                  .foregroundStyle(appearance.muted)
                  .padding(.top, WorkspaceTheme.Spacing.x4)
              }

              Color.clear
                .frame(height: 1)
                .id("agent-chat-bottom-\(threadKey)")
                .onAppear { isAgentScrollAtBottom = true }
                .onDisappear { isAgentScrollAtBottom = false }
            }
            .padding(.horizontal, WorkspaceTheme.Spacing.x6)
            .padding(.vertical, WorkspaceTheme.Spacing.x4)
            .frame(maxWidth: 780, alignment: .leading)
            .frame(maxWidth: .infinity)
          }

          if !isAgentScrollAtBottom && (hasFullMessages || !visibleOptimistic.isEmpty) {
            Button {
              isAgentScrollAtBottom = true
              withAnimation(.easeOut(duration: 0.18)) {
                proxy.scrollTo("agent-chat-bottom-\(threadKey)", anchor: .bottom)
              }
            } label: {
              HStack(spacing: 5) {
                Image(systemName: "arrow.down")
                  .font(.system(size: 11, weight: .semibold))
                Text("Latest")
                  .font(.system(size: 11.5, weight: .medium))
              }
              .foregroundStyle(appearance.ink)
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
              .background(appearance.elevated, in: Capsule())
              .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .padding(.trailing, 18)
            .padding(.bottom, 12)
          }
        }
        .onAppear {
          isAgentScrollAtBottom = true
          proxy.scrollTo("agent-chat-bottom-\(threadKey)", anchor: .bottom)
        }
        .onChange(of: threadKey) { _, nextKey in
          isAgentScrollAtBottom = true
          proxy.scrollTo("agent-chat-bottom-\(nextKey)", anchor: .bottom)
        }
        .onChange(of: detail?.conversation?.messages.last?.id) { _, _ in
          if let current = optimisticAgentMessages[slotKey], !current.isEmpty {
            let reconciled = AgentChatOptimisticReconciler.reconcile(current, against: messages)
            if reconciled != current {
              optimisticAgentMessages[slotKey] = reconciled.isEmpty ? nil : reconciled
            }
          }
          if isAgentScrollAtBottom {
            proxy.scrollTo("agent-chat-bottom-\(threadKey)", anchor: .bottom)
          }
        }
        .onChange(of: visibleOptimistic.last?.id) { _, _ in
          isAgentScrollAtBottom = true
          withAnimation(.easeOut(duration: 0.16)) {
            proxy.scrollTo("agent-chat-bottom-\(threadKey)", anchor: .bottom)
          }
        }
      }
    }
    .safeAreaInset(edge: .bottom, spacing: 0) {
      VStack(spacing: 0) {
        WorkspaceHairline(leadingInset: 0)
        VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
          if let note = fleet.threadNotes[threadKey] {
            FleetNoteRow(note: note) { fleet.clearThreadNote(threadKey) }
          }
          if let settingsNote = fleet.sessionSettingsNotes[threadKey] {
            FleetNoteRow(note: settingsNote) { fleet.clearSessionSettingsNote(threadKey) }
          }
          if let micErr = dictation.statusError {
            HStack(spacing: 6) {
              Image(systemName: "mic.slash")
                .font(.caption2)
                .foregroundStyle(WorkspaceTheme.caution)
              Text(micErr)
                .font(.caption2)
                .foregroundStyle(WorkspaceTheme.caution)
              Spacer()
              Button {
                dictation.clearError()
              } label: {
                Image(systemName: "xmark")
                  .font(.caption2)
                  .foregroundStyle(WorkspaceTheme.muted)
              }
              .buttonStyle(.plain)
            }
          }

          directThreadComposer(
            slotKey: slotKey,
            placeholder: "Message \(displayName)…",
            onRefresh: {
              Task {
                await fleet.loadDetail(threadKey)
                _ = await fleet.loadSessionSettings(threadKey)
              }
            }
          ) { text, payloadImages in
            await fleet.sendWorkspaceThreadReply(
              threadKey: threadKey,
              message: text,
              images: payloadImages
            )
          }

          // Paseo-Grade Agent Composer Controls Bar
          agentComposerControlsBar(threadKey: threadKey, settings: settings, isRunning: isRunning, state: state)
        }
        .frame(maxWidth: 780, alignment: .leading)
        .padding(.horizontal, WorkspaceTheme.Spacing.x5)
        .padding(.vertical, WorkspaceTheme.Spacing.x3)
        .frame(maxWidth: .infinity)
        .background(appearance.canvas)
      }
    }
    .chatLinkHandling(ChatLinkContext(
      threadKey: threadKey,
      cwd: thread?.cwd ?? brief?.cwd,
      hostLabel: displayHostLabel(thread?.host ?? brief?.host)
    ))
    .task(id: threadKey) {
      _ = await fleet.loadSessionSettings(threadKey)
    }
    .task(id: threadKey) {
      fleet.touchDetail(threadKey)
      await fleet.loadDetail(threadKey)
      var tickCount = 0
      while !Task.isCancelled {
        let curDetail = fleet.details[threadKey]
        let curThread = fleet.thread(threadKey)
        let curState = curDetail?.agentStatus ?? curThread?.state ?? "idle"
        let curRunning = isActiveAgentState(curState)
        let hasOpt = !(optimisticAgentMessages[slotKey]?.isEmpty ?? true)
        let interval = AgentChatOptimisticReconciler.pollIntervalSeconds(
          isRunning: curRunning,
          hasPendingOptimistic: hasOpt,
          isSendBusy: threadReplyBusy.contains(slotKey),
          lastSendAt: lastAgentSendAt[slotKey]
        )
        try? await Task.sleep(for: .seconds(interval))
        guard !Task.isCancelled else { break }
        await fleet.loadDetail(threadKey, silent: true)
        if let current = optimisticAgentMessages[slotKey], !current.isEmpty {
          let latestMessages = fleet.details[threadKey]?.conversation?.messages ?? []
          let reconciled = AgentChatOptimisticReconciler.reconcile(current, against: latestMessages)
          let latestState = fleet.details[threadKey]?.agentStatus ?? fleet.thread(threadKey)?.state ?? "idle"
          let expired = AgentChatOptimisticReconciler.expireStaleSending(
            reconciled,
            now: Date(),
            maxAge: 60,
            threadIsIdle: !isActiveAgentState(latestState)
          )
          if !expired.expiredIDs.isEmpty {
            threadReplyTasks[slotKey]?.cancel()
            threadReplyTasks[slotKey] = nil
            threadReplyTaskTokens[slotKey] = nil
            threadReplyBusy.remove(slotKey)
          }
          if expired.items != current {
            optimisticAgentMessages[slotKey] = expired.items.isEmpty ? nil : expired.items
          }
        }
        tickCount += 1
        // Avoid triggering full fleet.refresh() every 5 active ticks when the
        // live SSE stream is already updating fleet state.
        if (curRunning || hasOpt) && tickCount % 12 == 0 {
          await fleet.refresh(silent: true)
        }
      }
    }
  }

  @ViewBuilder
  private func agentComposerControlsBar(
    threadKey: String,
    settings: FleetSessionSettings?,
    isRunning: Bool,
    state: String
  ) -> some View {
    let isUpdating = fleet.sessionSettingsUpdating.contains(threadKey)
    let modelChoices: [FleetSessionSettingOption] = {
      let merged = (settings?.availableModels ?? []).filter(\.selectable).map {
        FleetSessionSettingOption(id: $0.id, label: $0.label)
      }
      // This session may be on a different worker or subscription. The
      // Supervisor's own proxy models aren't valid alternatives here.
      var fallback = merged
      if let cur = settings?.model, !cur.isEmpty, !fallback.contains(where: { $0.id == cur }) {
        fallback.insert(FleetSessionSettingOption(id: cur, label: MacModelOption.displayName(for: cur)), at: 0)
      }
      return fallback
    }()
    let effortChoices: [FleetSessionSettingOption] = {
      let fromHub = (settings?.availableEfforts ?? []).filter(\.selectable)
      if !fromHub.isEmpty { return fromHub }
      return [
        FleetSessionSettingOption(id: "low", label: "Low"),
        FleetSessionSettingOption(id: "medium", label: "Medium"),
        FleetSessionSettingOption(id: "high", label: "High"),
        FleetSessionSettingOption(id: "max", label: "Max")
      ]
    }()
    let permissionChoices: [FleetSessionSettingOption] = {
      let fromHub = (settings?.availablePermissions ?? []).filter(\.selectable)
      if !fromHub.isEmpty { return fromHub }
      return [
        FleetSessionSettingOption(id: "full_access", label: "Full access"),
        FleetSessionSettingOption(id: "auto", label: "Auto"),
        FleetSessionSettingOption(id: "ask", label: "Ask"),
        FleetSessionSettingOption(id: "plan", label: "Plan"),
        FleetSessionSettingOption(id: "read_only", label: "Read-only")
      ]
    }()

    HStack(spacing: 8) {
      // Model Picker
      Menu {
        ForEach(modelChoices) { opt in
          Button {
            Task { _ = await fleet.updateSessionSettings(threadKey, model: opt.id) }
          } label: {
            if settings?.model == opt.id {
              Label(opt.label, systemImage: "checkmark")
            } else {
              Text(opt.label)
            }
          }
        }
      } label: {
        HStack(spacing: 4) {
          Image(systemName: "cpu")
            .font(.system(size: 10, weight: .semibold))
          Text(settings?.model.map { MacModelOption.displayName(for: $0) } ?? "Model")
            .font(.caption2.weight(.medium))
            .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(WorkspaceTheme.surfaceFill, in: Capsule())
        .overlay(Capsule().strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5))
        .foregroundStyle(WorkspaceTheme.ink)
      }
      .menuStyle(.borderlessButton)
      .fixedSize()
      .disabled(isUpdating)
      .help("Select agent model")

      // Speed Picker
      let speedChoices = (settings?.availableServiceTiers ?? []).filter(\.selectable)
      let speedLabel = friendlyServiceTierLabel(settings?.serviceTier)
      let canEditSpeed = !speedChoices.isEmpty && !isUpdating
      Menu {
        if speedChoices.isEmpty {
          Text("Speed choices unavailable for this session.")
        } else {
          ForEach(speedChoices) { opt in
            Button {
              Task { _ = await fleet.updateSessionSettings(threadKey, serviceTier: opt.id) }
            } label: {
              let label = friendlyServiceTierLabel(opt.label.isEmpty ? opt.id : opt.label)
              if settings?.serviceTier?.lowercased() == opt.id.lowercased() {
                Label(label, systemImage: "checkmark")
              } else {
                Text(label)
              }
            }
          }
        }
      } label: {
        HStack(spacing: 4) {
          Image(systemName: "bolt.fill")
            .font(.system(size: 10, weight: .semibold))
          Text(speedLabel)
            .font(.caption2.weight(.medium))
            .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(WorkspaceTheme.surfaceFill, in: Capsule())
        .overlay(Capsule().strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5))
        .foregroundStyle(WorkspaceTheme.ink)
      }
      .menuStyle(.borderlessButton)
      .fixedSize()
      .disabled(!canEditSpeed)
      .help("Processing speed (Normal / Flex / Fast)")

      // Reasoning Effort Picker
      Menu {
        ForEach(effortChoices) { opt in
          Button {
            Task { _ = await fleet.updateSessionSettings(threadKey, reasoningEffort: opt.id) }
          } label: {
            let label = friendlyEffortLabel(opt.label)
            if settings?.reasoningEffort?.lowercased() == opt.id.lowercased() {
              Label(label, systemImage: "checkmark")
            } else {
              Text(label)
            }
          }
        }
      } label: {
        HStack(spacing: 4) {
          Image(systemName: "brain")
            .font(.system(size: 10, weight: .semibold))
          Text(friendlyEffortLabel(settings?.reasoningEffort))
            .font(.caption2.weight(.medium))
            .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(WorkspaceTheme.surfaceFill, in: Capsule())
        .overlay(Capsule().strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5))
        .foregroundStyle(WorkspaceTheme.ink)
      }
      .menuStyle(.borderlessButton)
      .fixedSize()
      .disabled(isUpdating)
      .help("Reasoning effort (Low / Medium / High / Max / Ultra)")

      // Access / Permission Mode Picker
      Menu {
        ForEach(permissionChoices) { opt in
          Button {
            Task { _ = await fleet.updateSessionSettings(threadKey, permissions: opt.id) }
          } label: {
            let label = friendlyPermissionLabel(opt.label)
            if settings?.permissions?.lowercased() == opt.id.lowercased() {
              Label(label, systemImage: "checkmark")
            } else {
              Text(label)
            }
          }
        }
      } label: {
        HStack(spacing: 4) {
          Image(systemName: "lock.shield")
            .font(.system(size: 10, weight: .semibold))
          Text(friendlyPermissionLabel(settings?.permissions))
            .font(.caption2.weight(.medium))
            .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(WorkspaceTheme.surfaceFill, in: Capsule())
        .overlay(Capsule().strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5))
        .foregroundStyle(WorkspaceTheme.ink)
      }
      .menuStyle(.borderlessButton)
      .fixedSize()
      .disabled(isUpdating)
      .help("Access / permission mode (Full access / Auto / Ask / Plan / Read-only)")

      if isUpdating || fleet.sessionSettingsLoading.contains(threadKey) {
        ProgressView().controlSize(.mini)
      }

      Spacer(minLength: 4)

      // Context Window Usage Ring
      if let usage = settings?.contextUsage, let ratio = usage.effectiveRatio {
        let ringColor: Color = ratio > 0.85 ? WorkspaceTheme.alert : (ratio > 0.65 ? WorkspaceTheme.caution : WorkspaceTheme.live)
        HStack(spacing: 5) {
          ZStack {
            Circle()
              .stroke(WorkspaceTheme.edge, lineWidth: 2)
            Circle()
              .trim(from: 0, to: CGFloat(ratio))
              .stroke(ringColor, style: StrokeStyle(lineWidth: 2, lineCap: .round))
              .rotationEffect(.degrees(-90))
          }
          .frame(width: 14, height: 14)
          if let pct = usage.percentInt {
            Text("\(pct)%")
              .font(WorkspaceTheme.Typography.dataMono)
              .foregroundStyle(ringColor)
          }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(WorkspaceTheme.surfaceFill, in: Capsule())
        .help(usage.tooltipText)
      }

      Text(isRunning ? "Running" : state.capitalized)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(isRunning ? WorkspaceTheme.live : WorkspaceTheme.muted)
    }
  }

  private struct PreparedAgentChatMessage: Identifiable, Equatable {
    let id: String
    let speaker: String
    let senderNote: String?
    let isOwner: Bool
    let atISO: String?
    let body: String
    var showSpeakerHeader: Bool
  }

  /// Unwraps `<paseo-system ...>...</paseo-system>` and `<agent-response>...</agent-response>`
  /// XML wrappers cleanly, extracting `source-agent-title` as a subtle sender note so raw
  /// XML never leaks into the chat transcript.
  static func cleanChatMessageText(_ raw: String) -> (senderNote: String?, body: String) {
    let sanitized = SupervisorThreadInspectorView.sanitizeTranscriptText(raw)
    let lower = sanitized.lowercased()
    guard lower.contains("<paseo-system") || lower.contains("</paseo-system")
      || lower.contains("<agent-response") || lower.contains("</agent-response") else {
      return (nil, sanitized)
    }

    var senderNote: String? = nil
    if let attrRegex = try? NSRegularExpression(
      pattern: #"source[-_]agent[-_]title\s*=\s*(?:"([^"]+)"|'([^']+)')"#,
      options: [.caseInsensitive]
    ) {
      let ns = sanitized as NSString
      let fullRange = NSRange(location: 0, length: ns.length)
      if let match = attrRegex.firstMatch(in: sanitized, options: [], range: fullRange) {
        let rawTitle: String?
        if match.range(at: 1).location != NSNotFound {
          rawTitle = ns.substring(with: match.range(at: 1))
        } else if match.range(at: 2).location != NSNotFound {
          rawTitle = ns.substring(with: match.range(at: 2))
        } else {
          rawTitle = nil
        }
        if let title = rawTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
          senderNote = "From \(title)"
        }
      }
    }

    let cleaned = sanitized
      .replacingOccurrences(of: #"</?paseo-system\b[^>]*>"#, with: "", options: [.regularExpression, .caseInsensitive])
      .replacingOccurrences(of: #"<paseo-system\b[^>]*$"#, with: "", options: [.regularExpression, .caseInsensitive])
      .replacingOccurrences(of: #"</?agent-response\b[^>]*>"#, with: "", options: [.regularExpression, .caseInsensitive])
      .trimmingCharacters(in: .whitespacesAndNewlines)

    return (senderNote, cleaned)
  }

  /// Collapses adjacent prefix/duplicate assistant messages (keeping only the longer final
  /// message) and computes `showSpeakerHeader` so consecutive assistant chunks from the
  /// same speaker flow cleanly without repeating the speaker header.
  private static func prepareAgentTranscriptMessages(_ rawMessages: [FleetConversationMessage]) -> [PreparedAgentChatMessage] {
    let orderedMessages = rawMessages.allSatisfy({ $0.seq != nil })
      ? rawMessages.sorted { ($0.seq ?? 0) < ($1.seq ?? 0) }
      : rawMessages
    var collapsed: [PreparedAgentChatMessage] = []
    collapsed.reserveCapacity(orderedMessages.count)

    for msg in orderedMessages {
      let (senderNote, body) = cleanChatMessageText(msg.isOwner ? (ScheduledMessageDisplay.label(msg.text) ?? msg.text) : msg.text)
      guard !body.isEmpty else { continue }

      let candidate = PreparedAgentChatMessage(
        id: msg.id,
        speaker: msg.displaySpeaker,
        senderNote: senderNote,
        isOwner: msg.isOwner,
        atISO: msg.at,
        body: body,
        showSpeakerHeader: true
      )

      if let prev = collapsed.last, !prev.isOwner, !candidate.isOwner {
        let prevNorm = prev.body.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        let curNorm = candidate.body.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        if curNorm == prevNorm || curNorm.hasPrefix(prevNorm) {
          collapsed[collapsed.count - 1] = candidate
          continue
        }
        if prevNorm.hasPrefix(curNorm) {
          continue
        }
      }

      collapsed.append(candidate)
    }

    for idx in collapsed.indices {
      if collapsed[idx].isOwner {
        collapsed[idx].showSpeakerHeader = true
      } else if idx == 0 {
        collapsed[idx].showSpeakerHeader = true
      } else {
        let prev = collapsed[idx - 1]
        let cur = collapsed[idx]
        let sameSpeaker = !prev.isOwner
          && prev.speaker.trimmingCharacters(in: .whitespacesAndNewlines)
            .caseInsensitiveCompare(cur.speaker.trimmingCharacters(in: .whitespacesAndNewlines)) == .orderedSame
          && prev.senderNote == cur.senderNote
        collapsed[idx].showSpeakerHeader = !sameSpeaker
      }
    }

    return collapsed
  }

  static func isLegacyBriefRubricPrompt(_ text: String) -> Bool {
    guard text.count > 400 else { return false }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let prefixes = [
      "Live Chief-of-Staff Portfolio Brief",
      "Morning Portfolio Brief",
      "Midday Portfolio Brief",
      "Evening Portfolio Brief"
    ]
    return prefixes.contains { trimmed.hasPrefix($0) }
  }

  private static func isLongUserMessage(_ text: String) -> Bool {
    isLegacyBriefRubricPrompt(text) || text.filter({ $0 == "\n" }).count > 7 || text.count > 480
  }

  static func collapsedUserPreview(_ text: String) -> String {
    if isLegacyBriefRubricPrompt(text) {
      return "Portfolio brief (click Show more for full prompt)"
    }
    let lines = text.components(separatedBy: "\n")
    var preview = lines.prefix(6).joined(separator: "\n")
    if preview.count > 380 {
      let cut = preview.index(preview.startIndex, offsetBy: 380)
      var slice = String(preview[..<cut])
      if let lastSpace = slice.lastIndex(of: " "),
         slice.distance(from: slice.startIndex, to: lastSpace) > 260 {
        slice = String(slice[..<lastSpace])
      }
      preview = slice
    }
    return preview.trimmingCharacters(in: .whitespacesAndNewlines) + "\u{2026}"
  }

  private func cancelOptimisticAgentMessage(_ opt: OptimisticAgentMessage, slotKey: String) {
    if case .sending = opt.status {
      threadReplyTasks[slotKey]?.cancel()
      threadReplyTasks[slotKey] = nil
      threadReplyTaskTokens[slotKey] = nil
      threadReplyBusy.remove(slotKey)
    }
    if var queued = threadReplyQueues[slotKey] {
      queued.removeAll { $0.id == opt.id }
      threadReplyQueues[slotKey] = queued.isEmpty ? nil : queued
    }
    if var opts = optimisticAgentMessages[slotKey] {
      opts.removeAll { $0.id == opt.id }
      optimisticAgentMessages[slotKey] = opts.isEmpty ? nil : opts
    }
  }

  private func retryOptimisticAgentMessage(
    _ opt: OptimisticAgentMessage,
    slotKey: String,
    threadKey: String
  ) {
    cancelOptimisticAgentMessage(opt, slotKey: slotKey)
    let savedDraft = threadReplyText[slotKey]
    let savedImages = threadReplyImages[slotKey]
    threadReplyText[slotKey] = opt.text
    threadReplyImages[slotKey] = []
    sendDirectReply(slotKey: slotKey) { text, payloadImages in
      await fleet.sendWorkspaceThreadReply(
        threadKey: threadKey,
        message: text,
        images: payloadImages
      )
    }
    if let savedDraft, !savedDraft.isEmpty, savedDraft != opt.text {
      threadReplyText[slotKey] = savedDraft
    }
    if let savedImages, !savedImages.isEmpty {
      threadReplyImages[slotKey] = savedImages
    }
  }

  private func optimisticAgentMessageRow(
    _ opt: OptimisticAgentMessage,
    slotKey: String,
    onRetry: (() -> Void)? = nil,
    onCancel: (() -> Void)? = nil
  ) -> some View {
    let now = Date()
    let ago = FleetThreadSummary.ago(opt.sentAt, now: now)
    let canRetrySending = now.timeIntervalSince(opt.sentAt) >= 20
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text("You")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(appearance.muted)
        HStack(spacing: 4) {
          switch opt.status {
          case .sending:
            ProgressView().controlSize(.mini)
          case .queued:
            Image(systemName: "clock")
              .font(.system(size: 9.5, weight: .semibold))
          case .sent:
            Image(systemName: "checkmark")
              .font(.system(size: 9.5, weight: .semibold))
          case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
              .font(.system(size: 9.5, weight: .semibold))
          }
          Text(opt.status.badgeLabel)
            .font(.system(size: 10.5, weight: .medium))
        }
        .foregroundStyle({
          switch opt.status {
          case .failed: return WorkspaceTheme.alert
          case .queued: return WorkspaceTheme.caution
          case .sending: return WorkspaceTheme.live
          case .sent: return WorkspaceTheme.muted
          }
        }())
        Spacer()
        switch opt.status {
        case .failed:
          HStack(spacing: 8) {
            if let onRetry {
              Button("Retry") { onRetry() }
                .buttonStyle(.plain)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(appearance.accent)
            }
            Button("Dismiss") {
              if let onCancel {
                onCancel()
              } else {
                optimisticAgentMessages[slotKey]?.removeAll(where: { $0.id == opt.id })
              }
            }
            .buttonStyle(.plain)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(WorkspaceTheme.muted)
          }
        case .sending:
          HStack(spacing: 8) {
            if canRetrySending, let onRetry {
              Button("Retry") { onRetry() }
                .buttonStyle(.plain)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(appearance.accent)
            }
            Button("Cancel") {
              if let onCancel {
                onCancel()
              } else {
                cancelOptimisticAgentMessage(opt, slotKey: slotKey)
              }
            }
            .buttonStyle(.plain)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(WorkspaceTheme.muted)
            Text(ago)
              .font(WorkspaceTheme.Typography.dataMono)
              .foregroundStyle(appearance.muted.opacity(0.85))
          }
        case .queued:
          HStack(spacing: 8) {
            Button("Cancel") {
              if let onCancel {
                onCancel()
              } else {
                cancelOptimisticAgentMessage(opt, slotKey: slotKey)
              }
            }
            .buttonStyle(.plain)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(WorkspaceTheme.muted)
            Text(ago)
              .font(WorkspaceTheme.Typography.dataMono)
              .foregroundStyle(appearance.muted.opacity(0.85))
          }
        case .sent:
          Text(ago)
            .font(WorkspaceTheme.Typography.dataMono)
            .foregroundStyle(appearance.muted.opacity(0.85))
        }
      }
      WorkspaceMarkdownContent(
        blocks: WorkspaceMarkdownParser.parse(opt.text),
        bodyFont: WorkspaceTheme.Typography.chatBody,
        textColor: WorkspaceTheme.ink
      )
      .equatable()
      .textSelection(.enabled)
      if opt.imageCount > 0 {
        Text("\(opt.imageCount) attached image\(opt.imageCount == 1 ? "" : "s")")
          .font(.caption2)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      if case let .failed(reason) = opt.status, !reason.isEmpty {
        Text(reason)
          .font(.caption2)
          .foregroundStyle(WorkspaceTheme.alert)
      }
    }
    .padding(.horizontal, 15)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      appearance.surface,
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(
          {
            switch opt.status {
            case .failed: return WorkspaceTheme.alert.opacity(0.45)
            case .queued: return WorkspaceTheme.caution.opacity(0.35)
            default: return appearance.edge
            }
          }(),
          lineWidth: 0.75
        )
    )
    .opacity(opt.status == .sending ? 0.88 : 1.0)
  }

  private func agentChatMessageRow(
    id: String,
    speaker: String,
    senderNote: String?,
    isOwner: Bool,
    atISO: String?,
    text: String,
    showSpeakerHeader: Bool
  ) -> some View {
    let relativeTime: String? = atISO.flatMap(FleetWatching.parseDate).map {
      FleetThreadSummary.ago($0, now: Date())
    }
    return AgentChatMessageRowView(
      id: id,
      speaker: speaker,
      senderNote: senderNote,
      isOwner: isOwner,
      relativeTime: relativeTime,
      text: text,
      showSpeakerHeader: showSpeakerHeader,
      isExpanded: !isOwner || !Self.isLongUserMessage(text) || expandedUserMessageIDs.contains(id),
      isLongUser: isOwner && Self.isLongUserMessage(text),
      surfaceScheme: appearance.surfaceScheme,
      accentTheme: appearance.accentTheme,
      onToggleExpand: {
        withAnimation(.easeInOut(duration: 0.18)) {
          if expandedUserMessageIDs.contains(id) {
            expandedUserMessageIDs.remove(id)
          } else {
            expandedUserMessageIDs.insert(id)
          }
        }
      },
      onCopy: { copyText(text) }
    )
    .equatable()
  }

  private func sessionCardView(_ session: SupervisorSessionBrief, showProjectTag: Bool) -> some View {
    let isExpanded = expandedThreadKeys.contains(session.id)
    let thread = fleet.thread(session.id)
    let detail = fleet.details[session.id]
    let summary = FleetThreadSummary(thread: thread, detail: detail)
    let openChat = thread?.openChat ?? detail?.openChat
    let group = thread?.watch?.group
    let busy = fleet.threadInFlight.contains(session.id)
    let slotKey = "t:\(session.id)"
    let isRunning = session.state == "running"
    let isPinned = pinnedAgentKeys.contains(session.id)

    return VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x3) {
      HStack(spacing: WorkspaceTheme.Spacing.x2) {
        Button {
          nav.selectedChannel = .agentChat(session.id)
        } label: {
          HStack(spacing: WorkspaceTheme.Spacing.x3) {
            Circle()
              .fill(isRunning ? WorkspaceTheme.live : WorkspaceTheme.muted.opacity(0.4))
              .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 6) {
                Text(session.title)
                  .font(WorkspaceTheme.Typography.body.weight(.semibold))
                  .foregroundStyle(WorkspaceTheme.ink)
                if showProjectTag {
                  Text("#\(session.project)")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(WorkspaceTheme.muted)
                }
                if let sub = thread?.subchannel ?? session.subchannel, !sub.isEmpty {
                  Text("/\(sub.split(separator: "/").last ?? Substring(sub))")
                    .font(.caption2.monospaced())
                    .foregroundStyle(WorkspaceTheme.muted)
                }
              }
              HStack(spacing: 6) {
                if let actor = thread?.actorLabel ?? hierarchyActorLabel(for: session.id), !actor.isEmpty {
                  WorkspaceActorPill(actor: actor)
                }
                if let nextLabel = SupervisorQuietCheckFormatter.badge(nextCheckISO: thread?.nextCheckAt ?? fleet.nextTickAt) {
                  WorkspaceQuietCheckPill(label: nextLabel)
                }
                if let linkedTask = supervisor.tasks.first(where: { $0.sourceMeta?.threadKey == session.id }) {
                  Text("Task · \(linkedTask.title)")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(WorkspaceTheme.live)
                    .lineLimit(1)
                }
              }
              Text([session.state, displayHostLabel(session.host), session.cwd, thread?.prShortRef].compactMap { $0 }.joined(separator: " · "))
                .font(WorkspaceTheme.Typography.dataMono)
                .foregroundStyle(WorkspaceTheme.muted)
                .lineLimit(1)
              if let tLabels = thread?.labels, !tLabels.isEmpty {
                WorkspaceLabelChipsRow(
                  labels: SupervisorBoardLabel.extract(from: tLabels),
                  activeFilters: $activeLabelFilters,
                  fallbackRepo: GitHubPRLink.repo(fromRef: thread?.prRef)
                    ?? GitHubPRLink.repo(fromRef: thread?.prURL)
                    ?? GitHubPRLink.repo(fromRef: detail?.pr?.url)
                    ?? thread?.repo,
                  fallbackPRURL: thread?.prURL ?? detail?.pr?.url
                )
              }
            }
            Spacer()
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        WorkspaceActionButton(small: true) {
          openInspector(.session(session.id))
        } label: {
          Label("Inspect", systemImage: "sidebar.trailing")
        }
        .help("Open in Thread Inspector")

        if let chat = openChat, let btnTitle = FleetChatOpener.buttonTitle(chat) {
          WorkspaceActionButton(small: true) {
            fleet.openChat(chat)
          } label: {
            Text("\(btnTitle) ↗")
          }
        }
        WorkspaceActionButton(small: true) {
          toggleThreadExpand(session.id)
        } label: {
          Label(isExpanded ? "Hide" : "Context", systemImage: isExpanded ? "chevron.up" : "chevron.down")
        }
      }

      if isExpanded {
        WorkspaceHairline(leadingInset: 0)
        FleetThreadLines(summary: summary, showsExcerpt: detail?.conversation == nil)
        FleetConversationList(conversation: detail?.conversation, loading: fleet.detailLoading.contains(session.id))

        HStack(spacing: WorkspaceTheme.Spacing.x2) {
          if group == "push", !summary.muted, summary.pushMessage != nil {
            WorkspaceActionButton(prominent: true, small: true) {
              Task { await fleet.pushNow(session.id) }
            } label: {
              Text("Push now")
            }
            .disabled(busy || thread?.pushing == true)
          }
          WorkspaceActionButton(small: true) {
            Task { summary.muted ? await fleet.unmute(session.id) : await fleet.mute(session.id) }
          } label: {
            Text(summary.muted ? "Unmute" : "Mute 24h")
          }
          .disabled(busy)

          Button("Ask Supervisor") {
            composerText = "Check on \"\(session.title)\" (\(session.id)): "
            if activeChannel.showsSupervisorBottomDock {
              inlineChatOpen = true
              composerFocused = true
            } else {
              nav.selectedChannel = .general
              Task { @MainActor in
                composerFocused = true
              }
            }
          }
          .buttonStyle(.borderless)
          .font(WorkspaceTheme.Typography.caption.weight(.medium))
          .foregroundStyle(WorkspaceTheme.live)

          Spacer()
          if busy { ProgressView().controlSize(.small) }
        }

        if let note = fleet.threadNotes[session.id] {
          FleetNoteRow(note: note) { fleet.clearThreadNote(session.id) }
        }

        directThreadComposer(
          slotKey: slotKey,
          placeholder: "Reply directly to \(session.title)…",
          onRefresh: { Task { await fleet.loadDetail(session.id) } }
        ) { text, payloadImages in
          await fleet.sendWorkspaceThreadReply(threadKey: session.id, message: text, images: payloadImages)
        }
      }
    }
    .padding(.horizontal, WorkspaceTheme.Spacing.x3)
    .padding(.vertical, 9)
    .workspaceCardSurface(cornerRadius: WorkspaceTheme.cardRadius)
    .contextMenu {
      Button("Open Live Chat", systemImage: "bubble.left.and.text.bubble.right") {
        nav.selectedChannel = .agentChat(session.id)
      }
      Button(isPinned ? "Unpin from Sidebar" : "Pin to Sidebar", systemImage: isPinned ? "pin.slash" : "pin") {
        togglePinAgent(session.id)
      }
      Button("Move to Project / Theme…", systemImage: "folder.badge.gearshape") {
        organizeProjectDraft = session.project == "general" ? "" : session.project
        organizeThemeDraft = session.theme == "General" ? "" : session.theme
        organizingSessionKey = session.id
      }
      if !projectChannels.isEmpty {
        Menu("Quick Move to Project") {
          ForEach(projectChannels) { ch in
            let targetProj = projectName(for: ch)
            Button("# \(targetProj)") {
              Task { _ = await fleet.organizeThread(key: session.id, project: targetProj, theme: nil) }
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private func directThreadComposer(
    slotKey: String,
    placeholder: String,
    onRefresh: (() -> Void)?,
    onSubmitReply: @escaping (String, [[String: Any]]) async -> FleetNote
  ) -> some View {
    let draft = Binding<String>(
      get: { threadReplyText[slotKey] ?? "" },
      set: { threadReplyText[slotKey] = $0 }
    )
    let attached = threadReplyImages[slotKey] ?? []
    let queued = threadReplyQueues[slotKey] ?? []
    let isBusy = threadReplyBusy.contains(slotKey)
    let hasTextOrPhoto = !(threadReplyText[slotKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attached.isEmpty

    VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
      if let note = threadReplyFeedback[slotKey] {
        FleetNoteRow(note: note) { threadReplyFeedback[slotKey] = nil }
      }
      if !queued.isEmpty {
        queuedMessagesTray(
          items: queued,
          onEdit: { id in
            guard var list = threadReplyQueues[slotKey],
                  let idx = list.firstIndex(where: { $0.id == id }) else { return }
            let popped = list.remove(at: idx)
            threadReplyQueues[slotKey] = list.isEmpty ? nil : list
            if var opts = optimisticAgentMessages[slotKey] {
              opts.removeAll { $0.id == id }
              optimisticAgentMessages[slotKey] = opts.isEmpty ? nil : opts
            }
            if (threadReplyText[slotKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              threadReplyText[slotKey] = popped.text
            } else {
              threadReplyText[slotKey] = (threadReplyText[slotKey] ?? "") + "\n" + popped.text
            }
            if !popped.attachments.isEmpty {
              appendAttachments(popped.attachments, to: &threadReplyImages[slotKey, default: []])
            }
            focusedThreadSlot = slotKey
          },
          onRemove: { id in
            guard var list = threadReplyQueues[slotKey] else { return }
            list.removeAll { $0.id == id }
            threadReplyQueues[slotKey] = list.isEmpty ? nil : list
            if var opts = optimisticAgentMessages[slotKey] {
              opts.removeAll { $0.id == id }
              optimisticAgentMessages[slotKey] = opts.isEmpty ? nil : opts
            }
          }
        )
      }
      if !attached.isEmpty {
        attachmentStrip(attached) { removeId in
          threadReplyImages[slotKey] = (threadReplyImages[slotKey] ?? []).filter { $0.id != removeId }
        }
      }
      HStack(alignment: .center, spacing: 8) {
        let attachPopoverBinding = Binding<Bool>(
          get: { threadAttachPopoverSlot == slotKey },
          set: { threadAttachPopoverSlot = $0 ? slotKey : nil }
        )
        Button {
          threadAttachPopoverSlot = (threadAttachPopoverSlot == slotKey) ? nil : slotKey
        } label: {
          Image(systemName: "plus")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(attached.isEmpty ? WorkspaceTheme.ink.opacity(0.75) : WorkspaceTheme.live)
            .frame(width: 28, height: 28)
            .background(
              (attached.isEmpty ? WorkspaceTheme.muted : WorkspaceTheme.live).opacity(0.14),
              in: Circle()
            )
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(attached.count >= WorkspaceImageAttachment.maxAttachments)
        .help("Attach or paste up to \(WorkspaceImageAttachment.maxAttachments) images")
        .popover(isPresented: attachPopoverBinding, arrowEdge: .top) {
          VStack(alignment: .leading, spacing: 4) {
            Button {
              threadAttachPopoverSlot = nil
              let picked = WorkspaceImageAttachment.pickImages(limit: max(1, WorkspaceImageAttachment.maxAttachments - attached.count))
              appendAttachments(picked, to: &threadReplyImages[slotKey, default: []])
            } label: {
              Label("Photo or Screenshot…", systemImage: "photo.on.rectangle")
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
            }
            .buttonStyle(.plain)

            Button {
              threadAttachPopoverSlot = nil
              let pasted = WorkspaceImageAttachment.fromPasteboard(limit: max(1, WorkspaceImageAttachment.maxAttachments - attached.count))
              if pasted.isEmpty {
                threadReplyFeedback[slotKey] = FleetNote(text: "Clipboard doesn't have an image.", isError: true)
              } else {
                threadReplyFeedback[slotKey] = nil
                appendAttachments(pasted, to: &threadReplyImages[slotKey, default: []])
              }
            } label: {
              Label("Paste Image from Clipboard", systemImage: "doc.on.clipboard")
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
            }
            .buttonStyle(.plain)
          }
          .padding(6)
          .frame(width: 230)
        }

        TextField(placeholder, text: draft, axis: .vertical)
          .shiftReturnInsertsNewline()
          .textFieldStyle(.plain)
          .font(WorkspaceTheme.Typography.secondary)
          .lineLimit(1...4)
          .focused($focusedThreadSlot, equals: slotKey)
          .onChange(of: draft.wrappedValue) { _, newValue in
            let remaining = max(0, WorkspaceImageAttachment.maxAttachments - (threadReplyImages[slotKey]?.count ?? 0))
            guard remaining > 0 else { return }
            let extracted = WorkspaceImageAttachment.extractInlineLocalImages(from: newValue, limit: remaining)
            if !extracted.attachments.isEmpty {
              threadReplyText[slotKey] = extracted.cleanedText
              appendAttachments(extracted.attachments, to: &threadReplyImages[slotKey, default: []])
              threadReplyFeedback[slotKey] = nil
            }
          }
          .onSubmit {
            sendDirectReply(slotKey: slotKey, onSubmitReply: onSubmitReply)
          }

        if let onRefresh {
          Button {
            onRefresh()
          } label: {
            Image(systemName: "arrow.clockwise")
              .font(.caption)
              .foregroundStyle(WorkspaceTheme.muted)
          }
          .buttonStyle(.plain)
          .help("Reload thread transcript")
        }

        let isDictatingHere = dictation.activeSlotKey == slotKey
        Button {
          if !isDictatingHere && SupervisorOnCall.shared.enabled && !SupervisorOnCall.shared.muted {
            SupervisorOnCall.shared.pause("Paused while dictating to chat.")
          }
          dictation.toggle(slotKey: slotKey, currentText: { threadReplyText[slotKey] ?? "" }) { updated in
            threadReplyText[slotKey] = updated
          }
        } label: {
          Image(systemName: isDictatingHere ? "stop.fill" : "mic")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(isDictatingHere ? WorkspaceTheme.alert : WorkspaceTheme.muted)
            .frame(width: 24, height: 24)
            .background(
              isDictatingHere ? WorkspaceTheme.alert.opacity(0.16) : Color.clear,
              in: Circle()
            )
        }
        .buttonStyle(.plain)
        .disabled(isDictatingHere && dictation.isFinishing)
        .help(isDictatingHere ? (dictation.isFinishing ? "Finishing dictation…" : "Stop dictation") : "Dictate message")
        .accessibilityLabel(isDictatingHere ? "Stop dictation" : "Dictate message")

        Button {
          sendDirectReply(slotKey: slotKey, onSubmitReply: onSubmitReply)
        } label: {
          if isBusy && !hasTextOrPhoto {
            ProgressView().controlSize(.small)
              .frame(width: 26, height: 26)
          } else {
            Image(systemName: "arrow.up")
              .font(.system(size: 12, weight: .bold))
              .foregroundStyle(hasTextOrPhoto ? appearance.accentForeground : appearance.muted)
              .frame(width: 26, height: 26)
              .background(
                hasTextOrPhoto ? appearance.accent : appearance.surfaceActive,
                in: Circle()
              )
          }
        }
        .buttonStyle(.plain)
        .disabled(!hasTextOrPhoto || (isDictatingHere && dictation.isFinishing))
        .help(isBusy ? "Queue next reply" : "Send reply")
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .workspaceGlassCapsule(cornerRadius: 18, focused: focusedThreadSlot == slotKey)
      .onDrop(of: [.fileURL, .image], isTargeted: nil) { providers in
        Task {
          let currentCount = await MainActor.run { threadReplyImages[slotKey]?.count ?? 0 }
          let dropped = await WorkspaceImageAttachment.fromDropProviders(
            providers,
            limit: max(1, WorkspaceImageAttachment.maxAttachments - currentCount)
          )
          await MainActor.run {
            if !dropped.isEmpty {
              threadReplyFeedback[slotKey] = nil
              appendAttachments(dropped, to: &threadReplyImages[slotKey, default: []])
            }
          }
        }
        return true
      }
    }
  }

  private func sendDirectReply(
    slotKey: String,
    onSubmitReply: @escaping (String, [[String: Any]]) async -> FleetNote
  ) {
    if dictation.activeSlotKey == slotKey {
      guard !dictation.isFinishing else { return }
      dictation.stop()
    }
    var rawText = threadReplyText[slotKey] ?? ""
    var imgs = threadReplyImages[slotKey] ?? []
    let extracted = WorkspaceImageAttachment.extractInlineLocalImages(from: rawText, limit: max(0, WorkspaceImageAttachment.maxAttachments - imgs.count))
    if !extracted.attachments.isEmpty {
      rawText = extracted.cleanedText
      appendAttachments(extracted.attachments, to: &imgs)
    }
    let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty || !imgs.isEmpty else { return }
    let effectiveText = text.isEmpty ? "Please inspect the attached image(s)." : text
    threadReplyText[slotKey] = ""
    threadReplyImages[slotKey] = []
    threadReplyFeedback[slotKey] = nil

    let optId = "tq-\(UUID().uuidString)"
    let now = Date()
    let nowISO = CachedISO8601Parser.format(now)
    lastAgentSendAt[slotKey] = now

    if threadReplyBusy.contains(slotKey) {
      threadReplyQueues[slotKey, default: []].append(
        QueuedSupervisorMessage(id: optId, text: effectiveText, focusedCardId: nil, attachments: imgs)
      )
      optimisticAgentMessages[slotKey, default: []].append(
        OptimisticAgentMessage(
          id: optId,
          text: effectiveText,
          atISO: nowISO,
          sentAt: now,
          imageCount: imgs.count,
          status: .queued("Queued behind send in flight")
        )
      )
      return
    }

    optimisticAgentMessages[slotKey, default: []].append(
      OptimisticAgentMessage(
        id: optId,
        text: effectiveText,
        atISO: nowISO,
        sentAt: now,
        imageCount: imgs.count,
        status: .sending
      )
    )

    threadReplyBusy.insert(slotKey)
    let taskToken = UUID()
    threadReplyTaskTokens[slotKey] = taskToken
    threadReplyTasks[slotKey] = Task {
      defer {
        if threadReplyTaskTokens[slotKey] == taskToken {
          threadReplyBusy.remove(slotKey)
          threadReplyTasks[slotKey] = nil
          threadReplyTaskTokens[slotKey] = nil
        }
      }
      var currentId = optId
      var currentText = effectiveText
      var currentImgs = imgs
      var isInitial = true
      while !Task.isCancelled {
        if let idx = optimisticAgentMessages[slotKey]?.firstIndex(where: { $0.id == currentId }) {
          optimisticAgentMessages[slotKey]?[idx].status = .sending
        }
        let note = await onSubmitReply(currentText, currentImgs.map(\.fleetPayload))
        guard !Task.isCancelled else { break }
        threadReplyFeedback[slotKey] = note
        lastAgentSendAt[slotKey] = Date()
        let nextStatus = AgentChatOptimisticReconciler.classifyNote(note)
        if let idx = optimisticAgentMessages[slotKey]?.firstIndex(where: { $0.id == currentId }) {
          optimisticAgentMessages[slotKey]?[idx].status = nextStatus
        }
        if isInitial, note.isError {
          if (threadReplyText[slotKey] ?? "").isEmpty { threadReplyText[slotKey] = currentText }
          if (threadReplyImages[slotKey] ?? []).isEmpty && !currentImgs.isEmpty { threadReplyImages[slotKey] = currentImgs }
        }
        isInitial = false
        guard var queue = threadReplyQueues[slotKey], !queue.isEmpty else { break }
        let next = queue.removeFirst()
        threadReplyQueues[slotKey] = queue.isEmpty ? nil : queue
        currentId = next.id
        currentText = next.text
        currentImgs = next.attachments
      }
    }
  }

  @ViewBuilder
  private func queuedMessagesTray(
    items: [QueuedSupervisorMessage],
    onEdit: @escaping (String) -> Void,
    onRemove: @escaping (String) -> Void
  ) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("Queued (\(items.count))")
        .font(.caption2.weight(.semibold))
        .foregroundStyle(WorkspaceTheme.muted)
      ForEach(items) { item in
        HStack(spacing: 8) {
          Image(systemName: "clock")
            .font(.caption2)
            .foregroundStyle(WorkspaceTheme.live)
          Text(item.text)
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(WorkspaceTheme.ink)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
          if !item.attachments.isEmpty {
            Text("\(item.attachments.count) img")
              .font(.caption2)
              .foregroundStyle(WorkspaceTheme.muted)
          }
          Button("Edit") { onEdit(item.id) }
            .buttonStyle(.borderless)
            .font(.caption2.weight(.medium))
            .foregroundStyle(WorkspaceTheme.live)
          Button { onRemove(item.id) } label: {
            Image(systemName: "xmark")
              .font(.caption2.weight(.semibold))
              .foregroundStyle(WorkspaceTheme.muted)
          }
          .buttonStyle(.plain)
          .help("Remove from queue")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(WorkspaceTheme.surfaceFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }
    }
  }

  // MARK: - Shared Supervisor Messages (DESIGN.md Alignment + Markdown)

  @ViewBuilder
  private func supervisorMessagesView(_ messages: [SyncedSupervisorMessage]) -> some View {
    let feedMessages = trimmedQuery.isEmpty
      ? messages
      : messages.filter { $0.inThreadOnly != true && $0.threadDetail != true }
    let lastAssistantId = feedMessages.last(where: { $0.role != "user" })?.id
    let threadIndex = supervisor.threadIndex
    let allMessages = supervisor.messages
    let messageIndexById = supervisor.cachedMessageIndexById
    let pendingApprovalCodes = cachedPendingApprovalCodes
    let hasDraftSpans = !supervisor.draftReplySpans.isEmpty
    let isSending = supervisor.isSending
    let isUpdatingBudget = supervisor.isUpdatingBudget
    let usesCodexPlan = supervisor.usesCodexPlan
    let budgetExceeded = supervisor.budgetStatus?.isExceeded == true
    let budgetSpentUsd = supervisor.budgetStatus?.spentUsd
    let budgetEffectiveLimit = supervisor.budgetStatus?.effectiveLimit
    let surfaceScheme = appearance.surfaceScheme
    let accentTheme = appearance.accentTheme
    let messagesRevision = supervisor.messagesRevision
    let fleetStateRevision = fleet.stateRevision
    ForEach(feedMessages) { msg in
      let isHighlighted = highlightedMessageID == msg.id
      let showsActions = msg.id == lastAssistantId && !isSending
      let fingerprint = SupervisorFeedRowFingerprint(
        message: msg,
        isHighlighted: isHighlighted,
        showsActions: showsActions,
        hasDraftSpans: hasDraftSpans,
        isSending: isSending,
        isUpdatingBudget: isUpdatingBudget,
        isExpandedUser: expandedUserMessageIDs.contains(msg.id),
        isExpandedTrace: expandedMessageTraces.contains(msg.id),
        surfaceScheme: surfaceScheme,
        accentTheme: accentTheme,
        messagesRevision: messagesRevision,
        pendingApprovalCodes: pendingApprovalCodes,
        fleetStateRevision: fleetStateRevision,
        usesCodexPlan: usesCodexPlan,
        budgetExceeded: budgetExceeded,
        budgetSpentUsd: budgetSpentUsd,
        budgetEffectiveLimit: budgetEffectiveLimit
      )
      SupervisorEquatableFeedRow(fingerprint: fingerprint) {
        let retryPrompt = (msg.isFailedTurn || msg.isBudgetError)
          ? SyncedSupervisorMessage.triggeringPrompt(for: msg, in: allMessages)
          : nil
        Group {
          if msg.role == "user" {
            userBubbleRow(msg, threadIndex: threadIndex)
          } else {
            assistantDocumentRow(
              msg,
              showsActions: showsActions,
              retryPrompt: retryPrompt,
              threadIndex: threadIndex,
              messageIndex: messageIndexById[msg.id] ?? allMessages.count,
              pendingApprovalCodes: pendingApprovalCodes
            )
          }
        }
        .padding(isHighlighted ? 6 : 0)
        .background(
          isHighlighted ? appearance.accentSoft : Color.clear,
          in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .strokeBorder(isHighlighted ? appearance.accent.opacity(0.55) : Color.clear, lineWidth: 1)
        )
      }
      .equatable()
      .id(SupervisorChatPulseCalculator.messageScrollAnchorID(for: msg.id))
    }

    // Keep live streaming Markdown OUTSIDE the 1 Hz TimelineView so the
    // streaming document does not re-parse and re-layout every second when
    // no new tokens arrived.
    if supervisor.isSending, let liveText = supervisor.liveReplyText {
      WorkspaceMarkdownContent(blocks: WorkspaceMarkdownParser.parse(liveText))
        .equatable()
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // Where the current turn stands, from main's own record of it
    // (whichever device sent it, streaming here or not) and this Mac's
    // send: working / slow / stalled / waiting / reconnecting / offline.
    // Only mount the 1 Hz TimelineView when a send or hub turn is active so
    // idle sessions incur zero per-second SwiftUI layout wakeups.
    if SupervisorTimelineGating.shouldTickTurnStatus(
      isSending: supervisor.isSending,
      turnStatusActive: supervisor.turnStatus(now: Date()).isActive
    ) {
      TimelineView(.periodic(from: .now, by: 1)) { context in
        let status = supervisor.turnStatus(now: context.date)
        if supervisor.isSending || status.isActive {
          VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
            if status.isActive {
              SupervisorTurnStatusRow(status: status)
            } else {
              HStack(spacing: 8) {
                ProgressView()
                  .controlSize(.small)
                Text(sendingStageLabel)
                  .font(WorkspaceTheme.Typography.caption)
                  .foregroundStyle(WorkspaceTheme.muted)
              }
            }
            if !supervisor.liveTurnSteps.isEmpty {
              liveWorkTracePill(steps: supervisor.liveTurnSteps, now: context.date)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
    }
  }

  private func focusedThreadDictationSlot(_ rootID: String) -> String { "supervisor-thread:\(rootID)" }

  private func saveFocusedThreadDraft() {
    guard let rootID = focusedThreadRootID else { return }
    if dictation.activeSlotKey == focusedThreadDictationSlot(rootID) { dictation.stop() }
    focusedThreadDrafts[rootID] = threadOverlayComposerText.isEmpty ? nil : threadOverlayComposerText
  }

  private func openFocusedThread(rootId: String) {
    guard focusedThreadRootID != rootId else { return }
    saveFocusedThreadDraft()
    withAnimation(.spring(duration: 0.22)) {
      focusedThreadRootID = rootId
    }
    threadOverlayComposerText = focusedThreadDrafts[rootId] ?? ""
    Task { @MainActor in
      threadOverlayComposerFocused = true
    }
    Task {
      await supervisor.fetchThreadMessages(rootId: rootId)
    }
  }

  private func closeFocusedThread() {
    saveFocusedThreadDraft()
    withAnimation(.easeOut(duration: 0.16)) {
      focusedThreadRootID = nil
    }
    threadOverlayComposerText = ""
  }

  @ViewBuilder
  private func replyReferencePill(quoted: String, isParallel: Bool = false, rootId: String) -> some View {
    Button {
      openFocusedThread(rootId: rootId)
    } label: {
      HStack(spacing: 5) {
        if isParallel {
          Image(systemName: "arrow.triangle.branch")
            .font(.system(size: 10, weight: .semibold))
        }
        Text("\u{21B3} \"\(quoted)\"")
          .font(.caption2.weight(.medium))
          .lineLimit(1)
          .truncationMode(.tail)
      }
      .foregroundStyle(isParallel ? WorkspaceTheme.live : appearance.inkSecondary)
      .padding(.horizontal, 8)
      .padding(.vertical, 3)
      .background(
        (isParallel ? WorkspaceTheme.live.opacity(0.10) : appearance.surfaceActive),
        in: Capsule()
      )
      .overlay(
        Capsule().strokeBorder(
          isParallel ? WorkspaceTheme.live.opacity(0.25) : appearance.edge,
          lineWidth: 0.5
        )
      )
    }
    .buttonStyle(.plain)
    .help("Open focused thread")
  }

  @ViewBuilder
  private func threadReplyCountPill(count: Int, rootId: String, isDetailOnly: Bool = false, latestPreview: String? = nil) -> some View {
    Button {
      openFocusedThread(rootId: rootId)
    } label: {
      HStack(spacing: 5) {
        Image(systemName: isDetailOnly ? "text.alignleft" : "bubble.left.and.bubble.right")
          .font(.system(size: 9.5, weight: .semibold))
        Text(isDetailOnly ? "More context \u{203A}" : "\(count) \(count == 1 ? "reply" : "replies")")
          .font(.caption2.weight(.semibold))
        if !isDetailOnly, let latestPreview, !latestPreview.isEmpty {
          Text("· \(latestPreview) \u{203A}")
            .font(.caption2)
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
            .truncationMode(.tail)
        } else if !isDetailOnly {
          Text("\u{203A}")
            .font(.caption2.weight(.semibold))
        }
      }
      .foregroundStyle(appearance.accent)
      .padding(.horizontal, 8)
      .padding(.vertical, 3)
      .background(appearance.accentSoft, in: Capsule())
      .overlay(Capsule().strokeBorder(appearance.accentBorder, lineWidth: 0.5))
    }
    .buttonStyle(.plain)
    .help(isDetailOnly ? "Open full supporting context in thread" : "View all \(count) \(count == 1 ? "reply" : "replies") in focused thread")
  }

  private func userBubbleRow(_ msg: SyncedSupervisorMessage, threadIndex: SupervisorThreadIndex) -> some View {
    let messagePreview = Self.compactReplyPreview(ScheduledMessageDisplay.label(msg.text) ?? msg.text)
    let isReply = msg.replyToMessageId != nil || msg.replyToText != nil || msg.autoLinkedThread == true
    let quotedSnippet = isReply ? (threadIndex.quotedPreview(for: msg) ?? msg.replyToText ?? msg.threadTitle) : nil
    let parentRootId = isReply ? (threadIndex.parentThreadRootId(for: msg) ?? msg.threadRootId ?? msg.replyToMessageId ?? msg.id) : nil
    let repliesCount = threadIndex.effectiveReplyCount(for: msg)
    let detailOnly = threadIndex.hasDetailOnlyReply(for: msg)
    let latestPreview = threadIndex.latestReplyPreview(for: msg)

    return VStack(alignment: .trailing, spacing: WorkspaceTheme.Spacing.x1) {
      if let src = msg.sourceName?.trimmingCharacters(in: .whitespacesAndNewlines),
         !src.isEmpty,
         src.caseInsensitiveCompare("Mac") != .orderedSame {
        Text("From \(src)")
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      if let spans = msg.replySpans, !spans.isEmpty {
        VStack(alignment: .trailing, spacing: 3) {
          ForEach(spans) { span in
            Button {
              triggerSupervisorMessageJump(
                resolvedId: span.messageId,
                targetMsg: supervisorMessage(matching: span.messageId)
              )
            } label: {
              HStack(spacing: 4) {
                Image(systemName: "arrowshape.turn.up.left.fill")
                  .font(.system(size: 9.5, weight: .semibold))
                Text(ReplySpan.queuePreviewLabel(spans: [span], fallbackText: ""))
                  .font(WorkspaceTheme.Typography.caption.weight(.medium))
                  .lineLimit(1)
              }
              .foregroundStyle(appearance.accent)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(appearance.surface, in: Capsule())
              .overlay(Capsule().strokeBorder(appearance.accentBorder, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
          }
        }
      } else if let quotedSnippet, !quotedSnippet.isEmpty, let parentRootId {
        replyReferencePill(quoted: quotedSnippet, rootId: parentRootId)
      }
      let thumbs = msg.thumbnailImageData
      if !thumbs.isEmpty {
        HStack(spacing: 8) {
          ForEach(Array(thumbs.enumerated()), id: \.offset) { idx, data in
            if let nsImg = WorkspaceThumbnailCache.shared.image(for: data, key: "\(msg.id)-\(idx)") {
              Image(nsImage: nsImg)
                .resizable()
                .scaledToFill()
                .frame(width: 88, height: 88)
                .clipShape(RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous))
                .overlay(
                  RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous)
                    .strokeBorder(WorkspaceTheme.edge, lineWidth: 0.75)
                )
            }
          }
        }
      }
      let rawUserText = ScheduledMessageDisplay.label(msg.text) ?? msg.text
      let isLegacyBrief = Self.isLegacyBriefRubricPrompt(rawUserText)
      let isBriefExpanded = !isLegacyBrief || expandedUserMessageIDs.contains(msg.id)
      let bubbleText = isBriefExpanded ? rawUserText : Self.collapsedUserPreview(rawUserText)
      VStack(alignment: .leading, spacing: 6) {
        Text(bubbleText)
          .font(WorkspaceTheme.Typography.chatBody)
          .foregroundStyle(WorkspaceTheme.ink)
          .textSelection(.enabled)
        if isLegacyBrief {
          Button {
            withAnimation(.easeInOut(duration: 0.18)) {
              if expandedUserMessageIDs.contains(msg.id) {
                expandedUserMessageIDs.remove(msg.id)
              } else {
                expandedUserMessageIDs.insert(msg.id)
              }
            }
          } label: {
            HStack(spacing: 4) {
              Text(isBriefExpanded ? "Show less" : "Show more")
              Image(systemName: isBriefExpanded ? "chevron.up" : "chevron.down")
                .font(.system(size: 9.5, weight: .semibold))
            }
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(appearance.inkSecondary)
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.horizontal, WorkspaceTheme.Spacing.x4)
        .padding(.vertical, WorkspaceTheme.Spacing.x3)
        .background(
          WorkspaceTheme.surfaceFill,
          in: RoundedRectangle(cornerRadius: WorkspaceTheme.bubbleRadius, style: .continuous)
        )
        .frame(maxWidth: 520, alignment: .trailing)
        .contextMenu {
          Button("Reply to this message") {
            composerReplyTarget = .message(id: msg.id, preview: messagePreview)
            composerMode = .chat
            composerFocused = true
          }
          Button(repliesCount > 0 ? "Open thread (\(repliesCount))" : "Open in thread") {
            openFocusedThread(rootId: msg.id)
          }
          Button("Copy") { copyText(msg.text) }
        }
      HStack(spacing: 10) {
        if repliesCount > 0 {
          threadReplyCountPill(count: repliesCount, rootId: msg.id, isDetailOnly: detailOnly, latestPreview: latestPreview)
        }
        Button {
          composerReplyTarget = .message(id: msg.id, preview: messagePreview)
          composerMode = .chat
          composerFocused = true
        } label: {
          Label("Reply", systemImage: "arrowshape.turn.up.left")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(appearance.muted)
        }
        .buttonStyle(.plain)
        .help("Reply targeting this message")
      }
    }
    .frame(maxWidth: .infinity, alignment: .trailing)
  }

  private var activeChatDecisionCards: [SyncedDecisionCard] {
    SupervisorChatDecisionResolver.activeDecisionCards(
      in: supervisor.messages,
      pendingApprovals: cachedChatPulse.pendingApprovals
    )
  }

  private static func extractApprovalCode(from text: String) -> String? {
    ApprovalCodeParser.extractFirstCode(from: text)
  }

  private func assistantDocumentRow(
    _ msg: SyncedSupervisorMessage,
    showsActions: Bool,
    retryPrompt: String? = nil,
    threadIndex: SupervisorThreadIndex,
    messageIndex: Int? = nil,
    pendingApprovalCodes: Set<String>? = nil
  ) -> some View {
    let dispatchedAgents = SupervisorDispatchedAgentResolver.resolve(
      for: msg,
      threads: fleet.threads,
      threadsByKey: cachedThreadsByKey
    )
    let messagePreview = Self.compactReplyPreview(msg.text)
    let isReply = msg.replyToMessageId != nil || msg.replyToText != nil || msg.autoLinkedThread == true
    let quotedSnippet = isReply ? (threadIndex.quotedPreview(for: msg) ?? msg.replyToText ?? msg.threadTitle) : nil
    let parentRootId = isReply ? (threadIndex.parentThreadRootId(for: msg) ?? msg.threadRootId ?? msg.replyToMessageId ?? msg.id) : nil
    let repliesCount = threadIndex.effectiveReplyCount(for: msg)
    let detailOnly = threadIndex.hasDetailOnlyReply(for: msg)
    let latestPreview = threadIndex.latestReplyPreview(for: msg)

    return VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
      if let quotedSnippet, !quotedSnippet.isEmpty, let parentRootId {
        replyReferencePill(quoted: quotedSnippet, isParallel: msg.parallelLane == true, rootId: parentRootId)
      }
      if let tools = msg.tools, !tools.isEmpty {
        persistedWorkTracePill(messageId: msg.id, tools: tools)
      }
      let quotableBlocks = WorkspaceMarkdownReplyBlocks.parse(msg.text)
      if !msg.id.isEmpty && quotableBlocks.count > 1 {
        MacQuotableMessageBlocksView(
          messageId: msg.id,
          blocks: quotableBlocks,
          hasDraftSpans: !supervisor.draftReplySpans.isEmpty,
          surfaceScheme: appearance.surfaceScheme,
          accentTheme: appearance.accentTheme,
          onReplyBlock: { block in
            supervisor.addReplySpan(ReplySpan(
              messageId: msg.id,
              blockPath: block.blockPath,
              itemNumber: block.itemNumber,
              text: block.text
            ))
            composerFocused = true
          }
        )
        .equatable()
      } else {
        let parsedBlocks = WorkspaceMarkdownParser.parse(msg.text)
        WorkspaceMarkdownContent(blocks: parsedBlocks)
          .equatable()
      }

      if let mediaItems = msg.media, !mediaItems.isEmpty {
        let inlineURLs = WorkspaceMarkdownParser.extractImageURLs(from: msg.text)
        let extraVisuals = mediaItems
          .map(\.asInlineVisual)
          .filter { $0.deduplicationURLKeys.isDisjoint(with: inlineURLs) }
        if !extraVisuals.isEmpty {
          InlineVisualGalleryView(items: extraVisuals)
            .padding(.top, 2)
        }
      }

      let pendingCodes = pendingApprovalCodes ?? Set(cachedChatPulse.pendingApprovals.map(\.code))
      if let cards = msg.decisionCards, !cards.isEmpty {
        let msgIndex = messageIndex ?? supervisor.messages.firstIndex(where: { $0.id == msg.id }) ?? supervisor.messages.count
        let resolvedCards = cards.map { card in
          SupervisorChatDecisionResolver.resolvedCard(
            card,
            afterMessageIndex: msgIndex,
            in: supervisor.messages,
            pendingCodes: pendingCodes
          )
        }
        VStack(alignment: .leading, spacing: 8) {
          ForEach(resolvedCards) { card in
            InlineDecisionCardView(
              card: card,
              onSelectOption: { reply in
                Task { _ = await supervisor.sendMessage(reply) }
              },
              onSendSecret: { tk, env in
                secretHandoffTargetKey = tk
                secretHandoffEnvName = env
                showSecretHandoffSheet = true
              },
              onInspectThread: { tk in
                nav.selectedChannel = .agentChat(tk)
              },
              onOpenInInbox: { qid in
                nav.selectedChannel = .needsYou
                if let qid, !qid.isEmpty {
                  inboxSelection = .question(qid)
                }
              }
            )
          }
        }
        .padding(.top, 2)
      }

      if !dispatchedAgents.isEmpty {
        VStack(alignment: .leading, spacing: 5) {
          ForEach(dispatchedAgents) { agent in
            inlineDispatchedAgentStrip(agent)
          }
        }
        .padding(.top, 2)
      }

      let approvalItems = ApprovalCodeParser.extractAll(from: msg.text)
      let coveredCardCodes = WorkspaceMarkdownSectionGrouper.coveredApprovalCodes(from: msg.decisionCards ?? [])
      let uncoveredApprovalItems = approvalItems.filter { !coveredCardCodes.contains($0.code) }
      let hasActiveApprovalInMsg = showsActions || approvalItems.contains(where: { pendingCodes.contains($0.code) })
      let shouldShowBulkRow = approvalItems.count > 1
      if hasActiveApprovalInMsg && !approvalItems.isEmpty && (shouldShowBulkRow || !uncoveredApprovalItems.isEmpty) {
        VStack(alignment: .leading, spacing: 6) {
          if shouldShowBulkRow {
            HStack(spacing: 8) {
              WorkspaceActionButton(prominent: true, small: true) {
                Task { _ = await supervisor.sendMessage(ApprovalCodeParser.approveAllCommand(for: approvalItems)) }
              } label: {
                Label("Approve all (\(approvalItems.count))", systemImage: "checkmark.circle.fill")
              }
              WorkspaceActionButton(small: true) {
                Task { _ = await supervisor.sendMessage(ApprovalCodeParser.cancelAllCommand(for: approvalItems)) }
              } label: {
                Text("Cancel all")
              }
            }
          }
          ForEach(uncoveredApprovalItems) { item in
            HStack(spacing: 8) {
              WorkspaceActionButton(prominent: approvalItems.count == 1, small: true) {
                Task { _ = await supervisor.sendMessage("yes \(item.code)") }
              } label: {
                Label(item.approveTitle, systemImage: "checkmark.circle.fill")
                  .lineLimit(1)
              }
              WorkspaceActionButton(small: true) {
                Task { _ = await supervisor.sendMessage("no \(item.code)") }
              } label: {
                Text(approvalItems.count == 1 ? "Cancel" : "Cancel \(item.code)")
              }
            }
          }
        }
        .padding(.top, 2)
      }

      let showInlineBudgetRecovery = !supervisor.usesCodexPlan && (
        msg.isBudgetError || (msg.isFailedTurn && supervisor.budgetStatus?.isExceeded == true)
      )

      if showInlineBudgetRecovery {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 6) {
            Image(systemName: "dollarsign.circle.fill")
              .font(.system(size: 12))
              .foregroundStyle(WorkspaceTheme.alert)
            if let b = supervisor.budgetStatus {
              Text(String(format: "Daily budget reached ($%.2f / $%.2f)", b.spentUsd, b.effectiveLimit))
                .font(WorkspaceTheme.Typography.caption.weight(.semibold))
                .foregroundStyle(appearance.ink)
            } else {
              Text("Daily budget reached — add room for today or raise your daily limit to retry.")
                .font(WorkspaceTheme.Typography.caption.weight(.semibold))
                .foregroundStyle(appearance.ink)
            }
          }
          HStack(spacing: 8) {
            WorkspaceActionButton(prominent: true, small: true) {
              Task {
                let ok = await supervisor.updateBudget(addUsdToday: 10)
                if ok, let retryPrompt {
                  _ = await supervisor.sendMessage(retryPrompt)
                }
              }
            } label: {
              Text("+$10 & Retry")
            }
            .disabled(supervisor.isUpdatingBudget || supervisor.isSending)

            WorkspaceActionButton(prominent: false, small: true) {
              Task {
                let ok = await supervisor.updateBudget(addUsdToday: 25)
                if ok, let retryPrompt {
                  _ = await supervisor.sendMessage(retryPrompt)
                }
              }
            } label: {
              Text("+$25 & Retry")
            }
            .disabled(supervisor.isUpdatingBudget || supervisor.isSending)

            WorkspaceActionButton(prominent: false, small: true) {
              Task {
                let ok = await supervisor.updateBudget(dailyUsdLimit: 50)
                if ok, let retryPrompt {
                  _ = await supervisor.sendMessage(retryPrompt)
                }
              }
            } label: {
              Text("Set $50/day & Retry")
            }
            .disabled(supervisor.isUpdatingBudget || supervisor.isSending)

            if let retryPrompt {
              WorkspaceActionButton(prominent: false, small: true) {
                Task { _ = await supervisor.sendMessage(retryPrompt) }
              } label: {
                Label("Retry", systemImage: "arrow.clockwise")
              }
              .disabled(supervisor.isUpdatingBudget || supervisor.isSending)
            }
          }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 9, style: .continuous)
            .strokeBorder(WorkspaceTheme.alert.opacity(0.32), lineWidth: 0.75)
        )
        .padding(.top, 3)
      }

      HStack(spacing: 12) {
        if msg.isFailedTurn && !showInlineBudgetRecovery, let retryPrompt {
          Button {
            Task { _ = await supervisor.sendMessage(retryPrompt) }
          } label: {
            Label("Retry", systemImage: "arrow.clockwise")
              .font(WorkspaceTheme.Typography.caption.weight(.semibold))
              .foregroundStyle(appearance.accent)
          }
          .buttonStyle(.plain)
          .disabled(supervisor.isSending)
          .help("Retry this request")
        }

        Button {
          composerReplyTarget = .message(id: msg.id, preview: messagePreview)
          composerMode = .chat
          composerFocused = true
        } label: {
          Label("Reply", systemImage: "arrowshape.turn.up.left")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(appearance.muted)
        }
        .buttonStyle(.plain)
        .help("Reply targeting this Supervisor message")

        if repliesCount > 0 {
          threadReplyCountPill(count: repliesCount, rootId: msg.id, isDetailOnly: detailOnly, latestPreview: latestPreview)
        }

        if showsActions {
          Button {
            copyText(msg.text)
          } label: {
            Label("Copy", systemImage: "doc.on.doc")
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(appearance.muted)
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.top, 2)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .contextMenu {
      if msg.isFailedTurn, let retryPrompt {
        Button("Retry") {
          Task { _ = await supervisor.sendMessage(retryPrompt) }
        }
      }
      Button("Reply to this message") {
        composerReplyTarget = .message(id: msg.id, preview: messagePreview)
        composerMode = .chat
        composerFocused = true
      }
      Button(repliesCount > 0 ? "Open thread (\(repliesCount))" : "Open in thread") {
        openFocusedThread(rootId: msg.id)
      }
      Button("Copy") { copyText(msg.text) }
    }
  }

  /// iMessage-style Focused Thread Overlay mounted over `.general` when `focusedThreadRootID != nil`.
  private func focusedThreadOverlay(rootId: String) -> some View {
    let threadIndex = supervisor.threadIndex
    let supplemental = supervisor.remoteThreadMessagesByRoot[rootId] ?? []
    let threadMessages = threadIndex.threadMessages(for: rootId, supplemental: supplemental)
    let rootMessage = threadMessages.first
    let replyCount = max(0, threadMessages.count - (rootMessage == nil ? 0 : 1))
    let rootPreview = rootMessage.map { SupervisorThreadIndex.compactSnippet($0.text, maxLength: 88) } ?? "Focused Thread"
    let linkedAgent: ResolvedDispatchedAgent? = threadMessages
      .reversed()
      .compactMap { msg -> ResolvedDispatchedAgent? in
        SupervisorDispatchedAgentResolver.resolve(
          for: msg,
          threads: fleet.threads,
          threadsByKey: cachedThreadsByKey
        ).first
      }
      .first
    let lastThreadMsgId = threadMessages.last?.id ?? rootId
    let isStreamingInThisThread: Bool = {
      guard supervisor.isSending else { return false }
      if let lastUser = threadMessages.last(where: { $0.role == "user" }) {
        if lastUser.id.hasPrefix("local_") { return true }
        if let prompt = supervisor.replyPromptText,
           lastUser.text.trimmingCharacters(in: .whitespacesAndNewlines) == prompt.trimmingCharacters(in: .whitespacesAndNewlines) {
          return true
        }
      }
      return false
    }()

    return GeometryReader { geo in
      ZStack {
        // Dimmed ultraThinMaterial backdrop (tap anywhere outside to dismiss)
        Color.black.opacity(0.28)
          .background(.ultraThinMaterial)
          .ignoresSafeArea()
          .contentShape(Rectangle())
          .onTapGesture {
            closeFocusedThread()
          }

        // Hidden cancel button so `Esc` always dismisses the overlay cleanly.
        Button("") { closeFocusedThread() }
          .keyboardShortcut(.cancelAction)
          .frame(width: 0, height: 0)
          .opacity(0)
          .accessibilityHidden(true)

        VStack(spacing: 0) {
          // Header: root preview + reply count + linked agent status badge + Close button
          HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 7) {
                Text("Thread")
                  .font(.system(size: 12.5, weight: .semibold))
                  .foregroundStyle(appearance.ink)
                Text("\(replyCount) \(replyCount == 1 ? "reply" : "replies")")
                  .font(.caption2.weight(.semibold).monospacedDigit())
                  .foregroundStyle(appearance.inkSecondary)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 2)
                  .background(appearance.surfaceActive, in: Capsule())
                if let linkedAgent {
                  Button {
                    closeFocusedThread()
                    fleet.keepThread(linkedAgent.threadKey)
                    nav.selectedChannel = .agentChat(linkedAgent.threadKey)
                    Task { await fleet.loadDetail(linkedAgent.threadKey) }
                  } label: {
                    HStack(spacing: 5) {
                      dispatchedAgentStatusIndicator(linkedAgent.status)
                      Text("\(linkedAgent.title) · \(linkedAgent.statusLine)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(dispatchedAgentStatusColor(linkedAgent.status))
                        .lineLimit(1)
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(appearance.surface, in: Capsule())
                    .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
                  }
                  .buttonStyle(.plain)
                  .help("Open live agent chat for \(linkedAgent.title)")
                }
              }
              Text(rootPreview)
                .font(WorkspaceTheme.Typography.caption)
                .foregroundStyle(appearance.muted)
                .lineLimit(1)
                .truncationMode(.tail)
            }
            Spacer(minLength: 8)
            Button {
              closeFocusedThread()
            } label: {
              Image(systemName: "xmark")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(appearance.muted)
                .frame(width: 24, height: 24)
                .background(appearance.surfaceActive, in: Circle())
            }
            .buttonStyle(.plain)
            .help("Close thread (Esc)")
            .accessibilityLabel("Close thread")
          }
          .padding(.horizontal, 16)
          .padding(.vertical, 12)

          Rectangle()
            .fill(appearance.edge)
            .frame(height: 0.5)

          // Scrollable full thread conversation + live streaming turn
          ScrollViewReader { threadProxy in
            ScrollView {
              LazyVStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x3) {
                if threadMessages.isEmpty {
                  Text("Thread messages aren't loaded yet.")
                    .font(WorkspaceTheme.Typography.secondary)
                    .foregroundStyle(appearance.muted)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 28)
                } else {
                  ForEach(Array(threadMessages.enumerated()), id: \.element.id) { idx, msg in
                    VStack(alignment: msg.role == "user" ? .trailing : .leading, spacing: 4) {
                      if idx == 0 {
                        Text("Original message")
                          .font(.caption2.weight(.semibold))
                          .foregroundStyle(appearance.muted)
                      }
                      if msg.role == "user" {
                        Text(ScheduledMessageDisplay.label(msg.text) ?? msg.text)
                          .font(WorkspaceTheme.Typography.chatBody)
                          .foregroundStyle(WorkspaceTheme.ink)
                          .textSelection(.enabled)
                          .padding(.horizontal, WorkspaceTheme.Spacing.x4)
                          .padding(.vertical, WorkspaceTheme.Spacing.x3)
                          .background(
                            WorkspaceTheme.surfaceFill,
                            in: RoundedRectangle(cornerRadius: WorkspaceTheme.bubbleRadius, style: .continuous)
                          )
                          .frame(maxWidth: 480, alignment: .trailing)
                      } else {
                        let msgAgents = SupervisorDispatchedAgentResolver.resolve(
                          for: msg,
                          threads: fleet.threads,
                          threadsByKey: cachedThreadsByKey
                        )
                        VStack(alignment: .leading, spacing: 6) {
                          WorkspaceMarkdownContent(blocks: WorkspaceMarkdownParser.parse(msg.text)).equatable()
                          if let mediaItems = msg.media, !mediaItems.isEmpty {
                            let inlineURLs = WorkspaceMarkdownParser.extractImageURLs(from: msg.text)
                            let extraVisuals = mediaItems
                              .map(\.asInlineVisual)
                              .filter { $0.deduplicationURLKeys.isDisjoint(with: inlineURLs) }
                            if !extraVisuals.isEmpty {
                              InlineVisualGalleryView(items: extraVisuals)
                            }
                          }
                          if let cards = msg.decisionCards, !cards.isEmpty {
                            ForEach(cards) { card in
                              InlineDecisionCardView(
                                card: card,
                                onSelectOption: { reply in
                                  Task {
                                    _ = await supervisor.sendMessage(
                                      reply,
                                      replyToMessageId: msg.id,
                                      threadRootId: rootId,
                                      inThreadOnly: !threadOverlayAlsoSendToMain
                                    )
                                    await supervisor.fetchThreadMessages(rootId: rootId)
                                  }
                                },
                                onSendSecret: { tk, env in
                                  secretHandoffTargetKey = tk
                                  secretHandoffEnvName = env
                                  showSecretHandoffSheet = true
                                },
                                onInspectThread: { tk in
                                  closeFocusedThread()
                                  nav.selectedChannel = .agentChat(tk)
                                },
                                onOpenInInbox: { qid in
                                  closeFocusedThread()
                                  nav.selectedChannel = .needsYou
                                  if let qid, !qid.isEmpty {
                                    inboxSelection = .question(qid)
                                  }
                                }
                              )
                            }
                          }
                          if !msgAgents.isEmpty {
                            ForEach(msgAgents) { agent in
                              inlineDispatchedAgentStrip(agent)
                            }
                          }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                      }
                    }
                    .frame(maxWidth: .infinity, alignment: msg.role == "user" ? .trailing : .leading)
                    .id("focused-thread-msg-\(msg.id)")
                    if idx == 0 && threadMessages.count > 1 {
                      Rectangle()
                        .fill(appearance.edge)
                        .frame(height: 0.5)
                        .padding(.vertical, 4)
                    }
                  }
                }

                if isStreamingInThisThread {
                  VStack(alignment: .leading, spacing: 6) {
                    if let liveText = supervisor.liveReplyText {
                      WorkspaceMarkdownContent(blocks: WorkspaceMarkdownParser.parse(liveText)).equatable()
                    }
                    HStack(spacing: 8) {
                      ProgressView().controlSize(.small)
                      Text(sendingStageLabel)
                        .font(WorkspaceTheme.Typography.caption)
                        .foregroundStyle(WorkspaceTheme.muted)
                    }
                  }
                  .frame(maxWidth: .infinity, alignment: .leading)
                }

                Color.clear
                  .frame(height: 1)
                  .id("focused-thread-bottom")
              }
              .padding(16)
            }
            .onAppear {
              threadProxy.scrollTo("focused-thread-bottom", anchor: .bottom)
            }
            .onChange(of: threadMessages.count) { _, _ in
              withAnimation(.easeOut(duration: 0.16)) {
                threadProxy.scrollTo("focused-thread-bottom", anchor: .bottom)
              }
            }
          }

          Rectangle()
            .fill(appearance.edge)
            .frame(height: 0.5)

          // Docked inline reply composer sending directly into `threadRootId`
          let slot = focusedThreadDictationSlot(rootId)
          let isDictatingHere = dictation.activeSlotKey == slot
          let canSend = !threadOverlayComposerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !(isDictatingHere && dictation.isFinishing)
          if let error = dictation.statusError {
            Text(error)
              .font(.caption)
              .foregroundStyle(appearance.caution)
              .padding(.horizontal, 12)
          }
          HStack(spacing: 8) {
            Toggle("Also send to main", isOn: $threadOverlayAlsoSendToMain)
              .toggleStyle(.checkbox)
              .font(.caption)
              .foregroundStyle(appearance.inkSecondary)
            Spacer(minLength: 4)
            Text(threadOverlayAlsoSendToMain ? "Visible in main + thread" : "Stays in this thread")
              .font(.caption2)
              .foregroundStyle(appearance.muted)
          }
          .padding(.horizontal, 14)
          .padding(.top, 8)
          HStack(alignment: .bottom, spacing: 8) {
            TextField("Reply in thread…", text: $threadOverlayComposerText, axis: .vertical)
              .shiftReturnInsertsNewline()
              .textFieldStyle(.plain)
              .font(WorkspaceTheme.Typography.secondary)
              .lineLimit(1...4)
              .focused($threadOverlayComposerFocused)
              .onSubmit {
                sendFocusedThreadReply(replyToId: lastThreadMsgId, rootId: rootId)
              }

            Button {
              if !isDictatingHere && SupervisorOnCall.shared.enabled && !SupervisorOnCall.shared.muted {
                SupervisorOnCall.shared.pause("Paused while dictating to chat.")
              }
              dictation.toggle(slotKey: slot, currentText: { threadOverlayComposerText }) { text in
                threadOverlayComposerText = text
              }
            } label: {
              Image(systemName: isDictatingHere ? "stop.fill" : "mic")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(isDictatingHere ? WorkspaceTheme.alert : appearance.inkSecondary)
                .frame(width: 26, height: 26)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isDictatingHere && dictation.isFinishing)
            .help(isDictatingHere ? "Stop dictation" : "Dictate reply")
            .accessibilityLabel(isDictatingHere ? "Stop dictation" : "Dictate reply")

            Button {
              sendFocusedThreadReply(replyToId: lastThreadMsgId, rootId: rootId)
            } label: {
              Image(systemName: "arrow.up")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(canSend ? appearance.accentForeground : appearance.muted)
                .frame(width: 26, height: 26)
                .background(
                  canSend ? appearance.accent : appearance.surfaceActive,
                  in: Circle()
                )
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .help("Send reply in thread")
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .background(appearance.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
              .strokeBorder(threadOverlayComposerFocused ? appearance.accentBorder : appearance.edge, lineWidth: 0.75)
          )
          .padding(12)
        }
        .frame(maxWidth: 660)
        .frame(maxHeight: max(320, geo.size.height * 0.82))
        .background(appearance.elevated, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(appearance.edgeStrong, lineWidth: 0.75)
        )
        .shadow(color: Color.black.opacity(0.28), radius: 28, y: 12)
        .padding(.horizontal, 24)
        .onExitCommand {
          closeFocusedThread()
        }
      }
      .frame(width: geo.size.width, height: geo.size.height)
    }
  }

  private func sendFocusedThreadReply(replyToId: String, rootId: String) {
    if dictation.activeSlotKey == focusedThreadDictationSlot(rootId) {
      guard !dictation.isFinishing else { return }
      dictation.stop()
    }
    let trimmed = threadOverlayComposerText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let draftToRestore = threadOverlayComposerText
    focusedThreadDrafts[rootId] = nil
    threadOverlayComposerText = ""
    Task {
      let ok = await supervisor.sendMessage(
        trimmed,
        attachments: [],
        override: nil,
        parallel: false,
        replyToMessageId: replyToId,
        threadRootId: rootId,
        inThreadOnly: !threadOverlayAlsoSendToMain
      )
      if !ok {
        if focusedThreadRootID == rootId, threadOverlayComposerText.isEmpty {
          threadOverlayComposerText = draftToRestore
        } else if focusedThreadRootID != rootId, focusedThreadDrafts[rootId] == nil {
          focusedThreadDrafts[rootId] = draftToRestore
        }
      } else {
        await supervisor.fetchThreadMessages(rootId: rootId)
        await fleet.fetchOwnerRequests()
      }
    }
  }

  private static func compactReplyPreview(_ text: String) -> String {
    let singleLine = text
      .replacingOccurrences(of: "\n", with: " ")
      .split(whereSeparator: { $0.isWhitespace })
      .joined(separator: " ")
    if singleLine.count > 72 {
      return String(singleLine.prefix(71)) + "…"
    }
    return singleLine.isEmpty ? "Supervisor message" : singleLine
  }

  private func inlineDispatchedAgentStrip(_ agent: ResolvedDispatchedAgent) -> some View {
    HStack(spacing: 8) {
      dispatchedAgentStatusIndicator(agent.status)

      Text(agent.title)
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(appearance.ink)
        .lineLimit(1)

      if let project = agent.project, !project.isEmpty {
        Text("#\(project)")
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(appearance.muted)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(appearance.surfaceActive, in: Capsule())
          .lineLimit(1)
      }

      Text(agent.statusLine)
        .font(WorkspaceTheme.Typography.dataMono)
        .foregroundStyle(dispatchedAgentStatusColor(agent.status))
        .lineLimit(1)

      Spacer(minLength: 6)

      Button {
        composerReplyTarget = .agent(threadKey: agent.threadKey, title: agent.title, project: agent.project)
        composerMode = .chat
        composerFocused = true
      } label: {
        Text("Reply")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(appearance.inkSecondary)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
      }
      .buttonStyle(.plain)
      .help("Set composer target to reply directly to \(agent.title)")

      Button {
        fleet.keepThread(agent.threadKey)
        nav.selectedChannel = .agentChat(agent.threadKey)
        Task { await fleet.loadDetail(agent.threadKey) }
      } label: {
        HStack(spacing: 3) {
          Text("Open")
          Text("→")
        }
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(appearance.accent)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(appearance.accentSoft, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
      }
      .buttonStyle(.plain)
      .help("Open live agent chat for \(agent.title)")
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(appearance.edge, lineWidth: 0.5)
    )
  }

  @ViewBuilder
  private func dispatchedAgentStatusIndicator(_ status: DispatchedAgentLiveStatus) -> some View {
    switch status {
    case .running:
      Circle()
        .fill(appearance.accent)
        .frame(width: 7, height: 7)
    case .needsYou:
      Circle()
        .fill(appearance.caution)
        .frame(width: 7, height: 7)
    case .done:
      Image(systemName: "checkmark.circle.fill")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(appearance.muted)
    case .failed:
      Circle()
        .fill(appearance.alert)
        .frame(width: 7, height: 7)
    }
  }

  private func dispatchedAgentStatusColor(_ status: DispatchedAgentLiveStatus) -> Color {
    switch status {
    case .running: return appearance.accent
    case .needsYou: return appearance.caution
    case .done: return appearance.muted
    case .failed: return appearance.alert
    }
  }

  private func copyText(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
  }

  // MARK: - Paseo-Style Expandable Work Trace & Background Watches

  struct SupervisorBackgroundWatch: Identifiable {
    enum Kind {
      case runningAgent
      case monitoringCI
      case needsDecision
      case trackingBlocker
    }
    let id: String
    let title: String
    let subtitle: String
    let project: String?
    let kind: Kind
    let threadKey: String?
    let questionId: String?
    let sinceISO: String?
  }

  private var backgroundWatches: [SupervisorBackgroundWatch] {
    cachedBackgroundWatches
  }

  /// Unified live running count (agrees with sidebar badge and Projects Board).
  private var activeWatchCount: Int {
    liveCounts.running
  }

  private func computeBackgroundWatches() -> [SupervisorBackgroundWatch] {
    var out: [SupervisorBackgroundWatch] = []
    var seenThreads = Set<String>()

    // 1. Live running / working agent sessions Supervisor is watching for a reply.
    for t in fleet.threads where isActiveAgentState(t.state ?? "") {
      seenThreads.insert(t.key)
      let proj = SupervisorChannelGrouping.normalizeProject(explicit: t.project, repo: t.repo, workspace: t.workspace, cwd: t.cwd)
      out.append(SupervisorBackgroundWatch(
        id: "run:\(t.key)",
        title: t.name,
        subtitle: "Working · will ping when done",
        project: proj.lowercased() == "general" ? nil : proj,
        kind: .runningAgent,
        threadKey: t.key,
        questionId: nil,
        sinceISO: t.lastActivityAt
      ))
    }

    // 2. Sessions actively waiting on CI.
    for t in fleet.threads where (t.state ?? "").lowercased() == "waiting-ci" && !seenThreads.contains(t.key) {
      seenThreads.insert(t.key)
      let proj = SupervisorChannelGrouping.normalizeProject(explicit: t.project, repo: t.repo, workspace: t.workspace, cwd: t.cwd)
      let prLabel = t.prRef.map { "Monitoring CI · \($0)" } ?? "Monitoring CI · will ping on result"
      out.append(SupervisorBackgroundWatch(
        id: "ci:\(t.key)",
        title: t.name,
        subtitle: prLabel,
        project: proj.lowercased() == "general" ? nil : proj,
        kind: .monitoringCI,
        threadKey: t.key,
        questionId: nil,
        sinceISO: t.lastActivityAt
      ))
    }

    // 3. All actionable Needs You items waiting on your call (no arbitrary prefix cap distorting counts).
    for q in fleet.questions where fleet.isActionableInInbox(q) {
      let compiled = fleet.cardBriefs[q.id]?.compiledDecision ?? q.compiledDecision
      let compiledTitle = compiled?.title.trimmingCharacters(in: .whitespacesAndNewlines)
      out.append(SupervisorBackgroundWatch(
        id: "q:\(q.id)",
        title: (compiledTitle?.isEmpty == false ? compiledTitle : nil) ?? q.decisionHeadline ?? q.title,
        subtitle: "Waiting on your decision",
        project: q.project,
        kind: .needsDecision,
        threadKey: q.threadKey,
        questionId: q.id,
        sinceISO: q.askedTime
      ))
    }

    return out
  }

  private func watchTint(_ kind: SupervisorBackgroundWatch.Kind) -> Color {
    switch kind {
    case .runningAgent: return WorkspaceTheme.live
    case .monitoringCI: return Color.blue
    case .needsDecision: return WorkspaceTheme.caution
    case .trackingBlocker: return WorkspaceTheme.alert
    }
  }

  private func openWatchTarget(_ watch: SupervisorBackgroundWatch) {
    showBackgroundWatchesPopover = false
    if let qid = watch.questionId {
      openInspector(.question(qid))
    } else if let tk = watch.threadKey {
      nav.selectedChannel = .agentChat(tk)
    }
  }

  private var backgroundWatchesPopoverView: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("Watching for You")
          .font(.callout.weight(.semibold))
        Spacer()
        Text("Fleet: \(activeWatchCount) running · \(waitingTotal) need you")
          .font(.caption2)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      Text("OpenAGI monitors these threads and CI checks in the background and will ping you when they finish or need your call.")
        .font(.caption2)
        .foregroundStyle(WorkspaceTheme.muted)
      Divider()
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          ForEach(backgroundWatches) { watch in
            Button {
              openWatchTarget(watch)
            } label: {
              HStack(alignment: .center, spacing: 8) {
                Circle()
                  .fill(watchTint(watch.kind))
                  .frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 2) {
                  Text(watch.title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(WorkspaceTheme.ink)
                    .lineLimit(1)
                  HStack(spacing: 4) {
                    Text(watch.subtitle)
                      .font(.caption2)
                      .foregroundStyle(WorkspaceTheme.muted)
                      .lineLimit(1)
                    if let proj = watch.project {
                      Text("· #\(proj)")
                        .font(.caption2)
                        .foregroundStyle(WorkspaceTheme.muted)
                        .lineLimit(1)
                    }
                  }
                }
                Spacer(minLength: 4)
                Text("Open")
                  .font(.caption2.weight(.medium))
                  .foregroundStyle(WorkspaceTheme.live)
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 6)
              .background(WorkspaceTheme.surfaceFill.opacity(0.7), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
          }
        }
      }
      .frame(maxHeight: 280)
    }
    .padding(12)
    .frame(width: 340)
  }

  private var watchingForYouInspectorView: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text("Watching for You")
            .font(WorkspaceTheme.Typography.headline)
          Text("Active agent threads, CI checks, and open decisions")
            .font(.caption2)
            .foregroundStyle(WorkspaceTheme.muted)
        }
        Spacer()
        if !backgroundWatches.isEmpty {
          Text("\(backgroundWatches.count)")
            .font(.caption2.weight(.semibold).monospacedDigit())
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(WorkspaceTheme.live.opacity(0.16), in: Capsule())
            .foregroundStyle(WorkspaceTheme.live)
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 12)
      Divider()

      if backgroundWatches.isEmpty {
        VStack(spacing: 8) {
          Image(systemName: "checkmark.circle")
            .font(.title2)
            .foregroundStyle(WorkspaceTheme.muted)
          Text("All quiet")
            .font(WorkspaceTheme.Typography.headline)
          Text("When Supervisor hands off work to a coding agent or watches CI for you, active threads appear here so you know it's being tracked.")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(WorkspaceTheme.muted)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 20)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 8) {
            ForEach(backgroundWatches) { watch in
              Button {
                openWatchTarget(watch)
              } label: {
                HStack(alignment: .top, spacing: 8) {
                  Circle()
                    .fill(watchTint(watch.kind))
                    .frame(width: 7, height: 7)
                    .padding(.top, 5)
                  VStack(alignment: .leading, spacing: 3) {
                    Text(watch.title)
                      .font(.callout.weight(.medium))
                      .foregroundStyle(WorkspaceTheme.ink)
                      .lineLimit(2)
                      .multilineTextAlignment(.leading)
                    HStack(spacing: 5) {
                      Text(watch.subtitle)
                        .font(.caption2)
                        .foregroundStyle(WorkspaceTheme.muted)
                        .lineLimit(1)
                      if let proj = watch.project {
                        Text("#\(proj)")
                          .font(.caption2)
                          .foregroundStyle(WorkspaceTheme.muted)
                          .lineLimit(1)
                      }
                    }
                  }
                  Spacer(minLength: 4)
                  Image(systemName: "chevron.right")
                    .font(.caption2)
                    .foregroundStyle(WorkspaceTheme.muted)
                    .padding(.top, 4)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(WorkspaceTheme.surfaceFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
          .padding(12)
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(WorkspaceTheme.canvas)
  }

  private func formatElapsedSeconds(_ seconds: TimeInterval) -> String {
    let secs = max(0, Int(seconds.rounded()))
    if secs < 60 { return "\(secs)s" }
    let mins = secs / 60
    let rem = secs % 60
    return rem == 0 ? "\(mins)m" : "\(mins)m \(rem)s"
  }

  private func liveWorkTracePill(steps: [SupervisorLiveStep], now: Date) -> some View {
    let activeLabel = steps.last?.label ?? "Working"
    let totalElapsed = steps.first.map { now.timeIntervalSince($0.startedAt) } ?? 0
    return VStack(alignment: .leading, spacing: 6) {
      Button {
        withAnimation(.easeInOut(duration: 0.15)) {
          expandedLiveTrace.toggle()
        }
      } label: {
        HStack(spacing: 6) {
          Image(systemName: expandedLiveTrace ? "chevron.down" : "chevron.right")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(WorkspaceTheme.muted)
          Text("\(activeLabel) · \(steps.count) \(steps.count == 1 ? "step" : "steps") · \(formatElapsedSeconds(totalElapsed))")
            .font(.caption.weight(.medium))
            .foregroundStyle(WorkspaceTheme.ink.opacity(0.85))
            .lineLimit(1)
          Spacer(minLength: 4)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(WorkspaceTheme.surfaceFill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if expandedLiveTrace {
        VStack(alignment: .leading, spacing: 5) {
          ForEach(steps) { step in
            let stepDur = (step.finishedAt ?? now).timeIntervalSince(step.startedAt)
            HStack(spacing: 8) {
              if step.isRunning {
                ProgressView()
                  .controlSize(.mini)
                  .frame(width: 12, height: 12)
              } else {
                Image(systemName: step.systemImage)
                  .font(.system(size: 10))
                  .foregroundStyle(WorkspaceTheme.muted)
                  .frame(width: 12)
              }
              Text(step.label)
                .font(.caption)
                .foregroundStyle(step.isRunning ? WorkspaceTheme.ink : WorkspaceTheme.muted)
                .lineLimit(1)
              Spacer(minLength: 4)
              Text(formatElapsedSeconds(stepDur))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(WorkspaceTheme.muted)
            }
          }
        }
        .padding(.leading, 14)
        .padding(.vertical, 4)
        .overlay(alignment: .leading) {
          Rectangle()
            .fill(WorkspaceTheme.edge)
            .frame(width: 1.5)
            .padding(.leading, 5)
        }
      }
    }
  }

  private func persistedWorkTracePill(messageId: String, tools: [SyncedSupervisorToolCall]) -> some View {
    let isExpanded = expandedMessageTraces.contains(messageId)
    let didHandoff = tools.contains { $0.isAgentHandoff && $0.ok && !$0.isWaitingApproval }
    let hasPendingApproval = tools.contains { $0.isWaitingApproval }
    let failedCount = tools.filter { !$0.ok && !$0.isWaitingApproval }.count
    let summaryText: String = {
      let base = "Ran \(tools.count) \(tools.count == 1 ? "tool" : "tools")"
      if didHandoff { return "\(base) · handed off to agent" }
      if hasPendingApproval { return "\(base) · waiting on approval" }
      if failedCount > 0 { return "\(base) · \(failedCount) warning" }
      return base
    }()

    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Button {
          withAnimation(.easeInOut(duration: 0.15)) {
            if isExpanded {
              expandedMessageTraces.remove(messageId)
            } else {
              expandedMessageTraces.insert(messageId)
            }
          }
        } label: {
          HStack(spacing: 6) {
            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(WorkspaceTheme.muted)
            Text(summaryText)
              .font(.caption.weight(.medium))
              .foregroundStyle(WorkspaceTheme.muted)
              .lineLimit(1)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 5)
          .background(WorkspaceTheme.surfaceFill.opacity(0.85), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if didHandoff {
          HStack(spacing: 4) {
            Image(systemName: "paperplane.fill")
              .font(.system(size: 9))
            Text("Sent to agent · Watching")
              .font(.caption2.weight(.semibold))
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
          .background(WorkspaceTheme.live.opacity(0.14), in: Capsule())
          .foregroundStyle(WorkspaceTheme.live)
        }
      }

      if isExpanded {
        VStack(alignment: .leading, spacing: 5) {
          ForEach(Array(tools.enumerated()), id: \.offset) { _, tool in
            HStack(spacing: 8) {
              Image(systemName: tool.isWaitingApproval ? "pause.circle" : (tool.ok ? tool.systemImage : "exclamationmark.triangle"))
                .font(.system(size: 10))
                .foregroundStyle(
                  tool.isWaitingApproval
                    ? WorkspaceTheme.caution
                    : (tool.ok ? (tool.isAgentHandoff ? WorkspaceTheme.live : WorkspaceTheme.muted) : WorkspaceTheme.alert)
                )
                .frame(width: 12)
              Text(tool.displayLabel)
                .font(.caption)
                .foregroundStyle(tool.ok ? WorkspaceTheme.ink.opacity(0.85) : WorkspaceTheme.alert)
                .lineLimit(1)
              if tool.isWaitingApproval {
                Text("needs approval")
                  .font(.caption2)
                  .foregroundStyle(WorkspaceTheme.caution)
              }
            }
          }
        }
        .padding(.leading, 14)
        .padding(.vertical, 4)
        .overlay(alignment: .leading) {
          Rectangle()
            .fill(WorkspaceTheme.edge)
            .frame(width: 1.5)
            .padding(.leading, 5)
        }
      }
    }
  }

  private var sendingStageLabel: String {
    switch supervisor.progressStage {
    case "queued": return "Queued…"
    case "routing": return "Choosing the right agent…"
    case "accepted": return "Request saved…"
    case "context": return "Gathering context…"
    case "reasoning", "model": return "Thinking…"
    case "tool": return "Using tools…"
    case "saving": return "Saving answer…"
    default: return "Thinking…"
    }
  }

  /// While a reply runs: what Send will do (the tray menu preference) and
  /// the other choice for this one message.
  private var busySendChoice: some View {
    let preference = BusySendBehavior(rawValue: busySendPreference) ?? .default
    return HStack(spacing: 8) {
      Text(preference == .queue ? "A reply is running. Send queues this." : "A reply is running. Send stops it and sends this next.")
        .font(.caption)
        .foregroundStyle(WorkspaceTheme.muted)
      Spacer()
      Button(preference.other == .sendNow ? "Send anyway" : "Queue instead") {
        sendFromWorkspace(override: preference.other)
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      .help(preference.other == .sendNow
        ? "Stop the current reply and send this next (⌥↩). An action already running finishes; nothing is undone."
        : "Wait until the current reply and earlier queued messages finish (⌥↩).")
    }
    .padding(.horizontal, 10)
  }

  // MARK: - Floating Liquid Glass Bottom Dock & Inline Supervisor Sheet

  /// Sticky Daily Budget banner pinned above the composer (outside the ScrollView)
  /// so it stays immediately actionable even in a 1,000-message transcript.
  @ViewBuilder
  private var stickyDailyBudgetBanner: some View {
    let latestAssistant = supervisor.messages.last(where: { $0.role != "user" })
    let latestHitBudget = (latestAssistant?.isBudgetError ?? false)
      || (supervisor.lastError?.localizedCaseInsensitiveContains("daily budget") ?? false)
    if !supervisor.usesCodexPlan && (supervisor.budgetStatus?.isExceeded == true || latestHitBudget) {
      let retryPrompt: String? = latestAssistant.flatMap { msg in
        guard msg.isBudgetError || msg.isFailedTurn else { return nil }
        return SyncedSupervisorMessage.triggeringPrompt(for: msg, in: supervisor.messages)
      }
      HStack(spacing: WorkspaceTheme.Spacing.x3) {
        Image(systemName: "dollarsign.circle.fill")
          .foregroundStyle(WorkspaceTheme.alert)
        VStack(alignment: .leading, spacing: 2) {
          Text("Daily budget limit reached")
            .font(WorkspaceTheme.Typography.secondary.weight(.semibold))
            .foregroundStyle(WorkspaceTheme.ink)
          if let b = supervisor.budgetStatus {
            Text(String(format: "Spent $%.2f of $%.2f today. Add room for today or raise your daily limit.", b.spentUsd, b.effectiveLimit))
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(WorkspaceTheme.muted)
              .lineLimit(2)
          } else {
            Text("Add budget for today or raise your daily limit to continue.")
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(WorkspaceTheme.muted)
              .lineLimit(2)
          }
        }
        Spacer(minLength: 8)
        WorkspaceActionButton(prominent: true, small: true) {
          Task {
            let ok = await supervisor.updateBudget(addUsdToday: 10)
            if ok, let retryPrompt {
              _ = await supervisor.sendMessage(retryPrompt)
            }
          }
        } label: {
          Text(retryPrompt != nil ? "+$10 & Retry" : "+$10 Today")
        }
        .disabled(supervisor.isUpdatingBudget || supervisor.isSending)

        WorkspaceActionButton(prominent: false, small: true) {
          Task {
            let ok = await supervisor.updateBudget(addUsdToday: 25)
            if ok, let retryPrompt {
              _ = await supervisor.sendMessage(retryPrompt)
            }
          }
        } label: {
          Text(retryPrompt != nil ? "+$25 & Retry" : "+$25 Today")
        }
        .disabled(supervisor.isUpdatingBudget || supervisor.isSending)

        WorkspaceActionButton(prominent: false, small: true) {
          Task {
            let ok = await supervisor.updateBudget(dailyUsdLimit: 50)
            if ok, let retryPrompt {
              _ = await supervisor.sendMessage(retryPrompt)
            }
          }
        } label: {
          Text(retryPrompt != nil ? "Set $50/day & Retry" : "Set $50/day")
        }
        .disabled(supervisor.isUpdatingBudget || supervisor.isSending)
      }
      .padding(.horizontal, WorkspaceTheme.Spacing.x3)
      .padding(.vertical, 9)
      .workspaceCardSurface(cornerRadius: WorkspaceTheme.cardRadius)
      .overlay(
        RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous)
          .strokeBorder(WorkspaceTheme.alert.opacity(0.32), lineWidth: 0.75)
      )
    }
  }

  /// Compact Zero-Key Model Connection Banner pinned above the Supervisor composer
  /// whenever the daemon has no real AI model connected yet.
  @ViewBuilder
  private var zeroKeyModelConnectionBanner: some View {
    let isUnconfigured = supervisor.activeProvider == "deterministic"
      || (app.providerConfigured == false
          && (supervisor.activeProvider == nil || supervisor.activeProvider == "deterministic"))
    if isUnconfigured {
      let hasLocalSubscriptionReady = supervisor.claudeCliAvailable
        || supervisor.codexCliAvailable
        || supervisor.chatgptSignedIn
      VStack(alignment: .leading, spacing: 7) {
        HStack(spacing: 7) {
          Image(systemName: "sparkles")
            .foregroundStyle(WorkspaceTheme.accent)
          Text("No AI model connected yet — use your local subscription ($0 API key) or open setup.")
            .font(WorkspaceTheme.Typography.caption.weight(.medium))
            .foregroundStyle(WorkspaceTheme.ink)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 0)
        }
        HStack(spacing: 6) {
          if supervisor.claudeCliAvailable {
            WorkspaceActionButton(prominent: true, small: true) {
              Task { await supervisor.selectModelPreference(preference: "claude-cli") }
            } label: {
              Text("Use Claude Code ($0)")
            }
            .disabled(supervisor.isSwitchingModel)
          }
          if supervisor.codexCliAvailable {
            WorkspaceActionButton(prominent: true, small: true) {
              Task { await supervisor.selectModelPreference(preference: "codex-cli") }
            } label: {
              Text("Use Codex ($0)")
            }
            .disabled(supervisor.isSwitchingModel)
          }
          if supervisor.chatgptSignedIn {
            WorkspaceActionButton(prominent: true, small: true) {
              Task { await supervisor.selectModelPreference(preference: "chatgpt") }
            } label: {
              Text("Use ChatGPT Plan ($0)")
            }
            .disabled(supervisor.isSwitchingModel)
          }
          WorkspaceActionButton(prominent: !hasLocalSubscriptionReady, small: true) {
            SupervisorWindowController.shared.showOnboarding()
          } label: {
            Text("Open Setup")
          }
          Spacer(minLength: 0)
        }
      }
      .padding(.horizontal, WorkspaceTheme.Spacing.x3)
      .padding(.vertical, 8)
      .workspaceCardSurface(cornerRadius: WorkspaceTheme.cardRadius)
      .overlay(
        RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous)
          .strokeBorder(WorkspaceTheme.accentBorder, lineWidth: 0.75)
      )
    }
  }

  private var floatingBottomDock: some View {
    VStack(spacing: WorkspaceTheme.Spacing.x2) {
      SupervisorActiveOnCallTray()
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.willCloseNotification)) { note in
          if (note.object as? NSWindow) === hostWindow { SupervisorOnCall.shared.cancelManualHold() }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didMiniaturizeNotification)) { note in
          if (note.object as? NSWindow) === hostWindow { SupervisorOnCall.shared.cancelManualHold() }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didResignKeyNotification)) { note in
          if (note.object as? NSWindow) === hostWindow { SupervisorOnCall.shared.cancelManualHold() }
        }
      if activeChannel != .general && inlineChatOpen {
        inlineSupervisorSheet
      }

      if let micErr = dictation.statusError {
        HStack(alignment: .center, spacing: 8) {
          Image(systemName: "mic.slash.fill")
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.alert)
          Text(micErr)
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.alert)
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
          Button {
            dictation.clearError()
          } label: {
            Image(systemName: "xmark")
              .font(.caption2)
              .foregroundStyle(WorkspaceTheme.muted)
          }
          .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .workspaceCardSurface(cornerRadius: 12)
      }

      if let err = supervisor.lastError {
        HStack(alignment: .top, spacing: 8) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.alert)
          Text(err)
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.alert)
            .lineLimit(3)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
          Button {
            supervisor.clearError()
          } label: {
            Image(systemName: "xmark")
              .font(.caption2)
              .foregroundStyle(WorkspaceTheme.muted)
          }
          .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .workspaceCardSurface(cornerRadius: 12)
      }

      if let note = composerStatusNote {
        HStack {
          Text(note)
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.caution)
          Spacer()
        }
        .padding(.horizontal, 10)
      }

      stickyDailyBudgetBanner

      zeroKeyModelConnectionBanner

      if !supervisor.queuedMessages.isEmpty || !supervisor.hubParallelRunning.isEmpty {
        SupervisorQueueTray(supervisor: supervisor)
      }

      if waitingTotal > 0 && activeChannel != .needsYou {
        Button {
          if let firstQ = cachedNeedsYouLayout.groups.first?.questions.first ?? cachedNeedsYouLayout.updates.first {
            inboxSelection = .question(firstQ.id)
          }
          nav.selectedChannel = .needsYou
        } label: {
          HStack(spacing: 8) {
            Circle()
              .fill(WorkspaceTheme.live)
              .frame(width: 7, height: 7)
            Text(waitingTotal == 1 ? "1 needs you" : "\(waitingTotal) need you")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(appearance.ink)
            if let firstQ = fleet.questions.first(where: { fleet.isActionableInInbox($0) }) {
              let firstTitle = (fleet.cardBriefs[firstQ.id]?.compiledDecision?.title.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? firstQ.title
              Text(firstTitle)
                .font(.system(size: 11.5))
                .foregroundStyle(appearance.muted)
                .lineLimit(1)
            }
            Spacer(minLength: 8)
            HStack(spacing: 3) {
              Text("Inbox")
              Image(systemName: "chevron.right")
                .font(.system(size: 9.5, weight: .semibold))
            }
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(appearance.accent)
          }
          .padding(.horizontal, 12)
          .frame(height: 38)
          .workspaceCardSurface(cornerRadius: 10)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("supervisor-inbox-pointer-bar")
      }

      chatPulseBar

      if !supervisor.draftReplySpans.isEmpty {
        MacReplySpansComposerBar(
          spans: supervisor.draftReplySpans,
          onUpdateAnswer: { id, ans in supervisor.updateReplySpanAnswer(id: id, answer: ans) },
          onRemove: { id in supervisor.removeReplySpan(id: id) }
        )
      }

      if let target = composerReplyTarget {
        replyTargetPillBar(target)
      }

      if supervisor.isBusy && composerMode != .startTask {
        if !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !composerImages.isEmpty {
          busySendChoice
        }
      }

      if !composerImages.isEmpty {
        attachmentStrip(composerImages) { removeId in
          composerImages.removeAll { $0.id == removeId }
        }
      }

      floatingPillBar

      if composerMode == .startTask || activeProjectAndSubchannel.project != nil {
        Text(activeTargetLabel)
          .font(.caption2)
          .foregroundStyle(WorkspaceTheme.muted)
          .lineLimit(1)
          .frame(maxWidth: .infinity, alignment: .trailing)
      }
    }
    .frame(maxWidth: 740)
    .padding(.horizontal, WorkspaceTheme.Spacing.x5)
    .padding(.bottom, WorkspaceTheme.Spacing.x3)
    .padding(.top, 8)
    .frame(maxWidth: .infinity)
    .background(
      WorkspaceTheme.canvas.opacity(0.96)
        .overlay(alignment: .top) {
          Rectangle()
            .fill(WorkspaceTheme.edge.opacity(0.6))
            .frame(height: 0.5)
        }
    )
  }

  private var floatingPillBar: some View {
    let trimmed = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
    let canSend = !trimmed.isEmpty || !composerImages.isEmpty
    let isMultiline = composerText.contains("\n") || composerText.count > 72

    return HStack(alignment: isMultiline ? .bottom : .center, spacing: 8) {
      Button {
        showAttachPopover.toggle()
      } label: {
        Image(systemName: "plus")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(composerImages.isEmpty ? WorkspaceTheme.ink.opacity(0.75) : WorkspaceTheme.live)
          .frame(width: 32, height: 32)
          .background(
            (composerImages.isEmpty ? WorkspaceTheme.muted : WorkspaceTheme.live).opacity(0.14),
            in: Circle()
          )
          .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .disabled(composerImages.count >= WorkspaceImageAttachment.maxAttachments)
      .help("Attach or paste up to \(WorkspaceImageAttachment.maxAttachments) images")
      .popover(isPresented: $showAttachPopover, arrowEdge: .top) {
        VStack(alignment: .leading, spacing: 4) {
          Button {
            showAttachPopover = false
            composerStatusNote = nil
            let picked = WorkspaceImageAttachment.pickImages(limit: max(1, WorkspaceImageAttachment.maxAttachments - composerImages.count))
            appendAttachments(picked, to: &composerImages)
          } label: {
            Label("Photo or Screenshot…", systemImage: "photo.on.rectangle")
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
          }
          .buttonStyle(.plain)

          Button {
            showAttachPopover = false
            let pasted = WorkspaceImageAttachment.fromPasteboard(limit: max(1, WorkspaceImageAttachment.maxAttachments - composerImages.count))
            if pasted.isEmpty {
              composerStatusNote = "Clipboard has no image to attach."
            } else {
              composerStatusNote = nil
              appendAttachments(pasted, to: &composerImages)
            }
          } label: {
            Label("Paste Image from Clipboard", systemImage: "doc.on.clipboard")
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
          }
          .buttonStyle(.plain)

          Divider()
            .padding(.vertical, 2)

          Button {
            showAttachPopover = false
            secretHandoffTargetKey = nil
            secretHandoffEnvName = nil
            showSecretHandoffSheet = true
          } label: {
            Label("Send Secret to Agent (Masked)…", systemImage: "key.fill")
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
          }
          .buttonStyle(.plain)
        }
        .padding(6)
        .frame(width: 230)
      }

      TextField(composerPlaceholder, text: $composerText, axis: .vertical)
        .shiftReturnInsertsNewline()
        .textFieldStyle(.plain)
        .font(WorkspaceTheme.Typography.chatBody)
        .lineLimit(1...6)
        .focused($composerFocused)
        .padding(.vertical, 7)
        .onChange(of: composerText) { _, newValue in
          let remaining = max(0, WorkspaceImageAttachment.maxAttachments - composerImages.count)
          guard remaining > 0 else { return }
          let extracted = WorkspaceImageAttachment.extractInlineLocalImages(from: newValue, limit: remaining)
          if !extracted.attachments.isEmpty {
            composerText = extracted.cleanedText
            composerStatusNote = nil
            appendAttachments(extracted.attachments, to: &composerImages)
          }
        }
        .onSubmit {
          sendFromWorkspace()
        }
        // ⌥↩ while a reply runs: the other choice for this one message.
        .onKeyPress(.return, phases: .down) { press in
          guard press.modifiers.contains(.option), supervisor.isBusy, composerMode != .startTask else { return .ignored }
          sendFromWorkspace(override: supervisor.busySendBehavior.other)
          return .handled
        }

      if composerMode == .startTask {
        Button {
          composerClaimInPaseo.toggle()
        } label: {
          Label("Start in \(defaultAgentLocationName)", systemImage: composerClaimInPaseo ? "bolt.fill" : "bolt")
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
              (composerClaimInPaseo ? WorkspaceTheme.live : WorkspaceTheme.muted).opacity(0.16),
              in: Capsule()
            )
            .foregroundStyle(composerClaimInPaseo ? WorkspaceTheme.live : WorkspaceTheme.muted)
        }
        .buttonStyle(.plain)
        .help(composerClaimInPaseo
          ? "Claim & launch \(defaultAgentLocationName) coding session on submit"
          : "Queue task without starting an agent session")
      }

      if activeChannel != .general && composerMode == .chat {
        Button {
          withAnimation(.easeOut(duration: 0.16)) {
            inlineChatOpen.toggle()
          }
        } label: {
          Image(systemName: "bubble.left.and.bubble.right")
            .font(.caption.weight(.semibold))
            .frame(width: 30, height: 30)
          .background(
            (inlineChatOpen ? WorkspaceTheme.live : WorkspaceTheme.muted).opacity(0.14),
            in: Capsule()
          )
          .foregroundStyle(inlineChatOpen ? WorkspaceTheme.live : WorkspaceTheme.muted)
        }
        .buttonStyle(.plain)
        .help(inlineChatOpen ? "Minimize Supervisor chat drawer" : "Show Supervisor chat history")
        .accessibilityLabel(inlineChatOpen ? "Minimize Supervisor chat drawer" : "Show Supervisor chat history")
        .accessibilityValue("\(supervisor.messages.count) messages")
      }

      let isDictatingSupervisor = dictation.activeSlotKey == "supervisor-composer"
      Button {
        if !isDictatingSupervisor && SupervisorOnCall.shared.enabled && !SupervisorOnCall.shared.muted {
          SupervisorOnCall.shared.pause("Paused while dictating to chat.")
        }
        dictation.toggle(slotKey: "supervisor-composer", currentText: { composerText }) { updated in
          composerText = updated
        }
      } label: {
        Image(systemName: isDictatingSupervisor ? "stop.fill" : "mic")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(isDictatingSupervisor ? WorkspaceTheme.alert : appearance.inkSecondary)
          .frame(width: 30, height: 30)
          .background(
            isDictatingSupervisor ? WorkspaceTheme.alert.opacity(0.16) : appearance.surfaceActive.opacity(0.55),
            in: Circle()
          )
          .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .disabled(isDictatingSupervisor && dictation.isFinishing)
      .help(isDictatingSupervisor ? (dictation.isFinishing ? "Finishing dictation…" : "Stop dictation") : "Dictate straight to Supervisor")
      .accessibilityLabel(isDictatingSupervisor ? "Stop dictation" : "Dictate message")

      SupervisorOnCallComposerButton {
        if dictation.activeSlotKey != nil { dictation.stop() }
      }

      Button {
        sendFromWorkspace()
      } label: {
        Group {
          if supervisor.isSending && !canSend {
            ProgressView()
              .controlSize(.small)
          } else {
            Image(systemName: "arrow.up")
              .font(.system(size: 14, weight: .bold))
              .foregroundStyle(canSend ? appearance.accentForeground : appearance.muted)
          }
        }
        .frame(width: 32, height: 32)
        .background(
          canSend ? appearance.accent : appearance.surfaceActive,
          in: Circle()
        )
      }
      .buttonStyle(.plain)
      .disabled(!canSend || (isDictatingSupervisor && dictation.isFinishing))
      .help(supervisor.isBusy
        ? "\(supervisor.busySendBehavior.busyLabel) (⌥↩: \(supervisor.busySendBehavior.other == .sendNow ? "Send anyway" : "Queue instead"))"
        : "Send to Supervisor")
      .accessibilityLabel(supervisor.isBusy ? supervisor.busySendBehavior.busyLabel : "Send to Supervisor")
      .contextMenu {
        if supervisor.isBusy && canSend && composerMode != .startTask {
          Button("Queue message") { sendFromWorkspace(override: .queue) }
          Button("Send anyway") { sendFromWorkspace(override: .sendNow) }
        }
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .workspaceGlassCapsule(cornerRadius: WorkspaceTheme.pillRadius, focused: composerFocused)
    .overlay(
      RoundedRectangle(cornerRadius: WorkspaceTheme.pillRadius, style: .continuous)
        .strokeBorder(isDropTargeted ? WorkspaceTheme.live : Color.clear, lineWidth: 2)
    )
    .onDrop(of: [.fileURL, .image], isTargeted: $isDropTargeted) { providers in
      Task {
        let dropped = await WorkspaceImageAttachment.fromDropProviders(
          providers,
          limit: max(1, WorkspaceImageAttachment.maxAttachments - composerImages.count)
        )
        await MainActor.run {
          composerStatusNote = nil
          appendAttachments(dropped, to: &composerImages)
        }
      }
      return true
    }
  }

  private var inlineSupervisorSheet: some View {
    VStack(spacing: 0) {
      HStack {
        Label("Supervisor Chat (\(supervisor.messages.count))", systemImage: "bubble.left.and.bubble.right")
          .font(.caption.weight(.semibold))
          .foregroundStyle(WorkspaceTheme.muted)
        Spacer()
        Button("Full General ↗") {
          nav.selectedChannel = .general
        }
        .buttonStyle(.borderless)
        .font(.caption)
        Button("Minimize") {
          inlineChatOpen = false
        }
        .buttonStyle(.borderless)
        .font(.caption)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 8)

      WorkspaceHairline(leadingInset: 0)

      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          if supervisor.messages.isEmpty {
            Text("No messages yet — ask anything or drop screenshots below.")
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(WorkspaceTheme.muted)
          } else {
            supervisorMessagesView(Array(supervisor.messages.suffix(12)))
          }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .frame(maxHeight: 220)
    }
    .workspaceCardSurface(cornerRadius: 18)
  }

  private func attachmentStrip(_ items: [WorkspaceImageAttachment], onRemove: @escaping (String) -> Void) -> some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(items) { item in
          ZStack(alignment: .topTrailing) {
            Image(nsImage: item.preview)
              .resizable()
              .scaledToFill()
              .frame(width: 64, height: 64)
              .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
              .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                  .strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5)
              )
            Button {
              onRemove(item.id)
            } label: {
              Image(systemName: "xmark.circle.fill")
                .font(.system(size: 15))
                .foregroundStyle(.white, .black.opacity(0.75))
            }
            .buttonStyle(.plain)
            .offset(x: 4, y: -4)
          }
          .padding(.top, 4)
          .padding(.trailing, 4)
        }
      }
    }
  }

  private func appendAttachments(_ incoming: [WorkspaceImageAttachment], to target: inout [WorkspaceImageAttachment]) {
    for item in incoming where target.count < WorkspaceImageAttachment.maxAttachments {
      if !target.contains(item) {
        target.append(item)
      }
    }
  }

  private var chatPulseSnapshot: SupervisorChatPulseSnapshot {
    cachedChatPulse
  }

  @ViewBuilder
  private var chatPulseBar: some View {
    let pulse = chatPulseSnapshot
    if !pulse.isEmpty {
      HStack(spacing: 8) {
        if !pulse.pendingApprovals.isEmpty {
          let count = pulse.pendingApprovals.count
          Button {
            showPulseApprovalsPopover.toggle()
          } label: {
            HStack(spacing: 6) {
              Circle()
                .fill(appearance.caution)
                .frame(width: 6, height: 6)
              Text(count == 1 ? "1 approval in chat" : "\(count) approvals in chat")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(appearance.ink)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(appearance.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
          }
          .buttonStyle(.plain)
          .popover(isPresented: $showPulseApprovalsPopover, arrowEdge: .top) {
            chatPulseApprovalsPopover(pulse.pendingApprovals)
          }
        }

        if !pulse.dispatchedAgents.isEmpty {
          let count = pulse.workingAgents.count
          Button {
            showPulseAgentsPopover.toggle()
          } label: {
            HStack(spacing: 6) {
              Image(systemName: "record.circle")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(appearance.accent)
              Text(count > 0 ? "Agents · \(count) working" : "Agents in this chat")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(appearance.ink)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(appearance.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
          }
          .buttonStyle(.plain)
          .popover(isPresented: $showPulseAgentsPopover, arrowEdge: .top) {
            chatPulseAgentsPopover(pulse.dispatchedAgents)
          }
        }

        Spacer(minLength: 0)
      }
    }
  }

  private func chatPulseApprovalsPopover(_ items: [PendingChatApproval]) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("Waiting for you (\(items.count))")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(appearance.ink)
        Spacer()
        if items.count > 1 {
          WorkspaceActionButton(prominent: true, small: true) {
            let cmd = ApprovalCodeParser.approveAllCommand(for: items.map(\.promptItem))
            showPulseApprovalsPopover = false
            Task { _ = await supervisor.sendMessage(cmd) }
          } label: {
            Text("Approve all (\(items.count))")
          }
        }
      }

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      ScrollView {
        VStack(alignment: .leading, spacing: 8) {
          ForEach(items) { item in
            VStack(alignment: .leading, spacing: 6) {
              Button {
                jumpToSupervisorMessage(item.messageId)
              } label: {
                HStack(alignment: .top, spacing: 6) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.label ?? "Pending confirmation #\(item.code)")
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(appearance.ink)
                      .lineLimit(2)
                      .multilineTextAlignment(.leading)
                    Text("Click to jump to this message")
                      .font(.system(size: 10.5))
                      .foregroundStyle(appearance.muted)
                  }
                  Spacer(minLength: 4)
                  Image(systemName: "arrow.up.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(appearance.muted)
                    .padding(.top, 2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .help("Scroll directly to the message waiting for you")

              HStack(spacing: 6) {
                WorkspaceActionButton(prominent: true, small: true) {
                  showPulseApprovalsPopover = false
                  Task { _ = await supervisor.sendMessage("yes \(item.code)") }
                } label: {
                  Text("Approve \(item.code)")
                }
                Button {
                  jumpToSupervisorMessage(item.messageId)
                } label: {
                  Text("Jump ↑")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(appearance.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .buttonStyle(.plain)
                Button {
                  showPulseApprovalsPopover = false
                  Task { _ = await supervisor.sendMessage("no \(item.code)") }
                } label: {
                  Text("Cancel")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(appearance.muted)
                }
                .buttonStyle(.borderless)
              }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
          }
        }
      }
      .frame(maxHeight: 280)
    }
    .padding(12)
    .frame(width: 340)
    .background(appearance.elevated)
  }

  private func chatPulseAgentsPopover(_ entries: [WorkingChatAgentEntry]) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Agents dispatched from this chat (\(entries.count))")
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(appearance.ink)

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      ScrollView {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(entries) { entry in
            HStack(spacing: 8) {
              dispatchedAgentStatusIndicator(entry.agent.status)
              VStack(alignment: .leading, spacing: 1) {
                Text(entry.agent.title)
                  .font(.system(size: 12, weight: .semibold))
                  .foregroundStyle(appearance.ink)
                  .lineLimit(1)
                HStack(spacing: 5) {
                  if let proj = entry.agent.project {
                    Text("#\(proj)")
                      .font(.caption2)
                      .foregroundStyle(appearance.muted)
                  }
                  Text(entry.agent.statusLine)
                    .font(.caption2.monospaced())
                    .foregroundStyle(dispatchedAgentStatusColor(entry.agent.status))
                }
              }
              Spacer(minLength: 4)
              Button("Jump ↑") {
                jumpToSupervisorMessage(entry.messageId)
              }
              .buttonStyle(.borderless)
              .font(.caption2.weight(.medium))
              .foregroundStyle(appearance.inkSecondary)

              Button("Open →") {
                showPulseAgentsPopover = false
                fleet.keepThread(entry.agent.threadKey)
                nav.selectedChannel = .agentChat(entry.agent.threadKey)
                Task { await fleet.loadDetail(entry.agent.threadKey) }
              }
              .buttonStyle(.borderless)
              .font(.caption2.weight(.semibold))
              .foregroundStyle(appearance.accent)
            }
            .padding(8)
            .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
          }
        }
      }
      .frame(maxHeight: 260)
    }
    .padding(12)
    .frame(width: 340)
    .background(appearance.elevated)
  }

  private func replyTargetPillBar(_ target: SupervisorReplyTarget) -> some View {
    HStack(spacing: 8) {
      Image(systemName: "arrowshape.turn.up.left.fill")
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(appearance.accent)
      switch target {
      case let .agent(_, title, project):
        Text("Replying to: \(title)\(project.map { " (#\($0))" } ?? "")")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(appearance.ink)
          .lineLimit(1)
        Text("Direct to agent")
          .font(.system(size: 10, weight: .medium))
          .foregroundStyle(appearance.accent)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(appearance.accentSoft, in: Capsule())
      case let .message(_, preview):
        Text("Replying to: \"\(preview)\"")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(appearance.ink)
          .lineLimit(1)
          .truncationMode(.tail)
      }
      Spacer(minLength: 4)
      Button {
        composerReplyTarget = nil
      } label: {
        Image(systemName: "xmark")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(appearance.muted)
          .frame(width: 18, height: 18)
          .background(appearance.surfaceActive, in: Circle())
      }
      .buttonStyle(.plain)
      .help("Clear reply target")
      .accessibilityLabel("Clear reply target")
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(appearance.accent.opacity(0.45), lineWidth: 0.75)
    )
  }

  private var composerPlaceholder: String {
    if composerMode == .startTask {
      if let proj = activeProjectAndSubchannel.project {
        return composerClaimInPaseo
          ? "Start a tracked Paseo task in #\(proj)…"
          : "Add a tracked task to #\(proj)…"
      }
      return composerClaimInPaseo
        ? "Describe a Board task to claim & run in Paseo…"
        : "Describe a new Board task…"
    }
    if let target = composerReplyTarget {
      switch target {
      case let .agent(_, title, _):
        return "Reply directly to \(title)…"
      case .message:
        return "Reply to Supervisor message…"
      }
    }
    switch activeChannel {
    case .general:
      return "Message Supervisor (drop or attach screenshots)…"
    case let .project(name):
      return "Ask Supervisor about #\(name)…"
    case let .subchannel(project, sub):
      let leaf = sub.split(separator: "/").dropFirst().joined(separator: "/")
      return "Ask Supervisor about #\(project)/\(leaf.isEmpty ? sub : leaf)…"
    case .needsYou, .projects, .tasks, .sessions, .codingWorkspace, .activity, .hosts, .schedules, .agentChat:
      return "Ask Supervisor…"
    }
  }

  private func supervisorMessage(matching messageId: String) -> SyncedSupervisorMessage? {
    if let exact = supervisor.messages.first(where: { $0.id == messageId }) {
      return exact
    }
    if let userMatch = supervisor.messages.first(where: { $0.requestId == messageId && $0.role == "user" }) {
      return userMatch
    }
    return supervisor.messages.first(where: { $0.requestId == messageId })
  }

  private func triggerSupervisorMessageJump(resolvedId: String, targetMsg: SyncedSupervisorMessage?) {
    if SupervisorChatPulseCalculator.shouldClearSearchForJump(searchQuery: searchQuery, message: targetMsg) {
      searchQuery = ""
    }
    if activeChannel != .general {
      requestedScrollMessageID = resolvedId
      nav.selectedChannel = .general
    } else {
      // Reset before setting so repeated jumps to the same message always re-trigger.
      requestedScrollMessageID = nil
      Task { @MainActor in
        requestedScrollMessageID = resolvedId
      }
    }
  }

  private func jumpToSupervisorMessage(_ messageId: String) {
    showPulseApprovalsPopover = false
    showPulseAgentsPopover = false
    if let existing = supervisorMessage(matching: messageId) {
      triggerSupervisorMessageJump(resolvedId: existing.id, targetMsg: existing)
      return
    }
    Task { @MainActor in
      let targetMsg = await supervisor.loadMessagesUntil(matching: messageId, maxPages: 8)
      triggerSupervisorMessageJump(resolvedId: targetMsg?.id ?? messageId, targetMsg: targetMsg)
    }
  }

  /// `override`: the one-message choice against the "while a reply is
  /// running" preference ("Send anyway" / "Queue instead"; also ⌥↩).
  private func sendFromWorkspace(override: BusySendBehavior? = nil) {
    if dictation.activeSlotKey == "supervisor-composer" {
      guard !dictation.isFinishing else { return }
      dictation.stop()
    }
    var rawDraft = composerText
    var imgs = composerImages
    let extracted = WorkspaceImageAttachment.extractInlineLocalImages(from: rawDraft, limit: max(0, WorkspaceImageAttachment.maxAttachments - imgs.count))
    if !extracted.attachments.isEmpty {
      rawDraft = extracted.cleanedText
      appendAttachments(extracted.attachments, to: &imgs)
    }
    let raw = rawDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty || !imgs.isEmpty else { return }

    if composerMode == .startTask {
      let scope = activeProjectAndSubchannel
      let cleanTitle = raw.isEmpty ? "Screenshot task" : String(raw.prefix(120))
      composerText = ""
      composerImages = []
      let locationLabel = defaultAgentLocationName
      composerStatusNote = composerClaimInPaseo ? "Creating task and starting in \(locationLabel)…" : "Creating Board task…"
      Task {
        let ok = await supervisor.createBoardTask(
          title: cleanTitle,
          description: raw,
          project: scope.project,
          subchannel: scope.subchannel,
          startSession: composerClaimInPaseo,
          workspace: scope.project
        )
        composerStatusNote = ok ? (composerClaimInPaseo ? "Task started in \(locationLabel)." : "Board task added.") : nil
        if ok {
          nav.selectedChannel = .tasks
        } else if composerText.isEmpty {
          composerText = rawDraft
        }
      }
      return
    }

    if let target = composerReplyTarget {
      switch target {
      case let .agent(threadKey, title, _):
        composerText = ""
        composerImages = []
        composerReplyTarget = nil
        composerStatusNote = "Sending directly to \(title)…"
        let payloadImages = imgs.map(\.fleetPayload)
        Task {
          let note = await fleet.sendWorkspaceThreadReply(
            threadKey: threadKey,
            message: raw,
            images: payloadImages
          )
          if note.isError {
            composerStatusNote = note.text
            if composerText.isEmpty { composerText = rawDraft }
            if composerImages.isEmpty && !imgs.isEmpty { composerImages = imgs }
          } else {
            composerStatusNote = "Sent to \(title)."
            await fleet.loadDetail(threadKey)
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            if composerStatusNote == "Sent to \(title)." {
              composerStatusNote = nil
            }
          }
        }
        return
      case let .message(id, _):
        let resolvedRootId = supervisor.threadIndex.resolvedThreadRootId(replyingTo: id)
        let cleanText = raw.isEmpty ? "Please inspect the attached screenshot(s)." : raw
        composerText = ""
        composerImages = []
        composerReplyTarget = nil
        composerStatusNote = nil
        Task {
          let ok = await supervisor.sendMessage(
            cleanText,
            attachments: imgs,
            override: override,
            parallel: false,
            replyToMessageId: id,
            threadRootId: resolvedRootId
          )
          if !ok {
            if composerText.isEmpty { composerText = rawDraft }
            if composerImages.isEmpty && !imgs.isEmpty { composerImages = imgs }
          } else {
            await fleet.fetchOwnerRequests()
          }
        }
        return
      }
    }

    let textToSend: String
    if case let .project(projName) = activeChannel {
      textToSend = raw.isEmpty ? "[\(projName)] Please inspect the attached screenshot(s)." : "[\(projName)] \(raw)"
      inlineChatOpen = true
    } else if case let .subchannel(projName, subName) = activeChannel {
      let leaf = subName.split(separator: "/").dropFirst().joined(separator: "/")
      let tag = leaf.isEmpty ? projName : "\(projName)/\(leaf)"
      textToSend = raw.isEmpty ? "[\(tag)] Please inspect the attached screenshot(s)." : "[\(tag)] \(raw)"
      inlineChatOpen = true
    } else if activeChannel != .general {
      textToSend = raw.isEmpty ? "Please inspect the attached screenshot(s)." : raw
      inlineChatOpen = true
    } else {
      textToSend = raw
    }
    composerText = ""
    composerImages = []
    composerStatusNote = nil
    Task {
      let ok = await supervisor.sendMessage(
        textToSend,
        attachments: imgs,
        override: override,
        parallel: false
      )
      if !ok {
        if composerText.isEmpty {
          composerText = rawDraft
        }
        if composerImages.isEmpty && !imgs.isEmpty {
          composerImages = imgs
        }
      } else {
        await fleet.fetchOwnerRequests()
      }
    }
  }

  private func installPasteMonitor() {
    guard pasteKeyMonitor == nil else { return }
    pasteKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
      MainActor.assumeIsolated {
        handleCommandVPaste(event)
      }
    }
  }

  private func removePasteMonitor() {
    if let monitor = pasteKeyMonitor {
      NSEvent.removeMonitor(monitor)
      pasteKeyMonitor = nil
    }
  }

  @MainActor
  private func handleCommandVPaste(_ event: NSEvent) -> NSEvent? {
    let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
    guard flags == .command,
          event.charactersIgnoringModifiers?.lowercased() == "v",
          let win = hostWindow,
          event.window === win else {
      return event
    }
    if let slot = focusedThreadSlot {
      let current = threadReplyImages[slot] ?? []
      guard current.count < WorkspaceImageAttachment.maxAttachments else { return event }
      let pasted = WorkspaceImageAttachment.pasteboardImagesForCommandV(limit: WorkspaceImageAttachment.maxAttachments - current.count)
      guard !pasted.isEmpty else { return event }
      appendAttachments(pasted, to: &threadReplyImages[slot, default: []])
      threadReplyFeedback[slot] = nil
      return nil
    }
    if case let .agentChat(threadKey) = activeChannel {
      let slot = "agent:\(threadKey)"
      let current = threadReplyImages[slot] ?? []
      guard current.count < WorkspaceImageAttachment.maxAttachments else { return event }
      let pasted = WorkspaceImageAttachment.pasteboardImagesForCommandV(limit: WorkspaceImageAttachment.maxAttachments - current.count)
      guard !pasted.isEmpty else { return event }
      appendAttachments(pasted, to: &threadReplyImages[slot, default: []])
      threadReplyFeedback[slot] = nil
      focusedThreadSlot = slot
      return nil
    }
    guard activeChannel.showsSupervisorBottomDock else { return event }
    guard composerImages.count < WorkspaceImageAttachment.maxAttachments else { return event }
    let pasted = WorkspaceImageAttachment.pasteboardImagesForCommandV(limit: WorkspaceImageAttachment.maxAttachments - composerImages.count)
    guard !pasted.isEmpty else { return event }
    appendAttachments(pasted, to: &composerImages)
    composerStatusNote = nil
    composerFocused = true
    return nil
  }
}

private struct WorkspaceSidebarHoverRow<Content: View>: View {
  let isActive: Bool
  var verticalPadding: CGFloat = 6
  let action: () -> Void
  @ViewBuilder let content: () -> Content

  @State private var isHovering = false

  var body: some View {
    Button(action: action) {
      content()
        .padding(.horizontal, 8)
        .padding(.vertical, verticalPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
          isActive
            ? WorkspaceTheme.surfaceActive
            : (isHovering ? WorkspaceTheme.surfaceHover : Color.clear),
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
    }
    .buttonStyle(.plain)
    .onHover { hovering in
      if hovering {
        guard !WorkspaceScrollActivity.isLiveScrolling else { return }
        isHovering = true
      } else {
        isHovering = false
      }
    }
  }
}

private struct WorkspaceHeaderIconButton: View {
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared
  let systemImage: String
  var iconSize: CGFloat = 13.5
  var isActive: Bool = false
  let help: String
  let action: () -> Void

  @State private var isHovering = false

  var body: some View {
    Button(action: action) {
      Image(systemName: systemImage)
        .font(.system(size: iconSize, weight: .regular))
        .foregroundStyle(isActive || isHovering ? appearance.ink : appearance.muted)
        .frame(width: 26, height: 26)
        .background(
          isActive
            ? appearance.surfaceActive
            : (isHovering ? appearance.surfaceHover : Color.clear),
          in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
    .buttonStyle(.plain)
    .onHover { hovering in
      if hovering {
        guard !WorkspaceScrollActivity.isLiveScrolling else { return }
        isHovering = true
      } else {
        isHovering = false
      }
    }
    .help(help)
  }
}

private struct WorkspaceAgentTabButton: View {
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared
  let title: String
  let isCurrent: Bool
  let dotColor: Color
  let help: String
  let action: () -> Void

  @State private var isHovering = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: 6) {
        Circle()
          .fill(dotColor)
          .frame(width: 6, height: 6)
        Text(title)
          .font(.system(size: 12, weight: isCurrent ? .medium : .regular))
          .foregroundStyle(isCurrent ? appearance.ink : (isHovering ? appearance.inkSecondary : appearance.muted))
          .lineLimit(1)
          .frame(maxWidth: 180, alignment: .leading)
      }
      .padding(.horizontal, 10)
      .frame(height: 26)
      .background(
        isCurrent
          ? appearance.surfaceActive
          : (isHovering ? appearance.surfaceHover : Color.clear),
        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .strokeBorder(isCurrent ? appearance.edge : Color.clear, lineWidth: 0.5)
      )
      .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
    .buttonStyle(.plain)
    .onHover { hovering in
      if hovering {
        guard !WorkspaceScrollActivity.isLiveScrolling else { return }
        isHovering = true
      } else {
        isHovering = false
      }
    }
    .help(help)
  }
}

private struct SupervisorFeedRowFingerprint: Equatable {
  let message: SyncedSupervisorMessage
  let isHighlighted: Bool
  let showsActions: Bool
  let hasDraftSpans: Bool
  let isSending: Bool
  let isUpdatingBudget: Bool
  let isExpandedUser: Bool
  let isExpandedTrace: Bool
  let surfaceScheme: WorkspaceSurfaceScheme
  let accentTheme: WorkspaceAccentTheme
  let messagesRevision: UInt64
  let pendingApprovalCodes: Set<String>
  let fleetStateRevision: UInt64
  let usesCodexPlan: Bool
  let budgetExceeded: Bool
  let budgetSpentUsd: Double?
  let budgetEffectiveLimit: Double?
}

@MainActor
final class SupervisorWorkspaceDerivedCache: ObservableObject {
  var pulseKey: String = ""
  var chatPulse = SupervisorChatPulseSnapshot(pendingApprovals: [], workingAgents: [])
  var pendingApprovalCodes: Set<String> = []

  var fleetWatchesKey: String = ""
  var threadsByKey: [String: FleetThread] = [:]
  var backgroundWatches: [SupervisorWorkspaceView.SupervisorBackgroundWatch] = []

  var sidebarKey: SupervisorWorkspaceView.SidebarDerivedCacheKey?
  var sessionBriefs: [SupervisorSessionBrief] = []
  var decisionItems: [SupervisorDecisionItem] = []
  var openQuestionThreadKeys: Set<String> = []
  var projectDisplayNameMap: [String: String] = [:]
  var projectChannels: [SupervisorChannelSummary] = []
  var pinnedSidebarProjects: [SupervisorChannelSummary] = []
  var pinnedSessions: [SupervisorSessionBrief] = []
  var recentSessions: [SupervisorSessionBrief] = []
  var statusBuckets: [SupervisorStatusBucketGroup] = []

  var projectsSummaryKey: String = ""
  var projectsSummary: ProjectsBoardSummary = .empty

  var needsYouKey: SupervisorWorkspaceView.NeedsYouCacheKey?
  var needsYouLayout = SupervisorWorkspaceView.NeedsYouLayout()
  var availableBoardLabels: [SupervisorBoardLabel] = []
  var waitingProjectsWithoutQuestions: [ProjectBoardItem] = []
}

private struct SupervisorEquatableFeedRow<Content: View>: View, Equatable {
  let fingerprint: SupervisorFeedRowFingerprint
  @ViewBuilder let build: () -> Content

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.fingerprint == rhs.fingerprint
  }

  var body: some View {
    build()
  }
}

private struct TranscriptLayout: Equatable {
  let content: CGSize
  let viewport: CGSize
  let atBottom: Bool
}

/// Owns all pixel/scroll-bottom state locally so scrolling never invalidates
/// the root `SupervisorWorkspaceView` (Sidebar, Top Header, or Right Rail).
/// Kept warm across `.general` ↔ `.needsYou` switches via `isActive` so
/// returning to Chat skips rebuilding and skips redundant `scrollTo` passes.
/// Uses `VStack` with the bottom anchor on the padded container so
/// `scrollTo(.bottom)` lands at exact `gap == 0` across reflows and resizes
/// without `LazyVStack` estimated-row anchor reversion on macOS 26.
private struct SupervisorTranscriptScrollView<Content: View, ThreadOverlay: View>: View {
  let isActive: Bool
  let presentation: Int
  let messageIDs: [String]
  @Binding var requestedScrollMessageID: String?
  @Binding var highlightedMessageID: String?
  let focusedThreadRootID: String?
  let appearance: WorkspaceAppearanceStore
  @ViewBuilder let content: () -> Content
  @ViewBuilder let threadOverlay: (String) -> ThreadOverlay

  @State private var transcriptLayout: TranscriptLayout?
  @State private var isAtBottom = true

  var body: some View {
    ScrollViewReader { proxy in
      ZStack(alignment: .bottomTrailing) {
        ScrollView {
          VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x4) {
            content()
          }
          .padding(.horizontal, WorkspaceTheme.Spacing.x6)
          .padding(.top, WorkspaceTheme.Spacing.x4)
          .padding(.bottom, WorkspaceTheme.Spacing.x5)
          .frame(maxWidth: 780, alignment: .leading)
          .frame(maxWidth: .infinity)
          .id("workspace-bottom-anchor")
          .onGeometryChange(for: TranscriptLayout?.self) { geometry in
            guard let visible = geometry.bounds(of: .scrollView) else { return nil }
            return TranscriptLayout(
              content: geometry.size,
              viewport: visible.size,
              atBottom: visible.maxY >= geometry.size.height - 8
            )
          } action: { layout in
            guard let layout else { return }
            let prev = transcriptLayout
            let resized = layout.content != prev?.content || layout.viewport != prev?.viewport
            transcriptLayout = layout
            guard isActive else { return }
            if resized && isAtBottom && !layout.atBottom {
              proxy.scrollTo("workspace-bottom-anchor", anchor: .bottom)
            } else {
              isAtBottom = layout.atBottom
            }
          }
        }

        if !isAtBottom {
          Button {
            isAtBottom = true
            withAnimation(.easeOut(duration: 0.18)) {
              proxy.scrollTo("workspace-bottom-anchor", anchor: .bottom)
            }
          } label: {
            HStack(spacing: 5) {
              Image(systemName: "arrow.down")
                .font(.system(size: 11, weight: .semibold))
              Text("Latest")
                .font(.system(size: 11.5, weight: .medium))
            }
            .foregroundStyle(appearance.ink)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(appearance.elevated, in: Capsule())
            .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 1))
          }
          .buttonStyle(.plain)
          .padding(.trailing, 18)
          .padding(.bottom, 12)
          .help("Jump to latest messages")
        }
      }
      .onChange(of: isActive) { wasActive, nowActive in
        guard !wasActive && nowActive else { return }
        if let pending = requestedScrollMessageID {
          performJump(pending, proxy: proxy)
        } else if !(isAtBottom && transcriptLayout?.atBottom == true) {
          isAtBottom = true
          proxy.scrollTo("workspace-bottom-anchor", anchor: .bottom)
        }
      }
      .onChange(of: presentation, initial: true) { _, _ in
        if let pending = requestedScrollMessageID {
          performJump(pending, proxy: proxy)
        } else {
          isAtBottom = true
          proxy.scrollTo("workspace-bottom-anchor", anchor: .bottom)
        }
      }
      .onChange(of: messageIDs) { old, new in
        guard !new.isEmpty, requestedScrollMessageID == nil else { return }
        if Set(old).isDisjoint(with: new) {
          isAtBottom = true
        }
        if isAtBottom && old.last != new.last {
          proxy.scrollTo("workspace-bottom-anchor", anchor: .bottom)
        }
      }
      .onChange(of: requestedScrollMessageID) { _, messageId in
        guard let messageId else { return }
        performJump(messageId, proxy: proxy)
      }
      .overlay {
        if let rootId = focusedThreadRootID {
          threadOverlay(rootId)
            .transition(.opacity.combined(with: .scale(scale: 0.97)))
        }
      }
    }
  }

  private func performJump(_ messageId: String, proxy: ScrollViewProxy) {
    isAtBottom = false
    highlightedMessageID = messageId
    requestedScrollMessageID = nil
    let anchor = SupervisorChatPulseCalculator.messageScrollAnchorID(for: messageId)
    Task { @MainActor in
      await Task.yield()
      proxy.scrollTo(anchor, anchor: .center)
      try? await Task.sleep(nanoseconds: 90_000_000)
      proxy.scrollTo(anchor, anchor: .center)
      try? await Task.sleep(nanoseconds: 2_800_000_000)
      if highlightedMessageID == messageId {
        highlightedMessageID = nil
      }
    }
  }
}

private struct AgentChatMessageRowView: View, Equatable {
  let id: String
  let speaker: String
  let senderNote: String?
  let isOwner: Bool
  let relativeTime: String?
  let text: String
  let showSpeakerHeader: Bool
  let isExpanded: Bool
  let isLongUser: Bool
  let surfaceScheme: WorkspaceSurfaceScheme
  let accentTheme: WorkspaceAccentTheme
  let onToggleExpand: () -> Void
  let onCopy: () -> Void

  static func == (lhs: AgentChatMessageRowView, rhs: AgentChatMessageRowView) -> Bool {
    lhs.id == rhs.id
      && lhs.speaker == rhs.speaker
      && lhs.senderNote == rhs.senderNote
      && lhs.isOwner == rhs.isOwner
      && lhs.relativeTime == rhs.relativeTime
      && lhs.text == rhs.text
      && lhs.showSpeakerHeader == rhs.showSpeakerHeader
      && lhs.isExpanded == rhs.isExpanded
      && lhs.isLongUser == rhs.isLongUser
      && lhs.surfaceScheme == rhs.surfaceScheme
      && lhs.accentTheme == rhs.accentTheme
  }

  var body: some View {
    if isOwner {
      let displayText = isExpanded ? text : SupervisorWorkspaceView.collapsedUserPreview(text)
      let headerLabel: String = {
        let base = senderNote ?? (speaker.isEmpty ? "You" : speaker)
        if let relativeTime {
          return "\(base) · \(relativeTime)"
        }
        return base
      }()

      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Text(headerLabel)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(WorkspaceTheme.muted)
            .lineLimit(1)
          Spacer(minLength: 0)
        }
        WorkspaceMarkdownContent(
          blocks: WorkspaceMarkdownParser.parse(displayText),
          bodyFont: WorkspaceTheme.Typography.chatBody,
          textColor: WorkspaceTheme.ink
        )
        .equatable()

        if isLongUser {
          Button(action: onToggleExpand) {
            HStack(spacing: 4) {
              Text(isExpanded ? "Show less" : "Show more")
              Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                .font(.system(size: 9.5, weight: .semibold))
            }
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(WorkspaceTheme.inkSecondary)
            .padding(.top, 2)
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.horizontal, 15)
      .padding(.vertical, 12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        WorkspaceTheme.surface(for: surfaceScheme),
        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(WorkspaceTheme.edge(for: surfaceScheme), lineWidth: 0.5)
      )
      .contextMenu {
        Button("Copy") { onCopy() }
      }
    } else {
      let milestones = SupervisorMilestoneParser.parse(from: text)
      VStack(alignment: .leading, spacing: 6) {
        if showSpeakerHeader {
          HStack(spacing: 8) {
            Text(senderNote ?? speaker)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(WorkspaceTheme.muted)
              .lineLimit(1)
            if let relativeTime {
              Text(relativeTime)
                .font(WorkspaceTheme.Typography.dataMono)
                .foregroundStyle(WorkspaceTheme.muted.opacity(0.8))
            }
            Spacer(minLength: 0)
          }
        }
        WorkspaceMilestoneStrip(milestones: milestones)
        WorkspaceMarkdownContent(
          blocks: WorkspaceMarkdownParser.parse(text),
          bodyFont: WorkspaceTheme.Typography.chatBody,
          textColor: WorkspaceTheme.ink
        )
        .equatable()
      }
      .padding(.vertical, 2)
      .frame(maxWidth: .infinity, alignment: .leading)
      .contextMenu {
        Button("Copy") { onCopy() }
      }
    }
  }
}

private struct WorkspaceWindowDragArea: NSViewRepresentable {
  func makeNSView(context: Context) -> NSView {
    let view = DraggableHeaderView()
    view.wantsLayer = false
    return view
  }

  func updateNSView(_ nsView: NSView, context: Context) {}

  private final class DraggableHeaderView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }
  }
}

private struct WorkspaceWindowAccessor: NSViewRepresentable {
  @Binding var window: NSWindow?

  func makeNSView(context: Context) -> NSView {
    let view = NSView(frame: .zero)
    DispatchQueue.main.async {
      if self.window !== view.window {
        self.window = view.window
      }
    }
    return view
  }

  func updateNSView(_ nsView: NSView, context: Context) {
    DispatchQueue.main.async {
      if self.window !== nsView.window {
        self.window = nsView.window
      }
    }
  }
}

/// One line under the conversation saying where the current Supervisor turn
/// stands (SupervisorTurnStatus): a spinner while it moves, a warning when it
/// has stopped moving or main is out of reach.
struct SupervisorTurnStatusRow: View {
  let status: SupervisorTurnStatus

  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      if status.showsSpinner {
        ProgressView()
          .controlSize(.small)
      } else {
        Image(systemName: status.kind == .offline ? "wifi.slash" : "exclamationmark.triangle.fill")
          .foregroundStyle(.orange)
          .font(.caption)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(status.headline)
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(status.kind == .stalled || status.kind == .offline ? Color.orange : WorkspaceTheme.muted)
        if let detail = status.detail {
          Text(detail)
            .font(.caption2)
            .foregroundStyle(WorkspaceTheme.muted)
        }
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("Supervisor: \(status.headline)\(status.detail.map { ". " + $0 } ?? "")")
    .accessibilityIdentifier("supervisor-turn-status")
  }
}
