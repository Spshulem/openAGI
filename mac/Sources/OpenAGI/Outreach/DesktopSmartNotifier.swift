import Foundation
import UserNotifications

/// Smart macOS Notification Center alerts for:
///   1. New Needs You / review questions (real project, headline, summary, inline Reply/Review/Dismiss)
///   2. Pending approvals (inline Approve / Deny / Review, opening native Supervisor Workspace)
///   3. Verified "Done: <goal>" outcomes from `/fleet/api/active-work` (matching iOS `src/mobile-push.js`)
///
/// Quiet-hours aware, deduplicated across launches, and capped per pass so
/// reconnects and bursts never flood Notification Center.
@MainActor
final class DesktopSmartNotifier {
  static let shared = DesktopSmartNotifier()

  nonisolated static let kindUserInfoKey = "desktopSmartKind"
  nonisolated static let questionIdKey = "questionId"
  nonisolated static let actionIdKey = "actionId"
  nonisolated static let outcomeIdKey = "outcomeId"
  nonisolated static let threadKeyKey = "threadKey"

  nonisolated static let categoryQuestion = "desktop-fleet-question"
  nonisolated static let categoryQuestionReply = "desktop-fleet-question-reply"
  nonisolated static let categoryApproval = "desktop-approval"
  nonisolated static let categoryOutcome = "desktop-outcome"

  nonisolated static let actionReview = "review"
  nonisolated static let actionReply = "reply"
  nonisolated static let actionDismiss = "dismiss"
  nonisolated static let actionApprove = "approve"
  nonisolated static let actionDeny = "deny"

  static let enabledDefaultsKey = "desktopSmartNotifications.enabled"
  private static let seenQuestionsKey = "desktopSmartNotifications.seenQuestionIDs"
  private static let seenApprovalsKey = "desktopSmartNotifications.seenApprovalIDs"
  private static let seenOutcomesKey = "desktopSmartNotifications.seenOutcomeIDs"
  private static let outcomesSinceKey = "desktopSmartNotifications.outcomesSince"
  private static let outcomesThroughKey = "desktopSmartNotifications.outcomesThrough"
  private static let outcomesThroughIdKey = "desktopSmartNotifications.outcomesThroughId"

  static let maxPerPass = 5
  static let maxSeenHistory = 300
  static let outcomesPollInterval: TimeInterval = 60

  struct VerifiedOutcomeItem: Decodable, Equatable {
    struct EvidenceLink: Decodable, Equatable {
      let ref: String?
      let url: String?
    }
    struct OwnerRef: Decodable, Equatable {
      let threadKey: String?
    }

    let id: String
    let goal: String?
    let project: String?
    let theme: String?
    let state: String?
    let followThroughState: String?
    let outcomeVerified: Bool?
    let verifiedAt: String?
    let verifiedBy: String?
    let prRef: String?
    let evidenceLinks: [EvidenceLink]?
    let owner: OwnerRef?

    var isVerifiedDone: Bool {
      guard outcomeVerified == true else { return false }
      let done = (state == "done" || followThroughState == "done")
      guard done, let verifiedAt, DesktopSmartNotifier.parseISO(verifiedAt) != nil else { return false }
      return true
    }

    var primaryEvidenceRef: String? {
      if let prRef = DesktopSmartNotifier.cleanText(prRef), !prRef.isEmpty { return prRef }
      for link in evidenceLinks ?? [] {
        if let ref = DesktopSmartNotifier.cleanText(link.ref), !ref.isEmpty { return ref }
        if let url = DesktopSmartNotifier.cleanText(link.url), !url.isEmpty { return url }
      }
      return nil
    }
  }

  private struct ActiveWorkResponse: Decodable {
    let items: [VerifiedOutcomeItem]?
  }

  struct NotificationPayload: Equatable {
    let identifier: String
    let title: String
    let subtitle: String
    let body: String
    let categoryIdentifier: String
    let threadIdentifier: String
    let userInfo: [String: String]
  }

  private let defaults: UserDefaults
  private let isQuietHours: @MainActor () -> Bool
  private let deliverPayload: (NotificationPayload) -> Void
  private let fetchOutcomes: (URLRequest) async throws -> (Data, URLResponse)
  private let nowProvider: () -> Date

  private var seenQuestions: [String]
  private var seenQuestionSet: Set<String>
  private var seenApprovals: [String]
  private var seenApprovalSet: Set<String>
  private var seenOutcomes: [String]
  private var seenOutcomeSet: Set<String>
  private var hasHydratedQuestions: Bool
  private var lastOutcomesPollAt: Date?
  private var outcomesPollInFlight = false

