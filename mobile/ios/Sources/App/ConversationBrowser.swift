import SupervisorChannelsKit
import SwiftUI

struct ConversationBrowser: View {
    @Environment(AppModel.self) private var model
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette
    @Binding var thread: ConversationThread
    var onSelect: (UUID?) -> Void
    @State private var search = ""
    @State private var showLegacyAgentChats = false
    @State private var showingNewProjectAlert = false
    @State private var newProjectName = ""
    @State private var newProjectTheme = ""
    @State private var utilitySheet: SidebarUtilitySheet?
    @State private var showingGlobalSearch = false
    @AppStorage("workspace.iosSidebarGroupMode") private var sidebarGroupModeRaw = "status"
    @AppStorage("workspace.iosShowEmptyProjects") private var showEmptyProjects = false
    @State private var expandedStatusBuckets: Set<SupervisorWorkspaceStatusBucket> = []
    @State private var collapsedStatusProjects: Set<String> = []
    @State private var expandedStatusProjectCaps: Set<String> = []

    private enum SidebarUtilitySheet: String, Identifiable {
        case importHistory, hosts, schedules, appearance, settings
        var id: String { rawValue }
    }

    private var isUITesting: Bool {
        ProcessInfo.processInfo.arguments.contains("--ui-testing")
    }

    private var showsWorkspaceChannels: Bool {
        !model.isOnPhone && !isUITesting
    }

    private var fleetCards: [SupervisorCard] {
        model.ownerDecisions
    }

    private var fleetThreads: [FleetThread] {
        model.latestFleetState?.snapshot?.threads ?? []
    }

    private var hierarchyProjects: [FleetProjectGroup] {
        model.latestFleetHierarchy?.projects ?? []
    }

    private var decisionItems: [SupervisorDecisionItem] {
        fleetCards.map { card in
            SupervisorDecisionItem(
                id: card.id,
                project: SupervisorChannelGrouping.normalizeProject(explicit: card.project, repo: card.repo, workspace: card.workspace),
                subchannel: card.subchannel,
                headline: card.headline,
                kindLabel: card.kindLabel ?? "Needs you",
                risky: card.risky
            )
        }
    }

