import Foundation
import SupervisorChannelsKit

// Pure, testable presentation helpers for crisp 2-line Paseo / Workbench
// session rows and Workspace Agent Tab Strip sibling resolution.

struct CompactThreadRowPresentation: Equatable, Sendable {
    struct AttentionPill: Equatable, Sendable {
        enum Tone: Equatable, Sendable {
            case alert
            case caution
            case live
        }

        let label: String
        let tone: Tone
    }

    let title: String
    let health: FleetHealth
    let relativeTime: String?
    let subtitle: String
    let attentionPill: AttentionPill?

    static func make(
        thread: FleetThread,
        hasProposal: Bool = false,
        now: Date = Date()
    ) -> CompactThreadRowPresentation {
        let health = FleetHealth.of(thread)
        let title = SupervisorFormat.name(thread)
        let relativeTime = thread.lastActivityAt.map {
            RelativeTime.compact(minutes: max(0, Int(now.timeIntervalSince($0) / 60)))
        }

        let project = cleanProjectName(thread: thread, title: title)
        let briefStatus = cleanBriefSnippet(thread: thread)
        let subtitleParts = [project, briefStatus].compactMap { $0 }.filter { !$0.isEmpty }
        let subtitle = subtitleParts.isEmpty ? compactStatePhrase(thread: thread) : subtitleParts.joined(separator: " · ")

        let pill = computeAttentionPill(thread: thread, health: health, hasProposal: hasProposal)

        return CompactThreadRowPresentation(
            title: title,
            health: health,
            relativeTime: relativeTime,
            subtitle: subtitle,
            attentionPill: pill
        )
    }

    static func makeFromHierarchy(
        session: FleetHierarchySession,
        projectName: String
    ) -> CompactThreadRowPresentation {
        let trimmedTitle = session.title?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = (trimmedTitle?.isEmpty == false ? trimmedTitle! : SupervisorFormat.formatOpaqueKey(session.key))
        let lowerState = (session.state ?? "idle").lowercased()
        let health: FleetHealth = {
            if session.needsYouCount > 0 || lowerState.contains("need") || lowerState.contains("block") {
                return .red
            }
            if lowerState == "running" || lowerState == "initializing" {
                return .green
            }
            if lowerState.contains("wait") || lowerState.contains("pr") {
                return .yellow
            }
            return .gray
        }()

        let snippet = sanitizeSnippet(session.snippet)
        let prPart = session.prRefs.first.flatMap(SupervisorFormat.prNumber)
        let context = [projectName, prPart, snippet].compactMap { $0 }.filter { !$0.isEmpty }
        let subtitle = context.isEmpty ? SupervisorFormat.stateLabel(session.state) : context.prefix(2).joined(separator: " · ")

        let pill: AttentionPill? = {
            if session.needsYouCount > 0 {
                return AttentionPill(label: "Needs you", tone: .alert)
            }
            if lowerState.contains("block") {
                return AttentionPill(label: "Blocked", tone: .alert)
            }
            return nil
        }()

        return CompactThreadRowPresentation(
            title: title,
            health: health,
            relativeTime: nil,
            subtitle: subtitle,
            attentionPill: pill
        )
    }

