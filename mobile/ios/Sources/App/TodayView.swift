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
    @State private var showingProjectsBoard = false
    @State private var showingRequestsSheet = false
    @State private var showingAllPersonalTasks = false
    @State private var staleCleanupPreview: StaleAgentTasksCleanupPreview?
    @State private var showingStaleCleanupSheet = false
    @AppStorage("today.dismissedAgentCleanupBanner") private var dismissedAgentCleanupBanner = false
    @AppStorage(OwnerRequestBadgeCount.windowStorageKey) private var requestsWindowRaw: Int = OwnerRequestWindow.week.rawValue

    private var userTasks: [TaskRecord] {
        (model.workspace.tasks[TaskQueue.user.rawValue] ?? [])
            .filter { $0.status != "completed" && $0.status != "cancelled" }
    }

    private var toDecideTasks: [TaskRecord] {
        userTasks.filter { $0.triageCategory == "today_decide" }
    }

    private var isUITesting: Bool {
        ProcessInfo.processInfo.arguments.contains("--ui-testing")
    }

    private var projectsBoardSnapshot: ProjectStatusBoardSnapshot {
        ProjectStatusBoardSnapshot.build(
            portfolio: model.latestFleetPortfolio,
            hierarchy: model.latestFleetHierarchy,
            fleetState: model.latestFleetState
        )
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
                            Button("All Personal Tasks") {
                                showingAllPersonalTasks = true
                            }
                            .font(.caption.weight(.medium))
                            .foregroundStyle(accentPalette.color)
                            .buttonStyle(.plain)
                        }
                    }
                }

                if !toDecideTasks.isEmpty {
                    Section("To decide (\(toDecideTasks.count))") {
                        ForEach(toDecideTasks) { task in
                            TaskRow(
                                taskID: task.id,
                                title: task.title,
                                secondaryText: task.triageReason ?? "Review when ready",
                                secondaryIsAlert: false,
                                isBusy: model.completingTaskIDs.contains(task.id)
                            ) {
                                Task { await model.completeToday(taskID: task.id) }
                            }
                            .accessibilityIdentifier("today-decide-\(task.id)")
                        }
                    }
                }

                if let cleanup = staleCleanupPreview, cleanup.count > 0, !dismissedAgentCleanupBanner {
                    Section {
                        HStack(spacing: 10) {
                            Image(systemName: "archivebox")
                                .foregroundStyle(Theme.muted)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Clear \(cleanup.count) old agent tasks")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(Theme.ink)
                                Text("Older than \(cleanup.maxAgeDays) days. Nothing is removed without your yes.")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                            Spacer()
                            Button("Review") { showingStaleCleanupSheet = true }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(accentPalette.color)
                            Button("Hide") { dismissedAgentCleanupBanner = true }
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                        .padding(.vertical, 4)
                    }
                    .accessibilityIdentifier("today-agent-cleanup-banner")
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
                async let userTasksSync: Void = model.refreshTasks(queue: .user)
                async let fleetSync: Void = model.refreshFleet()
                async let portfolioSync: Void = model.refreshPortfolio()
                async let requestsSync: Void = model.refreshRequests()
                _ = await (todaySync, userTasksSync, fleetSync, portfolioSync, requestsSync)
                if !dismissedAgentCleanupBanner {
                    staleCleanupPreview = try? await model.client.staleAgentTasksCleanup(maxAgeDays: 7)
                }
            }
            .navigationDestination(isPresented: $showingProjectsBoard) {
                ProjectsStatusBoardView()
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
            .sheet(isPresented: $showingRequestsSheet) {
                OwnerRequestsSheet(
                    onSendToSupervisor: { prompt in
                        let supervisorConv = model.conversations.selected(.supervisor)
                        Task { @MainActor in
                            await supervisorConv.send(prompt)
                        }
                    }
                )
                .environment(model)
            }
            .sheet(isPresented: $showingAllPersonalTasks) {
                NavigationStack {
                    List {
                        if !toDecideTasks.isEmpty {
                            Section("To decide (\(toDecideTasks.count))") {
                                ForEach(toDecideTasks) { task in
                                    TaskRow(
                                        taskID: task.id,
                                        title: task.title,
                                        secondaryText: task.triageReason ?? "Undated decision",
                                        secondaryIsAlert: false,
                                        isBusy: model.completingTaskIDs.contains(task.id)
                                    ) {
                                        Task { await model.completeToday(taskID: task.id) }
                                    }
                                }
                            }
                        }
                        let errands = userTasks.filter { $0.triageCategory != "today_decide" }
                        Section("Personal tasks (\(errands.count))") {
                            if errands.isEmpty {
                                Text("No open personal tasks.")
                                    .foregroundStyle(Theme.muted)
                            } else {
                                ForEach(errands) { task in
                                    TaskRow(
                                        taskID: task.id,
                                        title: task.title,
                                        secondaryText: task.bucket.replacingOccurrences(of: "_", with: " ").capitalized,
                                        secondaryIsAlert: false,
                                        isBusy: model.completingTaskIDs.contains(task.id)
                                    ) {
                                        Task { await model.completeToday(taskID: task.id) }
                                    }
                                }
                            }
                        }
                    }
                    .navigationTitle("Personal Tasks")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button("Done") { showingAllPersonalTasks = false }
                        }
                    }
                }
                .environment(model)
            }
            .sheet(isPresented: $showingStaleCleanupSheet) {
                if let preview = staleCleanupPreview {
                    AgentTaskCleanupReviewSheet(preview: preview) { clearedCount in
                        showingStaleCleanupSheet = false
                        if clearedCount > 0 {
                            dismissedAgentCleanupBanner = true
                            staleCleanupPreview = nil
                        }
                    }
                    .environment(model)
                }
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
        let board = projectsBoardSnapshot
        let allProjects = board.projects
        let inlineProjects = Array(allProjects.prefix(6))
        let openRequestsCount = OwnerRequestBadgeCount.open(model.latestFleetRequests?.requests ?? [], windowRaw: requestsWindowRaw)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Label("Live Projects", systemImage: "folder")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                Spacer()
                Button {
                    showingRequestsSheet = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "checklist")
                            .font(.system(size: 10, weight: .semibold))
                        Text(openRequestsCount > 0 ? "Requests (\(openRequestsCount))" : "Requests")
                            .font(.caption.weight(.medium).monospacedDigit())
                    }
                    .foregroundStyle(openRequestsCount > 0 ? Theme.caution : Theme.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(
                        openRequestsCount > 0 ? Theme.caution.opacity(0.12) : Theme.surfaceFill,
                        in: Capsule()
                    )
                    .overlay(
                        Capsule().strokeBorder(
                            openRequestsCount > 0 ? Theme.caution.opacity(0.32) : Theme.edge,
                            lineWidth: Theme.hairlineWidth
                        )
                    )
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("today-requests-button")

                Button {
                    showingProjectsBoard = true
                } label: {
                    HStack(spacing: 3) {
                        Text(allProjects.isEmpty ? "All Projects" : "All Projects (\(allProjects.count))")
                            .font(.caption.weight(.medium))
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                    }
                    .foregroundStyle(accentPalette.color)
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("today-all-projects-button")
            }

            if !allProjects.isEmpty {
                HStack(spacing: 5) {
                    Text("\(board.pinnedCount) pinned")
                        .foregroundStyle(board.pinnedCount > 0 ? Theme.ink : Theme.muted)
                    Text("·").foregroundStyle(Theme.muted.opacity(0.55))
                    Text("\(board.movingForwardCount) moving")
                        .foregroundStyle(board.movingForwardCount > 0 ? accentPalette.color : Theme.muted)
                    Text("·").foregroundStyle(Theme.muted.opacity(0.55))
                    Text("\(board.waitingOnYouCount) waiting on you")
                        .foregroundStyle(board.waitingOnYouCount > 0 ? Theme.caution : Theme.muted)
                    Text("·").foregroundStyle(Theme.muted.opacity(0.55))
                    Text("\(board.blockedCount) blocked")
                        .foregroundStyle(board.blockedCount > 0 ? Theme.alert : Theme.muted)
                }
                .font(.caption2.weight(.medium).monospacedDigit())
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            }

            if inlineProjects.isEmpty {
                if model.latestFleetPortfolio == nil && model.latestFleetState == nil && model.latestFleetHierarchy == nil {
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
                        Button("Projects Board") {
                            showingProjectsBoard = true
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(accentPalette.color)
                        .buttonStyle(.plain)
                    }
                }
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(inlineProjects.enumerated()), id: \.element.id) { index, project in
                        Button {
                            model.workspaceChannel = .project(project.name)
                            model.requestedChatThread = .supervisor
                            model.selectedTab = .chat
                        } label: {
                            HStack(spacing: 8) {
                                if project.isPinned {
                                    Image(systemName: "pin.fill")
                                        .font(.system(size: 9.5, weight: .semibold))
                                        .foregroundStyle(accentPalette.color)
                                        .frame(width: 12)
                                } else {
                                    Text("#")
                                        .font(.caption.monospaced())
                                        .foregroundStyle(Theme.muted)
                                        .frame(width: 12)
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 5) {
                                        Text(project.name)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(Theme.ink)
                                            .lineLimit(1)
                                        if let priority = project.displayPriority {
                                            Text(priority)
                                                .font(.system(size: 9, weight: .bold))
                                                .padding(.horizontal, 4)
                                                .padding(.vertical, 1)
                                                .foregroundStyle(priority == "ASAP" ? Theme.alert : Theme.caution)
                                                .background((priority == "ASAP" ? Theme.alert : Theme.caution).opacity(0.14), in: RoundedRectangle(cornerRadius: 3, style: .continuous))
                                        }
                                    }
                                    Text(project.stageReason)
                                        .font(.caption2)
                                        .foregroundStyle(Theme.muted)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 6)
                                previewStatusLabel(for: project)
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(Theme.muted.opacity(0.6))
                            }
                            .padding(.vertical, 8)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        if index < inlineProjects.count - 1 {
                            Rectangle()
                                .fill(Theme.edge)
                                .frame(height: Theme.hairlineWidth)
                        }
                    }
                }

                if allProjects.count > inlineProjects.count {
                    Rectangle()
                        .fill(Theme.edge)
                        .frame(height: Theme.hairlineWidth)
                    Button {
                        showingProjectsBoard = true
                    } label: {
                        HStack {
                            Text("All Projects (\(allProjects.count))")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(accentPalette.color)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(accentPalette.color)
                        }
                        .padding(.top, 4)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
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
    private func previewStatusLabel(for project: ProjectBoardItem) -> some View {
        switch project.stage {
        case .waitingOnYou:
            Text(project.totalNeedsYou > 0 ? "\(project.totalNeedsYou) waiting" : (project.blockedCount > 0 ? "\(project.blockedCount) blocked" : "Waiting"))
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(project.blockedCount > 0 && project.totalNeedsYou == 0 ? Theme.alert : Theme.caution)
        case .movingForward:
            Text(project.runningCount > 0 ? "\(project.runningCount) moving" : (project.waitingCiCount > 0 ? "\(project.waitingCiCount) CI" : "Moving"))
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(accentPalette.color)
        case .idle:
            Text("Quiet")
                .font(.caption2.weight(.medium))
                .foregroundStyle(Theme.muted)
        case .done:
            Text("100% Done")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Color.green)
        }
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
                Button("Personal Tasks") { showingAllPersonalTasks = true }
                if !model.isOnPhone {
                    Button("Connection Settings") { settingsShown = true }
                }
            }
            .accessibilityIdentifier("today-empty")
        }
    }
}

private struct AgentTaskCleanupReviewSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let preview: StaleAgentTasksCleanupPreview
    let onFinished: (Int) -> Void

    @State private var selectedIDs: Set<String>
    @State private var clearing = false
    @State private var errorMessage: String?

    init(preview: StaleAgentTasksCleanupPreview, onFinished: @escaping (Int) -> Void) {
        self.preview = preview
        self.onFinished = onFinished
        _selectedIDs = State(initialValue: Set(preview.tasks.map(\.id)))
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("These \(preview.count) background agent tasks have been idle for over \(preview.maxAgeDays) days. Uncheck anything you want to keep. Actively running tasks are never shown here.")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                }
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(Theme.alert)
                    }
                }
                Section("Stale agent tasks (\(selectedIDs.count) selected)") {
                    ForEach(preview.tasks) { task in
                        Button {
                            if selectedIDs.contains(task.id) {
                                selectedIDs.remove(task.id)
                            } else {
                                selectedIDs.insert(task.id)
                            }
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: selectedIDs.contains(task.id) ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(selectedIDs.contains(task.id) ? Theme.live : Theme.muted)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(task.title)
                                        .font(.subheadline)
                                        .foregroundStyle(Theme.ink)
                                    Text("Updated \(task.updatedAt.formatted(.relative(presentation: .named)))")
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle("Clear old agent tasks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(clearing ? "Clearing…" : "Clear \(selectedIDs.count)") {
                        Task { await confirmClear() }
                    }
                    .disabled(clearing || selectedIDs.isEmpty)
                    .fontWeight(.semibold)
                }
            }
        }
    }

    private func confirmClear() async {
        clearing = true
        errorMessage = nil
        defer { clearing = false }
        do {
            let result = try await model.client.clearAgentTasks(ids: Array(selectedIDs))
            onFinished(result.clearedCount)
        } catch {
            errorMessage = "Couldn't clear selected agent tasks. Nothing was removed."
        }
    }
}
