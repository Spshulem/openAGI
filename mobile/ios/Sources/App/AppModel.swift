import Foundation
import Observation
import SupervisorChannelsKit
import WidgetKit

// RootTabView's six destinations (mobile/FEATURES.md's Navigation). A plain enum (not the `Tab` views
// themselves) so any screen behind the tab bar can request a switch --
// e.g. Today's "N waiting on you" row jumping to Inbox, per DESIGN.md's
// "Screens must not be mostly empty" section -- without needing a callback
// threaded down through every intermediate view.
nonisolated enum AppTab: Hashable, Sendable {
    case today, tasks, inbox, projects, chat, supervisor
}

nonisolated enum iOSWorkspaceChannel: Hashable, Sendable {
    case general
    case needsYou
    case projects
    case tasks
    case sessions
    case activity
    case project(String)
    case subchannel(project: String, subchannel: String)

    var title: String {
        switch self {
        case .general: return "#general"
        case .needsYou: return "#needs-you"
        case .projects: return "Projects"
        case .tasks: return "#tasks"
        case .sessions: return "#sessions"
        case .activity: return "#activity"
        case .project(let name): return "#\(name)"
        case .subchannel(let project, let sub):
            let clean = sub.hasPrefix("/") ? String(sub.dropFirst()) : sub
            return "#\(project)/\(clean)"
        }
    }
}

// The one piece of shared state behind the tab bar: the paired credential,
// the daemon client built from it, the locally-cached snapshot, and the
// Inbox badge count. Every tab reads this rather than each building its own
// client and refresh logic, so a completion, an approval, or a live SSE
// event refreshes every surface that cares about it from one place.
@Observable
@MainActor
final class AppModel {
    let credentials: Credentials
    let client: DaemonClient
    let store: SnapshotStore
    let queue: OutboundQueue
    // The two shared device threads. Owned here, not by a view, so a reply
    // keeps streaming across tab switches and `/events` can refresh them.
    let agentChat: ChatConversation
    let supervisorChat: ChatConversation
    let conversations: ConversationLibrary

    private(set) var snapshot: Snapshot?
    private(set) var lastOutcome: RefreshOutcome?
    private(set) var isRefreshingToday = false
    @ObservationIgnored private var lastRefreshDataAt: Date?
    @ObservationIgnored private var lastSeenReconnectCount = 0
    private(set) var completingTaskIDs: Set<String> = []
    private(set) var workspace: WorkspaceSnapshot
    private(set) var tasksErrors: [String: String] = [:]
    private(set) var loadingQueues: Set<String> = []
    private(set) var pendingActionsError: String?
    private(set) var clarificationsError: String?
    private(set) var isRefreshingInbox = false
    private(set) var isRefreshingFleet = false
    private(set) var isRefreshingPortfolio = false
    private(set) var isRefreshingRequests = false
    private(set) var requestsError: String? = nil
    private(set) var updatingRequestIDs: Set<String> = []
    private(set) var updatingProjectNames: Set<String> = []
    private(set) var supervisorReasoningEffort: SupervisorReasoningEffortState? = nil
    private(set) var isUpdatingSupervisorReasoningEffort = false
    private let workspaceCache: WorkspaceCache
    @ObservationIgnored private var taskRefreshes: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var inboxRefresh: Task<Void, Never>?
    @ObservationIgnored private var fleetRefresh: Task<Void, Never>?
    @ObservationIgnored private var portfolioRefresh: Task<Void, Never>?
    @ObservationIgnored private var portfolioFetchedAt: Date?
    @ObservationIgnored private var requestsRefresh: Task<Void, Never>?
    @ObservationIgnored private var requestsFetchedAt: Date?
    @ObservationIgnored private var completionDrainTask: Task<Void, Never>?

    // Plain UI state, not persisted -- which tab RootTabView's `TabView` is
    // showing. Any view behind the tab bar can set this directly.
    var selectedTab: AppTab = .today
    var requestedChatThread: ConversationThread? = nil
    var requestedFocusCardID: String? = nil
    var requestedInboxCardID: String? = nil
    var requestedOpenContextCardID: String? = nil
    var requestedOpenThreadKey: String? = nil
    struct DirectConversationPreview: Equatable {
        let key: String
        let title: String?
        let snippet: String?
        let project: String?
    }

    var requestedDirectConversationThreadKey: String? = nil
    var requestedDirectConversationPreview: DirectConversationPreview? = nil
    var requestedScrollToServerMessageID: String? = nil
    var workspaceChannel: iOSWorkspaceChannel = .general
    @ObservationIgnored private var isUpdatingFleetCache = false
    // One submission per card even if the same decision is open in two panes.
    var mergingCardIDs = Set<String>()
    var latestFleetState: FleetState? = nil {
        didSet {
            guard !isUpdatingFleetCache, latestFleetState != oldValue else { return }
            persistFleetSnapshot(state: latestFleetState, hierarchy: latestFleetHierarchy, fetchedAt: Date())
            // Widgets and complications show the same Needs You count the app does.
            publishSupervisorGlance()
            if let latestFleetState, !credentials.isEmbedded {
                Task { @MainActor in
                    await PushRegistrar.shared.syncLocalLiveActivity(from: latestFleetState)
                }
            }
        }
    }
    var latestFleetHierarchy: FleetHierarchyResponse? = nil {
        didSet {
            guard !isUpdatingFleetCache, latestFleetHierarchy != oldValue else { return }
            persistFleetSnapshot(state: latestFleetState, hierarchy: latestFleetHierarchy, fetchedAt: Date())
        }
    }
    var latestFleetPortfolio: FleetPortfolio? = nil {
        didSet {
            guard !isUpdatingFleetCache, latestFleetPortfolio != oldValue else { return }
            persistPortfolioSnapshot(latestFleetPortfolio)
        }
    }
    var latestFleetRequests: FleetOwnerRequestsSnapshot? = nil {
        didSet {
            guard !isUpdatingFleetCache, latestFleetRequests != oldValue else { return }
            persistRequestsSnapshot(latestFleetRequests)
        }
    }
    // In-memory cache of coding thread transcripts and session settings so
    // switching sibling tabs or reopening a thread renders instantly without
    // a blank loading state.
    var cachedThreadDetails: [String: FleetThreadDetail] = [:] {
        didSet { saveRecentChats() }
    }

