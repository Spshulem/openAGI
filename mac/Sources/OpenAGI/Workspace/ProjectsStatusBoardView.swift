import AppKit
import SupervisorChannelsKit
import SwiftUI

// MARK: - Projects Status Board 4-Stage Models & Pure Merge Logic

/// Spencer's 4-stage honest project lifecycle model:
/// - `waitingOnYou`: genuine open decisions, unmuted orphaned needs-human, or escalated owner blockers
/// - `movingForward`: agents actively executing, CI checks running, Supervisor auto-recovering, or active agent work
/// - `idle` ("Quiet"): no active agents, no open questions, no owner blockers, not yet marked 100% done
/// - `done`: when `approvedDone == true` (or Hub explicitly marks done with no open items)
enum ProjectBoardStage: String, CaseIterable, Equatable, Sendable {
  case waitingOnYou = "waiting_on_you"
  case movingForward = "moving_forward"
  case idle = "idle"
  case done = "done"

  var label: String {
    switch self {
    case .waitingOnYou: return "Waiting on You"
    case .movingForward: return "Moving Forward"
    case .idle: return "Quiet"
    case .done: return "100% Done"
    }
  }

  var shortLabel: String {
    switch self {
    case .waitingOnYou: return "Waiting on You"
    case .movingForward: return "Moving Forward"
    case .idle: return "Quiet"
    case .done: return "100% Done"
    }
  }

  var symbolName: String {
    switch self {
    case .waitingOnYou: return "exclamationmark.circle.fill"
    case .movingForward: return "bolt.fill"
    case .idle: return "moon.zzz.fill"
    case .done: return "checkmark.circle.fill"
    }
  }

  /// Higher number = higher urgency when sorting rows within a tier.
  var urgencyRank: Int {
    switch self {
    case .waitingOnYou: return 4
    case .movingForward: return 3
    case .idle: return 2
    case .done: return 1
    }
  }

  static func fromHubStage(_ raw: String?) -> ProjectBoardStage? {
    guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !normalized.isEmpty else {
      return nil
    }
    switch normalized {
    case "waiting_on_you", "waiting-on-you", "waitingonyou",
         "needs_you", "needs-you", "needsyou", "attention", "needs_decision",
         "owner_blocker", "owner-blocker",
         "blocked", "error", "red", "failed", "infra-blocked":
      return .waitingOnYou
    case "moving_forward", "moving-forward", "movingforward",
         "working", "running", "active", "in_progress", "in-progress",
         "waiting_ci", "waiting-ci", "waitingci", "ci",
         "agent_work", "agent-work", "pr_not_ready", "pr-not-ready",
         "auto_retrying", "auto_recovering", "switching_model":
      return .movingForward
    case "idle", "quiet", "paused", "inactive", "sleeping":
      return .idle
    case "done", "100_done", "100-done", "approved_done", "approved-done", "completed":
      return .done
    default:
      return nil
    }
  }
}

enum ProjectsBoardFilter: String, CaseIterable, Identifiable, Equatable, Sendable {
  case all
  case pinned
  case waitingOnYou
  case movingForward
  case waitingCI
  case idle
  case done

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return "All"
    case .pinned: return "Pinned"
    case .waitingOnYou: return "Waiting on You"
    case .movingForward: return "Moving Forward"
    case .waitingCI: return "Waiting CI"
    case .idle: return "Quiet"
    case .done: return "100% Done"
    }
  }
}

struct ProjectBoardItem: Equatable, Identifiable, Sendable {
  let id: String
  let name: String
  let repo: String?
  let isPinned: Bool
  let approvedDone: Bool
  let stage: ProjectBoardStage
  let stageReason: String
  let headline: String?
  let goal: String?
  let hasExplicitGoal: Bool
  let matchers: [String]
  let latestActivityAt: String?
  let runningCount: Int
  let waitingCICount: Int
  let needsYouCount: Int
  let orphanedNeedsHumanCount: Int
  let blockedCount: Int
  let totalThreads: Int
  let activeWorkCount: Int
  let openQuestions: [FleetPortfolioQuestion]
  let blockedItems: [FleetPortfolioBlockedItem]
  let waitingCiItems: [FleetPortfolioWaitingCIItem]
  let activeWork: [FleetPortfolioActiveWork]
  let openPRs: [FleetPortfolioPR]
  let threads: [FleetPortfolioThread]
  let charter: FleetProjectCharter?

  var totalNeedsYou: Int {
    max(needsYouCount + orphanedNeedsHumanCount, openQuestions.count)
  }

  var hasWaitingCI: Bool {
    if waitingCICount > 0 || !waitingCiItems.isEmpty { return true }
    return openPRs.contains { Self.isPendingCIState($0.ciState) }
  }

  static func isPendingCIState(_ state: String?) -> Bool {
    guard let s = state?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !s.isEmpty else {
      return false
    }
    return s.contains("pend") || s.contains("run") || s.contains("queue") || s.contains("progress") || s == "waiting"
  }

  static func isFailingCIState(_ state: String?) -> Bool {
    guard let s = state?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !s.isEmpty else {
      return false
    }
    return s.contains("fail") || s.contains("error") || s == "red"
  }

  /// Concise compact counts string for 1-line rows, e.g. `"2 decisions · 1 blocked · 3 running"`.
  var compactCountsSummary: String {
    var parts: [String] = []
    if totalNeedsYou > 0 {
      parts.append("\(totalNeedsYou) decision\(totalNeedsYou == 1 ? "" : "s")")
    }
    if blockedCount > 0 {
      parts.append("\(blockedCount) blocked")
    }
    if runningCount > 0 {
      parts.append("\(runningCount) running")
    }
    if waitingCICount > 0 {
      parts.append("\(waitingCICount) CI")
    } else if !openPRs.isEmpty && parts.count < 2 {
      parts.append("\(openPRs.count) PR\(openPRs.count == 1 ? "" : "s")")
    }
    if parts.isEmpty {
      if approvedDone && stage == .done { return "Approved done" }
      if totalThreads > 0 { return "\(totalThreads) chat\(totalThreads == 1 ? "" : "s")" }
      if stage == .idle { return "Quiet" }
      return "No active agent"
    }
    return parts.prefix(3).joined(separator: " · ")
  }

  func matches(filter: ProjectsBoardFilter) -> Bool {
    switch filter {
    case .all:
      return true
    case .pinned:
      return isPinned
    case .waitingOnYou:
      return stage == .waitingOnYou
    case .movingForward:
      return stage == .movingForward
    case .waitingCI:
      return hasWaitingCI
    case .idle:
      return stage == .idle
    case .done:
      return stage == .done
    }
  }

