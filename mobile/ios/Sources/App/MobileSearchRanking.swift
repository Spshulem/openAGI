import Foundation
import SupervisorChannelsKit

enum MobileSearchScope: String, CaseIterable, Identifiable, Sendable {
    case all = "All"
    case deepTranscripts = "Deep Transcripts"

    var id: String { rawValue }
}

enum MobileSearchItemKind: String, Sendable, Equatable {
    case project
    case session
    case decision
    case task
}

struct MobileSearchResultItem: Identifiable, Equatable, Sendable {
    let id: String
    let kind: MobileSearchItemKind
    let title: String
    let subtitle: String?
    let snippet: String?
    let sourceBadge: String?
    let projectName: String?
    let threadKey: String?
    let codingChatId: String?
    let codingEventId: String?
    let cardId: String?
    let taskId: String?
    let isLive: Bool
    let isWaiting: Bool
    let lastActivityAt: Date?
    let relevanceTier: Int
    let isDeepHit: Bool

    var canonicalDedupKey: String {
        if let threadKey = threadKey?.trimmingCharacters(in: .whitespacesAndNewlines), !threadKey.isEmpty {
            return "thread:\(threadKey.lowercased())"
        }
        if let codingChatId = codingChatId?.trimmingCharacters(in: .whitespacesAndNewlines), !codingChatId.isEmpty {
            return "chat:\(codingChatId.lowercased())"
        }
        return id.lowercased()
    }
}

enum MobileSearchRanking {
    static func sourceBadge(forKey key: String?, sourceKind: String? = nil) -> String? {
        let raw: String
        if let sourceKind, !sourceKind.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            raw = sourceKind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        } else if let key, let colon = key.firstIndex(of: ":") {
            raw = String(key[..<colon]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        } else {
            return nil
        }

        switch raw {
        case "paseo": return "Paseo"
        case "codex", "codex_cli", "codex_app": return "Codex"
        case "claude", "claude_code", "claude-code": return "Claude"
        case "conductor": return "Conductor"
        case "antigravity": return "Antigravity"
        case "opencode", "open_code": return "OpenCode"
        case "cursor": return "Cursor"
        case "direct": return "OpenAGI"
        default:
            return raw.isEmpty ? nil : raw.prefix(1).uppercased() + raw.dropFirst()
        }
    }

    static func relativeAge(_ date: Date?, now: Date = Date()) -> String? {
        guard let date else { return nil }
        let seconds = max(0, Int(now.timeIntervalSince(date)))
        if seconds < 60 { return "now" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h" }
        let days = hours / 24
        if days < 14 { return "\(days)d" }
        let weeks = days / 7
        if weeks < 8 { return "\(weeks)w" }
        let months = days / 30
        return "\(max(1, months))mo"
    }

    static func parseISODate(_ raw: String?) -> Date? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        return CachedISO8601Parser.parse(raw, allowDateOnly: true)
    }

