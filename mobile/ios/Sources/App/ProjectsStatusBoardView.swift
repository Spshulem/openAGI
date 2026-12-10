import SupervisorChannelsKit
import SwiftUI

enum ProjectBoardStatus: String, Equatable, Hashable, Sendable {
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

    var systemImage: String {
        switch self {
        case .needsYou: return "exclamationmark.circle.fill"
        case .blocked: return "exclamationmark.triangle.fill"
        case .working: return "bolt.fill"
        case .waitingCI: return "clock.fill"
        case .quiet: return "moon.zzz"
        }
    }
}

enum ProjectBoardFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "All"
    case pinned = "Pinned"
    case needsYou = "Needs You"
    case working = "Working"
    case blocked = "Blocked"

    var id: String { rawValue }
}

struct ProjectBoardPR: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let title: String?
    let url: URL?
    let ciStatus: String?
}

struct ProjectBoardDecision: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let threadKey: String?
    let kind: String?
}

struct ProjectBoardItem: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let repo: String?
    let isPinned: Bool
    let priority: String?
    let status: ProjectBoardStatus
    let headline: String?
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
    let latestActivityAt: Date?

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

    var isWorking: Bool {
        runningCount > 0 || status == .working
    }

    var isBlocked: Bool {
        blockedCount > 0 || status == .blocked
    }

    var needsAttention: Bool {
        needsYouCount > 0 || status == .needsYou
    }
}

struct ProjectStatusBoardSnapshot: Equatable, Sendable {
    let projects: [ProjectBoardItem]
    let pinnedCount: Int
    let workingCount: Int
    let needsYouCount: Int
    let blockedCount: Int

    func count(for filter: ProjectBoardFilter) -> Int {
        switch filter {
        case .all: return projects.count
        case .pinned: return pinnedCount
        case .needsYou: return needsYouCount
        case .working: return workingCount
        case .blocked: return blockedCount
        }
    }

    func filtered(by filter: ProjectBoardFilter, query: String) -> [ProjectBoardItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return projects.filter { item in
            let matchesFilter: Bool = {
                switch filter {
                case .all: return true
                case .pinned: return item.isPinned
                case .needsYou: return item.needsAttention
                case .working: return item.isWorking
                case .blocked: return item.isBlocked
                }
            }()
            guard matchesFilter else { return false }
            guard !trimmed.isEmpty else { return true }
            if item.name.lowercased().contains(trimmed) { return true }
            if let repo = item.repo?.lowercased(), repo.contains(trimmed) { return true }
            if let headline = item.headline?.lowercased(), headline.contains(trimmed) { return true }
            if let goal = item.activeGoal?.lowercased(), goal.contains(trimmed) { return true }
            if let next = item.nextAction?.lowercased(), next.contains(trimmed) { return true }
            if item.decisions.contains(where: { $0.title.lowercased().contains(trimmed) }) { return true }
            if item.openPrs.contains(where: {
                $0.label.lowercased().contains(trimmed)
                    || ($0.title?.lowercased().contains(trimmed) ?? false)
            }) { return true }
            return false
        }
    }

