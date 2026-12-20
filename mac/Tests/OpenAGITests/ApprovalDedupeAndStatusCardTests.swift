import XCTest
@testable import OpenAGI

final class ApprovalDedupeAndStatusCardTests: XCTestCase {
  func testCoveredApprovalCodesExtractsCodesFromCardOptions() {
    let cards = [
      SyncedDecisionCard(
        id: "card-1",
        title: "Send to Android",
        summary: "Code 36",
        kind: "approval",
        options: [
          .init(label: "Approve (yes 36)", reply: "yes 36", style: "primary"),
          .init(label: "Cancel (no 36)", reply: "no 36", style: "secondary")
        ]
      ),
      SyncedDecisionCard(
        id: "card-2",
        title: "Send to Unify iOS/Android",
        summary: "Code 81",
        kind: "approval",
        options: [
          .init(label: "Approve (yes 81)", reply: "yes 81", style: "primary"),
          .init(label: "Cancel (no 81)", reply: "no 81", style: "secondary")
        ]
      ),
      SyncedDecisionCard(
        id: "card-3",
        title: "Send to Defense Chronicles",
        summary: "Code 16",
        kind: "approval",
        options: [
          .init(label: "Approve (yes 16)", reply: "yes 16", style: "primary"),
          .init(label: "Cancel (no 16)", reply: "no 16", style: "secondary")
        ]
      )
    ]
    let covered = WorkspaceMarkdownSectionGrouper.coveredApprovalCodes(from: cards)
    XCTAssertEqual(covered, Set(["36", "81", "16"]))
  }

  func testSectionGrouperBuildsStatusCardsForMultiProjectReply() {
    let blocks: [WorkspaceMarkdownBlock] = [
      .paragraph("Four store-submission messages landed. None of the submissions is finished."),
      .paragraph("**BoB W3/W4 (share a copy + pinned channels)**"),
      .bulletList([
        "**Status:** back at work on PR #12469.",
        "**Not done:** needs a reviewer's approval first."
      ]),
      .paragraph("**Defense Chronicles (Android)**"),
      .bulletList([
        "**Done:** signed AAB and trailer staged.",
        "**Blocker:** AI QA Video Benchmarks isn't available in its session."
      ])
    ]
    let grouped = WorkspaceMarkdownSectionGrouper.group(blocks)
    XCTAssertEqual(grouped.count, 3)

    guard case .block(.paragraph) = grouped[0] else {
      return XCTFail("Expected intro paragraph block")
    }
    guard case let .statusCard(bob) = grouped[1] else {
      return XCTFail("Expected BoB status card")
    }
    XCTAssertEqual(bob.title, "BoB W3/W4 (share a copy + pinned channels)")
    XCTAssertEqual(bob.tone, .needsReview)
    XCTAssertEqual(bob.badgeLabel, "Needs review")
    XCTAssertEqual(bob.rows.count, 2)
    XCTAssertEqual(bob.rows[0].label, "Status")

    guard case let .statusCard(dc) = grouped[2] else {
      return XCTFail("Expected Defense Chronicles status card")
    }
    XCTAssertEqual(dc.title, "Defense Chronicles (Android)")
    XCTAssertEqual(dc.tone, .blocked)
    XCTAssertEqual(dc.badgeLabel, "Blocked")
  }

  func testSectionGrouperLeavesSingleSectionAsPlainMarkdown() {
    let blocks: [WorkspaceMarkdownBlock] = [
      .heading(level: 3, text: "Only one project"),
      .bulletList([
        "**Status:** working.",
        "**Next:** finish tests."
      ])
    ]
    let grouped = WorkspaceMarkdownSectionGrouper.group(blocks)
    XCTAssertEqual(grouped.count, 2)
    if case .statusCard = grouped[0] {
      XCTFail("Single section should stay plain Markdown")
    }
  }
}
