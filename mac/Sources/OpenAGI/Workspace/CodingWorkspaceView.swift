import SupervisorChannelsKit
import SwiftUI

struct CodingWorkspaceView: View {
  @ObservedObject var client: CodingWorkspaceClient
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  @State private var selectedProjectId: String? = nil
  @State private var selectedChatId: String? = nil
  @State private var highlightedChatId: String? = nil
  @State private var highlightedEventId: String? = nil
  @State private var scrollRequestCounter: Int = 0
  @State private var includeArchived: Bool = false
  @State private var searchQuery: String = ""
  @State private var hasSubmittedSearch: Bool = false
  @State private var isSearchInFlight: Bool = false
  @State private var searchRequestId: Int = 0
  @State private var showImportSheet: Bool = false
  @State private var showBrowserTakeover: Bool = false
  @State private var importSources: Set<String> = Set(CodingHarnessCatalog.allSourceIDs)
  @State private var importIncludeArchived: Bool = true
  @State private var replyDraftByChat: [String: String] = [:]
  @State private var replyFeedbackByChat: [String: (text: String, isError: Bool)] = [:]
  @State private var scrollToBottomCounter: Int = 0

  private var visibleChats: [CodingChat] {
    CodingWorkspaceProjection.filterChats(
      client.chats,
      projectId: selectedProjectId,
      includeArchived: includeArchived
    )
  }