    static func build(
        portfolio: FleetPortfolio?,
        hierarchy: FleetHierarchyResponse?,
        fleetState: FleetState?
    ) -> ProjectStatusBoardSnapshot {
        struct Draft {
            let key: String
            var name: String
            var repo: String?
            var isPinned: Bool = false
            var priority: String?
            var explicitStatus: String?
            var explicitHeadline: String?
            var monitoringHeadline: String?
            var goal: String?
            var activeGoal: String?
            var nextAction: String?
            var runningCount: Int = 0
            var waitingCiCount: Int = 0
            var needsYouCount: Int = 0
            var blockedCount: Int = 0
            var totalThreads: Int = 0
            var reportedOpenPrCount: Int = 0
            var fallbackThreadTitle: String?
            var fallbackThemeName: String?
            var latestActivityAt: Date?
            var decisions: [ProjectBoardDecision] = []
            var seenDecisionIDs: Set<String> = []
            var prs: [ProjectBoardPR] = []
            var seenPRKeys: Set<String> = []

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

            mutating func addDecision(id: String, title: String, threadKey: String?, kind: String?) {
                let cleanID = id.trimmingCharacters(in: .whitespacesAndNewlines)
                let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !cleanID.isEmpty, seenDecisionIDs.insert(cleanID).inserted else { return }
                decisions.append(ProjectBoardDecision(
                    id: cleanID,
                    title: cleanTitle.isEmpty ? "Needs your decision" : cleanTitle,
                    threadKey: threadKey,
                    kind: kind
                ))
            }

            mutating func addPR(ref: String?, number: Int?, title: String?, explicitURL: String?, ciStatus: String?) {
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
                    label: label,
                    title: ProjectStatusBoardSnapshot.nonEmpty(title),
                    url: resolvedURL,
                    ciStatus: ProjectStatusBoardSnapshot.nonEmpty(ciStatus)
                ))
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

        // 1. Primary source: GET /fleet/api/portfolio
        if let portfolio {
            for proj in portfolio.projects {
                guard let resolved = canonicalKey(explicit: proj.name, repo: proj.repo) else { continue }
                var draft = ensureDraft(key: resolved.key, display: resolved.display)
                if draft.repo == nil, let r = nonEmpty(proj.repo) { draft.repo = r }
                if proj.pinned == true { draft.isPinned = true }
                if draft.priority == nil, let p = nonEmpty(proj.priority) { draft.priority = p }
                if draft.explicitStatus == nil, let s = nonEmpty(proj.status) { draft.explicitStatus = s }
                if draft.explicitHeadline == nil, let h = nonEmpty(proj.headline) { draft.explicitHeadline = h }
                if draft.goal == nil, let g = nonEmpty(proj.goal) { draft.goal = g }

                draft.runningCount = max(draft.runningCount, proj.counts.running)
                draft.waitingCiCount = max(draft.waitingCiCount, proj.counts.waitingCi)
                let portfolioNeedsYou = max(proj.counts.needsYou + proj.counts.orphanedNeedsHuman, proj.openQuestions.count)
                draft.needsYouCount = max(draft.needsYouCount, portfolioNeedsYou)
                let portfolioBlocked = max(proj.counts.blocked ?? 0, proj.counts.stalled)
                draft.blockedCount = max(draft.blockedCount, portfolioBlocked)
                draft.totalThreads = max(draft.totalThreads, max(proj.counts.total, proj.threads.count))
                if let reportedPRs = proj.counts.openPrs {
                    draft.reportedOpenPrCount = max(draft.reportedOpenPrCount, reportedPRs)
                }

                if let iso = nonEmpty(proj.latestActivityAt) {
                    draft.recordActivity(CachedISO8601Parser.parse(iso))
                }

                for q in proj.openQuestions {
                    draft.addDecision(id: q.id, title: q.title, threadKey: q.threadKey, kind: q.kind)
                    if let prRef = nonEmpty(q.prRef) {
                        draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil)
                    }
                }

                for work in proj.activeWork {
                    if draft.activeGoal == nil, let g = nonEmpty(work.goal) {
                        draft.activeGoal = g
                    }
                    if draft.nextAction == nil, let n = nonEmpty(work.nextAction) {
                        draft.nextAction = n
                    }
                    if let blocker = nonEmpty(work.blocker) {
                        draft.blockedCount = max(draft.blockedCount, 1)
                        if draft.explicitHeadline == nil {
                            draft.explicitHeadline = "Blocked: \(blocker)"
                        }
                    }
                    if let prRef = nonEmpty(work.prRef) {
                        draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil)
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
                            ciStatus: pr.ciStatus
                        )
                    }
                }

