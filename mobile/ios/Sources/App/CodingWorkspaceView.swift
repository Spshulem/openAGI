import SupervisorChannelsKit
import SwiftUI

struct CodingChatRoute: Hashable {
    let chat: CodingChat
    let targetEventId: String?
}

struct CodingProjectsView: View {
    var embedded: Bool = false
    @Environment(AppModel.self) private var model

    @State private var projects: [CodingProject] = []
    @State private var chats: [CodingChat] = []
    @State private var searchResolvedChats: [String: CodingChat] = [:]
    @State private var searchText: String = ""
    @State private var searchHits: [CodingSearchHit] = []
    @State private var includeArchived: Bool = false
    @State private var selectedProjectId: String? = nil
    @State private var projectsRequestGeneration: Int = 0
    @State private var chatsRequestGeneration: Int = 0
    @State private var searchRequestGeneration: Int = 0
    @State private var loading: Bool = false
    @State private var errorText: String? = nil
    @State private var showImport: Bool = false

    private var visibleChats: [CodingChat] {
        let filtered = CodingWorkspaceProjection.filterChats(
            chats,
            projectId: selectedProjectId,
            includeArchived: includeArchived
        )
        var seen = Set<String>()
        return filtered.filter { seen.insert($0.chatId).inserted }
    }

    private var uniqueProjects: [CodingProject] {
        var seen = Set<String>()
        return projects.filter { seen.insert($0.projectId).inserted }
    }

