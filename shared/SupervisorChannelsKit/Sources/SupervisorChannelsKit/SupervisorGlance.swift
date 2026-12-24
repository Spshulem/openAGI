import Foundation

/// The few numbers a glance surface shows (a widget, a complication, the
/// Live Activity): what needs the owner, what is running, what waits on CI.
/// Built from the hub's fleet state by the iPhone; never a source of actions.
public struct SupervisorGlance: Codable, Equatable, Sendable {
    public var needsYou: Int
    public var running: Int
    public var waitingCi: Int
    public var blocked: Int
    public var total: Int
    /// The first open decision's headline, for surfaces with room for one line.
    public var topDecision: String?
    /// When the hub last scanned: a glance older than `staleAfter` says so.
    public var observedAt: Date

    public init(needsYou: Int = 0, running: Int = 0, waitingCi: Int = 0, blocked: Int = 0, total: Int = 0,
                topDecision: String? = nil, observedAt: Date) {
        self.needsYou = max(0, needsYou)
        self.running = max(0, running)
        self.waitingCi = max(0, waitingCi)
        self.blocked = max(0, blocked)
        self.total = max(0, total)
        self.topDecision = topDecision
        self.observedAt = observedAt
    }

    public static let staleAfter: TimeInterval = 60 * 60

    public func isStale(now: Date = Date()) -> Bool { now.timeIntervalSince(observedAt) > Self.staleAfter }

    /// "2 need you · 4 running · 1 in CI · 1 blocked", or "All clear".
    public var countsLine: String {
        var parts: [String] = []
        if needsYou > 0 { parts.append(needsYou == 1 ? "1 needs you" : "\(needsYou) need you") }
        if running > 0 { parts.append("\(running) running") }
        if waitingCi > 0 { parts.append("\(waitingCi) in CI") }
        if blocked > 0 { parts.append("\(blocked) blocked") }
        return parts.isEmpty ? "All clear" : parts.joined(separator: " · ")
    }

    /// One short phrase for an inline complication or a compact slot.
    public var shortLine: String {
        if needsYou > 0 { return needsYou == 1 ? "1 needs you" : "\(needsYou) need you" }
        if blocked > 0 { return "\(blocked) blocked" }
        if running > 0 { return "\(running) running" }
        return "All clear"
    }

    /// Whether anything is worth a change in emphasis (colour, badge).
    public var needsAttention: Bool { needsYou > 0 || blocked > 0 }

    /// Same numbers and decision, ignoring when they were observed: a glance
    /// only rewrites the shared file and reloads widgets when this differs.
    public func sameCounts(as other: SupervisorGlance) -> Bool {
        needsYou == other.needsYou && running == other.running && waitingCi == other.waitingCi
            && blocked == other.blocked && total == other.total && topDecision == other.topDecision
    }
}
