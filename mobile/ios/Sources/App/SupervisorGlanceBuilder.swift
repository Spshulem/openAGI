import Foundation
import SupervisorChannelsKit

/// The glance for widgets, built from the fleet state the app already has.
enum SupervisorGlanceBuilder {
    static func glance(from state: FleetState, now: Date = Date()) -> SupervisorGlance {
        let cards = SupervisorFormat.resolvedCards(state)
        let threads = state.snapshot?.threads ?? []
        let summary = state.activeSummary
        return SupervisorGlance(
            needsYou: summary?.needsYou ?? cards.count,
            running: summary?.running ?? threads.filter { $0.state == "running" }.count,
            waitingCi: summary?.waitingCi ?? threads.filter { $0.state == "waiting-ci" }.count,
            blocked: threads.filter { $0.health == "red" }.count,
            total: summary?.total ?? threads.count,
            topDecision: cards.first.map { $0.decisionHeadline ?? $0.headline },
            observedAt: state.snapshot?.at ?? now)
    }

    /// Store the glance for widgets and reload them when it changed.
    static func publish(_ state: FleetState) {
        if SupervisorGlanceFile.save(glance(from: state)) { WidgetReload.reloadGlance() }
    }
}
