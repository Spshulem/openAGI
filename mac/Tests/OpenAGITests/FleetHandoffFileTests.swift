import CryptoKit
import XCTest
@testable import OpenAGI

/// A file picked on the Mac for a chat that may run on Linux: bytes in
/// bounded chunks checked against their sha256, never a path; one handoff
/// per draft; and a chat reply is no longer cut at 2,000 characters.
final class FleetHandoffFileTests: XCTestCase {
  private func tempFile(_ name: String, bytes: Data) throws -> URL {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let url = dir.appendingPathComponent(name)
    try bytes.write(to: url)
    addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
    return url
  }

  func testLoadHashesTheBytesAndKeepsOnlyTheName() throws {
    let bytes = Data((0..<(FleetHandoffFile.chunkBytes * 2 + 7)).map { UInt8($0 % 251) })
    let url = try tempFile("GTM plan (fixture).pdf", bytes: bytes)
    let loaded = FleetHandoffFile.load(url)
    let file = try XCTUnwrap(loaded.file)
    XCTAssertNil(loaded.problem)
    XCTAssertEqual(file.name, "GTM plan (fixture).pdf")
    XCTAssertEqual(file.mimeType, "application/pdf")
    XCTAssertEqual(file.id, SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined())
    XCTAssertEqual(file.reference["name"] as? String, "GTM plan (fixture).pdf")
    XCTAssertNil(file.reference["path"], "a Mac path is never sent")
  }

  func testChunksCoverTheFileExactlyAndStayUnderTheLinkLimit() throws {
    let bytes = Data((0..<(FleetHandoffFile.chunkBytes * 2 + 7)).map { UInt8($0 % 251) })
    let file = try XCTUnwrap(FleetHandoffFile.load(try tempFile("a.bin", bytes: bytes)).file)
    var rebuilt = Data()
    var offset = 0
    while offset < bytes.count {
      let body = file.chunkBody(offset: offset)
      XCTAssertEqual(body["sha256"] as? String, file.id)
      XCTAssertEqual(body["size"] as? Int, bytes.count)
      let chunk = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(body["data"] as? String)))
      XCTAssertLessThanOrEqual(chunk.count, FleetHandoffFile.chunkBytes)
      rebuilt.append(chunk)
      offset += chunk.count
    }
    XCTAssertEqual(rebuilt, bytes)
  }

  func testRefusesNamesTheHubWouldRefuse() throws {
    let loaded = FleetHandoffFile.load(try tempFile(".env", bytes: Data("SECRET=1".utf8)))
    XCTAssertNil(loaded.file)
    XCTAssertNotNil(loaded.problem)
  }

  func testOneIdempotencyKeyPerDraftAndFiles() {
    let a = FleetHandoffFile(id: String(repeating: "a", count: 64), name: "a.md", mimeType: "text/markdown", data: Data())
    let b = FleetHandoffFile(id: String(repeating: "b", count: 64), name: "b.md", mimeType: "text/markdown", data: Data())
    let key = FleetHandoffFile.idempotencyKey(nonce: "n1", threadKey: "paseo:host.chat", message: "Use the plan.", files: [a])
    XCTAssertEqual(key, FleetHandoffFile.idempotencyKey(nonce: "n1", threadKey: "paseo:host.chat", message: "Use the plan.", files: [a]), "a retry is the same handoff")
    XCTAssertNotEqual(key, FleetHandoffFile.idempotencyKey(nonce: "n1", threadKey: "paseo:host.chat", message: "Use the plan.", files: [b]))
    XCTAssertNotEqual(key, FleetHandoffFile.idempotencyKey(nonce: "n2", threadKey: "paseo:host.chat", message: "Use the plan.", files: [a]))
    XCTAssertTrue(key.hasPrefix("mac-"))
    XCTAssertLessThanOrEqual(key.count, 160)
  }

  func testAChatReplyTakesLongTextWhileACardReplyKeepsItsCap() {
    let long = String(repeating: "brief line\n", count: 3_000)
    XCTAssertNotNil(FleetReplyTarget.message(long, limit: FleetReplyTarget.limit(for: .thread("paseo:host.chat"))))
    XCTAssertNil(FleetReplyTarget.message(long, limit: FleetReplyTarget.limit(for: .question("fq_1"))))
    XCTAssertEqual(FleetReplyTarget.limit(for: .question("fq_1")), 2000)
  }

  func testAPlaceholderNeverReplacesTheOwnersWords() {
    let oversized = String(repeating: "x", count: FleetReplyTarget.threadMaxLength + 1)
    XCTAssertNil(FleetReplyTarget.attachmentPlaceholder(draft: oversized, files: 1, images: 0), "an oversized draft is kept, not replaced")
    XCTAssertNil(FleetReplyTarget.attachmentPlaceholder(draft: "Use the plan.", files: 1, images: 2))
    XCTAssertEqual(FleetReplyTarget.attachmentPlaceholder(draft: "  \n ", files: 1, images: 0), "The owner attached the file(s) below.")
    XCTAssertEqual(FleetReplyTarget.attachmentPlaceholder(draft: "", files: 0, images: 1), "Please inspect the attached image(s).")
    XCTAssertNil(FleetReplyTarget.attachmentPlaceholder(draft: "", files: 0, images: 0))
  }

  func testReplacingAnImageMakesANewHandoffButAnUnchangedRetryDoesNot() {
    let first: [[String: Any]] = [["id": "a", "mimeType": "image/png", "data": "AAAA"]]
    let replaced: [[String: Any]] = [["id": "a", "mimeType": "image/png", "data": "BBBB"]]
    let key = FleetHandoffFile.idempotencyKey(nonce: "n", threadKey: "paseo:host.chat", message: "See this.", files: [], images: first)
    XCTAssertEqual(key, FleetHandoffFile.idempotencyKey(nonce: "n", threadKey: "paseo:host.chat", message: "See this.", files: [], images: first))
    XCTAssertNotEqual(key, FleetHandoffFile.idempotencyKey(nonce: "n", threadKey: "paseo:host.chat", message: "See this.", files: [], images: replaced))
    XCTAssertNotEqual(key, FleetHandoffFile.idempotencyKey(nonce: "n", threadKey: "paseo:host.chat", message: "See this.", files: [], images: []))
  }
}
