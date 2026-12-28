import AppKit
import SupervisorChannelsKit
import SwiftUI

enum WorkspaceInspectorSelection: Equatable, Hashable {
  case question(String)
  case session(String)
  case task(String)
  case activity(String)
}

struct WorkspaceActorPill: View {
  let actor: String
  var isOwner: Bool = false

  var body: some View {
    HStack(spacing: 4) {
      Image(systemName: isOwner ? "person.fill" : "cpu")
        .font(.system(size: 9, weight: .semibold))
      Text(actor)
        .font(.caption2.weight(.semibold))
        .lineLimit(1)
    }
    .padding(.horizontal, 7)
    .padding(.vertical, 2)
    .background(
      isOwner ? WorkspaceTheme.accentSoft : WorkspaceTheme.surfaceActive,
      in: Capsule()
    )
    .foregroundStyle(isOwner ? WorkspaceTheme.accent : WorkspaceTheme.inkSecondary)
  }
}

struct WorkspaceMilestoneStrip: View {
  let milestones: [SupervisorMilestoneItem]

  var body: some View {
    if !milestones.isEmpty {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(milestones) { item in
            HStack(spacing: 4) {
              Image(systemName: icon(for: item.kind))
                .font(.system(size: 10, weight: .semibold))
              Text(item.badge)
                .font(.caption2.weight(.bold))
              Text(item.summary)
                .font(.caption2)
                .lineLimit(1)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(tint(for: item.kind).opacity(0.11), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(tint(for: item.kind).opacity(0.24), lineWidth: 0.5)
            )
            .foregroundStyle(tint(for: item.kind))
          }
        }
      }
    }
  }

  private func icon(for kind: SupervisorMilestoneKind) -> String {
    switch kind {
    case .decision: return "checkmark.seal.fill"
    case .question: return "questionmark.circle.fill"
    case .progress: return "bolt.fill"
    case .blocked: return "hand.raised.fill"
    case .pr: return "arrow.triangle.pull"
    case .commit: return "point.topleft.down.curvedto.point.bottomright.up"
    }
  }

  private func tint(for kind: SupervisorMilestoneKind) -> Color {
    switch kind {
    case .decision, .progress: return WorkspaceTheme.live
    case .question, .blocked: return WorkspaceTheme.caution
    case .pr: return .blue
    case .commit: return WorkspaceTheme.muted
    }
  }
}

struct WorkspaceLabelChipsRow: View {
  let labels: [SupervisorBoardLabel]
  @Binding var activeFilters: Set<String>
  var fallbackRepo: String? = nil
  var fallbackPRURL: String? = nil

  var body: some View {
    if !labels.isEmpty {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 5) {
          ForEach(labels) { item in
            if item.key == "pr",
               let prURL = GitHubPRLink.url(fromRef: item.value, fallbackRepo: fallbackRepo, explicitURL: fallbackPRURL) {
              Link(destination: prURL) {
                HStack(spacing: 2) {
                  Text(item.key)
                    .foregroundStyle(WorkspaceTheme.muted)
                  Text("=")
                    .foregroundStyle(WorkspaceTheme.muted.opacity(0.7))
                  Text(item.value)
                    .fontWeight(.semibold)
                  Text("↗")
                    .fontWeight(.semibold)
                }
                .font(.caption2.monospaced())
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(WorkspaceTheme.live.opacity(0.12), in: Capsule())
                .foregroundStyle(WorkspaceTheme.live)
              }
              .help("Open \(item.value) on GitHub")
            } else {
              let isSelected = activeFilters.contains(item.raw.lowercased())
              Button {
                let key = item.raw.lowercased()
                if isSelected {
                  activeFilters.remove(key)
                } else {
                  activeFilters.insert(key)
                }
              } label: {
                HStack(spacing: 2) {
                  Text(item.key)
                    .foregroundStyle(isSelected ? .white.opacity(0.85) : WorkspaceTheme.muted)
                  Text("=")
                    .foregroundStyle(isSelected ? .white.opacity(0.65) : WorkspaceTheme.muted.opacity(0.7))
                  Text(item.value)
                    .fontWeight(.semibold)
                }
                .font(.caption2.monospaced())
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(
                  isSelected ? WorkspaceTheme.live : WorkspaceTheme.surfaceFill,
                  in: Capsule()
                )
                .foregroundStyle(isSelected ? Color.white : WorkspaceTheme.ink)
              }
              .buttonStyle(.plain)
              .help(isSelected ? "Clear filter \(item.raw)" : "Filter by \(item.raw)")
            }
          }
        }
      }
    }
  }
}

struct WorkspaceQuietCheckPill: View {
  let label: String

  var body: some View {
    HStack(spacing: 4) {
      Image(systemName: "clock")
        .font(.system(size: 9, weight: .semibold))
      Text(label)
        .font(.caption2.weight(.medium))
        .lineLimit(1)
    }
    .padding(.horizontal, 7)
    .padding(.vertical, 2)
    .background(WorkspaceTheme.surfaceFill, in: Capsule())
    .foregroundStyle(WorkspaceTheme.muted)
  }
}

struct WorkspaceBlockingPill: View {
  let summary: String

  var body: some View {
    HStack(alignment: .top, spacing: 5) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.system(size: 9, weight: .semibold))
        .padding(.top, 2)
      Text(summary)
        .font(.caption2.weight(.semibold))
        .lineLimit(2)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 4)
    .background(WorkspaceTheme.caution.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .foregroundStyle(WorkspaceTheme.caution)
  }
}

struct SupervisorThreadInspectorView: View {
  let selection: WorkspaceInspectorSelection
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject var supervisor: SharedSupervisorClient
  @Binding var activeLabelFilters: Set<String>
  let canStepBackward: Bool
  let canStepForward: Bool
  let onStep: (Int) -> Void
  let onClose: () -> Void
  let onOpenQuestionInChat: (FleetQuestion) -> Void
  let onClaimTask: (MacTaskItem) -> Void
  let onPromoteSessionToTask: (FleetThread) -> Void
  var onOpenFullChat: ((String) -> Void)? = nil

  @State private var draftText = ""
  @State private var attachedImages: [WorkspaceImageAttachment] = []
  @State private var queuedReplies: [QueuedSupervisorMessage] = []
  @State private var archiveQuestion: FleetQuestion?
  @State private var isSending = false
  @State private var replyFeedback: FleetNote? = nil
  @State private var showAttachMenu = false
  @State private var showConversation = false
  @State private var showPlanDetails = false
  @State private var expandedDecision = false
  @State private var inlineAnswerDraft: NeedsYouInlineAnswerDraft? = nil
  @State private var isPreviewingAdminMerge = false
  @State private var mergeInspection: FleetAdminMergeOutcome?
  @State private var inspectedCard: String?
  @State private var mergeRefresh = 0

