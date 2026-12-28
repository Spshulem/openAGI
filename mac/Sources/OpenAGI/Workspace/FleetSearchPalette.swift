import AppKit
import SwiftUI

/// The Command-K palette's live state: the query, the merged results and
/// the keyboard selection. Local matches (projects, listed threads) show at
/// once; the hub's content search follows, debounced.
@MainActor
final class FleetSearchPaletteModel: ObservableObject {
  @Published var query = "" {
    didSet { if query != oldValue { queryChanged() } }
  }
  /// Instant local filter (`simple`) vs full hub/FTS5 transcript search (`deep`).
  @Published var searchMode: FleetSearchMode = .deep {
    didSet { if searchMode != oldValue { modeChanged() } }
  }
  @Published private(set) var keys = FleetSearchPaletteState()
  @Published private(set) var results: [FleetSearchResult] = []
  /// A content search is on its way.
  @Published private(set) var searching = false
  /// Why content matches are missing (an older or unreachable hub).
  @Published private(set) var note: String? = nil
  /// Bumped to put the cursor in the search field.
  @Published private(set) var focusToken = 0
  /// Kept current by the view; Command-K closes a focused palette.
  var fieldFocused = false

  private var projects: [FleetSearchProjectCandidate] = []
  private var threads: [FleetSearchThreadCandidate] = []
  private var quickActions: [FleetSearchQuickAction] = []
  private var projectOf: (FleetSearchHit) -> String? = { $0.project ?? $0.workspace }
  private var hits: [FleetSearchHit] = []
  /// The server query `hits` answer; other queries ignore them.
  private var hitsQuery: String? = nil
  private var pending: Task<Void, Never>?
  private let searcher: @MainActor (String) async -> FleetSearchOutcome
  private let debounceNanoseconds: UInt64

  @Published private(set) var keyboardScrollTargetID: String? = nil
  init(searcher: @escaping @MainActor (String) async -> FleetSearchOutcome = { await FleetConsumer.shared.deepSearch(query: $0) },
       debounceNanoseconds: UInt64 = 220_000_000) {
    self.searcher = searcher
    self.debounceNanoseconds = debounceNanoseconds
  }

  var isOpen: Bool { keys.isOpen }
  var selectedID: String? { keys.selectedID }

  /// What the workspace lists now: its sidebar projects, threads, and quick actions.
  func setCandidates(projects: [FleetSearchProjectCandidate], threads: [FleetSearchThreadCandidate],
                     quickActions: [FleetSearchQuickAction] = [],
                     projectOf: @escaping (FleetSearchHit) -> String?) {
    self.projects = projects
    self.threads = threads
    self.quickActions = quickActions
    self.projectOf = projectOf
    recompute(resetSelection: false)
  }

  /// One key, through the state machine; open and close reset the palette.
  @discardableResult
  func handle(_ key: FleetSearchPaletteState.Key) -> FleetSearchPaletteState.Action {
    let action = keys.handle(key)
    switch action {
    case .open:
      query = ""
      hits = []
      hitsQuery = nil
      note = nil
      recompute(resetSelection: true)
      keyboardScrollTargetID = keys.selectedID
      focusToken &+= 1
    case .focusField:
      focusToken &+= 1
    case .close, .activate:
      cancelSearch()
    case .nothing:
      if key == .up || key == .down {
        keyboardScrollTargetID = keys.selectedID
      }
      break
    }
    return action
  }

  func focusField() { focusToken &+= 1 }

  func select(_ id: String) {
    keys.select(id)
    keyboardScrollTargetID = id
  }

  /// Mouse hover updates visual selection without triggering ScrollViewReader.scrollTo
  /// (which otherwise fights manual trackpad scrolling).
  func hover(_ id: String) {
    keys.select(id)
  }

  func dismiss() {
    keys.dismiss()
    cancelSearch()
  }

  func destination(for id: String) -> FleetSearchDestination? {
    results.first { $0.id == id }?.destination
  }

