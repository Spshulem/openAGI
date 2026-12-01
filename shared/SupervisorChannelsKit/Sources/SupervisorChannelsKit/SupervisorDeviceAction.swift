import Foundation

/// One owner action from the iPhone or the Apple Watch: an answer, approval,
/// denial or per-question answer on a live Supervisor card, or a message to
/// the Supervisor chat. Both devices use the same hub route
/// (`POST /fleet/api/cards/:id/act`, or the chat's `POST /message`), so there
/// is no Watch-only shortcut.
///
/// `id` is the idempotency key. It is minted once, when the owner confirms,
/// and every send of this action (a retry, a resend after reconnecting, the
/// phone relaying it for the Watch) carries the same one, so the hub acts at
/// most once.
public struct SupervisorDeviceAction: Codable, Equatable, Sendable, Identifiable {
    public enum Origin: String, Codable, Sendable { case phone, watch, notification }

    public enum Kind: Codable, Equatable, Sendable {
        /// `op`/`value` as the card offers them (primary, secondary, answer,
        /// reply, defer, ...).
        case card(op: String, value: String?)
        /// Answers to some of a multi-question card's items, plus skips.
        /// Never a blanket answer for all of them.
        case items(answers: [ItemAnswer], skip: [String])
        /// A message to the Supervisor chat (typed or dictated).
        case chat(text: String)
    }

    public struct ItemAnswer: Codable, Equatable, Sendable {
        public var itemId: String
        public var answer: String
        /// The question's wording as the owner saw it, for the confirmation
        /// (two questions on one card can take the same answer). Not sent.
        public var question: String?
        public init(itemId: String, answer: String, question: String? = nil) {
            self.itemId = itemId
            self.answer = answer
            self.question = question
        }
    }

    public var id: String
    public var kind: Kind
    public var target: SupervisorActionTarget
    /// The owner-facing action, as confirmed ("Merge", "Answer: Yes").
    public var label: String
    public var origin: Origin
    public var createdAt: Date
    /// The OpenAGI pairing the owner confirmed it under (the Watch takes it
    /// from the phone's snapshot). The phone sends it only through that
    /// pairing. Not sent to the hub.
    public var pairing: String?

    public init(id: String = SupervisorDeviceAction.newID(), kind: Kind, target: SupervisorActionTarget,
                label: String, origin: Origin, createdAt: Date = Date()) {
        self.id = id
        self.kind = kind
        self.target = target
        self.label = label
        self.origin = origin
        // Milliseconds, as it travels between phone and Watch.
        self.createdAt = Date(timeIntervalSince1970: (createdAt.timeIntervalSince1970 * 1000).rounded() / 1000)
    }

    public static func idempotencyKey(_ id: String, round: Int) -> String {
        round > 0 ? "\(id).r\(round)" : id
    }

    /// 8-160 of `A-Z a-z 0-9 _ . : -`, as the hub requires.
    public static func newID(prefix: String = "dev") -> String {
        "\(prefix)-act-\(UUID().uuidString.lowercased())"
    }

    /// The card route's JSON body, guards included. Nil for a chat message.
    /// The card route's body. `keyRound` > 0: the owner chose to try again
    /// after the hub refused it (it answered and did nothing), which is a new
    /// attempt with its own key; the hub keeps the refusal under the first.
    public func cardActBody(keyRound: Int = 0) -> [String: Any]? {
        var body: [String: Any] = ["idempotencyKey": Self.idempotencyKey(id, round: keyRound)]
        switch kind {
        case let .card(op, value):
            body["op"] = op
            if let value { body["value"] = value }
        case let .items(answers, skip):
            body["op"] = "answer_items"
            body["items"] = answers.map { ["itemId": $0.itemId, "answer": $0.answer] }
            body["skip"] = skip
        case .chat:
            return nil
        }
        let expected = target.expected
        if !expected.isEmpty { body["expected"] = expected }
        return body
    }
}

/// What the owner saw and confirmed: the card (and its revision, so the hub
/// can tell it is still the same decision), the PR and head SHA, the
/// questions, or the chat it goes to.
public struct SupervisorActionTarget: Codable, Equatable, Sendable {
    public var cardId: String?
    public var revision: String?
    public var headline: String
    public var prRef: String?
    public var headSha: String?
    public var itemIds: [String]
    /// Who receives it: the coding thread's name, or "Supervisor".
    public var recipient: String

    public init(cardId: String? = nil, revision: String? = nil, headline: String, prRef: String? = nil,
                headSha: String? = nil, itemIds: [String] = [], recipient: String = "Supervisor") {
        self.cardId = cardId
        self.revision = revision
        self.headline = headline
        self.prRef = prRef
        self.headSha = headSha
        self.itemIds = itemIds
        self.recipient = recipient
    }

