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
    /// Per pairing: does that OpenAGI keep one card action per key? Learned
    /// once from its capabilities and kept on disk.
    @ObservationIgnored private var guardsByPairing: [String: Bool] = [:]
    @ObservationIgnored var clientFactory: () -> DaemonClient? = SupervisorActionCenter.storedPairing
    /// What sends once the app's client is released: the stored pairing, if
    /// any (none after the owner disconnects).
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
    }

    /// The owner disconnected or left this pairing: nothing more goes out
    /// through its client, even if the hub comes back into reach.
    func release(_ client: DaemonClient) {
        guard appClient?.pairingID == client.pairingID else { return }
        appClient = nil
        clientFactory = fallbackFactory
        retryTask?.cancel()
        retryTask = nil
    }

    /// The hub keeps a card action's idempotency key for 48 hours
    /// (`src/fleet/act-idempotency.js`). After that a resend is no longer
    /// recognized as the same action, so none goes out on its own (margin
    /// for clock differences).
    static let replayWindow: TimeInterval = 46 * 60 * 60

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        var restored = SupervisorActionOutbox.decode(defaults.data(forKey: "supervisor.actionOutbox.v1"))
        let guards = defaults.dictionary(forKey: "supervisor.cardActGuards") as? [String: Bool] ?? [:]
        // A send cut off by the app being killed goes again under its key, but
        // only where that cannot run it twice: a chat message (the hub's queue
        // keeps one per turn id) or a card action on an OpenAGI known to keep
        // one per key. Otherwise it may have gone through: unconfirmed.
        restored.recoverInterrupted { entry in
            if case .chat = entry.action.kind { return true }
            return entry.pairing.flatMap { guards[$0] } == true
        }
        self.outbox = restored
        self.guardsByPairing = guards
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
        // Its key may be past the hub's window by now: then not resent.
        expireStaleReplays()
        save()
        if let entry = outbox.entry(id) { onChange?(entry.action, entry.state) }
        drain()
    }

    /// Sends queued actions one at a time, oldest first, each only through
    /// the pairing it was confirmed for.
    func drain() {
        expireStaleReplays()
        guard !draining, let client = clientFactory(), outbox.nextToSend(pairing: client.pairingID) != nil else { return }
        draining = true
        sendTime.begin(onExpire: {})
        Task { @MainActor in
            defer {
                draining = false
                sendTime.end()
            }
            // Rechecked before every send: if the owner disconnected or
            // switched pairings while one was in flight, the rest wait.
            while clientFactory()?.pairingID == client.pairingID {
                expireStaleReplays()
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
            let deduplicated = await cardActGuards(client)
            return await client.actOnCard(action, keyRound: keyRound, deduplicated: deduplicated)
        case let .chat(text):
            // The shared Supervisor conversation's queue: the same
            // conversation as typed text, and the action id as the turn id,
            // so a resend is one message. The owner's Try again after the hub
            // refused it (it ran nothing) is a new message: a new round, a new
            // turn id. The same id would only get the same refusal back.
            do {
                let reply = try await client.enqueueQueuedMessage(thread: .supervisor, text: text, requestId: Self.turnID(action.id, round: keyRound))
                // A reply that does not name this message proves nothing: not
                // settled, retried under the same turn id (the queue keeps one).
                guard reply.acknowledged else {
                    return SupervisorActionResult.transportFailure("OpenAGI's answer didn't confirm it got the message")
                }
                return SupervisorActionResult.queued(duplicate: reply.duplicate, outcome: reply.outcome)
            } catch let refused as HubQueueRefused {
                return .failed(refused.displayMessage, retryable: false)
            } catch {
                return SupervisorActionResult.transportFailure(DaemonClient.connectionProblem(error))
            }
        }
    }

    /// Unknown (not read yet, hub unreachable) counts as no: then only a
    /// failure that proves nothing was sent is retried automatically.
    private func cardActGuards(_ client: DaemonClient) async -> Bool {
        let pairing = client.pairingID
        if let known = guardsByPairing[pairing] { return known }
        guard let read = await client.cardActGuards() else { return false }
        guardsByPairing[pairing] = read
        defaults.set(guardsByPairing, forKey: "supervisor.cardActGuards")
        return read
    }

    /// A card action first sent before the hub's key window: no resend on its
    /// own (the hub would no longer know it). Chat turn ids stay in history.
    private func expireStaleReplays() {
        let before = outbox
        outbox.expireReplays(window: Self.replayWindow) { entry in
            if case .chat = entry.action.kind { return false }
            return true
        }
        guard outbox != before else { return }
        save()
        for entry in outbox.entries where before.entry(entry.id)?.state != entry.state {
            onChange?(entry.action, entry.state)
        }
    }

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
            choices = actions
                .filter { !excludedOps.contains($0.op.lowercased()) && !$0.label.localizedCaseInsensitiveContains("admin") }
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
            canReply: card.canReply && items.isEmpty, risky: card.risky)
    }
}
