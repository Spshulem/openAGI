import SupervisorChannelsKit
import SwiftUI

// MARK: - 4-Stage Project Lifecycle Model

/// Spencer's 4-stage honest project lifecycle model:
/// - `waitingOnYou`: genuine open decisions or real escalated owner blockers
/// - `movingForward`: agents actively executing, CI checks running, Supervisor auto-recovering, or active agent work
/// - `idle` ("Quiet"): no active agents, no open questions, no owner blockers, not yet marked 100% done
/// - `done`: when `approvedDone == true` (or Hub explicitly marks done with no open items)
enum ProjectBoardStage: String, CaseIterable, Equatable, Hashable, Sendable {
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

    var systemImage: String {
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
        guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !normalized.isEmpty else {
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

enum ProjectBoardFilter: String, CaseIterable, Identifiable, Equatable, Sendable {
    case all = "All"
    case pinned = "Pinned"
    case waitingOnYou = "Waiting on You"
    case movingForward = "Moving Forward"
    case waitingCI = "Waiting CI"
    case idle = "Quiet"
    case done = "100% Done"

    var id: String { rawValue }
}

struct ProjectBoardPR: Identifiable, Equatable, Sendable {
    let id: String
    let ref: String?
    let label: String
    let title: String?
    let url: URL?
    let ciStatus: String?
    let threadKey: String?
}

struct ProjectBoardDecision: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let threadKey: String?
    let kind: String?
    let body: String?
    let goal: String?
    let recommendation: String?
    let options: [String]?

    init(
        id: String,
        title: String,
        threadKey: String? = nil,
        kind: String? = nil,
        body: String? = nil,
        goal: String? = nil,
        recommendation: String? = nil,
        options: [String]? = nil
    ) {
        self.id = id
        self.title = title
        self.threadKey = threadKey
        self.kind = kind
        self.body = body
        self.goal = goal
        self.recommendation = recommendation
        self.options = options
    }
}

struct ProjectBoardItem: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let repo: String?
    let isPinned: Bool
    let approvedDone: Bool
    let priority: String?
    let stage: ProjectBoardStage
    let stageReason: String
    let headline: String?
    let goal: String?
    let hasExplicitGoal: Bool
    let matchers: [String]
    let activeGoal: String?
    let nextAction: String?
    let runningCount: Int
    let waitingCiCount: Int
    let needsYouCount: Int
    let blockedCount: Int
    let totalThreads: Int
    let openPrs: [ProjectBoardPR]
    let openPrCount: Int
    let decisions: [ProjectBoardDecision]
    let blockedItems: [FleetPortfolioBlockedItem]
    let waitingCiItems: [FleetPortfolioWaitingCIItem]
    let activeWork: [FleetPortfolioActiveWork]
    let threads: [FleetPortfolioThread]
    let latestActivityAt: Date?
    let charter: FleetProjectCharter?

    var priorityRank: Int {
        switch (priority ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "ASAP", "P0", "URGENT", "CRITICAL": return 4
        case "HIGH", "P1": return 3
        case "MEDIUM", "MED", "P2": return 2
        case "LOW", "P3": return 1
        default: return 0
        }
    }

    var displayPriority: String? {
        let trimmed = (priority ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let upper = trimmed.uppercased()
        if upper == "NORMAL" || upper == "NONE" { return nil }
        return upper
    }

    var totalNeedsYou: Int {
        max(needsYouCount, decisions.count)
    }

    var hasWaitingCI: Bool {
        if waitingCiCount > 0 || !waitingCiItems.isEmpty { return true }
        return openPrs.contains { Self.isPendingCIState($0.ciStatus) }
    }

    var isWorking: Bool {
        stage == .movingForward || runningCount > 0
    }

    var isBlocked: Bool {
        blockedCount > 0 || !blockedItems.isEmpty
    }

    var needsAttention: Bool {
        stage == .waitingOnYou
    }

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
        if waitingCiCount > 0 {
            parts.append("\(waitingCiCount) CI")
        } else if openPrCount > 0 && parts.count < 2 {
            parts.append("\(openPrCount) PR\(openPrCount == 1 ? "" : "s")")
        }
        if parts.isEmpty {
            if approvedDone && stage == .done { return "Approved done" }
            if totalThreads > 0 { return "\(totalThreads) chat\(totalThreads == 1 ? "" : "s")" }
            if stage == .idle { return "Quiet" }
            return "No active agent"
        }
        return parts.prefix(2).joined(separator: " · ")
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

    static func isRunningThreadState(_ state: String?) -> Bool {
        let s = (state ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return s == "running" || s == "local-verify" || s == "initializing"
    }

    static func isWaitingCIThreadState(_ state: String?) -> Bool {
        let s = (state ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return s == "waiting-ci" || s == "waiting_ci"
    }

    /// Real blocker thread states ONLY (never historical `idle-no-pr`, `stopped`, routine `pr-not-ready`, or generic `stalled`).
    static func isRealBlockedThreadState(_ state: String?) -> Bool {
        let s = (state ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return s == "infra-blocked" || s == "failed" || s == "error" || s == "blocked"
    }
}

struct ProjectStatusBoardSnapshot: Equatable, Sendable {
    let projects: [ProjectBoardItem]
    let pinnedCount: Int
    let waitingOnYouCount: Int
    let movingForwardCount: Int
    let waitingCiCount: Int
    let idleCount: Int
    let doneCount: Int
    let blockedCount: Int
    let needsYouCount: Int
    let runningAgentsCount: Int
    let briefPrompt: String?
    let shippedLast24hCount: Int?
    let autoUnblockingCount: Int?
    let missingGoalCount: Int?

    init(
        projects: [ProjectBoardItem],
        pinnedCount: Int,
        waitingOnYouCount: Int,
        movingForwardCount: Int,
        waitingCiCount: Int,
        idleCount: Int,
        doneCount: Int,
        blockedCount: Int,
        needsYouCount: Int,
        runningAgentsCount: Int,
        briefPrompt: String? = nil,
        shippedLast24hCount: Int? = nil,
        autoUnblockingCount: Int? = nil,
        missingGoalCount: Int? = nil
    ) {
        self.projects = projects
        self.pinnedCount = pinnedCount
        self.waitingOnYouCount = waitingOnYouCount
        self.movingForwardCount = movingForwardCount
        self.waitingCiCount = waitingCiCount
        self.idleCount = idleCount
        self.doneCount = doneCount
        self.blockedCount = blockedCount
        self.needsYouCount = needsYouCount
        self.runningAgentsCount = runningAgentsCount
        self.briefPrompt = briefPrompt
        self.shippedLast24hCount = shippedLast24hCount
        self.autoUnblockingCount = autoUnblockingCount
        self.missingGoalCount = missingGoalCount
    }

    func count(for filter: ProjectBoardFilter) -> Int {
        switch filter {
        case .all: return projects.count
        case .pinned: return pinnedCount
        case .waitingOnYou: return waitingOnYouCount
        case .movingForward: return movingForwardCount
        case .waitingCI: return projects.filter(\.hasWaitingCI).count
        case .idle: return idleCount
        case .done: return doneCount
        }
    }

    func filtered(by filter: ProjectBoardFilter, query: String) -> [ProjectBoardItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return projects.filter { item in
            let matchesFilter: Bool = {
                switch filter {
                case .all: return true
                case .pinned: return item.isPinned
                case .waitingOnYou: return item.stage == .waitingOnYou
                case .movingForward: return item.stage == .movingForward
                case .waitingCI: return item.hasWaitingCI
                case .idle: return item.stage == .idle
                case .done: return item.stage == .done
                }
            }()
            guard matchesFilter else { return false }
            guard !trimmed.isEmpty else { return true }
            if item.name.lowercased().contains(trimmed) { return true }
            if item.id.lowercased().contains(trimmed) { return true }
            if item.stageReason.lowercased().contains(trimmed) { return true }
            if let repo = item.repo?.lowercased(), repo.contains(trimmed) { return true }
            if let headline = item.headline?.lowercased(), headline.contains(trimmed) { return true }
            if let goal = item.goal?.lowercased(), goal.contains(trimmed) { return true }
            if item.matchers.contains(where: { $0.lowercased().contains(trimmed) }) { return true }
            if let goal = item.activeGoal?.lowercased(), goal.contains(trimmed) { return true }
            if let next = item.nextAction?.lowercased(), next.contains(trimmed) { return true }
            if let charter = item.charter {
                if let obj = charter.objective?.lowercased(), obj.contains(trimmed) { return true }
                if let strat = charter.strategy?.lowercased(), strat.contains(trimmed) { return true }
                if charter.metrics.contains(where: { $0.lowercased().contains(trimmed) }) { return true }
                if charter.successCriteria.contains(where: { $0.lowercased().contains(trimmed) }) { return true }
            }
            if item.decisions.contains(where: { d in
                d.title.lowercased().contains(trimmed)
                    || (d.goal?.lowercased().contains(trimmed) ?? false)
                    || (d.body?.lowercased().contains(trimmed) ?? false)
                    || (d.recommendation?.lowercased().contains(trimmed) ?? false)
            }) { return true }
            if item.blockedItems.contains(where: { b in
                b.title.lowercased().contains(trimmed)
                    || (b.reason?.lowercased().contains(trimmed) ?? false)
                    || (b.blockerDetail?.lowercased().contains(trimmed) ?? false)
                    || (b.goal?.lowercased().contains(trimmed) ?? false)
                    || (b.supervisorTried?.lowercased().contains(trimmed) ?? false)
                    || (b.prRef?.lowercased().contains(trimmed) ?? false)
            }) { return true }
            if item.waitingCiItems.contains(where: { ci in
                ci.title.lowercased().contains(trimmed)
                    || (ci.prRef?.lowercased().contains(trimmed) ?? false)
            }) { return true }
            if item.activeWork.contains(where: { aw in
                aw.goal.lowercased().contains(trimmed)
                    || (aw.nextAction?.lowercased().contains(trimmed) ?? false)
                    || (aw.prRef?.lowercased().contains(trimmed) ?? false)
            }) { return true }
            if item.openPrs.contains(where: {
                $0.label.lowercased().contains(trimmed)
                    || ($0.ref?.lowercased().contains(trimmed) ?? false)
                    || ($0.title?.lowercased().contains(trimmed) ?? false)
            }) { return true }
            if item.threads.contains(where: { t in
                (t.title?.lowercased().contains(trimmed) ?? false)
                    || (t.prRef?.lowercased().contains(trimmed) ?? false)
            }) { return true }
            return false
        }
    }

    /// Derives Spencer's honest 4-stage lifecycle for a project:
    /// - `.waitingOnYou`: ONLY when there is a real open Needs You question or non-auto-retrying owner blocker.
    /// - `.movingForward`: ONLY when agents are running, CI checks are running, Supervisor is auto-recovering, or active agent work is in flight (or explicit Hub `.movingForward`).
    /// - `.idle` ("Quiet"): no active agents, no open questions, no owner blockers, and not marked done (even if stale open PRs or tracked backlog work exist).
    /// - `.done`: when `approvedDone == true` (or Hub explicitly marks done with no open items and `approvedDoneExplicit != false`).
    static func deriveStage(
        hubStage: String?,
        approvedDone: Bool,
        approvedDoneExplicit: Bool? = nil,
        isPinned: Bool,
        needsYou: Int,
        decisionsCount: Int,
        blockedCount: Int,
        autoRecoveringCount: Int = 0,
        agentWorkCount: Int = 0,
        running: Int,
        waitingCI: Int,
        hasOpenPRs: Bool,
        activeWorkCount: Int
    ) -> ProjectBoardStage {
        if needsYou > 0 || decisionsCount > 0 {
            return .waitingOnYou
        }
        if blockedCount > 0 {
            return .waitingOnYou
        }
        if running > 0 || waitingCI > 0 || autoRecoveringCount > 0 || agentWorkCount > 0 {
            return .movingForward
        }
        if approvedDone {
            return .done
        }
        if let explicit = ProjectBoardStage.fromHubStage(hubStage) {
            switch explicit {
            case .movingForward:
                return .movingForward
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
        decisions: [ProjectBoardDecision],
        blockedItems: [FleetPortfolioBlockedItem],
        waitingCiItems: [FleetPortfolioWaitingCIItem],
        openPrs: [ProjectBoardPR],
        activeGoal: String?,
        runningCount: Int,
        waitingCiCount: Int,
        blockedCount: Int,
        headline: String?
    ) -> String {
        let cleanedExplicit = nonEmpty(explicitReason)
        let isSpecificExplicit: Bool = {
            guard let text = cleanedExplicit else { return false }
            if isLegacyQuietDirectionReason(text) { return false }
            if isGenericHubCountReason(text) { return false }
            if stage == .movingForward && text.lowercased().hasPrefix("quiet") { return false }
            return true
        }()

        if stage == .idle {
            if isSpecificExplicit, let text = cleanedExplicit {
                return text
            }
            if !openPrs.isEmpty {
                return "Idle — \(openPrs.count) open PR\(openPrs.count == 1 ? "" : "s"), no active agent"
            }
            return "Quiet — no active work or pending decisions"
        }
        if isSpecificExplicit, let text = cleanedExplicit {
            return text
        }
        if let firstDecision = decisions.first {
            return firstDecision.title
        }
        if let firstOwnerBlock = blockedItems.first(where: { !$0.isAutoRecovering }) {
            let detail = nonEmpty(firstOwnerBlock.blockerDetail) ?? nonEmpty(firstOwnerBlock.reason) ?? firstOwnerBlock.title
            return "Blocked: \(detail)"
        }
        if runningCount > 0, let goal = nonEmpty(activeGoal) {
            return goal
        }
        if let firstAuto = blockedItems.first(where: \.isAutoRecovering) {
            let badge = firstAuto.autoRecoveryBadgeLabel ?? "Auto-recovering"
            let detail = nonEmpty(firstAuto.blockerDetail) ?? firstAuto.title
            return "\(badge) · \(detail)"
        }
        if let firstCI = waitingCiItems.first {
            if let ref = firstCI.shortPrRef {
                return "Waiting on CI · \(ref)"
            }
            return "Waiting on CI · \(firstCI.title)"
        }
        if let goal = nonEmpty(activeGoal) {
            return goal
        }
        if stage == .done {
            return approvedDone ? "Confirmed 100% done" : "Done"
        }
        if let firstPR = openPrs.first {
            return "Open PR · \(firstPR.label)"
        }
        if let h = nonEmpty(headline), !h.lowercased().hasPrefix("quiet"), !isGenericHubCountReason(h) {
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
        if waitingCiCount > 0 {
            return "\(waitingCiCount) check\(waitingCiCount == 1 ? "" : "s") waiting on CI"
        }
        if stage == .movingForward {
            return "Moving forward"
        }
        return "Quiet — no active work or pending decisions"
    }

    static func build(
        portfolio: FleetPortfolio?,
        hierarchy: FleetHierarchyResponse?,
        fleetState: FleetState?,
        actedCardIDs: Set<String> = [],
        liveStateAuthoritative: Bool = false
    ) -> ProjectStatusBoardSnapshot {
        struct Draft {
            let key: String
            var name: String
            var repo: String?
            var isPinned: Bool = false
            var approvedDone: Bool = false
            var approvedDoneExplicit: Bool? = nil
            var priority: String?
            var explicitStage: String?
            var explicitStageReason: String?
            var explicitStatus: String?
            var explicitHeadline: String?
            var monitoringHeadline: String?
            var goal: String?
            var hasExplicitGoal: Bool? = nil
            var matchers: [String] = []
            var seenMatchers: Set<String> = []
            var activeGoal: String?
            var nextAction: String?
            var runningCount: Int = 0
            var waitingCiCount: Int = 0
            var agentWorkCount: Int = 0
            var needsYouCount: Int = 0
            var explicitBlockedCount: Int? = nil
            var totalThreads: Int = 0
            var reportedOpenPrCount: Int = 0
            var fallbackThreadTitle: String?
            var fallbackThemeName: String?
            var latestActivityAt: Date?
            var decisions: [ProjectBoardDecision] = []
            var seenDecisionIDs: Set<String> = []
            var prs: [ProjectBoardPR] = []
            var seenPRKeys: Set<String> = []
            var blockedItems: [FleetPortfolioBlockedItem] = []
            var seenBlockedKeys: Set<String> = []
            var hasHubBlockedItemsField: Bool = false
            var waitingCiItems: [FleetPortfolioWaitingCIItem] = []
            var seenWaitingCiKeys: Set<String> = []
            var activeWork: [FleetPortfolioActiveWork] = []
            var seenActiveWorkIDs: Set<String> = []
            var threads: [FleetPortfolioThread] = []
            var seenThreadKeys: Set<String> = []
            var charter: FleetProjectCharter? = nil

            mutating func preferName(_ candidate: String) {
                let clean = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !clean.isEmpty else { return }
                let curHasUpper = name.rangeOfCharacter(from: .uppercaseLetters) != nil
                let candHasUpper = clean.rangeOfCharacter(from: .uppercaseLetters) != nil
                if name.isEmpty || (!curHasUpper && candHasUpper) {
                    name = clean
                }
            }

            mutating func recordActivity(_ date: Date?) {
                guard let date else { return }
                if let current = latestActivityAt {
                    if date > current { latestActivityAt = date }
                } else {
                    latestActivityAt = date
                }
            }

            mutating func addDecision(
                id: String,
                title: String,
                threadKey: String?,
                kind: String?,
                body: String? = nil,
                goal: String? = nil,
                recommendation: String? = nil,
                options: [String]? = nil
            ) {
                let cleanID = id.trimmingCharacters(in: .whitespacesAndNewlines)
                let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !cleanID.isEmpty, seenDecisionIDs.insert(cleanID).inserted else { return }
                decisions.append(ProjectBoardDecision(
                    id: cleanID,
                    title: cleanTitle.isEmpty ? "Needs your decision" : cleanTitle,
                    threadKey: threadKey,
                    kind: kind,
                    body: ProjectStatusBoardSnapshot.nonEmpty(body),
                    goal: ProjectStatusBoardSnapshot.nonEmpty(goal),
                    recommendation: ProjectStatusBoardSnapshot.nonEmpty(recommendation),
                    options: options
                ))
            }

            mutating func addPR(
                ref: String?,
                number: Int?,
                title: String?,
                explicitURL: String?,
                ciStatus: String?,
                threadKey: String? = nil
            ) {
                let trimmedRef = (ref ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let effectiveRef: String? = {
                    if !trimmedRef.isEmpty { return trimmedRef }
                    if let number, number > 0 { return "#\(number)" }
                    return nil
                }()
                let resolvedURL = GitHubPRLink.url(
                    fromRef: effectiveRef,
                    fallbackRepo: repo,
                    explicitURL: explicitURL
                )
                let label: String = {
                    if let effectiveRef {
                        if let hashIndex = effectiveRef.lastIndex(of: "#") {
                            let suffix = String(effectiveRef[hashIndex...])
                            if suffix.count > 1 { return "PR \(suffix)" }
                        }
                        return effectiveRef
                    }
                    if let number, number > 0 { return "PR #\(number)" }
                    if let title, !title.isEmpty { return title }
                    return "PR"
                }()
                let dedupeKey = (resolvedURL?.absoluteString ?? effectiveRef ?? label).lowercased()
                guard !dedupeKey.isEmpty, seenPRKeys.insert(dedupeKey).inserted else { return }
                prs.append(ProjectBoardPR(
                    id: dedupeKey,
                    ref: effectiveRef,
                    label: label,
                    title: ProjectStatusBoardSnapshot.nonEmpty(title),
                    url: resolvedURL,
                    ciStatus: ProjectStatusBoardSnapshot.nonEmpty(ciStatus),
                    threadKey: ProjectStatusBoardSnapshot.nonEmpty(threadKey)
                ))
            }

            mutating func addBlockedItem(_ item: FleetPortfolioBlockedItem) {
                let key = (item.threadKey ?? item.prRef ?? item.id).lowercased()
                guard !key.isEmpty, seenBlockedKeys.insert(key).inserted else { return }
                blockedItems.append(item)
            }

            mutating func addWaitingCIItem(_ item: FleetPortfolioWaitingCIItem) {
                let key = (item.prRef ?? item.threadKey ?? item.id).lowercased()
                guard !key.isEmpty, seenWaitingCiKeys.insert(key).inserted else { return }
                waitingCiItems.append(item)
            }

            mutating func addActiveWork(_ item: FleetPortfolioActiveWork) {
                guard !item.id.isEmpty, seenActiveWorkIDs.insert(item.id).inserted else { return }
                activeWork.append(item)
            }

            mutating func addThread(_ item: FleetPortfolioThread) {
                let k = item.key.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !k.isEmpty, seenThreadKeys.insert(k).inserted else { return }
                threads.append(item)
            }
        }

        var drafts: [String: Draft] = [:]

        func canonicalKey(explicit: String?, repo: String?, workspace: String? = nil) -> (key: String, display: String)? {
            let norm = SupervisorChannelGrouping.normalizeProject(
                explicit: explicit,
                repo: repo,
                workspace: workspace
            ).trimmingCharacters(in: .whitespacesAndNewlines)
            let key = norm.lowercased()
            guard !key.isEmpty, key != "general" else { return nil }
            return (key, norm)
        }

        func ensureDraft(key: String, display: String) -> Draft {
            if var existing = drafts[key] {
                existing.preferName(display)
                drafts[key] = existing
                return existing
            }
            let created = Draft(key: key, name: display)
            drafts[key] = created
            return created
        }

        let liveActionableCards: [SupervisorCard] = {
            guard let fleetState else { return [] }
            return SupervisorFormat.allActionableCards(fleetState).filter { card in
                !AppModel.isCardTombstoned(card, tombstones: actedCardIDs)
            }
        }()
        let hasAuthoritativeLiveDecisions = fleetState != nil && (liveStateAuthoritative || !liveActionableCards.isEmpty)
        var portfolioQuestionMetaByID: [String: FleetPortfolioQuestion] = [:]
        if let portfolio {
            for proj in portfolio.projects {
                for q in proj.openQuestions {
                    portfolioQuestionMetaByID[q.id] = q
                }
            }
        }

        // 1. Primary source: GET /fleet/api/portfolio
        if let portfolio {
            for proj in portfolio.projects {
                guard let resolved = canonicalKey(explicit: proj.name, repo: proj.repo) else { continue }
                var draft = ensureDraft(key: resolved.key, display: resolved.display)
                if draft.repo == nil, let r = nonEmpty(proj.repo) { draft.repo = r }
                if proj.pinned == true { draft.isPinned = true }
                if let explicitDone = proj.approvedDone {
                    draft.approvedDoneExplicit = explicitDone
                    if explicitDone { draft.approvedDone = true }
                }
                if draft.priority == nil, let p = nonEmpty(proj.priority) { draft.priority = p }
                if draft.explicitStage == nil, let st = nonEmpty(proj.stage) { draft.explicitStage = st }
                if draft.explicitStageReason == nil, let sr = nonEmpty(proj.stageReason) { draft.explicitStageReason = sr }
                if draft.explicitStatus == nil, let s = nonEmpty(proj.status) { draft.explicitStatus = s }
                if draft.explicitHeadline == nil, let h = nonEmpty(proj.headline) { draft.explicitHeadline = h }
                if draft.goal == nil, let g = nonEmpty(proj.goal) { draft.goal = g }
                if let explicitGoal = proj.hasExplicitGoal {
                    draft.hasExplicitGoal = explicitGoal
                }
                for m in proj.matchers ?? [] {
                    if let cleanM = nonEmpty(m), draft.seenMatchers.insert(cleanM.lowercased()).inserted {
                        draft.matchers.append(cleanM)
                    }
                }
                if let ch = proj.charter, (draft.charter == nil || ch.hasContent) {
                    draft.charter = ch
                }

                draft.runningCount = max(draft.runningCount, proj.counts.running)
                draft.waitingCiCount = max(draft.waitingCiCount, proj.counts.waitingCi)
                draft.agentWorkCount = max(draft.agentWorkCount, max(proj.counts.agentWork ?? 0, proj.counts.prNotReady ?? 0))
                let unactedPortfolioQuestions = proj.openQuestions.filter { q in
                    !actedCardIDs.contains(q.id) && !actedCardIDs.contains("question:\(q.id)")
                }
                let removedPortfolioQuestions = proj.openQuestions.count - unactedPortfolioQuestions.count
                if !hasAuthoritativeLiveDecisions {
                    let adjustedPortfolioNeedsYou = max(
                        max(0, proj.counts.needsYou - removedPortfolioQuestions) + proj.counts.orphanedNeedsHuman,
                        unactedPortfolioQuestions.count
                    )
                    draft.needsYouCount = max(draft.needsYouCount, adjustedPortfolioNeedsYou)
                }
                // Real blocked count ONLY (NEVER historical `idle-no-pr` `stalled`!).
                if let explicitBlocked = proj.counts.blocked {
                    draft.explicitBlockedCount = max(draft.explicitBlockedCount ?? 0, explicitBlocked)
                }
                draft.totalThreads = max(draft.totalThreads, max(proj.counts.total, proj.threads.count))
                if let reportedPRs = proj.counts.openPrs {
                    draft.reportedOpenPrCount = max(draft.reportedOpenPrCount, reportedPRs)
                }

                if let iso = nonEmpty(proj.latestActivityAt) {
                    draft.recordActivity(CachedISO8601Parser.parse(iso))
                }

                for q in unactedPortfolioQuestions {
                    if !hasAuthoritativeLiveDecisions {
                        draft.addDecision(
                            id: q.id,
                            title: q.title,
                            threadKey: q.threadKey,
                            kind: q.kind,
                            body: q.body,
                            goal: q.goal,
                            recommendation: q.recommendation,
                            options: q.options
                        )
                    }
                    if let prRef = nonEmpty(q.prRef) {
                        draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil, threadKey: q.threadKey)
                    }
                }

                if let explicitBlockedItems = proj.blockedItems {
                    draft.hasHubBlockedItemsField = true
                    for blocker in explicitBlockedItems {
                        draft.addBlockedItem(blocker)
                    }
                }

                for ciItem in proj.waitingCiItems ?? [] {
                    draft.addWaitingCIItem(ciItem)
                }

                for work in proj.activeWork {
                    draft.addActiveWork(work)
                    if draft.activeGoal == nil, let g = nonEmpty(work.goal) {
                        draft.activeGoal = g
                    }
                    if draft.nextAction == nil, let n = nonEmpty(work.nextAction) {
                        draft.nextAction = n
                    }
                    if let blocker = nonEmpty(work.blocker), !draft.hasHubBlockedItemsField {
                        draft.addBlockedItem(FleetPortfolioBlockedItem(
                            threadKey: work.ownerThreadKey,
                            title: nonEmpty(work.goal) ?? "Active goal blocked",
                            prRef: work.prRef,
                            prUrl: nil,
                            state: "blocked",
                            reason: blocker,
                            recommendedAction: nil,
                            lastActivityAt: nil,
                            goal: nonEmpty(work.goal)
                        ))
                    }
                    if let prRef = nonEmpty(work.prRef) {
                        draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil, threadKey: work.ownerThreadKey)
                    }
                }

                if let openPrs = proj.openPrs {
                    draft.reportedOpenPrCount = max(draft.reportedOpenPrCount, openPrs.count)
                    for pr in openPrs {
                        let st = (pr.state ?? "OPEN").uppercased()
                        guard st != "MERGED" && st != "CLOSED" else { continue }
                        draft.addPR(
                            ref: pr.ref,
                            number: pr.number,
                            title: pr.title,
                            explicitURL: pr.url,
                            ciStatus: pr.ciStatus,
                            threadKey: pr.threadKey
                        )
                        if ProjectBoardItem.isPendingCIState(pr.ciStatus) {
                            draft.addWaitingCIItem(FleetPortfolioWaitingCIItem(
                                threadKey: pr.threadKey,
                                title: nonEmpty(pr.title) ?? pr.shortRef ?? "Waiting on CI",
                                prRef: pr.ref,
                                prUrl: pr.url,
                                ciState: pr.ciStatus ?? "PENDING",
                                lastActivityAt: nil
                            ))
                        } else if ProjectBoardItem.isFailingCIState(pr.ciStatus), !draft.hasHubBlockedItemsField, proj.counts.blocked == nil, (proj.blockedItems ?? []).isEmpty {
                            draft.addBlockedItem(FleetPortfolioBlockedItem(
                                threadKey: pr.threadKey,
                                title: nonEmpty(pr.title) ?? pr.shortRef ?? "PR CI Failing",
                                prRef: pr.ref,
                                prUrl: pr.url,
                                state: "ci-failed",
                                reason: "CI failing on \(pr.shortRef ?? "PR")",
                                recommendedAction: "Inspect failing CI checks",
                                lastActivityAt: nil
                            ))
                        }
                    }
                }

                for th in proj.threads {
                    draft.addThread(th)
                    if let iso = nonEmpty(th.lastActivityAt) {
                        draft.recordActivity(CachedISO8601Parser.parse(iso))
                    }
                    if draft.fallbackThreadTitle == nil, let title = nonEmpty(th.title) {
                        draft.fallbackThreadTitle = title
                    }
                    if let prRef = nonEmpty(th.prRef) {
                        draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil, threadKey: th.key)
                    }
                    if ProjectBoardItem.isWaitingCIThreadState(th.state) {
                        draft.addWaitingCIItem(FleetPortfolioWaitingCIItem(
                            threadKey: th.key,
                            title: nonEmpty(th.title) ?? th.key,
                            prRef: th.prRef,
                            prUrl: nil,
                            ciState: "PENDING",
                            lastActivityAt: th.lastActivityAt
                        ))
                    } else if ProjectBoardItem.isRealBlockedThreadState(th.state), !th.muted, !draft.hasHubBlockedItemsField, (proj.blockedItems ?? []).isEmpty {
                        draft.addBlockedItem(FleetPortfolioBlockedItem(
                            threadKey: th.key,
                            title: nonEmpty(th.title) ?? th.key,
                            prRef: th.prRef,
                            prUrl: nil,
                            state: th.state,
                            reason: nonEmpty(th.reason) ?? "Session \(th.state ?? "blocked")",
                            recommendedAction: nil,
                            lastActivityAt: th.lastActivityAt
                        ))
                    }
                }

                drafts[resolved.key] = draft
            }
        }

        // 2. Hierarchy enrichment & fallback (ensures all pinned projects appear)
        if let hierarchy {
            for proj in hierarchy.projects {
                guard let resolved = canonicalKey(explicit: proj.name, repo: proj.repo) else { continue }
                var draft = ensureDraft(key: resolved.key, display: resolved.display)
                if draft.repo == nil, let r = nonEmpty(proj.repo) { draft.repo = r }
                if proj.pinned { draft.isPinned = true }
                if let explicitDone = proj.approvedDone {
                    if draft.approvedDoneExplicit == nil { draft.approvedDoneExplicit = explicitDone }
                    if explicitDone { draft.approvedDone = true }
                }
                if draft.priority == nil, let p = nonEmpty(proj.priority) { draft.priority = p }
                if draft.monitoringHeadline == nil, let h = nonEmpty(proj.monitoringHeadline) { draft.monitoringHeadline = h }
                if draft.goal == nil, let g = nonEmpty(proj.goal) { draft.goal = g }

                draft.runningCount = max(draft.runningCount, proj.counts.running)
                if !hasAuthoritativeLiveDecisions && actedCardIDs.isEmpty {
                    draft.needsYouCount = max(draft.needsYouCount, proj.needsYouCount)
                }
                draft.totalThreads = max(draft.totalThreads, proj.counts.total)

                if let prSummary = proj.prSummary {
                    draft.reportedOpenPrCount = max(draft.reportedOpenPrCount, prSummary.open)
                    // Never double-inflate explicitBlockedCount with routine `prSummary.ciFailing`
                    // when Hub already classifies real `counts.blocked`.
                    if draft.explicitBlockedCount == nil, prSummary.blocked > 0 {
                        draft.explicitBlockedCount = prSummary.blocked
                    }
                }

                if let activeWork = proj.activeWork {
                    if draft.explicitBlockedCount == nil, activeWork.blocked > 0 {
                        draft.explicitBlockedCount = max(draft.explicitBlockedCount ?? 0, activeWork.blocked)
                    }
                    for item in activeWork.items {
                        draft.addActiveWork(FleetPortfolioActiveWork(
                            id: item.id,
                            goal: item.goal,
                            nextAction: item.nextAction,
                            prRef: item.prRef,
                            state: item.state,
                            blocker: item.blocker,
                            urgency: item.urgency
                        ))
                        if draft.activeGoal == nil, let g = nonEmpty(item.goal) {
                            draft.activeGoal = g
                        }
                        if draft.nextAction == nil, let n = nonEmpty(item.nextAction) {
                            draft.nextAction = n
                        }
                        if let prRef = nonEmpty(item.prRef) {
                            draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil)
                        }
                    }
                }

                for theme in proj.themes {
                    if draft.fallbackThemeName == nil,
                       theme.name.caseInsensitiveCompare("General & Standalone") != .orderedSame,
                       theme.name.caseInsensitiveCompare(draft.name) != .orderedSame {
                        draft.fallbackThemeName = theme.name
                    }
                    for prRef in theme.prRefs where !prRef.isEmpty {
                        draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil)
                    }
                    for session in theme.sessions {
                        if draft.fallbackThreadTitle == nil, let t = nonEmpty(session.title) {
                            draft.fallbackThreadTitle = t
                        }
                        for prRef in session.prRefs where !prRef.isEmpty {
                            draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil)
                        }
                    }
                }

                drafts[resolved.key] = draft
            }
        }

        // 3. Live FleetState enrichment & authoritative open decisions (cards, open PR URLs, thread states)
        if let fleetState {
            for card in liveActionableCards {
                guard let resolved = canonicalKey(explicit: card.project, repo: card.repo, workspace: card.workspace) else { continue }
                var draft = ensureDraft(key: resolved.key, display: resolved.display)
                if draft.repo == nil, let r = nonEmpty(card.repo) { draft.repo = r }
                let decisionID = card.questionId ?? card.id
                let meta = portfolioQuestionMetaByID[decisionID] ?? portfolioQuestionMetaByID[card.id]
                draft.addDecision(
                    id: decisionID,
                    title: card.decisionHeadline ?? card.headline,
                    threadKey: card.threadKey ?? card.threadKeys.first,
                    kind: card.kindLabel ?? meta?.kind,
                    body: meta?.body,
                    goal: meta?.goal,
                    recommendation: meta?.recommendation,
                    options: meta?.options ?? (card.options.isEmpty ? nil : card.options)
                )
                draft.needsYouCount = hasAuthoritativeLiveDecisions
                    ? draft.decisions.count
                    : max(draft.needsYouCount, draft.decisions.count)
                if let prRef = nonEmpty(card.prRef) {
                    draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: card.prUrl, ciStatus: card.ciState, threadKey: card.threadKey)
                }
                drafts[resolved.key] = draft
            }

            let threads = fleetState.snapshot?.threads ?? []
            if !threads.isEmpty {
                var threadTotalsByKey: [String: (running: Int, waitingCi: Int, total: Int)] = [:]
                for thread in threads {
                    guard let resolved = canonicalKey(explicit: thread.project, repo: thread.repo, workspace: thread.workspace) else { continue }
                    var draft = ensureDraft(key: resolved.key, display: resolved.display)
                    if draft.repo == nil, let r = nonEmpty(thread.repo) { draft.repo = r }
                    draft.recordActivity(thread.lastActivityAt)

                    let threadTitle = SupervisorFormat.name(thread).trimmingCharacters(in: .whitespacesAndNewlines)
                    draft.addThread(FleetPortfolioThread(
                        key: thread.key,
                        title: threadTitle.isEmpty ? thread.key : threadTitle,
                        state: thread.state,
                        reason: thread.reason,
                        prRef: thread.pr?.ref,
                        hasOpenQuestion: false,
                        muted: false,
                        lastActivityAt: nil
                    ))

                    var counts = threadTotalsByKey[resolved.key] ?? (0, 0, 0)
                    counts.total += 1
                    let st = (thread.state ?? "").lowercased()
                    if thread.live || ProjectBoardItem.isRunningThreadState(st) {
                        counts.running += 1
                    } else if ProjectBoardItem.isWaitingCIThreadState(st) {
                        counts.waitingCi += 1
                        draft.addWaitingCIItem(FleetPortfolioWaitingCIItem(
                            threadKey: thread.key,
                            title: threadTitle.isEmpty ? thread.key : threadTitle,
                            prRef: thread.pr?.ref,
                            prUrl: thread.pr?.url,
                            ciState: thread.pr?.ci?.state ?? "PENDING",
                            lastActivityAt: nil
                        ))
                    } else if ProjectBoardItem.isRealBlockedThreadState(st), !draft.hasHubBlockedItemsField, draft.blockedItems.isEmpty {
                        draft.addBlockedItem(FleetPortfolioBlockedItem(
                            threadKey: thread.key,
                            title: threadTitle.isEmpty ? thread.key : threadTitle,
                            prRef: thread.pr?.ref,
                            prUrl: thread.pr?.url,
                            state: thread.state,
                            reason: nonEmpty(thread.reason) ?? "Session \(thread.state ?? "blocked")",
                            recommendedAction: nil,
                            lastActivityAt: nil
                        ))
                    }
                    threadTotalsByKey[resolved.key] = counts

                    if draft.fallbackThreadTitle == nil && !threadTitle.isEmpty {
                        draft.fallbackThreadTitle = threadTitle
                    }

                    if let pr = thread.pr {
                        let prState = (pr.state ?? "OPEN").uppercased()
                        if prState != "MERGED" && prState != "CLOSED" {
                            draft.addPR(
                                ref: pr.ref,
                                number: nil,
                                title: pr.title,
                                explicitURL: pr.url,
                                ciStatus: pr.ci?.state,
                                threadKey: thread.key
                            )
                            if ProjectBoardItem.isPendingCIState(pr.ci?.state) {
                                draft.addWaitingCIItem(FleetPortfolioWaitingCIItem(
                                    threadKey: thread.key,
                                    title: nonEmpty(pr.title) ?? threadTitle,
                                    prRef: pr.ref,
                                    prUrl: pr.url,
                                    ciState: pr.ci?.state ?? "PENDING",
                                    lastActivityAt: nil
                                ))
                            } else if ProjectBoardItem.isFailingCIState(pr.ci?.state), !draft.hasHubBlockedItemsField, draft.explicitBlockedCount == nil, draft.blockedItems.isEmpty {
                                draft.addBlockedItem(FleetPortfolioBlockedItem(
                                    threadKey: thread.key,
                                    title: nonEmpty(pr.title) ?? threadTitle,
                                    prRef: pr.ref,
                                    prUrl: pr.url,
                                    state: "ci-failed",
                                    reason: "CI failing on \(pr.ref ?? "PR")",
                                    recommendedAction: "Inspect failing CI check",
                                    lastActivityAt: nil
                                ))
                            }
                        }
                    }

                    drafts[resolved.key] = draft
                }

                for (key, counts) in threadTotalsByKey {
                    guard var draft = drafts[key] else { continue }
                    draft.runningCount = max(draft.runningCount, counts.running)
                    draft.waitingCiCount = max(draft.waitingCiCount, counts.waitingCi)
                    draft.totalThreads = max(draft.totalThreads, counts.total)
                    drafts[key] = draft
                }
            }
        }

        let items: [ProjectBoardItem] = drafts.values.compactMap { draft in
            let autoRecoveringCount = draft.blockedItems.filter(\.isAutoRecovering).count
            let nonAutoBlockedItemsCount = draft.blockedItems.count - autoRecoveringCount
            let rawBlockedCount = draft.explicitBlockedCount ?? draft.blockedItems.count
            let effectiveBlockedCount = draft.blockedItems.isEmpty
                ? rawBlockedCount
                : max(nonAutoBlockedItemsCount, max(0, rawBlockedCount - autoRecoveringCount))
            let effectiveWaitingCiCount = max(draft.waitingCiCount, draft.waitingCiItems.count)

            let hasActivity = draft.totalThreads > 0
                || draft.runningCount > 0
                || effectiveWaitingCiCount > 0
                || draft.needsYouCount > 0
                || effectiveBlockedCount > 0
                || autoRecoveringCount > 0
                || draft.agentWorkCount > 0
                || draft.activeGoal != nil
                || !draft.prs.isEmpty
                || draft.approvedDone
                || (draft.charter?.hasContent == true)
            guard draft.isPinned || hasActivity else { return nil }

            let effectiveHubStage: String? = {
                let raw = draft.explicitStage ?? draft.explicitStatus
                if (hasAuthoritativeLiveDecisions || !actedCardIDs.isEmpty),
                   draft.needsYouCount == 0,
                   draft.decisions.isEmpty,
                   ProjectBoardStage.fromHubStage(raw) == .waitingOnYou {
                    return nil
                }
                return raw
            }()

            let stage = deriveStage(
                hubStage: effectiveHubStage,
                approvedDone: draft.approvedDone,
                approvedDoneExplicit: draft.approvedDoneExplicit,
                isPinned: draft.isPinned,
                needsYou: draft.needsYouCount,
                decisionsCount: draft.decisions.count,
                blockedCount: effectiveBlockedCount,
                autoRecoveringCount: autoRecoveringCount,
                agentWorkCount: draft.agentWorkCount,
                running: draft.runningCount,
                waitingCI: effectiveWaitingCiCount,
                hasOpenPRs: !draft.prs.isEmpty,
                activeWorkCount: draft.activeWork.count
            )

            let headline: String? = {
                if let h = draft.explicitHeadline { return h }
                if let h = draft.monitoringHeadline { return h }
                if let firstDecision = draft.decisions.first { return firstDecision.title }
                if let g = draft.activeGoal { return g }
                if let g = draft.goal { return g }
                if let t = draft.fallbackThreadTitle { return t }
                return draft.fallbackThemeName
            }()

            let stageReason = synthesizeStageReason(
                explicitReason: draft.explicitStageReason,
                stage: stage,
                isPinned: draft.isPinned,
                approvedDone: draft.approvedDone,
                decisions: draft.decisions,
                blockedItems: draft.blockedItems,
                waitingCiItems: draft.waitingCiItems,
                openPrs: draft.prs,
                activeGoal: draft.activeGoal ?? draft.goal,
                runningCount: draft.runningCount,
                waitingCiCount: effectiveWaitingCiCount,
                blockedCount: effectiveBlockedCount,
                headline: headline
            )

            let openPrCount = max(draft.prs.count, draft.reportedOpenPrCount)
            let resolvedGoal = draft.goal ?? nonEmpty(draft.charter?.objective)
            let resolvedHasExplicitGoal = draft.hasExplicitGoal ?? (resolvedGoal != nil)

            return ProjectBoardItem(
                id: draft.key,
                name: draft.name,
                repo: draft.repo,
                isPinned: draft.isPinned,
                approvedDone: draft.approvedDone,
                priority: draft.priority,
                stage: stage,
                stageReason: stageReason,
                headline: headline,
                goal: resolvedGoal,
                hasExplicitGoal: resolvedHasExplicitGoal,
                matchers: draft.matchers,
                activeGoal: draft.activeGoal ?? draft.goal,
                nextAction: draft.nextAction,
                runningCount: draft.runningCount,
                waitingCiCount: effectiveWaitingCiCount,
                needsYouCount: max(draft.needsYouCount, draft.decisions.count),
                blockedCount: effectiveBlockedCount,
                totalThreads: draft.totalThreads,
                openPrs: draft.prs,
                openPrCount: openPrCount,
                decisions: draft.decisions,
                blockedItems: draft.blockedItems,
                waitingCiItems: draft.waitingCiItems,
                activeWork: draft.activeWork,
                threads: draft.threads,
                latestActivityAt: draft.latestActivityAt,
                charter: draft.charter
            )
        }.sorted { lhs, rhs in
            if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
            if lhs.stage.urgencyRank != rhs.stage.urgencyRank { return lhs.stage.urgencyRank > rhs.stage.urgencyRank }
            if lhs.totalNeedsYou != rhs.totalNeedsYou { return lhs.totalNeedsYou > rhs.totalNeedsYou }
            if lhs.blockedCount != rhs.blockedCount { return lhs.blockedCount > rhs.blockedCount }
            if lhs.priorityRank != rhs.priorityRank { return lhs.priorityRank > rhs.priorityRank }
            if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
            if lhs.waitingCiCount != rhs.waitingCiCount { return lhs.waitingCiCount > rhs.waitingCiCount }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }

        let pinnedCount = items.filter(\.isPinned).count
        let waitingOnYouCount = items.filter { $0.stage == .waitingOnYou }.count
        let movingForwardCount = items.filter { $0.stage == .movingForward }.count
        let idleCount = items.filter { $0.stage == .idle }.count
        let doneCount = items.filter { $0.stage == .done }.count
        let blockedTotal = items.reduce(0) { $0 + $1.blockedCount }
        let needsYouTotal = items.reduce(0) { $0 + $1.totalNeedsYou }
        let waitingCiTotal = items.reduce(0) { $0 + $1.waitingCiCount }
        let runningAgentsTotal = items.reduce(0) { $0 + $1.runningCount }

        return ProjectStatusBoardSnapshot(
            projects: items,
            pinnedCount: pinnedCount,
            waitingOnYouCount: waitingOnYouCount,
            movingForwardCount: movingForwardCount,
            waitingCiCount: waitingCiTotal,
            idleCount: idleCount,
            doneCount: doneCount,
            blockedCount: blockedTotal,
            needsYouCount: needsYouTotal,
            runningAgentsCount: runningAgentsTotal,
            briefPrompt: portfolio?.briefPrompt,
            shippedLast24hCount: portfolio?.summary?.shippedLast24hCount ?? portfolio?.totals.shippedLast24hCount,
            autoUnblockingCount: portfolio?.summary?.autoUnblockingCount ?? portfolio?.totals.autoUnblockingCount,
            missingGoalCount: portfolio?.summary?.missingGoalCount
                ?? items.filter { !$0.hasExplicitGoal && ($0.isPinned || $0.stage != .done) }.count
        )
    }

    static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

// MARK: - Compact 3-Stage Projects Status Board View

struct ProjectsStatusBoardView: View {
    var embedded: Bool = false
    var onSelectProject: ((String) -> Void)? = nil
    var onOpenNeedsYou: ((String?, String?) -> Void)? = nil
    var onOpenThread: ((String) -> Void)? = nil

    @Environment(AppModel.self) private var model
    @Environment(\.appCanvas) private var canvas
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var selectedFilter: ProjectBoardFilter = .all
    @State private var searchText: String = ""
    @State private var inspectedProjectID: String? = nil
    @State private var showBriefScheduleSheet: Bool = false

    nonisolated static func buildSupervisorBriefPrompt(for snapshot: ProjectStatusBoardSnapshot) -> String {
        if let hubPrompt = snapshot.briefPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
           !hubPrompt.isEmpty {
            return hubPrompt
        }
        let pinnedNames = snapshot.projects.filter(\.isPinned).map(\.name)
        let pinnedContext = pinnedNames.isEmpty
            ? ""
            : " Cover ALL \(pinnedNames.count) pinned projects (\(pinnedNames.joined(separator: ", ")))."
        var extraMetrics: [String] = []
        if let shipped = snapshot.shippedLast24hCount, shipped > 0 {
            extraMetrics.append("\(shipped) shipped in last 24h")
        }
        if let autoUnblocking = snapshot.autoUnblockingCount, autoUnblocking > 0 {
            extraMetrics.append("\(autoUnblocking) auto-unblocking")
        }
        let extraSuffix = extraMetrics.isEmpty ? "" : "; \(extraMetrics.joined(separator: ", "))"
        return "Chief-of-Staff portfolio brief (\(snapshot.waitingOnYouCount) waiting, \(snapshot.runningAgentsCount) running, \(snapshot.blockedCount) blocked\(extraSuffix)).\(pinnedContext) Keep it concise: what needs my call, 24h wins, and any dropped balls."
    }

    nonisolated static func buildAuditGoalsPrompt(for snapshot: ProjectStatusBoardSnapshot) -> String {
        let missing = snapshot.projects.filter { !$0.hasExplicitGoal && ($0.isPinned || $0.stage != .done) }
        if missing.isEmpty {
            return "Audit project goals across all pinned and active projects, verify each has a crisp, up-to-date goal and success criteria, and propose any updates to save."
        }
        let names = missing.map { "#\($0.name)" }.joined(separator: ", ")
        return "Audit all pinned and active projects missing explicit goals (\(missing.count): \(names)). For each one, inspect recent context/PRs/threads, propose a crisp 1-sentence goal (and charter mode/metrics if helpful), and save the approved goals."
    }

    private var snapshot: ProjectStatusBoardSnapshot {
        ProjectStatusBoardSnapshot.build(
            portfolio: model.latestFleetPortfolio,
            hierarchy: model.latestFleetHierarchy,
            fleetState: model.latestFleetState,
            actedCardIDs: model.activeActedCardIDs,
            liveStateAuthoritative: model.latestFleetState != nil
        )
    }

    private var isInitialLoading: Bool {
        model.latestFleetPortfolio == nil
            && model.latestFleetHierarchy == nil
            && model.latestFleetState == nil
    }

    private var inspectedProject: ProjectBoardItem? {
        guard let id = inspectedProjectID else { return nil }
        return snapshot.projects.first { $0.id == id }
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        let currentSnapshot = snapshot
        let visibleProjects = currentSnapshot.filtered(by: selectedFilter, query: searchText)

        Group {
            if embedded {
                boardContent(snapshot: currentSnapshot, visibleProjects: visibleProjects)
            } else {
                boardContent(snapshot: currentSnapshot, visibleProjects: visibleProjects)
                    .navigationTitle("Projects")
                    .navigationBarTitleDisplayMode(.inline)
                    .searchable(text: $searchText, prompt: "Search projects, blockers, PRs")
            }
        }
        .background(canvas)
        .task {
            await refreshBoard(force: false)
        }
        .sheet(isPresented: Binding(
            get: { inspectedProject != nil },
            set: { if !$0 { inspectedProjectID = nil } }
        )) {
            if let item = inspectedProject {
                ProjectDetailSheet(
                    item: item,
                    onOpenProject: { projectName in
                        inspectedProjectID = nil
                        openProject(projectName)
                    },
                    onOpenNeedsYou: { questionID, threadKey in
                        inspectedProjectID = nil
                        openNeedsYou(questionID: questionID, threadKey: threadKey)
                    },
                    onOpenThread: { threadKey in
                        inspectedProjectID = nil
                        openThread(threadKey)
                    },
                    onClose: {
                        inspectedProjectID = nil
                    }
                )
                .environment(model)
            }
        }
        .sheet(isPresented: $showBriefScheduleSheet) {
            iOSBriefScheduleSheet()
                .environment(model)
        }
        .accessibilityIdentifier("projects-status-board")
    }

    private func boardContent(
        snapshot currentSnapshot: ProjectStatusBoardSnapshot,
        visibleProjects: [ProjectBoardItem]
    ) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                briefActionsHeader(currentSnapshot)
                summaryStrip(currentSnapshot)

                if embedded {
                    inlineSearchBar
                }

                filterChipsBar(currentSnapshot)

                if isInitialLoading {
                    loadingPlaceholderRows
                } else if visibleProjects.isEmpty {
                    emptyBoardState(totalProjects: currentSnapshot.projects.count)
                } else {
                    VStack(spacing: 6) {
                        ForEach(visibleProjects) { item in
                            compactProjectRow(item)
                        }
                    }
                }
            }
            .padding(.horizontal, Theme.gutter)
            .padding(.top, 10)
            .padding(.bottom, 24)
        }
        .refreshable {
            await refreshBoard(force: true)
        }
    }

