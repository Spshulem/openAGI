import AppKit
import XCTest
@testable import OpenAGI

@MainActor
final class WorkspaceImageAttachmentTests: XCTestCase {
  private func makeTestPNG(at url: URL) throws {
    let image = NSImage(size: NSSize(width: 24, height: 24))
    image.lockFocus()
    NSColor.systemBlue.setFill()
    NSRect(x: 0, y: 0, width: 24, height: 24).fill()
    image.unlockFocus()
    guard let tiff = image.tiffRepresentation,
          let rep = NSBitmapImageRep(data: tiff),
          let png = rep.representation(using: .png, properties: [:]) else {
      throw NSError(domain: "Test", code: 1)
    }
    try png.write(to: url)
  }

  func testExtractInlineCleanShotPathWithSpacesAndProse() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("CleanShot Test \(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let shotURL = tempDir.appendingPathComponent("CleanShot 2026-11-18 at 15.10.04@2x.png")
    try makeTestPNG(at: shotURL)

    let raw = "\(shotURL.path) Looks like Bob is still unable to respond to chats."
    let result = WorkspaceImageAttachment.extractInlineLocalImages(from: raw, limit: 4)
    XCTAssertEqual(result.attachments.count, 1)
    XCTAssertEqual(result.attachments.first?.name, "CleanShot 2026-11-18 at 15.10.04@2x.png")
    XCTAssertEqual(result.cleanedText, "Looks like Bob is still unable to respond to chats.")
  }

  func testExtractInlineIgnoresMissingFilesAndRemoteURLs() {
    let text = "Check https://example.com/fake.png and /tmp/does-not-exist-\(UUID().uuidString).png please"
    let result = WorkspaceImageAttachment.extractInlineLocalImages(from: text, limit: 4)
    XCTAssertTrue(result.attachments.isEmpty)
    XCTAssertEqual(result.cleanedText, text)
  }

  func testCommandVPasteboardPrefersImageButKeepsProsePasteIntact() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("PasteTest-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let shotURL = tempDir.appendingPathComponent("shot.png")
    try makeTestPNG(at: shotURL)

    let pb = NSPasteboard(name: .init("openagi-test-\(UUID().uuidString)"))
    defer { pb.releaseGlobally() }

    // Plain prose text must NOT be intercepted as an image paste
    pb.clearContents()
    pb.setString("Looks like Bob is still broken in staging", forType: .string)
    XCTAssertTrue(WorkspaceImageAttachment.pasteboardImagesForCommandV(pb).isEmpty)

    // String pointing to a local screenshot file MUST resolve to an image
    pb.clearContents()
    pb.setString(shotURL.path, forType: .string)
    XCTAssertEqual(WorkspaceImageAttachment.pasteboardImagesForCommandV(pb).count, 1)

    // Raw PNG pasteboard data MUST resolve to an image
    pb.clearContents()
    let pngData = try Data(contentsOf: shotURL)
    pb.setData(pngData, forType: .png)
    XCTAssertEqual(WorkspaceImageAttachment.pasteboardImagesForCommandV(pb).count, 1)
  }

  func testSupportsMoreThanFourSyntheticImagesInInlinePasteAndFileURLs() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("MultiImageTest-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    var urls: [URL] = []
    for i in 1...6 {
      let url = tempDir.appendingPathComponent("synthetic-\(i).png")
      try makeTestPNG(at: url)
      urls.append(url)
    }
    let nonImageURL = tempDir.appendingPathComponent("notes.txt")
    try "not an image".write(to: nonImageURL, atomically: true, encoding: .utf8)

    // 1) Inline extraction with default limit (20) must keep all 6 synthetic images (>4)
    let inlineText = urls.map(\.path).joined(separator: " ") + " please inspect all six"
    let extracted = WorkspaceImageAttachment.extractInlineLocalImages(from: inlineText)
    XCTAssertEqual(extracted.attachments.count, 6)
    XCTAssertEqual(extracted.cleanedText, "please inspect all six")

    // 2) Pasteboard multi-URL with non-image mixed in must filter non-images before capping
    let pb = NSPasteboard(name: .init("openagi-multi-\(UUID().uuidString)"))
    defer { pb.releaseGlobally() }
    pb.clearContents()
    pb.writeObjects(([nonImageURL] + urls).map { $0 as NSURL })
    XCTAssertEqual(WorkspaceImageAttachment.pasteboardImagesForCommandV(pb).count, 6)

    // 3) Pasteboard multi-path string (6 newline-separated synthetic paths) must attach all 6
    pb.clearContents()
    pb.setString(urls.map(\.path).joined(separator: "\n"), forType: .string)
    XCTAssertEqual(WorkspaceImageAttachment.pasteboardImagesForCommandV(pb).count, 6)
  }

  func testLegacyFourImageServerRejectionProducesOutdatedHubGuidance() {
    let legacyBody = Data(#"{"error":"invalid_images","message":"Attach up to 4 images."}"#.utf8)
    let refused = SharedSupervisorClient.queueRefusal(path: "/conversations/supervisor/queue", status: 400, data: legacyBody)
    XCTAssertEqual(refused?.code, HubQueueRefused.imageLimitHubOutdatedCode)
    XCTAssertTrue(refused?.displayMessage.contains("v0.0.118+") == true)

    let payloadTooLarge = SharedSupervisorClient.queueRefusal(path: "/conversations/supervisor/queue", status: 413, data: Data())
    XCTAssertEqual(payloadTooLarge?.code, "payload_too_large")
    XCTAssertTrue(payloadTooLarge?.displayMessage.contains("v0.0.118+") == true)

    let streamErr = SharedSupervisorClient.attachmentRejectionError(status: 400, data: legacyBody, hasAttachments: true)
    XCTAssertNotNil(streamErr)
    XCTAssertTrue(streamErr?.localizedDescription.contains("v0.0.118+") == true)
  }
}