  func matches(searchQuery rawQuery: String) -> Bool {
    let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return true }
    if name.lowercased().contains(query) { return true }
    if id.lowercased().contains(query) { return true }
    if stageReason.lowercased().contains(query) { return true }
    if let repo, repo.lowercased().contains(query) { return true }
    if let headline, headline.lowercased().contains(query) { return true }
    if let goal, goal.lowercased().contains(query) { return true }
    if matchers.contains(where: { $0.lowercased().contains(query) }) { return true }
    if let charter {
      if let obj = charter.objective, obj.lowercased().contains(query) { return true }
      if let strat = charter.strategy, strat.lowercased().contains(query) { return true }
      if charter.metrics.contains(where: { $0.lowercased().contains(query) }) { return true }
      if charter.successCriteria.contains(where: { $0.lowercased().contains(query) }) { return true }
    }
    if openPRs.contains(where: { pr in
      pr.ref.lowercased().contains(query)
        || (pr.title?.lowercased().contains(query) ?? false)
    }) { return true }
    if blockedItems.contains(where: { b in
      b.title.lowercased().contains(query)
        || (b.reason?.lowercased().contains(query) ?? false)
        || (b.blockerDetail?.lowercased().contains(query) ?? false)
        || (b.goal?.lowercased().contains(query) ?? false)
        || (b.supervisorTried?.lowercased().contains(query) ?? false)
        || (b.prRef?.lowercased().contains(query) ?? false)
    }) { return true }
    if waitingCiItems.contains(where: { ci in
      ci.title.lowercased().contains(query)
        || (ci.prRef?.lowercased().contains(query) ?? false)
    }) { return true }
    if activeWork.contains(where: { aw in
      aw.goal.lowercased().contains(query)
        || (aw.nextAction?.lowercased().contains(query) ?? false)
        || (aw.prRef?.lowercased().contains(query) ?? false)
    }) { return true }
    if openQuestions.contains(where: { q in
      q.title.lowercased().contains(query)
        || (q.goal?.lowercased().contains(query) ?? false)
        || (q.body?.lowercased().contains(query) ?? false)
        || (q.recommendation?.lowercased().contains(query) ?? false)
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
  let waitingOnYouProjects: Int
  let movingForwardProjects: Int
  let idleProjects: Int
  let doneProjects: Int
  let blockedCount: Int
  let isUsingPortfolioAPI: Bool
  let snapshotAt: String?
  let briefPrompt: String?
  let shippedLast24hCount: Int?
  let autoUnblockingCount: Int?
  let missingGoalCount: Int?

  init(
    pinnedProjects: Int,
    activeProjects: Int,
    totalProjects: Int,
    runningAgents: Int,
    waitingCI: Int,
    needsYouDecisions: Int,
    waitingOnYouProjects: Int,
    movingForwardProjects: Int,
    idleProjects: Int,
    doneProjects: Int,
    blockedCount: Int,
    isUsingPortfolioAPI: Bool,
    snapshotAt: String?,
    briefPrompt: String? = nil,
    shippedLast24hCount: Int? = nil,
    autoUnblockingCount: Int? = nil,
    missingGoalCount: Int? = nil
  ) {
    self.pinnedProjects = pinnedProjects
    self.activeProjects = activeProjects
    self.totalProjects = totalProjects
    self.runningAgents = runningAgents
    self.waitingCI = waitingCI
    self.needsYouDecisions = needsYouDecisions
    self.waitingOnYouProjects = waitingOnYouProjects
    self.movingForwardProjects = movingForwardProjects
    self.idleProjects = idleProjects
    self.doneProjects = doneProjects
    self.blockedCount = blockedCount
    self.isUsingPortfolioAPI = isUsingPortfolioAPI
    self.snapshotAt = snapshotAt
    self.briefPrompt = briefPrompt
    self.shippedLast24hCount = shippedLast24hCount
    self.autoUnblockingCount = autoUnblockingCount
    self.missingGoalCount = missingGoalCount
  }

  static let empty = ProjectsBoardSummary(
    pinnedProjects: 0,
    activeProjects: 0,
    totalProjects: 0,
    runningAgents: 0,
    waitingCI: 0,
    needsYouDecisions: 0,
    waitingOnYouProjects: 0,
    movingForwardProjects: 0,
    idleProjects: 0,
    doneProjects: 0,
    blockedCount: 0,
    isUsingPortfolioAPI: false,
    snapshotAt: nil
  )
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

  /// Derives Spencer's honest 4-stage lifecycle for a project:
  /// - `.waitingOnYou`: ONLY when there is a real open Needs You question, unmuted orphaned needs-human, or non-auto-retrying owner blocker.
  /// - `.movingForward`: ONLY when agents are running, CI checks are running, Supervisor is auto-recovering, or active agent work is in flight (or explicit Hub `.movingForward`).
  /// - `.idle` ("Quiet"): no active agents, no open questions, no owner blockers, and not marked done (even if stale open PRs or tracked backlog work exist).
  /// - `.done`: when `approvedDone == true` (or Hub explicitly marks done with no open items and `approvedDoneExplicit != false`).
  static func isGenericBlockerReason(_ text: String) -> Bool {
    let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !lower.isEmpty else { return true }
    let exactGeneric: Set<String> = [
      "agent asks: decision",
      "agent asks: approval",
      "agent asks: permission",
      "agent asks: structured question",
      "agent asks: question card",
      "blocked on a permission prompt",
      "needs human",
      "needs-human",
      "blocked",
      "decision"
    ]
    if exactGeneric.contains(lower) { return true }
    if lower.hasPrefix("blocked: agent asks:") { return true }
    if lower.hasPrefix("agent asks: ") && lower.count <= 32 { return true }
    return false
  }

  static func isIdleOrStalledReason(_ text: String?) -> Bool {
    guard let lower = text?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !lower.isEmpty else {
      return false
    }
    return lower.hasPrefix("idle ")
      || lower.hasPrefix("idle(")
      || lower.hasPrefix("idle—")
      || lower.hasPrefix("idle —")
      || lower.hasPrefix("stalled ")
      || lower.hasPrefix("stalled:")
  }

  static func deriveStage(
    hubStage: String?,
    approvedDone: Bool,
    approvedDoneExplicit: Bool? = nil,
    isPinned: Bool,
    needsYou: Int,
    orphanedNeedsHuman: Int,
    openQuestionsCount: Int,
    blockedCount: Int,
    autoRecoveringCount: Int = 0,
    agentWorkCount: Int = 0,
    running: Int,
    waitingCI: Int,
    hasOpenPRs: Bool,
    activeWorkCount: Int,
    explicitReason: String? = nil
  ) -> ProjectBoardStage {
    if needsYou > 0 || orphanedNeedsHuman > 0 || openQuestionsCount > 0 {
      return .waitingOnYou
    }
    if blockedCount > 0 {
      return .waitingOnYou
    }
    if running > 0 || waitingCI > 0 || autoRecoveringCount > 0 {
      return .movingForward
    }
    if isIdleOrStalledReason(explicitReason) {
      return .idle
    }
    if agentWorkCount > 0 {
      return .movingForward
    }
    if approvedDone {
      return .done
    }
    if let explicit = ProjectBoardStage.fromHubStage(hubStage) {
      switch explicit {
      case .movingForward:
        return isIdleOrStalledReason(explicitReason) ? .idle : .movingForward
      case .done:
        return approvedDoneExplicit == false ? .idle : .done
      case .idle:
        return .idle
      case .waitingOnYou:
        // Never force an idle/quiet project with 0 open questions and 0 owner blockers into Waiting on You.
        return .idle
      }
    }
    return .idle
  }

  private static func isLegacyQuietDirectionReason(_ text: String) -> Bool {
    let lower = text.lowercased()
    return lower.contains("needs direction") || lower.contains("confirm 100% done") || lower.hasPrefix("no active agent")
  }

  /// Detects generic count-only Hub stage reasons (e.g. `"2 decisions waiting on you"`,
  /// `"1 blocked session needs unblocking"`, `"1 running · 1 waiting on CI"`) so collapsed
  /// project rows can display the actual top decision title, concrete blocker detail, or active goal instead.
  static func isGenericHubCountReason(_ text: String) -> Bool {
    let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !lower.isEmpty else { return false }
    if lower.range(of: #"^\d+\s+decisions?\s+waiting\s+on\s+you$"#, options: .regularExpression) != nil {
      return true
    }
    if lower.range(of: #"^\d+\s+blocked\s+sessions?\s+needs?\s+unblocking$"#, options: .regularExpression) != nil {
      return true
    }
    if lower.range(of: #"^\d+\s+blockers?\s+needs?\s+attention$"#, options: .regularExpression) != nil {
      return true
    }
    let segments = lower.components(separatedBy: "·").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    guard !segments.isEmpty else { return false }
    let segmentPattern = #"^\d+\s+(running|waiting\s+on\s+ci|agent\s+work|auto-recovering|auto\s+recovering|agents?\s+actively\s+running|checks?\s+waiting\s+on\s+ci|ci|prs?|blocked|decisions?)$"#
    return segments.allSatisfy { !$0.isEmpty && $0.range(of: segmentPattern, options: .regularExpression) != nil }
  }

  static func synthesizeStageReason(
    explicitReason: String?,
    stage: ProjectBoardStage,
    isPinned: Bool,
    approvedDone: Bool,
    openQuestions: [FleetPortfolioQuestion],
    blockedItems: [FleetPortfolioBlockedItem],
    waitingCiItems: [FleetPortfolioWaitingCIItem],
    openPRs: [FleetPortfolioPR],
    activeWork: [FleetPortfolioActiveWork],
    threads: [FleetPortfolioThread],
    runningCount: Int,
    waitingCICount: Int,
    blockedCount: Int,
    headline: String?
  ) -> String {
    let cleanedExplicit = cleaned(explicitReason)
    let isSpecificExplicit: Bool = {
      guard let text = cleanedExplicit else { return false }
      if isLegacyQuietDirectionReason(text) { return false }
      if isGenericHubCountReason(text) { return false }
      if isGenericBlockerReason(text) { return false }
      if stage == .movingForward && text.lowercased().hasPrefix("quiet") { return false }
      return true
    }()

    if stage == .idle {
      if isSpecificExplicit, let text = cleanedExplicit {
        return text
      }
      if !openPRs.isEmpty {
        return "Idle — \(openPRs.count) open PR\(openPRs.count == 1 ? "" : "s"), no active agent"
      }
      return "Quiet — no active work or pending decisions"
    }
    if isSpecificExplicit, let text = cleanedExplicit {
      return text
    }
    if let firstQ = openQuestions.first {
      return firstQ.title
    }
    if let firstOwnerBlock = blockedItems.first(where: { !$0.isAutoRecovering }) {
      let candidateDetail = cleaned(firstOwnerBlock.blockerDetail)
      let candidateReason = cleaned(firstOwnerBlock.reason)
      let detail: String
      if let d = candidateDetail, !isGenericBlockerReason(d) {
        detail = d
      } else if let r = candidateReason, !isGenericBlockerReason(r) {
        detail = r
      } else {
        detail = firstOwnerBlock.title
      }
      return "Blocked: \(detail)"
    }
    if runningCount > 0 {
      let goalTitle: String? = activeWork.compactMap { cleaned($0.goal) }.first
      let runningTitle: String? = threads.first(where: { FleetLiveCount.isRunningState($0.state) })?.title
      if let detail = goalTitle ?? runningTitle {
        return detail
      }
    }
    if let firstAuto = blockedItems.first(where: \.isAutoRecovering) {
      let badge = firstAuto.autoRecoveryBadgeLabel ?? "Auto-recovering"
      let detail = cleaned(firstAuto.blockerDetail) ?? firstAuto.title
      return "\(badge) · \(detail)"
    }
    if let firstCI = waitingCiItems.first {
      if let ref = firstCI.shortPrRef {
        return "Waiting on CI · \(ref)"
      }
      return "Waiting on CI · \(firstCI.title)"
    }
    if let firstGoal = activeWork.compactMap({ cleaned($0.goal) }).first {
      return firstGoal
    }
    if stage == .done {
      return approvedDone ? "Approved 100% done" : "Done"
    }
    if let firstPR = openPRs.first {
      return "Open PR · \(firstPR.shortRef)"
    }
    if let h = cleaned(headline), !h.lowercased().hasPrefix("quiet"), !isGenericHubCountReason(h) {
      return h
    }
    if let fallbackExplicit = cleanedExplicit,
       !isLegacyQuietDirectionReason(fallbackExplicit),
       !(stage == .movingForward && fallbackExplicit.lowercased().hasPrefix("quiet")) {
      return fallbackExplicit
    }
    if blockedCount > 0 {
      return "\(blockedCount) blocker\(blockedCount == 1 ? "" : "s") need attention"
    }
    if runningCount > 0 {
      return "\(runningCount) agent\(runningCount == 1 ? "" : "s") actively running"
    }
    if waitingCICount > 0 {
      return "\(waitingCICount) check\(waitingCICount == 1 ? "" : "s") waiting on CI"
    }
    if stage == .movingForward {
      return "Moving forward"
    }
    return "Quiet — no active work or pending decisions"
  }

  /// Collects concrete real blockers from Hub `blockedItems`, real blocked threads
  /// (`infra-blocked`, `error`, `failed`, `blocked`, or `health == "red"`), and failing PR CI.
  /// NEVER includes historical `idle-no-pr` or `stopped` chats!
  private static func collectBlockedItems(
    explicit: [FleetPortfolioBlockedItem]?,
    portfolioThreads: [FleetPortfolioThread],
    liveThreads: [FleetThread],
    openPRs: [FleetPortfolioPR]
  ) -> [FleetPortfolioBlockedItem] {
    var byId: [String: FleetPortfolioBlockedItem] = [:]
    var order: [String] = []

    func add(_ item: FleetPortfolioBlockedItem) {
      let key = (item.threadKey ?? item.id).lowercased()
      if byId[key] == nil {
        byId[key] = item
        order.append(key)
      }
    }

    for item in explicit ?? [] {
      add(item)
    }

    if order.isEmpty && explicit == nil {
      for t in liveThreads where FleetLiveCount.isBlockedState(t.state) || t.health?.lowercased() == "red" {
        let reasonText = cleaned(t.decision?.reason) ?? "Session \(t.state ?? "blocked")"
        add(FleetPortfolioBlockedItem(
          id: t.key,
          threadKey: t.key,
          title: t.name,
          reason: reasonText,
          recommendedAction: nil,
          prRef: t.pr?.ref ?? t.prRef,
          prUrl: t.pr?.url ?? t.prURL,
          state: t.state,
          updatedAt: t.lastActivityAt ?? t.lastAgentAt
        ))
      }
      for t in portfolioThreads where FleetLiveCount.isBlockedState(t.state) {
        add(FleetPortfolioBlockedItem(
          id: t.key,
          threadKey: t.key,
          title: t.title,
          reason: cleaned(t.reason) ?? "Session \(t.state)",
          recommendedAction: nil,
          prRef: t.prRef,
          prUrl: t.prUrl,
          state: t.state,
          updatedAt: t.lastActivityAt
        ))
      }
      for pr in openPRs where ProjectBoardItem.isFailingCIState(pr.ciState) {
        add(FleetPortfolioBlockedItem(
          id: "pr:\(pr.ref.lowercased())",
          threadKey: pr.threadKey,
          title: pr.title ?? pr.shortRef,
          reason: "CI failing on \(pr.shortRef)",
          recommendedAction: "Inspect failing CI check",
          prRef: pr.ref,
          prUrl: pr.url,
          state: "ci-failed",
          updatedAt: nil
        ))
      }
    }

    return order.compactMap { byId[$0] }
  }

  /// Collects concrete Waiting-on-CI items from Hub `waitingCiItems`, `waiting-ci` threads,
  /// and open PRs with pending/running CI.
  private static func collectWaitingCIItems(
    explicit: [FleetPortfolioWaitingCIItem]?,
    portfolioThreads: [FleetPortfolioThread],
    liveThreads: [FleetThread],
    openPRs: [FleetPortfolioPR]
  ) -> [FleetPortfolioWaitingCIItem] {
    var byKey: [String: FleetPortfolioWaitingCIItem] = [:]
    var order: [String] = []

    func add(_ item: FleetPortfolioWaitingCIItem) {
      let key = (item.prRef ?? item.threadKey ?? item.id).lowercased()
      if byKey[key] == nil {
        byKey[key] = item
        order.append(key)
      }
    }

    for item in explicit ?? [] {
      add(item)
    }

    for t in liveThreads where FleetLiveCount.isWaitingCIState(t.state) {
      add(FleetPortfolioWaitingCIItem(
        id: "ci:\(t.key)",
        threadKey: t.key,
        title: t.name,
        prRef: t.pr?.ref ?? t.prRef,
        prUrl: t.pr?.url ?? t.prURL,
        ciState: cleaned(t.pr?.ci?.state) ?? "PENDING",
        updatedAt: t.lastActivityAt ?? t.lastAgentAt
      ))
    }

    for t in portfolioThreads where FleetLiveCount.isWaitingCIState(t.state) {
      add(FleetPortfolioWaitingCIItem(
        id: "ci:\(t.key)",
        threadKey: t.key,
        title: t.title,
        prRef: t.prRef,
        prUrl: t.prUrl,
        ciState: "PENDING",
        updatedAt: t.lastActivityAt
      ))
    }

    for pr in openPRs where ProjectBoardItem.isPendingCIState(pr.ciState) {
      add(FleetPortfolioWaitingCIItem(
        id: "ci:pr:\(pr.ref.lowercased())",
        threadKey: pr.threadKey,
        title: pr.title ?? pr.shortRef,
        prRef: pr.ref,
        prUrl: pr.url,
        ciState: pr.ciState ?? "PENDING",
        updatedAt: nil
      ))
    }

    return order.compactMap { byKey[$0] }
  }

  static func build(
    portfolio: FleetPortfolioSnapshot?,
    hierarchyProjects: [FleetHierarchyProject],
    threads: [FleetThread],
    questions: [FleetQuestion],
    liveQuestionsAuthoritative: Bool = false,
    actedQuestionIDs: Set<String> = []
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

    // 3. Index actionable live questions by canonical project key (excluding `enriching` / `auto_handled`).
    let actionableQuestions = questions.filter {
      !$0.isHiddenCompiledLifecycle
        && SupervisorAttentionCounting.isVisibleCompiledCard(status: $0.compiledDecision?.status, needsYou: $0.needsYou)
        && !actedQuestionIDs.contains($0.id)
    }
    let hasAuthoritativeLiveQuestions = liveQuestionsAuthoritative || !actionableQuestions.isEmpty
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
      let hById = hierarchyByKey[idKey]
      let hByName = hierarchyByKey[nameKey]
      let hByRepo = repoKey.flatMap { hierarchyByKey[$0] }
      let matchedH = hById ?? hByName ?? hByRepo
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

      // Reconcile portfolio openQuestions & needsYou against live `fleet.questions`
      // so answering or dismissing a card in Needs You updates Projects on the same frame.
      let liveProjectQuestions = questionsByProjectKey[canonicalKey]
        ?? questionsByProjectKey[idKey]
        ?? questionsByProjectKey[nameKey]
        ?? []
      var seenQuestionIds = Set<String>()
      var enrichedQuestions: [FleetPortfolioQuestion] = []
      for pq in proj.openQuestions {
        guard !actedQuestionIDs.contains(pq.id) else { continue }
        if let live = questionById[pq.id] {
          guard seenQuestionIds.insert(pq.id).inserted else { continue }
          let resolvedTitle = cleaned(live.decisionHeadline) ?? pq.title
          enrichedQuestions.append(FleetPortfolioQuestion(
            id: pq.id,
            kind: pq.kind ?? live.kind,
            title: resolvedTitle,
            threadKey: pq.threadKey ?? live.threadKey,
            prRef: pq.prRef ?? live.prRef,
            createdAt: pq.createdAt ?? live.askedTime,
            body: pq.body ?? cleaned(live.body),
            goal: pq.goal,
            recommendation: pq.recommendation,
            options: pq.options ?? (live.tappableOptions.isEmpty ? nil : live.tappableOptions)
          ))
        } else if !hasAuthoritativeLiveQuestions {
          guard seenQuestionIds.insert(pq.id).inserted else { continue }
          enrichedQuestions.append(pq)
        }
      }
      for live in liveProjectQuestions {
        guard seenQuestionIds.insert(live.id).inserted else { continue }
        enrichedQuestions.append(FleetPortfolioQuestion(
          id: live.id,
          kind: live.kind,
          title: cleaned(live.decisionHeadline) ?? live.title,
          threadKey: live.threadKey,
          prRef: live.prRef,
          createdAt: live.askedTime,
          body: cleaned(live.body),
          goal: nil,
          recommendation: nil,
          options: live.tappableOptions.isEmpty ? nil : live.tappableOptions
        ))
      }

      let removedFromPortfolio = max(0, proj.openQuestions.count - proj.openQuestions.filter { seenQuestionIds.contains($0.id) }.count)
      let effectiveNeedsYou: Int = {
        if hasAuthoritativeLiveQuestions {
          return enrichedQuestions.count
        }
        return max(enrichedQuestions.count, max(0, proj.counts.needsYou - removedFromPortfolio))
      }()
      let clearedPortfolioQuestionsOnly = (proj.counts.needsYou > 0 || !proj.openQuestions.isEmpty) && effectiveNeedsYou == 0
      let effectiveHubStage: String? = {
        let raw = proj.stage ?? proj.status
        if clearedPortfolioQuestionsOnly,
           ProjectBoardStage.fromHubStage(raw) == .waitingOnYou {
          return nil
        }
        return raw
      }()

      let isPinned = proj.pinned ?? matchedH?.pinned ?? false
      let approvedDone = proj.approvedDone ?? matchedH?.approvedDone ?? false
      let repoFromProj = cleaned(proj.repo)
      let repoFromH = cleaned(matchedH?.repo)
      let repoFromThreads = liveThreads.compactMap { cleaned($0.repo) }.first
      let repo = repoFromProj ?? repoFromH ?? repoFromThreads
      let displayName = preferredDisplayName(matchedH?.name ?? "", proj.name)

      let blockedItems = collectBlockedItems(
        explicit: proj.blockedItems,
        portfolioThreads: proj.threads,
        liveThreads: liveThreads,
        openPRs: openPRs
      )
      // Real owner-blocked count ONLY (never historical `idle-no-pr` `stalled` counts,
      // and never items Supervisor is actively auto-recovering).
      let autoRecoveringCount = blockedItems.filter(\.isAutoRecovering).count
      let nonAutoBlockedCount = blockedItems.count - autoRecoveringCount
      let rawBlockedCount = proj.counts.blocked ?? blockedItems.count
      let realBlockedCount = blockedItems.isEmpty
        ? rawBlockedCount
        : max(nonAutoBlockedCount, max(0, rawBlockedCount - autoRecoveringCount))

      let waitingCiItems = collectWaitingCIItems(
        explicit: proj.waitingCiItems,
        portfolioThreads: proj.threads,
        liveThreads: liveThreads,
        openPRs: openPRs
      )
      let waitingCICount = max(proj.counts.waitingCi, waitingCiItems.count)

      let liveRunningForProject = liveThreads.filter { FleetLiveCount.isRunningState($0.state) }.count
      let effectiveRunning = liveThreads.isEmpty ? proj.counts.running : liveRunningForProject

      let agentWorkCount = max(proj.counts.agentWork ?? 0, proj.counts.prNotReady ?? 0)
      let stage = deriveStage(
        hubStage: effectiveHubStage,
        approvedDone: approvedDone,
        approvedDoneExplicit: proj.approvedDone ?? matchedH?.approvedDone,
        isPinned: isPinned,
        needsYou: effectiveNeedsYou,
        orphanedNeedsHuman: proj.counts.orphanedNeedsHuman,
        openQuestionsCount: enrichedQuestions.count,
        blockedCount: realBlockedCount,
        autoRecoveringCount: autoRecoveringCount,
        agentWorkCount: agentWorkCount,
        running: effectiveRunning,
        waitingCI: waitingCICount,
        hasOpenPRs: !openPRs.isEmpty,
        activeWorkCount: max(proj.counts.activeWork, proj.activeWork.count),
        explicitReason: proj.stageReason
      )

      let firstActiveGoal: String? = proj.activeWork.compactMap { cleaned($0.goal) }.first
      let firstRunningTitle: String? = proj.threads.first(where: { FleetLiveCount.isRunningState($0.state) })?.title
      let primaryHeadline: String? = cleaned(proj.headline) ?? cleaned(proj.monitoringHeadline) ?? firstActiveGoal
      let goalHeadline: String? = cleaned(proj.goal) ?? cleaned(matchedH?.goal)
      let threadHeadline: String? = enrichedQuestions.first?.title ?? firstRunningTitle ?? proj.threads.first?.title
      let headline: String? = primaryHeadline ?? goalHeadline ?? threadHeadline

      let stageReason = synthesizeStageReason(
        explicitReason: proj.stageReason,
        stage: stage,
        isPinned: isPinned,
        approvedDone: approvedDone,
        openQuestions: enrichedQuestions,
        blockedItems: blockedItems,
        waitingCiItems: waitingCiItems,
        openPRs: openPRs,
        activeWork: proj.activeWork,
        threads: proj.threads,
        runningCount: effectiveRunning,
        waitingCICount: waitingCICount,
        blockedCount: realBlockedCount,
        headline: headline
      )

      let latestFromProj = cleaned(proj.latestActivityAt)
      let latestFromThreads = liveThreads.compactMap(\.lastActivityAt).max()
      let resolvedGoal = cleaned(proj.goal) ?? cleaned(matchedH?.goal) ?? cleaned(proj.charter?.objective)
      let resolvedHasExplicitGoal = proj.hasExplicitGoal ?? (resolvedGoal != nil)
      let resolvedMatchers = (proj.matchers ?? []).compactMap { cleaned($0) }
      let item = ProjectBoardItem(
        id: canonicalKey,
        name: displayName,
        repo: repo,
        isPinned: isPinned,
        approvedDone: approvedDone,
        stage: stage,
        stageReason: stageReason,
        headline: headline,
        goal: resolvedGoal,
        hasExplicitGoal: resolvedHasExplicitGoal,
        matchers: resolvedMatchers,
        latestActivityAt: latestFromProj ?? latestFromThreads,
        runningCount: effectiveRunning,
        waitingCICount: waitingCICount,
        needsYouCount: effectiveNeedsYou,
        orphanedNeedsHumanCount: proj.counts.orphanedNeedsHuman,
        blockedCount: realBlockedCount,
        totalThreads: max(proj.counts.total, proj.threads.count),
        activeWorkCount: max(proj.counts.activeWork, proj.activeWork.count),
        openQuestions: enrichedQuestions,
        blockedItems: blockedItems,
        waitingCiItems: waitingCiItems,
        activeWork: proj.activeWork,
        openPRs: openPRs,
        threads: proj.threads,
        charter: proj.charter
      )
      itemsByKey[canonicalKey] = item
    }

    // 5. Merge remaining hierarchy projects (ALWAYS include every pinned project even with 0 live threads).
    for hp in hierarchyProjects {
      let idKey = normalizeKey(hp.id)
      let nameKey = normalizeKey(hp.name)
      if matchedHierarchyKeys.contains(idKey) || matchedHierarchyKeys.contains(nameKey) || itemsByKey[nameKey] != nil || itemsByKey[idKey] != nil {
        continue
      }
      let threadsByName = threadsByProjectKey[nameKey]
      let threadsById = threadsByProjectKey[idKey]
      let threadsByRepo = repoLeaf(hp.repo).flatMap { threadsByProjectKey[normalizeKey($0)] }
      let liveThreads = threadsByName ?? threadsById ?? threadsByRepo ?? []
      let liveQuestions = questionsByProjectKey[nameKey] ?? questionsByProjectKey[idKey] ?? []
      let hierarchyTotal = hp.counts?.total ?? hp.themes.reduce(0) { $0 + $1.sessions.count }
      let hierarchyRunning = hp.counts?.running ?? 0
      let hasAnyActivity = hierarchyTotal > 0 || hierarchyRunning > 0 || !liveThreads.isEmpty || !liveQuestions.isEmpty

      guard hp.pinned || hasAnyActivity else { continue }

      let running = liveThreads.isEmpty
        ? hierarchyRunning
        : liveThreads.filter { FleetLiveCount.isRunningState($0.state) }.count
      let total = max(hierarchyTotal, liveThreads.count)

      let mappedQuestions = liveQuestions.map { q in
        FleetPortfolioQuestion(
          id: q.id,
          kind: q.kind,
          title: cleaned(q.decisionHeadline) ?? q.title,
          threadKey: q.threadKey,
          prRef: q.prRef,
          createdAt: q.askedTime,
          body: cleaned(q.body),
          options: q.tappableOptions.isEmpty ? nil : q.tappableOptions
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
      let blockedItems = collectBlockedItems(explicit: nil, portfolioThreads: mappedThreads, liveThreads: liveThreads, openPRs: openPRs)
      let waitingCiItems = collectWaitingCIItems(explicit: nil, portfolioThreads: mappedThreads, liveThreads: liveThreads, openPRs: openPRs)
      let waitingCI = waitingCiItems.count
      let approvedDone = hp.approvedDone ?? false

      let stage = deriveStage(
        hubStage: nil,
        approvedDone: approvedDone,
        isPinned: hp.pinned,
        needsYou: mappedQuestions.count,
        orphanedNeedsHuman: 0,
        openQuestionsCount: mappedQuestions.count,
        blockedCount: blockedItems.count,
        running: running,
        waitingCI: waitingCI,
        hasOpenPRs: !openPRs.isEmpty,
        activeWorkCount: 0
      )
      let latestFromLive = liveThreads.compactMap { $0.lastActivityAt ?? $0.lastAgentAt }.max()
      let latestFromThemes = hp.themes.flatMap(\.sessions).compactMap(\.lastActivityAt).max()
      let latestAt = latestFromLive ?? latestFromThemes
      let runningLiveTitle: String? = liveThreads.first(where: { FleetLiveCount.isRunningState($0.state) })?.name
      let goalText = cleaned(hp.goal)
      let firstQTitle = mappedQuestions.first?.title
      let firstLiveName = liveThreads.first?.name
      let headline: String? = goalText ?? firstQTitle ?? runningLiveTitle ?? firstLiveName

      let stageReason = synthesizeStageReason(
        explicitReason: nil,
        stage: stage,
        isPinned: hp.pinned,
        approvedDone: approvedDone,
        openQuestions: mappedQuestions,
        blockedItems: blockedItems,
        waitingCiItems: waitingCiItems,
        openPRs: openPRs,
        activeWork: [],
        threads: mappedThreads,
        runningCount: running,
        waitingCICount: waitingCI,
        blockedCount: blockedItems.count,
        headline: headline
      )

      itemsByKey[nameKey] = ProjectBoardItem(
        id: nameKey,
        name: hp.name,
        repo: cleaned(hp.repo) ?? liveThreads.compactMap { cleaned($0.repo) }.first,
        isPinned: hp.pinned,
        approvedDone: approvedDone,
        stage: stage,
        stageReason: stageReason,
        headline: headline,
        goal: goalText,
        hasExplicitGoal: goalText != nil,
        matchers: [],
        latestActivityAt: latestAt,
        runningCount: running,
        waitingCICount: waitingCI,
        needsYouCount: mappedQuestions.count,
        orphanedNeedsHumanCount: 0,
        blockedCount: blockedItems.count,
        totalThreads: total,
        activeWorkCount: 0,
        openQuestions: mappedQuestions,
        blockedItems: blockedItems,
        waitingCiItems: waitingCiItems,
        activeWork: [],
        openPRs: openPRs,
        threads: mappedThreads,
        charter: nil
      )
    }

    // 6. Full fallback when portfolio API is unavailable (older Hub): synthesize buckets from live threads & questions.
    if portfolio == nil {
      let extraKeys = Set(threadsByProjectKey.keys).union(questionsByProjectKey.keys)
      for key in extraKeys where itemsByKey[key] == nil {
        let liveThreads = threadsByProjectKey[key] ?? []
        let liveQuestions = questionsByProjectKey[key] ?? []
        guard !liveThreads.isEmpty || !liveQuestions.isEmpty else { continue }
        let nameFromThreads = threadDisplayNameByKey[key]
        let nameFromQ = liveQuestions.compactMap { cleaned($0.project) }.first
        let name = nameFromThreads ?? nameFromQ ?? (key == "general" ? "General" : key)
        let running = liveThreads.filter { FleetLiveCount.isRunningState($0.state) }.count
        let mappedQuestions = liveQuestions.map { q in
          FleetPortfolioQuestion(
            id: q.id,
            kind: q.kind,
            title: cleaned(q.decisionHeadline) ?? q.title,
            threadKey: q.threadKey,
            prRef: q.prRef,
            createdAt: q.askedTime,
            body: cleaned(q.body),
            options: q.tappableOptions.isEmpty ? nil : q.tappableOptions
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
        let blockedItems = collectBlockedItems(explicit: nil, portfolioThreads: mappedThreads, liveThreads: liveThreads, openPRs: openPRs)
        let waitingCiItems = collectWaitingCIItems(explicit: nil, portfolioThreads: mappedThreads, liveThreads: liveThreads, openPRs: openPRs)
        let waitingCI = waitingCiItems.count
        let stage = deriveStage(
          hubStage: nil,
          approvedDone: false,
          isPinned: false,
          needsYou: mappedQuestions.count,
          orphanedNeedsHuman: 0,
          openQuestionsCount: mappedQuestions.count,
          blockedCount: blockedItems.count,
          running: running,
          waitingCI: waitingCI,
          hasOpenPRs: !openPRs.isEmpty,
          activeWorkCount: 0
        )
        let runningTitle: String? = liveThreads.first(where: { FleetLiveCount.isRunningState($0.state) })?.name
        let headline = mappedQuestions.first?.title ?? runningTitle ?? liveThreads.first?.name
        let stageReason = synthesizeStageReason(
          explicitReason: nil,
          stage: stage,
          isPinned: false,
          approvedDone: false,
          openQuestions: mappedQuestions,
          blockedItems: blockedItems,
          waitingCiItems: waitingCiItems,
          openPRs: openPRs,
          activeWork: [],
          threads: mappedThreads,
          runningCount: running,
          waitingCICount: waitingCI,
          blockedCount: blockedItems.count,
          headline: headline
        )
        itemsByKey[key] = ProjectBoardItem(
          id: key,
          name: name,
          repo: liveThreads.compactMap { cleaned($0.repo) }.first,
          isPinned: false,
          approvedDone: false,
          stage: stage,
          stageReason: stageReason,
          headline: headline,
          goal: nil,
          hasExplicitGoal: false,
          matchers: [],
          latestActivityAt: liveThreads.compactMap { $0.lastActivityAt ?? $0.lastAgentAt }.max(),
          runningCount: running,
          waitingCICount: waitingCI,
          needsYouCount: mappedQuestions.count,
          orphanedNeedsHumanCount: 0,
          blockedCount: blockedItems.count,
          totalThreads: liveThreads.count,
          activeWorkCount: 0,
          openQuestions: mappedQuestions,
          blockedItems: blockedItems,
          waitingCiItems: waitingCiItems,
          activeWork: [],
          openPRs: openPRs,
          threads: mappedThreads,
          charter: nil
        )
      }
    }

    // 7. Sort: pinned first, then Waiting on You -> Moving Forward -> 100% Done,
    //    then decisions, blockers, running agents, then name.
    let sortedItems = itemsByKey.values.sorted { lhs, rhs in
      if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
      if lhs.stage.urgencyRank != rhs.stage.urgencyRank { return lhs.stage.urgencyRank > rhs.stage.urgencyRank }
      if lhs.totalNeedsYou != rhs.totalNeedsYou { return lhs.totalNeedsYou > rhs.totalNeedsYou }
      if lhs.blockedCount != rhs.blockedCount { return lhs.blockedCount > rhs.blockedCount }
      if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
      if lhs.waitingCICount != rhs.waitingCICount { return lhs.waitingCICount > rhs.waitingCICount }
      return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
    }

    let pinnedCount = sortedItems.filter(\.isPinned).count
    let waitingOnYouProjects = sortedItems.filter { $0.stage == .waitingOnYou }.count
    let movingForwardProjects = sortedItems.filter { $0.stage == .movingForward }.count
    let idleProjects = sortedItems.filter { $0.stage == .idle }.count
    let doneProjects = sortedItems.filter { $0.stage == .done }.count
    let activeCount = waitingOnYouProjects + movingForwardProjects
    let uniqueQuestionIDs = Set(sortedItems.flatMap { $0.openQuestions.map(\.id) })
    let realBlockedTotal = sortedItems.reduce(0) { $0 + $1.blockedCount }

    // Unified live counts (agrees with top bar pill and sidebar Supervisor badge!)
    let liveCounts = FleetLiveCount.compute(threads: threads, portfolio: portfolio)
    let waitingCITotal = max(liveCounts.waitingCI, sortedItems.filter(\.hasWaitingCI).reduce(0) { $0 + max($1.waitingCICount, $1.waitingCiItems.count) })
    let needsYouTotal = portfolio?.totals.needsYou ?? uniqueQuestionIDs.count

    let summary = ProjectsBoardSummary(
      pinnedProjects: pinnedCount,
      activeProjects: max(activeCount, pinnedCount),
      totalProjects: sortedItems.count,
      runningAgents: liveCounts.running,
      waitingCI: waitingCITotal,
      needsYouDecisions: needsYouTotal,
      waitingOnYouProjects: waitingOnYouProjects,
      movingForwardProjects: movingForwardProjects,
      idleProjects: idleProjects,
      doneProjects: doneProjects,
      blockedCount: realBlockedTotal,
      isUsingPortfolioAPI: portfolio != nil,
      snapshotAt: portfolio?.at ?? portfolio?.snapshotAt,
      briefPrompt: portfolio?.briefPrompt,
      shippedLast24hCount: portfolio?.summary?.shippedLast24hCount ?? portfolio?.totals.shippedLast24hCount,
      autoUnblockingCount: portfolio?.summary?.autoUnblockingCount ?? portfolio?.totals.autoUnblockingCount,
      missingGoalCount: portfolio?.summary?.missingGoalCount
        ?? sortedItems.filter { !$0.hasExplicitGoal && ($0.isPinned || $0.stage != .done) }.count
    )

    return ProjectsBoardSnapshot(summary: summary, items: sortedItems)
  }
}

// MARK: - Stage Styling Helpers

extension ProjectBoardStage {
  @MainActor
  func color(for appearance: WorkspaceAppearanceStore) -> Color {
    switch self {
    case .waitingOnYou: return appearance.caution
    case .movingForward: return appearance.accent
    case .idle: return appearance.muted
    case .done: return Color.green.opacity(0.72)
    }
  }
}

// MARK: - Projects Status Board View

struct ProjectsStatusBoardView: View {
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject var supervisor: SharedSupervisorClient = .shared
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  let selectedProjectId: String?
  let onSelectProject: (String) -> Void
  let onOpenProject: (String) -> Void
  let onOpenNeedsYou: (String?) -> Void
  let onOpenThread: (String) -> Void
  let onAskSupervisorForBrief: (String) -> Void

  @State private var selectedFilter: ProjectsBoardFilter = .all
  @State private var searchQuery: String = ""
  @State private var expandedProjectIds: Set<String> = []
  @State private var showBriefSchedulePopover: Bool = false

  private var board: ProjectsBoardSnapshot {
    fleet.cachedProjectsBoard()
  }

  private var filteredItems: [ProjectBoardItem] {
    board.items.filter { item in
      item.matches(filter: selectedFilter) && item.matches(searchQuery: searchQuery)
    }
  }

  private func filterCount(_ filter: ProjectsBoardFilter) -> Int {
    board.items.filter { $0.matches(filter: filter) }.count
  }

  /// Builds the full-portfolio Chief-of-Staff brief prompt. Prefers the Hub's
  /// canonical `briefPrompt` when available; otherwise covers ALL pinned projects
  /// (never truncating to 6) with decision context, inline visuals, links, and 24h wins.
  static func buildSupervisorBriefPrompt(for snapshot: ProjectsBoardSnapshot) -> String {
    if let hubPrompt = snapshot.summary.briefPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
       !hubPrompt.isEmpty {
      return hubPrompt
    }
    let s = snapshot.summary
    let pinnedNames = snapshot.items.filter(\.isPinned).map(\.name)
    let pinnedContext = pinnedNames.isEmpty
      ? ""
      : " Cover ALL \(pinnedNames.count) pinned projects (\(pinnedNames.joined(separator: ", ")))."
    var extraMetrics: [String] = []
    if let shipped = s.shippedLast24hCount, shipped > 0 {
      extraMetrics.append("\(shipped) shipped in last 24h")
    }
    if let autoUnblocking = s.autoUnblockingCount, autoUnblocking > 0 {
      extraMetrics.append("\(autoUnblocking) auto-unblocking")
    }
    let extraSuffix = extraMetrics.isEmpty ? "" : "; \(extraMetrics.joined(separator: ", "))"
    return "Chief-of-Staff portfolio brief (\(s.waitingOnYouProjects) waiting, \(s.runningAgents) running, \(s.blockedCount) blocked\(extraSuffix)).\(pinnedContext) Keep it concise: what needs my call, 24h wins, and any dropped balls."
  }

  private var supervisorBriefPrompt: String {
    Self.buildSupervisorBriefPrompt(for: board)
  }

  static func buildAuditGoalsPrompt(for snapshot: ProjectsBoardSnapshot) -> String {
    let missing = snapshot.items.filter { !$0.hasExplicitGoal && ($0.isPinned || $0.stage != .done) }
    if missing.isEmpty {
      return "Audit project goals across all pinned and active projects, verify each has a crisp, up-to-date goal and success criteria, and propose any updates to save."
    }
    let names = missing.map { "#\($0.name)" }.joined(separator: ", ")
    return "Audit all pinned and active projects missing explicit goals (\(missing.count): \(names)). For each one, inspect recent context/PRs/threads, propose a crisp 1-sentence goal (and charter mode/metrics if helpful), and save the approved goals."
  }

  var body: some View {
    let snapshot = board
    let visible = filteredItems

    ScrollView {
      LazyVStack(alignment: .leading, spacing: 6) {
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

          filterAndSearchBar(visibleCount: visible.count, totalCount: snapshot.items.count)
        }
        .padding(.bottom, WorkspaceTheme.Spacing.x4 - 6)

        if visible.isEmpty {
          emptyStateView(totalCount: snapshot.items.count)
        } else {
          ForEach(visible) { item in
            let isSelected = selectedProjectId == item.id
            let isExpanded = expandedProjectIds.contains(item.id)
            ProjectCompactRowView(
              item: item,
              appearance: appearance,
              surfaceScheme: appearance.surfaceScheme,
              accentTheme: appearance.accentTheme,
              isSelected: isSelected,
              isExpanded: isExpanded,
              showWaitingCIDetail: selectedFilter == .waitingCI,
              onSelect: { onSelectProject(item.id) },
              onToggleExpand: {
                withAnimation(.easeOut(duration: 0.14)) {
                  if isExpanded {
                    expandedProjectIds.remove(item.id)
                  } else {
                    expandedProjectIds.insert(item.id)
                  }
                }
              },
              onOpenProject: { onOpenProject(item.name) },
              onOpenThread: onOpenThread,
              onAskSupervisor: onAskSupervisorForBrief
            )
            .equatable()
          }
        }
      }
      .padding(.horizontal, WorkspaceTheme.Spacing.x6)
      .padding(.top, WorkspaceTheme.Spacing.x4)
      .padding(.bottom, WorkspaceTheme.Spacing.x5)
      .frame(maxWidth: 1040, alignment: .leading)
      .frame(maxWidth: .infinity)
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
        Text("Projects")
          .font(WorkspaceTheme.Typography.screenTitle)
          .foregroundStyle(appearance.ink)
        HStack(spacing: 6) {
          Circle()
            .fill(summary.isUsingPortfolioAPI ? appearance.accent : appearance.muted)
            .frame(width: 6, height: 6)
          if let at = summary.snapshotAt.flatMap(FleetWatching.parseDate) {
            Text("Live portfolio · updated \(FleetThreadSummary.ago(at, now: Date())) · click any row to inspect")
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(appearance.muted)
          } else if summary.isUsingPortfolioAPI {
            Text("Live portfolio · synced · click any row to inspect")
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
        onAskSupervisorForBrief(Self.buildAuditGoalsPrompt(for: board))
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "target")
            .font(.system(size: 11.5, weight: .medium))
          Text("Audit Goals")
            .font(.system(size: 12, weight: .medium))
          if let missing = summary.missingGoalCount, missing > 0 {
            Text("\(missing)")
              .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
              .foregroundStyle(appearance.caution)
              .padding(.horizontal, 5)
              .padding(.vertical, 1)
              .background(appearance.caution.opacity(0.14), in: Capsule())
          }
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
      .help("Ask Supervisor to audit pinned and active projects missing explicit goals and propose/save crisp goals")

      Button {
        showBriefSchedulePopover.toggle()
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "clock.badge.checkmark")
            .font(.system(size: 11.5, weight: .medium))
          Text("3×/day Briefs")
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
      .help("Configure automatic 3×/day Chief-of-Staff briefs")
      .popover(isPresented: $showBriefSchedulePopover, arrowEdge: .bottom) {
        MacBriefSchedulePopoverView(supervisor: supervisor)
      }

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
      columns: [GridItem(.adaptive(minimum: 136), spacing: 8)],
      spacing: 8
    ) {
      summaryMetricCard(
        title: "Waiting on You",
        value: "\(summary.waitingOnYouProjects)",
        subtitle: summary.needsYouDecisions > 0
          ? "\(summary.needsYouDecisions) decision\(summary.needsYouDecisions == 1 ? "" : "s") · \(summary.blockedCount) blocked"
          : (summary.blockedCount > 0 ? "\(summary.blockedCount) blocked" : "no pending calls"),
        icon: "exclamationmark.circle.fill",
        tint: summary.waitingOnYouProjects > 0 ? appearance.caution : appearance.muted,
        isHighlighted: selectedFilter == .waitingOnYou
      ) {
        selectedFilter = selectedFilter == .waitingOnYou ? .all : .waitingOnYou
      }

      summaryMetricCard(
        title: "Moving Forward",
        value: "\(summary.movingForwardProjects)",
        subtitle: "\(summary.runningAgents) running",
        icon: "bolt.fill",
        tint: summary.movingForwardProjects > 0 ? appearance.accent : appearance.muted,
        isHighlighted: selectedFilter == .movingForward
      ) {
        selectedFilter = selectedFilter == .movingForward ? .all : .movingForward
      }

      summaryMetricCard(
        title: "Waiting CI",
        value: "\(summary.waitingCI)",
        subtitle: summary.waitingCI > 0 ? "checks in progress" : "no CI waits",
        icon: "clock.arrow.circlepath",
        tint: summary.waitingCI > 0 ? Color.blue : appearance.muted,
        isHighlighted: selectedFilter == .waitingCI
      ) {
        selectedFilter = selectedFilter == .waitingCI ? .all : .waitingCI
      }

      summaryMetricCard(
        title: "Pinned",
        value: "\(summary.pinnedProjects)",
        subtitle: "\(summary.totalProjects) tracked",
        icon: "pin.fill",
        tint: appearance.ink,
        isHighlighted: selectedFilter == .pinned
      ) {
        selectedFilter = selectedFilter == .pinned ? .all : .pinned
      }

      summaryMetricCard(
        title: "Quiet",
        value: "\(summary.idleProjects)",
        subtitle: summary.idleProjects > 0 ? "no active agents" : "none quiet",
        icon: "moon.zzz.fill",
        tint: appearance.muted,
        isHighlighted: selectedFilter == .idle
      ) {
        selectedFilter = selectedFilter == .idle ? .all : .idle
      }

      summaryMetricCard(
        title: "100% Done",
        value: "\(summary.doneProjects)",
        subtitle: summary.doneProjects > 0 ? "owner approved" : "none marked done",
        icon: "checkmark.circle.fill",
        tint: summary.doneProjects > 0 ? Color.green.opacity(0.75) : appearance.muted,
        isHighlighted: selectedFilter == .done
      ) {
        selectedFilter = selectedFilter == .done ? .all : .done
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
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 5) {
          Image(systemName: icon)
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(tint)
          Text(title)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
          Spacer(minLength: 0)
        }
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(value)
            .font(.system(size: 20, weight: .bold).monospacedDigit())
            .foregroundStyle(tint)
          Text(subtitle)
            .font(.system(size: 10.5))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
            .truncationMode(.tail)
        }
      }
      .padding(.horizontal, 11)
      .padding(.vertical, 9)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        isHighlighted ? appearance.surfaceActive : appearance.surface,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 8, style: .continuous)
          .strokeBorder(
            isHighlighted ? appearance.accent.opacity(0.55) : appearance.edge,
            lineWidth: isHighlighted ? 1 : 0.5
          )
      )
      .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
    .buttonStyle(.plain)
  }

  // MARK: - Filter Bar & Search (Fixed: Horizontal ScrollView + Fixed-Size Pills + Own Search Row)

  private func filterAndSearchBar(visibleCount: Int, totalCount: Int) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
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
                  .lineLimit(1)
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
                    .lineLimit(1)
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
            .fixedSize(horizontal: true, vertical: false)
          }
        }
        .padding(.vertical, 1)
      }

      HStack(spacing: 10) {
        HStack(spacing: 6) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
          TextField("Filter projects, PRs, blockers, goals…", text: $searchQuery)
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
        .frame(maxWidth: 360)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
        )

        Spacer(minLength: 4)

        Text("Showing \(visibleCount) of \(totalCount)")
          .font(.system(size: 11).monospacedDigit())
          .foregroundStyle(appearance.muted)
          .lineLimit(1)
          .fixedSize(horizontal: true, vertical: false)
      }
    }
  }

  private func emptyStateView(totalCount: Int) -> some View {
    VStack(spacing: 10) {
      Image(systemName: totalCount == 0 ? "square.grid.2x2" : "line.3.horizontal.decrease.circle")
        .font(.system(size: 24, weight: .light))
        .foregroundStyle(appearance.muted)
      Text(totalCount == 0 ? "No projects tracked yet" : "No projects match \"\(selectedFilter.title)\"")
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
    .padding(.vertical, 32)
    .padding(.horizontal, 20)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(appearance.edge, lineWidth: 0.5)
    )
  }
}

