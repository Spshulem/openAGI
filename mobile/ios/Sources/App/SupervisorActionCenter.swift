import Foundation
import Network
import Observation
import SupervisorChannelsKit

/// Sends confirmed owner actions from this iPhone, its notifications and the
/// paired Apple Watch through the hub's one API: card actions to
/// `POST /fleet/api/cards/:id/act` with the action's idempotency key and the
/// decision the owner saw; Supervisor chat messages to the shared Supervisor
/// conversation's durable queue with the same id as their turn id.
///
/// Actions wait in an outbox on disk until the hub answers. Offline they stay
/// "queued", and they are sent when the hub is reachable again, still under
/// their original key, so the hub acts at most once. Nothing is reported as
/// sent before the hub says so.
@MainActor
@Observable
final class SupervisorActionCenter {
    static let shared = SupervisorActionCenter()

    private(set) var outbox: SupervisorActionOutbox
    /// Every state change, for the Watch bridge and notifications.
    @ObservationIgnored var onChange: (@MainActor (SupervisorDeviceAction, SupervisorActionState) -> Void)?

    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let storeKey = "supervisor.actionOutbox.v1"
    @ObservationIgnored private var draining = false
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    // A Watch action usually arrives with this app in the background. These
    // ask iOS for the time to finish a send and to make the first retry; if
    // the time runs out the action stays queued and goes on the next contact.
    @ObservationIgnored private let sendTime = BackgroundTaskGuard(name: "supervisor-action-send")
    @ObservationIgnored private let retryTime = BackgroundTaskGuard(name: "supervisor-action-retry")
    @ObservationIgnored var clientFactory: () -> DaemonClient? = SupervisorActionCenter.storedPairing
    /// What sends once the app's client is released: the stored pairing, if
    /// it is another one (see `release`).
    @ObservationIgnored var fallbackFactory: () -> DaemonClient? = SupervisorActionCenter.storedPairing
    @ObservationIgnored private var appClient: DaemonClient?

    nonisolated static func storedPairing() -> DaemonClient? {
        Credentials.load().map { DaemonClient(server: $0.server, nodeID: $0.nodeID, token: $0.token) }
    }

    /// The app's client for its pairing: actions (here, from notifications,
    /// from the Watch) go out through it while it is the app's pairing.
    func use(_ client: DaemonClient) {
        appClient = client
        clientFactory = { [weak self] in self?.appClient }
        // Actions waiting for this pairing (switching back to it, say) go
        // now, not on the next network change or foreground.
        drain()
    }

    /// The owner disconnected or left this pairing: nothing more goes out
    /// through it, even if the hub comes back into reach. Its credentials can
    /// still be stored for a moment (disconnecting clears them after asking
    /// the hub to revoke them), so the stored pairing is used only if it is
    /// another one, until `use` makes a pairing the app's again.
    func release(_ client: DaemonClient) {
        guard appClient?.pairingID == client.pairingID else { return }
        appClient = nil
        let released = client.pairingID
        let fallback = fallbackFactory
        clientFactory = { fallback().flatMap { $0.pairingID == released ? nil : $0 } }
        retryTask?.cancel()
        retryTask = nil
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        var restored = SupervisorActionOutbox.decode(defaults.data(forKey: "supervisor.actionOutbox.v1"))
        // A send cut off by the app being killed may have reached OpenAGI:
        // unconfirmed, never resent on its own (see `send`).
        restored.recoverInterrupted { _ in false }
        self.outbox = restored
    }

