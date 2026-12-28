import AppKit
import Foundation
import SupervisorChannelsKit
import UniformTypeIdentifiers

struct WorkspaceImageAttachment: Identifiable, Equatable {
  static let maxAttachments = 20

  let id: String
  let name: String
  let mimeType: String
  let data: String
  let thumbnail: String
  let previewData: Data
  let preview: NSImage

  static func == (lhs: WorkspaceImageAttachment, rhs: WorkspaceImageAttachment) -> Bool {
    lhs.id == rhs.id && lhs.data == rhs.data
  }

  var agentHostPayload: [String: Any] {
    [
      "id": id,
      "name": name,
      "mimeType": mimeType,
      "data": data,
      "thumbnail": thumbnail
    ]
  }

  var fleetPayload: [String: Any] {
    [
      "id": id,
      "name": name,
      "mimeType": mimeType,
      "data": data
    ]
  }

  static func encode(_ image: NSImage, name: String) -> WorkspaceImageAttachment? {
    let rawSize = image.size
    guard rawSize.width > 0, rawSize.height > 0 else { return nil }

    let maxDim: CGFloat = 1440
    let thumbDim: CGFloat = 140
    guard let mainData = renderJPEG(image, maxDimension: maxDim, maxBytes: 700_000),
          let thumbData = renderJPEG(image, maxDimension: thumbDim, maxBytes: 18_000),
          mainData.count < 950_000,
          mainData.prefix(3) == Data([0xFF, 0xD8, 0xFF]),
          let previewImg = NSImage(data: thumbData) else {
      return nil
    }
    if let rep = previewImg.representations.first, rep.pixelsWide > 0, rep.pixelsHigh > 0 {
      previewImg.size = NSSize(width: min(CGFloat(rep.pixelsWide), thumbDim),
                               height: min(CGFloat(rep.pixelsHigh), thumbDim))
    }

    let cleanedName = String(
      name.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F }
    ).trimmingCharacters(in: .whitespacesAndNewlines)
    let safeName = cleanedName.isEmpty ? "Image.jpg" : String(cleanedName.prefix(80))
    let cleanId = "img_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))"

    return WorkspaceImageAttachment(
      id: cleanId,
      name: safeName,
      mimeType: "image/jpeg",
      data: mainData.base64EncodedString(),
      thumbnail: thumbData.base64EncodedString(),
      previewData: thumbData,
      preview: previewImg
    )
  }

  private static func renderJPEG(_ image: NSImage, maxDimension: CGFloat, maxBytes: Int) -> Data? {
    let size = image.size
    guard size.width > 0, size.height > 0 else { return nil }
    var scale = min(1.0, maxDimension / max(size.width, size.height))

    for attempt in 0..<4 {
      let targetW = max(1, Int((size.width * scale).rounded()))
      let targetH = max(1, Int((size.height * scale).rounded()))
      guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: targetW,
        pixelsHigh: targetH,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
      ) else { return nil }
      rep.size = NSSize(width: targetW, height: targetH)
      NSGraphicsContext.saveGraphicsState()
      NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
      NSColor.white.setFill()
      NSRect(x: 0, y: 0, width: targetW, height: targetH).fill()
      image.draw(
        in: NSRect(x: 0, y: 0, width: targetW, height: targetH),
        from: .zero,
        operation: .sourceOver,
        fraction: 1.0
      )
      NSGraphicsContext.restoreGraphicsState()

      for quality in [0.78, 0.62, 0.48] {
        if let encoded = rep.representation(using: .jpeg, properties: [.compressionFactor: quality]),
           encoded.count <= maxBytes {
          return encoded
        }
      }
      scale *= (attempt == 0 ? 0.72 : 0.75)
    }
    return nil
  }

  @MainActor
  static func pickImages(limit: Int = maxAttachments) -> [WorkspaceImageAttachment] {
    guard limit > 0 else { return [] }
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = limit > 1
    panel.allowedContentTypes = [.image]
    panel.prompt = "Attach"
    guard panel.runModal() == .OK else { return [] }
    var out: [WorkspaceImageAttachment] = []
    for url in panel.urls {
      guard out.count < limit else { break }
      guard let img = NSImage(contentsOf: url),
            let encoded = encode(img, name: url.lastPathComponent) else { continue }
      out.append(encoded)
    }
    return out
  }

  @MainActor
  static func fromLocalImagePath(_ raw: String) -> WorkspaceImageAttachment? {
    var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if (trimmed.hasPrefix("\"") && trimmed.hasSuffix("\""))
        || (trimmed.hasPrefix("'") && trimmed.hasSuffix("'")),
       trimmed.count >= 2 {
      trimmed = String(trimmed.dropFirst().dropLast())
    }
    guard !trimmed.isEmpty else { return nil }
    let filePath: String
    if trimmed.lowercased().hasPrefix("file://"),
       let fileURL = URL(string: trimmed),
       fileURL.isFileURL {
      filePath = fileURL.path
    } else if trimmed.hasPrefix("/") {
      filePath = trimmed
    } else if trimmed.hasPrefix("~/") {
      filePath = NSString(string: trimmed).expandingTildeInPath
    } else {
      return nil
    }
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: filePath, isDirectory: &isDir), !isDir.boolValue else {
      return nil
    }
    let url = URL(fileURLWithPath: filePath)
    guard let uti = UTType(filenameExtension: url.pathExtension),
          uti.conforms(to: .image),
          let img = NSImage(contentsOf: url) else {
      return nil
    }
    return encode(img, name: url.lastPathComponent)
  }

  @MainActor
  static func fromPasteboard(_ pb: NSPasteboard = .general, limit: Int = maxAttachments) -> [WorkspaceImageAttachment] {
    guard limit > 0 else { return [] }
    if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] {
      var fromURLs: [WorkspaceImageAttachment] = []
      for url in urls {
        guard fromURLs.count < limit else { break }
        guard let uti = UTType(filenameExtension: url.pathExtension),
              uti.conforms(to: .image),
              let img = NSImage(contentsOf: url),
              let encoded = encode(img, name: url.lastPathComponent) else { continue }
        fromURLs.append(encoded)
      }
      if !fromURLs.isEmpty { return fromURLs }
    }
    if let str = pb.string(forType: .string) {
      if let fromPath = fromLocalImagePath(str) {
        return [fromPath]
      }
      let extracted = extractInlineLocalImages(from: str, limit: limit)
      if !extracted.attachments.isEmpty && extracted.cleanedText.isEmpty {
        return extracted.attachments
      }
    }
    if let img = NSImage(pasteboard: pb),
       let encoded = encode(img, name: "Pasted image.jpg") {
      return [encoded]
    }
    return []
  }

  /// Resolves image attachments on `Cmd+V` without hijacking normal prose paste
  /// (e.g. rich-text copies that include a string alongside non-image formatting).
  @MainActor
  static func pasteboardImagesForCommandV(_ pb: NSPasteboard = .general, limit: Int = maxAttachments) -> [WorkspaceImageAttachment] {
    guard limit > 0 else { return [] }
    if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] {
      var fromURLs: [WorkspaceImageAttachment] = []
      for url in urls {
        guard fromURLs.count < limit else { break }
        guard let uti = UTType(filenameExtension: url.pathExtension),
              uti.conforms(to: .image),
              let img = NSImage(contentsOf: url),
              let encoded = encode(img, name: url.lastPathComponent) else { continue }
        fromURLs.append(encoded)
      }
      if !fromURLs.isEmpty { return fromURLs }
    }
    let rawString = pb.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !rawString.isEmpty {
      if let fromPath = fromLocalImagePath(rawString) {
        return [fromPath]
      }
      let extracted = extractInlineLocalImages(from: rawString, limit: limit)
      if !extracted.attachments.isEmpty && extracted.cleanedText.isEmpty {
        return extracted.attachments
      }
    }
    let rasterTypes: [NSPasteboard.PasteboardType] = [
      .png,
      .tiff,
      NSPasteboard.PasteboardType("public.jpeg"),
      NSPasteboard.PasteboardType("org.webmproject.webp"),
      NSPasteboard.PasteboardType("public.heic")
    ]
    if pb.availableType(from: rasterTypes) != nil {
      let stringIsFilenameOrEmpty = rawString.isEmpty
        || rawString.lowercased().hasPrefix("http://")
        || rawString.lowercased().hasPrefix("https://")
        || rawString.lowercased().hasPrefix("file://")
        || fromLocalImagePath(rawString) != nil
        || (!rawString.contains(" ") && !rawString.contains("\n") && rawString.count <= 120)
      if stringIsFilenameOrEmpty,
         let img = NSImage(pasteboard: pb),
         let encoded = encode(img, name: "Pasted image.jpg") {
        return [encoded]
      }
    }
    return []
  }

  private static let inlineLocalImageRegex: NSRegularExpression? = try? NSRegularExpression(
    pattern: #"(?i)(?:(?<=^)|(?<=[\s"'(]))(?:file://)?((?:~|/)[^\n\r]*?\.(?:png|jpe?g|webp|gif|heic))(?=$|[\s"')\]])"#
  )

  @MainActor
  static func extractInlineLocalImages(from text: String, limit: Int = maxAttachments) -> (cleanedText: String, attachments: [WorkspaceImageAttachment]) {
    guard limit > 0, text.contains("/") else { return (text, []) }
    guard let regex = inlineLocalImageRegex else {
      return (text, [])
    }
    let nsText = text as NSString
    let fullRange = NSRange(location: 0, length: nsText.length)
    let matches = regex.matches(in: text, options: [], range: fullRange)
    guard !matches.isEmpty else { return (text, []) }

    var attachments: [WorkspaceImageAttachment] = []
    var rangesToRemove: [NSRange] = []
    for match in matches {
      guard attachments.count < limit else { break }
      let pathRange = match.range(at: 1)
      guard pathRange.location != NSNotFound else { continue }
      let rawPath = nsText.substring(with: pathRange)
      let decoded = rawPath.removingPercentEncoding ?? rawPath
      guard let att = fromLocalImagePath(decoded) ?? fromLocalImagePath(rawPath) else { continue }
      if !attachments.contains(att) {
        attachments.append(att)
      }
      var removeRange = match.range(at: 0)
      // Also strip wrapping quotes around the matched path when present.
      if removeRange.location > 0 && removeRange.location + removeRange.length < nsText.length {
        let prev = nsText.substring(with: NSRange(location: removeRange.location - 1, length: 1))
        let next = nsText.substring(with: NSRange(location: removeRange.location + removeRange.length, length: 1))
        if (prev == "'" && next == "'") || (prev == "\"" && next == "\"") {
          removeRange = NSRange(location: removeRange.location - 1, length: removeRange.length + 2)
        }
      }
      rangesToRemove.append(removeRange)
    }
    guard !rangesToRemove.isEmpty else { return (text, []) }

    let mutable = NSMutableString(string: text)
    for r in rangesToRemove.reversed() {
      mutable.replaceCharacters(in: r, with: " ")
    }
    let cleaned = (mutable as String)
      .replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
      .replacingOccurrences(of: #"^\s+|\s+$"#, with: "", options: .regularExpression)
    return (cleaned, attachments)
  }

  static func fromDropProviders(_ providers: [NSItemProvider], limit: Int = maxAttachments) async -> [WorkspaceImageAttachment] {
    guard limit > 0 else { return [] }
    var result: [WorkspaceImageAttachment] = []
    for provider in providers {
      guard result.count < limit else { break }
      if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
        let loadedURL: URL? = await withCheckedContinuation { cont in
          provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
            if let data = item as? Data, let url = URL(dataRepresentation: data, relativeTo: nil) {
              cont.resume(returning: url)
            } else if let url = item as? URL {
              cont.resume(returning: url)
            } else {
              cont.resume(returning: nil)
            }
          }
        }
        if let url = loadedURL,
           let uti = UTType(filenameExtension: url.pathExtension),
           uti.conforms(to: .image) {
          let att = await MainActor.run { () -> WorkspaceImageAttachment? in
            guard let img = NSImage(contentsOf: url) else { return nil }
            return encode(img, name: url.lastPathComponent)
          }
          if let att { result.append(att); continue }
        }
      }
      if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
        let imageData: Data? = await withCheckedContinuation { cont in
          provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
            cont.resume(returning: data)
          }
        }
        if let data = imageData {
          let att = await MainActor.run { () -> WorkspaceImageAttachment? in
            guard let img = NSImage(data: data) else { return nil }
            return encode(img, name: "Dropped image.jpg")
          }
          if let att { result.append(att) }
        }
      }
    }
    return Array(result.prefix(limit))
  }
}

struct SyncedAttachmentPreview: Decodable, Equatable, Sendable {
  let id: String
  let name: String?
  let mimeType: String?
  let thumbnail: String?
}

struct SyncedVisualMedia: Codable, Hashable, Identifiable, Sendable {
  let id: String
  let url: String
  let label: String?
  let kind: String?
  let pairGroupId: String?
  let mimeType: String?
  let mediaType: String?
  let tailscaleUrl: String?
  let previewUrl: String?

  enum CodingKeys: String, CodingKey {
    case id, url, label, kind, pairGroupId, mimeType, mediaType, tailscaleUrl, previewUrl
  }

  init(
    id: String = "",
    url: String,
    label: String? = nil,
    kind: String? = nil,
    pairGroupId: String? = nil,
    mimeType: String? = nil,
    mediaType: String? = nil,
    tailscaleUrl: String? = nil,
    previewUrl: String? = nil
  ) {
    let trimmedURL = url.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedID = id.trimmingCharacters(in: .whitespacesAndNewlines)
    self.id = trimmedID.isEmpty ? trimmedURL : trimmedID
    self.url = trimmedURL
    self.label = label
    self.kind = kind
    self.pairGroupId = pairGroupId
    self.mimeType = mimeType
    self.mediaType = mediaType
    self.tailscaleUrl = tailscaleUrl
    self.previewUrl = previewUrl
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let decodedURL = (try? c.decodeIfPresent(String.self, forKey: .url))?.trimmingCharacters(in: .whitespacesAndNewlines)
    let decodedPreview = (try? c.decodeIfPresent(String.self, forKey: .previewUrl))?.trimmingCharacters(in: .whitespacesAndNewlines)
    let decodedTailscale = (try? c.decodeIfPresent(String.self, forKey: .tailscaleUrl))?.trimmingCharacters(in: .whitespacesAndNewlines)
    let rawURL = (decodedURL?.isEmpty == false ? decodedURL : nil)
      ?? (decodedPreview?.isEmpty == false ? decodedPreview : nil)
      ?? (decodedTailscale?.isEmpty == false ? decodedTailscale : nil)
      ?? ""
    guard !rawURL.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .url, in: c, debugDescription: "SyncedVisualMedia missing url")
    }
    let rawID = (try? c.decodeIfPresent(String.self, forKey: .id))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    self.id = rawID.isEmpty ? rawURL : rawID
    self.url = rawURL
    self.label = try? c.decodeIfPresent(String.self, forKey: .label)
    self.kind = try? c.decodeIfPresent(String.self, forKey: .kind)
    self.pairGroupId = try? c.decodeIfPresent(String.self, forKey: .pairGroupId)
    self.mimeType = try? c.decodeIfPresent(String.self, forKey: .mimeType)
    self.mediaType = try? c.decodeIfPresent(String.self, forKey: .mediaType)
    self.tailscaleUrl = (decodedTailscale?.isEmpty == false) ? decodedTailscale : nil
    self.previewUrl = (decodedPreview?.isEmpty == false) ? decodedPreview : nil
  }

  var asInlineVisual: InlineVisualItem {
    InlineVisualItem(
      id: id,
      url: url,
      label: label,
      kind: kind,
      pairGroupId: pairGroupId,
      mimeType: mimeType,
      mediaType: mediaType,
      tailscaleUrl: tailscaleUrl,
      previewUrl: previewUrl
    )
  }
}

struct SyncedDecisionCard: Codable, Hashable, Identifiable, Sendable {
  struct ComparisonSide: Codable, Hashable, Sendable {
    let label: String
    let points: [String]
  }

  struct Badge: Codable, Hashable, Identifiable, Sendable {
    let label: String
    let tone: String
    var id: String { "\(tone):\(label)" }
  }

  struct Option: Codable, Hashable, Identifiable, Sendable {
    let label: String
    let reply: String
    let style: String
    var id: String { "\(style):\(label):\(reply)" }
  }

  let id: String
  let title: String
  let summary: String?
  let kind: String
  let before: ComparisonSide?
  let after: ComparisonSide?
  let badges: [Badge]
  let recommendation: String?
  let media: [SyncedVisualMedia]
  let targetThreadKey: String?
  let envName: String?
  let options: [Option]
  let questionId: String?
  let resolvedStatus: String?

  enum CodingKeys: String, CodingKey {
    case id, title, summary, kind, before, after, badges, recommendation, media, targetThreadKey, envName, options
    case questionId, resolvedStatus
  }
  private enum SnakeCodingKeys: String, CodingKey {
    case questionIdSnake = "question_id"
  }

  init(
    id: String,
    title: String,
    summary: String? = nil,
    kind: String = "choice",
    before: ComparisonSide? = nil,
    after: ComparisonSide? = nil,
    badges: [Badge] = [],
    recommendation: String? = nil,
    media: [SyncedVisualMedia] = [],
    targetThreadKey: String? = nil,
    envName: String? = nil,
    options: [Option] = [],
    questionId: String? = nil,
    resolvedStatus: String? = nil
  ) {
    self.id = id
    self.title = title
    self.summary = summary
    self.kind = kind
    self.before = before
    self.after = after
    self.badges = badges
    self.recommendation = recommendation
    self.media = media
    self.targetThreadKey = targetThreadKey
    self.envName = envName
    self.options = options
    let cleanedQid = questionId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.questionId = (cleanedQid?.isEmpty == false) ? cleanedQid : nil
    self.resolvedStatus = resolvedStatus
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawTitle = (try? c.decode(String.self, forKey: .title))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !rawTitle.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .title, in: c, debugDescription: "SyncedDecisionCard missing title")
    }
    let rawID = (try? c.decodeIfPresent(String.self, forKey: .id))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    self.id = rawID.isEmpty ? rawTitle : rawID
    self.title = rawTitle
    self.summary = try? c.decodeIfPresent(String.self, forKey: .summary)
    self.kind = ((try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "choice").lowercased()
    self.before = try? c.decodeIfPresent(ComparisonSide.self, forKey: .before)
    self.after = try? c.decodeIfPresent(ComparisonSide.self, forKey: .after)
    self.badges = ((try? c.decodeIfPresent([LossySyncedItem<Badge>].self, forKey: .badges)) ?? []).compactMap(\.value)
    self.recommendation = try? c.decodeIfPresent(String.self, forKey: .recommendation)
    self.media = ((try? c.decodeIfPresent([LossySyncedItem<SyncedVisualMedia>].self, forKey: .media)) ?? []).compactMap(\.value)
    self.targetThreadKey = try? c.decodeIfPresent(String.self, forKey: .targetThreadKey)
    self.envName = try? c.decodeIfPresent(String.self, forKey: .envName)
    self.options = ((try? c.decodeIfPresent([LossySyncedItem<Option>].self, forKey: .options)) ?? []).compactMap(\.value)
    let sc = try? decoder.container(keyedBy: SnakeCodingKeys.self)
    let rawQid = ((try? c.decodeIfPresent(String.self, forKey: .questionId)) ?? nil)
      ?? ((try? sc?.decodeIfPresent(String.self, forKey: .questionIdSnake)) ?? nil)
    let trimmedQid = rawQid?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.questionId = (trimmedQid?.isEmpty == false) ? trimmedQid : nil
    let rawResolved = (try? c.decodeIfPresent(String.self, forKey: .resolvedStatus))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    self.resolvedStatus = (rawResolved?.isEmpty == false) ? rawResolved : nil
  }
}

