import SwiftUI

struct OverlayView: View {
  @ObservedObject var state = OverlayState.shared
  var onCollapse: () -> Void = {}
  var onExpand: () -> Void = {}
  var onContentChange: () -> Void = {}
  var onDragBegan: () -> Void = {}
  var onDragEnded: (NSPoint) -> Void = { _ in }

  var body: some View {
    Group {
      if state.expanded {
        OverlayExpandedView(
          onCollapse: onCollapse,
          onContentChange: onContentChange,
          onDragBegan: onDragBegan,
          onDragEnded: onDragEnded
        )
        .transition(.asymmetric(
          insertion: .scale(scale: 0.96, anchor: .top).combined(with: .opacity),
          removal: .opacity
        ))
      } else {
        OverlayPillView(
          onExpand: onExpand,
          onDragBegan: onDragBegan,
          onDragEnded: onDragEnded
        )
        .transition(.scale(scale: 0.8).combined(with: .opacity))
      }
    }
    .animation(.spring(response: 0.28, dampingFraction: 0.85), value: state.expanded)
    .onChange(of: state.expanded) { _, _ in onContentChange() }
  }
}

private struct OverlayPillView: View {
  @ObservedObject var state = OverlayState.shared
  @ObservedObject var outreach = OutreachConsumer.shared
  @ObservedObject var approvals = PendingApprovalConsumer.shared
  @ObservedObject var brief = BriefConsumer.shared
  @ObservedObject var fleet = FleetConsumer.shared
  @State private var pillHovered = false

  var onExpand: () -> Void
  var onDragBegan: () -> Void
  var onDragEnded: (NSPoint) -> Void

  private var visibleOutreach: [OutreachItem] {
    outreach.items.filter { item in
      item.type != "pending-action" && !fleet.lists(item)
    }
  }

  private var pillBadgeCount: Int {
    AttentionBadge.count(
      briefKeys: brief.items.map { item in
        item.entityRef.map { "\($0.kind):\($0.id)" } ?? "brief:\(item.id)"
      },
      outreach: visibleOutreach, approvalIDs: approvals.items.map(\.id),
      fleetIDs: fleet.available
        ? AttentionBadge.actionableFleetIDs(fleet.questions.map { (id: $0.id, needsYou: $0.needsYou) })
        : [])
  }

  var body: some View {
    ZStack {
      Circle().fill(WorkspaceTheme.live).frame(width: 18, height: 18)
      if pillBadgeCount > 0 {
        Text(AttentionBadge.label(pillBadgeCount))
          .lineLimit(1)
          .minimumScaleFactor(0.7)
          .font(.system(size: 9, weight: .bold)).foregroundColor(.white)
      }
    }
    .padding(9)
    .background {
      if #available(macOS 26.0, *) {
        Color.clear.glassEffect(.regular, in: Circle())
      } else {
        Circle().fill(.ultraThinMaterial)
      }
    }
    .overlay(Circle().strokeBorder(.white.opacity(pillHovered ? 0.25 : 0.1), lineWidth: 1))
    .scaleEffect(pillHovered ? 1.08 : 1.0)
    .animation(.easeOut(duration: 0.12), value: pillHovered)
    .allowsHitTesting(false)
    .accessibilityHidden(true)
    .frame(width: 44, height: 44)
    .overlay {
      OverlayDragHandle(
        onClick: {
          withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) { state.expanded = true }
          onExpand()
        },
        onHover: { pillHovered = $0 },
        onDragBegan: onDragBegan,
        onDragEnded: onDragEnded,
        toolTip: "Quick Ask (⌥Space) · \(pillBadgeCount) current items need attention · drag to move",
        accessibilityButtonLabel: pillBadgeCount > 0 ? "Quick Ask, \(pillBadgeCount) waiting" : "Quick Ask")
    }
  }
}

private struct OverlayExpandedView: View {
  @ObservedObject var state = OverlayState.shared
  @ObservedObject var app = AppState.shared
  @ObservedObject var outreach = OutreachConsumer.shared
  @ObservedObject var approvals = PendingApprovalConsumer.shared
  @ObservedObject var brief = BriefConsumer.shared
  @ObservedObject var briefEditor = BriefEditorState.shared
  @ObservedObject var fleet = FleetConsumer.shared
  @ObservedObject var voice = VoiceSession.shared
  @FocusState private var fieldFocused: Bool
  // Per-item reply text for the targeted chat field, keyed by outreach id.
  @State private var replyText: [String: String] = [:]

  private func replyBinding(for id: String) -> Binding<String> {
    Binding(get: { replyText[id] ?? "" }, set: { replyText[id] = $0 })
  }
  var onCollapse: () -> Void
  var onContentChange: () -> Void
  var onDragBegan: () -> Void
  var onDragEnded: (NSPoint) -> Void