    private func saveRecentChats() {
        let chats = recentThreadKeys.prefix(8).map { key in
            var conv = cachedThreadDetails[key]?.conversation
            if let messages = conv?.messages, messages.count > 8 {
                conv?.messages = Array(messages.suffix(8))
                let oldest = messages[messages.count - 8]
                conv?.oldestMessageId = oldest.archiveSeq.map { "archive:\($0)" } ?? oldest.id
                conv?.hasOlder = true
                conv?.truncated = true
            }
            return WorkspaceCache.RecentChat(key: key, conversation: conv)
        }
        workspaceCache.scheduleSaveRecents(chats)
    }
    private(set) var recentThreadKeys: [String] = []

    func visitThread(_ key: String) {
        guard recentThreadKeys.first != key else { return }
        recentThreadKeys.removeAll { $0 == key }
        recentThreadKeys.insert(key, at: 0)
        if recentThreadKeys.count > 40 {
            let evicted = recentThreadKeys.removeLast()
            cachedThreadDetails.removeValue(forKey: evicted)
            cachedThreadSettings.removeValue(forKey: evicted)
        }
        saveRecentChats()
    }

    var cachedThreadSettings: [String: FleetSessionSettings] = [:]

    private(set) var pendingActionsCount = 0
    private(set) var clarificationsCount = 0
    /// Keeps an approval visible in the detail pane after a failed/terminal
    /// decision removes it from the server's pending list.
    var retainedApproval: PendingAction? = nil

    /// Shared 90s TTL tombstones so acted Needs You cards and approvals vanish
    /// instantaneously across Inbox, Supervisor, Projects, and badges without
    /// resurrecting on stale polls.
    nonisolated static let actedTombstoneTTL: TimeInterval = 90
    private(set) var recentlyActedCardIDs: [String: Date] = [:]
    private(set) var recentlyActedApprovalIDs: [String: Date] = [:]

    struct OptimisticCardRollback {
        let keys: [String]
        let previousFleetState: FleetState?
    }

    struct OptimisticApprovalRollback {
        let approvalID: String
        let previousActions: [PendingAction]?
    }

    // Bumped whenever a live event or a manual action means Tasks/Inbox
    // should refetch; views observe this rather than polling on a timer.
    private(set) var tasksGeneration = 0
    private(set) var inboxGeneration = 0
    // Bumped on the daemon's `fleet` event; the Supervisor tab refetches.
    private(set) var fleetGeneration = 0

    private var eventStream: EventStreamController?
    @ObservationIgnored private var todayRefresh: Task<Void, Never>?
    private var isActive = true

    nonisolated static func activeTombstoneIDs(
        from tombstones: [String: Date],
        now: Date = Date(),
        ttl: TimeInterval = actedTombstoneTTL
    ) -> Set<String> {
        Set(tombstones.compactMap { id, actedAt in
            now.timeIntervalSince(actedAt) <= ttl ? id : nil
        })
    }

    nonisolated static func isCardTombstoned(_ card: SupervisorCard, tombstones: Set<String>) -> Bool {
        guard !tombstones.isEmpty else { return false }
        if tombstones.contains(card.id) { return true }
        if let qid = card.questionId, !qid.isEmpty,
           tombstones.contains(qid) || tombstones.contains("question:\(qid)") {
            return true
        }
        if card.id.hasPrefix("question:") {
            let stripped = String(card.id.dropFirst("question:".count))
            if !stripped.isEmpty && tombstones.contains(stripped) { return true }
        }
        return false
    }

    nonisolated static func filterFleetState(_ state: FleetState, tombstones: Set<String>) -> FleetState {
        guard !tombstones.isEmpty else { return state }
        var filtered = state
        filtered.cards = state.cards.filter { !isCardTombstoned($0, tombstones: tombstones) }
        filtered.questions = state.questions.filter { q in
            !tombstones.contains(q.id) && !tombstones.contains("question:\(q.id)")
        }
        return filtered
    }

    nonisolated static func filterPendingActions(_ actions: [PendingAction], tombstones: Set<String>) -> [PendingAction] {
        guard !tombstones.isEmpty else { return actions }
        return actions.filter { !tombstones.contains($0.id) }
    }

    var activeActedCardIDs: Set<String> {
        Self.activeTombstoneIDs(from: recentlyActedCardIDs)
    }

    var activeActedApprovalIDs: Set<String> {
        Self.activeTombstoneIDs(from: recentlyActedApprovalIDs)
    }

    func isCardTombstoned(_ card: SupervisorCard) -> Bool {
        Self.isCardTombstoned(card, tombstones: activeActedCardIDs)
    }