    private static func cleanProjectName(thread: FleetThread, title: String) -> String? {
        let normalized = SupervisorChannelGrouping.normalizeProject(
            explicit: thread.project,
            repo: thread.repo,
            workspace: thread.workspace
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty, normalized.lowercased() != "general" else { return nil }
        if normalized.caseInsensitiveCompare(title) == .orderedSame {
            if let pr = SupervisorFormat.prNumber(thread.pr?.ref) {
                return pr
            }
            return thread.branch.flatMap { trimmed($0) }
        }
        return normalized
    }

    private static func cleanBriefSnippet(thread: FleetThread) -> String? {
        if let reason = sanitizeSnippet(thread.reason) { return reason }
        if let blocker = sanitizeSnippet(thread.blockers.first) { return blocker }
        if let pr = SupervisorFormat.prChip(thread.pr) { return pr }
        if let snippet = sanitizeSnippet(thread.lastAgentText) { return snippet }
        return compactStatePhrase(thread: thread)
    }

    private static func sanitizeSnippet(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let singleLine = raw
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !singleLine.isEmpty else { return nil }
        // Strip noisy machine key=value metadata tags if they somehow show up in text.
        if singleLine.range(of: #"^(?:state|agent)\s*="#, options: [.regularExpression, .caseInsensitive]) != nil {
            return nil
        }
        return singleLine
    }

    private static func compactStatePhrase(thread: FleetThread) -> String {
        let raw = (thread.state ?? "").lowercased()
        switch raw {
        case "running", "initializing": return "Running"
        case "waiting-ci": return "Waiting on CI"
        case "needs-human", "ready-needs-human": return "Waiting for reply"
        case "infra-blocked", "blocked": return "Blocked"
        case "done": return "Done"
        case "idle-no-pr", "idle": return "Idle"
        default: return SupervisorFormat.stateLabel(thread.state)
        }
    }

    private static func computeAttentionPill(
        thread: FleetThread,
        health: FleetHealth,
        hasProposal: Bool
    ) -> AttentionPill? {
        let state = (thread.state ?? "").lowercased()
        if SupervisorFormat.ciFailing(thread.pr?.ci) {
            return AttentionPill(label: "CI failed", tone: .alert)
        }
        if state == "needs-human" || state == "ready-needs-human" {
            return AttentionPill(label: "Needs you", tone: .alert)
        }
        if state == "infra-blocked" || state == "blocked" || !thread.blockers.isEmpty {
            return AttentionPill(label: "Blocked", tone: .alert)
        }
        if thread.watchdog?.severelyStuck == true {
            return AttentionPill(label: "Stuck", tone: .alert)
        }
        if hasProposal {
            return AttentionPill(label: "Nudge", tone: .live)
        }
        if health == .red {
            return AttentionPill(label: "Needs you", tone: .alert)
        }
        return nil
    }

    private static func trimmed(_ raw: String?) -> String? {
        guard let v = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty else { return nil }
        return v
    }
}

enum WorkspaceSiblingThreads {
    /// Returns sibling sessions sharing the same normalized project/workspace
    /// as `active`, always containing `active` itself and ordered with running
    /// / most-recent sessions first.
    static func resolve(
        for active: FleetThread,
        allThreads: [FleetThread],
        hierarchy: FleetHierarchyResponse? = nil
    ) -> (workspaceLabel: String, siblings: [FleetThread]) {
        let targetProject = SupervisorChannelGrouping.normalizeProject(
            explicit: active.project,
            repo: active.repo,
            workspace: active.workspace
        )
        let targetKey = targetProject.lowercased()

        var byKey: [String: FleetThread] = [active.key: active]
        for t in allThreads where !t.key.isEmpty {
            let proj = SupervisorChannelGrouping.normalizeProject(
                explicit: t.project,
                repo: t.repo,
                workspace: t.workspace
            ).lowercased()
            if proj == targetKey {
                byKey[t.key] = t
            }
        }

        if let hierarchy {
            for proj in hierarchy.projects {
                let norm = SupervisorChannelGrouping.normalizeProject(explicit: proj.name, repo: proj.repo).lowercased()
                guard norm == targetKey else { continue }
                for theme in proj.themes {
                    for item in theme.sessions where !item.key.isEmpty && byKey[item.key] == nil {
                        byKey[item.key] = FleetThread(
                            key: item.key,
                            title: item.title,
                            project: proj.name,
                            workspace: proj.name,
                            repo: proj.repo,
                            state: item.state,
                            pr: item.prRefs.first.map { FleetPR(ref: $0) },
                            live: item.state == "running"
                        )
                    }
                }
            }
        }

        let ordered = byKey.values.sorted { lhs, rhs in
            if lhs.live != rhs.live { return lhs.live }
            let leftAt = lhs.lastActivityAt ?? .distantPast
            let rightAt = rhs.lastActivityAt ?? .distantPast
            if leftAt != rightAt { return leftAt > rightAt }
            if lhs.key == active.key { return true }
            if rhs.key == active.key { return false }
            return SupervisorFormat.name(lhs).localizedCaseInsensitiveCompare(SupervisorFormat.name(rhs)) == .orderedAscending
        }

        return (targetProject, ordered)
    }
}

enum CodingImportSources {
    static let all: [String] = [
        "paseo",
        "conductor",
        "codex",
        "claude",
        "antigravity",
        "opencode"
    ]

    static func selected(
        paseo: Bool,
        conductor: Bool,
        codex: Bool,
        claude: Bool,
        antigravity: Bool = false,
        opencode: Bool = false
    ) -> [String] {
        var sources: [String] = []
        if paseo { sources.append("paseo") }
        if conductor { sources.append("conductor") }
        if codex { sources.append("codex") }
        if claude { sources.append("claude") }
        if antigravity { sources.append("antigravity") }
        if opencode { sources.append("opencode") }
        return sources
    }
}
