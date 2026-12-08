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
        guard let state = model.latestFleetState else { return [] }
        return SupervisorFormat.resolvedCards(state)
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
        Set(
            hierarchyProjects
                .filter(\.pinned)
                .map { SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo).lowercased() }
                .filter { !$0.isEmpty && $0 != "general" }
        )
    }

    private var preferredProjectDisplayNames: [String] {
        hierarchyProjects.map { SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo) }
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
            guard key != "general", seen.insert(key).inserted else { continue }
            let canonical = displayMap[key] ?? norm
            base.append(SupervisorChannelSummary(
                id: "project:\(key)",
                kind: .project(canonical),
                displayName: "# \(canonical)",
                waitingCount: proj.needsYouCount,
                runningCount: proj.counts.running,
                totalCount: proj.counts.total,
                isPinned: proj.pinned || pinnedKeys.contains(key)
            ))
        }
        return base.sorted { lhs, rhs in
            if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
            if lhs.waitingCount != rhs.waitingCount { return lhs.waitingCount > rhs.waitingCount }
            if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }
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
        .searchable(text: $search, prompt: showsWorkspaceChannels ? "Search channels & threads" : "Search conversations")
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

    private var workspaceChannelsSection: some View {
        Section {
            channelButton(.general, title: "#general", systemImage: "bubble.left", badge: nil)
            channelButton(
                .needsYou,
                title: "#needs-you",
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
            channelButton(.tasks, title: "#tasks", systemImage: "checklist", badge: nil)
            channelButton(
                .sessions,
                title: "#sessions",
                systemImage: "terminal",
                badge: fleetThreads.isEmpty ? nil : "\(fleetThreads.count)"
            )
            channelButton(
                .activity,
                title: "#activity",
                systemImage: "waveform.path.ecg",
                badge: (model.latestFleetState?.activityEvents.isEmpty ?? true) ? nil : "\(model.latestFleetState?.activityEvents.count ?? 0)"
            )
        } header: {
            Text("Channels")
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.muted)
        }
    }

    private var projectsSection: some View {
        Section {
            if projectChannels.isEmpty {
                Text("No projects yet — tap + to create one.")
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
        } header: {
            HStack {
                Text("Projects")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.muted)
                Spacer()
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
