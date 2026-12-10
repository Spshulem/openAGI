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
  case done

  var id: String { rawValue }

  var title: String {
    switch self {
    case .open: return "All Open"
    case .waitingOnYou: return "Needs You"
    case .movingForward: return "In Progress"
    case .done: return "Done"
    }
  }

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

// MARK: - Supervisor Right Rail View (Requests | Projects, with On-Demand Project Inspector)

struct SupervisorRightRailView: View {
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  @Binding var selectedTab: SupervisorRightRailTab
  @Binding var inspectedProjectId: String?

  let onClose: () -> Void
  let onJumpToMessage: (String) -> Void
  let onOpenThread: (String) -> Void
  let onOpenProjectChannel: (String) -> Void
  let onOpenProjectsBoard: (String?) -> Void
  let onMessageSupervisorAboutProject: (String, String) -> Void
  let onSendToSupervisor: (String) -> Void
  let onOpenQuestion: ((String) -> Void)?

  @State private var requestFilter: OwnerRequestFilter = .open
  @State private var requestSearch: String = ""

  private var requests: [FleetOwnerRequest] {
    fleet.ownerRequests?.requests ?? []
  }

  private var openRequestsCount: Int {
    fleet.ownerRequests?.counts?.open ?? requests.filter { !$0.isDone }.count
  }

  private var filteredRequests: [FleetOwnerRequest] {
    let q = requestSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return requests.filter { req in
      guard requestFilter.matches(req) else { return false }
      guard !q.isEmpty else { return true }
      if req.summary.lowercased().contains(q) { return true }
      if let p = req.project, p.lowercased().contains(q) { return true }
      if let r = req.statusReason, r.lowercased().contains(q) { return true }
      if let lr = req.lastReply, lr.lowercased().contains(q) { return true }
      if let pr = req.prRef, pr.lowercased().contains(q) { return true }
      return false
    }
  }

  private struct RequestBucketSection: Identifiable {
    let title: String
    let items: [FleetOwnerRequest]
    var id: String { title }
  }

  private static let requestBucketOrder = ["Today", "Yesterday", "This Week", "Earlier"]

  private static func bucket(for isoDate: String?, now: Date = Date(), calendar: Calendar = .current) -> String {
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

  private var groupedFilteredRequests: [RequestBucketSection] {
    var buckets: [String: [FleetOwnerRequest]] = [:]
    let now = Date()
    let calendar = Calendar.current
    for req in filteredRequests {
      let key = Self.bucket(for: req.updatedAt ?? req.createdAt, now: now, calendar: calendar)
      buckets[key, default: []].append(req)
    }
    return Self.requestBucketOrder.compactMap { title in
      guard let items = buckets[title], !items.isEmpty else { return nil }
      return RequestBucketSection(title: title, items: items)
    }
  }

  private var projectsBoard: ProjectsBoardSnapshot {
    ProjectsBoardBuilder.build(
      portfolio: fleet.portfolio,
      hierarchyProjects: fleet.hierarchyProjects,
      threads: fleet.threads,
      questions: fleet.questions
    )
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

        switch selectedTab {
        case .requests:
          requestsTabContent
        case .projects:
          projectsTabContent
        }
      }
      .background(appearance.sidebarBg)
      .task {
        async let r: Void = fleet.fetchOwnerRequests()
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
            await fleet.fetchOwnerRequests()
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

  private var requestsTabContent: some View {
    VStack(spacing: 0) {
      VStack(alignment: .leading, spacing: 7) {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 5) {
            ForEach(OwnerRequestFilter.allCases) { filter in
              let active = requestFilter == filter
              let count = requests.filter { filter.matches($0) }.count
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
        let sections = groupedFilteredRequests
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 8) {
            ForEach(sections) { section in
              HStack(spacing: 5) {
                Text("\(section.title) · \(section.items.count)")
                  .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                  .foregroundStyle(appearance.muted)
                  .textCase(.uppercase)
                Rectangle()
                  .fill(appearance.edge)
                  .frame(height: 0.5)
              }
              .padding(.top, section.id == sections.first?.id ? 0 : 4)
              .padding(.bottom, 1)

              ForEach(section.items) { req in
                OwnerRequestRowCard(
                  req: req,
                  fleet: fleet,
                  onJumpToMessage: onJumpToMessage,
                  onOpenThread: onOpenThread,
                  onSendToSupervisor: onSendToSupervisor,
                  onOpenQuestion: onOpenQuestion
                )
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
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  let onJumpToMessage: (String) -> Void
  let onOpenThread: (String) -> Void
  let onSendToSupervisor: (String) -> Void
  let onOpenQuestion: ((String) -> Void)?

  @State private var showReplyBox: Bool = false
  @State private var replyDraft: String = ""
  @State private var showFullReply: Bool = false
  @State private var sentNotice: String? = nil

  private var isUpdating: Bool {
    fleet.updatingRequestIds.contains(req.id)
  }

  private var stagePresentation: (label: String, color: Color) {
    if req.isDone {
      let isDismissed = req.status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "dismissed"
      return (isDismissed ? "Dismissed" : "Done", isDismissed ? appearance.muted : Color.green.opacity(0.75))
    }
    switch req.normalizedStage {
    case "moving_forward":
      return ("In Progress", appearance.accent)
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
      // Top row: Stage pill + Project badge + Relative timestamp
      HStack(spacing: 5) {
        Text(stageInfo.label)
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(stageInfo.color)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(stageInfo.color.opacity(0.13), in: Capsule())
          .fixedSize(horizontal: true, vertical: false)

        if let proj = req.project, !proj.isEmpty {
          Text("#\(proj)")
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(appearance.inkSecondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(appearance.surfaceActive, in: Capsule())
            .lineLimit(1)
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

  private var utilityLinksRow: some View {
    HStack(spacing: 5) {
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
    let projectTag = (req.project?.isEmpty == false) ? req.project! : "General"
    let message = "Regarding my earlier request (\"\(req.summary)\" on #\(projectTag)): \(replyText)"
    onSendToSupervisor(message)
    replyDraft = ""
    withAnimation(.easeOut(duration: 0.14)) {
      showReplyBox = false
      sentNotice = "Sent ✓"
    }
  }
}
