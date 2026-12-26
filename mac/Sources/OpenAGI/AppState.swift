import AppKit
import Foundation
import SwiftUI
import UserNotifications

// Single source of truth for menubar state. Health, recent activity, budget,
// and audit findings poll from the daemon's HTTP API. Auth token is loaded
// from the env file the wizard wrote on first run.

@MainActor
final class AppState: ObservableObject {
  static let shared = AppState()

  // Daemon connection
  let baseURL: URL = URL(string: "http://127.0.0.1:43210")!
  @Published var status: HealthStatus = .unknown

  // Health snapshot
  @Published var providerName: String = "—"
  // Missing health data is unknown, not evidence that a saved key disappeared.
  @Published var providerConfigured: Bool? = nil
  var providerSetupStatus: ProviderSetupStatus {
    ProviderSetupStatus.resolve(
      daemonResponding: status != .unknown && status != .down,
      configured: providerConfigured
    )
  }
  @Published var memoryShort: Int = 0
  @Published var memoryMedium: Int = 0
  @Published var memoryLong: Int = 0
  @Published var spentToday: Double = 0
  @Published var spentLimit: Double = 10
  @Published var findings: [Finding] = []
  @Published var recentSessions: [SessionSummary] = []
  @Published var topTasks: [TaskSummary] = []
  @Published var tasksLoaded = false
  @Published var tasksUnavailable = false
  @Published var paused: Bool = false

  nonisolated static let showsInDockDefaultsKey = "openagi.mac.showsInDock"
  @Published var showsInDock: Bool = AppState.defaultShowsInDock()

  nonisolated static func defaultShowsInDock(defaults: UserDefaults = .standard) -> Bool {
    guard let stored = defaults.object(forKey: showsInDockDefaultsKey) as? Bool else {
      return true
    }
    return stored
  }

  func setShowsInDock(_ enabled: Bool, defaults: UserDefaults = .standard) {
    showsInDock = enabled
    defaults.set(enabled, forKey: Self.showsInDockDefaultsKey)
    AppDelegate.applyActivationPolicy(showsInDock: enabled)
  }

  // Remote "main" pointer for proactive outreach. When set, OutreachConsumer
  // points at this URL/token (a separate host from the local daemon above) and
  // durably pulls the outreach feed. Persisted in UserDefaults; the wizard or a
  // `defaults write` seeds it.
  @Published var outreachRemoteURL: String = UserDefaults.standard.string(forKey: "outreachRemoteURL") ?? ""
  @Published var outreachToken: String = UserDefaults.standard.string(forKey: "outreachToken") ?? ""

  func setOutreachMain(url: String, token: String) {
    outreachRemoteURL = url
    outreachToken = token
    UserDefaults.standard.set(url, forKey: "outreachRemoteURL")
    UserDefaults.standard.set(token, forKey: "outreachToken")
    OutreachConsumer.shared.reconfigure(url: url, token: token)
  }

  // Remote capture target. Empty means the local daemon, preserving the
  // existing default. Seed with defaults write app.openagi.daemon daemonBaseURL.
  @Published var captureRemoteURL: String = UserDefaults.standard.string(forKey: "daemonBaseURL") ?? ""
  @Published var captureRemoteToken: String = UserDefaults.standard.string(forKey: "daemonToken") ?? ""

  func setCaptureMain(url: String, token: String) {
    captureRemoteURL = url
    captureRemoteToken = token
    UserDefaults.standard.set(url, forKey: "daemonBaseURL")
    UserDefaults.standard.set(token, forKey: "daemonToken")
  }

  // Stable per-install machine id stamped on every observation batch so a
  // main receiving capture from several nodes can tell the streams apart.
  nonisolated static func sourceMachineId() -> String {
    let key = "sourceMachineId"
    if let existing = UserDefaults.standard.string(forKey: key), !existing.isEmpty { return existing }
    let fresh = UUID().uuidString
    UserDefaults.standard.set(fresh, forKey: key)
    return fresh
  }

  private var pollTimer: Timer?
  private var sseTask: URLSessionDataTask?
  private var sseSession: URLSession?

  enum HealthStatus { case unknown, healthy, degraded, down }

  /// Why the daemon is unreachable. `.serving` while /health answers.
  ///
  /// `status == .down` is set by any failed /health fetch, so on its own it
  /// cannot tell "the process is gone" from "the process is alive, still owns
  /// port 43210, and stopped answering". The user hit the second case for 25
  /// hours — daemon in process state T, socket LISTENing, /health timing out —
  /// and the tray could only say "daemon offline", which is false for a running
  /// process and points at the wrong fix. A wedged daemon needs its port holder
  /// force-quit before a respawn can bind; a missing one just needs starting.
  enum DaemonReachability { case serving, notRunning, notResponding }
  @Published var reachability: DaemonReachability = .serving
  /// Cached by pollOnce so SwiftUI never launches `lsof` while rendering the
  /// tray menu. restart(force:) still revalidates ownership synchronously at
  /// the moment the user clicks, before it signals any listener.
  @Published var daemonManagedExternally: Bool = false

  @Published var lastError: String? = nil
  @Published var consecutiveFailures: Int = 0
  private var autoRestartBackoffCount: Int = 0

  nonisolated static func shouldAutoRestart(
    consecutiveFailures: Int,
    processRunning: Bool,
    timeSinceLastRestart: TimeInterval,
    timeSinceLastSpawn: TimeInterval,
    backoffCount: Int
  ) -> Bool {
    if processRunning {
      // Give a freshly spawned Node daemon time to finish startup SQLite/index
      // warmup before health-probe failures can terminate it, and back off
      // exponentially so transient event-loop pauses never cause a restart storm.
      guard timeSinceLastSpawn >= 120 else { return false }
      guard consecutiveFailures >= 5 else { return false }
      let requiredCooldown = min(600.0, 60.0 * pow(2.0, Double(min(max(0, backoffCount), 4))))
      return timeSinceLastRestart > requiredCooldown
    }
    return consecutiveFailures >= 3 && timeSinceLastRestart > 60
  }

  struct Finding: Identifiable, Codable, Equatable {
    var id: String { "\(severity):\(area):\(note)" }
    let severity: String
    let area: String
    let note: String
  }

  struct SessionSummary: Identifiable, Codable, Equatable {
    var id: String { sessionId }
    let sessionId: String
    let lastMessage: String
    let updatedAt: String
    enum CodingKeys: String, CodingKey {
      case sessionId = "id"
      case lastMessage
      case updatedAt
    }
  }

  struct TaskSummary: Identifiable, Codable, Equatable {
    let id: String
    let title: String
    let bucket: String
    let priority: Int
    let queue: String
    let source: String?
    let sourceUrl: String?
  }

  struct TasksResponse: Codable {
    let tasks: [TaskSummary]?
  }

  // MARK: — Auth

