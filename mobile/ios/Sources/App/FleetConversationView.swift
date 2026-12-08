import PhotosUI
import SupervisorChannelsKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

enum FleetConversationMerge {
    static func prependOlder(
        existing: FleetConversation,
        olderPage: FleetConversation
    ) -> (conversation: FleetConversation, addedCount: Int) {
        var seenIDs = Set<String>()
        var combined: [FleetConversationMessage] = []
        combined.reserveCapacity(olderPage.messages.count + existing.messages.count)

        var addedCount = 0
        let existingIDs = Set(existing.messages.compactMap { $0.id.isEmpty ? nil : $0.id })

        for message in olderPage.messages {
            let key = message.id.isEmpty ? "\(message.role):\(message.text)" : message.id
            guard seenIDs.insert(key).inserted else { continue }
            if message.id.isEmpty || !existingIDs.contains(message.id) {
                addedCount += 1
            }
            combined.append(message)
        }
        for message in existing.messages {
            let key = message.id.isEmpty ? "\(message.role):\(message.text)" : message.id
            guard seenIDs.insert(key).inserted else { continue }
            combined.append(message)
        }

        let resolvedHasOlder: Bool
        if addedCount == 0 {
            resolvedHasOlder = false
        } else if let explicit = olderPage.hasOlder {
            resolvedHasOlder = explicit
        } else {
            resolvedHasOlder = olderPage.truncated
        }

        let nextOldestID = olderPage.oldestMessageId
            ?? combined.first(where: { !$0.id.isEmpty })?.id
            ?? existing.oldestMessageId

        let merged = FleetConversation(
            messages: combined,
            truncated: resolvedHasOlder,
            unavailableReason: existing.unavailableReason ?? olderPage.unavailableReason,
            hasOlder: resolvedHasOlder,
            oldestMessageId: nextOldestID,
            totalCount: olderPage.totalCount ?? existing.totalCount
        )
        return (merged, addedCount)
    }
}