// MARK: - Compact 1-Line Project Row + Micro-Expand

private struct ProjectCompactRowView: View, Equatable {
  let item: ProjectBoardItem
  let appearance: WorkspaceAppearanceStore
  let surfaceScheme: WorkspaceSurfaceScheme
  let accentTheme: WorkspaceAccentTheme
  let isSelected: Bool
  let isExpanded: Bool
  let showWaitingCIDetail: Bool
  let onSelect: () -> Void
  let onToggleExpand: () -> Void
  let onOpenProject: () -> Void
  let onOpenThread: (String) -> Void
  let onAskSupervisor: (String) -> Void

  @State private var isHovering = false

  static func == (lhs: ProjectCompactRowView, rhs: ProjectCompactRowView) -> Bool {
    lhs.item == rhs.item
      && lhs.surfaceScheme == rhs.surfaceScheme
      && lhs.accentTheme == rhs.accentTheme
      && lhs.isSelected == rhs.isSelected
      && lhs.isExpanded == rhs.isExpanded
      && lhs.showWaitingCIDetail == rhs.showWaitingCIDetail
  }

  private var stageColor: Color {
    item.stage.color(for: appearance)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      // Compact 1-line primary row
      HStack(alignment: .center, spacing: 8) {
        Button(action: onSelect) {
          HStack(alignment: .center, spacing: 8) {
            // Stage Color Dot
            Circle()
              .fill(stageColor)
              .frame(width: 8, height: 8)

            // Project Name + Pin Icon
            HStack(spacing: 4) {
              Text(item.name)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(appearance.ink)
                .lineLimit(1)
              if item.isPinned {
                Image(systemName: "pin.fill")
                  .font(.system(size: 9.5, weight: .semibold))
                  .foregroundStyle(appearance.accent)
              }
            }
            .fixedSize(horizontal: true, vertical: false)

            // 3-Stage Pill
            Text(item.stage.shortLabel)
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(stageColor)
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(stageColor.opacity(0.13), in: Capsule())
              .overlay(Capsule().strokeBorder(stageColor.opacity(0.28), lineWidth: 0.5))
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)

            Text("·")
              .font(.system(size: 11))
              .foregroundStyle(appearance.dim)

            // 1-line concise status / blocker summary
            Text(item.stageReason)
              .font(.system(size: 12))
              .foregroundStyle(appearance.inkSecondary)
              .lineLimit(1)
              .truncationMode(.tail)
              .frame(maxWidth: .infinity, alignment: .leading)

            // Compact counts
            Text(item.compactCountsSummary)
              .font(.system(size: 11, weight: .medium).monospacedDigit())
              .foregroundStyle(appearance.muted)
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Inspect \(item.name) in the right-hand Project Inspector")

        // Inline micro-expand chevron
        Button(action: onToggleExpand) {
          Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(appearance.muted)
            .frame(width: 22, height: 22)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(isExpanded ? "Collapse quick preview" : "Expand quick preview")
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)

      // Always show Waiting CI PR links inline when filtered by Waiting CI
      if showWaitingCIDetail && (!item.waitingCiItems.isEmpty || !item.openPRs.isEmpty) {
        waitingCIInlineStrip
      }

      // Micro-expanded quick details
      if isExpanded {
        microExpandedContent
      }
    }
    .background(rowFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(rowBorder, lineWidth: isSelected ? 1 : 0.5)
    )
    .onHover { hovering in
      if hovering {
        guard !WorkspaceScrollActivity.isLiveScrolling else { return }
        isHovering = true
      } else {
        isHovering = false
      }
    }
  }

  private var rowFill: Color {
    if isSelected { return appearance.surfaceActive }
    if isHovering { return appearance.surfaceHover }
    return appearance.surface
  }

  private var rowBorder: Color {
    if isSelected { return appearance.accent.opacity(0.6) }
    if item.stage == .waitingOnYou && (item.totalNeedsYou > 0 || item.blockedCount > 0) {
      return appearance.caution.opacity(0.28)
    }
    return appearance.edge
  }

  private var waitingCIInlineStrip: some View {
    VStack(alignment: .leading, spacing: 5) {
      Rectangle().fill(appearance.edge).frame(height: 0.5)
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          if !item.waitingCiItems.isEmpty {
            ForEach(item.waitingCiItems) { ci in
              waitingCIPill(ci)
            }
          } else {
            ForEach(item.openPRs.filter { ProjectBoardItem.isPendingCIState($0.ciState) }) { pr in
              prQuickPill(pr)
            }
          }
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 7)
    }
  }

