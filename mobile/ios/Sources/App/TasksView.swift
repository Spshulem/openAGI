import SupervisorChannelsKit
import SwiftUI

private enum TasksSegment: String, CaseIterable, Identifiable {
    case user
    case agent
    case scheduled

    var id: String { rawValue }

    var label: String {
        switch self {
        case .user: return TaskQueue.user.label
        case .agent: return TaskQueue.agent.label
        case .scheduled: return "Scheduled"
        }
    }

    var taskQueue: TaskQueue? {
        switch self {
        case .user: return .user
        case .agent: return .agent
        case .scheduled: return nil
        }
    }
}

struct TasksView: View {
    @Environment(AppModel.self) private var model
    @State private var segment: TasksSegment = .user
    @State private var scheduledJobs: [ScheduledJob] = []
    @State private var loadingScheduled = false
    @State private var scheduledError: String?
    private var queue: TaskQueue { segment.taskQueue ?? .user }
    @State private var stateFilter: SupervisorBoardTaskState = .all
    @State private var activeLabelFilters: Set<String> = []
    private var rawQueueTasks: [TaskRecord] {
        model.workspace.tasks[queue.rawValue] ?? []
    }
    private var availableLabels: [SupervisorBoardLabel] {
        Array(SupervisorBoardLabel.extract(from: rawQueueTasks.flatMap(\.tags)).prefix(12))
    }
    private func boardState(for task: TaskRecord) -> SupervisorBoardTaskState {
        SupervisorBoardTaskClassifier.classify(
            status: task.status,
            queue: task.queue,
            hasUnmetDeps: !task.dependsOn.isEmpty && task.status.lowercased() == "blocked",
            leaseExpiresAtISO: task.sourceMeta?.agentLease?.expiresAt
        )
    }
    private var filteredTasks: [TaskRecord] {
        rawQueueTasks.filter { task in
            if stateFilter != .all && boardState(for: task) != stateFilter {
                return false
            }
            return SupervisorBoardLabel.matches(tags: task.tags, activeFilters: activeLabelFilters)
        }
    }
    private var tasksByBucket: [TaskBucket: [TaskRecord]] {
        Dictionary(grouping: filteredTasks) { TaskBucket(rawValue: $0.bucket) ?? .someday }
            .mapValues { $0.sorted { $0.priority > $1.priority } }
    }
    private var isLoading: Bool { model.loadingQueues.contains(queue.rawValue) }
    private var hasLoaded: Bool { model.workspace.tasks[queue.rawValue] != nil }
    private var errorHeadline: String? { actionError ?? model.tasksErrors[queue.rawValue] }
    @State private var actionError: String?
    @State private var showingNewTask = false
    @State private var showingSearch = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if !model.isSynced { AgentConnectionRow() }
                    Picker("Queue", selection: $segment) {
                        ForEach(TasksSegment.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("tasks-queue")

                    if segment != .scheduled {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(SupervisorBoardTaskState.allCases) { state in
                                    let active = stateFilter == state
                                    Button {
                                        stateFilter = state
                                    } label: {
                                        Label(state.label, systemImage: state.systemImage)
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 5)
                                            .background(active ? Theme.live : Theme.canvas, in: Capsule())
                                            .foregroundStyle(active ? Color.white : Theme.ink)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                        .accessibilityIdentifier("tasks-board-filters")

                        if !availableLabels.isEmpty {
                            BoardLabelChipsRow(labels: availableLabels, activeFilters: $activeLabelFilters)
                        }
                    }
                }
                if segment == .scheduled {
                    if let scheduledError {
                        Section {
                            Label(scheduledError, systemImage: "exclamationmark.triangle")
                                .foregroundStyle(.red)
                            Button("Retry") { Task { await loadScheduled() } }
                        }
                    } else if loadingScheduled && scheduledJobs.isEmpty {
                        Section {
                            ProgressView("Loading scheduled tasks…").frame(maxWidth: .infinity)
                        }
                    } else if scheduledJobs.isEmpty {
                        Section {
                            ContentUnavailableView(
                                "No scheduled tasks yet",
                                systemImage: "calendar.badge.clock",
                                description: Text("Recurring checks and daily reminders you assign to OpenAGI appear here alongside your tasks.")
                            )
                        }
                    } else {
                        Section("Recurring & Scheduled (\(scheduledJobs.count))") {
                            ForEach(scheduledJobs) { job in
                                Toggle(isOn: Binding(
                                    get: { job.enabled },
                                    set: { enabled in Task { await setScheduledJob(job, enabled: enabled) } }
                                )) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(job.name)
                                            .font(Theme.Typography.body)
                                            .foregroundStyle(Theme.ink)
                                        Text(job.scheduleLabel)
                                            .font(Theme.Typography.secondary)
                                            .foregroundStyle(Theme.muted)
                                    }
                                }
                            }
                        }
                    }
                } else {
                if let errorHeadline {
                    Section {
                        Label(errorHeadline, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                        Button("Retry") { Task { await load(force: true) } }
                    }
                }
                if tasksByBucket.values.allSatisfy(\.isEmpty) && errorHeadline == nil {
                    Section {
                        if isLoading || !hasLoaded {
                            ProgressView("Loading tasks…").frame(maxWidth: .infinity)
                        } else {
                            ContentUnavailableView("No tasks in this list", systemImage: "checklist",
                                description: Text("Try the other queue, or check the connected server in Settings. New tasks appear here when you or your agent add them."))
                                .accessibilityIdentifier("tasks-empty")
                        }
                    }
                }
                ForEach(TaskBucket.allCases) { bucket in
                    if let tasks = tasksByBucket[bucket], !tasks.isEmpty {
                        Section(bucket.label) {
                            ForEach(tasks) { task in
                                NavigationLink {
                                    TaskDetailView(task: task, onChanged: {
                                        model.bumpTasksGeneration()
                                        await load()
                                    })
                                } label: {
                                    VStack(alignment: .leading, spacing: 5) {
                                        Text(task.title).foregroundStyle(.primary)
                                        let st = boardState(for: task)
                                        let leaseText = SupervisorBoardTaskClassifier.leaseBadgeText(expiresAtISO: task.sourceMeta?.agentLease?.expiresAt)
                                        if isOverdue(task) || st != .ready || task.sourceMeta?.threadKey != nil || task.sourceMeta?.actor != nil {
                                            HStack(spacing: 6) {
                                                if isOverdue(task) {
                                                    Text("Overdue").font(.caption2.weight(.semibold)).foregroundStyle(.red)
                                                }
                                                if st != .ready {
                                                    Text(leaseText ?? st.label)
                                                        .font(.caption2.weight(.semibold))
                                                        .padding(.horizontal, 6)
                                                        .padding(.vertical, 2)
                                                        .background(Theme.live.opacity(0.12), in: Capsule())
                                                        .foregroundStyle(st == .blocked ? Theme.alert : Theme.live)
                                                }
                                                if let actor = task.sourceMeta?.actor, !actor.isEmpty {
                                                    BoardActorPill(actor: actor)
                                                } else if task.sourceMeta?.threadKey != nil {
                                                    Text("Session linked")
                                                        .font(.caption2)
                                                        .foregroundStyle(Theme.muted)
                                                }
                                            }
                                        }
                                        let rowLabels = SupervisorBoardLabel.extract(from: task.tags)
                                        if !rowLabels.isEmpty {
                                            BoardReadOnlyLabelsRow(labels: rowLabels)
                                        }
                                    }
                                }
                                .id(task.id)
                                .accessibilityIdentifier("tasks-task-\(task.id)")
                                .swipeActions(edge: .leading, allowsFullSwipe: false) {
                                    if !["completed", "cancelled"].contains(task.status) {
                                        Button("Complete", systemImage: "checkmark") {
                                            Task { await complete(task) }
                                        }
                                        .tint(.blue)
                                    }
                                }
                            }
                        }
                    }
                }
                }
            }
            .accessibilityIdentifier("tasks-list")
            .navigationTitle("Tasks")
            .refreshable {
                if segment == .scheduled {
                    await loadScheduled()
                } else {
                    await load(force: true)
                }
            }
            .task(id: "\(segment.rawValue)-\(model.tasksGeneration)") {
                if segment == .scheduled {
                    await loadScheduled()
                } else {
                    await load()
                }
            }
            .toolbar {
                WorkspaceChatToolbar()
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Search", systemImage: "magnifyingglass") { showingSearch = true }
                        .keyboardShortcut("k", modifiers: .command)
                        .accessibilityIdentifier("open-mobile-search")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("New task", systemImage: "plus") { showingNewTask = true }
                }
            }
            .sheet(isPresented: $showingSearch) {
                MobileSearchSheet()
                    .environment(model)
            }
            .sheet(isPresented: $showingNewTask) {
                NewTaskSheet { input in
                    try await model.client.createTask(input)
                    model.bumpTasksGeneration()
                    await load()
                }
            }
        }
    }

    private func isOverdue(_ task: TaskRecord) -> Bool {
        guard let due = task.dueDate, !["completed", "cancelled"].contains(task.status) else { return false }
        return due < Date()
    }

    private func complete(_ task: TaskRecord) async {
        do {
            try await model.client.complete(taskID: task.id)
            WidgetReload.reloadToday()
            model.bumpTasksGeneration()
            await load()
        } catch {
            actionError = "Couldn't complete that task. Try again."
        }
    }

    private func load(force: Bool = false) async {
        actionError = nil
        await model.refreshTasks(queue: queue, force: force)
    }

    private func loadScheduled() async {
        loadingScheduled = true
        defer { loadingScheduled = false }
        do {
            scheduledJobs = try await model.client.scheduledJobs()
            scheduledError = nil
        } catch {
            scheduledError = "Couldn't load scheduled tasks."
        }
    }

    private func setScheduledJob(_ job: ScheduledJob, enabled: Bool) async {
        try? await model.client.setJob(id: job.id, enabled: enabled)
        await loadScheduled()
    }
}
