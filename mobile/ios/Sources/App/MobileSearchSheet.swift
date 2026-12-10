import Foundation
import SupervisorChannelsKit
import SwiftUI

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
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: raw) { return date }
        let standard = ISO8601DateFormatter()
        standard.formatOptions = [.withInternetDateTime]
        return standard.date(from: raw)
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

struct MobileSearchSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var query = ""
    @State private var scope: MobileSearchScope = .all
    @State private var remoteFleetHits: [FleetSearchHit] = []
    @State private var remoteCodingHits: [CodingSearchHit] = []
    @State private var isSearchingRemote = false
    @State private var loadingCodingChatID: String?
    @State private var openedCodingRoute: CodingChatRoute?
    @State private var codingLoadError: String?
    @State private var failedCodingTarget: (chatId: String, eventId: String?)?
    @FocusState private var searchFocused: Bool

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var threadsByKey: [String: FleetThread] {
        Dictionary(
            uniqueKeysWithValues: (model.latestFleetState?.snapshot?.threads ?? []).map { ($0.key, $0) }
        )
    }

    private var rankedResults: [MobileSearchResultItem] {
        let local = MobileSearchRanking.localMatches(
            query: trimmedQuery,
            fleetState: model.latestFleetState,
            hierarchy: model.latestFleetHierarchy,
            snapshot: model.snapshot,
            workspaceTasks: model.workspace.tasks
        )
        let fleetMapped = trimmedQuery.isEmpty ? [] : remoteFleetHits.map {
            MobileSearchRanking.fromFleetHit($0, threadsByKey: threadsByKey, query: trimmedQuery)
        }
        let codingMapped = trimmedQuery.isEmpty ? [] : remoteCodingHits.map {
            MobileSearchRanking.fromCodingHit($0, query: trimmedQuery)
        }
        return MobileSearchRanking.rankAndDeduplicate(local + fleetMapped + codingMapped, scope: scope)
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        NavigationStack {
            VStack(spacing: 0) {
                searchHeader
                Rectangle()
                    .fill(Theme.edge)
                    .frame(height: Theme.hairlineWidth)
                if let codingLoadError {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(Theme.caution)
                        Text(codingLoadError)
                            .font(.caption)
                            .foregroundStyle(Theme.ink)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        if let failedCodingTarget {
                            Button("Retry") {
                                Task { await openCodingChat(chatId: failedCodingTarget.chatId, eventId: failedCodingTarget.eventId) }
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentPalette.onAccentColor)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(accentPalette.color, in: Capsule())
                            .buttonStyle(.plain)
                        }
                        Button {
                            self.codingLoadError = nil
                            self.failedCodingTarget = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, Theme.gutter)
                    .padding(.vertical, 8)
                    .background(Theme.caution.opacity(0.12))
                }
                resultsList
            }
            .background(Theme.canvas)
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(item: $openedCodingRoute) { route in
                CodingChatDetailView(initialChat: route.chat, targetEventId: route.targetEventId)
            }
            .onAppear {
                searchFocused = true
                Task { await model.refreshFleet() }
            }
            .task(id: "\(trimmedQuery)|\(scope.rawValue)") {
                guard !trimmedQuery.isEmpty, !model.isOnPhone else {
                    remoteFleetHits = []
                    remoteCodingHits = []
                    isSearchingRemote = false
                    return
                }
                try? await Task.sleep(for: .milliseconds(150))
                guard !Task.isCancelled else { return }
                isSearchingRemote = true
                defer { isSearchingRemote = false }

                let q = trimmedQuery
                async let fleetCall: [FleetSearchHit] = {
                    do {
                        return try await model.client.fleetSearch(query: q, limit: 25).results
                    } catch {
                        return []
                    }
                }()
                async let codingCall: [CodingSearchHit] = {
                    do {
                        return try await model.client.codingSearch(query: q, includeArchived: true)
                    } catch {
                        return []
                    }
                }()
                let (fleetRes, codingRes) = await (fleetCall, codingCall)
                guard !Task.isCancelled, trimmedQuery == q else { return }
                remoteFleetHits = fleetRes
                remoteCodingHits = codingRes
            }
        }
        .accessibilityIdentifier("mobile-search-sheet")
    }

    private var searchHeader: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: Theme.iconSize, weight: .medium))
                        .foregroundStyle(Theme.muted)
                    TextField(
                        scope == .deepTranscripts
                            ? "Search transcripts across Paseo, Codex, Claude…"
                            : "Jump to projects, agents, transcripts, tasks…",
                        text: $query
                    )
                    .focused($searchFocused)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .font(.subheadline)
                    .foregroundStyle(Theme.ink)
                    .accessibilityIdentifier("mobile-search-input")

                    if isSearchingRemote {
                        ProgressView()
                            .controlSize(.mini)
                    } else if !query.isEmpty {
                        Button {
                            query = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 14))
                                .foregroundStyle(Theme.muted)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear search")
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                        .strokeBorder(searchFocused ? accentPalette.color.opacity(0.6) : Theme.edge, lineWidth: Theme.hairlineWidth)
                )

                Button("Cancel") {
                    dismiss()
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.ink)
                .buttonStyle(.plain)
                .accessibilityIdentifier("mobile-search-cancel")
            }

            HStack(spacing: 8) {
                ForEach(MobileSearchScope.allCases) { item in
                    let selected = scope == item
                    Button {
                        scope = item
                    } label: {
                        Text(item.rawValue)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(selected ? accentPalette.color : Theme.surfaceFill, in: Capsule())
                            .foregroundStyle(selected ? accentPalette.onAccentColor : Theme.ink)
                            .overlay(
                                Capsule()
                                    .strokeBorder(selected ? Color.clear : Theme.edge, lineWidth: Theme.hairlineWidth)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("mobile-search-scope-\(item.rawValue.lowercased().replacingOccurrences(of: " ", with: "-"))")
                }
                Spacer()
                Text("Newest first")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.horizontal, Theme.gutter)
        .padding(.top, 14)
        .padding(.bottom, 10)
        .background(Theme.surface)
    }

    @ViewBuilder
    private var resultsList: some View {
        let items = rankedResults
        if items.isEmpty {
            VStack(spacing: 10) {
                Spacer(minLength: 48)
                if isSearchingRemote {
                    ProgressView("Searching transcripts…")
                        .font(.subheadline)
                        .foregroundStyle(Theme.muted)
                } else {
                    Image(systemName: "magnifyingglass")
                        .font(.title2)
                        .foregroundStyle(Theme.muted.opacity(0.7))
                    Text(trimmedQuery.isEmpty ? "Recent projects and sessions appear here" : "No matches for \"\(trimmedQuery)\"")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.ink)
                    Text("Search across Paseo, Codex, Claude Code, Conductor, Antigravity, OpenCode, Needs You, and Tasks.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 32)
                }
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVStack(spacing: 6) {
                    HStack {
                        Text(trimmedQuery.isEmpty ? "RECENT" : "RESULTS (\(items.count))")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                        Spacer()
                        if isSearchingRemote {
                            Text("Searching deep transcripts…")
                                .font(.caption2)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    .padding(.horizontal, 4)
                    .padding(.top, 4)

                    ForEach(items) { item in
                        Button {
                            handleSelection(item)
                        } label: {
                            resultRow(item)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("mobile-search-result-\(item.id)")
                    }
                }
                .padding(.horizontal, Theme.gutter)
                .padding(.vertical, 10)
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }

    private func resultRow(_ item: MobileSearchResultItem) -> some View {
        HStack(alignment: .top, spacing: 10) {
            leadingIndicator(for: item)
                .padding(.top, 4)

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let age = MobileSearchRanking.relativeAge(item.lastActivityAt) {
                        Text(age)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(Theme.muted)
                    }
                }

                if let snippet = item.snippet?.trimmingCharacters(in: .whitespacesAndNewlines), !snippet.isEmpty {
                    Text(snippet)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }

                HStack(spacing: 6) {
                    if let badge = item.sourceBadge, !badge.isEmpty {
                        Text(badge)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(badgeForeground(for: item))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(badgeBackground(for: item), in: Capsule())
                    }
                    if let subtitle = item.subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption2)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if loadingCodingChatID != nil && loadingCodingChatID == item.codingChatId {
                        ProgressView()
                            .controlSize(.mini)
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
        .contentShape(.rect)
    }

    @ViewBuilder
    private func leadingIndicator(for item: MobileSearchResultItem) -> some View {
        switch item.kind {
        case .session:
            Circle()
                .fill(item.isWaiting ? Theme.caution : (item.isLive ? Theme.live : Theme.muted.opacity(0.45)))
                .frame(width: 8, height: 8)
                .padding(.horizontal, 3)
        case .project:
            Image(systemName: "folder")
                .font(.system(size: Theme.compactIconSize, weight: .medium))
                .foregroundStyle(Theme.muted)
                .frame(width: 14)
        case .decision:
            Image(systemName: "exclamationmark.circle")
                .font(.system(size: Theme.compactIconSize, weight: .semibold))
                .foregroundStyle(Theme.caution)
                .frame(width: 14)
        case .task:
            Image(systemName: "checkmark.circle")
                .font(.system(size: Theme.compactIconSize, weight: .medium))
                .foregroundStyle(Theme.muted)
                .frame(width: 14)
        }
    }

    private func badgeForeground(for item: MobileSearchResultItem) -> Color {
        switch item.kind {
        case .decision: return Theme.caution
        case .session where item.isLive: return accentPalette.color
        default: return Theme.muted
        }
    }

    private func badgeBackground(for item: MobileSearchResultItem) -> Color {
        switch item.kind {
        case .decision: return Theme.caution.opacity(0.14)
        case .session where item.isLive: return accentPalette.color.opacity(0.14)
        default: return Theme.surfaceFill
        }
    }

    private func handleSelection(_ item: MobileSearchResultItem) {
        switch item.kind {
        case .session:
            if let key = item.threadKey, !key.isEmpty {
                model.requestedDirectConversationPreview = AppModel.DirectConversationPreview(
                    key: key,
                    title: item.title,
                    snippet: item.snippet,
                    project: item.projectName
                )
                model.requestedDirectConversationThreadKey = key
                model.requestedChatThread = .supervisor
                model.selectedTab = .chat
                dismiss()
            } else if let chatId = item.codingChatId, !chatId.isEmpty {
                Task { await openCodingChat(chatId: chatId, eventId: item.codingEventId) }
            }
        case .project:
            if let name = item.projectName, !name.isEmpty {
                model.workspaceChannel = .project(name)
            } else {
                model.workspaceChannel = .projects
            }
            model.requestedChatThread = .supervisor
            model.selectedTab = .chat
            dismiss()
        case .decision:
            if let cardId = item.cardId {
                model.requestedFocusCardID = cardId
                model.requestedOpenContextCardID = cardId
            }
            if let threadKey = item.threadKey {
                model.requestedOpenThreadKey = threadKey
            }
            model.requestedChatThread = .supervisor
            model.selectedTab = .chat
            dismiss()
        case .task:
            model.selectedTab = .tasks
            dismiss()
        }
    }

    private func openCodingChat(chatId: String, eventId: String?) async {
        guard loadingCodingChatID == nil else { return }
        loadingCodingChatID = chatId
        codingLoadError = nil
        failedCodingTarget = nil
        defer { loadingCodingChatID = nil }
        do {
            let chat = try await model.client.codingChat(chatId: chatId)
            openedCodingRoute = CodingChatRoute(chat: chat, targetEventId: eventId)
        } catch let daemonError as DaemonError {
            failedCodingTarget = (chatId: chatId, eventId: eventId)
            codingLoadError = "Couldn't open that chat: \(SupervisorFormat.errorCopy(daemonError).headline)"
        } catch {
            failedCodingTarget = (chatId: chatId, eventId: eventId)
            codingLoadError = "Couldn't open that chat (\(error.localizedDescription))."
        }
    }
}
