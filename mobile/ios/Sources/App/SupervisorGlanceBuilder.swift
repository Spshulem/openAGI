import Foundation
import SupervisorChannelsKit

/// The glance for widgets, built from the fleet state the app already has.
enum SupervisorGlanceBuilder {
    /// `decisions` is the app's own Needs You list (`AppModel.actionableFleetCards`),
    /// so the widget's count always matches the in-app badge and list.
    static func glance(from state: FleetState, decisions: [SupervisorCard], now: Date = Date()) -> SupervisorGlance {
        let threads = state.snapshot?.threads ?? []
        let active = SupervisorFormat.activeCounts(state)
        return SupervisorGlance(
            needsYou: decisions.count,
            running: active.running,
            waitingCi: active.waitingCi,
            blocked: threads.filter { FleetHealth.of($0) == .red }.count,
            total: active.total,
            topDecision: decisions.first.map { $0.decisionHeadline ?? $0.headline },
            observedAt: state.snapshot?.at ?? now)
    }

    private static let publishQueue = DispatchQueue(label: "sh.openagi.supervisor-glance.publish", qos: .utility)

    /// Store the glance for widgets in strict publication order and reload them when it changed.
    static func publish(
        _ state: FleetState,
        decisions: [SupervisorCard],
        to url: URL = SupervisorGlanceFile.url,
        now: Date = Date(),
        save: @escaping @Sendable (SupervisorGlance, URL, Date, UInt64) -> Bool = { glance, url, now, sequence in
            SupervisorGlanceFile.save(glance, to: url, now: now, sequence: sequence)
        },
        onReload: @escaping @Sendable () -> Void = { WidgetReload.reloadGlance() }
    ) {
        let snapshot = glance(from: state, decisions: decisions, now: now)
        let sequence = SupervisorGlanceFile.nextSequence()
        publishQueue.async {
            if save(snapshot, url, now, sequence) {
                onReload()
            }
        }
    }
}
