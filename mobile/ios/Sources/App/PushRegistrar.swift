import ActivityKit
import CryptoKit
import Foundation
import Security
import SupervisorChannelsKit
import UIKit
import UserNotifications

// Registers this phone for supervisor pushes (the spec's "PushRegistrar"):
//
//   1. after pairing, ask for notification permission and an APNs device
//      token, and listen for the Live Activity push-to-start token;
//   2. trade the tokens at the relay for a `pass` (the device token alone is
//      enough: alerts never wait on Live Activities), and keep it;
//   3. hand `pass` + this phone's push key to its own daemon.
//
// Step 2 reruns only when a token, the relay or the APNs environment
// changed, and the pass is saved the moment the relay returns it, so a
// failed step 3 retries without minting another relay channel. Step 3 runs on
// every sync (foreground, background refresh, token arrival): re-posting the
// same pass is idempotent daemon-side and repairs a daemon that lost its
// record. Nothing here ever blocks the app: push is an extra, not a gate.
@MainActor
final class PushRegistrar {
    static let shared = PushRegistrar()

    // The relay must call the APNs host matching the device token or every
    // send fails with BadDeviceToken. Which one the token is for comes from
    // aps-environment in the signing profile, not the build configuration.
    static let env = environment(profile: Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision")
        .flatMap { try? Data(contentsOf: $0) })

