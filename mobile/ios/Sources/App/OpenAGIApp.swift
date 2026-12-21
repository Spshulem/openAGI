import BackgroundTasks
import SwiftUI

@main
struct OpenAGIApp: App {
    nonisolated static let refreshTaskIdentifier = "sh.openagi.refresh"

    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    @State private var session = AppSession.shared
    @State private var pendingPairing: PairingPayload?
    @Environment(\.scenePhase) private var scenePhase

    init() {
        #if DEBUG
        if UITestProtocol.isEnabled { UITestProtocol.divertConsoleOutput() }
        #endif
        Self.registerBackgroundRefresh()
    }

    var body: some Scene {
        WindowGroup {
            Group {
                #if DEBUG
                if UITestProtocol.isEnabled {
                    UITestRoot()
                } else if ProcessInfo.processInfo.arguments.contains("--mobile-recovery-acceptance") {
                    MobileRecoveryAcceptanceView()
                } else if ProcessInfo.processInfo.arguments.contains("--local-agent-acceptance") {
                    LocalAgentAcceptanceView()
                } else {
                    sessionContent
                }
                #else
                sessionContent
                #endif
            }
            .modifier(AppAppearanceModifier())
            .environment(session)
            .onOpenURL { url in
                #if DEBUG
                if UITestProtocol.isEnabled || Self.isDeviceAcceptance { return }
                #endif
                if WebSignIn.handleCallback(url) { return }
                // The Live Activity's tap target.
                if url.scheme == "openagi", url.host == "supervisor" {
                    PushRouter.shared.openSupervisor(questionID: SupervisorLink.questionID(in: url), threadKey: SupervisorLink.threadKey(in: url))
                    return
                }
                guard let payload = PairingPayload(url: url) else { return }
                pendingPairing = payload
                if session.phase == .welcome { session.chooseServer() }
            }
            .onChange(of: scenePhase) { _, newPhase in
                #if DEBUG
                if UITestProtocol.isEnabled || Self.isDeviceAcceptance { return }
                #endif
                switch newPhase {
                case .active:
                    refreshNow()
                case .background:
                    Self.scheduleBackgroundRefresh()
                default:
                    break
                }
            }
        }
    }

    private static var isDeviceAcceptance: Bool {
        ProcessInfo.processInfo.arguments.contains("--local-agent-acceptance") ||
        ProcessInfo.processInfo.arguments.contains("--mobile-recovery-acceptance")
    }

    @ViewBuilder
    private var sessionContent: some View {
        switch session.phase {
        case .welcome:
            WelcomeView()
        case .phoneSetup:
            PhoneSetupView()
        case .phoneStarting:
            PhoneStartingView(failure: nil)
                .task { await session.startPhone() }
        case .phoneFailed(let message):
            PhoneStartingView(failure: message)
        case .pairing:
            // `.id` forces a fresh PairingView (and fresh @State) whenever a
            // new deep link arrives; SwiftUI would otherwise keep the
            // already-appeared view's state and ignore a later prefill.
            PairingView(
                prefillServer: pendingPairing?.serverURL ?? session.pairingServer,
                prefillCode: pendingPairing?.code,
                onCancel: { session.goBack() },
                onPaired: {
                    // Spent. Left set, it would reach RootTabView as an
                    // "incoming" link and immediately ask to switch away
                    // from the pairing it just made.
                    pendingPairing = nil
                    session.paired()
                }
            )
            .id(PairingViewKey(link: pendingPairing, discovered: session.pairingServer))
        case .ready(let credentials):
            RootTabView(
                credentials: credentials,
                initialTab: session.initialTab,
                incomingPairing: pendingPairing,
                onDismissIncomingPairing: { pendingPairing = nil },
                onRevoked: { session.revoked() }
            )
            // A different daemon is a different model, stream and cache.
            .id(credentials.server.absoluteString + credentials.nodeID)
        }
    }

    private func refreshNow() {
        guard case .ready(let credentials) = session.phase else { return }
        // iOS drops the model bridge's socket while the app is suspended.
        if credentials.isEmbedded {
            Task {
                await PhoneAgent.connectModel()
                await PhoneAgent.refreshDigests(credentials)
            }
        }
        let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
        // RootTabView refreshes through its AppModel so the visible tabs
        // observe the result, rather than only updating the on-disk snapshot.
        // Keep the offline copy of the Mac agent fresh (throttled).
        if !credentials.isEmbedded { Task { await OfflineCopy.shared.sync(from: client) } }
        Task { await PushRegistrar.shared.sync() }
        Task { await SupervisorAnswerSender.clearClosedAlerts(client: client) }
    }

