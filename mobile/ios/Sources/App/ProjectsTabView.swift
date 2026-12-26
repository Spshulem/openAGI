import SupervisorChannelsKit
import SwiftUI

private enum ProjectsQuickFilter: String, CaseIterable, Identifiable {
    case all = "All"
    case live = "Live"
    case waiting = "Waiting on you"
    case pinned = "Pinned"

    var id: String { rawValue }
}

private enum ProjectsSelection: Hashable {
    case thread(String)
    case project(String)
}

/// First-class Projects & Threads destination (one of the 4 tabs:
/// Inbox · Projects · Chat · Today). Replaces hopping back to Paseo by
/// putting every project, live thread, last line, elapsed time, and full
/// streaming `FleetConversationView` one tap away.
struct ProjectsTabView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var searchText = ""
    @State private var quickFilter: ProjectsQuickFilter = .all
    @State private var selection: ProjectsSelection?
    @State private var showingRequestsSheet = false
    @State private var showingBoardSheet = false
    @State private var expandedProjects: Set<String> = []

    private var healthPresentation: InboxHealthPresentation {
        QuietHealthEvaluator.presentation(
            fleetState: model.latestFleetState,
            hubUnreachable: !model.isSynced,
            hubUnreachableLine: nil
        )
    }

    private struct RenderSnapshot {
        let allThreads: [FleetThread]
        let threadsByKey: [String: FleetThread]
        let boardSnapshot: ProjectStatusBoardSnapshot
        let liveThreads: [FleetThread]
        let threadsByProjectID: [String: [FleetThread]]
        let assignedThreadKeys: Set<String>
    }

    private func makeSnapshot() -> RenderSnapshot {
        let sorted = (model.latestFleetState?.snapshot?.threads ?? [])
            .sorted { lhs, rhs in
                let lLive = isLive(lhs)
                let rLive = isLive(rhs)
                if lLive != rLive { return lLive }
                let lt = lhs.lastActivityAt ?? lhs.runningSince ?? .distantPast
                let rt = rhs.lastActivityAt ?? rhs.runningSince ?? .distantPast
                return lt > rt
            }
        let byKey = Dictionary(sorted.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        let board = ProjectStatusBoardSnapshot.build(
            portfolio: model.latestFleetPortfolio,
            hierarchy: model.latestFleetHierarchy,
            fleetState: model.latestFleetState
        )
        var byProject: [String: [FleetThread]] = [:]
        var assigned = Set<String>()
        for project in board.projects {
            var found: [FleetThread] = []
            var seen = Set<String>()
            for pt in project.threads {
                assigned.insert(pt.key)
                if let full = byKey[pt.key], seen.insert(full.key).inserted {
                    found.append(full)
                }
            }
            let targetName = project.name.lowercased()
            let targetRepo = project.repo?.lowercased()
            for t in sorted {
                let pMatch = (t.project?.lowercased() == targetName)
                    || (targetRepo != nil && t.repo?.lowercased() == targetRepo)
                if pMatch {
                    assigned.insert(t.key)
                    if seen.insert(t.key).inserted {
                        found.append(t)
                    }
                }
            }
            byProject[project.id] = found
        }
        return RenderSnapshot(
            allThreads: sorted,
            threadsByKey: byKey,
            boardSnapshot: board,
            liveThreads: sorted.filter(isLive),
            threadsByProjectID: byProject,
            assignedThreadKeys: assigned
        )
    }

    private func isLive(_ thread: FleetThread) -> Bool {
        let s = (thread.agentStatus ?? thread.state ?? "").lowercased()
        return thread.live || s == "running" || s == "initializing" || s == "local-verify"
    }

    private func isWaiting(_ thread: FleetThread) -> Bool {
        let s = (thread.agentStatus ?? thread.state ?? "").lowercased()
        return s == "waiting" || s == "needs-human" || thread.decision != nil
    }

    private func matchesSearch(_ text: String, query: String) -> Bool {
        guard !query.isEmpty else { return true }
        return text.localizedCaseInsensitiveContains(query)
    }

    private func filteredProjects(in snap: RenderSnapshot, query q: String) -> [ProjectBoardItem] {
        snap.boardSnapshot.projects.filter { project in
            let projectThreads = snap.threadsByProjectID[project.id] ?? []
            switch quickFilter {
            case .all: break
            case .live:
                if project.runningCount == 0 && !projectThreads.contains(where: isLive) {
                    return false
                }
            case .waiting:
                if project.stage != .waitingOnYou && project.totalNeedsYou == 0 {
                    return false
                }
            case .pinned:
                if !project.isPinned { return false }
            }
            guard !q.isEmpty else { return true }
            if matchesSearch(project.name, query: q)
                || matchesSearch(project.repo ?? "", query: q)
                || matchesSearch(project.headline ?? "", query: q)
                || matchesSearch(project.stageReason, query: q) {
                return true
            }
            return projectThreads.contains { thread in
                matchesSearch(SupervisorFormat.name(thread), query: q)
                    || matchesSearch(thread.lastAgentText ?? "", query: q)
                    || matchesSearch(thread.branch ?? "", query: q)
                    || matchesSearch(thread.repo ?? "", query: q)
            }
        }
    }

    private func filteredThreads(for project: ProjectBoardItem, in snap: RenderSnapshot, query q: String) -> [FleetThread] {
        (snap.threadsByProjectID[project.id] ?? []).filter { t in
            if quickFilter == .live && !isLive(t) { return false }
            if quickFilter == .waiting && !isWaiting(t) { return false }
            guard !q.isEmpty else { return true }
            return matchesSearch(SupervisorFormat.name(t), query: q)
                || matchesSearch(t.lastAgentText ?? "", query: q)
                || matchesSearch(t.branch ?? "", query: q)
                || matchesSearch(t.repo ?? "", query: q)
                || matchesSearch(project.name, query: q)
        }
    }

    private func ungroupedThreads(in snap: RenderSnapshot, query q: String) -> [FleetThread] {
        snap.allThreads.filter { t in
            guard !snap.assignedThreadKeys.contains(t.key) else { return false }
            switch quickFilter {
            case .all: break
            case .live: if !isLive(t) { return false }
            case .waiting: if !isWaiting(t) { return false }
            case .pinned: return false
            }
            guard !q.isEmpty else { return true }
            return matchesSearch(SupervisorFormat.name(t), query: q)
                || matchesSearch(t.lastAgentText ?? "", query: q)
                || matchesSearch(t.branch ?? "", query: q)
                || matchesSearch(t.repo ?? "", query: q)
        }
    }

    private func siblingThreads(for thread: FleetThread, in snap: RenderSnapshot) -> [FleetThread] {
        let repo = thread.repo?.lowercased()
        let project = thread.project?.lowercased()
        return snap.allThreads.filter { other in
            if let repo, !repo.isEmpty, other.repo?.lowercased() == repo { return true }
            if let project, !project.isEmpty, other.project?.lowercased() == project { return true }
            return other.key == thread.key
        }
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        let snap = makeSnapshot()
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        GeometryReader { geometry in
            let rtl = layoutDirection == .rightToLeft
            let fold = DuoLayout.division(in: geometry, layoutDirection: layoutDirection)
            let foldSidebarWidth = ChatBookPages.sidebarWidth(
                division: fold,
                size: geometry.size,
                rightToLeft: rtl
            )
            let isSplit = foldSidebarWidth != nil || (horizontalSizeClass == .regular && geometry.size.width >= 700)
            if isSplit {
                NavigationSplitView {
                    sidebarContent(isSplit: true, snap: snap, query: query)
                        .navigationSplitViewColumnWidth(
                            min: foldSidebarWidth ?? 280,
                            ideal: foldSidebarWidth ?? 340,
                            max: foldSidebarWidth ?? 420
                        )
                } detail: {
                    NavigationStack {
                        detailContent(snap: snap, query: query)
                    }
                }
                .navigationSplitViewStyle(.balanced)
            } else {
                NavigationStack {
                    sidebarContent(isSplit: false, snap: snap, query: query)
                        .navigationDestination(item: $selection) { item in
                            detailView(for: item, snap: snap, query: query)
                        }
                }
            }
        }
        .sheet(isPresented: $showingRequestsSheet) {
            OwnerRequestsSheet(
                onOpenThread: { threadKey in
                    showingRequestsSheet = false
                    selection = .thread(threadKey)
                },
                onSendToSupervisor: { prompt in
                    let supervisorConv = model.conversations.selected(.supervisor)
                    Task { @MainActor in
                        await supervisorConv.send(prompt)
                    }
                }
            )
            .environment(model)
        }
        .sheet(isPresented: $showingBoardSheet) {
            NavigationStack {
                ProjectsStatusBoardView(
                    onOpenNeedsYou: { _, _ in
                        showingBoardSheet = false
                        model.selectedTab = .inbox
                    },
                    onOpenThread: { threadKey in
                        showingBoardSheet = false
                        selection = .thread(threadKey)
                    }
                )
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done") { showingBoardSheet = false }
                    }
                }
            }
            .environment(model)
        }
        .onChange(of: model.requestedOpenThreadKey, initial: true) { _, key in
            guard let key, !key.isEmpty else { return }
            selection = .thread(key)
            model.requestedOpenThreadKey = nil
        }
        .task {
            async let fleet: Void = model.refreshFleet()
            async let portfolio: Void = model.refreshPortfolio()
            async let requests: Void = model.refreshRequests()
            _ = await (fleet, portfolio, requests)
        }
    }

    private func sidebarContent(isSplit: Bool, snap: RenderSnapshot, query: String) -> some View {
        let projects = filteredProjects(in: snap, query: query)
        let ungrouped = ungroupedThreads(in: snap, query: query)
        return List {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(ProjectsQuickFilter.allCases) { filter in
                            let active = quickFilter == filter
                            Button {
                                quickFilter = filter
                            } label: {
                                Text(filter.rawValue)
                                    .font(.caption.weight(active ? .semibold : .medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(
                                        active ? accentPalette.color : Theme.surface,
                                        in: Capsule()
                                    )
                                    .foregroundStyle(active ? Color.white : Theme.ink)
                                    .overlay(
                                        Capsule()
                                            .strokeBorder(active ? Color.clear : Theme.edge, lineWidth: Theme.hairlineWidth)
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("projects-filter-\(filter.rawValue.lowercased())")
                        }
                    }
                    .padding(.vertical, 2)
                }
                .listRowInsets(EdgeInsets(top: 4, leading: Theme.gutter, bottom: 4, trailing: Theme.gutter))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }

            if !snap.liveThreads.isEmpty && quickFilter == .all && query.isEmpty {
                Section("Live now (\(snap.liveThreads.count))") {
                    ForEach(snap.liveThreads.prefix(8)) { thread in
                        threadRow(thread, isSplit: isSplit)
                    }
                }
            }

            ForEach(projects) { project in
                let projectThreads = filteredThreads(for: project, in: snap, query: query)
                Section {
                    projectHeaderRow(project, threadCount: projectThreads.count, isSplit: isSplit)
                    let showThreads = expandedProjects.contains(project.id)
                        || !query.isEmpty
                        || quickFilter == .live
                        || project.isPinned
                    if showThreads {
                        ForEach(projectThreads.prefix(12)) { thread in
                            threadRow(thread, isSplit: isSplit)
                        }
                    }
                }
            }

            if !ungrouped.isEmpty {
                Section("Other threads (\(ungrouped.count))") {
                    ForEach(ungrouped.prefix(40)) { thread in
                        threadRow(thread, isSplit: isSplit)
                    }
                }
            }

            if projects.isEmpty && ungrouped.isEmpty {
                Section {
                    ContentUnavailableView(
                        searchText.isEmpty ? "No matching projects" : "No results for \"\(searchText)\"",
                        systemImage: "folder",
                        description: Text("Pull to refresh or switch filters.")
                    )
                    .listRowBackground(Color.clear)
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Theme.canvas)
        .searchable(text: $searchText, prompt: "Search projects & threads")
        .refreshable {
            async let fleet: Void = model.refreshFleet()
            async let portfolio: Void = model.refreshPortfolio()
            async let requests: Void = model.refreshRequests()
            _ = await (fleet, portfolio, requests)
        }
        .navigationTitle("Projects")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                QuietHealthDotButton(presentation: healthPresentation)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Requests", systemImage: "checklist") {
                    showingRequestsSheet = true
                }
                .accessibilityIdentifier("projects-requests-button")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Board", systemImage: "square.grid.2x2") {
                    showingBoardSheet = true
                }
                .accessibilityIdentifier("projects-board-button")
            }
        }
        .accessibilityIdentifier("projects-tab-list")
    }

    private func projectHeaderRow(_ project: ProjectBoardItem, threadCount: Int, isSplit: Bool) -> some View {
        let isExpanded = expandedProjects.contains(project.id) || project.isPinned
        let isSelected = selection == .project(project.id)
        return Button {
            if isSplit {
                selection = .project(project.id)
            }
            if expandedProjects.contains(project.id) {
                expandedProjects.remove(project.id)
            } else {
                expandedProjects.insert(project.id)
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: project.stage.systemImage)
                    .font(.subheadline)
                    .foregroundStyle(stageColor(project.stage))
                    .frame(width: 20)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(project.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        if project.isPinned {
                            Image(systemName: "pin.fill")
                                .font(.caption2)
                                .foregroundStyle(accentPalette.color)
                        }
                    }
                    Text(project.headline ?? project.stageReason)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                if project.runningCount > 0 {
                    Text("\(project.runningCount) live")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(Theme.live)
                } else if project.totalNeedsYou > 0 {
                    Text("\(project.totalNeedsYou) waiting")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(Theme.caution)
                } else if threadCount > 0 {
                    Text("\(threadCount)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Theme.muted)
            }
            .padding(.vertical, 4)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(isSelected ? Theme.surfaceActive : Theme.surface)
        .accessibilityIdentifier("project-row-\(project.id)")
    }

    private func threadRow(_ thread: FleetThread, isSplit: Bool) -> some View {
        let live = isLive(thread)
        let waiting = isWaiting(thread)
        let isSelected = selection == .thread(thread.key)
        return Button {
            selection = .thread(thread.key)
        } label: {
            HStack(alignment: .top, spacing: 9) {
                Circle()
                    .fill(live ? Theme.live : (waiting ? Theme.caution : Theme.muted.opacity(0.45)))
                    .frame(width: 8, height: 8)
                    .padding(.top, 5)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(SupervisorFormat.name(thread))
                            .font(.subheadline.weight(isSelected ? .semibold : .medium))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if live, let since = thread.runningSince {
                            Text(since, style: .timer)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(Theme.live)
                        } else if let updated = thread.lastActivityAt {
                            Text(updated, style: .relative)
                                .font(.caption2)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    let subtitle = thread.lastTool.flatMap { $0.isEmpty ? nil : $0 }
                        ?? thread.lastAgentText
                        ?? thread.reason
                        ?? thread.branch
                        ?? thread.repo
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.vertical, 3)
            .padding(.leading, isSplit ? 8 : 10)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(isSelected ? Theme.surfaceActive : Color.clear)
        .accessibilityIdentifier("project-thread-row-\(thread.key)")
    }

    @ViewBuilder
    private func detailContent(snap: RenderSnapshot, query: String) -> some View {
        if let selection {
            detailView(for: selection, snap: snap, query: query)
        } else if let firstLive = snap.liveThreads.first ?? snap.allThreads.first {
            FleetConversationView(
                thread: firstLive,
                siblingThreads: siblingThreads(for: firstLive, in: snap),
                onSelectSibling: { sibling in
                    selection = .thread(sibling.key)
                }
            )
        } else {
            ContentUnavailableView(
                "Select a project or thread",
                systemImage: "folder",
                description: Text("Live agent activity, steps, and replies appear here.")
            )
        }
    }

    @ViewBuilder
    private func detailView(for item: ProjectsSelection, snap: RenderSnapshot, query: String) -> some View {
        switch item {
        case let .thread(key):
            if let thread = snap.threadsByKey[key] {
                FleetConversationView(
                    thread: thread,
                    siblingThreads: siblingThreads(for: thread, in: snap),
                    onSelectSibling: { sibling in
                        selection = .thread(sibling.key)
                    }
                )
            } else {
                FleetConversationView(thread: FleetThread(key: key))
            }
        case let .project(id):
            if let project = snap.boardSnapshot.projects.first(where: { $0.id == id }) {
                projectOverview(project, snap: snap, query: query)
            } else {
                ContentUnavailableView("Project unavailable", systemImage: "folder")
            }
        }
    }

    private func projectOverview(_ project: ProjectBoardItem, snap: RenderSnapshot, query: String) -> some View {
        let projectThreads = filteredThreads(for: project, in: snap, query: query)
        return List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Label(project.stage.label, systemImage: project.stage.systemImage)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(stageColor(project.stage))
                    if let headline = project.headline, !headline.isEmpty {
                        Text(headline)
                            .font(.body)
                            .foregroundStyle(Theme.ink)
                    }
                    Text(project.stageReason)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                    if let next = project.nextAction, !next.isEmpty {
                        Text("Next: \(next)")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(accentPalette.color)
                    }
                }
                .padding(.vertical, 4)
            }
            if !projectThreads.isEmpty {
                Section("Threads (\(projectThreads.count))") {
                    ForEach(projectThreads) { thread in
                        threadRow(thread, isSplit: true)
                    }
                }
            }
            if !project.openPrs.isEmpty {
                Section("Open PRs (\(project.openPrs.count))") {
                    ForEach(project.openPrs) { pr in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(pr.title ?? pr.label)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(Theme.ink)
                            if let ci = pr.ciStatus, !ci.isEmpty {
                                Text("CI: \(ci)")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                    }
                }
            }
            if project.totalNeedsYou > 0 {
                Section {
                    Button("Review \(project.totalNeedsYou) waiting in Inbox", systemImage: "tray") {
                        model.selectedTab = .inbox
                    }
                }
            }
        }
        .navigationTitle(project.name)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func stageColor(_ stage: ProjectBoardStage) -> Color {
        switch stage {
        case .waitingOnYou: return Theme.caution
        case .movingForward: return Theme.live
        case .idle: return Theme.muted
        case .done: return .green
        }
    }
}
