import SupervisorChannelsKit
import SwiftUI

// Needs You on iPhone and iPad: compact native list rows (what needs a
// decision and one line of why) that push one decision screen (goal, where
// it stands, why it needs you, the decision, actions, then evidence and the
// conversation). On a wide layout the same screen sits beside the list. The
// same SupervisorNeedsYouDigest drives the Mac inspector.

extension SupervisorCard {
    var needsYouDigest: SupervisorNeedsYouDigest {
        if let compiled = compiledDecision {
            return SupervisorNeedsYouDigest(compiledDecision: compiled)
        }
        let pr = prContext?.ref ?? prRef
        let prEvidence = pr.map {
            GitHubPRLink.markdown(ref: $0, fallbackRepo: repo, explicitURL: prContext?.url ?? prUrl)
        }
        // Current state leads when present; otherwise what changed.
        let current = brief?.currentState
        let changed = brief?.whatChanged ?? summary
        return SupervisorNeedsYouDigest(
            headline: headline,
            goal: brief?.context,
            state: current ?? changed,
            blocker: decisionFact,
            decision: brief?.decision,
            recommendation: recommendation ?? plan?.nextAction,
            evidence: [current == nil ? nil : changed, agentSummary, prEvidence]
        )
    }

    var needsYouBadge: SupervisorNeedsYouBadge? {
        SupervisorNeedsYouBadge.make(kind: kind, risky: risky, ciState: ciState)
    }

    var needsYouProject: String {
        SupervisorChannelGrouping.normalizeProject(explicit: project, repo: repo, workspace: workspace)
    }

    /// "/Checkout · 3h ago": where it is and how long it has waited.
    func needsYouMeta(now: Date = Date()) -> String? {
        let leaf = subchannel.flatMap { $0.split(separator: "/").last.map(String.init) }
        let parts = [leaf.map { "/\($0)" }, noticedAt.map { SupervisorFormat.agoPhrase($0, now: now) }].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var needsYouPullRequestURL: URL? {
        GitHubPRLink.url(
            fromRef: prContext?.ref ?? prRef,
            fallbackRepo: repo,
            explicitURL: prContext?.url ?? prUrl
        )
    }
}

extension SupervisorNeedsYouBadge.Tone {
    var color: Color {
        switch self {
        case .neutral: return Theme.muted
        case .caution: return Theme.caution
        case .alert: return Theme.alert
        }
    }
}

/// What one decision offers, in the order the detail shows it: the decision
/// itself (the agent's options, or the card's primary action), replying in
/// the Supervisor chat, and dismissing.
struct NeedsYouActions: Equatable {
    let decisions: [SupervisorCardAction]
    let canReply: Bool
    /// "Answer question": the answer is typed, in the Supervisor chat, so
    /// replying there is the decision. It is never sent as an answer.
    let answersInChat: Bool
    /// "Review plan" on a suggestion with a plan: reveals the plan here. It
    /// is not an answer (the hub keeps the question open, and sending it
    /// would hide the card without showing the plan).
    let reviewsPlan: Bool
    /// Later snoozes the card (never confirmed); nil on a notice.
    let later: SupervisorCardAction?
    /// Dismiss closes it for good (confirmed first); "Done" on a notice.
    let dismiss: SupervisorCardAction