    // MARK: - Chief-of-Staff Brief & 3x/Day Schedule Header

    private func briefActionsHeader(_ current: ProjectStatusBoardSnapshot) -> some View {
        VStack(spacing: 6) {
            Button {
                let prompt = Self.buildSupervisorBriefPrompt(for: current)
                let supervisorConv = model.conversations.selected(.supervisor)
                Task {
                    await supervisorConv.send(prompt)
                }
                model.workspaceChannel = .general
                model.requestedChatThread = .supervisor
                if !embedded {
                    model.selectedTab = .chat
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "sparkles")
                        .font(.caption.weight(.semibold))
                    Text("Ask Supervisor for Brief")
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(accentPalette.onAccentColor)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity)
                .background(accentPalette.color, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("projects-ask-brief-button")

            HStack(spacing: 8) {
                Button {
                    let prompt = Self.buildAuditGoalsPrompt(for: current)
                    let supervisorConv = model.conversations.selected(.supervisor)
                    Task {
                        await supervisorConv.send(prompt)
                    }
                    model.workspaceChannel = .general
                    model.requestedChatThread = .supervisor
                    if !embedded {
                        model.selectedTab = .chat
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "target")
                            .font(.caption.weight(.semibold))
                        Text("Audit Goals")
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                        if let missing = current.missingGoalCount, missing > 0 {
                            Text("\(missing)")
                                .font(.caption2.weight(.bold).monospacedDigit())
                                .foregroundStyle(Theme.caution)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Theme.caution.opacity(0.16), in: Capsule())
                        }
                    }
                    .foregroundStyle(Theme.ink)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("projects-audit-goals-button")

                Button {
                    showBriefScheduleSheet = true
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "clock.badge.checkmark")
                            .font(.caption.weight(.semibold))
                        Text("3×/day Briefs")
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(Theme.ink)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("projects-brief-schedule-button")
            }
        }
    }

