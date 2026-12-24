import Foundation
import Observation

// What the app is showing at the top level, and the moves between them.
//
// Onboarding is phone-first, in two phases: a new person starts with the
// agent running on this iPhone (no Mac, no account), and can connect it to
// a server later from Settings. Pairing with a Mac straight away stays one
// tap away for people who already run one.
@MainActor
@Observable
final class AppSession {
    static let shared = AppSession()

    enum Phase: Equatable {
        case welcome
        case phoneSetup
        case pairing
        case phoneStarting
        case phoneFailed(String)
        case ready(Credentials)
    }

    private(set) var phase: Phase
    private(set) var mode: AppMode?
    private(set) var setupError: String?
    private(set) var pairingServer: URL?
    // The tab a freshly set-up agent opens on. Default to the unified OpenAGI
    // Supervisor Workspace for real usage while keeping UI tests on Today.
    private(set) var initialTab: AppTab = ProcessInfo.processInfo.arguments.contains("--ui-testing") ? .today : .chat
    @ObservationIgnored private var onboardingSource: AppModel?

    init(queue: OutboundQueue = OutboundQueue(), parkedQueue: OutboundQueue = .parkedForServer()) {
        let credentials = Credentials.load()
        let mode = AppMode.resolved(credentials: credentials)
        self.mode = mode
        switch mode {
        case .onPhone?: phase = .phoneStarting
        case .server?:
            // Setup can be closed before local startup activates its own
            // credential. Resume the still-active server's parked work.
            if credentials != nil { try? parkedQueue.move(to: queue) }
            phase = credentials.map(Phase.ready) ?? .pairing
        case nil: phase = .welcome
        }
    }

    // True once an agent exists on this iPhone, even while the app is
    // pointed at a server.
    var hasPhoneAgent: Bool { EmbeddedSecrets.load()?.nodeID != nil }

    var canRunOnPhone: Bool { EmbeddedDaemon.isBundled }

    // The server credential kept aside while the app uses the iPhone agent.
    var serverBackup: Credentials? { Credentials.load(from: .server) }

    // Replay changes navigation only. Credentials, history and queued work
    // stay in place; goBack returns to the existing agent.
    func restartOnboarding(from model: AppModel? = nil) {
        model?.suspendForOnboarding()
        onboardingSource = model
        setupError = nil
        phase = .welcome
    }

    func choosePhone(queue: OutboundQueue = OutboundQueue(), parkedQueue: OutboundQueue = .parkedForServer()) {
        setupError = nil
        // Phone setup activates a local credential. Keep the current server
        // first, including when setup was replayed from a paired phone.
        if let current = Credentials.load(), !current.isEmbedded {
            do {
                try current.save(to: .server)
                // Startup persists the local credential before the wizard
                // finishes. Background refresh/relaunch must not drain the
                // server's completions into that temporary local session.
                try queue.move(to: parkedQueue)
            }
            catch {
                setupError = "Couldn't save your server pairing and pending work safely. Try again before setting up the phone agent."
                return
            }
        }
        phase = .phoneSetup
    }
    func chooseServer(prefillServer: URL? = nil) {
        setupError = nil
        pairingServer = prefillServer
        phase = .pairing
    }

    // Back from pairing or phone setup to wherever the person came from.
    func goBack(queue: OutboundQueue = OutboundQueue(), parkedQueue: OutboundQueue = .parkedForServer()) {
        pairingServer = nil
        onboardingSource = nil
        if mode == .server, let backup = serverBackup {
            try? backup.save()
            try? parkedQueue.move(to: queue)
            AppMode.current = .server
            phase = .ready(backup)
        } else if mode == .server, let credentials = Credentials.load() {
            try? parkedQueue.move(to: queue)
            AppMode.current = .server
            phase = .ready(credentials)
        } else if mode == .onPhone, let credentials = Credentials.load(), credentials.isEmbedded {
            phase = .ready(credentials)
        } else if mode == .onPhone {
            Task { await startPhone() }
        } else {
            phase = .welcome
        }
    }

    func finishPhoneSetup(_ credentials: Credentials) {
        // Only a completed switch leaves the old daemon. Cancelling any
        // earlier setup step keeps its offline snapshot, history and queue.
        if let source = onboardingSource, !source.isOnPhone {
            source.detach()
        }
        onboardingSource = nil
        AppMode.current = .onPhone
        mode = .onPhone
        initialTab = .chat
        phase = .ready(credentials)
    }