  init(
    defaults: UserDefaults = .standard,
    isQuietHours: (@MainActor () -> Bool)? = nil,
    deliverPayload: ((NotificationPayload) -> Void)? = nil,
    fetchOutcomes: @escaping (URLRequest) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(for: $0) },
    now: @escaping () -> Date = { Date() }
  ) {
    self.defaults = defaults
    self.isQuietHours = isQuietHours ?? { OutreachConsumer.shared.inQuietHours() }
    self.deliverPayload = deliverPayload ?? Self.postToUserNotificationCenter
    self.fetchOutcomes = fetchOutcomes
    self.nowProvider = now

    let savedQuestions = defaults.stringArray(forKey: Self.seenQuestionsKey) ?? []
    self.seenQuestions = savedQuestions
    self.seenQuestionSet = Set(savedQuestions)
    // If we have never persisted any seen questions yet, seed on first fleet
    // refresh instead of flooding Notification Center with existing backlog.
    self.hasHydratedQuestions = !savedQuestions.isEmpty

    let savedApprovals = defaults.stringArray(forKey: Self.seenApprovalsKey) ?? []
    self.seenApprovals = savedApprovals
    self.seenApprovalSet = Set(savedApprovals)

    let savedOutcomes = defaults.stringArray(forKey: Self.seenOutcomesKey) ?? []
    self.seenOutcomes = savedOutcomes
    self.seenOutcomeSet = Set(savedOutcomes)
  }

  var isEnabled: Bool {
    defaults.object(forKey: Self.enabledDefaultsKey) as? Bool ?? true
  }

  // MARK: - Notification Categories

  nonisolated static func categories() -> [UNNotificationCategory] {
    let review = UNNotificationAction(identifier: actionReview, title: "Review", options: [.foreground])
    let dismiss = UNNotificationAction(identifier: actionDismiss, title: "Dismiss", options: [])
    let reply = UNTextInputNotificationAction(
      identifier: actionReply,
      title: "Reply",
      options: [],
      textInputButtonTitle: "Send",
      textInputPlaceholder: "Type your answer..."
    )
    let approve = UNNotificationAction(identifier: actionApprove, title: "Approve", options: [])
    let deny = UNNotificationAction(identifier: actionDeny, title: "Deny", options: [.destructive])
    let openDone = UNNotificationAction(identifier: actionReview, title: "Open", options: [.foreground])

    return [
      UNNotificationCategory(
        identifier: categoryQuestion,
        actions: [review, dismiss],
        intentIdentifiers: [],
        options: []
      ),
      UNNotificationCategory(
        identifier: categoryQuestionReply,
        actions: [reply, review, dismiss],
        intentIdentifiers: [],
        options: []
      ),
      UNNotificationCategory(
        identifier: categoryApproval,
        actions: [approve, deny, review],
        intentIdentifiers: [],
        options: []
      ),
      UNNotificationCategory(
        identifier: categoryOutcome,
        actions: [openDone],
        intentIdentifiers: [],
        options: []
      ),
    ]
  }

  // MARK: - Pure Formatting Helpers

  nonisolated static func cleanText(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let collapsed = raw
      .replacingOccurrences(of: #"`+"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"\*\*([^*]+)\*\*"#, with: "$1", options: .regularExpression)
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return collapsed.isEmpty ? nil : collapsed
  }

  nonisolated static func capText(_ text: String, max: Int) -> String {
    guard text.count > max, max > 1 else { return text }
    let prefix = String(text.prefix(max - 1)).trimmingCharacters(in: .whitespacesAndNewlines)
    return "\(prefix)…"
  }

  nonisolated static func parseISO(_ value: String) -> Date? {
    let withFrac = ISO8601DateFormatter()
    withFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = withFrac.date(from: value) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: value)
  }

  nonisolated static func formatISO(_ date: Date) -> String {
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fmt.string(from: date)
  }

  nonisolated static func questionIdentifier(for questionId: String) -> String {
    "desktop-fleet-question-\(questionId)"
  }

  nonisolated static func makeQuestionPayload(_ question: FleetQuestion, brief: FleetCardBrief? = nil) -> NotificationPayload {
    let contextTag = [question.project, question.chatLabel]
      .compactMap { cleanText($0) }
      .first(where: { $0.lowercased() != "general" })
    let title = contextTag.map { "Needs You · \(capText($0, max: 44))" } ?? "Needs You"

    let headline = [question.decisionHeadline, brief?.headline, question.title]
      .compactMap { cleanText($0) }
      .first ?? "Decision ready for review"
    let subtitle = capText(headline, max: 100)

    let rawSummary = [
      question.decisionFact,
      brief?.decision,
      brief?.summary,
      brief?.recommendation,
      question.body
    ]
      .compactMap { cleanText($0) }
      .first(where: { $0.caseInsensitiveCompare(headline) != .orderedSame })

    let options = question.tappableOptions.filter {
      let lower = $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      return !lower.isEmpty && lower != "answer question" && lower != "dismiss"
    }
    let optionsSuffix = options.isEmpty ? nil : "Options: \(options.prefix(3).joined(separator: " · "))"

    let bodyParts = [rawSummary.map { capText($0, max: 160) }, optionsSuffix].compactMap { $0 }
    let body = capText(bodyParts.isEmpty ? "Open OpenAGI to review." : bodyParts.joined(separator: "\n"), max: 220)

    let replyable = question.canReply || question.isClarificationQuestion
    return NotificationPayload(
      identifier: questionIdentifier(for: question.id),
      title: title,
      subtitle: subtitle,
      body: body,
      categoryIdentifier: replyable ? categoryQuestionReply : categoryQuestion,
      threadIdentifier: "openagi-needs-you",
      userInfo: [
        kindUserInfoKey: "fleet-question",
        questionIdKey: question.id,
      ]
    )
  }

  nonisolated static func makeQuestionRequest(_ question: FleetQuestion, brief: FleetCardBrief? = nil) -> UNNotificationRequest {
    makeRequest(from: makeQuestionPayload(question, brief: brief))
  }

  nonisolated static func makeApprovalPayload(id: String, summary: String, toolName: String? = nil) -> NotificationPayload {
    let cleanSummary = cleanText(summary) ?? (cleanText(toolName).map { "Run \($0)" } ?? "Agent action waiting for approval")
    return NotificationPayload(
      identifier: "desktop-approval-\(id)",
      title: "Approval needed",
      subtitle: capText(cleanSummary, max: 100),
      body: "Approve or deny right here, or click to review.",
      categoryIdentifier: categoryApproval,
      threadIdentifier: "openagi-approvals",
      userInfo: [
        kindUserInfoKey: "approval",
        actionIdKey: id,
      ]
    )
  }

  nonisolated static func makeOutcomePayload(_ item: VerifiedOutcomeItem) -> NotificationPayload {
    let goal = cleanText(item.goal)
    let title = goal.map { capText("Done: \($0)", max: 96) } ?? "Finished and verified"
    let subtitle = [item.project, item.theme]
      .compactMap { cleanText($0) }
      .first(where: { $0.lowercased() != "general" }) ?? ""
    let by = item.verifiedBy == "owner" ? "Confirmed by you" : "Verified"
    let bodyParts = [by, item.primaryEvidenceRef].compactMap { $0 }
    let body = capText(bodyParts.joined(separator: " · "), max: 200)
    var userInfo: [String: String] = [
      kindUserInfoKey: "outcome",
      outcomeIdKey: item.id,
    ]
    if let threadKey = cleanText(item.owner?.threadKey) {
      userInfo[threadKeyKey] = threadKey
    }
    return NotificationPayload(
      identifier: "desktop-outcome-\(item.id)",
      title: title,
      subtitle: capText(subtitle, max: 60),
      body: body,
      categoryIdentifier: categoryOutcome,
      threadIdentifier: "openagi-done",
      userInfo: userInfo
    )
  }

  nonisolated static func makeRequest(from payload: NotificationPayload) -> UNNotificationRequest {
    let content = UNMutableNotificationContent()
    content.title = payload.title
    if !payload.subtitle.isEmpty { content.subtitle = payload.subtitle }
    content.body = payload.body
    content.categoryIdentifier = payload.categoryIdentifier
    content.threadIdentifier = payload.threadIdentifier
    content.sound = .default
    content.userInfo = payload.userInfo
    return UNNotificationRequest(identifier: payload.identifier, content: content, trigger: nil)
  }

  private static func postToUserNotificationCenter(_ payload: NotificationPayload) {
    UNUserNotificationCenter.current().add(makeRequest(from: payload))
  }

  // MARK: - Live Event Observation

  /// Called from `FleetConsumer.apply(_:)` whenever fresh supervisor state lands.
  func observeFleetUpdate(
    questions: [FleetQuestion],
    cardBriefs: [String: FleetCardBrief],
    baseURL: URL? = nil,
    authToken: String? = nil,
    checkOutcomes: Bool = true
  ) {
    observeQuestions(questions, cardBriefs: cardBriefs)
    if checkOutcomes {
      scheduleVerifiedOutcomesCheck(baseURL: baseURL, authToken: authToken)
    }
  }

  func observeQuestions(_ questions: [FleetQuestion], cardBriefs: [String: FleetCardBrief]) {
    let waiting = questions.filter { $0.needsYou }
    // First snapshot on a fresh install seeds the seen-set without spamming
    // every already-open question.
    if !hasHydratedQuestions {
      hasHydratedQuestions = true
      recordSeen(&seenQuestions, &seenQuestionSet, ids: waiting.map(\.id), key: Self.seenQuestionsKey)
      return
    }
    guard isEnabled, !isQuietHours() else { return }

    let fresh = waiting.filter { !seenQuestionSet.contains($0.id) }
    guard !fresh.isEmpty else { return }

    var notified: [String] = []
    for question in fresh.prefix(Self.maxPerPass) {
      let payload = Self.makeQuestionPayload(question, brief: cardBriefs[question.id])
      deliverPayload(payload)
      notified.append(question.id)
    }
    recordSeen(&seenQuestions, &seenQuestionSet, ids: notified, key: Self.seenQuestionsKey)
  }

  func notifyApproval(id: String, summary: String, toolName: String? = nil) {
    let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else { return }
    guard isEnabled, !isQuietHours() else { return }
    guard !seenApprovalSet.contains(cleanId) else { return }
    let payload = Self.makeApprovalPayload(id: cleanId, summary: summary, toolName: toolName)
    deliverPayload(payload)
    recordSeen(&seenApprovals, &seenApprovalSet, ids: [cleanId], key: Self.seenApprovalsKey)
  }

  // MARK: - Verified Outcomes ("Done: <goal>")

  func scheduleVerifiedOutcomesCheck(baseURL: URL? = nil, authToken: String? = nil) {
    guard isEnabled else { return }
    // Seed the watermark on first run so historical completions never spam.
    if defaults.string(forKey: Self.outcomesSinceKey) == nil {
      defaults.set(Self.formatISO(nowProvider()), forKey: Self.outcomesSinceKey)
      return
    }
    guard !outcomesPollInFlight else { return }
    let now = nowProvider()
    if let last = lastOutcomesPollAt, now.timeIntervalSince(last) < Self.outcomesPollInterval {
      return
    }
    lastOutcomesPollAt = now
    outcomesPollInFlight = true
    let resolvedBase = baseURL ?? AppState.shared.baseURL
    let resolvedToken = authToken ?? AppState.shared.authToken()
    Task { @MainActor [weak self] in
      guard let self else { return }
      defer { self.outcomesPollInFlight = false }
      await self.pollVerifiedOutcomes(baseURL: resolvedBase, authToken: resolvedToken)
    }
  }

  func pollVerifiedOutcomes(baseURL: URL, authToken: String?) async {
    guard isEnabled else { return }
    let sinceISO: String
    if let existing = defaults.string(forKey: Self.outcomesSinceKey), !existing.isEmpty {
      sinceISO = existing
    } else {
      defaults.set(Self.formatISO(nowProvider()), forKey: Self.outcomesSinceKey)
      return
    }
    guard !isQuietHours() else { return }

    let throughISO = defaults.string(forKey: Self.outcomesThroughKey)
    let throughId = defaults.string(forKey: Self.outcomesThroughIdKey) ?? ""
    let querySince = throughISO ?? sinceISO

    var comps = URLComponents(url: baseURL.appendingPathComponent("fleet/api/active-work"), resolvingAgainstBaseURL: false)
    var queryItems = [
      URLQueryItem(name: "limit", value: "30"),
      URLQueryItem(name: "includeDone", value: "true"),
      URLQueryItem(name: "verifiedOnly", value: "true"),
      URLQueryItem(name: "verifiedSince", value: querySince),
    ]
    if let throughISO, !throughISO.isEmpty, !throughId.isEmpty {
      queryItems.append(URLQueryItem(name: "verifiedAfterId", value: throughId))
    }
    comps?.queryItems = queryItems
    guard let url = comps?.url else { return }

    var req = URLRequest(url: url)
    req.timeoutInterval = 12
    req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
    if let token = authToken, !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }

    do {
      let (data, response) = try await fetchOutcomes(req)
      guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return }
      let decoded = try JSONDecoder().decode(ActiveWorkResponse.self, from: data)
      processVerifiedOutcomes(decoded.items ?? [])
    } catch {
      // Best-effort: next poll retries cleanly with the unchanged watermark.
    }
  }

  func processVerifiedOutcomes(_ items: [VerifiedOutcomeItem]) {
    guard isEnabled, !isQuietHours() else { return }
    guard let sinceStr = defaults.string(forKey: Self.outcomesSinceKey),
          let sinceDate = Self.parseISO(sinceStr) else {
      defaults.set(Self.formatISO(nowProvider()), forKey: Self.outcomesSinceKey)
      return
    }
    let throughDate = defaults.string(forKey: Self.outcomesThroughKey).flatMap(Self.parseISO)
    let throughId = defaults.string(forKey: Self.outcomesThroughIdKey) ?? ""

    let sorted = items
      .filter(\.isVerifiedDone)
      .sorted { a, b in
        let da = Self.parseISO(a.verifiedAt ?? "") ?? .distantPast
        let db = Self.parseISO(b.verifiedAt ?? "") ?? .distantPast
        return da == db ? a.id < b.id : da < db
      }

    let fresh = sorted.filter { item in
      guard !seenOutcomeSet.contains(item.id),
            let verifiedDate = item.verifiedAt.flatMap(Self.parseISO),
            verifiedDate > sinceDate else { return false }
      if let throughDate {
        return verifiedDate > throughDate || (verifiedDate == throughDate && item.id > throughId)
      }
      return true
    }

    var notified: [String] = []
    for item in fresh.prefix(Self.maxPerPass) {
      deliverPayload(Self.makeOutcomePayload(item))
      notified.append(item.id)
      if let verifiedAt = item.verifiedAt {
        defaults.set(verifiedAt, forKey: Self.outcomesThroughKey)
        defaults.set(item.id, forKey: Self.outcomesThroughIdKey)
      }
    }
    recordSeen(&seenOutcomes, &seenOutcomeSet, ids: notified, key: Self.seenOutcomesKey)
  }

  // MARK: - Action Routing

  nonisolated static func isSmartNotificationResponse(_ response: UNNotificationResponse) -> Bool {
    response.notification.request.content.userInfo[kindUserInfoKey] is String
  }

  func handleAction(_ response: UNNotificationResponse) -> Bool {
    let info = response.notification.request.content.userInfo
    guard let kind = info[Self.kindUserInfoKey] as? String else { return false }
    let action = response.actionIdentifier
    if action == UNNotificationDismissActionIdentifier { return true }

    switch kind {
    case "fleet-question":
      guard let questionId = info[Self.questionIdKey] as? String, !questionId.isEmpty else { return true }
      if action == Self.actionReply, let textResponse = response as? UNTextInputNotificationResponse {
        let replyText = textResponse.userText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !replyText.isEmpty else { return true }
        Task {
          if let q = FleetConsumer.shared.questions.first(where: { $0.id == questionId }) {
            await FleetConsumer.shared.submitCustomAnswer(q, text: replyText)
          } else {
            await FleetConsumer.shared.refresh()
            if let q = FleetConsumer.shared.questions.first(where: { $0.id == questionId }) {
              await FleetConsumer.shared.submitCustomAnswer(q, text: replyText)
            }
          }
        }
        return true
      }
      if action == Self.actionDismiss {
        Task {
          if let q = FleetConsumer.shared.questions.first(where: { $0.id == questionId }) {
            await FleetConsumer.shared.dismiss(q)
          }
        }
        return true
      }
      SupervisorWindowController.shared.show(channel: .needsYou)
      SupervisorWindowController.shared.showQuestion(questionId)
      return true

    case "approval":
      guard let actionId = info[Self.actionIdKey] as? String, !actionId.isEmpty else { return true }
      if action == Self.actionApprove {
        Task { await PendingApprovalConsumer.shared.approve(actionId) }
        return true
      }
      if action == Self.actionDeny {
        Task { await PendingApprovalConsumer.shared.deny(actionId) }
        return true
      }
      SupervisorWindowController.shared.show(channel: .general)
      return true

    case "outcome":
      if let threadKey = info[Self.threadKeyKey] as? String, !threadKey.isEmpty {
        SupervisorWindowController.shared.show(channel: .projects)
        SupervisorWindowController.shared.showSession(threadKey)
      } else {
        SupervisorWindowController.shared.show(channel: .projects)
      }
      return true

    default:
      return false
    }
  }

  // MARK: - Persistence Helpers

  private func recordSeen(_ list: inout [String], _ set: inout Set<String>, ids: [String], key: String) {
    guard !ids.isEmpty else { return }
    var changed = false
    for id in ids where !set.contains(id) {
      list.append(id)
      set.insert(id)
      changed = true
    }
    guard changed else { return }
    if list.count > Self.maxSeenHistory {
      let overflow = list.count - Self.maxSeenHistory
      let dropped = list.prefix(overflow)
      list.removeFirst(overflow)
      for old in dropped { set.remove(old) }
    }
    defaults.set(list, forKey: key)
  }
}
