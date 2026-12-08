import Foundation
import Network
import Observation

// Owns the one long-lived `GET /events` connection and reconnects with
// exponential backoff (capped at 15s with ±20% jitter) whenever it drops --
// mobile/FEATURES.md: "Reconnect with backoff when the stream drops. Never
// silently stay dead."
// `AppModel` is the only caller; kept as its own type so the reconnect loop
// is a single, readable place rather than tangled into the model itself.
// `@Observable` so `isConnected` flips reach SwiftUI: Chat's header reads it
// through `AppModel.isStreamConnected`, and a plain property here left the
// header stuck on "live" or "reconnecting" until some unrelated re-render.
@Observable
@MainActor
public final class EventStreamController {
    private struct PathSignature: Equatable, Sendable {
        let isSatisfied: Bool
        let isExpensive: Bool
        let interfaces: [String]
    }

    private let client: DaemonClient
    private let monitorNetwork: Bool
    private let disconnectGraceNanoseconds: UInt64
    private let fastRetryNanoseconds: UInt64
    private let baseBackoffNanoseconds: UInt64
    private let maxBackoffNanoseconds: UInt64
    private let jitterEnabled: Bool

    @ObservationIgnored private var pumpTask: Task<Void, Never>?
    @ObservationIgnored private var sleepTask: Task<Void, Never>?
    @ObservationIgnored private var graceTask: Task<Void, Never>?
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    @ObservationIgnored private var pathMonitorQueue: DispatchQueue?
    @ObservationIgnored private var lastPathSignature: PathSignature?
    @ObservationIgnored private var resetBackoffRequested = false
    @ObservationIgnored private var hasConnectedOnce = false

    public private(set) var isConnected = false
    public private(set) var reconnectCount: Int = 0
    public private(set) var lastConnectedAt: Date? = nil

    public init(
        client: DaemonClient,
        monitorNetwork: Bool = true,
        disconnectGraceNanoseconds: UInt64 = 3_500_000_000,
        fastRetryNanoseconds: UInt64 = 400_000_000,
        baseBackoffNanoseconds: UInt64 = 1_000_000_000,
        maxBackoffNanoseconds: UInt64 = 15_000_000_000,
        jitterEnabled: Bool = true
    ) {
        self.client = client
        self.monitorNetwork = monitorNetwork
        self.disconnectGraceNanoseconds = disconnectGraceNanoseconds
        self.fastRetryNanoseconds = fastRetryNanoseconds
        self.baseBackoffNanoseconds = baseBackoffNanoseconds
        self.maxBackoffNanoseconds = maxBackoffNanoseconds
        self.jitterEnabled = jitterEnabled
    }