    // Enrollment has succeeded and the new credential is securely saved.
    // Isolate the old stores before the new server's first queue drain.
    func prepareForPairing() {
        onboardingSource?.detach()
        onboardingSource = nil
    }

    // From a server, Settings' "Try the agent on this iPhone": the server's
    // credential is set aside first, because bringing the iPhone agent up
    // makes its credential the active one.
    func tryPhone() {
        if let current = Credentials.load(), !current.isEmbedded { try? current.save(to: .server) }
        if hasPhoneAgent {
            Task { await startPhone() }
        } else {
            phase = .phoneSetup
        }
    }

    // Restore the existing enrollment. Offline uploads run separately: an
    // older server or a failed upload must not block a valid connection.
    func switchBackToServer(detaching current: AppModel? = nil) async throws {
        guard let backup = serverBackup ?? Credentials.load().flatMap({ $0.isEmbedded ? nil : $0 }) else {
            chooseServer()
            return
        }
        let client = DaemonClient(server: backup.server, nodeID: backup.nodeID, token: backup.token)
        try await SavedServerReconnect.restore(client: client, persist: { try backup.save() }, activate: {
            current?.detach()
            try? OutboundQueue.parkedForServer().move(to: OutboundQueue())
            paired()
        })
        // The embedded daemon keeps each page until its upload is accepted.
        // A failed upload therefore remains available on the phone for retry.
        Task {
            if OfflineCopy.shared.isEnabled {
                await OfflineCopy.shared.sync(from: client, force: true)
            } else {
                _ = try? await OfflineCopy.shared.sendOfflineWork(to: client)
            }
        }
    }

    // The Mac is unreachable: continue on this iPhone with the offline copy.
    // No onboarding here: the phone agent takes the Mac agent's name and
    // instructions from the offline copy.
    func continueOnPhone() {
        if let current = Credentials.load(), !current.isEmbedded { try? current.save(to: .server) }
        Task { await startPhone() }
    }

    // Launch (and "Use this iPhone"): bring the embedded daemon up and point
    // the app at it.
    func startPhone() async {
        AppMode.current = .onPhone
        mode = .onPhone
        phase = .phoneStarting
        do {
            phase = .ready(try await PhoneAgent.bringUp())
        } catch {
            phase = .phoneFailed(error.localizedDescription)
        }
    }

    func paired() {
        pairingServer = nil
        // The active credential is now the server's; no copy is needed, and
        // any parked work has been restored (switch back) or belongs to a
        // server this phone no longer uses (a new pairing).
        Credentials.clear(.server)
        try? OutboundQueue.parkedForServer().clear()
        // A Mac or server sends its own plan and recap.
        DailyDigestNotifier.cancelAll()
        AppMode.current = .server
        mode = .server
        initialTab = ProcessInfo.processInfo.arguments.contains("--ui-testing") ? .today : .chat
        Task { await DeviceModelBridge.shared.disconnect() }
        phase = Credentials.load().map(Phase.ready) ?? .pairing
    }

    // The active credential stopped working. On a server that means
    // unpaired; on this iPhone the app enrolls with its own daemon again.
    func revoked() {
        if mode == .onPhone {
            Task { await startPhone() }
        } else {
            Credentials.clear(.server)
            try? OutboundQueue.parkedForServer().clear()
            AppMode.current = nil
            mode = nil
            phase = .welcome
        }
    }
}

@MainActor
enum SavedServerReconnect {
    static func restore(client: DaemonClient, persist: () throws -> Void, activate: () -> Void) async throws {
        try await client.heartbeat()
        try persist()
        activate()
    }
}

// The agent on this iPhone: the embedded daemon plus the model bridge.
@MainActor
enum PhoneAgent {
    static func bringUp() async throws -> Credentials {
        let credentials = try await EmbeddedDaemon.shared.localCredentials()
        try credentials.save()
        AppMode.current = .onPhone
        await connectModel()
        Task { await refreshDigests(credentials) }
        return credentials
    }

    static func refreshDigests(_ credentials: Credentials) async {
        let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
        await DailyDigestNotifier.refresh(client: client)
    }

    // Called at bring-up and on every return to the foreground: iOS drops
    // the socket while the app is suspended.
    static func connectModel() async {
        guard let port = EmbeddedDaemon.shared.port, let secrets = EmbeddedSecrets.load() else { return }
        await DeviceModelBridge.shared.connect(port: port, ownerToken: secrets.ownerToken,
            backend: OnDeviceModelStatus.backend(), availability: OnDeviceModelStatus.current().availabilityName)
    }
}