    // App Store builds carry no profile and are production. A profile is a
    // signed blob around a plist; only the plist is read.
    nonisolated static func environment(profile: Data?) -> String {
        guard let profile else {
            #if targetEnvironment(simulator)
            return "sandbox"
            #else
            return "production"
            #endif
        }
        guard let start = profile.range(of: Data("<?xml".utf8)),
              let end = profile.range(of: Data("</plist>".utf8), in: start.lowerBound..<profile.endIndex),
              let plist = try? PropertyListSerialization.propertyList(from: profile[start.lowerBound..<end.upperBound],
                                                                      format: nil) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any],
              let aps = entitlements["aps-environment"] as? String
        else { return "sandbox" }
        return aps == "production" ? "production" : "sandbox"
    }

    private enum Keys {
        static let deviceToken = "push.deviceToken"
        static let startToken = "push.startToken"
        static let activityToken = "push.activityToken"
        static let deviceEnvironment = "push.deviceEnvironment"
        static let startEnvironment = "push.startEnvironment"
        static let deviceTokenAt = "push.deviceTokenAt"
        static let syncError = "push.syncError"
        static let registrationError = "push.registrationError"
    }

    struct LocalStatus: Equatable {
        let hasDeviceToken: Bool
        let tokenReceivedAt: Date?
        let registrationError: String?
        let syncError: String?
        let environment: String
    }

    // A development install and TestFlight can share defaults. Never
    // register a cached token at the other APNs host while awaiting UIKit.
    private static func cachedDeviceToken(_ defaults: UserDefaults) -> String? {
        guard defaults.string(forKey: Keys.deviceEnvironment) == env,
              let token = defaults.string(forKey: Keys.deviceToken), !token.isEmpty else { return nil }
        return token
    }

    static func localStatus(defaults: UserDefaults = .standard) -> LocalStatus {
        LocalStatus(
            hasDeviceToken: cachedDeviceToken(defaults) != nil,
            tokenReceivedAt: cachedDeviceToken(defaults) == nil ? nil : defaults.object(forKey: Keys.deviceTokenAt) as? Date,
            registrationError: defaults.string(forKey: Keys.registrationError),
            syncError: defaults.string(forKey: Keys.syncError),
            environment: env
        )
    }

    static let alertsEnabledKey = "notifications.alertsEnabled"
    static let messagesEnabledKey = "notifications.messagesEnabled"
    static let approvalsEnabledKey = "notifications.approvalsEnabled"
    static let outcomesEnabledKey = "notifications.outcomesEnabled"
    static let activitiesEnabledKey = "notifications.activitiesEnabled"
    static let previewsKey = "notifications.previews"

    static func preferences(defaults: UserDefaults = .standard) -> (alerts: Bool, messages: Bool, approvals: Bool, outcomes: Bool, activities: Bool, previews: String) {
        let previews = defaults.string(forKey: previewsKey) == "private" ? "private" : "full"
        return (
            defaults.object(forKey: alertsEnabledKey) as? Bool ?? true,
            defaults.object(forKey: messagesEnabledKey) as? Bool ?? true,
            defaults.object(forKey: approvalsEnabledKey) as? Bool ?? true,
            defaults.object(forKey: outcomesEnabledKey) as? Bool ?? true,
            defaults.object(forKey: activitiesEnabledKey) as? Bool ?? true,
            previews
        )
    }

    enum Step: Equatable {
        case idle
        // Get a new pass, then retire `replacing` (best effort) and post.
        case register(replacing: String?)
        case post(pass: String)
    }

    private let defaults: UserDefaults
    private let session: URLSession
    private let savePass: (PushPassStore.Stored) -> Bool
    private let authorizationStatus: () async -> UNAuthorizationStatus
    private var startTokenTask: Task<Void, Never>?
    private var activityTask: Task<Void, Never>?
    // Order this process first saw each activity in; the newest one is kept.
    private var activityFirstSeen: [String: Int] = [:]
    private var syncTask: Task<Void, Never>?
    private var syncWaiters: Set<UUID> = []
    private var syncAgain = false
    // Bumped by forget(). A sync started under an older generation stops at
    // its next step instead of saving a pass or posting to the daemon.
    private var generation = 0
    // Pairings already forgotten. Credentials outlive forget() for a moment
    // (AppModel still revokes, then clears them); no sync may restart for
    // them in that window.
    private var forgottenNodeIDs: Set<String> = []

    init(defaults: UserDefaults = .standard, session: URLSession = .shared,
         savePass: @escaping (PushPassStore.Stored) -> Bool = PushPassStore.save,
         authorizationStatus: @escaping () async -> UNAuthorizationStatus = PushRegistrar.notificationAuthorization) {
        self.defaults = defaults
        self.session = session
        self.savePass = savePass
        self.authorizationStatus = authorizationStatus
    }

    // Called once a pairing exists (RootTabView appears). Safe to call again.
    func start() async {
        // Phone-only mode has no push service: nothing leaves the phone.
        guard let credentials = Credentials.load(), !credentials.isEmbedded else { return }
        // Not awaited: whatever the answer, the device token is asked for. A
        // Live Activity started by push needs no notification permission.
        // The answer changes `alerts`, so it is reported once given; the sync
        // below runs before the owner has tapped Allow.
        Self.requestNotificationAuthorization()
        UIApplication.shared.registerForRemoteNotifications()
        observeStartTokens()
        observeActivities()
        await sync()
    }

    func didRegister(deviceToken: Data) {
        defaults.set(Self.env, forKey: Keys.deviceEnvironment)
        defaults.set(deviceToken.hexString, forKey: Keys.deviceToken)
        defaults.set(Date(), forKey: Keys.deviceTokenAt)
        defaults.removeObject(forKey: Keys.registrationError)
        Task { await sync() }
    }

    // Keep this failure visible. Previously APNs could reject registration
    // (missing Push Notifications entitlement, wrong signing profile, or a
    // simulator/ad-hoc build) and the app silently looked connected forever.
    func didFailToRegister(error: Error) {
        let code = (error as NSError).code
        defaults.set("iOS registration error \(code)", forKey: Keys.registrationError)
    }

    private func didReceive(startToken: Data) {
        defaults.set(Self.env, forKey: Keys.startEnvironment)
        defaults.set(startToken.hexString, forKey: Keys.startToken)
        Task { await sync() }
    }

    private func observeStartTokens() {
        guard startTokenTask == nil else { return }
        startTokenTask = Task { [weak self] in
            for await token in Activity<SupervisorActivityAttributes>.pushToStartTokenUpdates {
                self?.didReceive(startToken: token)
            }
        }
    }

    // A token rotation or a daemon restart can leave two activities on the
    // lock screen. Only the newest one gets the channel's next update, so
    // every older one is ended.
    private func observeActivities() {
        guard activityTask == nil else { return }
        endOlderActivities()
        // Detached so the non-Sendable Activity never leaves this task; only
        // its id hops to the main actor.
        activityTask = Task.detached { [weak self] in
            for await activity in Activity<SupervisorActivityAttributes>.activityUpdates {
                let id = activity.id
                await self?.noteActivity(id: id)
            }
        }
    }

    private func noteActivity(id: String) {
        if activityFirstSeen[id] == nil { activityFirstSeen[id] = activityFirstSeen.count }
        endOlderActivities()
    }

    private func endOlderActivities() {
        let live = Activity<SupervisorActivityAttributes>.activities
            .filter { $0.activityState == .active || $0.activityState == .stale }
        let ending = Set(Self.activityIDsToEnd(current: live.map(\.id), firstSeen: activityFirstSeen,
                                               enabled: Self.preferences(defaults: defaults).activities))
        guard !ending.isEmpty else { return }
        Task { await Self.endActivities(ids: ending) }
    }

    // Nonisolated, so each Activity is fetched and ended in one isolation
    // domain and never sent across. nil ends every one.
    nonisolated private static func endActivities(ids: Set<String>?) async {
        for activity in Activity<SupervisorActivityAttributes>.activities where ids?.contains(activity.id) ?? true {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    // The retry entry point (foreground, background refresh, token arrival).
    // Overlapping calls fold into one follow-up run instead of racing two
    // relay registrations.
    func sync() async {
        guard !Task.isCancelled else { return }
        if Credentials.load()?.isEmbedded == true { return }
        // Dismiss locally even when the hub cannot receive the opt-out yet.
        if !Self.preferences(defaults: defaults).activities { await Self.endActivities(ids: nil) }
        if let running = syncTask, running.isCancelled {
            await running.value
            await sync()
            return
        }
        let requestID = UUID()
        syncWaiters.insert(requestID)
        let task: Task<Void, Never>
        if let running = syncTask {
            syncAgain = true
            task = running
        } else {
            task = Task { [weak self] in
                guard let self else { return }
                repeat {
                    self.syncAgain = false
                    await self.syncOnce()
                } while self.syncAgain && !Task.isCancelled
                self.syncTask = nil
                self.syncWaiters.removeAll()
            }
            syncTask = task
        }
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            Task { @MainActor [weak self] in self?.cancelSyncWaiter(requestID) }
        }
        syncWaiters.remove(requestID)
    }

    private func cancelSyncWaiter(_ id: UUID) {
        guard syncWaiters.remove(id) != nil, syncWaiters.isEmpty else { return }
        syncAgain = false
        syncTask?.cancel()
    }

    private func syncOnce() async {
        let started = generation
        guard !Task.isCancelled, let credentials = Credentials.load(), !forgottenNodeIDs.contains(credentials.nodeID) else { return }
        // Checked after every await: forget() may have run meanwhile.
        func stillCurrent() -> Bool {
            !Task.isCancelled && Self.isCurrent(started: started, now: generation, startedNodeID: credentials.nodeID,
                           currentNodeID: Credentials.load()?.nodeID, forgotten: forgottenNodeIDs)
        }
        let deviceToken = Self.cachedDeviceToken(defaults)
        // Live Activities switched off in Settings: register as alerts-only
        // rather than hand the relay a token that can start nothing.
        let preferences = Self.preferences(defaults: defaults)
        var startToken = preferences.activities && ActivityAuthorizationInfo().areActivitiesEnabled
            && defaults.string(forKey: Keys.startEnvironment) == Self.env ? defaults.string(forKey: Keys.startToken) : nil
        let stored = PushPassStore.load()
        // Don't churn passes on every foreground while broadcast is unavailable.
        if let retry = stored?.retryActivityAfter, retry > Date() { startToken = nil }
        let activityToken = preferences.activities ? defaults.string(forKey: Keys.activityToken) : nil
        let relay = PushRelayClient(session: session)
        let signature = deviceToken.map {
            Self.signature(deviceToken: $0, startToken: startToken, activityToken: activityToken, env: Self.env, relay: relay.base)
        }
        var current: PushPassStore.Stored
        var minted = false
        switch Self.step(paired: true, signature: signature, stored: stored, now: Date()) {
        case .idle:
            return
        case .post:
            guard let stored else { return }
            current = stored
        case let .register(replacing):
            // Do not overwrite an earlier retirement that still needs a retry.
            if let older = stored?.retire, older != replacing {
                do { try await relay.unregister(pass: older) } catch { return }
                guard stillCurrent() else { return }
            }
            guard let deviceToken, var signature else { return }
            let fresh: String
            let activityMode: String?
            var retryActivityAfter: Date?
            do {
                let registration = try await relay.registerForAlerts(deviceToken: deviceToken, startToken: startToken, activityToken: activityToken, env: Self.env)
                fresh = registration.pass
                activityMode = registration.activityMode
                if startToken != nil && !registration.activities {
                    startToken = nil
                    signature = Self.signature(deviceToken: deviceToken, startToken: nil, activityToken: activityToken, env: Self.env, relay: relay.base)
                    retryActivityAfter = Date().addingTimeInterval(3600)
                }
            } catch {
                if stillCurrent() { defaults.set("Could not register with the push relay.", forKey: Keys.syncError) }
                return
            }
            guard stillCurrent() else {
                // Forgotten while the relay answered: retire what it made.
                await Task { try? await relay.unregister(pass: fresh) }.value
                return
            }
            // The replaced pass waits until the daemon holds the new one.
            current = .init(pass: fresh, signature: signature, mintedAt: Date(), retire: replacing, activityMode: activityMode)
            current.retryActivityAfter = retryActivityAfter
            // Saved before the daemon step, so a failed POST retries with it.
            // Not durable means the next run mints yet another channel, so the
            // fresh one is retired and nothing is posted.
            guard savePass(current) else {
                defaults.set("Could not save push registration.", forKey: Keys.syncError)
                await Task { try? await relay.unregister(pass: fresh) }.value
                return
            }
            minted = true
        }

        // Re-read every sync: turning notification settings on later flips them.
        // `alerts` is the OS-level delivery permission. `questions` is the
        // independent Needs You preference; approvals and verified outcomes
        // must remain deliverable when only Needs You is muted.
        let alerts = Self.alertsAllowed(await authorizationStatus())
        guard stillCurrent() else { return }
        guard let key = try? PushKeyStore.loadOrCreate() else {
            defaults.set("Could not access the notification key.", forKey: Keys.syncError)
            return
        }
        let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token, session: session)
        // Activities on the lock screen now belong to the pass being retired;
        // taken before the daemon learns the new pass and can start another.
        if current.retire != nil, current.retiringActivityIDs == nil {
            // Persist the snapshot before the daemon can start a new activity.
            // A retry, including after relaunch, must never end that new one.
            current.retiringActivityIDs = Activity<SupervisorActivityAttributes>.activities.map(\.id)
            guard savePass(current) else { return }
        }
        let oldActivityIDs = Set(current.retiringActivityIDs ?? [])
        // A failure here is retried on the next sync with the same pass.
        guard let result = try? await client.registerPush(pass: current.pass, key: key.base64URLEncodedString(),
                                                         env: Self.env, activities: preferences.activities && (startToken != nil || activityToken != nil), alerts: alerts,
                                                         questions: preferences.alerts, messages: preferences.messages,
                                                         approvals: preferences.approvals, outcomes: preferences.outcomes,
                                                         previews: preferences.previews,
                                                         activityMode: preferences.activities ? current.activityMode : nil),
              stillCurrent()
        else {
            if stillCurrent() { defaults.set("The hub did not accept this phone’s registration.", forKey: Keys.syncError) }
            return
        }
        defaults.removeObject(forKey: Keys.syncError)

        if let retire = current.retire {
            // The daemon starts afresh on the new pass and the old channel is
            // about to go, so nothing else could end these.
            if !oldActivityIDs.isEmpty { await Self.endActivities(ids: oldActivityIDs) }
            do { try await relay.unregister(pass: retire) } catch { return }
            guard stillCurrent() else { return }
            current.retire = nil
            current.retiringActivityIDs = nil
            guard savePass(current) else { return }
        }
        if Self.shouldRenew(daemonSaysRenew: result.renew, justMinted: minted) {
            // Persisted as "too old", so the next run (now, or after a kill)
            // mints a fresh pass.
            current.mintedAt = nil
            guard savePass(current) else { return }
            syncAgain = true
        }
    }

    // Clear local push state before returning to credential revocation.
    // Network cleanup is best effort and must not delay that revocation.
    // Tokens are kept: they belong to the phone, not the pairing.
    func forget(client: DaemonClient, relay: PushRelayClient = PushRelayClient()) async {
        generation += 1
        if let nodeID = Credentials.load()?.nodeID { forgottenNodeIDs.insert(nodeID) }
        // Cancel and wait out an in-flight sync, so it cannot save a pass or
        // post to the daemon after the cleanup below.
        if let running = syncTask {
            running.cancel()
            await running.value
        }
        let stored = PushPassStore.load()
        PushPassStore.clear()
        PushKeyStore.clear()
        await Self.endActivities(ids: nil)
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
        // Capture only this pairing's client and passes. A later pairing is
        // independent even if the relay is unavailable until its timeout.
        Task {
            try? await client.unregisterPush()
            if let stored {
                try? await relay.unregister(pass: stored.pass)
                if let retire = stored.retire { try? await relay.unregister(pass: retire) }
            }
        }
    }

    // MARK: - Pure decisions (pinned by tests)

    // A pass is re-minted well inside the relay's 30-day expiry.
    nonisolated static let passMaxAge: TimeInterval = 7 * 24 * 60 * 60

    // `signature` is nil until there is a device token. A pass with no mint
    // date (saved before dates were kept, or marked for renewal) is too old.
    nonisolated static func step(paired: Bool, signature: String?, stored: PushPassStore.Stored?, now: Date) -> Step {
        guard paired, let signature else { return .idle }
        guard let stored else { return .register(replacing: nil) }
        guard stored.signature == signature,
              let mintedAt = stored.mintedAt, now.timeIntervalSince(mintedAt) < passMaxAge
        else { return .register(replacing: stored.pass) }
        return .post(pass: stored.pass)
    }

    // A pass minted this run cannot already be refused; asking again would
    // loop.
    nonisolated static func shouldRenew(daemonSaysRenew: Bool, justMinted: Bool) -> Bool {
        daemonSaysRenew && !justMinted
    }

    nonisolated static func alertsAllowed(_ status: UNAuthorizationStatus) -> Bool {
        switch status {
        case .authorized, .provisional, .ephemeral: return true
        default: return false
        }
    }

    // Completion-handler API: UserNotifications invokes this on a background
    // XPC queue, so keep it `nonisolated` + `@Sendable` under Swift 6.
    nonisolated static func requestNotificationAuthorization(
        request: (UNAuthorizationOptions, @escaping @Sendable (Bool, (any Error)?) -> Void) -> Void = { options, completion in
            UNUserNotificationCenter.current().requestAuthorization(options: options, completionHandler: completion)
        },
        onComplete: @escaping @Sendable () -> Void = {
            Task { @MainActor in await PushRegistrar.shared.sync() }
        }
    ) {
        request([.alert, .sound, .badge]) { @Sendable _, _ in
            onComplete()
        }
    }

    // Completion-handler API: only the Sendable status leaves the callback.
    nonisolated static func notificationAuthorization() async -> UNAuthorizationStatus {
        await withCheckedContinuation { (continuation: CheckedContinuation<UNAuthorizationStatus, Never>) in
            UNUserNotificationCenter.current().getNotificationSettings { settings in
                continuation.resume(returning: settings.authorizationStatus)
            }
        }
    }

    // Whether a sync that started under `started` may take its next step.
    nonisolated static func isCurrent(started: Int, now: Int, startedNodeID: String,
                                      currentNodeID: String?, forgotten: Set<String>) -> Bool {
        started == now && currentNodeID == startedNodeID && !forgotten.contains(startedNodeID)
    }

    // Keeps the newest: first seen latest in this process, and among ones
    // this process never saw start, the last the system lists.
    nonisolated static func activityIDsToEnd(current: [String], firstSeen: [String: Int], enabled: Bool = true) -> [String] {
        guard enabled else { return current }
        guard current.count > 1 else { return [] }
        let ranked = current.enumerated().map { index, id in (id: id, rank: (firstSeen[id] ?? -1, index)) }
        guard let newest = ranked.max(by: { $0.rank < $1.rank }) else { return [] }
        return current.filter { $0 != newest.id }
    }

    // Everything a relay registration depends on, hashed so the stored value
    // says nothing about the tokens.
    nonisolated static func signature(deviceToken: String, startToken: String?, activityToken: String? = nil, env: String, relay: URL) -> String {
        var parts = [deviceToken, startToken ?? "", env, relay.absoluteString]
        if let activityToken, !activityToken.isEmpty {
            parts.append(activityToken)
        }
        let joined = parts.joined(separator: "\n")
        return SHA256.hash(data: Data(joined.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - Local ActivityKit Sync & Per-Activity Push Token

    private static let activityTokenKey = "push.activityToken"
    private var lastLocalActivitySealHash: String?
    private var activityTokenTasks: [String: Task<Void, Never>] = [:]

    /// Starts, updates, or heals the local Supervisor Live Activity immediately
    /// from the app's live `FleetState`, and observes its per-activity push token
    /// for standard port-443 APNs updates.
    func syncLocalLiveActivity(from state: FleetState) async {
        guard Credentials.load()?.isEmbedded != true else { return }
        guard Self.preferences(defaults: defaults).activities else {
            await Self.endActivities(ids: nil)
            lastLocalActivitySealHash = nil
            return
        }
        let plaintext = SupervisorActivityPlaintext.from(fleetState: state)
        let total = plaintext.counts.you + plaintext.counts.blocked + plaintext.counts.working + plaintext.counts.waiting
        if total == 0 {
            await Self.endActivities(ids: nil)
            defaults.removeObject(forKey: Self.activityTokenKey)
            lastLocalActivitySealHash = nil
            return
        }
        guard let key = try? PushKeyStore.loadOrCreate(),
              let encoded = try? JSONEncoder().encode(plaintext),
              let sealed = try? PushEnvelope.seal(encoded, key: key, kind: .activity) else {
            return
        }
        let fingerprint = "\(plaintext.displayHeadline)|\(plaintext.countsLine)|\(plaintext.rows.map { "\($0.key):\($0.detailLine ?? "")" }.joined(separator: ","))|\(plaintext.observedAt ?? "")"
        let contentState = SupervisorActivityAttributes.ContentState(sealed: sealed)
        let content = ActivityContent(state: contentState, staleDate: Date().addingTimeInterval(30 * 60))

        let existing = Activity<SupervisorActivityAttributes>.activities
            .filter { $0.activityState == .active || $0.activityState == .stale }
        if let newest = existing.last {
            let newestID = newest.id
            if fingerprint != lastLocalActivitySealHash || newest.activityState == .stale {
                await Self.updateActivity(id: newestID, content: content)
                lastLocalActivitySealHash = fingerprint
            }
            observeActivityPushToken(id: newestID)
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        do {
            let started = try Activity<SupervisorActivityAttributes>.request(
                attributes: SupervisorActivityAttributes(slot: "fleet"),
                content: content,
                pushType: .token
            )
            lastLocalActivitySealHash = fingerprint
            observeActivityPushToken(id: started.id)
        } catch {
            // ActivityKit may refuse in background or when Live Activities are restricted.
        }
    }

    nonisolated private static func updateActivity(
        id: String,
        content: ActivityContent<SupervisorActivityAttributes.ContentState>
    ) async {
        guard let activity = Activity<SupervisorActivityAttributes>.activities.first(where: { $0.id == id }) else {
            return
        }
        await activity.update(content)
    }

    private func observeActivityPushToken(id: String) {
        guard activityTokenTasks[id] == nil else { return }
        activityTokenTasks[id] = Task { [weak self] in
            guard let activity = Activity<SupervisorActivityAttributes>.activities.first(where: { $0.id == id }) else {
                self?.clearActivityTokenTask(id: id)
                return
            }
            for await tokenData in activity.pushTokenUpdates {
                let hex = tokenData.hexString
                self?.didReceive(activityTokenHex: hex)
            }
            self?.clearActivityTokenTask(id: id)
        }
    }

    private func didReceive(activityTokenHex: String) {
        guard !activityTokenHex.isEmpty else { return }
        let prev = defaults.string(forKey: Keys.activityToken)
        guard prev != activityTokenHex else { return }
        defaults.set(activityTokenHex, forKey: Keys.activityToken)
        Task { await sync() }
    }

    private func clearActivityTokenTask(id: String) {
        activityTokenTasks.removeValue(forKey: id)
    }
}

extension SupervisorActivityPlaintext {
    /// Builds the same rich Live Activity plaintext on-device as `src/mobile-push.js`
    /// so opening or foregrounding the app immediately heals and updates the Live Activity.
    public static func from(fleetState state: FleetState, now: Date = Date()) -> SupervisorActivityPlaintext {
        let threads = state.snapshot?.threads ?? []
        var questionByThread: [String: FleetQuestion] = [:]
        for q in state.questions where q.needsYou {
            let keys = (q.threadKeys?.isEmpty == false) ? (q.threadKeys ?? []) : (q.threadKey.map { [$0] } ?? [])
            for tk in keys where questionByThread[tk] == nil {
                questionByThread[tk] = q
            }
        }
        var cardByThread: [String: SupervisorCard] = [:]
        for card in state.cards where card.needsYou {
            let keys = card.threadKeys.isEmpty ? (card.threadKey.map { [$0] } ?? []) : card.threadKeys
            for tk in keys where cardByThread[tk] == nil {
                cardByThread[tk] = card
            }
        }
        let unsafeQuickOpPattern = #"(?:merge|deploy|delete|remove|push|send_email|email|payment|charge|billing|transfer|submit|publish|prod)"#
        func safeQuickAction(for card: SupervisorCard?) -> (label: String, op: String, value: String)? {
            guard let card, !card.usesLiveMerge, !card.hasQuestionWalkthrough else { return nil }
            let rawActions = DecisionContract.ownsActions(card)
                ? DecisionContract.choices(for: card).filter { !$0.adminBypass }.map(\.action)
                : NeedsYouActions(card: card).decisions
            for action in rawActions {
                if action.destructive || action.needsCustomInput { continue }
                let op = action.op.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let label = action.label.trimmingCharacters(in: .whitespacesAndNewlines)
                let val = (action.value ?? action.label).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !op.isEmpty, !label.isEmpty, label.count <= 20 else { continue }
                if op == "merge" || op == "admin_merge" || op == "answer_items" || op == "open_chat" { continue }
                let combined = "\(op) \(label) \(val)"
                if combined.range(of: unsafeQuickOpPattern, options: [.regularExpression, .caseInsensitive]) != nil {
                    continue
                }
                if ["dismiss", "defer", "later", "nudge", "retry", "fix_ci", "primary", "answer"].contains(op) {
                    return (label, op, val)
                }
            }
            return nil
        }

        var counts = Counts()
        var rows: [Row] = []
        var seen = Set<String>()
        for thread in threads {
            guard seen.insert(thread.key).inserted else { continue }
            let rawState = (thread.state ?? thread.agentStatus ?? "").lowercased()
            let rawWatchGroup = thread.watch?.group?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let group: String
            if let rawWatchGroup, !rawWatchGroup.isEmpty {
                switch rawWatchGroup {
                case "you", "blocked", "working", "waiting":
                    group = rawWatchGroup
                case "push", "quiet":
                    continue
                default:
                    guard let fallback = fallbackActivityGroup(rawState: rawState, hasQuestion: questionByThread[thread.key] != nil, hasBlockers: !thread.blockers.isEmpty) else { continue }
                    group = fallback
                }
            } else {
                guard let fallback = fallbackActivityGroup(rawState: rawState, hasQuestion: questionByThread[thread.key] != nil, hasBlockers: !thread.blockers.isEmpty) else { continue }
                group = fallback
            }
            switch group {
            case "you": counts.you += 1
            case "blocked": counts.blocked += 1
            case "working": counts.working += 1
            default:
                counts.waiting += 1
                if rawState == "waiting-ci" || thread.pr?.ci?.state?.lowercased() == "pending" {
                    counts.ci += 1
                }
            }
            let title = (thread.title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? thread.key
            let rawProject = (thread.project ?? thread.repo ?? thread.workspace ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "# "))
            let project = rawProject.isEmpty ? nil : String((rawProject.split(separator: "/").last.map(String.init) ?? rawProject).prefix(32))
            let q = questionByThread[thread.key]
            let card = cardByThread[thread.key]
            let step: String?
            if group == "you" {
                let candidate = SupervisorActivityPlaintext.Row.meaningfulDetail(card?.decisionHeadline)
                    ?? SupervisorActivityPlaintext.Row.meaningfulDetail(q?.decisionHeadline)
                    ?? SupervisorActivityPlaintext.Row.meaningfulDetail(card?.summary)
                    ?? SupervisorActivityPlaintext.Row.meaningfulDetail(q?.title)
                    ?? SupervisorActivityPlaintext.Row.meaningfulDetail(thread.watch?.waitingOn)
                    ?? thread.pr?.ref
                step = candidate.map { String($0.prefix(90)) }
            } else if group == "working" {
                let candidate = thread.lastTool.map { "Tool: \($0)" } ?? thread.pr?.title ?? thread.branch ?? thread.reason
                step = candidate.map { String($0.prefix(90)) } ?? "Working"
            } else if group == "blocked" {
                step = (thread.reason ?? thread.blockers.first ?? SupervisorActivityPlaintext.Row.meaningfulDetail(thread.watch?.waitingOn)).map { String($0.prefix(90)) }
            } else if let prRef = thread.pr?.ref, !prRef.isEmpty {
                let failing = thread.pr?.ci?.failing.count ?? 0
                let pending = thread.pr?.ci?.pending.count ?? 0
                if failing > 0 {
                    step = "\(prRef) · \(failing) failing"
                } else if pending > 0 {
                    step = "\(prRef) · \(pending) pending"
                } else if let ciState = thread.pr?.ci?.state?.lowercased(), !ciState.isEmpty {
                    step = "\(prRef) · CI \(ciState)"
                } else {
                    step = "Waiting on \(prRef)"
                }
            } else {
                step = (SupervisorActivityPlaintext.Row.meaningfulDetail(thread.watch?.waitingOn) ?? thread.reason).map { String($0.prefix(90)) }
            }
            let quick = group == "you" ? safeQuickAction(for: card) : nil
            let sinceDate = thread.watch?.since ?? thread.runningSince ?? thread.lastActivityAt
            rows.append(Row(
                key: thread.key,
                title: String(title.prefix(80)),
                group: group,
                waitingOn: step,
                since: sinceDate.map { CachedISO8601Parser.format($0) },
                project: project,
                step: step,
                harness: thread.kind,
                questionId: group == "you" ? (q?.id ?? card?.questionId) : nil,
                progressDone: nil,
                progressTotal: nil,
                cardId: group == "you" ? card?.id : nil,
                primaryLabel: quick?.label,
                primaryOp: quick?.op,
                primaryValue: quick?.value,
                canQuickAct: quick != nil ? true : nil
            ))
        }
        let order: [String: Int] = ["you": 0, "blocked": 1, "working": 2, "waiting": 3]
        rows.sort { a, b in
            let oa = order[a.group] ?? 9
            let ob = order[b.group] ?? 9
            if oa != ob { return oa < ob }
            return (a.sinceDate ?? .distantPast) > (b.sinceDate ?? .distantPast)
        }
        let topRows = Array(rows.prefix(3))
        let lead = topRows.first
        let headline: String
        if counts.you > 0 {
            headline = "Needs you"
        } else if counts.blocked > 0 {
            headline = "Blocked"
        } else if counts.working > 0 {
            headline = "Working"
        } else if counts.waiting > 0 {
            headline = "Waiting"
        } else {
            headline = "Agent sessions"
        }
        let observed = state.snapshot?.at ?? state.lastTickAt
        return SupervisorActivityPlaintext(
            at: CachedISO8601Parser.format(now),
            counts: counts,
            rows: topRows,
            observedAt: observed.map { CachedISO8601Parser.format($0) },
            partial: state.lastErrorText != nil,
            headline: String(headline.prefix(56)),
            topQuestionId: lead?.questionId,
            topThreadKey: lead?.key
        )
    }

    private static func fallbackActivityGroup(rawState: String, hasQuestion: Bool, hasBlockers: Bool) -> String? {
        if rawState == "excluded" { return nil }
        if hasQuestion || rawState == "needs-input" || rawState == "waiting-user" || rawState == "needs-human" || rawState == "ready-needs-human" {
            return "you"
        }
        if rawState == "infra-blocked" || rawState == "blocked" || rawState == "error" || rawState == "failed" || hasBlockers {
            return "blocked"
        }
        if rawState == "running" || rawState == "working" || rawState == "busy" {
            return "working"
        }
        if rawState.hasPrefix("waiting") || rawState == "review" {
            return "waiting"
        }
        return nil
    }
}

// The current relay pass and the registration it came from, in the keychain
// (it lets anyone holding it push to this phone through the relay). App-only:
// the extensions never need it.
enum PushPassStore {
    struct Stored: Codable, Equatable, Sendable {
        var pass: String
        var signature: String
        var mintedAt: Date?
        // The pass this one replaced, unregistered at the relay once the
        // daemon holds the new one.
        var retire: String?
        var retryActivityAfter: Date?
        var retiringActivityIDs: [String]?
        var activityMode: String?

        init(pass: String, signature: String, mintedAt: Date? = nil, retire: String? = nil,
             retiringActivityIDs: [String]? = nil, activityMode: String? = nil) {
            self.pass = pass
            self.signature = signature
            self.mintedAt = mintedAt
            self.retire = retire
            self.retiringActivityIDs = retiringActivityIDs
            self.activityMode = activityMode
        }
    }

    private static let service = "sh.openagi.mobile.pushpass"
    private static let account = "primary"

    static func load() -> Stored? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(Stored.self, from: data)
    }

    // Updated in place, so a failed write never loses the pass already stored.
    @discardableResult
    static func save(_ stored: Stored) -> Bool {
        guard let data = try? JSONEncoder().encode(stored) else { return false }
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let updated = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        guard updated == errSecItemNotFound else { return updated == errSecSuccess }
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    static func clear() {
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ] as CFDictionary)
    }
}