  // Keep the resize watcher chains short: the release compiler times out on
  // a single chain of sixteen generic .onChange overloads. Opaque helper
  // boundaries preserve modifier order without changing view identity/state.
  var body: some View {
    voiceWatchers(questionItemWatchers(fleetDetailWatchers(watchingWatchers(fleetActionWatchers(fleetWatchers(briefWatchers(approvalWatchers(applicationWatchers(composerWatchers(panelWatchers(expandedPanel)))))))))))
  }

  private func voiceWatchers<V: View>(_ content: V) -> some View {
    content
      .onChange(of: voice.phase) { _, _ in onContentChange() }
      .onChange(of: voice.transcript) { _, _ in onContentChange() }
      .onChange(of: voice.reply) { _, _ in onContentChange() }
      .onChange(of: voice.error) { _, _ in onContentChange() }
      .onChange(of: voice.notice) { _, _ in onContentChange() }
  }

  private func panelWatchers<V: View>(_ content: V) -> some View {
    content
    // `expanded` swaps a 44pt pill for a 320pt panel, which is the single
    // largest height change this view has. The two buttons below pair their
    // own mutation with onExpand/onCollapse, but they are not the only writers:
    // TrayController's "N needs you…" item and NotificationPresenter's
    // body/Review tap both do `OverlayController.show()` then set
    // `OverlayState.shared.expanded = true` directly. show() sizes the panel
    // FIRST — while `expanded` is still false, so to the pill's 44×44 — and
    // then the flag flips with nothing left to re-measure, leaving the whole
    // expanded panel rendering inside a pill-sized frame. Watching the state
    // itself covers every writer, including ones outside this file.
    .onChange(of: state.expanded) { _, _ in onContentChange() }
    // The panel resizes around this content — tell the controller whenever
    // something that changes our height lands (answer, error, nudges, …).
    .onChange(of: state.answer) { _, _ in onContentChange() }
    .onChange(of: state.chatExpanded) { _, _ in onContentChange() }
    .onChange(of: state.isLoading) { _, _ in onContentChange() }
    .onChange(of: state.progressStage) { _, _ in onContentChange() }
    // The "connection lost" banner's text and buttons change as it checks
    // back on its own, then it goes.
    .onChange(of: state.detachedPhase) { _, _ in onContentChange() }
  }

  private func composerWatchers<V: View>(_ content: V) -> some View {
    content
    .onChange(of: state.error) { _, _ in onContentChange() }
    .onChange(of: state.contextNote) { _, _ in onContentChange() }
    .onChange(of: state.question) { _, _ in onContentChange() }
    .onChange(of: state.briefContext) { _, _ in onContentChange() }
    .onChange(of: state.composerFocusRequest) { _, _ in
      fieldFocused = true
      onContentChange()
    }
  }

  private func applicationWatchers<V: View>(_ content: V) -> some View {
    content
    .onChange(of: app.status) { _, _ in onContentChange() }
    // Swaps the answer footer's button between "Continue in chat" and the
    // shorter "Open chat". Same single row at the default text size, but that
    // row is Button + Spacer + "Clear" inside a fixed 320pt panel, so at large
    // accessibility text sizes the longer label is what decides whether it
    // wraps to two lines. Height-relevant, therefore here.
    .onChange(of: app.lastAskSessionId) { _, _ in onContentChange() }
    // Same identity-not-count reasoning as `brief.items` below: OutreachConsumer
    // .ingest can drop an acted item and add a pending one in the same batch, so
    // the count holds while the rows — and the panel's height — change. Equatable.
    .onChange(of: outreach.items) { _, _ in onContentChange() }
    .onChange(of: approvals.items) { _, _ in onContentChange() }
  }

  private func approvalWatchers<V: View>(_ content: V) -> some View {
    content
    .onChange(of: approvals.inFlight) { _, _ in onContentChange() }
    .onChange(of: approvals.lastOutcome) { _, _ in onContentChange() }
    .onChange(of: approvals.lastError) { _, _ in onContentChange() }
    .onChange(of: approvals.lastChatSessionId) { _, _ in onContentChange() }
    .onChange(of: approvals.overlayExpanded) { _, _ in onContentChange() }
  }

