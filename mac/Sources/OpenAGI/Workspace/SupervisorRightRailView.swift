import AppKit
import SupervisorChannelsKit
import SwiftUI

// MARK: - Supervisor Right Rail Models

enum SupervisorRightRailTab: String, CaseIterable, Identifiable, Equatable, Sendable {
  case requests
  case projects

  var id: String { rawValue }

  var title: String {
    switch self {
    case .requests: return "Requests"
    case .projects: return "Projects"
    }
  }
}

enum OwnerRequestFilter: String, CaseIterable, Identifiable, Equatable, Sendable {
  case open
  case waitingOnYou
  case movingForward
  case stalled
  case done

  var id: String { rawValue }

  var title: String {
    switch self {
    case .open: return "All Open"
    case .waitingOnYou: return "Needs You"
    case .movingForward: return "With Supervisor"
    case .stalled: return "Stalled"
    case .done: return "Done"
    }
  }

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
          let date = FleetWatching.parseDate(raw) else {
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
  private static let dayBucketOrder = ["Today", "Yesterday", "This Week", "Earlier"]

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

  static func dayBucket(for isoDate: String?, now: Date = Date(), calendar: Calendar = .current) -> String {
    guard let isoDate, !isoDate.isEmpty, let date = FleetWatching.parseDate(isoDate) else {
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
        let key = dayBucket(for: req.updatedAt ?? req.createdAt, now: now, calendar: calendar)
        buckets[key, default: []].append(req)
      }
      return dayBucketOrder.compactMap { title in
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
        if let date = (req.updatedAt ?? req.createdAt).flatMap(FleetWatching.parseDate) {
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

// MARK: - Supervisor Right Rail View (Requests | Projects, with On-Demand Project Inspector)

struct SupervisorRightRailView: View {
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  @Binding var selectedTab: SupervisorRightRailTab
  @Binding var inspectedProjectId: String?

  let onClose: () -> Void
  let onJumpToMessage: (String) -> Void
  let onOpenThread: (String) -> Void
  var onOpenRequestThread: ((FleetOwnerRequest) -> Void)? = nil
  var onReplyToRequest: ((FleetOwnerRequest, String) -> Void)? = nil
  let onOpenProjectChannel: (String) -> Void
  let onOpenProjectsBoard: (String?) -> Void
  let onMessageSupervisorAboutProject: (String, String) -> Void
  let onSendToSupervisor: (String) -> Void
  let onOpenQuestion: ((String) -> Void)?
  var chatDecisionCards: [SyncedDecisionCard] = []
  var onSendChatReply: ((String) -> Void)? = nil
  var onSendSecret: ((String?, String?) -> Void)? = nil

  @AppStorage("supervisor.requests.groupMode") private var groupMode: OwnerRequestGroupMode = .byProject
  @AppStorage("supervisor.requests.windowDays") private var selectedWindowRaw: Int = OwnerRequestWindow.week.rawValue
  @State private var requestFilter: OwnerRequestFilter = .open
  @State private var requestSearch: String = ""
  @State private var collapsedSections: Set<String> = []

  private var selectedWindow: OwnerRequestWindow {
    OwnerRequestWindow(rawValue: selectedWindowRaw) ?? .week
  }

  private var allFetchedRequests: [FleetOwnerRequest] {
    fleet.ownerRequests?.requests ?? []
  }

  private var requests: [FleetOwnerRequest] {
    allFetchedRequests.filter { selectedWindow.matches($0) }
  }

  private var openRequestsCount: Int {
    requests.filter { !$0.isDone }.count
  }

  private var filteredRequests: [FleetOwnerRequest] {
    let q = requestSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return requests.filter { req in
      guard requestFilter.matches(req) else { return false }
      guard !q.isEmpty else { return true }
      if req.summary.lowercased().contains(q) { return true }
      if let p = req.project, p.lowercased().contains(q) { return true }
      if let t = req.theme, t.lowercased().contains(q) { return true }
      if let ls = req.latestSummary, ls.lowercased().contains(q) { return true }
      if let r = req.statusReason, r.lowercased().contains(q) { return true }
      if let lr = req.lastReply, lr.lowercased().contains(q) { return true }
      if let pr = req.prRef, pr.lowercased().contains(q) { return true }
      if let turns = req.turns, turns.contains(where: { turn in
        turn.summary.lowercased().contains(q)
          || (turn.replySummary?.lowercased().contains(q) ?? false)
      }) { return true }
      return false
    }
  }

  private var pinnedProjectKeys: Set<String> {
    Set(projectsBoard.items.filter(\.isPinned).map { OwnerRequestGrouping.canonicalProjectKey($0.name) })
  }

  private var groupedFilteredRequests: [OwnerRequestGroupSection] {
    OwnerRequestGrouping.group(
      filteredRequests,
      mode: groupMode,
      pinnedProjectKeys: pinnedProjectKeys
    )
  }

  private var projectsBoard: ProjectsBoardSnapshot {
    fleet.cachedProjectsBoard(liveQuestionsAuthoritative: true)
  }

  private var inspectedProject: ProjectBoardItem? {
    guard let id = inspectedProjectId else { return nil }
    return projectsBoard.items.first { $0.id == id }
  }

  var body: some View {
    if let project = inspectedProject {
      ProjectDetailInspectorView(
        item: project,
        fleet: fleet,
        backLabel: "Back to Projects",
        onBack: { inspectedProjectId = nil },
        onClose: onClose,
        onOpenProject: onOpenProjectChannel,
        onOpenThread: onOpenThread,
        onMessageSupervisor: onMessageSupervisorAboutProject
      )
    } else {
      VStack(spacing: 0) {
        railHeader
        Rectangle().fill(appearance.edge).frame(height: 0.5)

        if !chatDecisionCards.isEmpty {
          ScrollView {
            VStack(alignment: .leading, spacing: 8) {
              HStack(spacing: 6) {
                Circle()
                  .fill(appearance.caution)
                  .frame(width: 6, height: 6)
                Text("Decisions in Chat (\(chatDecisionCards.count))")
                  .font(.system(size: 11, weight: .semibold))
                  .foregroundStyle(appearance.ink)
                Spacer()
              }
              ForEach(chatDecisionCards) { card in
                InlineDecisionCardView(
                  card: card,
                  compact: true,
                  onSelectOption: { reply in
                    (onSendChatReply ?? onSendToSupervisor)(reply)
                  },
                  onSendSecret: onSendSecret,
                  onInspectThread: onOpenThread,
                  onOpenInInbox: { qid in
                    onOpenQuestion?(qid ?? "")
                  }
                )
              }
            }
            .padding(10)
          }
          .frame(maxHeight: 340)
          Rectangle().fill(appearance.edge).frame(height: 0.5)
        }

        switch selectedTab {
        case .requests:
          requestsTabContent
        case .projects:
          projectsTabContent
        }
      }
      .background(appearance.sidebarBg)
      .task {
        let isFresh = fleet.ownerRequests != nil
          && fleet.portfolio != nil
          && (fleet.lastFetchedAt.map { Date().timeIntervalSince($0) < 15 } ?? false)
        guard !isFresh else { return }
        async let r: Void = fleet.fetchOwnerRequests(windowDays: selectedWindow.rawValue)
        async let p: Void = fleet.fetchPortfolio()
        _ = await (r, p)
      }
    }
  }

  // MARK: - Segmented Header

  private var railHeader: some View {
    HStack(spacing: 8) {
      HStack(spacing: 2) {
        ForEach(SupervisorRightRailTab.allCases) { tab in
          let active = selectedTab == tab
          let badgeCount = tab == .requests ? openRequestsCount : projectsBoard.summary.waitingOnYouProjects
          Button {
            withAnimation(.easeOut(duration: 0.14)) {
              selectedTab = tab
            }
          } label: {
            HStack(spacing: 5) {
              Text(tab.title)
                .font(.system(size: 11.5, weight: active ? .semibold : .medium))
                .lineLimit(1)
              if badgeCount > 0 {
                Text("\(badgeCount)")
                  .font(.system(size: 10, weight: .semibold).monospacedDigit())
                  .foregroundStyle(active ? appearance.ink : appearance.muted)
                  .padding(.horizontal, 5)
                  .padding(.vertical, 1)
                  .background(
                    (active ? appearance.surface : appearance.surfaceActive),
                    in: Capsule()
                  )
              }
            }
            .foregroundStyle(active ? appearance.ink : appearance.inkSecondary)
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity)
            .background(
              active ? appearance.surfaceActive : Color.clear,
              in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
          }
          .buttonStyle(.plain)
        }
      }
      .padding(2)
      .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))

      Button {
        Task {
          if selectedTab == .requests {
            await fleet.fetchOwnerRequests(windowDays: selectedWindow.rawValue)
          } else {
            async let p: Void = fleet.fetchPortfolio()
            async let h: Void = fleet.loadHierarchy()
            _ = await (p, h)
          }
        }
      } label: {
        if (selectedTab == .requests && fleet.isLoadingOwnerRequests)
          || (selectedTab == .projects && fleet.isLoadingPortfolio) {
          ProgressView().controlSize(.mini)
            .frame(width: 22, height: 22)
        } else {
          Image(systemName: "arrow.clockwise")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(appearance.muted)
            .frame(width: 22, height: 22)
        }
      }
      .buttonStyle(.plain)
      .help("Refresh \(selectedTab.title)")

      Button(action: onClose) {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(appearance.muted)
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .help("Hide right rail")
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
  }

  // MARK: - Requests Tab

  private var groupModeTogglePill: some View {
    HStack(spacing: 2) {
      ForEach(OwnerRequestGroupMode.allCases) { mode in
        let active = groupMode == mode
        Button {
          withAnimation(.easeOut(duration: 0.14)) {
            groupMode = mode
          }
        } label: {
          Text(mode.rawValue)
            .font(.system(size: 10.5, weight: active ? .semibold : .medium))
            .foregroundStyle(active ? appearance.ink : appearance.muted)
            .padding(.horizontal, 8)
            .padding(.vertical, 3.5)
            .background(
              active ? appearance.surfaceActive : Color.clear,
              in: Capsule()
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
      }
    }
    .padding(2)
    .background(appearance.surface, in: Capsule())
    .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
  }

  private func toggleSectionCollapse(_ sectionId: String) {
    withAnimation(.easeOut(duration: 0.14)) {
      if collapsedSections.contains(sectionId) {
        collapsedSections.remove(sectionId)
      } else {
        collapsedSections.insert(sectionId)
      }
    }
  }

  private func requestSectionHeader(_ section: OwnerRequestGroupSection, isFirst: Bool) -> some View {
    let isCollapsed = collapsedSections.contains(section.id)
    return Button {
      toggleSectionCollapse(section.id)
    } label: {
      if section.isProjectGroup {
        HStack(spacing: 6) {
          Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(appearance.muted)
            .frame(width: 10)

          Image(systemName: section.isGeneral ? "tray" : "tag.fill")
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(section.isGeneral ? appearance.muted : appearance.accent.opacity(0.85))

          Text(section.title)
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
            .lineLimit(1)

          Text("\(section.items.count)")
            .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
            .foregroundStyle(appearance.muted)
            .padding(.horizontal, 5.5)
            .padding(.vertical, 1.5)
            .background(appearance.surfaceActive, in: Capsule())
            .fixedSize(horizontal: true, vertical: false)

          if section.waitingOnYouCount > 0 {
            Text("\(section.waitingOnYouCount) needs you")
              .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
              .foregroundStyle(appearance.caution)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(appearance.caution.opacity(0.14), in: Capsule())
              .overlay(Capsule().strokeBorder(appearance.caution.opacity(0.28), lineWidth: 0.5))
              .fixedSize(horizontal: true, vertical: false)
          }

          Spacer(minLength: 4)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .background(appearance.surface.opacity(0.85), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
      } else {
        HStack(spacing: 5) {
          Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
            .font(.system(size: 8.5, weight: .semibold))
            .foregroundStyle(appearance.muted)
          Text("\(section.title) · \(section.items.count)")
            .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
            .foregroundStyle(appearance.muted)
            .textCase(.uppercase)
          Rectangle()
            .fill(appearance.edge)
            .frame(height: 0.5)
        }
        .contentShape(Rectangle())
      }
    }
    .buttonStyle(.plain)
    .padding(.top, isFirst ? 0 : 4)
    .padding(.bottom, 1)
  }

  private var windowTogglePill: some View {
    HStack(spacing: 2) {
      ForEach(OwnerRequestWindow.allCases) { window in
        let active = selectedWindow == window
        Button {
          withAnimation(.easeOut(duration: 0.14)) {
            selectedWindowRaw = window.rawValue
          }
          Task { await fleet.fetchOwnerRequests(windowDays: window.rawValue) }
        } label: {
          Text(window.title)
            .font(.system(size: 10.5, weight: active ? .semibold : .medium).monospacedDigit())
            .foregroundStyle(active ? appearance.ink : appearance.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 3.5)
            .background(
              active ? appearance.surfaceActive : Color.clear,
              in: Capsule()
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
      }
    }
    .padding(2)
    .background(appearance.surface, in: Capsule())
    .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
  }

  private var requestsTabContent: some View {
    VStack(spacing: 0) {
      let windowedRequests = requests
      VStack(alignment: .leading, spacing: 7) {
        HStack(spacing: 6) {
          groupModeTogglePill
          Spacer(minLength: 4)
          windowTogglePill
        }

        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 5) {
            ForEach(OwnerRequestFilter.allCases) { filter in
              let active = requestFilter == filter
              let count = windowedRequests.filter { filter.matches($0) }.count
              Button {
                withAnimation(.easeOut(duration: 0.14)) {
                  requestFilter = filter
                }
              } label: {
                HStack(spacing: 4) {
                  Text(filter.title)
                    .font(.system(size: 11, weight: active ? .semibold : .medium))
                    .lineLimit(1)
                  if count > 0 || filter == .open {
                    Text("\(count)")
                      .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
                      .foregroundStyle(active ? appearance.ink : appearance.muted)
                  }
                }
                .foregroundStyle(active ? appearance.ink : appearance.inkSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                  active ? appearance.surfaceActive : appearance.surface,
                  in: Capsule()
                )
                .overlay(
                  Capsule().strokeBorder(
                    active ? appearance.accent.opacity(0.55) : appearance.edge,
                    lineWidth: active ? 1 : 0.5
                  )
                )
                .contentShape(Capsule())
              }
              .buttonStyle(.plain)
              .fixedSize(horizontal: true, vertical: false)
            }
          }
        }

        HStack(spacing: 6) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 11))
            .foregroundStyle(appearance.muted)
          TextField("Filter requests…", text: $requestSearch)
            .textFieldStyle(.plain)
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.ink)
          if !requestSearch.isEmpty {
            Button {
              requestSearch = ""
            } label: {
              Image(systemName: "xmark.circle.fill")
                .font(.system(size: 11))
                .foregroundStyle(appearance.muted)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edgeStrong, lineWidth: 0.5))
      }
      .padding(10)

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      if let err = fleet.ownerRequestsError {
        Text(err)
          .font(.system(size: 11))
          .foregroundStyle(appearance.caution)
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
      }

      let visible = filteredRequests
      if visible.isEmpty {
        VStack(spacing: 8) {
          Image(systemName: requests.isEmpty ? "checklist" : "line.3.horizontal.decrease.circle")
            .font(.system(size: 20, weight: .light))
            .foregroundStyle(appearance.muted)
          Text(requests.isEmpty ? "No tracked requests yet" : "No requests in \"\(requestFilter.title)\"")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
          Text(
            requests.isEmpty
              ? "As you send requests to Supervisor, each one is tracked here with live handoff status and 1-click jump back to its turn."
              : "Try another stage filter or clear search."
          )
          .font(.system(size: 11))
          .foregroundStyle(appearance.muted)
          .multilineTextAlignment(.center)
          .padding(.horizontal, 16)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        let verifiedDone = visible.filter { !$0.isClosedWithoutProof }
        let closedWithoutProof = visible.filter { $0.isClosedWithoutProof }
        let sections = requestFilter == .done ? [] : groupedFilteredRequests
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 8) {
            if requestFilter == .done {
              if !verifiedDone.isEmpty {
                let doneSection = OwnerRequestGroupSection(
                  id: "done-verified",
                  title: "Done",
                  isProjectGroup: false,
                  isGeneral: false,
                  waitingOnYouCount: 0,
                  items: verifiedDone
                )
                requestSectionHeader(doneSection, isFirst: true)
                if !collapsedSections.contains(doneSection.id) {
                  ForEach(doneSection.items) { req in
                    OwnerRequestRowCard(
                      req: req, isGroupedByProject: false, fleet: fleet,
                      onJumpToMessage: onJumpToMessage, onOpenThread: onOpenThread,
                      onOpenRequestThread: onOpenRequestThread.map { h in { h(req) } },
                      onReplyToRequest: onReplyToRequest.map { h in { t in h(req, t) } },
                      onSendToSupervisor: onSendToSupervisor, onOpenQuestion: onOpenQuestion
                    )
                  }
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
                requestSectionHeader(cwpSection, isFirst: verifiedDone.isEmpty)
                if !collapsedSections.contains(cwpSection.id) {
                  ForEach(cwpSection.items) { req in
                    OwnerRequestRowCard(
                      req: req, isGroupedByProject: false, fleet: fleet,
                      onJumpToMessage: onJumpToMessage, onOpenThread: onOpenThread,
                      onOpenRequestThread: onOpenRequestThread.map { h in { h(req) } },
                      onReplyToRequest: onReplyToRequest.map { h in { t in h(req, t) } },
                      onSendToSupervisor: onSendToSupervisor, onOpenQuestion: onOpenQuestion
                    )
                  }
                }
              }
            } else {
              ForEach(sections) { section in
                requestSectionHeader(section, isFirst: section.id == sections.first?.id)

                if !collapsedSections.contains(section.id) {
                  ForEach(section.items) { req in
                    OwnerRequestRowCard(
                      req: req,
                      isGroupedByProject: section.isProjectGroup,
                      fleet: fleet,
                      onJumpToMessage: onJumpToMessage,
                      onOpenThread: onOpenThread,
                      onOpenRequestThread: onOpenRequestThread.map { handler in { handler(req) } },
                      onReplyToRequest: onReplyToRequest.map { handler in { text in handler(req, text) } },
                      onSendToSupervisor: onSendToSupervisor,
                      onOpenQuestion: onOpenQuestion
                    )
                  }
                }
              }
            }
          }
          .padding(10)
        }
      }
    }
  }

  // MARK: - Projects Tab

  private var projectsTabContent: some View {
    let snapshot = projectsBoard
    let pinnedAndActive = snapshot.items.filter { $0.isPinned || $0.stage != .done }
    let displayList = pinnedAndActive.isEmpty ? snapshot.items : pinnedAndActive

    return VStack(spacing: 0) {
      HStack(spacing: 6) {
        Text("\(snapshot.summary.waitingOnYouProjects) waiting · \(snapshot.summary.movingForwardProjects) moving · \(snapshot.summary.doneProjects) done")
          .font(.system(size: 10.5).monospacedDigit())
          .foregroundStyle(appearance.muted)
          .lineLimit(1)
        Spacer(minLength: 4)
        Button {
          onOpenProjectsBoard(nil)
        } label: {
          HStack(spacing: 3) {
            Text("Full Board")
              .font(.system(size: 11, weight: .medium))
            Image(systemName: "arrow.up.right")
              .font(.system(size: 9, weight: .semibold))
          }
          .foregroundStyle(appearance.accent)
        }
        .buttonStyle(.plain)
        .help("Open full Projects Status Board")
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      if displayList.isEmpty {
        VStack(spacing: 8) {
          Image(systemName: "square.grid.2x2")
            .font(.system(size: 20, weight: .light))
            .foregroundStyle(appearance.muted)
          Text("No projects tracked yet")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 6) {
            ForEach(displayList) { item in
              let stageColor = item.stage.color(for: appearance)
              Button {
                inspectedProjectId = item.id
              } label: {
                VStack(alignment: .leading, spacing: 4) {
                  HStack(spacing: 6) {
                    Circle().fill(stageColor).frame(width: 7, height: 7)
                    Text(item.name)
                      .font(.system(size: 12, weight: .semibold))
                      .foregroundStyle(appearance.ink)
                      .lineLimit(1)
                    if item.isPinned {
                      Image(systemName: "pin.fill")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(appearance.accent)
                    }
                    Spacer(minLength: 4)
                    Text(item.stage.shortLabel)
                      .font(.system(size: 9.5, weight: .semibold))
                      .foregroundStyle(stageColor)
                      .padding(.horizontal, 6)
                      .padding(.vertical, 1.5)
                      .background(stageColor.opacity(0.13), in: Capsule())
                      .fixedSize(horizontal: true, vertical: false)
                  }
                  HStack(spacing: 5) {
                    Text(item.stageReason)
                      .font(.system(size: 11))
                      .foregroundStyle(appearance.muted)
                      .lineLimit(1)
                      .truncationMode(.tail)
                    Spacer(minLength: 4)
                    Text(item.compactCountsSummary)
                      .font(.system(size: 10).monospacedDigit())
                      .foregroundStyle(appearance.dim)
                      .lineLimit(1)
                      .fixedSize(horizontal: true, vertical: false)
                  }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(appearance.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
                .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
              }
              .buttonStyle(.plain)
            }
          }
          .padding(10)
        }
      }
    }
  }
}

// MARK: - Actionable Owner Request Card

private struct OwnerRequestRowCard: View {
  let req: FleetOwnerRequest
  let isGroupedByProject: Bool
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  let onJumpToMessage: (String) -> Void
  let onOpenThread: (String) -> Void
  var onOpenRequestThread: (() -> Void)? = nil
  var onReplyToRequest: ((String) -> Void)? = nil
  let onSendToSupervisor: (String) -> Void
  let onOpenQuestion: ((String) -> Void)?
  var chatDecisionCards: [SyncedDecisionCard] = []
  var onSendChatReply: ((String) -> Void)? = nil
  var onSendSecret: ((String?, String?) -> Void)? = nil

  @State private var showReplyBox: Bool = false
  @State private var replyDraft: String = ""
  @State private var showFullReply: Bool = false
  @State private var showTurnsTimeline: Bool = false
  @State private var sentNotice: String? = nil

  private var isUpdating: Bool {
    fleet.updatingRequestIds.contains(req.id)
  }

  private var stagePresentation: (label: String, color: Color) {
    if req.isClosedWithoutProof {
      return ("Closed without proof", appearance.muted)
    }
    if req.isDone {
      let isDismissed = req.status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "dismissed"
      return (isDismissed ? "Dismissed" : "Done", isDismissed ? appearance.muted : Color.green.opacity(0.75))
    }
    switch req.normalizedStage {
    case "stalled":
      return ("Stalled", appearance.caution)
    case "moving_forward":
      switch req.status?.lowercased() {
      case "retrying": return ("Handoff unverified", appearance.caution)
      case "blocked": return ("Blocked", appearance.caution)
      case "unblocking": return ("Needs follow-up", appearance.caution)
      default: break
      }
      if req.readyToVerify == true { return ("Verify result", appearance.accent) }
      return ("In Progress", appearance.accent)
    case "open":
      return ("Open", appearance.accent)
    default:
      return ("Needs You", appearance.caution)
    }
  }

  private var isReadyToVerify: Bool {
    !req.isDone && req.normalizedStage == "moving_forward" && req.readyToVerify == true
  }

  /// Primary concrete follow-up action from Hub `suggestedActions`, or a smart fallback for older Hubs.
  private var primarySuggestedAction: FleetOwnerRequestAction? {
    guard !req.isDone else { return nil }
    let preferredKinds: Set<String> = ["retry", "nudge", "review_decision"]
    if let match = req.suggestedActions.first(where: { preferredKinds.contains($0.kind.lowercased()) }) {
      return match
    }
    if let first = req.suggestedActions.first {
      return first
    }
    // Smart fallback when talking to an older Hub without `suggestedActions`
    if let qid = req.questionId, !qid.isEmpty {
      return FleetOwnerRequestAction(
        id: "fallback-review-\(req.id)",
        label: "Review Decision",
        kind: "review_decision",
        prompt: nil
      )
    }
    if !req.handoffConfirmed || req.status?.lowercased() == "blocked" {
      return FleetOwnerRequestAction(
        id: "fallback-retry-\(req.id)",
        label: "Retry Handoff",
        kind: "retry",
        prompt: defaultPrompt(for: "retry")
      )
    }
    if req.normalizedStage == "waiting_on_you" {
      return FleetOwnerRequestAction(
        id: "fallback-nudge-\(req.id)",
        label: "Nudge Supervisor",
        kind: "nudge",
        prompt: defaultPrompt(for: "nudge")
      )
    }
    return nil
  }

  private var prButtonLabel: String {
    if let ref = req.prRef, let hash = ref.lastIndex(of: "#") {
      let num = String(ref[ref.index(after: hash)...]).trimmingCharacters(in: .whitespacesAndNewlines)
      if !num.isEmpty {
        return "PR #\(num) ↗"
      }
    }
    if let short = req.shortPrRef, !short.isEmpty {
      return "\(short) ↗"
    }
    return "PR ↗"
  }

  private var canSendReply: Bool {
    !replyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    let stageInfo = stagePresentation

    VStack(alignment: .leading, spacing: 7) {
      // Top row: Stage pill + Auto-closed pill + Theme/Project badge + Living Turns pill + Relative timestamp
      HStack(spacing: 5) {
        Text(stageInfo.label)
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(stageInfo.color)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(stageInfo.color.opacity(0.13), in: Capsule())
          .fixedSize(horizontal: true, vertical: false)

        if req.isAutoClosed {
          HStack(spacing: 3) {
            Image(systemName: "sparkles")
              .font(.system(size: 8.5, weight: .semibold))
            Text("Auto-closed")
              .font(.system(size: 9.5, weight: .medium))
          }
          .foregroundStyle(appearance.muted)
          .padding(.horizontal, 5.5)
          .padding(.vertical, 2)
          .background(appearance.surfaceActive, in: Capsule())
          .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
          .fixedSize(horizontal: true, vertical: false)
          .help("Automatically closed once linked work finished — tap Reopen if still needed")
        }

        if isGroupedByProject {
          if let theme = req.theme, !theme.isEmpty {
            Text(theme)
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(appearance.inkSecondary)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(appearance.surfaceActive, in: Capsule())
              .lineLimit(1)
          }
        } else {
          if let proj = req.project, !proj.isEmpty {
            Text("#\(proj)")
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(appearance.inkSecondary)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(appearance.surfaceActive, in: Capsule())
              .lineLimit(1)
          }
          if let theme = req.theme, !theme.isEmpty {
            Text(theme)
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(appearance.muted)
              .padding(.horizontal, 5.5)
              .padding(.vertical, 2)
              .background(appearance.surfaceActive.opacity(0.65), in: Capsule())
              .lineLimit(1)
          }
        }

        if req.resolvedTurnCount > 1 {
          Button {
            withAnimation(.easeOut(duration: 0.14)) {
              showTurnsTimeline.toggle()
            }
          } label: {
            HStack(spacing: 3) {
              Image(systemName: "bubble.left.and.bubble.right")
                .font(.system(size: 8.5, weight: .semibold))
              Text("\(req.resolvedTurnCount) turns")
                .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
              Image(systemName: showTurnsTimeline ? "chevron.up" : "chevron.down")
                .font(.system(size: 7.5, weight: .bold))
            }
            .foregroundStyle(appearance.accent)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(appearance.accent.opacity(0.12), in: Capsule())
            .overlay(Capsule().strokeBorder(appearance.accent.opacity(0.28), lineWidth: 0.5))
            .fixedSize(horizontal: true, vertical: false)
          }
          .buttonStyle(.plain)
          .help(showTurnsTimeline ? "Hide follow-up timeline" : "Expand consolidated follow-up timeline")
        }

        Spacer(minLength: 4)

        if let age = FleetConsumer.age(req.updatedAt ?? req.createdAt) {
          Text(age == "now" ? "now" : "\(age) ago")
            .font(.system(size: 10).monospacedDigit())
            .foregroundStyle(appearance.muted)
            .fixedSize(horizontal: true, vertical: false)
        }
      }

      // Request summary
      Text(req.summary)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(req.isDone ? appearance.muted : appearance.ink)
        .lineLimit(2)
        .fixedSize(horizontal: false, vertical: true)

      if !showTurnsTimeline,
         req.resolvedTurnCount > 1,
         let latest = req.latestSummary,
         !latest.isEmpty,
         latest.caseInsensitiveCompare(req.summary) != .orderedSame {
        Text("Latest: \(latest)")
          .font(.system(size: 10.5))
          .foregroundStyle(appearance.inkSecondary)
          .lineLimit(1)
          .truncationMode(.tail)
      }

      // Expandable inline living-thread timeline
      if showTurnsTimeline && req.resolvedTurnCount > 1 {
        turnsTimelineSection
      }

      // Structured Receipt (PR 2b)
      if let receipt = req.receipt {
        let trail: [String] = {
          var parts: [String] = []
          if let heard = receipt.heardAt, !heard.isEmpty, let age = FleetConsumer.age(heard) {
            parts.append("Heard ✓ \(age == "now" ? "now" : "\(age) ago")")
          }
          if let handed = receipt.handedTo, !handed.isEmpty {
            parts.append("Handed to \(handed) ✓")
          }
          if let proof = receipt.lastProof, !proof.isEmpty {
            parts.append("Last proof: \(proof)")
          }
          return parts
        }()
        VStack(alignment: .leading, spacing: 2) {
          if !trail.isEmpty {
            Text(trail.joined(separator: " · "))
              .font(.system(size: 10))
              .foregroundStyle(appearance.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
          if let blocker = receipt.blocker, !req.isDone && !req.isClosedWithoutProof {
            let who = blocker.who.trimmingCharacters(in: .whitespacesAndNewlines)
            let what = blocker.what?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !what.isEmpty || (!who.isEmpty && who != "nobody") {
              let whoText = who.isEmpty ? "Blocker" : who.capitalized
              Text(what.isEmpty ? "Blocked by: \(whoText)" : "Blocked by: \(whoText) — \(what)")
                .font(.system(size: 10.5))
                .foregroundStyle(req.normalizedStage == "stalled" ? appearance.caution : appearance.muted)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }
      if !req.isDone && !req.isClosedWithoutProof && req.normalizedStage == "waiting_on_you",
         let onOpenQuestion {
        Button {
          onOpenQuestion(req.questionId ?? "")
        } label: {
          HStack(spacing: 3) {
            Text("Waiting on you → Open in Inbox")
            Image(systemName: "chevron.right").font(.system(size: 8.5, weight: .semibold))
          }
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(appearance.caution)
        }
        .buttonStyle(.plain)
      }
      if req.isClosedWithoutProof {
        HStack {
          Text("Closed without proof")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(appearance.caution)
          Spacer()
          Button("Reopen") {
            Task { _ = await fleet.updateOwnerRequestStatus(id: req.id, status: "open") }
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          .disabled(isUpdating)
        }
      }

      // Status reason
      if let reason = req.statusReason, !reason.isEmpty {
        Text(reason)
          .font(.system(size: 11))
          .foregroundStyle(appearance.muted)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
      }

      // Supervisor's Last Reply preview (2 lines by default, tap to expand)
      if let reply = req.lastReply, !reply.isEmpty {
        Button {
          withAnimation(.easeOut(duration: 0.14)) {
            showFullReply.toggle()
          }
        } label: {
          HStack(alignment: .top, spacing: 6) {
            RoundedRectangle(cornerRadius: 1)
              .fill(appearance.edgeStrong)
              .frame(width: 2)
            VStack(alignment: .leading, spacing: 2) {
              Text("Supervisor: \(reply)")
                .font(.system(size: 10.5))
                .foregroundStyle(appearance.inkSecondary)
                .lineLimit(showFullReply ? nil : 2)
                .fixedSize(horizontal: false, vertical: true)
                .multilineTextAlignment(.leading)
              if reply.count > 100 {
                Text(showFullReply ? "Show less" : "Show more")
                  .font(.system(size: 9.5, weight: .medium))
                  .foregroundStyle(appearance.accent)
              }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
          }
          .padding(.vertical, 4)
          .padding(.horizontal, 6)
          .background(appearance.surfaceActive.opacity(0.55), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
          .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
        .help(showFullReply ? "Collapse Supervisor reply" : "Tap to read full Supervisor reply")
      }

      // Inline feedback banner after sending a follow-up or reply
      if let notice = sentNotice {
        HStack(spacing: 4) {
          Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 10, weight: .semibold))
          Text(notice)
            .font(.system(size: 10.5, weight: .medium))
          Spacer(minLength: 0)
          Button {
            withAnimation(.easeOut(duration: 0.12)) {
              sentNotice = nil
            }
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 8.5, weight: .semibold))
              .foregroundStyle(appearance.muted)
          }
          .buttonStyle(.plain)
        }
        .foregroundStyle(Color.green.opacity(0.85))
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background(Color.green.opacity(0.10), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
      }

      // Expandable inline reply composer
      if showReplyBox {
        HStack(alignment: .bottom, spacing: 5) {
          TextField("Reply to Supervisor about this request…", text: $replyDraft, axis: .vertical)
            .shiftReturnInsertsNewline()
            .textFieldStyle(.plain)
            .font(.system(size: 11))
            .foregroundStyle(appearance.ink)
            .lineLimit(1...4)
            .onSubmit { submitInlineReply() }

          Button {
            submitInlineReply()
          } label: {
            Text("Send")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(.white)
              .padding(.horizontal, 8)
              .padding(.vertical, 4)
              .background(
                canSendReply ? appearance.accent : appearance.muted.opacity(0.35),
                in: RoundedRectangle(cornerRadius: 5, style: .continuous)
              )
          }
          .buttonStyle(.plain)
          .disabled(!canSendReply)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .background(appearance.sidebarBg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .strokeBorder(appearance.accent.opacity(0.42), lineWidth: 0.75)
        )
      }

      // Footer Row 1: Primary actions (Smart suggested action + Reply)
      if !req.isDone {
        HStack(spacing: 6) {
          if let action = primarySuggestedAction {
            let tint = actionTint(for: action.kind)
            Button {
              performSuggestedAction(action)
            } label: {
              HStack(spacing: 4) {
                Image(systemName: actionIcon(for: action.kind))
                  .font(.system(size: 9.5, weight: .semibold))
                Text(action.label)
                  .font(.system(size: 10.5, weight: .semibold))
                  .lineLimit(1)
              }
              .foregroundStyle(tint)
              .padding(.horizontal, 8)
              .padding(.vertical, 4)
              .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
              .overlay(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                  .strokeBorder(tint.opacity(0.30), lineWidth: 0.5)
              )
              .fixedSize(horizontal: true, vertical: false)
            }
            .buttonStyle(.plain)
            .disabled(isUpdating)
            .help(actionHelp(for: action))
          }

          Button {
            withAnimation(.easeOut(duration: 0.14)) {
              showReplyBox.toggle()
              if showReplyBox {
                sentNotice = nil
              }
            }
          } label: {
            HStack(spacing: 4) {
              Image(systemName: showReplyBox ? "xmark" : "arrowshape.turn.up.left")
                .font(.system(size: 9.5, weight: .semibold))
              Text(showReplyBox ? "Cancel" : "Reply")
                .font(.system(size: 10.5, weight: .semibold))
                .lineLimit(1)
            }
            .foregroundStyle(showReplyBox ? appearance.ink : appearance.inkSecondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
              showReplyBox ? appearance.surfaceActive : appearance.surfaceActive.opacity(0.75),
              in: RoundedRectangle(cornerRadius: 5, style: .continuous)
            )
            .overlay(
              RoundedRectangle(cornerRadius: 5, style: .continuous)
                .strokeBorder(appearance.edgeStrong, lineWidth: 0.5)
            )
            .fixedSize(horizontal: true, vertical: false)
          }
          .buttonStyle(.plain)
          .help(showReplyBox ? "Hide reply box" : "Reply directly to Supervisor about this request")

          Spacer(minLength: 0)
        }
      }

      // Footer Row 2: Utilities (Jump · Chat · PR #N ↗ · ✓ Done / Reopen · Dismiss)
      if isReadyToVerify {
        VStack(alignment: .leading, spacing: 6) {
          ScrollView(.horizontal, showsIndicators: false) {
            utilityLinksRow
          }
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)

          HStack(spacing: 5) {
            Button {
              Task {
                _ = await fleet.updateOwnerRequestStatus(id: req.id, status: "done")
              }
            } label: {
              HStack(spacing: 3.5) {
                Image(systemName: "checkmark.circle")
                  .font(.system(size: 9.5, weight: .semibold))
                Text("Looks done? Confirm")
                  .font(.system(size: 10, weight: .semibold))
                  .lineLimit(1)
              }
              .foregroundStyle(Color.green.opacity(0.9))
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .background(Color.green.opacity(0.11), in: Capsule())
              .overlay(
                Capsule().strokeBorder(Color.green.opacity(0.28), lineWidth: 0.5)
              )
              .fixedSize(horizontal: true, vertical: false)
            }
            .buttonStyle(.plain)
            .disabled(isUpdating)
            .help("Confirm this work looks done and mark request complete")

            Spacer(minLength: 4)

            statusButtonsRow
          }
        }
      } else {
        HStack(spacing: 5) {
          ScrollView(.horizontal, showsIndicators: false) {
            utilityLinksRow
          }
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)

          statusButtonsRow
        }
      }
    }
    .padding(9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(
          (!req.isDone && req.normalizedStage == "waiting_on_you") ? appearance.caution.opacity(0.28) : appearance.edge,
          lineWidth: 0.5
        )
    )
  }

  private var turnsTimelineSection: some View {
    let items = req.turns ?? []
    return VStack(alignment: .leading, spacing: 5) {
      if !items.isEmpty {
        ForEach(Array(items.enumerated()), id: \.element.id) { idx, turn in
          HStack(alignment: .top, spacing: 6) {
            VStack(spacing: 2) {
              Circle()
                .fill(idx == items.count - 1 ? appearance.accent : appearance.muted.opacity(0.6))
                .frame(width: 5, height: 5)
                .padding(.top, 4)
              if idx < items.count - 1 {
                Rectangle()
                  .fill(appearance.edgeStrong)
                  .frame(width: 1)
                  .frame(maxHeight: .infinity)
              }
            }
            VStack(alignment: .leading, spacing: 2) {
              HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(turn.summary)
                  .font(.system(size: 10.5, weight: idx == items.count - 1 ? .medium : .regular))
                  .foregroundStyle(appearance.ink)
                  .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if let age = FleetConsumer.age(turn.createdAt) {
                  Text(age == "now" ? "now" : "\(age)")
                    .font(.system(size: 9.5).monospacedDigit())
                    .foregroundStyle(appearance.muted)
                }
              }
              if let reply = turn.replySummary, !reply.isEmpty {
                Text("Supervisor: \(reply)")
                  .font(.system(size: 10))
                  .foregroundStyle(appearance.muted)
                  .lineLimit(2)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
          }
        }
      } else if let latest = req.latestSummary, !latest.isEmpty {
        Text("Latest follow-up: \(latest)")
          .font(.system(size: 10.5))
          .foregroundStyle(appearance.inkSecondary)
          .fixedSize(horizontal: false, vertical: true)
      } else {
        Text("Consolidated across \(req.resolvedTurnCount) turns in this request thread.")
          .font(.system(size: 10.5))
          .foregroundStyle(appearance.muted)
      }
    }
    .padding(7)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.sidebarBg.opacity(0.7), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
  }

  private var utilityLinksRow: some View {
    HStack(spacing: 5) {
      if let onOpenRequestThread, req.effectiveThreadRootId != nil {
        Button {
          onOpenRequestThread()
        } label: {
          HStack(spacing: 3) {
            Image(systemName: "bubble.left.and.bubble.right")
              .font(.system(size: 9, weight: .semibold))
            Text(req.resolvedTurnCount > 1 ? "Thread (\(req.resolvedTurnCount))" : "Thread")
              .font(.system(size: 10, weight: .semibold))
          }
          .foregroundStyle(appearance.accent)
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(appearance.accentSoft, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
          .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .help("Open focused thread for this request")
      }
      if let msgId = req.messageId, !msgId.isEmpty {
        Button {
          onJumpToMessage(msgId)
        } label: {
          HStack(spacing: 3) {
            Image(systemName: "arrow.up.left")
              .font(.system(size: 9, weight: .semibold))
            Text("Jump")
              .font(.system(size: 10, weight: .medium))
          }
          .foregroundStyle(appearance.inkSecondary)
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
          .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .help("Scroll Supervisor chat to this request turn")
      }

      if let tk = req.threadKey, !tk.isEmpty {
        Button {
          onOpenThread(tk)
        } label: {
          HStack(spacing: 3) {
            Image(systemName: "terminal")
              .font(.system(size: 9, weight: .semibold))
            Text("Chat")
              .font(.system(size: 10, weight: .medium))
          }
          .foregroundStyle(appearance.accent)
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(appearance.accentSoft, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
          .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .help("Open linked agent chat")
      }

      if let prURL = req.githubURL {
        Button {
          NSWorkspace.shared.open(prURL)
        } label: {
          HStack(spacing: 3) {
            Image(systemName: "arrow.triangle.pull")
              .font(.system(size: 9, weight: .semibold))
            Text(prButtonLabel)
              .font(.system(size: 10, weight: .medium, design: .monospaced))
              .lineLimit(1)
          }
          .foregroundStyle(Color.blue)
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(Color.blue.opacity(0.11), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
          .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .help("Open \(req.prRef ?? "PR") on GitHub")
      }
    }
  }

  private var statusButtonsRow: some View {
    HStack(spacing: 4) {
      Button {
        Task {
          _ = await fleet.updateOwnerRequestStatus(id: req.id, status: req.isDone ? "open" : "done")
        }
      } label: {
        if isUpdating {
          ProgressView().controlSize(.mini)
        } else {
          HStack(spacing: 3) {
            Image(systemName: req.isDone ? "arrow.uturn.backward" : "checkmark")
              .font(.system(size: 9, weight: .bold))
            Text(req.isDone ? "Reopen" : "Done")
              .font(.system(size: 10, weight: .semibold))
          }
          .foregroundStyle(req.isDone ? appearance.muted : Color.green.opacity(0.85))
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(
            (req.isDone ? appearance.surfaceActive : Color.green.opacity(0.12)),
            in: RoundedRectangle(cornerRadius: 5, style: .continuous)
          )
          .fixedSize(horizontal: true, vertical: false)
        }
      }
      .buttonStyle(.plain)
      .disabled(isUpdating)
      .help(req.isDone ? "Reopen request" : "Mark request done")

      if !req.isDone {
        Button {
          Task {
            _ = await fleet.updateOwnerRequestStatus(id: req.id, status: "dismissed")
          }
        } label: {
          Text("Dismiss")
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(appearance.muted)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(appearance.surfaceActive.opacity(0.7), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .disabled(isUpdating)
        .help("Dismiss this request")
      }
    }
    .fixedSize(horizontal: true, vertical: false)
  }

  private func actionIcon(for kind: String) -> String {
    switch kind.lowercased() {
    case "review_decision":
      return "exclamationmark.circle.fill"
    case "retry":
      return "arrow.clockwise"
    case "nudge":
      return "paperplane.fill"
    default:
      return "bolt.fill"
    }
  }

  private func actionTint(for kind: String) -> Color {
    switch kind.lowercased() {
    case "review_decision", "retry":
      return appearance.caution
    default:
      return appearance.accent
    }
  }

  private func actionHelp(for action: FleetOwnerRequestAction) -> String {
    switch action.kind.lowercased() {
    case "review_decision":
      return "Open linked #needs-you decision"
    case "retry":
      return "Retry handoff with Supervisor and mark moving forward"
    case "nudge":
      return "Send follow-up nudge to Supervisor"
    default:
      return action.label
    }
  }

  private func defaultPrompt(for kind: String) -> String {
    let projSuffix = (req.project?.isEmpty == false) ? " on #\(req.project!)" : ""
    let prSuffix = (req.prRef?.isEmpty == false) ? " (\(req.prRef!))" : ""
    switch kind.lowercased() {
    case "retry":
      return "Please retry handling my earlier request (\"\(req.summary)\"\(projSuffix)\(prSuffix)) — the previous handoff did not complete. Confirm once an agent is actively working on it."
    default:
      return "Please follow up and move forward on my earlier request (\"\(req.summary)\"\(projSuffix)\(prSuffix)). Let me know current status and next steps."
    }
  }

  private func performSuggestedAction(_ action: FleetOwnerRequestAction) {
    let kind = action.kind.lowercased()
    if kind == "review_decision" {
      if let onOpenQuestion {
        onOpenQuestion(req.questionId ?? "")
        return
      }
      if let prompt = action.prompt, !prompt.isEmpty {
        onSendToSupervisor(prompt)
        withAnimation(.easeOut(duration: 0.14)) {
          sentNotice = "Sent to Supervisor ✓"
        }
      }
      return
    }

    let prompt = action.prompt ?? defaultPrompt(for: kind)
    onSendToSupervisor(prompt)
    withAnimation(.easeOut(duration: 0.14)) {
      sentNotice = "Sent to Supervisor ✓"
    }
    if req.normalizedStage != "moving_forward" {
      Task {
        _ = await fleet.updateOwnerRequestStatus(id: req.id, status: "moving_forward")
      }
    }
  }

  private func submitInlineReply() {
    let replyText = replyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !replyText.isEmpty else { return }
    if let onReplyToRequest {
      onReplyToRequest(replyText)
    } else {
      let projectTag = (req.project?.isEmpty == false) ? req.project! : "General"
      let message = "Regarding my earlier request (\"\(req.summary)\" on #\(projectTag)): \(replyText)"
      onSendToSupervisor(message)
    }
    replyDraft = ""
    withAnimation(.easeOut(duration: 0.14)) {
      showReplyBox = false
      sentNotice = "Sent ✓"
    }
  }
}