  private var mergeKey: String? {
    guard let q = resolvedQuestion, let card = fleet.cardBriefs[q.id], card.mergeCandidate,
          let ref = card.prRef else { return nil }
    let snapshot = [card.headSha, card.ciState, card.mergeState].map { $0 ?? "" }
    let identity = [q.id, card.id, ref, String(card.adminMergeCandidate), String(mergeRefresh)]
    return (identity + snapshot).joined(separator: "|")
  }
  @State private var pendingAdminMerge: (question: FleetQuestion, consent: FleetAdminMergeConsent, detail: String)? = nil
  @FocusState private var replyFocused: Bool

  private var resolvedQuestion: FleetQuestion? {
    guard case let .question(id) = selection else { return nil }
    return fleet.question(id)
  }

  private var resolvedTask: MacTaskItem? {
    if case let .task(id) = selection {
      return supervisor.allTasks.first { $0.id == id } ?? supervisor.tasks.first { $0.id == id }
    }
    if let key = directThreadKey {
      return supervisor.tasks.first { $0.sourceMeta?.threadKey == key }
        ?? supervisor.allTasks.first { $0.sourceMeta?.threadKey == key }
    }
    return nil
  }

  private var resolvedActivity: FleetActivityEvent? {
    guard case let .activity(id) = selection else { return nil }
    return fleet.activityEvents.first { $0.id == id }
  }

  private var directThreadKey: String? {
    switch selection {
    case let .question(id):
      return fleet.question(id)?.threadKey
    case let .session(key):
      return key
    case let .task(id):
      return supervisor.allTasks.first(where: { $0.id == id })?.sourceMeta?.threadKey
        ?? supervisor.tasks.first(where: { $0.id == id })?.sourceMeta?.threadKey
    case let .activity(id):
      return fleet.activityEvents.first(where: { $0.id == id })?.threadKey
    }
  }

  private var resolvedThread: FleetThread? {
    directThreadKey.flatMap { fleet.thread($0) }
  }

  private var resolvedDetail: FleetThreadDetail? {
    directThreadKey.flatMap { fleet.details[$0] }
  }

  private var selectionTitle: String {
    if let q = resolvedQuestion { return q.title }
    if let t = resolvedTask { return t.title }
    if let ev = resolvedActivity { return ev.title }
    if let tr = resolvedThread { return tr.name }
    if let dt = resolvedDetail, let t = dt.title, !t.isEmpty { return t }
    return directThreadKey ?? "Inspector"
  }

  private var inspectorKindBadge: String {
    switch selection {
    case .question:
      if let q = resolvedQuestion,
         !SupervisorAttentionCounting.isVisibleCompiledCard(status: fleet.compiledStatus(for: q), needsYou: q.needsYou) {
        return "Update · no decision needed"
      }
      return "Needs your decision"
    case .session: return "Coding Session"
    case .task: return "Board Task"
    case .activity: return "Activity Event"
    }
  }

  private var actorText: String? {
    resolvedQuestion?.actorLabel
      ?? resolvedThread?.actorLabel
      ?? resolvedTask?.sourceMeta?.actor
      ?? resolvedActivity?.actor
  }

  static func isDismissOption(_ text: String) -> Bool {
    text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "dismiss"
  }