    var body: some View {
        Group {
            if embedded {
                projectsListContent
            } else {
                projectsListContent
                    .navigationTitle("Coding Projects")
                    .navigationDestination(for: CodingChatRoute.self) { route in
                        CodingChatDetailView(initialChat: route.chat, targetEventId: route.targetEventId)
                    }
                    .searchable(text: $searchText, prompt: "Search transcripts, PRs, projects")
                    .onSubmit(of: .search) {
                        Task { await runSearch() }
                    }
                    .toolbar {
                        ToolbarItem(placement: .primaryAction) {
                            Button("Import", systemImage: "square.and.arrow.down") {
                                showImport = true
                            }
                            .accessibilityIdentifier("coding-import-button")
                        }
                    }
            }
        }
        .refreshable {
            await loadAll()
        }
        .sheet(isPresented: $showImport) {
            NavigationStack {
                CodingImportSheet {
                    showImport = false
                    Task { await loadAll() }
                }
            }
        }
        .task {
            await loadAll()
        }
        .onChange(of: selectedProjectId) { _, newProjectId in
            let targetArchived = includeArchived
            Task {
                await loadChatsForSelectedProject()
                guard selectedProjectId == newProjectId && includeArchived == targetArchived else { return }
                if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    await runSearch()
                }
            }
        }
        .onChange(of: includeArchived) { _, newIncludeArchived in
            let targetProjectId = selectedProjectId
            Task {
                await loadChatsForSelectedProject()
                guard includeArchived == newIncludeArchived && selectedProjectId == targetProjectId else { return }
                if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    await runSearch()
                }
            }
        }
        .onChange(of: searchText) { _, newValue in
            if newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                searchRequestGeneration += 1
                searchHits = []
            }
        }
    }

    private var projectsListContent: some View {
        List {
            if embedded {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .foregroundStyle(.secondary)
                        TextField("Search transcripts, PRs, projects", text: $searchText)
                            .submitLabel(.search)
                            .onSubmit {
                                Task { await runSearch() }
                            }
                        if !searchText.isEmpty {
                            Button {
                                searchText = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Clear search")
                        }
                    }
                }
            }

            if let errorText {
                Text(errorText)
                    .font(.footnote)
                    .foregroundStyle(.red)
            }

            if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Section("Search Results") {
                    if searchHits.isEmpty {
                        Text("No matches found.")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(searchHits) { hit in
                            if let chat = resolvedChat(for: hit.chatId) {
                                NavigationLink(value: CodingChatRoute(chat: chat, targetEventId: hit.eventId)) {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(chat.title)
                                            .font(.subheadline.weight(.medium))
                                        Text(hit.snippet.replacingOccurrences(of: "<mark>", with: "").replacingOccurrences(of: "</mark>", with: ""))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                }
                            } else {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(hit.chatId)
                                        .font(.subheadline.weight(.medium))
                                    Text(hit.snippet.replacingOccurrences(of: "<mark>", with: "").replacingOccurrences(of: "</mark>", with: ""))
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                            }
                        }
                    }
                }
            } else {
                Section {
                    Button {
                        selectedProjectId = nil
                    } label: {
                        HStack {
                            Label("All Projects", systemImage: "tray.2")
                            Spacer()
                            if selectedProjectId == nil {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(.tint)
                            }
                        }
                    }
                    ForEach(uniqueProjects) { project in
                        Button {
                            selectedProjectId = project.projectId
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(project.name)
                                    if let repo = project.repoSlug {
                                        Text(repo)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                Text("\(project.stats.active)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                if selectedProjectId == project.projectId {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(.tint)
                                }
                            }
                        }
                    }
                } header: {
                    HStack {
                        Text("Projects")
                        Spacer()
                        if embedded {
                            Button("Import", systemImage: "square.and.arrow.down") {
                                showImport = true
                            }
                            .font(.caption.weight(.semibold))
                            .textCase(nil)
                            .accessibilityIdentifier("coding-import-button")
                        }
                    }
                }

                Section {
                    Toggle("Show Archived", isOn: $includeArchived)
                    if visibleChats.isEmpty && !loading {
                        Text("No chats yet. Tap Import to bring in Paseo, Conductor, Codex, Claude Code, Antigravity, or OpenCode history.")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                    } else {
                        ForEach(visibleChats) { chat in
                            NavigationLink(value: CodingChatRoute(chat: chat, targetEventId: nil)) {
                                CodingChatRowView(chat: chat)
                            }
                        }
                    }
                } header: {
                    Text("Chats")
                }
            }
        }
    }

    private func loadAll() async {
        let requestedProjectId = selectedProjectId
        let requestedArchived = includeArchived
        projectsRequestGeneration += 1
        let projGeneration = projectsRequestGeneration
        chatsRequestGeneration += 1
        let generation = chatsRequestGeneration
        loading = true
        errorText = nil
        defer {
            if generation == chatsRequestGeneration { loading = false }
        }
        do {
            async let p = model.client.codingProjects(includeArchived: true)
            async let c = model.client.codingChats(projectId: requestedProjectId, includeArchived: requestedArchived)
            let (fetchedProjects, fetchedChats) = try await (p, c)
            if projGeneration == projectsRequestGeneration {
                projects = fetchedProjects
            }
            if generation == chatsRequestGeneration,
               selectedProjectId == requestedProjectId,
               includeArchived == requestedArchived
            {
                chats = fetchedChats
            }
        } catch {
            if generation == chatsRequestGeneration {
                errorText = error.localizedDescription
            }
        }
    }

    private func loadChatsForSelectedProject() async {
        let requestedProjectId = selectedProjectId
        let requestedArchived = includeArchived
        chatsRequestGeneration += 1
        let generation = chatsRequestGeneration
        loading = true
        errorText = nil
        defer {
            if generation == chatsRequestGeneration { loading = false }
        }
        do {
            let fetchedChats = try await model.client.codingChats(projectId: requestedProjectId, includeArchived: requestedArchived)
            guard generation == chatsRequestGeneration,
                  selectedProjectId == requestedProjectId,
                  includeArchived == requestedArchived
            else { return }
            chats = fetchedChats
        } catch {
            if generation == chatsRequestGeneration {
                errorText = error.localizedDescription
            }
        }
    }

    private func resolvedChat(for chatId: String) -> CodingChat? {
        chats.first(where: { $0.chatId == chatId }) ?? searchResolvedChats[chatId]
    }

    private func runSearch() async {
        searchRequestGeneration += 1
        let generation = searchRequestGeneration
        searchHits = []
        let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestedProjectId = selectedProjectId
        let requestedArchived = includeArchived
        guard !trimmed.isEmpty else {
            return
        }
        do {
            let hits = try await model.client.codingSearch(query: trimmed, projectId: requestedProjectId, includeArchived: requestedArchived)
            guard generation == searchRequestGeneration,
                  searchText.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed,
                  selectedProjectId == requestedProjectId,
                  includeArchived == requestedArchived
            else { return }
            searchHits = hits
            // Fetch metadata for any search-hit chats outside the initial 200-chat list.
            let missingIds = Array(Set(hits.map(\.chatId)).filter { resolvedChat(for: $0) == nil })
            for chatId in missingIds {
                guard generation == searchRequestGeneration else { return }
                if let fetched = try? await model.client.codingChat(chatId: chatId) {
                    guard generation == searchRequestGeneration else { return }
                    searchResolvedChats[chatId] = fetched
                }
            }
        } catch {
            if generation == searchRequestGeneration {
                searchHits = []
                errorText = error.localizedDescription
            }
        }
    }
}

