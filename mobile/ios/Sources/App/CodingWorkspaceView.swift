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
        CodingWorkspaceProjection.filterChats(
            chats,
            projectId: selectedProjectId,
            includeArchived: includeArchived
        )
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
                    ForEach(projects) { project in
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

struct CodingChatDetailView: View {
    @Environment(AppModel.self) private var model
    @State private var chat: CodingChat
    let targetEventId: String?
    @State private var events: [CodingEvent] = []
    @State private var hasMore: Bool = false
    @State private var busy: Bool = false
    @State private var errorText: String? = nil
    @State private var scrollToTargetCounter: Int = 0
    @State private var scrollToBottomCounter: Int = 0
    @State private var replyText: String = ""
    @State private var sendingReply: Bool = false
    @State private var replyNote: (text: String, isError: Bool)? = nil
    @State private var showBrowserTakeover: Bool = false

    init(initialChat: CodingChat, targetEventId: String? = nil) {
        _chat = State(initialValue: initialChat)
        self.targetEventId = targetEventId
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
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

                    if hasMore, let firstSeq = events.first?.seq {
                        Button("Load earlier history") {
                            Task { await loadEvents(beforeSeq: firstSeq) }
                        }
                        .buttonStyle(.bordered)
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
            ToolbarItem(placement: .primaryAction) {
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
                await loadEvents(beforeSeq: nil)
            }
        }
    }

    private func loadEventsContaining(targetEventId: String, maxPages: Int = 25) async {
        await loadEvents(beforeSeq: nil)
        if events.contains(where: { $0.eventId == targetEventId }) {
            scrollToTargetCounter += 1
            return
        }
        var pages = 1
        while pages < maxPages, hasMore, let firstSeq = events.first?.seq {
            let beforeCount = events.count
            await loadEvents(beforeSeq: firstSeq)
            pages += 1
            if events.contains(where: { $0.eventId == targetEventId }) {
                scrollToTargetCounter += 1
                return
            }
            if events.count <= beforeCount { break }
        }
    }

    private func loadEvents(beforeSeq: Int?) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await model.client.codingChatEvents(chatId: chat.chatId, beforeSeq: beforeSeq)
            if beforeSeq != nil {
                let seen = Set(events.map(\.eventId))
                events = res.events.filter { !seen.contains($0.eventId) } + events
            } else {
                events = res.events
            }
            hasMore = res.hasMore
        } catch {
            errorText = error.localizedDescription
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
        return VStack(alignment: .leading, spacing: 6) {
            if let replyNote {
                Text(replyNote.text)
                    .font(Theme.Typography.caption)
                    .foregroundStyle(replyNote.isError ? Theme.alert : Theme.muted)
            }
            Label("To \(chat.title)", systemImage: "arrow.turn.down.right")
                .font(Theme.Typography.caption.weight(.semibold))
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
                .accessibilityIdentifier("coding-chat-reply-recipient")
            HStack(alignment: .bottom, spacing: 6) {
                TextField("Reply to \(chat.title)…", text: $replyText, axis: .vertical)
                    .lineLimit(1...4)
                    .disabled(sendingReply)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .frame(minHeight: 44)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Theme.edge.opacity(0.6), lineWidth: 1))
                    .accessibilityLabel("Reply to coding chat")
                Button {
                    Task { await sendCodingReply(trimmed) }
                } label: {
                    Image(systemName: sendingReply ? "hourglass" : "arrow.up.circle.fill")
                        .font(.title2)
                        .foregroundStyle(trimmed.isEmpty || sendingReply ? Theme.muted : Theme.live)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .disabled(trimmed.isEmpty || sendingReply)
                .accessibilityLabel("Send to coding chat")
                .accessibilityIdentifier("coding-chat-send-reply")
            }
        }
        .padding(.horizontal, Theme.gutter)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial)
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
            await loadEvents(beforeSeq: nil)
            scrollToBottomCounter += 1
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
    @State private var preview: CodingImportPreview? = nil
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
            Section("Sources (Read-Only, Secrets Stripped)") {
                Toggle("Paseo", isOn: $includePaseo)
                Toggle("Conductor", isOn: $includeConductor)
                Toggle("Codex", isOn: $includeCodex)
                Toggle("Claude Code", isOn: $includeClaude)
                Toggle("Antigravity", isOn: $includeAntigravity)
                Toggle("OpenCode", isOn: $includeOpenCode)
                Toggle("Include Archived", isOn: $includeArchived)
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

                Button("Import Selected") {
                    Task { await executeImport() }
                }
                .disabled(busy || selectedSources.isEmpty)
            }
        }
        .navigationTitle("Import Coding History")
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Close") { onImported() }
            }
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

    private func executeImport() async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            _ = try await model.client.codingImportRun(sources: selectedSources, includeArchived: includeArchived)
            onImported()
        } catch {
            errorText = error.localizedDescription
        }
    }
}