  /// The hub's answer for `serverQuery`; dropped when the query moved on or
  /// the user switched to Simple local-only search.
  func receive(_ outcome: FleetSearchOutcome, for serverQuery: String) {
    guard searchMode == .deep, FleetSearchQuery.serverQuery(query) == serverQuery else { return }
    searching = false
    switch outcome {
    case let .hits(found, partial):
      hits = found
      hitsQuery = serverQuery
      note = partial ? "Some computers didn't answer; their chats may be missing." : nil
    case let .unavailable(why):
      hits = []
      hitsQuery = serverQuery
      note = why
    }
    recompute(resetSelection: false)
  }

  private func modeChanged() {
    cancelSearch()
    if searchMode == .simple {
      note = nil
      recompute(resetSelection: false)
    } else {
      queryChanged()
    }
  }

  private func queryChanged() {
    recompute(resetSelection: true)
    cancelSearch()
    guard searchMode == .deep, let words = FleetSearchQuery.serverQuery(query) else {
      note = nil
      return
    }
    searching = true
    let delay = debounceNanoseconds
    pending = Task { [weak self] in
      if delay > 0 { try? await Task.sleep(nanoseconds: delay) }
      guard !Task.isCancelled, let self else { return }
      let outcome = await self.searcher(words)
      guard !Task.isCancelled else { return }
      self.receive(outcome, for: words)
    }
  }

  private func cancelSearch() {
    pending?.cancel()
    pending = nil
    searching = false
  }

  private func recompute(resetSelection: Bool) {
    let current = FleetSearchQuery.serverQuery(query)
    let usable = (searchMode == .deep && current != nil && current == hitsQuery) ? hits : []
    results = FleetSearchRanking.results(
      query: query,
      projects: projects,
      threads: threads,
      hits: usable,
      actions: quickActions,
      projectOf: projectOf
    )
    keys.setResults(results.map(\.id), resetSelection: resetSelection)
  }
}

extension SupervisorWorkspaceNavigation {
  /// Opens a search result directly in the workspace: a project switches to its
  /// sidebar channel; an agent thread navigates straight to the full agent chat
  /// canvas (`.agentChat(key)`) and immediately starts loading its transcript.
  func open(_ destination: FleetSearchDestination, fleet: FleetConsumer = .shared) {
    switch destination {
    case let .project(name):
      selectedChannel = .project(name)
    case let .thread(key):
      let isHistoryOnlyCoding = key.hasPrefix("coding:") && {
        let chatId = String(key.dropFirst("coding:".count))
        if fleet.thread(key) != nil || fleet.details[key] != nil { return false }
        if fleet.hierarchyProjects.contains(where: { proj in
          proj.themes.contains { $0.sessions.contains { $0.key == key } }
        }) { return false }
        if let chat = CodingWorkspaceClient.shared.chat(for: chatId) {
          return chat.executionState == .historyOnly
        }
        return false
      }()
      if isHistoryOnlyCoding {
        let chatId = String(key.dropFirst("coding:".count))
        CodingWorkspaceClient.shared.requestedChatId = chatId
        selectedChannel = .codingWorkspace
      } else {
        fleet.keepThread(key)
        selectedChannel = .agentChat(key)
        Task { await fleet.loadDetail(key) }
      }
    case let .action(action):
      switch action {
      case .runOnboarding:
        requestedQuickAction = .runOnboarding
      case .importHistory:
        requestedQuickAction = .importHistory
      case .openHosts:
        selectedChannel = .hosts
      case .openSchedules:
        selectedChannel = .schedules
      }
    }
  }
}

/// Arrow keys, Return and Escape for the open palette, ahead of the list
/// behind it (Needs You's own arrow keys). Only in its own window, and
/// never while an input method is composing.
@MainActor
final class FleetSearchKeyMonitor {
  private var monitor: Any?
  /// The workspace window the palette is in; keys elsewhere pass through.
  weak var window: NSWindow?

