import Foundation
import SupervisorChannelsKit
import SwiftUI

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
            (model.latestFleetState?.snapshot?.threads ?? []).map { ($0.key, $0) },
            uniquingKeysWith: { first, _ in first }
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
        let lookup = threadsByKey
        let fleetMapped = trimmedQuery.isEmpty ? [] : remoteFleetHits.map {
            MobileSearchRanking.fromFleetHit($0, threadsByKey: lookup, query: trimmedQuery)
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
                try? await Task.sleep(for: .milliseconds(250))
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
            model.selectedTab = .today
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
