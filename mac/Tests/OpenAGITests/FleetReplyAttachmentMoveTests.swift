import XCTest
@testable import OpenAGI

/// A question's draft that moves to its thread when the question closes
/// keeps the files and images picked for it (Codex review of #418).
@MainActor
final class FleetReplyAttachmentMoveTests: XCTestCase {
  func testFilesAndImagesFollowTheDraftToTheThread() {
    let fleet = FleetConsumer()
    let plan = FleetHandoffFile(id: String(repeating: "a", count: 64), name: "plan.md", mimeType: "text/markdown", data: Data("plan".utf8))
    let notes = FleetHandoffFile(id: String(repeating: "b", count: 64), name: "notes.md", mimeType: "text/markdown", data: Data("notes".utf8))
    let from = FleetOpenItem.question("fq_1").key
    let to = FleetOpenItem.thread("paseo:host.chat").key
    fleet.pendingReplyFiles[from] = [plan, notes]
    fleet.pendingReplyFiles[to] = [plan]
    fleet.pendingReplyImages[from] = [["id": "img", "mimeType": "image/png", "data": "AAAA"]]
    fleet.moveReplyAttachments(from: from, to: to)
    XCTAssertEqual(fleet.pendingReplyFiles[to]?.map(\.name), ["plan.md", "notes.md"], "merged without a duplicate")
    XCTAssertNil(fleet.pendingReplyFiles[from])
    XCTAssertEqual(fleet.pendingReplyImages[to]?.count, 1)
    XCTAssertNil(fleet.pendingReplyImages[from])
  }
}
