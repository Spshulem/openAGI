import SupervisorChannelsKit
import SwiftUI

struct TodayView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.appCanvas) private var canvas
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette
    var onRevoked: () -> Void = {}
    @State private var settingsShown = false
    @State private var searchShown = false

    private var isUITesting: Bool {
        ProcessInfo.processInfo.arguments.contains("--ui-testing")
    }

    private struct ProjectPreview: Identifiable {
        let id: String
        let name: String
        let runningCount: Int
        let waitingCount: Int
        let totalCount: Int
        let headline: String?
    }

    private var projectPreviews: [ProjectPreview] {
        if let hierarchy = model.latestFleetHierarchy, !hierarchy.projects.isEmpty {
            return hierarchy.projects.prefix(4).map { project in
                ProjectPreview(
                    id: project.id,
                    name: SupervisorChannelGrouping.normalizeProject(explicit: project.name, repo: project.repo),
                    runningCount: project.counts.running,
                    waitingCount: project.needsYouCount,
                    totalCount: project.counts.total,
                    headline: project.monitoringHeadline ?? project.themes.first?.name
                )
            }
        }
        let threads = model.latestFleetState?.snapshot?.threads ?? []
        guard !threads.isEmpty else { return [] }
        let grouped = Dictionary(grouping: threads) { thread in
            SupervisorChannelGrouping.normalizeProject(explicit: thread.project, repo: thread.repo, workspace: thread.workspace)
        }
        return grouped
            .filter { $0.key.lowercased() != "general" }
            .map { name, items in
                let running = items.filter { $0.live || $0.state == "running" || $0.state == "local-verify" }.count
                let waiting = items.filter { FleetHealth.of($0) == .red }.count
                return ProjectPreview(
                    id: "proj:\(name.lowercased())",
                    name: name,
                    runningCount: running,
                    waitingCount: waiting,
                    totalCount: items.count,
                    headline: items.first.map(SupervisorFormat.name)
                )
            }
            .sorted { lhs, rhs in
                if lhs.waitingCount != rhs.waitingCount { return lhs.waitingCount > rhs.waitingCount }
                if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
                return lhs.totalCount > rhs.totalCount
            }
            .prefix(4)
            .map { $0 }
    }

    private var runningAgentCount: Int {
        if let running = model.latestFleetState?.activeSummary?.running {
            return running
        }
        return (model.latestFleetState?.snapshot?.threads ?? [])
            .filter { $0.live || $0.state == "running" || $0.state == "local-verify" }
            .count
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        NavigationStack {
            List {
                // The connection shows only when it needs attention;
                // Settings always shows it.
                if !model.isSynced {
                    Section {
                        AgentConnectionRow()
                    }
                }
                if !model.isOnPhone && !isUITesting {
                    Section {
                        pulseHeaderCard
                            .listRowInsets(EdgeInsets(top: 6, leading: Theme.gutter, bottom: 4, trailing: Theme.gutter))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                }
                if let issue = model.mainConnectionIssue {
                    Section {
                        Label("Main connection needs attention", systemImage: "exclamationmark.icloud")
                        Text(issue.message).foregroundStyle(.secondary)
                        Button("Connection Settings") { settingsShown = true }
                        Button("Retry", systemImage: "arrow.clockwise") { Task { await model.refreshData() } }
                            .foregroundStyle(Theme.live)
                    }
                } else if OfflineBanner.isShown(for: model) {
                    Section { OfflineBanner() }
                }
                if let headline = model.snapshot?.summary.brief.headline, !headline.isEmpty {
                    Section {
                        Text(headline)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Theme.ink)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                            )
                            .listRowInsets(EdgeInsets(top: 4, leading: Theme.gutter, bottom: 4, trailing: Theme.gutter))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                }
                if let review = model.snapshot?.summary.taskReview {
                    Section {
                        if review.status == "reviewed" || review.status == "no_tasks", let date = review.lastReviewedAt {
                            LabeledContent("Task relevance reviewed") { Text(date, style: .relative) }
                        } else {
                            Label(review.status == "unavailable" ? "Task review needs a model" : "Task review couldn't finish",
                                  systemImage: "exclamationmark.clock")
                            Text("Saved tasks remain visible. Refresh syncs the list; it doesn't reassess tasks.")
                                .font(.footnote).foregroundStyle(.secondary)
                            if let date = review.lastReviewedAt {
                                LabeledContent("Last successful review") { Text(date, style: .relative) }
                            }
                        }
                    }
                }

                let visible = model.snapshot?.visibleToday ?? []
                if visible.isEmpty {
                    Section { emptyState }
                } else {
                    Section {
                        ForEach(visible) { task in
                            TaskRow(
                                taskID: task.id,
                                title: task.title,
                                secondaryText: task.overdue ? "Overdue" : nil,
                                secondaryIsAlert: task.overdue,
                                isBusy: model.completingTaskIDs.contains(task.id)
                            ) {
                                Task { await model.completeToday(taskID: task.id) }
                            }
                            .id(task.id)
                            .accessibilityIdentifier("today-task-\(task.id)")
                        }
                    } header: {
                        HStack {
                            Text("Today (\(visible.count))")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                            Spacer()
                            Button("All Tasks") {
                                model.selectedTab = .tasks
                            }
                            .font(.caption.weight(.medium))
                            .foregroundStyle(accentPalette.color)
                            .buttonStyle(.plain)
                        }
                    }
                }

                if !model.isOnPhone && !isUITesting {
                    Section {
                        liveProjectsPreviewCard
                            .listRowInsets(EdgeInsets(top: 4, leading: Theme.gutter, bottom: 8, trailing: Theme.gutter))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                }

                if model.inboxBadgeCount > 0 && (model.isOnPhone || isUITesting) {
                    Section {
                        Button {
                            model.selectedTab = .inbox
                        } label: {
                            HStack {
                                Label("\(model.inboxBadgeCount) waiting on you", systemImage: "tray")
                                Spacer(minLength: 8)
                                Image(systemName: "chevron.right")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                            }
                            .contentShape(.rect)
                        }
                        .accessibilityHint("Opens the Inbox")
                        .accessibilityIdentifier("today-open-inbox")
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(canvas)
            .listRowSpacing(4)
            .navigationTitle("Today")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable { await model.refreshData() }
            .task {
                async let todaySync: Void = model.refreshToday()
                async let fleetSync: Void = model.refreshFleet()
                _ = await (todaySync, fleetSync)
            }
            .toolbar {
                WorkspaceChatToolbar()
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        searchShown = true
                    } label: {
                        Label("Search", systemImage: "magnifyingglass")
                    }
                    .keyboardShortcut("k", modifiers: .command)
                    .accessibilityIdentifier("open-mobile-search")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink {
                        LifelogView()
                    } label: {
                        Label("Lifelog", systemImage: "waveform")
                    }
                }
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        settingsShown = true
                    } label: {
                        Label("Settings", systemImage: "gearshape")
                    }
                    .accessibilityIdentifier("open-settings")
                }
            }
            .sheet(isPresented: $settingsShown) {
                SettingsView(onRevoked: {
                    settingsShown = false
                    onRevoked()
                })
                .environment(model)
            }
            .sheet(isPresented: $searchShown) {
                MobileSearchSheet()
                    .environment(model)
            }
        }
    }

    private var pulseHeaderCard: some View {
        let needsYouCount = model.inboxBadgeCount
        let running = runningAgentCount
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                HStack(spacing: 7) {
                    Circle()
                        .fill(running > 0 ? accentPalette.color : Theme.muted.opacity(0.45))
                        .frame(width: 8, height: 8)
                    Text("OpenAGI Pulse")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                }
                Spacer()
                Button {
                    searchShown = true
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: Theme.compactIconSize, weight: .medium))
                        Text("Search")
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(Theme.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Theme.surfaceFill, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("today-pulse-search")
            }

            HStack(spacing: 8) {
                Button {
                    model.workspaceChannel = .general
                    model.requestedChatThread = .supervisor
                    model.selectedTab = .chat
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(running)")
                            .font(.title3.weight(.semibold).monospacedDigit())
                            .foregroundStyle(Theme.ink)
                        Text(running == 1 ? "Running agent" : "Running agents")
                            .font(.caption2)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )
                }
                .buttonStyle(.plain)

                Button {
                    model.selectedTab = .inbox
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text("\(needsYouCount)")
                                .font(.title3.weight(.semibold).monospacedDigit())
                                .foregroundStyle(needsYouCount > 0 ? Theme.caution : Theme.ink)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                        }
                        Text("Needs You")
                            .font(.caption2)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        needsYouCount > 0 ? Theme.caution.opacity(0.10) : Theme.surfaceFill,
                        in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                            .strokeBorder(
                                needsYouCount > 0 ? Theme.caution.opacity(0.35) : Theme.edge,
                                lineWidth: Theme.hairlineWidth
                            )
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("today-open-inbox")
            }
        }
        .padding(14)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
    }

    private var liveProjectsPreviewCard: some View {
        let previews = projectPreviews
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Live Projects", systemImage: "folder")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                Spacer()
                Button("Open all") {
                    model.workspaceChannel = .projects
                    model.requestedChatThread = .supervisor
                    model.selectedTab = .chat
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(accentPalette.color)
                .buttonStyle(.plain)
            }

            if previews.isEmpty {
                if model.latestFleetState == nil && model.latestFleetHierarchy == nil {
                    VStack(spacing: 8) {
                        ForEach(0..<3, id: \.self) { _ in
                            HStack(spacing: 10) {
                                RoundedRectangle(cornerRadius: 4)
                                    .fill(Theme.surfaceFill)
                                    .frame(width: 110, height: 12)
                                Spacer()
                                RoundedRectangle(cornerRadius: 4)
                                    .fill(Theme.surfaceFill)
                                    .frame(width: 48, height: 10)
                            }
                            .padding(.vertical, 4)
                        }
                    }
                    .redacted(reason: .placeholder)
                } else {
                    HStack {
                        Text("No active coding projects yet.")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                        Spacer()
                        Button("Supervisor") {
                            model.workspaceChannel = .projects
                            model.requestedChatThread = .supervisor
                            model.selectedTab = .chat
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(accentPalette.color)
                        .buttonStyle(.plain)
                    }
                }
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(previews.enumerated()), id: \.element.id) { index, project in
                        Button {
                            model.workspaceChannel = .project(project.name)
                            model.requestedChatThread = .supervisor
                            model.selectedTab = .chat
                        } label: {
                            HStack(spacing: 8) {
                                Text("#")
                                    .font(.caption.monospaced())
                                    .foregroundStyle(Theme.muted)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(project.name)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(Theme.ink)
                                        .lineLimit(1)
                                    if let headline = project.headline, !headline.isEmpty {
                                        Text(headline)
                                            .font(.caption2)
                                            .foregroundStyle(Theme.muted)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer(minLength: 6)
                                if project.waitingCount > 0 {
                                    Text("\(project.waitingCount) waiting")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(Theme.caution)
                                } else if project.runningCount > 0 {
                                    Text("\(project.runningCount) active")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(accentPalette.color)
                                } else {
                                    Text("\(project.totalCount) chats")
                                        .font(.caption2)
                                        .foregroundStyle(Theme.muted)
                                }
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(Theme.muted.opacity(0.6))
                            }
                            .padding(.vertical, 8)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        if index < previews.count - 1 {
                            Rectangle()
                                .fill(Theme.edge)
                                .frame(height: Theme.hairlineWidth)
                        }
                    }
                }
            }
        }
        .padding(14)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
    }

    @ViewBuilder
    private var emptyState: some View {
        if model.snapshot == nil && (model.isRefreshingToday || model.lastOutcome == nil) {
            ProgressView("Loading today…").frame(maxWidth: .infinity)
        } else if model.lastOutcome == .unauthorized {
            ContentUnavailableView {
                Label("Pairing needs attention", systemImage: "person.crop.circle.badge.exclamationmark")
            } description: {
                Text("Connect to your agent again to load your work.")
            } actions: {
                Button("Connection Settings") { settingsShown = true }
            }
        } else if model.mainConnectionIssue != nil {
            // The connection section above explains the failure, including
            // when an earlier snapshot has real tasks to keep displaying.
            EmptyView()
        } else if model.snapshot == nil && model.refreshFailed {
            VStack(alignment: .leading, spacing: 8) {
                Label("Agent unavailable", systemImage: "wifi.exclamationmark")
                Text("Reconnect to load Today. Saved tasks stay available.")
                    .font(.footnote).foregroundStyle(.secondary)
                Button("Retry") { Task { await model.refreshData() } }
                    .frame(minHeight: 44)
            }
            .padding(.vertical, 8)
            .listRowBackground(Color.clear)
        } else {
            ContentUnavailableView {
                Label("No tasks scheduled today", systemImage: "sun.max")
            } description: {
                Text(model.isOnPhone
                     ? "Tasks you add to Today appear here."
                     : "This view shows work stored on \(model.hostLabel). If your tasks are on another agent, connect to that agent in Settings.")
            } actions: {
                Button("All Tasks") { model.selectedTab = .tasks }
                if !model.isOnPhone {
                    Button("Connection Settings") { settingsShown = true }
                }
            }
            .accessibilityIdentifier("today-empty")
        }
    }
}
