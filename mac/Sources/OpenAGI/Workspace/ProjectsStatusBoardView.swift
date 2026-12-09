import AppKit
import SupervisorChannelsKit
import SwiftUI

// MARK: - Projects Status Board Models & Pure Merge Logic

enum ProjectBoardStatus: String, CaseIterable, Equatable, Sendable {
  case needsYou
  case blocked
  case working
  case waitingCI
  case quiet

  var label: String {
    switch self {
    case .needsYou: return "Needs You"
    case .blocked: return "Blocked"
    case .working: return "Working"
    case .waitingCI: return "Waiting CI"
    case .quiet: return "Quiet"
    }
  }

  var symbolName: String {
    switch self {
    case .needsYou: return "exclamationmark.circle.fill"
    case .blocked: return "exclamationmark.octagon.fill"
    case .working: return "bolt.fill"
    case .waitingCI: return "clock.arrow.circlepath"
    case .quiet: return "moon.zzz"
    }
  }

  /// Higher number = higher urgency when sorting cards within a tier.
  var urgencyRank: Int {
    switch self {
    case .needsYou: return 5
    case .blocked: return 4
    case .working: return 3
    case .waitingCI: return 2
    case .quiet: return 1
    }
  }

  static func fromHubStatus(_ raw: String?) -> ProjectBoardStatus? {
    guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !normalized.isEmpty else {
      return nil
    }
    switch normalized {
    case "needs_you", "needs-you", "needsyou", "attention", "needs_decision", "needs-decision":
      return .needsYou
    case "blocked", "stalled", "error", "red", "failed", "infra-blocked":
      return .blocked
    case "working", "running", "active", "in_progress", "in-progress":
      return .working
    case "waiting_ci", "waiting-ci", "waitingci", "ci":
      return .waitingCI
    case "quiet", "idle", "done", "clear":
      return .quiet
    default:
      return nil
    }
  }
}

enum ProjectsBoardFilter: String, CaseIterable, Identifiable, Equatable, Sendable {
  case all
  case pinned
  case needsYou
  case working
  case blocked

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return "All"
    case .pinned: return "Pinned"
    case .needsYou: return "Needs You"
    case .working: return "Working"
    case .blocked: return "Blocked"
    }
  }
}

struct ProjectBoardItem: Equatable, Identifiable, Sendable {
  let id: String
  let name: String
  let repo: String?
  let isPinned: Bool
  let priority: String?
  let status: ProjectBoardStatus
  let headline: String?
  let latestActivityAt: String?
  let runningCount: Int
  let waitingCICount: Int
  let needsYouCount: Int
  let orphanedNeedsHumanCount: Int
  let stalledCount: Int
  let totalThreads: Int
  let activeWorkCount: Int
  let openQuestions: [FleetPortfolioQuestion]
  let activeWork: [FleetPortfolioActiveWork]
  let openPRs: [FleetPortfolioPR]
  let threads: [FleetPortfolioThread]

  var totalNeedsYou: Int {
    max(needsYouCount + orphanedNeedsHumanCount, openQuestions.count)
  }

  var normalizedPriorityTag: String? {
    guard let raw = priority?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return nil
    }
    return raw.uppercased()
  }

  var priorityRank: Int {
    switch normalizedPriorityTag {
    case "ASAP", "P0", "URGENT", "CRITICAL": return 3
    case "HIGH", "P1": return 2
    case "MEDIUM", "NORMAL", "P2": return 1
    default: return 0
    }
  }

  func matches(filter: ProjectsBoardFilter) -> Bool {
    switch filter {
    case .all:
      return true
    case .pinned:
      return isPinned
    case .needsYou:
      return status == .needsYou || totalNeedsYou > 0
    case .working:
      return status == .working || status == .waitingCI || runningCount > 0 || waitingCICount > 0
    case .blocked:
      return status == .blocked || stalledCount > 0
    }
  }

  func matches(searchQuery rawQuery: String) -> Bool {
    let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return true }
    if name.lowercased().contains(query) { return true }
    if id.lowercased().contains(query) { return true }
    if let repo, repo.lowercased().contains(query) { return true }
    if let headline, headline.lowercased().contains(query) { return true }
    if let priority, priority.lowercased().contains(query) { return true }
    if openPRs.contains(where: { pr in
      pr.ref.lowercased().contains(query)
        || (pr.title?.lowercased().contains(query) ?? false)
    }) { return true }
    if activeWork.contains(where: { aw in
      aw.goal.lowercased().contains(query)
        || (aw.nextAction?.lowercased().contains(query) ?? false)
        || (aw.prRef?.lowercased().contains(query) ?? false)
    }) { return true }
    if openQuestions.contains(where: { q in
      q.title.lowercased().contains(query)
        || (q.prRef?.lowercased().contains(query) ?? false)
    }) { return true }
    if threads.contains(where: { t in
      t.title.lowercased().contains(query)
        || (t.prRef?.lowercased().contains(query) ?? false)
    }) { return true }
    return false
  }
}

struct ProjectsBoardSummary: Equatable, Sendable {
  let pinnedProjects: Int
  let activeProjects: Int
  let totalProjects: Int
  let runningAgents: Int
  let waitingCI: Int
  let needsYouDecisions: Int
  let needsYouProjects: Int
  let blockedOrStalled: Int
  let isUsingPortfolioAPI: Bool
  let snapshotAt: String?
}

struct ProjectsBoardSnapshot: Equatable, Sendable {
  let summary: ProjectsBoardSummary
  let items: [ProjectBoardItem]
}

