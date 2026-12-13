import SwiftUI
import SupervisorChannelsKit
import PhotosUI
import UIKit
import UniformTypeIdentifiers

// Native SwiftUI navigation, text entry and controls. Conversation state stays
// on AppModel so streaming replies and drafts survive tab and fold changes.
struct ChatView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.layoutDirection) private var layoutDirection
    @State private var columns: NavigationSplitViewVisibility = .all
    @State private var compactColumn: NavigationSplitViewColumn = .detail
    @State private var thread: ConversationThread = .agent
    @State private var didResolveInitialThread = false
    @State private var destination: ChatSheet?
    @State private var selectedMessage: UUID?
    var onClose: (() -> Void)? = nil

    private enum ChatSheet: String, Identifiable {
        case model, budget, settings, fallback, conversations
        var id: String { rawValue }
    }

    private var conversation: ChatConversation {
        model.conversations.selected(thread)
    }

    var body: some View {
        Group {
            if onClose != nil {
                // A supporting pane already shares the workspace's width.
                // A nested split view can cover its detail and Close button.
                conversationNavigation
            } else {
                conversationSplitView
            }
        }
        .environment(\.hubMediaAuth, HubMediaAuthContext(
            baseURL: model.credentials.server,
            bearerToken: model.credentials.token
        ))
        .sheet(item: $destination) { sheet in
            switch sheet {
            case .model:
                NavigationStack {
                    ModelSettingsView()
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { destination = nil } } }
                }
            case .budget:
                NavigationStack {
                    BudgetSettingsView()
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { destination = nil } } }
                }
            case .settings: SettingsView(onRevoked: { AppSession.shared.revoked() })
            case .fallback: FallbackChatView()
            case .conversations:
                NavigationStack {
                    ConversationBrowser(thread: $thread) { message in
                        selectedMessage = message
                        destination = nil
                    }
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { destination = nil } } }
                }
            }
        }
        .task { await model.conversations.refresh() }
        .onAppear {
            if !didResolveInitialThread {
                didResolveInitialThread = true
                if let requested = model.requestedChatThread {
                    thread = requested
                    model.requestedChatThread = nil
                } else if !ProcessInfo.processInfo.arguments.contains("--ui-testing") && !model.isOnPhone {
                    thread = .supervisor
                }
            }
        }
        .onChange(of: model.requestedChatThread, initial: true) { _, requested in
            guard let requested else { return }
            didResolveInitialThread = true
            thread = requested
            model.requestedChatThread = nil
        }
        .onChange(of: model.requestedDirectConversationThreadKey, initial: true) { _, threadKey in
            guard let threadKey, !threadKey.isEmpty else { return }
            didResolveInitialThread = true
            thread = .supervisor
            compactColumn = .detail
            withAnimation(.easeInOut(duration: 0.2)) {
                columns = .detailOnly
            }
        }
        .onChange(of: model.isOnPhone) { _, isOnPhone in
            if !didResolveInitialThread && !ProcessInfo.processInfo.arguments.contains("--ui-testing") {
                thread = isOnPhone ? .agent : .supervisor
            }
        }
    }

    // Unfolded like a book, the conversation list fills the leading page
    // and the conversation, composer included, the trailing one, so neither
    // runs across the fold.
    private var conversationSplitView: some View {
        GeometryReader { geometry in
            let page = ChatBookPages.sidebarWidth(division: DuoLayout.division(in: geometry, layoutDirection: layoutDirection),
                                                  size: geometry.size, rightToLeft: layoutDirection == .rightToLeft)
            NavigationSplitView(columnVisibility: $columns, preferredCompactColumn: $compactColumn) {
                ConversationBrowser(thread: $thread) { message in
                    selectedMessage = message
                    compactColumn = .detail
                    if model.requestedDirectConversationThreadKey != nil {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            columns = .detailOnly
                        }
                    }
                }
                .navigationSplitViewColumnWidth(min: page ?? 220, ideal: page ?? 260, max: page ?? 300)
            } detail: {
                chatDetailView
            }
            .navigationSplitViewStyle(.balanced)
        }
    }

    @ViewBuilder
    private var chatDetailView: some View {
        if thread == .supervisor && !model.isOnPhone && onClose == nil {
            SupervisorView(
                navigationTitle: "Supervisor chat",
                externalScrollToMessageID: selectedMessage,
                onExternalScrollConsumed: { selectedMessage = nil },
                onOpenConversations: { destination = .conversations },
                onOpenModel: { destination = .model },
                onOpenSettings: { destination = .settings }
            )
        } else {
            conversationNavigation
        }
    }

    private var conversationNavigation: some View {
        NavigationStack {
            ChatConversationView(conversation: conversation, title: thread == .agent ? "Chat" : "Supervisor chat",
                                 scrollToMessageID: selectedMessage, onHistorySelectionConsumed: { selectedMessage = nil })
                .id(conversation.identity)
                .toolbar {
                    ToolbarItemGroup(placement: .primaryAction) {
                        Button("Conversations", systemImage: "text.bubble") { destination = .conversations }
                            .accessibilityIdentifier("chat-conversations")
                        // Model, Budget and Settings live in this one More menu.
                        Menu {
                            Button("Model", systemImage: "cpu") { destination = .model }
                                .accessibilityIdentifier("chat-model")
                            if onClose != nil {
                                Picker("Conversation", selection: $thread) {
                                    Text("Agent").tag(ConversationThread.agent)
                                    Text("Supervisor").tag(ConversationThread.supervisor)
                                }
                            }
                            Button("Budget", systemImage: "dollarsign.circle") { destination = .budget }
                            Button("Settings", systemImage: "gearshape") { destination = .settings }
                            if !model.isOnPhone {
                                Button("Chat without server", systemImage: "network.slash") { destination = .fallback }
                            }
                        } label: { Label("Chat options", systemImage: "ellipsis") }
                        .accessibilityIdentifier("chat-options")
                        if let onClose {
                            Button("Close chat", systemImage: "xmark", action: onClose)
                                .accessibilityIdentifier("close-chat-pane")
                        }
                    }
                }
        }
    }
}