    func actionableFleetCards(from state: FleetState) -> [SupervisorCard] {
        let active = activeActedCardIDs
        var seen = Set<String>()
        return SupervisorFormat.allActionableCards(state).filter {
            !$0.id.isEmpty
                && SupervisorAttentionCounting.isVisibleCompiledCard(status: $0.compiledDecision?.status, needsYou: $0.needsYou)
                && ($0.compiledDecision?.isVisibleInInbox ?? true)
                && seen.insert($0.id).inserted
                && !Self.isCardTombstoned($0, tombstones: active)
        }
    }

    /// Widgets count the same deduplicated, tombstone-aware decisions as the
    /// in-app Needs You list, not the hub's raw summary.
    private func publishSupervisorGlance() {
        guard let fleet = latestFleetState else { return }
        SupervisorGlanceBuilder.publish(fleet, decisions: actionableFleetCards(from: fleet))
    }

    private func pruneExpiredTombstones(now: Date = Date()) {
        recentlyActedCardIDs = recentlyActedCardIDs.filter { now.timeIntervalSince($0.value) <= Self.actedTombstoneTTL }
        recentlyActedApprovalIDs = recentlyActedApprovalIDs.filter { now.timeIntervalSince($0.value) <= Self.actedTombstoneTTL }
    }

    @discardableResult
    func acceptFleetState(_ fresh: FleetState, now: Date = Date()) -> FleetState {
        pruneExpiredTombstones(now: now)
        let filtered = Self.filterFleetState(fresh, tombstones: activeActedCardIDs)
        latestFleetState = filtered
        return filtered
    }

    @discardableResult
    func markCardActedOptimistically(cardID: String, questionID: String? = nil, now: Date = Date()) -> OptimisticCardRollback {
        pruneExpiredTombstones(now: now)
        var keys: [String] = []
        if !cardID.isEmpty {
            recentlyActedCardIDs[cardID] = now
            keys.append(cardID)
            if cardID.hasPrefix("question:") {
                let stripped = String(cardID.dropFirst("question:".count))
                if !stripped.isEmpty {
                    recentlyActedCardIDs[stripped] = now
                    keys.append(stripped)
                }
            }
        }
        if let qid = questionID, !qid.isEmpty {
            recentlyActedCardIDs[qid] = now
            recentlyActedCardIDs["question:\(qid)"] = now
            keys.append(qid)
            keys.append("question:\(qid)")
        }
        let previous = latestFleetState
        if let current = latestFleetState {
            latestFleetState = Self.filterFleetState(current, tombstones: activeActedCardIDs)
        }
        return OptimisticCardRollback(keys: keys, previousFleetState: previous)
    }

    func rollbackCardActed(_ rollback: OptimisticCardRollback) {
        for key in rollback.keys {
            recentlyActedCardIDs.removeValue(forKey: key)
        }
        if let previous = rollback.previousFleetState {
            latestFleetState = Self.filterFleetState(previous, tombstones: activeActedCardIDs)
        }
    }

    @discardableResult
    func acceptPendingActions(_ actions: [PendingAction], now: Date = Date()) -> [PendingAction] {
        pruneExpiredTombstones(now: now)
        let filtered = Self.filterPendingActions(actions, tombstones: activeActedApprovalIDs)
        workspace.pendingActions = filtered
        pendingActionsCount = filtered.count
        return filtered
    }

    func retainConsumedApproval(_ action: PendingAction, now: Date = Date()) {
        retainedApproval = action
        _ = markApprovalActedOptimistically(id: action.id, now: now)
    }

    @discardableResult
    func markApprovalActedOptimistically(id: String, now: Date = Date()) -> OptimisticApprovalRollback {
        pruneExpiredTombstones(now: now)
        recentlyActedApprovalIDs[id] = now
        let previous = workspace.pendingActions
        if let current = workspace.pendingActions {
            let filtered = Self.filterPendingActions(current, tombstones: activeActedApprovalIDs)
            workspace.pendingActions = filtered
            pendingActionsCount = filtered.count
        } else {
            pendingActionsCount = max(0, pendingActionsCount - 1)
        }
        return OptimisticApprovalRollback(approvalID: id, previousActions: previous)
    }

    func rollbackApprovalActed(_ rollback: OptimisticApprovalRollback) {
        recentlyActedApprovalIDs.removeValue(forKey: rollback.approvalID)
        if let previous = rollback.previousActions {
            let filtered = Self.filterPendingActions(previous, tombstones: activeActedApprovalIDs)
            workspace.pendingActions = filtered
            pendingActionsCount = filtered.count
        }
    }

    var ownerDecisions: [SupervisorCard] {
        guard let fleet = latestFleetState else { return [] }
        return actionableFleetCards(from: fleet)
    }

    var fleetNeedsYouCount: Int { ownerDecisions.count }

    var visibleInboxFleetDecisionsCount: Int {
        isOnPhone ? 0 : fleetNeedsYouCount
    }

    // Unified Inbox badge: always equals the exact rows shown in Inbox
    // (visible fleet decisions + pending approvals + clarifications).
    var inboxBadgeCount: Int {
        visibleInboxFleetDecisionsCount + pendingActionsCount + clarificationsCount
    }

