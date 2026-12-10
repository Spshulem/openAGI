import SupervisorChannelsKit
import SwiftUI

enum OwnerRequestFilter: String, CaseIterable, Identifiable, Equatable, Sendable {
    case open = "All Open"
    case waitingOnYou = "Needs You"
    case movingForward = "In Progress"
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
    var onSendToSupervisor: ((String) -> Void)? = nil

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
            if let reply = req.lastReply?.lowercased(), reply.contains(query) { return true }
            if let pr = req.prRef?.lowercased(), pr.contains(query) { return true }
            return false
        }
    }

    private struct RequestBucketSection: Identifiable {
        let title: String
        let items: [FleetOwnerRequest]
        var id: String { title }
    }

    private static let bucketOrder = ["Today", "Yesterday", "This Week", "Earlier"]

    private static func bucket(for isoDate: String?, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let isoDate, !isoDate.isEmpty, let date = CachedISO8601Parser.parse(isoDate) else {
            return "Earlier"
        }
        if calendar.isDateInToday(date) {
            return "Today"
        }
        if calendar.isDateInYesterday(date) {
            return "Yesterday"
        }
        if let sevenDaysAgo = calendar.date(byAdding: .day, value: -7, to: calendar.startOfDay(for: now)),
           date >= sevenDaysAgo {
            return "This Week"
        }
        return "Earlier"
    }

    private func groupedRequests(_ items: [FleetOwnerRequest]) -> [RequestBucketSection] {
        var buckets: [String: [FleetOwnerRequest]] = [:]
        let now = Date()
        let calendar = Calendar.current
        for req in items {
            let key = Self.bucket(for: req.updatedAt ?? req.createdAt, now: now, calendar: calendar)
            buckets[key, default: []].append(req)
        }
        return Self.bucketOrder.compactMap { title in
            guard let sectionItems = buckets[title], !sectionItems.isEmpty else { return nil }
            return RequestBucketSection(title: title, items: sectionItems)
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
                        let sections = groupedRequests(visible)
                        ForEach(sections) { section in
                            HStack(spacing: 6) {
                                Text("\(section.title) · \(section.items.count)")
                                    .font(.caption2.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(Theme.muted)
                                    .textCase(.uppercase)
                                Rectangle()
                                    .fill(Theme.edge)
                                    .frame(height: Theme.hairlineWidth)
                            }
                            .padding(.top, section.id == sections.first?.id ? 2 : 6)
                            .padding(.horizontal, 2)

                            ForEach(section.items) { req in
                                let isUpdating = model.updatingRequestIDs.contains(req.id)
                                OwnerRequestCardView(
                                    request: req,
                                    isUpdating: isUpdating,
                                    onSendToSupervisor: { prompt in
                                        sendToSupervisor(prompt)
                                    },
                                    onUpdateStatus: { status in
                                        Task { @MainActor in
                                            _ = await model.updateRequestStatus(id: req.id, status: status)
                                        }
                                    },
                                    onOpenThread: { threadKey in
                                        openThread(threadKey)
                                    },
                                    onJumpInSupervisor: { messageID in
                                        jumpInSupervisor(messageID: messageID)
                                    }
                                )
                            }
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
                            Task { @MainActor in
                                await model.refreshRequests(force: true)
                            }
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
                    ? "Substantive requests you send to Supervisor are tracked here with live handoff status and 1-tap follow-up actions."
                    : "Try switching stage filters or clearing your search."
            )
            .font(.caption)
            .foregroundStyle(Theme.muted)
            .multilineTextAlignment(.center)
            if selectedFilter != .open || !searchText.isEmpty {
                Button("Show All Open") {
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

    private func sendToSupervisor(_ prompt: String) {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let onSendToSupervisor {
            onSendToSupervisor(trimmed)
            return
        }
        let supervisorConv = model.conversations.selected(.supervisor)
        Task { @MainActor in
            await supervisorConv.send(trimmed)
        }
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

// MARK: - Actionable Request Card

private struct OwnerRequestCardView: View {
    let request: FleetOwnerRequest
    let isUpdating: Bool
    let onSendToSupervisor: (String) -> Void
    let onUpdateStatus: (String) -> Void
    let onOpenThread: (String) -> Void
    let onJumpInSupervisor: (String?) -> Void

    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var showReplyBox: Bool = false
    @State private var replyDraft: String = ""
    @State private var showFullReply: Bool = false
    @State private var sentConfirmation: String? = nil

    private var stageInfo: (label: String, color: Color) {
        if request.isDismissed {
            return ("Dismissed", Theme.muted)
        }
        if request.isDone {
            return ("Done", Color.green)
        }
        switch request.normalizedStage {
        case "moving_forward":
            return ("In Progress", accentPalette.color)
        default:
            return ("Needs You", Theme.caution)
        }
    }

    private var isReadyToVerify: Bool {
        !request.isDone && request.normalizedStage == "moving_forward" && request.readyToVerify == true
    }

    private var projectPrefix: String {
        guard let proj = request.project?.trimmingCharacters(in: .whitespacesAndNewlines), !proj.isEmpty else {
            return ""
        }
        return "[#\(proj)] "
    }

    private var resolvedSuggestedAction: FleetOwnerRequestAction? {
        guard !request.isDone else { return nil }
        if let first = request.suggestedActions.first {
            return first
        }
        let prefix = projectPrefix
        let prSuffix = request.prRef.map { " (\($0))" } ?? ""
        if let qid = request.questionId, !qid.isEmpty {
            return FleetOwnerRequestAction(
                id: "fallback-review-\(request.id)",
                label: "Review Decision",
                kind: "review_decision",
                prompt: "\(prefix)Walk me through the open decision (\(qid)) for this request and recommend the best option: \(request.summary)\(prSuffix)"
            )
        }
        let isBlockedStatus = request.status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "blocked"
        if request.handoffConfirmed == false || isBlockedStatus {
            return FleetOwnerRequestAction(
                id: "fallback-retry-\(request.id)",
                label: "Retry Handoff",
                kind: "retry",
                prompt: "\(prefix)Retry handing off and executing this request, and confirm the owning agent is actively running: \(request.summary)\(prSuffix)"
            )
        }
        if request.normalizedStage == "waiting_on_you" {
            return FleetOwnerRequestAction(
                id: "fallback-nudge-\(request.id)",
                label: "Nudge Supervisor",
                kind: "nudge",
                prompt: "\(prefix)Give me a concrete status update and move this request forward: \(request.summary)\(prSuffix)"
            )
        }
        return FleetOwnerRequestAction(
            id: "fallback-status-\(request.id)",
            label: "Check Progress",
            kind: "status",
            prompt: "\(prefix)What is the current live status and ETA for this request? \(request.summary)\(prSuffix)"
        )
    }

    private var canSendReply: Bool {
        !replyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private struct RequestBucketSection: Identifiable {
        let title: String
        let items: [FleetOwnerRequest]
        var id: String { title }
    }

    private static let bucketOrder = ["Today", "Yesterday", "This Week", "Earlier"]

    private static func bucket(for isoDate: String?, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let isoDate, !isoDate.isEmpty, let date = CachedISO8601Parser.parse(isoDate) else {
            return "Earlier"
        }
        if calendar.isDateInToday(date) {
            return "Today"
        }
        if calendar.isDateInYesterday(date) {
            return "Yesterday"
        }
        if let sevenDaysAgo = calendar.date(byAdding: .day, value: -7, to: calendar.startOfDay(for: now)),
           date >= sevenDaysAgo {
            return "This Week"
        }
        return "Earlier"
    }

    private func groupedRequests(_ items: [FleetOwnerRequest]) -> [RequestBucketSection] {
        var buckets: [String: [FleetOwnerRequest]] = [:]
        let now = Date()
        let calendar = Calendar.current
        for req in items {
            let key = Self.bucket(for: req.updatedAt ?? req.createdAt, now: now, calendar: calendar)
            buckets[key, default: []].append(req)
        }
        return Self.bucketOrder.compactMap { title in
            guard let sectionItems = buckets[title], !sectionItems.isEmpty else { return nil }
            return RequestBucketSection(title: title, items: sectionItems)
        }
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        let borderColor: Color = (!request.isDone && request.normalizedStage == "waiting_on_you")
            ? Theme.caution.opacity(0.32)
            : Theme.edge

        VStack(alignment: .leading, spacing: 8) {
            headerRow

            Text(request.summary)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(request.isDone ? Theme.muted : Theme.ink)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)

            if let reason = request.statusReason, !reason.isEmpty {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let reply = request.lastReply, !reply.isEmpty {
                lastReplySection(reply)
            }

            if !request.isDone {
                primaryActionRow
            }

            if showReplyBox {
                inlineReplyBox
            }

            linksAndStatusRow
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(borderColor, lineWidth: Theme.hairlineWidth)
        )
        .accessibilityIdentifier("owner-request-card-\(request.id)")
    }

    private var headerRow: some View {
        let info = stageInfo
        let age = requestRelativeAge(request.updatedAt ?? request.createdAt)

        return HStack(spacing: 6) {
            Text(info.label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(info.color)
                .padding(.horizontal, 7)
                .padding(.vertical, 2.5)
                .background(info.color.opacity(0.14), in: Capsule())
                .fixedSize(horizontal: true, vertical: false)

            if let proj = request.project, !proj.isEmpty {
                Text("#\(proj)")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Theme.surfaceFill, in: Capsule())
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if let age {
                Text(age == "now" ? "now" : "\(age) ago")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    private func lastReplySection(_ reply: String) -> some View {
        Button {
            withAnimation(.easeOut(duration: 0.15)) {
                showFullReply.toggle()
            }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 4) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(accentPalette.color)
                    Text("Supervisor")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                    Spacer(minLength: 4)
                    Text(showFullReply ? "Less" : "Expand")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(accentPalette.color.opacity(0.85))
                }

                Text(reply)
                    .font(.caption)
                    .foregroundStyle(Theme.ink.opacity(0.86))
                    .multilineTextAlignment(.leading)
                    .lineLimit(showFullReply ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surfaceFill.opacity(0.75), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(Theme.edge.opacity(0.65), lineWidth: Theme.hairlineWidth)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("owner-request-last-reply-\(request.id)")
    }

    private var primaryActionRow: some View {
        let suggested = resolvedSuggestedAction
        let isUrgentKind: Bool = {
            let kind = (suggested?.kind ?? "").lowercased()
            return kind == "retry" || kind == "unblock" || kind == "review_decision" || kind == "decision"
        }()
        let actionIcon: String = {
            let kind = (suggested?.kind ?? "").lowercased()
            switch kind {
            case "retry", "unblock", "handoff":
                return "arrow.clockwise"
            case "review_decision", "decision":
                return "checklist"
            case "status", "inspect":
                return "waveform.path.ecg"
            default:
                return "paperplane.fill"
            }
        }()

        return HStack(spacing: 7) {
            if let suggested {
                Button {
                    triggerSuggestedAction(suggested)
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: actionIcon)
                            .font(.system(size: 10.5, weight: .semibold))
                        Text(suggested.label)
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .foregroundStyle(isUrgentKind ? Theme.caution : accentPalette.onAccentColor)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6.5)
                    .background(
                        isUrgentKind ? Theme.caution.opacity(0.16) : accentPalette.color,
                        in: Capsule()
                    )
                    .overlay(
                        Capsule().strokeBorder(
                            isUrgentKind ? Theme.caution.opacity(0.35) : Color.clear,
                            lineWidth: Theme.hairlineWidth
                        )
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("owner-request-suggested-\(request.id)")
            }

            Button {
                withAnimation(.easeOut(duration: 0.15)) {
                    showReplyBox.toggle()
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: showReplyBox ? "xmark" : "bubble.left")
                        .font(.system(size: 10, weight: .semibold))
                    Text("Reply")
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(showReplyBox ? accentPalette.color : Theme.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 6.5)
                .background(
                    showReplyBox ? accentPalette.color.opacity(0.14) : Theme.surfaceFill,
                    in: Capsule()
                )
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityIdentifier("owner-request-reply-toggle-\(request.id)")

            Spacer(minLength: 2)

            if let confirmation = sentConfirmation {
                Text(confirmation)
                    .font(.caption2.weight(.semibold))
                    .lineLimit(1)
                    .foregroundStyle(Color.green)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3.5)
                    .background(Color.green.opacity(0.13), in: Capsule())
                    .fixedSize(horizontal: true, vertical: false)
                    .transition(.opacity)
            }
        }
    }

    private var inlineReplyBox: some View {
        HStack(alignment: .bottom, spacing: 7) {
            TextField("Reply about this request…", text: $replyDraft, axis: .vertical)
                .font(.caption)
                .lineLimit(1...3)
                .textFieldStyle(.plain)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                )
                .submitLabel(.send)
                .onSubmit {
                    submitInlineReply()
                }
                .accessibilityIdentifier("owner-request-reply-input-\(request.id)")

            Button {
                submitInlineReply()
            } label: {
                Text("Send")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(canSendReply ? accentPalette.onAccentColor : Theme.muted)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(
                        canSendReply ? accentPalette.color : Theme.surfaceFill,
                        in: Capsule()
                    )
            }
            .buttonStyle(.plain)
            .disabled(!canSendReply)
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityIdentifier("owner-request-reply-send-\(request.id)")
        }
        .transition(.opacity.combined(with: .move(edge: .top)))
    }

    private var linksAndStatusRow: some View {
        Group {
            if isReadyToVerify {
                VStack(alignment: .leading, spacing: 7) {
                    utilityLinksScrollView
                    HStack(spacing: 6) {
                        Button {
                            onUpdateStatus("done")
                        } label: {
                            HStack(spacing: 3.5) {
                                Image(systemName: "checkmark.circle")
                                    .font(.system(size: 10, weight: .semibold))
                                Text("Looks done? Confirm")
                                    .font(.caption2.weight(.semibold))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(Color.green)
                            .padding(.horizontal, 8.5)
                            .padding(.vertical, 5)
                            .background(Color.green.opacity(0.11), in: Capsule())
                            .overlay(
                                Capsule().strokeBorder(Color.green.opacity(0.28), lineWidth: Theme.hairlineWidth)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(isUpdating)
                        .fixedSize(horizontal: true, vertical: false)
                        .accessibilityIdentifier("owner-request-confirm-done-\(request.id)")

                        Spacer(minLength: 4)

                        statusActionControls
                    }
                }
            } else {
                HStack(spacing: 7) {
                    utilityLinksScrollView
                    statusActionControls
                }
            }
        }
    }

    private var utilityLinksScrollView: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                if let prURL = request.githubURL {
                    Link(destination: prURL) {
                        HStack(spacing: 3.5) {
                            Image(systemName: "arrow.triangle.pull")
                                .font(.system(size: 9.5, weight: .semibold))
                            Text(request.shortPrRef ?? "PR")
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

                if let tk = request.threadKey, !tk.isEmpty {
                    Button {
                        onOpenThread(tk)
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
                    onJumpInSupervisor(request.messageId)
                } label: {
                    HStack(spacing: 3.5) {
                        Image(systemName: "arrow.up.left")
                            .font(.system(size: 9.5, weight: .semibold))
                        Text("Jump")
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
    }

    @ViewBuilder
    private var statusActionControls: some View {
        if isUpdating {
            ProgressView()
                .controlSize(.mini)
                .frame(width: 24, height: 24)
        } else if request.isDone {
            Button {
                onUpdateStatus("open")
            } label: {
                HStack(spacing: 3.5) {
                    Image(systemName: "arrow.uturn.backward")
                        .font(.caption2.weight(.bold))
                    Text("Reopen")
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(Theme.muted)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(Theme.surfaceFill, in: Capsule())
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
        } else {
            HStack(spacing: 5) {
                Button {
                    onUpdateStatus("dismissed")
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .bold))
                        Text("Dismiss")
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Theme.surfaceFill, in: Capsule())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("owner-request-dismiss-\(request.id)")

                Button {
                    onUpdateStatus("done")
                } label: {
                    HStack(spacing: 3.5) {
                        Image(systemName: "checkmark")
                            .font(.caption2.weight(.bold))
                        Text("Done")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(Color.green)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Color.green.opacity(0.13), in: Capsule())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    private func triggerSuggestedAction(_ action: FleetOwnerRequestAction) {
        let loweredKind = action.kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanedPrompt = action.prompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if cleanedPrompt.isEmpty {
            if loweredKind == "open_thread" || loweredKind == "open_chat",
               let tk = request.threadKey, !tk.isEmpty {
                onOpenThread(tk)
                return
            }
            if loweredKind == "jump" || loweredKind == "open_supervisor" {
                onJumpInSupervisor(request.messageId)
                return
            }
            let prSuffix = request.prRef.map { " (\($0))" } ?? ""
            let fallbackPrompt = "\(projectPrefix)\(action.label): \(request.summary)\(prSuffix)"
            onSendToSupervisor(fallbackPrompt)
        } else {
            onSendToSupervisor(cleanedPrompt)
        }

        showSentFeedback("Sent ✓")
        if shouldMarkMovingForward(for: action.kind) {
            onUpdateStatus("moving_forward")
        }
    }

    private func submitInlineReply() {
        let trimmed = replyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let prNote = request.prRef.map { " (\($0))" } ?? ""
        let prompt = "\(projectPrefix)Re: \(request.summary)\(prNote)\n\n\(trimmed)"
        replyDraft = ""
        withAnimation(.easeOut(duration: 0.15)) {
            showReplyBox = false
        }
        onSendToSupervisor(prompt)
        showSentFeedback("Sent ✓")
        if !request.isDone && request.normalizedStage != "moving_forward" {
            onUpdateStatus("moving_forward")
        }
    }

    private func shouldMarkMovingForward(for kind: String) -> Bool {
        guard !request.isDone, request.normalizedStage != "moving_forward" else { return false }
        let lowered = kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lowered {
        case "review_decision", "decision", "status", "inspect":
            return false
        default:
            return true
        }
    }

    private func showSentFeedback(_ text: String) {
        withAnimation(.easeOut(duration: 0.15)) {
            sentConfirmation = text
        }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2.5))
            if sentConfirmation == text {
                withAnimation(.easeOut(duration: 0.2)) {
                    sentConfirmation = nil
                }
            }
        }
    }
}

private func requestRelativeAge(_ iso: String?) -> String? {
    guard let iso, !iso.isEmpty, let date = CachedISO8601Parser.parse(iso) else { return nil }
    let minutes = max(0, Int(Date().timeIntervalSince(date) / 60))
    return RelativeTime.compact(minutes: minutes)
}
