import XCTest
@testable import OpenAGI

@MainActor
final class DesktopSmartNotifierTests: XCTestCase {
  private var suiteName: String!
  private var defaults: UserDefaults!

  override func setUp() {
    super.setUp()
    suiteName = "DesktopSmartNotifierTests.\(UUID().uuidString)"
    defaults = UserDefaults(suiteName: suiteName)!
  }

  override func tearDown() {
    defaults.removePersistentDomain(forName: suiteName)
    defaults = nil
    suiteName = nil
    super.tearDown()
  }

  private func makeQuestion(
    id: String,
    title: String = "Approve deployment?",
    body: String = "Ready to deploy PR #42 to production.",
    project: String? = "Kudos",
    options: [String] = ["Approve", "Hold"],
    canReply: Bool = true,
    needsYou: Bool = true,
    decisionHeadline: String? = nil,
    decisionFact: String? = nil
  ) throws -> FleetQuestion {
    var obj: [String: Any] = [
      "id": id,
      "title": title,
      "body": body,
      "options": options,
      "canReply": canReply,
      "needsYou": needsYou,
    ]
    if let project { obj["project"] = project }
    if let decisionHeadline { obj["decisionHeadline"] = decisionHeadline }
    if let decisionFact { obj["decisionFact"] = decisionFact }
    let data = try JSONSerialization.data(withJSONObject: obj)
    return try JSONDecoder().decode(FleetQuestion.self, from: data)
  }

  func testQuestionsHydrateWithoutSpamThenNotifyNewAndDedupe() throws {
    var delivered: [DesktopSmartNotifier.NotificationPayload] = []
    let notifier = DesktopSmartNotifier(
      defaults: defaults,
      isQuietHours: { false },
      deliverPayload: { delivered.append($0) }
    )

    let existing = try makeQuestion(id: "fq_existing", title: "Old backlog item")
    // First observation seeds baseline without notifying.
    notifier.observeQuestions([existing], cardBriefs: [:])
    XCTAssertTrue(delivered.isEmpty)

    // New Needs You question fires with rich project/headline/summary + replyable category.
    let fresh = try makeQuestion(
      id: "fq_new_1",
      title: "Ship Kudos Zoom fix?",
      body: "All checks green on PR #12588.",
      project: "Kudos",
      options: ["Ship it", "Wait"],
      canReply: true,
      decisionHeadline: "Merge Kudos Zoom recording fix",
      decisionFact: "CI green on PR #12588; ready to deploy."
    )
    let ignoredNotNeedsYou = try makeQuestion(id: "fq_fyi", title: "FYI only", needsYou: false)

    notifier.observeQuestions([existing, fresh, ignoredNotNeedsYou], cardBriefs: [:])
    XCTAssertEqual(delivered.count, 1)
    let payload = try XCTUnwrap(delivered.first)
    XCTAssertEqual(payload.identifier, "desktop-fleet-question-fq_new_1")
    XCTAssertEqual(payload.title, "Needs You · Kudos")
    XCTAssertEqual(payload.subtitle, "Merge Kudos Zoom recording fix")
    XCTAssertTrue(payload.body.contains("CI green on PR #12588"))
    XCTAssertTrue(payload.body.contains("Options: Ship it · Wait"))
    XCTAssertEqual(payload.categoryIdentifier, DesktopSmartNotifier.categoryQuestionReply)
    XCTAssertEqual(payload.userInfo[DesktopSmartNotifier.questionIdKey], "fq_new_1")

    // Re-observing the same question does not re-notify.
    notifier.observeQuestions([existing, fresh], cardBriefs: [:])
    XCTAssertEqual(delivered.count, 1)
  }

  func testQuietHoursSuppressesLiveNotifications() throws {
    var delivered: [DesktopSmartNotifier.NotificationPayload] = []
    var quiet = false
    let notifier = DesktopSmartNotifier(
      defaults: defaults,
      isQuietHours: { quiet },
      deliverPayload: { delivered.append($0) }
    )
    notifier.observeQuestions([], cardBriefs: [:]) // hydrate empty baseline

    quiet = true
    let q = try makeQuestion(id: "fq_quiet", canReply: false)
    notifier.observeQuestions([q], cardBriefs: [:])
    notifier.notifyApproval(id: "act_quiet", summary: "Run deploy")
    XCTAssertTrue(delivered.isEmpty)

    // Once quiet hours end, the unseen question delivers cleanly.
    quiet = false
    notifier.observeQuestions([q], cardBriefs: [:])
    XCTAssertEqual(delivered.count, 1)
    XCTAssertEqual(delivered[0].categoryIdentifier, DesktopSmartNotifier.categoryQuestion)
  }

