import Foundation

public enum SupervisorChannelKind: Equatable, Hashable, Sendable {
    case general
    case needsYou
    case tasks
    case sessions
    case activity
    case project(String)
    case subchannel(project: String, subchannel: String)
}

public struct SupervisorChannelSummary: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: SupervisorChannelKind
    public let displayName: String
    public let waitingCount: Int
    public let runningCount: Int
    public let totalCount: Int
    public let isPinned: Bool

    public init(
        id: String,
        kind: SupervisorChannelKind,
        displayName: String,
        waitingCount: Int = 0,
        runningCount: Int = 0,
        totalCount: Int = 0,
        isPinned: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.displayName = displayName
        self.waitingCount = waitingCount
        self.runningCount = runningCount
        self.totalCount = totalCount
        self.isPinned = isPinned
    }
}

public struct SupervisorDecisionItem: Identifiable, Equatable, Sendable {
    public let id: String
    public let project: String
    public let subchannel: String?
    public let headline: String
    public let fact: String?
    public let kindLabel: String
    public let risky: Bool
    public let noticedAtISO: String?

    public init(
        id: String,
        project: String,
        subchannel: String? = nil,
        headline: String,
        fact: String? = nil,
        kindLabel: String = "Needs you",
        risky: Bool = false,
        noticedAtISO: String? = nil
    ) {
        self.id = id
        self.project = project
        self.subchannel = subchannel
        self.headline = headline
        self.fact = fact
        self.kindLabel = kindLabel
        self.risky = risky
        self.noticedAtISO = noticedAtISO
    }
}

public struct SupervisorChannelGroup: Identifiable, Equatable, Sendable {
    public let id: String
    public let project: String
    public let items: [SupervisorDecisionItem]

    public init(project: String, items: [SupervisorDecisionItem]) {
        self.id = project.lowercased()
        self.project = project
        self.items = items
    }
}

public struct SupervisorSessionBrief: Identifiable, Equatable, Sendable {
    public let id: String
    public let project: String
    public let subchannel: String?
    public let theme: String
    public let title: String
    public let host: String?
    public let cwd: String?
    public let state: String
    public let lastActivityISO: String?

    public init(
        id: String,
        project: String,
        subchannel: String? = nil,
        theme: String = "General",
        title: String,
        host: String? = nil,
        cwd: String? = nil,
        state: String = "idle",
        lastActivityISO: String? = nil
    ) {
        self.id = id
        self.project = project
        self.subchannel = subchannel
        self.theme = theme
        self.title = title
        self.host = host
        self.cwd = cwd
        self.state = state
        self.lastActivityISO = lastActivityISO
    }
}

public struct SupervisorSubchannelSummary: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let project: String
    public let subchannel: String
    public let displayName: String
    public let waitingCount: Int
    public let runningCount: Int
    public let totalCount: Int

    public init(
        id: String,
        project: String,
        subchannel: String,
        displayName: String,
        waitingCount: Int = 0,
        runningCount: Int = 0,
        totalCount: Int = 0
    ) {
        self.id = id
        self.project = project
        self.subchannel = subchannel
        self.displayName = displayName
        self.waitingCount = waitingCount
        self.runningCount = runningCount
        self.totalCount = totalCount
    }
}

public struct SupervisorOverlapNotice: Identifiable, Equatable, Sendable {
    public let id: String
    public let project: String
    public let targetPath: String
    public let detail: String

    public init(id: String, project: String, targetPath: String, detail: String) {
        self.id = id
        self.project = project
        self.targetPath = targetPath
        self.detail = detail
    }
}

public enum SupervisorWorkspaceStatusBucket: String, CaseIterable, Identifiable, Hashable, Sendable {
    case needsInput
    case failed
    case readyToReview
    case working
    case done

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .needsInput: return "Needs input"
        case .failed: return "Failed"
        case .readyToReview: return "Ready to review"
        case .working: return "Working"
        case .done: return "Done"
        }
    }
}

public struct SupervisorStatusThemeGroup: Identifiable, Equatable, Sendable {
    public let id: String
    /// Nil when flattened (sessions had only generic / default theme).
    public let name: String?
    public let sessions: [SupervisorSessionBrief]

    public init(id: String, name: String?, sessions: [SupervisorSessionBrief]) {
        self.id = id
        self.name = name
        self.sessions = sessions
    }
}

public struct SupervisorStatusProjectGroup: Identifiable, Equatable, Sendable {
    public let id: String
    public let project: String
    public let themes: [SupervisorStatusThemeGroup]
    public let sessionCount: Int
    public let latestActivityISO: String?

