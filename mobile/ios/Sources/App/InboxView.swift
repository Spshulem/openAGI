import SupervisorChannelsKit
import SwiftUI

private enum InboxFilterTab: String, CaseIterable, Identifiable {
    case all = "All"
    case decisions = "Decisions"
    case approvals = "Approvals"
    case questions = "Questions"

    var id: String { rawValue }
}

private enum InboxSelection: Hashable {
    case decision(String)
    case approval(String)
    case question(String)
}

/// One Inbox (PR 2b):
/// - Workbench-style master-detail `NavigationSplitView` respecting Duo fold geometry.
/// - Tapping ANY row (decision, approval, or clarification) opens detail inline
///   and NEVER switches tabs.
/// - Quiet header warning appears ONLY when `stoppedScanning == true`
///   ("List may be out of date"). Degraded coding hosts live in the health dot popover.
struct InboxView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var busyActionIDs: Set<String> = []
    @State private var actionBanner: String?
    @State private var partialDeliveryWarnings: [String: String] = [:]
    @State private var selectedFilter: InboxFilterTab = .all
    @State private var selection: InboxSelection?
    @State private var showingSearch = false
    @State private var contextCard: SupervisorCard?
    @State private var quickComposerRequest: NeedsYouAnswerComposerRequest?

    private var pendingActions: [PendingAction] {
        var seen = Set<String>()
        return AppModel.filterPendingActions(model.workspace.pendingActions ?? [], tombstones: model.activeActedApprovalIDs)
            .filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
    }
    private var pendingActionsError: String? { model.pendingActionsError }
    private var clarifications: [Clarification] {
        var seen = Set<String>()
        return (model.workspace.clarifications ?? []).filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
    }
    private var clarificationsError: String? { model.clarificationsError }
    private var isLoading: Bool { model.isRefreshingInbox }
    private var hasLoaded: Bool { model.workspace.pendingActions != nil && model.workspace.clarifications != nil }
    private var isUITesting: Bool { ProcessInfo.processInfo.arguments.contains("--ui-testing") }

    private var visibleFleetCards: [SupervisorCard] {
        model.isOnPhone ? [] : model.ownerDecisions.filter(\.isVisibleCompiledDecision)
    }

    private var totalInboxCount: Int {
        visibleFleetCards.count + pendingActions.count + clarifications.count
    }

    private var showDecisions: Bool {
        selectedFilter == .all || selectedFilter == .decisions
    }

    private var showApprovals: Bool {
        selectedFilter == .all || selectedFilter == .approvals
    }

    private var showQuestions: Bool {
        selectedFilter == .all || selectedFilter == .questions
    }

    private var healthPresentation: InboxHealthPresentation {
        QuietHealthEvaluator.presentation(
            fleetState: model.latestFleetState,
            hubUnreachable: !model.isSynced,
            hubUnreachableLine: nil
        )
    }

    private func count(for filter: InboxFilterTab) -> Int {
        switch filter {
        case .all: return totalInboxCount
        case .decisions: return visibleFleetCards.count
        case .approvals: return pendingActions.count
        case .questions: return clarifications.count
        }
    }

    private var orderedSelections: [InboxSelection] {
        var list: [InboxSelection] = []
        if showDecisions {
            list.append(contentsOf: visibleFleetCards.map { .decision($0.id) })
        }
        if showApprovals {
            list.append(contentsOf: pendingActions.map { .approval($0.id) })
        }
        if showQuestions {
            list.append(contentsOf: clarifications.map { .question($0.id) })
        }
        return list
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        let rtl = layoutDirection == .rightToLeft
        GeometryReader { geometry in
            let fold = DuoLayout.division(in: geometry, layoutDirection: layoutDirection)
            let foldSidebarWidth = ChatBookPages.sidebarWidth(
                division: fold,
                size: geometry.size,
                rightToLeft: rtl
            )
            let isSplitWide = horizontalSizeClass == .regular || foldSidebarWidth != nil

            NavigationSplitView {
                listPane
                    .navigationSplitViewColumnWidth(
                        min: foldSidebarWidth ?? 280,
                        ideal: foldSidebarWidth ?? 340,
                        max: foldSidebarWidth ?? 420
                    )
            } detail: {
                detailPane
            }
            .navigationSplitViewStyle(.balanced)
            .onChange(of: model.requestedInboxCardID, initial: true) { _, targetID in
                guard let targetID, !targetID.isEmpty else { return }
                if let card = visibleFleetCards.first(where: { $0.id == targetID || $0.questionId == targetID }) {
                    selection = .decision(card.id)
                } else {
                    selection = .decision(targetID)
                }
                model.requestedInboxCardID = nil
            }
            .onChange(of: orderedSelections, initial: true) { _, newOrder in
                if isSplitWide {
                    if let current = selection {
                        if newOrder.contains(current) { return }
                        if case let .approval(id) = current, model.retainedApproval?.id == id {
                            return
                        }
                    }
                    selection = newOrder.first
                }
            }
            .sheet(item: $quickComposerRequest) { request in
                NeedsYouAnswerComposerSheet(
                    request: request,
                    isBusy: busyActionIDs.contains(request.card.id),
                    onSend: { answer in
                        quickComposerRequest = nil
                        Task {
                            await quickActFleetCard(
                                request.card,
                                action: SupervisorCardAction(op: "reply", label: answer, value: answer)
                            )
                        }
                    },
                    onCancel: { quickComposerRequest = nil }
                )
            }
            .sheet(isPresented: $showingSearch) {
                MobileSearchSheet()
                    .environment(model)
            }
            .sheet(item: $contextCard) { card in
                if let threadKey = card.threadKey ?? card.threadKeys.first {
                    let thread = model.latestFleetState?.snapshot?.threads.first(where: { $0.key == threadKey })
                        ?? FleetThread(key: threadKey, title: card.sessionTitle ?? card.headline)
                    NavigationStack {
                        FleetConversationSheet(thread: thread)
                    }
                    .environment(model)
                }
            }
            .environment(\.questionItemsResultHandler, QuestionItemsResultHandler { result in
                let note = SupervisorFormat.cardActNote(result)
                actionBanner = note.text
                if let fresh = result.state {
                    model.acceptFleetState(fresh)
                }
                model.bumpFleetGeneration()
                if !result.partialFailure,
                   !result.items.isEmpty,
                   result.items.allSatisfy({ $0.state.isSent }),
                   case let .decision(cardID)? = selection {
                    advanceSelection(past: .decision(cardID))
                }
            })
            .task(id: "\(model.inboxGeneration)-\(model.fleetGeneration)") { await load() }
        }
    }

    private var listPane: some View {
        List(selection: $selection) {
            if let stoppedWarning = healthPresentation.inboxHeaderWarning {
                Section {
                    Label(stoppedWarning, systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Theme.alert)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("inbox-stopped-scanning-warning")
                }
            }

            if !model.isSynced {
                Section { AgentConnectionRow() }
            }

            if !isUITesting && (totalInboxCount > 0 || !visibleFleetCards.isEmpty) {
                Section {
                    filterChipsBar
                        .listRowInsets(EdgeInsets(top: 4, leading: Theme.gutter, bottom: 4, trailing: Theme.gutter))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
            }

            if let actionBanner {
                Section {
                    HStack(spacing: 8) {
                        Text(actionBanner)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(accentPalette.color)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                        Button {
                            self.actionBanner = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Dismiss notice")
                    }
                }
            }

            if !hasLoaded && isLoading && visibleFleetCards.isEmpty {
                ProgressView("Loading inbox…").frame(maxWidth: .infinity)
            }

            if showDecisions && !visibleFleetCards.isEmpty {
                Section("Decisions (\(visibleFleetCards.count))") {
                    ForEach(visibleFleetCards) { card in
                        fleetCardRow(card)
                            .tag(InboxSelection.decision(card.id))
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button("Dismiss", systemImage: "xmark.circle") {
                                    Task { await dismissFleetCard(card) }
                                }
                                .tint(.secondary)
                                .disabled(busyActionIDs.contains(card.id))
                            }
                    }
                }
            }

            if isEverythingEmpty {
                ContentUnavailableView(
                    "Nothing waiting on you",
                    systemImage: "tray",
                    description: Text("Approvals, coding decisions, and questions from your connected agents appear here.")
                )
                .accessibilityIdentifier("inbox-empty")
            }

            if showApprovals && (!pendingActions.isEmpty || pendingActionsError != nil) {
                Section("Approvals (\(pendingActions.count))") {
                    if let pendingActionsError { errorRow(pendingActionsError) }
                    ForEach(pendingActions) { action in
                        approvalRow(action)
                            .tag(InboxSelection.approval(action.id))
                            .swipeActions(edge: .leading, allowsFullSwipe: false) {
                                if action.status == "pending" {
                                    Button("Approve", systemImage: "checkmark") {
                                        Task { await quickDecide(action, approve: true) }
                                    }
                                    .tint(Theme.live)
                                    .disabled(busyActionIDs.contains(action.id))
                                }
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                if action.status == "pending" {
                                    Button("Deny", systemImage: "xmark", role: .destructive) {
                                        Task { await quickDecide(action, approve: false) }
                                    }
                                    .disabled(busyActionIDs.contains(action.id))
                                }
                            }
                    }
                }
            }

            if showQuestions && (!clarifications.isEmpty || clarificationsError != nil) {
                Section("Questions (\(clarifications.count))") {
                    if let clarificationsError { errorRow(clarificationsError) }
                    ForEach(clarifications) { clarification in
                        Button {
                            model.retainedApproval = nil
                            selection = .question(clarification.id)
                        } label: {
                            inboxRow(title: clarification.question, secondary: "About one of your tasks")
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .tag(InboxSelection.question(clarification.id))
                        .accessibilityIdentifier("inbox-question-\(clarification.id)")
                    }
                }
            }
        }
        .navigationTitle(totalInboxCount > 0 ? "Inbox (\(totalInboxCount))" : "Inbox")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                QuietHealthDotButton(presentation: healthPresentation)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Search", systemImage: "magnifyingglass") { showingSearch = true }
                    .keyboardShortcut("k", modifiers: .command)
                    .accessibilityIdentifier("open-mobile-search")
            }
            WorkspaceChatToolbar()
        }
        .refreshable { await load(force: true) }
    }

    @ViewBuilder
    private var detailPane: some View {
        let retainedApproval = model.retainedApproval
        switch selection {
        case let .decision(cardID):
            let card = visibleFleetCards.first(where: { $0.id == cardID || $0.questionId == cardID })
            let decisionOrder = orderedSelections
            let currentIdx = decisionOrder.firstIndex(of: .decision(cardID))
            let stepCaption = currentIdx.map { "\($0 + 1)/\(decisionOrder.count)" }
            let onPrev: (() -> Void)? = currentIdx.flatMap { idx in idx > 0 ? { selection = decisionOrder[idx - 1] } : nil }
            let onNext: (() -> Void)? = currentIdx.flatMap { idx in idx + 1 < decisionOrder.count ? { selection = decisionOrder[idx + 1] } : nil }
            NeedsYouDetailView(
                card: card,
                isBusy: card.map { busyActionIDs.contains($0.id) } ?? false,
                showsTitle: true,
                partialDeliveryWarning: card.flatMap { partialDeliveryWarnings[$0.id] },
                onAct: { target, action in
                    Task { await quickActFleetCard(target, action: action) }
                },
                onReplyInChat: { target in
                    model.requestedFocusCardID = target.id
                    model.requestedOpenContextCardID = target.id
                    model.requestedOpenThreadKey = target.threadKey ?? target.threadKeys.first
                    model.requestedChatThread = .supervisor
                    model.selectedTab = .chat
                },
                onOpenContext: { target in
                    if target.threadKey != nil || !target.threadKeys.isEmpty {
                        contextCard = target
                    }
                },
                onOpenAgentChat: { target in
                    if let tk = target.threadKey ?? target.threadKeys.first {
                        openAgentChat(for: tk)
                    }
                },
                stepCaption: stepCaption,
                onStepPrevious: onPrev,
                onStepNext: onNext
            )
            .id(cardID)
        case let .approval(actionID):
            if let action = pendingActions.first(where: { $0.id == actionID })
                ?? (retainedApproval?.id == actionID ? retainedApproval : nil) {
                ApprovalDetailView(
                    action: action,
                    onDecided: { shouldAdvance in
                        if shouldAdvance {
                            model.retainedApproval = nil
                            advanceSelection(past: .approval(actionID))
                        } else {
                            model.retainedApproval = action
                        }
                        model.bumpInboxGeneration()
                        await load(force: true)
                    }
                )
                .id(actionID)
            } else {
                ContentUnavailableView("Already handled", systemImage: "checkmark.circle")
            }
        case let .question(clarificationID):
            if let clarification = clarifications.first(where: { $0.id == clarificationID }) {
                ClarificationDetailView(
                    clarification: clarification,
                    onAnswered: {
                        advanceSelection(past: .question(clarificationID))
                        model.bumpInboxGeneration()
                        await load(force: true)
                    }
                )
                .id(clarificationID)
            } else {
                ContentUnavailableView("Already answered", systemImage: "checkmark.circle")
            }
        case nil:
            ContentUnavailableView(
                totalInboxCount == 0 ? "Inbox clear" : "Select an item",
                systemImage: totalInboxCount == 0 ? "checkmark.circle" : "tray",
                description: Text(totalInboxCount == 0
                    ? "Everything waiting on you has been handled."
                    : "Pick a decision, approval, or question to review and respond.")
            )
            .accessibilityIdentifier("inbox-detail-empty")
        }
    }

    private func nextSelection(after handled: InboxSelection, in items: [InboxSelection]? = nil) -> InboxSelection? {
        let list = items ?? orderedSelections
        guard let idx = list.firstIndex(of: handled) else {
            return list.first(where: { $0 != handled })
        }
        if idx + 1 < list.count {
            return list[idx + 1]
        } else if idx > 0 {
            return list[idx - 1]
        } else {
            return nil
        }
    }

    private func advanceSelection(past handled: InboxSelection) {
        selection = nextSelection(after: handled)
    }

    private var filterChipsBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(InboxFilterTab.allCases) { tab in
                    let active = selectedFilter == tab
                    let tabCount = count(for: tab)
                    Button {
                        selectedFilter = tab
                    } label: {
                        HStack(spacing: 4) {
                            Text(tab.rawValue)
                            if tabCount > 0 {
                                Text("\(tabCount)")
                                    .font(.caption2.weight(.bold).monospacedDigit())
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(
                                        active ? accentPalette.onAccentColor.opacity(0.18) : Theme.surfaceFill,
                                        in: Capsule()
                                    )
                            }
                        }
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(active ? accentPalette.color : Theme.surface, in: Capsule())
                        .foregroundStyle(active ? accentPalette.onAccentColor : Theme.ink)
                        .overlay(
                            Capsule()
                                .strokeBorder(active ? Color.clear : Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("inbox-filter-\(tab.rawValue.lowercased())")
                }
            }
        }
    }

    private func approvalRow(_ action: PendingAction) -> some View {
        let ageMinutes = max(0, Int(Date().timeIntervalSince(action.lastRaisedAt) / 60))
        let meta = [action.displaySubtitle, RelativeTime.compact(minutes: ageMinutes)]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
        let busy = busyActionIDs.contains(action.id)

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                if model.retainedApproval?.id != action.id {
                    model.retainedApproval = nil
                }
                selection = .approval(action.id)
            } label: {
                inboxRow(
                    title: action.displayTitle,
                    secondary: meta,
                    busy: busy
                )
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("inbox-approval-\(action.id)")

            if action.status == "pending" && !isUITesting {
                HStack(spacing: 8) {
                    Button {
                        Task { await quickDecide(action, approve: true) }
                    } label: {
                        Label("Approve", systemImage: "checkmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentPalette.onAccentColor)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(accentPalette.color, in: Capsule())
                    }
                    .buttonStyle(.borderless)
                    .disabled(busy)
                    .accessibilityIdentifier("inbox-quick-approve-\(action.id)")

                    Button {
                        Task { await quickDecide(action, approve: false) }
                    } label: {
                        Label("Deny", systemImage: "xmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.alert)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(Theme.alert.opacity(0.12), in: Capsule())
                            .overlay(Capsule().strokeBorder(Theme.alert.opacity(0.3), lineWidth: Theme.hairlineWidth))
                    }
                    .buttonStyle(.borderless)
                    .disabled(busy)
                    .accessibilityIdentifier("inbox-quick-deny-\(action.id)")

                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func quickChoices(for card: SupervisorCard) -> [DecisionChoice] {
        guard !card.hasQuestionWalkthrough, card.kind != "completed", !card.usesLiveMerge else { return [] }
        let raw = DecisionContract.ownsActions(card)
            ? DecisionContract.choices(for: card)
            : DecisionContract.passthrough(NeedsYouActions(card: card).decisions, recommendation: card.effectiveDecisionView?.recommendation)
        return Array(raw.filter { !$0.adminBypass && !$0.action.destructive && !$0.label.isEmpty }.prefix(2))
    }

    private func fleetCardRow(_ card: SupervisorCard) -> some View {
        let busy = busyActionIDs.contains(card.id)
        let compiled = card.compiledDecision
        let askTitle = DecisionContract.clean(compiled?.title)
            ?? DecisionContract.clean(compiled?.ask)
            ?? card.decisionView?.ask
            ?? card.decisionHeadline
            ?? card.headline
        let holdingUp: String? = {
            if let compiled {
                return DecisionContract.clean(compiled.blocker) ?? DecisionContract.clean(compiled.situation)
            }
            return card.decisionView?.heldUp?.trimmingCharacters(in: .whitespacesAndNewlines)
        }()
        let kindShort: String = {
            if let compiled {
                if compiled.status.lowercased() == "unreachable" { return "Unreachable" }
                if compiled.autoHandle?.crossedRedLine == true { return "Approval" }
                if compiled.pr != nil { return "PR Decision" }
                return "Decision"
            }
            switch card.decisionView?.kind {
            case "sign_in": return "Sign in"
            case "supply": return "Needs input"
            case "hands_on": return "Hands-on"
            case "approve": return "Approve"
            case "choose": return "Choose"
            default: return card.kindLabel ?? "Decision"
            }
        }()
        let projectLabel = DecisionContract.clean(compiled?.project) ?? card.project
        let meta = [
            kindShort,
            projectLabel,
            compiled?.pr?.ref,
            MobileSearchRanking.relativeAge(card.noticedAt)
        ]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        return Button {
            model.retainedApproval = nil
            selection = .decision(card.id)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .top, spacing: 8) {
                    Text(askTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                    if busy {
                        Spacer(minLength: 4)
                        ProgressView()
                    }
                }
                if let holdingUp, !holdingUp.isEmpty {
                    Text(compiled != nil ? holdingUp : "Holding up: \(holdingUp)")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
                HStack(spacing: 6) {
                    Text(meta)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    if let groupedLabel = InboxGroupedThreadsLabel.format(
                        count: card.groupedCount,
                        titles: card.groupedThreads.compactMap(\.title)
                    ) {
                        Label(groupedLabel, systemImage: "arrow.triangle.branch")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.live)
                            .lineLimit(1)
                            .accessibilityIdentifier("inbox-grouped-pill-\(card.id)")
                    }
                }
            }
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("inbox-fleet-\(card.id)")
    }

    private func openAgentChat(for threadKey: String) {
        model.requestedChatThread = .supervisor
        model.requestedDirectConversationThreadKey = threadKey
        model.selectedTab = .chat
    }

    private var isEverythingEmpty: Bool {
        let visibleDecisions = showDecisions ? visibleFleetCards.count : 0
        let visibleApprovals = showApprovals ? pendingActions.count : 0
        let visibleQuestions = showQuestions ? clarifications.count : 0
        return visibleDecisions == 0 && visibleApprovals == 0 && visibleQuestions == 0
            && pendingActionsError == nil && clarificationsError == nil
            && hasLoaded && !isLoading
    }

    private func inboxRow(title: String, secondary: String, busy: Bool = false) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).foregroundStyle(.primary).fixedSize(horizontal: false, vertical: true)
                Text(secondary).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if busy {
                Spacer(minLength: 4)
                ProgressView()
            }
        }
    }

    private func quickDecide(_ action: PendingAction, approve: Bool) async {
        guard !busyActionIDs.contains(action.id) else { return }
        busyActionIDs.insert(action.id)
        defer { busyActionIDs.remove(action.id) }
        let wasSelected = selection == .approval(action.id)
        let nextTarget = wasSelected ? nextSelection(after: .approval(action.id)) : selection
        let rollback = model.markApprovalActedOptimistically(id: action.id)
        if wasSelected { selection = nextTarget }
        do {
            if approve {
                let res = try await model.client.approvePendingAction(id: action.id)
                actionBanner = res.ok ? "Approved: \(action.displayTitle)" : (res.error ?? "Approval could not run.")
            } else {
                _ = try await model.client.denyPendingAction(id: action.id, reason: nil)
                actionBanner = "Denied: \(action.displayTitle)"
            }
            model.bumpInboxGeneration()
            await load(force: true)
        } catch let error as DaemonError where error == .notFound || error == .conflict || error == .server(410) {
            actionBanner = ApprovalError.message(for: error)
            model.bumpInboxGeneration()
            await load(force: true)
        } catch {
            model.rollbackApprovalActed(rollback)
            if wasSelected { selection = .approval(action.id) }
            actionBanner = "Couldn't reach OpenAGI to update that approval."
        }
    }

    private func quickActFleetCard(_ card: SupervisorCard, action: SupervisorCardAction) async {
        guard !busyActionIDs.contains(card.id) else { return }
        busyActionIDs.insert(card.id)
        defer { busyActionIDs.remove(card.id) }
        partialDeliveryWarnings[card.id] = nil
        let wasSelected = selection == .decision(card.id)
        let nextTarget = wasSelected ? nextSelection(after: .decision(card.id)) : selection
        let rollback = model.markCardActedOptimistically(cardID: card.id, questionID: card.questionId)
        if wasSelected { selection = nextTarget }
        do {
            let result = try await model.client.fleetActCard(
                id: card.id,
                op: action.op,
                value: action.value,
                confirmed: true,
                idempotencyKey: "inbox:\(card.id):\(action.op):\(UUID().uuidString.prefix(8))"
            )
            let note = SupervisorFormat.cardActNote(result)
            actionBanner = note.text
            if result.partialFailure {
                partialDeliveryWarnings[card.id] = note.text
                model.rollbackCardActed(rollback)
                if wasSelected { selection = .decision(card.id) }
            } else if note.isAlert {
                model.rollbackCardActed(rollback)
                if wasSelected { selection = .decision(card.id) }
            }
            if let fresh = result.state {
                model.acceptFleetState(fresh)
            } else {
                await load(force: true)
            }
            model.bumpFleetGeneration()
        } catch let refusal as FleetCardActRefusal {
            if !refusal.isAlreadyHandled {
                model.rollbackCardActed(rollback)
                if wasSelected { selection = .decision(card.id) }
            }
            if let fresh = refusal.state {
                model.acceptFleetState(fresh)
            }
            actionBanner = SupervisorFormat.refusalNote(refusal, op: action.op).text
        } catch {
            if let qid = card.questionId, (action.op == "answer" || action.op == "reply"), let val = action.value {
                let fallbackRes: FleetMutationResult?
                if action.op == "reply" {
                    fallbackRes = try? await model.client.fleetReply(questionID: qid, reply: val)
                } else {
                    fallbackRes = try? await model.client.fleetAnswer(questionID: qid, answer: val)
                }
                if let res = fallbackRes {
                    actionBanner = SupervisorFormat.deliveryNote(res.delivery, fallback: "Sent to the agent.").text
                    if let fresh = res.state {
                        model.acceptFleetState(fresh)
                    } else {
                        await load(force: true)
                    }
                    model.bumpFleetGeneration()
                    return
                }
            }
            if let daemonErr = error as? DaemonError, daemonErr == .notFound || daemonErr == .conflict {
                await load(force: true)
                return
            }
            model.rollbackCardActed(rollback)
            if wasSelected { selection = .decision(card.id) }
            actionBanner = "Couldn't send that decision right now."
        }
    }

    private func dismissFleetCard(_ card: SupervisorCard) async {
        guard !busyActionIDs.contains(card.id) else { return }
        busyActionIDs.insert(card.id)
        defer { busyActionIDs.remove(card.id) }
        let wasSelected = selection == .decision(card.id)
        let nextTarget = wasSelected ? nextSelection(after: .decision(card.id)) : selection
        let rollback = model.markCardActedOptimistically(cardID: card.id, questionID: card.questionId)
        if wasSelected { selection = nextTarget }
        do {
            let res = try await model.client.fleetActCard(id: card.id, op: "dismiss", value: "dismiss")
            actionBanner = "Dismissed: \(card.decisionHeadline ?? card.headline)"
            if let fresh = res.state {
                model.acceptFleetState(fresh)
            } else {
                await load(force: true)
            }
            model.bumpFleetGeneration()
        } catch {
            if let qid = card.questionId, (try? await model.client.fleetDismiss(questionID: qid)) != nil {
                await load(force: true)
                model.bumpFleetGeneration()
                return
            }
            if let daemonErr = error as? DaemonError, daemonErr == .notFound || daemonErr == .conflict {
                await load(force: true)
                return
            }
            model.rollbackCardActed(rollback)
            if wasSelected { selection = .decision(card.id) }
            await load(force: true)
        }
    }

    private func errorRow(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(message, systemImage: "exclamationmark.triangle").foregroundStyle(.red)
            Button("Retry") { Task { await load(force: true) } }
        }
    }

    private func load(force: Bool = false) async {
        await model.refreshInbox(force: force)
        if !model.isOnPhone && (!isUITesting || ProcessInfo.processInfo.arguments.contains("--ui-needs-you-fixture")) {
            if let fleet = try? await model.client.fleetState() {
                model.acceptFleetState(fleet)
            }
        }
    }
}

private struct FleetConversationSheet: View {
    let thread: FleetThread
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        FleetConversationView(thread: thread)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
    }
}