enum SupervisorChatDecisionResolver {
  private static let cardIDCodeRegex = try? NSRegularExpression(pattern: #"^approval-(\d{1,6})$"#)
  private static let optionCodeRegex = try? NSRegularExpression(pattern: #"\b(?:yes|no|approve|cancel|deny)\s+(\d{1,6})\b"#, options: [.caseInsensitive])
  private static let staleBadgeRegex = try? NSRegularExpression(pattern: #"^(?:not yet run|moved\s*[—–-]\s*re-confirm)$"#, options: [.caseInsensitive])
  private static let codeBadgeRegex = try? NSRegularExpression(pattern: #"^code\s+\d{1,6}$"#, options: [.caseInsensitive])
  private static let bulkApproveRegex = try? NSRegularExpression(pattern: #"(?:^|\b)(?:yes|approve)\s+(?:all|both)\b"#, options: [.caseInsensitive])
  private static let bulkCancelRegex = try? NSRegularExpression(pattern: #"(?:^|\b)(?:no|cancel|deny)\s+(?:all|both)\b"#, options: [.caseInsensitive])

  static func approvalCode(for card: SyncedDecisionCard) -> String? {
    let trimmedID = card.id.trimmingCharacters(in: .whitespacesAndNewlines)
    if let rx = cardIDCodeRegex {
      let ns = trimmedID as NSString
      if let m = rx.firstMatch(in: trimmedID, range: NSRange(location: 0, length: ns.length)), m.numberOfRanges > 1 {
        return ns.substring(with: m.range(at: 1))
      }
    }
    if let rx = optionCodeRegex {
      for opt in card.options {
        let reply = opt.reply
        let ns = reply as NSString
        if let m = rx.firstMatch(in: reply, range: NSRange(location: 0, length: ns.length)), m.numberOfRanges > 1 {
          return ns.substring(with: m.range(at: 1))
        }
      }
    }
    return nil
  }

  static func isResolved(_ card: SyncedDecisionCard) -> Bool {
    if let status = card.resolvedStatus, !status.isEmpty {
      return true
    }
    return card.kind == "approval" && card.options.isEmpty
  }

  private static func matchesRegex(_ rx: NSRegularExpression?, in text: String) -> Bool {
    guard let rx else { return false }
    let ns = text as NSString
    return rx.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
  }

  private static func userReplyState(forCode code: String, in text: String) -> String? {
    let escaped = NSRegularExpression.escapedPattern(for: code)
    if let approveRx = try? NSRegularExpression(pattern: #"\b(?:yes|yeah|yep|approve|approved|confirm)\s+(?:code\s+)?\#(escaped)\b"#, options: [.caseInsensitive]),
       matchesRegex(approveRx, in: text) {
      return "approved"
    }
    if let cancelRx = try? NSRegularExpression(pattern: #"\b(?:no|nope|cancel|deny|reject)\s+(?:code\s+)?\#(escaped)\b"#, options: [.caseInsensitive]),
       matchesRegex(cancelRx, in: text) {
      return "canceled"
    }
    if matchesRegex(bulkApproveRegex, in: text) {
      return "approved"
    }
    if matchesRegex(bulkCancelRegex, in: text) {
      return "canceled"
    }
    return nil
  }

  private static func withResolved(
    _ card: SyncedDecisionCard,
    status: String,
    badge: SyncedDecisionCard.Badge
  ) -> SyncedDecisionCard {
    var replaced = false
    var nextBadges = card.badges.map { existing -> SyncedDecisionCard.Badge in
      let label = existing.label.trimmingCharacters(in: .whitespacesAndNewlines)
      if matchesRegex(staleBadgeRegex, in: label) {
        replaced = true
        return badge
      }
      if matchesRegex(codeBadgeRegex, in: label) && existing.tone == "warn" {
        return .init(label: existing.label, tone: "neutral")
      }
      return existing
    }
    if !replaced && nextBadges.count < 4 {
      nextBadges.append(badge)
    }
    return SyncedDecisionCard(
      id: card.id,
      title: card.title,
      summary: card.summary,
      kind: card.kind,
      before: card.before,
      after: card.after,
      badges: Array(nextBadges.prefix(4)),
      recommendation: card.recommendation,
      media: card.media,
      targetThreadKey: card.targetThreadKey,
      envName: card.envName,
      options: [],
      resolvedStatus: status
    )
  }

  static func resolvedCard(
    _ card: SyncedDecisionCard,
    afterMessageIndex: Int,
    in messages: [SyncedSupervisorMessage],
    pendingCodes: Set<String>
  ) -> SyncedDecisionCard {
    if isResolved(card) {
      return card
    }
    let nextStart = afterMessageIndex + 1
    let subsequentUsers: [String] = nextStart < messages.count
      ? messages[nextStart...].compactMap { $0.role == "user" ? $0.text : nil }
      : []

    if let code = approvalCode(for: card) {
      for replyText in subsequentUsers {
        if let state = userReplyState(forCode: code, in: replyText) {
          let badge: SyncedDecisionCard.Badge = state == "approved"
            ? .init(label: "Approved", tone: "good")
            : .init(label: "Canceled", tone: "neutral")
          return withResolved(card, status: state, badge: badge)
        }
      }
      return card
    }

    if !card.options.isEmpty {
      let optionReplies = Set(
        card.options.map { $0.reply.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
      )
      for replyText in subsequentUsers {
        let normalized = replyText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if optionReplies.contains(normalized) {
          return withResolved(card, status: "answered", badge: .init(label: "Answered", tone: "good"))
        }
      }
    }
    return card
  }

  static func activeDecisionCards(
    in messages: [SyncedSupervisorMessage],
    pendingApprovals: [PendingChatApproval],
    limit: Int = 6
  ) -> [SyncedDecisionCard] {
    let pendingCodes = Set(pendingApprovals.map(\.code))
    var collected: [SyncedDecisionCard] = []
    var seen = Set<String>()
    var capturedNonApprovalMessage = false

    for idx in messages.indices.reversed() {
      let msg = messages[idx]
      guard msg.role == "assistant", let cards = msg.decisionCards, !cards.isEmpty else { continue }
      var hasNonApprovalInMessage = false
      for rawCard in cards {
        if seen.contains(rawCard.id) { continue }
        let isApproval = approvalCode(for: rawCard) != nil || rawCard.kind == "approval"
        if !isApproval {
          hasNonApprovalInMessage = true
          if capturedNonApprovalMessage { continue }
        }
        let resolved = resolvedCard(rawCard, afterMessageIndex: idx, in: messages, pendingCodes: pendingCodes)
        if !isResolved(resolved) {
          seen.insert(resolved.id)
          collected.append(resolved)
          if collected.count >= limit { return collected }
        }
      }
      if hasNonApprovalInMessage {
        capturedNonApprovalMessage = true
      }
    }
    return collected
  }
}

struct BriefScheduleSlot: Codable, Hashable, Identifiable, Sendable {
  let id: String
  var label: String
  var dailyAt: String
  var enabled: Bool
  let lastRunAt: String?
  let lastRunStatus: String?
  let nextRunAt: String?

  enum CodingKeys: String, CodingKey {
    case id, label, dailyAt, enabled, lastRunAt, lastRunStatus, nextRunAt
  }

  init(
    id: String,
    label: String,
    dailyAt: String,
    enabled: Bool,
    lastRunAt: String? = nil,
    lastRunStatus: String? = nil,
    nextRunAt: String? = nil
  ) {
    self.id = id
    self.label = label
    self.dailyAt = dailyAt
    self.enabled = enabled
    self.lastRunAt = lastRunAt
    self.lastRunStatus = lastRunStatus
    self.nextRunAt = nextRunAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? id.capitalized
    dailyAt = (try? c.decodeIfPresent(String.self, forKey: .dailyAt)) ?? "09:00"
    enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
    lastRunAt = try? c.decodeIfPresent(String.self, forKey: .lastRunAt)
    lastRunStatus = try? c.decodeIfPresent(String.self, forKey: .lastRunStatus)
    nextRunAt = try? c.decodeIfPresent(String.self, forKey: .nextRunAt)
  }
}

struct BriefScheduleConfig: Codable, Equatable, Sendable {
  let ok: Bool?
  var enabled: Bool
  var timezone: String
  var slots: [BriefScheduleSlot]

  enum CodingKeys: String, CodingKey {
    case ok, enabled, timezone, slots
  }

  init(
    ok: Bool? = true,
    enabled: Bool = true,
    timezone: String = TimeZone.current.identifier,
    slots: [BriefScheduleSlot] = []
  ) {
    self.ok = ok
    self.enabled = enabled
    self.timezone = timezone
    self.slots = slots
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    ok = try? c.decodeIfPresent(Bool.self, forKey: .ok)
    enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
    timezone = (try? c.decodeIfPresent(String.self, forKey: .timezone)) ?? TimeZone.current.identifier
    slots = (try? c.decodeIfPresent([BriefScheduleSlot].self, forKey: .slots)) ?? []
  }
}

struct BriefScheduleRunResponse: Codable, Equatable, Sendable {
  let ok: Bool
  let queued: Bool?
  let jobId: String?
  let slotId: String?
}

struct SyncedSupervisorToolCall: Identifiable, Decodable, Equatable, Sendable {
  let name: String
  let ok: Bool
  let approval: Bool?

  var id: String { "\(name):\(ok):\(approval ?? false)" }

  var isAgentHandoff: Bool {
    ["fleet_send_message", "fleet_start_session", "fleet_dispatch_goal", "reply_to_coding_agent"].contains(name)
  }

  var isWaitingApproval: Bool { approval == true }

  var displayLabel: String {
    Self.friendlyLabel(for: name)
  }

  var systemImage: String {
    Self.iconName(for: name)
  }

  static func friendlyLabel(for raw: String) -> String {
    switch raw {
    case "fleet_search": return "Search sessions"
    case "fleet_workspaces": return "Inspect workspaces"
    case "fleet_hierarchy": return "Inspect projects & themes"
    case "fleet_read_chat": return "Read agent chat"
    case "fleet_repo_status": return "Check repo & PRs"
    case "fleet_pr_audit": return "Audit open PRs"
    case "fleet_session_lifecycle": return "Audit session lifecycle"
    case "fleet_status": return "Check fleet status"
    case "fleet_thread": return "Inspect thread state"
    case "fleet_send_message", "reply_to_coding_agent": return "Send to coding agent"
    case "fleet_start_session": return "Start coding agent"
    case "fleet_dispatch_goal": return "Dispatch goal to agent"
    case "fleet_answer_question": return "Answer agent prompt"
    case "fleet_act_card", "fleet_batch_cards": return "Update decision card"
    case "fleet_session_settings", "fleet_update_session_settings": return "Check/update agent settings"
    case "fleet_organize_project": return "Organize project"
    case "fleet_track_work", "fleet_act_active_work": return "Update tracked work"
    case "schedule_message", "list_cron_jobs", "update_cron_job": return "Manage schedule"
    case "computer_screenshot": return "Capture screenshot"
    default:
      let cleaned = raw
        .replacingOccurrences(of: "fleet_", with: "")
        .replacingOccurrences(of: "_", with: " ")
      return cleaned.prefix(1).uppercased() + cleaned.dropFirst()
    }
  }

  static func iconName(for raw: String) -> String {
    switch raw {
    case "fleet_send_message", "reply_to_coding_agent", "fleet_dispatch_goal": return "paperplane.fill"
    case "fleet_start_session": return "plus.bubble.fill"
    case "fleet_search": return "magnifyingglass"
    case "fleet_read_chat", "fleet_thread": return "text.bubble"
    case "fleet_repo_status", "fleet_pr_audit": return "arrow.triangle.pull"
    case "fleet_workspaces", "fleet_hierarchy", "fleet_organize_project": return "folder"
    case "fleet_answer_question", "fleet_act_card", "fleet_batch_cards": return "checkmark.seal"
    case "schedule_message", "list_cron_jobs", "update_cron_job": return "clock"
    default: return "wrench.and.screwdriver"
    }
  }
}

struct SupervisorLiveStep: Identifiable, Equatable, Sendable {
  let id: UUID
  let stage: String
  let tool: String?
  let startedAt: Date
  var finishedAt: Date?

  var isRunning: Bool { finishedAt == nil }

  var label: String {
    if let tool, !tool.isEmpty {
      return SyncedSupervisorToolCall.friendlyLabel(for: tool)
    }
    switch stage {
    case "queued": return "Queued"
    case "routing": return "Routing"
    case "accepted": return "Accepted"
    case "context": return "Gathering context"
    case "reasoning", "model": return "Thinking"
    case "tool": return "Running tool"
    case "saving": return "Saving reply"
    default: return stage.capitalized
    }
  }

  var systemImage: String {
    if let tool, !tool.isEmpty {
      return SyncedSupervisorToolCall.iconName(for: tool)
    }
    switch stage {
    case "reasoning", "model": return "brain"
    case "context": return "doc.text.magnifyingglass"
    case "saving": return "tray.and.arrow.down"
    default: return "sparkles"
    }
  }
}

/// Leniently decoded agent dispatch reference attached to a Supervisor assistant
/// message (or extracted as a fallback for older hub messages).
struct SyncedDispatchedAgent: Identifiable, Decodable, Equatable, Sendable {
  let threadKey: String
  let title: String?
  let project: String?
  let host: String?
  let action: String?
  let state: String?
  let at: String?

  var id: String { threadKey }

  private enum CodingKeys: String, CodingKey {
    case threadKey, key, sessionKey, title, name, project, workspace, host, action, state, status, at, dispatchedAt
  }

  init(
    threadKey: String,
    title: String? = nil,
    project: String? = nil,
    host: String? = nil,
    action: String? = nil,
    state: String? = nil,
    at: String? = nil
  ) {
    self.threadKey = threadKey
    self.title = title
    self.project = project
    self.host = host
    self.action = action
    self.state = state
    self.at = at
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawKey = (try? c.decodeIfPresent(String.self, forKey: .threadKey))
      ?? (try? c.decodeIfPresent(String.self, forKey: .key))
      ?? (try? c.decodeIfPresent(String.self, forKey: .sessionKey))
      ?? ""
    let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .threadKey, in: c, debugDescription: "missing threadKey")
    }
    threadKey = trimmed
    title = (try? c.decodeIfPresent(String.self, forKey: .title))
      ?? (try? c.decodeIfPresent(String.self, forKey: .name))
    project = (try? c.decodeIfPresent(String.self, forKey: .project))
      ?? (try? c.decodeIfPresent(String.self, forKey: .workspace))
    host = try? c.decodeIfPresent(String.self, forKey: .host)
    action = try? c.decodeIfPresent(String.self, forKey: .action)
    state = (try? c.decodeIfPresent(String.self, forKey: .state))
      ?? (try? c.decodeIfPresent(String.self, forKey: .status))
    at = (try? c.decodeIfPresent(String.self, forKey: .at))
      ?? (try? c.decodeIfPresent(String.self, forKey: .dispatchedAt))
  }
}

private struct LossySyncedItem<T: Decodable>: Decodable {
  let value: T?
  init(from decoder: Decoder) throws {
    value = try? T(from: decoder)
  }
}

struct SyncedSupervisorMessage: Identifiable, Decodable, Equatable, Sendable {
  let id: String
  let role: String
  let text: String
  let at: String?
  let sourceName: String?
  let sourceNodeId: String?
  let attachments: [SyncedAttachmentPreview]?
  var localThumbnailData: [Data] = []
  /// The turn this line belongs to (main's history carries it).
  var requestId: String? = nil
  /// True when this turn ran in a parallel Supervisor lane.
  var parallelLane: Bool? = nil
  /// Quoted prompt preview for replies merged back from a parallel lane.
  var replyToText: String? = nil
  /// Target message ID this message replies to (iMessage-style reply threading).
  var replyToMessageId: String? = nil
  /// Structured BoB-style quoted reply spans (PR 4).
  var replySpans: [ReplySpan]? = nil
  /// Root message ID grouping a focused reply thread.
  var threadRootId: String? = nil
  /// True when this message belongs only inside its thread (hidden from main homepage).
  var inThreadOnly: Bool? = nil
  /// True when this message holds expanded detail context split off a concise main-channel message.
  var threadDetail: Bool? = nil
  /// True when this follow-up message was auto-linked by the backend to a matching request thread.
  var autoLinkedThread: Bool? = nil
  /// Human-readable title for the associated request/thread.
  var threadTitle: String? = nil
  /// Request ID associated with this thread.
  var threadRequestId: String? = nil
  /// Server-computed reply rollup counts for thread roots.
  var threadReplyCount: Int? = nil
  var threadLastReplyAt: String? = nil
  var threadLastReplyPreview: String? = nil
  var threadHasDetail: Bool? = nil
  /// Tools executed during this assistant reply (names & outcomes only).
  var tools: [SyncedSupervisorToolCall]? = nil
  /// Agents dispatched or referenced by this assistant reply.
  var dispatchedAgents: [SyncedDispatchedAgent]? = nil
  /// Inline visual media attached to this assistant reply (Hub `/api/media/...` or external URLs).
  var media: [SyncedVisualMedia]? = nil
  /// Structured visual decision cards attached via `present_decision_cards`.
  var decisionCards: [SyncedDecisionCard]? = nil
  /// Optional turn completion status from main (e.g., "failed").
  var status: String? = nil
  /// Optional structured error code from main (e.g., "budget", "input-limit", "provider-rate-limit").
  var errorCode: String? = nil

  var isBudgetError: Bool {
    guard role != "user" else { return false }
    if let code = errorCode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       code == "budget" {
      return true
    }
    return text.localizedCaseInsensitiveContains("daily budget")
  }

  var isFailedTurn: Bool {
    guard role != "user" else { return false }
    if let normalizedStatus = status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       normalizedStatus == "failed" {
      return true
    }
    if let code = errorCode?.trimmingCharacters(in: .whitespacesAndNewlines), !code.isEmpty {
      return true
    }
    let trimmedStart = text.drop(while: \.isWhitespace)
    let normalized = String(trimmedStart.prefix(64))
      .replacingOccurrences(of: "\u{2019}", with: "'")
      .lowercased()
    return normalized.hasPrefix("i couldn't complete that request")
      || normalized.hasPrefix("openagi couldn't complete that request")
      || normalized.hasPrefix("supervisor could not complete that request")
  }

  /// Resolves the user prompt that triggered a failed assistant turn, preferring
  /// `requestId` match, then `replyToText`, then the nearest preceding user message.
  static func triggeringPrompt(for failedMessage: SyncedSupervisorMessage, in messages: [SyncedSupervisorMessage]) -> String? {
    let failedIndex = messages.firstIndex(where: { $0.id == failedMessage.id })
    if let reqId = failedMessage.requestId?.trimmingCharacters(in: .whitespacesAndNewlines),
       !reqId.isEmpty {
      let searchSlice = failedIndex.map { messages[..<$0] } ?? messages[...]
      if let matched = searchSlice.last(where: { $0.role == "user" && $0.requestId == reqId }),
         !matched.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return matched.text
      }
      if let matched = messages.last(where: { $0.role == "user" && $0.requestId == reqId }),
         !matched.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return matched.text
      }
    }
    if let replyTo = failedMessage.replyToText?.trimmingCharacters(in: .whitespacesAndNewlines),
       !replyTo.isEmpty {
      let searchSlice = failedIndex.map { messages[..<$0] } ?? messages[...]
      if let matched = searchSlice.last(where: { $0.role == "user" && $0.text.localizedCaseInsensitiveContains(replyTo) }) {
        return matched.text
      }
      return replyTo
    }
    if let idx = failedIndex, idx > 0 {
      if let preceding = messages[..<idx].last(where: { $0.role == "user" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
        return preceding.text
      }
    }
    return nil
  }

  var thumbnailImageData: [Data] {
    if !localThumbnailData.isEmpty { return localThumbnailData }
    return (attachments ?? []).compactMap { preview in
      guard let encoded = preview.thumbnail, !encoded.isEmpty else { return nil }
      return Data(base64Encoded: encoded)
    }
  }

  enum CodingKeys: String, CodingKey {
    case id, role, text, at, sourceName, sourceNodeId, attachments, requestId, parallelLane, replyToText, replyToMessageId, replySpans, threadRootId
    case inThreadOnly, threadDetail, autoLinkedThread, threadTitle, threadRequestId
    case threadReplyCount, threadLastReplyAt, threadLastReplyPreview, threadHasDetail
    case tools, dispatchedAgents, media, decisionCards, status, errorCode
  }

  init(
    id: String,
    role: String,
    text: String,
    at: String?,
    sourceName: String?,
    sourceNodeId: String?,
    attachments: [SyncedAttachmentPreview]?,
    localThumbnailData: [Data] = [],
    requestId: String? = nil,
    parallelLane: Bool? = nil,
    replyToText: String? = nil,
    replyToMessageId: String? = nil,
    replySpans: [ReplySpan]? = nil,
    threadRootId: String? = nil,
    inThreadOnly: Bool? = nil,
    threadDetail: Bool? = nil,
    autoLinkedThread: Bool? = nil,
    threadTitle: String? = nil,
    threadRequestId: String? = nil,
    threadReplyCount: Int? = nil,
    threadLastReplyAt: String? = nil,
    threadLastReplyPreview: String? = nil,
    threadHasDetail: Bool? = nil,
    tools: [SyncedSupervisorToolCall]? = nil,
    dispatchedAgents: [SyncedDispatchedAgent]? = nil,
    media: [SyncedVisualMedia]? = nil,
    decisionCards: [SyncedDecisionCard]? = nil,
    status: String? = nil,
    errorCode: String? = nil
  ) {
    self.id = id
    self.role = role
    self.text = text
    self.at = at
    self.sourceName = sourceName
    self.sourceNodeId = sourceNodeId
    self.attachments = attachments
    self.localThumbnailData = localThumbnailData
    self.requestId = requestId
    self.parallelLane = parallelLane
    self.replyToText = replyToText
    self.replyToMessageId = replyToMessageId
    self.replySpans = replySpans
    self.threadRootId = threadRootId
    self.inThreadOnly = inThreadOnly
    self.threadDetail = threadDetail
    self.autoLinkedThread = autoLinkedThread
    self.threadTitle = threadTitle
    self.threadRequestId = threadRequestId
    self.threadReplyCount = threadReplyCount
    self.threadLastReplyAt = threadLastReplyAt
    self.threadLastReplyPreview = threadLastReplyPreview
    self.threadHasDetail = threadHasDetail
    self.tools = tools
    self.dispatchedAgents = dispatchedAgents
    self.media = media
    self.decisionCards = decisionCards
    self.status = status
    self.errorCode = errorCode
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    role = try c.decode(String.self, forKey: .role)
    text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
    at = try? c.decodeIfPresent(String.self, forKey: .at)
    sourceName = try? c.decodeIfPresent(String.self, forKey: .sourceName)
    sourceNodeId = try? c.decodeIfPresent(String.self, forKey: .sourceNodeId)
    attachments = try? c.decodeIfPresent([SyncedAttachmentPreview].self, forKey: .attachments)
    localThumbnailData = []
    requestId = try? c.decodeIfPresent(String.self, forKey: .requestId)
    parallelLane = try? c.decodeIfPresent(Bool.self, forKey: .parallelLane)
    replyToText = try? c.decodeIfPresent(String.self, forKey: .replyToText)
    replyToMessageId = try? c.decodeIfPresent(String.self, forKey: .replyToMessageId)
    if let rawSpans = try? c.decodeIfPresent([LossySyncedItem<ReplySpan>].self, forKey: .replySpans) {
      let parsed = rawSpans.compactMap(\.value)
      replySpans = parsed.isEmpty ? nil : parsed
    } else {
      replySpans = nil
    }
    threadRootId = try? c.decodeIfPresent(String.self, forKey: .threadRootId)
    inThreadOnly = try? c.decodeIfPresent(Bool.self, forKey: .inThreadOnly)
    threadDetail = try? c.decodeIfPresent(Bool.self, forKey: .threadDetail)
    autoLinkedThread = try? c.decodeIfPresent(Bool.self, forKey: .autoLinkedThread)
    threadTitle = try? c.decodeIfPresent(String.self, forKey: .threadTitle)
    threadRequestId = try? c.decodeIfPresent(String.self, forKey: .threadRequestId)
    threadReplyCount = try? c.decodeIfPresent(Int.self, forKey: .threadReplyCount)
    threadLastReplyAt = try? c.decodeIfPresent(String.self, forKey: .threadLastReplyAt)
    threadLastReplyPreview = try? c.decodeIfPresent(String.self, forKey: .threadLastReplyPreview)
    threadHasDetail = try? c.decodeIfPresent(Bool.self, forKey: .threadHasDetail)
    tools = try? c.decodeIfPresent([SyncedSupervisorToolCall].self, forKey: .tools)
    if let raw = try? c.decodeIfPresent([LossySyncedItem<SyncedDispatchedAgent>].self, forKey: .dispatchedAgents) {
      let parsed = raw.compactMap(\.value)
      dispatchedAgents = parsed.isEmpty ? nil : parsed
    } else {
      dispatchedAgents = nil
    }
    if let rawMedia = try? c.decodeIfPresent([LossySyncedItem<SyncedVisualMedia>].self, forKey: .media) {
      let parsedMedia = rawMedia.compactMap(\.value)
      media = parsedMedia.isEmpty ? nil : parsedMedia
    } else {
      media = nil
    }
    if let rawCards = try? c.decodeIfPresent([LossySyncedItem<SyncedDecisionCard>].self, forKey: .decisionCards) {
      let parsedCards = rawCards.compactMap(\.value)
      decisionCards = parsedCards.isEmpty ? nil : parsedCards
    } else {
      decisionCards = nil
    }
    status = try? c.decodeIfPresent(String.self, forKey: .status)
    errorCode = try? c.decodeIfPresent(String.self, forKey: .errorCode)
  }
}

/// Live visual state for an inline dispatched agent card joined against `fleet.threads`.
enum DispatchedAgentLiveStatus: Equatable, Sendable {
  case running
  case needsYou
  case done
  case failed

  var label: String {
    switch self {
    case .running: return "Running"
    case .needsYou: return "Needs you"
    case .done: return "Done"
    case .failed: return "Failed"
    }
  }

  var isWorking: Bool {
    self == .running || self == .needsYou
  }
}

/// One dispatched agent resolved and joined live against `fleet.threads`.
struct ResolvedDispatchedAgent: Identifiable, Equatable, Sendable {
  let threadKey: String
  let title: String
  let project: String?
  let host: String?
  let status: DispatchedAgentLiveStatus
  let ageText: String?

  var id: String { threadKey }

  var statusLine: String {
    if status == .running, let ageText, !ageText.isEmpty {
      return "\(status.label) · \(ageText)"
    }
    return status.label
  }
}

/// Pure reply-thread grouping index over `SyncedSupervisorMessage` history.
/// Supports direct replies, chained replies-to-replies (resolved to a single root),
/// and assistant responses correlated by `requestId`.
struct SupervisorThreadIndex: Sendable {
  let messages: [SyncedSupervisorMessage]
  private let byId: [String: SyncedSupervisorMessage]
  private let rootByMessageId: [String: String]
  private let groupedByRoot: [String: [SyncedSupervisorMessage]]

  init(messages: [SyncedSupervisorMessage]) {
    self.messages = messages
    var lookup: [String: SyncedSupervisorMessage] = [:]
    lookup.reserveCapacity(messages.count)
    for msg in messages {
      lookup[msg.id] = msg
    }
    self.byId = lookup

    func clean(_ value: String?) -> String? {
      guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
        return nil
      }
      return trimmed
    }

    var resolvedRoots: [String: String] = [:]
    resolvedRoots.reserveCapacity(messages.count)
    var rootByRequestId: [String: String] = [:]

    func resolveRoot(for msg: SyncedSupervisorMessage) -> String {
      if let cached = resolvedRoots[msg.id] { return cached }
      var currentId = clean(msg.threadRootId) ?? clean(msg.replyToMessageId)
      if currentId == nil,
         msg.role != "user",
         let reqId = clean(msg.requestId),
         let mapped = rootByRequestId[reqId] {
        resolvedRoots[msg.id] = mapped
        return mapped
      }
      guard var cursor = currentId else {
        resolvedRoots[msg.id] = msg.id
        return msg.id
      }
      var visited: Set<String> = [msg.id]
      while let parent = lookup[cursor], visited.insert(cursor).inserted {
        if let cachedParentRoot = resolvedRoots[cursor], cachedParentRoot != cursor {
          cursor = cachedParentRoot
          continue
        }
        if let grandRoot = clean(parent.threadRootId), grandRoot != cursor {
          cursor = grandRoot
          continue
        }
        if let grandParent = clean(parent.replyToMessageId), grandParent != cursor {
          cursor = grandParent
          continue
        }
        if parent.role != "user",
           let parentReqId = clean(parent.requestId),
           let mappedRoot = rootByRequestId[parentReqId],
           mappedRoot != cursor {
          cursor = mappedRoot
          continue
        }
        break
      }
      resolvedRoots[msg.id] = cursor
      return cursor
    }

    // First pass: resolve user messages (recording requestId -> rootId for threaded user turns).
    for msg in messages where msg.role == "user" {
      let root = resolveRoot(for: msg)
      if root != msg.id, let reqId = clean(msg.requestId) {
        rootByRequestId[reqId] = root
      }
    }
    // Second pass: resolve all messages (including assistant responses matching a threaded requestId).
    var groups: [String: [SyncedSupervisorMessage]] = [:]
    for msg in messages {
      let root = resolveRoot(for: msg)
      if root != msg.id {
        if groups[root] == nil, let rootMsg = lookup[root] {
          groups[root] = [rootMsg]
        }
        groups[root, default: []].append(msg)
      }
    }
    // Ensure root message is always first when present and deduplicated.
    for (rootId, list) in groups {
      var seen = Set<String>()
      var ordered: [SyncedSupervisorMessage] = []
      if let rootMsg = lookup[rootId], seen.insert(rootMsg.id).inserted {
        ordered.append(rootMsg)
      }
      for item in list where seen.insert(item.id).inserted {
        ordered.append(item)
      }
      groups[rootId] = ordered
    }

    self.rootByMessageId = resolvedRoots
    self.groupedByRoot = groups
  }

  /// Canonical root ID for any message when replying to `messageId`.
  func resolvedThreadRootId(replyingTo messageId: String) -> String {
    if let root = rootByMessageId[messageId] {
      return root
    }
    if let msg = byId[messageId] {
      if let explicit = msg.threadRootId?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
        return explicit
      }
      if let parent = msg.replyToMessageId?.trimmingCharacters(in: .whitespacesAndNewlines), !parent.isEmpty {
        return parent
      }
    }
    return messageId
  }

  /// Messages that belong on the clean main Supervisor homepage (`inThreadOnly` and `threadDetail` stay in threads).
  var mainFeedMessages: [SyncedSupervisorMessage] {
    messages.filter { $0.inThreadOnly != true && $0.threadDetail != true }
  }

  /// All messages belonging to `rootId` (root message first, followed by replies in chronological order),
  /// merging optional server-fetched `supplemental` messages (including archived history).
  func threadMessages(for rootId: String, supplemental: [SyncedSupervisorMessage] = []) -> [SyncedSupervisorMessage] {
    var combined: [SyncedSupervisorMessage] = []
    var seen = Set<String>()
    func appendIfNew(_ msg: SyncedSupervisorMessage) {
      if seen.insert(msg.id).inserted {
        combined.append(msg)
      }
    }
    for msg in supplemental {
      appendIfNew(msg)
    }
    if let list = groupedByRoot[rootId] {
      for msg in list {
        appendIfNew(msg)
      }
    } else if let root = byId[rootId] {
      appendIfNew(root)
    }
    for msg in messages {
      let explicitRoot = msg.threadRootId?.trimmingCharacters(in: .whitespacesAndNewlines)
      let explicitParent = msg.replyToMessageId?.trimmingCharacters(in: .whitespacesAndNewlines)
      if msg.id == rootId || explicitRoot == rootId || explicitParent == rootId || rootByMessageId[msg.id] == rootId {
        appendIfNew(msg)
      }
    }
    return combined.sorted { lhs, rhs in
      let lIsRoot = lhs.id == rootId
      let rIsRoot = rhs.id == rootId
      if lIsRoot != rIsRoot { return lIsRoot }
      let lAt = lhs.at ?? ""
      let rAt = rhs.at ?? ""
      if lAt != rAt { return lAt < rAt }
      return lhs.id < rhs.id
    }
  }

  /// Number of replies attached to `msgId` when it serves as a thread root.
  func replyCount(for msgId: String) -> Int {
    guard let list = groupedByRoot[msgId] else { return 0 }
    return list.filter { $0.id != msgId }.count
  }

  /// Max of locally loaded reply count and server-provided rollup `threadReplyCount`.
  func effectiveReplyCount(for msg: SyncedSupervisorMessage) -> Int {
    max(replyCount(for: msg.id), msg.threadReplyCount ?? 0)
  }

  /// True when the root only has a single expanded `threadDetail` context reply.
  func hasDetailOnlyReply(for msg: SyncedSupervisorMessage) -> Bool {
    guard effectiveReplyCount(for: msg) == 1 else { return false }
    if msg.threadHasDetail == true { return true }
    guard let list = groupedByRoot[msg.id] else { return false }
    return list.contains { $0.id != msg.id && $0.threadDetail == true }
  }

  /// Compact latest reply preview for the main-feed thread bar.
  func latestReplyPreview(for msg: SyncedSupervisorMessage) -> String? {
    if let list = groupedByRoot[msg.id],
       let last = list.last(where: { $0.id != msg.id && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
      return Self.compactSnippet(last.text, maxLength: 64)
    }
    if let remote = msg.threadLastReplyPreview?.trimmingCharacters(in: .whitespacesAndNewlines), !remote.isEmpty {
      return Self.compactSnippet(remote, maxLength: 64)
    }
    return nil
  }

  /// Returns the thread root ID for a reply message (nil if this message is not a reply).
  func parentThreadRootId(for msg: SyncedSupervisorMessage) -> String? {
    if let root = rootByMessageId[msg.id], root != msg.id {
      return root
    }
    if let quoted = msg.replyToText?.trimmingCharacters(in: .whitespacesAndNewlines), !quoted.isEmpty {
      if let matched = messages.first(where: { $0.id != msg.id && $0.text.localizedCaseInsensitiveContains(quoted) }) {
        return resolvedThreadRootId(replyingTo: matched.id)
      }
      return msg.id
    }
    return nil
  }

  /// Compact quoted preview for a reply badge (`↳ "..."`).
  func quotedPreview(for msg: SyncedSupervisorMessage) -> String? {
    if let explicit = msg.replyToText?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
      return Self.compactSnippet(explicit)
    }
    if let targetId = msg.replyToMessageId?.trimmingCharacters(in: .whitespacesAndNewlines),
       !targetId.isEmpty,
       let target = byId[targetId] {
      return Self.compactSnippet(target.text)
    }
    if let rootId = msg.threadRootId?.trimmingCharacters(in: .whitespacesAndNewlines),
       !rootId.isEmpty,
       rootId != msg.id,
       let root = byId[rootId] {
      return Self.compactSnippet(root.text)
    }
    return nil
  }

  static func compactSnippet(_ text: String, maxLength: Int = 68) -> String {
    let single = text
      .replacingOccurrences(of: "\n", with: " ")
      .split(whereSeparator: { $0.isWhitespace })
      .joined(separator: " ")
    if single.count > maxLength {
      return String(single.prefix(maxLength - 1)) + "…"
    }
    return single.isEmpty ? "Message" : single
  }
}

/// Resolves dispatched agents on a Supervisor message (using explicit `dispatchedAgents`,
/// plus fallback extraction from `tools` / text for older hub messages) and joins live
/// status against `fleet.threads`.
enum SupervisorDispatchedAgentResolver {
  private static let threadKeyRegex: NSRegularExpression? = try? NSRegularExpression(
    pattern: #"\b((?:coding|paseo|codex|claude|conductor|antigravity|opencode):[A-Za-z0-9._:/-]+)"#,
    options: [.caseInsensitive]
  )

  static func indexThreads(_ threads: [FleetThread]) -> [String: FleetThread] {
    Dictionary(threads.map { ($0.key.lowercased(), $0) }, uniquingKeysWith: { first, _ in first })
  }

  static func resolve(
    for message: SyncedSupervisorMessage,
    threads: [FleetThread],
    threadsByKey: [String: FleetThread]? = nil,
    now: Date = Date()
  ) -> [ResolvedDispatchedAgent] {
    guard message.role != "user" else { return [] }
    var rawAgents: [SyncedDispatchedAgent] = message.dispatchedAgents ?? []
    var seenKeys = Set(rawAgents.map { $0.threadKey.lowercased() })

    // Fallback 1: extract canonical fleet thread keys mentioned in assistant text.
    // Fast-path: every canonical key contains ":", so skip regex scanning when absent.
    if let rx = threadKeyRegex, message.text.contains(":") {
      let ns = message.text as NSString
      let matches = rx.matches(in: message.text, range: NSRange(location: 0, length: ns.length))
      for m in matches where m.numberOfRanges > 1 {
        var key = ns.substring(with: m.range(at: 1))
        while let last = key.last, [".", ",", ";", ")", "]", "`", "'", "\""].contains(last) {
          key.removeLast()
        }
        let lower = key.lowercased()
        guard !lower.isEmpty, seenKeys.insert(lower).inserted else { continue }
        rawAgents.append(SyncedDispatchedAgent(threadKey: key))
      }
    }

    // Fallback 2: if an older hub message executed an agent handoff tool without
    // returning `dispatchedAgents` or printing the raw key, match named fleet threads.
    let didHandoff = (message.tools ?? []).contains { $0.isAgentHandoff && $0.ok && !$0.isWaitingApproval }
    if rawAgents.isEmpty && didHandoff {
      let loweredText = message.text.lowercased()
      for thread in threads {
        let candidateTitle = thread.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard candidateTitle.count >= 4 else { continue }
        if loweredText.contains(candidateTitle.lowercased()),
           seenKeys.insert(thread.key.lowercased()).inserted {
          rawAgents.append(SyncedDispatchedAgent(
            threadKey: thread.key,
            title: candidateTitle,
            project: thread.project ?? thread.workspace,
            host: thread.host,
            state: thread.state,
            at: thread.lastActivityAt
          ))
        }
      }
    }

    guard !rawAgents.isEmpty else { return [] }
    let lookup = threadsByKey ?? indexThreads(threads)

    return rawAgents.map { item in
      let live = lookup[item.threadKey.lowercased()]
      let title: String = {
        if let t = live?.name.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        if let t = item.title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        return item.threadKey
      }()
      let rawProject = live?.project ?? live?.workspace ?? item.project
      let normalizedProject: String? = {
        guard let rawProject else { return nil }
        let clean = SupervisorChannelGrouping.normalizeProject(explicit: rawProject, repo: live?.repo, workspace: live?.workspace, cwd: live?.cwd)
        return clean.lowercased() == "general" ? nil : clean
      }()
      let host = live?.host ?? item.host
      let rawState = live?.state ?? item.state
      let status = classifyStatus(rawState)
      let ageISO = live?.lastActivityAt ?? item.at ?? message.at
      let ageText = ageISO.flatMap(FleetWatching.parseDate).map { compactAge(from: $0, now: now) }
      return ResolvedDispatchedAgent(
        threadKey: live?.key ?? item.threadKey,
        title: title,
        project: normalizedProject,
        host: host,
        status: status,
        ageText: ageText
      )
    }
  }

  static func classifyStatus(_ rawState: String?) -> DispatchedAgentLiveStatus {
    let s = (rawState ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if ["running", "initializing", "working", "active", "starting", "in_progress"].contains(s) {
      return .running
    }
    if ["needs-human", "ready-needs-human", "waiting", "waiting-human", "approval", "needs_you"].contains(s) {
      return .needsYou
    }
    if ["failed", "error", "crashed", "errored"].contains(s) {
      return .failed
    }
    return .done
  }

  private static func compactAge(from date: Date, now: Date) -> String {
    let secs = max(0, Int(now.timeIntervalSince(date)))
    if secs < 60 { return "now" }
    if secs < 3600 { return "\(secs / 60)m" }
    if secs < 86400 { return "\(secs / 3600)h" }
    return "\(secs / 86400)d"
  }
}

/// One unresponded `"yes NN"` approval prompt still open in the Supervisor transcript.
struct PendingChatApproval: Identifiable, Equatable, Sendable {
  let code: String
  let label: String?
  let messageId: String

  var id: String { "\(messageId):\(code)" }

  var approveTitle: String {
    ApprovalCodePromptItem(code: code, label: label).approveTitle
  }

  var promptItem: ApprovalCodePromptItem {
    ApprovalCodePromptItem(code: code, label: label)
  }
}

/// An agent dispatched from the Supervisor transcript and its latest dispatch.
struct WorkingChatAgentEntry: Identifiable, Equatable, Sendable {
  let agent: ResolvedDispatchedAgent
  let messageId: String

  var id: String { agent.threadKey }
}

/// Snapshot powering the sticky 1-line Chat Pulse bar above the Supervisor composer.
struct SupervisorChatPulseSnapshot: Equatable, Sendable {
  let pendingApprovals: [PendingChatApproval]
  let workingAgents: [WorkingChatAgentEntry]
  var dispatchedAgents: [WorkingChatAgentEntry] = []

  var isEmpty: Bool {
    pendingApprovals.isEmpty && dispatchedAgents.isEmpty && workingAgents.isEmpty
  }
}

/// Pure calculator for the Chat Pulse bar:
/// - Tracks all unresponded `"yes NN"` approval prompts across the transcript,
///   clearing codes answered by later owner messages (`yes 12`, `no 12`, `yes 12, 14`,
///   `approve all`, `cancel all`, etc.).
/// - Aggregates all agents dispatched from this chat that are currently running or waiting.
enum SupervisorChatPulseCalculator {
  private static let bulkClearRegex: NSRegularExpression? = try? NSRegularExpression(
    pattern: #"(?i)\b(?:approve|yes|confirm|cancel|no|deny)\s+all\b"#
  )
  private static let codeGroupRegex: NSRegularExpression? = try? NSRegularExpression(
    pattern: #"(?i)\b(?:yes|y|approve|approved|confirm|ok|no|n|cancel|deny|skip)\s+(\d{2,3}(?:\s*(?:,|and|&|\s)\s*\d{2,3})*)"#
  )
  private static let digitsRegex: NSRegularExpression? = try? NSRegularExpression(
    pattern: #"\b(\d{2,3})\b"#
  )

  static func messageScrollAnchorID(for messageId: String) -> String {
    "supervisor-msg-\(messageId)"
  }

  static func shouldClearSearchForJump(searchQuery: String, message: SyncedSupervisorMessage?) -> Bool {
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    guard let message else { return true }
    let needle = trimmed.lowercased()
    if message.text.lowercased().contains(needle) { return false }
    if let source = message.sourceName, source.lowercased().contains(needle) { return false }
    return true
  }

  /// O(1) cache key for Chat Pulse invalidation so SwiftUI body passes during
  /// typing, hovering, or scrolling skip recomputing regexes across hundreds of
  /// messages and threads unless transcript or fleet state actually changed.
  static func cacheKey(
    messages: [SyncedSupervisorMessage],
    threads: [FleetThread],
    fleetRevision: UInt64 = 0,
    lastFetchedAt: Date? = nil
  ) -> String {
    let firstMsgID = messages.first?.id ?? ""
    let lastMsg = messages.last
    let lastMsgID = lastMsg?.id ?? ""
    let lastMsgBytes = lastMsg?.text.utf8.count ?? 0
    let lastMsgDispatched = lastMsg?.dispatchedAgents?.count ?? 0
    let firstThread = threads.first
    let lastThread = threads.last
    let fetchedStamp = lastFetchedAt?.timeIntervalSinceReferenceDate ?? 0
    return "\(messages.count):\(firstMsgID):\(lastMsgID):\(lastMsgBytes):\(lastMsgDispatched)|\(threads.count):\(firstThread?.key ?? ""):\(firstThread?.state ?? ""):\(lastThread?.key ?? ""):\(lastThread?.state ?? ""):\(fleetRevision):\(fetchedStamp)"
  }

  static func compute(
    messages: [SyncedSupervisorMessage],
    threads: [FleetThread],
    now: Date = Date()
  ) -> SupervisorChatPulseSnapshot {
    let pendingApprovals = unrespondedApprovals(in: messages)
    let threadsByKey = SupervisorDispatchedAgentResolver.indexThreads(threads)

    // Keep the latest dispatch for each thread, including completed agents.
    var latestByKey: [String: WorkingChatAgentEntry] = [:]
    var order: [String] = []
    for msg in messages where msg.role != "user" {
      let resolved = SupervisorDispatchedAgentResolver.resolve(
        for: msg,
        threads: threads,
        threadsByKey: threadsByKey,
        now: now
      )
      for agent in resolved {
        let lower = agent.threadKey.lowercased()
        if latestByKey[lower] == nil {
          order.append(lower)
        }
        latestByKey[lower] = WorkingChatAgentEntry(agent: agent, messageId: msg.id)
      }
    }
    let agents = order.compactMap { latestByKey[$0] }
    let workingAgents = agents.filter { $0.agent.status.isWorking }
    let inactiveAgents = agents.reversed().filter { !$0.agent.status.isWorking }
    return SupervisorChatPulseSnapshot(pendingApprovals: pendingApprovals, workingAgents: workingAgents,
                                       dispatchedAgents: workingAgents + inactiveAgents)
  }

  static func unrespondedApprovals(in messages: [SyncedSupervisorMessage]) -> [PendingChatApproval] {
    var openOrder: [String] = []
    var openByCode: [String: PendingChatApproval] = [:]

    for msg in messages {
      if msg.role == "user" {
        let text = msg.text
        let ns = text as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        if let bulkRx = bulkClearRegex,
           bulkRx.firstMatch(in: text, range: fullRange) != nil {
          openOrder.removeAll()
          openByCode.removeAll()
          continue
        }
        if let groupRx = codeGroupRegex, let numRx = digitsRegex {
          let groups = groupRx.matches(in: text, range: fullRange)
          for match in groups where match.numberOfRanges > 1 {
            let groupStr = ns.substring(with: match.range(at: 1))
            let gns = groupStr as NSString
            let nums = numRx.matches(in: groupStr, range: NSRange(location: 0, length: gns.length))
            for n in nums where n.numberOfRanges > 1 {
              let code = gns.substring(with: n.range(at: 1))
              openByCode.removeValue(forKey: code)
              openOrder.removeAll { $0 == code }
            }
          }
        }
      } else {
        let extracted = ApprovalCodeParser.extractAll(from: msg.text)
        for item in extracted {
          if openByCode[item.code] == nil {
            openOrder.append(item.code)
          }
          openByCode[item.code] = PendingChatApproval(
            code: item.code,
            label: item.label,
            messageId: msg.id
          )
        }
      }
    }

    return openOrder.compactMap { openByCode[$0] }
  }
}

/// Pure single-entry memoizer for `SupervisorChatPulseCalculator.compute` keyed by
/// `SupervisorChatPulseCalculator.cacheKey`.
final class SupervisorChatPulseCache {
  private(set) var lastKey: String?
  private(set) var lastSnapshot = SupervisorChatPulseSnapshot(pendingApprovals: [], workingAgents: [])
  private(set) var computeCount = 0

  func snapshot(
    messages: [SyncedSupervisorMessage],
    threads: [FleetThread],
    fleetRevision: UInt64 = 0,
    lastFetchedAt: Date? = nil,
    now: Date = Date()
  ) -> SupervisorChatPulseSnapshot {
    let key = SupervisorChatPulseCalculator.cacheKey(
      messages: messages,
      threads: threads,
      fleetRevision: fleetRevision,
      lastFetchedAt: lastFetchedAt
    )
    if key == lastKey {
      return lastSnapshot
    }
    let computed = SupervisorChatPulseCalculator.compute(messages: messages, threads: threads, now: now)
    lastKey = key
    lastSnapshot = computed
    computeCount += 1
    return computed
  }
}

/// Pure idle-gating predicates preventing 1 Hz `TimelineView` wakeups when no live turn
/// or parallel worker is active.
enum SupervisorTimelineGating {
  static func shouldTickTurnStatus(isSending: Bool, turnStatusActive: Bool) -> Bool {
    isSending || turnStatusActive
  }

  static func shouldTickQueueWaitingBehind(hasWaitingBehind: Bool) -> Bool {
    hasWaitingBehind
  }

  static func shouldTickParallelLanes(parallelCount: Int) -> Bool {
    parallelCount > 0
  }
}

struct MacModelOption: Identifiable, Equatable, Sendable {
  let id: String
  let label: String

  static let curatedOpenAI: [MacModelOption] = [
    MacModelOption(id: "gpt-6.3-astra", label: "GPT-6.3 Astra"),
    MacModelOption(id: "gpt-6.2-sol", label: "GPT-6.2 Sol"),
    MacModelOption(id: "gpt-6.1-sol", label: "GPT-6.1 Sol"),
    MacModelOption(id: "gpt-6-luna", label: "GPT-6 Luna"),
    MacModelOption(id: "gpt-6.1-terra", label: "GPT-6.1 Terra")
  ]

  static let curatedClaude: [MacModelOption] = [
    MacModelOption(id: "claude-opus-5-6", label: "Claude Opus 5.6"),
    MacModelOption(id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6"),
    MacModelOption(id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5"),
    MacModelOption(id: "claude-opus-5-5", label: "Claude Opus 5.5")
  ]

  static func displayName(for modelId: String?) -> String {
    guard let id = modelId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else {
      return "Model"
    }
    return curatedOpenAI.first(where: { $0.id == id })?.label
      ?? curatedClaude.first(where: { $0.id == id })?.label
      ?? humanReadableCatalogID(id)
  }

  /// Keep newly advertised load-balancer IDs readable without maintaining a
  /// client-side list for every model release (for example, gpt-6.3-astra).
  private static func humanReadableCatalogID(_ id: String) -> String {
    let parts = id.replacingOccurrences(of: "_", with: "-")
      .split(separator: "-")
      .map(String.init)
    guard let first = parts.first?.lowercased(), parts.count > 1 else { return id }
    if first == "gpt" {
      let numeric = parts.dropFirst().prefix(while: { token in
        !token.isEmpty && token.split(separator: ".").allSatisfy { $0.allSatisfy({ $0.isNumber }) }
      })
      let version = numeric.joined(separator: ".")
      let variant = parts.dropFirst(1 + numeric.count).joined(separator: " ").capitalized
      return variant.isEmpty ? "GPT-\(version)" : "GPT-\(version) \(variant)"
    }
    if first == "claude" {
      let words = parts.dropFirst().map { token in
        if !token.isEmpty && token.split(separator: ".").allSatisfy({ $0.allSatisfy({ $0.isNumber }) }) { return token }
        return token.capitalized
      }
      return (["Claude"] + words).joined(separator: " ")
    }
    return parts.map { $0.capitalized }.joined(separator: " ")
  }
}

struct CLIModelChoice: Decodable, Equatable, Identifiable, Sendable {
  let id: String
  let label: String
}

private struct ModelSettingsResponse: Decodable {
  struct Active: Decodable {
    let provider: String?
    let model: String?
    let fallbacks: [String]?
    let configured: Bool?
  }
  struct KeyProvider: Decodable {
    let source: String?
    let issue: String?
    let models: [String]?
    let configured: Bool
    let model: String?
  }
  struct CliProvider: Decodable {
    let available: Bool
    let installed: Bool?
    let signedIn: Bool?
    let model: String?
    let models: [CLIModelChoice]?
  }
  struct ChatGPTProvider: Decodable {
    let signedIn: Bool
    let email: String?
  }
  struct LocalProvider: Decodable {
    let configured: Bool?
    let model: String?
    let baseUrl: String?
  }
  struct OnDeviceProvider: Decodable {
    let available: Bool?
    let connected: Bool?
  }
  struct Providers: Decodable {
    let anthropic: KeyProvider?
    let openai: KeyProvider?
    let chatgpt: ChatGPTProvider?
    let claudeCli: CliProvider?
    let codexCli: CliProvider?
    let antigravityCli: CliProvider?
    let local: LocalProvider?
    let onDevice: OnDeviceProvider?
  }
  let preference: String?
  let onboardingPending: Bool?
  let active: Active?
  let providers: Providers?
}

private struct SupervisorStreamStatus: Decodable {
  let stage: String?
  let tool: String?
  let hop: Int?
}

private struct SupervisorStreamDelta: Decodable {
  let text: String
  let reset: Bool?
}

private struct SupervisorStreamFailure: Decodable {
  let error: String?
  let code: String?
}

/// The reply was stopped by Send Now (the owner's own interrupt). Not an
/// error to show: main stored a "Stopped" line in the thread.
private struct SupervisorReplyInterrupted: Error {}

private struct SupervisorInterruptAnswer: Decodable {
  let status: String?
  let tool: String?
}

struct MacTaskLease: Decodable, Equatable, Sendable {
  let claimedAt: String?
  let expiresAt: String?
  let attempts: Int?
}

struct MacTaskSourceMeta: Decodable, Equatable, Sendable {
  let threadKey: String?
  let project: String?
  let subchannel: String?
  let actor: String?
  let blockedReason: String?
  let agentLease: MacTaskLease?

  private enum CodingKeys: String, CodingKey {
    case threadKey, project, subchannel, actor, blockedReason, agentLease
  }

  init(threadKey: String? = nil, project: String? = nil, subchannel: String? = nil,
       actor: String? = nil, blockedReason: String? = nil, agentLease: MacTaskLease? = nil) {
    self.threadKey = threadKey
    self.project = project
    self.subchannel = subchannel
    self.actor = actor
    self.blockedReason = blockedReason
    self.agentLease = agentLease
  }

  init(from decoder: Decoder) throws {
    let c = try? decoder.container(keyedBy: CodingKeys.self)
    threadKey = (try? c?.decodeIfPresent(String.self, forKey: .threadKey)) ?? nil
    project = (try? c?.decodeIfPresent(String.self, forKey: .project)) ?? nil
    subchannel = (try? c?.decodeIfPresent(String.self, forKey: .subchannel)) ?? nil
    actor = (try? c?.decodeIfPresent(String.self, forKey: .actor)) ?? nil
    blockedReason = (try? c?.decodeIfPresent(String.self, forKey: .blockedReason)) ?? nil
    agentLease = (try? c?.decodeIfPresent(MacTaskLease.self, forKey: .agentLease)) ?? nil
  }
}

struct MacTaskItem: Identifiable, Decodable, Equatable, Sendable {
  let id: String
  let queue: String?
  let title: String
  let description: String?
  let status: String
  let priority: Int?
  let dueAt: String?
  let notes: String?
  let tags: [String]?
  let dependsOn: [String]?
  let sourceMeta: MacTaskSourceMeta?
  let updatedAt: String?
  let completedAt: String?
  let triageCategory: String?
  let triageReason: String?

  init(
    id: String,
    queue: String? = nil,
    title: String,
    description: String? = nil,
    status: String,
    priority: Int? = nil,
    dueAt: String? = nil,
    notes: String? = nil,
    tags: [String]? = nil,
    dependsOn: [String]? = nil,
    sourceMeta: MacTaskSourceMeta? = nil,
    updatedAt: String? = nil,
    completedAt: String? = nil,
    triageCategory: String? = nil,
    triageReason: String? = nil
  ) {
    self.id = id
    self.queue = queue
    self.title = title
    self.description = description
    self.status = status
    self.priority = priority
    self.dueAt = dueAt
    self.notes = notes
    self.tags = tags
    self.dependsOn = dependsOn
    self.sourceMeta = sourceMeta
    self.updatedAt = updatedAt
    self.completedAt = completedAt
    self.triageCategory = triageCategory
    self.triageReason = triageReason
  }
}

struct MacStaleAgentTasksCleanupPreview: Decodable, Equatable, Sendable {
  let count: Int
  let maxAgeDays: Int
  let tasks: [MacTaskItem]
}

struct MacClearAgentTasksResult: Decodable, Equatable, Sendable {
  let ok: Bool
  let clearedIds: [String]
  let skippedIds: [String]
  let clearedCount: Int
}

private struct SyncedHistoryResponse: Decodable {
  struct InFlight: Decodable {
    let requestId: String
    let stage: String?
    let startedAt: String?
    let runningSince: String?
    let updatedAt: String?
    let tool: String?

    var progress: HubTurnProgress {
      HubTurnProgress(requestId: requestId, stage: stage ?? "model",
                      queuedAt: HubTurnProgress.date(startedAt), runningSince: HubTurnProgress.date(runningSince),
                      updatedAt: HubTurnProgress.date(updatedAt), tool: tool)
    }
  }
  let messages: [SyncedSupervisorMessage]
  /// Cursor for loading the next older page via `?before=<id>&limit=50`.
  let nextBefore: String?
  /// The hub's queue for this conversation; nil from a hub without one.
  let queue: HubQueueSnapshot?
  /// Turns main is still running (nil from a main too old to say).
  let inFlight: [InFlight]?
}

private struct QueueEnvelope: Decodable {
  struct SendNow: Decodable { let status: String?; let tool: String? }
  let queue: HubQueueSnapshot?
  let sendNow: SendNow?
}
private struct QueueRefusalBody: Decodable { let error: String?; let message: String? }
private struct QueueSendNowAnswer: Decodable { let status: String?; let tool: String?; let queue: HubQueueSnapshot? }

/// The hub refused a queue change ("held", "conflict", "already_sent", ...).
struct HubQueueRefused: Error, Equatable {
  static let parallelHubOutdatedCode = "parallel_hub_outdated"
  static let parallelHubOutdatedMessage = "Hub needs v0.0.118+ for parallel lanes — update your main host"
  static let imageLimitHubOutdatedCode = "images_hub_outdated"
  static let imageLimitHubOutdatedMessage = "Connected OpenAGI server only accepts up to 4 images per message. Update your main host to v0.0.118+ or switch to an updated server (up to \(WorkspaceImageAttachment.maxAttachments) images supported)."

  let code: String
  let message: String?
  var displayMessage: String {
    if code == Self.parallelHubOutdatedCode {
      return message ?? Self.parallelHubOutdatedMessage
    }
    if code == Self.imageLimitHubOutdatedCode {
      return message ?? Self.imageLimitHubOutdatedMessage
    }
    return HubQueueRefusal.message(code: code, fallback: message)
  }

  static func isLegacyFourImageRejection(code: String?, message: String?) -> Bool {
    let text = "\(code ?? "") \(message ?? "")".lowercased()
    return text.contains("up to 4 image") || text.contains("at most 4 image")
  }
}

private struct TasksListResponse: Decodable {
  let tasks: [MacTaskItem]
}

struct QueuedSupervisorMessage: Identifiable, Equatable {
  let id: String
  var text: String
  var focusedCardId: String?
  var attachments: [WorkspaceImageAttachment]
}

/// What a queued Supervisor chat message carries besides its text.
struct SupervisorQueuedPayload: Equatable {
  var focusedCardId: String?
  var attachments: [WorkspaceImageAttachment]
  var replyToMessageId: String? = nil
  var threadRootId: String? = nil
  var inThreadOnly: Bool = false
  var replySpans: [ReplySpan] = []
}

typealias QueuedSupervisorTurn = QueuedTurn<SupervisorQueuedPayload>

struct MacBudgetStatus: Decodable, Equatable, Sendable {
  let today: String
  let dailyUsdLimit: Double
  let bonusUsdToday: Double?
  let effectiveLimitUsd: Double?
  let spentUsd: Double
  let remainingUsd: Double
  let exceeded: Bool?
  let calls: Int

  var effectiveLimit: Double {
    effectiveLimitUsd ?? (dailyUsdLimit + (bonusUsdToday ?? 0))
  }

  var isExceeded: Bool {
    exceeded ?? (spentUsd >= effectiveLimit)
  }
}

/// Keeps Mac Supervisor Quick Ask, Supervisor Workspace Window, Paseo, iPhone,
/// and Even G2 synced via `devices:supervisor:main` + `/tasks`.
@MainActor
final class SharedSupervisorClient: ObservableObject {
  static let shared = SharedSupervisorClient()

  @Published private(set) var messages: [SyncedSupervisorMessage] = [] {
    didSet {
      messagesRevision &+= 1
      cachedThreadIndex = SupervisorThreadIndex(messages: messages)
      cachedFeedMessages = messages.filter { $0.inThreadOnly != true && $0.threadDetail != true }
      cachedMessageIndexById = Dictionary(
        messages.enumerated().map { ($0.element.id, $0.offset) },
        uniquingKeysWith: { first, _ in first }
      )
    }
  }
  @Published private(set) var remoteThreadMessagesByRoot: [String: [SyncedSupervisorMessage]] = [:]
  @Published private(set) var loadingThreadRoots: Set<String> = []
  private(set) var messagesRevision: UInt64 = 0
  private(set) var cachedThreadIndex: SupervisorThreadIndex = SupervisorThreadIndex(messages: [])
  private(set) var cachedFeedMessages: [SyncedSupervisorMessage] = []
  private(set) var cachedMessageIndexById: [String: Int] = [:]
  var threadIndex: SupervisorThreadIndex { cachedThreadIndex }
  private var streamPendingText: String? = nil
  private var streamFlushTask: Task<Void, Never>? = nil
  @Published private(set) var hasMoreMessages = false
  @Published private(set) var loadingEarlierMessages = false
  private var messageFetchLimit = 30
  private var olderCursor: String? = nil
  private var hasLoadedOlderPages = false
  @Published private(set) var tasks: [MacTaskItem] = []
  @Published private(set) var allTasks: [MacTaskItem] = []
  @Published var draftReplySpans: [ReplySpan] = []
  private var cachedReplySpansSupport: Bool? = nil

  func supportsReplySpans() async -> Bool {
    if let cachedReplySpansSupport { return cachedReplySpansSupport }
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/mobile/capabilities"))
    req.httpMethod = "GET"
    req.timeoutInterval = 8
    authed(&req)
    guard let (data, resp) = try? await session.data(for: req),
          (resp as? HTTPURLResponse)?.statusCode == 200,
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return false
    }
    let supported = (obj["replySpans"] as? Bool) == true
    cachedReplySpansSupport = supported
    return supported
  }

  static func synthesizeReplySpanText(rawText: String, spans: [ReplySpan]) -> String {
    let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { return rawText }
    if !spans.isEmpty {
      let summary = spans.compactMap { s -> String? in
        let ans = s.answer?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !ans.isEmpty else { return nil }
        if let n = s.itemNumber { return "\(n): \(ans)" }
        return ans
      }.joined(separator: "; ")
      if !summary.isEmpty { return summary }
    }
    return rawText
  }

  func addReplySpan(_ span: ReplySpan) {
    if !draftReplySpans.contains(where: { $0.id == span.id }) {
      guard draftReplySpans.count < ReplySpan.maxSpansPerMessage else { return }
      draftReplySpans.append(span)
    }
  }

  func updateReplySpanAnswer(id: String, answer: String) {
    guard let idx = draftReplySpans.firstIndex(where: { $0.id == id }) else { return }
    draftReplySpans[idx].answer = String(answer.prefix(ReplySpan.maxAnswerLength))
  }

  func removeReplySpan(id: String) {
    draftReplySpans.removeAll { $0.id == id }
  }

  func removeLastReplySpan() {
    guard !draftReplySpans.isEmpty else { return }
    draftReplySpans.removeLast()
  }

  func clearReplySpans() {
    draftReplySpans = []
  }
  @Published private(set) var isSending = false
  /// Messages sent while a reply runs: one at a time, in order. Edit holds
  /// the queue at that item; Send Now interrupts the running reply and sends
  /// the item next (see SupervisorChannelsKit's QueuedTurnQueue).
  @Published private(set) var queue = QueuedTurnQueue<SupervisorQueuedPayload>() {
    didSet { savePendingIfChanged() }
  }
  /// Where the messages only this Mac has (not yet on the hub, or queued
  /// here for a main without a hub queue) are kept across a quit or a crash,
  /// and what was last written there.
  private let pendingStore: SupervisorPendingQueueStore
  private var savedPending: [SupervisorPendingMessage] = []
  /// The message whose /message request is out now. It left the queue when
  /// it was sent, but main has not answered yet: kept on disk (first) until
  /// that request ends, so a quit mid-send still has it. Its turn id makes a
  /// resend after relaunch attach to or replay the turn, never run it twice.
  private var sendingPending: SupervisorPendingMessage?
  /// The open queued-message editor's text. Saving never sends.
  @Published var queuedEditDraft = ""
  /// The turn id of the reply streaming now, when main was sent one.
  private(set) var runningRequestId: String? = nil
  /// A reply is streaming now (with or without a turn id main knows).
  private(set) var replyInFlight = false
  /// The hub keeps this conversation's queue (history came with one): the
  /// tray mirrors it -- every device's waiting messages, in the hub's order
  /// -- and Edit, Remove and Send Now are hub requests. Otherwise the queue
  /// stays on this Mac, as before.
  @Published private(set) var hubQueueAvailable = false {
    didSet { savePendingIfChanged() }
  }
  /// The primary message the hub runs now, when it came through the queue.
  @Published private(set) var hubRunning: HubQueueItem? = nil
  /// Additional queued messages currently executing in parallel background lanes.
  @Published private(set) var hubParallelRunning: [HubQueueItem] = []
  /// Request IDs currently requesting a manual parallel launch.
  @Published private(set) var parallelRequestingIds: Set<String> = []
  private var uploadTask: Task<Void, Never>?
  private var holdRenewal: Task<Void, Never>?
  /// The hub revision the open editor started from: Save sends this, so a
  /// stale draft is refused (conflict) instead of replacing another edit.
  private var editBaseRevision: Int?
  /// The upload on the wire now, and messages removed here meanwhile (the
  /// hub may have them, so they are removed there once it settles).
  private var uploadingRequestID: String?
  private var removeAfterUpload: Set<String> = []
  /// Uploads that failed offline are tried again on a bounded backoff, so a
  /// message never stays "not on main yet" after the connection returns.
  private var uploadRetry: Task<Void, Never>?
  private var uploadRetryDelay: UInt64 = 2
  /// Where the "while a reply is running" preference is kept (tray menu).
  private let preferences: UserDefaults

  var busySendBehavior: BusySendBehavior { BusySendBehavior.stored(in: preferences) }
  var isBusy: Bool { isSending || !queue.isEmpty || hubRunning != nil || !outstandingRequestIds.isEmpty }
  /// Turns main is still running whose reply stream this Mac lost (it
  /// keeps running on main without the stream). Queued messages wait here
  /// until main has finished them, so Send Now can still go first, and Send
  /// Now stops one of these rather than a later turn waiting behind it.
  private(set) var outstandingRequestIds: [String] = []
  /// When this Mac's stream of each outstanding turn dropped.
  private var streamLostAt: [String: Date] = [:]
  /// The turns main is running or holding for this conversation, from the
  /// newest history page: the per-turn status reads them whichever device
  /// sent the turn and whether or not this Mac is streaming it.
  @Published private(set) var hubTurns: [HubTurnProgress] = []
  @Published private var localRelayRefused = false
  /// Whether main answered the last history read.
  @Published private(set) var hubLink: HubLink = .reachable(lastSync: nil)
  private var turnPoll: Task<Void, Never>?
  private var outstandingPoll: Task<Void, Never>?
  private var sseRefreshTask: Task<Void, Never>?

  static let sseRefreshEventNames: Set<String> = ["brief_updated", "compiled_decision_updated"]

  func handleSSEEvent(_ event: String, data: String = "") {
    let normalized = event.trimmingCharacters(in: .whitespacesAndNewlines)
    guard Self.sseRefreshEventNames.contains(normalized) else { return }
    guard sseRefreshTask == nil else { return }
    sseRefreshTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 200_000_000)
      guard let self, !Task.isCancelled else { return }
      self.sseRefreshTask = nil
      await self.refreshMessages()
      if normalized == "brief_updated" {
        await self.refreshTasks()
      }
    }
  }
  /// The current stream got main's answer (a 2xx event stream): from then
  /// on a lost connection leaves the turn running on main.
  private var streamOpened = false
  @Published private(set) var streamingReplyText: String? = nil
  /// The assistant messages already shown when the current reply started,
  /// and the question it answers. A new assistant message right after that
  /// question is this reply, saved by the server and pulled in by a
  /// transcript sync before the stream ended.
  @Published private(set) var replyBaselineIds: Set<String> = []
  @Published private(set) var replyPromptText: String? = nil
  @Published private(set) var progressStage: String? = nil
  @Published private(set) var liveTurnSteps: [SupervisorLiveStep] = []
  @Published private(set) var activeModelId: String? = nil
  @Published private(set) var activeProvider: String? = nil
  @Published private(set) var modelFallbacks: [String]? = nil
  @Published private(set) var modelPreference: String = "auto"
  @Published private(set) var activeModelConfigured: Bool? = nil
  @Published private(set) var modelOnboardingPending: Bool? = nil
  @Published private(set) var catalogModels: [String: [String]] = [:]
  @Published private(set) var catalogSources: [String: String] = [:]
  @Published private(set) var catalogIssues: [String: String] = [:]
  @Published private(set) var antigravityModels: [CLIModelChoice] = []
  private var catalogCheckedAt: Date?
  private var readingCatalog = false
  @Published private(set) var claudeCliModels: [CLIModelChoice] = []
  @Published private(set) var codexCliModels: [CLIModelChoice] = []
  @Published private(set) var claudeCliAvailable = false
  @Published private(set) var claudeCliInstalled = false
  @Published private(set) var claudeCliModel: String? = nil
  @Published private(set) var codexCliAvailable = false
  @Published private(set) var codexCliInstalled = false
  @Published private(set) var codexCliModel: String? = nil
  @Published private(set) var chatgptSignedIn = false
  @Published private(set) var anthropicConfigured = false
  @Published private(set) var localConfigured = false
  @Published private(set) var localModel: String? = nil
  @Published private(set) var localModelBaseURL: String? = nil
  @Published private(set) var onDeviceAvailable = false
  @Published private(set) var onDeviceConnected = false
  @Published private(set) var isSwitchingModel = false
  @Published private(set) var reasoningEffort: String? = nil
  @Published private(set) var reasoningEffortOptions: [String] = ["low", "medium", "high", "xhigh"]
  @Published private(set) var reasoningEffortSupported: Bool = true
  @Published private(set) var reasoningEffortUnavailableReason: String? = nil
  @Published private(set) var isUpdatingReasoningEffort = false
  @Published private(set) var budgetStatus: MacBudgetStatus? = nil
  @Published private(set) var isUpdatingBudget = false
  private var lastBudgetRefreshAt: Date? = nil
  @Published private(set) var lastError: String? = nil

  var usesCodexPlan: Bool {
    activeProvider == "codex-cli" || activeProvider == "chatgpt"
  }

  var activeModelLabel: String {
    let base = MacModelOption.displayName(for: activeModelId)
    switch activeProvider {
    case "claude-cli":
      return activeModelId == nil || activeModelId == "default" ? "Claude Code CLI · Default" : "Claude CLI · \(base)"
    case "codex-cli":
      guard codexCliAvailable else { return "Codex · Sign in on hub" }
      return activeModelId == nil || activeModelId == "auto" ? "Codex plan · Default" : "Codex plan · \(base)"
    case "openai":
      return "OpenAI API · \(base)"
    case "anthropic":
      return "Claude API · \(base)"
    case "chatgpt":
      return activeModelId == nil ? "ChatGPT Plan" : "ChatGPT · \(base)"
    case "local":
      return activeModelId == nil ? "Local Model" : "Local · \(base)"
    case "on-device":
      return "Apple Intelligence"
    default:
      return base
    }
  }

  private struct UnsupportedFieldsError: Error {}

  func clearError() {
    lastError = nil
  }

  // MARK: - Queued messages

  var queuedMessages: [QueuedSupervisorTurn] { queue.items }

  nonisolated static func newRequestId() -> String { "mac-" + UUID().uuidString.lowercased() }

  private func isOnHub(_ item: QueuedSupervisorTurn?) -> Bool {
    hubQueueAvailable && item != nil && item?.origin?.pendingUpload != true
  }

  func removeQueued(id: UUID) {
    guard let item = queue.item(id) else { return }
    // On the wire now, or sent before without an answer: the hub may have
    // it, so it is removed there too (removeAfterUploads), never only here
    // where the hub would still run it.
    if hubQueueAvailable, item.requestID == uploadingRequestID || item.origin?.uploadAttempted == true {
      removeAfterUpload.insert(item.requestID)
      queue.remove(id)
      if queue.editingID == nil { queuedEditDraft = "" }
      uploadPending()
      return
    }
    if isOnHub(item) {
      let revision = item.origin?.revision
      queue.remove(id)
      if queue.editingID == nil { queuedEditDraft = "" }
      Task {
        do {
          let data = try await queueCall("/conversations/supervisor/queue/\(item.requestID)", method: "DELETE",
                                         query: revision.map { "baseRevision=\($0)" })
          applyHubQueue((try? JSONDecoder().decode(QueueEnvelope.self, from: data))?.queue)
        } catch {
          await refreshMessages()
          noteQueueError(item.requestID, error, fallback: "Couldn't reach main, so it is still queued.")
        }
      }
      return
    }
    guard queue.remove(id) != nil else { return }
    if queue.editingID == nil { queuedEditDraft = "" }
    drainIfIdle()
  }

  /// Opens the inline editor; the queue waits at this item until Save or
  /// Cancel, so the old text is never sent and nothing jumps ahead. On a hub
  /// queue the item is held for this Mac meanwhile, for every device.
  @discardableResult
  func beginEditingQueued(id: UUID) -> Bool {
    // Not while its upload is on the wire, nor after one that got no answer:
    // the hub may already have it (and run it) without a hold. Asking again
    // settles that; once the hub confirms it, Edit holds it there.
    if hubQueueAvailable, let item = queue.item(id), item.origin?.pendingUpload == true, item.origin?.uploadAttempted == true {
      uploadPending()
      return false
    }
    guard let item = queue.item(id), item.origin?.heldBy == nil, item.requestID != uploadingRequestID,
          let text = queue.beginEditing(id) else { return false }
    queue.setOrigin(id) { $0.error = nil }
    queuedEditDraft = text
    editBaseRevision = item.origin?.revision
    if isOnHub(item) { holdWhileEditing(item) }
    return true
  }

  private func holdWhileEditing(_ item: QueuedSupervisorTurn) {
    holdRenewal?.cancel()
    holdRenewal = Task { [weak self] in
      while !Task.isCancelled {
        guard let self, self.queue.editingID == item.id else { return }
        do {
          let data = try await self.queueCall("/conversations/supervisor/queue/\(item.requestID)", method: "PATCH", body: ["hold": true])
          self.applyHubQueue((try? JSONDecoder().decode(QueueEnvelope.self, from: data))?.queue)
        } catch let refused as HubQueueRefused {
          if self.queue.editingID == item.id {
            self.queue.cancelEdit()
            self.queuedEditDraft = ""
          }
          self.queue.setOrigin(item.id) { $0.error = refused.displayMessage }
          return
        } catch {
          // Offline: keep editing; Save says if it can't reach main.
        }
        try? await Task.sleep(nanoseconds: 45_000_000_000)
      }
    }
  }

  /// Saves in place (same position, same turn id). Never sends by itself.
  @discardableResult
  func saveQueuedEdit() -> Bool {
    guard let id = queue.editingID, let item = queue.item(id) else { return false }
    var text = queuedEditDraft
    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !item.payload.attachments.isEmpty {
      text = "Please inspect the attached screenshot(s)."
    }
    let onHub = isOnHub(item)
    let revision = editBaseRevision ?? item.origin?.revision
    guard queue.saveEdit(id, text: text) else { return false }
    queuedEditDraft = ""
    editBaseRevision = nil
    holdRenewal?.cancel()
    if onHub {
      let saved = queue.item(id)?.text ?? text
      var body: [String: Any] = ["text": saved, "hold": false]
      if let revision { body["baseRevision"] = revision }
      Task {
        do {
          let data = try await queueCall("/conversations/supervisor/queue/\(item.requestID)", method: "PATCH", body: body)
          applyHubQueue((try? JSONDecoder().decode(QueueEnvelope.self, from: data))?.queue)
        } catch {
          await refreshMessages()
          noteQueueError(item.requestID, error, fallback: "Couldn't reach main, so your edit wasn't saved.")
        }
      }
    } else if item.origin?.pendingUpload == true {
      queue.setOrigin(id) { $0.error = nil }
      uploadPending()
    } else {
      drainIfIdle()
    }
    return true
  }

  func cancelQueuedEdit() {
    let item = queue.editingID.flatMap { queue.item($0) }
    queue.cancelEdit()
    queuedEditDraft = ""
    editBaseRevision = nil
    holdRenewal?.cancel()
    if isOnHub(item), let item {
      Task {
        let data = try? await queueCall("/conversations/supervisor/queue/\(item.requestID)", method: "PATCH", body: ["hold": false])
        applyHubQueue(data.flatMap { try? JSONDecoder().decode(QueueEnvelope.self, from: $0) }?.queue)
      }
    }
    // A message not yet on the hub waited for its editor; deliver it now.
    if hubQueueAvailable { uploadPending() }
    drainIfIdle()
  }

  /// The hub's queue as history or a queue request returned it. nil (an
  /// older hub) leaves this Mac's own queue alone.
  private func applyHubQueue(_ snapshot: HubQueueSnapshot?) {
    mirrorHub(snapshot)
    uploadPending()
  }

  private func mirrorHub(_ snapshot: HubQueueSnapshot?) {
    guard let snapshot else { return }
    // Older than what is shown (a slow refresh crossed a newer change).
    if let shown = queue.hubRevision, snapshot.revision < shown { return }
    if !hubQueueAvailable {
      for item in queue.items where item.origin == nil {
        queue.setOrigin(item.id) { $0.pendingUpload = true; $0.mine = true }
      }
      hubQueueAvailable = true
    }
    if hubRunning != snapshot.primaryRunning { hubRunning = snapshot.primaryRunning }
    if hubParallelRunning != snapshot.parallelRunning { hubParallelRunning = snapshot.parallelRunning }
    // Every waiting message keeps its controls here, including this Mac's
    // own streamed send that the hub queued behind another turn.
    queue.mirror(snapshot, payload: { _ in SupervisorQueuedPayload(focusedCardId: nil, attachments: []) }, skip: removeAfterUpload)
  }

  private func noteQueueError(_ requestID: String, _ error: Error, fallback: String) {
    guard let item = queue.item(requestID: requestID) else { return }
    let text = (error as? HubQueueRefused)?.displayMessage ?? fallback
    queue.setOrigin(item.id) { $0.error = text }
  }

  /// Sends messages the hub has not accepted yet, oldest first, each with
  /// its own turn id (a resend is the same message; the hub keeps one).
  private func uploadPending() {
    guard hubQueueAvailable, uploadTask == nil else { return }
    uploadTask = Task { [weak self] in
      await self?.removeAfterUploads()
      while let self, let next = self.queue.nextUpload {
        let spans = next.payload.replySpans
        let useStructured = spans.isEmpty ? false : await self.supportsReplySpans()
        let effectiveText = (!spans.isEmpty && !useStructured)
          ? ReplySpan.formatPlainTextFallback(spans: spans, trailingText: next.text)
          : next.text
        var body: [String: Any] = ["text": effectiveText, "requestId": next.requestID, "from": "mac-supervisor", "parallel": false]
        if useStructured,
           let encoded = try? JSONEncoder().encode(spans),
           let jsonArray = try? JSONSerialization.jsonObject(with: encoded) {
          body["replySpans"] = jsonArray
        }
        if let card = next.payload.focusedCardId, card.range(of: "^[A-Za-z0-9:_-]{1,120}$", options: .regularExpression) != nil {
          body["focusedCardId"] = card
        }
        if !next.payload.attachments.isEmpty { body["attachments"] = next.payload.attachments.map(\.agentHostPayload) }
        if let parent = next.payload.replyToMessageId { body["replyToMessageId"] = parent }
        if let root = next.payload.threadRootId { body["threadRootId"] = root }
        if next.payload.inThreadOnly { body["inThreadOnly"] = true }
        if next.origin?.sendNext == true { body["next"] = true }
        self.uploadingRequestID = next.requestID
        // An earlier try that got no answer stays uncertain until the hub
        // itself answers, whatever this try's failure.
        let earlierUncertain = next.origin?.uploadAttempted == true
        self.queue.setOrigin(next.id) { $0.uploadAttempted = true }
        var offline = false
        do {
          let data = try await self.queueCall("/conversations/supervisor/queue", method: "POST", body: body)
          let envelope = try? JSONDecoder().decode(QueueEnvelope.self, from: data)
          if next.origin?.sendNext == true {
            // What the hub confirmed; it ran at once when nothing was running.
            let outcome = envelope?.sendNow.map { TurnInterruptOutcome.fromServer(status: $0.status, tool: $0.tool) } ?? .nothingRunning
            self.queue.setSendNowOutcome(next.id, outcome)
          }
          // Checked against the newest snapshot shown, which may have
          // arrived (without it) while this answer was late.
          self.queue.acknowledgeUpload(next.id, revision: envelope?.queue?.revision)
          self.uploadingRequestID = nil
          self.mirrorHub(envelope?.queue)
          self.uploadRetryDelay = 2
        } catch let refused as HubQueueRefused where refused.code == "queue_full" {
          // Full for now, not refused: it stays next and is tried again.
          offline = true
          self.queue.setOrigin(next.id) { $0.uploadAttempted = false }
        } catch let refused as HubQueueRefused {
          self.queue.setOrigin(next.id) { $0.error = refused.displayMessage; $0.uploadAttempted = false }
        } catch {
          offline = true
          if HubUpload.neverSent(error), !earlierUncertain { self.queue.setOrigin(next.id) { $0.uploadAttempted = false } }
          // Not stopped: main was not reached. It is tried again.
          if next.origin?.sendNext == true { self.queue.setSendNowOutcome(next.id, .unreachable) }
        }
        self.uploadingRequestID = nil
        await self.removeAfterUploads()
        if offline {
          self.scheduleUploadRetry()
          break
        }
      }
      self?.uploadTask = nil
    }
  }

  private func scheduleUploadRetry() {
    guard uploadRetry == nil else { return }
    let delay = uploadRetryDelay
    uploadRetryDelay = min(uploadRetryDelay * 2, 60)
    uploadRetry = Task { [weak self] in
      try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
      guard let self else { return }
      self.uploadRetry = nil
      self.uploadPending()
    }
  }

  /// Removals made while their upload was on the wire: remove them on the
  /// hub too. Offline, they wait for the next try (scheduleUploadRetry).
  private func removeAfterUploads() async {
    for requestID in removeAfterUpload {
      do {
        let data = try await queueCall("/conversations/supervisor/queue/\(requestID)", method: "DELETE")
        removeAfterUpload.remove(requestID)
        mirrorHub((try? JSONDecoder().decode(QueueEnvelope.self, from: data))?.queue)
      } catch is HubQueueRefused {
        removeAfterUpload.remove(requestID)
      } catch {
        scheduleUploadRetry()
        return
      }
    }
  }

  /// Classifies a non-2xx queue HTTP response into a `HubQueueRefused` error.
  /// Crucially distinguishes a pre-v0.0.118 hub returning generic 404 on
  /// `/run-parallel` from a real `queue_item_not_found` 404.
  nonisolated static func queueRefusal(path: String, status: Int, data: Data) -> HubQueueRefused? {
    if [400, 409, 413, 429].contains(status) {
      let refusal = try? JSONDecoder().decode(QueueRefusalBody.self, from: data)
      if HubQueueRefused.isLegacyFourImageRejection(code: refusal?.error, message: refusal?.message) {
        return HubQueueRefused(
          code: HubQueueRefused.imageLimitHubOutdatedCode,
          message: HubQueueRefused.imageLimitHubOutdatedMessage
        )
      }
      if status == 413 {
        let fallback = refusal?.message ?? "Attached images exceed this server's upload limit. If you attached more than 4 images, update your main host to v0.0.118+ or switch to an updated server."
        return HubQueueRefused(code: refusal?.error ?? "payload_too_large", message: fallback)
      }
      return HubQueueRefused(code: refusal?.error ?? "status_\(status)", message: refusal?.message)
    }
    if status == 404 {
      let refusal = try? JSONDecoder().decode(QueueRefusalBody.self, from: data)
      let rawBody = String(data: data, encoding: .utf8) ?? ""
      let isMissingQueueItem = refusal?.error == "queue_item_not_found"
        || rawBody.localizedCaseInsensitiveContains("queue_item_not_found")
      if path.hasSuffix("/run-parallel") {
        if isMissingQueueItem {
          return HubQueueRefused(code: "already_sent", message: refusal?.message)
        }
        return HubQueueRefused(
          code: HubQueueRefused.parallelHubOutdatedCode,
          message: HubQueueRefused.parallelHubOutdatedMessage
        )
      }
      if isMissingQueueItem {
        return HubQueueRefused(code: "already_sent", message: refusal?.message)
      }
    }
    return nil
  }

  /// Surfaces a clear actionable error when an older Hub (e.g. pre-v0.0.118)
  /// rejects >4 images or oversized image batches on `/message`.
  nonisolated static func attachmentRejectionError(status: Int, data: Data, hasAttachments: Bool) -> Error? {
    guard hasAttachments, status == 400 || status == 413 else { return nil }
    let refusal = try? JSONDecoder().decode(QueueRefusalBody.self, from: data)
    let rawMessage = refusal?.message ?? AppState.extractErrorMessage(data)
    if HubQueueRefused.isLegacyFourImageRejection(code: refusal?.error, message: rawMessage) {
      return NSError(domain: "OpenAGI", code: status, userInfo: [
        NSLocalizedDescriptionKey: HubQueueRefused.imageLimitHubOutdatedMessage
      ])
    }
    if status == 413 {
      let detail = rawMessage.isEmpty
        ? "Attached images exceed this server's upload limit. If you attached more than 4 images, update your main host to v0.0.118+ or switch to an updated server."
        : rawMessage
      return NSError(domain: "OpenAGI", code: status, userInfo: [
        NSLocalizedDescriptionKey: detail
      ])
    }
    return nil
  }

  func fetchStaleAgentTasksCleanup(maxAgeDays: Int = 7) async -> MacStaleAgentTasksCleanupPreview? {
    let clamped = max(1, min(365, maxAgeDays))
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/tasks/agent-cleanup?maxAgeDays=\(clamped)"))
    req.httpMethod = "GET"
    req.timeoutInterval = 12
    authed(&req)
    guard let (data, resp) = try? await session.data(for: req),
          (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
    return try? JSONDecoder().decode(MacStaleAgentTasksCleanupPreview.self, from: data)
  }

  func clearAgentTasks(ids: [String], reason: String = "owner_cleanup_review") async -> MacClearAgentTasksResult? {
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/tasks/agent-cleanup"))
    req.httpMethod = "POST"
    req.timeoutInterval = 20
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    authed(&req)
    let body: [String: Any] = ["confirmed": true, "ids": ids, "reason": reason]
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    guard let (data, resp) = try? await session.data(for: req),
          (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
    return try? JSONDecoder().decode(MacClearAgentTasksResult.self, from: data)
  }

  /// One hub queue request. A refusal is a HubQueueRefused with the hub's
  /// own code, never a generic failure.
  private func queueCall(_ path: String, method: String, body: [String: Any]? = nil, query: String? = nil) async throws -> Data {
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: query.map { "\(path)?\($0)" } ?? path))
    req.httpMethod = method
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    req.timeoutInterval = 20
    authed(&req)
    let (data, response) = try await session.data(for: req)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if let refused = Self.queueRefusal(path: path, status: status, data: data) {
      throw refused
    }
    try AppState.ensureOK(response, data)
    return data
  }

  func canSendQueuedNow(id: UUID) -> Bool {
    guard let item = queue.item(id) else { return false }
    if hubQueueAvailable && (item.origin?.pendingUpload == true || item.origin?.heldBy != nil) { return false }
    return queue.canSendNow(id)
  }

  func canRunQueuedInParallel(id: UUID) -> Bool {
    guard hubQueueAvailable, let item = queue.item(id), queue.editingID != id else { return false }
    if item.origin?.pendingUpload == true || item.origin?.heldBy != nil { return false }
    return !parallelRequestingIds.contains(item.requestID)
  }

  /// Launches a queued message immediately in a parallel Supervisor lane without
  /// interrupting the currently running primary turn.
  func runQueuedInParallel(id: UUID) async {
    guard let item = queue.item(id), isOnHub(item), canRunQueuedInParallel(id: id) else { return }
    parallelRequestingIds.insert(item.requestID)
    defer { parallelRequestingIds.remove(item.requestID) }
    do {
      let data = try await queueCall("/conversations/supervisor/queue/\(item.requestID)/run-parallel", method: "POST")
      let envelope = try? JSONDecoder().decode(QueueEnvelope.self, from: data)
      applyHubQueue(envelope?.queue)
      await refreshMessages()
    } catch let refused as HubQueueRefused {
      queue.setOrigin(id) { $0.error = refused.displayMessage }
      await refreshMessages()
    } catch {
      queue.setOrigin(id) { $0.error = "Couldn't start parallel lane right now." }
    }
  }

  /// Launches every eligible queued message in parallel lanes without
  /// interrupting the currently running primary turn.
  func runAllQueuedInParallel() async {
    let eligible = queuedMessages.filter { canRunQueuedInParallel(id: $0.id) }.map(\.id)
    for id in eligible {
      await runQueuedInParallel(id: id)
    }
  }

  /// Stops one individual parallel lane without disturbing the primary turn.
  func stopParallelTurn(requestId: String) async {
    _ = await interruptReply(requestId: requestId)
    await refreshMessages()
  }

  /// Live stage/tool summary for a specific running turn (used by parallel lane cards).
  func progressLine(for requestId: String, now: Date = Date()) -> String {
    guard let turn = hubTurns.first(where: { $0.requestId == requestId }) else {
      return "Working in parallel…"
    }
    let elapsed: String = {
      guard let since = turn.runningSince ?? turn.queuedAt else { return "" }
      let secs = max(0, Int(now.timeIntervalSince(since)))
      if secs < 60 { return "\(secs)s" }
      return "\(secs / 60)m \(secs % 60)s"
    }()
    let action: String = {
      if let tool = turn.tool, !tool.isEmpty {
        return "Using \(tool.replacingOccurrences(of: "_", with: " "))"
      }
      switch turn.stage {
      case "routing", "accepted", "queued": return "Starting"
      case "thinking": return "Thinking"
      case "tool": return "Running tool"
      case "saving": return "Saving reply"
      default: return "Working"
      }
    }()
    return elapsed.isEmpty ? action : "\(action) · \(elapsed)"
  }

  /// Moves the item to the front and asks main to stop the running reply.
  /// It goes next whatever main answers; its row shows what main confirmed.
  func sendQueuedNow(id: UUID) async {
    if let item = queue.item(id), isOnHub(item) {
      // The hub moves it first and stops whatever runs now, on any device.
      guard canSendQueuedNow(id: id), queue.beginHubSendNow(id) else { return }
      do {
        let data = try await queueCall("/conversations/supervisor/queue/\(item.requestID)/send-now", method: "POST")
        let answer = try JSONDecoder().decode(QueueSendNowAnswer.self, from: data)
        queue.applyInterrupt(id, outcome: TurnInterruptOutcome.fromServer(status: answer.status, tool: answer.tool))
        applyHubQueue(answer.queue)
      } catch let refused as HubQueueRefused {
        queue.clearSendNow(id)
        queue.setOrigin(id) { $0.error = refused.displayMessage }
        await refreshMessages()
      } catch {
        queue.applyInterrupt(id, outcome: .unreachable)
      }
      return
    }
    // The turn main is actually running: one whose stream this Mac lost runs
    // ahead of anything sent after it, so it is the one to stop.
    let target = outstandingRequestIds.first ?? runningRequestId
    switch queue.beginSendNow(id, replyRunning: replyInFlight || !outstandingRequestIds.isEmpty, runningRequestID: target) {
    case .ignored, .cannotInterrupt:
      return
    case .sendNext:
      drainIfIdle()
    case .interrupt(let requestId):
      let outcome = await interruptReply(requestId: requestId)
      queue.applyInterrupt(id, outcome: outcome)
      // An outstanding turn that just stopped: learn it now, so the
      // correction goes at once instead of at the next poll.
      if !outstandingRequestIds.isEmpty { await refreshMessages() }
      drainIfIdle()
    }
  }

  /// `POST /conversations/supervisor/interrupt`. Never reports a stop main
  /// did not confirm: no answer is `.unreachable`; a main without the route
  /// (404/405) is `.unsupported`.
  private func interruptReply(requestId: String) async -> TurnInterruptOutcome {
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/conversations/supervisor/interrupt"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["requestId": requestId])
    req.timeoutInterval = 20
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      return Self.interruptOutcome(data: data, status: (response as? HTTPURLResponse)?.statusCode ?? 0)
    } catch {
      return .unreachable
    }
  }

  nonisolated static func interruptOutcome(data: Data, status: Int) -> TurnInterruptOutcome {
    if [404, 405].contains(status) { return .unsupported }
    guard (200..<300).contains(status),
          let answer = try? JSONDecoder().decode(SupervisorInterruptAnswer.self, from: data)
    else { return .unreachable }
    return TurnInterruptOutcome.fromServer(status: answer.status, tool: answer.tool)
  }

  /// Sends the queue when nothing is running: after an edit closes, a
  /// removal, or a Send Now with no reply in flight.
  private func drainIfIdle() {
    guard !hubQueueAvailable, !isSending, !queue.isEmpty, !queue.isWaitingOnEdit, outstandingRequestIds.isEmpty else { return }
    isSending = true
    Task {
      defer {
        isSending = false
        clearCoalescedStreamText()
        progressStage = nil
        liveTurnSteps = []
      }
      await drainQueue()
    }
  }

  private func drainQueue() async {
    // A turn main still runs without this Mac's stream: what waits here goes
    // when it has ended (settleOutstanding), not behind it on main.
    while !hubQueueAvailable, outstandingRequestIds.isEmpty, let next = queue.takeNext() {
      _ = await sendKeepingPending(next.text, focusedCardId: next.payload.focusedCardId,
                                   attachments: next.payload.attachments, requestId: next.requestID,
                                   replyToMessageId: next.payload.replyToMessageId,
                                   threadRootId: next.payload.threadRootId,
                                   inThreadOnly: next.payload.inThreadOnly)
    }
  }

  /// Where requests go. The app uses the shared session, its daemon and its
  /// token; tests inject a stubbed session so nothing reaches a real daemon.
  private let session: URLSession
  private let baseURLOverride: URL?
  private let tokenOverride: String?
  private var baseURL: URL { baseURLOverride ?? AppState.shared.baseURL }

  /// Active Hub base URL + bearer token for loading authenticated `/api/media/...` visuals.
  var mediaAuthContext: HubMediaAuthContext {
    HubMediaAuthContext(
      baseURL: baseURL,
      bearerToken: tokenOverride ?? AppState.shared.authToken()
    )
  }

  private init() {
    session = .shared
    baseURLOverride = nil
    tokenOverride = nil
    preferences = .standard
    pendingStore = SupervisorPendingQueueStore(url: SupervisorPendingQueueStore.defaultURL)
    restorePending()
  }

  /// A separate client for tests: its own session, daemon URL, token and
  /// preferences, and its own pending-message file (none unless given).
  init(testSession: URLSession, baseURL: URL, token: String, preferences: UserDefaults = .standard,
       pendingQueueURL: URL? = nil) {
    session = testSession
    baseURLOverride = baseURL
    tokenOverride = token
    self.preferences = preferences
    pendingStore = SupervisorPendingQueueStore(url: pendingQueueURL)
    restorePending()
  }

  /// Messages typed before a quit that main never took go back in the
  /// queue with their turn ids. They go once history has said whether the
  /// hub keeps the queue (uploadPending) or not (drainIfIdle).
  private func restorePending() {
    let saved = pendingStore.load()
    guard !saved.isEmpty else { return }
    var restored = queue
    SupervisorPendingQueueStore.restore(saved, into: &restored)
    queue = restored
    savedPending = currentPending()
  }

  private func currentPending() -> [SupervisorPendingMessage] {
    var pending = SupervisorPendingQueueStore.pending(queue, hubQueueAvailable: hubQueueAvailable)
    if let sending = sendingPending, !pending.contains(where: { $0.requestId == sending.requestId }) {
      pending.insert(sending, at: 0)
    }
    return pending
  }

  private func savePendingIfChanged() {
    let pending = currentPending()
    guard pending != savedPending else { return }
    savedPending = pending
    pendingStore.save(pending)
  }

  /// Builds a `POST /message` payload restricted to fields allowlisted by
  /// `src/hosted-interface.js` (`requestNodeId` gate). Never include client-only
  /// fields like `metadata`, `channel`, or `agentId` here.
  nonisolated static func buildMessagePayload(
    text: String,
    focusedCardId: String? = nil,
    attachments: [WorkspaceImageAttachment] = [],
    includeThread: Bool = true,
    includeFocusedCard: Bool = true,
    parallel: Bool? = nil,
    replyToMessageId: String? = nil,
    threadRootId: String? = nil,
    inThreadOnly: Bool = false,
    includeReplyMeta: Bool = true,
    replySpans: [ReplySpan] = [],
    useStructuredReplySpans: Bool = true
  ) -> [String: Any] {
    let effectiveText = (!replySpans.isEmpty && !useStructuredReplySpans)
      ? ReplySpan.formatPlainTextFallback(spans: replySpans, trailingText: text)
      : text
    var payload: [String: Any] = [
      "text": effectiveText,
      "from": "mac-supervisor"
    ]
    if includeThread {
      payload["thread"] = "supervisor"
    }
    if let parallel {
      payload["parallel"] = parallel
    }
    if includeReplyMeta {
      if !replySpans.isEmpty && useStructuredReplySpans,
         let encoded = try? JSONEncoder().encode(replySpans),
         let jsonArray = try? JSONSerialization.jsonObject(with: encoded) {
        payload["replySpans"] = jsonArray
      }
      if let cleanReplyId = replyToMessageId?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanReplyId.isEmpty {
        payload["replyToMessageId"] = cleanReplyId
      }
      if let cleanRootId = threadRootId?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanRootId.isEmpty {
        payload["threadRootId"] = cleanRootId
      }
      if inThreadOnly {
        payload["inThreadOnly"] = true
      }
    }
    if includeFocusedCard,
       let rawCard = focusedCardId?.trimmingCharacters(in: .whitespacesAndNewlines),
       !rawCard.isEmpty,
       rawCard.range(of: "^[A-Za-z0-9:_-]{1,120}$", options: .regularExpression) != nil {
      payload["focusedCardId"] = rawCard
    }
    if !attachments.isEmpty {
      payload["attachments"] = attachments.map(\.agentHostPayload)
    }
    return payload
  }

  func refreshAll() async {
    await withTaskGroup(of: Void.self) { group in
      group.addTask { await self.refreshMessages() }
      group.addTask { await self.refreshTasks() }
      group.addTask { await self.refreshModelSettings() }
      group.addTask { await self.refreshReasoningEffort() }
      group.addTask { await self.refreshBudget() }
    }
  }

  func fetchBudgetStatus(force: Bool = false) async {
    if !force, let last = lastBudgetRefreshAt, Date().timeIntervalSince(last) < 5 {
      return
    }
    await refreshBudget()
  }

  func refreshBudget() async {
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/budget"))
    authed(&req)
    req.timeoutInterval = 8
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      budgetStatus = try JSONDecoder().decode(MacBudgetStatus.self, from: data)
      lastBudgetRefreshAt = Date()
    } catch {
      // Non-fatal on older mains or while restarting.
    }
  }

  @discardableResult
  func updateBudget(dailyUsdLimit: Double? = nil, addUsdToday: Double? = nil, resetTodayBonus: Bool = false) async -> Bool {
    guard !isUpdatingBudget else { return false }
    isUpdatingBudget = true
    defer { isUpdatingBudget = false }
    var body: [String: Any] = [:]
    if let dailyUsdLimit { body["dailyUsdLimit"] = dailyUsdLimit }
    if let addUsdToday { body["addUsdToday"] = addUsdToday }
    if resetTodayBonus { body["resetTodayBonus"] = true }
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/budget"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    req.timeoutInterval = 15
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      budgetStatus = try JSONDecoder().decode(MacBudgetStatus.self, from: data)
      lastBudgetRefreshAt = Date()
      if let err = lastError, err.localizedCaseInsensitiveContains("daily budget") {
        lastError = nil
      }
      return true
    } catch {
      lastError = error.localizedDescription
      return false
    }
  }

  func refreshModelSettings(forceCatalog: Bool = false) async {
    guard !readingCatalog, !isSwitchingModel else { return }
    let discover = forceCatalog || (catalogCheckedAt.map { Date().timeIntervalSince($0) > 60 } ?? true)
    if discover { readingCatalog = true }
    defer { if discover { readingCatalog = false } }
    let origin = baseURL
    var req = URLRequest(url: AppState.buildURL(
      base: origin,
      path: discover ? "/settings/models?catalog=1" : "/settings/models"))
    authed(&req)
    req.timeoutInterval = 8
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      let decoded = try JSONDecoder().decode(ModelSettingsResponse.self, from: data)
      guard origin == baseURL, !isSwitchingModel else { return }
      if discover {
        catalogCheckedAt = Date()
        catalogModels = [:]
        catalogSources = [:]
        catalogIssues = [:]
        for (key, provider) in [("openai", decoded.providers?.openai), ("anthropic", decoded.providers?.anthropic)] {
          catalogModels[key] = provider?.models
          catalogSources[key] = provider?.source
          catalogIssues[key] = provider?.issue
        }
        antigravityModels = decoded.providers?.antigravityCli?.models ?? []
      }
      applyModelSettings(decoded, catalog: discover)
    } catch {
      // Non-fatal while daemon or main restarts.
    }
  }