    // MARK: - Interactive Summary Strip (Waiting CI tappable!)

    private func summaryStrip(_ current: ProjectStatusBoardSnapshot) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                summaryPill(
                    label: "Waiting on You",
                    value: current.waitingOnYouCount,
                    tint: current.waitingOnYouCount > 0 ? Theme.caution : Theme.muted,
                    isActive: selectedFilter == .waitingOnYou,
                    id: "projects-summary-waiting-on-you"
                ) {
                    toggleFilter(.waitingOnYou)
                }

                summaryPill(
                    label: "Moving Forward",
                    value: current.movingForwardCount,
                    tint: current.movingForwardCount > 0 ? accentPalette.color : Theme.muted,
                    isActive: selectedFilter == .movingForward,
                    id: "projects-summary-moving-forward"
                ) {
                    toggleFilter(.movingForward)
                }

                summaryPill(
                    label: "Waiting CI",
                    value: current.waitingCiCount,
                    tint: current.waitingCiCount > 0 ? Color(red: 0.34, green: 0.65, blue: 1.0) : Theme.muted,
                    isActive: selectedFilter == .waitingCI,
                    id: "projects-summary-waiting-ci"
                ) {
                    toggleFilter(.waitingCI)
                }

                summaryPill(
                    label: "Pinned",
                    value: current.pinnedCount,
                    tint: current.pinnedCount > 0 ? Theme.ink : Theme.muted,
                    isActive: selectedFilter == .pinned,
                    id: "projects-summary-pinned"
                ) {
                    toggleFilter(.pinned)
                }

