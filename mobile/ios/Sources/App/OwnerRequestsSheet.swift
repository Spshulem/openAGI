import SupervisorChannelsKit
import SwiftUI

enum OwnerRequestFilter: String, CaseIterable, Identifiable, Equatable, Sendable {
    case open = "All Open"
    case waitingOnYou = "Needs You"
    case movingForward = "With Supervisor"
    case stalled = "Stalled"
    case done = "Done"

    var id: String { rawValue }

    func matches(_ req: FleetOwnerRequest) -> Bool {
        switch self {
        case .open:
            return !req.isDone && !req.isClosedWithoutProof && !req.isHiddenNoise
        case .waitingOnYou:
            return !req.isDone && !req.isClosedWithoutProof && !req.isHiddenNoise && req.normalizedStage == "waiting_on_you"
        case .movingForward:
            return !req.isDone && !req.isClosedWithoutProof && !req.isHiddenNoise && req.normalizedStage == "moving_forward"
        case .stalled:
            return !req.isDone && !req.isClosedWithoutProof && !req.isHiddenNoise && req.normalizedStage == "stalled"
        case .done:
            return req.isDone || req.isClosedWithoutProof
        }
    }
}

enum OwnerRequestGroupMode: String, CaseIterable, Identifiable, Equatable, Sendable {
    case byProject = "By Project"
    case byDay = "By Day"

    var id: String { rawValue }
}

/// The count the Requests sheet opens to ("All Open" in the saved time
/// window). Entry-point badges use it so they match the list they open,
/// instead of an all-time total (144 on the button, 43 in the sheet).
enum OwnerRequestBadgeCount {
    static let windowStorageKey = "ios.requests.windowDays"

    static func open(_ requests: [FleetOwnerRequest], windowRaw: Int, now: Date = Date()) -> Int {
        let window = OwnerRequestWindow(rawValue: windowRaw) ?? .week
        return requests.reduce(0) { total, req in
            total + ((OwnerRequestFilter.open.matches(req) && window.matches(req, now: now)) ? 1 : 0)
        }
    }
}

enum OwnerRequestWindow: Int, CaseIterable, Identifiable, Equatable, Sendable {
    case today = 1
    case week = 7
    case all = 30

    var id: Int { rawValue }

    var title: String {
        switch self {
        case .today: return "24h"
        case .week: return "7d"
        case .all: return "All"
        }
    }

    func matches(_ req: FleetOwnerRequest, now: Date = Date()) -> Bool {
        if self == .all { return true }
        // Time window filters Done / Closed-without-proof rows ONLY.
        // Open and stalled asks stay visible regardless of age.
        if !req.isDone && !req.isClosedWithoutProof {
            return true
        }
        guard let raw = req.updatedAt ?? req.createdAt, !raw.isEmpty,
              let date = CachedISO8601Parser.parse(raw) else {
            return true
        }
        return now.timeIntervalSince(date) <= TimeInterval(rawValue) * 86_400
    }
}

struct OwnerRequestGroupSection: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let isProjectGroup: Bool
    let isGeneral: Bool
    let waitingOnYouCount: Int
    let items: [FleetOwnerRequest]
}

enum OwnerRequestGrouping {
    private static let bucketOrder = ["Today", "Yesterday", "This Week", "Earlier"]

    static func canonicalProjectKey(_ raw: String?) -> String {
        let trimmed = (raw ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "general" }
        let lowered = trimmed.lowercased()
        if lowered == "general" { return "general" }
        return lowered
    }