  static func deduplicatedLabels(_ labels: [String]) -> [String] {
    let lowerSet = Set(labels.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
    let hasBlocked = lowerSet.contains("state=blocked") || lowerSet.contains("state:blocked")
    return labels.filter { raw in
      let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if hasBlocked && (lower == "state=waiting" || lower == "state:waiting") {
        return false
      }
      return true
    }
  }

  static func signInTarget(for q: FleetQuestion, card: FleetCardBrief?) -> FleetCardSignIn? {
    if let explicit = card?.signIn {
      return explicit
    }
    let keywords = ["sign in", "sign-in", "sso", "play console", "youtube studio", "app store connect", "login"]
    if let res = card?.resources.first(where: { r in
      let hay = "\(r.label ?? "") \(r.url ?? "")".lowercased()
      return keywords.contains { hay.contains($0) }
    }) {
      return FleetCardSignIn(url: res.url, ssoCode: nil, email: nil, host: nil, label: res.label ?? "Open sign-in page")
    }
    let hasSignInOption = q.options.contains { opt in
      let lower = opt.lowercased()
      return lower.contains("sign in") || lower.contains("sign-in") || lower.contains("log in")
    }
    if hasSignInOption {
      return FleetCardSignIn(url: nil, ssoCode: nil, email: nil, host: nil, label: "Open owning chat to sign in")
    }
    return nil
  }

  private var rawLabels: [String] {
    var combined: [String] = []
    if let q = resolvedQuestion { combined.append(contentsOf: q.labels) }
    if let t = resolvedThread { combined.append(contentsOf: t.labels) }
    if let tk = resolvedTask?.tags { combined.append(contentsOf: tk) }
    if let ev = resolvedActivity { combined.append(contentsOf: ev.labels) }
    return Self.deduplicatedLabels(combined)
  }

  private var openChat: FleetOpenChat? {
    resolvedQuestion?.openChat
      ?? resolvedQuestion?.chats.first
      ?? resolvedThread?.openChat
      ?? resolvedDetail?.openChat
  }

  /// A question the inspector's reply field can answer. A clarification is
  /// answered here even without a linked thread: sendWorkspaceQuestionReply
  /// routes it through answerClarification.
  static func acceptsReply(_ q: FleetQuestion) -> Bool {
    q.canReply || q.isClarificationQuestion
  }

  private var canComposeReply: Bool {
    if let q = resolvedQuestion {
      return Self.acceptsReply(q)
    }
    return directThreadKey != nil
  }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      WorkspaceHairline(leadingInset: 0)
      if let q = resolvedQuestion {
        questionDetail(q)
      } else {
        rootStateStrip
        WorkspaceHairline(leadingInset: 0)
        transcriptBody
      }
      if canComposeReply {
        WorkspaceHairline(leadingInset: 0)
        bottomReplyDock
      }
    }
    .background(WorkspaceTheme.canvas)
    .task(id: mergeKey) {
      pendingAdminMerge = nil
      mergeInspection = nil
      inspectedCard = nil
      guard let key = mergeKey, let q = resolvedQuestion else { return }
      let result = await fleet.inspectMerge(q)
      guard !Task.isCancelled, key == mergeKey else { return }
      mergeInspection = result
      inspectedCard = key
    }
    .task(id: directThreadKey ?? "") {
      if let tk = directThreadKey, !tk.isEmpty {
        await fleet.loadDetail(tk)
      }
    }
    .onChange(of: selection) { _, _ in
      showConversation = false
      showPlanDetails = false
      expandedDecision = false
      replyFeedback = nil
      inlineAnswerDraft = nil
      pendingAdminMerge = nil
    }
    .onChange(of: resolvedQuestion?.id) { _, _ in
      replyFeedback = nil
      inlineAnswerDraft = nil
      pendingAdminMerge = nil
    }
    .onChange(of: directThreadKey) { _, _ in
      replyFeedback = nil
      inlineAnswerDraft = nil
      pendingAdminMerge = nil
    }
    .alert(
      "Confirm Admin Merge",
      isPresented: Binding(
        get: { pendingAdminMerge != nil },
        set: { if !$0 { pendingAdminMerge = nil } }
      )
    ) {
      Button("Cancel", role: .cancel) {
        pendingAdminMerge = nil
      }
      Button("Merge (Admin)", role: .destructive) {
        if let pending = pendingAdminMerge {
          pendingAdminMerge = nil
          Task {
            await fleet.confirmAdminMerge(pending.question, consent: pending.consent)
            mergeRefresh += 1
          }
        }
      }
    } message: {
      if let pending = pendingAdminMerge {
        Text("\(pending.detail)\n\nTarget: \(pending.consent.repo)#\(pending.consent.number) (\(String(pending.consent.headSha.prefix(7)))) -> \(pending.consent.baseRef)")
      }
    }
  }

  // MARK: - Needs You decision

  /// One decision, top to bottom: what it is, the goal, situation, why
  /// it needs you, the decision and the recommendation, the actions, then
  /// evidence and (on request) the plan and the conversation.
  private func questionDetail(_ q: FleetQuestion) -> some View {
    let card = fleet.cardBriefs[q.id]
    let digest = q.needsYouDigest(card: card)
    let badge = q.needsYouBadge(card: card)
    let decision = q.decisionPresentation(card: card)
    return ScrollView {
      VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x4) {
        VStack(alignment: .leading, spacing: 6) {
          if let badge {
            Text(badge.text)
              .font(.caption.weight(.medium))
              .foregroundStyle(badge.tone.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 1)
              .background(badge.tone.color.opacity(0.12), in: Capsule())
          }
          Text(digest.title)
            .font(WorkspaceTheme.Typography.headline)
            .foregroundStyle(WorkspaceTheme.ink)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
          if let groupedLabel = card.flatMap({
            InboxGroupedThreadsLabel.format(
              count: $0.groupedCount,
              titles: $0.groupedThreads.compactMap(\.title)
            )
          }) {
            Label("Answer applies to \(groupedLabel)", systemImage: "arrow.triangle.branch")
              .font(.caption.weight(.semibold))
              .foregroundStyle(WorkspaceTheme.live)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(WorkspaceTheme.live.opacity(0.12), in: Capsule())
              .accessibilityIdentifier("inbox-detail-grouped-threads")
          }
          if let meta = questionMeta(q) {
            Text(meta)
              .font(.caption)
              .foregroundStyle(WorkspaceTheme.muted)
              .lineLimit(2)
          }
          if q.blockingCount > 0 {
            WorkspaceBlockingPill(
              summary: q.blockingSummary ?? "Blocking \(q.blockingCount) downstream task\(q.blockingCount == 1 ? "" : "s")"
            )
          }
        }

        let fallbackRepo = resolvedFallbackRepo(question: q, card: card)
        let fallbackPRURL = resolvedFallbackPRURL(card: card)
        let sanitizedBody = Self.sanitizeTranscriptText(q.body)
        let sanitizedContext = q.displayAskContext.map(Self.sanitizeTranscriptText)
        if card?.compiledDecision == nil && card?.kind == "completed" {
          WorkspaceMarkdownContent(
            blocks: WorkspaceMarkdownParser.parse(card?.summary ?? sanitizedBody),
            bodyFont: WorkspaceTheme.Typography.secondary, textColor: WorkspaceTheme.ink
          )
          .equatable()
          .textSelection(.enabled)
        } else if let decision {
          // Goal, Status, Decision, Recommendation, then the buttons.
          NeedsYouDecisionSections(
            presentation: decision,
            style: .full,
            fallbackRepo: fallbackRepo,
            fallbackPRURL: fallbackPRURL,
            fullBody: sanitizedBody.isEmpty ? nil : sanitizedBody,
            askContext: sanitizedContext?.isEmpty == false ? sanitizedContext : nil
          )
        } else {
          NeedsYouSections(digest: digest, kinds: [.goal, .state, .blocker])
          NeedsYouSections(digest: digest, kinds: [.decision, .recommendation])
          let hasFullExtra = (!sanitizedBody.isEmpty && (sanitizedBody.count > 160 || sanitizedBody.contains("\n")))
            || (sanitizedContext?.isEmpty == false)
          if hasFullExtra {
            if expandedDecision {
              VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
                if !sanitizedBody.isEmpty {
                  Text("Full decision details")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(WorkspaceTheme.muted)
                  WorkspaceMarkdownContent(
                    blocks: WorkspaceMarkdownParser.parse(sanitizedBody),
                    bodyFont: WorkspaceTheme.Typography.secondary,
                    textColor: WorkspaceTheme.ink
                  )
                  .equatable()
                  .textSelection(.enabled)
                }
                if let ctx = sanitizedContext, !ctx.isEmpty, ctx != sanitizedBody {
                  Text("Additional context")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(WorkspaceTheme.muted)
                  WorkspaceMarkdownContent(
                    blocks: WorkspaceMarkdownParser.parse(ctx),
                    bodyFont: WorkspaceTheme.Typography.secondary,
                    textColor: WorkspaceTheme.muted
                  )
                  .equatable()
                  .textSelection(.enabled)
                }
              }
              .padding(WorkspaceTheme.Spacing.x3)
              .frame(maxWidth: .infinity, alignment: .leading)
              .workspaceCardSurface(cornerRadius: 10)
            }
            Button {
              expandedDecision.toggle()
            } label: {
              Label(
                expandedDecision ? "Show less" : "Show full decision",
                systemImage: expandedDecision ? "chevron.up" : "chevron.down"
              )
              .font(.caption.weight(.medium))
              .foregroundStyle(WorkspaceTheme.live)
            }
            .buttonStyle(.plain)
          }
        }

        AgentDecisionSource(decision?.isCompiled == true ? nil : card?.originalMessage, excerpt: card?.originalMessageTruncated == true)
          .id(q.id)
        if let itemsCard = fleet.questionItemsCard(for: q) {
          // Several separate questions: each one inline, or one at a time.
          if fleet.walkthroughs[q.id] != nil {
            NeedsYouQuestionWalkthrough(question: q, card: itemsCard)
          } else {
            NeedsYouQuestionList(question: q, card: itemsCard, style: .full) { index in
              fleet.moveWalkthrough(q.id, to: index)
            }
            if let note = fleet.itemNotes[q.id] {
              FleetNoteRow(note: note) { fleet.clearItemNote(q.id) }
            }
          }
        }

        if !q.remainingItemIds.isEmpty {
          Text("More owner questions remain; answer this one before the next is presented.")
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }
        if let answered = q.clarificationAnswer?.trimmingCharacters(in: .whitespacesAndNewlines), !answered.isEmpty {
          Text("Your answer: \(answered)")
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }

        if let target = Self.signInTarget(for: q, card: card) {
          guidedSignInBar(q, target: target, busy: fleet.inFlight.contains(q.id))
        }
        actionStrip
        if let note = fleet.notes[q.id] {
          FleetNoteRow(note: note) { fleet.clearNote(q.id) }
        } else if fleet.cardBriefs[q.id]?.mergeAttempt?.reason != "nothing_to_waive", let note = FleetConsumer.mergeAttemptNote(fleet.cardBriefs[q.id]?.mergeAttempt) {
          // The hub's Merge / Admin Merge of this PR, from any card naming it.
          FleetNoteRow(note: note) {}
        }
        if let decision, q.canReply {
          NeedsYouQuickReplies(replies: decision.quickReplies) { reply in
            Task {
              let note = await fleet.sendWorkspaceQuestionReply(q, message: reply)
              replyFeedback = note
            }
          }
        }

        if let plan = q.plan, planHasDetails(plan) {
          DisclosureGroup(isExpanded: $showPlanDetails) {
            planDetails(plan)
              .padding(.top, 4)
          } label: {
            Text(plan.label ?? "Plan details")
              .font(.caption.weight(.semibold))
              .foregroundStyle(WorkspaceTheme.muted)
          }
        }

        if let decision {
          if !decision.isCompiled {
            // The decision's own links. The agent's raw message stays in the
            // conversation below, not here.
            NeedsYouDecisionEvidence(evidence: decision.evidence)
          }
          if let note = q.reviewNote {
            Text(note)
              .font(.caption)
              .foregroundStyle(WorkspaceTheme.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
        } else if card?.compiledDecision != nil || card?.kind != "completed" {
          NeedsYouSections(digest: digest, kinds: [.evidence])
        }
        if decision?.isCompiled != true, (card?.compiledDecision != nil || card?.kind != "completed"), let url = GitHubPRLink.url(
          fromRef: card?.prRef ?? q.prRef ?? resolvedThread?.prRef ?? resolvedDetail?.pr?.ref,
          fallbackRepo: fallbackRepo,
          explicitURL: fallbackPRURL
        ) {
          Link("Open pull request ↗", destination: url)
            .font(.caption)
        }

        let parsedLabels = SupervisorBoardLabel.extract(from: rawLabels)
        if !parsedLabels.isEmpty {
          WorkspaceLabelChipsRow(
            labels: parsedLabels,
            activeFilters: $activeLabelFilters,
            fallbackRepo: fallbackRepo,
            fallbackPRURL: fallbackPRURL
          )
        }

        if directThreadKey != nil {
          DisclosureGroup(isExpanded: $showConversation) {
            VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x3) {
              threadMessages
            }
            .padding(.top, 4)
          } label: {
            Text(conversationLabel)
              .font(.caption.weight(.semibold))
              .foregroundStyle(WorkspaceTheme.muted)
          }
        }
      }
      .padding(WorkspaceTheme.Spacing.x4)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func resolvedFallbackRepo(question: FleetQuestion?, card: FleetCardBrief?) -> String? {
    for candidate in [
      GitHubPRLink.repo(fromRef: card?.prRef),
      GitHubPRLink.repo(fromRef: question?.prRef),
      GitHubPRLink.repo(fromRef: resolvedThread?.prRef),
      GitHubPRLink.repo(fromRef: resolvedDetail?.pr?.ref),
      GitHubPRLink.repo(fromRef: card?.prUrl),
      GitHubPRLink.repo(fromRef: resolvedThread?.prURL),
      GitHubPRLink.repo(fromRef: resolvedDetail?.pr?.url),
      GitHubPRLink.repo(fromRef: resolvedActivity?.prRef),
      resolvedThread?.repo
    ] {
      if let clean = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty {
        return clean
      }
    }
    return nil
  }

  private func resolvedFallbackPRURL(card: FleetCardBrief?) -> String? {
    card?.prUrl ?? resolvedThread?.prURL ?? resolvedDetail?.pr?.url
  }

  /// "#atlas /Checkout · atlas · Checkout (Codex) · asked 3h ago".
  private func questionMeta(_ q: FleetQuestion) -> String? {
    var parts: [String] = []
    if let project = q.project?.trimmingCharacters(in: .whitespacesAndNewlines), !project.isEmpty {
      parts.append("#\(project)")
    }
    if let label = q.chatLabel ?? openChat?.label, !label.isEmpty { parts.append(label) }
    if let actor = actorText, !actor.isEmpty { parts.append(actor) }
    if let at = q.askedTime.flatMap(FleetWatching.parseDate) {
      parts.append("asked \(FleetThreadSummary.ago(at, now: Date()))")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  private var conversationLabel: String {
    if let count = resolvedDetail?.conversation?.messages.count, count > 0 {
      return "Conversation · \(count) message\(count == 1 ? "" : "s")"
    }
    return "Conversation"
  }

  private func planHasDetails(_ plan: FleetSuggestionPlan) -> Bool {
    let parts = [plan.acceptance, plan.issueDraft?.title, plan.issueDraft?.body]
    return parts.contains { !($0?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) }
  }

  private func planDetails(_ plan: FleetSuggestionPlan) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      if let acceptance = plan.acceptance?.trimmingCharacters(in: .whitespacesAndNewlines), !acceptance.isEmpty {
        Text("Acceptance: \(acceptance)")
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      if let issueTitle = plan.issueDraft?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !issueTitle.isEmpty {
        Text("Issue: \(issueTitle)")
          .font(.caption.weight(.medium))
          .foregroundStyle(WorkspaceTheme.ink)
      }
      if let issueBody = plan.issueDraft?.body?.trimmingCharacters(in: .whitespacesAndNewlines), !issueBody.isEmpty {
        WorkspaceMarkdownContent(
          blocks: WorkspaceMarkdownParser.parse(issueBody),
          bodyFont: WorkspaceTheme.Typography.caption,
          textColor: WorkspaceTheme.muted
        )
        .equatable()
      }
    }
    .textSelection(.enabled)
  }

  private var headerBar: some View {
    HStack(spacing: 8) {
      Text(inspectorKindBadge)
        .font(.caption.weight(.semibold))
        .foregroundStyle(WorkspaceTheme.muted)

      Spacer()

      HStack(spacing: 2) {
        Button {
          onStep(-1)
        } label: {
          Image(systemName: "chevron.up")
            .frame(width: 24, height: 24)
        }
        .buttonStyle(.borderless)
        .disabled(!canStepBackward)
        .help("Previous item")

        Button {
          onStep(1)
        } label: {
          Image(systemName: "chevron.down")
            .frame(width: 24, height: 24)
        }
        .buttonStyle(.borderless)
        .disabled(!canStepForward)
        .help("Next item")
      }

      if let key = directThreadKey, let onOpenFullChat {
        WorkspaceActionButton(small: true) {
          onOpenFullChat(key)
        } label: {
          Label("Full Chat", systemImage: "arrow.up.left.and.arrow.down.right")
        }
        .help("Open full-width live agent chat")
      }

      if let chat = openChat, let btnTitle = FleetChatOpener.buttonTitle(chat) {
        WorkspaceActionButton(small: true) {
          fleet.openChat(chat)
        } label: {
          Text("\(btnTitle) ↗")
        }
      }

      Button {
        onClose()
      } label: {
        Image(systemName: "xmark")
          .font(.caption.weight(.semibold))
          .foregroundStyle(WorkspaceTheme.muted)
          .frame(width: 24, height: 24)
      }
      .buttonStyle(.borderless)
      .help("Close Thread Inspector")
    }
    .padding(.horizontal, WorkspaceTheme.Spacing.x4)
    .padding(.vertical, WorkspaceTheme.Spacing.x2)
    .background(WorkspaceTheme.surface)
  }

  private var rootStateStrip: some View {
    VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x2) {
      Text(selectionTitle)
        .font(WorkspaceTheme.Typography.headline)
        .foregroundStyle(WorkspaceTheme.ink)
        .textSelection(.enabled)

      HStack(spacing: 6) {
        if let actorText, !actorText.isEmpty {
          WorkspaceActorPill(actor: actorText)
        }

        if let tr = resolvedThread,
           let nextLabel = SupervisorQuietCheckFormatter.badge(nextCheckISO: tr.nextCheckAt ?? fleet.nextTickAt) {
          WorkspaceQuietCheckPill(label: nextLabel)
        } else if let nextLabel = SupervisorQuietCheckFormatter.badge(nextCheckISO: fleet.nextTickAt), resolvedQuestion != nil {
          WorkspaceQuietCheckPill(label: nextLabel)
        }

        if let task = resolvedTask {
          let state = SupervisorBoardTaskClassifier.classify(
            status: task.status,
            queue: task.queue,
            hasUnmetDeps: false,
            hasOpenQuestion: resolvedQuestion != nil,
            leaseExpiresAtISO: task.sourceMeta?.agentLease?.expiresAt
          )
          let leaseText = SupervisorBoardTaskClassifier.leaseBadgeText(expiresAtISO: task.sourceMeta?.agentLease?.expiresAt)
          Text(leaseText ?? state.label)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(stateTint(state).opacity(0.14), in: Capsule())
            .foregroundStyle(stateTint(state))
        }
      }

      if let q = resolvedQuestion, q.blockingCount > 0 {
        WorkspaceBlockingPill(
          summary: q.blockingSummary ?? "Blocking \(q.blockingCount) downstream task\(q.blockingCount == 1 ? "" : "s")"
        )
      } else if let blocked = resolvedTask?.sourceMeta?.blockedReason, !blocked.isEmpty {
        WorkspaceBlockingPill(summary: blocked)
      }

      let parsedLabels = SupervisorBoardLabel.extract(from: rawLabels)
      WorkspaceLabelChipsRow(
        labels: parsedLabels,
        activeFilters: $activeLabelFilters,
        fallbackRepo: resolvedFallbackRepo(question: resolvedQuestion, card: resolvedQuestion.flatMap { fleet.cardBriefs[$0.id] }),
        fallbackPRURL: resolvedFallbackPRURL(card: resolvedQuestion.flatMap { fleet.cardBriefs[$0.id] })
      )

      actionStrip
    }
    .padding(WorkspaceTheme.Spacing.x4)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(WorkspaceTheme.surface.opacity(0.65))
  }

  @ViewBuilder
  private func liveMergeControl(_ q: FleetQuestion, key: String) -> some View {
    if inspectedCard != key || isPreviewingAdminMerge {
      ProgressView("Checking PR…").controlSize(.small)
    } else {
      HStack {
        if let target = mergeInspection?.ordinary {
          WorkspaceActionButton(prominent: true, small: true) {
            Task {
              await fleet.mergeCard(q, ordinary: target)
              mergeRefresh += 1
            }
          } label: {
            Label("Merge", systemImage: "arrow.triangle.merge")
          }
          VStack(alignment: .leading, spacing: 2) {
            Text("\(target.prRef) · \(target.headSha.prefix(7))")
            Text("No override needed").foregroundStyle(WorkspaceTheme.muted)
          }
          .font(.caption)
        } else if mergeInspection?.ok == true, mergeInspection?.adminMergeEligible == true, mergeInspection?.status == "review_required" {
          WorkspaceActionButton(small: true) {
            guard !isPreviewingAdminMerge else { return }
            isPreviewingAdminMerge = true
            Task {
              defer { isPreviewingAdminMerge = false }
              let outcome = await fleet.previewAdminMerge(q)
              guard key == mergeKey else { return }
              if let outcome, outcome.ok, let consent = outcome.consent {
                pendingAdminMerge = (question: q, consent: consent, detail: outcome.detail ?? "Waive required review only.")
              } else {
                // A newly clean PR gets a fresh Merge button, never an
                // implicit approval. FleetConsumer owns the single error row.
                if let card = fleet.cardBriefs[q.id], outcome?.matchesInspection(pr: card.prRef, head: card.headSha) == true {
                  mergeInspection = outcome
                } else {
                  mergeRefresh += 1
                }
              }
            }
          } label: {
            Label("Merge (Admin)…", systemImage: "arrow.triangle.merge")
          }
          Text("Waives required review only").font(.caption)
        } else if fleet.notes[q.id] == nil && (fleet.cardBriefs[q.id]?.mergeAttempt == nil || fleet.cardBriefs[q.id]?.mergeAttempt?.reason == "nothing_to_waive") {
          Text(mergeInspection?.detail ?? (mergeInspection?.status == "review_required"
            ? "An approving review is required." : "Couldn’t verify this PR."))
            .font(.caption)
        }
        Button("Refresh PR") {
          fleet.clearNote(q.id)
          mergeRefresh += 1
        }
      }
    }
  }

  @ViewBuilder
  private func guidedSignInBar(_ q: FleetQuestion, target: FleetCardSignIn, busy: Bool) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Image(systemName: "person.badge.key.fill")
          .font(.caption.weight(.semibold))
          .foregroundStyle(WorkspaceTheme.live)
        Text(target.label ?? "Sign in required")
          .font(.caption.weight(.semibold))
          .foregroundStyle(WorkspaceTheme.ink)
        Spacer(minLength: 4)
        if let code = target.ssoCode, !code.isEmpty {
          Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(code, forType: .string)
          } label: {
            Label(code, systemImage: "doc.on.doc")
              .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
          }
          .buttonStyle(.borderless)
          .foregroundStyle(WorkspaceTheme.live)
          .help("Copy SSO device code")
        }
      }
      let details = [
        target.email.map { "Account: \($0)" },
        target.host.map { "Where: \($0)" }
      ].compactMap { $0 }.joined(separator: " · ")
      if !details.isEmpty {
        Text(details)
          .font(.caption2)
          .foregroundStyle(WorkspaceTheme.muted)
      }
      HStack(spacing: 8) {
        if let urlStr = target.url, let url = URL(string: urlStr), url.scheme?.lowercased() == "https" {
          WorkspaceActionButton(prominent: true, small: true) {
            if let code = target.ssoCode, !code.isEmpty {
              NSPasteboard.general.clearContents()
              NSPasteboard.general.setString(code, forType: .string)
            }
            NSWorkspace.shared.open(url)
          } label: {
            Label(target.label ?? "Open Sign-in Page", systemImage: "arrow.up.right.square")
          }
        } else if let tk = directThreadKey, let onOpenFullChat {
          WorkspaceActionButton(prominent: true, small: true) {
            onOpenFullChat(tk)
          } label: {
            Label("Open Chat to Sign In", systemImage: "arrow.up.left.and.arrow.down.right")
          }
        }
        WorkspaceActionButton(small: true) {
          Task { await fleet.submitCustomAnswer(q, text: "I've signed in — please verify and continue.") }
        } label: {
          Text("I've Signed In — Resume")
        }
        .disabled(busy)
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .workspaceCardSurface(cornerRadius: 10)
  }

  @ViewBuilder
  private var actionStrip: some View {
    if let q = resolvedQuestion, let card = fleet.cardBriefs[q.id], card.compiledDecision == nil, card.kind == "completed" {
      HStack {
        if let url = GitHubPRLink.url(fromRef: card.prRef ?? q.prRef, explicitURL: card.prUrl) {
          Link("Open PR ↗", destination: url)
        } else if card.primaryAction?.op == "archive_session" {
          Button("Archive Chat…") { archiveQuestion = q }
            .disabled(fleet.inFlight.contains(q.id))
            .confirmationDialog("Archive this chat in Paseo?", isPresented: Binding(
              get: { archiveQuestion?.id == q.id }, set: { if !$0 { archiveQuestion = nil } }
            ), presenting: archiveQuestion) { target in
              Button("Archive Chat", role: .destructive) {
                Task { await fleet.actOnCard(target, op: "archive_session", confirmedArchive: true) }
              }
              Button("Cancel", role: .cancel) {}
            } message: { target in
              Text("This hides “\(target.title)” from active coding sessions.")
            }
        }
        WorkspaceActionButton(small: true) {
          Task { await fleet.dismiss(q) }
        } label: {
          Text(card.primaryAction?.op == "dismiss" ? card.primaryAction?.label ?? "Archive summary" : "Dismiss update")
        }
        .disabled(fleet.inFlight.contains(q.id))
      }
    } else if let q = resolvedQuestion {
      let card = fleet.cardBriefs[q.id]
      // A merge of this PR running from any card holds this card's buttons.
      let busy = fleet.inFlight.contains(q.id) || fleet.stillSending.contains(q.id) || card?.mergeAttempt?.isPending == true
      VStack(alignment: .leading, spacing: 8) {
        if q.kind == "native-command-handoff", let approvalId = q.approvalId {
          HStack(spacing: 8) {
            WorkspaceActionButton(prominent: true, small: true) {
              Task {
                await fleet.resolveCodingApproval(
                  question: q,
                  approvalId: approvalId,
                  decision: "approve",
                  expectedRevision: q.approvalRevision
                )
              }
            } label: {
              Label("Approve Command", systemImage: "checkmark.shield.fill")
            }
            .disabled(busy)
            WorkspaceActionButton(small: true) {
              Task {
                await fleet.resolveCodingApproval(
                  question: q,
                  approvalId: approvalId,
                  decision: "deny",
                  expectedRevision: q.approvalRevision
                )
              }
            } label: {
              Text("Deny")
            }
            .disabled(busy)
            if let tk = directThreadKey, let onOpenFullChat {
              WorkspaceActionButton(small: true) {
                onOpenFullChat(tk)
              } label: {
                Text("Open Full Chat")
              }
            }
          }
        }
        if let key = mergeKey {
          liveMergeControl(q, key: key)
            .disabled(busy || isPreviewingAdminMerge)
        }
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 6) { optionButtons(q, busy: busy) }
          VStack(alignment: .leading, spacing: 6) { optionButtons(q, busy: busy) }
        }
        if let draftConfig = inlineAnswerDraft {
          NeedsYouInlineAnswerComposer(
            draftConfig: draftConfig,
            isBusy: busy,
            onSubmit: { answer in
              inlineAnswerDraft = nil
              Task { await fleet.submitCustomAnswer(q, text: answer) }
            },
            onCancel: {
              inlineAnswerDraft = nil
            }
          )
        }
        HStack(spacing: 10) {
          Button {
            if inlineAnswerDraft != nil {
              inlineAnswerDraft = nil
            } else {
              inlineAnswerDraft = NeedsYouInlineAnswerDraft.forOption(
                label: nil,
                headline: q.decisionHeadline ?? q.title
              )
            }
          } label: {
            Label(inlineAnswerDraft == nil ? "Custom answer…" : "Hide custom answer", systemImage: "square.and.pencil")
          }
          .buttonStyle(.borderless)
          .font(.caption.weight(.medium))
          .foregroundStyle(WorkspaceTheme.ink)
          .disabled(busy)

          Button("Ask Supervisor") {
            onOpenQuestionInChat(q)
          }
          .buttonStyle(.borderless)
          .font(.caption.weight(.medium))
          .foregroundStyle(WorkspaceTheme.live)

          Spacer(minLength: 0)
          Button("Dismiss") {
            Task { await fleet.dismiss(q) }
          }
          .buttonStyle(.borderless)
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.muted)
          .disabled(busy)
        }
      }
    } else if let task = resolvedTask {
      HStack(spacing: 8) {
        if task.sourceMeta?.threadKey == nil && !["completed", "cancelled"].contains(task.status.lowercased()) {
          WorkspaceActionButton(prominent: true, small: true) {
            onClaimTask(task)
          } label: {
            Label("Claim in Paseo", systemImage: "bolt.fill")
          }
        }
        if !["completed", "cancelled", "done"].contains(task.status.lowercased()) {
          WorkspaceActionButton(small: true) {
            Task { await supervisor.completeTask(task.id) }
          } label: {
            Label("Complete", systemImage: "checkmark")
          }
        }
        if let desc = task.description ?? task.notes, !desc.isEmpty {
          Text(desc)
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.muted)
            .lineLimit(1)
        }
      }
    } else if let tr = resolvedThread {
      let busy = fleet.threadInFlight.contains(tr.key)
      HStack(spacing: 8) {
        if tr.watch?.group == "push", tr.muted == nil, tr.pushPreview != nil {
          WorkspaceActionButton(prominent: true, small: true) {
            Task { await fleet.pushNow(tr.key) }
          } label: {
            Text("Push now")
          }
          .disabled(busy || tr.pushing)
        }
        WorkspaceActionButton(small: true) {
          Task {
            if tr.muted != nil {
              await fleet.unmute(tr.key)
            } else {
              await fleet.mute(tr.key)
            }
          }
        } label: {
          Text(tr.muted != nil ? "Unmute" : "Mute 24h")
        }
        .disabled(busy)

        WorkspaceActionButton(small: true) {
          onPromoteSessionToTask(tr)
        } label: {
          Label("Link Task", systemImage: "checklist")
        }
      }
    }
  }

  @ViewBuilder
  private func optionButtons(_ q: FleetQuestion, busy: Bool) -> some View {
    if let itemsCard = fleet.questionItemsCard(for: q) {
      // Several questions: one button opens the walkthrough. No option, and
      // no "answer all" or "accept recommendations", answers the group.
      if fleet.walkthroughs[q.id] == nil {
        NeedsYouReviewQuestionsButton(question: q, card: itemsCard)
      }
    } else if let decision = q.decisionPresentation(card: fleet.cardBriefs[q.id]) {
      // One button per option, the recommended one prominent.
      let buttons = decision.buttons.filter {
        !Self.isDismissOption($0.label)
          && !Self.isDismissOption($0.value)
          && (mergeKey == nil || (!$0.adminBypass && Self.mergeOp(option: $0.value, card: fleet.cardBriefs[q.id]) == nil))
      }
      NeedsYouDecisionButtons(buttons: buttons, inFlightOption: fleet.inFlightOption[q.id]) { button in
        if button.needsCustomInput {
          inlineAnswerDraft = NeedsYouInlineAnswerDraft.forButton(button, headline: q.decisionHeadline ?? q.title)
        } else {
          inlineAnswerDraft = nil
          Task { await fleet.answer(q, option: button.value) }
        }
      }
      .disabled(busy)
    } else {
      legacyOptionButtons(q, busy: busy)
    }
  }

  @ViewBuilder
  private func legacyOptionButtons(_ q: FleetQuestion, busy: Bool) -> some View {
    let cardActions = fleet.cardBriefs[q.id]?.allActions ?? []
    let options = q.tappableOptions.filter { option in
      !Self.isDismissOption(option)
        && (mergeKey == nil || (Self.mergeOp(option: option, card: fleet.cardBriefs[q.id]) == nil
          && !option.localizedCaseInsensitiveContains("admin merge")
          && !option.localizedCaseInsensitiveContains("merge (admin)")))
    }
    ForEach(Array(options.prefix(4).enumerated()), id: \.offset) { idx, opt in
      let label = q.label(for: opt)
      let matchingAction = cardActions.first {
        FleetDecisionPresentation.normalized($0.value ?? "") == FleetDecisionPresentation.normalized(opt)
          || FleetDecisionPresentation.normalized($0.label ?? "") == FleetDecisionPresentation.normalized(label)
      }
      let requiresInput = NeedsYouInputDetector.requiresCustomInput(label: label, explicitFlag: matchingAction?.requiresInput)
      let handlesLocally = opt == "Answer question" || (opt == "Review plan" && q.plan != nil) || requiresInput
      let isSendingThis = fleet.inFlightOption[q.id] == opt
      WorkspaceActionButton(prominent: idx == 0 && !q.risky, small: true) {
        if opt == "Answer question" {
          inlineAnswerDraft = NeedsYouInlineAnswerDraft.forOption(
            label: label,
            action: matchingAction,
            headline: q.decisionHeadline ?? q.title
          )
        } else if opt == "Review plan", q.plan != nil {
          showPlanDetails.toggle()
        } else if requiresInput {
          inlineAnswerDraft = NeedsYouInlineAnswerDraft.forOption(
            label: label,
            action: matchingAction,
            headline: q.decisionHeadline ?? q.title
          )
        } else if let op = Self.mergeOp(option: opt, card: fleet.cardBriefs[q.id]) {
          // "merge" on a PR's merge card is its guarded Merge, never an answer.
          Task { await fleet.mergeCard(q, op: op, optionKey: opt) }
        } else {
          inlineAnswerDraft = nil
          Task { await fleet.answer(q, option: opt) }
        }
      } label: {
        if isSendingThis {
          HStack(spacing: 5) {
            ProgressView()
              .controlSize(.mini)
            Text("Sending…")
          }
        } else {
          HStack(spacing: 4) {
            Text(label)
              .fixedSize()
            if requiresInput {
              Image(systemName: "pencil.line")
                .font(.caption2.weight(.semibold))
                .accessibilityHidden(true)
            }
          }
        }
      }
      .disabled(busy && !handlesLocally)
    }
  }

  /// The card op a "merge" option stands for on a PR merge card, or nil
  /// when the option is a plain answer.
  static func mergeOp(option: String, card: FleetCardBrief?) -> String? {
    let words: Set<String> = ["merge", "merge now", "merge pr", "merge it", "ship", "ship it"]
    guard words.contains(option.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()), let card, card.prRef != nil else { return nil }
    let ops = card.allActions.compactMap { $0.op?.lowercased() }
    if ops.contains("merge") { return "merge" }
    if ops.contains("merge_and_deploy") { return "merge" }
    return nil
  }

  static func sanitizeTranscriptText(_ raw: String) -> String {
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

  static func dedupedMessages(_ list: [FleetConversationMessage], cap: Int? = nil) -> [FleetConversationMessage] {
    var out: [FleetConversationMessage] = []
    out.reserveCapacity(list.count)
    var prevNorm: String? = nil
    var prevOwner: Bool? = nil
    for msg in list {
      let cleaned = sanitizeTranscriptText(msg.text)
      guard !cleaned.isEmpty else { continue }
      let norm = cleaned.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      if prevOwner == msg.isOwner, prevNorm == norm {
        continue
      }
      prevOwner = msg.isOwner
      prevNorm = norm
      out.append(msg)
    }
    if let cap, cap > 0, out.count > cap {
      return Array(out.suffix(cap))
    }
    return out
  }

  private var transcriptBody: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x3) {
          if let q = resolvedQuestion, !q.body.isEmpty {
            WorkspaceMarkdownContent(
              blocks: WorkspaceMarkdownParser.parse(Self.sanitizeTranscriptText(q.body)),
              bodyFont: WorkspaceTheme.Typography.secondary,
              textColor: WorkspaceTheme.ink
            )
            .equatable()
            .padding(WorkspaceTheme.Spacing.x3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .workspaceCardSurface(cornerRadius: 12)
          } else if let ev = resolvedActivity, let detail = ev.detail, !detail.isEmpty {
            WorkspaceMarkdownContent(
              blocks: WorkspaceMarkdownParser.parse(Self.sanitizeTranscriptText(detail)),
              bodyFont: WorkspaceTheme.Typography.secondary,
              textColor: WorkspaceTheme.ink
            )
            .equatable()
            .padding(WorkspaceTheme.Spacing.x3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .workspaceCardSurface(cornerRadius: 12)
          } else if let task = resolvedTask, let desc = task.description ?? task.notes, !desc.isEmpty {
            WorkspaceMarkdownContent(
              blocks: WorkspaceMarkdownParser.parse(desc),
              bodyFont: WorkspaceTheme.Typography.secondary,
              textColor: WorkspaceTheme.ink
            )
            .equatable()
            .padding(WorkspaceTheme.Spacing.x3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .workspaceCardSurface(cornerRadius: 12)
          }

          threadMessages
          Color.clear.frame(height: 1).id("inspector-transcript-bottom")
        }
        .padding(WorkspaceTheme.Spacing.x4)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .onAppear {
        proxy.scrollTo("inspector-transcript-bottom", anchor: .bottom)
      }
      .onChange(of: directThreadKey) { _, _ in
        proxy.scrollTo("inspector-transcript-bottom", anchor: .bottom)
      }
      .onChange(of: resolvedDetail?.conversation?.messages.last?.id) { _, _ in
        proxy.scrollTo("inspector-transcript-bottom", anchor: .bottom)
      }
    }
  }

  /// The linked thread's recent turns, or its last agent message.
  @ViewBuilder
  private var threadMessages: some View {
    if let key = directThreadKey {
      if fleet.detailLoading.contains(key) && resolvedDetail?.conversation == nil {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Loading live thread…")
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }
      }
      if let rawMessages = resolvedDetail?.conversation?.messages, !rawMessages.isEmpty {
        let messages = Self.dedupedMessages(rawMessages)
        ForEach(messages) { msg in
          messageCard(
            speaker: msg.displaySpeaker,
            isOwner: msg.isOwner,
            atISO: msg.at,
            text: Self.sanitizeTranscriptText(msg.text)
          )
        }
      } else if let excerpt = resolvedDetail?.lastAgentText ?? resolvedThread?.lastAgentText ?? resolvedQuestion?.displayAskContext,
                !excerpt.isEmpty {
        messageCard(
          speaker: actorText ?? "Agent",
          isOwner: false,
          atISO: resolvedThread?.lastAgentAt,
          text: Self.sanitizeTranscriptText(excerpt)
        )
      } else if !fleet.detailLoading.contains(key) {
        Text("No transcript turns loaded yet.")
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.muted)
      }
    }
  }

  private func messageCard(speaker: String, isOwner: Bool, atISO: String?, text: String) -> some View {
    let milestones = SupervisorMilestoneParser.parse(from: text)
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        WorkspaceActorPill(actor: speaker, isOwner: isOwner)
        Spacer()
        if let at = atISO.flatMap(FleetWatching.parseDate) {
          Text(FleetThreadSummary.ago(at, now: Date()))
            .font(.caption2)
            .foregroundStyle(WorkspaceTheme.muted)
        }
      }
      WorkspaceMilestoneStrip(milestones: milestones)
      WorkspaceMarkdownContent(
        blocks: WorkspaceMarkdownParser.parse(FleetThreadSummary.tail(text, 4000)),
        bodyFont: WorkspaceTheme.Typography.secondary,
        textColor: WorkspaceTheme.ink
      )
      .equatable()
      .textSelection(.enabled)
    }
    .padding(WorkspaceTheme.Spacing.x3)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      isOwner ? WorkspaceTheme.live.opacity(0.08) : WorkspaceTheme.surface,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5)
    )
  }

  private var bottomReplyDock: some View {
    let canSend = !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachedImages.isEmpty
    return VStack(alignment: .leading, spacing: 6) {
      if let replyFeedback {
        FleetNoteRow(note: replyFeedback) { self.replyFeedback = nil }
      }
      if !queuedReplies.isEmpty {
        HStack(spacing: 6) {
          Label("\(queuedReplies.count) queued", systemImage: "tray.and.arrow.down")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(WorkspaceTheme.live)
          Spacer()
        }
      }
      if !attachedImages.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(attachedImages) { img in
              Image(nsImage: img.preview)
                .resizable()
                .scaledToFill()
                .frame(width: 44, height: 44)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
          }
        }
      }
      HStack(alignment: .center, spacing: 6) {
        Button {
          showAttachMenu.toggle()
        } label: {
          Image(systemName: "plus")
            .font(.system(size: 12, weight: .semibold))
            .frame(width: 26, height: 26)
            .background(WorkspaceTheme.muted.opacity(0.14), in: Circle())
        }
        .buttonStyle(.plain)
        .popover(isPresented: $showAttachMenu, arrowEdge: .top) {
          VStack(alignment: .leading, spacing: 4) {
            Button("Photo or Screenshot…") {
              showAttachMenu = false
              let picked = WorkspaceImageAttachment.pickImages(limit: max(1, WorkspaceImageAttachment.maxAttachments - attachedImages.count))
              for item in picked where !attachedImages.contains(item) && attachedImages.count < WorkspaceImageAttachment.maxAttachments {
                attachedImages.append(item)
              }
            }
            .buttonStyle(.plain)
            .padding(6)

            Button("Paste Image") {
              showAttachMenu = false
              let pasted = WorkspaceImageAttachment.fromPasteboard(limit: max(1, WorkspaceImageAttachment.maxAttachments - attachedImages.count))
              for item in pasted where !attachedImages.contains(item) && attachedImages.count < WorkspaceImageAttachment.maxAttachments {
                attachedImages.append(item)
              }
            }
            .buttonStyle(.plain)
            .padding(6)
          }
          .padding(4)
        }

        TextField(
          resolvedQuestion != nil ? "Reply or unblock directly…" : "Message this session…",
          text: $draftText,
          axis: .vertical
        )
        .shiftReturnInsertsNewline()
        .focused($replyFocused)
        .textFieldStyle(.plain)
        .font(WorkspaceTheme.Typography.secondary)
        .lineLimit(1...4)
        .onSubmit { sendFromInspector() }

        Button {
          sendFromInspector()
        } label: {
          if isSending && !canSend {
            ProgressView().controlSize(.small).frame(width: 26, height: 26)
          } else {
            Image(systemName: "arrow.up")
              .font(.system(size: 11, weight: .bold))
              .foregroundStyle(.white)
              .frame(width: 26, height: 26)
              .background(canSend ? WorkspaceTheme.live : WorkspaceTheme.muted.opacity(0.35), in: Circle())
          }
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .help(isSending ? "Queue next reply" : "Send reply")
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .workspaceGlassCapsule(cornerRadius: 16, focused: false)
    }
    .padding(WorkspaceTheme.Spacing.x3)
    .background(WorkspaceTheme.surface)
  }

  private func sendFromInspector() {
    let clean = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
    let imgs = attachedImages
    guard !clean.isEmpty || !imgs.isEmpty else { return }
    let text = clean.isEmpty ? "Please inspect the attached image(s)." : clean
    draftText = ""
    attachedImages = []
    replyFeedback = nil

    if isSending {
      queuedReplies.append(
        QueuedSupervisorMessage(id: "iq-\(UUID().uuidString)", text: text, focusedCardId: nil, attachments: imgs)
      )
      return
    }

    isSending = true
    Task {
      defer { isSending = false }
      var curText = text
      var curImgs = imgs
      while true {
        let note: FleetNote
        if let q = resolvedQuestion {
          note = await fleet.sendWorkspaceQuestionReply(q, message: curText, images: curImgs.map(\.fleetPayload))
        } else if let key = directThreadKey {
          note = await fleet.sendWorkspaceThreadReply(threadKey: key, message: curText, images: curImgs.map(\.fleetPayload))
          await fleet.loadDetail(key)
        } else {
          note = FleetNote(text: "No linked thread target.", isError: true)
        }
        replyFeedback = note
        guard !queuedReplies.isEmpty else { break }
        let next = queuedReplies.removeFirst()
        curText = next.text
        curImgs = next.attachments
      }
    }
  }

  private func stateTint(_ state: SupervisorBoardTaskState) -> Color {
    switch state {
    case .blocked: return WorkspaceTheme.alert
    case .claimed: return WorkspaceTheme.live
    case .waiting: return WorkspaceTheme.caution
    case .ready: return .blue
    case .done, .all: return WorkspaceTheme.muted
    }
  }
}