    /// The card route's `expected` guard.
    public var expected: [String: Any] {
        var out: [String: Any] = [:]
        if let revision, !revision.isEmpty { out["revision"] = revision }
        if let headSha, !headSha.isEmpty { out["headSha"] = headSha }
        if !itemIds.isEmpty { out["itemIds"] = itemIds }
        return out
    }
}

/// Where an action is, told truthfully: nothing reads "sent" until the hub
/// said so.
public enum SupervisorActionState: Codable, Equatable, Sendable {
    /// Saved on this device; not handed on yet (offline, or the phone is
    /// out of reach for the Watch).
    case queued
    /// The phone has it and will send it (Watch only).
    case withPhone
    /// On its way to the hub now.
    case sending
    /// The hub took it and the agent got it.
    case delivered(String)
    /// The hub took it and keeps it until the agent can receive it (busy).
    case accepted(String)
    /// The hub holds it behind a permission prompt in the agent's chat; it
    /// goes out by itself once that is answered.
    case held(String)
    /// Nothing sent: answered, resolved or replaced before it went.
    case notSent(reason: String, detail: String)
    /// The hub refused or could not deliver it. `retryable` when sending the
    /// same action again (same key) is safe and might work.
    case failed(String, retryable: Bool)
    /// Sent, but the hub could not confirm whether the agent got it. Never
    /// resent automatically.
    case unconfirmed(String)

    public var isFinal: Bool {
        switch self {
        case .queued, .withPhone, .sending: return false
        case .failed(_, let retryable): return !retryable
        default: return true
        }
    }

    /// Whether the hub has (or may have) acted.
    public var hubHasIt: Bool {
        switch self {
        case .delivered, .accepted, .held, .unconfirmed: return true
        default: return false
        }
    }

    /// One short line for the device.
    public var statusText: String {
        switch self {
        case .queued: return "Queued on this device. Not sent yet."
        case .withPhone: return "Your iPhone has it. Not sent yet."
        case .sending: return "Sending…"
        case .delivered(let detail): return detail.isEmpty ? "Sent." : detail
        case .accepted(let detail): return detail.isEmpty ? "Sent. The agent gets it when it is free." : detail
        case .held(let detail): return detail.isEmpty ? "Held: waiting on a permission prompt in the agent's chat. It goes out by itself." : detail
        case let .notSent(_, detail): return detail
        case let .failed(detail, retryable): return retryable ? "Not sent yet: \(detail). Will retry." : "Not sent: \(detail)"
        case .unconfirmed(let detail): return detail.isEmpty ? "Sent, but not confirmed. Check before sending again." : detail
        }
    }
}

/// Maps the hub's answer to a card action (status code and JSON body) to
/// what the owner is told.
public enum SupervisorActionResult {
    public static func state(httpStatus: Int, body: [String: Any]?) -> SupervisorActionState {
        let error = (body?["error"] as? String).flatMap(nonBlank)
        switch httpStatus {
        case 200..<300:
            // A reply that does not say what happened (empty, HTML, no
            // `result`) proves nothing either way: unconfirmed, never "Sent".
            guard let result = body?["result"] as? [String: Any] else {
                return .unconfirmed("OpenAGI answered, but the reply didn't say what happened. It may have gone through: check before sending it again.")
            }
            let delivery = result["delivery"] as? [String: Any]
            let status = (delivery?["status"] as? String) ?? (result["status"] as? String)
            let outcome = (result["outcome"] as? String) ?? (delivery?["outcome"] as? String)
            let detail = ((delivery?["detail"] as? String) ?? (result["detail"] as? String)).flatMap(nonBlank) ?? ""
            // May have gone through (a send cut off by a hub restart, a merge
            // the hub could not confirm or saw at another head): never
            // "failed", never resent.
            // (A per-question answer whose send was cut off after delivery
            // may have started comes back blocked with `unconfirmed: true`.)
            // (And the hub's catch-all `kind: "error"`: it threw partway and
            // does not know whether the action took effect.)
            if outcome == "ambiguous" || result["haltClass"] as? String == "unknown"
                || delivery?["unconfirmed"] as? Bool == true || result["unconfirmed"] as? Bool == true
                || result["kind"] as? String == "error" {
                return .unconfirmed(detail.isEmpty ? "" : "Not confirmed: \(detail)")
            }
            // Refused or blocked before a permission hold is believed: the
            // hub may report both when it could not queue the message.
            if result["ok"] as? Bool == false || status == "blocked" || outcome == "refused" {
                return .failed(detail.isEmpty ? "the hub refused it" : detail, retryable: false)
            }
            if delivery?["permissionRequired"] as? Bool == true || result["permissionRequired"] as? Bool == true {
                return .held("Held: waiting on a permission prompt in the agent's chat. It goes out by itself once that is answered.")
            }
            switch outcome ?? status {
            case "queued": return .accepted(detail.isEmpty ? "" : "Sent. \(detail)")
            case "ambiguous": return .unconfirmed(detail.isEmpty ? "" : detail)
            case "failed": return .failed(detail.isEmpty ? "delivery failed" : detail, retryable: false)
            default: return .delivered(detail.isEmpty ? "Sent." : "Sent. \(detail)")
            }
        case 409:
            if body?["code"] as? String == "stale" {
                return .notSent(reason: (body?["reason"] as? String) ?? "resolved",
                                detail: error ?? "This decision changed or was already answered. Nothing was sent.")
            }
            if body?["code"] as? String == "idempotency_conflict" {
                return .failed(error ?? "this action id was already used for something else", retryable: false)
            }
            return .notSent(reason: "resolved", detail: error ?? "Already answered or resolved. Nothing was sent.")
        case 404:
            return .notSent(reason: "resolved", detail: "Already answered or resolved. Nothing was sent.")
        case 400, 401, 403, 413:
            return .failed(error ?? "the hub refused it (HTTP \(httpStatus))", retryable: false)
        default:
            // 5xx, 429: the key makes a retry safe.
            return .failed(error ?? "the hub had a problem (HTTP \(httpStatus))", retryable: true)
        }
    }

