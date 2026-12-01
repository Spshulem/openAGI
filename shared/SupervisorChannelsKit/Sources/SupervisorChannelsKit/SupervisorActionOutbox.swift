import Foundation

/// Confirmed actions not yet settled, kept on the device (and on disk) so an
/// action confirmed offline is still sent later, with its original
/// idempotency key, and the owner always sees where it is.
///
/// The outbox never invents success: an entry leaves `queued`/`sending` only
/// for what the hub (or, for the Watch, the phone) reported.
public struct SupervisorActionOutbox: Codable, Equatable, Sendable {
    public struct Entry: Codable, Equatable, Sendable, Identifiable {
        public var action: SupervisorDeviceAction
        public var state: SupervisorActionState
        public var attempts: Int
        public var updatedAt: Date
        /// The OpenAGI pairing (server and node) this action was confirmed
        /// for. It is only ever sent through that pairing: after switching
        /// to another server it waits, never goes to the wrong Supervisor.
        public var pairing: String?
        /// Explicit retries after a hub refusal: each is a new attempt with
        /// its own idempotency key (`<id>.r<n>`). Nil: never.
        public var keyRound: Int?
        /// Stopped after `attemptsMax` tries that got no answer (it may have
        /// gone through), as opposed to a hub refusal: the owner's retry then
        /// keeps the key. Nil: not exhausted.
        public var exhausted: Bool?
        public var id: String { action.id }
    }

    public private(set) var entries: [Entry] = []
    /// Every action id taken in, with when, for `relayWindow`: kept apart
    /// from the display history, so a copy that arrives late (the Watch sends
    /// each action two ways) is never taken as new after its entry is gone.
    /// Optional: older saved outboxes decode unchanged.
    public private(set) var seen: [String: Date]?
    /// How long an action id is remembered. An action confirmed longer ago
    /// than this is never sent: its earlier copy may have been.
    public static let relayWindow: TimeInterval = 7 * 24 * 60 * 60
    /// Settled entries kept for display; older ones drop off.
    public static let historyMax = 20
    /// After this many failed tries a retryable failure stops retrying by
    /// itself and waits for the owner.
    public static let attemptsMax = 8

    public init() {}

    /// Adds a confirmed action. The same id twice (a double tap that got past
    /// the UI) is one entry.
    @discardableResult
    public mutating func enqueue(_ action: SupervisorDeviceAction, pairing: String? = nil, now: Date = Date()) -> Bool {
        // (A day's margin past the window for the Watch's clock.)
        var seen = (self.seen ?? [:]).filter { now.timeIntervalSince($0.value) <= Self.relayWindow + 86_400 }
        defer { self.seen = seen }
        guard !entries.contains(where: { $0.action.id == action.id }), seen[action.id] == nil else { return false }
        seen[action.id] = now
        if now.timeIntervalSince(action.createdAt) > Self.relayWindow {
            // Older than anything remembered: an earlier copy may have gone
            // out and been forgotten. Shown, never sent.
            entries.append(Entry(action: action, state: .unconfirmed("Confirmed more than a week ago, so it is too old to send now. If an earlier copy went out, it stands: check before sending it again."),
                                 attempts: 0, updatedAt: now, pairing: pairing))
        } else {
            entries.append(Entry(action: action, state: .queued, attempts: 0, updatedAt: now, pairing: pairing))
        }
        trim()
        return true
    }

    /// The next action to send: oldest first, queued or retryable, and not
    /// over the attempt limit. With `pairing`, only actions confirmed for that
    /// pairing (an action from before pairings were recorded has none).
    public func nextToSend(pairing: String? = nil) -> Entry? {
        entries.first { entry in
            if let pairing, let own = entry.pairing, own != pairing { return false }
            switch entry.state {
            case .queued, .withPhone: return true
            case .failed(_, let retryable): return retryable && entry.attempts < Self.attemptsMax
            default: return false
            }
        }
    }

    public mutating func markSending(_ id: String, now: Date = Date()) {
        update(id, now: now) { entry in
            entry.state = .sending
            entry.attempts += 1
        }
    }

    /// The Watch's view: the phone acknowledged it has the action.
    public mutating func markWithPhone(_ id: String, now: Date = Date()) {
        update(id, now: now) { entry in
            if case .queued = entry.state { entry.state = .withPhone }
        }
    }

