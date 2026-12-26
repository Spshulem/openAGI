import SwiftUI
import SupervisorChannelsKit

/// Presentation identity for opening a focused Slack-style Supervisor/Agent thread sheet.
struct ActiveThreadPresentation: Identifiable, Equatable, Sendable {
    let id: String
    var title: String?
    var request: FleetOwnerRequest?

    init(id: String, title: String? = nil, request: FleetOwnerRequest? = nil) {
        self.id = id
        self.title = title
        self.request = request
    }
}

/// Full persistent Slack-style thread sheet on iOS:
/// - Loads full thread history (including archived turns) from `GET /conversations/:thread/messages?threadRootId=<id>`
/// - Streams live replies right inside the thread without bouncing back to main chat
/// - Renders Markdown, attachments, inline decision cards, and dispatched coding-agent cards
/// - Defaults replies to `inThreadOnly: true` with a compact "Also send to main" toggle
struct ChatThreadSheet: View {
    let presentation: ActiveThreadPresentation
    let conversation: ChatConversation
    let liveFleetThreads: [FleetThread]
    var onOpenAgentThread: ((FleetThread) -> Void)? = nil
    var onReplyToAgent: ((DispatchedAgentRef) -> Void)? = nil
    var onSendSecret: ((String?, String?) -> Void)? = nil
    var onDismiss: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.appCanvas) private var canvas
    @Environment(\.chatFont) private var chatFont
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var draft = ""
    @State private var alsoSendToMain = false
    @State private var replyTargetMessage: ChatMessage?
    @State private var dictation = ChatDictation()
    @State private var selectedAttachment: ChatAttachment?
    @FocusState private var composerFocused: Bool

    private var rootId: String { presentation.id }

    private var threadIndex: ChatThreadIndex {
        ChatThreadIndex(messages: conversation.messages)
    }

    private var threadMessages: [ChatMessage] {
        let remote = conversation.remoteThreadMessages[rootId] ?? []
        return threadIndex.threadMessages(for: rootId, remote: remote)
    }

    private var rootMessage: ChatMessage? {
        threadMessages.first { $0.serverID == rootId } ?? threadMessages.first
    }

    private var replyCount: Int {
        threadMessages.filter { $0.serverID != rootId }.count
    }

    private var isLoading: Bool {
        conversation.loadingThreadRoots.contains(rootId)
    }

    private var isDetailOnly: Bool {
        replyCount == 1 && threadMessages.contains { $0.serverID != rootId && $0.threadDetail == true }
    }

    private var headerTitle: String {
        if let title = presentation.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        if let reqSummary = presentation.request?.summary.trimmingCharacters(in: .whitespacesAndNewlines), !reqSummary.isEmpty {
            return reqSummary
        }
        if let msgTitle = rootMessage?.threadTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !msgTitle.isEmpty {
            return msgTitle
        }
        return "Thread"
    }

    private var linkedAgentThread: FleetThread? {
        if let tk = presentation.request?.threadKey, !tk.isEmpty,
           let match = liveFleetThreads.first(where: { $0.key == tk }) {
            return match
        }
        for msg in threadMessages.reversed() {
            if let ref = msg.dispatchedAgents?.first,
               let match = liveFleetThreads.first(where: { $0.key == ref.threadKey }) {
                return match
            }
        }
        return nil
    }

    private var lastServerMessageId: String {
        threadMessages.last(where: { $0.serverID != nil })?.serverID ?? rootId
    }

    private var canSend: Bool {
        !conversation.isReadOnly
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !dictation.isFinishing
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                contextStrip
                Divider()
                threadScrollView
                if !conversation.isReadOnly {
                    Divider()
                    composerBar
                }
            }
            .background(canvas)
            .navigationTitle(headerTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { onDismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    if isLoading {
                        ProgressView().controlSize(.small)
                    } else {
                        Button {
                            Task { await conversation.loadThread(rootId: rootId) }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .accessibilityLabel("Refresh thread")
                    }
                }
            }
            .task(id: rootId) {
                await conversation.loadThread(rootId: rootId)
            }
            .onDisappear {
                dictation.stop()
            }
            .sheet(item: $selectedAttachment) { attachment in
                NavigationStack {
                    ChatAttachmentImage(attachment: attachment, fullSize: true).padding()
                        .navigationTitle(attachment.name).navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { selectedAttachment = nil }
                            }
                        }
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-thread-sheet")
    }

    @ViewBuilder
    private var contextStrip: some View {
        let projectLabel = presentation.request?.project?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasProject = (projectLabel?.isEmpty == false) && projectLabel?.caseInsensitiveCompare("General") != .orderedSame
        let prRef = presentation.request?.shortPrRef
        let hasAgent = linkedAgentThread != nil
        if hasProject || prRef != nil || hasAgent || replyCount > 0 {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if hasProject, let projectLabel {
                        Label(projectLabel, systemImage: "folder")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Theme.surface, in: Capsule())
                    }
                    if let prURL = presentation.request?.githubURL, let prRef {
                        Link(destination: prURL) {
                            Label(prRef, systemImage: "arrow.triangle.pull")
                                .font(.caption.weight(.medium).monospacedDigit())
                                .foregroundStyle(Color(red: 0.34, green: 0.65, blue: 1.0))
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(Color(red: 0.34, green: 0.65, blue: 1.0).opacity(0.12), in: Capsule())
                        }
                    }
                    if let agent = linkedAgentThread, let onOpenAgentThread {
                        Button {
                            onDismiss()
                            onOpenAgentThread(agent)
                        } label: {
                            Label(agent.title ?? "Agent chat", systemImage: "terminal")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(accentPalette.color)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(accentPalette.color.opacity(0.13), in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    if replyCount > 0 {
                        Text(isDetailOnly ? "More context" : "\(replyCount) \(replyCount == 1 ? "reply" : "replies")")
                            .font(.caption.weight(.medium).monospacedDigit())
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(Theme.surface, in: Capsule())
                    }
                }
                .padding(.horizontal, Theme.gutter)
                .padding(.vertical, 8)
            }
            .background(canvas)
        }
    }

    private var threadScrollView: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Theme.Spacing.x3) {
                    if threadMessages.isEmpty && isLoading {
                        VStack(spacing: 10) {
                            ProgressView()
                            Text("Loading thread…")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if threadMessages.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "bubble.left.and.bubble.right")
                                .font(.title2)
                                .foregroundStyle(Theme.muted)
                            Text("Start a focused reply below.")
                                .font(Theme.Typography.secondary)
                                .foregroundStyle(Theme.muted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else {
                        ForEach(Array(threadMessages.enumerated()), id: \.element.id) { idx, msg in
                            threadRow(msg, isRoot: idx == 0 && (msg.serverID == rootId || threadMessages.count > 1))
                                .id(msg.id)
                            if idx == 0 && threadMessages.count > 1 {
                                HStack(spacing: 8) {
                                    Text(isDetailOnly ? "More context" : "\(replyCount) \(replyCount == 1 ? "reply" : "replies")")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(Theme.muted)
                                    Rectangle()
                                        .fill(Theme.edge)
                                        .frame(height: Theme.hairlineWidth)
                                }
                                .padding(.vertical, 4)
                            }
                        }
                    }

                    Color.clear
                        .frame(height: 1)
                        .id("thread-bottom")
                }
                .padding(Theme.gutter)
            }
            .scrollDismissesKeyboard(.interactively)
            .onAppear {
                proxy.scrollTo("thread-bottom", anchor: .bottom)
            }
            .onChange(of: threadMessages.count) { _, _ in
                withAnimation(.easeOut(duration: 0.16)) {
                    proxy.scrollTo("thread-bottom", anchor: .bottom)
                }
            }
        }
    }

    @ViewBuilder
    private func threadRow(_ msg: ChatMessage, isRoot: Bool) -> some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.x1) {
            HStack(spacing: 6) {
                Text(msg.role == .user ? "You" : "Supervisor")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(msg.role == .user ? Theme.ink : accentPalette.color)
                if msg.threadDetail == true {
                    Text("Context")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Theme.surface, in: Capsule())
                } else if msg.inThreadOnly == true {
                    Text("In thread")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Theme.muted)
                } else if isRoot {
                    Text("Original")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Theme.muted)
                }
                Spacer(minLength: 4)
                Text(msg.timestamp, style: .time)
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(Theme.muted)
            }

            if !msg.attachments.isEmpty {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 100))], spacing: 8) {
                    ForEach(msg.attachments) { attachment in
                        Button { selectedAttachment = attachment } label: {
                            ChatAttachmentImage(attachment: attachment)
                                .frame(height: 120).frame(maxWidth: .infinity)
                                .clipShape(.rect(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            MessageBubbleRow(message: msg, showsActions: !msg.isStreaming && msg.role == .assistant)
                .swipeLeftToRightToReply(isEnabled: !conversation.isReadOnly) {
                    replyTargetMessage = msg
                    composerFocused = true
                }

            if conversation.thread == .supervisor,
               msg.role == .assistant,
               let agents = msg.dispatchedAgents,
               !agents.isEmpty {
                DispatchedAgentCardsList(
                    agents: agents,
                    liveThreads: liveFleetThreads,
                    hierarchy: model.latestFleetHierarchy,
                    onOpen: { thread in
                        onDismiss()
                        onOpenAgentThread?(thread)
                    },
                    onReply: { ref in
                        onDismiss()
                        onReplyToAgent?(ref)
                    }
                )
            }

            if msg.role == .assistant,
               let cards = msg.decisionCards,
               !cards.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(cards) { card in
                        InlineDecisionCardView(
                            card: card,
                            isDisabled: conversation.isReadOnly,
                            onSelectOption: { reply in
                                let targetID = msg.serverID ?? lastServerMessageId
                                Task {
                                    await conversation.send(
                                        reply,
                                        replyToMessageId: targetID,
                                        threadRootId: rootId,
                                        inThreadOnly: !alsoSendToMain
                                    )
                                }
                            },
                            onSendSecret: conversation.isReadOnly ? nil : { threadKey, envName in
                                onDismiss()
                                onSendSecret?(threadKey, envName)
                            },
                            onInspectThread: { threadKey in
                                if let match = liveFleetThreads.first(where: { $0.key == threadKey }) {
                                    onDismiss()
                                    onOpenAgentThread?(match)
                                }
                            },
                            onOpenInInbox: { qid in
                                onDismiss()
                                model.requestedInboxCardID = qid
                                model.selectedTab = .inbox
                            }
                        )
                    }
                }
                .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var composerBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error = dictation.error {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            if let target = replyTargetMessage {
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(accentPalette.color)
                        .frame(width: 3, height: 24)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(target.role == .user ? "Replying to your message" : "Replying to Supervisor")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(accentPalette.color)
                        Text(ChatThreadIndex.compactSnippet(target.text, maxLength: 68))
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    Button {
                        replyTargetMessage = nil
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear reply target")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            HStack(spacing: 8) {
                Button {
                    alsoSendToMain.toggle()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: alsoSendToMain ? "checkmark.square.fill" : "square")
                            .font(.caption.weight(.semibold))
                        Text("Also send to main")
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(alsoSendToMain ? accentPalette.color : Theme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("thread-also-send-main")

                Spacer(minLength: 4)

                Text(alsoSendToMain ? "Visible in main + thread" : "Stays in this thread")
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
            }
            .padding(.horizontal, 4)

            HStack(alignment: .bottom, spacing: 8) {
                TextField("Reply in thread…", text: $draft, axis: .vertical)
                    .font(chatFont)
                    .lineLimit(1...5)
                    .focused($composerFocused)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .strokeBorder(composerFocused ? accentPalette.color.opacity(0.6) : Theme.edge, lineWidth: Theme.hairlineWidth)
                    )
                    .accessibilityIdentifier("thread-composer-field")

                Button {
                    if dictation.isListening {
                        dictation.stop()
                    } else {
                        Task { await dictation.start(draft: draft, currentDraft: { draft }) { text in draft = text } }
                    }
                } label: {
                    Image(systemName: dictation.isListening ? "stop.fill" : "mic")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(dictation.isListening ? Theme.alert : Theme.ink)
                        .frame(width: 36, height: 36)
                        .background(Theme.surface, in: .circle)
                }
                .buttonStyle(.plain)
                .disabled(dictation.isFinishing)
                .accessibilityLabel(dictation.isListening ? "Stop dictation" : "Dictate reply")

                Button {
                    sendReply()
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(canSend ? Color(uiColor: .systemBackground) : Theme.muted)
                        .frame(width: 36, height: 36)
                        .background(canSend ? Theme.ink : Theme.muted.opacity(0.2), in: .circle)
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel("Send reply in thread")
                .accessibilityIdentifier("thread-composer-send")
            }
        }
        .padding(.horizontal, Theme.gutter)
        .padding(.top, 8)
        .padding(.bottom, 10)
        .background(canvas)
    }

    private func sendReply() {
        guard canSend else { return }
        dictation.stop()
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        let targetID = replyTargetMessage?.serverID ?? lastServerMessageId
        replyTargetMessage = nil
        let sendInThreadOnly = !alsoSendToMain
        Task {
            await conversation.send(
                text,
                replyToMessageId: targetID,
                threadRootId: rootId,
                inThreadOnly: sendInThreadOnly
            )
            await conversation.loadThread(rootId: rootId)
        }
    }
}
