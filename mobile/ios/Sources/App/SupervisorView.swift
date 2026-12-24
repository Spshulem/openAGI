import PhotosUI
import SwiftUI
import SupervisorChannelsKit
import UIKit
import UniformTypeIdentifiers

fileprivate enum BoardBrowseMode: String, CaseIterable, Identifiable {
    case themes = "Projects"
    case sessions = "Sessions"
    case tasks = "Tasks"
    case activity = "Activity"
    var id: String { rawValue }
}

// Render each region in its own SwiftUI body. A Group or an eager builder
// still constructs the large banner and Sessions trees on the same stack.
private struct SupervisorRegion<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View { content() }
}

// mobile/FEATURES.md's Supervisor tab: one fluid conversation with the fleet
// supervisor ("supervisor" shared thread) paired with a pinned, swipeable
// Decision Card deck above the composer (Claude Duet style), a compact active
// sessions & BM25 search sheet in the toolbar, progressive non-auto-merge
// preferences, and a Scrutinizer autonomy banner with 1-tap veto.
struct SupervisorView: View {
    var showsInlineChat = true
    var navigationTitle: String = "Supervisor chat"
    var externalScrollToMessageID: UUID? = nil
    var isSidebarVisible: Bool = false
    var onCollapseSidebar: (() -> Void)? = nil
    var onExternalScrollConsumed: () -> Void = {}
    var onOpenConversations: (() -> Void)? = nil
    var onOpenSettings: (() -> Void)? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var navPath = NavigationPath()
    @State private var completedDecisionID: String?
    @State private var state: FleetState?
    @State private var walkthrough: SupervisorWalkthrough?
    @State private var modelSettings: ModelSettings?
    @State private var chatCatalog: ModelSettings?
    @State private var loadBalancerStatus: LoadBalancerStatus?
    @State private var isSwitchingModel = false
    @State private var loadError: DaemonError?
    @State private var lastLoadFailed = false
    @State private var scanning = false
    @State private var statusNote: SupervisorFormat.Note?
    @State private var modeBusy = false
    @State private var confirmAuto = false
    @State private var busyCardID: String?
    @State private var busyQuestionID: String?
    @State private var batchBusy = false
    @State private var questionNote: (id: String, note: SupervisorFormat.Note)?
    @State private var busyActionID: String?
    @State private var showingStatusDetails = false
    @State private var actionNote: (id: String, note: SupervisorFormat.Note)?
    @State private var actionNoteThread: String?
    // The deck's card and the chat's reply target, tracked by card id (see
    // SupervisorComposerFocus): a refresh that reorders cards never moves a
    // reply onto a card the owner did not pick.
    @State private var deckFocus = SupervisorComposerFocus()
    @State private var didRestoreFocus = false
    @State private var selectedProjectChannel: String? = nil
    @State private var selectedSubchannel: String? = nil
    @State private var activeLabelFilters: Set<String> = []
    @State private var selectedMessage: UUID?
    @State private var browserThread: ConversationThread = .supervisor
    // UI tests and fleet store captures start expanded so decision cards are
    // immediately visible; pass --ui-deck-collapsed to start collapsed.
    @State private var isDeckExpanded: Bool = (ProcessInfo.processInfo.arguments.contains("--ui-testing")
        || ProcessInfo.processInfo.arguments.contains("--store-fleet"))
        && !ProcessInfo.processInfo.arguments.contains("--ui-deck-collapsed")
    @State private var inFlightCardIDs: Set<String> = []
    @State private var toastBanner: SupervisorToast? = nil
    @State private var toastDismissTask: Task<Void, Never>? = nil
    @State private var pendingArchiveConfirmation: ArchiveConfirmationRequest? = nil
    // Dismiss closes a decision for good, so it is always confirmed here.
    @State private var pendingDismissCard: SupervisorCard? = nil
    // The banners above the chat fold to the most urgent one; "Details"
    // shows the rest.
    @State private var showsAllBanners = false
    @State private var retriedContextOpenKey: String? = nil
    @State private var droppedTitles: [String: String] = [:]
    @State private var dispatchedAgentTitles: [String: String] = [:]
    // "Since you last looked" (GET /fleet/api/catch-up), refetched at most
    // every two minutes; nil from a hub without it.
    @State private var catchUp: SupervisorCatchUp?
    @State private var catchUpFetchedAt: Date?
    @State private var showingCatchUp = false
    @AppStorage("supervisor.dismissedCatchUpAt") private var dismissedCatchUpAt = ""
    @AppStorage("supervisor.dismissedCatchUpSummary") private var dismissedCatchUpSummary = ""
    @AppStorage("supervisor.dismissedAutonomySignature") private var dismissedAutonomySignature = ""
    @AppStorage(OwnerRequestBadgeCount.windowStorageKey) private var requestsWindowRaw: Int = OwnerRequestWindow.week.rawValue
    @State private var showingReviewSheet = false
    @State private var showingQuickTaskBar = false
    @State private var quickTaskTitle = ""
    @State private var creatingQuickTask = false

    private struct SupervisorToast: Equatable, Identifiable {
        let id = UUID()
        let text: String
        let isError: Bool
        var undoThreadKey: String? = nil
    }

    private struct ArchiveConfirmationRequest: Identifiable {
        let card: SupervisorCard
        let action: SupervisorCardAction
        var id: String { "\(card.id):\(action.op)" }
    }

    private var isUITesting: Bool {
        ProcessInfo.processInfo.arguments.contains("--ui-testing")
    }

    private struct ThreadPresentation: Identifiable {
        let thread: FleetThread
        var question: FleetQuestion? = nil
        var card: SupervisorCard? = nil
        var id: String {
            thread.key + (question.map { "#\($0.id)" } ?? "") + (card.map { "@\($0.id)" } ?? "")
        }
    }

    private struct DirectThreadRoute: Identifiable, Hashable {
        let thread: FleetThread
        var id: String { thread.key }
        static func == (lhs: DirectThreadRoute, rhs: DirectThreadRoute) -> Bool {
            lhs.thread.key == rhs.thread.key
        }
        func hash(into hasher: inout Hasher) {
            hasher.combine(thread.key)
        }
    }

    private enum SupervisorSheet: String, Identifiable {
        case board, chatSettings, preferences, budget, conversations, codingWorkspace, importHistory, hosts, schedules, morningBrief, search, requests
        var id: String { rawValue }
    }

    @AppStorage(BusySendBehavior.defaultsKey) private var busySendPreference = BusySendBehavior.default.rawValue

    @State private var openThread: ThreadPresentation?
    @State private var activeChatThread: ActiveThreadPresentation?
    @State private var secretHandoffRequest: SecretHandoffRequest?
    @State private var projectsSegment: Int = 0
    /// "Review N questions" reached the shared action path: the walkthrough
    /// opens here instead of the action being sent.
    @State private var reviewItemsStart: QuestionWalkthroughStart?
    @State private var reviewDraftsVersion = 0
    @State private var deckAnswerRequest: NeedsYouAnswerComposerRequest?
    @State private var dismissedStepperCardIDs: Set<String> = []
    @State private var answeredQuestionsSummary: AnsweredQuestionsSummary?
    @State private var activeSheet: SupervisorSheet?
    @State private var budgetStatus: BudgetStatus?
    @State private var budgetBusy = false
    @State private var showingCustomBudgetPrompt = false
    @State private var customBudgetAmountText = "50"
    @State private var issued = 0
    @State private var applied = 0

    private var conversation: ChatConversation {
        model.conversations.selected(.supervisor)
    }

    private var cards: [SupervisorCard] {
        model.ownerDecisions
    }

    private var decisionItems: [SupervisorDecisionItem] {
        cards.map { card in
            SupervisorDecisionItem(
                id: card.id,
                project: SupervisorChannelGrouping.normalizeProject(
                    explicit: card.project,
                    repo: card.repo,
                    workspace: card.workspace
                ),
                subchannel: card.subchannel,
                headline: card.decisionHeadline ?? card.headline,
                kindLabel: card.kindLabel ?? "Needs you",
                risky: card.risky
            )
        }
    }