    init(credentials: Credentials, client: DaemonClient? = nil,
         store: SnapshotStore = SnapshotStore(), queue: OutboundQueue = OutboundQueue(),
         chatDirectory: URL = ChatHistoryStore.defaultDirectory) {
        let client = client ?? DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
        self.credentials = credentials
        self.client = client
        self.store = store
        self.queue = queue
        self.snapshot = store.load()
        let workspaceCache = WorkspaceCache(credentials: credentials, directory: chatDirectory)
        self.workspaceCache = workspaceCache
        let isTestEnv = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || ProcessInfo.processInfo.arguments.contains("--ui-testing")
        let loadAsync = !isTestEnv && workspaceCache.shouldLoadAsynchronously()
        if loadAsync {
            self.workspace = WorkspaceSnapshot()
            self.recentThreadKeys = []
            self.cachedThreadDetails = [:]
            self.latestFleetState = nil
            self.latestFleetHierarchy = nil
            self.latestFleetPortfolio = nil
            self.latestFleetRequests = nil
            self.pendingActionsCount = 0
            self.clarificationsCount = 0
        } else {
            let cachedWorkspace = workspaceCache.load()
            self.workspace = cachedWorkspace
            let recents = workspaceCache.loadRecents()
            self.recentThreadKeys = recents.map(\.key)
            self.cachedThreadDetails = Dictionary(recents.map { ($0.key, FleetThreadDetail(key: $0.key, conversation: $0.conversation)) }, uniquingKeysWith: { first, _ in first })
            self.latestFleetState = cachedWorkspace.fleetState
            self.latestFleetHierarchy = cachedWorkspace.fleetHierarchy
            self.latestFleetPortfolio = cachedWorkspace.fleetPortfolio
            self.latestFleetRequests = cachedWorkspace.fleetRequests
            self.pendingActionsCount = cachedWorkspace.pendingActions?.count ?? 0
            self.clarificationsCount = cachedWorkspace.clarifications?.count ?? 0
        }
        self.agentChat = ChatConversation(thread: .agent, client: client,
                                          store: ChatHistoryStore(thread: ConversationThread.agent.rawValue, directory: chatDirectory),
                                          nodeID: credentials.nodeID)
        self.supervisorChat = ChatConversation(thread: .supervisor, client: client,
                                               store: ChatHistoryStore(thread: ConversationThread.supervisor.rawValue, directory: chatDirectory),
                                               nodeID: credentials.nodeID)
        self.conversations = ConversationLibrary(client: client, credentials: credentials, directory: chatDirectory,
                                                 agent: agentChat, supervisor: supervisorChat)
        if loadAsync {
            Task.detached(priority: .userInitiated) { [weak self, workspaceCache] in
                let loaded = await workspaceCache.loadAsync()
                await MainActor.run {
                    guard let self, self.isActive else { return }
                    self.hydrateWorkspaceCacheIfUnset(loaded.snapshot, recents: loaded.recents)
                }
            }
        }
    }

    @ObservationIgnored private lazy var coordinator = RefreshCoordinator(client: client, store: store, queue: queue)

    var statusLine: String {
        if case .unauthorized = lastOutcome { return "Needs re-pairing" }
        return isOnPhone ? hostLabel : credentials.server.host ?? credentials.server.absoluteString
    }

    // Phone-only mode: the daemon is the one embedded in this app.
    var isOnPhone: Bool { credentials.isEmbedded }

    // The connection line names where the agent runs.
    var hostLabel: String { isOnPhone ? "This iPhone" : credentials.server.host ?? "" }

    // An attached fleet event stream does not establish that task data loaded.
    var dataStatus: String {
        switch lastOutcome {
        case .updated, .unchanged: "Synced"
        case .unauthorized: "Needs re-pairing"
        case .offline: snapshot == nil ? "Couldn't load data" : "Showing saved data"
        case .mainUnavailable: "Main connection needs attention"
        case nil: "Not synced yet"
        }
    }

    /// Data loaded on the last refresh: screens then show no connection
    /// line (Settings always shows it).
    var isSynced: Bool {
        switch lastOutcome {
        case .updated, .unchanged: true
        default: false
        }
    }

    var ageMinutes: Int { snapshot?.ageInMinutes() ?? 0 }
    var mainConnectionIssue: MainConnectionIssue? {
        if case .mainUnavailable(let issue) = lastOutcome { return issue }
        return nil
    }
    var refreshFailed: Bool {
        if mainConnectionIssue != nil { return true }
        if case .offline = lastOutcome { return true }
        return snapshot?.lastRefreshFailedAt != nil
    }

    // MARK: - Today

    // Resume and reconnect can follow missed events or failed initial loads.
    // Refresh the observable model as well as disk, and invalidate both lists.
    func refreshData() async {
        guard isActive else { return }
        lastRefreshDataAt = Date()
        bumpTasksGeneration()
        workspace.inboxFetchedAt = nil
        inboxGeneration += 1
        async let inboxRefresh: Void = refreshInbox(force: true)
        async let tasksRefresh: Void = refreshTasks(queue: .user, force: true)
        async let agentTasksRefresh: Void = refreshTasks(queue: .agent, force: true)
        async let fleetSync: Void = refreshFleet(force: true)
        async let portfolioSync: Void = refreshPortfolio(force: true)
        async let requestsSync: Void = refreshRequests(force: true)
        async let effortSync: Void = refreshSupervisorReasoningEffort()
        await refreshToday()
        _ = await (inboxRefresh, tasksRefresh, agentTasksRefresh, fleetSync, portfolioSync, requestsSync, effortSync)
    }

    func refreshToday() async {
        guard isActive else { return }
        if let todayRefresh {
            await todayRefresh.value
            return
        }
        // Resume, reconnect and the Today view can refresh together. Share
        // the whole operation so they cannot send the same queued completion.
        let refresh = Task {
            isRefreshingToday = true
            defer {
                isRefreshingToday = false
                todayRefresh = nil
            }
            let outcome = await coordinator.refresh()
            guard isActive, !Task.isCancelled else { return }
            lastOutcome = outcome
            snapshot = store.load()
        }
        todayRefresh = refresh
        await refresh.value
    }