  func install(_ handler: @escaping @MainActor (NSEvent) -> NSEvent?) {
    guard monitor == nil else { return }
    monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
      MainActor.assumeIsolated { handler(event) }
    }
  }

  func remove() {
    if let monitor { NSEvent.removeMonitor(monitor) }
    monitor = nil
  }

  /// Returns true when the key event is an unmodified Command-K (`⌘K`).
  static func isCommandK(modifiers: NSEvent.ModifierFlags, characters: String?) -> Bool {
    let mods = modifiers.intersection([.command, .option, .control, .shift])
    return mods == .command && characters?.lowercased() == "k"
  }

  /// The palette key for a key-down, or nil to let it through.
  /// `⌘K` is intercepted regardless of `isOpen` so pressing it while closed
  /// opens the palette immediately; arrows, Return and Escape only apply when open.
  static func key(
    keyCode: UInt16,
    modifiers: NSEvent.ModifierFlags,
    characters: String?,
    isOpen: Bool = true,
    fieldFocused: Bool = false
  ) -> FleetSearchPaletteState.Key? {
    if isCommandK(modifiers: modifiers, characters: characters) {
      return .commandK(fieldFocused: fieldFocused)
    }
    guard isOpen else { return nil }
    let mods = modifiers.intersection([.command, .option, .control, .shift])
    if mods == .control {
      switch characters?.lowercased() {
      case "n": return .down
      case "p": return .up
      default: return nil
      }
    }
    guard mods.isEmpty else { return nil }
    switch keyCode {
    case 125: return .down
    case 126: return .up
    case 36, 76: return .enter
    case 53: return .escape
    default: return nil
    }
  }
}

/// The palette over the workspace: a search field, the results grouped
/// into Projects and Threads, and a key legend. Nothing when closed.
struct FleetSearchPaletteHost: View {
  @ObservedObject var model: FleetSearchPaletteModel
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared
  let window: NSWindow?
  /// The workspace's projects, threads, and quick actions, read when the palette opens and
  /// when the scan changes.
  let candidates: () -> (projects: [FleetSearchProjectCandidate], threads: [FleetSearchThreadCandidate], quickActions: [FleetSearchQuickAction], projectOf: (FleetSearchHit) -> String?)
  let onOpen: (FleetSearchDestination) -> Void

  @FocusState private var fieldFocused: Bool
  @State private var keyMonitor = FleetSearchKeyMonitor()

  var body: some View {
    ZStack(alignment: .top) {
      Color.clear.allowsHitTesting(false)
      if model.isOpen {
        Color.black.opacity(0.55)
          .ignoresSafeArea()
          .contentShape(Rectangle())
          .onTapGesture { model.dismiss() }
          .accessibilityHidden(true)
        card
          .padding(.top, 76)
          .transition(.opacity)
      }
    }
    .onAppear {
      keyMonitor.window = window
      installKeys()
    }
    .onChange(of: model.isOpen, initial: true) { _, open in
      if open {
        loadCandidates()
        focusSoon()
      } else {
        fieldFocused = false
      }
    }
    .onChange(of: window, initial: true) { _, next in keyMonitor.window = next }
    .onChange(of: model.focusToken) { _, _ in focusSoon() }
    .onChange(of: fieldFocused) { _, focused in model.fieldFocused = focused }
    .onChange(of: fleet.threads) { _, _ in if model.isOpen { loadCandidates() } }
    .onChange(of: fleet.hierarchyProjects) { _, _ in if model.isOpen { loadCandidates() } }
    .onDisappear { keyMonitor.remove() }
  }