                summaryPill(
                    label: "Quiet",
                    value: current.idleCount,
                    tint: Theme.muted,
                    isActive: selectedFilter == .idle,
                    id: "projects-summary-quiet"
                ) {
                    toggleFilter(.idle)
                }

                summaryPill(
                    label: "100% Done",
                    value: current.doneCount,
                    tint: current.doneCount > 0 ? Color.green : Theme.muted,
                    isActive: selectedFilter == .done,
                    id: "projects-summary-done"
                ) {
                    toggleFilter(.done)
                }

                if model.isRefreshingPortfolio || model.isRefreshingFleet {
                    ProgressView()
                        .controlSize(.mini)
                        .padding(.leading, 4)
                }
            }
            .padding(.vertical, 1)
        }
        .accessibilityIdentifier("projects-board-summary")
    }

    private func summaryPill(
        label: String,
        value: Int,
        tint: Color,
        isActive: Bool,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text("\(value)")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .foregroundStyle(tint)
                Text(label)
                    .font(.caption2.weight(isActive ? .semibold : .medium))
                    .foregroundStyle(isActive ? Theme.ink : Theme.muted)
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(isActive ? Theme.surfaceActive : Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                    .strokeBorder(isActive ? tint.opacity(0.55) : Theme.edge, lineWidth: isActive ? 1 : Theme.hairlineWidth)
            )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityIdentifier(id)
    }

    private func toggleFilter(_ filter: ProjectBoardFilter) {
        withAnimation(.easeOut(duration: 0.15)) {
            selectedFilter = (selectedFilter == filter) ? .all : filter
        }
    }

    private var inlineSearchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: Theme.compactIconSize, weight: .regular))
                .foregroundStyle(Theme.muted)
            TextField("Search projects, blockers, PRs", text: $searchText)
                .font(.subheadline)
                .foregroundStyle(Theme.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            if !searchText.isEmpty {
                Button {
                    searchText = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
    }

    private func filterChipsBar(_ current: ProjectStatusBoardSnapshot) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                ForEach(ProjectBoardFilter.allCases) { filter in
                    let isSelected = selectedFilter == filter
                    let count = current.count(for: filter)
                    Button {
                        withAnimation(.easeOut(duration: 0.15)) {
                            selectedFilter = filter
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Text(filter.rawValue)
                                .font(.caption.weight(isSelected ? .semibold : .medium))
                                .lineLimit(1)
                            Text("\(count)")
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .opacity(isSelected ? 0.9 : 0.7)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .foregroundStyle(isSelected ? accentPalette.onAccentColor : Theme.ink)
                        .background(
                            isSelected ? accentPalette.color : Theme.surface,
                            in: Capsule()
                        )
                        .overlay(
                            Capsule().strokeBorder(
                                isSelected ? Color.clear : Theme.edge,
                                lineWidth: Theme.hairlineWidth
                            )
                        )
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityIdentifier("projects-board-filter-\(filter.rawValue.lowercased().replacingOccurrences(of: " ", with: "-"))")
                }
            }
            .padding(.vertical, 1)
        }
    }

    // MARK: - Compact 1-Line Project Row

    private func compactProjectRow(_ item: ProjectBoardItem) -> some View {
        let tint = stageColor(item.stage)
        let showWaitingCIPRs = selectedFilter == .waitingCI && (!item.waitingCiItems.isEmpty || !item.openPrs.isEmpty)

        return VStack(alignment: .leading, spacing: 6) {
            Button {
                inspectedProjectID = item.id
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    // Line 1: [Stage Dot] Name [Pin] [Priority] ... [Stage Pill]
                    HStack(alignment: .center, spacing: 6) {
                        Circle()
                            .fill(tint)
                            .frame(width: 7.5, height: 7.5)

                        Text(item.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)

                        if item.isPinned {
                            Image(systemName: "pin.fill")
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(accentPalette.color)
                        }

                        if let priority = item.displayPriority {
                            priorityBadge(priority)
                        }

                        Spacer(minLength: 6)

                        stagePill(item.stage, tint: tint)
                    }

                    // Line 2: [1-line status reason] · [Compact counts]
                    HStack(alignment: .center, spacing: 6) {
                        Text(item.stageReason)
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        Spacer(minLength: 6)

                        Text(item.compactCountsSummary)
                            .font(.caption2.weight(.medium).monospacedDigit())
                            .foregroundStyle(item.totalNeedsYou > 0 ? Theme.caution : (item.blockedCount > 0 ? Theme.alert : Theme.muted))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Image(systemName: "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(Theme.muted.opacity(0.6))
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            // When filtered to Waiting CI, surface clickable GitHub PR links right on the row!
            if showWaitingCIPRs {
                waitingCIPRStrip(item)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(
                    item.stage == .waitingOnYou && (item.totalNeedsYou > 0 || item.blockedCount > 0)
                        ? tint.opacity(0.32)
                        : Theme.edge,
                    lineWidth: Theme.hairlineWidth
                )
        )
        .accessibilityIdentifier("projects-board-card-\(item.id)")
    }

    private func waitingCIPRStrip(_ item: ProjectBoardItem) -> some View {
        let ciRefs = Set(item.waitingCiItems.compactMap { $0.prRef?.lowercased() })
        let extraPendingPRs = item.openPrs.filter { pr in
            let refKey = (pr.ref ?? "").lowercased()
            return !ciRefs.contains(refKey) && (ProjectBoardItem.isPendingCIState(pr.ciStatus) || item.waitingCiItems.isEmpty)
        }
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(item.waitingCiItems) { ci in
                    waitingCIChip(ci)
                }
                ForEach(extraPendingPRs) { pr in
                    prLinkChip(pr)
                }
            }
        }
    }

    @ViewBuilder
    private func waitingCIChip(_ ci: FleetPortfolioWaitingCIItem) -> some View {
        let ciBlue = Color(red: 0.34, green: 0.65, blue: 1.0)
        let label = HStack(spacing: 4) {
            Image(systemName: "clock.arrow.circlepath")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(ciBlue)
            Text(ci.shortPrRef ?? ci.title)
                .font(.caption2.weight(.medium).monospacedDigit())
                .foregroundStyle(Theme.ink)
                .lineLimit(1)
            if ci.githubURL != nil {
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(ciBlue)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(ciBlue.opacity(0.11), in: Capsule())
        .overlay(Capsule().strokeBorder(ciBlue.opacity(0.3), lineWidth: Theme.hairlineWidth))

        if let url = ci.githubURL {
            Link(destination: url) { label }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
        } else if let tk = ci.threadKey {
            Button { openThread(tk) } label: { label }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
        } else {
            label.fixedSize(horizontal: true, vertical: false)
        }
    }

    @ViewBuilder
    private func prLinkChip(_ pr: ProjectBoardPR) -> some View {
        let label = HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.pull")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(Color(red: 0.34, green: 0.65, blue: 1.0))
            Text(pr.label)
                .font(.caption2.weight(.medium).monospacedDigit())
                .foregroundStyle(Theme.ink)
                .lineLimit(1)
            if pr.url != nil {
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Theme.surfaceFill, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))

        if let url = pr.url {
            Link(destination: url) { label }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
        } else {
            label.fixedSize(horizontal: true, vertical: false)
        }
    }

    private func priorityBadge(_ priority: String) -> some View {
        let tint: Color = {
            switch priority {
            case "ASAP", "P0", "URGENT", "CRITICAL": return Theme.alert
            case "HIGH", "P1": return Theme.caution
            default: return Theme.muted
            }
        }()
        return Text(priority)
            .font(.system(size: 9, weight: .bold))
            .padding(.horizontal, 4.5)
            .padding(.vertical, 1.5)
            .foregroundStyle(tint)
            .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            .fixedSize(horizontal: true, vertical: false)
    }

    private func stagePill(_ stage: ProjectBoardStage, tint: Color) -> some View {
        HStack(spacing: 3.5) {
            Image(systemName: stage.systemImage)
                .font(.system(size: 8.5, weight: .semibold))
            Text(stage.shortLabel)
                .font(.caption2.weight(.semibold))
                .lineLimit(1)
        }
        .padding(.horizontal, 7.5)
        .padding(.vertical, 2.5)
        .foregroundStyle(tint)
        .background(tint.opacity(0.14), in: Capsule())
        .fixedSize(horizontal: true, vertical: false)
    }

    private func stageColor(_ stage: ProjectBoardStage) -> Color {
        switch stage {
        case .waitingOnYou: return Theme.caution
        case .movingForward: return accentPalette.color
        case .idle: return Theme.muted
        case .done: return Color.green
        }
    }

    private var loadingPlaceholderRows: some View {
        VStack(spacing: 8) {
            ForEach(0..<5, id: \.self) { _ in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        RoundedRectangle(cornerRadius: 4)
                            .fill(Theme.surfaceFill)
                            .frame(width: 120, height: 13)
                        Spacer()
                        RoundedRectangle(cornerRadius: 8)
                            .fill(Theme.surfaceFill)
                            .frame(width: 82, height: 18)
                    }
                    RoundedRectangle(cornerRadius: 4)
                        .fill(Theme.surfaceFill)
                        .frame(maxWidth: .infinity)
                        .frame(height: 11)
                }
                .padding(12)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                        .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                )
            }
        }
        .redacted(reason: .placeholder)
    }

    private func emptyBoardState(totalProjects: Int) -> some View {
        VStack(spacing: 10) {
            Image(systemName: totalProjects == 0 ? "folder" : "line.3.horizontal.decrease.circle")
                .font(.title2)
                .foregroundStyle(Theme.muted)
            Text(totalProjects == 0 ? "No active or pinned projects yet" : "No projects match \"\(selectedFilter.rawValue)\"")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.ink)
            Text(totalProjects == 0
                 ? "Pin projects or start an agent session to track live status here."
                 : "Try switching filters or clearing your search query.")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
            if selectedFilter != .all || !searchText.isEmpty {
                Button("Show All Projects") {
                    selectedFilter = .all
                    searchText = ""
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(accentPalette.color)
                .buttonStyle(.plain)
                .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 36)
        .padding(.horizontal, 20)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
    }

    private func openProject(_ projectName: String) {
        if let onSelectProject {
            onSelectProject(projectName)
            return
        }
        model.workspaceChannel = .project(projectName)
        model.requestedChatThread = .supervisor
        model.selectedTab = .chat
    }

    private func openNeedsYou(questionID: String?, threadKey: String?) {
        if let onOpenNeedsYou {
            onOpenNeedsYou(questionID, threadKey)
            return
        }
        if let questionID, !questionID.isEmpty {
            model.requestedFocusCardID = questionID
        }
        if let threadKey, !threadKey.isEmpty {
            model.requestedOpenThreadKey = threadKey
        }
        model.workspaceChannel = .needsYou
        model.requestedChatThread = .supervisor
        model.selectedTab = .chat
    }

    private func openThread(_ threadKey: String) {
        if let onOpenThread {
            onOpenThread(threadKey)
            return
        }
        model.requestedDirectConversationThreadKey = threadKey
        model.requestedChatThread = .supervisor
        model.selectedTab = .chat
    }

    private func refreshBoard(force: Bool) async {
        async let portfolioSync: Void = model.refreshPortfolio(force: force)
        async let fleetSync: Void = model.refreshFleet(force: force)
        _ = await (portfolioSync, fleetSync)
    }
}

// MARK: - Inline Project Detail Sheet (Stay on Board)

struct ProjectDetailSheet: View {
    let item: ProjectBoardItem
    let onOpenProject: (String) -> Void
    let onOpenNeedsYou: (String?, String?) -> Void
    let onOpenThread: (String) -> Void
    let onClose: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.appCanvas) private var canvas
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var supervisorPromptDraft: String = ""
    @State private var sentConfirmation: String? = nil
    @State private var busyCardIDs: Set<String> = []
    @State private var actionFeedback: String? = nil

    private var isUpdatingMeta: Bool {
        model.updatingProjectNames.contains(item.name.lowercased())
    }

    private var stageColor: Color {
        switch item.stage {
        case .waitingOnYou: return Theme.caution
        case .movingForward: return accentPalette.color
        case .idle: return Theme.muted
        case .done: return Color.green
        }
    }

    private var liveCardsForProject: [SupervisorCard] {
        guard let state = model.latestFleetState else { return [] }
        let allCards = model.actionableFleetCards(from: state)
        let targetKey = item.id.lowercased()
        let knownDecisionIDs = Set(item.decisions.map(\.id))
        let knownThreadKeys = Set(item.threads.map(\.key))
        return allCards.filter { card in
            if knownDecisionIDs.contains(card.id) { return true }
            if let qid = card.questionId, knownDecisionIDs.contains(qid) { return true }
            if let tk = card.threadKey, knownThreadKeys.contains(tk) { return true }
            if card.threadKeys.contains(where: { knownThreadKeys.contains($0) }) { return true }
            let norm = SupervisorChannelGrouping.normalizeProject(
                explicit: card.project,
                repo: card.repo,
                workspace: card.workspace
            ).lowercased()
            return norm == targetKey
        }
    }

    private var orphanedDecisions: [ProjectBoardDecision] {
        let liveIDs = Set(liveCardsForProject.flatMap { [$0.id, $0.questionId].compactMap { $0 } })
        return item.decisions.filter { !liveIDs.contains($0.id) }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        headerCard
                        outcomeSummaryCard
                        actionButtonsRow

                        if let feedback = actionFeedback {
                            Text(feedback)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(accentPalette.color)
                        }

                        strategicCharterSection

                        if item.stage == .idle {
                            quietProjectBar
                        }

                        if !liveCardsForProject.isEmpty || !orphanedDecisions.isEmpty {
                            pendingDecisionsSection
                        }

                        if !item.blockedItems.isEmpty {
                            blockedItemsSection
                        }

                        if !item.waitingCiItems.isEmpty || !item.openPrs.isEmpty {
                            waitingCIAndPRsSection
                        }

                        if !item.activeWork.isEmpty {
                            activeGoalsSection
                        }

                        if !item.threads.isEmpty {
                            agentChatsSection
                        }

                        if item.stage != .idle && liveCardsForProject.isEmpty && orphanedDecisions.isEmpty
                            && item.blockedItems.isEmpty && item.waitingCiItems.isEmpty
                            && item.openPrs.isEmpty && item.threads.isEmpty {
                            emptyDetailCard
                        }
                    }
                    .padding(.horizontal, Theme.gutter)
                    .padding(.top, 12)
                    .padding(.bottom, 16)
                }

                Rectangle()
                    .fill(Theme.edge)
                    .frame(height: Theme.hairlineWidth)

                messageSupervisorBar
            }
            .background(canvas)
            .navigationTitle("#\(item.name)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onClose)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("project-detail-sheet")
    }

    // MARK: - Header & Actions

    /// A quiet, scannable answer to the first question on a project page:
    /// what is the project trying to prove, and what happens next? Keep this
    /// above the detailed evidence so the owner never has to decode a dense
    /// status collage before finding the current outcome.
    private var outcomeSummaryCard: some View {
        let tint = stageColor
        let goal = ProjectStatusBoardSnapshot.nonEmpty(item.goal) ?? "No explicit goal recorded yet."
        let next = ProjectStatusBoardSnapshot.nonEmpty(item.nextAction)
            ?? ProjectStatusBoardSnapshot.nonEmpty(item.stageReason)
            ?? "Open the project evidence to choose the next step."

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: "scope")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tint)
                    Text("Project outcome")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                }
                Spacer(minLength: 4)
                Text(item.stage.label)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(tint)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(tint.opacity(0.13), in: Capsule())
            }

            VStack(alignment: .leading, spacing: 3) {
                Text("GOAL")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(Theme.muted)
                    .tracking(0.35)
                Text(goal)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(alignment: .top, spacing: 10) {
                outcomeMetric("Needs you", value: item.totalNeedsYou, tint: Theme.caution)
                outcomeMetric("Running", value: item.runningCount, tint: accentPalette.color)
                outcomeMetric("Open PRs", value: item.openPrCount, tint: Theme.muted)
            }

            VStack(alignment: .leading, spacing: 3) {
                Text("NEXT")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(Theme.muted)
                    .tracking(0.35)
                Text(next)
                    .font(.caption)
                    .foregroundStyle(Theme.ink.opacity(0.84))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(tint.opacity(0.24), lineWidth: Theme.hairlineWidth)
        )
        .accessibilityIdentifier("project-detail-outcome-summary")
    }

    private func outcomeMetric(_ title: String, value: Int, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("\(value)")
                .font(.headline.monospacedDigit())
                .foregroundStyle(tint)
            Text(title)
                .font(.caption2)
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var headerCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Circle().fill(stageColor).frame(width: 8, height: 8)
                Text("#\(item.name)")
                    .font(.headline)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                if item.isPinned {
                    Image(systemName: "pin.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(accentPalette.color)
                }
                Spacer(minLength: 4)
                HStack(spacing: 4) {
                    Image(systemName: item.stage.systemImage)
                        .font(.system(size: 9.5, weight: .semibold))
                    Text(item.stage.label)
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(stageColor)
                .padding(.horizontal, 8)
                .padding(.vertical, 3.5)
                .background(stageColor.opacity(0.14), in: Capsule())
                .fixedSize(horizontal: true, vertical: false)
            }

            if let repo = item.repo, !repo.isEmpty {
                Text(repo)
                    .font(.caption.monospaced())
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }

            Text(item.stageReason)
                .font(.subheadline)
                .foregroundStyle(Theme.ink.opacity(0.88))
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
    }

    private var actionButtonsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Button {
                    Task {
                        let ok = await model.updateProjectMeta(name: item.name, pinned: !item.isPinned)
                        if ok {
                            actionFeedback = item.isPinned ? "Unpinned #\(item.name)" : "Pinned #\(item.name)"
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: item.isPinned ? "pin.slash" : "pin.fill")
                            .font(.caption.weight(.semibold))
                        Text(item.isPinned ? "Unpin" : "Pin")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(item.isPinned ? accentPalette.color : Theme.ink)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .disabled(isUpdatingMeta)
                .accessibilityIdentifier("project-detail-pin-button")

                Button {
                    Task {
                        let nextDone = !item.approvedDone
                        let ok = await model.updateProjectMeta(name: item.name, approvedDone: nextDone)
                        if ok {
                            actionFeedback = nextDone ? "Marked #\(item.name) 100% Done" : "Reopened #\(item.name)"
                        }
                    }
                } label: {
                    let tint: Color = item.approvedDone ? Theme.caution : Color.green
                    HStack(spacing: 5) {
                        Image(systemName: item.approvedDone ? "arrow.uturn.backward" : "checkmark.circle.fill")
                            .font(.caption.weight(.semibold))
                        Text(item.approvedDone ? "Reopen" : "Mark 100% Done")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(tint)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(tint.opacity(0.13), in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            .strokeBorder(tint.opacity(0.35), lineWidth: Theme.hairlineWidth)
                    )
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .disabled(isUpdatingMeta)
                .accessibilityIdentifier("project-detail-done-button")

                Button {
                    onOpenProject(item.name)
                } label: {
                    HStack(spacing: 5) {
                        Text("Open #\(item.name)")
                            .font(.caption.weight(.semibold))
                        Image(systemName: "arrow.right")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(accentPalette.onAccentColor)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(accentPalette.color, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("project-detail-open-channel-button")

                if isUpdatingMeta {
                    ProgressView().controlSize(.mini)
                }
            }
        }
    }

    // MARK: - Strategic Charter (Goal & Strategy)

    private var charterUpdatePrompt: String {
        "Let's review and update the strategic charter (goal, success criteria, metrics, strategy, and approval gates) for #\(item.name)."
    }

    private func charterModeTint(_ charter: FleetProjectCharter) -> Color {
        switch charter.normalizedMode {
        case "continuous_iteration":
            return Color.purple
        case "milestone_ship":
            return Color(red: 0.34, green: 0.65, blue: 1.0)
        default:
            return Theme.muted
        }
    }

    @ViewBuilder
    private var strategicCharterSection: some View {
        let cleanedGoal = ProjectStatusBoardSnapshot.nonEmpty(item.goal)
        if let charter = item.charter, charter.hasContent {
            strategicCharterCard(charter)
        } else if let cleanedGoal {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 8) {
                    HStack(spacing: 5) {
                        Image(systemName: "scope")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentPalette.color)
                        Text("Goal")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                    }
                    if !item.hasExplicitGoal {
                        Text("No explicit goal")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(Theme.caution)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(Theme.caution.opacity(0.14), in: Capsule())
                    }
                    Spacer(minLength: 4)
                    Button {
                        sendToSupervisor(charterUpdatePrompt)
                    } label: {
                        Text("Update Goal")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(accentPalette.color)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4.5)
                            .background(accentPalette.color.opacity(0.12), in: Capsule())
                            .overlay(
                                Capsule()
                                    .strokeBorder(accentPalette.color.opacity(0.32), lineWidth: Theme.hairlineWidth)
                            )
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                }
                Text(cleanedGoal)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
            )
            .accessibilityIdentifier("project-detail-goal-card")
        } else {
            HStack(spacing: 8) {
                Button {
                    sendToSupervisor(charterUpdatePrompt)
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "scope")
                            .font(.caption.weight(.semibold))
                        Text("Set Goal & Strategy")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(Theme.ink)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(Theme.surface, in: Capsule())
                    .overlay(
                        Capsule()
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("project-detail-set-charter-button")
                if !item.hasExplicitGoal {
                    Text("No explicit goal set")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Theme.surfaceFill, in: Capsule())
                        .overlay(
                            Capsule()
                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                }
                Spacer(minLength: 0)
            }
        }
    }

    private func strategicCharterCard(_ charter: FleetProjectCharter) -> some View {
        let tint = charterModeTint(charter)
        let isMutedMode = charter.normalizedMode == "ongoing_ops"
        let chips: [(icon: String, text: String)] =
            charter.metrics.map { ("chart.line.uptrend.xyaxis", $0) }
            + charter.successCriteria.map { ("checkmark.circle", $0) }
        let shownChips = Array(chips.prefix(4))
        let extraCount = max(0, chips.count - shownChips.count)

        return VStack(alignment: .leading, spacing: 9) {
            // Header row: Goal & Strategy + Update Strategy button
            HStack(alignment: .center, spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: "scope")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isMutedMode ? Theme.muted : tint)
                    Text("Goal & Strategy")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Button {
                    sendToSupervisor(charterUpdatePrompt)
                } label: {
                    Text("Update Strategy")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(accentPalette.color)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4.5)
                        .background(accentPalette.color.opacity(0.12), in: Capsule())
                        .overlay(
                            Capsule()
                                .strokeBorder(accentPalette.color.opacity(0.32), lineWidth: Theme.hairlineWidth)
                        )
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("project-detail-update-charter-button")
            }

            // Mode pill + optional Cadence badge
            FlowLayout(spacing: 6) {
                Text(charter.modeLabel)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(isMutedMode ? Theme.muted : tint)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        isMutedMode ? Theme.surfaceFill : tint.opacity(0.14),
                        in: Capsule()
                    )
                    .overlay(
                        Capsule().strokeBorder(
                            isMutedMode ? Theme.edge : tint.opacity(0.32),
                            lineWidth: Theme.hairlineWidth
                        )
                    )
                    .fixedSize(horizontal: true, vertical: false)

                if let cadenceLabel = charter.cadenceLabel {
                    Text(cadenceLabel)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Theme.surfaceFill, in: Capsule())
                        .overlay(
                            Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                        .fixedSize(horizontal: true, vertical: false)
                }
            }

            if let objective = charter.objective, !objective.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("OBJECTIVE")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(Theme.muted)
                        .tracking(0.35)
                    Text(objective)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else if let fallbackGoal = ProjectStatusBoardSnapshot.nonEmpty(item.goal) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("GOAL")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(Theme.muted)
                        .tracking(0.35)
                    Text(fallbackGoal)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let strategy = charter.strategy, !strategy.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("STRATEGY")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(Theme.muted)
                        .tracking(0.35)
                    Text(strategy)
                        .font(.caption)
                        .foregroundStyle(Theme.ink.opacity(0.84))
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if !shownChips.isEmpty {
                FlowLayout(spacing: 6) {
                    ForEach(Array(shownChips.enumerated()), id: \.offset) { _, chip in
                        HStack(spacing: 4) {
                            Image(systemName: chip.icon)
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(Theme.muted)
                            Text(chip.text)
                                .font(.caption2)
                                .foregroundStyle(Theme.ink.opacity(0.88))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                    }
                    if extraCount > 0 {
                        Text("+\(extraCount) more")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 4)
                    }
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(isMutedMode ? Theme.edge : tint.opacity(0.28), lineWidth: Theme.hairlineWidth)
        )
        .accessibilityIdentifier("project-detail-charter-card")
    }

    // MARK: - Pending Decisions

    private var pendingDecisionsSection: some View {
        let decisionByID = Dictionary(item.decisions.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })

        return VStack(alignment: .leading, spacing: 8) {
            sectionHeader(
                title: "Pending Decisions (\(liveCardsForProject.count + orphanedDecisions.count))",
                icon: "exclamationmark.circle.fill",
                tint: Theme.caution
            )

            ForEach(liveCardsForProject) { card in
                let matchedDecision = decisionByID[card.questionId ?? card.id] ?? decisionByID[card.id]
                ProjectInlineDecisionCardView(
                    card: card,
                    portfolioDecision: matchedDecision,
                    isBusy: busyCardIDs.contains(card.id),
                    onExecuteAction: { action in
                        Task { await executeCardAction(card: card, action: action) }
                    },
                    onAnswerOption: { option in
                        Task { await executeCardOption(card: card, option: option) }
                    },
                    onSendReply: { reply in
                        await sendCardReply(card: card, reply: reply)
                    },
                    onDismiss: {
                        Task { await dismissCard(card: card) }
                    },
                    onOpenNeedsYou: {
                        onOpenNeedsYou(card.questionId ?? card.id, card.threadKey)
                    },
                    onOpenThread: onOpenThread
                )
            }

            ForEach(orphanedDecisions) { decision in
                ProjectOrphanedDecisionCardView(
                    decision: decision,
                    isBusy: busyCardIDs.contains(decision.id),
                    onAnswerOption: { option in
                        Task { await answerOrphanedDecision(decision: decision, option: option) }
                    },
                    onSendReply: { reply in
                        await replyToOrphanedDecision(decision: decision, reply: reply)
                    },
                    onDismiss: {
                        Task { await dismissOrphanedDecision(decision: decision) }
                    },
                    onOpenNeedsYou: {
                        onOpenNeedsYou(decision.id, decision.threadKey)
                    },
                    onOpenThread: onOpenThread
                )
            }
        }
    }

    private func executeCardAction(card: SupervisorCard, action: SupervisorCardAction) async {
        guard !busyCardIDs.contains(card.id) else { return }
        busyCardIDs.insert(card.id)
        defer { busyCardIDs.remove(card.id) }
        do {
            let result = try await model.client.fleetActCard(
                id: card.id,
                op: action.op,
                value: action.value,
                confirmed: action.destructive
            )
            if let fresh = result.state {
                model.latestFleetState = fresh
            }
            async let p: Void = model.refreshPortfolio(force: true)
            async let f: Void = model.refreshFleet(force: true)
            _ = await (p, f)
            model.bumpFleetGeneration()
            actionFeedback = "Sent \"\(action.label)\" ✓"
        } catch {
            actionFeedback = "Couldn't send action — tap Full Review to answer in #needs-you."
        }
    }

    private func executeCardOption(card: SupervisorCard, option: String) async {
        guard !busyCardIDs.contains(card.id) else { return }
        busyCardIDs.insert(card.id)
        defer { busyCardIDs.remove(card.id) }
        do {
            if let qid = card.questionId, !qid.isEmpty {
                let result = try await model.client.fleetAnswer(questionID: qid, answer: option)
                if let fresh = result.state {
                    model.latestFleetState = fresh
                }
            } else {
                let result = try await model.client.fleetActCard(
                    id: card.id,
                    op: "answer",
                    value: option,
                    confirmed: false
                )
                if let fresh = result.state {
                    model.latestFleetState = fresh
                }
            }
            async let p: Void = model.refreshPortfolio(force: true)
            async let f: Void = model.refreshFleet(force: true)
            _ = await (p, f)
            model.bumpFleetGeneration()
            actionFeedback = "Sent \"\(option)\" ✓"
        } catch {
            actionFeedback = "Couldn't send answer — tap Full Review to answer in #needs-you."
        }
    }

    private func sendCardReply(card: SupervisorCard, reply: String) async -> Bool {
        guard !busyCardIDs.contains(card.id) else { return false }
        busyCardIDs.insert(card.id)
        defer { busyCardIDs.remove(card.id) }
        do {
            if let qid = card.questionId, !qid.isEmpty {
                let result = try await model.client.fleetReply(questionID: qid, reply: reply)
                if let fresh = result.state {
                    model.latestFleetState = fresh
                }
            } else if let tk = card.threadKey ?? card.threadKeys.first, !tk.isEmpty {
                let result = try await model.client.fleetSendMessage(threadKey: tk, message: reply)
                if let fresh = result.state {
                    model.latestFleetState = fresh
                }
            } else {
                let result = try await model.client.fleetActCard(id: card.id, op: "reply", value: reply)
                if let fresh = result.state {
                    model.latestFleetState = fresh
                }
            }
            async let p: Void = model.refreshPortfolio(force: true)
            async let f: Void = model.refreshFleet(force: true)
            _ = await (p, f)
            model.bumpFleetGeneration()
            actionFeedback = "Reply sent ✓"
            return true
        } catch {
            actionFeedback = "Couldn't send reply — try again or open #needs-you."
            return false
        }
    }

    private func dismissCard(card: SupervisorCard) async {
        guard !busyCardIDs.contains(card.id) else { return }
        busyCardIDs.insert(card.id)
        defer { busyCardIDs.remove(card.id) }
        do {
            if let qid = card.questionId, !qid.isEmpty {
                let result = try await model.client.fleetDismiss(questionID: qid)
                if let fresh = result.state {
                    model.latestFleetState = fresh
                }
            } else {
                let result = try await model.client.fleetActCard(id: card.id, op: "dismiss")
                if let fresh = result.state {
                    model.latestFleetState = fresh
                }
            }
            async let p: Void = model.refreshPortfolio(force: true)
            async let f: Void = model.refreshFleet(force: true)
            _ = await (p, f)
            model.bumpFleetGeneration()
            actionFeedback = "Dismissed ✓"
        } catch {
            actionFeedback = "Couldn't dismiss — try again."
        }
    }

    private func answerOrphanedDecision(decision: ProjectBoardDecision, option: String) async {
        guard !busyCardIDs.contains(decision.id) else { return }
        busyCardIDs.insert(decision.id)
        defer { busyCardIDs.remove(decision.id) }
        do {
            let result = try await model.client.fleetAnswer(questionID: decision.id, answer: option)
            if let fresh = result.state { model.latestFleetState = fresh }
            async let p: Void = model.refreshPortfolio(force: true)
            async let f: Void = model.refreshFleet(force: true)
            _ = await (p, f)
            model.bumpFleetGeneration()
            actionFeedback = "Sent \"\(option)\" ✓"
        } catch {
            actionFeedback = "Couldn't send answer — open #needs-you."
        }
    }

    private func replyToOrphanedDecision(decision: ProjectBoardDecision, reply: String) async -> Bool {
        guard !busyCardIDs.contains(decision.id) else { return false }
        busyCardIDs.insert(decision.id)
        defer { busyCardIDs.remove(decision.id) }
        do {
            let result = try await model.client.fleetReply(questionID: decision.id, reply: reply)
            if let fresh = result.state { model.latestFleetState = fresh }
            async let p: Void = model.refreshPortfolio(force: true)
            async let f: Void = model.refreshFleet(force: true)
            _ = await (p, f)
            model.bumpFleetGeneration()
            actionFeedback = "Reply sent ✓"
            return true
        } catch {
            actionFeedback = "Couldn't send reply — open #needs-you."
            return false
        }
    }

    private func dismissOrphanedDecision(decision: ProjectBoardDecision) async {
        guard !busyCardIDs.contains(decision.id) else { return }
        busyCardIDs.insert(decision.id)
        defer { busyCardIDs.remove(decision.id) }
        do {
            let result = try await model.client.fleetDismiss(questionID: decision.id)
            if let fresh = result.state { model.latestFleetState = fresh }
            async let p: Void = model.refreshPortfolio(force: true)
            async let f: Void = model.refreshFleet(force: true)
            _ = await (p, f)
            model.bumpFleetGeneration()
            actionFeedback = "Dismissed ✓"
        } catch {
            actionFeedback = "Couldn't dismiss decision."
        }
    }

    // MARK: - What's Blocked

    private var blockedItemsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader(
                title: "What's Blocked (\(item.blockedItems.count))",
                icon: "exclamationmark.octagon.fill",
                tint: Theme.alert
            )
            ForEach(item.blockedItems) { blocker in
                blockedItemCard(blocker)
            }
        }
    }

    private var quietProjectBar: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 6) {
                Image(systemName: "moon.zzz.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                Text("Quiet — no active agents or open questions")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.ink.opacity(0.86))
                    .fixedSize(horizontal: false, vertical: true)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button {
                        Task {
                            let ok = await model.updateProjectMeta(name: item.name, approvedDone: true)
                            if ok {
                                actionFeedback = "Marked #\(item.name) 100% Done"
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.caption.weight(.semibold))
                            Text("Mark 100% Done")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(Color.green)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.green.opacity(0.13), in: Capsule())
                        .overlay(Capsule().strokeBorder(Color.green.opacity(0.35), lineWidth: Theme.hairlineWidth))
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(isUpdatingMeta)
                    .accessibilityIdentifier("project-detail-quiet-mark-done")

                    Button {
                        sendToSupervisor("Check in on #\(item.name) — let's decide whether to start next work or mark it 100% done.")
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "sparkles")
                                .font(.caption.weight(.semibold))
                            Text("Start / Check In with Supervisor")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(Theme.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Theme.surfaceFill, in: Capsule())
                        .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityIdentifier("project-detail-quiet-check-in")
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
        .accessibilityIdentifier("project-detail-quiet-bar")
    }

    private static func retryETALabel(from iso: String?, now: Date = Date()) -> String? {
        guard let iso, !iso.isEmpty, let date = CachedISO8601Parser.parse(iso) else { return nil }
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
        VStack(alignment: .leading, spacing: 2) {
            Text(label.uppercased())
                .font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(Theme.muted)
                .tracking(0.3)
            Text(text)
                .font(.caption)
                .foregroundStyle(tone)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func blockedItemCard(_ blocker: FleetPortfolioBlockedItem) -> some View {
        let isRecovering = blocker.isAutoRecovering
        let isModelErr = blocker.isModelOrCapacityError
        let cardTint: Color = isRecovering ? accentPalette.color : Theme.alert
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
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(2)
                Spacer(minLength: 4)
                if let recoveryLabel = blocker.autoRecoveryBadgeLabel {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.system(size: 9.5, weight: .semibold))
                        Text(recoveryLabel)
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(accentPalette.color)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(accentPalette.color.opacity(0.14), in: Capsule())
                    .overlay(Capsule().strokeBorder(accentPalette.color.opacity(0.32), lineWidth: Theme.hairlineWidth))
                    .fixedSize(horizontal: true, vertical: false)
                } else if let st = blocker.state, !st.isEmpty {
                    Text(st)
                        .font(.caption2.monospaced())
                        .foregroundStyle(Theme.alert)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Theme.alert.opacity(0.13), in: Capsule())
                        .fixedSize(horizontal: true, vertical: false)
                }
            }

            if let goal = blocker.goal, !goal.isEmpty {
                blockerContextField(label: "Goal", text: goal, tone: Theme.ink.opacity(0.84))
            }

            if let blockerText, !blockerText.isEmpty {
                blockerContextField(label: "Blocker", text: blockerText, tone: Theme.ink)
            }

            if let supervisorTriedSummary {
                blockerContextField(label: "Supervisor tried", text: supervisorTriedSummary, tone: Theme.ink.opacity(0.84))
            }

            if let rec = blocker.recommendedAction, !rec.isEmpty {
                blockerContextField(label: "Next step", text: rec, tone: Theme.muted)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    if let url = blocker.githubURL {
                        Link(destination: url) {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.triangle.pull")
                                    .font(.caption2.weight(.semibold))
                                Text(blocker.shortPrRef ?? "PR")
                                    .font(.caption.weight(.medium).monospacedDigit())
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 8.5, weight: .semibold))
                            }
                            .foregroundStyle(Color(red: 0.34, green: 0.65, blue: 1.0))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Color(red: 0.34, green: 0.65, blue: 1.0).opacity(0.12), in: Capsule())
                        }
                        .fixedSize(horizontal: true, vertical: false)
                    }

                    if let tk = blocker.threadKey, !tk.isEmpty {
                        Button {
                            onOpenThread(tk)
                        } label: {
                            Text(showNeutralInspectLabel ? "Inspect" : "Open Chat")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(Theme.surfaceFill, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                    } else if showNeutralInspectLabel && blocker.githubURL == nil {
                        Button {
                            onOpenProject(item.name)
                        } label: {
                            Text("Inspect")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(Theme.surfaceFill, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                    }

                    if isModelErr {
                        Button {
                            sendToSupervisor("Switch \"\(blocker.title)\"\(threadCtx) on #\(item.name) to a healthy fallback model and retry immediately.")
                        } label: {
                            Text("Switch model")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(accentPalette.onAccentColor)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(accentPalette.color, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)

                        Button {
                            sendToSupervisor("Retry \"\(blocker.title)\"\(threadCtx) on #\(item.name) now and report back if it hits another error.")
                        } label: {
                            Text("Retry")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(Theme.surfaceFill, in: Capsule())
                                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                    }

                    if showProminentUnblock {
                        Button {
                            let detail = blockerText.map { " (\($0))" } ?? ""
                            sendToSupervisor("Unblock \"\(blocker.title)\"\(detail) on #\(item.name) and report back once it is moving.")
                        } label: {
                            Text("Ask Supervisor to Unblock")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(accentPalette.onAccentColor)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(accentPalette.color, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                    } else if !isRecovering && !isModelErr {
                        Menu {
                            Button("Ask Supervisor to Unblock") {
                                let detail = blockerText.map { " (\($0))" } ?? ""
                                sendToSupervisor("Unblock \"\(blocker.title)\"\(detail) on #\(item.name) and report back once it is moving.")
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                                .font(.subheadline)
                                .foregroundStyle(Theme.muted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 4)
                        }
                        .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(cardTint.opacity(0.07), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(cardTint.opacity(0.28), lineWidth: Theme.hairlineWidth)
        )
    }

    // MARK: - Waiting on CI & Open PRs

    private var waitingCIAndPRsSection: some View {
        let ciBlue = Color(red: 0.34, green: 0.65, blue: 1.0)
        let ciRefs = Set(item.waitingCiItems.compactMap { $0.prRef?.lowercased() })
        let remainingPRs = item.openPrs.filter { pr in
            let key = (pr.ref ?? "").lowercased()
            return key.isEmpty || !ciRefs.contains(key)
        }

        return VStack(alignment: .leading, spacing: 8) {
            sectionHeader(
                title: "Waiting on CI & Open PRs (\(item.waitingCiItems.count + remainingPRs.count))",
                icon: "arrow.triangle.pull",
                tint: ciBlue
            )

            ForEach(item.waitingCiItems) { ci in
                HStack(spacing: 8) {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(ciBlue)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ci.shortPrRef ?? ci.title)
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        Text("\(ci.title) · \((ci.ciState ?? "pending").lowercased())")
                            .font(.caption2)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if let url = ci.githubURL {
                        Link(destination: url) {
                            Image(systemName: "arrow.up.right.square")
                                .font(.subheadline)
                                .foregroundStyle(ciBlue)
                        }
                    }
                    if let tk = ci.threadKey, !tk.isEmpty {
                        Button("Chat") { onOpenThread(tk) }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentPalette.color)
                            .buttonStyle(.plain)
                    }
                }
                .padding(10)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                        .strokeBorder(ciBlue.opacity(0.28), lineWidth: Theme.hairlineWidth)
                )
            }

            ForEach(remainingPRs) { pr in
                HStack(spacing: 8) {
                    Image(systemName: "arrow.triangle.pull")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(prCIColor(pr.ciStatus))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(pr.label)
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        if let title = pr.title, !title.isEmpty {
                            Text(title)
                                .font(.caption2)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    if let ci = pr.ciStatus, !ci.isEmpty {
                        Text(ci.lowercased())
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(prCIColor(ci))
                    }
                    if let url = pr.url {
                        Link(destination: url) {
                            Image(systemName: "arrow.up.right.square")
                                .font(.subheadline)
                                .foregroundStyle(ciBlue)
                        }
                    }
                    if let tk = pr.threadKey, !tk.isEmpty {
                        Button("Chat") { onOpenThread(tk) }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentPalette.color)
                            .buttonStyle(.plain)
                    }
                }
                .padding(10)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                        .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                )
            }
        }
    }

    // MARK: - Active Goals & Agent Chats

    private var activeGoalsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader(title: "Active Goals (\(item.activeWork.count))", icon: "scope", tint: accentPalette.color)
            ForEach(item.activeWork) { work in
                VStack(alignment: .leading, spacing: 4) {
                    Text(work.goal)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.ink)
                    if let next = work.nextAction, !next.isEmpty {
                        Text("Next: \(next)")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                    if let tk = work.ownerThreadKey, !tk.isEmpty {
                        Button("Open Agent Chat →") { onOpenThread(tk) }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentPalette.color)
                            .buttonStyle(.plain)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                        .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                )
            }
        }
    }

    private var agentChatsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader(title: "Agent Chats (\(item.threads.count))", icon: "terminal", tint: Theme.muted)
            ForEach(Array(item.threads.prefix(8))) { thread in
                Button {
                    onOpenThread(thread.key)
                } label: {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(ProjectBoardItem.isRunningThreadState(thread.state)
                                  ? accentPalette.color
                                  : (ProjectBoardItem.isWaitingCIThreadState(thread.state) ? Color(red: 0.34, green: 0.65, blue: 1.0) : Theme.muted))
                            .frame(width: 6.5, height: 6.5)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(thread.title ?? thread.key)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(Theme.ink)
                                .lineLimit(1)
                            if let st = thread.state, !st.isEmpty {
                                Text(st)
                                    .font(.caption2)
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted.opacity(0.6))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private var emptyDetailCard: some View {
        VStack(spacing: 6) {
            Image(systemName: item.approvedDone ? "checkmark.seal.fill" : "sparkles")
                .font(.title3)
                .foregroundStyle(item.approvedDone ? Color.green : Theme.muted)
            Text(item.approvedDone ? "Confirmed 100% Done" : "No active agents or open PRs")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.ink)
            Text(item.approvedDone
                 ? "Tap Reopen above if new work starts on this project."
                 : "Message Supervisor below to kick off work or check status on #\(item.name).")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 18)
        .padding(.horizontal, 14)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
    }

    // MARK: - Quick Message Supervisor Bar

    private var messageSupervisorBar: some View {
        let canSend = !supervisorPromptDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: 6) {
            if let sentConfirmation {
                Text(sentConfirmation)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(accentPalette.color)
            }
            HStack(spacing: 8) {
                TextField("Message Supervisor about #\(item.name)…", text: $supervisorPromptDraft)
                    .font(.subheadline)
                    .foregroundStyle(Theme.ink)
                    .submitLabel(.send)
                    .onSubmit { submitProjectPrompt() }
                    .accessibilityIdentifier("project-detail-supervisor-input")

                Button {
                    submitProjectPrompt()
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(canSend ? accentPalette.onAccentColor : Theme.muted)
                        .frame(width: 28, height: 28)
                        .background(canSend ? accentPalette.color : Theme.surfaceFill, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityIdentifier("project-detail-supervisor-send")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.composerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.composerRadius, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
            )
        }
        .padding(.horizontal, Theme.gutter)
        .padding(.vertical, 10)
        .background(canvas)
    }

    private func submitProjectPrompt() {
        let trimmed = supervisorPromptDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        supervisorPromptDraft = ""
        sendToSupervisor("[#\(item.name)] \(trimmed)")
    }

    private func sendToSupervisor(_ text: String) {
        let supervisorConv = model.conversations.selected(.supervisor)
        Task {
            await supervisorConv.send(text)
        }
        sentConfirmation = "Sent to Supervisor ✓"
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2.5))
            if sentConfirmation == "Sent to Supervisor ✓" {
                sentConfirmation = nil
            }
        }
    }

    private func sectionHeader(title: String, icon: String, tint: Color) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.ink)
        }
    }

    private func prCIColor(_ ciStatus: String?) -> Color {
        if ProjectBoardItem.isFailingCIState(ciStatus) { return Theme.alert }
        if ProjectBoardItem.isPendingCIState(ciStatus) { return Color(red: 0.34, green: 0.65, blue: 1.0) }
        switch (ciStatus ?? "").lowercased() {
        case "passing", "success", "green": return accentPalette.color
        default: return Theme.muted
        }
    }
}