    // Optimistic: hide the row immediately, queue the completion, then drain
    // in a coalesced background task so rapid multi-checks never block one
    // another and never overwrite `snapshot` with `nil`.
    func completeToday(taskID: String) async {
        guard isActive, !completingTaskIDs.contains(taskID) else { return }
        completingTaskIDs.insert(taskID)
        if let updated = try? store.applyOptimisticCompletion(taskID: taskID) {
            snapshot = updated
        }
        try? queue.enqueue(PendingOp(kind: .completeTask(taskID)))
        bumpTasksGeneration()
        WidgetReload.reloadToday()
        completingTaskIDs.remove(taskID)
        await drainQueuedCompletions()
    }

    private func drainQueuedCompletions() async {
        if let existing = completionDrainTask {
            await existing.value
            guard isActive, !Task.isCancelled else { return }
            if !queue.all().isEmpty {
                await drainQueuedCompletions()
            }
            return
        }
        let task = Task {
            defer { completionDrainTask = nil }
            await coordinator.drainQueue()
            guard isActive, !Task.isCancelled else { return }
            if let latest = store.load() {
                snapshot = latest
            }
            bumpTasksGeneration()
            WidgetReload.reloadToday()
        }
        completionDrainTask = task
        await task.value
    }

    func refreshFleet(force: Bool = false) async {
        guard isActive, !isOnPhone, !ProcessInfo.processInfo.arguments.contains("--ui-testing") else { return }
        if let running = fleetRefresh {
            await running.value
            return
        }
        if !force, latestFleetState != nil, latestFleetHierarchy != nil,
           let fetchedAt = workspace.fleetFetchedAt,
           Date().timeIntervalSince(fetchedAt) < 30 {
            return
        }
        let running = Task {
            isRefreshingFleet = true
            defer {
                isRefreshingFleet = false
                fleetRefresh = nil
            }
            async let stateResult = try? client.fleetState()
            async let hierarchyResult = try? client.fleetHierarchy(limit: 40)
            let (freshState, freshHierarchy) = await (stateResult, hierarchyResult)
            guard isActive, !Task.isCancelled else { return }
            if freshState != nil || freshHierarchy != nil {
                pruneExpiredTombstones()
                let activeCardTombstones = activeActedCardIDs
                isUpdatingFleetCache = true
                if let freshState {
                    latestFleetState = Self.filterFleetState(freshState, tombstones: activeCardTombstones)
                }
                if let freshHierarchy {
                    latestFleetHierarchy = freshHierarchy
                }
                isUpdatingFleetCache = false
                persistFleetSnapshot(state: latestFleetState, hierarchy: latestFleetHierarchy, fetchedAt: Date())
            }
        }
        fleetRefresh = running
        await running.value
    }

    func refreshPortfolio(force: Bool = false) async {
        guard isActive, !isOnPhone, !ProcessInfo.processInfo.arguments.contains("--ui-testing") else { return }
        if let running = portfolioRefresh {
            await running.value
            return
        }
        if !force, latestFleetPortfolio != nil,
           let fetchedAt = portfolioFetchedAt,
           Date().timeIntervalSince(fetchedAt) < 25 {
            return
        }
        let running = Task {
            isRefreshingPortfolio = true
            defer {
                isRefreshingPortfolio = false
                portfolioRefresh = nil
            }
            if let fresh = try? await client.fleetPortfolio(limit: 60) {
                guard isActive, !Task.isCancelled else { return }
                portfolioFetchedAt = Date()
                isUpdatingFleetCache = true
                latestFleetPortfolio = fresh
                isUpdatingFleetCache = false
                persistPortfolioSnapshot(fresh)
            }
        }
        portfolioRefresh = running
        await running.value
    }

    private func persistFleetSnapshot(state: FleetState?, hierarchy: FleetHierarchyResponse?, fetchedAt: Date) {
        guard isActive, !isOnPhone, !ProcessInfo.processInfo.arguments.contains("--ui-testing") else { return }
        workspace.fleetState = state
        workspace.fleetHierarchy = hierarchy
        workspace.fleetFetchedAt = fetchedAt
        workspaceCache.scheduleSave(workspace)
    }

    private func persistPortfolioSnapshot(_ portfolio: FleetPortfolio?) {
        guard isActive, !isOnPhone, !ProcessInfo.processInfo.arguments.contains("--ui-testing") else { return }
        workspace.fleetPortfolio = portfolio
        workspaceCache.scheduleSave(workspace)
    }

    private func persistRequestsSnapshot(_ requests: FleetOwnerRequestsSnapshot?) {
        guard isActive, !isOnPhone, !ProcessInfo.processInfo.arguments.contains("--ui-testing") else { return }
        workspace.fleetRequests = requests
        workspaceCache.scheduleSave(workspace)
    }