    init(card: SupervisorCard) {
        let hasThread = card.threadKey != nil || !card.threadKeys.isEmpty
        let op = card.primaryAction?.op
        let isCompletion = card.kind == "completed" || op == "open_chat"
        let isExplicitAction = ["merge_ready", "pr_ready", "ci_failed", "preference"].contains(card.kind ?? "")
            || ["merge", "fix_ci", "preference", "set_preference"].contains(op ?? "")
        let dismissAction = SupervisorCardAction(op: "dismiss", label: "Dismiss…", value: "dismiss", destructive: true)
        let isPreference = CardFollowUp.isPreference(card)
        later = (isCompletion || isPreference) ? nil : CardFollowUp.later
        var answersInChat = false
        var reviewsPlan = false

        if let compiled = card.compiledDecision, !compiled.options.isEmpty, !card.hasQuestionWalkthrough {
            decisions = compiled.options.map { opt in
                let label = DecisionContract.cleanLabel(opt.label.isEmpty ? opt.value : opt.label)
                return SupervisorCardAction(
                    op: "answer",
                    label: label,
                    value: opt.value.isEmpty ? opt.label : opt.value,
                    destructive: opt.adminBypass,
                    recommended: opt.recommended,
                    adminBypass: opt.adminBypass,
                    requiresInput: opt.requiresInput,
                    inputPrompt: opt.inputPrompt
                )
            }
            dismiss = isPreference ? CardFollowUp.keep(for: card) : dismissAction
        } else if isCompletion {
            decisions = []
            let archiveLabel = op == "dismiss" ? card.primaryAction?.label : nil
            dismiss = SupervisorCardAction(op: "dismiss", label: archiveLabel ?? "Dismiss update", value: "dismiss")
        } else if card.hasQuestionWalkthrough || DecisionContract.walkthroughOps.contains((op ?? "").lowercased()) {
            // Answered question by question in the walkthrough; "Review N
            // questions" is not an answer and is never sent as one.
            decisions = []
            dismiss = dismissAction
        } else if isExplicitAction, let primary = card.primaryAction, !primary.label.isEmpty {
            let extra = card.extraActions.first { $0.op != "defer" && $0.op != "dismiss" && !$0.destructive && !$0.label.isEmpty }
            decisions = ([primary] + (extra.map { [$0] } ?? [])).filter { !card.replacesMerge($0) }
            // Later is offered on its own; Dismiss is always the real,
            // confirmed dismiss, never a relabelled Later. A preference
            // prompt keeps its own "Keep current" (the hub records it).
            dismiss = isPreference ? CardFollowUp.keep(for: card) : dismissAction
        } else {
            let localOptions = card.options.filter { option in
                if card.replacesMerge(option) { return false }
                switch option.lowercased() {
                case "answer question":
                    answersInChat = true
                    return false
                case "review plan" where card.plan != nil:
                    reviewsPlan = true
                    return false
                default:
                    return true
                }
            }
            let options = localOptions
                .filter { !$0.isEmpty && $0.lowercased() != "open thread" && $0.lowercased() != "dismiss" }
                .map { SupervisorCardAction(op: "answer", label: Self.capitalizedFirst($0), value: $0) }
            if !options.isEmpty {
                decisions = Array(options)
            } else if !answersInChat && !reviewsPlan,
                      let primary = card.primaryAction, !primary.label.isEmpty, primary.op != "dismiss", !card.replacesMerge(primary) {
                decisions = [primary]
            } else {
                decisions = []
            }
            dismiss = dismissAction
        }
        canReply = card.canReply || hasThread || answersInChat
        self.answersInChat = answersInChat
        self.reviewsPlan = reviewsPlan
    }

    private static func capitalizedFirst(_ text: String) -> String {
        guard let first = text.first else { return text }
        return first.uppercased() + text.dropFirst()
    }
}

/// One Needs You row: a title, one line of why, and a quiet meta line.
struct NeedsYouRowLabel: View {
    let card: SupervisorCard
    let reason: String?
    var isUpdate: Bool = false

