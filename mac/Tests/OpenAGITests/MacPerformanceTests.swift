import Foundation
import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

@MainActor
final class MacPerformanceTests: XCTestCase {

  // MARK: - 1. WorkspaceMarkdownParser block + inline cache correctness

  func testWorkspaceMarkdownParserReturnsIdenticalBlocksAcrossRepeatedCalls() {
    let sample = """
    # Performance Summary

    Here is a **bold** and `inline code` paragraph.

    - Item one
    - Item two

    > Quoted note

    | Area | Impact |
    | --- | --- |
    | Pulse | Cached |
    | OCR | Background QoS |

    ```swift
    let fast = true
    ```
    """

    let first = WorkspaceMarkdownParser.parse(sample)
    let second = WorkspaceMarkdownParser.parse(sample)
    let third = WorkspaceMarkdownParser.parse(sample)

    XCTAssertEqual(first, second)
    XCTAssertEqual(second, third)
    XCTAssertEqual(first.count, 6)
    XCTAssertEqual(first[0], .heading(level: 1, text: "Performance Summary"))
    XCTAssertEqual(first[1], .paragraph("Here is a **bold** and `inline code` paragraph."))
    XCTAssertEqual(first[2], .bulletList(["Item one", "Item two"]))
    XCTAssertEqual(first[3], .blockquote("Quoted note"))
    XCTAssertEqual(first[4], .table(headers: ["Area", "Impact"], rows: [["Pulse", "Cached"], ["OCR", "Background QoS"]]))
    XCTAssertEqual(first[5], .codeBlock(language: "swift", code: "let fast = true"))
    XCTAssertTrue(WorkspaceMarkdownParser.parse("").isEmpty)
  }

  func testWorkspaceMarkdownParserInlineReturnsIdenticalAttributedStringsAcrossRepeatedCalls() {
    let raw = "Fixed **per-keystroke** regex churn in `SupervisorWorkspaceWindow.swift`."
    let first = WorkspaceMarkdownParser.inline(raw)
    let second = WorkspaceMarkdownParser.inline(raw)
    let third = WorkspaceMarkdownParser.inline(raw)

    XCTAssertEqual(first, second)
    XCTAssertEqual(second, third)
    XCTAssertEqual(String(first.characters), "Fixed per-keystroke regex churn in SupervisorWorkspaceWindow.swift.")
    XCTAssertEqual(WorkspaceMarkdownParser.inline(""), AttributedString())
  }

  // MARK: - 2. ApprovalCodeParser static regex parity & fast path

  func testApprovalCodeParserStaticRegexMatchesIdentically() {
    let reply = """
    Ready to proceed:
    - Say 'yes 12' to Send to Defense Chronicles App Setup, queued behind its active turn.
    - Say “yes 22” to Merge PR #534 (or say 'no 22' to skip).
    - Say `YES 12` to duplicate code should be deduplicated.
    """

    let first = ApprovalCodeParser.extractAll(from: reply)
    let second = ApprovalCodeParser.extractAll(from: reply)

    XCTAssertEqual(first, second)
    XCTAssertEqual(first.map(\.code), ["12", "22"])
    XCTAssertEqual(first[0].label, "Defense Chronicles App Setup")
    XCTAssertEqual(first[1].label, "Merge PR #534")
    XCTAssertEqual(ApprovalCodeParser.extractFirstCode(from: reply), "12")
    XCTAssertEqual(ApprovalCodeParser.approveAllCommand(for: first), "yes 12, yes 22")
    XCTAssertEqual(ApprovalCodeParser.cancelAllCommand(for: first), "no 12, no 22")

    // Fast path when "yes" is absent returns empty cleanly.
    XCTAssertTrue(ApprovalCodeParser.extractAll(from: "All tests passed without confirmation prompts.").isEmpty)
    XCTAssertNil(ApprovalCodeParser.extractFirstCode(from: "Say yes without a numeric code."))
  }

  // MARK: - 3. SupervisorChatPulseCalculator cache key & memoizer