    private func hydrateWorkspaceCacheIfUnset(_ snapshot: WorkspaceSnapshot, recents: [WorkspaceCache.RecentChat]) {
        // Fill only slots still empty so live network results that beat disk I/O are never overwritten.
        if workspace.tasks.isEmpty && !snapshot.tasks.isEmpty {
            workspace.tasks = snapshot.tasks
            workspace.tasksFetchedAt = snapshot.tasksFetchedAt
        }
        if workspace.pendingActions == nil, let actions = snapshot.pendingActions {
            let filtered = Self.filterPendingActions(actions, tombstones: activeActedApprovalIDs)
            workspace.pendingActions = filtered
            pendingActionsCount = filtered.count
        }
        if workspace.clarifications == nil, let clarifications = snapshot.clarifications {
            workspace.clarifications = clarifications
            clarificationsCount = clarifications.count
        }
        if workspace.inboxFetchedAt == nil {
            workspace.inboxFetchedAt = snapshot.inboxFetchedAt
        }
        if workspace.fleetFetchedAt == nil {
            workspace.fleetFetchedAt = snapshot.fleetFetchedAt
        }
        if recentThreadKeys.isEmpty && !recents.isEmpty {
            recentThreadKeys = recents.map(\.key)
        }
        for recent in recents where cachedThreadDetails[recent.key] == nil {
            cachedThreadDetails[recent.key] = FleetThreadDetail(key: recent.key, conversation: recent.conversation)
        }
        isUpdatingFleetCache = true
        let activeCardTombstones = activeActedCardIDs
        if latestFleetState == nil, let state = snapshot.fleetState {
            let filtered = Self.filterFleetState(state, tombstones: activeCardTombstones)
            latestFleetState = filtered
            workspace.fleetState = filtered
        }
        if latestFleetHierarchy == nil, let hierarchy = snapshot.fleetHierarchy {
            latestFleetHierarchy = hierarchy
            workspace.fleetHierarchy = hierarchy
        }
        if latestFleetPortfolio == nil, let portfolio = snapshot.fleetPortfolio {
            latestFleetPortfolio = portfolio
            workspace.fleetPortfolio = portfolio
        }
        if latestFleetRequests == nil, let requests = snapshot.fleetRequests {
            latestFleetRequests = requests
            workspace.fleetRequests = requests
        }
        isUpdatingFleetCache = false
    }

    func refreshRequests(force: Bool = false) async {
        guard isActive, !isOnPhone, !ProcessInfo.processInfo.arguments.contains("--ui-testing") else { return }
        if let running = requestsRefresh {
            await running.value
            return
        }
        if !force, latestFleetRequests != nil,
           let fetchedAt = requestsFetchedAt,
           Date().timeIntervalSince(fetchedAt) < 25 {
            return
        }
        let running = Task {
            isRefreshingRequests = true
            defer {
                isRefreshingRequests = false
                requestsRefresh = nil
            }
            do {
                let fresh = try await client.fleetRequests(limit: 250)
                guard isActive, !Task.isCancelled else { return }
                requestsFetchedAt = Date()
                requestsError = nil
                isUpdatingFleetCache = true
                latestFleetRequests = fresh
                isUpdatingFleetCache = false
                persistRequestsSnapshot(fresh)
            } catch let error as DaemonError {
                guard isActive, !Task.isCancelled else { return }
                switch error {
                case .server(let code, _) where code == 404 || code == 503:
                    requestsError = nil
                default:
                    requestsError = InboxLoader.message(for: error)
                }
            } catch {
                guard isActive, !Task.isCancelled else { return }
                requestsError = nil
            }
        }
        requestsRefresh = running
        await running.value
    }

    @discardableResult
    func updateRequestStatus(id: String, status: String) async -> Bool {
        let cleanID = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanStatus = status.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isActive, !isOnPhone, !cleanID.isEmpty, !cleanStatus.isEmpty else { return false }
        guard !updatingRequestIDs.contains(cleanID) else { return false }
        updatingRequestIDs.insert(cleanID)
        defer { updatingRequestIDs.remove(cleanID) }
        do {
            try await client.updateFleetRequestStatus(id: cleanID, status: cleanStatus)
            await refreshRequests(force: true)
            return true
        } catch {
            return false
        }
    }

    @discardableResult
    func updateProjectMeta(name: String, pinned: Bool? = nil, approvedDone: Bool? = nil) async -> Bool {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isActive, !isOnPhone, !cleanName.isEmpty else { return false }
        let key = cleanName.lowercased()
        guard !updatingProjectNames.contains(key) else { return false }
        updatingProjectNames.insert(key)
        defer { updatingProjectNames.remove(key) }
        do {
            try await client.updateProjectMeta(name: cleanName, pinned: pinned, approvedDone: approvedDone)
            async let portfolioSync: Void = refreshPortfolio(force: true)
            async let fleetSync: Void = refreshFleet(force: true)
            _ = await (portfolioSync, fleetSync)
            bumpFleetGeneration()
            return true
        } catch {
            return false
        }
    }

    func refreshSupervisorReasoningEffort() async {
        guard isActive, !isOnPhone, !ProcessInfo.processInfo.arguments.contains("--ui-testing") else { return }
        if let fresh = try? await client.supervisorReasoningEffort() {
            guard isActive else { return }
            supervisorReasoningEffort = fresh
        }
    }

    @discardableResult
    func setSupervisorReasoningEffort(_ effort: String?) async -> Bool {
        guard isActive, !isOnPhone, !isUpdatingSupervisorReasoningEffort else { return false }
        isUpdatingSupervisorReasoningEffort = true
        defer { isUpdatingSupervisorReasoningEffort = false }
        do {
            let updated = try await client.setSupervisorReasoningEffort(effort)
            guard isActive else { return false }
            supervisorReasoningEffort = updated
            return true
        } catch {
            return false
        }
    }

    // MARK: - Inbox badge

    func refreshInboxCounts() async { await refreshInbox() }

