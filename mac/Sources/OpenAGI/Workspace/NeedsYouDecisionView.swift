import AVFoundation
import AVKit
import SupervisorChannelsKit
import SwiftUI

// A Needs You decision in four parts, before any button: Goal, Status,
// Decision (each option with its consequence), Recommendation. Built from the
// hub card's `decisionView` (src/fleet/decision-view.js). A card without one
// keeps the older brief rendering (NeedsYouSections / the question's body).
//
// Rules this file keeps, on every surface:
// - The recommended option is the one prominent button, with a small
//   "Recommended" label; no option is prominent unless the hub recommends it.
// - An admin bypass carries a warning caption and is never the default.
// - Each option is one button: no second button or quick reply repeats it.
// - Unknown parts read "Not stated", from the hub's own flags.
// - Evidence and the reply field stay apart from the decision; nothing here
//   ever fills the reply field.

/// One answer button: the value goes to the hub exactly as the question
/// offers it; the label is what the owner reads.
struct FleetDecisionButton: Equatable, Identifiable {
  let value: String
  let label: String
  let recommended: Bool
  let adminBypass: Bool
  var after: String? = nil
  var consequence: String? = nil
  var tradeoff: String? = nil
  var undo: String? = nil
  var undoHow: String? = nil
  var notChecked: String? = nil
  var recommendedBecause: String? = nil
  var effects: [String] = []
  var requiresInput: Bool? = nil
  var inputPrompt: String? = nil
  var inputPlaceholder: String? = nil
  var id: String { value }

  var needsCustomInput: Bool {
    NeedsYouInputDetector.requiresCustomInput(label: label, explicitFlag: requiresInput)
  }

  var needsConfirm: Bool {
    adminBypass || !effects.isEmpty || undo == "hard" || undo == "impossible"
  }

  var outcomeText: String? {
    let a = after?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let a, !a.isEmpty { return a }
    let c = consequence?.trimmingCharacters(in: .whitespacesAndNewlines)
    return (c?.isEmpty == false) ? c : nil
  }

  var undoCaption: String? {
    switch undo {
    case "easy": return undoHow.map { "Easy to undo · \($0)" } ?? "Easy to undo"
    case "hard": return undoHow.map { "Hard to undo · \($0)" } ?? "Hard to undo"
    case "impossible": return undoHow.map { "Permanent · \($0)" } ?? "Permanent — cannot be undone"
    default: return nil
    }
  }
}

/// What one decision card shows: its four parts, its answer buttons, and the
/// quick replies that are not already a button.
struct FleetDecisionPresentation: Equatable {
  let view: FleetDecisionView
  let buttons: [FleetDecisionButton]
  let quickReplies: [String]
  /// Two or more: the card asks that many separate questions, answered one
  /// by one in NeedsYouQuestionItemsView. It then has no answer buttons and
  /// no quick replies here: nothing answers the group as a whole.
  var questionItemCount: Int = 0
  var compiledDecision: CompiledDecision? = nil

  var isCompiled: Bool { compiledDecision != nil }
  var compiledPR: CompiledDecisionPR? { compiledDecision?.pr }
  var compiledLinks: [CompiledDecisionLink] { compiledDecision?.links ?? [] }
  var isUnreachable: Bool {
    compiledDecision?.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "unreachable"
  }

  var unreachableNote: String? {
    guard isUnreachable, let compiled = compiledDecision else { return nil }
    let issues = compiled.critic.issues.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    if !issues.isEmpty {
      return "Agent session could not respond to follow-up; showing best compiled evidence. Unresolved gaps: \(issues.joined(separator: "; "))"
    }
    let gates = compiled.critic.failedGates.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    if !gates.isEmpty {
      return "Agent session could not respond to follow-up; unresolved checks: \(gates.joined(separator: ", "))."
    }
    return "Agent session could not respond to follow-up; showing compiled context as-is."
  }

  var evidence: [FleetDecisionView.Evidence] { view.evidence.filter { $0.link != nil } }

  func evidenceLinks(auth: HubMediaAuthContext) -> [FleetDecisionView.Evidence] {
    view.evidence.filter { $0.link(auth: auth) != nil }
  }