    @ScaledMetric(relativeTo: .subheadline) private var dotSize: CGFloat = 7

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            statusMark
            VStack(alignment: .leading, spacing: 3) {
                let rowTitle = DecisionContract.clean(card.compiledDecision?.title) ?? card.headline
                Text(rowTitle)
                    .font(.subheadline.weight(isUpdate ? .regular : .semibold))
                    .foregroundStyle(isUpdate ? Theme.muted : Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
                if let reason, !reason.isEmpty {
                    Text(reason)
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                }
                let badge = isUpdate ? nil : card.needsYouBadge
                let meta = card.needsYouMeta()
                if badge != nil || meta != nil {
                    HStack(spacing: 6) {
                        if let badge {
                            Text(badge.text)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(badge.tone.color)
                        }
                        if let meta {
                            Text(meta)
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var statusMark: some View {
        if isUpdate {
            Image(systemName: "checkmark.circle")
                .font(.footnote)
                .foregroundStyle(Theme.muted)
                .accessibilityHidden(true)
        } else {
            Circle()
                .fill(dotColor)
                .frame(width: dotSize, height: dotSize)
                .accessibilityHidden(true)
        }
    }

    private var dotColor: Color {
        switch card.needsYouBadge?.tone {
        case .alert?: return Theme.alert
        case .caution?: return Theme.caution
        default: return Theme.muted.opacity(0.5)
        }
    }
}

extension SupervisorCardAction {
    /// True when tapping this button should open the guided Answer Composer
    /// rather than firing the placeholder label verbatim.
    var needsCustomInput: Bool {
        NeedsYouInputDetector.requiresCustomInput(label: label, explicitFlag: requiresInput)
    }
}

/// Request state for presenting the guided Answer Composer sheet on iOS.
struct NeedsYouAnswerComposerRequest: Identifiable, Equatable {
    let id: String
    let card: SupervisorCard
    let action: SupervisorCardAction?

    init(card: SupervisorCard, action: SupervisorCardAction? = nil) {
        self.id = "\(card.id)::\(action?.label ?? "__custom__")"
        self.card = card
        self.action = action
    }

    var prompt: String {
        NeedsYouInputDetector.suggestedPrompt(for: action?.label, explicitPrompt: action?.inputPrompt)
    }

    var placeholder: String {
        if let explicit = action?.inputPlaceholder?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            return explicit
        }
        return NeedsYouInputDetector.suggestedPlaceholder(
            for: action?.label ?? "",
            headline: card.decisionHeadline ?? card.headline
        )
    }

    var contextSummary: String? {
        if let compiled = card.compiledDecision {
            for raw in [compiled.ask, compiled.blocker, compiled.situation] {
                if let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                    return text
                }
            }
        }
        let candidates = [
            card.decisionView?.decision.question,
            card.brief?.decision,
            card.decisionFact,
            card.summary,
            card.brief?.currentState,
            card.agentSummary,
        ]
        for raw in candidates {
            if let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                return text
            }
        }
        return nil
    }
}

/// Guided Answer Composer sheet shown when the owner taps an input-seeking
/// decision button (e.g., "Choose a domain") or "Type custom answer…".
struct NeedsYouAnswerComposerSheet: View {
    let request: NeedsYouAnswerComposerRequest
    let isBusy: Bool
    let onSend: (String) -> Void
    let onCancel: () -> Void

    @State private var draft = ""
    @FocusState private var isFocused: Bool

    private var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(request.card.decisionHeadline ?? request.card.headline)
                            .font(.headline)
                            .foregroundStyle(Theme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        if let context = request.contextSummary {
                            Text(context)
                                .font(.subheadline)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                    VStack(alignment: .leading, spacing: 8) {
                        Text(request.prompt)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .fixedSize(horizontal: false, vertical: true)

                        TextField(request.placeholder, text: $draft, axis: .vertical)
                            .lineLimit(3...8)
                            .focused($isFocused)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled(false)
                            .textFieldStyle(.roundedBorder)
                            .accessibilityIdentifier("needs-you-answer-input")
                    }

                    Button {
                        guard !trimmedDraft.isEmpty else { return }
                        onSend(trimmedDraft)
                    } label: {
                        HStack {
                            Spacer()
                            if isBusy {
                                ProgressView()
                                    .tint(.white)
                            } else {
                                Text("Send Answer")
                                    .font(.headline)
                            }
                            Spacer()
                        }
                        .padding(.vertical, 12)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(trimmedDraft.isEmpty || isBusy ? Theme.muted.opacity(0.35) : Theme.live)
                        )
                        .foregroundStyle(.white)
                    }
                    .buttonStyle(.plain)
                    .disabled(trimmedDraft.isEmpty || isBusy)
                    .accessibilityIdentifier("needs-you-answer-send")
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Theme.canvas)
            .navigationTitle("Your Answer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                        .accessibilityIdentifier("needs-you-answer-cancel")
                }
            }
            .onAppear {
                isFocused = true
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("needs-you-answer-composer")
    }
}

/// The one decision screen: pushed on iPhone, beside the list when wide.
struct NeedsYouDetailView: View {
    /// Nil once the decision was answered or dismissed elsewhere.
    let card: SupervisorCard?
    let isBusy: Bool
    /// False beside the list, where the screen keeps its own title.
    var showsTitle: Bool = true
    var actionCompleted: Bool = false
    var partialDeliveryWarning: String? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.layoutDirection) private var layoutDirection
    let onAct: (SupervisorCard, SupervisorCardAction) -> Void
    let onReplyInChat: (SupervisorCard) -> Void
    let onOpenContext: (SupervisorCard) -> Void
    var onOpenAgentChat: ((SupervisorCard) -> Void)? = nil
    var stepCaption: String? = nil
    var onStepPrevious: (() -> Void)? = nil
    var onStepNext: (() -> Void)? = nil

