import CryptoKit
import AppKit
import Foundation
import SupervisorChannelsKit

/// The coding-agent supervisor's open questions, from the LOCAL daemon's
/// /fleet/api/* routes (the same JSON the /fleet page uses).
///
/// Fails soft: a daemon without a supervisor (404/503), or one that is off
/// with nothing open, just hides the Supervisor tab (never while the owner is
/// on it). Nothing here is optimistic — an answer can take minutes to reach
/// the agent (typing into an app), and the question stays on screen, in
/// flight, until the daemon says what happened.
@MainActor
final class FleetConsumer: ObservableObject {
  static let shared = FleetConsumer(recentDefaults: .standard)

  @Published private(set) var questions: [FleetQuestion] = []
  @Published private(set) var openQuestionIDs: Set<String> = []
  /// The last scan's threads, for the Watching list under the questions.
  @Published private(set) var threads: [FleetThread] = []
  @Published private(set) var migratedRecents: [String] = []
  /// The hub's decision brief for each open question, by question id.
  @Published private(set) var cardBriefs: [String: FleetCardBrief] = [:]
  @Published var recentlyAnsweredSummaries: [AnsweredQuestionSummary] = []
  @Published private(set) var activityEvents: [FleetActivityEvent] = []
  @Published private(set) var nextTickAt: String? = nil
  /// Watching groups the owner opened that start collapsed (Quiet).
  @Published private(set) var openWatchGroups: Set<String> = []
  @Published private(set) var status: FleetStatus? = nil
  /// False hides the Supervisor tab.
  @Published private(set) var available = false
  @Published private(set) var isLoading = false
  @Published private(set) var scanning = false
  /// Question ids with an answer or dismissal in flight.
  @Published private(set) var inFlight: Set<String> = []
  /// Option value currently in flight per question id (for immediate spinner feedback).
  @Published private(set) var inFlightOption: [String: String] = [:]
  /// Answers that timed out here while the daemon may still be delivering
  /// them. Their buttons stay off until the question closes or the wait ends:
  /// a second tap would only hit the daemon's in-progress guard.
  @Published private(set) var stillSending: Set<String> = []
  /// Each open question's last result, shown in its own row, so two answers
  /// in flight can never be mixed up.
  @Published private(set) var notes: [String: FleetNote] = [:]
  /// Scan, refresh, and closed-question results.
  @Published private(set) var lastOutcome: String? = nil
  @Published private(set) var lastError: String? = nil
  /// The question or thread on the detail screen; nil shows the lists.
  /// Changes the panel's height.
  @Published private(set) var openItem: FleetOpenItem? = nil
  /// Typed replies not sent yet, by FleetOpenItem.key. Kept across Back and
  /// a failed send; cleared once the hub takes it.
  @Published private(set) var drafts: [String: String] = [:]
  /// Optional image payloads attached to a workspace reply, keyed by FleetOpenItem.key.
  @Published var pendingReplyImages: [String: [[String: Any]]] = [:]
  /// Files the owner picked for a chat reply, by reply slot.
  @Published var pendingReplyFiles: [String: [FleetHandoffFile]] = [:]
  /// One idempotency nonce per draft until the hub takes it. It moves with
  /// a draft (moveReplyAttachments), so a retry keeps the same key.
  var replyNonces: [String: String] = [:]
  /// FleetOpenItem keys with a reply in flight.
  @Published private(set) var replyInFlight: Set<String> = []
  /// Each item's last reply result, under its reply box.
  @Published private(set) var replyNotes: [String: FleetNote] = [:]
  /// GET /fleet/api/threads/:key, by thread key, for opened rows and cards.
  /// Bounded with LRU eviction (`maxCachedDetails`) so hours of browsing do not
  /// accumulate unbounded transcript memory.
  @Published private(set) var details: [String: FleetThreadDetail] = [:]
  @Published private(set) var detailLoading: Set<String> = []
  /// Thread keys currently paginating older messages (`?limit=40&before=<oldestId>`).
  @Published var loadingOlderDetail: Set<String> = []
  /// Per-thread detail fetch error message (timeout, offline, HTTP failure), cleared on reload/success.
  @Published private(set) var detailErrors: [String: String] = [:]
  nonisolated static let detailTimeoutSeconds: TimeInterval = 45
  nonisolated static let detailRetryBackoffNanoseconds: UInt64 = 1_200_000_000
  /// Per-thread Paseo/agent session settings (`GET/POST /fleet/api/threads/:key/settings`).
  @Published private(set) var sessionSettings: [String: FleetSessionSettings] = [:]
  @Published private(set) var sessionSettingsLoading: Set<String> = []
  @Published private(set) var sessionSettingsUpdating: Set<String> = []
  @Published private(set) var sessionSettingsNotes: [String: FleetNote] = [:]
  /// Threads opened from Command-K search, newest last. The last scan may
  /// not list them (a sleeping or archived chat), so their detail is kept
  /// across refreshes instead of being dropped with the scan's.
  @Published private(set) var keptThreadKeys: [String] = []
  static let keptThreadLimit = 12
  nonisolated static let defaultMaxCachedDetails = 40
  /// Thread keys pinned or actively focused in the workspace (protected from LRU eviction).
  var pinnedDetailKeys: Set<String> = []
  /// LRU access order for cached `details` (oldest first, most recently used last).
  private var detailAccessOrder: [String] = []
  let maxCachedDetails: Int
  /// Thread keys with a Push now, Mute or Unmute in flight.
  @Published private(set) var threadInFlight: Set<String> = []
  /// Each thread's last Push now, Mute or Unmute result, in its row.
  @Published private(set) var threadNotes: [String: FleetNote] = [:]
  @Published private(set) var workspaces: [FleetWorkspaceEntry] = []
  @Published private(set) var hierarchyProjects: [FleetHierarchyProject] = []
  @Published private(set) var portfolio: FleetPortfolioSnapshot? = nil
  @Published private(set) var isLoadingPortfolio: Bool = false
  @Published private(set) var portfolioError: String? = nil
  @Published private(set) var ownerRequests: FleetOwnerRequestsSnapshot? = nil
  @Published private(set) var isLoadingOwnerRequests: Bool = false
  @Published private(set) var ownerRequestsError: String? = nil
  @Published private(set) var updatingProjectNames: Set<String> = []
  @Published private(set) var updatingRequestIds: Set<String> = []
  /// Active index in the compact overlay single-card deck.
  @Published var currentQuestionIndex: Int = 0
  /// Whether the collapsible session list in the overlay is expanded.
  @Published var watchingExpanded: Bool = false
  /// An ask with several questions: the owner's unsent answers and skips,
  /// by question id, then item id. Mirrored to UserDefaults so a walkthrough
  /// resumes after a relaunch.
  @Published private(set) var itemDrafts: [String: [String: FleetQuestionItemDraft]] = [:]
  /// Open question walkthroughs: question id -> the item index on screen.
  /// Changes the panel's height.
  @Published private(set) var walkthroughs: [String: Int] = [:]
  /// Question ids with an answer_items request in flight.
  @Published private(set) var itemsInFlight: Set<String> = []
  /// Each several-question ask's last send result.
  @Published private(set) var itemNotes: [String: FleetNote] = [:]

  /// Bumped by every refresh start and every apply. A refresh publishes only
  /// if nothing newer started or landed meanwhile, so a slow GET can never
  /// overwrite the state an answer or a scan just returned.
  private var generation: UInt64 = 0
  /// Monotonic revisions & fetch timestamp for O(1) SwiftUI derived-state cache invalidation.
  private(set) var stateRevision: UInt64 = 0
  private(set) var hierarchyRevision: UInt64 = 0
  private(set) var portfolioRevision: UInt64 = 0
  private(set) var ownerRequestsRevision: UInt64 = 0
  private(set) var lastFetchedAt: Date? = nil
  private var lastHierarchyFetchedAt: Date? = nil
  private var lastPortfolioFetchedAt: Date? = nil
  private var lastOwnerRequestsFetchedAt: Date? = nil
  /// Depth counter, not a Bool: overlapping refreshes each own one decrement.
  private var loadingDepth = 0

  /// Revision-memoized ProjectsBoardSnapshot cache so Right Rail, Projects Board,
  /// and Workspace Sidebar share one build per data change instead of rebuilding
  /// the 1,000-line board 2–3× on every SwiftUI body pass.
  private struct ProjectsBoardCacheKey: Equatable {
    let stateRevision: UInt64
    let hierarchyRevision: UInt64
    let portfolioRevision: UInt64
    let liveAuthoritative: Bool
    let actedCount: Int
  }
  private var cachedProjectsBoardKey: ProjectsBoardCacheKey?
  private var cachedProjectsBoardValue: ProjectsBoardSnapshot?

  func cachedProjectsBoard(liveQuestionsAuthoritative: Bool? = nil) -> ProjectsBoardSnapshot {
    let authoritative = liveQuestionsAuthoritative ?? (lastFetchedAt != nil)
    let key = ProjectsBoardCacheKey(
      stateRevision: stateRevision,
      hierarchyRevision: hierarchyRevision,
      portfolioRevision: portfolioRevision,
      liveAuthoritative: authoritative,
      actedCount: activeActedQuestionIDs.count
    )
    if let cachedProjectsBoardKey, cachedProjectsBoardKey == key, let value = cachedProjectsBoardValue {
      return value
    }
    let built = ProjectsBoardBuilder.build(
      portfolio: portfolio,
      hierarchyProjects: hierarchyProjects,
      threads: threads,
      questions: questions,
      liveQuestionsAuthoritative: authoritative,
      actedQuestionIDs: activeActedQuestionIDs
    )
    cachedProjectsBoardKey = key
    cachedProjectsBoardValue = built
    return built
  }
  /// True when `lastError` came from a refresh, so the next good refresh may
  /// clear it. An answer's error stays until Dismiss or the next action.
  private var refreshOwnsError = false
  /// What the last state said: a supervisor that is on, or has questions.
  /// `available` can stay true past this while the owner is on the tab.
  private var hasSupervisor = false
  /// When each `stillSending` wait ends.
  private var sendingDeadline: [String: Date] = [:]
  /// The `stillSending` waits that are a Merge or Admin Merge (not an
  /// answer): the hub's attempt on the card says when they are over.
  private var mergeWaits: Set<String> = []
  /// One follow-up refresh while a tick runs: a tick that throws never emits
  /// its "fleet" event, and `running` must not stick.
  private var runningRecheck: Task<Void, Never>?
  private var sseTask: Task<Void, Never>?
  private var sseRefreshTask: Task<Void, Never>?
  private var ssePendingPortfolioRefresh = false
  private var sseSubscribedBaseURL: URL?
  private var sseSubscribedToken: String?
  private static let stillSendingWait: TimeInterval = 300
  nonisolated static let actedTombstoneTTL: TimeInterval = 90
  private static let dismissedStepperDefaultsKey = "openagi.fleet.dismissedStepperKeys"
  private static let maxDismissedStepperKeys = 200
  private var recentlyActedQuestionIds: [String: Date] = [:]
  private var recentlyAnsweredStepperItemsByQuestion: [String: [String: Date]] = [:]
  @Published private(set) var dismissedStepperKeys: Set<String> = []
  /// The scan the opened row's detail was last read for.
  private var lastDetailTick: String?
  private var activeDetailReads: Set<String> = []
  private var pendingDetails: Set<String> = []
  private let fetchDetail: (URLRequest) async throws -> (Data, URLResponse)
  /// Replies' POSTs; tests stand in for the hub.
  private let send: (URLRequest) async throws -> (Data, URLResponse)
  /// Direct chat reply transport with bounded 45s request / 90s resource timeouts.
  private let sendReplyTransport: (URLRequest) async throws -> (Data, URLResponse)
  /// State GETs; defaults to URLSession.shared, injectable so tests never hit a live daemon.
  private let fetchState: (URLRequest) async throws -> (Data, URLResponse)
  private let recentDefaults: UserDefaults?

  private func recentCacheKey() -> String {
    let identity = AppState.shared.baseURL.absoluteString + "\n" + (AppState.shared.authToken() ?? "")
    let digest = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
    return "workspace.recentTranscript." + digest
  }

  func restoreRecentDetails(_ keys: [String]) {
    guard let pages = recentDefaults?.dictionary(forKey: recentCacheKey()) else { return }
    for key in keys.prefix(8) where details[key] == nil {
      guard let data = pages[key] as? Data, let detail = FleetThreadDetail.decodeResponse(data),
            detail.key == key else { continue }
      storeDetail(detail, for: key)
    }
  }

  private func saveRecentDetail(_ data: Data, key: String, scope: String?) {
    guard let defaults = recentDefaults, let scope, scope == recentCacheKey(), data.count <= 512 * 1024 else { return }
    let keys = SidebarRecentSessionsHelper.parseKeys(defaults.string(forKey: "workspace.recentSessionKeys") ?? "")
    guard keys.contains(key) else { return }
    var pages = (defaults.dictionary(forKey: scope) ?? [:]).filter { keys.contains($0.key) }
    guard pages[key] as? Data != data else { return }
    pages[key] = data
    defaults.set(pages, forKey: scope)
  }

  private let itemDraftStore: FleetQuestionItemDraftStore

  private nonisolated static let replyURLSession: URLSession = {
    let config = URLSessionConfiguration.default
    config.timeoutIntervalForRequest = 45
    config.timeoutIntervalForResource = 90
    return URLSession(configuration: config)
  }()