// The conversation screen itself, shared by the Chat tab (thread "agent") and
// the Supervisor tab's "Ask supervisor" (thread "supervisor"): the same
// bubbles and transport, its own title, its own conversation, and a few
// starter questions while it is empty. The conversation lives on AppModel
// (see `ChatConversation`), so this view only draws it.
struct ChatConversationView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.appCanvas) private var canvas
    @Environment(\.chatFont) private var chatFont

    let conversation: ChatConversation
    var title: String
    var scrollToMessageID: UUID? = nil
    var showsTitle = true
    var starters: [String] = []
    var placeholder = "Message OpenAGI"
    var emptyDetail = "OpenAGI reads this the same way it reads everything else you tell it."
    var topAccessory: ((Bool, CGSize) -> AnyView)? = nil
    // The host (the Supervisor) already says OpenAGI can't be reached in its
    // own banner: the chat doesn't say it a second time.
    var hostShowsUnreachable = false
    var composerAccessory: ((Bool, SupervisorChatPulseBar?) -> AnyView)? = nil
    var composerSettings: AnyView? = nil
    var onComposerFocusChanged: (Bool) -> Void = { _ in }
    var onHistorySelectionConsumed: () -> Void = {}
    var onOpenAgentThread: ((FleetThread) -> Void)? = nil
    var onReplyToAgent: ((DispatchedAgentRef) -> Void)? = nil

    private struct DirectAgentRoute: Identifiable, Hashable {
        let thread: FleetThread
        var id: String { thread.key }
        static func == (lhs: DirectAgentRoute, rhs: DirectAgentRoute) -> Bool {
            lhs.thread.key == rhs.thread.key
        }
        func hash(into hasher: inout Hasher) {
            hasher.combine(thread.key)
        }
    }

    @State private var scrollPosition = ScrollPosition(idType: UUID.self)
    @State private var isPinnedToBottom = true
    @State private var historyHeaderHeight: CGFloat = 0
    @State private var hasContentBelow = false
    @State private var isBottomVisible = false
    @State private var userIsScrolling = false
    @State private var showingPhotos = false
    @State private var showingFiles = false
    @State private var selectedPhotos: [PhotosPickerItem] = []
    @State private var isPreparingImages = false
    @State private var attachmentError: String?
    private struct ReplyScope: Identifiable { let id: String }
    @State private var replyScope: ReplyScope?
    @State private var selectedAttachment: ChatAttachment?
    @State private var reviewingApproval: PendingAction?
    @State private var showingBudgetSheet = false
    @State private var showingWaitingPulseSheet = false
    @State private var showingAgentsPulseSheet = false
    @State private var directAgentRoute: DirectAgentRoute?
    // Cards put away in this chat. The approval stays in the Inbox.
    @State private var hiddenApprovals: Set<String> = []
    @State private var dictation = ChatDictation()
    // Voice Mode in the Supervisor chat: one continuous spoken conversation
    // through the hub. Both sides land in this same thread, so typing after
    // it continues the same history.
    @State private var voice: VoiceSession?
    // A voice start waiting on microphone permission; any stop invalidates it.
    @State private var pendingVoiceStart: UUID?
    @State private var voiceNote: String?
    @FocusState private var composerFocused: Bool
    @FocusState private var queuedEditFocused: Bool
    // The queue tray: folded to one line, or open (and then capped, so it
    // never pushes the conversation and the composer off screen). Nil: the
    // default for its length (open for one or two, folded for more).
    @State private var parallelQueueOpen = false
    @State private var queueOpen: Bool?
    @State private var queueContentHeight: CGFloat = 0
    @ScaledMetric(relativeTo: .footnote) private var queueMaxHeight: CGFloat = 200
    // Observed so the composer's busy line follows Settings at once.
    @AppStorage(BusySendBehavior.defaultsKey) private var busySendPreference = BusySendBehavior.default.rawValue
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var messages: [ChatMessage] { conversation.messages }

    var body: some View {
        GeometryReader { geometry in
            // Keep the composer below history in every pose. An overlay
            // arrangement can put it behind the message scroll view, where
            // it is visible but cannot receive taps or keyboard focus.
            let fold = DuoLayout.division(in: geometry, layoutDirection: layoutDirection)
            let rtl = layoutDirection == .rightToLeft
            let panes = ConversationRegions(size: geometry.size, division: fold, rightToLeft: rtl)
            ConversationLayout(division: fold, rightToLeft: rtl,
                               reservedHistoryHeight: historyHeaderHeight) {
                conversationContent(pane: panes.history.size)
                inputBar(in: panes.input.size)
            }
        }
        .background(canvas)
        .photosPicker(isPresented: $showingPhotos, selection: $selectedPhotos,
                      maxSelectionCount: max(1, ChatAttachment.maximumCount - conversation.draftAttachments.count), matching: .images)
        .onChange(of: selectedPhotos) { _, photos in
            guard !photos.isEmpty else { return }
            Task { await importPhotos(photos) }
        }
        .fileImporter(isPresented: $showingFiles, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
            Task { await importFiles(result) }
        }
        .sheet(item: $replyScope) { scope in
            NavigationStack {
                List(messages.filter { $0.serverID == scope.id || $0.threadRootId == scope.id }) { line in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(line.role == .user ? "You" : "Supervisor").font(.caption)
                        Text(line.text).textSelection(.enabled)
                    }
                }
                .navigationTitle("Replies")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Back to conversation") { replyScope = nil }
                    }
                }
            }
        }
        .sheet(item: $selectedAttachment) { attachment in
            NavigationStack {
                ChatAttachmentImage(attachment: attachment, fullSize: true).padding()
                    .navigationTitle(attachment.name).navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { selectedAttachment = nil } } }
            }
        }
        .sheet(item: $reviewingApproval) { action in
            NavigationStack {
                ApprovalDetailView(action: action) {
                    model.bumpInboxGeneration()
                    await model.refreshInbox(force: true)
                }
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { reviewingApproval = nil } } }
            }
        }
        .sheet(isPresented: $showingBudgetSheet) {
            NavigationStack {
                BudgetSettingsView()
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showingBudgetSheet = false } } }
            }
        }
        .sheet(isPresented: $showingWaitingPulseSheet) {
            PendingApprovalsPulseSheet(
                items: pendingPulseApprovals,
                onApproveAll: {
                    let promptItems = pendingPulseApprovals.map { ApprovalCodePromptItem(code: $0.code, label: $0.label) }
                    guard !promptItems.isEmpty else { return }
                    Task { await conversation.send(ApprovalCodeParser.approveAllCommand(for: promptItems)) }
                },
                onCancelAll: {
                    let promptItems = pendingPulseApprovals.map { ApprovalCodePromptItem(code: $0.code, label: $0.label) }
                    guard !promptItems.isEmpty else { return }
                    Task { await conversation.send(ApprovalCodeParser.cancelAllCommand(for: promptItems)) }
                },
                onApprove: { item in
                    Task { await conversation.send("yes \(item.code)") }
                },
                onCancel: { item in
                    Task { await conversation.send("no \(item.code)") }
                },
                onJump: { item in
                    isPinnedToBottom = false
                    withAnimation(.easeInOut(duration: 0.25)) {
                        scrollPosition.scrollTo(id: item.messageID, anchor: .center)
                    }
                }
            )
        }
        .sheet(isPresented: $showingAgentsPulseSheet) {
            DispatchedAgentsPulseSheet(
                entries: dispatchedAgentEntries,
                liveThreads: liveFleetThreads,
                hierarchy: model.latestFleetHierarchy,
                onOpen: { thread in openDispatchedAgent(thread) },
                onReply: { ref in replyToDispatchedAgent(ref) }
            )
        }
        .navigationDestination(item: $directAgentRoute) { route in
            let liveThread = liveFleetThreads.first(where: { $0.key == route.thread.key }) ?? route.thread
            FleetConversationView(
                thread: liveThread,
                fallbackSummary: liveThread.lastAgentText,
                siblingThreads: liveFleetThreads,
                onSelectSibling: { sibling in
                    directAgentRoute = DirectAgentRoute(thread: sibling)
                }
            )
        }
        .onChange(of: conversation.queuedSubmissions.isEmpty) { _, isEmpty in
            if isEmpty { queueOpen = nil }
        }
        .navigationTitle(showsTitle ? title : "")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: composerFocused) { _, focused in
            if focused {
                dictation.stop()
                if isPinnedToBottom || isBottomVisible { scrollToLatest() }
            }
            onComposerFocusChanged(focused)
        }
        .task(id: conversation.identity) { await conversation.resume() }
        .onDisappear {
            if dictation.isListening { conversation.saveComposerState() }
            dictation.stop()
            stopVoice()
        }
        .onChange(of: conversation.identity) { _, _ in dictation.stop(); stopVoice() }
        // "This" means the card on screen now, not the one voice started on.
        .onChange(of: conversation.focusedCardID) { _, _ in voice?.setFocus(voiceFocus) }
        .onChange(of: conversation.focusedThreadKey) { _, _ in voice?.setFocus(voiceFocus) }
        .onChange(of: conversation.composerFocusRequest) { _, _ in composerFocused = true }
        .onChange(of: conversation.isSending) { _, sending in
            if !sending {
                Task { await model.conversations.refresh() }
                // A turn can raise an approval; show it under the reply.
                Task { await model.refreshInbox(force: true) }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            // Catching up on return (and pausing while away) is app-wide, for
            // every open chat: see ConversationLibrary.resumeOpenChats.
            // Voice never listens in the background.
            if phase == .background || (phase == .inactive && dictation.isListening) {
                if dictation.isListening { conversation.saveComposerState() }
                dictation.stop()
            }
            if phase != .active { stopVoice() }
        }
    }

    private func conversationContent(pane: CGSize) -> some View {
        VStack(spacing: 0) {
            // The fixed part above the messages keeps its full height, and
            // the composer area never covers it (ConversationLayout).
            VStack(spacing: 0) {
                if let topAccessory { topAccessory(composerFocused, pane) }
                header
            }
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { historyHeaderHeight = $0 }
            messageScroll
                // Short histories may not scroll far enough to dismiss the keyboard.
                // Attach to the transcript only so tapping top chrome never blurs focus.
                .simultaneousGesture(TapGesture().onEnded { composerFocused = false })
        }
        // Messages expand across the full reading column on iPhone and Duo;
        // only a very wide window keeps a centered reading column.
        .frame(maxWidth: ChatColumn.maxWidth)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
    }

    @ViewBuilder
    private var header: some View {
        if conversation.historyStatus == .needsUpdate {
            Label("Update OpenAGI on your main to share this chat with your other devices.", systemImage: "arrow.down.circle")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding()
        } else if conversation.historyStatus == .needsPairing
                    || (conversation.historyStatus == .offline && !hostShowsUnreachable) {
            VStack(alignment: .leading, spacing: 8) {
                Label(conversation.historyStatus == .needsPairing
                      ? "Connect to your main again in Settings to load chat history."
                      : "Couldn't load chat history. Saved messages are still available.",
                      systemImage: "exclamationmark.bubble")
                Button("Retry", systemImage: "arrow.clockwise") { Task { await conversation.refresh() } }
                    .foregroundStyle(Theme.live)
                    .disabled(conversation.isRefreshingHistory)
            }
            .font(.footnote)
            .padding()
        }
    }

    // A first exchange can arrive while the Duo keyboard and decision deck
    // are both resizing. A lazy container can render that exchange without
    // ever exposing the rows to VoiceOver. Materialize short histories;
    // keep older conversations virtualized.
    @ViewBuilder
    private func transcriptRows<Rows: View>(@ViewBuilder content: () -> Rows) -> some View {
        if messages.count <= 8 {
            VStack(alignment: .leading, spacing: 0, content: content)
        } else {
            LazyVStack(alignment: .leading, spacing: 0, content: content)
        }
    }

    private var messageScroll: some View {
        ZStack(alignment: .bottom) {
            ScrollView {
                transcriptRows {
                    if conversation.nextBefore != nil {
                        VStack(spacing: 8) {
                            Button("Load earlier messages") {
                                Task { await conversation.loadOlder() }
                            }
                            .disabled(conversation.isLoadingOlder)
                            if conversation.isLoadingOlder { ProgressView("Loading earlier messages…") }
                            if let error = conversation.olderHistoryError {
                                Text(error).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.bottom)
                    }
                    if messages.isEmpty && conversation.historyStatus == .unknown {
                        ProgressView("Loading chat history…")
                            .frame(maxWidth: .infinity)
                            .padding(.top, Theme.Spacing.x8)
                    } else if messages.isEmpty && (conversation.historyStatus == .synced || conversation.historyStatus == .needsUpdate) {
                        chatHome
                            .padding(.horizontal, max(0, 20 - Theme.gutter))
                        if !starters.isEmpty { starterButtons }
                    }
                    ForEach(MessageGrouping.displayItems(for: messages), id: \.message.id) { item in
                        messageItemView(item)
                    }
                    ForEach(raisedApprovals) { action in
                        ChatApprovalCard(action: action, onReview: { reviewingApproval = action },
                                         onHide: { hiddenApprovals.insert(action.id) })
                            .padding(.top, Theme.Spacing.x3)
                    }
                    Color.clear.frame(height: 1)
                        .id(Self.endOfConversation)
                        .onScrollVisibilityChange(threshold: 0.01) { visible in
                            isBottomVisible = visible
                            if visible { isPinnedToBottom = true }
                        }
                }
                .scrollTargetLayout()
                .padding(Theme.gutter)
            }
            .accessibilityIdentifier("chat-history")
            .scrollPosition($scrollPosition)
            // Long histories open at the newest line. No bottom anchor for
            // .alignment: with a history about one screen tall it fed a
            // layout loop with the keyboard's safe area (the app hung as the
            // keyboard rose). A short chat reads from the top.
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .onScrollPhaseChange { _, phase in
                userIsScrolling = phase == .tracking || phase == .interacting || phase == .decelerating
            }
            .onScrollGeometryChange(for: ChatScrollGeometry.self) { geometry in
                ChatScrollGeometry(contentHeight: geometry.contentSize.height,
                                   viewportHeight: geometry.containerSize.height,
                                   offset: geometry.contentOffset.y, bottomInset: geometry.contentInsets.bottom)
            } action: { previous, geometry in
                hasContentBelow = !geometry.isAtBottom
                // Keyboard dismissal, fold changes and lazy multi-line row
                // measurement resize the scroll geometry after an initial or
                // post-send scroll. Settle again while pinned to the bottom.
                if (previous.viewportHeight != geometry.viewportHeight
                    || (previous.contentHeight != geometry.contentHeight && !geometry.isAtBottom))
                    && isPinnedToBottom && !userIsScrolling {
                    scrollToLatest()
                }
                // Loading history, streaming and keyboard resizing must
                // not turn a programmatic scroll into 'reading older'.
                // The final bottom update can arrive after the gesture
                // becomes idle, or when a wider layout fits the history.
                if geometry.isAtBottom { isPinnedToBottom = true }
                else if userIsScrolling { isPinnedToBottom = false }
            }
            .onChange(of: raisedApprovals.map(\.id)) { _, ids in
                guard !ids.isEmpty && (isPinnedToBottom || isBottomVisible) else { return }
                scrollToLatest()
                // A new card's height is only known after it lays out; settle
                // on the real end once it has.
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(150))
                    scrollToLatest()
                }
            }
            .onChange(of: messages) { old, new in
                if let first = old.first?.id, first != new.first?.id, old.last?.id == new.last?.id {
                    // Keep the message the reader was looking at in place
                    // when an earlier page is inserted above it.
                    isPinnedToBottom = false
                    scrollPosition.scrollTo(id: first, anchor: .top)
                } else if !new.isEmpty && (isPinnedToBottom || isBottomVisible) {
                    isPinnedToBottom = true
                    scrollToLatest()
                    // Lazy message rows resolve their wrapped height after
                    // materializing; settle onto the true end once laid out.
                    // Only when history first loads: on an ordinary append
                    // (a send and its reply) a short pane keeps the sent
                    // message in view instead of snapping past it.
                    guard old.isEmpty else { return }
                    Task { @MainActor in
                        await Task.yield()
                        if !messages.isEmpty && isPinnedToBottom && !userIsScrolling {
                            scrollToLatest()
                        }
                        try? await Task.sleep(for: .milliseconds(120))
                        if !messages.isEmpty && isPinnedToBottom && !userIsScrolling && !isBottomVisible {
                            withAnimation(nil) {
                                scrollPosition.scrollTo(id: Self.endOfConversation, anchor: .bottom)
                            }
                        }
                    }
                }
            }
            .onAppear {
                if let id = scrollToMessageID {
                    isPinnedToBottom = false
                    scrollPosition.scrollTo(id: id, anchor: .center)
                    onHistorySelectionConsumed()
                } else { scrollToLatest() }
            }
            .onChange(of: scrollToMessageID) { _, id in
                if let id {
                    isPinnedToBottom = false
                    scrollPosition.scrollTo(id: id, anchor: .center)
                    onHistorySelectionConsumed()
                }
            }
            .scrollDismissesKeyboard(.interactively)

            // A lazy stack's estimated height can still report more
            // content after its actual end has become visible.
            if !isPinnedToBottom && hasContentBelow && !isBottomVisible && !messages.isEmpty {
                jumpToLatestButton()
            }
        }
    }

    private var starterButtons: some View {
        VStack(spacing: Theme.Spacing.x2) {
            ForEach(starters, id: \.self) { starter in
                Button {
                    Task { await conversation.send(starter) }
                } label: {
                    Text(starter)
                        .font(Theme.Typography.secondary)
                        .foregroundStyle(Theme.live)
                        .padding(.horizontal, Theme.Spacing.x4)
                        .padding(.vertical, Theme.Spacing.x2)
                        .overlay(Capsule().strokeBorder(Theme.live.opacity(0.5), lineWidth: 1))
                }
                .disabled(conversation.isSending)
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func scrollToLatest() {
        withAnimation(nil) {
            if !raisedApprovals.isEmpty {
                // Approval cards follow the newest reply; keep them in view.
                scrollPosition.scrollTo(id: Self.endOfConversation, anchor: .bottom)
            } else if let latest = messages.last?.id {
                // An edge scroll can land in unmaterialized space when the
                // lazy history and keyboard change size in the same turn.
                // A real message ID gives SwiftUI a row to resolve and show.
                scrollPosition.scrollTo(id: latest, anchor: .bottom)
            }
            // Nothing to scroll to yet. An edge scroll here offset the empty
            // chat's centred content by the gutter.
        }
    }

    private func jumpToLatestButton() -> some View {
        let button = Button {
            isPinnedToBottom = true
            scrollToLatest()
        } label: {
            Image(systemName: "arrow.down")
                .font(.body.weight(.semibold))
                .frame(width: 44, height: 44)
        }
        .buttonBorderShape(.circle)
        .accessibilityLabel("Jump to latest")
        .accessibilityIdentifier("chat-jump-latest")
        .padding(.bottom, Theme.Spacing.x3)
        return Group {
            if #available(iOS 26.0, *) { button.buttonStyle(.glass) }
            else { button.buttonStyle(.bordered) }
        }
    }

    // DESIGN.md: "Consecutive messages from the same speaker tighten to 2pt
    // apart; a change of speaker opens to 12... a centred `caption` in
    // `muted` between the two groups" for a >15-minute gap.
    private func messageItemView(_ item: MessageGrouping.DisplayItem) -> some View {
        let isUser = item.message.role == .user
        let isLatestReply = item.message.id == latestFinishedReplyID
        let approvalItems = ApprovalCodeParser.extractAll(from: item.message.text)
        return VStack(alignment: .leading, spacing: Theme.Spacing.x1) {
            if let dividerText = item.timestampDividerText {
                Text(dividerText)
                    .font(Theme.Typography.caption)
                    .foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, alignment: .center)
            }
            // A shared thread: a question asked on the glasses or another
            // phone says where it came from. Lines from this phone don't.
            if isUser, let source = ChatSourceLabel.text(for: item.message, ownNodeID: model.credentials.nodeID) {
                Text(source)
                    .font(Theme.Typography.caption)
                    .foregroundStyle(Theme.muted)
            }
            if !item.message.attachments.isEmpty {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 100))], spacing: 8) {
                    ForEach(item.message.attachments) { attachment in
                        Button { selectedAttachment = attachment } label: {
                            ChatAttachmentImage(attachment: attachment)
                                .frame(height: 120).frame(maxWidth: .infinity)
                                .clipShape(.rect(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("chat-message-image")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            MessageBubbleRow(message: item.message, showsActions: isLatestReply)
            // Keep a single, stable child per lazy row as the keyboard
            // closes and the Supervisor deck reclaims vertical space.
            if let root = item.message.threadRootId {
                Button("View reply thread") { replyScope = ReplyScope(id: root) }
                    .font(.caption)
            }
            if conversation.thread == .supervisor,
               item.message.role == .assistant,
               let agents = item.message.dispatchedAgents,
               !agents.isEmpty {
                DispatchedAgentCardsList(
                    agents: agents,
                    liveThreads: liveFleetThreads,
                    hierarchy: model.latestFleetHierarchy,
                    onOpen: { openDispatchedAgent($0) },
                    onReply: { replyToDispatchedAgent($0) }
                )
            }
            if isLatestReply, !conversation.isReadOnly, !approvalItems.isEmpty {
                ChatConfirmationCodeBar(items: approvalItems, conversation: conversation)
            }
            if item.message.id == messages.last?.id, !conversation.isReadOnly,
               BudgetLimitPrompt.isBudgetExceeded(item.message) {
                ChatBudgetExceededBar(
                    message: item.message,
                    conversation: conversation,
                    onOpenBudgetSettings: { showingBudgetSheet = true }
                )
            }
            // One tap resends it in place, only when that cannot run a turn
            // twice: main rejected it before it ran, main never got it, or
            // delivery is unknown -- the resend keeps the same turn id, so
            // main replays or follows a turn it already has.
            if ChatRetry.showsGenericRetry(item.message) {
                Button {
                    Task { await conversation.retry(item.message) }
                } label: {
                    Label("Retry", systemImage: "arrow.clockwise")
                        .font(Theme.Typography.secondary.weight(.semibold))
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.borderless)
                .disabled(conversation.isSending)
                .foregroundStyle(item.message.isFailed ? Theme.alert : Theme.live)
                .accessibilityLabel("Retry sending")
                .accessibilityHint("Sends your message again. OpenAGI acts on it at most once.")
                .accessibilityIdentifier("chat-retry")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, item.spacingBefore)
        .id(item.message.id)
    }

    // Centred, one question and a short list of things to hand off. A tap
    // fills the composer rather than sending, so the owner can add detail.
    // Only the newest finished reply carries Copy and Share under it; older
    // ones keep them in the long-press menu, so the page stays quiet.
    private var latestFinishedReplyID: UUID? {
        guard let last = messages.last, last.role == .assistant, !last.isStreaming, !last.isFailed,
              !last.text.isEmpty else { return nil }
        return last.id
    }

    private static let endOfConversation = UUID()

    // Approvals this conversation raised since your latest message, shown
    // under its reply. Older ones, and other chats', live in the Inbox.
    private var raisedApprovals: [PendingAction] {
        guard let asked = messages.last(where: { $0.role == .user })?.timestamp else { return [] }
        return PendingAction.raised(in: model.workspace.pendingActions ?? [],
                                    thread: conversation.thread,
                                    conversationID: conversation.conversationID,
                                    since: asked,
                                    // A main that predates shared threads runs
                                    // phone chats under other session ids; keep
                                    // showing every recent approval there.
                                    scopedToSession: conversation.historyStatus != .needsUpdate,
                                    excluding: hiddenApprovals)
    }

    private var chatHome: some View {
        let isSupervisor = conversation.thread == .supervisor
        let suggestions = isSupervisor ? ChatHomeSuggestion.supervisorAll : ChatHomeSuggestion.all
        return VStack(spacing: Theme.Spacing.x6) {
            VStack(spacing: Theme.Spacing.x2) {
                Image(systemName: isSupervisor ? "binoculars" : "sparkles").font(.title).foregroundStyle(.tint)
                    .frame(width: 56, height: 56)
                    .background(.tint.opacity(0.12), in: .circle)
                    .accessibilityHidden(true)
                Text(isSupervisor ? "Your coding agents, one thread" : "What can I take off your plate?")
                    .font(.title2.bold()).multilineTextAlignment(.center)
                Text(isSupervisor
                     ? emptyDetail
                     : (model.isOnPhone
                        ? "Your agent, tasks and conversations live on this iPhone."
                        : "Ask for anything. OpenAGI works on it and checks with you before big steps."))
                    .font(Theme.Typography.secondary).foregroundStyle(Theme.muted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity)
            VStack(spacing: Theme.Spacing.x2) {
                ForEach(suggestions) { suggestion in
                    Button { conversation.draft = suggestion.prompt; composerFocused = true } label: {
                        HStack(spacing: Theme.Spacing.x3) {
                            Image(systemName: suggestion.symbol).font(.body).foregroundStyle(.tint)
                                .frame(width: 28)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(suggestion.title).font(.body.weight(.semibold)).foregroundStyle(Theme.ink)
                                Text(suggestion.detail).font(Theme.Typography.secondary).foregroundStyle(Theme.muted)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(Theme.Spacing.x4)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.surface, in: .rect(cornerRadius: 16, style: .continuous))
                        .contentShape(.rect(cornerRadius: 16))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("chat-suggestion-\(suggestion.id)")
                }
            }
            .frame(maxWidth: .infinity)
        }
        .padding(.vertical, 40)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-home")
    }

    @ViewBuilder
    private func inputBar(in pane: CGSize) -> some View {
        VStack(spacing: composerSettings == nil ? 8 : 3) {
            if let composerAccessory {
                let accessory = composerAccessory(composerFocused, supervisorPulse)
                if pane.height < 460 {
                    // Only the accessory scrolls. Never move the live editor
                    // into a different branch when the keyboard opens.
                    ViewThatFits(in: .vertical) {
                        accessory
                        ScrollView { accessory.frame(maxWidth: .infinity) }
                            .scrollBounceBehavior(.basedOnSize)
                    }
                } else {
                    accessory
                }
            }
            // Idle voice lives in the composer (no extra height on small
            // screens); the status row with Stop appears only while voice runs
            // or has something to say, such as an error or setup note.
            if supportsVoice, showsVoiceBar {
                SupervisorVoiceBar(status: voice?.status ?? VoiceStatus(), note: voiceNote,
                                   onDismiss: {
                                       voiceNote = nil
                                       voice?.dismissMessage()
                                   })
            }
            if conversation.isReadOnly {
                Text("Web conversation · Continue in a new chat with its latest 50 messages.")
                    .font(.footnote).foregroundStyle(.secondary)
                Button("Continue in new chat", systemImage: "square.and.pencil") {
                    Task { await model.conversations.create(thread: conversation.thread, sourceID: conversation.conversationID) }
                }
                .disabled(model.conversations.isCreating)
                .accessibilityIdentifier("chat-continue-web")
                if let error = model.conversations.error { Text(error).font(.footnote).foregroundStyle(.red) }
            } else {
            // Where the current turn stands when no reply streams here (a
            // queued follow-up running on main, another device's turn, a
            // dropped stream, main out of reach). Same model as the Mac.
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let status = conversation.turnStatus(now: context.date)
                // Out of reach with no turn involved is the host's banner to
                // say, when it has one; a reply that may still be running
                // keeps its line.
                let saidByHost = hostShowsUnreachable && (status.kind == .offline || status.kind == .reconnecting) && status.requestId == nil
                if status.isActive && !conversation.isStreamingHere && !saidByHost {
                    // Left-aligned with the conversation, not centered.
                    ChatTurnStatusLine(status: status)
                        .padding(.horizontal, 14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            if conversation.thread == .supervisor && !conversation.isReadOnly {
                if composerAccessory == nil { supervisorPulse }
                if composerAccessory == nil,
                   conversation.focusedCardID == nil,
                   let focusedKey = conversation.focusedThreadKey {
                    StandaloneAgentReplyChip(
                        agentTitle: standaloneReplyAgentTitle(forKey: focusedKey),
                        onClear: {
                            conversation.focusedThreadKey = nil
                            conversation.saveComposerState()
                        }
                    )
                }
            }
            if !conversation.hubParallelRunning.isEmpty { parallelQueueTray }
            if !conversation.queuedSubmissions.isEmpty { queuedSubmissionsTray }
            if !conversation.draftAttachments.isEmpty { attachmentStrip }
            if isPreparingImages { ProgressView("Preparing images…").font(.caption) }
            if let attachmentError {
                Text(attachmentError).font(.footnote).foregroundStyle(.red)
                    .accessibilityIdentifier("chat-attachment-error")
            }
            if let error = dictation.error { Text(error).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("chat-dictation-error") }
            if conversation.isBusy && canSend { busySendChoice }
            composerBar
                .layoutPriority(1)
            }
        }
    }

    private var supervisorPulse: SupervisorChatPulseBar? {
        guard conversation.thread == .supervisor, !conversation.isReadOnly else { return nil }
        let waiting = pendingPulseApprovals.count
        let entries = dispatchedAgentEntries
        let working = workingDispatchedAgentsCount(entries)
        guard waiting > 0 || !entries.isEmpty else { return nil }
        return SupervisorChatPulseBar(waitingCount: waiting, workingAgentsCount: working,
                                      dispatchedAgentCount: entries.count,
                                      onTapWaiting: { showingWaitingPulseSheet = true },
                                      onTapAgents: { showingAgentsPulseSheet = true })
    }

    // One pill holds every control, like Messages: attachments, the field,
    // the microphone and Send. Glass belongs to the pill, not each button.
    @ViewBuilder
    private var composerBar: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.composerRadius + 4, style: .continuous)
        let pill = composerLayout {
            attachmentMenu.buttonStyle(.plain).foregroundStyle(Theme.muted).frame(width: 44, height: 44)
            composerField
            if let composerSettings { composerSettings }
            dictationButton.buttonStyle(.plain).foregroundStyle(dictation.isListening ? Theme.alert : Theme.muted)
                .frame(width: 44, height: 44)
            if supportsVoice {
                voiceButton.buttonStyle(.plain).frame(width: 44, height: 44)
            }
            sendButton.buttonStyle(.plain).frame(width: 44, height: 44)
        }
        .padding(.horizontal, 4).padding(.vertical, 2)
        Group {
            if #available(iOS 26, *) {
                pill.glassEffect(.regular, in: shape)
            } else {
                pill.background(Theme.surface, in: shape)
                    .overlay(shape.strokeBorder(composerFocused ? Theme.live.opacity(0.6) : Theme.edge, lineWidth: Theme.hairlineWidth))
            }
        }
        .padding(.horizontal, composerSettings == nil ? 12 : 8)
        .padding(.vertical, composerSettings == nil ? 8 : 3)
    }

    private var composerLayout: ComposerLayout {
        ComposerLayout(prefersSeparateControls: dynamicTypeSize.isAccessibilitySize,
                       rightToLeft: layoutDirection == .rightToLeft, hasSettings: composerSettings != nil)
    }

    // The hub runs voice; a phone-only agent and read-only web chats have none.
    // The hub records voice turns in the main Supervisor conversation only, so
    // voice is offered only there, where the spoken turns will appear.
    private var supportsVoice: Bool {
        conversation.thread == .supervisor && conversation.conversationID == "main"
            && !conversation.isReadOnly && !model.isOnPhone
    }

    private func stopVoice() {
        pendingVoiceStart = nil
        voice?.stop()
    }

    private func startVoice() {
        voiceNote = nil
        voice?.dismissMessage()
        dictation.stop()
        composerFocused = false
        let attempt = UUID()
        pendingVoiceStart = attempt
        let identity = conversation.identity
        Task {
            let allowed = await VoiceAudio.requestPermission()
            // Leaving the chat, switching chats, dictating, backgrounding or
            // Stop while permission was pending must not start recording.
            guard pendingVoiceStart == attempt, conversation.identity == identity, scenePhase == .active else { return }
            pendingVoiceStart = nil
            guard allowed else {
                voiceNote = "Voice needs the microphone. Allow it in Settings › OpenAGI."
                return
            }
            let session = voice ?? VoiceSession(server: model.credentials.server, token: model.credentials.token, audio: VoiceAudio())
            session.onTurnSaved = { [conversation] in Task { await conversation.refresh() } }
            session.setFocus(voiceFocus)
            voice = session
            session.handsFree(true)
        }
    }

    // The item the composer names: a decision, or a coding thread asked
    // about from its detail view. Voice hears "this" the same way.
    private var voiceFocus: VoiceFocus {
        VoiceFocus(threadKey: conversation.focusedCardID == nil ? conversation.focusedThreadKey : nil,
                   questionId: conversation.focusedCardID)
    }

    private var voiceActive: Bool { (voice?.status.phase ?? .idle) != .idle || pendingVoiceStart != nil }
    private var showsVoiceBar: Bool {
        pendingVoiceStart != nil || SupervisorVoiceBar.shows(status: voice?.status ?? VoiceStatus(), note: voiceNote)
    }

    // One composer icon starts and stops voice, so voice never costs the
    // chat a full-width row. Live, it turns into a filled Stop in the alert
    // colour, and VoiceOver hears the state ("Listening").
    private var voiceButton: some View {
        Button {
            if voiceActive { stopVoice() } else { startVoice() }
        } label: {
            composerIcon(voiceActive ? "stop.fill" : "waveform")
                .background {
                    if voiceActive { Circle().fill(Theme.alert.opacity(0.16)).frame(width: 34, height: 34) }
                }
        }
        .foregroundStyle(voiceActive ? Theme.alert : Theme.live)
        .accessibilityLabel(voiceActive ? "Stop voice" : "Talk with Supervisor")
        .accessibilityValue(SupervisorVoiceBar.stateLabel(voice?.status ?? VoiceStatus()) ?? (pendingVoiceStart != nil ? "Starting" : ""))
        .accessibilityHint(voiceActive
            ? "Ends the spoken conversation with Supervisor."
            : "Starts a spoken conversation with Supervisor. Your words and replies are saved in this chat.")
        .accessibilityIdentifier(voiceActive ? "supervisor-voice-stop" : "supervisor-voice-start")
    }

    private var dictationButton: some View {
        Button {
            if dictation.isListening || dictation.isStarting { dictation.finish() }
            else {
                composerFocused = false
                stopVoice()
                conversation.saveComposerState()
                Task {
                    await dictation.start(draft: conversation.draft, currentDraft: { conversation.draft },
                                          checkpoint: { conversation.saveComposerState() }) { text in
                        conversation.draft = text
                    }
                }
            }
        } label: { composerIcon(dictation.isListening ? "stop.fill" : "mic") }
        .accessibilityLabel(dictation.isListening || dictation.isStarting ? "Stop dictation" : "Dictate message")
        .disabled(dictation.isFinishing)
        .accessibilityValue(dictation.isFinishing ? "Finishing" : dictation.isListening ? "Listening" : "")
        .accessibilityHint("Dictation appears in the message field. Review it before sending.")
        .accessibilityIdentifier("chat-dictation")
    }

    private var attachmentMenu: some View {
        Menu {
            Button("Photo Library", systemImage: "photo.on.rectangle") { showingPhotos = true }
            Button("Paste Image", systemImage: "doc.on.clipboard") {
                Task { await pasteImagesFromClipboard() }
            }
            Button("Choose Image File", systemImage: "folder") { showingFiles = true }
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--ui-attachment-fixture") {
                Button("Attach synthetic image") {
                    Task { await importSyntheticImage() }
                }
            }
            #endif
        } label: { composerIcon("plus") }
        .accessibilityLabel("Add images")
        .menuIndicator(.hidden)
        .accessibilityIdentifier("chat-attach")
        .disabled(isPreparingImages || conversation.draftAttachments.count >= ChatAttachment.maximumCount)
    }

    // Messages sent while a reply runs. Each row: Edit (inline; Save never
    // sends), Send now (interrupts the running reply, then sends this next)
    // and Remove. The status line says only what main confirmed.
    private var queuedSubmissionsTray: some View {
        let items = conversation.queuedSubmissions
        let editing = conversation.editingQueuedID != nil
        let open = ChatQueueTray.isOpen(choice: queueOpen, count: items.count, editing: editing)
        let collapsedHint = ChatQueueTray.collapsedHint(count: items.count, open: open, editing: editing)
        let boundedMaxHeight = min(queueMaxHeight, 200)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { queueOpen = !open }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "clock").font(.footnote).foregroundStyle(Theme.live)
                    Text(ChatQueueTray.title(count: items.count, editing: editing && items.first?.id == conversation.editingQueuedID))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                    if let collapsedHint {
                        Text("· \(collapsedHint)")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    } else if !open, let next = items.first {
                        Text(next.text)
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.up")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .rotationEffect(.degrees(open ? 0 : 180))
                }
                .padding(.horizontal, open ? 2 : 12)
                .frame(minHeight: 44)
                .background {
                    if !open {
                        RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                            .fill(Theme.surface)
                    }
                }
                .overlay {
                    if !open {
                        RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(editing)
            .accessibilityLabel(ChatQueueTray.title(count: items.count, editing: false))
            .accessibilityValue(open ? "Shown" : "Hidden")
            .accessibilityHint(open ? "Folds the queue" : "Shows each queued message")
            .accessibilityIdentifier("chat-queue-toggle")
            if open {
                if items.filter({ conversation.canRunQueuedInParallel(id: $0.id) }).count > 1 {
                    Button("Run all in parallel", systemImage: "arrow.triangle.branch") {
                        Task { await conversation.runAllQueuedInParallel() }
                    }
                    .font(.footnote)
                    .disabled(!conversation.parallelRequests.isEmpty || editing)
                    .accessibilityIdentifier("chat-queue-run-all-parallel")
                }
                if let running = conversation.hubRunning, running.mine != true {
                    Text("Running now from \(running.source?.name ?? "another device"): \(running.text)")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(2)
                        .accessibilityIdentifier("chat-queue-running")
                }
                // Capped and scrolling: the conversation and the composer
                // always keep their room.
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                            if conversation.editingQueuedID == item.id {
                                queuedEditor(item)
                            } else {
                                queuedRow(item, position: index + 1, of: items.count)
                            }
                        }
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { queueContentHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(max(queueContentHeight, 1), boundedMaxHeight))
            }
        }
        .padding(.horizontal, 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-queue")
    }

    private var parallelQueueTray: some View {
        DisclosureGroup(isExpanded: $parallelQueueOpen) {
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(conversation.hubParallelRunning) { item in
                        let outcome = conversation.parallelStopOutcomes[item.requestId]
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(item.text)
                                    .font(.footnote)
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(3)
                                if let outcome {
                                    Text(parallelStopLabel(outcome))
                                        .font(.caption)
                                        .foregroundStyle(outcome.settlesNext ? Theme.muted : Theme.caution)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            Button("Stop") {
                                Task { await conversation.stopParallelTurn(requestID: item.requestId) }
                            }
                            .buttonStyle(.bordered)
                            .disabled(conversation.parallelRequests.contains(item.requestId) || outcome?.settlesNext == true)
                            .accessibilityLabel("Stop parallel reply")
                            .accessibilityIdentifier("chat-parallel-stop")
                        }
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: 112)
        } label: {
            Label("Running in parallel (\(conversation.hubParallelRunning.count))", systemImage: "arrow.triangle.branch")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Theme.live)
                .frame(minHeight: 34)
        }
        .padding(.horizontal, 14)
        .accessibilityIdentifier("chat-parallel-queue")
    }

    private func parallelStopLabel(_ outcome: TurnInterruptOutcome) -> String {
        switch outcome {
        case .stopping: return "Stopping after the current action"
        case .finished, .nothingRunning: return "Already finished"
        case .interrupted: return "Stopped"
        case .notFound, .unsupported, .unreachable: return "Couldn't confirm stop"
        }
    }

    private func queuedRow(_ item: QueuedChatSubmission, position: Int, of total: Int) -> some View {
        let canSendNow = conversation.canSendQueuedNow(id: item.id)
        let sendNowLabel = conversation.isSending ? "Interrupt & send" : "Send now"
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Group {
                    if item.sendNow == .requesting { ProgressView().controlSize(.mini) }
                    else { Image(systemName: item.sendNow == nil ? "clock" : "arrow.up.to.line") }
                }
                .font(.caption)
                .foregroundStyle(Theme.live)
                .accessibilityHidden(true)
                Text(item.text)
                    .font(.footnote)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityLabel("Queued message \(position) of \(total): \(item.text)")
                    .accessibilityIdentifier("chat-queued-text")
                if !item.attachments.isEmpty {
                    Text("\(item.attachments.count) img")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                Button {
                    if conversation.beginEditingQueued(id: item.id) { queuedEditFocused = true }
                } label: {
                    Text("Edit").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Theme.live)
                .buttonStyle(.plain)
                .disabled(conversation.editingQueuedID != nil || item.origin?.heldBy != nil || conversation.parallelRequests.contains(item.requestID))
                .accessibilityLabel("Edit queued message")
                .accessibilityIdentifier("chat-queued-edit")
                Button {
                    Task { await conversation.sendQueuedNow(id: item.id) }
                } label: {
                    Image(systemName: "arrow.up.circle.fill").font(.body)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(canSendNow ? Theme.live : Theme.muted)
                .disabled(!canSendNow)
                .accessibilityLabel(conversation.isSending ? "Interrupt reply and send this now" : "Send this next")
                .accessibilityIdentifier("chat-queued-send-now")
                .help(sendNowLabel)
                Button {
                    conversation.removeQueuedSubmission(id: item.id)
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.body)
                        .foregroundStyle(Theme.muted)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(item.origin?.heldBy != nil || conversation.parallelRequests.contains(item.requestID))
                .accessibilityLabel("Remove queued message")
                .accessibilityIdentifier("chat-queued-remove")
            }
            if let origin = item.origin {
                // Where this message is on the hub's shared queue.
                let notes = [
                    origin.mine ? nil : "From \(origin.sourceName ?? "another device")",
                    origin.heldBy.map { "Being edited on \($0)" },
                    origin.pendingUpload && origin.error == nil
                        ? (origin.uploadAttempted ? "Checking whether main got this; Edit opens once it answers" : "Not on main yet; sends when connected") : nil
                ].compactMap { $0 }
                if !notes.isEmpty {
                    Text(notes.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .accessibilityIdentifier("chat-queued-origin")
                }
                if let error = origin.error {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(Theme.caution)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("chat-queued-error")
                }
            }
            if conversation.canRunQueuedInParallel(id: item.id) || conversation.parallelRequests.contains(item.requestID) {
                Button {
                    Task { await conversation.runQueuedInParallel(id: item.id) }
                } label: {
                    Label(conversation.parallelRequests.contains(item.requestID) ? "Starting…" : "Run in parallel",
                          systemImage: "arrow.triangle.branch")
                        .font(.footnote)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.live)
                .disabled(!conversation.canRunQueuedInParallel(id: item.id))
                .accessibilityHint("Keeps the primary reply running.")
                .accessibilityIdentifier("chat-queued-parallel")
            }
            if let state = item.sendNow {
                Text(state.label)
                    .font(.caption)
                    .foregroundStyle(state.isError ? Theme.caution : Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("chat-queued-status")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.edge, lineWidth: 1))
        // Each control stays its own element, so VoiceOver, Voice Control
        // ("Tap Edit") and Full Keyboard Access reach every one.
        .accessibilityElement(children: .contain)
    }

    // Inline editor. Return adds a line; only Save changes the message, and
    // Save never sends it -- the queue continues by itself afterwards.
    private func queuedEditor(_ item: QueuedChatSubmission) -> some View {
        @Bindable var conversation = conversation
        return VStack(alignment: .leading, spacing: 6) {
            TextField("Queued message", text: $conversation.queuedEditDraft, axis: .vertical)
                .font(Theme.Typography.caption)
                .lineLimit(1...6)
                .focused($queuedEditFocused)
                .accessibilityLabel("Edit queued message")
                .accessibilityIdentifier("chat-queued-edit-field")
            HStack {
                Text("The queue waits here until you save.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                Spacer()
                Button("Cancel", role: .cancel) {
                    conversation.cancelQueuedEdit()
                    queuedEditFocused = false
                }
                .font(.caption.weight(.semibold))
                .keyboardShortcut(.cancelAction)
                .accessibilityIdentifier("chat-queued-cancel")
                Button("Save") {
                    if conversation.saveQueuedEdit() { queuedEditFocused = false }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .tint(Theme.live)
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(conversation.queuedEditDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && item.attachments.isEmpty)
                .accessibilityHint("Saves the change. It does not send.")
                .accessibilityIdentifier("chat-queued-save")
            }
        }
        .padding(10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.live.opacity(0.6), lineWidth: 1))
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 12) {
                ForEach(conversation.draftAttachments) { attachment in
                    ZStack(alignment: .topTrailing) {
                        ChatAttachmentImage(attachment: attachment)
                            .frame(width: 80, height: 80).clipShape(.rect(cornerRadius: 12))
                            .accessibilityIdentifier("chat-draft-image")
                        Button("Remove image", systemImage: "xmark.circle.fill") {
                            conversation.draftAttachments.removeAll { $0.id == attachment.id }
                        }
                        .labelStyle(.iconOnly).buttonStyle(.bordered).buttonBorderShape(.circle)
                        .accessibilityIdentifier("chat-remove-image")
                    }
                }
            }.padding(.horizontal)
        }.fixedSize(horizontal: false, vertical: true)
    }

    private func appendImages(_ images: [ChatAttachment]) {
        guard conversation.draftAttachments.count + images.count <= ChatAttachment.maximumCount else {
            attachmentError = "Attach up to \(ChatAttachment.maximumCount) images per message."
            return
        }
        conversation.draftAttachments.append(contentsOf: images)
    }

    private func importPhotos(_ photos: [PhotosPickerItem]) async {
        guard !isPreparingImages else { return }
        isPreparingImages = true
        attachmentError = nil
        defer { isPreparingImages = false; selectedPhotos = [] }
        do {
            var prepared: [ChatAttachment] = []
            for photo in photos {
                guard let data = try await photo.loadTransferable(type: Data.self) else { throw ChatAttachmentPreparation.Failure.unreadable }
                prepared.append(try await ChatAttachmentPreparation.prepare(data, name: "Photo.jpg"))
            }
            appendImages(prepared)
        } catch { attachmentError = error.localizedDescription }
    }

    private func importFiles(_ result: Result<[URL], Error>) async {
        guard !isPreparingImages else { return }
        isPreparingImages = true
        attachmentError = nil
        defer { isPreparingImages = false }
        do {
            let urls = try result.get()
            guard urls.count + conversation.draftAttachments.count <= ChatAttachment.maximumCount else {
                attachmentError = "Attach up to \(ChatAttachment.maximumCount) images per message."
                return
            }
            var prepared: [ChatAttachment] = []
            for url in urls { prepared.append(try await ChatAttachmentPreparation.file(url)) }
            appendImages(prepared)
        } catch { attachmentError = error.localizedDescription }
    }

    private func pasteImagesFromClipboard() async {
        guard !isPreparingImages else { return }
        let remaining = ChatAttachment.maximumCount - conversation.draftAttachments.count
        guard remaining > 0 else {
            attachmentError = "Attach up to \(ChatAttachment.maximumCount) images per message."
            return
        }
        let rawImages: [UIImage] = UIPasteboard.general.images ?? (UIPasteboard.general.image.map { [$0] } ?? [])
        guard !rawImages.isEmpty else {
            attachmentError = "Clipboard doesn't contain an image."
            return
        }
        isPreparingImages = true
        attachmentError = nil
        defer { isPreparingImages = false }
        do {
            var prepared: [ChatAttachment] = []
            for img in rawImages.prefix(remaining) {
                guard let rawData = img.pngData() ?? img.jpegData(compressionQuality: 0.9) else {
                    throw ChatAttachmentPreparation.Failure.unreadable
                }
                prepared.append(try await ChatAttachmentPreparation.prepare(rawData, name: "Pasted image.jpg"))
            }
            appendImages(prepared)
        } catch { attachmentError = error.localizedDescription }
    }

    #if DEBUG
    private func importSyntheticImage() async {
        isPreparingImages = true
        defer { isPreparingImages = false }
        do {
            let data = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQKHgAAAI8AXnXjkfVAAAAAElFTkSuQmCC")!
            appendImages([try await ChatAttachmentPreparation.prepare(data, name: "Synthetic image.png")])
        } catch { attachmentError = error.localizedDescription }
    }
    #endif

    private var composerField: some View {
        @Bindable var conversation = conversation
        return TextField(placeholder, text: $conversation.draft, axis: .vertical)
            .id(conversation.composerRevision)
            .focused($composerFocused)
            .font(chatFont)
            .textFieldStyle(.plain)
            .lineLimit(1...(dynamicTypeSize.isAccessibilitySize ? 3 : 5))
            .submitLabel(.send)
            .onSubmit { sendDraft() }
            .padding(.horizontal, composerSettings == nil ? 6 : 10)
            .padding(.vertical, composerSettings == nil ? 10 : 6)
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: composerSettings == nil ? 44 : 36)
            .accessibilityLabel(placeholder)
            .accessibilityIdentifier("chat-composer")
    }

    // While a reply runs: what Send will do (the Settings preference) and the
    // other choice for this one message.
    private var busySendChoice: some View {
        let preference = BusySendBehavior(rawValue: busySendPreference) ?? .default
        return HStack(spacing: 8) {
            Text(preference == .queue ? "A reply is running. Send queues this." : "A reply is running. Send stops it and sends this next.")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(preference.other == .sendNow ? "Send anyway" : "Queue instead") {
                sendDraft(override: preference.other)
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.bordered)
            .tint(preference.other == .sendNow ? Theme.alert : Theme.live)
            .accessibilityHint(preference.other == .sendNow
                ? "Stops the current reply and sends this next. An action already running finishes; nothing is undone."
                : "Waits until the current reply and earlier queued messages finish.")
            .accessibilityIdentifier("chat-send-other")
        }
        .padding(.horizontal, 16)
    }

    private var sendButton: some View {
        Button { sendDraft() } label: {
            Image(systemName: "arrow.up")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(canSend ? Color(uiColor: .systemBackground) : Theme.muted)
                .frame(width: 32, height: 32)
                .background(canSend ? Theme.ink : Theme.muted.opacity(0.2), in: .circle)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
            .accessibilityLabel(conversation.isBusy ? conversation.busySendBehavior.busyLabel : "Send")
            .disabled(!canSend)
            .contextMenu {
                if conversation.isBusy && canSend {
                    Button("Queue message", systemImage: "clock") { sendDraft(override: .queue) }
                    Button("Send anyway", systemImage: "arrow.up.to.line") { sendDraft(override: .sendNow) }
                }
            }
            .accessibilityIdentifier("chat-send")
    }

    private func composerIcon(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 18, weight: .medium))
            // Plain buttons take their label's size: the label itself is
            // the 44-point touch target.
            .frame(width: 44, height: 44)
            .contentShape(.rect)
    }

    private func sendDraft(override: BusySendBehavior? = nil) {
        guard canSend else { return }
        dictation.stop()
        if conversation.submitDraft(override: override) { isPinnedToBottom = true }
    }

    private var canSend: Bool {
        conversation.canSubmitDraft && !isPreparingImages && !dictation.isFinishing
    }

    // MARK: - Supervisor Chat Pulse & Dispatched Agents

    private var liveFleetThreads: [FleetThread] {
        model.latestFleetState?.snapshot?.threads ?? []
    }

    private var pendingPulseApprovals: [PendingApprovalPulseItem] {
        guard conversation.thread == .supervisor, !conversation.isReadOnly else { return [] }
        return SupervisorChatPulseParser.unrespondedApprovals(
            in: messages,
            queuedTexts: conversation.queuedSubmissions.map(\.text)
        )
    }

    private var dispatchedAgentEntries: [DispatchedAgentEntry] {
        guard conversation.thread == .supervisor else { return [] }
        return SupervisorChatPulseParser.dispatchedAgents(in: messages)
    }

    private func workingDispatchedAgentsCount(_ entries: [DispatchedAgentEntry]) -> Int {
        entries.reduce(0) { count, entry in
            let presentation = DispatchedAgentPresentation.resolve(
                ref: entry.ref,
                threads: liveFleetThreads,
                hierarchy: model.latestFleetHierarchy
            )
            return count + (presentation.isWorking ? 1 : 0)
        }
    }

    private func openDispatchedAgent(_ thread: FleetThread) {
        if let onOpenAgentThread {
            onOpenAgentThread(thread)
        } else {
            directAgentRoute = DirectAgentRoute(thread: thread)
        }
    }

    private func replyToDispatchedAgent(_ ref: DispatchedAgentRef) {
        if let onReplyToAgent {
            onReplyToAgent(ref)
        } else {
            conversation.focusedCardID = nil
            conversation.focusedThreadKey = ref.threadKey
            conversation.saveComposerState()
            conversation.requestComposerFocus()
        }
    }

    private func standaloneReplyAgentTitle(forKey key: String) -> String {
        if let live = liveFleetThreads.first(where: { $0.key == key }) {
            return SupervisorFormat.name(live)
        }
        if let entry = dispatchedAgentEntries.first(where: { $0.ref.threadKey == key }),
           let title = entry.ref.title?.trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        return SupervisorFormat.formatOpaqueKey(key)
    }
}

// "From Spencer's G2" above a user line another device sent into the shared
// thread. Nothing for this phone's own lines, or for lines whose source the
// daemon did not record.
enum ChatSourceLabel {
    static func text(for message: ChatMessage, ownNodeID: String) -> String? {
        guard message.role == .user, let sourceNodeId = message.sourceNodeId, sourceNodeId != ownNodeID else { return nil }
        let name = message.sourceName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? "From another device" : "From \(name)"
    }
}

// Which failed reply a "Try again" tap re-sends, and with what text -- or nil
// when it must not run. Retries used to skip `isSending`, so repeated taps, or
// a retry racing the composer, fired concurrent `POST /message` calls for the
// same node session: duplicated user turns, repeated tool side effects, and
// two streams writing one bubble. Now they share `send()`'s single-flight gate.
enum ChatRetry {
    static func showsGenericRetry(_ message: ChatMessage) -> Bool {
        (message.isFailed || message.deliveryUnknown) && message.retrySafe
    }

    static func target(failedID: UUID, in messages: [ChatMessage], isSending: Bool) -> (index: Int, userText: String, attachments: [ChatAttachment])? {
        guard !isSending,
              let index = messages.firstIndex(where: { $0.id == failedID }),
              showsGenericRetry(messages[index]),
              let user = messages[..<index].last(where: { $0.role == .user }),
              user.attachments.allSatisfy({ $0.data != nil })
        else { return nil }
        return (index, user.text, user.attachments)
    }

    enum BudgetResend: Equatable {
        case send(text: String, attachments: [ChatAttachment])
        case attachmentsUnavailable
        case nothingToResend
    }

    // "+$10 & retry" for a reply that is not retry-safe: re-send the user
    // turn immediately before the blocked reply, attachments included. Never
    // search further back -- that would re-send an older, different request.
    static func budgetResend(failedID: UUID, in messages: [ChatMessage]) -> BudgetResend {
        guard let index = messages.firstIndex(where: { $0.id == failedID }),
              let user = messages[..<index].last(where: { $0.role == .user })
        else { return .nothingToResend }
        guard user.attachments.allSatisfy({ $0.data != nil }) else { return .attachmentsUnavailable }
        guard !user.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !user.attachments.isEmpty
        else { return .nothingToResend }
        return .send(text: user.text, attachments: user.attachments)
    }
}

// DESIGN.md's copy rules ("Never: ... an error that does not say what to do
// next") applied to the one chat-specific failure this daemon has: no model
// provider configured yet. `.agentHostDisabled` gets its own legible line
// instead of falling into the generic "can't reach" copy that used to be
// indistinguishable from an actually-down daemon.
enum ChatErrorCopy {
    static func message(for error: DaemonError) -> String {
        switch error {
        case .imagesUnsupported:
            return "Update OpenAGI on your main server to send images. The images were not sent without their content."
        case .invalidImages(let detail):
            return detail
        case .agentHostDisabled:
            return "OpenAGI can't reply -- no agent host is configured on this daemon. Open its dashboard and finish setup, then try again."
        case .unauthorized:
            return "The server didn't authorize this chat. Your saved connection was kept. Check the enrollment and server version in Connection Settings."
        case .mainConnection(let issue):
            return issue.message
        case .notFound:
            return "This chat feature isn't available on the server. Check its OpenAGI version, then refresh. Your saved connection was kept."
        case .conflict:
            return "The server couldn't accept this turn yet. Refresh the conversation before sending again."
        case .server(let status, let message):
            if let clean = message?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty {
                return "The server returned error \(status): \(clean). Check the conversation before sending again."
            }
            return "The server returned error \(status). Check the conversation before sending again."
        case .malformedResponse:
            return "The server returned an unexpected chat response. Check its OpenAGI version, then refresh the conversation."
        case .unreachableHost, .transport:
            return "Couldn't confirm delivery. Check your connection and refresh the conversation before sending again."
        }
    }
}

// One row. Your lines sit in a compact bubble on the trailing side; a reply
// is plain text on the page, full width, like a document. While a reply
// streams, a working line says what the agent is doing. A failed reply is
// plain `alert` text (the app's own copy, never run through Markdown).
enum ApprovalCodePrompt {
    static func extractCode(from text: String) -> String? {
        ApprovalCodeParser.extractFirstCode(from: text)
    }

    static func extractAll(from text: String) -> [ApprovalCodePromptItem] {
        ApprovalCodeParser.extractAll(from: text)
    }
}

private struct ChatConfirmationCodeBar: View {
    let items: [ApprovalCodePromptItem]
    let conversation: ChatConversation

    var body: some View {
        if !conversation.isSending && !items.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Spacing.x2) {
                if items.count > 1 {
                    HStack(spacing: Theme.Spacing.x2) {
                        Button {
                            Task { await conversation.send(ApprovalCodeParser.approveAllCommand(for: items)) }
                        } label: {
                            Label("Approve all (\(items.count))", systemImage: "checkmark.circle.fill")
                                .font(.subheadline.weight(.semibold))
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .foregroundStyle(Color(uiColor: .systemBackground))
                                .background(Theme.ink, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("chat-confirm-yes-all")

                        Button {
                            Task { await conversation.send(ApprovalCodeParser.cancelAllCommand(for: items)) }
                        } label: {
                            Text("Cancel all")
                                .font(.subheadline.weight(.semibold))
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .foregroundStyle(Theme.ink)
                                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("chat-confirm-no-all")
                    }
                }

                ForEach(items) { item in
                    HStack(spacing: Theme.Spacing.x2) {
                        Button {
                            Task { await conversation.send("yes \(item.code)") }
                        } label: {
                            Label(items.count == 1 ? item.approveTitle : item.approveTitle, systemImage: "checkmark.circle.fill")
                                .font(items.count == 1 ? .subheadline.weight(.semibold) : .caption.weight(.semibold))
                                .lineLimit(1)
                                .padding(.horizontal, items.count == 1 ? 14 : 12)
                                .padding(.vertical, items.count == 1 ? 8 : 6)
                                .foregroundStyle(items.count == 1 ? Color(uiColor: .systemBackground) : Theme.ink)
                                .background(
                                    items.count == 1 ? Theme.ink : Theme.edge.opacity(0.18),
                                    in: Capsule()
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("chat-confirm-yes-\(item.code)")

                        Button {
                            Task { await conversation.send("no \(item.code)") }
                        } label: {
                            Text(items.count == 1 ? "Cancel" : "Cancel \(item.code)")
                                .font(items.count == 1 ? .subheadline.weight(.semibold) : .caption.weight(.semibold))
                                .padding(.horizontal, items.count == 1 ? 14 : 10)
                                .padding(.vertical, items.count == 1 ? 8 : 6)
                                .foregroundStyle(Theme.ink)
                                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("chat-confirm-no-\(item.code)")
                    }
                }
            }
            .padding(.top, 2)
        }
    }
}

private struct MessageBubbleRow: View {
    @Environment(\.chatFont) private var chatFont
    @Environment(\.chatFontSize) private var chatFontSize
    @State private var isExpanded = false
    let message: ChatMessage
    var showsActions = false

    private var cleanedText: String {
        let unwrapped = ChatMessageDisplay.unwrapSystemWrappers(message.text)
        return unwrapped.isEmpty ? message.text : unwrapped
    }

    var body: some View {
        if message.role == .user {
            userCard
        } else {
            reply
        }
    }

    private var userCard: some View {
        let fullText = cleanedText
        let isCollapsible = ChatMessageDisplay.shouldCollapseUserMessage(fullText)
        let isCollapsed = isCollapsible && !isExpanded
        let shownText = isCollapsed ? ChatMessageDisplay.collapsedPreview(fullText) : fullText
        let lineSpacing = MarkdownMetrics.lineSpacing(chatFontSize)

        return VStack(alignment: .leading, spacing: Theme.Spacing.x2) {
            Text(shownText)
                .font(chatFont)
                .foregroundStyle(Theme.ink)
                .lineSpacing(lineSpacing)
                .textSelection(.enabled)
                .lineLimit(isCollapsed ? ChatMessageDisplay.collapsedLineLimit + 1 : nil)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            if isCollapsible {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(isExpanded ? "Show less" : "Show more")
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.live)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("chat-user-message-toggle")
            }
        }
        .padding(.horizontal, Theme.Spacing.x4)
        .padding(.vertical, Theme.Spacing.x3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-bubble-user")
        .contextMenu { copyButton }
    }

    private var reply: some View {
        let displayText = cleanedText
        return VStack(alignment: .leading, spacing: Theme.Spacing.x2) {
            if message.isFailed {
                Text(displayText)
                    .font(chatFont)
                    .foregroundStyle(Theme.alert)
                    .accessibilityIdentifier("chat-send-failed")
            } else if message.deliveryUnknown {
                // Not a failure: sent, and being checked against OpenAGI.
                Label(displayText, systemImage: "clock.arrow.circlepath")
                    .font(Theme.Typography.secondary)
                    .foregroundStyle(Theme.muted)
                    .accessibilityIdentifier("chat-delivery-unknown")
            } else {
                // The tools it used, one quiet row above the text. While it
                // streams, the step running now is the working line's, not
                // the row's.
                let finished = ChatToolSummary.finishedSteps(message)
                if !finished.isEmpty { ChatToolsRow(steps: finished) }
                if !displayText.isEmpty {
                    MarkdownContent(blocks: MarkdownParser.parse(displayText))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let mediaItems = message.media, !mediaItems.isEmpty {
                    let inlineURLs = MarkdownParser.extractImageURLs(from: displayText)
                    let extraVisuals = mediaItems.filter { !inlineURLs.contains($0.normalizedURLKey) }
                    if !extraVisuals.isEmpty {
                        InlineVisualGalleryView(items: extraVisuals)
                            .padding(.top, 2)
                    }
                }
            }
            if message.isStreaming {
                ChatWorkingLine(text: message.activity ?? "Thinking")
            }
            if showsActions { actions }
        }
        .lineLimit(nil)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-bubble-assistant")
        .contextMenu { copyButton }
    }

    // Copy and Share under the newest reply.
    private var actions: some View {
        let copyText = cleanedText
        return HStack(spacing: Theme.Spacing.x1) {
            Button {
                UIPasteboard.general.string = copyText
            } label: {
                Image(systemName: "doc.on.doc").frame(width: 36, height: 36)
            }
            .accessibilityLabel("Copy reply")
            .accessibilityIdentifier("chat-reply-copy")
            ShareLink(item: copyText) {
                Image(systemName: "square.and.arrow.up").frame(width: 36, height: 36)
            }
            .accessibilityLabel("Share reply")
            .accessibilityIdentifier("chat-reply-share")
        }
        .font(.subheadline)
        .foregroundStyle(Theme.muted)
        .buttonStyle(.plain)
    }

    private var copyButton: some View {
        let copyText = cleanedText
        return Button {
            UIPasteboard.general.string = copyText
        } label: {
            Label("Copy", systemImage: "doc.on.doc")
        }
    }
}

// Where the current Supervisor turn stands when no reply streams here
// (SupervisorTurnStatus, shared with the Mac).
struct ChatTurnStatusLine: View {
    let status: SupervisorTurnStatus

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Spacing.x2) {
            if status.showsSpinner {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: status.kind == .offline ? "wifi.slash" : "exclamationmark.triangle.fill")
                    .foregroundStyle(Theme.alert)
                    .font(.caption)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(status.headline)
                    .font(Theme.Typography.secondary)
                    .foregroundStyle(status.kind == .stalled || status.kind == .offline ? Theme.alert : Theme.muted)
                if let detail = status.detail {
                    Text(detail)
                        .font(.caption2)
                        .foregroundStyle(Theme.muted)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Supervisor: \(status.headline)\(status.detail.map { ". " + $0 } ?? "")")
        .accessibilityIdentifier("chat-turn-status")
    }
}

// What the agent is doing right now, under a streaming reply: "Thinking",
// "Using fleet status". Replaces the old three-dot indicator, which said
// nothing about progress on a long, tool-heavy turn.
struct ChatWorkingLine: View {
    let text: String

    var body: some View {
        HStack(spacing: Theme.Spacing.x2) {
            ProgressView().controlSize(.small)
            Text(text)
                .font(Theme.Typography.secondary)
                .foregroundStyle(Theme.muted)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("OpenAGI is working: \(text)")
        .accessibilityIdentifier("chat-working")
    }
}

// An approval the agent raised, inline in the conversation: what it wants to
// do and why. Review opens the same detail the Inbox uses, where Approve and
// Deny live with their full result handling.
struct ChatApprovalCard: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let action: PendingAction
    let onReview: () -> Void
    var onHide: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.x2) {
            Text("NEEDS YOUR OK")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.tint)
            Text(action.summary)
                .font(.headline)
                .foregroundStyle(Theme.ink)
            if let reason = action.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
                Text(reason)
                    .font(Theme.Typography.secondary)
                    .foregroundStyle(Theme.muted)
                    // At accessibility sizes five lines cut the context
                    // before Review; there it reads in full.
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 5)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // Two equal pills, the decision on the trailing side. Hide only
            // puts the card away here; the approval waits in the Inbox.
            HStack(spacing: Theme.Spacing.x3) {
                Button(action: onHide) {
                    Text("Hide").font(.body.weight(.semibold)).padding(.vertical, 6).frame(maxWidth: .infinity, minHeight: 48)
                        .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .foregroundStyle(Theme.ink)
                .accessibilityIdentifier("chat-approval-hide-\(action.id)")
                Button(action: onReview) {
                    Text("Review").font(.body.weight(.semibold)).padding(.vertical, 6).frame(maxWidth: .infinity, minHeight: 48)
                        .foregroundStyle(Color(uiColor: .systemBackground))
                        .background(Theme.ink, in: Capsule())
                        .contentShape(Capsule())
                }
                .accessibilityIdentifier("chat-approval-review-\(action.id)")
            }
            .buttonStyle(.plain)
            .padding(.top, Theme.Spacing.x2)
        }
        .padding(Theme.Spacing.x5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: .rect(cornerRadius: 24, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(Theme.edge.opacity(0.6), lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-approval-\(action.id)")
    }
}

// The sidebar width that puts the split view's own divider on a vertical
// fold: the leading page's width, or nil when there is no such fold.
enum ChatBookPages {
    static func sidebarWidth(division: CGRect?, size: CGSize, rightToLeft: Bool) -> CGFloat? {
        guard let fold = division, fold.height > fold.width, fold.minX > 0, fold.maxX < size.width else { return nil }
        return rightToLeft ? size.width - fold.maxX : fold.minX
    }
}

// The empty chat's starting points. Each fills the composer.
struct ChatHomeSuggestion: Identifiable {
    let id: String
    let symbol: String
    let title: String
    let detail: String
    let prompt: String

    static let all = [
        ChatHomeSuggestion(id: "plan", symbol: "sun.max", title: "Plan my day",
                           detail: "What matters today, in order", prompt: "Help me plan my day"),
        ChatHomeSuggestion(id: "tasks", symbol: "checklist", title: "Show my tasks",
                           detail: "Open, overdue and coming up", prompt: "Show my tasks"),
        ChatHomeSuggestion(id: "remember", symbol: "brain", title: "Remember something",
                           detail: "A fact, a preference, a promise", prompt: "Remember something for me")
    ]

    static let supervisorAll = [
        ChatHomeSuggestion(id: "status", symbol: "bolt.horizontal.circle", title: "Catch me up",
                           detail: "What finished, what's green, and what needs me", prompt: "Catch me up on my coding agents"),
        ChatHomeSuggestion(id: "bug", symbol: "ladybug", title: "Route a bug report",
                           detail: "Find the right agent session and hand off a fix", prompt: "A customer hit a bug: "),
        ChatHomeSuggestion(id: "search", symbol: "magnifyingglass", title: "Find a session",
                           detail: "Search across every repo, PR and transcript", prompt: "Find the session working on ")
    ]
}

struct ChatScrollGeometry: Equatable {
    let contentHeight: CGFloat
    let viewportHeight: CGFloat
    let offset: CGFloat
    let bottomInset: CGFloat

    var isAtBottom: Bool {
        let maximumOffset = max(0, contentHeight + bottomInset - viewportHeight)
        // Bottom alignment and rubber-banding can produce negative offsets
        // even when the entire conversation fits in the visible viewport.
        return maximumOffset == 0 || offset >= maximumOffset - 60
    }
}

enum BudgetLimitPrompt {
    static func isBudgetExceeded(_ message: ChatMessage) -> Bool {
        guard message.role == .assistant, !message.isStreaming else { return false }
        if let code = message.errorCode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           code == "budget" {
            return true
        }
        let lower = message.text.lowercased()
        return lower.contains("daily budget exceeded") || lower.contains("daily budget reached")
    }
}

private struct ChatBudgetExceededBar: View {
    @Environment(AppModel.self) private var model
    let message: ChatMessage
    let conversation: ChatConversation
    let onOpenBudgetSettings: () -> Void
    private enum RouteState { case loading, plan, api, unavailable }
    @State private var route: RouteState = .loading
    @State private var lookupAttempt = 0
    @State private var isWorking = false
    @State private var showingCustomPrompt = false
    @State private var customAmountText = "50"
    @State private var note: (text: String, isError: Bool)?

    var body: some View {
        Group {
            switch route {
            case .plan:
                if !ChatRetry.showsGenericRetry(message) {
                    Button("Retry with subscription") {
                        Task {
                            isWorking = true
                            defer { isWorking = false }
                            await retryTurn()
                        }
                    }
                    .disabled(isWorking || conversation.isSending)
                }
                if let note { Text(note.text).font(Theme.Typography.caption) }
            case .api:
                budgetActions
            case .loading:
                ProgressView("Checking model settings…")
            case .unavailable:
                VStack(alignment: .leading) {
                    Text("Couldn’t check which model account this chat uses.")
                    HStack {
                        Button("Check again") { lookupAttempt += 1 }
                        Button("Settings", action: onOpenBudgetSettings)
                    }
                    .buttonStyle(.bordered)
                }
            }
        }
        .task(id: "\(message.id):\(lookupAttempt)") {
            route = .loading
            do {
                let plan = try await model.client.modelSettings().active.usesCodexPlan
                if !Task.isCancelled { route = plan ? .plan : .api }
            } catch {
                if !Task.isCancelled { route = .unavailable }
            }
        }
    }

    private var budgetActions: some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button {
                        Task { await addAndRetry(amount: 10, retryTurn: true) }
                    } label: {
                        Label("+$10 & retry", systemImage: "plus.circle.fill")
                            .font(.footnote.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(isWorking || conversation.isSending)
                    .accessibilityIdentifier("chat-budget-add-10")

                    Button {
                        Task { await addAndRetry(amount: 25, retryTurn: true) }
                    } label: {
                        Text("+$25 & retry")
                            .font(.footnote.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .disabled(isWorking || conversation.isSending)
                    .accessibilityIdentifier("chat-budget-add-25")

                    Button {
                        showingCustomPrompt = true
                    } label: {
                        Text("+$$$…")
                            .font(.footnote.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .disabled(isWorking || conversation.isSending)
                    .accessibilityIdentifier("chat-budget-add-custom")

                    Button("Settings", action: onOpenBudgetSettings)
                        .font(.footnote.weight(.medium))
                        .buttonStyle(.bordered)
                        .disabled(isWorking)
                        .accessibilityIdentifier("chat-budget-open")
                }
            }
            if let note {
                Text(note.text)
                    .font(Theme.Typography.caption)
                    .foregroundStyle(note.isError ? Theme.alert : Theme.live)
            }
        }
        .padding(.top, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-budget-exceeded-bar")
        .alert("Add extra budget for today", isPresented: $showingCustomPrompt) {
            TextField("Amount in USD (e.g. 50)", text: $customAmountText)
                .keyboardType(.decimalPad)
            Button("Add & retry") {
                if let amount = parsedCustomAmount() {
                    Task { await addAndRetry(amount: amount, retryTurn: true) }
                }
            }
            Button("Add only") {
                if let amount = parsedCustomAmount() {
                    Task { await addAndRetry(amount: amount, retryTurn: false) }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Adds immediate headroom for today without permanently changing tomorrow's daily cap.")
        }
    }

    private func parsedCustomAmount() -> Double? {
        let cleaned = customAmountText
            .replacingOccurrences(of: "$", with: "")
            .replacingOccurrences(of: "+", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let amount = Double(cleaned), amount >= 0.5, amount <= 10000 else {
            note = ("Enter an amount between $0.50 and $10,000.", true)
            return nil
        }
        return amount
    }

    private func addAndRetry(amount: Double, retryTurn: Bool) async {
        isWorking = true
        note = nil
        defer { isWorking = false }
        do {
            let updated = try await model.client.updateBudget(BudgetUpdate(addUsdToday: amount))
            note = (String(format: "Added +$%.2f today ($%.2f remaining).", amount, max(0, updated.remainingUsd)), false)
            if retryTurn { await self.retryTurn() }
        } catch {
            note = (BudgetSettingsErrorCopy.saveMessage(for: error), true)
        }
    }

    private func retryTurn() async {
        if message.isFailed && message.retrySafe {
            await conversation.retry(message)
            return
        }
        switch ChatRetry.budgetResend(failedID: message.id, in: conversation.messages) {
        case .send(let text, let attachments):
            await conversation.send(text, attachments: attachments)
        case .attachmentsUnavailable:
            note = ("Attach the images again before sending this message.", true)
        case .nothingToResend:
            note = ("There’s no message to resend.", true)
        }
    }
}
