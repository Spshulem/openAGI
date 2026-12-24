import Foundation

/// What the iPhone and the Apple Watch say to each other over
/// WatchConnectivity. The Watch has no hub credential: the phone is its only
/// path to the hub, so every action goes out through the phone's one card
/// route with the Watch's own idempotency key.
///
/// Every message is one JSON payload under `payloadKey`, so both sides decode
/// exactly one version of each type.
public enum SupervisorWatchLink {
    public static let payloadKey = "openagi.watch.v1"

    public static func encode<T: Encodable>(_ value: T) -> [String: Any] {
        guard let data = try? JSONEncoder.watch.encode(value) else { return [:] }
        return [payloadKey: data]
    }

    public static func decode<T: Decodable>(_ type: T.Type, from message: [String: Any]) -> T? {
        guard let data = message[payloadKey] as? Data else { return nil }
        return try? JSONDecoder.watch.decode(type, from: data)
    }
}

/// The phone's picture for the Watch, sent as the application context (the
/// latest replaces older ones; the Watch shows it offline with its age).
public struct SupervisorWatchSnapshot: Codable, Equatable, Sendable {
    public var generatedAt: Date
    /// The phone reached the hub for this snapshot.
    public var hubReachable: Bool
    public var cards: [SupervisorWatchCard]
    /// When `cards` were read from the hub. With `hubReachable` false these
    /// are the last ones read: shown as of then, never taken as answered.
    public var cardsAt: Date?
    /// Every open decision's card id, also those past the cards shown (the
    /// Watch shows at most 20): a card missing from `cards` is not closed
    /// unless it is missing here too.
    public var openCardIds: [String]?
    /// The phone's current OpenAGI pairing: Watch actions are confirmed for
    /// it and only ever sent through it.
    public var pairing: String?
    public var catchUp: SupervisorCatchUp?
    /// The phone's last word on Watch actions, so a Watch that missed a
    /// report still learns how each one ended.
    public var actionStates: [String: SupervisorActionState]
    /// The counts for the Watch's complications and Smart Stack widget.
    /// Optional: an older iPhone sends none, and the widget says so.
    public var glance: SupervisorGlance?

    public init(generatedAt: Date = Date(), hubReachable: Bool, cards: [SupervisorWatchCard],
                catchUp: SupervisorCatchUp? = nil, actionStates: [String: SupervisorActionState] = [:]) {
        self.generatedAt = generatedAt
        self.hubReachable = hubReachable
        self.cards = cards
        self.catchUp = catchUp
        self.actionStates = actionStates
    }
}

/// One Needs You card, as much as a Watch needs to decide on it.
public struct SupervisorWatchCard: Codable, Equatable, Sendable, Identifiable {
    public struct Choice: Codable, Equatable, Sendable, Identifiable {
        public var label: String
        public var op: String
        public var value: String?
        public var destructive: Bool
        public var recommended: Bool
        public var id: String { "\(op):\(value ?? ""):\(label)" }

        public init(label: String, op: String, value: String? = nil, destructive: Bool = false, recommended: Bool = false) {
            self.label = label
            self.op = op
            self.value = value
            self.destructive = destructive
            self.recommended = recommended
        }
    }

    public struct Item: Codable, Equatable, Sendable, Identifiable {
        public var itemId: String
        public var question: String
        public var choices: [String]
        public var recommendation: String?
        /// unanswered, skipped, queued, delivered or failed (the hub's words).
        public var status: String
        public var id: String { itemId }

        public init(itemId: String, question: String, choices: [String] = [], recommendation: String? = nil, status: String = "unanswered") {
            self.itemId = itemId
            self.question = question
            self.choices = choices
            self.recommendation = recommendation
            self.status = status
        }

        public var isOpen: Bool { !["delivered", "queued"].contains(status) }
    }

    public var id: String
    public var revision: String?
    public var headline: String
    public var detail: String?
    public var project: String?
    public var prRef: String?
    public var headSha: String?
    public var recommendation: String?
    public var recipient: String
    public var choices: [Choice]
    public var items: [Item]
    public var canReply: Bool
    public var risky: Bool
    /// One-tap replies the card suggests ("Indigo", "I added it to the
    /// staging vault"), sent as a reply after the same confirmation. Optional
    /// so a Watch and an iPhone on different builds still read each other.
    public var quickReplies: [String]?

    public init(id: String, revision: String? = nil, headline: String, detail: String? = nil, project: String? = nil,
                prRef: String? = nil, headSha: String? = nil, recommendation: String? = nil, recipient: String = "Supervisor",
                choices: [Choice] = [], items: [Item] = [], canReply: Bool = false, risky: Bool = false, quickReplies: [String]? = nil) {
        self.id = id
        self.revision = revision
        self.headline = headline
        self.detail = detail
        self.project = project
        self.prRef = prRef
        self.headSha = headSha
        self.recommendation = recommendation
        self.recipient = recipient
        self.choices = choices
        self.items = items
        self.canReply = canReply
        self.risky = risky
        self.quickReplies = quickReplies
    }

    /// A card with several questions is answered question by question on
    /// the Watch, or opened in the phone's walkthrough. It has no
    /// approve-all.
    public var hasItems: Bool { items.count >= 2 }

