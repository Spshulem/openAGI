import Foundation
import SupervisorChannelsKit

/// One option the owner can pick, merged from the card's actions (what is
/// sent) and the contract's options (label, after/consequence, tradeoff, undo, flags).
struct DecisionChoice: Equatable, Identifiable {
    let action: SupervisorCardAction
    let label: String
    let consequence: String?
    var summary: String? = nil
    var after: String? = nil
    var tradeoff: String? = nil
    var undo: String? = nil
    var undoHow: String? = nil
    var notChecked: String? = nil
    var recommendedBecause: String? = nil
    var effects: [String] = []
    let recommended: Bool
    let adminBypass: Bool

    var id: String { "\(action.op):\(DecisionContract.identity(action.value ?? label))" }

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
        case "easy":
            return undoHow.map { "Easy to undo · \($0)" } ?? "Easy to undo"
        case "hard":
            return undoHow.map { "Hard to undo · \($0)" } ?? "Hard to undo"
        case "impossible":
            return undoHow.map { "Permanent · \($0)" } ?? "Permanent — cannot be undone"
        default:
            return nil
        }
    }

    /// What VoiceOver reads after the label, and what UI tests assert on.
    var accessibilityValue: String {
        [recommended ? "Recommended" : nil, adminBypass ? DecisionContract.bypassCaption : nil]
            .compactMap { $0 }
            .joined(separator: ", ")
    }
}

extension SupervisorDecisionView {
    /// Projects a canonical `CompiledDecision` (Schema v3) into `SupervisorDecisionView`
    /// without fallback boilerplate or mid-sentence truncation.
    init(compiledDecision compiled: CompiledDecision, fallbackKind: String? = nil) {
        let cleanedAsk = DecisionContract.clean(compiled.ask) ?? DecisionContract.clean(compiled.title)
        let cleanedSituation = DecisionContract.clean(compiled.situation)
        let cleanedBlocker = DecisionContract.clean(compiled.blocker)
        let cleanedGoal = DecisionContract.clean(compiled.goal)
        let cleanedProject = DecisionContract.clean(compiled.project)

        let goal = Goal(
            title: cleanedProject,
            text: cleanedGoal,
            unknown: cleanedProject == nil && cleanedGoal == nil
        )

        var prs: [PullRequest] = []
        if let pr = compiled.pr {
            var facts: [String] = []
            if let ci = DecisionContract.clean(pr.ciState) {
                facts.append("CI: \(ci)")
            }
            if let review = DecisionContract.clean(pr.reviewDecision) {
                facts.append("Review: \(review)")
            }
            if let mergeState = DecisionContract.clean(pr.mergeStateStatus) {
                facts.append("Merge: \(mergeState)")
            }
            if let unresolved = pr.unresolvedThreads, unresolved > 0 {
                facts.append("\(unresolved) unresolved threads")
            }
            if let story = DecisionContract.clean(pr.userStory) {
                facts.append(story)
            }
            if let diff = DecisionContract.clean(pr.diffSummary) {
                facts.append(diff)
            }
            prs.append(PullRequest(
                ref: pr.ref.isEmpty ? "#\(pr.number)" : pr.ref,
                title: DecisionContract.clean(pr.title),
                facts: facts
            ))
        }

        let isUnreachable = compiled.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "unreachable"
        let status = Status(
            done: cleanedSituation.map { [$0] } ?? [],
            blocked: cleanedBlocker.map { [$0] } ?? [],
            unverified: isUnreachable ? compiled.critic.issues : [],
            prs: prs,
            unknown: cleanedSituation == nil && cleanedBlocker == nil && prs.isEmpty
        )

        let mappedOptions: [Option] = compiled.options.map { opt in
            Option(
                value: opt.value,
                label: opt.label,
                consequence: DecisionContract.clean(opt.consequence),
                after: DecisionContract.clean(opt.after),
                tradeoff: DecisionContract.clean(opt.tradeoffs),
                undo: opt.undo,
                undoHow: DecisionContract.clean(opt.undoHow),
                notChecked: nil,
                recommendedBecause: DecisionContract.clean(opt.recommendedBecause),
                effects: opt.adminBypass ? ["admin_bypass"] : [],
                adminBypass: opt.adminBypass,
                recommended: opt.recommended,
                requiresInput: opt.requiresInput,
                inputPrompt: DecisionContract.clean(opt.inputPrompt),
                inputPlaceholder: nil
            )
        }

        let decision = Decision(
            question: cleanedAsk,
            options: mappedOptions,
            unknown: cleanedAsk == nil && mappedOptions.isEmpty
        )

        let rec = Recommendation(
            option: DecisionContract.clean(compiled.recommendation.optionValue),
            label: DecisionContract.clean(compiled.recommendation.label),
            why: DecisionContract.clean(compiled.recommendation.rationale),
            unknown: DecisionContract.clean(compiled.recommendation.optionValue) == nil
                && DecisionContract.clean(compiled.recommendation.label) == nil
                && DecisionContract.clean(compiled.recommendation.rationale) == nil
        )

        var seenEvidenceURLs = Set<String>()
        var evidenceItems: [Evidence] = []
        if let pr = compiled.pr, let prURL = DecisionContract.clean(pr.url),
           seenEvidenceURLs.insert(prURL).inserted {
            let label = pr.ref.isEmpty ? "PR #\(pr.number)" : pr.ref
            evidenceItems.append(Evidence(label: label, url: prURL))
        }
        for link in compiled.links {
            guard let url = DecisionContract.clean(link.url),
                  seenEvidenceURLs.insert(url).inserted else { continue }
            evidenceItems.append(Evidence(label: DecisionContract.clean(link.label) ?? url, url: url))
        }

        let mediaItems: [Media] = compiled.media.map { item in
            Media(
                id: item.id,
                kind: item.kind,
                mediaType: item.mediaType,
                mimeType: item.mimeType,
                label: DecisionContract.clean(item.label),
                url: item.url,
                tailscaleUrl: item.tailscaleUrl,
                previewUrl: item.previewUrl,
                pairGroupId: item.pairGroupId
            )
        }

        let blockerModel: Blocker? = cleanedBlocker.map { text in
            Blocker(
                need: text,
                usedFor: nil,
                whyYou: nil,
                tried: [],
                site: nil,
                account: nil,
                window: nil,
                completableFrom: ["iphone", "mac"],
                resume: nil,
                unblocksCount: nil
            )
        }

        self.init(
            version: compiled.version,
            kind: fallbackKind,
            ask: cleanedAsk,
            today: cleanedSituation,
            heldUp: cleanedBlocker,
            blocker: blockerModel,
            goal: goal,
            status: status,
            decision: decision,
            recommendation: rec,
            unknowns: [],
            evidence: evidenceItems,
            media: mediaItems
        )
    }
}

