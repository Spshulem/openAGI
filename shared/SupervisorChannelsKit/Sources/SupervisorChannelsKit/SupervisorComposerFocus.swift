import Foundation

/// What a message typed in the Supervisor chat is about, and which card the
/// pinned deck shows. Cards are tracked by id, never by position: a fleet
/// refresh that adds, removes or reorders cards must never retarget a reply
/// to a card the owner did not choose.
///
/// Nothing is targeted by default (mobile/audits/2026-11-ios-duo-ux P1-1):
/// a message is about a decision only after the owner says so.
///
/// - `selectedCardID`: the card the deck shows.
/// - `focusedCardID`: the card the next message is about (sent to the hub as
///   `focusedCardId`). Set only by the owner: Reply in chat, Needs You, a
///   notification. While set, moving the deck moves it to the card shown,
///   so it is never about a card the owner has moved off. A refresh only
///   keeps it or drops it.
/// - `focusedThreadKey`: a coding thread the owner asked about that has no
///   card (sent as `focusedThreadKey`). Mutually exclusive with a card.
/// - `droppedCardID`: a focused card that left the live list (answered or
///   resolved somewhere else). Shown once so the owner knows the next
///   message is no longer about it; nothing replaces it automatically.
public struct SupervisorComposerFocus: Equatable, Sendable {
    public private(set) var selectedCardID: String?
    public private(set) var focusedCardID: String?
    public private(set) var focusedThreadKey: String?
    public private(set) var droppedCardID: String?

    public init(selectedCardID: String? = nil, focusedCardID: String? = nil, focusedThreadKey: String? = nil) {
        self.selectedCardID = selectedCardID ?? focusedCardID
        self.focusedCardID = focusedCardID
        self.focusedThreadKey = focusedCardID == nil ? focusedThreadKey : nil
        self.droppedCardID = nil
    }

    /// Whether the next message is about an item (card or thread).
    public var isReplying: Bool { focusedCardID != nil || focusedThreadKey != nil }

    /// The deck position of the selected card (0 when none is selected or
    /// it is gone).
    public func index(in ids: [String]) -> Int {
        guard let selectedCardID, let index = ids.firstIndex(of: selectedCardID) else { return 0 }
        return index
    }

    /// The owner moved the deck to a card (swipe, pager, arrow). While a
    /// reply is targeted, the target moves to the card now shown; otherwise
    /// messages stay general.
    public mutating func select(_ id: String) {
        guard !id.isEmpty else { return }
        selectedCardID = id
        if isReplying {
            focusedCardID = id
            focusedThreadKey = nil
        }
        droppedCardID = nil
    }

    /// The owner chose this card explicitly (Reply in chat, Needs You,
    /// a notification): select and focus it.
    public mutating func focus(cardID id: String) {
        guard !id.isEmpty else { return }
        selectedCardID = id
        focusedCardID = id
        focusedThreadKey = nil
        droppedCardID = nil
    }

    /// Ask Supervisor about a coding thread that has no card.
    public mutating func focus(threadKey key: String) {
        guard !key.isEmpty else { return }
        focusedCardID = nil
        focusedThreadKey = key
        droppedCardID = nil
    }

    /// The owner cleared the reply target: messages go to Supervisor with
    /// no item until they pick one again.
    public mutating func clearFocus() {
        focusedCardID = nil
        focusedThreadKey = nil
        droppedCardID = nil
    }

    /// The dropped-card notice was shown or dismissed.
    public mutating func acknowledgeDropped() {
        droppedCardID = nil
    }

    /// A fresh live card list arrived (refresh, filter change). Keeps the
    /// selected and focused cards by id. A focused card that is no longer
    /// open is dropped, never swapped for another; the deck moves to the
    /// card that took the old one's place so it still shows something.
    /// - Parameters:
    ///   - liveIDs: the deck's cards, in order (after any project filter).
    ///   - openIDs: every open card. A focused card hidden by a filter but
    ///     still open stays the target. Defaults to `liveIDs`.
    ///   - liveThreadKeys: coding threads still in the scan; a focused
    ///     thread outside it is cleared. `nil` leaves thread focus as is.
    public mutating func reconcile(liveIDs: [String], previousIDs: [String] = [], openIDs: Set<String>? = nil,
                                   liveThreadKeys: Set<String>? = nil) {
        let open = openIDs ?? Set(liveIDs)
        if let focusedCardID, !open.contains(focusedCardID) {
            droppedCardID = focusedCardID
            self.focusedCardID = nil
        }
        if let focusedThreadKey, let liveThreadKeys, !liveThreadKeys.contains(focusedThreadKey) {
            self.focusedThreadKey = nil
        }
        if selectedCardID == nil || !liveIDs.contains(selectedCardID ?? "") {
            let oldIndex = selectedCardID.flatMap { previousIDs.firstIndex(of: $0) } ?? 0
            selectedCardID = liveIDs.isEmpty ? nil : liveIDs[min(oldIndex, liveIDs.count - 1)]
        }
    }

    /// Who receives the next message and about what, for the composer.
    public func recipient(cardTitle: (String) -> String?, threadTitle: (String) -> String?) -> SupervisorRecipient {
        if let focusedCardID {
            return SupervisorRecipient(subject: cardTitle(focusedCardID) ?? "the selected decision", kind: .card)
        }
        if let focusedThreadKey {
            return SupervisorRecipient(subject: threadTitle(focusedThreadKey) ?? "the selected coding thread", kind: .thread)
        }
        return SupervisorRecipient(subject: nil, kind: .general)
    }
}

/// The composer's "who gets this" line.
public struct SupervisorRecipient: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case general, card, thread }
    public let subject: String?
    public let kind: Kind

    public init(subject: String?, kind: Kind) {
        self.subject = subject
        self.kind = kind
    }

    /// Short visible text, e.g. "To Supervisor · about Fix CI on #12".
    public var label: String {
        guard let subject, !subject.isEmpty else { return "To Supervisor" }
        return "To Supervisor · about \(subject)"
    }

    /// VoiceOver: who receives the message and what it is about.
    public var accessibilityLabel: String {
        switch kind {
        case .general: return "Message goes to Supervisor"
        case .card: return "Message goes to Supervisor, about the decision \(subject ?? "")"
        case .thread: return "Message goes to Supervisor, about the coding thread \(subject ?? "")"
        }
    }
}