    /// Applies what the hub (or the phone, relaying it) reported. A settled
    /// state is never moved back to a pending one by a late duplicate report.
    public mutating func apply(_ id: String, state: SupervisorActionState, now: Date = Date()) {
        update(id, now: now) { entry in
            // Reports cross two channels (a message, or a queued user-info
            // transfer when out of reach) and snapshots, so they can land out
            // of order: an early "queued" after the hub's "nothing was sent".
            // A final state is never replaced by a pending one. (A failure
            // that will be retried is not final, so the retry still shows.)
            if entry.state.isFinal, !state.isFinal { return }
            if entry.state.hubHasIt, !state.hubHasIt, case .failed = state { return }
            // Out of automatic tries: it no longer says "will retry"; the
            // owner can try again (same key).
            if case let .failed(detail, true) = state, entry.attempts >= Self.attemptsMax {
                Self.exhaust(&entry, detail)
                return
            }
            entry.state = state
            entry.exhausted = nil
        }
        trim()
    }

    /// An interrupted send (app killed while `sending`) goes back to the
    /// queue on launch; its key makes the resend safe.
    /// `replaySafe`: whether sending that entry again cannot run it twice
    /// (the hub keeps one action per key). One that is not is never resent
    /// on its own: it may have gone through, so it is unconfirmed.
    /// One already out of tries (cut off on its last) waits for the owner,
    /// like any exhausted entry, instead of claiming it will retry.
    public mutating func recoverInterrupted(now: Date = Date(), replaySafe: (Entry) -> Bool = { _ in true }) {
        for index in entries.indices {
            switch entries[index].state {
            case .sending:
                if replaySafe(entries[index]) {
                    entries[index].state = .failed("interrupted before the hub answered", retryable: true)
                    if entries[index].attempts >= Self.attemptsMax { Self.exhaust(&entries[index], "interrupted before the hub answered") }
                } else {
                    entries[index].state = .unconfirmed("The app closed before OpenAGI answered. It may have gone through: check before sending it again.")
                }
                entries[index].updatedAt = now
            case let .failed(detail, true) where entries[index].attempts >= Self.attemptsMax:
                // Saved by an older build in this state: nothing would send it.
                Self.exhaust(&entries[index], detail)
                entries[index].updatedAt = now
            default:
                break
            }
        }
    }

    private static func exhaust(_ entry: inout Entry, _ detail: String) {
        entry.state = .failed("\(detail). Stopped after \(attemptsMax) tries", retryable: false)
        entry.exhausted = true
    }

    /// The owner chose to try a failure again (same key). An action with no
    /// pairing yet (confirmed while unpaired) takes `pairing`.
    public mutating func retry(_ id: String, pairing: String? = nil, now: Date = Date()) {
        update(id, now: now) { entry in
            if case let .failed(_, retryable) = entry.state {
                // Refused by the hub (it answered and did nothing): the hub
                // keeps that answer under the old key, so the owner's retry
                // is a fresh attempt. After transport failures (it may have
                // gone through) the same key keeps it at most once.
                // (Whether it was refused or ran out of tries is recorded,
                // not inferred: the eighth try can be a refusal.)
                if !retryable && entry.exhausted != true { entry.keyRound = (entry.keyRound ?? 0) + 1 }
                entry.exhausted = nil
                entry.state = .queued
                entry.attempts = 0
                if entry.pairing == nil { entry.pairing = pairing }
            }
        }
    }

    public mutating func remove(_ id: String) {
        entries.removeAll { $0.action.id == id }
    }

    public func entry(_ id: String) -> Entry? {
        entries.first { $0.action.id == id }
    }

    /// Pending (not settled) entries for a card: the card shows "sending" or
    /// "queued" instead of offering the same action again.
    public func pending(forCard cardId: String) -> [Entry] {
        entries.filter { $0.action.target.cardId == cardId && !$0.state.isFinal }
    }

    private mutating func update(_ id: String, now: Date, _ change: (inout Entry) -> Void) {
        guard let index = entries.firstIndex(where: { $0.action.id == id }) else { return }
        change(&entries[index])
        entries[index].updatedAt = now
    }

    /// Only settled outcomes leave: a failure waits for the owner (the Watch
    /// or phone can still offer Try again), however many others settle.
    private mutating func trim() {
        let settled = entries.filter { entry in
            if case .failed = entry.state { return false }
            return entry.state.isFinal
        }
        guard settled.count > Self.historyMax else { return }
        let drop = Set(settled.sorted { $0.updatedAt < $1.updatedAt }.prefix(settled.count - Self.historyMax).map(\.id))
        entries.removeAll { drop.contains($0.id) }
    }

    // MARK: Persistence

    public func encoded() -> Data? { try? JSONEncoder().encode(self) }

    public static func decode(_ data: Data?) -> SupervisorActionOutbox {
        guard let data, let outbox = try? JSONDecoder().decode(SupervisorActionOutbox.self, from: data) else { return SupervisorActionOutbox() }
        return outbox
    }
}
