import SupervisorChannelsKit
import SwiftUI

// The decision contract on iPhone (card.decisionView, src/fleet/decision-view.js):
// v2 renders a scannable 6-block flow: Ask -> Today (Before) -> Look first
// (media & Tailscale/PR evidence) -> Blocker card (if sign-in/supply) ->
// Full Option Cards (After, tradeoff, undo, confirm tier inside the card) ->
// Collapsed Background disclosure (done, checks, goal, full last message).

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
                section(.status) { DecisionStatusBody(view: view, compact: isCompact) }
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
                Text("Today")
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

/// Evidence links: allow https anywhere and http strictly for Tailscale hosts
/// (`*.ts.net` or `100.64.0.0/10`) so video/audio/gallery previews work on iPhone.
struct DecisionEvidenceLinks: View {
    let evidence: [SupervisorDecisionView.Evidence]

    var body: some View {
        ForEach(evidence) { item in
            if let url = URL(string: item.url), TailscaleURLPolicy.isAllowedPreviewURL(url) {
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
        if lower.hasSuffix(".mp4") || lower.hasSuffix(".mov") || lower.hasSuffix(".webm") { return "play.rectangle" }
        if lower.hasSuffix(".mp3") || lower.hasSuffix(".wav") || lower.hasSuffix(".m4a") { return "waveform" }
        if lower.hasSuffix(".png") || lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") || lower.hasSuffix(".webp") { return "photo" }
        return "arrow.up.right.square"
    }
}

/// Inline Before/After screenshot gallery for Needs You cards.
struct DecisionMediaGallery: View {
    let media: [SupervisorDecisionView.Media]
    var compact: Bool = false

    @Environment(\.hubMediaAuth) private var hubMediaAuth
    @State private var selectedItem: SupervisorDecisionView.Media? = nil

    private var pairedGroups: [(before: SupervisorDecisionView.Media, after: SupervisorDecisionView.Media)] {
        let grouped = Dictionary(grouping: media.filter { $0.pairGroupId != nil }, by: { $0.pairGroupId! })
        return grouped.keys.sorted().compactMap { key in
            guard let items = grouped[key],
                  let before = items.first(where: { $0.kind == "before" }),
                  let after = items.first(where: { $0.kind == "after" }) else { return nil }
            return (before: before, after: after)
        }
    }

    private var unpairedItems: [SupervisorDecisionView.Media] {
        let pairedIDs = Set(pairedGroups.flatMap { [$0.before.id, $0.after.id] })
        return media.filter { !pairedIDs.contains($0.id) }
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
                if !unpairedItems.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(unpairedItems) { item in
                                mediaTile(item, height: 132, width: 180)
                            }
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("decision-media-gallery")
        .sheet(item: $selectedItem) { item in
            DecisionMediaLightbox(item: item)
                .environment(\.hubMediaAuth, hubMediaAuth)
        }
    }

    private func badgeTitle(for item: SupervisorDecisionView.Media) -> String {
        switch item.kind.lowercased() {
        case "before": return "Before"
        case "after": return "After"
        case "diff": return "Diff"
        default: return DecisionContract.clean(item.label) ?? "Screenshot"
        }
    }

    private func mediaTile(_ item: SupervisorDecisionView.Media, height: CGFloat, width: CGFloat?) -> some View {
        Button {
            selectedItem = item
        } label: {
            ZStack(alignment: .topLeading) {
                AuthenticatedHubImage(
                    rawURL: item.url,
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

private struct DecisionMediaLightbox: View {
    let item: SupervisorDecisionView.Media
    @Environment(\.dismiss) private var dismiss
    @Environment(\.hubMediaAuth) private var hubMediaAuth

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    AuthenticatedHubImage(
                        rawURL: item.url,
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
                if hubMediaAuth.isExternalURL(item.url),
                   let externalURL = hubMediaAuth.resolveURL(item.url) {
                    ToolbarItem(placement: .topBarLeading) {
                        Link("Open", destination: externalURL)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
