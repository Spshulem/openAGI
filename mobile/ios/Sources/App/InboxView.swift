import SwiftUI

private enum InboxFilterTab: String, CaseIterable, Identifiable {
    case all = "All"
    case decisions = "Decisions"
    case approvals = "Approvals"
    case questions = "Questions"

    var id: String { rawValue }
}

struct InboxView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var fleetCards: [SupervisorCard] = []
    @State private var busyActionIDs: Set<String> = []
    @State private var actionBanner: String?
    @State private var selectedFilter: InboxFilterTab = .all
    @State private var showingSearch = false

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

    private var totalNeedsYouCount: Int {
        visibleFleetCards.count + pendingActions.count + clarifications.count
    }

    private var visibleFleetCards: [SupervisorCard] {
        var seen = Set<String>()
        return fleetCards.filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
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

    private func count(for filter: InboxFilterTab) -> Int {
        switch filter {
        case .all: return totalNeedsYouCount
        case .decisions: return fleetCards.count
        case .approvals: return pendingActions.count
        case .questions: return clarifications.count
        }
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        NavigationStack {
            List {
                if !model.isSynced { Section { AgentConnectionRow() } }

                if !isUITesting && (totalNeedsYouCount > 0 || !visibleFleetCards.isEmpty) {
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
                            Spacer()
                            Button {
                                self.actionBanner = nil
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(Theme.muted)
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                }

                if !hasLoaded && isLoading && visibleFleetCards.isEmpty {
                    ProgressView("Loading inbox…").frame(maxWidth: .infinity)
                }

                if showDecisions && !visibleFleetCards.isEmpty {
                    Section("Needs You · Decisions (\(visibleFleetCards.count))") {
                        ForEach(visibleFleetCards) { card in
                            fleetCardRow(card)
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
                            NavigationLink {
                                ClarificationDetailView(
                                    clarification: clarification,
                                    onAnswered: {
                                        model.bumpInboxGeneration()
                                        await load(force: true)
                                    }
                                )
                            } label: {
                                inboxRow(title: clarification.question, secondary: "About one of your tasks")
                            }
                            .accessibilityIdentifier("inbox-question-\(clarification.id)")
                        }
                    }
                }
            }
            .navigationTitle(totalNeedsYouCount > 0 && !isUITesting ? "Needs You (\(totalNeedsYouCount))" : (isUITesting ? "Inbox" : "Needs You"))
            .toolbar {
                WorkspaceChatToolbar()
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Search", systemImage: "magnifyingglass") { showingSearch = true }
                        .keyboardShortcut("k", modifiers: .command)
                        .accessibilityIdentifier("open-mobile-search")
                }
            }
            .sheet(isPresented: $showingSearch) {
                MobileSearchSheet()
                    .environment(model)
            }
            .refreshable { await load(force: true) }
            .onAppear {
                if !model.isOnPhone && !isUITesting, let cached = model.latestFleetState {
                    fleetCards = model.actionableFleetCards(from: cached)
                }
            }
            .task(id: "\(model.inboxGeneration)-\(model.fleetGeneration)") { await load() }
        }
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
            NavigationLink {
                ApprovalDetailView(
                    action: action,
                    onDecided: {
                        model.bumpInboxGeneration()
                        await load(force: true)
                    }
                )
            } label: {
                inboxRow(
                    title: action.displayTitle,
                    secondary: meta,
                    busy: busy
                )
            }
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

    private func fleetCardRow(_ card: SupervisorCard) -> some View {
        let busy = busyActionIDs.contains(card.id)
        let meta = [
            card.project,
            card.kindLabel,
            card.prRef,
            MobileSearchRanking.relativeAge(card.noticedAt)
        ]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                openFleetCard(card)
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    inboxRow(
                        title: card.decisionHeadline ?? card.headline,
                        secondary: meta.isEmpty ? "Needs your decision" : meta,
                        busy: busy
                    )
                    if let summary = (card.summary ?? card.agentSummary)?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !summary.isEmpty {
                        Text(summary)
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.borderless)
            .accessibilityIdentifier("inbox-fleet-\(card.id)")

            HStack(spacing: 8) {
                if let primary = quickPrimaryAction(for: card) {
                    Button {
                        if primary.isDirectAct {
                            Task { await quickActFleetCard(card, action: primary.action) }
                        } else {
                            openFleetCard(card)
                        }
                    } label: {
                        Label(primary.label, systemImage: primary.symbol)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentPalette.onAccentColor)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(accentPalette.color, in: Capsule())
                    }
                    .buttonStyle(.borderless)
                    .disabled(busy)
                } else {
                    Button {
                        openFleetCard(card)
                    } label: {
                        Label("Reply", systemImage: "arrow.turn.down.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(Theme.surfaceFill, in: Capsule())
                            .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                    }
                    .buttonStyle(.borderless)
                    .disabled(busy)
                }

                if let threadKey = card.threadKey ?? card.threadKeys.first, !threadKey.isEmpty {
                    Button {
                        openAgentChat(for: threadKey)
                    } label: {
                        Label("Open Chat", systemImage: "bubble.left.and.text.bubble.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Theme.surfaceFill, in: Capsule())
                            .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                    }
                    .buttonStyle(.borderless)
                    .disabled(busy)
                    .accessibilityIdentifier("inbox-open-chat-\(card.id)")
                }

                Button {
                    Task { await dismissFleetCard(card) }
                } label: {
                    Text("Dismiss")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Theme.surfaceFill, in: Capsule())
                        .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                }
                .buttonStyle(.borderless)
                .disabled(busy)

                Spacer(minLength: 0)
            }
        }
        .padding(.vertical, 2)
    }

    private struct QuickFleetAction {
        let label: String
        let symbol: String
        let action: SupervisorCardAction
        let isDirectAct: Bool
    }

    private func quickPrimaryAction(for card: SupervisorCard) -> QuickFleetAction? {
        if card.hasQuestionWalkthrough {
            return QuickFleetAction(
                label: "Review (\(card.questionItemsCounts.open))",
                symbol: "list.bullet",
                action: SupervisorCardAction(op: "open_chat", label: "Review"),
                isDirectAct: false
            )
        }
        if let primary = card.primaryAction, !primary.label.isEmpty {
            let op = primary.op.lowercased()
            if op == "open_chat" || DecisionContract.walkthroughOps.contains(op) {
                return QuickFleetAction(label: primary.label, symbol: "arrow.up.right", action: primary, isDirectAct: false)
            }
            if primary.destructive {
                return QuickFleetAction(label: primary.label, symbol: "exclamationmark.triangle", action: primary, isDirectAct: false)
            }
            let symbol = SupervisorFormat.mergeOps.contains(op) ? "arrow.triangle.merge" : "checkmark"
            return QuickFleetAction(label: primary.label, symbol: symbol, action: primary, isDirectAct: true)
        }
        if let firstOption = card.options.first, !firstOption.isEmpty {
            let action = SupervisorCardAction(op: "answer", label: firstOption, value: firstOption)
            return QuickFleetAction(label: firstOption, symbol: "checkmark", action: action, isDirectAct: true)
        }
        return nil
    }

    private func openFleetCard(_ card: SupervisorCard) {
        model.requestedFocusCardID = card.id
        model.requestedOpenContextCardID = card.id
        model.requestedOpenThreadKey = card.threadKey ?? card.threadKeys.first
        model.requestedChatThread = .supervisor
        model.selectedTab = .chat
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
                Text(title).foregroundStyle(.primary).lineLimit(2)
                Text(secondary).font(.caption).foregroundStyle(.secondary).lineLimit(1)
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
        let rollback = model.markApprovalActedOptimistically(id: action.id)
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
            actionBanner = "Couldn't reach OpenAGI to update that approval."
        }
    }

    private func quickActFleetCard(_ card: SupervisorCard, action: SupervisorCardAction) async {
        guard !busyActionIDs.contains(card.id) else { return }
        busyActionIDs.insert(card.id)
        defer { busyActionIDs.remove(card.id) }
        let rollback = model.markCardActedOptimistically(cardID: card.id, questionID: card.questionId)
        fleetCards.removeAll { $0.id == card.id }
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
            if note.isAlert {
                model.rollbackCardActed(rollback)
            }
            if let fresh = result.state {
                let filtered = model.acceptFleetState(fresh)
                fleetCards = model.actionableFleetCards(from: filtered)
            } else {
                await load(force: true)
            }
            model.bumpFleetGeneration()
        } catch let refusal as FleetCardActRefusal {
            if !refusal.isAlreadyHandled {
                model.rollbackCardActed(rollback)
            }
            if let fresh = refusal.state {
                let filtered = model.acceptFleetState(fresh)
                fleetCards = model.actionableFleetCards(from: filtered)
            } else if let cached = model.latestFleetState {
                fleetCards = model.actionableFleetCards(from: cached)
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
                        let filtered = model.acceptFleetState(fresh)
                        fleetCards = model.actionableFleetCards(from: filtered)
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
            if let cached = model.latestFleetState {
                fleetCards = model.actionableFleetCards(from: cached)
            }
            actionBanner = "Couldn't send that decision right now."
        }
    }

    private func dismissFleetCard(_ card: SupervisorCard) async {
        guard !busyActionIDs.contains(card.id) else { return }
        busyActionIDs.insert(card.id)
        defer { busyActionIDs.remove(card.id) }
        let rollback = model.markCardActedOptimistically(cardID: card.id, questionID: card.questionId)
        fleetCards.removeAll { $0.id == card.id }
        do {
            let res = try await model.client.fleetActCard(id: card.id, op: "dismiss", value: "dismiss")
            actionBanner = "Dismissed: \(card.decisionHeadline ?? card.headline)"
            if let fresh = res.state {
                let filtered = model.acceptFleetState(fresh)
                fleetCards = model.actionableFleetCards(from: filtered)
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
        if !model.isOnPhone && !isUITesting {
            if let fleet = try? await model.client.fleetState() {
                let filtered = model.acceptFleetState(fleet)
                fleetCards = model.actionableFleetCards(from: filtered)
            } else if let cached = model.latestFleetState {
                fleetCards = model.actionableFleetCards(from: cached)
            }
        } else {
            fleetCards = []
        }
    }
}