    @State private var showsPlan = false
    @State private var pendingAnswerRequest: NeedsYouAnswerComposerRequest?
    @State private var inlineAnswerDraft = ""
    @State private var browserTakeoverCard: SupervisorCard?

    var body: some View {
        GeometryReader { geometry in
            let fold = DuoLayout.division(in: geometry, layoutDirection: layoutDirection)
            let isTabletop = fold.map { $0.width > $0.height && $0.minY > 0 && $0.maxY < geometry.size.height } ?? false
            if let card {
                if isTabletop, let fold {
                    tabletopContent(card, topHeight: fold.minY, hingeHeight: fold.height)
                } else {
                    content(card)
                }
            } else {
                ContentUnavailableView(
                    "No longer waiting",
                    systemImage: "checkmark.circle",
                    description: Text("This was answered or dismissed.")
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .modifier(DecisionTitle(isShown: showsTitle))
        .toolbar {
            if onStepPrevious != nil || onStepNext != nil {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if let stepCaption, !stepCaption.isEmpty {
                        Text(stepCaption)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(Theme.muted)
                    }
                    Button {
                        onStepPrevious?()
                    } label: {
                        Image(systemName: "chevron.up")
                    }
                    .disabled(onStepPrevious == nil)
                    .accessibilityLabel("Previous decision")
                    .accessibilityIdentifier("needs-you-step-prev")

                    Button {
                        onStepNext?()
                    } label: {
                        Image(systemName: "chevron.down")
                    }
                    .disabled(onStepNext == nil)
                    .accessibilityLabel("Next decision")
                    .accessibilityIdentifier("needs-you-step-next")
                }
            }
        }
        .onChange(of: actionCompleted) { _, completed in
            if showsTitle && completed { dismiss() }
        }
        .onChange(of: card?.id) { _, _ in
            pendingAnswerRequest = nil
            inlineAnswerDraft = ""
        }
        .sheet(item: $pendingAnswerRequest) { request in
            NeedsYouAnswerComposerSheet(
                request: request,
                isBusy: isBusy,
                onSend: { answer in
                    let customAction = SupervisorCardAction(op: "reply", label: answer, value: answer)
                    pendingAnswerRequest = nil
                    onAct(request.card, customAction)
                },
                onCancel: {
                    pendingAnswerRequest = nil
                }
            )
        }
        .sheet(item: $browserTakeoverCard) { target in
            CodingBrowserTakeoverSheet(
                chatId: target.threadKey ?? target.threadKeys.first,
                projectId: target.needsYouProject == "general" ? nil : target.needsYouProject,
                initialUrl: target.suggestedBrowserTakeoverURL,
                autoStartPrivateLogin: true,
                profileLabel: target.signIn?.label ?? target.needsYouProject
            )
        }
        .accessibilityIdentifier("needs-you-detail")
    }

    private func handleDecisionTap(_ card: SupervisorCard, action: SupervisorCardAction) {
        if action.needsCustomInput {
            pendingAnswerRequest = NeedsYouAnswerComposerRequest(card: card, action: action)
        } else {
            onAct(card, action)
        }
    }

    /// Duo tabletop pose (horizontal hinge): header and context on the top
    /// half, actionable choices/questions and Confirm on the bottom half.
    private func tabletopContent(_ card: SupervisorCard, topHeight: CGFloat, hingeHeight: CGFloat) -> some View {
        let digest = card.needsYouDigest
        let actions = NeedsYouActions(card: card)
        return VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if let badge = card.needsYouBadge {
                        Text(badge.text)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(badge.tone.color)
                    }
                    Text(DecisionContract.clean(card.compiledDecision?.title) ?? card.decisionHeadline ?? digest.title)
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if let groupedLabel = InboxGroupedThreadsLabel.format(
                        count: card.groupedCount,
                        titles: card.groupedThreads.compactMap(\.title)
                    ) {
                        Label("Answer applies to \(groupedLabel)", systemImage: "arrow.triangle.branch")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.live)
                    }
                    if let summary = DecisionContract.clean(card.compiledDecision?.situation) ?? card.summary ?? card.agentSummary, !summary.isEmpty {
                        MarkdownContent(blocks: MarkdownParser.parse(summary))
                            .font(.subheadline)
                            .textSelection(.enabled)
                    }
                    if card.compiledDecision == nil, let original = card.originalMessage, !original.isEmpty {
                        AgentDecisionSource(original, excerpt: card.originalMessageTruncated == true)
                    }
                }
                .padding(Theme.gutter)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: max(120, topHeight))