  // Cached .env token keyed by file modification date so SwiftUI body passes
  // (e.g. mediaAuthContext) never execute synchronous mkdir + file reads on
  // every render frame.
  private var cachedEnvToken: String? = nil
  private var cachedEnvTokenModDate: Date? = nil
  private var cachedEnvTokenCheckedAt: Date? = nil

  func authToken() -> String? {
    if let env = ProcessInfo.processInfo.environment["OPENAGI_AUTH_TOKEN"], !env.isEmpty { return env }
    let now = Date()
    if let checkedAt = cachedEnvTokenCheckedAt, now.timeIntervalSince(checkedAt) < 2.0 {
      return cachedEnvToken
    }
    cachedEnvTokenCheckedAt = now
    let envURL = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".openagi", isDirectory: true)
      .appendingPathComponent(".env")
    let modDate = (try? FileManager.default.attributesOfItem(atPath: envURL.path)[.modificationDate]) as? Date
    if modDate != nil && modDate == cachedEnvTokenModDate {
      return cachedEnvToken
    }
    let token = Self.readEnvFile()["OPENAGI_AUTH_TOKEN"]
    cachedEnvToken = token
    cachedEnvTokenModDate = modDate
    return token
  }

  func voiceConnection() throws -> VoiceConnection {
    let pairing = try? Data(contentsOf: Self.dataDir().appendingPathComponent("node.json"))
    let source = VoiceConnection.source(captureURL: captureRemoteURL, captureToken: captureRemoteToken, nodePairing: pairing,
                                        outreachURL: outreachRemoteURL, outreachToken: outreachToken)
    switch source {
    case let .remote(base, token): return try VoiceConnection(base: base, token: token)
    case .localDaemon: return try VoiceConnection(base: baseURL.absoluteString, token: authToken() ?? "")
    }
  }

  static func readEnvFile() -> [String: String] {
    let path = dataDir().appendingPathComponent(".env")
    guard let text = try? String(contentsOf: path, encoding: .utf8) else { return [:] }
    var out: [String: String] = [:]
    for raw in text.split(separator: "\n") {
      let line = raw.trimmingCharacters(in: .whitespaces)
      guard !line.isEmpty, !line.hasPrefix("#"), let eq = line.firstIndex(of: "=") else { continue }
      let key = String(line[..<eq]).trimmingCharacters(in: .whitespaces)
      let val = String(line[line.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
      out[key] = val
    }
    return out
  }

  // Non-isolated so DaemonController (and any future non-main-actor code) can call it.
  nonisolated static func dataDir() -> URL {
    let home = FileManager.default.homeDirectoryForCurrentUser
    let dir = home.appendingPathComponent(".openagi", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  // MARK: — Polling

  // Cached login-item status so TrayMenu never invokes synchronous
  // SMAppService.mainApp.status XPC inside SwiftUI body evaluations.
  @Published var loginItemEnabled: Bool = false
  private var loginItemObserver: NSObjectProtocol?

  func refreshLoginItemStatus() {
    Task.detached(priority: .utility) {
      let enabled = LoginItem.isEnabled
      await MainActor.run { [weak self] in
        guard let self, self.loginItemEnabled != enabled else { return }
        self.loginItemEnabled = enabled
      }
    }
  }

  func setLoginItemEnabled(_ enabled: Bool) {
    if loginItemEnabled != enabled { loginItemEnabled = enabled }
    Task.detached(priority: .userInitiated) {
      LoginItem.setEnabled(enabled)
      let actual = LoginItem.isEnabled
      await MainActor.run { [weak self] in
        guard let self, self.loginItemEnabled != actual else { return }
        self.loginItemEnabled = actual
      }
    }
  }

  private var lastDetailPollAt: Date = .distantPast
  private var lastHealthPollAt: Date = .distantPast

  func startPolling() {
    pollTimer?.invalidate()
    refreshLoginItemStatus()
    if loginItemObserver == nil {
      loginItemObserver = NotificationCenter.default.addObserver(
        forName: NSApplication.didBecomeActiveNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor in self?.refreshLoginItemStatus() }
      }
    }
    pollTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
      Task { await self?.pollOnce() }
    }
    Task { await pollOnce(forceDetails: true) }
  }

  func stopPolling() {
    pollTimer?.invalidate()
    pollTimer = nil
  }

  // Latched per launch: a fresh install gets walked to the setup wizard
  // exactly once instead of sitting silent behind a menubar icon. (The
  // single biggest onboarding failure was the app launching, starting an
  // unconfigured daemon, and never showing the user ANYTHING.)
  private var offeredSetupThisLaunch = false

  nonisolated static func shouldAutoShowOnboarding(
    firstRun: Bool?,
    alreadyOfferedThisLaunch: Bool,
    defaults: UserDefaults = .standard
  ) -> Bool {
    guard firstRun == true, !alreadyOfferedThisLaunch else { return false }
    return !defaults.bool(forKey: WorkspaceOnboardingViewModel.completedDefaultsKey)
  }

  private var checkingHealth = false
  private var refreshingDetails = false

  private func pollHealth() async -> Bool {
    // Both SSE and the timer ask for a refresh. One slow request must count
    // as one failure, even if multiple events arrive while it is outstanding.
    guard !checkingHealth else { return false }
    checkingHealth = true
    defer { checkingHealth = false }
    // Always probe /health on its own so we can distinguish "daemon is dead"
    // from "daemon is up but /audit is throwing".
    do {
      // 4s, not URLSession's 60s default. A wedged-but-listening daemon still
      // completes the TCP handshake out of the kernel's accept queue and then
      // never answers, so the default leaves this request hanging for a full
      // minute — during which the tray keeps showing the last good status
      // ("● online") for a daemon serving nothing, while the 5s timer stacks a
      // dozen more doomed requests behind it. A wedged daemon reported as
      // healthy is the worst state this surface can be in. Under the poll
      // interval, so a wedge shows up on the next tick; local /health answers
      // in ~0.3s, so the headroom is ~13x.
      let h: HealthResponse = try await get("/health", timeout: 4)
      guard h.ok == true else { throw URLError(.badServerResponse) }
      let recoveredFromOutage = consecutiveFailures > 0
      let nextStatus = computeStatus(h)
      if status != nextStatus { status = nextStatus }
      if reachability != .serving { reachability = .serving }
      let nextExternal = await DaemonController.shared.listenerOwnership() == .external
      if daemonManagedExternally != nextExternal { daemonManagedExternally = nextExternal }
      // The native model is optional and stays behind the owner-authenticated
      // loopback bridge already used by the iPhone app.
      if let token = authToken(), !token.isEmpty {
        let availability = OnDeviceModelStatus.current()
        await DeviceModelBridge.shared.connect(port: 43210, ownerToken: token,
          backend: OnDeviceModelStatus.backend(), availability: availability.availabilityName)
      }
      let nextProviderName = h.status?.agentHost?.provider ?? "—"
      if providerName != nextProviderName { providerName = nextProviderName }
      let nextProviderConfigured = h.status?.agentHost?.providerConfigured
      if providerConfigured != nextProviderConfigured {
        providerConfigured = h.status?.agentHost?.providerConfigured
      }
      let nextShort = h.status?.memory?.short ?? 0
      if memoryShort != nextShort { memoryShort = nextShort }
      let nextMedium = h.status?.memory?.medium ?? 0
      if memoryMedium != nextMedium { memoryMedium = nextMedium }
      let nextLong = h.status?.memory?.long ?? 0
      if memoryLong != nextLong { memoryLong = nextLong }
      if lastError != nil { lastError = nil }
      consecutiveFailures = 0
      autoRestartBackoffCount = 0
      // First successful /health of the launch — now, and not before, the
      // daemon is definitely up and serving. The collapsed pill's badge counts
      // brief items, so without this it reads 0 until the user opens the
      // popover: the one always-visible "something needs you" signal was blank
      // exactly when there was something to see.
      if !didInitialBriefRefresh || recoveredFromOutage {
        didInitialBriefRefresh = true
        scheduleBriefRefresh()
        // SSE notifications emitted while disconnected are not replayed.
        // Reconcile durable approvals on recovery, without requiring the user
        // to close and reopen a panel that still displays an outage error.
        Task { await PendingApprovalConsumer.shared.refresh() }
        // Same for the supervisor's questions: the pill badge counts them.
        Task { await FleetConsumer.shared.refresh() }
      }
      if Self.shouldAutoShowOnboarding(firstRun: h.firstRun, alreadyOfferedThisLaunch: offeredSetupThisLaunch) {
        offeredSetupThisLaunch = true
        notify(title: "Welcome to OpenAGI", body: "Set up your look, harnesses, and model right inside OpenAGI.", path: "/")
        SupervisorWindowController.shared.showOnboarding()
      } else if h.firstRun != true && providerSetupStatus == .needsSetup && !offeredSetupThisLaunch && !UserDefaults.standard.bool(forKey: WorkspaceOnboardingViewModel.completedDefaultsKey) {
        // Partially-configured install (auth token saved, model key missing —
        // isFirstRun() is false but the agent can't think). Nudge once per
        // launch with a notification only; don't grab a window from someone
        // who may be running deterministic-only on purpose.
        offeredSetupThisLaunch = true
        notify(title: "Connect a model to OpenAGI", body: "Continue with ChatGPT, use an API key, or choose Apple Intelligence or a local model.", path: "/setup")
      }
      return true
    } catch {
      // Authenticated status includes the session inventory. An overloaded
      // inventory or a decoding error is not evidence of a dead HTTP server.
      let alive = await DaemonController.shared.probeHealth()
      lastError = "/health: \(error.localizedDescription)"
      if alive {
        consecutiveFailures = 0
        status = .degraded
        reachability = .serving
        return false
      }
      status = .down
      consecutiveFailures += 1
      // Alive and holding the port, or actually gone? See DaemonReachability —
      // the tray says different things and offers different actions for each.
      switch await DaemonController.shared.listenerOwnership() {
      case .none:
        reachability = .notRunning
        daemonManagedExternally = false
      case .managed:
        reachability = .notResponding
        daemonManagedExternally = false
      case .external:
        reachability = .notResponding
        daemonManagedExternally = true
      }
      if consecutiveFailures == 3 {
        notify(title: "OpenAGI offline", body: lastError ?? "Daemon stopped responding.", path: "/")
      }
      // Auto-recover after 3 consecutive failed status AND liveness checks,
      // at most once a minute so a fundamentally broken daemon (port conflict,
      // missing entitlement) doesn't get respawned in a tight loop.
      //
      // `>=`, not `==`. consecutiveFailures only resets on a SUCCESSFUL /health,
      // so during an outage it climbs 1,2,3,4,… monotonically and an equality
      // test matches at most once. If that single instant fell inside the 60s
      // throttle window, the recovery path never ran again for the rest of the
      // outage however long it lasted — and if the one restart it did get failed
      // to take, likewise. The cap advertised here was one per minute; what
      // shipped was at most one per outage, sometimes zero.
      //
      // The throttle reads DaemonController's own stamp rather than a clock
      // private to AppState, so a restart the USER just triggered from the tray
      // also holds this off — otherwise the poller would kill their booting
      // daemon 15s in, every time.
      let now = Date()
      if consecutiveFailures >= 3,
         Self.shouldAutoRestart(
           consecutiveFailures: consecutiveFailures, processRunning: DaemonController.shared.isManagedProcessRunning,
           timeSinceLastRestart: now.timeIntervalSince(DaemonController.shared.lastRestartAt),
           timeSinceLastSpawn: now.timeIntervalSince(DaemonController.shared.lastSpawnAt), backoffCount: autoRestartBackoffCount
         ) {
        NSLog("OpenAGI: daemon /health failing — auto-restarting")
        if DaemonController.shared.restart(force: true) {
          autoRestartBackoffCount += 1
        }
      }
      return false
    }
  }

  private func pollOnce(forceDetails: Bool = false) async {
    let now = Date()
    // When SSE is connected and daemon is healthy, check health every 10s;
    // keep 5s cadence when recovering or offline.
    let healthInterval: TimeInterval = (sseTask != nil && status == .healthy) ? 10 : 5
    let shouldCheckHealth = forceDetails || now.timeIntervalSince(lastHealthPollAt) >= healthInterval
    if shouldCheckHealth {
      lastHealthPollAt = now
      guard await pollHealth() else { return }
    } else if status == .down {
      return
    }
    // Secondary tray details refresh every 30s (or on forceDetails/SSE events)
    // instead of firing 4 sequential localhost HTTP calls every 5s.
    guard !refreshingDetails, forceDetails || now.timeIntervalSince(lastDetailPollAt) >= 30 else { return }
    lastDetailPollAt = now
    refreshingDetails = true
    defer { refreshingDetails = false }

    // Fetch all 4 tray summaries concurrently and guard every @Published write
    // with equality checks so idle ticks emit zero SwiftUI invalidation waves.
    async let budgetTask: Result<BudgetResponse, Error> = {
      do { return .success(try await self.get("/budget")) } catch { return .failure(error) }
    }()
    async let auditTask: Result<AuditResponse, Error> = {
      do { return .success(try await self.get("/audit")) } catch { return .failure(error) }
    }()
    async let sessionsTask: Result<[SessionSummary], Error> = {
      do { return .success(try await self.get("/sessions")) } catch { return .failure(error) }
    }()
    async let tasksTask: Result<TasksResponse, Error> = {
      do { return .success(try await self.get("/tasks?queue=user&status=pending&limit=5")) } catch { return .failure(error) }
    }()

    let (budgetResult, auditResult, sessionsResult, tasksResult) = await (budgetTask, auditTask, sessionsTask, tasksTask)

    switch budgetResult {
    case .success(let b):
      let nextSpent = b.spentUsd ?? 0
      let nextLimit = b.dailyUsdLimit ?? 10
      if spentToday != nextSpent { spentToday = nextSpent }
      if spentLimit != nextLimit { spentLimit = nextLimit }
    case .failure(let error):
      let msg = "/budget: \(error.localizedDescription)"
      if lastError != msg { lastError = msg }
      if status == .healthy { status = .degraded }
    }
    switch auditResult {
    case .success(let a):
      let nextFindings = a.findings ?? []
      if findings != nextFindings { findings = nextFindings }
    case .failure(let error):
      let msg = "/audit: \(error.localizedDescription)"
      if lastError != msg { lastError = msg }
      if status == .healthy { status = .degraded }
    }
    if case .success(let sessions) = sessionsResult {
      let nextSessions = Array(sessions.prefix(5))
      if recentSessions != nextSessions { recentSessions = nextSessions }
    }
    switch tasksResult {
    case .success(let r):
      let nextTasks = Array((r.tasks ?? []).prefix(5))
      if topTasks != nextTasks { topTasks = nextTasks }
      if !tasksLoaded { tasksLoaded = true }
      if tasksUnavailable { tasksUnavailable = false }
    case .failure:
      if !tasksLoaded { tasksLoaded = true }
      if !tasksUnavailable { tasksUnavailable = true }
    }
    if status != .healthy { Task { await self.fetchAuditAndNotify() } }
  }

  private func computeStatus(_ h: HealthResponse) -> HealthStatus {
    guard h.ok == true else { return .down }
    let warnings = (h.status?.outcomes?.last7Days?.avgQuality ?? 1) < 0.45
    let budgetPct = spentLimit > 0 ? spentToday / spentLimit : 0
    if warnings || budgetPct > 0.7 || (findings.contains { $0.severity == "warn" || $0.severity == "err" }) {
      return .degraded
    }
    return .healthy
  }

  // MARK: — Live event stream (notifications)

  func startSSE() {
    sseTask?.cancel()
    let url = baseURL.appendingPathComponent("events")
    var req = URLRequest(url: url)
    if let token = authToken() {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    let cfg = URLSessionConfiguration.default
    cfg.timeoutIntervalForRequest = 0
    cfg.timeoutIntervalForResource = 0
    let session = URLSession(configuration: cfg, delegate: SSEDelegate.shared, delegateQueue: .main)
    sseSession = session
    sseTask = session.dataTask(with: req)
    sseTask?.resume()
  }

  func stopSSE() {
    sseTask?.cancel()
    sseSession?.invalidateAndCancel()
  }

  // MARK: — Brief refresh

  /// SSE events that can change what `GET /brief/today` ranks. The brief is
  /// composed from the plan cache, the task store, the draft store, the
  /// clarification store and the suggestion feed (src/daily-brief.js), so any
  /// event that mutates one of those invalidates both the popover's list and
  /// the collapsed pill's badge. Names taken verbatim from the broadcast list
  /// in src/hosted-interface.js — nothing here is invented.
  ///
  /// Deliberately excluded: "task-reminder" and "daily-recap" are pure
  /// notifications over unchanged state, and refetching on them would just
  /// burn a request.
  private static let briefRelevantEvents: Set<String> = [
    "proactive-suggestion",
    "suggestion-resolved",
    "task-updated",
    "task-auto-changed",
    "task-unblocked",
    "clarification-created",
    "clarification-resolved",
    "draft-created",
    "draft-resolved",
    "daily-plan"
  ]

  private var briefRefreshTask: Task<Void, Never>?
  private var briefRefreshPending = false
  private var didInitialBriefRefresh = false

  /// Coalesce brief refetches. These events arrive in bursts — one planner run
  /// emits a daily-plan plus a task-updated per task it touched — and they all
  /// want the same single GET. Trailing-edge debounce (~1s), with a 3s ceiling
  /// so a steady drip of events can't defer the refresh forever.
  func scheduleBriefRefresh() {
    briefRefreshPending = true
    guard briefRefreshTask == nil else { return }   // the open window will pick it up
    briefRefreshTask = Task { [self] in
      let start = Date()
      while true {
        briefRefreshPending = false
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        if Task.isCancelled { briefRefreshTask = nil; return }
        // Nothing new landed during the window, or we've deferred long enough.
        if !briefRefreshPending || Date().timeIntervalSince(start) >= 3 { break }
      }
      // Clear BEFORE the fetch: an event arriving mid-request must be able to
      // open a fresh window rather than being swallowed by this one.
      briefRefreshTask = nil
      briefRefreshPending = false
      await BriefConsumer.shared.refresh()
    }
  }

  private var fleetRefreshTask: Task<Void, Never>?

  /// Coalesce supervisor refetches: a tick emits "fleet" plus one outreach
  /// event per question it opened or closed, and they all want one GET.
  func scheduleFleetRefresh() {
    guard fleetRefreshTask == nil else { return }   // the open window will pick it up
    fleetRefreshTask = Task { [self] in
      try? await Task.sleep(nanoseconds: 1_000_000_000)
      fleetRefreshTask = nil
      if Task.isCancelled { return }
      await FleetConsumer.shared.refresh()
    }
  }

  func handleSSEEvent(_ event: String, _ data: String) {
    // The brief is server-composed, so a change to any of its sources means the
    // ranking may have moved — refetch rather than mutating local state.
    if Self.briefRelevantEvents.contains(event) { scheduleBriefRefresh() }
    if event.hasPrefix("outreach"), data.contains("fleet-question") {
      SupervisorOnCall.shared.outreachChanged()
    }
    // Supervisor questions: a finished tick, a question's outreach copy
    // opening or closing, or an approved fleet_answer_question.
    if event == "fleet"
      || (event.hasPrefix("outreach") && data.contains("fleet-question"))
      || event == "pending-action-resolved" {
      scheduleFleetRefresh()
    }
    if event == "cron", data.contains("\"op\":\"run\"") {
      notify(title: "OpenAGI", body: "Scheduled job fired.", path: "/")
    }
    if event == "mcp" { Task { await pollOnce() } }
    if event == "message" { Task { await pollOnce() } }
    if event == "skill-candidate" {
      // Pattern miner / session miner proposed a new skill — surface it.
      let parsed = parseSkillCandidate(data)
      let title = "OpenAGI learned a new skill"
      let body: String = {
        let name = parsed.name ?? "untitled"
        if let desc = parsed.description, !desc.isEmpty { return "\(name) — \(desc)" }
        return name
      }()
      notify(title: title, body: body, path: "/?tab=skills")
    }
    if event == "pair-phone-requested" {
      let device = parseField(data, "deviceName") ?? "Your phone"
      NSApp.activate(ignoringOtherApps: true)
      PhonePairingWindowController.shared.show(state: self)
      notify(title: "Connect a phone", body: "\(device) requested a pairing code — check the OpenAGI window.", path: "/phone-pairing")
    }
    if event == "task-reminder" {
      // Morning digest or due-date reminder — fire native notification.
      let title = parseField(data, "title") ?? "OpenAGI"
      let body = parseField(data, "body") ?? ""
      notify(title: title, body: body, path: "/?tab=tasks")
    }
    if event == "proactive-suggestion" {
      // Proactive observer noticed something. Tap → chat tab with the
      // suggestion's id passed through, so chat can render an inline
      // approve/dismiss card AND seed the input with a sensible draft
      // ("yes, add it"). User stays in conversation rather than getting
      // bounced to a separate Suggestions tab.
      let parsed = parseSkillCandidate(data)
      let category = parseField(data, "category") ?? "fyi"
      let prefix: String = {
        switch category {
        case "task": return "📋 Task idea"
        case "mcp": return "🔌 Connect"
        case "skill": return "✨ Skill idea"
        case "automation": return "⚙️ Auto"
        case "knowledge": return "💡 FYI"
        default: return "🔔"
        }
      }()
      // The payload sends title/rationale (src/proactive-observer.js:300-306);
      // parseSkillCandidate reads name/description, which are absent here, so
      // this fell through to the placeholder for every suggestion ever sent.
      let suggestionTitle = parseField(data, "title") ?? parsed.name ?? "OpenAGI noticed something"
      let title = "\(prefix): \(suggestionTitle)"
      let body = parseField(data, "rationale") ?? parsed.description ?? "Tap to review in chat."
      let suggestionId = parseField(data, "id") ?? ""
      let pathPart = suggestionId.isEmpty ? "/?tab=chat" : "/?tab=chat&suggestion=\(urlEncode(suggestionId))"
      notify(title: title, body: body, path: pathPart)
      // (the brief refetch is handled by briefRelevantEvents at the top)
    }
    if event == "daily-recap" {
      // Story 7: evening "what did you get done today" notification.
      // Tap routes to the Today tab; data has the markdown loaded.
      let title = parseField(data, "title") ?? "Today's recap"
      let body = parseField(data, "body") ?? "Tap to see what you got done."
      let date = parseField(data, "date") ?? ""
      let pathPart = date.isEmpty ? "/?tab=today" : "/?tab=today&date=\(urlEncode(date))"
      notify(title: title, body: body, path: pathPart)
    }
    if event == "daily-plan" {
      // Morning "here's your day" notification (calendar + focus + what the
      // agent will draft). Tap routes to the Tasks tab.
      let title = parseField(data, "title") ?? "Your day"
      let body = parseField(data, "body") ?? "Tap to see today's plan."
      notify(title: title, body: body, path: "/?tab=tasks")
    }
    if event == "pending-action" {
      // Agent queued something that needs approval (gated tool). Reconcile the
      // durable queue and post an actionable native notification (Approve /
      // Deny / Review) that routes to the native Supervisor Workspace.
      let summary = parseField(data, "summary") ?? "Agent action awaiting approval"
      let actionId = parseField(data, "id") ?? ""
      let toolName = parseField(data, "toolName")
      Task { await PendingApprovalConsumer.shared.refresh() }
      if !actionId.isEmpty {
        DesktopSmartNotifier.shared.notifyApproval(id: actionId, summary: summary, toolName: toolName)
      } else {
        notify(title: "Approval needed", body: summary, path: "/?tab=chat")
      }
    }
    if event == "pending-action-resolved" {
      Task { await PendingApprovalConsumer.shared.refresh() }
    }
    if event == "conversation.updated" {
      Task { await SharedSupervisorClient.shared.refreshMessages() }
    }
    if event == "computer-use" {
      PendingApprovalConsumer.shared.handleComputerUseEvent(data)
    }
  }

  private func urlEncode(_ s: String) -> String {
    s.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? s
  }

  private func parseField(_ data: String, _ key: String) -> String? {
    guard let json = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any] else {
      return nil
    }
    return json[key] as? String
  }

  private func parseSkillCandidate(_ data: String) -> (name: String?, description: String?) {
    guard let json = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any] else {
      return (nil, nil)
    }
    return (json["name"] as? String, json["description"] as? String)
  }

  // Tracks whether we've already fired the budget notification for the current
  // over-cap episode. pollOnce() calls fetchAuditAndNotify() every ~5s while
  // degraded, so without this latch the budget warning notifies on every poll
  // (spam once spend crosses 70%). Re-armed when spend drops back under the cap
  // (or resets at day rollover).
  private var budgetNotified = false

  private func fetchAuditAndNotify() async {
    let budgetWarn = findings.contains { $0.severity == "warn" && $0.area == "budget" }
    if budgetWarn {
      if !budgetNotified {
        notify(title: "OpenAGI budget", body: "Today's spend > 70% of daily cap.", path: "/")
        budgetNotified = true
      }
    } else {
      budgetNotified = false
    }
  }

  // MARK: — Actions

  func openDashboard(path: String = "/") {
    // path may already carry a query (e.g. "/?tab=chat&suggestion=abc"), so
    // we have to merge ?token correctly — otherwise URL becomes
    // "/?tab=chat&suggestion=abc?token=…" which the browser reads as
    // a single query name, breaks the tab routing, and lands on chat
    // with no context.
    let token = authToken() ?? ""
    let separator: String = path.contains("?") ? "&" : "?"
    let urlString = "http://127.0.0.1:43210\(path)\(separator)token=\(token)"
    if let url = URL(string: urlString) {
      NSWorkspace.shared.open(url)
    }
  }

  func notify(title: String, body: String, path: String) {
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    content.userInfo = ["path": path]
    let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
    UNUserNotificationCenter.current().add(req)
  }

  struct MessageReply: Decodable {
    let reply: String?
    let session: SessionRef?
    struct SessionRef: Decodable { let id: String? }
  }

  private struct OverlayStreamStatus: Decodable {
    let stage: String?
  }

  private struct OverlayStreamSession: Decodable {
    let id: String?
  }

  private struct OverlayStreamDelta: Decodable {
    let text: String
    let reset: Bool?
  }

  private struct OverlayStreamFailure: Decodable {
    let error: String?
    let code: String?
    let sessionId: String?
  }

  nonisolated static func requestMayStillBeRunning(after error: Error) -> Bool {
    let ns = error as NSError
    if ns.domain == NSURLErrorDomain, [NSURLErrorCannotConnectToHost, NSURLErrorCannotFindHost, NSURLErrorNotConnectedToInternet].contains(ns.code) { return false }
    return ns.domain == NSURLErrorDomain || ns.domain == "OpenAGI.Transport"
  }

  /// Server-side session id of the most recent successful overlay ask.
  ///
  /// POST /message is a normal, fully persisted turn: agent-store's
  /// sessionKey({channel:"overlay", from:"user", agentId:"main"}) resolves to
  /// "overlay:user:main" and both the question and the answer are written to
  /// the file-backed session store before the reply comes back. So the popover
  /// already HAS a real conversation — it just never told anyone which one.
  /// The overlay's "Continue in chat" reads this to deep-link to that exact
  /// session instead of opening an empty composer.
  @Published var lastAskSessionId: String? = nil
  /// Correlates the currently visible Quick Ask turn with daemon progress.
  /// It is persisted on the user message, so the dashboard can distinguish a
  /// genuinely pending turn from an old conversation that simply ended with a
  /// user message.
  @Published var lastAskRequestId: String? = nil

  /// Reserve the durable ids synchronously, before focused-window capture.
  /// OverlayState flips `isLoading` before capture starts, so without this tiny
  /// preflight the working-state handoff button has a brief window where it can
  /// only open an unrelated blank chat.
  /// The Tasks and Supervisor tabs each keep their own durable conversation.
  nonisolated static let overlayTasksSessionId = "overlay:user:main"
  nonisolated static let overlaySupervisorSessionId = "overlay:supervisor:main"

  @discardableResult
  func beginOverlayAsk(sessionId: String = AppState.overlayTasksSessionId) -> String {
    // Always the tab's own session: carrying the last one over would send a
    // Tasks ask into the supervisor conversation.
    lastAskSessionId = sessionId
    let requestId = "ask_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    lastAskRequestId = requestId
    return requestId
  }

  // Send a question to the agent from the floating widget, attaching fresh
  // focused-window context. Returns the agent's reply text.
  func askOverlay(
    text: String,
    screenContext: ScreenContext?,
    briefContext: BriefChatContext? = nil,
    sessionId: String = AppState.overlayTasksSessionId,
    requestId preparedRequestId: String? = nil,
    onProgress: ((String) -> Void)? = nil,
    onTextDelta: ((String, Bool) -> Void)? = nil
  ) async throws -> String {
    // Name the durable conversation BEFORE opening the request. The model may
    // use several tool hops and outlive a compact-window HTTP timeout; knowing
    // the id up front keeps "Continue in main app" honest during work and after
    // any client-side disconnect. Explicit sessionId also prevents specialist
    // routing from silently moving this turn to an id the popup cannot predict.
    let requestId = preparedRequestId ?? beginOverlayAsk(sessionId: sessionId)
    lastAskSessionId = sessionId
    lastAskRequestId = requestId

    var meta: [String: Any] = [:]
    if let s = screenContext, !s.text.isEmpty {
      var sc: [String: Any] = ["app": s.app, "text": s.text]
      if let w = s.window { sc["window"] = w }
      meta["screenContext"] = sc
    }
    if let briefContext { meta["briefContext"] = briefContext.jsonObject }
    meta["requestId"] = requestId
    meta["requestSource"] = "overlay"
    let payload: [String: Any] = [
      "text": text,
      "channel": "overlay",
      "from": "user",
      "agentId": "main",
      "sessionId": sessionId,
      "metadata": meta
    ]
    let body = try JSONSerialization.data(withJSONObject: payload)
    do {
      return try await streamOverlayMessage(body: body, onProgress: onProgress, onTextDelta: onTextDelta)
    } catch {
      let ns = error as NSError
      if ns.domain == "OpenAGI",
         ns.code == 400,
         ns.localizedDescription.localizedCaseInsensitiveContains("unsupported fields") {
        let fallback = Self.workerFallbackOverlayPayload(
          text: text,
          sessionId: sessionId,
          screenContext: screenContext,
          briefContext: briefContext
        )
        let fallbackBody = try JSONSerialization.data(withJSONObject: fallback)
        return try await streamOverlayMessage(body: fallbackBody, onProgress: onProgress, onTextDelta: onTextDelta)
      }
      throw error
    }
  }

  /// Build an allowlisted `/message` body when a paired worker rejects
  /// `channel` / `agentId` / `metadata` via main's `requestNodeId` gate.
  nonisolated static func workerFallbackOverlayPayload(
    text: String,
    sessionId: String,
    screenContext: ScreenContext?,
    briefContext: BriefChatContext?
  ) -> [String: Any] {
    let isSupervisor = (sessionId == overlaySupervisorSessionId)
    var contextLines: [String] = []
    if let brief = briefContext {
      let title = brief.title.trimmingCharacters(in: .whitespacesAndNewlines)
      let why = brief.why.trimmingCharacters(in: .whitespacesAndNewlines)
      if !title.isEmpty {
        if !why.isEmpty && why != title {
          contextLines.append("Context (\(brief.kind)): \(title) — \(why)")
        } else {
          contextLines.append("Context (\(brief.kind)): \(title)")
        }
      }
    }
    if let s = screenContext {
      let trimmedScreen = s.text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmedScreen.isEmpty {
        let header: String
        if let w = s.window, !w.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          header = "\(s.app) — \(w)"
        } else {
          header = s.app
        }
        contextLines.append("Active screen (\(header)):\n\(String(trimmedScreen.prefix(4000)))")
      }
    }
    var effectiveText = contextLines.isEmpty
      ? text
      : "\(text)\n\n[\(contextLines.joined(separator: "\n"))]"
    if effectiveText.utf8.count > 60_000 {
      var trimmed = String(effectiveText.prefix(20_000))
      while trimmed.utf8.count > 60_000, !trimmed.isEmpty {
        trimmed.removeLast(min(256, trimmed.count))
      }
      effectiveText = trimmed
    }
    return [
      "text": effectiveText,
      "thread": isSupervisor ? "supervisor" : "agent",
      "from": isSupervisor ? "mac-supervisor" : "mac-overlay"
    ]
  }

  /// Consume POST /message's opt-in SSE response. Status and heartbeat frames
  /// keep the small popup alive while long tool runs proceed; `final` is the
  /// exact legacy JSON response. If an older daemon ignores the Accept header,
  /// its ordinary JSON body is decoded as a compatibility fallback.
  private func streamOverlayMessage(
    body: Data,
    onProgress: ((String) -> Void)?,
    onTextDelta: ((String, Bool) -> Void)?
  ) async throws -> String {
    var req = URLRequest(url: Self.buildURL(base: baseURL, path: "/message"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    if let token = authToken() { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    req.httpBody = body

    let (bytes, response) = try await URLSession.shared.bytes(for: req)
    guard let http = response as? HTTPURLResponse else {
      throw NSError(domain: "OpenAGI.Transport", code: -1, userInfo: [NSLocalizedDescriptionKey: "The daemon returned an invalid response."])
    }

    let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
    if !contentType.contains("text/event-stream") {
      var data = Data()
      for try await byte in bytes { data.append(byte) }
      try Self.ensureOK(response, data)
      let decoded = try JSONDecoder().decode(MessageReply.self, from: data)
      if let id = decoded.session?.id, !id.isEmpty { lastAskSessionId = id }
      return decoded.reply ?? "(no reply)"
    }

    guard (200..<300).contains(http.statusCode) else {
      throw NSError(domain: "OpenAGI", code: http.statusCode, userInfo: [
        NSLocalizedDescriptionKey: "HTTP \(http.statusCode)"
      ])
    }

    var parser = ServerSentEventParser()
    for try await line in ServerSentEventParser.lines(of: bytes) {
      guard let event = parser.consume(line: line) else { continue }
      let data = Data(event.data.utf8)
      switch event.name {
      case "status":
        if let status = try? JSONDecoder().decode(OverlayStreamStatus.self, from: data),
           let stage = status.stage, !stage.isEmpty {
          onProgress?(stage)
        }
      case "heartbeat":
        // A heartbeat proves the daemon is still working even when no new
        // token/tool stage has landed. Preserve the named stage if supplied.
        if let status = try? JSONDecoder().decode(OverlayStreamStatus.self, from: data),
           let stage = status.stage, !stage.isEmpty {
          onProgress?(stage)
        }
      case "session":
        if let session = try? JSONDecoder().decode(OverlayStreamSession.self, from: data),
           let id = session.id, !id.isEmpty {
          lastAskSessionId = id
        }
      case "delta":
        // The daemon allowlists visible assistant text before emitting this
        // frame. Tool inputs/results and provider reasoning never cross it.
        if let delta = try? JSONDecoder().decode(OverlayStreamDelta.self, from: data),
           !delta.text.isEmpty {
          onTextDelta?(delta.text, delta.reset == true)
        }
      case "final":
        let decoded = try JSONDecoder().decode(MessageReply.self, from: data)
        if let id = decoded.session?.id, !id.isEmpty { lastAskSessionId = id }
        return decoded.reply ?? "(no reply)"
      case "failure":
        let failure = try? JSONDecoder().decode(OverlayStreamFailure.self, from: data)
        if let id = failure?.sessionId, !id.isEmpty { lastAskSessionId = id }
        let message = failure?.error ?? "The agent could not complete that request."
        throw NSError(domain: "OpenAGI.Agent", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
      default:
        continue
      }
    }
    throw NSError(domain: "OpenAGI.Transport", code: -1, userInfo: [
      NSLocalizedDescriptionKey: "The connection ended before completion was confirmed."
    ])
  }

  /// How a Quick Ask whose stream dropped ended, read back from its session.
  enum OverlayRecovered: Equatable {
    case answered(String)
    case failed(String)
  }

  /// One read of the ask's session after the stream dropped: the reply the
  /// daemon saved for this request id, if it has finished. Nil: still
  /// running, or the read failed. GET only, so it can never send twice.
  func overlayReply(sessionId: String, requestId: String) async -> OverlayRecovered? {
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_."))
    guard let id = sessionId.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
    var req = URLRequest(url: Self.buildURL(base: baseURL, path: "/sessions/" + id))
    req.timeoutInterval = 6
    if let token = authToken() { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    guard let (data, response) = try? await URLSession.shared.data(for: req),
          let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return nil }
    return Self.overlayReply(in: data, requestId: requestId)
  }

  /// The last assistant message tagged with this request id. A failed turn
  /// is saved as one too, with metadata.status "failed".
  nonisolated static func overlayReply(in data: Data, requestId: String) -> OverlayRecovered? {
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let messages = object["messages"] as? [[String: Any]] else { return nil }
    for message in messages.reversed() {
      guard message["role"] as? String == "assistant",
            let metadata = message["metadata"] as? [String: Any],
            metadata["requestId"] as? String == requestId else { continue }
      let text = (message["content"] as? String) ?? ""
      if metadata["status"] as? String == "failed" {
        return .failed(text.isEmpty ? "The agent could not complete that request." : text)
      }
      return .answered(text.isEmpty ? "(no reply)" : text)
    }
    return nil
  }

  func openWorkspacePath(_ path: String) {
    let lower = path.lowercased()
    if lower.contains("setup") {
      SettingsWindowController.shared.show(tab: .models)
    } else if lower.contains("tab=tasks") {
      SupervisorWindowController.shared.show(channel: .tasks)
    } else if lower.contains("tab=approvals") || lower.contains("tab=review") || lower.contains("tab=needs-you") {
      SupervisorWindowController.shared.show(channel: .needsYou)
    } else if lower.contains("tab=activity") {
      SupervisorWindowController.shared.show(channel: .activity)
    } else if lower.contains("tab=sessions") || lower.contains("/fleet") {
      SupervisorWindowController.shared.show(channel: .sessions)
    } else if lower.contains("tab=health") {
      SettingsWindowController.shared.show(tab: .advanced)
    } else {
      SupervisorWindowController.shared.show(channel: .general)
    }
  }

  /// Open the dashboard's chat tab ON a specific server-side session.
  ///
  /// Deep-linking the session id (rather than replaying the question and answer
  /// through the URL) is what makes the handoff lossless: the dashboard refetches
  /// GET /sessions/:id, so the full history comes across, an answer of any length
  /// survives (a URL would not hold a 6KB reply), and the screenContext attached
  /// to the turn is still on the message for the chat tab to show.
  ///
  /// Without an id we do NOT pretend: the plain chat tab opens, same as before.
  /// That path is only reachable if the daemon answered 200 without naming a
  /// session, which today it never does.
  nonisolated static func chatSessionPath(_ sessionId: String?, requestId: String? = nil) -> String {
    guard let id = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else {
      return "/?tab=chat"
    }
    var path = "/?tab=chat&session=" + queryValueEncoded(id)
    if let requestId = requestId?.trimmingCharacters(in: .whitespacesAndNewlines), !requestId.isEmpty {
      path += "&request=" + queryValueEncoded(requestId)
    }
    return path
  }

  func openChatSession(_ sessionId: String?, requestId: String? = nil) {
    openDashboard(path: Self.chatSessionPath(sessionId, requestId: requestId))
  }

  /// Percent-encode a string being spliced in as a query-parameter VALUE.
  /// `.urlQueryAllowed` (what `urlEncode` above uses) permits "&", "=", "+"
  /// and "#" because they are legal *somewhere* in a query — but inside a
  /// single value they mean "next parameter", "key/value split", "space"
  /// (URLSearchParams decodes "+" as a space) and "start of fragment". A
  /// session id is "channel:from:agentId" with a caller-supplied `from`, so
  /// those bytes are reachable. ":" is deliberately left alone: it is legal in
  /// a query, URLSearchParams returns it verbatim, and it keeps the link
  /// readable as "session=overlay:user:main".
  nonisolated static func queryValueEncoded(_ s: String) -> String {
    let allowed = CharacterSet.urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+?#;"))
    return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
  }

  func togglePause() async {
    paused.toggle()
    let path = paused ? "/admin/pause" : "/admin/resume"
    _ = try? await post(path)
  }

  // MARK: — HTTP helpers

  /// Build a request URL from a daemon path that MAY carry a query string.
  /// `URL.appendingPathComponent` percent-encodes "?" (so "/tasks?queue=user"
  /// becomes "/tasks%3Fqueue=user" and 404s), which silently emptied every
  /// query-string fetch in this file. Split the query off and let
  /// URLComponents own it.
  /// Assigning the raw split verbatim to `percentEncodedQuery` is a loaded gun:
  /// that setter is a precondition, not a throwing API, so one unencoded byte
  /// (a space in "?q=hello world") aborts the whole app. Sanitise first.
  /// The path half needs the same care for the opposite reason:
  /// `appendingPathComponent` treats its argument as a LITERAL segment and
  /// re-encodes "%", so a server-emitted "/drafts/a%2Fb/approve" would go out as
  /// "/drafts/a%252Fb/approve" and 404 — src/daily-brief.js wraps every id in
  /// encodeURIComponent, so its escapes must survive verbatim. `percentEncodedPath`
  /// preserves them, and is likewise a precondition setter, so it gets sanitised too.
  nonisolated static func buildURL(base: URL, path: String) -> URL {
    let parts = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
    let rawPath = String(parts.first ?? "")
    var comps = URLComponents(url: base, resolvingAgainstBaseURL: false)
    var basePath = comps?.percentEncodedPath ?? ""
    while basePath.hasSuffix("/") { basePath.removeLast() }
    let joined = rawPath.isEmpty ? basePath : basePath + (rawPath.hasPrefix("/") ? rawPath : "/" + rawPath)
    // `joined` is empty only for the degenerate path "" / "?q=1"; "/" keeps those
    // byte-identical to what appendingPathComponent used to produce.
    comps?.percentEncodedPath = sanitizedPercentEncodedPath(joined.isEmpty ? "/" : joined)
    if parts.count > 1, !parts[1].isEmpty {
      comps?.percentEncodedQuery = sanitizedPercentEncodedQuery(String(parts[1]))
    }
    return comps?.url ?? base.appendingPathComponent(rawPath)
  }

  /// Make any caller-supplied query string safe to hand to `percentEncodedQuery`.
  /// Escapes already present are preserved byte-for-byte (re-encoding them would
  /// turn "%20" into "%2520" and "%26" into a literal "&", changing the request),
  /// anything outside the RFC 3986 query set is percent-encoded, and a stray "%"
  /// that does not introduce a valid escape becomes "%25". The result therefore
  /// contains only characters the setter accepts, so it can never abort.
  nonisolated static func sanitizedPercentEncodedQuery(_ raw: String) -> String {
    sanitizedPercentEncoded(raw, allowed: .urlQueryAllowed)
  }

  /// The `percentEncodedPath` counterpart. Same contract, path character set —
  /// and one extra rule the setter enforces: with an authority component present
  /// (we always have host:port) the path must be empty or start with "/", so a
  /// caller path missing its leading slash gets one rather than aborting.
  nonisolated static func sanitizedPercentEncodedPath(_ raw: String) -> String {
    let cleaned = sanitizedPercentEncoded(raw, allowed: .urlPathAllowed)
    if cleaned.isEmpty || cleaned.hasPrefix("/") { return cleaned }
    return "/" + cleaned
  }

  /// Shared engine for both sanitizers above. `allowed` must be one of the URL
  /// component sets, all of which exclude "%" — which is handled explicitly here
  /// — so every branch emits a character the matching setter accepts.
  private nonisolated static func sanitizedPercentEncoded(_ raw: String, allowed: CharacterSet) -> String {
    func isASCIIHex(_ s: Unicode.Scalar) -> Bool {
      (s >= "0" && s <= "9") || (s >= "a" && s <= "f") || (s >= "A" && s <= "F")
    }
    let scalars = Array(raw.unicodeScalars)
    var out = ""
    out.reserveCapacity(scalars.count)
    var i = 0
    while i < scalars.count {
      let s = scalars[i]
      if s == "%" {
        if i + 2 < scalars.count, isASCIIHex(scalars[i + 1]), isASCIIHex(scalars[i + 2]) {
          out.unicodeScalars.append(contentsOf: scalars[i...(i + 2)])
          i += 3
        } else {
          out += "%25"
          i += 1
        }
        continue
      }
      // `allowed` is exactly the component's legal set minus "%", which is
      // handled above — so every branch here emits setter-legal characters.
      if allowed.contains(s) {
        out.unicodeScalars.append(s)
      } else {
        out += String(s).addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
      }
      i += 1
    }
    return out
  }

  /// Extract a readable error string from daemon JSON error payloads (`message` / `error`).
  nonisolated static func extractErrorMessage(_ data: Data) -> String {
    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
      let msg = (obj["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let err = (obj["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if !msg.isEmpty { return msg }
      if !err.isEmpty { return err }
    }
    return (String(data: data.prefix(300), encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Throw on any non-2xx so callers see a real error instead of decoding
  /// an error body into nil and rendering it as "(no reply)".
  nonisolated static func ensureOK(_ resp: URLResponse, _ data: Data) throws {
    guard let http = resp as? HTTPURLResponse else { return }
    guard (200..<300).contains(http.statusCode) else {
      if let error = MainConnectionError.decode(statusCode: http.statusCode, data: data) { throw error }
      let detail = Self.extractErrorMessage(data)
      throw NSError(domain: "OpenAGI", code: http.statusCode, userInfo: [
        NSLocalizedDescriptionKey: "HTTP \(http.statusCode)\(detail.isEmpty ? "" : ": \(detail)")"
      ])
    }
  }

  /// `timeout` is opt-in: only /health passes one. The other polls are allowed
  /// URLSession's default, because a slow /audit on a big store is still a
  /// working daemon and capping it would turn slowness into a false error.
  func get<T: Decodable>(_ path: String, timeout: TimeInterval? = nil) async throws -> T {
    var req = URLRequest(url: Self.buildURL(base: baseURL, path: path))
    if let timeout { req.timeoutInterval = timeout }
    if let token = authToken() { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    let session = path == "/health" ? DaemonController.healthSession : URLSession.shared
    let (data, resp) = try await session.data(for: req)
    try Self.ensureOK(resp, data)
    return try JSONDecoder().decode(T.self, from: data)
  }

  private func post(_ path: String, body: Data? = nil) async throws -> Data {
    var req = URLRequest(url: Self.buildURL(base: baseURL, path: path))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let token = authToken() { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    if let body = body { req.httpBody = body }
    let (data, resp) = try await URLSession.shared.data(for: req)
    try Self.ensureOK(resp, data)
    return data
  }
}

// MARK: — Decoding shapes

struct HealthResponse: Decodable {
  let ok: Bool?
  let firstRun: Bool?
  let status: HealthInner?
  struct HealthInner: Decodable {
    let agentHost: AgentHost?
    let memory: Memory?
    let outcomes: Outcomes?
    struct AgentHost: Decodable {
      let provider: String?
      let providerConfigured: Bool?
    }
    struct Memory: Decodable {
      let short: Int?; let medium: Int?; let long: Int?
    }
    struct Outcomes: Decodable {
      let last7Days: Aggregate?
      struct Aggregate: Decodable { let avgQuality: Double? }
    }
  }
}

struct BudgetResponse: Decodable {
  let spentUsd: Double?
  let dailyUsdLimit: Double?
}

struct AuditResponse: Decodable {
  let findings: [AppState.Finding]?
}