    public init(
        id: String,
        project: String,
        themes: [SupervisorStatusThemeGroup],
        sessionCount: Int,
        latestActivityISO: String? = nil
    ) {
        self.id = id
        self.project = project
        self.themes = themes
        self.sessionCount = sessionCount
        self.latestActivityISO = latestActivityISO
    }
}

public struct SupervisorStatusBucketGroup: Identifiable, Equatable, Sendable {
    public let id: String
    public let bucket: SupervisorWorkspaceStatusBucket
    public let projects: [SupervisorStatusProjectGroup]
    public let sessionCount: Int

    public init(
        bucket: SupervisorWorkspaceStatusBucket,
        projects: [SupervisorStatusProjectGroup],
        sessionCount: Int
    ) {
        self.id = bucket.id
        self.bucket = bucket
        self.projects = projects
        self.sessionCount = sessionCount
    }
}

public enum SupervisorChannelGrouping {
    private static let ignoredProjectNames: Set<String> = [
        "general", "unknown", "null", "undefined", "none", "tmp", "temp",
        "worktrees", "workspaces", "workspace", "home", "users", "dev"
    ]

    private static func isUUIDOrHexHash(_ s: String) -> Bool {
        let lower = s.lowercased()
        let hexChars = CharacterSet(charactersIn: "0123456789abcdef-")
        guard lower.unicodeScalars.allSatisfy({ hexChars.contains($0) }) else { return false }
        let stripped = lower.replacingOccurrences(of: "-", with: "")
        // Standard UUID (32 hex chars with dashes) or raw hex hash >= 16 chars
        if stripped.count == 32 && lower.contains("-") { return true }
        if stripped.count >= 16 && !lower.contains("-") { return true }
        return false
    }

    private static func isPromptSlug(_ s: String) -> Bool {
        let parts = s.split(separator: "-").filter { !$0.isEmpty }
        // e.g. "can-you-use-the-buildbetter-mcp", "check-for-explicitly-requested"
        return parts.count >= 4 && s.count >= 22
    }

    private static func looksLikeProjectSlug(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= 36,
              !raw.contains(": "), !raw.contains(" "),
              !raw.contains("("), !raw.contains(")"),
              !raw.hasPrefix("[") else {
            return false
        }
        let lower = raw.lowercased()
        if ignoredProjectNames.contains(lower) { return false }
        if isUUIDOrHexHash(lower) { return false }
        if isPromptSlug(lower) { return false }
        return true
    }

    /// Explicit hub-configured project names (e.g. "Paid Ads", "Personal Apps",
    /// "Page Index", "YouTube / Videos", "BB Recorder") may contain spaces or
    /// slashes, while still rejecting sentences, UUIDs, prompt slugs, and junk.
    private static func looksLikeExplicitProjectName(_ raw: String) -> Bool {
        if looksLikeProjectSlug(raw) { return true }
        guard !raw.isEmpty, raw.count <= 40,
              !raw.contains(": "),
              !raw.contains("("), !raw.contains(")"),
              !raw.hasPrefix("["),
              !raw.contains("\n"), !raw.contains("\t") else {
            return false
        }
        let words = raw.split(whereSeparator: \.isWhitespace)
        guard (1...4).contains(words.count) else { return false }
        let lower = raw.lowercased()
        if ignoredProjectNames.contains(lower) { return false }
        if isUUIDOrHexHash(lower) { return false }
        if isPromptSlug(lower) { return false }
        return true
    }

    public static func normalizeProject(
        explicit: String? = nil,
        repo: String? = nil,
        workspace: String? = nil,
        cwd: String? = nil
    ) -> String {
        if let raw = explicit?.trimmingCharacters(in: .whitespacesAndNewlines),
           looksLikeExplicitProjectName(raw),
           raw.caseInsensitiveCompare("General") != .orderedSame {
            return raw
        }
        if let repoRaw = repo?.trimmingCharacters(in: .whitespacesAndNewlines), !repoRaw.isEmpty {
            let parts = repoRaw.split(separator: "/").map(String.init).filter { !$0.isEmpty }
            if let last = parts.last, looksLikeProjectSlug(last) {
                return last
            }
        }
        for dirCandidate in [cwd, workspace].compactMap({ $0?.trimmingCharacters(in: .whitespacesAndNewlines) }).filter({ !$0.isEmpty }) {
            let cleaned = dirCandidate.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            let isPath = cleaned.contains("/")
            let base = isPath ? (cleaned.split(separator: "/").last.map(String.init) ?? "") : cleaned
            if !base.isEmpty,
               base.caseInsensitiveCompare("workspace") != .orderedSame,
               isPath || looksLikeProjectSlug(base) {
                return base
            }
        }
        return "general"
    }