  private var card: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Image(systemName: "magnifyingglass")
          .font(.system(size: 14, weight: .regular))
          .foregroundStyle(appearance.muted)
        TextField(
          model.searchMode == .deep ? "Search projects, chats & transcripts…" : "Quick filter projects & threads…",
          text: $model.query
        )
          .textFieldStyle(.plain)
          .font(.system(size: 14))
          .foregroundStyle(appearance.ink)
          .focused($fieldFocused)
          .onSubmit {
            if let id = model.selectedID ?? model.results.first?.id {
              activate(id)
            }
          }
          .accessibilityLabel("Search projects, chats and agent threads")
        if model.searching {
          ProgressView().controlSize(.small)
        }
        HStack(spacing: 2) {
          ForEach(FleetSearchMode.allCases, id: \.self) { mode in
            let active = model.searchMode == mode
            Button {
              model.searchMode = mode
            } label: {
              Text(mode.label)
                .font(.system(size: 11, weight: .medium))
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(active ? appearance.surfaceActive : Color.clear, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                .foregroundStyle(active ? appearance.ink : appearance.muted)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(2)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
        .help("Simple filters local projects & sessions instantly; Deep Search queries hub FTS5 transcripts")
        Text("\u{2318}K")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(appearance.muted)
          .padding(.horizontal, 5)
          .padding(.vertical, 2)
          .background(appearance.surface, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
      }
      .padding(.horizontal, WorkspaceTheme.Spacing.x4)
      .padding(.vertical, 12)

      Rectangle().fill(appearance.edge).frame(height: 0.5)
      resultList
      Rectangle().fill(appearance.edge).frame(height: 0.5)
      footer
    }
    .frame(width: 600)
    .background(appearance.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(appearance.edgeStrong, lineWidth: 1)
    )
    .shadow(color: .black.opacity(0.65), radius: 32, y: 14)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Search")
  }

  @ViewBuilder
  private var resultList: some View {
    if model.results.isEmpty {
      VStack(spacing: 6) {
        Text(model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
             ? "No projects or threads yet."
             : (model.searching ? "Searching chats\u{2026}" : "No project, chat or thread matches."))
          .font(.callout)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      .frame(maxWidth: .infinity, minHeight: 90)
    } else {
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 2) {
            ForEach(Array(model.results.enumerated()), id: \.element.id) { index, result in
              if index == 0 || model.results[index - 1].section != result.section {
                Text(result.section.rawValue.uppercased())
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(WorkspaceTheme.muted)
                  .padding(.horizontal, WorkspaceTheme.Spacing.x3)
                  .padding(.top, index == 0 ? 4 : 10)
                  .padding(.bottom, 2)
              }
              FleetSearchResultRow(result: result, selected: model.selectedID == result.id)
                .id(result.id)
                .contentShape(Rectangle())
                .onHover { inside in
                  if inside, !WorkspaceScrollActivity.isLiveScrolling {
                    model.hover(result.id)
                  }
                }
                .onTapGesture { activate(result.id) }
            }
          }
          .padding(WorkspaceTheme.Spacing.x2)
        }
        .frame(maxHeight: 420)
        .onChange(of: model.keyboardScrollTargetID) { _, id in
          if let id { proxy.scrollTo(id) }
        }
      }
    }
  }