  func testChatPulseCacheKeyStabilityAndInvalidation() throws {
    let baseMessages: [SyncedSupervisorMessage] = [
      SyncedSupervisorMessage(
        id: "m1",
        role: "assistant",
        text: "Say 'yes 41' to Deploy staging build.",
        at: "2026-12-08T10:00:00Z",
        sourceName: nil,
        sourceNodeId: nil,
        attachments: nil,
        dispatchedAgents: [
          SyncedDispatchedAgent(threadKey: "paseo:worker-1", title: "Worker 1", state: "running")
        ]
      )
    ]

    let runningThreads = try JSONDecoder().decode(
      [FleetThread].self,
      from: Data(#"[{"key":"paseo:worker-1","title":"Worker 1","state":"running"}]"#.utf8)
    )
    let idleThreads = try JSONDecoder().decode(
      [FleetThread].self,
      from: Data(#"[{"key":"paseo:worker-1","title":"Worker 1","state":"idle"}]"#.utf8)
    )
    let t0 = Date(timeIntervalSinceReferenceDate: 1_000)
    let t1 = Date(timeIntervalSinceReferenceDate: 1_005)

    let k1 = SupervisorChatPulseCalculator.cacheKey(
      messages: baseMessages,
      threads: runningThreads,
      fleetRevision: 1,
      lastFetchedAt: t0
    )
    let k1Repeat = SupervisorChatPulseCalculator.cacheKey(
      messages: baseMessages,
      threads: runningThreads,
      fleetRevision: 1,
      lastFetchedAt: t0
    )
    XCTAssertEqual(k1, k1Repeat)

    // Invalidates when a new message arrives.
    let withReply = baseMessages + [
      SyncedSupervisorMessage(
        id: "m2",
        role: "user",
        text: "yes 41",
        at: "2026-12-08T10:01:00Z",
        sourceName: "Mac",
        sourceNodeId: nil,
        attachments: nil
      )
    ]
    let kAfterMsg = SupervisorChatPulseCalculator.cacheKey(
      messages: withReply,
      threads: runningThreads,
      fleetRevision: 1,
      lastFetchedAt: t0
    )
    XCTAssertNotEqual(k1, kAfterMsg)

    // Invalidates when tail message text grows (e.g. streaming update).
    let editedTail = [
      SyncedSupervisorMessage(
        id: "m1",
        role: "assistant",
        text: "Say 'yes 41' to Deploy staging build. Updated.",
        at: "2026-12-08T10:00:00Z",
        sourceName: nil,
        sourceNodeId: nil,
        attachments: nil,
        dispatchedAgents: baseMessages[0].dispatchedAgents
      )
    ]
    let kAfterTailEdit = SupervisorChatPulseCalculator.cacheKey(
      messages: editedTail,
      threads: runningThreads,
      fleetRevision: 1,
      lastFetchedAt: t0
    )
    XCTAssertNotEqual(k1, kAfterTailEdit)

    // Invalidates when thread state or fleetRevision / lastFetchedAt changes.
    let kAfterThreadState = SupervisorChatPulseCalculator.cacheKey(
      messages: baseMessages,
      threads: idleThreads,
      fleetRevision: 1,
      lastFetchedAt: t0
    )
    XCTAssertNotEqual(k1, kAfterThreadState)

    let kAfterRevision = SupervisorChatPulseCalculator.cacheKey(
      messages: baseMessages,
      threads: runningThreads,
      fleetRevision: 2,
      lastFetchedAt: t1
    )
    XCTAssertNotEqual(k1, kAfterRevision)

    // Memoizer skips recompute on repeated identical inputs and recomputes on change.
    let cache = SupervisorChatPulseCache()
    let s1 = cache.snapshot(messages: baseMessages, threads: runningThreads, fleetRevision: 1, lastFetchedAt: t0)
    let s2 = cache.snapshot(messages: baseMessages, threads: runningThreads, fleetRevision: 1, lastFetchedAt: t0)
    XCTAssertEqual(s1, s2)
    XCTAssertEqual(cache.computeCount, 1)
    XCTAssertEqual(s1.pendingApprovals.map(\.code), ["41"])
    XCTAssertEqual(s1.workingAgents.map(\.agent.threadKey), ["paseo:worker-1"])

    let s3 = cache.snapshot(messages: withReply, threads: idleThreads, fleetRevision: 2, lastFetchedAt: t1)
    XCTAssertEqual(cache.computeCount, 2)
    XCTAssertTrue(s3.pendingApprovals.isEmpty)
    XCTAssertTrue(s3.workingAgents.isEmpty)
  }

  func testDispatchedAgentResolverMatchesWithPrebuiltThreadIndex() throws {
    let threads = try JSONDecoder().decode(
      [FleetThread].self,
      from: Data(#"[{"key":"paseo:srv.a1","title":"Fast Scroll","project":"openAGI","state":"running"}]"#.utf8)
    )
    let msg = SyncedSupervisorMessage(
      id: "m_dispatch",
      role: "assistant",
      text: "Dispatched `paseo:srv.a1` to optimize scroll.",
      at: "2026-12-08T10:00:00Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: nil
    )
    let now = Date(timeIntervalSinceReferenceDate: 10_000)
    let direct = SupervisorDispatchedAgentResolver.resolve(for: msg, threads: threads, now: now)
    let indexed = SupervisorDispatchedAgentResolver.resolve(
      for: msg,
      threads: threads,
      threadsByKey: SupervisorDispatchedAgentResolver.indexThreads(threads),
      now: now
    )
    XCTAssertEqual(direct, indexed)
    XCTAssertEqual(indexed.map(\.threadKey), ["paseo:srv.a1"])

    let plainMsg = SyncedSupervisorMessage(
      id: "m_plain",
      role: "assistant",
      text: "Everything is quiet and up to date.",
      at: "2026-12-08T10:00:00Z",
      sourceName: nil,
      sourceNodeId: nil,
      attachments: nil
    )
    XCTAssertTrue(SupervisorDispatchedAgentResolver.resolve(for: plainMsg, threads: threads, now: now).isEmpty)
  }

  // MARK: - 4. TimelineView idle gating

  func testTimelineViewIdleGatingHelpers() {
    // Turn status ticker: idle -> false, sending or active -> true.
    XCTAssertFalse(SupervisorTimelineGating.shouldTickTurnStatus(isSending: false, turnStatusActive: false))
    XCTAssertTrue(SupervisorTimelineGating.shouldTickTurnStatus(isSending: true, turnStatusActive: false))
    XCTAssertTrue(SupervisorTimelineGating.shouldTickTurnStatus(isSending: false, turnStatusActive: true))
    XCTAssertTrue(SupervisorTimelineGating.shouldTickTurnStatus(isSending: true, turnStatusActive: true))

    // Queue waiting-behind ticker: only when a waiting-behind line is actually present.
    XCTAssertFalse(SupervisorTimelineGating.shouldTickQueueWaitingBehind(hasWaitingBehind: false))
    XCTAssertTrue(SupervisorTimelineGating.shouldTickQueueWaitingBehind(hasWaitingBehind: true))

    // Parallel lanes ticker: only when active parallel lanes exist.
    XCTAssertFalse(SupervisorTimelineGating.shouldTickParallelLanes(parallelCount: 0))
    XCTAssertTrue(SupervisorTimelineGating.shouldTickParallelLanes(parallelCount: 1))
    XCTAssertTrue(SupervisorTimelineGating.shouldTickParallelLanes(parallelCount: 3))
  }
}