    static func relevanceTier(query: String, primary: String, secondary: [String?] = [], deepText: String? = nil) -> Int? {
        let lower = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return 3 }
        let primaryLower = primary.lowercased()
        if primaryLower == lower || primaryLower.hasPrefix(lower) {
            return 0
        }
        if primaryLower.contains(lower) {
            return 1
        }
        for candidate in secondary {
            if let value = candidate?.lowercased(), value.contains(lower) {
                return 1
            }
        }
        if let deepLower = deepText?.lowercased(), deepLower.contains(lower) {
            return 2
        }
        return nil
    }

    static func localMatches(
        query: String,
        fleetState: FleetState?,
        hierarchy: FleetHierarchyResponse?,
        snapshot: Snapshot?,
        workspaceTasks: [String: [TaskRecord]]
    ) -> [MobileSearchResultItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var results: [MobileSearchResultItem] = []

        // 1. Projects
        var seenProjects = Set<String>()
        for project in hierarchy?.projects ?? [] {
            let name = SupervisorChannelGrouping.normalizeProject(explicit: project.name, repo: project.repo)
            guard !name.isEmpty, seenProjects.insert(name.lowercased()).inserted else { continue }
            let themeText = project.themes.map(\.name).joined(separator: " ")
            guard let tier = relevanceTier(
                query: trimmed,
                primary: name,
                secondary: [project.repo, project.monitoringHeadline, themeText]
            ) else { continue }
            let latestThreadDate = (fleetState?.snapshot?.threads ?? [])
                .filter {
                    SupervisorChannelGrouping.normalizeProject(explicit: $0.project, repo: $0.repo, workspace: $0.workspace)
                        .caseInsensitiveCompare(name) == .orderedSame
                }
                .compactMap(\.lastActivityAt)
                .max()
            let subtitle: String = {
                var parts: [String] = []
                if project.counts.running > 0 { parts.append("\(project.counts.running) running") }
                if project.needsYouCount > 0 { parts.append("\(project.needsYouCount) waiting") }
                if parts.isEmpty { parts.append("\(project.counts.total) chats") }
                return parts.joined(separator: " · ")
            }()
            results.append(MobileSearchResultItem(
                id: "project:\(name.lowercased())",
                kind: .project,
                title: "# \(name)",
                subtitle: subtitle,
                snippet: project.monitoringHeadline,
                sourceBadge: "Project",
                projectName: name,
                threadKey: nil,
                codingChatId: nil,
                codingEventId: nil,
                cardId: nil,
                taskId: nil,
                isLive: project.counts.running > 0,
                isWaiting: project.needsYouCount > 0,
                lastActivityAt: latestThreadDate,
                relevanceTier: tier,
                isDeepHit: false
            ))
        }

        // Also surface projects inferred from threads if hierarchy hasn't loaded yet.
        let threads = fleetState?.snapshot?.threads ?? []
        for thread in threads {
            let name = SupervisorChannelGrouping.normalizeProject(explicit: thread.project, repo: thread.repo, workspace: thread.workspace)
            guard !name.isEmpty, name.lowercased() != "general", seenProjects.insert(name.lowercased()).inserted else { continue }
            guard let tier = relevanceTier(query: trimmed, primary: name, secondary: [thread.repo]) else { continue }
            let matching = threads.filter {
                SupervisorChannelGrouping.normalizeProject(explicit: $0.project, repo: $0.repo, workspace: $0.workspace)
                    .caseInsensitiveCompare(name) == .orderedSame
            }
            let running = matching.filter { $0.live || $0.state == "running" || $0.state == "local-verify" }.count
            results.append(MobileSearchResultItem(
                id: "project:\(name.lowercased())",
                kind: .project,
                title: "# \(name)",
                subtitle: running > 0 ? "\(running) running · \(matching.count) sessions" : "\(matching.count) sessions",
                snippet: nil,
                sourceBadge: "Project",
                projectName: name,
                threadKey: nil,
                codingChatId: nil,
                codingEventId: nil,
                cardId: nil,
                taskId: nil,
                isLive: running > 0,
                isWaiting: matching.contains { FleetHealth.of($0) == .red },
                lastActivityAt: matching.compactMap(\.lastActivityAt).max(),
                relevanceTier: tier,
                isDeepHit: false
            ))
        }

        // 2. Live Agent Sessions
        for thread in threads {
            let title = SupervisorFormat.name(thread)
            let project = SupervisorChannelGrouping.normalizeProject(explicit: thread.project, repo: thread.repo, workspace: thread.workspace)
            guard let tier = relevanceTier(
                query: trimmed,
                primary: title,
                secondary: [project, thread.repo, thread.branch, thread.pr?.ref, thread.key],
                deepText: thread.lastAgentText ?? thread.reason
            ) else { continue }
            let health = FleetHealth.of(thread)
            let isLive = thread.live || thread.state == "running" || thread.state == "local-verify"
            let isWaiting = health == .red || thread.state == "needs-human" || thread.state == "ready-needs-human"
            let metaParts = [
                project != "General" ? "#\(project)" : nil,
                thread.branch,
                SupervisorFormat.prNumber(thread.pr?.ref)
            ].compactMap { $0 }.filter { !$0.isEmpty }
            results.append(MobileSearchResultItem(
                id: "session:\(thread.key)",
                kind: .session,
                title: title,
                subtitle: metaParts.isEmpty ? SupervisorFormat.stateLabel(thread.state) : metaParts.joined(separator: " · "),
                snippet: thread.lastAgentText,
                sourceBadge: sourceBadge(forKey: thread.key),
                projectName: project,
                threadKey: thread.key,
                codingChatId: nil,
                codingEventId: nil,
                cardId: nil,
                taskId: nil,
                isLive: isLive,
                isWaiting: isWaiting,
                lastActivityAt: thread.lastActivityAt,
                relevanceTier: tier,
                isDeepHit: false
            ))
        }

        // 3. Needs You Decisions
        if let fleetState {
            for card in SupervisorFormat.allActionableCards(fleetState) {
                let headline = card.decisionHeadline ?? card.headline
                let project = SupervisorChannelGrouping.normalizeProject(explicit: card.project, repo: card.repo, workspace: card.workspace)
                guard let tier = relevanceTier(
                    query: trimmed,
                    primary: headline,
                    secondary: [project, card.kindLabel, card.prRef, card.sessionTitle],
                    deepText: card.summary ?? card.agentSummary
                ) else { continue }
                let meta = [
                    project != "General" ? "#\(project)" : nil,
                    card.kindLabel,
                    SupervisorFormat.prNumber(card.prRef)
                ].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                results.append(MobileSearchResultItem(
                    id: "decision:\(card.id)",
                    kind: .decision,
                    title: headline,
                    subtitle: meta.isEmpty ? "Needs you" : meta,
                    snippet: card.summary ?? card.agentSummary,
                    sourceBadge: "Needs You",
                    projectName: project,
                    threadKey: card.threadKey ?? card.threadKeys.first,
                    codingChatId: nil,
                    codingEventId: nil,
                    cardId: card.id,
                    taskId: nil,
                    isLive: false,
                    isWaiting: true,
                    lastActivityAt: card.noticedAt,
                    relevanceTier: tier,
                    isDeepHit: false
                ))
            }
        }

        // 4. Today & Saved Tasks
        var seenTaskIDs = Set<String>()
        for item in snapshot?.visibleToday ?? [] {
            guard seenTaskIDs.insert(item.id).inserted else { continue }
            guard let tier = relevanceTier(query: trimmed, primary: item.title, secondary: [item.overdue ? "overdue" : "today"]) else { continue }
            results.append(MobileSearchResultItem(
                id: "task:\(item.id)",
                kind: .task,
                title: item.title,
                subtitle: item.overdue ? "Today · Overdue" : "Today",
                snippet: nil,
                sourceBadge: "Task",
                projectName: nil,
                threadKey: nil,
                codingChatId: nil,
                codingEventId: nil,
                cardId: nil,
                taskId: item.id,
                isLive: false,
                isWaiting: item.overdue,
                lastActivityAt: snapshot?.fetchedAt,
                relevanceTier: tier,
                isDeepHit: false
            ))
        }
        for task in workspaceTasks.values.flatMap({ $0 }) {
            guard !["completed", "cancelled"].contains(task.status.lowercased()),
                  seenTaskIDs.insert(task.id).inserted else { continue }
            guard let tier = relevanceTier(
                query: trimmed,
                primary: task.title,
                secondary: [task.bucket, task.sourceMeta?.project] + task.tags
            ) else { continue }
            let sub = [task.sourceMeta?.project.map { "#\($0)" }, task.bucket.replacingOccurrences(of: "_", with: " ").capitalized]
                .compactMap { $0 }
                .joined(separator: " · ")
            results.append(MobileSearchResultItem(
                id: "task:\(task.id)",
                kind: .task,
                title: task.title,
                subtitle: sub,
                snippet: nil,
                sourceBadge: "Task",
                projectName: task.sourceMeta?.project,
                threadKey: task.sourceMeta?.threadKey,
                codingChatId: nil,
                codingEventId: nil,
                cardId: nil,
                taskId: task.id,
                isLive: false,
                isWaiting: false,
                lastActivityAt: task.updatedAt ?? task.dueDate,
                relevanceTier: tier,
                isDeepHit: false
            ))
        }

        return results
    }

    static func fromFleetHit(_ hit: FleetSearchHit, threadsByKey: [String: FleetThread], query: String) -> MobileSearchResultItem {
        let matchedThread = threadsByKey[hit.key]
        let title = hit.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? hit.title!
            : (matchedThread.map(SupervisorFormat.name) ?? SupervisorFormat.formatOpaqueKey(hit.key))
        let project = SupervisorChannelGrouping.normalizeProject(
            explicit: matchedThread?.project,
            repo: hit.repo ?? matchedThread?.repo,
            workspace: hit.workspace ?? matchedThread?.workspace
        )
        let tier = relevanceTier(
            query: query,
            primary: title,
            secondary: [project, hit.repo, hit.branch, hit.prRef],
            deepText: hit.snippet
        ) ?? 2
        let health = matchedThread.map(FleetHealth.of)
        let isLive = hit.live || matchedThread?.live == true || hit.state == "running" || hit.state == "local-verify"
        let isWaiting = health == .red || hit.state == "needs-human" || hit.state == "ready-needs-human"
        let meta = [
            project != "General" ? "#\(project)" : nil,
            hit.branch ?? matchedThread?.branch,
            SupervisorFormat.prNumber(hit.prRef ?? matchedThread?.pr?.ref)
        ].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        return MobileSearchResultItem(
            id: "session:\(hit.key)",
            kind: .session,
            title: title,
            subtitle: meta.isEmpty ? SupervisorFormat.stateLabel(hit.state) : meta,
            snippet: hit.snippet ?? matchedThread?.lastAgentText,
            sourceBadge: sourceBadge(forKey: hit.key),
            projectName: project,
            threadKey: hit.key,
            codingChatId: nil,
            codingEventId: nil,
            cardId: nil,
            taskId: nil,
            isLive: isLive,
            isWaiting: isWaiting,
            lastActivityAt: matchedThread?.lastActivityAt,
            relevanceTier: tier,
            isDeepHit: true
        )
    }

    static func fromCodingHit(_ hit: CodingSearchHit, query: String) -> MobileSearchResultItem {
        let badge = sourceBadge(forKey: hit.chatId, sourceKind: hit.sourceKind) ?? "Archive"
        let date = parseISODate(hit.ts)
        let cleanedSnippet = hit.snippet.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = cleanedSnippet.isEmpty ? "\(badge) transcript" : String(cleanedSnippet.prefix(72))
        let tier = relevanceTier(
            query: query,
            primary: title,
            secondary: [hit.projectId, hit.sourceKind],
            deepText: cleanedSnippet
        ) ?? 2
        return MobileSearchResultItem(
            id: "coding:\(hit.chatId):\(hit.eventId)",
            kind: .session,
            title: title,
            subtitle: hit.archived ? "Archived transcript" : "Transcript match",
            snippet: cleanedSnippet,
            sourceBadge: badge,
            projectName: nil,
            threadKey: nil,
            codingChatId: hit.chatId,
            codingEventId: hit.eventId,
            cardId: nil,
            taskId: nil,
            isLive: false,
            isWaiting: false,
            lastActivityAt: date,
            relevanceTier: tier,
            isDeepHit: true
        )
    }

    static func rankAndDeduplicate(
        _ items: [MobileSearchResultItem],
        scope: MobileSearchScope = .all
    ) -> [MobileSearchResultItem] {
        var byKey: [String: MobileSearchResultItem] = [:]
        for item in items {
            let key = item.canonicalDedupKey
            if let existing = byKey[key] {
                let newerDate: Date? = {
                    switch (existing.lastActivityAt, item.lastActivityAt) {
                    case let (a?, b?): return max(a, b)
                    case let (a?, nil): return a
                    case let (nil, b?): return b
                    case (nil, nil): return nil
                    }
                }()
                let preferredSnippet: String? = {
                    if item.isDeepHit, let s = item.snippet, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        return s
                    }
                    if let s = existing.snippet, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        return s
                    }
                    return item.snippet
                }()
                let bestTitle = existing.title.count >= item.title.count && !existing.isDeepHit ? existing.title : item.title
                byKey[key] = MobileSearchResultItem(
                    id: existing.id,
                    kind: existing.kind,
                    title: bestTitle,
                    subtitle: existing.subtitle ?? item.subtitle,
                    snippet: preferredSnippet,
                    sourceBadge: existing.sourceBadge ?? item.sourceBadge,
                    projectName: existing.projectName ?? item.projectName,
                    threadKey: existing.threadKey ?? item.threadKey,
                    codingChatId: existing.codingChatId ?? item.codingChatId,
                    codingEventId: existing.codingEventId ?? item.codingEventId,
                    cardId: existing.cardId ?? item.cardId,
                    taskId: existing.taskId ?? item.taskId,
                    isLive: existing.isLive || item.isLive,
                    isWaiting: existing.isWaiting || item.isWaiting,
                    lastActivityAt: newerDate,
                    relevanceTier: min(existing.relevanceTier, item.relevanceTier),
                    isDeepHit: existing.isDeepHit || item.isDeepHit
                )
            } else {
                byKey[key] = item
            }
        }

        let filtered: [MobileSearchResultItem]
        switch scope {
        case .all:
            filtered = Array(byKey.values)
        case .deepTranscripts:
            filtered = byKey.values.filter { $0.kind == .session }
        }

        return filtered.sorted { lhs, rhs in
            if lhs.relevanceTier != rhs.relevanceTier {
                return lhs.relevanceTier < rhs.relevanceTier
            }
            let lhsDate = lhs.lastActivityAt ?? .distantPast
            let rhsDate = rhs.lastActivityAt ?? .distantPast
            if lhsDate != rhsDate {
                return lhsDate > rhsDate
            }
            if lhs.isLive != rhs.isLive {
                return lhs.isLive
            }
            if lhs.isWaiting != rhs.isWaiting {
                return lhs.isWaiting
            }
            return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
        }
    }
}