private struct CodingChatRowView: View {
    let chat: CodingChat

    private var dotColor: Color {
        chat.executionState == .historyOnly ? Theme.muted : Theme.live
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 7, height: 7)
                Text(chat.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(chat.runnerDisplayLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(Theme.muted)
            }
            let meta = [chat.hostNodeId, chat.branch, chat.lastMessagePreview]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(2)
                .joined(separator: " · ")
            if !meta.isEmpty {
                Text(meta)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .padding(.leading, 15)
            }
        }
        .padding(.vertical, 2)
    }
}

enum CodingEventsMerge {
    /// Prepends an older page of events into an existing list, deduplicating by `eventId`
    /// (preserving existing entries on conflict) and ordering by ascending `seq`.
    static func prependOlder(_ older: [CodingEvent], into existing: [CodingEvent]) -> [CodingEvent] {
        var seenIDs = Set<String>()
        var combined: [(event: CodingEvent, order: Int)] = []
        combined.reserveCapacity(older.count + existing.count)

        let existingIDs = Set(existing.map(\.eventId))
        var order = 0

        for event in older {
            guard !existingIDs.contains(event.eventId) else { continue }
            guard seenIDs.insert(event.eventId).inserted else { continue }
            combined.append((event, order))
            order += 1
        }
        for event in existing {
            guard seenIDs.insert(event.eventId).inserted else { continue }
            combined.append((event, order))
            order += 1
        }

        return combined
            .sorted { lhs, rhs in
                if lhs.event.seq != rhs.event.seq {
                    return lhs.event.seq < rhs.event.seq
                }
                return lhs.order < rhs.order
            }
            .map(\.event)
    }
}

struct CodingChatDetailView: View {
    @Environment(AppModel.self) private var model
    @State private var chat: CodingChat
    let targetEventId: String?
    @State private var events: [CodingEvent] = []
    @State private var hasMoreOlder: Bool = false
    @State private var loadingOlder: Bool = false
    @State private var oldestSeq: Int? = nil
    @State private var busy: Bool = false
    @State private var takingOver: Bool = false
    @State private var takeoverNote: (text: String, isError: Bool)? = nil
    @State private var errorText: String? = nil
    @State private var scrollToTargetCounter: Int = 0
    @State private var scrollToBottomCounter: Int = 0
    @State private var replyText: String = ""
    @State private var sendingReply: Bool = false
    @State private var replyNote: (text: String, isError: Bool)? = nil
    @State private var showBrowserTakeover: Bool = false
    @FocusState private var replyFocused: Bool