  func testApprovalNotificationFormatsAndDeduplicates() {
    var delivered: [DesktopSmartNotifier.NotificationPayload] = []
    let notifier = DesktopSmartNotifier(
      defaults: defaults,
      isQuietHours: { false },
      deliverPayload: { delivered.append($0) }
    )

    notifier.notifyApproval(id: "act_123", summary: "Merge **PR #809** into `main`", toolName: "fleet_merge_pr")
    notifier.notifyApproval(id: "act_123", summary: "Merge PR #809 into main", toolName: "fleet_merge_pr")

    XCTAssertEqual(delivered.count, 1)
    XCTAssertEqual(delivered[0].identifier, "desktop-approval-act_123")
    XCTAssertEqual(delivered[0].title, "Approval needed")
    XCTAssertEqual(delivered[0].subtitle, "Merge PR #809 into main")
    XCTAssertEqual(delivered[0].categoryIdentifier, DesktopSmartNotifier.categoryApproval)
    XCTAssertEqual(delivered[0].userInfo[DesktopSmartNotifier.actionIdKey], "act_123")
  }

  func testVerifiedOutcomesSeedThenNotifySortedWithWatermark() async throws {
    var delivered: [DesktopSmartNotifier.NotificationPayload] = []
    let baseTime = Date(timeIntervalSince1970: 1_798_000_000)
    let beforeISO = DesktopSmartNotifier.formatISO(baseTime.addingTimeInterval(-60))
    let firstISO = DesktopSmartNotifier.formatISO(baseTime.addingTimeInterval(30))
    let secondISO = DesktopSmartNotifier.formatISO(baseTime.addingTimeInterval(90))

    let json = """
    {
      "items": [
        {
          "id": "aw_old",
          "goal": "Historical item",
          "state": "done",
          "outcomeVerified": true,
          "verifiedAt": "\(beforeISO)"
        },
        {
          "id": "aw_2",
          "goal": "Ship BuildBetter Vercel push relay",
          "project": "OpenAGI",
          "state": "done",
          "outcomeVerified": true,
          "verifiedAt": "\(secondISO)",
          "verifiedBy": "owner",
          "prRef": "#812",
          "owner": { "threadKey": "paseo:host.1" }
        },
        {
          "id": "aw_1",
          "goal": "Fix non-expiring approvals",
          "project": "OpenAGI",
          "followThroughState": "done",
          "outcomeVerified": true,
          "verifiedAt": "\(firstISO)",
          "evidenceLinks": [{ "ref": "PR #809" }]
        },
        {
          "id": "aw_unverified",
          "goal": "Still waiting verification",
          "state": "done",
          "outcomeVerified": false,
          "verifiedAt": "\(secondISO)"
        }
      ]
    }
    """

    let notifier = DesktopSmartNotifier(
      defaults: defaults,
      isQuietHours: { false },
      deliverPayload: { delivered.append($0) },
      fetchOutcomes: { req in
        let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (Data(json.utf8), resp)
      },
      now: { baseTime }
    )

    let hubURL = URL(string: "http://127.0.0.1:43210")!
    // First call seeds outcomesSince = baseTime without firing notifications.
    await notifier.pollVerifiedOutcomes(baseURL: hubURL, authToken: "tok")
    XCTAssertTrue(delivered.isEmpty)

    // Second call delivers only verified items strictly after baseTime, oldest first.
    await notifier.pollVerifiedOutcomes(baseURL: hubURL, authToken: "tok")
    XCTAssertEqual(delivered.count, 2)
    XCTAssertEqual(delivered[0].identifier, "desktop-outcome-aw_1")
    XCTAssertEqual(delivered[0].title, "Done: Fix non-expiring approvals")
    XCTAssertEqual(delivered[0].subtitle, "OpenAGI")
    XCTAssertEqual(delivered[0].body, "Verified · PR #809")

    XCTAssertEqual(delivered[1].identifier, "desktop-outcome-aw_2")
    XCTAssertEqual(delivered[1].title, "Done: Ship BuildBetter Vercel push relay")
    XCTAssertEqual(delivered[1].body, "Confirmed by you · #812")
    XCTAssertEqual(delivered[1].userInfo[DesktopSmartNotifier.threadKeyKey], "paseo:host.1")

    // Third call with same payload sends zero duplicates.
    await notifier.pollVerifiedOutcomes(baseURL: hubURL, authToken: "tok")
    XCTAssertEqual(delivered.count, 2)
  }
}