  init(fetchDetail: @escaping (URLRequest) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(for: $0) },
       send: ((URLRequest) async throws -> (Data, URLResponse))? = nil,
       fetchState: @escaping (URLRequest) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(for: $0) },
       itemDraftDefaults: UserDefaults = .standard,
       recentDefaults: UserDefaults? = nil,
       maxCachedDetails: Int = FleetConsumer.defaultMaxCachedDetails) {
    self.recentDefaults = recentDefaults
    self.fetchDetail = fetchDetail
    self.send = send ?? { try await URLSession.shared.data(for: $0) }
    self.sendReplyTransport = send ?? { try await FleetConsumer.replyURLSession.data(for: $0) }
    self.fetchState = fetchState
    self.itemDraftStore = FleetQuestionItemDraftStore(defaults: itemDraftDefaults)
    self.maxCachedDetails = max(1, maxCachedDetails)
    if NSClassFromString("XCTestCase") == nil,
       let saved = UserDefaults.standard.stringArray(forKey: Self.dismissedStepperDefaultsKey) {
      self.dismissedStepperKeys = Set(saved.suffix(Self.maxDismissedStepperKeys))
    }
  }

  /// Snapshot captured before optimistic removal so genuine non-404/409 errors can roll back cleanly.
  struct OptimisticQuestionRollback {
    let question: FleetQuestion?
    let index: Int?
    let cardBrief: FleetCardBrief?
    let portfolio: FleetPortfolioSnapshot?
  }

  var activeActedQuestionIDs: Set<String> {
    Self.activeTombstoneIDs(from: recentlyActedQuestionIds)
  }

  static func activeTombstoneIDs(
    from tombstones: [String: Date],
    now: Date = Date(),
    ttl: TimeInterval = actedTombstoneTTL
  ) -> Set<String> {
    Set(tombstones.compactMap { id, actedAt in
      now.timeIntervalSince(actedAt) <= ttl ? id : nil
    })
  }

  static func customAnswerPayload(text: String) -> [String: Any] {
    ["customAnswer": text, "reply": text]
  }

  static func filterPortfolio(
    _ snapshot: FleetPortfolioSnapshot,
    tombstones: Set<String>
  ) -> FleetPortfolioSnapshot {
    guard !tombstones.isEmpty else { return snapshot }
    var totalRemoved = 0
    var changed = false
    let updatedProjects = snapshot.projects.map { proj -> FleetPortfolioProject in
      let remaining = proj.openQuestions.filter { !tombstones.contains($0.id) }
      let removed = proj.openQuestions.count - remaining.count
      guard removed > 0 else { return proj }
      changed = true
      totalRemoved += removed
      let nextNeedsYou = max(0, proj.counts.needsYou - removed)
      let updatedCounts = FleetPortfolioCounts(
        running: proj.counts.running,
        waitingCi: proj.counts.waitingCi,
        needsYou: nextNeedsYou,
        orphanedNeedsHuman: proj.counts.orphanedNeedsHuman,
        stalled: proj.counts.stalled,
        done: proj.counts.done,
        total: proj.counts.total,
        activeWork: proj.counts.activeWork,
        openPrs: proj.counts.openPrs,
        blocked: proj.counts.blocked,
        agentWork: proj.counts.agentWork,
        prNotReady: proj.counts.prNotReady
      )
      return FleetPortfolioProject(
        id: proj.id,
        name: proj.name,
        counts: updatedCounts,
        latestActivityAt: proj.latestActivityAt,
        openQuestions: remaining,
        activeWork: proj.activeWork,
        threads: proj.threads,
        pinned: proj.pinned,
        priority: proj.priority,
        repo: proj.repo,
        status: proj.status,
        stage: proj.stage,
        stageReason: proj.stageReason,
        approvedDone: proj.approvedDone,
        headline: proj.headline,
        monitoringHeadline: proj.monitoringHeadline,
        goal: proj.goal,
        hasExplicitGoal: proj.hasExplicitGoal,
        matchers: proj.matchers,
        deadlineAt: proj.deadlineAt,
        openPrs: proj.openPrs,
        blockedItems: proj.blockedItems,
        waitingCiItems: proj.waitingCiItems,
        charter: proj.charter
      )
    }
    guard changed else { return snapshot }
    let nextTotals = FleetPortfolioTotals(
      projects: snapshot.totals.projects,
      threads: snapshot.totals.threads,
      running: snapshot.totals.running,
      waitingCi: snapshot.totals.waitingCi,
      needsYou: max(0, snapshot.totals.needsYou - totalRemoved),
      orphanedNeedsHuman: snapshot.totals.orphanedNeedsHuman,
      stalled: snapshot.totals.stalled,
      activeWorkItems: snapshot.totals.activeWorkItems,
      activeWorkUnowned: snapshot.totals.activeWorkUnowned,
      pinned: snapshot.totals.pinned,
      blocked: snapshot.totals.blocked,
      openPrs: snapshot.totals.openPrs,
      waitingOnYou: snapshot.totals.waitingOnYou,
      movingForward: snapshot.totals.movingForward,
      done: snapshot.totals.done,
      shippedLast24hCount: snapshot.totals.shippedLast24hCount,
      autoUnblockingCount: snapshot.totals.autoUnblockingCount
    )
    return FleetPortfolioSnapshot(
      at: snapshot.at,
      snapshotAt: snapshot.snapshotAt,
      totals: nextTotals,
      projects: updatedProjects,
      briefPrompt: snapshot.briefPrompt,
      summary: snapshot.summary
    )
  }

  private func pruneExpiredQuestionTombstones(now: Date = Date()) {
    recentlyActedQuestionIds = recentlyActedQuestionIds.filter { now.timeIntervalSince($0.value) <= Self.actedTombstoneTTL }
  }

  /// Immediately tombstones `questionId` (90s TTL) and strips it from `questions`,
  /// `openQuestionIDs`, `cardBriefs`, and cached `portfolio` before awaiting the network.
  @discardableResult
  func markOptimisticallyActed(questionId: String, now: Date = Date()) -> OptimisticQuestionRollback {
    pruneExpiredQuestionTombstones(now: now)
    recentlyActedQuestionIds[questionId] = now
    let existingIndex = questions.firstIndex(where: { $0.id == questionId })
    let existingQuestion = existingIndex.map { questions[$0] }
    let existingBrief = cardBriefs[questionId]
    if let cardId = existingBrief?.id, !cardId.isEmpty, cardId != questionId {
      recentlyActedQuestionIds[cardId] = now
    }
    let previousPortfolio = portfolio

    questions.removeAll { $0.id == questionId }
    openQuestionIDs.remove(questionId)
    cardBriefs.removeValue(forKey: questionId)
    if let cardId = existingBrief?.id {
      cardBriefs = cardBriefs.filter { $0.key != questionId && $0.value.id != cardId }
    }
    if currentQuestionIndex >= questions.count {
      currentQuestionIndex = max(0, questions.count - 1)
    }
    if let currentPortfolio = portfolio {
      let filtered = Self.filterPortfolio(currentPortfolio, tombstones: activeActedQuestionIDs)
      if filtered != currentPortfolio {
        portfolio = filtered
        portfolioRevision &+= 1
      }
    }
    stateRevision &+= 1
    return OptimisticQuestionRollback(
      question: existingQuestion,
      index: existingIndex,
      cardBrief: existingBrief,
      portfolio: previousPortfolio
    )
  }

  private func rollbackOptimisticallyActed(questionId: String, snapshot: OptimisticQuestionRollback) {
    recentlyActedQuestionIds.removeValue(forKey: questionId)
    if let cardId = snapshot.cardBrief?.id {
      recentlyActedQuestionIds.removeValue(forKey: cardId)
    }
    if let q = snapshot.question, !questions.contains(where: { $0.id == q.id }) {
      if let idx = snapshot.index, idx <= questions.count {
        questions.insert(q, at: idx)
      } else {
        questions.append(q)
      }
      openQuestionIDs.insert(q.id)
    }
    if let brief = snapshot.cardBrief, cardBriefs[questionId] == nil {
      cardBriefs[questionId] = brief
    }
    if let prevPortfolio = snapshot.portfolio {
      let filtered = Self.filterPortfolio(prevPortfolio, tombstones: activeActedQuestionIDs)
      portfolio = filtered
      portfolioRevision &+= 1
    }
    stateRevision &+= 1
  }

  func refresh(silent: Bool = false) async {
    generation &+= 1
    let mine = generation
    let showSpinner = !silent || lastFetchedAt == nil
    if showSpinner {
      loadingDepth += 1
      if !isLoading { isLoading = true }
    }
    defer {
      if showSpinner {
        loadingDepth = max(0, loadingDepth - 1)
        let nextLoading = loadingDepth > 0
        if isLoading != nextLoading { isLoading = nextLoading }
      }
    }
    let req = request(path: "/fleet/api/state", method: "GET", timeout: 15)
    do {
      let (data, response) = try await fetchState(req)
      guard mine == generation else { return }
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      switch code {
      case 200..<300:
        let state = await Task.detached(priority: .userInitiated) {
          try? JSONDecoder().decode(FleetState.self, from: data)
        }.value
        guard mine == generation else { return }
        guard let state else {
          refreshFailed()
          return
        }
        apply(state)
        setRefreshError(nil)
        if let last = lastHierarchyFetchedAt, Date().timeIntervalSince(last) >= 60 {
          lastHierarchyFetchedAt = Date()
          Task { await self.loadHierarchy() }
        }
        if let last = lastPortfolioFetchedAt, Date().timeIntervalSince(last) >= 60 {
          lastPortfolioFetchedAt = Date()
          Task { await self.fetchPortfolio() }
        }
        if let last = lastOwnerRequestsFetchedAt, Date().timeIntervalSince(last) >= 45 {
          lastOwnerRequestsFetchedAt = Date()
          Task { await self.fetchOwnerRequests() }
        }
      case 503 where !details.isEmpty:
        setRefreshError("Hub is unavailable. Showing cached conversations.")
      case 404, 503:
        // No supervisor on this daemon (or a daemon too old to have one).
        clearState()
        setRefreshError(nil)
      case 401:
        setRefreshError("Daemon sign-in failed.")
      default:
        refreshFailed()
      }
    } catch {
      guard mine == generation else { return }
      refreshFailed()
    }
  }

  func answer(_ question: FleetQuestion, option: String) async {
    // An ask with several questions is answered question by question: a
    // reply to the whole group is never sent (the hub refuses it too).
    if cardBriefs[question.id]?.hasQuestionItems == true, FleetQuestionItemsLogic.isGroupAnswer(option) {
      notes[question.id] = FleetNote(text: "Answer each question on its own; a blanket answer is not sent.", isError: true)
      return
    }
    await decide(question, body: ["answer": option], option: option, dismissed: false)
  }

  /// Convenience alias for inline decision cards (e.g. Project Inspector).
  func answerQuestion(_ question: FleetQuestion, option: String) async {
    await answer(question, option: option)
  }

  /// Unified custom-answer submission: sends `{ "customAnswer": text, "reply": text }`
  /// via `POST /fleet/api/questions/:id` (with `actOnCard(op: "reply")` fallback on older hubs),
  /// removing the card optimistically so custom answers disappear instantly and never hit
  /// `"Pick one of the question's options."`.
  func submitCustomAnswer(_ question: FleetQuestion, text: String) async {
    let trimmed = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(2000))
    guard !trimmed.isEmpty else { return }
    if question.isClarificationQuestion {
      _ = await answerClarification(question, clarification: trimmed)
      return
    }
    let id = question.id
    guard !inFlight.contains(id), !stillSending.contains(id) else { return }
    inFlight.insert(id)
    inFlightOption[id] = trimmed
    defer {
      inFlight.remove(id)
      inFlightOption[id] = nil
    }
    notes[id] = nil
    let rollback = markOptimisticallyActed(questionId: id)

    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-_.")
    let encodedId = id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
    var req = request(path: "/fleet/api/questions/\(encodedId)", method: "POST", timeout: 90)
    req.httpBody = try? JSONSerialization.data(withJSONObject: Self.customAnswerPayload(text: trimmed))
    do {
      let (data, response) = try await self.send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      switch code {
      case 200..<300:
        let decoded = await Task.detached(priority: .userInitiated) {
          try? JSONDecoder().decode(FleetQuestionResponse.self, from: data)
        }.value
        let result = Self.outcome(decoded, dismissed: false)
        if result.isError && decoded?.question?.status == "open" {
          rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        }
        if let state = decoded?.state { apply(state) } else { await refresh() }
        report(question, result.text, isError: result.isError)
      case 404, 409:
        await refresh()
        report(question, Self.serverError(data) ?? "Question already closed.", isError: false)
      case 400:
        // Fallback to `POST /fleet/api/cards/:id/act { op: "reply", value }` if this hub
        // rejects free-text payloads on `/fleet/api/questions/:id`.
        let cardId = rollback.cardBrief?.id ?? id
        var actReq = request(path: Self.cardActPath(cardId), method: "POST", timeout: 90)
        actReq.httpBody = try? JSONSerialization.data(withJSONObject: ["op": "reply", "value": trimmed])
        if let (actData, actResp) = try? await self.send(actReq),
           let actCode = (actResp as? HTTPURLResponse)?.statusCode,
           (200..<300).contains(actCode) {
          if let state = (try? JSONDecoder().decode(FleetErrorBody.self, from: actData))?.state {
            apply(state)
          } else {
            await refresh()
          }
          let result = (try? JSONDecoder().decode(FleetCardActResponse.self, from: actData))?.result
          let isFailure = result?.ok == false || result?.partialFailure == true
          if isFailure {
            rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
          }
          report(question, result?.formattedNote ?? "Sent to the agent.", isError: isFailure)
          return
        }
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        await refresh()
        report(question, Self.serverError(data) ?? "The supervisor couldn't take that answer.", isError: true)
      case 503:
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        report(question, Self.serverError(data) ?? "Supervisor isn't available.", isError: true)
      case 401:
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        report(question, "Daemon sign-in failed.", isError: true)
      default:
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        report(question, Self.serverError(data) ?? "Couldn't reach the supervisor. Try again.", isError: true)
      }
    } catch let error as URLError where error.code == .timedOut {
      rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
      markStillSending(id)
      report(question, "No reply yet. It may still be sending.", isError: false)
      await refresh()
    } catch {
      rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
      report(question, "Couldn't reach the supervisor. Try again.", isError: true)
    }
  }

  /// Executes a card action (`merge`, `merge_and_deploy`, `dismiss`, `answer`, or custom hub op).
  func actOnCard(_ question: FleetQuestion, op: String, value: String? = nil, confirmedArchive: Bool = false) async {
    let normalized = op.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if normalized == "merge" || normalized == "merge_and_deploy" {
      await mergeCard(question, op: normalized, optionKey: value ?? normalized)
      return
    }
    if normalized == "dismiss" {
      await dismiss(question)
      return
    }
    if normalized == "answer" || normalized.isEmpty {
      await answer(question, option: value ?? "Approve")
      return
    }
    let id = question.id
    guard !inFlight.contains(id), !stillSending.contains(id) else { return }
    inFlight.insert(id)
    inFlightOption[id] = value ?? normalized
    defer {
      inFlight.remove(id)
      inFlightOption[id] = nil
    }
    notes[id] = nil
    let cardId = cardBriefs[id]?.id ?? id
    let rollback = markOptimisticallyActed(questionId: id)
    var req = request(path: Self.cardActPath(cardId), method: "POST", timeout: 150)
    var payload: [String: Any] = ["op": normalized]
    if normalized == "archive_session" && confirmedArchive { payload["confirmed"] = true }
    if let value, !value.isEmpty { payload["value"] = value }
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      if (200..<300).contains(code) {
        let result = (try? JSONDecoder().decode(FleetCardActResponse.self, from: data))?.result
        let isFailure = result?.ok == false || result?.partialFailure == true
        if isFailure {
          rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        }
        if let state = (try? JSONDecoder().decode(FleetErrorBody.self, from: data))?.state { apply(state) } else { await refresh() }
        report(question, result?.formattedNote ?? "Done.", isError: isFailure)
      } else if code == 404 || code == 409 {
        if let state = (try? JSONDecoder().decode(FleetErrorBody.self, from: data))?.state { apply(state) } else { await refresh() }
        report(question, Self.serverError(data) ?? "Already handled.", isError: false)
      } else {
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        if let state = (try? JSONDecoder().decode(FleetErrorBody.self, from: data))?.state { apply(state) } else { await refresh() }
        report(question, Self.serverError(data) ?? "Action failed (HTTP \(code)).", isError: true)
      }
    } catch {
      rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
      report(question, "Couldn't reach the supervisor. Try again.", isError: true)
    }
  }

  func dismiss(_ question: FleetQuestion) async {
    await decide(question, body: ["dismiss": true], option: "dismiss", dismissed: true)
  }

  /// Read-only render check. No progress notes, consent or state writes.
  func inspectMerge(_ question: FleetQuestion) async -> FleetAdminMergeOutcome? {
    guard let card = cardBriefs[question.id], card.mergeCandidate,
          let encoded = card.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else { return nil }
    var req = request(path: "/fleet/api/cards/\(encoded)/admin-merge", method: "POST", timeout: 90)
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["preview": true, "inspect": true])
    guard let (data, response) = try? await send(req),
          (response as? HTTPURLResponse)?.statusCode == 200,
          let result = try? JSONDecoder().decode(FleetAdminMergeResponse.self, from: data).result,
          result.matchesInspection(pr: card.prRef, head: card.headSha) else { return nil }
    return result
  }

  /// Step 1 of owner-only Admin Merge: runs live GitHub preflight on the hub
  /// to verify CI green, clean mergeability, and that ONLY required review is waived.
  /// Every outcome lands in the card's note: a refusal (throttled until when,
  /// review policy, head moved), a closed card and what replaced it, a merge
  /// of the same PR already running, or a preview with no confirmation.
  func previewAdminMerge(_ question: FleetQuestion) async -> FleetAdminMergeOutcome? {
    let id = question.id
    if let pending = pendingMergeNote(id) {
      report(question, pending.text, isError: pending.isError)
      return nil
    }
    guard !inFlight.contains(id), !stillSending.contains(id) else { return nil }
    inFlight.insert(id)
    defer { inFlight.remove(id) }
    notes[id] = FleetNote(text: "Checking the PR live on GitHub before Admin Merge…", isError: false)

    let cardId = cardBriefs[id]?.id ?? id
    let encoded = cardId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? cardId
    var req = request(path: "/fleet/api/cards/\(encoded)/admin-merge", method: "POST", timeout: 90)
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["preview": true])
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      let decoded = try? JSONDecoder().decode(FleetAdminMergeResponse.self, from: data)
      if let state = decoded?.state { apply(state) } else { await refresh() }
      if (200..<300).contains(code), let outcome = decoded?.result {
        if !outcome.ok {
          if outcome.ordinary != nil {
            notes[id] = nil
            return outcome
          }
          // A merge of this PR already running is news, not a failure.
          report(question, outcome.detail ?? "Admin Merge preflight refused. Nothing was merged.", isError: outcome.status != "in_progress")
          return outcome
        }
        guard outcome.consent != nil else {
          report(question, "Admin Merge preview came back without a confirmation, so nothing can be merged. Preview again.", isError: true)
          return nil
        }
        notes[id] = nil
        return outcome
      }
      report(question, decoded?.error ?? Self.serverError(data) ?? "Admin Merge preview failed (HTTP \(code)). Nothing was merged.", isError: true)
      return nil
    } catch let error as URLError where error.code == .timedOut {
      report(question, "Admin Merge preview is still checking GitHub. Nothing was merged; its result will show on this card.", isError: false)
      await refresh()
      return nil
    } catch {
      report(question, "Couldn't reach the supervisor for Admin Merge preview. Nothing was merged.", isError: true)
      return nil
    }
  }

  /// Step 2 of owner-only Admin Merge: executes the single-use previewed consent token.
  func confirmAdminMerge(_ question: FleetQuestion, consent: FleetAdminMergeConsent) async {
    let id = question.id
    guard !inFlight.contains(id), !stillSending.contains(id) else {
      report(question, "This card's last action is still running. Its result will show here.", isError: false)
      return
    }
    inFlight.insert(id)
    defer { inFlight.remove(id) }
    notes[id] = FleetNote(text: "Admin Merge running: checking the PR live, then merging…", isError: false)

    let cardId = cardBriefs[id]?.id ?? id
    let encoded = cardId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? cardId
    var req = request(path: "/fleet/api/cards/\(encoded)/admin-merge", method: "POST", timeout: 150)
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["consent": consent.payload])
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      let decoded = try? JSONDecoder().decode(FleetAdminMergeResponse.self, from: data)
      if let state = decoded?.state { apply(state) } else { await refresh() }
      if (200..<300).contains(code), let outcome = decoded?.result {
        report(question, outcome.detail ?? (outcome.ok ? "Merged via Admin Merge." : "Admin Merge halted. Nothing was merged."), isError: !outcome.ok)
      } else {
        report(question, decoded?.error ?? Self.serverError(data) ?? "Admin Merge failed (HTTP \(code)). Check GitHub before retrying.", isError: true)
      }
    } catch let error as URLError where error.code == .timedOut {
      markStillSending(id)
      mergeWaits.insert(id)
      report(question, "Admin Merge is still running on the fleet computer. Its result will show on this card; don't confirm again.", isError: false)
      await refresh()
    } catch {
      report(question, "Couldn't confirm Admin Merge result. Check GitHub before retrying.", isError: true)
      await refresh()
    }
  }

  /// The card's own Merge (op "merge" or "merge_and_deploy"): the hub's
  /// guarded merge, one attempt per PR across every card. Never sent as an
  /// answer, which would merge nothing.
  func mergeCard(_ question: FleetQuestion, op: String = "merge", optionKey: String? = nil, ordinary: FleetOrdinaryMergeTarget? = nil) async {
    let id = question.id
    if let pending = pendingMergeNote(id) {
      report(question, pending.text, isError: pending.isError)
      return
    }
    guard !inFlight.contains(id), !stillSending.contains(id) else { return }
    inFlight.insert(id)
    inFlightOption[id] = optionKey ?? op
    defer {
      inFlight.remove(id)
      inFlightOption[id] = nil
    }
    notes[id] = FleetNote(text: "Merge running: checking the PR live on GitHub first…", isError: false)

    let cardId = cardBriefs[id]?.id ?? id
    var req = request(path: Self.cardActPath(cardId), method: "POST", timeout: 150)
    var body: [String: Any] = ["op": op]
    if let ordinary { body["expected"] = ordinary.expected }
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      if let state = (try? JSONDecoder().decode(FleetErrorBody.self, from: data))?.state { apply(state) } else { await refresh() }
      let note = Self.mergeActNote(statusCode: code, data: data)
      report(question, note.text, isError: note.isError)
    } catch let error as URLError where error.code == .timedOut {
      markStillSending(id)
      mergeWaits.insert(id)
      report(question, "Merge is still running on the fleet computer. Its result will show on this card; don't merge again.", isError: false)
      await refresh()
    } catch {
      report(question, "Couldn't reach the supervisor. Nothing was merged.", isError: true)
    }
  }

  /// A Merge or Admin Merge that timed out here and has since finished on
  /// the hub (halted keeps its question open): stop waiting, re-enable the
  /// card, and show the hub's outcome instead of "still running".
  private func reconcileMergeWaits(_ state: FleetState) {
    for id in mergeWaits {
      // Its own card, or (duplicate cards collapse into one) the card for
      // the same PR, which carries that PR's attempt.
      let pr = state.questions.first(where: { $0.id == id })?.prRef?.lowercased()
      let attempt = cardBriefs[id]?.mergeAttempt
        ?? pr.flatMap { ref in cardBriefs.values.first(where: { $0.prRef?.lowercased() == ref && $0.mergeAttempt != nil })?.mergeAttempt }
      guard let attempt, !attempt.isPending else { continue }
      stillSending.remove(id)
      sendingDeadline[id] = nil
      mergeWaits.remove(id)
      if let note = Self.mergeAttemptNote(attempt) { notes[id] = note } else { notes[id] = nil }
    }
    mergeWaits.formIntersection(stillSending)
  }

  /// A Merge or Admin Merge of this card's PR already running (from any
  /// card): what to show instead of sending another.
  private func pendingMergeNote(_ id: String) -> FleetNote? {
    guard let attempt = cardBriefs[id]?.mergeAttempt, attempt.isPending else { return nil }
    return Self.mergeAttemptNote(attempt)
  }

  private func decide(_ question: FleetQuestion, body: [String: Any], option: String, dismissed: Bool) async {
    let id = question.id
    guard !inFlight.contains(id), !stillSending.contains(id) else { return }
    inFlight.insert(id)
    inFlightOption[id] = option
    defer {
      inFlight.remove(id)
      inFlightOption[id] = nil
    }
    notes[id] = nil
    let rollback = markOptimisticallyActed(questionId: id)

    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-_.")
    let encodedId = id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
    var req = request(path: "/fleet/api/questions/\(encodedId)", method: "POST", timeout: 150)
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    do {
      let (data, response) = try await self.send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      switch code {
      case 200..<300:
        let decoded = await Task.detached(priority: .userInitiated) {
          try? JSONDecoder().decode(FleetQuestionResponse.self, from: data)
        }.value
        let result = Self.outcome(decoded, dismissed: dismissed)
        if result.isError && decoded?.question?.status == "open" {
          rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        }
        if let state = decoded?.state { apply(state) } else { await refresh() }
        report(question, result.text, isError: result.isError)
      case 404, 409:
        // Already closed or claimed by another surface — keep tombstoned, never rollback.
        await refresh()
        report(question, Self.serverError(data) ?? "Question already closed.", isError: false)
      case 400, 500:
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        await refresh()
        report(question, Self.serverError(data) ?? "The supervisor couldn't take that answer.", isError: true)
      case 503:
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        report(question, Self.serverError(data) ?? "Supervisor isn't available.", isError: true)
      case 401:
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        report(question, "Daemon sign-in failed.", isError: true)
      default:
        rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
        report(question, "Couldn't reach the supervisor. Try again.", isError: true)
      }
    } catch let error as URLError where error.code == .timedOut {
      rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
      markStillSending(id)
      report(question, "No reply yet. It may still be sending.", isError: false)
      await refresh()
    } catch {
      rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
      report(question, "Couldn't reach the supervisor. Try again.", isError: true)
    }
  }

  /// In the question's row while it is open; once it has closed, the
  /// panel-wide line, named, since the row is gone.
  private func report(_ question: FleetQuestion, _ text: String, isError: Bool) {
    if isOpen(question.id) {
      notes[question.id] = FleetNote(text: text, isError: isError)
    } else if isError {
      setActionError("\(Self.named(question)): \(text)")
    } else {
      lastOutcome = "\(Self.named(question)): \(text)"
    }
  }

  private func isOpen(_ id: String) -> Bool { questions.contains { $0.id == id } }

  private func markStillSending(_ id: String) {
    stillSending.insert(id)
    let deadline = Date().addingTimeInterval(Self.stillSendingWait)
    sendingDeadline[id] = deadline
    Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(FleetConsumer.stillSendingWait * 1_000_000_000))
      guard let self, let current = self.sendingDeadline[id], current <= Date() else { return }
      self.sendingDeadline[id] = nil
      self.stillSending.remove(id)
      await self.refresh()
    }
  }

  // MARK: - Detail screen

  /// Opens an In progress thread's detail screen and loads its chat.
  func openThread(_ key: String) {
    openItem = .thread(key)
    if let thread = thread(key) { OverlayState.shared.selectVoiceContext(.thread(thread)) }
    Task { await loadDetail(key) }
  }

  /// Opens a Needs you question's detail screen and loads its thread's chat.
  func openQuestion(_ question: FleetQuestion) {
    openItem = .question(question.id)
    OverlayState.shared.selectVoiceContext(.question(question))
    if let key = question.threadKey { Task { await loadDetail(key) } }
  }

  /// Back to the lists. The voice focus stays only if it was on something
  /// else.
  func closeItem() {
    guard let item = openItem else { return }
    openItem = nil
    let focus = OverlayState.shared.voiceFocus
    switch item {
    case let .question(id):
      if focus.questionId == id { OverlayState.shared.selectVoiceContext(VoiceFocus()) }
    case let .thread(key):
      if focus.threadKey == key, focus.questionId == nil { OverlayState.shared.selectVoiceContext(VoiceFocus()) }
    }
  }

  func question(_ id: String) -> FleetQuestion? { questions.first { $0.id == id } }

  /// Where the open item's typed reply goes.
  func replyTarget(_ item: FleetOpenItem) -> FleetReplyTarget {
    switch item {
    case let .question(id):
      return question(id).map { FleetReplyTarget.of($0) } ?? .none(why: "The question has closed.")
    case let .thread(key):
      return .of(threadKey: key)
    }
  }

  func setDraft(_ text: String, for item: FleetOpenItem) {
    drafts[item.key] = text.isEmpty ? nil : text
  }

  /// Routes workspace thread/question replies through the single `sendReply`
  /// path (preserving Quick Ask / Supervisor Workspace image & text invariants).
  func sendWorkspaceThreadReply(threadKey: String, message: String, images: [[String: Any]] = []) async -> FleetNote {
    await sendWorkspaceReply(for: .thread(threadKey), message: message, images: images)
  }

  /// Reply to a Needs-You card with optional photo attachments via `sendReply`.
  func sendWorkspaceQuestionReply(_ question: FleetQuestion, message: String, images: [[String: Any]] = []) async -> FleetNote {
    if question.isClarificationQuestion {
      return await answerClarification(question, clarification: message)
    }
    return await sendWorkspaceReply(for: .question(question.id), message: message, images: images)
  }

  /// Answers a `suggestion` clarification card via `/fleet/api/questions/:id` with `{ answer: "Answer question", clarification }`.
  func answerClarification(_ question: FleetQuestion, clarification: String) async -> FleetNote {
    let trimmed = String(clarification.trimmingCharacters(in: .whitespacesAndNewlines).prefix(2000))
    guard !trimmed.isEmpty else {
      return FleetNote(text: "Enter an answer first.", isError: true)
    }
    let id = question.id
    guard !inFlight.contains(id) else {
      return FleetNote(text: "Already sending an answer for this question.", isError: false)
    }
    inFlight.insert(id)
    defer { inFlight.remove(id) }
    notes[id] = nil
    let rollback = markOptimisticallyActed(questionId: id)

    var req = request(path: "/fleet/api/questions/\(id)", method: "POST", timeout: 150)
    req.httpBody = try? JSONSerialization.data(withJSONObject: [
      "answer": "Answer question",
      "clarification": trimmed
    ])
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      if (200..<300).contains(code) {
        if let decoded = try? JSONDecoder().decode(FleetQuestionResponse.self, from: data),
           let state = decoded.state {
          apply(state)
        } else {
          await refresh()
        }
        let note = FleetNote(text: "Clarification saved to plan.", isError: false)
        report(question, note.text, isError: false)
        return note
      }
      if code == 404 || code == 409 {
        await refresh()
        let note = FleetNote(text: Self.serverError(data) ?? "Question already closed.", isError: false)
        report(question, note.text, isError: false)
        return note
      }
      rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
      await refresh()
      let msg = Self.serverError(data) ?? "Couldn't save clarification."
      let note = FleetNote(text: msg, isError: true)
      report(question, msg, isError: true)
      return note
    } catch {
      rollbackOptimisticallyActed(questionId: id, snapshot: rollback)
      let msg = "Couldn't reach the supervisor. Try again."
      report(question, msg, isError: true)
      return FleetNote(text: msg, isError: true)
    }
  }

  func loadWorkspaces() async {
    let req = request(path: "/fleet/api/workspaces?limit=40", method: "GET", timeout: 15)
    do {
      let (data, response) = try await fetchDetail(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else { return }
      struct WorkspacesResp: Decodable { let workspaces: [FleetWorkspaceEntry]? }
      if let decoded = try? JSONDecoder().decode(WorkspacesResp.self, from: data),
         let list = decoded.workspaces {
        workspaces = list
      }
    } catch {
      // Non-fatal: manual workspace or auto-resolve still works.
    }
  }

  func loadHierarchy(limit: Int = 60) async {
    let clamped = max(1, min(60, limit))
    let req = request(path: "/fleet/api/hierarchy?limit=\(clamped)", method: "GET", timeout: 20)
    do {
      let (data, response) = try await fetchDetail(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else { return }
      let decoded = await Task.detached(priority: .userInitiated) {
        try? JSONDecoder().decode(FleetHierarchyResponse.self, from: data)
      }.value
      if let decoded {
        lastHierarchyFetchedAt = Date()
        hierarchyRevision &+= 1
        hierarchyProjects = decoded.projects
      }
    } catch {
      // Non-fatal: sidebar degrades cleanly to live watched threads.
    }
  }

  /// Fetches the canonical cross-project portfolio snapshot from `GET /fleet/api/portfolio`.
  /// Degrades cleanly on older Hubs (404/503) so the Projects Status Board falls back
  /// seamlessly to `hierarchyProjects` + live threads & open questions.
  func fetchPortfolio(limit: Int = 60) async {
    let clamped = max(1, min(100, limit))
    isLoadingPortfolio = true
    defer { isLoadingPortfolio = false }
    let req = request(path: "/fleet/api/portfolio?limit=\(clamped)", method: "GET", timeout: 20)
    do {
      let (data, response) = try await fetchDetail(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      switch code {
      case 200..<300:
        let decoded = await Task.detached(priority: .userInitiated) {
          try? JSONDecoder().decode(FleetPortfolioSnapshot.self, from: data)
        }.value
        if let decoded {
          lastPortfolioFetchedAt = Date()
          portfolioRevision &+= 1
          pruneExpiredQuestionTombstones()
          portfolio = Self.filterPortfolio(decoded, tombstones: activeActedQuestionIDs)
          portfolioError = nil
        } else {
          portfolioError = "Couldn't decode portfolio snapshot."
        }
      case 404, 503:
        portfolioError = nil
      case 401:
        portfolioError = "Daemon sign-in failed."
      default:
        portfolioError = "Portfolio unavailable (HTTP \(code))."
      }
    } catch {
      // Non-fatal: Projects Status Board falls back cleanly to hierarchyProjects + live threads.
      portfolioError = nil
    }
  }

  /// Fetches the Owner Requests Ledger from `GET /fleet/api/requests`.
  /// Degrades cleanly on older Hubs (404/503).
  func fetchOwnerRequests(limit: Int = 250, windowDays: Int? = nil) async {
    let clamped = max(1, min(300, limit))
    isLoadingOwnerRequests = true
    defer { isLoadingOwnerRequests = false }
    var path = "/fleet/api/requests?limit=\(clamped)"
    if let windowDays, windowDays > 0 {
      path += "&windowDays=\(max(1, min(90, windowDays)))"
    }
    let req = request(path: path, method: "GET", timeout: 20)
    do {
      let (data, response) = try await fetchDetail(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      switch code {
      case 200..<300:
        let decoded = await Task.detached(priority: .userInitiated) {
          try? JSONDecoder().decode(FleetOwnerRequestsSnapshot.self, from: data)
        }.value
        if let decoded {
          lastOwnerRequestsFetchedAt = Date()
          ownerRequestsRevision &+= 1
          ownerRequests = decoded
          ownerRequestsError = nil
        } else {
          ownerRequestsError = "Couldn't decode requests ledger."
        }
      case 404, 503:
        ownerRequestsError = nil
      case 401:
        ownerRequestsError = "Daemon sign-in failed."
      default:
        ownerRequestsError = "Requests unavailable (HTTP \(code))."
      }
    } catch {
      ownerRequestsError = nil
    }
  }

  /// Updates an owner request status (`done` / `open` / `dismissed`) via `POST /fleet/api/requests/:id/status`.
  @discardableResult
  func updateOwnerRequestStatus(id: String, status: String) async -> Bool {
    let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanStatus = status.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, !cleanStatus.isEmpty else { return false }
    guard !updatingRequestIds.contains(cleanId) else { return false }
    updatingRequestIds.insert(cleanId)
    defer { updatingRequestIds.remove(cleanId) }

    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-_.")
    let encodedId = cleanId.addingPercentEncoding(withAllowedCharacters: allowed) ?? cleanId
    var req = request(path: "/fleet/api/requests/\(encodedId)/status", method: "POST", timeout: 15)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["status": cleanStatus])
    do {
      let (_, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else { return false }
      await fetchOwnerRequests()
      return true
    } catch {
      return false
    }
  }

  /// Updates project metadata (`pinned`, `approvedDone`) via `POST /fleet/api/projects` and refreshes portfolio & hierarchy.
  @discardableResult
  func updateProjectMeta(name: String, pinned: Bool? = nil, approvedDone: Bool? = nil) async -> Bool {
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanName.isEmpty else { return false }
    let key = cleanName.lowercased()
    guard !updatingProjectNames.contains(key) else { return false }
    updatingProjectNames.insert(key)
    defer { updatingProjectNames.remove(key) }

    var payload: [String: Any] = ["name": cleanName]
    if let pinned { payload["pinned"] = pinned }
    if let approvedDone { payload["approvedDone"] = approvedDone }

    var req = request(path: "/fleet/api/projects", method: "POST", timeout: 15)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
    do {
      let (_, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else { return false }
      async let p: Void = fetchPortfolio()
      async let h: Void = loadHierarchy()
      _ = await (p, h)
      return true
    } catch {
      return false
    }
  }

  @discardableResult
  func upsertProject(name: String, theme: String? = nil, alias: String? = nil, pinned: Bool? = nil, approvedDone: Bool? = nil) async -> Bool {
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanName.isEmpty else { return false }
    var payload: [String: Any] = ["name": cleanName]
    if let cleanTheme = theme?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanTheme.isEmpty {
      payload["theme"] = cleanTheme
    }
    if let cleanAlias = alias?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanAlias.isEmpty {
      payload["alias"] = cleanAlias
    }
    if let pinned {
      payload["pinned"] = pinned
    }
    if let approvedDone {
      payload["approvedDone"] = approvedDone
    }
    var req = request(path: "/fleet/api/projects", method: "POST", timeout: 15)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
    do {
      let (_, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else { return false }
      async let p: Void = fetchPortfolio()
      async let h: Void = loadHierarchy()
      async let r: Void = refresh()
      _ = await (p, h, r)
      return true
    } catch {
      return false
    }
  }

  @discardableResult
  func organizeThread(key: String, project: String?, theme: String? = nil) async -> Bool {
    guard let encoded = key.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else { return false }
    var payload: [String: Any] = [:]
    if let p = project?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
      payload["project"] = p
    }
    if let t = theme?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
      payload["theme"] = t
    }
    var req = request(path: "/fleet/api/threads/\(encoded)/organize", method: "POST", timeout: 15)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
    do {
      let (_, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else { return false }
      await loadHierarchy()
      await refresh()
      return true
    } catch {
      return false
    }
  }

  @discardableResult
  func updatePreferences(
    defaultAgentLocation: String? = nil,
    defaultAgentHost: String? = nil,
    cadence: String? = nil,
    autoApprove: Bool? = nil,
    defaultPermittedNudges: String? = nil,
    autoSlices: [String: String]? = nil
  ) async -> Bool {
    var payload: [String: Any] = [:]
    if let loc = defaultAgentLocation?.trimmingCharacters(in: .whitespacesAndNewlines), !loc.isEmpty {
      payload["defaultAgentLocation"] = loc
    }
    if let host = defaultAgentHost?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty {
      payload["defaultAgentHost"] = host
    }
    if let cadence = cadence?.trimmingCharacters(in: .whitespacesAndNewlines), !cadence.isEmpty {
      payload["cadence"] = cadence
    }
    if let autoApprove {
      payload["autoApprove"] = autoApprove
    }
    if let nudges = defaultPermittedNudges?.trimmingCharacters(in: .whitespacesAndNewlines), !nudges.isEmpty {
      payload["defaultPermittedNudges"] = nudges
    }
    if let autoSlices {
      payload["autoSlices"] = autoSlices
    }
    guard !payload.isEmpty else { return false }
    var req = request(path: "/fleet/api/preferences", method: "POST", timeout: 15)
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else {
        return false
      }
      struct PrefResp: Decodable { let state: FleetState? }
      if let state = (try? JSONDecoder().decode(PrefResp.self, from: data))?.state {
        apply(state)
      } else {
        await refresh()
      }
      return true
    } catch {
      return false
    }
  }

  func startWorkspaceSession(
    workspace: String?,
    cwd: String?,
    serverId: String? = nil,
    title: String?,
    model: String?,
    effort: String?,
    prompt: String,
    images: [[String: Any]] = [],
    location: String? = nil
  ) async -> (ok: Bool, threadKey: String?, message: String) {
    let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let effectivePrompt = trimmedPrompt.isEmpty && !images.isEmpty ? "Please inspect the attached image(s)." : trimmedPrompt
    guard !effectivePrompt.isEmpty else {
      return (false, nil, "Enter a starting prompt first.")
    }
    var payload: [String: Any] = ["prompt": effectivePrompt]
    if let ws = workspace?.trimmingCharacters(in: .whitespacesAndNewlines), !ws.isEmpty {
      payload["workspace"] = ws
    }
    if let c = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty {
      payload["cwd"] = c
    }
    if let srv = serverId?.trimmingCharacters(in: .whitespacesAndNewlines), !srv.isEmpty {
      payload["serverId"] = srv
    }
    if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
      payload["title"] = t
    }
    if let m = model?.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty {
      payload["model"] = m
    }
    if let e = effort?.trimmingCharacters(in: .whitespacesAndNewlines), !e.isEmpty {
      payload["effort"] = e
    }
    let cleanLocation = location?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let loc = cleanLocation, !loc.isEmpty {
      payload["location"] = loc
    }
    if !images.isEmpty {
      payload["images"] = images
    }
    let locationName: String? = cleanLocation.flatMap { loc in
      guard !loc.isEmpty else { return nil }
      return loc.lowercased() == "paseo" ? "Paseo" : "OpenAGI"
    }
    var req = request(path: "/fleet/api/sessions/start", method: "POST", timeout: 150)
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else {
        let fallback = locationName.map { "Couldn't start \($0) session." } ?? "Couldn't start agent session."
        return (false, nil, Self.serverError(data) ?? fallback)
      }
      struct SessionObj: Decodable { let threadKey: String? }
      struct StartResp: Decodable { let session: SessionObj?; let state: FleetState? }
      let decoded = try? JSONDecoder().decode(StartResp.self, from: data)
      if let state = decoded?.state {
        apply(state)
      } else {
        await refresh()
      }
      if let tk = decoded?.session?.threadKey {
        await loadDetail(tk)
      }
      let okMessage = locationName.map { "Started \($0) session." } ?? "Started agent session."
      return (true, decoded?.session?.threadKey, okMessage)
    } catch {
      return (false, nil, "Couldn't reach the supervisor. Try again.")
    }
  }

  private func sendWorkspaceReply(for item: FleetOpenItem, message: String, images: [[String: Any]]) async -> FleetNote {
    let targetItem: FleetOpenItem
    if case let .question(id) = item, !images.isEmpty, let tk = question(id)?.threadKey {
      targetItem = .thread(tk)
    } else {
      targetItem = item
    }
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    let effective = trimmed.isEmpty && !images.isEmpty ? "Please inspect the attached image(s)." : trimmed
    guard FleetReplyTarget.message(effective, limit: FleetReplyTarget.limit(for: targetItem)) != nil else {
      return FleetNote(text: "Enter a message or attach a photo first.", isError: true)
    }
    let slot = targetItem.key
    drafts[slot] = effective
    pendingReplyImages[slot] = images.isEmpty ? nil : images
    await sendReply(targetItem)
    if let note = replyNotes[slot] { return note }
    if !replyInFlight.contains(slot), drafts[slot] == nil {
      return FleetNote(text: "Sent to the agent.", isError: false)
    }
    return FleetNote(text: "Couldn't send reply.", isError: true)
  }

  /// The files still waiting after a send that carried `sent`; nil when none.
  static func remainingFiles(_ current: [FleetHandoffFile]?, sent: [FleetHandoffFile]) -> [FleetHandoffFile]? {
    let rest = (current ?? []).filter { !sent.contains($0) }
    return rest.isEmpty ? nil : rest
  }

  /// The images still waiting after a send that carried `sent` (matched by
  /// their id and data); nil when none.
  static func remainingImages(_ current: [[String: Any]]?, sent: [[String: Any]]) -> [[String: Any]]? {
    let key = { (image: [String: Any]) -> String in "\(image["id"] as? String ?? "")|\((image["data"] as? String)?.hashValue ?? 0)" }
    let sentKeys = Set(sent.map(key))
    let rest = (current ?? []).filter { !sentKeys.contains(key($0)) }
    return rest.isEmpty ? nil : rest
  }

  /// A draft moving from a closed question to its thread takes its picked
  /// files and images along, so the preserved draft is sent with them.
  func moveReplyAttachments(from: String, to: String) {
    guard from != to else { return }
    // Nothing picked is dropped here: an over-limit selection is kept and
    // the send asks the owner to remove some first (sendReply).
    if let files = pendingReplyFiles[from], !files.isEmpty {
      let existing = pendingReplyFiles[to] ?? []
      pendingReplyFiles[to] = existing + files.filter { !existing.contains($0) }
    }
    if let images = pendingReplyImages[from], !images.isEmpty {
      pendingReplyImages[to] = (pendingReplyImages[to] ?? []) + images
    }
    pendingReplyFiles[from] = nil
    pendingReplyImages[from] = nil
    // The send's retry identity moves with the draft: a handoff the hub took
    // whose answer was lost, retried unchanged from the thread, gets the same
    // key, so the hub returns its receipt instead of delivering it twice. A
    // box with its own pending send keeps its own (the joined draft is a
    // different message, so a different key anyway).
    if replyNonces[to] == nil, let nonce = replyNonces[from] { replyNonces[to] = nonce }
    replyNonces[from] = nil
  }

  func clearReplyNote(_ item: FleetOpenItem) {
    replyNotes[item.key] = nil
  }

  /// A line under an item's reply box (a file that could not be attached).
  func noteReply(_ text: String, isError: Bool, for item: FleetOpenItem) {
    replyNotes[item.key] = FleetNote(text: text, isError: isError)
  }

  /// Sends the item's draft. The draft stays until the hub takes it (sent
  /// or queued): a refusal, an older hub's 400, or no answer keeps it.
  func sendReply(_ item: FleetOpenItem) async {
    let slot = item.key
    guard !replyInFlight.contains(slot), let submitted = drafts[slot], let message = FleetReplyTarget.message(submitted, limit: FleetReplyTarget.limit(for: item)) else { return }
    let attachedImages = pendingReplyImages[slot] ?? []
    let attachedFiles = pendingReplyFiles[slot] ?? []
    // A selection over the limits (two drafts merged) is never cut: the owner
    // removes what should not go, and nothing is sent until then.
    if attachedFiles.count > FleetHandoffFile.maxFiles || attachedImages.count > WorkspaceImageAttachment.maxAttachments {
      replyNotes[slot] = FleetNote(text: "Too many attachments: \(attachedFiles.count) files and \(attachedImages.count) images; the limit is \(FleetHandoffFile.maxFiles) files and \(WorkspaceImageAttachment.maxAttachments) images. Clear some and send again. Nothing was sent.", isError: true)
      return
    }
    var target = replyTarget(item)
    if case let .question(id) = item, !attachedImages.isEmpty {
      if let tk = question(id)?.threadKey {
        target = .thread(key: tk)
      } else {
        replyNotes[slot] = FleetNote(text: "This question isn't linked to a coding thread for image attachments.", isError: true)
        return
      }
    }
    let path: String
    var body: [String: Any]
    switch target {
    case let .question(id):
      if let q = question(id), q.isClarificationQuestion {
        path = "/fleet/api/questions/\(id)"
        body = ["answer": "Answer question", "clarification": message]
      } else {
        path = "/fleet/api/questions/\(id)"
        body = ["reply": message]
      }
    case let .thread(key):
      path = "/fleet/api/send"
      body = ["threadKey": key, "message": message]
      if case let .question(questionId) = item {
        body["questionId"] = questionId
      }
      if !attachedImages.isEmpty { body["images"] = attachedImages }
      if !attachedFiles.isEmpty { body["files"] = attachedFiles.map(\.reference) }
      let nonce = replyNonces[slot] ?? UUID().uuidString
      replyNonces[slot] = nonce
      body["idempotencyKey"] = FleetHandoffFile.idempotencyKey(nonce: nonce, threadKey: key, message: message, files: attachedFiles, images: attachedImages)
    case let .none(why):
      replyNotes[slot] = FleetNote(text: why, isError: true)
      return
    }
    // The question's own thread, before the send: a late result or an
    // unsent draft goes there and nowhere else.
    var fallbackKey: String? = nil
    if case let .question(id) = item { fallbackKey = question(id)?.threadKey }
    replyInFlight.insert(slot)
    defer { replyInFlight.remove(slot) }
    replyNotes[slot] = nil
    // Files first, each whole on the fleet computer; any failure sends
    // nothing and keeps the draft and the files to try again.
    for file in attachedFiles {
      if let problem = await uploadHandoffFile(file) {
        replyNotes[slot] = FleetNote(text: "Couldn't hand off \(file.name): \(problem). Nothing was sent.", isError: true)
        // If the question closed while the file uploaded, the draft, its
        // files and this note go to the thread instead of being dropped.
        moveClosedQuestionLeftovers(item, slot: slot, fallbackKey: fallbackKey)
        return
      }
    }
    var req = request(path: path, method: "POST", timeout: 45)
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    do {
      let (data, response) = try await sendReplyTransport(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      let note = Self.replyNote(code: code, data: data, target: target)
      if note.taken {
        drafts[slot] = Self.unsentRest(drafts[slot], submitted: submitted)
        // Only what this send carried: attachments that moved into this
        // slot while it was in flight (a closing question's) stay for the
        // next send.
        pendingReplyImages[slot] = Self.remainingImages(pendingReplyImages[slot], sent: attachedImages)
        pendingReplyFiles[slot] = Self.remainingFiles(pendingReplyFiles[slot], sent: attachedFiles)
        replyNonces[slot] = nil
      }
      replyNotes[slot] = note.note
      if (200..<300).contains(code) {
        if let state = (try? JSONDecoder().decode(FleetQuestionResponse.self, from: data))?.state {
          apply(state)
        } else {
          await refresh()
        }
        // The thread left the scan with the screen on it: the panel-wide
        // line says what happened, since the screen is gone.
        if case .thread = target, openItem == nil {
          if note.note.isError { setActionError(note.note.text) } else { lastOutcome = note.note.text }
        }
      }
    } catch let error as URLError where error.code == .timedOut {
      replyNotes[slot] = FleetNote(text: "Timed out while sending — tap Retry or Cancel.", isError: true)
      await refresh()
    } catch {
      replyNotes[slot] = FleetNote(text: "Couldn't reach the supervisor. Try again.", isError: true)
    }
    // A send receipt releases the composer. A slow read cannot hold up the
    // next queued message. Card replies still reconcile against their thread.
    if case let .thread(key) = target {
      Task { [weak self] in await self?.loadDetail(key, silent: true) }
    }
    if case .question = target, let key = replyThreadKey(item) { await loadDetail(key) }
    moveClosedQuestionLeftovers(item, slot: slot, fallbackKey: fallbackKey)
  }

  /// The question closed (this reply, or a refresh during it): its result,
  /// any unsent draft and its picked attachments move to its own thread,
  /// else the result goes to the panel-wide line. Also run when a file
  /// upload fails, so nothing the owner picked is stranded on a closed card.
  private func moveClosedQuestionLeftovers(_ item: FleetOpenItem, slot: String, fallbackKey: String?) {
    guard case let .question(id) = item, question(id) == nil else { return }
    let leftNote = replyNotes[slot]
    let leftDraft = drafts[slot]
    replyNotes[slot] = nil
    drafts[slot] = nil
    if let key = fallbackKey, thread(key) != nil {
      let to = FleetOpenItem.thread(key).key
      if let leftNote { replyNotes[to] = leftNote }
      if let leftDraft { drafts[to] = Self.joinDrafts(drafts[to], leftDraft) }
      moveReplyAttachments(from: slot, to: to)
    } else if let leftNote {
      if leftNote.isError { setActionError(leftNote.text) } else { lastOutcome = leftNote.text }
    }
  }

  private func replyThreadKey(_ item: FleetOpenItem) -> String? {
    switch openItem ?? item {
    case let .thread(key): return key
    case let .question(id): return question(id)?.threadKey
    }
  }

  /// After a send is taken: what is left in the box that was not sent (a
  /// closed question's draft joined on meanwhile), or nil.
  static func unsentRest(_ current: String?, submitted: String) -> String? {
    guard let current, current != submitted else { return nil }
    let rest = current.hasPrefix(submitted) ? String(current.dropFirst(submitted.count)) : current
    let trimmed = rest.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  /// Two unsent drafts in one box: neither is lost.
  static func joinDrafts(_ existing: String?, _ moved: String) -> String {
    guard let existing, !existing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, existing != moved else { return moved }
    return existing + "\n\n" + moved
  }

  /// What a reply's answer means: the note under the box, and whether the
  /// hub took the words (so the draft can go). Pure, unit-tested.
  static func replyNote(code: Int, data: Data, target: FleetReplyTarget) -> (note: FleetNote, taken: Bool) {
    switch code {
    case 200..<300:
      let decoded = try? JSONDecoder().decode(FleetQuestionResponse.self, from: data)
      let note = FleetThreadOutcome.reply(decoded?.delivery)
      return (note, !note.isError)
    case 400:
      // An older hub refuses { reply } with "Pick one of the question's options."
      return (FleetNote(text: serverError(data) ?? "The supervisor couldn't take that reply.", isError: true), false)
    case 404:
      if case .question = target {
        return (FleetNote(text: serverError(data) ?? "The question has closed.", isError: true), false)
      }
      return (FleetNote(text: serverError(data) ?? "This hub can't send replies yet.", isError: true), false)
    case 409:
      return (FleetNote(text: serverError(data) ?? "The question already closed.", isError: true), false)
    case 401:
      return (FleetNote(text: "Daemon sign-in failed.", isError: true), false)
    case 503:
      return (FleetNote(text: serverError(data) ?? "Supervisor isn't available.", isError: true), false)
    default:
      return (FleetNote(text: serverError(data) ?? "Couldn't reach the supervisor. Try again.", isError: true), false)
    }
  }

  /// The thread whose chat the detail screen shows.
  var openThreadKey: String? {
    switch openItem {
    case let .thread(key): return key
    case let .question(id): return question(id)?.threadKey
    case nil: return nil
    }
  }

  /// The open questions about one thread, grouped ones included.
  func questions(about key: String) -> [FleetQuestion] {
    questions.filter { $0.threadKey == key || $0.threadKeys.contains(key) || $0.chats.contains { $0.threadKey == key } }
  }

  func thread(_ key: String) -> FleetThread? { threads.first { $0.key == key } }

  /// A thread opened from search: its detail survives refreshes that don't
  /// list it (see `keptThreadKeys`). The newest few are kept.
  func keepThread(_ key: String) {
    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    var next = keptThreadKeys.filter { $0 != trimmed }
    next.append(trimmed)
    if next.count > Self.keptThreadLimit { next.removeFirst(next.count - Self.keptThreadLimit) }
    keptThreadKeys = next
  }

  /// GET /fleet/api/search: the hub's conversation search over the scan,
  /// cached chats beyond it and the archives (sleeping and closed chats).
  /// Read-only; nothing is sent anywhere.
  func search(query: String, limit: Int = 25) async -> FleetSearchOutcome {
    guard let words = FleetSearchQuery.serverQuery(query) else { return .hits([], partial: false) }
    let req = request(path: FleetSearchQuery.searchPath(query: words, limit: limit), method: "GET", timeout: 30)
    do {
      let (data, response) = try await fetchDetail(req)
      switch (response as? HTTPURLResponse)?.statusCode ?? 0 {
      case 200..<300:
        let decoded = await Task.detached(priority: .userInitiated) {
          try? JSONDecoder().decode(FleetSearchResponse.self, from: data)
        }.value
        guard let decoded else {
          return .unavailable("Chat search sent something this version can't read.")
        }
        return .hits(decoded.results, partial: decoded.partial)
      case 401:
        return .unavailable("Daemon sign-in failed.")
      case 404, 503:
        return .unavailable(Self.serverError(data) ?? "Chat search isn't available on this computer.")
      default:
        return .unavailable(Self.serverError(data) ?? "Chat search failed.")
      }
    } catch is CancellationError {
      return .hits([], partial: false)
    } catch let error as URLError where error.code == .cancelled {
      return .hits([], partial: false)
    } catch {
      return .unavailable("Couldn't reach the supervisor for chat search.")
    }
  }

  /// Deep Search for Command-K: queries BOTH `/fleet/api/search` AND
  /// `/coding/api/search` in parallel, merging canonical imported transcript hits
  /// across Paseo/Codex/Claude/Conductor/Antigravity/OpenCode with live fleet sessions.
  func deepSearch(
    query: String,
    limit: Int = 25,
    codingClient: CodingWorkspaceClient? = nil
  ) async -> FleetSearchOutcome {
    guard let words = FleetSearchQuery.serverQuery(query) else { return .hits([], partial: false) }
    let resolvedCoding = codingClient ?? CodingWorkspaceClient.shared
    async let fleetOutcome = search(query: words, limit: limit)
    async let codingHits = resolvedCoding.searchRaw(query: words, includeArchived: true, limit: limit)
    let (fleetResult, canonicalHits) = await (fleetOutcome, codingHits)

    let chatsById = Dictionary(resolvedCoding.chats.map { ($0.chatId, $0) }, uniquingKeysWith: { first, _ in first })
      .merging(resolvedCoding.fetchedChatsById, uniquingKeysWith: { first, _ in first })
    let projectsById = Dictionary(resolvedCoding.projects.map { ($0.projectId, $0) }, uniquingKeysWith: { first, _ in first })

    switch fleetResult {
    case let .hits(fleetHits, partial):
      let merged = FleetSearchRanking.mergeCodingHits(
        canonicalHits,
        into: fleetHits,
        chatsById: chatsById,
        projectsById: projectsById
      )
      return .hits(merged, partial: partial)
    case let .unavailable(reason):
      if !canonicalHits.isEmpty {
        let merged = FleetSearchRanking.mergeCodingHits(
          canonicalHits,
          into: [],
          chatsById: chatsById,
          projectsById: projectsById
        )
        return .hits(merged, partial: true)
      }
      return .unavailable(reason)
    }
  }

  /// A failed read keeps what the row already shows from the scan while
  /// recording a retryable error in `detailErrors[key]`.
  /// When `silent` is true and the thread already has loaded messages, background
  /// polls avoid toggling `@Published detailLoading` so SwiftUI does not churn.
  func loadDetail(_ key: String, silent: Bool = false) async {
    guard !activeDetailReads.contains(key) else {
      pendingDetails.insert(key)
      return
    }
    let hasLoadedMessages = !(details[key]?.conversation?.messages.isEmpty ?? true)
    let showLoadingIndicator = !hasLoadedMessages
    if detailErrors[key] != nil {
      detailErrors[key] = nil
    }
    activeDetailReads.insert(key)
    if showLoadingIndicator {
      detailLoading.insert(key)
    }
    defer {
      activeDetailReads.remove(key)
      if showLoadingIndicator {
        detailLoading.remove(key)
      }
    }
    repeat {
      pendingDetails.remove(key)
      await readDetail(key, silent: silent || hasLoadedMessages)
    } while pendingDetails.contains(key)
  }

  func clearDetailError(_ key: String) {
    detailErrors[key] = nil
  }

  func retryLoadDetail(_ key: String) async {
    detailErrors[key] = nil
    await loadDetail(key)
  }

  private func readDetail(_ key: String, silent: Bool = false) async {
    let cacheScope = recentDefaults == nil ? nil : recentCacheKey()
    let native = key.hasPrefix("coding:")
    let req = request(path: Self.threadPath(key, limit: 8, before: nil), method: "GET", timeout: native ? 20 : Self.detailTimeoutSeconds)
    for attempt in 0...1 {
      let canRetry = !native && attempt == 0
      let hasExistingMessages = !(details[key]?.conversation?.messages.isEmpty ?? true)
      do {
        let (data, response) = try await fetchDetail(req)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        switch code {
        case 200..<300:
          let detail = await Task.detached(priority: .userInitiated) {
            FleetThreadDetail.decodeResponse(data)
          }.value
          if let detail, detail.key == key {
            guard cacheScope == nil || cacheScope == recentCacheKey() else { return }
            guard !Task.isCancelled else { return }
            if detailErrors[key] != nil {
              detailErrors[key] = nil
            }
            if !(detail.conversation?.messages.isEmpty ?? true) {
              saveRecentDetail(data, key: key, scope: cacheScope)
            } else if silent && hasExistingMessages { return }
            storeDetail(detail, for: key)
          } else if !silent || !hasExistingMessages {
            detailErrors[key] = "Couldn't read transcript response from the hub."
          }
          return
        case 401:
          if !silent || !hasExistingMessages {
            detailErrors[key] = "Daemon sign-in failed while loading transcript."
          }
          return
        case 404:
          if silent && hasExistingMessages {
            return
          }
          // Not in the last scan any more.
          details[key] = nil
          detailAccessOrder.removeAll { $0 == key }
          detailErrors[key] = nil
          loadingOlderDetail.remove(key)
          return
        case 502, 503, 504:
          if canRetry {
            try? await Task.sleep(nanoseconds: Self.detailRetryBackoffNanoseconds)
            if Task.isCancelled { return }
            continue
          }
          if !silent || !hasExistingMessages {
            detailErrors[key] = Self.serverError(data) ?? (code == 504
              ? "Timed out fetching remote conversation from the hub."
              : "Hub or agent host is currently unreachable.")
          }
          return
        default:
          if !silent || !hasExistingMessages {
            detailErrors[key] = Self.serverError(data) ?? "Couldn't load full conversation (HTTP \(code))."
          }
          return
        }
      } catch is CancellationError {
        return
      } catch let error as URLError where error.code == .cancelled {
        return
      } catch let error as URLError where error.code == .timedOut {
        if canRetry {
          try? await Task.sleep(nanoseconds: Self.detailRetryBackoffNanoseconds)
          if Task.isCancelled { return }
          continue
        }
        if !silent || !hasExistingMessages {
          detailErrors[key] = "Timed out loading full conversation from the hub."
        }
        return
      } catch {
        if !silent || !hasExistingMessages {
          detailErrors[key] = "Couldn't reach the hub to load this conversation."
        }
        return
      }
    }
  }

  /// Fetches an earlier page of messages (`?limit=40&before=<oldestId>`) and
  /// prepends them (deduplicated by `id`) onto the cached `FleetThreadDetail`.
  func loadOlderMessages(_ key: String) async {
    guard !loadingOlderDetail.contains(key),
          let existing = details[key],
          let existingConv = existing.conversation,
          !existingConv.messages.isEmpty else { return }
    let beforeId = existingConv.oldestMessageId ?? existingConv.messages.first?.id
    guard let beforeId, !beforeId.isEmpty else { return }

    loadingOlderDetail.insert(key)
    defer { loadingOlderDetail.remove(key) }

    let req = request(
      path: Self.threadPath(key, limit: 40, before: beforeId),
      method: "GET",
      timeout: Self.detailTimeoutSeconds
    )
    do {
      let (data, response) = try await fetchDetail(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard (200..<300).contains(code) else { return }
      let page = await Task.detached(priority: .userInitiated) {
        FleetThreadDetail.decodeResponse(data)
      }.value
      guard let olderConv = page?.conversation else { return }
      guard var current = details[key], let currentConv = current.conversation else { return }
      current.conversation = currentConv.prepending(olderConv)
      storeDetail(current, for: key, preserveLoadedPrefix: false)
    } catch {
      // Non-fatal: keep currently loaded messages intact.
    }
  }

  /// Marks a cached thread detail as recently viewed so LRU eviction keeps hot threads.
  func touchDetail(_ key: String) {
    guard details[key] != nil else { return }
    detailAccessOrder.removeAll { $0 == key }
    detailAccessOrder.append(key)
  }

  private func storeDetail(_ detail: FleetThreadDetail, for key: String, preserveLoadedPrefix: Bool = true) {
    var next = detail
    if preserveLoadedPrefix,
       let existingConv = details[key]?.conversation,
       let incomingConv = detail.conversation {
      next.conversation = existingConv.mergingRefresh(incomingConv)
    }
    if details[key] != next {
      details[key] = next
    }
    detailAccessOrder.removeAll { $0 == key }
    detailAccessOrder.append(key)
    evictDetailsIfNeeded()
  }

  private func evictDetailsIfNeeded() {
    guard details.count > maxCachedDetails else { return }
    var protected = pinnedDetailKeys
    protected.formUnion(keptThreadKeys)
    if let openKey = openThreadKey {
      protected.insert(openKey)
    }
    var remainingOrder: [String] = []
    remainingOrder.reserveCapacity(detailAccessOrder.count)
    for key in detailAccessOrder {
      guard details[key] != nil else { continue }
      if details.count > maxCachedDetails && !protected.contains(key) {
        details.removeValue(forKey: key)
        sessionSettings.removeValue(forKey: key)
      } else {
        remainingOrder.append(key)
      }
    }
    detailAccessOrder = remainingOrder
  }

  // MARK: - Per-Session Settings (GET/POST /fleet/api/threads/:key/settings)

  @discardableResult
  func loadSessionSettings(_ key: String) async -> FleetSessionSettings? {
    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !sessionSettingsLoading.contains(trimmed) else {
      return sessionSettings[trimmed]
    }
    sessionSettingsLoading.insert(trimmed)
    defer { sessionSettingsLoading.remove(trimmed) }
    let req = request(path: Self.threadPath(trimmed) + "/settings", method: "GET", timeout: 15)
    do {
      let (data, response) = try await fetchDetail(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      let decoded = FleetSessionSettings.decodeResponse(data)
      if (200..<300).contains(code), let settings = decoded?.settings {
        sessionSettings[trimmed] = settings
        return settings
      }
      if let partial = decoded?.settings {
        sessionSettings[trimmed] = partial
        return partial
      }
      return sessionSettings[trimmed]
    } catch {
      return sessionSettings[trimmed]
    }
  }

  @discardableResult
  func updateSessionSettings(
    _ key: String,
    model: String? = nil,
    reasoningEffort: String? = nil,
    permissions: String? = nil,
    serviceTier: String? = nil
  ) async -> FleetNote {
    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      return FleetNote(text: "Invalid thread key.", isError: true)
    }
    guard !sessionSettingsUpdating.contains(trimmed) else {
      return FleetNote(text: "Updating session settings…", isError: false)
    }
    sessionSettingsUpdating.insert(trimmed)
    defer { sessionSettingsUpdating.remove(trimmed) }
    sessionSettingsNotes[trimmed] = nil

    var body: [String: Any] = ["confirmed": true]
    if let fp = sessionSettings[trimmed]?.targetFingerprint, !fp.isEmpty {
      body["expectedFingerprint"] = fp
    }
    if let model, !model.isEmpty { body["model"] = model }
    if let reasoningEffort, !reasoningEffort.isEmpty { body["reasoningEffort"] = reasoningEffort }
    if let permissions, !permissions.isEmpty { body["permissions"] = permissions }
    if let serviceTier, !serviceTier.isEmpty { body["serviceTier"] = serviceTier }

    var req = request(path: Self.threadPath(trimmed) + "/settings", method: "POST", timeout: 25)
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      let decoded = FleetSessionSettings.decodeResponse(data)
      if let updated = decoded?.settings {
        sessionSettings[trimmed] = updated
      }
      if (200..<300).contains(code) {
        let note = FleetNote(text: decoded?.detail ?? "Session settings updated.", isError: false)
        sessionSettingsNotes[trimmed] = note
        return note
      }
      let msg = decoded?.error ?? decoded?.detail ?? Self.serverError(data) ?? "Couldn't update session settings (HTTP \(code))."
      let note = FleetNote(text: msg, isError: true)
      sessionSettingsNotes[trimmed] = note
      return note
    } catch {
      let note = FleetNote(text: "Couldn't reach the hub to update settings.", isError: true)
      sessionSettingsNotes[trimmed] = note
      return note
    }
  }

  // MARK: - Files linked in a chat (GET /fleet/api/threads/:key/file)

  /// One file a chat linked, read on the computer that runs that chat.
  func fetchThreadFile(_ key: String, path: String) async -> FleetThreadFileResult {
    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !path.isEmpty else { return .failure("invalid", "That link has no file path.") }
    var allowed = CharacterSet.urlQueryAllowed
    allowed.remove(charactersIn: "&+=#?")
    let encoded = path.addingPercentEncoding(withAllowedCharacters: allowed) ?? path
    let req = request(path: Self.threadPath(trimmed) + "/file?path=" + encoded, method: "GET", timeout: 75)
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      return FleetThreadFileResult.decode(data, statusCode: (response as? HTTPURLResponse)?.statusCode ?? 0)
    } catch {
      return .failure("unavailable", "Couldn't reach the hub to get \((path as NSString).lastPathComponent).")
    }
  }

  func clearSessionSettingsNote(_ key: String) {
    sessionSettingsNotes[key] = nil
  }

  /// Push now: the thread's planned nudge goes out at once, as the owner's
  /// own message. The daemon still refuses one that waits on an answer.
  func pushNow(_ key: String) async {
    await threadAction(key, "push", body: [:])
  }

  func mute(_ key: String, hours: Int = 24) async {
    await threadAction(key, "mute", body: ["hours": hours])
  }

  func unmute(_ key: String) async {
    await threadAction(key, "unmute", body: [:])
  }

  private func threadAction(_ key: String, _ action: String, body: [String: Any]) async {
    guard !threadInFlight.contains(key) else { return }
    threadInFlight.insert(key)
    defer { threadInFlight.remove(key) }
    threadNotes[key] = nil
    // A push types into the agent's app, which can take minutes.
    var req = request(path: Self.threadPath(key) + "/" + action, method: "POST", timeout: action == "push" ? 150 : 15)
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      switch (response as? HTTPURLResponse)?.statusCode ?? 0 {
      case 200..<300:
        let decoded = try? JSONDecoder().decode(FleetThreadActionResponse.self, from: data)
        threadNotes[key] = action == "push" ? FleetThreadOutcome.push(decoded?.delivery) : FleetThreadOutcome.muted(decoded?.muted)
        if let state = decoded?.state { apply(state) } else { await refresh() }
        if openItem == .thread(key) { await loadDetail(key) }
      case 503:
        threadNotes[key] = FleetNote(text: Self.serverError(data) ?? "Supervisor isn't available.", isError: true)
      case 401:
        threadNotes[key] = FleetNote(text: "Daemon sign-in failed.", isError: true)
      default:
        // 400 (bad key or hours), 404 (a daemon without these routes).
        threadNotes[key] = FleetNote(text: Self.serverError(data) ?? "The supervisor couldn't do that.", isError: true)
      }
    } catch let error as URLError where error.code == .timedOut {
      threadNotes[key] = FleetNote(text: "No reply yet. It may still be sending.", isError: false)
      await refresh()
    } catch {
      threadNotes[key] = FleetNote(text: "Couldn't reach the supervisor. Try again.", isError: true)
    }
  }

  func clearThreadNote(_ key: String) {
    threadNotes[key] = nil
  }

  /// Lands in that exact chat when it has a link; else brings its app to
  /// the front, where its workspace is named on the row.
  func openChat(_ chat: FleetOpenChat) {
    switch FleetChatOpener.target(chat) {
    case let .link(url):
      if !NSWorkspace.shared.open(url) { setActionError("Couldn't open \(chat.label).") }
    case let .app(bundleIdentifier, name):
      guard let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleIdentifier) else {
        setActionError("\(name) isn't installed on this Mac.")
        return
      }
      NSWorkspace.shared.openApplication(at: appURL, configuration: NSWorkspace.OpenConfiguration())
    case .nowhere:
      break
    }
  }

  /// "conductor:abc" -> "/fleet/api/threads/conductor%3Aabc", with optional pagination query params.
  static func threadPath(_ key: String, limit: Int? = nil, before: String? = nil) -> String {
    let base = "/fleet/api/threads/" + key.replacingOccurrences(of: ":", with: "%3A")
    var queryParts: [String] = []
    if let limit, limit > 0 {
      queryParts.append("limit=\(limit)")
    }
    if let before = before?.trimmingCharacters(in: .whitespacesAndNewlines), !before.isEmpty {
      var allowed = CharacterSet.urlQueryAllowed
      allowed.remove(charactersIn: "&+=#?/")
      let encoded = before.addingPercentEncoding(withAllowedCharacters: allowed) ?? before
      queryParts.append("before=\(encoded)")
    }
    guard !queryParts.isEmpty else { return base }
    return base + "?" + queryParts.joined(separator: "&")
  }

  /// Opens or closes a Watching group that starts collapsed.
  func toggleWatchGroup(_ group: String) {
    if openWatchGroups.contains(group) { openWatchGroups.remove(group) } else { openWatchGroups.insert(group) }
  }

  /// The currently focused question in the compact overlay single-card deck.
  var currentQuestion: FleetQuestion? {
    guard !questions.isEmpty else { return nil }
    let idx = min(max(0, currentQuestionIndex), questions.count - 1)
    return questions[idx]
  }

  func stepQuestion(_ delta: Int) {
    guard !questions.isEmpty else {
      currentQuestionIndex = 0
      return
    }
    currentQuestionIndex = (currentQuestionIndex + delta % questions.count + questions.count) % questions.count
  }

  func toggleWatchingExpanded() {
    watchingExpanded.toggle()
  }

  func clearNote(_ id: String) {
    notes[id] = nil
  }

  /// "Scan now": a full supervisor tick, which rechecks every open question.
  func scan() async {
    guard !scanning else { return }
    scanning = true
    defer { scanning = false }
    clearOutcome()

    var req = request(path: "/fleet/api/scan", method: "POST", timeout: 330)
    req.httpBody = Data("{}".utf8)
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      switch code {
      case 200..<300:
        if let state = try? JSONDecoder().decode(FleetState.self, from: data) {
          apply(state)
        } else {
          await refresh()
        }
      case 500:
        let state = (try? JSONDecoder().decode(FleetErrorBody.self, from: data))?.state
        if let state { apply(state) }
        // The status line already says "Last scan failed: …"; one red row is enough.
        if (state?.lastError ?? "").isEmpty { setActionError("Scan failed.") }
      case 404, 503:
        setActionError("Supervisor isn't available.")
      case 401:
        setActionError("Daemon sign-in failed.")
      default:
        setActionError(Self.serverError(data) ?? "Scan failed.")
      }
    } catch let error as URLError where error.code == .timedOut {
      setActionError("The scan is still running. Check back soon.")
      await refresh()
    } catch {
      setActionError("Couldn't reach the supervisor. Try again.")
    }
  }

  func clearOutcome() {
    lastOutcome = nil
    lastError = nil
    refreshOwnsError = false
  }

  // MARK: - Several questions in one ask

  /// The card when this question is an open ask with two or more questions,
  /// answered one by one. Nil for a single question (the #391 decision
  /// contract), an update, or a completed acknowledgment.
  func questionItemsCard(for question: FleetQuestion) -> FleetCardBrief? {
    guard question.needsYou,
          !question.isHiddenCompiledLifecycle,
          let card = cardBriefs[question.id],
          !card.isHiddenCompiledLifecycle,
          card.asksQuestionItems else { return nil }
    return card
  }

  /// Compiled lifecycle status for `question` from its card brief or question summary.
  func compiledStatus(for question: FleetQuestion) -> String? {
    cardBriefs[question.id]?.compiledDecision?.status ?? question.compiledDecision?.status
  }

  /// True iff `question` is actionable and visible in the owner-facing Inbox
  /// (`status` is neither `"enriching"` nor `"auto_handled"` and `needsYou != false`).
  func isActionableInInbox(_ question: FleetQuestion) -> Bool {
    question.isVisibleInInbox(card: cardBriefs[question.id])
  }

  /// Filters `questions` to those visible in the Inbox (never `"enriching"` or `"auto_handled"`).
  static func visibleQuestions(from questions: [FleetQuestion], cards: [String: FleetCardBrief]) -> [FleetQuestion] {
    questions.filter { q in
      let card = cards[q.id]
      if q.isHiddenCompiledLifecycle || card?.isHiddenCompiledLifecycle == true {
        return false
      }
      let status = card?.compiledDecision?.status ?? q.compiledDecision?.status
      let needsYou = card?.needsYou ?? q.needsYou
      return SupervisorAttentionCounting.isVisibleCompiledCard(status: status, needsYou: needsYou)
    }
  }

  func itemDraft(_ questionId: String, _ itemId: String) -> FleetQuestionItemDraft? {
    itemDrafts[questionId]?[itemId]
  }

  /// The owner picked a choice or typed: the draft for that question. A
  /// blank answer clears it. Nothing is sent.
  func setItemAnswer(_ answer: String?, questionId: String, itemId: String) {
    var drafts = itemDrafts[questionId] ?? [:]
    let text = answer ?? ""
    drafts[itemId] = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : FleetQuestionItemDraft(answer: text, skipped: false)
    storeItemDrafts(drafts, for: questionId)
  }

  /// Skip for now: sent with the next Send so the agent knows it stays open.
  func skipItem(questionId: String, itemId: String) {
    var drafts = itemDrafts[questionId] ?? [:]
    drafts[itemId] = FleetQuestionItemDraft(answer: nil, skipped: true)
    storeItemDrafts(drafts, for: questionId)
  }

  func clearItemDraft(questionId: String, itemId: String) {
    var drafts = itemDrafts[questionId] ?? [:]
    drafts[itemId] = nil
    storeItemDrafts(drafts, for: questionId)
  }

  /// "Review N questions": opens the walkthrough where the owner left off.
  /// Sends nothing.
  func startWalkthrough(_ question: FleetQuestion) {
    guard let card = questionItemsCard(for: question) else { return }
    let saved = itemDraftStore.load(question.id).position
    walkthroughs[question.id] = FleetQuestionItemsLogic.startIndex(items: card.questionItems, drafts: itemDrafts[question.id] ?? [:], saved: saved)
  }

  func closeWalkthrough(_ questionId: String) {
    walkthroughs[questionId] = nil
  }

  /// Back / Next / a jump from the list. The position is saved to resume.
  func moveWalkthrough(_ questionId: String, to index: Int) {
    guard let count = cardBriefs[questionId]?.questionItems.count, count > 0 else { return }
    let clamped = min(max(index, 0), count - 1)
    walkthroughs[questionId] = clamped
    var saved = itemDraftStore.load(questionId)
    saved.drafts = itemDrafts[questionId] ?? [:]
    saved.position = clamped
    itemDraftStore.save(saved, for: questionId)
  }

  func clearItemNote(_ questionId: String) { itemNotes[questionId] = nil }

  /// The request Send would make now.
  func pendingItemsRequest(for question: FleetQuestion, only: Set<String>? = nil) -> FleetAnswerItemsRequest {
    guard let card = cardBriefs[question.id], card.hasQuestionItems else { return FleetAnswerItemsRequest() }
    return FleetQuestionItemsLogic.request(items: card.questionItems, drafts: itemDrafts[question.id] ?? [:], only: only)
  }

  func recentlyAnsweredStepperItems(for questionId: String, now: Date = Date()) -> Set<String> {
    guard let map = recentlyAnsweredStepperItemsByQuestion[questionId] else { return [] }
    let active = map.filter { now.timeIntervalSince($0.value) <= Self.actedTombstoneTTL }
    if active.count != map.count {
      recentlyAnsweredStepperItemsByQuestion[questionId] = active.isEmpty ? nil : active
    }
    return Set(active.keys)
  }

  private func recordAnsweredStepperItems(_ itemIds: [String], questionId: String, now: Date = Date()) {
    guard !itemIds.isEmpty else { return }
    var map = recentlyAnsweredStepperItemsByQuestion[questionId] ?? [:]
    for id in itemIds where !id.isEmpty {
      map[id] = now
    }
    recentlyAnsweredStepperItemsByQuestion[questionId] = map
  }

  func hideStepperCard(questionId: String, cardId: String? = nil) {
    dismissedStepperKeys.insert(questionId)
    if let cardId, !cardId.isEmpty {
      dismissedStepperKeys.insert(cardId)
    }
    if dismissedStepperKeys.count > Self.maxDismissedStepperKeys {
      dismissedStepperKeys = Set(dismissedStepperKeys.suffix(Self.maxDismissedStepperKeys))
    }
    if NSClassFromString("XCTestCase") == nil {
      UserDefaults.standard.set(Array(dismissedStepperKeys), forKey: Self.dismissedStepperDefaultsKey)
    }
  }

  /// Immediately hides and tombstones a stepper card, then sends `dismiss` to the hub.
  func dismissStructuredQuestionCard(_ question: FleetQuestion, card: FleetCardBrief) async {
    hideStepperCard(questionId: question.id, cardId: card.id)
    markOptimisticallyActed(questionId: question.id)
    await dismiss(question)
  }

  /// Open `needsYou` questions with editable structured Q&A items for the docked stepper above the composer.
  var activeStructuredQuestionCards: [(question: FleetQuestion, card: FleetCardBrief)] {
    let acted = activeActedQuestionIDs
    return questions.compactMap { q in
      guard q.needsYou,
            !acted.contains(q.id),
            !dismissedStepperKeys.contains(q.id),
            let card = cardBriefs[q.id],
            !acted.contains(card.id),
            !dismissedStepperKeys.contains(card.id),
            card.hasStructuredQuestionItems else { return nil }
      let open = SupervisorQuestionStepperLogic.openItems(
        from: card.questionItems,
        recentlyAnswered: recentlyAnsweredStepperItems(for: q.id)
      )
      guard !open.isEmpty else { return nil }
      return (question: q, card: card)
    }
  }

  func dismissAnsweredSummary(_ id: String) {
    recentlyAnsweredSummaries.removeAll { $0.id == id }
  }

  func recordAnsweredSummary(question: FleetQuestion, card: FleetCardBrief, answers: [String: String]) {
    let pairs = card.questionItems.compactMap { item -> AnsweredQuestionPair? in
      guard let ans = answers[item.itemId]?.trimmingCharacters(in: .whitespacesAndNewlines), !ans.isEmpty else {
        return nil
      }
      return AnsweredQuestionPair(question: item.question, answer: ans)
    }
    guard !pairs.isEmpty else { return }
    let sourceLabel = question.chatLabel ?? question.project.map { "#\($0)" } ?? question.title
    let summary = AnsweredQuestionSummary(
      id: "\(question.id)-\(Int(Date().timeIntervalSince1970 * 1000))",
      questionId: question.id,
      sourceLabel: sourceLabel,
      answeredAt: Date(),
      pairs: pairs
    )
    recentlyAnsweredSummaries.insert(summary, at: 0)
    if recentlyAnsweredSummaries.count > 5 {
      recentlyAnsweredSummaries = Array(recentlyAnsweredSummaries.prefix(5))
    }
  }

  /// Submits answers from the docked question stepper for both 1-question and multi-question cards.
  func submitStructuredQuestionCard(
    question: FleetQuestion,
    card: FleetCardBrief,
    answers: [String: String],
    skipped: Set<String>
  ) async {
    if card.questionItems.count >= 2 {
      let submittedItemIds = answers.compactMap { key, val -> String? in
        val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : key
      }
      for (itemId, text) in answers {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
          setItemAnswer(trimmed, questionId: question.id, itemId: itemId)
        }
      }
      for itemId in skipped where (answers[itemId]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
        skipItem(questionId: question.id, itemId: itemId)
      }
      await sendItemAnswers(question)
      if itemNotes[question.id]?.isError != true {
        recordAnsweredSummary(question: question, card: card, answers: answers)
        recordAnsweredStepperItems(submittedItemIds, questionId: question.id)
        let currentItems = cardBriefs[question.id]?.questionItems ?? card.questionItems
        let remaining = SupervisorQuestionStepperLogic.openItems(
          from: currentItems,
          recentlyAnswered: recentlyAnsweredStepperItems(for: question.id)
        )
        let onlySkippedRemain = !remaining.isEmpty && remaining.allSatisfy { skipped.contains($0.itemId) }
        if remaining.isEmpty || onlySkippedRemain {
          markOptimisticallyActed(questionId: question.id)
          hideStepperCard(questionId: question.id, cardId: card.id)
        }
      }
    } else if let only = card.questionItems.first,
              let chosen = answers[only.itemId]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !chosen.isEmpty {
      if question.tappableOptions.contains(chosen) {
        await answer(question, option: chosen)
      } else {
        await submitCustomAnswer(question, text: chosen)
      }
      if notes[question.id]?.isError != true {
        recordAnsweredSummary(question: question, card: card, answers: [only.itemId: chosen])
        recordAnsweredStepperItems([only.itemId], questionId: question.id)
        markOptimisticallyActed(questionId: question.id)
        hideStepperCard(questionId: question.id, cardId: card.id)
      }
    } else if let only = card.questionItems.first, skipped.contains(only.itemId) {
      await dismissStructuredQuestionCard(question, card: card)
    }
  }

  /// POST /fleet/api/cards/:id/act { op: "answer_items", items, skip }: the
  /// drafted answers and skips in one request (`only` = Retry of one). The
  /// result shows per question from the hub's own item states.
  func sendItemAnswers(_ question: FleetQuestion, only: Set<String>? = nil) async {
    let qid = question.id
    guard let card = cardBriefs[qid], card.hasQuestionItems, !itemsInFlight.contains(qid) else { return }
    let payload = FleetQuestionItemsLogic.request(items: card.questionItems, drafts: itemDrafts[qid] ?? [:], only: only)
    guard !payload.isEmpty else {
      itemNotes[qid] = FleetNote(text: "Answer or skip at least one question first.", isError: true)
      return
    }
    if let long = FleetQuestionItemsLogic.tooLongAnswer(payload) {
      itemNotes[qid] = FleetNote(text: "An answer is too long (\(long.length) characters; the limit is \(FleetQuestionItemsLogic.answerMax)). Shorten it or send the details in the chat; nothing was sent.", isError: true)
      return
    }
    itemsInFlight.insert(qid)
    defer { itemsInFlight.remove(qid) }
    itemNotes[qid] = nil

    var req = request(path: Self.cardActPath(card.id), method: "POST", timeout: 150)
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload.body)
    do {
      let (data, response) = try await send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      switch code {
      case 200..<300:
        let decoded = try? JSONDecoder().decode(FleetCardActResponse.self, from: data)
        if let state = decoded?.state { apply(state) } else { await refresh() }
        let resultItems = decoded?.result?.items ?? []
        let items = resultItems.isEmpty ? (cardBriefs[qid]?.questionItems ?? []) : resultItems
        if isOpen(qid) {
          storeItemDrafts(FleetQuestionItemsLogic.draftsAfterSend(itemDrafts[qid] ?? [:], sent: payload, items: items), for: qid)
          itemNotes[qid] = FleetQuestionItemsLogic.outcome(decoded?.result)
        } else {
          lastOutcome = "\(Self.named(question)): every question answered."
        }
      case 404:
        await refresh()
        if isOpen(qid) {
          itemNotes[qid] = FleetNote(text: Self.serverError(data) ?? "The supervisor couldn't find this card. Your answers are kept.", isError: true)
        } else {
          setActionError("\(Self.named(question)): question already closed.")
        }
      case 400, 409, 500:
        await refresh()
        itemNotes[qid] = FleetNote(text: (Self.serverError(data) ?? "The supervisor couldn't take those answers.") + " Your answers are kept.", isError: true)
      case 503:
        itemNotes[qid] = FleetNote(text: "Supervisor isn't available. Your answers are kept.", isError: true)
      case 401:
        itemNotes[qid] = FleetNote(text: "Daemon sign-in failed. Your answers are kept.", isError: true)
      default:
        itemNotes[qid] = FleetNote(text: "Couldn't reach the supervisor. Your answers are kept.", isError: true)
      }
    } catch let error as URLError where error.code == .timedOut {
      itemNotes[qid] = FleetNote(text: "No reply yet. The answers may still be sending; check each question's state before sending again.", isError: false)
      await refresh()
    } catch {
      itemNotes[qid] = FleetNote(text: "Couldn't reach the supervisor. Your answers are kept.", isError: true)
    }
  }

  /// "/fleet/api/cards/<id>/act", the id percent-encoded.
  static func cardActPath(_ cardId: String) -> String {
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-_.")
    return "/fleet/api/cards/\(cardId.addingPercentEncoding(withAllowedCharacters: allowed) ?? cardId)/act"
  }

  private func storeItemDrafts(_ drafts: [String: FleetQuestionItemDraft], for questionId: String) {
    let kept = drafts.filter { !$0.value.isEmpty }
    itemDrafts[questionId] = kept.isEmpty ? nil : kept
    var saved = itemDraftStore.load(questionId)
    saved.drafts = kept
    itemDraftStore.save(saved, for: questionId)
  }

  /// After each state: saved drafts load for asks newly on screen, drafts a
  /// delivered question no longer needs drop, and a closed ask forgets its
  /// drafts, walkthrough and note.
  private func reconcileQuestionItems(closed: [String]) {
    for id in closed {
      itemDraftStore.clear(id)
      itemDrafts[id] = nil
      walkthroughs[id] = nil
      itemNotes[id] = nil
    }
    for (qid, card) in cardBriefs where card.hasQuestionItems {
      let current = itemDrafts[qid] ?? itemDraftStore.load(qid).drafts
      let pruned = FleetQuestionItemsLogic.pruned(current, items: card.questionItems)
      if pruned != (itemDrafts[qid] ?? [:]) { storeItemDrafts(pruned, for: qid) }
      if let index = walkthroughs[qid], !card.questionItems.indices.contains(index) {
        walkthroughs[qid] = max(0, card.questionItems.count - 1)
      }
    }
    // A card that no longer lists questions (an older hub, or now one left).
    for qid in walkthroughs.keys where cardBriefs[qid]?.asksQuestionItems != true {
      walkthroughs[qid] = nil
    }
  }

  // MARK: - State

  func apply(_ state: FleetState) {
    generation &+= 1
    let now = Date()
    pruneExpiredQuestionTombstones(now: now)
    let activeTombstones = activeActedQuestionIDs
    let rawCardsByQuestion = Dictionary(state.cards.map { ($0.questionKey, $0) }, uniquingKeysWith: { first, _ in first })
    let hiddenCompiledIDs = Set(
      state.questions.compactMap { q -> String? in
        let card = rawCardsByQuestion[q.id]
        return (q.isHiddenCompiledLifecycle || card?.isHiddenCompiledLifecycle == true) ? q.id : nil
      } + state.cards.compactMap { card -> String? in
        card.isHiddenCompiledLifecycle ? card.questionKey : nil
      }
    )
    let excludedIDs = activeTombstones.union(hiddenCompiledIDs)
    let filteredQuestions = excludedIDs.isEmpty
      ? state.questions
      : state.questions.filter { !excludedIDs.contains($0.id) }
    let filteredCards = excludedIDs.isEmpty
      ? state.cards
      : state.cards.filter { !excludedIDs.contains($0.questionKey) && !excludedIDs.contains($0.id) && !$0.isHiddenCompiledLifecycle }
    let nextCardBriefs = Dictionary(filteredCards.map { ($0.questionKey, $0) }, uniquingKeysWith: { first, _ in first })
    let open = Set(filteredQuestions.map(\.id))
    let dataChanged = (
      filteredQuestions != questions
      || nextCardBriefs != cardBriefs
      || state.threads != threads
      || state.activityEvents != activityEvents
      || state.status != status
    )
    if dataChanged || lastFetchedAt == nil {
      stateRevision &+= 1
      lastFetchedAt = now
    }
    // A timed-out answer whose question has since closed: say so, since its
    // row (and the "may still be sending" note in it) is about to go.
    for id in stillSending where !open.contains(id) {
      if let old = questions.first(where: { $0.id == id }) { lastOutcome = "\(Self.named(old)): closed." }
      sendingDeadline[id] = nil
    }
    stillSending.formIntersection(open)
    let nextNotes = notes.filter { open.contains($0.key) }
    if nextNotes != notes { notes = nextNotes }
    let oldQuestions = questions
    if questions != filteredQuestions { questions = filteredQuestions }
    if currentQuestionIndex >= questions.count {
      let clamped = max(0, questions.count - 1)
      if currentQuestionIndex != clamped { currentQuestionIndex = clamped }
    }
    if openQuestionIDs != open { openQuestionIDs = open }
    if cardBriefs != nextCardBriefs { cardBriefs = nextCardBriefs }
    if let currentPortfolio = portfolio, !excludedIDs.isEmpty {
      let filteredPortfolio = Self.filterPortfolio(currentPortfolio, tombstones: excludedIDs)
      if filteredPortfolio != currentPortfolio {
        portfolio = filteredPortfolio
        portfolioRevision &+= 1
      }
    }
    reconcileMergeWaits(state)
    reconcileQuestionItems(closed: oldQuestions.map(\.id).filter { !open.contains($0) })
    if threads != state.threads { threads = state.threads }
    if migratedRecents != state.migratedRecents { migratedRecents = state.migratedRecents }
    if activityEvents != state.activityEvents { activityEvents = state.activityEvents }
    if nextTickAt != state.nextTickAt { nextTickAt = state.nextTickAt }
    if status != state.status { status = state.status }
    // The detail screen stays while its question or thread does; a closed
    // question falls back to its thread.
    let keys = Set(state.threads.map(\.key))
    if case let .question(id) = openItem {
      let closed = open.contains(id) ? nil : oldQuestions.first { $0.id == id }
      openItem = FleetOpenItem.reconcile(openItem, closedQuestion: closed, openIDs: open, threadKeys: keys)
      if let item = openItem, item != .question(id) {
        // The result follows the screen to the thread (the draft moves
        // below, as every closed question's does).
        let from = FleetOpenItem.question(id).key
        if let note = replyNotes[from] { replyNotes[item.key] = note }
        // The answer just went to that chat: read it again.
        if case let .thread(key) = item { Task { await loadDetail(key) } }
        // The voice focus follows the screen too, unless it was elsewhere.
        if case let .thread(key) = item, OverlayState.shared.voiceFocus.questionId == id, let thread = state.threads.first(where: { $0.key == key }) {
          OverlayState.shared.selectVoiceContext(.thread(thread))
        }
      }
    } else {
      openItem = FleetOpenItem.reconcile(openItem, closedQuestion: nil, openIDs: open, threadKeys: keys)
    }
    // Any closed question's unsent draft (one left by Back included) moves
    // to its own thread, joined after the thread's own draft if it has one.
    for old in oldQuestions where !open.contains(old.id) {
      let from = FleetOpenItem.question(old.id).key
      guard !replyInFlight.contains(from), let key = old.threadKey, keys.contains(key) else { continue }
      if let draft = drafts[from] {
        drafts[FleetOpenItem.thread(key).key] = Self.joinDrafts(drafts[FleetOpenItem.thread(key).key], draft)
      }
      // The files and images picked for that draft go with it.
      moveReplyAttachments(from: from, to: FleetOpenItem.thread(key).key)
    }
    let liveSlots = Set(open.map { FleetOpenItem.question($0).key } + keys.map { FleetOpenItem.thread($0).key })
    // A reply still in flight keeps its draft until its result is known.
    drafts = drafts.filter { liveSlots.contains($0.key) || replyInFlight.contains($0.key) }
    replyNotes = replyNotes.filter { liveSlots.contains($0.key) || replyInFlight.contains($0.key) }
    let kept = Set(keptThreadKeys)
    details = details.filter { keys.contains($0.key) || kept.contains($0.key) || pinnedDetailKeys.contains($0.key) }
    detailAccessOrder.removeAll { details[$0] == nil }
    evictDetailsIfNeeded()
    sessionSettings = sessionSettings.filter { keys.contains($0.key) || kept.contains($0.key) || pinnedDetailKeys.contains($0.key) }
    for (key, note) in threadNotes where !keys.contains(key) {
      lastOutcome = "\(key): \(note.text)"
    }
    threadNotes = threadNotes.filter { keys.contains($0.key) }
    // A new scan: the opened row's agent message may have moved on.
    if state.lastTickAt != lastDetailTick, let key = openThreadKey { Task { await loadDetail(key) } }
    lastDetailTick = state.lastTickAt
    hasSupervisor = state.enabled || !state.questions.isEmpty
    // Answering the last question with auto-scan off must not pull the
    // panel to Tasks mid-action and hide the result. The tab goes once the
    // owner leaves it (supervisorTabLeft).
    available = hasSupervisor || OverlayState.shared.tab == .supervisor
    OverlayState.shared.pruneFleetContext(openIDs: open)
    OverlayState.shared.pruneVoiceContext(openIDs: open, threadKeys: keys)
    if NSClassFromString("XCTestCase") == nil {
      DesktopSmartNotifier.shared.observeFleetUpdate(questions: questions, cardBriefs: cardBriefs)
    }
    if state.running { recheckWhileRunning() }
  }

  /// No supervisor on this daemon at all: no tab, even mid-visit.
  private func clearState() {
    generation &+= 1
    stateRevision &+= 1
    lastFetchedAt = nil
    questions = []
    openQuestionIDs = []
    cardBriefs = [:]
    threads = []
    activityEvents = []
    nextTickAt = nil
    status = nil
    portfolio = nil
    portfolioError = nil
    lastPortfolioFetchedAt = nil
    ownerRequests = nil
    ownerRequestsError = nil
    lastOwnerRequestsFetchedAt = nil
    notes = [:]
    stillSending = []
    sendingDeadline = [:]
    openItem = nil
    drafts = [:]
    pendingReplyImages = [:]
    replyNotes = [:]
    details = [:]
    detailErrors = [:]
    loadingOlderDetail = []
    detailAccessOrder = []
    sessionSettings = [:]
    sessionSettingsNotes = [:]
    keptThreadKeys = []
    threadNotes = [:]
    hasSupervisor = false
    available = false
    currentQuestionIndex = 0
    watchingExpanded = false
    // Saved drafts stay on disk: the supervisor may only be away for now.
    itemDrafts = [:]
    walkthroughs = [:]
    itemNotes = [:]
    OverlayState.shared.selectTab(.tasks)
    OverlayState.shared.pruneFleetContext(openIDs: [])
    OverlayState.shared.pruneVoiceContext(openIDs: [], threadKeys: [])
  }

  /// The owner switched to Tasks: a supervisor with nothing to show loses
  /// its tab now, not while they were reading it.
  func supervisorTabLeft() {
    watchingExpanded = false
    if !hasSupervisor { available = false }
  }

  private func recheckWhileRunning() {
    guard runningRecheck == nil else { return }
    runningRecheck = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 5_000_000_000)
      guard let self else { return }
      self.runningRecheck = nil
      // Only worth a request while someone is looking at the tab.
      guard OverlayState.shared.expanded, OverlayState.shared.tab == .supervisor else { return }
      await self.refresh()
    }
  }

  // MARK: - Live SSE Event Subscription (`compiled_decision_updated`, `brief_updated`)

  static let sseRefreshEventNames: Set<String> = [
    "compiled_decision_updated",
    "brief_updated",
    "fleet",
    "pending-action-resolved"
  ]

  private struct CompiledDecisionSSEPayload: Decodable {
    let questionId: String?
    let compiledDecision: CompiledDecision?
  }

  /// Starts the hub `/events` SSE subscription for instant live refreshes on
  /// `compiled_decision_updated` and `brief_updated` (no-op inside XCTest).
  func startEventStreamIfNeeded() {
    guard NSClassFromString("XCTestCase") == nil else { return }
    let base = AppState.shared.baseURL
    let token = AppState.shared.authToken()
    if sseTask != nil, sseSubscribedBaseURL == base, sseSubscribedToken == token {
      return
    }
    stopEventStream()
    sseSubscribedBaseURL = base
    sseSubscribedToken = token
    sseTask = Task { [weak self] in
      while !Task.isCancelled {
        guard let self else { return }
        do {
          var req = URLRequest(url: AppState.buildURL(base: AppState.shared.baseURL, path: "/events"))
          req.httpMethod = "GET"
          req.timeoutInterval = 3600
          req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
          req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
          if let authToken = AppState.shared.authToken(), !authToken.isEmpty {
            req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
          }
          let (bytes, response) = try await URLSession.shared.bytes(for: req)
          guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            continue
          }
          var parser = ServerSentEventParser()
          for try await line in ServerSentEventParser.lines(of: bytes) {
            if Task.isCancelled { break }
            if let event = parser.consume(line: line) {
              self.handleSSEEvent(event.name, data: event.data)
            }
          }
          if let trailing = parser.finish() {
            self.handleSSEEvent(trailing.name, data: trailing.data)
          }
        } catch is CancellationError {
          return
        } catch {
          // Reconnect after backoff; refresh catches missed events on reconnect.
        }
        try? await Task.sleep(nanoseconds: 5_000_000_000)
        if !Task.isCancelled {
          await self.refresh(silent: true)
        }
      }
    }
  }

  func stopEventStream() {
    sseTask?.cancel()
    sseTask = nil
    sseRefreshTask?.cancel()
    sseRefreshTask = nil
    ssePendingPortfolioRefresh = false
    sseSubscribedBaseURL = nil
    sseSubscribedToken = nil
  }

  /// Processes a hub SSE frame (`compiled_decision_updated`, `brief_updated`, etc.).
  /// Updates local compiled decision state immediately when payload carries it,
  /// hides `enriching`/`auto_handled` cards immediately, and schedules a coalesced
  /// fleet/portfolio/brief refresh.
  func handleSSEEvent(_ event: String, data: String = "") {
    let normalizedEvent = event.trimmingCharacters(in: .whitespacesAndNewlines)
    if normalizedEvent == "compiled_decision_updated", let rawData = data.data(using: .utf8) {
      let envelope = try? JSONDecoder().decode(CompiledDecisionSSEPayload.self, from: rawData)
      let compiled = envelope?.compiledDecision ?? (try? JSONDecoder().decode(CompiledDecision.self, from: rawData))
      let qid = envelope?.questionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        ?? compiled?.questionId.trimmingCharacters(in: .whitespacesAndNewlines)
      if let compiled, let qid, !qid.isEmpty {
        if !compiled.isVisibleInInbox {
          questions.removeAll { $0.id == qid }
          openQuestionIDs.remove(qid)
          cardBriefs.removeValue(forKey: qid)
          if currentQuestionIndex >= questions.count {
            currentQuestionIndex = max(0, questions.count - 1)
          }
          if let currentPortfolio = portfolio {
            let filtered = Self.filterPortfolio(currentPortfolio, tombstones: [qid])
            if filtered != currentPortfolio {
              portfolio = filtered
              portfolioRevision &+= 1
            }
          }
          stateRevision &+= 1
        } else if var existing = cardBriefs[qid] {
          existing.compiledDecision = compiled
          cardBriefs[qid] = existing
          stateRevision &+= 1
        }
      }
    }

    if normalizedEvent == "brief_updated" || normalizedEvent == "compiled_decision_updated" {
      if NSClassFromString("XCTestCase") == nil {
        SharedSupervisorClient.shared.handleSSEEvent(normalizedEvent, data: data)
      }
    }

    guard Self.sseRefreshEventNames.contains(normalizedEvent) else { return }
    scheduleSSERefresh(includePortfolio: normalizedEvent == "compiled_decision_updated" || normalizedEvent == "brief_updated" || normalizedEvent == "fleet")
  }

  private func scheduleSSERefresh(includePortfolio: Bool) {
    if includePortfolio {
      ssePendingPortfolioRefresh = true
    }
    guard sseRefreshTask == nil else { return }
    sseRefreshTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 250_000_000)
      guard let self, !Task.isCancelled else { return }
      let refreshPortfolio = self.ssePendingPortfolioRefresh && self.lastPortfolioFetchedAt != nil
      self.ssePendingPortfolioRefresh = false
      self.sseRefreshTask = nil
      await self.refresh(silent: true)
      if refreshPortfolio {
        await self.fetchPortfolio()
      }
    }
  }

  /// True when this outreach item is the main's copy of one of this
  /// supervisor's open questions, which the Supervisor tab lists itself.
  /// Matched by id: another node's questions stay on the Tasks tab.
  func lists(_ item: OutreachItem) -> Bool {
    Self.lists(item, available: available, openIDs: openQuestionIDs)
  }

  /// The tab that shows these outreach items: Supervisor only when every one
  /// the Tasks tab would list is a question the Supervisor tab has instead.
  /// Approvals ("pending-action") show above both tabs.
  func tab(showing items: [OutreachItem]) -> OverlayTab {
    Self.tab(showing: items, available: available, openIDs: openQuestionIDs)
  }

  static func lists(_ item: OutreachItem, available: Bool, openIDs: Set<String>) -> Bool {
    guard available, item.type == "fleet-question", item.sourceKind == "fleet",
          let id = item.sourceId else { return false }
    return openIDs.contains(id)
  }

  static func tab(showing items: [OutreachItem], available: Bool, openIDs: Set<String>) -> OverlayTab {
    let listed = items.filter { $0.type != "pending-action" }
    let allListed = listed.allSatisfy { lists($0, available: available, openIDs: openIDs) }
    return !listed.isEmpty && allListed ? .supervisor : .tasks
  }

  /// A network or server failure on a refresh. Silent while the tab is
  /// hidden: most installs have no supervisor, and that is not an error.
  private func refreshFailed() {
    if available { setRefreshError("Couldn't reach the supervisor.") }
  }

  private func setRefreshError(_ message: String?) {
    if let message {
      lastError = message
      refreshOwnsError = true
    } else if refreshOwnsError {
      lastError = nil
      refreshOwnsError = false
    }
  }

  private func setActionError(_ message: String) {
    lastError = message
    refreshOwnsError = false
  }

  /// One picked file to the fleet computer, chunk by chunk, resuming from
  /// what it reports; a resent chunk is harmless. nil when the whole file is
  /// there and matched its sha256, else why not.
  private func uploadHandoffFile(_ file: FleetHandoffFile) async -> String? {
    var offset = 0
    var failures = 0
    while true {
      var req = request(path: "/fleet/api/handoff-files", method: "POST", timeout: 60)
      req.httpBody = try? JSONSerialization.data(withJSONObject: file.chunkBody(offset: offset))
      do {
        let (data, response) = try await send(req)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        guard (200..<300).contains(code), let result = json?["file"] as? [String: Any] else {
          if code == 404 || code == 503 { return "this supervisor can't take files yet; update OpenAGI on the fleet computer" }
          return (json?["error"] as? String) ?? "the fleet computer refused it (HTTP \(code))"
        }
        if (result["status"] as? String) == "complete" { return nil }
        guard let received = (result["received"] as? NSNumber)?.intValue, received > offset else {
          return "the upload stopped making progress"
        }
        offset = received
        failures = 0
      } catch {
        failures += 1
        if failures > 3 { return "couldn't reach the supervisor" }
      }
    }
  }

  func threadLiveStream(
    key: String,
    afterSeq: Int? = nil,
    limit: Int = 40
  ) -> AsyncThrowingStream<ServerSentEvent, Error> {
    AsyncThrowingStream { continuation in
      let task = Task {
        do {
          var comps = URLComponents(
            url: AppState.buildURL(base: AppState.shared.baseURL, path: "/fleet/api/threads/\(key)/live"),
            resolvingAgainstBaseURL: false
          )
          var items = [URLQueryItem(name: "limit", value: String(max(1, min(200, limit))))]
          if let afterSeq { items.append(URLQueryItem(name: "afterSeq", value: String(afterSeq))) }
          comps?.queryItems = items
          guard let url = comps?.url else {
            continuation.finish()
            return
          }
          var req = URLRequest(url: url)
          req.httpMethod = "GET"
          req.timeoutInterval = 3600
          req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
          req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
          if let token = AppState.shared.authToken(), !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
          }
          let (bytes, resp) = try await URLSession.shared.bytes(for: req)
          guard (resp as? HTTPURLResponse)?.statusCode == 200 else {
            continuation.finish()
            return
          }
          var parser = ServerSentEventParser()
          for try await line in ServerSentEventParser.lines(of: bytes) {
            if Task.isCancelled { break }
            if let event = parser.consume(line: line) {
              continuation.yield(event)
            }
          }
          if let trailing = parser.finish() {
            continuation.yield(trailing)
          }
          continuation.finish()
        } catch is CancellationError {
          continuation.finish()
        } catch {
          continuation.finish(throwing: error)
        }
      }
      continuation.onTermination = { _ in task.cancel() }
    }
  }

  private func request(path: String, method: String, timeout: TimeInterval) -> URLRequest {
    var req = URLRequest(url: AppState.buildURL(base: AppState.shared.baseURL, path: path))
    req.httpMethod = method
    req.timeoutInterval = timeout
    if method != "GET" { req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
    if let token = AppState.shared.authToken(), !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    return req
  }

  // MARK: - Pure helpers (unit-tested)

  /// What an answer or dismissal did, in the owner's words. `isError` rows
  /// render red: the question is still open and nothing reached the agent.
  static func outcome(_ response: FleetQuestionResponse?, dismissed: Bool) -> (text: String, isError: Bool) {
    if dismissed { return ("Dismissed.", false) }
    if let note = response?.delivery?.outcomeNote { return (note.text, note.isError) }
    let detail = response?.delivery?.detail?.trimmingCharacters(in: .whitespacesAndNewlines)
    let shownDetail = (detail?.isEmpty ?? true) ? nil : detail.map { String($0.prefix(300)) }
    let deliveryStatus = response?.delivery?.status
    if deliveryStatus == "queued" {
      return (shownDetail ?? "Saved. It goes to the agent once the Mac can type.", false)
    }
    // Blocked, failed, or "open thread": the supervisor hands it back.
    if response?.question?.status == "open" {
      return (shownDetail ?? "Not sent yet. The question is still open.", true)
    }
    switch deliveryStatus {
    case "sent": return ("Sent to the agent.", false)
    case "dry-run": return ("Saved. Dry run, nothing sent.", false)
    default: return ("Answered.", false)
    }
  }

  /// The Supervisor tab's one status line: "Scanned 4m ago · Propose mode".
  /// The open count is on the tab itself, so it is not repeated here.
  static func statusLine(_ status: FleetStatus, now: Date = Date()) -> String {
    var parts: [String] = []
    if status.running {
      parts.append("Scanning now")
    } else if let at = status.lastTickAt.flatMap(parseDate) {
      parts.append("Scanned \(relative(at, now: now))")
    } else {
      parts.append("Not scanned yet")
    }
    if !status.mode.isEmpty { parts.append(status.mode.prefix(1).uppercased() + status.mode.dropFirst() + " mode") }
    if !status.enabled { parts.append("auto-scan off") }
    return parts.joined(separator: " · ")
  }

  /// A question's age beside its title: "now", "12m", "3h", "2d".
  static func age(_ createdAt: String?, now: Date = Date()) -> String? {
    guard let at = createdAt.flatMap(parseDate) else { return nil }
    return compactAge(seconds(since: at, now: now))
  }

  private static func relative(_ date: Date, now: Date) -> String {
    let elapsed = seconds(since: date, now: now)
    return elapsed < 60 ? "just now" : "\(compactAge(elapsed)) ago"
  }

  private static func seconds(since date: Date, now: Date) -> Int {
    max(0, Int(now.timeIntervalSince(date)))
  }

  private static func compactAge(_ seconds: Int) -> String {
    if seconds < 60 { return "now" }
    if seconds < 3_600 { return "\(seconds / 60)m" }
    if seconds < 86_400 { return "\(seconds / 3_600)h" }
    return "\(seconds / 86_400)d"
  }

  /// A question named in the panel-wide line: its title, in quotes, short.
  private static func named(_ question: FleetQuestion) -> String {
    let title = question.title.trimmingCharacters(in: .whitespacesAndNewlines)
    return "\u{201C}\(title.count > 60 ? String(title.prefix(59)) + "\u{2026}" : title)\u{201D}"
  }

  private static func parseDate(_ value: String) -> Date? {
    FleetWatching.parseDate(value)
  }

  /// What a card Merge's reply says, for its note: the hub's own detail
  /// (merged, halted with the reason, joined the running merge), a closed
  /// card and what replaced it, or the HTTP failure.
  static func mergeActNote(statusCode: Int, data: Data) -> FleetNote {
    let result = (try? JSONDecoder().decode(FleetCardActResponse.self, from: data))?.result
    switch statusCode {
    case 200..<300:
      guard let result else { return FleetNote(text: "The supervisor gave no merge result. Check the PR before trying again.", isError: true) }
      let merged = result.status == "merged" || result.status == "already_merged"
      let watching = result.status == "watching_ci" || result.status == "queued_when_green"
      let fallback = merged ? "Merged." : watching ? "Waiting for CI, then merging." : "Not merged."
      return FleetNote(text: result.detail ?? fallback, isError: !(result.ok || merged || watching))
    case 401:
      return FleetNote(text: "Daemon sign-in failed. Nothing was merged.", isError: true)
    case 503:
      return FleetNote(text: "Supervisor isn't available. Nothing was merged.", isError: true)
    default:
      return FleetNote(text: serverError(data) ?? "Merge failed (HTTP \(statusCode)). Nothing was merged.", isError: true)
    }
  }

  /// The hub's merge attempt for a card's PR, as its note: running,
  /// merged, or the exact reason it stopped. Nil when there is none.
  static func mergeAttemptNote(_ attempt: FleetMergeAttempt?) -> FleetNote? {
    guard let attempt else { return nil }
    let what = attempt.kind == "admin_merge" ? "Admin Merge" : (attempt.kind == "admin_merge_preview" ? "Admin Merge check" : "Merge")
    switch attempt.status {
    case "pending":
      return FleetNote(text: attempt.detail ?? "\(what) is running. Its result will show here.", isError: false)
    case "merged":
      return FleetNote(text: attempt.detail ?? "Merged.", isError: false)
    case "previewed", "watching":
      return attempt.detail.map { FleetNote(text: $0, isError: false) }
    default:
      return FleetNote(text: attempt.detail ?? "\(what) stopped. Nothing was merged.", isError: true)
    }
  }

  /// Approves or denies a live Codex command approval directly from the Needs You drawer.
  func resolveCodingApproval(
    question: FleetQuestion,
    approvalId: String,
    decision: String,
    expectedRevision: Int?
  ) async {
    let qid = question.id
    guard !inFlight.contains(qid) else { return }
    inFlight.insert(qid)
    inFlightOption[qid] = decision
    defer {
      inFlight.remove(qid)
      inFlightOption[qid] = nil
    }
    notes[qid] = nil

    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-_.")
    let encodedId = approvalId.addingPercentEncoding(withAllowedCharacters: allowed) ?? approvalId
    var req = request(path: "/coding/api/approvals/\(encodedId)/resolve", method: "POST", timeout: 60)
    var payload: [String: Any] = ["decision": decision]
    if let expectedRevision {
      payload["expectedRevision"] = expectedRevision
    }
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)

    do {
      let (data, response) = try await self.send(req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      switch code {
      case 200..<300:
        await refresh()
        let isDeny = decision.lowercased() == "deny"
        report(question, isDeny ? "Command denied." : "Command approved.", isError: false)
      case 404, 409:
        await refresh()
        report(question, Self.serverError(data) ?? "Approval already resolved or updated.", isError: false)
      case 401:
        report(question, "Daemon sign-in failed.", isError: true)
      default:
        report(question, Self.serverError(data) ?? "Couldn't resolve command approval (HTTP \(code)).", isError: true)
      }
    } catch {
      report(question, "Couldn't reach the supervisor to resolve command approval.", isError: true)
    }
  }

  static func serverError(_ data: Data) -> String? {
    guard let message = (try? JSONDecoder().decode(FleetErrorBody.self, from: data))?.error?
      .trimmingCharacters(in: .whitespacesAndNewlines), !message.isEmpty else { return nil }
    return String(message.prefix(300))
  }
}