    init(initialChat: CodingChat, targetEventId: String? = nil) {
        _chat = State(initialValue: initialChat)
        self.targetEventId = targetEventId
    }

    private var canTakeOverNatively: Bool {
        guard chat.executionState == .linkedLive else { return false }
        let runnerIsPaseo = chat.executionBinding?.runner.lowercased() == "paseo"
        let provenanceHasPaseo = chat.provenance.contains { $0.sourceKind.lowercased() == "paseo" }
        return runnerIsPaseo || provenanceHasPaseo || (chat.executionBinding == nil && chat.provenance.isEmpty)
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if canTakeOverNatively {
                        linkedPaseoTakeoverHeader
                    }

                    if let takeoverNote {
                        HStack(spacing: 8) {
                            Image(systemName: takeoverNote.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                                .foregroundStyle(takeoverNote.isError ? Theme.alert : Theme.live)
                            Text(takeoverNote.text)
                                .font(.footnote)
                                .foregroundStyle(takeoverNote.isError ? Theme.alert : Theme.ink)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            (takeoverNote.isError ? Theme.alert : Theme.live).opacity(0.1),
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                    }

                    if let banner = chat.historyOnlyBannerMessage {
                        VStack(alignment: .leading, spacing: 8) {
                            Label(banner, systemImage: "clock.arrow.circlepath")
                                .font(.footnote)
                            Button("Verify Resume") {
                                Task { await verifyResume() }
                            }
                            .buttonStyle(.bordered)
                            .disabled(busy)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                    }

                    if let errorText {
                        Text(errorText)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }

                    if hasMoreOlder, let firstSeq = oldestSeq ?? events.first?.seq {
                        loadEarlierMessagesControl(beforeSeq: firstSeq)
                    }

                    if busy && events.isEmpty {
                        ProgressView("Loading messages…")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    }

                    ForEach(events) { ev in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(ev.role.capitalized)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(ev.role == "user" ? Color.blue : Color.primary)
                                if let runner = ev.executedBy {
                                    Text(runner)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                            }
                            Text(ev.text)
                                .font(.body)
                                .textSelection(.enabled)
                            if let toolCalls = ev.toolCalls, !toolCalls.isEmpty {
                                IOSCodingToolCallsView(toolCalls: toolCalls)
                            }
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.secondary.opacity(ev.role == "user" ? 0.12 : 0.06), in: RoundedRectangle(cornerRadius: 10))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10)
                                .stroke(ev.eventId == targetEventId ? Color.accentColor : Color.clear, lineWidth: 2)
                        )
                        .id(ev.eventId)
                    }
                    Color.clear
                        .frame(height: 1)
                        .id("coding-chat-bottom")
                }
                .padding()
            }
            .onChange(of: scrollToTargetCounter) { _, _ in
                if let targetEventId {
                    withAnimation {
                        proxy.scrollTo(targetEventId, anchor: .center)
                    }
                }
            }
            .onChange(of: scrollToBottomCounter) { _, _ in
                withAnimation {
                    proxy.scrollTo("coding-chat-bottom", anchor: .bottom)
                }
            }
            .safeAreaInset(edge: .bottom) {
                if chat.executionState.canAcceptDirectReply {
                    codingReplyBar
                }
            }
        }
        .navigationTitle(chat.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if canTakeOverNatively {
                    Menu {
                        Button {
                            Task { await takeOverChatNatively() }
                        } label: {
                            Label("Take Over Natively", systemImage: "cpu")
                        }
                        .disabled(takingOver)
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                    .accessibilityLabel("Chat options")
                    .accessibilityIdentifier("coding-chat-options-menu")
                }
                Button("Browser", systemImage: "safari") {
                    showBrowserTakeover = true
                }
                .accessibilityIdentifier("coding-browser-takeover-button")
            }
        }
        .sheet(isPresented: $showBrowserTakeover) {
            CodingBrowserTakeoverSheet(chatId: chat.chatId, projectId: chat.projectId)
        }
        .task {
            if let targetEventId {
                await loadEventsContaining(targetEventId: targetEventId)
            } else {
                await loadInitialEvents()
            }
        }
    }

    private var linkedPaseoTakeoverHeader: some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "bolt.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.live)
                Text("Linked via Paseo")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 8)
            Button {
                Task { await takeOverChatNatively() }
            } label: {
                HStack(spacing: 5) {
                    if takingOver {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: "cpu")
                            .font(.caption2.weight(.semibold))
                    }
                    Text(takingOver ? "Taking over…" : "Take Over Natively")
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(Theme.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
            }
            .buttonStyle(.plain)
            .disabled(takingOver)
            .accessibilityIdentifier("coding-chat-takeover-button")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Theme.edge.opacity(0.6), lineWidth: Theme.hairlineWidth)
        )
    }

    private func loadEarlierMessagesControl(beforeSeq: Int) -> some View {
        HStack(spacing: 8) {
            Spacer(minLength: 0)
            Button {
                Task { await loadOlderEvents(beforeSeq: beforeSeq) }
            } label: {
                HStack(spacing: 6) {
                    if loadingOlder {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.up.circle")
                            .font(.caption.weight(.medium))
                    }
                    Text(loadingOlder ? "Loading earlier messages…" : "Load earlier messages")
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
            .accessibilityIdentifier("coding-chat-load-earlier")
            Spacer(minLength: 0)
        }
    }

    private func loadEventsContaining(targetEventId: String, maxPages: Int = 25) async {
        await loadInitialEvents(scrollToBottom: false)
        if events.contains(where: { $0.eventId == targetEventId }) {
            scrollToTargetCounter += 1
            return
        }
        var pages = 1
        while pages < maxPages, hasMoreOlder, let firstSeq = oldestSeq ?? events.first?.seq {
            let beforeCount = events.count
            await loadOlderEvents(beforeSeq: firstSeq)
            pages += 1
            if events.contains(where: { $0.eventId == targetEventId }) {
                scrollToTargetCounter += 1
                return
            }
            if events.count <= beforeCount { break }
        }
    }

    private func loadInitialEvents(scrollToBottom: Bool = true) async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            let res = try await model.client.codingChatEvents(chatId: chat.chatId, beforeSeq: nil, limit: 40)
            let normalized = CodingEventsMerge.prependOlder([], into: res.events)
            events = normalized
            oldestSeq = res.oldestSeq ?? normalized.first?.seq
            hasMoreOlder = res.hasMore
            if scrollToBottom && !normalized.isEmpty {
                scrollToBottomCounter += 1
            }
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func loadOlderEvents(beforeSeq: Int) async {
        guard !loadingOlder else { return }
        loadingOlder = true
        errorText = nil
        defer { loadingOlder = false }
        do {
            let previousCount = events.count
            let res = try await model.client.codingChatEvents(chatId: chat.chatId, beforeSeq: beforeSeq, limit: 50)
            let merged = CodingEventsMerge.prependOlder(res.events, into: events)
            events = merged
            oldestSeq = res.oldestSeq ?? merged.first?.seq
            hasMoreOlder = (merged.count > previousCount) && res.hasMore
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func takeOverChatNatively() async {
        guard !takingOver else { return }
        takingOver = true
        takeoverNote = nil
        defer { takingOver = false }
        do {
            if let updated = try await model.client.codingChatTakeover(chatId: chat.chatId) {
                chat = updated
            }
            takeoverNote = ("Now running natively in OpenAGI (read-only on Paseo).", false)
        } catch let err as DaemonError {
            takeoverNote = (SupervisorFormat.failureNote(err).text, true)
        } catch {
            takeoverNote = (error.localizedDescription, true)
        }
    }

    private func verifyResume() async {
        busy = true
        defer { busy = false }
        do {
            chat = try await model.client.codingVerifyResumable(chatId: chat.chatId)
        } catch {
            errorText = error.localizedDescription
        }
    }

    private var codingReplyBar: some View {
        let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = !trimmed.isEmpty && !sendingReply
        return VStack(alignment: .leading, spacing: 4) {
            if let replyNote {
                Text(replyNote.text)
                    .font(Theme.Typography.caption)
                    .foregroundStyle(replyNote.isError ? Theme.alert : Theme.muted)
                    .padding(.horizontal, 16)
            }
            UnifiedComposerBar(
                focused: replyFocused,
                compact: false,
                hasSettingsPill: false
            ) {
                Image(systemName: "arrow.turn.down.right")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Theme.muted)
                    .accessibilityLabel("To \(chat.title)")
                    .accessibilityIdentifier("coding-chat-reply-recipient")
            } field: {
                TextField("Reply to \(chat.title)…", text: $replyText, axis: .vertical)
                    .focused($replyFocused)
                    .textFieldStyle(.plain)
                    .lineLimit(1...5)
                    .disabled(sendingReply)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 10)
                    .frame(minWidth: 0, maxWidth: .infinity, minHeight: 44)
                    .accessibilityLabel("Reply to coding chat")
            } settingsPill: {
                EmptyView()
            } trailing: {
                UnifiedComposerSendButton(
                    canSend: canSend,
                    isBusy: sendingReply,
                    accessibilityLabel: "Send to coding chat",
                    accessibilityIdentifier: "coding-chat-send-reply"
                ) {
                    Task { await sendCodingReply(trimmed) }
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

    private func sendCodingReply(_ trimmed: String) async {
        guard !trimmed.isEmpty, !sendingReply else { return }
        sendingReply = true
        replyNote = nil
        defer { sendingReply = false }
        do {
            let res = try await model.client.codingReply(chatId: chat.chatId, text: trimmed)
            replyText = ""
            replyNote = (res.statusSummary, false)
            await loadInitialEvents(scrollToBottom: true)
        } catch let err as DaemonError {
            replyNote = (SupervisorFormat.failureNote(err).text, true)
        } catch {
            replyNote = (error.localizedDescription, true)
        }
    }
}

private struct IOSCodingToolCallsView: View {
    let toolCalls: [CodingToolCallSummary]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(toolCalls.enumerated()), id: \.offset) { _, tc in
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(tc.name ?? "Tool")
                            .font(.caption.monospaced().weight(.semibold))
                        if let status = tc.status, !status.isEmpty {
                            Text(status)
                                .font(.caption2)
                                .foregroundStyle(status == "error" ? Color.red : Color.secondary)
                        }
                    }
                    if let args = tc.argumentsPreview, !args.isEmpty {
                        Text(args)
                            .font(.caption.monospaced())
                            .foregroundStyle(Color.secondary)
                            .textSelection(.enabled)
                            .lineLimit(6)
                    }
                    if let out = tc.outputPreview, !out.isEmpty {
                        Text(out)
                            .font(.caption.monospaced())
                            .foregroundStyle(Color.primary)
                            .textSelection(.enabled)
                            .lineLimit(8)
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }
}

struct CodingImportSheet: View {
    @Environment(AppModel.self) private var model
    let onImported: () -> Void

    @State private var includePaseo = true
    @State private var includeConductor = true
    @State private var includeCodex = true
    @State private var includeClaude = true
    @State private var includeAntigravity = true
    @State private var includeOpenCode = true
    @State private var includeArchived = true
    @State private var takeOverPaseoNatively = false
    @State private var importSchedules = true
    @State private var preview: CodingImportPreview? = nil
    @State private var takeoverResult: PaseoTakeoverResponse? = nil
    @State private var audit: PaseoMigrationAudit? = nil
    @State private var loadingAudit = false
    @State private var auditError: String? = nil
    @State private var busy = false
    @State private var errorText: String? = nil

    private var selectedSources: [String] {
        CodingImportSources.selected(
            paseo: includePaseo,
            conductor: includeConductor,
            codex: includeCodex,
            claude: includeClaude,
            antigravity: includeAntigravity,
            opencode: includeOpenCode
        )
    }

    var body: some View {
        Form {
            Section {
                Text("Import copies existing coding history from your hub. Use Supervisor → Sessions to watch live work, with or without importing.")
            }
            Section("Sources (Read-Only, Secrets Stripped)") {
                Toggle("Paseo", isOn: $includePaseo)
                Toggle("Conductor", isOn: $includeConductor)
                Toggle("Codex", isOn: $includeCodex)
                Toggle("Claude Code", isOn: $includeClaude)
                Toggle("Antigravity", isOn: $includeAntigravity)
                Toggle("OpenCode", isOn: $includeOpenCode)
                Toggle("Include Archived", isOn: $includeArchived)
            }

            Section {
                Toggle("Take over Paseo agents natively", isOn: $takeOverPaseoNatively)
                    .accessibilityIdentifier("coding-import-paseo-takeover-toggle")
                Toggle("Import schedules", isOn: $importSchedules)
                    .disabled(!takeOverPaseoNatively)
                    .accessibilityIdentifier("coding-import-schedules-toggle")
                Button {
                    Task { await runTakeoverOnly() }
                } label: {
                    HStack {
                        Label("Take Over Paseo Agents Now", systemImage: "cpu")
                        Spacer()
                        if busy {
                            ProgressView()
                                .controlSize(.small)
                        }
                    }
                }
                .disabled(busy)
                .accessibilityIdentifier("coding-paseo-takeover-now-button")
            } header: {
                Text("Native Paseo Cutover")
            } footer: {
                Text("Read-only on Paseo — nothing is deleted or modified in Paseo. Eligible Paseo sessions are promoted to OpenAGI native execution.")
            }

            if let takeoverResult {
                Section("Takeover Summary") {
                    VStack(alignment: .leading, spacing: 6) {
                        Label(
                            takeoverResult.ok ? "Paseo takeover complete" : "Paseo takeover finished with warnings",
                            systemImage: takeoverResult.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill"
                        )
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(takeoverResult.ok ? Theme.live : Theme.alert)
                        Text(takeoverResult.summaryLine)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)
                }
            }

            if let preview {
                Section("Preview") {
                    Text(CodingWorkspaceProjection.previewSummaryLine(preview))
                        .font(.subheadline)
                    if !preview.privacy.skippedSecretFiles.isEmpty {
                        Text("Skipped secrets: \(preview.privacy.skippedSecretFiles.joined(separator: ", "))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            verifyAuditSection

            if let errorText {
                Section {
                    Text(errorText).foregroundStyle(.red).font(.footnote)
                }
            }

            Section {
                Button("Preview Import") {
                    Task { await runPreview() }
                }
                .disabled(busy || selectedSources.isEmpty)

                Button(takeOverPaseoNatively ? "Import & Take Over Natively" : "Import Selected") {
                    Task { await executeImport() }
                }
                .disabled(busy || selectedSources.isEmpty)
            }
        }
        .navigationTitle("Import Coding History")
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button(takeoverResult != nil ? "Done" : "Close") { onImported() }
            }
        }
        .task {
            await loadAudit()
        }
    }

    private var verifyAuditSection: some View {
        Section {
            if loadingAudit && audit == nil {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("Checking Paseo & OpenAGI migration counts…")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            } else if let audit {
                VStack(alignment: .leading, spacing: 10) {
                    auditMetricRow(
                        title: "Paseo Agents",
                        value: audit.paseo.map { "\($0.totalAgents)" } ?? "—",
                        detail: paseoAuditDetail(audit.paseo)
                    )
                    Divider()
                    auditMetricRow(
                        title: "OpenAGI Imported",
                        value: audit.openagi.map { "\($0.importedFromPaseo)" } ?? "—",
                        detail: openagiImportedDetail(audit.openagi)
                    )
                    Divider()
                    auditMetricRow(
                        title: "Native Direct-Owned",
                        value: audit.openagi.map { "\($0.directOwned)" } ?? "—",
                        detail: openagiOwnershipDetail(audit.openagi)
                    )
                    Divider()
                    auditMetricRow(
                        title: "Suppressed Paseo Duplicates",
                        value: audit.deduplication.map { "\($0.suppressedPaseoRefs)" } ?? "0",
                        detail: audit.deduplication.map { "\($0.activeNativeFleetThreads) active native fleet threads" }
                    )
                    Divider()
                    auditMetricRow(
                        title: "Schedules Imported",
                        value: "\(audit.openagi?.schedulesImported ?? 0)",
                        detail: audit.paseo?.schedulesCount.map { "\($0) found in Paseo" }
                    )

                    if let sample = audit.untransferredSample, !sample.isEmpty {
                        Divider()
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Untransferred sample (\(sample.count))")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            ForEach(sample.prefix(3)) { item in
                                Text("\(item.title ?? item.externalId ?? "Session") · \(item.reason ?? "skipped")")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                }
                .padding(.vertical, 4)
            } else if let auditError {
                Text(auditError)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }

            Button {
                Task { await loadAudit() }
            } label: {
                HStack {
                    Label("Verify Audit", systemImage: "checkmark.shield")
                    Spacer()
                    if loadingAudit {
                        ProgressView()
                            .controlSize(.small)
                    }
                }
            }
            .disabled(loadingAudit)
            .accessibilityIdentifier("coding-verify-audit-button")
        } header: {
            Text("Verify Audit")
        }
    }

    private func auditMetricRow(title: String, value: String, detail: String?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
            Text(value)
                .font(.subheadline.monospacedDigit().weight(.semibold))
        }
    }

    private func paseoAuditDetail(_ paseo: PaseoMigrationAudit.PaseoSummary?) -> String? {
        guard let paseo else { return nil }
        if !paseo.available { return "Paseo not detected on this host" }
        return "\(paseo.activeAgents) active · \(paseo.runningAgents) running · \(paseo.archivedAgents) archived"
    }

    private func openagiImportedDetail(_ openagi: PaseoMigrationAudit.OpenAGISummary?) -> String? {
        guard let openagi else { return nil }
        return "\(openagi.totalChats) total chats · \(openagi.chatsWithMessages) with messages · \(openagi.totalEvents) events"
    }

    private func openagiOwnershipDetail(_ openagi: PaseoMigrationAudit.OpenAGISummary?) -> String? {
        guard let openagi else { return nil }
        return "\(openagi.linkedLive) live linked · \(openagi.historyOnly) history only"
    }

    private func loadAudit() async {
        guard !loadingAudit else { return }
        loadingAudit = true
        auditError = nil
        defer { loadingAudit = false }
        do {
            audit = try await model.client.codingMigrationAudit()
        } catch {
            auditError = error.localizedDescription
        }
    }

    private func runPreview() async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            preview = try await model.client.codingImportPreview(sources: selectedSources, includeArchived: includeArchived)
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func runTakeoverOnly() async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            takeoverResult = try await model.client.codingPaseoTakeover(
                hostNodeId: nil,
                includeSchedules: importSchedules,
                includeArchived: includeArchived
            )
            await loadAudit()
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func executeImport() async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            _ = try await model.client.codingImportRun(sources: selectedSources, includeArchived: includeArchived)
            if takeOverPaseoNatively {
                takeoverResult = try await model.client.codingPaseoTakeover(
                    hostNodeId: nil,
                    includeSchedules: importSchedules,
                    includeArchived: includeArchived
                )
                await loadAudit()
            } else {
                onImported()
            }
        } catch {
            errorText = error.localizedDescription
        }
    }
}