  private func briefWatchers<V: View>(_ content: V) -> some View {
    content
    // Every BriefConsumer field below adds or removes a row in BriefSection, and
    // the panel is sized manually — anything missing from this list renders clipped.
    // Watch `items`, not `items.count`: row height varies with content (title
    // wrap, whether `why` is present, whether the actions row renders), so a
    // same-count swap changes the panel's height too. BriefItem is Equatable.
    .onChange(of: brief.items) { _, _ in onContentChange() }
    .onChange(of: brief.isLoading) { _, _ in onContentChange() }
    .onChange(of: brief.lastError) { _, _ in onContentChange() }
    .onChange(of: brief.lastOutcome) { _, _ in onContentChange() }
    .onChange(of: brief.olderCount) { _, _ in onContentChange() }
    .onChange(of: brief.degraded) { _, _ in onContentChange() }
    .onChange(of: brief.inFlight) { _, _ in onContentChange() }
    // The inline draft editor is the one piece of brief state that is NOT on
    // BriefConsumer, and it changes the panel's height twice: once when it opens
    // (a multi-line field plus a button row appear inside a row) and again on
    // every line the body grows or shrinks by, since the field is 3–8 lines
    // tall. Both have to be here or the editor renders clipped — the failure
    // mode is losing the Save button off the bottom edge, mid-edit.
    .onChange(of: briefEditor.openItemID) { _, _ in onContentChange() }
    .onChange(of: briefEditor.text) { _, _ in onContentChange() }
    // The read-only body preview. Expanding a draft adds a 150pt scroll box, a
    // link row, AND lifts the row title's 2-line cap — three height changes on
    // one flag. Missing from this list it renders clipped, which is the exact
    // bug being fixed here ("I can't even scroll on that edit view"), so it has
    // to be watched from the moment the flag exists.
    .onChange(of: briefEditor.expandedItemID) { _, _ in onContentChange() }
  }

  // The Supervisor tab. Same rule as the brief: every FleetConsumer field that
  // adds, removes or reshapes a row in SupervisorSection is watched here, and
  // the tab itself swaps the whole list below the ask field.
  private func fleetWatchers<V: View>(_ content: V) -> some View {
    content
    .onChange(of: state.tab) { _, tab in
      if tab == .supervisor { Task { await fleet.refresh() } }
      onContentChange()
    }
    // The chip's text and the highlighted row.
    .onChange(of: state.fleetContext) { _, _ in onContentChange() }
    // The whole array, not the count: a same-count swap changes row heights.
    .onChange(of: fleet.questions) { _, _ in onContentChange() }
    // Shows or hides the tab picker in the header.
    .onChange(of: fleet.available) { _, _ in onContentChange() }
    // The status line's text and the "Last scan failed" row.
    .onChange(of: fleet.status) { _, _ in onContentChange() }
    .onChange(of: fleet.currentQuestionIndex) { _, _ in onContentChange() }
  }

  private func fleetActionWatchers<V: View>(_ content: V) -> some View {
    content
    .onChange(of: fleet.isLoading) { _, _ in onContentChange() }
    .onChange(of: fleet.scanning) { _, _ in onContentChange() }
    .onChange(of: fleet.inFlight) { _, _ in onContentChange() }
    .onChange(of: fleet.lastOutcome) { _, _ in onContentChange() }
    .onChange(of: fleet.lastError) { _, _ in onContentChange() }
    // A note line inside a question's row, and the spinner of an answer
    // that timed out here but may still be sending.
    .onChange(of: fleet.notes) { _, _ in onContentChange() }
    .onChange(of: fleet.stillSending) { _, _ in onContentChange() }
  }

  // The Supervisor tab's Watching list: the scan's threads add, remove and
  // regroup rows, and opening Quiet adds its rows.
  private func watchingWatchers<V: View>(_ content: V) -> some View {
    content
    .onChange(of: fleet.threads) { _, _ in onContentChange() }
    .onChange(of: fleet.openWatchGroups) { _, _ in onContentChange() }
    .onChange(of: fleet.watchingExpanded) { _, _ in onContentChange() }
  }

  // The detail screen of a question or In progress thread: its chat lands, its Push now
  // or Mute runs and leaves a note, each a height change.
  private func fleetDetailWatchers<V: View>(_ content: V) -> some View {
    content
    .onChange(of: fleet.openItem) { _, _ in onContentChange() }
    .onChange(of: fleet.drafts) { _, _ in onContentChange() }
    .onChange(of: fleet.replyInFlight) { _, _ in onContentChange() }
    .onChange(of: fleet.replyNotes) { _, _ in onContentChange() }
    .onChange(of: fleet.details) { _, _ in onContentChange() }
    .onChange(of: fleet.detailLoading) { _, _ in onContentChange() }
    .onChange(of: fleet.threadInFlight) { _, _ in onContentChange() }
    .onChange(of: fleet.threadNotes) { _, _ in onContentChange() }
  }