  private var footer: some View {
    HStack(spacing: 14) {
      legend("\u{2191}\u{2193}", "move")
      legend("\u{21A9}", "open")
      legend("esc", "close")
      Spacer()
      if let note = model.note {
        Text(note)
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.caution)
          .lineLimit(1)
          .truncationMode(.tail)
      } else if model.searching {
        Text("Deep searching transcripts\u{2026}")
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.muted)
      } else if model.searchMode == .simple {
        Text("Local filter only")
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.muted)
      }
    }
    .padding(.horizontal, WorkspaceTheme.Spacing.x4)
    .padding(.vertical, 8)
  }

  private func legend(_ key: String, _ label: String) -> some View {
    HStack(spacing: 4) {
      Text(key)
        .font(.caption2.monospaced().weight(.semibold))
        .padding(.horizontal, 4)
        .padding(.vertical, 1)
        .background(WorkspaceTheme.surfaceFill, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
      Text(label)
        .font(.caption2)
    }
    .foregroundStyle(WorkspaceTheme.muted)
  }

  private func loadCandidates() {
    let c = candidates()
    model.setCandidates(projects: c.projects, threads: c.threads, quickActions: c.quickActions, projectOf: c.projectOf)
  }

  private func focusSoon() {
    // After the field is in the window: a focus set in the same update as
    // the insertion is dropped.
    DispatchQueue.main.async { fieldFocused = true }
  }

  private func activate(_ id: String) {
    guard model.isOpen, let destination = model.destination(for: id) else { return }
    model.dismiss()
    onOpen(destination)
  }

  private func installKeys() {
    let model = self.model
    let monitor = keyMonitor
    let open = self.onOpen
    let refreshCandidates = self.candidates
    keyMonitor.install { event in
      let matchesWindow: Bool
      if let window = monitor.window {
        matchesWindow = event.window === window
      } else {
        matchesWindow = event.window?.isKeyWindow == true
      }
      guard matchesWindow else { return event }
      let isCmdK = FleetSearchKeyMonitor.isCommandK(
        modifiers: event.modifierFlags,
        characters: event.charactersIgnoringModifiers
      )
      if !isCmdK {
        guard model.isOpen else { return event }
        if let editor = event.window?.firstResponder as? NSTextView, editor.hasMarkedText() { return event }
      }
      guard let key = FleetSearchKeyMonitor.key(
        keyCode: event.keyCode,
        modifiers: event.modifierFlags,
        characters: event.charactersIgnoringModifiers,
        isOpen: model.isOpen,
        fieldFocused: model.fieldFocused
      ) else { return event }
      if isCmdK && !model.isOpen {
        let c = refreshCandidates()
        model.setCandidates(projects: c.projects, threads: c.threads, quickActions: c.quickActions, projectOf: c.projectOf)
      }
      if case let .activate(id) = model.handle(key), let destination = model.destination(for: id) {
        open(destination)
      }
      return nil
    }
  }
}

/// One result: what it is, where it lives, and (for a content match) the
/// line that matched.
struct FleetSearchResultRow: View {
  let result: FleetSearchResult
  let selected: Bool

  private var rowSymbolName: String {
    switch result.destination {
    case .project: return "number"
    case .thread: return "bubble.left.and.text.bubble.right"
    case let .action(action): return action.symbolName
    }
  }

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: rowSymbolName)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(selected ? WorkspaceTheme.live : WorkspaceTheme.muted)
        .frame(width: 18, height: 18)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(result.title)
            .font(.body.weight(.medium))
            .foregroundStyle(WorkspaceTheme.ink)
            .lineLimit(1)
          if let activity = result.activity {
            Text(activity.label)
              .font(.caption2.weight(.semibold))
              .padding(.horizontal, 6)
              .padding(.vertical, 1)
              .background(tint(activity).opacity(0.14), in: Capsule())
              .foregroundStyle(tint(activity))
          }
          Spacer(minLength: 0)
        }
        if !result.context.isEmpty {
          Text(result.context)
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.muted)
            .lineLimit(1)
        }
        if let snippet = result.snippet {
          Text(snippet)
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.ink.opacity(0.75))
            .lineLimit(1)
            .truncationMode(.tail)
        }
      }
      HStack(spacing: 6) {
        if let age = FleetSearchRanking.compactRelativeTime(result.lastActivityAt) {
          Text(age)
            .font(.system(size: 11, weight: .regular).monospacedDigit())
            .foregroundStyle(WorkspaceTheme.muted)
        }
        if selected {
          Text("\u{21A9}")
            .font(.caption.weight(.semibold))
            .foregroundStyle(WorkspaceTheme.muted)
        }
      }
    }
    .padding(.horizontal, WorkspaceTheme.Spacing.x3)
    .padding(.vertical, 7)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      selected ? WorkspaceTheme.surfaceActive : Color.clear,
      in: RoundedRectangle(cornerRadius: 7, style: .continuous)
    )
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
  }

  private func tint(_ activity: FleetSearchActivity) -> Color {
    switch activity {
    case .running: return WorkspaceTheme.live
    case .needsYou: return WorkspaceTheme.caution
    case .idle, .sleeping, .archived: return WorkspaceTheme.muted
    }
  }
}