  private var isSearching: Bool {
    hasSubmittedSearch && !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var selectedChat: CodingChat? {
    if isSearching, let id = selectedChatId, let found = client.chat(for: id) {
      return found
    }
    guard let id = selectedChatId else { return visibleChats.first }
    return visibleChats.first(where: { $0.chatId == id }) ?? visibleChats.first
  }

  var body: some View {
    HStack(spacing: 0) {
      projectsAndChatsColumn
        .frame(width: 310)
      Divider()
      chatDetailColumn
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .task {
      await client.refresh(projectId: selectedProjectId, includeArchived: includeArchived)
      if let targetChatId = client.requestedChatId {
        selectedChatId = targetChatId
        client.requestedChatId = nil
        _ = await client.fetchChat(chatId: targetChatId)
        await client.loadEvents(chatId: targetChatId)
      }
      reconcileSelection()
    }
    .onChange(of: client.requestedChatId) { _, targetChatId in
      guard let targetChatId else { return }
      selectedChatId = targetChatId
      client.requestedChatId = nil
      Task {
        _ = await client.fetchChat(chatId: targetChatId)
        await client.loadEvents(chatId: targetChatId)
      }
    }
    .onChange(of: selectedProjectId) { _, newProjectId in
      let activeSearch = isSearching
      let trimmedQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
      let archivedFlag = includeArchived
      var reqId: Int? = nil
      if activeSearch && !trimmedQuery.isEmpty {
        searchRequestId += 1
        reqId = searchRequestId
        isSearchInFlight = true
      }
      Task {
        await client.loadChats(projectId: newProjectId, includeArchived: archivedFlag)
        guard selectedProjectId == newProjectId && includeArchived == archivedFlag else {
          if let reqId, searchRequestId == reqId { isSearchInFlight = false }
          return
        }
        if activeSearch && !trimmedQuery.isEmpty {
          let currentQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
          if isSearching && includeArchived == archivedFlag && currentQuery == trimmedQuery {
            await client.search(query: trimmedQuery, projectId: newProjectId, includeArchived: archivedFlag)
          }
          if let reqId, searchRequestId == reqId {
            isSearchInFlight = false
          }
        }
        if selectedProjectId == newProjectId && includeArchived == archivedFlag {
          reconcileSelection()
        }
      }
    }
    .onChange(of: includeArchived) { _, newIncludeArchived in
      let activeSearch = isSearching
      let trimmedQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
      let projectId = selectedProjectId
      var reqId: Int? = nil
      if activeSearch && !trimmedQuery.isEmpty {
        searchRequestId += 1
        reqId = searchRequestId
        isSearchInFlight = true
      }
      Task {
        await client.loadChats(projectId: projectId, includeArchived: newIncludeArchived)
        guard includeArchived == newIncludeArchived && selectedProjectId == projectId else {
          if let reqId, searchRequestId == reqId { isSearchInFlight = false }
          return
        }
        if activeSearch && !trimmedQuery.isEmpty {
          let currentQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
          if isSearching && includeArchived == newIncludeArchived && currentQuery == trimmedQuery {
            await client.search(query: trimmedQuery, projectId: projectId, includeArchived: newIncludeArchived)
          }
          if let reqId, searchRequestId == reqId {
            isSearchInFlight = false
          }
        }
        if includeArchived == newIncludeArchived && selectedProjectId == projectId {
          reconcileSelection()
        }
      }
    }
    .onChange(of: searchQuery) { _, newValue in
      if newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        searchRequestId += 1
        hasSubmittedSearch = false
        isSearchInFlight = false
        client.searchHits = []
        highlightedChatId = nil
        highlightedEventId = nil
        reconcileSelection()
      }
    }
    .sheet(isPresented: $showImportSheet) {
      WorkspaceImportMigrationSheet(client: client, onClose: { showImportSheet = false })
    }
    .sheet(isPresented: $showBrowserTakeover) {
      CodingBrowserTakeoverView(
        chatId: selectedChat?.chatId,
        projectId: selectedChat?.projectId ?? selectedProjectId,
        onClose: { showBrowserTakeover = false }
      )
    }
  }

  private func reconcileSelection() {
    if let id = selectedChatId, visibleChats.contains(where: { $0.chatId == id }) {
      return
    }
    selectedChatId = visibleChats.first?.chatId
  }

  private var projectsAndChatsColumn: some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        TextField("Search coding chats & history…", text: $searchQuery)
          .textFieldStyle(.roundedBorder)
          .onSubmit {
            let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
              searchRequestId += 1
              hasSubmittedSearch = false
              isSearchInFlight = false
              client.searchHits = []
              highlightedChatId = nil
              highlightedEventId = nil
              reconcileSelection()
              return
            }
            searchRequestId += 1
            let reqId = searchRequestId
            hasSubmittedSearch = true
            isSearchInFlight = true
            let archivedFlag = includeArchived
            let projectId = selectedProjectId
            Task {
              await client.search(query: trimmed, projectId: projectId, includeArchived: archivedFlag)
              if searchRequestId == reqId {
                isSearchInFlight = false
              }
            }
          }
        WorkspaceActionButton(prominent: false, small: true) {
          showImportSheet = true
        } label: {
          Label("Import", systemImage: "square.and.arrow.down")
        }
        .help("1-click import from Paseo, Codex, Claude Code, Conductor, Antigravity, and OpenCode")
      }
      .padding(10)

      HStack {
        Picker("Project", selection: $selectedProjectId) {
          Text("All Projects").tag(String?.none)
          ForEach(client.projects) { project in
            Text("\(project.name) (\(project.stats.active))").tag(Optional(project.projectId))
          }
        }
        .labelsHidden()
        Spacer()
        Toggle("Archived", isOn: $includeArchived)
          .toggleStyle(.checkbox)
          .font(.caption)
      }
      .padding(.horizontal, 10)
      .padding(.bottom, 8)

      Divider()

      if let err = client.errorMessage, !err.isEmpty {
        Text(err)
          .font(.caption)
          .foregroundStyle(Color.red)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(Color.red.opacity(0.08))
      }

      if isSearching {
        if isSearchInFlight {
          VStack(spacing: 8) {
            ProgressView("Searching…")
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if client.searchHits.isEmpty {
          VStack(spacing: 8) {
            Text("No matches found.")
              .font(.subheadline)
              .foregroundStyle(.secondary)
            Button("Clear Search") {
              searchRequestId += 1
              searchQuery = ""
              hasSubmittedSearch = false
              isSearchInFlight = false
              client.searchHits = []
              highlightedChatId = nil
              highlightedEventId = nil
              reconcileSelection()
            }
            .buttonStyle(.link)
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          List(client.searchHits) { hit in
            Button {
              selectedChatId = hit.chatId
              highlightedChatId = hit.chatId
              highlightedEventId = hit.eventId == "meta:\(hit.chatId)" ? nil : hit.eventId
              if client.chat(for: hit.chatId) == nil {
                Task {
                  _ = await client.fetchChat(chatId: hit.chatId)
                }
              }
            } label: {
              VStack(alignment: .leading, spacing: 3) {
                HStack {
                  Text(hit.role.capitalized)
                    .font(.caption.weight(.semibold))
                  Spacer()
                  Text(hit.sourceKind)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                }
                Text(hit.snippet.replacingOccurrences(of: "<mark>", with: "").replacingOccurrences(of: "</mark>", with: ""))
                  .font(.caption)
                  .lineLimit(2)
              }
              .padding(.vertical, 2)
            }
            .buttonStyle(.plain)
          }
        }
      } else {
        List(visibleChats, selection: $selectedChatId) { chat in
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
              Image(systemName: chat.executionState.symbolName)
                .font(.caption)
                .foregroundStyle(chat.executionState == .historyOnly ? Color.secondary : Color.blue)
              Text(chat.title)
                .font(.subheadline.weight(.medium))
                .lineLimit(1)
            }
            HStack(spacing: 6) {
              Text(chat.runnerDisplayLabel)
                .font(.caption2)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(Color.secondary.opacity(0.14), in: Capsule())
              Text(chat.hostNodeId)
                .font(.caption2)
                .foregroundStyle(.secondary)
              if let branch = chat.branch, !branch.isEmpty {
                Text(branch)
                  .font(.caption2)
                  .foregroundStyle(.secondary)
                  .lineLimit(1)
              }
            }
            if !chat.lastMessagePreview.isEmpty {
              Text(chat.lastMessagePreview)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)
            }
          }
          .padding(.vertical, 3)
          .tag(chat.chatId)
        }
        .onChange(of: selectedChatId) { _, newId in
          if !isSearching {
            highlightedChatId = nil
            highlightedEventId = nil
            if let newId {
              Task { await client.loadEvents(chatId: newId) }
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private var chatDetailColumn: some View {
    if let chat = selectedChat {
      VStack(spacing: 0) {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text(chat.title)
              .font(.headline)
            HStack(spacing: 8) {
              Label(chat.executionState.badgeLabel, systemImage: chat.executionState.symbolName)
                .font(.caption)
              Text("· \(chat.runnerDisplayLabel) · \(chat.hostNodeId)")
                .font(.caption)
                .foregroundStyle(.secondary)
              if !chat.prRefs.isEmpty {
                Text("· \(chat.prRefs.joined(separator: ", "))")
                  .font(.caption)
                  .foregroundStyle(.blue)
              }
            }
          }
          Spacer()
          if chat.executionState == .linkedLive {
            let takingOver = client.takingOverChatIds.contains(chat.chatId)
            WorkspaceActionButton(prominent: true, small: true) {
              Task {
                let ok = await client.takeoverChat(chat.chatId)
                if ok {
                  await FleetConsumer.shared.refresh()
                }
              }
            } label: {
              if takingOver {
                HStack(spacing: 5) {
                  ProgressView().controlSize(.mini)
                  Text("Taking Over…")
                }
              } else {
                Label("Take Over Natively", systemImage: "bolt.shield")
              }
            }
            .disabled(takingOver)
            .help("Promote this linked Paseo session to native OpenAGI direct ownership")
          }
          WorkspaceActionButton(small: true) {
            showImportSheet = true
          } label: {
            Label("Import / Migrate", systemImage: "square.and.arrow.down")
          }
          .help("Import chats from Paseo, Codex, Claude Code, Conductor, Antigravity, or OpenCode")
          Button {
            showBrowserTakeover = true
          } label: {
            Label("Browser", systemImage: "safari")
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          .help("Open live browser preview, takeover & Private Login Mode")
          if chat.provenance.count > 1 {
            Text("\(chat.provenance.count) sources merged")
              .font(.caption2)
              .padding(.horizontal, 6)
              .padding(.vertical, 3)
              .background(Color.green.opacity(0.14), in: Capsule())
          }
        }
        .padding(12)

        CodingLiveStatusBar(chat: chat, events: client.eventsByChat[chat.chatId] ?? [])

        if let banner = chat.historyOnlyBannerMessage {
          HStack(spacing: 10) {
            Image(systemName: "clock.arrow.circlepath")
              .foregroundStyle(.orange)
            Text(banner)
              .font(.caption)
            Spacer()
            Button("Verify Resume") {
              Task { await client.verifyResumable(chatId: chat.chatId) }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
          }
          .padding(10)
          .background(Color.orange.opacity(0.10))
        }

        Divider()

        ScrollViewReader { proxy in
          ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
              let events = client.eventsByChat[chat.chatId] ?? []
              if client.hasMoreEventsByChat[chat.chatId] == true {
                let isLoadingOlder = client.loadingOlderEvents.contains(chat.chatId)
                HStack {
                  Spacer(minLength: 0)
                  Button {
                    Task { await client.loadOlderEvents(chatId: chat.chatId) }
                  } label: {
                    HStack(spacing: 6) {
                      if isLoadingOlder {
                        ProgressView().controlSize(.mini)
                        Text("Loading earlier messages…")
                      } else {
                        Image(systemName: "clock.arrow.circlepath")
                          .font(.system(size: 11, weight: .medium))
                        Text("Load earlier messages")
                        if chat.eventCount > events.count {
                          Text("(\(events.count) of \(chat.eventCount))")
                            .foregroundStyle(appearance.muted)
                        }
                      }
                    }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(appearance.inkSecondary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(appearance.surface, in: Capsule())
                    .overlay(Capsule().strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
                  }
                  .buttonStyle(.plain)
                  .disabled(isLoadingOlder)
                  Spacer(minLength: 0)
                }
                .padding(.bottom, 4)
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
                    if let ts = ev.ts {
                      Text(ts)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                  }
                  Text(ev.text)
                    .font(.body)
                    .textSelection(.enabled)
                  if let toolCalls = ev.toolCalls, !toolCalls.isEmpty {
                    MacCodingToolCallsView(toolCalls: toolCalls)
                  }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.secondary.opacity(ev.role == "user" ? 0.10 : 0.05), in: RoundedRectangle(cornerRadius: 8))
                .overlay(
                  RoundedRectangle(cornerRadius: 8)
                    .stroke(
                      (highlightedChatId == chat.chatId && ev.eventId == highlightedEventId) ? Color.accentColor : Color.clear,
                      lineWidth: 2
                    )
                )
                .id(ev.eventId)
              }
              Color.clear
                .frame(height: 1)
                .id("coding-chat-bottom-\(chat.chatId)")
            }
            .padding(12)
          }
          .onChange(of: scrollRequestCounter) { _, _ in
            if let targetId = highlightedEventId, highlightedChatId == chat.chatId {
              withAnimation {
                proxy.scrollTo(targetId, anchor: .center)
              }
            }
          }
          .onChange(of: scrollToBottomCounter) { _, _ in
            withAnimation {
              proxy.scrollTo("coding-chat-bottom-\(chat.chatId)", anchor: .bottom)
            }
          }
        }

        if chat.executionState.canAcceptDirectReply {
          Divider()
          codingReplyComposer(for: chat)
        }
      }
      .task(id: "\(chat.chatId):\(highlightedChatId == chat.chatId ? (highlightedEventId ?? "") : "")") {
        if let targetId = highlightedEventId, highlightedChatId == chat.chatId {
          let loaded = await client.loadEventsContaining(chatId: chat.chatId, targetEventId: targetId)
          if loaded && selectedChatId == chat.chatId && highlightedChatId == chat.chatId && highlightedEventId == targetId {
            scrollRequestCounter += 1
          }
        } else {
          await client.loadEvents(chatId: chat.chatId)
        }

        // Paseo remains the trigger/source owner. Polling only reads the
        // linked chat and event tail so the user can see live progress and
        // tool activity without taking over or replaying a request.
        while !Task.isCancelled {
          guard let current = client.chat(for: chat.chatId) else { break }
          let status = current.status.lowercased()
          let live = current.executionState == .linkedLive
            || ["running", "busy", "initializing", "waiting"].contains(status)
          guard live else { break }
          try? await Task.sleep(for: .seconds(2))
          if Task.isCancelled { break }
          let refreshed = await client.refreshChat(chatId: chat.chatId)
          if refreshed == nil { break }
        }
      }
    } else {
      VStack(spacing: 12) {
        Image(systemName: "folder.badge.gearshape")
          .font(.largeTitle)
          .foregroundStyle(.secondary)
        Text("No Coding Chats Yet")
          .font(.headline)
        Text("Import history from Paseo, Codex, Claude Code, Conductor, Antigravity, or OpenCode to browse projects and search transcripts here.")
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
          .frame(maxWidth: 360)
        WorkspaceActionButton(prominent: true, small: false) {
          showImportSheet = true
        } label: {
          Label("1-Click Import / Migrate…", systemImage: "square.and.arrow.down")
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private func codingReplyComposer(for chat: CodingChat) -> some View {
    let draft = Binding<String>(
      get: { replyDraftByChat[chat.chatId] ?? "" },
      set: { replyDraftByChat[chat.chatId] = $0 }
    )
    let isSending = client.sendingReplyChatIds.contains(chat.chatId)
    let trimmed = draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)

    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Label("To \(chat.title)", systemImage: "arrow.turn.down.right")
          .font(.caption.weight(.semibold))
          .foregroundStyle(.secondary)
          .lineLimit(1)
        Spacer()
        Text(chat.runnerDisplayLabel)
          .font(.caption2)
          .foregroundStyle(.secondary)
      }
      if let note = replyFeedbackByChat[chat.chatId] {
        Text(note.text)
          .font(.caption)
          .foregroundStyle(note.isError ? Color.red : Color.secondary)
      }
      HStack(alignment: .bottom, spacing: 8) {
        TextField("Reply to \(chat.title)…", text: draft, axis: .vertical)
          .shiftReturnInsertsNewline()
          .textFieldStyle(.roundedBorder)
          .lineLimit(1...4)
          .disabled(isSending)
          .onSubmit {
            submitCodingReply(for: chat)
          }
        Button {
          submitCodingReply(for: chat)
        } label: {
          if isSending {
            ProgressView().controlSize(.small)
          } else {
            Label("Send", systemImage: "arrow.up.circle.fill")
              .labelStyle(.iconOnly)
              .font(.title3)
          }
        }
        .buttonStyle(.plain)
        .disabled(trimmed.isEmpty || isSending)
        .help("Send reply to \(chat.title)")
      }
    }
    .padding(10)
    .background(Color.secondary.opacity(0.04))
  }

  private func submitCodingReply(for chat: CodingChat) {
    let raw = (replyDraftByChat[chat.chatId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty, !client.sendingReplyChatIds.contains(chat.chatId) else { return }
    replyFeedbackByChat[chat.chatId] = nil
    Task {
      let result = await client.sendReply(chatId: chat.chatId, text: raw)
      replyFeedbackByChat[chat.chatId] = (result.message, !result.ok)
      if result.ok {
        replyDraftByChat[chat.chatId] = ""
        if selectedChatId == chat.chatId {
          scrollToBottomCounter += 1
        }
      }
    }
  }

}

private struct CodingLiveStatusBar: View {
  let chat: CodingChat
  let events: [CodingEvent]

  private var isLive: Bool {
    chat.executionState == .linkedLive
      || ["running", "busy", "initializing", "waiting"].contains(chat.status.lowercased())
  }

  private var lastActivity: Date? {
    guard let raw = events.last?.ts ?? chat.updatedAt else { return nil }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.date(from: raw) ?? ISO8601DateFormatter().date(from: raw)
  }

  private var lastTool: CodingToolCallSummary? {
    events.reversed().compactMap { $0.toolCalls?.last }.first
  }

  var body: some View {
    HStack(spacing: 10) {
      Label(isLive ? "Live" : chat.status.capitalized, systemImage: isLive ? "dot.radiowaves.left.and.right" : "circle")
        .font(.caption.weight(.semibold))
        .foregroundStyle(isLive ? Color.green : Color.secondary)
      if let provider = chat.provider, !provider.isEmpty {
        Text(provider.capitalized)
          .font(.caption2)
          .foregroundStyle(.secondary)
      }
      if let model = chat.model, !model.isEmpty {
        Text(model)
          .font(.caption2.monospaced())
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      if isLive, let lastActivity {
        Text(lastActivity, style: .timer)
          .font(.caption2.monospacedDigit())
          .foregroundStyle(.secondary)
          .help("Time since the latest live activity")
      } else if let lastActivity {
        HStack(spacing: 3) {
          Text("Last activity")
          Text(lastActivity, style: .relative)
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
      }
      if let lastTool, let name = lastTool.name, !name.isEmpty {
        Label("Tool: \(name)", systemImage: "terminal")
          .font(.caption2)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      Spacer(minLength: 0)
      if chat.executionState == .linkedLive {
        Text("Paseo source")
          .font(.caption2)
          .foregroundStyle(.orange)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .background(Color.secondary.opacity(0.06))
  }
}

private struct MacCodingToolCallsView: View {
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
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
      }
    }
  }
}