  private var microExpandedContent: some View {
    VStack(alignment: .leading, spacing: 8) {
      Rectangle().fill(appearance.edge).frame(height: 0.5)

      if let repo = item.repo, !repo.isEmpty {
        Text(repo)
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(appearance.muted)
      }

      ProjectStrategicCharterCard(
        projectName: item.name,
        charter: item.charter,
        goal: item.goal,
        hasExplicitGoal: item.hasExplicitGoal,
        appearance: appearance,
        useElevatedSurface: true,
        onUpdateStrategy: { prompt in
          onAskSupervisor(prompt)
        }
      )

      if !item.openQuestions.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(Array(item.openQuestions.prefix(2))) { q in
            HStack(spacing: 6) {
              Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 10))
                .foregroundStyle(appearance.caution)
              Text(q.title)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(appearance.ink)
                .lineLimit(1)
              Spacer(minLength: 4)
              Button("Inspect") { onSelect() }
                .buttonStyle(.borderless)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(appearance.caution)
            }
          }
        }
      }

      if !item.blockedItems.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(Array(item.blockedItems.prefix(2))) { b in
            let blockerText = b.blockerDetail ?? b.reason
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 6) {
                Image(systemName: b.isAutoRecovering ? "arrow.triangle.2.circlepath" : "exclamationmark.octagon.fill")
                  .font(.system(size: 10))
                  .foregroundStyle(b.isAutoRecovering ? appearance.accent : appearance.alert)
                Text("\(b.title)\(blockerText.map { " — \($0)" } ?? "")")
                  .font(.system(size: 11.5, weight: .medium))
                  .foregroundStyle(appearance.ink)
                  .lineLimit(2)
                  .truncationMode(.tail)
                Spacer(minLength: 4)
                if let recoveryLabel = b.autoRecoveryBadgeLabel {
                  Text(recoveryLabel)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(appearance.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background(appearance.accent.opacity(0.12), in: Capsule())
                    .fixedSize(horizontal: true, vertical: false)
                } else if let tk = b.threadKey {
                  Button(b.needsOwnerUnblock || b.isModelOrCapacityError ? "Open Chat" : "Inspect") {
                    onOpenThread(tk)
                  }
                  .buttonStyle(.borderless)
                  .font(.system(size: 11, weight: .medium))
                  .foregroundStyle(appearance.accent)
                  .fixedSize(horizontal: true, vertical: false)
                }
              }

              if let goal = b.goal, !goal.isEmpty {
                Text("Goal: \(goal)")
                  .font(.system(size: 10.5))
                  .foregroundStyle(appearance.muted)
                  .lineLimit(1)
                  .padding(.leading, 16)
              }

              if let tried = b.supervisorTried, !tried.isEmpty {
                let etaSuffix = ProjectDetailInspectorView.retryETALabel(from: b.nextRetryAt).map { " · next retry \($0)" } ?? ""
                Text("Supervisor tried: \(tried)\(etaSuffix)")
                  .font(.system(size: 10.5))
                  .foregroundStyle(appearance.inkSecondary)
                  .lineLimit(1)
                  .padding(.leading, 16)
              } else if let nextStep = b.recommendedAction, !nextStep.isEmpty {
                Text("Next step: \(nextStep)")
                  .font(.system(size: 10.5))
                  .foregroundStyle(appearance.muted)
                  .lineLimit(1)
                  .padding(.leading, 16)
              }
            }
          }
        }
      }

      if !item.openPRs.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(Array(item.openPRs.prefix(5))) { pr in
              prQuickPill(pr)
            }
          }
        }
      }

      HStack(spacing: 8) {
        Button("Inspect Project", action: onSelect)
          .buttonStyle(.bordered)
          .controlSize(.small)
        Button("Open #\(item.name)", action: onOpenProject)
          .buttonStyle(.borderless)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(appearance.inkSecondary)
        if let activeThread = item.threads.first(where: { FleetLiveCount.isRunningState($0.state) }) ?? item.threads.first {
          Button("Open Chat: \(activeThread.title)") {
            onOpenThread(activeThread.key)
          }
          .buttonStyle(.borderless)
          .font(.system(size: 11.5))
          .foregroundStyle(appearance.muted)
          .lineLimit(1)
        }
        Spacer(minLength: 0)
        if let age = FleetConsumer.age(item.latestActivityAt) {
          Text(age == "now" ? "Active now" : "\(age) ago")
            .font(.system(size: 10.5).monospacedDigit())
            .foregroundStyle(appearance.muted)
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.bottom, 10)
    .padding(.top, 2)
  }

  @ViewBuilder
  private func waitingCIPill(_ ci: FleetPortfolioWaitingCIItem) -> some View {
    let labelText = ci.shortPrRef ?? ci.title
    let statusTag = ci.ciState ?? "PENDING"
    let content = HStack(spacing: 5) {
      Image(systemName: "clock.arrow.circlepath")
        .font(.system(size: 9.5, weight: .semibold))
        .foregroundStyle(Color.blue)
      Text(labelText)
        .font(.system(size: 11, weight: .medium, design: .monospaced))
        .foregroundStyle(appearance.ink)
        .lineLimit(1)
      Text(statusTag.lowercased())
        .font(.system(size: 10, weight: .medium))
        .foregroundStyle(Color.blue)
        .lineLimit(1)
      if ci.githubURL != nil {
        Image(systemName: "arrow.up.right")
          .font(.system(size: 8.5, weight: .semibold))
          .foregroundStyle(appearance.muted)
      }
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 4)
    .background(Color.blue.opacity(0.1), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Color.blue.opacity(0.28), lineWidth: 0.5))
    .fixedSize(horizontal: true, vertical: false)

    if let url = ci.githubURL {
      Button {
        NSWorkspace.shared.open(url)
      } label: {
        content
      }
      .buttonStyle(.plain)
      .help("Open \(labelText) on GitHub")
    } else if let tk = ci.threadKey {
      Button {
        onOpenThread(tk)
      } label: {
        content
      }
      .buttonStyle(.plain)
      .help("Open thread \(ci.title)")
    } else {
      content
    }
  }

  @ViewBuilder
  private func prQuickPill(_ pr: FleetPortfolioPR) -> some View {
    let dotColor: Color = {
      if ProjectBoardItem.isFailingCIState(pr.ciState) { return appearance.alert }
      if ProjectBoardItem.isPendingCIState(pr.ciState) { return Color.blue }
      if let s = pr.ciState?.lowercased(), s.contains("success") || s.contains("pass") || s == "green" {
        return appearance.accent
      }
      return appearance.muted
    }()
    let pill = HStack(spacing: 5) {
      Image(systemName: "arrow.triangle.pull")
        .font(.system(size: 9.5, weight: .semibold))
        .foregroundStyle(appearance.inkSecondary)
      Text(pr.shortRef)
        .font(.system(size: 11, weight: .medium, design: .monospaced))
        .foregroundStyle(appearance.ink)
        .lineLimit(1)
      Circle().fill(dotColor).frame(width: 6, height: 6)
      if pr.githubURL != nil {
        Image(systemName: "arrow.up.right")
          .font(.system(size: 8.5, weight: .semibold))
          .foregroundStyle(appearance.muted)
      }
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 4)
    .background(appearance.elevated, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
    .fixedSize(horizontal: true, vertical: false)

    if let url = pr.githubURL {
      Button {
        NSWorkspace.shared.open(url)
      } label: {
        pill
      }
      .buttonStyle(.plain)
      .help(pr.title.map { "\(pr.ref) — \($0)" } ?? "Open \(pr.ref) on GitHub")
    } else {
      pill
    }
  }
}