    public func events() -> AsyncStream<DaemonEvent> {
        AsyncStream { continuation in
            let task = Task { [weak self] in
                guard let self else { return }
                await self.run(continuation: continuation)
            }
            pumpTask = task
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Cancels any active backoff sleep and resets backoff to its base value
    /// so the stream reconnects immediately (e.g., on foreground wakeup or
    /// when `NWPathMonitor` reports a newly satisfied network path).
    public func reconnectNow() {
        resetBackoffRequested = true
        sleepTask?.cancel()
        sleepTask = nil
    }

    public func stop() {
        pumpTask?.cancel()
        pumpTask = nil
        sleepTask?.cancel()
        sleepTask = nil
        graceTask?.cancel()
        graceTask = nil
        stopPathMonitor()
        isConnected = false
    }

    private func startPathMonitorIfNeeded() {
        guard monitorNetwork, pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        let queue = DispatchQueue(label: "sh.openagi.event-stream.path-monitor")
        monitor.pathUpdateHandler = { [weak self] path in
            let signature = PathSignature(
                isSatisfied: path.status == .satisfied,
                isExpensive: path.isExpensive,
                interfaces: path.availableInterfaces.map { String(describing: $0.type) }.sorted()
            )
            Task { @MainActor [weak self] in
                self?.handlePathUpdate(signature)
            }
        }
        pathMonitor = monitor
        pathMonitorQueue = queue
        monitor.start(queue: queue)
    }

    private func stopPathMonitor() {
        pathMonitor?.cancel()
        pathMonitor = nil
        pathMonitorQueue = nil
        lastPathSignature = nil
    }

    private func handlePathUpdate(_ signature: PathSignature) {
        defer { lastPathSignature = signature }
        guard let previous = lastPathSignature else {
            // Initial path snapshot on start; do not spuriously reset.
            return
        }
        if signature.isSatisfied && signature != previous {
            reconnectNow()
        }
    }

    private func scheduleDisconnectGraceIfNeeded() {
        guard disconnectGraceNanoseconds > 0 else {
            isConnected = false
            return
        }
        guard graceTask == nil else { return }
        let graceNs = disconnectGraceNanoseconds
        graceTask = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: graceNs)
            } catch {
                return
            }
            guard let self, !Task.isCancelled else { return }
            self.isConnected = false
            self.graceTask = nil
        }
    }

    private func cancelDisconnectGrace() {
        graceTask?.cancel()
        graceTask = nil
    }

    private func jitteredDelay(for nanoseconds: UInt64) -> UInt64 {
        guard jitterEnabled, nanoseconds > 0 else { return nanoseconds }
        let factor = Double.random(in: 0.8...1.2)
        return UInt64(Double(nanoseconds) * factor)
    }

    private func interruptibleSleep(nanoseconds: UInt64) async {
        guard nanoseconds > 0, !Task.isCancelled else { return }
        let sleeper = Task<Void, Never> {
            _ = try? await Task.sleep(nanoseconds: nanoseconds)
        }
        sleepTask = sleeper
        await withTaskCancellationHandler {
            await sleeper.value
        } onCancel: {
            sleeper.cancel()
        }
        if sleepTask == sleeper {
            sleepTask = nil
        }
    }

    private func run(continuation: AsyncStream<DaemonEvent>.Continuation) async {
        startPathMonitorIfNeeded()
        defer {
            sleepTask?.cancel()
            sleepTask = nil
            cancelDisconnectGrace()
            stopPathMonitor()
            isConnected = false
        }

        var backoffNanoseconds = baseBackoffNanoseconds
        var usedFastSilentRetry = false

        while !Task.isCancelled {
            do {
                let stream = try await client.eventStream()
                cancelDisconnectGrace()
                if hasConnectedOnce {
                    reconnectCount += 1
                }
                hasConnectedOnce = true
                lastConnectedAt = Date()
                isConnected = true
                backoffNanoseconds = baseBackoffNanoseconds
                usedFastSilentRetry = false
                resetBackoffRequested = false

                for try await event in stream {
                    if Task.isCancelled { break }
                    continuation.yield(event)
                }
            } catch {
                // Falls through to fast-retry / backoff below regardless of
                // whether this was a transport drop or an auth/server error
                // -- the daemon may come back, and staying dead is the one
                // thing FEATURES.md rules out.
            }

            if Task.isCancelled { break }

            if hasConnectedOnce && isConnected {
                // Suppress transient disconnect flicker for brief Wi-Fi / 5G /
                // Tailscale blips: hold `isConnected = true` for the grace
                // window and perform 1 fast silent retry first.
                scheduleDisconnectGraceIfNeeded()
            } else if !hasConnectedOnce {
                isConnected = false
            }

            if resetBackoffRequested {
                resetBackoffRequested = false
                backoffNanoseconds = baseBackoffNanoseconds
                continue
            }

            if hasConnectedOnce && !usedFastSilentRetry {
                usedFastSilentRetry = true
                await interruptibleSleep(nanoseconds: fastRetryNanoseconds)
                if resetBackoffRequested {
                    resetBackoffRequested = false
                    backoffNanoseconds = baseBackoffNanoseconds
                }
                continue
            }

            let delay = jitteredDelay(for: backoffNanoseconds)
            await interruptibleSleep(nanoseconds: delay)
            if resetBackoffRequested {
                resetBackoffRequested = false
                backoffNanoseconds = baseBackoffNanoseconds
            } else {
                backoffNanoseconds = min(backoffNanoseconds * 2, maxBackoffNanoseconds)
            }
        }
        continuation.finish()
    }
}