    // Views read disk-backed state synchronously; requests refresh it in the
    // background. Concurrent tab/foreground/SSE refreshes share one request.
    func refreshTasks(queue: TaskQueue, force: Bool = false) async {
        guard isActive else { return }
        let key = queue.rawValue
        if let running = taskRefreshes[key] { await running.value; return }
        if !force, let fetchedAt = workspace.tasksFetchedAt[key],
           Date().timeIntervalSince(fetchedAt) < 30 { return }
        let running = Task {
            loadingQueues.insert(key)
            defer { loadingQueues.remove(key); taskRefreshes[key] = nil }
            // If an event/mutation arrives during the request, fetch again
            // before declaring this queue fresh. Callers still coalesce.
            var generation: Int
            repeat {
                generation = tasksGeneration
                do {
                    let tasks = try await client.tasks(queue: key, limit: Int.max)
                    guard isActive, !Task.isCancelled else { return }
                    workspace.tasks[key] = tasks
                    workspace.tasksFetchedAt[key] = generation == tasksGeneration ? Date() : nil
                    tasksErrors[key] = nil
                    workspaceCache.scheduleSave(workspace)
                } catch {
                    guard isActive, !Task.isCancelled else { return }
                    workspace.tasksFetchedAt[key] = nil
                    tasksErrors[key] = InboxLoader.message(for: error)
                }
            } while isActive && !Task.isCancelled && generation != tasksGeneration
        }
        taskRefreshes[key] = running
        await running.value
    }

    func refreshInbox(force: Bool = false) async {
        guard isActive else { return }
        if let running = inboxRefresh { await running.value; return }
        if !force, let fetchedAt = workspace.inboxFetchedAt,
           Date().timeIntervalSince(fetchedAt) < 30 { return }
        let running = Task {
            isRefreshingInbox = true
            defer { isRefreshingInbox = false; inboxRefresh = nil }
            var generation: Int
            repeat {
                generation = inboxGeneration
                // A slow or failing section cannot hide the other section.
                async let actions: Void = refreshPendingActions()
                async let questions: Void = refreshClarifications()
                _ = await (actions, questions)
                guard isActive, !Task.isCancelled else { return }
                workspace.inboxFetchedAt = pendingActionsError == nil && clarificationsError == nil
                    && generation == inboxGeneration ? Date() : nil
                workspaceCache.scheduleSave(workspace)
            } while isActive && !Task.isCancelled && generation != inboxGeneration
        }
        inboxRefresh = running
        await running.value
    }

    private func refreshPendingActions() async {
        do {
            let actions = try await client.pendingActions(status: "pending")
            guard isActive, !Task.isCancelled else { return }
            _ = acceptPendingActions(actions)
            pendingActionsError = nil
        } catch {
            guard isActive, !Task.isCancelled else { return }
            pendingActionsError = InboxLoader.message(for: error)
        }
    }

    private func refreshClarifications() async {
        do {
            let questions = try await client.clarifications(status: "pending")
            guard isActive, !Task.isCancelled else { return }
            workspace.clarifications = questions
            clarificationsCount = questions.count
            clarificationsError = nil
        } catch {
            guard isActive, !Task.isCancelled else { return }
            clarificationsError = InboxLoader.message(for: error)
        }
    }

    func bumpTasksGeneration() {
        workspace.tasksFetchedAt = [:]
        tasksGeneration += 1
    }

    func claimTaskInPaseo(_ task: TaskRecord, workspace: String? = nil) async throws -> FleetTaskClaimResponse {
        let res = try await client.fleetClaimTask(
            taskId: task.id,
            workspace: workspace ?? task.sourceMeta?.project,
            project: task.sourceMeta?.project,
            subchannel: task.sourceMeta?.subchannel
        )
        bumpTasksGeneration()
        fleetGeneration += 1
        return res
    }
    func bumpInboxGeneration() {
        workspace.inboxFetchedAt = nil
        inboxGeneration += 1
        Task { await refreshInbox(force: true) }
    }

    func bumpFleetGeneration() {
        fleetGeneration += 1
    }

    // MARK: - Live events

    func startEventStream(monitorNetwork: Bool = true) {
        guard isActive, eventStream == nil else { return }
        let controller = EventStreamController(client: client, monitorNetwork: monitorNetwork)
        eventStream = controller
        Task { [weak self] in
            guard let self else { return }
            for await event in controller.events() {
                self.handle(event)
            }
        }
    }

    func handleForeground() {
        reconnectIfNeeded()
    }

    func reconnectIfNeeded() {
        guard isActive else { return }
        if let eventStream {
            eventStream.reconnectNow()
        } else {
            startEventStream()
        }
    }

    func stopEventStream() {
        eventStream?.stop()
        eventStream = nil
    }

    var isStreamConnected: Bool { eventStream?.isConnected ?? false }
    var streamReconnectCount: Int { eventStream?.reconnectCount ?? 0 }
    var streamLastConnectedAt: Date? { eventStream?.lastConnectedAt }

