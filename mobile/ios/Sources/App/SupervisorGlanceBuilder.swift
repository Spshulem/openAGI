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

    /// Store the glance for widgets and reload them when it changed.
    static func publish(_ state: FleetState, decisions: [SupervisorCard]) {
        let snapshot = glance(from: state, decisions: decisions)
        Task.detached(priority: .utility) {
            if SupervisorGlanceFile.save(snapshot) {
                WidgetReload.reloadGlance()
            }
        }
    }
}
