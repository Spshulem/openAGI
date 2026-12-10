import SupervisorChannelsKit
import SwiftUI

enum OwnerRequestFilter: String, CaseIterable, Identifiable, Equatable, Sendable {
    case open = "Open"
    case waitingOnYou = "Waiting on You"
    case movingForward = "Moving Forward"
    case done = "Done"

    var id: String { rawValue }

    func matches(_ req: FleetOwnerRequest) -> Bool {
        switch self {
        case .open:
            return !req.isDone
        case .waitingOnYou:
            return !req.isDone && req.normalizedStage == "waiting_on_you"
        case .movingForward:
            return !req.isDone && req.normalizedStage == "moving_forward"
        case .done:
            return req.isDone
        }
    }
}

struct OwnerRequestsSheet: View {
    var onOpenThread: ((String) -> Void)? = nil
    var onJumpInSupervisor: ((String?) -> Void)? = nil

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.appCanvas) private var canvas
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var selectedFilter: OwnerRequestFilter = .open
    @State private var searchText: String = ""

    private var allRequests: [FleetOwnerRequest] {
        model.latestFleetRequests?.requests ?? []
    }

    private var filteredRequests: [FleetOwnerRequest] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return allRequests.filter { req in
            guard selectedFilter.matches(req) else { return false }
            guard !query.isEmpty else { return true }
            if req.summary.lowercased().contains(query) { return true }
            if let proj = req.project?.lowercased(), proj.contains(query) { return true }
            if let reason = req.statusReason?.lowercased(), reason.contains(query) { return true }
            if let pr = req.prRef?.lowercased(), pr.contains(query) { return true }
            return false
        }
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        let visible = filteredRequests

        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    filterChipsBar

                    if let err = model.requestsError, !err.isEmpty {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(Theme.caution)
                            .padding(.horizontal, 4)
                    }

                    if model.latestFleetRequests == nil && model.isRefreshingRequests {
                        loadingPlaceholder
                    } else if visible.isEmpty {
                        emptyState
                    } else {
                        ForEach(visible) { req in
                            requestCard(req)
                        }
                    }
                }
                .padding(.horizontal, Theme.gutter)
                .padding(.top, 10)
                .padding(.bottom, 24)
            }
            .background(canvas)
            .searchable(text: $searchText, prompt: "Search requests, projects, PRs")
            .refreshable {
                await model.refreshRequests(force: true)
            }
            .navigationTitle("Requests")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if model.isRefreshingRequests {
                        ProgressView().controlSize(.mini)
                    } else {
                        Button {
                            Task { await model.refreshRequests(force: true) }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .accessibilityLabel("Refresh Requests")
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task {
                await model.refreshRequests(force: false)
            }
        }
        .presentationDetents([.large])
        .accessibilityIdentifier("owner-requests-sheet")
    }

    // MARK: - Filter Chips

    private var filterChipsBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                ForEach(OwnerRequestFilter.allCases) { filter in
                    let isSelected = selectedFilter == filter
                    let count = allRequests.filter { filter.matches($0) }.count
                    Button {
                        withAnimation(.easeOut(duration: 0.15)) {
                            selectedFilter = filter
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Text(filter.rawValue)
                                .font(.caption.weight(isSelected ? .semibold : .medium))
                                .lineLimit(1)
                            Text("\(count)")
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .opacity(isSelected ? 0.9 : 0.7)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .foregroundStyle(isSelected ? accentPalette.onAccentColor : Theme.ink)
                        .background(isSelected ? accentPalette.color : Theme.surface, in: Capsule())
                        .overlay(
                            Capsule().strokeBorder(
                                isSelected ? Color.clear : Theme.edge,
                                lineWidth: Theme.hairlineWidth
                            )
                        )
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityIdentifier("owner-requests-filter-\(filter.rawValue.lowercased().replacingOccurrences(of: " ", with: "-"))")
                }
            }
            .padding(.vertical, 1)
        }
    }

    // MARK: - Request Row Card

    private func stagePresentation(for req: FleetOwnerRequest) -> (label: String, color: Color) {
        if req.isDone {
            return ("Done", Color.green)
        }
        switch req.normalizedStage {
        case "moving_forward":
            return ("Moving Forward", accentPalette.color)
        default:
            return ("Waiting on You", Theme.caution)
        }
    }

    private func requestCard(_ req: FleetOwnerRequest) -> some View {
        let stageInfo = stagePresentation(for: req)
        let isUpdating = model.updatingRequestIDs.contains(req.id)

        return VStack(alignment: .leading, spacing: 7) {
            // Top row: Stage pill + Project badge + Relative timestamp
            HStack(spacing: 6) {
                Text(stageInfo.label)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(stageInfo.color)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(stageInfo.color.opacity(0.14), in: Capsule())
                    .fixedSize(horizontal: true, vertical: false)

                if let proj = req.project, !proj.isEmpty {
                    Text("#\(proj)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Theme.surfaceFill, in: Capsule())
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if let age = relativeAge(req.updatedAt ?? req.createdAt) {
                    Text(age == "now" ? "now" : "\(age) ago")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }

            // Summary
            Text(req.summary)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(req.isDone ? Theme.muted : Theme.ink)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)

            // Status reason
            if let reason = req.statusReason, !reason.isEmpty {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // Actions row
            HStack(spacing: 7) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if let prURL = req.githubURL {
                            Link(destination: prURL) {
                                HStack(spacing: 3.5) {
                                    Image(systemName: "arrow.triangle.pull")
                                        .font(.system(size: 9.5, weight: .semibold))
                                    Text(req.shortPrRef ?? "PR")
                                        .font(.caption2.weight(.medium).monospacedDigit())
                                        .lineLimit(1)
                                    Image(systemName: "arrow.up.right")
                                        .font(.system(size: 8.5, weight: .semibold))
                                }
                                .foregroundStyle(Color(red: 0.34, green: 0.65, blue: 1.0))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4.5)
                                .background(Color(red: 0.34, green: 0.65, blue: 1.0).opacity(0.12), in: Capsule())
                            }
                            .fixedSize(horizontal: true, vertical: false)
                        }

                        if let tk = req.threadKey, !tk.isEmpty {
                            Button {
                                openThread(tk)
                            } label: {
                                HStack(spacing: 3.5) {
                                    Image(systemName: "terminal")
                                        .font(.system(size: 9.5, weight: .semibold))
                                    Text("Open Chat")
                                        .font(.caption2.weight(.semibold))
                                }
                                .foregroundStyle(accentPalette.color)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4.5)
                                .background(accentPalette.color.opacity(0.13), in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .fixedSize(horizontal: true, vertical: false)
                        }

                        Button {
                            jumpInSupervisor(messageID: req.messageId)
                        } label: {
                            HStack(spacing: 3.5) {
                                Image(systemName: "arrow.up.left")
                                    .font(.system(size: 9.5, weight: .semibold))
                                Text("Jump in Supervisor")
                                    .font(.caption2.weight(.medium))
                            }
                            .foregroundStyle(Theme.ink)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4.5)
                            .background(Theme.surfaceFill, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                    }
                }

                Button {
                    Task {
                        _ = await model.updateRequestStatus(
                            id: req.id,
                            status: req.isDone ? "open" : "done"
                        )
                    }
                } label: {
                    if isUpdating {
                        ProgressView().controlSize(.mini)
                            .frame(width: 22, height: 22)
                    } else {
                        HStack(spacing: 3.5) {
                            Image(systemName: req.isDone ? "arrow.uturn.backward" : "checkmark")
                                .font(.caption2.weight(.bold))
                            Text(req.isDone ? "Reopen" : "Done")
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(req.isDone ? Theme.muted : Color.green)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(
                            (req.isDone ? Theme.surfaceFill : Color.green.opacity(0.13)),
                            in: Capsule()
                        )
                    }
                }
                .buttonStyle(.plain)
                .disabled(isUpdating)
                .fixedSize(horizontal: true, vertical: false)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(
                    (!req.isDone && req.normalizedStage == "waiting_on_you")
                        ? Theme.caution.opacity(0.32)
                        : Theme.edge,
                    lineWidth: Theme.hairlineWidth
                )
        )
        .accessibilityIdentifier("owner-request-card-\(req.id)")
    }

    private var loadingPlaceholder: some View {
        VStack(spacing: 10) {
            ForEach(0..<4, id: \.self) { _ in
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        RoundedRectangle(cornerRadius: 6).fill(Theme.surfaceFill).frame(width: 90, height: 16)
                        RoundedRectangle(cornerRadius: 6).fill(Theme.surfaceFill).frame(width: 60, height: 16)
                        Spacer()
                    }
                    RoundedRectangle(cornerRadius: 4).fill(Theme.surfaceFill).frame(maxWidth: .infinity).frame(height: 14)
                    RoundedRectangle(cornerRadius: 4).fill(Theme.surfaceFill).frame(width: 180, height: 11)
                }
                .padding(12)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            }
        }
        .redacted(reason: .placeholder)
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            Image(systemName: allRequests.isEmpty ? "checklist" : "line.3.horizontal.decrease.circle")
                .font(.title2)
                .foregroundStyle(Theme.muted)
            Text(allRequests.isEmpty ? "No tracked requests yet" : "No requests in \"\(selectedFilter.rawValue)\"")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.ink)
            Text(
                allRequests.isEmpty
                    ? "Substantive requests you send to Supervisor are tracked here with live handoff status and 1-tap jump back to their turn."
                    : "Try switching stage filters or clearing your search."
            )
            .font(.caption)
            .foregroundStyle(Theme.muted)
            .multilineTextAlignment(.center)
            if selectedFilter != .open || !searchText.isEmpty {
                Button("Show Open Requests") {
                    selectedFilter = .open
                    searchText = ""
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(accentPalette.color)
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 36)
        .padding(.horizontal, 20)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
    }

    private func relativeAge(_ iso: String?) -> String? {
        guard let iso, !iso.isEmpty, let date = CachedISO8601Parser.parse(iso) else { return nil }
        let minutes = max(0, Int(Date().timeIntervalSince(date) / 60))
        return RelativeTime.compact(minutes: minutes)
    }

    private func openThread(_ threadKey: String) {
        if let onOpenThread {
            dismiss()
            onOpenThread(threadKey)
            return
        }
        dismiss()
        model.requestedDirectConversationThreadKey = threadKey
        model.requestedChatThread = .supervisor
        model.selectedTab = .chat
    }

    private func jumpInSupervisor(messageID: String?) {
        if let onJumpInSupervisor {
            dismiss()
            onJumpInSupervisor(messageID)
            return
        }
        dismiss()
        if let messageID, !messageID.isEmpty {
            model.requestedScrollToServerMessageID = messageID
        }
        model.workspaceChannel = .general
        model.requestedChatThread = .supervisor
        model.selectedTab = .chat
    }
}