            Spacer(minLength: 0).frame(height: hingeHeight)

            List {
                if card.hasQuestionWalkthrough {
                    questionItems(card, actions: actions)
                } else if let decisionView = card.effectiveDecisionView {
                    contract(card, decisionView, actions: actions)
                } else {
                    legacy(card, digest: digest, actions: actions)
                }
            }
            .listStyle(.insetGrouped)
        }
        .accessibilityIdentifier("needs-you-tabletop")
    }

    private func content(_ card: SupervisorCard) -> some View {
        let digest = card.needsYouDigest
        let actions = NeedsYouActions(card: card)
        return List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    if let badge = card.needsYouBadge {
                        Text(badge.text)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(badge.tone.color)
                    }
                    Text(DecisionContract.clean(card.compiledDecision?.ask)
                         ?? DecisionContract.clean(card.compiledDecision?.title)
                         ?? card.decisionView?.ask
                         ?? card.decisionHeadline
                         ?? digest.title)
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    let projectLabel = DecisionContract.clean(card.compiledDecision?.project) ?? card.needsYouProject
                    let prLabel = DecisionContract.clean(card.compiledDecision?.pr?.ref) ?? card.prRef
                    let meta = [
                        projectLabel.lowercased() == "general" ? nil : "#\(projectLabel)",
                        prLabel,
                        card.needsYouMeta()
                    ].compactMap { $0 }.joined(separator: " · ")
                    if !meta.isEmpty {
                        Text(meta)
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                    }
                    if card.blockingCount > 0 {
                        Label(card.blockingSummary ?? "Blocking \(card.blockingCount) downstream", systemImage: "exclamationmark.triangle")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(Theme.caution)
                    }
                    if let groupedLabel = InboxGroupedThreadsLabel.format(
                        count: card.groupedCount,
                        titles: card.groupedThreads.compactMap(\.title)
                    ) {
                        Label("Answer applies to \(groupedLabel)", systemImage: "arrow.triangle.branch")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.live)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(Theme.live.opacity(0.12), in: Capsule())
                            .accessibilityIdentifier("needs-you-grouped-threads")
                    }
                    if let partialDeliveryWarning, !partialDeliveryWarning.isEmpty {
                        Label(partialDeliveryWarning, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(Theme.alert)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("needs-you-partial-delivery-warning")
                    }
                }
                .padding(.vertical, 2)
            }

            if card.compiledDecision == nil && card.kind == "completed" {
                Section("Result") {
                    MarkdownContent(blocks: MarkdownParser.parse(card.summary ?? card.agentSummary ?? digest.title))
                        .textSelection(.enabled)
                    if let url = card.needsYouPullRequestURL {
                        Link("Open PR", destination: url)
                    } else if let action = card.primaryAction, action.op == "archive_session" {
                        Button(action.label, systemImage: "archivebox") { onAct(card, action) }
                            .disabled(isBusy)
                    }
                    Button(actions.dismiss.label, systemImage: "archivebox") { onAct(card, actions.dismiss) }
                        .disabled(isBusy)
                }
            } else if card.hasQuestionWalkthrough {
                questionItems(card, actions: actions)
            } else if let decisionView = card.effectiveDecisionView {
                contract(card, decisionView, actions: actions)
            } else {
                legacy(card, digest: digest, actions: actions)
            }

            Section {
                if card.threadKey != nil || !card.threadKeys.isEmpty || card.kind == "preference" {
                    Button {
                        onOpenContext(card)
                    } label: {
                        Label("Conversation and sources", systemImage: "text.bubble")
                    }
                    .accessibilityIdentifier("needs-you-conversation")
                }
                if card.kind != "completed", let url = card.needsYouPullRequestURL {
                    Link(destination: url) {
                        Label("Open pull request", systemImage: "arrow.up.right.square")
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    /// Later and Dismiss in one quiet "More" row, so they don't compete with
    /// the decision's own options for attention.
    private func moreActions(_ card: SupervisorCard, _ actions: NeedsYouActions) -> some View {
        Menu {
            if let later = actions.later {
                Button(later.label, systemImage: "clock") { onAct(card, later) }
                    .accessibilityIdentifier("needs-you-later")
            }
            Button(actions.dismiss.label, systemImage: "xmark.circle", role: actions.dismiss.destructive ? .destructive : nil) {
                onAct(card, actions.dismiss)
            }
            .accessibilityIdentifier("needs-you-dismiss")
        } label: {
            Label("More", systemImage: "ellipsis.circle")
                .foregroundStyle(Theme.muted)
                .frame(minHeight: 44)
        }
        .disabled(isBusy)
        .accessibilityLabel("More actions")
        .accessibilityHint(actions.later.map { "\($0.label) or \(actions.dismiss.label)" } ?? actions.dismiss.label)
        .accessibilityIdentifier("needs-you-more")
    }

    @ViewBuilder
    private func source(_ card: SupervisorCard) -> some View {
        if let original = card.originalMessage, !original.isEmpty {
            Section {
                AgentDecisionSource(original, excerpt: card.originalMessageTruncated == true)
                    .id(card.id)
            }
        }
    }

    /// The decision contract: when `compiledDecision` is present, renders the full
    /// `CompiledDecisionSections` (Goal, Situation, Blocker, PR story/CI, Media, Links, Recommendation);
    /// otherwise falls back to legacy `DecisionContractSections`.
    @ViewBuilder
    private func contract(_ card: SupervisorCard, _ decisionView: SupervisorDecisionView, actions: NeedsYouActions) -> some View {
        // Plain answers use the contract's options; a specialized card (PR
        // ready, CI failing, suggestion) keeps the hub's executable actions,
        // while "Answer question" and "Review plan" stay local below.
        let choices = DecisionContract.ownsActions(card)
            ? DecisionContract.choices(for: card)
            : DecisionContract.passthrough(actions.decisions, recommendation: decisionView.recommendation)
        if let compiled = card.compiledDecision {
            CompiledDecisionSections(compiled: compiled, view: decisionView)
        } else {
            DecisionContractSections(view: decisionView, choices: choices, suppressNoOptionsHint: choices.isEmpty)
        }

        Section {
            if card.usesLiveMerge { LiveMergeControl(card: card, busy: isBusy).id(card.id) }
            if card.needsBrowserTakeover {
                Button {
                    browserTakeoverCard = card
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "lock.shield.fill")
                            .foregroundStyle(.white)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Take Over Browser (Private Login)")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                            if let targetUrl = card.suggestedBrowserTakeoverURL {
                                Text(targetUrl)
                                    .font(.caption)
                                    .foregroundStyle(.white.opacity(0.85))
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white.opacity(0.85))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(Color.indigo, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .listRowSeparator(.hidden)
                .accessibilityIdentifier("needs-you-take-over-browser")
            }
            ForEach(Array(choices.enumerated()), id: \.element.id) { index, choice in
                DecisionChoiceButton(choice: choice, enabled: !isBusy, fullWidth: true) {
                    handleDecisionTap(card, action: choice.action)
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .accessibilityIdentifier("needs-you-action-\(index)")
            }
            HStack(spacing: 8) {
                TextField("Tell the agent what to do instead…", text: $inlineAnswerDraft, axis: .vertical)
                    .lineLimit(1...4)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("needs-you-inline-answer-input")
                Button("Send") {
                    let trimmed = inlineAnswerDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return }
                    inlineAnswerDraft = ""
                    onAct(card, SupervisorCardAction(op: "reply", label: trimmed, value: trimmed))
                }
                .buttonStyle(.borderedProminent)
                .tint(Theme.live)
                .disabled(isBusy || inlineAnswerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("needs-you-inline-answer-send")
            }
            .padding(.vertical, 4)
            .listRowSeparator(.hidden)
            if let onOpenAgentChat, (card.threadKey ?? card.threadKeys.first) != nil {
                Button {
                    onOpenAgentChat(card)
                } label: {
                    Label("Open Agent Chat", systemImage: "bubble.left.and.text.bubble.right")
                        .fontWeight(.semibold)
                }
                .tint(Theme.live)
                .accessibilityIdentifier("needs-you-open-agent-chat")
            }
            if actions.canReply {
                Button {
                    onReplyInChat(card)
                } label: {
                    Label(choices.isEmpty ? "Answer in Supervisor chat" : "Reply in Supervisor chat",
                          systemImage: "arrowshape.turn.up.left")
                }
                .accessibilityIdentifier("needs-you-reply")
            }
            if actions.reviewsPlan, let plan = card.plan {
                DisclosureGroup(isExpanded: $showsPlan) {
                    planDetails(plan)
                } label: {
                    Text("Review plan")
                }
                .accessibilityIdentifier("needs-you-review-plan")
            }
            moreActions(card, actions)
        } header: {
            Text(choices.isEmpty ? "Actions" : "Choose")
        } footer: {
            if isBusy {
                Text("Sending…")
            }
        }

        if card.compiledDecision == nil {
            DecisionBackgroundDisclosure(
                view: decisionView,
                originalMessage: card.originalMessage,
                originalTruncated: card.originalMessageTruncated == true
            )
        } else if let original = card.originalMessage, !original.isEmpty {
            Section {
                AgentDecisionSource(original, excerpt: card.originalMessageTruncated == true)
                    .id(card.id)
            }
        }
    }

    /// An ask with several questions: the contract's goal and status, then
    /// every question in full with "Review N questions", then Reply and
    /// Later. There is no group answer button.
    @ViewBuilder
    private func questionItems(_ card: SupervisorCard, actions: NeedsYouActions) -> some View {
        if let decisionView = card.effectiveDecisionView {
            DecisionContractSections(view: decisionView, choices: [])
        }
        source(card)

        Section {
            QuestionItemsSection(card: card, idPrefix: "needs-you")
        } header: {
            Text("Questions")
                .accessibilityIdentifier("needs-you-questions-header")
        }

        Section {
            if let onOpenAgentChat, (card.threadKey ?? card.threadKeys.first) != nil {
                Button {
                    onOpenAgentChat(card)
                } label: {
                    Label("Open Agent Chat", systemImage: "bubble.left.and.text.bubble.right")
                        .fontWeight(.semibold)
                }
                .tint(Theme.live)
                .accessibilityIdentifier("needs-you-open-agent-chat")
            }
            if actions.canReply {
                Button {
                    onReplyInChat(card)
                } label: {
                    Label("Reply in Supervisor chat", systemImage: "arrowshape.turn.up.left")
                }
                .accessibilityIdentifier("needs-you-reply")
            }
            moreActions(card, actions)
        } header: {
            Text("Actions")
        }

        if let evidence = card.decisionView?.evidence, !evidence.isEmpty {
            Section("Evidence") {
                DecisionEvidenceLinks(evidence: evidence)
            }
        }
    }

    /// Cards from hubs without the decision contract, unchanged.
    @ViewBuilder
    private func legacy(_ card: SupervisorCard, digest: SupervisorNeedsYouDigest, actions: NeedsYouActions) -> some View {
        // Each thing said once: a section that repeats the headline or an
        // earlier section word for word is left out.
        ForEach(SupervisorNeedsYouDigest.distinct(digest.sections.filter { $0.kind != .evidence },
                                                headline: card.decisionHeadline ?? card.headline)) { section in
            Section(section.title) {
                MarkdownContent(blocks: MarkdownParser.parse(section.text))
                    .font(.subheadline)
                    .textSelection(.enabled)
            }
        }

        source(card)
        Section {
            if card.usesLiveMerge { LiveMergeControl(card: card, busy: isBusy).id(card.id) }
            ForEach(Array(actions.decisions.enumerated()), id: \.offset) { index, action in
                Button {
                    handleDecisionTap(card, action: action)
                } label: {
                    HStack {
                        Text(action.label)
                            .fontWeight(index == 0 && !card.risky ? .semibold : .regular)
                        if action.needsCustomInput {
                            Spacer()
                            Image(systemName: "pencil.line")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
                                .accessibilityHidden(true)
                        }
                    }
                }
                .disabled(isBusy)
                .accessibilityIdentifier("needs-you-action-\(index)")
            }
            Button {
                pendingAnswerRequest = NeedsYouAnswerComposerRequest(card: card, action: nil)
            } label: {
                Label("Type custom answer…", systemImage: "square.and.pencil")
            }
            .disabled(isBusy)
            .accessibilityIdentifier("needs-you-custom-answer")
            if let onOpenAgentChat, (card.threadKey ?? card.threadKeys.first) != nil {
                Button {
                    onOpenAgentChat(card)
                } label: {
                    Label("Open Agent Chat", systemImage: "bubble.left.and.text.bubble.right")
                        .fontWeight(.semibold)
                }
                .tint(Theme.live)
                .accessibilityIdentifier("needs-you-open-agent-chat")
            }
            if actions.canReply {
                Button {
                    onReplyInChat(card)
                } label: {
                    Label(actions.answersInChat ? "Answer in Supervisor chat" : "Reply in Supervisor chat",
                          systemImage: "arrowshape.turn.up.left")
                        .fontWeight(actions.answersInChat && actions.decisions.isEmpty ? .semibold : .regular)
                }
                .accessibilityIdentifier("needs-you-reply")
            }
            if actions.reviewsPlan, let plan = card.plan {
                DisclosureGroup(isExpanded: $showsPlan) {
                    planDetails(plan)
                } label: {
                    Text("Review plan")
                }
                .accessibilityIdentifier("needs-you-review-plan")
            }
            moreActions(card, actions)
        } header: {
            Text(actions.decisions.isEmpty ? "Actions" : "Decide")
        } footer: {
            if isBusy {
                Text("Sending…")
            }
        }

        let evidence = digest.sections(.evidence)
        if !evidence.isEmpty {
            Section("Evidence") {
                ForEach(evidence) { item in
                    MarkdownContent(blocks: MarkdownParser.parse(item.text))
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .textSelection(.enabled)
                }
            }
        }
    }
}

private struct DecisionTitle: ViewModifier {
    let isShown: Bool

    func body(content: Content) -> some View {
        if isShown {
            content
                .navigationTitle("Decision")
                .navigationBarTitleDisplayMode(.inline)
        } else {
            content
        }
    }
}

extension NeedsYouDetailView {
    @ViewBuilder
    fileprivate func planDetails(_ plan: SupervisorSuggestionPlan) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let label = plan.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
                Text(label)
                    .font(.subheadline.weight(.semibold))
            }
            if let next = plan.nextAction?.trimmingCharacters(in: .whitespacesAndNewlines), !next.isEmpty {
                Text(next)
                    .font(.subheadline)
            }
            if let acceptance = plan.acceptance?.trimmingCharacters(in: .whitespacesAndNewlines), !acceptance.isEmpty {
                Text("Acceptance: \(acceptance)")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
            }
        }
        .textSelection(.enabled)
    }
}

/// Pushes one decision on the Supervisor's navigation stack.
struct NeedsYouRoute: Hashable {
    let cardID: String
}