    public static func groupByProject(_ items: [SupervisorDecisionItem]) -> [SupervisorChannelGroup] {
        var order: [String] = []
        var canonicalName: [String: String] = [:]
        var buckets: [String: [SupervisorDecisionItem]] = [:]

        for item in items {
            let project = normalizeProject(explicit: item.project)
            let key = project.lowercased()
            if buckets[key] == nil {
                order.append(key)
                canonicalName[key] = project
                buckets[key] = []
            }
            buckets[key, default: []].append(item)
        }

        let sortedKeys = order.sorted { lhs, rhs in
            if lhs == "general" && rhs != "general" { return false }
            if rhs == "general" && lhs != "general" { return true }
            let lc = buckets[lhs]?.count ?? 0
            let rc = buckets[rhs]?.count ?? 0
            if lc != rc { return lc > rc }
            return (canonicalName[lhs] ?? lhs).localizedCaseInsensitiveCompare(canonicalName[rhs] ?? rhs) == .orderedAscending
        }

        return sortedKeys.map { key in
            SupervisorChannelGroup(
                project: canonicalName[key] ?? key,
                items: buckets[key] ?? []
            )
        }
    }

    /// Prefer a human-cased project label (e.g. "BuildBetter", "openAGI") over
    /// an all-lowercase slug ("buildbetter", "openagi") when merging variants of
    /// the same project across hub hierarchy, repos, and thread tags.
    public static func prefersProjectDisplayName(_ candidate: String, over existing: String) -> Bool {
        let c = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        let e = existing.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !c.isEmpty else { return false }
        guard !e.isEmpty else { return true }
        let cHasUpper = c.rangeOfCharacter(from: .uppercaseLetters) != nil
        let eHasUpper = e.rangeOfCharacter(from: .uppercaseLetters) != nil
        if cHasUpper != eHasUpper { return cHasUpper }
        return false
    }

    /// Builds a deterministic `[lowercasedKey: canonicalDisplayName]` table so
    /// sidebar project headers and `#project` tags never render duplicate casing
    /// (such as `#buildbetter` alongside `#BuildBetter`).
    public static func canonicalProjectDisplayNames(
        preferred: [String] = [],
        items: [SupervisorDecisionItem] = [],
        sessions: [SupervisorSessionBrief] = []
    ) -> [String: String] {
        var displayNames: [String: String] = [:]
        var lockedPreferred = Set<String>()

        func record(_ raw: String, isPreferred: Bool) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            let key = trimmed.lowercased()
            guard key != "general" else { return }
            if isPreferred {
                if let existing = displayNames[key] {
                    if !lockedPreferred.contains(key) || prefersProjectDisplayName(trimmed, over: existing) {
                        displayNames[key] = trimmed
                    }
                } else {
                    displayNames[key] = trimmed
                }
                lockedPreferred.insert(key)
            } else if !lockedPreferred.contains(key) {
                if let existing = displayNames[key] {
                    if prefersProjectDisplayName(trimmed, over: existing) {
                        displayNames[key] = trimmed
                    }
                } else {
                    displayNames[key] = trimmed
                }
            }
        }