// MARK: - Right-Hand Project Inspector (Stay-in-Projects + Inline Actionable Decisions)

struct ProjectDetailInspectorView: View {
  let item: ProjectBoardItem
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  var backLabel: String? = nil
  var onBack: (() -> Void)? = nil
  let onClose: () -> Void
  let onOpenProject: (String) -> Void
  let onOpenThread: (String) -> Void
  let onMessageSupervisor: (String, String) -> Void

  @State private var supervisorPromptDraft: String = ""
  @State private var sentConfirmation: String? = nil

  private var isUpdatingMeta: Bool {
    fleet.updatingProjectNames.contains(item.name.lowercased())
  }

  /// Live actionable `FleetQuestion` objects belonging to this project.
  private var liveProjectQuestions: [FleetQuestion] {
    let targetKey = ProjectsBoardBuilder.normalizeKey(item.name)
    let knownQuestionIds = Set(item.openQuestions.map(\.id))
    let knownThreadKeys = Set(item.threads.map(\.key))
    let threadsByKey = Dictionary(fleet.threads.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })

    return fleet.questions.filter { q in
      guard fleet.isActionableInInbox(q) else { return false }
      if knownQuestionIds.contains(q.id) { return true }
      if let tk = q.threadKey, knownThreadKeys.contains(tk) { return true }
      if q.threadKeys.contains(where: { knownThreadKeys.contains($0) }) { return true }
      if let proj = q.project, ProjectsBoardBuilder.normalizeKey(proj) == targetKey { return true }
      if let tk = q.threadKey, let t = threadsByKey[tk] {
        let norm = SupervisorChannelGrouping.normalizeProject(explicit: t.project, repo: t.repo, workspace: t.workspace, cwd: t.cwd)
        if ProjectsBoardBuilder.normalizeKey(norm) == targetKey { return true }
      }
      return false
    }
  }

  private var orphanedPortfolioQuestions: [FleetPortfolioQuestion] {
    let liveIds = Set(liveProjectQuestions.map(\.id))
    return item.openQuestions.filter { !liveIds.contains($0.id) }
  }

  /// Open owner requests linked to this project (by normalized project name or matching threadKey).
  private var linkedOpenRequests: [FleetOwnerRequest] {
    let targetKey = ProjectsBoardBuilder.normalizeKey(item.name)
    let threadKeys = Set(item.threads.map(\.key))
    return (fleet.ownerRequests?.requests ?? []).filter { req in
      guard !req.isDone else { return false }
      if let proj = req.project, ProjectsBoardBuilder.normalizeKey(proj) == targetKey {
        return true
      }
      if let tk = req.threadKey, threadKeys.contains(tk) {
        return true
      }
      return false
    }
  }

  var body: some View {
    let stageColor = item.stage.color(for: appearance)

    VStack(spacing: 0) {
      // Optional back navigation bar when embedded inside Supervisor Right Rail
      if let backLabel, let onBack {
        HStack(spacing: 6) {
          Button(action: onBack) {
            HStack(spacing: 4) {
              Image(systemName: "chevron.left")
                .font(.system(size: 10, weight: .semibold))
              Text(backLabel)
                .font(.system(size: 11.5, weight: .medium))
            }
            .foregroundStyle(appearance.inkSecondary)
          }
          .buttonStyle(.plain)
          Spacer()
          Button(action: onClose) {
            Image(systemName: "xmark")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(appearance.muted)
              .frame(width: 22, height: 22)
          }
          .buttonStyle(.plain)
          .help("Close inspector")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        Rectangle().fill(appearance.edge).frame(height: 0.5)
      }

      // Header
      VStack(alignment: .leading, spacing: 8) {
        HStack(alignment: .top, spacing: 8) {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Circle().fill(stageColor).frame(width: 8, height: 8)
              Text("#\(item.name)")
                .font(.system(size: 14.5, weight: .bold))
                .foregroundStyle(appearance.ink)
                .lineLimit(1)
              if item.isPinned {
                Image(systemName: "pin.fill")
                  .font(.system(size: 10, weight: .semibold))
                  .foregroundStyle(appearance.accent)
              }
            }
            if let repo = item.repo, !repo.isEmpty {
              Text(repo)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(appearance.muted)
                .lineLimit(1)
                .truncationMode(.middle)
            }
          }
          Spacer(minLength: 4)
          if backLabel == nil {
            Button(action: onClose) {
              Image(systemName: "xmark")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(appearance.muted)
                .frame(width: 22, height: 22)
            }
            .buttonStyle(.plain)
            .help("Close Project Inspector")
          }
        }

        // Stage badge + concrete reason
        HStack(spacing: 6) {
          HStack(spacing: 4) {
            Image(systemName: item.stage.symbolName)
              .font(.system(size: 9.5, weight: .semibold))
            Text(item.stage.label)
              .font(.system(size: 10.5, weight: .semibold))
          }
          .foregroundStyle(stageColor)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(stageColor.opacity(0.14), in: Capsule())
          .overlay(Capsule().strokeBorder(stageColor.opacity(0.3), lineWidth: 0.5))
          .fixedSize(horizontal: true, vertical: false)

          Text(item.stageReason)
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.inkSecondary)
            .lineLimit(2)
        }

        // Header Action Buttons: Pin/Unpin, Mark 100% Done/Reopen, Open #Project
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            Button {
              Task { _ = await fleet.updateProjectMeta(name: item.name, pinned: !item.isPinned) }
            } label: {
              HStack(spacing: 4) {
                Image(systemName: item.isPinned ? "pin.slash" : "pin.fill")
                  .font(.system(size: 10, weight: .semibold))
                Text(item.isPinned ? "Unpin" : "Pin")
                  .font(.system(size: 11, weight: .medium))
              }
              .foregroundStyle(item.isPinned ? appearance.accent : appearance.ink)
              .padding(.horizontal, 9)
              .padding(.vertical, 5)
              .background(appearance.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
            .disabled(isUpdatingMeta)

            Button {
              Task { _ = await fleet.updateProjectMeta(name: item.name, approvedDone: !item.approvedDone) }
            } label: {
              HStack(spacing: 4) {
                Image(systemName: item.approvedDone ? "arrow.uturn.backward" : "checkmark.circle.fill")
                  .font(.system(size: 10, weight: .semibold))
                Text(item.approvedDone ? "Reopen" : "Mark 100% Done")
                  .font(.system(size: 11, weight: .semibold))
              }
              .foregroundStyle(item.approvedDone ? appearance.caution : Color.green.opacity(0.85))
              .padding(.horizontal, 9)
              .padding(.vertical, 5)
              .background(
                (item.approvedDone ? appearance.caution : Color.green).opacity(0.12),
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                  .strokeBorder((item.approvedDone ? appearance.caution : Color.green).opacity(0.32), lineWidth: 0.5)
              )
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
            .disabled(isUpdatingMeta)

            Button {
              onOpenProject(item.name)
            } label: {
              HStack(spacing: 4) {
                Text("Open #\(item.name)")
                  .font(.system(size: 11, weight: .semibold))
                Image(systemName: "arrow.right")
                  .font(.system(size: 9.5, weight: .semibold))
              }
              .foregroundStyle(appearance.ink)
              .padding(.horizontal, 9)
              .padding(.vertical, 5)
              .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)

            if isUpdatingMeta {
              ProgressView().controlSize(.mini)
            }
          }
        }
      }
      .padding(12)

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      // Scrollable Inspector Sections
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
              outcomeSummaryCard

          // 0. Strategic Charter (Goal & Strategy)
          ProjectStrategicCharterCard(
            projectName: item.name,
            charter: item.charter,
            goal: item.goal,
            hasExplicitGoal: item.hasExplicitGoal,
            appearance: appearance,
            useElevatedSurface: false,
            onUpdateStrategy: { prompt in
              sendCharterPromptToSupervisor(prompt)
            }
          )

          // 0b. Quiet Project Action Bar (Honest `.idle` state instead of blank / "Needs direction")
          if item.stage == .idle {
            quietProjectBar
          }

          // 1. Pending Decisions (Actionable Inline!)
          let liveQs = liveProjectQuestions
          let orphanedQs = orphanedPortfolioQuestions
          if !liveQs.isEmpty || !orphanedQs.isEmpty {
            inspectorSectionHeader(
              title: "Pending Decisions (\(liveQs.count + orphanedQs.count))",
              icon: "exclamationmark.circle.fill",
              tint: appearance.caution
            )
            VStack(alignment: .leading, spacing: 8) {
              ForEach(liveQs) { q in
                ProjectInlineDecisionCard(
                  question: q,
                  fleet: fleet,
                  appearance: appearance,
                  onOpenThread: onOpenThread
                )
              }
              ForEach(orphanedQs) { pq in
                VStack(alignment: .leading, spacing: 5) {
                  Text(pq.title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(appearance.ink)
                  if let goal = pq.goal, !goal.isEmpty {
                    Text("Goal: \(goal)")
                      .font(.system(size: 11))
                      .foregroundStyle(appearance.muted)
                      .fixedSize(horizontal: false, vertical: true)
                  }
                  if let body = pq.body, !body.isEmpty {
                    Text(body)
                      .font(.system(size: 11))
                      .foregroundStyle(appearance.inkSecondary)
                      .lineLimit(3)
                      .fixedSize(horizontal: false, vertical: true)
                  }
                  if let rec = pq.recommendation, !rec.isEmpty {
                    Text("Recommended: \(rec)")
                      .font(.system(size: 11, weight: .medium))
                      .foregroundStyle(appearance.accent)
                      .fixedSize(horizontal: false, vertical: true)
                  }
                  HStack(spacing: 8) {
                    if let tk = pq.threadKey {
                      Button("Open Chat") { onOpenThread(tk) }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    Button("Ask Supervisor") {
                      onMessageSupervisor(item.name, "What is needed to resolve \"\(pq.title)\" on #\(item.name)?")
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(appearance.accent)
                  }
                }
                .padding(9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.caution.opacity(0.28), lineWidth: 0.5))
              }
            }
          }

          // 1b. Open Requests for this Project
          let openReqs = linkedOpenRequests
          if !openReqs.isEmpty {
            inspectorSectionHeader(
              title: "Open Requests (\(openReqs.count))",
              icon: "checklist",
              tint: appearance.accent
            )
            VStack(alignment: .leading, spacing: 6) {
              ForEach(openReqs.prefix(12)) { req in
                let isWaiting = req.normalizedStage == "waiting_on_you"
                let isRetrying = (req.status ?? "").lowercased() == "retrying" || (req.status ?? "").lowercased() == "unblocking"
                let badgeColor: Color = isWaiting ? appearance.caution : (isRetrying ? appearance.alert : appearance.accent)
                let badgeLabel = isWaiting ? "Needs You" : (isRetrying ? "Retrying" : "In Progress")
                VStack(alignment: .leading, spacing: 4) {
                  HStack(alignment: .top, spacing: 6) {
                    Text(badgeLabel)
                      .font(.system(size: 9.5, weight: .semibold))
                      .foregroundStyle(badgeColor)
                      .padding(.horizontal, 6)
                      .padding(.vertical, 2)
                      .background(badgeColor.opacity(0.14), in: Capsule())
                      .fixedSize(horizontal: true, vertical: false)
                    Text(req.summary)
                      .font(.system(size: 11.5, weight: .medium))
                      .foregroundStyle(appearance.ink)
                      .lineLimit(2)
                      .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                  }
                  HStack(spacing: 8) {
                    if let reason = req.statusReason, !reason.isEmpty {
                      Text(reason)
                        .font(.system(size: 10.5))
                        .foregroundStyle(appearance.muted)
                        .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if let pr = req.shortPrRef {
                      Text(pr)
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundStyle(appearance.accent)
                    }
                    if let tk = req.threadKey, !tk.isEmpty {
                      Button("Open Chat") { onOpenThread(tk) }
                        .buttonStyle(.borderless)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(appearance.accent)
                    }
                  }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
              }
            }
          }

          // 2. What's Blocked (Concrete Context, Never Bare Numbers!)
          if !item.blockedItems.isEmpty {
            inspectorSectionHeader(
              title: "What's Blocked (\(item.blockedItems.count))",
              icon: "exclamationmark.octagon.fill",
              tint: appearance.alert
            )
            VStack(alignment: .leading, spacing: 8) {
              ForEach(item.blockedItems) { blocker in
                blockedItemCard(blocker)
              }
            }
          }

          // 3. Waiting on CI & Open PRs
          if !item.waitingCiItems.isEmpty || !item.openPRs.isEmpty {
            inspectorSectionHeader(
              title: "Waiting on CI & Open PRs (\(max(item.waitingCiItems.count, item.openPRs.count)))",
              icon: "arrow.triangle.pull",
              tint: Color.blue
            )
            VStack(alignment: .leading, spacing: 6) {
              ForEach(item.waitingCiItems) { ci in
                waitingCIRow(ci)
              }
              let ciRefs = Set(item.waitingCiItems.compactMap { $0.prRef?.lowercased() })
              ForEach(item.openPRs.filter { !ciRefs.contains($0.ref.lowercased()) }) { pr in
                openPRRow(pr)
              }
            }
          }

          // 4. Active Work Goals
          if !item.activeWork.isEmpty {
            inspectorSectionHeader(
              title: "Active Goals (\(item.activeWork.count))",
              icon: "target",
              tint: appearance.accent
            )
            VStack(alignment: .leading, spacing: 6) {
              ForEach(item.activeWork) { aw in
                VStack(alignment: .leading, spacing: 3) {
                  Text(aw.goal)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(appearance.ink)
                  if let next = aw.nextAction, !next.isEmpty {
                    Text(next)
                      .font(.system(size: 11))
                      .foregroundStyle(appearance.muted)
                  }
                  if let tk = aw.ownerThreadKey, !tk.isEmpty {
                    Button("Open Agent Chat →") { onOpenThread(tk) }
                      .buttonStyle(.borderless)
                      .font(.system(size: 11, weight: .semibold))
                      .foregroundStyle(appearance.accent)
                  }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(appearance.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
              }
            }
          }

          // 5. Recent / Active Agent Chats
          if !item.threads.isEmpty {
            inspectorSectionHeader(
              title: "Agent Chats (\(item.threads.count))",
              icon: "terminal",
              tint: appearance.inkSecondary
            )
            VStack(alignment: .leading, spacing: 5) {
              ForEach(Array(item.threads.prefix(8))) { thread in
                Button {
                  onOpenThread(thread.key)
                } label: {
                  HStack(spacing: 7) {
                    Circle()
                      .fill(FleetLiveCount.isRunningState(thread.state) ? appearance.accent : (FleetLiveCount.isWaitingCIState(thread.state) ? Color.blue : appearance.muted))
                      .frame(width: 6, height: 6)
                    VStack(alignment: .leading, spacing: 1) {
                      Text(thread.title)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(appearance.ink)
                        .lineLimit(1)
                      Text(thread.state)
                        .font(.system(size: 10.5))
                        .foregroundStyle(appearance.muted)
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right")
                      .font(.system(size: 9.5))
                      .foregroundStyle(appearance.muted)
                  }
                  .padding(.horizontal, 8)
                  .padding(.vertical, 6)
                  .background(appearance.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                  .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
                  .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
              }
            }
          }

          if item.stage != .idle && liveQs.isEmpty && orphanedQs.isEmpty && item.blockedItems.isEmpty && item.waitingCiItems.isEmpty && item.openPRs.isEmpty && item.threads.isEmpty {
            VStack(spacing: 6) {
              Image(systemName: item.approvedDone ? "checkmark.seal.fill" : "sparkles")
                .font(.system(size: 20))
                .foregroundStyle(item.approvedDone ? Color.green.opacity(0.75) : appearance.muted)
              Text(item.approvedDone ? "Marked 100% Done" : "No active agents or open PRs")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(appearance.ink)
              Text(item.approvedDone ? "Reopen above if new work starts on this project." : "Use the box below to ask Supervisor to kick off work or check status on #\(item.name).")
                .font(.system(size: 11.5))
                .foregroundStyle(appearance.muted)
                .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 18)
          }
        }
        .padding(12)
      }

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      // Quick "Message Supervisor about <Project>" input
      VStack(alignment: .leading, spacing: 5) {
        if let sentConfirmation {
          Text(sentConfirmation)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(appearance.accent)
        }
        HStack(spacing: 6) {
          TextField("Message Supervisor about #\(item.name)…", text: $supervisorPromptDraft)
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .foregroundStyle(appearance.ink)
            .onSubmit { sendProjectMessage() }
          Button {
            sendProjectMessage()
          } label: {
            Image(systemName: "arrow.up")
              .font(.system(size: 11, weight: .bold))
              .foregroundStyle(canSendPrompt ? appearance.accentForeground : appearance.muted)
              .frame(width: 24, height: 24)
              .background(canSendPrompt ? appearance.accent : appearance.surfaceActive, in: Circle())
          }
          .buttonStyle(.plain)
          .disabled(!canSendPrompt)
          .help("Send message about #\(item.name) to Supervisor")
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
      }
      .padding(10)
    }
    .background(appearance.sidebarBg)
  }

  private var canSendPrompt: Bool {
    !supervisorPromptDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private func sendProjectMessage() {
    let trimmed = supervisorPromptDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    supervisorPromptDraft = ""
    sendCharterPromptToSupervisor(trimmed)
  }

  private func sendCharterPromptToSupervisor(_ message: String) {
    onMessageSupervisor(item.name, message)
    sentConfirmation = "Sent to Supervisor."
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 2_200_000_000)
      if sentConfirmation == "Sent to Supervisor." {
        sentConfirmation = nil
      }
    }
  }

  private func inspectorSectionHeader(title: String, icon: String, tint: Color) -> some View {
    HStack(spacing: 5) {
      Image(systemName: icon)
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(tint)
      Text(title)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(appearance.ink)
    }
  }

  private var outcomeSummaryCard: some View {
    let tint = item.stage.color(for: appearance)
    let goal = item.goal?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
      ? item.goal!
      : "No explicit goal recorded yet."
    let next = item.stageReason

    return VStack(alignment: .leading, spacing: 9) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        HStack(spacing: 5) {
          Image(systemName: "scope")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(tint)
          Text("Project outcome")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
        }
        Spacer(minLength: 4)
        Text(item.stage.label)
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(tint)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(tint.opacity(0.13), in: Capsule())
      }

      VStack(alignment: .leading, spacing: 3) {
        Text("GOAL")
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(appearance.muted)
          .tracking(0.3)
        Text(goal)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(appearance.ink)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack(spacing: 10) {
        outcomeMetric("Needs you", value: item.totalNeedsYou, tint: appearance.caution)
        outcomeMetric("Running", value: item.runningCount, tint: appearance.accent)
        outcomeMetric("Open PRs", value: item.openPRs.count, tint: appearance.muted)
      }

      VStack(alignment: .leading, spacing: 3) {
        Text("NEXT")
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(appearance.muted)
          .tracking(0.3)
        Text(next)
          .font(.system(size: 10.5))
          .foregroundStyle(appearance.inkSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surfaceActive.opacity(0.55), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(tint.opacity(0.24), lineWidth: 0.5)
    )
    .accessibilityIdentifier("project-detail-outcome-summary")
  }

  private func outcomeMetric(_ title: String, value: Int, tint: Color) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text("\(value)")
        .font(.system(size: 15, weight: .semibold).monospacedDigit())
        .foregroundStyle(tint)
      Text(title)
        .font(.system(size: 9.5))
        .foregroundStyle(appearance.muted)
        .lineLimit(1)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var quietProjectBar: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Image(systemName: "moon.zzz.fill")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(appearance.muted)
        Text("Quiet — no active agents or open questions")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(appearance.inkSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      HStack(spacing: 8) {
        Button {
          Task { _ = await fleet.updateProjectMeta(name: item.name, approvedDone: true) }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "checkmark.circle.fill")
              .font(.system(size: 10.5, weight: .semibold))
            Text("Mark 100% Done")
              .font(.system(size: 11, weight: .semibold))
          }
          .foregroundStyle(Color.green.opacity(0.85))
          .padding(.horizontal, 9)
          .padding(.vertical, 5)
          .background(Color.green.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Color.green.opacity(0.32), lineWidth: 0.5))
        }
        .buttonStyle(.plain)
        .disabled(isUpdatingMeta)

        Button {
          sendCharterPromptToSupervisor("Check in on #\(item.name) — let's decide whether to start next work or mark it 100% done.")
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "sparkles")
              .font(.system(size: 10.5, weight: .semibold))
            Text("Start / Check In with Supervisor")
              .font(.system(size: 11, weight: .semibold))
          }
          .foregroundStyle(appearance.ink)
          .padding(.horizontal, 9)
          .padding(.vertical, 5)
          .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
  }

  static func retryETALabel(from iso: String?, now: Date = Date()) -> String? {
    guard let iso, !iso.isEmpty, let date = FleetWatching.parseDate(iso) else { return nil }
    let seconds = Int(date.timeIntervalSince(now).rounded())
    if seconds <= 10 { return "shortly" }
    if seconds < 60 { return "in \(seconds)s" }
    let minutes = seconds / 60
    if minutes < 60 { return "in \(minutes)m" }
    let hours = minutes / 60
    let remMinutes = minutes % 60
    return remMinutes > 0 ? "in \(hours)h \(remMinutes)m" : "in \(hours)h"
  }

  private func blockerContextField(label: String, text: String, tone: Color) -> some View {
    VStack(alignment: .leading, spacing: 1.5) {
      Text(label.uppercased())
        .font(.system(size: 9, weight: .bold))
        .foregroundStyle(appearance.muted)
        .tracking(0.3)
      Text(text)
        .font(.system(size: 11))
        .foregroundStyle(tone)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
    }
  }

  private func blockedItemCard(_ blocker: FleetPortfolioBlockedItem) -> some View {
    let isRecovering = blocker.isAutoRecovering
    let isModelErr = blocker.isModelOrCapacityError
    let cardTint: Color = isRecovering ? appearance.accent : appearance.alert
    let threadCtx = blocker.threadKey.map { " (thread \($0))" } ?? ""
    let blockerText = blocker.blockerDetail ?? blocker.reason
    let retryETA = Self.retryETALabel(from: blocker.nextRetryAt)
    let supervisorTriedSummary: String? = {
      var parts: [String] = []
      if let tried = blocker.supervisorTried, !tried.isEmpty {
        parts.append(tried)
      }
      if let attempts = blocker.attempts, attempts > 0 {
        parts.append("\(attempts) attempt\(attempts == 1 ? "" : "s")")
      }
      if let eta = retryETA {
        parts.append("next retry \(eta)")
      }
      return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }()
    let showProminentUnblock = !isRecovering && blocker.needsOwnerUnblock && !isModelErr
    let showNeutralInspectLabel = !isRecovering && !blocker.needsOwnerUnblock && !isModelErr

    return VStack(alignment: .leading, spacing: 7) {
      HStack(alignment: .top, spacing: 6) {
        Text(blocker.title)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(appearance.ink)
          .lineLimit(2)
        Spacer(minLength: 4)
        if let recoveryLabel = blocker.autoRecoveryBadgeLabel {
          HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.2.circlepath")
              .font(.system(size: 9, weight: .semibold))
            Text(recoveryLabel)
              .font(.system(size: 10, weight: .semibold))
          }
          .foregroundStyle(appearance.accent)
          .padding(.horizontal, 7)
          .padding(.vertical, 2)
          .background(appearance.accent.opacity(0.14), in: Capsule())
          .overlay(Capsule().strokeBorder(appearance.accent.opacity(0.3), lineWidth: 0.5))
          .fixedSize(horizontal: true, vertical: false)
        } else if let state = blocker.state {
          Text(state)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(appearance.alert)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(appearance.alert.opacity(0.12), in: Capsule())
        }
      }

      if let goal = blocker.goal, !goal.isEmpty {
        blockerContextField(label: "Goal", text: goal, tone: appearance.inkSecondary)
      }

      if let blockerText, !blockerText.isEmpty {
        blockerContextField(label: "Blocker", text: blockerText, tone: appearance.ink)
      }

      if let supervisorTriedSummary {
        blockerContextField(label: "Supervisor tried", text: supervisorTriedSummary, tone: appearance.inkSecondary)
      }

      if let rec = blocker.recommendedAction, !rec.isEmpty {
        blockerContextField(label: "Next step", text: rec, tone: appearance.muted)
      }

      HStack(spacing: 6) {
        if let url = blocker.githubURL, let ref = blocker.shortPrRef {
          Button {
            NSWorkspace.shared.open(url)
          } label: {
            Label(ref, systemImage: "arrow.up.right")
              .font(.system(size: 10.5, weight: .medium, design: .monospaced))
          }
          .buttonStyle(.bordered)
          .controlSize(.mini)
        }
        if let tk = blocker.threadKey {
          Button(showNeutralInspectLabel ? "Inspect" : "Open Chat") {
            onOpenThread(tk)
          }
          .buttonStyle(.bordered)
          .controlSize(.mini)
        } else if showNeutralInspectLabel && blocker.githubURL == nil {
          Button("Inspect") {
            onOpenProject(item.name)
          }
          .buttonStyle(.bordered)
          .controlSize(.mini)
        }
        if isModelErr {
          Button("Switch model") {
            sendCharterPromptToSupervisor("Switch \"\(blocker.title)\"\(threadCtx) on #\(item.name) to a healthy fallback model and retry immediately.")
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.mini)

          Button("Retry") {
            sendCharterPromptToSupervisor("Retry \"\(blocker.title)\"\(threadCtx) on #\(item.name) now and report back if it hits another error.")
          }
          .buttonStyle(.bordered)
          .controlSize(.mini)
        }
        if showProminentUnblock {
          Button("Ask Supervisor to Unblock") {
            let detail = blockerText.map { " (\($0))" } ?? ""
            sendCharterPromptToSupervisor("Unblock \"\(blocker.title)\"\(detail) on #\(item.name) and report back once it is moving.")
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.mini)
        } else if !isRecovering && !isModelErr {
          Menu {
            Button("Ask Supervisor to Unblock") {
              let detail = blockerText.map { " (\($0))" } ?? ""
              sendCharterPromptToSupervisor("Unblock \"\(blocker.title)\"\(detail) on #\(item.name) and report back once it is moving.")
            }
          } label: {
            Image(systemName: "ellipsis.circle")
              .font(.system(size: 12))
              .foregroundStyle(appearance.muted)
          }
          .menuStyle(.borderlessButton)
          .fixedSize()
          .help("More recovery options")
        }
      }
    }
    .padding(9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(cardTint.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(cardTint.opacity(0.25), lineWidth: 0.5))
  }

  private func waitingCIRow(_ ci: FleetPortfolioWaitingCIItem) -> some View {
    HStack(spacing: 7) {
      Image(systemName: "clock.arrow.circlepath")
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(Color.blue)
      VStack(alignment: .leading, spacing: 1) {
        Text(ci.shortPrRef ?? ci.title)
          .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
          .foregroundStyle(appearance.ink)
          .lineLimit(1)
        Text("\(ci.title) · \((ci.ciState ?? "pending").lowercased())")
          .font(.system(size: 10.5))
          .foregroundStyle(appearance.muted)
          .lineLimit(1)
      }
      Spacer(minLength: 4)
      if let url = ci.githubURL {
        Button {
          NSWorkspace.shared.open(url)
        } label: {
          Image(systemName: "arrow.up.right.square")
            .font(.system(size: 12))
            .foregroundStyle(Color.blue)
        }
        .buttonStyle(.plain)
        .help("Open PR on GitHub")
      }
      if let tk = ci.threadKey {
        Button("Chat") { onOpenThread(tk) }
          .buttonStyle(.borderless)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(appearance.accent)
      }
    }
    .padding(8)
    .background(Color.blue.opacity(0.07), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Color.blue.opacity(0.24), lineWidth: 0.5))
  }

  private func openPRRow(_ pr: FleetPortfolioPR) -> some View {
    let ciColor: Color = {
      if ProjectBoardItem.isFailingCIState(pr.ciState) { return appearance.alert }
      if ProjectBoardItem.isPendingCIState(pr.ciState) { return Color.blue }
      if let s = pr.ciState?.lowercased(), s.contains("success") || s.contains("pass") || s == "green" {
        return appearance.accent
      }
      return appearance.muted
    }()
    return HStack(spacing: 7) {
      Circle().fill(ciColor).frame(width: 6, height: 6)
      VStack(alignment: .leading, spacing: 1) {
        Text(pr.shortRef)
          .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
          .foregroundStyle(appearance.ink)
          .lineLimit(1)
        if let title = pr.title, !title.isEmpty {
          Text(title)
            .font(.system(size: 10.5))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 4)
      if let url = pr.githubURL {
        Button {
          NSWorkspace.shared.open(url)
        } label: {
          Image(systemName: "arrow.up.right.square")
            .font(.system(size: 12))
            .foregroundStyle(appearance.inkSecondary)
        }
        .buttonStyle(.plain)
        .help("Open \(pr.ref) on GitHub")
      }
      if let tk = pr.threadKey {
        Button("Chat") { onOpenThread(tk) }
          .buttonStyle(.borderless)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(appearance.accent)
      }
    }
    .padding(8)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
  }
}

// MARK: - Inline Actionable Decision Card (Inside Project Inspector)

private struct ProjectInlineDecisionCard: View {
  let question: FleetQuestion
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject var appearance: WorkspaceAppearanceStore
  let onOpenThread: (String) -> Void

  @State private var showFullDetails = false
  @State private var showReplyBox = false
  @State private var replyPromptHint: String? = nil
  @State private var replyDraft = ""
  @State private var sendingReply = false

  private static let genericHeadlines: Set<String> = [
    "approve deployment & qa",
    "approve staging deployment",
    "authorize the production release",
    "sign in to the requested portals",
    "sign in to the publisher portals",
    "review this decision",
    "needs your decision",
    "needs your call",
    "approval needed"
  ]

  private static let boilerplateFacts: Set<String> = [
    "the agent is waiting for your answer before it can continue.",
    "the session is waiting for your authorization before it can continue."
  ]

  private var busy: Bool {
    fleet.inFlight.contains(question.id) || fleet.stillSending.contains(question.id) || sendingReply
  }

  private static func cleanProse(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let trimmed = FleetDecisionPresentation.displayText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    // Shorten 40-char git SHAs so they don't dominate narrow inspector cards.
    if let re = try? NSRegularExpression(pattern: "\\b([0-9a-fA-F]{40})\\b") {
      let ns = trimmed as NSString
      let range = NSRange(location: 0, length: ns.length)
      let matches = re.matches(in: trimmed, range: range).reversed()
      var result = trimmed
      for m in matches {
        if let swiftRange = Range(m.range, in: result) {
          let shortSha = String(result[swiftRange].prefix(8))
          result.replaceSubrange(swiftRange, with: shortSha)
        }
      }
      return result
    }
    return trimmed
  }

  private static func isBoilerplate(_ text: String) -> Bool {
    boilerplateFacts.contains(text.lowercased().trimmingCharacters(in: .whitespacesAndNewlines))
  }

  private static func significantWords(_ text: String) -> Set<String> {
    let stop: Set<String> = ["the", "and", "for", "with", "that", "this", "from", "are", "was", "not", "you", "your", "will", "can", "have", "has", "been", "only", "into", "also", "then", "than", "but", "all", "its", "or", "in", "on", "to", "of", "is", "be", "at", "by", "as", "an", "if"]
    let tokens = text.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted)
    return Set(tokens.filter { $0.count >= 3 && !stop.contains($0) })
  }

  private static func isDuplicate(_ candidate: String, of existing: [String]) -> Bool {
    let norm = candidate.lowercased().replacingOccurrences(of: "blocked on:", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !norm.isEmpty else { return true }
    let candPrefix = String(norm.prefix(60))
    let candWords = significantWords(norm)
    for other in existing {
      let otherNorm = other.lowercased().replacingOccurrences(of: "blocked on:", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
      if norm == otherNorm || otherNorm.contains(norm) || norm.contains(otherNorm) {
        return true
      }
      if candPrefix.count >= 40, otherNorm.hasPrefix(candPrefix) {
        return true
      }
      if candWords.count >= 6 {
        let otherWords = significantWords(otherNorm)
        let overlap = candWords.intersection(otherWords).count
        if Double(overlap) / Double(candWords.count) >= 0.70 {
          return true
        }
      }
    }
    return false
  }

  private func resolvedHeadline(card: FleetCardBrief?) -> String {
    if let compiledTitle = card?.compiledDecision?.title.trimmingCharacters(in: .whitespacesAndNewlines),
       !compiledTitle.isEmpty {
      return FleetDecisionPresentation.displayText(compiledTitle)
    }
    let candidates: [String?] = [
      card?.headline,
      question.title,
      question.decisionHeadline
    ]
    for raw in candidates {
      if let clean = Self.cleanProse(raw), !Self.genericHeadlines.contains(clean.lowercased()) {
        return clean
      }
    }
    return Self.cleanProse(question.decisionHeadline) ?? Self.cleanProse(question.title) ?? "Needs decision"
  }

  private func resolvedPRInfo(card: FleetCardBrief?, thread: FleetThread?) -> (ref: String, url: URL)? {
    if let pr = card?.compiledDecision?.pr {
      let ref = pr.ref.isEmpty ? (pr.repo.isEmpty ? "#\(pr.number)" : "\(pr.repo)#\(pr.number)") : pr.ref
      if let url = GitHubPRLink.url(fromRef: ref, fallbackRepo: pr.repo.isEmpty ? nil : pr.repo, explicitURL: pr.url.isEmpty ? nil : pr.url) {
        let label = ref.lastIndex(of: "#").map { "PR \(ref[$0...])" } ?? ref
        return (label, url)
      }
    }
    let rawRef = card?.prRef ?? question.prRef ?? thread?.prRef ?? thread?.pr?.ref
    let rawUrl = card?.prUrl ?? thread?.prURL ?? thread?.pr?.url
    if let urlStr = rawUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !urlStr.isEmpty, let url = URL(string: urlStr) {
      let label: String = {
        if let r = rawRef, let hash = r.lastIndex(of: "#") {
          return "PR \(r[hash...])"
        }
        return rawRef ?? "View PR"
      }()
      return (label, url)
    }
    if let r = rawRef?.trimmingCharacters(in: .whitespacesAndNewlines), r.contains("/"), r.contains("#") {
      let parts = r.split(separator: "#", maxSplits: 1)
      if parts.count == 2, let url = URL(string: "https://github.com/\(parts[0])/pull/\(parts[1])") {
        return ("PR #\(parts[1])", url)
      }
    }
    return nil
  }

  var body: some View {
    let card = fleet.cardBriefs[question.id]
    let compiled = card?.compiledDecision
    let thread = question.threadKey.flatMap { tk in fleet.threads.first(where: { $0.key == tk }) }
    let presentation = question.decisionPresentation(card: card)
    let headline = resolvedHeadline(card: card)
    let prInfo = resolvedPRInfo(card: card, thread: thread)
    let ciState = compiled?.pr?.ciState ?? card?.ciState ?? thread?.pr?.ci?.state

    // Assemble structured, non-redundant decision context so the owner can actually decide.
    var seenTexts: [String] = [headline]
    let goalText: String? = {
      if let compiled {
        return Self.cleanProse(compiled.goal)
      }
      for raw in [card?.context, card?.decisionView?.goal.text] {
        if let clean = Self.cleanProse(raw), !Self.isBoilerplate(clean), !Self.isDuplicate(clean, of: seenTexts) {
          seenTexts.append(clean)
          return clean
        }
      }
      return nil
    }()

    let decisionText: String? = {
      if let compiled {
        return Self.cleanProse(compiled.ask)
      }
      for raw in [card?.decision, card?.decisionView?.decision.question] {
        if let clean = Self.cleanProse(raw), !Self.isBoilerplate(clean) {
          return clean
        }
      }
      return nil
    }()

    let whyText: String? = {
      if let compiled {
        let parts = [Self.cleanProse(compiled.situation), Self.cleanProse(compiled.blocker)].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
      }
      let ordered: [String?] = [
        card?.summary,
        card?.currentState,
        card?.whatChanged,
        card?.blocked,
        question.body.isEmpty ? nil : question.body,
        question.decisionFact
      ]
      let decisionSeen = decisionText.map { seenTexts + [$0] } ?? seenTexts
      for raw in ordered {
        if let clean = Self.cleanProse(raw), !Self.isBoilerplate(clean), !Self.isDuplicate(clean, of: decisionSeen) {
          seenTexts.append(clean)
          return clean
        }
      }
      return nil
    }()

    let resolvedDecisionText: String? = {
      if compiled != nil {
        return decisionText
      }
      if let clean = decisionText, !Self.isDuplicate(clean, of: seenTexts) {
        seenTexts.append(clean)
        return clean
      }
      return nil
    }()

    let recommendationText: String? = {
      if let compiled {
        let recLabel = Self.cleanProse(compiled.recommendation.label)
        let recWhy = Self.cleanProse(compiled.recommendation.rationale)
        switch (recLabel, recWhy) {
        case let (l?, w?): return "\(l) — \(w)"
        case let (l?, nil): return l
        case let (nil, w?): return w
        case (nil, nil): return nil
        }
      }
      if let clean = Self.cleanProse(card?.recommendation), !Self.isBoilerplate(clean), !Self.isDuplicate(clean, of: seenTexts) {
        seenTexts.append(clean)
        return clean
      }
      return nil
    }()

    let additionalOpenQuestions: [FleetQuestionItem] = {
      guard let card, card.hasQuestionItems, card.questionItems.count >= 2 else { return [] }
      return Array(card.questionItems.dropFirst())
    }()

    let extraDetailsText: String? = {
      if compiled != nil { return nil }
      var parts: [String] = []
      if let details = Self.cleanProse(card?.details), !Self.isDuplicate(details, of: seenTexts) {
        parts.append(details)
      }
      if let body = Self.cleanProse(question.body), !Self.isBoilerplate(body), !Self.isDuplicate(body, of: seenTexts + parts) {
        parts.append(body)
      }
      if let verified = Self.cleanProse(card?.verified), !Self.isDuplicate(verified, of: seenTexts + parts) {
        parts.append("Verified: \(verified)")
      }
      return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }()

    VStack(alignment: .leading, spacing: 8) {
      // Header: Specific Title + Age
      HStack(alignment: .top, spacing: 6) {
        Text(headline)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(appearance.ink)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 4)
        if let age = FleetConsumer.age(question.askedTime) {
          Text(age)
            .font(.system(size: 10).monospacedDigit())
            .foregroundStyle(appearance.muted)
        }
      }

      // Context metadata chips: PR link + CI state + Session title
      if prInfo != nil || thread?.title != nil {
        HStack(spacing: 6) {
          if let prInfo {
            Button {
              NSWorkspace.shared.open(prInfo.url)
            } label: {
              HStack(spacing: 4) {
                if let ci = ciState, !ci.isEmpty {
                  let ciLower = ci.lowercased()
                  let dotColor: Color = ciLower.contains("fail") || ciLower.contains("err")
                    ? appearance.alert
                    : (ciLower.contains("pass") || ciLower.contains("success") ? appearance.accent : Color.blue)
                  Circle().fill(dotColor).frame(width: 5, height: 5)
                }
                Text(prInfo.ref)
                  .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                Image(systemName: "arrow.up.right")
                  .font(.system(size: 8.5, weight: .bold))
              }
              .foregroundStyle(appearance.ink)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .background(appearance.surfaceActive, in: Capsule())
              .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
            .help("Open \(prInfo.ref) on GitHub")
          }
          if let thTitle = thread?.title, !thTitle.isEmpty, let tk = question.threadKey {
            Button {
              onOpenThread(tk)
            } label: {
              HStack(spacing: 4) {
                Image(systemName: "bubble.left.and.text.bubble.right")
                  .font(.system(size: 9))
                Text(thTitle)
                  .font(.system(size: 10.5, weight: .medium))
                  .lineLimit(1)
              }
              .foregroundStyle(appearance.inkSecondary)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .background(appearance.surface, in: Capsule())
              .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
            .help("Open session: \(thTitle)")
          }
        }
      }

      // Structured Decision Brief (never silently truncated to 3 lines)
      VStack(alignment: .leading, spacing: 5) {
        if let unreachableNote = presentation?.unreachableNote {
          Text(unreachableNote)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(appearance.caution)
            .fixedSize(horizontal: false, vertical: true)
        }
        if let goalText {
          decisionField(label: "Goal", text: goalText, tone: appearance.inkSecondary)
        }
        if let whyText {
          decisionField(label: compiled != nil ? "Situation" : "Why it needs you", text: whyText, tone: appearance.ink)
        }
        if let prStory = compiled?.pr?.userStory, !prStory.isEmpty {
          decisionField(label: "PR Story", text: prStory, tone: appearance.inkSecondary)
        }
        if let resolvedDecisionText {
          decisionField(label: "Decision", text: resolvedDecisionText, tone: appearance.inkSecondary)
        }
        if let media = presentation?.view.media, !media.isEmpty {
          NeedsYouMediaGallery(media: media, compact: true)
        }
        if !additionalOpenQuestions.isEmpty {
          VStack(alignment: .leading, spacing: 3) {
            ForEach(Array(additionalOpenQuestions.enumerated()), id: \.offset) { idx, item in
              decisionField(
                label: "Also open (Q\(idx + 2) of \(additionalOpenQuestions.count + 1))",
                text: item.question,
                tone: appearance.inkSecondary
              )
            }
          }
        }
        if let recommendationText {
          decisionField(label: "Recommended", text: recommendationText, tone: appearance.accent)
        }
      }

      if let extraDetailsText {
        VStack(alignment: .leading, spacing: 5) {
          Button {
            withAnimation(.easeInOut(duration: 0.15)) {
              showFullDetails.toggle()
            }
          } label: {
            HStack(spacing: 4) {
              Image(systemName: showFullDetails ? "chevron.up" : "chevron.down")
                .font(.system(size: 9, weight: .semibold))
              Text(showFullDetails ? "Hide full details" : "Show full details")
                .font(.system(size: 10.5, weight: .semibold))
            }
            .foregroundStyle(appearance.accent)
          }
          .buttonStyle(.plain)

          if showFullDetails {
            Text(extraDetailsText)
              .font(.system(size: 11))
              .foregroundStyle(appearance.inkSecondary)
              .fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
              .padding(8)
              .frame(maxWidth: .infinity, alignment: .leading)
              .background(appearance.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
          }
        }
      }

      if let note = fleet.notes[question.id] {
        Text(note.text)
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(note.isError ? appearance.alert : appearance.accent)
          .fixedSize(horizontal: false, vertical: true)
      }

      // Primary decision option buttons — stacked full-width so long labels NEVER clip
      VStack(alignment: .leading, spacing: 5) {
        if let presentation, !presentation.buttons.isEmpty {
          ForEach(Array(presentation.buttons.prefix(4))) { btn in
            Button {
              if btn.needsCustomInput {
                replyPromptHint = "Enter details for \"\(btn.label)\"…"
                showReplyBox = true
              } else {
                Task { await fleet.answerQuestion(question, option: btn.value) }
              }
            } label: {
              HStack(spacing: 6) {
                Text(btn.label)
                  .font(.system(size: 11.5, weight: btn.recommended ? .semibold : .medium))
                  .multilineTextAlignment(.leading)
                  .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if btn.needsCustomInput {
                  Image(systemName: "text.bubble")
                    .font(.system(size: 10))
                    .opacity(0.8)
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, 9)
              .padding(.vertical, 6)
              .foregroundStyle(btn.recommended ? appearance.accentForeground : appearance.ink)
              .background(
                btn.recommended ? appearance.accent : appearance.surfaceActive,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                  .strokeBorder(btn.recommended ? appearance.accent : appearance.edgeStrong, lineWidth: 0.5)
              )
            }
            .buttonStyle(.plain)
            .disabled(busy)
          }
        } else {
          ForEach(Array(question.tappableOptions.prefix(4).enumerated()), id: \.offset) { idx, opt in
            let label = question.label(for: opt)
            let isPrimary = idx == 0
            Button {
              if opt == "Answer question" {
                replyPromptHint = "Custom reply…"
                showReplyBox = true
              } else if let mergeOp = SupervisorThreadInspectorView.mergeOp(option: opt, card: card) {
                Task { await fleet.actOnCard(question, op: mergeOp, value: opt) }
              } else {
                Task { await fleet.answerQuestion(question, option: opt) }
              }
            } label: {
              Text(label)
                .font(.system(size: 11.5, weight: isPrimary ? .semibold : .medium))
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .foregroundStyle(isPrimary ? appearance.accentForeground : appearance.ink)
                .background(
                  isPrimary ? appearance.accent : appearance.surfaceActive,
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .overlay(
                  RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(isPrimary ? appearance.accent : appearance.edgeStrong, lineWidth: 0.5)
                )
            }
            .buttonStyle(.plain)
            .disabled(busy)
          }
        }
      }

      // Utility footer row: Reply · Open Chat · View PR · Dismiss (never clipped)
      HStack(spacing: 10) {
        Button {
          replyPromptHint = nil
          showReplyBox.toggle()
        } label: {
          Label("Reply", systemImage: "arrowshape.turn.up.left")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(appearance.inkSecondary)
        }
        .buttonStyle(.plain)
        .disabled(busy)

        if let tk = question.threadKey {
          Button {
            onOpenThread(tk)
          } label: {
            Label("Open Chat", systemImage: "bubble.left")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(appearance.inkSecondary)
          }
          .buttonStyle(.plain)
        }

        if let prInfo {
          Button {
            NSWorkspace.shared.open(prInfo.url)
          } label: {
            Label("GitHub", systemImage: "arrow.up.right.square")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(appearance.inkSecondary)
          }
          .buttonStyle(.plain)
        }

        Spacer(minLength: 4)

        if busy {
          ProgressView().controlSize(.mini)
        }

        Button("Dismiss") {
          Task { await fleet.dismiss(question) }
        }
        .buttonStyle(.plain)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(appearance.muted)
        .disabled(busy)
      }
      .padding(.top, 2)

      if showReplyBox {
        HStack(spacing: 6) {
          TextField(replyPromptHint ?? "Custom reply…", text: $replyDraft)
            .textFieldStyle(.plain)
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.ink)
            .onSubmit { sendCustomReply() }
          Button("Send") {
            sendCustomReply()
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.mini)
          .disabled(busy || replyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(appearance.elevated, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.caution.opacity(0.07), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.caution.opacity(0.28), lineWidth: 0.5))
  }

  private func decisionField(label: String, text: String, tone: Color) -> some View {
    VStack(alignment: .leading, spacing: 1.5) {
      Text(label.uppercased())
        .font(.system(size: 9.5, weight: .bold))
        .foregroundStyle(appearance.muted)
        .tracking(0.3)
      Text(text)
        .font(.system(size: 11.5))
        .foregroundStyle(tone)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
    }
  }

  private func sendCustomReply() {
    let text = replyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !busy else { return }
    sendingReply = true
    Task {
      defer { sendingReply = false }
      let note = await fleet.sendWorkspaceQuestionReply(question, message: text)
      if !note.isError {
        replyDraft = ""
        replyPromptHint = nil
        showReplyBox = false
      }
    }
  }
}

// MARK: - Strategic Charter Card (Goal & Strategy)

private struct CharterChipFlow: Layout {
  var spacing: CGFloat = 5
  var lineSpacing: CGFloat = 5

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    guard !subviews.isEmpty else { return .zero }
    let maxWidth = proposal.width ?? .infinity
    var x: CGFloat = 0
    var y: CGFloat = 0
    var rowHeight: CGFloat = 0
    var usedWidth: CGFloat = 0

    for subview in subviews {
      let size = subview.sizeThatFits(ProposedViewSize(width: maxWidth.isFinite ? maxWidth : nil, height: nil))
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
      let size = subview.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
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

private struct ProjectStrategicCharterCard: View {
  let projectName: String
  let charter: FleetProjectCharter?
  var goal: String? = nil
  var hasExplicitGoal: Bool = false
  @ObservedObject var appearance: WorkspaceAppearanceStore
  let useElevatedSurface: Bool
  let onUpdateStrategy: (String) -> Void

  private var cleanedGoal: String? {
    guard let trimmed = goal?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }

  private var updatePrompt: String {
    "Let's review and update the strategic charter (goal, success criteria, metrics, strategy, and approval gates) for #\(projectName)."
  }

  private func modeTint(for charter: FleetProjectCharter) -> Color {
    switch charter.normalizedMode {
    case "continuous_iteration":
      return Color.purple
    case "milestone_ship":
      return Color.blue
    default:
      return appearance.muted
    }
  }

  var body: some View {
    if let charter, charter.hasContent {
      populatedCard(charter)
    } else if let cleanedGoal {
      goalOnlyCard(cleanedGoal)
    } else {
      emptySetButton
    }
  }

  private func goalOnlyCard(_ goalText: String) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 6) {
        HStack(spacing: 5) {
          Image(systemName: "scope")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(appearance.accent)
          Text("Goal")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
            .lineLimit(1)
        }
        if !hasExplicitGoal {
          Text("No explicit goal")
            .font(.system(size: 9.5, weight: .medium))
            .foregroundStyle(appearance.caution)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(appearance.caution.opacity(0.12), in: Capsule())
        }
        Spacer(minLength: 4)
        Button {
          onUpdateStrategy(updatePrompt)
        } label: {
          Text("Update Goal")
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(appearance.accent)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(appearance.accent.opacity(0.10), in: Capsule())
            .overlay(Capsule().strokeBorder(appearance.accent.opacity(0.28), lineWidth: 0.5))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .help("Ask Supervisor to refine the goal and strategy for #\(projectName)")
      }
      Text(goalText)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(appearance.ink)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      useElevatedSurface ? appearance.elevated : appearance.surface,
      in: RoundedRectangle(cornerRadius: 8, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
    )
  }

  private var emptySetButton: some View {
    HStack(spacing: 8) {
      Button {
        onUpdateStrategy(updatePrompt)
      } label: {
        HStack(spacing: 5) {
          Image(systemName: "scope")
            .font(.system(size: 10, weight: .semibold))
          Text("Set Goal & Strategy")
            .font(.system(size: 11, weight: .medium))
        }
        .foregroundStyle(appearance.inkSecondary)
        .padding(.horizontal, 9)
        .padding(.vertical, 4.5)
        .background(
          useElevatedSurface ? appearance.elevated : appearance.surface,
          in: Capsule()
        )
        .overlay(
          Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
        )
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .help("Ask Supervisor to define a goal, strategy, and metrics for #\(projectName)")
      if !hasExplicitGoal {
        Text("No explicit goal set")
          .font(.system(size: 10, weight: .medium))
          .foregroundStyle(appearance.muted)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(appearance.surfaceActive, in: Capsule())
          .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
      }
      Spacer(minLength: 0)
    }
  }

  private func populatedCard(_ charter: FleetProjectCharter) -> some View {
    let tint = modeTint(for: charter)
    let isMutedMode = charter.normalizedMode == "ongoing_ops"
    let metricChips: [(icon: String, text: String)] =
      charter.metrics.map { ("chart.line.uptrend.xyaxis", $0) }
      + charter.successCriteria.map { ("checkmark.circle", $0) }
    let shownChips = Array(metricChips.prefix(4))
    let extraCount = max(0, metricChips.count - shownChips.count)

    return VStack(alignment: .leading, spacing: 7) {
      // Header row: Goal & Strategy + Mode pill + optional Cadence badge (wraps cleanly in narrow panes) + Update Strategy button
      HStack(alignment: .top, spacing: 6) {
        CharterChipFlow(spacing: 6, lineSpacing: 4) {
          HStack(spacing: 5) {
            Image(systemName: "scope")
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(isMutedMode ? appearance.inkSecondary : tint)
            Text("Goal & Strategy")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(appearance.ink)
              .lineLimit(1)
          }
          .fixedSize(horizontal: true, vertical: false)

          Text(charter.modeLabel)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(isMutedMode ? appearance.inkSecondary : tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(
              isMutedMode ? appearance.surfaceActive : tint.opacity(0.14),
              in: Capsule()
            )
            .overlay(
              Capsule().strokeBorder(
                isMutedMode ? appearance.edgeStrong : tint.opacity(0.3),
                lineWidth: 0.5
              )
            )
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)

          if let cadenceLabel = charter.cadenceLabel {
            Text(cadenceLabel)
              .font(.system(size: 9.5, weight: .medium))
              .foregroundStyle(appearance.muted)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(appearance.surfaceActive, in: Capsule())
              .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
          }
        }

        Spacer(minLength: 4)

        Button {
          onUpdateStrategy(updatePrompt)
        } label: {
          Text("Update Strategy")
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(appearance.accent)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(appearance.accent.opacity(0.10), in: Capsule())
            .overlay(Capsule().strokeBorder(appearance.accent.opacity(0.28), lineWidth: 0.5))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .help("Ask Supervisor to review and update the strategic charter for #\(projectName)")
      }

      if let objective = charter.objective, !objective.isEmpty {
        VStack(alignment: .leading, spacing: 1.5) {
          Text("OBJECTIVE")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(appearance.muted)
            .tracking(0.35)
          Text(objective)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(appearance.ink)
            .lineLimit(3)
            .fixedSize(horizontal: false, vertical: true)
        }
      } else if let cleanedGoal {
        VStack(alignment: .leading, spacing: 1.5) {
          Text("GOAL")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(appearance.muted)
            .tracking(0.35)
          Text(cleanedGoal)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(appearance.ink)
            .lineLimit(3)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if let strategy = charter.strategy, !strategy.isEmpty {
        VStack(alignment: .leading, spacing: 1.5) {
          Text("STRATEGY")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(appearance.muted)
            .tracking(0.35)
          Text(strategy)
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.inkSecondary)
            .lineLimit(3)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if !shownChips.isEmpty {
        CharterChipFlow(spacing: 5, lineSpacing: 5) {
          ForEach(Array(shownChips.enumerated()), id: \.offset) { _, chip in
            HStack(spacing: 4) {
              Image(systemName: chip.icon)
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(appearance.muted)
              Text(chip.text)
                .font(.system(size: 10.5))
                .foregroundStyle(appearance.inkSecondary)
                .lineLimit(1)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(
              useElevatedSurface ? appearance.surface : appearance.surfaceActive,
              in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .overlay(
              RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(appearance.edge, lineWidth: 0.5)
            )
          }
          if extraCount > 0 {
            Text("+\(extraCount) more")
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(appearance.muted)
              .padding(.horizontal, 6)
              .padding(.vertical, 3)
          }
        }
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      useElevatedSurface ? appearance.elevated : appearance.surface,
      in: RoundedRectangle(cornerRadius: 8, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(isMutedMode ? appearance.edge : tint.opacity(0.26), lineWidth: 0.5)
    )
  }
}

// MARK: - 3x/Day Chief-of-Staff Brief Schedule Popover

private struct MacBriefSchedulePopoverView: View {
  @ObservedObject var supervisor: SharedSupervisorClient
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  @State private var config: BriefScheduleConfig = BriefScheduleConfig(
    ok: true,
    enabled: true,
    timezone: TimeZone.current.identifier,
    slots: [
      BriefScheduleSlot(id: "morning", label: "Morning", dailyAt: "08:30", enabled: true),
      BriefScheduleSlot(id: "midday", label: "Midday", dailyAt: "13:00", enabled: true),
      BriefScheduleSlot(id: "evening", label: "Evening", dailyAt: "18:30", enabled: true)
    ]
  )
  @State private var isLoading: Bool = true
  @State private var isSaving: Bool = false
  @State private var runningSlotId: String? = nil
  @State private var statusBanner: String? = nil
  @State private var errorBanner: String? = nil

  private var preferredRunSlotId: String {
    config.slots.first(where: \.enabled)?.id ?? config.slots.first?.id ?? "morning"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .center, spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          Text("3×/day Chief-of-Staff Briefs")
            .font(WorkspaceTheme.Typography.headline)
            .foregroundStyle(appearance.ink)
          Text("Timezone: \(config.timezone)")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(appearance.muted)
        }
        Spacer()
        Toggle("", isOn: $config.enabled)
          .labelsHidden()
          .toggleStyle(.switch)
          .controlSize(.small)
      }

      Divider()

      if isLoading {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Loading brief schedule…")
            .font(WorkspaceTheme.Typography.secondary)
            .foregroundStyle(appearance.muted)
        }
        .padding(.vertical, 8)
      } else {
        VStack(alignment: .leading, spacing: 8) {
          ForEach($config.slots) { $slot in
            HStack(spacing: 8) {
              Toggle(isOn: $slot.enabled) {
                VStack(alignment: .leading, spacing: 1) {
                  Text(slot.label)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(appearance.ink)
                  if let meta = slotMetaText(slot) {
                    Text(meta)
                      .font(.system(size: 10.5))
                      .foregroundStyle(appearance.muted)
                      .lineLimit(1)
                  }
                }
              }
              .toggleStyle(.checkbox)
              .disabled(!config.enabled)

              Spacer(minLength: 6)

              TextField("HH:MM", text: $slot.dailyAt)
                .textFieldStyle(.roundedBorder)
                .font(WorkspaceTheme.Typography.dataMono)
                .frame(width: 68)
                .multilineTextAlignment(.center)
                .disabled(!config.enabled || !slot.enabled)

              Button {
                runSlot(slot.id)
              } label: {
                if runningSlotId == slot.id {
                  ProgressView()
                    .controlSize(.small)
                    .scaleEffect(0.75)
                } else {
                  Image(systemName: "play.fill")
                    .font(.system(size: 10, weight: .semibold))
                }
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
              .disabled(runningSlotId != nil)
              .help("Run \(slot.label) brief now")
            }
          }
        }
      }

      if let statusBanner {
        Text(statusBanner)
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(appearance.accent)
      }
      if let errorBanner {
        Text(errorBanner)
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(appearance.alert)
      }

      Divider()

      HStack(spacing: 8) {
        Button {
          runSlot(preferredRunSlotId)
        } label: {
          HStack(spacing: 5) {
            if runningSlotId != nil {
              ProgressView()
                .controlSize(.small)
                .scaleEffect(0.75)
            } else {
              Image(systemName: "sparkles")
                .font(.system(size: 11, weight: .semibold))
            }
            Text("Run Brief Now")
              .font(.system(size: 12, weight: .medium))
          }
        }
        .buttonStyle(.bordered)
        .disabled(isLoading || runningSlotId != nil)

        Spacer()

        Button {
          saveSchedule()
        } label: {
          HStack(spacing: 5) {
            if isSaving {
              ProgressView()
                .controlSize(.small)
                .scaleEffect(0.75)
            }
            Text("Save")
              .font(.system(size: 12, weight: .semibold))
          }
        }
        .buttonStyle(.borderedProminent)
        .tint(appearance.accent)
        .disabled(isLoading || isSaving)
      }
    }
    .padding(14)
    .frame(width: 340)
    .task {
      await loadSchedule()
    }
  }

  private func slotMetaText(_ slot: BriefScheduleSlot) -> String? {
    var parts: [String] = []
    if let status = slot.lastRunStatus, !status.isEmpty {
      parts.append("Last: \(status)")
    }
    if let nextRun = slot.nextRunAt.flatMap(FleetWatching.parseDate) {
      let formatter = DateFormatter()
      formatter.timeStyle = .short
      formatter.dateStyle = .none
      parts.append("Next \(formatter.string(from: nextRun))")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  private func loadSchedule() async {
    isLoading = true
    errorBanner = nil
    defer { isLoading = false }
    do {
      config = try await supervisor.fetchBriefSchedule()
    } catch {
      errorBanner = "Could not load schedule: \(error.localizedDescription)"
    }
  }

  private func saveSchedule() {
    guard !isSaving else { return }
    isSaving = true
    statusBanner = nil
    errorBanner = nil
    let snapshot = config
    Task { @MainActor in
      defer { isSaving = false }
      do {
        config = try await supervisor.updateBriefSchedule(snapshot)
        statusBanner = "Saved brief schedule"
      } catch {
        errorBanner = "Save failed: \(error.localizedDescription)"
      }
    }
  }

  private func runSlot(_ slotId: String) {
    guard runningSlotId == nil else { return }
    runningSlotId = slotId
    statusBanner = nil
    errorBanner = nil
    Task { @MainActor in
      defer { runningSlotId = nil }
      do {
        let res = try await supervisor.runBriefNow(slotId: slotId)
        statusBanner = res.queued == true ? "Brief queued (\(slotId))" : "Brief triggered (\(slotId))"
      } catch {
        errorBanner = "Run failed: \(error.localizedDescription)"
      }
    }
  }
}