    static func bucket(for isoDate: String?, now: Date = Date(), calendar: Calendar = .current) -> String {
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

    private static func preferredDisplayName(_ current: String, _ candidate: String) -> String {
        let cur = current.trimmingCharacters(in: .whitespacesAndNewlines)
        let cand = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        if cur.isEmpty { return cand.isEmpty ? "General" : cand }
        if cand.isEmpty { return cur }
        let curHasUpper = cur.rangeOfCharacter(from: .uppercaseLetters) != nil
        let candHasUpper = cand.rangeOfCharacter(from: .uppercaseLetters) != nil
        if !curHasUpper && candHasUpper { return cand }
        return cur
    }

    static func group(
        _ items: [FleetOwnerRequest],
        mode: OwnerRequestGroupMode,
        pinnedProjectKeys: Set<String> = [],
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> [OwnerRequestGroupSection] {
        switch mode {
        case .byDay:
            var buckets: [String: [FleetOwnerRequest]] = [:]
            for req in items {
                let key = bucket(for: req.updatedAt ?? req.createdAt, now: now, calendar: calendar)
                buckets[key, default: []].append(req)
            }
            return bucketOrder.compactMap { title in
                guard let sectionItems = buckets[title], !sectionItems.isEmpty else { return nil }
                let waitingCount = sectionItems.filter { !$0.isDone && $0.normalizedStage == "waiting_on_you" }.count
                return OwnerRequestGroupSection(
                    id: "day:\(title)",
                    title: title,
                    isProjectGroup: false,
                    isGeneral: false,
                    waitingOnYouCount: waitingCount,
                    items: sectionItems
                )
            }

        case .byProject:
            struct GroupDraft {
                let key: String
                var displayName: String
                var items: [FleetOwnerRequest] = []
                var waitingOnYouCount: Int = 0
                var openCount: Int = 0
                var latestDate: Date? = nil
            }

            let normalizedPinned = Set(pinnedProjectKeys.map { canonicalProjectKey($0) })
            var byKey: [String: GroupDraft] = [:]

            for req in items {
                let rawName = (req.project ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let key = canonicalProjectKey(rawName)
                let display = key == "general" ? "General" : rawName

                var draft = byKey[key] ?? GroupDraft(key: key, displayName: display)
                if key != "general" {
                    draft.displayName = preferredDisplayName(draft.displayName, display)
                }
                draft.items.append(req)
                if !req.isDone {
                    draft.openCount += 1
                    if req.normalizedStage == "waiting_on_you" {
                        draft.waitingOnYouCount += 1
                    }
                }
                if let date = (req.updatedAt ?? req.createdAt).flatMap({ CachedISO8601Parser.parse($0) }) {
                    if let existing = draft.latestDate {
                        if date > existing { draft.latestDate = date }
                    } else {
                        draft.latestDate = date
                    }
                }
                byKey[key] = draft
            }

            let sorted = byKey.values.sorted { lhs, rhs in
                let lhsGeneral = lhs.key == "general"
                let rhsGeneral = rhs.key == "general"
                if lhsGeneral != rhsGeneral { return !lhsGeneral }

                let lhsNeeds = lhs.waitingOnYouCount > 0
                let rhsNeeds = rhs.waitingOnYouCount > 0
                if lhsNeeds != rhsNeeds { return lhsNeeds }
                if lhs.waitingOnYouCount != rhs.waitingOnYouCount {
                    return lhs.waitingOnYouCount > rhs.waitingOnYouCount
                }

                let lhsPinned = normalizedPinned.contains(lhs.key)
                let rhsPinned = normalizedPinned.contains(rhs.key)
                if lhsPinned != rhsPinned { return lhsPinned }

                let lhsOpen = lhs.openCount > 0
                let rhsOpen = rhs.openCount > 0
                if lhsOpen != rhsOpen { return lhsOpen }

                let lhsDate = lhs.latestDate ?? .distantPast
                let rhsDate = rhs.latestDate ?? .distantPast
                if lhsDate != rhsDate { return lhsDate > rhsDate }

                return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
            }

            return sorted.map { draft in
                OwnerRequestGroupSection(
                    id: "project:\(draft.key)",
                    title: draft.displayName,
                    isProjectGroup: true,
                    isGeneral: draft.key == "general",
                    waitingOnYouCount: draft.waitingOnYouCount,
                    items: draft.items
                )
            }
        }
    }
}

struct OwnerRequestsSheet: View {
    var onOpenThread: ((String) -> Void)? = nil
    var onOpenRequestThread: ((FleetOwnerRequest) -> Void)? = nil
    var onReplyToRequest: ((FleetOwnerRequest, String) -> Void)? = nil
    var onJumpInSupervisor: ((String?) -> Void)? = nil
    var onSendToSupervisor: ((String) -> Void)? = nil

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.appCanvas) private var canvas
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @AppStorage("supervisor.requests.groupMode") private var groupMode: OwnerRequestGroupMode = .byProject
    @State private var selectedFilter: OwnerRequestFilter = .open
    @State private var searchText: String = ""
    @State private var collapsedSections: Set<String> = []

    @AppStorage("ios.requests.windowDays") private var selectedWindowRaw: Int = OwnerRequestWindow.week.rawValue

    private var selectedWindow: OwnerRequestWindow {
        OwnerRequestWindow(rawValue: selectedWindowRaw) ?? .week
    }

    private var allRequests: [FleetOwnerRequest] {
        (model.latestFleetRequests?.requests ?? []).filter { selectedWindow.matches($0) }
    }

    private var filteredRequests: [FleetOwnerRequest] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return allRequests.filter { req in
            guard selectedFilter.matches(req) else { return false }
            guard !query.isEmpty else { return true }
            if req.summary.lowercased().contains(query) { return true }
            if let proj = req.project?.lowercased(), proj.contains(query) { return true }
            if let theme = req.theme?.lowercased(), theme.contains(query) { return true }
            if let latest = req.latestSummary?.lowercased(), latest.contains(query) { return true }
            if let reason = req.statusReason?.lowercased(), reason.contains(query) { return true }
            if let reply = req.lastReply?.lowercased(), reply.contains(query) { return true }
            if let pr = req.prRef?.lowercased(), pr.contains(query) { return true }
            if let turns = req.turns, turns.contains(where: { turn in
                turn.summary.lowercased().contains(query)
                    || (turn.replySummary?.lowercased().contains(query) ?? false)
            }) { return true }
            return false
        }
    }

    private var pinnedProjectKeys: Set<String> {
        var keys = Set<String>()
        for proj in model.latestFleetPortfolio?.projects ?? [] where proj.pinned == true {
            keys.insert(OwnerRequestGrouping.canonicalProjectKey(proj.name))
        }
        for proj in model.latestFleetHierarchy?.projects ?? [] where proj.pinned {
            keys.insert(OwnerRequestGrouping.canonicalProjectKey(proj.name))
        }
        return keys
    }

    private func groupedRequests(_ items: [FleetOwnerRequest]) -> [OwnerRequestGroupSection] {
        OwnerRequestGrouping.group(
            items,
            mode: groupMode,
            pinnedProjectKeys: pinnedProjectKeys
        )
    }

    private func toggleSectionCollapse(_ sectionID: String) {
        withAnimation(.easeOut(duration: 0.15)) {
            if collapsedSections.contains(sectionID) {
                collapsedSections.remove(sectionID)
            } else {
                collapsedSections.insert(sectionID)
            }
        }
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        let visible = filteredRequests

        NavigationStack {
            List {
                Section {
                    filterChipsBar
                        .listRowInsets(EdgeInsets(top: 4, leading: Theme.gutter, bottom: 4, trailing: Theme.gutter))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }

                if let err = model.requestsError, !err.isEmpty {
                    Section {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(Theme.caution)
                    }
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }

                if model.latestFleetRequests == nil && model.isRefreshingRequests {
                    Section {
                        loadingPlaceholder
                            .listRowInsets(EdgeInsets(top: 4, leading: Theme.gutter, bottom: 4, trailing: Theme.gutter))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                } else if visible.isEmpty {
                    Section {
                        emptyState
                            .listRowInsets(EdgeInsets(top: 8, leading: Theme.gutter, bottom: 8, trailing: Theme.gutter))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                } else if selectedFilter == .done {
                    let verifiedDone = visible.filter { !$0.isClosedWithoutProof }
                    let closedWithoutProof = visible.filter { $0.isClosedWithoutProof }
                    if !verifiedDone.isEmpty {
                        ForEach(groupedRequests(verifiedDone)) { section in
                            requestSectionView(section, isFirst: section.id == groupedRequests(verifiedDone).first?.id)
                        }
                    }
                    if !closedWithoutProof.isEmpty {
                        let cwpSection = OwnerRequestGroupSection(
                            id: "closed-without-proof",
                            title: "Closed without proof",
                            isProjectGroup: false,
                            isGeneral: false,
                            waitingOnYouCount: 0,
                            items: closedWithoutProof
                        )
                        requestSectionView(cwpSection, isFirst: verifiedDone.isEmpty)
                    }
                } else {
                    let sections = groupedRequests(visible)
                    ForEach(sections) { section in
                        requestSectionView(section, isFirst: section.id == sections.first?.id)
                    }
                }
            }
            .listStyle(.plain)
            .listSectionSeparator(.hidden)
            .scrollContentBackground(.hidden)
            .background(canvas)
            .searchable(
                text: $searchText,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Search requests, projects, PRs"
            )
            .refreshable {
                await model.refreshRequests(force: true)
            }
            .navigationTitle("Requests")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .topBarLeading) {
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

                    Menu {
                        Section("Group by") {
                            ForEach(OwnerRequestGroupMode.allCases) { mode in
                                Button {
                                    withAnimation(.easeOut(duration: 0.15)) {
                                        groupMode = mode
                                    }
                                } label: {
                                    if groupMode == mode {
                                        Label(mode.rawValue, systemImage: "checkmark")
                                    } else {
                                        Text(mode.rawValue)
                                    }
                                }
                                .accessibilityIdentifier("owner-requests-group-\(mode.rawValue.lowercased().replacingOccurrences(of: " ", with: "-"))")
                            }
                        }
                        Section("Time window") {
                            ForEach(OwnerRequestWindow.allCases) { window in
                                Button {
                                    withAnimation(.easeOut(duration: 0.15)) {
                                        selectedWindowRaw = window.rawValue
                                    }
                                } label: {
                                    if selectedWindow == window {
                                        Label(window.title, systemImage: "checkmark")
                                    } else {
                                        Text(window.title)
                                    }
                                }
                                .accessibilityIdentifier("owner-requests-window-\(window.title)")
                            }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "line.3.horizontal.decrease.circle")
                            Text(selectedWindow.title)
                                .font(.caption.weight(.semibold).monospacedDigit())
                        }
                    }
                    .accessibilityLabel("Filter and group requests")
                    .accessibilityIdentifier("owner-requests-filter-menu")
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

    // MARK: - Group Mode & Filter Chips

    private var groupModeAndFilterHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                HStack(spacing: 2) {
                    ForEach(OwnerRequestGroupMode.allCases) { mode in
                        let isSelected = groupMode == mode
                        Button {
                            withAnimation(.easeOut(duration: 0.15)) {
                                groupMode = mode
                            }
                        } label: {
                            Text(mode.rawValue)
                                .font(.caption.weight(isSelected ? .semibold : .medium))
                                .foregroundStyle(isSelected ? accentPalette.onAccentColor : Theme.muted)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(isSelected ? accentPalette.color : Color.clear, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                        .accessibilityIdentifier("owner-requests-group-\(mode.rawValue.lowercased().replacingOccurrences(of: " ", with: "-"))")
                    }
                }
                .padding(2.5)
                .background(Theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))

                Spacer(minLength: 4)

                HStack(spacing: 2) {
                    ForEach(OwnerRequestWindow.allCases) { window in
                        let isSelected = selectedWindow == window
                        Button {
                            withAnimation(.easeOut(duration: 0.15)) {
                                selectedWindowRaw = window.rawValue
                            }
                        } label: {
                            Text(window.title)
                                .font(.caption.weight(isSelected ? .semibold : .medium).monospacedDigit())
                                .foregroundStyle(isSelected ? accentPalette.onAccentColor : Theme.muted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(isSelected ? accentPalette.color : Color.clear, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                        .accessibilityIdentifier("owner-requests-window-\(window.title)")
                    }
                }
                .padding(2.5)
                .background(Theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
            }

            filterChipsBar
        }
    }

    private func sectionHeader(_ section: OwnerRequestGroupSection, isFirst: Bool) -> some View {
        let isCollapsed = collapsedSections.contains(section.id)
        return Button {
            toggleSectionCollapse(section.id)
        } label: {
            if section.isProjectGroup {
                HStack(spacing: 7) {
                    Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 11)

                    Image(systemName: section.isGeneral ? "tray" : "tag.fill")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(section.isGeneral ? Theme.muted : accentPalette.color)

                    Text(section.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)

                    Text("\(section.items.count)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 2)
                        .background(Theme.surfaceFill, in: Capsule())
                        .fixedSize(horizontal: true, vertical: false)

                    if section.waitingOnYouCount > 0 {
                        Text("\(section.waitingOnYouCount) needs you")
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(Theme.caution)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Theme.caution.opacity(0.14), in: Capsule())
                            .overlay(Capsule().strokeBorder(Theme.caution.opacity(0.32), lineWidth: Theme.hairlineWidth))
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                        .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                )
            } else {
                HStack(spacing: 6) {
                    Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                    Text("\(section.title) · \(section.items.count)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(Theme.muted)
                        .textCase(.uppercase)
                    Rectangle()
                        .fill(Theme.edge)
                        .frame(height: Theme.hairlineWidth)
                }
                .padding(.horizontal, 2)
            }
        }
        .buttonStyle(.plain)
        .padding(.top, isFirst ? 2 : 6)
    }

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

    @ViewBuilder
    private func requestSectionView(_ section: OwnerRequestGroupSection, isFirst: Bool) -> some View {
        Section {
            if !collapsedSections.contains(section.id) {
                ForEach(section.items) { req in
                    let isUpdating = model.updatingRequestIDs.contains(req.id)
                    OwnerRequestCardView(
                        request: req,
                        isGroupedByProject: section.isProjectGroup,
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
                        onOpenRequestThread: onOpenRequestThread.map { handler in
                            {
                                dismiss()
                                handler(req)
                            }
                        },
                        onReplyToRequest: onReplyToRequest.map { handler in
                            { text in
                                handler(req, text)
                            }
                        },
                        onJumpInSupervisor: { messageID in
                            jumpInSupervisor(messageID: messageID)
                        },
                        onOpenInbox: { qid in
                            dismiss()
                            model.requestedInboxCardID = qid
                            model.selectedTab = .inbox
                        }
                    )
                    .listRowInsets(EdgeInsets(top: 5, leading: Theme.gutter, bottom: 5, trailing: Theme.gutter))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                        if req.isDone || req.isClosedWithoutProof {
                            Button("Reopen", systemImage: "arrow.uturn.backward") {
                                Task { @MainActor in
                                    _ = await model.updateRequestStatus(id: req.id, status: "open")
                                }
                            }
                            .tint(accentPalette.color)
                        } else {
                            Button("Done", systemImage: "checkmark") {
                                Task { @MainActor in
                                    _ = await model.updateRequestStatus(id: req.id, status: "done")
                                }
                            }
                            .tint(.green)
                        }
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        if !req.isDone && !req.isClosedWithoutProof {
                            Button("Drop", systemImage: "xmark", role: .destructive) {
                                Task { @MainActor in
                                    _ = await model.updateRequestStatus(id: req.id, status: "dismissed")
                                }
                            }
                        }
                    }
                }
            }
        } header: {
            sectionHeader(section, isFirst: isFirst)
                .textCase(nil)
        }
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
    let isGroupedByProject: Bool
    let isUpdating: Bool
    let onSendToSupervisor: (String) -> Void
    let onUpdateStatus: (String) -> Void
    let onOpenThread: (String) -> Void
    var onOpenRequestThread: (() -> Void)? = nil
    var onReplyToRequest: ((String) -> Void)? = nil
    let onJumpInSupervisor: (String?) -> Void
    var onOpenInbox: ((String?) -> Void)? = nil

    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    @State private var showReplyBox: Bool = false
    @State private var replyDraft: String = ""
    @State private var showFullReply: Bool = false
    @State private var showTurnsTimeline: Bool = false
    @State private var sentConfirmation: String? = nil

    private var stageInfo: (label: String, color: Color) {
        if request.isDismissed {
            return ("Dismissed", Theme.muted)
        }
        if request.isClosedWithoutProof {
            return ("Closed without proof", Theme.muted)
        }
        if request.isDone {
            return ("Done", Color.green)
        }
        switch request.normalizedStage {
        case "stalled":
            return ("Stalled", Theme.caution)
        case "moving_forward":
            switch request.status?.lowercased() {
            case "retrying": return ("Handoff unverified", Theme.caution)
            case "blocked": return ("Blocked", Theme.caution)
            case "unblocking": return ("Needs follow-up", Theme.caution)
            default: break
            }
            if request.readyToVerify == true { return ("Verify result", accentPalette.color) }
            return ("In Progress", accentPalette.color)
        case "open":
            return ("Open", accentPalette.color)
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
                .foregroundStyle((request.isDone || request.isClosedWithoutProof) ? Theme.muted : Theme.ink)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
                .contentShape(Rectangle())
                .onTapGesture {
                    if let onOpenRequestThread, request.effectiveThreadRootId != nil {
                        onOpenRequestThread()
                    }
                }

            if let receipt = request.receipt {
                receiptView(receipt)
            }
            if !request.isDone && !request.isClosedWithoutProof && request.normalizedStage == "waiting_on_you",
               let onOpenInbox {
                Button {
                    onOpenInbox(request.questionId)
                } label: {
                    HStack(spacing: 4) {
                        Text("Waiting on you → Open in Inbox")
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.caution)
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("owner-request-open-inbox-\(request.id)")
            }

            if !showTurnsTimeline,
               request.resolvedTurnCount > 1,
               let latest = request.latestSummary,
               !latest.isEmpty,
               latest.caseInsensitiveCompare(request.summary) != .orderedSame {
                Text("Latest: \(latest)")
                    .font(.caption)
                    .foregroundStyle(Theme.ink.opacity(0.76))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if showTurnsTimeline && request.resolvedTurnCount > 1 {
                turnsTimelineSection
            }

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

            if request.isClosedWithoutProof {
                HStack(spacing: 8) {
                    Text("Closed without proof")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.caution)
                    Spacer()
                    Button {
                        onUpdateStatus("open")
                    } label: {
                        Label("Reopen", systemImage: "arrow.uturn.backward")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .disabled(isUpdating)
                    .accessibilityIdentifier("owner-request-reopen-\(request.id)")
                }
            } else if !request.isDone {
                compactActionRow
            } else {
                HStack {
                    if let prURL = request.githubURL {
                        Link(destination: prURL) {
                            Label(request.shortPrRef ?? "PR", systemImage: "arrow.triangle.pull")
                                .font(.caption2.weight(.medium).monospacedDigit())
                                .foregroundStyle(Color(red: 0.34, green: 0.65, blue: 1.0))
                        }
                        .buttonStyle(.borderless)
                    }
                    Spacer()
                    requestOverflowMenu
                }
            }

            if showReplyBox {
                inlineReplyBox
            }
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

    // Badges wrap onto a second line instead of forcing the card wider than
    // its pane: on a half-width Duo window a single fixed-size row (stage +
    // turns + PR + age) was wider than the column and pushed the card off
    // screen. The age stays pinned to the trailing edge of the first line.
    @ViewBuilder
    private func receiptView(_ receipt: FleetOwnerRequestReceipt) -> some View {
        let trailParts: [String] = {
            var parts: [String] = []
            if let heard = receipt.heardAt?.trimmingCharacters(in: .whitespacesAndNewlines), !heard.isEmpty {
                parts.append("Heard ✓ \(requestRelativeAge(heard))")
            }
            if let handed = receipt.handedTo?.trimmingCharacters(in: .whitespacesAndNewlines), !handed.isEmpty {
                parts.append("Handed to \(handed) ✓")
            }
            if let proof = receipt.lastProof?.trimmingCharacters(in: .whitespacesAndNewlines), !proof.isEmpty {
                parts.append("Last proof: \(proof)")
            }
            return parts
        }()
        VStack(alignment: .leading, spacing: 3) {
            if !trailParts.isEmpty {
                Text(trailParts.joined(separator: " · "))
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let blocker = receipt.blocker, !request.isDone && !request.isClosedWithoutProof {
                let who = blocker.who.trimmingCharacters(in: .whitespacesAndNewlines)
                let what = blocker.what?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !what.isEmpty || (!who.isEmpty && who != "nobody") {
                    let whoText = who.isEmpty ? "Blocker" : who.capitalized
                    let line = what.isEmpty ? "Blocked by: \(whoText)" : "Blocked by: \(whoText) — \(what)"
                    Text(line)
                        .font(.caption)
                        .foregroundStyle(request.normalizedStage == "stalled" ? Theme.caution : Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let nextCheck = receipt.nextCheckAt?.trimmingCharacters(in: .whitespacesAndNewlines), !nextCheck.isEmpty,
               !request.isDone && !request.isClosedWithoutProof {
                Text("Next check: \(requestRelativeAge(nextCheck))")
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
            }
        }
    }

    private var headerRow: some View {
        let age = requestRelativeAge(request.updatedAt ?? request.createdAt)

        return HStack(alignment: .top, spacing: 6) {
            FlowLayout(spacing: 6) {
                headerBadges
            }
            .frame(maxWidth: .infinity, alignment: .leading)

                if let age {
                Text(age == "now" ? "now" : "\(age) ago")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.top, 2.5)
            }
        }
    }

    @ViewBuilder
    private var headerBadges: some View {
        let info = stageInfo
        Group {
            Text(info.label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(info.color)
                .padding(.horizontal, 7)
                .padding(.vertical, 2.5)
                .background(info.color.opacity(0.14), in: Capsule())
                .fixedSize(horizontal: true, vertical: false)

            if request.isAutoClosed {
                HStack(spacing: 3) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 8.5, weight: .semibold))
                    Text("Auto-closed")
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(Theme.muted)
                .padding(.horizontal, 6.5)
                .padding(.vertical, 2.5)
                .background(Theme.surfaceFill, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
                .fixedSize(horizontal: true, vertical: false)
            }

            if isGroupedByProject {
                if let theme = request.theme?.trimmingCharacters(in: .whitespacesAndNewlines), !theme.isEmpty {
                    Text(theme)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Theme.surfaceFill, in: Capsule())
                        .lineLimit(1)
                }
            } else {
                if let proj = request.project, !proj.isEmpty {
                    Text("#\(proj)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Theme.surfaceFill, in: Capsule())
                        .lineLimit(1)
                }
                if let theme = request.theme, !theme.isEmpty {
                    Text(theme)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 2.5)
                        .background(Theme.surfaceFill.opacity(0.75), in: Capsule())
                        .lineLimit(1)
                }
            }

            if request.resolvedTurnCount > 1 {
                Button {
                    withAnimation(.easeOut(duration: 0.15)) {
                        showTurnsTimeline.toggle()
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "bubble.left.and.bubble.right")
                            .font(.system(size: 8.5, weight: .semibold))
                        Text("\(request.resolvedTurnCount) turns")
                            .font(.caption2.weight(.semibold).monospacedDigit())
                        Image(systemName: showTurnsTimeline ? "chevron.up" : "chevron.down")
                            .font(.system(size: 8, weight: .bold))
                    }
                    .foregroundStyle(accentPalette.color)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(accentPalette.color.opacity(0.12), in: Capsule())
                    .overlay(Capsule().strokeBorder(accentPalette.color.opacity(0.3), lineWidth: Theme.hairlineWidth))
                    .fixedSize(horizontal: true, vertical: false)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("owner-request-turns-toggle-\(request.id)")
            }

            if let prURL = request.githubURL {
                Link(destination: prURL) {
                    HStack(spacing: 2.5) {
                        Image(systemName: "arrow.triangle.pull")
                            .font(.system(size: 8.5, weight: .semibold))
                        Text(request.shortPrRef ?? "PR")
                            .font(.caption2.weight(.medium).monospacedDigit())
                            .lineLimit(1)
                    }
                    .foregroundStyle(Color(red: 0.34, green: 0.65, blue: 1.0))
                    .padding(.horizontal, 6.5)
                    .padding(.vertical, 2.5)
                    .background(Color(red: 0.34, green: 0.65, blue: 1.0).opacity(0.12), in: Capsule())
                }
                .buttonStyle(.borderless)
                .fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    private var turnsTimelineSection: some View {
        let items = request.turns ?? []
        return VStack(alignment: .leading, spacing: 6) {
            if !items.isEmpty {
                ForEach(Array(items.enumerated()), id: \.element.id) { idx, turn in
                    HStack(alignment: .top, spacing: 7) {
                        VStack(spacing: 2) {
                            Circle()
                                .fill(idx == items.count - 1 ? accentPalette.color : Theme.muted.opacity(0.6))
                                .frame(width: 5.5, height: 5.5)
                                .padding(.top, 5)
                            if idx < items.count - 1 {
                                Rectangle()
                                    .fill(Theme.edge)
                                    .frame(width: 1)
                                    .frame(maxHeight: .infinity)
                            }
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                Text(turn.summary)
                                    .font(.caption.weight(idx == items.count - 1 ? .medium : .regular))
                                    .foregroundStyle(Theme.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 4)
                                if let age = requestRelativeAge(turn.createdAt) {
                                    Text(age == "now" ? "now" : age)
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                            if let reply = turn.replySummary, !reply.isEmpty {
                                Text("Supervisor: \(reply)")
                                    .font(.caption2)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(2)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
            } else if let latest = request.latestSummary, !latest.isEmpty {
                Text("Latest follow-up: \(latest)")
                    .font(.caption)
                    .foregroundStyle(Theme.ink.opacity(0.84))
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Consolidated across \(request.resolvedTurnCount) turns in this request thread.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surfaceFill.opacity(0.65), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(Theme.edge.opacity(0.65), lineWidth: Theme.hairlineWidth)
        )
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

    private var compactActionRow: some View {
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

        return HStack(spacing: 8) {
            if isReadyToVerify {
                Button {
                    onUpdateStatus("done")
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "checkmark.circle")
                            .font(.system(size: 11, weight: .semibold))
                        Text("Confirm Done")
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(Color.green)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(Color.green.opacity(0.14), in: Capsule())
                    .overlay(Capsule().strokeBorder(Color.green.opacity(0.32), lineWidth: Theme.hairlineWidth))
                }
                .buttonStyle(.borderless)
                .disabled(isUpdating)
                .accessibilityIdentifier("owner-request-confirm-done-\(request.id)")
            } else if let suggested {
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
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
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
                .buttonStyle(.borderless)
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
                .padding(.horizontal, 11)
                .padding(.vertical, 7)
                .background(
                    showReplyBox ? accentPalette.color.opacity(0.14) : Theme.surfaceFill,
                    in: Capsule()
                )
            }
            .buttonStyle(.borderless)
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityIdentifier("owner-request-reply-toggle-\(request.id)")

            Spacer(minLength: 4)

            if let confirmation = sentConfirmation {
                Text(confirmation)
                    .font(.caption2.weight(.semibold))
                    .lineLimit(1)
                    .foregroundStyle(Color.green)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3.5)
                    .background(Color.green.opacity(0.13), in: Capsule())
                    .transition(.opacity)
            }

            if isUpdating {
                ProgressView()
                    .controlSize(.mini)
                    .frame(width: 32, height: 32)
            } else {
                requestOverflowMenu
            }
        }
    }

    private var requestOverflowMenu: some View {
        Menu {
            if let tk = request.threadKey, !tk.isEmpty {
                Button("Open Chat", systemImage: "terminal") {
                    onOpenThread(tk)
                }
            }
            if let onOpenRequestThread, request.effectiveThreadRootId != nil {
                Button(
                    request.resolvedTurnCount > 1 ? "View Thread (\(request.resolvedTurnCount))" : "View Thread",
                    systemImage: "bubble.left.and.bubble.right"
                ) {
                    onOpenRequestThread()
                }
                .accessibilityIdentifier("owner-request-open-thread-\(request.id)")
            }
            Button("Jump to Supervisor Message", systemImage: "arrow.up.left") {
                onJumpInSupervisor(request.messageId)
            }
            if let prURL = request.githubURL {
                Link(destination: prURL) {
                    Label("Open \(request.shortPrRef ?? "PR") on GitHub", systemImage: "arrow.triangle.pull")
                }
            }
            Divider()
            if request.isDone {
                Button("Reopen", systemImage: "arrow.uturn.backward") {
                    onUpdateStatus("open")
                }
            } else {
                Button("Mark Done", systemImage: "checkmark") {
                    onUpdateStatus("done")
                }
                Button("Dismiss", systemImage: "xmark", role: .destructive) {
                    onUpdateStatus("dismissed")
                }
                .accessibilityIdentifier("owner-request-dismiss-\(request.id)")
            }
        } label: {
            Image(systemName: "ellipsis.circle")
                .font(.system(size: 18, weight: .regular))
                .foregroundStyle(Theme.muted)
                .frame(width: 36, height: 36)
                .contentShape(.rect)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("More actions")
        .accessibilityIdentifier("owner-request-more-\(request.id)")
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

                if let onOpenRequestThread, request.effectiveThreadRootId != nil {
                    Button {
                        onOpenRequestThread()
                    } label: {
                        HStack(spacing: 3.5) {
                            Image(systemName: "bubble.left.and.bubble.right")
                                .font(.system(size: 9.5, weight: .semibold))
                            Text(request.resolvedTurnCount > 1 ? "Thread (\(request.resolvedTurnCount))" : "Thread")
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(Theme.live)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4.5)
                        .background(Theme.live.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityIdentifier("owner-request-open-thread-\(request.id)")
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
        replyDraft = ""
        withAnimation(.easeOut(duration: 0.15)) {
            showReplyBox = false
        }
        if let onReplyToRequest {
            onReplyToRequest(trimmed)
        } else {
            let prNote = request.prRef.map { " (\($0))" } ?? ""
            let prompt = "\(projectPrefix)Re: \(request.summary)\(prNote)\n\n\(trimmed)"
            onSendToSupervisor(prompt)
        }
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