  private func applyModelSettings(_ decoded: ModelSettingsResponse, catalog: Bool = false) {
    modelPreference = decoded.preference ?? "auto"
    activeProvider = decoded.active?.provider
    activeModelConfigured = decoded.active?.configured
    modelOnboardingPending = decoded.onboardingPending
    modelFallbacks = decoded.active?.fallbacks
    activeModelId = decoded.active?.model
    claudeCliAvailable = decoded.providers?.claudeCli?.available ?? false
    claudeCliInstalled = decoded.providers?.claudeCli?.installed ?? claudeCliAvailable
    claudeCliModel = decoded.providers?.claudeCli?.model
    if catalog || claudeCliModels.isEmpty { claudeCliModels = decoded.providers?.claudeCli?.models ?? [] }
    codexCliAvailable = decoded.providers?.codexCli?.available ?? false
    codexCliInstalled = decoded.providers?.codexCli?.installed ?? codexCliAvailable
    codexCliModel = decoded.providers?.codexCli?.model
    if catalog || codexCliModels.isEmpty { codexCliModels = decoded.providers?.codexCli?.models ?? [] }
    chatgptSignedIn = decoded.providers?.chatgpt?.signedIn ?? false
    anthropicConfigured = decoded.providers?.anthropic?.configured ?? false
    localConfigured = decoded.providers?.local?.configured ?? false
    localModel = decoded.providers?.local?.model
    localModelBaseURL = decoded.providers?.local?.baseUrl
    onDeviceAvailable = decoded.providers?.onDevice?.available ?? false
    onDeviceConnected = decoded.providers?.onDevice?.connected ?? false
  }