enum ProjectsBoardBuilder {
  static func normalizeKey(_ raw: String?) -> String {
    let trimmed = (raw ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    guard !trimmed.isEmpty else { return "general" }
    let lowered = trimmed.lowercased()
    var scalars: [Character] = []
    var prevDash = false
    for ch in lowered {
      if ch.isLetter || ch.isNumber {
        scalars.append(ch)
        prevDash = false
      } else if !prevDash {
        scalars.append("-")
        prevDash = true
      }
    }
    let slug = String(scalars).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    return slug.isEmpty ? "general" : slug
  }

  private static func repoLeaf(_ repo: String?) -> String? {
    guard let clean = repo?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty else {
      return nil
    }
    let withoutPR = clean.split(separator: "#").first.map(String.init) ?? clean
    let leaf = withoutPR.split(separator: "/").last.map(String.init) ?? withoutPR
    let trimmed = leaf.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private static func cleaned(_ raw: String?) -> String? {
    guard let t = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
    return t
  }

  private static func preferredDisplayName(_ current: String, _ candidate: String) -> String {
    let cur = current.trimmingCharacters(in: .whitespacesAndNewlines)
    let cand = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
    if cur.isEmpty { return cand.isEmpty ? "General" : cand }
    if cand.isEmpty { return cur }
    let curHasUpper = cur.rangeOfCharacter(from: .uppercaseLetters) != nil
    let candHasUpper = cand.rangeOfCharacter(from: .uppercaseLetters) != nil
    if !curHasUpper && candHasUpper { return cand }
    return cur
  }

  private static func isStalledState(_ state: String) -> Bool {
    switch state.lowercased() {
    case "stopped", "idle-no-pr", "pr-not-ready", "infra-blocked", "error", "failed", "blocked":
      return true
    default:
      return false
    }
  }

  private static func isBlockedOnlyState(_ state: String) -> Bool {
    switch state.lowercased() {
    case "infra-blocked", "error", "failed", "blocked":
      return true
    default:
      return false
    }
  }

  private static func deriveStatus(
    hubStatus: String?,
    needsYou: Int,
    orphanedNeedsHuman: Int,
    openQuestionsCount: Int,
    stalled: Int,
    running: Int,
    waitingCI: Int
  ) -> ProjectBoardStatus {
    if needsYou > 0 || orphanedNeedsHuman > 0 || openQuestionsCount > 0 {
      return .needsYou
    }
    if let explicit = ProjectBoardStatus.fromHubStatus(hubStatus) {
      return explicit
    }
    if stalled > 0 && running == 0 && waitingCI == 0 {
      return .blocked
    }
    if running > 0 {
      return .working
    }
    if waitingCI > 0 {
      return .waitingCI
    }
    if stalled > 0 {
      return .blocked
    }
    return .quiet
  }

  static func build(
    portfolio: FleetPortfolioSnapshot?,
    hierarchyProjects: [FleetHierarchyProject],
    threads: [FleetThread],
    questions: [FleetQuestion]
  ) -> ProjectsBoardSnapshot {
    // 1. Index hierarchy projects by normalized id, name, and repo leaf for cross-referencing.
    var hierarchyByKey: [String: FleetHierarchyProject] = [:]
    for hp in hierarchyProjects {
      let idKey = normalizeKey(hp.id)
      let nameKey = normalizeKey(hp.name)
      hierarchyByKey[idKey] = hp
      hierarchyByKey[nameKey] = hp
      if let leaf = repoLeaf(hp.repo) {
        let leafKey = normalizeKey(leaf)
        if hierarchyByKey[leafKey] == nil {
          hierarchyByKey[leafKey] = hp
        }
      }
    }

    // 2. Index live threads by canonical project key.
    var threadsByProjectKey: [String: [FleetThread]] = [:]
    var threadByKey: [String: FleetThread] = [:]
    var threadDisplayNameByKey: [String: String] = [:]
    for t in threads {
      threadByKey[t.key] = t
      let projName = SupervisorChannelGrouping.normalizeProject(
        explicit: t.project,
        repo: t.repo,
        workspace: t.workspace,
        cwd: t.cwd
      )
      let key = normalizeKey(projName)
      let canonicalKey: String = {
        if let hp = hierarchyByKey[key] {
          return normalizeKey(hp.name)
        }
        return key
      }()
      threadsByProjectKey[canonicalKey, default: []].append(t)
      threadDisplayNameByKey[canonicalKey] = preferredDisplayName(threadDisplayNameByKey[canonicalKey] ?? "", projName)
    }

    // 3. Index actionable live questions by canonical project key.
    let actionableQuestions = questions.filter { SupervisorAttentionCounting.isActionable(needsYou: $0.needsYou) }
    var questionsByProjectKey: [String: [FleetQuestion]] = [:]
    var questionById: [String: FleetQuestion] = [:]
    for q in actionableQuestions {
      questionById[q.id] = q
      var rawProject = cleaned(q.project)
      if rawProject == nil, let tk = q.threadKey, let t = threadByKey[tk] {
        rawProject = SupervisorChannelGrouping.normalizeProject(
          explicit: t.project,
          repo: t.repo,
          workspace: t.workspace,
          cwd: t.cwd
        )
      }
      if rawProject == nil, let leaf = repoLeaf(q.prRef) {
        rawProject = leaf
      }
      let key = normalizeKey(rawProject)
      let canonicalKey = hierarchyByKey[key].map { normalizeKey($0.name) } ?? key
      questionsByProjectKey[canonicalKey, default: []].append(q)
    }

    // Helper to collect open PRs for a project from explicit openPrs + live threads + portfolio threads.
    func collectOpenPRs(
      explicit: [FleetPortfolioPR]?,
      portfolioThreads: [FleetPortfolioThread],
      liveThreads: [FleetThread]
    ) -> [FleetPortfolioPR] {
      var byRef: [String: FleetPortfolioPR] = [:]
      var order: [String] = []

      func add(_ pr: FleetPortfolioPR) {
        let key = pr.ref.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !key.isEmpty else { return }
        if let st = pr.state?.uppercased(), st == "MERGED" || st == "CLOSED" {
          return
        }
        if let existing = byRef[key] {
          // Prefer whichever carries a URL, title, or CI state.
          byRef[key] = FleetPortfolioPR(
            ref: existing.ref,
            url: existing.url ?? pr.url,
            title: existing.title ?? pr.title,
            state: existing.state ?? pr.state,
            ciState: existing.ciState ?? pr.ciState,
            mergeState: existing.mergeState ?? pr.mergeState,
            threadKey: existing.threadKey ?? pr.threadKey
          )
        } else {
          byRef[key] = pr
          order.append(key)
        }
      }

      for pr in explicit ?? [] {
        add(pr)
      }
      for t in liveThreads {
        let ref = cleaned(t.pr?.ref) ?? cleaned(t.prRef)
        guard let ref else { continue }
        let state = t.pr?.state
        if let st = state?.uppercased(), st == "MERGED" || st == "CLOSED" { continue }
        add(FleetPortfolioPR(
          ref: ref,
          url: cleaned(t.pr?.url) ?? cleaned(t.prURL),
          title: cleaned(t.pr?.title),
          state: state ?? "OPEN",
          ciState: cleaned(t.pr?.ci?.state),
          mergeState: cleaned(t.pr?.mergeState),
          threadKey: t.key
        ))
      }
      for t in portfolioThreads {
        guard let ref = cleaned(t.prRef) else { continue }
        if t.state.lowercased() == "done" { continue }
        add(FleetPortfolioPR(
          ref: ref,
          url: cleaned(t.prUrl),
          title: nil,
          state: "OPEN",
          ciState: nil,
          mergeState: nil,
          threadKey: t.key
        ))
      }
      return order.compactMap { byRef[$0] }
    }

    var itemsByKey: [String: ProjectBoardItem] = [:]
    var matchedHierarchyKeys = Set<String>()

    // 4. Ingest canonical portfolio projects first (when available).
    for proj in portfolio?.projects ?? [] {
      let idKey = normalizeKey(proj.id)
      let nameKey = normalizeKey(proj.name)
      let repoKey = repoLeaf(proj.repo).map { normalizeKey($0) }
      let matchedH = hierarchyByKey[idKey]
        ?? hierarchyByKey[nameKey]
        ?? (repoKey.flatMap { hierarchyByKey[$0] })
      let canonicalKey = matchedH.map { normalizeKey($0.name) } ?? idKey
      if let matchedH {
        matchedHierarchyKeys.insert(normalizeKey(matchedH.id))
        matchedHierarchyKeys.insert(normalizeKey(matchedH.name))
      }

      let liveThreads = threadsByProjectKey[canonicalKey]
        ?? threadsByProjectKey[idKey]
        ?? threadsByProjectKey[nameKey]
        ?? []
      let openPRs = collectOpenPRs(explicit: proj.openPrs, portfolioThreads: proj.threads, liveThreads: liveThreads)

      // Enrich question titles with decisionHeadline when live FleetQuestion exists.
      let enrichedQuestions = proj.openQuestions.map { pq -> FleetPortfolioQuestion in
        if let live = questionById[pq.id], let dl = cleaned(live.decisionHeadline) {
          return FleetPortfolioQuestion(
            id: pq.id,
            kind: pq.kind ?? live.kind,
            title: dl,
            threadKey: pq.threadKey ?? live.threadKey,
            prRef: pq.prRef ?? live.prRef,
            createdAt: pq.createdAt ?? live.askedTime
          )
        }
        return pq
      }

      let isPinned = proj.pinned ?? matchedH?.pinned ?? false
      let priority = cleaned(proj.priority) ?? cleaned(matchedH?.priority)
      let repo = cleaned(proj.repo) ?? cleaned(matchedH?.repo) ?? liveThreads.compactMap { cleaned($0.repo) }.first
      let displayName = preferredDisplayName(matchedH?.name ?? "", proj.name)

      let blockedCount = proj.counts.blocked ?? proj.counts.stalled
      let status = deriveStatus(
        hubStatus: proj.status,
        needsYou: proj.counts.needsYou,
        orphanedNeedsHuman: proj.counts.orphanedNeedsHuman,
        openQuestionsCount: enrichedQuestions.count,
        stalled: blockedCount,
        running: proj.counts.running,
        waitingCI: proj.counts.waitingCi
      )

      let firstActiveGoal: String? = proj.activeWork.compactMap { cleaned($0.goal) }.first
      let firstRunningTitle: String? = proj.threads.first(where: { $0.state.lowercased() == "running" })?.title
      let primaryHeadline: String? = cleaned(proj.headline) ?? cleaned(proj.monitoringHeadline) ?? firstActiveGoal
      let goalHeadline: String? = cleaned(proj.goal) ?? cleaned(matchedH?.goal)
      let threadHeadline: String? = enrichedQuestions.first?.title ?? firstRunningTitle ?? proj.threads.first?.title
      let headline: String? = primaryHeadline ?? goalHeadline ?? threadHeadline

      let item = ProjectBoardItem(
        id: canonicalKey,
        name: displayName,
        repo: repo,
        isPinned: isPinned,
        priority: priority,
        status: status,
        headline: headline,
        latestActivityAt: cleaned(proj.latestActivityAt) ?? liveThreads.compactMap(\.lastActivityAt).max(),
        runningCount: proj.counts.running,
        waitingCICount: proj.counts.waitingCi,
        needsYouCount: proj.counts.needsYou,
        orphanedNeedsHumanCount: proj.counts.orphanedNeedsHuman,
        stalledCount: blockedCount,
        totalThreads: max(proj.counts.total, proj.threads.count),
        activeWorkCount: max(proj.counts.activeWork, proj.activeWork.count),
        openQuestions: enrichedQuestions,
        activeWork: proj.activeWork,
        openPRs: openPRs,
        threads: proj.threads
      )
      itemsByKey[canonicalKey] = item
    }

    // 5. Merge remaining hierarchy projects (ALWAYS include every pinned project even with 0 live threads,
    //    and include all active hierarchy projects when falling back from older Hubs without /portfolio).
    for hp in hierarchyProjects {
      let idKey = normalizeKey(hp.id)
      let nameKey = normalizeKey(hp.name)
      if matchedHierarchyKeys.contains(idKey) || matchedHierarchyKeys.contains(nameKey) || itemsByKey[nameKey] != nil || itemsByKey[idKey] != nil {
        continue
      }
      let liveThreads = threadsByProjectKey[nameKey]
        ?? threadsByProjectKey[idKey]
        ?? (repoLeaf(hp.repo).flatMap { threadsByProjectKey[normalizeKey($0)] } ?? [])
      let liveQuestions = questionsByProjectKey[nameKey]
        ?? questionsByProjectKey[idKey]
        ?? []
      let hierarchyTotal = hp.counts?.total ?? hp.themes.reduce(0) { $0 + $1.sessions.count }
      let hierarchyRunning = hp.counts?.running ?? 0
      let hasAnyActivity = hierarchyTotal > 0 || hierarchyRunning > 0 || !liveThreads.isEmpty || !liveQuestions.isEmpty

      // Skip unpinned empty projects unless we have activity.
      guard hp.pinned || hasAnyActivity else { continue }

      let running = max(hierarchyRunning, liveThreads.filter { ($0.state ?? "").lowercased() == "running" }.count)
      let waitingCI = liveThreads.filter { ($0.state ?? "").lowercased() == "waiting-ci" }.count
      let stalled = liveThreads.filter { isBlockedOnlyState($0.state ?? "") || $0.health?.lowercased() == "red" }.count
      let total = max(hierarchyTotal, liveThreads.count)

      let mappedQuestions = liveQuestions.map { q in
        FleetPortfolioQuestion(
          id: q.id,
          kind: q.kind,
          title: cleaned(q.decisionHeadline) ?? q.title,
          threadKey: q.threadKey,
          prRef: q.prRef,
          createdAt: q.askedTime
        )
      }
      let mappedThreads = liveThreads.map { t in
        FleetPortfolioThread(
          key: t.key,
          title: t.name,
          state: t.state ?? "unknown",
          reason: t.decision?.reason,
          prRef: t.pr?.ref ?? t.prRef,
          prUrl: t.pr?.url ?? t.prURL,
          hasOpenQuestion: mappedQuestions.contains(where: { $0.threadKey == t.key }),
          muted: t.muted != nil,
          lastActivityAt: t.lastActivityAt ?? t.lastAgentAt
        )
      }
      let openPRs = collectOpenPRs(explicit: nil, portfolioThreads: mappedThreads, liveThreads: liveThreads)
      let status = deriveStatus(
        hubStatus: nil,
        needsYou: mappedQuestions.count,
        orphanedNeedsHuman: 0,
        openQuestionsCount: mappedQuestions.count,
        stalled: stalled,
        running: running,
        waitingCI: waitingCI
      )
      let latestAt = liveThreads.compactMap { $0.lastActivityAt ?? $0.lastAgentAt }.max()
        ?? hp.themes.flatMap(\.sessions).compactMap(\.lastActivityAt).max()
      let runningLiveTitle: String? = liveThreads.first(where: { ($0.state ?? "").lowercased() == "running" })?.name
      let fallbackHeadline: String? =
        cleaned(hp.goal)
        ?? mappedQuestions.first?.title
        ?? runningLiveTitle
        ?? liveThreads.first?.name
      let headline: String? = fallbackHeadline

      itemsByKey[nameKey] = ProjectBoardItem(
        id: nameKey,
        name: hp.name,
        repo: cleaned(hp.repo) ?? liveThreads.compactMap { cleaned($0.repo) }.first,
        isPinned: hp.pinned,
        priority: cleaned(hp.priority),
        status: status,
        headline: headline,
        latestActivityAt: latestAt,
        runningCount: running,
        waitingCICount: waitingCI,
        needsYouCount: mappedQuestions.count,
        orphanedNeedsHumanCount: 0,
        stalledCount: stalled,
        totalThreads: total,
        activeWorkCount: 0,
        openQuestions: mappedQuestions,
        activeWork: [],
        openPRs: openPRs,
        threads: mappedThreads
      )
    }

    // 6. Full fallback when portfolio API is unavailable (older Hub): synthesize buckets from live threads & questions.
    if portfolio == nil {
      let extraKeys = Set(threadsByProjectKey.keys).union(questionsByProjectKey.keys)
      for key in extraKeys where itemsByKey[key] == nil {
        let liveThreads = threadsByProjectKey[key] ?? []
        let liveQuestions = questionsByProjectKey[key] ?? []
        guard !liveThreads.isEmpty || !liveQuestions.isEmpty else { continue }
        let name = threadDisplayNameByKey[key]
          ?? liveQuestions.compactMap { cleaned($0.project) }.first
          ?? (key == "general" ? "General" : key)
        let running = liveThreads.filter { ($0.state ?? "").lowercased() == "running" }.count
        let waitingCI = liveThreads.filter { ($0.state ?? "").lowercased() == "waiting-ci" }.count
        let stalled = liveThreads.filter { isStalledState($0.state ?? "") || $0.health?.lowercased() == "red" }.count
        let mappedQuestions = liveQuestions.map { q in
          FleetPortfolioQuestion(
            id: q.id,
            kind: q.kind,
            title: cleaned(q.decisionHeadline) ?? q.title,
            threadKey: q.threadKey,
            prRef: q.prRef,
            createdAt: q.askedTime
          )
        }
        let mappedThreads = liveThreads.map { t in
          FleetPortfolioThread(
            key: t.key,
            title: t.name,
            state: t.state ?? "unknown",
            reason: t.decision?.reason,
            prRef: t.pr?.ref ?? t.prRef,
            prUrl: t.pr?.url ?? t.prURL,
            hasOpenQuestion: mappedQuestions.contains(where: { $0.threadKey == t.key }),
            muted: t.muted != nil,
            lastActivityAt: t.lastActivityAt ?? t.lastAgentAt
          )
        }
        let openPRs = collectOpenPRs(explicit: nil, portfolioThreads: mappedThreads, liveThreads: liveThreads)
        let status = deriveStatus(
          hubStatus: nil,
          needsYou: mappedQuestions.count,
          orphanedNeedsHuman: 0,
          openQuestionsCount: mappedQuestions.count,
          stalled: stalled,
          running: running,
          waitingCI: waitingCI
        )
        itemsByKey[key] = ProjectBoardItem(
          id: key,
          name: name,
          repo: liveThreads.compactMap { cleaned($0.repo) }.first,
          isPinned: false,
          priority: nil,
          status: status,
          headline: mappedQuestions.first?.title ?? liveThreads.first(where: { ($0.state ?? "").lowercased() == "running" })?.name ?? liveThreads.first?.name,
          latestActivityAt: liveThreads.compactMap { $0.lastActivityAt ?? $0.lastAgentAt }.max(),
          runningCount: running,
          waitingCICount: waitingCI,
          needsYouCount: mappedQuestions.count,
          orphanedNeedsHumanCount: 0,
          stalledCount: stalled,
          totalThreads: liveThreads.count,
          activeWorkCount: 0,
          openQuestions: mappedQuestions,
          activeWork: [],
          openPRs: openPRs,
          threads: mappedThreads
        )
      }
    }

    // 7. Sort: pinned projects first, then priority, then Needs You, then status urgency, then running, then name.
    let sortedItems = itemsByKey.values.sorted { lhs, rhs in
      if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
      if lhs.priorityRank != rhs.priorityRank { return lhs.priorityRank > rhs.priorityRank }
      if lhs.totalNeedsYou != rhs.totalNeedsYou { return lhs.totalNeedsYou > rhs.totalNeedsYou }
      if lhs.status.urgencyRank != rhs.status.urgencyRank { return lhs.status.urgencyRank > rhs.status.urgencyRank }
      if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
      if lhs.totalThreads != rhs.totalThreads { return lhs.totalThreads > rhs.totalThreads }
      return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
    }

    let pinnedCount = sortedItems.filter(\.isPinned).count
    let activeCount = sortedItems.filter { $0.status != .quiet || $0.totalThreads > 0 || $0.activeWorkCount > 0 }.count
    let needsYouProjects = sortedItems.filter { $0.status == .needsYou || $0.totalNeedsYou > 0 }.count
    let uniqueQuestionIDs = Set(sortedItems.flatMap { $0.openQuestions.map(\.id) })

    let summary = ProjectsBoardSummary(
      pinnedProjects: pinnedCount,
      activeProjects: max(activeCount, pinnedCount),
      totalProjects: sortedItems.count,
      runningAgents: portfolio?.totals.running ?? sortedItems.reduce(0) { $0 + $1.runningCount },
      waitingCI: portfolio?.totals.waitingCi ?? sortedItems.reduce(0) { $0 + $1.waitingCICount },
      needsYouDecisions: portfolio?.totals.needsYou ?? uniqueQuestionIDs.count,
      needsYouProjects: needsYouProjects,
      blockedOrStalled: portfolio?.totals.blocked ?? portfolio?.totals.stalled ?? sortedItems.reduce(0) { $0 + $1.stalledCount },
      isUsingPortfolioAPI: portfolio != nil,
      snapshotAt: portfolio?.at ?? portfolio?.snapshotAt
    )

    return ProjectsBoardSnapshot(summary: summary, items: sortedItems)
  }
}

// MARK: - Projects Status Board View

struct ProjectsStatusBoardView: View {
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  let onOpenProject: (String) -> Void
  let onOpenNeedsYou: (String?) -> Void
  let onOpenThread: (String) -> Void
  let onAskSupervisorForBrief: (String) -> Void

  @State private var selectedFilter: ProjectsBoardFilter = .all
  @State private var searchQuery: String = ""

  private var board: ProjectsBoardSnapshot {
    ProjectsBoardBuilder.build(
      portfolio: fleet.portfolio,
      hierarchyProjects: fleet.hierarchyProjects,
      threads: fleet.threads,
      questions: fleet.questions
    )
  }

  private var filteredItems: [ProjectBoardItem] {
    board.items.filter { item in
      item.matches(filter: selectedFilter) && item.matches(searchQuery: searchQuery)
    }
  }

  private func filterCount(_ filter: ProjectsBoardFilter) -> Int {
    board.items.filter { $0.matches(filter: filter) }.count
  }

  private var supervisorBriefPrompt: String {
    let s = board.summary
    let pinnedNames = board.items.filter(\.isPinned).prefix(6).map(\.name)
    let pinnedContext = pinnedNames.isEmpty ? "" : " Focus on pinned projects (\(pinnedNames.joined(separator: ", ")))."
    return "Give me a concise live portfolio status brief (\(s.pinnedProjects) pinned, \(s.runningAgents) running, \(s.waitingCI) waiting CI, \(s.needsYouDecisions) needs you, \(s.blockedOrStalled) blocked/stalled).\(pinnedContext) Highlight decisions waiting on me, blockers, open PRs ready to move, and the highest-leverage next action."
  }

  var body: some View {
    let snapshot = board
    let visible = filteredItems

    VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x4) {
      headerSection(summary: snapshot.summary)
      summaryStrip(summary: snapshot.summary)

      if let err = fleet.portfolioError {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.caution)
          Text(err)
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(appearance.inkSecondary)
          Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(appearance.caution.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .strokeBorder(appearance.caution.opacity(0.28), lineWidth: 0.5)
        )
      }

      filterAndSearchBar

      if visible.isEmpty {
        emptyStateView(totalCount: snapshot.items.count)
      } else {
        LazyVStack(alignment: .leading, spacing: 12) {
          ForEach(visible) { item in
            ProjectStatusCardView(
              item: item,
              appearance: appearance,
              onOpenProject: { onOpenProject(item.name) },
              onOpenNeedsYou: { qid in onOpenNeedsYou(qid) },
              onOpenThread: { tk in onOpenThread(tk) }
            )
          }
        }
      }
    }
    .task {
      async let p: Void = fleet.fetchPortfolio()
      async let h: Void = fleet.loadHierarchy()
      _ = await (p, h)
    }
  }