  /// Builds presentation primarily from `card.compiledDecision`, falling back to
  /// `card.decisionView` only when `compiledDecision == nil` (older hubs).
  static func make(question: FleetQuestion?, card: FleetCardBrief?) -> FleetDecisionPresentation? {
    guard let card else { return nil }
    if let compiled = card.compiledDecision {
      return makeFromCompiled(compiled, question: question, card: card)
    }
    guard let view = card.decisionView else { return nil }
    if question?.isClarificationQuestion == true { return nil }
    // Specialized cards keep their own buttons and handlers: a guarded merge,
    // merge & deploy, CI fix or preference is not an "answer", and a
    // suggestion's "Answer question" / "Review plan" are handled locally.
    if isSpecialized(card: card, question: question) { return nil }
    // Several questions in one ask: never buttons built from options or the
    // question's own answers ("Answer all questions", "Approve recommended
    // choices" would answer the group). Each question is answered on its own.
    if card.hasQuestionItems {
      return FleetDecisionPresentation(view: view, buttons: [], quickReplies: [], questionItemCount: card.questionItems.count)
    }

    let answerActions = card.allActions.filter { action in
      (action.op ?? "answer") == "answer" && !(action.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    let recommendedKey = view.recommendation.option.map(identity)

    var candidates: [FleetDecisionButton] = []
    if !view.decision.options.isEmpty {
      for option in view.decision.options {
        let action = answerActions.first {
          identity($0.value ?? "") == identity(option.value) || identity($0.label ?? "") == identity(option.label)
        }
        let bypass = option.adminBypass || action?.adminBypass == true
        let recommended = option.recommended || action?.recommended == true || recommendedKey == identity(option.value)
        candidates.append(FleetDecisionButton(
          value: option.value,
          label: preferredButtonLabel(optionLabel: option.label, actionLabel: action?.label, adminBypass: bypass),
          recommended: recommended,
          adminBypass: bypass,
          after: option.after,
          consequence: option.consequence,
          tradeoff: option.tradeoff,
          undo: option.undo,
          undoHow: option.undoHow,
          notChecked: option.notChecked,
          recommendedBecause: option.recommendedBecause,
          effects: option.effects,
          requiresInput: action?.requiresInput ?? option.requiresInput,
          inputPrompt: action?.inputPrompt ?? option.inputPrompt,
          inputPlaceholder: action?.inputPlaceholder ?? option.inputPlaceholder
        ))
      }
    } else {
      for action in answerActions {
        let value = action.value ?? ""
        let recommended = action.recommended || recommendedKey == identity(value)
        candidates.append(FleetDecisionButton(
          value: value,
          label: buttonLabel(action.label ?? value, adminBypass: action.adminBypass),
          recommended: recommended,
          adminBypass: action.adminBypass,
          requiresInput: action.requiresInput,
          inputPrompt: action.inputPrompt,
          inputPlaceholder: action.inputPlaceholder
        ))
      }
    }

    if let question {
      // Only answers the question takes, as it spells them; then any answer
      // it takes that the card did not list, plainly.
      let accepted = question.tappableOptions.filter { $0 != "Answer question" && $0 != "Review plan" }
      candidates = candidates.compactMap { button in
        // Exact spelling first; a case-only match counts when it is the only one.
        let loose = accepted.filter { normalized($0) == normalized(button.value) }
        guard let exact = accepted.first(where: { identity($0) == identity(button.value) }) ?? (loose.count == 1 ? loose[0] : nil) else { return nil }
        return FleetDecisionButton(
          value: exact,
          label: button.label,
          recommended: button.recommended,
          adminBypass: button.adminBypass,
          after: button.after,
          consequence: button.consequence,
          tradeoff: button.tradeoff,
          undo: button.undo,
          undoHow: button.undoHow,
          notChecked: button.notChecked,
          recommendedBecause: button.recommendedBecause,
          effects: button.effects,
          requiresInput: button.requiresInput,
          inputPrompt: button.inputPrompt,
          inputPlaceholder: button.inputPlaceholder
        )
      }
      for option in accepted where !candidates.contains(where: { identity($0.value) == identity(option) }) {
        candidates.append(FleetDecisionButton(value: option, label: question.label(for: option), recommended: false, adminBypass: false))
      }
    }

    let buttons = orderedUnique(candidates)
    return FleetDecisionPresentation(
      view: view,
      buttons: buttons,
      quickReplies: quickReplies(card.suggestedReplies, buttons: buttons, options: view.decision.options)
    )
  }

  private static func makeFromCompiled(
    _ compiled: CompiledDecision,
    question: FleetQuestion?,
    card: FleetCardBrief
  ) -> FleetDecisionPresentation? {
    guard compiled.isVisibleInInbox else { return nil }

    let viewOptions: [FleetDecisionView.Option] = compiled.options.map { opt in
      FleetDecisionView.Option(
        value: opt.value,
        label: opt.label,
        consequence: opt.consequence.isEmpty ? nil : opt.consequence,
        after: opt.after.isEmpty ? nil : opt.after,
        tradeoff: opt.tradeoffs.isEmpty ? nil : opt.tradeoffs,
        undo: opt.undo,
        undoHow: opt.undoHow,
        recommendedBecause: opt.recommendedBecause,
        adminBypass: opt.adminBypass,
        recommended: opt.recommended,
        requiresInput: opt.requiresInput,
        inputPrompt: opt.inputPrompt
      )
    }

    let compiledPRs: [FleetDecisionView.PullRequest] = compiled.pr.map { pr in
      let ref = pr.ref.isEmpty ? (pr.repo.isEmpty ? "#\(pr.number)" : "\(pr.repo)#\(pr.number)") : pr.ref
      let facts = [
        pr.ciState.map { "CI: \($0)" },
        pr.reviewDecision.map { "Review: \($0)" },
        pr.userStory,
        pr.diffSummary
      ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
      return [FleetDecisionView.PullRequest(ref: ref, title: pr.title, facts: facts)]
    } ?? []

    let compiledMedia: [FleetDecisionView.Media] = compiled.media.map { item in
      FleetDecisionView.Media(
        id: item.id,
        kind: item.kind,
        label: item.label.isEmpty ? nil : item.label,
        url: item.url.isEmpty ? (item.previewUrl ?? item.tailscaleUrl ?? "") : item.url,
        pairGroupId: item.pairGroupId,
        mediaType: item.mediaType,
        mimeType: item.mimeType.isEmpty ? nil : item.mimeType,
        tailscaleUrl: item.tailscaleUrl,
        previewUrl: item.previewUrl
      )
    }

    var compiledEvidence: [FleetDecisionView.Evidence] = compiled.links.map {
      FleetDecisionView.Evidence(label: $0.label, url: $0.url)
    }
    if let pr = compiled.pr, !pr.url.isEmpty,
       !compiledEvidence.contains(where: { $0.url == pr.url }) {
      let prLabel = pr.ref.isEmpty ? (pr.title ?? "Pull Request") : pr.ref
      compiledEvidence.insert(FleetDecisionView.Evidence(label: prLabel, url: pr.url), at: 0)
    }

    let blockerText = compiled.blocker?.trimmingCharacters(in: .whitespacesAndNewlines)
    let blockerModel: FleetDecisionView.Blocker? = (blockerText?.isEmpty == false)
      ? FleetDecisionView.Blocker(need: blockerText)
      : nil

    let situationText = compiled.situation.trimmingCharacters(in: .whitespacesAndNewlines)
    let askText = compiled.ask.trimmingCharacters(in: .whitespacesAndNewlines)
    let recLabel = compiled.recommendation.label
    let recOption = compiled.recommendation.optionValue
    let recWhy = compiled.recommendation.rationale
    let hasRec = recLabel != nil || recOption != nil || recWhy != nil

    let view = FleetDecisionView(
      version: compiled.version,
      kind: card.kind,
      ask: askText.isEmpty ? nil : askText,
      today: situationText.isEmpty ? nil : situationText,
      heldUp: blockerText,
      blocker: blockerModel,
      goal: FleetDecisionView.Goal(
        title: compiled.project.isEmpty ? nil : compiled.project,
        text: compiled.goal,
        unknown: compiled.goal == nil
      ),
      status: FleetDecisionView.Status(
        done: situationText.isEmpty ? [] : [situationText],
        blocked: (blockerText?.isEmpty == false) ? [blockerText!] : [],
        unverified: compiled.status.lowercased() == "unreachable" ? compiled.critic.issues : [],
        prs: compiledPRs,
        unknown: situationText.isEmpty && blockerText == nil && compiledPRs.isEmpty
      ),
      decision: FleetDecisionView.Decision(
        question: askText.isEmpty ? nil : askText,
        options: viewOptions,
        unknown: askText.isEmpty && viewOptions.isEmpty
      ),
      recommendation: FleetDecisionView.Recommendation(
        option: recOption,
        label: recLabel,
        why: recWhy,
        unknown: !hasRec
      ),
      unknowns: [],
      evidence: compiledEvidence,
      media: compiledMedia
    )

    if card.hasQuestionItems {
      return FleetDecisionPresentation(
        view: view,
        buttons: [],
        quickReplies: [],
        questionItemCount: card.questionItems.count,
        compiledDecision: compiled
      )
    }

    let recommendedKey = recOption.map(identity)
    var candidates: [FleetDecisionButton] = compiled.options.map { opt in
      let isRec = opt.recommended || (recommendedKey != nil && recommendedKey == identity(opt.value))
      return FleetDecisionButton(
        value: opt.value,
        label: buttonLabel(opt.label.isEmpty ? opt.value : opt.label, adminBypass: opt.adminBypass),
        recommended: isRec,
        adminBypass: opt.adminBypass,
        after: opt.after.isEmpty ? nil : opt.after,
        consequence: opt.consequence.isEmpty ? nil : opt.consequence,
        tradeoff: opt.tradeoffs.isEmpty ? nil : opt.tradeoffs,
        undo: opt.undo,
        undoHow: opt.undoHow,
        notChecked: nil,
        recommendedBecause: opt.recommendedBecause,
        effects: [],
        requiresInput: opt.requiresInput,
        inputPrompt: opt.inputPrompt,
        inputPlaceholder: nil
      )
    }

    if candidates.isEmpty, let question {
      let accepted = question.tappableOptions.filter { $0 != "Answer question" && $0 != "Review plan" }
      for option in accepted {
        candidates.append(FleetDecisionButton(
          value: option,
          label: question.label(for: option),
          recommended: false,
          adminBypass: false
        ))
      }
    }

    let buttons = orderedUnique(candidates)
    return FleetDecisionPresentation(
      view: view,
      buttons: buttons,
      quickReplies: quickReplies(card.suggestedReplies, buttons: buttons, options: viewOptions),
      compiledDecision: compiled
    )
  }

  /// Recommended first, then the hub's order with any admin bypass last;
  /// one button per option, by value or by label.
  static func orderedUnique(_ candidates: [FleetDecisionButton]) -> [FleetDecisionButton] {
    // Only one button is styled as the recommendation.
    var sawRecommended = false
    let marked = candidates.map { button -> FleetDecisionButton in
      guard button.recommended else { return button }
      defer { sawRecommended = true }
      return sawRecommended
        ? FleetDecisionButton(
            value: button.value,
            label: button.label,
            recommended: false,
            adminBypass: button.adminBypass,
            after: button.after,
            consequence: button.consequence,
            tradeoff: button.tradeoff,
            undo: button.undo,
            undoHow: button.undoHow,
            notChecked: button.notChecked,
            recommendedBecause: button.recommendedBecause,
            effects: button.effects,
            requiresInput: button.requiresInput,
            inputPrompt: button.inputPrompt,
            inputPlaceholder: button.inputPlaceholder
          )
        : button
    }
    let rest = marked.filter { !$0.recommended }
    let ordered = marked.filter(\.recommended) + rest.filter { !$0.adminBypass } + rest.filter(\.adminBypass)
    var seen = Set<String>()
    var out: [FleetDecisionButton] = []
    for button in ordered {
      // Exact identity: answers that differ only in case or leading numbering are different.
      let valueKey = identity(button.value)
      let numPrefix = valueKey.range(of: #"^\d{1,2}[.)]\s+"#, options: .regularExpression).map { String(valueKey[$0]).trimmingCharacters(in: .whitespaces) }
      let labelKey = numPrefix.map { "\($0):\(identity(button.label))" } ?? identity(button.label)
      let keys = [valueKey, labelKey]
      if keys.contains(where: { seen.contains($0) }) { continue }
      keys.forEach { seen.insert($0) }
      out.append(button)
    }
    return out
  }

  /// The hub's quick replies minus any that repeat an option (it already
  /// has a button) or offer a bypass, case-insensitively, each once.
  static func quickReplies(_ replies: [String], buttons: [FleetDecisionButton], options: [FleetDecisionView.Option]) -> [String] {
    var taken = Set(buttons.flatMap { [normalized($0.value), normalized($0.label)] })
    options.forEach { taken.insert(normalized($0.value)); taken.insert(normalized($0.label)) }
    var out: [String] = []
    for reply in replies {
      let text = reply.trimmingCharacters(in: .whitespacesAndNewlines)
      let key = normalized(text)
      guard !text.isEmpty, !taken.contains(key), !key.contains("bypass") else { continue }
      taken.insert(key)
      out.append(text)
    }
    return out
  }

  static let executableOps: Set<String> = ["merge", "merge_and_deploy", "fix_ci", "preference", "set_preference", "watch_ci", "open_chat"]
  static let specializedKinds: Set<String> = ["ready", "merge_ready", "pr_ready", "ci_failed", "preference", "suggestion", "completed"]
  static let localOptions: Set<String> = ["answer question", "review plan"]

  static func isSpecialized(card: FleetCardBrief, question: FleetQuestion?) -> Bool {
    if specializedKinds.contains((card.kind ?? "").lowercased()) { return true }
    for action in card.allActions {
      if executableOps.contains((action.op ?? "answer").lowercased()) { return true }
      if localOptions.contains(normalized(action.label ?? "")) || localOptions.contains(normalized(action.value ?? "")) { return true }
    }
    if let options = question?.options, options.contains(where: { localOptions.contains(normalized($0)) }) { return true }
    return false
  }

  /// The option's own words. A bypass is labelled by the caption under the
  /// button ("Admin bypass — skips required review"), as on the phone, so a
  /// server-side "(admin bypass)" suffix is not repeated in the label.
  static func buttonLabel(_ label: String, adminBypass: Bool) -> String {
    let trimmed = label
      .replacingOccurrences(of: #"^\s*\d{1,2}[.)]\s+"#, with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard adminBypass else { return trimmed }
    return trimmed
      .replacingOccurrences(of: #"\s*\(\s*admin bypass\s*\)"#, with: "", options: [.regularExpression, .caseInsensitive])
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func preferredButtonLabel(optionLabel: String, actionLabel: String?, adminBypass: Bool) -> String {
    let opt = buttonLabel(optionLabel, adminBypass: adminBypass)
    let act = buttonLabel(actionLabel ?? "", adminBypass: adminBypass)
    if opt.isEmpty { return act }
    if act.isEmpty { return opt }
    let optTrunc = opt.hasSuffix("…") || opt.hasSuffix("...")
    let actTrunc = act.hasSuffix("…") || act.hasSuffix("...")
    if optTrunc && !actTrunc { return act }
    if actTrunc && !optTrunc { return opt }
    return act.count > opt.count ? act : opt
  }

  /// Lowercased, single-spaced, without a trailing "(admin bypass)".
  /// An answer's exact identity: trimmed, single-spaced, without the
  /// "(admin bypass)" suffix, case kept.
  static func identity(_ text: String) -> String {
    text.replacingOccurrences(of: #"\(\s*admin bypass\s*\)"#, with: "", options: [.regularExpression, .caseInsensitive])
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func normalized(_ text: String) -> String {
    text.lowercased()
      .replacingOccurrences(of: #"\(\s*admin bypass\s*\)"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
  }

  /// Text as the owner reads it: a Markdown table flattened to "a · b"
  /// lines, no bold markers, no internal routing ids or file paths.
  static func displayText(_ raw: String) -> String {
    var lines: [String] = []
    for line in raw.components(separatedBy: .newlines) {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      // Only real table structure: a row framed by pipes, or a "|---|"
      // separator. Shell operators ("npm test || rm …") are command text.
      let isTableRow = trimmed.range(of: #"^\|.*\|\.?$"#, options: .regularExpression) != nil
        || trimmed.range(of: #"^\|?\s*:?-{3,}"#, options: .regularExpression) != nil
      if isTableRow {
        let cleaned = trimmed.replacingOccurrences(of: #":?-{3,}:?"#, with: "", options: .regularExpression)
        let cells = cleaned.split(separator: "|")
          .map { $0.trimmingCharacters(in: .whitespaces) }
          .filter { !$0.isEmpty }
        if !cells.isEmpty { lines.append(cells.joined(separator: " · ")) }
        continue
      }
      lines.append(line)
    }
    return lines.joined(separator: "\n")
      // Emphasis pairs only: "rm -rf **/build" stays as written.
      .replacingOccurrences(of: #"\*\*(?=\S)([^*\n]*?\S)\*\*(?!\*)"#, with: "$1", options: .regularExpression)
      .replacingOccurrences(of: #"\b(?:paseo|codex|conductor|claude):[A-Za-z0-9_.\-]+"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"\b(?:srv|wks|fq)_[A-Za-z0-9_.\-]+"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
      .replacingOccurrences(of: #"\(\s*\)"#, with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

extension FleetQuestion {
  /// This question's four-part decision, or nil to keep the older rendering.
  func decisionPresentation(card: FleetCardBrief?) -> FleetDecisionPresentation? {
    FleetDecisionPresentation.make(question: self, card: card)
  }
}

enum NeedsYouDecisionStyle {
  /// The Needs You card: fewer lines per part.
  case compact
  /// The detail / Thread view: everything, plus the list of unknowns.
  case full
}

/// Goal, Status, Decision, Recommendation, in that order.
struct NeedsYouDecisionSections: View {
  let presentation: FleetDecisionPresentation
  var style: NeedsYouDecisionStyle = .full
  var fallbackRepo: String? = nil
  var fallbackPRURL: String? = nil
  var fullBody: String? = nil
  var askContext: String? = nil

  @Environment(\.hubMediaAuth) private var hubMediaAuth
  @State private var expandedDecision = false

  private var view: FleetDecisionView { presentation.view }
  private var isCompact: Bool { style == .compact }
  private var isTruncatedMode: Bool { isCompact && !expandedDecision }
  private var titleFont: Font { isCompact ? .system(size: 10, weight: .semibold) : .caption.weight(.semibold) }
  private var bodyFont: Font { isCompact ? .system(size: 11) : WorkspaceTheme.Typography.secondary }
  private var smallFont: Font { isCompact ? .system(size: 10) : .caption }
  private var listLimit: Int { isTruncatedMode ? 2 : .max }

  private var cleanedFullBody: String? {
    let text = (fullBody ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return text.isEmpty ? nil : text
  }

  private var cleanedAskContext: String? {
    let text = (askContext ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return text.isEmpty ? nil : text
  }

  private var hasExpandableContent: Bool {
    if isCompact {
      let texts: [String?] = [
        view.goal.title, view.goal.text,
        view.decision.question,
        view.recommendation.why
      ] + view.status.done + view.status.blocked + view.status.unverified
      let hasLongText = texts.compactMap { $0 }.contains { $0.count > 120 || $0.contains("\n") }
      let hasOverflowLists = view.status.done.count > 2 || view.status.blocked.count > 2 || view.status.unverified.count > 2
      if hasLongText || hasOverflowLists || !view.unknowns.isEmpty {
        return true
      }
    }
    if let body = cleanedFullBody, body.count > 120 || body.contains("\n") {
      return true
    }
    if cleanedAskContext != nil {
      return true
    }
    return false
  }

  private var isAllUnknown: Bool {
    view.goal.unknown && view.status.isEmpty && view.decision.unknown && view.recommendation.unknown
  }

  private var shouldShowStatus: Bool {
    isAllUnknown || !view.status.isEmpty
  }

  var body: some View {
    if let compiled = presentation.compiledDecision {
      compiledBody(compiled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    } else {
      legacyBody
    }
  }

  @ViewBuilder
  private func compiledBody(_ compiled: CompiledDecision) -> some View {
    let askText = FleetDecisionPresentation.displayText(compiled.ask).trimmingCharacters(in: .whitespacesAndNewlines)
    let situationText = FleetDecisionPresentation.displayText(compiled.situation).trimmingCharacters(in: .whitespacesAndNewlines)
    let blockerText = compiled.blocker.map(FleetDecisionPresentation.displayText)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let goalText = compiled.goal.map(FleetDecisionPresentation.displayText)?.trimmingCharacters(in: .whitespacesAndNewlines)

    VStack(alignment: .leading, spacing: isCompact ? 6 : WorkspaceTheme.Spacing.x3) {
      if let unreachableNote = presentation.unreachableNote {
        HStack(alignment: .top, spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(smallFont)
            .foregroundStyle(WorkspaceTheme.caution)
          Text(unreachableNote)
            .font(smallFont)
            .foregroundStyle(WorkspaceTheme.caution)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(WorkspaceTheme.caution.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      }

      if !askText.isEmpty && askText != situationText {
        section("Decision") { line(askText, weight: .semibold) }
      }

      if !situationText.isEmpty {
        section("Situation") {
          Text(situationText)
            .font(bodyFont)
            .foregroundStyle(WorkspaceTheme.ink)
            .lineLimit(isTruncatedMode ? 4 : nil)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if let blockerText, !blockerText.isEmpty {
        section("Why it needs you") {
          Text(blockerText)
            .font(bodyFont)
            .foregroundStyle(WorkspaceTheme.ink)
            .lineLimit(isTruncatedMode ? 3 : nil)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if let pr = compiled.pr {
        compiledPRSection(pr)
      }

      if !view.media.isEmpty {
        section("Visuals & previews") {
          NeedsYouMediaGallery(media: view.media, compact: isCompact)
        }
      }

      if let goalText, !goalText.isEmpty, !isCompact {
        section("Goal") {
          Text(goalText)
            .font(bodyFont)
            .foregroundStyle(WorkspaceTheme.ink)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if shouldShowRecommendation, !isCompact {
        section("Recommendation") { recommendation }
      }

      if !compiled.links.isEmpty, !isCompact {
        let validLinks = compiled.links.compactMap { link -> (label: String, url: URL)? in
          guard let resolved = TailscaleURLPolicy.resolveAndValidatePreviewURL(link.url, relativeTo: hubMediaAuth.baseURL) else {
            return nil
          }
          return (link.label, resolved)
        }
        if !validLinks.isEmpty {
          section("Links") {
            VStack(alignment: .leading, spacing: 3) {
              ForEach(Array(validLinks.enumerated()), id: \.offset) { _, link in
                Link("\(FleetDecisionPresentation.displayText(link.label)) ↗", destination: link.url)
                  .font(smallFont)
              }
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private func compiledPRSection(_ pr: CompiledDecisionPR) -> some View {
    let refText = pr.ref.isEmpty ? (pr.repo.isEmpty ? "PR #\(pr.number)" : "\(pr.repo)#\(pr.number)") : pr.ref
    let prDisplay = [refText, pr.title].compactMap { $0 }.joined(separator: " · ")
    let resolvedPRURL = GitHubPRLink.url(
      fromRef: refText,
      fallbackRepo: pr.repo.isEmpty ? fallbackRepo : pr.repo,
      explicitURL: pr.url.isEmpty ? fallbackPRURL : pr.url
    )

    section("Pull Request") {
      VStack(alignment: .leading, spacing: 5) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: "arrow.triangle.pull")
            .font(smallFont)
            .foregroundStyle(WorkspaceTheme.muted)
            .accessibilityHidden(true)
          if let prURL = resolvedPRURL {
            Link(destination: prURL) {
              HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(FleetDecisionPresentation.displayText(prDisplay))
                  .font(bodyFont.weight(.semibold))
                  .fixedSize(horizontal: false, vertical: true)
                Text("↗")
                  .font(smallFont)
              }
            }
          } else {
            line(prDisplay, weight: .semibold)
          }
        }

        HStack(spacing: 6) {
          if let ci = pr.ciState, !ci.isEmpty {
            prChip(label: "CI: \(ci)", color: ciChipColor(ci))
          }
          if let review = pr.reviewDecision, !review.isEmpty {
            prChip(label: "Review: \(review)", color: reviewChipColor(review))
          }
          if pr.isDraft == true {
            prChip(label: "Draft", color: WorkspaceTheme.muted)
          }
          if let unresolved = pr.unresolvedThreads, unresolved > 0 {
            prChip(label: "\(unresolved) unresolved", color: WorkspaceTheme.caution)
          }
        }

        if let userStory = pr.userStory, !userStory.isEmpty {
          Text(FleetDecisionPresentation.displayText(userStory))
            .font(bodyFont)
            .foregroundStyle(WorkspaceTheme.ink.opacity(0.92))
            .lineLimit(isTruncatedMode ? 3 : nil)
            .fixedSize(horizontal: false, vertical: true)
        }

        if !isCompact, let diffSummary = pr.diffSummary, !diffSummary.isEmpty {
          Text(FleetDecisionPresentation.displayText(diffSummary))
            .font(smallFont)
            .foregroundStyle(WorkspaceTheme.muted)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .padding(isCompact ? 6 : 8)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(WorkspaceTheme.surfaceFill.opacity(0.55), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(WorkspaceTheme.edge.opacity(0.5), lineWidth: 0.75))
    }
  }

  private func prChip(label: String, color: Color) -> some View {
    Text(label)
      .font(.caption2.weight(.semibold))
      .foregroundStyle(color)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(color.opacity(0.14), in: Capsule())
  }

  private func ciChipColor(_ ci: String) -> Color {
    let lower = ci.lowercased()
    if lower.contains("fail") || lower.contains("err") { return WorkspaceTheme.alert }
    if lower.contains("pend") || lower.contains("run") { return WorkspaceTheme.caution }
    if lower.contains("pass") || lower.contains("success") { return WorkspaceTheme.live }
    return WorkspaceTheme.muted
  }

  private func reviewChipColor(_ review: String) -> Color {
    let lower = review.lowercased()
    if lower.contains("approved") { return WorkspaceTheme.live }
    if lower.contains("changes") { return WorkspaceTheme.alert }
    return WorkspaceTheme.caution
  }

  private var legacyBody: some View {
    let askText = (view.ask ?? view.decision.question).map(FleetDecisionPresentation.displayText).flatMap { $0.isEmpty ? nil : $0 }
    let todayText = (view.today ?? view.goal.text).map(FleetDecisionPresentation.displayText).flatMap { $0.isEmpty ? nil : $0 }
    return VStack(alignment: .leading, spacing: isCompact ? 6 : WorkspaceTheme.Spacing.x3) {
      if let askText, askText != todayText {
        section("Question") { line(askText, weight: .semibold) }
      }
      if let todayText {
        section("Situation") { line(todayText) }
      }
      if !view.media.isEmpty {
        section("Look first") {
          NeedsYouMediaGallery(media: view.media, compact: isCompact)
        }
      }
      if let blocker = view.blocker {
        section("Why it needs you") {
          VStack(alignment: .leading, spacing: 4) {
            if let need = blocker.need { line(need, weight: .semibold) }
            if let whyYou = blocker.whyYou { line("Why you: \(whyYou)") }
            let whereParts = [blocker.site, blocker.account, blocker.window].compactMap { $0 }
            if !whereParts.isEmpty {
              Text(whereParts.joined(separator: " · "))
                .font(smallFont)
                .foregroundStyle(WorkspaceTheme.muted)
            }
            if !blocker.tried.isEmpty {
              Text("Already tried: \(blocker.tried.joined(separator: "; "))")
                .font(smallFont)
                .foregroundStyle(WorkspaceTheme.muted)
            }
            if let resume = blocker.resume {
              line("After: \(resume)", color: WorkspaceTheme.live)
            }
          }
        }
      }
      DisclosureGroup(isExpanded: $expandedDecision) {
        VStack(alignment: .leading, spacing: 8) {
          if let fullQuestion = view.decision.question.map(FleetDecisionPresentation.displayText).flatMap({ $0.isEmpty ? nil : $0 }),
             fullQuestion != askText {
            section("Full question") { line(fullQuestion) }
          }
          section("Goal") { goal }
          if shouldShowStatus {
            section("Status & checks") { status }
          }
          if shouldShowRecommendation {
            section("Recommendation") { recommendation }
          }
          if let body = cleanedFullBody {
            section("Full decision details") {
              WorkspaceMarkdownContent(
                blocks: WorkspaceMarkdownParser.parse(body),
                bodyFont: bodyFont,
                textColor: WorkspaceTheme.ink
              )
            }
          }
          if let context = cleanedAskContext, context != cleanedFullBody {
            section("Additional context") {
              WorkspaceMarkdownContent(
                blocks: WorkspaceMarkdownParser.parse(context),
                bodyFont: bodyFont,
                textColor: WorkspaceTheme.muted
              )
            }
          }
        }
        .padding(.top, 4)
      } label: {
        Text("Background & full message")
          .font(smallFont.weight(.medium))
          .foregroundStyle(WorkspaceTheme.muted)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .textSelection(.enabled)
  }

  private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(title)
        .font(titleFont)
        .foregroundStyle(WorkspaceTheme.muted)
        .accessibilityAddTraits(.isHeader)
      content()
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var notStated: some View {
    Text("Not stated")
      .font(bodyFont.italic())
      .foregroundStyle(WorkspaceTheme.muted)
  }

  private func line(_ text: String, weight: Font.Weight = .regular, color: Color = WorkspaceTheme.ink) -> some View {
    Text(FleetDecisionPresentation.displayText(text))
      .font(bodyFont.weight(weight))
      .foregroundStyle(color)
      .lineLimit(isTruncatedMode ? 3 : nil)
      .fixedSize(horizontal: false, vertical: true)
  }

  // MARK: Goal

  @ViewBuilder private var goal: some View {
    let title = view.goal.title.map(FleetDecisionPresentation.displayText).flatMap { $0.isEmpty ? nil : $0 }
    let text = view.goal.text.map(FleetDecisionPresentation.displayText).flatMap { $0.isEmpty ? nil : $0 }
    if view.goal.unknown || (title == nil && text == nil) {
      notStated
    } else {
      if let title { line(title, weight: .semibold) }
      if let text, text != title { line(text) }
    }
  }

  // MARK: Status

  @ViewBuilder private var status: some View {
    let s = view.status
    if s.isEmpty {
      notStated
    } else {
      bucket(s.done, symbol: "checkmark.circle", color: WorkspaceTheme.live, label: "Done")
      bucket(s.blocked, symbol: "hand.raised", color: WorkspaceTheme.caution, label: "Blocked")
      bucket(s.unverified, symbol: "questionmark.circle", color: WorkspaceTheme.muted, label: "Unverified")
      ForEach(s.prs) { pr in
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          Image(systemName: "arrow.triangle.pull")
            .font(smallFont)
            .foregroundStyle(WorkspaceTheme.muted)
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 1) {
            let prDisplay = [pr.ref, pr.title].compactMap { $0 }.joined(separator: " ")
            if let prURL = GitHubPRLink.url(fromRef: pr.ref, fallbackRepo: fallbackRepo, explicitURL: fallbackPRURL) {
              Link(destination: prURL) {
                HStack(alignment: .firstTextBaseline, spacing: 3) {
                  Text(FleetDecisionPresentation.displayText(prDisplay))
                    .font(bodyFont.weight(.medium))
                    .lineLimit(isTruncatedMode ? 3 : nil)
                    .fixedSize(horizontal: false, vertical: true)
                  Text("↗")
                    .font(smallFont)
                }
              }
              .help("Open \(pr.ref) on GitHub")
            } else {
              line(prDisplay, weight: .medium)
            }
            if !pr.facts.isEmpty {
              Text(FleetDecisionPresentation.displayText(pr.facts.joined(separator: " · ")))
                .font(smallFont)
                .foregroundStyle(WorkspaceTheme.muted)
                .lineLimit(isTruncatedMode ? 2 : nil)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private func bucket(_ items: [String], symbol: String, color: Color, label: String) -> some View {
    ForEach(Array(items.prefix(listLimit).enumerated()), id: \.offset) { _, item in
      HStack(alignment: .firstTextBaseline, spacing: 5) {
        Image(systemName: symbol)
          .font(smallFont)
          .foregroundStyle(color)
          .accessibilityLabel(label)
        line(item)
      }
    }
    if items.count > listLimit {
      Text("+\(items.count - listLimit) more \(label.lowercased())")
        .font(smallFont)
        .foregroundStyle(WorkspaceTheme.muted)
    }
  }

  // MARK: Decision

  @ViewBuilder private var decision: some View {
    let d = view.decision
    if d.unknown && d.question == nil && d.options.isEmpty {
      notStated
    } else {
      if let question = d.question { line(question) }
      let anyOptionHasConsequence = d.options.contains { $0.consequence != nil || $0.adminBypass }
      ForEach(Array(d.options.enumerated()), id: \.offset) { _, option in
        VStack(alignment: .leading, spacing: 3) {
          HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text("•").font(bodyFont).foregroundStyle(WorkspaceTheme.muted)
            line(option.label, weight: .medium)
            if isRecommended(option) { NeedsYouRecommendedTag() }
          }
          Group {
            if option.adminBypass {
              NeedsYouAdminBypassCaption()
            }
            if let consequence = option.consequence, !(option.adminBypass && consequence.lowercased().hasPrefix("admin bypass")) {
              Text(FleetDecisionPresentation.displayText(consequence))
                .font(smallFont)
                .foregroundStyle(WorkspaceTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
            } else if option.consequence == nil && !option.adminBypass && anyOptionHasConsequence {
              Text("Consequence: Not stated")
                .font(smallFont.italic())
                .foregroundStyle(WorkspaceTheme.muted)
            }
          }
          .padding(.leading, 12)
        }
        .padding(.vertical, 3)
      }
      if presentation.questionItemCount >= 2 {
        Text("\(presentation.questionItemCount) separate questions, each answered on its own.")
          .font(smallFont)
          .foregroundStyle(WorkspaceTheme.muted)
      }
    }
  }

  private var shouldShowRecommendation: Bool {
    let r = view.recommendation
    let label = r.label ?? r.option
    if r.unknown || (label == nil && r.why == nil) { return false }
    if label == nil,
       let why = r.why,
       let question = view.decision.question,
       FleetDecisionPresentation.normalized(why) == FleetDecisionPresentation.normalized(question) {
      return false
    }
    return true
  }

  private func isRecommended(_ option: FleetDecisionView.Option) -> Bool {
    if option.recommended { return true }
    guard let key = view.recommendation.option else { return false }
    return FleetDecisionPresentation.identity(key) == FleetDecisionPresentation.identity(option.value)
  }

  // MARK: Recommendation

  @ViewBuilder private var recommendation: some View {
    let r = view.recommendation
    let label = r.label ?? r.option
    if r.unknown || (label == nil && r.why == nil) {
      notStated
    } else {
      if let label { line(label, weight: .semibold) }
      if let why = r.why, FleetDecisionPresentation.normalized(why) != FleetDecisionPresentation.normalized(label ?? "") {
        line(why, color: WorkspaceTheme.ink.opacity(0.85))
      }
    }
  }
}

/// The small label under or beside the recommended option.
struct NeedsYouRecommendedTag: View {
  var body: some View {
    Text("Recommended")
      .font(.caption2.weight(.semibold))
      .foregroundStyle(WorkspaceTheme.live)
      .fixedSize()
  }
}

/// The plain warning on an option that merges over a required review.
struct NeedsYouAdminBypassCaption: View {
  var body: some View {
    Label("Admin bypass — skips required review", systemImage: "exclamationmark.triangle.fill")
      .font(.caption2.weight(.medium))
      .foregroundStyle(WorkspaceTheme.caution)
      .fixedSize(horizontal: false, vertical: true)
  }
}

/// Option cards stacked vertically: Recommended first, full wrapping title,
/// After outcome, Tradeoff, Not checked, Why recommended, undo caption, and
/// inline Confirm tier for high-impact choices.
struct NeedsYouDecisionButtons: View {
  let buttons: [FleetDecisionButton]
  var inFlightOption: String? = nil
  let onAnswer: (FleetDecisionButton) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      ForEach(Array(buttons.enumerated()), id: \.element.id) { index, button in
        NeedsYouOptionCardRow(
          button: button,
          index: index,
          isSendingThis: inFlightOption == button.value,
          disabled: inFlightOption != nil,
          onAnswer: { onAnswer(button) }
        )
      }
    }
    .frame(maxWidth: 620, alignment: .leading)
  }
}

private struct NeedsYouOptionCardRow: View {
  let button: FleetDecisionButton
  let index: Int
  let isSendingThis: Bool
  let disabled: Bool
  let onAnswer: () -> Void

  @State private var awaitingConfirm = false

  private var confirmPrompt: String {
    if button.adminBypass { return "Admin bypass skips required review checks. Confirm?" }
    if !button.effects.isEmpty {
      return "This will: \(button.effects.map { $0.replacingOccurrences(of: "_", with: " ") }.joined(separator: ", ")). Confirm?"
    }
    return "This action is hard to undo. Confirm?"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        if button.recommended { NeedsYouRecommendedTag() }
        if button.adminBypass { NeedsYouAdminBypassCaption() }
      }
      Text(button.label)
        .font(WorkspaceTheme.Typography.body.weight(.semibold))
        .foregroundStyle(WorkspaceTheme.ink)
        .fixedSize(horizontal: false, vertical: true)
      if let outcome = button.outcomeText {
        Text("After: \(FleetDecisionPresentation.displayText(outcome))")
          .font(WorkspaceTheme.Typography.secondary)
          .foregroundStyle(WorkspaceTheme.ink.opacity(0.9))
          .fixedSize(horizontal: false, vertical: true)
      }
      if let tradeoff = button.tradeoff, !tradeoff.isEmpty {
        Label(FleetDecisionPresentation.displayText(tradeoff), systemImage: "arrow.left.arrow.right")
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let notChecked = button.notChecked, !notChecked.isEmpty {
        Label("Not checked: \(FleetDecisionPresentation.displayText(notChecked))", systemImage: "exclamationmark.circle")
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.caution)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let why = button.recommendedBecause, button.recommended, !why.isEmpty {
        Label("Why: \(FleetDecisionPresentation.displayText(why))", systemImage: "sparkles")
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.live)
          .fixedSize(horizontal: false, vertical: true)
      }
      if awaitingConfirm {
        HStack(spacing: 8) {
          Text(confirmPrompt)
            .font(.caption.weight(.semibold))
            .foregroundStyle(button.adminBypass ? WorkspaceTheme.caution : WorkspaceTheme.ink)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 4)
          WorkspaceActionButton(prominent: true, small: true) {
            awaitingConfirm = false
            onAnswer()
          } label: {
            Text("Confirm")
          }
          Button("Cancel") { awaitingConfirm = false }
            .buttonStyle(.borderless)
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }
      } else {
        HStack(spacing: 8) {
          WorkspaceActionButton(prominent: button.recommended, small: true) {
            if button.needsConfirm && !button.needsCustomInput {
              awaitingConfirm = true
            } else {
              onAnswer()
            }
          } label: {
            if isSendingThis {
              HStack(spacing: 5) {
                ProgressView().controlSize(.mini)
                Text("Sending…")
              }
            } else {
              HStack(spacing: 4) {
                Text(button.needsCustomInput ? "Provide answer…" : (button.recommended ? "Choose recommended" : "Choose this"))
                if button.needsCustomInput {
                  Image(systemName: "pencil.line").font(.caption2.weight(.semibold)).accessibilityHidden(true)
                }
              }
            }
          }
          .disabled(disabled)
          .accessibilityLabel(button.label)
          .accessibilityHint(button.adminBypass ? "Admin bypass: skips required review" : "")
          if let undoCaption = button.undoCaption {
            Text(undoCaption)
              .font(.caption)
              .foregroundStyle(WorkspaceTheme.muted)
          }
        }
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .fill(button.recommended ? WorkspaceTheme.live.opacity(0.06) : WorkspaceTheme.surfaceFill.opacity(0.45))
    )
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .stroke(
          button.adminBypass ? WorkspaceTheme.caution.opacity(0.6) : (button.recommended ? WorkspaceTheme.live.opacity(0.45) : WorkspaceTheme.edge.opacity(0.55)),
          lineWidth: 1
        )
    )
  }
}

/// Prompt + placeholder metadata for an inline Needs You Answer Composer on macOS.
struct NeedsYouInlineAnswerDraft: Equatable {
  let prompt: String
  let placeholder: String

  static func forButton(_ button: FleetDecisionButton, headline: String? = nil) -> NeedsYouInlineAnswerDraft {
    let prompt = NeedsYouInputDetector.suggestedPrompt(for: button.label, explicitPrompt: button.inputPrompt)
    let explicitPlaceholder = button.inputPlaceholder?.trimmingCharacters(in: .whitespacesAndNewlines)
    let placeholder = (explicitPlaceholder?.isEmpty == false)
      ? explicitPlaceholder!
      : NeedsYouInputDetector.suggestedPlaceholder(for: button.label, headline: headline)
    return NeedsYouInlineAnswerDraft(prompt: prompt, placeholder: placeholder)
  }

  static func forOption(label: String?, action: FleetCardAction? = nil, headline: String? = nil) -> NeedsYouInlineAnswerDraft {
    let prompt = NeedsYouInputDetector.suggestedPrompt(for: label, explicitPrompt: action?.inputPrompt)
    let explicitPlaceholder = action?.inputPlaceholder?.trimmingCharacters(in: .whitespacesAndNewlines)
    let placeholder = (explicitPlaceholder?.isEmpty == false)
      ? explicitPlaceholder!
      : NeedsYouInputDetector.suggestedPlaceholder(for: label ?? "", headline: headline)
    return NeedsYouInlineAnswerDraft(prompt: prompt, placeholder: placeholder)
  }
}

/// Inline Answer Composer shown inside a macOS Needs You card when tapping an
/// input-seeking button (e.g. "Choose a domain") or "Custom answer…".
struct NeedsYouInlineAnswerComposer: View {
  let draftConfig: NeedsYouInlineAnswerDraft
  var isBusy: Bool = false
  let onSubmit: (String) -> Void
  let onCancel: () -> Void

  @State private var text: String = ""
  @FocusState private var isFocused: Bool

  private var trimmed: String {
    text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(draftConfig.prompt)
        .font(.caption.weight(.semibold))
        .foregroundStyle(WorkspaceTheme.ink)
        .fixedSize(horizontal: false, vertical: true)

      TextField(draftConfig.placeholder, text: $text, axis: .vertical)
        .textFieldStyle(.plain)
        .font(WorkspaceTheme.Typography.secondary)
        .lineLimit(2...5)
        .focused($isFocused)
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(WorkspaceTheme.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .stroke(WorkspaceTheme.edge, lineWidth: 1)
        )
        .onSubmit {
          submitIfReady()
        }

      HStack(spacing: 8) {
        WorkspaceActionButton(prominent: true, small: true) {
          submitIfReady()
        } label: {
          if isBusy {
            HStack(spacing: 4) {
              ProgressView().controlSize(.mini)
              Text("Sending…")
            }
          } else {
            Text("Send Answer")
          }
        }
        .disabled(trimmed.isEmpty || isBusy)

        Button("Cancel", action: onCancel)
          .buttonStyle(.borderless)
          .font(.caption)
          .foregroundStyle(WorkspaceTheme.muted)
          .disabled(isBusy)

        Spacer(minLength: 0)
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(WorkspaceTheme.surfaceFill.opacity(0.65), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 9, style: .continuous)
        .stroke(WorkspaceTheme.live.opacity(0.35), lineWidth: 1)
    )
    .onAppear {
      isFocused = true
    }
  }

  private func submitIfReady() {
    guard !trimmed.isEmpty, !isBusy else { return }
    let value = trimmed
    text = ""
    onSubmit(value)
  }
}

/// Links that back the decision, in their own section after it.
struct NeedsYouDecisionEvidence: View {
  let evidence: [FleetDecisionView.Evidence]
  var compact = false
  @Environment(\.hubMediaAuth) private var hubMediaAuth

  var body: some View {
    let resolved = evidence.compactMap { item -> (label: String, url: URL)? in
      guard let url = item.link(auth: hubMediaAuth) else { return nil }
      return (item.label, url)
    }
    if !resolved.isEmpty {
      VStack(alignment: .leading, spacing: 3) {
        Text("Evidence")
          .font(compact ? .system(size: 10, weight: .semibold) : .caption.weight(.semibold))
          .foregroundStyle(WorkspaceTheme.muted)
          .accessibilityAddTraits(.isHeader)
        ForEach(Array(resolved.enumerated()), id: \.offset) { _, item in
          Link("\(FleetDecisionPresentation.displayText(item.label)) ↗", destination: item.url)
            .font(compact ? .system(size: 10) : .caption)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}

/// Quick replies that are not an option: each sends as typed, straight away.
/// They never fill the reply field.
struct NeedsYouQuickReplies: View {
  let replies: [String]
  let onSend: (String) -> Void

  var body: some View {
    if !replies.isEmpty {
      VStack(alignment: .leading, spacing: 4) {
        Text("Quick replies")
          .font(.caption.weight(.semibold))
          .foregroundStyle(WorkspaceTheme.muted)
          .accessibilityAddTraits(.isHeader)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 6) { chips }
          VStack(alignment: .leading, spacing: 4) { chips }
        }
      }
    }
  }

  @ViewBuilder private var chips: some View {
    ForEach(replies, id: \.self) { reply in
      Button(reply) { onSend(reply) }
        .buttonStyle(.borderless)
        .font(.caption)
        .foregroundStyle(WorkspaceTheme.live)
        .help("Send this reply to the agent")
    }
  }
}

/// Inline media gallery for macOS Needs You inspector & cards:
/// - `"image"` -> `AuthenticatedHubImage` inline thumbnail + lightbox
/// - `"video"` -> clickable video tile + `AVKit` `VideoPlayer` sheet + `"Play Video over Tailscale"` `Link`
/// - `"html"` -> HTML preview tile + `"Open Preview over Tailscale"` `Link`
struct NeedsYouMediaGallery: View {
  let media: [FleetDecisionView.Media]
  var compact = false

  @Environment(\.hubMediaAuth) private var hubMediaAuth
  @State private var selectedImageItem: FleetDecisionView.Media? = nil
  @State private var selectedVideoItem: FleetDecisionView.Media? = nil

  private var imageMedia: [FleetDecisionView.Media] {
    media.filter { $0.resolvedMediaType == "image" }
  }

  private var nonImageMedia: [FleetDecisionView.Media] {
    media.filter { $0.resolvedMediaType != "image" }
  }

  private var pairedGroups: [(before: FleetDecisionView.Media, after: FleetDecisionView.Media)] {
    let grouped = Dictionary(grouping: imageMedia.filter { $0.pairGroupId != nil }, by: { $0.pairGroupId! })
    return grouped.keys.sorted().compactMap { key in
      guard let items = grouped[key],
            let before = items.first(where: { $0.kind == "before" }),
            let after = items.first(where: { $0.kind == "after" }) else { return nil }
      return (before: before, after: after)
    }
  }

  private var unpairedImages: [FleetDecisionView.Media] {
    let pairedIDs = Set(pairedGroups.flatMap { [$0.before.id, $0.after.id] })
    return imageMedia.filter { !pairedIDs.contains($0.id) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 4 : 8) {
      if compact {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(media) { item in
              mediaTile(item, height: 56, width: 98)
            }
          }
        }
      } else {
        ForEach(Array(pairedGroups.enumerated()), id: \.offset) { _, pair in
          BeforeAfterComparisonView(
            before: InlineVisualItem(id: pair.before.id, url: pair.before.url, label: pair.before.label, kind: "before"),
            after: InlineVisualItem(id: pair.after.id, url: pair.after.url, label: pair.after.label, kind: "after"),
            maxHeight: 190,
            onTapItem: { tapped in
              selectedImageItem = tapped.id == pair.before.id ? pair.before : pair.after
            }
          )
        }
        if !unpairedImages.isEmpty {
          ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
              ForEach(unpairedImages) { item in
                mediaTile(item, height: 108, width: 150)
              }
            }
          }
        }
        if !nonImageMedia.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(nonImageMedia) { item in
              richNonImageRow(item)
            }
          }
        }
      }
    }
    .sheet(item: $selectedImageItem) { item in
      VStack(spacing: 12) {
        HStack {
          Text(item.label ?? item.kind.capitalized)
            .font(.headline)
          Spacer()
          if let externalURL = item.resolvedPreviewURL(auth: hubMediaAuth) {
            Link("Open in Browser", destination: externalURL)
              .font(.caption)
          }
          Button("Close") { selectedImageItem = nil }
            .keyboardShortcut(.cancelAction)
        }
        AuthenticatedHubImage(
          rawURL: item.url,
          contentMode: .fit,
          showExternalFallbackLink: true,
          placeholderMinHeight: 260
        )
        .frame(maxWidth: 760, maxHeight: 540)
      }
      .padding(16)
      .frame(minWidth: 420, minHeight: 300)
      .environment(\.hubMediaAuth, hubMediaAuth)
    }
    .sheet(item: $selectedVideoItem) { item in
      NeedsYouVideoPlayerSheet(item: item)
        .environment(\.hubMediaAuth, hubMediaAuth)
    }
  }

  private func badge(_ item: FleetDecisionView.Media) -> String {
    switch item.resolvedMediaType {
    case "video": return "Video"
    case "html": return "HTML"
    default:
      switch item.kind.lowercased() {
      case "before": return "Before"
      case "after": return "After"
      case "diff": return "Diff"
      default: return item.label ?? "Screenshot"
      }
    }
  }

  @ViewBuilder
  private func mediaTile(_ item: FleetDecisionView.Media, height: CGFloat, width: CGFloat?) -> some View {
    switch item.resolvedMediaType {
    case "video":
      videoTile(item, height: height, width: width)
    case "html":
      htmlTile(item, height: height, width: width)
    default:
      imageTile(item, height: height, width: width)
    }
  }

  private func imageTile(_ item: FleetDecisionView.Media, height: CGFloat, width: CGFloat?) -> some View {
    Button { selectedImageItem = item } label: {
      ZStack(alignment: .topLeading) {
        AuthenticatedHubImage(
          rawURL: item.url,
          contentMode: .fill,
          showExternalFallbackLink: false,
          placeholderMinHeight: height
        )
        .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
        .clipped()

        Text(badge(item))
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(.white)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(item.kind.lowercased() == "after" ? WorkspaceTheme.live : Color.black.opacity(0.7), in: Capsule())
          .padding(5)
      }
      .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
      .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(Color.primary.opacity(0.12), lineWidth: 1))
    }
    .buttonStyle(.plain)
    .help(item.label ?? badge(item))
  }

  private func videoTile(_ item: FleetDecisionView.Media, height: CGFloat, width: CGFloat?) -> some View {
    Button { selectedVideoItem = item } label: {
      ZStack {
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .fill(Color.black.opacity(0.82))
        VStack(spacing: 4) {
          Image(systemName: "play.circle.fill")
            .font(.system(size: compact ? 18 : 24))
            .foregroundStyle(.white)
          Text(item.label ?? "Play Video")
            .font(.system(size: 9.5, weight: .medium))
            .foregroundStyle(.white.opacity(0.9))
            .lineLimit(1)
            .padding(.horizontal, 6)
        }
      }
      .overlay(alignment: .topLeading) {
        Text("Video")
          .font(.system(size: 9.5, weight: .semibold))
          .foregroundStyle(.white)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(WorkspaceTheme.live, in: Capsule())
          .padding(5)
      }
      .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
      .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(Color.primary.opacity(0.15), lineWidth: 1))
    }
    .buttonStyle(.plain)
    .help(item.label ?? "Play Video")
  }

  @ViewBuilder
  private func htmlTile(_ item: FleetDecisionView.Media, height: CGFloat, width: CGFloat?) -> some View {
    let resolved = item.resolvedPreviewURL(auth: hubMediaAuth)
    let tileBody = ZStack {
      RoundedRectangle(cornerRadius: 7, style: .continuous)
        .fill(WorkspaceTheme.surfaceFill)
      VStack(spacing: 4) {
        Image(systemName: "doc.richtext")
          .font(.system(size: compact ? 16 : 20))
          .foregroundStyle(WorkspaceTheme.live)
        Text(item.label ?? "HTML Preview")
          .font(.system(size: 9.5, weight: .medium))
          .foregroundStyle(WorkspaceTheme.ink)
          .lineLimit(1)
          .padding(.horizontal, 6)
      }
    }
    .overlay(alignment: .topLeading) {
      Text("HTML")
        .font(.system(size: 9.5, weight: .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(Color.blue.opacity(0.85), in: Capsule())
        .padding(5)
    }
    .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(Color.primary.opacity(0.12), lineWidth: 1))

    if let resolved {
      Link(destination: resolved) {
        tileBody
      }
      .help("Open Preview over Tailscale")
    } else {
      tileBody
    }
  }

  @ViewBuilder
  private func richNonImageRow(_ item: FleetDecisionView.Media) -> some View {
    let isVideo = item.resolvedMediaType == "video"
    let externalURL = item.resolvedPreviewURL(auth: hubMediaAuth)
    HStack(spacing: 10) {
      Image(systemName: isVideo ? "play.rectangle.fill" : "globe")
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(isVideo ? WorkspaceTheme.live : Color.blue)
        .frame(width: 28, height: 28)
        .background((isVideo ? WorkspaceTheme.live : Color.blue).opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

      VStack(alignment: .leading, spacing: 2) {
        Text(item.label ?? (isVideo ? "Video recording" : "Interactive HTML preview"))
          .font(WorkspaceTheme.Typography.secondary.weight(.medium))
          .foregroundStyle(WorkspaceTheme.ink)
          .lineLimit(2)
        Text(isVideo ? "Video artifact" : "HTML artifact")
          .font(.caption2)
          .foregroundStyle(WorkspaceTheme.muted)
      }

      Spacer(minLength: 6)

      if isVideo {
        WorkspaceActionButton(prominent: true, small: true) {
          selectedVideoItem = item
        } label: {
          Label("Play", systemImage: "play.fill")
        }
        if let externalURL {
          Link("Play Video over Tailscale ↗", destination: externalURL)
            .font(.caption.weight(.medium))
        }
      } else if let externalURL {
        Link("Open Preview over Tailscale ↗", destination: externalURL)
          .font(.caption.weight(.semibold))
      }
    }
    .padding(8)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(WorkspaceTheme.surfaceFill.opacity(0.55), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(WorkspaceTheme.edge.opacity(0.6), lineWidth: 0.75))
  }
}

private struct NeedsYouVideoPlayerSheet: View {
  let item: FleetDecisionView.Media
  @Environment(\.dismiss) private var dismiss
  @Environment(\.hubMediaAuth) private var hubMediaAuth
  @State private var player: AVPlayer? = nil

  var body: some View {
    let playback = item.resolvedVideoPlayback(auth: hubMediaAuth)
    VStack(spacing: 12) {
      HStack {
        Text(item.label ?? "Video Preview")
          .font(.headline)
        Spacer()
        if let externalURL = playback?.externalPreviewURL {
          Link("Play Video over Tailscale ↗", destination: externalURL)
            .font(.caption.weight(.semibold))
        }
        Button("Close") { dismiss() }
          .keyboardShortcut(.cancelAction)
      }

      if let player {
        VideoPlayer(player: player)
          .frame(minWidth: 520, minHeight: 320)
          .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
      } else {
        VStack(spacing: 8) {
          Image(systemName: "video.slash")
            .font(.title2)
            .foregroundStyle(WorkspaceTheme.muted)
          Text("Unable to resolve a playable Tailscale or Hub video URL.")
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }
        .frame(minWidth: 420, minHeight: 240)
      }
    }
    .padding(16)
    .frame(minWidth: 560, minHeight: 380)
    .onAppear {
      guard let playback else { return }
      if let token = playback.bearerToken {
        let asset = AVURLAsset(
          url: playback.url,
          options: ["AVURLAssetHTTPHeaderFieldsKey": ["Authorization": "Bearer \(token)"]]
        )
        player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
      } else {
        player = AVPlayer(url: playback.url)
      }
      player?.play()
    }
    .onDisappear {
      player?.pause()
      player = nil
    }
  }
}