    /// The choice a notification's answer names: the exact value, then the
    /// exact label; ignoring case only when that names a single choice (two
    /// answers may differ only in case and mean different things).
    public func choice(forAnswer answer: String) -> Choice? {
        if let exact = choices.first(where: { $0.value == answer }) ?? choices.first(where: { $0.label == answer }) { return exact }
        let loose = choices.filter { $0.label.caseInsensitiveCompare(answer) == .orderedSame || ($0.value ?? "").caseInsensitiveCompare(answer) == .orderedSame }
        return loose.count == 1 ? loose[0] : nil
    }

    public func target(itemIds: [String] = []) -> SupervisorActionTarget {
        SupervisorActionTarget(cardId: id, revision: revision, headline: headline, prRef: prRef, headSha: headSha,
                               itemIds: itemIds, recipient: recipient)
    }

    /// The action for one of the card's choices, ready to confirm.
    public func action(for choice: Choice, origin: SupervisorDeviceAction.Origin) -> SupervisorDeviceAction {
        SupervisorDeviceAction(id: SupervisorDeviceAction.newID(prefix: origin.rawValue), kind: .card(op: choice.op, value: choice.value),
                               target: target(), label: choice.label, origin: origin)
    }

    /// The action answering one question of a multi-question card.
    public func action(answering item: Item, with answer: String, origin: SupervisorDeviceAction.Origin) -> SupervisorDeviceAction {
        SupervisorDeviceAction(id: SupervisorDeviceAction.newID(prefix: origin.rawValue),
                               kind: .items(answers: [.init(itemId: item.itemId, answer: answer, question: item.question)], skip: []),
                               target: target(itemIds: [item.itemId]), label: "Answer: \(answer)", origin: origin)
    }

    /// A typed or dictated reply on the card.
    public func replyAction(_ text: String, origin: SupervisorDeviceAction.Origin) -> SupervisorDeviceAction {
        SupervisorDeviceAction(id: SupervisorDeviceAction.newID(prefix: origin.rawValue), kind: .card(op: "reply", value: text),
                               target: target(), label: "Reply", origin: origin)
    }
}

/// Watch → phone.
public enum SupervisorWatchCommand: Codable, Equatable, Sendable {
    /// Send this confirmed action (card or chat) through the phone.
    case act(SupervisorDeviceAction)
    /// Transcribe the recording sent with this id (WCSession file transfer).
    case transcribe(recordingId: String)
    /// The owner looked at this catch-up on the Watch.
    /// `pairing`: the OpenAGI whose catch-up was displayed; the phone records
    /// it only through that pairing.
    case catchUpSeen(SupervisorCatchUp.SeenToken, pairing: String? = nil)
    /// Open this card's question walkthrough on the iPhone.
    case openOnPhone(cardId: String)
    /// Send a fresh snapshot.
    case refresh
    /// The owner chose "Try again" on the Watch for this action (same key).
    case retry(actionId: String)
}

/// Phone → Watch.
public enum SupervisorPhoneReport: Codable, Equatable, Sendable {
    /// The phone has the action (before or while sending it).
    case received(actionId: String)
    /// What the hub said, or why it is not sent yet.
    case action(actionId: String, state: SupervisorActionState)
    /// The transcript of a hold-to-talk recording, for the owner to confirm.
    case transcript(recordingId: String, text: String)
    case transcriptFailed(recordingId: String, reason: String)
    /// The Supervisor's answer to a message sent from the Watch, matched by
    /// its turn id. An older Watch cannot decode it and ignores it.
    case reply(actionId: String, text: String)
}

/// The hub's `GET /fleet/api/catch-up`.
public struct SupervisorCatchUp: Codable, Equatable, Sendable, Identifiable {
    public var id: String { generatedAt }
    public struct Outcome: Codable, Equatable, Sendable, Identifiable {
        public var id: String
        public var goal: String
        public var project: String?
        public var prRef: String?
        public var verifiedAt: String?
        public var verifiedBy: String?
    }

    public struct Action: Codable, Equatable, Sendable, Identifiable {
        public var id: String
        public var at: String?
        public var summary: String
        public var label: String?
        public var prRef: String?
    }

    public struct Decision: Codable, Equatable, Sendable, Identifiable {
        public var cardId: String
        public var revision: String?
        public var headline: String
        public var project: String?
        public var prRef: String?
        public var recommendation: String?
        public var choices: [String]
        public var openItems: Int?
        public var id: String { cardId }
    }

    public struct SeenToken: Codable, Equatable, Sendable {
        public var at: String
        /// How far outcomes and actions were shown (they are paged); nil
        /// from an older hub, where `at` covers both.
        public var outcomesAt: String?
        public var actionsAt: String?
        public var revisions: [String: String]
    }

    public var generatedAt: String
    public var since: String?
    public var summary: String
    public var outcomes: [Outcome]
    public var actions: [Action]
    public var decisions: [Decision]
    public var unchangedDecisions: Int
    public var openDecisions: Int
    /// Not shown this time for want of room; listed on the next look.
    public var moreOutcomes: Int?
    public var moreActions: Int?
    /// The hub could not read finished work this time; it shows next look.
    public var outcomesUnavailable: Bool?
    /// The hub could not read what the Supervisor did; it shows next look.
    public var actionsUnavailable: Bool?
    public var seenToken: SeenToken

    /// Nothing to show. A catch-up that could not read finished work or what
    /// the Supervisor did is not empty: saying so is the news.
    public var isEmpty: Bool {
        outcomes.isEmpty && actions.isEmpty && decisions.isEmpty && outcomesUnavailable != true && actionsUnavailable != true
    }
}

extension JSONEncoder {
    static var watch: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        return encoder
    }
}

extension JSONDecoder {
    static var watch: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        return decoder
    }
}