  // MARK: - Header & Top Summary Strip

  private func headerSection(summary: ProjectsBoardSummary) -> some View {
    HStack(alignment: .center, spacing: 12) {
      VStack(alignment: .leading, spacing: 3) {
        Text("Projects Status Board")
          .font(WorkspaceTheme.Typography.screenTitle)
          .foregroundStyle(appearance.ink)
        HStack(spacing: 6) {
          Circle()
            .fill(summary.isUsingPortfolioAPI ? appearance.accent : appearance.muted)
            .frame(width: 6, height: 6)
          if let at = summary.snapshotAt.flatMap(FleetWatching.parseDate) {
            Text("Live portfolio · updated \(FleetThreadSummary.ago(at, now: Date()))")
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(appearance.muted)
          } else if summary.isUsingPortfolioAPI {
            Text("Live portfolio · synced")
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(appearance.muted)
          } else {
            Text("Synced from workspace hierarchy & live sessions")
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(appearance.muted)
          }
        }
      }

      Spacer(minLength: 8)

      Button {
        Task {
          async let p: Void = fleet.fetchPortfolio()
          async let h: Void = fleet.loadHierarchy()
          async let r: Void = fleet.refresh()
          _ = await (p, h, r)
        }
      } label: {
        HStack(spacing: 6) {
          if fleet.isLoadingPortfolio || fleet.isLoading {
            ProgressView()
              .controlSize(.small)
              .scaleEffect(0.75)
          } else {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 11.5, weight: .medium))
          }
          Text("Refresh")
            .font(.system(size: 12, weight: .medium))
        }
        .foregroundStyle(appearance.ink)
        .padding(.horizontal, 11)
        .padding(.vertical, 6)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
        )
        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
      }
      .buttonStyle(.plain)
      .disabled(fleet.isLoadingPortfolio)
      .help("Refresh live portfolio status across all projects")

      Button {
        onAskSupervisorForBrief(supervisorBriefPrompt)
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "sparkles")
            .font(.system(size: 11.5, weight: .semibold))
          Text("Ask Supervisor for Brief")
            .font(.system(size: 12, weight: .semibold))
        }
        .foregroundStyle(appearance.accentForeground)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(appearance.accent, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
      }
      .buttonStyle(.plain)
      .help("Switch to Supervisor and request a live portfolio brief")
    }
  }

  private func summaryStrip(summary: ProjectsBoardSummary) -> some View {
    LazyVGrid(
      columns: [GridItem(.adaptive(minimum: 148), spacing: 10)],
      spacing: 10
    ) {
      summaryMetricCard(
        title: "Pinned / Active",
        value: "\(summary.pinnedProjects)",
        subtitle: "\(summary.totalProjects) tracked",
        icon: "pin.fill",
        tint: appearance.ink,
        isHighlighted: selectedFilter == .pinned
      ) {
        selectedFilter = selectedFilter == .pinned ? .all : .pinned
      }

      summaryMetricCard(
        title: "Running Agents",
        value: "\(summary.runningAgents)",
        subtitle: summary.runningAgents > 0 ? "actively executing" : "none running",
        icon: "bolt.fill",
        tint: summary.runningAgents > 0 ? appearance.accent : appearance.muted,
        isHighlighted: selectedFilter == .working
      ) {
        selectedFilter = selectedFilter == .working ? .all : .working
      }

      summaryMetricCard(
        title: "Waiting CI",
        value: "\(summary.waitingCI)",
        subtitle: summary.waitingCI > 0 ? "checks in progress" : "no CI waits",
        icon: "clock.arrow.circlepath",
        tint: summary.waitingCI > 0 ? Color.blue : appearance.muted,
        isHighlighted: false
      ) {
        selectedFilter = .working
      }

      summaryMetricCard(
        title: "Needs You",
        value: "\(summary.needsYouDecisions)",
        subtitle: summary.needsYouProjects > 0 ? "across \(summary.needsYouProjects) project\(summary.needsYouProjects == 1 ? "" : "s")" : "queue clear",
        icon: "exclamationmark.circle.fill",
        tint: summary.needsYouDecisions > 0 ? appearance.caution : appearance.muted,
        isHighlighted: selectedFilter == .needsYou
      ) {
        selectedFilter = selectedFilter == .needsYou ? .all : .needsYou
      }

      summaryMetricCard(
        title: "Blocked / Stalled",
        value: "\(summary.blockedOrStalled)",
        subtitle: summary.blockedOrStalled > 0 ? "needs unblocking" : "none stalled",
        icon: "exclamationmark.octagon.fill",
        tint: summary.blockedOrStalled > 0 ? appearance.alert : appearance.muted,
        isHighlighted: selectedFilter == .blocked
      ) {
        selectedFilter = selectedFilter == .blocked ? .all : .blocked
      }
    }
  }

  private func summaryMetricCard(
    title: String,
    value: String,
    subtitle: String,
    icon: String,
    tint: Color,
    isHighlighted: Bool,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Image(systemName: icon)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(tint)
          Text(title)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
          Spacer(minLength: 0)
        }
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(value)
            .font(.system(size: 22, weight: .bold).monospacedDigit())
            .foregroundStyle(tint)
          Text(subtitle)
            .font(.system(size: 11))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        isHighlighted ? appearance.surfaceActive : appearance.surface,
        in: RoundedRectangle(cornerRadius: 9, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 9, style: .continuous)
          .strokeBorder(
            isHighlighted ? appearance.accent.opacity(0.5) : appearance.edge,
            lineWidth: isHighlighted ? 1 : 0.5
          )
      )
      .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(.plain)
  }

  // MARK: - Filter Bar & Search

  private var filterAndSearchBar: some View {
    HStack(spacing: 10) {
      HStack(spacing: 5) {
        ForEach(ProjectsBoardFilter.allCases) { filter in
          let active = selectedFilter == filter
          let count = filterCount(filter)
          Button {
            withAnimation(.easeOut(duration: 0.14)) {
              selectedFilter = filter
            }
          } label: {
            HStack(spacing: 5) {
              Text(filter.title)
                .font(.system(size: 12, weight: active ? .semibold : .medium))
              if count > 0 || filter == .all {
                Text("\(count)")
                  .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                  .foregroundStyle(active ? appearance.ink : appearance.muted)
                  .padding(.horizontal, 5)
                  .padding(.vertical, 1)
                  .background(
                    (active ? appearance.surface : appearance.surfaceActive),
                    in: Capsule()
                  )
              }
            }
            .foregroundStyle(active ? appearance.ink : appearance.inkSecondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
              active ? appearance.surfaceActive : appearance.surface,
              in: Capsule()
            )
            .overlay(
              Capsule().strokeBorder(
                active ? appearance.accent.opacity(0.55) : appearance.edge,
                lineWidth: active ? 1 : 0.5
              )
            )
            .contentShape(Capsule())
          }
          .buttonStyle(.plain)
        }
      }

      Spacer(minLength: 8)

      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass")
          .font(.system(size: 11.5))
          .foregroundStyle(appearance.muted)
        TextField("Filter projects, PRs, goals…", text: $searchQuery)
          .textFieldStyle(.plain)
          .font(.system(size: 12.5))
          .foregroundStyle(appearance.ink)
        if !searchQuery.isEmpty {
          Button {
            searchQuery = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
              .font(.system(size: 12))
              .foregroundStyle(appearance.muted)
          }
          .buttonStyle(.plain)
          .help("Clear search")
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .frame(minWidth: 180, maxWidth: 260)
      .background(appearance.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
      )
    }
  }

  private func emptyStateView(totalCount: Int) -> some View {
    VStack(spacing: 10) {
      Image(systemName: totalCount == 0 ? "square.grid.2x2" : "line.3.horizontal.decrease.circle")
        .font(.system(size: 24, weight: .light))
        .foregroundStyle(appearance.muted)
      Text(totalCount == 0 ? "No projects tracked yet" : "No projects match your current filter")
        .font(WorkspaceTheme.Typography.section)
        .foregroundStyle(appearance.ink)
      Text(
        totalCount == 0
          ? "Pin projects or start an agent session to see live status, PRs, and decisions here."
          : "Try clearing the search query or switching back to All projects."
      )
      .font(WorkspaceTheme.Typography.secondary)
      .foregroundStyle(appearance.muted)
      .multilineTextAlignment(.center)
      if selectedFilter != .all || !searchQuery.isEmpty {
        Button("Show All Projects") {
          selectedFilter = .all
          searchQuery = ""
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 36)
    .padding(.horizontal, 20)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(appearance.edge, lineWidth: 0.5)
    )
  }
}

// MARK: - Single Project Status Card

private struct ProjectStatusCardView: View {
  let item: ProjectBoardItem
  @ObservedObject var appearance: WorkspaceAppearanceStore
  let onOpenProject: () -> Void
  let onOpenNeedsYou: (String?) -> Void
  let onOpenThread: (String) -> Void

  private var statusColor: Color {
    switch item.status {
    case .needsYou: return appearance.caution
    case .blocked: return appearance.alert
    case .working: return appearance.accent
    case .waitingCI: return Color.blue
    case .quiet: return appearance.muted
    }
  }

  private var borderTint: Color {
    switch item.status {
    case .needsYou: return appearance.caution.opacity(0.32)
    case .blocked: return appearance.alert.opacity(0.32)
    case .working: return appearance.accent.opacity(0.24)
    case .waitingCI, .quiet: return appearance.edge
    }
  }

  private func priorityColor(_ tag: String) -> Color {
    switch tag {
    case "ASAP", "P0", "URGENT", "CRITICAL": return appearance.alert
    case "HIGH", "P1": return appearance.caution
    default: return appearance.inkSecondary
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 11) {
      // 1. Header row: Name, Pin, Priority, Repo, Live Status Pill
      HStack(alignment: .center, spacing: 8) {
        Button(action: onOpenProject) {
          HStack(spacing: 6) {
            Text("#")
              .font(.system(size: 13, weight: .medium, design: .monospaced))
              .foregroundStyle(appearance.muted)
            Text(item.name)
              .font(.system(size: 14.5, weight: .semibold))
              .foregroundStyle(appearance.ink)
              .lineLimit(1)
          }
        }
        .buttonStyle(.plain)
        .help("Open #\(item.name)")

        if item.isPinned {
          Image(systemName: "pin.fill")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(appearance.accent)
            .help("Pinned project")
        }

        if let tag = item.normalizedPriorityTag {
          let pColor = priorityColor(tag)
          Text(tag)
            .font(.system(size: 10, weight: .bold, design: .monospaced))
            .foregroundStyle(pColor)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(pColor.opacity(0.14), in: Capsule())
            .overlay(Capsule().strokeBorder(pColor.opacity(0.3), lineWidth: 0.5))
        }

        if let repo = item.repo, !repo.isEmpty {
          Text(repo)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
            .truncationMode(.middle)
        }

        Spacer(minLength: 8)

        HStack(spacing: 5) {
          Image(systemName: item.status.symbolName)
            .font(.system(size: 10, weight: .semibold))
          Text(item.status.label)
            .font(.system(size: 11, weight: .semibold))
        }
        .foregroundStyle(statusColor)
        .padding(.horizontal, 9)
        .padding(.vertical, 3.5)
        .background(statusColor.opacity(0.13), in: Capsule())
        .overlay(Capsule().strokeBorder(statusColor.opacity(0.32), lineWidth: 0.5))
      }

      // 2. Headline / current status line
      if let headline = item.headline, !headline.isEmpty {
        Text(headline)
          .font(WorkspaceTheme.Typography.body)
          .foregroundStyle(appearance.inkSecondary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
      }

      // 3. Live Metric Pills
      ProjectsBoardPillFlow(spacing: 6, lineSpacing: 6) {
        if item.runningCount > 0 {
          metricPill(
            text: "\(item.runningCount) running",
            icon: "bolt.fill",
            tint: appearance.accent
          )
        }
        if item.waitingCICount > 0 {
          metricPill(
            text: "\(item.waitingCICount) waiting CI",
            icon: "clock.arrow.circlepath",
            tint: Color.blue
          )
        }
        if item.totalNeedsYou > 0 {
          metricPill(
            text: "\(item.totalNeedsYou) needs you",
            icon: "exclamationmark.circle.fill",
            tint: appearance.caution
          )
        }
        if item.stalledCount > 0 {
          metricPill(
            text: "\(item.stalledCount) blocked",
            icon: "exclamationmark.octagon",
            tint: appearance.alert
          )
        }
        if !item.openPRs.isEmpty {
          metricPill(
            text: "\(item.openPRs.count) PR\(item.openPRs.count == 1 ? "" : "s")",
            icon: "arrow.triangle.pull",
            tint: appearance.inkSecondary
          )
        }
        if item.totalThreads > 0 {
          metricPill(
            text: "\(item.totalThreads) chat\(item.totalThreads == 1 ? "" : "s")",
            icon: "bubble.left.and.bubble.right",
            tint: appearance.muted
          )
        } else {
          metricPill(
            text: "No live chats",
            icon: "moon.zzz",
            tint: appearance.muted
          )
        }
      }

      // 4. Pending Decisions inline preview
      if !item.openQuestions.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 5) {
            Image(systemName: "exclamationmark.circle.fill")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(appearance.caution)
            Text("Pending Decisions")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(appearance.caution)
          }

          ForEach(Array(item.openQuestions.prefix(3))) { q in
            Button {
              onOpenNeedsYou(q.id)
            } label: {
              HStack(spacing: 7) {
                Text(q.title)
                  .font(.system(size: 12.2, weight: .medium))
                  .foregroundStyle(appearance.ink)
                  .lineLimit(1)
                  .truncationMode(.tail)
                Spacer(minLength: 6)
                if let prRef = q.prRef, !prRef.isEmpty {
                  Text(prRef)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(appearance.muted)
                    .lineLimit(1)
                }
                Image(systemName: "chevron.right")
                  .font(.system(size: 9.5, weight: .semibold))
                  .foregroundStyle(appearance.muted)
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 5)
              .background(appearance.elevated.opacity(0.8), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
              .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .help("Open decision in Needs You")
          }

          if item.openQuestions.count > 3 {
            Button {
              onOpenNeedsYou(nil)
            } label: {
              Text("+ \(item.openQuestions.count - 3) more waiting in Needs You")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(appearance.caution)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(10)
        .background(appearance.caution.opacity(0.07), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .strokeBorder(appearance.caution.opacity(0.22), lineWidth: 0.5)
        )
      }

      // 5. Open PRs & Active Work inline preview
      if !item.openPRs.isEmpty || !item.activeWork.isEmpty {
        VStack(alignment: .leading, spacing: 8) {
          if !item.openPRs.isEmpty {
            ProjectsBoardPillFlow(spacing: 6, lineSpacing: 6) {
              ForEach(Array(item.openPRs.prefix(6))) { pr in
                prPill(pr)
              }
            }
          }

          if !item.activeWork.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
              ForEach(Array(item.activeWork.prefix(2))) { aw in
                activeWorkRow(aw)
              }
            }
          }
        }
      }

      // 6. Quick Actions footer
      HStack(spacing: 8) {
        Button(action: onOpenProject) {
          HStack(spacing: 5) {
            Text("Open #\(item.name)")
              .font(.system(size: 11.5, weight: .semibold))
            Image(systemName: "arrow.right")
              .font(.system(size: 10, weight: .semibold))
          }
          .foregroundStyle(appearance.ink)
          .padding(.horizontal, 10)
          .padding(.vertical, 5)
          .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
              .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
          )
          .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)

        if item.totalNeedsYou > 0 {
          Button {
            onOpenNeedsYou(item.openQuestions.first?.id)
          } label: {
            HStack(spacing: 5) {
              Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 10.5))
              Text("Needs You (\(item.totalNeedsYou))")
                .font(.system(size: 11.5, weight: .semibold))
            }
            .foregroundStyle(appearance.caution)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(appearance.caution.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(appearance.caution.opacity(0.32), lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
          }
          .buttonStyle(.plain)
        }

        if let activeThread = item.threads.first(where: { $0.state.lowercased() == "running" }) ?? item.threads.first {
          Button {
            onOpenThread(activeThread.key)
          } label: {
            HStack(spacing: 5) {
              Image(systemName: "terminal")
                .font(.system(size: 10))
              Text(activeThread.title)
                .font(.system(size: 11.5))
                .lineLimit(1)
                .truncationMode(.tail)
            }
            .foregroundStyle(appearance.inkSecondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(maxWidth: 240, alignment: .leading)
            .background(appearance.elevated, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(appearance.edge, lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
          }
          .buttonStyle(.plain)
          .help("Jump to agent chat: \(activeThread.title)")
        }

        Spacer(minLength: 4)

        if let age = FleetConsumer.age(item.latestActivityAt) {
          Text(age == "now" ? "Active now" : "Updated \(age) ago")
            .font(.system(size: 11).monospacedDigit())
            .foregroundStyle(appearance.muted)
        }
      }
      .padding(.top, 2)
    }
    .padding(14)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(borderTint, lineWidth: item.status == .needsYou || item.status == .blocked ? 0.85 : 0.5)
    )
  }

  private func metricPill(text: String, icon: String, tint: Color) -> some View {
    HStack(spacing: 4) {
      Image(systemName: icon)
        .font(.system(size: 9.5, weight: .semibold))
        .foregroundStyle(tint)
      Text(text)
        .font(.system(size: 11, weight: .medium).monospacedDigit())
        .foregroundStyle(appearance.inkSecondary)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 3.5)
    .background(appearance.elevated, in: Capsule())
    .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
  }

  private func ciTint(_ state: String?) -> Color? {
    guard let s = state?.lowercased() else { return nil }
    if s.contains("success") || s.contains("pass") || s == "green" { return appearance.accent }
    if s.contains("fail") || s.contains("error") || s == "red" { return appearance.alert }
    if s.contains("pend") || s.contains("run") || s.contains("queue") { return Color.blue }
    return nil
  }

  @ViewBuilder
  private func prPill(_ pr: FleetPortfolioPR) -> some View {
    let pillContent = HStack(spacing: 5) {
      Image(systemName: "arrow.triangle.pull")
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(appearance.inkSecondary)
      Text(pr.shortRef)
        .font(.system(size: 11, weight: .medium, design: .monospaced))
        .foregroundStyle(appearance.ink)
      if let ciColor = ciTint(pr.ciState) {
        Circle()
          .fill(ciColor)
          .frame(width: 6, height: 6)
      }
      if pr.githubURL != nil {
        Image(systemName: "arrow.up.right")
          .font(.system(size: 8.5, weight: .semibold))
          .foregroundStyle(appearance.muted)
      }
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 4)
    .background(appearance.elevated, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 6, style: .continuous)
        .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
    )

    if let url = pr.githubURL {
      Button {
        NSWorkspace.shared.open(url)
      } label: {
        pillContent
          .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
      }
      .buttonStyle(.plain)
      .help(pr.title.map { "\(pr.ref) — \($0) (Open on GitHub)" } ?? "Open \(pr.ref) on GitHub")
    } else {
      pillContent
        .help(pr.title ?? pr.ref)
    }
  }

  @ViewBuilder
  private func activeWorkRow(_ aw: FleetPortfolioActiveWork) -> some View {
    let content = VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 6) {
        Image(systemName: "target")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(appearance.accent)
        Text(aw.goal)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(appearance.ink)
          .lineLimit(2)
        Spacer(minLength: 4)
        if let prRef = aw.prRef, !prRef.isEmpty {
          Text(prRef)
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(appearance.muted)
        }
      }
      if let next = aw.nextAction?.trimmingCharacters(in: .whitespacesAndNewlines), !next.isEmpty {
        HStack(spacing: 5) {
          Image(systemName: "arrow.turn.down.right")
            .font(.system(size: 9.5))
            .foregroundStyle(appearance.muted)
          Text(next)
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
            .lineLimit(2)
        }
        .padding(.leading, 16)
      }
    }
    .padding(.horizontal, 9)
    .padding(.vertical, 6)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.elevated.opacity(0.65), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 7, style: .continuous)
        .strokeBorder(appearance.edge, lineWidth: 0.5)
    )

    if let ownerKey = aw.ownerThreadKey, !ownerKey.isEmpty {
      Button {
        onOpenThread(ownerKey)
      } label: {
        content
          .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
      }
      .buttonStyle(.plain)
      .help("Open owning agent session for this goal")
    } else {
      content
    }
  }
}

// MARK: - Wrapping Pill Layout

private struct ProjectsBoardPillFlow: Layout {
  var spacing: CGFloat = 6
  var lineSpacing: CGFloat = 6

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let maxWidth = proposal.width ?? .infinity
    var x: CGFloat = 0
    var y: CGFloat = 0
    var rowHeight: CGFloat = 0
    var usedWidth: CGFloat = 0

    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      if x > 0 && x + size.width > maxWidth {
        x = 0
        y += rowHeight + lineSpacing
        rowHeight = 0
      }
      x += size.width + spacing
      usedWidth = max(usedWidth, min(x - spacing, maxWidth))
      rowHeight = max(rowHeight, size.height)
    }
    return CGSize(width: usedWidth, height: y + rowHeight)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var x = bounds.minX
    var y = bounds.minY
    var rowHeight: CGFloat = 0

    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      if x > bounds.minX && x + size.width > bounds.maxX {
        x = bounds.minX
        y += rowHeight + lineSpacing
        rowHeight = 0
      }
      subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
      x += size.width + spacing
      rowHeight = max(rowHeight, size.height)
    }
  }
}