// MARK: - Inline Actionable Decision Cards (iOS Parity with Mac)

private struct ProjectInlineDecisionCardView: View {
    let card: SupervisorCard
    let portfolioDecision: ProjectBoardDecision?
    let isBusy: Bool
    let onExecuteAction: (SupervisorCardAction) -> Void
    let onAnswerOption: (String) -> Void
    let onSendReply: (String) async -> Bool
    let onDismiss: () -> Void
    let onOpenNeedsYou: () -> Void
    let onOpenThread: (String) -> Void

    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var showFullDetails = false
    @State private var showReplyBox = false
    @State private var replyPromptHint: String? = nil
    @State private var replyDraft = ""
    @State private var sendingReply = false

    private static let genericCardTitles: Set<String> = [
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

    private static let boilerplateCardFacts: Set<String> = [
        "the agent is waiting for your answer before it can continue.",
        "the session is waiting for your authorization before it can continue."
    ]

    private static func clean(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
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

    private var effectiveBusy: Bool {
        isBusy || sendingReply
    }

    private var allActions: [SupervisorCardAction] {
        var seen: Set<String> = []
        var result: [SupervisorCardAction] = []
        let raw = [card.primaryAction, card.secondaryAction].compactMap { $0 } + card.extraActions
        for action in raw {
            let op = action.op.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let label = action.label.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !label.isEmpty, op != "defer", op != "dismiss", !card.replacesMerge(action) else { continue }
            let key = "\(op)::\(action.value ?? label)".lowercased()
            if seen.insert(key).inserted {
                result.append(action)
            }
        }
        return result
    }

    private var fallbackOptions: [String] {
        let raw = card.options.isEmpty ? (portfolioDecision?.options ?? []) : card.options
        return raw.filter { !card.replacesMerge($0) }
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter {
                let lower = $0.lowercased()
                return !lower.isEmpty && lower != "dismiss" && lower != "open thread"
            }
    }

    private var prLink: (label: String, url: URL)? {
        if let rawUrl = Self.clean(card.prUrl), let url = URL(string: rawUrl) {
            if let ref = card.prRef, let idx = ref.lastIndex(of: "#") {
                return ("PR \(ref[idx...])", url)
            }
            return ("View PR", url)
        }
        if let url = GitHubPRLink.url(fromRef: card.prRef, fallbackRepo: card.repo, explicitURL: card.prUrl) {
            if let ref = card.prRef, let idx = ref.lastIndex(of: "#") {
                return ("PR \(ref[idx...])", url)
            }
            return ("View PR", url)
        }
        return nil
    }

    private var ciDotColor: Color? {
        guard let ci = Self.clean(card.ciState)?.lowercased() else { return nil }
        if ci.contains("fail") || ci.contains("err") || ci == "red" { return Theme.alert }
        if ci.contains("pass") || ci.contains("success") || ci == "green" { return Color.green }
        return Color(red: 0.34, green: 0.65, blue: 1.0)
    }

    var body: some View {
        let title: String = {
            if let cleanHeadline = Self.clean(card.headline), !Self.genericCardTitles.contains(cleanHeadline.lowercased()) {
                return cleanHeadline
            }
            return Self.clean(card.decisionHeadline) ?? Self.clean(card.headline) ?? "Needs decision"
        }()

        var seenTexts: [String] = [title]
        let goalText: String? = {
            for raw in [card.brief?.context, card.decisionView?.goal.text, portfolioDecision?.goal] {
                if let clean = Self.clean(raw),
                   !Self.boilerplateCardFacts.contains(clean.lowercased()),
                   !Self.isDuplicate(clean, of: seenTexts) {
                    seenTexts.append(clean)
                    return clean
                }
            }
            return nil
        }()

        let decisionTextRaw: String? = {
            for raw in [card.brief?.decision, card.decisionView?.decision.question] {
                if let clean = Self.clean(raw), !Self.boilerplateCardFacts.contains(clean.lowercased()) {
                    return clean
                }
            }
            return nil
        }()

        let whyText: String? = {
            let candidates: [String?] = [
                card.summary,
                card.brief?.currentState,
                card.brief?.whatChanged,
                card.brief?.blocked,
                card.decisionFact,
                portfolioDecision?.body
            ]
            let decisionSeen = decisionTextRaw.map { seenTexts + [$0] } ?? seenTexts
            for raw in candidates {
                if let clean = Self.clean(raw),
                   !Self.boilerplateCardFacts.contains(clean.lowercased()),
                   !Self.isDuplicate(clean, of: decisionSeen) {
                    seenTexts.append(clean)
                    return clean
                }
            }
            return nil
        }()

        let decisionText: String? = {
            if let clean = decisionTextRaw, !Self.isDuplicate(clean, of: seenTexts) {
                seenTexts.append(clean)
                return clean
            }
            return nil
        }()

        let additionalOpenQuestions = card.questionItems.count >= 2
            ? Array(card.questionItems.dropFirst())
            : []

        let decisionViewRecommendation: String? = {
            guard let rec = card.decisionView?.recommendation, !rec.unknown else { return nil }
            let parts = [Self.clean(rec.label) ?? Self.clean(rec.option), Self.clean(rec.why)].compactMap { $0 }
            return parts.isEmpty ? nil : parts.joined(separator: " — ")
        }()

        let recommendationText: String? = {
            for raw in [card.recommendation, decisionViewRecommendation, portfolioDecision?.recommendation] {
                if let clean = Self.clean(raw),
                   !Self.boilerplateCardFacts.contains(clean.lowercased()),
                   !Self.isDuplicate(clean, of: seenTexts) {
                    seenTexts.append(clean)
                    return clean
                }
            }
            return nil
        }()

        let extraDetailsText: String? = {
            var parts: [String] = []
            if let details = Self.clean(card.brief?.details), !Self.isDuplicate(details, of: seenTexts) {
                parts.append(details)
            }
            if let qBody = Self.clean(portfolioDecision?.body),
               !Self.boilerplateCardFacts.contains(qBody.lowercased()),
               !Self.isDuplicate(qBody, of: seenTexts + parts) {
                parts.append(qBody)
            }
            if let agentSum = Self.clean(card.agentSummary), !Self.isDuplicate(agentSum, of: seenTexts + parts) {
                parts.append(agentSum)
            }
            if let verified = Self.clean(card.brief?.verified), !Self.isDuplicate(verified, of: seenTexts + parts) {
                parts.append("Verified: \(verified)")
            }
            return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
        }()

        let actions = allActions
        let options = fallbackOptions

        VStack(alignment: .leading, spacing: 8) {
            // Header: Title + Age
            HStack(alignment: .top, spacing: 6) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if let noticed = card.noticedAt {
                    let mins = max(0, Int(Date().timeIntervalSince(noticed) / 60))
                    Text(RelativeTime.compact(minutes: mins))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
            }

            // PR link with CI status indicator + Session title chip
            if prLink != nil || Self.clean(card.sessionTitle) != nil {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if let prLink {
                            Link(destination: prLink.url) {
                                HStack(spacing: 4) {
                                    if let dotColor = ciDotColor {
                                        Circle()
                                            .fill(dotColor)
                                            .frame(width: 6, height: 6)
                                    }
                                    Text(prLink.label)
                                        .font(.caption2.monospaced().weight(.semibold))
                                    if let ci = Self.clean(card.ciState) {
                                        Text("· \(ci.lowercased())")
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(ciDotColor ?? Theme.muted)
                                    }
                                    Image(systemName: "arrow.up.right")
                                        .font(.caption2.weight(.bold))
                                }
                                .foregroundStyle(Theme.ink)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3.5)
                                .background(Theme.surfaceFill, in: Capsule())
                                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                            }
                            .fixedSize(horizontal: true, vertical: false)
                        }

                        if let sessionTitle = Self.clean(card.sessionTitle),
                           let tk = card.threadKey ?? card.threadKeys.first, !tk.isEmpty {
                            Button {
                                onOpenThread(tk)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "bubble.left.and.text.bubble.right")
                                        .font(.system(size: 9))
                                    Text(sessionTitle)
                                        .font(.caption2.weight(.medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(Theme.muted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3.5)
                                .background(Theme.surface, in: Capsule())
                                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                            }
                            .buttonStyle(.plain)
                            .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                }
            }

            // Structured Decision Brief
            if let goalText {
                decisionField(label: "Goal", text: goalText, tone: Theme.muted)
            }
            if let whyText {
                decisionField(label: "Why it needs you", text: whyText, tone: Theme.ink)
            }
            if let decisionText {
                decisionField(label: "Decision", text: decisionText, tone: Theme.muted)
            }
            if !additionalOpenQuestions.isEmpty {
                ForEach(Array(additionalOpenQuestions.enumerated()), id: \.offset) { idx, item in
                    decisionField(
                        label: "Also open (Q\(idx + 2) of \(additionalOpenQuestions.count + 1))",
                        text: item.question,
                        tone: Theme.muted
                    )
                }
            }
            if let recommendationText {
                decisionField(label: "Recommended", text: recommendationText, tone: accentPalette.color)
            }

            // Expandable Show full details
            if let extraDetailsText {
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        withAnimation(.easeInOut(duration: 0.16)) {
                            showFullDetails.toggle()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: showFullDetails ? "chevron.up" : "chevron.down")
                                .font(.caption2.weight(.semibold))
                            Text(showFullDetails ? "Hide full details" : "Show full details")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(accentPalette.color)
                    }
                    .buttonStyle(.plain)

                    if showFullDetails {
                        Text(extraDetailsText)
                            .font(.caption)
                            .foregroundStyle(Theme.ink.opacity(0.86))
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(9)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                            )
                    }
                }
            }

            // ALL Option Buttons (stacked full-width)
            if card.usesLiveMerge { LiveMergeControl(card: card, busy: effectiveBusy).id(card.id) }
            if !actions.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(actions.prefix(4).enumerated()), id: \.offset) { idx, action in
                        let isHighlighted = action.recommended || (idx == 0 && !actions.contains(where: \.recommended))
                        let needsInput = NeedsYouInputDetector.requiresCustomInput(
                            label: action.label,
                            explicitFlag: action.requiresInput
                        )
                        Button {
                            if needsInput {
                                replyPromptHint = action.inputPrompt ?? "Enter details for \"\(action.label)\"…"
                                withAnimation(.easeOut(duration: 0.15)) {
                                    showReplyBox = true
                                }
                            } else {
                                onExecuteAction(action)
                            }
                        } label: {
                            HStack(spacing: 6) {
                                if effectiveBusy && idx == 0 {
                                    ProgressView().controlSize(.mini)
                                }
                                Text(action.label)
                                    .font(.caption.weight(isHighlighted ? .semibold : .medium))
                                    .multilineTextAlignment(.leading)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 4)
                                if needsInput {
                                    Image(systemName: "text.bubble")
                                        .font(.caption2)
                                        .opacity(0.8)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .foregroundStyle(
                                action.destructive
                                    ? Theme.alert
                                    : (isHighlighted ? accentPalette.onAccentColor : Theme.ink)
                            )
                            .padding(.horizontal, 11)
                            .padding(.vertical, 8)
                            .background(
                                action.destructive
                                    ? Theme.alert.opacity(0.13)
                                    : (isHighlighted ? accentPalette.color : Theme.surfaceFill),
                                in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                    .strokeBorder(
                                        action.destructive
                                            ? Theme.alert.opacity(0.35)
                                            : (isHighlighted ? Color.clear : Theme.edge),
                                        lineWidth: Theme.hairlineWidth
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(effectiveBusy)
                    }
                }
            } else if !options.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(options.prefix(4).enumerated()), id: \.offset) { idx, option in
                        let isPrimary = idx == 0
                        let needsInput = option.lowercased() == "answer question"
                            || NeedsYouInputDetector.requiresCustomInput(label: option)
                        Button {
                            if needsInput {
                                replyPromptHint = "Enter details for \"\(option)\"…"
                                withAnimation(.easeOut(duration: 0.15)) {
                                    showReplyBox = true
                                }
                            } else {
                                onAnswerOption(option)
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Text(option)
                                    .font(.caption.weight(isPrimary ? .semibold : .medium))
                                    .multilineTextAlignment(.leading)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 4)
                                if needsInput {
                                    Image(systemName: "text.bubble")
                                        .font(.caption2)
                                        .opacity(0.8)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .foregroundStyle(isPrimary ? accentPalette.onAccentColor : Theme.ink)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 8)
                            .background(
                                isPrimary ? accentPalette.color : Theme.surfaceFill,
                                in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                    .strokeBorder(isPrimary ? Color.clear : Theme.edge, lineWidth: Theme.hairlineWidth)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(effectiveBusy)
                    }
                }
            }

            // Utility footer row: Reply · Open Chat · Full Review · Dismiss
            HStack(spacing: 12) {
                Button {
                    withAnimation(.easeOut(duration: 0.15)) {
                        replyPromptHint = nil
                        showReplyBox.toggle()
                    }
                } label: {
                    Label(showReplyBox ? "Cancel" : "Reply", systemImage: showReplyBox ? "xmark" : "arrowshape.turn.up.left")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(showReplyBox ? accentPalette.color : Theme.ink)
                }
                .buttonStyle(.plain)
                .disabled(effectiveBusy)

                if let tk = card.threadKey ?? card.threadKeys.first, !tk.isEmpty {
                    Button {
                        onOpenThread(tk)
                    } label: {
                        Label("Chat", systemImage: "bubble.left")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Theme.ink)
                    }
                    .buttonStyle(.plain)
                }

                Button {
                    onOpenNeedsYou()
                } label: {
                    Text("Full Review")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.caution)
                }
                .buttonStyle(.plain)