                for th in proj.threads {
                    if let iso = nonEmpty(th.lastActivityAt) {
                        draft.recordActivity(CachedISO8601Parser.parse(iso))
                    }
                    if draft.fallbackThreadTitle == nil, let title = nonEmpty(th.title) {
                        draft.fallbackThreadTitle = title
                    }
                    if let prRef = nonEmpty(th.prRef) {
                        draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil)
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
                if draft.priority == nil, let p = nonEmpty(proj.priority) { draft.priority = p }
                if draft.monitoringHeadline == nil, let h = nonEmpty(proj.monitoringHeadline) { draft.monitoringHeadline = h }
                if draft.goal == nil, let g = nonEmpty(proj.goal) { draft.goal = g }

                draft.runningCount = max(draft.runningCount, proj.counts.running)
                draft.needsYouCount = max(draft.needsYouCount, proj.needsYouCount)
                draft.totalThreads = max(draft.totalThreads, proj.counts.total)

                if let prSummary = proj.prSummary {
                    draft.reportedOpenPrCount = max(draft.reportedOpenPrCount, prSummary.open)
                    if prSummary.blocked > 0 || prSummary.ciFailing > 0 {
                        draft.blockedCount = max(draft.blockedCount, prSummary.blocked + prSummary.ciFailing)
                    }
                }

                if let activeWork = proj.activeWork {
                    if activeWork.blocked > 0 {
                        draft.blockedCount = max(draft.blockedCount, activeWork.blocked)
                    }
                    for item in activeWork.items {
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

        // 3. Live FleetState enrichment & fallback (cards, open PR URLs, thread states)
        if let fleetState {
            let resolvedCards = SupervisorFormat.resolvedCards(fleetState)
            for card in resolvedCards {
                guard let resolved = canonicalKey(explicit: card.project, repo: card.repo, workspace: card.workspace) else { continue }
                var draft = ensureDraft(key: resolved.key, display: resolved.display)
                if draft.repo == nil, let r = nonEmpty(card.repo) { draft.repo = r }
                draft.addDecision(
                    id: card.questionId ?? card.id,
                    title: card.decisionHeadline ?? card.headline,
                    threadKey: card.threadKey ?? card.threadKeys.first,
                    kind: card.kindLabel
                )
                draft.needsYouCount = max(draft.needsYouCount, draft.decisions.count)
                if let prRef = nonEmpty(card.prRef) {
                    draft.addPR(ref: prRef, number: nil, title: nil, explicitURL: nil, ciStatus: nil)
                }
                drafts[resolved.key] = draft
            }

            let threads = fleetState.snapshot?.threads ?? []
            if !threads.isEmpty {
                var threadTotalsByKey: [String: (running: Int, waitingCi: Int, blocked: Int, total: Int)] = [:]
                for thread in threads {
                    guard let resolved = canonicalKey(explicit: thread.project, repo: thread.repo, workspace: thread.workspace) else { continue }
                    var draft = ensureDraft(key: resolved.key, display: resolved.display)
                    if draft.repo == nil, let r = nonEmpty(thread.repo) { draft.repo = r }
                    draft.recordActivity(thread.lastActivityAt)

                    var counts = threadTotalsByKey[resolved.key] ?? (0, 0, 0, 0)
                    counts.total += 1
                    let st = (thread.state ?? "").lowercased()
                    if thread.live || st == "running" || st == "local-verify" || st == "initializing" {
                        counts.running += 1
                    } else if st == "waiting-ci" {
                        counts.waitingCi += 1
                    } else if st == "infra-blocked" || st == "failed" || st == "error" || st == "stalled" || st == "pr-not-ready" {
                        counts.blocked += 1
                    }
                    threadTotalsByKey[resolved.key] = counts

                    if draft.fallbackThreadTitle == nil {
                        let name = SupervisorFormat.name(thread).trimmingCharacters(in: .whitespacesAndNewlines)
                        if !name.isEmpty { draft.fallbackThreadTitle = name }
                    }

                    if let pr = thread.pr {
                        let prState = (pr.state ?? "OPEN").uppercased()
                        if prState != "MERGED" && prState != "CLOSED" {
                            draft.addPR(
                                ref: pr.ref,
                                number: nil,
                                title: pr.title,
                                explicitURL: pr.url,
                                ciStatus: pr.ci?.state
                            )
                        }
                    }

                    drafts[resolved.key] = draft
                }

                for (key, counts) in threadTotalsByKey {
                    guard var draft = drafts[key] else { continue }
                    draft.runningCount = max(draft.runningCount, counts.running)
                    draft.waitingCiCount = max(draft.waitingCiCount, counts.waitingCi)
                    draft.blockedCount = max(draft.blockedCount, counts.blocked)
                    draft.totalThreads = max(draft.totalThreads, counts.total)
                    drafts[key] = draft
                }
            }
        }

        let items: [ProjectBoardItem] = drafts.values.compactMap { draft in
            let hasActivity = draft.totalThreads > 0
                || draft.runningCount > 0
                || draft.waitingCiCount > 0
                || draft.needsYouCount > 0
                || draft.blockedCount > 0
                || draft.activeGoal != nil
                || !draft.prs.isEmpty
            guard draft.isPinned || hasActivity else { return nil }

            let status = resolveStatus(
                explicit: draft.explicitStatus,
                needsYou: draft.needsYouCount,
                blocked: draft.blockedCount,
                running: draft.runningCount,
                waitingCi: draft.waitingCiCount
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

            let openPrCount = max(draft.prs.count, draft.reportedOpenPrCount)

            return ProjectBoardItem(
                id: draft.key,
                name: draft.name,
                repo: draft.repo,
                isPinned: draft.isPinned,
                priority: draft.priority,
                status: status,
                headline: headline,
                activeGoal: draft.activeGoal ?? draft.goal,
                nextAction: draft.nextAction,
                runningCount: draft.runningCount,
                waitingCiCount: draft.waitingCiCount,
                needsYouCount: draft.needsYouCount,
                blockedCount: draft.blockedCount,
                totalThreads: draft.totalThreads,
                openPrs: draft.prs,
                openPrCount: openPrCount,
                decisions: draft.decisions,
                latestActivityAt: draft.latestActivityAt
            )
        }.sorted { lhs, rhs in
            if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
            if lhs.needsAttention != rhs.needsAttention { return lhs.needsAttention }
            if lhs.needsYouCount != rhs.needsYouCount { return lhs.needsYouCount > rhs.needsYouCount }
            if lhs.isBlocked != rhs.isBlocked { return lhs.isBlocked }
            if lhs.priorityRank != rhs.priorityRank { return lhs.priorityRank > rhs.priorityRank }
            if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
            if lhs.waitingCiCount != rhs.waitingCiCount { return lhs.waitingCiCount > rhs.waitingCiCount }
            if lhs.totalThreads != rhs.totalThreads { return lhs.totalThreads > rhs.totalThreads }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }

        return ProjectStatusBoardSnapshot(
            projects: items,
            pinnedCount: items.filter(\.isPinned).count,
            workingCount: items.filter(\.isWorking).count,
            needsYouCount: items.filter(\.needsAttention).count,
            blockedCount: items.filter(\.isBlocked).count
        )
    }

    private static func resolveStatus(
        explicit: String?,
        needsYou: Int,
        blocked: Int,
        running: Int,
        waitingCi: Int
    ) -> ProjectBoardStatus {
        if needsYou > 0 { return .needsYou }
        if let raw = nonEmpty(explicit)?.lowercased().replacingOccurrences(of: "-", with: "_") {
            switch raw {
            case "needs_you", "needs_human", "attention", "waiting_user": return .needsYou
            case "blocked", "stalled", "failed", "error", "infra_blocked": return .blocked
            case "working", "running", "active", "in_progress": return .working
            case "waiting_ci", "ci", "checks": return .waitingCI
            case "quiet", "idle", "done":
                if blocked > 0 { return .blocked }
                if running > 0 { return .working }
                if waitingCi > 0 { return .waitingCI }
                return .quiet
            default: break
            }
        }
        if blocked > 0 && running == 0 { return .blocked }
        if running > 0 { return .working }
        if waitingCi > 0 { return .waitingCI }
        if blocked > 0 { return .blocked }
        return .quiet
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

struct ProjectsStatusBoardView: View {
    var embedded: Bool = false
    var onSelectProject: ((String) -> Void)? = nil
    var onOpenNeedsYou: ((String?, String?) -> Void)? = nil

    @Environment(AppModel.self) private var model
    @Environment(\.appCanvas) private var canvas
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var selectedFilter: ProjectBoardFilter = .all
    @State private var searchText: String = ""

    private var snapshot: ProjectStatusBoardSnapshot {
        ProjectStatusBoardSnapshot.build(
            portfolio: model.latestFleetPortfolio,
            hierarchy: model.latestFleetHierarchy,
            fleetState: model.latestFleetState
        )
    }

    private var isInitialLoading: Bool {
        model.latestFleetPortfolio == nil
            && model.latestFleetHierarchy == nil
            && model.latestFleetState == nil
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
                    .searchable(text: $searchText, prompt: "Search projects, goals, PRs")
            }
        }
        .background(canvas)
        .task {
            await refreshBoard(force: false)
        }
        .accessibilityIdentifier("projects-status-board")
    }

    private func boardContent(
        snapshot currentSnapshot: ProjectStatusBoardSnapshot,
        visibleProjects: [ProjectBoardItem]
    ) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                summaryBar(currentSnapshot)

                if embedded {
                    inlineSearchBar
                }

                filterChipsBar(currentSnapshot)

                if isInitialLoading {
                    loadingPlaceholderCards
                } else if visibleProjects.isEmpty {
                    emptyBoardState(totalProjects: currentSnapshot.projects.count)
                } else {
                    ForEach(visibleProjects) { item in
                        projectCard(item)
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

    private func summaryBar(_ current: ProjectStatusBoardSnapshot) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                summaryStatText("\(current.pinnedCount) pinned", color: current.pinnedCount > 0 ? Theme.ink : Theme.muted)
                summaryDot
                summaryStatText("\(current.workingCount) working", color: current.workingCount > 0 ? accentPalette.color : Theme.muted)
                summaryDot
                summaryStatText("\(current.needsYouCount) needs you", color: current.needsYouCount > 0 ? Theme.caution : Theme.muted)
                summaryDot
                summaryStatText("\(current.blockedCount) blocked", color: current.blockedCount > 0 ? Theme.alert : Theme.muted)
            }
            .lineLimit(1)
            .minimumScaleFactor(0.8)

            Spacer(minLength: 4)

            if model.isRefreshingPortfolio || model.isRefreshingFleet {
                ProgressView()
                    .controlSize(.mini)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
        .accessibilityIdentifier("projects-board-summary")
    }

    private var summaryDot: some View {
        Text("·")
            .font(.caption.weight(.semibold))
            .foregroundStyle(Theme.muted.opacity(0.6))
    }

    private func summaryStatText(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.caption.weight(.medium).monospacedDigit())
            .foregroundStyle(color)
    }

    private var inlineSearchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: Theme.compactIconSize, weight: .regular))
                .foregroundStyle(Theme.muted)
            TextField("Search projects, goals, PRs", text: $searchText)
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
            HStack(spacing: 8) {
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
                            Text("\(count)")
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .opacity(isSelected ? 0.9 : 0.7)
                        }
                        .padding(.horizontal, 11)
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
                    .accessibilityIdentifier("projects-board-filter-\(filter.rawValue.lowercased().replacingOccurrences(of: " ", with: "-"))")
                }
            }
            .padding(.vertical, 1)
        }
    }

    private func projectCard(_ item: ProjectBoardItem) -> some View {
        let statusTint = statusColor(item.status)
        let showActiveGoalBlock: Bool = {
            guard let goal = item.activeGoal, !goal.isEmpty else { return false }
            if let headline = item.headline, headline.caseInsensitiveCompare(goal) == .orderedSame {
                return item.nextAction != nil
            }
            return true
        }()

        return VStack(alignment: .leading, spacing: 10) {
            Button {
                openProject(item.name)
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    // Top row: Pin + Project name + Priority + Live Status Pill
                    HStack(alignment: .center, spacing: 6) {
                        if item.isPinned {
                            Image(systemName: "pin.fill")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(accentPalette.color)
                        }
                        Text("#\(item.name)")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        if let priority = item.displayPriority {
                            priorityBadge(priority)
                        }
                        Spacer(minLength: 6)
                        statusPill(item.status, tint: statusTint)
                    }

                    // 1-2 line live status headline
                    if let headline = item.headline, !headline.isEmpty {
                        Text(headline)
                            .font(.footnote)
                            .foregroundStyle(Theme.ink.opacity(0.86))
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if let repo = item.repo, !repo.isEmpty {
                        Text(repo)
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }

                    // Active work goal / next action
                    if showActiveGoalBlock {
                        VStack(alignment: .leading, spacing: 3) {
                            if let goal = item.activeGoal,
                               !goal.isEmpty,
                               item.headline?.caseInsensitiveCompare(goal) != .orderedSame {
                                HStack(alignment: .top, spacing: 5) {
                                    Image(systemName: "scope")
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(Theme.muted)
                                        .padding(.top, 2)
                                    Text(goal)
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                        .lineLimit(2)
                                }
                            }
                            if let next = item.nextAction, !next.isEmpty {
                                HStack(alignment: .top, spacing: 5) {
                                    Image(systemName: "arrow.right.circle")
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(accentPalette.color)
                                        .padding(.top, 2)
                                    Text("Next: \(next)")
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                        .lineLimit(2)
                                }
                            }
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }

                    // Metrics row + activity age + chevron
                    HStack(spacing: 8) {
                        metricsStrip(item)
                        Spacer(minLength: 4)
                        if let age = relativeAge(item.latestActivityAt) {
                            Text(age)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(Theme.muted)
                        }
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted.opacity(0.65))
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            // Pending decision quick-jump row (separate button so tap targets never conflict)
            if let firstDecision = item.decisions.first {
                Button {
                    openNeedsYou(questionID: firstDecision.id, threadKey: firstDecision.threadKey)
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(Theme.caution)
                        Text(firstDecision.title)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        if item.decisions.count > 1 {
                            Text("+\(item.decisions.count - 1)")
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .foregroundStyle(Theme.caution)
                        }
                        Spacer(minLength: 4)
                        Text("Review")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.caution)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(Theme.caution)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.caution.opacity(0.11), in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            .strokeBorder(Theme.caution.opacity(0.32), lineWidth: Theme.hairlineWidth)
                    )
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }

            // Tappable GitHub PR chips
            if !item.openPrs.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(item.openPrs) { pr in
                            prChip(pr)
                        }
                    }
                }
            }
        }
        .padding(13)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(
                    item.needsAttention ? Theme.caution.opacity(0.35) : Theme.edge,
                    lineWidth: Theme.hairlineWidth
                )
        )
        .accessibilityIdentifier("projects-board-card-\(item.id)")
    }

    @ViewBuilder
    private func metricsStrip(_ item: ProjectBoardItem) -> some View {
        let parts = metricSegments(item)
        if parts.isEmpty {
            Text(item.totalThreads > 0 ? "\(item.totalThreads) chats" : "No active threads")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(Theme.muted)
        } else {
            HStack(spacing: 6) {
                ForEach(Array(parts.enumerated()), id: \.offset) { index, part in
                    if index > 0 {
                        Text("·")
                            .font(.caption2)
                            .foregroundStyle(Theme.muted.opacity(0.5))
                    }
                    Text(part.text)
                        .font(.caption2.weight(part.emphasized ? .semibold : .regular).monospacedDigit())
                        .foregroundStyle(part.color)
                }
            }
            .lineLimit(1)
        }
    }

    private func metricSegments(_ item: ProjectBoardItem) -> [(text: String, color: Color, emphasized: Bool)] {
        var out: [(String, Color, Bool)] = []
        if item.runningCount > 0 {
            out.append(("\(item.runningCount) running", accentPalette.color, true))
        }
        if item.waitingCiCount > 0 {
            out.append(("\(item.waitingCiCount) CI", Color(red: 0.34, green: 0.65, blue: 1.0), false))
        }
        if item.needsYouCount > 0 {
            out.append(("\(item.needsYouCount) needs you", Theme.caution, true))
        }
        if item.blockedCount > 0 {
            out.append(("\(item.blockedCount) blocked", Theme.alert, true))
        }
        if item.openPrCount > 0 {
            out.append(("\(item.openPrCount) \(item.openPrCount == 1 ? "PR" : "PRs")", Theme.muted, false))
        }
        return out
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
            .font(.system(size: 9.5, weight: .bold))
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .foregroundStyle(tint)
            .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
    }

    private func statusPill(_ status: ProjectBoardStatus, tint: Color) -> some View {
        HStack(spacing: 4) {
            Image(systemName: status.systemImage)
                .font(.system(size: 9, weight: .semibold))
            Text(status.label)
                .font(.caption2.weight(.semibold))
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .foregroundStyle(tint)
        .background(tint.opacity(0.14), in: Capsule())
    }

    @ViewBuilder
    private func prChip(_ pr: ProjectBoardPR) -> some View {
        let label = HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.pull")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(prCIColor(pr.ciStatus))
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
        .padding(.vertical, 5)
        .background(Theme.surfaceFill, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))

        if let url = pr.url {
            Link(destination: url) {
                label
            }
            .buttonStyle(.plain)
        } else {
            label
        }
    }

    private func statusColor(_ status: ProjectBoardStatus) -> Color {
        switch status {
        case .needsYou: return Theme.caution
        case .blocked: return Theme.alert
        case .working: return accentPalette.color
        case .waitingCI: return Color(red: 0.34, green: 0.65, blue: 1.0)
        case .quiet: return Theme.muted
        }
    }

    private func prCIColor(_ ciStatus: String?) -> Color {
        switch (ciStatus ?? "").lowercased() {
        case "passing", "success", "green": return accentPalette.color
        case "failing", "failure", "error", "red": return Theme.alert
        case "pending", "running", "in_progress": return Theme.caution
        default: return Theme.muted
        }
    }

    private func relativeAge(_ date: Date?) -> String? {
        guard let date else { return nil }
        let minutes = max(0, Int(Date().timeIntervalSince(date) / 60))
        return RelativeTime.compact(minutes: minutes)
    }

    private var loadingPlaceholderCards: some View {
        VStack(spacing: 10) {
            ForEach(0..<4, id: \.self) { _ in
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        RoundedRectangle(cornerRadius: 4)
                            .fill(Theme.surfaceFill)
                            .frame(width: 130, height: 14)
                        Spacer()
                        RoundedRectangle(cornerRadius: 8)
                            .fill(Theme.surfaceFill)
                            .frame(width: 68, height: 18)
                    }
                    RoundedRectangle(cornerRadius: 4)
                        .fill(Theme.surfaceFill)
                        .frame(maxWidth: .infinity)
                        .frame(height: 12)
                    RoundedRectangle(cornerRadius: 4)
                        .fill(Theme.surfaceFill)
                        .frame(width: 160, height: 10)
                }
                .padding(14)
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
            Text(totalProjects == 0 ? "No active or pinned projects yet" : "No projects match this filter")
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

    private func refreshBoard(force: Bool) async {
        async let portfolioSync: Void = model.refreshPortfolio(force: force)
        async let fleetSync: Void = model.refreshFleet(force: force)
        _ = await (portfolioSync, fleetSync)
    }
}
