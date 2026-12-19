import XCTest
import SupervisorChannelsKit
@testable import OpenAGI

final class FleetChannelGroupingTests: XCTestCase {
  func testNormalizeProjectPrefersExplicitThenRepoThenFolder() {
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "buildbetter", repo: "acme/other"), "buildbetter")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "General", repo: "buildbetter-app/bb-recorder"), "bb-recorder")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(cwd: "/Users/dev/openAGI/"), "openAGI")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(workspace: "Give each Bob user a personal workspace"), "general")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(workspace: "feat(surveys): persist replies"), "general")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(), "general")
  }

  func testProjectChannelsOmitsGeneralDuplicate() {
    let items = [
      SupervisorDecisionItem(id: "1", project: "general", headline: "Disk cleanup"),
      SupervisorDecisionItem(id: "2", project: "buildbetter", headline: "Merge PR"),
    ]
    let channels = SupervisorChannelGrouping.projectChannels(from: items)
    XCTAssertEqual(channels.map(\.displayName), ["# buildbetter"])
  }

  func testGroupByProjectOrdersWaitingHighestFirstWithGeneralLast() {
    let items = [
      SupervisorDecisionItem(id: "1", project: "general", headline: "Cleanup"),
      SupervisorDecisionItem(id: "2", project: "bb-recorder", headline: "Notarize DMG"),
      SupervisorDecisionItem(id: "3", project: "buildbetter", headline: "Merge #9958"),
      SupervisorDecisionItem(id: "4", project: "buildbetter", headline: "Strict citations"),
    ]
    let groups = SupervisorChannelGrouping.groupByProject(items)
    XCTAssertEqual(groups.map(\.project), ["buildbetter", "bb-recorder", "general"])
    XCTAssertEqual(groups[0].items.map(\.id), ["3", "4"])
  }

  func testCalmOverlapsIgnoresIdleAndMultiHostAndOnlyWarnsWhenTwoRunningShareCwdOnOneHost() {
    let sessions = [
      SupervisorSessionBrief(id: "idle1", project: "buildbetter", title: "Idle 1", host: "MacBook", cwd: "/Users/dev/bb", state: "idle"),
      SupervisorSessionBrief(id: "idle2", project: "buildbetter", title: "Idle 2", host: "MacBook", cwd: "/Users/dev/bb", state: "idle"),
      SupervisorSessionBrief(id: "remote1", project: "buildbetter", title: "Remote", host: "BuildBot3", cwd: "/home/dev/bb", state: "running"),
      SupervisorSessionBrief(id: "run1", project: "buildbetter", title: "Run 1", host: "MacBook", cwd: "/Users/dev/bb", state: "running"),
      SupervisorSessionBrief(id: "run2", project: "buildbetter", title: "Run 2", host: "MacBook", cwd: "/Users/dev/bb/", state: "running"),
    ]
    let overlaps = SupervisorChannelGrouping.calmOverlaps(for: sessions)
    XCTAssertEqual(overlaps.count, 1)
    XCTAssertEqual(overlaps[0].detail, "2 running chats are editing bb simultaneously")
  }

  func testOverlayPendingActionFilterDropsStaleChatAndKeepsQueue() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let iso = ISO8601DateFormatter()
    let freshChat = iso.string(from: now.addingTimeInterval(-1800))
    let staleChat = iso.string(from: now.addingTimeInterval(-9000))

    XCTAssertTrue(SupervisorChannelGrouping.shouldShowInOverlay(mode: "chat", raisedAtISO: freshChat, createdAtISO: nil, now: now))
    XCTAssertFalse(SupervisorChannelGrouping.shouldShowInOverlay(mode: "chat", raisedAtISO: staleChat, createdAtISO: nil, now: now))
    XCTAssertFalse(SupervisorChannelGrouping.shouldShowInOverlay(mode: "chat", raisedAtISO: nil, createdAtISO: nil, now: now))

    let zombieQueue = iso.string(from: now.addingTimeInterval(-90 * 86_400))
    XCTAssertTrue(SupervisorChannelGrouping.shouldShowInOverlay(mode: "queue", raisedAtISO: staleChat, createdAtISO: nil, now: now))
    XCTAssertFalse(SupervisorChannelGrouping.shouldShowInOverlay(mode: "queue", raisedAtISO: nil, createdAtISO: zombieQueue, now: now))
    XCTAssertFalse(SupervisorChannelGrouping.shouldShowInOverlay(mode: nil, raisedAtISO: nil, createdAtISO: zombieQueue, now: now))
    XCTAssertTrue(SupervisorChannelGrouping.shouldShowInOverlay(mode: "queue", raisedAtISO: nil, createdAtISO: nil, now: now))
  }

  func testNormalizeProjectRejectsUUIDsHexHashesAndPromptSlugs() {
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "cea03720-07ac-4854-a123-0123456789ab"), "general")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "f9db4282-ce95-4560-8888-abcdef012345"), "general")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "can-you-use-the-buildbetter-mcp"), "general")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "check-for-explicitly-requested"), "general")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "unknown"), "general")
    // Legitimate short hyphenated repo names still pass.
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "bb-recorder"), "bb-recorder")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "remote-dev-setup"), "remote-dev-setup")
    // Explicit multi-word hub-pinned project names must never collapse to "general".
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "Paid Ads"), "Paid Ads")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "Personal Apps"), "Personal Apps")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "Page Index"), "Page Index")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "YouTube / Videos"), "YouTube / Videos")
    XCTAssertEqual(SupervisorChannelGrouping.normalizeProject(explicit: "BB Recorder", repo: "buildbetter-app/bb-recorder"), "BB Recorder")
  }

  func testStatusBucketGroupsOrganizesPaseoStyleBucketsWithProjectsAndThemes() {
    let sessions = [
      SupervisorSessionBrief(id: "s-input", project: "BuildBetter", theme: "Sales, CRM & Signals", title: "StayVista", state: "idle-no-pr", lastActivityISO: "2026-12-08T15:30:00Z"),
      SupervisorSessionBrief(id: "s-fail", project: "ads", theme: "Sales, CRM & Signals", title: "Product Theory Book", state: "error", lastActivityISO: "2026-12-08T14:00:00Z"),
      SupervisorSessionBrief(id: "s-fail2", project: "AIddiction", theme: "General", title: "AIddiction app", state: "idle-no-pr", lastActivityISO: "2026-12-08T12:00:00Z"),
      SupervisorSessionBrief(id: "s-review", project: "openAGI", theme: "Mobile", title: "PR #558", state: "pr-not-ready", lastActivityISO: "2026-12-08T15:10:00Z"),
      SupervisorSessionBrief(id: "s-work", project: "openAGI", theme: "AI Agents & Supervisor", title: "openagi supervisor probe", state: "running", lastActivityISO: "2026-12-08T15:49:00Z"),
      SupervisorSessionBrief(id: "s-done", project: "BuildBetter", theme: "General", title: "Old completed chat", state: "done", lastActivityISO: "2026-12-07T08:00:00Z")
    ]
    let buckets = SupervisorChannelGrouping.statusBucketGroups(
      from: sessions,
      openQuestionThreadKeys: ["s-input"],
      readyReviewThreadKeys: [],
      failedThreadKeys: ["s-fail2"]
    )
    XCTAssertEqual(buckets.map(\.bucket), [.needsInput, .failed, .readyToReview, .working, .done])
    XCTAssertEqual(buckets[0].sessionCount, 1)
    XCTAssertEqual(buckets[0].projects.map(\.project), ["BuildBetter"])
    XCTAssertEqual(buckets[0].projects[0].themes.first?.name, "Sales, CRM & Signals")

    // Failed bucket has 2 projects sorted by recency (ads 14:00 before AIddiction 12:00)
    // and AIddiction's "General" theme is flattened (name == nil).
    XCTAssertEqual(buckets[1].sessionCount, 2)
    XCTAssertEqual(buckets[1].projects.map(\.project), ["ads", "AIddiction"])
    XCTAssertEqual(buckets[1].projects[0].themes.first?.name, "Sales, CRM & Signals")
    XCTAssertNil(buckets[1].projects[1].themes.first?.name)

    XCTAssertEqual(buckets[2].projects.map(\.project), ["openAGI"])
    XCTAssertEqual(buckets[3].projects.map(\.project), ["openAGI"])
    XCTAssertEqual(buckets[4].projects.map(\.project), ["BuildBetter"])
  }

  func testWorkspaceChannelHidesSupervisorBottomDockOnNonSupervisorStages() {
    XCTAssertTrue(WorkspaceChannel.general.showsSupervisorBottomDock)
    XCTAssertTrue(WorkspaceChannel.project("openAGI").showsSupervisorBottomDock)
    XCTAssertTrue(WorkspaceChannel.subchannel(project: "openAGI", subchannel: "openAGI/Mobile").showsSupervisorBottomDock)

    XCTAssertFalse(WorkspaceChannel.needsYou.showsSupervisorBottomDock)
    XCTAssertFalse(WorkspaceChannel.projects.showsSupervisorBottomDock)
    XCTAssertFalse(WorkspaceChannel.tasks.showsSupervisorBottomDock)
    XCTAssertFalse(WorkspaceChannel.sessions.showsSupervisorBottomDock)
    XCTAssertFalse(WorkspaceChannel.codingWorkspace.showsSupervisorBottomDock)
    XCTAssertFalse(WorkspaceChannel.activity.showsSupervisorBottomDock)
    XCTAssertFalse(WorkspaceChannel.agentChat("paseo:host.agent-1").showsSupervisorBottomDock)
    XCTAssertEqual(WorkspaceChannel.agentChat("paseo:a"), WorkspaceChannel.agentChat("paseo:a"))
    XCTAssertNotEqual(WorkspaceChannel.agentChat("paseo:a"), WorkspaceChannel.agentChat("paseo:b"))
  }

  func testStatusBucketAuthoritativeNeedsYouAndFailedRecencyWindow() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let iso = ISO8601DateFormatter()
    let recent = iso.string(from: now.addingTimeInterval(-6 * 3600))
    let stale = iso.string(from: now.addingTimeInterval(-72 * 3600))

    let sessions = [
      SupervisorSessionBrief(id: "live-ask", project: "openAGI", title: "Live ask", state: "idle-no-pr", lastActivityISO: stale),
      SupervisorSessionBrief(id: "muted-nh", project: "openAGI", title: "Muted needs-human", state: "needs-human", lastActivityISO: recent),
      SupervisorSessionBrief(id: "recent-err", project: "openAGI", title: "Recent error", state: "error", lastActivityISO: recent),
      SupervisorSessionBrief(id: "stale-err", project: "openAGI", title: "Stale error", state: "aborted", lastActivityISO: stale),
      SupervisorSessionBrief(id: "forced-fail", project: "openAGI", title: "Open session-error", state: "idle-no-pr", lastActivityISO: stale),
      SupervisorSessionBrief(id: "undated-err", project: "openAGI", title: "Undated error", state: "infra-blocked", lastActivityISO: nil)
    ]

    let buckets = SupervisorChannelGrouping.statusBucketGroups(
      from: sessions,
      openQuestionThreadKeys: ["live-ask"],
      readyReviewThreadKeys: [],
      failedThreadKeys: ["forced-fail"],
      authoritativeNeedsYou: true,
      now: now
    )

    let ids: (SupervisorWorkspaceStatusBucket) -> Set<String> = { target in
      let group = buckets.first(where: { $0.bucket == target })!
      return Set(group.projects.flatMap(\.themes).flatMap(\.sessions).map(\.id))
    }

    XCTAssertEqual(ids(.needsInput), ["live-ask"])
    XCTAssertEqual(ids(.failed), ["recent-err", "forced-fail"])
    XCTAssertEqual(ids(.done), ["muted-nh", "stale-err", "undated-err"])
  }
}