    /// A chat message put in the Supervisor conversation's queue. A resend of
    /// the same id (`duplicate`) carries how that turn already ended: a
    /// message removed or stopped there never runs, and must not read as sent.
    public static func queued(duplicate: Bool, outcome: String?) -> SupervisorActionState {
        guard duplicate, let outcome, !outcome.isEmpty else {
            return .accepted("Sent to Supervisor. The reply appears in the Supervisor chat.")
        }
        switch outcome {
        case "complete":
            return .delivered("Sent to Supervisor. Its reply is in the Supervisor chat.")
        case "removed":
            return .notSent(reason: "removed", detail: "Removed from the Supervisor queue on another device. It won't run.")
        case "stopped":
            // Stopped from another device: before it ran, or while it ran
            // (the hub answers both alike). Never "nothing reached it".
            return .unconfirmed("Stopped from another device. Anything already under way may have finished; nothing was undone. Check the Supervisor chat.")
        case "not_run":
            return .notSent(reason: "not_run", detail: "It didn't run: the device that sent it was unpaired.")
        // Ended without a reply: it may have done part of the work first
        // (tools run before a reply is stored), so never "not sent", and no
        // one-tap resend that could do it again.
        case "interrupted":
            return .unconfirmed("OpenAGI restarted before the reply. Anything already under way may have finished: check the Supervisor chat before sending it again.")
        default:
            return .unconfirmed("Supervisor couldn't finish it. Anything already under way may have finished: check the Supervisor chat before sending it again.")
        }
    }

    /// No answer at all (offline, timed out, connection dropped). With an
    /// idempotency key the hub acts at most once, so sending again is safe.
    public static func transportFailure(_ message: String) -> SupervisorActionState {
        .failed(message.isEmpty ? "no connection to OpenAGI" : message, retryable: true)
    }

    private static func nonBlank(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

/// The confirmation shown before anything is sent: the exact action and its
/// exact target.
public enum SupervisorActionConfirmation {
    public struct Text: Equatable, Sendable {
        public var title: String
        public var lines: [String]
        public var confirmLabel: String
    }

    public static func text(for action: SupervisorDeviceAction) -> Text {
        let t = action.target
        var lines: [String] = []
        switch action.kind {
        case let .card(op, value):
            lines.append("Decision: \(t.headline)")
            // The exact text that will be sent, so a dictated reply can be
            // checked before it goes.
            if op.lowercased() == "reply", let value, !value.isEmpty { lines.append("Reply: \(value)") }
        case let .items(answers, skip):
            lines.append("Decision: \(t.headline)")
            for answer in answers.prefix(3) {
                // Which question, so two answers on one card read differently.
                if let question = answer.question, !question.isEmpty { lines.append("Question: \(question)") }
                lines.append("Answer: \(answer.answer)")
            }
            if answers.count > 3 { lines.append("…and \(answers.count - 3) more answers") }
            if !skip.isEmpty { lines.append("Skipped for now: \(skip.count)") }
        case let .chat(text):
            lines.append("Message: \(text)")
        }
        if let pr = t.prRef, !pr.isEmpty {
            lines.append(t.headSha.map { "Pull request: \(pr) at \(String($0.prefix(7)))" } ?? "Pull request: \(pr)")
        }
        lines.append("Goes to: \(t.recipient)")
        let title: String
        switch action.kind {
        case .chat: title = "Send to \(t.recipient)?"
        default: title = "\(action.label)?"
        }
        return Text(title: title, lines: lines, confirmLabel: confirmLabel(for: action))
    }

    private static func confirmLabel(for action: SupervisorDeviceAction) -> String {
        switch action.kind {
        case .chat: return "Send"
        case .items(let answers, _): return answers.count == 1 ? "Send answer" : "Send \(answers.count) answers"
        case .card: return action.label.count <= 18 ? action.label : "Confirm"
        }
    }
}
