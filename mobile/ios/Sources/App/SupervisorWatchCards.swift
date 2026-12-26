import Foundation
import SupervisorChannelsKit

/// A live Needs You card as the Watch shows it: the decision, its exact
/// choices (no admin bypass, no "open the chat", no approve-all), and its
/// questions when it asks several.
enum SupervisorWatchCards {
    private static let excludedOps: Set<String> = ["open_chat", "review_items", "admin_merge", "archive_session", "open", "view"]

    private static func isLocalOption(_ action: SupervisorCardAction) -> Bool {
        let keys = [action.label, action.value ?? ""].map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        return keys.contains { DecisionContract.localOptions.contains($0) }
    }

    static func cards(from state: FleetState) -> [SupervisorWatchCard] {
        SupervisorFormat.resolvedCards(state).prefix(20).map(card)
    }

    static func card(_ card: SupervisorCard) -> SupervisorWatchCard {
        let contract = DecisionContract.choices(for: card).filter { !$0.adminBypass }
        var choices: [SupervisorWatchCard.Choice]
        if !contract.isEmpty {
            choices = contract.map {
                .init(label: $0.label, op: $0.action.op, value: $0.action.value, destructive: $0.action.destructive, recommended: $0.recommended)
            }
        } else {
            let actions = [card.primaryAction, card.secondaryAction].compactMap { $0 } + card.extraActions
            // "Answer question" and "Review plan" need the iPhone's own
            // screens (a clarification to write, a plan to read): never a
            // one-tap answer here.
            choices = actions
                .filter { !excludedOps.contains($0.op.lowercased()) && !$0.label.localizedCaseInsensitiveContains("admin") }
                .filter { !isLocalOption($0) }
                .map { .init(label: $0.label, op: $0.op, value: $0.value, destructive: $0.destructive) }
        }
        // One of each exact label. Case counts: answers that differ only in
        // case ("delete Feature", "delete feature") can mean different
        // branches, so both stay.
        var seen = Set<String>()
        choices = choices.filter { seen.insert($0.label).inserted }
        let items = card.questionItems.count >= 2 ? card.questionItems.map { item in
            SupervisorWatchCard.Item(itemId: item.itemId, question: item.question, choices: item.choices,
                                     recommendation: item.recommendation, status: item.state.status)
        } : []
        return SupervisorWatchCard(
            id: card.id, revision: card.revision, headline: card.decisionHeadline ?? card.headline,
            detail: card.decisionFact ?? card.summary, project: card.project, prRef: card.prRef, headSha: card.headSha,
            recommendation: card.recommendation, recipient: card.sessionTitle ?? card.actorLabel ?? "Supervisor",
            choices: items.isEmpty ? Array(choices.prefix(4)) : [], items: items,
            canReply: card.canReply && items.isEmpty, risky: card.risky,
            quickReplies: card.canReply && items.isEmpty ? quickReplies(card) : nil)
    }

    /// The card's suggested replies as one-tap Watch replies: cards where an
    /// agent waits for an answer usually offer only "Reply", so these are the
    /// quick actions. Short ones only, none repeating a choice, at most three.
    private static func quickReplies(_ card: SupervisorCard) -> [String]? {
        // Share the phone's option, admin bypass and recommendation filters.
        let replies = DecisionContract.quickReplies(for: card)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.count <= 80 && !DecisionContract.localOptions.contains(DecisionContract.normalized($0)) }
        return replies.isEmpty ? nil : Array(replies.prefix(3))
    }
}
