import AppKit
import CryptoKit
import Foundation
import UniformTypeIdentifiers

/// A file the owner explicitly picked on this Mac to hand to one coding chat.
///
/// The Mac never sends a path: the chat may run on Linux, where a Mac path
/// means nothing. The bytes go to the fleet computer in chunks
/// (`/fleet/api/handoff-files`, checked against `id`, the file's sha256),
/// and the fleet computer uploads them to the chat's own Paseo host before
/// the one message that names them.
struct FleetHandoffFile: Identifiable, Equatable {
  /// The file's sha256, lowercase hex.
  let id: String
  let name: String
  let mimeType: String
  let data: Data

  /// The hub's limits (src/fleet/handoff-blobs.js).
  static let maxBytes = 25 * 1024 * 1024
  static let chunkBytes = 160 * 1024
  static let maxFiles = 8

  static func == (lhs: FleetHandoffFile, rhs: FleetHandoffFile) -> Bool { lhs.id == rhs.id && lhs.name == rhs.name }

  /// nil, with the reason, for a file the hub would refuse.
  static func load(_ url: URL) -> (file: FleetHandoffFile?, problem: String?) {
    let name = url.lastPathComponent
    if name.isEmpty || name.hasPrefix(".") || name.count > 160 || name.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) {
      return (nil, "\(name): use a plain file name that doesn't start with a dot")
    }
    guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
      return (nil, "\(name): couldn't be read")
    }
    guard data.count <= maxBytes else {
      return (nil, "\(name): larger than 25 MB")
    }
    let hex = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
    return (FleetHandoffFile(id: hex, name: name, mimeType: mime, data: data), nil)
  }

  /// The owner picks files; nothing else on the disk is read.
  static func pick(limit: Int) -> (files: [FleetHandoffFile], problems: [String]) {
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = limit > 1
    panel.message = "Choose files to hand to this chat. They are copied to the machine the chat runs on."
    guard panel.runModal() == .OK else { return ([], []) }
    var files: [FleetHandoffFile] = []
    var problems: [String] = []
    for url in panel.urls.prefix(max(1, limit)) {
      let loaded = load(url)
      if let file = loaded.file { files.append(file) } else if let problem = loaded.problem { problems.append(problem) }
    }
    return (files, problems)
  }

  /// The selection after a pick: everything already selected stays (even
  /// past the limit, after two drafts merged), and new picks only fill the
  /// room that is left. Nothing is ever cut from the existing selection.
  static func adding(_ picked: [FleetHandoffFile], to existing: [FleetHandoffFile]) -> [FleetHandoffFile] {
    let room = max(0, maxFiles - existing.count)
    let fresh = picked.filter { file in !existing.contains(file) }
    return existing + fresh.prefix(room)
  }

  /// The same for images (up to WorkspaceImageAttachment.maxAttachments go with a send).
  static func addingImages(_ picked: [[String: Any]], to existing: [[String: Any]]) -> [[String: Any]] {
    existing + picked.prefix(max(0, WorkspaceImageAttachment.maxAttachments - existing.count))
  }

  /// The reference `/fleet/api/send` takes once the bytes are on the fleet computer.
  var reference: [String: Any] { ["id": id, "name": name] }

  func chunkBody(offset: Int) -> [String: Any] {
    let end = min(data.count, offset + Self.chunkBytes)
    let chunk = offset < end ? data.subdata(in: offset..<end) : Data()
    return [
      "sha256": id,
      "name": name,
      "mimeType": mimeType,
      "size": data.count,
      "offset": offset,
      "data": chunk.base64EncodedString()
    ]
  }

  /// One handoff per draft: the same draft retried after a lost reply is the
  /// same handoff on the hub, never a second send.
  static func idempotencyKey(nonce: String, threadKey: String, message: String, files: [FleetHandoffFile], images: [[String: Any]] = []) -> String {
    // Images count by content: replacing one on a retried draft is a new
    // handoff; an unchanged retry keeps the same key.
    let imageIds = images.map { image -> String in
      let data = (image["data"] as? String) ?? ""
      return "img:" + SHA256.hash(data: Data(data.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    let material = ([nonce, threadKey, message] + files.map { "\($0.id):\($0.name)" } + imageIds).joined(separator: "\u{1f}")
    let hex = SHA256.hash(data: Data(material.utf8)).map { String(format: "%02x", $0) }.joined()
    return "mac-" + String(hex.prefix(40))
  }
}
