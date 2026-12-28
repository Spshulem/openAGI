import AVKit
import SafariServices
import SupervisorChannelsKit
import SwiftUI

// The decision contract on iPhone (card.decisionView, src/fleet/decision-view.js):
// v2 renders a scannable 6-block flow: Ask -> Today (Before) -> Look first
// (media & Tailscale/PR evidence) -> Blocker card (if sign-in/supply) ->
// Full Option Cards (After, tradeoff, undo, confirm tier inside the card) ->
// Collapsed Background disclosure (done, checks, goal, full last message).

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

// MARK: - Views

/// "Recommended": the one marker the recommended option carries everywhere.
struct DecisionRecommendedTag: View {
    var onFilled = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Image(systemName: "star.fill").accessibilityHidden(true)
            Text("Recommended").fixedSize(horizontal: false, vertical: true)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(onFilled ? Color.white : Theme.live)
    }
}

/// "Admin bypass — skips required review": said plainly, warning-tinted.
struct DecisionBypassCaption: View {
    var body: some View {
        Label(DecisionContract.bypassCaption, systemImage: "exclamationmark.shield.fill")
            .font(.caption.weight(.semibold))
            .foregroundStyle(Theme.caution)
            .fixedSize(horizontal: false, vertical: true)
    }
}

private struct DecisionNotStated: View {
    var reasons: [String] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(DecisionContract.notStated)
                .font(.footnote.italic())
                .foregroundStyle(Theme.muted)
                .accessibilityIdentifier("decision-not-stated")
            ForEach(reasons, id: \.self) { reason in
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// One option as a full-context card (zero truncation):
/// Recommended / Bypass tag, full title, After outcome, Tradeoff, Not checked,
/// Why recommended, and a dedicated >=50pt button with inline Confirm tier
/// for high-impact effects so scrolling never misfires.
struct DecisionChoiceButton: View {
    let choice: DecisionChoice
    var enabled = true
    var fullWidth = false
    var horizontallyScrollable = false
    let action: () -> Void

    @State private var awaitingConfirm = false

    private var buttonLabel: String {
        if choice.action.needsCustomInput { return "Provide answer…" }
        switch choice.action.op.lowercased() {
        case "merge": return "Merge pull request"
        case "merge_and_deploy": return "Merge & deploy"
        case "fix_ci": return "Have agent fix CI"
        default: return choice.recommended ? "Choose recommended" : "Choose this"
        }
    }

    private var confirmPrompt: String {
        if choice.adminBypass {
            return "Admin bypass skips required review checks. Confirm?"
        }
        if !choice.effects.isEmpty {
            let joined = choice.effects.map { $0.replacingOccurrences(of: "_", with: " ") }.joined(separator: ", ")
            return "This will: \(joined). Confirm?"
        }
        return "This action is hard to undo. Confirm?"
    }

    var body: some View {
        if horizontallyScrollable {
            compactButton
        } else {
            fullOptionCard
        }
    }

    private var compactButton: some View {
        Button(action: action) {
            Text(choice.label)
                .font(.subheadline.weight(choice.recommended ? .semibold : .medium))
                .foregroundStyle(choice.recommended ? Color.white : (enabled ? Theme.ink : Theme.muted))
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(minHeight: 44)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(choice.recommended ? Theme.live.opacity(enabled ? 1 : 0.45) : Color.clear)
                )
                .overlay {
                    if !choice.recommended {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder((choice.adminBypass ? Theme.caution : Theme.edge).opacity(enabled ? 0.9 : 0.35), lineWidth: 1)
                    }
                }
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(choice.label)
        .accessibilityValue(choice.accessibilityValue)
    }

    private var fullOptionCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            if choice.recommended {
                DecisionRecommendedTag(onFilled: false)
            }
            if choice.adminBypass {
                DecisionBypassCaption()
            }

            Text(choice.label)
                .font(.headline)
                .foregroundStyle(enabled ? Theme.ink : Theme.muted)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)

            if let summary = choice.summary, !summary.isEmpty,
               DecisionContract.normalized(summary) != DecisionContract.normalized(choice.label) {
                Text(summary)
                    .font(.subheadline)
                    .foregroundStyle(Theme.ink.opacity(0.88))
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let consequence = choice.consequence, !consequence.isEmpty,
               DecisionContract.normalized(consequence) != DecisionContract.normalized(choice.after) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Effect")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                    Text(consequence)
                        .font(.subheadline)
                        .foregroundStyle(Theme.ink.opacity(0.92))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let outcome = choice.outcomeText {
                VStack(alignment: .leading, spacing: 2) {
                    Text("After")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                    Text(outcome)
                        .font(.subheadline)
                        .foregroundStyle(Theme.ink.opacity(0.92))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let tradeoff = choice.tradeoff, !tradeoff.isEmpty {
                Label(tradeoff, systemImage: "arrow.left.arrow.right")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let notChecked = choice.notChecked, !notChecked.isEmpty {
                Label("Not checked: \(notChecked)", systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(Theme.caution)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let why = choice.recommendedBecause, choice.recommended, !why.isEmpty {
                Label("Why: \(why)", systemImage: "sparkles")
                    .font(.footnote)
                    .foregroundStyle(Theme.live)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if awaitingConfirm {
                VStack(alignment: .leading, spacing: 8) {
                    Text(confirmPrompt)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(choice.adminBypass ? Theme.caution : Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 10) {
                        Button {
                            awaitingConfirm = false
                            action()
                        } label: {
                            Text("Confirm")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                                .frame(maxWidth: .infinity, minHeight: 46)
                                .background(
                                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                                        .fill(choice.adminBypass ? Theme.caution : Theme.live)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!enabled)

                        Button {
                            awaitingConfirm = false
                        } label: {
                            Text("Cancel")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(Theme.ink)
                                .frame(maxWidth: .infinity, minHeight: 46)
                                .background(
                                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                                        .fill(Theme.surfaceFill)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 2)
            } else {
                Button {
                    if choice.needsConfirm && !choice.action.needsCustomInput {
                        awaitingConfirm = true
                    } else {
                        action()
                    }
                } label: {
                    HStack(spacing: 6) {
                        Spacer(minLength: 0)
                        if choice.action.needsCustomInput {
                            Image(systemName: "pencil.line")
                                .font(.subheadline.weight(.semibold))
                                .accessibilityHidden(true)
                        }
                        Text(buttonLabel)
                            .font(.subheadline.weight(.semibold))
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(choice.recommended ? Color.white : (choice.adminBypass ? Theme.caution : Theme.ink))
                    .frame(maxWidth: .infinity, minHeight: 50)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(choice.recommended ? Theme.live.opacity(enabled ? 1 : 0.45) : Theme.surfaceFill.opacity(enabled ? 0.9 : 0.4))
                    )
                    .overlay {
                        if !choice.recommended {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder((choice.adminBypass ? Theme.caution : Theme.edge).opacity(enabled ? 0.9 : 0.35), lineWidth: 1)
                        }
                    }
                }
                .buttonStyle(.plain)
                .disabled(!enabled)
                .accessibilityLabel(choice.label)
                .accessibilityValue(choice.accessibilityValue)
            }

            if let undoCaption = choice.undoCaption {
                Text(undoCaption)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
        .frame(maxWidth: fullWidth ? .infinity : 620, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(choice.recommended ? Theme.live.opacity(0.06) : Theme.surfaceFill.opacity(0.45))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(
                    choice.adminBypass ? Theme.caution.opacity(0.65) : (choice.recommended ? Theme.live.opacity(0.45) : Theme.edge.opacity(0.45)),
                    lineWidth: choice.recommended ? 1.25 : 0.75
                )
        )
    }
}

/// The four sections. `.compact` sits inside the deck card's scrolling body
/// (Status keeps two items plus per-PR facts); `.full` is the whole contract
/// for the decision screen and the Thread sheet.
struct DecisionContractView: View {
    enum Style { case compact, full }

    let view: SupervisorDecisionView
    let choices: [DecisionChoice]
    var style: Style = .full
    var suppressNoOptionsHint: Bool = false

    private var isCompact: Bool { style == .compact }

    private var isAllUnknown: Bool {
        view.goal.unknown && view.status.unknown && view.decision.unknown && view.recommendation.unknown
    }

    private var shouldShowStatus: Bool {
        if isAllUnknown { return true }
        return !(view.status.unknown && view.status.done.isEmpty && view.status.blocked.isEmpty && view.status.unverified.isEmpty && view.status.prs.isEmpty)
    }

    private var shouldShowRecommendation: Bool {
        if isAllUnknown { return true }
        let rec = view.recommendation
        let label = DecisionContract.clean(rec.label) ?? DecisionContract.clean(rec.option)
        let why = DecisionContract.clean(rec.why)
        return !(rec.unknown || (label == nil && why == nil))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: isCompact ? 8 : 14) {
            section(.goal) { DecisionGoalBody(view: view, compact: isCompact) }
            if shouldShowStatus {
                VStack(alignment: .leading, spacing: isCompact ? 2 : 4) {
                    let statusTitle = view.version >= 3 ? "Situation" : DecisionContract.Section.status.title
                    Text(isCompact ? statusTitle.uppercased() : statusTitle)
                        .font(isCompact ? .caption.weight(.bold) : .footnote.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("decision-section-status")
                    DecisionStatusBody(view: view, compact: isCompact)
                }
            }
            if !view.media.isEmpty {
                DecisionMediaGallery(media: view.media, compact: isCompact)
            }
            section(.decision) { DecisionOptionsBody(view: view, choices: choices, compact: isCompact, suppressNoOptionsHint: suppressNoOptionsHint) }
            if shouldShowRecommendation {
                section(.recommendation) { DecisionRecommendationBody(view: view, choices: choices, compact: isCompact) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-contract")
    }

    private func section<Content: View>(_ section: DecisionContract.Section, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: isCompact ? 2 : 4) {
            Text(isCompact ? section.title.uppercased() : section.title)
                .font(isCompact ? .caption.weight(.bold) : .footnote.weight(.semibold))
                .foregroundStyle(section == .recommendation ? Theme.live : Theme.muted)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("decision-section-\(section.title.lowercased())")
            content()
        }
    }
}

/// Structured blocker details (Why you, Already tried, Where, What happens next).
struct DecisionBlockerCard: View {
    let blocker: SupervisorDecisionView.Blocker

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let need = DecisionContract.clean(blocker.need) {
                Text(need)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !blocker.completableFrom.isEmpty && !blocker.completableFrom.contains("iphone") {
                Label("Needs you at the Mac", systemImage: "laptopcomputer")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.caution)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Theme.caution.opacity(0.14), in: Capsule())
            }
            let whereParts = [blocker.site, blocker.account, blocker.window]
                .compactMap { DecisionContract.clean($0) }
            if !whereParts.isEmpty {
                Label(whereParts.joined(separator: " · "), systemImage: "globe")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let whyYou = DecisionContract.clean(blocker.whyYou) {
                Label("Why you: \(whyYou)", systemImage: "person.badge.key")
                    .font(.footnote)
                    .foregroundStyle(Theme.ink.opacity(0.92))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !blocker.tried.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Already tried")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                    ForEach(blocker.tried, id: \.self) { step in
                        Text("• \(step)")
                            .font(.footnote)
                            .foregroundStyle(Theme.ink.opacity(0.9))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            if let resume = DecisionContract.clean(blocker.resume) {
                Label("After: \(resume)", systemImage: "arrow.forward.circle")
                    .font(.footnote)
                    .foregroundStyle(Theme.live)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-blocker-card")
    }
}

/// Today (Before story) + Look first (Media / Evidence) sections rendered ABOVE Options.
/// Background (Goal, Status, PR facts, Unverified) lives inside a collapsed DisclosureGroup.
struct DecisionContractSections: View {
    let view: SupervisorDecisionView
    let choices: [DecisionChoice]
    var suppressNoOptionsHint: Bool = false

    private var todayText: String? {
        DecisionContract.clean(view.today)
            ?? DecisionContract.clean(view.goal.text)
            ?? DecisionContract.clean(view.status.blocked.first)
    }

    private var legacyQuestionText: String? {
        guard DecisionContract.clean(view.ask) == nil,
              let q = DecisionContract.clean(view.decision.question),
              q != todayText else { return nil }
        return q
    }

    var body: some View {
        if let question = legacyQuestionText {
            Section {
                Text(question)
                    .font(.headline)
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            } header: {
                Text("Question")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-question")
            }
        }
        if let today = todayText {
            Section {
                Text(today)
                    .font(.subheadline)
                    .foregroundStyle(Theme.ink.opacity(0.95))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            } header: {
                Text(view.version >= 3 ? "Situation" : "Today")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-today")
            }
        }
        if !view.media.isEmpty || !view.evidence.isEmpty {
            Section {
                if !view.media.isEmpty {
                    DecisionMediaGallery(media: view.media, compact: false)
                }
                if !view.evidence.isEmpty {
                    DecisionEvidenceLinks(evidence: view.evidence)
                }
            } header: {
                Text("Look first")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-look-first")
            }
        }
        if let blocker = view.blocker {
            Section {
                DecisionBlockerCard(blocker: blocker)
            } header: {
                Text("Why it needs you")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-blocker")
            }
        }
    }

    private func header(_ section: DecisionContract.Section) -> some View {
        Text(section.title)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("decision-section-\(section.title.lowercased())")
    }
}

/// Full compiled-decision sections (Schema v3): Unreachable banner (when applicable),
/// Goal, Situation, Blocker, PR User Story & CI/Review badges, Look first (Media & Links),
/// and Recommendation — with zero fallback boilerplate.
struct CompiledDecisionSections: View {
    let compiled: CompiledDecision
    let view: SupervisorDecisionView

    private var isUnreachable: Bool {
        compiled.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "unreachable"
    }

    var body: some View {
        if isUnreachable {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Label("Agent didn't respond before the ask-back deadline", systemImage: "exclamationmark.triangle.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.caution)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Showing the context gathered so far. You can still pick an option or reply directly.")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    if !compiled.critic.issues.isEmpty {
                        ForEach(compiled.critic.issues, id: \.self) { issue in
                            Text("• \(issue)")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(.vertical, 2)
                .accessibilityIdentifier("compiled-decision-unreachable-note")
            }
        }

        if let goal = DecisionContract.clean(compiled.goal), !goal.isEmpty {
            Section {
                Text(goal)
                    .font(.subheadline)
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            } header: {
                Text("Goal")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-goal")
            }
        }

        if let situation = DecisionContract.clean(compiled.situation), !situation.isEmpty {
            Section {
                Text(situation)
                    .font(.subheadline)
                    .foregroundStyle(Theme.ink.opacity(0.95))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            } header: {
                Text("Situation")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-situation")
            }
        }

        if let blocker = DecisionContract.clean(compiled.blocker), !blocker.isEmpty {
            Section {
                Text(blocker)
                    .font(.subheadline)
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            } header: {
                Text("Why it needs you")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-blocker")
            }
        }

        if let pr = compiled.pr {
            Section {
                CompiledDecisionPRCard(pr: pr)
            } header: {
                Text("Pull Request")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-pr")
            }
        }

        if !view.media.isEmpty || !view.evidence.isEmpty {
            Section {
                if !view.media.isEmpty {
                    DecisionMediaGallery(media: view.media, compact: false)
                }
                if !view.evidence.isEmpty {
                    DecisionEvidenceLinks(evidence: view.evidence)
                }
            } header: {
                Text("Look first")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-look-first")
            }
        }

        if let recLabel = DecisionContract.clean(compiled.recommendation.label)
            ?? DecisionContract.clean(compiled.recommendation.optionValue) {
            Section {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        DecisionRecommendedTag()
                        if !compiled.recommendation.confidence.isEmpty,
                           compiled.recommendation.confidence.lowercased() != "none" {
                            Text("· \(compiled.recommendation.confidence.capitalized) confidence")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    Text(recLabel)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if let rationale = DecisionContract.clean(compiled.recommendation.rationale), !rationale.isEmpty {
                        Text(rationale)
                            .font(.footnote)
                            .foregroundStyle(Theme.ink.opacity(0.9))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityIdentifier("decision-recommendation")
            } header: {
                Text("Recommended")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("decision-section-recommendation")
            }
        }
    }
}

struct CompiledDecisionPRCard: View {
    let pr: CompiledDecisionPR

    private var ciColor: Color {
        switch (pr.ciState ?? "").uppercased() {
        case "SUCCESS": return .green
        case "FAILURE", "ERROR": return Theme.alert
        case "PENDING", "EXPECTED": return Theme.caution
        default: return Theme.muted
        }
    }

    private var reviewColor: Color {
        switch (pr.reviewDecision ?? "").uppercased() {
        case "APPROVED": return .green
        case "CHANGES_REQUESTED": return Theme.alert
        case "REVIEW_REQUIRED": return Theme.caution
        default: return Theme.muted
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                let refLabel = pr.ref.isEmpty ? "#\(pr.number)" : pr.ref
                if let url = GitHubPRLink.url(fromRef: refLabel, fallbackRepo: pr.repo.isEmpty ? nil : pr.repo, explicitURL: pr.url.isEmpty ? nil : pr.url) {
                    Link(destination: url) {
                        Label(refLabel, systemImage: "arrow.triangle.pull")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.live)
                    }
                } else {
                    Text(refLabel)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                }
                Spacer(minLength: 4)
                if pr.isDraft == true {
                    Text("Draft")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Theme.surfaceFill, in: Capsule())
                }
            }

            if let title = DecisionContract.clean(pr.title), !title.isEmpty {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            FlowLayout(spacing: 6) {
                if let ci = DecisionContract.clean(pr.ciState) {
                    prBadge("CI: \(ci)", color: ciColor)
                }
                if let review = DecisionContract.clean(pr.reviewDecision) {
                    prBadge("Review: \(review.replacingOccurrences(of: "_", with: " ").capitalized)", color: reviewColor)
                }
                if let unresolved = pr.unresolvedThreads, unresolved > 0 {
                    prBadge("\(unresolved) unresolved thread\(unresolved == 1 ? "" : "s")", color: Theme.caution)
                }
                if let head = DecisionContract.clean(pr.headRef), let base = DecisionContract.clean(pr.baseRef) {
                    prBadge("\(head) → \(base)", color: Theme.muted)
                }
            }

            if let userStory = DecisionContract.clean(pr.userStory), !userStory.isEmpty {
                Text(userStory)
                    .font(.footnote)
                    .foregroundStyle(Theme.ink.opacity(0.92))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            if let diffSummary = DecisionContract.clean(pr.diffSummary), !diffSummary.isEmpty {
                Text(diffSummary)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("compiled-decision-pr-card")
    }

    private func prBadge(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.caption.weight(.medium))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(color.opacity(0.12), in: Capsule())
    }
}

/// Collapsed Background section: Goal, Done/Blocked/Unverified, PR checks, and full agent message.
struct DecisionBackgroundDisclosure: View {
    let view: SupervisorDecisionView
    let originalMessage: String?
    let originalTruncated: Bool
    @State private var expanded = false

    private var fullQuestionFallback: String? {
        guard let q = DecisionContract.clean(view.decision.question) else { return nil }
        if let ask = DecisionContract.clean(view.ask), ask == q { return nil }
        return q
    }

    private var recommendationFallback: String? {
        guard !view.recommendation.unknown,
              let why = DecisionContract.clean(view.recommendation.why) ?? DecisionContract.clean(view.recommendation.label) else {
            return nil
        }
        let alreadyOnOption = view.decision.options.contains { opt in
            DecisionContract.clean(opt.recommendedBecause) == why
        }
        return alreadyOnOption ? nil : why
    }

    private var hasContent: Bool {
        fullQuestionFallback != nil || recommendationFallback != nil || !view.goal.unknown || !view.status.unknown || !view.status.prs.isEmpty || (originalMessage?.isEmpty == false)
    }

    var body: some View {
        if hasContent {
            Section {
                DisclosureGroup(isExpanded: $expanded) {
                    VStack(alignment: .leading, spacing: 12) {
                        if let fullQuestion = fullQuestionFallback {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Full question")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.muted)
                                Text(fullQuestion)
                                    .font(.subheadline)
                                    .foregroundStyle(Theme.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                        }
                        if let recWhy = recommendationFallback {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Recommendation")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.muted)
                                Text(recWhy)
                                    .font(.subheadline)
                                    .foregroundStyle(Theme.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                        }
                        if !view.goal.unknown {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Goal")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.muted)
                                DecisionGoalBody(view: view, compact: false)
                            }
                        }
                        if !view.status.unknown || !view.status.prs.isEmpty {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Status & checks")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.muted)
                                DecisionStatusBody(view: view, compact: false)
                            }
                        }
                        if let original = originalMessage, !original.isEmpty {
                            AgentDecisionSource(original, excerpt: originalTruncated)
                        }
                    }
                    .padding(.vertical, 4)
                } label: {
                    Label("Background & full message", systemImage: "doc.text.magnifyingglass")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.muted)
                }
                .accessibilityIdentifier("decision-background-disclosure")
            }
        }
    }
}

private struct DecisionGoalBody: View {
    let view: SupervisorDecisionView
    let compact: Bool

    var body: some View {
        let title = DecisionContract.clean(view.goal.title)
        let text = DecisionContract.clean(view.goal.text)
        if view.goal.unknown || (title == nil && text == nil) {
            DecisionNotStated(reasons: compact ? [] : DecisionContract.unknowns(view, in: .goal))
        } else {
            VStack(alignment: .leading, spacing: 2) {
                if let title {
                    Text(title)
                        .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                }
                if let text, text.caseInsensitiveCompare(title ?? "") != .orderedSame {
                    Text(text)
                        .font(compact ? .caption : .subheadline)
                        .foregroundStyle(Theme.ink.opacity(0.9))
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        }
    }
}

private struct DecisionStatusBody: View {
    let view: SupervisorDecisionView
    let compact: Bool

    private struct Item: Identifiable {
        let id: String
        let kind: String
        let text: String
        let symbol: String
        let color: Color
    }

    private var items: [Item] {
        func make(_ list: [String], kind: String, symbol: String, color: Color) -> [Item] {
            list.compactMap { DecisionContract.clean($0) }.enumerated().map { index, text in
                Item(id: "\(kind)-\(index)", kind: kind, text: text, symbol: symbol, color: color)
            }
        }
        return make(view.status.done, kind: "Done", symbol: "checkmark.circle.fill", color: .green)
            + make(view.status.blocked, kind: "Blocked", symbol: "exclamationmark.octagon.fill", color: Theme.caution)
            + make(view.status.unverified, kind: "Unverified", symbol: "questionmark.circle", color: Theme.muted)
    }

    var body: some View {
        let all = items
        let prs = view.status.prs
        if view.status.unknown && all.isEmpty && prs.isEmpty {
            DecisionNotStated(reasons: compact ? [] : DecisionContract.unknowns(view, in: .status))
        } else {
            let shown = compact ? Array(all.prefix(2)) : all
            VStack(alignment: .leading, spacing: compact ? 3 : 6) {
                ForEach(shown) { item in
                    Label {
                        Text("\(Text(item.kind).fontWeight(.semibold)): \(item.text)")
                            .font(compact ? .caption : .subheadline)
                            .foregroundStyle(Theme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    } icon: {
                        Image(systemName: item.symbol)
                            .font(compact ? .caption : .footnote)
                            .foregroundStyle(item.color)
                            .accessibilityHidden(true)
                    }
                }
                if compact && all.count > shown.count {
                    Text("+\(all.count - shown.count) more in details")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                ForEach(prs) { pr in
                    VStack(alignment: .leading, spacing: 3) {
                        Text([pr.ref, DecisionContract.clean(pr.title)].compactMap { $0 }.joined(separator: " "))
                            .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        let facts = pr.facts.compactMap { DecisionContract.clean($0) }
                        if !facts.isEmpty {
                            FlowLayout(spacing: 4) {
                                ForEach(Array(facts.enumerated()), id: \.offset) { _, fact in
                                    Text(fact)
                                        .font(.caption)
                                        .foregroundStyle(Theme.ink)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Theme.canvas, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(Theme.edge.opacity(0.5), lineWidth: 0.5))
                                }
                            }
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("decision-pr-\(pr.ref)")
                }
                if !compact {
                    ForEach(DecisionContract.unknowns(view, in: .status).filter {
                        !$0.localizedCaseInsensitiveContains("does not say what is still unverified")
                    }, id: \.self) { reason in
                        Text(reason)
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }
}

private struct DecisionOptionsBody: View {
    let view: SupervisorDecisionView
    let choices: [DecisionChoice]
    let compact: Bool
    var suppressNoOptionsHint: Bool = false

    var body: some View {
        let question = DecisionContract.clean(view.decision.question)
        // Consequences are listed with the question only when stated; the
        // options themselves are offered once, as the buttons below.
        let consequences = choices.filter { $0.consequence != nil }
        if view.decision.unknown && question == nil && choices.isEmpty {
            DecisionNotStated(reasons: compact ? [] : DecisionContract.unknowns(view, in: .decision))
        } else {
            VStack(alignment: .leading, spacing: compact ? 3 : 6) {
                if let question {
                    Text(question)
                        .font(compact ? .caption.weight(.medium) : .subheadline.weight(.medium))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                } else {
                    DecisionNotStated()
                }
                ForEach(consequences) { choice in
                    VStack(alignment: .leading, spacing: 1) {
                        Text("If \(Text(choice.label).fontWeight(.semibold)): \(choice.consequence ?? "")")
                            .font(compact ? .caption : .footnote)
                            .foregroundStyle(Theme.ink.opacity(0.9))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .combine)
                    // Read-only text: inside the deck card's tap-to-open body
                    // it would otherwise be exposed as a second "Merge both"
                    // button next to the real option button.
                    .accessibilityRemoveTraits(.isButton)
                    .accessibilityAddTraits(.isStaticText)
                }
                if !compact && !suppressNoOptionsHint && choices.isEmpty {
                    Text("No options were offered. Reply below with your call.")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                }
            }
        }
    }
}

private struct DecisionRecommendationBody: View {
    let view: SupervisorDecisionView
    let choices: [DecisionChoice]
    let compact: Bool

    var body: some View {
        let rec = view.recommendation
        let label = DecisionContract.clean(rec.label)
            ?? choices.first(where: { DecisionContract.identity($0.action.value) == DecisionContract.identity(rec.option) })?.label
            ?? DecisionContract.clean(rec.option)
        let why = DecisionContract.clean(rec.why)
        if rec.unknown || (label == nil && why == nil) {
            DecisionNotStated(reasons: compact ? [] : DecisionContract.unknowns(view, in: .recommendation))
        } else {
            let recommendedChoice = choices.first(where: \.recommended)
            VStack(alignment: .leading, spacing: 3) {
                if let label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(label)
                            .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        DecisionRecommendedTag()
                    }
                }
                if let why {
                    Text("Why: \(why)")
                        .font(compact ? .caption : .footnote)
                        .foregroundStyle(Theme.ink.opacity(0.9))
                        .fixedSize(horizontal: false, vertical: true)
                } else if !compact {
                    Text("Why: \(DecisionContract.notStated)")
                        .font(.footnote.italic())
                        .foregroundStyle(Theme.muted)
                }
                if recommendedChoice?.adminBypass == true {
                    DecisionBypassCaption()
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("decision-recommendation")
        }
    }
}

/// Evidence links: resolves relative `/api/media/...` paths against `hubMediaAuth`
/// BEFORE validating with `TailscaleURLPolicy.isAllowedPreviewURL`, allowing `https://`
/// anywhere and `http://` strictly for Tailscale hosts (`*.ts.net` or `100.64.0.0/10`).
struct DecisionEvidenceLinks: View {
    let evidence: [SupervisorDecisionView.Evidence]
    @Environment(\.hubMediaAuth) private var hubMediaAuth

    var body: some View {
        ForEach(evidence) { item in
            if let url = hubMediaAuth.resolveURL(item.url), TailscaleURLPolicy.isAllowedPreviewURL(url) {
                Link(destination: url) {
                    Label(DecisionContract.clean(item.label) ?? "Evidence", systemImage: icon(for: url))
                        .font(.subheadline)
                }
            } else {
                Label(DecisionContract.clean(item.label) ?? "Evidence", systemImage: "doc.text")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
            }
        }
    }

    private func icon(for url: URL) -> String {
        let lower = url.path.lowercased()
        if lower.hasSuffix(".mp4") || lower.hasSuffix(".mov") || lower.hasSuffix(".m4v") || lower.hasSuffix(".webm") { return "play.rectangle" }
        if lower.hasSuffix(".mp3") || lower.hasSuffix(".wav") || lower.hasSuffix(".m4a") { return "waveform" }
        if lower.hasSuffix(".html") || lower.hasSuffix(".htm") { return "safari" }
        if lower.hasSuffix(".png") || lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") || lower.hasSuffix(".webp") { return "photo" }
        return "arrow.up.right.square"
    }
}

/// Inline Before/After screenshot, video, and HTML preview gallery for Needs You cards.
struct DecisionMediaGallery: View {
    let media: [SupervisorDecisionView.Media]
    var compact: Bool = false

    @Environment(\.hubMediaAuth) private var hubMediaAuth
    @State private var selectedImageItem: SupervisorDecisionView.Media? = nil
    @State private var selectedVideoItem: SupervisorDecisionView.Media? = nil
    @State private var selectedHTMLURL: URL? = nil

    struct PlaybackTarget: Equatable {
        let url: URL
        let requiresBearerAuth: Bool
    }

    /// Resolves the best URL for video/HTML playback and lightbox links:
    /// prefers `previewUrl` (`?mt=<hmac>`) directly without header hacks, then
    /// falls back to `tailscaleUrl ?? url` resolved through `hubMediaAuth.resolveURL`
    /// BEFORE `TailscaleURLPolicy.isAllowedPreviewURL`.
    static func resolvedPlaybackTarget(
        for item: SupervisorDecisionView.Media,
        auth: HubMediaAuthContext
    ) -> PlaybackTarget? {
        if let preview = item.previewUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !preview.isEmpty,
           let resolved = auth.resolveURL(preview),
           TailscaleURLPolicy.isAllowedPreviewURL(resolved) {
            return PlaybackTarget(url: resolved, requiresBearerAuth: false)
        }
        for candidate in [item.tailscaleUrl, item.url] {
            guard let raw = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty,
                  let resolved = auth.resolveURL(raw),
                  TailscaleURLPolicy.isAllowedPreviewURL(resolved) else {
                continue
            }
            let hasScopedToken = URLComponents(url: resolved, resolvingAgainstBaseURL: false)?
                .queryItems?.contains(where: { $0.name == "mt" && !($0.value ?? "").isEmpty }) == true
            let needsAuth = !hasScopedToken && auth.shouldAttachAuth(to: resolved)
            return PlaybackTarget(url: resolved, requiresBearerAuth: needsAuth)
        }
        return nil
    }

    private var imageMedia: [SupervisorDecisionView.Media] {
        media.filter { $0.resolvedMediaType == "image" }
    }

    private var richMedia: [SupervisorDecisionView.Media] {
        media.filter { $0.resolvedMediaType != "image" }
    }

    private var pairedGroups: [(before: SupervisorDecisionView.Media, after: SupervisorDecisionView.Media)] {
        let grouped = Dictionary(grouping: imageMedia.filter { $0.pairGroupId != nil }, by: { $0.pairGroupId! })
        return grouped.keys.sorted().compactMap { key in
            guard let items = grouped[key],
                  let before = items.first(where: { $0.kind == "before" }),
                  let after = items.first(where: { $0.kind == "after" }) else { return nil }
            return (before: before, after: after)
        }
    }

    private var unpairedImageItems: [SupervisorDecisionView.Media] {
        let pairedIDs = Set(pairedGroups.flatMap { [$0.before.id, $0.after.id] })
        return imageMedia.filter { !pairedIDs.contains($0.id) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 6 : 10) {
            if compact {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(media) { item in
                            mediaTile(item, height: 74, width: 112)
                        }
                    }
                }
            } else {
                ForEach(Array(pairedGroups.enumerated()), id: \.offset) { _, pair in
                    HStack(spacing: 8) {
                        mediaTile(pair.before, height: 140, width: nil)
                        mediaTile(pair.after, height: 140, width: nil)
                    }
                }
                if !unpairedImageItems.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(unpairedImageItems) { item in
                                mediaTile(item, height: 132, width: 180)
                            }
                        }
                    }
                }
                if !richMedia.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(richMedia) { item in
                            richMediaTile(item)
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("decision-media-gallery")
        .sheet(item: $selectedImageItem) { item in
            DecisionMediaLightbox(item: item)
                .environment(\.hubMediaAuth, hubMediaAuth)
        }
        .sheet(item: $selectedVideoItem) { item in
            DecisionVideoPlayerSheet(item: item, target: Self.resolvedPlaybackTarget(for: item, auth: hubMediaAuth))
                .environment(\.hubMediaAuth, hubMediaAuth)
        }
        .sheet(isPresented: Binding(
            get: { selectedHTMLURL != nil },
            set: { if !$0 { selectedHTMLURL = nil } }
        )) {
            if let htmlURL = selectedHTMLURL {
                DecisionSafariSheet(url: htmlURL)
                    .ignoresSafeArea()
            }
        }
    }

    private func badgeTitle(for item: SupervisorDecisionView.Media) -> String {
        switch item.resolvedMediaType {
        case "video": return "Video"
        case "html": return "HTML"
        default:
            switch item.kind.lowercased() {
            case "before": return "Before"
            case "after": return "After"
            case "diff": return "Diff"
            default: return DecisionContract.clean(item.label) ?? "Screenshot"
            }
        }
    }

    @ViewBuilder
    private func mediaTile(_ item: SupervisorDecisionView.Media, height: CGFloat, width: CGFloat?) -> some View {
        switch item.resolvedMediaType {
        case "video":
            compactVideoTile(item, height: height, width: width)
        case "html":
            compactHTMLTile(item, height: height, width: width)
        default:
            Button {
                selectedImageItem = item
            } label: {
                ZStack(alignment: .topLeading) {
                    AuthenticatedHubImage(
                        rawURL: item.preferredRawURL,
                        contentMode: .fill,
                        showExternalFallbackLink: false,
                        placeholderMinHeight: height
                    )
                    .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
                    .clipped()

                    Text(badgeTitle(for: item))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(item.kind.lowercased() == "after" ? Theme.live : Color.black.opacity(0.7), in: Capsule())
                        .padding(6)
                }
                .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color.primary.opacity(0.12), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(badgeTitle(for: item))
        }
    }

    private func compactVideoTile(_ item: SupervisorDecisionView.Media, height: CGFloat, width: CGFloat?) -> some View {
        let target = Self.resolvedPlaybackTarget(for: item, auth: hubMediaAuth)
        return Button {
            selectedVideoItem = item
        } label: {
            ZStack {
                Theme.surfaceFill
                VStack(spacing: 4) {
                    Image(systemName: "play.circle.fill")
                        .font(.title2)
                        .foregroundStyle(Theme.live)
                    Text(DecisionContract.clean(item.label) ?? "Video")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                }
            }
            .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color.primary.opacity(0.12), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(target == nil)
        .accessibilityLabel("Play \(DecisionContract.clean(item.label) ?? "video")")
    }

    private func compactHTMLTile(_ item: SupervisorDecisionView.Media, height: CGFloat, width: CGFloat?) -> some View {
        let target = Self.resolvedPlaybackTarget(for: item, auth: hubMediaAuth)
        return Button {
            if let url = target?.url {
                selectedHTMLURL = url
            }
        } label: {
            ZStack {
                Theme.surfaceFill
                VStack(spacing: 4) {
                    Image(systemName: "safari.fill")
                        .font(.title3)
                        .foregroundStyle(Theme.live)
                    Text(DecisionContract.clean(item.label) ?? "HTML Preview")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                }
            }
            .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color.primary.opacity(0.12), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(target == nil)
        .accessibilityLabel("Open \(DecisionContract.clean(item.label) ?? "HTML preview")")
    }

    @ViewBuilder
    private func richMediaTile(_ item: SupervisorDecisionView.Media) -> some View {
        let target = Self.resolvedPlaybackTarget(for: item, auth: hubMediaAuth)
        let title = DecisionContract.clean(item.label) ?? (item.resolvedMediaType == "video" ? "Video preview" : "HTML preview")

        HStack(spacing: 10) {
            Button {
                if item.resolvedMediaType == "video" {
                    selectedVideoItem = item
                } else if let url = target?.url {
                    selectedHTMLURL = url
                }
            } label: {
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Theme.live.opacity(0.14))
                            .frame(width: 44, height: 44)
                        Image(systemName: item.resolvedMediaType == "video" ? "play.fill" : "safari")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.live)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(2)
                        Text(item.resolvedMediaType == "video" ? "Tap to play video" : "Tap to open HTML preview")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(target == nil)

            if let url = target?.url {
                let linkTitle = item.resolvedMediaType == "video" ? "Play Video over Tailscale" : "Open Preview over Tailscale"
                Link(destination: url) {
                    Label(linkTitle, systemImage: "arrow.up.right.square")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.live)
                        .lineLimit(1)
                }
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityLabel(linkTitle)
            }
        }
        .padding(10)
        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Theme.edge.opacity(0.6), lineWidth: 1)
        )
        .accessibilityIdentifier("decision-media-\(item.resolvedMediaType)-\(item.id)")
    }
}

struct DecisionVideoPlayerSheet: View {
    let item: SupervisorDecisionView.Media
    let target: DecisionMediaGallery.PlaybackTarget?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.hubMediaAuth) private var hubMediaAuth
    @State private var player: AVPlayer? = nil

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                if let player {
                    VideoPlayer(player: player)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .onAppear { player.play() }
                        .onDisappear { player.pause() }
                } else {
                    ContentUnavailableView(
                        "Video unavailable",
                        systemImage: "play.slash",
                        description: Text("This video preview URL could not be verified.")
                    )
                }
            }
            .background(Color.black)
            .navigationTitle(DecisionContract.clean(item.label) ?? "Video Preview")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let url = target?.url {
                    ToolbarItem(placement: .topBarLeading) {
                        Link("Safari", destination: url)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .onAppear {
                guard player == nil, let target else { return }
                if target.requiresBearerAuth, let token = hubMediaAuth.bearerToken {
                    let headers = [
                        "Authorization": "Bearer \(token)",
                        "X-OpenAGI-Client": "openagi-ios"
                    ]
                    let asset = AVURLAsset(url: target.url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
                    player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
                } else {
                    player = AVPlayer(url: target.url)
                }
            }
        }
    }
}

struct DecisionSafariSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        SFSafariViewController(url: url)
    }

    func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}

private struct DecisionMediaLightbox: View {
    let item: SupervisorDecisionView.Media
    @Environment(\.dismiss) private var dismiss
    @Environment(\.hubMediaAuth) private var hubMediaAuth

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    AuthenticatedHubImage(
                        rawURL: item.preferredRawURL,
                        contentMode: .fit,
                        showExternalFallbackLink: true,
                        placeholderMinHeight: 240
                    )
                    if let label = DecisionContract.clean(item.label), !label.isEmpty {
                        Text(label).font(.footnote).foregroundStyle(Theme.muted)
                    }
                }
                .padding()
            }
            .navigationTitle(item.kind.capitalized)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let target = DecisionMediaGallery.resolvedPlaybackTarget(for: item, auth: hubMediaAuth) {
                    ToolbarItem(placement: .topBarLeading) {
                        Link("Open", destination: target.url)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