        for name in preferred {
            record(normalizeProject(explicit: name), isPreferred: true)
        }
        for item in items {
            record(normalizeProject(explicit: item.project), isPreferred: false)
        }
        for s in sessions {
            record(normalizeProject(explicit: s.project, cwd: s.cwd), isPreferred: false)
        }
        return displayNames
    }

    public static func canonicalProjectDisplayName(_ raw: String, displayMap: [String: String]) -> String {
        let normalized = normalizeProject(explicit: raw)
        let key = normalized.lowercased()
        return displayMap[key] ?? normalized
    }

    public static func projectChannels(
        from items: [SupervisorDecisionItem],
        sessions: [SupervisorSessionBrief] = [],
        pinnedProjects: Set<String> = [],
        preferredDisplayNames: [String] = []
    ) -> [SupervisorChannelSummary] {
        var displayNames = canonicalProjectDisplayNames(
            preferred: preferredDisplayNames,
            items: items,
            sessions: sessions
        )
        let pinnedKeys = Set(
            pinnedProjects
                .map { normalizeProject(explicit: $0).lowercased() }
                .filter { !$0.isEmpty && $0 != "general" }
        )
        var waiting: [String: Int] = [:]
        var running: [String: Int] = [:]
        var total: [String: Int] = [:]
        var activeKeys = Set<String>()

        for item in items {
            let proj = normalizeProject(explicit: item.project)
            let key = proj.lowercased()
            guard key != "general" else { continue }
            activeKeys.insert(key)
            if displayNames[key] == nil { displayNames[key] = proj }
            waiting[key, default: 0] += 1
        }
        for s in sessions {
            let proj = normalizeProject(explicit: s.project, cwd: s.cwd)
            let key = proj.lowercased()
            guard key != "general" else { continue }
            activeKeys.insert(key)
            if displayNames[key] == nil { displayNames[key] = proj }
            total[key, default: 0] += 1
            if s.state.lowercased() == "running" {
                running[key, default: 0] += 1
            }
        }
        // Always include hub-pinned projects even when they currently have 0
        // active decisions or sessions so pinned initiatives never disappear.
        for rawPinned in pinnedProjects {
            let norm = normalizeProject(explicit: rawPinned)
            let key = norm.lowercased()
            guard !key.isEmpty, key != "general" else { continue }
            activeKeys.insert(key)
            if displayNames[key] == nil { displayNames[key] = norm }
        }

        return activeKeys.sorted { lhs, rhs in
            let lp = pinnedKeys.contains(lhs), rp = pinnedKeys.contains(rhs)
            if lp != rp { return lp }
            let lw = waiting[lhs, default: 0], rw = waiting[rhs, default: 0]
            if lw != rw { return lw > rw }
            let lr = running[lhs, default: 0], rr = running[rhs, default: 0]
            if lr != rr { return lr > rr }
            return (displayNames[lhs] ?? lhs).localizedCaseInsensitiveCompare(displayNames[rhs] ?? rhs) == .orderedAscending
        }.map { key in
            let name = displayNames[key] ?? key
            return SupervisorChannelSummary(
                id: "project:\(key)",
                kind: .project(name),
                displayName: "# \(name)",
                waitingCount: waiting[key, default: 0],
                runningCount: running[key, default: 0],
                totalCount: total[key, default: 0],
                isPinned: pinnedKeys.contains(key)
            )
        }
    }

    /// Extracts the subchannel leaf after any optional project prefix (e.g.
    /// "openAGI/AI Agents & Supervisor" -> "AI Agents & Supervisor",
    /// "/ai-agents-supervisor" -> "ai-agents-supervisor").
    public static func subchannelLeaf(_ raw: String?) -> String {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return "" }
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: "# /"))
        guard !trimmed.isEmpty else { return "" }
        let parts = trimmed.split(separator: "/").map(String.init)
        return parts.count > 1 ? parts.dropFirst().joined(separator: "/") : trimmed
    }

    /// Canonical slug key so display-label and slug variants of the same
    /// subchannel ("openAGI/AI Agents & Supervisor" vs
    /// "openAGI/ai-agents-supervisor") merge and filter together consistently.
    public static func canonicalSubchannelKey(_ raw: String?) -> String {
        let leaf = subchannelLeaf(raw)
        guard !leaf.isEmpty else { return "" }
        let replaced = leaf.lowercased().replacingOccurrences(of: "&", with: " ")
        var out = ""
        var prevDash = false
        for scalar in replaced.unicodeScalars {
            if CharacterSet.alphanumerics.contains(scalar) {
                out.unicodeScalars.append(scalar)
                prevDash = false
            } else if !prevDash {
                out.append("-")
                prevDash = true
            }
        }
        let slug = out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        switch slug {
        case "supervisor", "ai-agents", "ai-agents-and-supervisor":
            return "ai-agents-supervisor"
        case "mobile", "mobile-ios-android", "mobile-ios-and-android":
            return "mobile-ios-android"
        case "onboarding-and-downloads":
            return "onboarding-downloads"
        case "launch-and-content":
            return "launch-content"
        case "video-and-animation":
            return "video-animation"
        case "writing-and-publishing":
            return "writing-publishing"
        case "infrastructure-and-ci":
            return "infrastructure-ci"
        case "integrations-and-webhooks":
            return "integrations-webhooks"
        case "ui-ux-and-frontend":
            return "ui-ux-frontend"
        default:
            return slug
        }
    }

    public static func subchannelsMatch(_ lhs: String?, _ rhs: String?) -> Bool {
        let a = canonicalSubchannelKey(lhs)
        let b = canonicalSubchannelKey(rhs)
        if !a.isEmpty && !b.isEmpty && a == b { return true }
        let lRaw = (lhs ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let rRaw = (rhs ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lRaw.isEmpty, !rRaw.isEmpty else { return false }
        return lRaw == rRaw || lRaw.hasSuffix("/\(rRaw)") || rRaw.hasSuffix("/\(lRaw)")
    }

    private static func prefersDisplaySubchannelLabel(_ candidate: String, over existing: String) -> Bool {
        let c = candidate.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        let e = existing.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        let cIsSlug = c == c.lowercased() && !c.contains(" ")
        let eIsSlug = e == e.lowercased() && !e.contains(" ")
        if eIsSlug && !cIsSlug { return true }
        if !eIsSlug && cIsSlug { return false }
        return c.count > e.count
    }

    public static func subchannels(
        forProject project: String,
        from items: [SupervisorDecisionItem],
        sessions: [SupervisorSessionBrief]
    ) -> [SupervisorSubchannelSummary] {
        let projKey = normalizeProject(explicit: project).lowercased()
        var waiting: [String: Int] = [:]
        var running: [String: Int] = [:]
        var total: [String: Int] = [:]
        var displaySlug: [String: String] = [:]

        func leaf(of raw: String?) -> String? {
            let candidate = subchannelLeaf(raw)
            guard !candidate.isEmpty, candidate.lowercased() != projKey, candidate.lowercased() != "general" else { return nil }
            return candidate
        }

        func recordLabel(_ key: String, _ candidate: String) {
            if let existing = displaySlug[key] {
                if prefersDisplaySubchannelLabel(candidate, over: existing) {
                    displaySlug[key] = candidate
                }
            } else {
                displaySlug[key] = candidate
            }
        }

        for item in items {
            guard normalizeProject(explicit: item.project).lowercased() == projKey,
                  let sub = leaf(of: item.subchannel) else { continue }
            let canon = canonicalSubchannelKey(sub)
            guard !canon.isEmpty else { continue }
            let key = "\(projKey)/\(canon)"
            recordLabel(key, sub)
            waiting[key, default: 0] += 1
        }
        for session in sessions {
            guard normalizeProject(explicit: session.project, cwd: session.cwd).lowercased() == projKey,
                  let sub = leaf(of: session.subchannel) else { continue }
            let canon = canonicalSubchannelKey(sub)
            guard !canon.isEmpty else { continue }
            let key = "\(projKey)/\(canon)"
            recordLabel(key, sub)
            total[key, default: 0] += 1
            if session.state.lowercased() == "running" {
                running[key, default: 0] += 1
            }
        }

        return displaySlug.keys.sorted { lhs, rhs in
            let lw = waiting[lhs, default: 0], rw = waiting[rhs, default: 0]
            if lw != rw { return lw > rw }
            let lr = running[lhs, default: 0], rr = running[rhs, default: 0]
            if lr != rr { return lr > rr }
            return (displaySlug[lhs] ?? lhs).localizedCaseInsensitiveCompare(displaySlug[rhs] ?? rhs) == .orderedAscending
        }.map { key in
            let sub = displaySlug[key] ?? key
            return SupervisorSubchannelSummary(
                id: "subchannel:\(key)",
                project: project,
                subchannel: key,
                displayName: "/\(sub)",
                waitingCount: waiting[key, default: 0],
                runningCount: running[key, default: 0],
                totalCount: total[key, default: 0]
            )
        }
    }

    public static func filterSessions(
        _ sessions: [SupervisorSessionBrief],
        project: String?,
        subchannel: String? = nil,
        theme: String? = nil
    ) -> [SupervisorSessionBrief] {
        sessions.filter { s in
            if let project, !project.isEmpty {
                let targetKey = normalizeProject(explicit: project).lowercased()
                let sKey = normalizeProject(explicit: s.project, cwd: s.cwd).lowercased()
                if sKey != targetKey { return false }
            }
            if let subchannel, !subchannel.isEmpty {
                if !subchannelsMatch(s.subchannel, subchannel) { return false }
            }
            if let theme, !theme.isEmpty {
                if s.theme.caseInsensitiveCompare(theme) != .orderedSame { return false }
            }
            return true
        }
    }

    /// Parses a newline-separated AppStorage string of pinned agent thread keys.
    public static func parsePinnedKeys(_ raw: String) -> Set<String> {
        Set(
            raw
                .split(whereSeparator: \.isNewline)
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )
    }

    /// Deterministic serialization for AppStorage persistence of pinned keys.
    public static func serializePinnedKeys(_ keys: Set<String>) -> String {
        keys
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .sorted()
            .joined(separator: "\n")
    }

    private static func isRunningState(_ raw: String) -> Bool {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "running" || lower == "initializing"
    }

    private static func compareSidebarSessions(
        _ lhs: SupervisorSessionBrief,
        _ rhs: SupervisorSessionBrief,
        pinnedKeys: Set<String>,
        openQuestionThreadKeys: Set<String>
    ) -> Bool {
        let lp = pinnedKeys.contains(lhs.id)
        let rp = pinnedKeys.contains(rhs.id)
        if lp != rp { return lp }
        let lr = isRunningState(lhs.state)
        let rr = isRunningState(rhs.state)
        if lr != rr { return lr }
        let lw = openQuestionThreadKeys.contains(lhs.id)
        let rw = openQuestionThreadKeys.contains(rhs.id)
        if lw != rw { return lw }
        let la = lhs.lastActivityISO ?? ""
        let ra = rhs.lastActivityISO ?? ""
        if la != ra { return la > ra }
        return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
    }

    /// Paseo-style Pinned & Active sidebar slice: ALL pinned chats (uncapped) first,
    /// then up to `limit` remaining unpinned running chats or chats currently waiting
    /// on an owner decision.
    public static func pinnedAndActiveSessions(
        from sessions: [SupervisorSessionBrief],
        pinnedKeys: Set<String> = [],
        openQuestionThreadKeys: Set<String> = [],
        limit: Int = 8
    ) -> [SupervisorSessionBrief] {
        let pinned = sessions
            .filter { pinnedKeys.contains($0.id) }
            .sorted { compareSidebarSessions($0, $1, pinnedKeys: pinnedKeys, openQuestionThreadKeys: openQuestionThreadKeys) }
        let unpinnedCap = max(0, limit)
        let unpinnedActive = unpinnedCap > 0
            ? Array(
                sessions
                    .filter { s in
                        !pinnedKeys.contains(s.id)
                            && (isRunningState(s.state) || openQuestionThreadKeys.contains(s.id))
                    }
                    .sorted { compareSidebarSessions($0, $1, pinnedKeys: pinnedKeys, openQuestionThreadKeys: openQuestionThreadKeys) }
                    .prefix(unpinnedCap)
            )
            : []
        return pinned + unpinnedActive
    }

    /// Live and recent agent chats nested directly under a project in the
    /// sidebar, always including all pinned and actively running sessions with
    /// zero cap, plus remaining recent sessions up to `limit` (default 20).
    public static func projectAgentSessions(
        forProject project: String,
        from sessions: [SupervisorSessionBrief],
        pinnedKeys: Set<String> = [],
        openQuestionThreadKeys: Set<String> = [],
        limit: Int = 20
    ) -> [SupervisorSessionBrief] {
        let matching = filterSessions(sessions, project: project)
        let alwaysIncluded = matching
            .filter { pinnedKeys.contains($0.id) || isRunningState($0.state) }
            .sorted { compareSidebarSessions($0, $1, pinnedKeys: pinnedKeys, openQuestionThreadKeys: openQuestionThreadKeys) }
        let remainingCap = max(0, limit - alwaysIncluded.count)
        let remaining = remainingCap > 0
            ? Array(
                matching
                    .filter { !pinnedKeys.contains($0.id) && !isRunningState($0.state) }
                    .sorted { compareSidebarSessions($0, $1, pinnedKeys: pinnedKeys, openQuestionThreadKeys: openQuestionThreadKeys) }
                    .prefix(remainingCap)
            )
            : []
        return alwaysIncluded + remaining
    }

    /// Calm overlap detection: emits only when >= 2 actively RUNNING sessions target
    /// the exact same working directory on the same host. Idle and multi-host work never warn.
    public static func calmOverlaps(for sessions: [SupervisorSessionBrief]) -> [SupervisorOverlapNotice] {
        struct BucketKey: Hashable {
            let projectKey: String
            let host: String
            let cwd: String
        }
        var counts: [BucketKey: [SupervisorSessionBrief]] = [:]
        for s in sessions where s.state.lowercased() == "running" {
            guard let rawCwd = s.cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !rawCwd.isEmpty else {
                continue
            }
            let normalizedCwd = rawCwd.count > 1 && rawCwd.hasSuffix("/") ? String(rawCwd.dropLast()) : rawCwd
            let hostKey = (s.host?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "local"
            let projKey = normalizeProject(explicit: s.project, cwd: normalizedCwd)
            let bucket = BucketKey(projectKey: projKey, host: hostKey, cwd: normalizedCwd)
            counts[bucket, default: []].append(s)
        }

        return counts.compactMap { bucket, list in
            guard list.count >= 2 else { return nil }
            let folder = bucket.cwd.split(separator: "/").last.map(String.init) ?? bucket.cwd
            return SupervisorOverlapNotice(
                id: "\(bucket.projectKey):\(bucket.host):\(bucket.cwd)",
                project: bucket.projectKey,
                targetPath: bucket.cwd,
                detail: "\(list.count) running chats are editing \(folder) simultaneously"
            )
        }
        .sorted { $0.id < $1.id }
    }

    /// Overlay surface filter for pending actions: stale (>2h) `chat` ("yes NN")
    /// confirmations and zombie (>24h) queue requests are hidden so the Mac pill
    /// and Dock badge do not accumulate dead noise from months-old sessions.
    public static func shouldShowInOverlay(
        mode: String?,
        raisedAtISO: String?,
        createdAtISO: String?,
        now: Date = Date(),
        maxChatAgeSeconds: TimeInterval = 7200,
        maxQueueAgeSeconds: TimeInterval = 86_400
    ) -> Bool {
        let iso = (raisedAtISO?.isEmpty == false ? raisedAtISO : nil)
            ?? (createdAtISO?.isEmpty == false ? createdAtISO : nil)
        if mode == "chat" {
            guard let iso, let date = parseFlexibleISO8601(iso) else { return false }
            return now.timeIntervalSince(date) < maxChatAgeSeconds
        }
        guard let iso, let date = parseFlexibleISO8601(iso) else { return true }
        return now.timeIntervalSince(date) < maxQueueAgeSeconds
    }

    private static func isWithinFailedWindow(_ iso: String?, now: Date?, maxAge: TimeInterval) -> Bool {
        guard let now else { return true }
        guard let iso, let date = parseFlexibleISO8601(iso) else { return false }
        return now.timeIntervalSince(date) <= maxAge
    }

    public static func statusBucket(
        for session: SupervisorSessionBrief,
        openQuestionThreadKeys: Set<String> = [],
        readyReviewThreadKeys: Set<String> = [],
        failedThreadKeys: Set<String> = [],
        authoritativeNeedsYou: Bool = false,
        now: Date? = nil,
        maxFailedAgeSeconds: TimeInterval = 48 * 3600
    ) -> SupervisorWorkspaceStatusBucket {
        let lower = session.state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        if openQuestionThreadKeys.contains(session.id)
            || (!authoritativeNeedsYou && ["needs-human", "needs-input", "waiting", "waiting-human", "blocked-on-owner", "permission", "input"].contains(lower)) {
            return .needsInput
        }
        if failedThreadKeys.contains(session.id)
            || (["error", "failed", "infra-blocked", "stalled", "aborted", "crashed", "ci-failed", "blocked"].contains(lower)
                && isWithinFailedWindow(session.lastActivityISO, now: now, maxAge: maxFailedAgeSeconds)) {
            return .failed
        }
        if readyReviewThreadKeys.contains(session.id)
            || ["ready", "ready-needs-human", "pr-ready", "pr-not-ready", "ready-to-review", "review", "completed"].contains(lower) {
            return .readyToReview
        }
        if ["running", "initializing", "working", "waiting-ci", "in-progress", "active"].contains(lower) {
            return .working
        }
        return .done
    }

    /// Paseo-style Workspaces grouping: 5 canonical status buckets
    /// (Needs input, Failed, Ready to review, Working, Done), and within each
    /// bucket only projects that actually contain sessions — organized by
    /// Project → optional non-generic Theme → Sessions sorted by recency.
    public static func statusBucketGroups(
        from sessions: [SupervisorSessionBrief],
        openQuestionThreadKeys: Set<String> = [],
        readyReviewThreadKeys: Set<String> = [],
        failedThreadKeys: Set<String> = [],
        displayMap: [String: String] = [:],
        pinnedProjects: Set<String> = [],
        authoritativeNeedsYou: Bool = false,
        now: Date? = nil,
        maxFailedAgeSeconds: TimeInterval = 48 * 3600
    ) -> [SupervisorStatusBucketGroup] {
        let pinnedNorm = Set(
            pinnedProjects
                .map { normalizeProject(explicit: $0).lowercased() }
                .filter { !$0.isEmpty && $0 != "general" }
        )

        var byBucket: [SupervisorWorkspaceStatusBucket: [SupervisorSessionBrief]] = [:]
        for session in sessions {
            let bucket = statusBucket(
                for: session,
                openQuestionThreadKeys: openQuestionThreadKeys,
                readyReviewThreadKeys: readyReviewThreadKeys,
                failedThreadKeys: failedThreadKeys,
                authoritativeNeedsYou: authoritativeNeedsYou,
                now: now,
                maxFailedAgeSeconds: maxFailedAgeSeconds
            )
            byBucket[bucket, default: []].append(session)
        }

        func recencyCompare(_ lhs: SupervisorSessionBrief, _ rhs: SupervisorSessionBrief) -> Bool {
            let l = lhs.lastActivityISO ?? ""
            let r = rhs.lastActivityISO ?? ""
            if l != r { return l > r }
            return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
        }

        func cleanThemeName(_ session: SupervisorSessionBrief, projectName: String) -> String? {
            let rawTheme = session.theme.trimmingCharacters(in: .whitespacesAndNewlines)
            let fromSub = subchannelLeaf(session.subchannel)
            let candidate = (!rawTheme.isEmpty && rawTheme.caseInsensitiveCompare("General") != .orderedSame && rawTheme.caseInsensitiveCompare("General & Standalone") != .orderedSame)
                ? rawTheme
                : fromSub
            let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty,
                  trimmed.caseInsensitiveCompare("General") != .orderedSame,
                  trimmed.caseInsensitiveCompare("General & Standalone") != .orderedSame,
                  trimmed.caseInsensitiveCompare(projectName) != .orderedSame else {
                return nil
            }
            return trimmed
        }

        return SupervisorWorkspaceStatusBucket.allCases.map { bucket in
            let bucketSessions = byBucket[bucket] ?? []
            var byProjectKey: [String: [SupervisorSessionBrief]] = [:]
            var projectLabels: [String: String] = [:]

            for s in bucketSessions {
                let norm = normalizeProject(explicit: s.project, cwd: s.cwd)
                let pKey = norm.lowercased()
                let label = pKey == "general" ? "General" : (displayMap[pKey] ?? norm)
                if projectLabels[pKey] == nil || prefersProjectDisplayName(label, over: projectLabels[pKey] ?? "") {
                    projectLabels[pKey] = label
                }
                byProjectKey[pKey, default: []].append(s)
            }

            let projectGroups: [SupervisorStatusProjectGroup] = byProjectKey.map { pKey, pSessions in
                let projName = projectLabels[pKey] ?? pKey
                let sortedSessions = pSessions.sorted(by: recencyCompare)
                let latestISO = sortedSessions.compactMap(\.lastActivityISO).max()

                var themedBuckets: [String: (label: String, sessions: [SupervisorSessionBrief])] = [:]
                var unthemed: [SupervisorSessionBrief] = []
                for s in sortedSessions {
                    if let themeName = cleanThemeName(s, projectName: projName) {
                        let tKey = canonicalSubchannelKey(themeName)
                        let effectiveKey = tKey.isEmpty ? themeName.lowercased() : tKey
                        if var existing = themedBuckets[effectiveKey] {
                            existing.sessions.append(s)
                            themedBuckets[effectiveKey] = existing
                        } else {
                            themedBuckets[effectiveKey] = (label: themeName, sessions: [s])
                        }
                    } else {
                        unthemed.append(s)
                    }
                }

                var themeGroups: [SupervisorStatusThemeGroup] = themedBuckets
                    .sorted { lhs, rhs in
                        let lMax = lhs.value.sessions.compactMap(\.lastActivityISO).max() ?? ""
                        let rMax = rhs.value.sessions.compactMap(\.lastActivityISO).max() ?? ""
                        if lMax != rMax { return lMax > rMax }
                        return lhs.value.label.localizedCaseInsensitiveCompare(rhs.value.label) == .orderedAscending
                    }
                    .map { tKey, entry in
                        SupervisorStatusThemeGroup(
                            id: "\(bucket.id):\(pKey):\(tKey)",
                            name: entry.label,
                            sessions: entry.sessions
                        )
                    }

                if !unthemed.isEmpty {
                    themeGroups.append(
                        SupervisorStatusThemeGroup(
                            id: "\(bucket.id):\(pKey):_general",
                            name: nil,
                            sessions: unthemed
                        )
                    )
                }

                return SupervisorStatusProjectGroup(
                    id: "\(bucket.id):\(pKey)",
                    project: projName,
                    themes: themeGroups,
                    sessionCount: sortedSessions.count,
                    latestActivityISO: latestISO
                )
            }
            .sorted { lhs, rhs in
                let lGen = lhs.project.caseInsensitiveCompare("General") == .orderedSame
                let rGen = rhs.project.caseInsensitiveCompare("General") == .orderedSame
                if lGen != rGen { return !lGen }
                let lISO = lhs.latestActivityISO ?? ""
                let rISO = rhs.latestActivityISO ?? ""
                if lISO != rISO { return lISO > rISO }
                let lPin = pinnedNorm.contains(lhs.project.lowercased())
                let rPin = pinnedNorm.contains(rhs.project.lowercased())
                if lPin != rPin { return lPin }
                return lhs.project.localizedCaseInsensitiveCompare(rhs.project) == .orderedAscending
            }

            return SupervisorStatusBucketGroup(
                bucket: bucket,
                projects: projectGroups,
                sessionCount: bucketSessions.count
            )
        }
    }

    public static func parseFlexibleISO8601(_ string: String) -> Date? {
        CachedISO8601Parser.parse(string)
    }
}
