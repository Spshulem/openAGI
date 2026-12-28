import PhotosUI
import SupervisorChannelsKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

private extension FleetConversationMessage {
    var isReceipt: Bool { id.hasPrefix("coding-queue:") || id.hasPrefix("queued:") }
}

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

    private static func normalizeUserCompare(_ text: String) -> String {
        FleetConversationView.cleanText(text)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func upsertToolStep(
        _ steps: [FleetThreadToolStep],
        incoming: FleetThreadToolStep,
        limit: Int = 8
    ) -> [FleetThreadToolStep] {
        var next = steps
        if let callId = incoming.callId, !callId.isEmpty,
           let idx = next.firstIndex(where: { $0.callId == callId }) {
            next[idx] = incoming
            return next
        }
        next.append(incoming)
        if next.count > limit {
            next.removeFirst(next.count - limit)
        }
        return next
    }

    /// Merges a refreshed latest page into an existing transcript without EVER
    /// dropping earlier loaded history — even when `latest` does not overlap
    /// `existing`. Orders messages with explicit `seq` in ascending `seq` order
    /// and deduplicates by `id` (or `seq:<n>`), and reconciles optimistic user
    /// echoes once the matching real user message arrives.
    static func mergeRefresh(
        existing: FleetConversation,
        latest: FleetConversation
    ) -> FleetConversation {
        let existingNonReceipt = existing.messages.filter { !$0.isReceipt }
        let latestNonReceipt = latest.messages.filter { !$0.isReceipt }
        guard !existingNonReceipt.isEmpty else { return latest }
        guard !latestNonReceipt.isEmpty else { return existing }

        let latestUserNorms = Set(
            latestNonReceipt
                .filter { $0.role.lowercased() == "user" && !$0.id.hasPrefix("optimistic:") }
                .map { normalizeUserCompare($0.text) }
                .filter { !$0.isEmpty }
        )

        var byKey: [String: FleetConversationMessage] = [:]
        var orderedKeys: [String] = []
        func keyFor(_ msg: FleetConversationMessage) -> String {
            if let seq = msg.seq { return "seq:\(seq)" }
            return msg.id.isEmpty ? "\(msg.role):\(msg.text)" : msg.id
        }
        for msg in existingNonReceipt {
            if msg.id.hasPrefix("optimistic:"),
               msg.role.lowercased() == "user",
               latestUserNorms.contains(normalizeUserCompare(msg.text)) {
                continue
            }
            let k = keyFor(msg)
            if byKey[k] == nil { orderedKeys.append(k) }
            byKey[k] = msg
        }
        for msg in latestNonReceipt {
            let k = keyFor(msg)
            if byKey[k] == nil { orderedKeys.append(k) }
            byKey[k] = msg
        }
        var combined = orderedKeys.compactMap { byKey[$0] }
        let allHaveSeq = combined.allSatisfy { $0.seq != nil }
        if allHaveSeq {
            combined.sort { ($0.seq ?? 0) < ($1.seq ?? 0) }
        }
        let nextHasOlder = (existing.hasOlder ?? existing.truncated) || (latest.hasOlder ?? latest.truncated)
        let nextOldestID = existing.oldestMessageId
            ?? combined.first(where: { !$0.id.isEmpty })?.id
            ?? latest.oldestMessageId
        return FleetConversation(
            messages: combined,
            truncated: nextHasOlder,
            unavailableReason: latest.unavailableReason ?? existing.unavailableReason,
            hasOlder: nextHasOlder,
            oldestMessageId: nextOldestID,
            totalCount: latest.totalCount ?? existing.totalCount
        )
    }

    static func appendLiveMessage(
        existing: FleetConversation,
        message: FleetConversationMessage
    ) -> FleetConversation {
        let incoming = FleetConversation(
            messages: [message],
            truncated: existing.hasOlder ?? existing.truncated,
            hasOlder: existing.hasOlder,
            oldestMessageId: existing.oldestMessageId,
            totalCount: existing.totalCount
        )
        return mergeRefresh(existing: existing, latest: incoming)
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
    @State private var olderRequestID = UUID()
    @State private var loadingOlder = false
    @State private var olderLoadError: String?
    @State private var followingTail = true
    @State private var polling = false
    @State private var streamingTailText = ""
    @State private var liveToolStep: FleetThreadToolStep?
    @State private var liveToolSteps: [FleetThreadToolStep] = []
    @State private var liveThinkingText = ""
    @State private var liveStatusOverride: String?
    @State private var liveTurnStartedAt: Date?
    @State private var liveStreamConnected = false
    @State private var error: String?
    @State private var errorDetail: String?
    @State private var requestID = UUID()

    @State private var sessionSettings: FleetSessionSettings?
    @State private var loadingSettings = false
    @State private var updatingSetting = false
    @State private var settingsNote: SupervisorFormat.Note?
    @State private var settingsLoadError: String?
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
    @State private var showingSessionSettings = false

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

    static func cleanText(_ raw: String) -> String {
        let stripped = raw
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
            .replacingOccurrences(
                of: #"^\s*\[Project Charter:[^\]]*\](?:\r?\n(?:Goal|Mode|Scope|Priority|Notes):[^\n]*)*\r?\n+"#,
                with: "",
                options: [.regularExpression, .caseInsensitive]
            )
        return ChatMessageDisplay.unwrapSystemWrappers(stripped)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func normalizeForComparison(_ text: String) -> String {
        text
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func isAssistantRole(_ role: String) -> Bool {
        role.lowercased() != "user"
    }

    private static func sameSpeaker(_ lhs: FleetConversationMessage, _ rhs: FleetConversationMessage) -> Bool {
        guard lhs.role.lowercased() == rhs.role.lowercased() else { return false }
        let leftActor = lhs.actor?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let rightActor = rhs.actor?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if leftActor.isEmpty || rightActor.isEmpty { return true }
        return leftActor == rightActor
    }

    private static func isPrefixDuplicate(shorter: String, longer: String) -> Bool {
        guard longer.count > shorter.count else { return false }
        var stem = shorter
        if stem.hasSuffix("...") {
            stem = String(stem.dropLast(3)).trimmingCharacters(in: .whitespaces)
        } else if stem.hasSuffix("…") {
            stem = String(stem.dropLast()).trimmingCharacters(in: .whitespaces)
        }
        guard stem.count >= 8 || stem.contains(" ") else { return false }
        guard longer.hasPrefix(stem) else { return false }
        let boundaryIndex = longer.index(longer.startIndex, offsetBy: stem.count)
        guard boundaryIndex < longer.endIndex else { return true }
        let nextChar = longer[boundaryIndex]
        if nextChar.isWhitespace || nextChar.isPunctuation {
            return true
        }
        if let lastStem = stem.last, lastStem.isPunctuation {
            return true
        }
        return false
    }

    private static func dedupe(_ messages: [FleetConversationMessage]) -> [FleetConversationMessage] {
        var out: [FleetConversationMessage] = []
        var norms: [String] = []
        out.reserveCapacity(messages.count)
        norms.reserveCapacity(messages.count)

        for m in messages {
            let cleaned = cleanText(m.text)
            guard !cleaned.isEmpty else { continue }
            let norm = normalizeForComparison(cleaned)
            guard !norm.isEmpty else { continue }

            var copy = m
            copy.text = cleaned

            if let prev = out.last, let prevNorm = norms.last {
                if prev.role.lowercased() == m.role.lowercased(), prevNorm == norm {
                    continue
                }
                if isAssistantRole(m.role), sameSpeaker(prev, m) {
                    if isPrefixDuplicate(shorter: prevNorm, longer: norm) {
                        out[out.count - 1] = copy
                        norms[norms.count - 1] = norm
                        continue
                    }
                    if isPrefixDuplicate(shorter: norm, longer: prevNorm) {
                        continue
                    }
                }
            }

            out.append(copy)
            norms.append(norm)
        }
        return out
    }

    private static func dedupeFallback(_ messages: [SupervisorRecentMessage]) -> [SupervisorRecentMessage] {
        var out: [SupervisorRecentMessage] = []
        var norms: [String] = []
        out.reserveCapacity(messages.count)
        norms.reserveCapacity(messages.count)

        for m in messages {
            let cleaned = cleanText(m.text)
            guard !cleaned.isEmpty else { continue }
            let norm = normalizeForComparison(cleaned)
            guard !norm.isEmpty else { continue }

            var copy = m
            copy.text = cleaned

            if let prev = out.last, let prevNorm = norms.last {
                if prev.role.lowercased() == m.role.lowercased(), prevNorm == norm {
                    continue
                }
                if isAssistantRole(m.role), prev.role.lowercased() == m.role.lowercased() {
                    if isPrefixDuplicate(shorter: prevNorm, longer: norm) {
                        out[out.count - 1] = copy
                        norms[norms.count - 1] = norm
                        continue
                    }
                    if isPrefixDuplicate(shorter: norm, longer: prevNorm) {
                        continue
                    }
                }
            }

            out.append(copy)
            norms.append(norm)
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
            if shouldShowLiveStatusStrip {
                liveSessionStatusStrip
            }
            ScrollViewReader { proxy in
                ZStack(alignment: .top) {
                    ScrollView {
                        messageListContent
                    }
                    .onAppear {
                        proxy.scrollTo("conversation-bottom", anchor: .bottom)
                    }
                    .onScrollGeometryChange(for: Bool.self) { geometry in
                        geometry.contentSize.height - geometry.visibleRect.maxY < 80
                    } action: { _, nearBottom in
                        followingTail = nearBottom
                    }
                    .onChange(of: detail?.conversation?.messages.last) { _, _ in
                        if followingTail {
                            proxy.scrollTo("conversation-bottom", anchor: .bottom)
                        }
                    }
                    .onChange(of: streamingTailText.count) { _, _ in
                        if followingTail && !streamingTailText.isEmpty {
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
        .sheet(isPresented: $showingSessionSettings) {
            sessionSettingsSheet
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
            if phase == .background || (phase == .inactive && dictation.isListening) { dictation.stop() }
        }
        .onDisappear {
            dictation.stop()
            liveStreamConnected = false
        }
        .task(id: activeThread.key + "|" + model.credentials.server.absoluteString) {
            dictation.stop()
            followingTail = true
            polling = false
            streamingTailText = ""
            liveToolStep = nil
            liveToolSteps = []
            liveThinkingText = ""
            liveStatusOverride = nil
            liveTurnStartedAt = nil
            liveStreamConnected = false
            error = nil
            errorDetail = nil
            olderLoadError = nil
            olderRequestID = UUID()
            loadingOlder = false
            settingsNote = nil
            settingsLoadError = nil
            // Hydrate immediately from cache so reopening or switching tabs never blanks.
            model.visitThread(activeThread.key)
            detail = model.cachedThreadDetails[activeThread.key]
            sessionSettings = model.cachedThreadSettings[activeThread.key]
            async let transcriptLoad: Void = load()
            async let settingsLoad: Void = loadSettings()
            _ = await (transcriptLoad, settingsLoad)
        }
        .task(id: activeThread.key + "|live|" + String(scenePhase == .active)) {
            guard scenePhase == .active else {
                liveStreamConnected = false
                return
            }
            await runLiveThreadStream(key: activeThread.key)
        }
        .task(id: activeThread.key + "|" + String(scenePhase == .active)) {
            guard scenePhase == .active else { return }
            let key = activeThread.key
            while !Task.isCancelled {
                let awaitingReply = detail?.conversation?.messages.last?.role == "user"
                let running = (liveStatusOverride ?? activeThread.agentStatus ?? activeThread.state) == "running"
                do { try await Task.sleep(for: .seconds(awaitingReply || running ? 3 : 10)) }
                catch { return }
                guard !Task.isCancelled, activeThread.key == key else { return }
                guard !liveStreamConnected, !loading, !polling, !loadingOlder, !sendingReply else { continue }
                await load(silent: true)
            }
        }
    }

    private static func displayBranchTabLabel(_ thread: FleetThread) -> String {
        let raw = SupervisorFormat.name(thread).trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["bugfix/", "feature/", "feat/", "fix/", "chore/", "hotfix/", "refactor/"] {
            if raw.lowercased().hasPrefix(prefix), raw.count > prefix.count {
                return String(raw.dropFirst(prefix.count))
            }
        }
        return raw
    }

    private var shouldShowLiveStatusStrip: Bool {
        if liveToolStep != nil || !streamingTailText.isEmpty { return true }
        let status = (liveStatusOverride ?? activeThread.agentStatus ?? activeThread.state ?? "unknown").lowercased()
        return ["running", "initializing", "waiting", "error", "stalled", "failed"].contains(status)
    }

    // MARK: - Workspace Agent Tab Strip

    private var workspaceAgentTabStrip: some View {
        let resolved = workspaceResolution
        let hasMultipleSiblings = resolved.siblings.count > 1
        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                if let onToggleSidebar {
                    Button {
                        onToggleSidebar()
                    } label: {
                        Image(systemName: (isSidebarCollapsed == true) ? "sidebar.left" : "sidebar.leading")
                            .font(.system(size: Theme.iconSize, weight: .medium))
                            .foregroundStyle(Theme.ink)
                            .frame(width: 34, height: 34)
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
                    HStack(spacing: 8) {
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
                                    Text(Self.displayBranchTabLabel(sibling))
                                        .font(.caption.weight(selected ? .semibold : .regular))
                                        .foregroundStyle(selected ? Theme.ink : Theme.muted)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                .frame(minWidth: hasMultipleSiblings ? 88 : nil, maxWidth: 220, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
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

                if !shouldShowLiveStatusStrip, let lastActivity = activeThread.lastActivityAt {
                    Text(lastActivity, style: .relative)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                        .fixedSize()
                }

                Button {
                    showingNewAgentPrompt = true
                } label: {
                    Image(systemName: startingNewAgent ? "hourglass" : "plus")
                        .font(.system(size: Theme.compactIconSize, weight: .semibold))
                        .foregroundStyle(Theme.ink)
                        .frame(width: 34, height: 34)
                        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                }
                .buttonStyle(.plain)
                .disabled(startingNewAgent)
                .padding(.leading, 4)
                .accessibilityLabel("Start new agent in \(resolved.workspaceLabel)")
                .accessibilityIdentifier("conversation-new-agent-tab")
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

    private var liveSessionStatusStrip: some View {
        let status = (liveStatusOverride ?? activeThread.agentStatus ?? activeThread.state ?? "unknown").lowercased()
        let running = ["running", "initializing", "waiting"].contains(status) || liveToolStep != nil || !streamingTailText.isEmpty
        let waiting = status == "waiting" || activeThread.state == "needs-human"
        let label = running ? (waiting ? "Waiting" : "Running") : status.replacingOccurrences(of: "-", with: " ").capitalized
        let color = running ? (waiting ? Theme.caution : Theme.live) : (status == "error" || status == "stalled" ? Theme.alert : Theme.muted)
        let activeToolDisplay: String? = {
            if let step = liveToolStep {
                return step.target.isEmpty ? step.toolName : "\(step.toolName) · \(step.target)"
            }
            return activeThread.lastTool
        }()
        return HStack(spacing: 8) {
            Circle()
                .fill(color)
                .frame(width: 7, height: 7)
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.ink)
            if running, let since = liveTurnStartedAt ?? activeThread.runningSince {
                Text("for")
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
                Text(since, style: .timer)
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(Theme.muted)
            } else if let lastActivity = activeThread.lastActivityAt {
                Text("updated")
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
                Text(lastActivity, style: .relative)
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
            }
            if let activeToolDisplay, !activeToolDisplay.isEmpty {
                Divider()
                    .frame(height: 12)
                Label(activeToolDisplay, systemImage: "wrench.and.screwdriver")
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, Theme.gutter)
        .padding(.vertical, 6)
        .background(Theme.surfaceFill)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Session status: \(label)\(activeToolDisplay.map { ", tool \($0)" } ?? "")")
        .accessibilityIdentifier("conversation-live-status")
    }

    // MARK: - Message Stream

    private var messageListContent: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            if (error != nil && hasFullTranscript && !loading) || Self.shouldShowInlineTranscriptRetry(
                loadError: error,
                isLoading: loading,
                hasFullTranscript: hasFullTranscript,
                hasRenderableContent: hasRenderableContent
            ) {
                inlineTranscriptRetryStrip
                    .padding(.bottom, Theme.Spacing.x3)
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
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.subheadline)
                            .foregroundStyle(Theme.alert)
                            .padding(.top, 1)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(error)
                                .font(Theme.Typography.body.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                                .fixedSize(horizontal: false, vertical: true)
                            if let errorDetail, !errorDetail.isEmpty {
                                Text(errorDetail)
                                    .font(Theme.Typography.secondary)
                                    .foregroundStyle(Theme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    Button {
                        Task { await load() }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption.weight(.semibold))
                            Text("Retry")
                                .font(Theme.Typography.secondary.weight(.semibold))
                        }
                        .foregroundStyle(accentPalette.onAccentColor)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(accentPalette.color, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("conversation-error-retry-button")
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                        .strokeBorder(Theme.alert.opacity(0.32), lineWidth: Theme.hairlineWidth)
                )
                .padding(.top, Theme.Spacing.x3)
            } else if !loading && !hasRenderableContent {
                VStack(alignment: .leading, spacing: 10) {
                    Label("No messages loaded for this session", systemImage: "text.bubble")
                        .font(Theme.Typography.body.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                    Text("This session (\(activeThread.key)) may be archived, empty, or not yet indexed on the connected host.")
                        .font(Theme.Typography.secondary)
                        .foregroundStyle(Theme.muted)
                    Button("Reload conversation") { Task { await load() } }
                        .font(Theme.Typography.secondary.weight(.semibold))
                        .foregroundStyle(accentPalette.color)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                        .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                )
                .padding(.top, Theme.Spacing.x3)
            }
            if isInlineTurnActive {
                inlineLiveTurnCard
                    .padding(.top, Theme.Spacing.x3)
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
                .foregroundStyle(Theme.caution)
            Text(error ?? "Couldn't load full conversation")
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.ink)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button("Retry") {
                Task { await load() }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(accentPalette.onAccentColor)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(accentPalette.color, in: Capsule())
            .buttonStyle(.plain)
            .accessibilityIdentifier("conversation-retry-full-transcript-button")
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

    private struct DisplayTurn: Identifiable {
        let id: String
        let actor: String
        let isOwner: Bool
        let text: String
        let at: Date?
        let showsHeader: Bool
        let spacingBefore: CGFloat
    }

    private func buildDisplayTurns(from messages: [FleetConversationMessage]) -> [DisplayTurn] {
        var turns: [DisplayTurn] = []
        turns.reserveCapacity(messages.count)
        let defaultAgentActor = activeThread.actorLabel ?? "Agent"
        var prevIsOwner: Bool?
        var prevActorKey: String?

        for (index, message) in messages.enumerated() {
            let isOwner = message.role.lowercased() == "user"
            let actorText = message.actor ?? (isOwner ? "You" : defaultAgentActor)
            let actorKey = actorText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

            let sameConsecutiveAssistant = (prevIsOwner == false && !isOwner && prevActorKey == actorKey)
            let sameConsecutiveOwner = (prevIsOwner == true && isOwner && prevActorKey == actorKey)
            let showsHeader = isOwner ? !sameConsecutiveOwner : !sameConsecutiveAssistant

            let spacingBefore: CGFloat
            if index == 0 {
                spacingBefore = 0
            } else if sameConsecutiveAssistant || sameConsecutiveOwner {
                spacingBefore = Theme.Spacing.x2
            } else {
                spacingBefore = Theme.Spacing.x4
            }

            let stableID = message.id.isEmpty ? "turn-\(index)-\(message.role)" : message.id
            turns.append(DisplayTurn(
                id: stableID,
                actor: actorText,
                isOwner: isOwner,
                text: isOwner ? ScheduledMessageDisplay.label(message.text) ?? message.text : message.text,
                at: message.at,
                showsHeader: showsHeader,
                spacingBefore: spacingBefore
            ))

            prevIsOwner = isOwner
            prevActorKey = actorKey
        }
        return turns
    }

    private func buildFallbackDisplayTurns(from messages: [SupervisorRecentMessage]) -> [DisplayTurn] {
        let deduped = Self.dedupeFallback(messages)
        var turns: [DisplayTurn] = []
        turns.reserveCapacity(deduped.count)
        let defaultAgentActor = activeThread.actorLabel ?? "Agent"
        var prevIsOwner: Bool?

        for (index, message) in deduped.enumerated() {
            let isOwner = message.role.lowercased() == "user"
            let actorText = isOwner ? "You" : defaultAgentActor
            let sameConsecutive = (prevIsOwner == isOwner)
            let spacingBefore: CGFloat
            if index == 0 {
                spacingBefore = 0
            } else if sameConsecutive {
                spacingBefore = Theme.Spacing.x2
            } else {
                spacingBefore = Theme.Spacing.x4
            }
            turns.append(DisplayTurn(
                id: "fallback-\(index)-\(message.id)",
                actor: actorText,
                isOwner: isOwner,
                text: isOwner ? ScheduledMessageDisplay.label(message.text) ?? message.text : message.text,
                at: message.at,
                showsHeader: !sameConsecutive,
                spacingBefore: spacingBefore
            ))
            prevIsOwner = isOwner
        }
        return turns
    }

    @ViewBuilder
    private var transcriptSection: some View {
        if let conversation = detail?.conversation {
            if let reason = conversation.unavailableReason {
                Text(reason)
                    .font(Theme.Typography.secondary)
                    .foregroundStyle(Theme.muted)
                    .padding(.bottom, Theme.Spacing.x3)
            } else if conversation.hasOlder == true || conversation.truncated {
                loadEarlierMessagesControl(conversation: conversation)
                    .padding(.bottom, Theme.Spacing.x3)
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
                .padding(.bottom, Theme.Spacing.x3)
            }
            let turns = buildDisplayTurns(from: cleanedDetailMessages)
            ForEach(turns) { turn in
                FleetTurnRow(
                    actor: turn.actor,
                    isOwner: turn.isOwner,
                    text: turn.text,
                    at: turn.at,
                    showsHeader: turn.showsHeader
                )
                .padding(.top, turn.spacingBefore)
            }
            if turns.isEmpty {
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
                    FleetTurnRow(
                        actor: activeThread.actorLabel ?? "Agent",
                        isOwner: false,
                        text: cleaned,
                        at: detail.lastAgentMessage?.at,
                        showsHeader: true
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
        let turns = buildFallbackDisplayTurns(from: effectiveFallbackMessages)
        ForEach(turns) { turn in
            FleetTurnRow(
                actor: turn.actor,
                isOwner: turn.isOwner,
                text: turn.text,
                at: turn.at,
                showsHeader: turn.showsHeader
            )
            .padding(.top, turn.spacingBefore)
        }
    }

    @ViewBuilder
    private func fallbackSummarySection(_ summary: String) -> some View {
        FleetTurnRow(
            actor: activeThread.actorLabel ?? "Agent",
            isOwner: false,
            text: summary,
            at: activeThread.lastActivityAt,
            showsHeader: true
        )
    }

    // MARK: - Unified Native Liquid Glass Composer + Settings Sheet

    private var compactSessionSettingsSummary: (title: String, detail: String?, showRestrictedDot: Bool) {
        let modelLabel = FleetSessionSettingsFormat.shortModelLabel(
            sessionSettings?.current.model,
            choices: sessionSettings?.supported.model ?? []
        )
        let effortLabel = sessionSettings?.current.reasoningEffort.map {
            FleetSessionSettingsFormat.effortLabel($0, choices: sessionSettings?.supported.reasoningEffort ?? [])
        }
        let perm = (sessionSettings?.current.permissions ?? "").lowercased()
        let isRestricted = !perm.isEmpty && !perm.contains("full") && !perm.contains("bypass") && !perm.contains("allow")
        return (modelLabel, effortLabel, isRestricted)
    }

    @ViewBuilder
    private func bottomReplyBar(proxy: ScrollViewProxy) -> some View {
        if showsReplyBar && !activeThread.key.hasPrefix("fleet:") {
            let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
            let canSend = (!trimmed.isEmpty || !draftAttachments.isEmpty) && !sendingReply && !isPreparingImages && !dictation.isFinishing
            let summary = compactSessionSettingsSummary
            VStack(alignment: .leading, spacing: 4) {
                if sendNote != nil || settingsNote != nil || attachmentError != nil || dictation.error != nil {
                    VStack(alignment: .leading, spacing: 2) {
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
                    }
                    .padding(.horizontal, 14)
                }

                if !draftAttachments.isEmpty {
                    attachmentStrip
                        .padding(.horizontal, 14)
                }

                UnifiedComposerBar(
                    focused: composerFocused,
                    compact: false,
                    hasSettingsPill: true
                ) {
                    Menu {
                        Button("Photo Library", systemImage: "photo.on.rectangle") { showingPhotos = true }
                        Button("Paste Image", systemImage: "doc.on.clipboard") {
                            Task { await pasteImagesFromClipboard() }
                        }
                        Button("Choose Image File", systemImage: "folder") { showingFiles = true }
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 18, weight: .medium))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 44, height: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .menuIndicator(.hidden)
                    .disabled(isPreparingImages || draftAttachments.count >= ChatAttachment.maximumCount)
                    .accessibilityLabel("Attach image")
                    .accessibilityIdentifier("conversation-attach-button")
                } field: {
                    TextField("Reply to \(SupervisorFormat.name(activeThread))…", text: $replyText, axis: .vertical)
                        .focused($composerFocused)
                        .textFieldStyle(.plain)
                        .lineLimit(1...5)
                        .disabled(sendingReply)
                        .padding(.horizontal, 10)
                        .padding(.top, 8)
                        .padding(.bottom, 2)
                        .frame(minWidth: 0, maxWidth: .infinity, minHeight: 44)
                        .accessibilityLabel("Reply to agent")
                        .accessibilityIdentifier("conversation-reply-recipient")
                } settingsPill: {
                    ComposerSettingsPill(
                        icon: "sparkles",
                        title: summary.title,
                        detail: summary.detail,
                        showBadgeDot: summary.showRestrictedDot,
                        isLoading: updatingSetting || loadingSettings,
                        accessibilityLabel: "Agent session settings",
                        accessibilityIdentifier: "conversation-model-picker"
                    ) {
                        showingSessionSettings = true
                    }
                } trailing: {
                    Button {
                        if dictation.isListening || dictation.isStarting {
                            dictation.finish()
                        } else {
                            composerFocused = false
                            Task {
                                await dictation.start(draft: replyText, currentDraft: { replyText }) { updated in
                                    replyText = updated
                                }
                            }
                        }
                    } label: {
                        Image(systemName: dictation.isListening ? "stop.fill" : "mic")
                            .font(.system(size: 18, weight: .medium))
                            .foregroundStyle(dictation.isListening ? Theme.alert : Theme.muted)
                            .frame(width: 44, height: 44)
                            .background {
                                if dictation.isListening {
                                    Circle().fill(Theme.alert.opacity(0.16)).frame(width: 34, height: 34)
                                }
                            }
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(sendingReply || dictation.isFinishing)
                    .accessibilityValue(dictation.isFinishing ? "Finishing" : dictation.isListening ? "Listening" : "")
                    .accessibilityLabel(dictation.isListening || dictation.isStarting ? "Stop dictation" : "Dictate message")
                    .accessibilityIdentifier("conversation-dictation-button")

                    UnifiedComposerSendButton(
                        canSend: canSend,
                        isBusy: sendingReply,
                        accessibilityLabel: "Send to agent",
                        accessibilityIdentifier: "conversation-send-reply"
                    ) {
                        Task {
                            await sendReply(trimmed, proxy: proxy)
                        }
                    }
                }
            }
            .background(
                LinearGradient(
                    colors: [Theme.canvas.opacity(0), Theme.canvas.opacity(0.92), Theme.canvas],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )
        }
    }

    private var sessionSettingsSheet: some View {
        NavigationStack {
            List {
                if loadingSettings && sessionSettings == nil {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Loading session settings…")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                } else if let settingsLoadError, sessionSettings == nil {
                    Section {
                        Label(settingsLoadError, systemImage: "exclamationmark.triangle")
                            .font(.footnote)
                            .foregroundStyle(Theme.alert)
                        Button("Retry") {
                            Task { await loadSettings() }
                        }
                        .accessibilityIdentifier("session-settings-retry")
                    }
                } else {
                    if sessionSettings?.retryable == true || settingsLoadError != nil {
                        Section {
                            HStack(spacing: 10) {
                                Text(sessionSettings?.catalogError ?? settingsLoadError ?? "Some choices couldn't load.")
                                    .font(.footnote)
                                    .foregroundStyle(Theme.muted)
                                Spacer(minLength: 8)
                                Button("Retry") {
                                    Task { await loadSettings() }
                                }
                                .accessibilityIdentifier("session-settings-retry")
                            }
                        }
                    }

                    Section("Model") {
                        let choices = sessionSettings?.supported.model.filter(\.selectable) ?? []
                        let currentID = sessionSettings?.current.model
                        let canEdit = !choices.isEmpty && (sessionSettings?.canMutate ?? false) && !updatingSetting
                        if choices.isEmpty {
                            Text(sessionSettings?.unavailable["model"] ?? "Model choices unavailable for this session.")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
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
                                    HStack {
                                        Text(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "model"))
                                            .foregroundStyle(Theme.ink)
                                        Spacer()
                                        if choice.id == currentID {
                                            Image(systemName: "checkmark")
                                                .foregroundStyle(Theme.live)
                                        }
                                    }
                                }
                                .disabled(!canEdit)
                            }
                        }
                    }

                    Section("Reasoning Effort") {
                        let choices = sessionSettings?.supported.reasoningEffort.filter(\.selectable) ?? []
                        let currentID = sessionSettings?.current.reasoningEffort
                        let canEdit = !choices.isEmpty && (sessionSettings?.canMutate ?? false) && !updatingSetting
                        if choices.isEmpty {
                            Text(sessionSettings?.unavailable["reasoningEffort"] ?? "Reasoning effort unavailable for this model.")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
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
                                    HStack {
                                        Text(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "effort"))
                                            .foregroundStyle(Theme.ink)
                                        Spacer()
                                        if choice.id == currentID {
                                            Image(systemName: "checkmark")
                                                .foregroundStyle(Theme.live)
                                        }
                                    }
                                }
                                .disabled(!canEdit)
                            }
                        }
                    }

                    Section("Speed") {
                        let choices = sessionSettings?.supported.serviceTier.filter(\.selectable) ?? []
                        let currentID = sessionSettings?.current.serviceTier
                        let canEdit = !choices.isEmpty && (sessionSettings?.canMutate ?? false) && !updatingSetting
                        if choices.isEmpty {
                            Text(sessionSettings?.unavailable["serviceTier"] ?? "Speed choices unavailable for this session.")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
                        } else {
                            ForEach(choices) { choice in
                                Button {
                                    Task {
                                        await applySetting(
                                            FleetSessionSettingsUpdate(
                                                serviceTier: choice.id,
                                                targetFingerprint: sessionSettings?.targetFingerprint
                                            )
                                        )
                                    }
                                } label: {
                                    HStack {
                                        Text(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "serviceTier"))
                                            .foregroundStyle(Theme.ink)
                                        Spacer()
                                        if choice.id == currentID {
                                            Image(systemName: "checkmark")
                                                .foregroundStyle(Theme.live)
                                        }
                                    }
                                }
                                .disabled(!canEdit)
                            }
                        }
                    }

                    Section("Access Mode") {
                        let choices = sessionSettings?.supported.permissions.filter(\.selectable) ?? []
                        let currentID = sessionSettings?.current.permissions
                        let canEdit = !choices.isEmpty && (sessionSettings?.canMutate ?? false) && !updatingSetting
                        if choices.isEmpty {
                            Text(sessionSettings?.unavailable["permissions"] ?? "Access mode unavailable for this session.")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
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
                                    HStack {
                                        Text(FleetSessionSettingsFormat.displayChoiceLabel(choice, kind: "permissions"))
                                            .foregroundStyle(Theme.ink)
                                        Spacer()
                                        if choice.id == currentID {
                                            Image(systemName: "checkmark")
                                                .foregroundStyle(Theme.live)
                                        }
                                    }
                                }
                                .disabled(!canEdit)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Session Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showingSessionSettings = false }
                }
            }
            .task {
                if sessionSettings == nil && !loadingSettings {
                    await loadSettings()
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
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

    private var isInlineTurnActive: Bool {
        let status = (liveStatusOverride ?? "").lowercased()
        return status == "running" || status == "initializing"
            || !liveToolSteps.isEmpty
            || !liveThinkingText.isEmpty
            || !streamingTailText.isEmpty
    }

    private var inlineLiveTurnCard: some View {
        let headline: String = !streamingTailText.isEmpty
            ? "Writing…"
            : (!liveToolSteps.isEmpty ? "Working…" : "Thinking…")
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.mini)
                Text(headline)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                if let since = liveTurnStartedAt ?? activeThread.runningSince {
                    Text(since, style: .timer)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
                Spacer(minLength: 0)
            }
            if !liveToolSteps.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(liveToolSteps.enumerated()), id: \.offset) { _, step in
                        HStack(spacing: 6) {
                            if step.status == "completed" {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.caption2)
                                    .foregroundStyle(Theme.live)
                            } else if step.status == "failed" {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.caption2)
                                    .foregroundStyle(Theme.alert)
                            } else {
                                ProgressView()
                                    .controlSize(.mini)
                            }
                            Text(step.toolName)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                            if !step.target.isEmpty {
                                Text(step.target)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            Spacer(minLength: 0)
                        }
                    }
                }
            }
            if !liveThinkingText.isEmpty && streamingTailText.isEmpty {
                Text(liveThinkingText)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !streamingTailText.isEmpty {
                Text(streamingTailText)
                    .font(Theme.Typography.body)
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("conversation-streaming-tail")
            }
        }
        .padding(12)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.live.opacity(0.28), lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-live-turn-card")
    }

    private func sendReply(_ trimmed: String, proxy: ScrollViewProxy) async {
        guard (!trimmed.isEmpty || !draftAttachments.isEmpty), !sendingReply else { return }
        dictation.stop()
        sendingReply = true
        sendNote = nil
        let attachments = draftAttachments
        let target = activeThread.key
        let originalDraft = replyText
        let optimisticID = "optimistic:\(UUID().uuidString)"
        let optimisticMessage = FleetConversationMessage(
            id: optimisticID,
            role: "user",
            text: trimmed.isEmpty ? "Sent \(attachments.count) attachment(s)" : trimmed,
            at: Date(),
            actor: "You"
        )
        // Optimistic echo: clear draft immediately and render the live turn block.
        if replyText == originalDraft { replyText = "" }
        if draftAttachments == attachments { draftAttachments = [] }
        var optimisticDetail = detail ?? FleetThreadDetail(
            key: target,
            conversation: FleetConversation(messages: [], truncated: false),
            scannedAt: Date()
        )
        var currentMessages = optimisticDetail.conversation?.messages ?? []
        currentMessages.append(optimisticMessage)
        optimisticDetail.conversation = FleetConversation(
            messages: currentMessages,
            truncated: optimisticDetail.conversation?.truncated ?? false,
            unavailableReason: nil,
            hasOlder: optimisticDetail.conversation?.hasOlder,
            oldestMessageId: optimisticDetail.conversation?.oldestMessageId,
            totalCount: optimisticDetail.conversation?.totalCount.map { $0 + 1 }
        )
        detail = optimisticDetail
        model.cachedThreadDetails[target] = optimisticDetail
        liveStatusOverride = "running"
        liveTurnStartedAt = Date()
        liveToolStep = nil
        liveToolSteps = []
        liveThinkingText = ""
        followingTail = true
        proxy.scrollTo("conversation-bottom", anchor: .bottom)
        defer { sendingReply = false }

        do {
            let res = try await model.client.fleetSendMessage(
                threadKey: target,
                message: trimmed,
                images: attachments
            )
            guard target == activeThread.key else { return }
            let note = SupervisorFormat.deliveryNote(res.delivery, fallback: "Sent to agent.")
            if note.isAlert || res.delivery?.status == "queued" {
                sendNote = note
            }
            if note.isAlert {
                // Remove optimistic echo and restore draft if user hasn't typed a new one.
                if var d = detail, let conv = d.conversation {
                    d.conversation = FleetConversation(
                        messages: conv.messages.filter { $0.id != optimisticID },
                        truncated: conv.truncated,
                        unavailableReason: conv.unavailableReason,
                        hasOlder: conv.hasOlder,
                        oldestMessageId: conv.oldestMessageId,
                        totalCount: conv.totalCount
                    )
                    detail = d
                    model.cachedThreadDetails[target] = d
                }
                if replyText.isEmpty { replyText = originalDraft }
                if draftAttachments.isEmpty { draftAttachments = attachments }
                liveStatusOverride = nil
                liveTurnStartedAt = nil
            } else if !liveStreamConnected {
                Task {
                    try? await Task.sleep(for: .seconds(2))
                    guard !Task.isCancelled, activeThread.key == target else { return }
                    await load(silent: true)
                }
            }
        } catch let err as DaemonError {
            guard target == activeThread.key else { return }
            if var d = detail, let conv = d.conversation {
                d.conversation = FleetConversation(
                    messages: conv.messages.filter { $0.id != optimisticID },
                    truncated: conv.truncated,
                    unavailableReason: conv.unavailableReason,
                    hasOlder: conv.hasOlder,
                    oldestMessageId: conv.oldestMessageId,
                    totalCount: conv.totalCount
                )
                detail = d
                model.cachedThreadDetails[target] = d
            }
            if replyText.isEmpty { replyText = originalDraft }
            if draftAttachments.isEmpty { draftAttachments = attachments }
            liveStatusOverride = nil
            liveTurnStartedAt = nil
            sendNote = SupervisorFormat.failureNote(err)
        } catch {
            guard target == activeThread.key else { return }
            if var d = detail, let conv = d.conversation {
                d.conversation = FleetConversation(
                    messages: conv.messages.filter { $0.id != optimisticID },
                    truncated: conv.truncated,
                    unavailableReason: conv.unavailableReason,
                    hasOlder: conv.hasOlder,
                    oldestMessageId: conv.oldestMessageId,
                    totalCount: conv.totalCount
                )
                detail = d
                model.cachedThreadDetails[target] = d
            }
            if replyText.isEmpty { replyText = originalDraft }
            if draftAttachments.isEmpty { draftAttachments = attachments }
            liveStatusOverride = nil
            liveTurnStartedAt = nil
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

    private func loadCodingArchiveFallback(chatId: String, targetKey: String, beforeSeq: Int? = nil) async -> FleetThreadDetail? {
        guard !chatId.isEmpty else { return nil }
        guard let res = try? await model.client.codingChatEvents(chatId: chatId, beforeSeq: beforeSeq, limit: 50) else {
            return nil
        }
        let mapped: [FleetConversationMessage] = res.events.compactMap { ev in
            let text = ev.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            let parsedDate: Date? = ev.ts.flatMap { CachedISO8601Parser.parse($0) }
            return FleetConversationMessage(
                id: ev.eventId,
                role: ev.role,
                text: ev.text,
                at: parsedDate,
                actor: ev.executedBy, archiveSeq: ev.seq
            )
        }
        let conv = FleetConversation(
            messages: mapped,
            truncated: res.hasMore,
            unavailableReason: mapped.isEmpty ? "This coding chat has no recorded transcript messages." : nil,
            hasOlder: res.hasMore,
            oldestMessageId: res.oldestSeq.map { "archive:\($0)" },
            totalCount: mapped.count
        )
        let lastAssistant = mapped.last(where: { $0.role.lowercased() != "user" })
        return FleetThreadDetail(
            key: targetKey,
            conversation: conv,
            lastAgentMessage: lastAssistant.map { FleetThreadDetail.Message(text: $0.text, at: $0.at) },
            scannedAt: Date()
        )
    }

    private func runLiveThreadStream(key: String) async {
        guard await model.client.supportsThreadLiveStream() else {
            liveStreamConnected = false
            return
        }
        var backoffSeconds: Double = 1.0
        while !Task.isCancelled, activeThread.key == key, scenePhase == .active {
            var tailBuffer = ""
            var lastFlush = Date.distantPast
            let afterSeq = detail?.conversation?.messages.compactMap(\.seq).max()
            do {
                let stream = await model.client.fleetThreadLiveStream(key: key, afterSeq: afterSeq, limit: 40)
                liveStreamConnected = true
                for try await event in stream {
                    guard !Task.isCancelled, activeThread.key == key else { break }
                    backoffSeconds = 1.0
                    handleLiveEvent(event, key: key, tailBuffer: &tailBuffer, lastFlush: &lastFlush)
                }
            } catch {
                // Retry with bounded backoff while active; polling loop covers gaps.
            }
            if activeThread.key == key {
                liveStreamConnected = false
            }
            guard !Task.isCancelled, activeThread.key == key, scenePhase == .active else { break }
            try? await Task.sleep(for: .seconds(backoffSeconds))
            backoffSeconds = min(5.0, backoffSeconds * 2.0)
        }
    }

    private func handleLiveEvent(
        _ event: FleetThreadLiveEvent,
        key: String,
        tailBuffer: inout String,
        lastFlush: inout Date
    ) {
        switch event {
        case let .snapshot(status, messages, hasOlder, oldestMessageId):
            if let status {
                liveStatusOverride = status
                if status == "running" || status == "initializing" {
                    if liveTurnStartedAt == nil { liveTurnStartedAt = activeThread.runningSince ?? Date() }
                } else if status == "idle" || status == "done" {
                    liveToolStep = nil
                    liveToolSteps = []
                    liveThinkingText = ""
                    liveTurnStartedAt = nil
                }
            }
            if !messages.isEmpty {
                let snapConv = FleetConversation(
                    messages: messages,
                    truncated: hasOlder,
                    hasOlder: hasOlder,
                    oldestMessageId: oldestMessageId
                )
                var next = detail ?? FleetThreadDetail(key: key, conversation: snapConv, scannedAt: Date())
                next.conversation = next.conversation.map {
                    FleetConversationMerge.mergeRefresh(existing: $0, latest: snapConv)
                } ?? snapConv
                detail = next
                model.cachedThreadDetails[key] = next
            }
        case let .delta(text, _):
            tailBuffer.append(text)
            if liveTurnStartedAt == nil { liveTurnStartedAt = Date() }
            if liveStatusOverride == nil || liveStatusOverride == "idle" {
                liveStatusOverride = "running"
            }
            let now = Date()
            if now.timeIntervalSince(lastFlush) >= 0.1 {
                streamingTailText = tailBuffer
                lastFlush = now
            }
        case let .thinking(text, _):
            liveThinkingText = text
            if liveTurnStartedAt == nil { liveTurnStartedAt = Date() }
            if liveStatusOverride == nil || liveStatusOverride == "idle" {
                liveStatusOverride = "running"
            }
        case let .toolStep(step):
            liveToolStep = step
            liveToolSteps = FleetConversationMerge.upsertToolStep(liveToolSteps, incoming: step)
            if liveTurnStartedAt == nil { liveTurnStartedAt = step.ts ?? Date() }
            if liveStatusOverride == nil || liveStatusOverride == "idle" {
                liveStatusOverride = "running"
            }
        case let .message(msg):
            if msg.role == "assistant" {
                tailBuffer = ""
                streamingTailText = ""
                liveThinkingText = ""
                liveToolSteps = []
                lastFlush = Date.distantPast
            }
            var next = detail ?? FleetThreadDetail(
                key: key,
                conversation: FleetConversation(messages: [msg], truncated: false),
                scannedAt: Date()
            )
            next.conversation = next.conversation.map {
                FleetConversationMerge.appendLiveMessage(existing: $0, message: msg)
            } ?? FleetConversation(messages: [msg], truncated: false)
            detail = next
            model.cachedThreadDetails[key] = next
        case let .state(status, _):
            liveStatusOverride = status
            if status == "running" || status == "initializing" {
                if liveTurnStartedAt == nil { liveTurnStartedAt = Date() }
            } else {
                if !tailBuffer.isEmpty {
                    streamingTailText = tailBuffer
                    tailBuffer = ""
                }
                if status == "idle" || status == "done" {
                    streamingTailText = ""
                    liveToolStep = nil
                    liveToolSteps = []
                    liveThinkingText = ""
                    liveTurnStartedAt = nil
                }
            }
        case .heartbeat:
            if !tailBuffer.isEmpty && streamingTailText != tailBuffer {
                streamingTailText = tailBuffer
                lastFlush = Date()
            }
        }
    }

    private func load(silent: Bool = false) async {
        let request = UUID()
        let targetKey = activeThread.key
        requestID = request
        polling = silent
        loading = !silent
        if !silent { error = nil; errorDetail = nil }
        defer { if requestID == request { loading = false; polling = false } }
        let codingChatId = targetKey.hasPrefix("coding:") ? String(targetKey.dropFirst("coding:".count)) : nil
        do {
            var fresh = try await model.client.fleetThreadDetail(key: targetKey, limit: 40)
            try Task.checkCancellation()
            guard requestID == request, activeThread.key == targetKey else { return }
            let hasMessages = !(fresh.conversation?.messages.isEmpty ?? true)
            if hasMessages { error = nil; errorDetail = nil }
            if !hasMessages && hasFullTranscript { return }
            if !hasMessages, let codingChatId,
               let fallback = await loadCodingArchiveFallback(chatId: codingChatId, targetKey: targetKey),
               !(fallback.conversation?.messages.isEmpty ?? true) {
                guard requestID == request, activeThread.key == targetKey, !Task.isCancelled else { return }
                detail = fallback
                model.cachedThreadDetails[targetKey] = fallback
            } else {
                guard requestID == request, activeThread.key == targetKey, !Task.isCancelled else { return }
                if !hasMessages, !(detail?.conversation?.messages.isEmpty ?? true) { return }
                if let old = detail?.conversation, let latest = fresh.conversation {
                    fresh.conversation = FleetConversationMerge.mergeRefresh(existing: old, latest: latest)
                }
                if silent && detail?.conversation == fresh.conversation { return }
                detail = fresh
                model.cachedThreadDetails[targetKey] = fresh
            }
        } catch is CancellationError {
        } catch let failure as DaemonError {
            guard requestID == request, activeThread.key == targetKey, !Task.isCancelled else { return }
            if hasFullTranscript { error = "Showing saved messages. Reconnecting…"; return }
            if let codingChatId,
               let fallback = await loadCodingArchiveFallback(chatId: codingChatId, targetKey: targetKey), !(fallback.conversation?.messages.isEmpty ?? true) {
                guard requestID == request, activeThread.key == targetKey, !Task.isCancelled else { return }
                detail = fallback
                model.cachedThreadDetails[targetKey] = fallback
                return
            }
            if failure == .notFound {
                error = "This thread is no longer in the connected host’s scan. Refresh Supervisor and open it again."
                errorDetail = nil
            } else {
                let copy = SupervisorFormat.errorCopy(failure)
                error = copy.headline
                errorDetail = copy.detail
            }
        } catch {
            if requestID == request, activeThread.key == targetKey, !Task.isCancelled {
                if hasFullTranscript { self.error = "Showing saved messages. Reconnecting…"; return }
                if let codingChatId,
                   let fallback = await loadCodingArchiveFallback(chatId: codingChatId, targetKey: targetKey), !(fallback.conversation?.messages.isEmpty ?? true) {
                    guard requestID == request, activeThread.key == targetKey, !Task.isCancelled else { return }
                    detail = fallback
                    model.cachedThreadDetails[targetKey] = fallback
                    return
                }
                self.error = "Couldn’t read this conversation. Check the connection and try again."
                self.errorDetail = nil
            }
        }
    }

    private func loadEarlierMessages() async {
        guard !loadingOlder, let currentDetail = detail, let currentConversation = currentDetail.conversation else { return }
        let targetKey = activeThread.key
        let cursor = currentConversation.oldestMessageId
            ?? currentConversation.messages.first(where: { !$0.id.isEmpty })?.id
        guard let cursor, !cursor.isEmpty else { return }
        loadingOlder = true
        olderLoadError = nil
        let pageRequest = UUID()
        olderRequestID = pageRequest
        defer { if olderRequestID == pageRequest { loadingOlder = false } }
        do {
            let olderDetail: FleetThreadDetail
            if targetKey.hasPrefix("coding:"), cursor.hasPrefix("archive:"),
               let seq = Int(cursor.dropFirst("archive:".count)) {
                guard let page = await loadCodingArchiveFallback(chatId: String(targetKey.dropFirst("coding:".count)), targetKey: targetKey, beforeSeq: seq) else { throw URLError(.cannotLoadFromNetwork) }
                olderDetail = page
            } else {
                olderDetail = try await model.client.fleetThreadDetail(key: targetKey, limit: 40, before: cursor)
            }
            try Task.checkCancellation()
            guard olderRequestID == pageRequest, activeThread.key == targetKey, let currentDetail = detail, let currentConversation = currentDetail.conversation else { return }
            guard let olderConversation = olderDetail.conversation else {
                var updated = currentDetail
                updated.conversation?.hasOlder = false
                updated.conversation?.truncated = false
                detail = updated
                model.cachedThreadDetails[targetKey] = updated
                return
            }
            let merged = FleetConversationMerge.prependOlder(existing: currentConversation, olderPage: olderConversation)
            var updated = currentDetail
            updated.conversation = merged.conversation
            detail = updated
            model.cachedThreadDetails[targetKey] = updated
        } catch is CancellationError {
        } catch {
            if olderRequestID == pageRequest, activeThread.key == targetKey {
                olderLoadError = "Couldn't load earlier messages."
            }
        }
    }

    private func loadSettings() async {
        let targetKey = activeThread.key
        // OpenAGI native coding chats expose the same model/effort/speed
        // settings contract as Paseo sessions. Keep both paths live so the
        // iPhone picker is available when the conversation is hosted by the
        // OpenAGI proxy rather than a Paseo agent.
        guard targetKey.hasPrefix("paseo:") || targetKey.hasPrefix("coding:") else {
            sessionSettings = nil
            return
        }
        let req = UUID()
        settingsRequestID = req
        loadingSettings = true
        settingsLoadError = nil
        defer { if settingsRequestID == req { loadingSettings = false } }
        do {
            let fresh = try await model.client.fleetThreadSettings(key: targetKey)
            try Task.checkCancellation()
            guard settingsRequestID == req, activeThread.key == targetKey else { return }
            sessionSettings = fresh
            settingsLoadError = nil
            model.cachedThreadSettings[targetKey] = fresh
        } catch is CancellationError {
        } catch let err as DaemonError {
            guard settingsRequestID == req, activeThread.key == targetKey else { return }
            settingsLoadError = SupervisorFormat.errorCopy(err).headline
        } catch {
            guard settingsRequestID == req, activeThread.key == targetKey else { return }
            settingsLoadError = "Couldn't load session settings."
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

private struct FleetTurnRow: View {
    @Environment(\.chatFont) private var chatFont
    @Environment(\.chatFontSize) private var chatFontSize
    @State private var isExpanded = false

    let actor: String
    let isOwner: Bool
    let text: String
    let at: Date?
    let showsHeader: Bool

    var body: some View {
        if isOwner {
            userTurnCard
        } else {
            assistantTurn
        }
    }

    private var userTurnCard: some View {
        let isCollapsible = ChatMessageDisplay.shouldCollapseUserMessage(text)
        let isCollapsed = isCollapsible && !isExpanded
        let shownText = isCollapsed ? ChatMessageDisplay.collapsedPreview(text) : text
        let lineSpacing = MarkdownMetrics.lineSpacing(chatFontSize)

        return VStack(alignment: .leading, spacing: Theme.Spacing.x2) {
            if showsHeader || at != nil {
                HStack(spacing: 6) {
                    if showsHeader {
                        Text(actor)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if let at {
                        Text(at, format: .dateTime.month(.abbreviated).day().hour().minute())
                            .font(.caption2)
                            .foregroundStyle(Theme.muted.opacity(0.85))
                    }
                }
            }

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
                .accessibilityIdentifier("fleet-user-message-toggle")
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
        .accessibilityIdentifier("fleet-bubble-user")
        .contextMenu {
            Button {
                UIPasteboard.general.string = text
            } label: {
                Label("Copy", systemImage: "doc.on.doc")
            }
        }
    }

    private var assistantTurn: some View {
        let milestones = SupervisorMilestoneParser.parse(from: text)
        return VStack(alignment: .leading, spacing: Theme.Spacing.x2) {
            if showsHeader {
                HStack(spacing: 6) {
                    Circle()
                        .fill(Theme.muted.opacity(0.6))
                        .frame(width: 6, height: 6)
                    Text(actor)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if let at {
                        Text(at, format: .dateTime.month(.abbreviated).day().hour().minute())
                            .font(.caption2)
                            .foregroundStyle(Theme.muted)
                    }
                }
            }
            if !milestones.isEmpty {
                BoardMilestoneStrip(milestones: milestones)
            }
            MarkdownContent(blocks: MarkdownParser.parse(text))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contextMenu {
            Button {
                UIPasteboard.general.string = text
            } label: {
                Label("Copy", systemImage: "doc.on.doc")
            }
        }
    }
}