  // A several-question ask: its item states, the walkthrough page, drafts
  // and the send result each change the card's height.
  private func questionItemWatchers<V: View>(_ content: V) -> some View {
    content
    .onChange(of: fleet.cardBriefs) { _, _ in onContentChange() }
    .onChange(of: fleet.walkthroughs) { _, _ in onContentChange() }
    .onChange(of: fleet.itemDrafts) { _, _ in onContentChange() }
    .onChange(of: fleet.itemsInFlight) { _, _ in onContentChange() }
    .onChange(of: fleet.itemNotes) { _, _ in onContentChange() }
  }

  /// Outreach rows for "Needs you". Supervisor questions also arrive as
  /// outreach; the ones the Supervisor tab lists are not listed twice. Another
  /// node's questions (no local copy) stay here.
  private var visibleOutreach: [OutreachItem] {
    outreach.items.filter { item in
      item.type != "pending-action" && !fleet.lists(item)
    }
  }

  private var askPlaceholder: String {
    if state.tab == .supervisor {
      return state.fleetContext == nil ? "Ask the supervisor…" : "Ask about this question…"
    }
    return state.briefContext == nil ? "Ask about what you're looking at…" : "Ask about this item…"
  }

  private var expandedPanel: some View {
    let hasDraft = !state.question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    let showExpandedApprovals = approvals.overlayExpanded || (state.tab == .tasks && approvals.items.count == 1)

    return VStack(alignment: .leading, spacing: 8) {
      VStack(alignment: .leading, spacing: 6) {
        // Subtle top drag-grip capsule so moving the floating card is obvious and effortless.
        HStack {
          Spacer()
          Capsule()
            .fill(Color.secondary.opacity(0.36))
            .frame(width: 34, height: 4)
            .allowsHitTesting(false)
          Spacer()
        }
        .background {
          OverlayDragHandle(onDragBegan: onDragBegan, onDragEnded: onDragEnded, toolTip: "Drag to move")
        }

        HStack {
          // Not hit-testable, so a press on the title reaches the drag handle.
          Text("OpenAGI").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
            .allowsHitTesting(false)
          if fleet.available {
            Picker("View", selection: Binding(get: { state.tab }, set: { state.selectTab($0) })) {
              Text("Tasks").tag(OverlayTab.tasks)
              Text(fleet.questions.isEmpty ? "Supervisor" : "Supervisor \(fleet.questions.count)")
                .tag(OverlayTab.supervisor)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .disabled(state.isLoading || state.isDetached)
            .controlSize(.small)
            .fixedSize()
          }
          Spacer()
          Button {
            SupervisorWindowController.shared.show()
          } label: {
            Image(systemName: "arrow.up.left.and.arrow.down.right")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(.secondary)
          }
          .buttonStyle(.plain)
          .help("Open Supervisor Workspace window")
          Button(action: {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) { state.expanded = false }
            onCollapse()
          }) {
            Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
          }
          .buttonStyle(.plain)
          .help("Collapse (Esc)")
        }
        // Drag the panel by its header. As a background, the Picker and the
        // buttons stay on top and keep their clicks.
        .background {
          OverlayDragHandle(onDragBegan: onDragBegan, onDragEnded: onDragEnded, toolTip: "Drag to move")
        }
      }
      if app.status == .down {
        Text("OpenAGI is offline").font(.caption).foregroundStyle(.red)
      }
      if !approvals.items.isEmpty || approvals.lastOutcome != nil || approvals.lastError != nil {
        HStack(spacing: 6) {
          Text(approvals.items.isEmpty
               ? "Computer Use"
               : approvals.items.count == 1 ? "Approval needed" : "Approvals needed")
            .font(.system(size: 10.5, weight: .semibold)).foregroundStyle(.secondary)
          Spacer()
          if !approvals.items.isEmpty {
            if !(state.tab == .tasks && approvals.items.count == 1) {
              Button(approvals.overlayExpanded ? "Hide" : "Review") {
                approvals.toggleOverlayExpanded()
              }
              .buttonStyle(.plain)
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(WorkspaceTheme.live)
            }
            Button("Dismiss all") {
              Task { await approvals.dismissAll() }
            }
            .buttonStyle(.plain)
            .font(.system(size: 10))
            .foregroundStyle(.secondary)
            Text("\(approvals.items.count)")
              .font(.system(size: 9, weight: .bold))
              .foregroundStyle(.white)
              .padding(.horizontal, 6).padding(.vertical, 2)
              .background(Capsule().fill(WorkspaceTheme.live))
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(WorkspaceTheme.surfaceFill.opacity(0.65), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        if let outcome = approvals.lastOutcome {
          HStack(spacing: 6) {
            Text(outcome).font(.system(size: 11)).foregroundStyle(.green)
            Spacer()
            if approvals.lastChatSessionId != nil {
              Button("Open chat") { app.openChatSession(approvals.lastChatSessionId) }
                .buttonStyle(.borderless).font(.system(size: 10)).foregroundStyle(.blue)
            }
            Button("Dismiss") { approvals.clearOutcome() }
              .buttonStyle(.borderless).font(.system(size: 10))
          }
        }
        if let error = approvals.lastError {
          HStack(spacing: 6) {
            Text(error).font(.system(size: 11)).foregroundStyle(.red)
            Spacer()
            if approvals.lastChatSessionId != nil {
              Button("Open chat") { app.openChatSession(approvals.lastChatSessionId) }
                .buttonStyle(.borderless).font(.system(size: 10)).foregroundStyle(.blue)
            }
            Button("Dismiss") { approvals.clearOutcome() }
              .buttonStyle(.borderless).font(.system(size: 10))
          }
        }
        if !approvals.items.isEmpty && showExpandedApprovals {
          ScrollView {
            VStack(alignment: .leading, spacing: 7) {
              ForEach(approvals.items) { approval in
                approvalRow(approval)
              }
            }
          }
          .frame(maxHeight: 230)
          if approvals.items.count > 1 {
            Button("Open all approvals in Workspace") {
              SupervisorWindowController.shared.show(channel: .needsYou)
            }
            .buttonStyle(.plain).font(.system(size: 10)).foregroundStyle(.blue)
          }
        }
      }
      if state.tab == .supervisor {
        SupervisorSection()
      } else {
        let needsYou = visibleOutreach
        if !needsYou.isEmpty {
          Divider()
          Text("Notifications").font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
          ScrollView {
            VStack(alignment: .leading, spacing: 8) {
              ForEach(needsYou.prefix(6)) { item in
                outreachRow(item)
              }
            }
          }
          .frame(maxHeight: 240)
        }
        // Gate on everything BriefSection can render, not just the rows. Gating on
        // items alone hid the section the instant the last item was acted on —
        // which is exactly when "Task added" / "Skill created" lands, so the
        // confirmation for the final decision was never visible. It also hid a
        // failed refresh's error and the "N older" count on an empty brief.
        if brief.hasContent {
          Divider()
          BriefSection()
        }
      }
      if let selected = state.activeContext {
        HStack(spacing: 5) {
          Text("About: \(selected.title)")
            .font(.system(size: 10, weight: .medium))
            .lineLimit(1)
          Spacer(minLength: 4)
          Button { state.clearActiveContext() } label: {
            Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
          }
          .buttonStyle(.plain)
          .help("Stop chatting about this item")
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background(RoundedRectangle(cornerRadius: 6).fill(WorkspaceTheme.live.opacity(0.12)))
      }
      if let note = state.contextNote {
        Text(note).font(.system(size: 10)).foregroundStyle(.tertiary)
      }
      if state.isLoading {
        HStack(spacing: 6) {
          ProgressView().controlSize(.small)
          Text(state.progressLabel).font(.system(size: 11)).foregroundStyle(.secondary)
          Spacer()
          Button("Continue in main app") {
            app.openChatSession(app.lastAskSessionId, requestId: app.lastAskRequestId)
          }
          .font(.caption).buttonStyle(.plain).foregroundStyle(.blue)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 2)
        if !state.answer.isEmpty {
          ScrollView {
            answerBody
          }
          .frame(minHeight: state.chatExpanded ? 180 : 100, maxHeight: state.chatExpanded ? 440 : 260)
        }
      } else if state.isDetached {
        // Checks back once on its own, then clears itself (OverlayState
        // recoverDetached): it never sits at the top of the panel.
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 6) {
            if state.detachedPhase == .checking { ProgressView().controlSize(.small) }
            Text(state.detachedPhase == .stillRunning
                 ? "Still running. The answer will be in the main app."
                 : "Connection lost. Checking whether it finished…")
              .font(.caption).foregroundStyle(.secondary).lineLimit(2)
          }
          HStack {
            Button("Open in main app") {
              app.openChatSession(app.lastAskSessionId, requestId: app.lastAskRequestId)
            }
            .font(.caption).buttonStyle(.plain).foregroundStyle(.blue)
            Spacer()
            Button(action: { state.clearAnswer() }) {
              Text("Clear").font(.caption).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
          }
        }
      } else if let err = state.error {
        VStack(alignment: .leading, spacing: 5) {
          Text(err).font(.caption).foregroundStyle(.red).lineLimit(4)
          HStack {
            Button("Open in main app") {
              app.openChatSession(app.lastAskSessionId, requestId: app.lastAskRequestId)
            }
            .font(.caption).buttonStyle(.plain).foregroundStyle(.blue)
            Spacer()
            Button(action: { state.clearAnswer() }) {
              Text("Clear").font(.caption).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
          }
        }
      } else if !state.answer.isEmpty {
        ScrollView {
          answerBody
        }
        .frame(minHeight: state.chatExpanded ? 200 : 120, maxHeight: state.chatExpanded ? 440 : 260)
        HStack(spacing: 10) {
          // Hands over the SESSION, not the text — see AppState.openChatSession.
          // Without an id (daemon answered 200 but named no session) the label
          // stops promising continuity it cannot deliver.
          Button(app.lastAskSessionId == nil ? "Open chat" : "Continue in chat") {
            app.openChatSession(app.lastAskSessionId, requestId: app.lastAskRequestId)
          }
          .font(.caption).buttonStyle(.plain).foregroundStyle(.blue)
          .help(app.lastAskSessionId == nil
                ? "Open the dashboard's chat tab"
                : "Open this conversation in the dashboard, with the question, the answer and the screen context it used")
          if state.tab == .supervisor && !fleet.questions.isEmpty {
            Button(state.chatExpanded ? "Show card" : "Expand chat") {
              state.toggleChatExpanded()
            }
            .font(.caption).buttonStyle(.plain).foregroundStyle(WorkspaceTheme.live)
            .help(state.chatExpanded ? "Restore the decision card above" : "Collapse the card to give chat more space")
          }
          Spacer()
          Button(action: { state.clearAnswer() }) {
            Text("Clear").font(.caption).foregroundStyle(.secondary)
          }
          .buttonStyle(.plain)
          .help("Clear the answer")
        }
      }
      HStack(alignment: .bottom, spacing: 6) {
        TextField(askPlaceholder, text: $state.question, axis: .vertical)
          .textFieldStyle(.plain)
          .font(.system(size: 12.5))
          .lineLimit(1...5)
          .focused($fieldFocused)
          .disabled(app.status == .down || state.isLoading || state.isDetached)
          .onSubmit { Task { await state.ask() } }
        Button {
          Task { await state.ask() }
        } label: {
          Image(systemName: "arrow.up")
            .font(.system(size: 10.5, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: 22, height: 22)
            .background(hasDraft ? WorkspaceTheme.live : WorkspaceTheme.muted.opacity(0.32), in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(!hasDraft || app.status == .down || state.isLoading || state.isDetached)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .workspaceGlassCapsule(cornerRadius: 18, focused: fieldFocused)
    }
    .padding(.horizontal, 12)
    .padding(.top, 7)
    .padding(.bottom, 12)
    .frame(width: 320)
    .background {
      // Full-card drag surface behind the interactive VStack and above the
      // glass/material layer so dragging any empty margin, header, or
      // non-interactive area moves the floating panel smoothly while controls
      // keep normal clicks, typing, scrolling, and text selection.
      OverlayDragHandle(onDragBegan: onDragBegan, onDragEnded: onDragEnded)
    }
    .background {
      let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
      if #available(macOS 26.0, *) {
        Color.clear.glassEffect(.regular, in: shape)
      } else {
        shape.fill(.ultraThinMaterial)
      }
    }
    .overlay(
      RoundedRectangle(cornerRadius: 18, style: .continuous)
        .strokeBorder(.white.opacity(0.14), lineWidth: 1)
        .allowsHitTesting(false)
    )
    .onAppear {
      fieldFocused = true
      // In parallel: the Supervisor picker must not wait on the brief and
      // shift the header while the owner is already typing.
      Task {
        async let briefDone: Void = brief.refresh()
        async let approvalsDone: Void = approvals.refresh()
        async let fleetDone: Void = fleet.refresh()
        _ = await (briefDone, approvalsDone, fleetDone)
      }
    }
    .onChange(of: state.expanded) { _, expanded in if expanded { fieldFocused = true } }
  }

  @ViewBuilder private func approvalRow(_ approval: PendingApproval) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Image(systemName: "hand.raised.fill").foregroundStyle(Color.accentColor)
        Text(approval.summary).font(.system(size: 12, weight: .semibold)).lineLimit(3)
      }
      Text(approval.toolName == "start_computer_use_session"
           ? "Computer Use"
           : approval.toolName.replacingOccurrences(of: "_", with: " ").capitalized)
        .font(.system(size: 10)).foregroundStyle(.secondary)
      if let review = approval.reviewText {
        // The generic summary is capped at 240 characters. Keep the complete
        // bound instruction reviewable before the adjacent approval button.
        ScrollView {
          Text(review)
            .font(.system(size: 11))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(height: 160)
      }
      HStack(spacing: 8) {
        if approval.needsDashboardReview {
          Button("Review in Workspace") { SupervisorWindowController.shared.show(channel: .needsYou) }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
        } else {
          Button("Approve & run") {
            Task { await approvals.approve(approval.id) }
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.small)
        }
        Button("Deny") {
          Task { await approvals.deny(approval.id) }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        if approvals.inFlight.contains(approval.id) {
          ProgressView().controlSize(.small)
        }
      }
      .disabled(approvals.inFlight.contains(approval.id))
    }
    .padding(8)
    .background(RoundedRectangle(cornerRadius: 8).fill(Color.accentColor.opacity(0.08)))
  }

  // The agent answers in markdown ("## Open old tasks to triage", "**19 old
  // open/stale tasks**") and a plain Text renders that verbatim, so the popover
  // was showing the user the syntax instead of the answer. Blocks become real
  // layout; everything inline goes through AttributedString(markdown:).
  private var answerBody: some View {
    VStack(alignment: .leading, spacing: 5) {
      ForEach(QuickMarkdown.parse(state.answer)) { block in
        blockView(block)
      }
    }
    .textSelection(.enabled)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder private func blockView(_ block: QuickMarkdown.Block) -> some View {
    switch block.kind {
    case .heading(let level):
      Text(QuickMarkdown.inline(block.text))
        .font(.system(size: level <= 1 ? 14 : level == 2 ? 13 : 12, weight: .semibold))
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 2)
    case .paragraph:
      Text(QuickMarkdown.inline(block.text))
        .font(.callout)
        .frame(maxWidth: .infinity, alignment: .leading)
    case .quote:
      Text(QuickMarkdown.inline(block.text))
        .font(.callout).italic().foregroundStyle(.secondary)
        .padding(.leading, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    case .bullet(let marker):
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Text(marker)
          .font(.callout).foregroundStyle(.secondary)
        Text(QuickMarkdown.inline(block.text))
          .font(.callout)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    case .code:
      Text(block.text)
        .font(.system(size: 11, design: .monospaced))
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(6)
        .background(RoundedRectangle(cornerRadius: 5).fill(Color.secondary.opacity(0.12)))
    case .rule:
      Divider()
    }
  }

  // One proactive-outreach item: title, summary, its inline action buttons, and
  // a targeted reply field that routes a freeform message to /outreach/:id/reply.
  @ViewBuilder private func outreachRow(_ item: OutreachItem) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(item.title).font(.system(size: 12, weight: .semibold)).lineLimit(2)
      if !item.summary.isEmpty {
        Text(item.summary).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(3)
      }
      if !item.actions.isEmpty {
        HStack(spacing: 6) {
          // "review" only opens the overlay list — pointless here since the user
          // is already looking at it (and the server no-ops it into 'acted'). Only
          // digests carry "review", so filtering it is safe.
          ForEach(item.actions.filter { $0 != "review" }, id: \.self) { a in
            Button(actionLabel(a)) {
              Task { await outreach.act(item.id, action: a) }
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11))
          }
        }
      }
      if let reason = outreach.actionErrors[item.id] {
        // Why the last tap did not go through, as the main said it.
        FleetNoteRow(note: FleetNote(text: reason, isError: true)) { outreach.clearActionError(item.id) }
      }
      HStack(spacing: 6) {
        TextField("Reply…", text: replyBinding(for: item.id))
          .textFieldStyle(.roundedBorder)
          .font(.system(size: 11))
          .onSubmit { sendReply(item.id) }
        Button("Send") { sendReply(item.id) }
          .buttonStyle(.borderless)
          .font(.system(size: 11))
          .disabled((replyText[item.id] ?? "").trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
  }

  private func sendReply(_ id: String) {
    let text = (replyText[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    replyText[id] = ""
    Task { await outreach.reply(id, text: text) }
  }

  // "in_progress" → "In Progress"; default capitalizes the action verb.
  private func actionLabel(_ a: String) -> String {
    a.split(separator: "_").map { $0.capitalized }.joined(separator: " ")
  }
}

/// Just enough markdown for a 320pt popover — not a document viewer.
///
/// SwiftUI's `AttributedString(markdown:)` alone is not enough: it parses the
/// whole document but SwiftUI's `Text` ignores the block-level presentation
/// intents it produces, so "## Heading" and "- item" come out looking exactly
/// like the raw source the user was complaining about. So block syntax is
/// turned into layout here and only the inline span of each block is handed to
/// the system parser, which is genuinely good at **bold**, *italic*, `code`
/// and [links](https://example.com).
///
/// Consciously out of scope: nested/indented lists (flattened to one level),
/// tables (left as literal text), images, and footnotes. If the answer needs
/// those, "Continue in chat" is one click away and the dashboard renders full
/// markdown.
enum QuickMarkdown {
  struct Block: Identifiable {
    enum Kind {
      case heading(Int)
      case paragraph
      case quote
      case bullet(String)
      case code
      case rule
    }
    let id: Int
    let kind: Kind
    let text: String
  }

  private final class CachedBlocks: NSObject {
    let blocks: [Block]
    init(_ blocks: [Block]) { self.blocks = blocks }
  }

  nonisolated(unsafe) private static let parseCache: NSCache<NSString, CachedBlocks> = {
    let cache = NSCache<NSString, CachedBlocks>()
    cache.countLimit = 256
    return cache
  }()

  static func parse(_ markdown: String) -> [Block] {
    let cacheKey = markdown as NSString
    if let cached = parseCache.object(forKey: cacheKey) {
      return cached.blocks
    }
    var blocks: [Block] = []
    var paragraph: [String] = []
    var code: [String] = []
    var inCode = false

    func flushParagraph() {
      guard !paragraph.isEmpty else { return }
      blocks.append(Block(id: blocks.count, kind: .paragraph, text: paragraph.joined(separator: " ")))
      paragraph.removeAll()
    }
    func append(_ kind: Block.Kind, _ text: String) {
      flushParagraph()
      blocks.append(Block(id: blocks.count, kind: kind, text: text))
    }

    for raw in markdown.components(separatedBy: .newlines) {
      let line = raw.trimmingCharacters(in: .whitespaces)

      if line.hasPrefix("```") || line.hasPrefix("~~~") {
        if inCode {
          append(.code, code.joined(separator: "\n"))
          code.removeAll()
        } else {
          flushParagraph()
        }
        inCode.toggle()
        continue
      }
      if inCode { code.append(raw); continue }

      if line.isEmpty { flushParagraph(); continue }

      // A run of 3+ of -, * or _ and nothing else. Checked before the bullet
      // rule, which would otherwise eat "---" as a bullet with empty text.
      if line.count >= 3, line.allSatisfy({ $0 == "-" }) || line.allSatisfy({ $0 == "*" }) || line.allSatisfy({ $0 == "_" }) {
        append(.rule, "")
        continue
      }
      if let heading = headingSplit(line) {
        append(.heading(heading.level), heading.text)
        continue
      }
      if line.hasPrefix("> ") || line == ">" {
        append(.quote, String(line.dropFirst(1)).trimmingCharacters(in: .whitespaces))
        continue
      }
      if let bullet = bulletSplit(line) {
        append(.bullet(bullet.marker), bullet.text)
        continue
      }
      paragraph.append(line)
    }
    // An unterminated fence still has to render — truncated model output is
    // common enough that dropping the tail would lose the answer.
    if inCode, !code.isEmpty { append(.code, code.joined(separator: "\n")) }
    flushParagraph()
    parseCache.setObject(CachedBlocks(blocks), forKey: cacheKey)
    return blocks
  }

  /// "### Foo" → (3, "Foo"). Requires the space, so a "#hashtag" stays text.
  private static func headingSplit(_ line: String) -> (level: Int, text: String)? {
    var level = 0
    var rest = Substring(line)
    while rest.first == "#", level < 6 {
      level += 1
      rest = rest.dropFirst()
    }
    guard level > 0, rest.first == " " else { return nil }
    // Trailing "##" (closed ATX headings) is decoration, not content.
    let text = rest.trimmingCharacters(in: .whitespaces)
      .replacingOccurrences(of: "#+$", with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespaces)
    return (level, text)
  }

  /// "- foo" / "* foo" / "3. foo" → the marker to draw plus the item text.
  /// Ordered items keep their own number so a numbered list stays numbered.
  private static func bulletSplit(_ line: String) -> (marker: String, text: String)? {
    for lead in ["- ", "* ", "+ "] where line.hasPrefix(lead) {
      return ("•", String(line.dropFirst(2)).trimmingCharacters(in: .whitespaces))
    }
    let digits = line.prefix { $0.isNumber }
    if !digits.isEmpty, digits.count <= 3 {
      let after = line.dropFirst(digits.count)
      if after.hasPrefix(". ") || after.hasPrefix(") ") {
        return (digits + ".", String(after.dropFirst(2)).trimmingCharacters(in: .whitespaces))
      }
    }
    return nil
  }

  /// Inline emphasis, code spans and links for one block's text.
  /// `.inlineOnlyPreservingWhitespace` is deliberate: block syntax has already
  /// been consumed above, and the full parser would re-flow whitespace and
  /// re-introduce presentation intents that `Text` cannot draw. On a parse
  /// failure the raw string is shown — never nothing.
  static func inline(_ s: String) -> AttributedString {
    guard !s.isEmpty else { return AttributedString("") }
    let options = AttributedString.MarkdownParsingOptions(
      allowsExtendedAttributes: false,
      interpretedSyntax: .inlineOnlyPreservingWhitespace,
      failurePolicy: .returnPartiallyParsedIfPossible
    )
    return (try? AttributedString(markdown: s, options: options)) ?? AttributedString(s)
  }
}