    private var hierarchyProjects: [FleetProjectGroup] {
        model.latestFleetHierarchy?.projects ?? []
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
        var out: [SupervisorSessionBrief] = (state?.snapshot?.threads ?? []).map { t in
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
                state: t.state ?? "idle"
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

    private var channelSummaries: [SupervisorChannelSummary] {
        let pinnedKeys = Set(
            hierarchyProjects
                .filter(\.pinned)
                .map { SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo).lowercased() }
                .filter { !$0.isEmpty && $0 != "general" }
        )
        let preferredNames = hierarchyProjects.map {
            SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo)
        }
        let displayMap = SupervisorChannelGrouping.canonicalProjectDisplayNames(
            preferred: preferredNames,
            items: decisionItems,
            sessions: sessionBriefs
        )
        var base = SupervisorChannelGrouping.projectChannels(
            from: decisionItems,
            sessions: sessionBriefs,
            pinnedProjects: pinnedKeys,
            preferredDisplayNames: preferredNames
        )
        var seen = Set(base.map { ch -> String in
            if case let .project(name) = ch.kind { return name.lowercased() }
            return ch.displayName.lowercased()
        })
        for proj in hierarchyProjects {
            let norm = SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo)
            let key = norm.lowercased()
            let totalSessions = proj.counts.total
            let isPinnedProject = proj.pinned || pinnedKeys.contains(key)
            let hasActivity = isPinnedProject || totalSessions > 0 || proj.counts.running > 0 || proj.needsYouCount > 0 || !proj.themes.isEmpty
            guard key != "general", hasActivity, seen.insert(key).inserted else { continue }
            let canonical = displayMap[key] ?? norm
            base.append(SupervisorChannelSummary(
                id: "project:\(key)",
                kind: .project(canonical),
                displayName: "# \(canonical)",
                waitingCount: proj.needsYouCount,
                runningCount: proj.counts.running,
                totalCount: totalSessions,
                isPinned: isPinnedProject
            ))
        }
        return base.sorted { lhs, rhs in
            if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
            if lhs.waitingCount != rhs.waitingCount { return lhs.waitingCount > rhs.waitingCount }
            if lhs.runningCount != rhs.runningCount { return lhs.runningCount > rhs.runningCount }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }
    }

    private var subchannelSummaries: [SupervisorSubchannelSummary] {
        guard let selectedProjectChannel else { return [] }
        var base = SupervisorChannelGrouping.subchannels(
            forProject: selectedProjectChannel,
            from: decisionItems,
            sessions: sessionBriefs
        )
        var seen = Set(base.map { $0.displayName.lowercased() })
        if let hProj = hierarchyProjects.first(where: {
            $0.name.caseInsensitiveCompare(selectedProjectChannel) == .orderedSame
                || SupervisorChannelGrouping.normalizeProject(explicit: $0.name, repo: $0.repo).caseInsensitiveCompare(selectedProjectChannel) == .orderedSame
        }) {
            for th in hProj.themes {
                guard th.name.caseInsensitiveCompare("General & Standalone") != .orderedSame,
                      th.name.caseInsensitiveCompare(selectedProjectChannel) != .orderedSame else { continue }
                let display = "/\(th.name)"
                guard seen.insert(display.lowercased()).inserted else { continue }
                base.append(SupervisorSubchannelSummary(
                    id: "subchannel:\(selectedProjectChannel.lowercased())/\(th.id.lowercased())",
                    project: selectedProjectChannel,
                    subchannel: "\(selectedProjectChannel)/\(th.name)",
                    displayName: display,
                    waitingCount: th.needsYouCount,
                    runningCount: th.counts.running,
                    totalCount: th.counts.total
                ))
            }
        }
        return base
    }

    private var availableLabels: [SupervisorBoardLabel] {
        Array(SupervisorBoardLabel.extract(from: cards.flatMap(\.labels))
            .filter { !["state", "agent", "pr"].contains($0.key) }.prefix(10))
    }

    private func normalizedSubLeaf(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        let clean = trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed
        let parts = clean.split(separator: "/").map(String.init)
        return parts.count > 1 ? parts.dropFirst().joined(separator: "/") : clean
    }

    /// FYIs and completions (needsYou false): listed apart in Needs You,
    /// never counted in it.
    private var updateCards: [SupervisorCard] {
        var seen = Set<String>()
        return (model.latestFleetState?.cards ?? []).filter {
            !$0.id.isEmpty
                && seen.insert($0.id).inserted
                && !SupervisorAttentionCounting.isActionable(needsYou: $0.needsYou)
                && !model.isCardTombstoned($0)
        }
    }

    private var displayedCards: [SupervisorCard] {
        cards.filter { card in
            if let selectedProjectChannel {
                let proj = SupervisorChannelGrouping.normalizeProject(
                    explicit: card.project,
                    repo: card.repo,
                    workspace: card.workspace
                )
                guard proj.caseInsensitiveCompare(selectedProjectChannel) == .orderedSame else {
                    return false
                }
            }
            if let selectedSubchannel, let targetSub = normalizedSubLeaf(selectedSubchannel) {
                guard let cardSub = normalizedSubLeaf(card.subchannel),
                      cardSub.caseInsensitiveCompare(targetSub) == .orderedSame else {
                    return false
                }
            }
            return SupervisorBoardLabel.matches(tags: card.labels, activeFilters: activeLabelFilters)
        }
    }

    private var workspaceNavigationTitle: String {
        if isUITesting {
            return navigationTitle
        }
        switch model.workspaceChannel {
        case .general:
            return "OpenAGI"
        default:
            return model.workspaceChannel.title
        }
    }

    private var clampedCardIndex: Int {
        deckFocus.index(in: displayedCards.map(\.id))
    }

    private var currentCard: SupervisorCard? {
        guard !displayedCards.isEmpty else { return nil }
        return displayedCards[clampedCardIndex]
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        // The supervisor watches coding agents, CI and builds on a Mac. The
        // agent on this iPhone has none of those to watch.
        if model.isOnPhone {
            NavigationStack {
                VStack(alignment: .leading, spacing: Theme.Spacing.x4) {
                    ScreenHeader(title: "Supervisor", host: model.hostLabel, ageMinutes: 0, refreshFailed: false)
                        .padding(.horizontal, -Theme.gutter)
                    Text("Supervisor watches the coding agents, pull requests and builds on your Mac.")
                        .font(Theme.Typography.body)
                        .foregroundStyle(Theme.ink)
                    Text("Connect a Mac in Settings to use it. Your agent on this iPhone keeps working either way.")
                        .font(Theme.Typography.secondary)
                        .foregroundStyle(Theme.muted)
                    Spacer()
                }
                .padding(.horizontal, Theme.gutter)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.canvas)
            }
        } else {
            duetNavigation
        }
    }

    private var duetNavigation: some View {
        NavigationStack(path: $navPath) {
            ZStack(alignment: .top) {
                workspaceMainContent
                if let toast = toastBanner {
                    toastOverlayView(toast)
                        .padding(.horizontal, 14)
                        .padding(.top, 8)
                        .zIndex(20)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.spring(duration: 0.25), value: toastBanner?.id)
            .toolbar {
                if !isUITesting && horizontalSizeClass == .compact {
                    ToolbarItem(placement: .principal) {
                        compactChannelMenuTitle
                    }
                }
                if !isUITesting && !isSidebarVisible {
                    // Only Projects lives on the leading edge, and only when
                    // the sidebar (which already lists Projects) is hidden. A
                    // leading group left holding just Requests was floated by
                    // the system under the composer on the Duo, so Requests
                    // now sits with the other trailing actions everywhere.
                    ToolbarItemGroup(placement: .topBarLeading) {
                        Button {
                            model.workspaceChannel = (model.workspaceChannel == .projects) ? .general : .projects
                        } label: {
                            Image(systemName: "folder")
                                .font(.system(size: Theme.iconSize, weight: .regular))
                                .foregroundStyle(model.workspaceChannel == .projects ? Theme.ink : Theme.muted)
                        }
                        .accessibilityLabel(model.workspaceChannel == .projects ? "Back to Supervisor" : "Projects")
                        .accessibilityIdentifier("supervisor-projects-toolbar-button")
                    }
                }
                // One home per destination: Requests, Conversations and
                // Sessions here; Board, Model and Settings in More; channels
                // in the chips / compact title menu; tasks in the Tasks tab.
                ToolbarItemGroup(placement: .primaryAction) {
                    if !isUITesting && horizontalSizeClass == .compact && !availableLabels.isEmpty {
                        compactLabelFilterMenu
                    }
                    if !isUITesting && horizontalSizeClass != .compact && !isSidebarVisible {
                        Button("Search", systemImage: "magnifyingglass") {
                            activeSheet = .search
                        }
                        .keyboardShortcut("k", modifiers: .command)
                        .accessibilityIdentifier("open-mobile-search")
                    }
                    if !isUITesting {
                        requestsToolbarButton
                    }
                    activeSessionsPill
                    Button("Conversations", systemImage: "text.bubble") {
                        if let onOpenConversations {
                            onOpenConversations()
                        } else {
                            browserThread = .supervisor
                            activeSheet = .conversations
                        }
                    }
                    .accessibilityIdentifier("chat-conversations")
                    overflowMenu
                }
            }
            .navigationDestination(for: DirectThreadRoute.self) { route in
                let liveThread = state?.snapshot?.threads.first(where: { $0.key == route.thread.key })
                    ?? model.latestFleetState?.snapshot?.threads.first(where: { $0.key == route.thread.key })
                    ?? route.thread
                FleetConversationView(
                    thread: liveThread,
                    fallbackSummary: liveThread.lastAgentText ?? route.thread.lastAgentText,
                    siblingThreads: state?.snapshot?.threads ?? model.latestFleetState?.snapshot?.threads ?? [],
                    onSelectSibling: { sibling in
                        openDirectConversation(sibling)
                    },
                    onShowDetails: {
                        openThread = ThreadPresentation(thread: liveThread)
                        actionNote = nil
                    }
                )
            }
            .navigationDestination(for: NeedsYouRoute.self) { route in
                let card = (cards + updateCards).first { $0.id == route.cardID }
                NeedsYouDetailView(
                    card: card,
                    isBusy: inFlightCardIDs.contains(route.cardID),
                    showsTitle: true,
                    actionCompleted: completedDecisionID == route.cardID,
                    onAct: { target, action in handleOrConfirmCardAction(target, action: action) },
                    onReplyInChat: { target in
                        focusCard(target.id)
                        conversation.requestComposerFocus()
                    },
                    onOpenContext: { target in openContext(for: target) },
                    onOpenAgentChat: { target in openAgentChat(for: target) }
                )
            }
            .navigationDestination(for: CodingChatRoute.self) { route in
                CodingChatDetailView(initialChat: route.chat, targetEventId: route.targetEventId)
            }
        }
        .task(id: model.fleetGeneration) { await refresh() }
        // A Live Activity, notification or Shortcut asks for a session (or
        // just the overview): close whatever sheet is up, then open the
        // requested context through the same path as a notification tap.
        .onChange(of: PushRouter.shared.dismissesSheets, initial: true) { _, dismiss in
            guard dismiss else { return }
            applyRequestedContextOpen(cardID: model.requestedOpenContextCardID, threadKey: model.requestedOpenThreadKey)
        }
        .onChange(of: model.requestedFocusCardID, initial: true) { _, cardID in
            applyRequestedFocus(cardID)
        }
        .onChange(of: model.requestedOpenContextCardID, initial: true) { _, cardID in
            applyRequestedContextOpen(cardID: cardID, threadKey: model.requestedOpenThreadKey)
        }
        .onChange(of: model.requestedOpenThreadKey, initial: true) { _, threadKey in
            if model.requestedOpenContextCardID == nil {
                applyRequestedContextOpen(cardID: nil, threadKey: threadKey)
            }
        }
        .onChange(of: model.workspaceChannel, initial: true) { _, channel in
            applyWorkspaceChannelSelection(channel)
            if channel == .sessions && horizontalSizeClass != .compact {
                onCollapseSidebar?()
            }
        }
        .onChange(of: model.requestedDirectConversationThreadKey, initial: true) { _, threadKey in
            guard let threadKey, !threadKey.isEmpty else { return }
            model.requestedDirectConversationThreadKey = nil
            let resolved = resolveDirectThread(forKey: threadKey)
            if activeSheet != nil {
                activeSheet = nil
            }
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(220))
                openDirectConversation(resolved)
            }
        }
        .onChange(of: model.requestedScrollToServerMessageID, initial: true) { _, serverID in
            guard let serverID, !serverID.isEmpty else { return }
            model.requestedScrollToServerMessageID = nil
            jumpToSupervisorMessage(serverID: serverID)
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(state?.running == true ? 5 : 25))
                if Task.isCancelled { break }
                await refresh()
            }
        }
        .onChange(of: displayedCards.map(\.id)) { previous, _ in
            reconcileFocus(previousIDs: previous)
        }
        .onAppear {
            if state == nil, let cached = model.latestFleetState {
                state = cached
            }
            restoreFocusIfNeeded()
        }
        // Another Supervisor conversation was picked (this view stays): its
        // own saved target, never the previous conversation's.
        .onChange(of: conversation.identity) { _, _ in
            didRestoreFocus = false
            restoreFocusIfNeeded()
        }
        .onChange(of: conversation.isSending) { _, sending in
            if !sending { Task { await refresh() } }
        }
        .sheet(item: $openThread) { opened in
            let thread = state?.snapshot?.threads.first(where: { $0.key == opened.thread.key }) ?? opened.thread
            let question = opened.question
                ?? opened.card?.questionId.flatMap { qid in state?.questions.first(where: { $0.id == qid }) }
                ?? state?.questions.first(where: {
                    $0.threadKey == thread.key || ($0.threadKeys ?? []).contains(thread.key)
                })
            let card = cards.first(where: { $0.id == opened.card?.id }) ?? opened.card ?? cards.first(where: {
                $0.id == opened.card?.id
                    || ($0.questionId != nil && $0.questionId == question?.id)
                    || $0.threadKey == thread.key
                    || $0.threadKeys.contains(thread.key)
            })
            let isOpenQuestion = question.map { q in state?.questions.contains(where: { $0.id == q.id }) == true } ?? false
            let isOpenCard = card.map { c in cards.contains(where: { $0.id == c.id }) } ?? false
            ThreadDetailSheet(
                thread: thread,
                proposed: state?.mode == FleetMode.propose.rawValue
                    ? SupervisorFormat.proposed(for: thread, in: state?.actions ?? []) : [],
                busyActionID: busyActionID,
                actionNote: actionNoteThread == thread.key ? actionNote : nil,
                onSend: { action in Task { await send(action) } },
                question: question,
                questionIsOpen: isOpenQuestion || isOpenCard,
                questionBusy: busyQuestionID != nil || busyCardID != nil,
                questionNote: (question?.id ?? card?.questionId ?? card?.id).flatMap { id in questionNote?.id == id ? questionNote?.note : nil },
                onAnswer: { answer in
                    if let question {
                        Task { await decide(question, answer: answer) }
                    } else if let card {
                        Task { await act(card, action: SupervisorCardAction(op: "answer", label: answer, value: answer)) }
                    }
                },
                onCustomAnswer: { answer in
                    if let card {
                        Task { await act(card, action: SupervisorCardAction(op: "reply", label: answer, value: answer)) }
                    } else if let question {
                        Task { await replyToQuestion(question, text: answer) }
                    }
                },
                onDefer: {
                    if let card {
                        Task { await act(card, action: CardFollowUp.later) }
                    } else if let question {
                        Task { await decide(question, answer: nil) }
                    }
                },
                // Clears a notice (completion, error) or, from the archive
                // dialog, the notification; both are already explicit.
                onDismiss: {
                    if let card {
                        Task { await act(card, action: SupervisorCardAction(op: "dismiss", label: "Done", value: "dismiss")) }
                    } else if let question {
                        Task { await decide(question, answer: nil) }
                    }
                },
                card: card,
                onCardPrimary: { targetCard, action in
                    handleOrConfirmCardAction(targetCard, action: action)
                },
                onCardConfirmedArchive: { targetCard, action in
                    Task { await act(targetCard, action: action, confirmed: true) }
                },
                onCardReply: { targetCard, text, attachments in
                    await act(targetCard, action: SupervisorCardAction(op: "reply", label: "Reply", value: text), images: attachments)
                },
                onAskSupervisor: showsInlineChat ? { askSupervisor(about: thread, card: card) } : nil
            )
        }
        .sheet(item: $secretHandoffRequest) { req in
            SecretHandoffSheet(
                client: model.client,
                threads: state?.snapshot?.threads ?? model.latestFleetState?.snapshot?.threads ?? [],
                initialThreadKey: req.threadKey,
                initialEnvName: req.envName
            )
        }
        .sheet(item: $activeChatThread) { opened in
            ChatThreadSheet(
                presentation: opened,
                conversation: conversation,
                liveFleetThreads: state?.snapshot?.threads ?? model.latestFleetState?.snapshot?.threads ?? [],
                onOpenAgentThread: { thread in openDirectConversation(thread) },
                onReplyToAgent: { ref in replyToDispatchedAgent(ref) },
                onSendSecret: { tk, env in
                    secretHandoffRequest = SecretHandoffRequest(threadKey: tk, envName: env)
                },
                onDismiss: { activeChatThread = nil }
            )
            .environment(model)
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .search:
                MobileSearchSheet()
                    .environment(model)
            case .requests:
                OwnerRequestsSheet(
                    onOpenThread: { threadKey in
                        activeSheet = nil
                        let resolved = resolveDirectThread(forKey: threadKey)
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(200))
                            openDirectConversation(resolved)
                        }
                    },
                    onOpenRequestThread: { req in
                        activeSheet = nil
                        if let rootID = req.effectiveThreadRootId {
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(180))
                                activeChatThread = ActiveThreadPresentation(id: rootID, title: req.summary, request: req)
                            }
                        } else {
                            jumpToSupervisorMessage(serverID: req.messageId)
                        }
                    },
                    onReplyToRequest: { req, text in
                        let supervisorConv = model.conversations.selected(.supervisor)
                        let rootID = req.effectiveThreadRootId
                        Task { @MainActor in
                            await supervisorConv.send(
                                text,
                                replyToMessageId: req.messageId ?? rootID,
                                threadRootId: rootID,
                                inThreadOnly: false
                            )
                        }
                    },
                    onJumpInSupervisor: { messageID in
                        activeSheet = nil
                        jumpToSupervisorMessage(serverID: messageID)
                    },
                    onSendToSupervisor: { prompt in
                        let supervisorConv = model.conversations.selected(.supervisor)
                        Task { @MainActor in
                            await supervisorConv.send(prompt)
                        }
                    }
                )
                .environment(model)
            case .board:
                ActiveSessionsSheet(
                    state: state,
                    initialMode: .themes,
                    scanning: scanning || state?.running == true,
                    isLoadingState: state == nil && loadError == nil,
                    loadErrorMessage: loadError.map { SupervisorFormat.errorCopy($0).headline },
                    onScan: { Task { await scan() } },
                    onRetryRefresh: { Task { await refresh() } },
                    onAcceptState: { fresh in accept(nextSequence(), fresh) },
                    onSelectThread: { thread in
                        activeSheet = nil
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(200))
                            openThread = ThreadPresentation(thread: thread)
                            actionNote = nil
                        }
                    },
                    onOpenConversation: { thread in
                        activeSheet = nil
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(200))
                            openDirectConversation(thread)
                        }
                    }
                )
            case .chatSettings:
                chatSettingsSheet
                    .presentationDetents([.height(510), .large])
                    .presentationDragIndicator(.visible)
            case .preferences:
                SupervisorPreferencesSheet(
                    preferences: state?.preferences ?? SupervisorPreferences(),
                    autonomy: state?.autonomy,
                    onUpdate: { cadence, mergePolicy, autoApprove, allowAdminMerge, defaultNudges, vetoSlice, vetoActionID, defaultAgentLocation in
                        await updatePreferences(cadence: cadence, mergePolicy: mergePolicy,
                                                autoApprove: autoApprove,
                                                allowAdminMergeOnOwnerApproval: allowAdminMerge,
                                                defaultPermittedNudges: defaultNudges,
                                                vetoSlice: vetoSlice, vetoActionID: vetoActionID,
                                                defaultAgentLocation: defaultAgentLocation)
                    }
                )
            case .budget:
                NavigationStack {
                    BudgetSettingsView()
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { activeSheet = nil } } }
                }
            case .conversations:
                NavigationStack {
                    ConversationBrowser(thread: $browserThread) { message in
                        selectedMessage = message
                        activeSheet = nil
                        if browserThread == .agent {
                            model.selectedTab = .chat
                        }
                    }
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { activeSheet = nil } } }
                }
            case .codingWorkspace:
                NavigationStack {
                    CodingProjectsView()
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { activeSheet = nil } } }
                }
            case .importHistory:
                NavigationStack {
                    CodingImportSheet {
                        activeSheet = nil
                    }
                }
            case .hosts:
                ServerDiscoverySheet(server: model.credentials.server) { _ in
                    activeSheet = nil
                }
            case .morningBrief:
                NavigationStack {
                    MorningBriefSheet(client: model.client)
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { activeSheet = nil } } }
                }
            case .schedules:
                NavigationStack {
                    ScheduledJobsView()
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { activeSheet = nil } } }
                }
            }
        }
        .alert("Turn on Auto?", isPresented: $confirmAuto) {
            Button("Turn on Auto") { Task { await setMode(.auto) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("In Auto the supervisor sends preset nudges to your agents by itself, a few per scan, without asking first. Observe and Propose never send on their own.")
        }
        .alert("Add extra budget for today", isPresented: $showingCustomBudgetPrompt) {
            TextField("Amount in USD (e.g. 50)", text: $customBudgetAmountText)
                .keyboardType(.decimalPad)
            Button("Add today") {
                let cleaned = customBudgetAmountText
                    .replacingOccurrences(of: "$", with: "")
                    .replacingOccurrences(of: "+", with: "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if let amount = Double(cleaned), amount >= 0.5, amount <= 10000 {
                    Task { await quickTopUpBudget(amount: amount) }
                } else {
                    showToast("Enter an amount between $0.50 and $10,000.", isError: true)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Adds immediate headroom for today without permanently changing tomorrow's daily cap.")
        }
        .confirmationDialog(
            "Archive coding chat in Paseo?",
            isPresented: Binding(
                get: { pendingArchiveConfirmation != nil },
                set: { if !$0 { pendingArchiveConfirmation = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingArchiveConfirmation
        ) { req in
            Button("Archive Chat in Paseo", role: .destructive) {
                pendingArchiveConfirmation = nil
                Task { await act(req.card, action: req.action, confirmed: true) }
            }
            Button("Just Dismiss Notification") {
                pendingArchiveConfirmation = nil
                Task {
                    await act(req.card, action: SupervisorCardAction(op: "dismiss", label: "Dismiss", value: "dismiss"))
                }
            }
            Button("Cancel", role: .cancel) {
                pendingArchiveConfirmation = nil
            }
        } message: { req in
            let chatTitle = req.card.sessionTitle ?? req.card.headline
            Text("Archiving hides “\(chatTitle)” from your active Paseo coding sessions. To only clear this notification message, choose Just Dismiss Notification.")
        }
        .confirmationDialog(
            "Dismiss this decision?",
            isPresented: Binding(
                get: { pendingDismissCard != nil },
                set: { if !$0 { pendingDismissCard = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingDismissCard
        ) { card in
            Button("Dismiss", role: .destructive) {
                pendingDismissCard = nil
                Task { await act(card, action: CardFollowUp.dismiss, confirmed: true) }
            }
            .accessibilityIdentifier("supervisor-confirm-dismiss")
            Button("Later") {
                pendingDismissCard = nil
                Task { await act(card, action: CardFollowUp.later) }
            }
            Button("Cancel", role: .cancel) {
                pendingDismissCard = nil
            }
        } message: { _ in
            Text("It leaves Needs You for good and no answer is sent. Later brings it back in a few hours instead.")
        }
        // The keyboard can move the deck into a scrolling accessory on Duo.
        // Keep both editors on the stable parent so that doesn't dismiss them.
        .sheet(item: $deckAnswerRequest) { request in
            NeedsYouAnswerComposerSheet(
                request: request,
                isBusy: (busyCardID ?? busyQuestionID) == request.card.id,
                onSend: { answer in
                    deckAnswerRequest = nil
                    handleOrConfirmCardAction(request.card, action: SupervisorCardAction(op: "reply", label: answer, value: answer))
                },
                onCancel: { deckAnswerRequest = nil }
            )
        }
        .sheet(item: $reviewItemsStart, onDismiss: { reviewDraftsVersion += 1 }) { start in
            QuestionWalkthroughSheet(card: start.card, startItemID: start.itemID,
                                     liveItems: (cards + updateCards).first { $0.id == start.card.id }?.questionItems)
        }
        .sheet(isPresented: $showingReviewSheet) {
            reviewDockSheet
        }
        // Item answers sent from any walkthrough or list come back here, so
        // the deck, the decision screen and the Thread sheet update at once.
        .environment(\.questionItemsResultHandler, QuestionItemsResultHandler { result in
            acceptQuestionItemsResult(result)
        })
    }

    private func acceptQuestionItemsResult(_ result: FleetCardActResult) {
        if let fresh = result.state {
            accept(nextSequence(), fresh)
        } else {
            Task { await refresh() }
        }
    }

    @ViewBuilder
    private var workspaceMainContent: some View {
        switch model.workspaceChannel {
        case .general, .project, .subchannel:
            ChatConversationView(
                conversation: conversation,
                title: workspaceNavigationTitle,
                scrollToMessageID: selectedMessage ?? externalScrollToMessageID,
                placeholder: focusedPlaceholder,
                emptyDetail: "One OpenAGI supervisor across your coding agents. Review decisions, route a bug, or ask about any repo.",
                topAccessory: { focused, pane, scrolledAway in
                    AnyView(topBannerStack(composerFocused: focused, shortAndWide: pane.width >= 580 && pane.height < 460, scrolledAway: scrolledAway))
                },
                hostShowsUnreachable: hostUnreachable,
                composerAccessory: { focused, pulse, pane in AnyView(deckAccessory(composerFocused: focused, pulse: pulse, paneSize: pane)) },
                modelButton: composerModelButton,
                onHistorySelectionConsumed: {
                    selectedMessage = nil
                    onExternalScrollConsumed()
                },
                onOpenAgentThread: { thread in
                    openDirectConversation(thread)
                },
                onReplyToAgent: { ref in
                    replyToDispatchedAgent(ref)
                },
                onOpenThreadPresentation: { presentation in
                    activeChatThread = presentation
                }
            )
            .id(conversation.identity)
        case .needsYou:
            VStack(spacing: 0) {
                topBannerStack(composerFocused: false, compactForNeedsYou: true)
                Divider()
                BoardNeedsYouStage(
                    cards: cards,
                    updates: updateCards,
                    inFlightCardIDs: inFlightCardIDs,
                    scanning: scanning || state?.running == true,
                    greenMergeableCount: greenMergeableCount,
                    onScan: { Task { await scan() } },
                    onMergeGreen: { Task { await batchAct(op: "merge_green", filter: "green_prs") } },
                    onOpenContext: { card in openContext(for: card) },
                    onOpenAgentChat: { card in openAgentChat(for: card) },
                    onReplyInChat: { card in
                        // The chosen card stays the target after the next
                        // refresh, wherever it sits in the deck.
                        focusCard(card.id)
                        conversation.requestComposerFocus()
                    },
                    onAct: { card, action in
                        handleOrConfirmCardAction(card, action: action)
                    },
                    onBackToGeneral: {
                        model.workspaceChannel = .general
                    }
                )
            }
            .background(Theme.canvas)
            .navigationTitle(workspaceNavigationTitle)
            .navigationBarTitleDisplayMode(.inline)
        case .tasks, .sessions, .activity:
            let mappedMode: BoardBrowseMode = {
                switch model.workspaceChannel {
                case .tasks: return .tasks
                case .sessions: return .sessions
                case .activity: return .activity
                default: return .themes
                }
            }()
            ActiveSessionsSheet(
                state: state,
                initialMode: mappedMode,
                embeddedInWorkspace: true,
                scanning: scanning || state?.running == true,
                onScan: { Task { await scan() } },
                onAcceptState: { fresh in accept(nextSequence(), fresh) },
                onSelectThread: { thread in
                    openThread = ThreadPresentation(thread: thread)
                    actionNote = nil
                },
                onOpenConversation: { thread in
                    openDirectConversation(thread)
                }
            )
            .background(Theme.canvas)
            .navigationTitle(workspaceNavigationTitle)
            .navigationBarTitleDisplayMode(.inline)
        case .projects:
            VStack(spacing: 0) {
                Picker("Projects view", selection: $projectsSegment) {
                    Text("Status Board").tag(0)
                    Text("Themes").tag(1)
                    Text("Archive").tag(2)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Theme.surface)
                Rectangle()
                    .fill(Theme.edge)
                    .frame(height: Theme.hairlineWidth)
                if projectsSegment == 0 {
                    ProjectsStatusBoardView(
                        embedded: true,
                        onSelectProject: { projectName in
                            model.workspaceChannel = .project(projectName)
                        },
                        onOpenNeedsYou: { questionID, threadKey in
                            if let questionID, !questionID.isEmpty {
                                model.requestedFocusCardID = questionID
                            }
                            if let threadKey, !threadKey.isEmpty {
                                model.requestedOpenThreadKey = threadKey
                            }
                            model.workspaceChannel = .needsYou
                        },
                        onOpenThread: { threadKey in
                            let resolved = resolveDirectThread(forKey: threadKey)
                            openDirectConversation(resolved)
                        }
                    )
                } else if projectsSegment == 1 {
                    ActiveSessionsSheet(
                        state: state ?? model.latestFleetState,
                        initialMode: .themes,
                        embeddedInWorkspace: true,
                        scanning: scanning || state?.running == true,
                        isLoadingState: state == nil && model.latestFleetState == nil && loadError == nil,
                        loadErrorMessage: loadError.map { SupervisorFormat.errorCopy($0).headline },
                        onScan: { Task { await scan() } },
                        onRetryRefresh: { Task { await refresh() } },
                        onAcceptState: { fresh in accept(nextSequence(), fresh) },
                        onSelectThread: { thread in
                            openThread = ThreadPresentation(thread: thread)
                            actionNote = nil
                        },
                        onOpenConversation: { thread in
                            openDirectConversation(thread)
                        }
                    )
                    .onAppear {
                        if state == nil, let cached = model.latestFleetState {
                            state = cached
                        }
                        if state == nil || model.latestFleetHierarchy == nil {
                            Task { await refresh() }
                        }
                    }
                } else {
                    CodingProjectsView(embedded: true)
                }
            }
            .background(Theme.canvas)
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    private func toastOverlayView(_ toast: SupervisorToast) -> some View {
        HStack(spacing: 8) {
            Image(systemName: toast.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(toast.isError ? Theme.alert : Color.green)
            Text(toast.text)
                .font(.footnote.weight(.medium))
                .foregroundStyle(Theme.ink)
                .lineLimit(2)
            Spacer(minLength: 4)
            if let undoKey = toast.undoThreadKey {
                Button("Undo") {
                    toastDismissTask?.cancel()
                    toastBanner = nil
                    Task { await undoArchiveSession(threadKey: undoKey) }
                }
                .font(.footnote.weight(.bold))
                .foregroundStyle(Theme.live)
                .buttonStyle(.plain)
            }
            Button {
                toastDismissTask?.cancel()
                toastBanner = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close notice")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: 520)
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder((toast.isError ? Theme.alert : Color.green).opacity(0.45), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.14), radius: 10, y: 4)
        .accessibilityIdentifier("supervisor-toast-banner")
    }

    private func showToast(_ text: String, isError: Bool = false, undoThreadKey: String? = nil) {
        toastDismissTask?.cancel()
        let next = SupervisorToast(text: text, isError: isError, undoThreadKey: undoThreadKey)
        toastBanner = next
        let duration = undoThreadKey != nil ? 7.0 : (isError ? 5.0 : 3.5)
        toastDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(duration))
            guard !Task.isCancelled, toastBanner?.id == next.id else { return }
            toastBanner = nil
        }
    }

    private func handleOrConfirmCardAction(_ card: SupervisorCard, action: SupervisorCardAction) {
        let lowerOp = action.op.lowercased()
        let lowerVal = (action.value ?? "").lowercased()
        if DecisionContract.walkthroughOps.contains(lowerOp) {
            // Opens the questions one at a time; nothing is sent.
            if card.hasQuestionWalkthrough { reviewItemsStart = QuestionWalkthroughStart(card: card) }
            return
        }
        if lowerOp == "open_chat" || lowerVal == "open thread" {
            openContext(for: card)
            return
        }
        if CardFollowUp.isLater(action) {
            // Later is a snooze, never confirmed, and never sent as a dismiss.
            Task { await act(card, action: CardFollowUp.later) }
            return
        }
        if CardFollowUp.isDismiss(action) && !CardFollowUp.isNotice(card) {
            pendingDismissCard = card
            return
        }
        if action.destructive && (lowerOp == "archive_session" || lowerVal == "archive" || action.label.lowercased().contains("archive")) {
            pendingArchiveConfirmation = ArchiveConfirmationRequest(card: card, action: action)
            return
        }
        if lowerOp == "archive_session" || lowerVal == "archive" {
            pendingArchiveConfirmation = ArchiveConfirmationRequest(
                card: card,
                action: SupervisorCardAction(op: "archive_session", label: action.label, value: "archive_session", destructive: true)
            )
            return
        }
        Task { await act(card, action: action) }
    }

    private func undoArchiveSession(threadKey: String) async {
        do {
            let res = try await model.client.fleetUnarchiveThread(key: threadKey)
            if let fresh = res.state {
                accept(nextSequence(), fresh)
            } else {
                await refresh()
            }
            showToast("Restored coding chat in Paseo ✓")
        } catch let error as DaemonError {
            showToast(SupervisorFormat.failureNote(error).text, isError: true)
        } catch {
            showToast("Couldn't restore coding chat in Paseo.", isError: true)
        }
    }

    private func applyWorkspaceChannelSelection(_ channel: iOSWorkspaceChannel) {
        if !navPath.isEmpty {
            navPath = NavigationPath()
        }
        switch channel {
        case .general:
            selectedProjectChannel = nil
            selectedSubchannel = nil
        case .project(let name):
            selectedProjectChannel = name
            selectedSubchannel = nil
        case .subchannel(let project, let sub):
            selectedProjectChannel = project
            selectedSubchannel = sub
        case .needsYou, .projects, .tasks, .sessions, .activity:
            break
        }
    }

    private func openDirectConversation(_ thread: FleetThread) {
        navPath = NavigationPath([DirectThreadRoute(thread: thread)])
        actionNote = nil
    }

    private func openAgentChat(for card: SupervisorCard) {
        guard let key = card.threadKey ?? card.threadKeys.first, !key.isEmpty else {
            openContext(for: card)
            return
        }
        var resolved = resolveDirectThread(forKey: key)
        if resolved.title == nil || resolved.title?.isEmpty == true {
            resolved = FleetThread(
                key: resolved.key,
                title: card.decisionHeadline ?? card.headline,
                workspace: resolved.workspace ?? card.workspace ?? card.project,
                repo: resolved.repo ?? card.repo,
                state: resolved.state,
                pr: resolved.pr,
                lastAgentText: resolved.lastAgentText ?? card.agentSummary ?? card.summary,
                live: resolved.live
            )
        }
        openThread = nil
        activeSheet = nil
        openDirectConversation(resolved)
    }

    private func resolveDirectThread(forKey key: String) -> FleetThread {
        let preview = (model.requestedDirectConversationPreview?.key == key) ? model.requestedDirectConversationPreview : nil
        if preview != nil {
            model.requestedDirectConversationPreview = nil
        }
        let existing = state?.snapshot?.threads.first(where: { $0.key == key })
            ?? model.latestFleetState?.snapshot?.threads.first(where: { $0.key == key })
        if let existing {
            if (existing.lastAgentText ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               let snippet = preview?.snippet, !snippet.isEmpty {
                return FleetThread(
                    key: existing.key,
                    title: existing.title ?? preview?.title,
                    workspace: existing.workspace ?? preview?.project,
                    repo: existing.repo,
                    branch: existing.branch,
                    state: existing.state,
                    pr: existing.pr,
                    lastAgentText: snippet,
                    live: existing.live
                )
            }
            return existing
        }
        if let hierarchy = model.latestFleetHierarchy {
            for proj in hierarchy.projects {
                for th in proj.themes {
                    if let item = th.sessions.first(where: { $0.key == key }) {
                        return FleetThread(
                            key: item.key,
                            title: item.title ?? preview?.title,
                            workspace: proj.name,
                            repo: proj.repo,
                            state: item.state,
                            pr: item.prRefs.first.map { FleetPR(ref: $0) },
                            lastAgentText: preview?.snippet,
                            live: item.state == "running"
                        )
                    }
                }
            }
        }
        return FleetThread(
            key: key,
            title: preview?.title,
            workspace: preview?.project,
            lastAgentText: preview?.snippet
        )
    }

    private var focusedPlaceholder: String {
        switch recipient.kind {
        case .general: return "Ask Supervisor…"
        case .card: return "Discuss decision…"
        case .thread: return "Ask about thread…"
        }
    }

    // Who gets the next message and what it is about, for the composer.
    private var recipient: SupervisorRecipient {
        deckFocus.recipient(
            cardTitle: { id in
                cards.first(where: { $0.id == id }).map { $0.decisionHeadline ?? $0.headline }
            },
            threadTitle: { key in
                state?.snapshot?.threads.first(where: { $0.key == key }).map(SupervisorFormat.name)
                    ?? dispatchedAgentTitle(forKey: key)
            }
        )
    }

    private var droppedCardTitle: String? {
        guard let id = deckFocus.droppedCardID else { return nil }
        return droppedTitles[id] ?? "That decision"
    }

    // The reply target the conversation last kept (it survives relaunch);
    // read once per view so the deck opens on the card being discussed.
    private func restoreFocusIfNeeded() {
        guard !didRestoreFocus else { return }
        didRestoreFocus = true
        deckFocus = SupervisorComposerFocus(selectedCardID: conversation.selectedCardID,
                                            focusedCardID: conversation.focusedCardID,
                                            focusedThreadKey: conversation.focusedThreadKey)
        if state != nil { reconcileFocus(previousIDs: []) }
    }

    // A fresh card list: keep the target by id, drop it if it closed.
    private func reconcileFocus(previousIDs: [String]) {
        guard state != nil else { return }
        restoreFocusIfNeeded()
        // Titles of open cards, so a card that closes can still be named.
        var titles = Dictionary(cards.map { ($0.id, $0.decisionHeadline ?? $0.headline) }, uniquingKeysWith: { first, _ in first })
        if let dropped = deckFocus.droppedCardID, let title = droppedTitles[dropped] { titles[dropped] = title }
        if let focused = deckFocus.focusedCardID, let title = droppedTitles[focused], titles[focused] == nil { titles[focused] = title }
        droppedTitles = titles
        let liveThreadKeys: Set<String>? = state?.snapshot.map { snapshot in
            var keys = Set(snapshot.threads.map(\.key))
            for message in conversation.messages {
                for ref in message.dispatchedAgents ?? [] {
                    keys.insert(ref.threadKey)
                }
            }
            return keys
        }
        deckFocus.reconcile(liveIDs: displayedCards.map(\.id), previousIDs: previousIDs,
                            openIDs: Set(cards.map(\.id)),
                            liveThreadKeys: liveThreadKeys)
        applyFocus()
    }

    // Owner actions and refreshes change `deckFocus`; this hands the result
    // to the conversation, which sends it and keeps it across relaunch.
    private func applyFocus() {
        conversation.focusedCardID = deckFocus.focusedCardID
        conversation.focusedThreadKey = deckFocus.focusedThreadKey
        conversation.selectedCardID = deckFocus.selectedCardID
    }

    private func focusCard(_ id: String) {
        if !navPath.isEmpty {
            navPath = NavigationPath()
        }
        model.workspaceChannel = .general
        selectedProjectChannel = nil
        selectedSubchannel = nil
        isDeckExpanded = true
        deckFocus.focus(cardID: id)
        applyFocus()
    }

    // Ask Supervisor from a coding thread: its open card when it has one,
    // otherwise the thread itself. The chat opens with the composer ready.
    private func askSupervisor(about thread: FleetThread, card: SupervisorCard?) {
        if !navPath.isEmpty {
            navPath = NavigationPath()
        }
        openThread = nil
        activeSheet = nil
        if let card, cards.contains(where: { $0.id == card.id }) {
            focusCard(card.id)
        } else {
            model.workspaceChannel = .general
            deckFocus.focus(threadKey: thread.key)
            applyFocus()
        }
        conversation.requestComposerFocus()
    }

    private func dispatchedAgentTitle(forKey key: String) -> String? {
        if let saved = dispatchedAgentTitles[key], !saved.isEmpty { return saved }
        for message in conversation.messages.reversed() {
            if let ref = message.dispatchedAgents?.first(where: { $0.threadKey == key }),
               let title = ref.title?.trimmingCharacters(in: .whitespacesAndNewlines),
               !title.isEmpty {
                return title
            }
        }
        return nil
    }

    private func replyToDispatchedAgent(_ ref: DispatchedAgentRef) {
        if !navPath.isEmpty {
            navPath = NavigationPath()
        }
        if let title = ref.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            dispatchedAgentTitles[ref.threadKey] = title
        }
        if !navPath.isEmpty {
            navPath = NavigationPath()
        }
        openThread = nil
        activeSheet = nil
        model.workspaceChannel = .general
        deckFocus.focus(threadKey: ref.threadKey)
        applyFocus()
        conversation.requestComposerFocus()
    }

    // MARK: - Toolbar

    private var requestsToolbarButton: some View {
        let openCount = OwnerRequestBadgeCount.open(model.latestFleetRequests?.requests ?? [], windowRaw: requestsWindowRaw)
        return Button {
            activeSheet = .requests
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "checklist")
                    .font(.system(size: Theme.iconSize, weight: .regular))
                if openCount > 0 {
                    Text("\(openCount)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                }
            }
            .foregroundStyle(openCount > 0 ? Theme.caution : Theme.muted)
        }
        .accessibilityLabel(openCount > 0 ? "Requests, \(openCount) open" : "Requests")
        .accessibilityIdentifier("supervisor-requests-toolbar-button")
    }

    private var activeSessionsPill: some View {
        let label = state.map(SupervisorFormat.activePill) ?? (loadError != nil ? "Offline" : "Loading…")
        let isLive = (state?.running == true) || scanning || (state?.activeSummary?.running ?? 0) > 0
        return Button {
            model.workspaceChannel = (model.workspaceChannel == .sessions) ? .general : .sessions
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(lastLoadFailed ? Theme.alert : (isLive ? Color.green : Theme.muted))
                    .frame(width: 7, height: 7)
                // It opens Sessions, so it reads as navigation, not status.
                if horizontalSizeClass == .compact {
                    Image(systemName: "terminal")
                        .font(.system(size: Theme.iconSize, weight: .medium))
                } else {
                    Text(isSidebarVisible ? label : "Sessions · \(label)")
                        .font(Theme.Typography.caption.weight(.medium))
                        .lineLimit(1)
                }
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .accessibilityLabel("Sessions, \(label)")
        .accessibilityHint("Opens your coding sessions")
        .accessibilityIdentifier("supervisor-active-sessions-pill")
    }

    private var greenMergeableCount: Int {
        cards.filter { c in
            guard c.prRef != nil, c.kind == "merge_ready" || c.kind == "pr_ready" else { return false }
            guard c.primaryAction?.op == "merge", c.primaryAction?.label == "Merge PR" else { return false }
            let ci = (c.ciState ?? "").uppercased()
            if ["FAILURE", "ERROR", "PENDING", "IN_PROGRESS"].contains(ci) { return false }
            if (c.mergeState ?? "").uppercased() == "DIRTY" { return false }
            return true
        }.count
    }

    private var routineQuestionCount: Int {
        cards.filter { c in
            c.kind != "merge_ready" && c.kind != "pr_ready" && c.kind != "ci_failed"
        }.count
    }

    private var overflowMenu: some View {
        Menu {
            if !isUITesting && horizontalSizeClass == .compact {
                Button("Search", systemImage: "magnifyingglass") { activeSheet = .search }
                    .keyboardShortcut("k", modifiers: .command)
                    .accessibilityIdentifier("open-mobile-search")
            }
            let isScanning = scanning || state?.running == true
            Button(isScanning ? "Scanning…" : "Scan now", systemImage: "arrow.clockwise") {
                Task { await scan() }
            }
            .disabled(isScanning)

            Button("Chat settings", systemImage: "gearshape") {
                activeSheet = .chatSettings
            }
            .accessibilityIdentifier("supervisor-chat-settings")

            if greenMergeableCount > 0 {
                Button("Merge green PRs (\(greenMergeableCount))", systemImage: "arrow.triangle.merge") {
                    Task { await batchAct(op: "merge_green", filter: "green_prs") }
                }
                .disabled(batchBusy || busyCardID != nil)
            }

            if routineQuestionCount >= 2 {
                Button("Later all questions (\(routineQuestionCount))", systemImage: "clock") {
                    Task { await batchAct(op: "defer", filter: "questions") }
                }
                .disabled(batchBusy || busyCardID != nil)
            }

            Button("Projects", systemImage: "folder") {
                activeSheet = .codingWorkspace
            }
            .accessibilityIdentifier("supervisor-coding-projects-button")

            Button("Import / Migrate", systemImage: "square.and.arrow.down") {
                activeSheet = .importHistory
            }
            .accessibilityIdentifier("supervisor-import-button")

            Button("Hosts", systemImage: "server.rack") {
                activeSheet = .hosts
            }
            .accessibilityIdentifier("supervisor-hosts-button")

            Button("Morning Brief", systemImage: "sunrise") { activeSheet = .morningBrief }
                .accessibilityIdentifier("supervisor-morning-brief-button")
            Button("Schedules", systemImage: "calendar.badge.clock") {
                activeSheet = .schedules
            }
            .accessibilityIdentifier("supervisor-schedules-button")

            Button("Board", systemImage: "square.grid.2x2") {
                activeSheet = .board
            }
            .accessibilityIdentifier("supervisor-board-button")

            Button("Preferences", systemImage: "slider.horizontal.3") {
                activeSheet = .preferences
            }
            .accessibilityIdentifier("supervisor-preferences-button")

            Button("Budget", systemImage: "dollarsign.circle") {
                activeSheet = .budget
            }
            .accessibilityIdentifier("supervisor-budget-button")

            if let state {
                let chatAutoApprove = state.preferences?.autoApprove ?? true
                let modeLabel = FleetMode(rawValue: state.mode ?? "").map(SupervisorFormat.modeLabel) ?? "Observe"
                let splitAuto = state.mode == "auto" && !chatAutoApprove
                Menu {
                    ForEach(FleetMode.allCases, id: \.self) { mode in
                        Button {
                            requestMode(mode)
                        } label: {
                            HStack {
                                Text(SupervisorFormat.modeLabel(mode))
                                if state.mode == mode.rawValue {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                } label: {
                    Label(splitAuto ? "Background Scans: Auto (Chat: Ask)" : "Background Scans: \(modeLabel)",
                          systemImage: "gauge.with.dots.needle.33percent")
                }
                .disabled(modeBusy)

                Menu {
                    Button {
                        Task {
                            await updatePreferences(cadence: nil, mergePolicy: nil, autoApprove: true,
                                                    allowAdminMergeOnOwnerApproval: nil, defaultPermittedNudges: nil,
                                                    vetoSlice: nil, vetoActionID: nil)
                        }
                    } label: {
                        HStack {
                            Text("Auto (run direct commands)")
                            if chatAutoApprove { Image(systemName: "checkmark") }
                        }
                    }
                    Button {
                        Task {
                            await updatePreferences(cadence: nil, mergePolicy: nil, autoApprove: false,
                                                    allowAdminMergeOnOwnerApproval: nil, defaultPermittedNudges: nil,
                                                    vetoSlice: nil, vetoActionID: nil)
                        }
                    } label: {
                        HStack {
                            Text("Ask ('yes NN' confirm)")
                            if !chatAutoApprove { Image(systemName: "checkmark") }
                        }
                    }
                } label: {
                    Label("Direct Chat: \(chatAutoApprove ? "Auto" : "Ask")",
                          systemImage: chatAutoApprove ? "bolt.circle" : "hand.raised")
                }
                .disabled(modeBusy)
            }

            if let onOpenSettings {
                Divider()
                Button("Settings", systemImage: "gearshape", action: onOpenSettings)
            }
        } label: {
            Label("Supervisor options", systemImage: "ellipsis")
        }
        .accessibilityIdentifier("supervisor-options-menu")
    }

    // MARK: - Top Banners (Warnings, Scrutinizer Autonomy & Catch-Up)

    /// Banners above the chat, most urgent first. Only the first is shown
    /// until the owner asks for the rest.
    private enum TopBanner: Int, Comparable {
        case unreachable, budget, statusAlert, warning, walkthrough, catchUp, autonomy, catchUpSummary, statusNote
        static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
    }

    private var hostUnreachable: Bool {
        loadError.map { state == nil || SupervisorFormat.isUnavailable($0) } ?? false
    }

    private var activeBanners: [TopBanner] {
        var list: [TopBanner] = []
        let unreachable = hostUnreachable
        if unreachable { list.append(.unreachable) }
        if budgetStatus?.isExceeded == true, modelSettings?.active.usesCodexPlan != true { list.append(.budget) }
        if let statusNote { list.append(statusNote.isAlert ? .statusAlert : .statusNote) }
        if !unreachable, let state {
            if SupervisorFormat.warning(state) != nil { list.append(.warning) }
            if SupervisorFormat.autonomyLine(state.autonomy) != nil,
               SupervisorAutonomyBannerState.signature(for: state.autonomy) != dismissedAutonomySignature {
                list.append(.autonomy)
            }
            if let summary = state.catchUpSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
               !summary.isEmpty,
               summary != dismissedCatchUpSummary,
               catchUp == nil || catchUp?.isEmpty == true,
               cards.count > 1 { list.append(.catchUpSummary) }
        }
        if let walkthrough, walkthrough.active, walkthrough.current != nil { list.append(.walkthrough) }
        if let catchUp, !catchUp.isEmpty, catchUp.seenToken.at != dismissedCatchUpAt { list.append(.catchUp) }
        return list.sorted()
    }

    private func dismissCatchUp(_ item: SupervisorCatchUp) {
        let token = item.seenToken
        dismissedCatchUpAt = token.at
        showingCatchUp = false
        self.catchUp = nil
        Task {
            try? await model.client.fleetCatchUpSeen(token)
            catchUpFetchedAt = nil
        }
    }

    private func topBannerStack(composerFocused: Bool = false, compactForNeedsYou: Bool = false, shortAndWide: Bool = false, scrolledAway: Bool = false) -> some View {
        SupervisorRegion {
            bannerContent(composerFocused: composerFocused, compactForNeedsYou: compactForNeedsYou, shortAndWide: shortAndWide, scrolledAway: scrolledAway)
        }
    }

    private func bannerContent(composerFocused: Bool, compactForNeedsYou: Bool, shortAndWide: Bool, scrolledAway: Bool) -> some View {
        let banners = activeBanners
        let visible = showsAllBanners ? banners[...] : banners.prefix(1)
        // On compact widths (Duo cover, standard iPhones), the native
        // navigation-title menu replaces the pinned chip rows so nothing clips
        // into the right rail and the transcript gets ~100pt more height.
        let showsHorizontalChannelRail = (horizontalSizeClass != .regular && horizontalSizeClass != .compact) || isUITesting
        let hideRoutineBanners = composerFocused || scrolledAway
        let sharedRail = shortAndWide && showsHorizontalChannelRail && !showsAllBanners && banners.first == .autonomy
        return VStack(alignment: .leading, spacing: showsAllBanners ? 6 : 0) {
            SupervisorRegion {
                catchUpAndBudget(composerFocused: hideRoutineBanners, compactForNeedsYou: compactForNeedsYou, visible: visible)
            }
            SupervisorRegion {
                walkthroughBanner(visible: visible)
            }
            SupervisorRegion {
                statusBanners(composerFocused: hideRoutineBanners, compactForNeedsYou: compactForNeedsYou, sharedRail: sharedRail, banners: banners, visible: visible)
            }
            SupervisorRegion {
                channelRail(composerFocused: composerFocused, showsHorizontalChannelRail: showsHorizontalChannelRail, sharedRail: sharedRail, bannerCount: banners.count)
            }
        }
    }

    private var compactChannelMenuTitle: some View {
        Menu {
            Button {
                model.workspaceChannel = .general
            } label: {
                if model.workspaceChannel == .general {
                    Label("#general", systemImage: "checkmark")
                } else {
                    Text("#general")
                }
            }
            Button {
                model.workspaceChannel = .needsYou
            } label: {
                let label = cards.isEmpty ? "#needs-you" : "#needs-you · \(cards.count)"
                if model.workspaceChannel == .needsYou {
                    Label(label, systemImage: "checkmark")
                } else {
                    Text(label)
                }
            }
            Button {
                model.workspaceChannel = .sessions
            } label: {
                let total = state?.activeSummary?.total ?? state?.snapshot?.threads.count ?? 0
                let label = total > 0 ? "#sessions · \(total)" : "#sessions"
                if model.workspaceChannel == .sessions {
                    Label(label, systemImage: "checkmark")
                } else {
                    Text(label)
                }
            }
            Button {
                model.workspaceChannel = .activity
            } label: {
                let count = state?.activityEvents.count ?? 0
                let label = count > 0 ? "#activity · \(count)" : "#activity"
                if model.workspaceChannel == .activity {
                    Label(label, systemImage: "checkmark")
                } else {
                    Text(label)
                }
            }
            Button {
                model.workspaceChannel = .projects
            } label: {
                if model.workspaceChannel == .projects {
                    Label("Projects", systemImage: "checkmark")
                } else {
                    Label("Projects", systemImage: "folder")
                }
            }
            if !channelSummaries.isEmpty {
                Section("Projects") {
                    ForEach(channelSummaries) { ch in
                        let projName: String = {
                            if case let .project(name) = ch.kind { return name }
                            return ch.displayName
                        }()
                        let isSelected: Bool = {
                            switch model.workspaceChannel {
                            case .project(let active), .subchannel(let active, _):
                                return active.caseInsensitiveCompare(projName) == .orderedSame
                            default:
                                return false
                            }
                        }()
                        let label = ch.waitingCount > 0 ? "#\(projName) · \(ch.waitingCount)" : "#\(projName)"
                        Button {
                            model.workspaceChannel = isSelected ? .general : .project(projName)
                        } label: {
                            if isSelected {
                                Label(label, systemImage: "checkmark")
                            } else {
                                Text(label)
                            }
                        }
                    }
                }
            }
            if !subchannelSummaries.isEmpty, let proj = selectedProjectChannel {
                Section("Subchannels") {
                    ForEach(subchannelSummaries) { sub in
                        let isSelected = selectedSubchannel?.caseInsensitiveCompare(sub.displayName) == .orderedSame
                        let label = sub.waitingCount > 0 ? "\(sub.displayName) · \(sub.waitingCount)" : sub.displayName
                        Button {
                            model.workspaceChannel = isSelected ? .project(proj) : .subchannel(project: proj, subchannel: sub.displayName)
                        } label: {
                            if isSelected {
                                Label(label, systemImage: "checkmark")
                            } else {
                                Text(label)
                            }
                        }
                    }
                }
            }
            if case .general = model.workspaceChannel {
                Divider()
                Button("New Quick Task", systemImage: "plus") {
                    withAnimation(.spring(duration: 0.2)) {
                        showingQuickTaskBar.toggle()
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(compactChannelTitleLabel)
                    .font(.headline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(Theme.muted)
            }
            .contentShape(.rect)
        }
        .accessibilityLabel("Channel: \(compactChannelTitleLabel)")
        .accessibilityIdentifier("supervisor-compact-channel-menu")
    }

    private var compactChannelTitleLabel: String {
        switch model.workspaceChannel {
        case .general:
            return "OpenAGI"
        case .needsYou:
            return cards.isEmpty ? "#needs-you" : "#needs-you (\(cards.count))"
        default:
            return workspaceNavigationTitle
        }
    }

    private var compactLabelFilterMenu: some View {
        Menu {
            if !activeLabelFilters.isEmpty {
                Button("Clear filters", systemImage: "xmark.circle") {
                    activeLabelFilters.removeAll()
                }
                Divider()
            }
            ForEach(availableLabels) { label in
                let isActive = activeLabelFilters.contains(label.raw)
                Button {
                    if isActive {
                        activeLabelFilters.remove(label.raw)
                    } else {
                        activeLabelFilters.insert(label.raw)
                    }
                } label: {
                    if isActive {
                        Label("\(label.key.capitalized): \(label.value)", systemImage: "checkmark")
                    } else {
                        Text("\(label.key.capitalized): \(label.value)")
                    }
                }
            }
        } label: {
            Image(systemName: activeLabelFilters.isEmpty ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
                .font(.system(size: Theme.iconSize, weight: .regular))
                .foregroundStyle(activeLabelFilters.isEmpty ? Theme.muted : accentPalette.color)
        }
        .accessibilityLabel(activeLabelFilters.isEmpty ? "Filter labels" : "Filter labels (\(activeLabelFilters.count) active)")
        .accessibilityIdentifier("supervisor-compact-label-filter")
    }

    @ViewBuilder
    private func catchUpAndBudget(composerFocused: Bool, compactForNeedsYou: Bool, visible: ArraySlice<TopBanner>) -> some View {
        if !composerFocused, !compactForNeedsYou, visible.contains(.catchUp), let catchUp, !catchUp.isEmpty, catchUp.seenToken.at != dismissedCatchUpAt {
            HStack(spacing: 6) {
                Button { showingCatchUp = true } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "sparkles.rectangle.stack")
                            .font(.caption)
                            .foregroundStyle(Theme.live)
                        Text("Since you last looked · \(catchUp.summary)")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Theme.surface, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                Button { dismissCatchUp(catchUp) } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 28, height: 28)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss catch-up")
                .accessibilityIdentifier("supervisor-catch-up-dismiss")
            }
            .padding(.horizontal, Theme.gutter)
            .accessibilityIdentifier("supervisor-catch-up-banner")
            .sheet(isPresented: $showingCatchUp, onDismiss: {
                if let active = self.catchUp { dismissCatchUp(active) }
            }) {
                SupervisorCatchUpView(catchUp: catchUp) {
                    dismissCatchUp(catchUp)
                }
            }
        }
        if visible.contains(.budget), modelSettings?.active.usesCodexPlan != true, let budget = budgetStatus, budget.isExceeded {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Image(systemName: "dollarsign.circle.fill")
                        .foregroundStyle(Theme.alert)
                        .font(.footnote.weight(.semibold))
                    Text(String(format: "Daily budget reached ($%.2f / $%.2f)", budget.spentUsd, budget.effectiveLimit))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                    Spacer(minLength: 4)
                }
                HStack(spacing: 8) {
                    Button("+$10") { Task { await quickTopUpBudget(amount: 10) } }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(budgetBusy)
                        .accessibilityIdentifier("supervisor-budget-add-10")
                    Button("+$25") { Task { await quickTopUpBudget(amount: 25) } }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(budgetBusy)
                        .accessibilityIdentifier("supervisor-budget-add-25")
                    Button("+$$$…") { showingCustomBudgetPrompt = true }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(budgetBusy)
                        .accessibilityIdentifier("supervisor-budget-add-custom")
                    Button("Settings") { activeSheet = .budget }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(budgetBusy)
                        .accessibilityIdentifier("supervisor-budget-open")
                }
            }
            .padding(.horizontal, Theme.gutter)
            .padding(.vertical, 8)
            .background(Theme.alert.opacity(0.08))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("supervisor-budget-exceeded-banner")
        }
    }

    @ViewBuilder
    private func walkthroughBanner(visible: ArraySlice<TopBanner>) -> some View {
        if visible.contains(.walkthrough), let walkthrough, walkthrough.active, let current = walkthrough.current {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: walkthrough.paused ? "pause.circle" : "rectangle.stack")
                    .foregroundStyle(Theme.live)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Needs You · \(max(1, (walkthrough.items.firstIndex(where: { $0.id == current.id }) ?? 0) + 1))/\(max(1, walkthrough.total))")
                        .font(.footnote.weight(.semibold)).foregroundStyle(Theme.ink)
                    Text(current.title).font(.caption.weight(.medium)).foregroundStyle(Theme.ink).lineLimit(1)
                    Text(walkthrough.paused ? "Paused · the same card is ready on G2." : current.summary)
                        .font(.caption).foregroundStyle(Theme.muted).lineLimit(2)
                }
                Spacer(minLength: 4)
                HStack(spacing: 0) {
                    Button("Back") { Task { await moveWalkthrough("back") } }
                        .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                    Button(walkthrough.paused ? "Resume" : "Pause") { Task { await moveWalkthrough(walkthrough.paused ? "resume" : "pause") } }
                        .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                    Button("Next") { Task { await moveWalkthrough("next") } }
                        .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                }
                .font(.footnote.weight(.semibold))
            }
            .padding(.horizontal, Theme.gutter)
            .padding(.vertical, 8)
            .background(Theme.surface)
            .accessibilityIdentifier("supervisor-walkthrough-bar")
        }
    }

    @ViewBuilder
    private func statusBanners(composerFocused: Bool, compactForNeedsYou: Bool, sharedRail: Bool, banners: [TopBanner], visible: ArraySlice<TopBanner>) -> some View {
        if visible.contains(.unreachable), let loadError, state == nil || SupervisorFormat.isUnavailable(loadError) {
            let copy = SupervisorFormat.errorCopy(loadError)
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(Theme.caution)
                    .font(.footnote)
                VStack(alignment: .leading, spacing: 2) {
                    Text(copy.headline).font(.footnote.weight(.semibold)).foregroundStyle(Theme.ink)
                    Text(copy.detail).font(.caption).foregroundStyle(Theme.muted)
                }
                Spacer(minLength: 4)
                Button("Retry", systemImage: "arrow.clockwise") { Task { await refresh() } }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.live)
                    .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
            }
            // A card inside the content margins, never a full-width band:
            // on the Duo cover a band ran under the system status column,
            // which covered its end ("cut in half").
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .padding(.horizontal, Theme.gutter - 4)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("supervisor-unreachable-banner")
        } else if let state {
            if visible.contains(.warning), let warning = SupervisorFormat.warning(state) {
                Text(warning)
                    .font(Theme.Typography.caption)
                    .foregroundStyle(Theme.alert)
                    .lineLimit(6)
                    .accessibilityIdentifier("supervisor-freshness-warning")
                    .padding(.horizontal, Theme.gutter)
                    .padding(.top, 6)
            }
            if !composerFocused, !compactForNeedsYou, !sharedRail, visible.contains(.autonomy), let autonomyLine = SupervisorFormat.autonomyLine(state.autonomy) {
                autonomyBanner(line: autonomyLine, autonomy: state.autonomy, bannerCount: banners.count)
            }
            if !composerFocused, !compactForNeedsYou, visible.contains(.catchUpSummary), let catchUp = state.catchUpSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
               !catchUp.isEmpty, catchUp != dismissedCatchUpSummary, cards.count > 1 {
                HStack(spacing: 6) {
                    Image(systemName: "sparkles")
                        .font(.caption)
                        .foregroundStyle(Theme.live)
                    Text("\(cards.count) decisions waiting for you")
                        .font(Theme.Typography.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    Button {
                        dismissedCatchUpSummary = catchUp
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 32, height: 32)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss summary")
                }
                .padding(.horizontal, Theme.gutter)
                .padding(.vertical, 2)
            }
        }
        if !composerFocused, let statusNote, visible.contains(statusNote.isAlert ? .statusAlert : .statusNote) {
            HStack {
                if statusNote.isAlert {
                    Button {
                        showingStatusDetails = true
                    } label: {
                        Label(statusNote.headline + " · Details", systemImage: "exclamationmark.triangle")
                            .font(.footnote.weight(.semibold))
                            .multilineTextAlignment(.leading)
                            .foregroundStyle(Theme.alert)
                            .frame(minHeight: 44)
                    }
                    .accessibilityIdentifier("supervisor-status-details")
                    .sheet(isPresented: $showingStatusDetails) {
                        NavigationStack {
                            List {
                                Text(statusNote.text).textSelection(.enabled)
                                if let url = statusNote.pullRequestURL {
                                    Link("Review checks on GitHub", destination: url.appendingPathComponent("checks"))
                                }
                            }
                            .navigationTitle("Action details")
                            .navigationBarTitleDisplayMode(.inline)
                            .toolbar {
                                ToolbarItem(placement: .confirmationAction) {
                                    Button("Done") { showingStatusDetails = false }
                                }
                            }
                        }
                    }
                } else {
                    NoteLine(note: statusNote)
                }
                Spacer(minLength: 8)
                Button {
                    self.statusNote = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close message")
            }
            .padding(.horizontal, Theme.gutter)
            .padding(.vertical, 4)
        }
        if !composerFocused, !compactForNeedsYou, banners.count > 1,
           showsAllBanners || banners.first != .autonomy {
            bannerDetailsButton(count: banners.count).padding(.horizontal, Theme.gutter)
        }
    }

    @ViewBuilder
    private func channelRail(composerFocused: Bool, showsHorizontalChannelRail: Bool, sharedRail: Bool, bannerCount: Int) -> some View {
        // On regular-width iPad split views, the Workspace sidebar already shows all
        // channels and projects, so hide the duplicate horizontal chip rail to keep
        // the Supervisor chat uncluttered.
        if !composerFocused, showsHorizontalChannelRail, (state != nil || modelSettings != nil) {
            VStack(alignment: .leading, spacing: 4) {
                SafeAreaChipRow {
                if sharedRail, let line = SupervisorFormat.autonomyLine(state?.autonomy) {
                    autonomyBanner(line: line, autonomy: state?.autonomy, bannerCount: bannerCount).frame(width: 348)
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if let checkLabel = SupervisorQuietCheckFormatter.badge(nextCheckDate: state?.nextTickAt) {
                            BoardQuietCheckPill(label: checkLabel.replacingOccurrences(of: "Next quiet check in ", with: ""))
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel(checkLabel)
                        }

                        let isGeneral = model.workspaceChannel == .general
                        Button {
                            model.workspaceChannel = .general
                        } label: {
                            Text("#general")
                                .font(Theme.Typography.caption.weight(.semibold))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(isGeneral ? Theme.ink : Theme.surface, in: Capsule())
                                .foregroundStyle(isGeneral ? Theme.canvas : Theme.ink)
                        }
                        .buttonStyle(ChipButtonStyle())

                        let isNeedsYou = model.workspaceChannel == .needsYou
                        Button {
                            model.workspaceChannel = .needsYou
                        } label: {
                            Text(cards.isEmpty ? "#needs-you" : "#needs-you · \(cards.count)")
                                .font(Theme.Typography.caption.weight(.semibold))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(
                                    isNeedsYou
                                        ? Theme.ink
                                        : (cards.isEmpty ? Theme.surface : Theme.caution.opacity(0.16)),
                                    in: Capsule()
                                )
                                .foregroundStyle(
                                    isNeedsYou
                                        ? Theme.canvas
                                        : (cards.isEmpty ? Theme.ink : Theme.caution)
                                )
                        }
                        .buttonStyle(ChipButtonStyle())
                        .accessibilityIdentifier("supervisor-channel-needs-you")

                        // Tasks have one home, the Tasks tab.

                        let isSessions = model.workspaceChannel == .sessions
                        let sessionsTotal = state?.activeSummary?.total ?? state?.snapshot?.threads.count ?? 0
                        if sessionsTotal > 0 || isSessions {
                            Button {
                                model.workspaceChannel = .sessions
                            } label: {
                                Text(sessionsTotal > 0 ? "#sessions · \(sessionsTotal)" : "#sessions")
                                    .font(Theme.Typography.caption.weight(.semibold))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(isSessions ? Theme.ink : Theme.surface, in: Capsule())
                                    .foregroundStyle(isSessions ? Theme.canvas : Theme.ink)
                            }
                            .buttonStyle(ChipButtonStyle())
                        }

                        let isActivity = model.workspaceChannel == .activity
                        Button {
                            model.workspaceChannel = .activity
                        } label: {
                            let count = state?.activityEvents.count ?? 0
                            Text(count > 0 ? "#activity · \(count)" : "#activity")
                                .font(Theme.Typography.caption.weight(.semibold))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(isActivity ? Theme.ink : Theme.surface, in: Capsule())
                                .foregroundStyle(isActivity ? Theme.canvas : Theme.ink)
                        }
                        .buttonStyle(ChipButtonStyle())

                        if case .general = model.workspaceChannel {
                            Button {
                                withAnimation(.spring(duration: 0.2)) {
                                    showingQuickTaskBar.toggle()
                                }
                            } label: {
                                Label("Task", systemImage: "plus")
                                    .font(Theme.Typography.caption.weight(.semibold))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(showingQuickTaskBar ? Theme.live.opacity(0.2) : Theme.surface, in: Capsule())
                                    .foregroundStyle(showingQuickTaskBar ? Theme.live : Theme.ink)
                            }
                            .buttonStyle(ChipButtonStyle())
                        }


                        ForEach(channelSummaries) { ch in
                            let projName: String = {
                                if case let .project(name) = ch.kind { return name }
                                return ch.displayName
                            }()
                            let isSelected: Bool = {
                                switch model.workspaceChannel {
                                case .project(let active), .subchannel(let active, _):
                                    return active.caseInsensitiveCompare(projName) == .orderedSame
                                default:
                                    return false
                                }
                            }()
                            Button {
                                model.workspaceChannel = isSelected ? .general : .project(projName)
                            } label: {
                                Text(ch.waitingCount > 0 ? "#\(projName) · \(ch.waitingCount)" : "#\(projName)")
                                    .font(Theme.Typography.caption.weight(.semibold))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(isSelected ? Theme.ink : Theme.surface, in: Capsule())
                                    .foregroundStyle(isSelected ? Theme.canvas : Theme.ink)
                            }
                            .buttonStyle(ChipButtonStyle())
                        }
                    }
                    .padding(.horizontal, Theme.gutter)
                }
                .accessibilityIdentifier("supervisor-project-channels")
                }

                if case .project = model.workspaceChannel, !subchannelSummaries.isEmpty {
                    subchannelStrip
                } else if case .subchannel = model.workspaceChannel, !subchannelSummaries.isEmpty {
                    subchannelStrip
                }

                if !availableLabels.isEmpty,
                   (model.workspaceChannel == .needsYou || isDeckExpanded) {
                    BoardLabelChipsRow(labels: availableLabels, activeFilters: $activeLabelFilters)
                        .padding(.horizontal, Theme.gutter)
                        .padding(.bottom, 4)
                }
            }
        }
    }

    private var subchannelStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(subchannelSummaries) { sub in
                    let isSelected = selectedSubchannel?.caseInsensitiveCompare(sub.displayName) == .orderedSame
                    Button {
                        if let proj = selectedProjectChannel {
                            model.workspaceChannel = isSelected ? .project(proj) : .subchannel(project: proj, subchannel: sub.displayName)
                        }
                    } label: {
                        Text(sub.waitingCount > 0 ? "\(sub.displayName) · \(sub.waitingCount)" : sub.displayName)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(isSelected ? Theme.ink : Theme.surface, in: Capsule())
                            .foregroundStyle(isSelected ? Theme.canvas : Theme.ink)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, Theme.gutter)
        }
    }

    private var composerModelButton: ComposerModelButton {
        let active = modelSettings?.active
        let short: String
        switch active?.provider {
        case "codex-cli": short = "Codex"
        case "claude-cli", "anthropic": short = "Claude"
        case "chatgpt": short = "ChatGPT"
        case "openai": short = "OpenAI"
        default: short = "Model"
        }
        let name = FleetSessionSettingsFormat.shortModelLabel(active?.model)
        return ComposerModelButton(
            name: name == "Model" ? short : name.replacingOccurrences(of: "gpt-", with: "GPT-"),
            compactName: short,
            effort: model.supervisorReasoningEffort?.displayLabel,
            open: { activeSheet = .chatSettings }
        )
    }

    private var modelActiveLabel: String {
        if isSwitchingModel { return "Switching…" }
        switch modelSettings?.active.provider {
        case "claude-cli": return "Claude CLI"
        case "codex-cli": return modelSettings?.providers.codexCli?.available == true ? "Codex plan" : "Codex · Sign in on hub"
        case "chatgpt": return "ChatGPT plan"
        case "anthropic":
            return modelSettings?.active.model.map { "Claude · \(LiveModelCatalog.label(for: $0))" } ?? "Claude API"
        case "openai":
            return modelSettings?.active.model.map { "Codex · \(LiveModelCatalog.label(for: $0))" } ?? "OpenAI API"
        default: return modelSettings?.active.model ?? "Model"
        }
    }

    private var chatSettingsSheet: some View {
        NavigationStack {
            List {
                // Antigravity-style direct 1-tap model list (no nested Menu tap)
                Section {
                    modelListItems
                }
                .accessibilityIdentifier("supervisor-quick-model-pill")

                // Dedicated Effort card matching Antigravity's Select model sheet
                Section {
                    Menu {
                        reasoningEffortMenuItems
                    } label: {
                        HStack {
                            Text("Effort")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                            Spacer()
                            Text(reasoningEffortActiveLabel)
                                .font(.body)
                                .foregroundStyle(Theme.muted)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                        }
                        .contentShape(.rect)
                    }
                    .disabled(isSwitchingModel || model.isUpdatingSupervisorReasoningEffort)
                    .accessibilityLabel("Effort")
                    .accessibilityValue(reasoningEffortActiveLabel)
                    .accessibilityIdentifier("supervisor-quick-effort-menu")
                } footer: {
                    Text("Higher effort thinks longer before answering.")
                }

                Section("While a reply is running") {
                    ForEach(BusySendBehavior.allCases) { option in
                        let selected = option == (BusySendBehavior(rawValue: busySendPreference) ?? .default)
                        Button {
                            busySendPreference = option.rawValue
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(option.title).foregroundStyle(.primary)
                                    Text(option.detail).font(.footnote).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if selected {
                                    Image(systemName: "checkmark").foregroundStyle(.tint).accessibilityHidden(true)
                                }
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("supervisor-dispatch-" + option.rawValue)
                    }
                }

                Section {
                    NavigationLink("Model & Keys") {
                        ModelSettingsView()
                    }
                    .accessibilityIdentifier("chat-model")
                }

                if let toast = toastBanner, toast.isError {
                    Text(toast.text).foregroundStyle(Theme.alert)
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Select model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { activeSheet = nil } }
            }
            .task {
                // Refresh on return from Model & Keys, including a changed provider.
                async let pool = try? model.client.fetchLoadBalancerStatus(forceRefresh: true)
                chatCatalog = try? await model.client.modelSettings(catalog: true)
                if let settings = chatCatalog, !isSwitchingModel {
                    modelSettings = settings
                    await model.refreshSupervisorReasoningEffort()
                }
                loadBalancerStatus = await pool
            }
        }
    }

    @ViewBuilder
    private var modelListItems: some View {
        Button {
            Task { await selectModelPreference(preference: "auto") }
        } label: {
            modelPickerRow("Automatic (hub routing)", symbol: "sparkles", selected: modelSettings?.preference == "auto")
        }
        .disabled(isSwitchingModel)

        if let cli = (chatCatalog ?? modelSettings)?.providers.claudeCli, cli.available {
            ForEach(cli.choices(defaultID: "default", defaultLabel: "Claude Code default")) { choice in
                Button {
                    Task { await selectModelPreference(preference: "claude-cli", claudeCliModel: choice.id) }
                } label: {
                    modelPickerRow(
                        choice.label ?? LiveModelCatalog.label(for: choice.id),
                        symbol: "sun.max.fill",
                        selected: modelSettings?.active.provider == "claude-cli" && (cli.model ?? "default") == choice.id
                    )
                }
                .disabled(isSwitchingModel)
            }
        }

        if let cli = (chatCatalog ?? modelSettings)?.providers.codexCli, cli.available {
            ForEach(cli.choices(defaultID: "auto", defaultLabel: "Codex default")) { choice in
                Button {
                    Task { await selectModelPreference(preference: "codex-cli", codexCliModel: choice.id) }
                } label: {
                    modelPickerRow(
                        choice.label ?? LiveModelCatalog.label(for: choice.id),
                        symbol: "cpu",
                        selected: modelSettings?.active.provider == "codex-cli" && (cli.model ?? "auto") == choice.id
                    )
                }
                .disabled(isSwitchingModel)
            }
        }

        if modelSettings?.providers.chatgpt?.signedIn == true {
            Button {
                Task { await selectModelPreference(preference: "chatgpt") }
            } label: {
                modelPickerRow("ChatGPT Plan", symbol: "bolt.fill", selected: modelSettings?.active.provider == "chatgpt")
            }
            .disabled(isSwitchingModel)
        }

        liveModelPickerRows(pool: "claude", symbol: "sun.max.fill")
        liveModelPickerRows(pool: "codex", symbol: "cpu")

        if let local = chatCatalog?.providers.antigravityCli, local.available {
            ForEach(local.models) { choice in
                modelPickerRow(choice.label ?? choice.id, symbol: "sparkles", badge: "Fleet", selected: false)
            }
        }
    }

    @ViewBuilder
    private func liveModelPickerRows(pool: String, symbol: String) -> some View {
        let account = pool == "codex" ? chatCatalog?.providers.openai : chatCatalog?.providers.anthropic
        let models = LiveModelCatalog.choices(account, in: loadBalancerStatus, pool: pool)
        ForEach(models, id: \.self) { modelID in
            if let update = LiveModelCatalog.settingsUpdate(for: modelID, pool: pool, source: account?.source) {
                Button {
                    Task {
                        await selectModelPreference(
                            preference: update.preference ?? "auto",
                            modelSource: update.modelSource,
                            anthropicModel: update.anthropicModel,
                            openaiModel: update.openaiModel
                        )
                    }
                } label: {
                    modelPickerRow(
                        LiveModelCatalog.label(for: modelID),
                        symbol: symbol,
                        selected: LiveModelCatalog.isSelected(modelSettings, model: modelID, pool: pool)
                    )
                }
                .disabled(isSwitchingModel)
            }
        }
    }

    private func modelPickerRow(_ label: String, symbol: String, badge: String? = nil, selected: Bool) -> some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(selected ? Theme.live : Theme.muted)
                .frame(width: 20)
                .accessibilityHidden(true)
            Text(label)
                .font(.body.weight(selected ? .semibold : .regular))
                .foregroundStyle(Theme.ink)
            Spacer()
            if let badge {
                Text(badge)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
            if selected {
                Image(systemName: "checkmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.live)
            }
        }
        .contentShape(.rect)
    }

    @ViewBuilder
    private var modelMenuItems: some View {
            Button {
                Task { await selectModelPreference(preference: "auto") }
            } label: {
                modelMenuRow("Automatic (hub routing)", selected: modelSettings?.preference == "auto")
            }
            subscriptionModels((chatCatalog ?? modelSettings)?.providers.claudeCli, codex: false)
            subscriptionModels((chatCatalog ?? modelSettings)?.providers.codexCli, codex: true)
            if modelSettings?.providers.chatgpt?.signedIn == true {
                Button {
                    Task { await selectModelPreference(preference: "chatgpt") }
                } label: {
                    modelMenuRow("ChatGPT Plan", selected: modelSettings?.active.provider == "chatgpt")
                }
            }
            if chatCatalog == nil {
                Text("Couldn’t refresh models. Check the hub connection.")
            }
            if let local = chatCatalog?.providers.antigravityCli, local.available {
                Section("Antigravity · local agents") {
                    ForEach(local.models) { choice in Text(choice.label ?? choice.id) }
                }
            }
            liveModelMenuSection(pool: "claude", title: "Claude · load balancer")
            liveModelMenuSection(pool: "codex", title: "Codex · load balancer")
            if let pool = LiveModelCatalog.pool(in: loadBalancerStatus, for: "antigravity"), !pool.models.isEmpty {
                Section("Load balancer · fleet only") {
                    ForEach(pool.models, id: \.self) { mID in
                        HStack {
                            Text(LiveModelCatalog.label(for: mID))
                            Spacer()
                            Text(pool.normalizedStatus == "exhausted" ? "Unavailable" : "Fleet")
                                .font(.caption)
                                .foregroundStyle(pool.normalizedStatus == "exhausted" ? Theme.alert : Theme.muted)
                        }
                    }
                }
            }
    }

    @ViewBuilder
    private func subscriptionModels(_ cli: ModelSettings.CliProvider?, codex: Bool) -> some View {
        if let cli, cli.available {
            let provider = codex ? "codex-cli" : "claude-cli"
            let defaultID = codex ? "auto" : "default"
            let choices = cli.choices(defaultID: defaultID, defaultLabel: codex ? "Codex default" : "Claude Code default")
            Section(codex ? "Codex subscription" : "Claude subscription") {
                ForEach(choices) { choice in
                    Button {
                        Task { await selectModelPreference(
                            preference: provider,
                            claudeCliModel: codex ? nil : choice.id,
                            codexCliModel: codex ? choice.id : nil
                        ) }
                    } label: {
                        modelMenuRow(choice.label ?? LiveModelCatalog.label(for: choice.id),
                                     selected: modelSettings?.active.provider == provider && (cli.model ?? defaultID) == choice.id)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func liveModelMenuSection(pool: String, title: String) -> some View {
        let account = pool == "codex" ? chatCatalog?.providers.openai : chatCatalog?.providers.anthropic
        let models = LiveModelCatalog.choices(account, in: loadBalancerStatus, pool: pool)
        let issue = account?.source == nil ? loadBalancerStatus?.catalogIssue : account?.issue
        if let issue {
            Text(issue == "authorization" ? "\(pool.capitalized) · Check hub credentials" : "\(pool.capitalized) · Couldn’t load models")
        }
        if !models.isEmpty {
            Section(account?.source == "api" ? (pool == "codex" ? "OpenAI API" : "Claude API") : title) {
                ForEach(models, id: \.self) { modelID in
                    if let update = LiveModelCatalog.settingsUpdate(for: modelID, pool: pool, source: account?.source) {
                        Button {
                            Task { await selectModelPreference(
                                preference: update.preference ?? "auto",
                                modelSource: update.modelSource,
                                anthropicModel: update.anthropicModel,
                                openaiModel: update.openaiModel
                            ) }
                        } label: {
                            modelMenuRow(
                                LiveModelCatalog.label(for: modelID),
                                selected: LiveModelCatalog.isSelected(modelSettings, model: modelID, pool: pool)
                            )
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func modelMenuRow(_ label: String, selected: Bool) -> some View {
        if selected {
            Label(label, systemImage: "checkmark")
        } else {
            Text(label)
        }
    }

    private var reasoningEffortActiveLabel: String {
        if model.isUpdatingSupervisorReasoningEffort { return "Updating…" }
        return model.supervisorReasoningEffort?.displayLabel ?? "Default"
    }

    private var reasoningEffortOptions: [String] {
        let serverOptions = model.supervisorReasoningEffort?.options ?? []
        return serverOptions.isEmpty ? SupervisorReasoningEffortState.defaultOptions : serverOptions
    }

    @ViewBuilder
    private var reasoningEffortMenuItems: some View {
        let state = model.supervisorReasoningEffort
        let currentOverride = state?.effort
        let isSupported = state?.supported ?? true
        if !isSupported, let reason = state?.reason, !reason.isEmpty {
            Text(reason)
        }
        Button {
            Task { await selectSupervisorReasoningEffort(nil) }
        } label: {
            let defaultSuffix: String = {
                if let def = state?.configuredDefault {
                    return "Default (\(SupervisorReasoningEffortState.label(for: def)))"
                }
                return "Default"
            }()
            modelMenuRow(defaultSuffix, selected: currentOverride == nil)
        }
        .disabled(model.isUpdatingSupervisorReasoningEffort)

        ForEach(reasoningEffortOptions, id: \.self) { opt in
            Button {
                Task { await selectSupervisorReasoningEffort(opt) }
            } label: {
                modelMenuRow(
                    SupervisorReasoningEffortState.label(for: opt),
                    selected: currentOverride?.lowercased() == opt.lowercased()
                )
            }
            .disabled(model.isUpdatingSupervisorReasoningEffort || !isSupported)
        }
    }

    private func selectSupervisorReasoningEffort(_ effort: String?) async {
        let ok = await model.setSupervisorReasoningEffort(effort)
        if ok {
            let label = SupervisorReasoningEffortState.label(for: effort)
            showToast("Supervisor effort: \(label)")
        } else {
            showToast("Couldn't update Supervisor reasoning effort.", isError: true)
        }
    }

    private func jumpToSupervisorMessage(serverID: String?) {
        if !navPath.isEmpty {
            navPath = NavigationPath()
        }
        model.workspaceChannel = .general
        guard let serverID, !serverID.isEmpty else { return }
        if let match = conversation.messages.first(where: { $0.serverID == serverID }) {
            selectedMessage = match.id
        } else if let uuid = UUID(uuidString: serverID) {
            selectedMessage = uuid
        }
    }

    private func bannerDetailsButton(count: Int) -> some View {
        Button {
            withAnimation(.easeInOut(duration: 0.2)) { showsAllBanners.toggle() }
        } label: {
            HStack(spacing: 4) {
                Text(showsAllBanners ? "Show less" : "Show \(count - 1) more")
                Image(systemName: showsAllBanners ? "chevron.up" : "chevron.down")
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(Theme.muted)
            .frame(minWidth: 44, minHeight: 44)
            .fixedSize()
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(showsAllBanners ? "Show less" : "Details: \(count - 1) more")
        .accessibilityIdentifier("supervisor-banner-details")
    }

    private func autonomyBanner(line: String, autonomy: SupervisorAutonomy?, bannerCount: Int) -> some View {
        let vetoable = autonomy?.recentActions.filter { $0.canVeto && !$0.vetoed } ?? []
        let hasMore = bannerCount > 1
        let signature = SupervisorAutonomyBannerState.signature(for: autonomy)
        return HStack(spacing: 6) {
            Image(systemName: "bolt.fill")
                .font(.caption)
                .foregroundStyle(Theme.live)
            Text("\(autonomy?.handledCount ?? 0) handled")
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.ink)
                .lineLimit(1)
                .accessibilityLabel(line)
            Spacer(minLength: 4)
            if let latest = vetoable.first {
                let sliceTitle = latest.sliceLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
                let undoTitle = sliceTitle?.isEmpty == false ? "Undo \(sliceTitle!)" : "Undo auto"
                Menu {
                    Button(role: .destructive) {
                        Task {
                            await updatePreferences(cadence: nil, mergePolicy: nil,
                                                    vetoSlice: latest.slice, vetoActionID: latest.id)
                        }
                    } label: {
                        Label(undoTitle, systemImage: "arrow.uturn.backward")
                    }
                    .accessibilityIdentifier("supervisor-autonomy-veto")

                    ForEach(vetoable.dropFirst()) { item in
                        let label = item.sliceLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
                        Button(role: .destructive) {
                            Task {
                                await updatePreferences(cadence: nil, mergePolicy: nil,
                                                        vetoSlice: item.slice, vetoActionID: item.id)
                            }
                        } label: {
                            Label(label?.isEmpty == false ? "Undo \(label!)" : "Undo auto action", systemImage: "arrow.uturn.backward")
                        }
                    }

                    if hasMore {
                        Divider()
                        Button(showsAllBanners ? "Hide extra notices" : "Show \(bannerCount - 1) more notice\(bannerCount - 1 == 1 ? "" : "s")") {
                            withAnimation(.easeInOut(duration: 0.2)) { showsAllBanners.toggle() }
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Text("Undo")
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9, weight: .bold))
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.alert)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(Theme.alert.opacity(0.12), in: Capsule())
                }
                .accessibilityLabel(undoTitle)
                .accessibilityIdentifier("supervisor-autonomy-veto")
            } else if hasMore {
                bannerDetailsButton(count: bannerCount)
            }

            Button {
                withAnimation(.easeOut(duration: 0.18)) {
                    dismissedAutonomySignature = signature
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 34, height: 34)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss handled summary")
            .accessibilityIdentifier("supervisor-autonomy-dismiss")
        }
        .padding(.horizontal, Theme.gutter)
        .frame(minHeight: 36)
        .background(Theme.surface.opacity(0.85))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("supervisor-autonomy-banner")
    }

    // MARK: - Pinned Decision Card Deck Above Composer

    private var activeStepperCard: SupervisorCard? {
        displayedCards.first { card in
            !card.questionItems.isEmpty
                && !dismissedStepperCardIDs.contains(card.id)
                && card.questionItems.contains { $0.state.isOpen }
        }
    }

    @ViewBuilder
    private func deckAccessory(composerFocused: Bool, pulse: SupervisorChatPulseBar?, paneSize: CGSize) -> some View {
        let stepperCard = activeStepperCard
        let useSheetReview = SupervisorDeckPresentation.shouldUseSheetReview(
            paneHeight: paneSize.height,
            isCompactWidth: horizontalSizeClass == .compact,
            isUITesting: isUITesting
        )
        let activeReviewCard = stepperCard ?? currentCard
        let showCollapsedBar = !composerFocused && activeReviewCard != nil && (useSheetReview || (!isDeckExpanded && stepperCard == nil))
        VStack(spacing: 3) {
            if showingQuickTaskBar && !composerFocused {
                quickTaskComposerBar
                    .padding(.horizontal, 12)
            }
            if let summary = answeredQuestionsSummary, !composerFocused {
                SupervisorAnsweredQuestionsSummaryCard(summary: summary) {
                    answeredQuestionsSummary = nil
                }
                .padding(.horizontal, 10)
            }
            if showCollapsedBar, let card = activeReviewCard {
                collapsedDeckBar(
                    card: card,
                    count: displayedCards.count,
                    pulse: pulse,
                    opensSheet: useSheetReview
                )
                .padding(.horizontal, 8)
            } else if let stepperCard, !composerFocused, !useSheetReview {
                SupervisorQuestionStepperDock(
                    card: stepperCard,
                    onDismiss: {
                        dismissedStepperCardIDs.insert(stepperCard.id)
                    },
                    onSubmitted: { summary in
                        answeredQuestionsSummary = summary
                    },
                    onOpenDetails: {
                        navPath.append(NeedsYouRoute(cardID: stepperCard.id))
                    },
                    onDismissCard: {
                        dismissedStepperCardIDs.insert(stepperCard.id)
                        Task {
                            await act(stepperCard, action: SupervisorCardAction(op: "dismiss", label: "Dismiss", value: "dismiss"))
                        }
                    }
                )
                .id(stepperCard.id)
                .padding(.horizontal, 10)
            } else if let card = currentCard, !composerFocused, isDeckExpanded, !useSheetReview {
                SupervisorCardDeckView(
                    cards: displayedCards,
                    draftsVersion: reviewDraftsVersion,
                    onRequestAnswer: { deckAnswerRequest = $0 },
                    index: clampedCardIndex,
                    focusedCardID: conversation.focusedCardID,
                    busyCardID: busyCardID ?? busyQuestionID,
                    onSelectIndex: { newIndex in
                        let ids = displayedCards.map(\.id)
                        guard !ids.isEmpty else { return }
                        deckFocus.select(ids[min(max(0, newIndex), ids.count - 1)])
                        applyFocus()
                    },
                    onCollapse: {
                        withAnimation(.spring(duration: 0.22)) {
                            isDeckExpanded = false
                        }
                    },
                    onOpenAll: {
                        model.workspaceChannel = .needsYou
                    },
                    onOpenDecision: { navPath.append(NeedsYouRoute(cardID: $0.id)) },
                    onOpenContext: { target in openContext(for: target) },
                    onReplyInChat: { target in
                        deckFocus.focus(cardID: target.id)
                        applyFocus()
                        conversation.requestComposerFocus()
                    },
                    onClearFocus: { _ in
                        deckFocus.clearFocus()
                        applyFocus()
                    },
                    onAct: { target, action in
                        handleOrConfirmCardAction(target, action: action)
                    }
                )
                .padding(.horizontal, 12)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            if !showCollapsedBar { pulse }
            if recipient.kind != .general || droppedCardTitle != nil {
                SupervisorRecipientLine(
                    recipient: recipient,
                    droppedTitle: droppedCardTitle,
                    showsGeneral: false,
                    onClear: {
                        deckFocus.clearFocus()
                        applyFocus()
                    },
                    onDismissDropped: { deckFocus.acknowledgeDropped() }
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
            }
        }
        .animation(.spring(duration: 0.22), value: isDeckExpanded)
    }

    private var reviewDockSheet: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    if let stepperCard = activeStepperCard {
                        SupervisorQuestionStepperDock(
                            card: stepperCard,
                            onDismiss: {
                                showingReviewSheet = false
                            },
                            onSubmitted: { summary in
                                answeredQuestionsSummary = summary
                                showingReviewSheet = false
                            },
                            onOpenDetails: {
                                showingReviewSheet = false
                                navPath.append(NeedsYouRoute(cardID: stepperCard.id))
                            },
                            onDismissCard: {
                                dismissedStepperCardIDs.insert(stepperCard.id)
                                showingReviewSheet = false
                                Task {
                                    await act(stepperCard, action: SupervisorCardAction(op: "dismiss", label: "Dismiss", value: "dismiss"))
                                }
                            }
                        )
                        .id(stepperCard.id)
                    } else if currentCard != nil {
                        SupervisorCardDeckView(
                            cards: displayedCards,
                            draftsVersion: reviewDraftsVersion,
                            onRequestAnswer: { req in
                                showingReviewSheet = false
                                deckAnswerRequest = req
                            },
                            index: clampedCardIndex,
                            focusedCardID: conversation.focusedCardID,
                            busyCardID: busyCardID ?? busyQuestionID,
                            onSelectIndex: { newIndex in
                                let ids = displayedCards.map(\.id)
                                guard !ids.isEmpty else { return }
                                deckFocus.select(ids[min(max(0, newIndex), ids.count - 1)])
                                applyFocus()
                            },
                            onCollapse: {
                                showingReviewSheet = false
                            },
                            onOpenAll: {
                                showingReviewSheet = false
                                model.workspaceChannel = .needsYou
                            },
                            onOpenDecision: { card in
                                showingReviewSheet = false
                                navPath.append(NeedsYouRoute(cardID: card.id))
                            },
                            onOpenContext: { target in
                                showingReviewSheet = false
                                openContext(for: target)
                            },
                            onReplyInChat: { target in
                                showingReviewSheet = false
                                deckFocus.focus(cardID: target.id)
                                applyFocus()
                                conversation.requestComposerFocus()
                            },
                            onClearFocus: { _ in
                                deckFocus.clearFocus()
                                applyFocus()
                            },
                            onAct: { target, action in
                                handleOrConfirmCardAction(target, action: action)
                            }
                        )
                    } else {
                        ContentUnavailableView(
                            "All caught up",
                            systemImage: "checkmark.circle",
                            description: Text("No decisions are waiting on you right now.")
                        )
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .background(Theme.canvas)
            .navigationTitle(displayedCards.isEmpty ? "Review" : "Review (\(displayedCards.count))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if displayedCards.count > 1 {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("All") {
                            showingReviewSheet = false
                            model.workspaceChannel = .needsYou
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showingReviewSheet = false }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .environment(model)
        .environment(\.questionItemsResultHandler, QuestionItemsResultHandler { result in
            acceptQuestionItemsResult(result)
        })
    }

    private func collapsedDeckBar(card: SupervisorCard, count: Int, pulse: SupervisorChatPulseBar?, opensSheet: Bool = false) -> some View {
        let headline = card.decisionHeadline ?? card.headline
        return HStack(spacing: 4) {
            Button {
                if opensSheet {
                    showingReviewSheet = true
                } else {
                    withAnimation(.spring(duration: 0.22)) {
                        isDeckExpanded = true
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Circle()
                        .fill(card.risky || card.kind == "ci_failed" ? Theme.caution : Theme.live)
                        .frame(width: 7, height: 7)
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            Text("\(count) waiting").fixedSize()
                            Text(headline).foregroundStyle(Theme.muted).lineLimit(1)
                                .frame(minWidth: 96, idealWidth: 96, maxWidth: .infinity, alignment: .leading)
                        }
                        Text("\(count) waiting").fixedSize()
                        Text("\(count) waiting").dynamicTypeSize(...DynamicTypeSize.large).fixedSize()
                        Text("\(count)").monospacedDigit()
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    HStack(spacing: 3) {
                        Text("Review")
                        Image(systemName: "chevron.up").font(.caption2.bold())
                    }
                    .foregroundStyle(Color(uiColor: .systemBackground))
                    .padding(.horizontal, 9).padding(.vertical, 5)
                    .background(Theme.ink, in: Capsule())
                    .fixedSize()
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.ink)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Review \(count) waiting decisions. \(headline)")
            .accessibilityHint(card.decisionFact ?? "Show decision details")
            .accessibilityIdentifier("supervisor-expand-deck")

            if count > 1 {
                Button {
                    model.workspaceChannel = .needsYou
                } label: {
                    Text("All").frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.live)
                .buttonStyle(.plain)
                .accessibilityLabel("All decisions")
                .accessibilityIdentifier("supervisor-all-decisions")
            }
            if let pulse { pulse.compact }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .padding(.leading, 11)
        .padding(.trailing, 6)
        .frame(maxWidth: ChatColumn.maxWidth)
        .background(Theme.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.edge.opacity(0.6), lineWidth: 1))
        // Contain the children: an identifier on a plain stack is copied onto
        // every child, which hid the Review button's own identifier.
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("supervisor-collapsed-deck-bar")
    }

    private var quickTaskComposerBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "checklist")
                .font(.caption)
                .foregroundStyle(Theme.live)
            TextField("Start task in Paseo…", text: $quickTaskTitle)
                .font(.footnote)
                .submitLabel(.go)
                .onSubmit {
                    Task { await startQuickTask() }
                }
            Button(creatingQuickTask ? "Starting…" : "Start") {
                Task { await startQuickTask() }
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.borderedProminent)
            .controlSize(.mini)
            .disabled(creatingQuickTask || quickTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button {
                withAnimation(.spring(duration: 0.2)) {
                    showingQuickTaskBar = false
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close quick task")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: ChatColumn.maxWidth)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Theme.edge.opacity(0.6), lineWidth: 1)
        )
    }

    private func startQuickTask() async {
        let title = quickTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, !creatingQuickTask else { return }
        creatingQuickTask = true
        defer { creatingQuickTask = false }
        do {
            let res = try await model.client.fleetClaimTask(title: title, project: selectedProjectChannel)
            quickTaskTitle = ""
            showingQuickTaskBar = false
            showToast("Started “\(res.session?.title ?? title)” in Paseo ✓")
            await refresh()
        } catch let error as DaemonError {
            showToast(SupervisorFormat.failureNote(error).text, isError: true)
        } catch {
            showToast("Couldn't start task in Paseo.", isError: true)
        }
    }

    private func openContext(for card: SupervisorCard) {
        if card.kind == "preference" {
            activeSheet = .preferences
            return
        }
        let threads = state?.snapshot?.threads ?? []
        let key = card.threadKey ?? card.threadKeys.first
        let question = card.questionId.flatMap { qid in model.latestFleetState?.questions.first(where: { $0.id == qid }) }
        let fallbackPR: FleetPR? = (card.prRef != nil || card.prUrl != nil || card.prContext != nil)
            ? FleetPR(
                ref: card.prContext?.ref ?? card.prRef,
                url: card.prContext?.url ?? card.prUrl,
                title: card.prContext?.title,
                bodySummary: card.prContext?.bodySummary,
                additions: card.prContext?.additions,
                deletions: card.prContext?.deletions,
                changedFiles: card.prContext?.changedFiles,
                files: card.prContext?.files ?? [],
                ci: (card.prContext?.ciState ?? card.ciState).map { FleetCI(state: $0) }
            )
            : nil
        if let key {
            let cleanSession = card.sessionTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
            let thread = threads.first(where: { $0.key == key })
                ?? FleetThread(
                    key: key,
                    title: (cleanSession?.isEmpty == false ? cleanSession : nil) ?? card.headline,
                    workspace: SupervisorFormat.cleanWorkspace(card.workspace),
                    repo: card.repo,
                    branch: card.branch,
                    pr: fallbackPR,
                    lastAgentText: card.agentSummary
                )
            openThread = ThreadPresentation(thread: thread, question: question, card: card)
            actionNote = nil
        } else if let question {
            openThread = ThreadPresentation(
                thread: FleetThread(
                    key: "fleet:\(question.id)",
                    title: card.sessionTitle ?? card.headline,
                    pr: fallbackPR,
                    lastAgentText: card.agentSummary
                ),
                question: question,
                card: card
            )
            actionNote = nil
        }
    }

    // MARK: - Loading and Mutations

    @discardableResult
    private func accept(_ sequence: Int, _ fresh: FleetState) -> Bool {
        guard sequence >= applied else { return false }
        applied = sequence
        let previousDeck = displayedCards.map(\.id)
        let filtered = model.acceptFleetState(fresh)
        state = filtered
        loadError = nil
        lastLoadFailed = false
        reconcileFocus(previousIDs: previousDeck)
        applyRequestedFocus(model.requestedFocusCardID)
        applyRequestedContextOpen(cardID: model.requestedOpenContextCardID, threadKey: model.requestedOpenThreadKey)
        return true
    }

    private func applyRequestedFocus(_ cardID: String?) {
        guard let cardID, !cardID.isEmpty else { return }
        guard let idx = displayedCards.firstIndex(where: { $0.id == cardID || $0.questionId == cardID }) else { return }
        focusCard(displayedCards[idx].id)
        model.requestedFocusCardID = nil
    }

    private func applyRequestedContextOpen(cardID: String?, threadKey: String?) {
        // Consumed by whichever request handler runs first, so the sheet a
        // link presents below is never the one it closes.
        if PushRouter.shared.dismissesSheets {
            PushRouter.shared.dismissesSheets = false
            activeSheet = nil
            openThread = nil
        }
        let cleanCardID = cardID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanThreadKey = threadKey?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (cleanCardID?.isEmpty == false) || (cleanThreadKey?.isEmpty == false) else {
            retriedContextOpenKey = nil
            return
        }
        guard state != nil else { return }

        if let targetID = cleanCardID, !targetID.isEmpty,
           let matchedCard = cards.first(where: { $0.id == targetID || $0.questionId == targetID }) {
            applyRequestedFocus(matchedCard.id)
            if matchedCard.threadKey == nil && matchedCard.threadKeys.isEmpty {
                navPath.append(NeedsYouRoute(cardID: matchedCard.id))
            } else {
                openContext(for: matchedCard)
            }
            retriedContextOpenKey = nil
            model.requestedOpenContextCardID = nil
            model.requestedOpenThreadKey = nil
            return
        }

        if let key = cleanThreadKey, !key.isEmpty,
           let matchedCard = cards.first(where: { $0.threadKey == key || $0.threadKeys.contains(key) }) {
            applyRequestedFocus(matchedCard.id)
            openContext(for: matchedCard)
            retriedContextOpenKey = nil
            model.requestedOpenContextCardID = nil
            model.requestedOpenThreadKey = nil
            return
        }

        // Warm launch: `state` may predate the incoming push notification.
        // Fetch fresh fleet state once before falling back or clearing.
        let requestSig = "\(cleanCardID ?? "")|\(cleanThreadKey ?? "")"
        if retriedContextOpenKey != requestSig {
            retriedContextOpenKey = requestSig
            Task { await refresh() }
            return
        }

        retriedContextOpenKey = nil
        if let key = cleanThreadKey, !key.isEmpty {
            let thread = state?.snapshot?.threads.first(where: { $0.key == key })
                ?? FleetThread(key: key, title: SupervisorFormat.formatOpaqueKey(key))
            openThread = ThreadPresentation(thread: thread)
            actionNote = nil
        }
        model.requestedOpenContextCardID = nil
        model.requestedOpenThreadKey = nil
    }

    private func reject(_ sequence: Int, _ error: DaemonError) {
        guard sequence >= applied else { return }
        applied = sequence
        loadError = error
        lastLoadFailed = !SupervisorFormat.isUnavailable(error)
    }

    private func nextSequence() -> Int {
        issued += 1
        return issued
    }

    private func refresh() async {
        let sequence = nextSequence()
        async let freshModelSettings = try? model.client.modelSettings()
        async let freshLoadBalancer = try? model.client.fetchLoadBalancerStatus(forceRefresh: false)
        async let freshHierarchy = try? model.client.fleetHierarchy(limit: 60)
        async let freshPortfolio = try? model.client.fleetPortfolio(limit: 60)
        async let freshBudget = try? model.client.budget()
        async let freshWalkthrough = try? model.client.fleetWalkthrough()
        async let freshRequests: Void = model.refreshRequests(force: false)
        async let freshEffort: Void = model.refreshSupervisorReasoningEffort()
        do {
            let fresh = try await model.client.fleetState()
            if accept(sequence, fresh) {
                // A successful, current state read is proof that the previous
                // transient error/banner is no longer current. An older
                // response discarded by accept must not erase a newer refusal.
                statusNote = nil
                showsAllBanners = false
            }
        } catch let error as DaemonError {
            reject(sequence, error)
        } catch {
            reject(sequence, .transport(error))
        }
        if let updatedModels = await freshModelSettings {
            modelSettings = updatedModels
        }
        let updatedLoadBalancer = await freshLoadBalancer
        if sequence >= applied { loadBalancerStatus = updatedLoadBalancer }
        if let updatedHierarchy = await freshHierarchy {
            model.latestFleetHierarchy = updatedHierarchy
        }
        if let updatedPortfolio = await freshPortfolio {
            model.latestFleetPortfolio = updatedPortfolio
        }
        if let updatedBudget = await freshBudget {
            budgetStatus = updatedBudget
        }
        if let updatedWalkthrough = await freshWalkthrough {
            walkthrough = updatedWalkthrough
        }
        _ = await (freshRequests, freshEffort)
        await refreshCatchUp()
        WatchBridge.shared.scheduleSnapshot()
    }

    private func refreshCatchUp() async {
        if let at = catchUpFetchedAt, Date().timeIntervalSince(at) < 120 { return }
        catchUpFetchedAt = Date()
        if let fresh = try? await model.client.fleetCatchUp() {
            catchUp = fresh.seenToken.at == dismissedCatchUpAt ? nil : fresh
        }
    }

    private func quickTopUpBudget(amount: Double) async {
        guard !budgetBusy else { return }
        budgetBusy = true
        defer { budgetBusy = false }
        do {
            let updated = try await model.client.updateBudget(BudgetUpdate(addUsdToday: amount))
            budgetStatus = updated
            showToast(String(format: "Added +$%.2f today ($%.2f remaining) ✓", amount, max(0, updated.remainingUsd)))
        } catch {
            showToast(BudgetSettingsErrorCopy.saveMessage(for: error), isError: true)
        }
    }

    private func moveWalkthrough(_ operation: String) async {
        guard let current = walkthrough?.currentId else { return }
        do {
            walkthrough = try await model.client.fleetWalkthrough(operation: operation, expectedId: current)
        } catch {
            statusNote = .init(text: "Needs You changed. Refreshing the shared walkthrough.", isAlert: true)
            walkthrough = try? await model.client.fleetWalkthrough()
        }
    }

    private func selectModelPreference(
        preference: String,
        modelSource: String? = nil,
        anthropicModel: String? = nil,
        openaiModel: String? = nil,
        claudeCliModel: String? = nil,
        codexCliModel: String? = nil
    ) async {
        guard !isSwitchingModel else { return }
        isSwitchingModel = true
        defer { isSwitchingModel = false }
        let update = ModelSettingsUpdate(
            preference: preference,
            modelSource: modelSource,
            anthropicModel: anthropicModel,
            openaiModel: openaiModel,
            claudeCliModel: claudeCliModel,
            codexCliModel: codexCliModel
        )
        do {
            let saved = try await model.client.updateModelSettings(update)
            modelSettings = saved
            guard preference == "auto" || saved.active.provider == preference else {
                showToast("The hub couldn’t switch providers. Check Model settings.", isError: true)
                return
            }
            if let requested = update.unconfirmedSelection(in: saved) {
                showToast("The hub didn’t confirm \(requested). Check Model settings.", isError: true)
                return
            }
            statusNote = nil
            await model.refreshSupervisorReasoningEffort()
            showToast("Switched to \(saved.active.provider ?? preference) · \(saved.active.model ?? "Default")")
        } catch let error as DaemonError {
            statusNote = SupervisorFormat.failureNote(error)
            showToast(SupervisorFormat.failureNote(error).text, isError: true)
        } catch {
            statusNote = .init(text: "Couldn't switch models.", isAlert: true)
            showToast("Couldn't switch models.", isError: true)
        }
    }

    private func scan() async {
        guard !scanning else { return }
        scanning = true
        statusNote = nil
        defer { scanning = false }
        do {
            let fresh = try await model.client.fleetScan()
            accept(nextSequence(), fresh)
            showToast("Scan complete")
        } catch let error as DaemonError {
            statusNote = SupervisorFormat.isTimeout(error)
                ? .init(text: "The scan is taking a while. It will update automatically when ready.", isAlert: false)
                : .init(text: SupervisorFormat.errorCopy(error).headline, isAlert: true)
            await refresh()
        } catch {
            await refresh()
        }
    }

    private func requestMode(_ mode: FleetMode) {
        guard !modeBusy, state?.mode != mode.rawValue else { return }
        if mode == .auto { confirmAuto = true } else { Task { await setMode(mode) } }
    }

    private func setMode(_ mode: FleetMode) async {
        guard !modeBusy, state?.mode != mode.rawValue else { return }
        modeBusy = true
        statusNote = nil
        defer { modeBusy = false }
        do {
            let fresh = try await model.client.fleetSetMode(mode)
            accept(nextSequence(), fresh)
            showToast("Mode: \(SupervisorFormat.modeLabel(mode))")
        } catch let error as DaemonError {
            statusNote = .init(text: SupervisorFormat.errorCopy(error).headline, isAlert: true)
            showToast(SupervisorFormat.errorCopy(error).headline, isError: true)
        } catch {
            statusNote = .init(text: "Can't reach OpenAGI.", isAlert: true)
            showToast("Can't reach OpenAGI.", isError: true)
        }
    }

    private func batchAct(op: String, filter: String? = nil) async {
        guard !batchBusy else { return }
        batchBusy = true
        statusNote = nil
        defer { batchBusy = false }
        do {
            let res = try await model.client.fleetBatchCards(op: op, filter: filter)
            if let fresh = res.state {
                accept(nextSequence(), fresh)
            } else {
                await refresh()
            }
            let detail = res.result?.detail ?? "Batch action completed."
            let isErr = res.result?.ok == false
            statusNote = .init(text: detail, isAlert: isErr)
            showToast(detail, isError: isErr)
        } catch let error as DaemonError {
            let note = SupervisorFormat.failureNote(error)
            statusNote = note
            showToast(note.headline, isError: true)
        } catch {
            statusNote = .init(text: "Can't reach OpenAGI.", isAlert: true)
            showToast("Can't reach OpenAGI.", isError: true)
        }
    }

    private func optimisticToastText(for card: SupervisorCard, action: SupervisorCardAction) -> String {
        let prShort = SupervisorFormat.prNumber(card.prRef) ?? "PR"
        let lowerLabel = action.label.lowercased()
        let lowerOp = action.op.lowercased()
        if lowerOp == "watch_ci" || action.value == "watch_ci" || lowerLabel.contains("watch ci") {
            return "Watching CI on \(prShort) — I'll ping you when green"
        }
        if lowerOp == "merge" {
            return "Merging \(prShort)…"
        }
        if lowerOp == "defer" {
            return "Snoozed. It comes back later."
        }
        if lowerOp == "dismiss" || lowerLabel == "got it" {
            return CardFollowUp.isNotice(card) ? "Cleared" : "Dismissed"
        }
        if lowerOp == "archive_session" || lowerLabel.contains("archive") || action.value?.lowercased() == "archive" {
            return "Archiving chat in Paseo…"
        }
        if lowerOp == "fix_ci" {
            return "Asked agent to fix CI"
        }
        if lowerOp == "approve" || lowerLabel.contains("approve") {
            return "Approved"
        }
        if lowerLabel == "proceed" || action.value?.lowercased() == "proceed" {
            return "Sent Proceed"
        }
        if lowerLabel == "archive" || action.value?.lowercased() == "archive" {
            return "Archived session"
        }
        if lowerLabel == "mark done" || action.value?.lowercased() == "mark done" {
            return "Marked done"
        }
        if lowerOp == "reply" || lowerOp == "answer" {
            return "Sending reply…"
        }
        return "\(action.label)…"
    }

    @discardableResult
    private func act(_ card: SupervisorCard, action: SupervisorCardAction, confirmed: Bool = false, images: [ChatAttachment] = []) async -> Bool {
        guard !inFlightCardIDs.contains(card.id) else { return false }
        // "Review N questions" is a local walkthrough, never a POST; item
        // answers go through fleetAnswerCardItems.
        guard !DecisionContract.walkthroughOps.contains(action.op.lowercased()) else { return false }
        if completedDecisionID == card.id { completedDecisionID = nil }
        inFlightCardIDs.insert(card.id)
        let rollback = model.markCardActedOptimistically(cardID: card.id, questionID: card.questionId)
        showToast(optimisticToastText(for: card, action: action))
        statusNote = nil
        var unlocked = false
        let unlockCard = {
            guard !unlocked else { return }
            unlocked = true
            inFlightCardIDs.remove(card.id)
            if busyCardID == card.id { busyCardID = nil }
        }
        defer { unlockCard() }

        let noteTargetID = card.questionId ?? card.id
        let daemonHasCards = !(state?.cards.isEmpty ?? true)
        do {
            // One key per tap (a second tap on the same card is already
            // blocked by inFlightCardIDs), and the decision as shown.
            let result = try await model.client.fleetActCard(
                id: card.id,
                op: action.op,
                value: action.value,
                confirmed: confirmed,
                images: images,
                idempotencyKey: SupervisorDeviceAction.newID(prefix: "ios"),
                expected: SupervisorActionTarget(cardId: card.id, revision: card.revision, headline: card.headline,
                                                 prRef: card.prRef, headSha: card.headSha).expected
            )
            let note = SupervisorFormat.cardActNote(result)
            questionNote = (noteTargetID, note)
            if note.isAlert {
                model.rollbackCardActed(rollback)
                statusNote = note
                showToast(note.headline, isError: true)
            } else {
                completedDecisionID = card.id
                let undoKey = (result.status == "archived_session") ? (card.threadKey ?? card.threadKeys.first) : nil
                showToast(note.text, isError: false, undoThreadKey: undoKey)
            }
            // Unlock before any background refresh so a slow daemon refresh
            // after a failed tap never disables retry buttons on the card.
            unlockCard()
            if let fresh = result.state {
                accept(nextSequence(), fresh)
            } else {
                await refresh()
            }
            return !note.isAlert
        } catch DaemonError.notFound where !daemonHasCards && card.questionId != nil {
            // Older daemon fallback: translate card action to legacy /fleet/api/questions/:id.
            if let qid = card.questionId, let q = state?.questions.first(where: { $0.id == qid }) {
                let ok: Bool
                if action.op == "defer" || action.op == "dismiss" {
                    ok = await decide(q, answer: nil)
                } else if action.op.lowercased() == "reply", let replyText = action.value {
                    ok = await replyToQuestion(q, text: replyText)
                } else {
                    ok = await decide(q, answer: action.value ?? SupervisorFormat.answerOptions(q).first)
                }
                if !ok {
                    model.rollbackCardActed(rollback)
                }
                if ok { completedDecisionID = card.id }
                return ok
            }
            model.rollbackCardActed(rollback)
            return false
        } catch let refusal as FleetCardActRefusal {
            // OpenAGI was reached and said no (or answered unreadably): its
            // own reason, never "can't reach". When a 409 `stale` includes fresh
            // state, apply it immediately so already-answered cards disappear
            // and genuinely changed cards update their revision without looping.
            if !refusal.isAlreadyHandled {
                model.rollbackCardActed(rollback)
            }
            let note = SupervisorFormat.refusalNote(refusal, op: action.op)
            statusNote = note
            questionNote = (noteTargetID, note)
            showToast(note.headline, isError: note.isAlert)
            unlockCard()
            if let fresh = refusal.state {
                accept(nextSequence(), fresh)
            } else {
                await refresh()
            }
            return false
        } catch let error as DaemonError {
            if error != .conflict && error != .notFound {
                model.rollbackCardActed(rollback)
            }
            let note = SupervisorFormat.failureNote(error)
            statusNote = note
            questionNote = (noteTargetID, note)
            showToast(note.headline, isError: true)
            unlockCard()
            if error == .conflict || error == .notFound { await refresh() }
            return false
        } catch {
            model.rollbackCardActed(rollback)
            let note = SupervisorFormat.Note(text: "Can't reach OpenAGI.", isAlert: true)
            statusNote = note
            questionNote = (noteTargetID, note)
            showToast(note.headline, isError: true)
            return false
        }
    }

    @discardableResult
    private func replyToQuestion(_ question: FleetQuestion, text: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, busyQuestionID == nil else { return false }
        busyQuestionID = question.id
        questionNote = nil
        let rollback = model.markCardActedOptimistically(cardID: "question:\(question.id)", questionID: question.id)
        defer { busyQuestionID = nil }
        do {
            let result = try await model.client.fleetReply(questionID: question.id, reply: trimmed)
            let note = SupervisorFormat.deliveryNote(result.delivery, fallback: "Sent reply.")
            if note.isAlert {
                model.rollbackCardActed(rollback)
            }
            questionNote = (question.id, note)
            statusNote = note
            showToast(note.headline, isError: note.isAlert)
            if let fresh = result.state { accept(nextSequence(), fresh) } else { await refresh() }
            return !note.isAlert
        } catch let error as DaemonError {
            if error != .conflict && error != .notFound {
                model.rollbackCardActed(rollback)
            }
            let note = SupervisorFormat.failureNote(error)
            questionNote = (question.id, note)
            statusNote = note
            showToast(note.headline, isError: true)
            if error == .conflict || error == .notFound { await refresh() }
            return false
        } catch {
            model.rollbackCardActed(rollback)
            let note = SupervisorFormat.Note(text: "Can't reach OpenAGI.", isAlert: true)
            questionNote = (question.id, note)
            statusNote = note
            showToast(note.headline, isError: true)
            return false
        }
    }

    // answer == nil is a dismissal.
    @discardableResult
    private func decide(_ question: FleetQuestion, answer: String?) async -> Bool {
        guard busyQuestionID == nil else { return false }
        busyQuestionID = question.id
        questionNote = nil
        let rollback = model.markCardActedOptimistically(cardID: "question:\(question.id)", questionID: question.id)
        defer { busyQuestionID = nil }
        do {
            let result: FleetMutationResult
            if let answer {
                result = try await model.client.fleetAnswer(questionID: question.id, answer: answer)
            } else {
                result = try await model.client.fleetDismiss(questionID: question.id)
            }
            let note = answer == nil
                ? SupervisorFormat.Note(text: "Saved for later.", isAlert: false)
                : SupervisorFormat.deliveryNote(result.delivery, fallback: "Answered.")
            if note.isAlert {
                model.rollbackCardActed(rollback)
            }
            questionNote = (question.id, note)
            statusNote = note
            showToast(note.headline, isError: note.isAlert)
            if let fresh = result.state { accept(nextSequence(), fresh) } else { await refresh() }
            return !note.isAlert
        } catch let error as DaemonError {
            if error != .conflict && error != .notFound {
                model.rollbackCardActed(rollback)
            }
            let note = SupervisorFormat.failureNote(error)
            questionNote = (question.id, note)
            statusNote = note
            showToast(note.headline, isError: true)
            if error == .conflict || error == .notFound { await refresh() }
            return false
        } catch {
            model.rollbackCardActed(rollback)
            let note = SupervisorFormat.Note(text: "Can't reach OpenAGI.", isAlert: true)
            questionNote = (question.id, note)
            statusNote = note
            showToast(note.headline, isError: true)
            return false
        }
    }

    private func send(_ action: FleetAction) async {
        guard busyActionID == nil else { return }
        busyActionID = action.id
        actionNote = nil
        actionNoteThread = openThread?.thread.key
        defer { busyActionID = nil }
        do {
            let result = try await model.client.fleetSendAction(id: action.id)
            let note = SupervisorFormat.deliveryNote(result.delivery, fallback: "Sent.")
            actionNote = (action.id, note)
            statusNote = note
            showToast(note.headline, isError: note.isAlert)
            if let fresh = result.state { accept(nextSequence(), fresh) } else { await refresh() }
        } catch let error as DaemonError {
            let note = SupervisorFormat.failureNote(error)
            actionNote = (action.id, note)
            showToast(note.headline, isError: true)
            if error == .conflict || error == .notFound { await refresh() }
        } catch {
            actionNote = (action.id, .init(text: "Can't reach OpenAGI.", isAlert: true))
            showToast("Can't reach OpenAGI.", isError: true)
        }
    }

    private func updatePreferences(cadence: String?, mergePolicy: String?,
                                   autoApprove: Bool? = nil,
                                   allowAdminMergeOnOwnerApproval: Bool? = nil,
                                   defaultPermittedNudges: String? = nil,
                                   vetoSlice: String?, vetoActionID: String?,
                                   defaultAgentLocation: String? = nil) async {
        do {
            let fresh = try await model.client.fleetUpdatePreferences(
                cadence: cadence,
                mergePolicy: mergePolicy,
                autoApprove: autoApprove,
                allowAdminMergeOnOwnerApproval: allowAdminMergeOnOwnerApproval,
                defaultPermittedNudges: defaultPermittedNudges,
                vetoSlice: vetoSlice,
                vetoActionID: vetoActionID,
                defaultAgentLocation: defaultAgentLocation
            )
            accept(nextSequence(), fresh)
            statusNote = .init(text: vetoSlice != nil ? "Turned off automatic handling for that slice." : "Preferences updated.", isAlert: false)
        } catch let error as DaemonError {
            statusNote = SupervisorFormat.failureNote(error)
        } catch {
            statusNote = .init(text: "Can't reach OpenAGI.", isAlert: true)
        }
    }
}

// MARK: - Claude Duet Decision Card Deck

private struct SupervisorCardDeckView: View {
    let cards: [SupervisorCard]
    let draftsVersion: Int
    let onRequestAnswer: (NeedsYouAnswerComposerRequest) -> Void
    let index: Int
    let focusedCardID: String?
    let busyCardID: String?
    let onSelectIndex: (Int) -> Void
    let onCollapse: () -> Void
    let onOpenAll: () -> Void
    let onOpenDecision: (SupervisorCard) -> Void
    let onOpenContext: (SupervisorCard) -> Void
    let onReplyInChat: (SupervisorCard) -> Void
    let onClearFocus: (SupervisorCard) -> Void
    let onAct: (SupervisorCard, SupervisorCardAction) -> Void

    private var card: SupervisorCard { cards[index] }
    private var isBusy: Bool { busyCardID == card.id }
    private var hasThreadContext: Bool {
        card.threadKey != nil || !card.threadKeys.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Give metadata its own row, independent of the paging controls.
            FlowLayout(spacing: 6) {
                let isFailureBadge = card.kind == "ci_failed" || ["FAILURE", "ERROR"].contains(card.ciState?.uppercased() ?? "")
                Text((card.kindLabel ?? "Needs you").uppercased())
                    .font(.caption.weight(.bold))
                    .foregroundStyle(isFailureBadge ? Theme.alert : (card.risky ? Theme.caution : Theme.live))
                    .fixedSize(horizontal: false, vertical: true)
                let projBadge = SupervisorChannelGrouping.normalizeProject(
                    explicit: card.project,
                    repo: card.repo,
                    workspace: card.workspace
                )
                if projBadge != "general" {
                    Text("#\(projBadge)")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            HStack(spacing: 6) {
                if cards.count > 1 {
                    Text("· \(index + 1)/\(cards.count)")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .monospacedDigit()
                        .fixedSize()
                }

                Spacer(minLength: 4)

                if cards.count > 1 {
                    HStack(spacing: 0) {
                        Button {
                            onSelectIndex(index - 1)
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.callout.weight(.semibold))
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                        .disabled(index == 0)
                        .opacity(index == 0 ? 0.35 : 1)
                        .accessibilityLabel("Previous decision")

                        Button {
                            onSelectIndex(index + 1)
                        } label: {
                            Image(systemName: "chevron.right")
                                .font(.callout.weight(.semibold))
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                        .disabled(index >= cards.count - 1)
                        .opacity(index >= cards.count - 1 ? 0.35 : 1)
                        .accessibilityLabel("Next decision")
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.ink)
                }

                // One menu for putting the card away: Hide only folds the
                // deck on this phone, Later snoozes it, Dismiss (confirmed)
                // closes it for good.
                Menu {
                    Button("Hide cards", systemImage: "chevron.down") {
                        onCollapse()
                    }
                    .accessibilityIdentifier("supervisor-collapse-deck")
                    if cards.count > 1 {
                        Button("See all \(cards.count) decisions", systemImage: "list.bullet") {
                            onOpenAll()
                        }
                        .accessibilityIdentifier("supervisor-open-all")
                    }
                    if CardFollowUp.isPreference(card) {
                        Divider()
                        let keep = CardFollowUp.keep(for: card)
                        Button(keep.label, systemImage: "hand.raised") {
                            onAct(card, keep)
                        }
                        .disabled(isBusy)
                        .accessibilityIdentifier("supervisor-card-keep-\(card.id)")
                    } else if !CardFollowUp.isNotice(card) {
                        Divider()
                        Button("Later", systemImage: "clock") {
                            onAct(card, CardFollowUp.later)
                        }
                        .disabled(isBusy)
                        .accessibilityIdentifier("supervisor-card-later-\(card.id)")
                        Button("Dismiss…", systemImage: "xmark.circle", role: .destructive) {
                            onAct(card, CardFollowUp.dismiss)
                        }
                        .disabled(isBusy)
                        .accessibilityIdentifier("supervisor-dismiss-card-\(card.id)")
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.body)
                        .foregroundStyle(Theme.muted)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("More for this decision")
                .accessibilityIdentifier("supervisor-card-more")
            }

            Button { onOpenDecision(card) } label: {
                VStack(alignment: .leading, spacing: 5) {
                    Text(card.decisionHeadline ?? card.headline)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if card.hasQuestionWalkthrough {
                        let _ = draftsVersion
                        QuestionItemsCompactList(
                            card: card,
                            drafts: QuestionItemsDraftStore.shared.drafts(questionID: card.questionId ?? card.id, items: card.questionItems)
                        )
                    } else if let preview = card.decisionView?.goal.text ?? card.brief?.context ?? card.decisionFact ?? card.summary {
                        Text(preview)
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Label("View decision", systemImage: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.live)
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("supervisor-question-context-\(card.questionId ?? card.id)")

            // An option is offered once, as its button: when the decision
            // contract owns concrete choice buttons, omit separate quick-reply
            // pills so the card never stacks two competing approve/hold rows.
            let quickReplies = DecisionContract.quickReplies(for: card)
            let contractHasChoices = card.decisionView != nil && DecisionContract.ownsActions(card) && !DecisionContract.choices(for: card).isEmpty
            if card.canReply, !quickReplies.isEmpty, !contractHasChoices, !card.hasQuestionWalkthrough, card.kind != "preference", card.kind != "merge_ready", card.kind != "pr_ready" {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(quickReplies.prefix(3).enumerated()), id: \.offset) { _, quickReply in
                            Button {
                                onAct(card, SupervisorCardAction(op: "reply", label: quickReply, value: quickReply))
                            } label: {
                                Text(quickReply)
                                    .font(Theme.Typography.caption)
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(1)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(Theme.canvas, in: Capsule())
                                    .overlay(Capsule().strokeBorder(Theme.edge.opacity(0.6), lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .disabled(isBusy)
                        }
                    }
                }
            }

            // Action bar
            cardActions
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: ChatColumn.maxWidth, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(Theme.edge.opacity(0.6), lineWidth: 1)
        )
        .contentShape(Rectangle())
        // The swipe takes priority over the card's buttons and body once a
        // finger moves 24 pt, so it works from anywhere on the card (the
        // headline is a button). A tap never starts a drag, so buttons still
        // tap; a simultaneous gesture let the headline's tap fire on every
        // swipe and open the thread.
        .highPriorityGesture(
            DragGesture(minimumDistance: 24, coordinateSpace: .local)
                .onEnded { value in
                    // Decision choices have their own horizontal scroll surface.
                    // Keep card paging off for those cards so a swipe toward an
                    // offscreen answer cannot advance to a different decision.
                    guard cards.count > 1,
                          DecisionContract.choices(for: card).isEmpty,
                          abs(value.translation.width) > abs(value.translation.height) * 1.2 else { return }
                    if value.translation.width < -28, index < cards.count - 1 {
                        onSelectIndex(index + 1)
                    } else if value.translation.width > 28, index > 0 {
                        onSelectIndex(index - 1)
                    }
                },
            including: DecisionContract.choices(for: card).isEmpty ? .all : .subviews
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("supervisor-card-deck")
    }

    @ViewBuilder
    private var cardActions: some View {
        let isCompletionOrOpenCard = card.kind == "completed" || card.primaryAction?.op == "open_chat"
        if card.usesLiveMerge { LiveMergeControl(card: card, busy: isBusy).id(card.id) }
        if card.hasQuestionWalkthrough {
            questionItemsCardActions
        } else if DecisionContract.ownsActions(card) && !isCompletionOrOpenCard {
            contractCardActions
        } else {
            legacyCardActions
        }
    }

    /// An ask with several questions: "Review N questions" opens the
    /// walkthrough (it sends nothing), then Details and Later. No group
    /// answer, and no button that applies the recommendations.
    private var questionItemsCardActions: some View {
        return HStack(spacing: 8) {
            DeckPillButton(title: QuestionItemsText.reviewLabel(card.questionItemsCounts), filled: true, enabled: !isBusy) {
                onAct(card, SupervisorCardAction(op: "review_items", label: QuestionItemsText.reviewLabel(card.questionItemsCounts)))
            }
            .accessibilityIdentifier("supervisor-card-review-items-\(card.id)")
            if hasThreadContext {
                DeckPillButton(title: "Details", filled: false, enabled: true) {
                    onOpenContext(card)
                }
                .accessibilityIdentifier("supervisor-card-review-\(card.id)")
            }
            Spacer(minLength: 0)
            DeckPillButton(title: "Later", filled: false, enabled: !isBusy) {
                onAct(card, CardFollowUp.later)
            }
            .accessibilityIdentifier("supervisor-card-secondary-\(card.id)")
        }
    }

    /// Buttons under the decision contract: each option once (the
    /// recommended one filled and tagged, a bypass captioned), then Reply,
    /// Details and Dismiss. Reply opens the Supervisor composer empty.
    private var contractCardActions: some View {
        let choices = DecisionContract.choices(for: card)
        return VStack(alignment: .leading, spacing: 8) {
            if !choices.isEmpty {
                // Long decision labels must remain readable without making the
                // card taller than the iPhone chat viewport. Keep each choice
                // at its intrinsic width and let the owner pan horizontally.
                ScrollView(.horizontal, showsIndicators: true) {
                    HStack(spacing: 8) {
                        ForEach(Array(choices.enumerated()), id: \.element.id) { index, choice in
                            DecisionChoiceButton(
                                choice: choice,
                                enabled: !isBusy,
                                horizontallyScrollable: true
                            ) {
                                if choice.action.needsCustomInput {
                                    onRequestAnswer(NeedsYouAnswerComposerRequest(card: card, action: choice.action))
                                } else {
                                    onAct(card, choice.action)
                                }
                            }
                            .accessibilityIdentifier("supervisor-card-choice-\(index)")
                        }
                    }
                    .padding(.vertical, 2)
                }
                .accessibilityIdentifier("supervisor-card-choice-strip")
            }
            HStack(spacing: 8) {
                if card.canReply || hasThreadContext {
                    DeckPillButton(title: "Reply", filled: false, enabled: !isBusy) {
                        onReplyInChat(card)
                    }
                    .accessibilityIdentifier("supervisor-card-reply-\(card.id)")
                }
                if hasThreadContext {
                    DeckPillButton(title: "Details", filled: false, enabled: true) {
                        onOpenContext(card)
                    }
                    .accessibilityIdentifier("supervisor-card-review-\(card.id)")
                }
                Spacer(minLength: 0)
                // Dismiss lives in the card's More menu and is confirmed.
                DeckPillButton(title: "Later", filled: false, enabled: !isBusy) {
                    onAct(card, CardFollowUp.later)
                }
                .accessibilityIdentifier("supervisor-card-secondary-\(card.id)")
            }
        }
    }

    /// The card's own secondary action, labelled for what it does: Later
    /// snoozes; a real dismiss says so and is confirmed before it is sent.
    private var secondaryButton: some View {
        let secondary = card.secondaryAction.flatMap { card.replacesMerge($0) ? nil : $0 } ?? CardFollowUp.later
        let isDismiss = CardFollowUp.isDismiss(secondary)
        let title = CardFollowUp.isLater(secondary) ? "Later" : (isDismiss ? "Dismiss…" : secondary.label)
        return DeckPillButton(title: title, filled: false, enabled: !isBusy) {
            onAct(card, CardFollowUp.isLater(secondary) ? CardFollowUp.later : secondary)
        }
        .accessibilityIdentifier("supervisor-card-secondary-\(card.id)")
    }

    @ViewBuilder
    private var legacyCardActions: some View {
        let isCompletionOrOpenCard = card.kind == "completed" || card.primaryAction?.op == "open_chat"
        let isExplicitActionCard = card.kind == "merge_ready" || card.kind == "pr_ready"
            || card.kind == "ci_failed" || card.kind == "preference"
            || card.primaryAction?.op == "merge" || card.primaryAction?.op == "fix_ci"
            || card.primaryAction?.op == "preference" || card.primaryAction?.op == "set_preference"

        FlowLayout(spacing: 8) {
            if isCompletionOrOpenCard, hasThreadContext {
                DeckPillButton(title: card.primaryAction?.label ?? "View Chat", filled: true, enabled: !isBusy) {
                    onOpenContext(card)
                }
                .accessibilityIdentifier("supervisor-card-review-\(card.id)")

                if card.canReply {
                    DeckPillButton(title: "Reply", filled: false, enabled: !isBusy) {
                        onReplyInChat(card)
                    }
                    .accessibilityIdentifier("supervisor-card-reply-\(card.id)")
                }

                // A notice: clearing it loses nothing, so it is one tap.
                DeckPillButton(title: "Done", filled: false, enabled: !isBusy) {
                    onAct(card, SupervisorCardAction(op: "dismiss", label: "Done", value: "dismiss"))
                }
                .accessibilityIdentifier("supervisor-card-secondary-\(card.id)")
            } else if isExplicitActionCard, let primary = card.primaryAction, !primary.label.isEmpty {
                if !card.replacesMerge(primary) {
                    DeckPillButton(title: busyCardID == card.id ? "Working…" : primary.label, filled: true, enabled: !isBusy) {
                        onAct(card, primary)
                    }
                    .accessibilityIdentifier("supervisor-card-primary-\(card.id)")
                }

                let extra = card.extraActions.first(where: { $0.op != "defer" && $0.op != "dismiss" && !$0.label.isEmpty && !card.replacesMerge($0) })
                if let extra {
                    DeckPillButton(title: extra.label, filled: false, enabled: !isBusy) {
                        onAct(card, extra)
                    }
                    .accessibilityIdentifier("supervisor-card-extra-\(card.id)")
                }

                if card.kind != "preference" {
                    DeckPillButton(title: "Reply", filled: false, enabled: !isBusy) {
                        onReplyInChat(card)
                    }
                    .accessibilityIdentifier("supervisor-card-reply-\(card.id)")
                }

                secondaryButton
            } else if hasThreadContext {
                // Thread-backed agent decision: keep raw ambiguous "yes"/"no"
                // inside the Duet detail sheet after reading thread activity,
                // or let the owner reply naturally in the chat composer.
                DeckPillButton(title: "Review & decide", filled: true, enabled: !isBusy) {
                    onOpenContext(card)
                }
                .accessibilityIdentifier("supervisor-card-review-\(card.id)")

                DeckPillButton(title: "Reply in chat", filled: false, enabled: !isBusy) {
                    onReplyInChat(card)
                }
                .accessibilityIdentifier("supervisor-card-reply-\(card.id)")

                secondaryButton
            } else {
                // Fleet-wide question without a specific thread
                ForEach(Array(card.options.filter { !card.replacesMerge($0) }.prefix(2).enumerated()), id: \.offset) { idx, option in
                    DeckPillButton(title: option, filled: idx == 0, enabled: !isBusy) {
                        if option == "Answer question" {
                            onReplyInChat(card)
                        } else if option == "Review plan", card.plan != nil {
                            onOpenDecision(card)
                        } else if NeedsYouInputDetector.requiresCustomInput(label: option) {
                            let action = SupervisorCardAction(op: "answer", label: option, value: option)
                            onRequestAnswer(NeedsYouAnswerComposerRequest(card: card, action: action))
                        } else {
                            onAct(card, SupervisorCardAction(op: "answer", label: option, value: option))
                        }
                    }
                }
                secondaryButton
            }
        }
    }
}

private struct DeckPillButton: View {
    let title: String
    let filled: Bool
    var enabled = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(Theme.Typography.caption.weight(.semibold))
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .multilineTextAlignment(.center)
                .foregroundStyle(filled ? Color(uiColor: .systemBackground) : (enabled ? Theme.ink : Theme.muted))
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(minHeight: 36)
                .background {
                    Capsule()
                        .fill(filled ? Theme.ink.opacity(enabled ? 1 : 0.4) : Color.clear)
                }
                .overlay {
                    if !filled {
                        Capsule()
                            .strokeBorder(Theme.edge.opacity(enabled ? 0.8 : 0.3), lineWidth: 1)
                    }
                }
                // The capsule stays compact; the tap target is 44 pt.
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }
}

// MARK: - Inline #needs-you Triage Stage

private struct BoardNeedsYouStage: View {
    let cards: [SupervisorCard]
    /// FYIs and completions: shown apart, collapsed, and never counted.
    let updates: [SupervisorCard]
    let inFlightCardIDs: Set<String>
    let scanning: Bool
    let greenMergeableCount: Int
    let onScan: () -> Void
    let onMergeGreen: () -> Void
    let onOpenContext: (SupervisorCard) -> Void
    var onOpenAgentChat: ((SupervisorCard) -> Void)? = nil
    let onReplyInChat: (SupervisorCard) -> Void
    let onAct: (SupervisorCard, SupervisorCardAction) -> Void
    let onBackToGeneral: () -> Void

    /// The decision beside the list on a wide layout.
    @State private var selectedCardID: String?
    @State private var showUpdates = false

    private struct ProjectGroup: Identifiable {
        let project: String
        let cards: [SupervisorCard]
        var id: String { project.lowercased() }
    }

    private var groups: [ProjectGroup] {
        let byID = Dictionary(cards.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let items = cards.map { SupervisorDecisionItem(id: $0.id, project: $0.needsYouProject, headline: $0.headline) }
        return SupervisorChannelGrouping.groupByProject(items).map { group in
            ProjectGroup(project: group.project, cards: group.items.compactMap { byID[$0.id] })
        }
    }

    private var reasons: [String: String] {
        let ordered = groups.flatMap(\.cards)
        var out: [String: String] = [:]
        for (card, reason) in zip(ordered, SupervisorNeedsYouDigest.rowReasons(for: ordered.map(\.needsYouDigest))) {
            if let reason { out[card.id] = reason }
        }
        return out
    }

    var body: some View {
        GeometryReader { geo in
            let isWide = geo.size.width >= 660
            if cards.isEmpty && updates.isEmpty {
                emptyState
            } else if isWide {
                HStack(spacing: 0) {
                    List(selection: $selectedCardID) {
                        listContent(isWide: true)
                    }
                    .listStyle(.plain)
                    .frame(width: min(440, max(320, geo.size.width * 0.42)))
                    Divider()
                    detail(for: selectedCardID, showsTitle: false)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .onAppear(perform: keepASelection)
                .onChange(of: cards.map(\.id)) { _, _ in keepASelection() }
            } else {
                List {
                    listContent(isWide: false)
                }
                .listStyle(.plain)
            }
        }
    }

    private var emptyState: some View {
        VStack(spacing: 12) {
            Image(systemName: "checkmark.circle")
                .font(.system(size: 36, weight: .light))
                .foregroundStyle(Color.green)
            Text("All caught up")
                .font(.headline)
                .foregroundStyle(Theme.ink)
            Text("No agent questions or PR approvals are waiting on you right now.")
                .font(Theme.Typography.secondary)
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
            HStack(spacing: 10) {
                Button("Back to #general", action: onBackToGeneral)
                    .buttonStyle(.borderedProminent)
                Button(scanning ? "Scanning…" : "Scan now", action: onScan)
                    .buttonStyle(.bordered)
                    .disabled(scanning)
            }
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding()
    }

    @ViewBuilder
    private func listContent(isWide: Bool) -> some View {
        let rowReasons = reasons
        Section {
            if cards.isEmpty {
                Text("Nothing is waiting on you.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
            }
        } header: {
            HStack(spacing: 8) {
                Text(cards.isEmpty ? "All caught up" : "\(cards.count) waiting on you")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .textCase(nil)
                Spacer()
                if greenMergeableCount > 0 {
                    Button("Merge green (\(greenMergeableCount))", action: onMergeGreen)
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                }
                Button(scanning ? "Scanning…" : "Scan", action: onScan)
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(scanning)
            }
        }

        ForEach(groups) { group in
            Section {
                ForEach(group.cards) { card in
                    row(card, reason: rowReasons[card.id], isWide: isWide)
                }
            } header: {
                HStack(spacing: 6) {
                    Text(group.project.lowercased() == "general" ? "#general" : "#\(group.project)")
                    Text("\(group.cards.count)")
                        .monospacedDigit()
                        .foregroundStyle(Theme.muted.opacity(0.8))
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Theme.muted)
                .textCase(nil)
                .accessibilityElement(children: .combine)
            }
        }

        if !updates.isEmpty {
            Section {
                // One plain toggle row, then the updates as ordinary rows.
                Button {
                    withAnimation(.easeOut(duration: 0.2)) { showUpdates.toggle() }
                } label: {
                    HStack(spacing: 8) {
                        Text("Updates · no decision needed (\(updates.count))")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .rotationEffect(.degrees(showUpdates ? 90 : 0))
                            .accessibilityHidden(true)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(showUpdates ? "Expanded" : "Collapsed")
                .accessibilityIdentifier("needs-you-updates")
                if showUpdates {
                    ForEach(updates) { card in
                        row(card, reason: nil, isWide: isWide, isUpdate: true)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func row(_ card: SupervisorCard, reason: String?, isWide: Bool, isUpdate: Bool = false) -> some View {
        let label = NeedsYouRowLabel(card: card, reason: reason, isUpdate: isUpdate)
        Group {
            if isWide {
                label.tag(card.id)
            } else {
                NavigationLink(value: NeedsYouRoute(cardID: card.id)) { label }
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            let actions = NeedsYouActions(card: card)
            // Dismiss is confirmed by the Supervisor before it is sent.
            Button(actions.dismiss.label, role: actions.dismiss.destructive ? .destructive : nil) {
                onAct(card, actions.dismiss)
            }
            .tint(actions.dismiss.destructive ? .red : .gray)
            if let later = actions.later {
                Button(later.label) {
                    onAct(card, later)
                }
                .tint(.orange)
            }
        }
        .accessibilityIdentifier("needs-you-row-\(card.id)")
        .accessibilityHint("Opens the decision")
    }

    private func detail(for cardID: String?, showsTitle: Bool) -> some View {
        let card = cardID.flatMap { id in (cards + updates).first { $0.id == id } }
        return NeedsYouDetailView(
            card: card,
            isBusy: cardID.map { inFlightCardIDs.contains($0) } ?? false,
            showsTitle: showsTitle,
            onAct: onAct,
            onReplyInChat: onReplyInChat,
            onOpenContext: onOpenContext,
            onOpenAgentChat: onOpenAgentChat
        )
    }

    /// A wide layout always shows a decision: the selected one while it is
    /// open, else the first.
    private func keepASelection() {
        let ids = cards.map(\.id) + updates.map(\.id)
        if let selectedCardID, ids.contains(selectedCardID) { return }
        selectedCardID = cards.first?.id
    }
}

// MARK: - Active Sessions & BM25 Search Sheet

private struct ActiveSessionsSheet: View {
    let state: FleetState?
    var initialMode: BoardBrowseMode = .themes
    var embeddedInWorkspace: Bool = false
    let scanning: Bool
    var isLoadingState: Bool = false
    var loadErrorMessage: String? = nil
    let onScan: () -> Void
    var onRetryRefresh: (() -> Void)? = nil
    var onAcceptState: ((FleetState) -> Void)? = nil
    let onSelectThread: (FleetThread) -> Void
    var onOpenConversation: ((FleetThread) -> Void)? = nil

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette
    @State private var browseMode: BoardBrowseMode
    @AppStorage("supervisor.recentsExpanded") private var recentsExpanded = true
    @State private var query = ""
    @State private var searchHits: [FleetSearchHit] = []
    @State private var codingEventIDsByKey: [String: String] = [:]
    @State private var openedCodingRoute: CodingChatRoute?
    @State private var loadingCodingChatKey: String?
    @State private var isSearching = false
    @State private var searchError: String?
    @State private var hierarchy: FleetHierarchyResponse?
    @State private var loadingHierarchy = false
    @State private var selectedProjectId: String?
    @State private var goalDraft = ""
    @State private var dispatchingGoal = false
    @State private var dispatchOutcomeNote: String?

    @State private var taskStateFilter: SupervisorBoardTaskState = .all
    @State private var taskLabelFilters: Set<String> = []
    @State private var newTaskTitle = ""
    @State private var creatingBoardTask = false
    @State private var claimingTaskID: String?
    @State private var boardTaskNote: String?
    @State private var inspectedThread: FleetThread?
    @State private var sidebarCollapsed = false

    init(
        state: FleetState?,
        initialMode: BoardBrowseMode = .themes,
        embeddedInWorkspace: Bool = false,
        scanning: Bool,
        isLoadingState: Bool = false,
        loadErrorMessage: String? = nil,
        onScan: @escaping () -> Void,
        onRetryRefresh: (() -> Void)? = nil,
        onAcceptState: ((FleetState) -> Void)? = nil,
        onSelectThread: @escaping (FleetThread) -> Void,
        onOpenConversation: ((FleetThread) -> Void)? = nil
    ) {
        self.state = state
        self.initialMode = initialMode
        self.embeddedInWorkspace = embeddedInWorkspace
        self.scanning = scanning
        self.isLoadingState = isLoadingState
        self.loadErrorMessage = loadErrorMessage
        self.onScan = onScan
        self.onRetryRefresh = onRetryRefresh
        self.onAcceptState = onAcceptState
        self.onSelectThread = onSelectThread
        self.onOpenConversation = onOpenConversation
        _browseMode = State(initialValue: initialMode)
    }

    private var threads: [FleetThread] {
        var seen = Set<String>()
        return SupervisorFormat.sorted(state?.snapshot?.threads ?? []).filter {
            !$0.key.isEmpty && seen.insert($0.key).inserted
        }
    }

    private var recentThreads: [FleetThread] {
        let keys = model.recentThreadKeys + (state?.snapshot?.migratedRecents ?? [])
        let cached = model.recentThreadKeys.compactMap { key -> FleetThread? in
            guard let detail = model.cachedThreadDetails[key] else { return nil }
            return FleetThread(key: key, lastAgentText: detail.lastAgentMessage?.text)
        }
        return CodingSessionRecents.resolve(keys: keys, rows: threads + cached, key: \.key)
    }

    private var activeProject: FleetProjectGroup? {
        guard let selectedProjectId, let hierarchy else { return nil }
        return hierarchy.projects.first(where: { $0.id == selectedProjectId })
    }

    private func uniqueByID<T: Identifiable>(_ values: [T]) -> [T] where T.ID: Hashable {
        var seen = Set<T.ID>()
        return values.filter { seen.insert($0.id).inserted }
    }

    private var combinedBoardTasks: [TaskRecord] {
        let user = model.workspace.tasks[TaskQueue.user.rawValue] ?? []
        let agent = model.workspace.tasks[TaskQueue.agent.rawValue] ?? []
        return (user + agent).sorted { lhs, rhs in
            if lhs.queue != rhs.queue { return lhs.queue == TaskQueue.agent.rawValue }
            return lhs.priority > rhs.priority
        }
    }

    private var availableBoardTaskLabels: [SupervisorBoardLabel] {
        Array(SupervisorBoardLabel.extract(from: combinedBoardTasks.flatMap(\.tags)).prefix(12))
    }

    private var filteredBoardTasks: [TaskRecord] {
        combinedBoardTasks.filter { task in
            if let activeProject, let taskProj = task.sourceMeta?.project, !taskProj.isEmpty {
                guard taskProj.caseInsensitiveCompare(activeProject.name) == .orderedSame else {
                    return false
                }
            }
            let st = SupervisorBoardTaskClassifier.classify(
                status: task.status,
                queue: task.queue,
                hasUnmetDeps: !task.dependsOn.isEmpty && task.status.lowercased() == "blocked",
                leaseExpiresAtISO: task.sourceMeta?.agentLease?.expiresAt
            )
            if taskStateFilter != .all && st != taskStateFilter {
                return false
            }
            return SupervisorBoardLabel.matches(tags: task.tags, activeFilters: taskLabelFilters)
        }
    }

    var body: some View {
        if embeddedInWorkspace {
            boardContent
        } else {
            NavigationStack {
                boardContent
                    .navigationTitle(activeProject?.supervisorTitle ?? "Supervisor Board")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        if activeProject != nil {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("All Projects") {
                                    selectedProjectId = nil
                                    dispatchOutcomeNote = nil
                                }
                            }
                        }
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { dismiss() }
                        }
                    }
            }
        }
    }

    private var boardContent: some View {
        GeometryReader { geo in
            let isWide = geo.size.width >= 660
            Group {
                if isWide {
                    HStack(spacing: 0) {
                        if !sidebarCollapsed {
                            sessionsList(isWide: true)
                                .frame(width: min(350, max(270, geo.size.width * 0.36)))
                                .transition(.move(edge: .leading).combined(with: .opacity))
                            Rectangle()
                                .fill(Theme.edge)
                                .frame(width: Theme.hairlineWidth)
                        }
                        BoardThreadInspectorPane(
                            orderedThreads: threads,
                            selectedThread: $inspectedThread,
                            sidebarCollapsed: $sidebarCollapsed,
                            onExpand: onSelectThread,
                            onAcceptState: onAcceptState
                        )
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                    .animation(.easeInOut(duration: 0.2), value: sidebarCollapsed)
                    .onAppear {
                        if inspectedThread == nil, let first = threads.first {
                            inspectedThread = first
                        }
                    }
                } else {
                    sessionsList(isWide: false)
                }
            }
        }
        .searchable(text: $query, prompt: "Search repos, PRs, branches, transcripts")
        .navigationDestination(item: $openedCodingRoute) { route in
            CodingChatDetailView(initialChat: route.chat, targetEventId: route.targetEventId)
        }
        .onChange(of: initialMode) { _, next in
            browseMode = next
        }
        .task {
            if hierarchy == nil, let cached = model.latestFleetHierarchy {
                hierarchy = cached
            }
            await loadHierarchy()
        }
        .task(id: browseMode) {
            if browseMode == .tasks {
                await refreshBoardTasks(force: true)
            }
        }
        .task(id: query) {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                searchHits = []
                codingEventIDsByKey = [:]
                searchError = nil
                return
            }
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            isSearching = true
            defer { isSearching = false }

            // Parity with desktop Command-K (FleetConsumer.deepSearch) and MobileSearchSheet:
            // query BOTH /fleet/api/search AND /coding/api/search in parallel, non-fatal if one fails.
            let localThreads = threads
            let client = model.client
            async let fleetCall: (hits: [FleetSearchHit], failed: Bool) = {
                do {
                    let response = try await client.fleetSearch(query: trimmed, limit: 20)
                    return (response.results, false)
                } catch DaemonError.notFound {
                    return (SupervisorFormat.fallbackSearchHits(localThreads, query: trimmed), false)
                } catch {
                    return ([], true)
                }
            }()
            async let codingCall: (hits: [CodingSearchHit], failed: Bool) = {
                do {
                    let hits = try await client.codingSearch(query: trimmed, includeArchived: true)
                    return (hits, false)
                } catch {
                    return ([], true)
                }
            }()

            let (fleetOutcome, codingOutcome) = await (fleetCall, codingCall)
            guard !Task.isCancelled else { return }

            if fleetOutcome.failed && codingOutcome.failed {
                searchHits = []
                codingEventIDsByKey = [:]
                searchError = "Couldn't search sessions right now."
                return
            }

            var eventMap: [String: String] = [:]
            for hit in codingOutcome.hits {
                let key = "coding:\(hit.chatId.trimmingCharacters(in: .whitespacesAndNewlines))"
                if eventMap[key] == nil {
                    eventMap[key] = hit.eventId
                }
            }
            codingEventIDsByKey = eventMap
            searchHits = SupervisorFormat.mergeCodingSearchHits(codingOutcome.hits, into: fleetOutcome.hits)
            searchError = nil
        }
    }

    private func openCodingSearchHit(key: String, fallbackThread: FleetThread, isWide: Bool) {
        let chatId = String(key.dropFirst("coding:".count))
        guard !chatId.isEmpty else {
            selectThread(fallbackThread, isWide: isWide)
            return
        }
        guard loadingCodingChatKey == nil else { return }
        loadingCodingChatKey = key
        let eventId = codingEventIDsByKey[key]
        Task {
            defer { loadingCodingChatKey = nil }
            if let chat = try? await model.client.codingChat(chatId: chatId) {
                openedCodingRoute = CodingChatRoute(chat: chat, targetEventId: eventId)
            } else {
                selectThread(fallbackThread, isWide: isWide)
            }
        }
    }

    private func resolveThread(
        key: String,
        title: String? = nil,
        workspace: String? = nil,
        repo: String? = nil,
        branch: String? = nil,
        state: String? = nil,
        health: String? = nil,
        prRef: String? = nil,
        live: Bool = false
    ) -> FleetThread {
        if let existing = threads.first(where: { $0.key == key }) {
            return existing
        }
        return FleetThread(
            key: key,
            title: title,
            workspace: workspace,
            repo: repo,
            branch: branch,
            state: state,
            health: health,
            pr: prRef.map { FleetPR(ref: $0) },
            live: live
        )
    }

    private func selectThread(_ thread: FleetThread, isWide: Bool) {
        if isWide {
            inspectedThread = thread
        } else if let onOpenConversation {
            onOpenConversation(thread)
        } else {
            onSelectThread(thread)
        }
    }

    private func sessionsList(isWide: Bool) -> some View {
        let _ = surfaceSchema
        let _ = accentPalette
        return List {
            Section {
                VStack(alignment: .leading, spacing: 10) {
                    if let state {
                        HStack {
                            Text(SupervisorFormat.scanLine(lastTickAt: state.lastTickAt, autoScan: state.enabled, now: Date()))
                                .font(Theme.Typography.caption)
                                .foregroundStyle(Theme.muted)
                            Spacer()
                            Button(scanning ? "Scanning…" : "Scan now") { onScan() }
                                .font(Theme.Typography.caption.weight(.medium))
                                .foregroundStyle(Theme.muted)
                                .buttonStyle(.plain)
                                .disabled(scanning)
                        }
                    }
                    // No mode picker: the channel chips (#sessions,
                    // #activity, projects) are the one switcher, and Tasks
                    // has its own tab.
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 2, leading: 14, bottom: 2, trailing: 14))
            }

            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Section("Search across all sessions") {
                    if isSearching && searchHits.isEmpty {
                        ProgressView("Searching transcripts…")
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    } else if let searchError {
                        Text(searchError).font(.footnote).foregroundStyle(Theme.muted)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    } else if searchHits.isEmpty {
                        Text("No matching sessions found.").font(.footnote).foregroundStyle(Theme.muted)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    } else {
                        ForEach(searchHits) { hit in
                            let resolvedHit = resolveThread(
                                key: hit.key,
                                title: hit.title,
                                workspace: hit.workspace,
                                repo: hit.repo,
                                branch: hit.branch,
                                state: hit.state,
                                health: hit.health,
                                prRef: hit.prRef,
                                live: hit.live
                            )
                            let isSelected = isWide && inspectedThread?.key == resolvedHit.key
                            HStack(spacing: 6) {
                                Button {
                                    if hit.key.hasPrefix("coding:") {
                                        openCodingSearchHit(key: hit.key, fallbackThread: resolvedHit, isWide: isWide)
                                    } else {
                                        selectThread(resolvedHit, isWide: isWide)
                                    }
                                } label: {
                                    let presentation = CompactThreadRowPresentation.make(thread: resolvedHit)
                                    let hitSubtitle = [
                                        SupervisorFormat.cleanWorkspace(hit.workspace) ?? hit.repo,
                                        hit.snippet?.trimmingCharacters(in: .whitespacesAndNewlines)
                                    ]
                                        .compactMap { $0 }
                                        .filter { !$0.isEmpty }
                                        .joined(separator: " · ")
                                    CompactSessionRowView(
                                        title: presentation.title,
                                        health: presentation.health,
                                        relativeTime: presentation.relativeTime,
                                        subtitle: hitSubtitle.isEmpty ? presentation.subtitle : hitSubtitle,
                                        attentionPill: presentation.attentionPill,
                                        isSelected: isSelected
                                    )
                                }
                                .buttonStyle(.plain)

                                if !isWide && onOpenConversation != nil {
                                    Button {
                                        onSelectThread(resolvedHit)
                                    } label: {
                                        Image(systemName: "info.circle")
                                            .font(.system(size: Theme.iconSize, weight: .regular))
                                            .foregroundStyle(Theme.muted)
                                            .frame(width: 40, height: 40)
                                            .contentShape(.rect)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Session details")
                                }
                            }
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                            .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
                        }
                    }
                }
            } else {
                switch browseMode {
                case .themes:
                    themesContent(isWide: isWide)
                case .sessions:
                    if !recentThreads.isEmpty {
                        Section("Recents") {
                            DisclosureGroup("Recently opened (\(recentThreads.count))", isExpanded: $recentsExpanded) {
                                ForEach(recentThreads) { thread in
                                    sessionRow(thread, isWide: isWide)
                                }
                            }
                            .listRowBackground(Theme.surface)
                            .accessibilityIdentifier("coding-session-recents")
                        }
                    }
                    Section(threads.isEmpty ? "Sessions" : SupervisorFormat.summary(threads)) {
                        if state?.snapshot == nil {
                            Text("No scan yet. Tap Scan now.")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                        } else if threads.isEmpty {
                            Text("No recent coding threads.")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                        } else {
                            ForEach(threads) { thread in
                                sessionRow(thread, isWide: isWide)
                            }
                        }
                    }
                case .tasks:
                    boardTasksContent(isWide: isWide)
                case .activity:
                    boardActivityContent(isWide: isWide)
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(10)
        .scrollContentBackground(.hidden)
        .background(isWide ? Theme.sidebar : Theme.canvas)
    }

    private func sessionRow(_ thread: FleetThread, isWide: Bool) -> some View {
        let isSelected = isWide && inspectedThread?.key == thread.key
        let hasProposal = state?.mode == FleetMode.propose.rawValue
            && !SupervisorFormat.proposed(for: thread, in: state?.actions ?? []).isEmpty
        return HStack(spacing: 6) {
            Button {
                selectThread(thread, isWide: isWide)
            } label: {
                ThreadRow(thread: thread, hasProposal: hasProposal, isSelected: isSelected)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)

            if !isWide && onOpenConversation != nil {
                Button {
                    onSelectThread(thread)
                } label: {
                    Image(systemName: "info.circle")
                        .font(.system(size: Theme.iconSize, weight: .regular))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 40, height: 40)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Session details")
            }
        }
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
    }

    @ViewBuilder
    private func themesContent(isWide: Bool) -> some View {
        let effectiveHierarchy = hierarchy ?? model.latestFleetHierarchy
        if (loadingHierarchy || isLoadingState) && effectiveHierarchy == nil && threads.isEmpty {
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text("Loading live projects…")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Theme.muted)
                    }
                    ForEach(0..<3, id: \.self) { _ in
                        HStack(spacing: 10) {
                            RoundedRectangle(cornerRadius: 4)
                                .fill(Theme.surfaceFill)
                                .frame(width: 130, height: 14)
                            Spacer()
                            RoundedRectangle(cornerRadius: 4)
                                .fill(Theme.surfaceFill)
                                .frame(width: 54, height: 12)
                        }
                        .padding(.vertical, 6)
                    }
                    .redacted(reason: .placeholder)
                }
                .padding(.vertical, 6)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
        } else if let project = activeProject {
            if embeddedInWorkspace {
                Section {
                    Button {
                        selectedProjectId = nil
                        dispatchOutcomeNote = nil
                    } label: {
                        Label("All Projects", systemImage: "chevron.left")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Theme.ink)
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .accessibilityIdentifier("projects-back-all-projects")
                }
            }
            Section("Direct \(project.supervisorTitle)") {
                VStack(alignment: .leading, spacing: 8) {
                    TextField("e.g. Go work on the citation pipeline…", text: $goalDraft, axis: .vertical)
                        .lineLimit(2...4)
                    HStack(spacing: 10) {
                        Button(dispatchingGoal ? "Routing…" : "Auto-Route & Work") {
                            Task { await runGoalDispatch(project: project.name, mode: "auto") }
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(dispatchingGoal || goalDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                        Button("Preview") {
                            Task { await runGoalDispatch(project: project.name, mode: "preview") }
                        }
                        .buttonStyle(.bordered)
                        .disabled(dispatchingGoal || goalDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    if let dispatchOutcomeNote {
                        Text(dispatchOutcomeNote)
                            .font(.caption)
                            .foregroundStyle(Theme.ink)
                    }
                }
                .padding(10)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                        .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                )
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
            }

            if let work = project.activeWork, !work.items.isEmpty {
                Section("Tracked Goals (\(work.total))") {
                    ForEach(uniqueByID(work.items)) { item in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(item.goal)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(2)
                                Spacer()
                                if item.urgency == "asap" {
                                    Text("ASAP")
                                        .font(.caption2.weight(.bold))
                                        .foregroundStyle(Theme.alert)
                                } else if item.urgency == "high" {
                                    Text("HIGH")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(Theme.caution)
                                }
                            }
                            if let blocker = item.blocker, !blocker.isEmpty {
                                Text("Blocked: \(blocker)")
                                    .font(.caption)
                                    .foregroundStyle(Theme.alert)
                                    .lineLimit(2)
                            } else if let nextAction = item.nextAction, !nextAction.isEmpty {
                                Text("Next: \(nextAction)")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(2)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
                    }
                }
            }

            if !project.schedules.isEmpty {
                Section("Recurring & Monitoring (\(project.schedules.count))") {
                    ForEach(uniqueByID(project.schedules)) { sched in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(sched.name)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(Theme.ink)
                                if let label = sched.schedule, !label.isEmpty {
                                    Text(label)
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                            Spacer()
                            Text(sched.enabled ? "Active" : "Paused")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(sched.enabled ? accentPalette.color : Theme.muted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
                    }
                }
            }

            ForEach(uniqueByID(project.themes)) { theme in
                Section("\(theme.name) (\(theme.counts.total))") {
                    ForEach(uniqueByID(theme.sessions)) { item in
                        let mapped = resolveThread(
                            key: item.key,
                            title: item.title,
                            workspace: project.name,
                            repo: project.repo,
                            state: item.state,
                            prRef: item.prRefs.first,
                            live: item.state == "running"
                        )
                        let isSelected = isWide && inspectedThread?.key == mapped.key
                        HStack(spacing: 6) {
                            Button {
                                selectThread(mapped, isWide: isWide)
                            } label: {
                                let row = CompactThreadRowPresentation.makeFromHierarchy(
                                    session: item,
                                    projectName: project.name
                                )
                                CompactSessionRowView(
                                    title: row.title,
                                    health: row.health,
                                    relativeTime: row.relativeTime,
                                    subtitle: row.subtitle,
                                    attentionPill: row.attentionPill,
                                    isSelected: isSelected
                                )
                            }
                            .buttonStyle(.plain)

                            if !isWide && onOpenConversation != nil {
                                Button {
                                    onSelectThread(mapped)
                                } label: {
                                    Image(systemName: "info.circle")
                                        .font(.system(size: Theme.iconSize, weight: .regular))
                                        .foregroundStyle(Theme.muted)
                                        .frame(width: 40, height: 40)
                                        .contentShape(.rect)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Session details")
                            }
                        }
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
                    }
                }
            }
        } else if let effectiveHierarchy, !effectiveHierarchy.projects.isEmpty {
            let uniqueProjects = uniqueByID(effectiveHierarchy.projects)
            Section("Active Projects (\(uniqueProjects.count))") {
                ForEach(uniqueProjects) { project in
                    let isSelected = selectedProjectId == project.id
                    Button {
                        selectedProjectId = project.id
                        dispatchOutcomeNote = nil
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Text("#")
                                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                                    .foregroundStyle(isSelected ? Theme.ink : Theme.muted)
                                    .frame(width: 14, alignment: .center)
                                Text(project.name)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(1)
                                if project.pinned {
                                    Image(systemName: "pin")
                                        .font(.system(size: 10.5, weight: .regular))
                                        .foregroundStyle(Theme.muted.opacity(0.75))
                                }
                                if project.priority == "asap" {
                                    Text("ASAP")
                                        .font(.caption2.weight(.bold))
                                        .foregroundStyle(Theme.alert)
                                }
                                Spacer()
                                if project.counts.running > 0 {
                                    Text("\(project.counts.running) active")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(accentPalette.color)
                                } else if let prOpen = project.prSummary?.open, prOpen > 0 {
                                    Text("\(prOpen) PR\(prOpen == 1 ? "" : "s")")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(Theme.ink)
                                } else {
                                    Text("\(project.counts.total) chats")
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                            if let headline = project.monitoringHeadline, !headline.isEmpty {
                                Text(headline)
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                                    .padding(.leading, 22)
                            } else if !project.themes.isEmpty {
                                Text(project.themes.prefix(3).map(\.name).joined(separator: " · "))
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                                    .padding(.leading, 22)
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
                }
            }
        } else if !threads.isEmpty {
            let grouped = Dictionary(grouping: threads) { thread in
                SupervisorChannelGrouping.normalizeProject(explicit: thread.project, repo: thread.repo, workspace: thread.workspace)
            }
            let sortedNames = grouped.keys.sorted { lhs, rhs in
                let lCount = grouped[lhs]?.count ?? 0
                let rCount = grouped[rhs]?.count ?? 0
                if lCount != rCount { return lCount > rCount }
                return lhs.localizedCaseInsensitiveCompare(rhs) == .orderedAscending
            }
            Section("Live Projects (\(sortedNames.count))") {
                ForEach(sortedNames, id: \.self) { projectName in
                    let projectThreads = grouped[projectName] ?? []
                    let runningCount = projectThreads.filter { $0.live || $0.state == "running" || $0.state == "local-verify" }.count
                    Button {
                        if let first = projectThreads.first {
                            selectThread(first, isWide: isWide)
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Text("#")
                                .font(.system(size: 12, weight: .regular, design: .monospaced))
                                .foregroundStyle(Theme.muted)
                                .frame(width: 14, alignment: .center)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(projectName)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(1)
                                if let latest = projectThreads.first {
                                    Text(SupervisorFormat.name(latest))
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                        .lineLimit(1)
                                }
                            }
                            Spacer()
                            if runningCount > 0 {
                                Text("\(runningCount) active")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(accentPalette.color)
                            } else {
                                Text("\(projectThreads.count) chats")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                        }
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
        } else {
            Section("Live Projects") {
                VStack(alignment: .leading, spacing: 10) {
                    Text(loadErrorMessage ?? "No live projects loaded yet.")
                        .font(.subheadline)
                        .foregroundStyle(Theme.ink)
                    Text("Check your connection or retry to pull active coding projects from your Mac or hub.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                    HStack(spacing: 10) {
                        Button {
                            onRetryRefresh?()
                            Task { await loadHierarchy() }
                        } label: {
                            Label(loadingHierarchy ? "Retrying…" : "Retry", systemImage: "arrow.clockwise")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(loadingHierarchy)

                        Button("Scan now") {
                            onScan()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(scanning)
                    }
                }
                .padding(.vertical, 6)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
        }
    }

    @ViewBuilder
    private func boardTasksContent(isWide: Bool) -> some View {
        Section("Start Task in Paseo") {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    TextField("New task title — start coding session…", text: $newTaskTitle)
                    Button(creatingBoardTask ? "Starting…" : "Start") {
                        Task { await startNewBoardTask(isWide: isWide) }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(creatingBoardTask || newTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(SupervisorBoardTaskState.allCases) { item in
                            let selected = taskStateFilter == item
                            Button {
                                taskStateFilter = item
                            } label: {
                                Label(item.label, systemImage: item.systemImage)
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(selected ? Theme.live : Theme.surface, in: Capsule())
                                    .foregroundStyle(selected ? Theme.onAccent : Theme.ink)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if !availableBoardTaskLabels.isEmpty {
                    BoardLabelChipsRow(labels: availableBoardTaskLabels, activeFilters: $taskLabelFilters)
                }

                if let boardTaskNote {
                    Text(boardTaskNote)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
            }
            .padding(10)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
            )
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
        }

        Section("Board Tasks (\(filteredBoardTasks.count))") {
            if filteredBoardTasks.isEmpty {
                Text("No tasks match the current Board filter.")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            } else {
                ForEach(filteredBoardTasks) { task in
                    let taskState = SupervisorBoardTaskClassifier.classify(
                        status: task.status,
                        queue: task.queue,
                        hasUnmetDeps: !task.dependsOn.isEmpty && task.status.lowercased() == "blocked",
                        leaseExpiresAtISO: task.sourceMeta?.agentLease?.expiresAt
                    )
                    let leaseBadge = SupervisorBoardTaskClassifier.leaseBadgeText(expiresAtISO: task.sourceMeta?.agentLease?.expiresAt)
                    let rowLabels = SupervisorBoardLabel.extract(from: task.tags)
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(task.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                            Spacer()
                            Text(leaseBadge ?? taskState.label)
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(Theme.live.opacity(0.12), in: Capsule())
                                .foregroundStyle(taskState == .blocked ? Theme.alert : Theme.live)
                        }

                        if let blockedReason = task.sourceMeta?.blockedReason, !blockedReason.isEmpty {
                            BoardBlockingPill(summary: blockedReason)
                        }

                        HStack(spacing: 6) {
                            if let actor = task.sourceMeta?.actor, !actor.isEmpty {
                                BoardActorPill(actor: actor)
                            }
                            if let project = task.sourceMeta?.project, !project.isEmpty {
                                let sub = task.sourceMeta?.subchannel.flatMap { $0.isEmpty ? nil : "/\($0)" } ?? ""
                                Text("#\(project)\(sub)")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(Theme.muted)
                            }
                        }

                        if !rowLabels.isEmpty {
                            BoardReadOnlyLabelsRow(labels: rowLabels)
                        }

                        HStack(spacing: 8) {
                            if let threadKey = task.sourceMeta?.threadKey, !threadKey.isEmpty {
                                Button("Inspect session") {
                                    let resolved = resolveThread(
                                        key: threadKey,
                                        title: task.title,
                                        workspace: task.sourceMeta?.project
                                    )
                                    selectThread(resolved, isWide: isWide)
                                }
                                .buttonStyle(.bordered)
                                .font(.caption.weight(.semibold))
                            } else if !["completed", "cancelled"].contains(task.status.lowercased()) {
                                Button(claimingTaskID == task.id ? "Claiming…" : "Claim in Paseo") {
                                    Task { await claimExistingTask(task, isWide: isWide) }
                                }
                                .buttonStyle(.borderedProminent)
                                .font(.caption.weight(.semibold))
                                .disabled(claimingTaskID != nil)
                            }
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 3, leading: 8, bottom: 3, trailing: 8))
                }
            }
        }
    }

    @ViewBuilder
    private func boardActivityContent(isWide: Bool) -> some View {
        let events = state?.activityEvents ?? []
        Section("Recent Activity (\(events.count))") {
            if events.isEmpty {
                Text("No recent board activity recorded yet.")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            } else {
                ForEach(events) { event in
                    let rowLabels = SupervisorBoardLabel.extract(from: event.labels)
                    let content = VStack(alignment: .leading, spacing: 5) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(event.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                                .lineLimit(2)
                            Spacer()
                            if let at = event.at {
                                Text(SupervisorFormat.clockTime(at))
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                        if let detail = event.detail, !detail.isEmpty {
                            Text(detail)
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(2)
                        }
                        HStack(spacing: 6) {
                            if let actor = event.actor, !actor.isEmpty {
                                BoardActorPill(actor: actor)
                            }
                            if let proj = event.project, !proj.isEmpty {
                                let sub = event.subchannel.flatMap { $0.isEmpty ? nil : "/\($0)" } ?? ""
                                Text("#\(proj)\(sub)")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(Theme.muted)
                            }
                            if let pr = SupervisorFormat.prNumber(event.prRef) {
                                Text(pr)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                        if !rowLabels.isEmpty {
                            BoardReadOnlyLabelsRow(labels: rowLabels)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Group {
                        if let threadKey = event.threadKey, !threadKey.isEmpty {
                            Button {
                                let resolved = resolveThread(
                                    key: threadKey,
                                    title: event.title,
                                    workspace: event.project,
                                    prRef: event.prRef
                                )
                                selectThread(resolved, isWide: isWide)
                            } label: {
                                content
                            }
                            .buttonStyle(.plain)
                        } else {
                            content
                        }
                    }
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
                }
            }
        }
    }

    private func refreshBoardTasks(force: Bool) async {
        async let userRefresh: Void = model.refreshTasks(queue: .user, force: force)
        async let agentRefresh: Void = model.refreshTasks(queue: .agent, force: force)
        _ = await (userRefresh, agentRefresh)
    }

    private func startNewBoardTask(isWide: Bool) async {
        let trimmed = newTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !creatingBoardTask else { return }
        creatingBoardTask = true
        boardTaskNote = nil
        defer { creatingBoardTask = false }
        do {
            let res = try await model.client.fleetClaimTask(
                title: trimmed,
                workspace: activeProject?.name,
                project: activeProject?.name
            )
            newTaskTitle = ""
            if let fresh = res.state {
                onAcceptState?(fresh)
            }
            await refreshBoardTasks(force: true)
            if let session = res.session, !session.key.isEmpty {
                let target = resolveThread(
                    key: session.key,
                    title: session.title ?? trimmed,
                    workspace: session.workspace ?? activeProject?.name,
                    state: "running",
                    live: true
                )
                selectThread(target, isWide: isWide)
            } else {
                boardTaskNote = "Task created."
            }
        } catch {
            boardTaskNote = "Could not start task right now."
        }
    }

    private func claimExistingTask(_ task: TaskRecord, isWide: Bool) async {
        guard claimingTaskID == nil else { return }
        claimingTaskID = task.id
        boardTaskNote = nil
        defer { claimingTaskID = nil }
        do {
            let res = try await model.claimTaskInPaseo(task, workspace: activeProject?.name)
            if let fresh = res.state {
                onAcceptState?(fresh)
            }
            await refreshBoardTasks(force: true)
            if let session = res.session, !session.key.isEmpty {
                let target = resolveThread(
                    key: session.key,
                    title: session.title ?? task.title,
                    workspace: session.workspace ?? task.sourceMeta?.project ?? activeProject?.name,
                    state: "running",
                    live: true
                )
                selectThread(target, isWide: isWide)
            }
        } catch {
            boardTaskNote = "Could not claim task in Paseo."
        }
    }

    private func loadHierarchy() async {
        guard !loadingHierarchy else { return }
        if hierarchy == nil, let cached = model.latestFleetHierarchy {
            hierarchy = cached
        }
        loadingHierarchy = true
        defer { loadingHierarchy = false }
        do {
            let loaded = try await model.client.fleetHierarchy(limit: 40)
            hierarchy = loaded
            model.latestFleetHierarchy = loaded
        } catch {
            // Keep cached hierarchy or let themesContent render thread-derived
            // live projects / Retry card without silently discarding Live Projects.
        }
    }

    private func runGoalDispatch(project: String, mode: String) async {
        let trimmed = goalDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !dispatchingGoal else { return }
        dispatchingGoal = true
        defer { dispatchingGoal = false }
        do {
            let res = try await model.client.fleetDispatchGoal(project: project, goal: trimmed, mode: mode)
            if let fresh = res.state {
                onAcceptState?(fresh)
            }
            if let outcome = res.result {
                switch outcome.status {
                case "suggest_existing":
                    let title = outcome.matchedSession?.title ?? outcome.matchedSession?.key ?? "existing chat"
                    dispatchOutcomeNote = "Match found: \"\(title)\". Tap Auto-Route & Work to send to it."
                case "suggest_new":
                    dispatchOutcomeNote = "No existing chat owns this workstream — Auto-Route & Work will start a new Paseo session in \(project)."
                case "routed_existing":
                    let title = outcome.matchedSession?.title ?? outcome.matchedSession?.key ?? "existing chat"
                    dispatchOutcomeNote = "Routed directive to \"\(title)\"."
                    goalDraft = ""
                    await loadHierarchy()
                case "started_new":
                    let title = outcome.createdSession?.title ?? "new session"
                    dispatchOutcomeNote = "Started new Paseo session \"\(title)\" in \(project)."
                    goalDraft = ""
                    await loadHierarchy()
                case "blocked":
                    dispatchOutcomeNote = outcome.message ?? "Supervisor could not deliver directive right now."
                default:
                    dispatchOutcomeNote = outcome.message ?? "Supervisor status: \(outcome.status)."
                }
            }
        } catch {
            dispatchOutcomeNote = "Could not dispatch directive right now."
        }
    }
}

private struct BoardThreadInspectorPane: View {
    let orderedThreads: [FleetThread]
    @Binding var selectedThread: FleetThread?
    @Binding var sidebarCollapsed: Bool
    let onExpand: (FleetThread) -> Void
    var onAcceptState: ((FleetState) -> Void)? = nil

    var body: some View {
        if let thread = selectedThread {
            FleetConversationView(
                thread: thread,
                fallbackSummary: thread.lastAgentText,
                showsReplyBar: true,
                siblingThreads: orderedThreads,
                onSelectSibling: { sibling in
                    selectedThread = sibling
                },
                isSidebarCollapsed: sidebarCollapsed,
                onToggleSidebar: {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        sidebarCollapsed.toggle()
                    }
                },
                onShowDetails: {
                    onExpand(thread)
                }
            )
            .id(thread.key)
        } else {
            VStack(spacing: 0) {
                HStack {
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            sidebarCollapsed.toggle()
                        }
                    } label: {
                        Image(systemName: sidebarCollapsed ? "sidebar.left" : "sidebar.leading")
                            .font(.system(size: Theme.iconSize, weight: .medium))
                            .foregroundStyle(Theme.ink)
                            .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(sidebarCollapsed ? "Show sidebar" : "Hide sidebar")
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Theme.surface)

                ContentUnavailableView(
                    "Select a Session",
                    systemImage: "sidebar.left",
                    description: Text("Choose a coding agent session to open its conversation canvas.")
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Theme.canvas)
            }
        }
    }
}

// MARK: - Progressive Preferences Sheet

private struct SupervisorPreferencesSheet: View {
    let preferences: SupervisorPreferences
    let autonomy: SupervisorAutonomy?
    let onUpdate: (String?, String?, Bool?, Bool?, String?, String?, String?, String?) async -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var cadence: String
    @State private var mergePolicy: String
    @State private var autoApprove: Bool
    @State private var allowAdminMerge: Bool
    @State private var autoNudgeStalled: Bool
    @State private var defaultAgentLocation: String
    @State private var saving = false

    init(preferences: SupervisorPreferences, autonomy: SupervisorAutonomy?,
         onUpdate: @escaping (String?, String?, Bool?, Bool?, String?, String?, String?, String?) async -> Void) {
        self.preferences = preferences
        self.autonomy = autonomy
        self.onUpdate = onUpdate
        _cadence = State(initialValue: preferences.cadence)
        _mergePolicy = State(initialValue: preferences.mergePolicy)
        _autoApprove = State(initialValue: preferences.autoApprove)
        _allowAdminMerge = State(initialValue: preferences.allowAdminMergeOnOwnerApproval)
        _autoNudgeStalled = State(initialValue: preferences.defaultPermittedNudges == "resume_owner")
        _defaultAgentLocation = State(initialValue: preferences.defaultAgentLocation)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Update cadence", selection: $cadence) {
                        Text("Quiet until ready").tag("quiet_until_ready")
                        Text("Balanced (Default)").tag("balanced")
                        Text("Detailed updates").tag("detailed")
                    }
                    .disabled(saving)
                    .onChange(of: cadence) { _, next in
                        guard !saving, next != preferences.cadence else { return }
                        Task {
                            saving = true
                            await onUpdate(next, nil, nil, nil, nil, nil, nil, nil)
                            saving = false
                        }
                    }
                } header: {
                    Text("Notifications & Cadence")
                } footer: {
                    Text("Supervisor starts balanced out of the box and suggests quieter or automatic handling progressively as it learns your habits.")
                }

                Section {
                    Picker("When you tap Merge PR", selection: $mergePolicy) {
                        Text("Confirm only when CI is green (Default)").tag("manual_confirm")
                        Text("Queue merge when CI passes").tag("queue_when_green")
                        Text("Admin merge if only review blocks").tag("admin_when_owner_approves")
                    }
                    .disabled(saving)
                    .onChange(of: mergePolicy) { _, next in
                        guard !saving, next != preferences.mergePolicy else { return }
                        let adminFlag: Bool? = next == "admin_when_owner_approves"
                            ? true
                            : (preferences.mergePolicy == "admin_when_owner_approves" ? false : nil)
                        Task {
                            saving = true
                            await onUpdate(nil, next, nil, adminFlag, nil, nil, nil, nil)
                            saving = false
                        }
                    }

                    Toggle("Allow --admin merge on my approval", isOn: $allowAdminMerge)
                        .disabled(saving)
                        .onChange(of: allowAdminMerge) { _, next in
                            guard !saving, next != preferences.allowAdminMergeOnOwnerApproval else { return }
                            let policyUpdate: String? = (!next && mergePolicy == "admin_when_owner_approves") ? "manual_confirm" : nil
                            Task {
                                saving = true
                                await onUpdate(nil, policyUpdate, nil, next, nil, nil, nil, nil)
                                saving = false
                            }
                        }
                } header: {
                    Text("Pull Request Safety")
                } footer: {
                    Text("Supervisor never merges pull requests unprompted. When admin merge on approval is enabled, Merge and Merge & Deploy can waive GitHub's required-review rule after verifying CI is green, up to date, and conflict-free.")
                }

                Section {
                    Toggle("Direct Supervisor chat actions", isOn: $autoApprove)
                        .disabled(saving)
                        .onChange(of: autoApprove) { _, next in
                            guard !saving, next != preferences.autoApprove else { return }
                            Task {
                                saving = true
                                await onUpdate(nil, nil, next, nil, nil, nil, nil, nil)
                                saving = false
                            }
                        }

                    Toggle("Auto-nudge stalled sessions", isOn: $autoNudgeStalled)
                        .disabled(saving)
                        .onChange(of: autoNudgeStalled) { _, next in
                            let mode = next ? "resume_owner" : "propose_only"
                            guard !saving, mode != preferences.defaultPermittedNudges else { return }
                            Task {
                                saving = true
                                await onUpdate(nil, nil, nil, nil, mode, nil, nil, nil)
                                saving = false
                            }
                        }
                } header: {
                    Text("Supervisor Autonomy")
                } footer: {
                    Text("Direct chat actions let your own Supervisor instructions run without 2-digit confirmation codes. Auto-nudge lets newly tracked workstreams resume stalled sessions automatically.")
                }

                Section {
                    Picker("Default location", selection: $defaultAgentLocation) {
                        Text("OpenAGI (Native)").tag("openagi")
                        Text("Paseo").tag("paseo")
                    }
                    .disabled(saving)
                    .onChange(of: defaultAgentLocation) { _, next in
                        guard !saving, next != preferences.defaultAgentLocation else { return }
                        Task {
                            saving = true
                            await onUpdate(nil, nil, nil, nil, nil, nil, nil, next)
                            saving = false
                        }
                    }
                } header: {
                    Text("New Agents")
                } footer: {
                    Text("Choose whether newly launched coding agents run natively in OpenAGI or through Paseo by default.")
                }

                Section("Learned Routine Slices") {
                    if preferences.autoSlices.isEmpty {
                        Text("No slices automated yet. After repeated identical approvals, Supervisor will ask if you want to make a routine slice automatic.")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                    } else {
                        ForEach(preferences.autoSlices, id: \.self) { slice in
                            HStack {
                                Text(slice.replacingOccurrences(of: "_", with: " ").capitalized)
                                Spacer()
                                Button("Turn off", role: .destructive) {
                                    Task {
                                        saving = true
                                        await onUpdate(nil, nil, nil, nil, nil, slice, nil, nil)
                                        saving = false
                                    }
                                }
                                .font(.footnote.weight(.semibold))
                                .disabled(saving)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Preferences")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .onChange(of: preferences) { _, updated in
                cadence = updated.cadence
                mergePolicy = updated.mergePolicy
                autoApprove = updated.autoApprove
                allowAdminMerge = updated.allowAdminMergeOnOwnerApproval
                autoNudgeStalled = updated.defaultPermittedNudges == "resume_owner"
                defaultAgentLocation = updated.defaultAgentLocation
            }
        }
    }
}

// MARK: - Shared Thread Pieces & Duet ThreadDetailSheet

extension FleetHealth {
    var color: Color {
        switch self {
        case .red: return Theme.alert
        case .yellow: return Theme.caution
        case .green: return Theme.live
        case .gray: return Theme.muted
        }
    }
}

private struct HealthDot: View {
    let health: FleetHealth

    var body: some View {
        Circle().fill(health.color).frame(width: 7, height: 7)
            .accessibilityHidden(true)
    }
}

private struct HealthAndState: View {
    let thread: FleetThread
    var card: SupervisorCard? = nil
    let font: Font

    var body: some View {
        let badge = SupervisorFormat.statusBadge(thread: thread, card: card)
        let parts = badge.label.components(separatedBy: " · ")
        var label = AttributedString(parts.first ?? badge.label)
        label.foregroundColor = badge.health.color
        let restText = parts.count > 1 ? " · " + parts.dropFirst().joined(separator: " · ") : ""
        var rest = AttributedString(restText)
        rest.foregroundColor = Theme.muted
        return Text(label + rest).font(font)
    }
}

private struct NoteLine: View {
    let note: SupervisorFormat.Note

    var body: some View {
        Text(note.text)
            .font(Theme.Typography.caption)
            .foregroundStyle(note.isAlert ? Theme.alert : Theme.muted)
    }
}

private struct CompactSessionRowView: View {
    let title: String
    let health: FleetHealth
    let relativeTime: String?
    let subtitle: String
    let attentionPill: CompactThreadRowPresentation.AttentionPill?
    var isSelected: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                HealthDot(health: health)
                Text(title)
                    .font(.subheadline.weight(isSelected ? .semibold : .medium))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let relativeTime {
                    Text(relativeTime)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
            }
            HStack(spacing: 6) {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let pill = attentionPill {
                    let tint: Color = {
                        switch pill.tone {
                        case .alert: return Theme.alert
                        case .caution: return Theme.caution
                        case .live: return Theme.live
                        }
                    }()
                    Text(pill.label)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(tint)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(tint.opacity(0.14), in: Capsule())
                        .lineLimit(1)
                }
            }
            .padding(.leading, 15)
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            isSelected ? Theme.surfaceActive : Color.clear,
            in: RoundedRectangle(cornerRadius: Theme.sidebarRowRadius, style: .continuous)
        )
        .contentShape(Rectangle())
    }
}

private struct ThreadRow: View {
    let thread: FleetThread
    let hasProposal: Bool
    var isSelected: Bool = false

    var body: some View {
        let row = CompactThreadRowPresentation.make(thread: thread, hasProposal: hasProposal)
        CompactSessionRowView(
            title: row.title,
            health: row.health,
            relativeTime: row.relativeTime,
            subtitle: row.subtitle,
            attentionPill: row.attentionPill,
            isSelected: isSelected
        )
    }
}

private struct Chip: View {
    let text: String
    let color: Color

    var body: some View {
        Text(text)
            .font(Theme.Typography.caption)
            .foregroundStyle(color)
            .padding(.horizontal, Theme.Spacing.x2)
            .padding(.vertical, 2)
            .background(Theme.canvas)
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
}

private struct ThreadDetailSheet: View {
    let thread: FleetThread
    let proposed: [FleetAction]
    let busyActionID: String?
    let actionNote: (id: String, note: SupervisorFormat.Note)?
    let onSend: (FleetAction) -> Void
    var question: FleetQuestion? = nil
    var questionIsOpen = false
    var questionBusy = false
    var questionNote: SupervisorFormat.Note? = nil
    var onAnswer: (String) -> Void = { _ in }
    var onCustomAnswer: ((String) -> Void)? = nil
    var onDefer: () -> Void = {}
    var onDismiss: () -> Void = {}
    var card: SupervisorCard? = nil
    var onCardPrimary: (SupervisorCard, SupervisorCardAction) -> Void = { _, _ in }
    var onCardConfirmedArchive: (SupervisorCard, SupervisorCardAction) -> Void = { _, _ in }
    var onCardReply: ((SupervisorCard, String, [ChatAttachment]) async -> Bool)? = nil
    // Opens the Supervisor chat about this thread (its card when it has one).
    var onAskSupervisor: (() -> Void)? = nil

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette
    @Environment(\.openURL) private var openURL
    @State private var activity: FleetThreadDetail?
    @State private var activityError: String?
    @State private var loadingActivity = false
    @State private var isNotFoundActivity = false
    @State private var replyOpen = false
    @FocusState private var replyFocused: Bool
    @State private var replyText = ""
    @State private var replyAttachments: [ChatAttachment] = []
    @State private var confirmArchiveSheetAction: SupervisorCardAction? = nil
    @State private var replySelectedPhotos: [PhotosPickerItem] = []
    @State private var showingReplyPhotos = false
    @State private var showingReplyFiles = false
    @State private var preparingReplyImages = false
    @State private var replyAttachmentError: String?
    @State private var directSendBusy = false
    @State private var directSendNote: SupervisorFormat.Note?
    @State private var pendingAnswerRequest: NeedsYouAnswerComposerRequest?

    private static let redundantMergeOptions: Set<String> = [
        "approved", "approve", "merge", "merged", "merge pr", "yes", "fix ci", "later", "dismiss", "hold", "open thread", "opened"
    ]

    private struct Detail: Identifiable {
        let id: String
        let label: String
        let value: String
        var valueColor: Color = Theme.ink
        var url: URL?
    }

    private func trimmedNonEmpty(_ value: String?) -> String? {
        guard let v = value?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty else { return nil }
        return v
    }

    private var headerTitle: String {
        trimmedNonEmpty(card?.sessionTitle)
            ?? trimmedNonEmpty(thread.title)
            ?? trimmedNonEmpty(card?.headline)
            ?? SupervisorFormat.name(thread)
    }

    private var effectivePRContext: SupervisorPRContext? {
        if let ctx = card?.prContext { return ctx }
        guard let pr = thread.pr else { return nil }
        return SupervisorPRContext(
            ref: pr.ref,
            url: pr.url,
            title: pr.title,
            bodySummary: pr.bodySummary,
            additions: pr.additions,
            deletions: pr.deletions,
            changedFiles: pr.changedFiles,
            files: pr.files,
            ciState: pr.ci?.state
        )
    }

    private var effectivePRURL: URL? {
        if let raw = effectivePRContext?.url ?? card?.prUrl,
           let url = SupervisorFormat.prURL(FleetPR(ref: effectivePRContext?.ref ?? card?.prRef, url: raw)) {
            return url
        }
        return SupervisorFormat.prURL(thread.pr ?? FleetPR(ref: card?.prRef, url: card?.prUrl))
    }

    private var isMergeOrCiCard: Bool {
        card?.kind == "merge_ready"
            || card?.kind == "pr_ready"
            || card?.kind == "ci_failed"
            || card?.primaryAction?.op == "merge"
            || card?.primaryAction?.op == "fix_ci"
    }

    private var filteredQuestionOptions: [String] {
        let base: [String]
        if let question {
            base = SupervisorFormat.answerOptions(question)
        } else if let card {
            base = card.options.filter {
                let norm = $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return !norm.isEmpty && !["dismiss", "later", "open thread", "opened"].contains(norm)
            }
        } else {
            return []
        }
        if let card, card.usesLiveMerge { return base.filter { !card.replacesMerge($0) } }
        guard isMergeOrCiCard else { return base }
        return base.filter { opt in
            let norm = opt.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return !Self.redundantMergeOptions.contains(norm)
        }
    }

    private var hasSavedFallbackContext: Bool {
        !(card?.recentMessages.isEmpty ?? true)
            || trimmedNonEmpty(card?.agentSummary) != nil
            || trimmedNonEmpty(thread.lastAgentText) != nil
            || trimmedNonEmpty(effectivePRContext?.bodySummary) != nil
    }

    private var details: [Detail] {
        var rows: [Detail] = []
        if let reason = thread.reason, !reason.isEmpty { rows.append(Detail(id: "reason", label: "Reason", value: reason)) }
        if !thread.blockers.isEmpty {
            rows.append(Detail(id: "blockers", label: "Blockers", value: thread.blockers.map { "• \($0)" }.joined(separator: "\n")))
        }
        if let pr = thread.pr {
            let summary = [
                SupervisorFormat.prNumber(pr.ref),
                SupervisorFormat.ciLabel(pr.ci),
                pr.unresolvedThreads.flatMap { $0 > 0 ? "\($0) open threads" : nil },
                pr.state.map { $0.prefix(1).uppercased() + $0.dropFirst().lowercased() },
            ].compactMap { $0 }.joined(separator: " · ")
            let value = [summary.isEmpty ? nil : summary, pr.title.flatMap { $0.isEmpty ? nil : $0 }]
                .compactMap { $0 }.joined(separator: "\n")
            rows.append(Detail(id: "pr", label: "Pull request", value: value.isEmpty ? "Unknown" : value,
                               url: SupervisorFormat.prURL(pr)))
            if let failing = pr.ci?.failing, !failing.isEmpty {
                rows.append(Detail(id: "failing", label: "Failing checks", value: failing.joined(separator: "\n"), valueColor: Theme.alert))
            }
        }
        if let decision = thread.decision, let action = decision.action, !action.isEmpty, action != "none" {
            let next = [action, decision.playbook.map { "(\($0))" }].compactMap { $0 }.joined(separator: " ")
                + (decision.notBefore.map { ", not before " + SupervisorFormat.clockTime($0) } ?? "")
            rows.append(Detail(id: "next", label: "Next", value: next))
            if let why = decision.reason, !why.isEmpty { rows.append(Detail(id: "why", label: "Why", value: why)) }
        }
        if let error = thread.error {
            let text = SupervisorFormat.errorKindLabel(error.kind) + (error.resetAt.map { ", resets " + SupervisorFormat.clockTime($0) } ?? "")
            rows.append(Detail(id: "error", label: "Error", value: text, valueColor: Theme.alert))
        }
        let agent = [thread.kind, thread.agentStatus, thread.live ? "live" : nil].compactMap { $0 }.joined(separator: ", ")
        if !agent.isEmpty { rows.append(Detail(id: "agent", label: "Agent", value: agent)) }
        return rows
    }

    var body: some View {
        ScrollViewReader { reader in
            threadSheet.onChange(of: replyOpen) { _, open in
                // The composer is a lazy row below the decision. Reveal
                // it even when the reply button is at the bottom edge.
                if open { reader.scrollTo("thread-reply-composer", anchor: .center) }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
                if replyOpen && replyFocused { reader.scrollTo("thread-reply-composer", anchor: .bottom) }
            }
        }
    }

    private var threadSheet: some View {
        NavigationStack {
            List {
                Section {
                    Text(headerTitle).font(.headline)
                    HealthAndState(thread: thread, card: card, font: .subheadline)
                    let repoText = trimmedNonEmpty(thread.repo) ?? trimmedNonEmpty(card?.repo)
                    let branchText = trimmedNonEmpty(thread.branch) ?? trimmedNonEmpty(card?.branch)
                    if let repoText { Text(repoText).font(.caption).foregroundStyle(.secondary) }
                    if let branchText { Text(branchText).font(.caption.monospaced()).foregroundStyle(.secondary) }
                    if let url = effectivePRURL,
                       let prNum = SupervisorFormat.prNumber(effectivePRContext?.ref ?? card?.prRef ?? thread.pr?.ref) {
                        Button {
                            openURL(url)
                        } label: {
                            Label("Open Pull Request \(prNum) on GitHub", systemImage: "arrow.up.right.square")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(Theme.live)
                        }
                    }
                    if let onAskSupervisor {
                        Button(action: onAskSupervisor) {
                            Label("Ask Supervisor about this", systemImage: "binoculars")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(Theme.live)
                                .frame(minHeight: 44, alignment: .leading)
                        }
                        .accessibilityHint("Opens the Supervisor chat with this thread selected. Follow-ups stay about it.")
                        .accessibilityIdentifier("thread-ask-supervisor")
                    }
                }

                if question != nil || card != nil {
                    Section("Needs your decision") {
                        let decisionTitle = trimmedNonEmpty(card?.headline) ?? trimmedNonEmpty(question?.title) ?? "Decision"
                        Text(decisionTitle).font(.headline)
                        if let card, card.hasQuestionWalkthrough {
                            // Several questions: the contract's goal and
                            // status, then every question in full.
                            if let decisionView = card.decisionView {
                                DecisionContractView(view: decisionView, choices: [], style: .full, suppressNoOptionsHint: true)
                            }
                            if questionIsOpen {
                                QuestionItemsSection(card: card, idPrefix: "thread")
                            }
                        } else if let card, let decisionView = card.decisionView {
                            // The decision contract replaces the free-form
                            // brief: Goal, Status, Decision, Recommendation.
                            DecisionContractView(view: decisionView, choices: DecisionContract.displayChoices(for: card), style: .full)
                        } else {
                            if let ctx = trimmedNonEmpty(card?.brief?.context) {
                                Text("Goal: \(ctx)").font(.footnote.weight(.medium)).foregroundStyle(.secondary)
                            }
                            if let stateNow = trimmedNonEmpty(card?.brief?.currentState) {
                                Text("Where it is: \(stateNow)").font(.footnote.weight(.medium)).foregroundStyle(Theme.ink)
                            }
                            let preferredSummary: String? = {
                                if let briefBody = trimmedNonEmpty(card?.brief?.whatChanged) { return briefBody }
                                let qBody = trimmedNonEmpty(question?.body)
                                let cSum = trimmedNonEmpty(card?.summary)
                                if let cSum, (cSum.count) > (qBody?.count ?? 0) { return cSum }
                                return qBody ?? cSum
                            }()
                            if let text = preferredSummary {
                                MarkdownContent(blocks: MarkdownParser.parse(text))
                            }
                            if let decisionCall = trimmedNonEmpty(card?.brief?.decision),
                               decisionCall.caseInsensitiveCompare(decisionTitle) != .orderedSame {
                                Text("Decision needed: \(decisionCall)")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(Theme.ink)
                            }
                            if let rec = trimmedNonEmpty(card?.recommendation) {
                                Text(rec)
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(Theme.live)
                            }
                        }

                        if let card {
                            AgentDecisionSource(card.originalMessage, excerpt: card.originalMessageTruncated == true)
                                .id(card.id)
                        }

                        // Quick replies prefill the composer, so a decision-
                        // contract card offers none: its options are buttons
                        // and the composer opens empty. Elsewhere, copies of
                        // an option and bypass text are dropped.
                        let quickReplies = card.map { DecisionContract.quickReplies(for: $0) } ?? []
                        if let card, card.decisionView == nil, card.canReply, !quickReplies.isEmpty, questionIsOpen {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(Array(quickReplies.prefix(4).enumerated()), id: \.offset) { _, quick in
                                        Button {
                                            replyText = quick
                                            replyOpen = true
                                        } label: {
                                            Text(quick)
                                                .font(.caption)
                                                .padding(.horizontal, 10)
                                                .padding(.vertical, 6)
                                                .background(Theme.canvas, in: Capsule())
                                                .overlay(Capsule().strokeBorder(Theme.edge.opacity(0.6), lineWidth: 1))
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(questionBusy)
                                    }
                                }
                            }
                        }

                        if questionIsOpen {
                            if let card, card.usesLiveMerge { LiveMergeControl(card: card, busy: questionBusy).id(card.id) }
                            if let card, card.hasQuestionWalkthrough {
                                questionItemsActionBar
                            } else if let card, DecisionContract.ownsActions(card) {
                                contractActionBar(card)
                            } else {
                                decisionActionBar
                            }
                        } else {
                            Text("This question has been handled.").font(.footnote).foregroundStyle(.secondary)
                        }

                        if replyOpen, let card {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(card.decisionHeadline ?? card.headline)
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(.secondary)
                                let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                                let canSendReply = !questionBusy && !preparingReplyImages && (!trimmed.isEmpty || !replyAttachments.isEmpty)
                                replyAttachmentSection(disabled: questionBusy || preparingReplyImages)
                                HStack(alignment: .bottom, spacing: 6) {
                                    TextField("Reply to session…", text: $replyText, axis: .vertical)
                                        .focused($replyFocused)
                                        .onAppear { replyFocused = true }
                                        .textFieldStyle(.plain)
                                        .lineLimit(1...5)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 8)
                                        .frame(minWidth: 0, maxWidth: .infinity, minHeight: 44)
                                        .accessibilityIdentifier("thread-reply-field")
                                    UnifiedComposerSendButton(
                                        canSend: canSendReply,
                                        isBusy: questionBusy,
                                        accessibilityLabel: "Send to session",
                                        accessibilityIdentifier: "thread-reply-send"
                                    ) {
                                        let effectiveText = trimmed.isEmpty ? "Please inspect the attached image(s)." : trimmed
                                        let sentImages = replyAttachments
                                        if let onCardReply {
                                            Task {
                                                let delivered = await onCardReply(card, effectiveText, sentImages)
                                                if delivered {
                                                    replyText = ""
                                                    replyAttachments = []
                                                    replyOpen = false
                                                }
                                            }
                                        } else {
                                            onCardPrimary(card, SupervisorCardAction(op: "reply", label: "Reply", value: effectiveText))
                                            replyText = ""
                                            replyAttachments = []
                                            replyOpen = false
                                        }
                                    }
                                }
                                .unifiedComposerPill(focused: replyFocused, horizontalPadding: 4, verticalPadding: 2)
                                Button("Cancel") {
                                    replyOpen = false
                                }
                                .font(.caption.weight(.medium))
                                .foregroundStyle(Theme.muted)
                                .buttonStyle(.plain)
                            }
                            .padding(.top, 4)
                            .id("thread-reply-composer")
                        }

                        if let questionNote { NoteLine(note: questionNote) }
                    }
                }

                if let evidence = card?.decisionView?.evidence, !evidence.isEmpty {
                    Section("Evidence") {
                        DecisionEvidenceLinks(evidence: evidence)
                    }
                }

                if let prCtx = effectivePRContext,
                   (trimmedNonEmpty(prCtx.title) != nil
                    || trimmedNonEmpty(prCtx.bodySummary) != nil
                    || SupervisorFormat.diffStatLine(prCtx) != nil
                    || !prCtx.files.isEmpty
                    || !prCtx.gates.isEmpty) {
                    Section("What changed") {
                        if let title = trimmedNonEmpty(prCtx.title) {
                            Text(title).font(.subheadline.weight(.semibold))
                        }
                        if let diffLine = SupervisorFormat.diffStatLine(prCtx) {
                            Text(diffLine)
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                        if let bodySummary = trimmedNonEmpty(prCtx.bodySummary) {
                            MarkdownContent(blocks: MarkdownParser.parse(bodySummary))
                        }
                        if !prCtx.gates.isEmpty {
                            FlowLayout(spacing: 6) {
                                ForEach(prCtx.gates) { gate in
                                    Chip(
                                        text: gate.state.map { "\(gate.label): \($0)" } ?? gate.label,
                                        color: Theme.ink
                                    )
                                }
                            }
                        }
                        if !prCtx.files.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Changed files")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                ForEach(prCtx.files.prefix(10), id: \.self) { file in
                                    Text(file)
                                        .font(.caption.monospaced())
                                        .foregroundStyle(Theme.ink)
                                }
                            }
                        }
                    }
                }

                Section("Recent thread activity") {
                    if loadingActivity && activity == nil { ProgressView("Loading thread activity…") }
                    if let activityError {
                        if isNotFoundActivity && hasSavedFallbackContext {
                            Text("Showing saved context from this coding session.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            Label(activityError, systemImage: "exclamationmark.triangle").foregroundStyle(.red)
                            Button("Retry") { Task { await loadActivity() } }
                        }
                    }
                    if let activity {
                        if let at = activity.scannedAt {
                            Text("From the latest scan · \(SupervisorFormat.agoPhrase(at))")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        if let owner = activity.lastOwnerMessage, let text = owner.text, !text.isEmpty {
                            activityMessage("You", text: text, at: owner.at)
                        } else if let at = activity.lastOwnerAt {
                            Text("You last replied \(SupervisorFormat.agoPhrase(at)). The message text is unavailable.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        if let agent = activity.lastAgentMessage, let text = agent.text, !text.isEmpty {
                            activityMessage("Agent", text: text, at: agent.at)
                        } else if let savedAgent = trimmedNonEmpty(card?.agentSummary) ?? trimmedNonEmpty(thread.lastAgentText) {
                            activityMessage("Agent", text: savedAgent, at: thread.lastActivityAt)
                        } else {
                            Text("No agent message was available in this scan.").foregroundStyle(.secondary)
                        }
                        if activity.activityTruncated == true {
                            Text("Showing the most recent part of a long message. Read the full conversation in the original app before deciding.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    } else if let recent = card?.recentMessages, !recent.isEmpty {
                        ForEach(recent) { msg in
                            activityMessage(msg.role == "user" ? "You" : "Agent", text: msg.text, at: msg.at)
                        }
                    } else if let savedAgent = trimmedNonEmpty(card?.agentSummary) ?? trimmedNonEmpty(thread.lastAgentText) {
                        activityMessage("Agent", text: savedAgent, at: thread.lastActivityAt)
                    }
                    NavigationLink {
                        FleetConversationView(
                            thread: thread,
                            fallbackMessages: card?.recentMessages ?? [],
                            fallbackSummary: trimmedNonEmpty(card?.agentSummary) ?? trimmedNonEmpty(thread.lastAgentText)
                        )
                    } label: {
                        Label("Read conversation", systemImage: "text.bubble")
                    }
                    .accessibilityIdentifier("supervisor-read-conversation")
                }

                if card == nil && !thread.key.hasPrefix("fleet:") {
                    Section("Message coding session") {
                        let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                        let canDirectSend = !directSendBusy && !preparingReplyImages && (!trimmed.isEmpty || !replyAttachments.isEmpty)
                        replyAttachmentSection(disabled: directSendBusy || preparingReplyImages)
                        HStack(alignment: .bottom, spacing: 6) {
                            TextField("Send message or attach images…", text: $replyText, axis: .vertical)
                                .textFieldStyle(.plain)
                                .lineLimit(1...5)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 44)
                            UnifiedComposerSendButton(
                                canSend: canDirectSend,
                                isBusy: directSendBusy,
                                accessibilityLabel: "Send to session",
                                accessibilityIdentifier: "thread-direct-send"
                            ) {
                                let effectiveText = trimmed.isEmpty ? "Please inspect the attached image(s)." : trimmed
                                let sentImages = replyAttachments
                                Task {
                                    directSendBusy = true
                                    directSendNote = nil
                                    defer { directSendBusy = false }
                                    do {
                                        let res = try await model.client.fleetSendMessage(
                                            threadKey: thread.key,
                                            message: effectiveText,
                                            images: sentImages
                                        )
                                        let note = SupervisorFormat.deliveryNote(res.delivery, fallback: "Sent to coding session.")
                                        directSendNote = note
                                        if !note.isAlert {
                                            replyText = ""
                                            replyAttachments = []
                                        }
                                    } catch let err as DaemonError {
                                        directSendNote = SupervisorFormat.failureNote(err)
                                    } catch {
                                        directSendNote = .init(text: "Couldn't reach OpenAGI.", isAlert: true)
                                    }
                                }
                            }
                        }
                        .unifiedComposerPill(focused: false, horizontalPadding: 4, verticalPadding: 2)
                        if let directSendNote {
                            NoteLine(note: directSendNote)
                        }
                    }
                }

                if !details.isEmpty {
                    Section("Thread status") {
                        ForEach(details) { detail in detailRow(detail) }
                    }
                }
                if let timeline = card?.timeline, !timeline.isEmpty {
                    Section("Decisions and updates") {
                        ForEach(timeline) { item in
                            VStack(alignment: .leading, spacing: 2) {
                                HStack {
                                    Text(item.label).font(.subheadline.weight(.medium))
                                    Spacer()
                                    if let at = item.at {
                                        Text(SupervisorFormat.clockTime(at)).font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                                if let detail = item.detail, !detail.isEmpty {
                                    Text(detail).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
                if let resources = card?.resources, !resources.isEmpty {
                    Section("Resources") {
                        ForEach(resources) { res in
                            if let raw = res.url, let url = URL(string: raw), url.scheme == "https" {
                                Button {
                                    openURL(url)
                                } label: {
                                    HStack {
                                        Label(res.label, systemImage: "arrow.up.right.square")
                                        Spacer()
                                    }
                                }
                            } else {
                                Label(res.label, systemImage: "doc.text")
                                    .font(.subheadline)
                            }
                        }
                    }
                }
                ForEach(proposed) { action in
                    Section("Proposed nudge") {
                        if let message = action.message { Text(message) }
                        if let why = action.detail ?? action.reason { Text(why).foregroundStyle(.secondary) }
                        Button("Send") { onSend(action) }.disabled(busyActionID != nil)
                        if let actionNote, actionNote.id == action.id { NoteLine(note: actionNote.note) }
                    }
                }
                if let actionNote, !proposed.contains(where: { $0.id == actionNote.id }) {
                    NoteLine(note: actionNote.note)
                }
            }
            .accessibilityIdentifier("supervisor-thread-details")
            .listStyle(.insetGrouped)
            .navigationTitle("Thread")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .photosPicker(
                isPresented: $showingReplyPhotos,
                selection: $replySelectedPhotos,
                maxSelectionCount: max(1, ChatAttachment.maximumCount - replyAttachments.count),
                matching: .images
            )
            .onChange(of: replySelectedPhotos) { _, items in
                guard !items.isEmpty else { return }
                Task { await importReplyPhotos(items) }
            }
            .fileImporter(isPresented: $showingReplyFiles, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
                Task { await importReplyFiles(result) }
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await loadActivity() }
            .task(id: thread.key) { await loadActivity() }
            .confirmationDialog(
                "Archive coding chat in Paseo?",
                isPresented: Binding(
                    get: { confirmArchiveSheetAction != nil },
                    set: { if !$0 { confirmArchiveSheetAction = nil } }
                ),
                titleVisibility: .visible,
                presenting: confirmArchiveSheetAction
            ) { action in
                Button("Archive Chat in Paseo", role: .destructive) {
                    confirmArchiveSheetAction = nil
                    if let card {
                        onCardConfirmedArchive(card, action)
                    }
                    dismiss()
                }
                Button("Just Dismiss Notification") {
                    confirmArchiveSheetAction = nil
                    onDismiss()
                    dismiss()
                }
                Button("Cancel", role: .cancel) {
                    confirmArchiveSheetAction = nil
                }
            } message: { _ in
                Text("Archiving hides “\(headerTitle)” from your active Paseo coding sessions. To only clear this notification message, choose Just Dismiss Notification.")
            }
        }
        .sheet(item: $pendingAnswerRequest) { request in
            NeedsYouAnswerComposerSheet(
                request: request,
                isBusy: questionBusy,
                onSend: { answer in
                    pendingAnswerRequest = nil
                    if let onCustomAnswer {
                        onCustomAnswer(answer)
                    } else {
                        onCardPrimary(request.card, SupervisorCardAction(op: "reply", label: answer, value: answer))
                    }
                },
                onCancel: {
                    pendingAnswerRequest = nil
                }
            )
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder
    private func replyAttachmentSection(disabled: Bool) -> some View {
        if !replyAttachments.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(replyAttachments) { attachment in
                        ZStack(alignment: .topTrailing) {
                            ChatAttachmentImage(attachment: attachment)
                                .frame(width: 68, height: 68)
                                .clipShape(.rect(cornerRadius: 10))
                            Button("Remove image", systemImage: "xmark.circle.fill") {
                                replyAttachments.removeAll { $0.id == attachment.id }
                            }
                            .labelStyle(.iconOnly)
                            .buttonStyle(.bordered)
                            .buttonBorderShape(.circle)
                        }
                    }
                }
            }
        }
        Menu {
            Button("Photo Library", systemImage: "photo.on.rectangle") { showingReplyPhotos = true }
            Button("Paste Image", systemImage: "doc.on.clipboard") {
                Task { await pasteReplyImages() }
            }
            Button("Choose Image File", systemImage: "folder") { showingReplyFiles = true }
        } label: {
            Label("Attach or paste image", systemImage: "plus.circle")
                .font(.footnote.weight(.medium))
        }
        .disabled(disabled || replyAttachments.count >= ChatAttachment.maximumCount)
        if preparingReplyImages {
            ProgressView("Preparing images…").font(.caption)
        }
        if let replyAttachmentError {
            Text(replyAttachmentError).font(.caption).foregroundStyle(.red)
        }
    }

    private func importReplyPhotos(_ photos: [PhotosPickerItem]) async {
        guard !preparingReplyImages else { return }
        preparingReplyImages = true
        replyAttachmentError = nil
        defer {
            preparingReplyImages = false
            replySelectedPhotos = []
        }
        do {
            let remaining = ChatAttachment.maximumCount - replyAttachments.count
            for photo in photos.prefix(max(0, remaining)) {
                guard let data = try await photo.loadTransferable(type: Data.self) else {
                    throw ChatAttachmentPreparation.Failure.unreadable
                }
                replyAttachments.append(try await ChatAttachmentPreparation.prepare(data, name: "Photo.jpg"))
            }
        } catch {
            replyAttachmentError = error.localizedDescription
        }
    }

    private func importReplyFiles(_ result: Result<[URL], Error>) async {
        guard !preparingReplyImages else { return }
        preparingReplyImages = true
        replyAttachmentError = nil
        defer { preparingReplyImages = false }
        do {
            let urls = try result.get()
            let remaining = ChatAttachment.maximumCount - replyAttachments.count
            for url in urls.prefix(max(0, remaining)) {
                replyAttachments.append(try await ChatAttachmentPreparation.file(url))
            }
        } catch {
            replyAttachmentError = error.localizedDescription
        }
    }

    private func pasteReplyImages() async {
        guard !preparingReplyImages else { return }
        let remaining = ChatAttachment.maximumCount - replyAttachments.count
        guard remaining > 0 else {
            replyAttachmentError = "Attach up to \(ChatAttachment.maximumCount) images per message."
            return
        }
        let rawImages: [UIImage] = UIPasteboard.general.images ?? (UIPasteboard.general.image.map { [$0] } ?? [])
        guard !rawImages.isEmpty else {
            replyAttachmentError = "Clipboard doesn't contain an image."
            return
        }
        preparingReplyImages = true
        replyAttachmentError = nil
        defer { preparingReplyImages = false }
        do {
            for img in rawImages.prefix(remaining) {
                guard let data = img.pngData() ?? img.jpegData(compressionQuality: 0.9) else {
                    throw ChatAttachmentPreparation.Failure.unreadable
                }
                replyAttachments.append(try await ChatAttachmentPreparation.prepare(data, name: "Pasted image.jpg"))
            }
        } catch {
            replyAttachmentError = error.localizedDescription
        }
    }

    @ViewBuilder
    private var decisionActionBar: some View {
        let isCompletionOrError = card?.kind == "completed" || question?.kind == "completed" || question?.kind == "session-error"
        let options = isCompletionOrError ? [] : filteredQuestionOptions
        let extras = (card?.extraActions ?? []).filter { $0.op != "defer" && $0.op != "dismiss" && !$0.label.isEmpty && card?.replacesMerge($0) != true }
        VStack(alignment: .leading, spacing: 8) {
            FlowLayout(spacing: 8) {
                if isCompletionOrError {
                    if let card, card.kind == "completed", let url = card.needsYouPullRequestURL {
                        Link("Open PR", destination: url).buttonStyle(.borderedProminent)
                    }
                    if let action = card?.primaryAction, action.op == "archive_session" {
                        DeckPillButton(title: action.label, filled: false, enabled: !questionBusy) {
                            confirmArchiveSheetAction = action
                        }
                    }
                    let clearLabel = card?.kind == "completed" ? "Dismiss update" : "Done"
                    DeckPillButton(title: questionBusy ? "Working…" : clearLabel, filled: false, enabled: !questionBusy) {
                        onDismiss()
                        dismiss()
                    }
                    if card != nil {
                        DeckPillButton(title: replyOpen ? "Close reply" : "Reply", filled: false, enabled: !questionBusy) {
                            replyOpen.toggle()
                        }
                    }
                    if let card {
                        ForEach(Array(extras.enumerated()), id: \.offset) { _, extra in
                            DeckPillButton(title: extra.label, filled: false, enabled: !questionBusy) {
                                if extra.destructive || extra.op == "archive_session" {
                                    confirmArchiveSheetAction = extra
                                } else {
                                    onCardPrimary(card, extra)
                                }
                            }
                        }
                    }
                } else {
                    if let card, isMergeOrCiCard, let primary = card.primaryAction, !primary.label.isEmpty, !card.replacesMerge(primary) {
                        DeckPillButton(title: questionBusy ? "Working…" : primary.label, filled: true, enabled: !questionBusy) {
                            onCardPrimary(card, primary)
                        }
                        ForEach(Array(extras.enumerated()), id: \.offset) { _, extra in
                            DeckPillButton(title: extra.label, filled: false, enabled: !questionBusy) {
                                onCardPrimary(card, extra)
                            }
                        }
                    }
                    ForEach(Array(options.enumerated()), id: \.element) { idx, option in
                        DeckPillButton(title: option, filled: !isMergeOrCiCard && idx == 0, enabled: !questionBusy) {
                            if option == "Answer question" {
                                replyOpen = true
                            } else if let card, NeedsYouInputDetector.requiresCustomInput(label: option) {
                                let action = SupervisorCardAction(op: "answer", label: option, value: option)
                                pendingAnswerRequest = NeedsYouAnswerComposerRequest(card: card, action: action)
                            } else {
                                onAnswer(option)
                            }
                        }
                    }
                    if card != nil {
                        DeckPillButton(title: replyOpen ? "Close reply" : "Reply", filled: false, enabled: !questionBusy) {
                            replyOpen.toggle()
                        }
                    }
                    // A snooze: say Later. Dismiss is in the card's More menu.
                    DeckPillButton(title: "Later", filled: false, enabled: !questionBusy) {
                        onDefer()
                    }
                }
            }
            if options.isEmpty && !isMergeOrCiCard && !isCompletionOrError {
                Label("Respond in the original app on your Mac. Reading this thread does not send an answer.", systemImage: "macbook")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.top, 4)
    }

    /// Reply and Later for an ask with several questions; the questions are
    /// answered through "Review N questions" above.
    private var questionItemsActionBar: some View {
        FlowLayout(spacing: 8) {
            DeckPillButton(title: replyOpen ? "Close reply" : "Reply", filled: false, enabled: !questionBusy) {
                if !replyOpen { replyText = "" }
                replyOpen.toggle()
            }
            .accessibilityIdentifier("thread-decision-reply")
            DeckPillButton(title: "Later", filled: false, enabled: !questionBusy) {
                onDefer()
            }
            .accessibilityIdentifier("thread-decision-later")
        }
        .padding(.top, 4)
    }

    /// Options from the decision contract, each once: the recommended one
    /// filled and tagged, a bypass captioned. Reply opens an empty composer.
    private func contractActionBar(_ card: SupervisorCard) -> some View {
        let ownedChoices = DecisionContract.choices(for: card)
        let choices = ownedChoices.isEmpty ? DecisionContract.displayChoices(for: card) : ownedChoices
        return VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(choices.enumerated()), id: \.element.id) { index, choice in
                DecisionChoiceButton(choice: choice, enabled: !questionBusy, fullWidth: true) {
                    if choice.action.needsCustomInput {
                        pendingAnswerRequest = NeedsYouAnswerComposerRequest(card: card, action: choice.action)
                    } else if choice.action.op == "answer" {
                        onAnswer(choice.action.value ?? choice.label)
                    } else {
                        onCardPrimary(card, choice.action)
                    }
                }
                .accessibilityIdentifier("thread-decision-choice-\(index)")
            }
            FlowLayout(spacing: 8) {
                DeckPillButton(title: replyOpen ? "Close reply" : "Reply", filled: false, enabled: !questionBusy) {
                    if !replyOpen { replyText = "" }
                    replyOpen.toggle()
                }
                .accessibilityIdentifier("thread-decision-reply")
                DeckPillButton(title: "Later", filled: false, enabled: !questionBusy) {
                    onDefer()
                }
            }
            if choices.isEmpty && !card.usesLiveMerge {
                Text("No options were offered. Reply with your call, or choose Later.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.top, 4)
    }

    private static func stripInternalMarkup(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: #"(?is)<oai-mem-citation\b.*?(?:</oai-mem-citation>|$)"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"(?is)<(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)\b.*?(?:</(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)>|$)"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func activityMessage(_ speaker: String, text: String, at: Date?) -> some View {
        let cleaned = Self.stripInternalMarkup(text)
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(speaker).font(.subheadline.weight(.semibold))
                if let at { Text(SupervisorFormat.clockTime(at)).font(.caption).foregroundStyle(.secondary) }
            }
            MarkdownContent(blocks: MarkdownParser.parse(cleaned.isEmpty ? text : cleaned)).textSelection(.enabled)
            let milestones = SupervisorMilestoneParser.parse(from: cleaned.isEmpty ? text : cleaned)
            if !milestones.isEmpty {
                BoardMilestoneStrip(milestones: milestones)
            }
        }
        .accessibilityIdentifier("thread-activity-\(speaker.lowercased())")
    }

    private func loadActivity() async {
        guard !loadingActivity, !thread.key.hasPrefix("fleet:") else { return }
        loadingActivity = true
        defer { loadingActivity = false }
        do {
            activity = try await model.client.fleetThreadDetail(key: thread.key)
            activityError = nil
            isNotFoundActivity = false
        } catch let error as DaemonError {
            isNotFoundActivity = (error == .notFound)
            activityError = error == .notFound
                ? "This thread is no longer in the latest scan. Its saved context is shown below."
                : SupervisorFormat.errorCopy(error).detail
        } catch {
            isNotFoundActivity = false
            activityError = "Couldn't load the thread activity. Your question has not been changed."
        }
    }

    @ViewBuilder
    private func detailRow(_ detail: Detail) -> some View {
        let content = VStack(alignment: .leading, spacing: 2) {
            Text(detail.label)
                .font(Theme.Typography.caption)
                .foregroundStyle(Theme.muted)
            Text(detail.value)
                .font(Theme.Typography.body)
                .foregroundStyle(detail.valueColor)
            if detail.url != nil {
                Text("Open in browser")
                    .font(Theme.Typography.caption)
                    .foregroundStyle(Theme.live)
                    .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, Theme.gutter)
        .padding(.vertical, Theme.Spacing.x3)

        if let url = detail.url {
            Button { openURL(url) } label: { content.contentShape(Rectangle()) }
                .buttonStyle(.plain)
        } else {
            content
        }
    }
}

// Left-to-right wrapping row, for a question's answer buttons: a handful of
// options of unknown length must wrap rather than squeeze or clip.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(subviews: subviews, width: proposal.width ?? .infinity)
        let height = rows.map(\.height).reduce(0, +) + spacing * CGFloat(max(0, rows.count - 1))
        let width = rows.map(\.width).max() ?? 0
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(subviews: subviews, width: bounds.width) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
                subviews[index].place(at: CGPoint(x: x, y: y + (row.height - size.height) / 2), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row {
        var indices: [Int] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func arrange(subviews: Subviews, width: CGFloat) -> [Row] {
        var rows: [Row] = []
        var current = Row()
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: width.isFinite ? width : nil, height: nil))
            let needed = current.indices.isEmpty ? size.width : current.width + spacing + size.width
            if needed > width, !current.indices.isEmpty {
                rows.append(current)
                current = Row()
            }
            current.width = current.indices.isEmpty ? size.width : current.width + spacing + size.width
            current.height = max(current.height, size.height)
            current.indices.append(index)
        }
        if !current.indices.isEmpty { rows.append(current) }
        return rows
    }
}

/// Pure helpers for deciding whether Supervisor review cards open in a native
/// sheet (short/thin Duo screens) and how autonomy banners track dismissal.
enum SupervisorDeckPresentation {
    static let inlineReviewMinHeight: CGFloat = 780

    static func shouldUseSheetReview(paneHeight: CGFloat, isCompactWidth: Bool, isUITesting: Bool) -> Bool {
        guard !isUITesting else { return false }
        return isCompactWidth || paneHeight < inlineReviewMinHeight
    }
}

enum SupervisorAutonomyBannerState {
    static func signature(for autonomy: SupervisorAutonomy?) -> String {
        guard let autonomy else { return "" }
        let latestID = autonomy.recentActions.first?.id ?? ""
        return "\(autonomy.handledCount):\(latestID)"
    }
}

/// A horizontal ScrollView draws into the safe area, so on the Duo cover the
/// channel chips ran under the vertical status column. This keeps the row
/// inside the safe area (the container never leaves it, and clips to it) and
/// fades the trailing edge so a row that overflows reads as scrollable.
private struct SafeAreaChipRow<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.layoutDirection) private var layoutDirection

    var body: some View {
        HStack(spacing: 0) {
            content
        }
        .clipped()
        .mask {
            HStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .black.opacity(0)],
                               startPoint: layoutDirection == .rightToLeft ? .trailing : .leading,
                               endPoint: layoutDirection == .rightToLeft ? .leading : .trailing)
                    .frame(width: 36)
            }
        }
    }
}

/// Channel chips keep their compact capsule; the tap target is 44 pt tall.
private struct ChipButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.vertical, 9)
            .contentShape(.rect)
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}

private struct MorningBriefSheet: View {
    let client: DaemonClient
    @State private var brief: DaemonClient.DeliveredBrief?
    @State private var loading = true
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        Group {
            if loading { ProgressView("Loading morning brief…") }
            else if failed {
                VStack {
                    Text("Couldn’t load Supervisor history.")
                    Button("Try again") { attempt += 1 }
                }
            } else if let brief {
                let date = Date(timeIntervalSince1970: brief.deliveredAt)
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        Text(Calendar.current.isDateInToday(date) ? "Delivered today" : "Latest available brief")
                            .font(.headline)
                        Text(date.formatted(date: .complete, time: .shortened)).foregroundStyle(.secondary)
                        MarkdownContent(blocks: MarkdownParser.parse(brief.text)).textSelection(.enabled)
                    }.padding()
                }
            } else {
                Text("No delivered morning brief found in Supervisor history.").padding()
            }
        }
        .navigationTitle("Morning Brief")
        .task(id: attempt) {
            loading = true
            failed = false
            do { brief = try await client.latestMorningBrief() }
            catch { failed = true }
            loading = false
        }
    }
}