                Spacer(minLength: 4)

                if effectiveBusy {
                    ProgressView().controlSize(.mini)
                }

                Button("Dismiss") {
                    onDismiss()
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.muted)
                .buttonStyle(.plain)
                .disabled(effectiveBusy)
            }
            .padding(.top, 2)

            if showReplyBox {
                HStack(alignment: .bottom, spacing: 7) {
                    TextField(replyPromptHint ?? "Custom reply…", text: $replyDraft, axis: .vertical)
                        .font(.caption)
                        .lineLimit(1...3)
                        .textFieldStyle(.plain)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                        .submitLabel(.send)
                        .onSubmit { submitReply() }

                    let canSend = !replyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !effectiveBusy
                    Button {
                        submitReply()
                    } label: {
                        Text("Send")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(canSend ? accentPalette.onAccentColor : Theme.muted)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(canSend ? accentPalette.color : Theme.surfaceFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .fixedSize(horizontal: true, vertical: false)
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.caution.opacity(0.08), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.caution.opacity(0.32), lineWidth: Theme.hairlineWidth)
        )
    }

    private func decisionField(label: String, text: String, tone: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label.uppercased())
                .font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(Theme.muted)
                .tracking(0.3)
            Text(text)
                .font(.caption)
                .foregroundStyle(tone)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func submitReply() {
        let trimmed = replyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !effectiveBusy else { return }
        sendingReply = true
        Task {
            defer { sendingReply = false }
            let ok = await onSendReply(trimmed)
            if ok {
                replyDraft = ""
                replyPromptHint = nil
                withAnimation(.easeOut(duration: 0.15)) {
                    showReplyBox = false
                }
            }
        }
    }
}