struct FleetConversationView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    let thread: FleetThread
    var fallbackMessages: [SupervisorRecentMessage] = []
    var fallbackSummary: String? = nil
    var showsReplyBar: Bool = true
    var siblingThreads: [FleetThread] = []
    var onSelectSibling: ((FleetThread) -> Void)? = nil
    var isSidebarCollapsed: Bool? = nil
    var onToggleSidebar: (() -> Void)? = nil
    var onShowDetails: (() -> Void)? = nil

    @State private var activeThread: FleetThread
    @State private var detail: FleetThreadDetail?
    @State private var loading = false
    @State private var loadingOlder = false
    @State private var olderLoadError: String?
    @State private var suppressBottomScroll = false
    @State private var error: String?
    @State private var requestID = UUID()

    @State private var sessionSettings: FleetSessionSettings?
    @State private var loadingSettings = false
    @State private var updatingSetting = false
    @State private var settingsNote: SupervisorFormat.Note?
    @State private var settingsRequestID = UUID()

    @State private var replyText = ""
    @State private var sendingReply = false
    @State private var sendNote: SupervisorFormat.Note?

    @State private var draftAttachments: [ChatAttachment] = []
    @State private var showingPhotos = false
    @State private var showingFiles = false
    @State private var selectedPhotos: [PhotosPickerItem] = []
    @State private var isPreparingImages = false
    @State private var attachmentError: String?

    @State private var dictation = ChatDictation()
    @FocusState private var composerFocused: Bool

    @State private var showingNewAgentPrompt = false
    @State private var newAgentGoal = ""
    @State private var startingNewAgent = false

    init(
        thread: FleetThread,
        fallbackMessages: [SupervisorRecentMessage] = [],
        fallbackSummary: String? = nil,
        showsReplyBar: Bool = true,
        siblingThreads: [FleetThread] = [],
        onSelectSibling: ((FleetThread) -> Void)? = nil,
        isSidebarCollapsed: Bool? = nil,
        onToggleSidebar: (() -> Void)? = nil,
        onShowDetails: (() -> Void)? = nil
    ) {
        self.thread = thread
        self.fallbackMessages = fallbackMessages
        self.fallbackSummary = fallbackSummary
        self.showsReplyBar = showsReplyBar
        self.siblingThreads = siblingThreads
        self.onSelectSibling = onSelectSibling
        self.isSidebarCollapsed = isSidebarCollapsed
        self.onToggleSidebar = onToggleSidebar
        self.onShowDetails = onShowDetails
        _activeThread = State(initialValue: thread)
    }

    private static func cleanText(_ raw: String) -> String {
        raw
            .replacingOccurrences(
                of: #"<oai-mem-citation\b[\s\S]*?(?:</oai-mem-citation>|$)"#,
                with: "",
                options: [.regularExpression, .caseInsensitive]
            )
            .replacingOccurrences(
                of: #"<(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)\b[\s\S]*?(?:</(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)>|$)"#,
                with: "",
                options: [.regularExpression, .caseInsensitive]
            )
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func dedupe(_ messages: [FleetConversationMessage]) -> [FleetConversationMessage] {
        var out: [FleetConversationMessage] = []
        var prevRole: String?
        var prevNorm: String?
        for m in messages {
            let cleaned = cleanText(m.text)
            guard !cleaned.isEmpty else { continue }
            let norm = cleaned.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            if prevRole == m.role, prevNorm == norm { continue }
            prevRole = m.role
            prevNorm = norm
            var copy = m
            copy.text = cleaned
            out.append(copy)
        }
        return out
    }

    private var workspaceResolution: (workspaceLabel: String, siblings: [FleetThread]) {
        let pool = siblingThreads.isEmpty ? (model.latestFleetState?.snapshot?.threads ?? []) : siblingThreads
        return WorkspaceSiblingThreads.resolve(
            for: activeThread,
            allThreads: pool,
            hierarchy: model.latestFleetHierarchy
        )
    }

    private var effectiveFallbackMessages: [SupervisorRecentMessage] {
        activeThread.key == thread.key ? fallbackMessages : []
    }

    private var effectiveFallbackSummary: String? {
        let candidate = activeThread.key == thread.key
            ? (fallbackSummary ?? activeThread.lastAgentText)
            : activeThread.lastAgentText
        guard let candidate else { return nil }
        let cleaned = Self.cleanText(candidate)
        return cleaned.isEmpty ? nil : cleaned
    }

    private var cleanedDetailMessages: [FleetConversationMessage] {
        guard let conversation = detail?.conversation else { return [] }
        return Self.dedupe(conversation.messages)
    }

    private var hasFullTranscript: Bool {
        !cleanedDetailMessages.isEmpty
    }

    private var hasRenderableContent: Bool {
        if hasFullTranscript { return true }
        if let last = detail?.lastAgentMessage?.text, !Self.cleanText(last).isEmpty { return true }
        if effectiveFallbackMessages.contains(where: { !Self.cleanText($0.text).isEmpty }) { return true }
        if effectiveFallbackSummary != nil { return true }
        return false
    }

    static func shouldShowInlineTranscriptRetry(
        loadError: String?,
        isLoading: Bool,
        hasFullTranscript: Bool,
        hasRenderableContent: Bool
    ) -> Bool {
        guard loadError != nil, !isLoading else { return false }
        return hasRenderableContent && !hasFullTranscript
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        VStack(spacing: 0) {
            workspaceAgentTabStrip
            ScrollViewReader { proxy in
                ZStack(alignment: .top) {
                    ScrollView {
                        messageListContent
                    }
                    .onAppear {
                        proxy.scrollTo("conversation-bottom", anchor: .bottom)
                    }
                    .onChange(of: detail?.conversation?.messages.count) { _, _ in
                        if suppressBottomScroll {
                            suppressBottomScroll = false
                        } else {
                            proxy.scrollTo("conversation-bottom", anchor: .bottom)
                        }
                    }
                    .safeAreaInset(edge: .bottom) {
                        bottomReplyBar(proxy: proxy)
                    }

                    if loading && hasRenderableContent {
                        updatingMessagesPill
                            .padding(.top, 8)
                            .transition(.move(edge: .top).combined(with: .opacity))
                    }
                }
                .animation(.easeInOut(duration: 0.2), value: loading && hasRenderableContent)
            }
        }
        .background(Theme.canvas)
        .navigationTitle(SupervisorFormat.name(activeThread))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let onShowDetails {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        onShowDetails()
                    } label: {
                        Label("Details", systemImage: "info.circle")
                    }
                    .accessibilityLabel("Session details")
                    .accessibilityIdentifier("conversation-show-details")
                }
            }
        }
        .accessibilityIdentifier("supervisor-thread-conversation")
        .photosPicker(
            isPresented: $showingPhotos,
            selection: $selectedPhotos,
            maxSelectionCount: max(1, ChatAttachment.maximumCount - draftAttachments.count),
            matching: .images
        )
        .onChange(of: selectedPhotos) { _, photos in
            guard !photos.isEmpty else { return }
            Task { await importPhotos(photos) }
        }
        .fileImporter(isPresented: $showingFiles, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
            Task { await importFiles(result) }
        }
        .alert("Start New Agent", isPresented: $showingNewAgentPrompt) {
            TextField("Task or prompt for \(workspaceResolution.workspaceLabel)…", text: $newAgentGoal)
            Button(startingNewAgent ? "Starting…" : "Start") {
                Task { await startNewWorkspaceAgent() }
            }
            .disabled(startingNewAgent || newAgentGoal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("Cancel", role: .cancel) {
                newAgentGoal = ""
            }
        } message: {
            Text("Starts a new coding agent session in \(workspaceResolution.workspaceLabel).")
        }
        .refreshable {
            await load()
            await loadSettings()
        }
        .onChange(of: thread.key) { _, _ in
            if activeThread.key != thread.key {
                activeThread = thread
            }
        }
        .onChange(of: composerFocused) { _, focused in
            if focused { dictation.stop() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { dictation.stop() }
        }
        .onDisappear {
            dictation.stop()
        }
        .task(id: activeThread.key + "|" + model.credentials.server.absoluteString) {
            dictation.stop()
            error = nil
            olderLoadError = nil
            loadingOlder = false
            settingsNote = nil
            // Hydrate immediately from cache so reopening or switching tabs never blanks.
            detail = model.cachedThreadDetails[activeThread.key]
            sessionSettings = model.cachedThreadSettings[activeThread.key]
            async let transcriptLoad: Void = load()
            async let settingsLoad: Void = loadSettings()
            _ = await (transcriptLoad, settingsLoad)
        }
    }

    // MARK: - Workspace Agent Tab Strip

    private var workspaceAgentTabStrip: some View {
        let resolved = workspaceResolution
        return VStack(spacing: 0) {
            HStack(spacing: 6) {
                if let onToggleSidebar {
                    Button {
                        onToggleSidebar()
                    } label: {
                        Image(systemName: (isSidebarCollapsed == true) ? "sidebar.left" : "sidebar.leading")
                            .font(.system(size: Theme.iconSize, weight: .medium))
                            .foregroundStyle(Theme.ink)
                            .frame(width: 30, height: 28)
                            .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel((isSidebarCollapsed == true) ? "Show sidebar" : "Hide sidebar")
                    .accessibilityIdentifier("conversation-toggle-sidebar")
                }

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(resolved.siblings) { sibling in
                            let selected = sibling.key == activeThread.key
                            Button {
                                guard sibling.key != activeThread.key else { return }
                                activeThread = sibling
                                onSelectSibling?(sibling)
                            } label: {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(FleetHealth.of(sibling).color)
                                        .frame(width: 6, height: 6)
                                    Text(SupervisorFormat.name(sibling))
                                        .font(.caption.weight(selected ? .semibold : .regular))
                                        .foregroundStyle(selected ? Theme.ink : Theme.muted)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(
                                    selected ? Theme.surfaceActive : Color.clear,
                                    in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                        .strokeBorder(selected ? Theme.edge : Theme.edge.opacity(0.4), lineWidth: Theme.hairlineWidth)
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("workspace-tab-\(sibling.key)")
                        }
                    }
                }

                Button {
                    showingNewAgentPrompt = true
                } label: {
                    Image(systemName: startingNewAgent ? "hourglass" : "plus")
                        .font(.system(size: Theme.compactIconSize, weight: .semibold))
                        .foregroundStyle(Theme.ink)
                        .frame(width: 28, height: 28)
                        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                }
                .buttonStyle(.plain)
                .disabled(startingNewAgent)
                .accessibilityLabel("Start new agent in \(resolved.workspaceLabel)")
                .accessibilityIdentifier("conversation-new-agent-tab")

                if onToggleSidebar != nil, let onShowDetails {
                    Button {
                        onShowDetails()
                    } label: {
                        Image(systemName: "info.circle")
                            .font(.system(size: Theme.iconSize, weight: .medium))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Session details")
                    .accessibilityIdentifier("conversation-show-details")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Theme.surface)

            Rectangle()
                .fill(Theme.edge)
                .frame(height: Theme.hairlineWidth)
        }
    }

    private var updatingMessagesPill: some View {
        HStack(spacing: 6) {
            ProgressView()
                .controlSize(.mini)
            Text("Updating messages")
                .font(.caption2.weight(.medium))
                .foregroundStyle(Theme.muted)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(Theme.surfaceFill, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
        .accessibilityIdentifier("conversation-updating-pill")
    }

    // MARK: - Message Stream

    private var messageListContent: some View {
        LazyVStack(alignment: .leading, spacing: Theme.Spacing.x4) {
            if Self.shouldShowInlineTranscriptRetry(
                loadError: error,
                isLoading: loading,
                hasFullTranscript: hasFullTranscript,
                hasRenderableContent: hasRenderableContent
            ) {
                inlineTranscriptRetryStrip
            }
            transcriptSection
            if loading && !hasRenderableContent {
                ProgressView("Loading conversation…")
                    .font(Theme.Typography.secondary)
                    .foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
            }
            if let error, !hasRenderableContent {
                VStack(alignment: .leading, spacing: 8) {
                    Text(error).font(Theme.Typography.body).foregroundStyle(Theme.alert)
                    Button("Try again") { Task { await load() } }
                        .font(Theme.Typography.secondary.weight(.semibold))
                        .foregroundStyle(Theme.live)
                }
            }
            Color.clear.frame(height: 1).id("conversation-bottom")
        }
        .padding(.horizontal, Theme.gutter)
        .padding(.top, loading && hasRenderableContent ? 36 : Theme.Spacing.x3)
        .padding(.bottom, Theme.Spacing.x4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var inlineTranscriptRetryStrip: some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle")
                .font(.system(size: Theme.iconSize, weight: .regular))
                .foregroundStyle(Theme.muted)
            Text("Couldn't load full conversation")
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.muted)
                .lineLimit(2)
            Text("·")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.muted.opacity(0.6))
            Button("Retry") {
                Task { await load() }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(accentPalette.color)
            .buttonStyle(.plain)
            .accessibilityIdentifier("conversation-retry-full-transcript-button")
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-retry-full-transcript")
    }

    @ViewBuilder
    private var transcriptSection: some View {
        if let conversation = detail?.conversation {
            if let reason = conversation.unavailableReason {
                Text(reason).font(Theme.Typography.secondary).foregroundStyle(Theme.muted)
            } else if conversation.hasOlder == true || conversation.truncated {
                loadEarlierMessagesControl(conversation: conversation)
            }
            if let olderLoadError {
                HStack(spacing: 8) {
                    Text(olderLoadError)
                        .font(.caption)
                        .foregroundStyle(Theme.alert)
                    Button("Retry") {
                        Task { await loadEarlierMessages() }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(accentPalette.color)
                    .buttonStyle(.plain)
                }
            }
            let cleanedMessages = cleanedDetailMessages
            ForEach(cleanedMessages) { message in
                let actorText = message.actor ?? (message.role == "user" ? "You" : (activeThread.actorLabel ?? "Agent"))
                turnRow(
                    actor: actorText,
                    isOwner: message.role == "user",
                    text: message.text,
                    at: message.at
                )
            }
            if cleanedMessages.isEmpty {
                if !effectiveFallbackMessages.isEmpty {
                    fallbackMessagesSection
                } else if let summary = effectiveFallbackSummary {
                    fallbackSummarySection(summary)
                } else {
                    Text("No conversation messages were available in the latest read.")
                        .font(Theme.Typography.body).foregroundStyle(Theme.muted)
                }
            }
        } else if !effectiveFallbackMessages.isEmpty {
            fallbackMessagesSection
        } else if let detail {
            if let message = detail.lastAgentMessage?.text {
                let cleaned = Self.cleanText(message)
                if !cleaned.isEmpty {
                    turnRow(
                        actor: activeThread.actorLabel ?? "Agent",
                        isOwner: false,
                        text: cleaned,
                        at: detail.lastAgentMessage?.at
                    )
                }
            } else if let summary = effectiveFallbackSummary {
                fallbackSummarySection(summary)
            } else {
                Text("This host didn’t return conversation history. Run a scan and try again; older servers need an update.")
                    .font(Theme.Typography.secondary).foregroundStyle(Theme.muted)
            }
        } else if let summary = effectiveFallbackSummary {
            fallbackSummarySection(summary)
        }
    }

    @ViewBuilder
    private var fallbackMessagesSection: some View {
        ForEach(effectiveFallbackMessages) { message in
            let cleaned = Self.cleanText(message.text)
            if !cleaned.isEmpty {
                let actorText = message.role == "user" ? "You" : (activeThread.actorLabel ?? "Agent")
                turnRow(
                    actor: actorText,
                    isOwner: message.role == "user",
                    text: cleaned,
                    at: message.at
                )
            }
        }
    }

    @ViewBuilder
    private func fallbackSummarySection(_ summary: String) -> some View {
        turnRow(
            actor: activeThread.actorLabel ?? "Agent",
            isOwner: false,
            text: summary,
            at: activeThread.lastActivityAt
        )
    }

    private func turnRow(actor: String, isOwner: Bool, text: String, at: Date?) -> some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.x2) {
            HStack(spacing: 6) {
                Circle()
                    .fill(isOwner ? Theme.live : Theme.muted.opacity(0.6))
                    .frame(width: 6, height: 6)
                Text(actor)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isOwner ? Theme.live : Theme.muted)
                    .lineLimit(1)
                Spacer()
                if let at {
                    Text(at, format: .dateTime.month(.abbreviated).day().hour().minute())
                        .font(.caption2)
                        .foregroundStyle(Theme.muted)
                }
            }
            BoardMilestoneStrip(milestones: SupervisorMilestoneParser.parse(from: text))
            MarkdownContent(blocks: MarkdownParser.parse(text))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            RowHairline(leadingInset: 0)
        }
    }

    // MARK: - Paseo-Grade Composer + Settings Controls

    @ViewBuilder
    private func bottomReplyBar(proxy: ScrollViewProxy) -> some View {
        if showsReplyBar && !activeThread.key.hasPrefix("fleet:") {
            let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
            let canSend = (!trimmed.isEmpty || !draftAttachments.isEmpty) && !sendingReply && !isPreparingImages
            VStack(alignment: .leading, spacing: 6) {
                Rectangle()
                    .fill(Theme.edge)
                    .frame(height: Theme.hairlineWidth)
                    .padding(.horizontal, -Theme.gutter)

                if let sendNote {
                    Text(sendNote.text)
                        .font(Theme.Typography.caption)
                        .foregroundStyle(sendNote.isAlert ? Theme.alert : Theme.muted)
                }
                if let settingsNote {
                    Text(settingsNote.text)
                        .font(Theme.Typography.caption)
                        .foregroundStyle(settingsNote.isAlert ? Theme.alert : Theme.muted)
                        .lineLimit(2)
                }
                if let attachmentError {
                    Text(attachmentError)
                        .font(Theme.Typography.caption)
                        .foregroundStyle(Theme.alert)
                }
                if let dictErr = dictation.error {
                    Text(dictErr)
                        .font(Theme.Typography.caption)
                        .foregroundStyle(Theme.alert)
                }

                if !draftAttachments.isEmpty {
                    attachmentStrip
                }

                // Compact Paseo-style composer controls row: Model, Effort, Access/Permission
                HStack(spacing: 6) {
                    Label("To agent", systemImage: "arrow.turn.down.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .accessibilityIdentifier("conversation-reply-recipient")

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            modelPickerControl
                            effortPickerControl
                            permissionPickerControl
                            if updatingSetting || loadingSettings {
                                ProgressView()
                                    .controlSize(.mini)
                            }
                        }
                    }
                }

                HStack(alignment: .bottom, spacing: 4) {
                    Menu {
                        Button("Photo Library", systemImage: "photo.on.rectangle") { showingPhotos = true }
                        Button("Paste Image", systemImage: "doc.on.clipboard") {
                            Task { await pasteImagesFromClipboard() }
                        }
                        Button("Choose Image File", systemImage: "folder") { showingFiles = true }
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: Theme.iconSize, weight: .semibold))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 34, height: 38)
                            .contentShape(.rect)
                    }
                    .menuIndicator(.hidden)
                    .disabled(isPreparingImages || draftAttachments.count >= ChatAttachment.maximumCount)
                    .accessibilityLabel("Attach image")
                    .accessibilityIdentifier("conversation-attach-button")

                    TextField("Reply to \(SupervisorFormat.name(activeThread))…", text: $replyText, axis: .vertical)
                        .focused($composerFocused)
                        .lineLimit(1...4)
                        .disabled(sendingReply)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(minHeight: 38)
                        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.composerRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.composerRadius, style: .continuous)
                                .strokeBorder(composerFocused ? Theme.live.opacity(0.65) : Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                        .accessibilityLabel("Reply to agent")

                    Button {
                        if dictation.isListening || dictation.isStarting {
                            dictation.stop()
                        } else {
                            composerFocused = false
                            Task {
                                await dictation.start(draft: replyText) { updated in
                                    replyText = updated
                                }
                            }
                        }
                    } label: {
                        Image(systemName: dictation.isListening ? "stop.fill" : "mic")
                            .font(.system(size: Theme.iconSize, weight: .semibold))
                            .foregroundStyle(dictation.isListening ? Theme.alert : Theme.muted)
                            .frame(width: 34, height: 38)
                            .background {
                                if dictation.isListening {
                                    Circle().fill(Theme.alert.opacity(0.16)).frame(width: 30, height: 30)
                                }
                            }
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(sendingReply)
                    .accessibilityLabel(dictation.isListening || dictation.isStarting ? "Stop dictation" : "Dictate message")
                    .accessibilityIdentifier("conversation-dictation-button")

                    Button {
                        Task {
                            await sendReply(trimmed, proxy: proxy)
                        }
                    } label: {
                        Image(systemName: sendingReply ? "hourglass" : "arrow.up.circle.fill")
                            .font(.system(size: 24, weight: .semibold))
                            .foregroundStyle(canSend ? Theme.live : Theme.muted)
                            .frame(width: 36, height: 38)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .accessibilityLabel("Send to agent")
                    .accessibilityIdentifier("conversation-send-reply")
                }
            }
            .padding(.horizontal, Theme.gutter)
            .padding(.bottom, 10)
            .padding(.top, 2)
            .background(Theme.surface)
        }
    }

    @ViewBuilder
    private var modelPickerControl: some View {
        let choices = sessionSettings?.supported.model.filter(\.selectable) ?? []
        let currentID = sessionSettings?.current.model
        let label = FleetSessionSettingsFormat.shortModelLabel(currentID, choices: sessionSettings?.supported.model ?? [])
        let canEdit = !choices.isEmpty && (sessionSettings?.canMutate ?? false) && !updatingSetting

        Menu {
            if choices.isEmpty {
                Text(sessionSettings?.unavailable["model"] ?? "Model choices unavailable for this session.")
            } else {
                ForEach(choices) { choice in
                    Button {
                        Task {
                            await applySetting(
                                FleetSessionSettingsUpdate(
                                    model: choice.id,
                                    targetFingerprint: sessionSettings?.targetFingerprint
                                )
                            )
                        }
                    } label: {
                        if choice.id == currentID {
                            Label(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "model"), systemImage: "checkmark")
                        } else {
                            Text(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "model"))
                        }
                    }
                }
            }
        } label: {
            composerSettingPill(icon: "cpu", text: label, active: currentID != nil, interactive: canEdit)
        }
        .disabled(!canEdit && choices.isEmpty && currentID == nil)
        .accessibilityLabel("Model: \(label)")
        .accessibilityIdentifier("conversation-model-picker")
    }

    @ViewBuilder
    private var effortPickerControl: some View {
        let choices = sessionSettings?.supported.reasoningEffort.filter(\.selectable) ?? []
        let currentID = sessionSettings?.current.reasoningEffort
        let label = FleetSessionSettingsFormat.effortLabel(currentID, choices: sessionSettings?.supported.reasoningEffort ?? [])
        let canEdit = !choices.isEmpty && (sessionSettings?.canMutate ?? false) && !updatingSetting

        Menu {
            if choices.isEmpty {
                Text(sessionSettings?.unavailable["reasoningEffort"] ?? "Reasoning effort unavailable for this model.")
            } else {
                ForEach(choices) { choice in
                    Button {
                        Task {
                            await applySetting(
                                FleetSessionSettingsUpdate(
                                    reasoningEffort: choice.id,
                                    targetFingerprint: sessionSettings?.targetFingerprint
                                )
                            )
                        }
                    } label: {
                        if choice.id == currentID {
                            Label(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "effort"), systemImage: "checkmark")
                        } else {
                            Text(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "effort"))
                        }
                    }
                }
            }
        } label: {
            composerSettingPill(icon: "sparkles", text: label, active: currentID != nil, interactive: canEdit)
        }
        .disabled(!canEdit && choices.isEmpty && currentID == nil)
        .accessibilityLabel("Reasoning effort: \(label)")
        .accessibilityIdentifier("conversation-effort-picker")
    }

    @ViewBuilder
    private var permissionPickerControl: some View {
        let choices = sessionSettings?.supported.permissions.filter(\.selectable) ?? []
        let currentID = sessionSettings?.current.permissions
        let label = FleetSessionSettingsFormat.permissionLabel(currentID, choices: sessionSettings?.supported.permissions ?? [])
        let symbol = FleetSessionSettingsFormat.permissionSymbol(currentID)
        let canEdit = !choices.isEmpty && (sessionSettings?.canMutate ?? false) && !updatingSetting

        Menu {
            if choices.isEmpty {
                Text(sessionSettings?.unavailable["permissions"] ?? "Access mode unavailable for this session.")
            } else {
                ForEach(choices) { choice in
                    Button {
                        Task {
                            await applySetting(
                                FleetSessionSettingsUpdate(
                                    permissions: choice.id,
                                    targetFingerprint: sessionSettings?.targetFingerprint
                                )
                            )
                        }
                    } label: {
                        if choice.id == currentID {
                            Label(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "permissions"), systemImage: "checkmark")
                        } else {
                            Text(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "permissions"))
                        }
                    }
                }
            }
        } label: {
            composerSettingPill(icon: symbol, text: label, active: currentID != nil, interactive: canEdit)
        }
        .disabled(!canEdit && choices.isEmpty && currentID == nil)
        .accessibilityLabel("Access mode: \(label)")
        .accessibilityIdentifier("conversation-permission-picker")
    }

    private func composerSettingPill(icon: String, text: String, active: Bool, interactive: Bool) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(active ? Theme.live : Theme.muted)
            Text(text)
                .font(.caption2.weight(.medium))
                .foregroundStyle(active ? Theme.ink : Theme.muted)
                .lineLimit(1)
            if interactive {
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Theme.surfaceFill, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(draftAttachments) { attachment in
                    ZStack(alignment: .topTrailing) {
                        ChatAttachmentImage(attachment: attachment, fullSize: false)
                            .frame(width: 52, height: 52)
                            .clipShape(RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                        Button {
                            draftAttachments.removeAll { $0.id == attachment.id }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(Theme.ink, Theme.surface)
                        }
                        .buttonStyle(.plain)
                        .offset(x: 4, y: -4)
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }

    // MARK: - Actions & Networking

    private func sendReply(_ trimmed: String, proxy: ScrollViewProxy) async {
        guard (!trimmed.isEmpty || !draftAttachments.isEmpty), !sendingReply else { return }
        dictation.stop()
        sendingReply = true
        sendNote = nil
        let attachments = draftAttachments
        defer { sendingReply = false }
        do {
            let res = try await model.client.fleetSendMessage(
                threadKey: activeThread.key,
                message: trimmed,
                images: attachments
            )
            let note = SupervisorFormat.deliveryNote(res.delivery, fallback: "Sent to coding session.")
            sendNote = note
            if !note.isAlert {
                replyText = ""
                draftAttachments = []
                await load()
                proxy.scrollTo("conversation-bottom", anchor: .bottom)
            }
        } catch let err as DaemonError {
            sendNote = SupervisorFormat.failureNote(err)
        } catch {
            sendNote = .init(text: "Couldn't reach OpenAGI.", isAlert: true)
        }
    }

    private func loadEarlierMessagesControl(conversation: FleetConversation) -> some View {
        let loaded = cleanedDetailMessages.count
        let remainingHint: String? = {
            guard let total = conversation.totalCount, total > loaded else { return nil }
            let remaining = total - loaded
            return "\(remaining) earlier"
        }()

        return HStack(spacing: 8) {
            Spacer(minLength: 0)
            Button {
                Task { await loadEarlierMessages() }
            } label: {
                HStack(spacing: 6) {
                    if loadingOlder {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.up.circle")
                            .font(.system(size: Theme.compactIconSize, weight: .medium))
                    }
                    Text(loadingOlder
                         ? "Loading earlier messages…"
                         : (remainingHint.map { "Load earlier messages (\($0))" } ?? "Load earlier messages"))
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(Theme.ink)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
            }
            .buttonStyle(.plain)
            .disabled(loadingOlder)
            .accessibilityIdentifier("conversation-load-earlier")
            Spacer(minLength: 0)
        }
    }

    private func load() async {
        let request = UUID()
        let targetKey = activeThread.key
        requestID = request
        loading = true
        error = nil
        defer { if requestID == request { loading = false } }
        do {
            let fresh = try await model.client.fleetThreadDetail(key: targetKey, limit: 30)
            try Task.checkCancellation()
            guard requestID == request, activeThread.key == targetKey else { return }
            detail = fresh
            model.cachedThreadDetails[targetKey] = fresh
        } catch is CancellationError {
        } catch let failure as DaemonError {
            guard requestID == request, activeThread.key == targetKey else { return }
            error = failure == .notFound
                ? "This thread is no longer in the connected host’s scan. Refresh Supervisor and open it again."
                : SupervisorFormat.errorCopy(failure).headline
        } catch {
            if requestID == request, activeThread.key == targetKey {
                self.error = "Couldn’t read this conversation. Check the connection and try again."
            }
        }
    }

    private func loadEarlierMessages() async {
        guard !loadingOlder, let currentDetail = detail, let currentConversation = currentDetail.conversation else { return }
        let targetKey = activeThread.key
        let cursor = currentConversation.oldestMessageId
            ?? currentConversation.messages.first(where: { !$0.id.isEmpty })?.id
        loadingOlder = true
        olderLoadError = nil
        defer { loadingOlder = false }
        do {
            let olderDetail = try await model.client.fleetThreadDetail(key: targetKey, limit: 40, before: cursor)
            try Task.checkCancellation()
            guard activeThread.key == targetKey else { return }
            guard let olderConversation = olderDetail.conversation else {
                var updated = currentDetail
                updated.conversation?.hasOlder = false
                updated.conversation?.truncated = false
                detail = updated
                model.cachedThreadDetails[targetKey] = updated
                return
            }
            let merged = FleetConversationMerge.prependOlder(existing: currentConversation, olderPage: olderConversation)
            suppressBottomScroll = true
            var updated = currentDetail
            updated.conversation = merged.conversation
            detail = updated
            model.cachedThreadDetails[targetKey] = updated
        } catch is CancellationError {
        } catch {
            if activeThread.key == targetKey {
                olderLoadError = "Couldn't load earlier messages."
            }
        }
    }

    private func loadSettings() async {
        let targetKey = activeThread.key
        guard targetKey.hasPrefix("paseo:") else {
            sessionSettings = nil
            return
        }
        let req = UUID()
        settingsRequestID = req
        loadingSettings = true
        defer { if settingsRequestID == req { loadingSettings = false } }
        do {
            let fresh = try await model.client.fleetThreadSettings(key: targetKey)
            try Task.checkCancellation()
            guard settingsRequestID == req, activeThread.key == targetKey else { return }
            sessionSettings = fresh
            model.cachedThreadSettings[targetKey] = fresh
        } catch is CancellationError {
        } catch {
            // Silently degrade on hubs or sessions that don't expose Paseo settings.
        }
    }

    private func applySetting(_ update: FleetSessionSettingsUpdate) async {
        guard !updatingSetting, !update.isEmpty else { return }
        let targetKey = activeThread.key
        updatingSetting = true
        settingsNote = nil
        defer { updatingSetting = false }
        do {
            let response = try await model.client.fleetUpdateThreadSettings(key: targetKey, update: update)
            guard activeThread.key == targetKey else { return }
            if let fresh = response.settings {
                sessionSettings = fresh
                model.cachedThreadSettings[targetKey] = fresh
            }
            if let detail = response.detail, !detail.isEmpty {
                settingsNote = SupervisorFormat.Note(text: detail, isAlert: false)
            }
        } catch let err as DaemonError {
            settingsNote = SupervisorFormat.failureNote(err)
            await loadSettings()
        } catch {
            settingsNote = SupervisorFormat.Note(text: "Couldn't update session setting.", isAlert: true)
            await loadSettings()
        }
    }

    private func startNewWorkspaceAgent() async {
        let goal = newAgentGoal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !goal.isEmpty, !startingNewAgent else { return }
        startingNewAgent = true
        defer { startingNewAgent = false }
        let project = workspaceResolution.workspaceLabel
        do {
            let res = try await model.client.fleetClaimTask(title: goal, project: project)
            newAgentGoal = ""
            if let freshState = res.state {
                model.latestFleetState = freshState
            }
            if let created = res.session, !created.key.isEmpty {
                let nextThread = FleetThread(
                    key: created.key,
                    title: created.title ?? goal,
                    project: project,
                    workspace: created.workspace ?? project,
                    state: "running",
                    live: true
                )
                activeThread = nextThread
                onSelectSibling?(nextThread)
            }
        } catch let err as DaemonError {
            sendNote = SupervisorFormat.failureNote(err)
        } catch {
            sendNote = SupervisorFormat.Note(text: "Couldn't start new agent in \(project).", isAlert: true)
        }
    }

    private func appendImages(_ images: [ChatAttachment]) {
        guard draftAttachments.count + images.count <= ChatAttachment.maximumCount else {
            attachmentError = "Attach up to \(ChatAttachment.maximumCount) images per message."
            return
        }
        draftAttachments.append(contentsOf: images)
    }

    private func importPhotos(_ photos: [PhotosPickerItem]) async {
        guard !isPreparingImages else { return }
        isPreparingImages = true
        attachmentError = nil
        defer { isPreparingImages = false; selectedPhotos = [] }
        do {
            var prepared: [ChatAttachment] = []
            for photo in photos {
                guard let data = try await photo.loadTransferable(type: Data.self) else {
                    throw ChatAttachmentPreparation.Failure.unreadable
                }
                prepared.append(try await ChatAttachmentPreparation.prepare(data, name: "Photo.jpg"))
            }
            appendImages(prepared)
        } catch {
            attachmentError = error.localizedDescription
        }
    }

    private func importFiles(_ result: Result<[URL], Error>) async {
        guard !isPreparingImages else { return }
        isPreparingImages = true
        attachmentError = nil
        defer { isPreparingImages = false }
        do {
            let urls = try result.get()
            guard urls.count + draftAttachments.count <= ChatAttachment.maximumCount else {
                attachmentError = "Attach up to \(ChatAttachment.maximumCount) images per message."
                return
            }
            var prepared: [ChatAttachment] = []
            for url in urls { prepared.append(try await ChatAttachmentPreparation.file(url)) }
            appendImages(prepared)
        } catch {
            attachmentError = error.localizedDescription
        }
    }

    private func pasteImagesFromClipboard() async {
        guard !isPreparingImages else { return }
        let remaining = ChatAttachment.maximumCount - draftAttachments.count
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
        } catch {
            attachmentError = error.localizedDescription
        }
    }
}