    /// Watch for the network coming back so queued actions go out.
    func start() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        // @Sendable: called on the monitor's queue, not the main actor.
        monitor.pathUpdateHandler = { @Sendable [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in self?.drain() }
        }
        monitor.start(queue: DispatchQueue(label: "openagi.action-center.path"))
        pathMonitor = monitor
        drain()
    }

    /// Queue a confirmed action and try to send it now. Returns false when
    /// the same action (same id) is already queued.
    @discardableResult
    func submit(_ action: SupervisorDeviceAction, fromWatch: Bool = false) -> Bool {
        // Bound to the pairing it was confirmed under: after switching to
        // another server (or the on-phone agent) it waits and is never sent
        // to the wrong Supervisor. A Watch action carries the pairing the
        // Watch was shown; it is never re-bound to whatever is current now.
        let current = clientFactory()?.pairingID
        let pairing = fromWatch ? action.pairing : (action.pairing ?? current)
        let added = outbox.enqueue(action, pairing: pairing)
        save()
        if added {
            onChange?(action, .queued)
            if pairing == nil {
                // No pairing: nothing can send it. The owner can try again
                // once paired (that retry sends it through that pairing).
                report(action, .failed(fromWatch
                    ? "the Watch hadn't been shown which OpenAGI this goes to; nothing was sent"
                    : "this iPhone is not paired with OpenAGI", retryable: false))
            } else if let current, pairing != current {
                report(action, .failed("confirmed for another OpenAGI than this iPhone uses now; it waits until that pairing is back", retryable: true))
            }
        }
        drain()
        return added
    }

    func state(of id: String) -> SupervisorActionState? { outbox.entry(id)?.state }

    /// The owner's "Try again" (same key). An action that never had a
    /// pairing (confirmed while unpaired) is bound to the current one now.
    func retry(_ id: String) {
        outbox.retry(id, pairing: clientFactory()?.pairingID)
        save()
        if let entry = outbox.entry(id) { onChange?(entry.action, entry.state) }
        drain()
    }

    /// Sends queued actions one at a time, oldest first, each only through
    /// the pairing it was confirmed for.
    func drain() {
        guard !draining, let client = clientFactory(), outbox.nextToSend(pairing: client.pairingID) != nil else { return }
        draining = true
        sendTime.begin(onExpire: {})
        Task { @MainActor in
            defer {
                draining = false
                sendTime.end()
                // The pairing changed mid-queue: what waits for the new one
                // goes now that this run is done.
                if clientFactory()?.pairingID != client.pairingID { drain() }
            }
            // Rechecked before every send: if the owner disconnected or
            // switched pairings while one was in flight, the rest wait.
            while clientFactory()?.pairingID == client.pairingID {
                guard let entry = outbox.nextToSend(pairing: client.pairingID) else { break }
                outbox.markSending(entry.id)
                save()
                onChange?(entry.action, .sending)
                let state = await send(entry.action, keyRound: entry.keyRound ?? 0, client: client)
                report(entry.action, state)
                if case .failed(_, true) = state {
                    scheduleRetry(after: entry.attempts)
                    break
                }
            }
        }
    }

    private func send(_ action: SupervisorDeviceAction, keyRound: Int, client: DaemonClient) async -> SupervisorActionState {
        switch action.kind {
        case .card, .items:
            return await client.actOnCard(action, keyRound: keyRound)
        case let .chat(text):
            // The shared Supervisor conversation's queue: the same
            // conversation as typed text, and the action id as the turn id,
            // so a relayed copy is one message. Like a card action, a send
            // that may have reached it is never resent on its own (the queue
            // forgets removals after a day or past its limit, so a late
            // resend could run a message removed elsewhere). The owner's Try
            // again after the hub refused it (it ran nothing) is a new
            // message: a new round, a new turn id.
            do {
                let reply = try await client.enqueueQueuedMessage(thread: .supervisor, text: text, requestId: Self.turnID(action.id, round: keyRound))
                // A reply that does not name this message proves nothing.
                guard reply.acknowledged else { return .unconfirmed(Self.chatMayHaveReachedText) }
                return SupervisorActionResult.queued(duplicate: reply.duplicate, outcome: reply.outcome)
            } catch let refused as HubQueueRefused {
                return .failed(refused.displayMessage, retryable: false)
            } catch {
                if DaemonClient.neverSent(error) { return SupervisorActionResult.transportFailure(DaemonClient.connectionProblem(error)) }
                return .unconfirmed(Self.chatMayHaveReachedText)
            }
        }
    }

    static let chatMayHaveReachedText = "It may have reached the Supervisor before the connection went. Not resent: check the Supervisor chat before sending it again."

    /// The hub's turn ids are `[A-Za-z0-9_-]{8,128}`. Round 0 is the action
    /// id itself; each later round (`keyRound`) is a different turn.
    static func turnID(_ actionID: String, round: Int = 0) -> String {
        let suffix = round > 0 ? "-r\(round)" : ""
        let base = actionID.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "-" }
        return String(base.prefix(128 - suffix.count)) + suffix
    }

    private func report(_ action: SupervisorDeviceAction, _ state: SupervisorActionState) {
        outbox.apply(action.id, state: state)
        save()
        onChange?(action, outbox.entry(action.id)?.state ?? state)
    }

    private func scheduleRetry(after attempts: Int) {
        retryTask?.cancel()
        retryTime.end()
        let seconds = min(300, 15 * (1 << min(attempts, 4)))
        retryTime.begin(onExpire: {})
        retryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self else { return }
            self.drain()
            self.retryTime.end()
        }
    }

    private func save() {
        if let data = outbox.encoded() { defaults.set(data, forKey: storeKey) }
    }
}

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
            quickReplies: card.canReply && items.isEmpty ? quickReplies(card, excluding: choices) : nil)
    }

    /// The card's suggested replies as one-tap Watch replies: cards where an
    /// agent waits for an answer usually offer only "Reply", so these are the
    /// quick actions. Short ones only, none repeating a choice, at most three.
    static func quickReplies(_ card: SupervisorCard, excluding choices: [SupervisorWatchCard.Choice]) -> [String]? {
        let taken = Set(choices.map { $0.label.lowercased() })
        var seen = Set<String>()
        let replies = card.suggestedReplies
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && $0.count <= 80 && !taken.contains($0.lowercased()) && seen.insert($0).inserted }
        return replies.isEmpty ? nil : Array(replies.prefix(3))
    }
}