extension SupervisorCard {
    /// Canonical `SupervisorDecisionView` derived strictly from `compiledDecision`
    /// when present, falling back to legacy `decisionView` only when `compiledDecision == nil`.
    var effectiveDecisionView: SupervisorDecisionView? {
        if let compiled = compiledDecision {
            return SupervisorDecisionView(compiledDecision: compiled, fallbackKind: kind)
        }
        return decisionView
    }
}

enum DecisionContract {
    static let notStated = "Not stated"
    static let bypassCaption = "Admin bypass — skips required review"

    /// Lowercased, trimmed, without the hub's "(admin bypass)" suffix: how
    /// two spellings of one option are recognised as the same option.
    /// Keeps leading numbering so legacy numbered options stay distinct.
    static func normalized(_ text: String?) -> String {
        stripBypassSuffix(text ?? "").lowercased()
    }

    /// Exact identity of an answer: trimmed, without the "(admin bypass)"
    /// suffix, case and leading numbering kept ("1. X…" and "2. X…" differ).
    static func identity(_ text: String?) -> String {
        stripBypassSuffix(text ?? "").replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    }

    static func stripBypassSuffix(_ label: String) -> String {
        label
            .replacingOccurrences(of: #"\s*\(admin bypass\)\s*$"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Display-only label cleaner: removes "(admin bypass)" and leading "1. " numbering.
    static func cleanLabel(_ label: String) -> String {
        stripBypassSuffix(label)
            .replacingOccurrences(of: #"^\s*\d{1,2}[.)]\s+"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Never let a truncated legacy `…` option overwrite a full action label.
    fileprivate static func preferredLabel(optionLabel: String?, actionLabel: String?) -> String {
        let opt = cleanLabel(optionLabel ?? "")
        let act = cleanLabel(actionLabel ?? "")
        if opt.isEmpty { return act }
        if act.isEmpty { return opt }
        let optTrunc = opt.hasSuffix("…") || opt.hasSuffix("...")
        let actTrunc = act.hasSuffix("…") || act.hasSuffix("...")
        if optTrunc && !actTrunc { return act }
        if actTrunc && !optTrunc { return opt }
        return act.count > opt.count ? act : opt
    }

    /// Operations that do more than record an answer (guarded merges, CI
    /// fixes, preferences) or that the app handles locally. A card carrying
    /// one keeps the hub's own buttons and their handlers; the contract
    /// still shows its four sections above them.
    static let executableOps: Set<String> = ["merge", "merge_and_deploy", "fix_ci", "preference", "set_preference", "watch_ci"]
    static let localOptions: Set<String> = ["answer question", "review plan"]
    /// Operations of an ask with several questions: opening the walkthrough
    /// and sending item answers. Never a decision button of their own.
    static let walkthroughOps: Set<String> = ["review_items", "answer_items"]
    static let specializedKinds: Set<String> = ["ready", "merge_ready", "pr_ready", "ci_failed", "preference", "suggestion", "completed"]

    /// Whether the contract's option buttons replace the card's buttons:
    /// when `compiledDecision` is present with options, it always owns them;
    /// otherwise only plain answer decisions on legacy `decisionView` do.
    static func ownsActions(_ card: SupervisorCard) -> Bool {
        if let compiled = card.compiledDecision {
            if card.hasQuestionWalkthrough { return false }
            if [card.primaryAction, card.secondaryAction].compactMap({ $0 }).contains(where: { walkthroughOps.contains($0.op.lowercased()) }) { return false }
            return !compiled.options.isEmpty
        }
        guard card.decisionView != nil else { return false }
        // Several questions in one ask are answered one by one in the
        // walkthrough (QuestionItemsView), never through option buttons.
        if card.questionItems.count >= 2 { return false }
        if [card.primaryAction, card.secondaryAction].compactMap({ $0 }).contains(where: { walkthroughOps.contains($0.op.lowercased()) }) { return false }
        if specializedKinds.contains((card.kind ?? "").lowercased()) { return false }
        let actions = [card.primaryAction, card.secondaryAction].compactMap { $0 } + card.extraActions
        if card.primaryAction?.op.lowercased() == "open_chat" { return false }
        for action in actions {
            if executableOps.contains(action.op.lowercased()) { return false }
            if localOptions.contains(normalized(action.label)) || localOptions.contains(normalized(action.value)) { return false }
        }
        if card.options.contains(where: { localOptions.contains(normalized($0)) }) { return false }
        return true
    }

    /// The hub's own actions as choice buttons, unchanged (operation, value,
    /// handler), for specialized cards on the decision screen.
    /// `recommendation`: the decision's recommended option, matched exactly
    /// (by value or label, never by similar wording), so the hub's
    /// recommendation is marked here too.
    static func passthrough(_ actions: [SupervisorCardAction],
                            recommendation: SupervisorDecisionView.Recommendation? = nil) -> [DecisionChoice] {
        var seen = Set<String>()
        let recommendedKeys: Set<String> = {
            guard let recommendation, !recommendation.unknown else { return [] }
            return Set([recommendation.option, recommendation.label].compactMap { $0 }.map(identity).filter { !$0.isEmpty })
        }()
        let choices: [DecisionChoice] = actions.compactMap { action in
            let key = "\(action.op.lowercased()):\(identity(action.value ?? action.label))"
            guard !action.label.isEmpty, !walkthroughOps.contains(action.op.lowercased()),
                  seen.insert(key).inserted else { return nil }
            let named = !recommendedKeys.isEmpty
                && (recommendedKeys.contains(identity(action.label)) || recommendedKeys.contains(identity(action.value)))
            return DecisionChoice(action: action, label: cleanLabel(action.label), consequence: nil,
                                  recommended: action.recommended || named, adminBypass: action.adminBypass)
        }
        // The recommended option leads, as on every other decision.
        return choices.filter(\.recommended) + choices.filter { !$0.recommended }
    }

    /// The decision's options in the order they are offered: strictly projected
    /// from `compiledDecision` when present, else from legacy `decisionView`.
    static func choices(for card: SupervisorCard) -> [DecisionChoice] {
        if let compiled = card.compiledDecision {
            guard ownsActions(card) else { return [] }
            return compiledChoices(from: compiled, card: card)
        }
        guard let view = card.decisionView, ownsActions(card) else { return [] }
        let options = view.decision.options
        let recommendedKey = view.recommendation.unknown ? "" : identity(view.recommendation.option ?? view.recommendation.label)
        func matches(_ option: SupervisorDecisionView.Option, _ action: SupervisorCardAction) -> Bool {
            let keys = [identity(option.value), identity(option.label)]
            return keys.contains(identity(action.value)) || keys.contains(identity(action.label))
        }
        func isRecommendedKey(_ keys: [String]) -> Bool {
            !recommendedKey.isEmpty && keys.contains(recommendedKey)
        }

        var out: [DecisionChoice] = []
        var seen = Set<String>()
        let actions = ([card.primaryAction, card.secondaryAction].compactMap { $0 } + card.extraActions).filter { action in
            let op = action.op.lowercased()
            let value = normalized(action.value)  // case-insensitive only for the fixed words below
            return !action.label.isEmpty
                && !["defer", "dismiss", "open_chat", "reply"].contains(op)
                && !walkthroughOps.contains(op)
                && !["dismiss", "later", "open thread"].contains(value)
        }
        for action in actions {
            let option = options.first { matches($0, action) }
            let label = preferredLabel(optionLabel: option?.label, actionLabel: action.label)
            // An operation other than a plain answer is its own choice even
            // when it shares a target (Merge PR / Merge & Deploy on one PR).
            let op = action.op.lowercased()
            let scope = op == "answer" ? "" : "\(op):"
            let keys = [identity(label), identity(action.value), identity(option?.value)]
                .filter { !$0.isEmpty }
                .map { scope + $0 }
            guard !keys.isEmpty, keys.allSatisfy({ !seen.contains($0) }) else { continue }
            seen.formUnion(keys)
            let recommended = action.recommended || option?.recommended == true || isRecommendedKey(keys)
            let bypass = action.adminBypass || option?.adminBypass == true
            let reqInput = action.requiresInput ?? option?.requiresInput
            let prompt = action.inputPrompt ?? option?.inputPrompt
            let placeholder = action.inputPlaceholder ?? option?.inputPlaceholder
            let effects = option?.effects ?? (op == "merge_and_deploy" ? ["merge", "deploy"] : (op == "merge" ? ["merge"] : []))
            out.append(DecisionChoice(
                action: SupervisorCardAction(op: action.op, label: label, value: action.value ?? option?.value,
                                             destructive: action.destructive, recommended: recommended, adminBypass: bypass,
                                             requiresInput: reqInput, inputPrompt: prompt, inputPlaceholder: placeholder),
                label: label,
                consequence: clean(option?.consequence),
                after: clean(option?.after),
                tradeoff: clean(option?.tradeoff),
                undo: option?.undo,
                undoHow: clean(option?.undoHow),
                notChecked: clean(option?.notChecked),
                recommendedBecause: clean(option?.recommendedBecause),
                effects: effects,
                recommended: recommended,
                adminBypass: bypass
            ))
        }
        // Options the hub did not turn into a button are still answers.
        for option in options {
            let keys = [identity(option.label), identity(option.value)].filter { !$0.isEmpty }
            guard !keys.isEmpty, keys.allSatisfy({ !seen.contains($0) }) else { continue }
            seen.formUnion(keys)
            let recommended = option.recommended || isRecommendedKey(keys)
            out.append(DecisionChoice(
                action: SupervisorCardAction(op: "answer", label: cleanLabel(option.label), value: option.value,
                                             recommended: recommended, adminBypass: option.adminBypass,
                                             requiresInput: option.requiresInput, inputPrompt: option.inputPrompt,
                                             inputPlaceholder: option.inputPlaceholder),
                label: cleanLabel(option.label),
                consequence: clean(option.consequence),
                after: clean(option.after),
                tradeoff: clean(option.tradeoff),
                undo: option.undo,
                undoHow: clean(option.undoHow),
                notChecked: clean(option.notChecked),
                recommendedBecause: clean(option.recommendedBecause),
                effects: option.effects,
                recommended: recommended,
                adminBypass: option.adminBypass
            ))
        }
        // Merge options come only from the card's live inspection.
        // Stable: the recommended option leads, the rest keep the hub's order.
        out.removeAll { card.replacesMerge($0.action) }
        return out.filter(\.recommended) + out.filter { !$0.recommended }
    }

    private static func compiledChoices(from compiled: CompiledDecision, card: SupervisorCard) -> [DecisionChoice] {
        let hubActions = ([card.primaryAction, card.secondaryAction].compactMap { $0 } + card.extraActions).filter { action in
            let op = action.op.lowercased()
            return !action.label.isEmpty && !["defer", "dismiss", "open_chat"].contains(op) && !walkthroughOps.contains(op)
        }
        let recKey = identity(compiled.recommendation.optionValue ?? compiled.recommendation.label)
        var seen = Set<String>()
        var out: [DecisionChoice] = []

        for opt in compiled.options {
            let label = cleanLabel(opt.label.isEmpty ? opt.value : opt.label)
            let rawValue = opt.value.isEmpty ? opt.label : opt.value
            let key = identity(rawValue.isEmpty ? label : rawValue)
            guard !key.isEmpty, seen.insert(key).inserted else { continue }

            let matchedAction = hubActions.first { action in
                let actionKeys = [identity(action.value), identity(action.label)]
                return actionKeys.contains(key) || actionKeys.contains(identity(opt.label))
            }
            let op = matchedAction?.op ?? "answer"
            let isRecommended = opt.recommended
                || (matchedAction?.recommended == true)
                || (!recKey.isEmpty && (recKey == key || recKey == identity(opt.label)))
            let isBypass = opt.adminBypass || (matchedAction?.adminBypass == true)
            let reqInput = opt.requiresInput || (matchedAction?.requiresInput == true)
            let prompt = clean(opt.inputPrompt) ?? clean(matchedAction?.inputPrompt)
            let placeholder = clean(matchedAction?.inputPlaceholder)
            let effects: [String] = {
                if op.lowercased() == "merge_and_deploy" { return ["merge", "deploy"] }
                if op.lowercased() == "merge" { return ["merge"] }
                return []
            }()

            let choice = DecisionChoice(
                action: SupervisorCardAction(
                    op: op,
                    label: label,
                    value: matchedAction?.value ?? rawValue,
                    destructive: (matchedAction?.destructive == true) || isBypass,
                    recommended: isRecommended,
                    adminBypass: isBypass,
                    requiresInput: reqInput,
                    inputPrompt: prompt,
                    inputPlaceholder: placeholder
                ),
                label: label,
                consequence: clean(opt.consequence),
                summary: clean(opt.summary),
                after: clean(opt.after),
                tradeoff: clean(opt.tradeoffs),
                undo: opt.undo,
                undoHow: clean(opt.undoHow),
                notChecked: nil,
                recommendedBecause: clean(opt.recommendedBecause) ?? (isRecommended ? clean(compiled.recommendation.rationale) : nil),
                effects: effects,
                recommended: isRecommended,
                adminBypass: isBypass
            )
            out.append(choice)
        }
        out.removeAll { card.replacesMerge($0.action) }
        return out.filter(\.recommended) + out.filter { !$0.recommended }
    }

    /// Choices for display inside `DecisionContractView` (Goal / Status /
    /// Decision / Recommendation). Uses `choices(for:)` when the contract owns
    /// the card's buttons, and falls back to the card's own real options on
    /// specialized cards (e.g. a `ci_failed` card that still asks an owner
    /// question with concrete options) so the UI never prints "No options were
    /// offered" right above the option buttons.
    static func displayChoices(for card: SupervisorCard) -> [DecisionChoice] {
        let owned = choices(for: card)
        if !owned.isEmpty { return owned }
        guard let view = card.effectiveDecisionView else { return [] }
        let ignored: Set<String> = ["dismiss", "later", "open thread", "got it", "view chat"]
        var out: [DecisionChoice] = []
        var seen = Set<String>()
        let recommendedKey = view.recommendation.unknown ? "" : identity(view.recommendation.option ?? view.recommendation.label)
        for option in view.decision.options {
            let norm = normalized(option.value)
            let normLabel = normalized(option.label)
            guard !ignored.contains(norm), !ignored.contains(normLabel) else { continue }
            let key = identity(option.value.isEmpty ? option.label : option.value)
            guard !key.isEmpty, seen.insert(key).inserted else { continue }
            let recommended = option.recommended || (!recommendedKey.isEmpty && (recommendedKey == key || recommendedKey == identity(option.label)))
            out.append(DecisionChoice(
                action: SupervisorCardAction(op: "answer", label: option.label, value: option.value,
                                             recommended: recommended, adminBypass: option.adminBypass,
                                             requiresInput: option.requiresInput, inputPrompt: option.inputPrompt,
                                             inputPlaceholder: option.inputPlaceholder),
                label: option.label,
                consequence: clean(option.consequence),
                after: clean(option.after),
                tradeoff: clean(option.tradeoff),
                undo: option.undo,
                undoHow: clean(option.undoHow),
                notChecked: clean(option.notChecked),
                recommendedBecause: clean(option.recommendedBecause),
                effects: option.effects,
                recommended: recommended,
                adminBypass: option.adminBypass
            ))
        }
        for raw in card.options {
            let trimmed = cleanLabel(raw)
            let norm = normalized(trimmed)
            guard !trimmed.isEmpty, !ignored.contains(norm) else { continue }
            let key = identity(trimmed)
            guard !key.isEmpty, seen.insert(key).inserted else { continue }
            let recommended = !recommendedKey.isEmpty && recommendedKey == key
            out.append(DecisionChoice(
                action: SupervisorCardAction(op: "answer", label: trimmed, value: trimmed, recommended: recommended),
                label: trimmed,
                consequence: nil,
                recommended: recommended,
                adminBypass: false
            ))
        }
        out.removeAll { card.replacesMerge($0.action) }
        return out.filter(\.recommended) + out.filter { !$0.recommended }
    }

    /// Quick replies that are not a copy of an option and carry no bypass
    /// text. An option is offered once, as its button.
    static func quickReplies(for card: SupervisorCard) -> [String] {
        var taken = Set(card.options.map { normalized($0) })
        for action in [card.primaryAction, card.secondaryAction].compactMap({ $0 }) + card.extraActions {
            taken.insert(normalized(action.label))
            taken.insert(normalized(action.value))
        }
        for option in card.effectiveDecisionView?.decision.options ?? [] {
            taken.insert(normalized(option.label))
            taken.insert(normalized(option.value))
        }
        let recommendationUnknown = card.effectiveDecisionView?.recommendation.unknown == true
        var seen = Set<String>()
        return card.suggestedReplies.filter { reply in
            let key = normalized(reply)
            guard !key.isEmpty, !taken.contains(key), seen.insert(key).inserted else { return false }
            if key.contains("bypass") || key.contains("admin rights") { return false }
            // "Proceed with the recommended option" means nothing without one.
            if recommendationUnknown && key.contains("recommend") { return false }
            return true
        }
    }

    /// Display text without raw Markdown tables, emphasis markers or internal
    /// routing ids. File paths stay: a permission prompt's command (e.g.
    /// "rm -rf /tmp/build") is the decision itself. The hub already cleans the contract; this
    /// keeps a stray one off the phone. Nil when nothing readable is left.
    static func clean(_ text: String?) -> String? {
        guard let text else { return nil }
        // Only real table structure is dropped (a row framed by pipes, or a
        // "|---|" separator); shell operators such as "a || b" are kept.
        let lines = text.components(separatedBy: .newlines).filter { line in
            line.range(of: #"^\s*\|.*\|\s*\.?\s*$"#, options: .regularExpression) == nil
                && line.range(of: #"^\s*\|?\s*:?-{3,}"#, options: .regularExpression) == nil
        }
        let cleaned = lines.joined(separator: " ")
            // Emphasis pairs only: "rm -rf **/build" stays as written.
            .replacingOccurrences(of: #"\*\*(?=\S)([^*\n]*?\S)\*\*(?!\*)"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"\b(?:paseo|codex|claude):[^\s,;)]+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\b(?:srv|wks|fq)_[A-Za-z0-9._-]+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : cleaned
    }

    /// The `unknowns` entries for one section, by their "Section:" prefix.
    static func unknowns(_ view: SupervisorDecisionView, in section: Section) -> [String] {
        view.unknowns.filter { entry in
            let prefix = entry.split(separator: ":", maxSplits: 1).first.map { $0.lowercased() } ?? ""
            return section.prefixes.contains(prefix.trimmingCharacters(in: .whitespaces))
        }
    }

    enum Section {
        case goal, status, decision, recommendation

        var title: String {
            switch self {
            case .goal: return "Goal"
            case .status: return "Status"
            case .decision: return "Decision"
            case .recommendation: return "Recommendation"
            }
        }

        fileprivate var prefixes: Set<String> {
            switch self {
            case .goal: return ["goal"]
            case .status: return ["status", "done", "blocked", "unverified", "pr", "prs"]
            case .decision: return ["decision", "options", "option"]
            case .recommendation: return ["recommendation"]
            }
        }
    }
}

