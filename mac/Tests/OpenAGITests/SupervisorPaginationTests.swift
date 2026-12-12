import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

final class SupervisorPaginationTests: XCTestCase {
  func testLocalConnectionRefusalIsDistinctFromAHubOutageOrCancelledRead() throws {
    let local = try XCTUnwrap(URL(string: "http://127.0.0.1:43210"))
    let main = try XCTUnwrap(URL(string: "https://main.test"))
    let refusal = URLError(.cannotConnectToHost)
    XCTAssertTrue(SharedSupervisorClient.isLocalRelayRefusal(refusal, baseURL: local))
    XCTAssertFalse(SharedSupervisorClient.isLocalRelayRefusal(refusal, baseURL: main))
    XCTAssertFalse(SharedSupervisorClient.isLocalRelayRefusal(URLError(.timedOut), baseURL: local))
    XCTAssertFalse(SharedSupervisorClient.shouldMarkHubUnreachable(for: URLError(.cancelled)))
    XCTAssertFalse(SharedSupervisorClient.shouldMarkHubUnreachable(for: CancellationError()))
  }

  func testMergeLatestHistoryPagePreservesOlderLoadedMessages() {
    let older = [
      SyncedSupervisorMessage(id: "m1", role: "user", text: "Mon kickoff", at: "2026-12-07T15:58:00Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil),
      SyncedSupervisorMessage(id: "m2", role: "assistant", text: "Tracking all 11 projects", at: "2026-12-07T15:59:00Z", sourceName: nil, sourceNodeId: nil, attachments: nil),
      SyncedSupervisorMessage(id: "m3", role: "user", text: "Tue follow-up", at: "2026-12-08T14:41:00Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil)
    ]
    let latest = [
      SyncedSupervisorMessage(id: "m3", role: "user", text: "Tue follow-up", at: "2026-12-08T14:41:00Z", sourceName: "Mac", sourceNodeId: nil, attachments: nil),
      SyncedSupervisorMessage(id: "m4", role: "assistant", text: "Latest reply", at: "2026-12-09T03:40:00Z", sourceName: nil, sourceNodeId: nil, attachments: nil)
    ]

    let merged = SharedSupervisorClient.mergeLatestHistoryPage(existing: older, latestPage: latest, preserveOlder: true)
    XCTAssertEqual(merged.map(\.id), ["m1", "m2", "m3", "m4"])

    let unexpanded = SharedSupervisorClient.mergeLatestHistoryPage(existing: older, latestPage: latest, preserveOlder: false)
    XCTAssertEqual(unexpanded.map(\.id), ["m3", "m4"])
  }

  func testClientValidation4xxNeverMarksHubUnreachable() {
    let badRequest = NSError(domain: "OpenAGI", code: 400, userInfo: [NSLocalizedDescriptionKey: "HTTP 400: limit must be 1 to 100."])
    let notFound = NSError(domain: "OpenAGI", code: 404, userInfo: [NSLocalizedDescriptionKey: "HTTP 404"])
    let serverError = NSError(domain: "OpenAGI", code: 503, userInfo: [NSLocalizedDescriptionKey: "HTTP 503"])
    let networkDrop = NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut, userInfo: nil)

    XCTAssertFalse(SharedSupervisorClient.shouldMarkHubUnreachable(for: badRequest))
    XCTAssertFalse(SharedSupervisorClient.shouldMarkHubUnreachable(for: notFound))
    XCTAssertTrue(SharedSupervisorClient.shouldMarkHubUnreachable(for: serverError))
    XCTAssertTrue(SharedSupervisorClient.shouldMarkHubUnreachable(for: networkDrop))
  }
}