  func selectOpenAIModel(_ modelId: String) async {
    await selectModelPreference(preference: "openai", modelField: "openaiModel", modelId: modelId)
  }

  func selectModelPreference(preference: String, modelField: String? = nil, modelId: String? = nil) async {
    guard !isSwitchingModel else { return }
    isSwitchingModel = true
    defer { isSwitchingModel = false }
    var body: [String: Any] = ["preference": preference]
    if let modelField, let modelId {
      body[modelField] = modelId
      if let source = catalogSources[preference] { body["modelSource"] = source }
    }
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/settings/models"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    req.timeoutInterval = 15
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      let decoded = try JSONDecoder().decode(ModelSettingsResponse.self, from: data)
      applyModelSettings(decoded)
      guard preference == "auto" || activeProvider == preference else {
        lastError = "The hub couldn’t switch providers. Still using \(activeModelLabel)."
        return
      }
      if let modelId {
        let confirmed = preference == "codex-cli" ? codexCliModel
          : preference == "claude-cli" ? claudeCliModel : activeModelId
        guard confirmed == modelId else {
          lastError = "The hub didn’t confirm \(modelId). Still using \(activeModelLabel)."
          return
        }
      }
      lastError = nil
      await refreshReasoningEffort()
    } catch {
      lastError = error.localizedDescription
    }
  }

  private struct SupervisorReasoningEffortResponse: Decodable {
    let supported: Bool?
    let options: [String]?
    let effort: String?
    let sessionOverride: String?
    let effective: String?
    let configuredDefault: String?
    let unavailableReason: String?
    let reason: String?

    var resolvedEffort: String? {
      let candidates: [String?] = [effort, sessionOverride, effective, configuredDefault]
      for candidate in candidates {
        guard let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { continue }
        let lower = trimmed.lowercased()
        if lower == "provider default" || lower == "default" || lower == "none" { continue }
        return lower
      }
      return nil
    }
  }

  private nonisolated static let defaultReasoningEffortOptions: [String] = ["low", "medium", "high", "xhigh"]

  private nonisolated static func isLikelyReasoningCapable(modelId: String?, provider: String?) -> Bool {
    let m = (modelId ?? "").lowercased()
    let p = (provider ?? "").lowercased()
    if m.contains("gpt-5") || m.contains("gpt-6") || m.contains("o1") || m.contains("o3") || m.contains("o4") { return true }
    if m.contains("claude") || m.contains("opus") || m.contains("sonnet") { return true }
    if p == "openai" || p == "codex-cli" || p == "chatgpt" || p == "anthropic" || p == "claude-cli" || p.isEmpty { return true }
    return true
  }

  func refreshReasoningEffort() async {
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/conversations/supervisor/reasoning-effort"))
    authed(&req)
    req.timeoutInterval = 8
    do {
      let (data, response) = try await session.data(for: req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      if (200..<300).contains(code),
         let decoded = try? JSONDecoder().decode(SupervisorReasoningEffortResponse.self, from: data) {
        reasoningEffort = decoded.resolvedEffort
        if let opts = decoded.options, !opts.isEmpty {
          reasoningEffortOptions = opts
        } else {
          reasoningEffortOptions = Self.defaultReasoningEffortOptions
        }
        reasoningEffortSupported = decoded.supported ?? Self.isLikelyReasoningCapable(modelId: activeModelId, provider: activeProvider)
        reasoningEffortUnavailableReason = decoded.unavailableReason ?? decoded.reason
        return
      }
      if code == 404 || code == 405 {
        reasoningEffortOptions = Self.defaultReasoningEffortOptions
        reasoningEffortSupported = Self.isLikelyReasoningCapable(modelId: activeModelId, provider: activeProvider)
        reasoningEffortUnavailableReason = nil
      }
    } catch {
      // Non-fatal on older Hubs or while daemon restarts.
      if reasoningEffortOptions.isEmpty {
        reasoningEffortOptions = Self.defaultReasoningEffortOptions
      }
    }
  }

  @discardableResult
  func setReasoningEffort(_ effort: String) async -> Bool {
    let clean = effort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !clean.isEmpty, !isUpdatingReasoningEffort else { return false }
    isUpdatingReasoningEffort = true
    defer { isUpdatingReasoningEffort = false }

    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/conversations/supervisor/reasoning-effort"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["effort": clean])
    req.timeoutInterval = 15
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      if let decoded = try? JSONDecoder().decode(SupervisorReasoningEffortResponse.self, from: data) {
        reasoningEffort = decoded.resolvedEffort ?? clean
        if let opts = decoded.options, !opts.isEmpty {
          reasoningEffortOptions = opts
        }
        reasoningEffortSupported = decoded.supported ?? true
        reasoningEffortUnavailableReason = decoded.unavailableReason ?? decoded.reason
      } else {
        reasoningEffort = clean
      }
      lastError = nil
      return true
    } catch {
      lastError = error.localizedDescription
      return false
    }
  }

  func setFleetMode(_ mode: String) async {
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/fleet/api/mode"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["mode": mode])
    req.timeoutInterval = 15
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      await FleetConsumer.shared.refresh()
    } catch {
      lastError = error.localizedDescription
    }
  }

  func setFleetAutoApprove(_ enabled: Bool) async {
    await setFleetPreferences(["autoApprove": enabled])
  }

  func setFleetAutoSlices(_ slices: [String: String]) async {
    await setFleetPreferences(["autoSlices": slices])
  }

  func setFleetAutoApproveCategories(_ categories: [String: String]) async {
    await setFleetPreferences(["autoApproveCategories": categories])
  }

  func setFleetDefaultAgentLocation(_ location: String, host: String? = nil) async {
    var patch: [String: Any] = ["defaultAgentLocation": location]
    if let host = host?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty {
      patch["defaultAgentHost"] = host
    }
    await setFleetPreferences(patch)
  }

  func deliverSecretOutOfBand(
    key: String,
    envName: String,
    value: String,
    instruction: String? = nil,
    queue: Bool = true,
    cleanupAfterUse: Bool = true
  ) async -> (ok: Bool, detail: String, mode: String?) {
    let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanEnv = envName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty, !cleanEnv.isEmpty, !value.isEmpty else {
      return (false, "Target session, env variable name, and secret value are required.", nil)
    }
    var payload: [String: Any] = [
      "key": cleanKey,
      "envName": cleanEnv,
      "value": value,
      "queue": queue,
      "cleanupAfterUse": cleanupAfterUse,
      "allowPlaintextFallback": false,
      "confirmed": true
    ]
    if let instruction, !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      payload["instruction"] = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/fleet/api/secrets/deliver"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
    req.timeoutInterval = 30
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      if let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let res = root["result"] as? [String: Any] {
        let ok = (res["ok"] as? Bool) ?? false
        let mode = res["mode"] as? String
        let detail = (res["detail"] as? String) ?? (ok ? "Delivered out-of-band." : "Secret delivery failed.")
        return (ok, detail, mode)
      }
      return (true, "Delivered out-of-band.", "out_of_band_env_file")
    } catch {
      // Never echo request payloads or raw secret values in error text.
      let safeErr = error.localizedDescription.replacingOccurrences(of: value, with: "[redacted]")
      return (false, safeErr, nil)
    }
  }

  func setFleetPreferences(_ patch: [String: Any]) async {
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/fleet/api/preferences"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: patch)
    req.timeoutInterval = 15
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      await FleetConsumer.shared.refresh()
    } catch {
      lastError = error.localizedDescription
    }
  }

  /// The reply's newest streamed text to draw, or nil once the transcript
  /// already holds this reply (one bubble, never two).
  var liveReplyText: String? {
    Self.liveReplyText(streaming: streamingReplyText, messages: messages, baseline: replyBaselineIds, prompt: replyPromptText)
  }

  nonisolated static func liveReplyText(streaming: String?, messages: [SyncedSupervisorMessage], baseline: Set<String>, prompt: String?) -> String? {
    guard let text = streaming, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    if replyAlreadyShown(messages: messages, baseline: baseline, prompt: prompt) { return nil }
    return text
  }

  /// True only for a new assistant message that directly follows this turn's
  /// own question. A Quick Ask mirrored in meanwhile, or older history a
  /// sync brings back, answers something else and leaves the stream showing.
  nonisolated static func replyAlreadyShown(messages: [SyncedSupervisorMessage], baseline: Set<String>, prompt: String?) -> Bool {
    let asked = prompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !asked.isEmpty,
          let question = messages.lastIndex(where: { $0.role == "user" && $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == asked })
    else { return false }
    for message in messages[(question + 1)...] {
      if message.role == "user" { return false }
      if message.role == "assistant" && !baseline.contains(message.id) { return true }
    }
    return false
  }

  private nonisolated static func isOptimisticLocalId(_ id: String) -> Bool {
    id.hasPrefix("local_") || id.hasPrefix("local_parallel_")
  }

  private nonisolated static func trimmedMessageText(_ text: String) -> String {
    text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private nonisolated static func parseMessageDate(_ raw: String?) -> Date? {
    guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return CachedISO8601Parser.parse(s)
  }

  private nonisolated static func requestDedupeKey(for msg: SyncedSupervisorMessage) -> String? {
    guard let raw = msg.requestId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return nil
    }
    return "\(msg.role.lowercased())::\(raw)"
  }

  /// Merges the latest server page onto an already-expanded transcript so
  /// background refreshes keep earlier pages loaded via `loadEarlierMessages`,
  /// while strictly stripping superseded optimistic `local_*` / `local_parallel_*`
  /// bubbles and deduplicating by `id` and `(role, requestId)`.
  nonisolated static func mergeLatestHistoryPage(
    existing: [SyncedSupervisorMessage],
    latestPage: [SyncedSupervisorMessage],
    preserveOlder: Bool
  ) -> [SyncedSupervisorMessage] {
    let confirmedLatest = latestPage.filter { !isOptimisticLocalId($0.id) }
    var latestRequestKeys = Set<String>()
    for msg in confirmedLatest {
      if let key = requestDedupeKey(for: msg) {
        latestRequestKeys.insert(key)
      }
    }
    let latestUserMessages = confirmedLatest.filter { $0.role == "user" }
    let latestTailUserTexts = Set(
      confirmedLatest
        .suffix(12)
        .filter { $0.role == "user" }
        .map { trimmedMessageText($0.text) }
        .filter { !$0.isEmpty }
    )
    let latestAssistantTexts = Set(
      confirmedLatest
        .suffix(12)
        .filter { $0.role == "assistant" }
        .map { trimmedMessageText($0.text) }
        .filter { !$0.isEmpty }
    )

    func isSupersededOptimistic(_ msg: SyncedSupervisorMessage) -> Bool {
      guard isOptimisticLocalId(msg.id) else { return false }
      if let reqKey = requestDedupeKey(for: msg), latestRequestKeys.contains(reqKey) {
        return true
      }
      let norm = trimmedMessageText(msg.text)
      guard !norm.isEmpty else { return false }
      if msg.role == "user" {
        if latestTailUserTexts.contains(norm) { return true }
        let msgDate = parseMessageDate(msg.at)
        for srv in latestUserMessages where trimmedMessageText(srv.text) == norm {
          if let d1 = msgDate, let d2 = parseMessageDate(srv.at) {
            if abs(d1.timeIntervalSince(d2)) <= 300 { return true }
          } else {
            return true
          }
        }
      } else if msg.role == "assistant", msg.id.hasPrefix("local_reply_") {
        if latestAssistantTexts.contains(norm) { return true }
      }
      return false
    }

    let rawMerged: [SyncedSupervisorMessage]
    if preserveOlder, !existing.isEmpty {
      if let firstLatest = latestPage.first {
        let latestIds = Set(latestPage.map(\.id))
        let cleanedExisting = existing.filter { !isSupersededOptimistic($0) }
        let prefix: [SyncedSupervisorMessage]
        if let overlapIdx = cleanedExisting.firstIndex(where: { $0.id == firstLatest.id }) {
          prefix = cleanedExisting[..<overlapIdx].filter { !latestIds.contains($0.id) }
        } else {
          prefix = cleanedExisting.filter { !latestIds.contains($0.id) }
        }
        rawMerged = prefix + latestPage
      } else {
        rawMerged = existing
      }
    } else {
      rawMerged = latestPage
    }

    // Final deduplication pass: deduplicate by `id` AND by non-nil `(role, requestId)`,
    // always preferring confirmed server messages over optimistic `local_*` bubbles.
    var confirmedReqKeysInMerged = Set<String>()
    for msg in rawMerged where !isOptimisticLocalId(msg.id) {
      if let key = requestDedupeKey(for: msg) {
        confirmedReqKeysInMerged.insert(key)
      }
    }

    var seenIds = Set<String>()
    var seenReqKeys = Set<String>()
    var deduped: [SyncedSupervisorMessage] = []
    deduped.reserveCapacity(rawMerged.count)

    for msg in rawMerged {
      if !seenIds.insert(msg.id).inserted { continue }
      if let reqKey = requestDedupeKey(for: msg) {
        if isOptimisticLocalId(msg.id) && confirmedReqKeysInMerged.contains(reqKey) {
          continue
        }
        if !seenReqKeys.insert(reqKey).inserted {
          continue
        }
      }
      deduped.append(msg)
    }

    return deduped
  }

  /// Client/validation 4xx responses prove the hub answered and must never
  /// mark the Supervisor unreachable.
  nonisolated static func shouldMarkHubUnreachable(for error: Error) -> Bool {
    if error is CancellationError || error is DecodingError { return false }
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return false }
    if nsError.domain == "OpenAGI", (400..<500).contains(nsError.code) {
      return false
    }
    return true
  }

  nonisolated static func isLocalRelayRefusal(_ error: Error, baseURL: URL) -> Bool {
    let failure = error as NSError
    return baseURL.host == "127.0.0.1" && failure.domain == NSURLErrorDomain
      && failure.code == NSURLErrorCannotConnectToHost
  }

  private func historyReadFailed(_ error: Error) {
    guard Self.shouldMarkHubUnreachable(for: error) else { return }
    let refused = Self.isLocalRelayRefusal(error, baseURL: baseURL)
    if localRelayRefused != refused { localRelayRefused = refused }
    if case let .reachable(lastSync) = hubLink {
      hubLink = .unreachable(since: Date(), lastSync: lastSync)
    }
    pollWhileTurnsRun()
  }

  private func markHubReachable() {
    if localRelayRefused { localRelayRefused = false }
    if case .reachable(let lastSync) = hubLink, lastSync != nil {
      return
    }
    hubLink = .reachable(lastSync: Date())
  }

  /// Batch-loads earlier transcript pages off the UI render path until a message
  /// matching `messageId` is found (or `maxPages` reached), publishing to
  /// `messages` ONCE instead of firing up to 8 full-window SwiftUI re-renders.
  func loadMessagesUntil(matching messageId: String, maxPages: Int = 8) async -> SyncedSupervisorMessage? {
    let target = messageId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !target.isEmpty else { return nil }
    func matchIn(_ list: [SyncedSupervisorMessage]) -> SyncedSupervisorMessage? {
      if let exact = list.first(where: { $0.id == target }) { return exact }
      return list.first(where: { $0.requestId == target })
    }
    if let existing = matchIn(messages) { return existing }
    while loadingEarlierMessages {
      do { try await Task.sleep(nanoseconds: 50_000_000) } catch { return nil }
    }
    if let existing = matchIn(messages) { return existing }
    guard hasMoreMessages, !Task.isCancelled else { return nil }
    loadingEarlierMessages = true
    defer { loadingEarlierMessages = false }

    var accumulated: [SyncedSupervisorMessage] = []
    var seenIds = Set(messages.map(\.id))
    var cursor = olderCursor ?? messages.first?.id
    var pages = 0
    var found: SyncedSupervisorMessage? = nil

    while pages < maxPages, let currentCursor = cursor, !currentCursor.isEmpty {
      let encodedCursor = currentCursor.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? currentCursor
      var req = URLRequest(url: AppState.buildURL(
        base: baseURL,
        path: "/conversations/supervisor/messages?before=\(encodedCursor)&limit=50"))
      authed(&req)
      req.timeoutInterval = 12
      do {
        let (data, response) = try await session.data(for: req)
        try AppState.ensureOK(response, data)
        let decoded = try await Task.detached(priority: .userInitiated) {
          let parsed = try JSONDecoder().decode(SyncedHistoryResponse.self, from: data)
          // Pre-warm Markdown AST cache off the main thread before publishing.
          for m in parsed.messages where m.role != "user" {
            _ = WorkspaceMarkdownParser.parse(m.text)
          }
          return parsed
        }.value
        markHubReachable()
        let fresh = decoded.messages.filter { seenIds.insert($0.id).inserted }
        if !fresh.isEmpty {
          accumulated = fresh + accumulated
        }
        cursor = decoded.nextBefore
        pages += 1
        if let hit = matchIn(fresh) {
          found = hit
          break
        }
        if fresh.isEmpty { break }
      } catch {
        if !Task.isCancelled { historyReadFailed(error) }
        break
      }
    }

    if !accumulated.isEmpty {
      messages = accumulated + messages
      hasLoadedOlderPages = true
    }
    olderCursor = cursor
    let nextHasMore = (cursor != nil)
    if hasMoreMessages != nextHasMore { hasMoreMessages = nextHasMore }
    return found ?? matchIn(messages)
  }

  private func scheduleCoalescedStreamPublish(_ nextText: String) {
    streamPendingText = nextText
    if streamFlushTask != nil { return }
    streamFlushTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 80_000_000)
      guard let self else { return }
      self.streamFlushTask = nil
      if let pending = self.streamPendingText, self.streamingReplyText != pending {
        self.streamingReplyText = pending
      }
    }
  }

  private func flushCoalescedStreamText(_ finalText: String? = nil) {
    streamFlushTask?.cancel()
    streamFlushTask = nil
    if let finalText {
      streamPendingText = finalText
      if streamingReplyText != finalText { streamingReplyText = finalText }
    } else if let pending = streamPendingText, streamingReplyText != pending {
      streamingReplyText = pending
    }
    streamPendingText = nil
  }

  private func clearCoalescedStreamText() {
    streamFlushTask?.cancel()
    streamFlushTask = nil
    streamPendingText = nil
    if streamingReplyText != nil { streamingReplyText = nil }
  }

  func loadEarlierMessages() async {
    guard !loadingEarlierMessages else { return }
    guard let cursor = olderCursor ?? messages.first?.id, !cursor.isEmpty else {
      hasMoreMessages = false
      return
    }
    loadingEarlierMessages = true
    defer { loadingEarlierMessages = false }
    let encodedCursor = cursor.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? cursor
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/conversations/supervisor/messages?before=\(encodedCursor)&limit=50"))
    authed(&req)
    req.timeoutInterval = 12
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      let decoded = try await Task.detached(priority: .userInitiated) {
        let parsed = try JSONDecoder().decode(SyncedHistoryResponse.self, from: data)
        for m in parsed.messages where m.role != "user" {
          _ = WorkspaceMarkdownParser.parse(m.text)
        }
        return parsed
      }.value
      let existingIds = Set(messages.map(\.id))
      let older = decoded.messages.filter { !existingIds.contains($0.id) }
      if !older.isEmpty {
        messages = older + messages
        hasLoadedOlderPages = true
      }
      olderCursor = decoded.nextBefore
      let nextHasMore = (decoded.nextBefore != nil)
      if hasMoreMessages != nextHasMore { hasMoreMessages = nextHasMore }
      markHubReachable()
      if lastError != nil { lastError = nil }
    } catch {
      historyReadFailed(error)
    }
  }

  func refreshMessages(limit: Int? = nil) async {
    let effectiveLimit = max(1, min(100, limit ?? messageFetchLimit))
    if limit != nil {
      messageFetchLimit = max(messageFetchLimit, effectiveLimit)
    }
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/conversations/supervisor/messages?limit=\(effectiveLimit)"))
    authed(&req)
    req.timeoutInterval = 8
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      let decoded = try await Task.detached(priority: .userInitiated) {
        try JSONDecoder().decode(SyncedHistoryResponse.self, from: data)
      }.value
      let merged = Self.mergeLatestHistoryPage(
        existing: messages,
        latestPage: decoded.messages,
        preserveOlder: hasLoadedOlderPages
      )
      if messages != merged {
        messages = merged
      }
      if let lastMsg = merged.last, lastMsg.isFailedTurn || lastMsg.isBudgetError {
        Task { [weak self] in
          await self?.fetchBudgetStatus()
        }
      }
      if !hasLoadedOlderPages {
        olderCursor = decoded.nextBefore
        let nextHasMore = decoded.nextBefore != nil || (decoded.messages.count >= effectiveLimit && effectiveLimit < 100)
        if hasMoreMessages != nextHasMore {
          hasMoreMessages = nextHasMore
        }
      }
      applyHubQueue(decoded.queue)
      let nextTurns = (decoded.inFlight ?? []).map(\.progress)
      if hubTurns != nextTurns {
        hubTurns = nextTurns
      }
      markHubReachable()
      settleOutstanding(decoded)
      pollWhileTurnsRun()
      // A main without a hub queue: messages restored after a relaunch (or
      // left waiting while it was out of reach) go now, one at a time.
      if !hubQueueAvailable { drainIfIdle() }
      if lastError != nil { lastError = nil }
    } catch {
      // Keep cached transcript cleanly when daemon is restarting, and say
      // main is out of reach only on transport / 5xx failures (never 4xx).
      historyReadFailed(error)
    }
  }

  /// Reads history every few seconds while main runs a turn here, so the
  /// status line follows it (stage, tool, time) even when this Mac is not
  /// the one streaming it. `/events` also refreshes on each stage change.
  private var hubUnreachable: Bool {
    if case .unreachable = hubLink { return true }
    return false
  }

  private func pollWhileTurnsRun() {
    guard turnPoll == nil, !hubTurns.isEmpty || !outstandingRequestIds.isEmpty || hubUnreachable else { return }
    turnPoll = Task { [weak self] in
      while let self, !Task.isCancelled {
        guard !self.hubTurns.isEmpty || !self.outstandingRequestIds.isEmpty || self.hubUnreachable else { break }
        try? await Task.sleep(nanoseconds: 3_000_000_000)
        await self.refreshMessages()
      }
      self?.turnPoll = nil
    }
  }

  private func recordLiveTurnStep(stage: String, tool: String?) {
    let cleanStage = stage.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanTool = tool?.trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveTool = (cleanTool?.isEmpty == false) ? cleanTool : nil
    guard !cleanStage.isEmpty else { return }
    // Skip noisy duplicate heartbeats for the exact same running step.
    if let last = liveTurnSteps.last, last.isRunning, last.stage == cleanStage, last.tool == effectiveTool {
      return
    }
    let now = Date()
    if !liveTurnSteps.isEmpty, liveTurnSteps[liveTurnSteps.count - 1].finishedAt == nil {
      liveTurnSteps[liveTurnSteps.count - 1].finishedAt = now
    }
    liveTurnSteps.append(SupervisorLiveStep(
      id: UUID(),
      stage: cleanStage,
      tool: effectiveTool,
      startedAt: now,
      finishedAt: nil
    ))
    if liveTurnSteps.count > 40 {
      liveTurnSteps.removeFirst(liveTurnSteps.count - 40)
    }
  }

  /// What this Mac itself is doing with its latest send.
  var localTurnPhase: LocalTurnPhase {
    if replyInFlight { return streamOpened ? .streaming(requestId: runningRequestId, stage: progressStage) : .submitting }
    if isSending { return .submitting }
    if let id = outstandingRequestIds.last { return .streamLost(requestId: id, at: streamLostAt[id] ?? Date()) }
    return .idle
  }

  /// The line under the conversation: where the current turn stands.
  func turnStatus(now: Date = Date()) -> SupervisorTurnStatus {
    var status = SupervisorTurnStatus.make(local: localTurnPhase, hubTurns: hubTurns, link: hubLink, now: now)
    if hubUnreachable && localRelayRefused {
      status.headline = "Reconnecting to OpenAGI on this Mac…"
    }
    return status
  }

  /// What the queued messages wait behind, for the queue's header.
  func waitingBehindLine(now: Date = Date()) -> String? {
    let running = hubTurns.first(where: \.isRunning)
    let text = hubRunning.flatMap { item in item.requestId == running?.requestId ? item.text : nil }
    return SupervisorTurnStatus.waitingBehind(running, runningText: text, now: now)
  }

  func refreshTasks() async {
    func fetchQueue(_ queue: String) async -> [MacTaskItem] {
      var req = URLRequest(url: AppState.buildURL(
        base: baseURL,
        path: "/tasks?queue=\(queue)&limit=100"))
      authed(&req)
      req.timeoutInterval = 8
      do {
        let (data, response) = try await session.data(for: req)
        try AppState.ensureOK(response, data)
        return try await Task.detached(priority: .userInitiated) {
          try JSONDecoder().decode(TasksListResponse.self, from: data).tasks
        }.value
      } catch {
        return []
      }
    }

    async let userTasks = fetchQueue("user")
    async let agentTasks = fetchQueue("agent")
    let combined = await (userTasks + agentTasks)
    guard !combined.isEmpty || tasks.isEmpty else { return }
    var seen = Set<String>()
    let deduped = combined.filter { seen.insert($0.id).inserted }
    let active = deduped.filter { !["done", "completed", "cancelled"].contains($0.status.lowercased()) }
    let done = deduped
      .filter { ["done", "completed", "cancelled"].contains($0.status.lowercased()) }
      .prefix(30)
    if tasks != active {
      tasks = active
    }
    let nextAll = active + done
    if allTasks != nextAll {
      allTasks = nextAll
    }
  }

  @discardableResult
  /// Idle, it sends. While a reply runs (here or on the hub, or messages
  /// still wait), `parallel == true` (when `override == nil`) dispatches
  /// alongside the active turn with `parallel: true` in `POST /message`;
  /// otherwise the preference decides -- Queue message (default) or Send
  /// immediately -- and `override` is the composer's one-message choice the
  /// other way ("Send anyway" / "Queue instead").
  /// Fetches the complete history (including archived messages) for one focused Supervisor thread root.
  func fetchThreadMessages(rootId: String) async {
    let cleanRoot = rootId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRoot.isEmpty, !loadingThreadRoots.contains(cleanRoot) else { return }
    loadingThreadRoots.insert(cleanRoot)
    defer { loadingThreadRoots.remove(cleanRoot) }
    var comps = URLComponents()
    comps.path = "/conversations/supervisor/messages"
    comps.queryItems = [
      URLQueryItem(name: "threadRootId", value: cleanRoot),
      URLQueryItem(name: "limit", value: "100")
    ]
    let pathAndQuery = comps.string ?? "/conversations/supervisor/messages?limit=100"
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: pathAndQuery))
    authed(&req)
    req.timeoutInterval = 12
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      let decoded = try JSONDecoder().decode(SyncedHistoryResponse.self, from: data)
      remoteThreadMessagesByRoot[cleanRoot] = decoded.messages
    } catch {
      // Retain any locally loaded thread messages.
    }
  }

  func sendMessage(_ text: String, focusedCardId: String? = nil, attachments: [WorkspaceImageAttachment] = [],
                   override: BusySendBehavior? = nil, parallel: Bool? = nil,
                   replyToMessageId: String? = nil, threadRootId: String? = nil,
                   inThreadOnly: Bool = false) async -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty || !attachments.isEmpty else { return false }
    if override == nil && isBusy && parallel == true {
      return await executeParallelMessage(
        text,
        focusedCardId: focusedCardId,
        attachments: attachments,
        requestId: Self.newRequestId(),
        replyToMessageId: replyToMessageId,
        threadRootId: threadRootId,
        inThreadOnly: inThreadOnly
      )
    }
    let decision = SendDecision.resolve(busy: isBusy, preference: busySendBehavior, override: override)
    if decision == .sendNext {
      let capturedSpans = draftReplySpans
      let synthesizedText = Self.synthesizeReplySpanText(rawText: text, spans: capturedSpans)
      draftReplySpans = []
      let id = queue.enqueue(
        text: synthesizedText,
        payload: SupervisorQueuedPayload(
          focusedCardId: focusedCardId,
          attachments: attachments,
          replyToMessageId: replyToMessageId,
          threadRootId: threadRootId,
          inThreadOnly: inThreadOnly,
          replySpans: capturedSpans
        ),
        requestID: Self.newRequestId(),
        origin: hubQueueAvailable ? QueuedOrigin(mine: true, pendingUpload: true, sendNext: true) : nil
      )
      if hubQueueAvailable {
        queue.beginHubSendNow(id)
        uploadPending()
      } else {
        // Main keeps no queue: this Mac's queue, front, then stop the
        // running reply (or say plainly that it can't be).
        await sendQueuedNow(id: id)
      }
      return true
    }
    // Busy, or messages still wait (one is being edited): this one goes
    // after them, never ahead.
    if decision == .queue {
      let capturedSpans = draftReplySpans
      let synthesizedText = Self.synthesizeReplySpanText(rawText: text, spans: capturedSpans)
      draftReplySpans = []
      queue.enqueue(
        text: synthesizedText,
        payload: SupervisorQueuedPayload(
          focusedCardId: focusedCardId,
          attachments: attachments,
          replyToMessageId: replyToMessageId,
          threadRootId: threadRootId,
          inThreadOnly: inThreadOnly,
          replySpans: capturedSpans
        ),
        requestID: Self.newRequestId(),
        origin: hubQueueAvailable ? QueuedOrigin(mine: true, pendingUpload: true) : nil
      )
      if hubQueueAvailable { uploadPending() } else { drainIfIdle() }
      return true
    }
    let capturedSpans = draftReplySpans
    let synthesizedText = Self.synthesizeReplySpanText(rawText: text, spans: capturedSpans)
    draftReplySpans = []
    isSending = true
    defer {
      isSending = false
      clearCoalescedStreamText()
      progressStage = nil
    }
    let ok = await sendKeepingPending(
      synthesizedText,
      focusedCardId: focusedCardId,
      attachments: attachments,
      requestId: Self.newRequestId(),
      replyToMessageId: replyToMessageId,
      threadRootId: threadRootId,
      inThreadOnly: inThreadOnly,
      replySpans: capturedSpans
    )
    await drainQueue()
    return ok
  }

  /// Sends a message alongside an active Supervisor turn with `parallel: true`
  /// in the `POST /message` payload, falling back cleanly if an older hub
  /// rejects `parallel`, `replyToMessageId`, or `threadRootId` with HTTP 400 unsupported fields.
  private func executeParallelMessage(
    _ text: String,
    focusedCardId: String?,
    attachments: [WorkspaceImageAttachment],
    requestId: String,
    replyToMessageId: String? = nil,
    threadRootId: String? = nil,
    inThreadOnly: Bool = false
  ) async -> Bool {
    let displayText = Self.wireText(text)
    let localId = "local_parallel_\(UUID().uuidString)"
    let optimistic = SyncedSupervisorMessage(
      id: localId,
      role: "user",
      text: displayText,
      at: CachedISO8601Parser.format(Date()),
      sourceName: "Mac",
      sourceNodeId: nil,
      attachments: nil,
      localThumbnailData: attachments.map(\.previewData),
      requestId: requestId,
      parallelLane: true,
      replyToMessageId: replyToMessageId,
      threadRootId: threadRootId,
      inThreadOnly: inThreadOnly ? true : nil
    )
    messages.append(optimistic)

    let hasReplyMeta = (replyToMessageId?.isEmpty == false) || (threadRootId?.isEmpty == false) || inThreadOnly
    var attempts: [(includeParallel: Bool, includeRequestId: Bool, includeReplyMeta: Bool)] = [
      (true, true, true)
    ]
    if hasReplyMeta {
      attempts.append((true, true, false))
    }
    attempts.append((false, true, false))
    attempts.append((false, false, false))

    for (index, attempt) in attempts.enumerated() {
      var payload = Self.buildMessagePayload(
        text: displayText,
        focusedCardId: focusedCardId,
        attachments: attachments,
        includeThread: true,
        includeFocusedCard: true,
        parallel: attempt.includeParallel ? true : nil,
        replyToMessageId: replyToMessageId,
        threadRootId: threadRootId,
        inThreadOnly: inThreadOnly,
        includeReplyMeta: attempt.includeReplyMeta
      )
      if attempt.includeRequestId {
        payload["requestId"] = requestId
      }
      do {
        var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/message"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        req.timeoutInterval = 180
        authed(&req)
        let (bytes, response) = try await session.bytes(for: req)
        guard let http = response as? HTTPURLResponse else { continue }
        if !(200..<300).contains(http.statusCode) {
          var errData = Data()
          for try await byte in bytes {
            errData.append(byte)
            if errData.count >= 4096 { break }
          }
          if http.statusCode == 400,
             AppState.extractErrorMessage(errData).localizedCaseInsensitiveContains("unsupported fields"),
             index + 1 < attempts.count {
            continue
          }
          if let attachmentError = Self.attachmentRejectionError(status: http.statusCode, data: errData, hasAttachments: !attachments.isEmpty) {
            throw attachmentError
          }
          try AppState.ensureOK(response, errData)
        }
        // Drain stream frames in background without clobbering primary turn state.
        let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
        if contentType.contains("text/event-stream") {
          for try await _ in ServerSentEventParser.lines(of: bytes) {}
        } else {
          for try await _ in bytes {}
        }
        await refreshMessages()
        await refreshTasks()
        return true
      } catch {
        if index + 1 < attempts.count { continue }
        messages.removeAll { $0.id == localId }
        lastError = error.localizedDescription
        await refreshMessages()
        return false
      }
    }
    return false
  }

  /// The text executeSingleMessage puts on the wire (and shows). A resend
  /// of the same turn must carry exactly this: main compares it before
  /// treating a repeat of the id as the same message.
  /// The focused card id as the first attempt sends it, or nil.
  nonisolated static func wireCardId(_ raw: String?) -> String? {
    guard let card = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !card.isEmpty,
          card.range(of: "^[A-Za-z0-9:_-]{1,120}$", options: .regularExpression) != nil else { return nil }
    return card
  }

  nonisolated static func wireText(_ text: String) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "Please inspect the attached screenshot(s)." : trimmed
  }

  /// executeSingleMessage, with the message kept in the pending file until
  /// its request has ended (main took it, refused it, or it is outstanding).
  private func sendKeepingPending(_ text: String, focusedCardId: String?, attachments: [WorkspaceImageAttachment],
                                  requestId: String, replyToMessageId: String? = nil, threadRootId: String? = nil,
                                  inThreadOnly: Bool = false, replySpans: [ReplySpan] = []) async -> Bool {
    sendingPending = SupervisorPendingQueueStore.message(
      requestId: requestId, text: Self.wireText(text), focusedCardId: Self.wireCardId(focusedCardId), attachments: attachments,
      pendingUpload: hubQueueAvailable, uploadAttempted: true)
    savePendingIfChanged()
    defer {
      if sendingPending?.requestId == requestId { sendingPending = nil }
      savePendingIfChanged()
    }
    return await executeSingleMessage(
      text,
      focusedCardId: focusedCardId,
      attachments: attachments,
      requestId: requestId,
      replyToMessageId: replyToMessageId,
      threadRootId: threadRootId,
      inThreadOnly: inThreadOnly,
      replySpans: replySpans
    )
  }

  private func executeSingleMessage(_ text: String, focusedCardId: String? = nil, attachments: [WorkspaceImageAttachment] = [],
                                    requestId: String, replyToMessageId: String? = nil, threadRootId: String? = nil,
                                    inThreadOnly: Bool = false, replySpans: [ReplySpan] = []) async -> Bool {
    let previousAssistantIds = Set(messages.filter { $0.role == "assistant" }.map(\.id))
    replyBaselineIds = previousAssistantIds
    lastError = nil
    clearCoalescedStreamText()
    progressStage = "queued"
    liveTurnSteps = []

    let displayText = Self.wireText(text)
    replyPromptText = displayText
    let localId = "local_\(UUID().uuidString)"
    let optimistic = SyncedSupervisorMessage(
      id: localId,
      role: "user",
      text: displayText,
      at: CachedISO8601Parser.format(Date()),
      sourceName: "Mac",
      sourceNodeId: nil,
      attachments: nil,
      localThumbnailData: attachments.map(\.previewData),
      requestId: requestId,
      replyToMessageId: replyToMessageId,
      replySpans: replySpans.isEmpty ? nil : replySpans,
      threadRootId: threadRootId,
      inThreadOnly: inThreadOnly ? true : nil
    )
    messages.append(optimistic)

    let hasValidCardId = focusedCardId?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .range(of: "^[A-Za-z0-9:_-]{1,120}$", options: .regularExpression) != nil
    let hasReplyMeta = (replyToMessageId?.isEmpty == false) || (threadRootId?.isEmpty == false) || inThreadOnly

    // Every rejection below is a 400 during validation, before the turn
    // runs, so trying again with fewer fields cannot send twice. The turn id
    // goes first: a main older than turn ids still gets the shared thread.
    var attempts: [(includeThread: Bool, includeFocusedCard: Bool, includeRequestId: Bool, includeReplyMeta: Bool)] = [
      (true, true, true, true)
    ]
    if hasReplyMeta {
      attempts.append((true, true, true, false))
    }
    attempts.append((true, true, false, false))
    if hasValidCardId {
      attempts.append((true, false, false, false))
    }
    attempts.append((false, false, false, false))

    do {
      let useStructuredReplySpans = replySpans.isEmpty ? false : await supportsReplySpans()
      var replyText: String? = nil
      for (index, attempt) in attempts.enumerated() {
        do {
          var payload = Self.buildMessagePayload(
            text: displayText,
            focusedCardId: focusedCardId,
            attachments: attachments,
            includeThread: attempt.includeThread,
            includeFocusedCard: attempt.includeFocusedCard,
            parallel: attempt.includeRequestId ? false : nil,
            replyToMessageId: replyToMessageId,
            threadRootId: threadRootId,
            includeReplyMeta: attempt.includeReplyMeta,
            replySpans: replySpans,
            useStructuredReplySpans: useStructuredReplySpans
          )
          if attempt.includeRequestId {
            payload["requestId"] = requestId
          } else if sendingPending?.requestId == requestId {
            // A main older than turn ids can't tell a resend from a new
            // message, so this attempt must never be replayed after a
            // relaunch: it leaves the pending file before it goes.
            sendingPending = nil
            savePendingIfChanged()
          }
          replyText = try await streamTracked(payload: payload, requestId: attempt.includeRequestId ? requestId : nil)
          break
        } catch is UnsupportedFieldsError {
          if index == attempts.count - 1 {
            throw NSError(domain: "OpenAGI", code: 400, userInfo: [
              NSLocalizedDescriptionKey: "HTTP 400: node message contains unsupported fields"
            ])
          }
          continue
        }
      }
      // A sync during the stream may already have brought the saved reply.
      if let reply = replyText?.trimmingCharacters(in: .whitespacesAndNewlines), !reply.isEmpty,
         !Self.replyAlreadyShown(messages: messages, baseline: previousAssistantIds, prompt: displayText) {
        messages.append(SyncedSupervisorMessage(
          id: "local_reply_\(UUID().uuidString)",
          role: "assistant",
          text: reply,
          at: CachedISO8601Parser.format(Date()),
          sourceName: nil,
          sourceNodeId: nil,
          attachments: nil,
          requestId: requestId,
          replyToMessageId: replyToMessageId,
          threadRootId: threadRootId,
          inThreadOnly: inThreadOnly ? true : nil
        ))
      }
      await refreshMessages()
      await refreshTasks()
      return true
    } catch is SupervisorReplyInterrupted {
      // Send Now stopped this reply. Main stored the question and a
      // "Stopped" line; show those, not an error.
      await refreshMessages()
      if messages.contains(where: { $0.id != localId && $0.role == "user" && $0.text == displayText }) {
        messages.removeAll { $0.id == localId }
      }
      lastError = nil
      return true
    } catch {
      await refreshMessages()
      let persistedAssistantReply = messages.contains {
        $0.role == "assistant" && !previousAssistantIds.contains($0.id)
      }
      if persistedAssistantReply {
        messages.removeAll { $0.id == localId }
        lastError = nil
        await refreshTasks()
        return true
      }
      messages.removeAll { $0.id == localId }
      lastError = outstandingRequestIds.contains(requestId)
        ? "Lost the connection to this reply. Main is still working on it; it will appear here when it finishes."
        : error.localizedDescription
      Task { [weak self] in
        await self?.fetchBudgetStatus()
      }
      return false
    }
  }

  /// Marks the reply as running (and interruptible by its turn id) for
  /// exactly as long as its stream is open.
  private func streamTracked(payload: [String: Any], requestId: String?) async throws -> String? {
    replyInFlight = true
    runningRequestId = requestId
    streamOpened = false
    defer {
      replyInFlight = false
      runningRequestId = nil
    }
    do {
      return try await performStreamedMessage(payload: payload)
    } catch is SupervisorReplyInterrupted {
      throw SupervisorReplyInterrupted()
    } catch let error as NSError where error.domain == "OpenAGI.Agent" {
      // Main said how the turn ended (a failure frame): nothing outstanding.
      throw error
    } catch {
      // The stream went before main's last word: main keeps running the
      // turn. Remember it until history shows how it ended.
      if let requestId, streamOpened, !outstandingRequestIds.contains(requestId) {
        outstandingRequestIds.append(requestId)
        streamLostAt[requestId] = Date()
        pollOutstanding()
      }
      throw error
    }
  }

  /// Checks history while a turn is outstanding (`/events` also refreshes).
  private func pollOutstanding() {
    guard outstandingPoll == nil else { return }
    outstandingPoll = Task { [weak self] in
      while let self, !self.outstandingRequestIds.isEmpty, !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 3_000_000_000)
        await self.refreshMessages()
      }
      self?.outstandingPoll = nil
    }
  }

  /// A turn is no longer outstanding once main stored its reply (or its
  /// stop/failure record), or no longer lists it as running.
  private func settleOutstanding(_ history: SyncedHistoryResponse) {
    guard !outstandingRequestIds.isEmpty else { return }
    let answered = Set(history.messages.filter { $0.role == "assistant" }.compactMap(\.requestId))
    let running = history.inFlight.map { Set($0.map(\.requestId)) }
    defer { streamLostAt = streamLostAt.filter { outstandingRequestIds.contains($0.key) } }
    outstandingRequestIds.removeAll { id in
      answered.contains(id) || (running.map { !$0.contains(id) } ?? false)
    }
    if outstandingRequestIds.isEmpty { drainIfIdle() }
  }

  private func performStreamedMessage(payload: [String: Any]) async throws -> String? {
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/message"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    req.httpBody = try JSONSerialization.data(withJSONObject: payload)
    req.timeoutInterval = 180
    authed(&req)

    let (bytes, response) = try await session.bytes(for: req)
    guard let http = response as? HTTPURLResponse else {
      throw NSError(domain: "OpenAGI.Transport", code: -1, userInfo: [
        NSLocalizedDescriptionKey: "The daemon returned an invalid response."
      ])
    }

    if !(200..<300).contains(http.statusCode) {
      var errData = Data()
      for try await byte in bytes {
        errData.append(byte)
        if errData.count >= 4096 { break }
      }
      if http.statusCode == 400,
         AppState.extractErrorMessage(errData).localizedCaseInsensitiveContains("unsupported fields") {
        throw UnsupportedFieldsError()
      }
      if let attachmentError = Self.attachmentRejectionError(status: http.statusCode, data: errData, hasAttachments: payload["attachments"] != nil) {
        throw attachmentError
      }
      try AppState.ensureOK(response, errData)
      return nil
    }

    let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
    if !contentType.contains("text/event-stream") {
      var data = Data()
      for try await byte in bytes { data.append(byte) }
      try AppState.ensureOK(response, data)
      let decoded = try JSONDecoder().decode(AppState.MessageReply.self, from: data)
      return decoded.reply
    }

    // Main answered with its event stream: the turn is now main's to run,
    // whether or not this connection lasts.
    streamOpened = true
    if hubUnreachable {
      hubLink = .reachable(lastSync: Date())
    }
    var parser = ServerSentEventParser()
    for try await line in ServerSentEventParser.lines(of: bytes) {
      guard let event = parser.consume(line: line) else { continue }
      let data = Data(event.data.utf8)
      switch event.name {
      case "status", "heartbeat":
        if hubUnreachable {
          hubLink = .reachable(lastSync: Date())
        }
        if let status = try? JSONDecoder().decode(SupervisorStreamStatus.self, from: data),
           let stage = status.stage, !stage.isEmpty {
          progressStage = stage
          recordLiveTurnStep(stage: stage, tool: status.tool)
        }
      case "delta":
        if hubUnreachable {
          markHubReachable()
        }
        if let delta = try? JSONDecoder().decode(SupervisorStreamDelta.self, from: data),
           !delta.text.isEmpty {
          let base = streamPendingText ?? streamingReplyText ?? ""
          let next = delta.reset == true ? delta.text : base + delta.text
          scheduleCoalescedStreamPublish(next)
        }
      case "final":
        if hubUnreachable {
          markHubReachable()
        }
        let decoded = try? JSONDecoder().decode(AppState.MessageReply.self, from: data)
        if let reply = decoded?.reply, !reply.isEmpty {
          flushCoalescedStreamText(reply)
        } else {
          flushCoalescedStreamText(nil)
        }
        return decoded?.reply ?? streamingReplyText
      case "failure":
        let failure = try? JSONDecoder().decode(SupervisorStreamFailure.self, from: data)
        // Stopped by Send Now, or taken out of the hub's queue: main stored
        // or showed the outcome; not an error.
        if failure?.code == "stopped" || failure?.code == "removed" { throw SupervisorReplyInterrupted() }
        let message = failure?.error ?? "Supervisor could not complete that request."
        throw NSError(domain: "OpenAGI.Agent", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
      default:
        continue
      }
    }

    if let trailing = parser.finish(),
       trailing.name == "reply",
       let data = trailing.data.data(using: .utf8),
       let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let text = (json["reply"] as? String) ?? (json["text"] as? String),
       !text.isEmpty {
      return text
    }

    // Ended without its final frame: main may still be running the turn,
    // so partial text is not a finished reply. streamTracked keeps the turn
    // outstanding and the queue waits until history says how it ended,
    // instead of sending the next message behind it.
    throw NSError(domain: "OpenAGI.Transport", code: -1, userInfo: [
      NSLocalizedDescriptionKey: "The connection ended before completion was confirmed."
    ])
  }

  func appendMirror(userText: String, assistantText: String) async {
    let u = userText.trimmingCharacters(in: .whitespacesAndNewlines)
    let a = assistantText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !u.isEmpty || !a.isEmpty else { return }
    var batch: [[String: Any]] = []
    if !u.isEmpty {
      batch.append(["id": "mac_\(UUID().uuidString)", "role": "user", "text": u])
    }
    if !a.isEmpty {
      batch.append(["id": "mac_\(UUID().uuidString)", "role": "assistant", "text": a])
    }
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/conversations/supervisor/append"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: [
      "sourceName": "Mac",
      "messages": batch
    ])
    req.timeoutInterval = 8
    authed(&req)
    _ = try? await session.data(for: req)
    await refreshMessages()
  }

  func createTask(title: String) async {
    await createBoardTask(title: title, startSession: false)
  }

  @discardableResult
  func createBoardTask(
    title: String,
    description: String = "",
    project: String? = nil,
    subchannel: String? = nil,
    labels: [String] = [],
    startSession: Bool = false,
    workspace: String? = nil,
    cwd: String? = nil,
    model: String? = nil,
    effort: String? = nil
  ) async -> Bool {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    lastError = nil

    if startSession {
      var body: [String: Any] = [
        "title": trimmed,
        "prompt": description.isEmpty ? trimmed : description
      ]
      if !description.isEmpty { body["description"] = description }
      if let project, !project.isEmpty { body["project"] = project }
      if let subchannel, !subchannel.isEmpty { body["subchannel"] = subchannel }
      if !labels.isEmpty { body["labels"] = labels }
      if let workspace, !workspace.isEmpty { body["workspace"] = workspace }
      if let cwd, !cwd.isEmpty { body["cwd"] = cwd }
      if let model, !model.isEmpty { body["model"] = model }
      if let effort, !effort.isEmpty { body["effort"] = effort }

      var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/fleet/api/tasks/claim"))
      req.httpMethod = "POST"
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try? JSONSerialization.data(withJSONObject: body)
      req.timeoutInterval = 45
      authed(&req)
      do {
        let (data, response) = try await session.data(for: req)
        try AppState.ensureOK(response, data)
        await refreshTasks()
        await FleetConsumer.shared.refresh()
        return true
      } catch {
        lastError = error.localizedDescription
        return false
      }
    }

    var body: [String: Any] = [
      "title": trimmed,
      "queue": "user",
      "source": "supervisor"
    ]
    if !description.isEmpty { body["description"] = description }
    if let project, !project.isEmpty { body["project"] = project }
    if let subchannel, !subchannel.isEmpty { body["subchannel"] = subchannel }
    if !labels.isEmpty { body["labels"] = labels }
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/tasks"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      await refreshTasks()
      return true
    } catch {
      lastError = error.localizedDescription
      return false
    }
  }

  @discardableResult
  func claimTaskInPaseo(
    _ task: MacTaskItem,
    workspace: String? = nil,
    model: String? = nil,
    effort: String? = nil
  ) async -> String? {
    lastError = nil
    var body: [String: Any] = ["taskId": task.id]
    if let ws = workspace ?? task.sourceMeta?.project, !ws.isEmpty { body["workspace"] = ws }
    if let proj = task.sourceMeta?.project, !proj.isEmpty { body["project"] = proj }
    if let sub = task.sourceMeta?.subchannel, !sub.isEmpty { body["subchannel"] = sub }
    if let model, !model.isEmpty { body["model"] = model }
    if let effort, !effort.isEmpty { body["effort"] = effort }

    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/fleet/api/tasks/claim"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    req.timeoutInterval = 45
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
      await refreshTasks()
      await FleetConsumer.shared.refresh()
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sess = obj["session"] as? [String: Any],
         let key = sess["key"] as? String {
        return key
      }
      return nil
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  func completeTask(_ id: String) async {
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/tasks/\(id)/complete"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = Data("{}".utf8)
    authed(&req)
    _ = try? await session.data(for: req)
    await refreshTasks()
  }

  // MARK: - 3x/Day Chief-of-Staff Brief Schedule

  func fetchBriefSchedule() async throws -> BriefScheduleConfig {
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/fleet/api/brief-schedule"))
    req.httpMethod = "GET"
    req.timeoutInterval = 15
    authed(&req)
    let (data, response) = try await session.data(for: req)
    try AppState.ensureOK(response, data)
    return try JSONDecoder().decode(BriefScheduleConfig.self, from: data)
  }

  func updateBriefSchedule(_ config: BriefScheduleConfig) async throws -> BriefScheduleConfig {
    let slotPayloads: [[String: Any]] = config.slots.map { slot in
      [
        "id": slot.id,
        "dailyAt": slot.dailyAt,
        "enabled": slot.enabled
      ]
    }
    let body: [String: Any] = [
      "enabled": config.enabled,
      "timezone": config.timezone,
      "slots": slotPayloads
    ]
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/fleet/api/brief-schedule"))
    req.httpMethod = "PUT"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try JSONSerialization.data(withJSONObject: body)
    req.timeoutInterval = 20
    authed(&req)
    let (data, response) = try await session.data(for: req)
    try AppState.ensureOK(response, data)
    return try JSONDecoder().decode(BriefScheduleConfig.self, from: data)
  }

  func runBriefNow(slotId: String) async throws -> BriefScheduleRunResponse {
    var req = URLRequest(url: AppState.buildURL(
      base: baseURL,
      path: "/fleet/api/brief-schedule/run"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try JSONSerialization.data(withJSONObject: ["slotId": slotId])
    req.timeoutInterval = 20
    authed(&req)
    let (data, response) = try await session.data(for: req)
    try AppState.ensureOK(response, data)
    return try JSONDecoder().decode(BriefScheduleRunResponse.self, from: data)
  }

  private func authed(_ req: inout URLRequest) {
    if let token = tokenOverride ?? AppState.shared.authToken(), !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
    req.setValue(TimeZone.current.identifier, forHTTPHeaderField: "X-OpenAGI-Timezone")
  }
}

// Older hubs return the full scheduler envelope as a user message.
// Keep its original text for history and copy; only abbreviate the view.
enum ScheduledMessageDisplay {
    private static let header = try? NSRegularExpression(
        pattern: #"^\s*(?:<paseo-system\b[^>]*>\s*)?(?:Schedule "([^"\r\n]{1,256})" fired \(id=[\w-]+, run=[\w-]+\)\.(?=\s|$)|\[Scheduled run "([^"\r\n]{1,256})", [^\r\n]*\. Now: [^\r\n]*Do the task now and reply with the result\.\])"#
    )

    static func label(_ raw: String) -> String? {
        let start = String(raw.prefix(1024)) as NSString
        guard let m = header?.firstMatch(in: start as String, range: NSRange(location: 0, length: start.length)) else { return nil }
        let name = start.substring(with: m.range(at: m.range(at: 1).location == NSNotFound ? 2 : 1))
        return "Scheduled run · " + (name.count > 80 ? String(name.prefix(79)) + "…" : name)
    }
}