    // MARK: - Background refresh

    // BackgroundTasks invokes both the launch handler (when `using: nil`) and
    // `task.expirationHandler` on a private background serial queue. Keep
    // registration, scheduling, launch handling, and expiration `nonisolated`
    // so Swift 6 never inherits `@MainActor` from `OpenAGIApp: App` and traps
    // on `_dispatch_assert_queue_fail` during background wakes.
    @discardableResult
    nonisolated static func registerBackgroundRefresh() -> Bool {
        registerBackgroundRefresh(
            register: { identifier, queue, handler in
                BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: queue) { task in
                    guard let appRefreshTask = task as? BGAppRefreshTask else {
                        task.setTaskCompleted(success: false)
                        return
                    }
                    handler(appRefreshTask)
                }
            },
            handle: { Self.handleBackgroundRefresh($0) }
        )
    }

    @discardableResult
    nonisolated static func registerBackgroundRefresh(
        register: (String, DispatchQueue?, @escaping @Sendable (any BackgroundRefreshTask) -> Void) -> Bool,
        handle: @escaping @Sendable (any BackgroundRefreshTask) -> Void = { Self.handleBackgroundRefresh($0) }
    ) -> Bool {
        register(refreshTaskIdentifier, nil) { @Sendable task in
            handle(task)
        }
    }

    nonisolated static func scheduleBackgroundRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: refreshTaskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    // Reschedules itself immediately: the system only wakes this once per
    // request, so a completed (or failed, or expired) run must ask for the
    // next one right away or the phone stops getting background refreshes.
    nonisolated static func handleBackgroundRefresh(
        _ task: any BackgroundRefreshTask,
        reschedule: @escaping @Sendable () -> Void = { scheduleBackgroundRefresh() },
        work: @escaping @Sendable () async -> Bool = { await runBackgroundRefresh() }
    ) {
        reschedule()

        let boxedTask = UncheckedSendableBox(value: task)
        let completion = BackgroundRefreshCompletion { success in
            boxedTask.value.setTaskCompleted(success: success)
        }
        let refreshTask = Task {
            guard !Task.isCancelled else { completion.finish(success: false); return }
            let success = await work()
            guard !Task.isCancelled else { completion.finish(success: false); return }
            completion.finish(success: success)
        }
        task.expirationHandler = {
            refreshTask.cancel()
            completion.finish(success: false)
        }
    }

    private static func runBackgroundRefresh() async -> Bool {
        // Phone-only mode: the daemon must be up before anything can
        // refresh from it, and its due cron jobs run while it is.
        let credentials = AppMode.current == .onPhone
            ? try? await PhoneAgent.bringUp()
            : Credentials.load()
        guard !Task.isCancelled, let credentials else { return false }
        let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
        let outcome = await RefreshCoordinator(client: client).refresh()
        guard !Task.isCancelled else { return false }
        if credentials.isEmbedded {
            await DailyDigestNotifier.refresh(client: client)
        } else {
            switch outcome {
            case .updated, .unchanged: await OfflineCopy.shared.sync(from: client)
            default: break
            }
        }
        guard !Task.isCancelled else { return false }
        // A push registration that failed earlier retries here too.
        await PushRegistrar.shared.sync()
        guard !Task.isCancelled else { return false }
        switch outcome {
        case .updated, .unchanged:
            return true
        case .unauthorized, .offline, .mainUnavailable:
            return false
        }
    }
}

// Seam over BGTask / BGAppRefreshTask (whose initializer is unavailable in
// unit tests) so registration, launch handling, and expiration can be verified
// on a real background queue under Swift 6 strict concurrency.
protocol BackgroundRefreshTask: AnyObject {
    var expirationHandler: (() -> Void)? { get set }
    func setTaskCompleted(success: Bool)
}

extension BGAppRefreshTask: BackgroundRefreshTask {}

// Expiration and the async work can race. Report completion once, including
// immediately on expiration rather than after a cancelled network call exits.
final class BackgroundRefreshCompletion: @unchecked Sendable {
    private let lock = NSLock()
    private var completion: (@Sendable (Bool) -> Void)?

    init(_ completion: @escaping @Sendable (Bool) -> Void) { self.completion = completion }

    func finish(success: Bool) {
        let callback = lock.withLock {
            defer { completion = nil }
            return completion
        }
        callback?(success)
    }
}

// Identity for the pairing screen: a new deep link or a newly selected
// discovered server must rebuild it so the prefill is applied.
private struct PairingViewKey: Hashable {
    let link: PairingPayload?
    let discovered: URL?
}
