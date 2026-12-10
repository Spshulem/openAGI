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

  func testAnOverLimitMergeKeepsEveryPickedFile() {
    let fleet = FleetConsumer()
    let from = FleetOpenItem.question("fq_2").key
    let to = FleetOpenItem.thread("paseo:host.chat").key
    let make = { (i: Int) in FleetHandoffFile(id: String(repeating: String(i), count: 64), name: "f\(i).md", mimeType: "text/markdown", data: Data()) }
    fleet.pendingReplyFiles[to] = [make(9)]
    fleet.pendingReplyFiles[from] = (1...8).map(make)
    fleet.moveReplyAttachments(from: from, to: to)
    XCTAssertEqual(fleet.pendingReplyFiles[to]?.count, 9, "nothing silently dropped")
  }

  func testPickingMoreNeverCutsAnOverLimitSelection() {
    let make = { (i: Int) in FleetHandoffFile(id: String(repeating: String(i), count: 64), name: "f\(i).md", mimeType: "text/markdown", data: Data()) }
    let overLimit = (1...9).map(make)
    XCTAssertEqual(FleetHandoffFile.adding([make(0)], to: overLimit).count, 9, "the existing nine stay; no room for more")
    XCTAssertEqual(FleetHandoffFile.adding([make(8), make(9)], to: (1...7).map(make)).map(\.name), (1...8).map { "f\($0).md" }, "fills only the room left, no duplicates")
    let overImageLimit = WorkspaceImageAttachment.maxAttachments + 1
    let images: [[String: Any]] = (0..<overImageLimit).map { ["id": "i\($0)", "data": "AAAA"] }
    XCTAssertEqual(FleetHandoffFile.addingImages([["id": "new", "data": "BBBB"]], to: images).count, overImageLimit)
  }

  /// Codex review of #418: a question's handoff the hub took but whose
  /// answer was lost, retried unchanged from the thread after the question
  /// closed, keeps its retry identity, so the hub's receipt dedupes it.
  func testAMovedDraftKeepsItsRetryIdentity() {
    let fleet = FleetConsumer()
    let file = FleetHandoffFile(id: String(repeating: "c", count: 64), name: "brief.md", mimeType: "text/markdown", data: Data())
    let from = FleetOpenItem.question("fq_3").key
    let to = FleetOpenItem.thread("paseo:host.chat").key
    fleet.pendingReplyFiles[from] = [file]
    fleet.replyNonces[from] = "nonce-1"
    fleet.moveReplyAttachments(from: from, to: to)
    XCTAssertEqual(fleet.replyNonces[to], "nonce-1")
    XCTAssertNil(fleet.replyNonces[from])
    let before = FleetHandoffFile.idempotencyKey(nonce: "nonce-1", threadKey: "paseo:host.chat", message: "Use this", files: [file], images: [])
    let retry = FleetHandoffFile.idempotencyKey(nonce: fleet.replyNonces[to]!, threadKey: "paseo:host.chat", message: "Use this", files: fleet.pendingReplyFiles[to] ?? [], images: [])
    XCTAssertEqual(before, retry, "same key: the hub returns its receipt")
    // A box with its own pending send keeps its own identity.
    fleet.replyNonces[from] = "nonce-2"
    fleet.moveReplyAttachments(from: from, to: to)
    XCTAssertEqual(fleet.replyNonces[to], "nonce-1")
  }

  /// Codex review of #418: a send clears only the attachments it carried;
  /// ones that moved into its slot while it was in flight stay.
  func testASendClearsOnlyWhatItCarried() {
    let sent = FleetHandoffFile(id: String(repeating: "a", count: 64), name: "sent.md", mimeType: "text/markdown", data: Data())
    let moved = FleetHandoffFile(id: String(repeating: "b", count: 64), name: "moved.md", mimeType: "text/markdown", data: Data())
    XCTAssertEqual(FleetConsumer.remainingFiles([sent, moved], sent: [sent])?.map(\.name), ["moved.md"])
    XCTAssertNil(FleetConsumer.remainingFiles([sent], sent: [sent]))
    let sentImage: [String: Any] = ["id": "i1", "data": "AAAA"]
    let movedImage: [String: Any] = ["id": "i2", "data": "BBBB"]
    XCTAssertEqual(FleetConsumer.remainingImages([sentImage, movedImage], sent: [sentImage])?.compactMap { $0["id"] as? String }, ["i2"])
    XCTAssertNil(FleetConsumer.remainingImages([sentImage], sent: [sentImage]))
  }
}