    func handle(_ event: DaemonEvent) {
        switch event {
        case .taskUpdated, .taskAutoChanged:
            bumpTasksGeneration()
            Task { await refreshToday() }
        case .taskReminder:
            break
        case .pendingAction, .pendingActionResolved, .clarificationCreated:
            bumpInboxGeneration()
        case .conversationUpdated:
            // Another device (or this one) stored a turn in a shared thread.
            Task { await conversations.refreshOpenChats() }
        case .fleet:
            fleetGeneration += 1
        case .hello:
            // A (re)connected stream may have missed updates while it was down,
            // but skip a redundant full refresh if one just ran within 5s and
            // this is the initial hello rather than a reconnect.
            let reconnects = streamReconnectCount
            let isReconnect = reconnects > lastSeenReconnectCount
            lastSeenReconnectCount = reconnects
            let recentlyRefreshed = lastRefreshDataAt.map { Date().timeIntervalSince($0) < 5 } ?? false
            if isReconnect || !recentlyRefreshed {
                Task { await refreshData() }
            }
            Task { await conversations.refreshOpenChats() }
        case .unknown(let name) where name == "compiled_decision_updated" || name == "compiled-decision-updated":
            bumpFleetGeneration()
            bumpInboxGeneration()
            Task { await refreshFleet(force: true) }
        case .unknown(let name) where name == "brief_updated" || name == "brief-updated":
            bumpFleetGeneration()
            bumpInboxGeneration()
            Task {
                async let fleetSync: Void = refreshFleet(force: true)
                async let portfolioSync: Void = refreshPortfolio(force: true)
                async let chatSync: Void = conversations.refreshOpenChats()
                _ = await (fleetSync, portfolioSync, chatSync)
            }
        case .unknown:
            break
        }
    }

    // MARK: - Revoke

    // Setup replay pauses the old model without deleting offline work. A
    // completed daemon switch still uses detach() to isolate its stores.
    func suspendForOnboarding() {
        invalidateRefresh()
        conversations.suspend()
    }

    func revoke() async {
        // Nothing queued goes out through this pairing again, even if the
        // hub's revocation below fails and it comes back into reach.
        SupervisorActionCenter.shared.release(client)
        invalidateRefresh()
        // Local push state goes first; best-effort relay cleanup runs apart
        // from the credential revocation so a relay outage cannot delay it.
        await PushRegistrar.shared.forget(client: client)
        try? await client.revoke()
        stopEventStream()
        conversations.forget()
        Credentials.clear()
        workspaceCache.delete()
        try? store.delete()
        try? queue.clear()
    }

    // Leaves this daemon without revoking: switching between the agent on
    // this iPhone and a server keeps both credentials, but nothing cached
    // from one may show up as the other's.
    //
    // Leaving a Mac for the iPhone agent parks the Mac's queued work (task
    // completions made while it was unreachable) instead of dropping it;
    // switching back restores it.
    func detach(parkedQueue: OutboundQueue = .parkedForServer()) {
        SupervisorActionCenter.shared.release(client)
        invalidateRefresh()
        stopEventStream()
        conversations.forget()
        try? store.delete()
        if credentials.isEmbedded {
            try? queue.clear()
        } else {
            try? queue.move(to: parkedQueue)
        }
    }

    /// Live-reconciles a Supervisor chat decision pointer card against Inbox
    /// tombstones and the latest fleet snapshot so handled/dismissed cards stop
    /// showing an active "Review in Inbox" CTA immediately.
    func liveResolvedStatus(for card: DecisionCardItem) -> String? {
        if let existing = card.resolvedStatus?.trimmingCharacters(in: .whitespacesAndNewlines),
           !existing.isEmpty {
            return existing
        }
        let tombstones = activeActedCardIDs
        if tombstones.contains(card.id) { return "answered" }
        let qid = card.questionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let qid, !qid.isEmpty,
           tombstones.contains(qid) || tombstones.contains("question:\(qid)") {
            return "answered"
        }
        guard let fleet = latestFleetState else { return nil }
        let openCards = ownerDecisions
        let openQuestions = fleet.questions.filter {
            SupervisorAttentionCounting.isVisibleCompiledCard(status: $0.compiledDecision?.status, needsYou: $0.needsYou)
                && ($0.compiledDecision?.isVisibleInInbox ?? true)
        }
        if let qid, !qid.isEmpty {
            let stillOpenInCards = openCards.contains { c in
                c.questionId == qid || c.id == qid || c.id == "question:\(qid)"
            }
            let stillOpenInQuestions = openQuestions.contains { $0.id == qid }
            if !stillOpenInCards && !stillOpenInQuestions {
                return "closed"
            }
            return nil
        }
        if card.id.hasPrefix("syn-") || card.id.hasPrefix("ac-") || card.id.hasPrefix("q-") {
            let matchesID = openCards.contains { $0.id == card.id }
            let tk = card.targetThreadKey?.trimmingCharacters(in: .whitespacesAndNewlines)
            let matchesThread: Bool = {
                guard let tk, !tk.isEmpty else { return false }
                return openCards.contains { $0.threadKey == tk || $0.threadKeys.contains(tk) }
            }()
            if !matchesID && !matchesThread {
                return "closed"
            }
        }
        return nil
    }

    private func invalidateRefresh() {
        isActive = false
        todayRefresh?.cancel()
        taskRefreshes.values.forEach { $0.cancel() }
        inboxRefresh?.cancel()
        fleetRefresh?.cancel()
        portfolioRefresh?.cancel()
        requestsRefresh?.cancel()
        completionDrainTask?.cancel()
        stopEventStream()
    }
}

// The widget lives in a separate process; both the app and the widget
// extension link WidgetKit, so this is a thin, testable-by-inspection
// wrapper rather than scattering `WidgetCenter.shared.reloadTimelines` calls
// at every call site that mutates the snapshot.
enum WidgetReload {
    static func reloadToday() {
        WidgetCenter.shared.reloadTimelines(ofKind: TodayWidgetKind.value)
    }

    static func reloadGlance() {
        WidgetCenter.shared.reloadTimelines(ofKind: SupervisorGlanceKind.value)
    }
}