    private var sessionBriefs: [SupervisorSessionBrief] {
        var hierarchyMetaByKey: [String: (project: String, theme: String?)] = [:]
        for proj in hierarchyProjects {
            for th in proj.themes {
                let cleanTheme = th.name.caseInsensitiveCompare("General & Standalone") == .orderedSame ? nil : th.name
                for s in th.sessions where !s.key.isEmpty {
                    hierarchyMetaByKey[s.key] = (proj.name, cleanTheme)
                }
            }
        }

        var seen = Set<String>()
        var out: [SupervisorSessionBrief] = fleetThreads.map { t in
            seen.insert(t.key)
            let hMeta = hierarchyMetaByKey[t.key]
            let proj = SupervisorChannelGrouping.normalizeProject(
                explicit: t.project ?? hMeta?.project,
                repo: t.repo,
                workspace: t.workspace
            )
            let sub = t.subchannel ?? hMeta?.theme.map { "\(proj)/\($0)" }
            return SupervisorSessionBrief(
                id: t.key,
                project: proj,
                subchannel: sub,
                theme: hMeta?.theme ?? "General",
                title: SupervisorFormat.name(t),
                state: t.state ?? "idle",
                lastActivityISO: t.lastActivityAt.map { $0.ISO8601Format() }
            )
        }

        for proj in hierarchyProjects {
            let normProj = SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo)
            for th in proj.themes {
                let cleanTheme = th.name.caseInsensitiveCompare("General & Standalone") == .orderedSame ? nil : th.name
                let sub = cleanTheme.map { "\(normProj)/\($0)" }
                for s in th.sessions where !s.key.isEmpty && seen.insert(s.key).inserted {
                    out.append(SupervisorSessionBrief(
                        id: s.key,
                        project: normProj,
                        subchannel: sub,
                        theme: cleanTheme ?? "General",
                        title: s.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? s.title! : s.key,
                        host: s.host,
                        state: s.state ?? "idle"
                    ))
                }
            }
        }
        return out
    }

    private var pinnedProjectKeys: Set<String> {
        var keys = Set(
            hierarchyProjects
                .filter(\.pinned)
                .map { SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo).lowercased() }
                .filter { !$0.isEmpty && $0 != "general" }
        )
        for proj in model.latestFleetPortfolio?.projects ?? [] where proj.pinned == true {
            let key = SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo).lowercased()
            if !key.isEmpty && key != "general" {
                keys.insert(key)
            }
        }
        return keys
    }

    private var preferredProjectDisplayNames: [String] {
        var names = hierarchyProjects.map { SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo) }
        for proj in model.latestFleetPortfolio?.projects ?? [] {
            names.append(SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo))
        }
        return names
    }

    private var projectChannels: [SupervisorChannelSummary] {
        let pinnedKeys = pinnedProjectKeys
        let displayMap = SupervisorChannelGrouping.canonicalProjectDisplayNames(
            preferred: preferredProjectDisplayNames,
            items: decisionItems,
            sessions: sessionBriefs
        )
        var base = SupervisorChannelGrouping.projectChannels(
            from: decisionItems,
            sessions: sessionBriefs,
            pinnedProjects: pinnedKeys,
            preferredDisplayNames: preferredProjectDisplayNames
        )
        var seen = Set(base.map { ch -> String in
            if case let .project(name) = ch.kind { return name.lowercased() }
            return ch.displayName.lowercased()
        })
        for proj in hierarchyProjects {
            let norm = SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo)
            let key = norm.lowercased()
            let isPinnedProject = proj.pinned || pinnedKeys.contains(key)
            let hasSessions = proj.counts.total > 0 || proj.counts.running > 0 || proj.needsYouCount > 0 || proj.themes.contains(where: { !$0.sessions.isEmpty })
            guard key != "general", (showEmptyProjects || isPinnedProject || hasSessions), seen.insert(key).inserted else { continue }
            let canonical = displayMap[key] ?? norm
            base.append(SupervisorChannelSummary(
                id: "project:\(key)",
                kind: .project(canonical),
                displayName: "# \(canonical)",
                waitingCount: proj.needsYouCount,
                runningCount: proj.counts.running,
                totalCount: proj.counts.total,
                isPinned: isPinnedProject
            ))
        }
        for proj in model.latestFleetPortfolio?.projects ?? [] {
            let norm = SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo)
            let key = norm.lowercased()
            let isPinnedProject = (proj.pinned == true) || pinnedKeys.contains(key)
            let hasSessions = proj.counts.total > 0 || proj.counts.running > 0 || proj.counts.needsYou > 0 || proj.counts.activeWork > 0
            guard key != "general", (showEmptyProjects || isPinnedProject || hasSessions), seen.insert(key).inserted else { continue }
            let canonical = displayMap[key] ?? norm
            base.append(SupervisorChannelSummary(
                id: "project:\(key)",
                kind: .project(canonical),
                displayName: "# \(canonical)",
                waitingCount: proj.counts.needsYou + proj.counts.orphanedNeedsHuman,
                runningCount: proj.counts.running,
                totalCount: proj.counts.total,
                isPinned: isPinnedProject
            ))
        }
        let filtered = showEmptyProjects
            ? base
            : base.filter { $0.isPinned || $0.waitingCount > 0 || $0.runningCount > 0 || $0.totalCount > 0 }
        return filtered.sorted { lhs, rhs in
            if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
            if lhs.waitingCount != rhs.waitingCount { return lhs.waitingCount > rhs.waitingCount }
            if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }
    }

    private var pinnedProjectChannels: [SupervisorChannelSummary] {
        projectChannels.filter(\.isPinned)
    }

    private func mergedSubchannels(forProject projName: String) -> [SupervisorSubchannelSummary] {
        var base = SupervisorChannelGrouping.subchannels(
            forProject: projName,
            from: decisionItems,
            sessions: sessionBriefs
        )
        var seen = Set(base.map { $0.displayName.lowercased() })
        if let hProj = hierarchyProjects.first(where: {
            $0.name.caseInsensitiveCompare(projName) == .orderedSame
                || SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo).caseInsensitiveCompare(projName) == .orderedSame
        }) {
            for th in hProj.themes {
                guard th.name.caseInsensitiveCompare("General & Standalone") != .orderedSame,
                      th.name.caseInsensitiveCompare(projName) != .orderedSame else { continue }
                let display = "/\(th.name)"
                guard seen.insert(display.lowercased()).inserted else { continue }
                base.append(SupervisorSubchannelSummary(
                    id: "subchannel:\(projName.lowercased())/\(th.id.lowercased())",
                    project: projName,
                    subchannel: "\(projName)/\(th.name)",
                    displayName: display,
                    waitingCount: th.needsYouCount,
                    runningCount: th.counts.running,
                    totalCount: th.counts.total
                ))
            }
        }
        return base
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        List {
            if let error = model.conversations.error {
                Section {
                    DisclosureGroup("Conversation list unavailable") {
                        Text(error).font(.footnote).foregroundStyle(Theme.muted)
                    }
                    .foregroundStyle(Theme.ink)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    Button("Retry", systemImage: "arrow.clockwise") { Task { await model.conversations.refresh() } }
                        .foregroundStyle(accentPalette.color)
                        .buttonStyle(.plain)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
            }

            if showsWorkspaceChannels && search.isEmpty {
                workspaceChannelsSection
                if !pinnedProjectChannels.isEmpty {
                    pinnedProjectsSection
                }
                projectsSection
            }

            if isUITesting || model.isOnPhone {
                ForEach(ConversationThread.allCases, id: \.self) { kind in
                    threadSection(kind: kind, headerTitle: kind == .agent ? "Agent" : "Supervisor")
                }
            } else {
                // Consolidated OpenAGI experience: Supervisor threads are primary;
                // legacy Agent threads stay accessible below without splitting the workspace.
                threadSection(kind: .supervisor, headerTitle: "Threads")
                let agentRecords = records(.agent).filter {
                    search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) || $0.preview.localizedCaseInsensitiveContains(search)
                }
                if !agentRecords.isEmpty {
                    Section {
                        DisclosureGroup("Direct agent chats (\(agentRecords.count))", isExpanded: $showLegacyAgentChats) {
                            ForEach(agentRecords, id: \.key) { record in
                                conversationRow(record: record, kind: .agent)
                            }
                        }
                        .font(.subheadline)
                        .foregroundStyle(Theme.muted)
                        .tint(Theme.muted)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 2, leading: 10, bottom: 2, trailing: 10))
                    }
                }
            }

            if !search.isEmpty {
                Section("Messages in selected chat") {
                    ForEach(model.conversations.selected(thread).messages.filter { $0.text.localizedCaseInsensitiveContains(search) }) { message in
                        Button { onSelect(message.id) } label: {
                            Text(message.text)
                                .lineLimit(3)
                                .foregroundStyle(Theme.ink)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
                    }
                }
            }
        }
        .listStyle(.grouped)
        .listSectionSpacing(10)
        .scrollContentBackground(.hidden)
        .background(Theme.sidebar)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !isUITesting {
                sidebarFooterUtilityRow
            }
        }
        .navigationTitle(showsWorkspaceChannels ? "Workspace" : "Conversations")
        .modifier(OptionalSidebarSearchable(enabled: !showsWorkspaceChannels, text: $search))
        .sheet(isPresented: $showingGlobalSearch) {
            MobileSearchSheet()
                .environment(model)
        }
        .sheet(item: $utilitySheet) { sheet in
            switch sheet {
            case .importHistory:
                NavigationStack {
                    CodingImportSheet {
                        utilitySheet = nil
                    }
                }
            case .hosts:
                ServerDiscoverySheet(server: model.credentials.server) { _ in
                    utilitySheet = nil
                }
            case .schedules:
                NavigationStack {
                    ScheduledJobsView()
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { utilitySheet = nil }
                            }
                        }
                }
            case .appearance:
                NavigationStack {
                    AppearanceView()
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { utilitySheet = nil }
                            }
                        }
                }
            case .settings:
                SettingsView(onRevoked: { AppSession.shared.revoked() })
            }
        }
        .refreshable {
            await model.conversations.refresh()
            if showsWorkspaceChannels {
                if let fresh = try? await model.client.fleetState() {
                    model.latestFleetState = fresh
                }
                if let hierarchy = try? await model.client.fleetHierarchy(limit: 60) {
                    model.latestFleetHierarchy = hierarchy
                }
                await model.refreshPortfolio(force: true)
            }
        }
        .task {
            await model.conversations.refresh()
            if showsWorkspaceChannels {
                if model.latestFleetState == nil, let fresh = try? await model.client.fleetState() {
                    model.latestFleetState = fresh
                }
                if let hierarchy = try? await model.client.fleetHierarchy(limit: 60) {
                    model.latestFleetHierarchy = hierarchy
                }
                await model.refreshPortfolio()
            }
        }
        .alert("New OpenAGI Project", isPresented: $showingNewProjectAlert) {
            TextField("Project name (e.g. openAGI, Marketing)", text: $newProjectName)
            TextField("Optional theme (e.g. iOS, CI)", text: $newProjectTheme)
            Button("Create") {
                let name = newProjectName.trimmingCharacters(in: .whitespacesAndNewlines)
                let theme = newProjectTheme.trimmingCharacters(in: .whitespacesAndNewlines)
                newProjectName = ""
                newProjectTheme = ""
                guard !name.isEmpty else { return }
                Task {
                    try? await model.client.fleetUpsertProject(name: name, theme: theme.isEmpty ? nil : theme)
                    if let hierarchy = try? await model.client.fleetHierarchy(limit: 60) {
                        model.latestFleetHierarchy = hierarchy
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                newProjectName = ""
                newProjectTheme = ""
            }
        } message: {
            Text("Organize sessions and tasks into projects and themes directly inside OpenAGI.")
        }
        .accessibilityIdentifier("conversation-browser")
    }

    // Clean Paseo-style icon-only utility bar: Import, Hosts, Schedules, spacer, Appearance/Settings.
    private var sidebarFooterUtilityRow: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(Theme.edge)
                .frame(height: Theme.hairlineWidth)
            HStack(spacing: 4) {
                sidebarUtilityIconButton(
                    label: "Import",
                    systemImage: "square.and.arrow.down",
                    identifier: "sidebar-utility-import"
                ) {
                    utilitySheet = .importHistory
                }
                sidebarUtilityIconButton(
                    label: "Hosts",
                    systemImage: "server.rack",
                    identifier: "sidebar-utility-hosts"
                ) {
                    utilitySheet = .hosts
                }
                sidebarUtilityIconButton(
                    label: "Schedules",
                    systemImage: "clock",
                    identifier: "sidebar-utility-schedules"
                ) {
                    utilitySheet = .schedules
                }
                Spacer(minLength: 8)
                sidebarUtilityIconButton(
                    label: "Appearance",
                    systemImage: "paintpalette",
                    identifier: "sidebar-utility-appearance"
                ) {
                    utilitySheet = .appearance
                }
                sidebarUtilityIconButton(
                    label: "Settings",
                    systemImage: "gearshape",
                    identifier: "sidebar-utility-settings"
                ) {
                    utilitySheet = .settings
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Theme.sidebar)
        }
    }

    private func sidebarUtilityIconButton(
        label: String,
        systemImage: String,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 14, weight: .regular))
                .foregroundStyle(Theme.muted)
                .frame(width: 34, height: 34)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }

    private var openQuestionThreadKeys: Set<String> {
        var keys = Set<String>()
        for card in fleetCards {
            if let k = card.threadKey, !k.isEmpty { keys.insert(k) }
            for k in card.threadKeys where !k.isEmpty { keys.insert(k) }
        }
        return keys
    }

    private var readyReviewThreadKeys: Set<String> {
        var keys = Set<String>()
        for t in fleetThreads {
            if let pr = t.pr, (pr.state ?? "OPEN").uppercased() == "OPEN" {
                keys.insert(t.key)
            }
        }
        return keys
    }

    private var failedThreadKeys: Set<String> {
        var keys = Set<String>()
        for t in fleetThreads {
            let st = (t.state ?? "").lowercased()
            if ["error", "failed", "infra-blocked", "stalled", "aborted"].contains(st) {
                keys.insert(t.key)
            }
        }
        return keys
    }

    private var workspaceChannelsSection: some View {
        Section {
            Button {
                showingGlobalSearch = true
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: Theme.iconSize, weight: .regular))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 18)
                    Text("Search")
                        .font(.subheadline)
                        .foregroundStyle(Theme.ink)
                    Spacer()
                    Text("⌘K")
                        .font(.caption2.weight(.medium).monospaced())
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .keyboardShortcut("k", modifiers: .command)
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
            .accessibilityIdentifier("sidebar-command-k-search")

            channelButton(.general, title: "Supervisor", systemImage: "binoculars", badge: nil)
            channelButton(
                .needsYou,
                title: "Needs You",
                systemImage: "exclamationmark.circle",
                badge: fleetCards.isEmpty ? nil : "\(fleetCards.count)",
                badgeTint: Theme.caution
            )
            channelButton(
                .projects,
                title: "Projects",
                systemImage: "folder",
                badge: projectChannels.isEmpty ? nil : "\(projectChannels.count)"
            )
            channelButton(.tasks, title: "Tasks", systemImage: "checklist", badge: nil)
            channelButton(
                .sessions,
                title: "Sessions",
                systemImage: "terminal",
                badge: fleetThreads.isEmpty ? nil : "\(fleetThreads.count)"
            )
            channelButton(
                .activity,
                title: "Activity",
                systemImage: "waveform.path.ecg",
                badge: (model.latestFleetState?.activityEvents.isEmpty ?? true) ? nil : "\(model.latestFleetState?.activityEvents.count ?? 0)"
            )
        } header: {
            Text("Workspace")
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.muted)
        }
    }

    private func statusBucketColor(_ bucket: SupervisorWorkspaceStatusBucket) -> Color {
        switch bucket {
        case .needsInput: return Theme.caution
        case .failed: return Theme.alert
        case .readyToReview: return accentPalette.color
        case .working: return Color(red: 0.34, green: 0.65, blue: 1.0)
        case .done: return Theme.muted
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

    private var pinnedProjectsSection: some View {
        let pinned = pinnedProjectChannels
        return Section {
            ForEach(pinned) { ch in
                let projName: String = {
                    if case let .project(name) = ch.kind { return name }
                    return ch.displayName
                }()
                projectRowButton(
                    .project(projName),
                    name: projName,
                    isPinned: true,
                    waitingCount: ch.waitingCount,
                    totalCount: ch.totalCount
                )
                .id("pinned-\(ch.id)")
            }
        } header: {
            HStack(spacing: 4) {
                Text("Pinned")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.muted)
                Spacer()
                Text("\(pinned.count)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(Theme.muted)
            }
        }
    }

    private var projectsSection: some View {
        let displayMap = SupervisorChannelGrouping.canonicalProjectDisplayNames(
            preferred: preferredProjectDisplayNames,
            items: decisionItems,
            sessions: sessionBriefs
        )
        let statusBuckets = SupervisorChannelGrouping.statusBucketGroups(
            from: sessionBriefs,
            openQuestionThreadKeys: openQuestionThreadKeys,
            readyReviewThreadKeys: readyReviewThreadKeys,
            failedThreadKeys: failedThreadKeys,
            displayMap: displayMap,
            pinnedProjects: pinnedProjectKeys
        )
        return Section {
            if sidebarGroupModeRaw == "status" {
                ForEach(statusBuckets) { group in
                    statusBucketRows(group)
                }
            } else {
                if projectChannels.isEmpty {
                    Text("No active projects yet — tap + to create one.")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 4, leading: 14, bottom: 4, trailing: 14))
                } else {
                    ForEach(projectChannels) { ch in
                        projectChannelRows(ch)
                    }
                }
            }
        } header: {
            HStack(spacing: 4) {
                Text(sidebarGroupModeRaw == "status" ? "Workspaces" : "Projects")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.muted)
                Spacer()
                Menu {
                    Picker("Group by", selection: $sidebarGroupModeRaw) {
                        Label("By status (Paseo)", systemImage: "checklist").tag("status")
                        Label("By project", systemImage: "folder").tag("project")
                    }
                    Divider()
                    Toggle("Show empty projects", isOn: $showEmptyProjects)
                } label: {
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: Theme.iconSize, weight: .regular))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 28, height: 28)
                        .contentShape(.rect)
                }
                .accessibilityLabel("Workspace grouping")
                .accessibilityIdentifier("ios-workspaces-filter")

                Button {
                    showingNewProjectAlert = true
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: Theme.iconSize, weight: .regular))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 28, height: 28)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New project")
                .accessibilityIdentifier("new-openagi-project")
            }
        }
    }

    @ViewBuilder
    private func statusBucketRows(_ group: SupervisorStatusBucketGroup) -> some View {
        let isExpanded = expandedStatusBuckets.contains(group.bucket)
        let color = statusBucketColor(group.bucket)
        let symbol = statusBucketSymbol(group.bucket)

        Button {
            withAnimation(.easeOut(duration: 0.14)) {
                if isExpanded {
                    expandedStatusBuckets.remove(group.bucket)
                } else {
                    expandedStatusBuckets.insert(group.bucket)
                }
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: isExpanded ? "chevron.down" : symbol)
                    .font(.system(size: isExpanded ? 11 : 14, weight: isExpanded ? .semibold : .regular))
                    .foregroundStyle(isExpanded ? Theme.muted : color)
                    .frame(width: 18)
                Text(group.bucket.title)
                    .font(.subheadline.weight(isExpanded ? .medium : .regular))
                    .foregroundStyle(isExpanded || group.sessionCount > 0 ? Theme.ink : Theme.muted)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if group.sessionCount > 0 {
                    Text("\(group.sessionCount)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            (group.bucket == .needsInput || group.bucket == .failed ? color.opacity(0.16) : Theme.surface),
                            in: Capsule()
                        )
                        .foregroundStyle(group.bucket == .needsInput || group.bucket == .failed ? color : Theme.muted)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isExpanded ? Theme.surface : Color.clear,
                in: RoundedRectangle(cornerRadius: Theme.sidebarRowRadius, style: .continuous)
            )
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
        .accessibilityIdentifier("ios-workspace-bucket-\(group.bucket.id)")

        if isExpanded {
            if group.projects.isEmpty {
                Text("None right now")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .padding(.leading, 30)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 4, trailing: 8))
            } else {
                ForEach(group.projects) { projGroup in
                    let projCollapsed = collapsedStatusProjects.contains(projGroup.id)
                    let cap = group.bucket == .done ? 5 : 10
                    let showAll = expandedStatusProjectCaps.contains(projGroup.id)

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
                                .font(.caption2)
                                .foregroundStyle(Theme.muted)
                            Text(projGroup.project)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.ink.opacity(0.85))
                                .lineLimit(1)
                            Text("\(projGroup.sessionCount)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(Theme.muted)
                            Spacer(minLength: 4)
                            Image(systemName: projCollapsed ? "chevron.right" : "chevron.down")
                                .font(.system(size: 9, weight: .medium))
                                .foregroundStyle(Theme.muted)
                        }
                        .padding(.leading, 20)
                        .padding(.trailing, 10)
                        .padding(.vertical, 4)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 1, trailing: 8))

                    if !projCollapsed {
                        let visibleThemes: [SupervisorStatusThemeGroup] = {
                            if showAll { return projGroup.themes }
                            var remaining = cap
                            var out: [SupervisorStatusThemeGroup] = []
                            for tg in projGroup.themes {
                                guard remaining > 0 else { break }
                                let slice = Array(tg.sessions.prefix(remaining))
                                remaining -= slice.count
                                if !slice.isEmpty {
                                    out.append(SupervisorStatusThemeGroup(id: tg.id, name: tg.name, sessions: slice))
                                }
                            }
                            return out
                        }()
                        ForEach(visibleThemes) { themeGroup in
                            if let themeName = themeGroup.name {
                                HStack(spacing: 5) {
                                    Image(systemName: "tag")
                                        .font(.system(size: 9))
                                        .foregroundStyle(Theme.muted.opacity(0.8))
                                    Text(themeName)
                                        .font(.caption2)
                                        .foregroundStyle(Theme.muted)
                                        .lineLimit(1)
                                }
                                .padding(.leading, 30)
                                .padding(.trailing, 10)
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                                .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 1, trailing: 8))
                            }
                            ForEach(themeGroup.sessions) { session in
                                Button {
                                    model.requestedDirectConversationThreadKey = session.id
                                    thread = .supervisor
                                    onSelect(nil)
                                } label: {
                                    HStack(spacing: 8) {
                                        Circle()
                                            .fill(color)
                                            .frame(width: 7, height: 7)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(session.title)
                                                .font(.footnote.weight(.medium))
                                                .foregroundStyle(Theme.ink)
                                                .lineLimit(1)
                                            let subtitle = [
                                                session.host,
                                                themeGroup.name ?? (projGroup.project == "General" ? nil : projGroup.project)
                                            ].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                                            if !subtitle.isEmpty {
                                                Text(subtitle)
                                                    .font(.caption2)
                                                    .foregroundStyle(Theme.muted)
                                                    .lineLimit(1)
                                            }
                                        }
                                        Spacer(minLength: 4)
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 10))
                                            .foregroundStyle(Theme.muted)
                                    }
                                    .padding(.leading, themeGroup.name != nil ? 34 : 26)
                                    .padding(.trailing, 10)
                                    .padding(.vertical, 6)
                                    .contentShape(.rect)
                                }
                                .buttonStyle(.plain)
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                                .listRowInsets(EdgeInsets(top: 1, leading: 8, bottom: 1, trailing: 8))
                                .accessibilityIdentifier("ios-status-session-\(session.id)")
                            }
                        }
                        if !showAll && projGroup.sessionCount > cap {
                            Button {
                                expandedStatusProjectCaps.insert(projGroup.id)
                            } label: {
                                Text("Show all \(projGroup.sessionCount) in \(projGroup.project)")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(Theme.muted)
                                    .padding(.leading, 30)
                                    .padding(.vertical, 3)
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                            .listRowInsets(EdgeInsets(top: 1, leading: 8, bottom: 2, trailing: 8))
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func projectChannelRows(_ ch: SupervisorChannelSummary) -> some View {
        let projName: String = {
            if case let .project(name) = ch.kind { return name }
            return ch.displayName
        }()
        projectRowButton(
            .project(projName),
            name: projName,
            isPinned: ch.isPinned,
            waitingCount: ch.waitingCount,
            totalCount: ch.totalCount
        )
        let projectAgents = SupervisorChannelGrouping.projectAgentSessions(
            forProject: projName,
            from: sessionBriefs,
            limit: 3
        )
        ForEach(projectAgents) { session in
            let lowerState = session.state.lowercased()
            let isRunning = lowerState == "running" || lowerState == "initializing"
            let isSelected = model.requestedDirectConversationThreadKey == session.id
            Button {
                model.requestedDirectConversationThreadKey = session.id
                thread = .supervisor
                onSelect(nil)
            } label: {
                HStack(spacing: 8) {
                    Circle()
                        .fill(isRunning ? accentPalette.color : Theme.muted.opacity(0.45))
                        .frame(width: 6, height: 6)
                        .frame(width: 16)
                    Text(session.title)
                        .font(.footnote.weight(isSelected ? .medium : .regular))
                        .foregroundStyle(isSelected ? Theme.ink : Theme.ink.opacity(0.86))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .regular))
                        .foregroundStyle(Theme.muted)
                }
                .padding(.leading, 22)
                .padding(.trailing, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    isSelected ? Theme.surfaceActive : Color.clear,
                    in: RoundedRectangle(cornerRadius: Theme.sidebarRowRadius, style: .continuous)
                )
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
            .accessibilityIdentifier("workspace-agent-chat-\(session.id)")
        }
        let subs = mergedSubchannels(forProject: projName)
        ForEach(subs) { sub in
            channelButton(
                .subchannel(project: projName, subchannel: sub.displayName),
                title: sub.displayName,
                systemImage: "arrow.turn.down.right",
                badge: sub.waitingCount > 0 ? "\(sub.waitingCount)" : nil,
                badgeTint: Theme.caution,
                indented: true
            )
        }
    }

    private func projectRowButton(
        _ channel: iOSWorkspaceChannel,
        name: String,
        isPinned: Bool,
        waitingCount: Int,
        totalCount: Int
    ) -> some View {
        let isSelected = thread == .supervisor && model.workspaceChannel == channel
        return Button {
            model.workspaceChannel = channel
            thread = .supervisor
            onSelect(nil)
        } label: {
            HStack(spacing: 8) {
                Text("#")
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(isSelected ? Theme.ink : Theme.muted)
                    .frame(width: 16, alignment: .center)
                Text(name)
                    .font(.subheadline.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? Theme.ink : Theme.ink.opacity(0.86))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if isPinned {
                    Image(systemName: "pin")
                        .font(.system(size: 10.5, weight: .regular))
                        .foregroundStyle(Theme.muted.opacity(0.75))
                }
                if waitingCount > 0 {
                    Text("\(waitingCount)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Theme.caution.opacity(0.14), in: Capsule())
                        .foregroundStyle(Theme.caution)
                } else if totalCount > 0 {
                    Text("\(totalCount)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isSelected ? Theme.surfaceActive : Color.clear,
                in: RoundedRectangle(cornerRadius: Theme.sidebarRowRadius, style: .continuous)
            )
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
        .accessibilityIdentifier("workspace-channel-\(channel.title)")
    }

    private func channelButton(
        _ channel: iOSWorkspaceChannel,
        title: String,
        systemImage: String,
        badge: String? = nil,
        badgeTint: Color = Theme.muted,
        indented: Bool = false
    ) -> some View {
        let isSelected = thread == .supervisor && model.workspaceChannel == channel
        return Button {
            model.workspaceChannel = channel
            thread = .supervisor
            onSelect(nil)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: systemImage)
                    .font(.system(size: indented ? 12 : Theme.iconSize, weight: .regular))
                    .foregroundStyle(isSelected ? Theme.ink : Theme.muted)
                    .frame(width: 16, alignment: .center)
                Text(title)
                    .font(indented ? .footnote.weight(isSelected ? .semibold : .regular) : .subheadline.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? Theme.ink : Theme.ink.opacity(0.86))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let badge {
                    Text(badge)
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            badgeTint == Theme.muted ? Color.clear : badgeTint.opacity(0.14),
                            in: Capsule()
                        )
                        .foregroundStyle(badgeTint)
                }
            }
            .padding(.leading, indented ? 22 : 10)
            .padding(.trailing, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isSelected ? Theme.surfaceActive : Color.clear,
                in: RoundedRectangle(cornerRadius: Theme.sidebarRowRadius, style: .continuous)
            )
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
        .accessibilityIdentifier("workspace-channel-\(channel.title)")
    }

    private func threadSection(kind: ConversationThread, headerTitle: String) -> some View {
        Section {
            ForEach(records(kind).filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) || $0.preview.localizedCaseInsensitiveContains(search) }, id: \.key) { record in
                conversationRow(record: record, kind: kind)
            }
        } header: {
            HStack {
                Text(headerTitle)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.muted)
                Spacer()
                Button {
                    Task {
                        if await model.conversations.create(thread: kind) {
                            if kind == .supervisor {
                                model.workspaceChannel = .general
                            }
                            thread = kind
                            onSelect(nil)
                        }
                    }
                } label: {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: Theme.iconSize, weight: .regular))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 28, height: 28)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(model.conversations.isCreating)
                .accessibilityLabel("New chat")
                .accessibilityIdentifier("new-\(kind.rawValue)-chat")
            }
        }
    }

    private func conversationRow(record: ConversationSummary, kind: ConversationThread) -> some View {
        let isSelected = thread == kind
            && model.conversations.selected(kind).conversationID == record.id
            && (!showsWorkspaceChannels || model.workspaceChannel == .general || kind == .agent)
        return Button {
            model.conversations.select(record)
            if kind == .supervisor {
                model.workspaceChannel = .general
            }
            thread = kind
            onSelect(nil)
        } label: {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: record.readOnly ? "globe" : (kind == .agent ? "bubble.left.and.bubble.right" : "binoculars"))
                    .font(.system(size: Theme.iconSize, weight: .regular))
                    .foregroundStyle(isSelected ? Theme.ink : Theme.muted)
                    .frame(width: 16, alignment: .center)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(record.title)
                        .font(.subheadline.weight(isSelected ? .semibold : .regular))
                        .lineLimit(1)
                        .foregroundStyle(isSelected ? Theme.ink : Theme.ink.opacity(0.9))
                    Text(record.preview)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(2)
                    if record.readOnly {
                        Text("Web chat")
                            .font(.caption2)
                            .foregroundStyle(Theme.muted)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isSelected ? Theme.surfaceActive : Color.clear,
                in: RoundedRectangle(cornerRadius: Theme.sidebarRowRadius, style: .continuous)
            )
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier(record.id == "main" ? "conversation-\(kind.rawValue)" : "conversation-\(kind.rawValue)-\(record.id)")
    }

    private func records(_ kind: ConversationThread) -> [ConversationSummary] {
        let records = model.conversations.records(for: kind)
        if records.contains(where: { $0.id == "main" }) { return records }
        let chat = kind == .agent ? model.agentChat : model.supervisorChat
        return records + [ConversationSummary(id: "main", thread: kind, title: kind == .agent ? "Shared agent chat" : "OpenAGI Supervisor",
                                    preview: chat.messages.last?.text ?? "Start a conversation", updatedAt: .distantPast,
                                    messageCount: chat.messages.count, readOnly: false)]
    }
}

private struct OptionalSidebarSearchable: ViewModifier {
    let enabled: Bool
    @Binding var text: String

    @ViewBuilder
    func body(content: Content) -> some View {
        if enabled {
            content.searchable(text: $text, prompt: "Search conversations")
        } else {
            content
        }
    }
}