private struct ProjectOrphanedDecisionCardView: View {
    let decision: ProjectBoardDecision
    let isBusy: Bool
    let onAnswerOption: (String) -> Void
    let onSendReply: (String) async -> Bool
    let onDismiss: () -> Void
    let onOpenNeedsYou: () -> Void
    let onOpenThread: (String) -> Void

    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var showFullDetails = false
    @State private var showReplyBox = false
    @State private var replyDraft = ""
    @State private var sendingReply = false

    private var effectiveBusy: Bool { isBusy || sendingReply }

    private var tappableOptions: [String] {
        (decision.options ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter {
                let lower = $0.lowercased()
                return !lower.isEmpty && lower != "dismiss" && lower != "open thread"
            }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(decision.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let goal = decision.goal, !goal.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("GOAL")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(Theme.muted)
                    Text(goal)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let rec = decision.recommendation, !rec.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("RECOMMENDED")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(Theme.muted)
                    Text(rec)
                        .font(.caption)
                        .foregroundStyle(accentPalette.color)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let body = decision.body, !body.isEmpty {
                Button {
                    withAnimation(.easeInOut(duration: 0.15)) {
                        showFullDetails.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showFullDetails ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                        Text(showFullDetails ? "Hide full details" : "Show full details")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(accentPalette.color)
                }
                .buttonStyle(.plain)

                if showFullDetails {
                    Text(body)
                        .font(.caption)
                        .foregroundStyle(Theme.ink.opacity(0.86))
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                }
            }

            if !tappableOptions.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(tappableOptions.prefix(4).enumerated()), id: \.offset) { idx, opt in
                        let isPrimary = idx == 0
                        Button {
                            onAnswerOption(opt)
                        } label: {
                            Text(opt)
                                .font(.caption.weight(isPrimary ? .semibold : .medium))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .foregroundStyle(isPrimary ? accentPalette.onAccentColor : Theme.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .background(
                                    isPrimary ? accentPalette.color : Theme.surfaceFill,
                                    in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(effectiveBusy)
                    }
                }
            }

            HStack(spacing: 12) {
                Button {
                    withAnimation(.easeOut(duration: 0.15)) {
                        showReplyBox.toggle()
                    }
                } label: {
                    Label(showReplyBox ? "Cancel" : "Reply", systemImage: showReplyBox ? "xmark" : "arrowshape.turn.up.left")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(showReplyBox ? accentPalette.color : Theme.ink)
                }
                .buttonStyle(.plain)
                .disabled(effectiveBusy)

                Button("Review in #needs-you") {
                    onOpenNeedsYou()
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.caution)
                .buttonStyle(.plain)

                if let tk = decision.threadKey, !tk.isEmpty {
                    Button("Chat") {
                        onOpenThread(tk)
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(accentPalette.color)
                    .buttonStyle(.plain)
                }

                Spacer(minLength: 4)

                Button("Dismiss") {
                    onDismiss()
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.muted)
                .buttonStyle(.plain)
                .disabled(effectiveBusy)
            }

            if showReplyBox {
                HStack(alignment: .bottom, spacing: 7) {
                    TextField("Custom reply…", text: $replyDraft, axis: .vertical)
                        .font(.caption)
                        .lineLimit(1...3)
                        .textFieldStyle(.plain)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                        .submitLabel(.send)
                        .onSubmit { submitReply() }

                    let canSend = !replyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !effectiveBusy
                    Button("Send") {
                        submitReply()
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(canSend ? accentPalette.onAccentColor : Theme.muted)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(canSend ? accentPalette.color : Theme.surfaceFill, in: Capsule())
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .fixedSize(horizontal: true, vertical: false)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.caution.opacity(0.08), in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                .strokeBorder(Theme.caution.opacity(0.3), lineWidth: Theme.hairlineWidth)
        )
    }

    private func submitReply() {
        let trimmed = replyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !effectiveBusy else { return }
        sendingReply = true
        Task {
            defer { sendingReply = false }
            let ok = await onSendReply(trimmed)
            if ok {
                replyDraft = ""
                withAnimation(.easeOut(duration: 0.15)) {
                    showReplyBox = false
                }
            }
        }
    }
}

// MARK: - 3x/Day Chief-of-Staff Brief Schedule Sheet (iOS)

private struct iOSBriefScheduleSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var config = BriefScheduleConfig(
        ok: true,
        enabled: true,
        timezone: TimeZone.current.identifier,
        slots: [
            BriefScheduleSlot(id: "morning", label: "Morning", dailyAt: "08:30", enabled: true),
            BriefScheduleSlot(id: "midday", label: "Midday", dailyAt: "13:00", enabled: true),
            BriefScheduleSlot(id: "evening", label: "Evening", dailyAt: "18:30", enabled: true)
        ]
    )
    @State private var isLoading = true
    @State private var isSaving = false
    @State private var runningSlotId: String? = nil
    @State private var statusBanner: String? = nil
    @State private var errorBanner: String? = nil

    private var preferredRunSlotId: String {
        config.slots.first(where: \.enabled)?.id ?? config.slots.first?.id ?? "morning"
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle(isOn: $config.enabled) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Automatic 3×/day Briefs")
                                .font(.body.weight(.medium))
                            Text("Timezone: \(config.timezone)")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    .tint(accentPalette.color)
                }

                Section("Daily Slots") {
                    if isLoading {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Loading brief schedule…")
                                .font(.subheadline)
                                .foregroundStyle(Theme.muted)
                        }
                    } else {
                        ForEach($config.slots) { $slot in
                            HStack(spacing: 10) {
                                Toggle(isOn: $slot.enabled) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(slot.label)
                                            .font(.body.weight(.medium))
                                        if let status = slot.lastRunStatus, !status.isEmpty {
                                            Text("Last run: \(status)")
                                                .font(.caption2)
                                                .foregroundStyle(Theme.muted)
                                        }
                                    }
                                }
                                .tint(accentPalette.color)
                                .disabled(!config.enabled)

                                TextField("HH:MM", text: $slot.dailyAt)
                                    .font(.system(.subheadline, design: .monospaced))
                                    .multilineTextAlignment(.center)
                                    .keyboardType(.numbersAndPunctuation)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .frame(width: 68)
                                    .padding(.vertical, 5)
                                    .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                    .disabled(!config.enabled || !slot.enabled)

                                Button {
                                    runSlot(slot.id)
                                } label: {
                                    if runningSlotId == slot.id {
                                        ProgressView().controlSize(.small)
                                    } else {
                                        Image(systemName: "play.fill")
                                            .font(.caption)
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(runningSlotId != nil)
                                .accessibilityLabel("Run \(slot.label) brief now")
                            }
                        }
                    }
                }

                if let statusBanner {
                    Section {
                        Label(statusBanner, systemImage: "checkmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(accentPalette.color)
                    }
                }

                if let errorBanner {
                    Section {
                        Label(errorBanner, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(Theme.alert)
                    }
                }

                Section {
                    Button {
                        runSlot(preferredRunSlotId)
                    } label: {
                        HStack {
                            Spacer()
                            if runningSlotId != nil {
                                ProgressView().controlSize(.small)
                            } else {
                                Label("Run Brief Now", systemImage: "sparkles")
                                    .font(.subheadline.weight(.semibold))
                            }
                            Spacer()
                        }
                    }
                    .disabled(isLoading || runningSlotId != nil)
                }
            }
            .navigationTitle("3×/day Briefs")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "Saving…" : "Save") {
                        saveSchedule()
                    }
                    .disabled(isLoading || isSaving)
                }
            }
            .task {
                await loadSchedule()
            }
        }
    }

    private func loadSchedule() async {
        isLoading = true
        errorBanner = nil
        defer { isLoading = false }
        do {
            config = try await model.client.fetchBriefSchedule()
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func saveSchedule() {
        guard !isSaving else { return }
        isSaving = true
        statusBanner = nil
        errorBanner = nil
        let snapshot = config
        Task {
            defer { isSaving = false }
            do {
                config = try await model.client.updateBriefSchedule(snapshot)
                statusBanner = "Saved brief schedule"
            } catch {
                errorBanner = error.localizedDescription
            }
        }
    }

    private func runSlot(_ slotId: String) {
        guard runningSlotId == nil else { return }
        runningSlotId = slotId
        statusBanner = nil
        errorBanner = nil
        Task {
            defer { runningSlotId = nil }
            do {
                let res = try await model.client.runBriefNow(slotId: slotId)
                statusBanner = res.queued == true ? "Brief queued (\(slotId))" : "Brief triggered (\(slotId))"
            } catch {
                errorBanner = error.localizedDescription
            }
        }
    }
}
